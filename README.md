[English](README.en.md) | 简体中文

# Impersonator Proxy

![CI](https://github.com/bhxch/impersonator/actions/workflows/ci.yml/badge.svg)

AI 模型代理网关，支持多后端、多端点、模型映射和 Anthropic↔OpenAI Chat / Anthropic↔OpenAI Responses 协议转换。

## 项目特点

与 cc-switch、magpie 等切换式工具不同（同一时刻全局只有一套端点配置生效），本项目以常驻服务形式**同时暴露多组映射端点**：

- 多组预设端点并存，启动具体 agent 前设置不同 env（如 `ANTHROPIC_BASE_URL` 指向不同入口）即可使用不同的预设端点
- 一台机器上不同会话可同时使用不同映射，互不干扰，无需来回切换配置
- 模型映射与协议转换（Anthropic↔OpenAI Chat / Anthropic↔OpenAI Responses）均在网关侧完成，客户端无感
- 端点级 `responseModel` 选项可控制响应中的模型名透传上游真实名（默认）还是回写客户端请求名，直连与协议转换均支持
- 端点别名（`alias_target`）让多个入口共享同一份端点配置、运行时可切换指向；映射级 `target_protocol` 可为单个映射覆盖协议转换目标；端点与映射可加 `disabled` 临时停用
- 内嵌管理控制台 `/_admin`：脱敏查看后端/端点配置，Playground 预览模型映射解析，可选口令保护；可选 sudo 模式解锁网页端点编辑与定时抓包，另有日志与请求流实时视图，以及落盘抓包结果的归档浏览

端点与映射的具体配置见 `impersonator.env.example`，多会话多端点的使用实践见
[docs/multi-session-best-practices.md](docs/multi-session-best-practices.md)。

## 请求体处理与压缩报文

代理按端点配置把请求体分三档处理：

- **快路径**（无模型映射、无 `responseModel: requested` 需求、无协议转换）：**不读请求体**，`Content-Length`/`Content-Encoding` 等头部与正文**字节级原样透传**。非法 JSON、超大（>100MB）请求体不再由网关拦截——语义交上游裁决。
- **只读模型名**（配了 `mappings` 或需要从 body 取模型名）：缓冲并按需解码后用增量 JSON 扫描器取顶层 `model`，**原字节转发**（含压缩体原样）；JSON 非法 → `400 Invalid JSON body`，线上字节 >100MB 或解码输出 >100MB → `413 Payload too large`。
- **改写 / 协议转换**（`target_model` 命中 / anthropic-compat）：仅命中映射时**只替换顶层 `model` 值**（其余字节——空白、键序、其他字段——逐字节保留）；协议转换仍全量转换。

带 `Content-Encoding`（gzip/deflate/br/zstd，多层按序支持）的 JSON 请求体：需要处理的档按声明链**逆序解码 → 处理 → 按原链压回**（`Content-Encoding` 保留、`Content-Length` 重算）；**内容未改的档原样透传原始压缩字节**（不解压→重压）。头声明与实际不符（谎报）：一层都没解成且原文是合法 JSON → 按明文处理并剥掉 `Content-Encoding`；解过至少一层后失败 → `400`。解压输出上限 100MB（防压缩炸弹，超限 `413`）。

`Accept-Encoding` 原样透传；仅 `responseModel: requested` 改写或协议转换时删除（避免响应需要解压/字节检索）。

## 协议转换

端点为 `anthropic-compat` 时，网关按**生效协议**决定转换目标：缺省取命中后端（含经模型映射切换到的后端）的 `backend.protocol`，映射声明了 `target_protocol` 时以映射为准（优先级：映射 `target_protocol` > 后端 `protocol`）：

- `openai`（默认）：Anthropic Messages ↔ OpenAI Chat Completions，路径 `/messages` → `/chat/completions`
- `openai-responses`（配置别名 `responses`）：Anthropic Messages ↔ OpenAI Responses，路径 `/messages` → `/responses`
- `anthropic`：Anthropic 原生透传，不转换

协议转换仅对 Anthropic Messages 路径生效：请求路径以 `/messages` 结尾（`/messages`、`/v1/messages` 或带端点前缀的对应路径）以及 `/messages/count_tokens`。同一端点上的其他路径（如 OpenAI Chat 的 `/v1/chat/completions`）按 OpenAI 形态原样透传——请求体、响应与凭据头都不改写。

映射级 `target_protocol` 可取值 `openai` / `openai-responses`（输入简写 `responses` 自动归一）/ `anthropic`，非法值配置校验拒载，缺省 = 跟随后端 `protocol`；只影响命中该映射的请求。取 `anthropic` 时该映射不转换、原样直传（路径不改写、转换头不清理），与「anthropic-compat 端点 + anthropic 后端」行为一致。该覆盖仅在端点 `anthropic-compat` 时生效——`passthrough` 端点仍零转换。

映射缺 `target_backend` 时现回退到端点 `default_backend`（此前这类配置合法但运行期必 502）；两者皆空时仍 502 `Backend not configured`。回退对全部缺 `target_backend` 的映射生效（不限于带 `target_protocol` 的映射），Playground 同口径。

非流式 JSON、SSE 流与错误体均转回 Anthropic 形态；`count_tokens` 在转换端点本地估算；`responseModel: requested`、模型映射、高峰闸门、抓包与管理面照常工作。两种转换的出站请求均将 `x-api-key` 改写为 `Authorization: Bearer`（已有 `Authorization` 时保留之并删除 `x-api-key`），并清理 Anthropic 专属及 SDK 特征头（`anthropic-version`、`anthropic-beta`、`x-stainless-*` 等）。Responses 响应侧对第三方网关常见的简化事件流做宽容解析（缺 `response.created`、仅 `output_text.delta`、仅 `output_item.done`/`response.completed` 带完整 output、`[DONE]` 收尾、缺 usage 等均可处理）。

已知损失：

- `stop_sequences` 不生效（Responses 无等价参数）
- assistant 历史中的 `thinking` / `redacted_thinking` 不转发；响应 thinking 块的 `signature` 为空字符串
- `cache_control` 语义不映射（不发送 `prompt_cache_key`）
- Responses `annotations`（`url_citation`）不转 Anthropic citations；`refusal` 转为 text 块，`stop_reason` 可为 `refusal`
- Anthropic server / built-in tools 跳过（不映射为 Responses 内置工具）；上游 function 工具名被清洗时在响应中还原原名
- 未知 output item 类型、未知消息块类型忽略不报错
- 第三方网关若对 `reasoning.summary`、`text.format`、`store` 等标准字段不兼容，属该网关实现差异，网关不做自动降级重试

## 端点别名（alias_target）

端点配置加 `alias_target`（值 = 目标端点 path，全等匹配）即成为别名端点——它是**薄指针**，不复制配置：命中别名的请求在运行期解析到目标端点，除入口 path、入站鉴权与观测字段外，行为与直连目标端点完全一致。目标必须是非别名端点，禁止别名链与环（指向自身同样拒绝）；引用完整性在配置期校验，失败会拒绝启动/重载并保留旧配置；别名 path 与其它端点 path 呈前缀重叠时仅告警（路由按数组顺序首中，靠前者优先）。

- **可配字段**：仅 `path`、`alias_target`、`stripPathPrefix`、`inboundBearer`、`inboundApiKey`、`disabled`。其余行为字段（`protocol`、`mappings`、`default_backend`、`responseModel`、`peak`、`maxRetryAfter`）全部继承目标端点；别名上声明其**实质覆盖值会被配置校验拒载**，等价缺省值（如 `protocol: "passthrough"`、`mappings: []`、`default_backend`/`peak`/`maxRetryAfter` 缺省或为 null、`responseModel: "upstream"`）放行（兼容管理页往返序列化）
- **行为继承**：protocol 模式、mappings、default_backend、responseModel、peak 与 maxRetryAfter 均取目标端点；**路径剥离按别名自身 path** 与 `stripPathPrefix` 执行（默认 false）。别名与映射级协议覆盖（`target_protocol`）可叠加：经别名访问与直连目标端点行为一致
- **入站鉴权自治**：别名的 `inboundBearer` / `inboundApiKey` 独立于目标端点，未配置即免鉴权（按 path 命中，任何能访问服务的人均可敲）。⚠️ 安全提示：对外暴露时请给别名配置入站凭据，或确保其仅内网可达；切换目标端点不会改变别名自身的入站钥匙
- **共享高峰窗口**：别名不另开高峰窗口池——经别名访问命中的端点级与映射级 peak 绑定键均取**目标端点 path**，与直连目标共享同一窗口（赦免互通）
- **运行时改指向**：① 手改 `ENDPOINTS_FILE` 后 `systemctl reload impersonator`（SIGHUP）或调 `POST /_admin/api/endpoints/reload`（需 sudo 提权）；② 管理页端点列表中别名卡片的下拉「切换别名目标端点」→ 点工具栏「保存」（走现有 PUT 保存链）。两种方式均对后续请求立即生效
- **观测**：日志的 `入口:` 字段与抓包 `endpoint` 标签均取**别名（入口）path**（记录客户端实际敲的门）；日志的 Token 是否记录取决于入口端点是否配置入站凭据（未配置才记 Token，与目标端点无关）；抓包记录另带 `resolvedAliasTarget`（目标端点 path，直连为 `null`）；抓包大 body 页的 `X-Capture-Endpoint-Protocol` 取目标端点协议

## 端点与映射禁用（disabled）

端点对象与映射对象均可加可选布尔字段 `disabled`（缺省或 `false` = 启用；非布尔值配置校验拒载）：

- **禁用端点**：请求命中该端点（含经别名命中且目标端点禁用）返回 404 `{"error":"Endpoint disabled"}`，**不向后匹配其他端点**、不转发上游。入站凭据判定先于禁用判定（凭据不符沿用现状：401 或继续匹配后续端点）。
- **禁用映射**：解析时跳过该映射，继续尝试后续映射；全部不中则回退端点 `default_backend`，模型名保持原样。全部映射禁用等价于无 mappings（passthrough 快路径）；禁用映射的映射级 peak 不参与高峰判定。
- **别名**：别名自身可禁用；目标端点禁用时经别名访问同样 404。`disabled` 属别名可配字段。
- **高峰**：禁用端点/映射不列入高峰绑定面板，对其 `once` 赦免返回 404；既有赦免记录随配置轮询惰性清理（含 `until` 预授），重新启用不自动恢复。
- **重载与审计**：写在 `ENDPOINTS` 或 `ENDPOINTS_FILE` 中，SIGHUP、`POST /_admin/api/endpoints/reload`、管理页保存三条路径均生效并输出 `禁用状态变更` 审计日志；非法取值使整份配置被拒（reload 保旧）。
- **管理页**：禁用卡片/映射行显示 `已禁用` 徽标（别名目标禁用显示 `目标端点已禁用`）并置灰；编辑模式卡片/映射行操作区提供「禁用/启用」切换、端点/映射编辑器有 `disabled` 复选框（改完点「保存」生效）；Playground 端点下拉对有效禁用项标注 `（已禁用）`，解析返回「端点已禁用」。

```json
{ "path": "/api", "disabled": true, "mappings": [
  { "pattern": "^legacy-.*$", "target_model": "new-model", "disabled": true }
] }
```

## 管理页面

浏览器访问 `http://<host>:<port>/_admin`。管理页共五个页面入口：

- **`/_admin` — 配置管理**：脱敏查看 + 网页编辑，顶栏含提权/抓包/Playground 入口（见下）
- **`/_admin/log` — 日志实时流**：管理页运行日志的滚动视图，支持搜索与按类过滤
- **`/_admin/capture` — 请求流**：抓包记录的只读观测页
- **`/_admin/archive` — 归档浏览**：浏览落盘的抓包文件（选文件 → 浏览记录 → 筛选/搜索 → 看详情 → 导出单条）
- **`/_admin/capture/body` — 大 body 独立页**：被截断或超 2MB 的 body 在独立页用虚拟滚动看（`?id=&file=&side=`，正文取数需 sudo 提权）

**配置管理**（`/_admin`）：

- **配置查看**：后端表格与端点卡片，所有 token 类字段（`apiKey` / `inboundBearer` / `inboundApiKey`）脱敏展示，完整值永不出服务端；`backend.target` 中的内嵌凭据同样被剥离
- **折叠交互**：「后端」「高峰时段」两个区块的标题行带折叠钮，整块收起只留标题（折叠态记浏览器 localStorage，跨刷新保留）；「端点」标题行带「折叠全部 / 展开全部」，一键开合所有端点卡片（与卡片自身的折叠钮共享同一份按 path 的记忆；筛选激活时端点一律展开，此时两钮禁用）
- **Playground**：选择端点（含别名端点，结果给出「经别名 → /目标」委托链）、输入模型名，预览映射解析结果（命中的 pattern、目标后端、最终模型名、是否协议转换；映射 `target_protocol` 覆盖生效时标注「映射覆盖」），不发真实请求，解析逻辑与代理行为一致
- **访问保护**：`ADMIN_PASSWORD`（可选）——配置后所有管理 API 需口令登录，JWT 会话（7 天，HttpOnly Cookie，作用域 `Path=/_admin`）；不配置则页面完全开放，**仅建议纯内网使用，经反向代理对外暴露时务必配置强口令**。登录失败有限流（同源 15 分钟内连败 5 次锁 5 分钟）。`ADMIN_COOKIE_SECURE=true` 可为会话 Cookie 加 `Secure` 标志（前置 TLS 反代时）

注意：运行期必须随 `src/` 一并部署的有两处——`public/admin.html`（页面本体，主程序从自身所在 `src/` 的同级 `public/` 读取；缺失时管理页面不可用，启动与访问时有日志提示，代理功能不受影响）与 `src/viewer/`（浏览器与 node **共用**的纯逻辑模块：JSON 增量扫描器 / SSE 组装器 / 族解析器，管理台经 `/_admin/viewer/<name>.js` 加载；缺失时页面的族专用视图、SSE 组装与大 body 增量扫描不可用）。管理台 CSP 相应放宽一档为 `script-src 'unsafe-inline' 'self'`——`'self'` 只放行本服务自己提供的同源模块，页面仍不引用任何外部 CDN。端点 `path` 以 `/_admin` 开头会与管理页面冲突，属配置错误。

### sudo 模式（端点网页编辑与抓包）

配置 `SUDO_PASSWORD`（独立于查看用的 `ADMIN_PASSWORD`，建议取不同值）后，管理页面解锁写能力；未配置则维持只读，所有写接口一律 403：

- **提权**：写操作前需输入 sudo 口令提权（`POST /_admin/api/sudo`），会话 15 分钟（HttpOnly Cookie，独立于登录会话），过期重新提权；提权失败与登录共享同一套 IP 限流。`ADMIN_PASSWORD` 未配置（页面开放）时写接口同样被 sudo 口令挡住——写权限有且只有这一把钥匙
- **端点网页编辑**：新增/编辑端点与映射、按 pattern / target_model 查找替换与批量改目标后端的批量操作；端点卡片可折叠（按 path 记忆），端点与映射行可拖拽排序（鼠标拖动手柄，触屏长按后拖动；顺序写入保存链，↑/↓ 按钮保留）；保存经完整校验（凭据含掩码形态值、重复 path、坏正则、引用缺失均 400 拒绝）后 0660 原子写 `ENDPOINTS_FILE` 并热重载，全程审计日志；乐观锁（rev）防并发覆盖，过期提交返回 409 并附最新 rev；别名端点卡片带「别名 → 目标 path」徽标与「切换别名目标端点」下拉（改完点「保存」生效），新建/编辑端点模态可选 `alias_target`（留空 = 普通端点），映射编辑器带「协议覆盖」下拉（跟随后端 / openai / openai-responses / anthropic）；保存校验同时覆盖别名可配字段与引用完整性；端点卡片与映射行支持 `disabled` 禁用/启用切换（显示「已禁用」/「目标端点已禁用」徽标并置灰，编辑器有 `disabled` 复选框；改完点「保存」生效）
- **重载配置**：工具栏「重载配置」按钮（`POST /_admin/api/endpoints/reload`）仅重读 `ENDPOINTS_FILE` 并热重载，env 层维持原认知（systemd 等托管启动下进程 env 已固化，不必也不应重读 env 文件层）——agent/脚本直接修改配置 JSON 后调它即可免 SIGHUP 生效；重载前全量校验（JSON 语法 → 配置规则），失败保旧并返回首个具体错误，页面有未保存更改时先确认丢弃；重载同步页面禁用状态，禁用变化输出 `禁用状态变更` 审计日志
- **抓包开关**：见下方[抓包](#抓包)章节

**`ENDPOINTS_FILE` 建议与 `ENV_FILE` 同用**：两种配置形态均支持热重载——`ENDPOINTS_FILE` 经 systemd `Environment=`（进程 env）配置而 `ENV_FILE` 未设时，SIGHUP 与网页保存同样正常重读配置；仍推荐同用，把全部配置统一纳入文件分层（第一文件敏感 key + 可写端点文件）管理。注意 `ENV_FILE` 有值但列表内文件全部不可读时，重载维持降级（仅刷新管理页面，不重读配置，对齐 nginx 防部分残缺语义）。

### 高峰时段拒答

高峰时段（peak）让网关在配置的时间窗口内对请求本地短路 429（不转发上游），用于在计费上游的高峰/限频时段主动停手。绑定三层，任一层在窗即拦（细到粗评估：映射 → 端点 → 后端）：

- **后端**：`BACKENDS[id].peak`（env 配置）或 `ENDPOINTS_FILE` 的 `backendPeaks` 区段（文件配置）——该后端的消费请求在窗内拒答
- **端点**：`endpoint.peak`——该入口的消费请求在窗内拒答
- **映射**：`mapping.peak`——仅命中该映射的请求在窗内拒答

经别名端点访问时，端点级与映射级绑定键均取**目标端点 path**，与直连目标共享同一高峰窗口（赦免互通）；别名自身不可配置 peak。

配置形态 `{ "tz": "Asia/Shanghai", "windows": [{ "start": "08:30", "end": "00:30" }] }`：`tz` 可选（缺省服务器本地时区）；`HH:MM` 严格两位 24 小时制（拒 `8:30` / `24:00`）；窗口 1..16 个、**按溢出延伸后**两两不重叠（相邻不算）；`start` 不得等于 `end`，`start > end` 即跨午夜窗。全天拒答用双窗表达：`00:00–12:00` + `12:00–00:00`（须配 `"spillMin": 0`，任何溢出都会使延伸重叠）。

**窗口溢出（`spillMin`，0..30 整数分钟，缺省 1）**：实际拦截窗口在配置窗口基础上前后各延伸该分钟数（如官方 `01:00–04:00` + 1 → `00:59–04:01`）——上游实际进/出峰时刻与官方定义存在分钟级偏移，边界缓冲默认开启；显式 `0` 关闭。`Retry-After`、赦免至窗次结束、Playground 判定与管理页时段摘要均按延伸后窗口计算；带 `days` 的窗延伸跨日段按起点日归属（与跨午夜窗既有语义一致）。

**周几（`days`）**：每窗可选 `"days": [1,2,3,4,5]`（ISO 周几，1=周一 … 7=周日），缺省/全选=每天；跨午夜窗按起点日归属（周五 `22:00–次日 02:00`、`days:[5]`：周六凌晨 00:30 仍在窗内，周六晚 22:00 不在——那属于周六自己的发生日）。管理页端点/映射/后端高峰编辑器内每窗带周几勾选（默认全选）。

**节假日过滤（`holiday: "cn"`，即「非中国法定节假日」方案）**：peak 加可选 `"holiday": "cn"` 后，发生日为**休息日**（中国法定节假日与周末，按 holiday-cn 的 `isOffDay:true`）整日放行；**调休补班日**（`isOffDay:false`）照常按窗口拦截。数据源 [NateScarlet/holiday-cn](https://github.com/NateScarlet/holiday-cn)，经 `HOLIDAY_CN_SOURCE` 配置拉取链（逗号分隔 1..5 源按序回退：网络 URL 模板含 `{year}`，或本地目录放按年 JSON；缺省 jsDelivr CDN），进程启动拉当年+次年、每 24h 刷新，闸门只做内存查表（旁路纪律：拉取失败不阻塞转发）。**降级方向（计费安全）**：数据不可达/解析失败/未覆盖当年 → 一律按普通日照拦（真节假日误拦不亏钱——彼时 DeepSeek 等上游本就错峰价；工作日误放行才是高峰价），config 接口与管理页面板亮数据状态，journald 留告警。次年数据未公布（全源 404/文件缺失）为中性 pending 态、按日历推断，公布当日自动收录；已有数据的年份刷新失败沿用上次成功版本并告警。全内网部署经 `HOLIDAY_CN_SOURCE` 配本地源即可启用 `holiday` 字段，不必出网。

**DeepSeek 高峰时段**（官方定义：UTC 周一至周五 01:00–04:00 与 06:00–10:00，即北京 09:00–12:00 / 14:00–18:00，剔除中国法定节假日；周末与节假日全天错峰价）= 组合配置。管理页时段摘要与编辑器 DeepSeek 说明默认按**浏览器时区**换算展示（尾注换算来源，悬停见配置原值），新配置的时区下拉也默认浏览器时区：

```json
{ "tz": "UTC", "holiday": "cn",
  "windows": [{ "start": "01:00", "end": "04:00", "days": [1,2,3,4,5] },
              { "start": "06:00", "end": "10:00", "days": [1,2,3,4,5] }] }
```

管理页高峰编辑器提供「套用 DeepSeek 高峰」一键填入（含节假日过滤勾选），无需手抄。

闸门仅放行 GET/HEAD/OPTIONS 请求：`GET /v1/models` 等列表类请求照常放行，`POST` 消费请求照拦（模型名写在路径里的也拦；映射级 peak 仅对可解析 JSON body 的请求参与——非 JSON POST 解析不到映射，只由端点/后端层拦）。429 响应带 `Retry-After`（距当前窗结束的秒数）与 `{"error":"Rate limited: peak hours"}`。

**赦免（需 sudo 提权）**：管理页「高峰时段」面板对单个绑定提供「赦免一次」（在窗内赦免至当前窗次结束，窗外则下一窗次）、「赦免至…」指定时刻（跨窗次放行）与「撤销」；对应 API：`POST /_admin/api/peak/exempt`（`{"level","key","mode":"once"}` 或 `{"mode":"until","until":<epoch 毫秒>}`）与 `POST /_admin/api/peak/revoke`。赦免是纯内存态：不回写配置，SIGHUP 重载保留，**进程重启即失效**；每次操作留审计日志（管理页日志视图「审计」类与 journald）。

管理页其余入口：后端表格「高峰」按钮与端点/映射编辑器的 peak 字段负责配置；Playground 结果含高峰判定（按当前时刻模拟 POST 的三层判定）。env 配置的后端 peak 被 `ENDPOINTS_FILE` 顶替时，面板以「未生效」条目展示并禁用操作（计费安全默认：覆盖即不拦，有告警日志）——该场景下后端 peak 改在文件 `backendPeaks` 区段维护。

注意：`BACKEND_PEAKS` 是保留键，仅由服务加载 `ENDPOINTS_FILE` 时注入，任何 env 文件或进程环境手写该键都属配置错误（重载拒绝 / 启动退出）。

⚠️ 升级后先刷新管理页再编辑：升级前打开的旧标签页内存里没有 peak 字段，直接保存会静默丢弃端点/映射的 peak 配置（rev 乐观锁只挡「配置已被他人改过」，挡不住这种字段缺失）。

### 日志

管理页面提供两个实时流视图：

- **日志**：进程日志环形缓冲（`LOG_BUFFER_SIZE`，默认 1000 条）增量拉取，按级别（info / warn / error）与类型（模型映射 / 协议转换 / 限流 / 端点变更 / 鉴权变更 / 配置重载 / 抓包 / 审计 / 其他）筛选，页面本地保留最近 5000 条，支持自动滚底 / 暂停 / 清屏；完整日志仍以 `journalctl -u impersonator` 为准
- **请求流**：抓包开启时的请求元数据实时流（方法 / 路径 / 端点 / 后端 / 模型名 / 状态 / 耗时，不含 headers 与 body，仅需登录无需 sudo），从打开页面开始，本地最多保留 200 条；点击条目懒加载详情（需 sudo），body 段按体量自动选呈现方式（小体量内联高亮、大体量虚拟滚动、极大体量给"在新页面查看"入口），每段可切 `结构化` / `JSON` / `原文` 三档视图（见下）

注意：配置热重载（`systemctl reload` / 网页保存成功）也会清空该环形缓冲，网页日志从头累计（序号保持单调，不影响增量拉取）；完整历史始终以 journald 为准。

### 抓包观测页（`/_admin/capture`）

即上面的「请求流」页。点开一条记录，body 段按体量自动选呈现方式：小体量内联语法高亮、大体量虚拟滚动、极大体量给「在新页面查看」入口（被截断或超过 2MB 的 body 在独立页 `/_admin/capture/body?id=&file=&side=` 用虚拟滚动看，与下载并存；该页顶部显示扫描进度「扫描中（已扫 N%）」，扫完收尾为「扫描完成（已扫 100%）」——大 JSON 的增量扫描在后台分片推进，扫描期间主线程不被占死）。

已落盘的记录（行内带落盘文件名）在卡片行上还给一个**「归档」入口**，直达归档浏览页的同一文件，不用切页再找。

每个 body 段有三档视图可切：

- **结构化**：**族专用视图**——见下
- **JSON**：JSON 形态；响应体是 SSE 时给的是**组装结果**（见下）
- **原文**：该侧落盘的文本原文（压缩报文为解码后明文，响应头保留原始 `content-encoding`），SSE 响应体在这里是原始事件流

**族专用查看器**共八种：Anthropic Messages / OpenAI Chat / OpenAI Responses 三族 × 请求体/响应体（结构化档给族专用时间线），加通用 JSON 与纯文本两种兜底（对应 `JSON` 档与 `原文` 档）——大体相同、略有差异，且有别于普通 JSON 和普通文本。族**自动识别**；识别不出时不猜，改为在页面上给族选择器手动选。

**SSE 组装结果**：把事件流按协议组装成「客户端最终会收到的那个对象」（含 usage、结束原因），可与原始事件流对照看。组装器不认的事件不会被静默丢弃，页面上明示「未纳入组装」。

### 抓包

抓包用于排查线上问题：定时窗口内记录经过代理的请求/响应报文。需配置 `CAPTURE_DIR` 并 sudo 提权后经管理页面开启：

- **定时窗口**：默认 15 分钟（可改任意正整数分钟），到时自动停止，可续期或立即停止；开关即时生效不等 reload，服务重启后默认关闭
- **落盘**：zstd 压缩滚动写入 `<CAPTURE_DIR>/capture-YYYYMMDD-NNN.zst`（单文件默认 100MB 滚动、跨天亦滚动），`CAPTURE_KEEP_DAYS`（默认 7 天）过期自动清理；`CAPTURE_MAX_BODY` 默认 `-1` 不截断（完整收集各侧报文），显式设正值（`[1024, 104857600]` 字节）则截断单侧报文并标记。落盘文件要在归档浏览页看，且**正在写的那个文件读不出内容**（压缩帧未收尾，详见下方「归档浏览页」一节）
- **内存上界**：落盘写队列最多暂存 64 条未落盘记录（超限丢新记录并告警一次）。单条记录最多**四侧** body 并存：请求体 / 响应体 / 客户端响应体三侧受 `CAPTURE_MAX_BODY` 约束（默认 `-1` 不截断，完整驻留），而**上游请求体不截断**（存的是协议转换后的完整 body，量级受入站读体的 100MB 上限约束）。默认不截断时没有固定内存上界（随实际流量增长）；**需要上界时显式设 `CAPTURE_MAX_BODY` 为正字节数**：协议转换部署下单条最坏 ≈ 3 × `CAPTURE_MAX_BODY` + 100MB，队列最坏 ≈ 64 × (3 × `CAPTURE_MAX_BODY` + 100MB)（设为 1MB 时约 6.6GB；100MB 时约 25.6GB）——调大前先掂量内存预算。直连部署无客户端侧与上游请求体，仅在显式设 `CAPTURE_MAX_BODY` 为正值时成立，最坏 ≈ 64 × 2 × `CAPTURE_MAX_BODY`
- **目录**：`CAPTURE_DIR` 建议默认 `/var/tmp/impersonator`；路径尾段恰为 `impersonator` 即视为专属目录直接使用，否则视为共享父目录、自动使用其下 `impersonator/` 子目录；目录不存在时自动创建（权限 0700）
- **记录内容**：每条记录带 `captureFile`（落盘文件名，归档页按它定位）、`endpoint`（入口 path，经别名访问记别名 path）与 `resolvedAliasTarget`（别名目标端点 path，直连为 `null`）以及三侧 body（请求体 / 上游请求体 / 响应体）。协议转换（Anthropic↔OpenAI Chat / Responses）或模型名改写时**额外记录一份客户端实际收到的响应体** `clientResponseBody`，在归档页的记录详情里作为独立 body 段列出，可与上游原始字节上下对照，看出转换改了什么；直连未改写时不重复记录（客户端字节 == 上游字节）。**各侧 body 记录的是按 `Content-Encoding` 解码后的明文**（页面/归档搜索/SSE 组装直接可用）；解码失败降级存原始字节并记 `*DecodeError` 字段；`CAPTURE_MAX_BODY` 截断按解码后字节计，默认 `-1` 不限时（带需解码编码的 body 防压缩炸弹硬上限 100MB）
- ⚠️ **隐私警告**：抓包含完整对话报文与 header（`authorization` / `cookie` 等凭据类值已掩码，报文正文原样落盘），目录权限 700 root 属主——仅 root 可读，排查完及时停止窗口并清理文件

### 归档浏览页（`/_admin/archive`）

浏览已落盘的抓包文件：选文件 → 浏览其中的记录（虚拟滚动列表）→ 筛选（状态码 / 时间范围 / 只看截断）→ **正文关键词搜索** → 看单条详情 → **导出单条记录**（按盘上原文，不重新序列化）。

门禁：文件列表与记录元数据只需登录；**记录详情 / 搜索 / 正文取数 / 强制落盘需 sudo 提权**（与开启抓包同一把钥匙）。

⚠️ **落盘文件要"收尾"才可读**：抓包文件是"一条 zstd 流"，压缩器**不 flush**，只有窗口停止或文件滚动时才把整帧落盘 → **抓包进行中，当前那个文件在盘上是 0 字节、读不出内容**。所以列表里正在写的文件会标"写入中"（打开时提示"该文件仍在写入"），并给一个**「落盘」按钮**（`POST /_admin/api/capture/flush`，需 sudo 提权）——点一下强制收尾，之后就能读了；收尾后抓包继续写**新文件**（旧文件不追加）。

同一个强制收尾接口在**抓包页（`/_admin/capture`）顶部也有「立即落盘」按钮**（抓包未运行或没有正在写的文件时禁用）：点一下即收尾当前文件，页面回显「已落盘 <文件名>」并给一个跳归档页的深链——不用先切到归档页再找那个标着"写入中"的文件。

端点与映射的具体配置见 `impersonator.env.example`，多会话多端点的使用实践见
[docs/multi-session-best-practices.md](docs/multi-session-best-practices.md)。

## 部署信息

- 运行时：Bun（`deploy/impersonator.service` 的 `ExecStart=/usr/local/bin/bun ...`）——生产与测试统一用 bun ≥ 1.5.0：`bun test` 跑单元与集成，`bunx playwright test` 跑 e2e
- Node 兼容性：代码层面兼容 Node ≥ 22.15（归档检索用到 `zlib.createZstdDecompress()`，该 API 自 Node 22.15 才有），但**测试不在 Node 上跑**——实测：Node 22/23/24 上 `node --test <目录>` 会把目录当模块 require，Node 26 起支持目录参数，所以测试一律走 bun
- 管理：systemd (`systemctl restart/stop/status/reload impersonator`;`reload` 热重载配置,不中断在途请求)
- 日志:`journalctl -u impersonator`(重载审计日志——端点增删、鉴权变更——也在这里审查)

### 配置热重载

改配置后执行 `systemctl reload impersonator`(向进程发 SIGHUP):新配置对后续请求生效,在途流式请求不受影响;配置错误时保留旧配置并记日志,服务不受影响。可重载项见 `impersonator.env.example` 头部说明。peak 配置(`BACKENDS[*].peak`、`ENDPOINTS` 内端点/映射的 `peak`、`ENDPOINTS_FILE` 的 `endpoints` + `backendPeaks`)随所属键一并热重载;高峰赦免表是内存态,重载保留、重启清零。

启用 reload(一次性):更新 `impersonator.service`(含 `Environment=ENV_FILE=...` 与 `ExecReload=/bin/kill -HUP $MAINPID`)→ `systemctl daemon-reload` → `systemctl restart impersonator` 一次,此后改配置不再需要重启。

⚠️ 未升级的旧版本进程没有 SIGHUP handler,直接 `kill -HUP` 会按信号默认行为终止进程——升级部署完成前勿手动发 HUP。

⚠️ 升级到带高峰拒答的版本后,先刷新管理页再编辑端点/映射:升级前打开的旧标签页内存里没有 peak 字段,保存会静默丢弃这些配置(详见「高峰时段拒答」)。

⚠️ 回滚前先检查 `ENDPOINTS_FILE`:端点经网页保存后该文件已是对象形态 `{endpoints, backendPeaks}`,回滚到的旧版进程按裸数组解析会失败并启动退出——回滚前需手工把文件还原为数组形态(或改指备份)。

### 多文件拆分与权限

`ENV_FILE`(unit 中配置)支持冒号分隔多文件,**前者为准**:

- 第一项必须是 root 全信任文件:**全量承载敏感 key**(`BACKENDS`/`ADMIN_PASSWORD`/`LISTEN_*` 等,root 属主严格权限),且**不含 ENDPOINTS**;
- 其后可接可写文件,只放 `ENDPOINTS` 等非敏感 key,交给常维护端点的人(不同属主/权限);
- 同名改动与第一文件冲突时以前者为准——把 ENDPOINTS 加回第一文件即可随时收回端点管理权。

信任边界:端点维护者可在非敏感 key 范围内改端点/映射/入口鉴权(服务对外暴露时存在配额盗用风险),但覆盖不了 root 已定义的 key、定义不了敏感 key(违规放置会让重载被拒并在 `journalctl` 留日志)、读不到后端凭据(在后端文件中)。

注意:若 unit 配置了 `User=`,服务用户必须对 ENV_FILE 列表内**所有**文件有读权限——启动注入由 systemd(root) 完成,而重载由服务用户自己读文件,缺读权限会表现为"启动正常但重载永远失败"。

## 目录结构

| 路径 | 说明 |
|---|---|
| `src/impersonator.js` | 代理主程序（含 `/_admin` 管理路由与抓包接线） |
| `src/converter.js` | 协议转换公共入口（re-export `src/converters/`，保持原有导出兼容） |
| `src/converters/` | 协议转换实现（`shared.js` 公共件 / `chat.js` Anthropic↔OpenAI Chat / `responses.js` Anthropic↔OpenAI Responses） |
| `src/peak.js` | 高峰时段纯函数核心（配置校验/解析 / 时区墙钟 / 窗口数学 / 绑定键与闸门命中） |
| `src/holidays.js` | 中国法定节假日日历（holiday-cn 多源拉取 / 休息日查表 / pending 与告警状态） |
| `src/admin.js` | 管理页面纯函数模块（token 脱敏 / JWT 会话 / sudo 会话 / 映射解析） |
| `src/config.js` | 配置解析与快照构建（env 文件解析 / 前者为准合并 / 配置校验） |
| `src/endpoints-store.js` | 端点配置写侧（凭据合并 / 重复校验 / 0660 原子写 / 保存串行链） |
| `src/logbuf.js` | 日志环形缓冲（管理页面日志视图数据源） |
| `src/capture.js` | 抓包模块（目录探测 / 窗口状态机 / zstd 落盘流水线 / 过期清理） |
| `src/capture-archive.js` | 抓包归档读取模块（文件枚举 / 异步分片扫描建索引 / 记录取数 / 正文搜索） |
| `src/viewer/` | 浏览器与 node 共用的纯逻辑模块（JSON 增量扫描器 / SSE 组装器 / 族解析器）；**须随 `src/` 一并部署**，管理台经 `/_admin/viewer/<name>.js` 加载 |
| `public/admin.html` | 管理控制台页面（配置查看 / 端点编辑 / 日志 / 请求流 / 归档浏览 / 大 body 独立页；运行期必须，随 `src/` 部署于 `public/`） |
| `tools/mock-backend.js` | 可预置响应的 mock 上游服务（测试 / 排障用）；既可当 CLI 起，也可 `createMockServer()` 内联复用；SSE 支持 `sse.family: 'openai-responses'` 事件流（在 Anthropic 之外新增 Responses 族） |
| `deploy/impersonator.service` | systemd 服务单元文件 |
| `impersonator.env.example` | 配置示例（含注释说明） |
| `tests/unit/converter.test.js` | Anthropic↔OpenAI Chat 协议转换单元测试 |
| `tests/unit/converter-shared.test.js` | 协议转换共用件单元测试（conversionTarget / 错误归一 / tool 名清洗 / service_tier / SSE 展开） |
| `tests/unit/converter-responses.test.js` | Anthropic↔OpenAI Responses 协议转换单元测试（请求 / 非流式响应 / 流式 transformer） |
| `tests/unit/peak.test.js` | 高峰模块单元测试（校验/窗口数学/闸门命中） |
| `tests/unit/holidays.test.js` | 节假日日历单元测试 |
| `tests/unit/admin.test.js` | 管理模块单元测试（含 admin.html 静态校验） |
| `tests/unit/reload.test.js` | 配置模块单元测试 |
| `tests/unit/endpoints-store.test.js` | 端点写侧单元测试 |
| `tests/unit/logbuf.test.js` | 日志环形缓冲单元测试 |
| `tests/unit/capture.test.js` | 抓包模块单元测试 |
| `tests/unit/capture-archive.test.js` | 抓包归档模块单元测试 |
| `tests/unit/body-codec.test.js` | Content-Encoding 链编解码单元测试（声明解析 / 逆序解码 / 谎报检测 / 体积上限） |
| `tests/unit/json-scan.test.js` | 增量 JSON 扫描器单元测试 |
| `tests/unit/viewer-families.test.js` | 族描述表 / 族识别 / 族解析器单元测试 |
| `tests/unit/viewer-sse.test.js` | SSE 事件解析与组装单元测试 |
| `tests/integration/peak-integration.test.js` | 高峰闸门与赦免路由集成测试（spawn 真实服务） |
| `tests/integration/admin-integration.test.js` | 管理页面集成测试（spawn 真实服务） |
| `tests/integration/reload-integration.test.js` | 配置热重载集成测试（spawn 真实服务 + SIGHUP） |
| `tests/integration/reload-endpoints-integration.test.js` | 端点配置重载 API 集成测试（`POST /_admin/api/endpoints/reload`，spawn 真实服务 + ENDPOINTS_FILE 部署形态） |
| `tests/integration/capture-archive-integration.test.js` | 抓包归档 API 集成测试（spawn 真实服务） |
| `tests/integration/viewer-modules-integration.test.js` | 浏览器共享模块静态路由与 CSP 集成测试（spawn 真实服务） |
| `tests/integration/proxy-api-integration.test.js` | 代理转发契约面集成测试（走 mock 上游：错误码 / 出站头 / 路径拼装 / 模型识别 / 响应改写） |
| `tests/integration/proxy-function-integration.test.js` | 代理转发功能测试（走 mock 上游：协议转换端到端 / 凭据生命周期 / 大响应体往返） |
| `tests/integration/proxy-responses-integration.test.js` | openai-responses 后端协议转换端到端集成测试（走 mock 上游：非流式/流式全链 / 错误体 / 出口形态 / Chat 回归） |
| `tests/integration/mapping-protocol-override-integration.test.js` | 映射级 target_protocol 覆盖与 target_backend 回退集成测试（走 mock 上游） |
| `tests/integration/alias-integration.test.js` | 端点别名委托集成测试（鉴权 / 剥离 / 映射 / 高峰共享 / 改指向 / 抓包） |
| `tests/integration/disable-integration.test.js` | 端点与映射禁用集成测试（路由拒答 / 映射跳过 / reload 与 PUT / 高峰绑定与赦免清理） |
| `tests/integration/admin-api-integration.test.js` | 管理 API 契约面集成测试（逐路由 × 鉴权分级 × 参数校验矩阵） |
| `tests/integration/capture-api-integration.test.js` | 抓包与归档 API 契约面集成测试（筛选 / 分页 / 路径穿越 / 协议信号头） |
| `tests/integration/peak-api-integration.test.js` | 高峰闸门与赦免契约面集成测试（三层绑定 / 赦免 / 撤销 / bindings 呈现） |
| `tests/integration/capture-function-integration.test.js` | 抓包观测完整业务闭环功能测试（开窗 → 落盘 → 归档 → 检索 → 导出） |
| `tests/helpers/mock-harness.js` | 集成测试共享脚手架（内联 mock 上游 + 被测服务 + 登录/提权 + 端口段登记） |
| `tests/e2e/` | Playwright 端到端测试（自带 package.json，详见其 README） |
| `.github/workflows/ci.yml` | CI 门禁流水线（语法校验 / 单元+集成测试 / e2e；PR 与 push 到 main 时触发） |
| `docs/` | 设计文档与历史计划 |

## 开发与测试

```bash
npm start                # 本地起服务（bun src/impersonator.js）
npm test                 # 单元 + 集成测试（bun test，需 bun ≥ 1.5.0）
npm run test:unit        # 仅单元测试
npm run test:integration # 仅集成测试（spawn 真实服务，需本机装 bun）
npm run test:e2e         # Playwright 端到端（cd tests/e2e && bunx playwright test）
```

CI 门禁：`.github/workflows/ci.yml` 在 PR 与 push 到 main 时自动跑语法校验、单元+集成测试与 e2e，三条全绿才算数（也可在 GitHub 上手动触发重跑）。部署不在这条流水线内（内网 systemd，人工 `rsync` + `systemctl restart`）。

⚠️ `bun test` 必须带目录过滤（如 `bun test tests/unit`）：裸 `bun test` 会把 `tests/e2e/specs/` 下的 Playwright 文件也当用例收进来（bun 不读 `playwright.config.js`），报一堆看不懂的错。
