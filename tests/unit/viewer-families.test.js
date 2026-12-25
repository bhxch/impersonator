// viewer-families.test.js
// 族描述表与族识别单元测试：三族区分性字段、结构歧义不猜、端点/后端协议作权威信号、
// 响应侧判据、非 JSON 与畸形输入的降级、浏览器分支（UMD）可加载；
// 判据级防线（判据矩阵 / 判据清单完备性核对 / 共有形态负向探针 / 撞车消解矩阵）；
// 请求侧族解析器：三族请求体 → 统一 IR（消息块 / 段落 / 工具清单 / 摘要卡）；
// 响应侧族解析器：三族响应规范对象 → 同一套 IR（摘要卡 / 段落 / 结束原因 / usage）。
// 运行：bun test tests/unit/viewer-families.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
    detectFamily, detectFamilyForSide, FAMILIES, detectEvidence, familyDiscriminators,
    createIRBuilder, createRequestParser, parseRequestFamily,
    createResponseParser, parseResponseFamily,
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

// ---- 三族判据互不重叠（回归防线）----
// 判据一旦互相撞上，detectFamily 就从"判不出（null，不猜）"变成"猜一个族（猜错）"——
// usage 别名与段落类型全错，正是本特性要消灭的错误类。今天三族判据两两不撞，
// 这条性质此前**没有任何回归防线**（改了判据不会红）——这里把它钉住。
const FAMILY_CORPUS = [
    // Anthropic：顶层 system / thinking / stop_sequences、tools[].input_schema、
    // content 块类型、响应对象 type==='message'
    { family: 'anthropic', body: { model: 'm', system: 's', messages: [{ role: 'user', content: 'hi' }] } },
    { family: 'anthropic', body: { model: 'm', messages: [], tools: [{ name: 't', input_schema: { type: 'object' } }] } },
    { family: 'anthropic', body: { model: 'm', thinking: { type: 'enabled' }, messages: [] } },
    { family: 'anthropic', body: { model: 'm', stop_sequences: ['x'], messages: [] } },
    { family: 'anthropic', body: { model: 'm', messages: [{ role: 'user', content: [{ type: 'tool_use', name: 't', input: {} }] }] } },
    { family: 'anthropic', body: { type: 'message', content: [{ type: 'text', text: 'hi' }] } },
    // OpenAI Chat：messages[].role==='system'、tools[].function / type==='function'、
    // response_format / stream_options / parallel_tool_calls / max_completion_tokens / n / seed、
    // 响应对象 object==='chat.completion'
    { family: 'openai-chat', body: { model: 'm', messages: [{ role: 'system', content: 's' }] } },
    { family: 'openai-chat', body: { model: 'm', messages: [], tools: [{ type: 'function', function: { name: 't' } }] } },
    { family: 'openai-chat', body: { model: 'm', messages: [], stream_options: { include_usage: true } } },
    { family: 'openai-chat', body: { model: 'm', messages: [], response_format: { type: 'json_object' } } },
    { family: 'openai-chat', body: { model: 'm', messages: [], max_completion_tokens: 8, n: 1, seed: 7 } },
    { family: 'openai-chat', body: { object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'hi' } }] } },
    // OpenAI Responses：顶层 input（数组/字符串）、instructions、响应对象 object==='response'
    { family: 'openai-responses', body: { model: 'm', input: [{ role: 'user', content: 'hi' }] } },
    { family: 'openai-responses', body: { model: 'm', input: 'hi' } },
    { family: 'openai-responses', body: { model: 'm', instructions: 'sys' } },
    { family: 'openai-responses', body: { object: 'response', output: [] } },
];

test('三族判据互不重叠:每族的典型 body 只命中自己一族的判据', () => {
    for (const c of FAMILY_CORPUS) {
        const text = JSON.stringify(c.body);
        const ev = detectEvidence(text);
        const hit = ['openai-responses', 'anthropic', 'openai-chat'].filter(k => ev[k]);
        assert.deepStrictEqual(hit, [c.family],
            `body ${text} 命中的族判据应只有 ${c.family}，实际 ${JSON.stringify(hit)}`);
        assert.strictEqual(detectFamily(text), c.family, `body ${text} 应识别为 ${c.family}`);
    }
});

test('三族判据的顶层键集合两两不重叠', () => {
    const d = familyDiscriminators();
    const keys = {
        anthropic: d.anthropic.topKeys,
        'openai-chat': d['openai-chat'].topKeys,
        'openai-responses': d['openai-responses'].topKeys,
    };
    for (const [a, ka] of Object.entries(keys)) {
        for (const [b, kb] of Object.entries(keys)) {
            if (a === b) continue;
            const overlap = ka.filter(k => kb.includes(k));
            assert.deepStrictEqual(overlap, [],
                `${a} 与 ${b} 的顶层判据键重叠：${overlap.join(',')}（撞上就会把"判不出"变成"猜错"）`);
        }
    }
});

test('判据真撞车时 detectFamily 返回 null(不猜族)', () => {
    // 人工构造 Anthropic + Chat 双判据 body（system 是 Anthropic 的、response_format 是 Chat 的）：
    // 撞车时的正确行为是"判不出"（null → 落通用 JSON + 用户手选），不是随便挑一族
    const mixed = { model: 'm', system: 's', response_format: { type: 'json_object' }, messages: [] };
    const ev = detectEvidence(JSON.stringify(mixed));
    assert.ok(ev.anthropic && ev['openai-chat'], '前提：两个族的判据都命中');
    assert.strictEqual(detectFamily(JSON.stringify(mixed)), null, '撞车必须返回 null（不猜）');
});

// ---- A14 / A15：判据级防线 ----
//
// 上一节的语料级防线（每族几段典型 body 去撞判据）只挡住"把已有语料判坏了"，
// 挡不住"新增一条会误判别的 body 的判据"——新判据可能落在没人写进语料的形态上。
// 这里把防线提到**判据级**：
//   ① 判据矩阵：每条判据单独隔离时，只能命中自己那一族（判据的族归属唯一）；
//   ② 完备性交叉核对：familyDiscriminators() 声明的每条静态判据（顶层键 / 内容块类型）
//      都必须在本文件的判据表里有对应隔离条目——新增判据而不改表 → 变红；
//   ③ 全判据 body：一族把自己全部判据摆齐的 body，仍只命中自己那一族
//      （新增判据误判到别族的完整形态上 → 变红）；
//   ④ 负向探针：三族共有的形态必须判不出（null）——新增判据伸到共有形态上 → 变红；
//   ⑤ 撞车消解矩阵：两族判据同时命中时的定族规则（Responses 优先 / Anthropic×Chat → null）。
//
// 判据矩阵的依据是源码 src/viewer/families.js 的实际实现：
//   Responses ：顶层 input（数组/字符串）、顶层 instructions、
//               (object|type)==='response' 且顶层 output 是数组
//   Anthropic ：顶层 system / thinking / stop_sequences、tools[].input_schema、
//               messages[].content[] 的块 type ∈ {thinking,tool_use,tool_result,image}、
//               顶层 type==='message' 且顶层 content 是数组、
//               顶层 type==='error' 且带 error 对象、顶层仅 input_tokens（count_tokens 响应）
//   Chat      ：顶层 response_format / stream_options / parallel_tool_calls /
//               max_completion_tokens / n / seed、tools[].function、tools[].type==='function'、
//               messages[].role==='system'（弱判据，Anthropic 强证据在场时让位）、
//               顶层 object==='chat.completion'、choices[].message

