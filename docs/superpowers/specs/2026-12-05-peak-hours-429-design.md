# 高峰时段 429 拒答（peak hours gating）— 设计文档

日期：2026-12-05
状态：待评审
前置：2026-12-05-admin-console-design.md（sudo 写入 / ENDPOINTS_FILE 写链，已落地）

## 1. 背景与动机

部分模型供应商按时段计费（如 DeepSeek 高峰/低峰差价，低峰窗口外单价高数倍）。
运维者希望对指定目标配置「高峰时段」：段内请求不转发上游、直接本地返回 429，
保证只在低峰计费窗口产生消耗。两个补充诉求：

1. 供应商偶尔搞福利（限时免除峰时差价），需要「赦免」操作，两种形态：**赦免
   一次**（当前若在段内则赦免至本窗结束，否则赦免下一个高峰段这个窗次）或
   **赦免至指定时刻**（到指定日期时间前一律放行，跨多个窗次）。纯内存态、
   不回写配置、重启失效。
2. 高峰时段可在 `/_admin` 页面配置并持久化（走现有 sudo 写链）。

作用目标分三层：backend（凡解析到该后端即拦）、endpoint（该入口全部请求）、
mapping（入口内特定映射）。三层独立配置，任一层生效即拦（OR 语义）。

## 2. 目标 / 非目标 / 反目标

### 目标
- 三层（backend / endpoint / mapping）peak 配置，段内对携带模型名的请求本地
  429 + `Retry-After`（距本窗结束秒数），不建立上游连接。
- 窗口支持跨午夜（`start > end`，如 08:30–00:30）、一日多窗；可选 IANA 时区
  字段，缺省服务器本地时区。
- peak 配置走完整热重载管线（SIGHUP 与网页保存一致），校验失败保留旧配置。
- backend 层绑定经 ENDPOINTS_FILE 网页编辑并持久化（方案 B）；env 的
  `BACKENDS[id].peak` 作为未配 ENDPOINTS_FILE 部署的回退形态。
- 「赦免（一次 / 至指定时刻）/ 撤销赦免」：sudo 守卫的运行时内存态 API
  （仿抓包开关），审计日志，进程重启清零。
- Playground 解析预览附带 peak 判定结果（会拦/放行 + 原因）。

### 非目标
- 不做请求计数 / 配额 / 退避策略——纯时间闸。
- 按星期几过滤**已实现**（`days` 字段，1=周一..7=周日，缺省=每天）。
  > 口径订正(2026-12-11):本文原写"不做按星期几过滤（days 字段留待后续）"——实现已支持
  > `windows[].days`（校验/解析/判定/归属日语义见 `src/peak.js` 的 `windowDayMatch`）。
- 不做赦免的持久化（明确只内存）；不做赦免批量操作（逐绑定操作）。
- BACKENDS 的 target/apiKey 仍不进网页写路径；peak 编辑不触碰凭据。
- 不改变现有上游 429/529 透传与 `maxRetryAfter` 覆写行为。

### 反目标（出现即算失败）
- 赦免状态以任何形式落盘或回写配置文件。
- 赦免操作绕过 sudo，或凭据/ADMIN/SUDO 口令经 peak 路径回显。
- 高峰判定在热路径做正则匹配、重对象分配或同步 IO——每请求只做 O(绑定数) 的
  数值区间比较（窗口在 buildConfig 阶段预解析为分钟数）。
- 破坏「校验失败/写失败 → 保留旧配置」语义。
- 细层级配置意外放行粗层拦截（本设计无覆盖继承，OR 语义固定）。

## 3. 约束（来自现状，实现时不可违背）

- 零 npm 依赖；时区运算只用 `Intl.DateTimeFormat`（Bun 内建）。
- 请求级配置快照语义：判定只读 `cfg.*`（跨 await 不受热重载影响）。
- PUT `/_admin/api/endpoints` 写链顺序不变：401 → 403 sudo → 403 未配
  ENDPOINTS_FILE → 409 rev 快速路径 → `saveChain` 串行段（rev 重查 →
  `buildMergedEnv` → `mergeCredentials` → `validateNoDupPath` →
  `reshapeWhitelist` → 副本上 `buildConfig` 校验）→ `atomicWrite0660` →
  `reloadConfig` → rev 推进校验 → 审计。
