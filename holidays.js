// holidays.js — 中国法定节假日日历（holiday-cn 数据源）
// 职责：按序从多源（网络 URL 模板 / 本地目录）拉取 NateScarlet/holiday-cn 按年 JSON
//       （{ days: [{name, date:'YYYY-MM-DD', isOffDay: true=休息日|false=调休补班日}, ...] }），
//       解析出各年休息日集合，提供 O(1) 的 isOffDay(dateStr) 查询与状态快照。热路径（peak
//       闸门节假日过滤）只做内存 Set 查表；拉取只发生在启动与每日刷新（异步旁路，失败不抛出、
//       不阻塞转发），网络源带 10s 超时。
// 多源回退：sources 为有序数组，每年拉取逐源尝试、首个成功即用，全部失败才记该年失败，
//       各源错误聚合成一条消息（源1[network]: …; 源2[local]: …）。
// 降级方向（计费安全）：数据缺失/不可达/未覆盖的年份一律按「普通日」处理（isOffDay 返回 null，
//       调用方照拦）——真节假日误拦不亏钱（彼时 DeepSeek 本就按错峰价计费），工作日误放行
//       才是真金白银的高峰价。任何失败都不回滚已缓存数据（沿用上次成功版本，告警含义是
//       「数据陈旧化、跟进不到年中调整」，不是「数据没了」），lastError 经 status() 暴露给
//       管理页亮告警。
// pending 语义：未来年份全源 404/ENOENT 且无缓存 → 属「国务院未公布」的预期态，归入 pending
//       中性集合、不计告警（公布当日由每日刷新自动收录）；跨年翻转成当前年后仍缺数据 →
//       转 lastError 照常告警。pending 与 lastError 可并存（pending 年份遇网络故障照记）。
// 可注入：createHolidayCalendar(sources, io)，io = { fetch?, readFile?, now? }，
//       缺省全局 fetch / fs.promises.readFile / new Date()。

const fs = require('fs');
const path = require('path');

const HOLIDAY_CN_URL = 'https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json';
const FETCH_TIMEOUT_MS = 10000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 校验并解析单年 payload → { off: Set<休息日>, seen: Set<全部登记日>, fetchedAt }。
 * holiday-cn 只登记法定节假日与调休补班日——普通周末不在 JSON 里（调用方按日历推断）。
 * 形态/越年/重复日期一律抛错（由 refreshYear 捕获记入 lastError，不外抛）。
 */
function parseYearPayload(year, payload) {
    if (!payload || !Array.isArray(payload.days) || payload.days.length === 0) {
        throw new Error(`holiday-cn ${year}: 缺 days 数组`);
    }
    const off = new Set();
    const seen = new Set();
    for (const d of payload.days) {
        if (!d || typeof d.date !== 'string' || !DATE_RE.test(d.date) || typeof d.isOffDay !== 'boolean') {
            throw new Error(`holiday-cn ${year}: days 元素非法 [${JSON.stringify(d)}]`);
        }
        if (!d.date.startsWith(String(year) + '-')) {
            throw new Error(`holiday-cn ${year}: 越年数据 [${d.date}]`);
        }
        if (seen.has(d.date)) {
            throw new Error(`holiday-cn ${year}: 重复日期 [${d.date}]`);
        }
        seen.add(d.date);
        if (d.isOffDay) off.add(d.date);
    }
    return { off, seen, fetchedAt: Date.now() };
}

/**
 * 日历实例工厂。sources 为有序数据源（每年按序逐源尝试，首个成功即用）：
 *   [{ type:'network', urlTemplate:'…{year}…' } | { type:'local', dir:'…' }, ...]，
 *   非数组/空数组 → 缺省 jsDelivr 单源。io 可注入（测试）：fetch/readFile/now 缺省
 *   全局 fetch / fs.promises.readFile / new Date()。
 *   线程模型：单线程事件循环内 Set 读写原子；refreshYear 无并发收敛（ensureYears/refreshYears
 *   均 Promise.all 裸并发），靠写幂等（成功才 set）与调用方低频（每日 tick/换源重建）兜住。
 */