const FAMILY_IDS = ['openai-responses', 'anthropic', 'openai-chat'];

// 判据表：每条判据一行 —— [族, 判据标识, 判据名, 最小 body]
// 判据标识：静态判据用顶层键名 / '~block:<type>'（与 familyDiscriminators() 对齐，便于完备性核对）；
//           结构类判据（源码没有导出清单）用 '~' 前缀的自造标识，在此显式列出。
const CRITERION_PROBES = [
    // ---- Responses ----
    ['openai-responses', 'input', '顶层 input 是字符串', { input: 'hi' }],
    ['openai-responses', 'input', '顶层 input 是数组', { input: [{ role: 'user' }] }],
    ['openai-responses', 'input', '顶层 input 是空数组', { input: [] }],
    ['openai-responses', 'instructions', '顶层 instructions', { instructions: 'sys' }],
    ['openai-responses', '~object:response', "响应对象 object==='response' 且顶层 output 是数组",
        { object: 'response', output: [] }],
    ['openai-responses', '~type:response', "响应对象 type==='response' 且顶层 output 是数组",
        { type: 'response', output: [] }],
    // ---- Anthropic ----
    ['anthropic', 'system', '顶层 system', { system: 's' }],
    ['anthropic', 'thinking', '顶层 thinking', { thinking: { type: 'enabled' } }],
    ['anthropic', 'stop_sequences', '顶层 stop_sequences', { stop_sequences: ['x'] }],
    ['anthropic', '~tools[].input_schema', 'tools[].input_schema',
        { tools: [{ name: 't', input_schema: { type: 'object' } }] }],
    ['anthropic', '~block:thinking', '内容块 type=thinking',
        { messages: [{ role: 'user', content: [{ type: 'thinking' }] }] }],
    ['anthropic', '~block:tool_use', '内容块 type=tool_use',
        { messages: [{ role: 'user', content: [{ type: 'tool_use' }] }] }],
    ['anthropic', '~block:tool_result', '内容块 type=tool_result',
        { messages: [{ role: 'user', content: [{ type: 'tool_result' }] }] }],
    ['anthropic', '~block:image', '内容块 type=image',
        { messages: [{ role: 'user', content: [{ type: 'image' }] }] }],
    ['anthropic', '~type:message+content[]', "响应对象 type==='message' 且顶层 content 是数组",
        { type: 'message', content: [] }],
    ['anthropic', '~type:error', "响应对象 type==='error' 且带 error 对象",
        { type: 'error', error: { type: 'rate_limit_error' } }],
    ['anthropic', '~input_tokens-only', '顶层只有 input_tokens（count_tokens 响应）',
        { input_tokens: 10 }],
    // ---- Chat ----
    ['openai-chat', 'response_format', '顶层 response_format', { response_format: { type: 'json_object' } }],
    ['openai-chat', 'stream_options', '顶层 stream_options', { stream_options: { include_usage: true } }],
    ['openai-chat', 'parallel_tool_calls', '顶层 parallel_tool_calls', { parallel_tool_calls: true }],
    ['openai-chat', 'max_completion_tokens', '顶层 max_completion_tokens', { max_completion_tokens: 100 }],
    ['openai-chat', 'n', '顶层 n', { n: 2 }],
    ['openai-chat', 'seed', '顶层 seed', { seed: 42 }],
    ['openai-chat', '~tools[].function', "tools[].function 是对象（无 type==='function'）",
        { tools: [{ function: { name: 't' } }] }],
    ['openai-chat', '~tools[].type==function', "tools[].type==='function'（字段平铺）",
        { tools: [{ type: 'function', name: 't', parameters: {} }] }],
    ['openai-chat', '~messages[].role==system', "messages[].role==='system'",
        { messages: [{ role: 'system', content: 's' }] }],
    ['openai-chat', '~object:chat.completion', "响应对象 object==='chat.completion'",
        { object: 'chat.completion', choices: [] }],
    ['openai-chat', '~choices[].message', '响应对象 choices[].message',
        { choices: [{ message: { role: 'assistant', content: 'hi' } }] }],
];

// 一族把自己**全部**判据摆齐的 body：用来发现"新判据误判到别族的完整形态上"。
const ALL_CRITERIA_BODIES = {
    'openai-responses': {
        input: [{ role: 'user', content: 'hi' }],
        instructions: 'sys',
        object: 'response',
        output: [],
    },
    anthropic: {
        system: 's',
        thinking: { type: 'enabled' },
        stop_sequences: ['x'],
        messages: [{ role: 'user', content: [{ type: 'thinking' }] }],
        tools: [{ name: 't', input_schema: { type: 'object' } }],
        type: 'message',
        content: [],
    },
    'openai-chat': {
        response_format: { type: 'json_object' },
        stream_options: { include_usage: true },
        parallel_tool_calls: true,
        max_completion_tokens: 8,
        n: 1,
        seed: 7,
        messages: [{ role: 'system', content: 's' }],
        tools: [{ type: 'function', function: { name: 't' } }],
        object: 'chat.completion',
        choices: [{ message: { role: 'assistant', content: 'hi' } }],
    },
};

// 三族共有的形态：这些 body 两族都合法 → 判据不许碰它们（碰了就从"判不出"变成"猜错"）。
const SHARED_SHAPE_PROBES = [
    ['只有 messages（Anthropic/Chat 共有）', { model: 'm', messages: [] }],
    ['max_tokens + 字符串 content（两族都合法）',
        { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }],
    ['max_tokens + text 内容块（两族都合法）',
        { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }],
    ['metadata（三族都有）', { model: 'm', metadata: { user_id: 'u' } }],
    ["顶层 content 是数组（缺 type==='message'）", { content: [] }],
    ['顶层 content 数组里是 text 块', { content: [{ type: 'text', text: 'hi' }] }],
    ["顶层 output 是数组（缺 object/type==='response'）", { output: [] }],
    ['choices[] 不带 message', { choices: [{ text: 'hi' }] }],
    ["type==='message' 但 content 不是数组", { type: 'message', content: 'hi' }],
    ["顶层 type==='message' 但没有 content", { type: 'message' }],
];

test('判据矩阵:每条判据单独隔离时只命中自己那一族', () => {
    // 挡住：给某一族新增一条会命中别的族形态的判据（判据的族归属不再唯一）
    for (const [family, , label, body] of CRITERION_PROBES) {
        const text = JSON.stringify(body);
        const ev = detectEvidence(text);
        const hit = FAMILY_IDS.filter(k => ev[k]);
        assert.deepStrictEqual(hit, [family],
            `判据「${label}」只该命中 ${family}，实际命中 ${JSON.stringify(hit)}（body ${text}）`);
        assert.strictEqual(detectFamily(text), family,
            `判据「${label}」应识别为 ${family}（body ${text}）`);
    }
});

