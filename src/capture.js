// capture.js
// 抓包模块。按功能区组织，后续任务在同一文件追加：
//   1. 纯函数区（Task 4）：目录探测 / header 掩码 / 文件名日期
//   2. 状态机区（Task 5）：会话录制状态与生命周期
//   3. 写流水线区（Task 6）：zstd 落盘队列 / 滚动 / 过期清理（Task 12 集成调用）

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { maskToken } = require('./admin');
const codec = require('./body-codec'); // 抓包侧按声明 Content-Encoding 解码（纯函数，零 IO）

// 异步文件操作（清理链路用；落盘主链走流式 API）
const fsp = fs.promises;

// ---------------------------------------------------------------------------
// 纯函数区
// ---------------------------------------------------------------------------

/**
 * 纯路径解析（无 IO）：dirEnv 末段恰为 `impersonator` 时直接用之（专属目录），
 * 否则视为共享父目录，落在 `<dirEnv>/impersonator` 子目录。
 * 只读路径（归档侧浏览历史文件）用这个——只解析不建目录。
 */
function resolveCaptureDirPath(dirEnv) {
    return path.basename(dirEnv) === 'impersonator'
        ? dirEnv
        : path.join(dirEnv, 'impersonator');
}

/**
 * 探测并创建抓包目录：resolveCaptureDirPath + mkdirSync recursive 0700；
 * 失败返回 {error} 绝不抛出。
 * 仅在 enable/首次落盘时调用——不落盘不调用时零副作用。
 */
function resolveCaptureDir(dirEnv) {
    const target = resolveCaptureDirPath(dirEnv);
    try {
        fs.mkdirSync(target, { recursive: true, mode: 0o700 });
        return { dir: target };
    } catch (e) {
        return { error: e.message };
    }
}

// 凭据类 header 名（小写）：值必须整体掩码，杜绝明文入盘
const SENSITIVE_HEADERS = new Set([
    'authorization', 'x-api-key', 'proxy-authorization', 'cookie', 'set-cookie',
]);

/**
 * 掩码单条 header 值：剥 `Bearer ` 前缀后走 maskToken，前缀原样保留
 * （掩码主体规则由 admin.maskToken 统一负责）；掩不掉的空值兜底 `***`。
 */
function maskHeaderValue(value) {
    const m = /^(Bearer\s+)/i.exec(String(value));
    const body = m ? value.slice(m[1].length) : value;
    const masked = maskToken(body, '...');
    if (masked == null) return (m ? m[1] : '') + '***'; // 剥 Bearer 后为空:带前缀兜底,观感一致
    return m ? m[1] + masked : masked;
}

/**
 * 掩码 rawHeaders 风格的扁平 [k,v,k,v,...] 数组：
 * 键名小写化比对 SENSITIVE_HEADERS，命中则值走掩码；其余原样。
 * 保序保长度，返回新数组，原数组不动。
 */
function maskHeaders(flatArr) {
    return flatArr.map((item, i) =>
        i % 2 === 0
            ? item
            : (SENSITIVE_HEADERS.has(String(flatArr[i - 1]).toLowerCase())
                ? maskHeaderValue(item)
                : item));
}

/**
 * 从 `capture-YYYYMMDD-NNN.<ext>` 形态文件名解析日期段（第 9–16 位）；
 * 序号位数不限（openFile 的 seq 不封顶，序号到 1000 会产出 -1000.zst，
 * 只认三位会让归档枚举漏文件、过期清理永不删它 → 磁盘泄漏）；
 * 不合形态返回 null。
 */
function fileDateOf(name) {
    const m = /^capture-(\d{8})-\d{3,}\./.exec(name);
    return m ? m[1] : null;
}

/** 会话文件命名：capture-${day}-${seq 三位补零}.zst */
const makeName = (day, seq) => `capture-${day}-${String(seq).padStart(3, '0')}.zst`;

// ---------------------------------------------------------------------------
// 抓包 body 解码（纯函数）：tee/缓冲出口收集的字节 → 记录侧明文
// ---------------------------------------------------------------------------

