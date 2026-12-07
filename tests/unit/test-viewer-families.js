// test-viewer-families.js
// 族描述表与族识别单元测试：三族区分性字段、结构歧义不猜、端点/后端协议作权威信号、
// 响应侧判据、非 JSON 与畸形输入的降级、浏览器分支（UMD）可加载。
// 运行：node --test tests/unit/test-viewer-families.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { detectFamily, detectFamilyForSide, FAMILIES } = require('../../src/viewer/families');

test('Responses 族:顶层 input / instructions', () => {
    assert.strictEqual(detectFamily('{"model":"m","input":"hi"}'), 'openai-responses');
    assert.strictEqual(detectFamily('{"model":"m","instructions":"sys"}'), 'openai-responses');
});

test('Anthropic 族:区分性字段', () => {
    assert.strictEqual(detectFamily('{"model":"m","system":"s","messages":[]}'), 'anthropic');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"tools":[{"name":"t","input_schema":{}}]}'), 'anthropic');
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"user","content":[{"type":"thinking","thinking":"x"}]}]}'), 'anthropic');
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"user","content":[{"type":"tool_use","name":"t","input":{}}]}]}'), 'anthropic');
});

test('OpenAI Chat 族:区分性字段', () => {
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"system","content":"s"}]}'), 'openai-chat');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"tools":[{"type":"function","function":{"name":"t","parameters":{}}}]}'), 'openai-chat');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"stream_options":{"include_usage":true}}'), 'openai-chat');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"response_format":{"type":"json_object"}}'), 'openai-chat');
});

test('结构歧义不猜(text 块两边都用)', () => {
    const ambiguous = '{"model":"m","max_tokens":100,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}]}';
    assert.strictEqual(detectFamily(ambiguous), null, '歧义必须返回 null');
});

test('端点协议是权威信号', () => {
    const ambiguous = '{"model":"m","max_tokens":100,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}]}';
    assert.strictEqual(detectFamilyForSide(ambiguous, { endpointProtocol: 'anthropic-compat', side: 'request' }), 'anthropic');
    assert.strictEqual(detectFamilyForSide('{"model":"m","messages":[]}', { backendProtocol: 'anthropic', side: 'upstreamRequest' }), 'anthropic');
    assert.strictEqual(detectFamilyForSide('{"model":"m","messages":[]}', { backendProtocol: 'openai', side: 'upstreamRequest' }), 'openai-chat');
});

test('描述表三族齐备且字段名正确', () => {
    for (const k of ['anthropic', 'openai-chat', 'openai-responses']) {
        assert.ok(FAMILIES[k], `缺族 ${k}`);
        assert.ok(FAMILIES[k].label);
        assert.ok(FAMILIES[k].usage.input && FAMILIES[k].usage.output);
    }
    assert.strictEqual(FAMILIES.anthropic.usage.input, 'input_tokens');
    assert.strictEqual(FAMILIES['openai-chat'].usage.input, 'prompt_tokens');
});

// ---- 以下为实现补充的覆盖（判据取舍与降级行为）----

test('描述表:字段映射/结束标记/参数清单齐备', () => {
    assert.strictEqual(FAMILIES.anthropic.endEvent, 'message_stop');
    assert.strictEqual(FAMILIES['openai-chat'].endEvent, '[DONE]');
    assert.strictEqual(FAMILIES['openai-responses'].endEvent, 'response.completed');
    assert.strictEqual(FAMILIES.anthropic.stop, 'stop_reason');
    assert.strictEqual(FAMILIES['openai-chat'].stop, 'finish_reason');
    assert.strictEqual(FAMILIES['openai-responses'].stop, 'status');
    assert.strictEqual(FAMILIES.anthropic.request.system, 'system');
    assert.strictEqual(FAMILIES['openai-chat'].request.messages, 'messages');
    assert.strictEqual(FAMILIES['openai-responses'].request.input, 'input');
    assert.ok(FAMILIES.anthropic.request.params.includes('max_tokens'));
    assert.ok(FAMILIES['openai-responses'].request.params.includes('max_output_tokens'));
    assert.deepStrictEqual(FAMILIES['openai-chat'].response.usage, ['prompt_tokens', 'completion_tokens']);
    assert.strictEqual(FAMILIES.anthropic.fields.messages, 'messages');
    assert.strictEqual(FAMILIES['openai-responses'].fields.messages, 'input');
    assert.ok(FAMILIES.anthropic.accent && FAMILIES['openai-chat'].accent);
});

// ---- 判据逐条覆盖：每条判据一条断言（改错一个键名/拼写必须失败）----

test('判据逐条覆盖:Responses', () => {
    assert.strictEqual(detectFamily('{"model":"m","input":"hi"}'), 'openai-responses', '顶层 input 字符串');
    assert.strictEqual(detectFamily('{"model":"m","input":[{"role":"user"}]}'), 'openai-responses', '顶层 input 数组');
    assert.strictEqual(detectFamily('{"model":"m","instructions":"sys"}'), 'openai-responses', '顶层 instructions');
    assert.strictEqual(detectFamily('{"model":"m","input":123}'), null, 'input 只认数组或字符串');
});

test('判据逐条覆盖:Anthropic', () => {
    assert.strictEqual(detectFamily('{"model":"m","system":"s","messages":[]}'), 'anthropic', '顶层 system');
    assert.strictEqual(detectFamily('{"model":"m","thinking":{"type":"enabled"},"messages":[]}'), 'anthropic', '顶层 thinking');
    assert.strictEqual(detectFamily('{"model":"m","stop_sequences":["x"],"messages":[]}'), 'anthropic', '顶层 stop_sequences');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"tools":[{"name":"t","input_schema":{}}]}'), 'anthropic', 'tools[].input_schema');
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"user","content":[{"type":"thinking","thinking":"x"}]}]}'), 'anthropic', '内容块 thinking');
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"user","content":[{"type":"tool_use","name":"t","input":{}}]}]}'), 'anthropic', '内容块 tool_use');
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}]}'), 'anthropic', '内容块 tool_result');
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"user","content":[{"type":"image","source":{}}]}]}'), 'anthropic', '内容块 image');
});