test('判据清单完备性:familyDiscriminators() 声明的每条静态判据都要有隔离条目', () => {
    // 挡住：往某一族新增静态判据（顶层键 / 内容块类型）却没同步更新判据表
    // —— 新判据会顺手改掉"哪些形态算这一族"的口径，必须显式过一遍这张表
    const d = familyDiscriminators();
    for (const family of FAMILY_IDS) {
        for (const k of d[family].topKeys) {
            const probes = CRITERION_PROBES.filter(p => p[0] === family && p[1] === k);
            assert.ok(probes.length > 0,
                `判据表缺条目：${family} 的顶层判据键「${k}」在判据表里没有隔离用例（判据表必须同步更新）`);
        }
        for (const t of d[family].blockTypes) {
            const probes = CRITERION_PROBES.filter(p => p[0] === family && p[1] === '~block:' + t);
            assert.ok(probes.length > 0,
                `判据表缺条目：${family} 的内容块判据「${t}」在判据表里没有隔离用例（判据表必须同步更新）`);
        }
    }
});

test('全判据 body:一族把全部判据摆齐仍只命中自己那一族', () => {
    // 挡住：新增的判据在别族的"完整形态"上误命中（单条判据的隔离用例未必覆盖到那种组合）
    for (const family of FAMILY_IDS) {
        const text = JSON.stringify(ALL_CRITERIA_BODIES[family]);
        const ev = detectEvidence(text);
        const hit = FAMILY_IDS.filter(k => ev[k]);
        assert.deepStrictEqual(hit, [family],
            `${family} 的全判据 body 只该命中自己，实际命中 ${JSON.stringify(hit)}（body ${text}）`);
        assert.strictEqual(detectFamily(text), family, `${family} 的全判据 body 应识别为 ${family}`);
    }
});

test('负向探针:三族共有的形态判不出（不猜族）', () => {
    // 挡住：把共有字段（text 块 / 字符串 content / max_tokens / metadata / 裸 content 数组 …）
    // 收进某一族的判据 —— 那些形态两族都合法，判据一碰就从"判不出"变成"猜错"
    for (const [label, body] of SHARED_SHAPE_PROBES) {
        const text = JSON.stringify(body);
        const ev = detectEvidence(text);
        const hit = FAMILY_IDS.filter(k => ev[k]);
        assert.deepStrictEqual(hit, [],
            `共有形态「${label}」不该命中任何族判据，实际命中 ${JSON.stringify(hit)}（body ${text}）`);
        assert.strictEqual(detectFamily(text), null,
            `共有形态「${label}」应判不出（null），实际 ${detectFamily(text)}（body ${text}）`);
    }
});

test('族间撞车消解矩阵:两族判据同时命中时按既定规则定族', () => {
    // 挡住：把"Responses 优先"的消解顺序改掉，或给 Anthropic×Chat 的歧义配上自动选择
    // —— Responses 的判据（input/instructions/response 对象）是本族独占字段，命中即定族；
    //    Anthropic 与 Chat 没有独占字段可依 → 判不出（null，交给用户手选）
    const cases = [
        ['openai-responses', 'anthropic', 'openai-responses'],
        ['openai-responses', 'openai-chat', 'openai-responses'],
        ['anthropic', 'openai-chat', null],
    ];
    for (const [a, b, expect] of cases) {
        const body = Object.assign({}, ALL_CRITERIA_BODIES[a], ALL_CRITERIA_BODIES[b]);
        const text = JSON.stringify(body);
        const ev = detectEvidence(text);
        assert.ok(ev[a] && ev[b], `前提：${a} 与 ${b} 的判据都应命中（body ${text}）`);
        assert.strictEqual(detectFamily(text), expect,
            `${a} 与 ${b} 同时命中时应定为 ${expect}（body ${text}）`);
    }
});

// ---- A15：若干形态的独立隔离用例 ----
//
// 这些形态在判据表里只占一行，但形态本身容易写错（嵌套层级 / 出现在哪个成员上），
// 一旦判据的层级写错，会静默地把别族的形态拉过来 —— 各写一条独立用例钉住。

test('隔离:tools[].function 的嵌套写法只命中 Chat', () => {
    // function 是对象、且没有 type==='function' 时，靠"tools[] 元素带 function 键"这条判据命中 Chat；
    // function 里再嵌的 parameters 在更深一层，不该被当成 Anthropic 的 tools[].input_schema
    const nested = {
        model: 'm', messages: [],
        tools: [{ function: { name: 'f', description: 'd', parameters: { type: 'object' } } }],
    };
    const text = JSON.stringify(nested);
    const ev = detectEvidence(text);
    assert.ok(ev['openai-chat'], '嵌套写法应命中 Chat（tools[] 元素带 function 键）');
    assert.ok(!ev.anthropic, 'tools[].function.parameters 不是 Anthropic 的 tools[].input_schema');
    assert.ok(!ev['openai-responses'], '嵌套写法不是 Responses 判据');
    assert.strictEqual(detectFamily(text), 'openai-chat');

    // Anthropic 的 tools 形态：input_schema 直接挂在 tools[] 元素上 → 只命中 Anthropic
    const anth = { model: 'm', messages: [], tools: [{ name: 'f', input_schema: { type: 'object' } }] };
    const aText = JSON.stringify(anth);
    const aEv = detectEvidence(aText);
    assert.ok(aEv.anthropic, 'tools[].input_schema 应命中 Anthropic');
    assert.ok(!aEv['openai-chat'] && !aEv['openai-responses'], 'tools[].input_schema 不该命中别族');
    assert.strictEqual(detectFamily(aText), 'anthropic');

    // 平铺写法（type==='function'，字段直接挂在 tools[] 元素上）→ 只命中 Chat
    const flat = { model: 'm', messages: [], tools: [{ type: 'function', name: 'f', parameters: {} }] };
    const fText = JSON.stringify(flat);
    const fEv = detectEvidence(fText);
    assert.ok(fEv['openai-chat'], "tools[].type==='function' 应命中 Chat");
    assert.ok(!fEv.anthropic && !fEv['openai-responses'], '平铺写法不该命中别族');
    assert.strictEqual(detectFamily(fText), 'openai-chat');
});

test('隔离:Responses 请求里带 function 工具不判成 Chat（独占字段 input 优先）', () => {
    // tools[].type==='function' 是 Chat 与 Responses 共有的形态（Responses 的工具也是平铺的
    // {type:'function',name,parameters}）→ 单独命中 Chat 判据时不能定族；
    // 有 input 这种独占字段时按 Responses 定族（usage 别名不能搞错）
    const body = {
        model: 'gpt-5',
        input: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', name: 'f', parameters: { type: 'object' } }],
    };
    const text = JSON.stringify(body);
    const ev = detectEvidence(text);
    assert.ok(ev['openai-responses'], '前提：input 是 Responses 独占判据');
    assert.ok(ev['openai-chat'], "前提：tools[].type==='function' 同时命中 Chat 判据（共有形态）");
    assert.strictEqual(detectFamily(text), 'openai-responses', '独占字段命中即定族（Responses 优先）');
});

