// viewer-sse.test.js
// SSE 事件解析与三族组装单元测试：event/data/注释/[DONE] 解析；三族按事件结构
// 自动识别并组装成规范对象；Anthropic 工具入参增量、OpenAI chat 空 choices 末块、
// Responses 分段定位；认不出族/空流/数据非 JSON 的降级；浏览器分支（UMD）可加载。
// 运行：bun test tests/unit/viewer-sse.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseSseEvents, assembleSse } = require('../../src/viewer/sse-assemble');

test('parseSseEvents 解析 event/data/注释/[DONE]', () => {
    const text = 'event: message_start\ndata: {"a":1}\n\n: keepalive\n\ndata: [DONE]\n\n';
    const evs = parseSseEvents(text);
    assert.strictEqual(evs.length, 2);
    assert.strictEqual(evs[0].event, 'message_start');
    assert.deepStrictEqual(evs[0].json, { a: 1 });
    assert.strictEqual(evs[1].data, '[DONE]');
    assert.strictEqual(evs[1].json, null);
});

test('Anthropic 族组装出完整 message', () => {
    const text = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.family, 'anthropic');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.result.content[0].text, '你好');
    assert.strictEqual(r.result.stop_reason, 'end_turn');
    assert.strictEqual(r.result.usage.output_tokens, 5);
});

test('Anthropic 工具入参增量用 partial_json', () => {
    const text = [
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"f","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"a\\":"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"1}"}}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.result.content[0].input.a, 1, 'partial_json 拼成的参数应可解析');
});

test('OpenAI chat 族组装出 chat.completion', () => {
    const text = [
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"role":"assistant","content":"He"}}]}\n\n',
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"content":"llo"}}]}\n\n',
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: {"id":"c1","model":"gpt","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
        'data: [DONE]\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.family, 'openai-chat');
    assert.strictEqual(r.result.choices[0].message.content, 'Hello');
    assert.strictEqual(r.result.choices[0].finish_reason, 'stop');
    assert.strictEqual(r.result.usage.prompt_tokens, 3);
});

test('OpenAI responses 族组装出 response', () => {
    const text = [
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"i1","type":"message","status":"in_progress","content":[]}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":0,"delta":"Hi"}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":0,"delta":"!"}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.family, 'openai-responses');
    assert.strictEqual(r.result.output[0].content[0].text, 'Hi!');
});

test('末块 choices 为空数组不得误判或抛错', () => {
    const text = 'data: {"id":"c1","model":"gpt","choices":[],"usage":{"prompt_tokens":1}}\n\ndata: [DONE]\n\n';
    const r = assembleSse(text, {});
    assert.strictEqual(r.family, 'openai-chat');
    assert.strictEqual(r.ok, true);
});

test('认不出的族降级为 unknown', () => {
    const r = assembleSse('data: {"chunk":"x","n":1}\n\ndata: [DONE]\n\n', {});
    assert.strictEqual(r.family, null);
    assert.strictEqual(r.reason, 'unknown-family');
});

test('truncated 标志透传', () => {
    const r = assembleSse('data: {"choices":[{"delta":{"content":"x"}}]}\n\n', { truncated: true });
    assert.strictEqual(r.truncated, true);
});

// ---- 补充覆盖 ----

test('多行 data 以换行连接后仍可解析', () => {
    const evs = parseSseEvents('data: {"a":\ndata: 1}\n\n');
    assert.strictEqual(evs.length, 1);
    assert.strictEqual(evs[0].data, '{"a":\n1}');
    assert.deepStrictEqual(evs[0].json, { a: 1 });
});

test('raw 保留原始块文本', () => {
    const evs = parseSseEvents('event: ping\ndata: {"type":"ping"}\n\n');
    assert.strictEqual(evs[0].raw, 'event: ping\ndata: {"type":"ping"}');
});

test('空流 reason 为 empty', () => {
    const r = assembleSse('', {});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'empty');
    assert.strictEqual(r.family, null);
});

test('数据不是合法 JSON 时 reason 为 parse-error', () => {
    const r = assembleSse('event: message_start\ndata: {坏掉的\n\n', {});
    assert.strictEqual(r.family, 'anthropic');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'parse-error');
});

