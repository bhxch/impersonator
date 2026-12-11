// test-admin-api-integration.js
// 管理 API 契约面集成测试：逐路由 × 鉴权分级（无会话 / 登录会话 / 已提权）× 参数校验矩阵。
// 路由清单以 src/impersonator.js 的 handleAdminRequest 为准（页面本体与 viewer 静态模块之外，
// 全部 /_admin/api/** 路由都在统一会话门 checkAdminAuth 之后，sudo 门在其内）。
//
// 覆盖什么：
//   ① 会话门：全部管理 API 路由在无会话时一律 401 Unauthorized（会话门先于 sudo 门）。
//   ② 方法契约：方法不匹配（对 POST-only 路由发 GET 等）落到兜底 404 {"error":"Not found"}；
//      未注册的管理 API 路径同样 404；viewer 静态模块的白名单外文件名是**另一种** 404 文案
//      （小写 "not found"，且不经会话门）。
//   ③ sudo 门禁：仅登录会话 → 403 且文案可区分于「sudo 模式未启用」；sudo cookie 非法 →
//      403「sudo 会话已过期或无效」；admin 会话 token 冒充 sudo → 同 403（密钥域隔离）。
//   ④ 环境前置门：ENDPOINTS_FILE / CAPTURE_DIR 未配 → 403 各自的专属文案（与 sudo 三级可区分）。
//   ⑤ 参数校验矩阵：peak exempt/revoke（level/key/mode/until）、resolve、logs since、
//      capture body/detail、PUT endpoints（非 JSON body 绝不写盘）。
//   ⑥ 出口契约：config 的 peak 段形状（windows，不是 windowsRaw）、peak.bindings、serverTz、holiday 段。
//   ⑦ 响应头契约：管理 JSON 统一 no-store + nosniff；管理页 no-store/nosniff/X-Frame-Options/CSP。
//
// 怎么跑：
//   cd /share/rw/repo/tools/impersonator && node --test tests/integration/test-admin-api-integration.js
//   （需本机安装 bun：被测服务由 bun 跑真实 src/impersonator.js。本文件独占端口段 28199~29199，
//     与其他并行测试文件不冲突；每个 describe 用自己的 portBase。）
//
// 依赖什么夹具：
//   tests/helpers/mock-harness.js（共享脚手架：内联 mock 上游 + 被测服务 + login/sudo 取 Cookie）。
//   mock 上游走 echo 形态（无规则命中即回显请求元组），只当转发后台，不参与本文件的断言。
//   高峰三层绑定用 ENDPOINTS_FILE 形态（端点 peak + 映射 peak + backendPeaks）夹具提供。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('../helpers/mock-harness');

const PASSWORD = 'adminapi-pass-123';
const SUDO_PASS = 'adminapi-sudo-pass-456';

// ---------- 路由清单（src/impersonator.js handleAdminRequest 的 /_admin/api/** 全量） ----------
// auth: 'session' = 只需登录会话；'sudo' = 登录会话 + sudo 提权（requireSudo）
const API_ROUTES = [
    { method: 'GET', path: '/_admin/api/config', auth: 'session' },
    { method: 'PUT', path: '/_admin/api/endpoints', auth: 'sudo' },
    { method: 'POST', path: '/_admin/api/endpoints/reload', auth: 'sudo' },
    { method: 'GET', path: '/_admin/api/logs', auth: 'session' },
    { method: 'POST', path: '/_admin/api/resolve', auth: 'session' },
    { method: 'POST', path: '/_admin/api/capture', auth: 'sudo' },
    { method: 'POST', path: '/_admin/api/capture/flush', auth: 'sudo' },
    { method: 'POST', path: '/_admin/api/peak/exempt', auth: 'sudo' },
    { method: 'POST', path: '/_admin/api/peak/revoke', auth: 'sudo' },
    { method: 'GET', path: '/_admin/api/capture/stream', auth: 'session' },
    { method: 'GET', path: '/_admin/api/capture/files', auth: 'session' },
    { method: 'GET', path: '/_admin/api/capture/archive', auth: 'session' },
    { method: 'GET', path: '/_admin/api/capture/archive/record', auth: 'sudo' },
    { method: 'GET', path: '/_admin/api/capture/archive/search', auth: 'sudo' },
    { method: 'GET', path: '/_admin/api/capture/body', auth: 'sudo' },
    { method: 'GET', path: '/_admin/api/capture/detail', auth: 'sudo' },
];

// 方法不匹配用的错法：GET 路由改发 POST，POST/PUT 路由改发 GET
const wrongMethod = (method) => (method === 'GET' ? 'POST' : 'GET');

// ---------- 通用小工具 ----------
// 统一请求封装：cookie 省略即无会话；body 省略即不发 body（非 JSON 串原样发送）
async function call(baseUrl, method, pathname, { cookie, body, headers } = {}) {
    const hds = Object.assign({}, headers);
    if (cookie) hds.Cookie = cookie;
    if (body !== undefined) hds['Content-Type'] = 'application/json';
    const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    return fetch(baseUrl + pathname, { method, headers: hds, body: payload });
}

// 读 JSON 响应体（非 JSON 时回 {__notJson: 原文}，便于断言时看清实际内容）
async function readJson(res) {
    const text = await res.text();
    try { return JSON.parse(text); } catch { return { __notJson: text }; }
}

// 每个 describe 独立拉起「mock 上游 + 被测服务」；after 里停干净，不留悬挂进程
async function bootInstance(portBase, { env = {}, endpoints, backends } = {}) {
    const mock = await h.startMockUpstream([]);
    const svc = await h.startService({ mock, portBase, endpoints, backends, env });
    return { mock, svc };
}

async function shutdownInstance(inst) {
    if (!inst) return;
    await inst.svc.stop();
    await inst.mock.close();
}

// 端点文件夹具：端点级 peak + 映射级 peak + 后端级 peak（backendPeaks）三层齐备
// 键名沿用配置输入形态（tz/windows/spillMin/holiday），与出口形态不同，出口断言见「config 出口契约」
function writePeakEndpointsFile(file, backendId) {
    fs.writeFileSync(file, JSON.stringify({
        endpoints: [{
            path: '/e1',
            protocol: 'openai',
            default_backend: backendId,
            peak: { tz: 'Asia/Shanghai', spillMin: 5, holiday: 'cn', windows: [{ start: '09:00', end: '18:00', days: [1, 2, 3] }] },
            mappings: [{ pattern: 'gpt-.*', target_backend: backendId, target_model: 'mm', peak: { windows: [{ start: '10:00', end: '11:00' }] } }],
        }],
        backendPeaks: { [backendId]: { windows: [{ start: '08:00', end: '09:00' }] } },
    }, null, 2));
}