test('隔离:响应侧 choices[].message 只命中 Chat', () => {
    const body = {
        id: 'c1', model: 'gpt',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    };
    const text = JSON.stringify(body);
    const ev = detectEvidence(text);
    assert.ok(ev['openai-chat'], 'choices[].message 应命中 Chat');
    assert.ok(!ev.anthropic && !ev['openai-responses'], 'choices[].message 不该命中别族');
    assert.strictEqual(detectFamily(text), 'openai-chat');

    // choices[] 不带 message → 判不出（Chat 响应判据是 object==='chat.completion' 或 choices[].message）
    const noMsg = { id: 'c1', choices: [{ index: 0, text: 'hi', finish_reason: 'stop' }] };
    assert.strictEqual(detectFamily(JSON.stringify(noMsg)), null, 'choices[] 不带 message 应判不出');

    // choices[].message 里装 Anthropic 风格的内容块 → 仍只是 Chat
    // （Anthropic 的块类型判据只看 messages[].content[]，choices[] 里的是 message 成员）
    const nested = {
        choices: [{ message: { role: 'assistant', content: [{ type: 'tool_use', name: 't', input: {} }] } }],
    };
    const nText = JSON.stringify(nested);
    const nEv = detectEvidence(nText);
    assert.ok(nEv['openai-chat'], 'choices[].message 仍应命中 Chat');
    assert.ok(!nEv.anthropic, 'choices[].message 里的 Anthropic 风格块不该命中 Anthropic');
    assert.strictEqual(detectFamily(nText), 'openai-chat');
});

test("隔离:Anthropic 响应侧的 contentIsArray 只命中 Anthropic", () => {
    // 判据是"顶层 type==='message' 且顶层 content 是数组"两条一起成立，缺一不可
    const ok = { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }] };
    const text = JSON.stringify(ok);
    const ev = detectEvidence(text);
    assert.ok(ev.anthropic, "type==='message' 且 content 是数组应命中 Anthropic");
    assert.ok(!ev['openai-chat'] && !ev['openai-responses'], '不该命中别族');
    assert.strictEqual(detectFamily(text), 'anthropic');

    // content 不是数组 → 判不出
    assert.strictEqual(detectFamily(JSON.stringify({ id: 'm', type: 'message', content: 'hi' })), null,
        "type==='message' 但 content 不是数组 → 判不出");
    // content 是数组但没有 type==='message' → 判不出（顶层 content 数组不是 Anthropic 独占）
    assert.strictEqual(detectFamily(JSON.stringify({ id: 'm', content: [{ type: 'text', text: 'hi' }] })), null,
        '顶层 content 数组本身不作判据');
    // type==='message' 但没有 content → 判不出
    assert.strictEqual(detectFamily(JSON.stringify({ id: 'm', type: 'message' })), null,
        "type==='message' 但没有 content 数组 → 判不出");
});

test('隔离:input 的 bool / null 形态判不出（判据只认数组或字符串）', () => {
    // input 是 bool / null / 数字 / 对象时都不是 Responses 判据（源码只认数组或字符串）
    for (const v of [true, false, null, 123, { a: 1 }]) {
        const text = JSON.stringify({ model: 'm', input: v });
        const ev = detectEvidence(text);
        assert.deepStrictEqual(FAMILY_IDS.filter(k => ev[k]), [],
            `input=${JSON.stringify(v)} 不该命中任何族判据（body ${text}）`);
        assert.strictEqual(detectFamily(text), null, `input=${JSON.stringify(v)} 应判不出（body ${text}）`);
    }
    // 对照：数组 / 字符串形态命中 Responses
    for (const v of [[], 'hi']) {
        const text = JSON.stringify({ model: 'm', input: v });
        const ev = detectEvidence(text);
        assert.ok(ev['openai-responses'], `input=${JSON.stringify(v)} 应命中 Responses`);
        assert.ok(!ev.anthropic && !ev['openai-chat'], '不该命中别族');
        assert.strictEqual(detectFamily(text), 'openai-responses');
    }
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
    assert.deepStrictEqual(FAMILIES['openai-chat'].response.usage,
        ['prompt_tokens', 'completion_tokens', 'total_tokens']);
    assert.strictEqual(FAMILIES['openai-chat'].usage.total, 'total_tokens');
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

test('两族强判据同时命中 → 歧义返回 null；role=system 是弱 Chat 信号', () => {
    // 顶层 system(Anthropic 强判据) 与 response_format(Chat 强判据) 同时命中 → 不猜
    const both = '{"model":"m","system":"s","messages":[{"role":"system","content":"x"}],"response_format":{"type":"json_object"}}';
    assert.strictEqual(detectFamily(both), null, '两族强判据撞车时不得猜');
    // 真实抓包实测：Anthropic 请求的 messages 里也会带 role='system' →
    // 它不能推翻 Anthropic 强证据（顶层 system）
    const anthWithSystemRole = '{"model":"m","system":"s","messages":[{"role":"system","content":"x"}]}';
    assert.strictEqual(detectFamily(anthWithSystemRole), 'anthropic');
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

test('上游请求体:openai-responses 后端协议是权威信号;未知协议走结构判据', () => {
    const ambiguous = '{"model":"m","max_tokens":100,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}]}';
    assert.strictEqual(detectFamilyForSide(ambiguous, { backendProtocol: 'openai-responses', side: 'upstreamRequest' }), 'openai-responses');
    assert.strictEqual(detectFamilyForSide(ambiguous, { backendProtocol: 'openai', side: 'upstreamRequest' }), 'openai-chat');
    // 未知协议不作权威信号 → 回退结构判据
    assert.strictEqual(detectFamilyForSide(ambiguous, { backendProtocol: 'weird', side: 'upstreamRequest' }), null);
    const responsesShaped = '{"model":"m","input":[{"role":"user","content":"hi"}]}';
    assert.strictEqual(detectFamilyForSide(responsesShaped, { backendProtocol: 'weird', side: 'upstreamRequest' }), 'openai-responses');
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
    assert.strictEqual(param.unparsed, true, '必须标记为"未解析"——渲染端据此显示「未解析」而非 null');
    assert.ok(ir.notices.some(n => /未提供原文/.test(n)), '应告警');
});

// 参数的告警不能被嵌套对象的告警吞掉：两条原本共用一个「只报一次」标志，
// body 里先闭合的嵌套对象（tools[].function.parameters）会把参数那条吃掉，
// 于是 response_format 静默落 null——摘要卡渲染成「response_format：null」，
// 与 API 真的传了 null 无法区分（看起来正常，实际数据没解析出来）。
test('对象型参数的告警不被嵌套对象的告警吞掉', () => {
    const parser = createRequestParser('openai-chat');
    const body = JSON.stringify({
        model: 'm',
        tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
        response_format: { type: 'json_object' },
    });
    const it = require('../../src/viewer/json-scan').scan(body);
    let step = it.next();
    while (!step.done) { parser.handle(step.value); step = it.next(); }
    const ir = parser.finish(false);
    assert.ok(
        ir.notices.some(n => /未提供原文/.test(n) && /参数/.test(n)),
        '参数自身的告警必须出现（不得被嵌套对象的告警吞掉）'
    );
    assert.ok(
        ir.notices.some(n => /未提供原文/.test(n) && /嵌套对象/.test(n)),
        '嵌套对象的告警也必须保留'
    );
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

// ---- 响应侧族解析器（V4 Anthropic / V5 OpenAI Chat / V6 OpenAI Responses）----
//
// 响应侧吃的是**该族的规范对象**：非流式响应体本身，或 SSE 组装结果（两者同形），
// 所以流式与非流式共用同一套解析器与渲染器。

test('Anthropic 响应:content 块与 usage', () => {
    const ir = parseResponseFamily('anthropic', JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude',
        content: [
            { type: 'thinking', thinking: '想' },
            { type: 'text', text: '答' },
            { type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } },
        ],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
    }));
    assert.strictEqual(ir.blocks.length, 1);
    assert.strictEqual(ir.blocks[0].role, 'assistant');
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['thinking', 'text', 'tool_use']);
    const summary = Object.fromEntries(ir.summary.map(s => [s.kind, s.value]));
    assert.strictEqual(summary.model, 'claude');
    assert.strictEqual(summary.stop, 'end_turn');
});

test('OpenAI chat 响应:choices[0].message 与 usage 别名', () => {
    const ir = parseResponseFamily('openai-chat', JSON.stringify({
        id: 'c1', model: 'gpt', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi', tool_calls: [
            { id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }));
    assert.strictEqual(ir.blocks[0].segments[0].kind, 'text');
    assert.strictEqual(ir.blocks[0].segments[1].kind, 'tool_use');
    const summary = Object.fromEntries(ir.summary.map(s => [s.kind, s.value]));
    assert.strictEqual(summary.usage, '3 → 2');
});

test('OpenAI responses 响应:output 项与 reasoning', () => {
    const ir = parseResponseFamily('openai-responses', JSON.stringify({
        id: 'r1', model: 'gpt-5', object: 'response', status: 'completed',
        output: [
            { type: 'reasoning', summary: [{ type: 'summary_text', text: '想' }] },
            { type: 'message', content: [{ type: 'output_text', text: '答' }] },
        ],
        usage: { input_tokens: 1, output_tokens: 2 },
    }));
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['reasoning', 'text']);
});

test('响应 IR 形状与请求侧一致(标题 / 摘要卡 / 块形状)', () => {
    const ir = parseResponseFamily('anthropic', JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude', content: [],
    }));
    assert.strictEqual(ir.family, 'anthropic');
    assert.strictEqual(ir.title, 'Anthropic Messages');
    assert.deepStrictEqual(Object.keys(ir.blocks[0]).sort(), ['meta', 'role', 'segments']);
    assert.strictEqual(ir.blocks[0].role, 'assistant');
    assert.strictEqual(ir.truncated, false);
    assert.deepStrictEqual(ir.tools, [], '响应侧没有工具清单');
});

