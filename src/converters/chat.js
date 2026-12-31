// converters/chat.js — Anthropic ↔ OpenAI Chat 协议转换
const { Transform } = require('stream');
const {
    isPlainObject,
    anthropicSystemText,
    newMessageId,
    formatSSE,
    normalizeStrictSchema,
    convertThinkingConfig,
    buildAnthropicUsage,
    convertOpenaiErrorToAnthropic,
    convertUpstreamErrorToAnthropic,
    errorFromRawPayload,
    sanitizeToolName,
    mapServiceTier,
    newToolUseId,
    parseArguments,
    restoreToolName
} = require('./shared');

/**
 * Convert a single Anthropic content block to OpenAI format.
 */
function convertContentBlock(block) {
    if (!block || typeof block !== 'object') return null;
    if (block.type === 'text') {
        return { type: 'text', text: block.text };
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
        return {
            type: 'image_url',
            image_url: { url, detail: 'auto' }
        };
    }
    if (block.type === 'document') {
        const source = block.source;
        if (!source || typeof source !== 'object') return null;
        if (source.type === 'text' && typeof source.data === 'string') {
            return { type: 'text', text: source.data };
        }
        if (source.type === 'base64' && source.media_type === 'application/pdf'
                && typeof source.data === 'string') {
            return {
                type: 'file',
                file: {
                    filename: block.title || 'document.pdf',
                    file_data: 'data:application/pdf;base64,' + source.data
                }
            };
        }
        // url 源是 Anthropic 合法输入（Responses 侧有 input_file.file_url 对应物），
        // 但 Chat 协议无对应表达：降级为占位文本，不静默丢弃、不产出空 content
        if (source.type === 'url') {
            if (typeof source.url !== 'string') return null;
            return { type: 'text', text: '[document] ' + (block.title || source.url) };
        }
        return null;
    }
    return null;
}

/**
 * Convert user content (string or content blocks) to OpenAI format.
 */
function convertUserContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        const nonTool = content.filter(b => b.type !== 'tool_result');
        const converted = nonTool.map(convertContentBlock).filter(Boolean);
        // If the result is just a single text block, simplify to string
        if (converted.length === 1 && converted[0].type === 'text') {
            return converted[0].text;
        }
        return converted;
    }
    return content;
}

/**
 * Convert assistant content blocks to { text, tool_calls }.
 */
function convertAssistantContent(content, ctx) {
    if (typeof content === 'string') {
        return { text: content, tool_calls: undefined };
    }
    if (!Array.isArray(content)) {
        return { text: '', tool_calls: undefined };
    }

    const textParts = content.filter(b => b.type === 'text').map(b => b.text);
    const toolUseBlocks = content.filter(b => b.type === 'tool_use');
    // thinking blocks are simply ignored

    // 有 tool_use 无 text 时 content 保持 null（OpenAI 惯例）；两者都没有时给空串
    const text = textParts.length > 0
        ? textParts.join('')
        : (toolUseBlocks.length > 0 ? null : '');
    const tool_calls = toolUseBlocks.length > 0
        ? toolUseBlocks.map(b => ({
            id: b.id,
            type: 'function',
            function: {
                name: typeof b.name === 'string' ? sanitizeToolName(b.name, ctx) : b.name,
                arguments: JSON.stringify(b.input)
            }
        }))
        : undefined;

    return { text, tool_calls };
}

/**
 * Split tool_result content into plain text + media parts.
 * text/字符串/tool_reference/其它占位进文本（沿用既有文本约定）；
 * image（合法 base64/url 源）与 document（C8 规则）转成 OpenAI part 进入 mediaParts。
 */
function splitToolResultContent(content) {
    if (typeof content === 'string') return { text: content, mediaParts: [] };
    if (Array.isArray(content)) {
        const texts = [];
        const mediaParts = [];
        for (const b of content) {
            if (typeof b === 'string') { texts.push(b); continue; }
            if (b && typeof b === 'object') {
                if (b.type === 'image' || b.type === 'document') {
                    const part = convertContentBlock(b);
                    // 文本源 document 转出的 text part 留在 tool 消息正文，不占 [image] 占位
                    if (part && part.type === 'text') {
                        texts.push(part.text);
                        continue;
                    }
                    if (part) mediaParts.push(part);
                    continue;
                }
                if (b.type === 'text' && typeof b.text === 'string') { texts.push(b.text); continue; }
                if (b.type === 'tool_reference') {
                    texts.push('[tool_reference]' + (b.tool_name ? ' ' + b.tool_name : ''));
                    continue;
                }
                if (typeof b.text === 'string') { texts.push(b.text); continue; }
                texts.push('[' + (b.type || '内容') + ']');
                continue;
            }
            texts.push(String(b));
        }
        return { text: texts.join('\n'), mediaParts };
    }
    return { text: String(content), mediaParts: [] };
}

