const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const converter = require('../../src/converter');

describe('converter smoke test', () => {
    it('should export module', () => {
        assert.ok(converter);
    });
});

describe('convertAnthropicMessages', () => {
    const { convertAnthropicMessages } = converter;

    it('should convert simple text messages', () => {
        const messages = [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi there' }
        ];
        const result = convertAnthropicMessages(messages);
        assert.deepEqual(result, [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi there' }
        ]);
    });

    it('should convert content blocks to string', () => {
        const messages = [
            { role: 'user', content: [{ type: 'text', text: 'Hello' }] }
        ];
        const result = convertAnthropicMessages(messages);
        assert.equal(result[0].content, 'Hello');
    });

    it('should convert image content blocks to image_url format', () => {
        const messages = [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'What is this?' },
                    {
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: 'image/png',
                            data: 'abc123'
                        }
                    }
                ]
            }
        ];
        const result = convertAnthropicMessages(messages);
        assert.equal(result[0].content[0].type, 'text');
        assert.equal(result[0].content[0].text, 'What is this?');
        const imgUrl = result[0].content[1];
        assert.equal(imgUrl.type, 'image_url');
        assert.equal(imgUrl.image_url.url, 'data:image/png;base64,abc123');
        assert.equal(imgUrl.image_url.detail, 'auto');
    });

    it('should convert image with url source', () => {
        const messages = [
            {
                role: 'user',
                content: [
                    {
                        type: 'image',
                        source: {
                            type: 'url',
                            url: 'https://example.com/img.png'
                        }
                    }
                ]
            }
        ];
        const result = convertAnthropicMessages(messages);
        assert.equal(result[0].content[0].type, 'image_url');
        assert.equal(result[0].content[0].image_url.url, 'https://example.com/img.png');
        assert.equal(result[0].content[0].image_url.detail, 'auto');
    });

    it('should convert tool_use content to tool_calls', () => {
        const messages = [
            {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'tool_123', name: 'get_weather', input: { city: 'London' } }
                ]
            }
        ];
        const result = convertAnthropicMessages(messages);
        assert.equal(result[0].content, null);
        assert.equal(result[0].tool_calls.length, 1);
        assert.equal(result[0].tool_calls[0].id, 'tool_123');
        assert.equal(result[0].tool_calls[0].type, 'function');
        assert.equal(result[0].tool_calls[0].function.name, 'get_weather');
        assert.equal(result[0].tool_calls[0].function.arguments, '{"city":"London"}');
    });

    it('should handle assistant with only tool_use (no text) -> content null + tool_calls', () => {
        const messages = [
            {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'tool_1', name: 'search', input: { q: 'test' } },
                    { type: 'tool_use', id: 'tool_2', name: 'lookup', input: { id: 42 } }
                ]
            }
        ];
        const result = convertAnthropicMessages(messages);
        assert.equal(result[0].content, null);
        assert.equal(result[0].tool_calls.length, 2);
    });

    it('should convert tool_result to tool messages', () => {
        const messages = [
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_123', content: 'Sunny, 22C' }] }
        ];
        const result = convertAnthropicMessages(messages);
        assert.equal(result[0].role, 'tool');
        assert.equal(result[0].tool_call_id, 'tool_123');
        assert.equal(result[0].content, 'Sunny, 22C');
    });

    it('should convert tool_result with content blocks (extract text)', () => {
        const messages = [
            {
                role: 'user',
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: 'tool_456',
                        content: [{ type: 'text', text: 'Result: 42' }]
                    }
                ]
            }
        ];
        const result = convertAnthropicMessages(messages);
        assert.equal(result[0].role, 'tool');
        assert.equal(result[0].tool_call_id, 'tool_456');
        assert.equal(result[0].content, 'Result: 42');
    });

    it('should strip thinking blocks', () => {
        const messages = [
            {
                role: 'assistant',
                content: [
                    { type: 'thinking', thinking: 'Let me think about this...' },
                    { type: 'text', text: 'Here is my answer' }
                ]
            }
        ];
        const result = convertAnthropicMessages(messages);
        assert.equal(result[0].content, 'Here is my answer');
        assert.equal(result[0].tool_calls, undefined);
    });

    it('should handle mixed user content with tool_result and text -> multiple messages', () => {
        const messages = [
            {
                role: 'user',
                content: [
                    { type: 'tool_result', tool_use_id: 'tool_1', content: 'Result 1' },
                    { type: 'text', text: 'Now do something else' }
                ]
            }
        ];
        const result = convertAnthropicMessages(messages);
        // Should expand into multiple messages
        assert.ok(result.length >= 2);
        const toolMsg = result.find(m => m.role === 'tool');
        assert.ok(toolMsg);
        assert.equal(toolMsg.tool_call_id, 'tool_1');
        assert.equal(toolMsg.content, 'Result 1');
        const userMsg = result.find(m => m.role === 'user');
        assert.ok(userMsg);
        assert.equal(userMsg.content, 'Now do something else');
    });

    it('should handle empty messages array', () => {
        const result = convertAnthropicMessages([]);
        assert.deepEqual(result, []);
    });
});

describe('convertAnthropicTools', () => {
    const { convertAnthropicTools } = converter;

    it('should convert basic tool definition', () => {
        const tools = [{
            name: 'get_weather',
            description: 'Get current weather',
            input_schema: { type: 'object', properties: { city: { type: 'string' } } }
        }];
        const result = convertAnthropicTools(tools);
        assert.equal(result.length, 1);
        assert.equal(result[0].type, 'function');
        assert.equal(result[0].function.name, 'get_weather');
        assert.equal(result[0].function.description, 'Get current weather');
        assert.deepEqual(result[0].function.parameters, { type: 'object', properties: { city: { type: 'string' } } });
    });

    it('should handle tools without description', () => {
        const tools = [{
            name: 'search',
            input_schema: { type: 'object', properties: { q: { type: 'string' } } }
        }];
        const result = convertAnthropicTools(tools);
        assert.equal(result[0].function.name, 'search');
        assert.equal(result[0].function.description, undefined);
        assert.ok(!('description' in result[0].function));
    });

    it('should return undefined for null input', () => {
        assert.equal(convertAnthropicTools(null), undefined);
    });

    it('should return undefined for undefined input', () => {
        assert.equal(convertAnthropicTools(undefined), undefined);
    });

    it('should return undefined for non-array input', () => {
        assert.equal(convertAnthropicTools('tools'), undefined);
    });
});

describe('convertAnthropicToolChoice', () => {
    const { convertAnthropicToolChoice } = converter;

    it('should convert "auto" to "auto"', () => {
        assert.equal(convertAnthropicToolChoice('auto'), 'auto');
    });

    it('should convert "any" to "required"', () => {
        assert.equal(convertAnthropicToolChoice('any'), 'required');
    });

    it('should convert "none" to "none"', () => {
        assert.equal(convertAnthropicToolChoice('none'), 'none');
    });

    it('should convert specific tool choice', () => {
        const result = convertAnthropicToolChoice({ type: 'tool', name: 'get_weather' });
        assert.deepEqual(result, { type: 'function', function: { name: 'get_weather' } });
    });

    it('should return undefined for null input', () => {
        assert.equal(convertAnthropicToolChoice(null), undefined);
    });

    it('should return undefined for undefined input', () => {
        assert.equal(convertAnthropicToolChoice(undefined), undefined);
    });

    it('should return undefined for unrecognized object', () => {
        assert.equal(convertAnthropicToolChoice({ type: 'unknown' }), undefined);
    });
});

describe('convertAnthropicToOpenaiRequest', () => {
    const { convertAnthropicToOpenaiRequest } = converter;

    it('should convert basic request with system prompt', () => {
        const result = convertAnthropicToOpenaiRequest({
            model: 'claude-3-5-sonnet-20241022',
            system: 'You are a helpful assistant.',
            messages: [
                { role: 'user', content: 'Hello' }
            ],
            max_tokens: 1024
        });
        assert.equal(result.model, 'claude-3-5-sonnet-20241022');
        assert.equal(result.messages[0].role, 'system');
        assert.equal(result.messages[0].content, 'You are a helpful assistant.');
        assert.equal(result.messages[1].role, 'user');
        assert.equal(result.messages[1].content, 'Hello');
        assert.equal(result.max_tokens, 1024);
    });

    it('should convert system prompt as array of content blocks', () => {
        const result = convertAnthropicToOpenaiRequest({
            model: 'claude-3',
            system: [
                { type: 'text', text: 'You are helpful.' },
                { type: 'text', text: 'Be concise.' }
            ],
            messages: [{ role: 'user', content: 'Hi' }]
        });
        assert.equal(result.messages[0].role, 'system');
        assert.equal(result.messages[0].content, 'You are helpful.\nBe concise.');
    });

    it('should convert stop_sequences to stop', () => {
        const result = convertAnthropicToOpenaiRequest({
            model: 'claude-3',
            messages: [{ role: 'user', content: 'Hi' }],
            stop_sequences: ['\n\nHuman:', '</result>']
        });
        assert.deepEqual(result.stop, ['\n\nHuman:', '</result>']);
    });

    it('should preserve temperature and top_p', () => {
        const result = convertAnthropicToOpenaiRequest({
            model: 'claude-3',
            messages: [{ role: 'user', content: 'Hi' }],
            temperature: 0.7,
            top_p: 0.9
        });
        assert.equal(result.temperature, 0.7);
        assert.equal(result.top_p, 0.9);
    });

    it('should preserve stream flag', () => {
        const result = convertAnthropicToOpenaiRequest({
            model: 'claude-3',
            messages: [{ role: 'user', content: 'Hi' }],
            stream: true
        });
        assert.equal(result.stream, true);
    });

    it('should inject stream_options.include_usage when streaming', () => {
        const result = convertAnthropicToOpenaiRequest({
            model: 'claude-3',
            messages: [{ role: 'user', content: 'Hi' }],
            stream: true
        });
        assert.deepEqual(result.stream_options, { include_usage: true });
    });

    it('should not inject stream_options when not streaming', () => {
        const result = convertAnthropicToOpenaiRequest({
            model: 'claude-3',
            messages: [{ role: 'user', content: 'Hi' }],
            stream: false
        });
        assert.equal(result.stream_options, undefined);
    });

    it('should include tools when present', () => {
        const result = convertAnthropicToOpenaiRequest({
            model: 'claude-3',
            messages: [{ role: 'user', content: 'Hi' }],
            tools: [{
                name: 'search',
                description: 'Search the web',
                input_schema: { type: 'object', properties: { q: { type: 'string' } } }
            }],
            tool_choice: 'auto'
        });
        assert.ok(result.tools);
        assert.equal(result.tools[0].type, 'function');
        assert.equal(result.tools[0].function.name, 'search');
        assert.equal(result.tool_choice, 'auto');
    });

    it('should not include metadata or cache_control fields', () => {
        const result = convertAnthropicToOpenaiRequest({
            model: 'claude-3',
            messages: [{ role: 'user', content: 'Hi' }],
            metadata: { user_id: '123' },
            system: [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }]
        });
        assert.equal(result.metadata, undefined);
        assert.equal(result['cache_control'], undefined);
    });

    it('should handle request without system prompt', () => {
        const result = convertAnthropicToOpenaiRequest({
            model: 'claude-3',
            messages: [{ role: 'user', content: 'Hello' }]
        });
        assert.equal(result.messages[0].role, 'user');
        assert.equal(result.messages.length, 1);
    });
});

