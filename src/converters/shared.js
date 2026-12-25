// converters/shared.js — Chat/Responses 转换共用基础件
const crypto = require('crypto');

// ---- 通用助手 ----

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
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

// ---- 目标分派 ----

/**
 * 按端点协议与后端协议判定转换目标：
 * 仅 anthropic-compat 端点且后端为 openai / openai-responses 时需要转换。
 * 映射 target_protocol 优先于后端 protocol（归一后的现行值由 config 保证）。
 * 返回 'chat' | 'responses' | null。
 */
function conversionTarget(endpoint, backendConfig, mapping = null) {
    if (!endpoint || endpoint.protocol !== 'anthropic-compat' || !backendConfig) return null;
    const protocol = (mapping && mapping.target_protocol) || backendConfig.protocol;
    if (protocol === 'openai') return 'chat';
    if (protocol === 'openai-responses') return 'responses';
    return null;
}

// ---- SSE 与 ID ----

function formatSSE(eventType, data) {
    return `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
}

function newMessageId() {
    return 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
}

function newToolUseId() {
    return 'toolu_' + crypto.randomUUID().replace(/-/g, '');
}

/** JSON.parse 成功且为纯对象才返回，否则 {}。 */
function parseArguments(raw) {
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

// ---- 错误转换 ----

const STATUS_ERROR_MAP = {
    400: 'invalid_request_error',
    401: 'authentication_error',
    403: 'permission_error',
    404: 'not_found_error',
    413: 'request_too_large',
    429: 'rate_limit_error',
    500: 'api_error',
    502: 'api_error',
    503: 'overloaded_error',
    529: 'overloaded_error'
};

const ANTHROPIC_ERROR_TYPES = new Set([
    'invalid_request_error',
    'authentication_error',
    'permission_error',
    'not_found_error',
    'request_too_large',
    'rate_limit_error',
    'api_error',
    'overloaded_error'
]);

/**
 * 上游错误体（OpenAI Chat / Responses 形态）→ Anthropic 错误体。
 * 兼容 {error:{type,message,code}}、{error:"字符串"}、顶层 {message}、null 等输入。
 */
function convertUpstreamErrorToAnthropic(body, statusCode) {
    const b = body && typeof body === 'object' ? body : {};
    const err = b.error;

    let message;
    if (err && typeof err === 'object' && err.message) message = err.message;
    else if (typeof err === 'string' && err) message = err;
    else if (b.message) message = b.message;
    else if (err && err.code) message = err.code;
    else if (statusCode) message = 'HTTP ' + statusCode;
    else message = 'Unknown error';

    const type = err && ANTHROPIC_ERROR_TYPES.has(err.type)
        ? err.type
        : STATUS_ERROR_MAP[statusCode] || 'api_error';

    return { type: 'error', error: { type, message } };
}

// 旧名别名（兼容既有调用）
const convertOpenaiErrorToAnthropic = convertUpstreamErrorToAnthropic;

/**
 * 流内 error 事件 payload 解析失败或非纯对象时的兜底错误体：
 * JSON 字符串取其内容，其余取原始 payload 文本；trim 后为空或恰为 JSON
 * null 字面量时视为缺失，回退 'upstream error'。
 */
function errorFromRawPayload(payload, parsed) {
    const raw = typeof payload === 'string' ? payload.trim() : '';
    let message;
    if (typeof parsed === 'string') message = parsed.trim();
    else message = raw === 'null' ? '' : raw;
    return { error: { type: 'api_error', message: message || 'upstream error' } };
}

// ---- 工具名清洗 / 还原 ----

const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * 工具名不合法（非法字符 / 超长 / 空）时规范化为 [a-zA-Z0-9_-]{1,64}，
 * 并把原名记入 ctx.toolNameMap 以便响应侧还原。
 */
function sanitizeToolName(name, ctx) {
    const raw = String(name ?? '');
    if (TOOL_NAME_RE.test(raw)) return raw;
    const base = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
    const out = base.slice(0, 55) + '_' + hash;
    if (ctx) {
        if (!ctx.toolNameMap) ctx.toolNameMap = new Map();
        ctx.toolNameMap.set(out, raw);
    }
    return out;
}

function restoreToolName(name, ctx) {
    return ctx?.toolNameMap?.get(name) ?? name;
}

// ---- strict schema 规范化 ----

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

// ---- thinking effort 推导 ----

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

// ---- service_tier 映射 ----

// Anthropic 与 OpenAI 取值集不同：auto→auto，standard_only→default，其余不转发
function mapServiceTier(v) {
    if (v === 'auto') return 'auto';
    if (v === 'standard_only') return 'default';
    return undefined;
}

// ---- usage 映射 ----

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

function num(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * Build Anthropic usage from OpenAI Responses usage.
 * input_tokens 在 Responses 里同样是含缓存的总数，需扣除 cached_tokens。
 */
function buildResponsesAnthropicUsage(respUsage) {
    const u = respUsage && typeof respUsage === 'object' ? respUsage : {};
    const input = num(u.input_tokens);
    const cached = num(u.input_tokens_details?.cached_tokens);
    const output = num(u.output_tokens);
    return {
        input_tokens: Math.max(0, input - cached),
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: cached,
        output_tokens: output
    };
}

// ---- Anthropic message 展开为 SSE ----

/**
 * 把完整 Anthropic message 展开为完整 SSE 事件序列（string）。
 * 用于流式请求但上游忽略 stream、回了非流式成功 JSON 的场景。
 */
function anthropicMessageToSse(message) {
    const msg = message && typeof message === 'object' ? message : {};
    const usage = msg.usage || { output_tokens: 0 };
    const events = [];

    events.push(formatSSE('message_start', {
        type: 'message_start',
        message: {
            id: msg.id,
            model: msg.model,
            type: msg.type ?? 'message',
            role: msg.role ?? 'assistant',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage
        }
    }));

    const blocks = Array.isArray(msg.content) ? msg.content : [];
    for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i] && typeof blocks[i] === 'object' ? blocks[i] : {};
        if (block.type === 'text') {
            events.push(formatSSE('content_block_start', {
                type: 'content_block_start', index: i,
                content_block: { type: 'text', text: '' }
            }));
            if (block.text) {
                events.push(formatSSE('content_block_delta', {
                    type: 'content_block_delta', index: i,
                    delta: { type: 'text_delta', text: block.text }
                }));
            }
            events.push(formatSSE('content_block_stop', { type: 'content_block_stop', index: i }));
        } else if (block.type === 'thinking') {
            // 起始块签名恒为空串：非空签名只走 signature_delta（Anthropic 流语义，
            // 下游按起始值 + delta 累加拼接，起始块再带一次会重复）
            events.push(formatSSE('content_block_start', {
                type: 'content_block_start', index: i,
                content_block: { type: 'thinking', thinking: '', signature: '' }
            }));
            if (block.thinking) {
                events.push(formatSSE('content_block_delta', {
                    type: 'content_block_delta', index: i,
                    delta: { type: 'thinking_delta', thinking: block.thinking }
                }));
            }
            if (block.signature) {
                events.push(formatSSE('content_block_delta', {
                    type: 'content_block_delta', index: i,
                    delta: { type: 'signature_delta', signature: block.signature }
                }));
            }
            events.push(formatSSE('content_block_stop', { type: 'content_block_stop', index: i }));
        } else if (block.type === 'tool_use') {
            events.push(formatSSE('content_block_start', {
                type: 'content_block_start', index: i,
                content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} }
            }));
            events.push(formatSSE('content_block_delta', {
                type: 'content_block_delta', index: i,
                delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) }
            }));
            events.push(formatSSE('content_block_stop', { type: 'content_block_stop', index: i }));
        } else {
            events.push(formatSSE('content_block_start', {
                type: 'content_block_start', index: i,
                content_block: block
            }));
            events.push(formatSSE('content_block_stop', { type: 'content_block_stop', index: i }));
        }
    }

    events.push(formatSSE('message_delta', {
        type: 'message_delta',
        delta: {
            stop_reason: msg.stop_reason || 'end_turn',
            stop_sequence: msg.stop_sequence ?? null
        },
        usage
    }));
    events.push(formatSSE('message_stop', { type: 'message_stop' }));

    return events.join('');
}

module.exports = {
    isPlainObject,
    anthropicSystemText,
    conversionTarget,
    formatSSE,
    newMessageId,
    newToolUseId,
    parseArguments,
    convertUpstreamErrorToAnthropic,
    convertOpenaiErrorToAnthropic,
    errorFromRawPayload,
    sanitizeToolName,
    restoreToolName,
    normalizeStrictSchema,
    convertThinkingConfig,
    mapServiceTier,
    buildAnthropicUsage,
    buildResponsesAnthropicUsage,
    anthropicMessageToSse
};