test('Anthropic thinking 增量与 usage 合并', () => {
    const text = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":3,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"想"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.result.content[0].thinking, '想');
    assert.strictEqual(r.result.usage.input_tokens, 3, 'message_start 的 usage 不应被覆盖');
    assert.strictEqual(r.result.usage.output_tokens, 2);
});

test('无法解释的事件记入 warnings 而不丢弃', () => {
    const text = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m"}}\n\n',
        'event: mystery_event\ndata: {"type":"mystery_event","x":1}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.warnings.length, 1);
    assert.match(r.warnings[0], /mystery_event/);
});

test('OpenAI chat 的 tool_calls 按 index 累加 arguments', () => {
    const text = [
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"tc1","type":"function","function":{"name":"f","arguments":""}}]}}]}\n\n',
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"a\\":1}"}}]}}]}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    const call = r.result.choices[0].message.tool_calls[0];
    assert.strictEqual(call.id, 'tc1');
    assert.strictEqual(call.function.name, 'f');
    assert.strictEqual(call.function.arguments, '{"a":1}');
});

test('OpenAI responses 的 response.completed 覆盖整体', () => {
    const text = [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"r1","model":"gpt-5","status":"in_progress","output":[]}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":0,"delta":"答"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","model":"gpt-5","status":"completed","usage":{"input_tokens":1,"output_tokens":2},"output":[]}}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.family, 'openai-responses');
    assert.strictEqual(r.result.status, 'completed');
    assert.strictEqual(r.result.usage.output_tokens, 2);
});

test('Responses 的 output_item.done 不打乱输出项顺序', () => {
    const text = [
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"i0","type":"message","content":[]}}\n\n',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"i1","type":"function_call","content":[]}}\n\n',
        'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"i0","type":"message","status":"completed","content":[{"type":"output_text","text":"甲"}]}}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.result.output.length, 2);
    assert.strictEqual(r.result.output[0].id, 'i0', '第一个输出项仍是 index 0');
    assert.strictEqual(r.result.output[1].id, 'i1');
});

test('Responses 的 response.completed 带出的 output 优先于增量组装', () => {
    const text = [
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"i1","type":"message","content":[]}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":0,"delta":"答"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[{"id":"i1","type":"message","status":"completed","content":[{"type":"output_text","text":"答案"}]}]}}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.result.output[0].content[0].text, '答案');
});

// ---- fix round 1：审查回归用例 ----

test('真实形态的 Responses 流不该产生告警', () => {
    const text = [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","object":"response","created_at":1700000000,"status":"in_progress","model":"gpt-5","output":[]}}\n\n',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message","status":"in_progress","role":"assistant","content":[]}}\n\n',
        'event: response.content_part.added\ndata: {"type":"response.content_part.added","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"答"}\n\n',
        'event: response.output_text.done\ndata: {"type":"response.output_text.done","item_id":"msg_1","output_index":0,"content_index":0,"text":"答"}\n\n',
        'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_1","type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"答"}]}}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","object":"response","status":"completed","model":"gpt-5","output":[{"id":"msg_1","type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"答"}]}],"usage":{"input_tokens":5,"output_tokens":1,"total_tokens":6}}}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.family, 'openai-responses');
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.warnings, [], '真实流不该有"未纳入组装"告警');
    assert.strictEqual(r.result.output[0].content[0].text, '答');
});

test('Anthropic 的 ping 与 redacted_thinking 不计告警', () => {
    const text = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m"}}\n\n',
        'event: ping\ndata: {"type":"ping"}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"redacted_thinking","data":"xx"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.deepStrictEqual(r.warnings, []);
    assert.strictEqual(r.result.content[0].type, 'redacted_thinking');
});

test('工具入参非法只告警一次且指向带坏 JSON 的增量事件', () => {
    const text = [
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"f","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{坏"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.warnings.length, 1, '同一处坏 JSON 只该有一条告警');
    assert.match(r.warnings[0], /content_block_delta/, '告警应指向带坏 JSON 的增量事件');
    assert.strictEqual(r.result.content[0].input, '{坏', '解析失败应保留原始串');
});