test('Anthropic 响应:usage 整个字段缺失(缺 message_start 的 SSE 组装结果)不崩', () => {
    const ir = parseResponseFamily('anthropic', JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude',
        content: [{ type: 'text', text: '答' }],
        stop_reason: 'end_turn',
    }));
    assert.strictEqual(ir.blocks.length, 1);
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['text']);
    assert.ok(!ir.summary.some(s => s.kind === 'usage'), '没有 usage 就不该有 usage 摘要卡');
});

test('OpenAI chat 响应:content 为 null(纯工具调用)', () => {
    const ir = parseResponseFamily('openai-chat', JSON.stringify({
        id: 'c1', model: 'gpt', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [
            { id: 'c', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] },
        finish_reason: 'tool_calls' }],
    }));
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['tool_use']);
    assert.strictEqual(ir.blocks[0].segments[0].name, 'f');
    assert.strictEqual(ir.blocks[0].segments[0].toolUseId, 'c');
    assert.deepStrictEqual(ir.blocks[0].segments[0].input, { a: 1 });
    const summary = Object.fromEntries(ir.summary.map(s => [s.kind, s.value]));
    assert.strictEqual(summary.stop, 'tool_calls');
});

test('OpenAI chat 响应:reasoning_content 成段 / usage 缺失不崩', () => {
    const ir = parseResponseFamily('openai-chat', JSON.stringify({
        id: 'c1', model: 'gpt', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: '答', reasoning_content: '想' },
            finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }));
    // 段序跟 JSON 成员序一致（content 在 reasoning_content 之前）
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['text', 'reasoning']);
    const summary = Object.fromEntries(ir.summary.map(s => [s.kind, s.value]));
    assert.strictEqual(summary.stop, 'stop');
    assert.strictEqual(summary.usage, '3 → 2');
});

test('OpenAI responses 响应:function_call 项 → tool_use 段', () => {
    const ir = parseResponseFamily('openai-responses', JSON.stringify({
        id: 'r1', model: 'gpt-5', object: 'response', status: 'completed',
        output: [{ type: 'function_call', name: 'f', arguments: '{"a":1}', call_id: 'call_1' }],
    }));
    const seg = ir.blocks[0].segments[0];
    assert.strictEqual(seg.kind, 'tool_use');
    assert.strictEqual(seg.name, 'f');
    assert.strictEqual(seg.toolUseId, 'call_1');
    assert.deepStrictEqual(seg.input, { a: 1 });
});

test('响应解析:number 事件不当 JSON 字符串解析', () => {
    // 扫描器的 number 事件带的是原始文本（'123' 也是 string）→ 判"是不是字符串"
    // 必须看事件类型，否则 '123' 会被 JSON.parse 成数字，与其余数字字段口径不一致
    const ir = parseResponseFamily('anthropic', JSON.stringify({
        content: [{ type: 'tool_use', id: 't1', name: 'f', input: 123 }],
    }));
    assert.strictEqual(ir.blocks[0].segments[0].input, '123');
});

test('响应解析降级:空体 / 非 JSON / 未知族都不抛', () => {
    const empty = parseResponseFamily('anthropic', '');
    assert.deepStrictEqual(empty.blocks, []);
    assert.ok(empty.notices.length >= 1, '空体应给告警');

    const bad = parseResponseFamily('anthropic', 'not json at all');
    assert.deepStrictEqual(bad.blocks, []);

    const unknown = parseResponseFamily('no-such-family', '{"a":1}');
    assert.deepStrictEqual(unknown.blocks, []);
    assert.ok(unknown.notices.length >= 1, '未知族应给告警');
});

test('截断响应体仍产出部分 IR 并标 truncated', () => {
    const ir = parseResponseFamily('anthropic',
        '{"id":"m","model":"c","content":[{"type":"text","text":"答"}');
    assert.strictEqual(ir.truncated, true);
    assert.strictEqual(ir.blocks[0].segments[0].kind, 'text');
    assert.strictEqual(ir.blocks[0].segments[0].text, '答');
});

test('响应解析器可单独使用(事件处理器)', () => {
    const parser = createResponseParser('anthropic');
    assert.strictEqual(typeof parser.handle, 'function');
    assert.strictEqual(typeof parser.finish, 'function');
    const ir = parser.finish(false);
    assert.strictEqual(ir.family, 'anthropic');
    assert.deepStrictEqual(ir.blocks, []);
});

// ---- 审查补的覆盖：新引入的共享引擎机制 + 对象形态入参 + 各族 usage 值 ----

