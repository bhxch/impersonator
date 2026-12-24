// sse-assemble.js —— SSE 事件解析与三族组装（浏览器/node 双端共享模块）
//
// 本文件在 node 侧被 require、在浏览器侧经 /_admin/viewer/sse-assemble.js 加载，
// 两侧共用同一份实现（避免"两份解析逻辑漂移"）。
//
// 职责：
//   ① parseSseEvents —— SSE 文本 → 事件数组（按空行分块，收 event:/data: 字段）；
//   ② assembleSse —— 事件流 → 该族的规范对象（Anthropic message /
//      chat.completion / response）。
//
// 组装结果与官方 SDK 收到的**非流式**响应同构，正是响应侧族解析器
// （families.js 的 parseResponseFamily）的输入 —— 流式与非流式因此共用同一套
// 族渲染器，不必做两套。
//
// 族识别只看**事件结构**，不看声明：认不出就返回 null（页面降级为事件列表），
// 绝不硬套某一族。
//
// 约束：不依赖任何 node 内建模块、不触碰 DOM。

(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.ViewerSse = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // Chat 流的结束标记（[DONE] 不是合法 JSON，parse 后为 null）
    const DONE = '[DONE]';

    // ---- 工具函数 ----

    /** JSON.parse 的安全包装：解析失败返回 null。 */
    function safeParse(text) {
        if (!text) return null;
        try {
            return JSON.parse(text);
        } catch (e) {
            return null;
        }
    }

    /** 只在值非 undefined 时写入（避免结果对象里出现一堆 undefined 字段）。 */
    function setIfDefined(target, key, value) {
        if (value !== undefined) target[key] = value;
    }

    /** 浅拷贝（null/undefined 返回空对象）。 */
    function shallowCopy(obj) {
        return obj && typeof obj === 'object' ? Object.assign({}, obj) : {};
    }

    /** 事件的可读名字：event: 字段 > data.type > data.object。 */
    function describeEvent(ev) {
        if (ev.event) return ev.event;
        const j = ev.json;
        if (j && typeof j.type === 'string') return j.type;
        if (j && typeof j.object === 'string') return j.object;
        return '未知事件';
    }

    /** 记一条"未纳入组装"的说明（事件不丢弃，只登记）。 */
    function pushWarning(warnings, index, ev, detail) {
        warnings.push(detail
            ? `第 ${index + 1} 个事件（${describeEvent(ev)}）：${detail}`
            : `第 ${index + 1} 个事件（${describeEvent(ev)}）未纳入组装`);
    }

    // ---- 事件解析 ----

    /**
     * SSE 文本 → 事件数组。
     *
     * 每项：{ event, data, json, raw }
     *   event —— event: 字段值（没有该字段为 null）
     *   data  —— 多行 data 以 \n 连接
     *   json  —— data 的 JSON.parse 结果（解析失败为 null；[DONE] 即为 null）
     *   raw  —— 原始块文本
     *
     * 纯注释块（只有 ':' 开头的行）与空块不算事件。
     */
    function parseSseEvents(text) {
        const events = [];
        if (typeof text !== 'string' || !text) return events;

        // 流首 BOM 会让第一行的字段名认不出（整块被丢）→ 先剥掉
        const src = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;

        // 换行符三种都收（LF / CRLF / CR）
        const lines = src.split(/\r\n|\n|\r/);

        let eventName = null;   // event: 字段值
        let hasEvent = false;   // 是否出现过 event: 字段
        let dataLines = [];     // 本块的所有 data: 值
        let rawLines = [];      // 本块的原始行
        let hasField = false;   // 本块是否出现过 event:/data: 字段（纯注释块不算事件）

        function flush() {
            if (hasField) {
                const data = dataLines.join('\n');
                events.push({
                    event: hasEvent ? eventName : null,
                    data,
                    json: safeParse(data),
                    raw: rawLines.join('\n'),
                });
            }
            eventName = null;
            hasEvent = false;
            dataLines = [];
            rawLines = [];
            hasField = false;
        }

        for (const line of lines) {
            if (line === '') { flush(); continue; }   // 空行 = 事件分隔
            rawLines.push(line);
            if (line.charAt(0) === ':') continue;     // 注释行（keepalive 之类）

            const colon = line.indexOf(':');
            const field = colon === -1 ? line : line.slice(0, colon);
            let value = colon === -1 ? '' : line.slice(colon + 1);
            if (value.charAt(0) === ' ') value = value.slice(1);   // 只去掉一个可选空格

            if (field === 'event') {
                eventName = value;
                hasEvent = true;
                hasField = true;
            } else if (field === 'data') {
                dataLines.push(value);
                hasField = true;
            }
            // 其余字段（id/retry）忽略
        }
        flush();   // 末尾没有空行分隔的最后一块也要收

        return events;
    }

    // ---- 族识别（只看事件结构）----

    /**
     * choices 数组是否是 Chat 的形状：元素带 delta（流式）或 message（非流式）。
     * 空数组不算 —— 末块那种"只带 usage"的空 choices 另由 usage 别名佐证。
     */
    function choicesLookChat(choices) {
        for (const c of choices) {
            if (!c || typeof c !== 'object') continue;
            if (c.delta !== undefined || c.message !== undefined) return true;
        }
        return false;
    }

    /**
     * 空 choices 末块的佐证：Chat 的 usage 用 prompt_tokens/completion_tokens/
     * total_tokens（Anthropic 与 Responses 用 input_tokens/output_tokens）。
     */
    function usageLooksChat(usage) {
        if (!usage || typeof usage !== 'object') return false;
        return usage.prompt_tokens !== undefined
            || usage.completion_tokens !== undefined
            || usage.total_tokens !== undefined;
    }

    // Anthropic 流式事件名（这套名字是 Anthropic 独有的）
    const ANTHROPIC_EVENTS = new Set([
        'message_start', 'content_block_start', 'content_block_delta',
        'content_block_stop', 'message_delta', 'message_stop',
    ]);

    // ---- "已知但无效"事件集（spec §7.6）----
    //
    // 下列是协议里的真实事件、我们**刻意忽略** → 不计告警。否则真实流上
    // "未纳入组装"角标会常亮（Responses 流恒含 content_part.added /
    // output_text.done，Anthropic 长流恒含 ping）。
    const ANTHROPIC_KNOWN_NOOP = new Set(['ping']);
    const RESPONSES_KNOWN_NOOP = new Set([
        'response.content_part.added', 'response.content_part.done', 'response.output_text.done',
    ]);
    // Anthropic 扩展思考流的真实块类型（保留字段，不算"未识别"）
    const ANTHROPIC_KNOWN_BLOCKS = new Set(['redacted_thinking']);

    /** 事件流 → 族 id；认不出返回 null。 */
    function detectFamily(events) {
        for (const ev of events) {
            if (ev.event && ANTHROPIC_EVENTS.has(ev.event)) return 'anthropic';
            if (ev.json && typeof ev.json.type === 'string' && ANTHROPIC_EVENTS.has(ev.json.type)) return 'anthropic';
        }
        for (const ev of events) {
            const j = ev.json;
            if (!j || !Array.isArray(j.choices)) continue;
            if (choicesLookChat(j.choices)) return 'openai-chat';
            if (j.choices.length === 0 && usageLooksChat(j.usage)) return 'openai-chat';
        }
        for (const ev of events) {
            const j = ev.json;
            if (j && typeof j.type === 'string' && j.type.startsWith('response.')) return 'openai-responses';
        }
        return null;
    }

    // ---- Anthropic 组装 ----

    /**
     * 工具入参增量（input_json_delta）拼出的 JSON 片段串 → 解析成 input。
     * 解析失败则保留原始串（官方 SDK 同样会收到未成形的参数）。
     */
    function settleToolInput(block, rawJson, warnings, index, ev) {
        if (rawJson === undefined || rawJson === '') return;   // 没有入参增量：保持 input 原样
        try {
            block.input = JSON.parse(rawJson);
        } catch (e) {
            block.input = rawJson;
            pushWarning(warnings, index, ev, '工具入参不是合法 JSON，保留原始串');
        }
    }

    /** Anthropic 事件流 → 完整 message 对象。 */
    function assembleAnthropic(events) {
        const warnings = [];
        const skeleton = {};          // message_start.message 骨架
        const blocks = new Map();     // key → { block, seq, evIndex, ev }
        const pending = new Map();    // key → { text, evIndex, ev }（待解析的入参片段串）
        const usageDelta = {};
        let stopReason;
        let stopSequence;
        let seq = 0;
        let anon = 0;
        let lastKey;    // 最近一个 content_block_start 的键（供无 index 的增量归位）

        // 没有 index 的块用独立键空间（'#N'），避免与数字 index 撞键
        function blockKey(index) {
            return typeof index === 'number' ? index : '#' + (anon++);
        }

        // 增量/封块事件用的键：index 缺失时归到最近建起的块
        function resolveKey(index) {
            if (typeof index === 'number') return index;
            if (lastKey !== undefined) return lastKey;
            return blockKey(index);
        }

        function getBlock(key, i, ev) {
            let entry = blocks.get(key);
            if (!entry) {
                entry = { block: {}, seq: seq++, evIndex: i, ev };
                blocks.set(key, entry);
            }
            return entry;
        }

        for (let i = 0; i < events.length; i++) {
            const ev = events[i];
            const j = ev.json;
            if (!j) {
                if (ev.data !== DONE) pushWarning(warnings, i, ev, '数据不是合法 JSON');
                continue;
            }
            const type = typeof j.type === 'string' ? j.type : ev.event;

            switch (type) {
                case 'message_start': {
                    Object.assign(skeleton, shallowCopy(j.message));
                    break;
                }
                case 'content_block_start': {
                    // 起始块自带的字段全部保留（thinking.signature / tool_use.input /
                    // cache_control 等都可能是非空初值 —— 只为已知类型重建字段会静默丢掉它们）
                    const block = shallowCopy(j.content_block);
                    if (block.type === 'text') {
                        if (typeof block.text !== 'string') block.text = '';
                    } else if (block.type === 'thinking') {
                        if (typeof block.thinking !== 'string') block.thinking = '';
                        // signature 初值（抓包里通常为空串，但非空时不得丢）
                        if (typeof block.signature !== 'string') delete block.signature;
                    } else if (block.type === 'tool_use') {
                        block.id = block.id;
                        block.name = block.name;
                        if (block.input === undefined) block.input = {};
                    } else if (!ANTHROPIC_KNOWN_BLOCKS.has(block.type)) {
                        // 未列出的块类型：原样保留，不丢字段
                        pushWarning(warnings, i, ev, '未识别的内容块类型，按原样保留');
                    }
                    const key = blockKey(j.index);
                    lastKey = key;
                    blocks.set(key, { block, seq: seq++, evIndex: i, ev });
                    break;
                }
                case 'content_block_delta': {
                    const key = resolveKey(j.index);
                    const block = getBlock(key, i, ev).block;
                    const d = j.delta && typeof j.delta === 'object' ? j.delta : {};
                    if (d.type === 'text_delta') {
                        if (block.type === undefined) block.type = 'text';
                        block.text = (typeof block.text === 'string' ? block.text : '') + (typeof d.text === 'string' ? d.text : '');
                    } else if (d.type === 'thinking_delta') {
                        if (block.type === undefined) block.type = 'thinking';
                        block.thinking = (typeof block.thinking === 'string' ? block.thinking : '') + (typeof d.thinking === 'string' ? d.thinking : '');
                    } else if (d.type === 'input_json_delta') {
                        const piece = typeof d.partial_json === 'string' ? d.partial_json : '';
                        const cur = pending.get(key);
                        if (cur) {
                            cur.text += piece;
                            cur.evIndex = i;   // 告警指向最后一次入参增量
                            cur.ev = ev;
                        } else {
                            pending.set(key, { text: piece, evIndex: i, ev });
                        }
                    } else if (d.type === 'signature_delta') {
                        block.signature = (typeof block.signature === 'string' ? block.signature : '') + (typeof d.signature === 'string' ? d.signature : '');
                    } else {
                        pushWarning(warnings, i, ev, '未识别的增量类型');
                    }
                    break;
                }
                case 'content_block_stop': {
                    const key = resolveKey(j.index);
                    const entry = blocks.get(key);
                    const p = pending.get(key);
                    if (entry && p) {
                        settleToolInput(entry.block, p.text, warnings, p.evIndex, p.ev);
                        pending.delete(key);   // 结算过就不再重复结算（否则告警重复一条）
                    }
                    break;
                }
                case 'message_delta': {
                    const d = j.delta && typeof j.delta === 'object' ? j.delta : {};
                    if (d.stop_reason !== undefined) stopReason = d.stop_reason;
                    if (d.stop_sequence !== undefined) stopSequence = d.stop_sequence;
                    if (j.usage && typeof j.usage === 'object') Object.assign(usageDelta, j.usage);
                    break;
                }
                case 'message_stop': {
                    break;   // 结束标记
                }
                default: {
                    if (!ANTHROPIC_KNOWN_NOOP.has(type)) pushWarning(warnings, i, ev);
                    break;
                }
            }
        }

        // 封块：没收到 content_block_stop 的块也要把工具入参解析出来
        for (const [key, entry] of blocks) {
            const p = pending.get(key);
            if (p) settleToolInput(entry.block, p.text, warnings, p.evIndex, p.ev);
        }

        const ordered = Array.from(blocks.entries())
            .sort((a, b) => {
                const ia = Number(a[0]);
                const ib = Number(b[0]);
                const na = Number.isFinite(ia) ? ia : Infinity;
                const nb = Number.isFinite(ib) ? ib : Infinity;
                if (na !== nb) return na - nb;
                return a[1].seq - b[1].seq;
            })
            .map((entry) => entry[1].block);

        const result = shallowCopy(skeleton);
        const baseContent = Array.isArray(skeleton.content) ? skeleton.content.slice() : [];
        result.content = baseContent.concat(ordered);
        setIfDefined(result, 'stop_reason', stopReason);
        setIfDefined(result, 'stop_sequence', stopSequence);
        const usage = Object.assign({}, skeleton.usage || {}, usageDelta);
        if (Object.keys(usage).length) result.usage = usage;

        return { result, warnings };
    }

    // ---- OpenAI Chat 组装 ----

    /**
     * Chat 的 delta.content 有两种形态：字符串，或 OpenAI 的 content part 数组。
     * 统一按 part 收集：全是文本 part 时拼成字符串（SDK 的形态），混有非文本 part
     * 时保留数组形态。
     */
    function appendContent(parts, content) {
        if (typeof content === 'string') {
            parts.push({ type: 'text', text: content });
            return;
        }
        if (!Array.isArray(content)) return;
        for (const part of content) {
            if (typeof part === 'string') {
                parts.push({ type: 'text', text: part });
            } else if (part && typeof part === 'object') {
                parts.push(part);
            }
        }
    }

    /**
     * 收集到的 content part → SDK 形态的 content：
     * 纯文本拼成字符串；混有非文本 part 时保留数组形态；
     * 一个 part 都没有时给 null（官方 SDK 在只出 tool_calls 时就是 content: null）。
     */
    function contentToValue(parts) {
        if (!parts.length) return null;
        let allText = true;
        for (const p of parts) {
            if (!p || typeof p.text !== 'string' || (p.type !== undefined && p.type !== 'text')) {
                allText = false;
                break;
            }
        }
        if (allText) {
            let text = '';
            for (const p of parts) text += p.text;
            return text;
        }
        return parts.slice();
    }

    /** OpenAI Chat 事件流 → chat.completion 对象。 */
    function assembleChat(events) {
        const warnings = [];
        const skeleton = {};                 // id / model / created
        const choices = new Map();           // key → { numIndex, seq, role, parts, ... }
        let usage = null;
        let seq = 0;
        const lastChoiceKeys = [];   // 位置 → 上一 chunk 该位置用过的键（无 index 项继承它）

        // 没有 index 的 choice：归到最近一个 choice（与 Anthropic 侧 lastKey 同口径），
        /**
         * choice 的键：
         *   带 index → 用 index；
         *   不带 index → 继承**上一 chunk 同位置** choice 的键（顺序到达的续片归同一条），
         *     没有可继承的才新建独立键（'#位置'）。
         *
         * 不能用"并入最近一个"：同一 chunk 内的多个无 index choice 是**并行**的，
         * 并进同一条会把两路内容搅在一起（合并目标还会随 chunk 内遍历顺序漂移）。
         */
        function choiceKey(index, pos) {
            if (typeof index === 'number') {
                lastChoiceKeys[pos] = index;
                return index;
            }
            if (lastChoiceKeys[pos] !== undefined) return lastChoiceKeys[pos];
            const key = '#' + pos;
            lastChoiceKeys[pos] = key;
            return key;
        }

        function getChoice(index, pos) {
            const key = choiceKey(index, pos);
            let c = choices.get(key);
            if (!c) {
                c = {
                    numIndex: typeof index === 'number' ? index : undefined,
                    seq: seq++,
                    role: undefined, parts: [], reasoning: undefined, refusal: undefined,
                    toolCalls: new Map(), finishReason: undefined, lastToolKeys: [],
                };
                choices.set(key, c);
            }
            return c;
        }

        // 上游真实抓包里出现过同一次响应内两段完整流（第一段 [DONE] 后又来一段，
        // 见 wsl 记录 504/505）：[DONE] 是流结束标记，之后的事件不得再拼进组装结果
        let afterDone = false;
        for (let i = 0; i < events.length; i++) {
            const ev = events[i];
            const j = ev.json;
            if (ev.data === DONE) {
                afterDone = true;
                continue;
            }
            if (afterDone) {
                pushWarning(warnings, i, ev, '[DONE] 之后的事件未纳入组装');
                continue;
            }
            if (!j) {
                pushWarning(warnings, i, ev, '数据不是合法 JSON');
                continue;
            }
            if (j.id !== undefined && skeleton.id === undefined) skeleton.id = j.id;
            if (j.model !== undefined && skeleton.model === undefined) skeleton.model = j.model;
            if (j.created !== undefined && skeleton.created === undefined) skeleton.created = j.created;

            if (Array.isArray(j.choices)) {
                for (let pos = 0; pos < j.choices.length; pos++) {
                    const ch = j.choices[pos];
                    if (!ch || typeof ch !== 'object') continue;
                    const c = getChoice(ch.index, pos);
                    const d = ch.delta && typeof ch.delta === 'object' ? ch.delta : null;
                    const msg = ch.message && typeof ch.message === 'object' ? ch.message : null;
                    const src = d || msg;
                    if (src) {
                        if (src.role !== undefined) c.role = src.role;
                        if (src.content !== undefined) appendContent(c.parts, src.content);
                        if (src.reasoning_content !== undefined) {
                            c.reasoning = (typeof c.reasoning === 'string' ? c.reasoning : '')
                                + (typeof src.reasoning_content === 'string' ? src.reasoning_content : '');
                        }
                        if (src.refusal !== undefined) {
                            c.refusal = (typeof c.refusal === 'string' ? c.refusal : '')
                                + (typeof src.refusal === 'string' ? src.refusal : '');
                        }
                        if (Array.isArray(src.tool_calls)) {
                            for (let tpos = 0; tpos < src.tool_calls.length; tpos++) {
                                const tc = src.tool_calls[tpos];
                                if (!tc || typeof tc !== 'object') continue;
                                // 与 choice 同口径：无 index 的 tool_call 继承上一 chunk 同位置的那一个
                                // （顺序到达的续片归同一条）；同一 chunk 内的并行项各自独立
                                let key;
                                if (typeof tc.index === 'number') {
                                    key = tc.index;
                                    c.lastToolKeys[tpos] = tc.index;
                                } else if (c.lastToolKeys[tpos] !== undefined) {
                                    key = c.lastToolKeys[tpos];
                                } else {
                                    key = '#' + tpos;
                                    c.lastToolKeys[tpos] = key;
                                }
                                let call = c.toolCalls.get(key);
                                if (!call) {
                                    call = {
                                        numIndex: typeof tc.index === 'number' ? tc.index : undefined,
                                        seq: c.toolCalls.size,
                                        id: undefined, type: 'function',
                                        function: { name: '', arguments: '' },
                                    };
                                    c.toolCalls.set(key, call);
                                }
                                if (tc.id !== undefined) call.id = tc.id;
                                if (tc.type !== undefined) call.type = tc.type;
                                if (tc.function && typeof tc.function === 'object') {
                                    // name 只在首个分片出现一次 → 覆盖（官方 SDK 同此口径，
                                    // 不做累加：累加会把并行的两个函数名串成一条）
                                    const name = tc.function.name;
                                    if (typeof name === 'string' && name) call.function.name = name;
                                    // arguments 分片到达 → 累加
                                    if (typeof tc.function.arguments === 'string') {
                                        call.function.arguments += tc.function.arguments;
                                    }
                                }
                            }
                        }
                    }
                    if (ch.finish_reason !== undefined) c.finishReason = ch.finish_reason;
                }
            }
            if (j.usage !== undefined && j.usage !== null) usage = j.usage;
        }

        const orderedChoices = Array.from(choices.values())
            .sort((a, b) => {
                const na = a.numIndex === undefined ? Infinity : a.numIndex;
                const nb = b.numIndex === undefined ? Infinity : b.numIndex;
                if (na !== nb) return na - nb;
                return a.seq - b.seq;
            })
            .map((c, pos) => {
                const message = {};
                setIfDefined(message, 'role', c.role === undefined ? 'assistant' : c.role);
                let content = contentToValue(c.parts);
                // 只出 tool_calls 时官方 SDK 给 content: null（不是空串）
                if (content === '' && c.toolCalls.size) content = null;
                message.content = content;
                setIfDefined(message, 'reasoning_content', c.reasoning);
                setIfDefined(message, 'refusal', c.refusal);
                if (c.toolCalls.size) {
                    message.tool_calls = Array.from(c.toolCalls.values())
                        .sort((a, b) => {
                            const na = a.numIndex === undefined ? Infinity : a.numIndex;
                            const nb = b.numIndex === undefined ? Infinity : b.numIndex;
                            if (na !== nb) return na - nb;
                            return a.seq - b.seq;
                        })
                        .map((call, cpos) => {
                            const out = { index: call.numIndex === undefined ? cpos : call.numIndex, type: call.type };
                            setIfDefined(out, 'id', call.id);
                            out.function = { name: call.function.name, arguments: call.function.arguments };
                            return out;
                        });
                }
                const choice = { index: c.numIndex === undefined ? pos : c.numIndex, message };
                setIfDefined(choice, 'finish_reason', c.finishReason);
                return choice;
            });

        const result = { object: 'chat.completion' };
        setIfDefined(result, 'id', skeleton.id);
        setIfDefined(result, 'model', skeleton.model);
        setIfDefined(result, 'created', skeleton.created);
        result.choices = orderedChoices;
        result.usage = usage === null ? null : usage;

        return { result, warnings };
    }

    // ---- OpenAI Responses 组装 ----

    /** Responses 事件流 → response 对象。 */
    function assembleResponses(events) {
        const warnings = [];
        const items = new Map();        // key → { item, seq }
        const itemIndexById = new Map();// item_id → key
        let skeleton = null;            // response.created / in_progress 的 response 对象
        let completed = null;           // response.completed 的 response 对象（最终态优先）
        let seq = 0;
        let anon = 0;

        function setItem(index, item) {
            // 没有 output_index 的项用独立键空间（'#N'），避免与数字 index 撞键
            const key = typeof index === 'number' ? index : '#' + (anon++);
            const copy = shallowCopy(item);
            // 只有 message 项有 content 字段（function_call 等项在 SDK 里没有）
            if (copy.type === 'message' && !Array.isArray(copy.content)) copy.content = [];
            if (copy.id !== undefined) itemIndexById.set(copy.id, key);
            const prev = items.get(key);
            if (prev) {
                // 补全：最终项没带内容/参数时，保留已增量组装出来的部分
                const prevContent = Array.isArray(prev.item.content) ? prev.item.content : [];
                if ((!Array.isArray(copy.content) || !copy.content.length) && prevContent.length) {
                    copy.content = prevContent;
                }
                if (copy.arguments === undefined && prev.item.arguments !== undefined) {
                    copy.arguments = prev.item.arguments;
                }
            }
            // 覆盖同一项时保留原位置（output_item.done 不该把项挪到末尾）
            items.set(key, { item: copy, seq: prev ? prev.seq : seq++ });
            return copy;
        }

        function findItem(j) {
            if (typeof j.output_index === 'number' && items.has(j.output_index)) {
                return items.get(j.output_index).item;
            }
            if (typeof j.item_id === 'string' && itemIndexById.has(j.item_id)) {
                return items.get(itemIndexById.get(j.item_id)).item;
            }
            return null;
        }

        for (let i = 0; i < events.length; i++) {
            const ev = events[i];
            const j = ev.json;
            if (!j) {
                if (ev.data !== DONE) pushWarning(warnings, i, ev, '数据不是合法 JSON');
                continue;
            }
            const type = typeof j.type === 'string' ? j.type : ev.event;

            switch (type) {
                case 'response.created':
                case 'response.in_progress': {
                    if (j.response && typeof j.response === 'object') skeleton = shallowCopy(j.response);
                    break;
                }
                case 'response.output_item.added': {
                    setItem(j.output_index, j.item && typeof j.item === 'object' ? j.item : {});
                    break;
                }
                case 'response.output_item.done': {
                    // 最终态优先：覆盖同位置的项
                    if (j.item && typeof j.item === 'object') setItem(j.output_index, j.item);
                    break;
                }
                case 'response.output_text.delta': {
                    const item = findItem(j);
                    if (!item) {
                        pushWarning(warnings, i, ev, '找不到对应的输出项');
                        break;
                    }
                    const ci = typeof j.content_index === 'number' ? j.content_index : 0;
                    if (!Array.isArray(item.content)) item.content = [];
                    // 回填前序下标：content[] 不能留空洞（下游直接取 content[0].text 会抛）
                    while (item.content.length < ci) item.content.push({ type: 'output_text', text: '' });
                    let part = item.content[ci];
                    if (!part || typeof part !== 'object') {
                        part = { type: 'output_text', text: '' };
                        item.content[ci] = part;
                    }
                    part.text = (typeof part.text === 'string' ? part.text : '') + (typeof j.delta === 'string' ? j.delta : '');
                    break;
                }
                case 'response.function_call_arguments.delta': {
                    const item = findItem(j);
                    if (!item) {
                        pushWarning(warnings, i, ev, '找不到对应的输出项');
                        break;
                    }
                    item.arguments = (typeof item.arguments === 'string' ? item.arguments : '') + (typeof j.delta === 'string' ? j.delta : '');
                    break;
                }
                case 'response.completed': {
                    if (j.response && typeof j.response === 'object') completed = shallowCopy(j.response);
                    break;
                }
                default: {
                    if (!RESPONSES_KNOWN_NOOP.has(type)) pushWarning(warnings, i, ev);
                    break;
                }
            }
        }

        const ordered = Array.from(items.values())
            .sort((a, b) => a.seq - b.seq)
            .map((entry) => entry.item);

        const result = Object.assign({}, skeleton || {});
        if (completed) Object.assign(result, completed);
        // 最终态优先：response.completed 带出的 output 更完整；它为空时用已组装的结果
        const completedOutput = completed && Array.isArray(completed.output) ? completed.output : null;
        if (completedOutput && completedOutput.length) {
            result.output = completedOutput;
        } else if (ordered.length) {
            result.output = ordered;
        } else if (!Array.isArray(result.output)) {
            result.output = [];
        }

        return { result, warnings };
    }

    // ---- 对外入口 ----

    /**
     * SSE 文本 → 该族的规范对象。
     *
     * 返回 { ok, family, result, reason, truncated, warnings }：
     *   family    —— 认出的族（'anthropic' / 'openai-chat' / 'openai-responses'），
     *                认不出为 null；
     *   result    —— 组装出的规范对象（该族的 message / chat.completion / response）；
     *   reason    —— null / 'unknown-family' / 'parse-error' / 'empty'；
     *   truncated —— 原样透传调用方告知的"该流被截断"标志（截断不是错误，只是标注）；
     *   warnings  —— 未纳入组装的事件说明（事件不丢弃，只登记）。
     */
    function assembleSse(text, opts) {
        const options = opts || {};
        const truncated = !!options.truncated;
        const warnings = [];

        const events = parseSseEvents(text);
        if (!events.length) {
            return { ok: false, family: null, result: null, reason: 'empty', truncated, warnings };
        }

        const family = detectFamily(events);
        if (!family) {
            return { ok: false, family: null, result: null, reason: 'unknown-family', truncated, warnings };
        }

        // 族认出来了但一条合法 JSON 都没有 → 数据不可用
        let hasJson = false;
        for (const ev of events) {
            if (ev.json !== null && ev.json !== undefined) { hasJson = true; break; }
        }
        if (!hasJson) {
            return { ok: false, family, result: null, reason: 'parse-error', truncated, warnings };
        }

        let assembled;
        if (family === 'anthropic') assembled = assembleAnthropic(events);
        else if (family === 'openai-chat') assembled = assembleChat(events);
        else assembled = assembleResponses(events);

        return {
            ok: true,
            family,
            result: assembled.result,
            reason: null,
            truncated,
            warnings: assembled.warnings,
        };
    }

    return { parseSseEvents, assembleSse };
});
