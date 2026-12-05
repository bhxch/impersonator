// logbuf.js
// console 环形缓冲：monkey-patch console.log/warn/error 双写内存环形缓冲，
// journald 仍经原函数收到全部输出（原参数透传，行为不变）。
// 管理页日志 API（Task 9 路由）与 reload 接线（Task 11）消费。

const util = require('util');

const LEVELS = { log: 'info', warn: 'warn', error: 'error' };

let patched = null; // 本模块装上的 patch 函数，用于探测 console 是否被外部换回
let originals = null; // patch 前的三个原 console 函数
let buf = []; // 环形数组：push 后超容量从头裁剪
let cap = 0; // 当前容量（钳制由调用方保证，config intEnv 已限 [100,100000]）
let seq = 0; // 全局序号：reset 不回退（增量拉取按 since 轮询，序号复用会错乱）

function record(level, args) {
    seq += 1;
    buf.push({ seq, t: new Date().toISOString(), level, msg: util.format(...args) });
    if (buf.length > cap) buf.splice(0, buf.length - cap); // 超容量丢最旧
}

function makePatch(level, orig) {
    return (...args) => {
        record(level, args);
        orig.apply(console, args); // 原参数透传，journald 输出不变
    };
}

/**
 * 安装 patch 并重开纪元（清缓冲、seq 归零、设容量）。进程内只应在启动调用一次；
 * 重复调用（测试重装）不叠加 patch——console 被外部还原过则重新保存原函数再 patch。
 * 返回句柄 { reset, entries }，与模块级同名函数等效。
 */
function install(bufferSize) {
    if (!patched || console.log !== patched.log || console.warn !== patched.warn || console.error !== patched.error) {
        originals = [console.log, console.warn, console.error];
        patched = {
            log: makePatch('info', originals[0]),
            warn: makePatch('warn', originals[1]),
            error: makePatch('error', originals[2]),
        };
        console.log = patched.log;
        console.warn = patched.warn;
        console.error = patched.error;
    }
    buf = [];
    seq = 0;
    cap = bufferSize;
    return { reset, entries };
}

/**
 * 清空缓冲并变更容量（reload 后调）。seq 继续单调，不归零。
 */
function reset(bufferSize) {
    buf = [];
    cap = bufferSize;
}

/**
 * 取 since 之后的条目（seq > since）与最新序号，供增量轮询。
 */
function entries(since = 0) {
    return { entries: buf.filter(e => e.seq > since), lastSeq: seq };
}

module.exports = { install, reset, entries };
