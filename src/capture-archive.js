// capture-archive.js
// 归档只读检索模块（服务端专用；不进浏览器共享目录）。
//
// 职责：把落盘的 zstd 抓包文件扫成"记录元数据索引"，供归档 API 与归档页使用：
//   1. 文件枚举（listCaptureFiles）：只读列 capture-*.zst，标出活动文件；
//   2. 扫描器（openArchive）：异步分片解压，逐行抽出轻量元数据（绝不带 body）；
//   3. 索引缓存：按「文件路径|字节数|mtimeMs|索引上限」缓存，LRU 上限 8 个文件；
//      缓存只存文件派生量——state 按每次调用现算（活动文件滚动后不得挂"正在写入"）。
//   4. 环形缓冲：每个文件留**最近访问**的 64 条记录原文（明文总量上限 16MB，FIFO 丢最旧）；
//      取整行记录（getArchiveRecord）先查缓冲（秒回），未命中才重扫定位到该行。
//   5. 关键词搜索（searchArchive）：全量异步分片扫盘，按侧别在 body 里做大小写不敏感的
//      子串匹配，命中条目带行号与上下文片段。
//
// 硬约束（spec §7.2）：
//   - 只读消费者：路径解析用 capture.resolveCaptureDirPath（纯路径版，绝不 mkdir）；
//   - 未收尾的抓包文件在盘上是 0 字节（压缩器从不 flush）→ 读不出内容；
//     文件级状态三态：ok / active / unreadable；
//   - 扫描不得阻塞事件循环：每 200 行或累计 256KB 让出一次（await setImmediate）——
//     100MB 压缩文件解开是 0.5–1.5GB 的 JSON 行，同步扫会整体卡死代理主链路与在途 SSE 流。
//   - 索引抽取不得整行 JSON.parse：元数据前缀快路径优先，字段取不到才回退整行 parse。
//     （getArchiveRecord 是例外：它要的就是整条记录，且一次只解析一行。）

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { resolveCaptureDirPath, fileDateOf, makeName } = require('./capture');

const fsp = fs.promises;

// 让出事件循环一次（扫描/重扫分片用）
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

// 分片节奏：每 200 行或每累计 256KB 让出一次
const SLICE_LINES = 200;
const SLICE_BYTES = 256 * 1024;

// 单文件索引条目上限（超出只索引前 N 条并标 truncated）
const MAX_INDEX_ENTRIES = 500000;

// 生效的索引条目上限（非法值回落默认）；进缓存键——不同上限的结果不可互串
function effectiveCap(opts) {
    const n = opts && opts.maxIndexEntries;
    return Number.isInteger(n) && n > 0 ? n : MAX_INDEX_ENTRIES;
}

// 索引缓存 LRU 上限（文件数）
const CACHE_MAX_FILES = 8;

// 归档只认这一种文件名（与路由层白名单一致）：杜绝路径穿越
const CAPTURE_NAME_RE = /^capture-\d{8}-\d{3,}\.zst$/;

// ---------------------------------------------------------------------------
// 索引缓存
// ---------------------------------------------------------------------------

// 键 = 文件路径|字节数|mtimeMs|索引上限（文件变了自动失效；上限不同结果不同，不得互串）。
// 键里带目录：不同目录下的同名文件不得互串（多目录并存时索引会张冠李戴）。
// 缓存只存文件派生量（entries/total/indexed/badLines/truncated/scanMs/produced/error）——
// state 按每次调用的 isActiveFile 现算，见 stateOf。
const indexCache = new Map();

// 同文件并发扫描去重：第二个请求等第一个的同一个 Promise，不重复扫（省 CPU）
const inflight = new Map();

// LRU 取：命中即移到最新
function cacheGet(key) {
    if (!indexCache.has(key)) return null;
    const hit = indexCache.get(key);
    indexCache.delete(key);
    indexCache.set(key, hit);
    return hit;
}

// LRU 存：超上限逐出最旧
function cacheSet(key, value) {
    indexCache.delete(key);
    indexCache.set(key, value);
    while (indexCache.size > CACHE_MAX_FILES) {
        const oldest = indexCache.keys().next().value;
        indexCache.delete(oldest);
    }
}

// ---------------------------------------------------------------------------
// 元数据抽取
// ---------------------------------------------------------------------------

// 归档条目字段（轻量元数据：绝不携带 header 数组与 body 全文）
const ENTRY_FIELDS = [
    't', 'id', 'method', 'path', 'endpoint', 'backend', 'resolvedAliasTarget',
    'modelRequested', 'modelFinal', 'status', 'protocolConverted', 'stream', 'durationMs',
    'requestBodyBytes', 'responseBodyBytes', 'upstreamRequestBodyBytes', 'clientResponseBodyBytes',
    'requestBodyTruncated', 'responseBodyTruncated', 'clientResponseBodyTruncated',
];

// 快路径必须取到的字段（缺任一 → 回退整行 parse）：元数据段 + header 数组。
// 快路径是优化不是前提：字段取不到就走全量 parse，不得静默给出缺字段的记录。
// 注意：clientResponseBodyTruncated 刻意不在此列——它只在转换/改写记录里有（直连未改写
// 的记录没有客户端侧），列入必取字段会让直连记录全部退化成整行 parse（快路径白做）。
const FAST_REQUIRED = [
    't', 'id', 'method', 'path', 'endpoint', 'backend',
    'modelRequested', 'modelFinal', 'status', 'protocolConverted', 'stream', 'durationMs',
    'requestBodyTruncated', 'responseBodyTruncated',
    'requestBodyBytes', 'responseBodyBytes', 'upstreamRequestBodyBytes',
    'requestHeaders', 'responseHeaders',
];

// body 字段组的起始键：记录字面量里 body 恒在 header 数组之后。
// 未转义的 `,"requestBody":` 只可能出现在键位置——body 是 JSON 字符串，其内部引号被
// 转义成 \"，与本 needle 不匹配。
const BODY_KEY_NEEDLES = [',"requestBody":', ',"responseBody":'];

// 行内 body 起点（找不到 → 无快路径，整行 parse）
function findBodyCut(line) {
    let cut = -1;
    for (const needle of BODY_KEY_NEEDLES) {
        const i = line.indexOf(needle);
        if (i >= 0 && (cut < 0 || i < cut)) cut = i;
    }
    return cut;
}

/**
 * 从已扫出的 body 键位置推出 body 字段组的起点（切点）——**必须与 findBodyCut 同口径**。
 *
 * 同口径的要点：只认 BODY_KEY_NEEDLES 里的两个键（requestBody / responseBody），
 * 且切点取**首个** needle 的位置（不是四侧里最靠前的）——clientResponseBody /
 * upstreamRequestBody 出现在更前面时，findBodyCut 不会把它们当切点，这里也不能。
 * 否则快路径判定会与扫描器漂移 → 同一行"列表里算有效、搜索里算坏"。
 */
function bodyCutFromPositions(text, positions) {
    let cut = -1;
    for (const needle of BODY_KEY_NEEDLES) {
        // needle 形如 ,"requestBody": → 取其键名部分去 positions 里查
        const key = needle.slice(2, -2);   // 去掉首尾的 , 与 " : → requestBody
        const poss = positions.get(key);
        if (!poss || poss.length === 0) continue;
        // findBodyCut 的 needle 是「逗号 + 引号」**紧邻**（键前有空白就匹配不上）；
        // 而 positions 的键位允许键前有空白 → 这里必须逐个候选回退到「逗号紧邻引号」
        // 的那个，否则口径会与 findBodyCut 相反（键前有空白时一个找得到、一个找不到）。
        for (const pos of poss) {
            const at = pos.keyStart - 1;    // 键位前一格
            if (at >= 0 && text[at] === ',') {
                if (cut < 0 || at < cut) cut = at;
                break;                      // 首个「逗号紧邻引号」的候选即 findBodyCut 会匹配的那个
            }
        }
    }
    return cut;
}

