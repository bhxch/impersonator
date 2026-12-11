# 抓包观测增强 —— 遗留项清单（follow-up）

配套文档：设计 `docs/superpowers/specs/2026-12-06-capture-viewer-design.md`、实施计划 `docs/superpowers/plans/2026-12-06-capture-viewer.md`。

本文记录实施与审查过程中**主动留到后续**的项。分三类：

- **A. 功能性缺口**（有真实用户影响，建议排期）
- **B. 契约/文档不一致**（说错话或口径漂移，建议随手带上）
- **C. 已判定安全、可长期留存**

> 记录来源：19 个任务各自的任务级审查 + 一轮整支终审（opus）。终审把 99 条过程遗留项做了分流；本文只保留**仍然可操作**的那些，其余（约 68 条为措辞/测试夹具/极窄形态/已被 spec 覆盖的取舍）不再逐条列出——它们散在 git 历史里，每个任务对应一个提交。

> **路径订正（2026-12-06 目录重整）**：本文引用的文件路径已按 2026-12-06 目录重整核对为当前真实路径（`src/` `tests/` `public/` `deploy/`）。本文写于目录重整之后，路径本就与重整后一致，无需改动；重整前的原始路径见 git 历史。

> **关于"Ruling"编号**：本文与配套实施计划原先引用的 ledger 判定文档**从未入库**（`git log --all -S` 确认全部历史版本均不存在），相关编号是悬空引用。判定内容已就地展开写进本文与实施计划对应位置（如本文 B3 条目中展开的「不得用原文切片重拼 pretty 行」、实施计划 Task 4 中展开的「扫描器不支持从任意字节偏移续扫」）；两处均不再出现悬空的 Ruling 编号。

**状态列**：`待办` = 仍成立；`已修` = 已在本轮补上（附提交号）。本文随修复进度更新——修完的条目保留在表里并标注，不静默删除，避免"清单被清空"看起来像"问题不存在"。

---

## A. 功能性缺口（建议排期）

