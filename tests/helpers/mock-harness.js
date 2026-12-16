// mock-harness.js — 集成测试共享脚手架:把 mock 上游(tools/mock-backend.js)与被测服务
// (src/impersonator.js)拉起一套可断言的端到端环境,供接口测试与功能测试复用。
//
// 存在的理由:此前每个集成测试文件各自手搓 echo 上游(6 份近乎重复的 findFreePort/waitFor/
// spawn/after 模板),上游行为各不相同(有的回 JSON、有的回 SSE、有的故意挂起),断言口径也各写一套。
// 统一到 mock 上游后:
//   ① 上游行为由**规则**声明而非代码分支,新增场景只加规则不加分支;
//   ② 上游收到的请求(method/path/headers/body)可经 /__requests 或 harness.requests 直接断言,
//      不必再在测试里维护自己的 upstreamRecords 副本;
//   ③ 预置响应与请求记录同源,「mock 返回 X 且确实收到 Y」这类双向断言不再需要两套夹具。
//
// 本文件是**共享库**,不是测试用例:bun test 只收文件名以 .test./.spec./_test./_spec.
// 结尾的文件(下划线变体实测为 _test./_spec.,非 _test_./_spec_.);本文件名
// mock-harness.js,四种结尾形态都不匹配,故不会被收集。

const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');
const { createMockServer } = require('../../tools/mock-backend');

const APP_ENTRY = path.join(__dirname, '..', '..', 'src', 'impersonator.js');
const APP_CWD = path.join(__dirname, '..', '..');

// 从 start 起探测空闲端口,占用则递增,避免与残留服务冲突
function findFreePort(start, limit = 50) {
    return new Promise((resolve, reject) => {
        const tryPort = (p, left) => {
            if (left <= 0) return reject(new Error(`${start} 起未找到空闲端口`));
            const srv = net.createServer();
            srv.once('error', () => tryPort(p + 1, left - 1));
            srv.once('listening', () => srv.close(() => resolve(p)));
            srv.listen(p, '127.0.0.1');
        };
        tryPort(start, limit);
    });
}

// 端口段登记表:记录**在跑**的服务的 portBase 段,并发占用同一段直接报错。
//
// 为什么需要:两个服务若并发共用同一端口段会互相抢端口——表现是「一个服务的
// mock 上游指向了另一个服务的 mock」,断言时看到的是莫名其妙的 undefined,
// 而根因(端口段重复)离现场很远。在起服务那一刻把冲突喊出来,比在断言里
// 看到 undefined 强得多。
//
// 顺序复用同一段是合法的(bun test 的 describe 顺序执行,前一个服务已停),
// 故登记随服务 stop 释放,只挡并发重叠。
const usedPortBases = new Map();

function claimPortBase(portBase, label) {
    if (usedPortBases.has(portBase)) {
        throw new Error(
            `端口段 ${portBase} 已被在跑的 ${usedPortBases.get(portBase)} 占用,又分配给 ${label}。`
            + `两个在跑的服务共用端口段会互相抢端口,请给并发的 describe 分配不同的段。`);
    }
    usedPortBases.set(portBase, label);
}