/**
 * 一次扫出**全部四侧** body 键的位置（Map<key, positions[]>）。
 *
 * 搜索路径此前要把同一份 body 键位置扫两遍：inspectRow 的快路径经 fastParse →
 * findBodyCut 扫一遍找切点，之后每侧又各扫一遍（4 侧 → 4 遍）。
 * 实测 20000 行：body 键定位 60ms > 快路径前缀 parse 52ms——纯重复劳动。
 * 这里一次扫完给两处复用。
 *
 * positions 元素 { keyStart, valueStart }
 * （键前跳过空白后须紧邻 '{' 或 ','，避免命中 body 字符串内部的同名键）。
 */
function findAllBodyKeyPositions(text) {
    const out = new Map();
    for (const key of Object.values(SIDE_BODY_KEY)) {
        const needle = `"${key}":`;
        let from = 0;
        for (;;) {
            const at = text.indexOf(needle, from);
            if (at < 0) break;
            from = at + needle.length;
            let p = at - 1;
            while (p >= 0 && (text[p] === ' ' || text[p] === '\t')) p -= 1;
            if (p < 0 || (text[p] !== '{' && text[p] !== ',')) continue;
            let arr = out.get(key);
            if (!arr) { arr = []; out.set(key, arr); }
            arr.push({ keyStart: at, valueStart: at + needle.length });
        }
    }
    return out;
}

/**
 * 元数据前缀快路径：只解析「元数据 + header 数组」这段有界前缀，body 一字节不碰。
 * 切点取 body 字段组起点之前——比切在 `,"requestHeaders"` 之前多带三个 header 数组
 * （几 KB），换来 content-type 也取得到；body 仍完全不解析。
 * 取不到所需字段 → 返回 null，由调用方回退整行 parse。
 */
function fastParse(line, positions) {
    const cut = positions ? bodyCutFromPositions(line, positions) : findBodyCut(line);
    if (cut < 0) return null;
    let obj;
    try { obj = JSON.parse(line.slice(0, cut) + '}'); } catch { return null; }
    for (const k of FAST_REQUIRED) {
        if (!Object.prototype.hasOwnProperty.call(obj, k)) return null;
    }
    return obj;
}

// 整行 parse（快路径不可用时的回退路径）
function fullParse(line) {
    try { return JSON.parse(line); } catch { return null; }
}

// 从扁平 header 数组 [k,v,k,v,...] 取 content-type（键名大小写不敏感）；无则 undefined
function contentTypeOf(headers) {
    if (!Array.isArray(headers)) return undefined;
    for (let i = 0; i + 1 < headers.length; i += 2) {
        if (String(headers[i]).toLowerCase() === 'content-type') {
            const v = headers[i + 1];
            return v === null || v === undefined ? undefined : String(v);
        }
    }
    return undefined;
}

// 记录 → 归档条目（轻量投影）
function buildEntry(rec, line) {
    const entry = { line };
    for (const k of ENTRY_FIELDS) if (rec[k] !== undefined) entry[k] = rec[k];
    // content-type 三项恒在（无值写 null，不缺省）——前端只处理一种空值形态
    const resCt = contentTypeOf(rec.responseHeaders);
    entry.requestContentType = contentTypeOf(rec.requestHeaders) ?? null;
    entry.responseContentType = resCt ?? null;
    // 客户端侧 content-type：记录格式里没有 clientResponseHeaders（客户端 header 未抓），
    // 取上游 responseHeaders 作近似（客户端收到的响应类型与上游一致，除改写外）
    entry.clientResponseContentType = contentTypeOf(rec.clientResponseHeaders) ?? resCt ?? null;
    return entry;
}

/**
 * 一行记录 → 解析结果（**"这行算不算数"的唯一定义处**）。
 *
 *   preferFull=false（扫描器用）：快路径优先——只解析元数据前缀，body 一字节不碰。
 *   preferFull=true（取行用）：整行优先——要的是完整记录（含 body）；
 *     整行残缺（被截断）时退回快路径，与列表条目同源：
 *     宁可少几个字段，也不得"列表里有一行、点开却是 404"。
 *
 * 两条路径的**接受口径相同**：fast/full 任一路解析成功即算有效记录。
 * （T15 字段序下快路径会成功而整行可能残缺——口径不统一就会出现上述 404。）
 */
function parseRecord(text, preferFull) {
    if (preferFull) {
        const full = fullParse(text);
        if (full) return full;
        return fastParse(text);
    }
    const fast = fastParse(text);
    if (fast) return fast;
    return fullParse(text);
}

// 一行文本 → 归档条目；两路 parse 都失败返回 null（计坏行）
function parseLine(text, line) {
    const rec = parseRecord(text, false);
    return rec ? buildEntry(rec, line) : null;
}

// ---------------------------------------------------------------------------
// 文件枚举
// ---------------------------------------------------------------------------

// 文件名里的序号（数字）：capture-<day>-<seq>.zst
function seqOf(name, day) {
    const text = name.slice(`capture-${day}-`.length, name.length - '.zst'.length);
    const n = Number.parseInt(text, 10);
    return Number.isFinite(n) ? n : 0;
}

/**
 * 列出归档目录里的抓包文件：只读 stat，绝不建目录。
 * opts = { isActiveFile(name) }；按日期倒序、同日 seq 升序。
 * 目录不存在（还没落过盘）返回空列表——只读侧不创建目录。
 */
async function listCaptureFiles(dir, opts = {}) {
    const o = opts || {};
    const isActiveFile = typeof o.isActiveFile === 'function' ? o.isActiveFile : () => false;
    let names;
    try {
        names = await fsp.readdir(dir);
    } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
        throw e;
    }
    const out = [];
    for (const name of names) {
        const day = fileDateOf(name);
        if (!day || !name.endsWith('.zst')) continue;  // 只列 capture-*.zst
        let st;
        try { st = await fsp.stat(path.join(dir, name)); }
        catch { continue; }                             // 并发删除：跳过
        if (!st.isFile()) continue;
        out.push({
            name,
            bytes: st.size,
            mtimeMs: st.mtimeMs,
            day,
            seq: seqOf(name, day),
            active: !!isActiveFile(name),
        });
    }
    // 日期倒序、同日 seq 升序
    out.sort((a, b) => (a.day === b.day ? a.seq - b.seq : (a.day < b.day ? 1 : -1)));
    return out;
}

// ---------------------------------------------------------------------------
// 行切分（扫描器与重扫共用同一实现）
// ---------------------------------------------------------------------------

/**
 * 流式解压抓包文件 → 逐物理行切分 → 逐行回调。
 *
 * 行号口径（**扫描与重扫共用本函数**，两边必须一致，否则"按行号取记录"会取错行）：
 *   每个以 '\n'(0x0A) 结尾的段都占一个号（空行也占号）；
 *   末尾无换行的残余段只有非空白才占号。
 *
 * onLine(no, buf, residual)：no = 物理行号（从 1 起），buf = 该行原始字节（不含换行符），
 * residual = true 表示末尾无换行的残余段。返回 false 即停止（不再解压后续内容）。
 *
 * 按字节切分是安全的：UTF-8 多字节序列里不会出现 0x0A，切分点不会把一个字符劈成两半；
 * 跨 chunk 的行由字节拼接兜住（等价于旧的 StringDecoder 跨块拼接，但解码只发生在
 * 真正要读的那一行）。
 *
 * 分片让出：每 SLICE_LINES 行或每累计 SLICE_BYTES 产出字节让出一次事件循环，
 * 扫描与重扫共用同一节奏（都不得整体阻塞代理主链路）。
 *
 * stats = { produced, error }：回填解压产出字节数与流错误（自身缺陷不吞，交调用方抛）。
 *
 * 截断检测（运行时无关）：解码器对截断帧的表现因运行时而异（bun ≤1.4.x 不报错
 * 甚至静默不产出；Node 与 bun ≥1.5 报 Z_BUF_ERROR），故不能只靠解码器报错判损坏——
 * 本函数另行按「写侧每条记录都以 '\n' 结尾」这一不变量检出截断，检出的截断同样经
 * stats.error 带出去（见函数末尾）。
 */