// ==========================================================================
// ① 会话门：全部管理 API 路由在无会话时一律 401
// ==========================================================================
describe('会话门（管理 API 无会话一律 401）', () => {
    let inst = null;
    let baseUrl = '';

    before(async () => {
        inst = await bootInstance(28199, {
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
    });

    after(async () => { await shutdownInstance(inst); inst = null; });

    it('全部 16 条管理 API 路由在无会话时返回 401 {"error":"Unauthorized"}', async () => {
        assert.equal(API_ROUTES.length, 16, '路由清单应覆盖 handleAdminRequest 的 /_admin/api/** 全量');
        for (const r of API_ROUTES) {
            const res = await call(baseUrl, r.method, r.path);
            assert.equal(res.status, 401, `${r.method} ${r.path} 无会话应 401`);
            assert.deepEqual(await readJson(res), { error: 'Unauthorized' },
                `${r.method} ${r.path} 无会话的错误体应恰为 Unauthorized`);
        }
    });

    it('401 响应头契约：application/json + no-store + nosniff', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/api/config');
        assert.equal(res.headers.get('content-type'), 'application/json', '管理 JSON 响应应声明 application/json');
        assert.equal(res.headers.get('cache-control'), 'no-store', '管理响应不得被缓存');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff', '管理响应应带 nosniff');
    });

    it('login/sudo 是 POST-only 路由：其他方法落到会话门（无会话 401）', async () => {
        // login/sudo 两个路由位于会话门之前，但只认 POST；GET 落到会话门 → 无会话 401
        for (const p of ['/_admin/api/login', '/_admin/api/sudo']) {
            const res = await call(baseUrl, 'GET', p);
            assert.equal(res.status, 401, `GET ${p} 无会话应 401（方法不匹配落到会话门）`);
            assert.deepEqual(await readJson(res), { error: 'Unauthorized' });
        }
    });

    it('viewer 静态模块在会话门之前：白名单外文件名返回 404 "not found"（非 401）', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/viewer/nope.js');
        assert.equal(res.status, 404, 'viewer 白名单外文件名应 404');
        assert.deepEqual(await readJson(res), { error: 'not found' },
            'viewer 模块的 404 文案是小写 "not found"，与管理 API 兜底的 "Not found" 不同');
    });
});

// ==========================================================================
// ② 方法契约：方法不匹配 → 404 {"error":"Not found"}
// ==========================================================================
describe('方法契约（方法不匹配落兜底 404）', () => {
    let inst = null;
    let baseUrl = '';
    let cookie = '';

    before(async () => {
        inst = await bootInstance(28299, {
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
        cookie = await h.login(baseUrl, PASSWORD);
    });

    after(async () => { await shutdownInstance(inst); inst = null; });

    it('带会话时对每条路由发错方法 → 404 {"error":"Not found"}', async () => {
        for (const r of API_ROUTES) {
            const res = await call(baseUrl, wrongMethod(r.method), r.path, { cookie });
            assert.equal(res.status, 404, `${wrongMethod(r.method)} ${r.path}（路由只认 ${r.method}）应 404`);
            assert.deepEqual(await readJson(res), { error: 'Not found' },
                `${wrongMethod(r.method)} ${r.path} 的 404 错误体`);
        }
    });

    it('带会话时 login/sudo 的 GET → 404（这两个路由只认 POST）', async () => {
        for (const p of ['/_admin/api/login', '/_admin/api/sudo']) {
            const res = await call(baseUrl, 'GET', p, { cookie });
            assert.equal(res.status, 404, `GET ${p} 带会话应 404`);
            assert.deepEqual(await readJson(res), { error: 'Not found' });
        }
    });

    it('未注册的管理 API 路径 → 404 {"error":"Not found"}', async () => {
        for (const p of ['/_admin/api/nope', '/_admin/api/', '/_admin/api/config/extra', '/_admin/api/capture/nope']) {
            const res = await call(baseUrl, 'GET', p, { cookie });
            assert.equal(res.status, 404, `${p} 应 404`);
            assert.deepEqual(await readJson(res), { error: 'Not found' });
        }
    });
});

// ==========================================================================
// ③ sudo 门禁：仅登录会话 → 403，文案可区分于「sudo 模式未启用」
// ==========================================================================
describe('sudo 门禁（仅登录会话 403，文案可区分）', () => {
    let inst = null;
    let baseUrl = '';
    let cookie = '';

    before(async () => {
        inst = await bootInstance(28399, {
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
        cookie = await h.login(baseUrl, PASSWORD);
    });

    after(async () => { await shutdownInstance(inst); inst = null; });

    it('仅登录会话访问全部 sudo 路由 → 403，文案含 sudo 但不等于「sudo 模式未启用」', async () => {
        const sudoRoutes = API_ROUTES.filter(r => r.auth === 'sudo');
        assert.equal(sudoRoutes.length, 10, 'sudo 路由应有 10 条');
        for (const r of sudoRoutes) {
            const res = await call(baseUrl, r.method, r.path, {
                cookie,
                body: r.method === 'GET' ? undefined : {},
            });
            assert.equal(res.status, 403, `${r.method} ${r.path} 仅登录会话应 403`);
            const body = await readJson(res);
            assert.equal(typeof body.error, 'string', `${r.method} ${r.path} 应带 error 文案`);
            assert.notEqual(body.error, 'sudo 模式未启用',
                `${r.method} ${r.path} 的 403 文案须能区分于「sudo 模式未启用」（本实例已配 SUDO_PASSWORD）`);
            assert.match(body.error, /sudo/, `${r.method} ${r.path} 的 403 文案应点名 sudo`);
        }
    });

    it('带操作提示的两条路由文案逐字固定', async () => {
        const put = await call(baseUrl, 'PUT', '/_admin/api/endpoints', { cookie, body: {} });
        assert.equal(put.status, 403);
        assert.deepEqual(await readJson(put), { error: '需要 sudo 提权，请先完成提权再保存' });

        const reload = await call(baseUrl, 'POST', '/_admin/api/endpoints/reload', { cookie, body: {} });
        assert.equal(reload.status, 403);
        assert.deepEqual(await readJson(reload), { error: '需要 sudo 提权，请先完成提权再重载' });

        const generic = await call(baseUrl, 'POST', '/_admin/api/capture', { cookie, body: {} });
        assert.equal(generic.status, 403);
        assert.deepEqual(await readJson(generic), { error: '需要 sudo 提权，请先完成提权' });
    });

    it('sudo cookie 值非法 → 403「sudo 会话已过期或无效，请重新提权」', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/api/capture/detail?id=1', {
            cookie: `${cookie}; admin_sudo=garbage-token`,
        });
        assert.equal(res.status, 403);
        assert.deepEqual(await readJson(res), { error: 'sudo 会话已过期或无效，请重新提权' });
    });

    it('admin 会话 token 冒充 admin_sudo → 同样 403（两把钥匙密钥域隔离）', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/api/capture/detail?id=1', {
            cookie: `${cookie}; admin_sudo=${cookie.split('=')[1]}`,
        });
        assert.equal(res.status, 403, '会话 token 不得当 sudo token 用');
        assert.deepEqual(await readJson(res), { error: 'sudo 会话已过期或无效，请重新提权' });
    });

    it('仅需登录会话的路由在登录会话下可用（不得被 sudo 门误伤）', async () => {
        const cfg = await call(baseUrl, 'GET', '/_admin/api/config', { cookie });
        assert.equal(cfg.status, 200, 'config 只需登录会话');

        const logs = await call(baseUrl, 'GET', '/_admin/api/logs', { cookie });
        assert.equal(logs.status, 200, 'logs 只需登录会话');

        const resolve = await call(baseUrl, 'POST', '/_admin/api/resolve', {
            cookie, body: { endpointPath: '/e1', model: 'gpt-4' },
        });
        assert.equal(resolve.status, 200, 'resolve 只需登录会话');

        const stream = await call(baseUrl, 'GET', '/_admin/api/capture/stream', { cookie });
        assert.equal(stream.status, 200, 'capture/stream 只需登录会话');

        const files = await call(baseUrl, 'GET', '/_admin/api/capture/files', { cookie });
        assert.equal(files.status, 200, 'capture/files 只需登录会话');
    });
});