function releasePortBase(portBase) {
    usedPortBases.delete(portBase);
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

/**
 * 拉起 mock 上游(同进程内联,不另起子进程)。
 * @param {Array} rules 预置响应规则(见 tools/mock-backend.js 文件头)
 * @returns {Promise<{port:number, baseUrl:string, requests:Function, reset:Function, close:Function}>}
 */
async function startMockUpstream(rules = []) {
    const inst = createMockServer({ rules });
    await new Promise((resolve, reject) => {
        inst.server.once('error', reject);
        inst.server.listen(0, '127.0.0.1', resolve);
    });
    const port = inst.server.address().port;
    return {
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        // 上游收到的请求(等价 /__requests,但省一次 HTTP 往返)
        requests: () => inst.requests.slice(),
        reset: () => inst.reset(),
        close: () => new Promise(resolve => {
            if (typeof inst.server.closeIdleConnections === 'function') inst.server.closeIdleConnections();
            inst.server.close(resolve);
        }),
    };
}

/**
 * 拉起被测服务(bun 跑真实 src/impersonator.js),后台指向 mock 上游。
 * @param {object} opts
 * @param {object} opts.backends  BACKENDS 值(对象);缺省用 mock 上游自身
 * @param {Array}  opts.endpoints ENDPOINTS 值(数组)
 * @param {object} opts.env       额外进程 env
 * @returns {Promise<object>} harness
 */
async function startService(opts = {}) {
    const mock = opts.mock;
    const portBase = opts.portBase || 26099;
    const label = opts.label || 'startService';

    // 并发占用同一端口段直接报错(顺序复用合法,随 stop 释放)
    claimPortBase(portBase, label);

    const backends = opts.backends || (mock ? {
        mock: { target: mock.baseUrl, protocol: 'openai' },
    } : undefined);

    const envBase = Object.assign({}, process.env, {
        LISTEN_HOST: '127.0.0.1',
    }, opts.env || {});
    if (backends) envBase.BACKENDS = JSON.stringify(backends);
    if (opts.endpoints) envBase.ENDPOINTS = JSON.stringify(opts.endpoints);

    // 端口探测与真正绑定之间存在竞态窗口:并发跑的测试文件(或残留服务)可能同时
    // 探测到同一端口,其中一个服务 bind 失败(EADDRINUSE)起不来。
    // 做法:绑定失败(child 早退)就换一个端口重试,而不是把锅甩给调用方。
    const maxAttempts = opts.portAttempts || 20;
    let lastErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const port = await findFreePort(portBase + attempt);
        const baseUrl = `http://127.0.0.1:${port}`;
        const env = Object.assign({}, envBase, { LISTEN_PORT: String(port) });

        const child = spawn('bun', [APP_ENTRY], { env, cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => { stdout += d.toString(); });
        child.stderr.on('data', d => { stderr += d.toString(); });

        // 服务进程早退 = 端口被占(或其他启动失败):换端口重试
        let exited = false;
        let exitInfo = null;
        child.on('exit', (code, signal) => { exited = true; exitInfo = { code, signal }; });

        try {
            await waitFor(async () => {
                if (exited) throw new Error(`服务进程早退(code=${exitInfo.code} signal=${exitInfo.signal}): ${stderr.slice(-400)}`);
                const r = await fetch(`${baseUrl}/_admin`);
                if (r.status !== 200) throw new Error(`status ${r.status}`);
            }, 15000, 'impersonator 服务启动');
        } catch (e) {
            lastErr = e;
            try { child.kill('SIGKILL'); } catch {}
            await new Promise(resolve => child.exitCode !== null ? resolve() : child.once('exit', resolve));
            if (/EADDRINUSE|address already in use/i.test(stderr)) continue; // 撞端口 → 换端口重试
            releasePortBase(portBase);
            throw e;
        }

        return {
            baseUrl,
            port,
            child,
            stdout: () => stdout,
            stderr: () => stderr,
            stop: async () => {
                releasePortBase(portBase);
                child.kill('SIGTERM');
                await new Promise(resolve => {
                    if (child.exitCode !== null) return resolve();
                    child.once('exit', resolve);
                    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 2000);
                });
            },
        };
    }
    releasePortBase(portBase);
    throw new Error(`连续 ${maxAttempts} 次起服务失败(端口自 ${portBase} 起): ${lastErr && lastErr.message}`);
}

/**
 * 登录取会话 Cookie(取 Set-Cookie 的第一段)。
 * @returns {Promise<string>} "admin_session=..."
 */
async function login(baseUrl, password) {
    const r = await fetch(`${baseUrl}/_admin/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
    });
    if (r.status !== 200) throw new Error(`login 失败: status ${r.status}`);
    const sc = r.headers.get('set-cookie');
    if (!sc) throw new Error('login 响应缺少 Set-Cookie');
    return sc.split(';')[0];
}

/**
 * 提权取 sudo Cookie(取 Set-Cookie 的第一段)。
 * @returns {Promise<string>} "admin_sudo=..."
 */
async function sudo(baseUrl, password) {
    const r = await fetch(`${baseUrl}/_admin/api/sudo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
    });
    if (r.status !== 200) throw new Error(`sudo 失败: status ${r.status}`);
    const sc = r.headers.get('set-cookie');
    if (!sc) throw new Error('sudo 响应缺少 Set-Cookie');
    return sc.split(';')[0];
}

