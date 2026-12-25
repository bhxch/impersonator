const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const converter = require('../../src/converter');

const { convertAnthropicToResponsesRequest, convertResponsesToAnthropicResponse } = converter;

const SIMPLE_MESSAGES = [{ role: 'user', content: 'hi' }];

describe('convertAnthropicToResponsesRequest', () => {
    it('should be exported through src/converter facade', () => {
        assert.equal(typeof convertAnthropicToResponsesRequest, 'function');
    });

    it('should convert minimal request with exact whitelist keys', () => {
        const result = convertAnthropicToResponsesRequest({
            model: 'm',
            max_tokens: 100,
            messages: [{ role: 'user', content: 'hi' }],
            stream: true
        });
        assert.deepEqual(result, {
            model: 'm',
            input: [{ role: 'user', content: 'hi' }],
            max_output_tokens: 100,
            stream: true,
            store: false
        });
        assert.equal('stream_options' in result, false);
    });

    describe('system → instructions', () => {
        it('should map system string as-is', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                system: 'You are terse.',
                messages: SIMPLE_MESSAGES
            });
            assert.deepEqual(result, {
                model: 'm',
                instructions: 'You are terse.',
                input: [{ role: 'user', content: 'hi' }],
                store: false
            });
        });

        it('should join text blocks of system array with newline and ignore non-text blocks', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                system: [
                    { type: 'text', text: 'first', cache_control: { type: 'ephemeral' } },
                    { type: 'image', source: { type: 'url', url: 'https://x/i.png' } },
                    { type: 'text', text: 'second' }
                ],
                messages: SIMPLE_MESSAGES
            });
            assert.equal(result.instructions, 'first\nsecond');
        });

        it('should omit instructions when system has only non-text blocks', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                system: [{ type: 'image', source: { type: 'url', url: 'https://x/i.png' } }],
                messages: SIMPLE_MESSAGES
            });
            assert.equal('instructions' in result, false);
        });
    });

    describe('messages → input blocks', () => {
        it('should map user/assistant text and preserve system role', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: [
                    {
                        role: 'user',
                        content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }]
                    },
                    {
                        role: 'assistant',
                        content: [{ type: 'text', text: 'world', citations: [{ text: 'c' }] }]
                    },
                    { role: 'system', content: 'sys prompt' },
                    { role: 'system', content: [{ type: 'text', text: 'sys blocks' }] }
                ]
            });
            assert.deepEqual(result.input, [
                { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
                { role: 'assistant', content: [{ type: 'output_text', text: 'world' }] },
                { role: 'system', content: 'sys prompt' },
                { role: 'system', content: [{ type: 'input_text', text: 'sys blocks' }] }
            ]);
        });

        it('should map image blocks with base64/url sources and skip file sources', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
                        { type: 'image', source: { type: 'url', url: 'https://x/i.png' } },
                        { type: 'image', source: { type: 'file', file_id: 'file_1' } }
                    ]
                }]
            });
            assert.deepEqual(result.input, [{
                role: 'user',
                content: [
                    { type: 'input_image', image_url: 'data:image/png;base64,abc', detail: 'auto' },
                    { type: 'input_image', image_url: 'https://x/i.png', detail: 'auto' }
                ]
            }]);
        });

        it('should map document blocks for text/base64/url sources', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'document', source: { type: 'text', data: 'plain doc' } },
                        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'pdf' } },
                        {
                            type: 'document',
                            title: 'report.pdf',
                            source: { type: 'base64', media_type: 'application/pdf', data: 'pdf2' }
                        },
                        { type: 'document', source: { type: 'url', url: 'https://x/d' } },
                        { type: 'document', source: { type: 'file', file_id: 'file_1' } }
                    ]
                }]
            });
            assert.deepEqual(result.input, [{
                role: 'user',
                content: [
                    { type: 'input_text', text: 'plain doc' },
                    { type: 'input_file', file_data: 'data:application/pdf;base64,pdf', filename: 'document' },
                    { type: 'input_file', file_data: 'data:application/pdf;base64,pdf2', filename: 'report.pdf' },
                    { type: 'input_file', file_url: 'https://x/d' }
                ]
            }]);
        });

        it('should map tool_use blocks to function_call items with stringified arguments', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: [{
                    role: 'assistant',
                    content: [
                        { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } },
                        { type: 'tool_use', id: 'call_2', name: 'ping', input: null },
                        { type: 'tool_use', id: 'call_3', name: 'noop' }
                    ]
                }]
            });
            assert.deepEqual(result.input, [
                { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' },
                { type: 'function_call', call_id: 'call_2', name: 'ping', arguments: '{}' },
                { type: 'function_call', call_id: 'call_3', name: 'noop', arguments: '{}' }
            ]);
        });

        it('should map tool_result string content to function_call_output', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'tool_result', tool_use_id: 'call_1', content: 'sunny' },
                        { type: 'tool_result', tool_use_id: 'call_2', content: [] }
                    ]
                }]
            });
            assert.deepEqual(result.input, [
                { type: 'function_call_output', call_id: 'call_1', output: 'sunny' },
                { type: 'function_call_output', call_id: 'call_2', output: '' }
            ]);
        });

        it('should map tool_result parts including media, tool_reference and unknown placeholders', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: [{
                    role: 'user',
                    content: [{
                        type: 'tool_result',
                        tool_use_id: 'call_1',
                        content: [
                            { type: 'text', text: 'result text' },
                            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'img' } },
                            { type: 'image', source: { type: 'url', url: 'https://x/i.png' } },
                            { type: 'document', source: { type: 'text', data: 'doc text' } },
                            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'pdf' } },
                            { type: 'document', source: { type: 'url', url: 'https://x/d' } },
                            { type: 'tool_reference', tool_name: 'fn' },
                            { type: 'weird' }
                        ]
                    }]
                }]
            });
            assert.deepEqual(result.input, [{
                type: 'function_call_output',
                call_id: 'call_1',
                output: [
                    { type: 'input_text', text: 'result text' },
                    { type: 'input_image', image_url: 'data:image/png;base64,img', detail: 'auto' },
                    { type: 'input_image', image_url: 'https://x/i.png', detail: 'auto' },
                    { type: 'input_text', text: 'doc text' },
                    { type: 'input_file', file_data: 'data:application/pdf;base64,pdf', filename: 'document' },
                    { type: 'input_file', file_url: 'https://x/d' },
                    { type: 'input_text', text: '[tool_reference] fn' },
                    { type: 'input_text', text: '[weird]' }
                ]
            }]);
        });

        it('should preserve [tool_error] prefix for string and parts tool_result content', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'tool_result', tool_use_id: 'c1', is_error: true, content: 'boom' },
                        { type: 'tool_result', tool_use_id: 'c2', is_error: false, content: 'ok' },
                        {
                            type: 'tool_result',
                            tool_use_id: 'c3',
                            is_error: true,
                            content: [
                                { type: 'text', text: 'bad' },
                                { type: 'tool_reference', tool_name: 'fn' }
                            ]
                        }
                    ]
                }]
            });
            assert.deepEqual(result.input, [
                { type: 'function_call_output', call_id: 'c1', output: '[tool_error]\nboom' },
                { type: 'function_call_output', call_id: 'c2', output: 'ok' },
                {
                    type: 'function_call_output',
                    call_id: 'c3',
                    output: [
                        { type: 'input_text', text: '[tool_error]' },
                        { type: 'input_text', text: 'bad' },
                        { type: 'input_text', text: '[tool_reference] fn' }
                    ]
                }
            ]);
        });

        it('should skip thinking/redacted_thinking/unknown blocks and empty messages', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: [
                    {
                        role: 'assistant',
                        content: [
                            { type: 'thinking', thinking: 'hmm', signature: 'sig' },
                            { type: 'redacted_thinking', data: 'opaque' },
                            { type: 'weird' },
                            { type: 'text', text: 'answer' }
                        ]
                    },
                    { role: 'assistant', content: [{ type: 'thinking', thinking: 'only' }] },
                    { role: 'user', content: [] },
                    { role: 'user', content: [{ type: 'image', source: { type: 'file', file_id: 'f' } }] },
                    { role: '', content: 'no role' },
                    {}
                ]
            });
            assert.deepEqual(result.input, [
                { role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] }
            ]);
        });

        it('should preserve block order by flushing message content before tool items', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: [
                    {
                        role: 'assistant',
                        content: [
                            { type: 'text', text: 'Let me check' },
                            { type: 'tool_use', id: 'call_1', name: 'search', input: { q: 'x' } },
                            { type: 'text', text: 'after tool' }
                        ]
                    },
                    {
                        role: 'user',
                        content: [
                            { type: 'tool_result', tool_use_id: 'call_1', content: 'found' },
                            { type: 'text', text: 'next' }
                        ]
                    }
                ]
            });
            assert.deepEqual(result.input, [
                { role: 'assistant', content: [{ type: 'output_text', text: 'Let me check' }] },
                { type: 'function_call', call_id: 'call_1', name: 'search', arguments: '{"q":"x"}' },
                { role: 'assistant', content: [{ type: 'output_text', text: 'after tool' }] },
                { type: 'function_call_output', call_id: 'call_1', output: 'found' },
                { role: 'user', content: [{ type: 'input_text', text: 'next' }] }
            ]);
        });
    });

    describe('tools / tool_choice', () => {
        it('should keep only function tools with plain object input_schema and drop extra fields', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: SIMPLE_MESSAGES,
                tools: [
                    { type: 'web_search_20250305', name: 'web_search' },
                    { name: 'no_schema' },
                    { name: 'bad_schema', input_schema: ['not', 'object'] },
                    {
                        name: 'get_weather',
                        description: 'Get weather',
                        input_schema: { type: 'object', properties: { city: { type: 'string' } } },
                        strict: true,
                        defer_loading: true,
                        cache_control: { type: 'ephemeral' }
                    },
                    { name: 'no_desc', input_schema: { type: 'object' } }
                ]
            });
            assert.deepEqual(result.tools, [
                {
                    type: 'function',
                    name: 'get_weather',
                    description: 'Get weather',
                    parameters: { type: 'object', properties: { city: { type: 'string' } } }
                },
                {
                    type: 'function',
                    name: 'no_desc',
                    parameters: { type: 'object' }
                }
            ]);
            assert.equal('tool_choice' in result, false);
            assert.equal('parallel_tool_calls' in result, false);
        });

        it('should map string and object tool_choice forms', () => {
            const base = {
                model: 'm',
                messages: SIMPLE_MESSAGES,
                tools: [{ name: 'get_weather', input_schema: { type: 'object' } }]
            };
            const cases = [
                ['auto', 'auto'],
                ['any', 'required'],
                ['none', 'none'],
                [{ type: 'auto' }, 'auto'],
                [{ type: 'any' }, 'required'],
                [{ type: 'none' }, 'none'],
                [{ type: 'tool', name: 'get_weather' }, { type: 'function', name: 'get_weather' }]
            ];
            for (const [choice, expected] of cases) {
                const result = convertAnthropicToResponsesRequest({ ...base, tool_choice: choice });
                assert.deepEqual(result.tool_choice, expected, JSON.stringify(choice));
                assert.equal('parallel_tool_calls' in result, false, JSON.stringify(choice));
            }
        });

        it('should map disable_parallel_tool_use to parallel_tool_calls:false unless choice is none', () => {
            const base = {
                model: 'm',
                messages: SIMPLE_MESSAGES,
                tools: [{ name: 'get_weather', input_schema: { type: 'object' } }]
            };
            const auto = convertAnthropicToResponsesRequest({
                ...base,
                tool_choice: { type: 'auto', disable_parallel_tool_use: true }
            });
            assert.equal(auto.tool_choice, 'auto');
            assert.equal(auto.parallel_tool_calls, false);

            const none = convertAnthropicToResponsesRequest({
                ...base,
                tool_choice: { type: 'none', disable_parallel_tool_use: true }
            });
            assert.equal(none.tool_choice, 'none');
            assert.equal('parallel_tool_calls' in none, false);
        });

        it('should omit tools/tool_choice/parallel_tool_calls when no valid tools', () => {
            for (const tools of [[], [{ type: 'web_search_20250305', name: 'web_search' }]]) {
                const result = convertAnthropicToResponsesRequest({
                    model: 'm',
                    messages: SIMPLE_MESSAGES,
                    tools,
                    tool_choice: { type: 'auto', disable_parallel_tool_use: true }
                });
                assert.equal('tools' in result, false);
                assert.equal('tool_choice' in result, false);
                assert.equal('parallel_tool_calls' in result, false);
            }
        });

        it('should omit tool_choice pointing to an undeclared tool', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: SIMPLE_MESSAGES,
                tools: [{ name: 'get_weather', input_schema: { type: 'object' } }],
                tool_choice: { type: 'tool', name: 'missing_tool' }
            });
            assert.equal('tool_choice' in result, false);
        });
    });

    describe('thinking → reasoning', () => {
        it('should map adaptive with output_config.effort as-is', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: SIMPLE_MESSAGES,
                thinking: { type: 'adaptive' },
                output_config: { effort: 'high' }
            });
            assert.deepEqual(result, {
                model: 'm',
                input: [{ role: 'user', content: 'hi' }],
                reasoning: { effort: 'high', summary: 'detailed' },
                store: false
            });
        });

        it('should default adaptive effort to medium', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: SIMPLE_MESSAGES,
                thinking: { type: 'adaptive' }
            });
            assert.deepEqual(result.reasoning, { effort: 'medium', summary: 'detailed' });
        });

        it('should derive effort from enabled budget_tokens', () => {
            for (const [budget, effort] of [[2048, 'medium'], [4096, 'high']]) {
                const result = convertAnthropicToResponsesRequest({
                    model: 'm',
                    messages: SIMPLE_MESSAGES,
                    thinking: { type: 'enabled', budget_tokens: budget }
                });
                assert.deepEqual(result.reasoning, { effort, summary: 'detailed' }, `budget=${budget}`);
            }
        });

        it('should omit reasoning when thinking is disabled or missing', () => {
            for (const body of [
                { model: 'm', messages: SIMPLE_MESSAGES, thinking: { type: 'disabled' } },
                { model: 'm', messages: SIMPLE_MESSAGES }
            ]) {
                const result = convertAnthropicToResponsesRequest(body);
                assert.equal('reasoning' in result, false);
            }
        });
    });

    describe('structured outputs → text.format', () => {
        it('should prefer output_format and normalize strict schema on a copy', () => {
            const schema = {
                type: 'object',
                properties: {
                    b: { type: 'string' },
                    a: { type: 'number' }
                }
            };
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: SIMPLE_MESSAGES,
                output_format: { type: 'json_schema', schema },
                output_config: {
                    format: {
                        type: 'json_schema',
                        schema: { type: 'object', properties: { z: { type: 'string' } } }
                    }
                }
            });
            assert.deepEqual(result.text, {
                format: {
                    type: 'json_schema',
                    name: 'structured_output',
                    schema: {
                        type: 'object',
                        properties: {
                            a: { type: 'number' },
                            b: { type: 'string' }
                        },
                        required: ['a', 'b'],
                        additionalProperties: false
                    },
                    strict: true
                }
            });
            assert.equal('output_format' in result, false);
            assert.equal('output_config' in result, false);
            assert.deepEqual(schema, {
                type: 'object',
                properties: {
                    b: { type: 'string' },
                    a: { type: 'number' }
                }
            }, '输入 schema 不应被修改');
        });

        it('should fall back to output_config.format', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: SIMPLE_MESSAGES,
                output_config: {
                    format: {
                        type: 'json_schema',
                        schema: { type: 'object', properties: { x: { type: 'string' } } }
                    }
                }
            });
            assert.deepEqual(result.text.format, {
                type: 'json_schema',
                name: 'structured_output',
                schema: {
                    type: 'object',
                    properties: { x: { type: 'string' } },
                    required: ['x'],
                    additionalProperties: false
                },
                strict: true
            });
        });

        it('should omit text when schema is missing or empty', () => {
            for (const body of [
                { model: 'm', messages: SIMPLE_MESSAGES },
                { model: 'm', messages: SIMPLE_MESSAGES, output_format: { type: 'json_schema' } },
                { model: 'm', messages: SIMPLE_MESSAGES, output_format: { type: 'json_schema', schema: {} } },
                { model: 'm', messages: SIMPLE_MESSAGES, output_format: { type: 'text' } }
            ]) {
                const result = convertAnthropicToResponsesRequest(body);
                assert.equal('text' in result, false);
            }
        });
    });

    describe('metadata / service_tier / whitelist', () => {
        it('should map string metadata.user_id to user and drop other metadata', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: SIMPLE_MESSAGES,
                metadata: { user_id: 'user-123', other: 'x' }
            });
            assert.equal(result.user, 'user-123');
            assert.equal('metadata' in result, false);

            const nonString = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: SIMPLE_MESSAGES,
                metadata: { user_id: 42 }
            });
            assert.equal('user' in nonString, false);
        });

        it('should map service_tier and drop unknown values', () => {
            const auto = convertAnthropicToResponsesRequest({
                model: 'm', messages: SIMPLE_MESSAGES, service_tier: 'auto'
            });
            assert.equal(auto.service_tier, 'auto');

            const standard = convertAnthropicToResponsesRequest({
                model: 'm', messages: SIMPLE_MESSAGES, service_tier: 'standard_only'
            });
            assert.equal(standard.service_tier, 'default');

            const unknown = convertAnthropicToResponsesRequest({
                model: 'm', messages: SIMPLE_MESSAGES, service_tier: 'priority'
            });
            assert.equal('service_tier' in unknown, false);
        });

        it('should drop non-whitelisted Anthropic fields and force store:false', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: [{
                    role: 'user',
                    content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }]
                }],
                max_tokens: 42,
                temperature: 0.2,
                top_p: 0.9,
                stream: false,
                stop_sequences: ['END'],
                top_k: 40,
                cache_control: { type: 'ephemeral' },
                context_management: { edits: [] },
                mcp_servers: [{ type: 'url', url: 'https://mcp' }],
                container: 'c1',
                include: ['reasoning.encrypted_content'],
                truncation: 'auto',
                previous_response_id: 'resp_1',
                background: true,
                store: true,
                metadata: { user_id: 'u' }
            });
            assert.deepEqual(result, {
                model: 'm',
                input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
                max_output_tokens: 42,
                temperature: 0.2,
                top_p: 0.9,
                stream: false,
                user: 'u',
                store: false
            });
            for (const key of [
                'stop_sequences', 'top_k', 'cache_control', 'context_management', 'mcp_servers',
                'container', 'include', 'truncation', 'previous_response_id', 'background',
                'stream_options', 'metadata'
            ]) {
                assert.equal(key in result, false, key);
            }
        });

        it('should only forward numeric/boolean scalar fields of matching type', () => {
            const result = convertAnthropicToResponsesRequest({
                model: 'm',
                messages: SIMPLE_MESSAGES,
                max_tokens: '100',
                temperature: '0.5',
                top_p: 0.5,
                stream: 'true'
            });
            assert.equal('max_output_tokens' in result, false);
            assert.equal('temperature' in result, false);
            assert.equal(result.top_p, 0.5);
            assert.equal('stream' in result, false);
        });
    });

    it('should sanitize tool names and record mapping in ctx.toolNameMap', () => {
        const ctx = {};
        const result = convertAnthropicToResponsesRequest({
            model: 'm',
            messages: [{
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'call_1', name: 'bad name!', input: {} }]
            }],
            tools: [{ name: 'bad name!', input_schema: { type: 'object' } }],
            tool_choice: { type: 'tool', name: 'bad name!' }
        }, ctx);
        const clean = result.tools[0].name;
        assert.match(clean, /^[a-zA-Z0-9_-]{1,64}$/);
        assert.equal(ctx.toolNameMap.get(clean), 'bad name!');
        assert.equal(result.input[0].name, clean);
        assert.deepEqual(result.tool_choice, { type: 'function', name: clean });
    });
});

