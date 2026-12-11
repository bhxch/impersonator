// test-peak.js
// peak 模块单元测试:配置校验/解析、时区墙钟分钟、窗口数学(含跨午夜)、绑定键与闸门命中。
// 运行:node --test tests/unit/test-peak.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const peak = require('../../src/peak');
const hm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

describe('validatePeakConfig/parsePeakConfig', () => {
    const P = { tz: 'UTC', spillMin: 0, windows: [{ start: '09:00', end: '10:00' }] };
    it('合法 peak 解析为分钟数并保留原始窗口', () => {
        const r = peak.parsePeakConfig(P, 'x');
        assert.deepEqual(r.windows, [{ startMin: 540, endMin: 600 }]);
        assert.deepEqual(r.windowsRaw, [{ start: '09:00', end: '10:00' }]);
        assert.equal(r.tz, 'UTC');
    });
    it('null/缺席 → null；非对象/含未知键 → 抛错', () => {
        assert.equal(peak.parsePeakConfig(null, 'x'), null);
        assert.throws(() => peak.parsePeakConfig(false, 'x'), /x/);
        assert.throws(() => peak.parsePeakConfig({ ...P, evil: 1 }, 'x'), /未知字段|evil/);
    });
    it('窗口格式：HH:MM 严格两位、start≠end、1..16 个', () => {
        assert.throws(() => peak.parsePeakConfig({ windows: [{ start: '8:30', end: '09:00' }] }, 'x'), /x/);
        assert.throws(() => peak.parsePeakConfig({ windows: [{ start: '09:00', end: '09:00' }] }, 'x'), /x/);
        assert.throws(() => peak.parsePeakConfig({ windows: [] }, 'x'), /x/);
        const many = { windows: Array.from({ length: 17 }, (_, i) => ({ start: hm(i), end: hm(i + 1) })) };
        assert.throws(() => peak.parsePeakConfig(many, 'x'), /x/);
    });
    it('tz：非法抛错；大小写别名规范化可用', () => {
        assert.throws(() => peak.parsePeakConfig({ tz: 'No/Such', windows: [{ start: '09:00', end: '10:00' }] }, 'x'), /x/);
        assert.doesNotThrow(() => peak.parsePeakConfig({ tz: 'utc', windows: [{ start: '09:00', end: '10:00' }] }, 'x'));
    });
    it('窗口重叠拒绝（含跨午夜归一化）；相邻不拒', () => {
        const ov = { spillMin: 0, windows: [{ start: '08:00', end: '10:00' }, { start: '09:00', end: '12:00' }] };
        assert.throws(() => peak.parsePeakConfig(ov, 'x'), /重叠/);
        const ovWrap = { spillMin: 0, windows: [{ start: '22:00', end: '02:00' }, { start: '01:00', end: '03:00' }] };
        assert.throws(() => peak.parsePeakConfig(ovWrap, 'x'), /重叠/);
        const adj = { spillMin: 0, windows: [{ start: '08:00', end: '09:00' }, { start: '09:00', end: '10:00' }] };
        assert.doesNotThrow(() => peak.parsePeakConfig(adj, 'x'));
    });
    it('spillMin:缺省 1 物化延伸;显式 0 关闭;非法值拒绝', () => {
        // 缺省 1:09:00–10:00 → 08:59–10:01(实际拦截窗口)
        const d = peak.parsePeakConfig({ tz: 'UTC', windows: [{ start: '09:00', end: '10:00' }] }, 'x');
        assert.deepEqual(d.windows, [{ startMin: 539, endMin: 601 }]);
        assert.equal(d.spill, 1);
        assert.deepEqual(d.windowsRaw, [{ start: '09:00', end: '10:00' }], 'windowsRaw 保留原值');
        // 显式 0:原样
        const z = peak.parsePeakConfig({ tz: 'UTC', spillMin: 0, windows: [{ start: '09:00', end: '10:00' }] }, 'x');
        assert.deepEqual(z.windows, [{ startMin: 540, endMin: 600 }]);
        // 非法:非整数/负/超上限/字符串
        for (const bad of [-1, 1.5, '2', 31]) {
            assert.throws(
                () => peak.parsePeakConfig({ tz: 'UTC', spillMin: bad, windows: [{ start: '09:00', end: '10:00' }] }, 'x'),
                /spillMin/,
                `spillMin=${JSON.stringify(bad)} 应拒绝`,
            );
        }
    });
    it('spillMin 延伸物化:跨午夜归一;延伸后间隔 < 2×spill 的窗口重叠拒绝', () => {
        // 23:50–23:59 +20 → 起点 23:30(1410)、终点次日 00:19(19):跨午夜窗表达
        const w = peak.parsePeakConfig({ tz: 'UTC', spillMin: 20, windows: [{ start: '23:50', end: '23:59' }] }, 'x');
        assert.deepEqual(w.windows, [{ startMin: 1410, endMin: 19 }]);
        // 延伸后间隔 1 分钟的双窗交叠 → 拒;间隔 ≥ 2×spill → 不拒
        assert.throws(() => peak.parsePeakConfig({
            tz: 'UTC', spillMin: 1,
            windows: [{ start: '09:00', end: '10:00' }, { start: '10:01', end: '11:00' }],
        }, 'x'), /重叠/);
        assert.doesNotThrow(() => peak.parsePeakConfig({
            tz: 'UTC', spillMin: 1,
            windows: [{ start: '09:00', end: '10:00' }, { start: '10:02', end: '11:00' }],
        }, 'x'));
    });
    it('spillMin 判定边界:官方窗+1 → 00:59 拦 / 00:58 放 / 04:00 拦 / 04:01 放', () => {
        const ds = peak.parsePeakConfig({ tz: 'UTC', spillMin: 1, windows: [{ start: '01:00', end: '04:00' }] }, 'x');
        const MON = Date.UTC(2026, 5, 15); // 周一
        assert.ok(peak.activeWindow(ds, MON + 59 * 60000), '00:59(延伸后起点)应拦');
        assert.equal(peak.activeWindow(ds, MON + 58 * 60000), null, '00:58 应放');
        assert.ok(peak.activeWindow(ds, MON + 240 * 60000), '04:00(延伸后含头不含尾终点为 04:01)应拦');
        assert.equal(peak.activeWindow(ds, MON + 241 * 60000), null, '04:01 应放');
    });
    it('S1: 窗口对象未知键拒绝（白名单仅 start/end）', () => {
        assert.throws(
            () => peak.parsePeakConfig({ tz: 'UTC', windows: [{ start: '09:00', end: '10:00', evil: 1 }] }, 'x'),
            /evil/,
            '窗口对象出现白名单外的键应抛错且消息含键名',
        );
        assert.doesNotThrow(() => peak.parsePeakConfig({ tz: 'UTC', windows: [{ start: '09:00', end: '10:00' }] }, 'x'));
    });
    it('S2: 重叠报错含冲突两窗的原始 HH:MM', () => {
        let msg = '';
        try {
            peak.parsePeakConfig({ windows: [{ start: '08:00', end: '10:00' }, { start: '09:00', end: '12:00' }] }, 'x');
            assert.fail('重叠应抛错');
        } catch (e) {
            msg = e.message;
        }
        assert.match(msg, /窗口重叠/);
        assert.ok(msg.includes('08:00–10:00'), `报错应含第一窗原始时段: ${msg}`);
        assert.ok(msg.includes('09:00–12:00'), `报错应含第二窗原始时段: ${msg}`);
        // 跨午夜冲突同样回显原始串（而非归一化后的线段）
        try {
            peak.parsePeakConfig({ windows: [{ start: '22:00', end: '02:00' }, { start: '01:00', end: '03:00' }] }, 'x');
            assert.fail('跨午夜重叠应抛错');
        } catch (e) {
            assert.ok(e.message.includes('22:00–02:00') && e.message.includes('01:00–03:00'), `报错应含两窗原始时段: ${e.message}`);
        }
    });
    it('S3: bindingKey 未知 level 抛错', () => {
        assert.throws(() => peak.bindingKey('Backend', 'up'), /未知 level/);
        assert.throws(() => peak.bindingKey('', 'up'), /未知 level/);
        assert.throws(() => peak.bindingKey(undefined, 'up'), /未知 level/);
    });
});