| # | 位置 | 缺口 | 影响 | 状态 |
|---|---|---|---|---|
| A1 | `src/impersonator.js`（`/body` 响应头） | **大 body 独立页拿不到权威 protocol 信号**：`/body` 只回正文 + 3 个头，没有该记录的 `endpoint` / `backend`，页面只能靠结构判据认族 → 默认的 anthropic-compat 部署里，典型 Anthropic 请求体（无 `system`/`tools`/`thinking`）结构判据返回 null → 每次都要手动选族 | 中：手动选择器可用，但每次都要点 | **已修**（`75e1869`：服务端按记录的 endpoint/backend 查当前配置，协议随响应头下发） |
| A2 | `src/capture-archive.js` + `src/impersonator.js`（`/archive/record`） | **大记录整行 parse + 整条 stringify**：`getArchiveRecord` 同步 `JSON.parse` 整行，`adminJson` 再 stringify 一遍。实测 50MB body 的记录 233ms（阻塞事件循环）+ 再 ~200ms 与数百 MB 瞬时内存；`CAPTURE_MAX_BODY` 上限是 100MB | 中：默认 1MB 无感，调大后是秒级 | **已修**（`7ab2aa2`：盘上那行本身是合法 JSON → 直接回原文行，零 parse 零 stringify） |
| A3 | `src/impersonator.js`（`/archive`） | **每次请求对全量索引同步过滤 + 复制整份 entries 数组**（模块上限 50 万条）→ 数十 ms + 数 MB 分配/请求；归档页按需分页取数时频率高 | 中：管理员旁路操作 | **已修**（`17bc190`：筛选+分页一次扫完，只收当页窗口；索引 entries 不再每次复制） |
| A4 | `src/viewer/families.js`（块数护栏的 notice） | **块数超限的提示里没有「在新页面查看」入口**（spec §7.5 要求"只渲染前 N 条并提示 + 给在新页面查看按钮"）→ 500 块 × 段的 DOM 量仍在 | 低 | **已修**（`c0a5c11`：溢出提示走独立 `overflowNotices`，渲染端挂「看全量」入口） |
| A5 | `tests/e2e/specs/*` | **e2e 覆盖缺口**：归档页的时间范围筛选 / 只看截断 / unreadable 态 / total vs totalAll / 401/403 / >200 行分页；SSE「认不出族」降级路径；新页面（archive / body）未纳入 `admin-mobile.spec.js` 的横向溢出检查 | 低（覆盖缺口，非行为缺陷） | **已修**（`dc40a37`：移动端纳入 archive + body 两页横向溢出检查（实测两页均 0px 溢出，CSS 已把宽内容圈在容器内）；SSE「认不出族」降级为事件列表。`7578be3`：归档页时间范围筛选 / 只看截断 / unreadable 态 / total vs totalAll / 401 / 403 / >200 行分页） |
| A6 | `src/viewer/json-scan.js` | **扫描器性能回退约 33%**（`readValue` 每 token 一次生成器委派；3.0MB / 72 万事件 141ms → 187ms） | 低：大 body 热路径 | **已修**（`420f7b2`：`readValue` 改普通函数，去掉每 token 一次生成器委派；3.0MB/51 万事件 92.5ms → 60.5ms，事件序列逐项不变） |
| A7 | `src/capture-archive.js` | **`findLineById` 线性扫**（50 万条数毫秒/次）→ 每个走磁盘回落的 `/body` 请求都要扫一遍 | 低 | **已修**（`7ab2aa2`：扫描时一并建 id→行号映射，随索引缓存，查询 O(1)） |
| A8 | `src/capture-archive.js` | **搜索成本升到索引构建的 1.25–1.4×**（坏行口径与扫描器同源的代价） | 低 | **已修（口径订正两次）**（`fbc46b8`：搜索不再把 body 键位置扫两遍。2026-12-10 当日订正曾写成「实测搜索不比索引构建贵——无命中 0.57–0.81×」，**该订正本身有误**；同日复测（4 种夹具形态 × 5 次取中位数，以冷索引构建为分母）：无命中 **1.15–1.68×**、有命中因早停 0.01–0.05×——即**搜索在无命中时确实比索引构建贵约 1.2–1.7 倍**，与本条原文记的方向一致，原文数字基本成立） |
| A9 | `src/capture-archive.js` | **`stateOf` 用错误消息字符串判流错误** → 错误 message 为空串时，损坏文件被判成 ok | 低 | **已修**（`901d622`：扫描结果增布尔 `hasError`，判定不再依赖消息文本） |
| A10 | `src/viewer/families.js` | **对象型参数在无原文时静默落空值且无 notice**（与当初被判 Important 的"看起来正常但数据已损坏"同形） | 低 | **已修**（`ac2f633`：参数告警独立计数（不再被嵌套对象那条吞掉）+ 摘要条目标 `unparsed`，渲染端显示「未解析」而非 null） |
| A11 | `src/viewer/families.js` | **`function.name` 由累加改覆盖**（SDK 口径）**无任何用例护栏**，口径变更裸奔 | 低 | **已修**（`f879518`：新增用例钉住覆盖口径——改回累加即红） |
| A12 | ~~`src/capture.js`~~ | ~~**`estSize` 未计客户端侧 body**~~ → **已由 `2431434` 修掉**（`estSize` 现含 `cliBytes`，`src/capture.js:413`）；本文原记于该修复之前，现订正 | — | **已修**（`2431434`） |
| A13 | `public/admin.html`（`buildJsonBodyPanel` 的 ① 档分支） | **① 档超限路径先 pretty 一遍再丢弃**：`bodyDisplayText(full, true)` 先做一次全量 `JSON.parse`+`JSON.stringify`，`countLines` 超 `CAP_INLINE_LINES` 就丢弃落 ② 档（白付一次全量 parse）。**位置原记为 `src/capture.js`，实为 admin.html** | 低 | **已修**（`4cb3d9f`：先按 `JSON.stringify(_,null,2)` 的排版规则从对象树数行，行数超限就不造 pretty 串） |
| A14 | `src/viewer/families.js` | **「两族判据不重叠」只有部分回归防线**（F15 已加 20 例语料，但"新增一条会误判别的 body 的判据"挡不住） | 低 | **已修**（`ac8bf3f`：判据矩阵 + 判据清单完备性交叉核对——新增判据而不改表直接变红） |
| A15 | `src/viewer/families.js` | **若干判据缺独立隔离用例**（`tools[].function` 的嵌套写法、响应侧 `choices[].message`、Anthropic 响应侧 `contentIsArray`、`input` 的 bool/null 形态） | 低 | **已修**（`ac8bf3f`：四种形态各补隔离用例 + 负向探针） |

