// test-admin-integration.js
// 管理页面集成测试：spawn 真实服务（bun impersonator.js）+ 同进程 echo 上游，端到端验证。
// 运行：node --test test-admin-integration.js（需本机安装 bun）
// 覆盖：鉴权与会话（Cookie 作用域/篡改/413/400）、config 脱敏、playground resolve、代理主路径回归。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PASSWORD = 'integ-pass-123';
const SUDO_PASS = 'integ-sudo-pass-456';
const BACKEND_API_KEY = 'sk-integ-secret-9876';
const INBOUND_BEARER = 'inbound-bearer-integ-1234567890';

// --- echo 上游：记录收到的请求，返回最小合法 OpenAI 响应（协议转换响应路径可正常解析）---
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

let child = null;
let baseUrl = '';

// 从 18099 起探测空闲端口，占用则递增，避免与残留服务冲突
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

async function login(password = PASSWORD) {
    return fetch(`${baseUrl}/_admin/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
    });
}

function cookieOf(res) {
    const sc = res.headers.get('set-cookie');
    assert.ok(sc, '响应应包含 Set-Cookie 头');
    return sc.split(';')[0];
}

async function getAdminCookie() {
    const r = await login();
    assert.equal(r.status, 200, 'login 应成功');
    return cookieOf(r);
}

// 等待代理把请求转发到 echo 上游（fetch 响应返回时通常已记录，此处兜底轮询）
async function waitForUpstreamRecord(prevCount) {
    await waitFor(() => {
        assert.ok(upstreamRecords.length > prevCount, 'echo 上游未收到请求');
    }, 5000, '上游记录');
    return upstreamRecords[upstreamRecords.length - 1];
}

before(async () => {
    await new Promise(resolve => echoServer.listen(0, '127.0.0.1', resolve));
    const echoPort = echoServer.address().port;

    const port = await findFreePort(18099);
    baseUrl = `http://127.0.0.1:${port}`;

    const env = {
        ...process.env,
        LISTEN_HOST: '127.0.0.1',
        LISTEN_PORT: String(port),
        ADMIN_PASSWORD: PASSWORD,
        SUDO_PASSWORD: SUDO_PASS,
        BACKENDS: JSON.stringify({
            up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai', apiKey: BACKEND_API_KEY },
        }),
        ENDPOINTS: JSON.stringify([
            {
                path: '/glm', default_backend: 'up', protocol: 'anthropic', stripPathPrefix: true,
                inboundBearer: INBOUND_BEARER,
                mappings: [{ pattern: 'opus', target_backend: 'up', target_model: 'glm-5.3-flash' }],
            },
            {
                path: '/oai', default_backend: 'up', protocol: 'openai',
                mappings: [{ pattern: 'gpt-4', target_backend: 'up', target_model: 'oai-real' }],
            },
            { path: '/plain', default_backend: 'up', protocol: 'openai' },
        ]),
    };

    child = spawn('bun', ['impersonator.js'], { env, cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.resume(); // 服务日志量小，持续排空避免 pipe 缓冲阻塞
    child.stderr.resume();

    await waitFor(async () => {
        const r = await fetch(`${baseUrl}/_admin`);
        if (r.status !== 200) throw new Error(`status ${r.status}`);
    }, 15000, 'impersonator 服务启动');
});

after(async () => {
    if (child) {
        child.kill('SIGTERM');
        await new Promise(resolve => {
            if (child.exitCode !== null) return resolve(); // 已退出
            child.once('exit', resolve);
            setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 2000); // 兜底强杀
        });
    }
    // 断开 keep-alive 空闲连接后关闭 echo 上游，避免 close 挂起
    if (typeof echoServer.closeIdleConnections === 'function') echoServer.closeIdleConnections();
    await new Promise(resolve => echoServer.close(resolve));
});

// ---------- 鉴权与会话 ----------
describe('鉴权与会话', () => {
    it('GET /_admin 返回 200 页面（含 Playground）', async () => {
        const r = await fetch(`${baseUrl}/_admin`);
        assert.equal(r.status, 200, '管理页面应返回 200');
        const text = await r.text();
        assert.ok(text.includes('Playground'), '页面应包含 Playground 区块');
    });

    it('GET config 无 cookie → 401', async () => {
        const r = await fetch(`${baseUrl}/_admin/api/config`);
        assert.equal(r.status, 401, '未登录访问 config 应 401');
    });

    it('POST login 错误口令 → 401', async () => {
        const r = await login('wrong-pass');
        assert.equal(r.status, 401, '错误口令应 401');
    });

    it('POST login 正确口令 → 200 {ok:true}，Cookie 含 HttpOnly/Path=/_admin/SameSite=Lax', async () => {
        const r = await login();
        assert.equal(r.status, 200, '正确口令应 200');
        const body = await r.json();
        assert.deepEqual(body, { ok: true });
        const sc = r.headers.get('set-cookie');
        assert.ok(sc.includes('admin_session='), '应种 admin_session cookie');
        assert.ok(sc.includes('HttpOnly'), 'Cookie 应 HttpOnly');
        assert.ok(sc.includes('Path=/_admin'), 'Cookie 作用域应为 Path=/_admin（锁作用域修复）');
        assert.ok(sc.includes('SameSite=Lax'), 'Cookie 应 SameSite=Lax');
    });

    it('带 cookie GET config → 脱敏且无完整 token 泄漏', async () => {
        const cookie = await getAdminCookie();
        const r = await fetch(`${baseUrl}/_admin/api/config`, { headers: { Cookie: cookie } });
        assert.equal(r.status, 200, '带会话 cookie 应 200');
        const text = await r.text();
        assert.ok(!text.includes(BACKEND_API_KEY), 'config 不应泄漏后端 apiKey 完整值');
        assert.ok(!text.includes(INBOUND_BEARER), 'config 不应泄漏 inboundBearer 完整值');
        const cfg = JSON.parse(text);
        assert.equal(cfg.backends.up.apiKey, 'sk-i...9876', 'apiKey 掩码应为前4+...+后4');
        assert.equal(cfg.endpoints[0].inboundBearer, 'inbo...7890', 'inboundBearer 掩码应为前4+...+后4');
    });

    it('篡改 JWT（AAA.BBB.CCC）→ 401', async () => {
        const cookie = await getAdminCookie();
        const forged = cookie.replace(/=.+$/, '=AAA.BBB.CCC');
        const r = await fetch(`${baseUrl}/_admin/api/config`, { headers: { Cookie: forged } });
        assert.equal(r.status, 401, '篡改后的 JWT 应 401');
    });

    it('login 发非 JSON body（text/plain）→ 400', async () => {
        const r = await fetch(`${baseUrl}/_admin/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: 'not-json',
        });
        assert.equal(r.status, 400, '非 JSON body 应 400');
    });

    it('login 发 >100MB body → 413', async () => {
        const bigBody = Buffer.alloc(100 * 1024 * 1024 + 1).toString('latin1'); // \0 序列，UTF-8 下仍 100MB+1 字节
        const r = await fetch(`${baseUrl}/_admin/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: bigBody,
        });
        assert.equal(r.status, 413, '超过 100MB body 应 413');
    });
});

