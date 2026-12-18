# 请求体透传、压缩报文与抓包一致性设计

日期：2026-12-18
状态：待批准

本设计落实 `/var/tmp/handoff-20261217.md` 的「四、变更点清单」与其中 3 个待拍板决策；该交接基于 `72d6d1f`，当前 main 已在其后 20 个 commit（行号未漂移，测试文件名已是 `*.test.js`、测试走 bun）。

## 背景与问题

实测事实（见交接文档 F1–F11，均为已实测结论）：

- **F1** Bun 的 `node:http` 兼容层是 socket 级透传，不自动注入 `accept-encoding`、不自动解压响应；转发用 `http.request`（`src/impersonator.js:1574`）。
- **F2** 任何合法 JSON POST 都被无条件 `JSON.parse` → `JSON.stringify`（`src/impersonator.js:1353-1373`），请求体的空白/键序等字节形态被改写。
- **F3/F4/F5** `Content-Type: application/json` + `Content-Encoding`（gzip/deflate/br/zstd）一律 400（压缩字节被直接 `JSON.parse`）；非 JSON content-type 的压缩体反而安全（走 pipe）；谎报 `Content-Encoding` 的明文 JSON 会被解析重序列化，但头未删（上游收到「声明 gzip 的明文」）。
- **F6/F7** `zlib.*Sync` 的 `maxOutputLength` 在 Bun 下生效（超限抛 `ERR_BUFFER_TOO_LARGE`）；四种编码的 Sync roundtrip 可用。
- **F9** 20MB JSON 的 parse 6.5ms / stringify 16.1ms / RSS +79MB；`MAX_BODY_SIZE` 是 100MB（`src/impersonator.js:27`）。
- **F10/F11** 抓包响应体是压缩后的二进制（页面乱码、搜索不到）；`upstreamRequestBody` 只在协议转换时写（`src/impersonator.js:1554`），直连/改写场景抓包答不出「上游收到什么」。
- **现状测试缺口**：`E1` 的「上游收到的正文与入站逐字节相同」用的是规范 `JSON.stringify` 夹具，重序列化后天然相同，断言无判别力；`/bd`、`/plain` 的非法 JSON→400 / 超 100MB→413 用例依赖「所有 JSON POST 都缓冲解析」（`tests/integration/proxy-api-integration.test.js:233-260`、`tests/integration/proxy-function-integration.test.js:509-594`）。

`src/viewer/json-scan.js` 已有增量 JSON 扫描器（生成器 `scan(text)`，事件 `{type,value,start,end}`，`start/end` 为字符偏移；结束返回值 `{truncated}`），供浏览器/Node 双端共用，本次复用，不另写解析器。

## 目标、非目标、反目标

**目标**

1. 网关不需要看/改请求体时（快路径）**不读 body**，`req.pipe(proxyReq)` 字节级透传。
2. 需要 model 名但无需改 body 时，用 `json-scan` 提取顶层 `model`，**转发原始线上字节**（含压缩体），不做 `JSON.parse`/`JSON.stringify`。
3. 只改 `model` 字段（mapping `target_model`）时，**只替换该字段**（在原文上 splice），其余字节（空白/键序/其他字段）原样保留；协议转换仍全量 parse → 转换 → stringify。
4. 压缩请求体：按 `Content-Encoding` 链（逆序）解码 → 处理 → 按原编码链（原顺序）压回，`Content-Encoding` 保留、`Content-Length` 重算；**内容未改的路径原样透传原始字节，不解压→重压**。
5. 修复 F3/F5：合法压缩 JSON 不再 400；需要解析/改写时谎报的 `Content-Encoding` 被识别并按实际处理（去掉过期头）。
6. 抓包各侧 body 记录**解码后的明文**（决策 3），并补齐改写路径的 `upstreamRequestBody`（D2）。
7. 补齐请求侧字节保真、压缩矩阵、快路径 AE 等测试；更新 README 说明。

**非目标**

