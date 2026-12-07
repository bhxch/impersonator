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
    function summaryEntry(label, value, kind) {
        return { label: label, value: value, kind: kind };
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
                        ir.notices.push('消息块超过 ' + IR_BLOCK_LIMIT + ' 条，后续不再展开');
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
                        ir.notices.push('段落超过 ' + IR_SEGMENT_LIMIT + ' 个，后续不再展开');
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
                        ir.notices.push('段落超过 ' + IR_SEGMENT_LIMIT + ' 个，后续不再展开');
                    }
                    return -1;
                }
                const take = segs.length > room ? segs.slice(0, room) : segs;
                if (take.length < segs.length && !segmentOverflow) {
                    segmentOverflow = true;
                    ir.notices.push('段落超过 ' + IR_SEGMENT_LIMIT + ' 个，后续不再展开');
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

    // ---- 上下文 → 期望的容器形态（类型不对时告警，别让用户对着空时间线发呆）----
    const CTX_SHAPE = {
        messagesArray: { label: 'messages', kind: 'array' },
        toolsArray: { label: 'tools', kind: 'array' },
        inputArray: { label: 'input', kind: 'array' },
        contentArray: { label: 'content', kind: 'array' },
        toolCallsArray: { label: 'tool_calls', kind: 'array' },
        systemBlocks: { label: 'system', kind: 'array' },
        summaryArray: { label: 'summary', kind: 'array' },
        message: { label: 'messages[] 项', kind: 'object' },
        inputItem: { label: 'input[] 项', kind: 'object' },
        contentBlock: { label: 'content[] 项', kind: 'object' },
        systemBlock: { label: 'system[] 项', kind: 'object' },
        tool: { label: 'tools[] 项', kind: 'object' },
        toolCall: { label: 'tool_calls[] 项', kind: 'object' },
        functionObj: { label: 'function', kind: 'object' },
        sourceObj: { label: 'source', kind: 'object' },
        imageUrlObj: { label: 'image_url', kind: 'object' },
        summaryBlock: { label: 'summary[] 项', kind: 'object' },
    };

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
                    case 'contentBlock':
                        return ['type', 'text', 'thinking', 'id', 'name', 'tool_use_id'];
                    case 'systemBlock': return ['type', 'text'];
                    case 'sourceObj': return ['media_type', 'type', 'url'];
                    case 'tool': return ['name', 'description'];
                    default: return [];
                }
            },
            blobKeys: function (c) {
                switch (c) {
                    case 'contentBlock':
                        return {
                            input: { name: 'input', parseString: true },
                            content: { name: 'content', parseString: false },
                        };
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
                    env.emitSegment(frame, { kind: 'text', text: f.text === undefined ? '' : f.text });
                } else if (c === 'tool') {
                    env.pushTool({
                        name: f.name === undefined ? '' : f.name,
                        description: f.description === undefined ? '' : f.description,
                        schema: b.schema === undefined ? null : b.schema,
                    });
                }
            },
        },

        'openai-chat': {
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
                    case 'message':
                        if (key === 'content') return 'contentArray';
                        if (key === 'tool_calls') return 'toolCallsArray';
                        return null;
                    case 'contentArray': return 'contentBlock';
                    case 'toolCallsArray': return 'toolCall';
                    case 'toolCall': return key === 'function' ? 'functionObj' : null;
                    case 'toolsArray': return 'tool';
                    case 'tool': return key === 'function' ? 'functionObj' : null;
                    case 'contentBlock': return key === 'image_url' ? 'imageUrlObj' : null;
                    default: return null;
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
                    case 'inputItem':
                        if (key === 'content') return 'contentArray';
                        if (key === 'summary') return 'summaryArray';
                        return null;
                    case 'contentArray': return 'contentBlock';
                    case 'summaryArray': return 'summaryBlock';
                    case 'toolsArray': return 'tool';
                    default: return null;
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
        switch (f.type) {
            case 'text':
                return { kind: 'text', text: f.text === undefined ? '' : f.text };
            case 'thinking':
                return { kind: 'thinking', text: f.thinking === undefined ? '' : f.thinking };
            case 'redacted_thinking':
                env.notice('思考块已被上游脱敏（redacted_thinking）', frame.path);
                return { kind: 'thinking', text: '' };
            case 'tool_use':
                return {
                    kind: 'tool_use',
                    name: f.name === undefined ? '' : f.name,
                    toolUseId: f.id === undefined ? '' : f.id,
                    input: b.input === undefined ? null : b.input,
                };
            case 'tool_result':
                return {
                    kind: 'tool_result',
                    toolUseId: f.tool_use_id === undefined ? '' : f.tool_use_id,
                    content: flattenContent(b.content),
                };
            case 'image':
                // 只记类型与来源，不渲染二进制：media_type（image/png）或来源形态（url/base64）
                // + 来源 URL（data URL 可能很长，只留前缀）
                return {
                    kind: 'image',
                    name: f.media_type || f.sourceType || '',
                    url: f.url === undefined ? '' : clipText(f.url, 200),
                };
            default:
                env.notice('未知内容块类型：' + (f.type === undefined ? '(缺 type)' : f.type), frame.path);
                return null;
        }
    }

    /**
     * 请求侧解析器（事件处理器）。
     * family —— 族 id；text —— 原文（子收集器靠它切片段，缺省时只出空 IR）。
     */
    function createRequestParser(family, text) {
        const builder = createIRBuilder(family);
        const src = typeof text === 'string' ? text : '';
        const spec = REQUEST_SPECS[family] || null;
        const stack = [];            // JSON 容器栈
        const systemBlocks = [];     // 顶层 system/instructions 的块（提到消息之前）
        let sawRoot = false;         // 是否见到顶层 JSON 对象
        let merged = false;          // system 块是否已并入（finish 幂等）
        let blobNoticeShown = false; // "未提供原文"告警只报一次

        if (!spec) builder.notice('未知协议族：' + (family === undefined || family === null ? '(空)' : family));

        // 族钩子拿到的环境（引擎能力都收在这里）
        const env = {
            summary: function (label, value, kind) {
                builder.pushSummary(summaryEntry(label, value, kind));
            },
            notice: function (msg, path) {
                builder.notice(path && path.length ? msg + '（' + formatPath(path) + '）' : msg);
            },
            isParam: function (key) {
                const f = FAMILIES[family];
                return !!(f && f.request && f.request.params.indexOf(key) >= 0);
            },
            emitSegment: function (frame, seg) {
                if (!seg) return;
                if (frame.sysIdx >= 0) {
                    builder.pushSegmentTo(systemBlocks[frame.sysIdx], seg);
                    return;
                }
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
            pushSystemText: function (text2) {
                systemBlocks.push({
                    role: 'system',
                    segments: [{ kind: 'text', text: text2 }],
                    meta: {},
                });
            },
            pushUserText: function (text2) {
                builder.pushBlock({
                    role: 'user',
                    segments: [{ kind: 'text', text: text2 }],
                    meta: {},
                });
            },
        };

        // 容器打开：定上下文、建块
        function openContainer(frame, ev, parent) {
            frame.blockIdx = parent ? parent.blockIdx : -1;
            frame.sysIdx = parent ? parent.sysIdx : -1;
            if (!parent) {
                frame.ctx = 'root';
                if (frame.kind === 'object') sawRoot = true;
                return;
            }
            const pctx = parent.ctx;
            if (pctx === null) { frame.ctx = null; return; }
            const key = parent.kind === 'object' ? parent.pendingKey : null;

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
            if (c === 'message' || c === 'inputItem') {
                frame.blockIdx = builder.pushBlock({ role: 'unknown', segments: [], meta: {} });
                frame.msgRec = frame.rec; // 内容块要往这条消息的记录里并（role=tool 形态）
            } else if (c === 'contentArray' && frame.msgRec) {
                // 记下内容数组在块里的起始位置：role 迟到时把待定文本放回这里（保序）
                const b = builder.ir.blocks[frame.blockIdx];
                frame.msgRec.pendingAt = b ? b.segments.length : 0;
            } else if (c === 'systemBlocks') {
                systemBlocks.push({ role: 'system', segments: [], meta: {} });
                frame.sysIdx = systemBlocks.length - 1;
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
                    // 没有原文 → 切不出参数值：落 null（**不是空串**）+ 告警（同 blob 口径）
                    env.summary(frame.blob.name, null, 'param');
                    if (!blobNoticeShown) {
                        blobNoticeShown = true;
                        env.notice('未提供原文，嵌套对象无法解析', frame.path);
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
                    const ok = shape === 'arrayOrString' && ev.type === 'string';
                    if (!ok) {
                        env.notice(key + ' 应为' + (shape === 'array' ? '数组' : '数组或字符串'), frame.path);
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
                if (!parent) path = [];
                else if (parent.kind === 'object') {
                    path = parent.path.concat(parent.pendingKey === null ? '' : parent.pendingKey);
                } else {
                    path = parent.path.concat(parent.index);
                }
                if (parent && parent.kind === 'array') parent.index++;
                const frame = {
                    kind: type === 'beginObject' ? 'object' : 'array',
                    path: path,
                    pendingKey: null,
                    index: 0,
                    ctx: null,
                    rec: { fields: {}, blobs: {} },
                    blockIdx: -1,
                    sysIdx: -1,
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

        function finish(truncatedFlag) {
            // truncated 的两个口径：
            //   ① 结构没闭合（栈未清空）—— 两条路径一致；
            //   ② "结构闭合但语法坏"（尾逗号、缺冒号……）—— 由**扫描器**裁决，
            //      parseRequestFamily 用扫描器给的 truncated；手工喂事件的流式路径
            //      看不到这一层，只判栈未清空。
            const unclosed = stack.length > 0;
            // 截断收尾：未闭合的容器按"尽力而为"落地 —— 已扫到的字段照样成段
            // （否则最后一条 tool_use 会因为它的 input 没闭合而整段丢失）。
            while (stack.length) {
                const frame = stack.pop();
                closeFrame(frame, src.length, false);
            }
            if (spec && !sawRoot) builder.notice(src ? '未解析出 JSON 对象' : '请求体为空');
            if (!merged && systemBlocks.length) {
                merged = true;
                builder.ir.blocks = systemBlocks.concat(builder.ir.blocks);
            }
            return builder.finish(!!truncatedFlag || unclosed);
        }

        return {
            handle: handle,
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

    return {
        FAMILIES, detectFamily, detectFamilyForSide,
        createIRBuilder, createRequestParser, parseRequestFamily,
    };
});