/**
 * 抓包侧 body 解码：按 Content-Encoding 声明把收集到的字节解成记录用明文
 * （页面/搜索/组装直接可用，不必再拿解压器）。与代理主链路解码的两处口径差异
 * （抓包是旁路观测，绝不影响主链路）：
 *   ① 上限按 spec §5 以**解码后字节**计：CAPTURE_MAX_BODY 正值时先解码、再对解码
 *      结果按 cap 截断/计数——不是「解码前按原字节切」（那会把 cap 用在压缩字节上，
 *      记录里的明文照样超限，与「记录存 cap 字节明文」矛盾）；cap 为 -1 时无编码
 *      不截断、编码体仅套 MAX_BODY_SIZE（防解压炸弹）。
 *   ② 解码失败（未知编码/损坏/部分谎报/整链谎报）一律降级：存原始采集字节前缀的
 *      utf8 并记 decodeError。注意 decodeChain 的 lied 恒等于 layersDecoded===0 且
 *      有声明——单层坏压缩必然 lied=true，「谎报且本就是明文」与「坏压缩」在抓包侧
 *      不作 JSON 裁决（tee 收集可能被截断，文本不可靠），统一按解码失败降级。
 *   ③ cap>0 且有声明编码时，tee 只收集前 cap 个「压缩」线上字节——截断的压缩流
 *      必然解不开，按 ② 降级记 DecodeError（记录保留原始字节前缀，不丢记录）；
 *      cap=-1（默认）时解压上限仅 MAX_BODY_SIZE，同步解压大压缩体可阻塞事件循环
 *      数百毫秒级（旁路观测的已知代价，量级在此注明）。
 * 返回 { text, truncated, decodeError }；decodeError 仅失败降级时非 undefined。
 * collectedTruncated：tee 出口传 tee.state.truncated（tee 收满后继续计数不存内容，
 * 缓冲长度已不代表总量，截断判据以线上总字节为准）；缓冲出口不传，按长度现算。
 */
function decodeCaptureBody(buf, encodingRaw, cap, collectedTruncated) {
    const encodings = codec.parseEncoding(encodingRaw);
    let data = buf;
    let decodeError;
    if (encodings.length) {
        // 解压输出硬上限恒为 MAX_BODY_SIZE：cap 是「解码后字节」的截断口径而非解压
        // 峰值闸——拿 cap 当 maxOutputLength 会把解压后超 cap 的正常大响应误判成
        // 解码失败（ERR_BUFFER_TOO_LARGE）；cap 为 -1 时该闸是编码体唯一上限
        const r = codec.decodeChain(buf, encodings, Math.max(cap, codec.MAX_BODY_SIZE));
        if (r.ok) {
            data = r.data; // 解码明文在手：截断按它计
        } else {
            decodeError = 'decode failed: ' + r.reason; // 失败降级：data 保持原始采集字节
        }
    }
    // 记录存前 cap 个字节（解码后口径）；截断 = 计数总字节超限，tee 出口以
    // collectedTruncated 为准（它按线上总字节计数，比缓冲长度更早知道超限）
    const cut = cap > 0 && data.length > cap;
    const text = (cut ? data.subarray(0, cap) : data).toString('utf8');
    return { text, truncated: cut || !!collectedTruncated, decodeError };
}

// ---------------------------------------------------------------------------
// 状态机区
// ---------------------------------------------------------------------------

// 内存缓冲双界常量写死不进 env：最多 64 条且未压缩字节 ≤128MB，任一越界丢最旧
const MEM_MAX_ENTRIES = 64;
const MEM_MAX_BYTES = 128 * 1024 * 1024;
// 惰性填充窗口：距上次订阅轮询超 30s 视为无人观看，新记录不入内存零常驻
const MEM_LAZY_MS = 30000;
// setTimeout 单次上限 2^31-1ms ≈24.8 天（超限被 Node 钳成 1ms 提前触发），分片续链
const TIMER_SLICE_MS = 24 * 60 * 60 * 1000;

