// converters/responses.js — Anthropic ↔ OpenAI Responses 协议转换
const { Transform } = require('stream');
const {
    sanitizeToolName,
    convertThinkingConfig,
    normalizeStrictSchema,
    mapServiceTier,
    formatSSE,
    newMessageId,
    newToolUseId,
    restoreToolName,
    parseArguments,
    buildResponsesAnthropicUsage,
    convertUpstreamErrorToAnthropic,
    errorFromRawPayload
} = require('./shared');

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 系统提示内容 → 纯文本（与 chat.js anthropicSystemText 同口径）。
 */
function systemText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .filter(b => b && b.type === 'text')
            .map(b => (typeof b.text === 'string' ? b.text : ''))
            .join('\n');
    }
    if (content === null || content === undefined) return '';
    return String(content);
}

/**
 * 单个内容块（text / image / document）→ Responses content part；
 * 不支持的块（thinking、未知类型、无效媒体源等）返回 null。
 * `role` 用于 text 块区分 output_text / input_text。
 */
function convertContentBlock(block, role) {
    if (!block || typeof block !== 'object') return null;
    if (block.type === 'text') {
        return {
            type: role === 'assistant' ? 'output_text' : 'input_text',
            text: block.text
        };
    }
    if (block.type === 'image') {
        const source = block.source;
        if (!source || typeof source !== 'object') return null;
        let url;
        if (source.type === 'base64') {
            if (typeof source.media_type !== 'string' || typeof source.data !== 'string') return null;
            url = `data:${source.media_type};base64,${source.data}`;
        } else if (source.type === 'url') {
            if (typeof source.url !== 'string') return null;
            url = source.url;
        } else {
            return null;
        }
        return { type: 'input_image', image_url: url, detail: 'auto' };
    }
    if (block.type === 'document') {
        const source = block.source;
        if (!source || typeof source !== 'object') return null;
        if (source.type === 'text') {
            if (typeof source.data !== 'string') return null;
            return { type: 'input_text', text: source.data };
        }
        if (source.type === 'base64') {
            if (typeof source.media_type !== 'string' || typeof source.data !== 'string') return null;
            return {
                type: 'input_file',
                file_data: `data:${source.media_type};base64,${source.data}`,
                filename: block.title || 'document'
            };
        }
        if (source.type === 'url') {
            if (typeof source.url !== 'string') return null;
            return { type: 'input_file', file_url: source.url };
        }
        return null;
    }
    return null;
}

const MEDIA_BLOCK_TYPES = new Set(['text', 'image', 'document']);

/**
 * tool_result.content → function_call_output.output（字符串或 parts 数组）。
 */
function convertToolResultOutput(block) {
    const content = block.content;
    if (typeof content === 'string') {
        return block.is_error === true ? '[tool_error]\n' + content : content;
    }
    if (!Array.isArray(content)) return '';
    const parts = [];
    for (const part of content) {
        if (typeof part === 'string') {
            parts.push({ type: 'input_text', text: part });
            continue;
        }
        if (!part || typeof part !== 'object') continue;
        if (MEDIA_BLOCK_TYPES.has(part.type)) {
            const converted = convertContentBlock(part, 'user');
            if (converted) parts.push(converted);
            continue;
        }
        if (part.type === 'tool_reference') {
            parts.push({
                type: 'input_text',
                text: '[tool_reference]' + (part.tool_name ? ' ' + part.tool_name : '')
            });
            continue;
        }
        parts.push({ type: 'input_text', text: '[' + (part.type || '内容') + ']' });
    }
    if (block.is_error === true) {
        parts.unshift({ type: 'input_text', text: '[tool_error]' });
    }
    return parts.length > 0 ? parts : '';
}

/**
 * Anthropic messages[] → Responses input[]。
 * 连续内容块累积为 message item；tool_use / tool_result 先 flush 再输出独立 item。
 */
function convertMessagesToInput(messages, ctx) {
    const input = [];
    if (!Array.isArray(messages)) return input;
    for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        const role = msg.role;
        if (typeof role !== 'string' || role === '') continue;
        const content = msg.content;
        if (typeof content === 'string') {
            input.push({ role, content });
            continue;
        }
        if (!Array.isArray(content)) continue;
        let pending = [];
        const flush = () => {
            if (pending.length === 0) return;
            input.push({ role, content: pending });
            pending = [];
        };
        for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'tool_use') {
                flush();
                input.push({
                    type: 'function_call',
                    call_id: block.id,
                    name: typeof block.name === 'string'
                        ? sanitizeToolName(block.name, ctx)
                        : block.name,
                    arguments: JSON.stringify(block.input ?? {})
                });
                continue;
            }
            if (block.type === 'tool_result') {
                flush();
                input.push({
                    type: 'function_call_output',
                    call_id: block.tool_use_id,
                    output: convertToolResultOutput(block)
                });
                continue;
            }
            const part = convertContentBlock(block, role);
            if (part) pending.push(part);
        }
        flush();
    }
    return input;
}

/**
 * Anthropic tools → Responses tools：只保留 name 字符串 + 纯对象 input_schema 的函数工具。
 */
function convertTools(tools, ctx) {
    if (!Array.isArray(tools)) return [];
    const result = [];
    for (const tool of tools) {
        if (!tool || typeof tool !== 'object') continue;
        if (typeof tool.name !== 'string' || !isPlainObject(tool.input_schema)) continue;
        result.push({
            type: 'function',
            name: sanitizeToolName(tool.name, ctx),
            ...(tool.description ? { description: tool.description } : {}),
            parameters: tool.input_schema
        });
    }
    return result;
}

/**
 * Anthropic tool_choice → Responses tool_choice。
 * 对象式 {type:'tool', name} 指向未保留工具时返回 undefined。
 */