async function forEachLine(filePath, stats, onLine, onSlice) {
    const rs = fs.createReadStream(filePath);
    const zstd = zlib.createZstdDecompress();
    let streamError = null;
    // pipe 不转发源流错误：读盘出错必须显式砸掉解压流，否则 for await 永久悬挂
    rs.on('error', (e) => { if (!streamError) streamError = e; zstd.destroy(e); });
    zstd.on('error', (e) => { if (!streamError) streamError = e; });
    rs.pipe(zstd);

    let no = 0;            // 物理行号（从 1 起）
    let parts = [];        // 跨 chunk 的行片段（字节）
    let partsLen = 0;
    let produced = 0;      // 解压产出字节数
    let linesSinceYield = 0;
    let bytesSinceYield = 0;

    try {
        for await (const chunk of zstd) {
            produced += chunk.length;
            stats.produced = produced;
            let start = 0;
            let idx;
            while ((idx = chunk.indexOf(0x0A, start)) !== -1) {
                no += 1;
                const piece = chunk.subarray(start, idx);
                let buf;
                if (partsLen) {
                    // 行跨 chunk：字节拼接（只拼这一行，不牵动别的行）
                    parts.push(piece);
                    buf = Buffer.concat(parts, partsLen + piece.length);
                    parts = [];
                    partsLen = 0;
                } else {
                    buf = piece;
                }
                // 回调叫停（搜索达上限早停、重扫命中即停）→ **提前退出不参与截断判定**：
                // 没读到 EOF 就无从判断文件是否被截断（早停是正常路径，不能当成坏归档）。
                if (onLine(no, buf, false) === false) return;
                linesSinceYield += 1;
                if (linesSinceYield >= SLICE_LINES) {
                    linesSinceYield = 0;
                    bytesSinceYield = produced;
                    if (onSlice) onSlice(no, produced);
                    await yieldToLoop();
                }
                start = idx + 1;
            }
            if (start < chunk.length) {
                parts.push(chunk.subarray(start));
                partsLen += chunk.length - start;
            }
            if (produced - bytesSinceYield >= SLICE_BYTES) {
                bytesSinceYield = produced;
                if (onSlice) onSlice(no, produced);
                await yieldToLoop();
            }
        }
        // 末尾无换行的残余段（末行可能没有结尾换行）：非空白才算一行
        // tailIsLine 与「算不算一行」同口径：纯空白的残余段不算一行，也不判截断
        // （否则会出现"不算一行却报末条记录未收尾"的自相矛盾）。
        let tailIsLine = false;
        if (partsLen) {
            const buf = Buffer.concat(parts, partsLen);
            parts = [];
            partsLen = 0;
            if (buf.toString('utf8').trim()) {
                tailIsLine = true;
                no += 1;
                // 条数超上限（scanFile 的 cap 命中）时回调叫停 → **提前退出不参与截断
                // 判定**：没读到 EOF 就无从判断文件是否被截断（"记录数超上限的截断归档"
                // 在 bun 下仍会判 ok——默认上限 50 万，只有小上限/超大文件才可见）。
                if (onLine(no, buf, true) === false) return;
            }
        }
        // EOF 仍有残余（末条记录没有换行结尾）→ 文件被截断。
        // 不能只靠解码器报错判损坏：bun ≤1.4.x 的 zstd 解码器对截断帧**从不报错**
        // （Node 与 bun ≥1.5 会报 Z_BUF_ERROR），且有两种表现（实测）：
        //   - 单块小帧：什么都不吐 → 产出 0 → 靠 stateOf 的 produced===0 兜底判成
        //     unreadable，但没有任何原因，且 searchArchive 不抛错、静默返回空结果；
        //   - 多块/大帧：只吐解得完的那些块 → 产出 > 0 → 才会被判成 ok，坏内容静默通过。
        //     （单一大帧截到一半同样吐部分内容——4MB 单帧实测；不限多块帧。）
        // 写侧每条记录都以 '\n' 结尾（src/capture.js），故「EOF 有残余」是运行时无关的
        // 截断判据（多块形态靠它；单块形态产出为空，由下面那条判据兜住）。
        //
        // 注意「仍在写」也会落到这条：zstd 压缩器在 end() 之前就会往盘上写（实测约
        // 128KB 输入后盘上已有字节）→ 活动文件的压缩帧是半个，末条记录自然没有结尾
        // 换行。故文案不把成因说成"被截断"这一种。
        //
        // 错误挂 streamError 而不是 stats.error：finally 块里的
        // `stats.error = streamError` 会覆盖 stats.error。
        if (tailIsLine && !streamError) {
            streamError = new Error('抓包文件末尾不完整：末条记录未收尾（可能被截断，或抓包仍在写入）');
        }
        // 另一种形态：源文件非空，但解压产出为空且解码器没报错。
        // bun ≤1.4.x 的 zstd 解码器对截断帧**从不报错**：单块小帧时它**什么都不吐**
        // （产出 0、无报错，实测）——本条判据抓的就是这一种；多块/大帧归判据一（EOF 有残余）管。
        // 产出为空 → 帧没解完 → 判坏（stateOf 本就会因 produced===0 判 unreadable，
        // 但没有原因就说不清坏在哪）。
        // **不预设成因**：源文件非空 + 产出为空有多种可能——压缩帧被截断、帧尚未收尾
        // （文件仍在写入）、或合法的空归档（写侧 openFile 建了文件但首条记录被写队列
        // 挤掉 → 落下一个内容为空但结构完整的 zstd 帧）。故文案只列可能性、不认定
        // 是哪一种。
        // 源文件本身为空（抓包刚起步、盘上还没有字节时）不算坏：那种情形由
        // stateOf 的 produced===0 判 unreadable，不给"坏"的理由。
        // rs.bytesRead = 从盘上实读的字节数（Node/bun 都有该属性）。
        if (!streamError && produced === 0 && rs.bytesRead > 0) {
            streamError = new Error('抓包文件解压没有产出：压缩帧可能未收尾或被截断，或文件仍在写入，或归档里没有记录');
        }
    } catch (e) {
        if (!streamError) throw e;   // 非流错误（自身缺陷）→ 不吞
    } finally {
        // bun ≥1.5（与 Node 同口径）的 zstd 解码器对空输入也报 Z_BUF_ERROR（bun ≤1.4.x 不报）。
        // 0 字节源文件是「抓包尚未收尾」的正常形态（压缩器从不 flush），不是损坏：清掉该
        // 错误，交由 stateOf 的 produced===0 判 unreadable（hasError 保持 false，上层据此
        // 区分「未收尾」与「可能已损坏」）。非空源的 Z_BUF_ERROR 是帧不完整的真实错误，保留。
        if (streamError && streamError.code === 'Z_BUF_ERROR' && rs.bytesRead === 0) streamError = null;
        stats.error = streamError;   // 流错误交调用方判定（解压/读盘失败）
        // 提前退出（回调叫停）时关掉流：文件句柄不得泄漏
        rs.destroy();
        zstd.destroy();
    }
}

// ---------------------------------------------------------------------------
// 环形缓冲（记录原文 → 详情秒回）
// ---------------------------------------------------------------------------

// 每个文件保留**最近访问**的记录条数（超出按 FIFO 丢最旧）。
// 注意：口径是"最近访问"而非"最近扫到"——重扫写回一条旧行也算一次访问，
// 会把该行顶到 FIFO 队尾（等于按访问序保留，见 ringPush）。
const RING_MAX_LINES = 64;
// 环形缓冲的明文总字节上限（body 明文只在进程内存暂存，超限按 FIFO 丢最旧）。
// 记账用原始 UTF-8 字节数；V8 里只要字符串含一个非 Latin-1 字符就整串按双字节存，
// 故实际内存占用最坏约为记账值的 2 倍（16MB 记账 → 有效上限约 32MB）。
const RING_MAX_BYTES = 16 * 1024 * 1024;
// 同时保留缓冲的文件数上限（LRU）——归档文件天天滚动，缓冲不得无限增长
const RING_MAX_FILES = 8;

// 键 = 文件路径；值 = { version, lines: [{ line, text, bytes }], index: Set<line>, bytes, seq }
// version = "字节数|mtimeMs"：文件被改写后旧原文整份作废（不得返回旧内容）。
// 键不带版本、版本另存字段，是为了让"同一路径换了内容"直接覆盖旧缓冲，
// 而不是在 Map 里留两份同路径的缓冲（旧那份永远占着内存）。
// index：行号集合（去重 O(1)——扫描时每条记录都推一次，线性找会拖慢扫描）。
// seq：最近使用序号（LRU 判定用；不做每行一次的 Map 删插，扫描才不卡）。
const ringBuffers = new Map();
// 全部缓冲当前占用的明文字节数（全局上限核算）
let ringTotalBytes = 0;
// 单调递增的使用序号（LRU）
let ringSeq = 0;