test('没有 index 的项不与已有数字 index 撞键', () => {
    const anthropic = [
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"A"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":"B"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"text","text":"C"}}\n\n',
    ].join('');
    const r = assembleSse(anthropic, {});
    assert.strictEqual(r.result.content.length, 3, '三个块都在，不能互相覆盖');
    assert.deepStrictEqual(r.result.content.map((b) => b.text), ['A', 'B', 'C']);

    const responses = [
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"i0","type":"message","content":[]}}\n\n',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":2,"item":{"id":"i2","type":"message","content":[]}}\n\n',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"ix","type":"message","content":[]}}\n\n',
    ].join('');
    const r2 = assembleSse(responses, {});
    assert.strictEqual(r2.result.output.length, 3, '三个输出项都在，不能互相覆盖');
    assert.deepStrictEqual(r2.result.output.map((it) => it.id), ['i0', 'i2', 'ix']);
});

test('Chat 缺 choices[].index 时多段 chunk 归到同一个 choice', () => {
    const text = [
        'data: {"choices":[{"delta":{"content":"x0"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"x1"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"x2"}}]}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.result.choices.length, 1, '无 index 的 chunk 属于同一个 choice');
    assert.strictEqual(r.result.choices[0].message.content, 'x0x1x2');
});

test('Responses 的 content_index>0 不留空洞', () => {
    const text = [
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"i1","type":"message","content":[]}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":2,"delta":"X"}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    const content = r.result.output[0].content;
    assert.strictEqual(content.length, 3);
    assert.ok(content[0] && typeof content[0] === 'object', 'content[0] 不能是空洞');
    assert.strictEqual(content[2].text, 'X');
});

test('Responses 的 function_call 项不带 content 字段', () => {
    const text = [
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_1","type":"function_call","call_id":"call_1","name":"f","arguments":""}}\n\n',
        'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":0,"delta":"{\\"a\\":1}"}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.result.output[0].type, 'function_call');
    assert.strictEqual('content' in r.result.output[0], false, 'SDK 的 function_call 项没有 content 字段');
    assert.strictEqual(r.result.output[0].arguments, '{"a":1}');
});

test('Chat 纯工具调用时 message.content 为 null', () => {
    const text = [
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"tc1","type":"function","function":{"name":"f","arguments":"{}"}}]}}]}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.result.choices[0].message.content, null);
    assert.strictEqual(r.result.choices[0].message.tool_calls[0].function.name, 'f');
});

test('Chat 首块带空 content 且只出工具调用时 content 仍为 null', () => {
    const text = [
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n',
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"tc1","type":"function","function":{"name":"f","arguments":"{}"}}]}}]}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.result.choices[0].message.content, null);
});

test('流首 BOM 不吞掉第一个事件', () => {
    const evs = parseSseEvents('﻿data: {"choices":[{"delta":{"content":"x"}}]}\n\n');
    assert.strictEqual(evs.length, 1);
    assert.deepStrictEqual(evs[0].json, { choices: [{ delta: { content: 'x' } }] });
    const r = assembleSse('﻿data: {"choices":[{"delta":{"content":"x"}}]}\n\n', {});
    assert.strictEqual(r.family, 'openai-chat');
});

test('坏工具入参在流末结算时也只告警一次且指向最后一个增量', () => {
    // 不带 content_block_stop → 走流末结算分支
    const text = [
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"f","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{坏"}}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.warnings.length, 1, '流末结算只该有一条告警');
    assert.match(r.warnings[0], /第 2 个事件（content_block_delta）/);
    assert.strictEqual(r.result.content[0].input, '{坏');
});

test('多个入参增量时告警指向最后一个而非第一个', () => {
    const text = [
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"f","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{坏"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"更坏"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.warnings.length, 1);
    assert.match(r.warnings[0], /第 3 个事件（content_block_delta）/,
        '告警应指向最后一个 input_json_delta（第 3 个事件），不是第一个（第 2 个）');
    assert.strictEqual(r.result.content[0].input, '{坏更坏');
});

