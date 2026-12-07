// test-viewer-families.js
// 族描述表与族识别单元测试：三族区分性字段、结构歧义不猜、端点/后端协议作权威信号、
// 响应侧判据、非 JSON 与畸形输入的降级、浏览器分支（UMD）可加载；
// 请求侧族解析器：三族请求体 → 统一 IR（消息块 / 段落 / 工具清单 / 摘要卡）。
// 运行：node --test tests/unit/test-viewer-families.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
    detectFamily, detectFamilyForSide, FAMILIES,
    createIRBuilder, createRequestParser, parseRequestFamily,
} = require('../../src/viewer/families');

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

// ---- 请求侧族解析器（V1 Anthropic / V2 OpenAI Chat / V3 OpenAI Responses）----

test('Anthropic 请求:system + 多轮消息 + tool_use', () => {
    const ir = parseRequestFamily('anthropic', JSON.stringify({
        model: 'claude-opus-4-1', max_tokens: 100, system: '你是助手',
        messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: [
                { type: 'thinking', thinking: '想一想' },
                { type: 'text', text: '你好' },
                { type: 'tool_use', id: 'tu1', name: 'get_weather', input: { city: '北京' } },
            ] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '晴' }] },
        ],
        tools: [{ name: 'get_weather', description: '查天气', input_schema: { type: 'object' } }],
    }));
    assert.strictEqual(ir.family, 'anthropic');
    assert.deepStrictEqual(ir.blocks.map(b => b.role), ['system', 'user', 'assistant', 'user']);
    const asst = ir.blocks[2];
    assert.deepStrictEqual(asst.segments.map(s => s.kind), ['thinking', 'text', 'tool_use']);
    assert.strictEqual(asst.segments[2].name, 'get_weather');
    assert.deepStrictEqual(asst.segments[2].input, { city: '北京' });
    assert.strictEqual(ir.tools.length, 1);
    assert.strictEqual(ir.tools[0].name, 'get_weather');
});

test('OpenAI Chat 请求:tool_calls 与 tool 结果消息', () => {
    const ir = parseRequestFamily('openai-chat', JSON.stringify({
        model: 'gpt-x', messages: [
            { role: 'system', content: 's' },
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: null, tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } } ] },
            { role: 'tool', tool_call_id: 'c1', content: '42' },
        ],
    }));
    assert.deepStrictEqual(ir.blocks.map(b => b.role), ['system', 'user', 'assistant', 'tool']);
    assert.strictEqual(ir.blocks[2].segments[0].kind, 'tool_use');
    assert.deepStrictEqual(ir.blocks[2].segments[0].input, { a: 1 });
    assert.strictEqual(ir.blocks[3].segments[0].kind, 'tool_result');
});

test('Responses 请求:instructions + input 数组项', () => {
    const ir = parseRequestFamily('openai-responses', JSON.stringify({
        model: 'gpt-5', instructions: 'sys',
        input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
            { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
            { type: 'function_call_output', call_id: 'c1', output: 'ok' },
        ],
    }));
    assert.deepStrictEqual(ir.blocks.map(b => b.role), ['system', 'user', 'assistant', 'tool']);
});

test('截断请求体仍产出部分 IR 并标 truncated', () => {
    const ir = parseRequestFamily('anthropic', '{"model":"m","messages":[{"role":"user","content":"hi"}');
    assert.strictEqual(ir.truncated, true);
    assert.ok(ir.blocks.length >= 1, '已扫出的消息块应保留');
});

// ---- 实现补充的覆盖（IR 形状、摘要卡、降级、护栏）----