test('Chat 响应:多 choice 各成一块,结束原因归属各自的块', () => {
    // frame.elemIndex 是共享引擎新引入的机制（数组元素下标）→ 动一下下标递增
    // 位置，"结束原因"徽标会静默消失 —— 这里钉住
    const ir = parseResponseFamily('openai-chat', JSON.stringify({
        id: 'c1', model: 'gpt', object: 'chat.completion',
        choices: [
            { index: 0, message: { role: 'assistant', content: 'A' }, finish_reason: 'stop' },
            { index: 1, message: { role: 'assistant', content: 'B' }, finish_reason: 'length' },
        ],
    }));
    assert.strictEqual(ir.blocks.length, 2, '每个 choice 一块');
    assert.deepStrictEqual(ir.blocks.map(b => b.segments[0].text), ['A', 'B']);
    assert.deepStrictEqual(ir.blocks.map(b => b.meta.finishReason), ['stop', 'length']);
    // 摘要卡只有一个"结束原因"位 → 取第 0 个 choice 的
    const summary = Object.fromEntries(ir.summary.map(s => [s.kind, s.value]));
    assert.strictEqual(summary.stop, 'stop');
});

test('Chat 响应:finish_reason 为 null 不出"结束原因"徽标', () => {
    // SSE 末块常见 finish_reason: null → 显示"结束原因: null"是噪音
    const ir = parseResponseFamily('openai-chat', JSON.stringify({
        id: 'c1', model: 'gpt', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'A' }, finish_reason: null }],
    }));
    assert.ok(!ir.summary.some(s => s.kind === 'stop'), 'null 结束原因不该出徽标');
    assert.strictEqual(ir.blocks[0].meta.finishReason, undefined);
});

test('Chat 响应:合计 token 单独一条徽标(usageTotal)', () => {
    // total_tokens 常常 ≠ prompt_tokens + completion_tokens（缓存命中 /
    // reasoning token 计入 total）→ 合计不能混进"输入→输出"里
    const ir = parseResponseFamily('openai-chat', JSON.stringify({
        id: 'c1', model: 'gpt', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 9 },
    }));
    const summary = Object.fromEntries(ir.summary.map(s => [s.kind, s.value]));
    assert.strictEqual(summary.usage, '3 → 2');
    assert.strictEqual(summary.usageTotal, '9');
});

test('Chat 响应:没有 total_tokens 时不产合计徽标', () => {
    const ir = parseResponseFamily('openai-chat', JSON.stringify({
        id: 'c1', model: 'gpt', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
    }));
    assert.ok(!ir.summary.some(s => s.kind === 'usageTotal'));
});

test('Chat 响应:只有 total_tokens 时也出合计徽标', () => {
    // 有的厂商只回合计（不回 prompt/completion）——合计徽标必须独立成立，
    // 否则"这次一共花了多少"这条信息整条丢掉
    const ir = parseResponseFamily('openai-chat', JSON.stringify({
        id: 'c1', model: 'gpt', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { total_tokens: 42 },
    }));
    const summary = Object.fromEntries(ir.summary.map(s => [s.kind, s.value]));
    assert.strictEqual(summary.usageTotal, '42', '只有合计 token 时也要出合计徽标');
    assert.ok(!ir.summary.some(s => s.kind === 'usage'),
        '没有输入/输出 token 时不该出「输入 → 输出」徽标');
});

test('Anthropic / Responses 响应:usage 值按各族别名结算', () => {
    // usage 别名是各族口径的核心：改错 FAMILIES[].usage.input 必须失败
    const anth = parseResponseFamily('anthropic', JSON.stringify({
        id: 'msg_1', model: 'claude', content: [{ type: 'text', text: '答' }],
        usage: { input_tokens: 10, output_tokens: 5 },
    }));
    const aSummary = Object.fromEntries(anth.summary.map(s => [s.kind, s.value]));
    assert.strictEqual(aSummary.usage, '10 → 5');

    const resp = parseResponseFamily('openai-responses', JSON.stringify({
        id: 'r1', model: 'gpt-5', status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: '答' }] }],
        usage: { input_tokens: 1, output_tokens: 2 },
    }));
    const rSummary = Object.fromEntries(resp.summary.map(s => [s.kind, s.value]));
    assert.strictEqual(rSummary.usage, '1 → 2');
});

test('响应解析:对象形态入参直通(SSE 组装结果 → 同一套 IR)', () => {
    // SSE 组装结果与非流式响应体同形 → 同一个解析器吃两种入参
    const assembled = {
        id: 'msg_9', model: 'claude-x',
        content: [{ type: 'text', text: '你好' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 4, output_tokens: 2 },
    };
    const fromObj = parseResponseFamily('anthropic', assembled);
    const fromText = parseResponseFamily('anthropic', JSON.stringify(assembled));
    assert.deepStrictEqual(fromObj.blocks, fromText.blocks, '对象入参与文本入参结果一致');
    assert.deepStrictEqual(fromObj.summary, fromText.summary);
    assert.strictEqual(fromObj.blocks[0].segments[0].text, '你好');
});

test('响应解析:顶层键类型不对给告警(别让内容静默消失)', () => {
    const ir = parseResponseFamily('anthropic', JSON.stringify({ id: 'm', content: 123 }));
    assert.ok(ir.notices.some(n => /content/.test(n) && /数组/.test(n)), '应告警 content 应为数组');

    const chatIr = parseResponseFamily('openai-chat', JSON.stringify({ id: 'c', choices: 'x' }));
    assert.ok(chatIr.notices.some(n => /choices/.test(n) && /数组/.test(n)), '应告警 choices 应为数组');
});

test('响应解析:usage 为 null 不告警(缺值语义)', () => {
    // Chat 的 SSE 组装结果恒带 usage 字段（可能为 null）→ null 不是类型错
    const ir = parseResponseFamily('openai-chat', JSON.stringify({
        id: 'c', model: 'gpt', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: null,
    }));
    assert.ok(!ir.notices.some(n => /usage/.test(n)), 'usage: null 不该告警');
    assert.ok(!ir.summary.some(s => s.kind === 'usage'), '没有 usage 就不该有 usage 摘要卡');
});


// 块数/段数护栏（spec §7.5「结构化 tab 另设块数护栏」）：超出只渲染前 N 条并提示，
// 且提示要能被渲染端挂上"看全量"入口——故走独立的 overflowNotices（不进 notices：
// 混在通用告警里渲染端就得靠字符串匹配去认，脆）。
test('块数护栏:只渲染前 500 块并标出溢出(提示走 overflowNotices)', () => {
    const msgs = Array.from({ length: 600 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user', content: 'hi' + i,
    }));
    const ir = parseRequestFamily('anthropic', JSON.stringify({ model: 'm', messages: msgs }));
    assert.strictEqual(ir.blocks.length, 500, '只渲染前 500 块');
    assert.strictEqual(ir.blockOverflow, true, '须标出块数溢出（渲染端据此挂入口）');
    assert.ok(ir.overflowNotices.some(n => /消息块超过/.test(n)), '溢出提示须在 overflowNotices');
    assert.ok(!ir.notices.some(n => /消息块超过/.test(n)), '溢出提示不该混进通用告警');
});

test('块数未超限时不得标溢出(不得给无谓的"看全量"入口)', () => {
    const msgs = Array.from({ length: 10 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user', content: 'hi' + i,
    }));
    const ir = parseRequestFamily('anthropic', JSON.stringify({ model: 'm', messages: msgs }));
    assert.strictEqual(ir.blocks.length, 10);
    assert.strictEqual(ir.blockOverflow, false);
    assert.strictEqual(ir.segmentOverflow, false);
    assert.deepStrictEqual(ir.overflowNotices, [], '无溢出就没有溢出提示');
});

