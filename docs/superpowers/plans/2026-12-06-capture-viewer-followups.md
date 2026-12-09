# 抓包观测增强 —— 遗留项清单（follow-up）

配套文档：设计 `docs/superpowers/specs/2026-12-06-capture-viewer-design.md`、实施计划 `docs/superpowers/plans/2026-12-06-capture-viewer.md`。

本文记录实施与审查过程中**主动留到后续**的项。分三类：

- **A. 功能性缺口**（有真实用户影响，建议排期）
- **B. 契约/文档不一致**（说错话或口径漂移，建议随手带上）
- **C. 已判定安全、可长期留存**

> 记录来源：19 个任务各自的任务级审查 + 一轮整支终审（opus）。终审把 99 条过程遗留项做了分流；本文只保留**仍然可操作**的那些，其余（约 68 条为措辞/测试夹具/极窄形态/已被 spec 覆盖的取舍）不再逐条列出——它们散在 git 历史里，每个任务对应一个提交。

---

## A. 功能性缺口（建议排期）

| # | 位置 | 缺口 | 影响 |
|---|---|---|---|
| A1 | `src/impersonator.js`（`/body` 响应头） | **大 body 独立页拿不到权威 protocol 信号**：`/body` 只回正文 + 3 个头，没有该记录的 `endpoint` / `backend`，页面只能靠结构判据认族 → 默认的 anthropic-compat 部署里，典型 Anthropic 请求体（无 `system`/`tools`/`thinking`）结构判据返回 null → 每次都要手动选族 | 中：手动选择器可用，但每次都要点 |
| A2 | `src/capture-archive.js` + `src/impersonator.js`（`/archive/record`） | **大记录整行 parse + 整条 stringify**：`getArchiveRecord` 同步 `JSON.parse` 整行，`adminJson` 再 stringify 一遍。实测 50MB body 的记录 233ms（阻塞事件循环）+ 再 ~200ms 与数百 MB 瞬时内存；`CAPTURE_MAX_BODY` 上限是 100MB | 中：默认 1MB 无感，调大后是秒级 |
| A3 | `src/impersonator.js`（`/archive`） | **每次请求对全量索引同步过滤 + 复制整份 entries 数组**（模块上限 50 万条）→ 数十 ms + 数 MB 分配/请求；归档页按需分页取数时频率高 | 中：管理员旁路操作 |
| A4 | `src/viewer/families.js`（块数护栏的 notice） | **块数超限的提示里没有「在新页面查看」入口**（spec §7.5 要求"只渲染前 N 条并提示 + 给在新页面查看按钮"）→ 500 块 × 段的 DOM 量仍在 | 低 |
| A5 | `tests/e2e/specs/*` | **e2e 覆盖缺口**：归档页的时间范围筛选 / 只看截断 / unreadable 态 / total vs totalAll / 401/403 / >200 行分页；SSE「认不出族」降级路径；新页面（archive / body）未纳入 `admin-mobile.spec.js` 的横向溢出检查 | 低（覆盖缺口，非行为缺陷） |
| A6 | `src/viewer/json-scan.js` | **扫描器性能回退约 33%**（`readValue` 每 token 一次生成器委派；3.0MB / 72 万事件 141ms → 187ms） | 低：大 body 热路径 |
| A7 | `src/capture-archive.js` | **`findLineById` 线性扫**（50 万条数毫秒/次）→ 每个走磁盘回落的 `/body` 请求都要扫一遍 | 低 |
| A8 | `src/capture-archive.js` | **搜索成本升到索引构建的 1.25–1.4×**（坏行口径与扫描器同源的代价） | 低 |
| A9 | `src/capture-archive.js` | **`stateOf` 用错误消息字符串判流错误** → 错误 message 为空串时，损坏文件被判成 ok | 低 |
| A10 | `src/viewer/families.js` | **对象型参数在无原文时静默落空值且无 notice**（与当初被判 Important 的"看起来正常但数据已损坏"同形） | 低 |
| A11 | `src/viewer/families.js` | **`function.name` 由累加改覆盖**（SDK 口径）**无任何用例护栏**，口径变更裸奔 | 低 |
| A12 | `src/capture.js` | **`estSize` 未计客户端侧 body** → 转换部署下滚动判定低估最多一个 `CAPTURE_MAX_BODY` → 单文件可超 `CAPTURE_MAX_FILE_SIZE` 约 100MB（记账用的是精确值，只影响阈值精度） | 低 |
| A13 | `src/capture.js` | **① 档超限路径先 pretty 一遍再丢弃**（白付一次全量 parse） | 低 |
| A14 | `src/viewer/families.js` | **「两族判据不重叠」只有部分回归防线**（F15 已加 20 例语料，但"新增一条会误判别的 body 的判据"挡不住） | 低 |
| A15 | `src/viewer/families.js` | **若干判据缺独立隔离用例**（`tools[].function` 的嵌套写法、响应侧 `choices[].message`、Anthropic 响应侧 `contentIsArray`、`input` 的 bool/null 形态） | 低 |

