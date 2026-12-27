# 端点与映射禁用（disabled）设计

日期：2026-12-27
状态：已批准

## 背景与问题

需要在不删除配置的前提下临时停用某个端点或某条模型映射：停用后该端点不再接客、该映射不再参与模型匹配，配置本身保留，随时可恢复。要求：

1. 支持 reload：手改 `ENDPOINTS` / `ENDPOINTS_FILE` 后经 SIGHUP 或 `POST /_admin/api/endpoints/reload` 生效；管理页保存（PUT）同样生效。
2. 管理页显示禁用状态，并能在页面上修改禁用状态。

## 现状事实

- 端点/映射字段白名单：`src/endpoints-store.js:10-12`（`EP_FIELDS`/`MAP_FIELDS`），落盘与网页保存共用的唯一形态。
- 配置校验与归一：`src/config.js` `buildConfig`——端点协议归一、别名互斥/引用校验、mappings 正则预编译与 `target_protocol` 校验、后端引用完整性。
- 路由：`src/impersonator.js:1400-1418` 用 `pathname.startsWith(ep.path)` + 入站凭据（`inboundBearer`/`inboundApiKey`，未配置=透传）组合谓词按数组顺序取首个命中端点；未命中时按「是否存在 path 前缀匹配的端点」分别返回 401 / 404 `Endpoint not found`。命中后 `1419-1433` 解析别名（薄指针，目标缺失防御式 500）。
- 映射解析：`src/admin.js:141` `resolveMapping` 按顺序首个 `regex.test` 命中；代理热路径 `src/impersonator.js:1552` 与 Playground `src/admin.js:285` 共用。`hasMappings`（`src/impersonator.js:1444`）参与 `needsBody` 预判（`1449`，映射盲）。
- 别名：可配字段仅 `path`/`alias_target`/`stripPathPrefix`/`inboundBearer`/`inboundApiKey`；继承类字段实质覆盖会被配置校验拒载（`src/config.js` 别名校验段）。
- 高峰绑定：`src/admin.js:230` `buildPeakBindings` 逐层列出 endpoint/mapping 的 `_peak`；`src/impersonator.js:404` `findBindingPeak` 供 `once` 赦免定位；前端 `effective:false` 行文案为「未生效（被文件覆盖）」。
- 脱敏视图与 Playground：`src/admin.js:183` `buildSanitizedConfig`；`src/admin.js:285` `resolvePlayground`；路由 `src/impersonator.js:832-844` 仅把 `ENDPOINT_NOT_FOUND` 映射为 404，其余 200。
- 管理页：只读卡片/映射表 `public/admin.html:1058-1150`；编辑卡片/映射表 `1206-1397`；`normalizeMap`/`normalizeEp` `2181-2225`；端点/映射编辑器 `3030-3393`；保存提交整形 `buildPayload` `3395-3445`；Playground 端点下拉/结果 `1399-1524`。
- 热重载：`applyNewConfig` `src/impersonator.js:181` 审计 diff（新增/移除端点、鉴权变更、别名指向变更）后单次赋值替换快照；`reloadConfig`（SIGHUP）`223` 与 `reloadEndpointsOnly`（reload API）`271` 共用 `buildConfig` 校验，失败保旧。管理页 PUT 链（`717-801`）经 `reshapeWhitelist` → `buildConfig` 副本校验 → 原子写 → `reloadConfig`。
- 文档：`README.md` 端点别名/网页编辑/重载节、`README.en.md` 对应节、`impersonator.env.example` 端点配置组。

## 目标、非目标、反目标

**目标**