/**
 * Convert Anthropic messages array to OpenAI messages array.
 * Handles tool_result expansion into separate messages, extracting media
 * (image/document) from tool_result contents into a following user message.
 */
function convertAnthropicMessages(messages, ctx) {
    if (!messages || !Array.isArray(messages)) return [];

    const result = [];
    for (const msg of messages) {
        if (msg.role === 'user') {
            // Check if content contains tool_result blocks
            if (Array.isArray(msg.content)) {
                const toolResults = msg.content.filter(b => b.type === 'tool_result');
                const otherContent = msg.content.filter(b => b.type !== 'tool_result');

                // Emit tool messages first, collecting media parts from all tool_results
                const mediaParts = [];
                for (const tr of toolResults) {
                    const { text, mediaParts: trMedia } = splitToolResultContent(tr.content);
                    let content = text;
                    if (!content && trMedia.length > 0) content = '[image]';
                    // OpenAI tool 消息没有 is_error 字段：用前缀保留错误语义（抓包有 1603 个 is_error=true）
                    if (tr.is_error === true) content = '[tool_error]\n' + content;
                    result.push({
                        role: 'tool',
                        tool_call_id: tr.tool_use_id,
                        content
                    });
                    mediaParts.push(...trMedia);
                }

                // Emit remaining user content if any; tool_result media merged into it
                if (otherContent.length > 0) {
                    const converted = convertUserContent(otherContent);
                    if (mediaParts.length > 0) {
                        let parts;
                        if (typeof converted === 'string') parts = [{ type: 'text', text: converted }];
                        else if (Array.isArray(converted)) parts = converted;
                        else if (converted === null || converted === undefined) parts = [];
                        else parts = [{ type: 'text', text: String(converted) }];
                        result.push({ role: 'user', content: [...parts, ...mediaParts] });
                    } else {
                        result.push({ role: 'user', content: converted });
                    }
                } else if (mediaParts.length > 0) {
                    result.push({ role: 'user', content: mediaParts });
                }
            } else {
                result.push({ role: 'user', content: convertUserContent(msg.content) });
            }
        } else if (msg.role === 'assistant') {
            const { text, tool_calls } = convertAssistantContent(msg.content, ctx);
            const openaiMsg = { role: 'assistant', content: text };
            if (tool_calls) openaiMsg.tool_calls = tool_calls;
            result.push(openaiMsg);
        } else if (msg.role === 'system') {
            // Anthropic 的 messages[] 在真实流量里也会带 role=system（Claude Code 的
            // SessionStart 注入 / system-reminder 等）→ 按原位置保留为 OpenAI system 消息
            result.push({ role: 'system', content: anthropicSystemText(msg.content) });
        }
    }
    return result;
}

/**
 * Convert Anthropic tool definitions to OpenAI format.
 * 只保留函数工具（有字符串 name 且 input_schema 为纯对象）；server/built-in 工具跳过。
 */
function convertAnthropicTools(tools, ctx) {
    if (!tools || !Array.isArray(tools)) return undefined;
    return tools
        .filter(tool => tool && typeof tool === 'object'
            && typeof tool.name === 'string'
            && isPlainObject(tool.input_schema))
        .map(tool => ({
            type: 'function',
            function: {
                name: sanitizeToolName(tool.name, ctx),
                ...(tool.description ? { description: tool.description } : {}),
                parameters: tool.input_schema
            }
        }));
}

/**
 * Convert Anthropic tool_choice to OpenAI format.
 */