describe('窗口数学', () => {
    it('minuteOfDayInTz：UTC/Shanghai/纽约(DST 两侧)', () => {
        assert.equal(peak.minuteOfDayInTz('UTC', Date.UTC(2026, 5, 15, 10, 30)), 630);
        assert.equal(peak.minuteOfDayInTz('Asia/Shanghai', Date.UTC(2026, 5, 15, 10, 30)), 1110);
        assert.equal(peak.minuteOfDayInTz('America/New_York', Date.UTC(2026, 0, 15, 12, 0)), 420);  // EST -5
        assert.equal(peak.minuteOfDayInTz('America/New_York', Date.UTC(2026, 6, 15, 12, 0)), 480);  // EDT -4
    });
    it('inWindow：正序与跨午夜，含头不含尾', () => {
        assert.equal(peak.inWindow(570, { startMin: 540, endMin: 600 }), true);
        assert.equal(peak.inWindow(600, { startMin: 540, endMin: 600 }), false);
        assert.equal(peak.inWindow(1380, { startMin: 1260, endMin: 300 }), true);  // 22:00 侧
        assert.equal(peak.inWindow(150, { startMin: 1260, endMin: 300 }), true);   // 02:30
        assert.equal(peak.inWindow(600, { startMin: 1260, endMin: 300 }), false);  // 10:00
        assert.equal(peak.inWindow(630, { startMin: 540, endMin: 600 }), false);   // 窗外
        assert.equal(peak.inWindow(1259, { startMin: 1260, endMin: 300 }), false); // 跨午夜开始前 1 分钟
    });
    it('windowEndMs：直窗当日结束；跨午夜晚间→次日、凌晨→当日', () => {
        const straight = { tz: 'UTC', windows: [{ startMin: 540, endMin: 600 }] };
        assert.equal(peak.windowEndMs(straight, straight.windows[0], Date.UTC(2026, 5, 15, 9, 0)), Date.UTC(2026, 5, 15, 10, 0));
        const wrap = { tz: 'UTC', windows: [{ startMin: 1260, endMin: 300 }] };
        assert.equal(peak.windowEndMs(wrap, wrap.windows[0], Date.UTC(2026, 5, 15, 21, 40)), Date.UTC(2026, 5, 16, 5, 0));
        assert.equal(peak.windowEndMs(wrap, wrap.windows[0], Date.UTC(2026, 5, 15, 4, 0)), Date.UTC(2026, 5, 15, 5, 0));
    });
    it('computeOnceUntilMs：窗外→下一窗次结束；retryAfterSec 钳制 ≥1', () => {
        const p = { tz: 'UTC', windows: [{ startMin: 540, endMin: 600 }] };
        assert.equal(peak.computeOnceUntilMs(p, Date.UTC(2026, 5, 15, 12, 0)), Date.UTC(2026, 5, 16, 10, 0));
        assert.equal(peak.retryAfterSec(p, Date.UTC(2026, 5, 15, 9, 23)), 2220);
        assert.ok(peak.retryAfterSec(p, Date.UTC(2026, 5, 15, 9, 59, 59, 500)) >= 1);
    });
    it('bindingKey 与 pickGateHit（细到粗、豁免跳过、过期豁免不跳过）', () => {
        assert.equal(peak.bindingKey('backend', 'up'), 'b:up');
        assert.equal(peak.bindingKey('endpoint', '/a'), 'e:/a');
        assert.equal(peak.bindingKey('mapping', '/a', 'p'), 'm:/a::p');
        const cand = [
            { level: 'mapping', key: 'm:/a::p', peak: { tz: 'UTC', windows: [{ startMin: 0, endMin: 1439 }] } },
            { level: 'endpoint', key: 'e:/a', peak: { tz: 'UTC', windows: [{ startMin: 0, endMin: 1439 }] } },
        ];
        const now = Date.UTC(2026, 5, 15, 10, 0);
        assert.equal(peak.pickGateHit(cand, now, () => 0).level, 'mapping');
        assert.equal(peak.pickGateHit(cand, now, k => (k === 'm:/a::p' ? now + 1e6 : 0)).level, 'endpoint');
        assert.equal(peak.pickGateHit(cand, now, k => (k === 'm:/a::p' ? now - 1e6 : 0)).level, 'mapping'); // 过期豁免失效
        assert.equal(peak.pickGateHit(cand, now, () => now + 1e6), null);
    });

    it('windowSummary: 原始 HH:MM + spill 标注 + 中文星期（拒答日志的窗口摘要）', () => {
        const parsed = peak.parsePeakConfig({
            tz: 'UTC', spillMin: 15,
            windows: [{ start: '09:00', end: '18:00', days: [1, 3, 5] }, { start: '20:00', end: '22:00' }],
        }, 'test');
        assert.equal(peak.windowSummary(parsed, 0), '09:00–18:00±15m(周一/周三/周五)');
        assert.equal(peak.windowSummary(parsed, 1), '20:00–22:00±15m');
        // spill=0 → 不带延伸标注
        const p2 = peak.parsePeakConfig({ tz: 'UTC', spillMin: 0, windows: [{ start: '01:00', end: '04:00' }] }, 'test');
        assert.equal(peak.windowSummary(p2, 0), '01:00–04:00');
        // pickGateHit 带上摘要：撞哪一窗就报哪一窗（此处 2026-06-15 是周一，命中带 days 的首窗）
        const now = Date.UTC(2026, 5, 15, 10, 0);
        const hit = peak.pickGateHit([{ level: 'endpoint', key: 'e:/a', peak: parsed }], now, () => 0);
        assert.equal(hit.windowSummary, '09:00–18:00±15m(周一/周三/周五)');
        // 手写 peak（无 windowsRaw）→ 摘要为空串，不抛错（老调用方兼容）
        const bare = { tz: 'UTC', windows: [{ startMin: 0, endMin: 1439 }] };
        assert.equal(peak.pickGateHit([{ level: 'endpoint', key: 'e:/a', peak: bare }], now, () => 0).windowSummary, '');
    });
});