1. 端点对象与映射对象各新增可选布尔字段 `disabled`；缺省或 `false` = 启用。env `ENDPOINTS` 与 `ENDPOINTS_FILE` 两种来源都支持，管理页保存落盘同样保留该字段。
2. 请求命中被禁用的端点（含别名自身禁用、别名目标端点禁用）→ 返回 `404` + `{"error":"Endpoint disabled"}`，**不继续向后匹配其他端点**、不转发上游、不进入后续映射/高峰/转换路径。
3. 被禁用的映射在解析时跳过：继续尝试后续映射，全部不中则回退端点 `default_backend`（模型名保持原样）；不参与 mapping 级高峰候选；端点全部映射都被禁用时等价于「无 mappings」（含 `needsBody` 快路径判定）。
4. 三条 reload/生效路径（SIGHUP、reload API、管理页 PUT 保存）都读取并应用 `disabled`；非法取值使整份配置被拒、旧配置保持。reload 审计日志记录禁用状态变化。
5. 管理页展示禁用状态（只读与编辑模式一致）并可修改：端点卡片、映射行有「已禁用」徽标与置灰；编辑模式卡片/映射行有「禁用/启用」切换，编辑器模态有 `disabled` 复选框；修改进入工作副本，点现有「保存」落盘。脱敏 config 接口带出 `disabled`；Playground 按同口径反映禁用。
6. README（中英）、env example、单元/集成/e2e 测试同步更新；现有行为回归不变。

**非目标**

- 不做后端（backend）级禁用。
- 不做定时禁用/自动恢复、按用户/按密钥禁用。
- 不新增管理面写 API，不做独立于配置文件的运行时开关；不复用抓包开关式内存态。
- 不做批量禁用按钮（批量栏现有操作保持不变，仅须保留选中映射的 `disabled` 字段不被抹掉）。
- 不改动入站鉴权语义、peak 窗口语义、别名解析/继承规范、乐观锁保存链语义。
- 不因禁用而放松任何配置校验：重复 path、前缀重叠告警、坏正则、非法 `target_protocol`、未定义后端引用、peak 形状、别名引用等对禁用项照旧校验。
- 不支持别名链/环的既有规则不变；禁用不改变别名目标必须存在且非别名的校验。

**反目标（不能出现）**

- 禁用端点被后续（前缀重叠的）端点接手流量，或请求仍到达上游。
- 禁用映射仍应用 `target_backend`/`target_model`/`target_protocol`/mapping 级 peak；或禁用映射导致请求跳过后续映射直接兜底。
- `disabled` 在任一序列化/白名单环节丢失：`reshapeWhitelist` 落盘、`buildSanitizedConfig` 回显、前端 `normalizeEp`/`normalizeMap` 基线比较与 `buildPayload` 提交、编辑器「应用」覆盖重置；一次无关保存把禁用状态抹成启用。
- reload 校验失败时把旧配置改成新配置（含禁用状态变化）；在途请求持旧快照被中途改写。
- 页面未点「保存」就影响服务端；或在只读（无编辑权限）模式下提供可操作的切换入口。

## 方案对比与选型（用户已拍板）

| 方案 | 做法 | 取舍 |
|---|---|---|
| **1（选中）配置字段 `disabled`** | 字段随端点/映射进配置快照；校验/白名单/脱敏视图/前端编辑器全链路透传；运行期在路由与映射解析处读字段；reload 天然覆盖 | 唯一真相在配置文件；无新写接口；与 peak/别名/`target_protocol` 建模一致。代价是切换要走现有保存链（保存需 sudo）且网页编辑依赖 `ENDPOINTS_FILE`（既有约束） |
| 2 运行时开关 | 新增即时切换 API + 内存态/旁路文件（类似抓包开关） | 免走保存链，但与 `ENDPOINTS_FILE` 形成两份真相；reload 时文件与运行时状态冲突难定义，并发编辑/审计复杂；「支持 reload」反而变别扭 |

用户已确认：端点命中禁用即拒答、不向后匹配；返回 `404` `{"error":"Endpoint disabled"}`（与未配置的 `Endpoint not found` 区分，避免 503 被客户端当可重试）。别名端点自身可禁用；目标端点被禁用时经别名访问也一并不可用。

## 用户已拍板 / 设计者自定

**用户拍板**

