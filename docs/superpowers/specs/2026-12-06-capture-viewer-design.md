# 抓包观测增强：body 高亮 / SSE 双视图 / 大包独立页 / 落盘归档浏览页(全设计)

日期:2026-12-06
状态:待批准(方案已与需求方对齐:归档读取=A 顺序扫描+内存环形缓冲;SSE 自动识别协议;大包内存优先回落磁盘)

## 背景与问题

抓包页 `/_admin/capture`(public/admin.html 的 capture 模式)目前只能做"看得见"但不好看、不好用:

1. **body 无高亮**。`buildBodySection`(admin.html:3743)分三档:≤64KB 直接 pretty-print 成纯文本 `<pre>`(无任何着色);64KB–2MB 给 64KB 纯文本预览 + "查看全文"按钮,点开走 `mountJsonViewer`(admin.html:3633)才有 JSON 语法着色;>2MB 非 JSON / >10MB JSON 只剩下载按钮。也就是说**默认视图下 body 全是黑白纯文本**——排查 AI 网关时最常看的就是 JSON,却要多点一次才能看到着色。
2. **SSE 响应没有组装结果**。抓的是上游原始字节(OpenAI chunk 流或 Anthropic 事件流都可能是;协议转换场景抓的是转换前的上游流),页面只给一个 `stream` 徽标,body 原样当文本显示。想看"这条流最终说了什么"必须自己读几百个 `content_block_delta`。
3. **大体量只能下载**。超限 body 给的是下载按钮,没有"就地细看"的出口;而且现有 `mountJsonViewer` 只服务 JSON,非 JSON 大文本、SSE 原始流都没有虚拟滚动视图。
4. **落盘抓包结果完全无法在网页上看**。`src/capture.js` 把记录以 JSON 行写进 `capture-YYYYMMDD-NNN.zst`(zstd 单流),但**没有任何读取接口**——出了事只能 SSH 上机器手工 `zstd -dc` 翻文件。

## 目标

- G1 抓包详情内 body 默认带语法高亮(JSON 着色;SSE 原始流按行着色;非 JSON 纯文本不着色)。
- G2 SSE 响应提供两种视图:**原始事件流** 与 **组装后的完整 JSON**(自动识别 Anthropic / OpenAI chat / OpenAI responses 三族,组装结果含 usage 等结构信息,与官方 SDK 最终收到的结构对齐)。
- G3 所有大体量文本走虚拟滚动:body 内联全文、SSE 两视图、大 body 独立页、归档记录列表。
- G4 超大(超出内联渲染上限)的 body / SSE 提供"在新页面查看"按钮,新页面用虚拟滚动渲染。
- G5 新增归档浏览页:选 zstd 文件 → 顺序浏览记录 → 筛选(状态码/时间/是否截断)→ 正文关键词搜索 → 导出单条记录。
- G6 大 body 独立页的数据来源**内存优先、回落磁盘**。

## 非目标

- 不改落盘格式(保持"一个文件一条 zstd 流、JSON 行追加")。
- 不做跨文件 / 跨天的全局搜索:一次只搜一个文件。
- 不改抓包**写入**语义(除新增两个定位字段外,见 §7.1):不重排、不分片、不改压缩参数。
- 不做 SSE 重放:组装是离线文本组装,不重新发请求。
- 不做归档文件的删除 / 清理 UI(过期清理由既有 `CAPTURE_KEEP_DAYS` 负责)。
- 不做整包下载(归档文件本身在文件系统里,页面只提供单条记录导出)。
- 不给归档页做写入类操作。

## 反目标(以下情形视为失败)

- **明文报文落盘**。任何方案都不得把解压后的 body 写成明文文件。选定方案 A 天然满足;后续任何人想加"临时明文缓存"需重新过审。
- **浏览器被大 body 拖死**。10 万行级别的文本滚动必须流畅;渲染不得一次性建出全量 DOM。
- **服务端被归档扫描打爆**。打开一个 100MB 压缩文件不得把索引撑成几百 MB;索引只留轻量元数据。
- **组装结果与官方 SDK 不一致**。组装口径必须能对照 SDK 收到的对象;认不出的事件流宁可退回事件列表,也不猜。
- **现有用例回归**。既有抓包 e2e、管理台 e2e、单元与集成测试必须全绿。

## 约束