// S4: DST fall-back / spring-forward 结束时刻歧义。
// 期望值推导（America/New_York，2026-11-01 回拨 / 2027-03-14 快拨）：
//   回拨：02:00 EDT(=06:00Z) → 01:00 EST，墙钟 01:00–01:59 出现两次（EDT 05:00–06:00Z，EST 06:00–07:00Z）。
//   快拨：02:00 EST(=07:00Z) → 03:00 EDT，墙钟 02:00–02:59 当日不存在。
// 算法：对每个日界候选（当日/次日）先求首估 E1 = guess − offset(guess)，再在 E1±1h 三点采样
// offset 各产出一个 epoch 候选，去重后以「候选回读墙钟须恰为目标分钟」做合法性校验，取 > now 的最小者。
describe('DST 结束时刻歧义（真实时区 America/New_York）', () => {
    const winPeak = (startMin, endMin) => ({ tz: 'America/New_York', windows: [{ startMin, endMin }] });
    const MIN = 60e3;

    it('fall-back 重复小时：今日结束命中第二次现身（15 分钟后）而非次日', () => {
        // now = 2026-11-01T06:15Z = 第二次 01:15 EST（窗 00:00–01:30 内）。
        // 墙钟 01:30 当日两次出现：05:30Z(EDT，已过去) 与 06:30Z(EST，15 分钟后)。
        // 候选枚举：day0 → E1=05:30Z，在 E1+1h=06:30Z 采到 EST offset(-5h) 得 06:30Z 候选；
        // 合法性校验两者均恰为 01:30 → {05:30Z, 06:30Z}，min>now = 06:30Z。
        const p = winPeak(0, 90);
        const now = Date.UTC(2026, 10, 1, 6, 15);
        const end = peak.windowEndMs(p, p.windows[0], now);
        assert.equal(end, Date.UTC(2026, 10, 1, 6, 30), '应取当日第二次 01:30（EST）');
        const diffMin = (end - now) / MIN;
        assert.ok(diffMin > 14.9 && diffMin < 15.1, `差值应 ~15 分钟，收到 ${diffMin}`);
        const ras = peak.retryAfterSec(p, now);
        assert.ok(ras > 880 && ras < 920, `retryAfterSec 应 ~900 而非 ~85000，收到 ${ras}`);
        // bug 原型（本用例修复前真实失败）：now = 01:45 EDT（第一次现身，05:45Z），第一次 01:30 已过——
        // 旧实现以 anchor 处单一 offset(-4h) 换算，只能得 05:30Z（过去）与次日候选（放大 ~24h45m）；
        // 正确答案为第二次 01:30 EST = 06:30Z（45 分钟后）。
        const now2 = Date.UTC(2026, 10, 1, 5, 45);
        assert.equal(peak.windowEndMs(p, p.windows[0], now2), Date.UTC(2026, 10, 1, 6, 30), 'EDT 侧第一次 01:30 已过应取第二次现身');
        // 注:此刻墙钟分钟 105 已在窗外(首个 01:30 过),闸门不会调用 retryAfterSec;
        // 窗口在重复小时的第二次现身(01:00–01:29 EST,分钟数回落 <90)由日循环模型自然重开,
        // 上面 now=06:15Z(01:15 EST) 的 ~900 断言即覆盖该路径。
    });

    it('spring-forward 存在的结束时刻（end 01:30 不跨跳变）：当日已过则次日承接', () => {
        // now = 2027-03-14T06:45Z = 01:45 EST，当日 01:30（=06:30Z，跳变前唯一一次）已过。
        // 次日 03-15 全日 EDT：01:30 EDT = 05:30Z。
        const p = winPeak(0, 90);
        const now = Date.UTC(2027, 2, 14, 6, 45);
        assert.equal(peak.windowEndMs(p, p.windows[0], now), Date.UTC(2027, 2, 15, 5, 30));
    });

    it('缺口窗在窗路径（end 02:30 被跳过）——当日回退近似结束（F1 语义修订）', () => {
        // 02:30 在 2027-03-14 不存在（02:00→03:00）。S4 原语义「落到次日该分钟出现」(次日 02:30
        // EDT = 06:30Z) 经复审判定计费不安全：在窗路径的 once 赦免/Retry-After 会跨过次日整个
        // 窗次（见下一条 F1 用例）。修订后在窗路径取当日回退近似结束：
        // guess_end(02:30Z) − offset(now=06:45Z，EST −5h) = 07:30Z；物理结束 = 跳变 07:00Z，过估 ≤ δ。
        // 「下一次该墙钟分钟出现」语义仅保留在窗外/次日候选的枚举竞争中。
        const p = winPeak(0, 150);
        const now = Date.UTC(2027, 2, 14, 6, 45);
        assert.equal(peak.windowEndMs(p, p.windows[0], now), Date.UTC(2027, 2, 14, 7, 30));
    });

    it('F1: 缺口窗（end 02:30 被跳过）切换前一日窗外 once 赦免——有限数值不崩，回退近似结束', () => {
        // now = 2027-03-13T20:00Z = 15:00 EST（窗外）。下一窗次为缺口日 03-14：
        // 旧实现该日 endMin=150 合法候选必空（不存在的墙钟分钟回读校验必滤）→ 窗次被丢弃
        // → nextWindowOccurrence 返回 null → computeOnceUntilMs 空指针 TypeError（赦免路由 500）。
        // 回退语义：近似结束 = guess_end(02:30Z) − offset(startMs=05:00Z，EST −5h) = 07:30Z；
        // 物理结束 = 跳变时刻 07:00Z，过估 30min ≤ 切换幅度，计费安全方向（不早于物理结束）。
        const p = winPeak(0, 150);
        const now = Date.UTC(2027, 2, 13, 20, 0);
        const until = peak.computeOnceUntilMs(p, now);
        assert.ok(Number.isFinite(until), `once 赦免时点应为有限数值，收到 ${until}`);
        assert.equal(until, Date.UTC(2027, 2, 14, 7, 30), '应回退到缺口窗次的近似结束 07:30Z');
    });

    it('F1: 缺口窗在窗路径——Retry-After 至本次近似结束（2400s）而非跨到次日窗次', () => {
        // now = 2027-03-14T06:50Z = 01:50 EST（分钟 110 < 150 在窗）。
        // 旧实现当日 endMin=150 无合法候选 → min>now 落次日 03-15 06:30Z → Retry-After 85200s，
        // once 赦免随之跨过次日整个窗次（计费不安全方向）。
        // 回退语义：近似结束 = guess_end(02:30Z) − offset(now=−5h EST) = 07:30Z；
        // 07:30Z − 06:50Z = 40min → retryAfterSec = 2400；过估物理结束（07:00Z）30min ≤ δ。
        const p = winPeak(0, 150);
        const now = Date.UTC(2027, 2, 14, 6, 50);
        assert.equal(peak.retryAfterSec(p, now), 2400);
    });

    it('F5: 起点落缺口（start 02:30 被跳过）——切换前一日窗外 once 赦免不崩，终点为真实关窗', () => {
        // 窗 [02:30,05:00) NY。03-14 快拨（02:00 EST→03:00 EDT）使 startMin=150 当日不存在
        // → 旧实现切换日起点候选空 → 窗次被丢弃 → nextWindowOccurrence=null → 空指针（必红）。
        // 起点回退 = guess_start(02:30Z) − offset(now=03-13 20:00Z，EST −5h) = 07:30Z；
        // 物理开窗 = 跳变时刻 07:00Z（墙钟跳入 [03:00,05:00)），回退方向不早于物理起点、误差 ≤ δ，
        // 且起点仅参与窗次选择/结束过滤，不影响计费终点。
        // 终点：endMin=05:00 当日真实存在 = 05:00 EDT = 09:00Z（精确值，非近似）。
        const p = winPeak(150, 300);
        const now = Date.UTC(2027, 2, 13, 20, 0);
        const until = peak.computeOnceUntilMs(p, now);
        assert.ok(Number.isFinite(until), `once 赦免时点应为有限数值，收到 ${until}`);
        assert.equal(until, Date.UTC(2027, 2, 14, 9, 0), '应取缺口窗次的真实关窗 09:00Z');
    });

    it('F5: 切换日当天窗外（01:00 EST）——once 赦免止于当日缺口窗次关窗，而非跨到次日', () => {
        // now = 2027-03-14T06:00Z = 01:00 EST（分钟 60，窗外）。当日窗在跳变 07:00Z 物理开窗、
        // 05:00 EDT = 09:00Z 关窗。旧实现当日起点候选空 → 落次日 03-15 09:00Z → 赦免跨过当日
        // 整个窗次（与 F1(b) 对称的计费不安全方向）。回退后选中当日窗次，终点取真实关窗 09:00Z。
        const p = winPeak(150, 300);
        const now = Date.UTC(2027, 2, 14, 6, 0);
        assert.equal(peak.computeOnceUntilMs(p, now), Date.UTC(2027, 2, 14, 9, 0));
    });

    it('F5: 切换日在窗路径不受起点缺口影响——Retry-After 至真实关窗（回归钉）', () => {
        // now = 2027-03-14T07:30Z = 03:30 EDT（分钟 210 ∈ [150,300) 在窗）。在窗判定走
        // minuteOfDayInTz、结束枚举只看 endMin——起点缺口不参与，windowEndMs 无需起点回退
        // （核对结论：start 缺口对 windowEndMs 无影响）。endMin=05:00 当日存在 → 09:00Z；
        // retryAfterSec = (09:00Z − 07:30Z) = 5400s（修复前后均须成立）。
        const p = winPeak(150, 300);
        const now = Date.UTC(2027, 2, 14, 7, 30);
        assert.equal(peak.retryAfterSec(p, now), 5400);
    });

    it('F5: 起点终点同落缺口（02:10–02:50）——切换日窗次不存在时枚举扩到第三日，不崩', () => {
        // 双缺口极端：[02:10,02:50) 整窗落在缺口内 → 切换日（03-14）该窗次物理上不存在
        // （墙钟从未进入窗）：起点回退 07:10Z 的终点回退（offset 已切 −4h）早于起点被正确丢弃；
        // 起点枚举扩到当日/次日/第三日（[0,1,2]），取 03-15 真实窗次：
        // 02:10 EDT = 06:10Z 开、02:50 EDT = 06:50Z 关 → 赦免终点 06:50Z。旧实现 null 崩溃必红。
        const p = winPeak(130, 170);
        const now = Date.UTC(2027, 2, 13, 20, 0);
        assert.equal(peak.computeOnceUntilMs(p, now), Date.UTC(2027, 2, 15, 6, 50));
    });

    it('非 DST 日对照（2026-06-15 全日 EDT，同窗行为不变）', () => {
        const p = winPeak(0, 90);
        const now = Date.UTC(2026, 5, 15, 5, 15); // 01:15 EDT
        assert.equal(peak.windowEndMs(p, p.windows[0], now), Date.UTC(2026, 5, 15, 5, 30), '01:30 EDT = 05:30Z');
        // 跨午夜窗（22:00–05:00 EDT）：晚间 21:40 → 次日 05:00 EDT = 09:00Z
        const wrap = winPeak(1320, 300);
        assert.equal(peak.windowEndMs(wrap, wrap.windows[0], Date.UTC(2026, 5, 15, 1, 40)), Date.UTC(2026, 5, 15, 9, 0));
    });
});