// ---- 真实抓包补齐：Anthropic 字段/类型适配（以 /share/iflow/capture 抓包为基准）----

test('抓包形态:Anthropic 请求的 messages 可含 role=system（弱 Chat 信号不推翻强 Anthropic 证据）', () => {
    const text = JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: 128000,
        stream: true,
        system: [{ type: 'text', text: '你是助手', cache_control: { type: 'ephemeral' } }],
        thinking: { type: 'adaptive' },
        output_config: { effort: 'max' },
        metadata: { user_id: 'user_abc' },
        tools: [{ name: 'Read', description: '读文件', input_schema: { type: 'object' } }],
        messages: [
            { role: 'user', content: [{ type: 'text', text: 'hi' }] },
            { role: 'system', content: '## Bash command sandbox\n...' },
            { role: 'assistant', content: [{ type: 'thinking', thinking: '想', signature: 'sig' }] },
        ],
    });
    assert.strictEqual(detectFamily(text), 'anthropic', '真实抓包形态应识别为 Anthropic');
    // 只有 role=system 的 body 仍是 Chat（弱信号在没有 Anthropic 证据时仍可定族）
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"system","content":"s"}]}'), 'openai-chat');
});

test('抓包形态:Anthropic 错误响应与 count_tokens 响应的族识别', () => {
    const err = JSON.stringify({
        type: 'error',
        error: { type: 'rate_limit_error', message: '当前已达到 Token Plan 用量上限。', code: 1302 },
        request_id: 'req_1',
    });
    assert.strictEqual(detectFamily(err), 'anthropic', 'type=error + error 对象应识别为 Anthropic');
    const countTokens = JSON.stringify({ input_tokens: 7695 });
    assert.strictEqual(detectFamily(countTokens), 'anthropic', '仅 input_tokens 的 count_tokens 响应应识别为 Anthropic');
});

test('抓包形态:Anthropic 请求顶层 output_config / thinking / metadata 进摘要卡', () => {
    const ir = parseRequestFamily('anthropic', JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: 128000,
        stream: true,
        output_config: { effort: 'max' },
        thinking: { type: 'adaptive' },
        metadata: { user_id: 'u_123' },
        messages: [{ role: 'user', content: 'hi' }],
    }));
    const byLabel = Object.fromEntries(ir.summary.map(s => [s.label, s]));
    assert.strictEqual(byLabel['模型'].value, 'claude-opus-5-5');
    assert.strictEqual(byLabel.max_tokens.value, 128000);
    assert.strictEqual(byLabel.stream.value, true);
    assert.deepStrictEqual(byLabel.output_config, { label: 'output_config', value: '{"effort":"max"}', kind: 'param' });
    assert.deepStrictEqual(byLabel.thinking, { label: 'thinking', value: '{"type":"adaptive"}', kind: 'param' });
    assert.deepStrictEqual(byLabel.metadata, { label: 'metadata', value: '{"user_id":"u_123"}', kind: 'param' });
});

test('抓包形态:Anthropic 请求块级字段 cache_control / signature / is_error 进 IR', () => {
    const cache = { type: 'ephemeral' };
    const ir = parseRequestFamily('anthropic', JSON.stringify({
        model: 'm',
        system: [{ type: 'text', text: '规则', cache_control: cache }],
        messages: [
            { role: 'user', content: [{ type: 'text', text: '正文', cache_control: cache }] },
            { role: 'user', content: [
                { type: 'tool_result', tool_use_id: 'tu1', content: [
                    { type: 'text', text: '错误内容' },
                ], is_error: true, cache_control: cache },
                { type: 'tool_result', tool_use_id: 'tu2', content: 'ok', is_error: false },
            ] },
            { role: 'assistant', content: [
                { type: 'thinking', thinking: '思考', signature: 'sig_abc' },
                { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' }, cache_control: cache },
            ] },
        ],
    }));
    assert.deepStrictEqual(ir.blocks[0].segments[0].cacheControl, cache, 'system 块的 cache_control 应保留');
    assert.deepStrictEqual(ir.blocks[1].segments[0].cacheControl, cache, 'text 块的 cache_control 应保留');
    const toolRes = ir.blocks[2].segments[0];
    assert.strictEqual(toolRes.kind, 'tool_result');
    assert.strictEqual(toolRes.isError, true, 'is_error=true 应保留');
    assert.strictEqual(toolRes.content, '错误内容');
    assert.deepStrictEqual(toolRes.cacheControl, cache);
    assert.strictEqual(ir.blocks[2].segments[1].isError, false, 'is_error=false 应保留为 false');
    const asst = ir.blocks[3].segments;
    assert.strictEqual(asst[0].kind, 'thinking');
    assert.strictEqual(asst[0].signature, 'sig_abc', 'thinking.signature 应保留');
    assert.deepStrictEqual(asst[1].cacheControl, cache, 'tool_use 的 cache_control 应保留');
});

test('抓包形态:Anthropic 错误响应解析出错误摘要且不造空助手块', () => {
    const ir = parseResponseFamily('anthropic', JSON.stringify({
        type: 'error',
        error: { type: 'rate_limit_error', message: '当前已达到 Token Plan 用量上限。', code: 1302 },
        request_id: 'req_1',
    }));
    assert.deepStrictEqual(ir.blocks, [], '错误响应不应造空的 assistant 块');
    const byLabel = Object.fromEntries(ir.summary.map(s => [s.label, s]));
    assert.deepStrictEqual(byLabel['错误类型'], { label: '错误类型', value: 'rate_limit_error', kind: 'error' });
    assert.strictEqual(byLabel['错误信息'].value, '当前已达到 Token Plan 用量上限。');
    assert.strictEqual(byLabel['错误信息'].kind, 'error');
    assert.strictEqual(byLabel['错误码'].value, '1302');
    assert.strictEqual(byLabel['请求 ID'].value, 'req_1');
    assert.strictEqual(byLabel['请求 ID'].kind, 'id');

    // 无 code 的错误响应（抓包中 23/64 如此）不产错误码徽标
    const noCode = parseResponseFamily('anthropic', JSON.stringify({
        type: 'error', error: { type: 'rate_limit_error', message: '限流' }, request_id: 'req_2',
    }));
    assert.ok(!noCode.summary.some(s => s.label === '错误码'));
});

test('抓包形态:count_tokens 响应解析出输入 Token 摘要且不造空助手块', () => {
    const ir = parseResponseFamily('anthropic', JSON.stringify({ input_tokens: 7695 }));
    assert.deepStrictEqual(ir.blocks, []);
    assert.deepStrictEqual(ir.summary, [{ label: '输入 Token', value: 7695, kind: 'countTokens' }]);
});

test('抓包形态:Anthropic usage 明细字段(cache_read/server_tool_use/service_tier/output_tokens_details)', () => {
    const ir = parseResponseFamily('anthropic', JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude',
        content: [{ type: 'text', text: '答' }],
        stop_reason: 'end_turn',
        usage: {
            input_tokens: 776, output_tokens: 342,
            cache_read_input_tokens: 128,
            service_tier: 'standard',
            server_tool_use: { web_search_requests: 0 },
            output_tokens_details: { thinking_tokens: 99 },
        },
    }));
    const byLabel = Object.fromEntries(ir.summary.map(s => [s.label, s]));
    assert.strictEqual(byLabel.Token.value, '776 → 342');
    assert.deepStrictEqual(byLabel['缓存读取 Token'], { label: '缓存读取 Token', value: '128', kind: 'usageCacheRead' });
    assert.deepStrictEqual(byLabel['服务等级'], { label: '服务等级', value: 'standard', kind: 'serviceTier' });
    assert.deepStrictEqual(byLabel['Web 搜索请求'], { label: 'Web 搜索请求', value: '0', kind: 'serverToolUse' });
    assert.deepStrictEqual(byLabel['思考 Token'], { label: '思考 Token', value: '99', kind: 'usageThinking' });
});

