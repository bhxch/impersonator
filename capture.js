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

module.exports = { resolveCaptureDir, maskHeaders, fileDateOf, makeName };