// 文件版本串（与索引缓存同口径：文件一改即换版本）
function versionOf(st) {
    return `${st.size}|${st.mtimeMs}`;
}

/**
 * 行号/记录 id 归一：只接受**有限正整数**。
 * 数字字符串（查询串形态 '3'）先归一为数字；true、数组、对象等一律拒绝——
 * 否则 Number(true) === 1 会静默选中第 1 行。
 * 不合法 → null（调用方按"不存在"处理）。
 */
function toPositiveInt(v) {
    if (typeof v === 'number') {
        return Number.isSafeInteger(v) && v > 0 ? v : null;
    }
    if (typeof v === 'string') {
        const t = v.trim();
        if (!/^\d+$/.test(t)) return null;
        const n = Number(t);
        return Number.isSafeInteger(n) && n > 0 ? n : null;
    }
    return null;
}

// 取某行的原文（版本不符视为未命中——文件已改写）
function ringLookup(filePath, version, line) {
    const buf = ringBuffers.get(filePath);
    if (!buf || buf.version !== version) return null;
    for (const it of buf.lines) if (it.line === line) return it.text;
    return null;
}

// 最久未用的缓冲键（seq 最小者）
function oldestRingKey() {
    let bestKey = null;
    let bestSeq = Infinity;
    for (const [k, v] of ringBuffers) {
        if (v.seq < bestSeq) { bestSeq = v.seq; bestKey = k; }
    }
    return bestKey;
}

// 写入一条记录原文（同一行号只留一份；超条数/字节上限按 FIFO 丢最旧）。
// 写入即算一次**访问**：该行被顶到 FIFO 队尾——缓冲实质是"最近访问的 N 条"。
function ringPush(filePath, version, line, text, bytes) {
    let buf = ringBuffers.get(filePath);
    if (!buf || buf.version !== version) {
        // 文件换了版本：旧原文整份作废
        if (buf) ringTotalBytes -= buf.bytes;
        buf = { version, lines: [], index: new Set(), bytes: 0, seq: 0 };
        ringBuffers.set(filePath, buf);
    }
    buf.seq = ++ringSeq;
    const at = buf.index.has(line) ? buf.lines.findIndex((it) => it.line === line) : -1;
    if (at >= 0) {
        // 同一行再推一次（重扫写回）：原地换内容，不动 FIFO 次序
        const old = buf.lines[at];
        buf.bytes += bytes - old.bytes;
        ringTotalBytes += bytes - old.bytes;
        old.text = text;
        old.bytes = bytes;
    } else {
        buf.index.add(line);
        buf.lines.push({ line, text, bytes });
        buf.bytes += bytes;
        ringTotalBytes += bytes;
    }
    // 单文件条数上限：FIFO 丢最旧
    while (buf.lines.length > RING_MAX_LINES) {
        const old = buf.lines.shift();
        buf.index.delete(old.line);
        buf.bytes -= old.bytes;
        ringTotalBytes -= old.bytes;
    }
    // 全局明文上限：先丢最久未用文件里的最旧行
    while (ringTotalBytes > RING_MAX_BYTES && ringBuffers.size > 0) {
        const key = oldestRingKey();
        if (key === null) break;
        const oldest = ringBuffers.get(key);
        const dropped = oldest.lines.shift();
        if (!dropped) {
            ringTotalBytes -= oldest.bytes;
            ringBuffers.delete(key);
            continue;
        }
        oldest.index.delete(dropped.line);
        oldest.bytes -= dropped.bytes;
        ringTotalBytes -= dropped.bytes;
        if (!oldest.lines.length) ringBuffers.delete(key);
    }
    // 文件数上限：逐出最久未用的整份缓冲
    while (ringBuffers.size > RING_MAX_FILES) {
        const key = oldestRingKey();
        if (key === null) break;
        ringTotalBytes -= ringBuffers.get(key).bytes;
        ringBuffers.delete(key);
    }
}

// ---------------------------------------------------------------------------
// 扫描器
// ---------------------------------------------------------------------------

/**
 * 扫描单文件：流式解压 → 逐行切分 → 抽轻量元数据。
 * 异步分片推进（每 200 行 / 256KB 让出事件循环一次），不阻塞代理主链路。
 *
 * 返回**文件派生量**（不含 state）：{ name, entries, total, indexed, badLines,
 * truncated, scanMs, produced, error }。
 * state 不在这里算——活动文件会随滚动收尾而变化，固化进缓存会长期挂"正在写入"。
 *
 * ring 非空（{ path, version }）时把记录原文入环形缓冲：详情页点开最近若干条时可秒回。
 */
async function scanFile(filePath, name, cap, onProgress, ring) {
    const started = Date.now();
    const entries = [];
    // id → 行号映射：随索引一起建、一起缓存。
    // 否则每个走磁盘回落的 /body 请求都要在线性扫 50 万条 entries（数毫秒/次）。
    const idMap = new Map();
    let badLines = 0;
    let truncated = false;
    let lineNo = 0;
    const stats = { produced: 0, error: null };

    const onLine = (no, buf, residual) => {
        if (residual) {
            // 末尾无换行的残余行：行号照计，超上限则截断且不入库
            lineNo = no;
            if (entries.length >= cap) { truncated = true; return false; }
        } else {
            // 上限判断前移到"取下一行之前"：恰好 N 条时循环自然结束，
            // truncated 保持 false（未截断不得误报截断）
            if (entries.length >= cap) { truncated = true; return false; }
            lineNo = no;
        }
        const text = buf.toString('utf8');
        if (text.trim()) {
            const entry = parseLine(text, no);
            if (entry) {
                entries.push(entry);
                // id 重复（同一文件里 id 应唯一）：后出现的覆盖先出现的，
                // 与线性扫 findLineById 的"首个命中"口径相反——但 id 唯一是写入侧的不变量，
                // 重复只可能来自损坏的文件；此处取**后出现**的，与"最后写入者为准"一致。
                if (entry.id !== null && entry.id !== undefined) idMap.set(Number(entry.id), no);
                // 记录原文入环形缓冲：详情页点开最近若干条时可秒回（不必重扫）
                if (ring) ringPush(ring.path, ring.version, no, text, buf.length);
            } else {
                badLines += 1;
            }
        }
        return undefined;
    };

    const onSlice = (no, bytes) => {
        if (onProgress) onProgress({ lines: no, entries: entries.length, bytes });
    };

    await forEachLine(filePath, stats, onLine, onSlice);

    return {
        name,
        entries,
        idMap,                       // id → 行号（随索引缓存，零额外建索引成本）
        total: lineNo,               // 扫描到的总行数（含坏行；被上限截断时只到截断处）
        indexed: entries.length,     // 实际入库的记录数
        badLines,
        truncated,
        scanMs: Date.now() - started,
        produced: stats.produced,    // 解压产出字节数（判 unreadable 用）
        // 出错与否**不靠错误消息文本判定**：message 可能为空串（如自定义 Error('')），
        // 空串会让 `if (scan.error)` 变假值 → 损坏文件被判成 ok（stateOf 用它）。
        hasError: !!stats.error,     // 布尔事实：有流错误或检出截断
        error: stats.error ? stats.error.message : undefined,  // 解压/读盘/截断错误原因（可能为空串）
    };
}

// 返回副本：调用方重排/过滤返回的 entries 不会污染缓存。
//
// entries **不复制但冻结**：原实现每次都 slice() 一份（模块上限 50 万条 → 数 MB
// 分配/请求，而 /archive 每次请求都要来一次）。调用方对 entries 只有读（过滤产出
// 新数组），所以共享同一份是安全的；冻结数组把「误原地改」从"静默污染缓存"
// 升级成"立刻抛 TypeError"——比复制更早暴露问题。
// （条目对象本身不冻结：它们本来就是「约定只读」，且 50 万个对象逐个 freeze 不划算。）
function resultCopy(res) {
    if (!Object.isFrozen(res.entries)) Object.freeze(res.entries);
    return { ...res };
}