- 不改响应侧的模型名改写 / 协议转换语义与算法（`converter.js` 不动）。
- 不改 `Accept-Encoding` 重复头「只保留最后一个」的既有行为（F8/C3，属 `http.request` headers 对象行为）。
- 不引入新的 env key（解压上限复用 `MAX_BODY_SIZE`，抓包解码上限复用 `CAPTURE_MAX_BODY` + 硬上限）。
- 不改非 JSON 请求的既有处理（不解析、不参与 mapping、按原逻辑转发与响应转换）。
- 不改造抓包归档格式的扫描/检索逻辑（新增可选字段放在 body 字段组之后的尾部，兼容既有扫描约定）。

**反目标（不能出现）**

- 快路径因为抓包打开以外的原因读/缓冲请求体。
- 内容没有变却做解压→重压或 `JSON.parse`→`JSON.stringify`（决策 2 的「没改内容不要重复处理」）。
- 抓包解码拖慢/阻塞主转发链路（旁路绝不反压主链路；超限只停旁路收集）。

## 决策（用户已拍板）

### 决策 1：快路径语义翻转 —— 接受（方案 A）

快路径不读 body：`Content-Type: application/json` 但无效的 JSON、超过 100MB 的请求体不再由网关返回 400/413，而是透传给上游；仍需解析/改写的路径（档 2/3）保留 400 `Invalid JSON body` / 413 `Payload too large` 语义。落选：快路径也校验（必须全量读 body，快路径白做）；首字节嗅探折中（仍要全量才知道合法性，只增加复杂度）。

### 决策 2：压缩请求体 —— 方案 B（处理后就地重压回原编码）+ 未改内容透传原始字节

需要解析/改写的路径：按 `Content-Encoding` 逆序解码 → 处理 → 按原编码链顺序压回，保留 `Content-Encoding`、重算 `Content-Length`。**没改内容的路径**（快路径、档 2 只读 model 未改 body）不解压→重压，直接转发原始线上字节（压缩体保持原压缩字节）。落选：A 解码后明文发出（上游收到未压缩请求、形态不对称）；C 直接拒绝压缩体（F3 缺陷未修）。

### 决策 3：抓包响应体 —— 方案 A（按 `Content-Encoding` 解码后记录明文）

抓包旁路按该侧 `Content-Encoding` 解码，记录明文，页面/归档搜索/SSE 组装直接可用。上限：`CAPTURE_MAX_BODY` 设正值时按解码后字节截断；默认 `-1` 不限时，**未压缩 body 保持不截断（与第 1 件的「默认完整」一致），只有带需解码 `Content-Encoding` 的 body 才套硬上限 `MAX_BODY_SIZE`（100MB）防压缩炸弹**，超限置截断标记并停止该侧收集（不影响主转发）。解压失败时降级存原始采集字节并记录错误字段。**同一口径顺延到抓包请求侧**（否则快路径/档 2 透传的压缩请求 `requestBody` 仍是乱码）：各侧 body 字段一律记录解码后文本，`*BodyDecodeError` 记录降级原因。

## 详细设计

### 1. 请求体三档判定与处理流程

记 `isJsonPost = req.method === 'POST' && (req.headers['content-type'] || '').includes('application/json')`（与现状同条件；非 JSON 请求不进 body 判定，沿用既有路径）。

进入 body 判定前已确定：`endpoint`；`requestedModel = 请求头 x-model-id || x-model-name`；`targetBackendId = endpoint.default_backend`；`detectedModel = requestedModel`。

```text
hasMappings      = Array.isArray(endpoint.mappings) && endpoint.mappings.length > 0
wantsModelFromBody = endpoint.responseModel === 'requested' && !requestedModel
defaultBackend   = cfg.backends 自有属性 endpoint.default_backend（可能不存在）
defaultConverts  = endpoint.protocol === 'anthropic-compat' && defaultBackend?.protocol === 'openai'
needsBody        = isJsonPost && (hasMappings || wantsModelFromBody || defaultConverts)
```