1. 走方案 1：`disabled` 作为配置字段，经现有保存链与 reload 生效，页面复用现有工作副本 + 「保存」模式。
2. 端点禁用语义 = 命中即拒答，不向后匹配其他端点。
3. 别名自身可禁用；目标端点禁用时经别名访问同样不可用。

**设计者自定（可被纠正）**

1. 字段名 `disabled`，类型严格为布尔：键缺席或 `false` = 启用；给出非布尔值（字符串 `"true"`、数字等）配置期抛错拒载（新字段从严，与坏正则/非法 `target_protocol` 同哲学）。`disabled: false` 合法且随白名单落盘。
2. 禁用检查在端点**选中之后**（现有 `find` 已含 path 前缀 + 入站凭据判定）：凭据不符的请求本就不算命中该端点，行为与现状完全一致（可能命中后续端点或 401）；一旦选中且被禁用，立即 404 不再向后找。测试钉住此口径。
3. 别名可配字段增加 `disabled`（只禁入口本身，不影响目标端点）；别名目标可以是被禁用的普通端点（配置合法），此时该别名访问同样 404。别名端点可配字段清单更新为 `path`、`alias_target`、`stripPathPrefix`、`disabled`、`inboundBearer`、`inboundApiKey`。
4. 禁用映射仍保留在 `ep.mappings` 中且全量校验；`resolveMapping` 跳过 `disabled` 为真的项。`hasMappings`（`needsBody` 预判）改为「存在未禁用映射」（`some(m => !m.disabled)`）；`defaultConverts` 映射盲判定不变（无启用映射时不存在映射级覆盖，语义一致）。
5. 高峰绑定与赦免：`buildPeakBindings` 不列出被禁用端点的自身及映射 peak、不列出被禁用映射的 peak（它们不可能拦请求）；`findBindingPeak` 对禁用端点/映射返回 null（`once` 赦免 404）。不复用 `effective:false` 行（前端其文案固定为「未生效（被文件覆盖）」，语义不符）。禁用绑定从 `peak.bindings` 消失后，`GET /_admin/api/config` 既有的 `liveKeys` 惰性清理会删除其 `peakExempts` 条目（含 `until` 预授键）——禁用期间不保留赦免，重新启用后需重新赦免；这与「绑定随配置消失即清赦免」的既有语义一致，不额外保留幽灵条目。
6. Playground：入口端点禁用或别名目标端点禁用时 `resolvePlayground` 返回 `{ error: 'ENDPOINT_DISABLED' }`，`/_admin/api/resolve` 将 `ENDPOINT_DISABLED` 与 `ENDPOINT_NOT_FOUND` 一并映射为 404；前端区分文案「端点已禁用」/「端点不存在」。禁用映射自然被 `resolveMapping` 跳过，结果按实际（后续映射或默认兜底）渲染。端点下拉对「自身禁用或别名目标禁用」的选项追加 `（已禁用）` 后缀，仍可选择（选择后展示错误，与真实请求一致）。
7. 页面交互：端点卡片按「有效禁用」展示——自身 `disabled` 为真显示 `已禁用` 徽标；别名自身启用但目标端点已禁用时显示 `目标端点已禁用` 徽标（两种都置灰卡片）。映射表 pattern 单元格按 `m.disabled` 显示 `已禁用` 徽标且行置灰（只读表与编辑表同）。编辑模式：端点卡片操作区与映射行操作区各加 `禁用`/`启用` 切换按钮（只改 `working` 自身字段，不改表单基线；别名卡片的按钮文案只反映别名自身 `disabled` 字段，目标端点禁用与否在目标卡片操作，title 注明「目标端点禁用中」）；端点编辑器、映射编辑器各加 `disabled` 复选框（别名模式下端点 `disabled` 复选框仍可见可用，不随继承类字段隐藏）。新建端点/映射默认启用。卡片/行切换与编辑器复选框最终都走现有「保存」全量 PUT。
8. 复制/重排/筛选/折叠保持现有语义：复制端点/映射按现有字段复制方式带上 `disabled`；批量改目标后端等批量操作只改各自字段、不动 `disabled`。
9. reload 审计：`applyNewConfig` 在既有新增/移除/鉴权/别名 diff 之外，对两边都存在的端点按 path 比较 `disabled`、对两边都存在的映射按 `(端点 path, pattern)`（重复 pattern 按出现次序一一配对）比较 `disabled`，有变化时输出一行 `禁用状态变更: ...`（如 `端点 /x 启用->禁用`、`映射 /x :: p 禁用->启用`）。新增/移除仍由既有 `端点变更` 日志覆盖。
10. 管理页保存每次都提交布尔 `disabled`（未配置过的项按 `false` 落盘）——与 `normalizeEp` 既有「显式写出默认值」风格一致（如 `stripPathPrefix:false`）；`buildSanitizedConfig` 恒输出 `disabled: !!...`。
11. 文档同步位置：`README.md`/`README.en.md` 的端点字段/别名可配字段/网页编辑/重载说明、`impersonator.env.example` 端点配置组注释与示例。