- `public/admin.html` 是**单文件、无构建步骤、无框架、无外部依赖**的管理台(vanilla JS,`var` + `function` 风格);运行期唯一必须随 `src/` 部署的页面文件。新增页面**不新增部署物**(见 §7.9 的模式分派方案)。
- 全局 XSS 纪律:动态字符串一律 `textContent` 注入,**全文不使用 innerHTML**。
- 管理台 CSP:`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'`。**不引入外链脚本**(否则要放宽 CSP),因此前端纯逻辑只能内联在 admin.html 内。
- 页面分派靠 `location.pathname` 精确匹配(`ADMIN_MODE`,admin.html:649),服务端页面本体路由也是精确匹配四个路径(impersonator.js:372)。
- 运行时 Bun;单测/集成 `node --test tests/unit tests/integration`;e2e Playwright(`tests/e2e/specs`)。
- 抓包详情与 body 属 **sudo 门禁**(与开启抓包同一把钥匙,impersonator.js:670);抓包流元数据只需**登录会话**。新接口沿用同一分界。
- 抓包内存缓冲:最多 64 条且惰性填充(30s 内有轮询才入内存,capture.js:88),详情接口可能 404("记录已不在服务端内存缓冲")。
- `CAPTURE_MAX_BODY` 默认 1MB、钳制上限 100MB;单文件 `CAPTURE_MAX_FILE_SIZE` 默认 100MB;`CAPTURE_KEEP_DAYS` 默认 7 天。
- zstd 流**不可随机定位**(单帧),这是归档读取方案的硬约束来源。
- 前端纯函数无法被 node 单测直接引用(无外链脚本)→ 前端逻辑的自动化验证走 **Playwright `page.evaluate`** 直调页面内函数。

## 方案选择

- **归档读取:A(选定)顺序扫描 + 内存环形缓冲**。打开文件时服务端从头流式解压一遍,边扫边建**轻量元数据索引**(行号/时间/方法/路径/状态/两侧字节数/截断标记),供列表与筛选;同时把最近若干条**原始行文本**留在内存环形缓冲。点开详情先查缓冲,命中秒回;未命中则重扫定位到该行(大文件约 1s,带加载态)。
- B(否)**会话级临时明文文件**:全量解压到同目录临时 `.jsonl`(0600)建行偏移索引,随机访问 O(1)。否的原因:明文报文落盘(违反反目标)+ 磁盘占用翻倍(解压后可达 GB 级)+ 需写清理逻辑。
- C(否)**改落盘格式为每记录一 zstd 帧**:写盘时每条独立压帧并记 (帧偏移,帧长),读时单帧解压 → O(1) 随机访问且无明文。否的原因:动生产写路径(需大范围回归)、旧单帧文件要降级顺序扫、每条独立压缩压缩率略降;A 已能满足需求,C 留作将来升级路径。
- **SSE 组装:自动识别事件族**(需求方明确:不需要外部指定协议)。识别 Anthropic messages / OpenAI chat completions / OpenAI responses 三族,任一族匹配即按该族口径组装;认不出则退回"事件列表 + 文本拼接",不硬猜。
- **大 body 来源:内存优先、回落磁盘**(需求方选定)。
- **新页面形态:单 HTML 多模式**。新增 `/_admin/archive`(归档浏览)与 `/_admin/capture/body`(大包查看)两个模式,不新增 HTML 文件、不改部署流程。
- **页面内纯逻辑靠 Playwright `page.evaluate` 测**,不引入外链脚本(避免放宽 CSP)。

## 设计细节

### 7.1 抓包记录新增定位字段(写路径的**唯一**改动)

为了让"新页面查看超大 body"能落到磁盘上的具体记录,记录里需要自带"我写在哪个文件"。

