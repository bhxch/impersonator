# 端点与映射禁用(disabled)实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给端点与映射加持久化布尔字段 `disabled`：禁用端点命中即 404 `Endpoint disabled` 且不向后匹配，禁用映射解析时跳过；reload/保存链生效，管理页展示并修改禁用状态。

**Architecture:** `disabled` 随端点/映射进配置快照（env `ENDPOINTS` 与 `ENDPOINTS_FILE` 同一路径）；校验在 `buildConfig`，白名单在 `endpoints-store`，运行期在路由命中点与 `resolveMapping` 读取；管理页复用现有工作副本 + PUT 保存链与 reload 链，新增徽标、切换按钮、编辑器复选框与 Playground 提示。

**Tech Stack:** CommonJS JavaScript(零依赖), Node ≥22.15 / Bun ≥1.5, `node:test` via `bun test`; 管理页 `public/admin.html` 单文件内联脚本; e2e 用 Playwright(`tests/e2e`)。

**Spec:** `docs/superpowers/specs/2026-12-27-endpoint-mapping-disable-design.md`（已批准；实施以它为准，本计划给出代码级落点）

## Global Constraints

- 跑测试一律带 `TZ=Asia/Shanghai`（如 `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/reload.test.js`）。
- `src/` 零外部依赖、CommonJS；服务入口 `bun src/impersonator.js`。
- 配置校验失败一律在 `buildConfig` 内 `throw Error`（fail-closed：启动退出 / reload 保旧 / PUT 400）；错误文案中文、含 `端点 [path]`（映射含 `映射 [pattern]`）上下文。
- `disabled` 只接受布尔值（缺省合法 = 启用）；`false` 合法。
- `public/admin.html`：内联脚本语法合法；`getElementById` 引用的 id 存在且唯一；禁止 `innerHTML/outerHTML/insertAdjacentHTML/document.write/eval`；禁止外部资源（`tests/unit/admin.test.js` 静态校验会拦）。
- 字段同步清单：端点 `disabled` 同步 `EP_FIELDS`、`config.js` 校验、`buildSanitizedConfig`、`normalizeEp`、`buildPayload`、端点编辑器；映射 `disabled` 同步 `MAP_FIELDS`、`config.js` 校验、`buildSanitizedConfig`、`normalizeMap`、`buildPayload`、映射编辑器。
- 提交符合 Conventional Commits，一次提交一件事；只提交源码/测试/文档，`git add` 逐文件确认。
- 注释/文档中文，风格对齐既有代码。

## Review Focus

1. `disabled` 在任一序列化/往返环节丢失：`reshapeWhitelist` 落盘、`buildSanitizedConfig` 回显、`normalizeEp`/`normalizeMap` 与 `buildPayload`、编辑器「应用」覆盖重置、批量/复制操作——一次无关保存不得把禁用状态抹掉（Task 1 单测、Task 4 PUT 集成、Task 5 e2e 钉住）。
2. 禁用端点鉴权优先级与不向后匹配：凭据不符的请求不算命中（401 或沿用现有后续端点选择），带正确凭据命中禁用端点即 404，且前缀重叠的后继端点不得接手流量（Task 2 集成钉住）。
3. 全部映射被禁用的 passthrough 端点：`hasMappings` 只看启用映射，非法 JSON 走无 mappings 快路径透传上游而非网关 400（Task 2 集成钉住）。
4. 别名组合：别名自身禁用与目标端点禁用都 404；目标禁用时别名卡片显示 `目标端点已禁用`，别名卡片切换按钮只操作自身字段（Task 2 集成、Task 6 e2e 钉住）。
5. 禁用绑定的高峰语义：`buildPeakBindings` 不列出禁用端点/映射，`once` 赦免 404，且 `GET config` 的 `liveKeys` 惰性清理会删除其既有 `peakExempts`（含 `until` 预授），重新启用不自动恢复（Task 3 单测/集成、Task 4 集成钉住）。

---

### Task 1: `disabled` 字段校验、落盘白名单与脱敏回显

**Files:**
- Modify: `src/config.js:228` 前（端点校验）、`src/config.js:327` 映射循环内
- Modify: `src/endpoints-store.js:10-12`
- Modify: `src/admin.js:183`（`buildSanitizedConfig`）
- Test: `tests/unit/reload.test.js`、`tests/unit/endpoints-store.test.js`、`tests/unit/admin.test.js`

**Interfaces:**
- Produces: 配置接受 `ep.disabled?: boolean`、`m.disabled?: boolean`（缺省保持缺省、不物化默认）；非布尔抛 `端点 [<path>] disabled 须为布尔值` / `端点 [<path>] 映射 [<pattern>] disabled 须为布尔值`。
- Produces: `EP_FIELDS` 末尾含 `'disabled'`；`MAP_FIELDS` 末尾含 `'disabled'`。
- Produces: `buildSanitizedConfig(...).endpoints[*].disabled: boolean`、`.mappings[*].disabled: boolean`（恒 `!!` 布尔）。

- [x] **Step 1: 写失败测试**

`tests/unit/reload.test.js` 的 `describe('buildConfig')` 内追加:

```js
it('端点/映射 disabled 字段:布尔通过、缺省不物化、非布尔拒载、禁用项仍校验', () => {
    const cfg = config.buildConfig({
        BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
        ENDPOINTS: JSON.stringify([
            { path: '/x', default_backend: 'api', disabled: true, mappings: [
                { pattern: 'a', target_backend: 'api', disabled: false },
                { pattern: 'b', target_backend: 'api', disabled: true },
            ] },
            { path: '/y', default_backend: 'api', mappings: [{ pattern: 'p', target_backend: 'api' }] },
            { path: '/z', alias_target: '/x', disabled: true },
        ]),
    });
    assert.equal(cfg.endpoints[0].disabled, true);
    assert.equal(cfg.endpoints[0].mappings[0].disabled, false);
    assert.equal(cfg.endpoints[0].mappings[1].disabled, true);
    assert.ok(!('disabled' in cfg.endpoints[1]), '缺省不得物化 disabled');
    assert.ok(!('disabled' in cfg.endpoints[1].mappings[0]));
    assert.equal(cfg.endpoints[2].disabled, true, '别名端点允许 disabled');
    const base = { BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }) };
    for (const bad of ['true', 1, null, {}]) {
        assert.throws(() => config.buildConfig({ ...base, ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', disabled: bad }]) }),
            (e) => e.message === '端点 [/x] disabled 须为布尔值');
        assert.throws(() => config.buildConfig({ ...base, ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', mappings: [{ pattern: 'p', target_backend: 'api', disabled: bad }] }]) }),
            (e) => e.message === '端点 [/x] 映射 [p] disabled 须为布尔值');
    }
    assert.throws(() => config.buildConfig({ ...base, ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', mappings: [{ pattern: '(', disabled: true }] }]) }), /正则编译失败/);
    assert.throws(() => config.buildConfig({ ...base, ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', mappings: [{ pattern: 'p', target_backend: 'missing', disabled: true }] }]) }), /未定义的后端 \[missing\]/);
});
```