// ---------- 登录失败限流（独立服务实例，避免限流计数污染主实例） ----------
describe('登录失败限流', () => {
    let throttledChild = null;
    let throttledUrl = '';

    before(async () => {
        const port = await findFreePort(18299);
        throttledUrl = `http://127.0.0.1:${port}`;
        const env = {
            ...process.env,
            LISTEN_HOST: '127.0.0.1',
            LISTEN_PORT: String(port),
            ADMIN_PASSWORD: PASSWORD,
            BACKENDS: JSON.stringify({}),
            ENDPOINTS: JSON.stringify([]),
        };
        throttledChild = spawn('bun', ['impersonator.js'], { env, cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
        throttledChild.stdout.resume();
        throttledChild.stderr.resume();
        await waitFor(async () => {
            const r = await fetch(`${throttledUrl}/_admin`);
            if (r.status !== 200) throw new Error(`status ${r.status}`);
        }, 15000, '限流测试服务启动');
    });

    after(async () => {
        if (throttledChild) {
            throttledChild.kill('SIGTERM');
            await new Promise(resolve => {
                if (throttledChild.exitCode !== null) return resolve();
                throttledChild.once('exit', resolve);
                setTimeout(() => { try { throttledChild.kill('SIGKILL'); } catch {} resolve(); }, 2000);
            });
        }
    });

    it('连续 5 次错误口令后锁定，第 6 次返回 429', async () => {
        for (let i = 0; i < 5; i++) {
            const r = await fetch(`${throttledUrl}/_admin/api/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: 'wrong-pass' }),
            });
            assert.equal(r.status, 401, `第 ${i + 1} 次错误口令应 401`);
        }
        const locked = await fetch(`${throttledUrl}/_admin/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(locked.status, 429, '锁定期间即便口令正确也应 429');
        assert.ok(locked.headers.get('retry-after'), '429 应带 Retry-After 头');
    });

    it('锁定不影响其他管理 API 的鉴权：config 仍 401（无绕过路径）', async () => {
        // 锁定仅作用于 login 端点（爆破面），其余管理 API 仍走会话鉴权。
        // 若把锁定扩到整个管理面，反代/NAT 下已持有效会话的正常管理员会被误锁。
        const r = await fetch(`${throttledUrl}/_admin/api/config`);
        assert.equal(r.status, 401, '无有效会话仍应 401，锁定不得成为绕过鉴权的通道');
    });
});

// ---------- 响应头与 HEAD ----------
describe('管理接口响应头', () => {
    it('HTML 响应带 no-store / nosniff / X-Frame-Options / CSP', async () => {
        const r = await fetch(`${baseUrl}/_admin`);
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('cache-control'), 'no-store', 'HTML 应带 Cache-Control: no-store');
        assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(r.headers.get('x-frame-options'), 'DENY', '应防点击劫持');
        assert.ok(r.headers.get('content-security-policy'), '应带 CSP');
    });

    it('JSON 响应带 no-store / nosniff', async () => {
        const cookie = await getAdminCookie();
        const r = await fetch(`${baseUrl}/_admin/api/config`, { headers: { Cookie: cookie } });
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('cache-control'), 'no-store', 'JSON 应带 Cache-Control: no-store');
        assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    });

    it('HEAD /_admin 返回 200 且无响应体', async () => {
        const r = await fetch(`${baseUrl}/_admin`, { method: 'HEAD' });
        assert.equal(r.status, 200, 'HEAD 应返回 200');
        assert.equal((await r.text()).length, 0, 'HEAD 响应不应有 body');
    });
});

// ---------- playground resolve ----------
describe('playground resolve', () => {
    it('命中映射：matched/pattern/targetBackendId/finalModel/protocolConversion', async () => {
        const cookie = await getAdminCookie();
        const r = await fetch(`${baseUrl}/_admin/api/resolve`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpointPath: '/glm', model: 'claude-opus-4-1' }),
        });
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.matched, true, '应命中 opus 映射');
        assert.equal(out.pattern, 'opus');
        assert.equal(out.targetBackendId, 'up');
        assert.equal(out.finalModel, 'glm-5.3-flash');
        assert.equal(out.protocolConversion, true, 'anthropic 入口 + openai 后端应判定协议转换');
    });

    it('未命中映射：matched false、viaDefault true、finalModel 原样', async () => {
        const cookie = await getAdminCookie();
        const r = await fetch(`${baseUrl}/_admin/api/resolve`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpointPath: '/glm', model: 'glm-5.3-flash' }),
        });
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.matched, false);
        assert.equal(out.viaDefault, true);
        assert.equal(out.finalModel, 'glm-5.3-flash', '未命中时模型名应原样');
    });

    it('端点不存在 → 404', async () => {
        const cookie = await getAdminCookie();
        const r = await fetch(`${baseUrl}/_admin/api/resolve`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpointPath: '/nope', model: 'x' }),
        });
        assert.equal(r.status, 404, 'ENDPOINT_NOT_FOUND 应映射为 404');
    });

    it('缺 model 字段 → 400', async () => {
        const cookie = await getAdminCookie();
        const r = await fetch(`${baseUrl}/_admin/api/resolve`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpointPath: '/glm' }),
        });
        assert.equal(r.status, 400, '缺少 model 字段应 400');
    });

    it('/oai 命中映射：protocolConversion false、finalModel oai-real', async () => {
        const cookie = await getAdminCookie();
        const r = await fetch(`${baseUrl}/_admin/api/resolve`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpointPath: '/oai', model: 'gpt-4-turbo' }),
        });
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.matched, true);
        assert.equal(out.protocolConversion, false, 'openai 入口 + openai 后端无协议转换');
        assert.equal(out.finalModel, 'oai-real');
    });
});