- `src/capture.js` 的 `ingest` 调整为:选定文件 → `JSON.stringify` → 入队写入;被选中的文件名回填到记录的 `captureFile` 字段。
- **只加 `captureFile`,不加行号字段**。原因:行号只能在**入队时**分配(记录内容序列化后不能再改),而写入是异步的——文件被标毒(ENOSPC 等)时队列里尚未执行的写操作会被直接丢弃(capture.js:383 `if (!file.zstd || file.poisoned || file.closed) return resolve();`),该文件便出现**行号空洞**:入队时分配的序号与文件里的**实际行号**对不上。而归档页的行号以扫描器实际解析结果为准,两者不一致会让"新页面查看"链到**错误的记录**。宁可多一次 id 索引查找,也不落一个会漂的行号字段。
- **文件内定位改用 `id`**:记录内容里本就带 `id`(进程内自增),**同一文件内唯一**——新进程必开新序号文件(`openFile` 的 existsSync 去重),不会写回旧文件,故 id 不跨文件重复。归档扫描器建索引时同时记 `id → line` 映射,跨页定位即 (file, id) → line → 取行。
- **向后兼容**:旧文件没有 `captureFile`。抓包页的"新页面查看"按钮在缺该字段时退化为"仅按 id 请求";服务端先查内存缓冲,查不到则提示"该记录为旧格式,无法定位落盘位置,请到归档页手动查找"。
- 影响面:每条记录多约 30 字节;`META_FIELDS`(capture.js:93)加 `captureFile`(有值才带)→ 抓包流元数据里也会带上,列表页可据此拼出归档页深链。
- `pushMem` 的内存估算(`JSON.stringify(rec)` 字节数)自动包含新字段,无需额外处理。
- **记录永不跨文件**:滚动判定发生在写入之前(capture.js:370-377),整条记录进新文件,哪怕它自己就超过 `CAPTURE_MAX_FILE_SIZE`(`prev.bytes > 0` 防死循环)。`CAPTURE_MAX_BODY` 的截断是**内容层面**的(只留 body 前缀 + 截断标记),与文件切分无关。

### 7.2 归档读取模块(新增 `src/capture-archive.js`)

独立于 `capture.js`(后者是写入流水线,本模块是只读检索),职责:

**文件枚举**
- 目录取 `cfg.capture.dir`(与写入侧同一解析规则:`resolveCaptureDir`,capture.js:25)。
- 只列 `capture-*.zst`(`fileDateOf` 可解析日期段),按日期倒序、同日按 seq 升序。
- 每项:`{ name, bytes, mtimeMs, day, seq }`。**记录数不在列表期给出**(要扫描才知道),未打开过的文件显示 `—`。

**扫描器(单文件)**
- 流式解压 zstd(`zlib.createZstdDecompress()` 管道到逐行解析器),逐行 `JSON.parse`。
- **容错**:
  - 正在写入的文件尾部 zstd 帧不完整 → 解压流以 error 结束 → **不视为失败**,取已解析部分并在响应里标 `partial: true`(页面提示"文件写入中,内容可能不完整")。
  - 单行 JSON 解析失败 → 该行跳过并计入 `badLines`,不中断整文件扫描。
- 每行抽取**轻量元数据**:`line, t, id, method, path, endpoint, backend, modelRequested, modelFinal, status, protocolConverted, stream, durationMs, requestBodyBytes, responseBodyBytes, requestBodyTruncated, responseBodyTruncated, requestContentType, responseContentType`。
  - 索引同时维护 `id → line` 映射(供 §7.1 的 (file, id) 定位);`id` 在文件内唯一。
  - `requestContentType` / `responseContentType`:从 `requestHeaders` / `responseHeaders` 扁平数组里找 `content-type`(大小写不敏感)——前端据此判断是否 SSE。
  - `requestBodyBytes` / `responseBodyBytes`:body 字符串的 UTF-8 字节数。
- **索引缓存**:键 = `name|size|mtimeMs`(文件变了自动失效),进程内 LRU,最多 8 个文件索引;单文件索引条目上限 50 万条(超出只索引前 50 万并标 `truncated`)。
  - 内存量级:每条约 100–150B → 10 万条约 10–15MB,8 个文件上限约 100MB 量级。索引条目用**紧凑数组**(平行数组或定长字段对象)而非每条一个大对象。
- **环形缓冲**:每个已扫描文件保留最近 **64 条原始行文本**(总字节上限 16MB,超出按 FIFO 丢),用于详情秒回。缓冲内容是**解压后的明文**,但只在进程内存里,不落盘(符合反目标)。

**定位与取行**
- `getRecord(file, line)`:命中环形缓冲 → 直接返回该行 JSON;未命中 → **重扫**到该行(从头解压,跳过前 line-1 行)后返回,并把结果写回环形缓冲。
- `findLineById(file, id)`:查该文件的索引(必要时先建索引)→ 返回 line;供 §7.1 的 (file, id) 定位。
- 扫描器在重扫时是**一次性**的(不建索引),只取目标行——避免为一次取行付出全量 parse 成本(只 parse 到目标行为止,前面的行只做字节跳过,不 JSON.parse)。