test('判据逐条覆盖:OpenAI Chat', () => {
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"system","content":"s"}]}'), 'openai-chat', "messages[].role==='system'");
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"tools":[{"type":"function","function":{"name":"t","parameters":{}}}]}'), 'openai-chat', 'tools[].function');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"tools":[{"type":"function","name":"t","parameters":{}}]}'), 'openai-chat', "tools[].type==='function'");
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"response_format":{"type":"json_object"}}'), 'openai-chat', '顶层 response_format');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"stream_options":{"include_usage":true}}'), 'openai-chat', '顶层 stream_options');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"parallel_tool_calls":true}'), 'openai-chat', '顶层 parallel_tool_calls');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"max_completion_tokens":100}'), 'openai-chat', '顶层 max_completion_tokens');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"n":2}'), 'openai-chat', '顶层 n');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"seed":42}'), 'openai-chat', '顶层 seed');
});

test('metadata 三族共有 → 不作判据(带 metadata 的 Chat 请求不得判成 Anthropic)', () => {
    // Chat 官方参考有 metadata（key-value pairs），Responses 也有，Anthropic 有 metadata.user_id
    const chatWithMetadata = '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}],"metadata":{"user_id":"u1"}}';
    assert.strictEqual(detectFamily(chatWithMetadata), null, 'metadata 不是区分性字段');
    // 同理：只带 metadata 的 Anthropic body 也判不出（不猜）
    assert.strictEqual(detectFamily('{"model":"claude","messages":[],"metadata":{"user_id":"u1"}}'), null);
});

test('响应侧判据:message / chat.completion / response', () => {
    const anthropicRes = '{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"text","text":"hi"}],"model":"claude","stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":2}}';
    assert.strictEqual(detectFamily(anthropicRes), 'anthropic');
    const chatRes = '{"id":"c1","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}';
    assert.strictEqual(detectFamily(chatRes), 'openai-chat');
    const responsesRes = '{"id":"r1","object":"response","status":"completed","output":[{"type":"message","content":[]}],"usage":{"input_tokens":1,"output_tokens":2}}';
    assert.strictEqual(detectFamily(responsesRes), 'openai-responses');
});

test('两族判据同时命中 → 歧义返回 null', () => {
    // 顶层 system(Anthropic 判据) 与 messages[].role==='system'(Chat 判据) 同时命中
    const both = '{"model":"m","system":"s","messages":[{"role":"system","content":"x"}]}';
    assert.strictEqual(detectFamily(both), null, '两族判据撞车时不得猜');
});

test('text 块与 max_tokens 不作判据', () => {
    // content 为字符串不是区分性字段：Anthropic 也允许字符串 content → 结构上分不清
    assert.strictEqual(detectFamily('{"model":"m","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}'), null);
    assert.strictEqual(detectFamily('{"model":"m","max_tokens":100,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}]}'), null);
});

test('非 JSON 与畸形输入降级为 null 且不抛', () => {
    assert.strictEqual(detectFamily(''), null);
    assert.strictEqual(detectFamily('hello world'), null);
    assert.strictEqual(detectFamily(null), null);
    assert.strictEqual(detectFamily(undefined), null);
    assert.strictEqual(detectFamily('{"a":1'), null, '截断且无区分性字段 → null');
    assert.strictEqual(detectFamily('{"model":"m","system":"s"'), 'anthropic', '截断但已扫到的判据仍生效');
});

test('端点协议兜底:非 anthropic-compat 的端点走结构判据', () => {
    const anthropic = '{"model":"m","system":"s","messages":[]}';
    assert.strictEqual(detectFamilyForSide(anthropic, { endpointProtocol: 'passthrough', side: 'request' }), 'anthropic');
    assert.strictEqual(detectFamilyForSide('{"model":"m","messages":[]}', { endpointProtocol: 'passthrough', side: 'request' }), null);
    assert.strictEqual(detectFamilyForSide('{"model":"m","messages":[]}', { side: 'request' }), null);
});

test('上游请求体:后端协议说了算(即使结构看着像别的族)', () => {
    const anthropicShaped = '{"model":"m","system":"s","messages":[]}';
    assert.strictEqual(detectFamilyForSide(anthropicShaped, { backendProtocol: 'openai', side: 'upstreamRequest' }), 'openai-chat');
    assert.strictEqual(detectFamilyForSide(anthropicShaped, { backendProtocol: 'anthropic', side: 'upstreamRequest' }), 'anthropic');
});

test('响应侧无协议兜底 → 走结构判据', () => {
    const chatRes = '{"object":"chat.completion","choices":[]}';
    assert.strictEqual(detectFamilyForSide(chatRes, { backendProtocol: 'openai', side: 'upstreamResponse' }), 'openai-chat');
});

test('浏览器分支:挂到全局 ViewerFamilies 并能认族', () => {
    const code = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'viewer', 'families.js'), 'utf8');
    const sandbox = { self: { ViewerJsonScan: require('../../src/viewer/json-scan') } };
    vm.runInNewContext(code, sandbox);
    const api = sandbox.self.ViewerFamilies;
    assert.ok(api, 'self.ViewerFamilies 应被挂上');
    assert.strictEqual(typeof api.detectFamily, 'function');
    assert.strictEqual(api.detectFamily('{"model":"m","system":"s","messages":[]}'), 'anthropic');
});
