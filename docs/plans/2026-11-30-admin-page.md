# 只读管理页面 + Playground 实施计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在 impersonator 代理服务内嵌 `/_admin` 只读管理页面：脱敏展示后端/端点配置，Playground 预览模型映射，可选口令（JWT 会话）保护。

**Architecture:** 纯函数（脱敏、JWT、resolve）抽到新模块 `admin.js` 并单测；`impersonator.js` 请求入口最前端拦截 `/_admin` 前缀走管理分支；页面为独立 `admin.html`（原生 HTML/JS/CSS，零依赖）。设计依据：`docs/plans/2026-11-30-admin-page-design.md`。

**Tech Stack:** Node/Bun CommonJS、内置 `crypto`（HS256 JWT）、`node:test` + `assert/strict`。

**约定:**
- 测试命令：`node --test tests/unit/test-admin.js`（单测）、`node --test tests/integration/test-admin-integration.js`（集成，需本机有 bun）
- 每个 Task 结束单独 commit（Angular 规范）
- 代理主逻辑（[A]~[F] 段）一律不动，管理分支必须在其之前 return

> **路径订正（2026-12-06 目录重整）**：本文 `Files:` 段的路径已按 2026-12-06 目录重整核对并订正为当前真实路径（`src/` `tests/` `public/` `deploy/`）；重整前的原始路径见 git 历史。

---

### Task 1: admin.js — token 脱敏函数（TDD）

**Files:**
- Create: `src/admin.js`
- Create: `tests/unit/test-admin.js`

**Step 1: 写失败测试**

```js
// test-admin.js
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('./admin');

describe('maskTokenForDisplay', () => {
    it('空值返回 null（页面标注"未配置"）', () => {
        assert.equal(admin.maskTokenForDisplay(undefined), null);
        assert.equal(admin.maskTokenForDisplay(''), null);
    });

    it('普通长 token 前4 + ... + 后4', () => {
        assert.equal(admin.maskTokenForDisplay('sk-abcdefgh12345678'), 'sk-a...5678');
    });

    it('短 token（≤8）前2 + ...', () => {
        assert.equal(admin.maskTokenForDisplay('abcdef12'), 'ab...');
    });

    it('剥离 Bearer 前缀后再掩码', () => {
        assert.equal(admin.maskTokenForDisplay('Bearer sk-abcdefgh12345678'), 'sk-a...5678');
    });

    it('JWT 三段式保留 header 段与尾段末4位，payload 整段掩码', () => {
        const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJmb28iOiJiYXIifQ.qQQzy8vBxT123456';
        assert.equal(admin.maskTokenForDisplay(jwt), 'eyJhbGciOiJIUzI1NiJ9.***.3456');
    });

    it('合法完整值绝不出现在掩码中', () => {
        const t = 'sk-verysecretvalue123456';
        const masked = admin.maskTokenForDisplay(t);
        assert.ok(!masked.includes('verysecret'));
    });
});
```

**Step 2: 跑测试确认失败**

Run: `node --test tests/unit/test-admin.js`
Expected: FAIL（Cannot find module './admin'）

**Step 3: 最小实现**

```js
// admin.js
// 管理页面纯函数模块：token 脱敏、JWT 会话、配置脱敏、playground 解析

/**
 * token 掩码展示：完整值不出服务端。
 * - JWT 三段式（两个点）：header 段保留 + payload 整段掩码 + 尾段末4位
 * - 普通值：>8 位前4+...+后4；≤8 位前2+...
 * - 空值返回 null（页面标注"未配置"）
 */
function maskTokenForDisplay(t) {
    if (!t) return null;
    const s = String(t).replace(/^(?:Bearer\s+)?/i, '');
    if (!s) return null;
    const parts = s.split('.');
    if (parts.length === 3 && parts.every(p => p.length > 0)) {
        return `${parts[0]}.***.${parts[2].slice(-4)}`;
    }
    if (s.length <= 8) return s.slice(0, 2) + '...';
    return s.slice(0, 4) + '...' + s.slice(-4);
}

module.exports = { maskTokenForDisplay };
```