**搜索**
- `search(file, q, side)`:全量扫描,`side` ∈ `both|request|response`,body 子串匹配(大小写不敏感)。
- 返回命中行号 + 每处命中的上下文片段(命中位置前后各 120 字符,同一行多处命中取前 3 处),命中总数上限 200(超出标 `truncated`)。
- 单次搜索 = 一次全量解压 + 逐行 parse + 匹配,大文件约 1–3s。**不缓存搜索结果**(每次独立,避免缓存膨胀)。

**导出**
- `getRecord(file, line, download)`:复用取行结果,`download=1` 时以 `Content-Disposition: attachment` 返回**原始行文本**(application/json)。

### 7.3 新增 API(impersonator.js 路由层)

统一前缀 `/_admin/api/capture/`。门禁:列文件 / 归档元数据 = 登录会话;记录详情 / 搜索 / body = **sudo**(与现有 `/api/capture/detail` 同构:校验 `SUDO_COOKIE` + `admin.verifySudo`)。

| 方法 | 路径 | 门禁 | 说明 |
|---|---|---|---|
| GET | `/files` | 会话 | 列出 zstd 文件 |
| GET | `/archive?file=&offset=&limit=&status=&from=&to=&trunc=` | 会话 | 归档记录元数据(带筛选) |
| GET | `/archive/record?file=&line=[&download=1]` | sudo | 单条完整记录 |
| GET | `/archive/search?file=&q=&side=&limit=` | sudo | 正文关键词搜索 |
| GET | `/body?id=[&file=][&side=]` | sudo | body 原文(text/plain) |

**`GET /files`** → `{ available, dir, files: [{name, bytes, mtimeMs, day, seq}] }`
- `available=false` 表示未配置 `CAPTURE_DIR`(页面显示空态引导,与抓包页空态两支同风格)。

**`GET /archive`** → `{ file, total, totalAll, offset, entries, scanMs, partial, badLines, truncated }`
- `file` 必填,必须匹配 `capture-*.zst` 且在目录内(**路径穿越防护:文件名只允许 `^[A-Za-z0-9._-]+$` 且不含 `/`**)。
- 首次调用该文件时**同步扫描建索引**(大文件数秒),响应带 `scanMs`,页面显示加载态。
- `limit` 默认 200、上限 1000;`offset` 默认 0。
- 筛选参数:`status`(逗号分隔的状态码,如 `404,500`)、`from`/`to`(ISO 时间串,闭区间)、`trunc=1`(只看有截断的记录)。筛选在**索引上**做(不重新扫文件),返回 `total`(过滤后)与 `totalAll`(原始)。
- `entries` 即 §7.2 的轻量元数据。

**`GET /archive/record`** → 完整记录 JSON(与落盘行内容一致,含 headers / body / upstreamRequestBody)。`download=1` → `Content-Disposition: attachment; filename="capture-<file>-line-<n>.json"`,`Content-Type: application/json`。

**`GET /archive/search`** → `{ hits: [{line, side, snippet}], total, truncated, scannedLines }`

**`GET /body`** → `text/plain; charset=utf-8`,body 原文。
- `id` 必填(记录 id);`side` ∈ `response`(默认)/ `request`;`file` 可选(来自记录的 `captureFile`)。
- 取数顺序(**内存优先、回落磁盘**):
  1. 按 `id` 查服务端内存缓冲 → 命中直接返回对应侧的 body;
  2. 未命中且给了 `file` → 按 (file, id) 查该文件索引(必要时先建索引,大文件数秒)→ line → 取行 → 返回对应侧 body;
  3. 未命中且没给 `file`(旧格式记录)→ 404 + `{ error: 'record not locatable on disk（缺少 captureFile）' }`。
- `Content-Length` 随实际长度给出,前端据此显示进度与体积。
- body 缺失或为空 → 404 + `{ error: 'body unavailable' }`。
- 二进制 body(非法 UTF-8)按现状口径:落盘时已是字符串,直接原样输出。

### 7.4 前端:通用虚拟滚动文本视图

现状 `mountJsonViewer`(admin.html:3633)是**行数组**版虚拟滚动(行池 + rAF 节流 + 行号 memo)。本设计把它泛化为 `mountVirtualText(container, opts)`:

