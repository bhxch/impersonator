// peak.js — 高峰时段(peak hours)纯函数核心
// 职责:peak 配置校验/解析(validatePeakConfig/parsePeakConfig)、时区墙钟分钟(minuteOfDayInTz)、
//       窗口数学(inWindow/activeWindow/windowEndMs/computeOnceUntilMs/retryAfterSec)、
//       绑定键与闸门命中(bindingKey/pickGateHit)。
// 零依赖:不 require 任何模块,时区运算只用 Intl.DateTimeFormat(tz 别名如 'utc' 一并交给 Intl 处理);
//       config 接线(Task 2)与请求热路径闸门、管理路由(后续任务)消费。
// 近似取舍:tz 墙钟分钟 ↔ epoch 的互算均取 anchor 时刻的 UTC 偏移——若窗口起止时刻与 anchor 恰跨
//       DST 切换边界,求得的结束/开始时刻可有 ±60min 偏差(高峰拒答场景可接受,不做逐时刻 offset 迭代)。

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/; // 严格两位 HH:MM(拒 '8:30'、'24:00')
const MAX_WINDOWS = 16; // 窗口数上限(下限 1):封顶配置复杂度

/**
 * 校验 peak 配置,非法抛 Error(消息以 label 开头);p 为 null/undefined 直接返回(未配置合法)。
 * 顺序:对象形状 → 未知键拒绝(白名单 tz/windows)→ windows 数组 1..16 → 每窗 HH:MM 严格两位
 * → start≠end → 重叠检测 → tz 经 Intl 校验(不自做白名单,别名交给 Intl)。
 */
function validatePeakConfig(p, label) {
    if (p == null) return;
    if (typeof p !== 'object' || Array.isArray(p)) {
        throw new Error(`${label}: peak 配置须为对象,收到 [${typeof p}]`);
    }
    for (const k of Object.keys(p)) {
        if (k !== 'tz' && k !== 'windows') throw new Error(`${label}: peak 含未知字段 [${k}](仅允许 tz/windows)`);
    }
    parseWindowMinutes(p.windows, label); // windows 全部校验(数组/格式/相等/重叠),此处只问是否抛错
    if (p.tz != null) {
        try {
            new Intl.DateTimeFormat('en', { timeZone: p.tz });
        } catch (e) {
            throw new Error(`${label}: peak tz 时区非法 [${p.tz}]`);
        }
    }
}

/**
 * 解析 peak 配置 → null | { tz: string|null, windows: [{startMin,endMin}], windowsRaw: [{start,end}] }。
 * null/undefined → null;先全量校验再解析;windowsRaw 保留原始 'HH:MM' 供管理页回显。
 */
function parsePeakConfig(p, label) {
    if (p == null) return null;
    validatePeakConfig(p, label);
    return {
        tz: p.tz || null,
        windows: parseWindowMinutes(p.windows, label),
        windowsRaw: p.windows.map(w => ({ start: w.start, end: w.end })),
    };
}

// windows 数组校验 + 'HH:MM' → 分钟数:数组须 1..16 个;每窗 start/end 严格两位 HH:MM 且 start≠end;
// 重叠检测:跨午夜窗归一化为 [startMin,1440) 与 [0,endMin) 两段,全部段两两判交(s1<e2 && s2<e1,
// 相邻端点不算交)。校验失败抛 Error(消息以 label 开头)。
function parseWindowMinutes(windows, label) {
    if (!Array.isArray(windows) || windows.length < 1 || windows.length > MAX_WINDOWS) {
        throw new Error(`${label}: peak windows 须为 1..${MAX_WINDOWS} 个 {start,end} 窗口的数组`);
    }
    const mins = windows.map(w => {
        if (!w || typeof w !== 'object' || !HHMM_RE.test(w.start) || !HHMM_RE.test(w.end)) {
            throw new Error(`${label}: 窗口须为 'HH:MM' 形态的 {start,end}(严格两位),收到 [${JSON.stringify(w)}]`);
        }
        const startMin = Number(w.start.slice(0, 2)) * 60 + Number(w.start.slice(3));
        const endMin = Number(w.end.slice(0, 2)) * 60 + Number(w.end.slice(3));
        if (startMin === endMin) throw new Error(`${label}: 窗口 start 不得等于 end [${w.start}]`);
        return { startMin, endMin };
    });
    // 归一化为线段后两两判交;跨午夜窗的两段来自同窗,因 startMin>endMin 恒不相交,混入无碍
    const segs = [];
    for (const { startMin, endMin } of mins) {
        if (startMin < endMin) segs.push([startMin, endMin]);
        else { segs.push([startMin, 1440]); segs.push([0, endMin]); }
    }
    for (let i = 0; i < segs.length; i++) {
        for (let j = i + 1; j < segs.length; j++) {
            if (segs[i][0] < segs[j][1] && segs[j][0] < segs[i][1]) {
                throw new Error(`${label}: peak 窗口时间重叠(配置错误,拒绝启动)`);
            }
        }
    }
    return mins;
}

