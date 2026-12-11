# 抓包观测增强：body 高亮与族专用查看器 / SSE 三视图 / 大包独立页 / 落盘归档浏览页(全设计)

日期:2026-12-06
状态:待批准(方案已与需求方对齐:归档读取=A 顺序扫描+内存环形缓冲;SSE 自动识别协议;大包内存优先回落磁盘)

## 背景与问题

抓包页 `/_admin/capture`(public/admin.html 的 capture 模式)目前只能做"看得见"但不好看、不好用:

1. **body 无高亮**。`buildBodySection`(admin.html:3743)分三档:≤64KB 直接 pretty-print 成纯文本 `<pre>`(无任何着色);64KB–2MB 给 64KB 纯文本预览 + "查看全文"按钮,点开走 `mountJsonViewer`(admin.html:3633)才有 JSON 语法着色;>2MB 非 JSON / >10MB JSON 只剩下载按钮。也就是说**默认视图下 body 全是黑白纯文本**——排查 AI 网关时最常看的就是 JSON,却要多点一次才能看到着色。
2. **SSE 响应没有组装结果**。抓的是上游原始字节(OpenAI chunk 流或 Anthropic 事件流都可能是;协议转换场景抓的是转换前的上游流),页面只给一个 `stream` 徽标,body 原样当文本显示。想看"这条流最终说了什么"必须自己读几百个 `content_block_delta`。
3. **大体量只能下载**。超限 body 给的是下载按钮,没有"就地细看"的出口;而且现有 `mountJsonViewer` 只服务 JSON,非 JSON 大文本、SSE 原始流都没有虚拟滚动视图。
4. **落盘抓包结果完全无法在网页上看**。`src/capture.js` 把记录以 JSON 行写进 `capture-YYYYMMDD-NNN.zst`(zstd 单流),但**没有任何读取接口**——出了事只能 SSH 上机器手工 `zstd -dc` 翻文件。
5. **报文没有"专门设计"的呈现**。AI 网关的报文有明确的协议族(Anthropic Messages / OpenAI Chat / OpenAI Responses),需求方要求能识别出的请求值与返回值给出**针对性设计**的样式,"大体相同略有差异",且**有别于普通 JSON 和普通文本**——共八种查看器(§7.12)。

## 目标

- G1 抓包详情内 body 默认带语法高亮(JSON 着色;SSE 原始流按行着色;非 JSON 纯文本不着色)。
- G1b **族专用查看器**:能识别出的请求值/返回值给出针对性设计的**结构化时间线**(Anthropic Messages / OpenAI Chat / OpenAI Responses 六种样式),与通用 JSON、纯文本共八种查看器(§7.12)。
- G2 SSE 响应提供三个视图:**结构化**(族专用时间线)/ **组装后的完整 JSON** / **原始事件流**(自动识别 Anthropic / OpenAI chat / OpenAI responses 三族,组装结果含 usage 等结构信息,与官方 SDK 最终收到的结构对齐)。
- G3 所有大体量文本走虚拟滚动:body 内联全文、SSE 三视图、大 body 独立页、归档记录列表。
- G3b **渲染局部不必先处理全文**:大 JSON 走增量词法扫描(§7.13),只处理可见窗附近;着色本身逐行惰性。
- G4 被截断或超大的 body / SSE 提供"在新页面查看"按钮(与就地虚拟滚动并存),新页面用虚拟滚动渲染。
- G5 新增归档浏览页:选 zstd 文件 → 顺序浏览记录 → 筛选(状态码/时间/是否截断)→ 正文关键词搜索 → 导出单条记录。
- G6 大 body 独立页的数据来源**内存优先、回落磁盘**。

## 非目标

- 不改落盘格式(保持"一个文件一条 zstd 流、JSON 行追加")。
- 不做跨文件 / 跨天的全局搜索:一次只搜一个文件。
- 不改抓包**落盘格式与写入语义**:不重排、不分片、不改压缩参数、单条记录仍不跨文件。写路径的改动仅限两类:**新增字段**(定位字段 + 四侧字节数 + 客户端侧 body,见 §7.1/§7.16)与**在转换/改写出口多挂一道 capped tee**(§7.16)。
- 不做 SSE 重放:组装是离线文本组装,不重新发请求。
- 不做归档文件的删除 / 清理 UI(过期清理由既有 `CAPTURE_KEEP_DAYS` 负责);只做"强制落盘当前文件"(§7.18),不做任意文件的落盘/重写。
- 不做整包下载(归档文件本身在文件系统里,页面只提供单条记录导出)。
- 不给归档页做写入类操作。

## 反目标(以下情形视为失败)

- **明文报文落盘**。任何方案都不得把解压后的 body 写成明文文件。选定方案 A 天然满足;后续任何人想加"临时明文缓存"需重新过审。
- **浏览器被大 body 拖死**。10 万行级别的文本滚动必须流畅;渲染不得一次性建出全量 DOM。
- **服务端被归档扫描打爆**。打开一个 100MB 压缩文件不得把索引撑成几百 MB;索引只留轻量元数据;**扫描不得阻塞代理主链路**(异步分片让出事件循环)。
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
- **族专用查看器:纯结构化时间线 + 三个 tab**(需求方选定)。三档 tab 固定为 `结构化 | JSON | 原文`;`结构化` 是该族的消息时间线(卡片式,最像聊天界面、最好读),`JSON` 保留原始 JSON 高亮供核对,`原文` 是原始字节。共八种查看器 = 六个族专用 + 通用 JSON + 纯文本(§7.12)。
  - 否掉的替代:**只换主题色与字段分组的 JSON 高亮**(改动最小,但达不到"更美观、专门设计"的要求);**摘要卡 + 字段感知 JSON 树**(比纯时间线保守,不够"有别于普通 JSON")。
- **决定 1(需求方拍板)**:抓客户端侧(转换后)响应字节 → 新增 `clientResponseBody` 等字段,body 侧数由三侧变四侧(§7.16)。
- **决定 2(需求方拍板)**:放宽 CSP 到 `script-src 'unsafe-inline' 'self'`,三处纯逻辑放进 `src/viewer/` 共享模块目录,node 与浏览器**共用一份实现**(§7.17)。
- **决定 3(需求方拍板)**:族识别歧义时给"手动选择族"切换器,不自动猜(§7.12.4)。
- **大 JSON 走增量词法扫描,不全文处理**(需求方纠正)。现状"先 `JSON.parse` 全文 + `JSON.stringify` 全文缩进,再渲染局部"对大 body 太贵(10MB JSON 的解析对象树可达数十 MB 内存)。改为:**小 JSON 走现状路径,大 JSON 走自研增量 JSON 词法扫描器**(只处理可见窗附近,可提前停止、可从索引偏移续扫,直接吐 token 片段用于高亮)。详见 §7.13。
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
- 影响面:每条记录多约 60 字节;`META_FIELDS`(capture.js:93)加 `captureFile`(有值才带)→ 抓包流元数据里也会带上,列表页可据此拼出归档页深链。
- `pushMem` 的内存估算(`JSON.stringify(rec)` 字节数)自动包含新字段,无需额外处理。
- **记录永不跨文件**:滚动判定发生在写入之前(capture.js:370-377),整条记录进新文件,哪怕它自己就超过 `CAPTURE_MAX_FILE_SIZE`(`prev.bytes > 0` 防死循环)。`CAPTURE_MAX_BODY` 的截断是**内容层面**的(只留 body 前缀 + 截断标记),与文件切分无关。
- **同时新增 `clientResponseBody` / `clientResponseBodyTruncated` / `clientResponseBodyBytes` 三个字段**(§7.16,仅转换/改写场景有)与
- **同时新增 `requestBodyBytes` / `responseBodyBytes` / `upstreamRequestBodyBytes` 三个字段**(body 字符串的 UTF-8 字节数,capture 时已知),放在**元数据段**(即 `requestHeaders` 之前)——这是 §7.2"元数据前缀快路径"成立的前提(否则快路径拿不到字节数,只能整行 parse)。
  - **上游请求体从不截断**:`upstreamRequestBody` 存的是转换后的完整 body(`bodyData`,impersonator.js:1043),请求侧上限是 `readBody` 的 100MB → 它**没有**截断标记,只有字节数。四侧的"是否截断"分别取 `requestBodyTruncated` / `responseBodyTruncated` / `upstreamRequestBodyTruncated`(恒 false) / `clientResponseBodyTruncated`。
- **活动抓包文件名的反推**:`state.files` 的文件对象不含文件名(`{day, seq, bytes, stream, zstd, poisoned, closed}`,capture.js:244)→ 归档侧判断"是否活动文件"要用 `makeName(day, seq)` 反推(§7.2 的三态判据要用)。
- **已知的"内存有、磁盘无"记录**:`enqueue` 在写队列满(64)时返回 false(capture.js:299),记录**不落盘**,但 `pushMem` 照旧把它塞进内存缓冲(impersonator.js:1046)→ 这条记录的 `captureFile` 指向一个**不含它的文件**。磁盘回落时按 (file, id) 查不到 → 404(内存命中不受影响)。这是既有语义(队列满即丢新记录并告警),本设计不改变它,只是明确:大包页在这种情况下会 404,文案要说清"该记录未落盘(写队列满时丢弃)"。

### 7.2 归档读取模块(新增 `src/capture-archive.js`)

独立于 `capture.js`(后者是写入流水线,本模块是只读检索),职责:

**硬约束:只有已收尾的抓包文件可读**

实测(Node 26.14 与 Bun 1.4.5 行为一致):`src/capture.js` 用 `zstd.pipe(stream)` 挂**长驻压缩器**,`ingest` 只 `file.zstd.write(buf)`,压缩器**从不 flush**,只有 `closeCurrent → zstd.end()`(capture.js:282)才把整帧刷盘。

| | 未收尾 | 收尾后 |
|---|---|---|
| 盘上字节 | **0**(数据未达内部块大小时) | 完整帧 |
| 解压产出 | **0** 或(数据量大时)不完整帧 → Node 抛 `Z_BUF_ERROR` / Bun 静默给部分数据 | 全部内容 |

- 仓库自己的单测也印证:`tests/unit/test-capture.js:299` 读盘前必须先 `await capture.closeCurrent(s)`。
- **结论**:归档页是**事后工具**——只能读**已收尾**的文件(窗口停止 / 文件滚动 / 进程退出之后)。当前正在写的那个文件读不出内容。
- **例外出口(§7.18)**:用户可**手动强制落盘**当前文件 → 收尾后即可读(两步可达)。
- 由此:
  - 归档页对活动文件显示"**该文件仍在写入,内容将在窗口停止后完整**",不假装有内容;
  - `/body` 的磁盘回落**只对已收尾文件有效**;活动文件里的记录走内存路径(§7.3);
  - **测试夹具策略**:造完抓包后必须**先停止抓包让文件收尾**,再扫描(见 §测试);
  - `state.files` 的文件对象**不含文件名**(`{day, seq, bytes, stream, zstd, poisoned, closed}`,capture.js:244)→ 判断"是否活动文件"要用 `makeName(day, seq)` 反推(§7.1 的改动清单要带上这一条)。

**文件枚举**
- 目录取 `cfg.capture.dir`,路径解析与写入侧同源但**只读**(见 §7.11:归档侧不得 mkdir)。
- 只列 `capture-*.zst`(日期段用**放宽后**的 `fileDateOf` 解析,见 §7.11),按日期倒序、同日按 seq 升序。
- 每项:`{ name, bytes, mtimeMs, day, seq, active }`。`active` = 是否当前正在写的文件(`makeName` 反推比对)。
- **记录数不在列表期给出**(要扫描才知道),未打开过的文件显示 `—`。

**扫描器(单文件)——不得阻塞事件循环**
- 流式解压 zstd(`zlib.createZstdDecompress()` → 逐行切分),**异步分片推进**:每处理 N 行(建议 200 行)或每累积 256KB 就 `await` 让出事件循环一次(`await new Promise(setImmediate)`)。
  - 理由:100MB 压缩文件按真实压缩比解开是 0.5–1.5GB 的 JSON 行,纯 `JSON.parse` 要 5–15s 纯 CPU。**同步跑会整体卡住代理主链路与在途 SSE 流**,与反目标"服务端被归档扫描打爆"直接冲突。分片让出后,扫描期间代理仍可正常服务(只是 CPU 争抢)。
  - 同一文件**并发扫描去重**:第二个请求等待第一个的同一个 Promise,不重复扫。