test('请求 IR 形状:标题/摘要卡/工具清单字段齐备', () => {
    const ir = parseRequestFamily('anthropic', JSON.stringify({
        model: 'claude-opus-4-1', max_tokens: 100, temperature: 0.5,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 't', description: 'd', input_schema: { type: 'object' } }],
    }));
    assert.strictEqual(ir.title, 'Anthropic Messages');
    assert.ok(Array.isArray(ir.summary));
    assert.ok(Array.isArray(ir.notices));
    assert.strictEqual(ir.truncated, false);
    const model = ir.summary.find(s => s.kind === 'model');
    assert.strictEqual(model.value, 'claude-opus-4-1');
    const params = ir.summary.filter(s => s.kind === 'param').map(s => s.label);
    assert.deepStrictEqual(params, ['max_tokens', 'temperature']);
    assert.deepStrictEqual(ir.tools[0], { name: 't', description: 'd', schema: { type: 'object' } });
    assert.deepStrictEqual(Object.keys(ir.blocks[0]).sort(), ['meta', 'role', 'segments']);
});

test('Anthropic:system 为块数组 / 图片块 / 工具返回', () => {
    const ir = parseRequestFamily('anthropic', JSON.stringify({
        model: 'm',
        system: [{ type: 'text', text: '规则一' }, { type: 'text', text: '规则二' }],
        messages: [
            { role: 'user', content: [
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            ] },
            { role: 'assistant', content: [
                { type: 'tool_use', id: 'tu1', name: 'f', input: { a: [1, 2] } },
            ] },
            { role: 'user', content: [
                { type: 'tool_result', tool_use_id: 'tu1', content: '晴 25℃' },
            ] },
        ],
    }));
    assert.strictEqual(ir.blocks[0].role, 'system');
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.text), ['规则一', '规则二']);
    assert.strictEqual(ir.blocks[1].segments[0].kind, 'image');
    assert.strictEqual(ir.blocks[1].segments[0].name, 'image/png');
    assert.deepStrictEqual(ir.blocks[2].segments[0].input, { a: [1, 2] });
    assert.strictEqual(ir.blocks[3].segments[0].kind, 'tool_result');
    assert.strictEqual(ir.blocks[3].segments[0].toolUseId, 'tu1');
    assert.strictEqual(ir.blocks[3].segments[0].content, '晴 25℃');
});

test('OpenAI Chat:工具清单在 function 里 / reasoning_content 成段', () => {
    const ir = parseRequestFamily('openai-chat', JSON.stringify({
        model: 'gpt-x',
        messages: [
            { role: 'assistant', content: '想一下', reasoning_content: '推理过程' },
        ],
        tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }],
    }));
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['text', 'reasoning']);
    assert.deepStrictEqual(ir.tools[0], { name: 'f', description: 'd', schema: { type: 'object' } });
});

test('OpenAI Responses:reasoning 项 / 字符串 input', () => {
    const ir = parseRequestFamily('openai-responses', JSON.stringify({
        model: 'gpt-5',
        input: [
            { type: 'reasoning', summary: [{ type: 'summary_text', text: '推理' }] },
            { type: 'message', role: 'user', content: '你好' },
        ],
    }));
    assert.deepStrictEqual(ir.blocks.map(b => b.role), ['assistant', 'user']);
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['reasoning']);
    assert.deepStrictEqual(ir.blocks[1].segments.map(s => s.kind), ['text']);

    const strIr = parseRequestFamily('openai-responses', JSON.stringify({ model: 'gpt-5', input: '直接一句' }));
    assert.deepStrictEqual(strIr.blocks.map(b => b.role), ['user']);
    assert.strictEqual(strIr.blocks[0].segments[0].text, '直接一句');
});

test('请求解析降级:空体 / 非 JSON / 未知族都不抛', () => {
    const empty = parseRequestFamily('anthropic', '');
    assert.deepStrictEqual(empty.blocks, []);
    assert.ok(empty.notices.length >= 1, '空体应给告警');

    const bad = parseRequestFamily('anthropic', 'not json at all');
    assert.deepStrictEqual(bad.blocks, []);

    const unknown = parseRequestFamily('no-such-family', '{"a":1}');
    assert.deepStrictEqual(unknown.blocks, []);
    assert.ok(unknown.notices.length >= 1, '未知族应给告警');
});