`tests/unit/endpoints-store.test.js`:
- 第一个 `reshapeWhitelist` 用例输入端点加 `disabled: true`、映射加 `disabled: false`；端点 sorted keys 期望追加 `'disabled'`；映射精确键序期望改为 `['pattern','target_backend','target_model','target_protocol','peak','disabled']`；追加断言 `out[0].disabled === true`、`out[0].mappings[0].disabled === false`。
- 第二个（别名）用例输入加 `disabled: true`；sorted keys 期望追加 `'disabled'`；断言 `out[0].disabled === true`。
- 「透传 peak」用例两处 sorted keys 期望各追加 `'disabled'`（映射 sorted keys 追加 `'disabled'`）。

`tests/unit/admin.test.js`:
- `buildSanitizedConfig` 的「端点字段与 mappings 明文展示」用例：映射期望对象追加 `disabled: false`。
- 新增用例:

```js
it('disabled 字段按布尔回显（缺省 false、true 原样）', () => {
    const eps = [
        { path: '/off', protocol: 'passthrough', disabled: true, mappings: [{ pattern: 'p', disabled: true, regex: /p/ }] },
        { path: '/on', protocol: 'passthrough' },
    ];
    const out = admin.buildSanitizedConfig(BACKENDS, eps).endpoints;
    assert.equal(out[0].disabled, true);
    assert.equal(out[0].mappings[0].disabled, true);
    assert.equal(out[1].disabled, false);
});
```