## B. 契约 / 文档不一致（建议随手带上）

| # | 位置 | 问题 | 状态 |
|---|---|---|---|
| B1 | `README.md` / `README.en.md`（内存上界段） | **内存上界仍低估**：现写「三侧各截断至 `CAPTURE_MAX_BODY` ≈ 64 × 3」，但转换部署下**四侧**并存（request / upstreamRequest / response / clientResponse），且**上游请求体从不截断**（存的是转换后的完整 body，只受 `readBody` 的 100MB 上限约束）→ 真实最坏值大于 64 × 3 × `CAPTURE_MAX_BODY` | **已修**（`a3be0e4`：改为四侧口径，给出转换/直连两种部署的真实最坏值） |
| B2 | `impersonator.env.example`（`CAPTURE_MAX_BODY` 说明） | 同上：仍写「单侧报文最大收集字节数（请求/响应各算一侧…）」，未反映四侧 + 上游侧不截断 | **已修**（`a3be0e4`） |
| B3 | `src/viewer/json-scan.js`（文件头 JSDoc） | 仍写「大 body 页据此建行索引即可随机渲染任意行」，与下述判定矛盾（**不得用原文切片重拼 pretty 行**：数字归一 `1.0→1`、`1e3→1000` 与缩进空格都对不上，重拼结果与 `JSON.stringify(_, null, 2)` 不一致；`srcStart`/`srcEnd` 只作行区间元数据，不得用于重建行文本） | **已修**（`7385da1`：改为「srcStart/srcEnd 只用于估算扫描进度；随机渲染靠扫描器产出的行文本」） |
| B4 | `public/admin.html`（F19 的 SSE 分支） | **SSE 结构化分支仍未 try/catch 包裹**（`:5126` 附近），与已修的非 SSE 分支同源 → 解析器抛错会白掉整个档 | **已修**（`c92cef2`：SSE 分支同样包 try/catch，抛错 → 明确中文告警） |
| B5 | `public/admin.html`（F6 失败分支） | 加载失败后 `#arc-note` 仍留「正在扫描该文件…」，与错误横幅并列 | **已修**（`55d0c8e`：失败分支清掉 note） |
| B6 | `public/admin.html`（F9 确认框） | 用了原生 `window.confirm()`，而同文件已有通用 `confirmDialog` 模态（`admin.html:1783-1808`，7 处在用，z-index 50）→ 原生 confirm 阻塞 JS 线程且与全台风格不一致 | **已修**（`7496acd`：改用 confirmDialog 模态 + 等确认期间的 bodyEpoch 复检） |
| B7 | ~~`public/admin.html`（① 档注释）~~ | ~~曾把"非 JSON ≤2MB 仍全文 `<pre>`"写成"Task 15 现状，语义勿改"~~ → **复核后不成立**：全文已无该措辞，`admin.html:4113` 现为「非 JSON 或超限按原文。全链路 try/catch」，与代码一致 | **不成立** |
| B8 | ~~`tests/e2e/specs/admin-capture-archive.spec.js`~~ | ~~**F6 的 e2e 依赖前序 spec 播种的文件**~~ → **复核后不成立**：该 spec 用到 `flushed` 的用例各自调 `seedArchiveFile()`/`seedOneRecord()` 自播种；各 spec 之间无 `require` 互引，不存在跨 spec 播种依赖 | **不成立** |
| B9 | ~~`src/viewer/families.js` / `src/viewer/json-scan.js`~~ | ~~若干**形参名与语义相反**~~ → **复核后不成立**：`buildBodySection(label, text, rec, side, truncated, from)` 已在 `38d504b` 改名；families.js / json-scan.js 剩余的单字母形参（`c`/`i`/`s`/`v`/`ev`）语义与用途一致 | **不成立** |