## 详细设计

### 1. 配置字段与校验

配置形态（env `ENDPOINTS` 数组与 `ENDPOINTS_FILE` 均可）：

```json
{ "path": "/api", "disabled": true, "mappings": [
  { "pattern": "^legacy-.*$", "target_model": "new-model", "disabled": true }
] }
```

**src/config.js（`buildConfig`）**

- 在端点遍历中校验：`disabled` 存在且 `typeof ep.disabled !== 'boolean'` → 抛 `端点 [${ep.path}] disabled 须为布尔值`（覆盖别名的端点）。
- 在 mapping 遍历（正则编译同一循环）中校验：`disabled` 存在且非布尔 → 抛 `端点 [${ep.path}] 映射 [${m.pattern}] disabled 须为布尔值`。
- 不新增默认值写入、不跳过任何既有校验；别名互斥校验的继承类字段清单不变（`disabled` 属别名可配字段，不被判为覆盖）。

**src/endpoints-store.js**

- `EP_FIELDS` 增加 `'disabled'`，`MAP_FIELDS` 增加 `'disabled'`；`reshapeWhitelist` 自动透传，`mergeCredentials` 的 `{...sub}` 照旧保留。

### 2. 路由与映射解析

**src/impersonator.js（代理路由）**

- 命中 `entryEndpoint` 之后、别名解析之前：若 `entryEndpoint.disabled === true` → `res.writeHead(404, { 'Content-Type': 'application/json' })` + `{"error":"Endpoint disabled"}`，直接返回（与未配置 404 同结构，不组装抓包/日志/上游请求）。
- 别名解析得到目标后：若 `endpoint.disabled === true`（即目标禁用）→ 同样 404 `Endpoint disabled`；目标缺失的既有 500 兜底不变。
- `hasMappings` 改为 `Array.isArray(endpoint.mappings) && endpoint.mappings.some(m => !m.disabled)`；其余 mapping 解析逻辑不变（`admin.resolveMapping` 已跳过禁用项）。全映射禁用的 passthrough 端点因此回到无 mappings 的快路径/默认后端语义。
- `findBindingPeak`：endpoint 层跳过 `ep.disabled` 为真的端点；mapping 层跳过所在端点禁用或映射自身 `disabled` 为真的项。

**src/admin.js**

- `resolveMapping`：循环中 `if (m.disabled) continue;`（代理与 Playground 共用的唯一入口）。
- `resolvePlayground`：查不到入口 → 既有 `ENDPOINT_NOT_FOUND`；入口 `disabled` → `{ error: 'ENDPOINT_DISABLED' }`；别名解析后目标 `disabled` → `{ error: 'ENDPOINT_DISABLED' }`。其余解析（映射跳过、兜底、peak 判定）沿用。
- `buildPeakBindings`：跳过 `ep.disabled` 的端点（含其映射）与 `m.disabled` 的映射。禁用项从绑定列表移除后，`GET /_admin/api/config` 的 `liveKeys` 惰性清理自然删除其 `peakExempts` 条目（见设计者自定 5）。
- `buildSanitizedConfig`：endpoint 输出加 `disabled: !!ep.disabled`，mapping 输出加 `disabled: !!m.disabled`。