// 列表视图元数据字段集：绝不携带 headers/body，网页列表不触敏感报文
// captureFile：落盘时回填的文件名（归档页按 (file, id) 定位）——列表页据此给
// 「归档深链」入口。未落盘的记录没有该字段（ingest 早退），故是"有值才带"。
const META_FIELDS = [
    'v', 't', 'id', 'method', 'path', 'endpoint', 'backend', 'resolvedAliasTarget',
    'modelRequested', 'modelFinal', 'status', 'protocolConverted',
    'stream', 'durationMs', 'requestBodyTruncated', 'responseBodyTruncated',
    'captureFile',
];

function createState() {
    return {
        enabled: false, expiresAt: 0, timer: null, mem: [], memBytes: 0,
        lastStreamAt: 0, lastSeq: 0, activeRequests: 0,
        // 写盘链：files=当前文件句柄组，queue=写操作 promise 链尾，pending=在队条数，
        // warnedFull=队列满告警闩，dirResolved/dirError=目录探测缓存与停摆标记，
        // dirOpenFailing/dirOpenFailDay/dirOpenFails=目录写打开停摆闩（连续 openFile 故障后
        // 停止每记录重开+告警，成功写入清计数；re-enable/跨天复位）
        // lastFile=本会话最后开过的文件（day/seq）：收尾后重开文件的序号基线
        files: null, queue: Promise.resolve(), pending: 0, warnedFull: false,
        dirResolved: null, dirError: null, lastFile: null,
        dirOpenFailing: false, dirOpenFailDay: null, dirOpenFails: 0,
    };
}

// durationMin 校验：正整数分钟，不设上限（sudo 使用，后果自负，有立即停止与重启兜底）
const checkDuration = (durationMin) => Number.isInteger(durationMin) && durationMin >= 1;

// zstd 能力检测：项目声明的运行时恒有它——package.json 的 engines.node 要求 >= 22.15
// （zlib.createZstdCompress 自 22.15 引入），生产运行时是 Bun（同样提供）。
// 万一跑在更老的运行时上，抓包要给出**明确中文错误**，而不是在写盘时抛 TypeError。
const zstdSupported = () => typeof zlib.createZstdCompress === 'function';

// 缺省窗口：字段**缺席**（undefined）时用 15 分钟（spec：开启/续期窗口默认 15）。
// 只把"缺席"当缺省——显式传了 null / 0 / 负数 / 非整数 / 字符串一律照旧 400，
// 不能被当成"没传"而静默放行一个非法值。
const DEFAULT_DURATION_MIN = 15;
const resolveDuration = (durationMin) => (durationMin === undefined ? DEFAULT_DURATION_MIN : durationMin);

// 到期检查（测试可直调免去真实计时器）：已到期则自动停止并打审计日志
function checkExpiry(state) {
    if (!state.enabled || Date.now() < state.expiresAt) return;
    disable(state);
    console.warn(`[${new Date().toISOString()}] 抓包审计: 到期自动停止`);
}

// (重)挂到期计时器：剩余时长按 24h 分片自续链；unref 不独占事件循环，
// 进程空闲可退出（生产由常驻 server 保持循环，到期照常触发）
function armTimer(state) {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
        checkExpiry(state);
        if (state.enabled) armTimer(state); // 未到期：续链下一段
    }, Math.min(state.expiresAt - Date.now(), TIMER_SLICE_MS));
    state.timer.unref();
}

// 开启抓包：截止时刻 = now + durationMin 分钟。
// 每次开启重置写盘链：旧文件收尾（积压记录仍排空落盘）、目录缓存失效待重探测
function enable(state, durationMin) {
    const mins = resolveDuration(durationMin);
    if (!checkDuration(mins)) return { error: 'durationMin 需为正整数分钟' };
    if (!zstdSupported()) return { error: '当前运行时不支持 zstd 压缩（需 Node ≥ 22.15 或 Bun），抓包不可用' };
    closeCurrent(state);
    state.enabled = true;
    state.expiresAt = Date.now() + mins * 60000;
    state.dirResolved = null;
    state.dirError = null;
    state.dirOpenFailing = false;
    state.dirOpenFailDay = null;
    state.dirOpenFails = 0;
    state.files = null;
    armTimer(state);
    return { durationMin: mins };   // 回传生效值（缺省时是 15）供调用方记审计日志
}

