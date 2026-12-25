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

            const anyDisable = convertAnthropicToResponsesRequest({
                ...base,
                tool_choice: { type: 'any', disable_parallel_tool_use: true }
            });
            assert.equal(anyDisable.tool_choice, 'required');
            assert.equal(anyDisable.parallel_tool_calls, false);

            const toolDisable = convertAnthropicToResponsesRequest({
                ...base,
                tools: [{ name: 'f', input_schema: { type: 'object' } }],
                tool_choice: { type: 'tool', name: 'f', disable_parallel_tool_use: true }
            });
            assert.deepEqual(toolDisable.tool_choice, { type: 'function', name: 'f' });
            assert.equal(toolDisable.parallel_tool_calls, false);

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

describe('createAnthropicResponsesStreamTransformer', () => {
    const { createAnthropicResponsesStreamTransformer } = converter;
    const { Readable } = require('stream');

    async function collectStream(readable) {
        const chunks = [];
        for await (const chunk of readable) chunks.push(chunk.toString());
        return chunks.join('');
    }

    function parseSSEEvents(raw) {
        const events = [];
        const blocks = raw.split('\n\n').filter(b => b.trim());
        for (const block of blocks) {
            let event = 'message';
            let data = '';
            for (const line of block.split('\n')) {
                if (line.startsWith('event: ')) event = line.slice(7);
                else if (line.startsWith('data: ')) data = line.slice(6);
            }
            if (data) events.push({ event, data: JSON.parse(data) });
        }
        return events;
    }

    function sse(type, payload = {}) {
        return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
    }

    async function run(events, model = null, inputTokens = 25, ctx) {
        const input = Readable.from(events);
        const transformer = createAnthropicResponsesStreamTransformer(model, inputTokens, ctx);
        const raw = await collectStream(input.pipe(transformer));
        return { raw, events: parseSSEEvents(raw) };
    }

    function starts(events) {
        return events.filter(e => e.event === 'content_block_start');
    }

    function deltas(events, deltaType) {
        return events.filter(e => e.event === 'content_block_delta' && e.data.delta.type === deltaType);
    }

    it('should convert a complete standard sequence without duplicating completed output', async () => {
        const reasoningItem = {
            id: 'rs_1',
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: 'Step one. Step two.' }]
        };
        const messageItem = {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Hello world', annotations: [] }]
        };
        const events = [
            sse('response.created', {
                response: { id: 'resp_1', model: 'up-model', status: 'in_progress', output: [] }
            }),
            sse('response.output_item.added', {
                output_index: 0,
                item: { id: 'rs_1', type: 'reasoning', summary: [] }
            }),
            sse('response.reasoning_summary_text.delta', {
                item_id: 'rs_1', output_index: 0, summary_index: 0, delta: 'Step one. '
            }),
            sse('response.reasoning_summary_text.delta', {
                item_id: 'rs_1', output_index: 0, summary_index: 0, delta: 'Step two.'
            }),
            sse('response.output_item.done', { output_index: 0, item: reasoningItem }),
            sse('response.output_item.added', {
                output_index: 1,
                item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] }
            }),
            sse('response.content_part.added', {
                item_id: 'msg_1', output_index: 1, content_index: 0,
                part: { type: 'output_text', text: '', annotations: [] }
            }),
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'Hello'
            }),
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 1, content_index: 0, delta: ' world'
            }),
            sse('response.output_text.done', {
                item_id: 'msg_1', output_index: 1, content_index: 0, text: 'Hello world'
            }),
            sse('response.output_item.done', { output_index: 1, item: messageItem }),
            sse('response.completed', {
                response: {
                    id: 'resp_1',
                    model: 'up-model',
                    status: 'completed',
                    output: [reasoningItem, messageItem],
                    usage: {
                        input_tokens: 100,
                        input_tokens_details: { cached_tokens: 40 },
                        output_tokens: 7
                    }
                }
            })
        ];

        const { events: out } = await run(events, null, 25);

        assert.equal(out[0].event, 'message_start');
        assert.equal(out[0].data.message.model, 'up-model');
        assert.equal(out[0].data.message.usage.input_tokens, 25);

        const blockStarts = starts(out);
        assert.equal(blockStarts.length, 2);
        assert.deepEqual(blockStarts[0].data, {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '', signature: '' }
        });
        assert.equal(blockStarts[1].data.index, 1);
        assert.equal(blockStarts[1].data.content_block.type, 'text');

        const thinkingDeltas = deltas(out, 'thinking_delta');
        assert.equal(thinkingDeltas.length, 2);
        assert.equal(thinkingDeltas.map(d => d.data.delta.thinking).join(''), 'Step one. Step two.');

        const textDeltas = deltas(out, 'text_delta');
        assert.equal(textDeltas.length, 2, 'completed 自带完整 output 时不应重复正文');
        assert.equal(textDeltas.map(d => d.data.delta.text).join(''), 'Hello world');

        const stops = out.filter(e => e.event === 'content_block_stop');
        assert.deepEqual(stops.map(e => e.data.index), [0, 1]);

        const msgDelta = out.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'end_turn');
        assert.equal(msgDelta.data.delta.stop_sequence, null);
        assert.deepEqual(msgDelta.data.usage, {
            input_tokens: 60,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 40,
            output_tokens: 7
        });

        assert.equal(out[out.length - 1].event, 'message_stop');
        assert.equal(out.filter(e => e.event === 'message_stop').length, 1);
    });

    it('should convert function_call streaming to a tool_use block with arguments', async () => {
        const item = {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'get_weather',
            arguments: '{"city":"Paris"}'
        };
        const events = [
            sse('response.created', {
                response: { id: 'resp_1', model: 'up-model', status: 'in_progress', output: [] }
            }),
            sse('response.output_item.added', { output_index: 0, item: { ...item, arguments: '' } }),
            sse('response.function_call_arguments.delta', {
                item_id: 'fc_1', output_index: 0, delta: '{"city":'
            }),
            sse('response.function_call_arguments.delta', {
                item_id: 'fc_1', output_index: 0, delta: '"Paris"}'
            }),
            sse('response.function_call_arguments.done', {
                item_id: 'fc_1', output_index: 0, arguments: '{"city":"Paris"}'
            }),
            sse('response.output_item.done', { output_index: 0, item }),
            sse('response.completed', {
                response: {
                    status: 'completed',
                    output: [item],
                    usage: { input_tokens: 10, output_tokens: 3 }
                }
            })
        ];

        const { events: out } = await run(events, 'req-model', 12);

        const blockStarts = starts(out);
        assert.equal(blockStarts.length, 1);
        assert.equal(blockStarts[0].data.index, 0);
        assert.deepEqual(blockStarts[0].data.content_block, {
            type: 'tool_use',
            id: 'call_1',
            name: 'get_weather',
            input: {}
        });

        const argDeltas = deltas(out, 'input_json_delta');
        assert.equal(argDeltas.length, 2, 'arguments.done 与 completed 不应重复参数');
        assert.equal(argDeltas.map(d => d.data.delta.partial_json).join(''), '{"city":"Paris"}');

        assert.deepEqual(
            out.filter(e => e.event === 'content_block_stop').map(e => e.data.index),
            [0]
        );
        assert.equal(out.find(e => e.event === 'message_delta').data.delta.stop_reason, 'tool_use');
    });

    it('should keep parallel interleaved function_call blocks independent', async () => {
        const itemA = {
            id: 'fc_a', type: 'function_call', call_id: 'call_a',
            name: 'tool_a', arguments: '{"a":1}'
        };
        const itemB = {
            id: 'fc_b', type: 'function_call', call_id: 'call_b',
            name: 'tool_b', arguments: '{"b":2}'
        };
        const events = [
            sse('response.output_item.added', { output_index: 0, item: { ...itemA, arguments: '' } }),
            sse('response.output_item.added', { output_index: 1, item: { ...itemB, arguments: '' } }),
            sse('response.function_call_arguments.delta', {
                item_id: 'fc_a', output_index: 0, delta: '{"a":'
            }),
            sse('response.function_call_arguments.delta', {
                item_id: 'fc_b', output_index: 1, delta: '{"b":'
            }),
            sse('response.function_call_arguments.delta', {
                item_id: 'fc_a', output_index: 0, delta: '1}'
            }),
            sse('response.function_call_arguments.delta', {
                item_id: 'fc_b', output_index: 1, delta: '2}'
            }),
            sse('response.output_item.done', { output_index: 0, item: itemA }),
            sse('response.output_item.done', { output_index: 1, item: itemB }),
            sse('response.completed', {
                response: {
                    status: 'completed',
                    output: [itemA, itemB],
                    usage: { input_tokens: 5, output_tokens: 2 }
                }
            })
        ];

        const { events: out } = await run(events, null, 5);

        const blockStarts = starts(out);
        assert.equal(blockStarts.length, 2);
        assert.deepEqual(blockStarts.map(e => e.data.index), [0, 1]);
        assert.equal(blockStarts[0].data.content_block.id, 'call_a');
        assert.equal(blockStarts[0].data.content_block.name, 'tool_a');
        assert.equal(blockStarts[1].data.content_block.id, 'call_b');
        assert.equal(blockStarts[1].data.content_block.name, 'tool_b');

        const jsonDeltas = deltas(out, 'input_json_delta');
        assert.equal(
            jsonDeltas.filter(d => d.data.index === 0).map(d => d.data.delta.partial_json).join(''),
            '{"a":1}'
        );
        assert.equal(
            jsonDeltas.filter(d => d.data.index === 1).map(d => d.data.delta.partial_json).join(''),
            '{"b":2}'
        );
        assert.deepEqual(
            out.filter(e => e.event === 'content_block_stop').map(e => e.data.index),
            [0, 1]
        );
        assert.equal(out.find(e => e.event === 'message_delta').data.delta.stop_reason, 'tool_use');
    });

    it('should generate one stable toolu_ id when call_id is missing', async () => {
        const item = { type: 'function_call', name: 'no_id_fn', arguments: '{"x":1}' };
        const events = [
            sse('response.output_item.added', {
                output_index: 0,
                item: { type: 'function_call', name: 'no_id_fn' }
            }),
            sse('response.function_call_arguments.delta', { output_index: 0, delta: '{"x":' }),
            sse('response.function_call_arguments.delta', { output_index: 0, delta: '1}' }),
            sse('response.output_item.done', { output_index: 0, item }),
            sse('response.completed', {
                response: {
                    status: 'completed',
                    output: [item],
                    usage: { input_tokens: 1, output_tokens: 1 }
                }
            })
        ];

        const { events: out } = await run(events, null, 1);

        const blockStarts = starts(out);
        assert.equal(blockStarts.length, 1);
        assert.match(blockStarts[0].data.content_block.id, /^toolu_/);
        assert.equal(blockStarts[0].data.content_block.name, 'no_id_fn');
        assert.equal(
            deltas(out, 'input_json_delta').map(d => d.data.delta.partial_json).join(''),
            '{"x":1}'
        );
        assert.equal(out.find(e => e.event === 'message_delta').data.delta.stop_reason, 'tool_use');
    });

    it('should restore tool names via ctx', async () => {
        const ctx = { toolNameMap: new Map([['bad_name_abcd1234', 'bad name!']]) };
        const item = {
            id: 'fc_1', type: 'function_call', call_id: 'call_1',
            name: 'bad_name_abcd1234', arguments: '{}'
        };
        const events = [
            sse('response.output_item.added', { output_index: 0, item }),
            sse('response.output_item.done', { output_index: 0, item }),
            sse('response.completed', {
                response: {
                    status: 'completed',
                    output: [item],
                    usage: { input_tokens: 1, output_tokens: 1 }
                }
            })
        ];

        const { events: out } = await run(events, null, 1, ctx);
        const start = starts(out)[0];
        assert.equal(start.data.content_block.name, 'bad name!');
        assert.equal(start.data.content_block.id, 'call_1');
    });

    describe('incomplete stop_reason', () => {
        async function runIncomplete(details) {
            const item = {
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'hi' }]
            };
            const events = [
                sse('response.created', {
                    response: { model: 'm', status: 'in_progress', output: [] }
                }),
                sse('response.output_item.added', {
                    output_index: 0,
                    item: { id: 'msg_1', type: 'message', content: [] }
                }),
                sse('response.output_text.delta', {
                    item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'hi'
                }),
                sse('response.output_item.done', { output_index: 0, item }),
                sse('response.incomplete', {
                    response: {
                        status: 'incomplete',
                        incomplete_details: details,
                        output: [item],
                        usage: { input_tokens: 4, output_tokens: 1 }
                    }
                })
            ];
            const { events: out } = await run(events, null, 4);
            return out;
        }

        it('should map max_output_tokens to max_tokens', async () => {
            const out = await runIncomplete({ reason: 'max_output_tokens' });
            assert.equal(out.find(e => e.event === 'message_delta').data.delta.stop_reason, 'max_tokens');
            assert.equal(out[out.length - 1].event, 'message_stop');
        });

        it('should map content_filter to refusal', async () => {
            const out = await runIncomplete({ reason: 'content_filter' });
            assert.equal(out.find(e => e.event === 'message_delta').data.delta.stop_reason, 'refusal');
        });
    });

    it('should fix message_start model when model override is non-null', async () => {
        const events = [
            sse('response.created', {
                response: { model: 'up-model', status: 'in_progress', output: [] }
            }),
            sse('response.completed', {
                response: {
                    model: 'up-model', status: 'completed', output: [],
                    usage: { output_tokens: 0 }
                }
            })
        ];

        const { events: out } = await run(events, 'req-model', 7);
        assert.equal(out[0].event, 'message_start');
        assert.equal(out[0].data.message.model, 'req-model');
        assert.equal(out[0].data.message.usage.input_tokens, 7);
    });

    it('should follow upstream model from response.created when model override is null', async () => {
        const events = [
            sse('response.created', {
                response: { model: 'up-model', status: 'in_progress', output: [] }
            }),
            sse('response.completed', {
                response: { status: 'completed', output: [], usage: { output_tokens: 0 } }
            })
        ];

        const { events: out } = await run(events, null, 7);
        assert.equal(out[0].data.message.model, 'up-model');
    });

    it('should emit the full message_start shape', async () => {
        const item = {
            id: 'msg_1', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'ok' }]
        };
        const events = [
            sse('response.created', {
                response: { id: 'resp_1', model: 'up-model', status: 'in_progress', output: [] }
            }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [item],
                    usage: { input_tokens: 5, output_tokens: 2 }
                }
            })
        ];

        const { events: out } = await run(events, null, 25);

        assert.equal(out[0].event, 'message_start');
        const { id, ...rest } = out[0].data.message;
        assert.match(id, /^msg_/);
        assert.deepEqual(rest, {
            type: 'message',
            role: 'assistant',
            content: [],
            model: 'up-model',
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 25, output_tokens: 1 }
        });
    });

    it('should allocate thinking and text as separate blocks indexed 0 and 1', async () => {
        const reasoningItem = {
            id: 'rs_1',
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: 'thought' }]
        };
        const messageItem = {
            id: 'msg_1',
            type: 'message',
            content: [{ type: 'output_text', text: 'answer' }]
        };
        const events = [
            sse('response.output_item.added', {
                output_index: 0,
                item: { id: 'rs_1', type: 'reasoning', summary: [] }
            }),
            sse('response.reasoning_summary_text.delta', {
                item_id: 'rs_1', output_index: 0, summary_index: 0, delta: 'thought'
            }),
            sse('response.output_item.done', { output_index: 0, item: reasoningItem }),
            sse('response.output_item.added', {
                output_index: 1,
                item: { id: 'msg_1', type: 'message', content: [] }
            }),
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'answer'
            }),
            sse('response.output_item.done', { output_index: 1, item: messageItem }),
            sse('response.completed', {
                response: {
                    status: 'completed',
                    output: [reasoningItem, messageItem],
                    usage: { input_tokens: 2, output_tokens: 2 }
                }
            })
        ];

        const { events: out } = await run(events, null, 2);

        const blockStarts = starts(out);
        assert.deepEqual(blockStarts.map(e => e.data.index), [0, 1]);
        assert.equal(blockStarts[0].data.content_block.type, 'thinking');
        assert.equal(blockStarts[1].data.content_block.type, 'text');
        assert.equal(
            deltas(out, 'thinking_delta').map(d => d.data.delta.thinking).join(''),
            'thought'
        );
        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'answer'
        );
    });
});