**src/impersonator.js（管理 API）**

- `/_admin/api/resolve`：`result.error === 'ENDPOINT_NOT_FOUND' || result.error === 'ENDPOINT_DISABLED'` 时 404 返回 `result`。
- 其余路由（PUT/reload/config）无需新增逻辑：`disabled` 随白名单落盘、随 `buildConfig` 校验、随 `buildSanitizedConfig` 回显。

### 3. 重载与审计

- 三条路径共用机制：SIGHUP（`reloadConfig`）与 reload API（`reloadEndpointsOnly`）经 `buildConfig` 校验后 `applyNewConfig` 原子替换快照；管理页 PUT 落盘后同样调用 `reloadConfig`。禁用字段校验失败 → 拒载保旧（状态与请求行为完全不变）。
- `applyNewConfig` 新增禁用状态 diff 日志（见设计者自定 9）；`config` 快照替换后新请求立即按新禁用状态处理，在途请求持旧快照跑完（既有原子语义不变）。
- 管理页 GET `/_admin/api/config` 返回的 sanitized 端点/映射带 `disabled`；页面既有轮询/「重载配置」按钮刷新后禁用徽标即时更新。

### 4. 管理页（public/admin.html）

**数据整形与提交（防丢字段）**

- `normalizeMap`：固定键序加 `disabled: !!m.disabled`。
- `normalizeEp`：别名分支与普通分支都加 `disabled: !!e.disabled`（别名可配字段）。
- `buildPayload`：别名与普通端点提交体都带 `disabled: !!ep.disabled`；每个 mapping 带 `disabled: !!m.disabled`。
- `openEndpointEditor`/`applyEndpointForm`：新增 `disabled` 复选框行（初始值取 `src.disabled`，新建为 false），置于继承类字段之外（别名模式下可见可用）；两分支（别名/普通）构造提交对象时写入复选框值。
- `openMappingEditor`：新增 `disabled` 复选框行（新建 false），「应用」写入 `normalizeMap` 对象。

**展示与切换**

- 标题旁徽标：`renderEndpointsRead` 与 `renderEndpointsEdit` 在 `headLeft` 的 path 后追加：自身 `ep.disabled` → `已禁用` 徽标；否则若为别名且目标端点 `disabled` → `目标端点已禁用` 徽标（`badge` 样式，如 warn/danger）；卡片加置灰 class。
- 映射表：`buildMappings`（只读）与 `buildMappingsEdit` 的 pattern 单元格按 `m.disabled` 追加 `已禁用` 徽标，行加置灰 class。
- 编辑模式操作区：端点卡片 `ep-actions` 增加切换按钮（按钮文案只按自身 `ep.disabled`：启用态显示「禁用」、禁用态显示「启用」；别名目标端点禁用时 title 注明「目标端点禁用中」，带 aria-label），点击翻转 `working[i].disabled` 并 `rerender()`；映射行 `opsTd` 同款翻转 `working[i].mappings[mi].disabled`。只读模式不渲染这些按钮。
- 编辑器模态复选框文案：端点「禁用该端点（请求返回 404 Endpoint disabled，不向后匹配其他端点）」；映射「禁用该映射（解析时跳过，继续后续映射或兜底 default_backend）」。
- 筛选/折叠/计数/批量栏行为不变；既有静态校验（无 innerHTML、DOM id 引用等）不得破坏。

**Playground**

- `fillEndpointSelect`：对 `ep.disabled` 为真，或别名目标端点 `disabled` 为真的选项文本追加 `（已禁用）`；其余格式保持。
- `doResolve`：404 时按 `res.data.error === 'ENDPOINT_DISABLED'` 显示「端点已禁用」，否则沿用「端点不存在」。