**Step 4: 跑测试确认通过**

Run: `node --test tests/unit/test-admin.js`
Expected: 全部 PASS

**Step 5: Commit**

```bash
git add admin.js test-admin.js
git commit -m "feat(admin): 新增 token 掩码展示函数（JWT 分段感知）"
```

---

### Task 2: admin.js — JWT 会话签发/校验（TDD）

**Files:**
- Modify: `src/admin.js`
- Modify: `tests/unit/test-admin.js`

**Step 1: 写失败测试**

```js
// 追加到 test-admin.js
describe('JWT session', () => {
    const PASSWORD = 'test-pass-123';

    it('签发后可校验通过，且为三段式 JWT', () => {
        const token = admin.issueSession(PASSWORD);
        assert.equal(token.split('.').length, 3);
        assert.equal(admin.verifySession(token, PASSWORD), true);
    });

    it('错误口令签发的 token 校验失败', () => {
        const token = admin.issueSession(PASSWORD);
        assert.equal(admin.verifySession(token, 'wrong'), false);
    });

    it('篡改 payload 校验失败', () => {
        const token = admin.issueSession(PASSWORD);
        const [h, p, s] = token.split('.');
        const forged = Buffer.from(JSON.stringify({ iat: 1, exp: 9999999999 })).toString('base64url');
        assert.equal(admin.verifySession(`${h}.${forged}.${s}`, PASSWORD), false);
    });

    it('过期 token 校验失败', () => {
        const token = admin.issueSession(PASSWORD, -10); // exp 在过去
        assert.equal(admin.verifySession(token, PASSWORD), false);
    });

    it('缺失/畸形 token 校验失败', () => {
        assert.equal(admin.verifySession(undefined, PASSWORD), false);
        assert.equal(admin.verifySession('abc', PASSWORD), false);
        assert.equal(admin.verifySession('a.b.c', PASSWORD), false);
    });
});
```

**Step 2: 跑测试确认失败**

Run: `node --test tests/unit/test-admin.js`
Expected: 新增用例 FAIL（issueSession is not a function）

**Step 3: 实现（追加到 admin.js）**

```js
const crypto = require('crypto');

const sessionKey = (password) =>
    crypto.createHash('sha256').update(`impersonator-admin:${password}`).digest(); // 派生密钥，避免口令明文作 key

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

const sign = (key, data) =>
    crypto.createHmac('sha256', key).update(data).digest('base64url');

/**
 * 签发 HS256 会话 JWT（payload: iat/exp），ttlSec 默认 7 天
 */
function issueSession(password, ttlSec = 7 * 24 * 3600) {
    const key = sessionKey(password);
    const header = b64url({ alg: 'HS256', typ: 'JWT' });
    const now = Math.floor(Date.now() / 1000);
    const payload = b64url({ iat: now, exp: now + ttlSec });
    return `${header}.${payload}.${sign(key, `${header}.${payload}`)}`;
}

/**
 * 校验会话 JWT：验签（timingSafeEqual）+ 验 exp
 */
function verifySession(token, password) {
    if (typeof token !== 'string') return false;
    const [h, p, s] = token.split('.');
    if (!h || !p || !s) return false;
    const expected = sign(sessionKey(password), `${h}.${p}`);
    const a = Buffer.from(s), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    try {
        const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
        return typeof payload.exp === 'number' && payload.exp > Math.floor(Date.now() / 1000);
    } catch {
        return false;
    }
}
```

导出行改为：`module.exports = { maskTokenForDisplay, issueSession, verifySession };`

**Step 4: 跑测试确认通过**

Run: `node --test tests/unit/test-admin.js`
Expected: 全部 PASS

**Step 5: Commit**

```bash
git add admin.js test-admin.js
git commit -m "feat(admin): 新增 HS256 会话 JWT 签发与校验"
```

---

### Task 3: admin.js — 配置脱敏 + playground 解析（TDD）

**Files:**
- Modify: `src/admin.js`
- Modify: `tests/unit/test-admin.js`
- Modify: `src/impersonator.js`（仅将本地 `resolveMapping` 换为 require admin.js 导出，消灭重复实现）