describe('createAnthropicResponsesStreamTransformer tolerance and error paths', () => {
    const { createAnthropicResponsesStreamTransformer } = converter;
    const { Readable } = require('stream');
    const { assembleSse } = require('../../src/viewer/sse-assemble');

    async function collectStream(readable) {
        const chunks = [];
        for await (const chunk of readable) chunks.push(chunk.toString());
        return chunks.join('');
    }

    function parseSSEEvents(raw) {
        const events = [];
        const blocks = raw.split('\n\n').filter(b => b.trim());
        for (const block of blocks) {
            let event = 'message';
            let data = '';
            for (const line of block.split('\n')) {
                if (line.startsWith('event: ')) event = line.slice(7);
                else if (line.startsWith('data: ')) data = line.slice(6);
            }
            if (data) events.push({ event, data: JSON.parse(data) });
        }
        return events;
    }

    function sse(type, payload = {}) {
        return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
    }

    async function run(events, model = null, inputTokens = 25, ctx) {
        const input = Readable.from(events);
        const transformer = createAnthropicResponsesStreamTransformer(model, inputTokens, ctx);
        const raw = await collectStream(input.pipe(transformer));
        return { raw, events: parseSSEEvents(raw) };
    }

    function starts(events) {
        return events.filter(e => e.event === 'content_block_start');
    }

    function deltas(events, deltaType) {
        return events.filter(e => e.event === 'content_block_delta' && e.data.delta.type === deltaType);
    }

    it('should synthesize a full stream from deltas without response.created and stop on [DONE]', async () => {
        const events = [
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'Hel'
            }),
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'lo'
            }),
            'data: [DONE]\n\n'
        ];

        const { raw, events: out } = await run(events, 'req-model', 9);

        assert.equal(out[0].event, 'message_start');
        assert.equal(out[0].data.message.model, 'req-model');
        assert.equal(out[0].data.message.usage.input_tokens, 9);
        assert.equal(starts(out).length, 1);
        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'Hello'
        );
        const msgDelta = out.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'end_turn');
        assert.deepEqual(msgDelta.data.usage, { output_tokens: 0 });
        assert.equal(out[out.length - 1].event, 'message_stop');

        const assembled = assembleSse(raw, {});
        assert.equal(assembled.ok, true);
        assert.equal(assembled.family, 'anthropic');
        assert.equal(assembled.result.content[0].text, 'Hello');
        assert.equal(assembled.result.stop_reason, 'end_turn');
        assert.deepEqual(assembled.warnings, []);
    });

    it('should emit a text block when only output_item.done is sent for a message item', async () => {
        const item = {
            id: 'msg_1', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'Done only' }]
        };
        const events = [
            sse('response.output_item.done', { output_index: 0, item })
        ];

        const { events: out } = await run(events, null, 3);

        const blockStarts = starts(out);
        assert.equal(blockStarts.length, 1);
        assert.equal(blockStarts[0].data.content_block.type, 'text');
        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'Done only'
        );
        assert.equal(out.filter(e => e.event === 'content_block_stop').length, 1);
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should synthesize all block kinds from a completed-only response', async () => {
        const reasoning = {
            id: 'rs_1', type: 'reasoning',
            summary: [{ type: 'summary_text', text: 'think' }]
        };
        const message = {
            id: 'msg_1', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'hello' }]
        };
        const fc = {
            id: 'fc_1', type: 'function_call', call_id: 'call_1',
            name: 'do_thing', arguments: '{"a":1}'
        };
        const events = [
            sse('response.completed', {
                response: {
                    status: 'completed',
                    output: [reasoning, message, fc],
                    usage: {
                        input_tokens: 10,
                        input_tokens_details: { cached_tokens: 2 },
                        output_tokens: 5
                    }
                }
            })
        ];

        const { events: out } = await run(events, null, 4);

        assert.equal(out[0].event, 'message_start');
        const blockStarts = starts(out);
        assert.equal(blockStarts.length, 3);
        assert.deepEqual(
            blockStarts.map(e => e.data.content_block.type),
            ['thinking', 'text', 'tool_use']
        );
        assert.equal(blockStarts[2].data.content_block.name, 'do_thing');
        assert.equal(blockStarts[2].data.content_block.id, 'call_1');
        assert.equal(
            deltas(out, 'thinking_delta').map(d => d.data.delta.thinking).join(''),
            'think'
        );
        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'hello'
        );
        assert.equal(
            deltas(out, 'input_json_delta').map(d => d.data.delta.partial_json).join(''),
            '{"a":1}'
        );
        assert.deepEqual(
            out.filter(e => e.event === 'content_block_stop').map(e => e.data.index),
            [0, 1, 2]
        );
        const msgDelta = out.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
        assert.deepEqual(msgDelta.data.usage, {
            input_tokens: 8,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 2,
            output_tokens: 5
        });
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should emit full text once when only output_text.done is sent', async () => {
        const events = [
            sse('response.output_text.done', {
                item_id: 'msg_1', output_index: 0, content_index: 0, text: 'Full text'
            })
        ];

        const { events: out } = await run(events, null, 2);

        const textDeltas = deltas(out, 'text_delta');
        assert.equal(textDeltas.length, 1);
        assert.equal(textDeltas[0].data.delta.text, 'Full text');
        assert.equal(starts(out).length, 1);
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should not duplicate text when output_text.done repeats streamed deltas', async () => {
        const item = {
            id: 'msg_1', type: 'message',
            content: [{ type: 'output_text', text: 'Hello' }]
        };
        const events = [
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'Hello'
            }),
            sse('response.output_text.done', {
                item_id: 'msg_1', output_index: 0, content_index: 0, text: 'Hello'
            }),
            sse('response.output_item.done', { output_index: 0, item }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [item],
                    usage: { input_tokens: 1, output_tokens: 1 }
                }
            })
        ];

        const { events: out } = await run(events, null, 2);

        const textDeltas = deltas(out, 'text_delta');
        assert.equal(textDeltas.length, 1);
        assert.equal(textDeltas[0].data.delta.text, 'Hello');
    });

    it('should join refusal.delta and refusal.done without duplicating text', async () => {
        const events = [
            sse('response.refusal.delta', {
                item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'cannot'
            }),
            sse('response.refusal.done', {
                item_id: 'msg_1', output_index: 0, content_index: 0, refusal: 'cannot comply'
            })
        ];

        const { events: out } = await run(events, null, 2);

        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'cannot comply'
        );
        assert.equal(starts(out).length, 1);
    });

    it('should emit full refusal text from refusal.done when no delta arrived', async () => {
        const events = [
            sse('response.refusal.done', {
                item_id: 'msg_1', output_index: 0, content_index: 0, refusal: 'cannot comply'
            })
        ];

        const { events: out } = await run(events, null, 2);

        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'cannot comply'
        );
        assert.equal(starts(out).length, 1);
    });

    it('should emit function_call arguments once when only function_call_arguments.done is sent', async () => {
        const item = {
            id: 'fc_1', type: 'function_call', call_id: 'call_1',
            name: 'get_weather', arguments: '{"city":"Paris"}'
        };
        const events = [
            sse('response.output_item.added', {
                output_index: 0,
                item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'get_weather' }
            }),
            sse('response.function_call_arguments.done', {
                item_id: 'fc_1', output_index: 0, arguments: '{"city":"Paris"}'
            }),
            sse('response.output_item.done', { output_index: 0, item }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [item],
                    usage: { input_tokens: 1, output_tokens: 1 }
                }
            })
        ];

        const { events: out } = await run(events, null, 2);

        const argDeltas = deltas(out, 'input_json_delta');
        assert.equal(argDeltas.length, 1);
        assert.equal(argDeltas[0].data.delta.partial_json, '{"city":"Paris"}');
        assert.equal(
            out.find(e => e.event === 'message_delta').data.delta.stop_reason,
            'tool_use'
        );
    });

    it('should flush arguments deltas that arrive before output_item.added', async () => {
        const item = {
            id: 'fc_1', type: 'function_call', call_id: 'call_1',
            name: 'get_weather', arguments: '{"city":"Paris"}'
        };
        const events = [
            sse('response.function_call_arguments.delta', {
                item_id: 'fc_1', output_index: 0, delta: '{"city":'
            }),
            sse('response.function_call_arguments.delta', {
                item_id: 'fc_1', output_index: 0, delta: '"Paris"}'
            }),
            sse('response.output_item.added', {
                output_index: 0,
                item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'get_weather' }
            }),
            sse('response.output_item.done', { output_index: 0, item }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [item],
                    usage: { input_tokens: 1, output_tokens: 1 }
                }
            })
        ];

        const { events: out } = await run(events, null, 2);

        const blockStarts = starts(out);
        assert.equal(blockStarts.length, 1);
        assert.equal(blockStarts[0].data.content_block.name, 'get_weather');
        assert.equal(blockStarts[0].data.content_block.id, 'call_1');
        assert.equal(
            deltas(out, 'input_json_delta').map(d => d.data.delta.partial_json).join(''),
            '{"city":"Paris"}'
        );
        assert.equal(
            out.find(e => e.event === 'message_delta').data.delta.stop_reason,
            'tool_use'
        );
    });

    it('should join multiple reasoning summary done events with blank lines', async () => {
        const item = {
            id: 'rs_1', type: 'reasoning',
            summary: [
                { type: 'summary_text', text: 'a' },
                { type: 'summary_text', text: 'b' }
            ]
        };
        const events = [
            sse('response.output_item.added', {
                output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] }
            }),
            sse('response.reasoning_summary_text.done', {
                item_id: 'rs_1', output_index: 0, summary_index: 0, text: 'a'
            }),
            sse('response.reasoning_summary_text.done', {
                item_id: 'rs_1', output_index: 0, summary_index: 1, text: 'b'
            }),
            sse('response.output_item.done', { output_index: 0, item }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [item],
                    usage: { input_tokens: 1, output_tokens: 2 }
                }
            })
        ];

        const { events: out } = await run(events, null, 2);

        assert.equal(starts(out).length, 1);
        assert.equal(starts(out)[0].data.content_block.type, 'thinking');
        assert.equal(
            deltas(out, 'thinking_delta').map(d => d.data.delta.thinking).join(''),
            'a\n\nb'
        );
    });

    it('should emit reasoning_summary_part.done text when no delta arrived', async () => {
        const events = [
            sse('response.output_item.added', {
                output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] }
            }),
            sse('response.reasoning_summary_part.done', {
                item_id: 'rs_1', output_index: 0, summary_index: 0,
                part: { type: 'summary_text', text: 'summary' }
            })
        ];

        const { events: out } = await run(events, null, 2);

        assert.equal(
            deltas(out, 'thinking_delta').map(d => d.data.delta.thinking).join(''),
            'summary'
        );
    });

    it('should emit reasoning_text.done text when no delta arrived', async () => {
        const events = [
            sse('response.reasoning_text.done', {
                item_id: 'rs_1', output_index: 0, text: 'reasoning text'
            })
        ];

        const { events: out } = await run(events, null, 2);

        assert.equal(
            deltas(out, 'thinking_delta').map(d => d.data.delta.thinking).join(''),
            'reasoning text'
        );
    });

    it('should stream reasoning_text.delta into a thinking block', async () => {
        const events = [
            sse('response.reasoning_text.delta', {
                item_id: 'rs_1', output_index: 0, content_index: 0, delta: 'R1'
            }),
            sse('response.reasoning_text.delta', {
                item_id: 'rs_1', output_index: 0, content_index: 0, delta: 'R2'
            })
        ];

        const { events: out } = await run(events, null, 2);

        const blockStarts = starts(out);
        assert.equal(blockStarts.length, 1);
        assert.equal(blockStarts[0].data.content_block.type, 'thinking');
        assert.equal(
            deltas(out, 'thinking_delta').map(d => d.data.delta.thinking).join(''),
            'R1R2'
        );
    });

    it('should not open a thinking block for an empty reasoning item', async () => {
        const item = { id: 'rs_1', type: 'reasoning', summary: [] };
        const events = [
            sse('response.output_item.added', {
                output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] }
            }),
            sse('response.output_item.done', { output_index: 0, item }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [item],
                    usage: { input_tokens: 1, output_tokens: 1 }
                }
            })
        ];

        const { events: out } = await run(events, null, 1);

        assert.equal(
            starts(out).filter(e => e.data.content_block.type === 'thinking').length,
            0
        );
        assert.equal(deltas(out, 'thinking_delta').length, 0);
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should emit a single error event for response.failed without message_start', async () => {
        const events = [
            sse('response.failed', {
                response: {
                    status: 'failed',
                    error: { code: 'server_error', message: 'down' }
                }
            })
        ];

        const { events: out } = await run(events, null, 5);

        assert.equal(out.length, 1);
        assert.equal(out[0].event, 'error');
        assert.equal(out[0].data.type, 'error');
        assert.equal(out[0].data.error.message, 'down');
        assert.equal(out[0].data.error.type, 'api_error');
        assert.equal(out.some(e => e.event === 'message_start'), false);
        assert.equal(out.some(e => e.event === 'message_delta'), false);
        assert.equal(out.some(e => e.event === 'message_stop'), false);
    });

    it('should default response.failed error when response.error is missing', async () => {
        const events = [
            sse('response.failed', { response: { status: 'failed' } })
        ];

        const { events: out } = await run(events, null, 5);

        assert.equal(out.length, 1);
        assert.equal(out[0].event, 'error');
        assert.equal(out[0].data.error.message, 'response failed');
        assert.equal(out[0].data.error.type, 'api_error');
    });

    it('should emit error event and ignore subsequent deltas', async () => {
        const rawInput =
            'event: error\ndata: {"error":{"message":"x"}}\n\n' +
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'ignored'
            });

        const { events: out } = await run([rawInput], null, 5);

        assert.equal(out.length, 1);
        assert.equal(out[0].event, 'error');
        assert.equal(out[0].data.type, 'error');
        assert.equal(out[0].data.error.message, 'x');
        assert.equal(out[0].data.error.type, 'api_error');
        assert.equal(out.some(e => e.event === 'message_start'), false);
        assert.equal(deltas(out, 'text_delta').length, 0);
        assert.equal(out.some(e => e.event === 'message_stop'), false);
    });

    it('should terminate on error after stream started without message_delta or message_stop', async () => {
        const events = [
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'hi'
            }),
            sse('error', { error: { message: 'boom', type: 'overloaded_error' } })
        ];

        const { events: out } = await run(events, null, 2);

        assert.equal(out[0].event, 'message_start');
        assert.equal(out[out.length - 1].event, 'error');
        assert.equal(out[out.length - 1].data.error.message, 'boom');
        assert.equal(out[out.length - 1].data.error.type, 'overloaded_error');
        assert.equal(out.some(e => e.event === 'message_delta'), false);
        assert.equal(out.some(e => e.event === 'message_stop'), false);
    });

    it('should ignore error events after response.completed', async () => {
        const item = {
            id: 'msg_1', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'ok' }]
        };
        const events = [
            sse('response.completed', {
                response: {
                    status: 'completed', output: [item],
                    usage: { input_tokens: 1, output_tokens: 1 }
                }
            }),
            sse('error', { error: { message: 'late', type: 'api_error' } })
        ];

        const { events: out } = await run(events, null, 2);

        assert.equal(out.some(e => e.event === 'error'), false);
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should treat response.done as an alias of response.completed', async () => {
        const item = {
            id: 'msg_1', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'hi' }]
        };
        const events = [
            sse('response.done', {
                response: {
                    status: 'completed', output: [item],
                    usage: {
                        input_tokens: 4,
                        input_tokens_details: { cached_tokens: 1 },
                        output_tokens: 2
                    }
                }
            })
        ];

        const { events: out } = await run(events, null, 9);

        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'hi'
        );
        const msgDelta = out.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'end_turn');
        assert.deepEqual(msgDelta.data.usage, {
            input_tokens: 3,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 1,
            output_tokens: 2
        });
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should finalize on EOF mid-stream when no completed event arrives', async () => {
        const events = [
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'partial'
            })
        ];

        const { events: out } = await run(events, null, 5);

        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'partial'
        );
        assert.equal(out.filter(e => e.event === 'content_block_stop').length, 1);
        assert.equal(
            out.find(e => e.event === 'message_delta').data.delta.stop_reason,
            'end_turn'
        );
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should absorb finalResponse.output on EOF after response.in_progress', async () => {
        const item = {
            id: 'msg_rescue', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'Rescued' }]
        };
        const events = [
            sse('response.in_progress', {
                response: { status: 'in_progress', output: [item] }
            })
        ];

        const { raw, events: out } = await run(events, null, 3);

        assert.equal(starts(out).length, 1);
        assert.equal(deltas(out, 'text_delta').length, 1);
        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'Rescued'
        );
        const msgDelta = out.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'end_turn');
        assert.equal(out[out.length - 1].event, 'message_stop');
        const assembled = assembleSse(raw, {});
        assert.equal(assembled.ok, true);
        assert.deepEqual(assembled.result.content, [{ type: 'text', text: 'Rescued' }]);
    });

    it('should derive stop_reason from incomplete finalResponse status on EOF', async () => {
        const item = {
            id: 'msg_rescue', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'Rescued' }]
        };
        const events = [
            sse('response.in_progress', {
                response: {
                    status: 'incomplete',
                    incomplete_details: { reason: 'max_output_tokens' },
                    output: [item]
                }
            })
        ];

        const { events: out } = await run(events, null, 3);

        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'Rescued'
        );
        const msgDelta = out.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'max_tokens');
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should emit start/delta/stop on empty EOF', async () => {
        const { events: out } = await run([], 'm', 25);

        assert.deepEqual(
            out.map(e => e.event),
            ['message_start', 'message_delta', 'message_stop']
        );
        assert.equal(out[0].data.message.usage.input_tokens, 25);
        assert.equal(out[1].data.delta.stop_reason, 'end_turn');
        assert.deepEqual(out[1].data.usage, { output_tokens: 0 });
    });

    it('should parse CRLF frames, data without space, multi-line data, and event type fallback', async () => {
        const rawInput =
            'event: response.output_text.delta\r\n' +
            'data:{"item_id":"msg_1","output_index":0,"content_index":0,\r\n' +
            'data:"delta":"Hi"}\r\n' +
            '\r\n';

        const { events: out } = await run([rawInput], null, 3);

        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'Hi'
        );
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should parse CRLF frames fed one byte per chunk across chunk boundaries', async () => {
        const rawInput =
            'event: response.output_text.delta\r\n' +
            'data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"Hel"}\r\n\r\n' +
            'event: response.output_text.delta\r\n' +
            'data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"lo"}\r\n\r\n' +
            'data: [DONE]\r\n\r\n';
        const buf = Buffer.from(rawInput, 'utf8');
        const chunks = [];
        for (let i = 0; i < buf.length; i++) chunks.push(buf.subarray(i, i + 1));

        const { events: out } = await run(chunks, 'req-model', 9);

        assert.equal(starts(out).length, 1);
        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'Hello'
        );
        const msgDelta = out.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'end_turn');
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should process a trailing event without a final blank line on flush', async () => {
        const rawInput =
            'event: response.output_text.delta\n' +
            'data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"tail"}';

        const { events: out } = await run([rawInput], null, 4);

        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'tail'
        );
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should reassemble multi-byte UTF-8 text split across byte chunks', async () => {
        const full = Buffer.from(
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 0, content_index: 0, delta: '你好世界'
            }),
            'utf8'
        );
        const charStart = full.indexOf(Buffer.from('你', 'utf8'));
        const splitAt = charStart + 1;
        const chunks = [full.subarray(0, splitAt), full.subarray(splitAt)];

        const { events: out } = await run(chunks, null, 6);

        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            '你好世界'
        );
    });

    it('should ignore unknown events, comments and invalid JSON blocks', async () => {
        const item = {
            id: 'msg_1', type: 'message',
            content: [{ type: 'output_text', text: 'hi' }]
        };
        const events = [
            ': keepalive\n\n',
            'event: ping\ndata: {"type":"ping"}\n\n',
            'data: {not-json\n\n',
            sse('response.output_item.added', {
                output_index: 0, item: { id: 'msg_1', type: 'message', content: [] }
            }),
            sse('response.output_text.annotation.added', {
                item_id: 'msg_1', output_index: 0, content_index: 0,
                annotation: { type: 'url_citation' }
            }),
            sse('response.content_part.done', {
                item_id: 'msg_1', output_index: 0, content_index: 0,
                part: { type: 'output_text', text: '' }
            }),
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'hi'
            }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [item],
                    usage: { input_tokens: 1, output_tokens: 1 }
                }
            })
        ];

        const { events: out } = await run(events, null, 2);

        assert.equal(out.some(e => e.event === 'error'), false);
        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'hi'
        );
        assert.equal(starts(out).length, 1);
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should reuse the single fallback record when completed output carries item id and index', async () => {
        const item = {
            id: 'msg_1', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'Hello' }]
        };
        const events = [
            sse('response.output_text.delta', { delta: 'Hel' }),
            sse('response.output_text.delta', { delta: 'lo' }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [item],
                    usage: { input_tokens: 1, output_tokens: 2 }
                }
            })
        ];

        const { raw, events: out } = await run(events, null, 2);

        assert.equal(starts(out).length, 1, 'envelope-less deltas + completed should keep one text block');
        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'Hello'
        );
        const assembled = assembleSse(raw, {});
        assert.equal(assembled.ok, true);
        assert.deepEqual(assembled.result.content, [{ type: 'text', text: 'Hello' }]);
    });

    it('should match id-only deltas to completed output item without id by output_index', async () => {
        const item = {
            type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'Hello' }]
        };
        const events = [
            sse('response.output_text.delta', { item_id: 'msg_1', delta: 'Hel' }),
            sse('response.output_text.delta', { item_id: 'msg_1', delta: 'lo' }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [item],
                    usage: { input_tokens: 1, output_tokens: 2 }
                }
            })
        ];

        const { raw, events: out } = await run(events, null, 2);

        assert.equal(starts(out).length, 1, 'id-only deltas + completed item without id should keep one text block');
        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'Hello'
        );
        const assembled = assembleSse(raw, {});
        assert.equal(assembled.ok, true);
        assert.deepEqual(assembled.result.content, [{ type: 'text', text: 'Hello' }]);
    });

    it('should reuse the single fallback record when output_item.done carries item id and index', async () => {
        const item = {
            id: 'msg_1', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'Hello' }]
        };
        const events = [
            sse('response.output_text.delta', { delta: 'Hel' }),
            sse('response.output_text.delta', { delta: 'lo' }),
            sse('response.output_item.done', { output_index: 0, item })
        ];

        const { raw, events: out } = await run(events, null, 2);

        assert.equal(starts(out).length, 1, 'envelope-less deltas + output_item.done should keep one text block');
        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'Hello'
        );
        const assembled = assembleSse(raw, {});
        assert.equal(assembled.ok, true);
        assert.deepEqual(assembled.result.content, [{ type: 'text', text: 'Hello' }]);
    });

    it('should backfill function_call arguments from completed when output_item.done has empty arguments', async () => {
        const added = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'get_weather' };
        const done = { ...added, arguments: '' };
        const full = { ...added, arguments: '{"city":"Paris"}' };
        const events = [
            sse('response.output_item.added', { output_index: 0, item: added }),
            sse('response.output_item.done', { output_index: 0, item: done }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [full],
                    usage: { input_tokens: 1, output_tokens: 2 }
                }
            })
        ];

        const { events: out } = await run(events, null, 2);

        const blockStarts = starts(out);
        assert.equal(blockStarts.length, 1, 'should emit one tool block');
        assert.equal(blockStarts[0].data.content_block.type, 'tool_use');
        const argDeltas = deltas(out, 'input_json_delta');
        assert.equal(argDeltas.length, 1, 'full arguments should be emitted once from completed');
        assert.equal(argDeltas[0].data.delta.partial_json, '{"city":"Paris"}');
        assert.equal(out.filter(e => e.event === 'content_block_stop').length, 1);
        const msgDelta = out.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should close an argument-less function_call block on EOF when no completed event arrives', async () => {
        const added = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'get_weather' };
        const events = [
            sse('response.output_item.added', { output_index: 0, item: added }),
            sse('response.output_item.done', { output_index: 0, item: { ...added, arguments: '' } })
        ];

        const { events: out } = await run(events, null, 2);

        assert.equal(starts(out).length, 1);
        assert.equal(out.filter(e => e.event === 'content_block_stop').length, 1);
        assert.equal(
            out.find(e => e.event === 'message_delta').data.delta.stop_reason,
            'tool_use'
        );
        assert.equal(out[out.length - 1].event, 'message_stop');
    });

    it('should emit error event when event: error data is not JSON', async () => {
        const rawInput =
            'event: error\ndata: upstream exploded\n\n' +
            sse('response.output_text.delta', {
                item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'ignored'
            });

        const { events: out } = await run([rawInput], null, 5);

        assert.equal(out.length, 1, 'only the error event should be emitted');
        assert.equal(out[0].event, 'error');
        assert.deepEqual(out[0].data, {
            type: 'error',
            error: { type: 'api_error', message: 'upstream exploded' }
        });
    });

    it('should emit error event when event: error data is not a JSON object', async () => {
        const rawInput = 'event: error\ndata: "rate limited"\n\n';

        const { events: out } = await run([rawInput], null, 5);

        assert.equal(out.length, 1);
        assert.equal(out[0].event, 'error');
        assert.deepEqual(out[0].data, {
            type: 'error',
            error: { type: 'api_error', message: 'rate limited' }
        });
    });

    it('should emit error event when event: error frame has no data line', async () => {
        const rawInput = 'event: error\n\n';

        const { events: out } = await run([rawInput], null, 5);

        assert.equal(out.length, 1);
        assert.equal(out[0].event, 'error');
        assert.deepEqual(out[0].data, {
            type: 'error',
            error: { type: 'api_error', message: 'upstream error' }
        });
    });

    it('should fall back to upstream error when event: error data is JSON null', async () => {
        const rawInput = 'event: error\ndata: null\n\n';

        const { events: out } = await run([rawInput], null, 5);

        assert.equal(out.length, 1);
        assert.equal(out[0].event, 'error');
        assert.deepEqual(out[0].data, {
            type: 'error',
            error: { type: 'api_error', message: 'upstream error' }
        });
        assert.equal(out.some(e => e.event === 'message_stop'), false);
    });

    it('should reuse item record created by output_item.added for envelope-less deltas', async () => {
        const item = {
            id: 'msg_1', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'Hello' }]
        };
        const events = [
            sse('response.output_item.added', {
                output_index: 0,
                item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] }
            }),
            sse('response.output_text.delta', { delta: 'Hel' }),
            sse('response.output_text.delta', { delta: 'lo' }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [item],
                    usage: { input_tokens: 1, output_tokens: 2 }
                }
            })
        ];

        const { raw, events: out } = await run(events, null, 2);

        assert.equal(starts(out).length, 1, 'should emit one text block');
        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'Hello'
        );
        const assembled = assembleSse(raw, {});
        assert.equal(assembled.ok, true);
        assert.deepEqual(assembled.result.content, [{ type: 'text', text: 'Hello' }]);
    });

    it('should not claim a done record across items for single-dimension deltas', async () => {
        const itemA = {
            id: 'msg_A', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'A' }]
        };
        const itemB = {
            id: 'msg_B', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'B' }]
        };
        const events = [
            sse('response.output_item.added', {
                item: { type: 'message', id: 'msg_A', role: 'assistant', content: [] }
            }),
            sse('response.output_text.delta', { item_id: 'msg_A', content_index: 0, delta: 'A' }),
            sse('response.output_item.done', { item: itemA }),
            sse('response.output_text.delta', { output_index: 1, content_index: 0, delta: 'B' }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [itemA, itemB],
                    usage: { input_tokens: 1, output_tokens: 2 }
                }
            })
        ];

        const { raw, events: out } = await run(events, null, 2);

        const assembled = assembleSse(raw, {});
        assert.equal(assembled.ok, true);
        assert.deepEqual(assembled.result.content, [
            { type: 'text', text: 'A' },
            { type: 'text', text: 'B' }
        ]);
        assert.equal(starts(out).length, 2);
    });

    it('should not claim a done single fallback record across items', async () => {
        const itemA = {
            id: 'msg_A', type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: 'A' }]
        };
        const events = [
            sse('response.output_text.delta', { delta: 'A' }),
            sse('response.output_item.done', { item: itemA }),
            sse('response.output_text.delta', { output_index: 1, content_index: 0, delta: 'B' })
        ];

        const { raw, events: out } = await run(events, null, 2);

        const assembled = assembleSse(raw, {});
        assert.equal(assembled.ok, true);
        assert.deepEqual(assembled.result.content, [
            { type: 'text', text: 'A' },
            { type: 'text', text: 'B' }
        ]);
        assert.equal(starts(out).length, 2);
    });

    it('should not claim a reasoning record for an envelope-less text delta', async () => {
        const events = [
            sse('response.output_item.added', {
                output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] }
            }),
            sse('response.output_text.delta', { delta: 'T' })
        ];

        const { events: out } = await run(events, null, 2);

        assert.equal(
            deltas(out, 'text_delta').map(d => d.data.delta.text).join(''),
            'T'
        );
        assert.equal(
            starts(out).filter(e => e.data.content_block.type === 'thinking').length,
            0
        );
    });

    it('should emit all reasoning_text.done segments by content_index without dropping later ones', async () => {
        const events = [
            sse('response.output_item.added', {
                output_index: 0, item: { id: 'rs_1', type: 'reasoning', content: [] }
            }),
            sse('response.reasoning_text.done', {
                item_id: 'rs_1', output_index: 0, content_index: 0, text: 'seg1'
            }),
            sse('response.reasoning_text.done', {
                item_id: 'rs_1', output_index: 0, content_index: 1, text: 'seg2'
            }),
            sse('response.completed', {
                response: {
                    status: 'completed', output: [],
                    usage: { input_tokens: 1, output_tokens: 2 }
                }
            })
        ];

        const { events: out } = await run(events, null, 2);

        assert.equal(starts(out).length, 1);
        assert.equal(starts(out)[0].data.content_block.type, 'thinking');
        assert.equal(
            deltas(out, 'thinking_delta').map(d => d.data.delta.thinking).join(''),
            'seg1\nseg2'
        );
    });
});
