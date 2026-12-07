// families.js —— 族描述表与族识别（浏览器/node 双端共享模块）
//
// 本文件在 node 侧被 require、在浏览器侧经 /_admin/viewer/families.js 加载，
// 两侧共用同一份实现（避免"两份识别逻辑漂移"）。
//
// 职责：
//   ① FAMILIES —— 族描述表（各族的字段名口径 / usage 别名 / 结束标记 / 参数清单），
//      解析器按表取字段、渲染器按表显示标签与口径；
//   ② detectFamily —— 纯结构判据的族识别，**判不出就返回 null，绝不猜**；
//   ③ detectFamilyForSide —— 叠一层"权威信号"（端点协议 / 后端协议）。
//
// 依赖：增量 JSON 扫描器 src/viewer/json-scan.js
//      （node 侧 require 同一份实现，浏览器侧取全局 ViewerJsonScan）。
//
// 约束：不依赖任何 node 内建模块、不触碰 DOM。

(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory(require('./json-scan'));
    } else {
        root.ViewerFamilies = factory(root.ViewerJsonScan);
    }
})(typeof self !== 'undefined' ? self : this, function (jsonScan) {
    'use strict';

    // 扫描器缺失（浏览器侧未先加载 json-scan.js）时不抛：认不出族 → 返回 null，
    // 落通用 JSON 视图（而不是整页报错）。
    const scan = jsonScan && typeof jsonScan.scan === 'function' ? jsonScan.scan : null;

    // ---- 族描述表（声明式：加一族 = 加一份描述 + 一个解析器，渲染器不动）----
    //
    // fields：逻辑字段名 → 该族实际使用的 JSON 键名（渲染器/解析器共用一张映射表）；
    // usage ：token 计数的字段别名（Anthropic/Responses 用 input_tokens，Chat 用 prompt_tokens）；
    // stop  ：结束原因字段名；endEvent：流式结束标记；
    // request/response：请求侧与响应侧要取的字段 + 参数清单 / usage 清单。
    const FAMILIES = {
        'anthropic': {
            id: 'anthropic', label: 'Anthropic Messages',
            accent: '#d97757',
            fields: { model: 'model', system: 'system', messages: 'messages', tools: 'tools' },
            usage: { input: 'input_tokens', output: 'output_tokens' },
            stop: 'stop_reason', endEvent: 'message_stop',
            request: { system: 'system', messages: 'messages', tools: 'tools',
                params: ['temperature', 'max_tokens', 'top_p', 'stream'] },
            response: { id: 'id', model: 'model', content: 'content', stop: 'stop_reason',
                usage: ['input_tokens', 'output_tokens'] },
        },
        'openai-chat': {
            id: 'openai-chat', label: 'OpenAI Chat',
            accent: '#10a37f',
            // Chat 没有顶层 system：系统提示是 messages 里 role='system' 的那一条
            fields: { model: 'model', system: null, messages: 'messages', tools: 'tools' },
            usage: { input: 'prompt_tokens', output: 'completion_tokens' },
            stop: 'finish_reason', endEvent: '[DONE]',
            request: { messages: 'messages', tools: 'tools',
                params: ['temperature', 'max_tokens', 'stream', 'response_format'] },
            response: { id: 'id', model: 'model', choices: 'choices', stop: 'finish_reason',
                usage: ['prompt_tokens', 'completion_tokens'] },
        },
        'openai-responses': {
            id: 'openai-responses', label: 'OpenAI Responses',
            accent: '#6366f1',
            // Responses：系统提示叫 instructions，会话数组叫 input
            fields: { model: 'model', system: 'instructions', messages: 'input', tools: 'tools' },
            usage: { input: 'input_tokens', output: 'output_tokens' },
            stop: 'status', endEvent: 'response.completed',
            request: { instructions: 'instructions', input: 'input', tools: 'tools',
                params: ['temperature', 'max_output_tokens', 'store', 'stream'] },
            response: { id: 'id', model: 'model', output: 'output', stop: 'status',
                usage: ['input_tokens', 'output_tokens'] },
        },
    };

    // ---- 结构判据表（spec §7.12.4「族识别判据」）----
    //
    // 只用"区分性字段"：可能同时出现在多族里的字段一律不作判据。
    //
    // metadata 三族共有（Chat 官方参考有 metadata，Responses 有，Anthropic 有
    // metadata.user_id）→ 不作判据：拿它判 Anthropic 会把带 metadata 的 Chat 请求
    // 静默认成 Anthropic（usage 别名与段落类型全错）。只靠 metadata 区分的 body
    // 判不出 → null → 落通用 JSON + 用户手选（"不猜"硬要求）。
    //
    // 与 Responses 共享的键：stream_options / parallel_tool_calls / tools[].type==='function'
    // → 它们与 Responses 的判据撞车时靠"Responses 优先"消解：
    // input / instructions / (object|type)==='response' 只出现在 Responses 族，命中即定族。
    //
    // 不用"content 是字符串"作 Chat 判据：Anthropic 的 messages[].content 也允许字符串，
    // 拿它当判据会让典型的 Anthropic 请求（顶层 system + 字符串 content）变成两族撞车。
    //
    // 响应侧判据（spec §7.12.4「响应侧(非流式)」）：响应对象没有请求侧那些特征
    // （Chat 响应只有 choices、不带 messages），只能靠响应体自己的形状认族。

    // Anthropic 特有：顶层字段（每条都只出现在 Anthropic 族）
    const TOP_KEYS_ANTHROPIC = ['system', 'thinking', 'stop_sequences'];
    // OpenAI Chat 特有：顶层字段
    const TOP_KEYS_CHAT = ['response_format', 'stream_options', 'parallel_tool_calls',
        'max_completion_tokens', 'n', 'seed'];
    // Anthropic 特有的内容块类型（text 块两边都有，不算）
    const ANTHROPIC_BLOCK_TYPES = new Set(['thinking', 'tool_use', 'tool_result', 'image']);

    /**
     * 取浅层结构（只取判据需要的那几处）：
     *   顶层键与顶层标量值、顶层 content/output 是否数组、
     *   tools[] 元素（有没有 function / input_schema、type 是不是 function）、
     *   messages[] 元素（有没有 role==='system'、content[] 块的 type 值）、
     *   choices[] 元素（带不带 message）。
     *
     * 扫描**不提前停**：顶层键可能排在 messages/tools 之后（JSON 成员无序），
     * 只看到前面就收手会漏掉后面的顶层键（把 Anthropic 认成 Chat）。
     * 收集的内容是常数级（布尔 + 少量 type 值），大 body 也不会撑爆内存。
     */
    function extractShape(text) {
        const shape = {
            topKeys: new Set(),
            topType: null,             // 顶层 type 值
            topObject: null,           // 顶层 object 值
            contentIsArray: false,     // 顶层 content 是数组
            outputIsArray: false,      // 顶层 output 是数组
            inputIsArray: false,       // 顶层 input 是数组
            inputIsString: false,      // 顶层 input 是字符串
            choicesHaveMessage: false, // choices[] 元素带 message 键
            toolHasFunction: false,    // tools[] 元素带 function 键
            toolTypeIsFunction: false, // tools[] 元素的 type == 'function'
            toolHasInputSchema: false, // tools[] 元素带 input_schema 键
            messageHasSystemRole: false, // messages[] 元素 role == 'system'
            blockTypes: new Set(),     // messages[].content[] 块的 type 值
        };

        // 容器帧栈：{ kind:'object'|'array', path:string[], pendingKey, index }
        // path 是"键路径"：顶层对象为 []，顶层成员为 ['system']，
        // 数组元素为 ['messages', 0]，消息里的 content 块为 ['messages', 0, 'content', 0]。
        const stack = [];
        const it = scan(text);
        let step = it.next();
        while (!step.done) {
            const ev = step.value;
            const type = ev.type;

            if (type === 'beginObject' || type === 'beginArray') {
                const parent = stack.length ? stack[stack.length - 1] : null;
                let path;
                if (!parent) {
                    path = [];
                } else if (parent.kind === 'object') {
                    path = parent.path.concat(parent.pendingKey === null ? '' : parent.pendingKey);
                } else {
                    path = parent.path.concat(parent.index);
                }
                if (parent && parent.kind === 'array') parent.index++;
                stack.push({
                    kind: type === 'beginObject' ? 'object' : 'array',
                    path,
                    pendingKey: null,
                    index: 0,
                });
                noteContainer(shape, stack[stack.length - 1]);
            } else if (type === 'endObject' || type === 'endArray') {
                stack.pop();
                if (stack.length === 0) break; // 顶层值已闭合：后面的内容与判据无关
            } else if (type === 'key') {
                const frame = stack[stack.length - 1];
                if (frame && frame.kind === 'object') {
                    frame.pendingKey = ev.value;
                    if (frame.path.length === 0) shape.topKeys.add(ev.value);
                    else noteMemberKey(shape, frame, ev.value);
                }
            } else {
                // 标量值（string/number/bool/null）
                const frame = stack[stack.length - 1];
                if (frame && frame.kind === 'array') frame.index++;
                noteScalar(shape, frame, ev);
            }
            step = it.next();
        }
        it.return(); // 提前停止：显式收尾扫描器
        return shape;
    }

    // 容器形状：顶层 content / output / input 是不是数组
    function noteContainer(shape, frame) {
        if (frame.kind !== 'array') return;
        const p = frame.path;
        if (p.length === 1 && p[0] === 'content') shape.contentIsArray = true;
        else if (p.length === 1 && p[0] === 'output') shape.outputIsArray = true;
        else if (p.length === 1 && p[0] === 'input') shape.inputIsArray = true;
    }

    // 成员键：只关心 tools[] 与 choices[] 元素里的特定键
    function noteMemberKey(shape, frame, key) {
        const p = frame.path;
        if (p.length === 2 && p[0] === 'tools') {
            if (key === 'function') shape.toolHasFunction = true;
            else if (key === 'input_schema') shape.toolHasInputSchema = true;
        } else if (p.length === 2 && p[0] === 'choices' && key === 'message') {
            shape.choicesHaveMessage = true;
        }
    }

    // 标量值：按所在位置归到对应的判据上
    function noteScalar(shape, frame, ev) {
        if (!frame || frame.kind !== 'object') return;
        const p = frame.path;
        const key = frame.pendingKey;
        if (p.length === 0) {
            if (key === 'type') shape.topType = ev.value;
            else if (key === 'object') shape.topObject = ev.value;
            else if (key === 'input' && ev.type === 'string') shape.inputIsString = true;
            return;
        }
        if (p.length === 2 && p[0] === 'tools') {
            if (key === 'type' && ev.value === 'function') shape.toolTypeIsFunction = true;
            return;
        }
        if (p.length === 2 && p[0] === 'messages') {
            if (key === 'role' && ev.value === 'system') shape.messageHasSystemRole = true;
            return;
        }
        if (p.length === 4 && p[0] === 'messages' && p[2] === 'content') {
            if (key === 'type' && ev.type === 'string') shape.blockTypes.add(ev.value);
            return;
        }
    }

    // 各族判据命中与否
    function hasResponsesEvidence(s) {
        // 顶层 input 只认数组或字符串（spec §7.12.4）；instructions 是字符串参数
        if (s.topKeys.has('input') && (s.inputIsArray || s.inputIsString)) return true;
        if (s.topKeys.has('instructions')) return true;
        // 响应对象：object/type === 'response' 且 output 是数组
        if ((s.topObject === 'response' || s.topType === 'response') && s.outputIsArray) return true;
        return false;
    }

    function hasAnthropicEvidence(s) {
        for (const k of TOP_KEYS_ANTHROPIC) if (s.topKeys.has(k)) return true;
        if (s.toolHasInputSchema) return true;
        for (const t of s.blockTypes) if (ANTHROPIC_BLOCK_TYPES.has(t)) return true;
        // 响应对象：type === 'message' 且 content 是数组
        if (s.topType === 'message' && s.contentIsArray) return true;
        return false;
    }

    function hasChatEvidence(s) {
        for (const k of TOP_KEYS_CHAT) if (s.topKeys.has(k)) return true;
        if (s.toolHasFunction || s.toolTypeIsFunction) return true;
        if (s.messageHasSystemRole) return true;
        // 响应对象：object === 'chat.completion' 或 choices[] 里带 message
        if (s.topObject === 'chat.completion' || s.choicesHaveMessage) return true;
        return false;
    }

    /**
     * 族识别（纯结构判据）。
     * 判不出、或两族判据同时命中（结构上真的分不清）→ 返回 null，落通用 JSON 视图，
     * 由用户手动选族 —— 绝不猜（判错会让 usage 别名与段落类型全错）。
     */
    function detectFamily(text) {
        if (!scan || typeof text !== 'string' || !text) return null;
        const shape = extractShape(text);
        // Responses 优先：它的判据（input/instructions、response 对象）只出现在本族，
        // 命中即定族 —— 也顺带消解 metadata/stream_options 等共享键造成的假撞车。
        if (hasResponsesEvidence(shape)) return 'openai-responses';
        const anth = hasAnthropicEvidence(shape);
        const chat = hasChatEvidence(shape);
        if (anth && chat) return null; // 两族撞车 → 歧义，不自动选
        if (anth) return 'anthropic';
        if (chat) return 'openai-chat';
        return null;
    }

    // 端点协议判定为 Anthropic 兼容。
    // 注：配置装载时（src/config.js 的 PROTOCOL_ALIASES）端点协议已归一成
    // 'anthropic-compat' / 'passthrough'，'anthropic' 分支只是历史拼写兼容
    // （真实链路上不可达），留着无害。
    function isAnthropicCompat(protocol) {
        return protocol === 'anthropic-compat' || protocol === 'anthropic';
    }

    /**
     * 族识别（叠权威信号）。
     * opts = { endpointProtocol, backendProtocol, side }
     *   side === 'request'         —— 端点 protocol==='anthropic-compat' → 入站必是 Anthropic 形态；
     *   side === 'upstreamRequest' —— 上游形态由后端协议决定（'anthropic' → Anthropic，'openai' → Chat）；
     *   其余 → 纯结构判据。
     */
    function detectFamilyForSide(text, opts) {
        const o = opts || {};
        if (o.side === 'request' && isAnthropicCompat(o.endpointProtocol)) return 'anthropic';
        if (o.side === 'upstreamRequest') {
            if (o.backendProtocol === 'anthropic') return 'anthropic';
            if (o.backendProtocol === 'openai') return 'openai-chat';
        }
        return detectFamily(text);
    }

    return { FAMILIES, detectFamily, detectFamilyForSide };
});