- **不满足 `needsBody` → 档 1（快路径）**：不调用 `readBody`；不设改写字节；`req.pipe(proxyReq)`；`Content-Length`/`Content-Encoding`/`Accept-Encoding` 按原头保留（仅 `rewriteModel` 时删 `Accept-Encoding`，见 §4）。不因 body 非法/超限返回 400/413（决策 1）。
- **满足 `needsBody`**：`readBody(req)` 读线上字节（`MAX_BODY_SIZE` 超过仍 413）；按 §3 解码得到 `decodedBuf`（内容编码为谎报时记 `encodingLied`）；之后分支：
  1. `defaultConverts && !hasMappings && !wantsModelFromBody`：直接 `JSON.parse(decodedText)`（失败 400）→ 走转换（档 3 转换；解析前从 body 补 `detectedModel`/`requestedModel`，与现状同序）。
  2. 其余（有 mappings 或需从 body 取 model）：用 `json-scan` 的**严格模式**扫完整全文（见 §2）→ 取顶层 `model`；严格校验不通过（等价于 `JSON.parse` 拒绝：空/纯空白、结构坏/未闭合、尾随内容、畸形数字、非法转义等）→ 400 `Invalid JSON body`。用扫到的 model（多个同名键取最后一个）补 `detectedModel`/`requestedModel`（仅在空时）；`resolveMapping`、后端校验（502）、峰值闸门、`needsConversion`、`rewriteModel` 全部按现有顺序/口径计算。随后：
     - `needsConversion` 为真 → **档 3 转换**：`JSON.parse(decodedText)` →（mapping.target_model 命中且 `bodyJson.model` 为真则先替换）→ 现有 `estimateInputTokens`/`convertAnthropicToOpenaiRequest`/`stringify`（失败 500? 保持现有 catch 行为：解析失败 400）。
     - 否则若 `mapping?.target_model` 命中且需要改 body：**档 3a 只改 model**（§2 splice；不可 splice 时回退全量 `JSON.parse`→改→`stringify`）。
     - 否则 → **档 2（只读不改）**：转发原始线上字节（含压缩体原字节），头部保持原样（谎报编码时仅删 `Content-Encoding`）。
  - 档 2/3 的 `readBody` 失败/超 100MB → 413 `Payload too large`；解码/扫描/解析失败 → 400 `Invalid JSON body`（错误体与现状一致）。

**行为矩阵**

| 档 | 何时 | 读 body | 改 body | 出站 body | Content-Encoding | Content-Length |
|---|---|---|---|---|---|---|
| 1 快路径 | 无 mappings、无需从 body 取 model、无转换（含所有非 JSON 请求） | 否 | 否 | `req.pipe` 原始流 | 原样 | 原样 |
| 2 只读 model | 有 mappings / `responseModel:requested` 缺 header | 是（缓冲+解码供扫描） | 否 | 原线上字节（压缩体仍压缩） | 原样（谎报则删） | 原样 |
| 3a 改 model | `mapping.target_model` 命中且顶层 model 可替换 | 是 | 仅替换 model 值 | 改后文本（原编码则压回） | 原编码（谎报则删） | 按出站字节重算 |
| 3b 转换 | `needsConversion` | 是 | 全量转换 | 转换后 JSON（原编码则压回） | 原编码（谎报则删） | 按出站字节重算 |

**发送分支**（替换 `if (bodyData !== null)`，`src/impersonator.js:1785-1796`）：

1. 持有改写后字节（档 3）→ `proxyReq.write(outBytes); proxyReq.end()`；
2. body 已缓冲但内容未改（档 2）→ `proxyReq.write(rawClientBytes); proxyReq.end()`；
3. 未读 body（档 1）→ `req.pipe(proxyReq)`（抓包时保留既有 `attachTee` 旁路）。

**变量**：`bodyData` 改为 `outboundBody: Buffer|null`（仅档 3 非空）；`bodyJson` 仅档 3 转换时保留（`isStreaming = bodyJson?.stream === true` 等现行用法不变）。

**非 JSON 请求**：`needsBody=false` 走档 1 的 pipe，但 `needsConversion`/`rewriteModel` 仍按现状在后端解析后用默认后端计算（不解析 body、不参与 mapping），响应侧转换/改写保持现状。

### 2. 模型扫描、splice 与保真