test('抓包形态:Anthropic 响应 thinking 块保留 signature', () => {
    const ir = parseResponseFamily('anthropic', JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude',
        content: [{ type: 'thinking', thinking: '想', signature: 'sig_resp' }],
    }));
    assert.strictEqual(ir.blocks[0].segments[0].signature, 'sig_resp');
});


test('抓包形态:Anthropic 响应 content 为字符串时仍建助手块并出正文段', () => {
    const ir = parseResponseFamily('anthropic', JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude',
        content: '直接文本',
    }));
    assert.strictEqual(ir.blocks.length, 1);
    assert.strictEqual(ir.blocks[0].role, 'assistant');
    assert.deepStrictEqual(ir.blocks[0].segments, [{ kind: 'text', text: '直接文本' }]);
});

test('Anthropic usage:cache_creation_input_tokens 与 cache_creation 明细进摘要卡', () => {
    const ir = parseResponseFamily('anthropic', JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude',
        content: [{ type: 'text', text: '答' }],
        usage: {
            input_tokens: 1, output_tokens: 2,
            cache_creation_input_tokens: 30,
            cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
        },
    }));
    const byLabel = Object.fromEntries(ir.summary.map(s => [s.label, s]));
    assert.strictEqual(byLabel['缓存写入 Token'].value, '30');
    assert.strictEqual(byLabel['缓存写入 Token'].kind, 'usageCacheWrite');
    assert.strictEqual(byLabel['缓存写入明细'].value, '5m 10 / 1h 20');
    assert.strictEqual(byLabel['缓存写入明细'].kind, 'usageCacheWrite');
});

// ---- wsl 真实抓包补齐：Anthropic/Chat 两侧新字段 ----

test('wsl 形态:Anthropic 请求 context_management / defer_loading / 消息级 output_config / tool_reference', () => {
    const ir = parseRequestFamily('anthropic', JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: 128000,
        context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
        tools: [
            { name: 'ToolSearch', description: 'search tools', input_schema: { type: 'object' }, defer_loading: true },
            { name: 'Bash', description: 'run', input_schema: { type: 'object' } },
        ],
        messages: [
            {
                role: 'system',
                content: 'The following deferred tools are now available...',
                output_config: { effort: 'max' },
            },
            {
                role: 'user',
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'call_1',
                    content: [
                        { type: 'tool_reference', tool_name: 'mcp__alibaba_cloud_observability__sls_execute_sql' },
                        { type: 'tool_reference', tool_name: 'mcp__cc-tools__cc_sls_log_query' },
                    ],
                }],
            },
        ],
    }));
    const byLabel = Object.fromEntries(ir.summary.map(s => [s.label, s]));
    assert.deepStrictEqual(byLabel.context_management, {
        label: 'context_management',
        value: '{"edits":[{"type":"clear_thinking_20251015","keep":"all"}]}',
        kind: 'param',
    });
    assert.strictEqual(ir.tools[0].deferLoading, true);
    assert.ok(!('deferLoading' in ir.tools[1]), '未带 defer_loading 的工具不产生该键');
    assert.deepStrictEqual(ir.blocks[0].meta.outputConfig, { effort: 'max' });
    const toolRes = ir.blocks[1].segments[0];
    assert.match(toolRes.content, /\[tool_reference\] mcp__alibaba_cloud_observability__sls_execute_sql/);
    assert.match(toolRes.content, /\[tool_reference\] mcp__cc-tools__cc_sls_log_query/);
});

test('wsl 形态:OpenAI Chat 请求 stream_options 进摘要卡', () => {
    const ir = parseRequestFamily('openai-chat', JSON.stringify({
        model: 'deepseek-v4.1-flash',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'hi' }],
    }));
    const byLabel = Object.fromEntries(ir.summary.map(s => [s.label, s]));
    assert.deepStrictEqual(byLabel.stream_options, {
        label: 'stream_options',
        value: '{"include_usage":true}',
        kind: 'param',
    });
});

test('wsl 形态:OpenAI Chat 响应 usage 嵌套明细进摘要卡', () => {
    const ir = parseResponseFamily('openai-chat', JSON.stringify({
        id: 'c1', model: 'deepseek', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: '答' }, finish_reason: 'stop' }],
        usage: {
            prompt_tokens: 139194,
            completion_tokens: 1664,
            total_tokens: 140858,
            prompt_cache_hit_tokens: 138496,
            prompt_cache_miss_tokens: 698,
            prompt_tokens_details: { cached_tokens: 138496, image_tokens: 0, text_tokens: 139194 },
            completion_tokens_details: { reasoning_tokens: 1212, text_tokens: 452 },
        },
    }));
    const byLabel = Object.fromEntries(ir.summary.map(s => [s.label, s]));
    assert.strictEqual(byLabel.Token.value, '139194 → 1664');
    assert.strictEqual(byLabel['Token 合计'].value, '140858');
    assert.strictEqual(byLabel['缓存命中 Token'].value, '138496');
    assert.strictEqual(byLabel['缓存命中 Token'].kind, 'usageCacheRead');
    assert.strictEqual(byLabel['缓存未命中 Token'].value, '698');
    assert.strictEqual(byLabel['缓存未命中 Token'].kind, 'usageCacheMiss');
    assert.strictEqual(byLabel['推理 Token'].value, '1212');
    assert.strictEqual(byLabel['推理 Token'].kind, 'usageThinking');
    assert.strictEqual(byLabel['文本输出 Token'].value, '452');
    assert.strictEqual(byLabel['文本输出 Token'].kind, 'usageText');
    assert.strictEqual(byLabel['文本输入 Token'].value, '139194');
    assert.strictEqual(byLabel['图片输入 Token'].value, '0');
});

test('wsl 形态:OpenAI Chat 错误响应体可识别并解析出错误摘要', () => {
    const errText = JSON.stringify({
        error: {
            message: 'Invalid URL (POST /v1/messages/count_tokens)',
            type: 'invalid_request_error',
            param: '',
            code: '',
        },
    });
    assert.strictEqual(detectFamily(errText), 'openai-chat');
    const ir = parseResponseFamily('openai-chat', errText);
    assert.deepStrictEqual(ir.blocks, []);
    const byLabel = Object.fromEntries(ir.summary.map(s => [s.label, s]));
    assert.deepStrictEqual(byLabel['错误类型'], { label: '错误类型', value: 'invalid_request_error', kind: 'error' });
    assert.strictEqual(byLabel['错误信息'].value, 'Invalid URL (POST /v1/messages/count_tokens)');
    assert.ok(!('错误码' in byLabel), '空字符串 code 不出错误码徽标');
    assert.ok(!('参数' in byLabel), '空字符串 param 不出参数徽标');
});