const ZERO_USAGE = {
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0
};

describe('convertResponsesToAnthropicResponse', () => {
    it('should be exported through src/converter facade', () => {
        assert.equal(typeof convertResponsesToAnthropicResponse, 'function');
    });

    it('should convert message output_text to text block with passthrough model', () => {
        const result = convertResponsesToAnthropicResponse({
            model: 'gpt-5',
            status: 'completed',
            output: [{
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'hello' }]
            }]
        });
        assert.match(result.id, /^msg_/);
        assert.equal(result.type, 'message');
        assert.equal(result.role, 'assistant');
        assert.equal(result.model, 'gpt-5');
        assert.equal(result.stop_reason, 'end_turn');
        assert.equal(result.stop_sequence, null);
        assert.deepEqual(result.content, [{ type: 'text', text: 'hello' }]);
    });

    it('should map reasoning summary text to thinking with empty signature', () => {
        const result = convertResponsesToAnthropicResponse({
            output: [{
                type: 'reasoning',
                summary: [
                    { type: 'summary_text', text: 'step 1' },
                    { type: 'summary_text', text: 'step 2' }
                ]
            }]
        });
        assert.deepEqual(result.content, [
            { type: 'thinking', thinking: 'step 1\nstep 2', signature: '' }
        ]);
    });

    it('should prefer reasoning content text over summary', () => {
        const result = convertResponsesToAnthropicResponse({
            output: [{
                type: 'reasoning',
                content: [{ type: 'reasoning_text', text: 'raw' }],
                summary: [{ type: 'summary_text', text: 'summary' }]
            }]
        });
        assert.deepEqual(result.content, [
            { type: 'thinking', thinking: 'raw', signature: '' }
        ]);
    });

    it('should skip empty reasoning items', () => {
        const result = convertResponsesToAnthropicResponse({
            output: [
                { type: 'reasoning' },
                { type: 'reasoning', summary: [] },
                {
                    type: 'reasoning',
                    content: [{ type: 'reasoning_text', text: '' }],
                    summary: [{ type: 'summary_text', text: '' }]
                },
                { type: 'message', content: [{ type: 'output_text', text: 'ok' }] }
            ]
        });
        assert.deepEqual(result.content, [{ type: 'text', text: 'ok' }]);
    });

    it('should map output_text and refusal parts to separate text blocks', () => {
        const result = convertResponsesToAnthropicResponse({
            output: [{
                type: 'message',
                role: 'assistant',
                content: [
                    { type: 'output_text', text: 'hello', annotations: [{ type: 'url_citation' }] },
                    { type: 'refusal', refusal: 'cannot comply' },
                    { type: 'refusal', text: 'fallback text' }
                ]
            }]
        });
        assert.deepEqual(result.content, [
            { type: 'text', text: 'hello' },
            { type: 'text', text: 'cannot comply' },
            { type: 'text', text: 'fallback text' }
        ]);
    });

    it('should map function_call to tool_use with call_id priority and parsed arguments', () => {
        const result = convertResponsesToAnthropicResponse({
            output: [{
                type: 'function_call',
                call_id: 'call_1',
                id: 'fc_1',
                name: 'get_weather',
                arguments: '{"city":"Paris"}'
            }]
        });
        assert.deepEqual(result.content, [{
            type: 'tool_use',
            id: 'call_1',
            name: 'get_weather',
            input: { city: 'Paris' }
        }]);
        assert.equal(result.stop_reason, 'tool_use');
    });

    it('should fall back to item id then generated toolu_ id and default bad arguments to {}', () => {
        const byId = convertResponsesToAnthropicResponse({
            output: [{ type: 'function_call', id: 'fc_2', name: 'x', arguments: '{bad' }]
        });
        assert.deepEqual(byId.content, [
            { type: 'tool_use', id: 'fc_2', name: 'x', input: {} }
        ]);

        const generated = convertResponsesToAnthropicResponse({
            output: [{ type: 'function_call', name: 'y' }]
        });
        assert.equal(generated.content.length, 1);
        assert.match(generated.content[0].id, /^toolu_/);
        assert.equal(generated.content[0].name, 'y');
        assert.deepEqual(generated.content[0].input, {});
    });

    it('should restore tool names via ctx and ignore unknown/custom tool items', () => {
        const ctx = { toolNameMap: new Map([['bad_name_abcd1234', 'bad name!']]) };
        const result = convertResponsesToAnthropicResponse({
            output: [
                { type: 'custom_tool_call', call_id: 'c1', name: 'custom', input: 'x' },
                { type: 'web_search_call', id: 'ws1', status: 'completed' },
                { type: 'weird' },
                {
                    type: 'function_call',
                    call_id: 'call_1',
                    name: 'bad_name_abcd1234',
                    arguments: '{}'
                }
            ]
        }, undefined, ctx);
        assert.deepEqual(result.content, [
            { type: 'tool_use', id: 'call_1', name: 'bad name!', input: {} }
        ]);
    });

    it('should preserve output item order across reasoning/message/function_call', () => {
        const result = convertResponsesToAnthropicResponse({
            output: [
                { type: 'reasoning', summary: [{ type: 'summary_text', text: 'think' }] },
                { type: 'message', content: [{ type: 'output_text', text: 'answer' }] },
                { type: 'function_call', call_id: 'call_1', name: 'fn', arguments: '{"a":1}' }
            ]
        });
        assert.deepEqual(result.content, [
            { type: 'thinking', thinking: 'think', signature: '' },
            { type: 'text', text: 'answer' },
            { type: 'tool_use', id: 'call_1', name: 'fn', input: { a: 1 } }
        ]);
    });

    describe('stop_reason', () => {
        const messageOutput = [{
            type: 'message',
            content: [{ type: 'output_text', text: 'hi' }]
        }];
        const functionOutput = [{
            type: 'function_call',
            call_id: 'call_1',
            name: 'fn',
            arguments: '{}'
        }];

        it('should return end_turn for completed without tool_use', () => {
            const result = convertResponsesToAnthropicResponse({
                status: 'completed',
                output: messageOutput
            });
            assert.equal(result.stop_reason, 'end_turn');
        });

        it('should return tool_use for completed with function_call', () => {
            const result = convertResponsesToAnthropicResponse({
                status: 'completed',
                output: functionOutput
            });
            assert.equal(result.stop_reason, 'tool_use');
        });

        it('should map incomplete max_output_tokens to max_tokens', () => {
            const result = convertResponsesToAnthropicResponse({
                status: 'incomplete',
                incomplete_details: { reason: 'max_output_tokens' },
                output: messageOutput
            });
            assert.equal(result.stop_reason, 'max_tokens');
        });

        it('should map incomplete content_filter to refusal', () => {
            const result = convertResponsesToAnthropicResponse({
                status: 'incomplete',
                incomplete_details: { reason: 'content_filter' },
                output: messageOutput
            });
            assert.equal(result.stop_reason, 'refusal');
        });

        it('should return tool_use when status is missing and output has function_call', () => {
            const result = convertResponsesToAnthropicResponse({ output: functionOutput });
            assert.equal(result.stop_reason, 'tool_use');
        });

        it('should default other incomplete/failed/cancelled statuses to end_turn', () => {
            for (const status of ['incomplete', 'failed', 'cancelled']) {
                const result = convertResponsesToAnthropicResponse({
                    status,
                    incomplete_details: { reason: 'other' },
                    output: messageOutput
                });
                assert.equal(result.stop_reason, 'end_turn', status);
            }
        });
    });

    it('should convert usage subtracting cached tokens', () => {
        const result = convertResponsesToAnthropicResponse({
            usage: {
                input_tokens: 100,
                input_tokens_details: { cached_tokens: 40 },
                output_tokens: 7
            },
            output: []
        });
        assert.deepEqual(result.usage, {
            input_tokens: 60,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 40,
            output_tokens: 7
        });
    });

    it('should return empty text block, end_turn and zero usage for empty/malformed responses', () => {
        for (const resp of [{}, { output: [] }, { output: 'bad' }, null, undefined, 'nope', []]) {
            const result = convertResponsesToAnthropicResponse(resp);
            assert.deepEqual(result.content, [{ type: 'text', text: '' }], JSON.stringify(resp));
            assert.equal(result.stop_reason, 'end_turn');
            assert.deepEqual(result.usage, ZERO_USAGE);
            assert.match(result.id, /^msg_/);
            assert.equal(result.type, 'message');
            assert.equal(result.role, 'assistant');
            assert.equal(result.stop_sequence, null);
        }
    });

    it('should prefer model override argument over resp.model', () => {
        const overridden = convertResponsesToAnthropicResponse(
            { model: 'upstream-model', output: [] },
            'client-model'
        );
        assert.equal(overridden.model, 'client-model');

        const fallback = convertResponsesToAnthropicResponse({
            model: 'upstream-model',
            output: []
        });
        assert.equal(fallback.model, 'upstream-model');
    });
});
