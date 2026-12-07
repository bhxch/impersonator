[English](README.en.md) | 简体中文

# Impersonator Proxy

AI 模型代理网关，支持多后端、多端点、模型映射和 Anthropic↔OpenAI 协议转换。

## 项目特点

与 cc-switch、magpie 等切换式工具不同（同一时刻全局只有一套端点配置生效），本项目以常驻服务形式**同时暴露多组映射端点**：

- 多组预设端点并存，启动具体 agent 前设置不同 env（如 `ANTHROPIC_BASE_URL` 指向不同入口）即可使用不同的预设端点
- 一台机器上不同会话可同时使用不同映射，互不干扰，无需来回切换配置
- 模型映射与 Anthropic↔OpenAI 协议转换均在网关侧完成，客户端无感
- 端点级 `responseModel` 选项可控制响应中的模型名透传上游真实名（默认）还是回写客户端请求名，直连与协议转换均支持
- 内嵌管理控制台 `/_admin`：脱敏查看后端/端点配置，Playground 预览模型映射解析，可选口令保护；可选 sudo 模式解锁网页端点编辑与定时抓包，另有日志与请求流实时视图

端点与映射的具体配置见 `impersonator.env.example`，多会话多端点的使用实践见
[docs/multi-session-best-practices.md](docs/multi-session-best-practices.md)。

## 管理页面

浏览器访问 `http://<host>:<port>/_admin`。管理页共三个入口：

- **`/_admin` — 配置管理**：脱敏查看 + 网页编辑，顶栏含提权/抓包/Playground 入口（见下）
- **`/_admin/log` — 日志实时流**：管理页运行日志的滚动视图，支持搜索与按类过滤
- **`/_admin/capture` — 请求流**：抓包记录的只读观测页

**配置管理**（`/_admin`）：

- **配置查看**：后端表格与端点卡片，所有 token 类字段（`apiKey` / `inboundBearer` / `inboundApiKey`）脱敏展示，完整值永不出服务端；`backend.target` 中的内嵌凭据同样被剥离
- **Playground**：选择端点、输入模型名，预览映射解析结果（命中的 pattern、目标后端、最终模型名、是否协议转换），不发真实请求，解析逻辑与代理行为一致
- **访问保护**：`ADMIN_PASSWORD`（可选）——配置后所有管理 API 需口令登录，JWT 会话（7 天，HttpOnly Cookie，作用域 `Path=/_admin`）；不配置则页面完全开放，**仅建议纯内网使用，经反向代理对外暴露时务必配置强口令**。登录失败有限流（同源 15 分钟内连败 5 次锁 5 分钟）。`ADMIN_COOKIE_SECURE=true` 可为会话 Cookie 加 `Secure` 标志（前置 TLS 反代时）

注意：`public/admin.html` 是运行期必须的页面文件，需随 `src/` 一并部署（主程序从自身所在 `src/` 的同级 `public/` 读取）；文件缺失时管理页面不可用（启动与访问时有日志提示），代理功能不受影响。端点 `path` 以 `/_admin` 开头会与管理页面冲突，属配置错误。

### sudo 模式（端点网页编辑与抓包）

配置 `SUDO_PASSWORD`（独立于查看用的 `ADMIN_PASSWORD`，建议取不同值）后，管理页面解锁写能力；未配置则维持只读，所有写接口一律 403：