- [x] **Step 2: 跑测试确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/reload.test.js tests/unit/endpoints-store.test.js tests/unit/admin.test.js`
Expected: FAIL（`disabled` 未被校验/白名单/回显）

- [x] **Step 3: 实现**

`src/config.js`：
- 在别名校验段之前（`const isAlias = ...` 之前）加入端点校验:

```js
endpoints.forEach(ep => {
    if (ep.disabled !== undefined && typeof ep.disabled !== 'boolean') {
        throw new Error(`端点 [${ep.path}] disabled 须为布尔值`);
    }
});
```

- 映射校验放在既有 `endpoints.forEach(ep => { if (ep.mappings) { ep.mappings.forEach(m => { ...` 循环开头（`m._peak = parsePeakConfig(...)` 之前）:

```js
if (m.disabled !== undefined && typeof m.disabled !== 'boolean') {
    throw new Error(`端点 [${ep.path}] 映射 [${m.pattern}] disabled 须为布尔值`);
}
```

- `src/endpoints-store.js`：`EP_FIELDS` 末尾追加 `'disabled'`，`MAP_FIELDS` 末尾追加 `'disabled'`。
- `src/admin.js` `buildSanitizedConfig`：端点输出对象加 `disabled: !!ep.disabled`；映射输出对象加 `disabled: !!m.disabled`。

- [x] **Step 4: 跑测试确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/reload.test.js tests/unit/endpoints-store.test.js tests/unit/admin.test.js`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git add src/config.js src/endpoints-store.js src/admin.js tests/unit/reload.test.js tests/unit/endpoints-store.test.js tests/unit/admin.test.js
git commit -m "feat(config): 端点与映射新增 disabled 字段校验与白名单回显"
```

---

### Task 2: 代理路由禁用拒答与映射解析跳过

**Files:**
- Modify: `src/impersonator.js:1400-1433`（端点选中后的禁用检查）、`src/impersonator.js:1444`（`hasMappings`）
- Modify: `src/admin.js:141`（`resolveMapping`）
- Test: `tests/unit/admin.test.js`、`Create: tests/integration/disable-integration.test.js`

**Interfaces:**
- Consumes: Task 1 的 `ep.disabled` / `m.disabled` 布尔语义。
- Produces: 路由选中 `entryEndpoint` 且 `entryEndpoint.disabled === true` → `404` + `{"error":"Endpoint disabled"}`；别名解析后目标 `endpoint.disabled === true` → 同款 404。
- Produces: `resolveMapping(endpoint, modelName)` 跳过 truthy `disabled` 的映射，继续匹配后续启用映射。
- Produces: 新集成测试文件 `tests/integration/disable-integration.test.js` 的夹具（后续 Task 3/4 复用），端口段 `PORT_BASE = 29899`。

- [x] **Step 1: 写失败测试**

`tests/unit/admin.test.js` 新 `describe('resolveMapping')`:

```js
describe('resolveMapping', () => {
    it('跳过 disabled 映射，继续命中后续启用映射；无启用命中返回 null', () => {
        const ep = { mappings: [
            { pattern: '^m-', disabled: true, regex: /^m-/ },
            { pattern: 'm', target_model: 'second', regex: /m/ },
            { pattern: '^gone$', disabled: true, regex: /^gone$/ },
        ] };
        assert.equal(admin.resolveMapping(ep, 'm-1').target_model, 'second');
        assert.equal(admin.resolveMapping(ep, 'gone'), null);
    });
});
```

新建 `tests/integration/disable-integration.test.js`（文件头注释覆盖范围与确切运行命令 `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/disable-integration.test.js`；脚手架仿 `tests/integration/alias-integration.test.js`：`h.startMockUpstream([{ method: 'POST', pathPrefix: '/v1/chat/completions', body: CHAT_OK }])`、`h.startService({ mock, portBase: 29899, label: 'disable-integration', backends: { up: { target: mock.baseUrl, protocol: 'openai' } }, env: { ENDPOINTS_FILE: epFile, ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS } })`、`h.login/h.sudo` 得 `ck.both`、`writeEndpoints` 写 `{ endpoints, backendPeaks: {} }`、`post(p, model, headers)`、`lastUpstream`、`adminFetch`）：

```js
const PEAK_ALL_DAY = { tz: 'UTC', spillMin: 0, windows: [
    { start: '00:00', end: '12:00' }, { start: '12:00', end: '00:00' },
] };
const initialEndpoints = () => [
    { path: '/off', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', disabled: true },
    { path: '/off/vip', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up' },
    { path: '/auth-off', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', disabled: true, inboundApiKey: 'off-key-12345678' },
    { path: '/on', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', mappings: [
        { pattern: '^gone$', target_backend: 'up', target_model: 'never', disabled: true, peak: PEAK_ALL_DAY },
        { pattern: '^m-1', target_backend: 'up', target_model: 'first', disabled: true },
        { pattern: '^m-', target_backend: 'up', target_model: 'second' },
    ] },
    { path: '/door-off', alias_target: '/on', stripPathPrefix: true, disabled: true },
    { path: '/blocked', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', disabled: true },
    { path: '/via', alias_target: '/blocked', stripPathPrefix: true },
    { path: '/alloff', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', mappings: [
        { pattern: '^x', target_backend: 'up', target_model: 'never', disabled: true },
    ] },
    { path: '/peak-off', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', disabled: true,
      peak: PEAK_ALL_DAY, mappings: [{ pattern: '^p', target_backend: 'up', peak: PEAK_ALL_DAY }] },
    { path: '/peak-live', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', peak: PEAK_ALL_DAY },
];
```

同文件先加以下用例：

```js
it('禁用端点 404 Endpoint disabled：不向后匹配前缀重叠端点、不打上游', async () => {
    mock.reset();
    const r = await post('/off/v1/chat/completions', 'm');
    assert.equal(r.status, 404);
    assert.deepEqual(await r.json(), { error: 'Endpoint disabled' });
    assert.equal(mock.requests().length, 0, '不得承接给 /off/vip 或打到上游');
});

it('鉴权先于禁用判定：无凭据 401，带正确凭据命中后 404 Endpoint disabled', async () => {
    mock.reset();
    const noKey = await post('/auth-off/v1/chat/completions', 'm');
    assert.equal(noKey.status, 401);
    await noKey.text();
    const ok = await post('/auth-off/v1/chat/completions', 'm', { 'x-api-key': 'off-key-12345678' });
    assert.equal(ok.status, 404);
    assert.deepEqual(await ok.json(), { error: 'Endpoint disabled' });
    assert.equal(mock.requests().length, 0);
});

it('禁用映射跳过：命中后续映射 / 全部不中兜底 default_backend；mapping 级 peak 不触发', async () => {
    mock.reset();
    const hit = await post('/on/v1/chat/completions', 'm-1-hit');
    assert.equal(hit.status, 200);
    await hit.text();
    assert.equal(JSON.parse(lastUpstream().body).model, 'second');
    const gone = await post('/on/v1/chat/completions', 'gone');
    assert.equal(gone.status, 200, '禁用映射的全天 peak 不得触发 429');
    await gone.text();
    assert.equal(JSON.parse(lastUpstream().body).model, 'gone', '禁用映射不改写模型名，回退 default_backend');
});

it('全映射禁用等价无 mappings：非法 JSON 走快路径透传上游（不 400）', async () => {
    mock.reset();
    const r = await fetch(svc.baseUrl + '/alloff/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad',
    });
    assert.equal(r.status, 200);
    await r.text();
    assert.equal(lastUpstream().body, '{bad');
});

it('别名自身禁用与别名目标禁用均 404 Endpoint disabled', async () => {
    mock.reset();
    for (const p of ['/door-off', '/blocked', '/via']) {
        const r = await post(p + '/v1/chat/completions', 'm');
        assert.equal(r.status, 404, p);
        assert.deepEqual(await r.json(), { error: 'Endpoint disabled' }, p);
    }
    assert.equal(mock.requests().length, 0);
});
```

- [x] **Step 2: 跑测试确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/admin.test.js tests/integration/disable-integration.test.js`
Expected: FAIL（目前禁用端点会照常转发/落向后继端点；禁用映射仍被命中）

- [x] **Step 3: 实现**

`src/impersonator.js`：
- 在 `if (!entryEndpoint) { ... return; }` 之后、别名解析注释之前加:

```js
    if (entryEndpoint.disabled === true) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Endpoint disabled' }));
        return;
    }
```

- 在别名解析 `if (typeof entryEndpoint.alias_target === 'string') { ... }` 块之后加（普通端点已在上面拦截，此检查覆盖目标端点禁用；别名自身禁用仍由上一处拦截）:

```js
    if (endpoint.disabled === true) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Endpoint disabled' }));
        return;
    }
```

- `hasMappings` 改为: `const hasMappings = Array.isArray(endpoint.mappings) && endpoint.mappings.some(m => !m.disabled);`
- `src/admin.js` `resolveMapping` 循环首行加 `if (m.disabled) continue;`。

- [x] **Step 4: 跑测试确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/admin.test.js tests/integration/disable-integration.test.js`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git add src/impersonator.js src/admin.js tests/unit/admin.test.js tests/integration/disable-integration.test.js
git commit -m "feat(proxy): 禁用端点拒答与禁用映射跳过解析"
```

---

### Task 3: Playground、高峰绑定与赦免查找的禁用口径

**Files:**
- Modify: `src/admin.js:230`（`buildPeakBindings`）、`src/admin.js:285`（`resolvePlayground`）
- Modify: `src/impersonator.js:404`（`findBindingPeak`）、`src/impersonator.js:842`（`/_admin/api/resolve` 404 映射）
- Test: `tests/unit/admin.test.js`、`tests/integration/disable-integration.test.js`

**Interfaces:**
- Consumes: Task 1/2 的 `disabled` 字段语义与 `resolveMapping` 跳过行为。
- Produces: `resolvePlayground` 对禁用入口或禁用别名目标返回 `{ error: 'ENDPOINT_DISABLED' }`；`/_admin/api/resolve` 对 `ENDPOINT_DISABLED` 返回 404。
- Produces: `buildPeakBindings` 跳过禁用端点（含其所有映射 peak）与禁用映射；`findBindingPeak` 对禁用端点/映射返回 null。

- [x] **Step 1: 写失败测试**

`tests/unit/admin.test.js`：
- `describe('resolvePlayground')` 内追:

```js
it('禁用端点与别名目标禁用返回 ENDPOINT_DISABLED；禁用映射跳过', () => {
    const eps = [
        { path: '/off', default_backend: 'glm-b', disabled: true, mappings: [] },
        { path: '/blocked', default_backend: 'glm-b', disabled: true, mappings: [] },
        { path: '/via', alias_target: '/blocked' },
        { path: '/m', default_backend: 'glm-b', protocol: 'passthrough', mappings: [
            { pattern: 'opus', disabled: true, target_backend: 'ds-b', target_model: 'never', regex: /opus/ },
            { pattern: 'sonnet', target_backend: 'ds-b', target_model: 'hit', regex: /sonnet/ },
        ] },
    ];
    assert.deepEqual(admin.resolvePlayground(BACKENDS, eps, '/off', 'x'), { error: 'ENDPOINT_DISABLED' });
    assert.deepEqual(admin.resolvePlayground(BACKENDS, eps, '/via', 'x'), { error: 'ENDPOINT_DISABLED' });
    const skipped = admin.resolvePlayground(BACKENDS, eps, '/m', 'opus');
    assert.equal(skipped.matched, false);
    assert.equal(skipped.targetBackendId, 'glm-b');
    assert.equal(skipped.finalModel, 'opus');
    const next = admin.resolvePlayground(BACKENDS, eps, '/m', 'sonnet');
    assert.equal(next.matched, true);
    assert.equal(next.finalModel, 'hit');
});
```

- `describe('buildPeakBindings')` 内追:

```js
it('禁用端点/映射不列入高峰绑定', () => {
    const endpoints = [
        { path: '/off', disabled: true, default_backend: 'glm-b', _peak: PEAK_NULL_TZ,
          mappings: [{ pattern: 'p', regex: /p/, _peak: PEAK_NULL_TZ }] },
        { path: '/on', default_backend: 'glm-b', _peak: PEAK_NULL_TZ, mappings: [
            { pattern: 'off', disabled: true, regex: /off/, _peak: PEAK_NULL_TZ },
            { pattern: 'live', regex: /live/, _peak: PEAK_NULL_TZ },
        ] },
    ];
    const out = admin.buildPeakBindings(
        { 'glm-b': { target: 'x', protocol: 'openai', _peak: null } }, endpoints, 'env', null, () => 0, true);
    assert.deepEqual(out.map(e => [e.level, e.label]), [['endpoint', '/on'], ['mapping', '/on :: live']]);
});
```

`tests/integration/disable-integration.test.js` 追加（`const peakMod = require('../../src/peak');`）:

```js
it('resolve：禁用端点/别名目标禁用返回 404 ENDPOINT_DISABLED；禁用映射按跳过结果渲染', async () => {
    const off = await adminFetch('POST', '/_admin/api/resolve', { endpointPath: '/blocked', model: 'x' });
    assert.equal(off.status, 404);
    assert.deepEqual(await off.json(), { error: 'ENDPOINT_DISABLED' });
    const via = await adminFetch('POST', '/_admin/api/resolve', { endpointPath: '/via', model: 'x' });
    assert.equal(via.status, 404);
    assert.deepEqual(await via.json(), { error: 'ENDPOINT_DISABLED' });
    const skipped = await adminFetch('POST', '/_admin/api/resolve', { endpointPath: '/on', model: 'gone' });
    assert.equal(skipped.status, 200);
    const sj = await skipped.json();
    assert.equal(sj.matched, false);
    assert.equal(sj.finalModel, 'gone');
    assert.equal(sj.targetBackendId, 'up');
    const hit = await adminFetch('POST', '/_admin/api/resolve', { endpointPath: '/on', model: 'm-1-hit' });
    assert.equal(hit.status, 200);
    const hj = await hit.json();
    assert.equal(hj.matched, true);
    assert.equal(hj.pattern, '^m-');
    assert.equal(hj.finalModel, 'second');
});

it('peak.bindings 不列禁用端点/映射；禁用绑定 once 赦免 404', async () => {
    const cfg = await (await adminFetch('GET', '/_admin/api/config')).json();
    const keys = cfg.peak.bindings.map(b => b.key);
    assert.ok(!keys.includes(peakMod.bindingKey('endpoint', '/peak-off')));
    assert.ok(!keys.includes(peakMod.bindingKey('mapping', '/peak-off', '^p')));
    assert.ok(!keys.includes(peakMod.bindingKey('mapping', '/on', '^gone$')));
    assert.ok(keys.includes(peakMod.bindingKey('endpoint', '/peak-live')));
    const ex = await adminFetch('POST', '/_admin/api/peak/exempt', {
        level: 'endpoint', key: peakMod.bindingKey('endpoint', '/peak-off'), mode: 'once',
    });
    assert.equal(ex.status, 404);
    assert.deepEqual(await ex.json(), { error: '未找到该绑定的高峰配置' });
});
```

- [x] **Step 2: 跑测试确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/admin.test.js tests/integration/disable-integration.test.js`
Expected: FAIL（resolvePlayground 不返回 ENDPOINT_DISABLED；禁用绑定仍出现在 peak.bindings；resolve API 非 404）

- [x] **Step 3: 实现**

`src/admin.js`：
- `buildPeakBindings` 的 `for (const ep of ENDPOINTS)` 内首行加 `if (ep.disabled) continue;`；内层 `for (const m of ep.mappings || [])` 内首行加 `if (m.disabled) continue;`（同时跳过禁用端点的全部映射 peak）。
- `resolvePlayground`：`const entry = ENDPOINTS.find(...)` 与缺失判断之后加 `if (entry.disabled) return { error: 'ENDPOINT_DISABLED' };`；别名解析目标 `if (!ep) return { error: 'ENDPOINT_NOT_FOUND' };` 之后加 `if (ep.disabled) return { error: 'ENDPOINT_DISABLED' };`（`resolvedTargetPath = ep.path;` 位置可保持在其后/前，错误路径不返回它）。

`src/impersonator.js`：
- `findBindingPeak` 的 `for (const ep of cfg.endpoints)` 循环首行加 `if (ep.disabled) continue;`；内层 `for (const m of ep.mappings || [])` 首行加 `if (m.disabled) continue;`。
- `/_admin/api/resolve` 的 404 分支改为:

```js
if (result.error === 'ENDPOINT_NOT_FOUND' || result.error === 'ENDPOINT_DISABLED') return adminJson(res, 404, result);
```

- [x] **Step 4: 跑测试确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/admin.test.js tests/integration/disable-integration.test.js`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git add src/admin.js src/impersonator.js tests/unit/admin.test.js tests/integration/disable-integration.test.js
git commit -m "feat(admin): Playground 与高峰绑定按禁用口径处理"
```

---

### Task 4: 禁用状态审计日志、reload（API/SIGHUP/PUT）与赦免清理回归

**Files:**
- Modify: `src/impersonator.js:181-210`（`applyNewConfig` 审计 diff）
- Test: `tests/integration/disable-integration.test.js`

**Interfaces:**
- Consumes: Task 1-3 全部运行期口径。
- Produces: reload 生效时若有禁用状态变化，输出一行审计日志 `禁用状态变更: <item>[, <item>...]`；item 格式：
  - 端点：`端点 <path> <启用|禁用>-><启用|禁用>`
  - 映射：`映射 <path> :: <pattern> <启用|禁用>-><启用|禁用>`
  - 仅比较新旧两边都存在的端点 path；映射按 `(端点 path, pattern)` 配对（重复 pattern 按出现次序一一配对）。

- [x] **Step 1: 写失败测试**

在 `tests/integration/disable-integration.test.js` 追加（每个改写文件用例在 `finally` 写回 `initialEndpoints()` 并 `POST /_admin/api/endpoints/reload` 恢复）：

```js
const cfgJson = async () => (await adminFetch('GET', '/_admin/api/config')).json();
const reload = async () => {
    const r = await adminFetch('POST', '/_admin/api/endpoints/reload');
    assert.equal(r.status, 200);
    await r.text();
};

it('reload API：文件改 disabled 即时生效并审计日志；非法类型 500 保旧', async () => {
    try {
        writeEndpoints(initialEndpoints().map(ep => ep.path === '/on' ? { ...ep, disabled: true } : ep));
        await reload();
        await h.waitFor(() => {
            if (!svc.stdout().includes('禁用状态变更: 端点 /on 启用->禁用')) throw new Error('尚无端点禁用审计日志');
        }, 5000, '端点禁用审计日志');
        const off = await post('/on/v1/chat/completions', 'm');
        assert.equal(off.status, 404);
        assert.deepEqual(await off.json(), { error: 'Endpoint disabled' });

        writeEndpoints(initialEndpoints().map(ep => ep.path === '/on'
            ? { ...ep, mappings: ep.mappings.map(m => m.pattern === '^gone$' ? { ...m, disabled: false } : m) } : ep));
        await reload();
        await h.waitFor(() => {
            if (!svc.stdout().includes('禁用状态变更: 映射 /on :: ^gone$ 禁用->启用')) throw new Error('尚无映射启用审计日志');
        }, 5000, '映射启用审计日志');
        const enabled = await post('/on/v1/chat/completions', 'gone');
        assert.equal(enabled.status, 200);
        await enabled.text();
        assert.equal(JSON.parse(lastUpstream().body).model, 'never', '启用后的映射生效');

        writeEndpoints(initialEndpoints().map(ep => ep.path === '/on' ? { ...ep, disabled: 'yes' } : ep));
        const bad = await adminFetch('POST', '/_admin/api/endpoints/reload');
        assert.equal(bad.status, 500);
        assert.match((await bad.json()).error, /端点 \[\/on\] disabled 须为布尔值/);
        const still = await post('/on/v1/chat/completions', 'm');
        assert.equal(still.status, 200, 'reload 失败保旧配置');
        await still.text();
    } finally {
        writeEndpoints(initialEndpoints());
        await reload();
    }
});

it('SIGHUP：文件改 disabled 即时生效', async () => {
    try {
        writeEndpoints(initialEndpoints().map(ep => ep.path === '/on' ? { ...ep, disabled: true } : ep));
        process.kill(svc.child.pid, 'SIGHUP');
        await h.waitFor(async () => {
            const r = await post('/on/v1/chat/completions', 'm');
            await r.text();
            if (r.status !== 404) throw new Error('status ' + r.status);
        }, 5000, 'SIGHUP 禁用生效');
    } finally {
        writeEndpoints(initialEndpoints());
        process.kill(svc.child.pid, 'SIGHUP');
        await h.waitFor(async () => {
            const r = await post('/on/v1/chat/completions', 'm');
            await r.text();
            if (r.status !== 200) throw new Error('status ' + r.status);
        }, 5000, 'SIGHUP 恢复');
    }
});

it('PUT 保存链：disabled 落盘、回显、生效并可逆', async () => {
    try {
        const cfg = await cfgJson();
        const eps = initialEndpoints().map(ep => ep.path === '/on' ? { ...ep, disabled: true } : ep);
        const put = await adminFetch('PUT', '/_admin/api/endpoints', { rev: cfg.rev, endpoints: eps, backendPeaks: {} });
        assert.equal(put.status, 200);
        await put.text();
        const cfg2 = await cfgJson();
        const on = cfg2.endpoints.find(e => e.path === '/on');
        assert.equal(on.disabled, true);
        assert.equal(on.mappings.find(m => m.pattern === '^gone$').disabled, true);
        const file = JSON.parse(fs.readFileSync(epFile, 'utf8'));
        assert.equal(file.endpoints.find(e => e.path === '/on').disabled, true, '落盘保留 disabled');
        const off = await post('/on/v1/chat/completions', 'm');
        assert.equal(off.status, 404);
        await off.text();
    } finally {
        const cfg = await cfgJson();
        const put = await adminFetch('PUT', '/_admin/api/endpoints', {
            rev: cfg.rev, endpoints: initialEndpoints(), backendPeaks: {},
        });
        assert.equal(put.status, 200);
        await put.text();
    }
});

it('禁用带 peak 的端点后：绑定消失且既有赦免被 liveKeys 清理，重新启用不恢复', async () => {
    const key = peakMod.bindingKey('endpoint', '/peak-live');
    const until = Date.now() + 60000;
    const ex = await adminFetch('POST', '/_admin/api/peak/exempt', { level: 'endpoint', key, mode: 'until', until });
    assert.equal(ex.status, 200);
    await ex.text();
    assert.ok((await cfgJson()).peak.bindings.find(b => b.key === key).exemptUntil > 0);
    try {
        writeEndpoints(initialEndpoints().map(ep => ep.path === '/peak-live' ? { ...ep, disabled: true } : ep));
        await reload();
        const cfgOff = await cfgJson(); // GET config 触发 liveKeys 惰性清理
        assert.ok(!cfgOff.peak.bindings.some(b => b.key === key), '禁用后绑定不列出');
        writeEndpoints(initialEndpoints());
        await reload();
        const cfgOn = await cfgJson();
        const back = cfgOn.peak.bindings.find(b => b.key === key);
        assert.ok(back, '重新启用后绑定恢复');
        assert.equal(back.exemptUntil, 0, '禁用期间赦免已被清理，不自动恢复');
    } finally {
        writeEndpoints(initialEndpoints());
        await reload();
    }
});
```

- [x] **Step 2: 跑测试确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/disable-integration.test.js`
Expected: FAIL（无 `禁用状态变更` 日志；其余 reload/PUT/清理行为此时应已可通过）

- [x] **Step 3: 实现**

`src/impersonator.js` `applyNewConfig(next)`：在别名指向变更审计日志块之后、`const prevHolidayRaw = ...` 之前，计算禁用状态变化并输出日志：
- 用旧 `config.endpoints` 建 `path -> ep` 映射；遍历 `next.endpoints`，仅处理两边都存在的 path：`!!prev.disabled !== !!ep.disabled` 时 push `端点 ${ep.path} ${prev.disabled ? '禁用' : '启用'}->${ep.disabled ? '禁用' : '启用'}`。
- 两边都有 mappings 数组时，按 `(pattern, 该 pattern 在各自数组中的第 n 次出现)` 配对；配对到的旧/新映射 `!!disabled` 不同则 push `映射 ${ep.path} :: ${m.pattern} ${旧状态}->${新状态}`。
- 有变化时输出 `console.log(`[${new Date().toISOString()}] 禁用状态变更: ${changes.join(', ')}`);`。

- [x] **Step 4: 跑测试确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/disable-integration.test.js`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git add src/impersonator.js tests/integration/disable-integration.test.js
git commit -m "feat(reload): 记录禁用状态变更审计并补重载/保存集成回归"
```

---

### Task 5: 管理页 `disabled` 数据整形与编辑器（往返不丢）

**Files:**
- Modify: `public/admin.html:2181`（`normalizeMap`）、`2198`（`normalizeEp` 别名与普通分支）、`3030-3133`（端点编辑器）、`3134-3242`（`applyEndpointForm`）、`3243-3392`（映射编辑器）、`3395-3445`（`buildPayload`）
- Test: `Create: tests/e2e/specs/admin-disable.spec.js`

**Interfaces:**
- Consumes: Task 1 的 `buildSanitizedConfig` 输出带布尔 `disabled`；Task 2 的路由行为。
- Produces: `normalizeMap(m)` 输出 `disabled: !!m.disabled`；`normalizeEp(e)` 别名与普通分支均输出 `disabled: !!e.disabled`。
- Produces: `buildPayload()` 端点（别名/普通）与每个映射均带 `disabled: !!...`。
- Produces: 端点编辑器 `disabled` 复选框，`applyEndpointForm(idx, pathInput, aliasSel, protoSel, stripCb, rmSel, mraInput, dbSel, credBearer, credKey, peakCtl, disabledCb)` 新签名；映射编辑器 `disabled` 复选框；别名模式下端点 `disabled` 复选框仍可见可用。

- [x] **Step 1: 写失败测试**

新建 `tests/e2e/specs/admin-disable.spec.js`（`test.describe.configure({ mode: 'serial' })`；`cardOf` 按 `h3.endpoint-path` 精确匹配；`afterAll` 仿 `admin-alias-protocol.spec.js`：用 `creds` 登录+提权 → GET config → 过滤掉 `path.startsWith('/e2e-disable')` 的端点 → PUT 清理）：

```js
test('编辑器 disabled 复选框：新建端点/映射落盘往返，改其他字段不丢', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#ep-add').click();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/e2e-disable');
    await page.locator('#edit-form .form-row', { hasText: 'default_backend' }).locator('select').selectOption('mock');
    await page.locator('#edit-form .form-row', { hasText: 'stripPathPrefix' }).locator('input[type=checkbox]').check();
    await page.locator('#edit-form .form-row', { hasText: 'disabled' }).locator('input[type=checkbox]').check();
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    const card = cardOf(page, '/e2e-disable');
    await card.locator('button', { hasText: '+ 添加映射' }).click();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    await page.locator('#edit-form input[aria-label="映射 pattern"]').fill('^e2e-off-');
    await page.locator('#edit-form .form-row', { hasText: 'disabled' }).locator('input[type=checkbox]').check();
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    let cfg = await (await page.request.get('/_admin/api/config')).json();
    let ep = cfg.endpoints.find(e => e.path === '/e2e-disable');
    expect(ep.disabled).toBe(true);
    expect(ep.mappings[0].disabled).toBe(true);

    // 端点编辑器：复选框回显 true；改 responseModel 后应用保存，disabled 保持 true
    await card.locator('.ep-actions button', { hasText: '编辑' }).click();
    const epCb = page.locator('#edit-form .form-row', { hasText: 'disabled' }).locator('input[type=checkbox]');
    await expect(epCb).toBeChecked();
    await page.locator('#edit-form .form-row', { hasText: 'responseModel' }).locator('select').selectOption('requested');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    // 映射编辑器：复选框回显 true；改 target_model 后应用保存，disabled 保持 true
    const row = card.locator('.mappings-table tbody tr', { hasText: '^e2e-off-' });
    await row.locator('button', { hasText: '编辑' }).click();
    const mapCb = page.locator('#edit-form .form-row', { hasText: 'disabled' }).locator('input[type=checkbox]');
    await expect(mapCb).toBeChecked();
    await page.locator('#edit-form input[aria-label="映射 target_model"]').fill('kept-model');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    cfg = await (await page.request.get('/_admin/api/config')).json();
    ep = cfg.endpoints.find(e => e.path === '/e2e-disable');
    expect(ep.disabled).toBe(true);
    expect(ep.responseModel).toBe('requested');
    expect(ep.mappings[0].disabled).toBe(true);
    expect(ep.mappings[0].target_model).toBe('kept-model');
});
```

- [x] **Step 2: 跑测试确认失败**

Run: `cd tests/e2e && bunx playwright test specs/admin-disable.spec.js`
Expected: FAIL（编辑表单没有 `disabled` 复选框；保存后 `disabled` 未落盘）

- [x] **Step 3: 实现 `public/admin.html`**

- `normalizeMap` 返回对象加 `disabled: !!m.disabled`（固定键序，放 `peak` 之后）。
- `normalizeEp` 别名分支返回对象加 `disabled: !!e.disabled`；普通分支返回对象加 `disabled: !!e.disabled`。
- `buildPayload`：别名 `sub` 与普通 `sub` 各加 `disabled: !!ep.disabled`；映射对象加 `disabled: !!m.disabled`。
- `openEndpointEditor`：在 `stripPathPrefix` 行附近创建 `disabledCb` 复选框（`editForm.appendChild(formRow('disabled（禁用该端点：请求返回 404 Endpoint disabled，不向后匹配其他端点）', disabledCb))`），初始 `!isNew && !!src.disabled`；**不要**把该行放入 `inheritRows`（别名模式保持可见可用）；调用改为 `applyEndpointForm(idx, pathInput, aliasSel, protoSel, stripCb, rmSel, mraInput, dbSel, credBearer, credKey, peakCtl, disabledCb)`。
- `applyEndpointForm` 签名末尾加 `disabledCb`：别名分支 `normalizeEp({ ..., disabled: disabledCb.checked })`；普通分支同样加 `disabled: disabledCb.checked`。
- `openMappingEditor`：创建 `disabledCb` 复选框（初始 `mapIdx !== null && !!m.disabled`），`formRow('disabled（禁用该映射：解析时跳过，继续后续映射或兜底 default_backend）', disabledCb)` 追加到表单；`normalizeMap({ ..., disabled: disabledCb.checked })`。

- [x] **Step 4: 跑测试确认通过**

Run: `cd tests/e2e && bunx playwright test specs/admin-disable.spec.js`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git add public/admin.html tests/e2e/specs/admin-disable.spec.js
git commit -m "feat(admin): 端点/映射编辑器与保存链支持 disabled 往返"
```

---

### Task 6: 管理页禁用徽标、快捷切换与 Playground 禁用提示

**Files:**
- Modify: `public/admin.html`：`renderEndpointsRead`/`renderEndpointsEdit` 徽标、`buildMappings`/`buildMappingsEdit` 徽标、编辑模式切换按钮、`fillEndpointSelect`、`doResolve`
- Test: `tests/e2e/specs/admin-disable.spec.js`（追加用例）

**Interfaces:**
- Consumes: Task 5 的 `normalizeEp`/`normalizeMap` 带 `disabled`；Task 3 的服务端 `ENDPOINT_DISABLED` 404。
- Produces: 卡片 `headLeft`（h3 后）徽标：自身禁用 → `已禁用`；否则 别名目标禁用 → `目标端点已禁用`；映射行 pattern 单元格禁用 → `已禁用`。
- Produces: 编辑模式切换按钮文案 `禁用`/`启用`，aria-label 精确为 `禁用端点 <path>` / `启用端点 <path>` / `禁用映射 <pattern>` / `启用映射 <pattern>`；点击只翻转 `working` 对应 `disabled` 并 `rerender()`（不落盘，仍需保存）。
- Produces: Playground 端点下拉对有效禁用选项（自身禁用或别名目标禁用）追加 `（已禁用）` 后缀；`doResolve` 404 且 `data.error === 'ENDPOINT_DISABLED'` 时错误文案 `端点已禁用`，否则沿用 `端点不存在`。

- [x] **Step 1: 写失败测试**

在 `tests/e2e/specs/admin-disable.spec.js` 追加（依赖前一个用例留下的 `/e2e-disable`：端点禁用 true、映射 `^e2e-off-` 禁用 true）：

```js
test('卡片徽标与快捷切换：端点/映射禁用状态可切换并保存生效', async ({ page }) => {
    await loginAndSudo(page, creds);
    const card = cardOf(page, '/e2e-disable');
    await expect(card.locator('.ep-head-left')).toContainText('已禁用');
    const row = card.locator('.mappings-table tbody tr', { hasText: '^e2e-off-' });
    await expect(row).toContainText('已禁用');

    await card.locator('button[aria-label="启用端点 /e2e-disable"]').click();
    await expect(card.locator('.ep-head-left')).not.toContainText('已禁用');
    await row.locator('button[aria-label="启用映射 ^e2e-off-"]').click();
    await expect(row).not.toContainText('已禁用');
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    let cfg = await (await page.request.get('/_admin/api/config')).json();
    let ep = cfg.endpoints.find(e => e.path === '/e2e-disable');
    expect(ep.disabled).toBe(false);
    expect(ep.mappings[0].disabled).toBe(false);
    const ok = await page.request.post('/e2e-disable/v1/chat/completions', { data: { model: 'e2e-off-x' } });
    expect(ok.status()).toBe(200);

    await card.locator('button[aria-label="禁用端点 /e2e-disable"]').click();
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    await expect(card.locator('.ep-head-left')).toContainText('已禁用');
    const off = await page.request.post('/e2e-disable/v1/chat/completions', { data: { model: 'x' } });
    expect(off.status()).toBe(404);
    expect(await off.json()).toEqual({ error: 'Endpoint disabled' });
});

test('重载配置：外部修改 disabled 后页面与请求同步', async ({ page }) => {
    await loginAndSudo(page, creds);
    const card = cardOf(page, '/e2e-disable');
    const original = fs.readFileSync(creds.endpointsFile, 'utf8');
    try {
        const obj = JSON.parse(original);
        const list = Array.isArray(obj) ? obj : obj.endpoints;
        const ep = list.find(e => e.path === '/e2e-disable');
        ep.disabled = false;
        fs.writeFileSync(creds.endpointsFile, JSON.stringify(obj, null, 2));
        await page.locator('#ep-reload').click();
        await expect(card.locator('.ep-head-left')).not.toContainText('已禁用', { timeout: 15_000 });
        const r1 = await page.request.post('/e2e-disable/v1/chat/completions', { data: { model: 'x' } });
        expect(r1.status()).toBe(200);
        ep.disabled = true;
        fs.writeFileSync(creds.endpointsFile, JSON.stringify(obj, null, 2));
        await page.locator('#ep-reload').click();
        await expect(card.locator('.ep-head-left')).toContainText('已禁用', { timeout: 15_000 });
        const r2 = await page.request.post('/e2e-disable/v1/chat/completions', { data: { model: 'x' } });
        expect(r2.status()).toBe(404);
    } finally {
        fs.writeFileSync(creds.endpointsFile, original);
        await page.locator('#ep-reload').click();
        await expect(page.locator('#save-ok')).toContainText('配置已重载', { timeout: 15_000 });
    }
});

test('别名目标禁用显示与 Playground 禁用标注/错误', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#ep-add').click();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/e2e-disable-alias');
    await page.locator('#edit-form .form-row', { hasText: 'alias_target' }).locator('select').selectOption('/e2e-disable');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });

    const aliasCard = cardOf(page, '/e2e-disable-alias');
    await expect(aliasCard.locator('.ep-head-left')).toContainText('目标端点已禁用');
    await expect(aliasCard.locator('button[aria-label="禁用端点 /e2e-disable-alias"]')).toBeVisible();
    const r = await page.request.post('/e2e-disable-alias/v1/chat/completions', { data: { model: 'x' } });
    expect(r.status()).toBe(404);
    expect(await r.json()).toEqual({ error: 'Endpoint disabled' });

    await page.locator('#btn-playground').click();
    await expect(page.locator('#playground-modal')).toBeVisible();
    await expect(page.locator('#pg-endpoint option[value="/e2e-disable"]')).toContainText('（已禁用）');
    await expect(page.locator('#pg-endpoint option[value="/e2e-disable-alias"]')).toContainText('（已禁用）');
    await page.locator('#pg-endpoint').selectOption('/e2e-disable');
    await page.locator('#pg-model').fill('x');
    await page.locator('#pg-resolve').click();
    await expect(page.locator('#pg-error')).toContainText('端点已禁用');
});
```

- [x] **Step 2: 跑测试确认失败**

Run: `cd tests/e2e && bunx playwright test specs/admin-disable.spec.js`
Expected: FAIL（无禁用徽标/切换按钮；Playground 无 `（已禁用）` 标注与错误文案）

- [x] **Step 3: 实现 `public/admin.html`**

- 加助手（放在 `isAliasEp` 附近）：`aliasTargetDisabled(ep, list)`（`isAliasEp(ep)` 时在 `list || working` 找 `alias_target` 对应端点并返回 `!!target.disabled`）与 `epEffectiveDisabled(ep, list)`（`!!ep.disabled || aliasTargetDisabled(ep, list)`）。
- `renderEndpointsRead` 与 `renderEndpointsEdit`：`headLeft` 的 `h3.endpoint-path` 之后按状态追加徽标（`ep.disabled` → `badge('已禁用', 'badge-warn')`；否则 `aliasTargetDisabled(ep, list)` → `badge('目标端点已禁用', 'badge-warn')`）；有效禁用时卡片加置灰 class。
- `buildMappings`：pattern 单元格在文本后按 `m.disabled` 追加 `badge('已禁用', 'badge-warn')`，行加置灰 class。
- `buildMappingsEdit`：pattern 单元格同上追加徽标、行加置灰 class；`opsTd` 追加切换按钮：`actionBtn(m.disabled ? '启用' : '禁用', ..., false, function () { working[i].mappings[mi].disabled = !working[i].mappings[mi].disabled; rerender(); }, (m.disabled ? '启用' : '禁用') + '映射 ' + m.pattern)`。
- `renderEndpointsEdit` 的 `acts` 追加端点切换按钮：`actionBtn(ep.disabled ? '启用' : '禁用', title, false, function () { working[i].disabled = !working[i].disabled; rerender(); }, (ep.disabled ? '启用' : '禁用') + '端点 ' + ep.path)`；button 文案只按自身 `ep.disabled`；若别名且目标禁用，title 注明「目标端点禁用中，需在目标端点卡片启用」。
- `fillEndpointSelect(endpoints)`：选项文本在现有文案后，若 `epEffectiveDisabled(ep, endpoints)` 为真追加 `（已禁用）`。
- `doResolve` 的 404 分支改为:

```js
if (res.status === 404) {
    setError(pgError, res.data && res.data.error === 'ENDPOINT_DISABLED' ? '端点已禁用' : '端点不存在', res.data);
    return;
}
```

- [x] **Step 4: 跑测试确认通过**

Run: `cd tests/e2e && bunx playwright test specs/admin-disable.spec.js`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git add public/admin.html tests/e2e/specs/admin-disable.spec.js
git commit -m "feat(admin): 展示端点/映射禁用状态并提供快捷切换与 Playground 提示"
```

---

### Task 7: 文档与全量回归

**Files:**
- Modify: `README.md`、`README.en.md`、`impersonator.env.example`
- Modify: `docs/superpowers/specs/2026-12-27-endpoint-mapping-disable-design.md`（状态改为 `已批准`）

**Interfaces:**
- 无代码接口变化。

- [x] **Step 1: 更新文档**

- `README.md` / `README.en.md`：
  - 端点字段与映射字段说明补充 `disabled`（布尔、缺省启用、非布尔拒载）；语义写清：禁用端点请求 404 `Endpoint disabled`、不向后匹配其他端点；禁用映射跳过解析、全部不命中回退 `default_backend`；全映射禁用等价无 mappings；别名自身与目标禁用规则；三条 reload/保存路径生效；管理页徽标/切换/复选框与 Playground 标注/错误；禁用绑定从高峰面板移除并在重新启用后不恢复赦免。
  - 别名「可配字段」清单加入 `disabled`。
  - 「端点网页编辑」与「重载配置」条目补充禁用状态展示/切换与 reload 后同步。
  - 测试文件表增加 `tests/integration/disable-integration.test.js` 行（英文版对应行）。
- `impersonator.env.example` 端点配置组注释：`alias_target` 可配字段补 `disabled`；加 `disabled` 端点/映射选项说明与示例。
- 设计文档状态行 `状态：待批准` 改为 `状态：已批准`。

- [x] **Step 2: 确认文档变更**

Run: `rg -n "disabled" README.md README.en.md impersonator.env.example docs/superpowers/specs/2026-12-27-endpoint-mapping-disable-design.md`
Expected: 四个文件均命中相关说明

- [x] **Step 3: 提交**

```bash
git add README.md README.en.md impersonator.env.example docs/superpowers/specs/2026-12-27-endpoint-mapping-disable-design.md
git commit -m "docs: 补充端点与映射禁用字段说明"
```

- [x] **Step 4: 全量回归**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit tests/integration`
Expected: 全部 PASS
Run: `cd tests/e2e && bunx playwright test`
Expected: 全部 PASS

---

## Self-Review 记录（计划编写时已核对）

- 规格覆盖：配置字段/校验/白名单（Task 1）、路由与映射语义（Task 2）、Playground/高峰绑定与赦免（Task 3）、reload/审计/PUT（Task 4）、管理页数据往返与编辑器（Task 5）、管理页展示/切换/Playground 标注（Task 6）、文档（Task 7）均有用例与提交点。
- `resolveMapping`、`hasMappings`、`findBindingPeak` 三处读取 `disabled` 的口径与规格一致；`buildPeakBindings` 跳过禁用端点连带其全部映射 peak。
- 错误文案、404 响应体、`ENDPOINT_DISABLED` 错误码、审计日志格式、e2e aria-label 与徽标文案在任务间一致。