/**
 * 文件级状态三态（spec §7.2）——按**本次调用**的 isActiveFile 现算，绝不入缓存：
 *   active    —— 当前正在写的文件（活动文件名由 makeName(day, seq) 反推比对）
 *   unreadable—— 解压产出为空（压缩帧未收尾：未 end 的文件在盘上是 0 字节）、
 *                解压流报错、或检出截断（末条记录没换行结尾 / 帧没解完）
 *   ok        —— 正常解压出内容
 * 活动文件滚动收尾后 size/mtime 即冻结、缓存键不再变化——若把 state 固化进缓存，
 * 该文件会在 LRU 存续期内一直挂"正在写入"徽标。
 */
function stateOf(scan, isActive) {
    if (isActive) return 'active';
    // hasError 是布尔事实（不依赖错误消息文本）；error 文本只用于展示原因。
    // 早期实现用 `scan.error`（消息字符串）判错：message 为空串时它是假值 →
    // 损坏文件被判成 ok，用户看到一份"读得好好的"归档，实际内容是坏的。
    if (scan.hasError || scan.produced === 0) return 'unreadable';
    return 'ok';
}

/**
 * 打开归档：扫出某文件的记录元数据索引。
 * opts = { maxIndexEntries = 500000, isActiveFile(name), onProgress }；
 * onProgress 收到 { lines, entries, bytes }（扫描进度，分片让出时触发）。
 * 文件不存在 → 抛错（不吞）；同名同大小同 mtime 同上限的重复请求命中索引缓存。
 */
async function openArchive(dir, name, opts = {}) {
    const o = opts || {};
    if (typeof dir !== 'string' || !dir) {
        throw new Error(`非法抓包目录: ${String(dir)}`);
    }
    if (typeof name !== 'string' || !CAPTURE_NAME_RE.test(name)) {
        throw new Error(`非法抓包文件名: ${String(name)}`);
    }
    const filePath = path.join(dir, name);
    const st = await fsp.stat(filePath);       // 文件不存在 → 抛（不吞）
    const cap = effectiveCap(o);
    // 上限进键：小上限的预览请求不得让后续全量请求只拿到小上限的结果
    const key = `${filePath}|${st.size}|${st.mtimeMs}|${cap}`;
    let scan = cacheGet(key);
    if (!scan) {
        let running = inflight.get(key);
        if (!running) {
            const onProgress = typeof o.onProgress === 'function' ? o.onProgress : null;
            // 扫描时顺带把记录原文入环形缓冲（详情秒回用）
            const ring = { path: filePath, version: versionOf(st) };
            running = scanFile(filePath, name, cap, onProgress, ring)
                .then((res) => { cacheSet(key, res); return res; })
                .finally(() => { inflight.delete(key); });
            inflight.set(key, running);
        }
        scan = await running;                 // 并发去重：等同一个扫描
    }
    const isActive = typeof o.isActiveFile === 'function' && !!o.isActiveFile(name);
    return { ...resultCopy(scan), state: stateOf(scan, isActive) };
}

// ---------------------------------------------------------------------------
// 取整行记录（缓冲命中 / 重扫定位）
// ---------------------------------------------------------------------------

/**
 * 重扫定位到某一行：流式解压、逐行计数，到目标行即停。
 * 前面的行**只做字节跳过**：不解码、不 JSON.parse（简报硬要求）。
 * 扫完未到目标行 → null。
 */
async function rescanRawLine(filePath, target) {
    const stats = { produced: 0, error: null };
    let found = null;
    await forEachLine(filePath, stats, (no, buf) => {
        if (no === target) {
            found = { text: buf.toString('utf8'), bytes: buf.length };
            return false;         // 命中即停：不再解压后面的内容
        }
        return undefined;         // 前面的行只做字节跳过
    });
    return found;
}

/**
 * 取归档里某行的**原始行文本**（落盘那一行的原样内容，解码为 UTF-8 字符串）。
 *   缓冲命中 → 直接取该行原文（环形缓冲里存的就是原始行文本，秒回不读盘）；
 *   缓冲未命中 → 重扫到该行（前面的行只做字节跳过），原文写回缓冲。
 * 行号不存在 / 文件不存在 → null；文件名非法 → 抛错（杜绝路径穿越）。
 *
 * 供"导出原始行"用：拿到的文本与盘上那一行**逐字节一致**（键序、\uXXXX 转义、
 * 空白都不变），不经过 JSON.parse/再序列化的规范化。
 *
 * 空物理行 → null（与 getArchiveRecord 一致）：空行不是记录，
 * 导出它只会得到一个 Content-Length: 0 的空响应体。
 */
async function getArchiveRecordRaw(dir, name, line) {
    if (typeof dir !== 'string' || !dir) {
        throw new Error(`非法抓包目录: ${String(dir)}`);
    }
    if (typeof name !== 'string' || !CAPTURE_NAME_RE.test(name)) {
        throw new Error(`非法抓包文件名: ${String(name)}`);
    }
    const target = toPositiveInt(line);
    if (target === null) return null;
    const filePath = path.join(dir, name);
    let st;
    try {
        st = await fsp.stat(filePath);
    } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;   // 文件不存在
        throw e;
    }
    const version = versionOf(st);
    // 缓冲命中：秒回（不读盘）
    const cached = ringLookup(filePath, version, target);
    if (cached !== null) return cached === '' ? null : cached;
    // 未命中：重扫定位到该行
    const raw = await rescanRawLine(filePath, target);
    if (!raw) return null;
    ringPush(filePath, version, target, raw.text, raw.bytes);   // 写回缓冲（下次秒回）
    return raw.text === '' ? null : raw.text;
}

/**
 * 取归档里某行的**完整记录**（含 body）。
 *   取行原文（缓冲命中 / 重扫）后按扫描器同源口径解析。
 * 行号不存在 / 文件不存在 → null；文件名非法 → 抛错（杜绝路径穿越）。
 *
 * 解析口径与扫描器一致（见 parseRecord）：整行残缺时退回快路径，
 * 保证"列表里有的行，点开就有内容"，不会 404。
 */
async function getArchiveRecord(dir, name, line) {
    const text = await getArchiveRecordRaw(dir, name, line);
    if (text === null) return null;
    return parseRecord(text, true);
}

/**
 * 取归档里某行的**完整记录**，以「可直接当 JSON 响应体的文本」给出。
 *
 * 为什么不给对象而给文本：50MB body 的记录，先 JSON.parse 成对象树、再
 * JSON.stringify 回来，是两份纯物化（实测 50MB：parse 39ms + stringify 87ms，
 * 峰值额外多占两份 body 拷贝），而且都**同步阻塞事件循环**——代理链路被卡住。
 * 而盘上那一行**本身就是合法 JSON**（写盘方 JSON.stringify 的产物），
 * 直接回原文行即可：零 parse、零 stringify、峰值只多一份响应缓冲。
 *
 * 原文行不是合法 JSON 时（残缺/损坏）：退回解析路径，保证"列表里有的行，
 * 点开就有内容"，不会 404——与 parseRecord 同口径。
 *
 * 返回 { json, bytes }：json 是响应体文本，bytes 是其字节数（Content-Length 用）。
 * 行号不存在 / 文件不存在 → null；文件名非法 → 抛错（杜绝路径穿越）。
 */
async function getArchiveRecordJson(dir, name, line) {
    const text = await getArchiveRecordRaw(dir, name, line);
    if (text === null) return null;
    // 原文行能整行 parse → 它本身就是合法 JSON，直接回原文（不物化对象树）
    try {
        JSON.parse(text);
        return { json: text, bytes: Buffer.byteLength(text, 'utf8') };
    } catch (e) {
        // 残缺/损坏 → 退回解析路径（少几个字段也比 404 好）
    }
    const rec = parseRecord(text, true);
    if (!rec) return null;
    const json = JSON.stringify(rec);
    return { json, bytes: Buffer.byteLength(json, 'utf8') };
}

/**
 * 在索引条目里按记录 id 找行号（(file, id) → line 的映射）。
 * 命中 → 行号；未命中 → null。
 *
 * 有 idMap 时走映射（O(1)）：映射在扫描时一并建好、随索引缓存——
 * 否则每个走磁盘回落的 /body 请求都要线性扫 50 万条 entries（数毫秒/次）。
 * 无 idMap（外部传入的裸 entries 数组）→ 退回线性扫（口径一致）。
 */