// ---------- 代理路径回归（证明 resolveMapping 收敛到 admin.js 后代理主路径无回归）----------
describe('代理路径回归', () => {
    it('POST /oai 映射在代理路径生效：上游收到 model=oai-real，状态非 401/404', async () => {
        const prev = upstreamRecords.length;
        const r = await fetch(`${baseUrl}/oai/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-4-turbo', messages: [] }),
        });
        assert.notEqual(r.status, 401, '代理路径不应 401');
        assert.notEqual(r.status, 404, '代理路径不应 404');
        const rec = await waitForUpstreamRecord(prev);
        const body = JSON.parse(rec.body);
        assert.equal(body.model, 'oai-real', '映射应在代理转发路径生效（gpt-4* → oai-real）');
    });

    it('POST /plain 无映射不改写：上游收到 model=keep-me', async () => {
        const prev = upstreamRecords.length;
        const r = await fetch(`${baseUrl}/plain/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'keep-me', messages: [] }),
        });
        assert.notEqual(r.status, 401);
        assert.notEqual(r.status, 404);
        const rec = await waitForUpstreamRecord(prev);
        const body = JSON.parse(rec.body);
        assert.equal(body.model, 'keep-me', '无映射端点不应改写模型名');
    });

    it('GET /_admin 与代理共存；GET /notexist → 404 Endpoint not found', async () => {
        const admin = await fetch(`${baseUrl}/_admin`);
        assert.equal(admin.status, 200, '代理流量后管理页面仍可用');
        const r = await fetch(`${baseUrl}/notexist`);
        assert.equal(r.status, 404, '未匹配任何端点应 404');
        const body = await r.json();
        assert.equal(body.error, 'Endpoint not found');
    });

    it('/glm 全链路：Bearer 认证 + 映射 + 协议转换 + 剥离前缀', async () => {
        const prev = upstreamRecords.length;
        const r = await fetch(`${baseUrl}/glm/v1/messages`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${INBOUND_BEARER}`,
            },
            body: JSON.stringify({
                model: 'opus-20240229',
                max_tokens: 16,
                messages: [{ role: 'user', content: 'hi' }],
            }),
        });
        assert.notEqual(r.status, 401, '正确 inboundBearer 不应 401');
        assert.notEqual(r.status, 404, '代理路径不应 404');
        const rec = await waitForUpstreamRecord(prev);
        assert.equal(rec.path, '/v1/chat/completions', 'anthropic /messages 应转换为 /chat/completions 且前缀已剥离');
        const body = JSON.parse(rec.body);
        assert.equal(body.model, 'glm-5.3-flash', 'opus* 应映射为 glm-5.3-flash 后转发');
    });
});

// ---------- config 扩展：rev / admin / capture（主实例，spawn env 已配 SUDO_PASSWORD） ----------
describe('config 扩展与 sudo 状态', () => {
    it('config 响应含 rev/admin/capture 且无任何秘密', async () => {
        const cookie = await getAdminCookie();
        const r = await fetch(`${baseUrl}/_admin/api/config`, { headers: { Cookie: cookie } });
        assert.equal(r.status, 200);
        const text = await r.text();
        assert.ok(!text.includes(SUDO_PASS), 'config 不应泄漏 SUDO_PASSWORD 明文');
        assert.ok(!text.includes(BACKEND_API_KEY), 'config 不应泄漏后端 apiKey 明文');
        const cfg = JSON.parse(text);
        assert.match(cfg.rev, /^\d+-\d+$/, 'rev 应为 <启动时刻>-<成功 reload 计数> 格式');
        assert.equal(cfg.admin.sudoEnabled, true, '配置了 SUDO_PASSWORD → sudoEnabled true');
        assert.equal(cfg.admin.sudoActive, false, '无 sudo cookie → sudoActive false');
        assert.equal(cfg.admin.sudoExpiresAt, 0, '无 sudo cookie → sudoExpiresAt 0');
        assert.equal(cfg.admin.endpointsFileAvailable, false, '未配 ENDPOINTS_FILE → endpointsFileAvailable false');
        assert.deepEqual(cfg.capture, { available: false, enabled: false, expiresAt: 0 }, 'capture 占位形状应稳定（Task 11 接线前硬编码）');
    });

    it('sudo cookie 注入后 config 报 sudoActive true 与 exp（epoch 秒）', async () => {
        const adminCookie = await getAdminCookie();
        const sr = await fetch(`${baseUrl}/_admin/api/sudo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS }),
        });
        assert.equal(sr.status, 200, '正确 sudo 口令应 200');
        const sudoCookie = cookieOf(sr);
        assert.ok(sudoCookie.startsWith('admin_sudo='), '应种 admin_sudo cookie');
        const r = await fetch(`${baseUrl}/_admin/api/config`, { headers: { Cookie: `${adminCookie}; ${sudoCookie}` } });
        assert.equal(r.status, 200);
        const cfg = await r.json();
        assert.equal(cfg.admin.sudoActive, true, '带有效 sudo cookie → sudoActive true');
        assert.ok(cfg.admin.sudoExpiresAt > Math.floor(Date.now() / 1000), 'sudoExpiresAt 应为未来 epoch 秒');
        assert.ok(cfg.admin.sudoExpiresAt <= Math.floor(Date.now() / 1000) + 900, 'sudoExpiresAt 不应超过 15 分钟 TTL');
    });
});