**Step 1: 写失败测试**

```js
// 追加到 test-admin.js
describe('buildSanitizedConfig', () => {
    const BACKENDS = {
        'fixed-key': { target: 'https://api.example.com/v1', apiKey: 'sk-backend-secret-9999', protocol: 'openai', maxRetryAfter: 1, _hostname: 'api.example.com' },
        'pass': { target: 'https://openrouter.ai/api/v1', protocol: 'openai' },
    };
    const ENDPOINTS = [{
        path: '/glm', default_backend: 'pass', protocol: 'anthropic',
        stripPathPrefix: true, responseModel: 'requested',
        inboundBearer: 'inbound-bearer-secret-12345', inboundApiKey: 'k',
        mappings: [{ pattern: 'opus', target_backend: 'fixed-key', target_model: 'glm-5.3-flash', regex: /opus/ }],
    }];

    it('三类 token 全部掩码，完整值不出现', () => {
        const out = JSON.stringify(admin.buildSanitizedConfig(BACKENDS, ENDPOINTS));
        assert.ok(!out.includes('sk-backend-secret-9999'));
        assert.ok(!out.includes('inbound-bearer-secret-12345'));
        assert.ok(!out.includes('"k"'));
    });

    it('后端字段白名单输出，内部字段（_hostname 等）不外泄', () => {
        const b = admin.buildSanitizedConfig(BACKENDS, ENDPOINTS).backends['fixed-key'];
        assert.deepEqual(Object.keys(b).sort(), ['apiKey', 'maxRetryAfter', 'protocol', 'target']);
        assert.equal(b.apiKey, 'sk-b...9999');
        assert.equal(b.maxRetryAfter, 1);
        assert.equal(admin.buildSanitizedConfig(BACKENDS, ENDPOINTS).backends['pass'].apiKey, null); // 透传模式
    });

    it('端点字段与 mappings 明文展示（pattern 非敏感）', () => {
        const ep = admin.buildSanitizedConfig(BACKENDS, ENDPOINTS).endpoints[0];
        assert.equal(ep.path, '/glm');
        assert.equal(ep.inboundBearer, 'inb...2345');
        assert.equal(ep.inboundApiKey, 'k...'); // 短值
        assert.deepEqual(ep.mappings, [{ pattern: 'opus', target_backend: 'fixed-key', target_model: 'glm-5.3-flash' }]);
    });
});

describe('resolvePlayground', () => {
    const BACKENDS = {
        'glm-b': { target: 'https://newapi.example.com', protocol: 'openai' },
        'ds-b': { target: 'https://ds.example.com/v1', protocol: 'anthropic' },
    };
    const ENDPOINTS = [
        { path: '/glm', default_backend: 'glm-b', protocol: 'anthropic',
          mappings: [{ pattern: 'opus|sonnet', target_backend: 'glm-b', target_model: 'glm-5.3-flash', regex: /opus|sonnet/ }] },
        { path: '/ds', default_backend: 'ds-b', protocol: 'anthropic',
          mappings: [{ pattern: 'opus', target_backend: 'ds-b', regex: /opus/ }] }, // 无 target_model
    ];
    // 注：真实服务中 m.regex 由主文件预编译；单测直接手工构造。resolvePlayground 不依赖 regex 之外的字段。

    it('端点不存在返回错误码', () => {
        assert.equal(admin.resolvePlayground(BACKENDS, ENDPOINTS, '/nope', 'opus').error, 'ENDPOINT_NOT_FOUND');
    });

    it('命中映射：返回 pattern、目标后端、映射后模型名', () => {
        const r = admin.resolvePlayground(BACKENDS, ENDPOINTS, '/glm', 'claude-opus-4');
        assert.equal(r.matched, true);
        assert.equal(r.pattern, 'opus|sonnet');
        assert.equal(r.targetBackendId, 'glm-b');
        assert.equal(r.finalModel, 'glm-5.3-flash');
        assert.equal(r.protocolConversion, true); // anthropic 入口 + openai 后端
        assert.equal(r.backendTarget, 'https://newapi.example.com');
    });

    it('未命中映射：走 default_backend，模型名原样', () => {
        const r = admin.resolvePlayground(BACKENDS, ENDPOINTS, '/glm', 'glm-5.3-flash');
        assert.equal(r.matched, false);
        assert.equal(r.targetBackendId, 'glm-b');
        assert.equal(r.finalModel, 'glm-5.3-flash');
    });

    it('命中但无 target_model：模型名保留原名', () => {
        const r = admin.resolvePlayground(BACKENDS, ENDPOINTS, '/ds', 'claude-opus-4');
        assert.equal(r.matched, true);
        assert.equal(r.finalModel, 'claude-opus-4');
        assert.equal(r.protocolConversion, false); // anthropic 入口 + anthropic 后端
    });

    it('模型名为空时按空处理（与代理行为一致：不命中映射）', () => {
        const r = admin.resolvePlayground(BACKENDS, ENDPOINTS, '/glm', '');
        assert.equal(r.matched, false);
    });
});
```