## C. 已判定安全、可长期留存（摘录）

- 路径穿越用例形态弱（白名单本身使其不可达）、viewer 路由 TOCTOU（窄触发）、HEAD 不对称（简报明文指定 GET）
- 落盘层丢弃的记录仍进内存缓冲（spec §7.1 明文认定为既有语义）
- `X-Capture-Truncated: 0` 对 `upstreamRequest` 侧是**正确的**（上游请求体从不截断）
- 宽松数字 token / 字符串内非法转义 / 全空白 body 判 `truncated=false`（简报明文取舍）
- `total_tokens` 显式 null 产出 `'?'`（与既有 usage 徽标口径一致）
- flush 与在途请求的竞态（记录落进下一个文件，不丢；前端提示语已说明）
- 归档页 e2e 的时序启发式（"响应已结算 + 300ms"）——断言在竞态命中时是硬失败，不是假绿
- `flushed.bytes`（未压缩内容字节）与 `/files` 的 `bytes`（盘上压缩后大小）单位不同 → 前端已分口径表述
- 抓包页 / 归档页的手动选族只记内存（刷新即丢）；只有大 body 独立页钉住 `?family=`
- `package.json` 的 `engines.node` 已按 F12 提到 `>=22.15`（生产运行时是 Bun；README 已注明）

## D. 本轮复核与修复（2026-12-10）

对本文逐条回查当前代码后：**3 条不成立**（B7 / B8 / B9）、**1 条已被更早的提交修掉**（A12）——已在 A、B 两表的「状态」列标注，条目保留不删（"清单被清空"看起来像"问题不存在"）。

其余 **20 条**已在本轮逐条修复（A1–A11、A13–A15、B1–B6），各带提交号见状态列。修复要点：

- **口径类**（A1 / B1 / B2）：把"三侧""请求/响应各算一侧"等旧口径改成实际口径（转换部署四侧并存 + 上游请求体不截断），文档与代码对齐。
- **判据类**（A10 / A11 / A14 / A15）：参数告警独立计数 + 摘要条目标 `unparsed`；`function.name` 覆盖口径与三族判据各补判据级护栏（改判据即红）。
- **性能类**（A2 / A3 / A6 / A7 / A8 / A13）：归档详情直接回原文行（省两次物化）、筛选分页一次扫完、id→行号走映射、搜索不重复扫 body 键位置、扫描器去掉每 token 一次的生成器委派（-35%）、① 档先数行再决定要不要造 pretty 串。
- **健壮性类**（A4 / A9 / B3 / B4 / B5 / B6）：块数护栏给"看全量"入口、文件是否出错改用布尔事实、json-scan JSDoc 与「不得用原文切片重拼 pretty 行」这条判定对齐、SSE 分支补 try/catch、失败分支清残影、二次确认改用台内模态。

另订正一处**记述方向相反**的条目：A8 原文称"搜索成本升到索引构建的 1.25–1.4×"。本文 2026-12-10 当日的初版订正曾写成"实测搜索**不比索引构建贵**（无命中 0.57–0.81×、有命中因早停 0.02–0.22×）"——**该订正本身把方向搞反了**。同日复测（4 种夹具形态 × 5 次取中位数，以冷索引构建为分母）：

