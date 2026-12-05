// test-peak.js
// peak 模块单元测试:配置校验/解析、时区墙钟分钟、窗口数学(含跨午夜)、绑定键与闸门命中。
// 运行:node --test test-peak.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const peak = require('./peak');
const hm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

describe('validatePeakConfig/parsePeakConfig', () => {
    const P = { tz: 'UTC', windows: [{ start: '09:00', end: '10:00' }] };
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
        const ov = { windows: [{ start: '08:00', end: '10:00' }, { start: '09:00', end: '12:00' }] };
        assert.throws(() => peak.parsePeakConfig(ov, 'x'), /重叠/);
        const ovWrap = { windows: [{ start: '22:00', end: '02:00' }, { start: '01:00', end: '03:00' }] };
        assert.throws(() => peak.parsePeakConfig(ovWrap, 'x'), /重叠/);
        const adj = { windows: [{ start: '08:00', end: '09:00' }, { start: '09:00', end: '10:00' }] };
        assert.doesNotThrow(() => peak.parsePeakConfig(adj, 'x'));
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
});