describe('周几(days)窗口', () => {
    const MON = Date.UTC(2026, 5, 15, 9, 30);  // 2026-06-15 周一 09:30(窗内)
    const SAT = Date.UTC(2026, 5, 13, 12, 0);  // 2026-06-13 周六
    const SUN = Date.UTC(2026, 5, 14, 12, 0);  // 2026-06-14 周日

    it('days 校验:缺省=每天;合法值归一排序去重;空数组/越界/非整数/非数组拒绝', () => {
        const r = peak.parsePeakConfig({ tz: 'UTC', spillMin: 0, windows: [{ start: '09:00', end: '10:00', days: [5, 1, 5] }] }, 'x');
        assert.deepEqual(r.windows, [{ startMin: 540, endMin: 600, days: [1, 5] }]);
        assert.deepEqual(r.windowsRaw, [{ start: '09:00', end: '10:00', days: [1, 5] }]);
        assert.deepEqual(
            peak.parsePeakConfig({ tz: 'UTC', spillMin: 0, windows: [{ start: '09:00', end: '10:00' }] }, 'x').windows,
            [{ startMin: 540, endMin: 600 }], // 缺 days 不带键(回显/深比较稳定)
        );
        for (const bad of [[], [0], [8], ['1'], [1.5], '135', 5]) { // null 与缺省同义(=每天),不拒
            assert.throws(
                () => peak.parsePeakConfig({ tz: 'UTC', windows: [{ start: '09:00', end: '10:00', days: bad }] }, 'x'),
                /days/,
                `days=${JSON.stringify(bad)} 应拒绝`,
            );
        }
    });
    it('isoWeekdayInTz:周一..周日 + 时区换日(UTC 周一 23:00 在上海是周二)', () => {
        assert.equal(peak.isoWeekdayInTz('UTC', Date.UTC(2026, 5, 15)), 1);
        assert.equal(peak.isoWeekdayInTz('UTC', Date.UTC(2026, 5, 13)), 6);
        assert.equal(peak.isoWeekdayInTz('UTC', Date.UTC(2026, 5, 14)), 7);
        assert.equal(peak.isoWeekdayInTz('Asia/Shanghai', Date.UTC(2026, 5, 15, 23, 0)), 2);
    });
    it('闸门:工作日窗周一拦周六放;跨午夜夜窗按起点日归属(周五窗周六凌晨仍在窗,周六晚不在)', () => {
        const wd = { tz: 'UTC', windows: [{ startMin: 540, endMin: 600, days: [1, 2, 3, 4, 5] }] };
        assert.equal(peak.activeWindow(wd, MON), wd.windows[0]);   // 周一 09:30 在窗
        assert.equal(peak.activeWindow(wd, SAT), null);            // 周六 12:00 不在窗
        const night = { tz: 'UTC', windows: [{ startMin: 22 * 60, endMin: 2 * 60, days: [5] }] };
        const FRI_NIGHT = Date.UTC(2026, 5, 12, 23, 0);           // 周五 23:00
        const SAT_EARLY = Date.UTC(2026, 5, 13, 0, 30);           // 周六 00:30(周五窗溢出段)
        const SAT_NIGHT = Date.UTC(2026, 5, 13, 22, 0);           // 周六 22:00(周六自己的发生日不在 days)
        assert.equal(peak.activeWindow(night, FRI_NIGHT), night.windows[0]);
        assert.equal(peak.activeWindow(night, SAT_EARLY), night.windows[0]);
        assert.equal(peak.activeWindow(night, SAT_NIGHT), null);
        const hit = (win, now) => peak.pickGateHit(
            [{ level: 'backend', key: 'b:x', peak: { tz: 'UTC', windows: [win] } }], now, () => 0);
        assert.ok(hit({ startMin: 540, endMin: 600, days: [1] }, MON));
        assert.equal(hit({ startMin: 540, endMin: 600, days: [2] }, MON), null);
    });
    it('nextWindowOccurrence 跨周:周日看周一窗;赦免一次到周一窗结束', () => {
        const wd = { tz: 'UTC', windows: [{ startMin: 540, endMin: 600, days: [1] }] };
        // nextWindowOccurrence 未导出:经 computeOnceUntilMs 钉「窗外 once = 跨周到周一窗结束」
        assert.equal(peak.computeOnceUntilMs(wd, SUN), Date.UTC(2026, 5, 15, 10, 0));
        // 无 days 窗回归:窗外 once 仍是次日窗结束(0..2 偏移行为不变)
        const all = { tz: 'UTC', windows: [{ startMin: 540, endMin: 600 }] };
        assert.equal(peak.computeOnceUntilMs(all, Date.UTC(2026, 5, 15, 12, 0)), Date.UTC(2026, 5, 16, 10, 0));
    });
});