// 停止抓包：清计时器与截止时刻（内存缓冲保留供查看，另有清理途径）；
// 当前抓包文件收尾，落盘即刻停笔
function disable(state) {
    state.enabled = false;
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    state.expiresAt = 0;
    closeCurrent(state);
}

// 续期：截止时刻重置为 now + durationMin，不叠加。
// 未启用即拒绝（状态机自身设防；路由层另有 isEnabled 守卫做 enable/extend 语义分叉）
function extend(state, durationMin) {
    if (!state.enabled) return { error: '抓包未运行' };
    const mins = resolveDuration(durationMin);
    if (!checkDuration(mins)) return { error: 'durationMin 需为正整数分钟' };
    state.expiresAt = Date.now() + mins * 60000;
    armTimer(state);
    return { durationMin: mins };   // 回传生效值（缺省时是 15）供调用方记审计日志
}

// 订阅者每轮拉取打点：维持内存缓冲的惰性填充窗口
function noteStreamPoll(state) {
    state.lastStreamAt = Date.now();
}

// 内存缓冲写入：惰性窗口外直接丢弃；双界越界从头丢最旧并回退字节数。
// 字节数 push 时缓存为非枚举属性 _bytes（不污染落盘/详情序列化），逐出直接读，
// 免大记录二次 stringify
function pushMem(state, rec) {
    if (Date.now() - state.lastStreamAt > MEM_LAZY_MS) return;
    rec.seq = ++state.lastSeq;
    const bytes = Buffer.byteLength(JSON.stringify(rec));
    Object.defineProperty(rec, '_bytes', { value: bytes });
    state.mem.push(rec);
    state.memBytes += bytes;
    while (state.mem.length > MEM_MAX_ENTRIES || state.memBytes > MEM_MAX_BYTES) {
        state.memBytes -= state.mem.shift()._bytes;
    }
}

// 列表视图：seq > since 的增量条目，每条仅元数据投影
function memMetaSince(state, since) {
    const entries = state.mem
        .filter(r => r.seq > since)
        .map(r => {
            const o = {};
            for (const k of META_FIELDS) if (r[k] !== undefined) o[k] = r[k];
            o.seq = r.seq;
            return o;
        });
    return { entries, lastSeq: state.lastSeq };
}

// 详情视图：按 id 取完整记录（含 headers/body，仅 sudo 详情接口用）
const getDetail = (state, id) => state.mem.find(r => r.id === id) || null;

// 在途请求计数：列表页"进行中"展示用，下限 0
const reqInc = (state) => { state.activeRequests += 1; };
const reqDec = (state) => { state.activeRequests = Math.max(0, state.activeRequests - 1); };

// 运行时开关查询（热路径 O(1) 判定用）：抓包窗口是否开启。
// 路由层语义分叉也依赖它——disabled 时 POST capture 走 enable、enabled 时走 extend
const isEnabled = (state) => !!state.enabled;

// ---------------------------------------------------------------------------
// 写流水线区（Task 6）：zstd 压缩落盘 / 有界写队列 / 滚动 / 过期清理
// ---------------------------------------------------------------------------

// 写盘队列容量：pending 达上限丢新记录并告警一次（纪律：宁可丢抓包绝不堆积内存）
const QUEUE_MAX = 64;

