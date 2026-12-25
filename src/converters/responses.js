// converters/responses.js — Anthropic ↔ OpenAI Responses 协议转换
const {
    sanitizeToolName,
    convertThinkingConfig,
    normalizeStrictSchema,
    mapServiceTier,
    newMessageId,
    newToolUseId,
    restoreToolName,
    parseArguments,
    buildResponsesAnthropicUsage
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

module.exports = {
    convertAnthropicToResponsesRequest,
    convertResponsesToAnthropicResponse
};
