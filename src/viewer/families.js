// families.js —— 族描述表、族识别与请求侧族解析器（浏览器/node 双端共享模块）
//
// 本文件在 node 侧被 require、在浏览器侧经 /_admin/viewer/families.js 加载，
// 两侧共用同一份实现（避免"两份识别逻辑漂移"）。
//
// 职责：
//   ① FAMILIES —— 族描述表（各族的字段名口径 / usage 别名 / 结束标记 / 参数清单），
//      解析器按表取字段、渲染器按表显示标签与口径；
//   ② detectFamily —— 纯结构判据的族识别，**判不出就返回 null，绝不猜**；
//   ③ detectFamilyForSide —— 叠一层"权威信号"（端点协议 / 后端协议）；
//   ④ 请求侧族解析器（createRequestParser / parseRequestFamily）—— 请求体 JSON →
//      统一 IR（消息块 / 段落 / 工具清单 / 摘要卡），流式增量构建，截断体部分呈现。
//   ⑤ 响应侧族解析器（createResponseParser / parseResponseFamily）—— 响应规范对象 →
//      同一套 IR（流式与非流式同形 → 共用一个渲染器）。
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
    // usage ：token 计数的字段别名（Anthropic/Responses 用 input_tokens，Chat 用 prompt_tokens；
    //           Chat 另有合计口径 total_tokens —— total 常常 ≠ 输入+输出（缓存命中 /
    //           reasoning token 计入 total），故合计单独一条徽标，不与"输入→输出"混在一起）；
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
                // 真实抓包（/share/iflow/capture）里的 Anthropic 请求恒带 output_config / thinking /
                // metadata（Claude Code 等客户端）—— 同为顶层参数，进摘要卡，不得静默丢弃
                params: ['temperature', 'max_tokens', 'top_p', 'stream',
                    'output_config', 'thinking', 'metadata', 'context_management'] },
            response: { id: 'id', model: 'model', content: 'content', stop: 'stop_reason',
                usage: ['input_tokens', 'output_tokens'] },
        },
        'openai-chat': {
            id: 'openai-chat', label: 'OpenAI Chat',
            accent: '#10a37f',
            // Chat 没有顶层 system：系统提示是 messages 里 role='system' 的那一条
            fields: { model: 'model', system: null, messages: 'messages', tools: 'tools' },
            usage: { input: 'prompt_tokens', output: 'completion_tokens', total: 'total_tokens' },
            stop: 'finish_reason', endEvent: '[DONE]',
            request: { messages: 'messages', tools: 'tools',
                params: ['temperature', 'max_tokens', 'stream', 'response_format', 'stream_options'] },
            response: { id: 'id', model: 'model', choices: 'choices', stop: 'finish_reason',
                usage: ['prompt_tokens', 'completion_tokens', 'total_tokens'] },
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
        // 响应对象：Anthropic 错误体 type === 'error' + error 对象（抓包 64 例）
        if (s.topType === 'error' && s.topKeys.has('error')) return true;
        // 响应对象：count_tokens 响应仅剩顶层 input_tokens（抓包 7 例）
        if (s.topKeys.size === 1 && s.topKeys.has('input_tokens')) return true;
        return false;
    }

    // Chat 的**强**判据（Anthropic 请求里也可能出现 role='system' 的消息，见下）
    function hasChatStrongEvidence(s) {
        for (const k of TOP_KEYS_CHAT) if (s.topKeys.has(k)) return true;
        if (s.toolHasFunction || s.toolTypeIsFunction) return true;
        // 响应对象：object === 'chat.completion' 或 choices[] 里带 message
        if (s.topObject === 'chat.completion' || s.choicesHaveMessage) return true;
        // OpenAI 错误体：顶层只有 error 对象（Anthropic 错误体还带 type/request_id，不会命中）
        if (s.topKeys.size === 1 && s.topKeys.has('error')) return true;
        return false;
    }

    // 完整 Chat 判据：含弱判据 messages[].role==='system'（detectEvidence 的"判据命中"口径）。
    // 真实抓包里 Anthropic Messages 请求也会带 role='system' 的消息（Claude Code 的
    // system-reminder 等），故它在与 Anthropic 强证据撞车时让位（见 detectFamily）。
    function hasChatEvidence(s) {
        return hasChatStrongEvidence(s) || s.messageHasSystemRole;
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
        const chatStrong = hasChatStrongEvidence(shape);
        if (anth && chatStrong) return null; // 两族强判据撞车 → 歧义，不自动选
        if (anth) return 'anthropic';
        if (chatStrong) return 'openai-chat';
        // role='system' 消息是 chat 弱判据：没有 Anthropic 强证据时才定族
        if (shape.messageHasSystemRole) return 'openai-chat';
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
     *   side === 'upstreamRequest' —— 上游形态由后端协议决定（'anthropic' → Anthropic，'openai' → Chat，'openai-responses' → Responses）；
     *   其余 → 纯结构判据。
     */
    function detectFamilyForSide(text, opts) {
        const o = opts || {};
        if (o.side === 'request' && isAnthropicCompat(o.endpointProtocol)) return 'anthropic';
        if (o.side === 'upstreamRequest') {
            if (o.backendProtocol === 'anthropic') return 'anthropic';
            if (o.backendProtocol === 'openai') return 'openai-chat';
            if (o.backendProtocol === 'openai-responses') return 'openai-responses';
        }
        return detectFamily(text);
    }

    // ---- 请求侧族解析器（V1 Anthropic / V2 OpenAI Chat / V3 OpenAI Responses）----
    //
    // 形态：**事件处理器**（订阅扫描器的 SAX 事件流），不是"JSON 字符串 → IR"的纯函数
    //（spec §7.12.2a）。全量 JSON.parse 会把大 body（可达 100MB）整个物化；增量构建
    // IR 的内存只与"已产出的段"成正比，截断的 body 也能出部分 IR。
    //
    // 唯一需要全量 parse 的地方是**单个嵌套子片段**（tool_use.input / input_schema /
    // parameters / arguments）：用事件的 start/end 偏移从原文切出那一小段单独 parse。
    //
    // 三族的差异都落在 REQUEST_SPECS（上下文角色表 / 采集键 / 子收集器 / 解释钩子），
    // 引擎（栈、路径、块归属、子收集器捕获）三族共用。

    const IR_BLOCK_LIMIT = 500;     // 消息块护栏（与渲染端一致）
    const IR_SEGMENT_LIMIT = 5000;  // 段落护栏
    const BLOB_RAW_LIMIT = 65536;   // 子片段 parse 失败时保留的原始串上限（截断的大片段别整段留内存里）

    // 摘要卡条目
    // unparsed —— 该值**没能解析出来**（不是"解析出来就是 null"）：
    // 渲染端据此显示「未解析」而不是 null，避免与 API 真的传了 null 混淆
    // （两者在摘要卡上都渲染成「参数名：null」，看起来正常，实际数据没解析出来）。
    function summaryEntry(label, value, kind, unparsed) {
        const e = { label: label, value: value, kind: kind };
        if (unparsed) e.unparsed = true;
        return e;
    }

    // 标量取值：数字事件带的是**原始文本**，能转数值就转（转不动留原串）
    function scalarOf(ev) {
        if (ev.type === 'number') {
            const n = Number(ev.value);
            return isFinite(n) ? n : ev.value;
        }
        return ev.value;
    }

    // 超长文本裁剪（data URL 可能几十 MB，只留可辨识的前缀）
    function clipText(s, max) {
        if (typeof s !== 'string' || s.length <= max) return s;
        return s.slice(0, max) + '…';
    }

    // 键路径 → 人读的定位串：messages[2].content[0]
    function formatPath(path) {
        let s = '';
        for (const seg of path) {
            if (seg === null || seg === undefined) continue;
            if (typeof seg === 'number') s += '[' + seg + ']';
            else if (s) s += '.' + seg;
            else s += seg;
        }
        return s;
    }

    // 工具返回内容：字符串原样；块数组取其中文本拼起来
    function flattenContent(v) {
        if (v === null || v === undefined) return '';
        if (typeof v === 'string') return v;
        if (Array.isArray(v)) {
            const parts = [];
            for (const x of v) {
                if (typeof x === 'string') { parts.push(x); continue; }
                if (x && typeof x === 'object') {
                    if (x.type === 'tool_reference') {
                        parts.push('[tool_reference]' + (x.tool_name ? ' ' + x.tool_name : ''));
                        continue;
                    }
                    if (typeof x.text === 'string') { parts.push(x.text); continue; }
                    parts.push('[' + (x.type || '内容') + ']');
                    continue;
                }
                parts.push(String(x));
            }
            return parts.join('\n');
        }
        if (typeof v === 'object') {
            try { return JSON.stringify(v); } catch (e) { return String(v); }
        }
        return String(v);
    }

    // Chat 的消息内容：**整段**先进"待定"缓冲，role 已知后一次性按原位插回。
    //
    // 为什么要缓冲：JSON 成员序不保证 —— role 可能排在 content 之后，那一刻还定不了
    // "这段内容是正文还是工具返回"。整段缓冲（而不是逐段攒）才能保住内容数组**内部**
    // 的块序（文本块与非文本块交错时，逐段攒会把文本块全挤到非文本块前面）。
    function pushContentSeg(env, frame, seg) {
        const rec = frame.msgRec;
        if (!rec) { env.emitSegment(frame, seg); return; }
        if (!rec.pendingSegs) rec.pendingSegs = [];
        if (rec.pendingAt === undefined) {
            const b = env.blockOf(frame);
            rec.pendingAt = b ? b.segments.length : 0;
        }
        rec.pendingSegs.push(seg);
    }

    // 待定内容成段：role 不是 'tool' 时整段按原位插回；role 是 'tool' 时文本段并进
    // tool_result（其余段照常成段）。role 还没读到就继续等（force = 消息结束时兜底）。
    function flushContent(env, frame, force) {
        const rec = frame.msgRec;
        if (!rec || !rec.pendingSegs || !rec.pendingSegs.length) return;
        const role = rec.fields.role;
        if (role === undefined && !force) return; // role 还没到：定性不了，继续等
        if (role === 'tool') {
            const texts = [];
            const others = [];
            for (const s of rec.pendingSegs) {
                if (s.kind === 'text') texts.push(s.text === undefined ? '' : s.text);
                else others.push(s);
            }
            rec.toolTexts = (rec.toolTexts || []).concat(texts);
            rec.pendingSegs = others;
            if (!others.length) { rec.pendingSegs = null; return; }
        }
        const segs = rec.pendingSegs;
        rec.pendingSegs = null;
        env.insertSegments(frame, rec.pendingAt, segs);
    }

    /**
     * IR 增量构建器。
     * IR 是边扫边产出的产物：解析器产出多少，渲染器就渲染多少。
     */
    function createIRBuilder(family) {
        const ir = {
            family: family || null,
            title: (FAMILIES[family] && FAMILIES[family].label) || '',
            summary: [],
            blocks: [],
            tools: [],
            notices: [],
            truncated: false,
            // 块数/段数护栏触发（spec §7.5「结构化 tab 另设块数护栏」）：
            // 超出只渲染前 N 条并提示 + 给"在新页面查看"按钮。渲染端据此挂入口。
            // 溢出提示走独立的 overflowNotices（不进 notices）——渲染端要给它们挂按钮，
            // 混在通用告警里就得靠字符串匹配去认，脆。
            blockOverflow: false,
            segmentOverflow: false,
            overflowNotices: [],
        };
        let segments = 0;
        let blockOverflow = false;
        let segmentOverflow = false;
        const api = {
            ir: ir,
            pushSummary: function (entry) {
                ir.summary.push(entry);
                return ir.summary.length - 1;
            },
            pushBlock: function (block) {
                if (ir.blocks.length >= IR_BLOCK_LIMIT) {
                    if (!blockOverflow) {
                        blockOverflow = true;
                        ir.blockOverflow = true;   // 渲染端据此挂「在新页面查看」入口
                        ir.overflowNotices.push('消息块超过 ' + IR_BLOCK_LIMIT + ' 条，后续不再展开');
                    }
                    return -1;
                }
                ir.blocks.push(block);
                return ir.blocks.length - 1;
            },
            pushSegment: function (blockIdx, seg) {
                return api.pushSegmentTo(ir.blocks[blockIdx], seg);
            },
            // 往指定块追加段落（system 块不在 ir.blocks 里，也走同一条护栏）
            pushSegmentTo: function (block, seg) {
                if (!block) return -1;
                if (segments >= IR_SEGMENT_LIMIT) {
                    if (!segmentOverflow) {
                        segmentOverflow = true;
                        ir.segmentOverflow = true;  // 渲染端据此挂「在新页面查看」入口
                        ir.overflowNotices.push('段落超过 ' + IR_SEGMENT_LIMIT + ' 个，后续不再展开');
                    }
                    return -1;
                }
                segments++;
                block.segments.push(seg);
                return block.segments.length - 1;
            },
            // 插到指定位置（保序）：role 迟到时把待定文本放回内容数组原来的位置
            insertSegments: function (blockIdx, at, segs) {
                const b = ir.blocks[blockIdx];
                if (!b || !segs || !segs.length) return -1;
                const room = IR_SEGMENT_LIMIT - segments;
                if (room <= 0) {
                    if (!segmentOverflow) {
                        segmentOverflow = true;
                        ir.segmentOverflow = true;  // 渲染端据此挂「在新页面查看」入口
                        ir.overflowNotices.push('段落超过 ' + IR_SEGMENT_LIMIT + ' 个，后续不再展开');
                    }
                    return -1;
                }
                const take = segs.length > room ? segs.slice(0, room) : segs;
                if (take.length < segs.length && !segmentOverflow) {
                    segmentOverflow = true;
                    ir.segmentOverflow = true;  // 渲染端据此挂「在新页面查看」入口
                    ir.overflowNotices.push('段落超过 ' + IR_SEGMENT_LIMIT + ' 个，后续不再展开');
                }
                segments += take.length;
                b.segments.splice(at, 0, ...take);
                return b.segments.length - 1;
            },
            pushTool: function (tool) {
                ir.tools.push(tool);
                return ir.tools.length - 1;
            },
            notice: function (msg) {
                if (msg) ir.notices.push(msg);
            },
            finish: function (truncated) {
                ir.truncated = !!truncated;
                return ir;
            },
        };
        return api;
    }

    // ---- 顶层键的期望形态 → 中文标签（类型不对时告警，别让用户对着空时间线发呆）----
    //
    //   array         —— 必须是数组
    //   arrayOrString —— 数组或字符串（Chat 的 input 可以是整句提示）
    //   object        —— 必须是对象（**允许显式 null**：缺值语义，如 Chat 的 usage: null）
    const ROOT_SHAPE_LABEL = {
        array: '数组',
        arrayOrString: '数组或字符串',
        object: '对象',
    };

    // ---- 上下文 → 期望的容器形态（类型不对时告警，别让用户对着空时间线发呆）----
    const CTX_SHAPE = {
        messagesArray: { label: 'messages', kind: 'array' },
        toolsArray: { label: 'tools', kind: 'array' },
        inputArray: { label: 'input', kind: 'array' },
        contentArray: { label: 'content', kind: 'array' },
        toolCallsArray: { label: 'tool_calls', kind: 'array' },
        systemBlocks: { label: 'system', kind: 'array' },
        summaryArray: { label: 'summary', kind: 'array' },
        choicesArray: { label: 'choices', kind: 'array' },
        outputArray: { label: 'output', kind: 'array' },
        message: { label: 'messages[] 项', kind: 'object' },
        choice: { label: 'choices[] 项', kind: 'object' },
        choiceMessage: { label: 'choices[].message', kind: 'object' },
        inputItem: { label: 'input[] 项', kind: 'object' },
        outputItem: { label: 'output[] 项', kind: 'object' },
        contentBlock: { label: 'content[] 项', kind: 'object' },
        systemBlock: { label: 'system[] 项', kind: 'object' },
        tool: { label: 'tools[] 项', kind: 'object' },
        toolCall: { label: 'tool_calls[] 项', kind: 'object' },
        functionObj: { label: 'function', kind: 'object' },
        sourceObj: { label: 'source', kind: 'object' },
        imageUrlObj: { label: 'image_url', kind: 'object' },
        summaryBlock: { label: 'summary[] 项', kind: 'object' },
        usage: { label: 'usage', kind: 'object' },
        incompleteDetails: { label: 'incomplete_details', kind: 'object' },
    };

    // ---- 请求侧 / 响应侧共用的采集口径（同一份对象，两边同形）----
    //
    // Anthropic 内容块：请求里的 messages[].content[] 与响应里的 content[] 是同一种块
    // （text / thinking / tool_use…）→ 字段白名单与子收集器共用一份。
    const ANTHROPIC_BLOCK_FIELDS = ['type', 'text', 'thinking', 'signature', 'id', 'name',
        'tool_use_id', 'is_error'];
    const ANTHROPIC_BLOCK_BLOBS = {
        input: { name: 'input', parseString: true },
        content: { name: 'content', parseString: false },
        cache_control: { name: 'cacheControl', parseString: false },
    };
    // 顶层 system[] 块与内容块共用 cache_control 采集口径
    const ANTHROPIC_CACHE_BLOB = { cache_control: { name: 'cacheControl', parseString: false } };
    const ANTHROPIC_SOURCE_FIELDS = ['media_type', 'type', 'url'];

    // usage 摘要用的别名对（input_tokens vs prompt_tokens —— 口径错会让用户读错数据）
    // 合计口径（total）只有 Chat 族有 → 有就一并采集
    function usageAliasKeys(family) {
        const f = FAMILIES[family];
        if (!f || !f.usage) return [];
        const keys = [f.usage.input, f.usage.output];
        if (f.usage.total) keys.push(f.usage.total);
        return keys;
    }

    // Chat 消息体的子结构：请求侧 messages[] 项与响应侧 choices[].message 同形
    function chatItemCtx(parent, key) {
        switch (parent) {
            case 'message':
            case 'choiceMessage':
                if (key === 'content') return 'contentArray';
                if (key === 'tool_calls') return 'toolCallsArray';
                return null;
            case 'contentArray': return 'contentBlock';
            case 'toolCallsArray': return 'toolCall';
            case 'toolCall': return key === 'function' ? 'functionObj' : null;
            case 'contentBlock': return key === 'image_url' ? 'imageUrlObj' : null;
            default: return null;
        }
    }

    // Responses 条目的子结构：请求侧 input[] 项与响应侧 output[] 项同形
    function responsesItemCtx(parent, key) {
        switch (parent) {
            case 'inputItem':
            case 'outputItem':
                if (key === 'content') return 'contentArray';
                if (key === 'summary') return 'summaryArray';
                return null;
            case 'contentArray': return 'contentBlock';
            case 'summaryArray': return 'summaryBlock';
            default: return null;
        }
    }

    // ---- 各族的请求侧规则（描述表之外的口径差异都落在这里）----
    //
    // ctx(parent, key)   —— 父上下文 + 键 → 子上下文（null = 不采集，只维持栈平衡）
    // scalarKeys(ctx)    —— 该上下文采集哪些标量键（**未列出的键刻意丢弃**：不认识就不留，
    //                       也避免把无关的大字符串留在内存里；认识但暂不渲染的键才补进白名单）
    // blobKeys(ctx)      —— 子收集器：整段 JSON 单独 parse（parseString = 字符串形态也当 JSON 解）
    // mergeOnClose(ctx)  —— 关闭时并入父记录（function/source 这类"只包一层"的容器）
    // rootShape(key)     —— 顶层键的期望形态（类型不对时告警）；null = 不约束
    // onScalar/onClose   —— 族的解释钩子（建段、建块、建工具清单）
    const REQUEST_SPECS = {
        'anthropic': {
            // 引擎钩子：messages[] 项各成一块；内容走"待定缓冲"（role 可能排在 content 之后）；
            // 顶层 system 走侧块（收尾时提到消息之前）
            createsBlock: function (c) { return c === 'message'; },
            pendingContent: true,
            sideBlockCtx: function (c) { return c === 'systemBlocks'; },
            rootShape: function (key) {
                return (key === 'messages' || key === 'tools') ? 'array' : null;
            },
            ctx: function (parent, key) {
                switch (parent) {
                    case 'root':
                        if (key === 'system') return 'systemBlocks';
                        if (key === 'messages') return 'messagesArray';
                        if (key === 'tools') return 'toolsArray';
                        return null;
                    case 'messagesArray': return 'message';
                    case 'message': return key === 'content' ? 'contentArray' : null;
                    case 'contentArray': return 'contentBlock';
                    case 'systemBlocks': return 'systemBlock';
                    case 'toolsArray': return 'tool';
                    case 'contentBlock': return key === 'source' ? 'sourceObj' : null;
                    default: return null;
                }
            },
            scalarKeys: function (c) {
                switch (c) {
                    case 'message': return ['role'];
                    case 'contentBlock': return ANTHROPIC_BLOCK_FIELDS;
                    case 'systemBlock': return ['type', 'text'];
                    case 'sourceObj': return ANTHROPIC_SOURCE_FIELDS;
                    case 'tool': return ['name', 'description', 'defer_loading'];
                    default: return [];
                }
            },
            blobKeys: function (c) {
                switch (c) {
                    case 'contentBlock': return ANTHROPIC_BLOCK_BLOBS;
                    case 'systemBlock': return ANTHROPIC_CACHE_BLOB;
                    case 'message':
                        // 真实抓包（wsl）：role=system 消息上带 output_config（与顶层同形）
                        return { output_config: { name: 'outputConfig', parseString: false } };
                    case 'tool':
                        return { input_schema: { name: 'schema', parseString: true } };
                    default: return {};
                }
            },
            mergeOnClose: function (c) { return c === 'sourceObj'; },
            // source 的 type（url/base64）与内容块的 type 不是一回事 → 改名再并入
            scalarRename: function (c) {
                return c === 'sourceObj' ? { type: 'sourceType' } : null;
            },
            onScalar: function (env, frame, key, ev) {
                const c = frame.ctx;
                if (c === 'root') {
                    if (key === 'model') { env.summary('模型', scalarOf(ev), 'model'); return true; }
                    if (env.isParam(key)) { env.summary(key, scalarOf(ev), 'param'); return true; }
                    if (key === 'system' && ev.type === 'string') {
                        env.pushSystemText(ev.value);
                        return true;
                    }
                    return false;
                }
                if (c === 'message') {
                    if (key === 'role') {
                        frame.rec.fields.role = ev.value;
                        env.setBlockRole(frame, ev.value);
                        return true;
                    }
                    if (key === 'content' && ev.type === 'string') {
                        env.emitSegment(frame, { kind: 'text', text: ev.value });
                        return true;
                    }
                }
                return false;
            },
            // 数组元素本身是标量（content: ["42"]）：当正文段
            onArrayScalar: function (env, frame, ev) {
                if (frame.ctx === 'contentArray' && ev.type === 'string') {
                    env.emitSegment(frame, { kind: 'text', text: ev.value });
                    return true;
                }
                return false;
            },
            onClose: function (env, frame) {
                const c = frame.ctx;
                const f = frame.rec.fields;
                const b = frame.rec.blobs;
                if (c === 'contentBlock') {
                    const seg = anthropicSegment(frame, env);
                    if (seg) env.emitSegment(frame, seg);
                } else if (c === 'systemBlock') {
                    const seg = { kind: 'text', text: f.text === undefined ? '' : f.text };
                    if (b.cacheControl !== undefined) seg.cacheControl = b.cacheControl;
                    env.emitSegment(frame, seg);
                } else if (c === 'tool') {
                    const tool = {
                        name: f.name === undefined ? '' : f.name,
                        description: f.description === undefined ? '' : f.description,
                        schema: b.schema === undefined ? null : b.schema,
                    };
                    if (f.defer_loading !== undefined) tool.deferLoading = f.defer_loading === true;
                    env.pushTool(tool);
                } else if (c === 'message') {
                    if (b.outputConfig !== undefined) {
                        const blk = env.blockOf(frame);
                        if (blk) blk.meta.outputConfig = b.outputConfig;
                    }
                }
            },
        },

        'openai-chat': {
            // 引擎钩子：messages[] 项各成一块；内容走"待定缓冲"（role 可能排在 content 之后）
            createsBlock: function (c) { return c === 'message'; },
            pendingContent: true,
            rootShape: function (key) {
                return (key === 'messages' || key === 'tools') ? 'array' : null;
            },
            ctx: function (parent, key) {
                switch (parent) {
                    case 'root':
                        if (key === 'messages') return 'messagesArray';
                        if (key === 'tools') return 'toolsArray';
                        return null;
                    case 'messagesArray': return 'message';
                    case 'toolsArray': return 'tool';
                    case 'tool': return key === 'function' ? 'functionObj' : null;
                    default: return chatItemCtx(parent, key);
                }
            },
            scalarKeys: function (c) {
                switch (c) {
                    case 'message': return ['role', 'tool_call_id', 'reasoning_content'];
                    // 注意：'content' 不在白名单里 —— 正文/工具返回由 onScalar 直接成段
                    case 'contentBlock': return ['type', 'text', 'refusal'];
                    case 'toolCall': return ['id', 'type'];
                    case 'functionObj': return ['name', 'description'];
                    case 'tool': return ['type', 'name', 'description'];
                    case 'imageUrlObj': return ['url', 'detail'];
                    default: return [];
                }
            },
            blobKeys: function (c) {
                switch (c) {
                    case 'functionObj':
                        // function 对象两处复用：工具调用带 arguments，工具定义带 parameters
                        return {
                            arguments: { name: 'arguments', parseString: true },
                            parameters: { name: 'schema', parseString: true },
                        };
                    case 'tool':
                        return { parameters: { name: 'schema', parseString: true } };
                    default: return {};
                }
            },
            mergeOnClose: function (c) {
                return c === 'functionObj' || c === 'imageUrlObj';
            },
            onScalar: function (env, frame, key, ev) {
                const c = frame.ctx;
                const rec = frame.rec;
                if (c === 'root') {
                    if (key === 'model') { env.summary('模型', scalarOf(ev), 'model'); return true; }
                    if (env.isParam(key)) { env.summary(key, scalarOf(ev), 'param'); return true; }
                    return false;
                }
                if (c === 'message') {
                    if (key === 'role') {
                        rec.fields.role = ev.value;
                        env.setBlockRole(frame, ev.value);
                        // role 到手 → 内容定性（是正文还是工具返回），成段
                        flushContent(env, frame, false);
                        return true;
                    }
                    if (key === 'content') {
                        if (ev.type === 'null') return true; // 没有正文
                        if (ev.type !== 'string') return false;
                        // 先进缓冲：role 可能还没读到（也可能是 'tool'）
                        pushContentSeg(env, frame, { kind: 'text', text: ev.value });
                        return true;
                    }
                    if (key === 'reasoning_content' && ev.type === 'string') {
                        env.emitSegment(frame, { kind: 'reasoning', text: ev.value });
                        return true;
                    }
                    return false;
                }
                return false;
            },
            // 数组元素本身是标量：content: ["42"]（Chat 允许字符串数组形态）
            onArrayScalar: function (env, frame, ev) {
                if (frame.ctx === 'contentArray' && ev.type === 'string') {
                    pushContentSeg(env, frame, { kind: 'text', text: ev.value });
                    return true;
                }
                return false;
            },
            onClose: function (env, frame) {
                const c = frame.ctx;
                const rec = frame.rec;
                const f = rec.fields;
                if (c === 'contentArray') {
                    // 内容数组读完：role 已知就成段，未知就继续等（role 可能在它之后）
                    flushContent(env, frame, false);
                } else if (c === 'message') {
                    if (f.role === 'tool') {
                        // 工具返回：内容（字符串或块数组）的文本并进 tool_result
                        flushContent(env, frame, true);
                        env.emitSegment(frame, {
                            kind: 'tool_result',
                            toolUseId: f.tool_call_id === undefined ? '' : f.tool_call_id,
                            content: (rec.toolTexts || []).join('\n'),
                        });
                    } else {
                        // role 从没出现过（消息里没有 role 键）：内容按正文成段
                        flushContent(env, frame, true);
                    }
                } else if (c === 'contentBlock') {
                    const type = f.type;
                    if (type === 'text' || type === 'input_text' || type === 'output_text') {
                        pushContentSeg(env, frame, {
                            kind: 'text',
                            text: f.text === undefined ? '' : f.text,
                        });
                    } else if (type === 'refusal') {
                        pushContentSeg(env, frame, {
                            kind: 'text',
                            text: f.refusal === undefined ? (f.text === undefined ? '' : f.text) : f.refusal,
                        });
                    } else if (type === 'image_url') {
                        const url = f.url === undefined ? '' : f.url;
                        pushContentSeg(env, frame, {
                            kind: 'image',
                            name: 'image_url',
                            url: clipText(url, 200),
                        });
                    } else {
                        env.notice('未知内容块类型：' + (type === undefined ? '(缺 type)' : type), frame.path);
                    }
                } else if (c === 'toolCall') {
                    env.emitSegment(frame, {
                        kind: 'tool_use',
                        name: f.name === undefined ? '' : f.name,
                        toolUseId: f.id === undefined ? '' : f.id,
                        input: rec.blobs.arguments === undefined ? null : rec.blobs.arguments,
                    });
                } else if (c === 'tool') {
                    env.pushTool({
                        name: f.name === undefined ? '' : f.name,
                        description: f.description === undefined ? '' : f.description,
                        schema: rec.blobs.schema === undefined ? null : rec.blobs.schema,
                    });
                }
            },
        },

        'openai-responses': {
            // 引擎钩子：input[] 项各成一块；内容走"待定缓冲"（role 可能排在 content 之后）
            createsBlock: function (c) { return c === 'inputItem'; },
            pendingContent: true,
            rootShape: function (key) {
                // input 可以是字符串（整句提示）或数组
                if (key === 'input') return 'arrayOrString';
                return key === 'tools' ? 'array' : null;
            },
            ctx: function (parent, key) {
                switch (parent) {
                    case 'root':
                        if (key === 'input') return 'inputArray';
                        if (key === 'tools') return 'toolsArray';
                        return null;
                    case 'inputArray': return 'inputItem';
                    case 'toolsArray': return 'tool';
                    default: return responsesItemCtx(parent, key);
                }
            },
            scalarKeys: function (c) {
                switch (c) {
                    case 'inputItem': return ['type', 'role', 'call_id', 'name', 'id'];
                    case 'contentBlock': return ['type', 'text', 'refusal'];
                    case 'summaryBlock': return ['type', 'text'];
                    case 'tool': return ['type', 'name', 'description'];
                    default: return [];
                }
            },
            blobKeys: function (c) {
                switch (c) {
                    case 'inputItem':
                        return {
                            arguments: { name: 'arguments', parseString: true },
                            output: { name: 'output', parseString: false },
                        };
                    case 'tool':
                        return { parameters: { name: 'schema', parseString: true } };
                    default: return {};
                }
            },
            mergeOnClose: function () { return false; },
            // input: ["hello"] —— 字符串数组形态：每个元素一个 user 块
            onArrayScalar: function (env, frame, ev) {
                if (frame.ctx === 'inputArray' && ev.type === 'string') {
                    env.pushUserText(ev.value);
                    return true;
                }
                return false;
            },
            onScalar: function (env, frame, key, ev) {
                const c = frame.ctx;
                if (c === 'root') {
                    if (key === 'model') { env.summary('模型', scalarOf(ev), 'model'); return true; }
                    if (env.isParam(key)) { env.summary(key, scalarOf(ev), 'param'); return true; }
                    if (key === 'instructions' && ev.type === 'string') {
                        env.pushSystemText(ev.value);
                        return true;
                    }
                    if (key === 'input' && ev.type === 'string') {
                        env.pushUserText(ev.value);
                        return true;
                    }
                    return false;
                }
                if (c === 'inputItem') {
                    if (key === 'role') {
                        frame.rec.fields.role = ev.value;
                        env.setBlockRole(frame, ev.value);
                        return true;
                    }
                    if (key === 'content' && ev.type === 'string') {
                        env.emitSegment(frame, { kind: 'text', text: ev.value });
                        return true;
                    }
                    return false;
                }
                return false;
            },
            onClose: function (env, frame) {
                const c = frame.ctx;
                const rec = frame.rec;
                const f = rec.fields;
                if (c === 'inputItem') {
                    const type = f.type;
                    if (type === 'message') {
                        env.setBlockRole(frame, f.role === undefined ? 'user' : f.role);
                    } else if (type === 'function_call') {
                        env.setBlockRole(frame, 'assistant');
                        env.emitSegment(frame, {
                            kind: 'tool_use',
                            name: f.name === undefined ? '' : f.name,
                            toolUseId: f.call_id === undefined ? '' : f.call_id,
                            input: rec.blobs.arguments === undefined ? null : rec.blobs.arguments,
                        });
                    } else if (type === 'function_call_output') {
                        env.setBlockRole(frame, 'tool');
                        env.emitSegment(frame, {
                            kind: 'tool_result',
                            toolUseId: f.call_id === undefined ? '' : f.call_id,
                            content: flattenContent(rec.blobs.output),
                        });
                    } else if (type === 'reasoning') {
                        env.setBlockRole(frame, 'assistant');
                    } else {
                        env.notice('未知 input 项类型：' + (type === undefined ? '(缺 type)' : type), frame.path);
                    }
                } else if (c === 'contentBlock') {
                    const type = f.type;
                    if (type === 'input_text' || type === 'output_text' || type === 'text') {
                        env.emitSegment(frame, { kind: 'text', text: f.text === undefined ? '' : f.text });
                    } else if (type === 'refusal') {
                        env.emitSegment(frame, {
                            kind: 'text',
                            text: f.refusal === undefined ? (f.text === undefined ? '' : f.text) : f.refusal,
                        });
                    } else {
                        env.notice('未知内容块类型：' + (type === undefined ? '(缺 type)' : type), frame.path);
                    }
                } else if (c === 'summaryBlock') {
                    env.emitSegment(frame, { kind: 'reasoning', text: f.text === undefined ? '' : f.text });
                } else if (c === 'tool') {
                    env.pushTool({
                        name: f.name === undefined ? '' : f.name,
                        description: f.description === undefined ? '' : f.description,
                        schema: rec.blobs.schema === undefined ? null : rec.blobs.schema,
                    });
                }
            },
        },
    };

    // Anthropic 内容块 → 段落
    function anthropicSegment(frame, env) {
        const f = frame.rec.fields;
        const b = frame.rec.blobs;
        // cache_control 在真实请求里广泛出现（system / text / tool_use / tool_result），
        // 是 prompt 缓存标记 —— 保留到段上供渲染端标注，不得静默丢
        const withCache = function (seg) {
            if (b.cacheControl !== undefined) seg.cacheControl = b.cacheControl;
            return seg;
        };
        switch (f.type) {
            case 'text':
                return withCache({ kind: 'text', text: f.text === undefined ? '' : f.text });
            case 'thinking': {
                const seg = { kind: 'thinking', text: f.thinking === undefined ? '' : f.thinking };
                // 真实抓包里每个 thinking 块都带 signature（续写校验用）—— 保留供查看
                if (f.signature !== undefined) seg.signature = f.signature;
                return withCache(seg);
            }
            case 'redacted_thinking':
                env.notice('思考块已被上游脱敏（redacted_thinking）', frame.path);
                return withCache({ kind: 'thinking', text: '' });
            case 'tool_use':
                return withCache({
                    kind: 'tool_use',
                    name: f.name === undefined ? '' : f.name,
                    toolUseId: f.id === undefined ? '' : f.id,
                    input: b.input === undefined ? null : b.input,
                });
            case 'tool_result':
                return withCache({
                    kind: 'tool_result',
                    toolUseId: f.tool_use_id === undefined ? '' : f.tool_use_id,
                    content: flattenContent(b.content),
                    // 工具失败标记（抓包有 314 个 is_error=true）—— 不标出来与成功返回无法区分
                    isError: f.is_error === true,
                });
            case 'image':
                // 只记类型与来源，不渲染二进制：media_type（image/png）或来源形态（url/base64）
                // + 来源 URL（data URL 可能很长，只留前缀）
                return withCache({
                    kind: 'image',
                    name: f.media_type || f.sourceType || '',
                    url: f.url === undefined ? '' : clipText(f.url, 200),
                });
            default:
                env.notice('未知内容块类型：' + (f.type === undefined ? '(缺 type)' : f.type), frame.path);
                return null;
        }
    }

    // ---- 通用事件引擎（请求侧 / 响应侧共用）----
    //
    // 引擎只管"结构"：容器栈、键路径、块归属、子收集器（整段 JSON 单独 parse）、
    // 标量采集。"这个键是什么、这段算什么"全在族规格表里（REQUEST_SPECS /
    // RESPONSE_SPECS）—— 加一族 = 加一张表，引擎不动。
    //
    // 规格表的可选钩子（缺省 = 没有这个行为）：
    //   createsBlock(ctx)  —— 该上下文是否新建消息块
    //   blockRole(ctx)     —— 新建块的初始角色（默认 'unknown'）
    //   initBlock(builder) —— 根对象打开时就建的块（响应侧的单块模型）
    //   pendingContent     —— 内容是否走"待定缓冲"（请求侧 role 迟到问题）。
    //                        **同时管两件事**：① 新建块时把块记录往下传（msgRec）；
    //                        ② 内容数组记起始位置，role 迟到时把待定文本放回原位。
    //                        新增族时两件事要一起想，否则段序会错。
    //   sideBlockCtx(ctx)  —— 该上下文是否建侧块（请求侧的系统提示块）
    function createEventEngine(text, spec, builder, env) {
        const src = typeof text === 'string' ? text : '';
        const stack = [];            // JSON 容器栈
        let sawRoot = false;         // 是否见到顶层 JSON 对象
        let blobNoticeShown = false; // "未提供原文"告警（嵌套对象）只报一次
        // param 的告警**独立计数**：与 blob 共用一个标志时，body 里先闭合的嵌套对象
        // 会把参数这条吞掉 → 参数静默落空值，用户看不出"这个参数没解析出来"。
        let paramNoticeShown = false;

        // 容器打开：定上下文、建块
        function openContainer(frame, ev, parent) {
            frame.blockIdx = parent ? parent.blockIdx : -1;
            frame.sideIdx = parent ? parent.sideIdx : -1;
            if (!parent) {
                frame.ctx = 'root';
                if (frame.kind === 'object') {
                    sawRoot = true;
                    // 响应侧：根对象本身就是"一段助手输出" → 打开时建好唯一的块。
                    // lazyInitBlock（如 Anthropic：只在见到 content 键时才建块）则由
                    // 首个匹配的顶层键触发，错误体 / count_tokens 响应不留空助手块。
                    if (spec.initBlock && !spec.lazyInitBlock) frame.blockIdx = spec.initBlock(builder);
                }
                return;
            }
            const pctx = parent.ctx;
            if (pctx === null) { frame.ctx = null; return; }
            const key = parent.kind === 'object' ? parent.pendingKey : null;

            // 惰性建块：顶层键命中时才建（见 lazyInitBlock 注释）
            if (pctx === 'root' && key !== null && spec.lazyInitBlock
                && spec.lazyInitBlock(key) && parent.blockIdx < 0 && spec.initBlock) {
                const idx = spec.initBlock(builder);
                parent.blockIdx = idx;
                frame.blockIdx = idx;
                frame.sideIdx = parent.sideIdx;
            }

            // 子收集器：整个容器单独 parse（tool_use.input / input_schema / parameters…）
            const blobs = spec.blobKeys(pctx);
            if (key !== null && blobs[key]) {
                frame.ctx = 'blob';
                frame.blob = { name: blobs[key].name, start: ev.start };
                return;
            }

            // 顶层对象型参数（如 Chat 的 response_format，按 OpenAI API 它永远是对象）：
            // 参数清单里的键若值是容器，整段取出来进摘要卡（标量形态走 onScalar）
            if (pctx === 'root' && key !== null && env.isParam(key)) {
                frame.ctx = 'param';
                frame.blob = { name: key, start: ev.start };
                return;
            }

            const c = spec.ctx(pctx, key);
            frame.ctx = c;
            if (c === null) return;
            // 键名对但类型不对（如 messages 不是数组）→ 告警，别让用户对着空时间线发呆
            const shape = CTX_SHAPE[c];
            if (shape && frame.kind !== shape.kind) {
                env.notice(shape.label + ' 应为' + (shape.kind === 'array' ? '数组' : '对象'), frame.path);
            }
            if (spec.createsBlock && spec.createsBlock(c)) {
                frame.blockIdx = builder.pushBlock({
                    role: spec.blockRole ? spec.blockRole(c) : 'unknown',
                    segments: [],
                    meta: {},
                });
                if (spec.pendingContent) frame.msgRec = frame.rec;
            } else if (spec.pendingContent && c === 'contentArray' && frame.msgRec) {
                // 记下内容数组在块里的起始位置：role 迟到时把待定文本放回这里（保序）
                const b = builder.ir.blocks[frame.blockIdx];
                frame.msgRec.pendingAt = b ? b.segments.length : 0;
            }
            if (spec.sideBlockCtx && spec.sideBlockCtx(c)) {
                frame.sideIdx = env.createSideBlock();
            }
        }

        // 容器关闭：子收集器落地 / 并入父记录 / 族解释
        // endOffset —— 该容器在原文中的结束偏移（未闭合时取文末）
        // closed —— 是否正常闭合（false = 撞上截断，结构没闭合）
        function closeFrame(frame, endOffset, closed) {
            const c = frame.ctx;
            if (c === null || c === 'root') return;
            const parent = stack[stack.length - 1];
            if (c === 'blob') {
                if (!parent) return;
                if (!src) {
                    // 没有原文 → 按偏移切不出子片段：落 null（**不是空串** ——
                    // 渲染器要能分辨"没有参数"与"没解析出来"），并告警一次。
                    parent.rec.blobs[frame.blob.name] = null;
                    if (!blobNoticeShown) {
                        blobNoticeShown = true;
                        env.notice('未提供原文，嵌套对象无法解析', frame.path);
                    }
                    return;
                }
                const raw = src.slice(frame.blob.start, endOffset);
                let parsed;
                try {
                    parsed = JSON.parse(raw);
                } catch (e) {
                    parsed = raw.length > BLOB_RAW_LIMIT ? raw.slice(0, BLOB_RAW_LIMIT) + '…' : raw;
                }
                parent.rec.blobs[frame.blob.name] = parsed;
                return;
            }
            if (c === 'param') {
                // 顶层对象型参数（如 Chat 的 response_format）：整段取出来进摘要卡
                if (!src) {
                    // 没有原文 → 切不出参数值：落 null（**不是空串**）+ 告警
                    // 告警**独立于 blob 那条**：共用标志时，先闭合的嵌套对象会把这条吞掉，
                    // 参数就静默落空值——摘要卡渲染成「response_format：null」，
                    // 与 API 真的传了 null 无法区分（看起来正常，实际数据没解析出来）。
                    env.summary(frame.blob.name, null, 'param', true);
                    if (!paramNoticeShown) {
                        paramNoticeShown = true;
                        env.notice('未提供原文，参数值无法解析', frame.path);
                    }
                    return;
                }
                const raw = src.slice(frame.blob.start, endOffset);
                let text = null;
                try {
                    text = JSON.stringify(JSON.parse(raw));
                } catch (e) {
                    text = null;
                }
                if (text === null) {
                    // 解析失败有两种情形，诊断信息要分清：
                    //   ① 结构没闭合 → 内容被截断；
                    //   ② 结构闭合但语法坏（尾逗号等）→ JSON 格式不合法。
                    // 两种都不显示残缺 JSON 原文，徽标值标"未解析"。
                    env.summary(frame.blob.name, '未解析', 'param');
                    env.notice(
                        closed ? '参数格式不合法：JSON 语法错误' : '参数内容不完整：已截断',
                        frame.path
                    );
                    return;
                }
                env.summary(frame.blob.name, clipText(text, 200), 'param');
                return;
            }
            if (spec.mergeOnClose(c)) {
                if (!parent) return;
                const pf = Object.keys(frame.rec.fields);
                for (let i = 0; i < pf.length; i++) parent.rec.fields[pf[i]] = frame.rec.fields[pf[i]];
                const pb = Object.keys(frame.rec.blobs);
                for (let i = 0; i < pb.length; i++) parent.rec.blobs[pb[i]] = frame.rec.blobs[pb[i]];
                return;
            }
            spec.onClose(env, frame);
        }

        // 标量值：子收集器的字符串形态 → 族钩子 → 通用采集
        function scalarValue(frame, ev) {
            if (frame.ctx === null || frame.ctx === 'blob' || frame.ctx === 'param') return;
            if (frame.kind === 'array') {
                // 数组元素本身是标量（如 content: ["42"]、input: ["hello"]）→ 交给族钩子定性
                if (spec.onArrayScalar) spec.onArrayScalar(env, frame, ev);
                return;
            }
            const key = frame.pendingKey;
            if (key === null) return;
            // 惰性建块：顶层 content 是标量字符串时也要把块建出来
            if (frame.ctx === 'root' && frame.blockIdx < 0 && spec.lazyInitBlock
                && spec.lazyInitBlock(key) && spec.initBlock) {
                frame.blockIdx = spec.initBlock(builder);
            }
            const blobs = spec.blobKeys(frame.ctx);
            const bs = blobs[key];
            if (bs) {
                let v = ev.value;
                // 判"是不是字符串"必须看**事件类型**：number 事件带的是原始文本
                // （'123' 也是 string），用 typeof 会把数字当字符串去 JSON.parse。
                if (bs.parseString && ev.type === 'string') {
                    try { v = JSON.parse(v); } catch (e) { /* 解析失败：保留原始串 */ }
                }
                frame.rec.blobs[bs.name] = v;
                return;
            }
            if (spec.onScalar(env, frame, key, ev)) return;
            // 顶层键类型不对（messages 不是数组等）→ 告警
            if (frame.ctx === 'root' && spec.rootShape) {
                const shape = spec.rootShape(key);
                if (shape) {
                    // 走到这里说明值是标量 → 与期望形态不符就是类型错
                    const ok = (shape === 'arrayOrString' && ev.type === 'string')
                        || (shape === 'object' && ev.type === 'null');
                    if (!ok) {
                        env.notice(key + ' 应为' + (ROOT_SHAPE_LABEL[shape] || shape), frame.path);
                        return;
                    }
                }
            }
            const keys = spec.scalarKeys(frame.ctx);
            if (keys.indexOf(key) >= 0) {
                // 同名键会撞车时改名（如 source.type 与内容块的 type 不是一回事）
                const ren = spec.scalarRename ? spec.scalarRename(frame.ctx) : null;
                const field = ren && ren[key] ? ren[key] : key;
                frame.rec.fields[field] = ev.value;
            }
        }

        function handle(ev) {
            if (!spec || !ev) return;
            const type = ev.type;
            if (type === 'beginObject' || type === 'beginArray') {
                const parent = stack.length ? stack[stack.length - 1] : null;
                let path;
                let elemIndex = -1;   // 数组元素下标（响应侧用它认"第一个 choice"）
                if (!parent) path = [];
                else if (parent.kind === 'object') {
                    path = parent.path.concat(parent.pendingKey === null ? '' : parent.pendingKey);
                } else {
                    path = parent.path.concat(parent.index);
                    elemIndex = parent.index;
                    parent.index++;
                }
                const frame = {
                    kind: type === 'beginObject' ? 'object' : 'array',
                    path: path,
                    pendingKey: null,
                    index: 0,
                    elemIndex: elemIndex,
                    ctx: null,
                    rec: { fields: {}, blobs: {} },
                    blockIdx: -1,
                    sideIdx: -1,
                    blob: null,
                    // 消息记录往下传（**不拷 role**：JSON 成员序不保证，role 可能排在
                    // content 之后 —— 角色定性一律推迟到"用得着的时候"现读 rec.fields.role）
                    msgRec: parent ? parent.msgRec : null,
                };
                stack.push(frame);
                openContainer(frame, ev, parent);
            } else if (type === 'endObject' || type === 'endArray') {
                const frame = stack.pop();
                if (frame) closeFrame(frame, ev.end, true);
            } else if (type === 'key') {
                const frame = stack[stack.length - 1];
                if (frame && frame.kind === 'object') frame.pendingKey = ev.value;
            } else if (type === 'string' || type === 'number' || type === 'bool' || type === 'null') {
                const frame = stack[stack.length - 1];
                if (!frame) return;
                if (frame.kind === 'array') frame.index++;
                scalarValue(frame, ev);
            }
        }

        // 收尾：未闭合的容器按"尽力而为"落地 —— 已扫到的字段照样成段
        // （否则最后一条 tool_use 会因为它的 input 没闭合而整段丢失）。
        function finishCore() {
            const unclosed = stack.length > 0;
            while (stack.length) {
                const frame = stack.pop();
                closeFrame(frame, src.length, false);
            }
            return unclosed;
        }

        return {
            handle: handle,
            finishCore: finishCore,
            sawRoot: function () { return sawRoot; },
        };
    }

    /**
     * 族钩子拿到的环境（引擎与族规格表之间的接口）。
     *
     * 两族侧共用一份实现（请求侧与响应侧的 env 曾经是逐字拷贝），
     * 差异项用 opts 覆盖：isParam（请求侧才认参数清单）、emitSegment（请求侧要
     * 路由到侧块）、createSideBlock（请求侧的系统提示块）。
     */
    function makeEnv(builder, opts) {
        const o = opts || {};
        return {
            summary: function (label, value, kind, unparsed) {
                builder.pushSummary(summaryEntry(label, value, kind, unparsed));
            },
            notice: function (msg, path) {
                builder.notice(path && path.length ? msg + '（' + formatPath(path) + '）' : msg);
            },
            isParam: o.isParam || function () { return false; },
            emitSegment: o.emitSegment || function (frame, seg) {
                if (!seg) return;
                builder.pushSegment(frame.blockIdx, seg);
            },
            setBlockRole: function (frame, role) {
                const b = builder.ir.blocks[frame.blockIdx];
                if (b) b.role = role;
            },
            blockOf: function (frame) {
                return builder.ir.blocks[frame.blockIdx] || null;
            },
            insertSegments: function (frame, at, segs) {
                const b = builder.ir.blocks[frame.blockIdx];
                if (!b || !segs || !segs.length) return -1;
                if (at === undefined || at < 0 || at > b.segments.length) {
                    for (const s of segs) builder.pushSegmentTo(b, s);
                    return b.segments.length - 1;
                }
                return builder.insertSegments(frame.blockIdx, at, segs);
            },
            pushTool: function (tool) { builder.pushTool(tool); },
            // 侧块（请求侧的系统提示块）；响应侧没有侧块 → 恒 -1
            createSideBlock: o.createSideBlock || function () { return -1; },
        };
    }

    /**
     * 请求侧解析器（事件处理器）。
     * family —— 族 id；text —— 原文（子收集器靠它切片段，缺省时只出空 IR）。
     */
    function createRequestParser(family, text) {
        const builder = createIRBuilder(family);
        const src = typeof text === 'string' ? text : '';
        const spec = REQUEST_SPECS[family] || null;
        const systemBlocks = [];     // 顶层 system/instructions 的块（提到消息之前）
        let merged = false;          // system 块是否已并入（finish 幂等）

        const env = makeEnv(builder, {
            isParam: function (key) {
                const f = FAMILIES[family];
                return !!(f && f.request && f.request.params.indexOf(key) >= 0);
            },
            // 请求侧的段可能要落到"侧块"（顶层 system/instructions）里
            emitSegment: function (frame, seg) {
                if (!seg) return;
                if (frame.sideIdx >= 0) {
                    builder.pushSegmentTo(systemBlocks[frame.sideIdx], seg);
                    return;
                }
                builder.pushSegment(frame.blockIdx, seg);
            },
            createSideBlock: function () {
                systemBlocks.push({ role: 'system', segments: [], meta: {} });
                return systemBlocks.length - 1;
            },
        });
        // 请求侧专属：系统提示块与"字符串 input"的便捷入口
        env.pushSystemText = function (text2) {
            systemBlocks.push({
                role: 'system',
                segments: [{ kind: 'text', text: text2 }],
                meta: {},
            });
        };
        env.pushUserText = function (text2) {
            builder.pushBlock({
                role: 'user',
                segments: [{ kind: 'text', text: text2 }],
                meta: {},
            });
        };

        const engine = createEventEngine(text, spec, builder, env);

        if (!spec) builder.notice('未知协议族：' + (family === undefined || family === null ? '(空)' : family));

        function finish(truncatedFlag) {
            // truncated 的两个口径：
            //   ① 结构没闭合（栈未清空）—— 两条路径一致；
            //   ② "结构闭合但语法坏"（尾逗号、缺冒号……）—— 由**扫描器**裁决，
            //      parseRequestFamily 用扫描器给的 truncated；手工喂事件的流式路径
            //      看不到这一层，只判栈未清空。
            const unclosed = engine.finishCore();
            if (spec && !engine.sawRoot()) builder.notice(src ? '未解析出 JSON 对象' : '请求体为空');
            if (!merged && systemBlocks.length) {
                merged = true;
                builder.ir.blocks = systemBlocks.concat(builder.ir.blocks);
            }
            return builder.finish(!!truncatedFlag || unclosed);
        }

        return {
            handle: engine.handle,
            finish: finish,
            notice: function (msg) { builder.notice(msg); },
        };
    }

    /**
     * 请求体 → IR（便捷封装：跑扫描器，把事件喂给解析器）。
     * 直接消费生成器（不缓冲全部事件）：大 body 的事件流也是流式过。
     */
    function parseRequestFamily(family, text) {
        const parser = createRequestParser(family, text);
        if (!scan) {
            parser.notice('JSON 扫描器不可用');
            return parser.finish(false);
        }
        if (typeof text !== 'string' || !text) {
            return parser.finish(false);
        }
        const it = scan(text);
        let step = it.next();
        while (!step.done) {
            parser.handle(step.value);
            step = it.next();
        }
        const status = step.value; // 生成器正常结束时的返回值：{ truncated }
        return parser.finish(!!(status && status.truncated));
    }

    // ---- 响应侧族解析器（V4 Anthropic / V5 OpenAI Chat / V6 OpenAI Responses）----
    //
    // 吃的对象是**该族的规范对象**：非流式响应体本身，或 SSE 组装结果（两者同形）——
    // 所以流式与非流式共用这一套解析器与渲染器，不必做两套。
    //
    // 响应对象与请求对象**结构不同**（响应只有"一段助手输出"，没有多轮消息），
    // 所以单独一张表；但内容块 / 工具调用 / 思考块的采集口径与请求侧一致 ——
    // 能共用的共用（ANTHROPIC_BLOCK_* / chatItemCtx / responsesItemCtx）。
    //
    // 摘要卡口径（spec §7.12.5）：
    //   Anthropic —— id / model / stop_reason / stop_sequence / usage
    //   Chat      —— id / model / choices[0].finish_reason / usage
    //   Responses —— id / model / status / incomplete_details / usage
    const RESPONSE_SPECS = {
        'anthropic': {
            // 响应只有一个 assistant 块：根对象打开时先不建，见到 content 键才建
            // （抓包里有 64 例错误响应、7 例 count_tokens 响应都没有 content，
            //   打开就建会留下一个空助手块）
            initBlock: function (builder) {
                return builder.pushBlock({ role: 'assistant', segments: [], meta: {} });
            },
            lazyInitBlock: function (key) { return key === 'content'; },
            // 顶层键类型不对时告警（content 不是数组 → 别让内容静默消失）
            rootShape: function (key) {
                if (key === 'content') return 'array';
                if (key === 'usage') return 'object';
                return null;
            },
            ctx: function (parent, key) {
                switch (parent) {
                    case 'root':
                        if (key === 'content') return 'contentArray';
                        if (key === 'usage') return 'usage';
                        if (key === 'error') return 'errorObj';
                        return null;
                    case 'usage':
                        if (key === 'server_tool_use') return 'serverToolUse';
                        if (key === 'output_tokens_details') return 'outputTokensDetails';
                        if (key === 'cache_creation') return 'cacheCreation';
                        return null;
                    case 'contentArray': return 'contentBlock';
                    case 'contentBlock': return key === 'source' ? 'sourceObj' : null;
                    default: return null;
                }
            },
            scalarKeys: function (c) {
                switch (c) {
                    case 'contentBlock': return ANTHROPIC_BLOCK_FIELDS;
                    case 'sourceObj': return ANTHROPIC_SOURCE_FIELDS;
                    case 'usage': return usageAliasKeys('anthropic').concat([
                        'cache_read_input_tokens', 'cache_creation_input_tokens', 'service_tier']);
                    case 'serverToolUse': return ['web_search_requests'];
                    case 'outputTokensDetails': return ['thinking_tokens'];
                    case 'cacheCreation': return ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'];
                    case 'errorObj': return ['type', 'message', 'code'];
                    default: return [];
                }
            },
            blobKeys: function (c) {
                if (c === 'contentBlock') return ANTHROPIC_BLOCK_BLOBS;
                return {};
            },
            mergeOnClose: function (c) {
                return c === 'sourceObj' || c === 'serverToolUse'
                    || c === 'outputTokensDetails' || c === 'cacheCreation';
            },
            // source 的 type（url/base64）与内容块的 type 不是一回事 → 改名再并入
            scalarRename: function (c) {
                return c === 'sourceObj' ? { type: 'sourceType' } : null;
            },
            onScalar: function (env, frame, key, ev) {
                if (frame.ctx !== 'root') return false;
                if (key === 'id') { env.summary('ID', scalarOf(ev), 'id'); return true; }
                if (key === 'model') { env.summary('模型', scalarOf(ev), 'model'); return true; }
                if (key === 'request_id') { env.summary('请求 ID', scalarOf(ev), 'id'); return true; }
                // count_tokens 响应形如 {"input_tokens": 7695}（抓包 7 例）
                if (key === 'input_tokens') {
                    env.summary('输入 Token', scalarOf(ev), 'countTokens');
                    return true;
                }
                if (key === 'stop_reason') {
                    if (ev.type !== 'null') env.summary('结束原因', scalarOf(ev), 'stop');
                    return true;
                }
                if (key === 'stop_sequence') {
                    if (ev.type !== 'null') env.summary('停止序列', scalarOf(ev), 'stopSeq');
                    return true;
                }
                if (key === 'content' && ev.type === 'string') {
                    // content 正常是数组；字符串形态也当正文段（别让内容整段丢失）
                    env.emitSegment(frame, { kind: 'text', text: ev.value });
                    return true;
                }
                return false;
            },
            onClose: function (env, frame) {
                const c = frame.ctx;
                if (c === 'contentBlock') {
                    const seg = anthropicSegment(frame, env);
                    if (seg) env.emitSegment(frame, seg);
                } else if (c === 'usage') {
                    env.emitUsage(frame.rec.fields, 'anthropic');
                } else if (c === 'errorObj') {
                    const f = frame.rec.fields;
                    if (f.type !== undefined) env.summary('错误类型', f.type, 'error');
                    if (f.message !== undefined) {
                        env.summary('错误信息', clipText(String(f.message), 300), 'error');
                    }
                    if (f.code !== undefined) env.summary('错误码', f.code, 'error');
                }
            },
        },

        'openai-chat': {
            // 每个 choice 一块（多 choice 时并排看两路候选）
            createsBlock: function (c) { return c === 'choice'; },
            blockRole: function () { return 'assistant'; },
            // 顶层键类型不对时告警（choices 不是数组 → 别让内容静默消失）
            rootShape: function (key) {
                if (key === 'choices') return 'array';
                if (key === 'usage') return 'object';
                return null;
            },
            ctx: function (parent, key) {
                switch (parent) {
                    case 'root':
                        if (key === 'choices') return 'choicesArray';
                        if (key === 'usage') return 'usage';
                        if (key === 'error') return 'errorObj';
                        return null;
                    case 'choicesArray': return 'choice';
                    case 'choice': return key === 'message' ? 'choiceMessage' : null;
                    case 'usage':
                        if (key === 'prompt_tokens_details') return 'promptTokensDetails';
                        if (key === 'completion_tokens_details') return 'completionTokensDetails';
                        return null;
                    default: return chatItemCtx(parent, key);
                }
            },
            scalarKeys: function (c) {
                switch (c) {
                    case 'choice': return ['finish_reason'];
                    // 响应里的角色恒为 assistant（不用采集）；只取思考字段
                    case 'choiceMessage': return ['reasoning_content'];
                    case 'contentBlock': return ['type', 'text', 'refusal'];
                    case 'toolCall': return ['id', 'type'];
                    case 'functionObj': return ['name', 'description'];
                    case 'usage': return usageAliasKeys('openai-chat').concat([
                        'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens']);
                    case 'promptTokensDetails': return ['cached_tokens', 'image_tokens', 'text_tokens'];
                    case 'completionTokensDetails': return ['reasoning_tokens', 'text_tokens'];
                    case 'errorObj': return ['type', 'message', 'param', 'code'];
                    default: return [];
                }
            },
            blobKeys: function (c) {
                if (c === 'functionObj') {
                    // function.arguments 是字符串 → 子收集器单独 parse
                    return { arguments: { name: 'arguments', parseString: true } };
                }
                return {};
            },
            mergeOnClose: function (c) {
                return c === 'functionObj' || c === 'promptTokensDetails' || c === 'completionTokensDetails';
            },
            // 嵌套 usage 明细字段合并进 usage 后可能重名（prompt/completion 都有 text_tokens）
            scalarRename: function (c) {
                if (c === 'promptTokensDetails') {
                    return { cached_tokens: 'prompt_cached_tokens', image_tokens: 'prompt_image_tokens', text_tokens: 'prompt_text_tokens' };
                }
                if (c === 'completionTokensDetails') {
                    return { reasoning_tokens: 'reasoning_tokens', text_tokens: 'completion_text_tokens' };
                }
                return null;
            },
            onScalar: function (env, frame, key, ev) {
                const c = frame.ctx;
                if (c === 'root') {
                    if (key === 'id') { env.summary('ID', scalarOf(ev), 'id'); return true; }
                    if (key === 'model') { env.summary('模型', scalarOf(ev), 'model'); return true; }
                    return false;
                }
                if (c === 'choiceMessage') {
                    if (key === 'content') {
                        if (ev.type === 'null') return true; // 只出工具调用时 content 为 null
                        if (ev.type !== 'string') return false;
                        env.emitSegment(frame, { kind: 'text', text: ev.value });
                        return true;
                    }
                    if (key === 'reasoning_content' && ev.type === 'string') {
                        env.emitSegment(frame, { kind: 'reasoning', text: ev.value });
                        return true;
                    }
                    return false;
                }
                return false;
            },
            onClose: function (env, frame) {
                const c = frame.ctx;
                const rec = frame.rec;
                const f = rec.fields;
                if (c === 'choice') {
                    // 结束原因：摘要卡只显示第一个 choice 的，其余记在块上（不丢信息）
                    // null = 还没结束（SSE 末块常见）→ 不出徽标（与 Anthropic 侧同口径）
                    if (f.finish_reason !== undefined && f.finish_reason !== null) {
                        if (frame.elemIndex === 0) env.summary('结束原因', f.finish_reason, 'stop');
                        const b = env.blockOf(frame);
                        if (b) b.meta.finishReason = f.finish_reason;
                    }
                } else if (c === 'contentBlock') {
                    const type = f.type;
                    if (type === 'text' || type === 'output_text') {
                        env.emitSegment(frame, { kind: 'text', text: f.text === undefined ? '' : f.text });
                    } else if (type === 'refusal') {
                        env.emitSegment(frame, {
                            kind: 'text',
                            text: f.refusal === undefined ? (f.text === undefined ? '' : f.text) : f.refusal,
                        });
                    } else {
                        env.notice('未知内容块类型：' + (type === undefined ? '(缺 type)' : type), frame.path);
                    }
                } else if (c === 'toolCall') {
                    env.emitSegment(frame, {
                        kind: 'tool_use',
                        name: f.name === undefined ? '' : f.name,
                        toolUseId: f.id === undefined ? '' : f.id,
                        input: rec.blobs.arguments === undefined ? null : rec.blobs.arguments,
                    });
                } else if (c === 'usage') {
                    env.emitUsage(f, 'openai-chat');
                } else if (c === 'errorObj') {
                    if (f.type !== undefined && f.type !== '') env.summary('错误类型', f.type, 'error');
                    if (f.message !== undefined) {
                        env.summary('错误信息', clipText(String(f.message), 300), 'error');
                    }
                    if (f.param !== undefined && f.param !== '') env.summary('参数', f.param, 'error');
                    if (f.code !== undefined && f.code !== '') env.summary('错误码', f.code, 'error');
                }
            },
        },

        'openai-responses': {
            // 响应只有一个 assistant 块：output[] 的各项按序进它
            initBlock: function (builder) {
                return builder.pushBlock({ role: 'assistant', segments: [], meta: {} });
            },
            // 顶层键类型不对时告警（output 不是数组 → 别让内容静默消失）
            rootShape: function (key) {
                if (key === 'output') return 'array';
                if (key === 'usage') return 'object';
                if (key === 'incomplete_details') return 'object';
                return null;
            },
            ctx: function (parent, key) {
                switch (parent) {
                    case 'root':
                        if (key === 'output') return 'outputArray';
                        if (key === 'usage') return 'usage';
                        if (key === 'incomplete_details') return 'incompleteDetails';
                        return null;
                    case 'outputArray': return 'outputItem';
                    default: return responsesItemCtx(parent, key);
                }
            },
            scalarKeys: function (c) {
                switch (c) {
                    case 'outputItem': return ['type', 'role', 'name', 'call_id', 'id'];
                    case 'contentBlock': return ['type', 'text', 'refusal'];
                    case 'summaryBlock': return ['type', 'text'];
                    case 'usage': return usageAliasKeys('openai-responses');
                    case 'incompleteDetails': return ['reason'];
                    default: return [];
                }
            },
            blobKeys: function (c) {
                if (c === 'outputItem') {
                    // function_call.arguments 是字符串 → 子收集器单独 parse
                    return { arguments: { name: 'arguments', parseString: true } };
                }
                return {};
            },
            mergeOnClose: function () { return false; },
            onScalar: function (env, frame, key, ev) {
                const c = frame.ctx;
                if (c === 'root') {
                    if (key === 'id') { env.summary('ID', scalarOf(ev), 'id'); return true; }
                    if (key === 'model') { env.summary('模型', scalarOf(ev), 'model'); return true; }
                    if (key === 'status') { env.summary('结束原因', scalarOf(ev), 'stop'); return true; }
                    return false;
                }
                if (c === 'outputItem' && key === 'content' && ev.type === 'string') {
                    env.emitSegment(frame, { kind: 'text', text: ev.value });
                    return true;
                }
                return false;
            },
            onClose: function (env, frame) {
                const c = frame.ctx;
                const rec = frame.rec;
                const f = rec.fields;
                if (c === 'outputItem') {
                    const type = f.type;
                    if (type === 'function_call') {
                        env.emitSegment(frame, {
                            kind: 'tool_use',
                            name: f.name === undefined ? '' : f.name,
                            toolUseId: f.call_id === undefined ? (f.id === undefined ? '' : f.id) : f.call_id,
                            input: rec.blobs.arguments === undefined ? null : rec.blobs.arguments,
                        });
                    } else if (type !== 'message' && type !== 'reasoning') {
                        // message / reasoning 的内容由 content[] / summary[] 的子块成段
                        env.notice('未知输出项类型：' + (type === undefined ? '(缺 type)' : type), frame.path);
                    }
                } else if (c === 'contentBlock') {
                    const type = f.type;
                    if (type === 'output_text' || type === 'text') {
                        env.emitSegment(frame, { kind: 'text', text: f.text === undefined ? '' : f.text });
                    } else if (type === 'refusal') {
                        env.emitSegment(frame, {
                            kind: 'text',
                            text: f.refusal === undefined ? (f.text === undefined ? '' : f.text) : f.refusal,
                        });
                    } else {
                        env.notice('未知内容块类型：' + (type === undefined ? '(缺 type)' : type), frame.path);
                    }
                } else if (c === 'summaryBlock') {
                    env.emitSegment(frame, { kind: 'reasoning', text: f.text === undefined ? '' : f.text });
                } else if (c === 'usage') {
                    env.emitUsage(f, 'openai-responses');
                } else if (c === 'incompleteDetails') {
                    if (f.reason !== undefined) env.summary('未完成原因', f.reason, 'incomplete');
                }
            },
        },
    };

    // usage 摘要的取值：缺项显示 '?'（别让用户以为"输入 0"）
    function usageText(v) {
        return v === undefined || v === null ? '?' : String(v);
    }

    /**
     * 响应侧解析器（事件处理器）。
     * family —— 族 id；text —— 原文（子收集器靠它切片段，缺省时只出空 IR）。
     */
    function createResponseParser(family, text) {
        const builder = createIRBuilder(family);
        const src = typeof text === 'string' ? text : '';
        const spec = RESPONSE_SPECS[family] || null;

        // 族钩子拿到的环境（与请求侧共用一份实现）
        const env = makeEnv(builder);
        // 响应侧专属：usage 结算（按族的别名取值 input_tokens vs prompt_tokens）
        env.emitUsage = function (fields, fam) {
            const u = FAMILIES[fam] && FAMILIES[fam].usage;
            if (!u) return;
            const input = fields[u.input];
            const output = fields[u.output];
            // 合计 token 单独一条徽标：total 常常 ≠ 输入+输出（缓存命中 /
            // reasoning token 计入 total）→ 混进"输入→输出"会让人读错数据
            const total = u.total ? fields[u.total] : undefined;
            if (input !== undefined || output !== undefined) {
                builder.pushSummary(summaryEntry(
                    'Token', usageText(input) + ' → ' + usageText(output), 'usage'));
            }
            if (total !== undefined) {
                builder.pushSummary(summaryEntry('Token 合计', usageText(total), 'usageTotal'));
            }
            // Anthropic usage 明细（真实抓包里 message_start / message_delta 常见）：
            // 缓存读写 / 思考 token / 服务等级 / 服务端工具请求 —— 全都进摘要卡
            if (fields.cache_read_input_tokens !== undefined) {
                builder.pushSummary(summaryEntry('缓存读取 Token',
                    usageText(fields.cache_read_input_tokens), 'usageCacheRead'));
            }
            if (fields.cache_creation_input_tokens !== undefined) {
                builder.pushSummary(summaryEntry('缓存写入 Token',
                    usageText(fields.cache_creation_input_tokens), 'usageCacheWrite'));
            }
            if (fields.ephemeral_5m_input_tokens !== undefined || fields.ephemeral_1h_input_tokens !== undefined) {
                const parts = [];
                if (fields.ephemeral_5m_input_tokens !== undefined) {
                    parts.push('5m ' + usageText(fields.ephemeral_5m_input_tokens));
                }
                if (fields.ephemeral_1h_input_tokens !== undefined) {
                    parts.push('1h ' + usageText(fields.ephemeral_1h_input_tokens));
                }
                builder.pushSummary(summaryEntry('缓存写入明细', parts.join(' / '), 'usageCacheWrite'));
            }
            if (fields.thinking_tokens !== undefined) {
                builder.pushSummary(summaryEntry('思考 Token',
                    usageText(fields.thinking_tokens), 'usageThinking'));
            }
            if (fields.service_tier !== undefined) {
                builder.pushSummary(summaryEntry('服务等级', String(fields.service_tier), 'serviceTier'));
            }
            if (fields.web_search_requests !== undefined) {
                builder.pushSummary(summaryEntry('Web 搜索请求',
                    usageText(fields.web_search_requests), 'serverToolUse'));
            }
            // OpenAI Chat usage 明细（wsl 抓包里的 DeepSeek/newAPI 形态）：缓存命中/未命中、
            // 推理 token、文本输入/输出 token、图片输入 token —— 同 Anthropic 明细一并成徽标
            if (fields.prompt_cached_tokens !== undefined || fields.prompt_cache_hit_tokens !== undefined) {
                const cached = fields.prompt_cached_tokens !== undefined
                    ? fields.prompt_cached_tokens : fields.prompt_cache_hit_tokens;
                builder.pushSummary(summaryEntry('缓存命中 Token', usageText(cached), 'usageCacheRead'));
            }
            if (fields.prompt_cache_miss_tokens !== undefined) {
                builder.pushSummary(summaryEntry('缓存未命中 Token',
                    usageText(fields.prompt_cache_miss_tokens), 'usageCacheMiss'));
            }
            if (fields.reasoning_tokens !== undefined) {
                builder.pushSummary(summaryEntry('推理 Token',
                    usageText(fields.reasoning_tokens), 'usageThinking'));
            }
            if (fields.completion_text_tokens !== undefined) {
                builder.pushSummary(summaryEntry('文本输出 Token',
                    usageText(fields.completion_text_tokens), 'usageText'));
            }
            if (fields.prompt_text_tokens !== undefined) {
                builder.pushSummary(summaryEntry('文本输入 Token',
                    usageText(fields.prompt_text_tokens), 'usageText'));
            }
            if (fields.prompt_image_tokens !== undefined) {
                builder.pushSummary(summaryEntry('图片输入 Token',
                    usageText(fields.prompt_image_tokens), 'usageImage'));
            }
        };

        const engine = createEventEngine(text, spec, builder, env);

        if (!spec) builder.notice('未知协议族：' + (family === undefined || family === null ? '(空)' : family));

        function finish(truncatedFlag) {
            const unclosed = engine.finishCore();
            if (spec && !engine.sawRoot()) builder.notice(src ? '未解析出 JSON 对象' : '响应体为空');
            return builder.finish(!!truncatedFlag || unclosed);
        }

        return {
            handle: engine.handle,
            finish: finish,
            notice: function (msg) { builder.notice(msg); },
        };
    }

    /**
     * 响应规范对象 → IR（便捷封装：跑扫描器，把事件喂给解析器）。
     *
     * text 可以是响应体原文，也可以是**该族的规范对象**（如 SSE 组装结果）——
     * 两者同形，对象形态先序列化再走同一条路径。
     */
    function parseResponseFamily(family, text) {
        let src = text;
        if (src && typeof src === 'object') {
            try { src = JSON.stringify(src); } catch (e) { src = ''; }
        }
        const parser = createResponseParser(family, src);
        if (!scan) {
            parser.notice('JSON 扫描器不可用');
            return parser.finish(false);
        }
        if (typeof src !== 'string' || !src) {
            return parser.finish(false);
        }
        const it = scan(src);
        let step = it.next();
        while (!step.done) {
            parser.handle(step.value);
            step = it.next();
        }
        const status = step.value; // 生成器正常结束时的返回值：{ truncated }
        return parser.finish(!!(status && status.truncated));
    }

    /**
     * 族判据命中矩阵（测试钩子）：返回三族各自的证据命中情况。
     *
     * 用途：回归断言"三族判据互不重叠"。今天三族的判据两两不撞——任何一条新判据
     * 撞上另一族的判据，detectFamily 就会从"判不出（null，不猜）"变成"猜一个族
     * （猜错）"，usage 别名与段落类型全错——正是本特性要消灭的错误类。
     */
    function detectEvidence(text) {
        if (!scan || typeof text !== 'string' || !text) {
            return { 'openai-responses': false, anthropic: false, 'openai-chat': false };
        }
        const shape = extractShape(text);
        return {
            'openai-responses': hasResponsesEvidence(shape),
            anthropic: hasAnthropicEvidence(shape),
            'openai-chat': hasChatEvidence(shape),
        };
    }

    /**
     * 三族的**静态**判据集合（顶层键 + 内容块类型）：供回归断言判据键两两不重叠。
     * 结构类判据（tools[].function vs tools[].input_schema、object/type 取值等）
     * 由 detectEvidence 的命中矩阵覆盖。
     */
    function familyDiscriminators() {
        return {
            anthropic: { topKeys: TOP_KEYS_ANTHROPIC.slice(), blockTypes: Array.from(ANTHROPIC_BLOCK_TYPES) },
            'openai-chat': { topKeys: TOP_KEYS_CHAT.slice(), blockTypes: [] },
            'openai-responses': { topKeys: ['input', 'instructions'], blockTypes: [] },
        };
    }

    return {
        FAMILIES, detectFamily, detectFamilyForSide, detectEvidence, familyDiscriminators,
        createIRBuilder, createRequestParser, parseRequestFamily,
        createResponseParser, parseResponseFamily,
    };
});