describe('convertOpenaiToAnthropicResponse', () => {
    const { convertOpenaiToAnthropicResponse } = converter;

    it('should convert simple text response', () => {
        const openaiRes = {
            id: 'chatcmpl-123',
            model: 'gpt-4',
            choices: [{
                message: { content: 'Hello', role: 'assistant' },
                finish_reason: 'stop'
            }],
            usage: { prompt_tokens: 10, completion_tokens: 5 }
        };
        const result = convertOpenaiToAnthropicResponse(openaiRes);
        assert.equal(result.type, 'message');
        assert.equal(result.role, 'assistant');
        assert.equal(result.model, 'gpt-4');
        assert.equal(result.stop_reason, 'end_turn');
        assert.equal(result.stop_sequence, null);
        assert.equal(result.content.length, 1);
        assert.equal(result.content[0].type, 'text');
        assert.equal(result.content[0].text, 'Hello');
        assert.equal(result.usage.input_tokens, 10);
        assert.equal(result.usage.output_tokens, 5);
    });

    it('should convert tool call response', () => {
        const openaiRes = {
            id: 'chatcmpl-456',
            model: 'gpt-4',
            choices: [{
                message: {
                    role: 'assistant',
                    tool_calls: [{
                        id: 'call_abc',
                        type: 'function',
                        function: { name: 'get_weather', arguments: '{"city":"London"}' }
                    }]
                },
                finish_reason: 'tool_calls'
            }],
            usage: { prompt_tokens: 20, completion_tokens: 10 }
        };
        const result = convertOpenaiToAnthropicResponse(openaiRes);
        assert.equal(result.stop_reason, 'tool_use');
        assert.equal(result.content.length, 1);
        assert.equal(result.content[0].type, 'tool_use');
        assert.equal(result.content[0].id, 'call_abc');
        assert.equal(result.content[0].name, 'get_weather');
        assert.deepEqual(result.content[0].input, { city: 'London' });
    });

    it('should convert response with both text and tool calls', () => {
        const openaiRes = {
            id: 'chatcmpl-789',
            model: 'gpt-4',
            choices: [{
                message: {
                    role: 'assistant',
                    content: 'Let me check that for you.',
                    tool_calls: [{
                        id: 'call_def',
                        type: 'function',
                        function: { name: 'search', arguments: '{"q":"test"}' }
                    }]
                },
                finish_reason: 'tool_calls'
            }],
            usage: { prompt_tokens: 15, completion_tokens: 8 }
        };
        const result = convertOpenaiToAnthropicResponse(openaiRes);
        assert.equal(result.content.length, 2);
        assert.equal(result.content[0].type, 'text');
        assert.equal(result.content[0].text, 'Let me check that for you.');
        assert.equal(result.content[1].type, 'tool_use');
        assert.equal(result.content[1].name, 'search');
    });

    it('should map finish_reason: stop→end_turn, length→max_tokens, tool_calls→tool_use', () => {
        const cases = [
            { finish_reason: 'stop', expected: 'end_turn' },
            { finish_reason: 'length', expected: 'max_tokens' },
            { finish_reason: 'tool_calls', expected: 'tool_use' },
            { finish_reason: 'function_call', expected: 'tool_use' },
            { finish_reason: 'content_filter', expected: 'refusal' }
        ];
        for (const { finish_reason, expected } of cases) {
            const res = convertOpenaiToAnthropicResponse({
                id: 'chatcmpl-1', model: 'gpt-4',
                choices: [{ message: { content: 'x', role: 'assistant' }, finish_reason }],
                usage: { prompt_tokens: 1, completion_tokens: 1 }
            });
            assert.equal(res.stop_reason, expected, `finish_reason=${finish_reason}`);
        }
    });

    it('should convert reasoning_content as thinking block', () => {
        const openaiRes = {
            id: 'chatcmpl-think',
            model: 'gpt-4',
            choices: [{
                message: {
                    role: 'assistant',
                    reasoning_content: 'Let me think about this...',
                    content: 'Here is my answer'
                },
                finish_reason: 'stop'
            }],
            usage: { prompt_tokens: 10, completion_tokens: 20 }
        };
        const result = convertOpenaiToAnthropicResponse(openaiRes);
        assert.equal(result.content.length, 2);
        assert.equal(result.content[0].type, 'thinking');
        assert.equal(result.content[0].thinking, 'Let me think about this...');
        assert.equal(result.content[1].type, 'text');
        assert.equal(result.content[1].text, 'Here is my answer');
    });

    it('should map usage tokens correctly', () => {
        const openaiRes = {
            id: 'chatcmpl-usage',
            model: 'gpt-4',
            choices: [{ message: { content: 'Hi', role: 'assistant' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 50 }
        };
        const result = convertOpenaiToAnthropicResponse(openaiRes);
        assert.equal(result.usage.input_tokens, 100);
        assert.equal(result.usage.output_tokens, 50);
    });

    it('should subtract cached_tokens from input_tokens', () => {
        const openaiRes = {
            id: 'chatcmpl-cache',
            model: 'gpt-4',
            choices: [{ message: { content: 'Hi', role: 'assistant' }, finish_reason: 'stop' }],
            usage: {
                prompt_tokens: 1000,
                completion_tokens: 50,
                prompt_tokens_details: { cached_tokens: 800 }
            }
        };
        const result = convertOpenaiToAnthropicResponse(openaiRes);
        // prompt_tokens 是总量(含缓存),input_tokens 应为扣除缓存后的纯输入
        assert.equal(result.usage.input_tokens, 200);
        assert.equal(result.usage.cache_read_input_tokens, 800);
        assert.equal(result.usage.cache_creation_input_tokens, 0);
        assert.equal(result.usage.output_tokens, 50);
    });

    it('should subtract cache_creation_input_tokens from input_tokens', () => {
        const openaiRes = {
            id: 'chatcmpl-cre',
            model: 'gpt-4',
            choices: [{ message: { content: 'Hi', role: 'assistant' }, finish_reason: 'stop' }],
            usage: {
                prompt_tokens: 1000,
                completion_tokens: 50,
                prompt_tokens_details: { cached_tokens: 300, cache_creation_input_tokens: 200 }
            }
        };
        const result = convertOpenaiToAnthropicResponse(openaiRes);
        assert.equal(result.usage.input_tokens, 500); // 1000 - 300 - 200
        assert.equal(result.usage.cache_read_input_tokens, 300);
        assert.equal(result.usage.cache_creation_input_tokens, 200);
    });

    it('should generate id with msg_ prefix', () => {
        const openaiRes = {
            id: 'chatcmpl-idtest',
            model: 'gpt-4',
            choices: [{ message: { content: 'Hi', role: 'assistant' }, finish_reason: 'stop' }],
            usage: {}
        };
        const result = convertOpenaiToAnthropicResponse(openaiRes);
        assert.ok(result.id.startsWith('msg_'));
        assert.ok(result.id.length > 4);
    });

    it('should handle tool_calls with invalid JSON arguments', () => {
        const openaiRes = {
            id: 'chatcmpl-badjson',
            model: 'gpt-4',
            choices: [{
                message: {
                    role: 'assistant',
                    tool_calls: [{
                        id: 'call_xyz',
                        type: 'function',
                        function: { name: 'test', arguments: 'not-json' }
                    }]
                },
                finish_reason: 'tool_calls'
            }],
            usage: {}
        };
        const result = convertOpenaiToAnthropicResponse(openaiRes);
        assert.deepEqual(result.content[0].input, {});
    });
});

describe('createAnthropicStreamTransformer', () => {
    const { createAnthropicStreamTransformer } = converter;
    const { Readable } = require('stream');

    async function collectStream(readable) {
        const chunks = [];
        for await (const chunk of readable) { chunks.push(chunk.toString()); }
        return chunks.join('');
    }

    function parseSSEEvents(raw) {
        const events = [];
        const blocks = raw.split('\n\n').filter(b => b.trim());
        for (const block of blocks) {
            const lines = block.split('\n');
            let eventType = 'message';
            let data = '';
            for (const line of lines) {
                if (line.startsWith('event: ')) eventType = line.slice(7);
                if (line.startsWith('data: ')) data = line.slice(6);
            }
            if (data) events.push({ event: eventType, data: JSON.parse(data) });
        }
        return events;
    }

    function makeSSE(data) {
        return `data: ${JSON.stringify(data)}\n\n`;
    }

    it('should convert simple text streaming', async () => {
        const chunks = [
            { choices: [{ delta: { content: 'Hello' } }] },
            { choices: [{ delta: { content: ' world' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] }
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        // Verify event sequence
        const types = events.map(e => e.event);
        assert.ok(types.includes('message_start'), 'should have message_start');
        assert.ok(types.includes('content_block_start'), 'should have content_block_start');
        assert.ok(types.includes('content_block_delta'), 'should have content_block_delta');
        assert.ok(types.includes('content_block_stop'), 'should have content_block_stop');
        assert.ok(types.includes('message_delta'), 'should have message_delta');
        assert.ok(types.includes('message_stop'), 'should have message_stop');

        // Verify order: message_start first, message_stop last
        assert.equal(types[0], 'message_start');
        assert.equal(types[types.length - 1], 'message_stop');

        // Verify message_start structure
        const msgStart = events.find(e => e.event === 'message_start');
        assert.equal(msgStart.data.type, 'message_start');
        assert.equal(msgStart.data.message.model, 'gpt-4');
        assert.equal(msgStart.data.message.usage.input_tokens, 10);

        // Verify content_block_start has text type
        const blockStart = events.find(e => e.event === 'content_block_start');
        assert.equal(blockStart.data.content_block.type, 'text');

        // Verify text delta content
        const deltas = events.filter(e => e.event === 'content_block_delta');
        assert.equal(deltas[0].data.delta.text, 'Hello');
        assert.equal(deltas[1].data.delta.text, ' world');

        // Verify message_delta has stop_reason
        const msgDelta = events.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'end_turn');
    });

    it('should convert tool call streaming', async () => {
        const chunks = [
            { choices: [{ delta: { tool_calls: [{ id: 'call_1', function: { name: 'get_weather', arguments: '' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ function: { arguments: '{"ci' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ function: { arguments: 'ty":"London"}' } }] } }] },
            { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const types = events.map(e => e.event);
        // Should have tool_use content block start
        const blockStart = events.find(e => e.event === 'content_block_start');
        assert.equal(blockStart.data.content_block.type, 'tool_use');
        assert.equal(blockStart.data.content_block.name, 'get_weather');
        assert.equal(blockStart.data.content_block.id, 'call_1');

        // Should have input_json_delta chunks
        const jsonDeltas = events.filter(e =>
            e.event === 'content_block_delta' && e.data.delta.type === 'input_json_delta'
        );
        assert.ok(jsonDeltas.length >= 2, 'should have multiple input_json_delta events');

        // Verify stop_reason is tool_use
        const msgDelta = events.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
    });

    it('should convert reasoning_content as thinking blocks', async () => {
        const chunks = [
            { choices: [{ delta: { reasoning_content: 'Thinking...' } }] },
            { choices: [{ delta: { reasoning_content: ' More thought.' } }] },
            { choices: [{ delta: { content: 'Answer' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] }
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer('gpt-4', 5);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        // Should have thinking content block start
        const blockStarts = events.filter(e => e.event === 'content_block_start');
        assert.equal(blockStarts.length, 2, 'should have 2 content blocks (thinking + text)');

        assert.equal(blockStarts[0].data.content_block.type, 'thinking');
        assert.equal(blockStarts[1].data.content_block.type, 'text');

        // Verify thinking deltas
        const thinkingDeltas = events.filter(e =>
            e.event === 'content_block_delta' && e.data.delta.type === 'thinking_delta'
        );
        assert.equal(thinkingDeltas.length, 2);
        assert.equal(thinkingDeltas[0].data.delta.thinking, 'Thinking...');
        assert.equal(thinkingDeltas[1].data.delta.thinking, ' More thought.');

        // Verify text delta
        const textDeltas = events.filter(e =>
            e.event === 'content_block_delta' && e.data.delta.type === 'text_delta'
        );
        assert.equal(textDeltas.length, 1);
        assert.equal(textDeltas[0].data.delta.text, 'Answer');
    });

    it('should handle [DONE] marker', async () => {
        const chunks = [
            { choices: [{ delta: { content: 'Hi' } }] }
        ];
        const sseData = chunks.map(makeSSE).join('') + 'data: [DONE]\n\n';
        const input = Readable.from([sseData]);
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const types = events.map(e => e.event);
        assert.ok(types.includes('message_stop'), 'should have message_stop after [DONE]');
    });
});

describe('createAnthropicStreamTransformer — edge cases', () => {
    const { createAnthropicStreamTransformer } = converter;
    const { Readable } = require('stream');

    async function collectStream(readable) {
        const chunks = [];
        for await (const chunk of readable) { chunks.push(chunk.toString()); }
        return chunks.join('');
    }

    function parseSSEEvents(raw) {
        const events = [];
        const blocks = raw.split('\n\n').filter(b => b.trim());
        for (const block of blocks) {
            const lines = block.split('\n');
            let eventType = 'message';
            let data = '';
            for (const line of lines) {
                if (line.startsWith('event: ')) eventType = line.slice(7);
                if (line.startsWith('data: ')) data = line.slice(6);
            }
            if (data) events.push({ event: eventType, data: JSON.parse(data) });
        }
        return events;
    }

    function makeSSE(data) {
        return `data: ${JSON.stringify(data)}\n\n`;
    }

    it('should handle SSE event split across two chunks', async () => {
        const fullEvent = makeSSE({ choices: [{ delta: { content: 'Hello world' } }] });
        const mid = Math.floor(fullEvent.length / 2);
        const input = Readable.from([fullEvent.slice(0, mid), fullEvent.slice(mid)]);
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const textDeltas = events.filter(e =>
            e.event === 'content_block_delta' && e.data.delta.type === 'text_delta'
        );
        assert.equal(textDeltas.length, 1);
        assert.equal(textDeltas[0].data.delta.text, 'Hello world');
    });

    it('should handle multiple SSE events in a single chunk', async () => {
        const sseData = [
            makeSSE({ choices: [{ delta: { content: 'Hello' } }] }),
            makeSSE({ choices: [{ delta: { content: ' world' } }] }),
            makeSSE({ choices: [{ delta: {}, finish_reason: 'stop' }] })
        ].join('');

        const input = Readable.from([sseData]);
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const textDeltas = events.filter(e =>
            e.event === 'content_block_delta' && e.data.delta.type === 'text_delta'
        );
        assert.equal(textDeltas.length, 2);
        assert.equal(textDeltas[0].data.delta.text, 'Hello');
        assert.equal(textDeltas[1].data.delta.text, ' world');
        assert.ok(events.map(e => e.event).includes('message_stop'));
    });

    it('should handle 200 tokens without data loss', async () => {
        const chunks = [];
        for (let i = 0; i < 200; i++) {
            chunks.push({ choices: [{ delta: { content: `t${i} ` } }] });
        }
        chunks.push({ choices: [{ delta: {}, finish_reason: 'stop' }] });

        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer('gpt-4', 100);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const textDeltas = events.filter(e =>
            e.event === 'content_block_delta' && e.data.delta.type === 'text_delta'
        );
        assert.equal(textDeltas.length, 200, 'should preserve all 200 tokens');
        assert.equal(textDeltas[0].data.delta.text, 't0 ');
        assert.equal(textDeltas[199].data.delta.text, 't199 ');
    });

    it('should handle UTF-8 CJK characters in streaming', async () => {
        const chunks = [
            { choices: [{ delta: { content: '你好' } }] },
            { choices: [{ delta: { content: '世界' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] }
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const textDeltas = events.filter(e =>
            e.event === 'content_block_delta' && e.data.delta.type === 'text_delta'
        );
        assert.equal(textDeltas.length, 2);
        assert.equal(textDeltas[0].data.delta.text, '你好');
        assert.equal(textDeltas[1].data.delta.text, '世界');
    });

    it('should handle UTF-8 bytes split across chunk boundaries', async () => {
        const fullSSE = makeSSE({ choices: [{ delta: { content: '你好世界' } }] });
        // Split in the middle of a multi-byte UTF-8 char
        const bytes = Buffer.from(fullSSE);
        const splitAt = bytes.indexOf(Buffer.from('好'));
        const chunks = [
            bytes.subarray(0, splitAt + 2),  // partial bytes of 好
            bytes.subarray(splitAt + 2)
        ];

        const input = Readable.from(chunks);
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const textDeltas = events.filter(e =>
            e.event === 'content_block_delta' && e.data.delta.type === 'text_delta'
        );
        assert.equal(textDeltas.length, 1);
        assert.equal(textDeltas[0].data.delta.text, '你好世界');
    });

    it('should skip empty content deltas', async () => {
        const chunks = [
            { choices: [{ delta: { content: '' } }] },
            { choices: [{ delta: { content: 'Hello' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] }
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const textDeltas = events.filter(e =>
            e.event === 'content_block_delta' && e.data.delta.type === 'text_delta'
        );
        assert.equal(textDeltas.length, 1);
        assert.equal(textDeltas[0].data.delta.text, 'Hello');
    });

    it('should handle interleaved thinking and text transitions', async () => {
        const chunks = [
            { choices: [{ delta: { reasoning_content: 'Step 1' } }] },
            { choices: [{ delta: { content: 'Partial' } }] },
            { choices: [{ delta: { reasoning_content: 'Reconsidering...' } }] },
            { choices: [{ delta: { content: 'Final' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] }
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const blockStarts = events.filter(e => e.event === 'content_block_start');
        assert.equal(blockStarts.length, 4);
        assert.equal(blockStarts[0].data.content_block.type, 'thinking');
        assert.equal(blockStarts[1].data.content_block.type, 'text');
        assert.equal(blockStarts[2].data.content_block.type, 'thinking');
        assert.equal(blockStarts[3].data.content_block.type, 'text');
    });

    it('should count output_tokens correctly', async () => {
        const chunks = [
            { choices: [{ delta: { content: 'a' } }] },
            { choices: [{ delta: { content: 'b' } }] },
            { choices: [{ delta: { content: 'c' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] }
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const msgDelta = events.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.usage.output_tokens, 3);
    });

    it('should backfill real usage from include_usage chunk', async () => {
        const sseData = [
            makeSSE({ choices: [{ delta: { content: 'Hello' } }] }),
            makeSSE({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
            makeSSE({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } } }),
            'data: [DONE]\n\n'
        ].join('');
        const input = Readable.from([sseData]);
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const msgDelta = events.find(e => e.event === 'message_delta');
        // message_delta 用 include_usage 真实值：input 扣缓存，output 用 completion_tokens 而非块计数
        assert.equal(msgDelta.data.usage.input_tokens, 200); // 1000 - 800
        assert.equal(msgDelta.data.usage.cache_read_input_tokens, 800);
        assert.equal(msgDelta.data.usage.output_tokens, 50);
        assert.equal(msgDelta.data.delta.stop_reason, 'end_turn');
    });

    it('should fall back to delta count when no usage chunk', async () => {
        const chunks = [
            { choices: [{ delta: { content: 'a' } }] },
            { choices: [{ delta: { content: 'b' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] }
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const msgDelta = events.find(e => e.event === 'message_delta');
        // 无 usage chunk：output_tokens 退回块计数，且不含 input_tokens(不覆盖 message_start 估值)
        assert.equal(msgDelta.data.usage.output_tokens, 2);
        assert.equal(msgDelta.data.usage.input_tokens, undefined);
    });

    it('should handle SSE with event type prefix lines', async () => {
        const sseData = 'event: response.delta\ndata: ' +
            JSON.stringify({ choices: [{ delta: { content: 'test' } }] }) + '\n\n' +
            'data: [DONE]\n\n';
        const input = Readable.from([sseData]);
        const transformer = createAnthropicStreamTransformer('gpt-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const textDeltas = events.filter(e =>
            e.event === 'content_block_delta' && e.data.delta.type === 'text_delta'
        );
        assert.equal(textDeltas.length, 1);
        assert.equal(textDeltas[0].data.delta.text, 'test');
    });

    it('should handle OpenRouter reasoning field as thinking', async () => {
        const chunks = [
            { choices: [{ delta: { reasoning: 'OpenRouter thinking...' } }] },
            { choices: [{ delta: { content: 'Answer' } }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] }
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer('gpt-4', 5);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);

        const thinkingDeltas = events.filter(e =>
            e.event === 'content_block_delta' && e.data.delta.type === 'thinking_delta'
        );
        assert.equal(thinkingDeltas.length, 1);
        assert.equal(thinkingDeltas[0].data.delta.thinking, 'OpenRouter thinking...');
    });
});

describe('convertOpenaiErrorToAnthropic', () => {
    const { convertOpenaiErrorToAnthropic } = converter;

    it('should convert OpenAI error format to Anthropic format', () => {
        const result = convertOpenaiErrorToAnthropic(
            { error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' } },
            401
        );
        assert.equal(result.type, 'error');
        assert.equal(result.error.type, 'invalid_request_error');
        assert.equal(result.error.message, 'Invalid API key');
    });

    it('should handle missing error fields with defaults', () => {
        const result = convertOpenaiErrorToAnthropic(
            { error: {} },
            500
        );
        assert.equal(result.type, 'error');
        assert.equal(result.error.type, 'api_error');
        assert.equal(result.error.message, 'HTTP 500');
    });

    it('should create error from status code alone', () => {
        const cases = [
            { statusCode: 400, expectedType: 'invalid_request_error' },
            { statusCode: 401, expectedType: 'authentication_error' },
            { statusCode: 403, expectedType: 'permission_error' },
            { statusCode: 404, expectedType: 'not_found_error' },
            { statusCode: 429, expectedType: 'rate_limit_error' },
            { statusCode: 500, expectedType: 'api_error' },
            { statusCode: 502, expectedType: 'api_error' },
            { statusCode: 503, expectedType: 'overloaded_error' }
        ];
        for (const { statusCode, expectedType } of cases) {
            const result = convertOpenaiErrorToAnthropic(null, statusCode);
            assert.equal(result.error.type, expectedType, `statusCode=${statusCode}`);
            assert.equal(result.error.message, `HTTP ${statusCode}`);
        }
    });

    it('should handle null error and null statusCode', () => {
        const result = convertOpenaiErrorToAnthropic(null, null);
        assert.equal(result.type, 'error');
        assert.equal(result.error.type, 'api_error');
        assert.equal(result.error.message, 'Unknown error');
    });
});

describe('estimateInputTokens', () => {
    const { estimateInputTokens } = converter;

    it('should count system + messages + tools', () => {
        const body = {
            system: 'You are helpful.',
            messages: [{ role: 'user', content: 'Hi' }],
            tools: [{ name: 'search', input_schema: { type: 'object' } }]
        };
        assert.equal(estimateInputTokens(body), 30);
    });

    it('should handle body with only messages', () => {
        const body = { messages: [{ role: 'user', content: 'Hello world' }] };
        assert.equal(estimateInputTokens(body), 12);
    });

    it('图片块固定 1024 token,忽略 base64 长度', () => {
        const make = (n) => ({
            model: 'claude-x',
            messages: [{ role: 'user', content: [
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(n) } }
            ] }]
        });
        assert.equal(estimateInputTokens(make(4)), 1034);
        assert.equal(estimateInputTokens(make(2000000)), 1034, 'base64 体积不得进入估算');
    });

    it('中文按 CJK 字符加权计数,不再低估约 4 倍', () => {
        const body = { messages: [{ role: 'user', content: '你好世界'.repeat(25) }] };
        assert.equal(estimateInputTokens(body), 93);
        assert.ok(estimateInputTokens(body) > Math.ceil(JSON.stringify([body.messages]).length / 4));
    });

    it('tool_result 内嵌套的图片同样计数', () => {
        const body = {
            messages: [{ role: 'user', content: [{
                type: 'tool_result', tool_use_id: 't1',
                content: [
                    { type: 'text', text: 'ok' },
                    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'B'.repeat(500000) } }
                ]
            }] }]
        };
        assert.equal(estimateInputTokens(body), 1057);
    });

    it('document:文本源按文本计,base64 源每块固定 1024 且忽略数据长度', () => {
        const textDoc = {
            messages: [{ role: 'user', content: [
                { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'hello document' } }
            ] }]
        };
        assert.equal(estimateInputTokens(textDoc), 35);
        const makePdf = (n) => ({
            messages: [{ role: 'user', content: [
                { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'C'.repeat(n) } }
            ] }]
        });
        assert.equal(estimateInputTokens(makePdf(4)), 1034);
        assert.equal(estimateInputTokens(makePdf(3000000)), 1034);
    });

    it('媒体块的 title/context 等附属文本按普通文本计,且不随 base64 长度变化', () => {
        const img = (n) => ({
            messages: [{ role: 'user', content: [
                { type: 'image', title: '架构图', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(n) } }
            ] }]
        });
        assert.equal(estimateInputTokens(img(4)), 1039);
        assert.equal(estimateInputTokens(img(500000)), 1039);
        const doc = (n) => ({
            messages: [{ role: 'user', content: [
                { type: 'document', title: 'PDF 标题', context: '这是一段很长的中文文档说明',
                    source: { type: 'base64', media_type: 'application/pdf', data: 'C'.repeat(n) } }
            ] }]
        });
        assert.equal(estimateInputTokens(doc(4)), 1054);
        assert.equal(estimateInputTokens(doc(3000000)), 1054);
    });

    it('全角标点按 CJK 加权,ASCII 混排按各自字符类计', () => {
        const body = { messages: [{ role: 'user', content: 'hello，world。你好！' }] };
        assert.equal(estimateInputTokens(body), 16);
    });

    it('tool_result 内嵌 document 计数且忽略 base64 长度', () => {
        const make = (n) => ({
            messages: [{ role: 'user', content: [{
                type: 'tool_result', tool_use_id: 't1',
                content: [
                    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'D'.repeat(n) } }
                ]
            }] }]
        });
        assert.equal(estimateInputTokens(make(4)), 1049);
        assert.equal(estimateInputTokens(make(3000000)), 1049);
    });

    it('多个媒体块逐块累加,不遗漏不重复', () => {
        const body = {
            messages: [{ role: 'user', content: [
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(10) } },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'B'.repeat(10) } }
            ] }]
        };
        assert.equal(estimateInputTokens(body), 2060);
    });

    it('thinking.signature 与 redacted_thinking 加密数据不计,thinking 正文计入', () => {
        const make = (n) => ({
            messages: [{ role: 'assistant', content: [
                { type: 'thinking', thinking: 'let me think', signature: 'S'.repeat(n) },
                { type: 'text', text: 'answer' }
            ] }]
        });
        assert.equal(estimateInputTokens(make(4)), 32);
        assert.equal(estimateInputTokens(make(100000)), 32);
        const redacted = {
            messages: [{ role: 'assistant', content: [
                { type: 'redacted_thinking', data: 'R'.repeat(100000) }
            ] }]
        };
        assert.ok(estimateInputTokens(redacted) < 20, 'redacted_thinking 加密数据不计入');
    });

    it('空/非法 body 返回 0 不抛异常', () => {
        assert.equal(estimateInputTokens({}), 0);
        assert.equal(estimateInputTokens(null), 0);
        assert.equal(estimateInputTokens(undefined), 0);
        assert.equal(estimateInputTokens('not-an-object'), 0);
    });
});

describe('convertOpenaiToAnthropicResponse — model override', () => {
    const { convertOpenaiToAnthropicResponse } = converter;

    function makeRes() {
        return {
            id: 'chatcmpl-override',
            model: 'glm-4.5',
            choices: [{ message: { content: 'Hi', role: 'assistant' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1 }
        };
    }

    it('should use upstream model name by default', () => {
        assert.equal(convertOpenaiToAnthropicResponse(makeRes()).model, 'glm-4.5');
    });

    it('should override model with second argument', () => {
        assert.equal(convertOpenaiToAnthropicResponse(makeRes(), 'claude-opus-4').model, 'claude-opus-4');
    });
});

describe('createAnthropicStreamTransformer — model following', () => {
    const { createAnthropicStreamTransformer } = converter;
    const { Readable } = require('stream');

    async function collectStream(readable) {
        const chunks = [];
        for await (const chunk of readable) { chunks.push(chunk.toString()); }
        return chunks.join('');
    }

    function parseSSEEvents(raw) {
        const events = [];
        const blocks = raw.split('\n\n').filter(b => b.trim());
        for (const block of blocks) {
            const lines = block.split('\n');
            let eventType = 'message';
            let data = '';
            for (const line of lines) {
                if (line.startsWith('event: ')) eventType = line.slice(7);
                if (line.startsWith('data: ')) data = line.slice(6);
            }
            if (data) events.push({ event: eventType, data: JSON.parse(data) });
        }
        return events;
    }

    function makeSSE(data) {
        return `data: ${JSON.stringify(data)}\n\n`;
    }

    it('should follow upstream model name when model is null', async () => {
        const chunks = [
            { model: 'glm-4.5', choices: [{ delta: { content: 'Hi' } }] },
            { model: 'glm-4.5', choices: [{ delta: {}, finish_reason: 'stop' }] }
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer(null, 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);
        const msgStart = events.find(e => e.event === 'message_start');
        assert.equal(msgStart.data.message.model, 'glm-4.5');
    });

    it('should keep fixed model name when model is given', async () => {
        const chunks = [
            { model: 'glm-4.5', choices: [{ delta: { content: 'Hi' } }] },
            { model: 'glm-4.5', choices: [{ delta: {}, finish_reason: 'stop' }] }
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const transformer = createAnthropicStreamTransformer('claude-opus-4', 10);
        const output = await collectStream(input.pipe(transformer));
        const events = parseSSEEvents(output);
        const msgStart = events.find(e => e.event === 'message_start');
        assert.equal(msgStart.data.message.model, 'claude-opus-4');
    });
});

describe('createModelRewriteStream', () => {
    const { createModelRewriteStream } = converter;
    const { Readable } = require('stream');

    async function rewrite(chunks, modelName = 'requested-model') {
        const input = Readable.from(chunks.map(c => Buffer.isBuffer(c) ? c : Buffer.from(c)));
        const output = await new Promise((resolve, reject) => {
            const out = [];
            input.pipe(createModelRewriteStream(modelName))
                .on('data', c => out.push(c))
                .on('end', () => resolve(Buffer.concat(out)))
                .on('error', reject);
        });
        return output.toString('utf8');
    }

    function parseDataLines(raw) {
        return raw.split('\n')
            .filter(l => l.startsWith('data: ') && l.slice(6) !== '[DONE]')
            .map(l => JSON.parse(l.slice(6)));
    }

    const dataLine = (obj) => `data: ${JSON.stringify(obj)}\n`;

    it('should rewrite top-level model in SSE data lines', async () => {
        const raw = dataLine({ id: '1', model: 'glm-4.5', choices: [{ delta: { content: 'hi' } }] });
        const result = await rewrite([raw]);
        const objs = parseDataLines(result);
        assert.equal(objs[0].model, 'requested-model');
        assert.equal(objs[0].choices[0].delta.content, 'hi');
    });

    it('should rewrite every data line across multiple chunks', async () => {
        const chunks = [
            dataLine({ model: 'glm-4.5', choices: [{ delta: { content: 'a' } }] }),
            dataLine({ model: 'glm-4.5', choices: [{ delta: { content: 'b' } }] }),
            'data: [DONE]\n'
        ];
        const result = await rewrite(chunks);
        const objs = parseDataLines(result);
        assert.equal(objs.length, 2);
        assert.ok(objs.every(o => o.model === 'requested-model'));
        assert.ok(result.includes('[DONE]'));
    });

    it('should handle SSE line split at arbitrary chunk boundaries', async () => {
        const raw = Buffer.from(dataLine({ id: '1', model: 'glm-4.5', content: 'x' }));
        const mid = Math.floor(raw.length / 2);
        const result = await rewrite([raw.subarray(0, mid), raw.subarray(mid)]);
        assert.equal(parseDataLines(result)[0].model, 'requested-model');
    });

    it('should keep UTF-8 intact when split mid-character inside a line', async () => {
        const raw = Buffer.from(dataLine({ model: 'glm-4.5', content: '你好世界，多字节测试' }));
        const splitAt = raw.indexOf(Buffer.from('世界')) + 3; // 切在「世」的中间字节
        const result = await rewrite([raw.subarray(0, splitAt), raw.subarray(splitAt)]);
        const obj = parseDataLines(result)[0];
        assert.equal(obj.model, 'requested-model');
        assert.equal(obj.content, '你好世界，多字节测试');
    });

    it('should not touch model literal inside content strings', async () => {
        // 正文中的 JSON 示例（字符串值内的转义字面量）不能被误伤
        const obj = { model: 'glm-4.5', choices: [{ delta: { content: '示例：{"model": "gpt-4"} 结束' } }] };
        const result = await rewrite([dataLine(obj)]);
        const parsed = parseDataLines(result)[0];
        assert.equal(parsed.model, 'requested-model'); // 顶层正常改写
        assert.equal(parsed.choices[0].delta.content, '示例：{"model": "gpt-4"} 结束'); // 正文原样
    });

    it('should not touch nested model keys in objects', async () => {
        const obj = { model: 'glm-4.5', meta: { model: 'inner-model' } };
        const result = await rewrite([dataLine(obj)]);
        const parsed = parseDataLines(result)[0];
        assert.equal(parsed.model, 'requested-model');
        assert.equal(parsed.meta.model, 'inner-model');
    });

    it('should emit byte-identical output for data lines without top-level model', async () => {
        const raw = 'data: {"choices":[],"usage":{"prompt_tokens":10}}\n';
        assert.equal(await rewrite([raw]), raw);
    });

    it('should pass through event/comment/non-data lines untouched', async () => {
        const raw = ': keepalive\n\nevent: message_start\n' + dataLine({ type: 'message_start', model: 'glm-4.5' });
        const result = await rewrite([raw]);
        const lines = result.split('\n');
        assert.equal(lines[0], ': keepalive');
        assert.equal(lines[2], 'event: message_start');
        assert.equal(parseDataLines(result)[0].model, 'requested-model');
    });

    it('should only rewrite top-level model (anthropic nested message untouched)', async () => {
        const raw = [
            dataLine({ type: 'message_start', message: { model: 'glm-4.5', role: 'assistant' } }),
            dataLine({ type: 'content_block_delta', delta: { type: 'text_delta', text: '你好' } }),
            dataLine({ type: 'message_stop' })
        ].join('');
        const result = await rewrite([raw]);
        const objs = parseDataLines(result);
        assert.equal(objs[0].message.model, 'glm-4.5'); // message_start 的 model 在嵌套层，不动
        assert.ok(!('model' in objs[1]));
        assert.ok(!('model' in objs[2]));
    });

    it('should pass through invalid JSON data lines untouched', async () => {
        const raw = 'data: not-a-json\n';
        assert.equal(await rewrite([raw]), raw);
    });

    it('should pass through non-string top-level model values', async () => {
        const raw = 'data: {"model":null,"x":1}\n';
        assert.equal(await rewrite([raw]), raw);
    });

    it('should pass through bare JSON lines without data: prefix', async () => {
        const raw = '{"model":"glm-4.5"}';
        assert.equal(await rewrite([raw]), raw);
    });

    it('should preserve CRLF line endings on rewritten lines', async () => {
        const raw = 'data: {"model":"glm-4.5"}\r\n';
        const result = await rewrite([raw]);
        assert.ok(result.endsWith('\r\n'));
        assert.equal(parseDataLines(result)[0].model, 'requested-model');
    });

    it('should flush trailing line without newline', async () => {
        const result = await rewrite(['data: {"model":"glm-4.5"}']);
        assert.equal(parseDataLines(result)[0].model, 'requested-model');
    });

    it('should keep long CJK payloads intact across tiny chunks', async () => {
        const filler = '这是一段较长的中文内容，用于跨越多个块边界。'.repeat(50);
        const full = Buffer.from(dataLine({ model: 'glm-4.5', content: filler }));
        const chunks = [];
        for (let i = 0; i < full.length; i += 7) chunks.push(full.subarray(i, Math.min(i + 7, full.length)));
        const result = await rewrite(chunks);
        const parsed = parseDataLines(result)[0];
        assert.equal(parsed.model, 'requested-model');
        assert.equal(parsed.content, filler);
    });
});

describe('wsl 真实抓包补齐：请求转换保真', () => {
    const { convertAnthropicMessages, convertAnthropicToOpenaiRequest } = converter;

    it('messages 里的 role=system 消息不得丢弃（按原位置转成 system 消息）', () => {
        const result = convertAnthropicMessages([
            { role: 'system', content: 'SessionStart hook context' },
            { role: 'user', content: 'hi' },
            { role: 'system', content: [{ type: 'text', text: '规则一' }, { type: 'text', text: '规则二' }] },
        ]);
        assert.deepEqual(result, [
            { role: 'system', content: 'SessionStart hook context' },
            { role: 'user', content: 'hi' },
            { role: 'system', content: '规则一\n规则二' },
        ]);
    });

    it('完整请求：顶层 system 与 messages 里的 system 消息都在', () => {
        const out = convertAnthropicToOpenaiRequest({
            model: 'claude-x',
            system: [{ type: 'text', text: '顶层规则' }],
            messages: [
                { role: 'system', content: 'SessionStart 注入' },
                { role: 'user', content: 'hello' },
            ],
        });
        assert.deepEqual(out.messages.map(m => m.role), ['system', 'system', 'user']);
        assert.deepEqual(out.messages.map(m => m.content), ['顶层规则', 'SessionStart 注入', 'hello']);
    });

    it('tool_result.content 里的 tool_reference 块保留工具名（不再变成空串）', () => {
        const result = convertAnthropicMessages([
            {
                role: 'user',
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'call_1',
                    content: [
                        { type: 'tool_reference', tool_name: 'mcp__a__one' },
                        { type: 'tool_reference', tool_name: 'mcp__b__two' },
                    ],
                }],
            },
        ]);
        assert.equal(result[0].role, 'tool');
        assert.equal(result[0].content, '[tool_reference] mcp__a__one\n[tool_reference] mcp__b__two');
    });

    it('tool_result.content 混合 text 与 tool_reference 时保持原顺序', () => {
        const result = convertAnthropicMessages([
            {
                role: 'user',
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'call_2',
                    content: [
                        { type: 'text', text: 'Found tools:' },
                        { type: 'tool_reference', tool_name: 'mcp__a__one' },
                    ],
                }],
            },
        ]);
        assert.equal(result[0].content, 'Found tools:\n[tool_reference] mcp__a__one');
    });

    it('tool_result.is_error=true 在发给上游的内容中保留错误标记', () => {
        const result = convertAnthropicMessages([
            {
                role: 'user',
                content: [
                    { type: 'tool_result', tool_use_id: 'c1', is_error: true, content: 'Exit code 1\nboom' },
                    { type: 'tool_result', tool_use_id: 'c2', is_error: false, content: 'ok' },
                ],
            },
        ]);
        assert.equal(result[0].content, '[tool_error]\nExit code 1\nboom');
        assert.equal(result[1].content, 'ok');
    });
});

describe('createAnthropicStreamTransformer — 并行 tool_calls index 隔离', () => {
    const { Readable } = require('stream');

    async function collectStream(readable) {
        const chunks = [];
        for await (const chunk of readable) chunks.push(chunk.toString());
        return chunks.join('');
    }

    function parseSSEEvents(raw) {
        const events = [];
        for (const block of raw.split('\n\n').filter(b => b.trim())) {
            let eventType = 'message', data = '';
            for (const line of block.split('\n')) {
                if (line.startsWith('event: ')) eventType = line.slice(7);
                if (line.startsWith('data: ')) data = line.slice(6);
            }
            if (data) events.push({ event: eventType, data: JSON.parse(data) });
        }
        return events;
    }

    const makeSSE = d => `data: ${JSON.stringify(d)}\n\n`;

    it('上游按 index 交错发两个 tool_call 的参数时，各自归到对应的 content block', async () => {
        const chunks = [
            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'fa', arguments: '{"x":' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'fb', arguments: '{"y":' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '2}' } }] } }] },
            { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ];
        const input = Readable.from(chunks.map(makeSSE));
        const output = await collectStream(input.pipe(converter.createAnthropicStreamTransformer('gpt-4', 10)));
        const events = parseSSEEvents(output);

        const starts = events.filter(e => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
        assert.equal(starts.length, 2, '两个工具调用应各开一个 content block');
        assert.deepEqual(starts.map(s => s.data.content_block.name), ['fa', 'fb']);

        const argsByIndex = {};
        for (const e of events) {
            if (e.event !== 'content_block_delta') continue;
            if (e.data.delta.type !== 'input_json_delta') continue;
            argsByIndex[e.data.index] = (argsByIndex[e.data.index] || '') + e.data.delta.partial_json;
        }
        const idxA = starts[0].data.index;
        const idxB = starts[1].data.index;
        assert.equal(argsByIndex[idxA], '{"x":1}', 'call_a 的参数不得混入 call_b 的片段');
        assert.equal(argsByIndex[idxB], '{"y":2}', 'call_b 的参数不得混入 call_a 的片段');
    });
});

describe('借鉴 APISIX：thinking/effort、metadata.user_id、output_config.format', () => {
    const { convertAnthropicToOpenaiRequest, buildAnthropicUsage } = converter;

    it('thinking.type=adaptive 时把 output_config.effort 原样映射为 reasoning_effort', () => {
        const out = convertAnthropicToOpenaiRequest({
            model: 'claude-x',
            thinking: { type: 'adaptive', display: 'updates' },
            output_config: { effort: 'max' },
            messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(out.reasoning_effort, 'max');
    });

    it('thinking.type=adaptive 且缺 effort 时默认 reasoning_effort=medium', () => {
        const out = convertAnthropicToOpenaiRequest({
            model: 'claude-x',
            thinking: { type: 'adaptive' },
            messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(out.reasoning_effort, 'medium');
    });

    it('thinking.type=enabled 按 budget_tokens 分档（与 APISIX 一致）', () => {
        const cases = [[5000, 'high'], [2048, 'medium'], [1024, 'low'], [500, 'minimal']];
        for (const [budget, expected] of cases) {
            const out = convertAnthropicToOpenaiRequest({
                model: 'claude-x',
                thinking: { type: 'enabled', budget_tokens: budget },
                messages: [{ role: 'user', content: 'hi' }],
            });
            assert.equal(out.reasoning_effort, expected, `budget ${budget}`);
        }
        const disabled = convertAnthropicToOpenaiRequest({
            model: 'claude-x',
            thinking: { type: 'disabled' },
            output_config: { effort: 'max' },
            messages: [{ role: 'user', content: 'hi' }],
        });
        assert.ok(!('reasoning_effort' in disabled), 'disabled 不输出 reasoning_effort');
    });

    it('metadata.user_id 映射为 OpenAI 顶层 user', () => {
        const out = convertAnthropicToOpenaiRequest({
            model: 'claude-x',
            metadata: { user_id: 'user-abc-123', other: 'ignored' },
            messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(out.user, 'user-abc-123');
        assert.ok(!('metadata' in out));
    });

    it('output_config.format(json_schema) 映射为 response_format，并规范化 strict schema', () => {
        const out = convertAnthropicToOpenaiRequest({
            model: 'claude-x',
            output_config: {
                effort: 'high',
                format: {
                    type: 'json_schema',
                    schema: {
                        type: 'object',
                        properties: {
                            zeta: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } } },
                            alpha: { type: 'string' },
                        },
                    },
                },
            },
            messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(out.response_format.type, 'json_schema');
        assert.equal(out.response_format.json_schema.name, 'structured_output');
        assert.equal(out.response_format.json_schema.strict, true);
        const schema = out.response_format.json_schema.schema;
        assert.equal(schema.additionalProperties, false);
        assert.deepEqual(schema.required, ['alpha', 'zeta']);
        assert.equal(schema.properties.zeta.additionalProperties, false);
        assert.deepEqual(schema.properties.zeta.required, ['a', 'b']);
    });

    it('顶层 output_format(beta) 优先于 output_config.format', () => {
        const out = convertAnthropicToOpenaiRequest({
            model: 'claude-x',
            output_format: { type: 'json_schema', schema: { type: 'object', properties: { beta: { type: 'string' } } } },
            output_config: { format: { type: 'json_schema', schema: { type: 'object', properties: { gamma: { type: 'string' } } } } },
            messages: [{ role: 'user', content: 'hi' }],
        });
        assert.deepEqual(out.response_format.json_schema.schema.required, ['beta']);
    });

    it('usage 缓存字段兼容 DeepSeek prompt_cache_hit_tokens 与多种 cache_creation 别名', () => {
        assert.deepEqual(buildAnthropicUsage({
            prompt_tokens: 100, completion_tokens: 7,
            prompt_cache_hit_tokens: 80,
            prompt_tokens_details: { cache_write_tokens: 15 },
        }), {
            input_tokens: 5,
            cache_creation_input_tokens: 15,
            cache_read_input_tokens: 80,
            output_tokens: 7,
        });
    });
});

describe('Chat 请求侧补全', () => {
    const {
        convertAnthropicToOpenaiRequest,
        convertAnthropicTools,
        convertAnthropicToolChoice,
        convertAnthropicMessages,
        convertContentBlock,
    } = converter;

    it('内置/server 工具被过滤，只保留有合法 name 与对象 input_schema 的函数工具', () => {
        const out = convertAnthropicToOpenaiRequest({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
            tools: [
                { type: 'web_search_20250305', name: 'web_search' },
                { name: 'no_schema' },
                { name: 'null_schema', input_schema: null },
                { name: 'array_schema', input_schema: [] },
                { name: 'f', input_schema: { type: 'object' } },
            ],
        });
        assert.deepEqual(out.tools.map(t => t.function.name), ['f']);

        const allBuiltin = convertAnthropicToOpenaiRequest({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
            tools: [{ type: 'web_search_20250305', name: 'web_search' }],
            tool_choice: 'auto',
        });
        assert.ok(!('tools' in allBuiltin));
        assert.ok(!('tool_choice' in allBuiltin));
        assert.ok(!('parallel_tool_calls' in allBuiltin));
    });

    it('convertAnthropicTools 过滤后可能返回空数组，缺输入仍返回 undefined', () => {
        assert.equal(convertAnthropicTools(null), undefined);
        assert.equal(convertAnthropicTools(undefined), undefined);
        assert.deepEqual(convertAnthropicTools([{ name: 'web_search' }]), []);
        const tools = convertAnthropicTools([{ name: 'f', input_schema: { type: 'object' } }]);
        assert.deepEqual(tools.map(t => t.function.name), ['f']);
    });

    it('工具定义名与 tool_choice.name 使用同一清洗名并写入 ctx.toolNameMap', () => {
        const ctx = {};
        const out = convertAnthropicToOpenaiRequest({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
            tools: [{ name: 'get weather!', input_schema: { type: 'object' } }],
            tool_choice: { type: 'tool', name: 'get weather!' },
        }, ctx);
        const clean = out.tools[0].function.name;
        assert.match(clean, /^[a-zA-Z0-9_-]{1,64}$/);
        assert.equal(out.tool_choice.type, 'function');
        assert.equal(out.tool_choice.function.name, clean);
        assert.equal(ctx.toolNameMap.get(clean), 'get weather!');

        // assistant 历史 tool_use 名同样走清洗映射
        const msgCtx = {};
        const msgs = convertAnthropicMessages([{
            role: 'assistant',
            content: [{ type: 'tool_use', id: 't1', name: 'get weather!', input: {} }],
        }], msgCtx);
        assert.equal(msgs[0].tool_calls[0].function.name, clean);
        assert.equal(msgCtx.toolNameMap.get(clean), 'get weather!');
    });

    it('tool_choice 对象式与 disable_parallel_tool_use', () => {
        assert.equal(convertAnthropicToolChoice({ type: 'auto' }), 'auto');
        assert.equal(convertAnthropicToolChoice({ type: 'any' }), 'required');
        assert.equal(convertAnthropicToolChoice({ type: 'none' }), 'none');
        assert.equal(convertAnthropicToolChoice({ type: 'bogus' }), undefined);

        const base = {
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
            tools: [{ name: 'f', input_schema: { type: 'object' } }],
        };

        const auto = convertAnthropicToOpenaiRequest({
            ...base,
            tool_choice: { type: 'auto', disable_parallel_tool_use: true },
        });
        assert.equal(auto.tool_choice, 'auto');
        assert.equal(auto.parallel_tool_calls, false);

        const anyDisable = convertAnthropicToOpenaiRequest({
            ...base,
            tool_choice: { type: 'any', disable_parallel_tool_use: true },
        });
        assert.equal(anyDisable.tool_choice, 'required');
        assert.equal(anyDisable.parallel_tool_calls, false);

        const toolDisable = convertAnthropicToOpenaiRequest({
            ...base,
            tool_choice: { type: 'tool', name: 'f', disable_parallel_tool_use: true },
        });
        assert.deepEqual(toolDisable.tool_choice, { type: 'function', function: { name: 'f' } });
        assert.equal(toolDisable.parallel_tool_calls, false);

        const none = convertAnthropicToOpenaiRequest({
            ...base,
            tool_choice: { type: 'none', disable_parallel_tool_use: true },
        });
        assert.equal(none.tool_choice, 'none');
        assert.ok(!('parallel_tool_calls' in none));

        const undeclared = convertAnthropicToOpenaiRequest({
            ...base,
            tool_choice: { type: 'tool', name: 'not_declared' },
        });
        assert.ok(!('tool_choice' in undeclared));
    });

    it('tool_result 内图片外提到紧随其后的 user 消息', () => {
        const result = convertAnthropicMessages([{
            role: 'user',
            content: [{
                type: 'tool_result',
                tool_use_id: 'call_1',
                content: [
                    { type: 'text', text: '见截图' },
                    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'img' } },
                ],
            }],
        }]);
        assert.equal(result.length, 2);
        assert.equal(result[0].role, 'tool');
        assert.equal(result[0].tool_call_id, 'call_1');
        assert.equal(result[0].content, '见截图');
        assert.deepEqual(result[1], {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,img', detail: 'auto' } }],
        });
    });

    it('tool_result 纯图片时 tool 消息用 [image] 占位，并外提图片', () => {
        const result = convertAnthropicMessages([{
            role: 'user',
            content: [{
                type: 'tool_result',
                tool_use_id: 'call_2',
                content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'img' } }],
            }],
        }]);
        assert.equal(result[0].role, 'tool');
        assert.equal(result[0].content, '[image]');
        assert.equal(result[1].role, 'user');
        assert.deepEqual(result[1].content, [
            { type: 'image_url', image_url: { url: 'data:image/png;base64,img', detail: 'auto' } },
        ]);
    });

    it('tool_result is_error 文本保留 [tool_error] 前缀', () => {
        const result = convertAnthropicMessages([{
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'call_3', is_error: true, content: 'x' }],
        }]);
        assert.equal(result[0].content, '[tool_error]\nx');
    });

    it('同一消息内多个 tool_result 的媒体按序合并进后续 user 消息，剩余文本在前', () => {
        const result = convertAnthropicMessages([{
            role: 'user',
            content: [
                {
                    type: 'tool_result',
                    tool_use_id: 'c1',
                    content: [{ type: 'image', source: { type: 'url', url: 'https://x/1.png' } }],
                },
                { type: 'text', text: '继续' },
                {
                    type: 'tool_result',
                    tool_use_id: 'c2',
                    content: [{ type: 'image', source: { type: 'url', url: 'https://x/2.png' } }],
                },
            ],
        }]);
        assert.equal(result.length, 3);
        assert.equal(result[0].role, 'tool');
        assert.equal(result[1].role, 'tool');
        assert.equal(result[2].role, 'user');
        assert.deepEqual(result[2].content, [
            { type: 'text', text: '继续' },
            { type: 'image_url', image_url: { url: 'https://x/1.png', detail: 'auto' } },
            { type: 'image_url', image_url: { url: 'https://x/2.png', detail: 'auto' } },
        ]);
    });

    it('document 块：text 源转文本、base64 PDF 转 file part、title 优先', () => {
        assert.deepEqual(
            convertContentBlock({ type: 'document', source: { type: 'text', data: 'doc text' } }),
            { type: 'text', text: 'doc text' }
        );
        const textDoc = convertAnthropicMessages([{
            role: 'user',
            content: [{ type: 'document', source: { type: 'text', data: 'doc text' } }],
        }]);
        assert.equal(textDoc[0].content, 'doc text');

        const pdf = convertAnthropicMessages([{
            role: 'user',
            content: [{
                type: 'document',
                source: { type: 'base64', media_type: 'application/pdf', data: 'pdf' },
            }],
        }]);
        assert.deepEqual(pdf[0].content, [{
            type: 'file',
            file: { filename: 'document.pdf', file_data: 'data:application/pdf;base64,pdf' },
        }]);

        const titled = convertContentBlock({
            type: 'document',
            title: 'report.pdf',
            source: { type: 'base64', media_type: 'application/pdf', data: 'pdf' },
        });
        assert.equal(titled.file.filename, 'report.pdf');
    });

    it('url document 降级为 [document] 占位文本；file 源 image 仍跳过', () => {
        assert.deepEqual(
            convertContentBlock({ type: 'document', source: { type: 'url', url: 'https://example.com/d.pdf' } }),
            { type: 'text', text: '[document] https://example.com/d.pdf' }
        );
        assert.deepEqual(
            convertContentBlock({
                type: 'document',
                title: 'report.pdf',
                source: { type: 'url', url: 'https://example.com/d.pdf' },
            }),
            { type: 'text', text: '[document] report.pdf' }
        );
        assert.equal(
            convertContentBlock({ type: 'document', source: { type: 'url' } }),
            null
        );
        assert.equal(
            convertContentBlock({ type: 'image', source: { type: 'file', file_id: 'f1' } }),
            null
        );
        const result = convertAnthropicMessages([{
            role: 'user',
            content: [
                { type: 'text', text: 'see' },
                { type: 'document', source: { type: 'url', url: 'https://example.com/d.pdf' } },
                { type: 'image', source: { type: 'file', file_id: 'f1' } },
            ],
        }]);
        assert.deepEqual(result, [{
            role: 'user',
            content: [
                { type: 'text', text: 'see' },
                { type: 'text', text: '[document] https://example.com/d.pdf' },
            ],
        }]);
    });

    it('tool_result 内 document 按 C8 规则进入后续 user 消息', () => {
        const result = convertAnthropicMessages([{
            role: 'user',
            content: [{
                type: 'tool_result',
                tool_use_id: 'c_doc',
                content: [{
                    type: 'document',
                    source: { type: 'base64', media_type: 'application/pdf', data: 'pdf' },
                }],
            }],
        }]);
        assert.equal(result[0].role, 'tool');
        assert.equal(result[0].content, '[image]');
        assert.equal(result[1].role, 'user');
        assert.deepEqual(result[1].content, [{
            type: 'file',
            file: { filename: 'document.pdf', file_data: 'data:application/pdf;base64,pdf' },
        }]);
    });

    it('tool_result 内 url document 占位归入 tool 消息文本，不产生后续 user 消息', () => {
        const result = convertAnthropicMessages([{
            role: 'user',
            content: [{
                type: 'tool_result',
                tool_use_id: 'c_doc_url',
                content: [{
                    type: 'document',
                    title: 'spec',
                    source: { type: 'url', url: 'https://example.com/s.pdf' },
                }],
            }],
        }]);
        assert.equal(result.length, 1);
        assert.equal(result[0].role, 'tool');
        assert.equal(result[0].content, '[document] spec');
    });

    it('tool_result 内纯文本 document 归入 tool 消息文本，不产生后续 user 消息', () => {
        const result = convertAnthropicMessages([{
            role: 'user',
            content: [{
                type: 'tool_result',
                tool_use_id: 'c_doc_text',
                content: [{ type: 'document', source: { type: 'text', data: 'doc text' } }],
            }],
        }]);
        assert.equal(result.length, 1);
        assert.deepEqual(result[0], {
            role: 'tool',
            tool_call_id: 'c_doc_text',
            content: 'doc text',
        });
    });

    it('只有 thinking 的 assistant 消息输出 content 空串且无 tool_calls', () => {
        const result = convertAnthropicMessages([{
            role: 'assistant',
            content: [{ type: 'thinking', thinking: '想' }],
        }]);
        assert.deepEqual(result, [{ role: 'assistant', content: '' }]);
        assert.ok(!('tool_calls' in result[0]));
    });

    it('service_tier 按映射表转发，flex 等未知值不输出字段', () => {
        const base = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
        assert.equal(convertAnthropicToOpenaiRequest({ ...base, service_tier: 'auto' }).service_tier, 'auto');
        assert.equal(
            convertAnthropicToOpenaiRequest({ ...base, service_tier: 'standard_only' }).service_tier,
            'default'
        );
        const flex = convertAnthropicToOpenaiRequest({ ...base, service_tier: 'flex' });
        assert.ok(!('service_tier' in flex));
    });
});

describe('Chat 非流式响应补全', () => {
    const { convertOpenaiToAnthropicResponse } = converter;

    it('choices 为空数组时不抛错，返回空 text 块、end_turn 与全 0 usage', () => {
        const result = convertOpenaiToAnthropicResponse({
            id: 'chatcmpl-empty',
            model: 'gpt-4',
            choices: [],
            usage: {},
        });
        assert.deepEqual(result.content, [{ type: 'text', text: '' }]);
        assert.equal(result.stop_reason, 'end_turn');
        assert.deepEqual(result.usage, {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
        });
    });

    it('content 为数组 part 时拼接各 part 的 text', () => {
        const result = convertOpenaiToAnthropicResponse({
            id: 'chatcmpl-parts',
            model: 'gpt-4',
            choices: [{
                message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }],
                },
                finish_reason: 'stop',
            }],
            usage: {},
        });
        assert.deepEqual(result.content, [{ type: 'text', text: 'ab' }]);
    });

    it('reasoning_content 为空串时回退到 reasoning 别名', () => {
        const result = convertOpenaiToAnthropicResponse({
            id: 'chatcmpl-reasoning-empty',
            model: 'gpt-4',
            choices: [{
                message: {
                    role: 'assistant',
                    reasoning_content: '',
                    reasoning: 'R',
                    content: 'ans',
                },
                finish_reason: 'stop',
            }],
            usage: {},
        });
        assert.deepEqual(result.content[0], { type: 'thinking', thinking: 'R', signature: '' });
    });

    it('message.reasoning 作为 thinking 别名且 signature 为空串，reasoning_content 优先', () => {
        const alias = convertOpenaiToAnthropicResponse({
            id: 'chatcmpl-reasoning',
            model: 'gpt-4',
            choices: [{
                message: { role: 'assistant', reasoning: 'R', content: 'ans' },
                finish_reason: 'stop',
            }],
            usage: {},
        });
        assert.deepEqual(alias.content[0], { type: 'thinking', thinking: 'R', signature: '' });

        const preferred = convertOpenaiToAnthropicResponse({
            id: 'chatcmpl-reasoning-content',
            model: 'gpt-4',
            choices: [{
                message: {
                    role: 'assistant',
                    reasoning_content: 'C',
                    reasoning: 'R',
                    content: 'ans',
                },
                finish_reason: 'stop',
            }],
            usage: {},
        });
        assert.equal(preferred.content.filter(b => b.type === 'thinking').length, 1);
        assert.deepEqual(preferred.content[0], { type: 'thinking', thinking: 'C', signature: '' });
    });

    it('finish_reason: stop 但产出过 tool_use 时 stop_reason 为 tool_use', () => {
        const toolCall = {
            id: 'call_1',
            type: 'function',
            function: { name: 'f', arguments: '{}' },
        };
        for (const finish_reason of ['stop', undefined]) {
            const result = convertOpenaiToAnthropicResponse({
                id: 'chatcmpl-stop-tool',
                model: 'gpt-4',
                choices: [{
                    message: { role: 'assistant', tool_calls: [toolCall] },
                    finish_reason,
                }],
                usage: {},
            });
            assert.equal(result.stop_reason, 'tool_use', `finish_reason=${finish_reason}`);
        }
    });

    it('tool_call 缺 id 生成 toolu_ 前缀；参数非 JSON 补 {}；toolNameMap 还原工具名', () => {
        const ctx = { toolNameMap: new Map([['get_weather_abc', 'get weather!']]) };
        const result = convertOpenaiToAnthropicResponse({
            id: 'chatcmpl-tool-fallback',
            model: 'gpt-4',
            choices: [{
                message: {
                    role: 'assistant',
                    tool_calls: [{
                        type: 'function',
                        function: { name: 'get_weather_abc', arguments: 'not json' },
                    }],
                },
                finish_reason: 'tool_calls',
            }],
            usage: {},
        }, undefined, ctx);
        assert.equal(result.content.length, 1);
        assert.equal(result.content[0].type, 'tool_use');
        assert.match(result.content[0].id, /^toolu_/);
        assert.equal(result.content[0].name, 'get weather!');
        assert.deepEqual(result.content[0].input, {});
    });

    it('空响应（无 content 无 tool_calls）补空 text 块', () => {
        const result = convertOpenaiToAnthropicResponse({
            id: 'chatcmpl-blank',
            model: 'gpt-4',
            choices: [{ message: { role: 'assistant' }, finish_reason: 'stop' }],
            usage: {},
        });
        assert.deepEqual(result.content, [{ type: 'text', text: '' }]);
        assert.equal(result.stop_reason, 'end_turn');
    });
});

describe('Chat 流式 transformer 补全', () => {
    const { createAnthropicStreamTransformer } = converter;
    const { Readable } = require('stream');

    async function collectStream(readable) {
        const chunks = [];
        for await (const chunk of readable) { chunks.push(chunk.toString()); }
        return chunks.join('');
    }

    function parseSSEEvents(raw) {
        const events = [];
        const blocks = raw.split('\n\n').filter(b => b.trim());
        for (const block of blocks) {
            const lines = block.split('\n');
            let eventType = 'message';
            let data = '';
            for (const line of lines) {
                if (line.startsWith('event: ')) eventType = line.slice(7);
                if (line.startsWith('data: ')) data = line.slice(6);
            }
            if (data) events.push({ event: eventType, data: JSON.parse(data) });
        }
        return events;
    }

    function makeSSE(data) {
        return `data: ${JSON.stringify(data)}\n\n`;
    }

    async function transform(chunks, ctx) {
        const input = Readable.from(chunks);
        const output = await collectStream(
            input.pipe(createAnthropicStreamTransformer('gpt-4', 10, ctx))
        );
        return parseSSEEvents(output);
    }

    it('空输入流也先发 message_start，再以 end_turn 结束', async () => {
        const events = await transform([]);
        const types = events.map(e => e.event);
        assert.deepEqual(types, ['message_start', 'message_delta', 'message_stop']);
        assert.equal(types[types.length - 1], 'message_stop');
        const msgDelta = events.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'end_turn');
    });

    it('只有 choices:[] + usage chunk 时也发 message_start 并用 usage 回补 message_delta', async () => {
        const events = await transform([
            makeSSE({
                choices: [],
                usage: {
                    prompt_tokens: 100,
                    completion_tokens: 20,
                    prompt_tokens_details: { cached_tokens: 30 },
                },
            }),
            'data: [DONE]\n\n',
        ]);
        const types = events.map(e => e.event);
        assert.equal(types[0], 'message_start');
        const msgDelta = events.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.usage.input_tokens, 70);
        assert.equal(msgDelta.data.usage.cache_read_input_tokens, 30);
        assert.equal(msgDelta.data.usage.output_tokens, 20);
    });

    it('流内 data: {"error":...} 输出 event: error 且不发 message_delta/message_stop', async () => {
        const events = await transform([
            'data: {"error":{"message":"boom","type":"server_error"}}\n\n',
        ]);
        const errEvent = events.find(e => e.event === 'error');
        assert.ok(errEvent, 'should have event: error');
        assert.equal(errEvent.data.error.message, 'boom');
        assert.equal(errEvent.data.error.type, 'api_error');
        const types = events.map(e => e.event);
        assert.ok(!types.includes('message_delta'));
        assert.ok(!types.includes('message_stop'));
    });

    it('流内 data 的 parsed.type === "error"（无 error 字段）也输出 event: error 且不发 message_delta/message_stop', async () => {
        const events = await transform([
            'data: {"type":"error","message":"oops"}\n\n',
        ]);
        const errEvent = events.find(e => e.event === 'error');
        assert.ok(errEvent, 'should have event: error');
        assert.equal(errEvent.data.error.message, 'oops');
        assert.equal(errEvent.data.error.type, 'api_error');
        const types = events.map(e => e.event);
        assert.ok(!types.includes('message_delta'));
        assert.ok(!types.includes('message_stop'));
    });

    it('event: error 行同样输出 event: error 且无 message_delta/message_stop', async () => {
        const events = await transform([
            'event: error\ndata: {"error":{"message":"e2e"}}\n\n',
        ]);
        const errEvent = events.find(e => e.event === 'error');
        assert.ok(errEvent, 'should have event: error');
        assert.equal(errEvent.data.error.message, 'e2e');
        assert.equal(errEvent.data.error.type, 'api_error');
        const types = events.map(e => e.event);
        assert.ok(!types.includes('message_delta'));
        assert.ok(!types.includes('message_stop'));
    });

    it('event: error 行 data 非 JSON 时输出 event: error 并终止', async () => {
        const events = await transform([
            'event: error\ndata: upstream exploded\n\n',
            makeSSE({ choices: [{ delta: { content: 'ignored' } }] }),
        ]);
        assert.equal(events.length, 1, 'only the error event should be emitted');
        assert.equal(events[0].event, 'error');
        assert.deepEqual(events[0].data, {
            type: 'error',
            error: { type: 'api_error', message: 'upstream exploded' },
        });
    });

    it('event: error 帧没有 data 行时输出 event: error（upstream error）', async () => {
        const events = await transform(['event: error\n\n']);
        assert.equal(events.length, 1);
        assert.equal(events[0].event, 'error');
        assert.deepEqual(events[0].data, {
            type: 'error',
            error: { type: 'api_error', message: 'upstream error' },
        });
    });

    it('finish_reason: stop 且此前有 tool_calls delta → stop_reason 为 tool_use', async () => {
        const events = await transform([
            makeSSE({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '{}' } }] } }] }),
            makeSSE({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        ]);
        const msgDelta = events.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
    });

    it('finish_reason: function_call → stop_reason 为 tool_use', async () => {
        const events = await transform([
            makeSSE({ choices: [{ delta: {}, finish_reason: 'function_call' }] }),
        ]);
        const msgDelta = events.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
    });

    it('无 finish_reason、有 tool_calls、EOF → stop_reason 为 tool_use', async () => {
        const events = await transform([
            makeSSE({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '{}' } }] } }] }),
        ]);
        const msgDelta = events.find(e => e.event === 'message_delta');
        assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
    });

    it('tool_calls delta 无 id 时生成 toolu_ 前缀 id', async () => {
        const events = await transform([
            makeSSE({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'get_weather', arguments: '{}' } }] } }] }),
            makeSSE({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        ]);
        const blockStart = events.find(e => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
        assert.match(blockStart.data.content_block.id, /^toolu_/);
    });

    it('thinking content_block_start 带空 signature', async () => {
        const events = await transform([
            makeSSE({ choices: [{ delta: { reasoning_content: 'Think' } }] }),
            makeSSE({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        ]);
        const blockStart = events.find(e => e.event === 'content_block_start' && e.data.content_block.type === 'thinking');
        assert.deepEqual(blockStart.data.content_block, { type: 'thinking', thinking: '', signature: '' });
    });

    it('ctx.toolNameMap 还原流式 tool_use 名称', async () => {
        const ctx = { toolNameMap: new Map([['get_weather_abc', 'get weather!']]) };
        const events = await transform([
            makeSSE({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_weather_abc', arguments: '{}' } }] } }] }),
            makeSSE({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        ], ctx);
        const blockStart = events.find(e => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
        assert.equal(blockStart.data.content_block.name, 'get weather!');
    });
});
