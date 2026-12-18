// json-scan.test.js
// 增量 JSON 扫描器（SAX 事件流）单元测试：事件序列、原文偏移、字符串解码、
// 语法错误识别（畸形 JSON 不得被当成完整 JSON）、截断表现、提前停止消费。
// 运行：bun test tests/unit/json-scan.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scan, scanAll, toLogicalLines, formatScalar, scanStrict } = require('../../src/viewer/json-scan');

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

test('bool/null/endObject/endArray 的偏移钉死在原文上', () => {
    const text = '{"t":true,"z":null,"e":[],"o":{}}';
    const { events } = scanAll(text);
    const slice = e => text.slice(e.start, e.end);
    assert.strictEqual(slice(events.find(e => e.type === 'bool')), 'true');
    assert.strictEqual(slice(events.find(e => e.type === 'null')), 'null');
    const ends = events.filter(e => e.type === 'endObject' || e.type === 'endArray');
    assert.strictEqual(ends.length, 3);
    assert.deepStrictEqual(ends.map(slice), [']', '}', '}']);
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

test('未闭合的键名固定发 string（不因处在键位而发 key）', () => {
    // 未闭合字符串恒为 string：它还没成形，不能凭"处在键位"就断言是键
    const { events, truncated } = scanAll('{"a":1,"b');
    assert.strictEqual(truncated, true);
    assert.deepStrictEqual(events.map(e => e.type), ['beginObject', 'key', 'number', 'string']);
    assert.strictEqual(events[3].value, 'b');
});

test('已闭合但缺冒号的键名仍识别为 key（EOF 键位兜底）', () => {
    // 字符串确实闭合，其后就是文本末尾 → 处在键位，':' 可能被截断 → 仍判为 key
    const { events, truncated } = scanAll('{"a":1,"b"');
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

test('顶层与数组元素位的字符串恒为 string（后随冒号也不改判 key）', () => {
    // 只有"对象键位/对象值位"才按后随的 ':' 判 key；顶层与数组元素位恒为 string。
    // 扫描器据此省掉这两处的后随字符前瞻 —— 该口径必须钉死，否则优化会改变事件形状。
    assert.deepStrictEqual(scanAll('"a":1').events.map(e => e.type), ['string']);
    assert.deepStrictEqual(scanAll('["a":1]').events.map(e => e.type), ['beginArray', 'string']);
    assert.deepStrictEqual(scanAll('{"k":["a":1]}').events.map(e => e.type),
        ['beginObject', 'key', 'beginArray', 'string']);
});

test('嵌套对象的键与值各自正确', () => {
    const { events } = scanAll('{"o":{"i":"v"},"t":"w"}');
    assert.deepStrictEqual(events.filter(e => e.type === 'key').map(e => e.value), ['o', 'i', 't']);
    assert.deepStrictEqual(events.filter(e => e.type === 'string').map(e => e.value), ['v', 'w']);
});

// ---- 语法错误识别：畸形但结构平衡的 JSON 不得被当成完整 JSON ----

test('键后缺值按截断处理', () => {
    const { truncated } = scanAll('{"a":}');
    assert.strictEqual(truncated, true);
});

test('键后缺冒号按截断处理', () => {
    const { events, truncated } = scanAll('{"a" 1}');
    assert.strictEqual(truncated, true);
    // 键位上的字符串其后不是 ':' → 按 string 发出（不再静默降级为键）
    assert.deepStrictEqual(events.map(e => e.type), ['beginObject', 'string', 'number', 'endObject']);
});

test('顶层的孤立分隔符按截断处理', () => {
    assert.strictEqual(scanAll(',').truncated, true);
    assert.strictEqual(scanAll(':').truncated, true);
});

test('尾逗号按截断处理', () => {
    assert.strictEqual(scanAll('{"a":1,}').truncated, true);
    assert.strictEqual(scanAll('[1,]').truncated, true);
});

test('数组缺元素按截断处理', () => {
    assert.strictEqual(scanAll('[,1]').truncated, true);
});

test('合法 JSON 不得被误判为截断（回归护栏）', () => {
    for (const good of ['{"a":1}', '[1,2]', '[]', '{}', '{"a":[1,{"b":2}]}', '{"a":1,"b":"c"}']) {
        assert.strictEqual(scanAll(good).truncated, false, `${good} 应判为完整`);
    }
});

test('值位出现键按截断处理（畸形串后跟冒号）', () => {
    // 简报字面规则：对象内 string 后跟 ':' 仍判为 key（已知取舍，不改事件形状）；
    // 但它同时是语法错误 → 不得被当成完整 JSON
    const { events, truncated } = scanAll('{"a":"b":"c"}');
    assert.deepStrictEqual(events.map(e => e.type), ['beginObject', 'key', 'key', 'string', 'endObject']);
    assert.strictEqual(truncated, true);
});

test('顶层未闭合的裸字符串按截断处理', () => {
    // 顶层裸字符串是真实可出现的 body 形态；未闭合即被截断，不得当成完整 body
    for (const t of ['"abc', '"abc\\', '   "abc', '"a']) {
        assert.strictEqual(scanAll(t).truncated, true, `${JSON.stringify(t)} 应判为截断`);
    }
});

test('顶层闭合的裸字符串判为完整（回归护栏）', () => {
    assert.strictEqual(scanAll('"abc"').truncated, false);
    assert.strictEqual(scanAll('   "abc"  ').truncated, false);
});

// ---- 逻辑行消费者（T4）：事件流 → 缩进后的逻辑行 + token 片段 ----

const EQUIV_FIXTURES = [
    '{"a":1}',
    '{"a":[1,2,3],"b":{"c":null}}',
    '{"s":"x\\ny\\u00e9\\ud83d\\ude00","n":1.0,"m":1e3,"z":-0}',
    '[]', '{}', '[[],{}]',
    '"plain"', '42', 'true', 'null',
    '{"arr":[{"x":[1,{"y":"z"}]}],"t":true}',
];

test('逻辑行与 JSON.stringify(_, null, 2) 逐行等价', () => {
    for (const fixture of EQUIV_FIXTURES) {
        const expected = JSON.stringify(JSON.parse(fixture), null, 2).split('\n');
        const { lines } = toLogicalLines(fixture);
        assert.deepStrictEqual(lines.map(l => l.text), expected, `fixture=${fixture}`);
    }
});

test('token 片段拼回等于该行文本', () => {
    const { lines } = toLogicalLines('{"a":[1,"x"]}');
    for (const line of lines) {
        const joined = line.tokens.map(t => t.text).join('');
        assert.strictEqual(joined, line.text);
    }
});

test('键与值分别着色', () => {
    const { lines } = toLogicalLines('{"a":1}');
    const keyTokens = lines.flatMap(l => l.tokens).filter(t => t.cls === 'jv-key');
    assert.strictEqual(keyTokens.length, 1);
    assert.strictEqual(keyTokens[0].text, '"a"');
});

test('截断输入返回已完成部分且不抛', () => {
    const { lines, truncated, partial } = toLogicalLines('{"a":1,"b":');
    assert.strictEqual(truncated, true, '输入本身未闭合 → truncated');
    assert.strictEqual(partial, false, '不是早停 → partial 为 false');
    assert.ok(lines.length >= 1);
});

// ---- 以下为 T4 追加用例 ----

const MORE_EQUIV_FIXTURES = [
    '{"a":{},"b":[]}',                       // 空容器
    '{"nested":{"deep":{"deeper":[1,2,{"x":null}]}}}', // 多层嵌套
    '[{"a":1},{"b":[true,false,null]}]',     // 数组套对象
    '{"n":[0,-0,1.0,1e3,1E3,-1.5,0.5,1e-3,123456789012345678901234567890]}', // 数字各种写法
    '{"esc":"tab\\there\\u0000nul\\"q\\\\b"}', // 转义与控制字符
    '{"":1}',                                // 空键名
    '[[[[[1]]]]]',                           // 深层数组
    '{"mix":[{},[],{"x":{}},[{"y":[]}]]}',    // 空/非空容器混排
    '  {"pad" : 1 }  ',                      // 原文带空白
    '{"a":1e400}',                           // 非有限数：JSON.parse→Infinity→JSON.stringify→null
];

test('更多形态的夹具同样逐行等价', () => {
    for (const fixture of MORE_EQUIV_FIXTURES) {
        const expected = JSON.stringify(JSON.parse(fixture), null, 2).split('\n');
        const { lines } = toLogicalLines(fixture);
        assert.deepStrictEqual(lines.map(l => l.text), expected, `fixture=${fixture}`);
    }
});

test('数字按 JSON.parse→JSON.stringify 的口径归一化', () => {
    const { lines } = toLogicalLines('{"a":1.0,"b":1e3,"c":-0,"d":1.50}');
    const expected = JSON.stringify(JSON.parse('{"a":1.0,"b":1e3,"c":-0,"d":1.50}'), null, 2).split('\n');
    assert.deepStrictEqual(lines.map(l => l.text), expected);
    assert.ok(lines[1].text.includes('"a": 1'), `实际=${lines[1].text}`);
    assert.ok(lines[2].text.includes('"b": 1000'), `实际=${lines[2].text}`);
    assert.ok(lines[3].text.includes('"c": 0'), `实际=${lines[3].text}`);
    assert.ok(lines[4].text.includes('"d": 1.5'), `实际=${lines[4].text}`);
});

test('每行带原文区间与缩进层数', () => {
    const text = '{"a":[1,"x"]}';
    const { lines } = toLogicalLines(text);
    assert.deepStrictEqual(lines.map(l => l.indent), [0, 1, 2, 2, 1, 0]);
    assert.deepStrictEqual(lines.map(l => [l.srcStart, l.srcEnd]),
        [[0, 1], [1, 6], [6, 8], [8, 11], [11, 12], [12, 13]]);
    for (const line of lines) {
        const slice = text.slice(line.srcStart, line.srcEnd);
        assert.ok(slice.length > 0, '原文区间应切出非空片段');
    }
    // 区间切回原文能看到该行的全部内容（末尾的逗号也计入区间）
    assert.strictEqual(text.slice(lines[2].srcStart, lines[2].srcEnd), '1,');
});

test('token 分类齐全：键/串/数/字面量/标点/纯文本', () => {
    const { lines } = toLogicalLines('{"k":"v","n":1,"t":true,"z":null}');
    const seen = new Set(lines.flatMap(l => l.tokens).map(t => t.cls));
    for (const cls of ['jv-key', 'jv-str', 'jv-num', 'jv-lit', 'jv-pun', null]) {
        assert.ok(seen.has(cls), `缺少分类 ${cls}`);
    }
});

test('formatScalar 归一化与分类', () => {
    assert.deepStrictEqual(formatScalar({ type: 'string', value: 'a"b' }),
        { cls: 'jv-str', text: '"a\\"b"' });
    assert.deepStrictEqual(formatScalar({ type: 'number', value: '1.0' }),
        { cls: 'jv-num', text: '1' });
    assert.deepStrictEqual(formatScalar({ type: 'number', value: '1e3' }),
        { cls: 'jv-num', text: '1000' });
    assert.deepStrictEqual(formatScalar({ type: 'number', value: '-0' }),
        { cls: 'jv-num', text: '0' });
    assert.deepStrictEqual(formatScalar({ type: 'bool', value: true }),
        { cls: 'jv-lit', text: 'true' });
    assert.deepStrictEqual(formatScalar({ type: 'null', value: null }),
        { cls: 'jv-lit', text: 'null' });
    assert.deepStrictEqual(formatScalar({ type: 'key', value: 'a' }),
        { cls: 'jv-key', text: '"a"' });
});

test('空容器闭合括号与开括号同行', () => {
    const { lines } = toLogicalLines('{"a":{},"b":[]}');
    assert.deepStrictEqual(lines.map(l => l.text), [
        '{', '  "a": {},', '  "b": []', '}',
    ]);
});

test('maxLines 提前停止：只产出前 N 行且标记为 partial', () => {
    const text = JSON.stringify({ items: Array.from({ length: 50 }, (_, i) => ({ i })) });
    const { lines, truncated, partial } = toLogicalLines(text, { maxLines: 5 });
    assert.ok(lines.length <= 5, `至多 5 行，实际 ${lines.length}`);
    assert.strictEqual(partial, true, '早停 → partial 为 true（未覆盖全文）');
    assert.strictEqual(truncated, false, '早停时扫描器判定尚未产生 → truncated 不得当成"输入非法"');
    // 前若干行与全量结果的前若干行一致
    const full = toLogicalLines(text);
    assert.deepStrictEqual(lines.map(l => l.text), full.lines.slice(0, lines.length).map(l => l.text));
});

test('truncated 与 partial 可区分：坏 JSON 与早停不是一回事', () => {
    const good = JSON.stringify({ items: Array.from({ length: 50 }, (_, i) => ({ i })) });
    // 坏 JSON（未闭合）：truncated=true，partial=false
    const bad = toLogicalLines('{"a":1,"b":');
    assert.strictEqual(bad.truncated, true);
    assert.strictEqual(bad.partial, false);
    // 完整合法文档 + 早停：truncated=false，partial=true
    const early = toLogicalLines(good, { maxLines: 3 });
    assert.strictEqual(early.truncated, false);
    assert.strictEqual(early.partial, true);
    // 完整合法文档 + 全量：两者都 false
    const all = toLogicalLines(good);
    assert.strictEqual(all.truncated, false);
    assert.strictEqual(all.partial, false);
});

test('maxLines 为 0 表示零行（不退化成全量扫描）', () => {
    const text = JSON.stringify({ items: Array.from({ length: 50 }, (_, i) => ({ i })) });
    const zero = toLogicalLines(text, { maxLines: 0 });
    assert.deepStrictEqual(zero.lines, [], 'maxLines=0 不应产出任何行');
    assert.strictEqual(zero.partial, true);
    assert.strictEqual(zero.truncated, false);
    // undefined / 非数值 = 不限
    assert.ok(toLogicalLines(text, {}).lines.length > 50);
    assert.ok(toLogicalLines(text, { maxLines: undefined }).lines.length > 50);
    assert.ok(toLogicalLines(text, { maxLines: '5' }).lines.length > 50, '非数值应视为不限');
});

test('空输入不抛且无行', () => {
    assert.deepStrictEqual(toLogicalLines('').lines, []);
    assert.doesNotThrow(() => toLogicalLines(null));
    assert.doesNotThrow(() => toLogicalLines(undefined));
});

test('任何输入都不得产出空行', () => {
    // 守未知事件类型那条路：分发处若把未知类型当标量处理，会多出一行 text===''
    const corpus = [
        ...EQUIV_FIXTURES, ...MORE_EQUIV_FIXTURES,
        '{"a":1,"b":', '{"a":}', '{"a" 1}', '[1,2', 'tru', '{"a":1,,"b":2}', ',', ':',
    ];
    for (const fixture of corpus) {
        for (const opts of [undefined, { maxLines: 3 }]) {
            const { lines } = toLogicalLines(fixture, opts);
            for (const line of lines) {
                assert.notStrictEqual(line.text, '', `fixture=${fixture} 产出了空行`);
                assert.ok(line.tokens.length > 0, `fixture=${fixture} 产出了无片段的行`);
            }
        }
    }
});

test('性能护栏：只扫前 100 行远快于扫完全文', () => {
    // 约 1MB、十万行量级的 JSON（形状贴近抓包 body：对象数组）
    const parts = ['{"items":['];
    let bytes = parts[0].length;
    for (let i = 0; bytes < 1024 * 1024; i++) {
        const item = '{"id":' + i + ',"model":"claude-sonnet-4","role":"assistant",'
            + '"text":"性能测试用的响应文本","tokens":' + (100 + (i % 900))
            + ',"ok":true,"score":1.5,"tags":["a","b","c"]}';
        if (i > 0) { parts.push(','); bytes += 1; }
        parts.push(item);
        bytes += item.length;
    }
    parts.push(']}');
    const text = parts.join('');

    // 预热：避免首次调用的 JIT 冷启动污染两边的对比
    toLogicalLines(text, { maxLines: 100 });
    toLogicalLines(text.slice(0, 50000));

    const t0 = process.hrtime.bigint();
    const part = toLogicalLines(text, { maxLines: 100 });
    const t1 = process.hrtime.bigint();
    const full = toLogicalLines(text);
    const t2 = process.hrtime.bigint();
    const partMs = Number(t1 - t0) / 1e6;
    const fullMs = Number(t2 - t1) / 1e6;

    assert.ok(part.lines.length <= 100, `增量路径至多 100 行，实际 ${part.lines.length}`);
    assert.ok(full.lines.length > 100, `全扫行数应远多于 100，实际 ${full.lines.length}`);
    assert.ok(fullMs > partMs * 10,
        `全扫 ${fullMs.toFixed(1)}ms 应远大于只扫前 100 行的 ${partMs.toFixed(1)}ms`);
});

describe('scanStrict:JSON.parse 同判据的严格校验 + 顶层 model 区间', () => {
    it('合法形态接受:对象/数组/顶层标量/空白包裹', () => {
        for (const t of ['{"a":1}', ' [] ', '"x"', '42', '-0.5e3', 'true', 'null', '{"model":"gpt-4"}']) {
            assert.strictEqual(scanStrict(t).valid, true, JSON.stringify(t));
        }
    });
    it('非法形态拒绝:与 JSON.parse 同判据', () => {
        for (const t of ['', '   ', '{', '{"a":1', '{"a":1}x', '{,}', '[1}', '{"a":1,}', '01', '1.2.3', '+1', '.5', 'tru', '{"a":01}', '{"a":"\\q"}', '{"a":"\\uZZZZ"}', '"a\tb"', '{"a":1}{"b":2}']) {
            assert.strictEqual(scanStrict(t).valid, false, JSON.stringify(t));
            assert.throws(() => JSON.parse(t), JSON.stringify(t) + ' 应确为 JSON.parse 拒绝的输入');
        }
    });
    it('model 区间:顶层字符串 model 给出含引号区间,多次出现取最后一个并计数', () => {
        const one = scanStrict('{"model":"gpt-4","messages":[]}');
        assert.deepEqual(one, { valid: true, model: { value: 'gpt-4', start: 1, end: 16 }, modelCount: 1 });
        const two = scanStrict('{"model":"a","x":{"model":"b"},"model":"c"}');
        assert.equal(two.modelCount, 2, '嵌套对象的 model 不计顶层');
        assert.equal(two.model.value, 'c');
        const nonStr = scanStrict('{"model":42}');
        assert.equal(nonStr.model, null, '非字符串值不给 model');
        assert.equal(scanStrict('{"nomodel":1}').model, null);
        assert.equal(scanStrict('[]').modelCount, 0);
    });
    it('转义/大文本一致性:合法转义模型值解码正确', () => {
        const r = scanStrict('{"model":"a\\"b"}');
        assert.equal(r.model.value, 'a"b');
    });
});
