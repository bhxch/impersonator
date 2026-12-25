# 端点别名(alias)与映射级协议覆盖(target_protocol)实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给端点加 `alias_target`(薄指针别名,运行时可改指向),给映射加 `target_protocol`(映射级协议覆盖,含 `anthropic` 直传),并修复"映射缺 `target_backend` 必 502"的缺陷。

**Architecture:** 别名为请求时解析的薄指针——路由命中别名后解析目标端点对象,下游行为字段(protocol/mappings/default_backend/responseModel/peak/maxRetryAfter)全用目标端点,路径剥离与观测/鉴权仍用入口;改指向复用现有热重载链路(文件+reload、PUT 保存链)。`target_protocol` 挂在映射上,`conversionTarget()` 决策函数加第三参 `mapping`,覆盖 `backend.protocol`。缺 `target_backend` 的映射回退 `endpoint.default_backend`(热路径与 Playground 同口径)。

**Tech Stack:** CommonJS JavaScript(零依赖),Node ≥22.15 / Bun ≥1.5,`node:test` via `bun test`;管理页 `public/admin.html` 单文件内联脚本;e2e 用 Playwright(`tests/e2e`)。

**Spec:** `docs/superpowers/specs/2026-12-26-endpoint-alias-mapping-protocol-design.md`(已批准;实施时以它为准,本计划给出代码级落点)

## Global Constraints

- 跑测试一律带 `TZ=Asia/Shanghai`(仓库惯例:`TZ=Asia/Shanghai bun test --timeout 60000 <file>`;裸 `npm test` 在 CST 凌晨必失败)。
- `src/` 零外部依赖、CommonJS;服务入口 `bun src/impersonator.js`。
- 配置校验失败一律在 `buildConfig` 内 `throw Error`(fail-closed:启动退出 / reload 保旧 / PUT 400);错误文案中文、含 `端点 [path]` 上下文。
- `public/admin.html`:内联脚本语法合法;`getElementById` 引用的 id 必须存在且唯一;禁止 `innerHTML/outerHTML/insertAdjacentHTML/document.write/eval`;禁止外部资源(`tests/unit/admin.test.js` 的静态校验会拦)。
- 新增端点字段同步四处:`endpoints-store.EP_FIELDS`、`admin.buildSanitizedConfig`、`admin.html` 的 `normalizeEp`+`buildPayload`、`config.js` 校验归一。新增映射字段同步:`MAP_FIELDS`、`buildSanitizedConfig`、`normalizeMap`+`buildPayload`、`config.js`。
- 提交符合 Conventional Commits,一次提交一件事;只提交源码/测试/文档,提交前 `git add` 逐文件确认。
- 注释/文档中文,风格对齐既有代码。

## Review Focus

1. 别名端点声明继承类字段:等价默认(`protocol: "passthrough"`、`mappings: []`、`default_backend/peak/maxRetryAfter: null`、`responseModel: "upstream"`)必须放行;实质值必须拒载。管理页 `normalizeEp` 别名行只输出 5 字段,含别名配置的保存链不得 400。
2. 入口/目标归属:观测与鉴权取**入口**(日志 `入口:`、Token 记录条件、429 日志、抓包 `endpoint` 标签),行为字段与高峰绑定键取**目标**(别名与直连共享高峰窗口);`X-Capture-Endpoint-Protocol` 取**目标**端点协议。
3. 缺 `target_backend` 的旧映射(此前必 502)回退 `default_backend`;热路径与 Playground 同口径;无 `default_backend` 时仍 502。
4. `target_protocol`:`responses` 归一 `openai-responses`、`null` 视为缺省移除、非法值拒载;passthrough 端点带覆盖映射仍零转换;`anthropic` = 该映射原样直传(路径不改写、转换头不清理)。
5. 别名引用完整性:未定义目标/指向别名/指向自身在配置期拒载(reload 保旧);别名与其它端点 path 前缀重叠仅 `console.warn` 不拒绝。

---

### Task 1: 映射 `target_protocol` 字段(config 归一/校验 + 落盘白名单)

**Files:**
- Modify: `src/config.js`(映射处理循环,约 274-284 行)、`src/endpoints-store.js:12`(`MAP_FIELDS`)
- Test: `tests/unit/reload.test.js`(`describe('buildConfig')` 内新增用例)、`tests/unit/endpoints-store.test.js`(更新既有 key 断言)

**Interfaces:**
- Produces: `mapping.target_protocol` 取值 `'openai' | 'anthropic' | 'openai-responses'`;输入 `'responses'` 归一为 `'openai-responses'`;`null`/缺省 → 删键(即 undefined);非法值抛 `Error('端点 [<path>] 映射 [<pattern>] target_protocol 取值无效: <原值>')`。
- Produces: `MAP_FIELDS = ['pattern', 'target_backend', 'target_model', 'target_protocol', 'peak']`。

- [ ] **Step 1: 写失败测试**

`tests/unit/reload.test.js` 的 `describe('buildConfig')` 内追加:

```js
it('映射协议覆盖 target_protocol:responses 简写归一 / null 缺省移除 / 非法拒载', () => {
    const cfg = config.buildConfig({
        BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
        ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', mappings: [
            { pattern: 'a', target_backend: 'api', target_protocol: 'responses' },
            { pattern: 'b', target_backend: 'api', target_protocol: null },
            { pattern: 'c', target_backend: 'api', target_protocol: 'anthropic' },
            { pattern: 'd', target_backend: 'api' },
        ] }]),
    });
    const ms = cfg.endpoints[0].mappings;
    assert.equal(ms[0].target_protocol, 'openai-responses');
    assert.ok(!('target_protocol' in ms[1]), 'null 视为缺省并移除键');
    assert.equal(ms[2].target_protocol, 'anthropic');
    assert.ok(!('target_protocol' in ms[3]));
    assert.throws(() => config.buildConfig({
        BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
        ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', mappings: [
            { pattern: 'a', target_backend: 'api', target_protocol: 'gemini' }] }]),
    }), /target_protocol 取值无效/);
});
```

`tests/unit/endpoints-store.test.js`:两处映射 key 断言随 `MAP_FIELDS` 更新——第 42 行改 `['pattern','target_backend','target_model','target_protocol','peak']`;第 88 行改 `['pattern','peak','target_backend','target_model','target_protocol']`;并在第一个 `reshapeWhitelist` 用例的映射输入里加 `target_protocol: 'responses'`,断言输出保留该值。

