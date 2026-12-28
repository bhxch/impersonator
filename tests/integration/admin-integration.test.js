// admin-integration.test.js
// 管理页面集成测试：spawn 真实服务（bun src/impersonator.js）+ 同进程 echo 上游，端到端验证。
// 运行：bun test tests/integration/admin-integration.test.js（需本机安装 bun）
// 覆盖：鉴权与会话（Cookie 作用域/篡改/413/400）、config 脱敏、playground resolve、代理主路径回归。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('node:zlib');
const { spawn } = require('child_process');
const adminMod = require('../../src/admin');
const captureMod = require('../../src/capture');

// 被 spawn 的主程序:入口在 src/,工作目录为仓库根(相对路径解析基准)
const APP_ENTRY = path.join(__dirname, '..', '..', 'src', 'impersonator.js');
const APP_CWD = path.join(__dirname, '..', '..');

const PASSWORD = 'integ-pass-123';
const SUDO_PASS = 'integ-sudo-pass-456';
const BACKEND_API_KEY = 'sk-integ-secret-9876';
const INBOUND_BEARER = 'inbound-bearer-integ-1234567890';

// --- echo 上游：记录收到的请求，返回最小合法 OpenAI 响应（协议转换响应路径可正常解析）；
// /sse 结尾路径走 SSE 分支（OpenAI 风格 chunk 流，供直连 SSE 与 anthropic→openai 转换 SSE
// 场景：首 chunk 带大 pad，总载荷 >1KB，超抓包测试实例的 CAPTURE_MAX_BODY=1024 触发截断；
// 不发 [DONE]，转换层由 flush 兜底收尾）；/hang 路径先回半截 body 后挂起（客户端中途断连
// → 缓冲出口收集未完成场景），2s 后销毁收尾---
const upstreamRecords = [];
const echoServer = http.createServer((req, res) => {
    if (req.url.endsWith('/sse') || req.url.startsWith('/sse/')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunks = [
            { id: 'chatcmpl-sse', object: 'chat.completion.chunk', created: 1, model: 'echo', pad: 'x'.repeat(600),
                choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
            { id: 'chatcmpl-sse', object: 'chat.completion.chunk', created: 1, model: 'echo',
                choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: null }] },
            { id: 'chatcmpl-sse', object: 'chat.completion.chunk', created: 1, model: 'echo',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
        ];
        let i = 0;
        const timer = setInterval(() => {
            res.write(`data: ${JSON.stringify(chunks[i])}\n\n`);
            i++;
            if (i >= chunks.length) { clearInterval(timer); res.end(); }
        }, 120);
        return;
    }
    if (req.url.endsWith('/hang') || req.url.startsWith('/hang/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"partial":');
        const t = setTimeout(() => res.destroy(), 2000);
        res.on('close', () => clearTimeout(t));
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

let child = null;
let baseUrl = '';
let echoPort = 0; // 文件级:PUT 保存全链 describe 的 spawn 也要把 backend 指向 echo 上游

// 从 24099 起探测空闲端口，占用则递增，避免与残留服务冲突
function findFreePort(start) {
    return new Promise((resolve, reject) => {
        const tryPort = (p, left) => {
            if (left <= 0) return reject(new Error(`24099 起未找到空闲端口`));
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
    echoPort = echoServer.address().port;

    const port = await findFreePort(24099);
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

    child = spawn('bun', [APP_ENTRY], { env, cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'] });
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
        const port = await findFreePort(24299);
        throttledUrl = `http://127.0.0.1:${port}`;
        const env = {
            ...process.env,
            LISTEN_HOST: '127.0.0.1',
            LISTEN_PORT: String(port),
            ADMIN_PASSWORD: PASSWORD,
            BACKENDS: JSON.stringify({}),
            ENDPOINTS: JSON.stringify([]),
        };
        throttledChild = spawn('bun', [APP_ENTRY], { env, cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'] });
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
        assert.deepEqual(cfg.capture, { available: false, enabled: false, expiresAt: 0 }, 'capture 由状态机驱动：未配 dir → available false 且默认关闭');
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

// ---------- sudo 提权与日志 API（独立实例：隔离限流计数；/logsrc 端点供日志灌入） ----------
describe('sudo 提权与日志 API', () => {
    let sudoChild = null;
    let sudoUrl = '';
    let sudoSessionCookie = ''; // describe 内顺序复用：logs 用例登录一次
    let logsLastSeq = 0;        // 首次拉取的 lastSeq，供 SIGHUP 增量断言

    before(async () => {
        const port = await findFreePort(24499);
        sudoUrl = `http://127.0.0.1:${port}`;
        const env = {
            ...process.env,
            LISTEN_HOST: '127.0.0.1',
            LISTEN_PORT: String(port),
            ADMIN_PASSWORD: PASSWORD,
            SUDO_PASSWORD: SUDO_PASS,
            ENV_FILE: '', // 无 ENV_FILE：SIGHUP 照常重载（产一条"配置已重载"并清空环形缓冲）
            BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } }),
            // 通配映射端点：每条代理请求产一条模型映射日志（不经 reload，缓冲照常累积）
            ENDPOINTS: JSON.stringify([{
                path: '/logsrc', default_backend: 'up', protocol: 'openai',
                mappings: [{ pattern: '.', target_backend: 'up', target_model: 'flood' }],
            }]),
        };
        sudoChild = spawn('bun', [APP_ENTRY], { env, cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'] });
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
        const port = await findFreePort(24549);
        const openUrl = `http://127.0.0.1:${port}`;
        const c = spawn('bun', [APP_ENTRY], {
            env: { ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port), BACKENDS: '{}', ENDPOINTS: '[]', ENV_FILE: '' },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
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

    it('logs: 单次响应截断至 500 条（spec §5.5），lastSeq 仍为全局值，按本页末条续拉无遗漏', async () => {
        // 灌入 >500 条：经 /logsrc 代理请求逐条产生模型映射日志（不经 reload，缓冲照常累积）。
        // SIGHUP 不可作灌入源：reload 语义本就清空环形缓冲（README 挑明的有意偏离）
        const baseline = (await (await fetch(`${sudoUrl}/_admin/api/logs`, { headers: { Cookie: sudoSessionCookie } })).json()).lastSeq;
        const need = 520; // > 500 留余量
        let ok = 0;
        for (let i = 0; i < need; i++) {
            const r = await fetch(`${sudoUrl}/logsrc/v1/chat/completions`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: 'flood-probe', messages: [] }),
            });
            if (r.status === 200) ok += 1;
            await r.text();
        }
        assert.equal(ok, need, '灌入请求应全部成功');
        const last = (await (await fetch(`${sudoUrl}/_admin/api/logs`, { headers: { Cookie: sudoSessionCookie } })).json()).lastSeq;
        assert.ok(last - baseline >= need, `灌入应超 500 条（实际新增 ${last - baseline}）`);

        const r = await fetch(`${sudoUrl}/_admin/api/logs`, { headers: { Cookie: sudoSessionCookie } });
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.entries.length, 500, '缓冲超 500 条时单次响应应恰为 500 条上限');
        assert.ok(out.lastSeq >= out.entries[out.entries.length - 1].seq, 'lastSeq 应为全局值（≥本页末条）');

        // 游标推进到本页末条后续拉：应紧接末条拿剩余条目（同样受 500 上限约束）
        const cursor = out.entries[out.entries.length - 1].seq;
        const r2 = await fetch(`${sudoUrl}/_admin/api/logs?since=${cursor}`, { headers: { Cookie: sudoSessionCookie } });
        const out2 = await r2.json();
        assert.ok(out2.entries.length >= 1 && out2.entries.length <= 500, '续拉应拿到剩余条目且不超过 500');
        assert.equal(out2.entries[0].seq, cursor + 1, '续拉首页应紧接本页末条（无遗漏）');
        assert.ok(out2.lastSeq >= last, 'lastSeq 保持全局值（单调不减）');
    });

    it('capture/stream: 未配 CAPTURE_DIR 时计数零钩子（activeConnections 恒 0）', async () => {
        // 先制造请求流量（logs 轮询）再查流端点；若计数钩子未按 CAPTURE_DIR gate，
        // 本请求自身在途就会报 ≥1
        await fetch(`${sudoUrl}/_admin/api/logs`, { headers: { Cookie: sudoSessionCookie } });
        const r = await fetch(`${sudoUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: sudoSessionCookie } });
        assert.equal(r.status, 200, '流端点无需 CAPTURE_DIR 也可访问（仅元数据空集）');
        const out = await r.json();
        assert.equal(out.activeConnections, 0, '未配 CAPTURE_DIR 时不应有任何在途计数');
    });

    it('页面路由: /_admin/log 与 /_admin/capture 返回与管理页同一 HTML', async () => {
        const base = await fetch(`${sudoUrl}/_admin`);
        const log = await fetch(`${sudoUrl}/_admin/log`);
        const cap = await fetch(`${sudoUrl}/_admin/capture`);
        assert.equal(log.status, 200);
        assert.equal(log.headers.get('content-type'), 'text/html; charset=utf-8');
        const baseText = await base.text(); // 响应体只可消费一次，取一次复用
        assert.equal(await log.text(), baseText, 'log 页与配置页同体');
        assert.equal(await cap.text(), baseText, 'capture 页与配置页同体');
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

// ---------- PUT /_admin/api/endpoints 保存全链（ENDPOINTS_FILE 属敏感 key,合法部署含"仅 ENV_FILE 第一文件"） ----------
describe('PUT /_admin/api/endpoints 保存全链', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-put-ep-'));
    const epJsonPath = path.join(tmp, 'ep.json');
    const envFilePath = path.join(tmp, 'base.env');
    const envExtraPath = path.join(tmp, 'extra.env'); // 空、第二 env 文件：供"部分读取失败"chmod 场景
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const FILE_BEARER = 'file-bearer-secret-4321';

    let epChild = null;
    let epUrl = '';

    async function epLogin() {
        const lr = await fetch(`${epUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(lr.status, 200, 'login 应成功');
        const sr = await fetch(`${epUrl}/_admin/api/sudo`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS }),
        });
        assert.equal(sr.status, 200, 'sudo 提权应成功');
        return { admin: cookieOf(lr), sudo: cookieOf(sr) };
    }

    async function epConfig(cookie) {
        const r = await fetch(`${epUrl}/_admin/api/config`, { headers: { Cookie: `${cookie.admin}; ${cookie.sudo}` } });
        assert.equal(r.status, 200, 'config 应 200');
        return r.json();
    }

    function epPut(cookie, body) {
        return fetch(`${epUrl}/_admin/api/endpoints`, {
            method: 'PUT',
            headers: { Cookie: `${cookie.admin}; ${cookie.sudo}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
    }

    before(async () => {
        // 文件端点带 inboundBearer:供 matchPath 凭据保留场景
        fs.writeFileSync(epJsonPath, JSON.stringify([
            { path: '/file-ep', default_backend: 'up', protocol: 'openai', inboundBearer: FILE_BEARER },
        ]));
        fs.writeFileSync(envFilePath, `ENDPOINTS_FILE=${epJsonPath}\n`);
        fs.writeFileSync(envExtraPath, '');

        const port = await findFreePort(24599);
        epUrl = `http://127.0.0.1:${port}`;
        epChild = spawn('bun', [APP_ENTRY], {
            // ENDPOINTS_FILE 显式置空防继承外部值;文件层定义经 mergeEnvFirstWins 优先于 baseEnv 兜底
            env: {
                ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port),
                ENV_FILE: `${envFilePath}:${envExtraPath}`, ENDPOINTS_FILE: '',
                ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS,
                BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai', apiKey: BACKEND_API_KEY } }),
                ENDPOINTS: JSON.stringify([]),
            },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
        });
        epChild.stdout.resume();
        epChild.stderr.resume();
        await waitFor(async () => {
            const r = await fetch(`${epUrl}/_admin`);
            if (r.status !== 200) throw new Error(`status ${r.status}`);
        }, 15000, 'PUT 保存全链实例启动');
    });

    after(async () => {
        if (epChild) {
            epChild.kill('SIGTERM');
            await new Promise(resolve => {
                if (epChild.exitCode !== null) return resolve();
                epChild.once('exit', resolve);
                setTimeout(() => { try { epChild.kill('SIGKILL'); } catch {} resolve(); }, 2000);
            });
        }
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('前置:ENDPOINTS_FILE 仅配置在 ENV_FILE 第一文件（进程 env 不含）→ config 报 true', async () => {
        const cookie = await epLogin();
        const cfg = await epConfig(cookie);
        assert.equal(cfg.admin.endpointsFileAvailable, true, '第一文件配置的 ENDPOINTS_FILE 应判定可用（mergedEnv 来源）');
        assert.ok(cfg.endpoints.some(ep => ep.path === '/file-ep'), '文件端点应已生效（侧面确认启动走的是文件层）');
    });

    it('PUT 成功: 写盘 0600 + reload 生效 + rev 自增 + matchPath 凭据保留', async () => {
        const cookie = await epLogin();
        const before = await epConfig(cookie);
        assert.ok(before.endpoints[0].inboundBearer, '现端点应已配置凭据（掩码形态）');

        // 改 path + 带 matchPath 定位现端点;inboundBearer 缺席 = 保持;杂字段应被白名单剥离
        const renamed = [{ matchPath: '/file-ep', path: '/file-ep2', default_backend: 'up', protocol: 'openai', bogusField: 'x' }];
        const r = await epPut(cookie, { rev: before.rev, endpoints: renamed, backendPeaks: {} });
        assert.equal(r.status, 200, '合法提交应 200');
        const out = await r.json();
        assert.equal(out.ok, true);
        assert.equal(out.warnings, undefined, '无前缀重叠时响应不应带 warnings');

        const after = await epConfig(cookie);
        assert.notEqual(after.rev, before.rev, '成功保存应推进 rev');
        assert.equal(Number(after.rev.split('-')[1]), Number(before.rev.split('-')[1]) + 1, 'reload 计数应自增 1');
        assert.ok(after.endpoints.some(ep => ep.path === '/file-ep2'), '改名端点应生效');
        assert.ok(after.endpoints.find(ep => ep.path === '/file-ep2').inboundBearer, 'matchPath 定位的凭据应保留');

        const onDisk = fs.readFileSync(epJsonPath, 'utf8');
        assert.equal(fs.statSync(epJsonPath).mode & 0o777, 0o660, 'endpoints.json 应以 0660 落盘');
        const diskFile = JSON.parse(onDisk);
        assert.deepEqual(diskFile.endpoints.map(e => e.path), ['/file-ep2']);
        assert.deepEqual(diskFile.backendPeaks, {}, '保存应写对象形态（backendPeaks 键随文件落盘）');
        assert.equal(diskFile.endpoints[0].inboundBearer, FILE_BEARER, '文件内凭据应为继承后的明文值');
        assert.equal('matchPath' in diskFile.endpoints[0], false, 'matchPath 传输期字段不得沉淀进文件');
        assert.equal('bogusField' in diskFile.endpoints[0], false, '白名单外字段不得沉淀进文件');

        // reload 生效的端到端证明:新 path + 继承凭据可走完整代理链
        const prev = upstreamRecords.length;
        const pr = await fetch(`${epUrl}/file-ep2/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${FILE_BEARER}` },
            body: JSON.stringify({ model: 'm', messages: [] }),
        });
        assert.notEqual(pr.status, 401, '继承的凭据应可用');
        assert.notEqual(pr.status, 404, '新 path 应已生效');
        await pr.text();
        await waitForUpstreamRecord(prev);

        // 审计日志:保存成功应打"配置已通过管理页面更新（sudo 会话）"
        const logsR = await fetch(`${epUrl}/_admin/api/logs`, { headers: { Cookie: cookie.admin } });
        const logsOut = await logsR.json();
        assert.ok(
            logsOut.entries.some(e => e.msg.includes('配置已通过管理页面更新（sudo 会话）')),
            '保存成功应打审计日志',
        );
    });

    it('PUT: 坏正则 400 + 文件未动 + 旧配置仍在', async () => {
        const cookie = await epLogin();
        const before = await epConfig(cookie);
        const fileBefore = fs.readFileSync(epJsonPath, 'utf8');
        const bad = [{ path: '/bad-re', default_backend: 'up', mappings: [{ pattern: '[', target_backend: 'up' }] }];
        const r = await epPut(cookie, { rev: before.rev, endpoints: bad, backendPeaks: {} });
        assert.equal(r.status, 400, '坏正则应 400');
        const body = await r.json();
        assert.match(body.error, /正则编译失败/, '错误应来自 buildConfig 的正则校验');

        assert.equal(fs.readFileSync(epJsonPath, 'utf8'), fileBefore, '校验失败不得写盘');
        const after = await epConfig(cookie);
        assert.equal(after.rev, before.rev, '失败保存不得推进 rev');
        assert.ok(after.endpoints.some(ep => ep.path === '/file-ep2'), '旧配置仍在');
    });

    it('PUT: path 完全重复 400 且不写盘', async () => {
        const cookie = await epLogin();
        const before = await epConfig(cookie);
        const fileBefore = fs.readFileSync(epJsonPath, 'utf8');
        const dup = [{ path: '/dup', default_backend: 'up' }, { path: '/dup', default_backend: 'up' }];
        const r = await epPut(cookie, { rev: before.rev, endpoints: dup, backendPeaks: {} });
        assert.equal(r.status, 400, '完全重复 path 应 400');
        const body = await r.json();
        assert.match(body.error, /完全重复/);
        assert.equal(fs.readFileSync(epJsonPath, 'utf8'), fileBefore, '重复 path 不得写盘');
        assert.equal((await epConfig(cookie)).rev, before.rev, 'rev 不应推进');
    });

    it('PUT: endpoints 含非对象元素（null/原始值/嵌套数组）400 且不写盘（防 TypeError 落 500）', async () => {
        const cookie = await epLogin();
        const before = await epConfig(cookie);
        const fileBefore = fs.readFileSync(epJsonPath, 'utf8');
        for (const bad of [[null], ['x'], [[]], [42], [undefined]]) {
            const r = await epPut(cookie, { rev: before.rev, endpoints: bad });
            assert.equal(r.status, 400, `非对象元素 ${JSON.stringify(bad)} 应 400 而非 500`);
            const body = await r.json();
            assert.equal(body.error, 'endpoints 必须为端点对象数组');
        }
        assert.equal(fs.readFileSync(epJsonPath, 'utf8'), fileBefore, '元素校验失败不得写盘');
        assert.equal((await epConfig(cookie)).rev, before.rev, 'rev 不应推进');
    });

    it('PUT: rev 不符 409（含 rev 缺失）/ 未提权 403 / sudo 过期 403 / 未配 ENDPOINTS_FILE 403', async () => {
        const cookie = await epLogin();
        const cfg = await epConfig(cookie);
        const endpoints = [{ path: '/whatever', default_backend: 'up' }];

        const r409 = await epPut(cookie, { rev: `${cfg.rev.split('-')[0]}-999`, endpoints });
        assert.equal(r409.status, 409, 'rev 不符应 409');
        const b409 = await r409.json();
        assert.equal(b409.rev, cfg.rev, '409 应携带当前 rev 供前端刷新');
        assert.match(b409.error, /刷新/);

        const rMiss = await epPut(cookie, { endpoints });
        assert.equal(rMiss.status, 409, 'rev 缺失应 409');

        const rPlain = await fetch(`${epUrl}/_admin/api/endpoints`, {
            method: 'PUT',
            headers: { Cookie: cookie.admin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ rev: cfg.rev, endpoints }),
        });
        assert.equal(rPlain.status, 403, '仅 admin 会话无 sudo → 403');
        const bPlain = await rPlain.json();
        assert.match(bPlain.error, /提权/);
        assert.notEqual(bPlain.error, 'sudo 模式未启用');

        // sudo 过期:测试端用已知口令自签过期 token(key 随口令确定性派生)
        const expired = adminMod.issueSudo(SUDO_PASS, -10);
        const rExp = await fetch(`${epUrl}/_admin/api/endpoints`, {
            method: 'PUT',
            headers: { Cookie: `${cookie.admin}; admin_sudo=${expired}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ rev: cfg.rev, endpoints }),
        });
        assert.equal(rExp.status, 403, '过期 sudo → 403');
        const bExp = await rExp.json();
        assert.match(bExp.error, /过期/);
        assert.notEqual(bExp.error, bPlain.error, '无 cookie 与过期的文案应区分');

        // 未配 ENDPOINTS_FILE:独立实例(主实例已配,无法表达该分支)
        const port3 = await findFreePort(24649);
        const miniUrl = `http://127.0.0.1:${port3}`;
        const mini = spawn('bun', [APP_ENTRY], {
            env: {
                ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port3),
                ENV_FILE: '', ENDPOINTS_FILE: '',
                ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS,
                BACKENDS: '{}', ENDPOINTS: '[]',
            },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
        });
        mini.stdout.resume();
        mini.stderr.resume();
        try {
            await waitFor(async () => {
                const r = await fetch(`${miniUrl}/_admin`);
                if (r.status !== 200) throw new Error(`status ${r.status}`);
            }, 15000, '未配 ENDPOINTS_FILE 实例启动');
            const mlr = await fetch(`${miniUrl}/_admin/api/login`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: PASSWORD }),
            });
            assert.equal(mlr.status, 200);
            const msr = await fetch(`${miniUrl}/_admin/api/sudo`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: SUDO_PASS }),
            });
            assert.equal(msr.status, 200);
            const mcfg = await (await fetch(`${miniUrl}/_admin/api/config`, { headers: { Cookie: cookieOf(mlr) } })).json();
            assert.equal(mcfg.admin.endpointsFileAvailable, false, '实例应未配 ENDPOINTS_FILE');
            const rFile = await fetch(`${miniUrl}/_admin/api/endpoints`, {
                method: 'PUT',
                headers: { Cookie: `${cookieOf(mlr)}; ${cookieOf(msr)}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ rev: mcfg.rev, endpoints: [] }),
            });
            assert.equal(rFile.status, 403, '未配 ENDPOINTS_FILE 应 403');
            assert.equal((await rFile.json()).error, '需先在 env 配置 ENDPOINTS_FILE');
        } finally {
            mini.kill('SIGKILL');
        }
    });

    it('PUT 并发: 同 rev 两提交, 先到生效后到 409', async () => {
        const cookie = await epLogin();
        const before = await epConfig(cookie);
        const [ra, rb] = await Promise.all([
            epPut(cookie, { rev: before.rev, endpoints: [{ path: '/conc-a', default_backend: 'up' }], backendPeaks: {} }),
            epPut(cookie, { rev: before.rev, endpoints: [{ path: '/conc-b', default_backend: 'up' }], backendPeaks: {} }),
        ]);
        const statuses = [ra.status, rb.status].sort();
        assert.deepEqual(statuses, [200, 409], '同 rev 并发应恰好一成一败');

        const winner = ra.status === 200 ? '/conc-a' : '/conc-b';
        const loser = ra.status === 200 ? '/conc-b' : '/conc-a';
        const after = await epConfig(cookie);
        assert.ok(after.endpoints.some(ep => ep.path === winner), '先到者应生效');
        assert.ok(!after.endpoints.some(ep => ep.path === loser), '后到者不得落盘');
        const b409 = await (ra.status === 409 ? ra : rb).json();
        assert.equal(b409.rev, after.rev, '409 应携带最新 rev');
    });

    it('PUT: pattern 含引号与 # 的 mapping 保存后 reload 生效且请求正常', async () => {
        const cookie = await epLogin();
        const before = await epConfig(cookie);
        const quoted = [
            {
                path: '/quoted-ep', default_backend: 'up', protocol: 'openai',
                mappings: [{ pattern: '^"q"#.*$', target_backend: 'up', target_model: 'quoted-hit' }],
            },
            { path: '/quoted-ep/sub', default_backend: 'up', protocol: 'openai' }, // 前缀重叠 → warnings
        ];
        const r = await epPut(cookie, { rev: before.rev, endpoints: quoted, backendPeaks: {} });
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.ok, true);
        assert.ok(Array.isArray(out.warnings) && out.warnings.length >= 1, '前缀重叠应返回 warnings');
        assert.match(out.warnings.join(' '), /前缀重叠/);

        // resolve playground 命中(经 reload 后的新配置)
        const rr = await fetch(`${epUrl}/_admin/api/resolve`, {
            method: 'POST',
            headers: { Cookie: cookie.admin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpointPath: '/quoted-ep', model: '"q"#opus' }),
        });
        assert.equal(rr.status, 200);
        const resolveOut = await rr.json();
        assert.equal(resolveOut.matched, true, '引号+# pattern 应命中');
        assert.equal(resolveOut.finalModel, 'quoted-hit');

        // 代理转发路径同样命中
        const prev = upstreamRecords.length;
        const pr = await fetch(`${epUrl}/quoted-ep/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: '"q"#opus', messages: [] }),
        });
        assert.notEqual(pr.status, 404);
        await pr.text();
        const rec = await waitForUpstreamRecord(prev);
        assert.equal(JSON.parse(rec.body).model, 'quoted-hit', 'pattern 含引号与 # 应在代理转发命中');
    });

    it('PUT: 现有 ep.json 预置坏 JSON 后保存仍自愈成功', async () => {
        const cookie = await epLogin();
        const before = await epConfig(cookie);
        fs.writeFileSync(epJsonPath, '{bad');
        const r = await epPut(cookie, { rev: before.rev, endpoints: [{ path: '/healed', default_backend: 'up' }], backendPeaks: {} });
        assert.equal(r.status, 200, '坏文件不应阻碍保存（候选完全来自提交数组,自愈）');
        await r.text();
        const after = await epConfig(cookie);
        assert.ok(after.endpoints.some(ep => ep.path === '/healed'), 'reload 应读回新文件并生效');
        const diskArr = JSON.parse(fs.readFileSync(epJsonPath, 'utf8'));
        assert.deepEqual(diskArr.endpoints.map(e => e.path), ['/healed'], '文件应被原子覆盖为合法 JSON');
    });

    it('PUT: env 文件读取失败 500 且不写盘', { skip: isRoot }, async () => {
        const cookie = await epLogin();
        const before = await epConfig(cookie);
        const fileBefore = fs.readFileSync(epJsonPath, 'utf8');
        fs.chmodSync(envExtraPath, 0o000); // 第二 env 文件不可读 → 部分失败
        try {
            const r = await epPut(cookie, { rev: before.rev, endpoints: [{ path: '/never', default_backend: 'up' }], backendPeaks: {} });
            assert.equal(r.status, 500, 'env 层读取失败应 500 拒绝保存');
            const body = await r.json();
            assert.match(body.error, /拒绝保存/);
            assert.equal(fs.readFileSync(epJsonPath, 'utf8'), fileBefore, 'env 失败不得写盘');
            assert.equal((await epConfig(cookie)).rev, before.rev, 'rev 不应推进');
        } finally {
            fs.chmodSync(envExtraPath, 0o644);
        }
    });
});

// ---------- 抓包路由与热路径（独立实例: CAPTURE_DIR/CAPTURE_MAX_BODY 隔离; /sse 走 echo 流式分支） ----------
describe('抓包路由与热路径', () => {
    const tmpCap = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-cap-'));
    const capDir = path.join(tmpCap, 'impersonator'); // 尾段恰为 impersonator → 专属目录, 落盘路径可预期
    let capChild = null;
    let capUrl = '';
    let capAdmin = '';
    let capSudo = '';

    // 日期段用例内动态取(capToday 顶部一次性取值会在午夜翻日用例中写读不一致)
    const capFile = (seq) => path.join(capDir, `capture-${captureMod.dayStr()}-${String(seq).padStart(3, '0')}.zst`);

    const readZst = (p) => new Promise((resolve, reject) => {
        const chunks = [];
        fs.createReadStream(p).pipe(zlib.createZstdDecompress())
            .on('data', c => chunks.push(c))
            .on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
            .on('error', reject);
    });

    // 等待抓包文件落盘且字节数稳定（停止 → closeCurrent 排空写队列；轮询等待，不悬挂计时器）
    async function untilStable(file) {
        await waitFor(() => {
            assert.ok(fs.existsSync(file), '抓包文件未落盘');
        }, 5000, '抓包文件出现');
        await waitFor(async () => {
            const size = fs.statSync(file).size;
            assert.ok(size > 0, '抓包文件应为非空');
            await new Promise(r => setTimeout(r, 200));
            assert.equal(fs.statSync(file).size, size, '文件字节数应稳定(写队列已排空)');
        }, 5000, '抓包文件稳定');
    }

    async function capLogin() {
        const r = await fetch(`${capUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(r.status, 200, 'login 应成功');
        return cookieOf(r);
    }

    async function capSudoUp() {
        const r = await fetch(`${capUrl}/_admin/api/sudo`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS }),
        });
        assert.equal(r.status, 200, 'sudo 提权应成功');
        return cookieOf(r);
    }

    function capPost(pathname, body, cookie) {
        return fetch(`${capUrl}${pathname}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
            body: JSON.stringify(body),
        });
    }

    before(async () => {
        const port = await findFreePort(24749);
        capUrl = `http://127.0.0.1:${port}`;
        capChild = spawn('bun', [APP_ENTRY], {
            env: {
                ...process.env,
                LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port),
                ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS,
                CAPTURE_DIR: capDir,
                CAPTURE_MAX_BODY: '1024', // 小上限：SSE 载荷 ~1.6KB 快速截断，缩短测试时长
                BACKENDS: JSON.stringify({
                    up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai', apiKey: BACKEND_API_KEY },
                }),
                ENDPOINTS: JSON.stringify([
                    { path: '/plain', default_backend: 'up', protocol: 'openai' },
                    {
                        path: '/glm', default_backend: 'up', protocol: 'anthropic', stripPathPrefix: true,
                        inboundBearer: INBOUND_BEARER,
                        mappings: [{ pattern: 'opus', target_backend: 'up', target_model: 'glm-5.3-flash' }],
                    },
                ]),
            },
            cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'],
        });
        capChild.stdout.resume();
        capChild.stderr.resume();
        await waitFor(async () => {
            const r = await fetch(`${capUrl}/_admin`);
            if (r.status !== 200) throw new Error(`status ${r.status}`);
        }, 15000, '抓包实例启动');
    });

    after(async () => {
        if (capChild) {
            capChild.kill('SIGTERM');
            await new Promise(resolve => {
                if (capChild.exitCode !== null) return resolve();
                capChild.once('exit', resolve);
                setTimeout(() => { try { capChild.kill('SIGKILL'); } catch {} resolve(); }, 2000);
            });
        }
        fs.rmSync(tmpCap, { recursive: true, force: true });
    });

    it('门禁: stream 无会话 401; capture/detail 未提权 403; 默认关闭; detail 不存在 id 404', async () => {
        capAdmin = await capLogin();
        capSudo = await capSudoUp();

        const rs = await fetch(`${capUrl}/_admin/api/capture/stream`);
        assert.equal(rs.status, 401, 'stream 无 admin 会话应 401');

        const rc = await capPost('/_admin/api/capture', { durationMin: 1 }, capAdmin);
        assert.equal(rc.status, 403, 'capture 仅 admin 会话无 sudo 应 403');

        const rd = await fetch(`${capUrl}/_admin/api/capture/detail?id=1`, { headers: { Cookie: capAdmin } });
        assert.equal(rd.status, 403, 'detail 无 sudo 应 403');

        // 重启后默认关闭：config 的 capture 由状态机驱动（运行时内存态初始即关）
        const cfg = await (await fetch(`${capUrl}/_admin/api/config`, { headers: { Cookie: capAdmin } })).json();
        assert.deepEqual(cfg.capture, { available: true, enabled: false, expiresAt: 0 });

        const r404 = await fetch(`${capUrl}/_admin/api/capture/detail?id=99999`, { headers: { Cookie: `${capAdmin}; ${capSudo}` } });
        assert.equal(r404.status, 404, '不存在的 id 应 404');
    });

    it('durationMin 缺席 → 缺省 15 分钟（裸 API 不传字段）', async () => {
        // spec：{durationMin} 开启/续期窗口默认 15 分钟。裸 API 调用不传该字段时
        // 原实现直接 400（checkDuration(undefined) 为假）——与 spec 不符。
        const r = await capPost('/_admin/api/capture', {}, `${capAdmin}; ${capSudo}`);
        assert.equal(r.status, 200, 'durationMin 缺席应按缺省开窗');
        const body = await r.json();
        assert.equal(body.ok, true);
        const delta = body.expiresAt - Date.now();
        assert.ok(delta > 14 * 60000 && delta <= 15 * 60000,
            `expiresAt 应约 15 分钟后，实际差 ${delta}ms`);
        // 收尾：显式停窗（不把 15 分钟窗口泄漏给后续用例）
        const rOff = await capPost('/_admin/api/capture', { enabled: false }, `${capAdmin}; ${capSudo}`);
        assert.equal(rOff.status, 200);
    });

    it('端到端: 开窗 → JSON/转换/SSE/admin 请求 → 停止 → 落盘成对/三元组/截断/掩码', async () => {
        const rOn = await capPost('/_admin/api/capture', { durationMin: 1 }, `${capAdmin}; ${capSudo}`);
        assert.equal(rOn.status, 200, '提权后开启抓包应 200');
        const onBody = await rOn.json();
        assert.equal(onBody.ok, true);
        assert.ok(onBody.expiresAt > Date.now(), 'expiresAt 应为未来时刻');

        const r0 = await capPost('/_admin/api/capture', { durationMin: 0 }, `${capAdmin}; ${capSudo}`);
        assert.equal(r0.status, 400, '非法 durationMin(0) 应 400');

        // 先轮询一次 stream：建立内存缓冲惰性填充窗口
        await (await fetch(`${capUrl}/_admin/api/capture/stream`, { headers: { Cookie: capAdmin } })).json();

        // 1) 普通 JSON（直连 pipe 出口），带 Authorization → 应被掩码
        const p1 = await fetch(`${capUrl}/plain/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${INBOUND_BEARER}` },
            body: JSON.stringify({ model: 'keep-me', messages: [] }),
        });
        assert.equal(p1.status, 200);
        await p1.text();

        // 2) 协议转换 JSON（缓冲出口）: upstreamRequestBody 应为转换后报文
        const p2 = await fetch(`${capUrl}/glm/v1/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${INBOUND_BEARER}` },
            body: JSON.stringify({ model: 'opus-20240229', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(p2.status, 200);
        await p2.text();

        // 3) SSE（直连 pipe + 流式）: 载荷 ~1.6KB > maxBody=1024 → 截断，客户端仍完整收完
        const sse = await fetch(`${capUrl}/plain/sse`);
        assert.equal(sse.status, 200);
        const sseText = await sse.text();
        assert.equal((sseText.match(/data: /g) || []).length, 3, '客户端应完整收到 3 个 SSE 事件(tee 不得影响流式语义)');

        // 4) 开着抓包调管理 API: /_admin 永不入抓包
        await (await capPost('/_admin/api/login', { password: PASSWORD })).text();
        await (await fetch(`${capUrl}/_admin/api/config`, { headers: { Cookie: capAdmin } })).text();

        // 停止（收尾当前文件并排空写队列）
        const rOff = await capPost('/_admin/api/capture', { enabled: false }, `${capAdmin}; ${capSudo}`);
        assert.equal(rOff.status, 200);
        assert.deepEqual(await rOff.json(), { ok: true });
        const cfgOff = await (await fetch(`${capUrl}/_admin/api/config`, { headers: { Cookie: capAdmin } })).json();
        assert.equal(cfgOff.capture.enabled, false, '停止后 config 应报 enabled false');

        const file = capFile(1);
        await untilStable(file);
        const text = await readZst(file);
        const recs = text.split('\n').filter(Boolean).map(l => JSON.parse(l)); // 每行均可解析

        // 成对完整性与三元组: id 唯一, header 扁平偶长数组
        const ids = recs.map(r => r.id);
        assert.ok(ids.length >= 3, `应至少有 3 条代理记录, 实得 ${ids.length}`);
        assert.equal(new Set(ids).size, ids.length, 'id 应唯一');
        for (const r of recs) {
            for (const k of ['v', 't', 'id', 'method', 'path', 'endpoint', 'backend', 'status', 'protocolConverted',
                'stream', 'durationMs', 'requestHeaders', 'upstreamRequestHeaders', 'responseHeaders',
                'requestBodyTruncated', 'responseBodyTruncated', 'requestBody', 'responseBody']) {
                assert.ok(k in r, `记录缺字段 ${k}`);
            }
            for (const k of ['requestHeaders', 'upstreamRequestHeaders', 'responseHeaders']) {
                assert.ok(Array.isArray(r[k]) && r[k].length % 2 === 0, `${k} 应为扁平偶长数组`);
            }
            assert.ok(typeof r.status === 'number' && r.status > 0, '成功转发记录 status 应为真实状态码');
        }

        // 普通请求: 直连 pipe, 双向 body 均未截断
        const plainRec = recs.find(r => r.path === '/plain/v1/chat/completions');
        assert.ok(plainRec, '应存在 /plain 记录');
        assert.equal(plainRec.requestBodyTruncated, false, '小 JSON 请求体不得截断');
        assert.equal(plainRec.responseBodyTruncated, false);
        assert.ok(plainRec.requestBody.includes('keep-me'));
        assert.equal(plainRec.stream, false, 'echo JSON 响应非流式');

        // SSE 记录: 原始 SSE 文本截断于 1024
        const sseRec = recs.find(r => r.path === '/plain/sse');
        assert.ok(sseRec, '应存在 /sse 记录');
        assert.equal(sseRec.stream, true);
        assert.equal(sseRec.responseBodyTruncated, true, 'SSE 响应应标记截断');
        assert.equal(sseRec.responseBody.length, 1024, '响应捕获应截断于 CAPTURE_MAX_BODY');

        // 转换记录: requestBody 为收到的原始报文, upstreamRequestBody 为转换后报文
        const glmRec = recs.find(r => r.path === '/glm/v1/messages');
        assert.ok(glmRec, '应存在 /glm 记录');
        assert.equal(glmRec.protocolConverted, true);
        assert.equal(glmRec.modelRequested, 'opus-20240229');
        assert.equal(glmRec.modelFinal, 'glm-5.3-flash');
        assert.ok(glmRec.requestBody.includes('opus-20240229'), 'requestBody 应为收到的原始 anthropic 报文');
        assert.ok(glmRec.upstreamRequestBody.includes('glm-5.3-flash'), 'upstreamRequestBody 应为转换后报文');

        // 掩码: 无完整凭据/口令入盘, 掩码形态在盘, 键偶位值奇位保序
        for (const leak of [INBOUND_BEARER, BACKEND_API_KEY, PASSWORD, SUDO_PASS]) {
            assert.ok(!text.includes(leak), `明文泄漏: ${leak}`);
        }
        const authIdx = plainRec.requestHeaders.findIndex((k, i) => i % 2 === 0 && String(k).toLowerCase() === 'authorization');
        assert.ok(authIdx >= 0, 'requestHeaders 应含 authorization 键值对');
        assert.equal(plainRec.requestHeaders[authIdx + 1], 'Bearer inbo...7890', '入站 Bearer 应以掩码形态落盘');
        assert.ok(text.includes('sk-i...9876'), '出站 apiKey 应以掩码形态落盘');
        assert.ok(!recs.some(r => String(r.path).startsWith('/_admin')), '/_admin 请求不得入抓包');
    });

    it('窗口: 停止后落盘不再增长', async () => {
        const file = capFile(1);
        const sizeBefore = fs.statSync(file).size;
        await (await fetch(`${capUrl}/plain/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'after-stop', messages: [] }),
        })).text();
        await (await fetch(`${capUrl}/plain/sse`)).text();
        await new Promise(r => setTimeout(r, 600)); // 给假想"仍在落盘"的实现留暴露时间
        assert.equal(fs.statSync(file).size, sizeBefore, '停止后文件字节数不得增长');
    });

    it('(d) 转换 SSE 出口: 抓 upstreamRequestBody(转换后)+responseBody(上游原始 SSE), 客户端收 anthropic 事件', async () => {
        // 重开窗口(上一用例已停止):001 已在盘,新窗口滚动到 002
        const rOn = await capPost('/_admin/api/capture', { durationMin: 1 }, `${capAdmin}; ${capSudo}`);
        assert.equal(rOn.status, 200);
        await (await fetch(`${capUrl}/_admin/api/capture/stream`, { headers: { Cookie: capAdmin } })).json(); // 惰性窗口

        // anthropic 端点 + stream:true + messages 数组 → 转换 SSE 路径(上游 echo /sse/chat/completions)
        const r = await fetch(`${capUrl}/glm/sse/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${INBOUND_BEARER}` },
            body: JSON.stringify({ model: 'm1', stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(r.status, 200);
        assert.ok((r.headers.get('content-type') || '').includes('text/event-stream'), '转换 SSE 出口应为 text/event-stream');
        const clientText = await r.text();
        assert.ok(clientText.includes('event: message_start'), '客户端应收到 anthropic message_start');
        assert.ok(clientText.includes('text_delta') && clientText.includes('hello'), '客户端应收到 content 增量');
        assert.ok(clientText.includes('event: message_stop'), '客户端应收到 message_stop');
        assert.ok(!clientText.includes('chat.completion.chunk'), '客户端不得收到 OpenAI 原始 chunk');

        const rOff = await capPost('/_admin/api/capture', { enabled: false }, `${capAdmin}; ${capSudo}`);
        assert.equal(rOff.status, 200);
        const file = capFile(2);
        await untilStable(file);
        const recs = (await readZst(file)).split('\n').filter(Boolean).map(l => JSON.parse(l));
        const rec = recs.find(x => x.path === '/glm/sse/messages');
        assert.ok(rec, '应存在 /glm/sse/messages 转换 SSE 记录');
        assert.equal(rec.protocolConverted, true);
        assert.equal(rec.stream, true);
        assert.ok(rec.requestBody.includes('"stream":true'), 'requestBody 应为收到的原始 anthropic 报文');
        assert.ok(rec.upstreamRequestBody.includes('"stream_options"'), 'upstreamRequestBody 应为转换后的 OpenAI 报文');
        assert.ok(rec.responseBody.includes('chat.completion.chunk'), 'responseBody 应为上游原始 OpenAI SSE(非转换产物)');
        assert.equal(rec.responseBodyTruncated, true, '原始 SSE 载荷 >1KB 应标截断');
    });

    it('缓冲出口客户端中途断连: 兜底组装标 responseBodyTruncated(空体与 truncated=false 不再并存)', async () => {
        const rOn = await capPost('/_admin/api/capture', { durationMin: 1 }, `${capAdmin}; ${capSudo}`);
        assert.equal(rOn.status, 200);
        await (await fetch(`${capUrl}/_admin/api/capture/stream`, { headers: { Cookie: capAdmin } })).json();

        // /glm/hang/messages:上游挂起响应;转换 JSON 缓冲出口在缓冲期不发响应头,客户端在途即中止 →
        // 兜底 res close 组装(不能等响应头:缓冲出口在 'end' 前不给客户端任何字节)
        const ac = new AbortController();
        const p = fetch(`${capUrl}/glm/hang/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${INBOUND_BEARER}` },
            body: JSON.stringify({ model: 'hang-probe', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
            signal: ac.signal,
        });
        await new Promise(r => setTimeout(r, 150)); // 请求已达上游且挂起(响应头仍在代理缓冲中)
        ac.abort();
        await p.catch(() => {}); // 在途中止 → fetch 拒绝属预期
        await new Promise(r => setTimeout(r, 300)); // 给兜底组装留时间

        const rOff = await capPost('/_admin/api/capture', { enabled: false }, `${capAdmin}; ${capSudo}`);
        assert.equal(rOff.status, 200);
        const file = capFile(3);
        await untilStable(file);
        const recs = (await readZst(file)).split('\n').filter(Boolean).map(l => JSON.parse(l));
        const rec = recs.find(x => String(x.requestBody).includes('hang-probe'));
        assert.ok(rec, '应存在断连请求的抓包记录');
        assert.equal(rec.responseBodyTruncated, true, '缓冲出口未完成收集应标 truncated');
        assert.equal(rec.responseBody, '', '未完成的缓冲收集不得有半截内容');
    });

    it('stream 仅元数据; detail(sudo) 完整记录; 续期重置截止时刻', async () => {
        // 重新开窗(enable)后续期(extend): 截止时刻重置为 now+5min，不叠加
        const rOn = await capPost('/_admin/api/capture', { durationMin: 1 }, `${capAdmin}; ${capSudo}`);
        assert.equal(rOn.status, 200);
        const e1 = (await rOn.json()).expiresAt;
        const rExt = await capPost('/_admin/api/capture', { durationMin: 5 }, `${capAdmin}; ${capSudo}`);
        assert.equal(rExt.status, 200);
        const e2 = (await rExt.json()).expiresAt;
        assert.ok(e2 > e1 + 3 * 60000, '续期应重置截止时刻');

        // 先轮询建立惰性窗口，再发请求
        await (await fetch(`${capUrl}/_admin/api/capture/stream`, { headers: { Cookie: capAdmin } })).json();
        await (await fetch(`${capUrl}/plain/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'meta-probe', messages: [] }),
        })).text();

        let out = null;
        await waitFor(async () => {
            const r = await fetch(`${capUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: capAdmin } });
            assert.equal(r.status, 200);
            const o = await r.json();
            assert.ok(Array.isArray(o.entries));
            assert.ok(o.entries.length >= 1, '窗口内记录应入内存缓冲');
            out = o;
        }, 5000, 'stream 出现记录');

        const entry = out.entries[out.entries.length - 1];
        for (const banned of ['requestHeaders', 'upstreamRequestHeaders', 'responseHeaders',
            'requestBody', 'upstreamRequestBody', 'responseBody']) {
            assert.ok(!(banned in entry), `元数据不得含 ${banned}`);
        }
        assert.ok(Number.isInteger(entry.id), '元数据应含 id');
        assert.ok(Number.isInteger(entry.seq) && entry.seq > 0, '元数据应含 seq');
        assert.ok(Number.isInteger(out.lastSeq) && out.lastSeq >= entry.seq, 'lastSeq 应不小于最新条目 seq');
        assert.ok(Number.isInteger(out.activeConnections) && out.activeConnections >= 0, 'activeConnections 应为非负整数');

        const dr = await fetch(`${capUrl}/_admin/api/capture/detail?id=${entry.id}`, { headers: { Cookie: `${capAdmin}; ${capSudo}` } });
        assert.equal(dr.status, 200, 'detail(sudo) 应 200');
        const detail = await dr.json();
        assert.equal(detail.id, entry.id);
        assert.ok(Array.isArray(detail.requestHeaders), 'detail 应含 headers 三元组');
        assert.ok('requestBody' in detail, 'detail 应含 body');

        // 收尾停止，不给测试进程遗留运行时窗口
        const rOff = await capPost('/_admin/api/capture', { enabled: false }, `${capAdmin}; ${capSudo}`);
        assert.equal(rOff.status, 200);
    });

    it('capture/stream 含 enabled/expiresAt: 关闭态 false/0, 开启后 true/未来毫秒', async () => {
        // 自取会话（聚焦运行时兄弟用例被跳过，describe 级 cookie 未必已置）
        capAdmin = await capLogin();
        capSudo = await capSudoUp();
        const q = (o) => fetch(`${capUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: capAdmin } }).then(o);
        const before = await (await q(r => r)).json();
        assert.equal(before.enabled, false);
        assert.equal(before.expiresAt, 0);
        // 开窗须 sudo（POST /_admin/api/capture 无 sudo 即 403，Cookie 取法对照既有用例）
        await fetch(`${capUrl}/_admin/api/capture`, { method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${capAdmin}; ${capSudo}` },
            body: JSON.stringify({ durationMin: 1 }) });
        const after = await (await q(r => r)).json();
        assert.equal(after.enabled, true);
        assert.ok(after.expiresAt > Date.now());
        // 收尾关窗(与本文件其他开窗用例惯例一致):显式停抓包并以流端点回读确认
        await fetch(`${capUrl}/_admin/api/capture`, { method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${capAdmin}; ${capSudo}` },
            body: JSON.stringify({ enabled: false }) });
        const closed = await (await q(r => r)).json();
        assert.equal(closed.enabled, false);
        assert.equal(closed.expiresAt, 0);
    });
});