- **元数据前缀快路径**:记录是固定 key 顺序的字面量对象(impersonator.js:1021),元数据全部排在 body 之前。因此:
  - 写路径把 `requestBodyBytes` / `responseBodyBytes` / `upstreamRequestBodyBytes` 也放进**元数据段**(在 `requestHeaders` 之前),使"元数据全部位于行首"成立。
  - 扫描时取行首到 `,"requestBody":` 之前的片段 + `}` → `JSON.parse` 得元数据;**解析失败、或取不到所需字段 → 回退整行 `JSON.parse`**(快路径是优化不是前提:字段取不到就走全量 parse,不得静默给出缺字段的记录)。
    - **切点为什么在 `,"requestBody":` 而不是 `,"requestHeaders"`**(2026-12-08 实施时修正):`requestContentType` /
      `responseContentType` 来自 **header 数组**,而 header 数组排在 `requestHeaders` **之后** → 按原切点走快路径
      会拿不到这两个字段。后移到 body 字段组起点,多 parse 三个 header 数组(量级 KB),body 仍完全不 parse。
  - 收益:1MB 的 body 行只解析几百字节而不是整行,扫描耗时从"解压+全量 parse"降到接近"解压"量级。
- **容错**:
  - 单行 JSON 解析失败 → 该行跳过并计入 `badLines`,不中断整文件扫描。
  - **文件级状态三态**(取代原先的 `partial` 二态):
    | 状态 | 判据 | 页面文案 |
    |---|---|---|
    | `active` | 该文件是当前活跃抓包文件(`makeName` 反推比对) | "该文件仍在写入,内容将在窗口停止后完整" |
    | `unreadable` | 解压产出为空但文件非空,或解压流报错(Node `Z_BUF_ERROR` / Bun 静默 end) | "该文件压缩帧未收尾,暂不可读" |
    | `ok` | 正常解压出内容 | — |
    - **不能用"扫描前后 stat 大小变化"判写入中**:未收尾文件盘上恒为 0 字节(见上表),该信号永不触发。
    - Node 与 Bun 的差异(报错 vs 静默)由两条通用规则兜住:`produced === 0` 与 `streamError` 存在 → 两者都映射到 `unreadable`。
      **已知局限**:zlib 未暴露帧完整性信号,若某运行时对半截帧静默 end 且产出字节数 > 0,会被判成 `ok`。
- 每行抽取**轻量元数据**:`line, t, id, method, path, endpoint, backend, modelRequested, modelFinal, status, protocolConverted, stream, durationMs, requestBodyBytes, responseBodyBytes, upstreamRequestBodyBytes, clientResponseBodyBytes, requestBodyTruncated, responseBodyTruncated, requestContentType, responseContentType, clientResponseContentType`。
  - 索引同时维护 `id → line` 映射(供 §7.1 的 (file, id) 定位);`id` 在文件内唯一。
  - `requestContentType` / `responseContentType`:从 `requestHeaders` / `responseHeaders` 扁平数组里找 `content-type`(大小写不敏感)——前端据此判断是否 SSE。切点后移到 body 字段组起点后,这两个字段**在快路径内可取到**(header 数组被 parse,body 不被 parse)。
- **索引缓存**:键 = `路径|size|mtimeMs|cap`(文件变了自动失效;`cap` = 条目上限,避免小上限的预览请求污染后续全量请求),进程内 LRU,最多 8 个条目槽;单文件索引条目上限 50 万条(超出只索引前 50 万并标 `truncated`)。
  - 缓存里**只存文件派生量**(entries / total / indexed / badLines / truncated / scanMs / produced);**`state` 不入缓存**,每次调用按当次的 `isActiveFile` 现算(否则文件滚动收尾后仍会一直显示"正在写入")。
  - `total` = 扫描到的物理行数(含坏行);`indexed` = 实际入库的记录数(坏行不计、被上限截断后也不计)。**UI 显示"共 N 条"时用 `indexed`**。
  - 内存量级:每条约 100–150B → 10 万条约 10–15MB,8 个文件上限约 100MB 量级。索引条目用**紧凑数组**(平行数组或定长字段对象)而非每条一个大对象。
- **环形缓冲**:每个已扫描文件保留**最近访问**的 **64 条原始行文本**(总字节上限 16MB,超出按 FIFO 丢),用于详情秒回。口径是"最近访问"而非"最近扫到":重扫取回一条旧行也算一次访问,会把它顶到队尾。缓冲内容是**解压后的明文**,但只在进程内存里,不落盘(符合反目标)。

**定位与取行**
- `getRecord(file, line)`:命中环形缓冲 → 直接返回该行 JSON;未命中 → **重扫**到该行(从头解压,跳过前 line-1 行)后返回,并把结果写回环形缓冲。重扫同样走**异步分片**,不阻塞事件循环。
- `findLineById(file, id)`:查该文件的索引(必要时先建索引)→ 返回 line;供 §7.1 的 (file, id) 定位。
- 扫描器在重扫时是**一次性**的(不建索引),只取目标行——前面的行只做字节跳过,不 JSON.parse。

**搜索**
- `search(file, q, side)`:全量扫描,`side` ∈ `both|request|upstreamRequest|response|clientResponse`,body 子串匹配(大小写不敏感)。同样异步分片。
  > 口径订正(2026-12-11):本文原写三侧,§7.16 的"四侧口径全文档统一"补上了客户端侧,此处一并订正。
- 返回命中行号 + 每处命中的上下文片段(命中位置前后各 120 字符;**同一行同一侧**取前 3 处,不同侧各自计数 —— 否则请求侧恰好出现 3 次会把响应侧的命中整条抹掉)。
- 命中总数上限 200:**达上限即停止扫描**(早停,避免为用不上的精确总数解压完整个文件);
  `total` = 本次返回的命中条目数,`truncated` = **是否因达上限而提前结束**(恰好 200 条且自然读完时为 false)。
