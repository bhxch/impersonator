// converter.js — Anthropic ↔ OpenAI protocol conversion
const { Transform } = require('stream');
const crypto = require('crypto');

/**
 * Convert a single Anthropic content block to OpenAI format.
 */
function convertContentBlock(block) {
    if (block.type === 'text') {
        return { type: 'text', text: block.text };
    }
    if (block.type === 'image') {
        const source = block.source;
        let url;
        if (source.type === 'base64') {
            url = `data:${source.media_type};base64,${source.data}`;
        } else if (source.type === 'url') {
            url = source.url;
        }
        return {
            type: 'image_url',
            image_url: { url, detail: 'auto' }
        };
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
function convertAssistantContent(content) {
    if (typeof content === 'string') {
        return { text: content, tool_calls: undefined };
    }
    if (!Array.isArray(content)) {
        return { text: null, tool_calls: undefined };
    }

    const textParts = content.filter(b => b.type === 'text').map(b => b.text);
    const toolUseBlocks = content.filter(b => b.type === 'tool_use');
    // thinking blocks are simply ignored

    const text = textParts.length > 0 ? textParts.join('') : null;
    const tool_calls = toolUseBlocks.length > 0
        ? toolUseBlocks.map(b => ({
            id: b.id,
            type: 'function',
            function: {
                name: b.name,
                arguments: JSON.stringify(b.input)
            }
        }))
        : undefined;

    return { text, tool_calls };
}

/**
 * Extract text from tool_result content (string or content blocks).
 * 非 text 块不得静默丢弃：tool_reference 带工具名（Claude Code deferred tools /
 * ToolSearch 的真实形态），见 wsl 抓包；其它未知块给类型占位。
 */
function extractToolResultContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        const parts = [];
        for (const b of content) {
            if (typeof b === 'string') { parts.push(b); continue; }
            if (b && typeof b === 'object') {
                if (b.type === 'text' && typeof b.text === 'string') { parts.push(b.text); continue; }
                if (b.type === 'tool_reference') {
                    parts.push('[tool_reference]' + (b.tool_name ? ' ' + b.tool_name : ''));
                    continue;
                }
                if (typeof b.text === 'string') { parts.push(b.text); continue; }
                parts.push('[' + (b.type || '内容') + ']');
                continue;
            }
            parts.push(String(b));
        }
        return parts.join('\n');
    }
    return String(content);
}

/**
 * 系统提示内容（顶层 system 或 messages[] 里的 role=system 消息）→ 纯文本。
 * 真实抓包（wsl）里 Anthropic 请求的 messages[] 含 role=system 消息，内容通常为
 * 字符串或 text 块数组；OpenAI Chat 支持 role=system 消息，不能丢。
 */