- admin.html 原生 JS 无构建；XSS 纪律：外部可控字符串一律 `textContent`。
- 运行时内存态先例：`capState`（不进配置快照、API 启停即时、重启归零）、
  `loginFailures`（内存 Map）。
- 短路响应先例：`writeHead(4xx, {'Content-Type': 'application/json'})` +
  `{error: "..."}` 简洁 JSON；登录限流已有 429 + `Retry-After`。

## 4. 方案取舍

### 4.1 backend 层 peak 的存放位置（已定：B，扩展 ENDPOINTS_FILE）
- A：仅 env `BACKENDS[id].peak`，backend 层网页只读——不满足「网页配置 +
  持久化」，弃。
- B（选定）：ENDPOINTS_FILE 由裸数组演进为对象
  `{endpoints: [...], backendPeaks: {...}}`，读侧兼容旧数组；backend 高峰绑定
  进可写文件，三层全部网页可编辑。env 字段保留为回退（见 5.1 优先级）。
- 备选「独立 PEAKS_FILE」：完整但需复制 ENDPOINTS_FILE 全套机制（第二条写链、
  第二个文件与权限面、第二套 rev/审计），收益不成比例，弃。

### 4.2 多层叠加语义（已定：OR，不做覆盖继承）
请求按解析结果（mapping → endpoint → backend，细到粗）逐层评估；任一层
peak 生效且未豁免即 429。覆盖继承（细层 off 压过粗层 on）会让「默认只在低峰
消耗」的保证出现意外豁免口子，与动机相悖。赦免按绑定 key 独立生效：三层都配、
只赦免了 backend 层时，mapping 层仍在窗内则依旧拦——状态面板须能看出每层状态。

### 4.3 赦免存储（已定：进程内 Map）
文件/env 持久化均违背「不回写配置、重启失效」的明确要求；进程内
`Map<key, exemptUntilMs>`，模块级单例（对齐 `capState`），key 按配置标识寻址，
SIGHUP 重载后仍生效（key 未变即继续），重启清零。

### 4.4 拦截范围（已定：按方法过闸，不按「有无模型名」）
过闸条件：请求方法不属于 `{GET, HEAD, OPTIONS}`。理由：现有代码对非 POST-JSON
请求有路径尾段模型兜底（如 `GET /v1/models` 的尾段恰为 `"models"`），
「detectedModel 非空」会把模型列表查询也拦掉，破坏客户端初始化；反之若只认
header/body 来源，`POST /v1/complete/<model>` 这类模型只在路径里的真实消费
请求会漏闸。按方法划分两个方向都闭合：列表/健康类请求基本是 GET，消费类请求
基本是 POST——无模型名的 POST 到聊天后端同样是消费意图，默认拦（计费保护
宁可默认安全）。
mapping 层 peak 仅在现有映射语义生效处参与（POST-JSON 请求；与现有解析行为
一致，不为 peak 改动模型解析管线），backend/endpoint 层对所有过闸方法生效。

## 5. 设计明细

### 5.1 peak 数据模型与存放位置

peak 对象三层同构：

```json
{ "tz": "Asia/Shanghai", "windows": [{ "start": "08:30", "end": "00:30" }] }
```

- `tz` 可选，合法 IANA 时区名，缺省服务器本地时区；`windows` 1..16 项，
  `start`/`end` 严格 24 小时制 `HH:MM`，`start ≠ end`，`start > end` 表示
  跨午夜。buildConfig 阶段预解析为 `{tzResolved, windows: [{startMin, endMin}]}`。
- **`spillMin`（窗口溢出，0..30 整数分钟，缺省 1）**（2026-12-07 追加）：实际拦截
  窗口在配置窗口基础上前后各延伸该分钟数（上游实际进/出峰与官方定义存在分钟级
  偏移，边界缓冲默认开启；显式 `0` 关闭）。parse 阶段物化进分钟窗并模 1440 归一
  （延伸跨日的直窗自然落进跨午夜窗表达，判定/Retry-After/赦免的现有语义全部适用；
  带 days 的延伸跨日段归属起点日），重叠检测在延伸后的窗口上做（间隔 < 2×spill 的
  双窗即拒）。`windowsRaw` 保留原值供管理页回显，config 出口带生效 `spillMin`
  （displayPeak 恒写——缺席会让前端按缺省物化，显式 0 回写时漂移成 1）。
