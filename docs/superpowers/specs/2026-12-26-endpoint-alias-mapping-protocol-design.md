# 端点别名(alias)与映射级协议覆盖(target_protocol)设计

日期：2026-12-26
状态：待批准

## 背景与问题

两个相关但独立的需求，一并设计：

1. **端点别名**。env 示例中 `/deepseek` 与 `/dpflash` 等端点靠复制粘贴 mappings 维持多入口；实际诉求是"同一入口，背后后端可运行时整体切换"。需要一种新的端点形态：自身指向另一个已存在端点，运行时可改指向。
2. **映射级协议覆盖**。转换格式的现行粒度：端点级决定是否转换（`protocol: passthrough / anthropic-compat`），命中后端的 `backend.protocol` 决定转换目标（`src/converters/shared.js:34` `conversionTarget`；映射切换后端时跟随新后端）。缺口：映射不换后端（只改 `target_model` 或纯模型名匹配）时，无法为单个模型改转换格式。现状绕法是复制一个同 `target` 同 `apiKey` 但 `protocol` 不同的后端条目——高峰窗口池（backendPeaks）被拆成两个、凭据写两份。

现状事实（调研结论，builder 可直接引用，行号以当前 main 为准）：

- 端点/映射字段白名单：`src/endpoints-store.js:10-12`（`EP_FIELDS`/`MAP_FIELDS`），落盘唯一形态。
- 热重载三条路：SIGHUP（`src/impersonator.js:212-249`）、管理页 PUT `/_admin/api/endpoints`（706-791，链路：401 → sudo 门禁 → ENDPOINTS_FILE 检查 → 409 乐观锁 → `mergeCredentials` → `validateNoDupPath` → `reshapeWhitelist` → `buildConfig` 副本校验 → `atomicWrite0660` → `reloadConfig`）、免登 POST `/_admin/api/endpoints/reload`（798-812）。
- 生效机制：`applyNewConfig`（181-210）原子替换 `config`，每请求取快照（1321）；整份新配置先经 `buildConfig` 校验——别名引用校验挂这里即天然"失败保旧配置"。
- 路由：1385-1402，数组顺序首个前缀命中；命中后按端点 `inboundBearer`/`inboundApiKey` 鉴权，未配置 = 透传模式仅按 path。
- 转换决策点 `conversionTarget` 只有两处调用：热路径 `impersonator.js:1570`、Playground `admin.js:279`；`convTarget` 单变量贯穿请求转换（1604-1606）、路径改写（1643-1645）、流式（1968-1978）、非流式（2010-2020）、count_tokens（1592-1597）。
- peak 绑定键：endpoint 级 `bindingKey('endpoint', endpoint.path)`（1554）、mapping 级 `bindingKey('mapping', endpoint.path, m.pattern)`（1553）、backend 级 `bindingKey('backend', id)`（1555）；赦免路由按重算键匹配（391-405）。
- `stripPathPrefix` 是布尔（默认 false），按端点自身 path 剥离前缀（1636-1638）。
- Playground：`admin.js:271-315` `resolvePlayground`，前端 `public/admin.html:1355-1398` 渲染转换徽标；映射编辑器 `admin.html:3043-3094`、`normalizeMap` 2106-2107；脱敏视图 `admin.js:183-210`（映射字段 202-207）。
- 现状没有任何端点引用机制（grep alias/$ref/inherit/targetEndpoint 等无命中）。

## 目标、非目标、反目标

**目标**

1. 端点新增可选字段 `alias_target`（值 = 目标端点 path，全等匹配）：命中别名端点的请求内部委托目标端点处理；目标端点是 passthrough 或 anthropic-compat 均可。
2. 运行时改指向两条路都可用：手改 ENDPOINTS_FILE（+ SIGHUP 或免登 reload 接口）、管理页端点列表一键切换（下拉选目标 → 保存，复用现有 PUT 保存链）。
3. 映射新增可选字段 `target_protocol`（取值 `openai` / `responses` / `anthropic`，归一规则同后端 protocol），命中该映射时覆盖 `backend.protocol`；`anthropic` 表示该映射不转换、Anthropic 原生直传。
4. Playground 预览、管理台脱敏视图、配置校验、README 与 env example 同步更新；单元/集成测试覆盖，现有行为回归不变。

**非目标**

- 不做别名链（别名 → 别名）、不做环引用；别名是纯引用，不支持"继承 + 局部覆写"（不按别名覆盖 mappings/default_backend/responseModel 等）。
- 不做后端（backend）级别名或引用。
- 不新增管理面写 API；一键切换复用现有 PUT `/_admin/api/endpoints`。
- `target_protocol` 只做三值覆盖，不引入格式矩阵/多跳转换框架。
- 不改 passthrough 直连语义、peak 窗口语义、乐观锁保存链语义。

**反目标（不能出现）**

- 别名出现快照/陈旧语义：改指向 reload 生效后，新请求必须立即按新目标处理（请求时解析保证）。
- 经别名访问与直连目标端点，除"入口 path、入站鉴权、统计绑定键归属"外行为不一致。
- 映射 `target_protocol` 影响未命中映射的请求；`conversionTarget` 对缺省映射的行为与现状完全一致。
- 别名校验漏网导致运行期解析失败——引用完整性必须在配置期拦截，失败保旧配置。