function convertAnthropicToolChoice(toolChoice, ctx) {
    if (!toolChoice) return undefined;
    if (typeof toolChoice === 'string') {
        if (toolChoice === 'auto') return 'auto';
        if (toolChoice === 'any') return 'required';
        if (toolChoice === 'none') return 'none';
        return undefined;
    }
    if (typeof toolChoice !== 'object') return undefined;
    if (toolChoice.type === 'auto') return 'auto';
    if (toolChoice.type === 'any') return 'required';
    if (toolChoice.type === 'none') return 'none';
    if (toolChoice.type === 'tool' && typeof toolChoice.name === 'string') {
        return { type: 'function', function: { name: sanitizeToolName(toolChoice.name, ctx) } };
    }
    return undefined;
}

/**
 * 统一判定 Chat finish_reason → Anthropic stop_reason（流式/非流式共用）。
 * 上游 finish_reason 为 stop/缺失/其它但已经产出 tool_use 时，stop_reason 仍应为 tool_use。
 */
function mapChatFinishReason(finishReason, hasToolUse) {
    if (finishReason === 'length') return 'max_tokens';
    if (finishReason === 'content_filter') return 'refusal';
    if (finishReason === 'tool_calls' || finishReason === 'function_call') return 'tool_use';
    return hasToolUse ? 'tool_use' : 'end_turn';
}

// 输入 token 估算：图片/非文本文档每块固定 token（取 DeepSeek 硬上限 1024，贴近
// 主流 1k–2.5k/张量级）；文本按字符分类：CJK 约 1.2 字/token，其余约 3.6 字符/token。
const EST_IMAGE_TOKENS = 1024;
const EST_DOCUMENT_TOKENS = 1024;
const EST_CJK_CHARS_PER_TOKEN = 1.2;
const EST_OTHER_CHARS_PER_TOKEN = 3.6;
const EST_CJK_RE = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;

function estimateTextTokens(str) {
    let cjk = 0;
    let other = 0;
    for (const ch of str) {
        if (EST_CJK_RE.test(ch)) cjk++;
        else other++;
    }
    return cjk / EST_CJK_CHARS_PER_TOKEN + other / EST_OTHER_CHARS_PER_TOKEN;
}

// 媒体块记固定 token 后，保留 title/context 等附属文本字段按普通文本计；
// 剔除 source（base64/url 数据）与 cache_control、type 等非文本元数据。
// 无附属字段时返回 null，避免给 JSON 骨架多算字符。
function collectMediaExtras(block, state) {
    const out = {};
    let hasExtras = false;
    for (const [k, v] of Object.entries(block)) {
        if (k === 'source' || k === 'cache_control' || k === 'type') continue;
        out[k] = collectEstimate(v, state);
        hasExtras = true;
    }
    return hasExtras ? out : null;
}

// 递归净化待估算结构：媒体块只记固定 token，不把 base64 带进 JSON；
// thinking.signature 与 redacted_thinking 的密文不计。返回可安全 stringify 的结构。
function collectEstimate(value, state) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(v => collectEstimate(v, state));
    if (!isPlainObject(value)) return value;
    const type = value.type;
    if (type === 'image' && isPlainObject(value.source)) {
        state.mediaTokens += EST_IMAGE_TOKENS;
        return collectMediaExtras(value, state);
    }
    if (type === 'document' && isPlainObject(value.source)) {
        if (value.source.type === 'text' && typeof value.source.data === 'string') {
            const out = {};
            for (const [k, v] of Object.entries(value)) out[k] = collectEstimate(v, state);
            return out;
        }
        state.mediaTokens += EST_DOCUMENT_TOKENS;
        return collectMediaExtras(value, state);
    }
    if (type === 'redacted_thinking') return null;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (k === 'signature' && type === 'thinking') continue;
        out[k] = collectEstimate(v, state);
    }
    return out;
}

/**
 * 估算 Anthropic 请求体的输入 token 数：message_start 占位与 count_tokens 共用。
 * 结构化遍历 system/messages/tools，媒体块固定 token，文本按 CJK/非 CJK 加权。
 */
function estimateInputTokens(anthropicBody) {
    const state = { mediaTokens: 0 };
    const parts = [anthropicBody?.system, anthropicBody?.messages, anthropicBody?.tools]
        .filter(p => p !== undefined && p !== null)
        .map(p => collectEstimate(p, state));
    if (parts.length === 0) return state.mediaTokens;
    return Math.ceil(state.mediaTokens + estimateTextTokens(JSON.stringify(parts)));
}