/**
 * nowMs 在 tz(为 null 时用本地时区)的当日分钟数 0..1439。
 * hour % 24:个别 ICU 对午夜输出 '24',归一回 0。
 */
function minuteOfDayInTz(tz, nowMs) {
    const opts = { hour12: false, hour: '2-digit', minute: '2-digit' };
    if (tz != null) opts.timeZone = tz;
    let hour = 0;
    let minute = 0;
    for (const part of new Intl.DateTimeFormat('en-US', opts).formatToParts(new Date(nowMs))) {
        if (part.type === 'hour') hour = Number(part.value) % 24;
        else if (part.type === 'minute') minute = Number(part.value);
    }
    return hour * 60 + minute;
}

// tz 本地墙钟的年月日(formatToParts 取 Y/M/D)
function ymdInTz(tz, ms) {
    const opts = { year: 'numeric', month: '2-digit', day: '2-digit' };
    if (tz != null) opts.timeZone = tz;
    const map = {};
    for (const part of new Intl.DateTimeFormat('en-US', opts).formatToParts(new Date(ms))) {
        map[part.type] = part.value;
    }
    return { y: Number(map.year), mo: Number(map.month), d: Number(map.day) };
}

// ms 时刻 tz(为 null 时本地)的 UTC 偏移毫秒数:tz 本地墙钟视作 UTC 与真实 epoch 之差
function tzOffsetMs(tz, ms) {
    const opts = { year: 'numeric', month: '2-digit', day: '2-digit', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' };
    if (tz != null) opts.timeZone = tz;
    const map = {};
    for (const part of new Intl.DateTimeFormat('en-US', opts).formatToParts(new Date(ms))) {
        map[part.type] = part.value;
    }
    return Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day), Number(map.hour) % 24, Number(map.minute), Number(map.second)) - ms;
}

// tz 当地「anchor 日期 ±dayOffset 天」那日的 minute 分钟对应的 epoch ms(offset 取 anchor 时刻,见头部近似取舍)
function epochForTzMinute(tz, anchorMs, minute, dayOffset) {
    const { y, mo, d } = ymdInTz(tz, anchorMs);
    return Date.UTC(y, mo - 1, d + dayOffset, Math.floor(minute / 60), minute % 60) - tzOffsetMs(tz, anchorMs);
}

/**
 * minute 是否落在窗内:含头不含尾;跨午夜窗(startMin>endMin)为 m ≥ startMin || m < endMin。
 */
function inWindow(minute, win) {
    return win.startMin < win.endMin
        ? minute >= win.startMin && minute < win.endMin
        : minute >= win.startMin || minute < win.endMin;
}

/**
 * nowMs 所在的活动窗(当日墙钟分钟命中即返回该窗),不在任何窗 → null。
 */
function activeWindow(parsedPeak, nowMs) {
    const m = minuteOfDayInTz(parsedPeak.tz, nowMs);
    return parsedPeak.windows.find(w => inWindow(m, w)) || null;
}

