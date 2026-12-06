// test-json-scan.js
// 增量 JSON 扫描器（SAX 事件流）单元测试：事件序列、原文偏移、字符串解码、
// 截断/非法输入的表现、提前停止消费。
// 运行：node --test tests/unit/test-json-scan.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scan, scanAll } = require('../../src/viewer/json-scan');

test('scan 产出完整事件序列', () => {
    const { events } = scanAll('{"a":[1,true,null],"b":"x\\ny"}');
    assert.deepStrictEqual(events.map(e => e.type),
        ['beginObject','key','beginArray','number','bool','null','endArray','key','string','endObject']);
    const arr = events.filter(e => e.type === 'beginArray')[0];
    assert.strictEqual(events[1].value, 'a');
    assert.strictEqual(events[3].value, '1');
    assert.strictEqual(events[8].value, 'x\ny', '字符串应解码');
    assert.ok(arr.start === 5 && arr.end === 6, '偏移应指向原文');
});

test('偏移能切回原文片段', () => {
    const text = '{"k":"v","n":12.5}';
    const { events } = scanAll(text);
    const num = events.find(e => e.type === 'number');
    assert.strictEqual(text.slice(num.start, num.end), '12.5');
});

test('截断输入正常结束且不抛', () => {
    const { events, truncated } = scanAll('{"a":[1,2');
    assert.strictEqual(truncated, true);
    assert.ok(events.length > 0);
    assert.doesNotThrow(() => scanAll('{"a":'));
});

test('完整 JSON 的 truncated 为 false', () => {
    assert.strictEqual(scanAll('{"a":1}').truncated, false);
    assert.strictEqual(scanAll('[]').truncated, false);
    assert.strictEqual(scanAll('"x"').truncated, false);
});

test('提前停止消费可中断且已产出事件不丢', () => {
    const g = scan('{"a":1,"b":2,"c":3}');
    const first = g.next();
    assert.strictEqual(first.value.type, 'beginObject');
    const second = g.next();
    assert.strictEqual(second.value.type, 'key');
    assert.strictEqual(g.return().done, true, 'return 应安全结束');
});

test('字符串转义解码为实际字符', () => {
    const { events } = scanAll('["a\\"b\\\\c\\/d\\ne\\tf\\rg\\bh\\fi\\u4e2d"]');
    const s = events.find(e => e.type === 'string');
    assert.strictEqual(s.value, 'a"b\\c/d\ne\tf\rg\bh\fi中');
});

test('代理对转义解码为对应字符', () => {
    const { events } = scanAll('["\\ud83d\\ude00"]');
    const s = events.find(e => e.type === 'string');
    assert.strictEqual(s.value, '\u{1F600}');
});

test('非法转义保留字符本身', () => {
    // 只认合法转义序列；非法转义的反斜杠被丢弃，字符按原样保留
    const { events } = scanAll('["a\\qb"]');
    const s = events.find(e => e.type === 'string');
    assert.strictEqual(s.value, 'aqb');
});

test('number 保留原始文本不归一化', () => {
    const { events } = scanAll('[1.50,1e3,-0]');
    const nums = events.filter(e => e.type === 'number').map(e => e.value);
    assert.deepStrictEqual(nums, ['1.50', '1e3', '-0']);
});

test('对象里的字符串值不会被误判成键', () => {
    const { events } = scanAll('{"k":"v","n":{"k2":"v2"}}');
    assert.deepStrictEqual(events.map(e => e.type),
        ['beginObject','key','string','key','beginObject','key','string','endObject','endObject']);
    assert.deepStrictEqual(events.filter(e => e.type === 'key').map(e => e.value), ['k', 'n', 'k2']);
    assert.deepStrictEqual(events.filter(e => e.type === 'string').map(e => e.value), ['v', 'v2']);
});

