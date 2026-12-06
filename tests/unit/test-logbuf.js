const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const logbuf = require('../../src/logbuf');

describe('install patch', () => {
    it('patch 覆盖三种级别且透传原输出', () => {
        // 预埋假"原函数"：install 必须保存它们并以原参数透传
        const calls = [];
        const trueLog = console.log, trueWarn = console.warn, trueError = console.error;
        console.log = (...a) => calls.push(['log', ...a]);
        console.warn = (...a) => calls.push(['warn', ...a]);
        console.error = (...a) => calls.push(['error', ...a]);

        const h = logbuf.install(100);
        console.log('a', 'b');
        console.warn('w');
        console.error('e');

        // 原函数收到的是原始参数，不是 util.format 后的组串
        assert.deepEqual(calls, [['log', 'a', 'b'], ['warn', 'w'], ['error', 'e']]);

        const { entries, lastSeq } = logbuf.entries(0);
        assert.equal(entries.length, 3);
        assert.deepEqual(entries.map(e => e.level), ['info', 'warn', 'error']);
        assert.deepEqual(entries.map(e => e.msg), ['a b', 'w', 'e']); // util.format 组串
        assert.deepEqual(Object.keys(entries[0]), ['seq', 't', 'level', 'msg']);
        assert.ok(entries.every(e => !Number.isNaN(Date.parse(e.t))), 't 应为可解析的 ISO 时间串');
        assert.equal(lastSeq, entries[2].seq);
        assert.equal(typeof h.reset, 'function'); // install 返回句柄

        // 还原真原函数（install 在下次调用时应能重新探测并重新 patch）
        console.log = trueLog; console.warn = trueWarn; console.error = trueError;
    });
});

describe('环形钳制与 seq 单调、since 增量', () => {
    it('容量 3 打 5 条：只剩 seq [3,4,5]，entries(4) 增量 1 条', () => {
        logbuf.install(3);
        for (let i = 1; i <= 5; i++) console.log('m' + i);

        const all = logbuf.entries(0);
        assert.equal(all.entries.length, 3);
        assert.deepEqual(all.entries.map(e => e.seq), [3, 4, 5]); // 丢最旧，seq 单调
        assert.deepEqual(all.entries.map(e => e.msg), ['m3', 'm4', 'm5']);
        assert.equal(all.lastSeq, 5);

        const inc = logbuf.entries(4); // since 增量：仅 seq > 4
        assert.equal(inc.entries.length, 1);
        assert.deepEqual(inc.entries.map(e => e.seq), [5]);
        assert.equal(inc.lastSeq, 5);
    });
});

describe('reset 换容量', () => {
    it('install(5)→reset(2)→打 3 条→只剩 2 条，seq 不回退', () => {
        const h = logbuf.install(5);
        console.log('x1');
        const before = logbuf.entries(0);

        h.reset(2);
        console.log('y1');
        console.log('y2');
        console.log('y3');

        const after = logbuf.entries(0);
        assert.equal(after.entries.length, 2); // 容量换为 2
        assert.deepEqual(after.entries.map(e => e.msg), ['y2', 'y3']);
        assert.ok(after.entries[0].seq > before.lastSeq, 'reset 后 seq 必须继续单调');
        assert.equal(after.lastSeq, after.entries[1].seq);

        // 模块级 reset 与句柄等效（Task 11 reload 用模块级入口）
        logbuf.reset(50);
        assert.equal(logbuf.entries(0).entries.length, 0);
    });
});

describe('容量守卫与条目克隆', () => {
    it('install(undefined) 容量回退 1000：打 1001 条只留 1000 条（不无限增长）', () => {
        logbuf.install(undefined);
        for (let i = 1; i <= 1001; i++) console.log('g' + i);
        const { entries, lastSeq } = logbuf.entries(0);
        assert.equal(entries.length, 1000);
        assert.equal(entries[0].seq, 2); // 丢最旧：seq 1 被挤出
        assert.equal(entries[999].seq, 1001);
        assert.equal(lastSeq, 1001);
    });

    it('entries 返回浅克隆条目：改写返回值不污染缓冲', () => {
        logbuf.install(10);
        console.log('keep');
        const first = logbuf.entries(0);
        first.entries[0].msg = 'tampered';
        first.entries[0].seq = -1;
        const second = logbuf.entries(0);
        assert.equal(second.entries[0].msg, 'keep');
        assert.notEqual(second.entries[0].seq, -1);
        assert.equal(second.entries[0].seq, first.lastSeq); // 原始 seq 未被动过
    });
});