- backend 层：env `BACKENDS[id].peak`（回退形态，热重载支持）或
  ENDPOINTS_FILE 对象形态的 `backendPeaks[id]`（网页编辑）。
- endpoint 层：`endpoint.peak`；mapping 层：`mapping.peak`（两处均在 env
  `ENDPOINTS` 与 ENDPOINTS_FILE 通用，共享同一校验器）。
- 值为 `null` 或缺席 = 不限制。

**优先级（对齐既有 ENDPOINTS_FILE 语义）**：ENDPOINTS_FILE 一旦配置存在，
env 中所有 `BACKENDS[id].peak` 一律不生效（文件数组旧形态 = backendPeaks
视为空）；env 确实写了 peak 字段时打告警日志（对齐「env 里再写 ENDPOINTS
不再生效」的告警）。实现上文件 `backendPeaks` 注入 mergedEnv 内部保留键
`BACKEND_PEAKS`；该键列入保留键列表，任何 env 层手写即重载拒绝/启动退出
（配置错误宁可拒绝）。

**校验**（buildConfig，失败抛错 → 启动退出 / 重载保旧 / PUT 400）：
- `validatePeak`：对象形状、windows 数量与格式、时区合法性
  （`Intl.DateTimeFormat` 试构造）、`start ≠ end`；**窗口两两不重叠**
  （跨午夜窗归一化为 `[start,1440)+[0,end)` 后比较；端点相接不算重叠）。
  重叠即配置错误——「该窗本次结束时刻」与 Retry-After 依赖窗口唯一性，
  宁可拒绝也不在运行期猜。
- `backendPeaks` 每个 key 必须存在于 BACKENDS（引用完整性，对齐
  `mapping.target_backend` 校验，配置期报错而非运行期 502）。
- `EP_FIELDS` 加 `peak`、`MAP_FIELDS` 加 `peak`，`reshapeWhitelist` 同步。

### 5.2 判定与短路

- 插入点：backendConfig 解析之后、协议转换判定之前（impersonator.js 现后端
  存在性检查 502 短路与 [C-2] 之间）。
- 顺序：mapping（若命中）→ endpoint → backend，细到粗；层 peak 存在且
  `inWindow(now)` 且 `exemptUntil ≤ now` → 429 短路。
- 响应：`429` + `Retry-After: <ceil(秒)>`（距当前窗结束时刻，钳制 ≥1）+
  `{'Content-Type': 'application/json'}`，body `{error: "Rate limited: peak hours"}`
  （风格对齐现有短路；SDK 依状态码与 Retry-After 退避，不依赖协议形错误体）。
- 日志走 `cfg.log.rateLimit`（与上游 429/529 同开关），含命中级别人 key、
  窗口摘要、Retry-After 值。
- 判定函数纯函数化（`inWindow(minuteOfDay, win)`、赦免时点计算均注入 now），
  便于单测。
- 本地 429 的抓包/请求流记录行为与既有 4xx 短路一致，不特判；`mapping`
  变量需小幅提升作用域供判定读取（不改解析逻辑本身）。

### 5.3 时区与窗口计算（零依赖）

- 「tz 当前时刻」：`Intl.DateTimeFormat('en-CA', {timeZone, hour12:false,
  hour:'2-digit', minute:'2-digit'})` → 分钟数；tz 缺省时直接用本地 `Date`。
- `inWindow(m, {startMin, endMin})`：正序 `startMin ≤ m < endMin`；跨午夜
  `m ≥ startMin || m < endMin`。
- Retry-After 与赦免时点需要「tz 下某分钟 → epoch」换算：formatToParts 取
  tz 下 Y-M-D-H-M-S 与 UTC 对比求 offset。DST 切换日存在小时级误差
  （中国无 DST；实现注释注明该近似）。