- `json-scan` 的 `scan(text)` 事件逐个消费（不 `scanAll`，不建事件数组）：维护深度（`beginObject/beginArray` +1，`endObject/endArray` -1）；深度 1 的 `key` 事件 `value==='model'` 后紧跟的值事件即顶层 model 值。记录每个顶层 model 值事件的 `{type, value, start, end}`；生成器自然结束时取返回值 `{truncated}` 做 JSON 合法性判据。语法坏/未闭合 → `truncated=true` → 400。
- `json-scan` 默认是宽松扫描器（不做严格语法校验：空串/纯空白 0 事件、`01`/`1.2.3` 数字、非法 `\uZZZZ` 转义都可能 `truncated=false`），不能直接当档 2/3 的合法性判据。**（设计裁定）** 档 2/3 要求合法性接受集与 `JSON.parse` 一致：给 `json-scan` 加一个可选的严格校验入口（默认行为不变，查看器继续用宽松模式），在 `scan` 事件流上补足：顶层至少一个完整值（空/纯空白非法）、数字 token 匹配 JSON 数字文法 `/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/`、字符串 token 不含非法转义/未转义控制字符（<0x20）、顶层值后无残留；不通过即非法。档 2 **不得**改用整份 `JSON.parse` 做校验（会重建对象树、抵消档 2 的内存收益）；档 3b 转换本来就要 `JSON.parse`，以它为准。
- 扫描器 `start/end` 是**字符**偏移（含字符串引号）；splice 时对 `decodedText` 字符串切片再 `Buffer.from(..., 'utf8')`（或换算 UTF-8 字节偏移在原 Buffer 上拼），保证其余字节不变。替换文本为 `JSON.stringify(targetModel)`（自然处理转义与引号）。
- **可 splice 条件**：顶层 `model` 恰好出现 1 次、其值类型是 string、且值非空串。否则（0 次、多次、非字符串、空串按「不改」处理）：
  - 值为空串/缺失/非真值：按「无需改写」走档 2 原字节转发（与现状 `if (bodyJson.model)` 一致）；
  - 多次同名键、或真值但不是字符串：回退全量 `JSON.parse`→`bodyJson.model = target_model`→`JSON.stringify`（保持现状语义，接受重序列化）。
- 转换路径（3b）必须 `JSON.parse` 全量（转换算法本就操作对象）；mapping 的 `target_model` 在转换前替换 `bodyJson.model`（与现状顺序一致）。
- 扫描器 `value` 对字符串是解码后的值（判断 splicing 时用解码值判空串/真值）；对非字符串只用于判断类型（number 的 value 是原始文本）。
- 复用一个 helper（建议独立小模块或文件内函数）供档 2 校验扫描与抓包快路径 model 回填（后者可提前停：找到首个顶层 model 字符串即可，不校验全文）。

### 3. Content-Encoding 解码 / 重编码

- 解析 `Content-Encoding` 头（Node 已合并为字符串；按逗号切分、trim、小写；忽略空段与 `identity`）。支持 `gzip`/`x-gzip`、`deflate`、`br`、`zstd`；其余未知编码 token 视为该层解码失败（档 1 不解析，原样透传；档 2/3 的放行口径见下方谎报判定的口径钉死）。
- **解码**：按声明列表**逆序**逐层解（`Content-Encoding: gzip, br` = 先 gzip 后 br → 解码顺序 br 再 gzip）。每层用 `zlib.*Sync` 便捷方法，`maxOutputLength: MAX_BODY_SIZE`；超限（`ERR_BUFFER_TOO_LARGE`）→ 413 `Payload too large`。
- **谎报检测（设计裁定：只允许整条链全为谎报；部分不符一律 400）**：
  - 按逆序逐层解码，记已成功解码层数 `layersDecoded`。
  - `gzip`/`x-gzip` 解码前检魔数 `1f 8b`，`zstd` 检 `28 b5 2f fd`；`br` 无可信魔数直接尝试；未知编码 token 视为该层解码失败。**（口径钉死，随实现）** 未知编码 token 使 `layersDecoded` 恒为 0：原始字节通过严格 JSON 校验时同样按整链谎报处理（剥头明文出站）；否则 400 `Invalid JSON body`（如 `Content-Encoding: compress` + 合法明文 JSON → 放行，+ 非法明文 → 400）。
  - 任一层失败时：
    - 若 `layersDecoded === 0` 且**原始字节**能通过档 2/3 的严格 JSON 校验（见 §2）→ 判定整条 `Content-Encoding` 是谎报（`encodingLied=true`），按明文处理并出站删除整个 `Content-Encoding` 头（修复 F5；`Content-Encoding: gzip, br` 而 body 是明文同样走此路）；
    - 否则（已成功解过至少一层后失败，或原始字节不是合法 JSON）→ 400 `Invalid JSON body`（例如 `gzip, br` 实际只有 br 压缩：不剥头、不原样转发出矛盾头，直接拒绝）。
  - 全部层解码成功 → `encodingLied=false`；最终明文仍需通过严格 JSON 校验，否则 400。