function convertToolChoice(toolChoice, ctx, retainedNames) {
    if (!toolChoice) return undefined;
    if (typeof toolChoice === 'string') {
        if (toolChoice === 'auto') return 'auto';
        if (toolChoice === 'any') return 'required';
        if (toolChoice === 'none') return 'none';
        return undefined;
    }
    if (typeof toolChoice !== 'object' || Array.isArray(toolChoice)) return undefined;
    if (toolChoice.type === 'auto') return 'auto';
    if (toolChoice.type === 'any') return 'required';
    if (toolChoice.type === 'none') return 'none';
    if (toolChoice.type === 'tool' && typeof toolChoice.name === 'string') {
        const name = sanitizeToolName(toolChoice.name, ctx);
        return retainedNames.has(name) ? { type: 'function', name } : undefined;
    }
    return undefined;
}

/**
 * Convert a full Anthropic API request body to OpenAI Responses format.
 * 白名单构造：未列出的 Anthropic 字段全部丢弃。
 */
function convertAnthropicToResponsesRequest(anthropicBody, ctx) {
    const body = anthropicBody && typeof anthropicBody === 'object' ? anthropicBody : {};

    const result = {
        model: body.model,
        input: convertMessagesToInput(body.messages, ctx)
    };

    const instructions = systemText(body.system);
    if (instructions) result.instructions = instructions;

    // tools / tool_choice / parallel_tool_calls 仅在最终有有效函数工具时下发
    const tools = convertTools(body.tools, ctx);
    if (tools.length > 0) {
        result.tools = tools;
        const retainedNames = new Set(tools.map(t => t.name));
        const toolChoice = convertToolChoice(body.tool_choice, ctx, retainedNames);
        if (toolChoice) result.tool_choice = toolChoice;
        const rawChoice = body.tool_choice;
        if (rawChoice && typeof rawChoice === 'object'
                && rawChoice.disable_parallel_tool_use === true
                && toolChoice !== 'none') {
            result.parallel_tool_calls = false;
        }
    }

    if (typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens)) {
        result.max_output_tokens = body.max_tokens;
    }
    if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) {
        result.temperature = body.temperature;
    }
    if (typeof body.top_p === 'number' && Number.isFinite(body.top_p)) {
        result.top_p = body.top_p;
    }
    if (typeof body.stream === 'boolean') {
        result.stream = body.stream;
    }

    // Responses 不存储响应（§用户自定 2）
    result.store = false;

    // thinking → reasoning（adaptive 取 output_config.effort，enabled 按 budget 分档）
    if (body.thinking) {
        const effort = convertThinkingConfig(body.thinking, body.output_config);
        if (effort) result.reasoning = { effort, summary: 'detailed' };
    }

    // structured outputs：output_format 优先于 output_config.format
    let outputFormat = body.output_format;
    if (!outputFormat || typeof outputFormat !== 'object' || Array.isArray(outputFormat)
            || Object.keys(outputFormat).length === 0) {
        outputFormat = body.output_config && typeof body.output_config === 'object'
            ? body.output_config.format : undefined;
    }
    if (outputFormat && typeof outputFormat === 'object' && outputFormat.type === 'json_schema'
            && isPlainObject(outputFormat.schema)
            && Object.keys(outputFormat.schema).length > 0) {
        const schema = JSON.parse(JSON.stringify(outputFormat.schema));
        normalizeStrictSchema(schema);
        result.text = {
            format: {
                type: 'json_schema',
                name: 'structured_output',
                schema,
                strict: true
            }
        };
    }

    // metadata.user_id → user（与 Chat 同口径；其余 metadata 字段不转发）
    if (body.metadata && typeof body.metadata === 'object'
            && typeof body.metadata.user_id === 'string') {
        result.user = body.metadata.user_id;
    }

    const serviceTier = mapServiceTier(body.service_tier);
    if (serviceTier) result.service_tier = serviceTier;

    return result;
}

/**
 * reasoning item 文本：优先 content[].text 拼接，为空则退回 summary[].text，`\n` 连接。
 */
function reasoningItemText(item) {
    const join = parts => {
        if (!Array.isArray(parts)) return '';
        return parts
            .filter(p => p && typeof p === 'object' && typeof p.text === 'string')
            .map(p => p.text)
            .join('\n');
    };
    return join(item.content) || join(item.summary);
}

/**
 * Responses status / incomplete_details → Anthropic stop_reason。
 * completed 或 status 缺失时按是否产出 tool_use 判定；其它状态兜底 end_turn。
 */
function mapResponsesStopReason(resp, hasToolUse) {
    const status = resp.status;
    if (status === undefined || status === null || status === 'completed') {
        return hasToolUse ? 'tool_use' : 'end_turn';
    }
    if (status === 'incomplete') {
        const reason = resp.incomplete_details?.reason;
        if (reason === 'max_output_tokens') return 'max_tokens';
        if (reason === 'content_filter') return 'refusal';
    }
    return 'end_turn';
}

/**
 * Convert an OpenAI Responses non-streaming response to Anthropic format.
 * `model` 可选：覆盖响应中的模型名（responseModel=requested 时传客户端请求名），
 * 缺省透传 resp.model。
 * `ctx` 可选：携带请求侧记录的工具名映射（ctx.toolNameMap），用于还原清洗后的工具原名。
 */