| 夹具形态 | 冷索引 | 搜索·无命中 | 比值 | 搜索·有命中(limit 20) | 比值 |
|---|---|---|---|---|---|
| 3000 条 × 2KB body | 69.9ms | 95.8ms | 1.37× | 3.2ms | 0.05× |
| 3000 条 × 200B body | 25.2ms | 42.4ms | 1.68× | 1.3ms | 0.05× |
| 10000 条 × 2KB body | 304.3ms | 367.1ms | 1.21× | 3.4ms | 0.01× |
| 1000 条 × 20KB body | 192.5ms | 252.2ms | 1.31× | 7.7ms | 0.04× |

即：搜索**无命中**时比索引构建贵 **1.15–1.68×**（查询词形态不影响该结论；短词 1.15×、长中文 1.35×、长英文 1.41×），有命中时因早停为 0.01–0.05×。A8 原文的记述方向与量级**基本成立**。本轮实际改掉的是其中确凿存在的重复扫描（body 键位置被扫两遍，`fbc46b8`），并补了切点口径的随机差分护栏。

> 教训：订正本身也会过期——"清单里的数字与代码相反"是常态，但"订正后的数字"同样会随后续改动而失真，复核必须重跑而不是继承。

不成立的判定依据：

- **A12**：已由 `2431434`（`fix(capture): 体积预估计入客户端侧 body`）修掉——`estSize` 现含 `cliBytes`（`src/capture.js:413`）。该修复的提交时间早于本文档首次提交 18 分钟，本文原记于修复之前。
- **B7**：全文检索已无「语义勿改」「Task 15 现状」措辞；`admin.html:4113` 现注释为「非 JSON 或超限按原文。全链路 try/catch」，与代码一致。
- **B8**：逐提交回查 `tests/e2e/specs/admin-capture-archive.spec.js` 的全部历史（`b802fd4` 起），用到 `flushed` 的用例**每一条都自播种**（`seedArchiveFile()` / `seedOneRecord()`）；各 spec 之间无 `require` 互引，不存在跨 spec 播种依赖。
- **B9**：`buildBodySection(label, text, rec, side, truncated, from)` 已在 `38d504b` 改名；families.js / json-scan.js 剩余单字母形参（`c`/`i`/`s`/`v`/`ev`）语义与用途一致。

另订正一处位置记错：**A13 原记 `src/capture.js`，实为 `public/admin.html`** 的 `buildJsonBodyPanel` ① 档分支。

---

## E. 第二轮复核与修复（2026-12-11）

在 A、B 两表全部收口后，又做了一轮跨文档/跨实现的横向复核（对照 6 份 spec、6 份 plan、
README 与当前代码逐条核对）。本轮发现的项**全部已修**，列在这里是为了让清单反映当前全貌——
"清单被清空"看起来像"问题不存在"。

### E1. 功能性缺口（已实现）