```
opts = {
  lineCount,                  // 总行数
  getLine(index) -> string,   // 取第 index 行的文本(惰性)
  height,                     // 滚动容器高度(px)
  lineHeight,                 // 行高(默认 JV_LINE_H = 20)
  highlight,                  // 可选:行文本 → token 片段数组(着色)
  onReady(render)             // 挂载完成回调(供外部触发重绘)
}
```
- 保留现有实现的所有性能手法:行池上限(`JV_POOL_MAX`)、可视窗 ±`JV_OVERSCAN`、行内容按行号 memo(rAF 节流)、`destroy()` 摘监听并防在途帧空跑。
- **新增:惰性取行**。现状的 `lines` 是预切好的数组;新实现允许 `getLine` 惰性取(大 body 场景按行起点偏移数组切,不预先复制全量行字符串)。
- **新增:高亮回调**。`highlight` 为空 → 整行 textNode;非空 → 按 token 片段建 span(复用现有 `jv-key/jv-str/jv-num/jv-lit/jv-pun` 类名与 CSS,已在 admin.html:365-369)。
- **行高恒定**的前提保持:所有行一律 `height/line-height: 20px`;超长行横向溢出由 `.jv-line` 的 `overflow-x` 承担(现状行为,不改)。
- 现有 `mountJsonViewer` 保留为该通用实现的一个薄封装(`getLine = i => lines[i]`,`highlight = tokenizeJsonLine`),行为不变。

### 7.5 前端:JSON 高亮落到内联视图

现状内联 body 是 `buildBodyPre`(admin.html:3718)→ 纯文本 `<pre>`。改为:

- 新增 `buildHighlightedPre(text)`:按 `\n` 切行,逐行 `tokenizeJsonLine` 建 span,包进 `<pre class="cap-pre">`。
  - `tokenizeJsonLine` 已在 admin.html:3550 附近实现,对**非 JSON 行**会退化成纯文本片段(逐字符扫,遇到引号/数字/字面量/标点才切段)——即"尽力而为"的宽松着色,不会抛错。
- **行数护栏**:内联高亮只在行数 ≤ `CAP_INLINE_LINES`(定 2000)时启用;超出则退回纯文本 `<pre>` + "查看全文"按钮(现状的 `mountJsonViewer` 路径接管)。
  - 理由:2MB pretty JSON ≈ 2 万行,逐行建 span ≈ 20 万 DOM 节点 → 必卡。行数比字节数更能预测 DOM 量。
- **字节护栏**:`buildBodySection` 的现有分档保持,只把"纯文本"换成"高亮文本":
  - ≤64KB(`CAP_PREVIEW`):内联 pretty + 高亮(行数超护栏则纯文本)。
  - 64KB–2MB:64KB 预览切片(高亮,切片不 parse,按原文逐行着色)+ "查看全文"按钮 → 现状的虚拟滚动查看器(已有高亮)。
  - >2MB 非 JSON / >10MB JSON:见 §7.7 的"新页面查看"按钮。
- 现有 `bodyDisplayText`(admin.html:3705)的 pretty 逻辑(`JSON.parse` + `JSON.stringify(…, null, 2)` + 二次上限复检)不变;`allowPretty=false` 用于预览切片。

### 7.6 前端:SSE 双视图与组装

**识别 SSE**
- 判据(任一成立即视为 SSE):响应 `content-type` 含 `text/event-stream`;或 body 前若干字符匹配 `^\s*(event:|data:)`。
- 判据用记录里的 `responseContentType`(归档元数据投影)或详情记录里的 `responseHeaders`。

**视图切换**
- 详情区顶部出现两个 tab:`原始事件流` / `组装结果`。
- 默认停在**原始事件流**(忠实呈现上游字节);组装失败或认不出协议时,组装 tab 显示明确原因并禁用/降级。

**原始事件流视图**
- 按行拆,逐行着色:
  - `event: <name>` → 事件名(accent 色)。
  - `data: <json>` → `data:` 前缀中性色,其后 JSON 用现有 JSON token 类着色(整行当 JSON 行喂 `tokenizeJsonLine`)。
  - `data: [DONE]` → `[DONE]` 特别标记。
  - `:` 开头的注释行 → muted。
  - 空行 → 空行。
- 走通用虚拟滚动(大流不卡)。

**组装算法(纯函数 `assembleSse(events) -> { ok, family, result, reason }`)**

事件解析(先于组装):按空行分块,每块收集 `event:`(可选)与 `data:`(多行按 `\n` 连接),`data` 值尝试 `JSON.parse`;解析失败的事件记 `parseError`。

族识别(按事件形状,不看 content-type):
- **anthropic**:出现 `message_start` 事件(或 data.type === 'message_start')。
- **openai-chat**:data 含 `choices[0].delta` 或 `choices[0].message`。
- **openai-responses**:data.type 以 `response.` 开头(如 `response.created` / `response.output_text.delta` / `response.completed`)。
- 都不匹配 → `family='unknown'` → 组装视图降级为**事件列表**(每行:事件名 + 关键字段摘要)+ **拼接文本**(把所有 delta 文本拼起来)。

