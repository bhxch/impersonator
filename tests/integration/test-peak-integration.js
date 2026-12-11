// test-peak-integration.js
// 高峰时段 429 拒答 集成测试：spawn 真实服务（bun src/impersonator.js）+ 同进程极简 echo 上游，端到端验证。
// 运行：node --test tests/integration/test-peak-integration.js（需本机安装 bun）
// 模式复制 test-admin-integration.js（findFreePort/waitFor/echo 上游/spawn/after 兜底强杀），
// echo 上游精简为：记录请求 + 返回 {ok:true}（本套件只关心网关侧行为，响应体形态无关）。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// 被 spawn 的主程序:入口在 src/,工作目录为仓库根(相对路径解析基准)
const APP_ENTRY = path.join(__dirname, '..', '..', 'src', 'impersonator.js');
const APP_CWD = path.join(__dirname, '..', '..');

const PASSWORD = 'peak-pass-123';
const SUDO_PASS = 'peak-sudo-pass-456';

// --- 极简 echo 上游：记录请求 + 返回 {ok:true} ---
const upstreamRecords = [];
const echoServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
        upstreamRecords.push({
            method: req.method,
            path: req.url,
            headers: req.headers,
            body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });
});

let echoPort = 0; // 文件级：各 describe 的 spawn 实例把 backend 指向 echo 上游

// 从 25099 起探测空闲端口，占用则递增，避免与残留服务冲突
function findFreePort(start) {
    return new Promise((resolve, reject) => {
        const tryPort = (p, left) => {
            if (left <= 0) return reject(new Error(`25099 起未找到空闲端口`));
            const srv = net.createServer();
            srv.once('error', () => tryPort(p + 1, left - 1));
            srv.once('listening', () => srv.close(() => resolve(p)));
            srv.listen(p, '127.0.0.1');
        };
        tryPort(start, 50);
    });
}

async function waitFor(fn, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
        try { await fn(); return; } catch (e) { lastErr = e; }
        await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`等待超时(${label})：${lastErr}`);
}

before(async () => {
    await new Promise(resolve => echoServer.listen(0, '127.0.0.1', resolve));
    echoPort = echoServer.address().port;
});

after(async () => {
    // 断开 keep-alive 空闲连接后关闭 echo 上游，避免 close 挂起
    if (typeof echoServer.closeIdleConnections === 'function') echoServer.closeIdleConnections();
    await new Promise(resolve => echoServer.close(resolve));
});

