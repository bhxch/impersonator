// peak.js — 高峰时段(peak hours)纯函数核心
// 职责:peak 配置校验/解析(validatePeakConfig/parsePeakConfig)、时区墙钟分钟(minuteOfDayInTz)、
//       ISO 星期(isoWeekdayInTz)、窗口数学(inWindow/windowDayMatch/activeWindow/windowEndMs/
//       computeOnceUntilMs/retryAfterSec)、绑定键与闸门命中(bindingKey/pickGateHit)。
// 周几(days):每窗可选 ISO 星期数组 1=周一..7=周日,缺省=每天。归属按「起点日」——跨午夜窗的
//       凌晨段归昨日起点日(周五 22:00–次日 02:00 days=[5]:周六 00:30 仍在窗,周六 22:00 不在窗,
//       那属于周六自己的发生日)。
// 零依赖:不 require 任何模块,时区运算只用 Intl.DateTimeFormat(tz 别名如 'utc' 一并交给 Intl 处理);
//       config 接线(Task 2)与请求热路径闸门、管理路由(后续任务)消费。
// 近似取舍(DST):tz 墙钟分钟 ↔ epoch 的互算采用「首估 + ±1h 三点采样 offset + 回读合法性校验」的
//       候选枚举——fall-back 重复墙钟小时的两次现身均可命中(min>now 取正确者);spring-forward
//       不存在的墙钟分钟(缺口窗)当日不产生合法候选,当日起点/在窗结束以「首估回退」给近似值
//       (误差 ≤ 一次切换幅度、方向不早于物理结束),结束的「下一次出现」语义仅对窗外/次日候选成立。
//       残余近似:假设任一日至多一次幅度 ≤60min 的时制切换(现行真实时区均满足);历史政策性偏移
//       跳变、切换时刻偏离常规 01:00–04:00 窗的极端时区不在保证范围。

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/; // 严格两位 HH:MM(拒 '8:30'、'24:00')
const MAX_WINDOWS = 16; // 窗口数上限(下限 1):封顶配置复杂度
const DAY_CN = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']; // 窗口 days 的中文名(1=周一..7=周日)

/**
 * 校验 peak 配置,非法抛 Error(消息以 label 开头);p 为 null/undefined 直接返回(未配置合法)。
 * 顺序:对象形状 → 未知键拒绝(白名单 tz/windows/holiday/spillMin)→ spillMin 范围 → windows
 * 数组 1..16 → 每窗 HH:MM 严格两位 → start≠end → 重叠检测(按溢出延伸后的窗口)→ tz 经 Intl
 * 校验(不自做白名单,别名交给 Intl)。
 * holiday:可选 'cn'(排除中国法定节假日,休息日放行/补班与未知照拦,数据源 holiday-cn);
 * 其他值/其他 Key 拒绝。
 * spillMin:窗口溢出分钟数——实际拦截窗口在配置窗口基础上前后各延伸 spillMin 分钟
 * (如官方 01:00–04:00 + 1 → 00:59–04:01);缺省 DEFAULT_SPILL=1,显式 0 关闭。
 */
const MAX_SPILL = 30; // 溢出定位为分钟级缓冲,过大失去意义
const DEFAULT_SPILL = 1;

function spillOf(p) {
    return p.spillMin == null ? DEFAULT_SPILL : p.spillMin;
}

function validatePeakConfig(p, label) {
    if (p == null) return;
    if (typeof p !== 'object' || Array.isArray(p)) {
        throw new Error(`${label}: peak 配置须为对象,收到 [${typeof p}]`);
    }
    for (const k of Object.keys(p)) {
        if (k !== 'tz' && k !== 'windows' && k !== 'holiday' && k !== 'spillMin') {
            throw new Error(`${label}: peak 含未知字段 [${k}](仅允许 tz/windows/holiday/spillMin)`);
        }
    }
    if (p.spillMin != null && (!Number.isInteger(p.spillMin) || p.spillMin < 0 || p.spillMin > MAX_SPILL)) {
        throw new Error(`${label}: peak spillMin 须为 0..${MAX_SPILL} 的整数(窗口前后各延伸的分钟数),收到 [${JSON.stringify(p.spillMin)}]`);
    }
    if (p.holiday != null && p.holiday !== 'cn') {
        throw new Error(`${label}: peak holiday 仅支持 'cn'(排除中国法定节假日),收到 [${JSON.stringify(p.holiday)}]`);
    }
    parseWindowMinutes(p.windows, label, spillOf(p)); // windows 全部校验(数组/格式/相等/延伸后重叠)
    if (p.tz != null) {
        try {
            new Intl.DateTimeFormat('en', { timeZone: p.tz });
        } catch (e) {
            throw new Error(`${label}: peak tz 时区非法 [${p.tz}]`);
        }
    }
}