function convertResponsesToAnthropicResponse(resp, model, ctx) {
    const r = isPlainObject(resp) ? resp : {};
    const output = Array.isArray(r.output) ? r.output : [];
    const content = [];
    let hasToolUse = false;

    for (const item of output) {
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'reasoning') {
            const thinking = reasoningItemText(item);
            if (thinking) {
                // Anthropic thinking 块必须带 signature；上游 Responses 无签名，补空串
                content.push({ type: 'thinking', thinking, signature: '' });
            }
            continue;
        }
        if (item.type === 'message') {
            const parts = Array.isArray(item.content) ? item.content : [];
            for (const part of parts) {
                if (!part || typeof part !== 'object') continue;
                if (part.type === 'output_text') {
                    content.push({
                        type: 'text',
                        text: typeof part.text === 'string' ? part.text : ''
                    });
                } else if (part.type === 'refusal') {
                    content.push({ type: 'text', text: part.refusal ?? part.text ?? '' });
                }
            }
            continue;
        }
        if (item.type === 'function_call') {
            content.push({
                type: 'tool_use',
                id: item.call_id || item.id || newToolUseId(),
                name: restoreToolName(item.name || '', ctx),
                input: parseArguments(item.arguments)
            });
            hasToolUse = true;
        }
    }

    // Anthropic content 不可为空：无正文无工具时补空 text 块
    if (content.length === 0) {
        content.push({ type: 'text', text: '' });
    }

    return {
        id: newMessageId(),
        type: 'message',
        role: 'assistant',
        content,
        model: model || r.model,
        stop_reason: mapResponsesStopReason(r, hasToolUse),
        stop_sequence: null,
        usage: buildResponsesAnthropicUsage(r.usage)
    };
}

const EMPTY_BUF = Buffer.alloc(0);

/**
 * reasoning item 的流式文本：优先 content[].text（`\n` 连接），
 * 否则 summary[].text（多段 summary 以 `\n\n` 连接）。
 */
function streamReasoningText(item) {
    const joinParts = (parts, sep) => {
        if (!Array.isArray(parts)) return '';
        return parts
            .filter(p => isPlainObject(p) && typeof p.text === 'string')
            .map(p => p.text)
            .join(sep);
    };
    return joinParts(item.content, '\n') || joinParts(item.summary, '\n\n');
}

/**
 * 在 Buffer 中查找下一个 SSE 帧边界（`\n\n` 或 `\r\n\r\n` / `\r?\n\r?\n`）。
 * 返回块结束字节偏移 blockEnd（不含分隔符）与下一帧起始偏移 next；
 * 尚无完整分隔符时返回 null。按字节扫描，UTF-8 多字节与分隔符跨 chunk 都安全。
 */
function findSSEFrameEnd(buf, start) {
    for (let i = start; i < buf.length; i++) {
        if (buf[i] !== 0x0a) continue; // \n
        if (i + 1 < buf.length && buf[i + 1] === 0x0a) {
            const blockEnd = i > start && buf[i - 1] === 0x0d ? i - 1 : i;
            return { blockEnd, next: i + 2 };
        }
        if (i + 2 < buf.length && buf[i + 1] === 0x0d && buf[i + 2] === 0x0a) {
            const blockEnd = i > start && buf[i - 1] === 0x0d ? i - 1 : i;
            return { blockEnd, next: i + 3 };
        }
    }
    return null;
}

const REASONING_SUMMARY_DONE_TYPES = new Set([
    'response.reasoning_summary_text.done',
    'response.reasoning_summary_part.done'
]);

/**
 * Create a Transform stream that converts OpenAI Responses SSE chunks to
 * Anthropic SSE events.
 *
 * Uses Buffer-based accumulation to correctly handle UTF-8 multi-byte characters
 * split across chunk boundaries; frames are split on `\n\n` / `\r\n\r\n`.
 *
 * `model`: 固定写到 message_start 的模型名；传 null 则跟随上游事件中的响应模型名。
 * `ctx` 可选：携带请求侧记录的工具名映射（ctx.toolNameMap），用于还原清洗后的工具原名。
 */