**Step 2: 跑测试确认失败**

Run: `node --test tests/unit/test-admin.js`
Expected: 新增用例 FAIL

**Step 3: 实现（追加到 admin.js）**

```js
/**
 * 模型映射解析：按 mappings 顺序首个命中（与 impersonator.js 代理行为一致）。
 * 依赖 endpoint.mappings[].regex（由主文件预编译）。
 */
function resolveMapping(endpoint, modelName) {
    if (!endpoint.mappings || !modelName) return null;
    for (const m of endpoint.mappings) {
        if (m.regex.test(modelName)) return m;
    }
    return null;
}

/**
 * 生成脱敏后的配置视图（白名单字段，内部字段如 _hostname/regex 不外泄）
 */
function buildSanitizedConfig(BACKENDS, ENDPOINTS) {
    return {
        backends: Object.fromEntries(Object.entries(BACKENDS).map(([id, b]) => [id, {
            target: b.target,
            protocol: b.protocol || 'openai',
            maxRetryAfter: b.maxRetryAfter ?? null,
            apiKey: maskTokenForDisplay(b.apiKey), // null = 透传模式
        }])),
        endpoints: ENDPOINTS.map(ep => ({
            path: ep.path,
            protocol: ep.protocol || 'openai',
            stripPathPrefix: !!ep.stripPathPrefix,
            responseModel: ep.responseModel || 'upstream',
            default_backend: ep.default_backend || null,
            inboundBearer: maskTokenForDisplay(ep.inboundBearer),
            inboundApiKey: maskTokenForDisplay(ep.inboundApiKey),
            mappings: (ep.mappings || []).map(m => ({
                pattern: m.pattern,
                target_backend: m.target_backend || null,
                target_model: m.target_model || null,
            })),
        })),
    };
}

/**
 * playground 映射解析结果（只读预览，不发真实请求）
 */
function resolvePlayground(BACKENDS, ENDPOINTS, endpointPath, model) {
    const ep = ENDPOINTS.find(e => e.path === endpointPath);
    if (!ep) return { error: 'ENDPOINT_NOT_FOUND' };
    const mapping = resolveMapping(ep, model);
    const targetBackendId = mapping ? mapping.target_backend : ep.default_backend;
    const backend = BACKENDS[targetBackendId];
    const backendProtocol = backend ? (backend.protocol || 'openai') : null;
    return {
        endpoint: { path: ep.path, protocol: ep.protocol || 'openai' },
        model: model || '',
        matched: !!mapping,
        pattern: mapping ? mapping.pattern : null,
        viaDefault: !mapping,
        targetBackendId: targetBackendId || null,
        backendExists: !!backend,
        backendTarget: backend ? backend.target : null,
        finalModel: (mapping && mapping.target_model) ? mapping.target_model : (model || ''),
        protocolConversion: !!(ep.protocol === 'anthropic' && backendProtocol === 'openai'),
    };
}
```

导出改为：`module.exports = { maskTokenForDisplay, issueSession, verifySession, resolveMapping, buildSanitizedConfig, resolvePlayground };`

**Step 3.5: impersonator.js 去重**