// ==========================================================================
// ④ sudo 模式未启用：所有 sudo 路由的 403 文案
// ==========================================================================
describe('sudo 模式未启用分支（403「sudo 模式未启用」）', () => {
    let inst = null;
    let baseUrl = '';
    let cookie = '';

    before(async () => {
        inst = await bootInstance(28499, {
            // SUDO_PASSWORD 显式置空，防继承外部环境里的同名变量
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: '' },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
        cookie = await h.login(baseUrl, PASSWORD);
    });

    after(async () => { await shutdownInstance(inst); inst = null; });

    it('未配 SUDO_PASSWORD：全部 sudo 路由 → 403 {"error":"sudo 模式未启用"}', async () => {
        for (const r of API_ROUTES.filter(x => x.auth === 'sudo')) {
            const res = await call(baseUrl, r.method, r.path, {
                cookie,
                body: r.method === 'GET' ? undefined : {},
            });
            assert.equal(res.status, 403, `${r.method} ${r.path} 未启用 sudo 应 403`);
            assert.deepEqual(await readJson(res), { error: 'sudo 模式未启用' },
                `${r.method} ${r.path} 未启用 sudo 的 403 文案`);
        }
    });

    it('config.admin 报 sudoEnabled=false 且 sudoActive=false', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/api/config', { cookie });
        assert.equal(res.status, 200);
        const cfg = await readJson(res);
        assert.equal(cfg.admin.sudoEnabled, false, '未配 SUDO_PASSWORD 时 sudoEnabled 应为 false');
        assert.equal(cfg.admin.sudoActive, false, '未配 SUDO_PASSWORD 时 sudoActive 应为 false');
        assert.equal(cfg.admin.sudoExpiresAt, 0, '未配 SUDO_PASSWORD 时 sudoExpiresAt 应为 0');
    });
});

// ==========================================================================
// ⑤ 环境前置门：ENDPOINTS_FILE / CAPTURE_DIR 未配
// ==========================================================================
describe('环境前置门（ENDPOINTS_FILE / CAPTURE_DIR 未配）', () => {
    let inst = null;
    let baseUrl = '';
    let cookie = '';
    let sudoCookie = '';

    before(async () => {
        inst = await bootInstance(28599, {
            // 显式置空两个敏感键，防继承外部环境
            env: {
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
                ENDPOINTS_FILE: '',
                CAPTURE_DIR: '',
            },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
        cookie = await h.login(baseUrl, PASSWORD);
        sudoCookie = await h.sudo(baseUrl, SUDO_PASS);
    });

    after(async () => { await shutdownInstance(inst); inst = null; });

    it('PUT /_admin/api/endpoints 未配 ENDPOINTS_FILE → 403 专属文案', async () => {
        const res = await call(baseUrl, 'PUT', '/_admin/api/endpoints', {
            cookie: `${cookie}; ${sudoCookie}`,
            body: { rev: 'x', endpoints: [], backendPeaks: {} },
        });
        assert.equal(res.status, 403);
        assert.deepEqual(await readJson(res), { error: '需先在 env 配置 ENDPOINTS_FILE' });
    });

    it('POST /_admin/api/endpoints/reload 未配 ENDPOINTS_FILE → 403 专属文案', async () => {
        const res = await call(baseUrl, 'POST', '/_admin/api/endpoints/reload', {
            cookie: `${cookie}; ${sudoCookie}`,
            body: {},
        });
        assert.equal(res.status, 403);
        assert.deepEqual(await readJson(res), { error: '需先在 env 配置 ENDPOINTS_FILE' });
    });

    it('POST /_admin/api/capture 开窗未配 CAPTURE_DIR → 403 专属文案', async () => {
        const res = await call(baseUrl, 'POST', '/_admin/api/capture', {
            cookie: `${cookie}; ${sudoCookie}`,
            body: { durationMin: 5 },
        });
        assert.equal(res.status, 403);
        assert.deepEqual(await readJson(res), { error: '需先在 env 配置 CAPTURE_DIR' });
    });

    it('POST /_admin/api/capture 停窗（enabled:false）与 CAPTURE_DIR 无关 → 200', async () => {
        // 停止分支先于 dir 判定（源码：body.enabled === false 早于 capture.dir 检查）
        const res = await call(baseUrl, 'POST', '/_admin/api/capture', {
            cookie: `${cookie}; ${sudoCookie}`,
            body: { enabled: false },
        });
        assert.equal(res.status, 200, '停窗不该被 CAPTURE_DIR 未配挡住');
        assert.deepEqual(await readJson(res), { ok: true });
    });

    it('GET /_admin/api/capture/files 未配 CAPTURE_DIR → 200 {available:false,files:[]}', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/api/capture/files', { cookie });
        assert.equal(res.status, 200);
        assert.deepEqual(await readJson(res), { available: false, files: [] });
    });

    it('GET /_admin/api/capture/archive 未配 CAPTURE_DIR → 404 明确说明未配置', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/api/capture/archive?file=capture-20260101-001.zst', { cookie });
        assert.equal(res.status, 404);
        assert.deepEqual(await readJson(res), { error: '服务端未配置 CAPTURE_DIR，无归档可查' });
    });

    it('config 报 capture.available=false 与 endpointsFileAvailable=false', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/api/config', { cookie });
        assert.equal(res.status, 200);
        const cfg = await readJson(res);
        assert.equal(cfg.capture.available, false, '未配 CAPTURE_DIR 时 capture.available 应为 false');
        assert.equal(cfg.admin.endpointsFileAvailable, false, '未配 ENDPOINTS_FILE 时 endpointsFileAvailable 应为 false');
    });
});