// ---------- sudo 提权与日志 API（独立实例：隔离限流计数；SIGHUP 走降级路径但必产一条 warn 日志） ----------
describe('sudo 提权与日志 API', () => {
    let sudoChild = null;
    let sudoUrl = '';
    let sudoSessionCookie = ''; // describe 内顺序复用：logs 用例登录一次
    let logsLastSeq = 0;        // 首次拉取的 lastSeq，供 SIGHUP 增量断言

    before(async () => {
        const port = await findFreePort(18499);
        sudoUrl = `http://127.0.0.1:${port}`;
        const env = {
            ...process.env,
            LISTEN_HOST: '127.0.0.1',
            LISTEN_PORT: String(port),
            ADMIN_PASSWORD: PASSWORD,
            SUDO_PASSWORD: SUDO_PASS,
            ENV_FILE: '', // 无 ENV_FILE：SIGHUP 走"均不可读降级"路径，必产一条 console.warn 日志
            BACKENDS: JSON.stringify({}),
            ENDPOINTS: JSON.stringify([]),
        };
        sudoChild = spawn('bun', ['impersonator.js'], { env, cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
        sudoChild.stdout.resume();
        sudoChild.stderr.resume();
        await waitFor(async () => {
            const r = await fetch(`${sudoUrl}/_admin`);
            if (r.status !== 200) throw new Error(`status ${r.status}`);
        }, 15000, 'sudo/logs 测试服务启动');
    });

    after(async () => {
        if (sudoChild) {
            sudoChild.kill('SIGTERM');
            await new Promise(resolve => {
                if (sudoChild.exitCode !== null) return resolve();
                sudoChild.once('exit', resolve);
                setTimeout(() => { try { sudoChild.kill('SIGKILL'); } catch {} resolve(); }, 2000);
            });
        }
    });

    it('sudo 路由无需登录态（置于会话鉴权前）：错口令 → 401 Wrong password', async () => {
        const r = await fetch(`${sudoUrl}/_admin/api/sudo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: 'wrong-sudo-pass' }),
        });
        assert.equal(r.status, 401, '错口令应 401');
        const body = await r.json();
        assert.equal(body.error, 'Wrong password', '应到达口令比对（若被会话鉴权拦截则为 Unauthorized）');
    });

    it('正确口令（无会话）→ Set-Cookie admin_sudo 含 HttpOnly/Path=/_admin/SameSite=Lax/Max-Age=900，body {ok:true,expiresAt}', async () => {
        const r = await fetch(`${sudoUrl}/_admin/api/sudo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS }),
        });
        assert.equal(r.status, 200, '正确口令且无会话也应 200（无需登录态）');
        const body = await r.json();
        assert.equal(body.ok, true);
        assert.ok(Number.isInteger(body.expiresAt) && body.expiresAt > Math.floor(Date.now() / 1000), 'expiresAt 应为未来 epoch 秒');
        assert.ok(body.expiresAt <= Math.floor(Date.now() / 1000) + 900, 'expiresAt 不应超过 900 秒');
        const sc = r.headers.get('set-cookie');
        assert.ok(sc, '应包含 Set-Cookie 头');
        assert.ok(sc.includes('admin_sudo='), '应种 admin_sudo cookie');
        for (const flag of ['HttpOnly', 'Path=/_admin', 'SameSite=Lax', 'Max-Age=900']) {
            assert.ok(sc.includes(flag), `cookie 应含 ${flag}`);
        }
        assert.ok(!sc.includes('Secure'), '未配 ADMIN_COOKIE_SECURE 不应带 Secure');
    });

    it('未配置 SUDO_PASSWORD（open 模式）→ 403 sudo 模式未启用且不种 cookie', async () => {
        const port = await findFreePort(18549);
        const openUrl = `http://127.0.0.1:${port}`;
        const c = spawn('bun', ['impersonator.js'], {
            env: { ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port), BACKENDS: '{}', ENDPOINTS: '[]', ENV_FILE: '' },
            cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'],
        });
        c.stdout.resume();
        c.stderr.resume();
        try {
            await waitFor(async () => {
                const r = await fetch(`${openUrl}/_admin`);
                if (r.status !== 200) throw new Error(`status ${r.status}`);
            }, 15000, 'open 模式实例启动');
            const r = await fetch(`${openUrl}/_admin/api/sudo`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: 'x' }),
            });
            assert.equal(r.status, 403, '未配置 sudoPassword 应 403');
            const body = await r.json();
            assert.equal(body.error, 'sudo 模式未启用');
            assert.equal(r.headers.get('set-cookie'), null, '403 不应种任何 cookie');
        } finally {
            c.kill('SIGKILL');
        }
    });

    it('logs: 无会话 → 401', async () => {
        const r = await fetch(`${sudoUrl}/_admin/api/logs`);
        assert.equal(r.status, 401, 'logs 需 admin 会话');
    });

    it('logs: 有会话 → {entries,lastSeq}，seq 严格递增，增量 since 后为空', async () => {
        const lr = await fetch(`${sudoUrl}/_admin/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(lr.status, 200, 'login 应成功');
        sudoSessionCookie = cookieOf(lr);

        const r = await fetch(`${sudoUrl}/_admin/api/logs`, { headers: { Cookie: sudoSessionCookie } });
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.ok(Array.isArray(out.entries), 'entries 应为数组');
        assert.ok(Number.isInteger(out.lastSeq), 'lastSeq 应为整数');
        assert.ok(out.entries.length > 0, '启动日志应已在缓冲中（logbuf 已接线）');
        let prev = 0;
        for (const e of out.entries) {
            assert.ok(e.seq > prev, 'entries 应按 seq 升序且不重复');
            assert.ok(typeof e.t === 'string' && typeof e.level === 'string' && typeof e.msg === 'string', '条目应含 t/level/msg');
            prev = e.seq;
        }
        assert.equal(out.entries[out.entries.length - 1].seq, out.lastSeq, 'lastSeq 应等于最新条目 seq');
        logsLastSeq = out.lastSeq;

        const r2 = await fetch(`${sudoUrl}/_admin/api/logs?since=${logsLastSeq}`, { headers: { Cookie: sudoSessionCookie } });
        const out2 = await r2.json();
        assert.deepEqual(out2.entries, [], 'since=lastSeq 增量拉取应为空');
        assert.equal(out2.lastSeq, logsLastSeq, '空闲期 lastSeq 不变');
    });

    it('logs: SIGHUP 后增量拉取可见新条目（lastSeq 增长）', async () => {
        const since = logsLastSeq;
        sudoChild.kill('SIGHUP');
        await waitFor(async () => {
            const r = await fetch(`${sudoUrl}/_admin/api/logs?since=${since}`, { headers: { Cookie: sudoSessionCookie } });
            assert.equal(r.status, 200);
            const out = await r.json();
            assert.ok(out.entries.length >= 1, 'SIGHUP 后应有新日志条目');
            for (const e of out.entries) assert.ok(e.seq > since, '增量条目 seq 应大于 since');
            assert.ok(out.lastSeq > since, 'lastSeq 应增长');
        }, 5000, 'SIGHUP 日志出现');
    });

    it('连续 5 次错口令后第 6 次 429（与登录共享限流；置于最后避免锁定污染前序用例）', async () => {
        for (let i = 0; i < 5; i++) {
            const r = await fetch(`${sudoUrl}/_admin/api/sudo`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: 'wrong-sudo-pass' }),
            });
            assert.equal(r.status, 401, `第 ${i + 1} 次错误口令应 401`);
        }
        const locked = await fetch(`${sudoUrl}/_admin/api/sudo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS }),
        });
        assert.equal(locked.status, 429, '锁定期间即便口令正确也应 429');
        assert.ok(locked.headers.get('retry-after'), '429 应带 Retry-After 头');
    });
});