### 5. 文档

- `README.md` / `README.en.md`：端点字段与映射字段说明加 `disabled`；别名可配字段加 `disabled`；补充语义（404 `Endpoint disabled`、不向后匹配、映射跳过、目标禁用连带别名、全映射禁用等价无 mappings、reload 支持、页面切换与保存）。
- `impersonator.env.example`：端点配置组注释与示例补充 `disabled`（端点与映射各一例）。

## 测试

- 单元（config / `tests/unit/reload.test.js`）：端点与映射 `disabled: true/false/缺省` 通过；非布尔（字符串/数字/null）抛对应报错；带 `disabled` 的别名端点通过且不被判覆盖；禁用项仍受既有校验（坏正则/未定义后端引用等照拒）。
- 单元（endpoints-store）：`reshapeWhitelist` 对端点与映射保留 `disabled`；未给字段时不被臆造。
- 单元（admin）：`resolveMapping` 跳过禁用映射（命中后续映射）；`buildSanitizedConfig` 输出布尔 `disabled`；`resolvePlayground` 入口禁用/别名目标禁用返回 `ENDPOINT_DISABLED`、禁用映射回退后续/默认后端；`buildPeakBindings` 不列出禁用端点/映射的 peak。
- 集成（新增 `tests/integration/disable-integration.test.js`，必要时扩充既有 reload/admin 用例）：
  - 禁用端点直接请求 → 404 `{"error":"Endpoint disabled"}`、上游零请求；与后续前缀重叠端点并存时不被接手（不向后匹配）。
  - 鉴权口径：禁用端点配凭据时，无凭据请求行为与现状一致（不是 disabled 404）；带凭据命中后 404。
  - 别名自身禁用 → 404；目标端点禁用 → 直连与经别名均 404；重新启用后恢复。
  - 禁用映射被跳过：命中后续映射；无后续命中回退 `default_backend` 且模型名保持原样；mapping 级 peak 不再触发（不放 429）。
  - 全映射禁用时 passthrough 端点按无 mappings 快路径（如非法 JSON 不再被网关 400 拦截，交上游裁决的既有语义）。
  - reload：改写 `ENDPOINTS_FILE` 置端点/映射 `disabled` → `POST /_admin/api/endpoints/reload` 后立即生效；SIGHUP 路径同（至少一例）；非法类型 reload 失败保旧。
  - 管理 PUT：保存带入 `disabled`（端点、映射、别名）→ sanitized config 回显 → 请求行为变化；字段在 `reshapeWhitelist` 往返不丢。
  - Playground resolve：禁用端点 404 `ENDPOINT_DISABLED`；禁用映射结果按跳过后的实际命中渲染。
  - 高峰赦免清理：禁用带 peak 的端点/映射后 GET config，其 `peakExempts` 条目被 `liveKeys` 惰性清理；重新启用不自动恢复赦免。
  - reload 审计日志输出 `禁用状态变更`。
- e2e（新增 `tests/e2e/specs/admin-disable.spec.js`，serial，用后清理避免污染既有用例的端点数/下拉断言）：页面编辑模式切换端点与映射禁用 → 保存 → 卡片/行出现「已禁用」徽标、面板返回 404；直接改写 `creds.endpointsFile` 再点「重载配置」→ 页面徽标与请求行为更新；编辑器复选框往返保存不丢 `disabled`；别名目标禁用时别名卡片显示 `目标端点已禁用`；Playground 禁用端点下拉标注与错误文案。
- 全量回归；测试带 `TZ=Asia/Shanghai`（仓库惯例）。

## 留给实现者

- 切换按钮/徽标的具体 CSS class 命名与置灰强度（保持可读、不破坏现有布局/移动端）。
- 禁用状态 diff 日志的配对实现细节（重复 pattern 的配对可简单实现，日志为审计辅助、不影响配置语义）。
- e2e 用例自身创建/清理的端点 path 命名，以及如何与既有 `admin-console.spec.js` 的端点计数断言隔离。