删除 `impersonator.js:92-98` 的本地 `resolveMapping`，文件头改 `const converter = require('./converter');` 后加一行：

```js
const admin = require('./admin');
```

**Step 4: 跑全部测试确认通过**

Run: `node --test tests/unit/test-admin.js && node --test tests/unit/test-converter.js`
Expected: 全部 PASS（converter 测试回归不受影响）

**Step 5: Commit**

```bash
git add admin.js test-admin.js impersonator.js
git commit -m "feat(admin): 配置脱敏视图与 playground 映射解析，resolveMapping 收敛到 admin 模块"
```

---

### Task 4: impersonator.js — /_admin 路由集成

**Files:**
- Modify: `src/impersonator.js`
- Create: 无（复用 admin.js）

**实现要点（无单测，集成测试在 Task 6）：**

1. 配置区新增：`const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';`、`const ADMIN_COOKIE = 'admin_session';`、admin.html 内容启动时读取：`const ADMIN_HTML = require('fs').readFileSync(require('path').join(__dirname, 'admin.html'), 'utf8');`
2. `server.createServer` 回调**最开头**（`logPrefix` 之后、[A] 段之前）插入：

```js
// [0] 管理页面分支：/​_admin 前缀走只读配置页，不进入代理流程
if (pathname === '/_admin' || pathname.startsWith('/_admin/')) {
    handleAdminRequest(req, res, pathname, url);
    return;
}
```

3. 新增 `handleAdminRequest`（放在 readBody 与 resolveMapping 之间区域）：

```js
function parseCookies(req) {
    const out = {};
    (req.headers.cookie || '').split(';').forEach(p => {
        const i = p.indexOf('=');
        if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
    });
    return out;
}

function checkAdminAuth(req) {
    if (!ADMIN_PASSWORD) return true; // 未配置口令：内网开放模式
    return admin.verifySession(parseCookies(req)[ADMIN_COOKIE], ADMIN_PASSWORD);
}

function json(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
}

async function handleAdminRequest(req, res, pathname, url) {
    try {
        // 页面本体：总是返回，401 由页面 JS 处理
        if (req.method === 'GET' && (pathname === '/_admin' || pathname === '/_admin/')) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(ADMIN_HTML);
            return;
        }

        if (pathname === '/_admin/api/login' && req.method === 'POST') {
            if (!ADMIN_PASSWORD) return json(res, 200, { ok: true, openMode: true });
            const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
            const ok = typeof body.password === 'string' && admin.verifySession(admin.issueSession(body.password, 1), ADMIN_PASSWORD);
            // issueSession(password, 1) 1秒后过期 → 仅作口令比对技巧；正确方式：constant-time 比较哈希
            if (!ok) return json(res, 401, { error: 'Wrong password' });
            const token = admin.issueSession(ADMIN_PASSWORD, 7 * 24 * 3600);
            res.writeHead(200, {
                'Content-Type': 'application/json',
                'Set-Cookie': `${ADMIN_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 3600}`
            });
            res.end(JSON.stringify({ ok: true }));
            return;
        }

        if (!checkAdminAuth(req)) return json(res, 401, { error: 'Unauthorized' });

        if (pathname === '/_admin/api/config' && req.method === 'GET') {
            return json(res, 200, admin.buildSanitizedConfig(BACKENDS, ENDPOINTS));
        }
        if (pathname === '/_admin/api/resolve' && req.method === 'POST') {
            const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
            if (typeof body.endpointPath !== 'string' || typeof body.model !== 'string') {
                return json(res, 400, { error: 'endpointPath 与 model 为必填字符串' });
            }
            return json(res, 200, admin.resolvePlayground(BACKENDS, ENDPOINTS, body.endpointPath, body.model));
        }
        return json(res, 404, { error: 'Not found' });
    } catch (e) {
        console.error(`[${new Date().toISOString()}] 管理接口异常: ${e.message}`);
        if (!res.headersSent) json(res, 500, { error: 'Internal error' });
    }
}
```