/**
 * 当前窗次结束时刻的 epoch ms:枚举 endMin 落在当日/次日的候选(跨午夜窗同式),取大于 now 的最小者。
 * 直窗/跨午夜统一处理——直窗的次日候选必晚于当日候选,取最小后语义不变。
 */
function windowEndMs(parsedPeak, win, nowMs) {
    let best = Infinity;
    for (const dayOffset of [0, 1]) {
        const t = epochForTzMinute(parsedPeak.tz, nowMs, win.endMin, dayOffset);
        if (t > nowMs && t < best) best = t;
    }
    return best;
}

// 下一将开始的窗次:对每窗 startMin 枚举当日/次日,取大于 now 的最小开始时刻;
// 其结束 = 直窗同日 endMin、跨午夜窗次日凌晨(endMin 的 dayOffset + 1)。无窗恒在未来不成立,不设兜底。
function nextWindowOccurrence(parsedPeak, nowMs) {
    let best = null;
    for (const win of parsedPeak.windows) {
        for (const dayOffset of [0, 1]) {
            const startMs = epochForTzMinute(parsedPeak.tz, nowMs, win.startMin, dayOffset);
            if (startMs <= nowMs) continue;
            const endMs = epochForTzMinute(parsedPeak.tz, nowMs, win.endMin, win.startMin < win.endMin ? dayOffset : dayOffset + 1);
            if (!best || startMs < best.startMs) best = { win, startMs, endMs };
        }
    }
    return best;
}

/**
 * once/until 赦免时点(spec §5.3):在窗内 → 当前窗次结束;窗外 → 下一将开始窗次的结束。
 */
function computeOnceUntilMs(parsedPeak, nowMs) {
    const win = activeWindow(parsedPeak, nowMs);
    if (win) return windowEndMs(parsedPeak, win, nowMs);
    return nextWindowOccurrence(parsedPeak, nowMs).endMs;
}

/**
 * Retry-After 秒数:距「当前窗次(在窗时)或下一窗次(窗外时)结束」的秒数向上取整,
 * 钳制 ≥1(毫秒级余量也至少等 1 秒)。热路径只在窗内命中时调用,窗外分支为防御语义。
 */
function retryAfterSec(parsedPeak, nowMs) {
    const win = activeWindow(parsedPeak, nowMs);
    const endMs = win ? windowEndMs(parsedPeak, win, nowMs) : nextWindowOccurrence(parsedPeak, nowMs).endMs;
    return Math.max(1, Math.ceil((endMs - nowMs) / 1000));
}

/**
 * peak 绑定键:backend → 'b:<id>';endpoint → 'e:<path>';mapping → 'm:<epPath>::<pattern>'。
 */
function bindingKey(level, a, b) {
    if (level === 'backend') return 'b:' + a;
    if (level === 'endpoint') return 'e:' + a;
    return 'm:' + a + '::' + b;
}

/**
 * 闸门命中:candidates 为细到粗有序的 [{level,key,peak}],返回首个「在窗且豁免已过期
 * (exemptLookup(key) ≤ now)」的 {level,key,peak,retryAfterSec};全被豁免/全不在窗 → null。
 */
function pickGateHit(candidates, nowMs, exemptLookup) {
    for (const c of candidates) {
        if (exemptLookup(c.key) > nowMs) continue; // 赦免未过期(含未来时点):该层放行,不再下探
        const m = minuteOfDayInTz(c.peak.tz, nowMs);
        const win = c.peak.windows.find(w => inWindow(m, w));
        if (!win) continue; // 不在窗:该层放行,下探更粗层
        return { level: c.level, key: c.key, peak: c.peak, retryAfterSec: retryAfterSec(c.peak, nowMs) };
    }
    return null;
}

module.exports = {
    validatePeakConfig,
    parsePeakConfig,
    minuteOfDayInTz,
    inWindow,
    activeWindow,
    windowEndMs,
    computeOnceUntilMs,
    retryAfterSec,
    bindingKey,
    pickGateHit,
};