test('请求解析:未闭合的嵌套对象不产出垃圾段落', () => {
    // tool_use 的 input 未闭合：整段 parse 失败 → 保留原始串，不抛
    const ir = parseRequestFamily('anthropic', JSON.stringify({
        model: 'm',
        messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'f' }] }],
    }));
    assert.strictEqual(ir.blocks[0].segments[0].kind, 'tool_use');
    assert.strictEqual(ir.blocks[0].segments[0].input, null, '没有 input 时为空');
});

test('截断体:未闭合的内容块仍产出已扫到的段落', () => {
    // 截断体也要部分呈现：已扫到的 type/name/id 照样成段，input 片段 parse 失败留原始串
    const ir = parseRequestFamily('anthropic',
        '{"model":"m","messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"f","input":{"a":1');
    assert.strictEqual(ir.truncated, true);
    const seg = ir.blocks[0].segments[0];
    assert.strictEqual(seg.kind, 'tool_use');
    assert.strictEqual(seg.name, 'f');
    assert.strictEqual(seg.toolUseId, 't1');
    assert.strictEqual(seg.input, '{"a":1', 'parse 失败保留原始串');
});

test('请求解析:告警带键路径,便于定位', () => {
    const ir = parseRequestFamily('anthropic', JSON.stringify({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: '怪类型' }] }],
    }));
    assert.strictEqual(ir.notices.length, 1);
    assert.match(ir.notices[0], /messages\[0\]\.content\[1\]/);
});

// ---- 段落类型映射的断言兜底（改错 kind 必须失败）----

test('Responses function_call 段:tool_use + call_id 作 toolUseId', () => {
    const ir = parseRequestFamily('openai-responses', JSON.stringify({
        input: [{ type: 'function_call', call_id: 'call_1', name: 'f', arguments: '{"a":1}' }],
    }));
    const seg = ir.blocks[0].segments[0];
    assert.strictEqual(seg.kind, 'tool_use');
    assert.strictEqual(seg.toolUseId, 'call_1');
    assert.strictEqual(seg.name, 'f');
    assert.deepStrictEqual(seg.input, { a: 1 });
});

test('Responses function_call_output 段:tool_result + call_id 作 toolUseId', () => {
    const ir = parseRequestFamily('openai-responses', JSON.stringify({
        input: [{ type: 'function_call_output', call_id: 'call_1', output: 'ok' }],
    }));
    const seg = ir.blocks[0].segments[0];
    assert.strictEqual(seg.kind, 'tool_result');
    assert.strictEqual(seg.toolUseId, 'call_1');
    assert.strictEqual(seg.content, 'ok');
});

test('Chat image_url 段:kind=image', () => {
    const ir = parseRequestFamily('openai-chat', JSON.stringify({
        messages: [{ role: 'user', content: [
            { type: 'image_url', image_url: { url: 'https://x/y.png', detail: 'auto' } },
        ] }],
    }));
    const seg = ir.blocks[0].segments[0];
    assert.strictEqual(seg.kind, 'image');
    assert.match(seg.url, /x\/y\.png$/);
});

test('Chat tool_use / tool_result 段带 toolUseId', () => {
    const ir = parseRequestFamily('openai-chat', JSON.stringify({
        messages: [
            { role: 'assistant', content: null, tool_calls: [
                { id: 'call_9', type: 'function', function: { name: 'f', arguments: '{}' } } ] },
            { role: 'tool', tool_call_id: 'call_9', content: '42' },
        ],
    }));
    assert.strictEqual(ir.blocks[0].segments[0].kind, 'tool_use');
    assert.strictEqual(ir.blocks[0].segments[0].toolUseId, 'call_9');
    assert.strictEqual(ir.blocks[1].segments[0].kind, 'tool_result');
    assert.strictEqual(ir.blocks[1].segments[0].toolUseId, 'call_9');
});

// ---- 审查提出的其余必修项 ----