- **重编码**（仅档 3 且 `encodingLied=false` 且有编码）：按声明列表**原顺序**（非逆序）依次 `zlib.*Sync` 压缩；`Content-Encoding` 头原样保留（含大小写/写法）；`identity` 层跳过。压缩参数用各编码默认值，输出字节不要求与原始一致。
- **头部与长度**：
  - 档 3 出站字节改变：先删除 `outboundHeaders` 中所有大小写不敏感的 `content-length` 键，再写唯一 `Content-Length: <最终出站字节数>`（先编码后算长度）。`Content-Encoding` 仅在 `encodingLied` 时删除（同样大小写不敏感删全部同名键）。
  - 档 2 未改字节：不改原始头部（除 `encodingLied` 时删 `Content-Encoding`）；原始 `Content-Length` 保持。
  - 档 1：不改任何头（除 `rewriteModel` 的 `Accept-Encoding`，见 §4）。
- 压缩请求体的 `bodyData`/上游字节以**最终出站 Buffer** 为准（先重编码后算长度）。
- `readBody` 的 100MB 限制计线上（解码前）字节；解码输出另受 ≤100MB 限制（两层都可能 413）。

### 4. Accept-Encoding 规则（C1–C3）

- **C1 不改**：Bun `node:http` 透传语义已实测正确；出站头构建与 `Accept-Encoding` 删除逻辑本身不改。
- **C2**：`Accept-Encoding` 删除条件仍为 `needsConversion || rewriteModel`，但必须用最终判定后的值（`requestedModel` 可能来自档 2 的扫描；`needsConversion` 可能在 mapping 决定后端后才定）。档 1 若 `responseModel: requested` 且 header 给了 `requestedModel`，`rewriteModel=true` → 仍删 `Accept-Encoding` 并改写响应。
- **C3 不改**：重复 `Accept-Encoding` 头只保留最后一个（既有行为，绕过需拼裸 socket）。

### 5. 抓包一致性（D1–D4）

**各侧 body 字段记录解码后明文（决策 3 A）**

- `requestBody`（客户端请求侧）：档 2/3 用已解码缓冲按 `CAPTURE_MAX_BODY` 截断后的文本；档 1 走抓包 tee，有 `Content-Encoding` 时旁路流式解码后收集。
- `responseBody`（上游响应侧）：`wireResTee`（流式出口）与 `captureBufferedBody`（缓冲出口）都按 `proxyRes.headers['content-encoding']` 解码后收集；SSE 压缩响应解码后即可正常组装/搜索。
- `clientResponseBody`（转换/改写后的客户端侧）：保持现状（该路径已删 `Accept-Encoding` 且响应由本服务生成，明文）。
- `upstreamRequestBody`（档 3）：存**改写/转换后的解码文本**（即编码前、上游解码后看到的 body）；档 3 压缩请求体时存重编码前的明文，非压缩时即出站字节文本。`upstreamRequestBodyBytes = Buffer.byteLength(upstreamRequestBody,'utf8')`（与其余侧同一口径，存文本字节数，非线上压缩字节数）。
- 档 1/2 不改 body：不写 `upstreamRequestBody`，`upstreamRequestBodyBytes=0`；注释写明「0/字段缺失 = 上游字节与客户端字节相同」。
- **model 元数据**：`modelRequested` / `modelFinal` 口径不变（`modelFinal` 取映射/转换后的最终 model 或 `detectedModel`）。档 1 不读 body，抓包开启时在 `finalizeCapture` 内对已收集的（解码后）`requestBody` 做一次提前停的顶层 model 扫描回填（仅抓包窗口内、不进入转发路径），找不到/被截断则维持 header/path 口径，避免快路径抓包丢模型名。

**抓包解码收集器**