test('同一 chunk 内两个无 index 的 tool_calls 各成一条、函数名不串接', () => {
    const text = [
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[' +
        '{"id":"a","type":"function","function":{"name":"f","arguments":"{}"}},' +
        '{"id":"b","type":"function","function":{"name":"g","arguments":"{}"}}]}}]}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    const calls = r.result.choices[0].message.tool_calls;
    assert.strictEqual(calls.length, 2, '两个并行调用应各自独立成条');
    assert.deepStrictEqual(calls.map((c) => c.id), ['a', 'b']);
    assert.deepStrictEqual(calls.map((c) => c.function.name), ['f', 'g'], '函数名不该被串接');
});

// function.name 的口径：**覆盖**（官方 SDK 同此），不做累加——
// 累加会把并行/重发的函数名串成一条（"fg"）。这条口径原为 77f5221 改的，
// 但没有用例钉住：改回累加不会有任何测试变红（口径变更裸奔）。
test('function.name 重复到达时是覆盖不是累加（SDK 口径）', () => {
    // 同一 index 的 tool_call，name 在两个分片里各到一次（上游重发 name）
    const text = [
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"tc1","type":"function","function":{"name":"f","arguments":""}}]}}]}\n\n',
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"f","arguments":"{}"}}]}}]}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    const call = r.result.choices[0].message.tool_calls[0];
    assert.strictEqual(call.function.name, 'f', 'name 重复到达应覆盖（不得累加成 "ff"）');
    assert.strictEqual(call.function.arguments, '{}', 'arguments 仍是累加口径');
});

test('同一 chunk 内两个无 index 的 choices 各成一条', () => {
    const text = [
        'data: {"id":"c1","model":"gpt","choices":[{"delta":{"content":"A"}},{"delta":{"content":"B"}}]}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.result.choices.length, 2, '两个并行 choice 应各自独立成条');
    assert.deepStrictEqual(r.result.choices.map((c) => c.message.content), ['A', 'B']);
});

test('浏览器分支:挂到全局 ViewerSse 并能组装', () => {
    const code = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'viewer', 'sse-assemble.js'), 'utf8');
    const sandbox = { self: {} };
    vm.runInNewContext(code, sandbox);
    const api = sandbox.self.ViewerSse;
    assert.ok(api, 'self.ViewerSse 应被挂上');
    assert.strictEqual(typeof api.parseSseEvents, 'function');
    assert.strictEqual(typeof api.assembleSse, 'function');
    const r = api.assembleSse('data: {"choices":[{"delta":{"content":"x"}}]}\n\n', {});
    assert.strictEqual(r.family, 'openai-chat');
});

// ---- 真实抓包补齐：Anthropic 起始块字段不得被丢弃 ----

test('Anthropic thinking 块:content_block_start 自带的 signature 保留并与 signature_delta 累加', () => {
    const text = [
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":"AB"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"CD"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.result.content[0].signature, 'ABCD');
});

test('Anthropic tool_use 块:content_block_start 自带的 input 保留(无增量时)', () => {
    const text = 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"f","input":{"a":1}}}\n\n';
    const r = assembleSse(text, {});
    assert.deepStrictEqual(r.result.content[0].input, { a: 1 });
});

test('Anthropic 起始块的其他字段(cache_control 等)原样保留', () => {
    const text = 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"","cache_control":{"type":"ephemeral"}}}\n\n';
    const r = assembleSse(text, {});
    assert.deepStrictEqual(r.result.content[0].cache_control, { type: 'ephemeral' });
});

// ---- wsl 真实抓包补齐：Chat 流 [DONE] 后不得继续消费 ----

test('OpenAI Chat 流:[DONE] 之后的事件忽略并记告警（不把两段流拼在一起）', () => {
    const text = [
        'data: {"id":"a","model":"m","choices":[{"index":0,"delta":{"content":"第一段"}}]}\n\n',
        'data: {"id":"a","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: {"id":"a","model":"m","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n',
        'data: [DONE]\n\n',
        'data: {"id":"b","model":"m","choices":[{"index":0,"delta":{"content":"第二段"}}]}\n\n',
        'data: {"id":"b","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.family, 'openai-chat');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.result.id, 'a');
    assert.strictEqual(r.result.choices[0].message.content, '第一段');
    assert.deepStrictEqual(r.result.usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 });
    assert.ok(r.warnings.some(w => /\[DONE\] 之后/.test(w)), 'DONE 之后的事件应记告警');
});