test('未提供原文:嵌套对象落 null 并告警(不是空串)', () => {
    // createRequestParser(family) 不带原文 → 子收集器切不出片段。
    // 落 null（空串会让渲染器把"没解析出来"当成"没有参数"），并给出告警。
    const parser = createRequestParser('anthropic');
    const events = require('../../src/viewer/json-scan').scan(JSON.stringify({
        messages: [{ role: 'assistant', content: [
            { type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } },
        ] }],
    }));
    let step = events.next();
    while (!step.done) { parser.handle(step.value); step = events.next(); }
    const ir = parser.finish(false);
    const seg = ir.blocks[0].segments[0];
    assert.strictEqual(seg.kind, 'tool_use');
    assert.strictEqual(seg.input, null, '没有原文时嵌套对象应落 null');
    assert.ok(ir.notices.some(n => /未提供原文/.test(n)), '应告警说明嵌套对象没解析出来');
});

test('Chat 对象型参数 response_format 进摘要卡', () => {
    // response_format 按 OpenAI API 永远是对象 → 不能只靠标量事件采集
    const ir = parseRequestFamily('openai-chat', JSON.stringify({
        model: 'gpt-x', temperature: 0.5,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: 'hi' }],
    }));
    const param = ir.summary.find(s => s.kind === 'param' && s.label === 'response_format');
    assert.ok(param, 'response_format 应出现在摘要卡');
    assert.match(String(param.value), /json_object/);
});

test('number 事件不当 JSON 字符串解析', () => {
    // 扫描器的 number 事件带的是原始文本（'123' 也是 string）→ 不能按"是字符串"去 JSON.parse
    // （否则 '123' 会被解成数字 123，与其余数字字段口径不一致）
    const ir = parseRequestFamily('anthropic', JSON.stringify({
        messages: [{ role: 'assistant', content: [
            { type: 'tool_use', id: 't1', name: 'f', input: 123 },
        ] }],
    }));
    const seg = ir.blocks[0].segments[0];
    assert.strictEqual(seg.input, '123', '数字原文原样保留，不被 JSON.parse 成数字');
});

// ---- 审查提出的 Minor 项 ----

test('顶层键类型不对(messages 不是数组)给告警', () => {
    const ir = parseRequestFamily('anthropic', '{"model":"m","messages":"notarray"}');
    assert.deepStrictEqual(ir.blocks, []);
    assert.ok(ir.notices.some(n => /messages/.test(n) && /数组/.test(n)), '应告警 messages 应为数组');
});

test('Chat role=tool 且 content 是数组:内容并进 tool_result', () => {
    const ir = parseRequestFamily('openai-chat', JSON.stringify({
        messages: [{ role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: '42' }] }],
    }));
    const segs = ir.blocks[0].segments;
    assert.strictEqual(segs.length, 1, '只出一段，不该再叠一张空 tool_result');
    assert.strictEqual(segs[0].kind, 'tool_result');
    assert.strictEqual(segs[0].content, '42');
});

test('Anthropic 图片段记来源(media_type / 来源形态 / URL)', () => {
    const base64Ir = parseRequestFamily('anthropic', JSON.stringify({
        messages: [{ role: 'user', content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ] }],
    }));
    assert.strictEqual(base64Ir.blocks[0].segments[0].kind, 'image');
    assert.strictEqual(base64Ir.blocks[0].segments[0].name, 'image/png');

    const urlIr = parseRequestFamily('anthropic', JSON.stringify({
        messages: [{ role: 'user', content: [
            { type: 'image', source: { type: 'url', url: 'https://x/y.png' } },
        ] }],
    }));
    assert.strictEqual(urlIr.blocks[0].segments[0].name, 'url', '没有 media_type 时记来源形态');
    assert.match(urlIr.blocks[0].segments[0].url, /x\/y\.png$/);
});

// ---- fix round 2：成员序无关性 / 无原文降级 / 字符串数组 input ----