- 赦免时点语义（定案）：操作时刻在某窗内 → 该窗**本次**结束时刻；不在任何
  窗内 → 下一个将开始的窗（含跨午夜窗今晚的开始）的结束时刻。

### 5.4 赦免（内存态）与 API

- 模块级 `peakExempts = new Map()`：key → exemptUntilEpochMs。不进 cfg
  快照；绑定删除后残留条目无害（列出时惰性清理）。
- key 规则（稳定标识，重载后不漂移）：backend `b:<id>`；endpoint `e:<path>`；
  mapping `m:<epPath>::<pattern>`。同 endpoint 同 pattern 的重复映射共享一条
  豁免（可接受，文档注明）。
- `POST /_admin/api/peak/exempt`：body `{level, key, mode, until?}`——
  `mode:'once'` 无附加参数，服务端按 §5.3 语义计算窗次结束时刻；`mode:'until'`
  必带 `until`（绝对时刻 epoch 毫秒），须晚于当前时刻否则 400。两种形态殊途同归：
  Map 里写同一个 `exemptUntil`（后写覆盖先写），撤销即删除。sudo 守卫 +
  `endpointsFileAvailable` 无关（内存态不依赖文件）；写审计日志（console.log，
  对齐抓包审计，含 mode 与 until）；响应 `{exemptUntil}`。
- `POST /_admin/api/peak/revoke`：同参，删除条目；sudo + 审计。
- 状态展示不新增轮询流：GET `/_admin/api/config` 增加 `peak` 段——全部已知
  绑定 `{level, key, label, source: 'file'|'env', effective: bool, tz,
  windowsRaw(原始 HH:MM), tzRaw, spillMin, exemptUntil}`（出参字段名是 **`windowsRaw`**，
  承原始 `HH:MM` 供管理页回显；同文件 §5 已写明"windowsRaw 保留原值"——
  此处原文误写成 `windows`，2026-12-11 订正）；`effective=false` 即「env peak 被
  ENDPOINTS_FILE 覆盖」的条目，面板照列但显式标注「未生效（被文件覆盖）」
  且禁用赦免/撤销按钮——防止运维者误以为该后端受保护。前端本地按分钟粒度
  计算在窗状态并渲染（抓包倒计时同款手法）。
- 赦免时刻的展示与输入均用浏览器本地时区（datetime-local 控件解析为绝对
  epoch 提交，展示时附本地时区标注）；peak 窗口时间默认换算为浏览器时区墙钟
  展示（配置时区与浏览器相同、或任一侧时区不可知时原样展示），尾注换算来源、
  配置原值进 title 提示，两者并存各有标注，不混排。

### 5.5 前端（admin.html 内演进）

- 配置查看区新增「高峰时段」面板：三层全部绑定列表——目标 / 来源(file/env) /
  时段摘要（默认按浏览器时区换算，如配置 `09:00–18:00 Asia/Shanghai` 在北京时区
  浏览器显示 `09:00–18:00 · Asia/Shanghai`、在 UTC 浏览器显示
  `01:00–10:00 · UTC（换算自 Asia/Shanghai）`，悬停 title 见配置原值；days 按
  起点日归属同步平移）/ 状态（`段内·剩 mm` / `段外` /
  `已赦免至 <时刻>`）/ 操作（赦免一次 · 赦免至…（datetime-local 选择）· 撤销，
  仅 sudo 提权后可用）。
- 编辑入口：endpoint / mapping 编辑模态各加 peak 字段（复用窗口列表编辑构件，
  新建 `buildPeakEditor`）；backend 表格行加「高峰」按钮开独立模态——只含
  peak 字段，PUT payload 增加 `backendPeaks`，走同一条保存链。
- `working` / `lastSaved` / `normalizeEp` / isDirty 扩展 `backendPeaks`；
  保存流 payload 为 `{rev, endpoints, backendPeaks}`（对象形态写盘，旧数组
  形态文件在首次保存时自动升级）。
- Playground（POST /resolve）响应增加 peak 判定：按当前时刻模拟三层评估，
  展示「将拦截（层级+窗口）/ 放行 / 已赦免至 …」。