- **提权**：写操作前需输入 sudo 口令提权（`POST /_admin/api/sudo`），会话 15 分钟（HttpOnly Cookie，独立于登录会话），过期重新提权；提权失败与登录共享同一套 IP 限流。`ADMIN_PASSWORD` 未配置（页面开放）时写接口同样被 sudo 口令挡住——写权限有且只有这一把钥匙
- **端点网页编辑**：新增/编辑端点与映射、按 pattern / target_model 查找替换与批量改目标后端的批量操作；端点卡片可折叠（按 path 记忆），端点与映射行可拖拽排序（鼠标拖动手柄，触屏长按后拖动；顺序写入保存链，↑/↓ 按钮保留）；保存经完整校验（凭据含掩码形态值、重复 path、坏正则、引用缺失均 400 拒绝）后 0660 原子写 `ENDPOINTS_FILE` 并热重载，全程审计日志；乐观锁（rev）防并发覆盖，过期提交返回 409 并附最新 rev
- **重载配置**：工具栏「重载配置」按钮（`POST /_admin/api/endpoints/reload`）仅重读 `ENDPOINTS_FILE` 并热重载，env 层维持原认知（systemd 等托管启动下进程 env 已固化，不必也不应重读 env 文件层）——agent/脚本直接修改配置 JSON 后调它即可免 SIGHUP 生效；重载前全量校验（JSON 语法 → 配置规则），失败保旧并返回首个具体错误，页面有未保存更改时先确认丢弃
- **抓包开关**：见下方[抓包](#抓包)章节

**`ENDPOINTS_FILE` 建议与 `ENV_FILE` 同用**：两种配置形态均支持热重载——`ENDPOINTS_FILE` 经 systemd `Environment=`（进程 env）配置而 `ENV_FILE` 未设时，SIGHUP 与网页保存同样正常重读配置；仍推荐同用，把全部配置统一纳入文件分层（第一文件敏感 key + 可写端点文件）管理。注意 `ENV_FILE` 有值但列表内文件全部不可读时，重载维持降级（仅刷新管理页面，不重读配置，对齐 nginx 防部分残缺语义）。

### 高峰时段拒答

高峰时段（peak）让网关在配置的时间窗口内对请求本地短路 429（不转发上游），用于在计费上游的高峰/限频时段主动停手。绑定三层，任一层在窗即拦（细到粗评估：映射 → 端点 → 后端）：

- **后端**：`BACKENDS[id].peak`（env 配置）或 `ENDPOINTS_FILE` 的 `backendPeaks` 区段（文件配置）——该后端的消费请求在窗内拒答
- **端点**：`endpoint.peak`——该入口的消费请求在窗内拒答
- **映射**：`mapping.peak`——仅命中该映射的请求在窗内拒答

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
- **请求流**：抓包开启时的请求元数据实时流（方法 / 路径 / 端点 / 后端 / 模型名 / 状态 / 耗时，不含 headers 与 body，仅需登录无需 sudo），从打开页面开始，本地最多保留 200 条；点击条目懒加载详情（需 sudo），大体量 JSON 虚拟滚动查看、超限改走下载

注意：配置热重载（`systemctl reload` / 网页保存成功）也会清空该环形缓冲，网页日志从头累计（序号保持单调，不影响增量拉取）；完整历史始终以 journald 为准。

### 抓包

抓包用于排查线上问题：定时窗口内记录经过代理的请求/响应报文。需配置 `CAPTURE_DIR` 并 sudo 提权后经管理页面开启：

- **定时窗口**：默认 15 分钟（可改任意正整数分钟），到时自动停止，可续期或立即停止；开关即时生效不等 reload，服务重启后默认关闭
- **落盘**：zstd 压缩滚动写入 `<CAPTURE_DIR>/capture-YYYYMMDD-NNN.zst`（单文件默认 100MB 滚动、跨天亦滚动），`CAPTURE_KEEP_DAYS`（默认 7 天）过期自动清理；`CAPTURE_MAX_BODY`（默认 1MB）截断单侧报文
- **内存上界**：落盘写队列最多暂存 64 条未落盘记录（超限丢新记录并告警一次）；单条记录的请求/响应两侧各截断至 `CAPTURE_MAX_BODY`，故最坏内存占用 ≈ 64 × 2 × `CAPTURE_MAX_BODY`（默认 1MB 时约 128MB；调到 100MB 时理论上界约 12.8GB，调大前先掂量内存预算）
- **目录**：`CAPTURE_DIR` 建议默认 `/var/tmp/impersonator`；路径尾段恰为 `impersonator` 即视为专属目录直接使用，否则视为共享父目录、自动使用其下 `impersonator/` 子目录；目录不存在时自动创建（权限 0700）
- ⚠️ **隐私警告**：抓包含完整对话报文与 header（`authorization` / `cookie` 等凭据类值已掩码，报文正文原样落盘），目录权限 700 root 属主——仅 root 可读，排查完及时停止窗口并清理文件

端点与映射的具体配置见 `impersonator.env.example`，多会话多端点的使用实践见
[docs/multi-session-best-practices.md](docs/multi-session-best-practices.md)。

## 部署信息

- 运行时：Bun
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
| `src/converter.js` | Anthropic↔OpenAI 协议转换模块 |
| `src/peak.js` | 高峰时段纯函数核心（配置校验/解析 / 时区墙钟 / 窗口数学 / 绑定键与闸门命中） |
| `src/holidays.js` | 中国法定节假日日历（holiday-cn 多源拉取 / 休息日查表 / pending 与告警状态） |
| `src/admin.js` | 管理页面纯函数模块（token 脱敏 / JWT 会话 / sudo 会话 / 映射解析） |
| `src/config.js` | 配置解析与快照构建（env 文件解析 / 前者为准合并 / 配置校验） |
| `src/endpoints-store.js` | 端点配置写侧（凭据合并 / 重复校验 / 0660 原子写 / 保存串行链） |
| `src/logbuf.js` | 日志环形缓冲（管理页面日志视图数据源） |
| `src/capture.js` | 抓包模块（目录探测 / 窗口状态机 / zstd 落盘流水线 / 过期清理） |
| `public/admin.html` | 管理控制台页面（配置查看 / 端点编辑 / 日志 / 请求流；运行期必须，随 `src/` 部署于 `public/`） |
| `tools/mock-backend.js` | 可预置响应的 mock 上游服务（测试 / 排障用） |
| `deploy/impersonator.service` | systemd 服务单元文件 |
| `impersonator.env.example` | 配置示例（含注释说明） |
| `tests/unit/test-converter.js` | 协议转换单元测试 |
| `tests/unit/test-peak.js` | 高峰模块单元测试（校验/窗口数学/闸门命中） |
| `tests/unit/test-holidays.js` | 节假日日历单元测试 |
| `tests/unit/test-admin.js` | 管理模块单元测试（含 admin.html 静态校验） |
| `tests/unit/test-reload.js` | 配置模块单元测试 |
| `tests/unit/test-endpoints-store.js` | 端点写侧单元测试 |
| `tests/unit/test-logbuf.js` | 日志环形缓冲单元测试 |
| `tests/unit/test-capture.js` | 抓包模块单元测试 |
| `tests/integration/test-peak-integration.js` | 高峰闸门与赦免路由集成测试（spawn 真实服务） |
| `tests/integration/test-admin-integration.js` | 管理页面集成测试（spawn 真实服务） |
| `tests/integration/test-reload-integration.js` | 配置热重载集成测试（spawn 真实服务 + SIGHUP） |
| `tests/e2e/` | Playwright 端到端测试（自带 package.json，详见其 README） |
| `docs/` | 设计文档与历史计划 |

## 开发与测试

```bash
npm start                # 本地起服务（bun src/impersonator.js）
npm test                 # 单元 + 集成测试（node --test）
npm run test:unit        # 仅单元测试
npm run test:integration # 仅集成测试（spawn 真实服务，需本机装 bun）
npm run test:e2e         # Playwright 端到端（cd tests/e2e && npx playwright test）
```
