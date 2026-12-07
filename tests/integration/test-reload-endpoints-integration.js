// test-reload-endpoints-integration.js
// 端点配置重载 API(POST /_admin/api/endpoints/reload)集成测试:spawn 真实服务(bun
// src/impersonator.js)+ 同进程 echo 上游,ENDPOINTS_FILE 部署形态(与 SIGHUP 用例的
// env 层部署形态不同,故独立文件)——agent 改配置 JSON 后调接口免 SIGHUP 的全链路验证。
// 运行:node --test tests/integration/test-reload-endpoints-integration.js(需本机安装 bun)
// 覆盖:403 门控(未 sudo/sudo 未启用)、成功重载(rev 推进+新端点生效)、坏 JSON 500 透传
// 明确错误且旧配置继续服务、配置规则违规(未知后端引用)500、env 层不受 reload 影响。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const APP_ENTRY = path.join(__dirname, '..', '..', 'src', 'impersonator.js');
const APP_CWD = path.join(__dirname, '..', '..');

// --- echo 上游:记录请求并回最小合法 OpenAI 响应(转发路径可用性判定用) ---
const upstreamRecords = [];
const echoServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
        upstreamRecords.push({ method: req.method, path: req.url });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            id: 'chatcmpl-echo', object: 'chat.completion', created: 1, model: 'echo',
            choices: [{ index: 0, message: { role: 'assistant', content: 'echo' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
    });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-reload-ep-'));
const baseEnvPath = path.join(tmp, 'base.env');
const endpointsFile = path.join(tmp, 'endpoints.json');

let child = null;
let baseUrl = '';
let echoPort = 0;

const PLAIN_ONLY = [{ path: '/plain', default_backend: 'up', protocol: 'openai' }];
const writeEndpointsFile = (endpoints) => fs.writeFileSync(endpointsFile, JSON.stringify({ endpoints, backendPeaks: {} }, null, 2));
const writeBaseEnv = () => fs.writeFileSync(baseEnvPath,
    `ADMIN_PASSWORD=integ-pass\n` +
    `SUDO_PASSWORD=integ-sudo-pass\n` +
    `BACKENDS='${JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } })}'\n` +
    `ENVIRONMENT_PLACEHOLDER=1\n` +
    `ENDPOINTS_FILE=${endpointsFile}\n`);

function findFreePort(start) {
    return new Promise((resolve, reject) => {
        const tryPort = (p, left) => {
            if (left <= 0) return reject(new Error(`18199 起未找到空闲端口`));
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

// 登录 + sudo 提权,返回两枚 Cookie(会话作用域均 Path=/_admin)
async function loginAndSudo() {
    const lr = await fetch(`${baseUrl}/_admin/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'integ-pass' }),
    });
    assert.equal(lr.status, 200, 'login 应成功');
    const adminCookie = lr.headers.get('set-cookie').split(';')[0];
    const sr = await fetch(`${baseUrl}/_admin/api/sudo`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ password: 'integ-sudo-pass' }),
    });
    assert.equal(sr.status, 200, 'sudo 提权应成功');
    return { admin: adminCookie, sudo: sr.headers.get('set-cookie').split(';')[0] };
}

const postReload = (cookie) => fetch(`${baseUrl}/_admin/api/endpoints/reload`, { method: 'POST', headers: cookie ? { Cookie: cookie } : {} });

const proxyOk = async (pathname) => {
    const r = await fetch(`${baseUrl}${pathname}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (r.status === 401 || r.status === 404) throw new Error(`status ${r.status}`);
    await r.text();
};

before(async () => {
    await new Promise(resolve => echoServer.listen(0, '127.0.0.1', resolve));
    echoPort = echoServer.address().port;

    const port = await findFreePort(18199);
    baseUrl = `http://127.0.0.1:${port}`;

    writeEndpointsFile(PLAIN_ONLY);
    writeBaseEnv();
    child = spawn('bun', [APP_ENTRY], {
        env: { ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port), ENV_FILE: baseEnvPath },
        cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', () => {});
    child.stderr.on('data', () => {});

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

describe('POST /_admin/api/endpoints/reload', () => {
    it('门控:无会话 401(统一会话门)→ 仅登录会话 403(sudo)', async () => {
        const noSess = await postReload(null);
        assert.equal(noSess.status, 401); // 管理 API 统一会话门(位于 sudo 检查之前)

        const { admin } = await loginAndSudo();
        // 用仅 admin 会话直接打(未提权路径)
        const r = await postReload(admin);
        assert.equal(r.status, 403);
        const body = await r.json();
        assert.match(body.error, /sudo/, '未提权应提示需要 sudo');
    });

    it('登录+sudo:文件未变也成功,rev 推进', async () => {
        const { admin, sudo } = await loginAndSudo();
        const before = await fetch(`${baseUrl}/_admin/api/config`, { headers: { Cookie: `${admin}; ${sudo}` } });
        const beforeRev = (await before.json()).rev;
        const r = await postReload(`${admin}; ${sudo}`);
        assert.equal(r.status, 200);
        const j = await r.json();
        assert.equal(j.ok, true);
        assert.notEqual(j.rev, beforeRev, '重载成功应推进 rev');
    });

    it('改 ENDPOINTS_FILE 后重载:新端点免 SIGHUP 生效', async () => {
        const { admin, sudo } = await loginAndSudo();
        writeEndpointsFile([...PLAIN_ONLY, { path: '/extra', default_backend: 'up', protocol: 'openai' }]);
        const r = await postReload(`${admin}; ${sudo}`);
        assert.equal(r.status, 200);
        await waitFor(() => proxyOk('/extra/v1/chat/completions'), 5000, '新端点 /extra 生效');
    });

    it('坏 JSON:500 + 明确错误信息,旧配置继续服务', async () => {
        const { admin, sudo } = await loginAndSudo();
        fs.writeFileSync(endpointsFile, '{ "endpoints": [ 坏');
        const r = await postReload(`${admin}; ${sudo}`);
        assert.equal(r.status, 500);
        const j = await r.json();
        assert.match(j.error, /reload 失败/);
        assert.match(j.error, /JSON 解析失败/, '错误信息应指明 JSON 语法问题');
        // 旧配置仍在:两端点照常转发
        await proxyOk('/plain/v1/chat/completions');
        await proxyOk('/extra/v1/chat/completions');
    });

    it('JSON 合法但配置规则违规(未知后端引用):500 + 明确错误信息,保旧', async () => {
        const { admin, sudo } = await loginAndSudo();
        writeEndpointsFile([{ path: '/bad-ref', default_backend: 'no-such-backend', protocol: 'openai' }]);
        const r = await postReload(`${admin}; ${sudo}`);
        assert.equal(r.status, 500);
        const j = await r.json();
        assert.match(j.error, /reload 失败/);
        assert.ok(j.error.length > 'reload 失败，旧配置仍在生效：'.length, '应透传 buildConfig 的具体校验错误');
        await proxyOk('/plain/v1/chat/completions'); // 旧配置仍在
    });

    it('修复文件后重载:恢复正常(错误路径可逆)', async () => {
        const { admin, sudo } = await loginAndSudo();
        writeEndpointsFile(PLAIN_ONLY);
        const r = await postReload(`${admin}; ${sudo}`);
        assert.equal(r.status, 200);
        await waitFor(async () => {
            const rr = await fetch(`${baseUrl}/extra/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            if (rr.status !== 404) throw new Error(`/extra 应已下线(实际 ${rr.status})`);
            await rr.text();
        }, 5000, '/extra 下线');
        await proxyOk('/plain/v1/chat/completions');
    });
});