// ==========================================================================
// ⑥ 参数校验矩阵（peak 三层绑定齐备的实例）
// ==========================================================================
describe('参数校验矩阵', () => {
    let inst = null;
    let baseUrl = '';
    let cookie = '';
    let sudoCookie = '';
    let tmp = '';
    let endpointsFile = '';

    before(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-adminapi-'));
        endpointsFile = path.join(tmp, 'endpoints.json');
        writePeakEndpointsFile(endpointsFile, 'mock');
        inst = await bootInstance(28699, {
            env: {
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
                ENDPOINTS_FILE: endpointsFile,
            },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
        cookie = await h.login(baseUrl, PASSWORD);
        sudoCookie = await h.sudo(baseUrl, SUDO_PASS);
    });

    after(async () => {
        await shutdownInstance(inst);
        inst = null;
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const both = () => `${cookie}; ${sudoCookie}`;

    // ---- peak/exempt ----
    it('peak/exempt：level 非法 → 400 固定文案', async () => {
        for (const level of ['nope', 'Backend', '', null, 123]) {
            const res = await call(baseUrl, 'POST', '/_admin/api/peak/exempt', {
                cookie: both(), body: { level, key: 'b:mock', mode: 'once' },
            });
            assert.equal(res.status, 400, `level=${JSON.stringify(level)} 应 400`);
            assert.deepEqual(await readJson(res), { error: 'level 须为 backend|endpoint|mapping，key 须为非空字符串' });
        }
    });

    it('peak/exempt：key 缺失/空串/非字符串 → 400 同一文案', async () => {
        for (const body of [
            { level: 'backend', mode: 'once' },
            { level: 'backend', key: '', mode: 'once' },
            { level: 'backend', key: 123, mode: 'once' },
            { level: 'backend', key: null, mode: 'once' },
        ]) {
            const res = await call(baseUrl, 'POST', '/_admin/api/peak/exempt', { cookie: both(), body });
            assert.equal(res.status, 400, `body=${JSON.stringify(body)} 应 400`);
            assert.deepEqual(await readJson(res), { error: 'level 须为 backend|endpoint|mapping，key 须为非空字符串' });
        }
    });

    it('peak/exempt：mode 缺席或枚举外 → 400「mode 须为 once|until」', async () => {
        for (const body of [
            { level: 'backend', key: 'b:mock' },
            { level: 'backend', key: 'b:mock', mode: 'sometimes' },
            { level: 'backend', key: 'b:mock', mode: '' },
            { level: 'backend', key: 'b:mock', mode: 1 },
        ]) {
            const res = await call(baseUrl, 'POST', '/_admin/api/peak/exempt', { cookie: both(), body });
            assert.equal(res.status, 400, `body=${JSON.stringify(body)} 应 400`);
            assert.deepEqual(await readJson(res), { error: 'mode 须为 once|until' });
        }
    });

    it('peak/exempt：mode=once 且绑定不存在 → 404；绑定存在 → 200（once 查绑定）', async () => {
        const missing = await call(baseUrl, 'POST', '/_admin/api/peak/exempt', {
            cookie: both(), body: { level: 'backend', key: 'b:not-exist', mode: 'once' },
        });
        assert.equal(missing.status, 404, 'once 模式查不到绑定应 404');
        assert.deepEqual(await readJson(missing), { error: '未找到该绑定的高峰配置' });

        const hit = await call(baseUrl, 'POST', '/_admin/api/peak/exempt', {
            cookie: both(), body: { level: 'backend', key: 'b:mock', mode: 'once' },
        });
        assert.equal(hit.status, 200, 'once 模式命中已存在的绑定应 200');
        const body = await readJson(hit);
        assert.equal(body.ok, true);
        assert.equal(typeof body.exemptUntil, 'number', 'once 赦免应回 exemptUntil');
        assert.ok(body.exemptUntil > Date.now(), `once 赦免的 exemptUntil 应为未来时刻，实得 ${body.exemptUntil}`);
    });

    it('peak/exempt：mode=until 不查绑定（未绑定键也放行），until 非法 → 400', async () => {
        const unbound = await call(baseUrl, 'POST', '/_admin/api/peak/exempt', {
            cookie: both(), body: { level: 'backend', key: 'b:never-bound', mode: 'until', until: Date.now() + 60000 },
        });
        assert.equal(unbound.status, 200, 'until 模式不查绑定，未绑定键也应 200（与 once 的 404 形成语义差）');
        assert.equal(typeof (await readJson(unbound)).exemptUntil, 'number');

        for (const until of [1, 0, -1, 'abc', null, NaN]) {
            const res = await call(baseUrl, 'POST', '/_admin/api/peak/exempt', {
                cookie: both(), body: { level: 'backend', key: 'b:mock', mode: 'until', until },
            });
            assert.equal(res.status, 400, `until=${JSON.stringify(until)} 应 400`);
            assert.deepEqual(await readJson(res), { error: 'until 须为大于当前时刻的数值（epoch ms）' });
        }
    });

    // ---- peak/revoke ----
    it('peak/revoke：level 非法 / key 空 → 400 同一文案', async () => {
        for (const body of [
            { level: 'nope', key: 'b:mock' },
            { level: 'backend', key: '' },
            { level: 'backend' },
            { level: 'endpoint', key: 5 },
        ]) {
            const res = await call(baseUrl, 'POST', '/_admin/api/peak/revoke', { cookie: both(), body });
            assert.equal(res.status, 400, `body=${JSON.stringify(body)} 应 400`);
            assert.deepEqual(await readJson(res), { error: 'level 须为 backend|endpoint|mapping，key 须为非空字符串' });
        }
    });

    it('peak/revoke：合法 level/key 幂等 → 200（无赦免也 200）', async () => {
        const res = await call(baseUrl, 'POST', '/_admin/api/peak/revoke', {
            cookie: both(), body: { level: 'backend', key: 'b:never-bound' },
        });
        assert.equal(res.status, 200);
        assert.deepEqual(await readJson(res), { ok: true });
    });

    // ---- resolve ----
    it('resolve：endpointPath/model 缺失或非字符串 → 400 固定文案', async () => {
        for (const body of [
            { endpointPath: '/e1' },
            { model: 'gpt-4' },
            {},
            { endpointPath: 1, model: 'gpt-4' },
            { endpointPath: '/e1', model: null },
        ]) {
            const res = await call(baseUrl, 'POST', '/_admin/api/resolve', { cookie, body });
            assert.equal(res.status, 400, `body=${JSON.stringify(body)} 应 400`);
            assert.deepEqual(await readJson(res), { error: 'endpointPath 与 model 为必填字符串' });
        }
    });

    it('resolve：端点不存在 → 404 {"error":"ENDPOINT_NOT_FOUND"}', async () => {
        const res = await call(baseUrl, 'POST', '/_admin/api/resolve', {
            cookie, body: { endpointPath: '/not-exist', model: 'gpt-4' },
        });
        assert.equal(res.status, 404);
        assert.deepEqual(await readJson(res), { error: 'ENDPOINT_NOT_FOUND' });
    });

    // ---- logs ----
    it('logs：since 非数字 → 按 since=0 处理（回全量条目，不报错不返回空）', async () => {
        const all = await call(baseUrl, 'GET', '/_admin/api/logs', { cookie });
        assert.equal(all.status, 200);
        const allBody = await readJson(all);
        assert.ok(allBody.entries.length > 0, '日志缓冲区应有条目');

        // parseInt 解析失败 → NaN → `|| 0` 兜底成 0，等价「回全量」
        for (const since of ['abc', '', 'NaN', 'null']) {
            const res = await call(baseUrl, 'GET', `/_admin/api/logs?since=${encodeURIComponent(since)}`, { cookie });
            assert.equal(res.status, 200, `since=${since} 应 200`);
            const body = await readJson(res);
            assert.equal(body.entries.length, allBody.entries.length,
                `since=${since} 应等价 since=0（回全量 ${allBody.entries.length} 条）`);
            assert.equal(body.lastSeq, allBody.lastSeq, `since=${since} 的 lastSeq 应为全局值`);
        }
    });

    it('logs：since 走 parseInt 宽松口径（"1.5x" 取前缀 1，与归档参数校验的严格口径不同）', async () => {
        // 当前实现是 parseInt(...) || 0（宽松），不是 queryInt（只认纯数字串）：
        // "1.5x" 被解析成 1 → 少回第一条。这一行为被固化，避免有人误改成严格口径。
        const res = await call(baseUrl, 'GET', '/_admin/api/logs?since=1.5x', { cookie });
        assert.equal(res.status, 200);
        const body = await readJson(res);
        const since1 = await readJson(await call(baseUrl, 'GET', '/_admin/api/logs?since=1', { cookie }));
        assert.equal(body.entries.length, since1.entries.length, 'since=1.5x 应等价 since=1');
        assert.deepEqual(body.entries.map(e => e.seq), since1.entries.map(e => e.seq));
    });

    // ---- capture/body 与 capture/detail 的 id 口径差 ----
    it('capture/body：id 非正整数 → 400「id 须为正整数」', async () => {
        for (const id of ['abc', '0', '-1', '1.5x']) {
            const res = await call(baseUrl, 'GET', `/_admin/api/capture/body?id=${encodeURIComponent(id)}`, { cookie: both() });
            assert.equal(res.status, 400, `id=${id} 应 400`);
            assert.deepEqual(await readJson(res), { error: 'id 须为正整数' });
        }
    });

    it('capture/body：side 枚举外 → 400 列出四个合法侧别', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/api/capture/body?id=1&side=nope', { cookie: both() });
        assert.equal(res.status, 400);
        assert.deepEqual(await readJson(res), { error: 'side 须为 request|upstreamRequest|response|clientResponse' });
    });

    it('capture/body：file 非法文件名 → 404「抓包文件名不合法」（无条件校验，早于内存查询）', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/api/capture/body?id=1&file=../etc/passwd', { cookie: both() });
        assert.equal(res.status, 404);
        assert.deepEqual(await readJson(res), { error: '抓包文件名不合法' });
    });

    it('capture/detail：id 非整数 / 缺省 → 404 "Not found"（与 body 的 400 口径不同）', async () => {
        for (const q of ['?id=abc', '?id=0', '?id=1.5x', '']) {
            const res = await call(baseUrl, 'GET', `/_admin/api/capture/detail${q}`, { cookie: both() });
            assert.equal(res.status, 404, `detail${q} 应 404`);
            assert.deepEqual(await readJson(res), { error: 'Not found' });
        }
    });

    // ---- PUT /_admin/api/endpoints ----
    it('PUT endpoints：非法 JSON → 400「Invalid JSON body」且端点文件字节不变', async () => {
        const before = fs.readFileSync(endpointsFile);
        const cfgBefore = await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }));

        const res = await call(baseUrl, 'PUT', '/_admin/api/endpoints', {
            cookie: both(), body: '{not json',
        });
        assert.equal(res.status, 400);
        assert.deepEqual(await readJson(res), { error: 'Invalid JSON body' });

        const after = fs.readFileSync(endpointsFile);
        assert.ok(before.equals(after), '解析失败绝不写盘：端点文件字节应完全不变');
        const cfgAfter = await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }));
        assert.equal(cfgAfter.rev, cfgBefore.rev, '解析失败不应推进 rev');
    });

    it('PUT endpoints：endpoints 字段缺席 → 400「endpoints 必须为端点对象数组」', async () => {
        // rev 校验在字段校验之前：必须带上当前 rev 才走得到 400 这一支
        const rev = (await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }))).rev;
        const res = await call(baseUrl, 'PUT', '/_admin/api/endpoints', {
            cookie: both(), body: { rev, backendPeaks: {} },
        });
        assert.equal(res.status, 400);
        assert.deepEqual(await readJson(res), { error: 'endpoints 必须为端点对象数组' });
    });

    it('PUT endpoints：backendPeaks 缺席 → 400「backendPeaks 必填（可为空对象）」', async () => {
        const rev = (await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }))).rev;
        const res = await call(baseUrl, 'PUT', '/_admin/api/endpoints', {
            cookie: both(), body: { rev, endpoints: [] },
        });
        assert.equal(res.status, 400);
        assert.deepEqual(await readJson(res), { error: 'backendPeaks 必填（可为空对象）' });
    });

    it('PUT endpoints：rev 不符 → 409（先于字段校验，携带当前 rev）', async () => {
        const rev = (await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }))).rev;
        const res = await call(baseUrl, 'PUT', '/_admin/api/endpoints', {
            cookie: both(), body: { rev: `${rev}-stale`, endpoints: [], backendPeaks: {} },
        });
        assert.equal(res.status, 409);
        const body = await readJson(res);
        assert.equal(body.rev, rev, '409 响应应携带当前 rev');
        assert.equal(typeof body.error, 'string');
    });
});