- **粗筛必须编码无关且线性**:关键词与正文在 JSON 编码下的形态可能不同(字面量 / `\uXXXX` / 短转义 /
  大小写等价码点),粗筛要能同时覆盖这些形态,**不得出现候选集的前缀歧义**(如 `\` 与 `\\` 并列 →
  指数级回溯)。JSON 里解码出单个反斜杠只有 `\` 与 `\u005C` 两种来源,候选集按此取。
- **坏行口径与扫描器同源**(同一文件两处 badLines 不能打架);某行 body 字面量截断/解码失败时,
  应**退回在该行的原始 body 片段上继续搜**,而不是整行跳过(否则会漏掉扫描器认作有效记录的行里的命中)。
- **不缓存搜索结果**(每次独立,避免缓存膨胀)。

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
| POST | `/flush` | sudo | 强制落盘当前抓包文件(§7.18) |

> `side` ∈ `response`(默认,**上游**响应)/ `request`(客户端入站请求)/ `upstreamRequest`(协议转换后的上游请求体,仅 `protocolConverted` 记录有)/ `clientResponse`(**客户端实际收到**的响应,仅转换/改写场景有,见 §7.16)。**四侧口径全文档统一**(§7.3 表、§7.7.3 的四条链接、§7.2 的 `search(side)` 都是这四个值)。
> - `upstreamRequest` 与 `clientResponse` 侧**从不截断**(前者是转换后的完整请求体,后者虽按 `CAPTURE_MAX_BODY` 收但语义上是完整下游流的截断前缀——**截断标记按各侧实际截断情况给**),其"是否截断"分别取 `upstreamRequestBodyTruncated`(恒 false)与 `clientResponseBodyTruncated`。

**`GET /files`** → `{ available, files: [{name, bytes, mtimeMs, day, seq, active}] }`
- **不返回抓包目录的绝对路径**（见下方 `/archive` 同款约束）;`active` 标出当前正在写的文件。
- `available=false` 表示未配置 `CAPTURE_DIR`(页面显示空态引导,与抓包页空态两支同风格)。

**`GET /archive`** → `{ file, total, totalAll, offset, entries, scanMs, state, badLines, truncated, error }`
- `state` ∈ `ok` / `active`（当前正在写）/ `unreadable`（未收尾或损坏）;`error` 仅在 unreadable 时给出原因。
- **不返回抓包目录的绝对路径**（管理台唯一泄漏服务端文件系统路径的接口，且门禁只到登录会话）。
  错误响应里的 `detail` 也**不得带绝对路径**（只留 errno 码），否则等于换个字段名泄漏。
- **`active` 优先于"损坏"判定**:`state` 由文件名反推（不依赖解压），而 Node 的 zstd 对**未收尾**帧会抛
  `Z_BUF_ERROR`（Bun 静默 end）→ 若先看 `scan.error`，Node 下每个"抓包进行中"的文件都会被误报成损坏。
  故判定顺序必须是 **先 `state==='active'`（→ 404 未收尾），再看 `scan.error`（→ 500 损坏）**。
- `file` 必填,必须匹配 `capture-*.zst` 且在目录内(**路径穿越防护:文件名只允许 `^[A-Za-z0-9._-]+$` 且不含 `/`**)。
- 首次调用该文件时**异步扫描建索引**(大文件数秒,期间让出事件循环,不阻塞代理主链路),响应带 `scanMs`,页面显示加载态。同一文件的并发请求共享同一次扫描。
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
- **响应头带元信息**(截断标记必须有传递通道,否则大 body 页拿不到"已截断"状态):
  - `X-Capture-Truncated: 1|0`(该侧是否被 `CAPTURE_MAX_BODY` 截断)
  - `X-Capture-Bytes: <字节数>`
  - `X-Capture-Side: response|request|upstreamRequest|clientResponse`
    (口径订正 2026-12-11:原写三侧,§7.16 四侧口径统一后补上客户端侧)
- body 缺失或为空 → 404 + `{ error: 'body unavailable' }`。
- **404 的四种语义**(页面文案要分开,见 §7.8):
  1. `record not in memory and file not finalized` —— 记录在**未收尾的活动文件**里(压缩帧未落盘,§7.2)→ "该记录所在的抓包文件尚未收尾,暂不可读";
  2. `record not written` —— **内存无、磁盘无**(该记录已被缓冲淘汰、且不在已收尾文件里)→ "该记录未落盘";
  3. `captureFile missing` —— 旧格式记录(无 `captureFile` 字段)→ "该记录为旧格式,无法定位落盘位置";
  4. `body unavailable` —— 该侧正文不可用(**残缺行只回元数据、无正文**,§7.2)→ "该侧正文不可用"。
- 错误响应同时带 `error`(英文 token,前端契约)与 `message`(中文文案)。
- 二进制 body(非法 UTF-8)按现状口径:落盘时已是字符串,直接原样输出。

### 7.4 前端:通用虚拟滚动文本视图

现状 `mountJsonViewer`(admin.html:3633)是**行数组**版虚拟滚动(行池 + rAF 节流 + 行号 memo)。本设计把它泛化为 `mountVirtualText(container, opts)`:

```
opts = {
  lineCount,                  // 总行数(可为估算值;见"增长式"说明)
  getLine(index) -> string,   // 取第 index 行的文本(惰性;可返回 null 表示尚未扫到)
  height,                     // 滚动容器高度(px)
  lineHeight,                 // 行高(默认 JV_LINE_H = 20)
  highlight,                  // 可选:行文本 → token 片段数组(着色)
  onReady(render)             // 挂载完成回调(供外部触发重绘)
}
```
- 保留现有实现的所有性能手法:行池上限(`JV_POOL_MAX`)、可视窗 ±`JV_OVERSCAN`、行内容按行号 memo(rAF 节流)、`destroy()` 摘监听并防在途帧空跑。
- **新增:惰性取行**。现状的 `lines` 是预切好的数组;新实现允许 `getLine` 惰性取(大 body 场景按行起点偏移数组切,不预先复制全量行字符串)。
- **新增:高亮回调**。`highlight` 为空 → 整行 textNode;非空 → 按 token 片段建 span(复用现有 `jv-key/jv-str/jv-num/jv-lit/jv-pun` 类名与 CSS,已在 admin.html:365-369)。
  - 增量扫描路径(§7.13)直接给出 token 片段,不必再走 `tokenizeJsonLine` 的二次扫描。
- **新增:增长式 spacer**。大 JSON 的增量扫描(§7.13.4)下,总行数事先未知且随扫描推进增长:
  - `lineCount` 允许传入**估算值**;spacer 高度按估算撑起,实际扫到的行数超过估算时上调,少于时下调;
  - `getLine` 返回 `null` 表示"该行尚未扫到" → 渲染占位骨架,并触发后台继续扫描;扫到后重绘该窗。
  - 滚动条长度随扫描推进变化(只影响手感,不影响内容正确性)。
- **行高恒定**的前提保持:所有行一律 `height/line-height: 20px`;超长行横向溢出由 `.jv-line` 的 `overflow-x` 承担(现状行为,不改)。
- 现有 `mountJsonViewer` 保留为该通用实现的一个薄封装(`getLine = i => lines[i]`,`highlight = tokenizeJsonLine`),行为不变。

### 7.5 前端:body 呈现(tab 组 + 分级渲染)

现状内联 body 是 `buildBodyPre`(admin.html:3718)→ 纯文本 `<pre>`。改为**两级结构**:
- **外层:tab 组**——每个 body 段下面一排 tab,决定"用哪种视图看这份内容"。
- **内层:分级渲染**——决定"这份内容怎么画出来才不卡"(内联直渲 / 虚拟滚动 / 跳新页面)。

**外层:tab 组**

| tab | 语义 | 请求侧 | 响应侧(SSE) | 响应侧(非 SSE) |
|---|---|---|---|---|
| `结构化` | **族专用时间线**(§7.12);未识别出族时该 tab **仍出现**,给出族选择器(可手动选族;见 §7.12.4) | 请求体解析出的消息时间线 | 事件组装出的族专用时间线 | 族专用对象视图 |
| `JSON` | JSON 形态,语法高亮 + 虚拟滚动 | 原始请求体 pretty | **组装结果**(高亮),标注"由 N 个事件组装" | 原始响应体 pretty |
| `原文` | 原始字节,逐行(不 pretty) | 原始请求体文本 | **原始事件流**(行级着色) | 原始响应体文本 |

- 三档固定顺序 `结构化 | JSON | 原文`;`结构化` 在 body 是 JSON 文本时出现(识别不出族时给"手动选择族"选择器,见 §7.12.4),其余两档永远有。
- 切 tab 不重新取数(内容已在内存),只切换渲染。
- `原文` 档是"所见即所抓"的锚点:截断的 body 在这里能看到截断边界。

**内层:分级渲染**(依据渲染成本,行数与字节数,不是 `CAPTURE_MAX_BODY`)

| 档 | 条件 | 方式 |
|---|---|---|
| ① 内联直渲 | 字节 ≤ `CAP_PREVIEW`(定 64KB)**且** 行数 ≤ `CAP_INLINE_LINES`(定 2000)**且** 着色片段数 ≤ `CAP_HIGHLIGHT_FRAGS`(定 20000) | pretty(若合法 JSON)+ **高亮** `<pre>` |
| ② 预览 + 就地虚拟滚动 | 超出 ① 且字节 ≤ `CAP_FULL_HARD`(定 2MB) | 64KB 预览 + "查看全文"按钮 → 点击后**虚拟滚动查看器**(泛化版)+ 高亮 |
| — 预览着色门槛 | 预览切片行数 ≤ `CAP_PREVIEW_COLOR_LINES`(定 20)**且** 着色片段数 ≤ `CAP_PREVIEW_COLOR_FRAGS`(定 4000) | 预览逐 token 着色;**任一门槛超限则纯文本单节点** |
| ③ 新页面(**额外按钮,与 ①/② 并存**) | body **被截断**(说明它本来就超了 `CAPTURE_MAX_BODY`,是需求说的"超大被截断的包")**或** 字节 > `CAP_NEW_PAGE`(定 2MB) | "在新页面查看"按钮 → `/_admin/capture/body` |
| ④ 下载(**始终并存**) | — | 拿原件;当 ③ 不可用时(旧格式记录无 `captureFile`)它是唯一出口 |
| — JSON parse 主线程保护 | 字节 > `CAP_JSON_PRETTY_MAX`(定 10MB) | ② 档的 JSON 分支不再 `JSON.parse`+pretty(主线程会被一行超长文本占死),直接给 ④ 下载 |

- ② 与 ③ 不互斥:一个被截断的 1MB body **既有**就地虚拟滚动**也有**新页面两个出口。
- 字节 > `CAP_FULL_HARD`(2MB)时不给 ②,只留 ③ + ④(口径订正见下方「阈值口径订正」)。
- **① 的行数护栏是硬门槛**:渲染后行数 > `CAP_INLINE_LINES`(2000)→ 一律走 ② 档(**即使字节 ≤64KB**)。
  实测(2026-12-07):紧凑 JSON body **16KB 起就超过 2000 行**,逐行建 span 到万级节点、展开秒级——
  正是需求要消除的卡顿。字节门槛单独不够。
- **预览着色也要有门槛**:`CAP_PREVIEW_COLOR_LINES` = 20(切片行数)**且** `CAP_PREVIEW_COLOR_FRAGS` = 4000
  (着色片段数),**任一超限即纯文本单节点**。两个门槛缺一不可:行数门槛挡不住"minified JSON 的 64KB
  切片是 **1 行**"这条路径(实测该路径逐 token 着色产 3 万+ 个 span),片段门槛才是真正兜底的那个。
  ② 档的片段预算(4000)比 ① 档的 `CAP_HIGHLIGHT_FRAGS`(20000)**更严**——预览只是一瞥,不值得为它建节点。
  raw 切片的价值是"看原始字节长什么样",着色收益远小于代价。
  **否则"① 超限退回 ② 档"这个退路本身并不解卡**(三条门槛叠加后才有界)。
- **`结构化` tab 另设块数护栏**:消息块 ≤ 500、段 ≤ 5000;超出只渲染前 N 条并提示"内容过多,已截断显示" + 给"在新页面查看"按钮(否则一个 5000 条消息的请求会建出上万个 DOM 节点)。
- **`结构化` tab 的产物是 DOM 树,不是文本**,故不受"字节/行数"口径约束,但受块数护栏约束。

**必须修掉的既有卡顿路径**:现状点击"查看全文"时,非 JSON 且 ≤2MB 的分支会走 `buildBodyPre(full, true)` —— 把**整份 1MB 纯文本塞进一个 `<pre>`**(admin.html:3792)。默认 `CAPTURE_MAX_BODY=1MB` 时,一个 3MB JSON 被截到 1MB → 截断后不是合法 JSON → 正好落进这条路径 → 一次建 1MB 文本节点,页面明显卡顿。**本设计把该分支改为一律走虚拟滚动查看器**(②),任何体量都不再整份进 `<pre>`。

- 新增 `buildHighlightedPre(text)`:按 `\n` 切行,逐行 `tokenizeJsonLine` 建 span,包进 `<pre class="cap-pre">`。
  - `tokenizeJsonLine` 已在 admin.html:3550 附近实现,对**非 JSON 行**会退化成纯文本片段(逐字符扫,遇到引号/数字/字面量/标点才切段)——即"尽力而为"的宽松着色,不会抛错。
- **行数护栏**:`CAP_INLINE_LINES`(2000)——2MB pretty JSON ≈ 2 万行,逐行建 span ≈ 20 万 DOM 节点 → 必卡。行数比字节数更能预测 DOM 量。
- 现有 `bodyDisplayText`(admin.html:3705)的 pretty 逻辑(`JSON.parse` + `JSON.stringify(…, null, 2)` + 二次上限复检)不变;`allowPretty=false` 用于预览切片。
- **阈值口径**:三级阈值(`CAP_PREVIEW` / `CAP_FULL_HARD` / `CAP_NEW_PAGE`)都是**渲染阈值**,与 `CAPTURE_MAX_BODY`(采集阈值)正交;后者只决定"内容是否被截断"和"截断标记",不决定呈现档位。默认配置(1MB)下:超过 1MB 的 body 必然被截断 → 同时拿到 ②(就地虚拟滚动)与 ③(新页面)两个出口。

### 7.5.1 "在新页面查看"的触发与文案(需求原话对齐)

需求是"对于**超大被截断的包**,可以点按钮在新页面中查看"。落到实现:
- **触发条件**:`requestBodyTruncated` / `responseBodyTruncated` 为真(内容被 `CAPTURE_MAX_BODY` 截断 → 本来就是超大包)**或** body 字节 > `CAP_NEW_PAGE`(2MB)。
- **文案区分**(避免误导):
  - 被截断 → `在新页面查看已截断内容(前 N 字节)`;
  - 未截断但超大 → `在新页面查看完整内容`;
  - 两者都成立时以"已截断"为准。
- 按钮**与下载并存**(不替换):下载拿原件,新页面就地细看。
- 链接参数:`/_admin/capture/body?id=<id>&file=<captureFile>&side=<side>`;缺 `captureFile`(旧格式记录)时只带 `id`。

#### 7.5.1 阈值口径订正(2026-12-11)

本文原写 ② 档上限为 `CAP_SCROLL_MAX`(8MB)、① 档字节门槛名为 `CAP_INLINE_BYTES`。实现落地时改成了
`CAP_FULL_HARD`(2MB) 与 `CAP_PREVIEW`(64KB,值与原文一致),另加一道 `CAP_JSON_PRETTY_MAX`(10MB)
的 JSON parse 保护。订正理由:

- **② 档的 8MB → 2MB**:② 档的「查看全文」对非 JSON 正文走原文虚拟滚动(只渲染可视窗),多行大文本
  本来是安全的;但 **minified 单行**文本在虚拟滚动里仍是「一行」= 整行进 DOM(一个几 MB 的文本节点),
  主线程会被占死。2MB 是「整份正文不进主线程」的最后一道闸,超出只给 ④ 下载(下载走流式,不进 DOM)。
  默认 `CAPTURE_MAX_BODY=1MB` 时该闸门不显现;调到 2MB 以上才会遇到。
- **JSON parse 保护(10MB)**:② 档的 JSON 分支要 `JSON.parse` 出 pretty 行,10MB 以上的主线程 parse
  与后续建节点都可能卡死 → 直接给 ④ 下载。
- 三个阈值在实现里的落点:`public/admin.html` 的 `CAP_PREVIEW` / `CAP_FULL_HARD` /
  `CAP_JSON_PRETTY_MAX` / `CAP_NEW_PAGE`。

### 7.6 前端:SSE 组装与三档视图

**识别 SSE**
- 判据(任一成立即视为 SSE):响应 `content-type` 含 `text/event-stream`;或 body 前若干字符匹配 `^\s*(event:|data:)`。
- 判据用记录里的 `responseContentType`(归档元数据投影)或详情记录里的 `responseHeaders`。

**视图切换**
- SSE 响应的 tab 编排沿用 §7.5 的统一三档:`结构化`(族专用时间线,认不出族时降级为事件列表)/ `JSON`(**组装结果**,标注"由 N 个事件组装")/ `原文`(原始事件流)。
- **两条流各自组装**(§7.16):上游事件流(`responseBody`)与客户端事件流(`clientResponseBody`)是两个独立对象 → 结构化视图可**同页对照**"上游说的"与"客户端收到的"(族可不同:V5 vs V4)。
  > 口径订正(2026-12-11):本文原写"**并排**对比"。实现把四侧 body 段**纵向排列**(上游响应体段与客户端响应体段上下相邻),未做双栏布局——双栏在窄屏(移动端)必须退化成单列,收益有限而成本不小。"能对照"的能力已具备,只是形态是上下而非左右。
- 默认停在**`结构化`**——用户多数时候想看的是"这条流最终说了什么";要核对字节时切 `原文`。
- 组装失败或认不出协议时,`结构化` tab 显示明确原因(事件列表 / 原因),`JSON` tab 同步禁用。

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
- **"已知但无效"事件集(2026-07 实施时补正)**:下列是协议里的真实事件、我们刻意忽略 → **不计告警**
  (否则真实流上"未纳入组装"角标常亮):
  - Anthropic:`ping`(长流心跳必有)、`redacted_thinking` 块类型(扩展思考流的真实块类型)。
  - OpenAI Responses:`response.content_part.added`、`response.content_part.done`、`response.output_text.done`。

**渲染**
- 组装结果是一份 JSON → 走 §7.5 的高亮路径(≤2000 行内联高亮;超出 → 虚拟滚动查看器)。
- 组装视图额外给一行元信息:族识别结果、事件条数、被忽略/警告条数。
- **截断流的可信度必须标注**:SSE 响应体同样受 `CAPTURE_MAX_BODY` 截断(impersonator.js:1125-1128),归档文件本身还可能是半截的。此时组装结果"看起来完整"但缺尾(`usage` / `stop_reason` / 末尾 delta),而反目标要求"组装结果与官方 SDK 不一致"算失败。
  - 组装函数的入参带 `truncated` 标志(来自 `responseBodyTruncated` 与归档的 `partial` / `writing`);为真时,组装结果顶部显示警示条:**"基于截断的流组装,尾部可能缺失(usage / stop_reason 可能不全)"**。
  - `assembleSse` 的返回结构固定为 `{ ok, family, result, reason, truncated, warnings }`,`reason` 取值:`unknown-family` / `parse-error` / `empty`;截断不是错误,只是标注。

### 7.7 前端:抓包页改动

1. **body 高亮 + 四级渲染阶梯**(§7.5):①内联直渲高亮 → ②预览 + 就地虚拟滚动 → ③新页面 → ④仅下载。
2. **SSE 三档视图**(§7.6):响应体段(`buildBodySection` 的 responseBody 分支)在识别为 SSE 时,渲染 `结构化 / JSON / 原文` 三档 tab;转换场景另有客户端侧流的一份。
3. **"在新页面查看"按钮**(触发与文案见 §7.5.1):body 被截断或字节 > `CAP_NEW_PAGE` 时出现;**四侧 body**(request / upstreamRequest / response / clientResponse)各有各的链接,`side` 参数区分。
   - 新窗口打开(`target="_blank"`),沿用现有观测页新开的做法。
4. 列表页新增列:抓包流元数据带 `captureFile` 时,卡片行给一个"归档深链"入口(跳 `/_admin/archive?file=…`)——便利项,非必需。

### 7.8 前端:大 body 独立页 `/_admin/capture/body`

- 页面构成:
  - 顶部:来源标识(文件名 + 记录 id,归档页来源时再加行号)、体量(字节/字符)、截断标记、`← 返回` 链接(回抓包页或归档页,用 `document.referrer` 或显式参数 `from`)。
  - 主体:虚拟滚动文本视图 + 高亮。
  - **SSE 特例**:body 识别为 SSE 时,复用 §7.6 的三档 tab(结构化 / JSON / 原文)。
  - **tab 组**:与 §7.5 一致——`结构化`(族专用时间线)/ `JSON` / `原文`。
- 取数:`GET /_admin/api/capture/body?id=…[&file=…][&side=…]` → `resp.text()` 一次取全量。
  - 前端**不预先切全量行数组**:取全文后只建**行起点偏移数组**(`Uint32Array`,每行 4B,10 万行 400KB),按可视窗惰性切行 → 内存 ≈ 文本本体 + 偏移数组,避免"文本 + 行数组"双份。
  - body 超 64MB 时先弹确认("体积较大,可能占用较多内存"),用户确认再取。
- **大 JSON 走增量路径**(§7.13):本页的 `JSON` tab 不做全量 `JSON.parse` + `JSON.stringify`,改用**增量 JSON 词法扫描器**——后台异步分片扫描建 `{byteOffset, depth}` 索引,只对可见窗的行现扫现着色。
  - 首屏只扫到第一屏所需的位置即可出内容;滚动到未扫区域触发继续扫描。
  - 页面顶部显示"扫描中(已扫 N%)"进度。扫描在后台分片推进(批上限每轮翻倍,
    批间让出主线程)——一次同步扫完的话进度来不及显示,且大 body 扫描期间主线程被占死。
    扫完后进度提示**收尾为"扫描完成(已扫 100%)"**而不是直接消失:"扫完了"本身是结果信息,
    直接抹掉等于什么都没说。
  - 纯文本与 SSE 原始流不需要这套(逐行着色天然局部)。
- 无 `id` → 显示"缺少定位参数"空态。
- 服务端 404 的**三种语义**要分开显示(对应 §7.3 的三种 404):
  - **文件未收尾**(记录在活动文件里,压缩帧未落盘)→ "该记录所在的抓包文件尚未收尾,窗口停止后即可查看";
  - **未落盘**(写队列满时丢弃,impersonator.js:1046 仍入内存缓冲)→ "该记录未落盘(抓包写队列满时丢弃),只能看内存中的内容";
  - **旧格式缺 `captureFile`** → "该记录为旧格式,无法定位落盘位置,请到归档页手动查找"。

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
- 点击行 → 右下详情面板(与抓包页详情同构:headers 三段 + body 段 + body 的三档 tab 组),详情走 `/archive/record`。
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

### 7.9.1 新模式的登录态与 sudo 门禁自举

归档页与大 body 页的核心价值(记录详情 / 搜索 / body)全在 sudo 门禁之后,新模式必须自己把门禁状态灌起来,否则用户只会看到一个"403"的死胡同:

- **sudo 状态来源**:只有 `/_admin/api/config` 的响应带 `sudoActive` / `sudoExpiresAtMs`(admin.html:1196-1214 的 `applyAdminState`)。因此两个新模式都要起 `startConfigPoller`(5s),首拉拿门禁态。
  - **(builder 检查纠正了原设计的错误假设)**:`applyAdminState`(admin.html:1196)**只改 `state.*`,不碰 DOM**;`startConfigPoller` 只调 `applyAdminState + renderBadge()`,而 `renderBadge` 只写 `#sudo-badge`——该节点在所有模式的 DOM 里都在(log 模式只是 CSS 隐藏)。**所以新模式不需要为"空节点"加防护**。
  - 但**新模式不要调 `renderAdminState()`**(它会碰 capture/peak/config 的 DOM 节点——它们虽然都在 DOM 里、只是被 CSS 隐藏,但语义上不该在归档页触发)。
- **未提权时的形态**(与抓包页一致):归档页**照常显示文件列表与记录元数据**(这两级只要登录会话),只是"查看详情 / 搜索 / 导出"按钮禁用并带 `title` 说明(抓包页的展开钮即此模式,admin.html:3931-3932);点禁用外的入口若服务端返 403 → 调 `openSudoModal()` 提权(GET 型 403 不会被 `fetchJSON` 自动弹窗接住,须手写,同 admin.html:3863-3870 的现状做法)。
- **顶栏提权按钮**:现状 `body:not([data-mode="config"])` 只隐藏了观测页链接(#link-log / #link-capture),提权按钮 #btn-sudo 的显隐由 `renderSudo` 驱动 → 新模式同样能显示提权入口,提权成功后重试原动作。
- **401 统一落点**:新模式的轮询/详情请求遇 401 → 走既有的 `captureEnterLogin()` 同款落点(停双表 + 出共享登录卡),登录成功后 `bootCurrentMode()` 原地恢复。
- **页面测试钩子**:admin.html 全部代码在一个 IIFE 里且**没有任何 window 导出**(admin.html:4482),Playwright 无法直调页面内纯函数。为此显式开一个测试钩子,暴露**全部**可测纯函数:
  `window.__captureViewer = { assembleSse, parseSseEvents, detectFamily, parseRequestFamily, parseResponseFamily, scanJsonLines, buildHighlightedPre, mountVirtualText }`
  (仅暴露纯函数与只读句柄,不暴露内部状态;生产环境无害。)

### 7.10 部署与文档

- **不新增页面文件**:`public/admin.html` 仍是唯一页面文件。
- **但新增 `src/viewer/` 目录**(§7.17 的浏览器共享模块)→ **必须随 `src/` 一并部署**(同目录同权限)。README 的部署说明要补一句;"public/admin.html 是唯一必须部署的文件"这句话要改成"public/admin.html + src/viewer/"。
- `deploy/impersonator.service` 无需改动(模块由主程序从自身 `src/` 目录读,同 admin.html 的既有读法)。
- README 需更新:
  - 「请求流」条目补充 body 高亮 / 族专用结构化视图 / SSE 三档视图 / 新页面查看。
  - 新增「归档浏览」条目(`/_admin/archive`):文件浏览、筛选、搜索、导出的能力与 sudo 门禁。
  - 「抓包」章节补充:落盘文件可经归档页查看;记录新增 `captureFile` 字段(定位用)。
  - README.en.md 同步。
- `impersonator.env.example` 无新增键(归档页复用 `CAPTURE_DIR`),但可在抓包配置段补一行说明"归档页读取同目录的 capture-*.zst"。

### 7.11 顺带修掉的既有缺陷(builder 检查发现,都在本改动的路径上)

- **`fileDateOf` 正则过窄**:`/^capture-(\d{8})-\d{3}\./`(capture.js:73)只认三位序号,而 `openFile` 的 seq 不封顶(capture.js:237-239 一直 `seq += 1`)→ 序号到 1000 会产出 `capture-20261206-1000.zst`,该文件**既不被归档枚举识别、也不被过期清理删除**(capture.js:332 同样用 `fileDateOf`)→ 静默漏文件 + 磁盘泄漏。
  - 修法:正则放宽为 `\d{3,}`(兼容既有三位文件),归档枚举与清理同时受益。**单测补一条**:序号 1000 的文件名可被解析。
- **只读路径不得建目录**:`resolveCaptureDir`(capture.js:25-35)会 `mkdirSync(0700)`。归档页是只读消费者,不该在读路径上创建目录,也不该让"目录不存在"与"未配置 CAPTURE_DIR"混淆。
  - 修法:抽出**纯路径解析**函数(只算路径、不做 IO),`resolveCaptureDir` 改为"纯解析 + mkdir";归档模块用纯解析版,目录不存在时返回空列表 + `available` 标志。
- **归档扫描不得阻塞事件循环**:见 §7.2(异步分片)。

### 7.12 族专用查看器(八种样式)

需求:能识别出的返回值/请求值要有**针对性设计**的样式,"大体相同略有差异",且**有别于普通 JSON 和普通文本**。

#### 7.12.1 八种查看器

| # | 查看器 | 载体 | 识别对象 |
|---|---|---|---|
| V1 | Anthropic Messages 请求体 | `requestBody` | `{model, messages[], system, tools[]}` |
| V2 | OpenAI Chat 请求体 | `requestBody` / `upstreamRequestBody` | `{model, messages[], tools[], stream_options}` |
| V3 | OpenAI Responses 请求体 | `requestBody` / `upstreamRequestBody` | `{model, input[], instructions, tools[]}` |
| V4 | Anthropic 响应对象 | `responseBody`(非流式)/ SSE 组装结果 | message 对象 `{type:'message', content[]}` |
| V5 | OpenAI Chat 响应对象 | `responseBody`(非流式)/ SSE 组装结果 | `{object:'chat.completion', choices[]}` |
| V6 | OpenAI Responses 响应对象 | `responseBody`(非流式)/ SSE 组装结果 | `{object:'response', output[]}` |
| V7 | 通用 JSON | 任何未识别为上述的 JSON body | 高亮 + 虚拟滚动(§7.5 ①/②) |
| V8 | 纯文本 | 任何非 JSON body | 逐行,不着色 |

**关键复用点**:V4/V5/V6 吃的是**该族的规范对象**,来源既可以是"非流式响应体",也可以是"SSE 组装结果"——两者本就是同一种对象。于是**流式与非流式共用同一个族渲染器**,不必做两套。SSE 侧因此不需要独立的"事件时间线",事件 → 规范对象的组装已在 §7.6 定义。

**响应侧口径:抓的是"上游形态",不是"客户端收到的形态"**

抓包记录的是**上游原始字节**(转换前):流式走 `wireResTee` tee 的是 `proxyRes`,非流式走 `captureBufferedBody(rawBuf)`(impersonator.js:1220 注释明写"抓原始上游响应体,非转换产物")。因此:

- 在 `anthropic-compat → openai` 部署(impersonator.env.example 的默认形态)下:`responseBody` 是 **OpenAI** → 非流式与 SSE 组装都判为 **V5**。
- **§7.16(决定 1)落地后**:转换/改写场景另有 `clientResponseBody`(客户端实际收到的字节)→ 判为 **V4**(Anthropic)→ **V4 在转换部署下可达**,不再是死代码。
- **响应侧因此有两条独立的族线索**:`responseBody`(上游形态)与 `clientResponseBody`(客户端形态),两者族可不同 → 结构化视图可**同页对照**(纵向排列,见上文「并排对比」的口径订正),这正是转换链路上最值得看的地方。
- §7.6 的验收口径:"与官方 SDK 对齐" → 客户端侧用 `clientResponseBody` 对齐;上游侧用 `responseBody` 对齐"上游 SDK"。

**顺带的好处**:协议转换场景下,`requestBody` 是 Anthropic 形态(V1)、`upstreamRequestBody` 是 OpenAI chat 形态(V2)——两个专用视图同页上下对照,能直接看出**转换改了什么**(模型名、system 怎么搬、tools 怎么转)。

#### 7.12.2 统一中间表示(IR)与"解析各异、渲染唯一"

**不要写六套渲染逻辑**。各族解析器把各自的 JSON 映射到同一个 IR,渲染器只认 IR:

```
TimelineIR = {
  family: 'anthropic' | 'openai-chat' | 'openai-responses',
  title: 'Anthropic Messages' | ...,
  summary: [ { label, value, kind } ],     // 摘要卡条目(kind: model|id|stop|usage|usageTotal|param)
  blocks: [ {                              // 消息时间线
      role: 'system' | 'user' | 'assistant' | 'tool',
      segments: [ { kind: 'text'|'thinking'|'reasoning'|'tool_use'|'tool_result'|'image',
                    text?, name?, input?, toolUseId?, content?, url? } ],
      meta: { id?, model?, finishReason? }
  } ],
  tools: [ { name, description, schema } ], // 工具清单(仅请求侧)
  notices: [ '解析告警' ]
}
```

- **六个解析器**:各自的 JSON → IR(这是差异所在)。
- **一个渲染器**:IR → DOM(这是共性所在)。
- "大体相同略有差异"由此成立:骨架、间距、卡片样式共用;差异体现在**字段口径、段落类型、结束标记、usage 别名、主题色**。

#### 7.12.2a IR 改为**增量构建**(不构造完整对象树)

**族解析器不做全量 `JSON.parse`**(需求方纠正:流式解析即可)。它订阅 §7.13.3 的**增量 JSON 扫描器**吐出的 SAX 事件流,边扫边往 IR 里塞块:

```
IRBuilder = {
  pushSummary(entry),        // 摘要卡条目
  pushBlock(block),          // 开始一条消息块(role + meta)
  pushSegment(blockIdx, seg),// 往某块追加一段
  pushTool(tool),            // 工具清单
  notice(msg),               // 告警
  finish(truncated)          // 扫描结束(truncated=true 表示撞上截断)
}
```

- **IR 是增量产物**:解析器产出多少,渲染器就渲染多少;不必等全文扫完。
- **截断的 body 照样能出结构化视图**:扫描器停在截断处,已产出的消息块照常显示,末尾加一条"内容被截断"标记。
  - 这推翻了原方案里"截断 body 无法结构化"的限制——而截断体正是需求里"超大被截断的包"的主力场景。
- **内存从 O(全文对象树) 降到 O(已产出的段)**。
- 嵌套对象(如 `tool_use.input`)用**子收集器**处理:靠事件的 `start`/`end` 偏移从原文切出那一小段,单独 `JSON.parse` —— 只对这一小段做全量 parse。

#### 7.12.3 族描述表(声明式)

每族一份描述,驱动字段命名与口径:

```
{
  id: 'anthropic',
  label: 'Anthropic Messages',
  accent: 'var(--accent)',
  fields: { model:'model', system:'system', messages:'messages', tools:'tools' },
  usage:  { input:'input_tokens', output:'output_tokens' },
  stop:   'stop_reason',
  endEvent: 'message_stop',
  request:  { system:'system', messages:'messages', tools:'tools', params:['temperature','max_tokens','top_p','stream'] },
  response: { id:'id', model:'model', content:'content', stop:'stop_reason', usage:['input_tokens','output_tokens'] }
}
```
- 解析器按描述表取字段,渲染器按描述表显示标签与口径。
- 加第四个族 = 加一份描述 + 一个解析器,渲染器不动。

#### 7.12.4 族识别判据

**权威信号优先:端点协议**(配置接口已暴露,`buildSanitizedConfig` admin.js:183-206:`endpoints[].protocol` 与 `backends[id].protocol`;页面本来就在拉这个接口)

- 端点 `protocol === 'anthropic-compat'` → **入站请求必是 Anthropic 形态** → V1,**无需猜**。
- 端点 `protocol === 'passthrough'` → 入站形态由客户端决定,**不可由端点断定** → 落到结构判据。
- **上游请求体**(`upstreamRequestBody`)的形态由**后端协议**决定(`backends[id].protocol`):`'anthropic'` → V1;`'openai'`(默认)→ V2。转换场景下后端是 openai → 上游请求体必是 Chat 形态,**确定**。

**结构判据(仅用"区分性字段",不用"可能同时出现"的字段)**

| 族 | 区分性字段(命中任一即判定) |
|---|---|
| Responses | 顶层 `input`(数组或字符串)或 `instructions` |
| Anthropic | `tools[].input_schema`;顶层 `system`;顶层 `thinking`;`stop_sequences`;content 块 `type ∈ {thinking, tool_use, tool_result, image}` |
| Chat | `tools[].function` 或 `tools[].type==='function'`;`messages[].role==='system'`;`response_format`;`stream_options`;`parallel_tool_calls`;`max_completion_tokens`;`n`;`seed` |

- **`text` 块不是区分性字段**:Anthropic 与 OpenAI Chat 都用 `{type:'text', text}` → 不能拿它单独判族(builder 检查发现原判据漏了 `text`,导致最典型的 Anthropic 请求反而识别不出)。
- **`metadata` 同样不是区分性字段**(2026-12-07 实施时补正):`metadata` 是**三族共有**的顶层参数
  (OpenAI Chat Completions 官方有 "Set of 16 key-value pairs"、Responses 也有、Anthropic 有
  `metadata.user_id`)→ 已从 Anthropic 判据里去掉。实测:合法 Chat 请求体
  `{"model":"gpt-4o","messages":[...],"metadata":{...}}` 曾被判成 Anthropic → usage 别名
  (input_tokens/output_tokens vs prompt_tokens/completion_tokens)与段落类型全错,正是本设计要消灭的误判。
- **"content 为字符串"同样不是区分性字段**(2026-12-07 实施时补正):Anthropic 的 `messages[].content` **也允许字符串**,故纯字符串 content 的 body 在两族下都合法 → 拿它当 Chat 判据会让典型 Anthropic 请求被误判成 Chat。**该判据已从表里去掉**;代价:不带 system 角色消息 / tools / response_format 的纯 Chat 形态 body 判不出(→ null → 用户手动选族)。
- **`max_tokens` 不是区分性字段**:Anthropic 强制要求它,但 OpenAI Chat 请求也常带 → 不作为判据。
- **歧义处理(既不猜、又不把用户堵死)**:结构判据不唯一命中时 → **「结构化」tab 仍然出现**,但内容区显示"无法自动识别协议族,请手动选择" + 一个**协议族选择器**(`自动 / Anthropic / Chat / Responses`)。选定后用对应族的解析器重新消费事件流(重扫一次,或复用已缓存的事件流)。
  - 例:`{model, max_tokens, messages:[{role:'user',content:[{type:'text',text:'hi'}]}]}`(无 system / tools)——Anthropic 与 Chat 结构上不可区分 → **不自动选**,让用户选;用户选 Anthropic 就按 V1 渲染。
  - 选择器状态按记录 id 记忆(同一记录反复展开不必重选);URL 带 `?family=` 时以 URL 为准(可分享/可回链)。
  - **"结构化" tab 的出现条件**:body 能被扫描器扫出至少一个 JSON 事件(即是 JSON 文本)。非 JSON body 不出现该 tab。

**响应侧(非流式)**:
- `type === 'message'` 且 `content` 是数组 → V4。
- `object === 'chat.completion'` 或有 `choices[].message` → V5。
- `object === 'response'` 或 `type === 'response'` 且 `output` 是数组 → V6。
- 否则 V7。

**响应侧(SSE)**:沿用 §7.6 的事件结构判据(`message_start` → Anthropic;`choices[0].delta` → OpenAI chat;`type` 以 `response.` 开头 → Responses)。

#### 7.12.5 六个解析器的映射细则(SAX 事件处理器,流式)

各族解析器 = **订阅 SAX 事件流的处理器**,规则是"遇到什么事件 → 往 IR 塞什么"。以下用"键路径"描述触发条件:

**V1 Anthropic Messages 请求**
- 顶层 `system`(string 或 block[])→ 一个 `role:'system'` 块,块内多段 text。
- 顶层 `messages[]` → 每个元素开始一条消息块;块内 `role` → 块角色;块内 `content`:
  - string → 单个 text 段;
  - 数组 → 逐块按 `type` 分派:`text` → text 段;`thinking` → thinking 段;`tool_use` → tool_use 段(`name` + `input` 子对象走子收集器);`tool_result` → tool_result 段(`tool_use_id` + content);`image` → image 段(只记类型与来源,不渲染二进制)。
- 顶层 `tools[]` → 工具清单(name / description / `input_schema`)。
- 参数徽标:`temperature` / `max_tokens` / `top_p` / `stream`。

**V2 OpenAI Chat 请求**
- 顶层 `messages[]` → 每条一块;`role` ∈ system/user/assistant/tool。
- `content` string → text 段;数组 → 块 `type ∈ {text, input_text}` → text 段,`{type:'image_url'}` → image 段。
- assistant 的 `tool_calls[]` → tool_use 段(`function.name` + `function.arguments` 字符串 → 子收集器切出来单独 parse)。
- `role:'tool'` 的消息 → tool_result 段(`tool_call_id` + `content`)。
- `tools[]`(`{type:'function', function:{name, description, parameters}}`)→ 工具清单。
- 参数徽标:`temperature` / `max_tokens` / `stream` / `response_format`。

**V3 OpenAI Responses 请求**
- 顶层 `instructions`(string)→ system 块。
- 顶层 `input`(string 或数组)→ 逐项映射:
  - `{type:'message', role, content:[{type:'input_text'|'output_text', text}]}` → 消息块 + text 段;
  - `{type:'function_call', name, arguments}` → tool_use 段;
  - `{type:'function_call_output', call_id, output}` → tool_result 段。
- `tools[]`(`{type:'function', name, description, parameters}`)→ 工具清单。
- 参数徽标:`temperature` / `max_output_tokens` / `store` / `stream`。

**V4 Anthropic 响应对象**(非流式与 SSE 组装共用)
- 摘要卡:`id` / `model` / `stop_reason` / `stop_sequence` / `usage.input_tokens` / `usage.output_tokens`。
- `content[]` → 单一 assistant 块,块内按序:text / thinking / tool_use(`input` 是对象,子收集器处理)。

**V5 OpenAI Chat 响应对象**
- 摘要卡:`id` / `model` / `choices[0].finish_reason` / `usage.prompt_tokens` / `usage.completion_tokens` / `usage.total_tokens`。
- `choices[0].message` → assistant 块:`content` → text 段;`reasoning_content`(部分厂商的思考字段)→ reasoning 段;`tool_calls[]` → tool_use 段。

**V6 OpenAI Responses 响应对象**
- 摘要卡:`id` / `model` / `status` / `incomplete_details` / `usage.input_tokens` / `usage.output_tokens`。
- `output[]` → 逐项:
  - `{type:'message', content:[{type:'output_text', text}]}` → assistant 块 + text 段;
  - `{type:'reasoning', summary:[{type:'summary_text', text}]}` → reasoning 段;
  - `{type:'function_call', name, arguments}` → tool_use 段。

**字段级口径必须钉死**(猜错的表现是"组装成功但内容错",最危险的一类):

- **Anthropic 工具入参增量**:`delta.type === 'input_json_delta'` 的载荷字段是 **`partial_json`**(本仓库 `converter.js:397` 实证)→ 拼接后 `JSON.parse` 成 `tool_use.input`;解析失败则保留原始串。
- **OpenAI Responses**:`response.output_text.delta` 的载荷含 `item_id` / `output_index` / **`content_index`** → 必须按 `output_index` 定位输出项、按 `content_index` 定位该项内的内容块(多内容块时按 `content[0]` 追加会**并错位**);`response.output_item.added` 的载荷是 `{output_index, item}` → **取 `item` 字段**作为输出项。
- **上游末块的 `choices` 是空数组**(只带 `usage`)→ 族识别与组装都必须**容忍空 `choices`**,否则末块会误判族或抛错。

#### 7.12.6 渲染细节

- **摘要卡**:一行徽标组——模型名、id、结束原因、token 数(输入→输出)。字段标签按族显示(`input_tokens` vs `prompt_tokens`)。摘要卡在扫描到对应字段时**逐项补齐**(流式)。
  - **Chat 另有一条合计 token 徽标**(kind `usageTotal`,取 `usage.total_tokens`):`total_tokens` 常常 ≠
    `prompt_tokens + completion_tokens`(缓存命中 / reasoning tokens 计入 total),只显示"输入→输出"会让人
    误读成"这次一共花了这么多"。Anthropic / Responses 的 usage 无合计项 → 不出该徽标。
  - 摘要项的**排列顺序**跟上游 JSON 成员序走(同请求侧口径);渲染端可按 kind 排序以获得稳定次序。
- **消息卡**:左侧 role 徽标(每族配色:system 灰 / user 蓝 / assistant 绿 / tool 紫),右侧内容。
  - text 段:保留换行,等宽字体。
  - thinking / reasoning 段:默认**折叠**,标题写"思考过程(N 字)",展开看全文——避免长思考淹没主线。
  - tool_use 段:一张"工具调用"卡,函数名 + 参数(参数是 JSON 时用高亮 + 折叠)。
  - image 段:除 kind 外带 `name`(media_type 或来源形态)与 `url`(URL 形态的截断前缀;数据 URL 很长 → clipText)。
  - tool_result 段:一张"工具返回"卡,内容长时折叠。
- **工具清单**:折叠区,列出函数名 + 描述摘要,`schema` 折叠高亮。
- **增量渲染**:IR 是边扫边产出的,渲染器**边收边追加**(消息卡逐条插入),不必等扫描结束;扫描未完时末尾显示"解析中…"。
- **空/异常**:
  - 族识别失败 → 「结构化」tab **仍出现**,内容为通用 JSON + 族选择器(手动选族后可重渲染;
    与 §7.5 的 tab 表一致——本文此处的"不出现"是早期草稿的残留,已订正)。
  - 解析器中途出错 → `notices` 记原因,已渲染的部分保留,末尾提示"解析中断:原因"。
  - **截断的 body → 结构化视图仍然可用**(流式的直接收益):已扫出的消息块照常显示,末尾一条"内容被截断(已显示前 N 条)"标记,并给"在原文 tab 查看完整字节"入口。

#### 7.12.7 工作量与测试

- 这块是本次改动**最大的前端增量**:1 个扫描器 + 6 个族解析器(SAX 事件处理器)+ 1 个渲染器 + 族描述表 + 检测层,估计 900–1300 行。
- **族解析器不是"JSON 字符串 → IR"的纯函数**,而是**事件处理器**(`handle(event) -> void`,往 IRBuilder 里塞)→ 仍然可单测:喂一串事件(可由扫描器从夹具文本生成)→ 断言 IR。
- **模块位置**:三处纯逻辑放在 `src/viewer/`(浏览器安全的共享模块,UMD 包装),node 单测与页面**共用同一份实现**(§7.17)→ **不需要"双侧一致性"对拍断言**,`window.__captureViewer` 只需暴露仍在 admin.html 内的 DOM 层函数。
- 测试:每族至少 2 个夹具(典型 + 变体:多轮 / 带工具调用 / 带思考 / usage 缺失);断言 IR 的 blocks/segments/摘要卡字段,而不是 DOM 结构。
- **截断夹具**:截断的 JSON → 断言扫描器置 `truncated`、族解析器产出**部分** IR、渲染器显示"已截断"标记(不再断言"无法结构化")。
- e2e:断言"结构化"tab 出现、消息卡数量与角色正确、切换 tab 后 `JSON`/`原文` 内容与抓包一致。

### 7.13 增量 JSON 处理(渲染局部不必先处理全文)

需求方纠正:**高亮引擎要支持只处理 JSON 的一部分**;若必须完整处理完才能渲染局部,会卡。

#### 7.13.1 问题定位:贵的是"美化",不是"着色"

现状管线(`bodyDisplayText` admin.html:3705 → `tryPrettyLines` → `mountJsonViewer`):

```
JSON.parse(全文) → JSON.stringify(parsed, null, 2)(全文缩进) → split('\n') → 逐行 tokenize(可见窗)
```

- **着色本身已经是局部的**:`tokenizeJsonLine` 逐行扫,`fillJsonLine` 按行号 memo,只对可视窗的行建 DOM → 这部分没问题。
- **真正贵的是前两步**:`JSON.parse` 全文 + `JSON.stringify` 全文缩进。10MB JSON → 对象树(数十 MB 内存)+ 缩进串(可膨胀到 40MB)+ 再切行(又一份)。**为了渲染第一屏,要付全文的解析代价。**
- 数字字面量还会被 `JSON.stringify` 归一化(`1.0`→`1`、`1e3`→`1000`)。

#### 7.13.2 三条路径(按体量分流)

| 路径 | 适用 | 处理方式 | 代价 |
|---|---|---|---|
| P1 现状 | 字节 ≤ `CAP_PREVIEW`(64KB)且行数 ≤ 2000 | `JSON.parse` + `JSON.stringify` 缩进 + 逐行 tokenize | 几 ms,保持现状不动 |
| P2 **增量扫描** | 大 JSON(超过 P1) | **增量 JSON 词法扫描器**(§7.13.3),只处理需要的部分 | 与可见窗口量级相关,与全文大小基本无关 |
| P3 纯文本 | 非 JSON body | 逐行惰性着色(无 JSON 处理) | 与窗口量级相关 |

> 族专用查看器(§7.12)**同样不需要全量 parse**(需求方纠正:流式解析即可)——它消费同一个 SAX 事件流(消费者 B),边扫边往 IR 里塞块、边渲染。因此它与 JSON tab **共用一个扫描器**,没有两套解析逻辑。族视图另有块数护栏(§7.5)与"截断可部分呈现"(§7.12.6)。

#### 7.13.3 增量 JSON 扫描器(新增组件,SAX 事件流)

**核心思想**:用一个字符级状态机**边扫边产出 SAX 事件**,不构造对象树、不做全量 parse;扫到哪儿就产出到哪儿,可随时停止,也可从已记录的偏移续扫。

- **输入**:JSON 文本 + 起始偏移。
- **输出**:**事件流**(生成器):
  ```
  { type: 'beginObject'|'endObject'|'beginArray'|'endArray'|'key'|'string'|'number'|'bool'|'null',
    value?, start, end }     // start/end = 原文字节偏移
  ```
  - 每个事件带**原文偏移** → 消费者可按需回原文取片段(如嵌套对象的 `input`),不必在事件里塞整棵子树。
  - 状态机只需一个栈(容器类型 + 深度)、字符串态、转义态。
  - **不构造对象树** → 没有 `__proto__` 键污染面(P1 的 `JSON.parse` 虽在现代 V8 上安全,但少一条攻击面更稳)。
  - **可提前停止**:消费方拿到足够事件就 `return`,生成器随之结束 → **这就是"只处理部分 JSON"的落点**。
  - **撞上截断**:扫到输入末尾但结构未闭合 → 正常结束事件流并置 `truncated` 标志(不抛错)。

**两个消费者,一套扫描器**:

```
                    ┌─→ 消费者 A:事件流 → 逻辑行 + token(§7.5 的 JSON tab / 原文 tab)
增量 JSON 扫描器 ────┤
                    └─→ 消费者 B:事件流 → TimelineIR(§7.12 的族专用结构化视图)
```

- 消费者 A 自行维护缩进栈,把事件流转成"逻辑行 + token 片段",排版规则对齐 `JSON.stringify(_, null, 2)`:
  - 对象成员与数组元素各占一行;空对象 `{}`、空数组 `[]` 不换行;字符串转义与 `JSON.stringify` 一致;
  - **数字字面量在扫描时局部归一化**(`Number(tok)` → `String(...)`),保证与 P1 路径输出等价。
- 消费者 B 就是 §7.12.2a 的族解析器(IR 增量构建)。
- **两侧共用同一个扫描器 → 不会出现"两套解析逻辑给出不同结果"的漂移**。

#### 7.13.4 大 JSON 的工作流(局部优先)

大 JSON 无法"随机跳到第 50 万行"——任何实现都要先扫过前面。因此:

1. **后台异步分片扫描建索引**:与 §7.2 的归档扫描**同一套基础设施**(分片 `await` 让出事件循环,不阻塞代理主链路)。
   - 索引条目:`{ byteOffset, depth }` per 逻辑行 —— 只存偏移与深度,**不存行文本**(行文本按需现扫)。
   - 扫描是纯字符级,**不 parse 全文** → 比 §7.2 的逐行 `JSON.parse` 便宜一个量级。
2. **扫描期间即可看**:已扫到的部分立刻可渲染(spacer 高度随扫描推进增长);未扫区域按**估算行数**占位(按剩余字节 ÷ 平均行字节粗估,只影响滚动条手感,不影响正确性)。
3. **随机跳转**:索引建完后,拖到任意位置 → 查索引得 `byteOffset` + `depth` → 从该偏移续扫到需要的行 → 渲染。
4. **可见窗着色**:渲染某一行时,用该行的 `byteOffset` 从原文取到该逻辑行的结束,得到 token 片段 → 建 DOM。**只有可见窗的行付这个代价。**

#### 7.13.5 内存量级对比(10MB JSON)

| | 现状 P1 全量 | 增量路径 |
|---|---|---|
| 解析对象树 | 数十 MB | **0**(不构造) |
| 缩进串 | 可达 40MB | **0**(按需产行) |
| 行文本 | 全量驻留 | 仅可见窗 + 已扫索引(偏移+深度) |
| 首屏延迟 | 数百 ms~数秒 | 与首屏行数相关(几十 ms) |

#### 7.13.6 一致性保证与测试

- **P1 与 P2 的输出必须等价**:同一份 JSON,两条路径产出的逻辑行文本逐行相同(数字归一化已对齐)。单测:一组夹具(含嵌套数组/对象、字符串转义、unicode、数字各种写法、空容器)→ 两条路径逐行对比。
- **扫描器单测**:
  - 事件流正确性:每种 JSON 值类型产出正确事件;`start`/`end` 偏移能切回原文对应片段。
  - 提前停止:消费方提前 `return` → 生成器随之结束,已产出事件不丢失;从 `nextOffset` 续扫,拼接结果与一次性扫完相同。
  - **截断/非法 JSON** → 正常结束事件流 + `truncated` 标志,**不抛未捕获异常**。
  - 深度正确:嵌套深度与 `JSON.stringify` 缩进层级一致。
  - 性能护栏:10MB 夹具下"只扫前 100 行"的耗时与"扫完全文"耗时之比应显著更小(粗断言,如 < 1/10)。
- **族解析器单测**:喂事件流 → 断言 IR(见 §7.12.7)。
- e2e:10MB 级 body 打开 → 断言首屏渲染延迟可控、可视窗 DOM 行数远小于总行数、滚动到中部内容正确(证明不是全文处理)。

#### 7.13.7 取舍与边界
- 增量扫描器是**新写的 JSON 词法分析器**(约 350–450 行),必须严格对齐 `JSON.stringify` 的排版与转义规则 → 有实现风险,靠 §7.13.6 的等价性单测兜住。
- **JSON tab / 原文 tab / 族专用结构化视图三者共用这一个扫描器**——不存在"两套解析逻辑给出不同结果"的漂移。
- 纯文本与 SSE 原始流**不需要**这套(逐行着色天然局部)。
- 若实现中 P2 的等价性单测过不了,退路是:P2 只在**原文 tab**(不缩进)使用,`JSON` tab 在超限时统一提示"内容过大,请用原文 tab 查看"。

### 7.14 (号段空缺)

**本节号段在设计演进中未使用**:§7.14 的内容最终并入 §7.13(增量 JSON 处理)与
§7.16(客户端侧响应字节),本文档的章节号保留原样以免与实施计划
`docs/superpowers/plans/2026-12-06-capture-viewer.md` 的任务映射表错位
(该表同样跳过 §7.14)。实现侧无对应章节。

### 7.16 客户端侧响应字节的抓取(决定 1:要)

**动机**:抓包记的是**上游原始字节**(转换前),客户端真正收到的形态(尤其 `anthropic-compat → openai` 部署下的 Anthropic 形态)**根本不在抓包里** → 结构化视图给的是上游对象,**V4/Anthropic 响应视图在转换部署下不可达**,"与官方 SDK 对齐"也无从谈起。

**规则:仅当响应被改写或转换时才抓客户端侧字节**

- 直连且未改写(`!needsConversion && !rewriteModel`)→ **客户端字节 == 上游字节**,不重复抓(否则响应侧体积白白翻倍)。
- 改写/转换 → 抓客户端侧字节,字段:
  - `clientResponseBody`:转换/改写后**实际下发给客户端**的字节(流式时是转换后的 SSE 流);
  - `clientResponseBodyTruncated`:是否被 `CAPTURE_MAX_BODY` 截断(与另两侧同口径);
  - `clientResponseBodyBytes`:字节数(进元数据段,见 §7.1)。
- 字段缺失(直连未改写)→ 前端显示"客户端收到的与上游一致",不显示第四侧。

**三条接法**(复用现有 `attachTee(src, maxBody)`,impersonator.js:728——它在 `src` 上挂 `pipe(tee)`,调用方再 `src.pipe(res)` 形成双出口):

| 场景 | 现状代码 | 客户端侧采集 |
|---|---|---|
| 流式协议转换 | `proxyRes.pipe(transformer).pipe(res)` | 在 `transformer` 上再挂一道 tee:`attachTee(transformer, maxBody)` → `capCtx.clientResponseBody` |
| 非流式协议转换 | 缓冲后 `res.end(responseStr)` | 直接用内存里的 `responseStr` 截断后回填 |
| `rewriteModel` + SSE | `proxyRes.pipe(rewriteStream).pipe(res)` | 在 `rewriteStream` 上挂 tee |
| `rewriteModel` + JSON | 缓冲后 `res.end(out)` | 直接用 `out` 截断后回填 |

- **只在 capturing 时挂**(与既有旁路同纪律:`off` 请求零闭包分配、零额外 tee)。
- **截断上限同 `CAPTURE_MAX_BODY`** → 客户端侧与上游侧各占一份上限,最坏内存 ×2(§7.1 的内存上界说明要同步更新)。
- 与上游侧一样,`capCtx` 增加 `clientResponseBody` / `clientResponseBodyTruncated` 字段,由 `finalizeCapture` 一并组装进记录。

**收益**
- **V4 在转换部署下可达** → Anthropic 响应视图不再是死代码。
- 结构化视图能**同页对照"上游说了什么"与"客户端收到了什么"**——转换链路上最值得看的差异(比如上游返回的 `finish_reason` 与转换后的 `stop_reason`、usage 口径转换、thinking 块被丢弃等)。
- SSE 侧同理:上游事件流与客户端事件流各有一份,可分别组装。

**代价**:转换场景下响应侧抓包体积接近翻倍(上游 + 客户端各一份)。这是需求方明确要的成本。

**body 侧数从三侧变四侧**:`request` / `upstreamRequest` / `response`(上游)/ `clientResponse`(客户端)。`/body` 的 `side` 枚举、归档 `search(side)`、详情页的四个 body 段,全文档统一为这四个值。

### 7.17 共享模块与 CSP 放宽(决定 2:放宽)

**问题**:三处纯逻辑(SSE 组装器 §7.6、族解析器 §7.12、增量 JSON 扫描器 §7.13)若不放宽 CSP,就得"两份实现"(一份在 `src/` 供 `node --test`,一份内联进 admin.html)→ 工作量与漂移面翻倍,还要写"同夹具双侧一致性"的对拍断言。

**方案:浏览器安全的共享模块目录 + CSP 放宽一档**

- **新目录 `src/viewer/`**:放三处纯逻辑 + 族描述表。**约束**:不依赖任何 node 内建模块、不碰 DOM、可在浏览器与 node 双端运行。
- **模块格式(UMD 风格)**:同一份文件既是 node 的 CommonJS 模块,又是浏览器的全局:
  ```
  (function (root, factory) {
      if (typeof module === 'object' && module.exports) module.exports = factory();
      else root.ViewerJsonScan = factory();
  })(typeof self !== 'undefined' ? self : this, function () { ... return api; });
  ```
  - 服务端侧:`require('./viewer/json-scan')`;浏览器侧:`window.ViewerJsonScan`。
  - **一份实现** → node 单测与页面跑的是同一个文件 → **漂移防线与对拍用例全部删除**。
- **服务端静态路由**:`GET /_admin/viewer/<name>.js` → 从 `src/viewer/` 读文件返回。
  - **白名单**:只允许固定的文件名集合(`json-scan` / `sse-assemble` / `families`),**不按路径拼接** → 无路径穿越面;
  - **绝不暴露整个 `src/`**(`src/` 里有 `config.js` 等服务端代码,含敏感配置读取逻辑)。
  - 响应头沿用管理页的 `no-store` + `X-Content-Type-Options: nosniff`。
- **CSP 放宽一档**:`script-src 'unsafe-inline'` → `script-src 'unsafe-inline' 'self'`。
  - 风险评估:'self' 允许同源任意脚本执行;本服务不提供用户可控的脚本路径(静态目录是固定白名单),页面所有动态字符串均走 `textContent`(无 HTML 注入面)→ 风险可控。
  - `default-src 'none'`、`connect-src 'self'`、`frame-ancestors 'none'` 等其余指令**不变**。
- **admin.html 引入**:`<script src="/_admin/viewer/json-scan.js"></script>` 等三行(带 `defer` 或放在 IIFE 之前)。
- **测试钩子随之简化**:纯函数已挂在浏览器全局(`window.ViewerJsonScan` 等),e2e 直接 `page.evaluate` 调用即可 → 原计划的 `window.__captureViewer` 只需保留 DOM 层函数(`mountVirtualText` 等仍在 admin.html 内)。
- **部署影响**:`src/viewer/` 必须随 `src/` 一并部署(与 `src/*.js` 同目录同权限)→ README 的部署说明要补一句;`deploy/impersonator.service` 无需改动。

### 7.18 强制落盘当前文件(需求方追加)

**动机**:§7.2 实测确认——**未收尾的抓包文件在盘上是 0 字节**(压缩器从不 flush),所以"抓包进行中想看看落盘了什么"这条路是断的。给用户一个手动出口:**点一下把当前文件强制收尾,归档页随即可读。**

**服务端**(`src/capture.js`)

```
// 强制收尾当前文件:压缩帧 end() 落盘 → 该文件变成"已收尾"的可读文件。
// 幂等:没有活动文件时返回 {flushed:null}(不报错)。
// 不丢记录:closeCurrent 把收尾操作挂在写队列尾部,已入队的记录先落盘再收尾。
function flushCurrent(state) {
    const file = state.files;
    if (!file) return { flushed: null, done: state.queue };
    const name = makeName(file.day, file.seq);
    const done = closeCurrent(state);   // 已导出:置 files=null 并把收尾挂到队列尾
    return { flushed: { name, bytes: file.bytes }, done };
}
```

- **收尾后抓包继续**:下一次 `ingest` 发现 `state.files === null` → 开**新序号文件**继续写(`openFile` 的 existsSync 去重保证不覆盖旧文件)→ 归档页会看到"刚落盘的那个"与"正在写的那个"两个文件。
- **不丢记录**:写队列是 FIFO,收尾操作排在全部已入队记录之后 → 先落盘后收尾。
- **幂等**:无活动文件 → `{ flushed: null }`,前端显示"当前没有正在写的文件"。
- **审计**:与 enable/disable 同款审计行(`抓包审计: 强制落盘 <文件名>`)。

**API**:`POST /_admin/api/capture/flush`
- 门禁:**sudo**(写操作,且落的是完整报文 → 与开启抓包同一把钥匙)。
- 行为:调用 `flushCurrent(state)`,**await 其 `done`** 后才回 200 → 响应返回时文件**确实已可读**(否则前端跳归档页会扑空)。
- 响应:`{ ok: true, flushed: { name, bytes } | null }`。

**页面**

| 位置 | 形态 |
|---|---|
| 抓包页(请求流页)顶部的抓包控制区 | 按钮「立即落盘」;抓包未运行或无活动文件时禁用;点击后提示"已落盘 <文件名>,可在归档页查看",并给一个跳归档页的链接 |
| 归档页文件列表的**活动文件条目** | 该条目右侧一个「落盘」按钮(其余条目无此按钮);点击后重新拉该文件的元数据与记录数 |

- 归档页的"活动文件"判定:`makeName(day, seq)` 与 `state.files` 反推比对(§7.2),所以**列表里能认出哪个文件正在写**,并在其上给落盘按钮。
- 这把 §7.2 的限制从"死路"变成"两步可达":点落盘 → 归档页读。

### 7.15 三项拍板决定(已定稿,无待定项)

**三项均已由需求方拍板(2026-12-06):**

| # | 待定项 | 决定 | 落地章节 |
|---|---|---|---|
| 1 | 响应侧要不要一并抓"客户端侧(转换后)"字节 | **要** | §7.16(新增 `clientResponseBody` 等字段 + 三条 tee 接法;body 侧数由三侧变四侧) |
| 2 | CSP 取舍:"两份实现" vs "放宽 CSP 外链" | **放宽** | §7.17(新增 `src/viewer/` 共享模块目录 + UMD 包装 + 白名单静态路由 + CSP 放宽到 `'self'`) |
| 3 | 族识别歧义时的"手动指定族"切换 | **做** | §7.12.4(歧义时结构化 tab 仍出现,带"自动/Anthropic/Chat/Responses"选择器) |

三项决定带来的连带修订已并入本文档各节;**不再有待定项**。

## 测试

**单元(`node --test`)**
- `tests/unit/test-capture.js` 扩展:
  - `captureFile` 回填:同文件连续记录该字段相同;滚动到新文件后变更。
  - 写盘后重读该文件,记录里含 `captureFile`,且能由 (file, id) 在归档索引里定位到该行。
  - **客户端侧字段**:协议转换场景 → 记录里有 `clientResponseBody`(内容 = 转换后下发给客户端的字节,非上游原始字节);直连未改写场景 → 该字段**不存在**。
  - **强制落盘**(`flushCurrent`):有活动文件 → 收尾后该文件可被解压读出全部记录;无活动文件 → 返回 `{flushed:null}` 幂等;**落盘过程中并发 ingest 不丢记录**(写队列 FIFO,收尾排在已入队记录之后)。
  - **记录不跨文件**:构造一条超过 `CAPTURE_MAX_FILE_SIZE` 的记录 → 断言它独占新文件、前一文件不含它(写路径的既有不变式,补一条回归测试钉住)。
  - **行号空洞场景**:文件被标毒导致丢写 → 断言归档扫描器给出的行号仍与文件实际内容一一对应(索引以实际解析为准)。
- 新增 `tests/unit/test-capture-archive.js`(扫描器依赖注入文件读取,便于用内存夹具):
  - 扫描:解析出全部记录的轻量元数据;`content-type` 抽取;字节数统计;`id → line` 映射正确。
  - 容错:坏行跳过并计数;**"文件正在写入"用运行时无关判据**(stat 前后大小变化 / 当前活跃抓包文件)→ `partial` / `writing` 置位;**不依赖解压流报错**(Bun 静默 end)。
  - 索引缓存:同键复用;文件 size/mtime 变化 → 失效重建。
  - 筛选:状态码集合、时间区间、只看截断;`total` 与 `totalAll` 正确。
  - 搜索:命中行号与片段、大小写不敏感、side 限定、命中数上限。
  - 定位:命中环形缓冲与未命中重扫两条路径都返回同一条记录;`findLineById` 命中正确行。
  - 路径穿越:`file` 参数含 `/`、`..`、非法字符 → 拒绝。
  - `fileDateOf` 放宽后:`capture-20261206-1000.zst` 可解析日期段(顺带修掉既有清理泄漏)。
  - 只读目录解析:目录不存在时返回空列表且**不创建目录**(断言目录未被创建)。
- 新增 `tests/unit/test-viewer-sse.js`:**SSE 组装的纯逻辑要有单测**,不能只靠 e2e。
  - 问题:组装逻辑若只内联在 admin.html 里,node --test 无法覆盖。**解法**:把组装与事件解析实现为**无 DOM 依赖的纯函数**,做成 **node 与浏览器共用的共享模块**。
    - > 口径订正(2026-12-11):本文原写"admin.html 内**保持一份等价实现**"(页面不能外链脚本,CSP 不含 'self'),并以"两份实现 + 单测断言两侧一致"为默认方案。实现最终取的是 §7.17 定的**备选方案**:**放宽 CSP 到 `script-src 'unsafe-inline' 'self'`**,让 admin.html 外链服务端提供的 `/_admin/viewer/<name>.js` 静态路由,模块本体是**同一份 UMD 实现**(`src/viewer/sse-assemble.js` / `src/viewer/families.js`)。
    - 这样"两份实现可能漂"的风险**从根上消失**(不存在第二份实现),也就不需要"同一夹具断言两侧输出一致"的对照测试;代价是 CSP 放宽一档(只放行本服务自己提供的同源模块,页面仍不引用任何外部 CDN)。
    - (已采纳的)备选方案:把 CSP 放宽到 `script-src 'unsafe-inline' 'self'` 并让 admin.html 外链 `/\_admin/js/capture-sse.js`(服务端新增一条静态路由)。**本设计默认取前者**(不放宽 CSP),把取舍写进实施计划由实现者确认。
  - 覆盖:Anthropic 族(message_start/content_block_delta/message_delta)、OpenAI chat 族(choices[].delta + usage)、OpenAI responses 族(response.* 事件)、unknown 族降级为事件列表、坏 data 行的容错、截断标志透传。
- 新增 `tests/unit/test-viewer-families.js`:**族专用查看器的解析器单测**(纯函数,JSON 字符串 → TimelineIR):
  - 每族 ≥2 个夹具:典型(单轮)+ 变体(多轮 / 带工具调用 / 带思考块 / usage 缺失 / 空 content)。
  - 断言 **IR 的 blocks / segments / 摘要卡字段**(不断言 DOM 结构):角色顺序、段类型映射、usage 别名映射、工具调用与工具返回的对应。
  - **识别判据单测**:Anthropic 与 OpenAI chat 都含 `messages` → 用带 `tool_use` 块的请求体必须判成 Anthropic;带 `tools[].function.parameters` 的判成 Chat;带 `input`/`instructions` 的判成 Responses;都不匹配判成 unknown(不猜)。
  - 截断 JSON(解析失败)→ 解析器返回带 `notices` 的结果,不死循环、不抛未捕获异常。
- 新增 `tests/unit/test-json-scan.js`:**增量 JSON 词法扫描器单测**(纯函数,无 DOM):
  - **等价性(最关键)**:同一份 JSON(夹具含嵌套数组/对象、字符串转义与 unicode、数字各种写法 `1.0`/`1e3`/`-0`、空对象空数组、超长数组),增量路径产出的逻辑行**逐行等于** `JSON.stringify(JSON.parse(text), null, 2)` 的行。
  - 提前停止:扫到第 N 行停止 → 从 `nextOffset` 续扫 → 拼接结果与一次性扫完相同。
  - `depth` 正确:嵌套深度与 `JSON.stringify` 缩进层级一致。
  - 坏 JSON(截断/非法)→ 返回已完成部分 + `done:false`,不抛未捕获异常。
  - 性能护栏:10MB 夹具下"只扫前 100 行"的耗时与"扫完全文"耗时之比应显著更小(粗断言,如 < 1/10)。
- **事件循环不被阻塞**(集成级断言):扫描一个大文件期间,代理仍能正常响应请求(见集成用例)。

**集成(`tests/integration`)**
- 新增 `test-capture-archive-integration.js`:起服务 → 造一个含若干记录的 zstd 抓包文件 → 依次调 `/files`、`/archive`、`/archive/record`、`/archive/search`、`/body`,断言状态码与内容;未提权时 sudo 接口 403。
  - **夹具关键**:抓包文件必须**先收尾**才能扫出内容(§7.2:未收尾文件盘上 0 字节)→ 造完记录后**先停止抓包**(`disable()` / `closeCurrent()`)再扫描。不收尾直接扫会扫出 0 条(仓库既有单测 `tests/unit/test-capture.js:299` 也是先 `await capture.closeCurrent(s)` 才读盘)。
- **扫描期间代理不卡**:发起 `/archive` 扫描的同时并发打代理接口,断言代理响应延迟不因扫描而显著劣化(粗阈值:扫描期间代理请求仍能在秒级返回),证明分片让出生效。
- **强制落盘**:开窗 → 打若干请求 → `POST /api/capture/flush`(带 sudo)→ 断言 200 且 `flushed.name` 非空 → **立刻**调 `/archive?file=<该文件>` → 断言能扫出刚才那几条记录(证明"响应返回时文件已可读");未提权 → 403。

**e2e(Playwright)**
- **mock 后端要能发"真形态"SSE**:现有 `tools/mock-backend.js` 的 SSE 只发 `data: {"chunk":"预置","n":i}` + `data: [DONE]`(mock-rules.json),**不属于任何一族的协议形态** → 族识别只会落 unknown 降级支路,测不到组装。
  - 修法:扩 `tools/mock-backend.js` 的 `sendSse` 支持"协议形态"规则(至少 Anthropic 形态:`message_start` + `content_block_delta` × N + `message_delta`(带 usage)+ `message_stop`),并在 `tests/e2e/mock-rules.json` 加一条对应规则。**这是 e2e 的必要前置改动,不是可选优化。**
- 抓包页(body 高亮 + SSE 三视图 + 大包按钮):
  - 开窗 → 造一条 JSON 请求 → 展开详情 → 断言 `.cap-pre` 内存在 `.jv-key` span(高亮生效)。
  - **tab 组**:断言 body 段下有 `JSON` / `原文` 两档;识别出族时多出 `结构化` 一档。
  - **结构化视图**:造一条 Anthropic 形态请求(带 `messages` + `tool_use` 块)→ 断言消息卡数量与角色徽标正确、思考/工具段存在、摘要卡显示 usage。
  - 造一条 SSE 响应 → 展开 → 断言 `结构化` tab 显示族专用时间线、`JSON` tab 显示组装后的 usage 字段(依赖上面的 mock 扩展)、`原文` tab 是原始事件流。
  - **截断体 → 断言"在新页面查看"按钮存在且 href 指向 `/_admin/capture/body`**:
    - 现有 e2e 已有 3MB body 夹具(`__big?kb=3072`,在 `CAPTURE_MAX_BODY=1048576` 下被截断)→ 直接复用,**不必调高 `CAPTURE_MAX_BODY`**(调高会让既有"3MB > 1MB → 截断标记"断言回归失败)。
    - 断言文案是"已截断"口径而非"完整内容"。
- 大 body 页:打开 → 断言虚拟滚动容器存在、行数正确、可视窗内 DOM 行数远小于总行数(证明虚拟化生效)。
- 归档页:造 zstd 文件 → 选文件 → 记录列表出现 → 筛选(状态码)→ 搜索(关键词命中)→ 点行看详情 → 导出(断言下载响应头)。
- 新模式自举:直接访问 `/_admin/archive` → 断言未登录时出登录卡、登录后出文件列表(不因 `applyAdminState` 写缺失节点而报错)。
- SSE 组装纯函数:用 `page.evaluate` 直调浏览器全局(`window.ViewerSse.assemble`,§7.17 共享模块)覆盖 Anthropic / OpenAI chat / OpenAI responses 三族 + unknown 降级,断言组装结果结构。
- **族选择器**:造一个结构上歧义的请求体 → 断言「结构化」tab 出现但显示"无法自动识别协议族" + 选择器;手动选 Anthropic 后 → 消息卡按 Anthropic 形态渲染。
- **客户端侧 vs 上游侧**:转换部署下 → 断言响应侧同时有"上游(OpenAI)"与"客户端(Anthropic)"两份结构化视图,且两者族不同。
- 既有 e2e(specs:admin-capture / admin-console / admin-log / admin-routing / admin-mobile)不得回归;新增模式不应影响既有模式的 `body[data-mode]` 门控。

## 风险与取舍

| 风险 | 缓解 |
|---|---|
| 归档首次打开需全量解压 + 逐行 parse,大文件数秒 | 异步分片扫描(让出事件循环)+ 元数据前缀快路径(只 parse 行首几百字节)+ 明确加载态 + `scanMs` 回显;索引按 (name,size,mtime) 缓存,二次打开秒回 |
| **扫描阻塞代理主链路**(100MB 压缩文件解开 0.5–1.5GB,纯 CPU 5–15s) | 扫描器**必须**分片 `await` 让出事件循环;同文件并发扫描去重;集成测试断言扫描期间代理仍能秒级响应 |
| **"文件正在写入"在 Bun 下检测不到**(Bun 静默 end,不抛错) | 判据改用运行时无关信号:扫描前后 `stat` 大小变化 + 是否当前活跃抓包文件;不依赖解压流异常 |
| 索引常驻内存(8 文件 × 最多 50 万条) | 轻量定长字段投影(约 100–150B/条)+ LRU 上限;超出条目上限截断并提示 |
| 大 body 在浏览器内存翻倍(文本 + 行偏移) | 只建偏移数组不建行数组;>64MB 先确认;`resp.text()` 后不再二次复制 |
| 明文 body 出现在服务端内存(环形缓冲) | 仅内存不落盘;缓冲总字节上限 16MB,FIFO 丢;不入日志 |
| SSE 族识别误判 | 判据取自事件结构而非声明;认不出即降级事件列表,不猜;组装结果标"未纳入事件"计数 |
| 组装口径与 SDK 不一致 | 三族口径逐条对齐官方事件序列;单测 + e2e 各覆盖一族 |
| **截断流组装出的结果"看起来完整"但缺尾** | 组装结果带 `truncated` 标志,页面显著警示"尾部可能缺失(usage / stop_reason 可能不全)" |
| **SSE 组装逻辑两份实现漂移**(node 侧模块 + 页面内联) | 单测对同一夹具断言两边输出一致;若评审不接受两份实现,改为放宽 CSP 外链脚本(取舍在实施计划里定) |
| **族专用查看器工作量大**(6 解析器 + 1 渲染器 + 描述表,约 800–1200 行) | 解析器与组装器都是纯函数(无 DOM),可单测;渲染器只认 IR,族差异全在描述表;按族分批交付,先做 V4/V5(响应侧,最常用)再做 V1/V2/V3 |
| **族识别误判**(Anthropic 与 OpenAI chat 都含 `messages`) | 判据取自结构特征(`input_schema` / `thinking`/`tool_use` 块 / `stream_options`),不靠声明;判据不唯一命中时**不猜**,落到通用 JSON |
| **截断 body 无法结构化** | 截断处 JSON 不完整是常态 → `结构化` tab 明确提示"内容被截断,请看 `原文` tab",不静默空白 |
| **自写 JSON 词法扫描器可能与 `JSON.stringify` 排版不一致** | 增量路径与现状路径的**逐行等价性单测**(§7.13.6)兜底;过不了就退:增量路径只服务 `原文` tab,`JSON` tab 超限时提示改看原文 |
| **大 JSON 首屏仍需扫描前缀**(无法随机跳) | 扫描是纯字符级(不 parse),比现状便宜一个量级;后台分片进行,已扫部分可先看;索建成后可任意跳转 |
| **归档页只能读"已收尾"文件**(实测:未收尾文件盘上 0 字节) | 归档页定位为**事后工具**;活动文件显示"仍在写入,窗口停止后完整";`/body` 的磁盘回落对活动文件无效(走内存路径) |
| **上游形态与客户端形态并存,可能让用户困惑** | 明确标注"上游(OpenAI)"与"客户端(Anthropic)"两份视图的来源;转换场景下这正是要看的信息 |
| **族识别在结构歧义时可能落 V7** | 端点协议作权威信号(配置接口已暴露);歧义时提供"按 X 族查看"手动切换,不猜也不堵死 |
| **CSP 放宽一档**(`script-src` 加 `'self'`) | 本服务不提供用户可控脚本路径(静态目录是固定白名单);页面动态字符串一律 `textContent`,无 HTML 注入面;`default-src 'none'` 等其余指令不变 |
| **强制落盘会把抓包文件切成更多段**(每次点一下多一个文件) | 每次 flush 生成一个新序号文件;文件数增长受 `CAPTURE_KEEP_DAYS` 清理约束;按钮旁提示"每次落盘会切分当前文件" |
| **转换场景响应侧抓包体积接近翻倍** | 需求方明确要的成本;`clientResponseBody` **仅在转换/改写时**抓,直连未改写不重复抓 |
| **`src/viewer/` 漏部署 → 管理台脚本 404,页面半残** | 静态路由对缺失文件返回明确 404 + 页面给出降级提示(纯文本 JSON tab);README 部署说明同步更新 |
| **时间线 DOM 量**(长对话) | 块数护栏(消息 ≤500、段 ≤5000),超出截断显示 + 给"在新页面查看" |
| 落盘格式新增字段影响旧文件 | 旧文件缺 `captureFile` 不影响读取(归档按扫描器实际行号);缺字段时大包按钮降级为 id 路径,查不到磁盘位置则明确提示去归档页手找 |
| 页面体积继续膨胀(admin.html 已 231KB) | 新代码集中在一段,不再拆文件(拆了要改 CSP + 部署) |

## 留给实现者的部分(可自行拍板)——**已于实现时定稿**,2026-12-11 逐条回填

> 口径订正:本节原文是"留给实现者拍板",实现早已全部落地并定了具体取值。逐条回填如下,
> 以免后续读者把"待决"误读成"还没定"。

- 归档页两栏的具体宽度与视觉细节 → 沿用既有 CSS 变量与卡片样式(`public/admin.html` 的归档页布局)。
- 搜索片段的前后字符数与每行命中处数上限 → **前后各 120 字符**、**每侧最多 3 处**
  (`src/capture-archive.js` 的 `SNIPPET_CONTEXT` / `MAX_HITS_PER_SIDE`)。
- 环形缓冲条数与字节上限 → **64 条 / 16MB**(另加文件数上限 8 个文件)。
- 归档索引 LRU 的文件数上限与单文件条目上限 → **8 个文件 / 50 万条**
  (`CACHE_MAX_FILES` / `MAX_INDEX_ENTRIES`)。
- 扫描分片的粒度与让出事件循环的机制 → **200 行 / 256KB**,让出机制用 **`await setImmediate`**
  (`SLICE_LINES` / `SLICE_BYTES` / `yieldToLoop`)。
- **SSE 组装与族解析器:"两份实现"还是"放宽 CSP 外链脚本"** → **取后者:放宽 CSP 外链脚本**。
  两个模块(`src/viewer/sse-assemble.js`、`src/viewer/families.js`)是 node 与浏览器**共用**的同一份
  实现(UMD),浏览器经 `/_admin/viewer/<name>.js` 加载,管理台 CSP 相应放宽一档为
  `script-src 'unsafe-inline' 'self'`。这样不存在"两份实现给出不同结果"的漂移风险,
  也就不需要"同一夹具断言两侧输出一致"的对照测试(见 §7.17)。
- 族专用查看器的交付顺序 → 八种样式(V4/V5/V6 响应侧 + V1/V2/V3 请求侧 + 通用 JSON + 纯文本)**全部落地**。
- 摘要卡与消息卡的具体视觉 → 沿用既有 CSS 变量与卡片样式。
- 增量扫描器的行宽估算值与扫描分片粒度 → 已扫字节 / 已出行数 → 平均行长外推
  (`jsonIndexEstimate`),分片粒度同上。
- 行高以外的字号/间距微调 → 沿用既有样式体系。
- 单元测试文件名与夹具组织方式 → `tests/unit/test-*.js` 约定(`test-viewer-sse.js` /
  `test-viewer-families.js` / `test-json-scan.js` / `test-capture-archive.js`)。