test('Chat role=tool:content 排在 role 前后都只出一段 tool_result', () => {
    // JSON 成员序不保证：role 可能在 content 之后 → 定性必须推迟，不能在容器打开时刻定角色
    const msgs = [
        '{"role":"tool","tool_call_id":"c1","content":["42"]}',
        '{"content":["42"],"role":"tool","tool_call_id":"c1"}',
        '{"role":"tool","tool_call_id":"c1","content":[{"type":"text","text":"42"}]}',
        '{"content":[{"type":"text","text":"42"}],"role":"tool","tool_call_id":"c1"}',
    ];
    for (const msg of msgs) {
        const ir = parseRequestFamily('openai-chat', '{"messages":[' + msg + ']}');
        const segs = ir.blocks[0].segments;
        assert.strictEqual(segs.length, 1, '只出一段：' + msg);
        assert.strictEqual(segs[0].kind, 'tool_result', msg);
        assert.strictEqual(segs[0].toolUseId, 'c1', msg);
        assert.strictEqual(segs[0].content, '42', msg);
    }
});

test('Chat role=tool:content 是字符串时同样只出一段', () => {
    for (const msg of [
        '{"role":"tool","tool_call_id":"c1","content":"42"}',
        '{"content":"42","role":"tool","tool_call_id":"c1"}',
    ]) {
        const ir = parseRequestFamily('openai-chat', '{"messages":[' + msg + ']}');
        const segs = ir.blocks[0].segments;
        assert.strictEqual(segs.length, 1, msg);
        assert.strictEqual(segs[0].kind, 'tool_result', msg);
        assert.strictEqual(segs[0].content, '42', msg);
    }
});

test('Chat 非 tool 消息:content 排在 role 之前也成正文段', () => {
    const ir = parseRequestFamily('openai-chat',
        '{"messages":[{"content":"hi","role":"user"}]}');
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['text']);
    assert.strictEqual(ir.blocks[0].segments[0].text, 'hi');
});

test('Chat:content 排在 role 之前时段序仍按 JSON 序(text 在 tool_use 前)', () => {
    // role 排在最后（JSON 成员序不保证）→ 待定文本要放回内容数组原来的位置，
    // 否则会落到 tool_use 后面，段序与 JSON 序不符
    const ir = parseRequestFamily('openai-chat', JSON.stringify({
        messages: [{
            content: [{ type: 'text', text: 'x' }],
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
            role: 'assistant',
        }],
    }));
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['text', 'tool_use']);
});

test('Chat:缺 role 的消息也把内容成段(兜底 flush)', () => {
    const ir = parseRequestFamily('openai-chat', '{"messages":[{"content":"hi"}]}');
    assert.strictEqual(ir.blocks[0].role, 'unknown');
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['text']);
    assert.strictEqual(ir.blocks[0].segments[0].text, 'hi');
});

test('Chat:混型 content 数组的段序按 JSON 序(文本与非文本块交错)', () => {
    // 内容数组里文本块与非文本块交错时，段序必须跟 JSON 成员序一致 ——
    // 逐段攒（只记数组起始下标）会把文本块全挤到非文本块前面
    const img = { type: 'image_url', image_url: { url: 'https://x/y.png' } };
    const cases = [
        { content: [img, { type: 'text', text: 'x' }], role: 'assistant' },
        { role: 'assistant', content: [img, { type: 'text', text: 'x' }] },
        { content: [{ type: 'text', text: 'a' }, img, { type: 'text', text: 'b' }], role: 'assistant' },
    ];
    const expect = [['image', 'text'], ['image', 'text'], ['text', 'image', 'text']];
    for (let i = 0; i < cases.length; i++) {
        const ir = parseRequestFamily('openai-chat', JSON.stringify({ messages: [cases[i]] }));
        assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), expect[i],
            '段序应与 JSON 序一致：' + JSON.stringify(cases[i]));
    }
});

test('Chat:混型 content 数组 + tool_calls,role 最后时段序仍按 JSON 序', () => {
    const ir = parseRequestFamily('openai-chat', JSON.stringify({
        messages: [{
            content: [{ type: 'image_url', image_url: { url: 'https://x/y.png' } }, { type: 'text', text: 'x' }],
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
            role: 'assistant',
        }],
    }));
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['image', 'text', 'tool_use']);
});