// ==========================================================================
// ⑦ config 出口契约（peak 段形状 / bindings / serverTz / holiday 段）
// ==========================================================================
describe('config 出口契约', () => {
    let inst = null;
    let baseUrl = '';
    let cookie = '';
    let sudoCookie = '';
    let tmp = '';
    let endpointsFile = '';

    before(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-adminapi-cfg-'));
        endpointsFile = path.join(tmp, 'endpoints.json');
        writePeakEndpointsFile(endpointsFile, 'mock');
        inst = await bootInstance(28799, {
            env: {
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
                ENDPOINTS_FILE: endpointsFile,
            },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
        cookie = await h.login(baseUrl, PASSWORD);
        sudoCookie = await h.sudo(baseUrl, SUDO_PASS);
    });

    after(async () => {
        await shutdownInstance(inst);
        inst = null;
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('后端 peak 段形状：{tz, spillMin, windows}（无 holiday 时不带该键）', async () => {
        const cfg = await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }));
        const bePeak = cfg.backends.mock.peak;
        assert.deepEqual(Object.keys(bePeak).sort(), ['spillMin', 'tz', 'windows'],
            '后端 peak 段应恰为 tz/spillMin/windows 三键');
        assert.equal(bePeak.tz, null, '未配 tz 时应为 null');
        assert.equal(bePeak.spillMin, 1, '未配 spillMin 时应物化缺省值 1');
        assert.deepEqual(bePeak.windows, [{ start: '08:00', end: '09:00' }],
            'windows 元素应为 {start,end} 原始 HH:MM 形态');
        assert.ok(!('windowsRaw' in bePeak), 'config 的 peak 段用 windows 键，不是 windowsRaw');
    });

    it('端点/映射 peak 段形状：tz/spillMin/holiday/windows 四键齐备', async () => {
        const cfg = await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }));
        const ep = cfg.endpoints.find(e => e.path === '/e1');
        assert.ok(ep, 'config 应含 /e1 端点');
        assert.deepEqual(ep.peak, {
            tz: 'Asia/Shanghai',
            spillMin: 5,
            holiday: 'cn',
            windows: [{ start: '09:00', end: '18:00', days: [1, 2, 3] }],
        }, '端点 peak 段应回原始窗口 + 生效 spillMin + holiday');
        assert.ok(!('windowsRaw' in ep.peak), 'config 的 peak 段用 windows 键，不是 windowsRaw');

        const mapPeak = ep.mappings[0].peak;
        assert.deepEqual(mapPeak, { tz: null, spillMin: 1, windows: [{ start: '10:00', end: '11:00' }] },
            '映射 peak 段形状同端点级');
    });

    it('peak.bindings：三层条目齐备，windowsRaw 键名与 peak 段不同', async () => {
        const cfg = await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }));
        const bindings = cfg.peak.bindings;
        const keys = bindings.map(b => b.key).sort();
        assert.deepEqual(keys, ['b:mock', 'e:/e1', 'm:/e1::gpt-.*'], '三层绑定键应齐备（backend/endpoint/mapping）');

        const be = bindings.find(b => b.key === 'b:mock');
        assert.equal(be.level, 'backend');
        assert.equal(be.label, 'mock');
        assert.equal(be.source, 'file', 'ENDPOINTS_FILE 形态下后端 peak 来源是文件');
        assert.equal(be.effective, true);
        assert.equal(be.tz, cfg.serverTz, 'tz:null 的绑定应解析为服务器 IANA 名');
        assert.equal(be.tzRaw, null, 'tzRaw 保留原值 null');
        assert.deepEqual(be.windowsRaw, [{ start: '08:00', end: '09:00' }], 'bindings 用 windowsRaw 键');
        assert.equal(be.spillMin, 1);
        assert.equal(be.exemptUntil, 0, '未赦免时 exemptUntil 为 0');

        const ep = bindings.find(b => b.key === 'e:/e1');
        assert.equal(ep.level, 'endpoint');
        assert.equal(ep.label, '/e1');
        assert.equal(ep.source, 'file');
        assert.equal(ep.effective, true);
        assert.equal(ep.tz, 'Asia/Shanghai');
        assert.equal(ep.tzRaw, 'Asia/Shanghai');
        assert.equal(ep.holiday, 'cn', 'holiday:cn 的绑定应带 holiday 字段');
        assert.deepEqual(ep.windowsRaw, [{ start: '09:00', end: '18:00', days: [1, 2, 3] }]);
        assert.equal(ep.spillMin, 5);

        const mp = bindings.find(b => b.key === 'm:/e1::gpt-.*');
        assert.equal(mp.level, 'mapping');
        assert.equal(mp.label, '/e1 :: gpt-.*');
        assert.deepEqual(mp.windowsRaw, [{ start: '10:00', end: '11:00' }]);
    });

    it('peak.bindings：赦免生效后 exemptUntil 为未来毫秒（只落在对应键上）', async () => {
        const until = Date.now() + 120000;
        const res = await call(baseUrl, 'POST', '/_admin/api/peak/exempt', {
            cookie: `${cookie}; ${sudoCookie}`,
            body: { level: 'backend', key: 'b:mock', mode: 'until', until },
        });
        assert.equal(res.status, 200);
        assert.equal((await readJson(res)).exemptUntil, until, '豁免回包应回提交的 until');

        const cfg = await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }));
        const be = cfg.peak.bindings.find(b => b.key === 'b:mock');
        assert.equal(be.exemptUntil, until, '被赦免绑定的 exemptUntil 应等于提交值');
        const others = cfg.peak.bindings.filter(b => b.key !== 'b:mock');
        for (const b of others) {
            assert.equal(b.exemptUntil, 0, `未赦免的绑定 ${b.key} 的 exemptUntil 应为 0`);
        }
    });

    it('config：serverTz 为非空 IANA 时区串', async () => {
        const cfg = await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }));
        assert.equal(typeof cfg.serverTz, 'string', 'serverTz 应为字符串');
        assert.ok(cfg.serverTz.length > 0, 'serverTz 不应为空串');
        // IANA 名应能被 Intl 解析（管理页 tz 下拉用它做「服务器本地时区」选项）
        assert.doesNotThrow(() => new Intl.DateTimeFormat('en', { timeZone: cfg.serverTz }),
            `serverTz 应为合法 IANA 时区名，实得 ${cfg.serverTz}`);
    });

    it('config：holiday 段七字段齐备（管理页据此判休息日与数据源告警）', async () => {
        const cfg = await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }));
        assert.equal(typeof cfg.holiday, 'object', 'config 应带 holiday 段');
        for (const k of ['provider', 'ready', 'years', 'offDays', 'pending', 'sources', 'lastError']) {
            assert.ok(k in cfg.holiday, `holiday 段缺字段 ${k}`);
        }
        assert.equal(cfg.holiday.provider, 'cn', 'holiday 数据源标识应为 cn');
        assert.equal(typeof cfg.holiday.ready, 'boolean');
        assert.ok(Array.isArray(cfg.holiday.offDays), 'offDays 应为数组');
        assert.ok(Array.isArray(cfg.holiday.sources), 'sources 应为数组');
    });
});

