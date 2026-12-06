// test-holidays.js
// holidays 模块单元测试:payload 解析校验、isOffDay 查询语义(true/false/null)、
// 多源按序回退、pending(次年未公布)分类、lastError 聚合与缓存不回滚。
// fetch/readFile/now 全程经 io 注入,零真实网络。
// 运行:node --test tests/unit/test-holidays.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createHolidayCalendar, parseYearPayload } = require('../../src/holidays');

const PAYLOAD_2026 = {
    days: [
        { name: '元旦', date: '2026-01-01', isOffDay: true },
        { name: '春节', date: '2026-02-16', isOffDay: true },
        { name: '春节补班', date: '2026-02-07', isOffDay: false },
        { name: '周末', date: '2026-01-03', isOffDay: true },
    ],
};

// 按年份生成单日合法 payload(跨年数据会被解析拒绝)
function payloadOf(y) {
    return { days: [{ name: 'x', date: `${y}-01-01`, isOffDay: true }] };
}

function respOf(json, ok = true, status = ok ? 200 : 500) {
    return { ok, status, json: async () => json };
}

// fs 风格 ENOENT(真实 readFile 错误带 code)
function enoentErr() {
    return Object.assign(new Error('no such file'), { code: 'ENOENT' });
}

const NOW_2027 = () => new Date('2027-06-15T00:00:00Z');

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
    const NET_TPL = 'https://cdn/hc/{year}.json';

    // ---- 现有用例迁移(新签名 createHolidayCalendar(sources, io))----

    it('isOffDay 语义:法定节假日 true/补班 false/普通周末 true(日历推断)/普通工作日 false/未覆盖年工作日 null', async () => {
        let called = '';
        const cal = createHolidayCalendar([{ type: 'network', urlTemplate: NET_TPL }], {
            fetch: async (url) => { called = url; return respOf(PAYLOAD_2026); },
        });
        await cal.ensureYears(2026, 2026);
        assert.equal(called, 'https://cdn/hc/2026.json', '按模板替换 {year} 拉取');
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
        const cal = createHolidayCalendar([{ type: 'network', urlTemplate: NET_TPL }], {
            fetch: async (url) => {
                fetches++;
                const y = Number(url.match(/(\d{4})\.json$/)[1]);
                return respOf(payloadOf(y));
            },
        });
        await cal.ensureYears(2026, 2027);
        assert.equal(fetches, 2, '两个年份各拉一次');
        await cal.ensureYears(2026, 2027);
        assert.equal(fetches, 2, '已就绪年份不再拉取');
        await cal.refreshYears(2026, 2027);
        assert.equal(fetches, 4, '硬刷新无条件重拉');
    });

    it('拉取失败不抛出:lastError 记录、状态暴露、旧数据保留,恢复后清零', async () => {
        let bad = true;
        const cal = createHolidayCalendar([{ type: 'network', urlTemplate: NET_TPL }], {
            fetch: async () => (bad ? respOf({}, false, 503) : respOf(PAYLOAD_2026)),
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

    // ---- 简报新增用例 1-10 ----

    it('1 多源链:首源失败次源成功 → 无告警,数据生效,后续源未触碰', async () => {
        const fetchUrls = [];
        const readPaths = [];
        let thirdCalled = 0;
        const cal = createHolidayCalendar([
            { type: 'network', urlTemplate: NET_TPL },
            { type: 'local', dir: '/hc' },
            { type: 'network', urlTemplate: 'https://third/{year}.json' },
        ], {
            fetch: async (url) => {
                fetchUrls.push(url);
                if (url.startsWith('https://third/')) thirdCalled++;
                return respOf({}, false, 503);
            },
            readFile: async (p) => { readPaths.push(p); return JSON.stringify(PAYLOAD_2026); },
        });
        await cal.refreshYears(2026, 2026);
        const st = cal.status();
        assert.equal(st.lastError, null, '首源成功即该年成功,无告警');
        assert.ok(st.offDays.includes('2026-01-01'), '次源数据生效');
        assert.equal(thirdCalled, 0, '第三源不得被触碰');
        assert.deepEqual(fetchUrls, ['https://cdn/hc/2026.json'], '仅首源发起网络请求');
        assert.deepEqual(readPaths, ['/hc/2026.json'], '次源按序尝试');
        assert.deepEqual(st.sources, [
            { type: 'network', urlTemplate: NET_TPL },
            { type: 'local', dir: '/hc' },
            { type: 'network', urlTemplate: 'https://third/{year}.json' },
        ], 'status().sources 回显生效数据源次序');
    });

    it('2 全源失败 → lastError 聚合各源(源N[type]: 原因)', async () => {
        const cal = createHolidayCalendar([
            { type: 'network', urlTemplate: NET_TPL },
            { type: 'local', dir: '/hc' },
        ], {
            fetch: async () => respOf({}, false, 503),
            readFile: async () => { throw new Error('存储故障'); },
        });
        await cal.refreshYears(2026, 2026);
        const st = cal.status();
        assert.ok(st.lastError, '全源失败要告警');
        const msg = st.lastError.message;
        assert.ok(msg.includes('源1[network]'), msg);
        assert.ok(msg.includes('源2[local]'), msg);
        assert.ok(/503/.test(msg) && /存储故障/.test(msg), '各源失败原因入聚合消息');
        assert.equal(st.lastError.year, 2026);
        assert.ok(st.lastError.at > 0);
    });

    it('2b 全源失败聚合容错非 Error 抛出物:{code:ENOENT} → "code ENOENT",不出现 [object Object]', async () => {
        const cal = createHolidayCalendar([
            { type: 'network', urlTemplate: NET_TPL },
            { type: 'local', dir: '/hc' },
        ], {
            fetch: async () => respOf({}, false, 503),
            // 非 Error 形态(注入的 readFile 可能抛任意值):无 message、有 code
            readFile: async () => { throw { code: 'ENOENT' }; },
            now: NOW_2027,
        });
        await cal.refreshYears(2027, 2027); // 任一源非 notFound(503)→ 不进 pending,记 lastError
        const st = cal.status();
        assert.ok(st.lastError, '全源失败要告警');
        const msg = st.lastError.message;
        assert.ok(/HTTP 503/.test(msg), `聚合消息含网络源原因:${msg}`);
        assert.ok(msg.includes('code ENOENT'), `聚合消息容错有 code 无 message 的抛出物:${msg}`);
        assert.ok(!msg.includes('[object Object]'), `不得出现 String(对象) 兜底产物:${msg}`);
    });

    it('2c lastError 按年清除:跨年成功不抹他年告警(回归钉),仅同年成功清除', async () => {
        let fail2028 = true;
        const cal = createHolidayCalendar([
            { type: 'network', urlTemplate: NET_TPL },
            { type: 'local', dir: '/hc' },
        ], {
            fetch: async (url) => {
                if (url.includes('2028')) return fail2028 ? respOf({}, false, 503) : respOf(payloadOf(2028));
                return respOf(payloadOf(2027));
            },
            readFile: async () => { throw enoentErr(); },
            now: NOW_2027,
        });
        await cal.refreshYears(2028, 2028); // 2028 全源失败(503 非未公布类)→ 记 lastError
        let st = cal.status();
        assert.ok(st.lastError && st.lastError.year === 2028, '前置:2028 失败入告警');
        await cal.refreshYears(2027, 2027); // 2027 成功:旧行为无条件清 lastError 会抹掉 2028 告警
        st = cal.status();
        assert.ok(st.lastError && st.lastError.year === 2028, '跨年成功不得抹他年失败告警');
        fail2028 = false;
        await cal.refreshYears(2028, 2028); // 2028 同年成功 → 清除
        st = cal.status();
        assert.equal(st.lastError, null, '仅同年成功才清除');
        assert.ok(st.offDays.includes('2028-01-01'), '2028 数据生效');
    });

    it('3 pending:未来年全源 404/ENOENT 归 pending 不告警;真故障照记 lastError', async () => {
        let failCurrent = false;
        const cal = createHolidayCalendar([
            { type: 'network', urlTemplate: NET_TPL },
            { type: 'local', dir: '/hc' },
        ], {
            fetch: async (url) => {
                if (url.includes('2028')) return respOf({}, false, 404);
                return failCurrent ? respOf({}, false, 500) : respOf(payloadOf(2027));
            },
            readFile: async () => { throw enoentErr(); },
            now: NOW_2027,
        });
        await cal.refreshYears(2027, 2028);
        let st = cal.status();
        assert.deepEqual(st.pending, [2028], '未来年全源 404/ENOENT → pending');
        assert.equal(st.lastError, null, '未公布是预期态,不计告警');
        failCurrent = true;
        await cal.refreshYears(2027, 2027);
        st = cal.status();
        assert.ok(st.lastError && /HTTP 500/.test(st.lastError.message), '任一源 5xx → 照常告警');
        assert.ok(!st.pending.includes(2027), '当前年不进 pending');
        assert.equal(cal.isOffDay('2027-01-01'), true, '失败不清已有缓存');
    });

    it('4 当前年全源 404/ENOENT → lastError(不归 pending)', async () => {
        const cal = createHolidayCalendar([
            { type: 'network', urlTemplate: NET_TPL },
            { type: 'local', dir: '/hc' },
        ], {
            fetch: async () => respOf({}, false, 404),
            readFile: async () => { throw enoentErr(); },
            now: NOW_2027,
        });
        await cal.refreshYears(2027, 2027);
        const st = cal.status();
        assert.ok(st.lastError && /404/.test(st.lastError.message), '当前年缺数据属真告警');
        assert.ok(!st.pending.includes(2027));
    });

    it('5 有缓存年份全源失败:旧数据照用 + lastError(缓存不回滚)', async () => {
        let fail = false;
        const cal = createHolidayCalendar([{ type: 'network', urlTemplate: NET_TPL }], {
            fetch: async () => (fail ? respOf({}, false, 404) : respOf(PAYLOAD_2026)),
            now: () => new Date('2026-06-15T00:00:00Z'),
        });
        await cal.ensureYears(2026, 2026);
        assert.equal(cal.isOffDay('2026-01-01'), true);
        fail = true;
        await cal.refreshYears(2026, 2026);
        assert.equal(cal.isOffDay('2026-01-01'), true, '失败沿用上次成功版本');
        const st = cal.status();
        assert.ok(st.lastError && /404/.test(st.lastError.message), '已发布数据消失属异常,要告警');
    });

    it('6 pending 年份遇网络故障 → lastError 照记且 pending 保留', async () => {
        let netFail = false;
        const cal = createHolidayCalendar([
            { type: 'network', urlTemplate: NET_TPL },
            { type: 'local', dir: '/hc' },
        ], {
            fetch: async () => {
                if (netFail) throw new Error('网络断开');
                return respOf({}, false, 404);
            },
            readFile: async () => { throw enoentErr(); },
            now: NOW_2027,
        });
        await cal.refreshYears(2028, 2028); // 全源 404/ENOENT → pending
        assert.ok(cal.status().pending.includes(2028));
        netFail = true;
        await cal.refreshYears(2028, 2028); // 网络故障 → lastError,pending 不清
        const st = cal.status();
        assert.ok(st.lastError && /网络断开/.test(st.lastError.message), '网络故障要响');
        assert.ok(st.pending.includes(2028), '网络故障不清 pending');
    });

    it('7 成功刷新清双态:pending 移除 + lastError 清空', async () => {
        let mode = '404'; // '404' | 'net' | 'ok'
        const cal = createHolidayCalendar([
            { type: 'network', urlTemplate: NET_TPL },
            { type: 'local', dir: '/hc' },
        ], {
            fetch: async () => {
                if (mode === '404') return respOf({}, false, 404);
                if (mode === 'net') throw new Error('网络断开');
                return respOf(payloadOf(2028));
            },
            readFile: async () => { throw enoentErr(); },
            now: NOW_2027,
        });
        await cal.refreshYears(2028, 2028); // 全源 404/ENOENT → pending
        mode = 'net';
        await cal.refreshYears(2028, 2028); // 网络故障 → lastError(与 pending 并存)
        const mid = cal.status();
        assert.ok(mid.pending.includes(2028) && mid.lastError, '前置:pending+lastError 并存');
        mode = 'ok';
        await cal.refreshYears(2028, 2028); // 成功 → 双清
        const st = cal.status();
        assert.equal(st.lastError, null);
        assert.ok(!st.pending.includes(2028), '成功移出 pending');
        assert.ok(st.offDays.includes('2028-01-01'), '数据生效');
    });

    it('8 跨年翻转:pending 年份成为当前年后仍未公布 → 转 lastError', async () => {
        let nowYear = 2027;
        const cal = createHolidayCalendar([{ type: 'network', urlTemplate: NET_TPL }], {
            fetch: async () => respOf({}, false, 404),
            now: () => new Date(`${nowYear}-06-15T00:00:00Z`),
        });
        await cal.refreshYears(2028, 2028);
        assert.ok(cal.status().pending.includes(2028));
        assert.equal(cal.status().lastError, null);
        nowYear = 2028;
        await cal.refreshYears(2028, 2028);
        const st = cal.status();
        assert.ok(st.lastError && /404/.test(st.lastError.message), '翻转后当前年 404 是真告警');
        assert.ok(st.pending.includes(2028), '翻转后 pending 可保留(并存)');
    });

    it('9 本地源:尾随斜杠 dir 拼出规范路径;ENOENT 同 404 语义', async () => {
        const readPaths = [];
        const cal = createHolidayCalendar([{ type: 'local', dir: '/hc/' }], {
            readFile: async (p) => {
                readPaths.push(p);
                if (p.endsWith('2029.json')) throw { code: 'ENOENT' }; // 非 Error 形态也须识别
                return JSON.stringify(payloadOf(2028));
            },
            now: NOW_2027,
        });
        await cal.refreshYears(2028, 2028);
        assert.equal(readPaths[0], '/hc/2028.json', 'path.join 消化尾随斜杠');
        assert.ok(cal.status().offDays.includes('2028-01-01'), '本地源数据生效');
        await cal.refreshYears(2029, 2029);
        const st = cal.status();
        assert.ok(st.pending.includes(2029), '本地 ENOENT 归 notFound(未来年 → pending)');
        assert.equal(st.lastError, null);
    });

    it('10 URL 模板 {year} 全替换;fetch 收到 10s 超时 signal', async () => {
        const calls = [];
        const cal = createHolidayCalendar([{ type: 'network', urlTemplate: 'https://x/{year}/y/{year}.json' }], {
            fetch: async (url, opts) => { calls.push({ url, opts }); return respOf(payloadOf(2026)); },
        });
        await cal.refreshYears(2026, 2026);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, 'https://x/2026/y/2026.json', '两处 {year} 均替换');
        assert.ok(calls[0].opts && calls[0].opts.signal, 'fetch 须收到超时 signal');
    });
});
