// capture.js
// 抓包模块。按功能区组织，后续任务在同一文件追加：
//   1. 纯函数区（本任务）：目录探测 / header 掩码 / 文件名日期
//   2. 状态机区（Task 5/6）：会话录制状态与生命周期
//   3. 写流水线区（Task 12）：zstd 落盘

const fs = require('fs');
const path = require('path');
const { maskToken } = require('./admin');

// ---------------------------------------------------------------------------
// 纯函数区
// ---------------------------------------------------------------------------

/**
 * 探测抓包目录：dirEnv 末段恰为 `impersonator` 时直接用之（专属目录），
 * 否则视为共享父目录，落在 `<dirEnv>/impersonator` 子目录。
 * 自动 mkdirSync recursive 0700；失败返回 {error} 绝不抛出。
 * 仅在 enable/首次落盘时调用——不落盘不调用时零副作用。
 */
function resolveCaptureDir(dirEnv) {
    const target = path.basename(dirEnv) === 'impersonator'
        ? dirEnv
        : path.join(dirEnv, 'impersonator');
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
    if (masked == null) return '***';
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
 * 不合形态返回 null。
 */
function fileDateOf(name) {
    const m = /^capture-(\d{8})-\d{3}\./.exec(name);
    return m ? m[1] : null;
}

/** 会话文件命名：capture-${day}-${seq 三位补零}.zst */
const makeName = (day, seq) => `capture-${day}-${String(seq).padStart(3, '0')}.zst`;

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
const META_FIELDS = [
    'v', 't', 'id', 'method', 'path', 'endpoint', 'backend',
    'modelRequested', 'modelFinal', 'status', 'protocolConverted',
    'stream', 'durationMs', 'requestBodyTruncated', 'responseBodyTruncated',
];

function createState() {
    return {
        enabled: false, expiresAt: 0, timer: null, mem: [], memBytes: 0,
        lastStreamAt: 0, lastSeq: 0, activeRequests: 0,
    };
}

// durationMin 校验：正整数分钟，不设上限（sudo 使用，后果自负，有立即停止与重启兜底）
const checkDuration = (durationMin) => Number.isInteger(durationMin) && durationMin >= 1;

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

// 开启抓包：截止时刻 = now + durationMin 分钟
function enable(state, durationMin) {
    if (!checkDuration(durationMin)) return { error: 'durationMin 需为正整数分钟' };
    state.enabled = true;
    state.expiresAt = Date.now() + durationMin * 60000;
    armTimer(state);
    return {};
}

// 停止抓包：清计时器与截止时刻（内存缓冲保留供查看，另有清理途径）
function disable(state) {
    state.enabled = false;
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    state.expiresAt = 0;
}

// 续期：截止时刻重置为 now + durationMin，不叠加
function extend(state, durationMin) {
    if (!checkDuration(durationMin)) return { error: 'durationMin 需为正整数分钟' };
    state.expiresAt = Date.now() + durationMin * 60000;
    armTimer(state);
    return {};
}

// 订阅者每轮拉取打点：维持内存缓冲的惰性填充窗口
function noteStreamPoll(state) {
    state.lastStreamAt = Date.now();
}

// 内存缓冲写入：惰性窗口外直接丢弃；双界越界从头丢最旧并回退字节数
function pushMem(state, rec) {
    if (Date.now() - state.lastStreamAt > MEM_LAZY_MS) return;
    rec.seq = ++state.lastSeq;
    state.mem.push(rec);
    state.memBytes += Buffer.byteLength(JSON.stringify(rec));
    while (state.mem.length > MEM_MAX_ENTRIES || state.memBytes > MEM_MAX_BYTES) {
        state.memBytes -= Buffer.byteLength(JSON.stringify(state.mem.shift()));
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

module.exports = {
    // 纯函数区
    resolveCaptureDir, maskHeaders, fileDateOf, makeName,
    // 状态机区（checkExpiry/armTimer 供测试假计时与缩短窗口重挂）
    createState, enable, disable, extend, checkExpiry, armTimer,
    noteStreamPoll, pushMem, memMetaSince, getDetail, reqInc, reqDec,
};
