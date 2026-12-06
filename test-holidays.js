// test-holidays.js
// holidays 模块单元测试:payload 解析校验、isOffDay 查询语义(true/false/null)、
// ensureYears 跳过已有、拉取失败记 lastError 不抛出。fetch 全程注入,零真实网络。
// 运行:node --test test-holidays.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createHolidayCalendar, parseYearPayload } = require('./holidays');

const PAYLOAD_2026 = {
    days: [
        { name: '元旦', date: '2026-01-01', isOffDay: true },
        { name: '春节', date: '2026-02-16', isOffDay: true },
        { name: '春节补班', date: '2026-02-07', isOffDay: false },
        { name: '周末', date: '2026-01-03', isOffDay: true },
    ],
};

describe('parseYearPayload', () => {
    it('合法 payload → off 集合只收 isOffDay:true', () => {
        const r = parseYearPayload(2026, PAYLOAD_2026);
        assert.equal(r.off.size, 3);
        assert.ok(r.off.has('2026-01-01') && r.off.has('2026-01-03') && r.off.has('2026-02-16'));
        assert.ok(!r.off.has('2026-02-07'), '补班日不得进休息日集合');
        assert.ok(r.fetchedAt > 0);
    });
    it('缺 days/非数组/空数组 → 抛错', () => {
        assert.throws(() => parseYearPayload(2026, {}), /days/);
        assert.throws(() => parseYearPayload(2026, { days: 'x' }), /days/);
        assert.throws(() => parseYearPayload(2026, { days: [] }), /days/);
    });
    it('元素非法/越年日期/重复日期 → 抛错', () => {
        assert.throws(() => parseYearPayload(2026, { days: [{ date: '2026-1-1', isOffDay: true }] }), /非法/);
        assert.throws(() => parseYearPayload(2026, { days: [{ date: '2026-01-01', isOffDay: 'yes' }] }), /非法/);
        assert.throws(() => parseYearPayload(2026, { days: [{ date: '2025-12-31', isOffDay: true }] }), /越年/);
        assert.throws(() => parseYearPayload(2026, {
            days: [
                { date: '2026-01-01', isOffDay: true },
                { date: '2026-01-01', isOffDay: false },
            ],
        }), /重复日期/);
    });
});

describe('createHolidayCalendar', () => {
    function respOf(json, ok = true, status = ok ? 200 : 500) {
        return { ok, status, json: async () => json };
    }
    it('isOffDay 语义:法定节假日 true/补班 false/普通周末 true(日历推断)/普通工作日 false/未覆盖年工作日 null', async () => {
        const cal = createHolidayCalendar(async (url) => {
            assert.ok(url.includes('holiday-cn@master/2026.json'), `应走 jsDelivr 按年 URL: ${url}`);
            return respOf(PAYLOAD_2026);
        });
        await cal.ensureYears(2026, 2026);
        assert.equal(cal.isOffDay('2026-01-01'), true);   // 法定节假日
        assert.equal(cal.isOffDay('2026-02-07'), false);  // 调休补班(周六) → 工作日
        assert.equal(cal.isOffDay('2026-01-03'), true);   // 登记的休息日
        assert.equal(cal.isOffDay('2026-01-04'), true);   // 普通周日(不在 JSON,日历推断)
        assert.equal(cal.isOffDay('2026-03-02'), false);  // 普通周一
        assert.equal(cal.isOffDay('2027-01-02'), true);   // 未覆盖年份的周六 → 仍推断为休息
        assert.equal(cal.isOffDay('2027-01-04'), null);   // 未覆盖年份的周二 → 照拦方向
    });
    it('ensureYears 跳过已有年份(不重复拉取);refreshYears 硬刷新', async () => {
        let fetches = 0;
        const makePayload = (y) => ({ days: [{ name: 'x', date: `${y}-01-01`, isOffDay: true }] });
        const cal = createHolidayCalendar(async (url) => {
            fetches++;
            const y = Number(url.match(/(\d{4})\.json$/)[1]);
            return respOf(makePayload(y)); // 按年份生成合法 payload(跨年数据会被解析拒绝)
        });
        await cal.ensureYears(2026, 2027);
        assert.equal(fetches, 2, '两个年份各拉一次');
        await cal.ensureYears(2026, 2027);
        assert.equal(fetches, 2, '已就绪年份不再拉取');
        await cal.refreshYears(2026, 2027);
        assert.equal(fetches, 4, '硬刷新无条件重拉');
    });
    it('拉取失败不抛出:lastError 记录、状态暴露、旧数据保留', async () => {
        let bad = true;
        const cal = createHolidayCalendar(async () => {
            if (bad) return respOf({}, false, 503);
            return respOf(PAYLOAD_2026);
        });
        await cal.ensureYears(2026, 2026);
        const st = cal.status();
        assert.equal(st.ready, false);
        assert.ok(st.lastError && /503/.test(st.lastError.message), 'lastError 记录失败原因');
        // 数据恢复后:refreshYear 成功清 lastError,查询就绪
        bad = false;
        await cal.refreshYears(2026, 2026);
        const st2 = cal.status();
        assert.equal(st2.ready, true);
        assert.equal(st2.lastError, null);
        assert.equal(st2.offDays.includes('2026-01-01'), true);
    });
});