/**
 * 解析 peak 配置 → null | { tz, holiday: 'cn'|null, spill, windows: [{startMin,endMin,days?}],
 * windowsRaw: [{start,end,days?}] }。null/undefined → null;先全量校验再解析。
 * windows 为溢出延伸并模 1440 归一后的分钟窗(判定/Retry-After/赦免的单一出处——跨午夜、
 * 跨日延伸由此自然表达);windowsRaw 保留原始 'HH:MM'/days 供管理页回显;spill 为生效溢出值
 * (缺省 DEFAULT_SPILL),管理页据此展示延伸后窗口。
 */
function parsePeakConfig(p, label) {
    if (p == null) return null;
    validatePeakConfig(p, label);
    const spill = spillOf(p);
    const windows = parseWindowMinutes(p.windows, label, spill);
    return {
        tz: p.tz || null,
        holiday: p.holiday === 'cn' ? 'cn' : null,
        spill,
        windows,
        windowsRaw: windows.map((w, i) => ({
            start: p.windows[i].start,
            end: p.windows[i].end,
            ...(w.days ? { days: w.days } : {}),
        })),
    };
}

// windows 数组校验 + 'HH:MM' → 分钟数(应用 spill 延伸并模 1440 归一):数组须 1..16 个;
// 每窗 start/end 严格两位 HH:MM;延伸后 start===end(窗长+2spill 恰为 24h 的退化形态)抛错;
// 重叠检测在延伸后的窗口上做:跨午夜窗归一化为 [startMin,1440) 与 [0,endMin) 两段,全部段
// 两两判交(s1<e2 && s2<e1,相邻端点不算交)。校验失败抛 Error(消息以 label 开头)。
function parseWindowMinutes(windows, label, spill = 0) {
    if (!Array.isArray(windows) || windows.length < 1 || windows.length > MAX_WINDOWS) {
        throw new Error(`${label}: peak windows 须为 1..${MAX_WINDOWS} 个 {start,end} 窗口的数组`);
    }
    const norm = m => ((m % 1440) + 1440) % 1440;
    const mins = windows.map(w => {
        if (!w || typeof w !== 'object' || !HHMM_RE.test(w.start) || !HHMM_RE.test(w.end)) {
            throw new Error(`${label}: 窗口须为 'HH:MM' 形态的 {start,end}(严格两位),收到 [${JSON.stringify(w)}]`);
        }
        for (const k of Object.keys(w)) { // 每窗对象白名单:start/end/days,未知键拒绝(T1-1)
            if (k !== 'start' && k !== 'end' && k !== 'days') {
                throw new Error(`${label}: 窗口含未知字段 [${k}](仅允许 start/end/days)`);
            }
        }
        let days;
        if (w.days != null) {
            if (!Array.isArray(w.days) || w.days.length < 1 || w.days.length > 7
                || w.days.some(x => !Number.isInteger(x) || x < 1 || x > 7)) {
                throw new Error(`${label}: 窗口 days 须为 1..7 的整数数组(1=周一..7=周日),收到 [${JSON.stringify(w.days)}]`);
            }
            days = [...new Set(w.days)].sort((a, b) => a - b);
        }
        const rawStart = Number(w.start.slice(0, 2)) * 60 + Number(w.start.slice(3));
        const rawEnd = Number(w.end.slice(0, 2)) * 60 + Number(w.end.slice(3));
        if (rawStart === rawEnd) throw new Error(`${label}: 窗口 start 不得等于 end [${w.start}]`);
        // 溢出延伸 + 模 1440 归一:直窗起端前移跨日/尾端后移跨日自然落进跨午夜窗表达,
        // 判定/Retry-After/赦免的现有跨午夜语义全部适用;days 缺省下前后语义等价无歧义,
        // 带 days 时延伸跨日段归属起点日(与跨午夜窗「起点日归属」既有语义一致)
        const startMin = norm(rawStart - spill);
        const endMin = norm(rawEnd + spill);
        if (startMin === endMin) throw new Error(`${label}: 窗口延伸后长度为 0(窗长恰为 24h−2×spill) [${w.start}–${w.end} +${spill}min]`);
        return { startMin, endMin, ...(days ? { days } : {}) };
    });
    // 归一化为线段后两两判交(线段记录来源窗口下标,重叠报错回显两窗原始 HH:MM);
    // 跨午夜窗的两段来自同窗,因 startMin>endMin 恒不相交,混入无碍
    const segs = []; // [startMin, endMin, 源窗口下标]
    for (let wi = 0; wi < mins.length; wi++) {
        const { startMin, endMin } = mins[wi];
        if (startMin < endMin) segs.push([startMin, endMin, wi]);
        else { segs.push([startMin, 1440, wi]); segs.push([0, endMin, wi]); }
    }
    for (let i = 0; i < segs.length; i++) {
        for (let j = i + 1; j < segs.length; j++) {
            if (segs[i][0] < segs[j][1] && segs[j][0] < segs[i][1]) {
                const a = windows[segs[i][2]];
                const b = windows[segs[j][2]];
                throw new Error(`${label}: 窗口重叠: ${a.start}–${a.end} 与 ${b.start}–${b.end}(配置错误,拒绝启动)`);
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

// ms 时刻 tz(为 null 时本地)的 ISO 星期(1=周一..7=周日):取墙钟 Y/M/D 后按 UTC 日历反推,
// 不需要额外的 Intl 调用。
function isoWeekdayInTz(tz, ms) {
    const { y, mo, d } = ymdInTz(tz, ms);
    return ((new Date(Date.UTC(y, mo - 1, d)).getUTCDay() + 6) % 7) + 1;
}

// 窗口发生日的星期匹配(days 缺省=每天):归属按「起点日」——跨午夜窗的凌晨段(m < endMin)
// 归昨日起点日(isoWd=1 的昨日=周日 7)。inWindow 已确保 m 在窗,此处只问发生日。
function windowDayMatch(win, m, isoWd) {
    if (!win.days) return true;
    const startWd = win.startMin > win.endMin && m < win.endMin
        ? (isoWd === 1 ? 7 : isoWd - 1)
        : isoWd;
    return win.days.indexOf(startWd) !== -1;
}

// Y/M/D(+dayShift 天)→ 规范 'YYYY-MM-DD'(Date.UTC 归一跨月/跨年)
function fmtYmd(y, mo, d, dayShift) {
    const t = new Date(Date.UTC(y, mo - 1, d + (dayShift || 0)));
    return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}

// 休息日过滤(holiday:'cn'):发生日为休息日(holidayLookup 返回 true)→ 放行;补班日/普通日照拦;
// lookup 缺失或返回 null(该年数据缺失/拉取失败)→ 同向照拦(计费安全降级,见 holidays.js 头注释:
// 真节假日误拦不亏钱——彼时上游本就错峰价;工作日误放行才是高峰价)。发生日按「起点日」取,
// 跨午夜窗凌晨段取昨日的 Y-M-D。
function windowHolidayMatch(win, m, parsedPeak, nowMs, holidayLookup) {
    if (parsedPeak.holiday !== 'cn' || !holidayLookup) return true;
    const { y, mo, d } = ymdInTz(parsedPeak.tz, nowMs);
    const spill = win.startMin > win.endMin && m < win.endMin;
    return holidayLookup(fmtYmd(y, mo, d, spill ? -1 : 0)) !== true;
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

// tz 当地「anchor 日期 ±dayOffset 天」那日 minute 分钟的所有合法 epoch 候选(去重):
// 先取首估 E1 = guess − offset(guess),再在 E1±1h 三点采样 offset 各产出一个候选,
// 以「候选回读墙钟须恰为 minute」过滤非法值。正常时刻三值合一;fall-back 重复小时两个
// offset 各命中一次现身;spring-forward 不存在的分钟(缺口)当日候选全部非法 → 返回空数组,
// 由上层按缺口回退兜底(见 gapFallbackEpoch 与头部近似取舍)。
function epochCandidatesForTzMinute(tz, anchorMs, minute, dayOffset) {
    const { y, mo, d } = ymdInTz(tz, anchorMs);
    const guess = Date.UTC(y, mo - 1, d + dayOffset, Math.floor(minute / 60), minute % 60);
    const e1 = guess - tzOffsetMs(tz, guess);
    const seen = new Set();
    const out = [];
    for (const base of [e1 - 3600e3, e1, e1 + 3600e3]) {
        const t = guess - tzOffsetMs(tz, base);
        if (!seen.has(t) && minuteOfDayInTz(tz, t) === minute) {
            seen.add(t);
            out.push(t);
        }
    }
    return out;
}

// 缺口窗回退:spring-forward 缺口内的墙钟分钟(如 NY '02:30')在切换日不存在,合法候选必空
// (回读校验必滤),以 refMs 处 offset 旧式单次换算给出该日的近似时刻——落点距物理时刻
// ≤ 一次切换幅度,且方向不早于物理时刻(切换日 in-window/窗起点 refMs 恒在切换前,
// offset 取切换前值,结果 ≥ 跳变时刻),计费安全(豁免/Retry-After 不会短于真实在窗时长)。
function gapFallbackEpoch(tz, anchorMs, minute, dayOffset, refMs) {
    const { y, mo, d } = ymdInTz(tz, anchorMs);
    return Date.UTC(y, mo - 1, d + dayOffset, Math.floor(minute / 60), minute % 60) - tzOffsetMs(tz, refMs);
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
 * nowMs 所在的活动窗(墙钟分钟/发生日星期/休息日过滤全命中即返回该窗),不在任何窗 → null。
 * holidayLookup 见 windowHolidayMatch(activeWindow/computeOnceUntilMs/retryAfterSec 为管理页
 * 与赦免时点消费,同样按休息日放行)。
 */
function activeWindow(parsedPeak, nowMs, holidayLookup) {
    const m = minuteOfDayInTz(parsedPeak.tz, nowMs);
    const wd = isoWeekdayInTz(parsedPeak.tz, nowMs);
    return parsedPeak.windows.find(
        w => inWindow(m, w) && windowDayMatch(w, m, wd) && windowHolidayMatch(w, m, parsedPeak, nowMs, holidayLookup),
    ) || null;
}

/**
 * 当前窗次结束时刻的 epoch ms:枚举 endMin 落在当日/次日的合法候选(DST 重复小时的两次现身
 * 各为候选),取大于 now 的最小者;某日候选为空(endMin 落在 spring-forward 缺口,当日墙钟分钟
 * 不存在)时以该日回退近似值参评——在窗路径取到「本次窗次近似结束」而非跳到次日窗次,
 * once 赦免/Retry-After 不跨后续窗次(计费安全)。
 * 直窗/跨午夜统一处理——直窗的次日候选必晚于当日候选,取最小后语义不变。
 */
function windowEndMs(parsedPeak, win, nowMs) {
    let best = Infinity;
    for (const dayOffset of [0, 1]) {
        const cands = epochCandidatesForTzMinute(parsedPeak.tz, nowMs, win.endMin, dayOffset);
        const list = cands.length ? cands : [gapFallbackEpoch(parsedPeak.tz, nowMs, win.endMin, dayOffset, nowMs)];
        for (const t of list) {
            if (t > nowMs && t < best) best = t;
        }
    }
    return best;
}

// 下一将开始的窗次:对每窗 startMin 枚举当日/次日/第三日([0,1,2],第三日覆盖「起止同落缺口」
// 这类切换日窗次整体缺席的极端配置)的合法开始候选,取大于 now 的最小开始时刻;
// 其结束 = 直窗同日 endMin、跨午夜窗次日凌晨(endMin 的 dayOffset + 1),在该日的结束候选中取
// 大于该次开始的最小者;该日候选为空(endMin 落缺口)时以 startMs 处 offset 首估回退近似结束,
// 窗次不丢弃——丢弃会使 computeOnceUntilMs/retryAfterSec 空指针,或令豁免跨到后续窗次。
// 起点候选为空(startMin 落缺口,F5 与结束侧对称)同理以 anchor 处 offset 回退:now 早于跳变时
// 落点 ≥ 物理开窗(= 跳变时刻),now 已过跳变时回退值必落过去而被 >now 过滤,让位真实候选;
// 起点仅影响窗次选择与结束过滤,计费口径(闸门分钟判定/豁免终点)不依赖它。
// 全部结束候选不晚于开始时放弃该候选(Math.min 空集为 Infinity,不得入榜)。
function nextWindowOccurrence(parsedPeak, nowMs, holidayLookup) {
    const { y, mo, d } = ymdInTz(parsedPeak.tz, nowMs);
    // 候选起点日的星期与日期:锚点日 + dayOffset 天,按 UTC 日历反推(days 过滤 + 休息日跳过)
    const wdOfOffset = off => ((new Date(Date.UTC(y, mo - 1, d + off)).getUTCDay() + 6) % 7) + 1;
    let best = null;
    for (const win of parsedPeak.windows) {
        // 周几窗最长间隔 7 天(全周单日窗),offset 0..7 覆盖「今日+7」;无 days 窗保持 0..2
        // (三日覆盖「起止同落缺口」的切换日极端配置)
        const maxOffset = win.days ? 7 : 2;
        for (let dayOffset = 0; dayOffset <= maxOffset; dayOffset++) {
            const candidateWd = wdOfOffset(dayOffset);
            if (win.days && win.days.indexOf(candidateWd) === -1) continue;
            // 休息日跳过:该日闸门本就不触发(holiday:'cn'),once/Retry-After 不指向永不命中的窗次;
            // lookup 缺失/null(数据缺失)按普通日参与(计费安全降级,与闸门同向)
            const isRestDay = parsedPeak.holiday === 'cn' && holidayLookup
                && holidayLookup(fmtYmd(y, mo, d, dayOffset)) === true;
            if (isRestDay) continue;
            let starts = epochCandidatesForTzMinute(parsedPeak.tz, nowMs, win.startMin, dayOffset);
            if (!starts.length) starts = [gapFallbackEpoch(parsedPeak.tz, nowMs, win.startMin, dayOffset, nowMs)];
            for (const startMs of starts) {
                if (startMs <= nowMs) continue;
                const endDayOffset = win.startMin < win.endMin ? dayOffset : dayOffset + 1;
                let ends = epochCandidatesForTzMinute(parsedPeak.tz, nowMs, win.endMin, endDayOffset);
                if (!ends.length) ends = [gapFallbackEpoch(parsedPeak.tz, nowMs, win.endMin, endDayOffset, startMs)];
                const endMs = Math.min(...ends.filter(t => t > startMs));
                if (!Number.isFinite(endMs)) continue;
                if (!best || startMs < best.startMs) best = { win, startMs, endMs };
            }
        }
    }
    return best;
}

/**
 * once/until 赦免时点(spec §5.3):在窗内 → 当前窗次结束;窗外 → 下一将开始窗次的结束。
 * 三日窗枚举下 nextWindowOccurrence 不会返回 null(任一合法配置的窗在任意非切换日必出现,
 * 三日中至少两日非切换日);null 守卫为纯防御,发生时即时过期(方向安全,不放大豁免)。
 */
function computeOnceUntilMs(parsedPeak, nowMs, holidayLookup) {
    const win = activeWindow(parsedPeak, nowMs, holidayLookup);
    if (win) return windowEndMs(parsedPeak, win, nowMs);
    const next = nextWindowOccurrence(parsedPeak, nowMs, holidayLookup);
    return next ? next.endMs : nowMs;
}

/**
 * Retry-After 秒数:距「当前窗次(在窗时)或下一窗次(窗外时)结束」的秒数向上取整,
 * 钳制 ≥1(毫秒级余量也至少等 1 秒)。热路径只在窗内命中时调用,窗外分支为防御语义。
 */
function retryAfterSec(parsedPeak, nowMs, holidayLookup) {
    const win = activeWindow(parsedPeak, nowMs, holidayLookup);
    const next = win ? null : nextWindowOccurrence(parsedPeak, nowMs, holidayLookup);
    const endMs = win ? windowEndMs(parsedPeak, win, nowMs) : (next ? next.endMs : nowMs);
    return Math.max(1, Math.ceil((endMs - nowMs) / 1000));
}

/**
 * peak 绑定键:backend → 'b:<id>';endpoint → 'e:<path>';mapping → 'm:<epPath>::<pattern>'。
 * 未知 level 抛错(调用点全部为字面量合法值,静默落 mapping 分支只会掩盖调用方 bug)。
 */
function bindingKey(level, a, b) {
    if (level === 'backend') return 'b:' + a;
    if (level === 'endpoint') return 'e:' + a;
    if (level === 'mapping') return 'm:' + a + '::' + b;
    throw new Error(`bindingKey: 未知 level [${String(level)}](仅允许 backend|endpoint|mapping)`);
}

/**
 * 窗口摘要（人可读）：命中的窗次形如 `09:00–18:00±15m(周一/三/五)`。
 *   - 起止取**原始** 'HH:MM'（用户配的形态）——解析后的 startMin/endMin 已含 spill 延伸，
 *     直接印出来会看到 08:45–18:15 这样的"非用户配置值"，反而对不上配置；
 *   - spill>0 时标 `±Nm`（延伸量，读者据此知道实际拦截窗比配置窗宽）；
 *   - days 存在时标中文星期（1=周一..7=周日）。
 * 摘要用于拒答日志与排障：只报级别/目标时无法定位"撞的是哪个窗"。
 * idx 为解析后 windows 的下标（windowsRaw 与 windows 按下标一一对应）。
 */
function windowSummary(parsedPeak, idx) {
    const raw = parsedPeak && parsedPeak.windowsRaw && parsedPeak.windowsRaw[idx];
    if (!raw) return '';
    let s = `${raw.start}–${raw.end}`;
    if (parsedPeak.spill > 0) s += `±${parsedPeak.spill}m`;
    if (Array.isArray(raw.days) && raw.days.length) {
        s += `(${raw.days.map(d => DAY_CN[d] || `周${d}`).join('/')})`;
    }
    return s;
}

/**
 * 闸门命中:candidates 为细到粗有序的 [{level,key,peak}],返回首个「在窗(时刻+发生日星期+
 * 休息日过滤)且豁免已过期(exemptLookup(key) ≤ now)」的 {level,key,peak,retryAfterSec,
 * windowSummary};全被赦免/全不在窗 → null。holidayLookup 见 windowHolidayMatch(impersonator
 * 接线 holidays 模块的 isOffDay;缺失即按普通日照拦)。
 */
function pickGateHit(candidates, nowMs, exemptLookup, holidayLookup) {
    for (const c of candidates) {
        if (exemptLookup(c.key) > nowMs) continue; // 赦免未过期(含未来时点):该层放行,不再下探
        const m = minuteOfDayInTz(c.peak.tz, nowMs);
        const wd = isoWeekdayInTz(c.peak.tz, nowMs);
        const idx = c.peak.windows.findIndex(
            w => inWindow(m, w) && windowDayMatch(w, m, wd) && windowHolidayMatch(w, m, c.peak, nowMs, holidayLookup),
        );
        if (idx < 0) continue; // 不在窗(时刻/发生日/休息日任一不匹配):该层放行,下探更粗层
        return {
            level: c.level, key: c.key, peak: c.peak,
            retryAfterSec: retryAfterSec(c.peak, nowMs, holidayLookup),
            windowSummary: windowSummary(c.peak, idx),
        };
    }
    return null;
}

module.exports = {
    validatePeakConfig,
    parsePeakConfig,
    minuteOfDayInTz,
    isoWeekdayInTz,
    inWindow,
    windowDayMatch,
    activeWindow,
    windowEndMs,
    computeOnceUntilMs,
    retryAfterSec,
    bindingKey,
    pickGateHit,
    windowSummary,
};