### 5.6 与现有写链的兼容

- `readEndpointsFile`：读侧兼容数组（→ `{endpoints, backendPeaks:{}}`）与
  对象两种形态；坏 JSON / 缺失仍按现有语义硬失败。
- `applyEndpointsFile`：对象形态时注入 `mergedEnv.ENDPOINTS` 与
  `mergedEnv.BACKEND_PEAKS`；env peak 覆盖告警在此处打。
- `buildSanitizedConfig`（GET config）同步暴露三层 peak 与 `peak` 运行态段。
- rev / saveChain / 0600 原子写 / 审计全部复用，不动。
- PUT payload `backendPeaks` **必填**（可为 `{}`）：缺席一律 400 拒绝。整体
  替换语义下「缺席=清空」会让升级前打开的旧管理页标签页在一次保存里静默抹掉
  全部 backend 层计费保护；「宁可拒绝」让旧标签页保存失败并强制刷新。注意
  旧标签页对 endpoint/mapping `peak` 字段存在同类固有覆盖风险（白名单整形
  天然丢弃未知字段），与既有端点编辑的 rev 缓解同源——升级部署后应刷新管理
  页，README 部署注意事项提及。

## 6. 新 env 键汇总

| 键 | 形态 | 说明 |
|---|---|---|
| `BACKENDS[id].peak` | JSON（peak 对象） | backend 层回退形态；ENDPOINTS_FILE 存在时不生效（有告警） |
| `BACKEND_PEAKS` | — | **保留内部键**：仅由 ENDPOINTS_FILE 注入；env 手写即配置错误（启动退出/重载拒旧） |

（endpoint/mapping 的 `peak` 字段与 `backendPeaks` 文件区段不是 env 键，
随 `ENDPOINTS`/ENDPOINTS_FILE 走。）

## 7. 新 API 汇总

| 方法 路径 | 鉴权 | 作用 |
|---|---|---|
| `POST /_admin/api/peak/exempt` | admin + sudo | `{level, key}` → 赦免当前/下一窗次（内存），返回 `exemptUntil`；审计 |
| `POST /_admin/api/peak/revoke` | admin + sudo | `{level, key}` → 撤销赦免；审计 |
| GET `/_admin/api/config`（扩展） | admin | 增加 `peak` 段（绑定列表 + 运行态） |
| PUT `/_admin/api/endpoints`（扩展） | admin + sudo | payload 增加 `backendPeaks`；endpoints 映射增加 `peak` 字段 |
| POST `/_admin/api/resolve`（扩展） | admin | 响应增加 peak 判定 |

## 8. 测试计划

- **单元**（node:test）：`validatePeak`（格式/时区/数量上界/start≠end）；
  `inWindow`（正序、跨午夜、边界含头不含尾）；tz 分钟数与 epoch 换算；
  key 规则；赦免时点（窗内→本窗末 / 窗外→下窗末，含跨午夜窗）。
- **集成**（spawn 子实例，仿 test-admin-integration.js）：
  - 配 endpoint peak（tz 取 UTC、窗口覆盖测试时刻）→ POST 请求 429 +
    `Retry-After` 头 + echo 上游 `__requests` 零转发断言；`GET`（如
    `/v1/models` 列表类）放行；
  - `POST peak/exempt`（once）→ 放行至本/下一窗次结束、过后复拦；`until`
    形态 → 跨多个窗次持续放行、时刻过后复拦，`until` 早于当前时刻 → 400；
    `revoke` → 复拦；SIGHUP 后豁免仍在；重启子实例后豁免清零；
  - backend 层 `BACKENDS[id].peak` 生效；配 ENDPOINTS_FILE（对象形态含
    backendPeaks）后 env peak 失效并有告警；`backendPeaks` 引用未知 backend
    → PUT 400 / 重载拒旧；
  - 旧数组形态文件可读，首次保存升级为对象形态。
- **e2e**（Playwright + mock 上游）：UI 配置 peak → 保存 → 代理请求 429 →
  状态面板显示段内 → 赦免按钮 → 放行 → 撤销 → 复拦。