- 通用旁路收集：源流（`req` / `proxyRes`）→ tee → 若有 `Content-Encoding` 走流式解压链（复用 §3 的编码表/逆序规则）→ 收集器。**旁路绝不反压主链路**：主转发继续 `pipe`；旁路超限/出错只停旁路。
- 上限（**设计裁定**）：`CAPTURE_MAX_BODY` 设正值时（不论该侧有无编码）按**解码后字节**计，上限 = `maxBody`；未设置/`-1` 时：无 `Content-Encoding`（或仅有 `identity`）的 body **不截断**（与既有「默认完整」语义一致），带需解码 `Content-Encoding` 的 body 才用硬上限 `MAX_BODY_SIZE`（100MB）防压缩炸弹。收满后继续计数不存内容（截断判据：总字节 > cap，与现有 `attachTee` 语义一致），超限时置 `*Truncated=true`；解压流达到硬上限时销毁旁路解压器避免炸弹（主链路不受影响）。
- 解压失败降级：旁路同时保留原始字节前缀作降级；解码成功丢弃原始前缀；失败则存原始字节（utf8）并写可选记录字段 `requestBodyDecodeError` / `responseBodyDecodeError`（字符串，放在 body 字段组之后；仅出错时出现；归档扫描器与 UI 不需要认识它）。
- 缓冲出口（`captureBufferedBody`、档 3 的请求体）：可直接 `zlib.*Sync` 解码（带 `maxOutputLength` 上限），失败同样降级原始 buffer 并记错误字段。
- `responseBodyBytes` / `requestBodyBytes` / `X-Capture-Bytes` 均为存文本的 UTF-8 字节数；`*Truncated` 为解码后内容是否被上限截断（降级存原始字节时按原始收集是否超限）。`X-Capture-Truncated` 语义不变。
- `upstreamRequestBody` 不套 `CAPTURE_MAX_BODY`（保持现有「上游请求侧恒不截断」契约）。

**D4 文档内存上界口径**

- README（中英）重写内存上界段：快路径不再缓冲请求体；只有档 2/3 缓冲请求体（≤`MAX_BODY_SIZE` 100MB，压缩体另含解码/重编码临时副本）；抓包四侧 body 与 `CAPTURE_MAX_BODY` 的关系保持既有公式（仅在设正值时成立），并加抓包解码后上限说明。

### 6. 文档与配置（F1–F3）

- `README.md` / `README.en.md` 新增「请求体处理与 Content-Encoding/Accept-Encoding」一节：三档行为矩阵、快路径语义翻转（非法 JSON/超限透传）、压缩体解码→处理→重压、谎报编码处理、错误语义（哪些路径还有 400/413）。
- 抓包段更新：各侧 body 记录解码后明文、解码上限/硬上限、解压失败降级与错误字段；删除/订正「原文：抓到的原始字节（所见即所抓）」类表述（压缩响应现在记录明文；响应头仍保留原始 `content-encoding`）。
- **不新增 env key**；`impersonator.env.example` 同步 `CAPTURE_MAX_BODY` 说明「截断的是解码后文本」。
- 历史 spec/plan 文档不改。

## 测试策略（E1–E6）

先做 `E1`（请求侧字节保真测试）作为后续所有改动的兜底，再动 `A` 段代码。

- **E1（先行）**：`tests/integration/proxy-api-integration.test.js` 的逐字节相同用例：夹具换成非规范格式（如 `{"z":1,  "a" : 2,\n"nested":{"k":"v"}}`），并反向断言夹具确实会被 `JSON.stringify(JSON.parse(body))` 改变；断言上游收到与入站逐字节相同。
- **E2/E3 语义翻转**（`proxy-api-integration.test.js` 与 `proxy-function-integration.test.js` 两处现有用例都要改）：快路径端点非法 JSON 透传上游、超 100MB 不 413（或换用有解析需求的端点断言 400/413 仍成立：有 mappings / `responseModel: requested` / 转换端点）。超 100MB 的透传用例避免把 100MB 灌给 echo mock 造成慢测（可用能早回/丢弃 body 的上游或只测「不正由网关 413」）。
- **E4**：既有 AE 用例保留；补「快路径保留 `Accept-Encoding` 到上游」用例（现有只覆盖缓冲路径与删 AE 的转换/改写路径）。
- **E5 新增压缩矩阵**：gzip / deflate / br / zstd × 直连(快路径) / 直连(mapping 档 2 未改) / 改写(target_model) / 转换 × 真压缩体 / 谎报头：
  - 快路径/档 2 未改：上游收到与客户端**完全相同**的压缩字节与 `Content-Encoding`/`Content-Length`；
  - 档 3 改写/转换：上游收到压缩体，解压后 contents 符合预期（model 改写只改字段、其余字节/空白保留；转换仍为 OpenAI 形态），`Content-Encoding` 保留、`Content-Length` = 出站压缩字节数；
  - 谎报头：需要解析的路径按明文处理并剥掉 `Content-Encoding`，上游收到未声明编码的正确 body；
  - 解压输出超 100MB → 413；坏压缩数据 → 400。
