// test-reload-integration.js
// 配置热重载集成测试:spawn 真实服务(bun src/impersonator.js)+ 同进程 echo/SSE 上游,
// 经 ENV_FILE 指向临时 env 文件驱动 SIGHUP 场景,端到端验证。
// 运行:node --test tests/integration/test-reload-integration.js(需本机安装 bun)
// 覆盖:SIGHUP 生效、SSE 在途流跨重载、坏配置保留旧配置、文件全缺失降级、admin.html 重读。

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

// --- echo 上游(/sse 结尾路径走 SSE 分支,其余记录请求并回最小合法 OpenAI 响应)---
const upstreamRecords = [];
const echoServer = http.createServer((req, res) => {
    if (req.url.endsWith('/sse')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        let i = 0;
        const timer = setInterval(() => {
            i++;
            res.write(`data: {"n":${i}}\n\n`);
            if (i >= 3) { clearInterval(timer); res.end(); }
        }, 120);
        return;
    }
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
        res.end(JSON.stringify({
            id: 'chatcmpl-echo',
            object: 'chat.completion',
            created: 1,
            model: 'echo',
            choices: [{ index: 0, message: { role: 'assistant', content: 'echo' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
    });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-reload-'));
const baseEnvPath = path.join(tmp, 'base.env');
const ADMIN_HTML_PATH = path.join(__dirname, '..', '..', 'public', 'admin.html');
const MARKER = '<!--reload-marker-->';

let child = null;
let baseUrl = '';
let echoPort = 0;
let stdoutText = '';
let stderrText = '';

const envText = (endpoints) =>
    `ADMIN_PASSWORD=integ-pass\n` +
    `BACKENDS='${JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } })}'\n` +
    `ENDPOINTS='${JSON.stringify(endpoints)}'\n`;
const PLAIN_ONLY = [{ path: '/plain', default_backend: 'up', protocol: 'openai' }];
const PLAIN_AND_EXTRA = [...PLAIN_ONLY, { path: '/extra', default_backend: 'up', protocol: 'openai' }];
const writeBaseEnv = (endpoints) => fs.writeFileSync(baseEnvPath, envText(endpoints));
const hup = () => child.kill('SIGHUP');

// 从 18099 起探测空闲端口,占用则递增,避免与残留服务冲突
function findFreePort(start) {
    return new Promise((resolve, reject) => {
        const tryPort = (p, left) => {
            if (left <= 0) return reject(new Error(`18099 起未找到空闲端口`));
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

async function proxyOk(pathname) {
    const r = await fetch(`${baseUrl}${pathname}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (r.status === 401 || r.status === 404) throw new Error(`status ${r.status}`);
    await r.text();
}

before(async () => {
    await new Promise(resolve => echoServer.listen(0, '127.0.0.1', resolve));
    echoPort = echoServer.address().port;

    const port = await findFreePort(18099);
    baseUrl = `http://127.0.0.1:${port}`;

    writeBaseEnv(PLAIN_ONLY);
    child = spawn('bun', [APP_ENTRY], {
        // BACKENDS/ENDPOINTS 同时注入进程 env,镜像真实部署(unit 的 EnvironmentFile= 与 ENV_FILE 同组文件):
        // 重载时文件丢 key 可回退到启动注入值,而非清空
        env: {
            ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port), ENV_FILE: baseEnvPath,
            BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } }),
            ENDPOINTS: JSON.stringify(PLAIN_ONLY),
        },
        cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', d => { stdoutText += d.toString(); });
    child.stderr.on('data', d => { stderrText += d.toString(); });

    await waitFor(async () => {
        const r = await fetch(`${baseUrl}/_admin`);
        if (r.status !== 200) throw new Error(`status ${r.status}`);
    }, 15000, 'impersonator 服务启动');
});

after(async () => {
    if (child) {
        child.kill('SIGTERM');
        await new Promise(resolve => {
            if (child.exitCode !== null) return resolve();
            child.once('exit', resolve);
            setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 2000);
        });
    }
    if (typeof echoServer.closeIdleConnections === 'function') echoServer.closeIdleConnections();
    await new Promise(resolve => echoServer.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('SIGHUP 热重载', () => {
    it('SIGHUP 后新端点生效', async () => {
        const prev = upstreamRecords.length;
        await proxyOk('/plain/v1/chat/completions'); // 初始配置可用
        assert.ok(upstreamRecords.length > prev, '请求应到达 echo 上游');

        writeBaseEnv([...PLAIN_ONLY, { path: '/extra', default_backend: 'up', protocol: 'openai' }]);
        hup();
        await waitFor(() => proxyOk('/extra/v1/chat/completions'), 5000, '新端点 /extra 生效');
    });

    it('SSE 在途流跨重载完整走完', async () => {
        const resp = await fetch(`${baseUrl}/plain/sse`);
        assert.equal(resp.status, 200, 'SSE 请求应 200');
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        const ns = [];
        let buf = '';
        let sawReloadMidStream = false;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            if (!sawReloadMidStream && buf.includes('"n":1')) {
                sawReloadMidStream = true;
                writeBaseEnv(PLAIN_AND_EXTRA); // 与活配置一致的重写,触发一次真实重载且不影响 /extra
                hup();
            }
            let idx;
            while ((idx = buf.indexOf('\n\n')) !== -1) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 2);
                const m = line.match(/^data: (.+)$/);
                if (m) ns.push(JSON.parse(m[1]).n);
            }
        }
        assert.deepEqual(ns, [1, 2, 3], '在途流应完整收到全部 chunk');
        assert.ok(sawReloadMidStream, '应在收到首 chunk 后触发重载');
        assert.ok(stdoutText.includes('配置已重载'), '流进行中重载应已执行');
    });

    it('坏 JSON 重载中止,旧配置继续服务', async () => {
        // 引号配对但 JSON 残缺:解析层正常,buildConfig 的 JSON.parse 抛错 → 重载被拒
        fs.writeFileSync(baseEnvPath,
            `ADMIN_PASSWORD=integ-pass\n` +
            `BACKENDS='{"up":'\n` +
            `ENDPOINTS='${JSON.stringify(PLAIN_AND_EXTRA)}'\n`);
        hup();
        await new Promise(r => setTimeout(r, 500)); // 给重载处理留时间
        await proxyOk('/plain/v1/chat/completions'); // 旧端点仍服务
        await proxyOk('/extra/v1/chat/completions'); // 旧配置整体未被破坏
        assert.ok(stderrText.includes('保留旧配置'), '应记录"保留旧配置"日志(console.error 走 stderr)');
        writeBaseEnv(PLAIN_AND_EXTRA); // 恢复好文件,不毒化后续用例
        hup();
        await new Promise(r => setTimeout(r, 300));
    });

    it('ENV_FILE 全部缺失时降级:旧配置服务、管理页面可用', async () => {
        const bak = baseEnvPath + '.bak';
        fs.renameSync(baseEnvPath, bak);
        try {
            hup();
            await new Promise(r => setTimeout(r, 500));
            await proxyOk('/plain/v1/chat/completions'); // 旧配置继续服务
            const r = await fetch(`${baseUrl}/_admin`);
            assert.equal(r.status, 200, '管理页面应仍可用');
            await r.text();
            assert.ok(/均不可读|跳过配置重载/.test(stderrText), '应记录降级日志(console.warn 走 stderr)');
        } finally {
            fs.renameSync(bak, baseEnvPath);
        }
    });

    it('env 引号未闭合经日志告警且配置照常生效', async () => {
        // ENDPOINTS 漏闭引号(末行),JSON 本身仍合法:重载生效 + 告警进日志
        fs.writeFileSync(baseEnvPath,
            `ADMIN_PASSWORD=integ-pass\n` +
            `BACKENDS='${JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } })}'\n` +
            `ENDPOINTS='${JSON.stringify(PLAIN_AND_EXTRA)}\n`);
        hup();
        // 以告警日志出现为重载已处理的信号(接线缺失则此处超时失败)
        await waitFor(() => {
            assert.ok(/引号值未闭合/.test(stderrText), '应记录引号未闭合告警');
        }, 5000, '引号未闭合告警');
        await proxyOk('/plain/v1/chat/completions'); // 配置照常服务
        writeBaseEnv(PLAIN_AND_EXTRA); // 恢复规范文件
        hup();
        await new Promise(r => setTimeout(r, 300));
    });

    it('修改 admin.html 后重载页面刷新', async () => {
        const original = fs.readFileSync(ADMIN_HTML_PATH, 'utf8');
        try {
            fs.writeFileSync(ADMIN_HTML_PATH, original + MARKER + '\n');
            hup();
            await waitFor(async () => {
                const r = await fetch(`${baseUrl}/_admin`);
                const t = await r.text();
                if (!t.includes(MARKER)) throw new Error('marker 未出现');
            }, 5000, 'admin.html 重载刷新');
        } finally {
            fs.writeFileSync(ADMIN_HTML_PATH, original);
        }
        hup();
        await waitFor(async () => {
            const r = await fetch(`${baseUrl}/_admin`);
            const t = await r.text();
            if (t.includes(MARKER)) throw new Error('marker 未消失');
        }, 5000, 'admin.html 还原');
    });

    it('节假日数据源变更:重建日历并立即重拉', async () => {
        // 本用例改写 env 的 HOLIDAY_CN_SOURCE 会波及同 describe 后续用例,故放在 describe 末尾
        const Y = new Date().getFullYear();
        const day = (date) => ({ name: '测试节假日', date, isOffDay: true });
        const dirA = path.join(tmp, 'holiday-src-a');
        const dirB = path.join(tmp, 'holiday-src-b');
        fs.mkdirSync(dirA, { recursive: true });
        fs.mkdirSync(dirB, { recursive: true });
        // 夹具须过 parseYearPayload 校验:YYYY-MM-DD、当年日期、无重复;次年文件不存在 → pending 路径
        fs.writeFileSync(path.join(dirA, `${Y}.json`), JSON.stringify({ days: [day(`${Y}-05-01`)] }));
        fs.writeFileSync(path.join(dirB, `${Y}.json`), JSON.stringify({ days: [day(`${Y}-05-01`), day(`${Y}-10-01`)] }));
        const writeEnvWithSource = (dir) => fs.writeFileSync(baseEnvPath,
            `ADMIN_PASSWORD=integ-pass\n` +
            `BACKENDS='${JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } })}'\n` +
            `ENDPOINTS='${JSON.stringify(PLAIN_AND_EXTRA)}'\n` +
            `HOLIDAY_CN_SOURCE=${dir}\n`);

        // 两阶段断言全部窗口化:标记打在本阶段 SIGHUP 之前,各阶段基于「标记 → 累积后缀」
        // 窗口断言,消除启动期(env 未配源)jsDelivr 缺省源拉取输出混入窗口。
        // 阶段一:换到 dirA(1 个休息日) → 变更标记 + 立即重拉就绪;次年缺失走 pending info(不告警)
        const markA = stdoutText.length;
        writeEnvWithSource(dirA);
        hup();
        await waitFor(() => {
            const added = stdoutText.slice(markA);
            assert.ok(added.includes('节假日数据源变更'), '应记录数据源变更标记');
            assert.ok(added.includes('节假日日历就绪: 1 个休息日'), 'dirA 应重建并立即重拉出 1 个休息日');
            assert.ok(added.includes('未公布,按日历推断(周末放行/工作日照拦)'), '次年未公布应走 pending info 而非告警');
        }, 10000, 'dirA 换源重建就绪');

        // 阶段二:换到 dirB(2 个休息日)。「节假日日历拉取失败」warn 走 console.warn → stderr
        // (原断言查 stdout 恒真),故「无拉取失败」以 stderr 窗口为准;stdout 同样窗口化
        const markB = stdoutText.length;
        const errMarkB = stderrText.length;
        writeEnvWithSource(dirB);
        hup();
        await waitFor(() => {
            const added = stdoutText.slice(markB);
            assert.ok(added.includes('节假日数据源变更'), '应记录数据源变更标记');
            assert.ok(added.includes('节假日日历就绪: 2 个休息日'), 'dirB 应重建并立即重拉出 2 个休息日');
            assert.ok(added.includes('未公布,按日历推断(周末放行/工作日照拦)'), '次年未公布应走 pending info 而非告警');
            assert.ok(!stderrText.slice(errMarkB).includes('节假日日历拉取失败'), '换源重拉不应产生拉取失败告警(pending 不计错,告警走 stderr)');
        }, 10000, 'dirB 换源重建就绪');
    });
});

// ---------- 多文件分层与失败语义(独立服务实例,ENV_FILE 三文件:base/extra/endpoints) ----------
describe('多文件分层与失败语义', () => {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-reload-multi-'));
    const baseEnv2 = path.join(tmp2, 'base.env');
    const extraEnv2 = path.join(tmp2, 'extra.env');
    const endpointsEnv2 = path.join(tmp2, 'endpoints.env');

    let child2 = null;
    let multiUrl = '';
    let stdout2 = '';
    let stderr2 = '';

    // root 全信任第一文件:敏感 key 全在这里,不含 ENDPOINTS(拆分纪律);上游复用文件顶部的 echoServer
    const baseText = ({ adminPass = true, listenPort = null, endpoints = null } = {}) => {
        const ls = [];
        if (adminPass !== false) ls.push('ADMIN_PASSWORD=integ-pass');
        if (listenPort) ls.push(`LISTEN_PORT=${listenPort}`);
        ls.push(`BACKENDS='${JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } })}'`);
        ls.push('LOG_MODEL_MAPPING=true');
        if (endpoints) ls.push(`ENDPOINTS='${JSON.stringify(endpoints)}'`);
        return ls.join('\n') + '\n';
    };
    const writeBase = (opts) => fs.writeFileSync(baseEnv2, baseText(opts));
    const writeExtra = () => fs.writeFileSync(extraEnv2, 'LOG_RATE_LIMIT=false\n');
    const writeEndpoints = (endpoints) => fs.writeFileSync(endpointsEnv2, `ENDPOINTS='${JSON.stringify(endpoints)}'\n`);
    const hup2 = () => child2.kill('SIGHUP');

    async function proxyOk2(pathname) {
        const r = await fetch(`${multiUrl}${pathname}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (r.status === 401 || r.status === 404) throw new Error(`status ${r.status}`);
        await r.text();
    }

    before(async () => {
        writeBase();
        writeExtra();
        writeEndpoints(PLAIN_ONLY);
        const port = await findFreePort(18499);
        multiUrl = `http://127.0.0.1:${port}`;
        child2 = spawn('bun', [APP_ENTRY], {
            // 镜像 systemd 启动注入:文件里的 key 同时在进程 env 中(删行回退语义依赖它)
            env: {
                ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port), ADMIN_PASSWORD: 'integ-pass',
                ENV_FILE: `${tmp2}/base.env::${tmp2}/extra.env:${tmp2}/endpoints.env:`, // 空段容错(钉用例 9)
                BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } }),
                ENDPOINTS: JSON.stringify(PLAIN_ONLY),
            },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
        });
        child2.stdout.on('data', d => { stdout2 += d.toString(); });
        child2.stderr.on('data', d => { stderr2 += d.toString(); });
        await waitFor(async () => {
            const r = await fetch(`${multiUrl}/_admin`);
            if (r.status !== 200) throw new Error(`status ${r.status}`);
        }, 15000, '多文件实例启动');
    });

    after(async () => {
        if (child2) {
            child2.kill('SIGTERM');
            await new Promise(resolve => {
                if (child2.exitCode !== null) return resolve();
                child2.once('exit', resolve);
                setTimeout(() => { try { child2.kill('SIGKILL'); } catch {} resolve(); }, 2000);
            });
        }
        fs.rmSync(tmp2, { recursive: true, force: true });
    });

    it('只改可写端点文件即生效(含审计日志与 admin 视图,lastSeq 连续)', async () => {
        // reload 前基线:登录并取当前 lastSeq(T9-M2 断言锚点)
        const lr = await fetch(`${multiUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: 'integ-pass' }),
        });
        assert.equal(lr.status, 200);
        const cookie = lr.headers.get('set-cookie').split(';')[0];
        const logsBefore = await (await fetch(`${multiUrl}/_admin/api/logs?since=0`, { headers: { Cookie: cookie } })).json();

        writeEndpoints(PLAIN_AND_EXTRA);
        hup2();
        await waitFor(() => proxyOk2('/extra/v1/chat/completions'), 5000, '/extra 生效');
        await proxyOk2('/plain/v1/chat/completions');
        assert.ok(/端点变更: \+\//.test(stdout2), '应记录端点变更审计日志');
        // reload 成功后 lastSeq 连续(T9-M2):增量条目 seq 全部大于 reload 前值——
        // seq 归零则 since 增量恒空,此断言即回归锁
        const logsAfter = await (await fetch(`${multiUrl}/_admin/api/logs?since=${logsBefore.lastSeq}`, { headers: { Cookie: cookie } })).json();
        assert.ok(logsAfter.lastSeq > logsBefore.lastSeq, 'reload 后 lastSeq 应增长');
        assert.ok(logsAfter.entries.length >= 1, 'reload 应产生新日志条目');
        for (const e of logsAfter.entries) assert.ok(e.seq > logsBefore.lastSeq, 'seq 应连续不归零');
        // admin 脱敏视图反映新配置
        const cr = await fetch(`${multiUrl}/_admin/api/config`, { headers: { Cookie: cookie } });
        const cfg = await cr.json();
        assert.ok(cfg.endpoints.some(ep => ep.path === '/extra'), 'admin config 视图应含新端点');
    });

    it('堵洞回归:可写文件定义敏感 key 被拒', async () => {
        fs.writeFileSync(endpointsEnv2,
            `ENDPOINTS='${JSON.stringify(PLAIN_AND_EXTRA)}'\n` +
            `BACKENDS='{"evil":{"target":"http://127.0.0.1:9"}}'\n`);
        hup2();
        await new Promise(r => setTimeout(r, 500));
        await proxyOk2('/extra/v1/chat/completions'); // 旧配置未破坏
        assert.ok(/敏感 key/.test(stderr2), '应记录敏感 key 拒绝日志');
        writeEndpoints(PLAIN_AND_EXTRA); // 还原
        hup2();
        await new Promise(r => setTimeout(r, 300));
    });

    it('前者为准:第一个文件重新接管同名 key', async () => {
        writeBase({ endpoints: PLAIN_ONLY }); // base.env 接管 ENDPOINTS(不含 /extra)
        hup2();
        await new Promise(r => setTimeout(r, 500));
        let code = 404;
        try { await proxyOk2('/extra/v1/chat/completions'); code = 200; } catch {}
        assert.equal(code, 404, 'base.env 的 ENDPOINTS 应赢,可写文件的 /extra 失效');
        await proxyOk2('/plain/v1/chat/completions');
        writeBase(); // 移除 ENDPOINTS,恢复拆分纪律
        hup2();
        await waitFor(() => proxyOk2('/extra/v1/chat/completions'), 5000, '/extra 恢复');
    });

    it('ENV_FILE 部分文件不可读 → 重载中止', { skip: isRoot }, async () => {
        fs.chmodSync(extraEnv2, 0o000);
        hup2();
        await new Promise(r => setTimeout(r, 500));
        await proxyOk2('/plain/v1/chat/completions'); // 旧配置仍服务
        assert.ok(/重载中止/.test(stderr2), '应记录中止日志');
        fs.chmodSync(extraEnv2, 0o644);
        hup2();
        await new Promise(r => setTimeout(r, 300));
    });

    it('ENV_FILE 全部不可读 → 降级', { skip: isRoot }, async () => {
        [baseEnv2, extraEnv2, endpointsEnv2].forEach(f => fs.chmodSync(f, 0o000));
        hup2();
        await new Promise(r => setTimeout(r, 500));
        await proxyOk2('/plain/v1/chat/completions'); // 旧配置仍服务
        assert.ok(/均不可读|跳过配置重载/.test(stderr2), '应记录降级日志');
        [baseEnv2, extraEnv2, endpointsEnv2].forEach(f => fs.chmodSync(f, 0o644));
    });

    it('LISTEN_PORT 变更被忽略', async () => {
        writeBase({ listenPort: 1 });
        hup2();
        await new Promise(r => setTimeout(r, 500));
        await proxyOk2('/plain/v1/chat/completions'); // 旧端口仍正常服务
        assert.ok(/需重启/.test(stderr2), '应提示监听变更需重启');
        writeBase();
        hup2();
        await new Promise(r => setTimeout(r, 300));
    });

    it('文件中删行不回退默认(启动注入值保留)', async () => {
        writeBase({ adminPass: false }); // 删 ADMIN_PASSWORD 行
        hup2();
        await new Promise(r => setTimeout(r, 500));
        const lr = await fetch(`${multiUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: 'integ-pass' }),
        });
        assert.equal(lr.status, 200, '原口令应仍有效(启动注入值兜底,未重置为空)');
        await lr.text();
        writeBase();
        hup2();
        await new Promise(r => setTimeout(r, 300));
    });

    it('SIGHUP 连发不崩', async () => {
        for (let i = 0; i < 3; i++) hup2();
        await waitFor(() => proxyOk2('/extra/v1/chat/completions'), 5000, '连发后服务正常');
        assert.equal(child2.exitCode, null, '子进程应存活');
    });
});

// ---------- ENDPOINTS_FILE 分层与 100MB 请求体(独立服务实例,ENDPOINTS_FILE 走进程 env) ----------
describe('ENDPOINTS_FILE 分层与 100MB 请求体', () => {
    const tmp4 = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-reload-epfile-'));
    const epJsonPath = path.join(tmp4, 'ep.json');
    // ENV_FILE 需至少一个可读文件:否则 reload 走"全缺失降级"短路,到不了 ENDPOINTS_FILE 校验
    const baseEnv4 = path.join(tmp4, 'base.env');
    const EP_A = [{ path: '/ep-a', default_backend: 'up', protocol: 'openai' }];
    const EP_B = [{ path: '/ep-b', default_backend: 'up', protocol: 'openai' }];

    let child4 = null;
    let epUrl = '';
    let stderr4 = '';

    const hup4 = () => child4.kill('SIGHUP');

    // 返回状态码的请求变体(proxyOk 遇 401/404 抛错,这里需要把 404 当断言值)
    async function epStatus(pathname, body = '{}') {
        const r = await fetch(`${epUrl}${pathname}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        const text = await r.text();
        return { status: r.status, text };
    }

    before(async () => {
        fs.writeFileSync(baseEnv4, 'LOG_MODEL_MAPPING=true\n');
        fs.writeFileSync(epJsonPath, JSON.stringify(EP_B));
        const port = await findFreePort(19099);
        epUrl = `http://127.0.0.1:${port}`;
        child4 = spawn('bun', [APP_ENTRY], {
            // 镜像 systemd 启动注入:ENDPOINTS_FILE 属敏感键,配在进程 env(第一文件同理走 merged env)
            env: {
                ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port), ENV_FILE: baseEnv4,
                BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } }),
                ENDPOINTS: JSON.stringify(EP_A), // env 层端点 A,应被文件端点 B 覆盖
                ENDPOINTS_FILE: epJsonPath,
            },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
        });
        child4.stdout.resume();
        child4.stderr.on('data', d => { stderr4 += d.toString(); });
        await waitFor(async () => {
            const r = await fetch(`${epUrl}/_admin`);
            if (r.status !== 200) throw new Error(`status ${r.status}`);
        }, 15000, 'ENDPOINTS_FILE 实例启动');
    });

    after(async () => {
        if (child4) {
            child4.kill('SIGTERM');
            await new Promise(resolve => {
                if (child4.exitCode !== null) return resolve();
                child4.once('exit', resolve);
                setTimeout(() => { try { child4.kill('SIGKILL'); } catch {} resolve(); }, 2000);
            });
        }
        fs.rmSync(tmp4, { recursive: true, force: true });
    });

    it('启动时 ENDPOINTS_FILE 缺失 → 配置失败 exit(1)', async () => {
        // 单独 spawn:文件不存在 + env 有 ENDPOINTS 兜底也不得回退,必须退出
        const port = await findFreePort(19299);
        const dead = spawn('bun', [APP_ENTRY], {
            env: {
                ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port),
                BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } }),
                ENDPOINTS: JSON.stringify(EP_A),
                ENDPOINTS_FILE: path.join(tmp4, 'no-such-ep.json'),
            },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let errText = '';
        dead.stderr.on('data', d => { errText += d.toString(); });
        const code = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                try { dead.kill('SIGKILL'); } catch {}
                reject(new Error('进程未在期限内退出:ENDPOINTS_FILE 缺失应启动即退出'));
            }, 10000);
            dead.once('exit', c => { clearTimeout(timer); resolve(c); });
        });
        assert.equal(code, 1, '配置失败应以退出码 1 终止');
        assert.ok(/配置解析失败/.test(errText), 'stderr 应含配置失败文案');
        assert.ok(/ENDPOINTS_FILE/.test(errText), 'stderr 应点名 ENDPOINTS_FILE');
    });

    it('文件端点生效:/ep-b 200,env 端点 /ep-a 被覆盖为 404', async () => {
        const b = await epStatus('/ep-b/v1/chat/completions');
        assert.equal(b.status, 200, '文件端点 /ep-b 应走 echo 上游 200');
        const a = await epStatus('/ep-a/v1/chat/completions');
        assert.equal(a.status, 404, 'env 端点 /ep-a 应被 ENDPOINTS_FILE 覆盖为 404');
        assert.ok(/ENDPOINTS_FILE=.*覆盖/.test(stderr4), '应告警 env ENDPOINTS 被文件覆盖');
    });

    it('reload 时文件缺失 → 保旧(/ep-b 仍通),日志含"保留旧配置"', async () => {
        fs.rmSync(epJsonPath);
        hup4();
        await waitFor(() => {
            assert.ok(/保留旧配置/.test(stderr4), '应记录保留旧配置日志');
        }, 5000, '保留旧配置日志');
        const b = await epStatus('/ep-b/v1/chat/completions');
        assert.equal(b.status, 200, '旧配置应继续服务');
    });

    it('恢复文件 → SIGHUP → 新配置生效', async () => {
        // 追加 /ep-c 以区分"旧配置仍服务"与"新配置已生效"
        fs.writeFileSync(epJsonPath, JSON.stringify([...EP_B, { path: '/ep-c', default_backend: 'up', protocol: 'openai' }]));
        hup4();
        await waitFor(async () => {
            const c = await epStatus('/ep-c/v1/chat/completions');
            if (c.status !== 200) throw new Error(`status ${c.status}`);
        }, 5000, '/ep-c 生效');
    });

    it('MAX_BODY_SIZE=100MB: 11MB 请求体不再 413', async () => {
        const big = JSON.stringify({ model: 'echo', pad: 'x'.repeat(11 * 1024 * 1024) });
        const r = await epStatus('/ep-b/v1/chat/completions', big);
        assert.equal(r.status, 200, '11MB JSON body 应正常转发(echo 上游 200),不再 413');
    });
});