function findLineById(entries, id, idMap) {
    const target = toPositiveInt(id);
    if (target === null) return null;
    if (idMap && typeof idMap.get === 'function') {
        const hit = idMap.get(target);
        return hit === undefined ? null : hit;
    }
    if (!Array.isArray(entries)) return null;
    for (const e of entries) {
        if (!e || e.id === null || e.id === undefined) continue;
        if (Number(e.id) === target) return e.line;
    }
    return null;
}

// ---------------------------------------------------------------------------
// 正文关键词搜索
// ---------------------------------------------------------------------------

// 侧别 → 记录里的 body 字段名（四侧口径统一，spec §7.3）
const SIDE_BODY_KEY = {
    request: 'requestBody',
    upstreamRequest: 'upstreamRequestBody',
    response: 'responseBody',
    clientResponse: 'clientResponseBody',
};

// side='both' 时的搜索侧别与遍历顺序（顺序固定 → 命中条目顺序可预期）
const ALL_SIDES = ['request', 'upstreamRequest', 'response', 'clientResponse'];

// 命中条目上限（hits 最多 200 条；也是提前停扫的阈值）
const MAX_SEARCH_HITS = 200;
// 同一行**同一侧**最多取前 3 处命中（各侧独立计数：请求侧命中再多也不盖掉响应侧的命中）
const MAX_HITS_PER_SIDE = 3;
// 片段上下文长度：命中位置前后各 120 字符（不足则取到边界）
const SNIPPET_CONTEXT = 120;

// JSON 短转义表（字符码 → 落盘时的短转义**文本**，如 LF → 反斜杠+n）
const JSON_SHORT_ESCAPES = {
    0x08: '\\b', 0x09: '\\t', 0x0a: '\\n', 0x0c: '\\f', 0x0d: '\\r',
    0x22: '\\"', 0x5c: '\\\\', 0x2f: '\\/',
};

// JSON 字符串字面量（sticky，宽松）：从 lastIndex 处起匹配一个完整的带引号字符串。
// body 内部的引号被转义成 \"，不会提前收尾；行被截断（字面量未闭合）则匹配不上。
// 注：带 lastIndex 的正则有共享状态 → 每次搜索各建一个（见 searchArchive）。
function makeStringLiteralRe() {
    return /"(?:[^"\\]|\\.)*"/y;
}

// JSON 字符串字面量（sticky，严格）：只认合法转义、不认裸控制字符。
// 用来判定 body 字面量是不是**合法 JSON 字符串**（截断/非法转义 → 匹配不上）。
function makeStrictStringLiteralRe() {
    return /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
}