// 当日本地日期串 YYYYMMDD（文件名日期段 / keepDays 截断点共用）
const dayStr = (d = new Date()) =>
    `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;

// 日期串 ±N 天：纯 UTC 历法运算，不受本地时区夏令时影响
function dayShift(day, delta) {
    const d = new Date(Date.UTC(
        day.slice(0, 4) - 0, day.slice(4, 6) - 1, day.slice(6, 8) - 0 + delta));
    return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

// 探测目标序号：同名文件已存在（崩溃残留）则顺延——永不向旧文件追加：截断文件不
// 修复，新记录一律进新序号文件（降级语义）。只探测、不建文件：文件名须先于序列化
// 定出（captureFile 入记录），且序列化失败的坏记录不得留下空文件、不得消耗序号。
function resolveSeq(dir, day, startSeq) {
    let seq = startSeq;
    while (fs.existsSync(path.join(dir, makeName(day, seq)))) seq += 1;
    return seq;
}

// 打开文件：zstd 压缩器管道入追加写流，一文件一压缩器，开文件时建、滚动时收尾。
// seq 由调用方给出（resolveSeq 的探测结果）——本函数不再自行探测序号：探测必须只
// 发生一次，否则 captureFile 记的文件名可能与实际写入的文件不是同一个。
// 注意 createWriteStream 的 open 是异步的，同会话滚动绝不能靠 existsSync 推断
// （同步批次内刚开的文件还不在盘上），必须走确定性 seq。
function openFile(state, day, seq) {
    const name = makeName(day, seq);
    const stream = fs.createWriteStream(path.join(state.dirResolved, name), { flags: 'a' });
    const zstd = zlib.createZstdCompress();
    zstd.pipe(stream);
    const file = { day, seq, bytes: 0, stream, zstd, poisoned: false, closed: false };
    // 序号基线记账（仅在文件真正打开时记）：收尾后重开文件从此序号 +1（不靠
    // existsSync 反推——刚开的文件可能尚未落盘，查不到会复用旧文件名 → 两条 zstd
    // 流写进同一文件）
    state.lastFile = { day, seq };
    // 压缩器/写流故障（ENOSPC 等）：告警一次、标毒、销毁释放 fd；下一条 ingest 滚动新序号。
    // 距上次故障无成功写入且再次故障（目录被删/权限回收的持续 open 失败形态）→ 置目录
    // 停摆闩，消除"每记录重开+告警"随流量线性；成功写入清计数，瞬时单文件故障不置闩
    const fault = (e) => {
        if (file.poisoned) return;
        file.poisoned = true;
        state.dirOpenFails += 1;
        if (state.dirOpenFails >= 2) {
            state.dirOpenFailing = true;
            state.dirOpenFailDay = day;
        }
        console.warn(`[${new Date().toISOString()}] 抓包: ${name} 写盘故障(${e.code || e.message})，后续记录滚动新序号`);
        file.zstd.destroy();
        file.stream.destroy();
    };
    zstd.on('error', fault);
    stream.on('error', fault);
    return file;
}

// 收尾单文件：故障销毁的文件由 destroyed 短路立即返回，健康文件走 finish/close 等待——
// 压空压缩器即可（pipe 默认 end:true，源读完自动结束写流），等写流 'finish'（flush 到 OS）
// 落地，'close' 兜底，绝不悬挂。不可手工调 stream.end()：压缩器尾包经 pipe 送达可能晚于
// end 回调，会造成 write-after-end
function closeFileNow(file) {
    if (!file || file.closed) return Promise.resolve();
    file.closed = true;
    // 已销毁的流（fault destroy）：fd 早已释放，且 'close' 事件可能已在无人监听时
    // 发完——补挂 finish/close 监听只会永不触发、悬挂整条写队列。立即放行不等待
    if (file.stream.destroyed || file.zstd.destroyed) {
        if (!file.stream.destroyed) file.stream.destroy();
        if (!file.zstd.destroyed) file.zstd.destroy();
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        file.stream.once('finish', resolve);
        file.stream.once('close', resolve);
        try { file.zstd.end(); } catch { /* 已销毁：等待 close 兜底 */ }
    });
}

// 收尾当前文件（测试与停机用）：收尾操作排在全部待写记录之后（promise 链保证顺序），
// files 置空后下一条 ingest 重开新序号文件。返回排空完成的 Promise（不 reject）
function closeCurrent(state) {
    const file = state.files;
    state.files = null;
    state.queue = state.queue.then(() => closeFileNow(file));
    return state.queue;
}

// 强制收尾当前文件（页面「立即落盘」用）：压缩帧 end() 落盘 → 该文件变成可读的
// 已收尾文件（未收尾的抓包文件在盘上是 0 字节：压缩器从不 flush）。
// closeCurrent 把收尾操作挂在写队列尾部，已入队记录先落盘再收尾（不丢记录）；
// 收尾后 files 置空，下一次 ingest 自动开新序号文件。
// 无活动文件 → { flushed: null }（幂等）。
function flushCurrent(state) {
    const file = state.files;
    if (!file) return { flushed: null, done: state.queue };
    const name = makeName(file.day, file.seq);
    const bytes = file.bytes;
    const done = closeCurrent(state);
    return { flushed: { name, bytes }, done };
}

// 入队一条写操作：容量 64，pending 超限丢新并告警一次（排空后复位）；
// 链尾恒为 fulfilled（每环吞错），故障已在流 error 事件处理，队列永不中断。
// 返回是否受理（未受理不占字节估算）
function enqueue(state, op) {
    if (state.pending >= QUEUE_MAX) {
        if (!state.warnedFull) {
            state.warnedFull = true;
            console.warn(`[${new Date().toISOString()}] 抓包: 写队列已满(${QUEUE_MAX} 条未落盘)，丢弃新记录`);
        }
        return false;
    }
    state.pending += 1;
    const settle = () => {
        state.pending -= 1;
        if (state.pending === 0) state.warnedFull = false;
    };
    state.queue = state.queue.then(op).then(settle, settle);
    return true;
}

// 清理过期抓包文件：开启/跨天滚动时调用；删除日期段 < today-keepDays 的 capture-* 文件
// （日期串字典序比较即时间序）。异步 unlink，单文件失败仅告警不中断；
// 目录不可用/keepDays 非法直接跳过，绝不抛出
async function cleanupOld(state, cfg) {
    const cap = cfg && cfg.capture;
    if (!cap || !cap.dir) return;
    if (!Number.isInteger(cap.keepDays) || cap.keepDays < 0) return;
    if (!state.dirResolved) {
        const r = resolveCaptureDir(cap.dir);
        if (r.error) return;
        state.dirResolved = r.dir;
    }
    const cutoff = dayShift(dayStr(), -cap.keepDays);
    let names;
    try { names = await fsp.readdir(state.dirResolved); } catch { return; }
    for (const name of names) {
        const day = fileDateOf(name);
        if (!/^capture-/.test(name) || !day || day >= cutoff) continue;
        try { await fsp.unlink(path.join(state.dirResolved, name)); }
        catch (e) {
            if (e.code === 'ENOENT') continue; // 并发清理同文件：对方已删，无需告警
            console.warn(`[${new Date().toISOString()}] 抓包清理: 删除 ${name} 失败(${e.code || e.message})`);
        }
    }
}

// 写盘入口（同步，绝不抛入调用方）：未开启或目录为空直接返回（空闲不变式：
// 无目录无副作用，空串目录绝不进 resolveCaptureDir）。惰性解析目录（每次开启一次，
// 失败告警一次并停摆至重新开启）；跨天或 (已写字节+本条) > maxFileSize 时滚动新序号
// 文件；记录走 64 上界写队列，逐条 JSON 行压入 zstd。
// 落盘前回填 captureFile（文件名，归档页按 (file, id) 定位）与三侧 body 字节数。
function ingest(state, cfg, record) {
    try {
        const cap = cfg && cfg.capture;
        if (!state.enabled || !cap || !cap.dir) return;
        if (state.dirError) return;                              // 目录不可用：本会话停摆
        if (state.dirOpenFailing) {
            if (state.dirOpenFailDay === dayStr()) return;       // 同日停摆：不再每记录重试+告警
            state.dirOpenFailing = false;                        // 跨天复位：给一次重试机会
        }
        if (!state.dirResolved) {
            const r = resolveCaptureDir(cap.dir);
            if (r.error) {
                state.dirError = r.error;
                console.warn(`[${new Date().toISOString()}] 抓包: 目录创建失败(${r.error})，本会话不再落盘`);
                return;
            }
            state.dirResolved = r.dir;
            state.files = null;
            cleanupOld(state, cap).catch(() => {});              // 开启时清理（不阻塞入口）
        }
        // 三侧 body 的 UTF-8 字节数（无该侧 body → 0）
        const reqBytes = Buffer.byteLength(String(record.requestBody || ''), 'utf8');
        const resBytes = Buffer.byteLength(String(record.responseBody || ''), 'utf8');
        const upBytes = Buffer.byteLength(String(record.upstreamRequestBody || ''), 'utf8');
        // 客户端侧 body（仅转换/改写场景有）：也是落盘内容的一部分，必须计入体积预估，
        // 否则转换部署下会低估最多一个 CAPTURE_MAX_BODY（文件可能超出 CAPTURE_MAX_FILE_SIZE）
        const cliBytes = Buffer.byteLength(String(record.clientResponseBody || ''), 'utf8');
        // 体积预估（仅用于滚动判定）：body 字节 + 元数据常数开销。
        // 元数据 + header 数组可占数百字节至数 KB，estSize 系统性低估；仅影响滚动
        // 阈值的精度，不影响记账（记账用精确 size）。
        // （captureFile 必须在序列化前写入，而文件名依赖滚动判定 → 只能预估）
        const estSize = reqBytes + resBytes + upBytes + cliBytes + 512;

        const day = dayStr();
        const prev = state.files;
        // 滚动判定：跨天 / 上文件标毒 / 已有内容且放不下本条（用预估体积判定）。
        // 空文件不滚动（否则死循环）
        const roll = !prev || prev.poisoned || prev.day !== day
            || (prev.bytes > 0 && cap.maxFileSize > 0 && prev.bytes + estSize > cap.maxFileSize);
        // 目标序号：只探测不建文件——文件名须先于序列化定出（captureFile 入记录），
        // 且序列化失败的坏记录不得留下空文件、不得消耗序号
        let targetSeq;
        if (roll) {
            // 序号基线：同会话滚动 = 上个文件 seq+1；收尾（flush/停机）后重开 =
            // 本会话最后开过的文件 seq+1。跨天重新从 1 起
            const base = prev || state.lastFile;
            const startSeq = base && base.day === day ? base.seq + 1 : 1;
            targetSeq = resolveSeq(state.dirResolved, day, startSeq);
        } else {
            targetSeq = prev.seq;                               // 不滚动 → 写当前文件
        }

        // 回填定位字段与各侧字节数（captureFile 供归档页按 (file, id) 定位；
        // 字节数供前缀快路径读取）
        record.captureFile = makeName(day, targetSeq);
        record.requestBodyBytes = reqBytes;
        record.responseBodyBytes = resBytes;
        record.upstreamRequestBodyBytes = upBytes;

        let line;
        try { line = JSON.stringify(record); } catch { return; } // 循环引用等坏记录：丢本条
        const size = Buffer.byteLength(line) + 1;                // 含换行的未压缩字节（精确值，仅用于记账）
        const buf = Buffer.from(line + '\n', 'utf8');

        // 序列化成功后才开文件（此时才收尾旧文件、开新文件）：坏记录不留空文件
        if (roll) {
            if (prev) closeCurrent(state);
            state.files = openFile(state, day, targetSeq);
            if (prev && prev.day !== day) {
                cleanupOld(state, cap).catch(() => {});          // 跨天清理（不阻塞入口）
            }
        }
        const file = state.files;
        if (enqueue(state, () => new Promise((resolve) => {
            if (!file.zstd || file.poisoned || file.closed) return resolve(); // 已收尾/故障：丢
            file.zstd.write(buf, () => { state.dirOpenFails = 0; resolve(); }); // 成功写入清故障计数
        }))) {
            file.bytes += size;                                  // 仅计入受理记录，滚动估算不失真
        }
    } catch (e) {
        console.warn(`[${new Date().toISOString()}] 抓包: 写盘入口异常(${e.message})，丢弃本条`);
    }
}

module.exports = {
    // 纯函数区（resolveCaptureDirPath 供只读侧解析路径，不建目录）
    resolveCaptureDir, resolveCaptureDirPath, maskHeaders, fileDateOf, makeName,
    decodeCaptureBody,
    // 状态机区（checkExpiry/armTimer 供测试假计时与缩短窗口重挂）
    createState, enable, disable, extend, checkExpiry, armTimer, isEnabled,
    DEFAULT_DURATION_MIN, zstdSupported,
    noteStreamPoll, pushMem, memMetaSince, getDetail, reqInc, reqDec,
    // 写流水线区（dayStr 供测试对齐文件名日期段）
    ingest, closeCurrent, flushCurrent, cleanupOld, dayStr,
};