// ---------- endpointsFileAvailable 来源（ENDPOINTS_FILE 属敏感 key,合法部署含"仅 ENV_FILE 第一文件"） ----------
describe('endpointsFileAvailable 来源', () => {
    it('ENDPOINTS_FILE 仅配置在 ENV_FILE 第一文件（进程 env 不含）→ config 报 true', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-epfile-admin-'));
        const epJsonPath = path.join(tmp, 'ep.json');
        const envFilePath = path.join(tmp, 'base.env');
        // 文件端点引用的 backend 经进程 env 注入;target 不会被请求,仅过引用完整性校验
        fs.writeFileSync(epJsonPath, JSON.stringify([{ path: '/file-ep', default_backend: 'up', protocol: 'openai' }]));
        fs.writeFileSync(envFilePath, `ENDPOINTS_FILE=${epJsonPath}\n`);
        const port = await findFreePort(18599);
        const url = `http://127.0.0.1:${port}`;
        const c = spawn('bun', ['impersonator.js'], {
            // ENDPOINTS_FILE 显式置空防继承外部值;文件层定义经 mergeEnvFirstWins 优先于 baseEnv 兜底
            env: {
                ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port),
                ENV_FILE: envFilePath, ENDPOINTS_FILE: '',
                ADMIN_PASSWORD: PASSWORD,
                BACKENDS: JSON.stringify({ up: { target: 'http://127.0.0.1:9', protocol: 'openai' } }),
                ENDPOINTS: JSON.stringify([]),
            },
            cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'],
        });
        c.stdout.resume();
        c.stderr.resume();
        try {
            await waitFor(async () => {
                const r = await fetch(`${url}/_admin`);
                if (r.status !== 200) throw new Error(`status ${r.status}`);
            }, 15000, '第一文件层实例启动');
            const lr = await fetch(`${url}/_admin/api/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: PASSWORD }),
            });
            assert.equal(lr.status, 200, 'login 应成功');
            const cr = await fetch(`${url}/_admin/api/config`, { headers: { Cookie: cookieOf(lr) } });
            assert.equal(cr.status, 200);
            const cfg = await cr.json();
            assert.equal(cfg.admin.endpointsFileAvailable, true, '第一文件配置的 ENDPOINTS_FILE 应判定可用（mergedEnv 来源）');
            assert.ok(cfg.endpoints.some(ep => ep.path === '/file-ep'), '文件端点应已生效（侧面确认启动走的是文件层）');
        } finally {
            c.kill('SIGKILL');
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
