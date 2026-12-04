// test-reload-integration.js
// 配置热重载集成测试:spawn 真实服务(bun impersonator.js)+ 同进程 echo/SSE 上游,
// 经 ENV_FILE 指向临时 env 文件驱动 SIGHUP 场景,端到端验证。
// 运行:node --test test-reload-integration.js(需本机安装 bun)
// 覆盖:SIGHUP 生效、SSE 在途流跨重载、坏配置保留旧配置、文件全缺失降级、admin.html 重读。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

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
const ADMIN_HTML_PATH = path.join(__dirname, 'admin.html');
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
    child = spawn('bun', ['impersonator.js'], {
        // BACKENDS/ENDPOINTS 同时注入进程 env,镜像真实部署(unit 的 EnvironmentFile= 与 ENV_FILE 同组文件):
        // 重载时文件丢 key 可回退到启动注入值,而非清空
        env: {
            ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port), ENV_FILE: baseEnvPath,
            BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } }),
            ENDPOINTS: JSON.stringify(PLAIN_ONLY),
        },
        cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'],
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
});