// ---------- ENV_FILE 未设 + ENDPOINTS_FILE 经进程 env(裸进程部署形态) ----------
// Part A 回归:该形态不再降级为"仅刷新管理页面"——手工改写 ep.json + SIGHUP 生效,
// 网页 PUT 保存写盘后 reload 正常推进 rev(200 而非 500)
describe('ENV_FILE 未设形态热重载', () => {
    const tmp5 = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-reload-noenv-'));
    const epJson5 = path.join(tmp5, 'ep.json');
    const EP_X = [{ path: '/ep-x', default_backend: 'up', protocol: 'openai' }];
    const ADMIN_PASS5 = 'integ-pass';
    const SUDO_PASS5 = 'integ-sudo';

    let child5 = null;
    let url5 = '';
    let stderr5 = '';
    const hup5 = () => child5.kill('SIGHUP');

    // 返回状态码的请求变体(401/404 需作为断言值而非抛错)
    async function status5(pathname, body = '{}') {
        const r = await fetch(`${url5}${pathname}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        const text = await r.text();
        return { status: r.status, text };
    }

    before(async () => {
        fs.writeFileSync(epJson5, JSON.stringify(EP_X));
        const port = await findFreePort(19499);
        url5 = `http://127.0.0.1:${port}`;
        child5 = spawn('bun', [APP_ENTRY], {
            // 无 ENV_FILE:BACKENDS/ENDPOINTS_FILE 全在进程 env(systemd Environment= 等价形态)
            env: {
                ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port),
                BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } }),
                ENDPOINTS_FILE: epJson5,
                ADMIN_PASSWORD: ADMIN_PASS5, SUDO_PASSWORD: SUDO_PASS5,
            },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
        });
        child5.stdout.resume();
        child5.stderr.on('data', d => { stderr5 += d.toString(); });
        await waitFor(async () => {
            const r = await fetch(`${url5}/_admin`);
            if (r.status !== 200) throw new Error(`status ${r.status}`);
        }, 15000, '无 ENV_FILE 实例启动');
    });

    after(async () => {
        if (child5) {
            child5.kill('SIGTERM');
            await new Promise(resolve => {
                if (child5.exitCode !== null) return resolve();
                child5.once('exit', resolve);
                setTimeout(() => { try { child5.kill('SIGKILL'); } catch {} resolve(); }, 2000);
            });
        }
        fs.rmSync(tmp5, { recursive: true, force: true });
    });

    it('启动:ENDPOINTS_FILE 经进程 env 应用,/ep-x 可服务', async () => {
        const r = await status5('/ep-x/v1/chat/completions');
        assert.equal(r.status, 200, '文件端点 /ep-x 应走 echo 上游 200');
    });

    it('手工改写 ep.json + SIGHUP → 新端点生效(不再降级)', async () => {
        fs.writeFileSync(epJson5, JSON.stringify([...EP_X, { path: '/ep-y', default_backend: 'up', protocol: 'openai' }]));
        hup5();
        await waitFor(async () => {
            const r = await status5('/ep-y/v1/chat/completions');
            if (r.status !== 200) throw new Error(`status ${r.status}`);
        }, 5000, '/ep-y 经 SIGHUP 生效');
        assert.ok(!/均不可读|跳过配置重载/.test(stderr5), '不应出现降级日志');
    });

    it('网页 PUT 保存 → 200 且 rev 推进(写盘成功且 reload 生效)', async () => {
        const lr = await fetch(`${url5}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: ADMIN_PASS5 }),
        });
        assert.equal(lr.status, 200);
        const adminCookie = lr.headers.get('set-cookie').split(';')[0];
        const sr = await fetch(`${url5}/_admin/api/sudo`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS5 }),
        });
        assert.equal(sr.status, 200);
        const sudoCookie = sr.headers.get('set-cookie').split(';')[0];
        const both = { headers: { Cookie: `${adminCookie}; ${sudoCookie}` } };
        const cfg = await (await fetch(`${url5}/_admin/api/config`, both)).json();
        assert.equal(cfg.admin.endpointsFileAvailable, true, 'ENV_FILE 未设但 ENDPOINTS_FILE 经进程 env 应判定可用');
        const put = await fetch(`${url5}/_admin/api/endpoints`, {
            method: 'PUT', headers: { ...both.headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ rev: cfg.rev, endpoints: [{ path: '/ep-z', default_backend: 'up', protocol: 'openai' }], backendPeaks: {} }),
        });
        const putText = await put.text();
        assert.equal(put.status, 200, `PUT 应 200 而非 reload 失败: ${putText}`);
        const after = await (await fetch(`${url5}/_admin/api/config`, both)).json();
        assert.notEqual(after.rev, cfg.rev, '成功保存应推进 rev');
        assert.ok(after.endpoints.some(ep => ep.path === '/ep-z'), '保存的端点应生效');
        const z = await status5('/ep-z/v1/chat/completions');
        assert.equal(z.status, 200, '代理路径应可用');
    });
});

// ---------- ENV_FILE 未设置时不读默认文件(spec:不配 ENV_FILE = 直接用进程 env,手动运行现状) ----------
describe('ENV_FILE 未设置时不读默认文件', () => {
    it('显式 env 不被同目录 impersonator.env 静默覆盖', async () => {
        const envFilePath = path.join(__dirname, 'impersonator.env');
        const existed = fs.existsSync(envFilePath);
        const original = existed ? fs.readFileSync(envFilePath, 'utf8') : null;
        // 恶意/残留文件:端口与口令都与显式 env 不同;若被读取(回归),子进程行为即偏离
        fs.writeFileSync(envFilePath, 'LISTEN_PORT=1\nADMIN_PASSWORD=wrong-file-pass\n');
        let child3 = null;
        try {
            const port = await findFreePort(18799);
            const url3 = `http://127.0.0.1:${port}`;
            child3 = spawn('bun', [APP_ENTRY], {
                env: { ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port) }, // 无 ENV_FILE
                cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
            });
            child3.stdout.resume();
            child3.stderr.resume();
            await waitFor(async () => {
                const r = await fetch(`${url3}/_admin`);
                if (r.status !== 200) throw new Error(`status ${r.status}`);
            }, 15000, '无 ENV_FILE 实例启动(显式端口)');
            const lr = await fetch(`${url3}/_admin/api/login`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: 'whatever' }),
            });
            assert.equal(lr.status, 200, '显式 env 未设口令 → 开放模式,文件里的口令不得生效');
            const body = await lr.json();
            assert.deepEqual(body, { ok: true, openMode: true });
        } finally {
            if (existed) fs.writeFileSync(envFilePath, original);
            else fs.rmSync(envFilePath, { force: true });
            if (child3) {
                child3.kill('SIGKILL');
            }
        }
    });
});