| # | 位置 | 缺口 | 状态 |
|---|---|---|---|
| E1-a | `src/capture.js`（`META_FIELDS`）+ `public/admin.html`（`buildCapCard`） | **抓包列表页没有归档深链**：spec §7.1/§7.7 要求 `META_FIELDS` 带 `captureFile`、卡片行给一个跳 `/_admin/archive?file=…` 的入口，实现里 `META_FIELDS` 无该字段、前端的字段投影（白名单式逐字段校验）也没投影它 → 链路断在两处 | **已修**（`448d357`：服务端加字段 + 前端加投影 + 卡片给「归档」入口；单测钉住投影，e2e 断言 href 形态）
| | | **复审补正（`8dbd2a8`）**：`captureFile` 的语义是"已分配文件名/已入写队列"，**不是**"已落盘"——活动文件尚未收尾（压缩帧未落盘，盘上 0 字节）时归档页把它标成"写入中"且**不列任何记录** → 原实现给的是死链（点进去一片空）。改为活动文件不给入口（另加"尚未收到过 stream 响应"时的保守不给），活动文件名变化即重绘列表；「立即落盘」直接改 `capActiveFile` 的地方要自己触发重绘，否则下一轮轮询 prev 已等于新值、重绘路径不再触发、入口永不出现 |
| E1-b | `src/capture.js`（`enable`/`extend`） | **`durationMin` 服务端无缺省**：spec 定"字段缺席按 15 分钟"，实现把"缺席"和"显式非法值"混为一谈——裸 API 不传该字段直接 400 | **已修**（`93b8b3c`：只把 `undefined` 当缺省，`null`/0/负数/非整数仍 400；单测 + 集成测试各钉一处） |
| E1-c | `src/peak.js`（`pickGateHit`）+ `src/impersonator.js`（拒答日志） | **拒答日志缺窗口摘要**：spec 要求含命中级别/目标/**窗口摘要**/Retry-After，实现只有级别/目标/Retry-After——同一端点配多个窗次时看不出撞的是哪一个 | **已修**（`563acdd`：`pickGateHit` 带出 `windowSummary`（原始 HH:MM + spill 标注 + 中文星期），日志补「窗口=…」） |
| E1-d | `public/admin.html`（`mountJsonIndexView`） | **大 body 独立页没有扫描进度**：spec §7.8 要求页面顶部显示"扫描中(已扫 N%)"，且 JSON 档走"后台异步分片扫描"——实现是一次同步扫描（进度来不及显示、扫描期间主线程被占死） | **已修**（`014fecb`：改后台分片推进（批上限翻倍、批间让出主线程），页面顶部给进度，扫完收尾为「扫描完成（已扫 100%）」） |
| E1-e | `src/capture.js`（`enable`） | **运行时无 zstd 时报错不明**：spec 的压缩段写了 fallback 链（gzip → systemd timer），但实现只做 `.zst` 且在写盘时才可能抛 `TypeError` | **已修**（`837b98f`：开启抓包时检测 zstd 能力，给明确中文错误；spec 的 fallback 链按 spike 结论收敛为"只做 .zst 一路"并写清依据） |

### E2. 契约/文档不一致（已订正）