describe('节假日过滤(holiday:"cn")', () => {
    // 2026-06-12 周五 / 06-13 周六 / 06-14 周日 / 06-15 周一;假定 06-13~14 为休息日、06-12/15 为工作日
    const LOOKUP = (date) => (date === '2026-06-13' || date === '2026-06-14' ? true
        : (date.startsWith('2026-') ? false : null)); // 未覆盖年份 → null(照拦方向)
    const FRI_DAY = Date.UTC(2026, 5, 12, 9, 30);   // 周五 09:30(工作日,窗内)
    const SAT_DAY = Date.UTC(2026, 5, 13, 9, 30);   // 周六 09:30(休息日,窗内时刻)

    it('校验:holiday 仅接受 cn/缺省;其他值拒绝', () => {
        const W = [{ start: '09:00', end: '10:00' }];
        assert.doesNotThrow(() => peak.parsePeakConfig({ tz: 'UTC', windows: W }, 'x'));
        assert.doesNotThrow(() => peak.parsePeakConfig({ tz: 'UTC', windows: W, holiday: 'cn' }, 'x'));
        assert.throws(() => peak.parsePeakConfig({ tz: 'UTC', windows: W, holiday: 'us' }, 'x'), /holiday/);
        assert.throws(() => peak.parsePeakConfig({ tz: 'UTC', windows: W, holiday: 1 }, 'x'), /holiday/);
        assert.equal(peak.parsePeakConfig({ tz: 'UTC', windows: W, holiday: 'cn' }, 'x').holiday, 'cn');
    });
    it('闸门:休息日放行、工作日照拦、lookup 缺失/未知年份照拦(计费安全降级)', () => {
        const mk = () => peak.parsePeakConfig(
            { tz: 'UTC', windows: [{ start: '09:00', end: '10:00', days: [1, 2, 3, 4, 5, 6, 0] }], holiday: 'cn' }, 'x');
        // 注:days 全周用 0 会拒——这里改用显式等价形态(全选省略 days)
        const p = peak.parsePeakConfig({ tz: 'UTC', windows: [{ start: '09:00', end: '10:00' }], holiday: 'cn' }, 'x');
        const hit = (now, lookup) => peak.pickGateHit(
            [{ level: 'backend', key: 'b:x', peak: p }], now, () => 0, lookup);
        assert.ok(hit(FRI_DAY, LOOKUP), '工作日 09:30 窗内照拦');
        assert.equal(hit(SAT_DAY, LOOKUP), null, '休息日放行');
        assert.ok(hit(SAT_DAY, () => null), '未知年份(lookup null)照拦');
        assert.ok(hit(FRI_DAY, undefined), 'lookup 未接线照拦');
        void mk;
    });
    it('跨午夜窗的凌晨段按起点日取节假日:周五夜窗溢出到周六凌晨,周五为工作日 → 照拦', () => {
        const p = peak.parsePeakConfig(
            { tz: 'UTC', windows: [{ start: '22:00', end: '02:00' }], holiday: 'cn' }, 'x');
        const SAT_EARLY = Date.UTC(2026, 5, 13, 0, 30); // 周六 00:30,起点日=周五(工作日)
        const hit = (now) => peak.pickGateHit(
            [{ level: 'backend', key: 'b:x', peak: p }], now, () => 0, LOOKUP);
        assert.ok(hit(SAT_EARLY), '发生日取起点日(周五工作日)→ 照拦');
    });
    it('once 跳过休息日窗次:Mon+Sat 双日窗,周六休息日被跳过 → 落到周一窗结束', () => {
        const p = peak.parsePeakConfig({
            tz: 'UTC',
            spillMin: 0, // 全天双窗,任何溢出都会延伸重叠,显式关闭
            windows: [{ start: '00:00', end: '12:00', days: [1, 6] }, { start: '12:00', end: '00:00', days: [1, 6] }],
            holiday: 'cn',
        }, 'x');
        const FRI_NOON = Date.UTC(2026, 5, 12, 12, 0); // 周五 12:00(工作日,但周五不在 days → 窗外)
        assert.equal(peak.activeWindow(p, FRI_NOON, LOOKUP), null, '周五非发生日,无活动窗');
        // 窗外 once:offset1=周六(休息日)跳过 → 下一窗次=周一 00:00–12:00(第一窗),once=周一 12:00;
        // 无跳过时会取周六窗(12:00 结束),本断言即休息日跳过的观测面
        assert.equal(peak.computeOnceUntilMs(p, FRI_NOON, LOOKUP), Date.UTC(2026, 5, 15, 12, 0));
    });
});