/**
 * 保留 header 名原始大小写的 HTTP 客户端(基于 node:http)。
 * 为什么不用 fetch:bun 的 fetch 客户端会把出站 header 名规范化成 Title-Case
 * ('authorization' → 'Authorization'),而 bun 的 node:http 不改写——测「上游收到
 * 客户端原始大小写」这类语义必须用后者(bun 的 http **服务端**能原样保留收到的
 * 大小写,改写发生在客户端这一侧)。
 * @param {string} baseUrl 形如 http://127.0.0.1:1234
 * @param {object} [opts]
 * @param {string} [opts.method='GET']
 * @param {string} [opts.path='/']
 * @param {object} [opts.headers={}] 头名按给定写法原样发出
 * @param {string|Buffer} [opts.body] 省略/null 表示无请求体
 * @param {number} [opts.timeoutMs=30000] 请求级超时;超时按错误 reject,
 *        避免被测服务挂死时整个 promise 永不 settle、只能等 runner 的全局超时兜底
 * @returns {Promise<{status:number, headers:object, body:string}>}
 */
function requestRaw(baseUrl, { method = 'GET', path = '/', headers = {}, body, timeoutMs = 30000 } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(path, baseUrl);
        const hdrs = { ...headers };
        // 未显式给 Content-Length 时按请求体长度补一个(调用方自带则不改写)
        if (body != null && !Object.keys(hdrs).some(k => k.toLowerCase() === 'content-length')) {
            hdrs['Content-Length'] = Buffer.byteLength(body);
        }
        // settled 门闩:请求已完成后再触发超时/错误也不重复结算
        let settled = false;
        let timer = null;
        let req = null;
        const finish = (fn, arg) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            fn(arg);
        };
        try {
            req = http.request({
                hostname: u.hostname,
                port: u.port,
                path: u.pathname + u.search,
                method,
                headers: hdrs,
            }, res => {
                const chunks = [];
                res.on('data', d => chunks.push(d));
                // 响应体被中途掐断时 res 会发 error,一并走 reject(否则 promise 永不 settle)
                res.on('error', e => finish(reject, e));
                res.on('end', () => finish(resolve, {
                    status: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks).toString('utf8'),
                }));
            });
            req.on('error', e => finish(reject, e));
            // 计时器**在 req 成功创建之后**才武装:http.request 对非法头名/头值/方法会
            // 同步抛(ERR_INVALID_HTTP_TOKEN),那时若计时器已武装,到点回调会访问尚未
            // 赋值的 req(TDZ)→ uncaught ReferenceError,且与真实原因相隔 30 秒。
            timer = setTimeout(() => {
                // 先结算再断开:门闩保证随后到达的 socket error 不再二次结算
                finish(reject, new Error(`请求超时(${timeoutMs}ms): ${method} ${u.pathname}`));
                req?.destroy();
            }, timeoutMs);
            if (typeof timer.unref === 'function') timer.unref(); // 不因计时器本身吊住进程退出
            if (body != null) req.write(body);
            req.end();
        } catch (e) {
            // 同步抛出(非法头名/头值/方法等):撤掉计时器再 reject,不留悬挂定时器
            finish(reject, e);
            req?.destroy();
        }
    });
}

// 扁平 header 数组(与 mock 上游记录同格式)→ 对象;同名头取最后一个
function headersToObject(flat) {
    const out = {};
    for (let i = 0; i < flat.length; i += 2) out[flat[i]] = flat[i + 1];
    return out;
}

// 扁平 header 数组 → 「原样大小写」的对象(同名头保留首次出现的写法)。
// req.headers 被 Node 规范化成小写;「出站保留客户端原始大小写」这类语义
// 只能从 rawHeaders 断言,故单列一个不破坏大小写的转换。
function rawHeadersToObject(flat) {
    const out = {};
    for (let i = 0; i < flat.length; i += 2) {
        const k = flat[i];
        if (!Object.hasOwn(out, k)) out[k] = flat[i + 1];
    }
    return out;
}

module.exports = {
    findFreePort,
    waitFor,
    startMockUpstream,
    startService,
    login,
    sudo,
    requestRaw,
    headersToObject,
    rawHeadersToObject,
};