| # | 位置 | 问题 | 状态 |
|---|---|---|---|
| E2-a | `2026-12-06-capture-viewer-design.md` §7.5 | **② 档阈值口径对不上**：spec 的 `CAP_SCROLL_MAX`(8MB)/`CAP_INLINE_BYTES` 在实现里不存在（实现是 `CAP_FULL_HARD`(2MB)/`CAP_PREVIEW`(64KB)），另有实现有、spec 无的 `CAP_JSON_PRETTY_MAX`(10MB) | **已订正**（`e5ec65b`：spec 补 §7.5.1「阈值口径订正」，写清 8MB→2MB 的理由——minified 单行文本在虚拟滚动里仍是整行进 DOM，2MB 是主线程的最后一道闸） |
| E2-b | `2026-12-05-admin-console-design.md`（权限三处） | **端点文件权限 0600 vs 0660**：实现早已改 0660（组共享目录），spec 三处仍写 0600 + "不得放宽"；`impersonator.env.example` 同文件内 :89 与 :92 自相矛盾；测试用例名写"权限 0600"而断言是 `0o660` | **已订正**（`927034a`：定口径 0660（属主+属组，非全员可读），spec/env 示例/用例名一并对齐） |
| E2-c | `2026-12-06-capture-viewer-design.md`（五处） | **五处口径漂移**："结构化视图可并排对比"（实现是纵向排列）、"未识别出族则该 tab 不出现"（与 §7.12.4 自相矛盾，实现跟的是后者）、`side` 枚举漏 `clientResponse`（§7.16 已定四侧）、记录 `id` 示例是字符串（实现是自增整数）、章节号 7.13→7.16 跳号 | **已订正**（`a2ea713`：逐处加订正注 + 补 §7.14 号段空缺说明） |
| E2-d | `2026-12-05-admin-console-design.md`（日志缓冲） | **缓冲清空口径**：spec 写"随进程重启清空"，实现是每次配置重载都清（README 已挑明） | **已订正**（`709743e`） |
| E2-e | `docs/superpowers/plans/*.md` | **plan 的 `Files:` 路径停留在目录重整之前**（`config.js` vs `src/config.js`…），按图索骥找不到文件 | **已订正**（`8ff1946`：逐份核实真实路径后改写并注明订正依据） |
| E2-f | `docs/superpowers/plans/2026-12-06-capture-viewer.md` + followups | **悬空的 "ledger Ruling N" 引用**：被引用的 ledger 文档从未入库（`git log --all -S` 确认全部历史版本均无），证据链断一节 | **已订正**（`5b10ba2`：把 Ruling 5 / Ruling 8 的判定就地展开） |
| E2-g | `README.md` / `README.en.md`（目录结构表）、`docs/plans/2026-11-30-admin-page.md`（验收清单） | 目录表漏列 `tests/integration/test-reload-endpoints-integration.js`；验收清单 4 项未勾（实则都已有等价自动化覆盖） | **已订正**（`0738d85` / `1dc37e3` + `1a34549`：勾选并注明等价用例的 文件:行 与用例名；用例总数不写死——钉死数字就是造一个新的漂移） |
| E2-h | `docs/plans/2026-11-30-admin-page.md`（各任务的 `Run:` 行） | **`Run: node --test test-admin.js` 是目录重整前的写法**，照抄直接报文件不存在（测试在 `tests/unit/` 与 `tests/integration/` 下）；7 处 Run 行 + 验收清单代码块 | **已订正**（`ef5ba86` / `a91a086`：逐处补目录前缀） |
| E2-i | 6 份 spec 的「留给实现者的决策 / 部分 / 点」段落 | **这些段落全是"待决"条目**，但实现早已全部落地并定了具体做法——留着会让人误读成"还没定"。涉及：peak-429 的 `days` 字段（原文写"留待后续"，实际已实现）、admin-ux 的 `<mark>` 高亮（列为"可选项"，实际未做）与 h2 折叠、capture-viewer 的最大取舍点（SSE 组装与族解析器取"放宽 CSP 外链脚本"，非"两份实现"）、各模块的数值取值（分片粒度 / 环形缓冲 / LRU / 搜索片段）与 tmp 命名、日志轮询退避策略 | **已订正**（`60ac445` / `e016d43` / `b53d5e1` / `482f58b` / `f77e266` / `458e55d`：逐条回填为已定稿取值并写明依据） |
| E2-j | `2026-12-05-peak-hours-429-design.md`、`2026-12-05-admin-console.md`、`2026-12-05-peak-hours-429.md` | 写盘链描述与 "Produces" 契约里仍用 **`atomicWrite0600`** / `0o600`（权限口径已统一为 0660）——照着实现契约写代码会调错函数名 | **已订正**（`70c0dfa`：函数名与权限字面一并统一为 0660） |
| E2-k | `2026-12-06-repo-layout-design.md`（"遗留与后续"段） | 该 spec 声明"历史文档中的旧路径记述保持原样"，但本轮已按"订正 + 就地注明"处理了 plan 的 `Files:` 路径与 `Run:` 命令——两条口径互相矛盾 | **已订正**（`e45f1d6`：注明该条已被部分推翻，订正的只是路径与可执行命令，任务描述等历史记述仍保持原样） |
| E2-l | `docs/plans/2026-11-30-admin-page-design.md` | 写"页面与 `converter.js` 同级"——那是目录重整之前的布局，实际在 `public/admin.html` | **已订正**（`3a3f63e`） |

---

## 附：本轮做过的关键取舍（详见设计文档与 git 历史）

- **归档读取**：顺序扫描 + 内存环形缓冲（不做会话级明文临时文件——明文落盘是设计明文排除项）
- **快路径切点**：切在 `,"requestBody":`（多 parse 三个 header 数组，换 content-type 可取）
- **族识别"不猜"**：判据只用各族**独占**字段；两族判据同时命中 → 返回 null → 页面给手动选择器
- **"快路径是优化不是前提"**：快路径取不到字段或解析失败 → 回退整行 parse；快/慢两路共用同一"这行算不算数"的判定
- **写路径顺序**：先定文件名 → 序列化 → 再开文件（解开 captureFile ↔ 滚动判定的循环依赖；坏记录不留 0 字节文件、不消耗序号）