## 9. 文档更新

- README「管理页面」节增「高峰时段拒答」小节（含赦免语义与重启失效说明）；
  「配置热重载可重载项」列表补 peak 字段。
- `impersonator.env.example`：`BACKENDS` 增 `peak` 字段注释与示例；
  `ENDPOINTS` 示例补 endpoint/mapping peak 注释；ENDPOINTS_FILE 段补对象
  形态与 `BACKEND_PEAKS` 保留键说明。

## 10. 留给实现者的决策——**已于实现时定稿**,2026-12-11 逐条回填

> 口径订正:原文是"留给实现者的决策",实现早已全部落地。逐条回填如下。

- tz offset 换算的具体实现与 DST 注释写法 → **首估 + ±1h 三点采样 offset + 回读合法性校验**的
  候选枚举(`src/peak.js` 的 `epochCandidatesForTzMinute`);DST 近似取舍与残余误差在模块头注释里写明。
  `Intl` 老版本 Bun 的行为 → 依赖 `Intl.DateTimeFormat` 的标准行为,不做额外兼容分支。
- 日志/审计措辞 → 拒答日志含**级别 / 目标 / 窗口摘要 / Retry-After**
  (窗口摘要取配置的原始 `HH:MM` + spill 标注 + 中文星期,见 `src/peak.js` 的 `windowSummary`)。
- 状态面板刷新粒度 → **本地分钟级重算,不新增请求**:挂在既有的 `renderAdminState` 每 tick 上,
  按指纹(绑定数据 + canEdit + sudoLive)变化才重建 DOM。
- 豁免 Map 惰性清理的触发点 → **列绑定时顺手清**(绑定消失即清,避免幽灵条目)。
- e2e 用例切分与 mock 规则文件组织 → `tests/e2e/specs/peak-gating.spec.js` +
  `tests/e2e/mock-rules.json`;集成层在 `tests/integration/test-peak-integration.js`(多实例)。
- 测试时钟注入接口的形态 → **纯函数注入 now**,不做全局 mock 时钟
  (`minuteOfDayInTz` / `pickGateHit` / `retryAfterSec` 等都接 `nowMs` 参数)。

## 11. builder check 落定记录（设计者拍板，2026-12-05）

builder check 提出 4 问，均属实现正确性/契约层面，按项目既有哲学拍板如下
（正文 §4.4 / §5.1 / §5.2 / §5.4 / §5.6 已同步）：

1. **过闸判定与路径尾段兜底的矛盾**：改为按方法过闸（非 GET/HEAD/OPTIONS），
   不以「有无模型名」为标准；mapping 层维持仅在现有映射生效处参与。
   （见 §4.4）
2. **PUT 缺 `backendPeaks` 语义**：缺席一律 400。整体替换 + 宁可拒绝，
   杜绝旧标签页静默清空计费保护；旧标签页对 endpoint/mapping peak 的固有
   覆盖风险以部署注意事项（升级后刷新页面）缓解。（见 §5.6）
3. **重叠窗口的「该窗结束时刻」歧义**：校验期直接拒绝重叠窗口（跨午夜归一化
   后比较，相邻不算重叠），运行期不做「取最早/最晚结束」的猜测。（见 §5.1）
4. **不生效 env peak 的面板呈现**：照列 + 「未生效（被文件覆盖）」徽标 +
   禁用赦免按钮，config API 每条带 `effective` 标志。（见 §5.4）

## 12. 修订拍板记录（2026-12-05）

- **赦免模式扩展（需求方拍板）**：赦免由单一「一次」扩展为两种形态——
  `once`（当前/下一窗次）与 `until`（至指定日期时刻前一律放行）。内存态
  本就只存 `exemptUntil` 时间戳，两形态统一为「算出或直给时间戳」，后写覆盖、
  撤销即清。（见 §1/§2/§5.4/§5.5/§8）
- **过闸标准确认（需求方问询）**：`GET /v1/models` 列表类请求**放行**——
  按方法过闸（§4.4），GET/HEAD/OPTIONS 永不拦；模型仅在路径中的 POST 消费
  请求（如 `POST /v1/complete/<model>`）照拦。