// 正则元字符转义（关键词当字面量匹配，不当模式）
function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// JSON 里的空白字符（行首行尾可能出现）
function isSpaceChar(code) {
    return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * 一个字符的**大小写等价码点集**：自身 + （若有）大写变体 + （若有）小写变体。
 *
 * 为什么需要：大小写不敏感的匹配里，body 里的 'A' 与关键词的 'a' 是等价字符；
 * 而在 \uXXXX 形态下 'A' 落盘成 A、'a' 落盘成 a —— 两者**不是同一个码点**，
 * 只给关键词自身的码点生成 \uXXXX 形态会漏判（body 大写、关键词小写 → 粗筛漏报）。
 */
function caseEquivalentCodes(cp) {
    const out = [cp];
    const ch = String.fromCodePoint(cp);
    for (const variant of [ch.toUpperCase(), ch.toLowerCase()]) {
        if (variant.length === 0) continue;
        const points = [...variant];
        if (points.length !== 1) continue;        // 变形长度不为 1（如 ß→SS）→ 不生成 \u 形态
        const vcp = points[0].codePointAt(0);
        if (!out.includes(vcp)) out.push(vcp);
    }
    return out;
}

/**
 * 构造**编码无关**的粗筛正则：关键词的每个字符都允许是
 *   ① 字面量（写盘方原样落盘该字符时；大小写由正则的 i 标志覆盖）
 *   ② \uXXXX 形态（写盘方把该字符写成 \u 转义时，如 ensureAscii）——
 *      按**大小写等价码点集**逐个生成，避免 body 大写 / 关键词小写时漏判
 *   ③ 短转义形态（\" \\ \/ \n …）
 *
 * 于是无论写盘方用哪种 JSON 转义偏好（JSON.stringify / ensureAscii / 自定义），
 * 粗筛只会"多命中"、不会"漏命中"——前提从"落盘恰好是某种序列化结果"收缩为
 * "落盘是 JSON"（本模块本来就只处理 JSON 行）。
 *
 * **候选集必须两两互不为前缀**（否则匹配失败时回溯呈指数级）：
 * JSON 字符串里单个反斜杠只能由 "\\"（2 字符）或 "（6 字符）解码而来，
 * 故反斜杠**不设**"单个裸反斜杠"候选——它与 "\\" 构成前缀歧义
 * （前者是后者的前缀）→ 关键词含连续反斜杠且整段失配时，(a|aa)* 型回溯
 * 会把一次粗筛拖到秒级（详见 spec §7.2「粗筛必须编码无关且线性」）。
 */
function buildCoarsePattern(term) {
    let out = '';
    for (const ch of term) {
        const cp = ch.codePointAt(0);
        const alts = [];
        // ① 字面量形态：反斜杠除外（见上：裸反斜杠不是合法的 JSON 编码，且与 "\\" 前缀歧义）
        if (cp !== 0x5c) alts.push(escapeRegExp(ch));
        for (const vcp of caseEquivalentCodes(cp)) {
            if (vcp <= 0xffff) {
                alts.push('\\\\u' + vcp.toString(16).padStart(4, '0'));
            } else {
                // 星平面字符在 \u 形态下是两个代理项的转义（😀）
                const v = vcp - 0x10000;
                alts.push('\\\\u' + (0xd800 + (v >> 10)).toString(16)
                    + '\\\\u' + (0xdc00 + (v & 0x3ff)).toString(16));
            }
        }
        const short = JSON_SHORT_ESCAPES[cp];
        if (short) alts.push(escapeRegExp(short));   // 短转义文本（如反斜杠+n）按字面量匹配
        out += '(?:' + alts.join('|') + ')';
    }
    return out;
}


// 从**已定位**的 body 键位置求字面量区间（宽松定位：只管范围，不管内容合法性）。
//
// 返回 { start, end, closed }（text 下标）：
//   start/end —— 含首尾引号的字面量区间；正文为 text.slice(start + 1, end - 1)；
//   closed    —— 字面量是否闭合（false = 行被截断在字面量里）。
// 值不是字符串 → null。
//
// 键位置由 findAllBodyKeyPositions 一次扫出（只认**键位置**：字面量前必须是 { 或 ,，
// body 内容里的形似片段前面是反斜杠，不会被误当成键）。
//
// 取**最后一个**键位：当前记录 schema 是扁平的（无嵌套同名键），首个与末个等价；
// 但将来元数据里若出现嵌套的 requestBody 键，顶层字段总在其后 → 取末个才是顶层那个。
function bodyLiteralAt(text, last, literalRe) {
    if (text[last.valueStart] !== '"') return null;      // 值不是字符串（正常不会发生）
    literalRe.lastIndex = last.valueStart;
    const m = literalRe.exec(text);
    if (!m) return { start: last.valueStart, end: text.length, closed: false };
    return { start: last.valueStart, end: last.valueStart + m[0].length, closed: true };
}

// 从**已扫出**的 body 键位置表里取某侧的字面量区间（键位缺失 → null）。
// 取末个键位（与旧的逐侧扫描同口径），但不再扫全文。
function bodyLiteralFromPositions(text, positions, key, literalRe) {
    if (!positions) return null;
    const poss = positions.get(key);
    if (!poss || poss.length === 0) return null;
    return bodyLiteralAt(text, poss[poss.length - 1], literalRe);
}

/**
 * 一行的判定：算不算有效记录 + 要搜的各侧 body 字面量在哪。
 *
 * **有效记录的口径与扫描器同源**：扫描器判一行"算不算数"用的是 parseRecord(text,false)
 * ——快路径（fastParse）成立、或整行 parse 成立，任一即可（见 capture-archive.js 的
 * parseRecord 注释：两条路径的接受口径相同）。本函数照此判定：
 *
 *   - 快路径成立 → 有效（与扫描器**同一个函数**，口径不可能打架）；
 *   - 快路径不成立 → 扫描器回退整行 parse；这里不整行 parse（body 可达 MB 级），
 *     改用等价判定：body 成员必须是合法 JSON 字符串（严格字面量正则），
 *     且把 body 成员换成同形状占位成员后的"骨架行"能 parse。
 *     （把合法 JSON 字符串换成合法 JSON 字符串不改变整行的合法性 → 与整行 parse 等价。）
 *
 * 返回 { valid, bodies, positions }：
 *   valid     —— 该行是不是有效记录（口径与扫描器一致）；
 *   bodies    —— 已定位的 body 字面量 Map<side, { start, end, closed }>；
 *   positions —— 四侧 body 键位置 Map<key, positions[]>（一次扫描的产物，
 *                供搜索侧复用：粗筛没命中的行不必再扫一遍 body 键）。
 */
function inspectRow(text, sides, literalRe, strictRe) {
    // 四侧 body 键位置一次扫完（此前：快路径 findBodyCut 扫一遍 + 之后每侧再扫一遍）
    const positions = findAllBodyKeyPositions(text);
    if (fastParse(text, positions)) {
        // 快路径成立 → 有效记录（与扫描器同一个函数 → 口径不可能打架）
        return { valid: true, bodies: null, positions };
    }
    // 慢路径：与整行 parse 等价的判定
    const members = [];        // body 成员区间（骨架行里换成占位成员）
    const bodies = new Map();
    for (const side of ALL_SIDES) {
        const poss = positions.get(SIDE_BODY_KEY[side]) || [];
        let effective = null;
        for (const pos of poss) {
            if (text[pos.valueStart] !== '"') continue;   // 值不是字符串 → 不是 body 成员
            strictRe.lastIndex = pos.valueStart;
            const m = strictRe.exec(text);
            if (!m) return { valid: false, bodies, positions };  // 字面量非法/未闭合 → 整行不是合法 JSON
            const end = pos.valueStart + m[0].length;
            members.push({ keyStart: pos.keyStart, end });
            effective = { start: pos.valueStart, end, closed: true };
        }
        if (effective && sides.includes(side)) bodies.set(side, effective);
    }
    // 骨架行：body 成员换成同形状占位成员（结构保留、正文不带）→ 不 decode 正文
    members.sort((a, b) => a.keyStart - b.keyStart);
    let skeleton = '';
    let pos = 0;
    for (const mem of members) {
        if (mem.keyStart < pos) continue;                 // 防御：区间不该重叠
        skeleton += text.slice(pos, mem.keyStart) + '"_":""';
        pos = mem.end;
    }
    skeleton += text.slice(pos);
    try { JSON.parse(skeleton); } catch { return { valid: false, bodies, positions }; }
    return { valid: true, bodies, positions };
}

/**
 * 把**截断/非法**的原始 body 片段按 JSON 字符串规则尽力解码。
 *
 * 返回解码结果；片段不是"合法 JSON 字符串的干净前缀"时返回 null
 * （交给粗筛退路在原文片段上搜——粗筛编码无关，不会漏）。
 */
function decodeBodyFragment(frag) {
    let out = '';
    let i = 0;
    while (i < frag.length) {
        const ch = frag[i];
        if (ch === '"') return null;                       // 片段里有裸引号 → 不是干净的字符串前缀
        if (ch !== '\\') { out += ch; i += 1; continue; }
        const esc = frag[i + 1];
        if (esc === undefined) break;                      // 尾部半个转义 → 丢弃即可
        if (esc === 'u') {
            const hex = frag.slice(i + 2, i + 6);
            if (hex.length < 4) {
                if (/^[0-9a-fA-F]*$/.test(hex)) break;      // 尾部截断的 \uXXXX → 丢弃即可
                return null;
            }
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
            out += String.fromCharCode(Number.parseInt(hex, 16));
            i += 6;
            continue;
        }
        const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (!Object.prototype.hasOwnProperty.call(map, esc)) return null;
        out += map[esc];
        i += 2;
    }
    return out;
}

/**
 * 在一段**已解码**的正文里取命中处（同一行同一侧最多 3 处）。
 * 返回 'ok' | 'full'（达总上限 → 还有命中没取走）。
 */
function collectDecodedHits(text, side, line, hits, limit, reHit) {
    reHit.lastIndex = 0;
    let m;
    let inSide = 0;                         // 本行**本侧**已计入的命中处数（上限 3）
    while ((m = reHit.exec(text)) !== null) {
        if (inSide >= MAX_HITS_PER_SIDE) break;
        if (hits.length >= limit) return 'full';
        inSide += 1;
        const s = Math.max(0, m.index - SNIPPET_CONTEXT);
        const e = Math.min(text.length, m.index + m[0].length + SNIPPET_CONTEXT);
        hits.push({ line, side, snippet: text.slice(s, e) });
    }
    return 'ok';
}

/**
 * 在**未解码**的原始 body 片段上取命中处（粗筛口径：编码无关，只保证不漏）。
 * 用于 body 字面量截断/解码失败时的退路——宁可多报，也不漏掉扫描器认作有效记录的行。
 */
function collectRawHits(frag, side, line, hits, limit, reSide) {
    reSide.lastIndex = 0;
    let m;
    let inSide = 0;
    while ((m = reSide.exec(frag)) !== null) {
        if (inSide >= MAX_HITS_PER_SIDE) break;
        if (hits.length >= limit) return 'full';
        inSide += 1;
        const s = Math.max(0, m.index - SNIPPET_CONTEXT);
        const e = Math.min(frag.length, m.index + m[0].length + SNIPPET_CONTEXT);
        hits.push({ line, side, snippet: frag.slice(s, e) });
    }
    return 'ok';
}

/**
 * 侧别归一：非法/缺省值回落 'both'（四侧都搜）。
 * 返回要搜的侧别数组（顺序固定）。
 */
function searchSides(side) {
    if (typeof side !== 'string' || side === '' || side === 'both') return ALL_SIDES;
    if (!Object.prototype.hasOwnProperty.call(SIDE_BODY_KEY, side)) return ALL_SIDES;
    return [side];
}

/**
 * 生效的命中条数上限：非法值回落默认；硬上限 200（brief 定的上限，limit 不得越过）。
 */
function effectiveSearchLimit(limit) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n <= 0) return MAX_SEARCH_HITS;
    return Math.min(n, MAX_SEARCH_HITS);
}

/**
 * 在归档文件里按关键词搜正文。
 *
 * opts = { side = 'both', limit = 200 }：
 *   side  —— 搜哪一侧的正文：both|request|upstreamRequest|response|clientResponse
 *            （非法值回落 both）；
 *   limit —— 返回的命中条数上限（默认与硬上限均为 200；0/负数/小数等非法值回落默认——
 *            0 表示"没给上限"，不是"不要结果"）。
 *
 * 返回 { hits, total, truncated, badLines, badBodies, scannedLines }：
 *   hits        —— 命中条目 [{ line, side, snippet }]，按行号升序、同行按侧别与出现位置排；
 *                  snippet = 命中位置前后各 120 字符的正文片段；
 *   total       —— 本次返回的命中条目数（= hits.length；达上限早停时就是 limit）；
 *   truncated   —— 是否因达上限而提前结束（**恰好命中上限条且自然读完时为 false**：
 *                  未截断不得误报截断；口径与扫描器的 truncated 一致）；
 *   badLines    —— 扫描中发现的坏记录行数（**口径与扫描器同源**：同一份记录，
 *                  扫描器认它有效、搜索也认它有效，不会一个算有效一个算坏）；
 *   badBodies   —— 进入命中判定阶段的行里，body 字面量未能解码（截断/非法转义）的行数
 *                  （body 级问题单独计，不混进 badLines）；
 *   scannedLines—— 实际扫描过的行数（早停时小于文件总行数 → 可观测早停是否生效）。
 *
 * 口径：
 *   - 行号与归档索引**同一口径**（共用 forEachLine 的切行实现）→ hits[].line 可直接
 *     拿去取记录；
 *   - 大小写不敏感；关键词按字面量匹配（正则元字符被转义）；
 *   - 同一行**同一侧**多处命中只取前 3 处（各侧独立计数：请求侧命中再多也不盖掉
 *     响应侧的命中）；
 *   - **不缓存搜索结果**（每次调用独立扫盘）。
 *
 * 扫描为全量流式（异步分片让出事件循环，不阻塞代理主链路）；**达上限即早停**
 * （回调返回 false → forEachLine 停流），省掉"满命中场景还要解压完整个大文件"。
 *
 * 性能上分三级（body 可达 MB 级，这是主要的省时点）：
 *   1) 先在**原始行文本**上粗筛：整行搜不到 → 该行必无命中，连 body 都不解；
 *   2) 逐侧只在**该 body 区间内**粗筛：区间内搜不到 → 该侧必无命中，不必解码；
 *   3) 只 JSON.parse 命中的那个 body 字面量（不做整行 JSON.parse）。
 *
 * 粗筛用的是**编码无关**的正则（见 buildCoarsePattern）：关键词的每个字符都接受
 * 字面量 / \uXXXX / 短转义三种落盘形态 → 粗筛的前提只是"落盘是 JSON"，不依赖
 * 写盘方用哪种转义偏好（JSON.stringify / ensureAscii / 自定义都不漏命中）。
 */