各族组装口径:

- **Anthropic**(`message_start` / `content_block_start` / `content_block_delta` / `content_block_stop` / `message_delta` / `message_stop`):
  - `message_start.message` 为骨架(id / type / role / model / content / stop_reason / stop_sequence / usage)。
  - `content_block_start` 按 `index` 建块:`text` → `{type:'text', text:''}`;`thinking` → `{type:'thinking', thinking:''}`;`tool_use` → `{type:'tool_use', id, name, input:{}}`。
  - `content_block_delta` 按 `index` 追加:`text_delta` → `text += delta.text`;`thinking_delta` → `thinking += delta.thinking`;`input_json_delta` → `input` 记为**待解析的 JSON 片段串**(拼接后 `JSON.parse`;失败则保留原始串)。
  - `content_block_stop` 封块。
  - `message_delta` → 覆盖 `stop_reason` / `stop_sequence`,并合并 `usage`(`output_tokens` 等)。
  - `message_stop` → 结束标记。
  - 输出 = 一份完整 Anthropic message 对象(与 SDK 收到的结构对齐)。
- **OpenAI chat**(`data.choices[0].delta`):
  - 骨架取首个 chunk:`id` / `model` / `created` / `object:'chat.completion'`。
  - `delta.role` → `message.role`;`delta.content` → `message.content` 拼接(字符串直接拼,数组形态按 OpenAI 的 content part 形态逐块追加)。
  - `choices[0].finish_reason` → `finish_reason`。
  - `usage`(末块可能带)→ `usage`。
  - 输出 = 一份 `chat.completion` 对象。
- **OpenAI responses**(`response.*` 事件):
  - `response.created` / `response.in_progress` → 骨架 `response` 对象。
  - `response.output_item.added` → 追加输出项(`{type, id, status, content:[]}`)。
  - `response.output_text.delta` → 按 `item_id` / `output_index` 找到对应项,追加到其 `content[0].text`。
  - `response.function_call_arguments.delta` → 追加到对应项的 `arguments` 串。
  - `response.output_item.done` / `response.completed` → 用其 `item` / `response` 覆盖/补全(最终对象优先)。
  - 输出 = 一份 `response` 对象(含 `usage`)。
- 统一兜底:任何族组装过程中遇到无法解释的事件 → **不丢弃**,记入 `warnings[]`,组装结果照常产出并在页面上标注"N 条事件未纳入组装"。

**渲染**
- 组装结果是一份 JSON → 走 §7.5 的高亮路径(≤2000 行内联高亮;超出 → 虚拟滚动查看器)。
- 组装视图额外给一行元信息:族识别结果、事件条数、被忽略/警告条数。

### 7.7 前端:抓包页改动

1. **body 高亮**(§7.5)。
2. **SSE 双视图**(§7.6):响应体段(`buildBodySection` 的 responseBody 分支)在识别为 SSE 时,渲染为两个 tab。
3. **"在新页面查看"按钮**:
   - 触发条件:body 超出内联渲染上限(`> CAP_FULL_HARD` 的非 JSON,或 `> CAP_JSON_PRETTY_MAX` 的 JSON),或 SSE 原始/组装视图体量过大。
   - 按钮文案:`在新页面查看完整内容` → 打开 `/_admin/capture/body?id=<id>&file=<captureFile>&side=response`(缺 `captureFile` 时退化为 `?id=<id>`)。
   - **保留下载按钮**(`下载` 与 `在新页面查看` 并列,不替换)——两者用途不同:下载拿原件,新页面就地细看。
   - 新窗口打开(`target="_blank"`),沿用现有观测页新开的做法。
4. 列表页新增列:抓包流元数据带 `captureFile` 时,卡片行给一个"归档深链"入口(跳 `/_admin/archive?file=…`)——便利项,非必需。

### 7.8 前端:大 body 独立页 `/_admin/capture/body`

- 页面构成:
  - 顶部:来源标识(文件名 + 记录 id,归档页来源时再加行号)、体量(字节/字符)、截断标记、`← 返回` 链接(回抓包页或归档页,用 `document.referrer` 或显式参数 `from`)。
  - 主体:虚拟滚动文本视图 + 高亮。
  - **SSE 特例**:body 识别为 SSE 时,复用 §7.6 的双视图(原始 / 组装)。