/**
 * Convert an OpenAI non-streaming response to Anthropic format.
 * `model` 可选：覆盖响应中的模型名（endpoint.responseModel=requested 时传客户端请求名），
 * 缺省透传 openaiRes.model。
 * `ctx` 可选：携带请求侧记录的工具名映射（ctx.toolNameMap），用于还原清洗后的工具原名。
 */
function convertOpenaiToAnthropicResponse(openaiRes, model, ctx) {
    const choice = openaiRes?.choices?.[0] || {};
    const message = choice.message || {};
    const content = [];
    let hasToolUse = false;

    const reasoning = message.reasoning_content || message.reasoning;
    if (typeof reasoning === 'string' && reasoning) {
        // Anthropic thinking 块必须带 signature；上游 Chat 无签名，补空串
        content.push({ type: 'thinking', thinking: reasoning, signature: '' });
    }
    let text = message.content;
    if (Array.isArray(text)) {
        // 部分厂商把 content 返回为 content-part 数组，只拼接各 part 的 text
        text = text.map(part => (typeof part?.text === 'string' ? part.text : '')).join('');
    }
    if (text) {
        content.push({ type: 'text', text });
    }
    if (Array.isArray(message.tool_calls)) {
        for (const tc of message.tool_calls) {
            content.push({
                type: 'tool_use',
                id: tc.id || newToolUseId(),
                name: restoreToolName(tc.function?.name || '', ctx),
                input: parseArguments(tc.function?.arguments)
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
        model: model || openaiRes?.model,
        stop_reason: mapChatFinishReason(choice.finish_reason, hasToolUse),
        stop_sequence: null,
        usage: buildAnthropicUsage(openaiRes?.usage)
    };
}

const EMPTY_BUF = Buffer.alloc(0);

/**
 * Create a Transform stream that converts OpenAI SSE chunks to Anthropic SSE events.
 * Uses Buffer-based accumulation to correctly handle UTF-8 multi-byte characters
 * split across chunk boundaries. Direct push avoids batch join overhead.
 *
 * `model`: 固定写到 message_start 的模型名；传 null 则跟随上游 chunk 中的真实模型名。
 * `ctx` 可选：携带请求侧记录的工具名映射（ctx.toolNameMap），用于还原清洗后的工具原名。
 */
function createAnthropicStreamTransformer(model, inputTokens, ctx) {
    const msgId = newMessageId();
    let sentStart = false;
    let contentBlockIndex = -1;
    let currentBlockType = null;
    let outputTokens = 0;
    let streamDone = false;
    let errored = false;           // 流内错误：终止后续处理且不发 message_delta/message_stop
    let sawToolUse = false;        // 出现过 tool_calls delta：finish_reason 缺失/stop 时也判 tool_use
    let upstreamUsage = null;      // include_usage 末尾 chunk 的真实 usage
    let upstreamModel = null;      // model=null 时从上游 chunk 捕获的真实模型名
    let pendingStopReason = null;  // finish_reason 暂存，延迟到 usage chunk/[DONE]/flush 再结束
    let tail = EMPTY_BUF;

    // 并行 tool_calls 按上游 tc.index 隔离（真实抓包 255 条流多 tool_calls；上游通常
    // 逐个连续发送，但按 index 交错发参数时不能串块）：tc.index → { blockIndex, args }
    const toolBlocks = new Map();
    const openBlocks = new Set(); // 尚未发 content_block_stop 的 Anthropic 内容块下标

    function closeBlock(stream, index) {
        if (!openBlocks.delete(index)) return;
        stream.push(formatSSE('content_block_stop', { type: 'content_block_stop', index }));
    }

    function closeAllOpenBlocks(stream) {
        const idxs = Array.from(openBlocks).sort((a, b) => a - b);
        for (const idx of idxs) closeBlock(stream, idx);
        openBlocks.clear();
        currentBlockType = null;
    }

    function toolArgsComplete(raw) {
        if (!raw) return true; // 无参数（或空串）视为已完成
        try { JSON.parse(raw); return true; } catch { return false; }
    }

    // 未发过 message_start 时补发一次：零事件流 / 仅 usage 流也保证先有 message_start
    function ensureStart(stream) {
        if (sentStart) return;
        sentStart = true;
        stream.push(formatSSE('message_start', {
            type: 'message_start',
            message: {
                id: msgId, type: 'message', role: 'assistant', content: [],
                model: model || upstreamModel || 'unknown',
                stop_reason: null, stop_sequence: null,
                usage: { input_tokens: inputTokens || 0, output_tokens: 1 }
            }
        }));
    }

    // 结束流：发 content_block_stop(所有未关闭块) + message_delta(真实 usage) + message_stop。
    // 刻意延迟到此处(而非 finish_reason 时)是为了纳入 OpenAI stream_options.include_usage
    // 在末尾 chunk 返回的真实 usage(prompt_tokens / completion_tokens / cached_tokens)，
    // 让官方 SDK 能在 message_delta 拿到准确的 input/output tokens。
    function finalize(stream, stopReason) {
        if (errored) return;
        if (streamDone) return;
        streamDone = true;
        ensureStart(stream);
        closeAllOpenBlocks(stream);
        // 有真实 usage 则用(并扣除缓存)，否则退回到 delta 块计数累加值
        const usage = upstreamUsage ? buildAnthropicUsage(upstreamUsage) : { output_tokens: outputTokens };
        stream.push(formatSSE('message_delta', {
            type: 'message_delta',
            delta: {
                stop_reason: stopReason || (sawToolUse ? 'tool_use' : 'end_turn'),
                stop_sequence: null
            },
            usage
        }));
        stream.push(formatSSE('message_stop', { type: 'message_stop' }));
    }

    function processSSEBlock(block, stream) {
        if (errored) return;
        const lines = block.split('\n');
        const isErrorEvent = lines.some(line => /^event:\s*error$/.test(line.trim()));
        if (isErrorEvent) {
            // error 事件先于 JSON 解析处理：第三方网关常回纯文本 / HTML / JSON 字符串，
            // 解析失败或非对象时按原始 payload 兜底为 api_error，并终止流
            const dataLines = [];
            for (const line of lines) {
                if (!line.startsWith('data:')) continue;
                let value = line.slice(5);
                if (value.startsWith(' ')) value = value.slice(1);
                dataLines.push(value);
            }
            const payload = dataLines.join('\n').trim();
            let parsed = null;
            if (payload) {
                try { parsed = JSON.parse(payload); } catch { parsed = null; }
            }
            errored = true;
            const errorBody = isPlainObject(parsed)
                ? convertUpstreamErrorToAnthropic(parsed, undefined)
                : convertUpstreamErrorToAnthropic(errorFromRawPayload(payload, parsed), undefined);
            stream.push(formatSSE('error', errorBody));
            return;
        }
        for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const data = line.slice(6).trim();
            if (data === '[DONE]') {
                finalize(stream, pendingStopReason);
                continue;
            }
            let parsed;
            try { parsed = JSON.parse(data); } catch { continue; }
            if (!isPlainObject(parsed)) continue;

            // 流内错误（OpenAI/厂商在 SSE 中返回 error 体）：输出 error 事件并终止
            if (parsed.error || parsed.type === 'error') {
                errored = true;
                stream.push(formatSSE('error', convertUpstreamErrorToAnthropic(parsed, undefined)));
                return;
            }

            // 捕获 include_usage 末尾 chunk 的 usage(choices 可能为空数组)
            if (parsed.usage) {
                upstreamUsage = parsed.usage;
            }
            // model=null 时跟随上游返回的真实模型名
            if (model == null && !upstreamModel && parsed.model) {
                upstreamModel = parsed.model;
            }

            const choice = parsed.choices?.[0];
            if (!choice) continue;

            ensureStart(stream);

            const delta = choice.delta || {};

            if (choice.finish_reason) {
                // 暂存 stop_reason，不立即结束：等后续 usage chunk / [DONE] / flush
                pendingStopReason = mapChatFinishReason(choice.finish_reason, sawToolUse);
                continue;
            }

            const reasoningText = delta.reasoning_content || delta.reasoning;
            if (reasoningText) {
                if (currentBlockType !== 'thinking') {
                    closeAllOpenBlocks(stream);
                    contentBlockIndex++;
                    currentBlockType = 'thinking';
                    openBlocks.add(contentBlockIndex);
                    stream.push(formatSSE('content_block_start', {
                        type: 'content_block_start', index: contentBlockIndex,
                        content_block: { type: 'thinking', thinking: '', signature: '' }
                    }));
                }
                stream.push(formatSSE('content_block_delta', {
                    type: 'content_block_delta', index: contentBlockIndex,
                    delta: { type: 'thinking_delta', thinking: reasoningText }
                }));
                outputTokens++;
            }

            if (delta.content != null && delta.content !== '') {
                if (currentBlockType !== 'text') {
                    closeAllOpenBlocks(stream);
                    contentBlockIndex++;
                    currentBlockType = 'text';
                    openBlocks.add(contentBlockIndex);
                    stream.push(formatSSE('content_block_start', {
                        type: 'content_block_start', index: contentBlockIndex,
                        content_block: { type: 'text', text: '' }
                    }));
                }
                stream.push(formatSSE('content_block_delta', {
                    type: 'content_block_delta', index: contentBlockIndex,
                    delta: { type: 'text_delta', text: delta.content }
                }));
                outputTokens++;
            }

            if (delta.tool_calls) {
                if (delta.tool_calls.length > 0) sawToolUse = true;
                for (const tc of delta.tool_calls) {
                    const tcIdx = typeof tc.index === 'number' ? tc.index : 0;
                    let tb = toolBlocks.get(tcIdx);
                    if (tc.function?.name) {
                        if (!tb) {
                            // 顺序多工具：前一个工具参数已完整 → 先关掉旧块（与旧行为一致）；
                            // 交错并行：前一个参数还不完整 → 保留其块打开，新工具另开一块
                            const hasIncomplete = Array.from(toolBlocks.values())
                                .some(b => openBlocks.has(b.blockIndex) && !toolArgsComplete(b.args));
                            if (!hasIncomplete || currentBlockType !== 'tool_use') closeAllOpenBlocks(stream);
                            contentBlockIndex++;
                            currentBlockType = 'tool_use';
                            openBlocks.add(contentBlockIndex);
                            stream.push(formatSSE('content_block_start', {
                                type: 'content_block_start', index: contentBlockIndex,
                                content_block: {
                                    type: 'tool_use',
                                    id: tc.id || newToolUseId(),
                                    name: restoreToolName(tc.function.name, ctx),
                                    input: {}
                                }
                            }));
                            tb = { blockIndex: contentBlockIndex, args: '' };
                            toolBlocks.set(tcIdx, tb);
                        }
                    }
                    if (tc.function?.arguments) {
                        if (!tb) {
                            // 没见到 name/index 前导的参数分片：归到最近打开的 tool 块（旧行为兜底）
                            const openTool = Array.from(toolBlocks.values()).find(b => openBlocks.has(b.blockIndex));
                            if (openTool) {
                                tb = openTool;
                            } else {
                                contentBlockIndex++;
                                currentBlockType = 'tool_use';
                                openBlocks.add(contentBlockIndex);
                                stream.push(formatSSE('content_block_start', {
                                    type: 'content_block_start', index: contentBlockIndex,
                                    content_block: {
                                        type: 'tool_use',
                                        id: tc.id || newToolUseId(),
                                        name: '',
                                        input: {}
                                    }
                                }));
                                tb = { blockIndex: contentBlockIndex, args: '' };
                                toolBlocks.set(tcIdx, tb);
                            }
                        }
                        tb.args += tc.function.arguments;
                        stream.push(formatSSE('content_block_delta', {
                            type: 'content_block_delta', index: tb.blockIndex,
                            delta: { type: 'input_json_delta', partial_json: tc.function.arguments }
                        }));
                    }
                }
            }
        }
    }

    return new Transform({
        transform(chunk, enc, cb) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc || 'utf8');
            const data = tail.length > 0 ? Buffer.concat([tail, buf]) : buf;
            tail = EMPTY_BUF;

            let offset = 0;
            while (!streamDone && !errored) {
                const sep = data.indexOf('\n\n', offset);
                if (sep === -1) {
                    tail = offset > 0 ? Buffer.from(data.subarray(offset)) : data;
                    break;
                }
                const block = data.subarray(offset, sep).toString('utf8');
                offset = sep + 2;
                processSSEBlock(block, this);
            }
            if (streamDone && offset < data.length) {
                tail = Buffer.from(data.subarray(offset));
            }
            cb();
        },
        flush(cb) {
            if (tail.length > 0 && !streamDone && !errored) {
                const remaining = tail.toString('utf8').trim();
                if (remaining) processSSEBlock(remaining, this);
            }
            // 上游未发 [DONE](仅 finish_reason 后直接关闭)时兜底结束
            if (!streamDone) {
                finalize(this, pendingStopReason);
            }
            cb();
        }
    });
}

