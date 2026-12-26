const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const converter = require('../../src/converter');
const { assembleSse } = require('../../src/viewer/sse-assemble');

describe('conversionTarget', () => {
    const { conversionTarget } = converter;

    it('should map anthropic-compat endpoint targets by backend protocol', () => {
        assert.equal(conversionTarget({ protocol: 'anthropic-compat' }, { protocol: 'openai' }), 'chat');
        assert.equal(conversionTarget({ protocol: 'anthropic-compat' }, { protocol: 'openai-responses' }), 'responses');
        assert.equal(conversionTarget({ protocol: 'anthropic-compat' }, { protocol: 'anthropic' }), null);
        assert.equal(conversionTarget({ protocol: 'passthrough' }, { protocol: 'openai' }), null);
        assert.equal(conversionTarget({ protocol: 'anthropic-compat' }, null), null);
    });

    it('mapping.target_protocol 覆盖后端 protocol;缺省/无映射跟随后端', () => {
        const ep = { protocol: 'anthropic-compat' };
        assert.equal(conversionTarget(ep, { protocol: 'openai' }, { target_protocol: 'openai-responses' }), 'responses');
        assert.equal(conversionTarget(ep, { protocol: 'openai-responses' }, { target_protocol: 'openai' }), 'chat');
        assert.equal(conversionTarget(ep, { protocol: 'openai' }, { target_protocol: 'anthropic' }), null);
        assert.equal(conversionTarget(ep, { protocol: 'openai' }, { pattern: 'x' }), 'chat');
        assert.equal(conversionTarget(ep, { protocol: 'openai' }, null), 'chat');
        assert.equal(conversionTarget(ep, null, { target_protocol: 'openai' }), null, '缺后端配置仍直接 null');
        assert.equal(conversionTarget({ protocol: 'passthrough' }, { protocol: 'openai' }, { target_protocol: 'openai-responses' }), null);
    });
});

describe('convertUpstreamErrorToAnthropic', () => {
    const { convertUpstreamErrorToAnthropic, convertOpenaiErrorToAnthropic } = converter;

    it('should keep valid Anthropic error type', () => {
        assert.deepEqual(
            convertUpstreamErrorToAnthropic({ error: { type: 'invalid_request_error', message: 'bad' } }, 400),
            { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } }
        );
    });

    it('should normalize unknown upstream error type by status code', () => {
        assert.equal(
            convertUpstreamErrorToAnthropic({ error: { type: 'insufficient_quota', message: 'quota' } }, 429).error.type,
            'rate_limit_error'
        );
    });

    it('should accept string error, top-level message, empty error and 413 status', () => {
        assert.deepEqual(
            convertUpstreamErrorToAnthropic({ error: 'boom' }, 400).error,
            { type: 'invalid_request_error', message: 'boom' }
        );
        assert.deepEqual(
            convertUpstreamErrorToAnthropic({ message: 'top' }, 500).error,
            { type: 'api_error', message: 'top' }
        );
        assert.deepEqual(
            convertUpstreamErrorToAnthropic({ error: {} }, 500).error,
            { type: 'api_error', message: 'HTTP 500' }
        );
        assert.deepEqual(
            convertUpstreamErrorToAnthropic(null, 413).error,
            { type: 'request_too_large', message: 'HTTP 413' }
        );
    });

    it('should keep convertOpenaiErrorToAnthropic as alias', () => {
        assert.equal(convertOpenaiErrorToAnthropic, convertUpstreamErrorToAnthropic);
    });
});