- [ ] **Step 2: 跑测试确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/reload.test.js tests/unit/endpoints-store.test.js`
Expected: FAIL(`target_protocol` 未被归一/白名单未包含)

- [ ] **Step 3: 实现**

`src/config.js` 映射循环(`endpoints.forEach(ep => { if (ep.mappings) { ep.mappings.forEach(m => { ... }) } ...` 内,`m.regex` 编译之后)追加:

```js
if (m.target_protocol == null) {
    delete m.target_protocol; // 缺省/null = 跟随后端 protocol
} else {
    const tp = Object.hasOwn(BACKEND_PROTOCOL_ALIASES, m.target_protocol)
        ? BACKEND_PROTOCOL_ALIASES[m.target_protocol] : m.target_protocol;
    if (!MAP_PROTOCOLS.includes(tp)) {
        throw new Error(`端点 [${ep.path}] 映射 [${m.pattern}] target_protocol 取值无效: ${m.target_protocol}`);
    }
    m.target_protocol = tp;
}
```

`BACKEND_PROTOCOL_ALIASES` 已在该函数 209 行定义(同函数作用域可直接引用);在文件顶部 `RESPONSE_MODEL_MODES` 旁加 `const MAP_PROTOCOLS = ['openai', 'anthropic', 'openai-responses'];`。`src/endpoints-store.js:12` 的 `MAP_FIELDS` 插入 `'target_protocol'` 于 `'target_model'` 之后。

- [ ] **Step 4: 跑测试确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/reload.test.js tests/unit/endpoints-store.test.js`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/config.js src/endpoints-store.js tests/unit/reload.test.js tests/unit/endpoints-store.test.js
git commit -m "feat(config): 映射新增 target_protocol 字段(归一/校验/落盘白名单)"
```

---

### Task 2: `conversionTarget` 映射级覆盖 + 两处调用传参 + Playground `protocolOverride`

**Files:**
- Modify: `src/converters/shared.js:34-39`、`src/impersonator.js:1570`、`src/admin.js:279` 及 return 对象(约 301-314)
- Test: `tests/unit/converter-shared.test.js`、`tests/unit/admin.test.js`(`describe('resolvePlayground')` 内)

**Interfaces:**
- Consumes: Task 1 的归一后 `mapping.target_protocol`。
- Produces: `conversionTarget(endpoint, backendConfig, mapping = null)` — 生效 protocol = `(mapping && mapping.target_protocol) || backendConfig.protocol`;`'openai'`→`'chat'`、`'openai-responses'`→`'responses'`、`'anthropic'`/其它→`null`;端点非 `anthropic-compat` 或 `backendConfig` 缺失仍直接 `null`。
- Produces: `resolvePlayground(...)` 返回对象新增 `protocolOverride: string | null`(命中映射的 `target_protocol`,缺省 `null`)。

- [ ] **Step 1: 写失败测试**

`tests/unit/converter-shared.test.js` 的 `describe('conversionTarget')` 追加:

```js
it('mapping.target_protocol 覆盖后端 protocol;缺省/无映射跟随后端', () => {
    const ep = { protocol: 'anthropic-compat' };
    assert.equal(conversionTarget(ep, { protocol: 'openai' }, { target_protocol: 'openai-responses' }), 'responses');
    assert.equal(conversionTarget(ep, { protocol: 'openai-responses' }, { target_protocol: 'openai' }), 'chat');
    assert.equal(conversionTarget(ep, { protocol: 'openai' }, { target_protocol: 'anthropic' }), null);
    assert.equal(conversionTarget(ep, { protocol: 'openai' }, { pattern: 'x' }), 'chat');
    assert.equal(conversionTarget(ep, { protocol: 'openai' }, null), 'chat');
    assert.equal(conversionTarget({ protocol: 'passthrough' }, { protocol: 'openai' }, { target_protocol: 'openai-responses' }), null);
});
```

`tests/unit/admin.test.js` 的 `describe('resolvePlayground')` 追加:

```js
it('映射 target_protocol 覆盖:conversionTarget 反映覆盖,protocolOverride 输出', () => {
    const localEndpoints = [{
        path: '/ovr', default_backend: 'glm-b', protocol: 'anthropic-compat',
        mappings: [
            { pattern: 'resp', target_backend: 'glm-b', target_protocol: 'openai-responses', regex: /resp/ },
            { pattern: 'native', target_backend: 'glm-b', target_protocol: 'anthropic', regex: /native/ },
        ],
    }];
    const r1 = admin.resolvePlayground(BACKENDS, localEndpoints, '/ovr', 'resp-x');
    assert.equal(r1.conversionTarget, 'responses');
    assert.equal(r1.protocolOverride, 'openai-responses');
    const r2 = admin.resolvePlayground(BACKENDS, localEndpoints, '/ovr', 'native-x');
    assert.equal(r2.conversionTarget, null);
    assert.equal(r2.protocolOverride, 'anthropic');
    const r3 = admin.resolvePlayground(BACKENDS, localEndpoints, '/ovr', 'other');
    assert.equal(r3.conversionTarget, 'chat');
    assert.equal(r3.protocolOverride, null);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/converter-shared.test.js tests/unit/admin.test.js`
Expected: FAIL(覆盖未生效 / `protocolOverride` undefined)

- [ ] **Step 3: 实现**

`src/converters/shared.js`:

```js
function conversionTarget(endpoint, backendConfig, mapping = null) {
    if (!endpoint || endpoint.protocol !== 'anthropic-compat' || !backendConfig) return null;
    const protocol = (mapping && mapping.target_protocol) || backendConfig.protocol;
    if (protocol === 'openai') return 'chat';
    if (protocol === 'openai-responses') return 'responses';
    return null;
}
```

(同时更新上方注释:映射 target_protocol 优先于后端 protocol;归一后的现行值由 config 保证。)

`src/impersonator.js:1570`:`convTarget = converter.conversionTarget(endpoint, backendConfig, mapping);`(`mapping` 为同请求闭包的 `let mapping = null`,命中时为映射对象)。**`impersonator.js:1415` 的 `defaultConverts` 保持不传 mapping**(映射盲:带 target_protocol 映射的端点必有 mappings → needsBody 恒真;加一行注释说明意图,Task 4 集成测试钉住)。

`src/admin.js:279`:`const convTarget = conversionTarget(ep, backend, mapping);`;return 对象(312 行附近 `conversionTarget: convTarget || null,` 旁)加:

```js
protocolOverride: (mapping && mapping.target_protocol) || null,
```

- [ ] **Step 4: 跑测试确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/converter-shared.test.js tests/unit/admin.test.js`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/converters/shared.js src/impersonator.js src/admin.js tests/unit/converter-shared.test.js tests/unit/admin.test.js
git commit -m "feat(converter): conversionTarget 支持映射级 target_protocol 覆盖"
```

---

### Task 3: 映射缺 `target_backend` 回退 `default_backend`(热路径 + Playground)

**Files:**
- Modify: `src/impersonator.js:1522`、`src/admin.js:275`
- Test: `tests/unit/admin.test.js`(`describe('resolvePlayground')` 内)

**Interfaces:**
- Produces: 命中映射的生效后端 = `mapping.target_backend || endpoint.default_backend`(两处同口径);二者皆空时维持现状(热路径 502 "Backend not configured"、Playground `targetBackendId: null` + `backendExists: false`)。

- [ ] **Step 1: 写失败测试**

`tests/unit/admin.test.js` 的 `describe('resolvePlayground')` 追加:

```js
it('映射缺 target_backend 回退 default_backend(修复配置合法但运行期必 502)', () => {
    const localEndpoints = [{
        path: '/fb', default_backend: 'glm-b', protocol: 'anthropic-compat',
        mappings: [{ pattern: 'x', regex: /x/ }],
    }];
    const r = admin.resolvePlayground(BACKENDS, localEndpoints, '/fb', 'x');
    assert.equal(r.matched, true);
    assert.equal(r.targetBackendId, 'glm-b');
    assert.equal(r.backendExists, true);
    assert.equal(r.conversionTarget, 'chat');
    // 映射与 default_backend 均未指定:仍为无后端(热路径 502 的口径不变)
    const noDef = [{ path: '/nodef', protocol: 'anthropic-compat', mappings: [{ pattern: 'x', regex: /x/ }] }];
    const rn = admin.resolvePlayground(BACKENDS, noDef, '/nodef', 'x');
    assert.equal(rn.targetBackendId, null);
    assert.equal(rn.backendExists, false);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/admin.test.js`
Expected: FAIL(`targetBackendId` 为 null)

- [ ] **Step 3: 实现**

`src/admin.js:275`:`const targetBackendId = (mapping && mapping.target_backend) || ep.default_backend;`
`src/impersonator.js:1522`:`targetBackendId = mapping.target_backend || endpoint.default_backend;`
(两处可各加一行注释:缺 target_backend 回退 default_backend,修复此前必 502。)

- [ ] **Step 4: 跑测试确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/admin.test.js`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/impersonator.js src/admin.js tests/unit/admin.test.js
git commit -m "fix(proxy): 映射缺 target_backend 回退 default_backend,修复配置合法但必 502"
```

---

### Task 4: 集成测试——映射级协议覆盖 + `target_backend` 回退端到端

**Files:**
- Create: `tests/integration/mapping-protocol-override-integration.test.js`

**Interfaces:**
- Consumes: Task 1-3 的行为;`tests/helpers/mock-harness.js` 的 `startMockUpstream` / `startService`(mock-base 规则形如 `{ method, pathPrefix, body }`;`mock.requests()` 返回收到的请求 `{ path, body, headers, ... }`)。

- [ ] **Step 1: 写集成测试(新文件)**

文件头注释写明覆盖范围与跑法 `TZ=Asia/Shanghai bun test tests/integration/mapping-protocol-override-integration.test.js`;端口段独占 `29699`(登记于 `PORT_BASE`)。骨架:

```js
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/mock-harness');

const CHAT_OK = { id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'up-chat-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
const RESP_OK = { id: 'resp_1', object: 'response', model: 'up-resp-model', status: 'completed',
    output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
const NATIVE_OK = { id: 'msg_native', type: 'message', role: 'assistant', model: 'native-model',
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 } };

const anth = (model) => ({ model, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
```

`before`:起 mock 上游(规则按序:`pathPrefix: '/v1/chat/completions'`→`CHAT_OK`、`pathPrefix: '/v1/responses'`→`RESP_OK`、`pathPrefix: '/v1/messages'`→`NATIVE_OK`,均 `method: 'POST'`);起服务:

```js
svc = await h.startService({
    mock, portBase: 29699, label: 'mapping-protocol-override',
    backends: {
        up: { target: mock.baseUrl, protocol: 'openai' },
        up2: { target: mock.baseUrl, protocol: 'openai' },
    },
    endpoints: [{
        path: '/ep', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'up',
        mappings: [
            { pattern: '^chat-', target_model: 'up-chat-model' },
            { pattern: '^resp-', target_protocol: 'responses' },
            { pattern: '^native-', target_protocol: 'anthropic' },
            { pattern: '^switch-', target_backend: 'up2', target_protocol: 'responses' },
        ],
    }, {
        // 无 default_backend + 映射缺 target_backend:仍应 502(修复回退不兜底此类)
        path: '/ep-nodef', protocol: 'anthropic-compat', stripPathPrefix: true,
        mappings: [{ pattern: '^ghost-' }],
    }],
});
```

辅助:`post(model, basePath = '/ep')` = `fetch(svc.baseUrl + basePath + '/v1/messages', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(anth(model)) })`;`lastUpstream()` = `mock.requests()` 末条(每条含 `path`、`body` 字符串)。每个用例断言前先 `mock.reset()`。

用例(同 describe 内顺序执行):

1. `未配 target_protocol 且缺 target_backend:回退 default_backend 走 chat 转换` — POST model `chat-1` → 200;末条上游 `path === '/v1/chat/completions'`、`JSON.parse(body).model === 'up-chat-model'`、body 有 `messages`;客户端响应 JSON `type === 'message'`。
2. `target_protocol responses + 缺 target_backend:回退 default_backend 且译成 Responses` — model `resp-1` → 200;上游 `path === '/v1/responses'`;body 有 `input` 且无 `messages`;响应 200。
3. `target_protocol anthropic:不转换,原样直传` — model `native-1` → 200;上游 `path === '/v1/messages'`;`JSON.parse(body).model === 'native-1'` 且 body 与客户端请求体深等(无转换);客户端响应体即 `NATIVE_OK`(id `msg_native`)。
4. `映射切后端 + target_protocol 覆盖仍生效` — model `switch-1` → 200;上游 `path === '/v1/responses'`、`JSON.parse(body).model === 'switch-1'`(up2 的 protocol 是 openai,覆盖胜出)。
5. `无 default_backend 且映射缺 target_backend:仍 502 Backend not configured` — POST `/ep-nodef` model `ghost-1` → 502 且 `{ error: 'Backend not configured' }`。

`after`:停服务、关 mock(依 mock-harness 既有用法,见 `proxy-responses-integration.test.js` 的 before/after)。

- [ ] **Step 2: 跑测试确认通过(实现已于 Task 1-3 就绪,应直接绿)**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/mapping-protocol-override-integration.test.js`
Expected: PASS(若 FAIL,按失败断言回查 Task 2/3 落点,不要放宽断言)

- [ ] **Step 3: 提交**

```bash
git add tests/integration/mapping-protocol-override-integration.test.js
git commit -m "test(integration): 映射级 target_protocol 与 target_backend 回退端到端"
```

---

### Task 5: 端点别名配置校验 + 落盘白名单(`alias_target`)

**Files:**
- Modify: `src/config.js`(buildConfig:把 `PROTOCOL_ALIASES` 上移,其前插入别名校验 pass)、`src/endpoints-store.js:10-11`(`EP_FIELDS`)
- Test: `tests/unit/reload.test.js`、`tests/unit/endpoints-store.test.js`

**Interfaces:**
- Produces: 别名端点判定 = `ep.alias_target !== undefined && ep.alias_target !== null`;非字符串 → 抛 `端点 [<path>] alias_target 须为字符串`。
- Produces: 继承类字段实质覆盖拒载(按**原始输入**、协议归一之前判定):
  - `protocol`:缺省/null 或经 `PROTOCOL_ALIASES` 归一后为 `'passthrough'` 放行;否则违规
  - `mappings`:缺省/null 或空数组放行;否则违规
  - `default_backend`:null/undefined/`''` 放行;否则违规
  - `responseModel`:缺省/null 或 `'upstream'` 放行;否则违规
  - `peak` / `maxRetryAfter`:null/undefined 放行;否则违规
  - 违规抛 `端点 [<path>] 为别名端点(alias_target=<JSON>),不得声明继承类字段: <字段列表逗号分隔>`
- Produces: 引用校验——`alias_target` 必须全等匹配某端点 path(定义顺序无关);否则抛 `端点 [<path>] alias_target [<t>] 未指向已存在的端点`;目标是别名或自身 → 抛 `端点 [<path>] alias_target [<t>] 指向了别名端点或自身(不支持别名链与环)`。
- Produces: 别名 path 与任一其它端点 path 前缀重叠(双向 startsWith)→ `console.warn`(含 `前缀重叠` 字样),不拒绝。
- Produces: `EP_FIELDS = ['path', 'alias_target', 'protocol', 'stripPathPrefix', 'responseModel', 'maxRetryAfter', 'default_backend', 'inboundBearer', 'inboundApiKey', 'peak', 'mappings']`。

- [ ] **Step 1: 写失败测试**

`tests/unit/reload.test.js` 的 `describe('buildConfig')` 追加:

```js
it('别名端点:等价默认字段放行,实质覆盖按原始输入拒载', () => {
    const ok = config.buildConfig({
        BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
        ENDPOINTS: JSON.stringify([
            { path: '/real', default_backend: 'api' },
            { path: '/a', alias_target: '/real' },
            { path: '/b', alias_target: '/real', protocol: 'passthrough', mappings: [], default_backend: null, responseModel: 'upstream', peak: null, maxRetryAfter: null },
            { path: '/c', alias_target: '/real', stripPathPrefix: true },
        ]),
    });
    assert.equal(ok.endpoints.length, 4);
    assert.equal(ok.endpoints[1].alias_target, '/real');
    const mk = (aliasEp) => config.buildConfig({
        BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
        ENDPOINTS: JSON.stringify([{ path: '/real', default_backend: 'api' }, aliasEp]),
    });
    assert.throws(() => mk({ path: '/a', alias_target: '/real', protocol: 'anthropic-compat' }), /不得声明继承类字段: protocol/);
    assert.throws(() => mk({ path: '/a', alias_target: '/real', mappings: [{ pattern: 'x' }] }), /不得声明继承类字段: mappings/);
    assert.throws(() => mk({ path: '/a', alias_target: '/real', default_backend: 'api' }), /不得声明继承类字段: default_backend/);
    assert.throws(() => mk({ path: '/a', alias_target: '/real', responseModel: 'requested' }), /不得声明继承类字段: responseModel/);
    assert.throws(() => mk({ path: '/a', alias_target: '/real', peak: { tz: 'UTC', windows: [{ start: '00:00', end: '01:00' }] } }), /不得声明继承类字段: peak/);
    assert.throws(() => mk({ path: '/a', alias_target: '/real', maxRetryAfter: 5 }), /不得声明继承类字段: maxRetryAfter/);
    assert.throws(() => mk({ path: '/a', alias_target: 123 }), /alias_target 须为字符串/);
});

it('别名引用校验:未定义目标/指向别名/指向自身抛错;定义顺序无关;前缀重叠仅告警', () => {
    const be = JSON.stringify({ api: { target: 'https://api.example.com/v1/' } });
    const build = (eps) => config.buildConfig({ BACKENDS: be, ENDPOINTS: JSON.stringify(eps) });
    assert.throws(() => build([{ path: '/a', alias_target: '/nope' }]), /未指向已存在的端点/);
    assert.throws(() => build([
        { path: '/real', default_backend: 'api' },
        { path: '/a1', alias_target: '/real' },
        { path: '/a2', alias_target: '/a1' },
    ]), /指向了别名端点或自身/);
    assert.throws(() => build([{ path: '/a', alias_target: '/a' }]), /指向了别名端点或自身/);
    const cfg = build([{ path: '/a', alias_target: '/real' }, { path: '/real', default_backend: 'api' }]);
    assert.equal(cfg.endpoints.length, 2); // 目标定义在别名之后也合法
    const warns = [];
    const orig = console.warn;
    console.warn = (...a) => warns.push(a.join(' '));
    try { build([{ path: '/real', default_backend: 'api' }, { path: '/real-alias', alias_target: '/real' }]); }
    finally { console.warn = orig; }
    assert.ok(warns.some(w => w.includes('前缀重叠')));
});
```

`tests/unit/endpoints-store.test.js`:第 41 行与第 87 行排序断言补 `'alias_target'`(排序后应为 `['alias_target','default_backend','inboundApiKey','inboundBearer','mappings','maxRetryAfter','path','peak','protocol','responseModel','stripPathPrefix']`);另在 `reshapeWhitelist` describe 加:

```js
it('别名端点:alias_target 白名单保留,继承类杂字段剥离', () => {
    const out = store.reshapeWhitelist([{ path: '/door', alias_target: '/real', inboundApiKey: 'k', mappings: [] }]);
    assert.equal(out[0].alias_target, '/real');
    assert.deepEqual(out[0].mappings, []);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/reload.test.js tests/unit/endpoints-store.test.js`
Expected: FAIL(校验不存在 / alias_target 被白名单剥掉)

- [ ] **Step 3: 实现**

`src/config.js`:
1. 把 `const PROTOCOL_ALIASES = { ... }` 声明从 220 行附近上移到 JSON.parse 之后(它不依赖其它局部变量);原处删除。
2. 在端点协议归一循环(`endpoints.forEach(ep => { ep.protocol = ... })`)之前插入别名校验三段(用 `isAlias = (ep) => ep.alias_target !== undefined && ep.alias_target !== null`):
   - 类型 + 继承类字段实质覆盖拒载(按上列规则,`PROTOCOL_ALIASES` 判定 protocol 等价默认);
   - 引用校验(全部端点已解析,定义顺序无关;目标为别名或自身 → 链/环错误);
   - 前缀重叠 `console.warn` 告警(仅对别名端点与其它端点成对,文案含 `端点 [a] 与端点 [b] path 前缀重叠(首中语义下可能遮蔽)`)。
3. 后续现有流程不变(别名端点无 mappings/peak,`ep._peak` 由 `parsePeakConfig(null)` 得 null、protocol 归一为 passthrough——校验已保证这些默认值是唯一可能)。

`src/endpoints-store.js`:EP_FIELDS 在 `'path'` 之后插入 `'alias_target'`。

- [ ] **Step 4: 跑测试确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/reload.test.js tests/unit/endpoints-store.test.js`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/config.js src/endpoints-store.js tests/unit/reload.test.js tests/unit/endpoints-store.test.js
git commit -m "feat(config): 端点别名(alias_target)配置校验与落盘白名单"
```

---

### Task 6: 别名路由委托(热路径)+ 集成测试

**Files:**
- Modify: `src/impersonator.js:1150-1160`(抓包权威协议信号)、`1385-1402`(入口匹配/别名解析)、`1524`、`1609`(日志)、`1638-1639`(路径剥离)、`1758`(抓包记录)、`1833`、`1859`(429 日志)、`src/capture.js:152-156`(`META_FIELDS` 加 `'resolvedAliasTarget'`,流式/列表元数据可见)
- Create: `tests/integration/alias-integration.test.js`

**Interfaces:**
- Consumes: Task 5 的配置形态;`tests/helpers/mock-harness.js`(`startMockUpstream`/`startService`/`login`/`sudo`;`startService` 支持 `opts.env` 传 `ENDPOINTS_FILE`/`ADMIN_PASSWORD`/`SUDO_PASSWORD`/`CAPTURE_DIR`);`src/peak.js` 的 `bindingKey`。
- Produces: 路由命中别名后,下游变量 `endpoint` = 目标端点对象(所有行为字段自动取目标);入口端点保存为 `entryEndpoint`;`resolvedAliasTarget` = 目标 path(直连为 `null`)。
- Produces: 运行期别名目标缺失兜底 → HTTP 500 `{ error: 'Alias target not configured' }` + `console.error`。

**实现要点(impersonator.js):**

```js
const entryEndpoint = cfg.endpoints.find(ep => { ...现有匹配逻辑原样... });
if (!entryEndpoint) { ...现有 401/404 分支原样... }
// 别名(薄指针):行为字段(protocol 模式/mappings/default_backend/responseModel/peak/maxRetryAfter)
// 取目标端点;入口端点贡献 path/stripPathPrefix/入站鉴权与观测标签
let endpoint = entryEndpoint;
let resolvedAliasTarget = null;
if (typeof entryEndpoint.alias_target === 'string') {
    const aliasTarget = cfg.endpoints.find(ep => ep.path === entryEndpoint.alias_target);
    if (!aliasTarget) { // 配置期已校验,理论不可达;防御式兜底不放行
        console.error(`${logPrefix} 别名目标未找到: ${entryEndpoint.path} -> ${entryEndpoint.alias_target}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Alias target not configured' }));
        return;
    }
    endpoint = aliasTarget;
    resolvedAliasTarget = aliasTarget.path;
}
```

入口读点逐一改为 `entryEndpoint`(其余 `endpoint.*` 不动 = 自动取目标,含 peak 绑定键 1553-1554、`conversionTarget`、`resolveMapping`、`default_backend`、`responseModel`、`maxRetryAfter`):

- 1524 与 1609:`入口: ${entryEndpoint.path}`;Token 记录条件 `!(entryEndpoint.inboundBearer || entryEndpoint.inboundApiKey)`。
- 1638-1639:`if (entryEndpoint.stripPathPrefix && entryEndpoint.path && targetPath.startsWith(entryEndpoint.path)) targetPath = targetPath.slice(entryEndpoint.path.length);`
- 1758 附近抓包 record:`endpoint: entryEndpoint.path,` 并在 `backend: targetBackendId,` 之后加 `resolvedAliasTarget,`(直连为 null,恒有该键)。`src/capture.js` 的 `META_FIELDS` 数组加 `'resolvedAliasTarget'`(列表/流式元数据可见)。
- 1833:`const isPassthrough = !(entryEndpoint.inboundBearer || entryEndpoint.inboundApiKey);`;1859 `入口: ${entryEndpoint.path}`。
- 1150-1160 抓包 body 权威协议信号:`const epCfgRaw = ...` → 若 `epCfgRaw.alias_target` 非空字符串,`epCfg` 改取目标端点(`cfg.endpoints.find(e => e.path === epCfgRaw.alias_target) || null`),使 `X-Capture-Endpoint-Protocol` 反映别名目标的入站协议。

**测试文件结构**(新文件 `tests/integration/alias-integration.test.js`,文件头注释写明覆盖与跑法,端口段 `29399`):

- `before`:建临时目录 `fs.mkdtempSync(path.join(os.tmpdir(), 'imp-alias-'))`(内含 `endpoints.json` 与 `capture/`),写初始端点文件(对象形态 `{ endpoints, backendPeaks: {} }`):

```js
const initialEndpoints = () => [
    { path: '/real', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up',
      inboundApiKey: 'real-key-12345678',
      mappings: [{ pattern: '^m-', target_backend: 'up', target_model: 'rewritten-real' }] },
    { path: '/alt', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up',
      mappings: [{ pattern: '^m-', target_backend: 'up', target_model: 'rewritten-alt' }] },
    { path: '/door', alias_target: '/real', stripPathPrefix: true, inboundApiKey: 'door-key-12345678' },
    { path: '/gate', alias_target: '/alt', stripPathPrefix: true },
    { path: '/anth', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'up',
      inboundApiKey: 'real-key-12345678' },
    { path: '/danth', alias_target: '/anth', stripPathPrefix: true, inboundApiKey: 'door-key-12345678' },
    { path: '/pkh', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up',
      peak: { tz: 'UTC', spillMin: 0, windows: [{ start: '00:00', end: '12:00' }, { start: '12:00', end: '00:00' }] } },
    { path: '/dpkh', alias_target: '/pkh', stripPathPrefix: true },
];
```

  注意:以上 path 两两无前缀关系(首中匹配语义下不许有遮蔽;勿改成 `/door2` 这类)。mock 上游规则:`[{ method: 'POST', pathPrefix: '/v1/chat/completions', body: CHAT_OK }]`(其余路径走 mock 默认 echo);`startService({ mock, portBase: 29399, label: 'alias-integration', backends: { up: { target: mock.baseUrl, protocol: 'openai' } }, env: { ENDPOINTS_FILE, ADMIN_PASSWORD: 'alias-admin-pass', SUDO_PASSWORD: 'alias-sudo-pass', CAPTURE_DIR: capDir } })`。辅助 `loginAndSudo()` 用 `h.login`/`h.sudo` 取两枚 Cookie;`post(p, model, headers)` 发 JSON POST;`lastUpstream()` 取 `mock.requests()` 末条。

- **用例(顺序执行,互不污染;每次改配置后恢复基线)。管理面写接口统一带双 Cookie `${admin}; ${sudo}`(管理 API 先过会话门,写接口再过 sudo 门;`h.login`/`h.sudo` 各返回一枚 `name=value`):**
  1. `鉴权自治:别名用自己的 key,目标端点 key 敲别名 401,无 key 401` — POST `/door/v1/chat/completions` `x-api-key: door-key-12345678` body `{model:'m-1'}` → 200;同路径换 `real-key-12345678` → 401;无 key → 401。
  2. `别名委托目标 mappings:target_model 改写生效(入口 path 剥离按别名)` — 上一步 200 的请求:上游末条 `path === '/v1/chat/completions'`(别名 `/door` 前缀剥离)、`JSON.parse(body).model === 'rewritten-real'`。
  3. `免鉴权别名:无 inbound 配置任何人可敲,委托 /alt 的映射` — POST `/gate/v1/chat/completions` body `{model:'m-1'}` → 200;上游 `model === 'rewritten-alt'`。
  4. `改指向:手改文件 + POST /_admin/api/endpoints/reload 即时生效;坏别名配置 reload 500 保旧` — 重写文件把 `/door` 的 `alias_target` 改 `/alt`,双 Cookie POST reload → 200;POST `/door/...` `x-api-key: door-key-...` → 上游 `model === 'rewritten-alt'`;再把 `/door` 的 `alias_target` 改 `/nope` 写盘 + reload → 500 且响应 `error` 含 `未指向已存在的端点`,旧配置仍服务(请求 `/door/...` 仍 `rewritten-alt`);再改回 `/real` + reload → 200 → 上游 `rewritten-real`。
  5. `PUT 保存链:等价默认放行、实质覆盖 400 保旧、经 PUT 切换指向生效` — 读文件得当前 endpoints;构造 PUT body 把 `/door` 行改为带等价默认的全字段形态 `{ path:'/door', alias_target:'/alt', stripPathPrefix:true, inboundApiKey:'door-key-12345678', protocol:'passthrough', mappings:[], default_backend:null, responseModel:'upstream', peak:null, maxRetryAfter:null }`,其余行原样;**每次 PUT 前** `GET /_admin/api/config`(双 Cookie)取最新 `rev`;PUT `/_admin/api/endpoints`(双 Cookie,`{ rev, endpoints, backendPeaks: {} }`)→ 200;POST `/door/...` → 上游 `rewritten-alt`。再把 `/door` 行的 `protocol` 改 `'anthropic-compat'` 重 PUT → 400 且响应 `error` 匹配 `/不得声明继承类字段/`,配置未变(请求仍 `rewritten-alt`)。最后 PUT 把 `alias_target` 还原 `/real` → 200 → 请求回到 `rewritten-real`。
  6. `高峰窗口共享:别名请求被目标窗口 429;按目标绑定键 once 赦免后经别名放行` — POST `/dpkh/v1/chat/completions` → 429(直接 POST `/pkh/...` 亦 429);双 Cookie `POST /_admin/api/peak/exempt` `{ level:'endpoint', key: peakMod.bindingKey('endpoint', '/pkh'), mode:'once' }` → 200;POST `/dpkh/...` → 200;`POST /_admin/api/peak/revoke` 同 key → 200;POST `/dpkh/...` → 429。
  7. `抓包:endpoint=入口 path,resolvedAliasTarget=目标 path;X-Capture-Endpoint-Protocol 取目标协议` — 双 Cookie `POST /_admin/api/capture` `{ durationMin: 5 }` → 200;POST `/danth/v1/messages` `x-api-key: door-key-12345678` Anthropic body(`{ model:'claude-x', max_tokens:16, messages:[{role:'user',content:'hi'}] }`)→ 200(上游 `/v1/chat/completions` 走 `CHAT_OK` 规则);用 `h.waitFor` 轮询双 Cookie `GET /_admin/api/capture/stream?since=0` 直到出现 `endpoint === '/danth'` 的条目,取其 `id`;双 Cookie `GET /_admin/api/capture/detail?id=<id>` → `rec.endpoint === '/danth'` 且 `rec.resolvedAliasTarget === '/anth'`;双 Cookie `GET /_admin/api/capture/body?id=<id>&side=request` → 响应头 `x-capture-endpoint-protocol === 'anthropic-compat'`(fetch `res.headers.get(...)`);再直连 POST `/anth/v1/messages`(real-key)并同法取详情,断言 `rec.endpoint === '/anth'` 且 `rec.resolvedAliasTarget === null`;最后双 Cookie `POST /_admin/api/capture` `{ enabled: false }`。

- [ ] **Step 1: 写集成测试(按上述确切断言)**

- [ ] **Step 2: 跑测试确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/alias-integration.test.js`
Expected: FAIL(别名命中后行为字段取错/无委托)

- [ ] **Step 3: 按实现要点改 `src/impersonator.js`**

- [ ] **Step 4: 跑测试确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/alias-integration.test.js`
Expected: 全 PASS(若既有抓包/归档测试对记录键集有精确断言,先跑 `TZ=Asia/Shanghai bun test tests/unit/capture.test.js tests/unit/capture-archive.test.js` 同步更新断言)

- [ ] **Step 5: 跑相关回归**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit tests/integration`
Expected: 全 PASS

- [ ] **Step 6: 提交**

```bash
git add src/impersonator.js tests/integration/alias-integration.test.js
git commit -m "feat(proxy): 端点别名请求委托与入口/目标归属"
```

---

### Task 7: 管理面纯函数——脱敏视图与 Playground 支持别名 + `protocolOverride`/`target_protocol` 展示字段

**Files:**
- Modify: `src/admin.js`(`buildSanitizedConfig` 183-210、`resolvePlayground` 271-315)
- Test: `tests/unit/admin.test.js`

**Interfaces:**
- Consumes: Task 2 的 `protocolOverride`(已加)、Task 5 的别名配置形态。
- Produces: `buildSanitizedConfig` 端点条目新增 `alias_target: ep.alias_target || null`(放 `path` 之后);映射条目新增 `target_protocol: m.target_protocol || null`(放 `target_model` 之后)。
- Produces: `resolvePlayground` 结果新增 `viaAlias: boolean`、`resolvedTargetPath: string | null`;`endpoint` 字段 `{ path: 入口 path, protocol: 目标端点协议(别名时) }`;峰值 candidates 用目标端点(绑定键取目标 path);入口 path 为别名而目标缺失(理论不可达)返回 `{ error: 'ENDPOINT_NOT_FOUND' }`。

- [ ] **Step 1: 写失败测试**

`tests/unit/admin.test.js` 的 `describe('buildSanitizedConfig')`:更新第 187 行 `assert.deepEqual(ep.mappings, [...])` 为含 `target_protocol: null` 的形状;并新增:

```js
it('端点别名与映射协议覆盖字段输出', () => {
    const eps = [
        { path: '/real', default_backend: 'pass', protocol: 'passthrough', mappings: [] },
        { path: '/door', alias_target: '/real', stripPathPrefix: true },
    ];
    const out = admin.buildSanitizedConfig(BACKENDS, eps).endpoints;
    assert.equal(out[1].alias_target, '/real');
    assert.equal(out[0].alias_target, null);
    const ep = admin.buildSanitizedConfig(BACKENDS, [{
        path: '/m', default_backend: 'pass', protocol: 'anthropic-compat',
        mappings: [{ pattern: 'p', target_backend: 'pass', target_protocol: 'openai-responses', regex: /p/ }],
    }]).endpoints[0];
    assert.equal(ep.mappings[0].target_protocol, 'openai-responses');
});
```

`describe('resolvePlayground')` 追加:

```js
it('别名入口:先解析目标端点再模拟,viaAlias/resolvedTargetPath 输出', () => {
    const localEndpoints = [
        { path: '/real', default_backend: 'glm-b', protocol: 'anthropic-compat',
          mappings: [{ pattern: 'opus', target_backend: 'glm-b', target_model: 'glm-5.3-flash', regex: /opus/ }] },
        { path: '/door', alias_target: '/real', stripPathPrefix: true },
    ];
    const r = admin.resolvePlayground(BACKENDS, localEndpoints, '/door', 'claude-opus-4');
    assert.equal(r.viaAlias, true);
    assert.equal(r.resolvedTargetPath, '/real');
    assert.equal(r.endpoint.path, '/door');
    assert.equal(r.endpoint.protocol, 'anthropic-compat'); // 生效协议取目标端点
    assert.equal(r.matched, true);
    assert.equal(r.pattern, 'opus');
    assert.equal(r.finalModel, 'glm-5.3-flash');
    assert.equal(r.conversionTarget, 'chat');
    const direct = admin.resolvePlayground(BACKENDS, localEndpoints, '/real', 'claude-opus-4');
    assert.equal(direct.viaAlias, false);
    assert.equal(direct.resolvedTargetPath, null);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/admin.test.js`
Expected: FAIL

- [ ] **Step 3: 实现**

`buildSanitizedConfig` endpoints map:在 `path: ep.path,` 后加 `alias_target: ep.alias_target || null,`;mappings map 在 `target_model` 后加 `target_protocol: m.target_protocol || null,`。

`resolvePlayground` 开头:

```js
const entry = ENDPOINTS.find(e => e.path === endpointPath);
if (!entry) return { error: 'ENDPOINT_NOT_FOUND' };
let ep = entry;
let resolvedTargetPath = null;
if (typeof entry.alias_target === 'string') {
    ep = ENDPOINTS.find(e => e.path === entry.alias_target);
    if (!ep) return { error: 'ENDPOINT_NOT_FOUND' }; // 配置期已校验,理论不可达
    resolvedTargetPath = ep.path;
}
```

之后逻辑用 `ep`(映射解析、默认后端、protocol、peak candidates 全取目标);return 对象里 `endpoint: { path: entry.path, protocol: ep.protocol || 'passthrough' }`,并加:

```js
viaAlias: resolvedTargetPath !== null,
resolvedTargetPath,
```

- [ ] **Step 4: 跑测试确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/admin.test.js`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/admin.js tests/unit/admin.test.js
git commit -m "feat(admin): 脱敏视图与 Playground 支持端点别名与映射协议覆盖"
```

---

### Task 8: 管理页前端(别名一键切换、映射协议覆盖下拉、Playground 展示)+ e2e

**Files:**
- Modify: `public/admin.html`(见下方逐点)
- Create: `tests/e2e/specs/admin-alias-protocol.spec.js`

**Interfaces:**
- Consumes: Task 7 的脱敏视图字段(`alias_target`、`target_protocol`、`protocolOverride`、`viaAlias`、`resolvedTargetPath`)。
- Produces(admin.html 内部函数形态,精确):
  - `normalizeEp(e)`:别名(`typeof e.alias_target === 'string' && e.alias_target !== ''`)只返回 5 字段 `{ path, alias_target, stripPathPrefix, inboundBearer, inboundApiKey }`;普通端点返回原结构并加 `alias_target: null`。
  - `normalizeMap(m)`:返回结构加 `target_protocol: isNull(m.target_protocol) ? null : m.target_protocol`。
  - `buildPayload()`:别名行只提交 `{ path, alias_target, stripPathPrefix }` + 凭据三态;普通端点行照旧并带 `alias_target: null`;映射行带 `target_protocol`。
  - Playground DOM 新增 `#pg-alias-row` / `#pg-alias-target`;`renderResolve` 里 `r.viaAlias` 时显示 `经别名 → ${r.resolvedTargetPath}`,否则隐藏;`r.protocolOverride` 非空时协议徽标文案末尾追加 `（映射覆盖）`。
  - `fillEndpointSelect`:别名端点 option 文本 `ep.path + '（别名 → ' + ep.alias_target + '）'`。

**admin.html 逐点改动:**

1. `normalizeMap`(2103-2110)与 `normalizeEp`(2114-2127)按上;`buildPayload`(3177-3210):map 内把 `ep.mappings.map(...)` 抽到非别名分支,映射项加 `target_protocol: m.target_protocol`;别名分支只放 5 字段。
2. 只读卡片 `renderEndpointsRead`(1101-1131)与编辑卡片 `renderEndpointsEdit`(1181-1241):在 badges 之前判别名(`typeof ep.alias_target === 'string' && ep.alias_target !== ''`)走别名分支——badge `别名 → <target>`(`badge-accent`)+ `stripPathPrefix` 时 `剥离前缀` badge;保留 inbound 行;不渲染 protocol/responseModel/default_backend/peak/mappings;编辑分支追加**切换别名目标**下拉(`.alias-flip-select`,`aria-label: '切换别名目标端点 ' + ep.path`):候选 = `working` 中所有非别名其它端点 path(去重,排除自身;当前值不在候选时保底加一项),`flipSel.value = ep.alias_target`,`change` 事件 `working[i].alias_target = flipSel.value; rerender();`;别名分支末尾仍执行 `if (!ft) enableDragReorder(...)` 再 `return`。编辑分支下拉下方放一条 `ctrl-note` 文案「修改指向后点工具栏「保存」生效」。
3. `openEndpointEditor`(2926-2983):path 行后加 `alias_target（别名指向，留空=普通端点）` 下拉(候选 = 全部非别名端点 path + 空值「（非别名）」);把 `aliasSel` 传入 `applyEndpointForm`(2985-3036):若 `aliasSel.value` 非空 → `normalizeEp({ path, alias_target, stripPathPrefix: stripCb.checked, inboundBearer: credOut.inboundBearer, inboundApiKey: credOut.inboundApiKey })` 入列(忽略其余表单项);为空 → 走现有普通端点逻辑(normalizeEp 会带 `alias_target: null`)。路径与别名同值 → `formFail('别名不能指向自身')`。
4. `openMappingEditor`(3038-3101):target_model 行后加 `target_protocol（协议覆盖）` 下拉,选项 `'' = 跟随后端 protocol（默认）` / `openai` / `openai-responses` / `anthropic`;初值 `isNull(m.target_protocol) ? '' : m.target_protocol`;apply 时 `target_protocol: tpSel.value === '' ? null : tpSel.value` 进 `normalizeMap`。
5. 映射表格加协议列:编辑表头数组(1277)变 `['pattern', '→ target_backend', '→ target_model', '协议覆盖', '操作']`,行内 ops 前加 `<td class="mono">`(值 `isNull(m.target_protocol) ? '-' : m.target_protocol`);只读 `buildMappings`(1052-1087)表头与行同步加一列(同样 `-` 兜底)。
6. Playground:模态 HTML(`#pg-result` 内 `pg-backend` 行后)加

```html
<div id="pg-alias-row" class="pg-row hidden">
    <span class="pg-label">别名指向</span>
    <span id="pg-alias-target" class="mono"></span>
</div>
```

   在 `pgBackend` 等 DOM 引用旁加 `var pgAliasRow = document.getElementById('pg-alias-row'); var pgAliasTarget = document.getElementById('pg-alias-target');`;`renderResolve`(1355-1398) 在 `pgBackend` 块后按接口约定渲染别名行;协议徽标文本拼 `（映射覆盖）` 后缀;`fillEndpointSelect`(1333-1341) 别名 option 文案。

**e2e spec(新文件 `tests/e2e/specs/admin-alias-protocol.spec.js`)**——`test.describe.configure({ mode: 'serial' })`,沿用 `tests/e2e/helpers/ui.js` 的 `loginAndSudo(page, creds)` 与 `tests/e2e/specs/admin-console.spec.js` 的选择器约定;用例结束时**删除自己新建的端点并保存**,使 `#pg-endpoint option` 数量回到基线(后续 `admin-console.spec.js:242` 断言 option 数为 4,不能被污染):

1. `新建别名端点并一键切换指向`:登录+提权 → `#ep-add` → `#edit-form input[placeholder="/api/v1"]` 填 `/e2e-alias` → `alias_target` 行下拉选 `/mock/anthropic` → 提交 → 卡片可见 `别名 → /mock/anthropic` → `#ep-save` → `#save-ok` 含 `已保存`。
2. `Playground 经别名显示委托链`:开 `#btn-playground` → `#pg-endpoint` 选 `/e2e-alias`(option 文本含 `别名 → /mock/anthropic`)→ `#pg-model` 填 `claude-x` → `#pg-resolve` → `#pg-alias-row` 可见且 `#pg-alias-target` 含 `/mock/anthropic` → `#pg-proto-badge` 文本含 `Anthropic → OpenAI Chat 协议转换`。
3. `卡片下拉切换指向并保存`:卡片内 `.alias-flip-select` 选 `/mock/v1` → `#ep-save` → 卡片 badge 变 `别名 → /mock/v1` → Playground 解析该端点 → `#pg-alias-target` 含 `/mock/v1`、徽标为 `直连透传`。
4. `编辑器新建带协议覆盖的映射 + Playground 映射覆盖徽标`:新建普通端点 `/e2e-resp`(protocol 选 `anthropic-compat`,default_backend 选 `mock`)→ 添加映射 pattern `^gpt-resp`、target_backend `mock`、协议覆盖下拉选 `openai-responses` → 保存 → Playground 选 `/e2e-resp` 模型 `gpt-resp-1` → `#pg-proto-badge` 文本含 `Anthropic → OpenAI Responses 协议转换` 且含 `（映射覆盖）`。
5. `清理`:对 `/e2e-alias` 与 `/e2e-resp` 卡片点 `删除` → `#confirm-ok` 确认 → `#ep-save` → 断言端点列表不再含这两个 path。

- [ ] **Step 1: 改 `public/admin.html`(按逐点清单)**

- [ ] **Step 2: 静态校验 + 语法**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/admin.test.js`
Expected: PASS(含 admin.html 内联脚本语法、id 存在唯一、XSS 护栏)

- [ ] **Step 3: 写 e2e spec 并实跑**

Run: `cd tests/e2e && bunx playwright test specs/admin-alias-protocol.spec.js --reporter=list`
Expected: 5 用例全 PASS;再跑 `cd tests/e2e && bunx playwright test --reporter=list` 确认全套 e2e 绿(尤其 `admin-console.spec.js` 的 option 计数断言)。

- [ ] **Step 4: 提交**

```bash
git add public/admin.html tests/e2e/specs/admin-alias-protocol.spec.js
git commit -m "feat(admin): 管理页别名一键切换与映射协议覆盖编辑"
```

---

### Task 9: 文档——README 与 env 示例

**Files:**
- Modify: `README.md`(端点字段/协议转换两节、测试目录表)、`impersonator.env.example`(ENDPOINTS 段与 mappings 示例)
- 若 `README.en.md` 存在对应段落则同步(检查其结构,不强行全文翻译)

**内容(必须覆盖):**
- 端点 `alias_target`:语义(薄指针、目标必须是非别名端点、禁止链/环)、可配字段(仅 path/alias_target/stripPathPrefix/inboundBearer/inboundApiKey,其余继承目标)、鉴权自治(不配 = 免鉴权,安全提示)、高峰窗口与目标共享、运行时改指向两法(改 ENDPOINTS_FILE+reload、管理页卡片下拉+保存)、日志/抓包标注(`resolvedAliasTarget`)。
- 映射 `target_protocol`:取值 `openai`/`responses`(归一 `openai-responses`)/`anthropic`(不转换直传);优先级 映射 > 后端 protocol;仅 anthropic-compat 端点生效。
- 行为修复:映射缺 `target_backend` 现回退 `default_backend`(原为必 502);无 `default_backend` 仍 502。
- `impersonator.env.example`:ENDPOINTS 示例加别名条目(含注释列举可配字段与继承规则)与带 `target_protocol` 的 mappings 示例;README 测试目录表补 `tests/integration/mapping-protocol-override-integration.test.js`、`tests/integration/alias-integration.test.js` 两行(格式对齐既有行)。

- [ ] **Step 1: 更新 `README.md`、`impersonator.env.example`(及必要时 `README.en.md`)**
- [ ] **Step 2: 提交**

```bash
git add README.md impersonator.env.example
git commit -m "docs: 端点别名与映射级协议覆盖配置说明"
```

---

### Task 10: 全量收尾验证

- [ ] **Step 1: 跑全量单元+集成**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit tests/integration`
Expected: 全 PASS(记录用例总数)

- [ ] **Step 2: 实跑 e2e**

Run: `cd tests/e2e && bunx playwright test --reporter=list`
Expected: 全 PASS

- [ ] **Step 3: 对照 Spec 的自查清单**(逐条核对并修掉遗漏)

1. 别名字段/校验/委托/观测归属(Spec §1 与设计者自定 1-4、10-11)全部有实现与测试。
2. `target_protocol` 归一/校验/决策/三处调用(1415 映射盲)/Playground 字段与前端展示。
3. 缺 `target_backend` 回退(两处口径)与测试;行为修复写入 README。
4. 管理页:别名 badge/下拉切换/编辑器/映射编辑器协议下拉/表格列/Playground 别名行与覆盖徽标;e2e 覆盖且有清理。
5. 文档与 env 示例更新;README 测试表补行;`git status` 干净、无未提交垃圾文件。

- [ ] **Step 4: 最终提交(如有收尾修改,拆成原子提交)**