async function searchArchive(dir, name, q, opts = {}) {
    const o = opts || {};
    if (typeof dir !== 'string' || !dir) {
        throw new Error(`非法抓包目录: ${String(dir)}`);
    }
    if (typeof name !== 'string' || !CAPTURE_NAME_RE.test(name)) {
        throw new Error(`非法抓包文件名: ${String(name)}`);
    }
    if (typeof q !== 'string') {
        throw new Error(`非法搜索关键词: ${String(q)}`);
    }
    // 空判定与检索用词分开：检索用**原始 q**（首尾有意义的空白不能被吃掉），
    // 空判定只看"是否真空串"——纯空白串也是合法的检索内容（搜空格）。
    const query = q;
    const sides = searchSides(o.side);
    const limit = effectiveSearchLimit(o.limit);
    const filePath = path.join(dir, name);
    // 文件校验在前：空关键词也走校验（不存在/未收尾的文件同样报错，不静默返回空结果）
    const st = await fsp.stat(filePath);   // 文件不存在 → 抛错（不吞，与 openArchive 同口径）
    if (st.size === 0) {
        // 未收尾的抓包文件在盘上是 0 字节（压缩器从不 flush）→ 搜不出内容
        throw new Error('抓包文件不可读: 文件为空（抓包尚未收尾）');
    }
    if (!query) {
        return { hits: [], total: 0, truncated: false, badLines: 0, badBodies: 0, scannedLines: 0 };
    }
    const coarse = buildCoarsePattern(query);              // 编码无关的粗筛模式
    const reLine = new RegExp(coarse, 'i');               // 行级粗筛（无 g：不留 lastIndex）
    const reSide = new RegExp(coarse, 'gi');              // 侧级粗筛（g：用 lastIndex 限定区间）
    const reHit = new RegExp(escapeRegExp(query), 'gi');   // 命中定位（g：逐处取位置）
    const literalRe = makeStringLiteralRe();               // 字符串字面量定位（sticky：按 lastIndex 定位）
    const strictRe = makeStrictStringLiteralRe();         // 严格字面量（判 body 是不是合法 JSON 字符串）
    const hits = [];
    let badLines = 0;
    let badBodies = 0;
    let scannedLines = 0;
    let stoppedEarly = false;    // 达上限 → 提前停流（真·截断）
    let hitDropped = false;      // 达上限后还有命中没取走
    const stats = { produced: 0, error: null };
    await forEachLine(filePath, stats, (no, buf) => {
        // 上限判定放在"取这一行之前"（与扫描器同口径，capture-archive.js 的截断约定）：
        // 恰好命中上限条、后面没有更多行 → 循环自然结束 → 不置 truncated
        //（未截断不得误报截断）；后面还有行 → 提前停流 → 置 truncated。
        if (hits.length >= limit) { stoppedEarly = true; return false; }
        scannedLines += 1;
        const text = buf.toString('utf8');
        // 首尾空白定位（不分配 trimmed 副本：body 可达 MB 级，每行一次拷贝太贵）
        let b = 0;
        while (b < text.length && isSpaceChar(text.charCodeAt(b))) b += 1;
        if (b === text.length) return undefined;    // 空行/纯空白行（不算坏行）
        // 行的有效性：与扫描器同源（同一份记录不能一个算有效一个算坏）
        const row = inspectRow(text, sides, literalRe, strictRe);
        if (!row.valid) { badLines += 1; return undefined; }
        if (!reLine.test(text)) return undefined;   // 整行都搜不到 → 无需解 body
        let rowBadBody = false;
        for (const side of sides) {
            // body 位置：慢路径已在判定里定位好；快路径到这里才找
            //（粗筛没命中的行根本不进这个循环 → 不碰 body 正文）。
            // body 位置：慢路径已在判定里定位好；快路径复用同一次扫描扫出的键位置
            //（此前快路径要按侧再扫一遍全文找 body 键——与判定阶段的扫描重复）
            const lit = row.bodies
                ? row.bodies.get(side)
                : bodyLiteralFromPositions(text, row.positions, SIDE_BODY_KEY[side], literalRe);
            if (!lit) continue;
            // 侧级粗筛：原文里该 body 区间内搜不到 → 该侧必无命中（不必解码）。
            // 只看**起点**是否落在区间内：\uXXXX 形态的长度与字面量不同，结束点可能越界，
            // 但"有没有候选"只看起点 → 不会漏。
            reSide.lastIndex = lit.start + 1;
            const pm = reSide.exec(text);
            if (!pm || pm.index >= lit.end - 1) continue;
            let body = null;
            if (lit.closed) {
                try { body = JSON.parse(text.slice(lit.start, lit.end)); }
                catch { body = null; }               // 字面量非法转义 → body 级问题
            }
            if (body === null) {
                // body 级问题（字面量未闭合 / 非法转义）→ **不整行跳过**：
                // 退回在该行的原始 body 片段上继续搜（扫描器认它有效的行里的命中不能丢）。
                rowBadBody = true;
                const frag = lit.closed ? text.slice(lit.start + 1, lit.end - 1) : text.slice(lit.start + 1);
                const decoded = decodeBodyFragment(frag);
                const st = decoded !== null
                    ? collectDecodedHits(decoded, side, no, hits, limit, reHit)
                    : collectRawHits(frag, side, no, hits, limit, reSide);
                if (st === 'full') hitDropped = true;
                continue;
            }
            if (collectDecodedHits(body, side, no, hits, limit, reHit) === 'full') hitDropped = true;
        }
        if (rowBadBody) badBodies += 1;
        return undefined;
    });
    if (stats.error) {
        // 解压/读盘失败 → 抛错（不得静默返回空结果：会被误读成"没有命中"）
        throw new Error(`抓包文件不可读: ${stats.error.message}`);
    }
    return {
        hits,
        total: hits.length,
        // 真截断 = 提前停流，或达上限后还有命中没取走（后者是最后一行的溢出）
        truncated: stoppedEarly || hitDropped,
        badLines,
        badBodies,
        scannedLines,
    };
}

module.exports = {
    // 纯路径解析（转出 capture.js 的只读版：只解析路径，绝不 mkdir）
    resolveCaptureDirPath,
    // 会话文件名（归档侧反推活动文件用 makeName(day, seq)）
    makeName,
    // 文件枚举 + 元数据索引扫描
    listCaptureFiles, openArchive,
    // 取整行记录（缓冲命中/重扫）+ 原始行文本（导出用）+ 按 id 定位行号
    getArchiveRecord, getArchiveRecordRaw, getArchiveRecordJson, findLineById,
    // 正文关键词搜索（全量流式扫盘，结果不缓存）
    searchArchive,
    // 测试钩子：快路径切点的两个实现（扫描器口径 vs 复用已扫键位置的实现）。
    // 两者必须永远给出同一个切点——否则快路径判定漂移 → 同一行"列表里算有效、
    // 搜索里算坏"。单测做随机差分比对。
    __test: { findBodyCut, bodyCutFromPositions, findAllBodyKeyPositions },
};