- 取数:`GET /_admin/api/capture/body?id=…[&file=…][&side=…]` → `resp.text()` 一次取全量。
  - 前端**不预先切全量行数组**:取全文后只建**行起点偏移数组**(`Uint32Array`,每行 4B,10 万行 400KB),按可视窗惰性切行 → 内存 ≈ 文本本体 + 偏移数组,避免"文本 + 行数组"双份。
  - body 超 64MB 时先弹确认("体积较大,可能占用较多内存"),用户确认再取。
  - JSON 高亮:该页允许更大的 parse 上限(定 64MB),超限则按原文逐行尽力着色。
- 无 `id` → 显示"缺少定位参数"空态。

### 7.9 前端:归档页 `/_admin/archive`

**布局**(两栏):
- 左栏(约 300px):文件列表。按日期分组(倒序),每项:文件名、字节数、mtime、记录数(未扫描显示 `—`,扫描后回填)。
- 右栏:工具条 + 记录列表 + 详情面板。

**工具条**:
- 筛选:状态码(文本,逗号分隔)、时间范围(起/止)、"只看截断"开关。
- 搜索:正文关键词输入框(回车/防抖 400ms 触发),可选限定侧(`请求/响应/两者`)。
- 提示行:命中数 / 总数 / 扫描耗时。

**记录列表**:
- 固定行高虚拟滚动(§7.4),行内容:`[时间] 状态 方法 路径 → 端点@后端 模型 耗时 大小 截断标记`。
- 数据按需分页拉取(`offset`/`limit`),未加载的行显示占位骨架。
- 点击行 → 右下详情面板(与抓包页详情同构:headers 三段 + body 段 + SSE 双视图),详情走 `/archive/record`。
- 选中行给"导出 JSON"按钮 → `/archive/record?…&download=1`。

**空态/错误态**:
- 未配置 `CAPTURE_DIR` → "服务端未配置 CAPTURE_DIR" + 指向配置页的链接(与抓包页空态两支同风格)。
- 文件为空 → "暂无落盘抓包文件"。
- 扫描中 → 加载态 + 耗时(大文件数秒,必须给反馈)。
- 文件正在写入 → 顶部提示"该文件仍在写入,内容可能不完整"。

**模式分派与服务端路由**:
- `ADMIN_MODE` 增 `archive` 分支(`location.pathname === '/_admin/archive'`),标题「归档」。
- 大 body 页:`location.pathname === '/_admin/capture/body'` → `ADMIN_MODE = 'body'`。
- 服务端页面本体路由(impersonator.js:372)从精确匹配四个路径改为**同时放行** `/_admin/archive` 与 `/_admin/capture/body`。
- 顶栏观测链接:config 页顶栏加「归档」链接(与现有「日志」「请求流」并列,`target="_blank"`,body[data-mode] 门控在非 config 模式隐藏)。
- 三个新模式都要接入既有的 401 统一处理(登录卡)与 mode 分派骨架(`bootCurrentMode` 等),沿用 log / capture 的现成模式。

### 7.10 部署与文档

- **不新增部署文件**:`public/admin.html` 仍是唯一页面文件。
- `deploy/impersonator.service` 无需改动。
- README 需更新:
  - 「请求流」条目补充 body 高亮 / SSE 双视图 / 新页面查看。
  - 新增「归档浏览」条目(`/_admin/archive`):文件浏览、筛选、搜索、导出的能力与 sudo 门禁。
  - 「抓包」章节补充:落盘文件可经归档页查看;记录新增 `captureFile` 字段(定位用)。
  - README.en.md 同步。
- `impersonator.env.example` 无新增键(归档页复用 `CAPTURE_DIR`),但可在抓包配置段补一行说明"归档页读取同目录的 capture-*.zst"。

## 测试

**单元(`node --test`)**
- `tests/unit/test-capture.js` 扩展:
  - `captureFile` 回填:同文件连续记录该字段相同;滚动到新文件后变更。
  - 写盘后重读该文件,记录里含 `captureFile`,且能由 (file, id) 在归档索引里定位到该行。
  - **记录不跨文件**:构造一条超过 `CAPTURE_MAX_FILE_SIZE` 的记录 → 断言它独占新文件、前一文件不含它(写路径的既有不变式,补一条回归测试钉住)。
  - **行号空洞场景**:文件被标毒导致丢写 → 断言归档扫描器给出的行号仍与文件实际内容一一对应(索引以实际解析为准)。