const SSE_DATA_PREFIX = 'data:';
// 单行缓冲上限：超限放弃解析、后续直接透传，防止异常流导致缓冲无界增长
const REWRITE_MAX_LINE = 1024 * 1024;

/**
 * Create a Transform stream that rewrites the top-level "model" field of every
 * SSE `data:` line to the given model name. Used for direct-passthrough
 * responses when endpoint.responseModel is 'requested'.
 *
 * 结构感知：按 SSE 行分帧，对 data 行做浅层 JSON 解析，仅改写顶层 model 字段。
 * 正文（text/thinking/工具参数）中的 model 字面量位于嵌套字符串值内、嵌套对象
 * 的 model 键均不受影响；非 data 行、解析失败或无顶层 model 字符串字段的行按
 * 原字节透传，永不损坏内容。
 *
 * UTF-8 跨 chunk 字节安全：行边界以 0x0A 定位，多字节序列字节均 >= 0x80，
 * 不会被误切；行内为完整 UTF-8 序列，utf8 解码无损。
 */
function createModelRewriteStream(modelName) {
    const NEWLINE = Buffer.from('\n');
    let tail = EMPTY_BUF;
    let passthrough = false; // 超长行触发后放弃解析，全量透传

    function rewriteLine(line) {
        const text = line.toString('utf8');
        if (!text.startsWith(SSE_DATA_PREFIX)) return line;
        let payload = text.slice(SSE_DATA_PREFIX.length);
        if (payload.startsWith(' ')) payload = payload.slice(1);
        let obj;
        try { obj = JSON.parse(payload); } catch { return line; }
        if (!obj || typeof obj !== 'object' || typeof obj.model !== 'string') return line;
        obj.model = modelName;
        // 保留原行尾 \r（CRLF 行尾）
        const suffix = line.length > 0 && line[line.length - 1] === 0x0D ? '\r' : '';
        return Buffer.from(SSE_DATA_PREFIX + ' ' + JSON.stringify(obj) + suffix, 'utf8');
    }

    return new Transform({
        transform(chunk, enc, cb) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc || 'utf8');
            const data = tail.length > 0 ? Buffer.concat([tail, buf]) : buf;
            tail = EMPTY_BUF;
            let start = 0;
            while (true) {
                const nl = data.indexOf(0x0A, start);
                if (nl === -1) {
                    // 剩余无完整行：超限则透传放弃，否则进 tail 等下一块
                    if (data.length - start > REWRITE_MAX_LINE) {
                        passthrough = true;
                        this.push(data.subarray(start));
                    } else if (start < data.length) {
                        tail = Buffer.from(data.subarray(start));
                    }
                    break;
                }
                if (nl - start > REWRITE_MAX_LINE) {
                    // 单行超限：剩余内容全部原样透传
                    passthrough = true;
                    this.push(data.subarray(start));
                    break;
                }
                this.push(rewriteLine(data.subarray(start, nl)));
                this.push(NEWLINE);
                start = nl + 1;
            }
            cb();
        },
        flush(cb) {
            // 流结尾无换行的最后一行
            if (tail.length > 0) {
                this.push(rewriteLine(tail));
                tail = EMPTY_BUF;
            }
            cb();
        }
    });
}