function createAnthropicResponsesStreamTransformer(model, inputTokens, ctx) {
    const msgId = newMessageId();
    let sentStart = false;
    let streamDone = false;
    let upstreamModel = null;
    let upstreamUsage = null;
    let finalResponse = null;
    let sawToolUse = false;
    let nextIndex = 0;
    let tail = EMPTY_BUF;
    let scanResume = 0;

    // 内容块记录按 item 维护：item_id 优先，缺失退回 output_index，两者皆缺退化单块。
    // 同一 item 的多个 content part 以 (item_key, content_index) 细分 text 块；
    // reasoning / function_call 每个 item 各只有一个块。
    const itemsById = new Map();
    const itemsByOutputIndex = new Map();
    const allRecords = [];
    let singleRec = null;
    const blocks = new Map();
    const openBlocks = new Set();
    const blocksByIndex = new Map();

    function captureModel(json) {
        if (model != null || upstreamModel) return;
        const resp = isPlainObject(json.response) ? json.response : null;
        const name = (resp && typeof resp.model === 'string' && resp.model)
            || (typeof json.model === 'string' && json.model);
        if (name) upstreamModel = name;
    }

    function recordUsage(json) {
        const resp = isPlainObject(json.response) ? json.response : null;
        if (resp && isPlainObject(resp.usage)) upstreamUsage = resp.usage;
        else if (isPlainObject(json.usage)) upstreamUsage = json.usage;
    }

    function ensureStart(stream) {
        if (sentStart) return;
        sentStart = true;
        stream.push(formatSSE('message_start', {
            type: 'message_start',
            message: {
                id: msgId,
                type: 'message',
                role: 'assistant',
                content: [],
                model: model != null ? model : (upstreamModel || 'unknown'),
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: inputTokens || 0, output_tokens: 1 }
            }
        }));
    }

    const KIND_HINTS = new Set(['message', 'reasoning', 'function_call']);

    function normalizeKind(kind) {
        return KIND_HINTS.has(kind) ? kind : null;
    }

    function kindFromEvent(event) {
        const eventItem = isPlainObject(event.item) ? event.item : null;
        const itemKind = eventItem ? normalizeKind(eventItem.type) : null;
        if (itemKind) return itemKind;
        const type = typeof event.type === 'string' ? event.type : '';
        if (type.includes('function_call_arguments')) return 'function_call';
        if (type.includes('reasoning')) return 'reasoning';
        if (type.includes('output_text') || type.includes('refusal') || type.includes('content_part')) {
            return 'message';
        }
        return null;
    }

    // 认领退化/仅绑定单维度的记录：带 id/index 的事件按未绑定维度匹配，
    // 避免简化网关先发无信封 delta 再发带 id/index 的 completed/done 时另起新块重复输出
    function findClaimableRecord(itemId, outIdx, kind, allowDoneClaim) {
        if (itemId === null && outIdx === null) {
            if (singleRec) return singleRec;
            if (kind) {
                const candidates = allRecords.filter(rec =>
                    !rec.done && rec.type === kind
                    && (rec.blockKeys.size === 0 || rec.envelopeClaimed));
                if (candidates.length === 1) {
                    // 记住该记录已被无信封事件认领：首条 delta 开块后后续无信封增量仍归属同一 item
                    candidates[0].envelopeClaimed = true;
                    return candidates[0];
                }
            }
            return null;
        }
        const compatible = rec => {
            if (itemId !== null && rec.itemId !== null && rec.itemId !== itemId) return false;
            if (outIdx !== null && rec.outputIndex !== null && rec.outputIndex !== outIdx) return false;
            return true;
        };
        if (singleRec && compatible(singleRec) && (!singleRec.done || allowDoneClaim)) return singleRec;
        const sharesDimension = rec =>
            (itemId !== null && rec.itemId === itemId)
            || (outIdx !== null && rec.outputIndex === outIdx);
        for (const rec of allRecords) {
            if (rec === singleRec || !compatible(rec)) continue;
            if (sharesDimension(rec) || !rec.done || allowDoneClaim) return rec;
        }
        return null;
    }

    function resolveItem(event, { create = true, kind = null, allowDoneClaim = false } = {}) {
        const eventItem = isPlainObject(event.item) ? event.item : null;
        const itemId = (typeof event.item_id === 'string' && event.item_id)
            || (eventItem && typeof eventItem.id === 'string' && eventItem.id)
            || null;
        const outIdx = typeof event.output_index === 'number' ? event.output_index : null;
        const kindHint = normalizeKind(kind) || kindFromEvent(event);

        let rec = null;
        if (itemId) rec = itemsById.get(itemId) || null;
        if (!rec && outIdx !== null) rec = itemsByOutputIndex.get(outIdx) || null;
        if (!rec) rec = findClaimableRecord(itemId, outIdx, kindHint, allowDoneClaim);
        if (!rec && !create) return null;
        if (!rec) {
            const key = itemId ? 'id:' + itemId
                : outIdx !== null ? 'idx:' + outIdx : 'single';
            rec = {
                key,
                itemId: null,
                outputIndex: null,
                type: null,
                callId: null,
                name: null,
                added: false,
                done: false,
                envelopeClaimed: false,
                blockKeys: new Set(),
                pendingArgs: '',
                summaryEmitted: new Map(),
                lastSummaryIndex: null,
                reasoningTextEmitted: new Map(),
                lastReasoningTextIndex: null
            };
            allRecords.push(rec);
            if (key === 'single') singleRec = rec;
        }
        if (itemId && !rec.itemId) rec.itemId = itemId;
        if (outIdx !== null && rec.outputIndex === null) rec.outputIndex = outIdx;
        if (itemId && !itemsById.has(itemId)) itemsById.set(itemId, rec);
        if (outIdx !== null && !itemsByOutputIndex.has(outIdx)) itemsByOutputIndex.set(outIdx, rec);
        return rec;
    }

    function mergeItemMeta(rec, item) {
        if (!isPlainObject(item)) return;
        if (typeof item.id === 'string' && item.id) {
            if (!rec.itemId) rec.itemId = item.id;
            if (!itemsById.has(item.id)) itemsById.set(item.id, rec);
        }
        if (typeof item.type === 'string' && item.type) rec.type = item.type;
        if (typeof item.call_id === 'string' && item.call_id) {
            if (!rec.callId) rec.callId = item.call_id;
            if (!itemsById.has(item.call_id)) itemsById.set(item.call_id, rec);
        }
        if (typeof item.name === 'string' && rec.name == null) rec.name = item.name;
    }

    function createBlock(key, rec, kind) {
        const block = {
            key,
            itemKey: rec.key,
            kind,
            index: null,
            opened: false,
            closed: false,
            emittedText: '',
            emittedArgs: '',
            toolId: null,
            toolName: null
        };
        blocks.set(key, block);
        rec.blockKeys.add(key);
        return block;
    }

    function ensureTextBlock(rec, contentIndex) {
        const key = `text:${rec.key}:${contentIndex}`;
        return blocks.get(key) || createBlock(key, rec, 'text');
    }

    function ensureThinkingBlock(rec) {
        const key = 'thinking:' + rec.key;
        return blocks.get(key) || createBlock(key, rec, 'thinking');
    }

    function ensureToolBlock(rec, item) {
        const key = 'tool:' + rec.key;
        const existing = blocks.get(key);
        if (existing) return existing;
        mergeItemMeta(rec, item);
        const block = createBlock(key, rec, 'tool_use');
        block.toolId = rec.callId || rec.itemId || newToolUseId();
        block.toolName = restoreToolName(rec.name || '', ctx);
        return block;
    }

    function openBlock(stream, block, contentBlock) {
        if (block.opened) return;
        block.index = nextIndex++;
        block.opened = true;
        openBlocks.add(block.index);
        blocksByIndex.set(block.index, block);
        stream.push(formatSSE('content_block_start', {
            type: 'content_block_start',
            index: block.index,
            content_block: contentBlock
        }));
    }

    function openTextBlock(stream, block) {
        openBlock(stream, block, { type: 'text', text: '' });
    }

    function openThinkingBlock(stream, block) {
        openBlock(stream, block, { type: 'thinking', thinking: '', signature: '' });
    }

    function openToolBlock(stream, block) {
        if (block.opened) return;
        openBlock(stream, block, {
            type: 'tool_use',
            id: block.toolId,
            name: block.toolName,
            input: {}
        });
        sawToolUse = true;
    }

    function emitBlockDelta(stream, block, value) {
        if (typeof value !== 'string' || value === '') return;
        if (block.closed) return; // 块关闭后不再发增量，避免非法时序
        let delta;
        if (block.kind === 'text') {
            delta = { type: 'text_delta', text: value };
            block.emittedText += value;
        } else if (block.kind === 'thinking') {
            delta = { type: 'thinking_delta', thinking: value };
            block.emittedText += value;
        } else {
            delta = { type: 'input_json_delta', partial_json: value };
            block.emittedArgs += value;
        }
        stream.push(formatSSE('content_block_delta', {
            type: 'content_block_delta',
            index: block.index,
            delta
        }));
    }

    // done/completed 兜底补齐：已发内容是 final 值前缀时只补缺失后缀，避免重复
    function emitMissing(stream, block, finalValue) {
        if (typeof finalValue !== 'string' || finalValue === '') return;
        if (block.closed) return;
        const emitted = block.kind === 'tool_use' ? block.emittedArgs : block.emittedText;
        if (emitted === '') {
            emitBlockDelta(stream, block, finalValue);
        } else if (finalValue.startsWith(emitted) && finalValue.length > emitted.length) {
            emitBlockDelta(stream, block, finalValue.slice(emitted.length));
        }
    }

    /**
     * reasoning summary 文本输出：按 summary_index 记录该段已发文本；
     * 多段 summary 首次续写时以 `\n\n` 前缀分隔。
     * append=true 用于 delta（直接追加）；否则用于 done 兜底（前缀/后缀补齐，不重复）。
     */
    function emitReasoningSummary(stream, rec, block, summaryIndex, value, { append = false } = {}) {
        if (typeof value !== 'string' || value === '') return;
        const emitted = rec.summaryEmitted.get(summaryIndex) || '';
        let chunk;
        if (append) {
            chunk = value;
        } else if (emitted === '') {
            chunk = value;
        } else if (value.startsWith(emitted) && value.length > emitted.length) {
            chunk = value.slice(emitted.length);
        } else {
            return;
        }
        openThinkingBlock(stream, block);
        if (block.closed) return;
        let payload = chunk;
        if (emitted === ''
                && rec.lastSummaryIndex !== null
                && rec.lastSummaryIndex !== summaryIndex
                && block.emittedText.length > 0) {
            payload = '\n\n' + chunk;
        }
        rec.summaryEmitted.set(summaryIndex, emitted + chunk);
        rec.lastSummaryIndex = summaryIndex;
        emitBlockDelta(stream, block, payload);
    }

    /**
     * reasoning_text（content）文本输出：按 content_index 分段累计，delta 追加，
     * done 兜底按前缀/后缀补齐；多段之间以 `\n` 分隔（对齐非流式多 part 拼接）。
     */
    function emitReasoningText(stream, rec, block, contentIndex, value, { append = false } = {}) {
        if (typeof value !== 'string' || value === '') return;
        const emitted = rec.reasoningTextEmitted.get(contentIndex) || '';
        let chunk;
        if (append) {
            chunk = value;
        } else if (emitted === '') {
            chunk = value;
        } else if (value.startsWith(emitted) && value.length > emitted.length) {
            chunk = value.slice(emitted.length);
        } else {
            return;
        }
        openThinkingBlock(stream, block);
        if (block.closed) return;
        let payload = chunk;
        if (emitted === ''
                && rec.lastReasoningTextIndex !== null
                && rec.lastReasoningTextIndex !== contentIndex
                && block.emittedText.length > 0) {
            payload = '\n' + chunk;
        }
        rec.reasoningTextEmitted.set(contentIndex, emitted + chunk);
        rec.lastReasoningTextIndex = contentIndex;
        emitBlockDelta(stream, block, payload);
    }

    function flushPendingArgs(stream, rec, block) {
        if (!rec.pendingArgs) return;
        const pending = rec.pendingArgs;
        rec.pendingArgs = '';
        emitBlockDelta(stream, block, pending);
    }

    function closeBlock(stream, block) {
        if (!block || !block.opened || block.closed) return;
        block.closed = true;
        openBlocks.delete(block.index);
        blocksByIndex.delete(block.index);
        stream.push(formatSSE('content_block_stop', {
            type: 'content_block_stop',
            index: block.index
        }));
    }

    function closeItemBlocks(stream, rec) {
        const list = Array.from(rec.blockKeys)
            .map(key => blocks.get(key))
            .filter(block => block && block.opened && !block.closed)
            .sort((a, b) => a.index - b.index);
        for (const block of list) closeBlock(stream, block);
    }

    function closeAllOpenBlocks(stream) {
        const indices = Array.from(openBlocks).sort((a, b) => a - b);
        for (const index of indices) {
            const block = blocksByIndex.get(index);
            if (block) closeBlock(stream, block);
            else openBlocks.delete(index);
        }
    }

    function handleItemAdded(stream, json) {
        ensureStart(stream);
        const item = isPlainObject(json.item) ? json.item : {};
        const rec = resolveItem(json, { kind: item.type || null });
        mergeItemMeta(rec, item);
        rec.added = true;
        if (item.type === 'function_call' || rec.type === 'function_call') {
            if (item.type === 'function_call') rec.type = 'function_call';
            const block = ensureToolBlock(rec, item);
            openToolBlock(stream, block);
            flushPendingArgs(stream, rec, block);
        }
    }

    function handleContentPartAdded(stream, json) {
        ensureStart(stream);
        const part = isPlainObject(json.part) ? json.part : {};
        if (part.type !== 'output_text' && part.type !== 'refusal') return;
        const rec = resolveItem(json, { kind: 'message' });
        if (!rec.type) rec.type = 'message';
        const contentIndex = typeof json.content_index === 'number' ? json.content_index : 0;
        const block = ensureTextBlock(rec, contentIndex);
        openTextBlock(stream, block);
    }

    function handleTextDelta(stream, json) {
        const delta = typeof json.delta === 'string' ? json.delta : '';
        if (!delta) return;
        ensureStart(stream);
        const rec = resolveItem(json, { kind: 'message' });
        if (!rec.type) rec.type = 'message';
        const contentIndex = typeof json.content_index === 'number' ? json.content_index : 0;
        const block = ensureTextBlock(rec, contentIndex);
        openTextBlock(stream, block);
        emitBlockDelta(stream, block, delta);
    }

    function handleReasoningDelta(stream, json, type) {
        const delta = typeof json.delta === 'string' ? json.delta : '';
        if (!delta) return;
        ensureStart(stream);
        const rec = resolveItem(json, { kind: 'reasoning' });
        if (!rec.type) rec.type = 'reasoning';
        const block = ensureThinkingBlock(rec);
        if (type === 'response.reasoning_summary_text.delta') {
            const summaryIndex = typeof json.summary_index === 'number' ? json.summary_index : 0;
            emitReasoningSummary(stream, rec, block, summaryIndex, delta, { append: true });
        } else {
            const contentIndex = typeof json.content_index === 'number' ? json.content_index : 0;
            emitReasoningText(stream, rec, block, contentIndex, delta, { append: true });
        }
    }

    function handleArgsDelta(stream, json) {
        const delta = typeof json.delta === 'string' ? json.delta : '';
        if (!delta) return;
        ensureStart(stream);
        const rec = resolveItem(json, { kind: 'function_call' });
        if (!rec.type) rec.type = 'function_call';
        const block = blocks.get('tool:' + rec.key);
        if (!block || !block.opened) {
            // item 元数据（output_item.added）未到：暂存，开块时 flush
            rec.pendingArgs += delta;
            return;
        }
        emitBlockDelta(stream, block, delta);
    }

    // output_text.done / refusal.done 兜底：无 delta 发全文，已有 delta 只补缺失后缀
    function handleTextDone(stream, json, type) {
        ensureStart(stream);
        const text = type === 'response.refusal.done'
            ? (typeof json.refusal === 'string'
                ? json.refusal
                : (typeof json.text === 'string' ? json.text : ''))
            : (typeof json.text === 'string' ? json.text : '');
        if (!text) return;
        const rec = resolveItem(json, { kind: 'message' });
        if (!rec.type) rec.type = 'message';
        const contentIndex = typeof json.content_index === 'number' ? json.content_index : 0;
        const block = ensureTextBlock(rec, contentIndex);
        openTextBlock(stream, block);
        emitMissing(stream, block, text);
    }

    // function_call_arguments.done 兜底：元数据未到先暂存；已开块按缺失后缀补齐
    function handleArgsDone(stream, json) {
        ensureStart(stream);
        const rec = resolveItem(json, { kind: 'function_call' });
        if (!rec.type) rec.type = 'function_call';
        const args = typeof json.arguments === 'string' ? json.arguments : '';
        if (!args) return;
        const block = blocks.get('tool:' + rec.key);
        if (!block) {
            if (!rec.pendingArgs) rec.pendingArgs = args;
            else if (args.startsWith(rec.pendingArgs)) rec.pendingArgs = args;
            else if (!rec.pendingArgs.startsWith(args)) rec.pendingArgs += args;
            return;
        }
        openToolBlock(stream, block);
        flushPendingArgs(stream, rec, block);
        emitMissing(stream, block, args);
    }

    // reasoning_summary_text.done / reasoning_text.done / reasoning_summary_part.done 兜底
    function handleReasoningDone(stream, json, type) {
        let text;
        let summaryIndex = null;
        let contentIndex = null;
        if (type === 'response.reasoning_text.done') {
            text = typeof json.text === 'string' ? json.text : '';
            contentIndex = typeof json.content_index === 'number' ? json.content_index : 0;
        } else if (REASONING_SUMMARY_DONE_TYPES.has(type)) {
            const part = isPlainObject(json.part) ? json.part : null;
            if (type === 'response.reasoning_summary_text.done' && typeof json.text === 'string') {
                text = json.text;
            } else if (part && typeof part.text === 'string') {
                text = part.text;
            } else {
                text = typeof json.text === 'string' ? json.text : '';
            }
            summaryIndex = typeof json.summary_index === 'number' ? json.summary_index : 0;
        } else {
            return;
        }
        if (!text) return;
        ensureStart(stream);
        const rec = resolveItem(json, { kind: 'reasoning' });
        if (!rec.type) rec.type = 'reasoning';
        const block = ensureThinkingBlock(rec);
        if (summaryIndex !== null) {
            emitReasoningSummary(stream, rec, block, summaryIndex, text);
        } else {
            emitReasoningText(stream, rec, block, contentIndex === null ? 0 : contentIndex, text);
        }
    }

    function handleItemDone(stream, json) {
        ensureStart(stream);
        const item = isPlainObject(json.item) ? json.item : {};
        const rec = resolveItem(json, { kind: item.type || null });
        mergeItemMeta(rec, item);
        const itemType = (typeof item.type === 'string' && item.type) || rec.type || '';
        if (itemType === 'function_call') {
            const args = typeof item.arguments === 'string' ? item.arguments : '';
            const block = blocks.get('tool:' + rec.key);
            const hasArgs = args !== ''
                || (block && block.emittedArgs !== '')
                || rec.pendingArgs !== '';
            if (!hasArgs) {
                // done 未带参数且块尚无任何参数：可能 response.completed 才给完整
                // arguments，保持块打开且不标 done，留给 completed 补发；
                // 流直接结束时由 finalizeStream / closeAllOpenBlocks 正常关闭
                const toolBlock = block || ensureToolBlock(rec, item);
                openToolBlock(stream, toolBlock);
                return;
            }
        }
        // item.done 可能是该 item 唯一带内容的事件（网关只发 added→done）：
        // 按 item 内容补开缺失块并补发文本/arguments；已流式输出的内容由 emitMissing 去重
        finalizeOutputItem(stream, rec, item);
    }

    function findRecordForOutputItem(item, index) {
        const id = typeof item.id === 'string' && item.id ? item.id : null;
        const callId = typeof item.call_id === 'string' && item.call_id ? item.call_id : null;
        let rec = null;
        if (id) rec = itemsById.get(id) || null;
        if (!rec && itemsByOutputIndex.has(index)) rec = itemsByOutputIndex.get(index);
        if (!rec && callId) rec = itemsById.get(callId) || null;
        if (!rec) {
            rec = resolveItem(
                { item_id: id || undefined, output_index: index, item },
                { kind: item.type || null, allowDoneClaim: true }
            );
        }
        if (rec.outputIndex === null) {
            rec.outputIndex = index;
            if (!itemsByOutputIndex.has(index)) itemsByOutputIndex.set(index, rec);
        }
        mergeItemMeta(rec, item);
        return rec;
    }

    function finalizeFunctionCallItem(stream, rec, item) {
        const block = ensureToolBlock(rec, item);
        openToolBlock(stream, block);
        flushPendingArgs(stream, rec, block);
        emitMissing(stream, block, typeof item.arguments === 'string' ? item.arguments : '');
    }

    function finalizeMessageItem(stream, rec, item) {
        const parts = Array.isArray(item.content) ? item.content : [];
        for (let index = 0; index < parts.length; index++) {
            const part = parts[index];
            if (!isPlainObject(part)) continue;
            let text;
            if (part.type === 'output_text') {
                text = typeof part.text === 'string' ? part.text : '';
            } else if (part.type === 'refusal') {
                text = typeof part.refusal === 'string'
                    ? part.refusal
                    : (typeof part.text === 'string' ? part.text : '');
            } else {
                continue;
            }
            const block = ensureTextBlock(rec, index);
            openTextBlock(stream, block);
            emitMissing(stream, block, text);
        }
    }

    function finalizeReasoningItem(stream, rec, item) {
        const text = streamReasoningText(item);
        let block = blocks.get('thinking:' + rec.key);
        if (!block) {
            // 空 reasoning 不产空 thinking 块（与非流式「空则跳过」一致）
            if (!text) return;
            block = ensureThinkingBlock(rec);
        }
        openThinkingBlock(stream, block);
        emitMissing(stream, block, text);
    }

    function finalizeOutputItem(stream, rec, item) {
        const itemType = (typeof item.type === 'string' && item.type) || rec.type || '';
        if (itemType === 'function_call') {
            finalizeFunctionCallItem(stream, rec, item);
        } else if (itemType === 'message') {
            finalizeMessageItem(stream, rec, item);
        } else if (itemType === 'reasoning') {
            finalizeReasoningItem(stream, rec, item);
        }
        closeItemBlocks(stream, rec);
        rec.done = true;
    }

    function writeStopEvents(stream, stopReason, usage) {
        stream.push(formatSSE('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage
        }));
        stream.push(formatSSE('message_stop', { type: 'message_stop' }));
        streamDone = true;
    }

    function handleResponseFinished(stream, json, type) {
        const resp = isPlainObject(json.response) ? json.response : {};
        recordUsage(json);
        ensureStart(stream);

        const output = Array.isArray(resp.output) ? resp.output : [];
        for (let index = 0; index < output.length; index++) {
            const item = output[index];
            if (!isPlainObject(item)) continue;
            const rec = findRecordForOutputItem(item, index);
            // 已由 output_item.done 收尾且产出过块的 item 跳过，避免 completed 重复；
            // 从未产出过块的 item（空 reasoning / 仅收到无内容 done）仍按完整 output 补全
            if (rec.done && rec.blockKeys.size > 0) continue;
            finalizeOutputItem(stream, rec, item);
        }
        closeAllOpenBlocks(stream);

        const effectiveResp = type === 'response.incomplete' && !resp.status
            ? { ...resp, status: 'incomplete' }
            : resp;
        const stopReason = mapResponsesStopReason(effectiveResp, sawToolUse);
        const usage = isPlainObject(resp.usage)
            ? buildResponsesAnthropicUsage(resp.usage)
            : (upstreamUsage ? buildResponsesAnthropicUsage(upstreamUsage) : { output_tokens: 0 });
        writeStopEvents(stream, stopReason, usage);
    }

    function emitError(stream, body) {
        stream.push(formatSSE('error', convertUpstreamErrorToAnthropic(body, undefined)));
        streamDone = true;
    }

    function handleResponseFailed(stream, json) {
        const resp = isPlainObject(json.response) ? json.response : {};
        const err = resp.error;
        emitError(stream, err === undefined || err === null
            ? { error: { message: 'response failed', type: 'api_error' } }
            : { error: err });
    }

    // [DONE] / EOF：未 done 时按完成收尾；未发 start 先补，吸收 finalResponse.output 中
    // 尚未产出的 item，未关块全关；stop_reason 按 finalResponse 状态映射（completed/
    // in_progress/缺失回退 sawToolUse），usage 无则 {output_tokens:0}
    function finalizeStream(stream) {
        if (streamDone) return;
        ensureStart(stream);
        if (isPlainObject(finalResponse) && Array.isArray(finalResponse.output)) {
            for (let index = 0; index < finalResponse.output.length; index++) {
                const item = finalResponse.output[index];
                if (!isPlainObject(item)) continue;
                const rec = findRecordForOutputItem(item, index);
                if (rec.done && rec.blockKeys.size > 0) continue;
                finalizeOutputItem(stream, rec, item);
            }
        }
        closeAllOpenBlocks(stream);
        const usageSrc = isPlainObject(finalResponse && finalResponse.usage)
            ? finalResponse.usage
            : upstreamUsage;
        const usage = usageSrc
            ? buildResponsesAnthropicUsage(usageSrc)
            : { output_tokens: 0 };
        const status = isPlainObject(finalResponse) ? finalResponse.status : undefined;
        const stopReason = (status === undefined || status === null
            || status === 'completed' || status === 'in_progress')
            ? (sawToolUse ? 'tool_use' : 'end_turn')
            : mapResponsesStopReason(finalResponse, sawToolUse);
        writeStopEvents(stream, stopReason, usage);
    }

    function handleEvent(stream, json, eventName) {
        if (streamDone) return;
        const type = (typeof json.type === 'string' && json.type) || eventName || '';
        captureModel(json);
        if (isPlainObject(json.response)) finalResponse = json.response;
        if (type === 'response.failed') {
            handleResponseFailed(stream, json);
            return;
        }
        if (eventName === 'error' || type === 'error' || json.error) {
            emitError(stream, json);
            return;
        }
        switch (type) {
            case 'response.created':
            case 'response.in_progress':
                recordUsage(json);
                ensureStart(stream);
                return;
            case 'response.output_item.added':
                handleItemAdded(stream, json);
                return;
            case 'response.content_part.added':
                handleContentPartAdded(stream, json);
                return;
            case 'response.output_text.delta':
            case 'response.refusal.delta':
                handleTextDelta(stream, json);
                return;
            case 'response.reasoning_summary_text.delta':
            case 'response.reasoning_text.delta':
                handleReasoningDelta(stream, json, type);
                return;
            case 'response.function_call_arguments.delta':
                handleArgsDelta(stream, json);
                return;
            case 'response.output_text.done':
            case 'response.refusal.done':
                handleTextDone(stream, json, type);
                return;
            case 'response.function_call_arguments.done':
                handleArgsDone(stream, json);
                return;
            case 'response.reasoning_summary_text.done':
            case 'response.reasoning_text.done':
            case 'response.reasoning_summary_part.done':
                handleReasoningDone(stream, json, type);
                return;
            case 'response.output_item.done':
                handleItemDone(stream, json);
                return;
            case 'response.completed':
            case 'response.incomplete':
            case 'response.done':
                handleResponseFinished(stream, json, type);
                return;
            default:
                return;
        }
    }

    function processSSEBlock(block, stream) {
        if (streamDone) return;
        const lines = block.split(/\r?\n/);
        let eventName = '';
        const dataLines = [];
        for (const line of lines) {
            if (line.startsWith('event:')) {
                const name = line.slice(6).trim();
                if (name) eventName = name;
            } else if (line.startsWith('data:')) {
                let value = line.slice(5);
                if (value.startsWith(' ')) value = value.slice(1);
                dataLines.push(value);
            }
        }
        if (eventName === 'error') {
            // error 事件先于 JSON 解析处理：第三方网关常回纯文本 / HTML / JSON 字符串，
            // 解析失败或非对象时按原始 payload 兜底为 api_error，并终止流
            const payload = dataLines.join('\n').trim();
            let parsed = null;
            if (payload) {
                try { parsed = JSON.parse(payload); } catch { parsed = null; }
            }
            if (isPlainObject(parsed)) {
                handleEvent(stream, parsed, eventName);
            } else {
                emitError(stream, errorFromRawPayload(payload, parsed));
            }
            return;
        }
        if (dataLines.length === 0) return;
        if (dataLines.some(line => line.trim() === '[DONE]')) {
            finalizeStream(stream);
            return;
        }
        const payload = dataLines.join('\n').trim();
        if (!payload) return;
        let parsed;
        try { parsed = JSON.parse(payload); } catch { return; }
        if (!isPlainObject(parsed)) return;
        handleEvent(stream, parsed, eventName);
    }

    return new Transform({
        transform(chunk, enc, cb) {
            if (streamDone) {
                cb();
                return;
            }
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc || 'utf8');
            const data = tail.length > 0 ? Buffer.concat([tail, buf]) : buf;
            tail = EMPTY_BUF;

            let offset = 0;
            let nextScan = scanResume;
            while (!streamDone) {
                const frameEnd = findSSEFrameEnd(data, Math.max(offset, nextScan));
                if (!frameEnd) break;
                const block = data.subarray(offset, frameEnd.blockEnd).toString('utf8');
                offset = frameEnd.next;
                nextScan = offset;
                processSSEBlock(block, this);
            }
            if (!streamDone && offset < data.length) {
                tail = Buffer.from(data.subarray(offset));
                scanResume = Math.max(0, tail.length - 4);
            } else {
                scanResume = 0;
            }
            cb();
        },
        flush(cb) {
            if (!streamDone && tail.length > 0) {
                const remaining = tail.toString('utf8');
                tail = EMPTY_BUF;
                if (remaining.trim()) processSSEBlock(remaining, this);
            }
            if (!streamDone) finalizeStream(this);
            cb();
        }
    });
}

module.exports = {
    convertAnthropicToResponsesRequest,
    convertResponsesToAnthropicResponse,
    createAnthropicResponsesStreamTransformer
};