## B. 契约 / 文档不一致（建议随手带上）

| # | 位置 | 问题 |
|---|---|---|
| B1 | `README.md` / `README.en.md`（内存上界段） | **内存上界仍低估**：现写「三侧各截断至 `CAPTURE_MAX_BODY` ≈ 64 × 3」，但转换部署下**四侧**并存（request / upstreamRequest / response / clientResponse），且**上游请求体从不截断**（存的是转换后的完整 body，只受 `readBody` 的 100MB 上限约束）→ 真实最坏值大于 64 × 3 × `CAPTURE_MAX_BODY` |
| B2 | `impersonator.env.example`（`CAPTURE_MAX_BODY` 说明） | 同上：仍写「单侧报文最大收集字节数（请求/响应各算一侧…）」，未反映四侧 + 上游侧不截断 |
| B3 | `src/viewer/json-scan.js`（文件头 JSDoc） | 仍写「大 body 页据此建行索引即可随机渲染任意行」，与 Ruling 8 矛盾（不得用原文切片重拼 pretty 行） |
| B4 | `public/admin.html`（F19 的 SSE 分支） | **SSE 结构化分支仍未 try/catch 包裹**（`:5126` 附近），与已修的非 SSE 分支同源 → 解析器抛错会白掉整个档 |
| B5 | `public/admin.html`（F6 失败分支） | 加载失败后 `#arc-note` 仍留「正在扫描该文件…」，与错误横幅并列 |
| B6 | `public/admin.html`（F9 确认框） | 用了原生 `window.confirm()`，而同文件已有通用 `confirmDialog` 模态（`admin.html:1783-1808`，7 处在用，z-index 50）→ 原生 confirm 阻塞 JS 线程且与全台风格不一致 |
| B7 | `public/admin.html`（① 档注释） | 曾把"非 JSON ≤2MB 仍全文 `<pre>`"写成"Task 15 现状，语义勿改"（F2 已修代码，注释同步情况需复核） |
| B8 | `tests/e2e/specs/admin-capture-archive.spec.js` | **F6 的 e2e 依赖前序 spec 播种的文件**（单跑该用例会失败）→ 用例不自包含 |
| B9 | `src/viewer/families.js` / `src/viewer/json-scan.js` | 若干**形参名与语义相反**（如 `buildBodySection` 的 `e` 实为整条记录——F19 轮已改名，需复核其余处） |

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

---

## 附：本轮做过的关键取舍（详见设计文档与 git 历史）

- **归档读取**：顺序扫描 + 内存环形缓冲（不做会话级明文临时文件——明文落盘是设计明文排除项）
- **快路径切点**：切在 `,"requestBody":`（多 parse 三个 header 数组，换 content-type 可取）
- **族识别"不猜"**：判据只用各族**独占**字段；两族判据同时命中 → 返回 null → 页面给手动选择器
- **"快路径是优化不是前提"**：快路径取不到字段或解析失败 → 回退整行 parse；快/慢两路共用同一"这行算不算数"的判定
- **写路径顺序**：先定文件名 → 序列化 → 再开文件（解开 captureFile ↔ 滚动判定的循环依赖；坏记录不留 0 字节文件、不消耗序号）
