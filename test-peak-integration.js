// test-peak-integration.js
// 高峰时段 429 拒答 集成测试：spawn 真实服务（bun impersonator.js）+ 同进程极简 echo 上游，端到端验证。
// 运行：node --test test-peak-integration.js（需本机安装 bun）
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

        child = spawn('bun', ['impersonator.js'], {
            // ENDPOINTS_FILE 显式置空防继承外部值；文件层定义经 mergeEnvFirstWins 优先于 baseEnv 兜底
            env: { ...process.env, ENV_FILE: envFilePath, ENDPOINTS_FILE: '' },
            cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'],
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
        const ghost = await put(cookie, {
            rev: cfg2.rev,
            endpoints: eps,
            backendPeaks: { ghost: { tz: 'UTC', windows: [{ start: '09:00', end: '10:00' }] } },
        });
        assert.equal(ghost.status, 400, 'backendPeaks 引用未知后端应 400');
        assert.match((await ghost.json()).error, /未定义的后端/);
        const diskAfter = JSON.parse(fs.readFileSync(epJsonPath, 'utf8'));
        assert.deepEqual(diskAfter.backendPeaks, {}, '校验失败不得写盘');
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

    before(async () => {
        // echoUrl 须在 hook 运行期取值（文件加载时 echoPort 尚为 0）
        const echoUrl = `http://127.0.0.1:${echoPort}`;
        const port = await findFreePort(25099);
        base = `http://127.0.0.1:${port}`;
        // 实例 A：无 ENV_FILE（显式置空防继承外部值），敏感键之外的 BACKENDS/ENDPOINTS 直接走进程 env
        child = spawn('bun', ['impersonator.js'], {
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
                // 端点匹配是 startsWith 前缀语义（先到先得）：/pkm、/pkb 必须排在 /pk 之前，
                // 否则被 /pk 遮蔽（请求全落 endpoint peak 层，mapping/backend 层用例失效）
                ENDPOINTS: JSON.stringify([
                    { path: '/pkm', default_backend: 'up', mappings: [{ pattern: '^opus$', target_backend: 'up', peak: { tz: 'UTC', windows: [{ start, end }] } }] },
                    { path: '/pkb', default_backend: 'gated' },
                    { path: '/pk', default_backend: 'up', peak: { tz: 'UTC', windows: [{ start, end }] } },
                    { path: '/plain', default_backend: 'up' },
                ]),
            },
            cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout.resume();
        child.stderr.resume();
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
    });

    it('GET /pk/v1/models 放行（上游收到请求）', async () => {
        const before = upstreamRecords.length;
        const r = await fetch(`${base}/pk/v1/models`);
        assert.notEqual(r.status, 429);
        await waitFor(() => assert.ok(upstreamRecords.length > before), 5000, '上游记录');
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
        const child2 = spawn('bun', ['impersonator.js'], {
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
            cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'],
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