test('对象型参数:无原文时落 null 并告警', () => {
    // createRequestParser(family) 无第二参 → 切不出 response_format 的值
    const parser = createRequestParser('openai-chat');
    const it = require('../../src/viewer/json-scan').scan('{"response_format":{"type":"json_object"}}');
    let step = it.next();
    while (!step.done) { parser.handle(step.value); step = it.next(); }
    const ir = parser.finish(false);
    const param = ir.summary.find(s => s.kind === 'param' && s.label === 'response_format');
    assert.ok(param, '应有条目');
    assert.strictEqual(param.value, null, '没有原文时参数值应落 null');
    assert.ok(ir.notices.some(n => /未提供原文/.test(n)), '应告警');
});

test('对象型参数:内容被截断时标"未解析"而非残缺 JSON', () => {
    const ir = parseRequestFamily('openai-chat',
        '{"response_format":{"type":"json_object"');
    const param = ir.summary.find(s => s.kind === 'param' && s.label === 'response_format');
    assert.ok(param, '应有条目');
    assert.strictEqual(param.value, '未解析');
    assert.ok(!String(param.value).includes('json_object'), '不该显示残缺 JSON 原文');
});

test('对象型参数:告警文案分清"截断"与"畸形但完整"', () => {
    // ① 结构闭合但语法坏（尾逗号）→ 不是"内容不完整"
    const malformed = parseRequestFamily('openai-chat', '{"response_format":{"type":"json_object",}}');
    const m = malformed.notices.find(n => /response_format/.test(n));
    assert.ok(m, '应有告警');
    assert.match(m, /格式不合法|语法错误/);
    assert.ok(!/内容不完整/.test(m), '语法错误不该说成内容不完整：' + m);

    // ② 结构没闭合（真的被截断）→ 内容不完整
    const truncated = parseRequestFamily('openai-chat', '{"response_format":{"type":"json_object"');
    const t = truncated.notices.find(n => /response_format/.test(n));
    assert.ok(t, '应有告警');
    assert.match(t, /内容不完整|截断/);
    assert.ok(!/语法错误/.test(t), '截断不该说成语法错误：' + t);

    // 路径后缀不再重复参数名
    assert.strictEqual((m.match(/response_format/g) || []).length, 1, '参数名不该重复：' + m);
});

test('Responses input 是字符串数组:每个元素一个 user 块', () => {
    const ir = parseRequestFamily('openai-responses', JSON.stringify({ model: 'gpt-5', input: ['hello', 'world'] }));
    assert.deepStrictEqual(ir.blocks.map(b => b.role), ['user', 'user']);
    assert.deepStrictEqual(ir.blocks.map(b => b.segments[0].text), ['hello', 'world']);
});

test('IR 构建器与请求解析器可单独使用', () => {
    const builder = createIRBuilder('anthropic');
    builder.pushSummary({ label: '模型', value: 'm', kind: 'model' });
    const idx = builder.pushBlock({ role: 'user', segments: [], meta: {} });
    builder.pushSegment(idx, { kind: 'text', text: 'hi' });
    builder.pushTool({ name: 't', description: '', schema: null });
    builder.notice('测试告警');
    const ir = builder.finish(true);
    assert.strictEqual(ir.family, 'anthropic');
    assert.strictEqual(ir.title, 'Anthropic Messages');
    assert.strictEqual(ir.blocks[0].segments[0].text, 'hi');
    assert.strictEqual(ir.notices[0], '测试告警');
    assert.strictEqual(ir.truncated, true);

    // 事件处理器：喂事件流也能出 IR（不依赖 parseRequestFamily 的便捷封装）
    const parser = createRequestParser('anthropic');
    assert.strictEqual(typeof parser.handle, 'function');
    assert.strictEqual(typeof parser.finish, 'function');
    const ir2 = parser.finish(false);
    assert.strictEqual(ir2.family, 'anthropic');
    assert.deepStrictEqual(ir2.blocks, []);
});