- **E6 请求侧字节保真**：快路径保留非规范空白/键序；档 2 未改原样透传；档 3a splice 只动 model 字段值（前后空白/其他字段字节不变）；压缩体未改路径原始压缩字节一致。
- **抓包测试**：压缩响应（gzip/zstd 等）抓包 `responseBody` 为解码明文、可搜索/可组装 SSE、`responseBodyBytes`/截断标记正确；`CAPTURE_MAX_BODY=1024` 时按解码后字节截断；解码失败降级原始字节并带 `*DecodeError`；档 3 直连改写/转换的 `upstreamRequestBody` 落盘、档 1/2 不落该字段且 `upstreamRequestBodyBytes=0`；快路径抓包 `modelRequested/modelFinal` 回填仍正确（更新/保留 `capture-function-integration.test.js:286` 等断言）。
- 既有受影响测试：`capture-api-integration` 等依赖模型名的用例按新口径调整或保持通过（有回填则不丢）；`admin-integration` 的转换抓包断言保持。
- 新增单元测试：编码链表解码/重编码（含多编码逆序、魔数谎报、上限、错误）、顶层 model 扫描与 splice（多/非字符串/重复键回退）、快路径/档 2/档 3 判定；编码 helper 应做成可单测的纯函数，便于 TDD。

## 不在本次范围 / 已知限制

- 档 1 快路径不检查 body，因此谎报 `Content-Encoding` 在档 1 会原样透传（忠实透传语义；只在需要解析的档 2/3 才纠正）。
- `clientResponseBody` 不做解码（转换/改写路径本已删除 `Accept-Encoding` 且响应由本服务生成）。
- 压缩重编码后的字节不保证与客户端原始压缩字节一致（用默认压缩参数即可）。
- `upstreamRequestBody` 不截断、抓包解码超限只影响抓包记录，不影响代理转发。
- 抓包解码在抓包窗口内多一次解压 CPU；窗口关闭时零开销。
- 抓包 `*DecodeError` 字段仅落盘/详情可见，不新增 UI 展示（本期不改前端）。

## Builder check 后的设计裁定（我的决定，供复核）

1. **默认 `-1` 的抓包收集**：未压缩 body 继续不截断；只有带需解码 `Content-Encoding` 的 body 在解码上套 100MB 硬上限（防解压炸弹，不破坏「默认完整」）。
2. **档 2/3 的 JSON 合法性**：要与 `JSON.parse` 的接受集一致（`json-scan` 默认宽松，不能直接当判据）；给扫描器加可选严格校验入口，档 2 不得改用整份 `JSON.parse` 做校验。
3. **多层 `Content-Encoding` 部分谎报**：已解过至少一层后失败 → 400；只有整条链一层都没解成且原始字节通过严格 JSON 校验，才按整条谎报处理（剥整个 `Content-Encoding` 头）。

## 建议实现顺序（供计划拆分）

1. E1 请求侧字节保真测试（先行兜底）
2. A 段：三档判定、json-scan model 扫描、档 2 原字节转发、档 3a splice / 3b 转换、发送分支
3. B 段：Content-Encoding 解码/重编码、谎报、上限、头部与长度
4. E2–E6 与抓包测试补齐
5. D 段：抓包解码收集器、`upstreamRequestBody`、model 回填、错误字段
6. F 段：README 中英 + env 示例、内存上界口径