> 注意：上面 login 中"issueSession 1 秒过期做比对"是错误技巧，实现时改为直接哈希比较：
> ```js
> const a = crypto.createHash('sha256').update(body.password || '').digest();
> const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
> const ok = crypto.timingSafeEqual(a, b);
> ```
> （`crypto` 已在 admin.js require，impersonator.js 需自行 `require('crypto')`——若主文件尚无，则加。）

4. 端点匹配逻辑 `[B]` 不动：`/_admin` 分支已在最前 return，`pathname.startsWith(ep.path)` 不会碰到它（端点 path 以 `/` 开头但通常不带 `/_admin`；若用户真配了 `/_admin` 前缀端点，属配置错误，文档注明）。

**Step: 手动冒烟**

```bash
ADMIN_PASSWORD= LISTEN_PORT=18082 LISTEN_HOST=127.0.0.1 \
  BACKENDS='{}' ENDPOINTS='[]' bun impersonator.js &
sleep 0.5
curl -s http://127.0.0.1:18082/_admin | head -3   # 应返回 HTML
curl -s http://127.0.0.1:18082/_admin/api/config  # {"backends":{},"endpoints":[]}
kill %1
```

**Step: Commit**

```bash
git add impersonator.js
git commit -m "feat(admin): 主服务内嵌 /_admin 只读管理路由与 JWT 会话鉴权"
```

---

### Task 5: admin.html 管理页面

**Files:**
- Create: `public/admin.html`

**页面契约（实现约束）：**

- 单文件、原生 JS、无外部资源；`prefers-color-scheme` 深浅色适配
- 加载即 `GET /_admin/api/config`：401 → 显示口令表单（POST login 成功后重新拉取）；成功 → 渲染
- 区块 1「后端」表格列：ID、Target、协议、apiKey（掩码；null 显示"透传模式"徽标）、maxRetryAfter（null 显示 `-`）
- 区块 2「端点」卡片：path（大字标题）、protocol / responseModel / stripPathPrefix / default_backend 徽标行、inboundBearer / inboundApiKey 掩码（null 显示"未配置"）、mappings 表格（pattern → target_backend → target_model，空 mappings 显示"无映射规则"）
- 区块 3「Playground」：端点下拉（option 文本 `path（protocol）`）、模型名输入框、"解析"按钮；结果卡片显示：
  - 命中映射：`pattern: opus|sonnet` + 「映射命中」徽标；未命中：「默认后端兜底」徽标
  - 最终模型名（等宽字体突出）、目标后端 ID + target、协议转换徽标（`Anthropic → OpenAI 转换`，false 显示"直连透传"）
  - `backendExists=false` 时红色提示"后端未配置"
- XSS 防护：所有动态内容经 `textContent`/`escapeHtml` 注入，禁止 innerHTML 拼接原始值（pattern 是用户可配正则，必须转义）
- 所有 fetch 失败统一 toast/行内错误提示

**Step: 冒烟验证**

启动服务（带示例 env），浏览器或 `curl -s localhost:PORT/_admin | grep -c 'Playground'` 确认页面输出；页面交互由 Task 6 集成测试覆盖 API 层。

**Step: Commit**

```bash
git add admin.html
git commit -m "feat(admin): 新增只读配置管理页面与 playground 前端"
```

---

### Task 6: 集成测试脚本

**Files:**
- Create: `tests/integration/test-admin-integration.js`

**实现（node:test，spawn 子进程跑真实服务）：**

```js
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const PORT = 18099;
const PASSWORD = 'integ-pass-123';
const ENV = {
    ...process.env,
    LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(PORT),
    ADMIN_PASSWORD: PASSWORD,
    BACKENDS: JSON.stringify({
        'b1': { target: 'https://newapi.example.com', protocol: 'openai', apiKey: 'sk-integ-secret-9876' },
    }),
    ENDPOINTS: JSON.stringify([
        { path: '/glm', default_backend: 'b1', protocol: 'anthropic', stripPathPrefix: true,
          inboundBearer: 'inbound-bearer-integ-1234567890',
          mappings: [{ pattern: 'opus', target_backend: 'b1', target_model: 'glm-5.3-flash' }] },
        { path: '/plain', default_backend: 'b1', protocol: 'openai', mappings: [] },
    ]),
};
const BASE = `http://127.0.0.1:${PORT}`;
let child;