## 方案对比与选型（用户已拍板）

别名实现：

| 方案 | 做法 | 取舍 |
|---|---|---|
| **A（选中）** 薄指针，请求时解析 | 别名 = 带 `alias_target` 的端点；命中后运行期解析目标端点对象，下游全部使用目标对象 | 引用心智单一；别名与目标共享 endpoint/mapping 级高峰窗口（绑定键取目标 path）；无快照陈旧；改动集中在路由一处 |
| B 配置期物化 | `buildConfig` 把别名展开成目标端点的完整副本 | 下游零改动；但高峰窗口按别名 path 另开一池（与目标不共享），日志/视图是复制体，"引用"语义靠约定维持 |

映射协议覆盖：

| 方案 | 做法 | 取舍 |
|---|---|---|
| **映射字段覆盖（选中）** | `mapping.target_protocol` 覆盖 `backend.protocol` | 改动面小（决策函数加一参，仅两处调用）；高峰池不拆、凭据不重复 |
| 复制后端条目（现状绕法） | 同 target 同 key 不同 protocol 的两个后端 | 零开发，但 backendPeaks 拆池、凭据两份、配置漂移风险 |

## 用户已拍板 / 设计者自定

**用户拍板**

1. 别名走方案 A（薄指针、请求时解析、共享目标端点高峰窗口）。
2. `target_protocol` 带 `anthropic` 取值（该映射不转换直传）。
3. 改指向操作：JSON 手改 + reload 与管理页一键切换都要。

**设计者自定（可被纠正）**

1. 字段名 `alias_target`；值为目标端点 path **全等匹配**；定义顺序无关（校验在全部端点解析后统一做），但路由首中语义保持现状——别名 path 与目标 path（或任意端点）呈前缀重叠时数组靠前者优先，校验期发启动告警、不拒绝。
2. 别名端点字段白名单：`path`、`alias_target`、`inboundBearer`、`inboundApiKey`、`stripPathPrefix`。声明继承类字段（`protocol`/`mappings`/`default_backend`/`responseModel`/`peak`/`maxRetryAfter`）一律配置错误拒载（显式报错列出违规字段，不静默忽略）。
3. 委托规则：**入口（别名）端点贡献** `path`、`stripPathPrefix`（布尔，按别名自身 path 剥离，默认 false）、入站鉴权（自治）；**目标端点贡献** protocol 模式、mappings、default_backend、responseModel、peak（端点级与映射级窗口绑定键均取目标端点 path，别名与直连共享窗口）、maxRetryAfter。实现上即"路由解析出目标端点对象后，下游除路径剥离外一律使用目标对象"——`impersonator.js:1636-1638` 的路径剥离必须改用入口端点的 path/`stripPathPrefix`，这是唯一需要入口/目标分离的点。
4. 别名入站鉴权自治：别名自己可选配 `inboundBearer`/`inboundApiKey`；不配 = 免鉴权（透传模式按 path 命中，任何人可敲）。切换目标永不影响客户端钥匙。此语义需在 README 安全提示中写明。
5. `target_protocol` 归一：`responses` → `openai-responses`（与 backend.protocol 同规则，`config.js:204-215`）；取值白名单 `openai` / `anthropic` / `openai-responses`，非法值配置错误拒载（新字段从严，与坏正则拒载同哲学）；缺省 = 跟随后端。
6. `conversionTarget(endpoint, backendConfig, mapping = null)` 签名扩展：生效 protocol = `mapping?.target_protocol ?? backendConfig.protocol`；`openai` → `'chat'`、`openai-responses` → `'responses'`、`anthropic` 及其它 → `null`。端点非 anthropic-compat 时照旧直接返回 null（映射覆盖不作用于 passthrough 端点）。`anthropic` 取值效果 = 该映射请求完全走现有"convTarget = null"直传路径（路径不改写、无转换、无鉴权头清理），与现有"anthropic-compat 端点 + anthropic 后端"组合行为一致（含 count_tokens 路径，builder 核对现状并保持）。
7. 防御式兜底：运行期 `alias_target` 解析失败（理论上不可达，配置期已校验、applyNewConfig 原子替换）→ 500 + 错误日志，不放行。
8. 管理页交互：端点列表别名行显示"→ 目标 path"徽标与目标下拉（候选 = 全部非别名端点 path），选择后走现有保存链（乐观锁 rev 照旧）；JSON 编辑器内 `alias_target` 字段同样可编辑。映射编辑器加"协议覆盖"下拉（默认 = 跟随后端 / openai / responses / anthropic）。
9. Playground：入口可选别名端点；解析结果带 `viaAlias` 与 `resolvedTargetPath`（直连时为 null），前端渲染"经别名 → /target"委托链与按生效 protocol 的转换徽标（映射覆盖生效时标注"映射覆盖"）。
10. 抓包/日志：请求记录入口（别名）path；抓包元数据若实现成本低可加 `resolvedAliasTarget` 字段（builder 评估，可不做）。
11. 别名与映射覆盖可叠加：目标端点 anthropic-compat 且其某映射带 `target_protocol`，经别名访问同样生效（委托后行为与直连完全一致）。