describe('sanitizeToolName / restoreToolName', () => {
    const { sanitizeToolName, restoreToolName } = converter;

    it('should keep valid name untouched and not create a map', () => {
        const ctx = {};
        assert.equal(sanitizeToolName('get_weather', ctx), 'get_weather');
        assert.equal(ctx.toolNameMap, undefined, '合法名不建映射');
    });

    it('should sanitize invalid name, record mapping and restore it', () => {
        const ctx = {};
        const s = sanitizeToolName('get weather!', ctx);
        assert.match(s, /^[a-zA-Z0-9_-]{1,64}$/);
        assert.equal(ctx.toolNameMap.get(s), 'get weather!');
        assert.equal(restoreToolName(s, ctx), 'get weather!');
    });

    it('should truncate long name with stable hash suffix', () => {
        const long = sanitizeToolName('a'.repeat(80), {});
        assert.equal(long.length, 64);
        assert.equal(sanitizeToolName('a'.repeat(80), {}), long, '同输入稳定');
    });

    it('should pass unknown name through restore', () => {
        const ctx = {};
        sanitizeToolName('get weather!', ctx);
        assert.equal(restoreToolName('unknown_tool', ctx), 'unknown_tool');
    });
});

describe('mapServiceTier / parseArguments / buildResponsesAnthropicUsage / new ids', () => {
    const {
        mapServiceTier,
        parseArguments,
        buildResponsesAnthropicUsage,
        newMessageId,
        newToolUseId
    } = converter;

    it('should map service tier values', () => {
        assert.equal(mapServiceTier('auto'), 'auto');
        assert.equal(mapServiceTier('standard_only'), 'default');
        assert.equal(mapServiceTier('flex'), undefined);
    });

    it('should parse arguments only for plain objects', () => {
        assert.deepEqual(parseArguments('{"a":1}'), { a: 1 });
        assert.deepEqual(parseArguments('[1]'), {});
        assert.deepEqual(parseArguments('x'), {});
    });

    it('should build Anthropic usage from Responses usage', () => {
        assert.deepEqual(
            buildResponsesAnthropicUsage({
                input_tokens: 100,
                input_tokens_details: { cached_tokens: 40 },
                output_tokens: 7
            }),
            { input_tokens: 60, cache_creation_input_tokens: 0, cache_read_input_tokens: 40, output_tokens: 7 }
        );
        assert.deepEqual(
            buildResponsesAnthropicUsage(undefined),
            { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }
        );
    });

    it('should generate message and tool use ids', () => {
        assert.match(newMessageId(), /^msg_[0-9a-f]{24}$/);
        assert.match(newToolUseId(), /^toolu_/);
    });
});

describe('anthropicMessageToSse', () => {
    const { anthropicMessageToSse } = converter;

    it('should round-trip a message through sse-assemble', () => {
        const msg = {
            id: 'msg_1', type: 'message', role: 'assistant', model: 'm',
            stop_reason: 'tool_use', stop_sequence: null,
            content: [
                { type: 'thinking', thinking: '想', signature: '' },
                { type: 'text', text: '你好' },
                { type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } }
            ],
            usage: { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 3 }
        };
        const r = assembleSse(anthropicMessageToSse(msg), {});
        assert.equal(r.family, 'anthropic');
        assert.equal(r.ok, true);
        assert.deepEqual(r.result.content, msg.content);
        assert.equal(r.result.stop_reason, 'tool_use');
        assert.equal(r.result.usage.output_tokens, 3);
    });

    it('should not duplicate a non-empty thinking signature', () => {
        const msg = {
            id: 'msg_2', type: 'message', role: 'assistant', model: 'm',
            stop_reason: 'end_turn', stop_sequence: null,
            content: [{ type: 'thinking', thinking: '想', signature: 'SIG-REAL' }],
            usage: { input_tokens: 1, output_tokens: 1 }
        };
        const sse = anthropicMessageToSse(msg);
        assert.match(sse, /"signature":"SIG-REAL"/);
        const r = assembleSse(sse, {});
        assert.equal(r.family, 'anthropic');
        assert.equal(r.ok, true);
        assert.deepEqual(r.result.content, msg.content);
        assert.equal(r.result.content[0].signature, 'SIG-REAL');
    });
});