// ==========================================================================
// ⑧ 响应头契约与页面别名
// ==========================================================================
describe('响应头契约与页面别名', () => {
    let inst = null;
    let baseUrl = '';

    before(async () => {
        inst = await bootInstance(28899, {
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
    });

    after(async () => { await shutdownInstance(inst); inst = null; });

    it('管理页全部别名（含尾斜杠 /_admin/）返回 200 且头契约一致', async () => {
        for (const p of ['/_admin', '/_admin/', '/_admin/log', '/_admin/capture', '/_admin/archive', '/_admin/capture/body']) {
            const res = await call(baseUrl, 'GET', p);
            assert.equal(res.status, 200, `${p} 应 200`);
            assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8', `${p} 的 Content-Type`);
            assert.equal(res.headers.get('cache-control'), 'no-store', `${p} 应带 no-store`);
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${p} 应带 nosniff`);
            assert.equal(res.headers.get('x-frame-options'), 'DENY', `${p} 应带 X-Frame-Options: DENY`);
            assert.equal(res.headers.get('referrer-policy'), 'no-referrer', `${p} 应带 Referrer-Policy`);
            assert.match(res.headers.get('content-security-policy') || '', /default-src 'none'/,
                `${p} 应带 CSP default-src 'none'`);
            assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/,
                `${p} 的 CSP 应禁 frame-ancestors`);
            const body = await res.text();
            assert.ok(body.includes('Playground'), `${p} 应返回管理页 HTML`);
        }
    });

    it('HEAD /_admin/ 返回 200 且响应体为空', async () => {
        const res = await call(baseUrl, 'HEAD', '/_admin/');
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal((await res.text()).length, 0, 'HEAD 响应体应为空');
    });

    it('viewer 模块：白名单内 200 + no-store + nosniff（不经会话门）', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/viewer/json-scan.js');
        assert.equal(res.status, 200, '白名单内 viewer 模块无需会话即可取');
        assert.equal(res.headers.get('content-type'), 'application/javascript; charset=utf-8');
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    });

    it('管理 JSON 响应（200/404/403）统一 no-store + nosniff', async () => {
        const cookie = await h.login(baseUrl, PASSWORD);
        const cases = [
            await call(baseUrl, 'GET', '/_admin/api/config', { cookie }),          // 200
            await call(baseUrl, 'GET', '/_admin/api/nope', { cookie }),           // 404
            await call(baseUrl, 'POST', '/_admin/api/capture', { cookie, body: {} }), // 403
        ];
        for (const res of cases) {
            assert.equal(res.headers.get('content-type'), 'application/json');
            assert.equal(res.headers.get('cache-control'), 'no-store');
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        }
    });
});

// ==========================================================================
// ⑨ 开放模式（未配 ADMIN_PASSWORD）：读放开、写仍要 sudo
// ==========================================================================
describe('开放模式（未配 ADMIN_PASSWORD）', () => {
    let inst = null;
    let baseUrl = '';

    before(async () => {
        inst = await bootInstance(28999, {
            // 显式置空：开放模式的判定是「无 ADMIN_PASSWORD」，空串与未设等价
            env: { ADMIN_PASSWORD: '', SUDO_PASSWORD: SUDO_PASS },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
    });

    after(async () => { await shutdownInstance(inst); inst = null; });

    it('POST /_admin/api/login 无口令 → 200 {ok:true,openMode:true}', async () => {
        const res = await call(baseUrl, 'POST', '/_admin/api/login', { body: { password: 'whatever' } });
        assert.equal(res.status, 200);
        assert.deepEqual(await readJson(res), { ok: true, openMode: true });
    });

    it('GET /_admin/api/config 不带任何 cookie → 200（checkAdminAuth 直接放行）', async () => {
        const res = await call(baseUrl, 'GET', '/_admin/api/config');
        assert.equal(res.status, 200, '开放模式下管理 API 不带 cookie 也可达');
        const cfg = await readJson(res);
        assert.equal(typeof cfg.rev, 'string', 'config 应带 rev');
        assert.ok(Array.isArray(cfg.endpoints));
    });

    it('开放模式下写接口仍被 sudo 门禁挡住（PUT endpoints → 403）', async () => {
        const res = await call(baseUrl, 'PUT', '/_admin/api/endpoints', { body: { rev: 'x', endpoints: [], backendPeaks: {} } });
        assert.equal(res.status, 403, '开放模式不豁免写接口的 sudo 门');
        assert.deepEqual(await readJson(res), { error: '需要 sudo 提权，请先完成提权再保存' });
    });
});

// ==========================================================================
// ⑩ reload 路由的 sudo 门禁细节（该路由不共用 requireSudo，自带一段门禁）
// ==========================================================================
describe('reload 路由的 sudo 门禁', () => {
    let inst = null;
    let baseUrl = '';
    let cookie = '';
    let sudoCookie = '';
    let tmp = '';
    let endpointsFile = '';

    before(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-adminapi-reload-'));
        endpointsFile = path.join(tmp, 'endpoints.json');
        fs.writeFileSync(endpointsFile, JSON.stringify({
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
            backendPeaks: {},
        }, null, 2));
        inst = await bootInstance(29199, {
            env: {
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
                ENDPOINTS_FILE: endpointsFile,
            },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
        cookie = await h.login(baseUrl, PASSWORD);
        sudoCookie = await h.sudo(baseUrl, SUDO_PASS);
    });

    after(async () => {
        await shutdownInstance(inst);
        inst = null;
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('sudo cookie 值非法 → 403「sudo 会话已过期或无效，请重新提权」（不得放行到重载）', async () => {
        const res = await call(baseUrl, 'POST', '/_admin/api/endpoints/reload', {
            cookie: `${cookie}; admin_sudo=garbage-token`,
            body: {},
        });
        assert.equal(res.status, 403);
        assert.deepEqual(await readJson(res), { error: 'sudo 会话已过期或无效，请重新提权' });
    });

    it('提权后 reload → 200 {ok:true,rev}', async () => {
        const res = await call(baseUrl, 'POST', '/_admin/api/endpoints/reload', {
            cookie: `${cookie}; ${sudoCookie}`,
            body: {},
        });
        assert.equal(res.status, 200);
        const body = await readJson(res);
        assert.equal(body.ok, true);
        assert.equal(typeof body.rev, 'string', 'reload 应回当前 rev');
    });

    it('reload 后配置仍生效（端点数量不变）', async () => {
        const cfg = await readJson(await call(baseUrl, 'GET', '/_admin/api/config', { cookie }));
        assert.ok(cfg.endpoints.some(e => e.path === '/e1'), 'reload 后 /e1 端点应仍在');
    });
});

// ==========================================================================
// ⑪ 会话 Cookie 属性（Max-Age / Secure / 作用域）
// ==========================================================================
describe('会话 Cookie 属性', () => {
    let inst = null;
    let baseUrl = '';

    before(async () => {
        inst = await bootInstance(29299, {
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ADMIN_COOKIE_SECURE: 'true' },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
    });

    after(async () => { await shutdownInstance(inst); inst = null; });

    it('ADMIN_COOKIE_SECURE=true → 会话 cookie 带 Max-Age=604800 与 Secure', async () => {
        const res = await call(baseUrl, 'POST', '/_admin/api/login', { body: { password: PASSWORD } });
        assert.equal(res.status, 200);
        const sc = res.headers.get('set-cookie');
        assert.ok(sc, 'login 响应应带 Set-Cookie');
        assert.match(sc, /^admin_session=/, 'cookie 名应为 admin_session');
        assert.match(sc, /HttpOnly/, '会话 cookie 应带 HttpOnly');
        assert.match(sc, /Path=\/_admin/, '会话 cookie 作用域应限管理路径');
        assert.match(sc, /SameSite=Lax/, '会话 cookie 应带 SameSite=Lax');
        assert.match(sc, /Max-Age=604800/, '会话 cookie 应带 7 天（604800 秒）Max-Age');
        assert.match(sc, /Secure/, 'ADMIN_COOKIE_SECURE=true 时应带 Secure');
    });
});

describe('会话 Cookie 属性（未配 ADMIN_COOKIE_SECURE）', () => {
    let inst = null;
    let baseUrl = '';

    before(async () => {
        inst = await bootInstance(29399, {
            // 显式置空：ADMIN_COOKIE_SECURE 只认字面量 'true'，空串等价未配
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ADMIN_COOKIE_SECURE: '' },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
    });

    after(async () => { await shutdownInstance(inst); inst = null; });

    it('未配 ADMIN_COOKIE_SECURE → 会话 cookie 带 Max-Age=604800 但不带 Secure', async () => {
        const res = await call(baseUrl, 'POST', '/_admin/api/login', { body: { password: PASSWORD } });
        assert.equal(res.status, 200);
        const sc = res.headers.get('set-cookie');
        assert.ok(sc, 'login 响应应带 Set-Cookie');
        assert.match(sc, /Max-Age=604800/, '会话 cookie 应带 7 天 Max-Age');
        assert.doesNotMatch(sc, /Secure/, '未配 ADMIN_COOKIE_SECURE 时不应带 Secure');
    });
});

// ==========================================================================
// ⑫ 抓包正文接口的权威协议信号头
// ==========================================================================
describe('capture/body 的协议信号头', () => {
    let inst = null;
    let baseUrl = '';
    let cookie = '';
    let sudoCookie = '';
    let tmp = '';
    let captureDir = '';

    before(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-adminapi-cap-'));
        captureDir = path.join(tmp, 'capture');
        fs.mkdirSync(captureDir, { recursive: true, mode: 0o700 });
        inst = await bootInstance(29099, {
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, CAPTURE_DIR: captureDir },
            endpoints: [{ path: '/e1', default_backend: 'mock', protocol: 'openai' }],
        });
        baseUrl = inst.svc.baseUrl;
        cookie = await h.login(baseUrl, PASSWORD);
        sudoCookie = await h.sudo(baseUrl, SUDO_PASS);
    });

    after(async () => {
        await shutdownInstance(inst);
        inst = null;
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('X-Capture-Endpoint-Protocol / X-Capture-Backend-Protocol 分别等于端点与后端协议', async () => {
        const both = `${cookie}; ${sudoCookie}`;
        const on = await call(baseUrl, 'POST', '/_admin/api/capture', { cookie: both, body: { durationMin: 1 } });
        assert.equal(on.status, 200, '开抓包窗口应 200');

        // 先轮一次 stream 撑开内存缓冲惰性窗口（capture.pushMem 只在窗口内留记录）
        await readJson(await call(baseUrl, 'GET', '/_admin/api/capture/stream', { cookie }));

        const proxied = await call(baseUrl, 'POST', '/e1/v1/chat/completions', {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-4', messages: [] }),
        });
        assert.equal(proxied.status, 200, '代理转发应成功');
        await proxied.text();

        // 等记录落进内存缓冲
        let entry = null;
        for (let i = 0; i < 50 && !entry; i++) {
            const stream = await readJson(await call(baseUrl, 'GET', '/_admin/api/capture/stream', { cookie }));
            entry = stream.entries.find(e => e.path === '/e1/v1/chat/completions');
            if (!entry) await new Promise(r => setTimeout(r, 100));
        }
        assert.ok(entry, '抓包内存缓冲应有该次代理请求的记录');
        assert.equal(entry.endpoint, '/e1');
        assert.equal(entry.backend, 'mock');

        const res = await call(baseUrl, 'GET', `/_admin/api/capture/body?id=${entry.id}&side=request`, { cookie: both });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-capture-endpoint-protocol'), 'passthrough',
            '端点协议信号头应为该端点的协议（openai 入站别名归一为 passthrough）');
        assert.equal(res.headers.get('x-capture-backend-protocol'), 'openai',
            '后端协议信号头应为该后端的协议');
        assert.equal(res.headers.get('x-capture-side'), 'request');
        assert.equal(res.headers.get('x-capture-bytes'), String((await res.text()).length),
            'X-Capture-Bytes 应等于正文字节数');

        // 停窗，避免窗口泄漏给后续用例
        const off = await call(baseUrl, 'POST', '/_admin/api/capture', { cookie: both, body: { enabled: false } });
        assert.equal(off.status, 200);
    });
});