test('顶层标量也能扫出事件', () => {
    assert.deepStrictEqual(scanAll('42').events.map(e => e.type), ['number']);
    assert.deepStrictEqual(scanAll('"x"').events.map(e => e.type), ['string']);
    assert.deepStrictEqual(scanAll('true').events.map(e => e.type), ['bool']);
    assert.deepStrictEqual(scanAll('null').events.map(e => e.type), ['null']);
    assert.strictEqual(scanAll('true').events[0].value, true);
    assert.strictEqual(scanAll('null').events[0].value, null);
});

test('各类事件的偏移都能切回原文', () => {
    const text = '{"k":"v","n":[1,{"deep":true}]}';
    const { events } = scanAll(text);
    for (const e of events) {
        assert.ok(e.start >= 0 && e.end > e.start && e.end <= text.length, `偏移越界:${JSON.stringify(e)}`);
        assert.ok(text.slice(e.start, e.end).length > 0, `偏移应切出非空片段:${JSON.stringify(e)}`);
    }
    assert.strictEqual(text.slice(events[0].start, events[0].end), '{');
    assert.strictEqual(text.slice(events[1].start, events[1].end), '"k"');
    assert.strictEqual(text.slice(events[2].start, events[2].end), '"v"');
    assert.strictEqual(text.slice(events[3].start, events[3].end), '"n"');
});

test('非法字面量停止扫描并保留已产出事件', () => {
    const { events, truncated } = scanAll('{"a":1,tru}');
    assert.deepStrictEqual(events.map(e => e.type), ['beginObject', 'key', 'number']);
    assert.strictEqual(truncated, true);
});

test('不匹配的闭合符停止扫描', () => {
    const { events, truncated } = scanAll('[1}');
    assert.deepStrictEqual(events.map(e => e.type), ['beginArray', 'number']);
    assert.strictEqual(truncated, true);
});

test('空输入不抛且无事件', () => {
    const { events } = scanAll('');
    assert.deepStrictEqual(events, []);
    assert.doesNotThrow(() => scanAll(null));
    assert.doesNotThrow(() => scanAll(undefined));
});

test('startOffset 从指定偏移开始扫描', () => {
    const text = 'xx{"a":1}';
    const events = [...scan(text, 2)];
    assert.deepStrictEqual(events.map(e => e.type), ['beginObject', 'key', 'number', 'endObject']);
    assert.strictEqual(events[0].start, 2);
    assert.strictEqual(text.slice(events[1].start, events[1].end), '"a"');
});

test('未闭合的字符串按截断处理且仍产出已解出的内容', () => {
    const { events, truncated } = scanAll('{"a":"he');
    assert.strictEqual(truncated, true);
    assert.deepStrictEqual(events.map(e => e.type), ['beginObject', 'key', 'string']);
    assert.strictEqual(events[2].value, 'he');
});

test('截断在键名处仍识别为 key', () => {
    const { events, truncated } = scanAll('{"a":1,"b');
    assert.strictEqual(truncated, true);
    assert.deepStrictEqual(events.map(e => e.type), ['beginObject', 'key', 'number', 'key']);
    assert.strictEqual(events[3].value, 'b');
});

test('完整 JSON 后跟多余内容按截断处理', () => {
    assert.strictEqual(scanAll('{"a":1}').truncated, false);
    assert.strictEqual(scanAll('{"a":1} ').truncated, false);
    assert.strictEqual(scanAll('{"a":1}x').truncated, true);
});

test('数组里的字符串不会被误判成键', () => {
    const { events } = scanAll('{"a":["x","y"]}');
    assert.deepStrictEqual(events.filter(e => e.type === 'key').map(e => e.value), ['a']);
    assert.deepStrictEqual(events.filter(e => e.type === 'string').map(e => e.value), ['x', 'y']);
});

test('嵌套对象的键与值各自正确', () => {
    const { events } = scanAll('{"o":{"i":"v"},"t":"w"}');
    assert.deepStrictEqual(events.filter(e => e.type === 'key').map(e => e.value), ['o', 'i', 't']);
    assert.deepStrictEqual(events.filter(e => e.type === 'string').map(e => e.value), ['v', 'w']);
});
