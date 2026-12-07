// test-viewer-sse.js
// SSE 事件解析与三族组装单元测试：event/data/注释/[DONE] 解析；三族按事件结构
// 自动识别并组装成规范对象；Anthropic 工具入参增量、OpenAI chat 空 choices 末块、
// Responses 分段定位；认不出族/空流/数据非 JSON 的降级；浏览器分支（UMD）可加载。
// 运行：node --test tests/unit/test-viewer-sse.js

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
        'event: ping\ndata: {"type":"ping"}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.warnings.length, 1);
    assert.match(r.warnings[0], /ping/);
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