function anthropicSystemText(content) {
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

function toolResultContentForUpstream(tr) {
    const content = extractToolResultContent(tr.content);
    // OpenAI tool 消息没有 is_error 字段：用前缀保留错误语义（抓包有 1603 个 is_error=true）
    return tr.is_error === true ? '[tool_error]\n' + content : content;
}

/**
 * Convert Anthropic messages array to OpenAI messages array.
 * Handles tool_result expansion into separate messages.
 */
function convertAnthropicMessages(messages) {
    if (!messages || !Array.isArray(messages)) return [];

    const result = [];
    for (const msg of messages) {
        if (msg.role === 'user') {
            // Check if content contains tool_result blocks
            if (Array.isArray(msg.content)) {
                const toolResults = msg.content.filter(b => b.type === 'tool_result');
                const otherContent = msg.content.filter(b => b.type !== 'tool_result');

                // Emit tool messages first
                for (const tr of toolResults) {
                    result.push({
                        role: 'tool',
                        tool_call_id: tr.tool_use_id,
                        content: toolResultContentForUpstream(tr)
                    });
                }

                // Emit remaining user content if any
                if (otherContent.length > 0) {
                    const converted = convertUserContent(otherContent);
                    result.push({ role: 'user', content: converted });
                }
            } else {
                result.push({ role: 'user', content: convertUserContent(msg.content) });
            }
        } else if (msg.role === 'assistant') {
            const { text, tool_calls } = convertAssistantContent(msg.content);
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
 */
function convertAnthropicTools(tools) {
    if (!tools || !Array.isArray(tools)) return undefined;
    return tools.map(tool => ({
        type: 'function',
        function: {
            name: tool.name,
            ...(tool.description ? { description: tool.description } : {}),
            parameters: tool.input_schema
        }
    }));
}

/**
 * Convert Anthropic tool_choice to OpenAI format.
 */
function convertAnthropicToolChoice(toolChoice) {
    if (!toolChoice) return undefined;
    if (toolChoice === 'auto') return 'auto';
    if (toolChoice === 'any') return 'required';
    if (toolChoice === 'none') return 'none';
    if (typeof toolChoice === 'object' && toolChoice.type === 'tool') {
        return { type: 'function', function: { name: toolChoice.name } };
    }
    return undefined;
}

const FINISH_REASON_MAP = {
    stop: 'end_turn',
    length: 'max_tokens',
    tool_calls: 'tool_use',
    content_filter: 'end_turn'
};

const STATUS_ERROR_MAP = {
    400: 'invalid_request_error',
    401: 'authentication_error',
    403: 'permission_error',
    404: 'not_found_error',
    429: 'rate_limit_error',
    500: 'api_error',
    502: 'api_error',
    529: 'overloaded_error',
    503: 'overloaded_error'
};

/**
 * Build Anthropic usage from OpenAI usage.
 *
 * OpenAI's prompt_tokens is a TOTAL that already includes cached tokens
 * (prompt_tokens_details.cached_tokens and cache_creation_input_tokens),
 * whereas Anthropic's input_tokens semantics EXCLUDES them — cache hits/writes
 * are reported separately as cache_read_input_tokens / cache_creation_input_tokens.
 * Naively assigning prompt_tokens -> input_tokens double-counts the cache part.
 * Ref: https://github.com/QuantumNous/new-api/issues/4395
 */
// 借鉴 APISIX openai-chat 的缓存口径：Details 优先，兼容 DeepSeek 的
// prompt_cache_hit_tokens，以及多种厂商的 cache_creation 别名。
const CACHE_CREATION_DETAIL_KEYS = [
    'cache_creation_tokens', 'cache_write_tokens', 'cache_creation_input_tokens'
];

function cacheReadTokens(oaiUsage) {
    if (!oaiUsage || typeof oaiUsage !== 'object') return 0;
    const details = oaiUsage.prompt_tokens_details;
    if (details && typeof details === 'object' && typeof details.cached_tokens === 'number') {
        return details.cached_tokens;
    }
    if (typeof oaiUsage.prompt_cache_hit_tokens === 'number') {
        return oaiUsage.prompt_cache_hit_tokens;
    }
    return 0;
}

function cacheCreationTokens(oaiUsage) {
    if (!oaiUsage || typeof oaiUsage !== 'object') return 0;
    const top = oaiUsage.cache_creation_input_tokens;
    if (typeof top === 'number' && top > 0) return top;
    const details = oaiUsage.prompt_tokens_details;
    if (details && typeof details === 'object') {
        for (const key of CACHE_CREATION_DETAIL_KEYS) {
            const v = details[key];
            if (typeof v === 'number' && v > 0) return v;
        }
    }
    return 0;
}

function buildAnthropicUsage(oaiUsage) {
    const promptTokens = oaiUsage?.prompt_tokens || 0;
    const cacheRead = cacheReadTokens(oaiUsage);
    const cacheCreation = cacheCreationTokens(oaiUsage);
    return {
        input_tokens: Math.max(0, promptTokens - cacheRead - cacheCreation),
        cache_creation_input_tokens: cacheCreation,
        cache_read_input_tokens: cacheRead,
        output_tokens: oaiUsage?.completion_tokens || 0
    };
}

/**
 * Rough estimate of input token count for an Anthropic request body.
 * Only a placeholder for message_start.usage.input_tokens in streaming — the
 * accurate value arrives later via stream_options.include_usage and is patched
 * into message_delta. Counts chars/4 over system + messages + tools.
 */
function estimateInputTokens(anthropicBody) {
    const parts = [anthropicBody?.system, anthropicBody?.messages, anthropicBody?.tools]
        .filter(p => p !== undefined && p !== null);
    return Math.ceil(JSON.stringify(parts).length / 4);
}

/**
 * Convert an OpenAI non-streaming response to Anthropic format.
 * `model` 可选：覆盖响应中的模型名（endpoint.responseModel=requested 时传客户端请求名），
 * 缺省透传 openaiRes.model。
 */
function convertOpenaiToAnthropicResponse(openaiRes, model) {
    const choice = openaiRes.choices[0];
    const message = choice.message;
    const content = [];

    if (message.reasoning_content) {
        content.push({ type: 'thinking', thinking: message.reasoning_content });
    }
    if (message.content) {
        content.push({ type: 'text', text: message.content });
    }
    if (message.tool_calls) {
        for (const tc of message.tool_calls) {
            let input;
            try { input = JSON.parse(tc.function.arguments); } catch { input = {}; }
            content.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
        }
    }

    return {
        id: 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24),
        type: 'message',
        role: 'assistant',
        content,
        model: model || openaiRes.model,
        stop_reason: FINISH_REASON_MAP[choice.finish_reason] || 'end_turn',
        stop_sequence: null,
        usage: buildAnthropicUsage(openaiRes.usage)
    };
}

function formatSSE(eventType, data) {
    return `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
}

const EMPTY_BUF = Buffer.alloc(0);

/**
 * Create a Transform stream that converts OpenAI SSE chunks to Anthropic SSE events.
 * Uses Buffer-based accumulation to correctly handle UTF-8 multi-byte characters
 * split across chunk boundaries. Direct push avoids batch join overhead.
 *
 * `model`: 固定写到 message_start 的模型名；传 null 则跟随上游 chunk 中的真实模型名。
 */
function createAnthropicStreamTransformer(model, inputTokens) {
    const msgId = 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
    let sentStart = false;
    let contentBlockIndex = -1;
    let currentBlockType = null;
    let outputTokens = 0;
    let streamDone = false;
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

    // 结束流：发 content_block_stop(所有未关闭块) + message_delta(真实 usage) + message_stop。
    // 刻意延迟到此处(而非 finish_reason 时)是为了纳入 OpenAI stream_options.include_usage
    // 在末尾 chunk 返回的真实 usage(prompt_tokens / completion_tokens / cached_tokens)，
    // 让官方 SDK 能在 message_delta 拿到准确的 input/output tokens。
    function finalize(stream, stopReason) {
        if (streamDone) return;
        streamDone = true;
        closeAllOpenBlocks(stream);
        // 有真实 usage 则用(并扣除缓存)，否则退回到 delta 块计数累加值
        const usage = upstreamUsage ? buildAnthropicUsage(upstreamUsage) : { output_tokens: outputTokens };
        stream.push(formatSSE('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: stopReason || 'end_turn', stop_sequence: null },
            usage
        }));
        stream.push(formatSSE('message_stop', { type: 'message_stop' }));
    }

    function processSSEBlock(block, stream) {
        const lines = block.split('\n');
        for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const data = line.slice(6).trim();
            if (data === '[DONE]') {
                finalize(stream, pendingStopReason);
                continue;
            }
            let parsed;
            try { parsed = JSON.parse(data); } catch { continue; }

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

            if (!sentStart) {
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

            const delta = choice.delta || {};

            if (choice.finish_reason) {
                // 暂存 stop_reason，不立即结束：等后续 usage chunk / [DONE] / flush
                pendingStopReason = FINISH_REASON_MAP[choice.finish_reason] || 'end_turn';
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
                        content_block: { type: 'thinking', thinking: '' }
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
                                content_block: { type: 'tool_use', id: tc.id || '', name: tc.function.name, input: {} }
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
                                    content_block: { type: 'tool_use', id: tc.id || '', name: '', input: {} }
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
            while (!streamDone) {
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
            if (tail.length > 0 && !streamDone) {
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
 * Convert an OpenAI error to Anthropic error format.
 */
function convertOpenaiErrorToAnthropic(openaiError, statusCode) {
    let errorType = 'api_error';
    let message = 'Unknown error';
    if (openaiError?.error) {
        errorType = openaiError.error.type || STATUS_ERROR_MAP[statusCode] || 'api_error';
        message = openaiError.error.message || 'Unknown error';
    } else if (statusCode) {
        errorType = STATUS_ERROR_MAP[statusCode] || 'api_error';
        message = `HTTP ${statusCode}`;
    }
    return { type: 'error', error: { type: errorType, message } };
}

// 借鉴 APISIX：thinking → OpenAI reasoning_effort
// adaptive 的深度由 output_config.effort 决定（原样转发；缺省 medium）；
// enabled 按 budget_tokens 分档；disabled/其它不出字段。
const ADAPTIVE_DEFAULT_EFFORT = 'medium';
const EFFORT_LOW_BUDGET = 1024;
const EFFORT_MEDIUM_BUDGET = 2048;
const EFFORT_HIGH_BUDGET = 4096;

function convertThinkingConfig(thinking, outputConfig) {
    if (!thinking || typeof thinking !== 'object' || Array.isArray(thinking)) return null;
    if (thinking.type === 'adaptive') {
        if (outputConfig && typeof outputConfig === 'object'
                && typeof outputConfig.effort === 'string' && outputConfig.effort !== '') {
            return outputConfig.effort;
        }
        return ADAPTIVE_DEFAULT_EFFORT;
    }
    if (thinking.type !== 'enabled') return null;
    const budget = typeof thinking.budget_tokens === 'number' ? thinking.budget_tokens : 0;
    if (budget >= EFFORT_HIGH_BUDGET) return 'high';
    if (budget >= EFFORT_MEDIUM_BUDGET) return 'medium';
    if (budget >= EFFORT_LOW_BUDGET) return 'low';
    return 'minimal';
}

// 借鉴 APISIX：structured outputs 映射为 OpenAI response_format(json_schema, strict)
// OpenAI strict 模式要求每个 object 的 additionalProperties=false 且所有属性
// 都列进 required（递归处理 items / anyOf / oneOf / allOf / $defs / definitions）。
function normalizeStrictSchema(schema) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return;
    if (schema.type === 'object' && schema.properties && typeof schema.properties === 'object'
            && !Array.isArray(schema.properties)) {
        schema.additionalProperties = false;
        const names = Object.keys(schema.properties).sort();
        for (const name of names) normalizeStrictSchema(schema.properties[name]);
        schema.required = names;
    }
    normalizeStrictSchema(schema.items);
    for (const key of ['anyOf', 'oneOf', 'allOf']) {
        if (Array.isArray(schema[key])) {
            for (const sub of schema[key]) normalizeStrictSchema(sub);
        }
    }
    for (const key of ['$defs', 'definitions']) {
        if (schema[key] && typeof schema[key] === 'object' && !Array.isArray(schema[key])) {
            for (const name of Object.keys(schema[key])) normalizeStrictSchema(schema[key][name]);
        }
    }
}

/**
 * Convert a full Anthropic API request body to OpenAI format.
 */
function convertAnthropicToOpenaiRequest(anthropicBody) {
    const messages = [];

    // System prompt handling
    if (anthropicBody.system) {
        const systemContent = anthropicSystemText(anthropicBody.system);
        if (systemContent) messages.push({ role: 'system', content: systemContent });
    }

    // Convert messages
    const convertedMessages = convertAnthropicMessages(anthropicBody.messages || []);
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

    const tools = convertAnthropicTools(anthropicBody.tools);
    if (tools) openaiBody.tools = tools;

    const toolChoice = convertAnthropicToolChoice(anthropicBody.tool_choice);
    if (toolChoice) openaiBody.tool_choice = toolChoice;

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