before(async () => new Promise(resolve => {
    child = spawn('bun', ['impersonator.js'], { env: ENV, stdio: 'ignore' });
    const t = setInterval(async () => {
        try { await fetch(`${BASE}/_admin`); clearInterval(t); resolve(); } catch {}
    }, 100);
}));
after(() => child.kill());

describe('/_admin 集成', () => {
    it('页面返回 HTML', async () => {
        const r = await fetch(`${BASE}/_admin`);
        assert.equal(r.status, 200);
        assert.match(await r.text(), /Playground/);
    });

    it('未登录访问 API 返回 401', async () => {
        assert.equal((await fetch(`${BASE}/_admin/api/config`)).status, 401);
    });

    it('错误口令登录返回 401', async () => {
        const r = await fetch(`${BASE}/_admin/api/login`, { method: 'POST', body: JSON.stringify({ password: 'nope' }) });
        assert.equal(r.status, 401);
    });

    it('正确口令登录种 Cookie → config 脱敏且无泄漏', async () => {
        const login = await fetch(`${BASE}/_admin/api/login`, { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
        const cookie = login.headers.get('set-cookie').split(';')[0];
        const r = await fetch(`${BASE}/_admin/api/config`, { headers: { Cookie: cookie } });
        assert.equal(r.status, 200);
        const text = await r.text();
        assert.ok(!text.includes('sk-integ-secret-9876'));
        assert.ok(!text.includes('inbound-bearer-integ-1234567890'));
        const cfg = JSON.parse(text);
        assert.equal(cfg.backends.b1.apiKey, 'sk-i...9876');
        assert.equal(cfg.endpoints[0].inboundBearer, 'inb...7890');
    });

    it('篡改 JWT 返回 401', async () => {
        const login = await fetch(`${BASE}/_admin/api/login`, { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
        const cookie = login.headers.get('set-cookie').split(';')[0];
        const forged = cookie.replace(/=.+$/, '=' + 'AAA.' + 'BBB.' + 'CCC');
        assert.equal((await fetch(`${BASE}/_admin/api/config`, { headers: { Cookie: forged } })).status, 401);
    });

    it('resolve：命中/未命中/端点不存在', async () => {
        const login = await fetch(`${BASE}/_admin/api/login`, { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
        const cookie = login.headers.get('set-cookie').split(';')[0];
        const post = (body) => fetch(`${BASE}/_admin/api/resolve`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const hit = await (await post({ endpointPath: '/glm', model: 'claude-opus-4-1' })).json();
        assert.equal(hit.matched, true);
        assert.equal(hit.finalModel, 'glm-5.3-flash');
        assert.equal(hit.protocolConversion, true);
        const miss = await (await post({ endpointPath: '/glm', model: 'glm-5.3-flash' })).json();
        assert.equal(miss.matched, false);
        assert.equal(miss.viaDefault, true);
        assert.equal((await post({ endpointPath: '/nope', model: 'x' })).status, 404 === 404 ? 200 : 200); // 返回200+error字段
    });

    it('代理路径不受管理分支影响', async () => {
        // /plain 无认证配置 → 按 path 匹配进入转发流程，对不可达域名返回 502（证明走了代理分支而非 404/401）
        const r = await fetch(`${BASE}/plain/chat/completions`, { method: 'POST' });
        assert.notEqual(r.status, 401);
        assert.notEqual(r.status, 404);
    });
});
```

> 注：`ENDPOINT_NOT_FOUND` 场景 `resolvePlayground` 返回 `{error}`，路由层返回 200——实现时可选择映射为 404，测试与实现保持一致即可（实现选 404 则断言改 404）。

**Step: 跑集成测试**

Run: `node --test tests/integration/test-admin-integration.js`
Expected: 全部 PASS

**Step: Commit**

```bash
git add test-admin-integration.js
git commit -m "test(admin): 新增管理页面集成测试（鉴权/脱敏/resolve/代理回归）"
```

---

### Task 7: 文档与示例配置更新

**Files:**
- Modify: `impersonator.env.example`（新增 ADMIN_PASSWORD 段，注释说明未配置=开放）
- Modify: `README.md`（特点区加一条；文件表加 admin.js / admin.html / test-admin*.js）
- Modify: `README.en.md`（同步英文）
- Modify: `docs/multi-session-best-practices.md`（无需改则跳过）

**内容要点：**
- `ADMIN_PASSWORD=change-me` 示例 + 注释："配置后访问 https://…/_admin 需口令（JWT 会话 7 天）；不配置则管理页面完全开放，仅建议内网使用"
- 警告：若配置了 path 以 `/_admin` 开头的端点会与管理页面冲突，属配置错误
- README 文件表行：
  - `admin.js` — 管理页面纯函数模块（脱敏/JWT/映射解析）
  - `admin.html` — 只读配置管理页面
  - `test-admin.js` / `test-admin-integration.js` — 单测与集成测试

**Step: Commit**

```bash
git add impersonator.env.example README.md README.en.md
git commit -m "docs: 补充管理页面与 ADMIN_PASSWORD 使用说明"
```

---

## 验收清单（全完成后执行）

```bash
node --test tests/unit/test-admin.js && node --test tests/integration/test-admin-integration.js && node --test tests/unit/test-converter.js
```

> 路径订正（2026-12-06 目录重整）：上述命令的路径已按目录重整订正；重整前的原始命令见 git 历史。

- [x] 三套测试全绿
      —— 等价自动化：`npm test`（`node --test tests/unit tests/integration`），2026-12-11 实跑全绿（fail 0；用例总数随其他工作的合入变动，验的是"全绿"这一事实而非某个固定数字）；
      本清单原列的三套亦单独实跑通过：`tests/unit/test-admin.js`、`tests/integration/test-admin-integration.js`、`tests/unit/test-converter.js`。
- [x] `curl` 复核：config 响应不含任何完整 token
      —— 等价自动化：`tests/unit/test-admin.js:138` `describe('buildSanitizedConfig')`，其中
      `tests/unit/test-admin.js:150` `it('三类 token 全部掩码，完整值不出现')`、
      `tests/unit/test-admin.js:167` `it('backend.target 内嵌凭据被剥离，完整口令不出现在输出中')`；
      端到端另有 `tests/integration/test-admin-integration.js:222` `it('带 cookie GET config → 脱敏且无完整 token 泄漏')`。
- [x] 浏览器打开 `/_admin`：口令流程、后端/端点渲染、playground 三种结果分支
      —— 等价自动化：`tests/unit/test-admin.js:191` `describe('resolvePlayground')`，三分支各有断言：
      `tests/unit/test-admin.js:204` `it('端点不存在返回错误码')`（ENDPOINT_NOT_FOUND）、
      `tests/unit/test-admin.js:208` `it('命中映射：返回 pattern、目标后端、映射后模型名')`、
      `tests/unit/test-admin.js:218` `it('未命中映射：走 default_backend，模型名原样')`；
      口令流程与端点渲染另有 `tests/integration/test-admin-integration.js:192` `describe('鉴权与会话')`、
      `tests/e2e/specs/admin-console.spec.js:29` `test('登录 → 提权,徽标三态')`、
      `tests/e2e/specs/admin-console.spec.js:65` `test('UI 新增端点并保存')`。
- [x] 代理路径回归正常
      —— 等价自动化：`tests/e2e/specs/admin-console.spec.js:97` `test('代理转发命中 mock 预置响应,凭据透传')`
      （2026-12-11 实跑通过）；集成层另有 `tests/integration/test-admin-integration.js:417` `describe('代理路径回归')`
      的 `it('POST /oai 映射在代理路径生效：上游收到 model=oai-real，状态非 401/404')`、
      `it('POST /plain 无映射不改写：上游收到 model=keep-me')`、
      `it('GET /_admin 与代理共存；GET /notexist → 404 Endpoint not found')`、
      `it('/glm 全链路：Bearer 认证 + 映射 + 协议转换 + 剥离前缀')`。