function createHolidayCalendar(sources, io) {
    const srcs = Array.isArray(sources) && sources.length > 0
        ? sources
        : [{ type: 'network', urlTemplate: HOLIDAY_CN_URL }];
    const hooks = io || {};
    const fetchFn = hooks.fetch || ((u, o) => fetch(u, o));
    const readFileFn = hooks.readFile || ((p) => fs.promises.readFile(p, 'utf8'));
    const nowFn = hooks.now || (() => new Date());
    const years = new Map();   // year → { off: Set<'YYYY-MM-DD'>, fetchedAt: ms }
    const pending = new Set(); // 「未公布」年份（未来年全源 404/ENOENT 且无缓存）
    let lastError = null;      // 最近一次拉取失败 { year, message, at }；仅同年成功清除（跨年成功不抹他年告警，单槽位被其他年失败覆盖属既有语义）

    async function refreshYear(year) {
        const errors = [];
        for (const src of srcs) {
            try {
                let parsed;
                if (src.type === 'local') {
                    // 尾随斜杠交给 path.join 消化；JSON 解析失败同样算该源失败，继续下一源
                    parsed = parseYearPayload(year, JSON.parse(await readFileFn(path.join(src.dir, `${year}.json`))));
                } else {
                    const url = src.urlTemplate.split('{year}').join(String(year));
                    const resp = await fetchFn(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
                    if (!resp.ok) {
                        throw Object.assign(new Error(`HTTP ${resp.status}`), { notFound: resp.status === 404 });
                    }
                    parsed = parseYearPayload(year, await resp.json());
                }
                years.set(year, parsed);
                pending.delete(year);
                // lastError 按年清除：仅同年成功才清——并发/先后多年刷新时，任一年的成功
                // 不得抹掉另一年的失败告警（失败仍覆盖单槽位，属既有语义）
                if (lastError && lastError.year === year) lastError = null;
                return true;
            } catch (e) {
                // 单源失败记入本轮尝试、继续下一源；404/ENOENT 打 notFound 标记供全源
                // 失败后分类。消息提取容错（注入的 readFile 可能抛非 Error 形态）：
                // 有 string message 用之；否则有 code 用「code <值>」；否则 String(e) 兜底
                const message = e && typeof e.message === 'string' && e.message
                    ? e.message
                    : (e && e.code !== undefined ? `code ${e.code}` : String(e));
                errors.push({
                    message,
                    notFound: Boolean(e && (e.notFound === true || e.code === 'ENOENT')),
                });
            }
        }
        // 全源失败：缓存不回滚，按聚合错误分类——
        //   全源 404/ENOENT（未公布类）且是无缓存的未来年 → pending 中性态，不告警；
        //   其余（任一源网络/5xx/解析故障、当前年 404、已有缓存年数据消失）→ lastError
        const message = errors.map((e, i) => `源${i + 1}[${srcs[i].type}]: ${e.message}`).join('; ');
        const allNotFound = errors.every((e) => e.notFound);
        if (allNotFound && year > nowFn().getFullYear() && !years.has(year)) {
            pending.add(year);
            return false;
        }
        lastError = { year, message, at: Date.now() };
        return false;
    }

    // 确保 [fromYear, toYear] 各年有数据；已有数据的年跳过（刷新节奏由调用方定时全量重拉）
    async function ensureYears(fromYear, toYear) {
        const jobs = [];
        for (let y = fromYear; y <= toYear; y++) {
            if (!years.has(y)) jobs.push(refreshYear(y));
        }
        await Promise.all(jobs);
        return jobs.length;
    }

    // 硬刷新区间各年（每日定时调用；国务院年中调整/纠错数据以最新 CDN 内容为准）
    async function refreshYears(fromYear, toYear) {
        const jobs = [];
        for (let y = fromYear; y <= toYear; y++) jobs.push(refreshYear(y));
        await Promise.all(jobs);
    }

    // 休息日判定：true=休息日（放行） false=工作日（照拦） null=未知（数据缺失年份的工作日，
    // 照拦方向）。holiday-cn 只登记法定节假日与调休补班日：登记内按 isOffDay；未登记日期是
    // 普通周末 → 按日历推断为休息日，普通工作日 → false；数据缺失年份的周末同理推断，
    // 工作日无法确认真假 → null（照拦）
    function isOffDay(dateStr) {
        const wd = new Date(dateStr + 'T00:00:00Z').getUTCDay();
        const isWeekend = wd === 0 || wd === 6;
        const y = years.get(Number(dateStr.slice(0, 4)));
        if (!y) return isWeekend ? true : null;
        if (y.off.has(dateStr)) return true;      // 法定节假日（含调休连休的周末）
        if (y.seen.has(dateStr)) return false;    // 调休补班日（登记为工作日）
        return isWeekend ? true : false;          // 未登记：周末=休息，其余=工作日
    }

    // 状态快照（管理页 config 暴露）：offDays 供前端面板做本地「段内/段外」判定；
    // pending 为「未公布」年份中性集合（升序，不亮告警）；sources 回显生效数据源次序
    function status() {
        const out = {
            provider: 'cn',
            ready: years.size > 0,
            years: [],
            offDays: [],
            pending: [...pending].sort((a, b) => a - b),
            sources: srcs.map((s) => (s.type === 'local'
                ? { type: s.type, dir: s.dir }
                : { type: s.type, urlTemplate: s.urlTemplate })),
            lastError,
        };
        for (const [year, y] of years) {
            out.years.push({ year, fetchedAt: y.fetchedAt, count: y.off.size });
            for (const d of y.off) out.offDays.push(d);
        }
        out.offDays.sort();
        return out;
    }

    return { ensureYears, refreshYears, isOffDay, status };
}

// 缺省单例展开仅为兼容保留（生产热路径不经此单例——impersonator 以 config 源列表构造自有实例）；
// createHolidayCalendar 供测试注入 io 与运行时按配置构造
module.exports = {
    createHolidayCalendar,
    parseYearPayload,
    HOLIDAY_CN_URL,
    ...createHolidayCalendar(),
};