/**
 * Convert a full Anthropic API request body to OpenAI format.
 */
function convertAnthropicToOpenaiRequest(anthropicBody, ctx) {
    const messages = [];

    // System prompt handling
    if (anthropicBody.system) {
        const systemContent = anthropicSystemText(anthropicBody.system);
        if (systemContent) messages.push({ role: 'system', content: systemContent });
    }

    // Convert messages
    const convertedMessages = convertAnthropicMessages(anthropicBody.messages || [], ctx);
    messages.push(...convertedMessages);

    // Build OpenAI request body
    // 取舍：cache_control / context_management / metadata（除 user_id）/ tools[].defer_loading
    // 等 Anthropic 专属字段没有可靠的 OpenAI Chat 等价字段，不转发。
    // 借鉴 APISIX：thinking(+output_config.effort) → reasoning_effort；
    // metadata.user_id → user；output_format / output_config.format → response_format。
    const openaiBody = { model: anthropicBody.model, messages };

    if (anthropicBody.max_tokens !== undefined) openaiBody.max_tokens = anthropicBody.max_tokens;
    if (anthropicBody.temperature !== undefined) openaiBody.temperature = anthropicBody.temperature;
    if (anthropicBody.top_p !== undefined) openaiBody.top_p = anthropicBody.top_p;
    if (anthropicBody.stream !== undefined) openaiBody.stream = anthropicBody.stream;
    // 流式请求要求上游在末尾 chunk 返回真实 usage，供 message_delta 回补
    if (anthropicBody.stream) openaiBody.stream_options = { include_usage: true };
    if (anthropicBody.stop_sequences) openaiBody.stop = anthropicBody.stop_sequences;

    // thinking → reasoning_effort（adaptive 取 output_config.effort，enabled 按 budget 分档）
    if (anthropicBody.thinking) {
        const effort = convertThinkingConfig(anthropicBody.thinking, anthropicBody.output_config);
        if (effort) openaiBody.reasoning_effort = effort;
    }

    // structured outputs：output_format(beta) 优先于 output_config.format
    let outputFormat = anthropicBody.output_format;
    if (!outputFormat || typeof outputFormat !== 'object' || Array.isArray(outputFormat)
            || Object.keys(outputFormat).length === 0) {
        outputFormat = anthropicBody.output_config && typeof anthropicBody.output_config === 'object'
            ? anthropicBody.output_config.format : undefined;
    }
    if (outputFormat && typeof outputFormat === 'object' && outputFormat.type === 'json_schema'
            && outputFormat.schema && typeof outputFormat.schema === 'object'
            && Object.keys(outputFormat.schema).length > 0) {
        const schema = JSON.parse(JSON.stringify(outputFormat.schema));
        normalizeStrictSchema(schema);
        openaiBody.response_format = {
            type: 'json_schema',
            json_schema: {
                name: 'structured_output',
                schema,
                strict: true
            }
        };
    }

    // metadata.user_id → user（APISIX 同口径；其余 metadata 字段不转发）
    if (anthropicBody.metadata && typeof anthropicBody.metadata === 'object'
            && typeof anthropicBody.metadata.user_id === 'string') {
        openaiBody.user = anthropicBody.metadata.user_id;
    }

    // tools / tool_choice 仅在最终有有效函数工具时下发
    const tools = convertAnthropicTools(anthropicBody.tools, ctx);
    if (tools && tools.length > 0) {
        openaiBody.tools = tools;
        const retainedNames = new Set(tools.map(t => t.function.name));
        let toolChoice = convertAnthropicToolChoice(anthropicBody.tool_choice, ctx);
        if (toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'function'
                && !retainedNames.has(toolChoice.function.name)) {
            toolChoice = undefined;
        }
        if (toolChoice) openaiBody.tool_choice = toolChoice;
        const rawChoice = anthropicBody.tool_choice;
        // choice 因引用未声明/被改名工具而被丢弃时，仍有意保留 parallel_tool_calls:false：
        // 「禁并行」是独立意图，OpenAI 支持无 tool_choice 单独下发，删掉反而丢语义
        if (rawChoice && typeof rawChoice === 'object'
                && rawChoice.disable_parallel_tool_use === true
                && toolChoice !== 'none') {
            openaiBody.parallel_tool_calls = false;
        }
    }

    const serviceTier = mapServiceTier(anthropicBody.service_tier);
    if (serviceTier) openaiBody.service_tier = serviceTier;

    return openaiBody;
}

module.exports = {
    convertContentBlock,
    convertUserContent,
    convertAssistantContent,
    convertAnthropicMessages,
    convertAnthropicTools,
    convertAnthropicToolChoice,
    convertAnthropicToOpenaiRequest,
    convertOpenaiToAnthropicResponse,
    buildAnthropicUsage,
    estimateInputTokens,
    createAnthropicStreamTransformer,
    createModelRewriteStream,
    convertOpenaiErrorToAnthropic
};