// ---------- ENDPOINTS_FILE 对象形态（实例 B：ENV_FILE + ENDPOINTS_FILE） ----------
describe('ENDPOINTS_FILE 对象形态（实例 B：ENV_FILE + ENDPOINTS_FILE）', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-peak-'));
    const epJsonPath = path.join(tmp, 'endpoints.json');
    const envFilePath = path.join(tmp, 'imp.env');

    let child = null;
    let baseUrl = '';

    async function login() {
        const lr = await fetch(`${baseUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(lr.status, 200, 'login 应成功');
        const sr = await fetch(`${baseUrl}/_admin/api/sudo`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS }),
        });
        assert.equal(sr.status, 200, 'sudo 提权应成功');
        return {
            admin: lr.headers.get('set-cookie').split(';')[0],
            sudo: sr.headers.get('set-cookie').split(';')[0],
        };
    }

    async function getConfig(cookie) {
        const r = await fetch(`${baseUrl}/_admin/api/config`, { headers: { Cookie: `${cookie.admin}; ${cookie.sudo}` } });
        assert.equal(r.status, 200, 'config 应 200');
        return r.json();
    }

    function put(cookie, body) {
        return fetch(`${baseUrl}/_admin/api/endpoints`, {
            method: 'PUT',
            headers: { Cookie: `${cookie.admin}; ${cookie.sudo}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
    }

    before(async () => {
        // 初始 endpoints.json 为旧数组形态（读侧兼容的起点）
        fs.writeFileSync(epJsonPath, JSON.stringify([{ path: '/fx', default_backend: 'up' }]));

        const port = await findFreePort(25099);
        baseUrl = `http://127.0.0.1:${port}`;
        // 敏感键（LISTEN_*/口令/BACKENDS/ENDPOINTS_FILE）全配 ENV_FILE 唯一第一文件：合法部署形态
        fs.writeFileSync(envFilePath, [
            'LISTEN_HOST=127.0.0.1',
            `LISTEN_PORT=${port}`,
            `ADMIN_PASSWORD=${PASSWORD}`,
            `SUDO_PASSWORD=${SUDO_PASS}`,
            `BACKENDS=${JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } })}`,
            `ENDPOINTS_FILE=${epJsonPath}`,
        ].join('\n'));

        child = spawn('bun', [APP_ENTRY], {
            // ENDPOINTS_FILE 显式置空防继承外部值；文件层定义经 mergeEnvFirstWins 优先于 baseEnv 兜底
            env: { ...process.env, ENV_FILE: envFilePath, ENDPOINTS_FILE: '' },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout.resume();
        child.stderr.resume();
        await waitFor(async () => {
            const r = await fetch(`${baseUrl}/_admin`);
            if (r.status !== 200) throw new Error(`status ${r.status}`);
        }, 15000, 'peak 实例 B 启动');
    });

    after(async () => {
        if (child) {
            child.kill('SIGTERM');
            await new Promise(resolve => {
                if (child.exitCode !== null) return resolve();
                child.once('exit', resolve);
                setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 2000); // 兜底强杀
            });
        }
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('旧数组文件可读（GET config 正常），PUT 必填 backendPeaks', async () => {
        const cookie = await login();
        const cfg = await getConfig(cookie);
        assert.equal(cfg.endpoints[0].path, '/fx', '旧数组形态文件端点应生效');
        assert.equal(cfg.admin.endpointsFileAvailable, true, 'ENDPOINTS_FILE 应判定可用');

        const diskBefore = fs.readFileSync(epJsonPath, 'utf8');
        const noPeaks = await put(cookie, { rev: cfg.rev, endpoints: [{ path: '/fx', protocol: 'openai', default_backend: 'up' }] });
        assert.equal(noPeaks.status, 400, '缺 backendPeaks 应 400');
        const body = await noPeaks.json();
        assert.match(body.error, /backendPeaks 必填/);
        assert.equal(fs.readFileSync(epJsonPath, 'utf8'), diskBefore, '400 不得写盘');
    });

    it('PUT 带 backendPeaks → 落盘对象形态；引用未知后端 400', async () => {
        const cookie = await login();
        const cfg = await getConfig(cookie);
        const eps = [{ path: '/fx', protocol: 'openai', default_backend: 'up' }];

        const ok = await put(cookie, { rev: cfg.rev, endpoints: eps, backendPeaks: {} });
        const okText = await ok.text();
        assert.equal(ok.status, 200, `带空 backendPeaks 应 200: ${okText}`);

        // 对象形态升级：文件含 endpoints 数组与 backendPeaks 键
        const disk = JSON.parse(fs.readFileSync(epJsonPath, 'utf8'));
        assert.ok(Array.isArray(disk.endpoints), '落盘应含 endpoints 数组');
        assert.deepEqual(disk.endpoints.map(e => e.path), ['/fx']);
        assert.deepEqual(disk.backendPeaks, {}, '落盘应含 backendPeaks 键（对象形态）');

        const cfg2 = await getConfig(cookie);
        const diskBytes = fs.readFileSync(epJsonPath); // T3-3：PUT 前取文件字节，400 后断言字节级相等
        const ghost = await put(cookie, {
            rev: cfg2.rev,
            endpoints: eps,
            backendPeaks: { ghost: { tz: 'UTC', windows: [{ start: '09:00', end: '10:00' }] } },
        });
        assert.equal(ghost.status, 400, 'backendPeaks 引用未知后端应 400');
        assert.match((await ghost.json()).error, /未定义的后端/);
        assert.ok(diskBytes.equals(fs.readFileSync(epJsonPath)), '校验失败不得写盘（整文件字节级不变）');
    });
});

// ---------- 高峰闸门热路径（实例 A：无 ENV_FILE，BACKENDS/ENDPOINTS 走 spawn 进程 env） ----------
describe('高峰闸门（实例 A）', () => {
    // 'HH:MM' 严格两位（入参恒为 0..1439 的当日分钟数）
    const hm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
    const nowUtcMinute = () => { const d = new Date(); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
    // 动态窗口覆盖当前 UTC 时刻、避开边界竞态：活动窗 [m-5, m+55)（两侧留足余量），
    // 已结束窗 [m-57, m-50)（整体在过去，当前时刻必不在窗内）
    const m = nowUtcMinute();
    const start = hm((m - 5 + 1440) % 1440);
    const end = hm((m + 55) % 1440);
    const pastStart = hm((m - 57 + 1440) % 1440);
    const pastEnd = hm((m - 50 + 1440) % 1440);

    let child = null;
    let base = '';
    const logs = [];   // 服务端 stdout/stderr 累积（拒答日志断言用）
    let peakRejectLog = '';   // 命中的拒答日志整行（独立于环形裁剪）

    before(async () => {
        // echoUrl 须在 hook 运行期取值（文件加载时 echoPort 尚为 0）
        const echoUrl = `http://127.0.0.1:${echoPort}`;
        const port = await findFreePort(25099);
        base = `http://127.0.0.1:${port}`;
        // 实例 A：无 ENV_FILE（显式置空防继承外部值），敏感键之外的 BACKENDS/ENDPOINTS 直接走进程 env
        child = spawn('bun', [APP_ENTRY], {
            env: {
                ...process.env,
                LISTEN_HOST: '127.0.0.1',
                LISTEN_PORT: String(port),
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
                ENV_FILE: '',
                ENDPOINTS_FILE: '',
                BACKENDS: JSON.stringify({
                    up: { target: echoUrl },
                    gated: { target: echoUrl, peak: { tz: 'UTC', windows: [{ start, end }] } },
                }),
                // 端点匹配是 startsWith 前缀语义（先到先得）：/pkm、/pkb、/pkall 必须排在 /pk 之前，
                // 否则被 /pk 遮蔽（请求全落 endpoint peak 层，mapping/backend 层用例失效）
                ENDPOINTS: JSON.stringify([
                    { path: '/pkm', default_backend: 'up', mappings: [{ pattern: '^opus$', target_backend: 'up', peak: { tz: 'UTC', windows: [{ start, end }] } }] },
                    { path: '/pkb', default_backend: 'gated' },
                    // T4-3：全天双窗（直窗 + 跨午夜窗）恒有段内，POST 恒 429——确定性覆盖 wrap-active 分支
                    // (spillMin:0 显式关闭溢出:全天双窗任何溢出都会延伸重叠)
                    { path: '/pkall', default_backend: 'up', peak: { tz: 'UTC', spillMin: 0, windows: [{ start: '00:00', end: '12:00' }, { start: '12:00', end: '00:00' }] } },
                    { path: '/pk', default_backend: 'up', peak: { tz: 'UTC', windows: [{ start, end }] } },
                    { path: '/plain', default_backend: 'up' },
                ]),
            },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
        });
        // stdout/stderr 累积（不丢弃）：拒答日志走 console.warn → stderr，要断言窗口摘要。
        // 只留尾部 200 条，避免长跑内存膨胀——但**命中的那行单独留一份**：
        // 环形裁剪可能把待断言的行丢掉（长跑时实例累计输出超过 200 块），断言不能依赖它还在。
        const collect = (d) => {
            const t = d.toString();
            logs.push(t);
            if (t.includes('高峰拒答')) peakRejectLog = t;
            if (logs.length > 200) logs.shift();
        };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        await waitFor(async () => {
            const r = await fetch(`${base}/_admin`);
            if (r.status !== 200) throw new Error(`status ${r.status}`);
        }, 15000, 'peak 实例 A 启动');
    });

    after(async () => {
        if (child) {
            child.kill('SIGTERM');
            await new Promise(resolve => {
                if (child.exitCode !== null) return resolve();
                child.once('exit', resolve);
                setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 2000); // 兜底强杀
            });
        }
    });

    it('endpoint peak：POST 携模型 → 429 + Retry-After 头 + 上游零转发', async () => {
        const before = upstreamRecords.length;
        const r = await fetch(`${base}/pk/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'm1' }) });
        assert.equal(r.status, 429);
        assert.equal((await r.json()).error, 'Rate limited: peak hours');
        const ra = Number(r.headers.get('retry-after'));
        assert.ok(Number.isInteger(ra) && ra >= 1 && ra <= 3600, 'Retry-After 应为秒级整数');
        await new Promise(res => setTimeout(res, 300));
        assert.equal(upstreamRecords.length, before, '不得转发上游');
        // 拒答日志含窗口摘要（spec peak-429：日志含级别/目标/窗口摘要/Retry-After）：
        // 摘要取配置的原始 HH:MM + spill 标注（spill 缺省 1）
        await waitFor(() => assert.ok(
            peakRejectLog.includes(`高峰拒答: 级别=endpoint 目标=/pk 窗口=${start}–${end}±1m`),
            '拒答日志应含窗口摘要',
        ), 5000, '拒答日志窗口摘要');
    });

    it('GET /pk/v1/models 放行（上游收到请求）', async () => {
        const before = upstreamRecords.length;
        const r = await fetch(`${base}/pk/v1/models`);
        assert.notEqual(r.status, 429);
        await waitFor(() => assert.ok(upstreamRecords.length > before), 5000, '上游记录');
    });

    it('T4-2: HEAD 与 OPTIONS 永不拦（上游按 method 收到请求）', async () => {
        const before = upstreamRecords.length;
        const rHead = await fetch(`${base}/pk/v1/models`, { method: 'HEAD' });
        assert.notEqual(rHead.status, 429);
        const rOpts = await fetch(`${base}/pk/c`, { method: 'OPTIONS' });
        assert.notEqual(rOpts.status, 429);
        await waitFor(() => assert.ok(
            upstreamRecords.slice(before).some(r => r.method === 'HEAD' && r.path === '/pk/v1/models')
            && upstreamRecords.slice(before).some(r => r.method === 'OPTIONS' && r.path === '/pk/c'),
            'HEAD/OPTIONS 请求应按原 method 转发上游',
        ), 5000, 'HEAD/OPTIONS 上游记录');
    });

    it('T4-3: 全天双窗（含跨午夜窗）恒段内：POST 恒 429', async () => {
        const r = await fetch(`${base}/pkall/c`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        assert.equal(r.status, 429, '双窗覆盖全天 24h，任意时刻 POST 应 429');
        assert.equal((await r.json()).error, 'Rate limited: peak hours');
    });

    it('T5-3: GET config endpoint 绑定条目 source=env（实例 A 无 ENDPOINTS_FILE）', async () => {
        const lr = await fetch(`${base}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(lr.status, 200, 'login 应成功');
        const adminCookie = lr.headers.get('set-cookie').split(';')[0];
        const r = await fetch(`${base}/_admin/api/config`, { headers: { Cookie: adminCookie } });
        assert.equal(r.status, 200);
        const cfg = await r.json();
        const epEntry = (cfg.peak && cfg.peak.bindings || []).find(b => b.level === 'endpoint' && b.key === 'e:/pk');
        assert.ok(epEntry, '应含 endpoint /pk 条目');
        assert.equal(epEntry.effective, true);
        assert.equal(epEntry.source, 'env', '无 ENDPOINTS_FILE 时端点 peak 来源标 env');
    });

    it('mapping peak：命中 pattern 拦、未命中放行', async () => {
        const rOpus = await fetch(`${base}/pkm/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'opus' }) });
        assert.equal(rOpus.status, 429);
        const rOther = await fetch(`${base}/pkm/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'sonnet' }) });
        assert.notEqual(rOther.status, 429);
    });

    it('backend env peak：/pkb POST 拦；/plain POST 放行', async () => {
        assert.equal((await fetch(`${base}/pkb/c`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 429);
        const rPlain = await fetch(`${base}/plain/c`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'm' }) });
        assert.notEqual(rPlain.status, 429);
    });

    it('非 JSON POST（路径尾段模型）过闸：仅 backend/endpoint 层参与', async () => {
        const r = await fetch(`${base}/pk/v1/complete/m1`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' });
        assert.equal(r.status, 429); // endpoint 层拦（mapping 恒 null，现行为保留）
    });

    it('窗外时段放行：第二实例窗口已结束 → POST 转发', async () => {
        // 本 describe 内第二次 spawn：同一 gated 形态但窗口整体在过去 → POST 应转发上游
        const echoUrl = `http://127.0.0.1:${echoPort}`; // it 运行期取值（echoPort 已就绪）
        const port2 = await findFreePort(25099);
        const base2 = `http://127.0.0.1:${port2}`;
        const child2 = spawn('bun', [APP_ENTRY], {
            env: {
                ...process.env,
                LISTEN_HOST: '127.0.0.1',
                LISTEN_PORT: String(port2),
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
                ENV_FILE: '',
                ENDPOINTS_FILE: '',
                BACKENDS: JSON.stringify({
                    up: { target: echoUrl },
                    gated: { target: echoUrl, peak: { tz: 'UTC', windows: [{ start: pastStart, end: pastEnd }] } },
                }),
                ENDPOINTS: JSON.stringify([{ path: '/pp', default_backend: 'gated' }]),
            },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
        });
        child2.stdout.resume();
        child2.stderr.resume();
        try {
            await waitFor(async () => {
                const r = await fetch(`${base2}/_admin`);
                if (r.status !== 200) throw new Error(`status ${r.status}`);
            }, 15000, 'peak 实例 A2 启动');
            const before = upstreamRecords.length;
            const r = await fetch(`${base2}/pp/c`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            assert.notEqual(r.status, 429, '窗外时段不得 429');
            await waitFor(() => assert.ok(upstreamRecords.length > before), 5000, '窗外转发上游记录');
        } finally {
            child2.kill('SIGTERM');
            await new Promise(resolve => {
                if (child2.exitCode !== null) return resolve();
                child2.once('exit', resolve);
                setTimeout(() => { try { child2.kill('SIGKILL'); } catch {} resolve(); }, 2000); // 兜底强杀
            });
        }
    });
});

// ---------- 赦免与状态（实例 C：ENV_FILE + ENDPOINTS_FILE 对象形态文件） ----------
// 与实例 A 同款动态窗口手法：活动窗 [m-5, m+55) 覆盖当前 UTC 时刻、两侧留足余量避开边界竞态。
describe('赦免与状态（实例 C）', () => {
    const hm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
    const nowUtcMinute = () => { const d = new Date(); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
    const m = nowUtcMinute();
    const start = hm((m - 5 + 1440) % 1440);
    const end = hm((m + 55) % 1440);
    const winPeak = { tz: 'UTC', windows: [{ start, end }] };

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-peak-c-'));
    const epJsonPath = path.join(tmp, 'endpoints.json');
    const envCPath = path.join(tmp, 'imp-c.env'); // 实例 C 用
    const envDPath = path.join(tmp, 'imp-d.env'); // 重启用例（实例 D）用，端口在用例运行期写入

    let child = null;
    let base = '';
    let cookies = null; // { admin, sudo }

    function writeEnvFile(file, p) {
        // 敏感键全配 ENV_FILE 唯一第一文件；BACKENDS 含 ov（env peak，将被文件的 backendPeaks 顶替）
        // 与 bffile（env 无 peak，由文件的 backendPeaks.bffile 赋峰——T5-2 文件后端峰生效路径）
        fs.writeFileSync(file, [
            'LISTEN_HOST=127.0.0.1',
            `LISTEN_PORT=${p}`,
            `ADMIN_PASSWORD=${PASSWORD}`,
            `SUDO_PASSWORD=${SUDO_PASS}`,
            `BACKENDS=${JSON.stringify({
                up: { target: `http://127.0.0.1:${echoPort}` },
                ov: { target: `http://127.0.0.1:${echoPort}`, peak: winPeak },
                bffile: { target: `http://127.0.0.1:${echoPort}` },
            })}`,
            `ENDPOINTS_FILE=${epJsonPath}`,
        ].join('\n'));
    }

    function spawnInstance(envFile) {
        // ENDPOINTS_FILE 显式置空防继承外部值；文件层定义经 mergeEnvFirstWins 优先于 baseEnv 兜底
        const c = spawn('bun', [APP_ENTRY], {
            env: { ...process.env, ENV_FILE: envFile, ENDPOINTS_FILE: '' },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
        });
        c.stdout.resume();
        c.stderr.resume();
        return c;
    }

    async function waitReady(url) {
        await waitFor(async () => {
            const r = await fetch(`${url}/_admin`);
            if (r.status !== 200) throw new Error(`status ${r.status}`);
        }, 15000, 'peak 实例启动');
    }

    async function login(url) {
        const lr = await fetch(`${url}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(lr.status, 200, 'login 应成功');
        const sr = await fetch(`${url}/_admin/api/sudo`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS }),
        });
        assert.equal(sr.status, 200, 'sudo 提权应成功');
        return {
            admin: lr.headers.get('set-cookie').split(';')[0],
            sudo: sr.headers.get('set-cookie').split(';')[0],
        };
    }

    async function killTree(c) {
        c.kill('SIGTERM');
        await new Promise(resolve => {
            if (c.exitCode !== null) return resolve();
            c.once('exit', resolve);
            setTimeout(() => { try { c.kill('SIGKILL'); } catch {} resolve(); }, 2000); // 兜底强杀
        });
    }

    const exemptReq = (body, cookie = cookies) => fetch(`${base}/_admin/api/peak/exempt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `${cookie.admin}; ${cookie.sudo}` },
        body: JSON.stringify(body),
    });
    const revokeReq = (body) => fetch(`${base}/_admin/api/peak/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `${cookies.admin}; ${cookies.sudo}` },
        body: JSON.stringify(body),
    });
    const postPe = (url = base) => fetch(`${url}/pe/c`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"model":"m"}' });

    before(async () => {
        // 初始 endpoints.json 为对象形态 {endpoints, backendPeaks}（Task 3 升级形态）：
        // /pe 端点带 peak（endpoint 层拦截用例），/pov 指向 ov（env peak 被文件 backendPeaks 顶替 → 放行），
        // /pbf 指向 bffile（文件 backendPeaks.bffile 赋峰 → backend 层拦，T5-2）
        fs.writeFileSync(epJsonPath, JSON.stringify({
            endpoints: [
                { path: '/pe', default_backend: 'up', peak: winPeak },
                { path: '/pov', default_backend: 'ov' },
                { path: '/pbf', default_backend: 'bffile' },
            ],
            backendPeaks: { bffile: winPeak },
        }));
        const p = await findFreePort(25099);
        base = `http://127.0.0.1:${p}`;
        writeEnvFile(envCPath, p);
        child = spawnInstance(envCPath);
        await waitReady(base);
        cookies = await login(base);
    });

    after(async () => {
        if (child) await killTree(child);
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('无 sudo → 403；sudo 赦免一次 → 放行；撤销 → 复拦', async () => {
        assert.equal((await postPe()).status, 429);
        const noSudo = await fetch(`${base}/_admin/api/peak/exempt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookies.admin },
            body: JSON.stringify({ level: 'endpoint', key: 'e:/pe', mode: 'once' }),
        });
        assert.equal(noSudo.status, 403);
        const ok = await exemptReq({ level: 'endpoint', key: 'e:/pe', mode: 'once' });
        assert.equal(ok.status, 200);
        const okBody = await ok.json();
        assert.equal(okBody.ok, true);
        assert.ok(okBody.exemptUntil > Date.now(), 'exemptUntil 应为未来时刻');
        assert.notEqual((await postPe()).status, 429, '赦免后应放行');
        await revokeReq({ level: 'endpoint', key: 'e:/pe', mode: 'once' });
        assert.equal((await postPe()).status, 429, '撤销后应复拦');
    });

    it('until 模式：过去时刻 400；未来时刻跨窗次放行', async () => {
        assert.equal((await exemptReq({ level: 'endpoint', key: 'e:/pe', mode: 'until', until: Date.now() - 1000 })).status, 400);
        const ok = await exemptReq({ level: 'endpoint', key: 'e:/pe', mode: 'until', until: Date.now() + 3600e3 });
        assert.equal(ok.status, 200);
        assert.notEqual((await postPe()).status, 429, 'until 赦免后应放行');
        await revokeReq({ level: 'endpoint', key: 'e:/pe' });
        assert.equal((await postPe()).status, 429, '撤销还原后应复拦');
    });

    it('GET config peak 段：三层绑定与 effective/source 标注；backendPeaks 键存在', async () => {
        const r = await fetch(`${base}/_admin/api/config`, { headers: { Cookie: `${cookies.admin}; ${cookies.sudo}` } });
        assert.equal(r.status, 200);
        const cfg = await r.json();
        assert.ok(cfg.backendPeaks !== null && typeof cfg.backendPeaks === 'object' && !Array.isArray(cfg.backendPeaks), 'backendPeaks 应为对象键');
        const bindings = cfg.peak && cfg.peak.bindings;
        assert.ok(Array.isArray(bindings), 'peak.bindings 应为数组');
        const epEntry = bindings.find(b => b.level === 'endpoint' && b.key === 'e:/pe');
        assert.ok(epEntry, '应含 endpoint /pe 条目');
        assert.equal(epEntry.effective, true);
        assert.equal(epEntry.source, 'file', 'ENDPOINTS_FILE 可用时端点 peak 来源标 file');
        assert.equal(epEntry.tz, 'UTC');
        assert.deepEqual(epEntry.windowsRaw, [{ start, end }]);
        assert.equal(epEntry.exemptUntil, 0, '无赦免时 exemptUntil 为 0');
        const ovEntry = bindings.find(b => b.level === 'backend' && b.key === 'b:ov');
        assert.ok(ovEntry, '应含被文件覆盖的 env peak 条目');
        assert.equal(ovEntry.effective, false, '被文件顶替的 env peak 标不生效');
        assert.equal(ovEntry.source, 'env');
        assert.deepEqual(ovEntry.windowsRaw, [{ start, end }]);
        assert.ok(!bindings.some(b => b.key === 'b:up'), '无 peak 且无覆盖的后端不出现在 bindings');
        assert.ok(!bindings.some(b => b.key === 'e:/pov'), '无 peak 的端点不出现在 bindings');
    });

    it('被覆盖 env peak 不拦：/pov POST 放行（计费安全默认的反向断言）', async () => {
        const before = upstreamRecords.length;
        const r = await fetch(`${base}/pov/c`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"model":"m"}' });
        assert.notEqual(r.status, 429, '被覆盖的 env peak 不得拦请求');
        await waitFor(() => assert.ok(upstreamRecords.length > before), 5000, 'pov 转发上游记录');
    });

    it('resolve 判定：blocked/until 随赦免变化', async () => {
        const resolveReq = () => fetch(`${base}/_admin/api/resolve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookies.admin },
            body: JSON.stringify({ endpointPath: '/pe', model: 'x' }),
        });
        const j1 = await (await resolveReq()).json();
        assert.equal(j1.peak.blocked, true, '无赦免时应判拦');
        assert.equal(j1.peak.level, 'endpoint');
        assert.equal(j1.peak.key, 'e:/pe');
        await exemptReq({ level: 'endpoint', key: 'e:/pe', mode: 'once' });
        const j2 = await (await resolveReq()).json();
        assert.equal(j2.peak.blocked, false, '赦免后应判放行');
        assert.ok(j2.peak.exemptUntil > Date.now(), '赦免后 exemptUntil 应为未来时刻');
        const jPov = await (await fetch(`${base}/_admin/api/resolve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookies.admin },
            body: JSON.stringify({ endpointPath: '/pov', model: 'x' }),
        })).json();
        assert.equal(jPov.peak, null, '无生效 peak 的解析 peak 恒 null');
        await revokeReq({ level: 'endpoint', key: 'e:/pe' });
        const j3 = await (await resolveReq()).json();
        assert.equal(j3.peak.blocked, true, '撤销还原后应复判拦');
    });

    it('SIGHUP 豁免保留；重启清零（独立实例 D）', async () => {
        // 赦免 → SIGHUP 热重载 → 等 1s → 放行仍成立（peakExempts 是内存态，reload 不清）
        await exemptReq({ level: 'endpoint', key: 'e:/pe', mode: 'once' });
        child.kill('SIGHUP');
        await new Promise(r => setTimeout(r, 1000));
        assert.notEqual((await postPe()).status, 429, 'SIGHUP 重载后赦免应保留');
        await revokeReq({ level: 'endpoint', key: 'e:/pe' });
        assert.equal((await postPe()).status, 429, '撤销后复拦（窗口仍覆盖当前时刻）');

        // 实例 D：spawn → 赦免 → SIGTERM 等退出 → 同 env 重 spawn → 429 复拦
        const portD = await findFreePort(25099);
        writeEnvFile(envDPath, portD);
        const baseD = `http://127.0.0.1:${portD}`;
        let d = spawnInstance(envDPath);
        try {
            await waitReady(baseD);
            const ck = await login(baseD);
            const ex = await fetch(`${baseD}/_admin/api/peak/exempt`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: `${ck.admin}; ${ck.sudo}` },
                body: JSON.stringify({ level: 'endpoint', key: 'e:/pe', mode: 'once' }),
            });
            assert.equal(ex.status, 200);
            assert.notEqual((await postPe(baseD)).status, 429, '实例 D 赦免后应放行');
            await killTree(d);
            d = spawnInstance(envDPath); // 同 env 重 spawn：peakExempts 随进程内存清零
            await waitReady(baseD);
            assert.equal((await postPe(baseD)).status, 429, '重启后赦免应清零复拦');
        } finally {
            await killTree(d);
        }
    });

    it('T5-2: file backendPeaks 生效——backend 层拦 + b:bffile 条目 effective/source=file', async () => {
        const before = upstreamRecords.length;
        const r = await fetch(`${base}/pbf/c`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"model":"m"}' });
        assert.equal(r.status, 429, 'backend 层（文件 peak）应拦 /pbf POST');
        const cfgR = await fetch(`${base}/_admin/api/config`, { headers: { Cookie: `${cookies.admin}; ${cookies.sudo}` } });
        assert.equal(cfgR.status, 200);
        const cfg = await cfgR.json();
        const bEntry = (cfg.peak && cfg.peak.bindings || []).find(b => b.level === 'backend' && b.key === 'b:bffile');
        assert.ok(bEntry, '应含 backend bffile 条目');
        assert.equal(bEntry.effective, true, '文件 backendPeaks 赋峰应生效');
        assert.equal(bEntry.source, 'file', '来源应标 file');
        assert.equal(bEntry.tz, 'UTC');
        assert.notEqual(r.status, 200);
        await new Promise(res => setTimeout(res, 300));
        assert.equal(upstreamRecords.length, before, '不得转发上游');
    });

    it('S9/§5.4: 豁免惰性清理——绑定消失后 GET config 清幽灵条目，还原后复拦（判别断言）', async () => {
        // 赦免 until（长时点，保证穿越整个用例仍"有效"）
        const ex = await exemptReq({ level: 'endpoint', key: 'e:/pe', mode: 'until', until: Date.now() + 3600e3 });
        assert.equal(ex.status, 200);
        assert.notEqual((await postPe()).status, 429, '赦免生效应放行');
        // 改写文件去掉 /pe 的 peak → SIGHUP → GET config（触发惰性清理）
        const original = fs.readFileSync(epJsonPath, 'utf8');
        const stripped = JSON.parse(original);
        delete stripped.endpoints.find(e => e.path === '/pe').peak;
        fs.writeFileSync(epJsonPath, JSON.stringify(stripped));
        child.kill('SIGHUP');
        await new Promise(r => setTimeout(r, 1000));
        const cfgR = await fetch(`${base}/_admin/api/config`, { headers: { Cookie: `${cookies.admin}; ${cookies.sudo}` } });
        assert.equal(cfgR.status, 200);
        // 还原文件 → SIGHUP → POST /pe 须复拦 429：若无清理，残留豁免会放行（判别断言）
        fs.writeFileSync(epJsonPath, original);
        child.kill('SIGHUP');
        await new Promise(r => setTimeout(r, 1000));
        assert.equal((await postPe()).status, 429, '幽灵豁免应被惰性清理，还原后复拦');
    });

    it('S10/T5-1: revoke 传非法 mode（对象）仍 200 幂等（审计回显清洗）', async () => {
        const evilMode = { evil: 1 };
        const r1 = await revokeReq({ level: 'endpoint', key: 'e:/pe', mode: evilMode });
        assert.equal(r1.status, 200, 'revoke 不校验 mode，非法值应仍 200');
        assert.equal((await r1.json()).ok, true);
        const r2 = await revokeReq({ level: 'endpoint', key: 'e:/pe', mode: evilMode });
        assert.equal(r2.status, 200, '重复 revoke 幂等（无赦免键同样 200）');
        // F3：key 含换行不崩路由（审计行由服务端 auditSafeKey 清洗，内容不可直接断言）
        const r3 = await revokeReq({ level: 'endpoint', key: 'e:/pe\nFORGED audit line', mode: 'once' });
        assert.equal(r3.status, 200, '换行 key 应幂等 200，不得伪造审计行或崩溃');
    });
});
