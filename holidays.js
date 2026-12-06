// holidays.js — 中国法定节假日日历（holiday-cn 数据源）
// 职责：从 jsDelivr CDN 拉取 NateScarlet/holiday-cn 按年 JSON（{ days: [{name, date:'YYYY-MM-DD',
//       isOffDay: true=休息日|false=调休补班日}, ...] }），解析出各年休息日集合，提供 O(1) 的
//       isOffDay(dateStr) 查询与状态快照。热路径（peak 闸门节假日过滤）只做内存 Set 查表；
//       网络拉取只发生在启动与每日刷新（异步旁路，失败不抛出、不阻塞转发）。
// 降级方向（计费安全）：数据缺失/不可达/未覆盖的年份一律按「普通日」处理（isOffDay 返回 null，
//       调用方照拦）——真节假日误拦不亏钱（彼时 DeepSeek 本就按错峰价计费），工作日误放行
//       才是真金白银的高峰价。lastError/状态经 status() 暴露给管理页亮告警。
// 可注入：createHolidayCalendar(fetchImpl) 便于测试与未来替换数据源。

const HOLIDAY_CN_URL = 'https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 校验并解析单年 payload → { off: Set<'YYYY-MM-DD'>, fetchedAt: ms }。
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
    return { off, fetchedAt: Date.now() };
}

/**
 * 日历实例工厂。fetchImpl 可注入（测试/换源），缺省全局 fetch（Bun 原生）。
 * 线程模型：单线程事件循环内 Set 读写原子；refreshYear 并发由 refreshing Promise 收敛。
 */
function createHolidayCalendar(fetchImpl) {
    const fetchFn = fetchImpl || ((u) => fetch(u));
    const years = new Map(); // year → { off: Set<'YYYY-MM-DD'>, fetchedAt: ms }
    let lastError = null;    // 最近一次拉取失败 { year, message, at }；成功即清

    async function refreshYear(year) {
        try {
            const resp = await fetchFn(`${HOLIDAY_CN_URL}/${year}.json`);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const payload = await resp.json();
            years.set(year, parseYearPayload(year, payload));
            lastError = null;
            return true;
        } catch (e) {
            lastError = { year, message: e.message, at: Date.now() };
            return false;
        }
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

    // true=休息日（不拦） false=调休补班日/普通日（照拦） null=该年数据缺失（照拦）
    function isOffDay(dateStr) {
        const y = years.get(Number(dateStr.slice(0, 4)));
        if (!y) return null;
        return y.off.has(dateStr) ? true : false;
    }

    // 状态快照（管理页 config 暴露）：offDays 供前端面板做本地「段内/段外」判定
    function status() {
        const out = { provider: 'cn', ready: years.size > 0, years: [], offDays: [], lastError };
        for (const [year, y] of years) {
            out.years.push({ year, fetchedAt: y.fetchedAt, count: y.off.size });
            for (const d of y.off) out.offDays.push(d);
        }
        out.offDays.sort();
        return out;
    }

    return { ensureYears, refreshYears, isOffDay, status };
}

// 默认单例（impersonator 直接消费 isOffDay/status/refreshYears/ensureYears）；
// createHolidayCalendar 供测试注入 fetch
module.exports = {
    createHolidayCalendar,
    parseYearPayload,
    HOLIDAY_CN_URL,
    ...createHolidayCalendar(),
};
