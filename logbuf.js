// logbuf.js
// console 环形缓冲：monkey-patch console.log/warn/error 双写内存环形缓冲，
// journald 仍经原函数收到全部输出（原参数透传，行为不变）。
// 管理页日志 API（Task 9 路由）与 reload 接线（Task 11）消费。

const util = require('util');

const LEVELS = { log: 'info', warn: 'warn', error: 'error' }; // console 方法名 → 缓冲级别

const DEFAULT_CAP = 1000; // 容量非法时的兜底（正常路径 config intEnv 已钳 [100,100000]）

let patched = null; // 本模块装上的 patch 函数，用于探测 console 是否被外部换回
let originals = null; // patch 前的三个原 console 函数
let ring = []; // 固定容量环形数组（随写入稀疏填槽），head 为下一写入槽
let head = 0;
let count = 0; // 实际条数（≤ cap）
let cap = DEFAULT_CAP; // 当前容量
let seq = 0; // 全局序号：reset 不回退（增量拉取按 since 轮询，序号复用会错乱）

// 容量守卫：非有限值（install(undefined) 等）或 <1 一律回退默认——
// 否则缓冲静默无限增长，取模还会产生 NaN 下标
function normCap(n) {
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_CAP;
}

// （重）开环形缓冲：换容量必然整体清空（与旧 buf=[] 语义一致）
function alloc(n) {
    ring = [];
    head = 0;
    count = 0;
    cap = n;
}

function record(level, args) {
    seq += 1;
    ring[head] = { seq, t: new Date().toISOString(), level, msg: util.format(...args) };
    head = (head + 1) % cap; // 满：覆盖最旧槽位并前进（O(1)，无 splice 搬移）
    if (count < cap) count += 1;
}

function makePatch(method, orig) {
    return (...args) => {
        record(LEVELS[method], args);
        orig.apply(console, args); // 原参数透传，journald 输出不变
    };
}

/**
 * 安装 patch 并重开纪元（清缓冲、seq 归零、设容量，容量非法回退默认）。
 * 进程内只应在启动调用一次；重复调用（测试重装）不叠加 patch——
 * console 被外部还原过则重新保存原函数再 patch。
 * 三方法整体判断：外部只还原部分方法会让新 patch 叠在残留 patch 上（双记），
 * 生产仅启动 install 一次，此处不逐方法修补。
 * 返回句柄 { reset, entries }，与模块级同名函数等效。
 */
function install(bufferSize) {
    if (!patched || console.log !== patched.log || console.warn !== patched.warn || console.error !== patched.error) {
        originals = [console.log, console.warn, console.error];
        patched = {
            log: makePatch('log', originals[0]),
            warn: makePatch('warn', originals[1]),
            error: makePatch('error', originals[2]),
        };
        console.log = patched.log;
        console.warn = patched.warn;
        console.error = patched.error;
    }
    alloc(normCap(bufferSize));
    seq = 0;
    return { reset, entries };
}

/**
 * 清空缓冲并变更容量（reload 后调）。seq 继续单调，不归零。
 */
function reset(bufferSize) {
    alloc(normCap(bufferSize));
}

/**
 * 取 since 之后的条目（seq > since）与最新序号，供增量轮询。
 * 返回条目为浅克隆，外部改写不污染缓冲。
 */
function entries(since = 0) {
    const start = (head - count + cap) % cap; // 最旧条目槽位
    const out = [];
    for (let i = 0; i < count; i++) {
        const e = ring[(start + i) % cap];
        if (e.seq > since) out.push({ ...e });
    }
    return { entries: out, lastSeq: seq };
}

module.exports = { install, reset, entries };