## 详细设计

### 1. 端点别名

配置形态（ENDPOINTS env 数组与 ENDPOINTS_FILE 均支持）：

```json
{ "path": "/agent", "alias_target": "/ds", "stripPathPrefix": true }
{ "path": "/agent2", "alias_target": "/ds", "inboundApiKey": "sk-local" }
```

**config.js（校验/归一，buildConfig 内）**

- 识别别名端点：`path` 与 `alias_target` 同时存在。
- 互斥校验：继承类字段出现即抛错（错误信息列出违规字段名）。
- 引用校验：`alias_target` 必须全等匹配某个**非别名**端点的 path，否则抛错；在全部端点解析完成后统一校验（定义顺序无关）。
- 前缀重叠告警：别名 path 与目标端点 path（或任意端点 path）呈前缀关系时 `console.warn`（首中语义可能遮蔽，不拒绝）。
- 别名端点不产生新派生字段（无 mappings/peak，故无 `_peak`/`regex`）。
- 别名 path 撞 `/_admin` 沿用现有告警（config.js:232-234，通用逻辑天然覆盖）。

**impersonator.js（路由与委托）**

- 端点 find（1385-1402）照旧按**别名自身** path + 鉴权命中；命中别名后按 `alias_target` 全等解析目标端点对象；下游（protocol 判定、`resolveMapping`、default_backend、responseModel、peak 三级闸门、maxRetryAfter、抓包标签）全部使用目标对象；路径剥离（1636-1640）使用**入口端点**的 path/`stripPathPrefix`；目标路径拼装、后端解析不变。
- peak 绑定键（1553-1555）与赦免路由（391-405）因下游统一使用目标对象而自动共享窗口，无需单独修改。

**endpoints-store.js**

- `EP_FIELDS` 增加 `'alias_target'`；`mergeCredentials`/`validateNoDupPath`/掩码规则照旧（按 path 定位，别名条目同理参与）。

**admin.js / admin.html**

- `buildSanitizedConfig` 输出 `alias_target`（普通字段，无敏感值，不脱敏）。
- 端点列表/编辑器：别名行显示当前指向 + 目标下拉；候选 = 全部非别名端点 path；保存走现有 PUT 保存链。
- `resolvePlayground`：入口 path 为别名时先解析目标，再按目标端点模拟；返回结构增加 `viaAlias` 与 `resolvedTargetPath`（直连为 null）；前端渲染委托链。

### 2. 映射级协议覆盖（target_protocol）

配置形态：

```json
{ "pattern": "opus", "target_model": "claude-opus-x", "target_protocol": "responses" }
{ "pattern": "legacy-.*", "target_protocol": "anthropic" }
```

**config.js**

- `MAP_FIELDS` 增加 `'target_protocol'`；归一 `responses` → `openai-responses`；白名单校验（`openai`/`anthropic`/`openai-responses`），非法拒载；缺省 undefined。

**converters/shared.js**

- `conversionTarget(endpoint, backendConfig, mapping = null)`：生效 protocol = `mapping?.target_protocol ?? backendConfig.protocol`；映射见设计者自定 6。

**调用点（仅两处）**

- `impersonator.js:1570`：`conversionTarget(endpoint, backendConfig, mapping)`（mapping 可为 null，行为与现状一致）。
- `admin.js:279`（Playground）：同样传入命中映射。

**管理面**

- 映射编辑器（`admin.html:3043-3094`、`normalizeMap` 2106-2107）加协议覆盖下拉；脱敏视图（`admin.js:202-207`）带上字段；Playground 徽标（`admin.html:1381-1392`）在覆盖生效时标注"映射覆盖"。

### 3. 文档

- README：端点字段说明加 `alias_target`；协议转换节补映射级覆盖与优先级（映射 `target_protocol` > 后端 `protocol`）；免鉴权别名的安全提示。
- `impersonator.env.example`：ENDPOINTS 示例加别名条目；mappings 示例加 `target_protocol` 用例。

## 测试

- 单元（config）：别名互斥校验、引用存在性、目标非别名、前缀重叠告警；`target_protocol` 归一与非法值拒载。
- 单元（shared）：`conversionTarget` 覆盖优先级（mapping 缺省 / openai / responses / anthropic）、passthrough 端点不受影响。
- 单元（admin）：`resolvePlayground` 别名委托、`target_protocol` 徽标数据。
- 集成：别名路由（鉴权自治、stripPathPrefix 按别名 path 剥离、mappings/peak 继承、与直连共享高峰窗口）；改指向 → reload 后立即生效；`target_protocol` 三值端到端（chat / responses / 直传）；管理页保存链含 `alias_target` 字段落盘与脱敏回显。
- 现有全量回归；跑测试带 `TZ=Asia/Shanghai`（仓库惯例）。