- 新增 `tests/unit/test-capture-archive.js`(扫描器依赖注入文件读取,便于用内存夹具):
  - 扫描:解析出全部记录的轻量元数据;`content-type` 抽取;字节数统计;`id → line` 映射正确。
  - 容错:坏行跳过并计数;尾部截断的 zstd 流 → `partial=true` 且返回已解析部分。
  - 索引缓存:同键复用;文件 size/mtime 变化 → 失效重建。
  - 筛选:状态码集合、时间区间、只看截断;`total` 与 `totalAll` 正确。
  - 搜索:命中行号与片段、大小写不敏感、side 限定、命中数上限。
  - 定位:命中环形缓冲与未命中重扫两条路径都返回同一条记录;`findLineById` 命中正确行。
  - 路径穿越:`file` 参数含 `/`、`..`、非法字符 → 拒绝。

**集成(`tests/integration`)**
- 新增 `test-capture-archive-integration.js`:起服务 → 造一个含若干记录的 zstd 抓包文件 → 依次调 `/files`、`/archive`、`/archive/record`、`/archive/search`、`/body`,断言状态码与内容;未提权时 sudo 接口 403。

**e2e(Playwright)**
- 抓包页(body 高亮 + SSE 双视图 + 大包按钮):
  - 开窗 → 造一条 JSON 请求 → 展开详情 → 断言 `.cap-pre` 内存在 `.jv-key` span(高亮生效)。
  - 造一条 SSE 响应 → 展开 → 切到"组装结果" → 断言页面出现组装后的 usage 字段。
  - 超限 body → 断言"在新页面查看"按钮存在且 href 指向 `/_admin/capture/body`。
- 大 body 页:打开 → 断言虚拟滚动容器存在、行数正确、可视窗内 DOM 行数远小于总行数(证明虚拟化生效)。
- 归档页:造 zstd 文件 → 选文件 → 记录列表出现 → 筛选(状态码)→ 搜索(关键词命中)→ 点行看详情 → 导出(断言下载响应头)。
- SSE 组装纯函数:用 `page.evaluate` 直调页面内 `assembleSse`,覆盖 Anthropic / OpenAI chat / OpenAI responses 三族 + unknown 降级,断言组装结果结构。
- 既有 e2e(specs:admin-capture / admin-console / admin-log / admin-routing / admin-mobile)不得回归;新增模式不应影响既有模式的 `body[data-mode]` 门控。

## 风险与取舍

| 风险 | 缓解 |
|---|---|
| 归档首次打开需全量解压 + 逐行 parse,大文件数秒 | 同步扫描 + 明确加载态 + `scanMs` 回显;索引按 (name,size,mtime) 缓存,二次打开秒回 |
| 索引常驻内存(8 文件 × 最多 50 万条) | 轻量定长字段投影(约 100–150B/条)+ LRU 上限;超出条目上限截断并提示 |
| 大 body 在浏览器内存翻倍(文本 + 行偏移) | 只建偏移数组不建行数组;>64MB 先确认;`resp.text()` 后不再二次复制 |
| 明文 body 出现在服务端内存(环形缓冲) | 仅内存不落盘;缓冲总字节上限 16MB,FIFO 丢;不入日志 |
| SSE 族识别误判 | 判据取自事件结构而非声明;认不出即降级事件列表,不猜;组装结果标"未纳入事件"计数 |
| 组装口径与 SDK 不一致 | 三族口径逐条对齐官方事件序列;单测 + e2e 各覆盖一族 |
| 落盘格式新增字段影响旧文件 | 旧文件缺 `captureFile` 不影响读取(归档按扫描器实际行号);缺字段时大包按钮降级为 id 路径,查不到磁盘位置则明确提示去归档页手找 |
| 页面体积继续膨胀(admin.html 已 231KB) | 新代码集中在一段,不再拆文件(拆了要改 CSP + 部署) |

## 留给实现者的部分(可自行拍板)

- 归档页两栏的具体宽度与视觉细节(沿用既有 CSS 变量与卡片样式)。
- 搜索片段的前后字符数(建议 120)与每行命中处数上限(建议 3)。
- 环形缓冲条数(建议 64)与字节上限(建议 16MB)的最终取值。
- 归档索引 LRU 的文件数上限(建议 8)与单文件条目上限(建议 50 万)。
- 行高以外的字号/间距微调。
- 单元测试文件名与夹具组织方式(沿用既有 `tests/unit/test-*.js` 约定)。
