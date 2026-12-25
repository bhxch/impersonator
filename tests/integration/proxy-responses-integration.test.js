// proxy-responses-integration.test.js
// openai-responses 后端协议转换端到端集成测试
//
// 覆盖:
//   A(成功链路 + 周边): Anthropic 请求 → 上游 Responses(/v1/responses)→ 客户端 Anthropic 响应;
//     非流式/流式、responseModel=requested、mapping target_model、mapping 切到 responses 后端、count_tokens、
//     抓包(protocolConverted/upstreamRequestBody/clientResponseBody/协议信号头)、Playground resolve API。
//   B(出口形态与错误): 上游 400 JSON、stream=true + 200 错误 JSON、stream=true + 200 非 SSE 成功 JSON、
//     仅 response.failed 的 Responses SSE;以及 Chat 转换回归(C13 头清理、C1 流式上游 4xx 回 JSON 错误体)。
//
// 怎么跑(确切命令):
//   TZ=Asia/Shanghai bun test tests/integration/proxy-responses-integration.test.js
//
// 端口隔离:本文件独占 29799(A)与 29899(B)(bun test 逐文件串行跑,各文件独占一段,端口互不踩)。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('../helpers/mock-harness');
const { assembleSse } = require('../../src/viewer/sse-assemble');
const { estimateInputTokens } = require('../../src/converter');

const PASSWORD = 'proxy-resp-pass-123';
const SUDO_PASS = 'proxy-resp-sudo-pass-456';

const PORT_A = 29799; // 成功链路 + 周边
const PORT_B = 29899; // 出口形态与错误

// 上游收到的最后一次请求(mock 记录数组按到达顺序追加)
function lastRequest(mock) {
    const rs = mock.requests();
    return rs[rs.length - 1];
}

// 发 JSON POST(传完整 URL),返回响应对象与正文文本
async function postJson(url, body, headers = {}) {
    const res = await fetch(url, {
        method: 'POST',
        headers: Object.assign({ 'content-type': 'application/json' }, headers),
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    return { res, text };
}

// 调管理接口(可选 cookie / JSON body),返回原生 Response
function adminFetch(baseUrl, pathname, { method = 'GET', body, cookie } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(`${baseUrl}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    });
}

// SSE 文本 → 事件块列表(供严格断言事件序列/帧数)
function parseSSEEvents(raw) {
    return raw.split('\n\n').filter(b => b.trim()).map(block => {
        let event = null;
        let data = null;
        for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7).trim();
            else if (line.startsWith('data: ')) {
                const payload = line.slice(6).trim();
                data = payload === '[DONE]' ? '[DONE]' : JSON.parse(payload);
            }
        }
        return { event, data };
    });
}

// ===========================================================================
// A. 成功链路 + 周边
// ===========================================================================
describe('Responses 出口 · 成功链路与周边', () => {
    // 上游 Responses 非流式响应:reasoning summary + output_text + function_call,usage 带 cached_tokens
    const RESPONSE_JSON = {
        id: 'resp_mock_1', object: 'response', model: 'up-res-model', status: 'completed',
        output: [
            { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: '先想想' }] },
            { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '你好', annotations: [] }] },
            { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"北京"}' },
        ],
        usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 40 },
            output_tokens: 20,
            output_tokens_details: { reasoning_tokens: 5 },
            total_tokens: 120,
        },
    };

    const SSE_SPEC = {
        family: 'openai-responses',
        reasoning: '想',
        text: 'hello world',
        count: 2,
        toolCalls: [{ name: 'f', arguments: '{"a":1}' }],
        model: 'up-model',
        usage: { inputTokens: 11, outputTokens: 5, cachedTokens: 3 },
    };

    let mock, svc, adminCookie, sudoCookie, captureTmp;

    before(async () => {
        captureTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-resp-'));
        const captureDir = path.join(captureTmp, 'impersonator');
        mock = await h.startMockUpstream([
            { method: 'POST', path: '/v1/responses', status: 200, body: RESPONSE_JSON },
            { method: 'POST', path: '/stream/v1/responses', status: 200, sse: SSE_SPEC },
        ]);
        svc = await h.startService({
            portBase: PORT_A,
            backends: {
                // target 带 /stream 形成独立路径,让同一 mock 区分流式/非流式响应
                gw: { target: mock.baseUrl, protocol: 'openai-responses', apiKey: 'sk-gw' },
                gwStream: { target: mock.baseUrl + '/stream', protocol: 'openai-responses' },
                chatGw: { target: mock.baseUrl, protocol: 'openai' },
            },
            endpoints: [
                // 各端点路径互不为前缀,避免「首个命中」互相遮蔽
                { path: '/resp', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'gw' },
                { path: '/sse', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'gwStream' },
                { path: '/reqmodel', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'gw', responseModel: 'requested' },
                { path: '/reqstream', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'gwStream', responseModel: 'requested' },
                {
                    path: '/mapm', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'gw',
                    mappings: [{ pattern: '^claude-map$', target_backend: 'gw', target_model: 'mapped-model' }],
                },
                {
                    path: '/mapsw', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'chatGw',
                    mappings: [{ pattern: '^claude-sw$', target_backend: 'gw', target_model: 'mapped-sw' }],
                },
            ],
            env: {
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
                CAPTURE_DIR: captureDir,
                ENV_FILE: '',
                ENDPOINTS_FILE: '',
            },
        });
        adminCookie = await h.login(svc.baseUrl, PASSWORD);
        sudoCookie = await h.sudo(svc.baseUrl, SUDO_PASS);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        if (captureTmp) fs.rmSync(captureTmp, { recursive: true, force: true });
    });

    it('非流式全链:Anthropic 请求 → 上游 /v1/responses(Responses 形态)→ 客户端 Anthropic message', async () => {
        const before = mock.requests().length;
        const requestBody = {
            model: 'claude-x',
            max_tokens: 1024,
            system: '你是助手',
            tools: [{
                name: 'get_weather',
                description: '查天气',
                input_schema: {
                    type: 'object',
                    properties: { city: { type: 'string' } },
                    required: ['city'],
                },
            }],
            tool_choice: { type: 'tool', name: 'get_weather' },
            thinking: { type: 'adaptive' },
            output_config: { effort: 'high' },
            output_format: { type: 'json_schema', schema: { type: 'object', properties: { a: { type: 'string' } } } },
            metadata: { user_id: 'user-1' },
            service_tier: 'standard_only',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        };

        const { res, text } = await postJson(`${svc.baseUrl}/resp/v1/messages`, requestBody, {
            authorization: 'Bearer client-tok',
            'x-api-key': 'client-key',
            'anthropic-version': '2023-06-01',
            'anthropic-beta': 'prompt-caching-2024-07-31',
            'x-stainless-lang': 'js',
            'x-stainless-package-version': '0.1.0',
        });

        // —— 客户端视角:Anthropic message ——
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'application/json');
        const client = JSON.parse(text);
        assert.equal(client.type, 'message');
        assert.equal(client.role, 'assistant');
        assert.equal(client.model, 'up-res-model', '未配 responseModel=requested 时透传上游模型名');
        assert.deepEqual(client.content, [
            { type: 'thinking', thinking: '先想想', signature: '' },
            { type: 'text', text: '你好' },
            { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: '北京' } },
        ], 'reasoning summary + output_text + function_call → thinking/text/tool_use(thinking 补空 signature)');
        assert.equal(client.stop_reason, 'tool_use', 'output 含 function_call → stop_reason=tool_use');
        assert.deepEqual(client.usage, {
            input_tokens: 60,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 40,
            output_tokens: 20,
        }, 'input_tokens 扣除 cached_tokens 后为 60,cache_read=40,cache_creation=0,output=20');

        // —— 上游视角:Responses 形态 + 路径/头/正文 ——
        const reqs = mock.requests();
        assert.equal(reqs.length, before + 1, '上游应恰好收到一次请求');
        const up = reqs[reqs.length - 1];
        assert.equal(up.path, '/v1/responses', '/messages 结尾应改写为 /responses');
        const upHeaders = h.headersToObject(up.headers);
        assert.equal(upHeaders['authorization'], 'Bearer sk-gw', '后端 apiKey 注入为 Bearer');
        assert.equal(upHeaders['x-api-key'], undefined, '出站已有 authorization 应删除 x-api-key');
        assert.equal(upHeaders['anthropic-version'], undefined, '转换时删除 anthropic-version');
        assert.equal(upHeaders['anthropic-beta'], undefined, '转换时删除 anthropic-beta');
        assert.deepEqual(Object.keys(upHeaders).filter(k => k.startsWith('x-stainless-')), [], '转换时删除所有 x-stainless-*');

        const sent = JSON.parse(up.body);
        assert.equal(sent.model, 'claude-x');
        assert.equal(sent.instructions, '你是助手', 'system → instructions');
        assert.deepEqual(sent.input, [
            { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        ], 'messages → input(Responses content part)');
        assert.deepEqual(sent.tools, [{
            type: 'function',
            name: 'get_weather',
            description: '查天气',
            parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
        }], 'tools 应为扁平 Responses 函数工具(不再嵌套 function 对象)');
        assert.deepEqual(sent.tool_choice, { type: 'function', name: 'get_weather' });
        assert.equal(sent.max_output_tokens, 1024, 'max_tokens → max_output_tokens');
        assert.deepEqual(sent.reasoning, { effort: 'high', summary: 'detailed' }, 'adaptive + output_config.effort → reasoning');
        assert.equal(sent.text.format.type, 'json_schema', 'output_format → text.format');
        assert.equal(sent.text.format.strict, true);
        assert.deepEqual(sent.text.format.schema, {
            type: 'object',
            properties: { a: { type: 'string' } },
            additionalProperties: false,
            required: ['a'],
        }, 'strict schema 递归规范化(additionalProperties=false / required 列全)');
        assert.equal(sent.store, false, '请求固定 store:false');
        assert.equal(sent.user, 'user-1', 'metadata.user_id → user');
        assert.equal(sent.service_tier, 'default', 'standard_only → default');
        assert.ok(!('stream_options' in sent), 'Responses 请求不应带 stream_options');
    });

    it('流式全链:Responses SSE → 客户端 Anthropic SSE,assembleSse 组装出 thinking/text/tool_use', async () => {
        const before = mock.requests().length;
        const { res, text } = await postJson(`${svc.baseUrl}/sse/v1/messages`, {
            model: 'claude-x',
            max_tokens: 100,
            stream: true,
            messages: [{ role: 'user', content: 'hi' }],
        });

        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'text/event-stream');
        const assembled = assembleSse(text, {});
        assert.equal(assembled.ok, true, `SSE 应可组装:${JSON.stringify(assembled)}`);
        assert.equal(assembled.family, 'anthropic');
        const msg = assembled.result;
        assert.equal(msg.model, 'up-model', '未配 requested 时跟随上游响应模型名');
        const thinking = msg.content.find(b => b.type === 'thinking');
        assert.ok(thinking, 'content 应含 thinking 块');
        assert.equal(thinking.thinking, '想');
        assert.equal(thinking.signature, '', 'thinking 起始块补空 signature');
        const textBlock = msg.content.find(b => b.type === 'text');
        assert.ok(textBlock, 'content 应含 text 块');
        assert.equal(textBlock.text, 'hello world', '两个文本分片拼回原文');
        const tool = msg.content.find(b => b.type === 'tool_use');
        assert.ok(tool, 'content 应含 tool_use 块');
        assert.equal(tool.name, 'f');
        assert.deepEqual(tool.input, { a: 1 });
        assert.equal(msg.stop_reason, 'tool_use', '产出 tool_use → stop_reason=tool_use');
        assert.equal(msg.usage.input_tokens, 8, 'Responses input_tokens 11 扣除 cached 3 → 8');
        assert.equal(msg.usage.cache_read_input_tokens, 3);
        assert.equal(msg.usage.output_tokens, 5);

        // —— 上游视角:Responses 请求含 stream:true,无 stream_options ——
        const reqs = mock.requests();
        assert.equal(reqs.length, before + 1);
        const up = reqs[reqs.length - 1];
        assert.equal(up.path, '/stream/v1/responses');
        const sent = JSON.parse(up.body);
        assert.equal(sent.stream, true);
        assert.ok(!('stream_options' in sent), 'Responses 流式请求不应带 stream_options');
    });

    it('responseModel=requested:非流式响应 model 为客户端请求名', async () => {
        const { res, text } = await postJson(`${svc.baseUrl}/reqmodel/v1/messages`, {
            model: 'client-requested',
            max_tokens: 16,
            messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(res.status, 200);
        const client = JSON.parse(text);
        assert.equal(client.model, 'client-requested', '非流式 model 改写回客户端请求名');
        assert.equal(client.type, 'message');
    });

    it('responseModel=requested:流式 message_start.message.model 为客户端请求名', async () => {
        const { res, text } = await postJson(`${svc.baseUrl}/reqstream/v1/messages`, {
            model: 'client-requested-stream',
            max_tokens: 16,
            stream: true,
            messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(res.status, 200);
        const events = parseSSEEvents(text);
        const start = events.find(e => e.event === 'message_start');
        assert.ok(start, '应收到 message_start');
        assert.equal(start.data.message.model, 'client-requested-stream', 'message_start 模型名固定为请求名');
    });

    it('mapping target_model 先生效:上游收到 mapped model', async () => {
        const before = mock.requests().length;
        const { res } = await postJson(`${svc.baseUrl}/mapm/v1/messages`, {
            model: 'claude-map',
            max_tokens: 16,
            messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(res.status, 200);
        const reqs = mock.requests();
        assert.equal(reqs.length, before + 1);
        const up = reqs[reqs.length - 1];
        assert.equal(up.path, '/v1/responses');
        assert.equal(JSON.parse(up.body).model, 'mapped-model', '转换前先应用 mapping.target_model');
    });

    it('mapping 切到 openai-responses 后端:默认 chat 端点命中映射后走 /responses', async () => {
        const before = mock.requests().length;
        const { res, text } = await postJson(`${svc.baseUrl}/mapsw/v1/messages`, {
            model: 'claude-sw',
            max_tokens: 16,
            messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(res.status, 200);
        const client = JSON.parse(text);
        assert.equal(client.type, 'message', '响应应由 Responses 转换器产出为 Anthropic message');
        assert.deepEqual(client.content, [
            { type: 'thinking', thinking: '先想想', signature: '' },
            { type: 'text', text: '你好' },
            { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: '北京' } },
        ], 'Responses 转换器保留 reasoning summary + output_text + function_call（Chat 转换器不会产出此结构）');
        const reqs = mock.requests();
        assert.equal(reqs.length, before + 1);
        const up = reqs[reqs.length - 1];
        assert.equal(up.path, '/v1/responses', '映射后的后端协议为 openai-responses → 路径改写为 /responses');
        assert.equal(JSON.parse(up.body).model, 'mapped-sw');
    });

    it('count_tokens:本地估算响应,不转发上游', async () => {
        const before = mock.requests().length;
        const body = {
            model: 'claude-x',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hello responses count_tokens' }] }],
            tools: [{ name: 't', description: 'd', input_schema: { type: 'object' } }],
        };
        const { res, text } = await postJson(`${svc.baseUrl}/resp/v1/messages/count_tokens`, body);
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type') || '', /^application\/json/);
        assert.deepEqual(JSON.parse(text), { input_tokens: estimateInputTokens(body) });
        assert.equal(mock.requests().length, before, 'count_tokens 不应转发上游');
    });

    it('Playground API:openai-responses 端点返回 protocolConversion=true 且 conversionTarget=responses', async () => {
        const res = await adminFetch(svc.baseUrl, '/_admin/api/resolve', {
            method: 'POST',
            cookie: adminCookie,
            body: { endpointPath: '/resp', model: 'claude-x' },
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.endpoint.path, '/resp');
        assert.equal(body.targetBackendId, 'gw');
        assert.equal(body.protocolConversion, true, 'openai-responses 后端应标 protocolConversion=true');
        assert.equal(body.conversionTarget, 'responses', 'conversionTarget 应为 responses');
    });

    it('抓包：Responses 转换记录 protocolConverted/upstreamRequestBody/clientResponseBody 与协议信号头', async () => {
        const both = `${adminCookie}; ${sudoCookie}`;
        // 先轮询一次 stream 打开内存缓冲惰性窗口,抓包记录才会进入内存列表/详情
        const warm = await adminFetch(svc.baseUrl, '/_admin/api/capture/stream?since=0', { cookie: adminCookie });
        assert.equal(warm.status, 200);
        await warm.text();

        const open = await adminFetch(svc.baseUrl, '/_admin/api/capture', {
            method: 'POST', cookie: both, body: { durationMin: 5 },
        });
        assert.equal(open.status, 200, '开启抓包窗口应 200');
        const openBody = await open.json();
        assert.equal(openBody.ok, true);

        let id = null;
        try {
            const { res, text } = await postJson(`${svc.baseUrl}/resp/v1/messages`, {
                model: 'claude-capture',
                max_tokens: 32,
                messages: [{ role: 'user', content: 'capture me' }],
            });
            assert.equal(res.status, 200);
            assert.equal(JSON.parse(text).type, 'message');

            await h.waitFor(async () => {
                const stRes = await adminFetch(svc.baseUrl, '/_admin/api/capture/stream?since=0', { cookie: adminCookie });
                assert.equal(stRes.status, 200);
                const st = await stRes.json();
                const entry = st.entries.find(e => e.path === '/resp/v1/messages' && e.protocolConverted === true);
                if (!entry) throw new Error('Responses 转换抓包记录尚未进入内存列表');
                id = entry.id;
            }, 10000, 'Responses 转换抓包记录入内存');
        } finally {
            const stop = await adminFetch(svc.baseUrl, '/_admin/api/capture', {
                method: 'POST', cookie: both, body: { enabled: false },
            });
            assert.equal(stop.status, 200, '停止抓包窗口应 200');
        }

        assert.ok(Number.isInteger(id), '应拿到抓包记录 id');
        const detailRes = await adminFetch(svc.baseUrl, `/_admin/api/capture/detail?id=${id}`, { cookie: both });
        assert.equal(detailRes.status, 200);
        const rec = await detailRes.json();
        assert.equal(rec.protocolConverted, true, 'protocolConverted 应为 true');
        assert.equal(rec.path, '/resp/v1/messages');

        const upstreamBody = JSON.parse(rec.upstreamRequestBody);
        assert.equal(upstreamBody.model, 'claude-capture');
        assert.deepEqual(upstreamBody.input, [{ role: 'user', content: 'capture me' }],
            'upstreamRequestBody 应为转换后的 Responses 请求体');
        assert.equal(upstreamBody.max_output_tokens, 32);
        assert.equal(upstreamBody.store, false);
        assert.equal('messages' in upstreamBody, false, '上游请求体不应仍是 Anthropic messages 形态');

        const clientBody = JSON.parse(rec.clientResponseBody);
        assert.equal(clientBody.type, 'message');
        assert.equal(clientBody.role, 'assistant');
        assert.deepEqual(clientBody.content, [
            { type: 'thinking', thinking: '先想想', signature: '' },
            { type: 'text', text: '你好' },
            { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: '北京' } },
        ], 'clientResponseBody 应为下发客户端的 Anthropic message');

        // 大 body 旁路响应头：权威后端协议信号透传 openai-responses
        const upRes = await adminFetch(svc.baseUrl, `/_admin/api/capture/body?id=${id}&side=upstreamRequest`, { cookie: both });
        assert.equal(upRes.status, 200);
        assert.equal(upRes.headers.get('x-capture-backend-protocol'), 'openai-responses');
        assert.equal(upRes.headers.get('x-capture-endpoint-protocol'), 'anthropic-compat');
        assert.deepEqual(JSON.parse(await upRes.text()), upstreamBody);

        const clientRes = await adminFetch(svc.baseUrl, `/_admin/api/capture/body?id=${id}&side=clientResponse`, { cookie: both });
        assert.equal(clientRes.status, 200);
        assert.equal(clientRes.headers.get('x-capture-backend-protocol'), 'openai-responses');
        assert.deepEqual(JSON.parse(await clientRes.text()), clientBody);
    });
});

// ===========================================================================
// B. 出口形态与错误
// ===========================================================================
describe('Responses 出口 · 出口形态与错误(Chat 回归)', () => {
    // 流式请求 + 上游 200 非 SSE 成功 JSON(网关忽略 stream):应由非流式转换器展开为 Anthropic SSE
    const FALLBACK_RESPONSE = {
        id: 'resp_fallback', object: 'response', model: 'up-fallback', status: 'completed',
        output: [{ id: 'msg_fb', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fallback text', annotations: [] }] }],
        usage: { input_tokens: 9, input_tokens_details: { cached_tokens: 2 }, output_tokens: 3, total_tokens: 12 },
    };

    // Chat 回归用上游成功响应
    const OPENAI_OK = {
        id: 'chatcmpl-b', object: 'chat.completion', model: 'up-chat', created: 1,
        choices: [{ index: 0, message: { role: 'assistant', content: 'chat hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    };

    // 仅含 response.failed 的 Responses SSE:上游失败信号 → 客户端 event: error、无 message_stop
    const FAILED_SSE = 'event: response.failed\ndata: ' + JSON.stringify({
        type: 'response.failed',
        response: { status: 'failed', error: { code: 'server_error', message: 'upstream failed' } },
    }) + '\n\n';

    let mock, svc;

    before(async () => {
        mock = await h.startMockUpstream([
            { method: 'POST', path: '/err400/v1/responses', status: 400, body: { error: { type: 'invalid_request_error', message: 'bad request' } } },
            { method: 'POST', path: '/err200/v1/responses', status: 200, body: { error: { type: 'server_error', message: 'boom' } } },
            { method: 'POST', path: '/okjson/v1/responses', status: 200, body: FALLBACK_RESPONSE },
            { method: 'POST', path: '/failedsse/v1/responses', status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: FAILED_SSE },
            { method: 'POST', path: '/chaterr/v1/chat/completions', status: 400, body: { error: { type: 'invalid_request_error', message: 'chat bad' } } },
            { method: 'POST', path: '/chatok/v1/chat/completions', status: 200, body: OPENAI_OK },
        ]);
        svc = await h.startService({
            portBase: PORT_B,
            backends: {
                err400: { target: `${mock.baseUrl}/err400`, protocol: 'openai-responses' },
                err200: { target: `${mock.baseUrl}/err200`, protocol: 'openai-responses' },
                okjson: { target: `${mock.baseUrl}/okjson`, protocol: 'openai-responses' },
                failedsse: { target: `${mock.baseUrl}/failedsse`, protocol: 'openai-responses' },
                chatErr: { target: `${mock.baseUrl}/chaterr`, protocol: 'openai' },
                chatOk: { target: `${mock.baseUrl}/chatok`, protocol: 'openai' },
            },
            endpoints: [
                { path: '/e400', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'err400' },
                { path: '/e200', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'err200' },
                { path: '/okjson', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'okjson' },
                { path: '/failedsse', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'failedsse' },
                { path: '/chaterr', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'chatErr' },
                { path: '/chatok', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'chatOk' },
            ],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('stream=false + 上游 400 JSON 错误 → 400 JSON Anthropic 错误体', async () => {
        const { res, text } = await postJson(`${svc.baseUrl}/e400/v1/messages`, {
            model: 'claude-b', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(res.status, 400, '状态码保持上游值');
        assert.match(res.headers.get('content-type') || '', /application\/json/);
        assert.deepEqual(JSON.parse(text), { type: 'error', error: { type: 'invalid_request_error', message: 'bad request' } });
    });

    it('stream=true + 上游 400 JSON 错误 → 400 JSON Anthropic 错误体(不是 SSE)', async () => {
        const { res, text } = await postJson(`${svc.baseUrl}/e400/v1/messages`, {
            model: 'claude-b', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(res.status, 400);
        assert.match(res.headers.get('content-type') || '', /application\/json/, '非 2xx 一律回 JSON 错误体');
        assert.deepEqual(JSON.parse(text), { type: 'error', error: { type: 'invalid_request_error', message: 'bad request' } });
        assert.ok(!text.includes('event:'), '不应作为 SSE 事件流返回');
    });

    it('stream=true + 上游 200 错误 JSON → 200 text/event-stream 单条 event: error(无 message_start/message_stop)', async () => {
        const { res, text } = await postJson(`${svc.baseUrl}/e200/v1/messages`, {
            model: 'claude-b', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(res.status, 200, '2xx 错误体保持 HTTP 状态码');
        assert.equal(res.headers.get('content-type'), 'text/event-stream');
        const events = parseSSEEvents(text);
        assert.equal(events.length, 1, '只发一个 event: error 帧');
        assert.equal(events[0].event, 'error');
        assert.deepEqual(events[0].data, {
            type: 'error',
            error: { type: 'api_error', message: 'boom' },
        }, '未知 error.type 按 HTTP 状态/缺省归一为 api_error,保留 message');
        assert.ok(!text.includes('event: message_start'), '不补 message_start');
        assert.ok(!text.includes('event: message_stop'), '不补 message_stop');
    });

    it('stream=true + 上游 200 非 SSE 成功 JSON → text/event-stream 展开出完整 Anthropic SSE', async () => {
        const { res, text } = await postJson(`${svc.baseUrl}/okjson/v1/messages`, {
            model: 'claude-b', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'text/event-stream');
        const events = parseSSEEvents(text);
        assert.equal(events[0].event, 'message_start', '展开后首事件为 message_start');
        assert.equal(events[events.length - 1].event, 'message_stop', '展开后末事件为 message_stop');
        const assembled = assembleSse(text, {});
        assert.equal(assembled.ok, true, `SSE 应可组装:${JSON.stringify(assembled)}`);
        assert.equal(assembled.family, 'anthropic');
        assert.deepEqual(assembled.result.content, [{ type: 'text', text: 'fallback text' }]);
        assert.equal(assembled.result.stop_reason, 'end_turn');
        assert.equal(assembled.result.usage.input_tokens, 7, 'input 9 - cached 2 = 7');
        assert.equal(assembled.result.usage.output_tokens, 3);
    });

    it('stream=true + 上游 SSE 仅含 response.failed → 客户端 event: error 且无 message_stop', async () => {
        const { res, text } = await postJson(`${svc.baseUrl}/failedsse/v1/messages`, {
            model: 'claude-b', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'text/event-stream');
        const events = parseSSEEvents(text);
        const errEvents = events.filter(e => e.event === 'error');
        assert.equal(errEvents.length, 1, '应输出一条 event: error');
        assert.deepEqual(errEvents[0].data, {
            type: 'error',
            error: { type: 'api_error', message: 'upstream failed' },
        });
        assert.ok(!text.includes('event: message_start'), '失败流不应补 message_start');
        assert.ok(!text.includes('event: message_stop'), '失败流不应补 message_stop');
    });

    it('Chat 回归 C13:chat 转换端点带 anthropic-version / anthropic-beta / x-stainless-* → 上游收不到', async () => {
        const before = mock.requests().length;
        const { res, text } = await postJson(`${svc.baseUrl}/chatok/v1/messages`, {
            model: 'claude-b', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }],
        }, {
            authorization: 'Bearer client-tok',
            'anthropic-version': '2023-06-01',
            'anthropic-beta': 'beta-x',
            'x-stainless-lang': 'js',
            'x-stainless-retry-count': '2',
        });
        assert.equal(res.status, 200);
        assert.deepEqual(JSON.parse(text).content, [{ type: 'text', text: 'chat hi' }]);
        const reqs = mock.requests();
        assert.equal(reqs.length, before + 1);
        const up = reqs[reqs.length - 1];
        assert.equal(up.path, '/chatok/v1/chat/completions');
        const upHeaders = h.headersToObject(up.headers);
        assert.equal(upHeaders['anthropic-version'], undefined, 'chat 转换同样删除 anthropic-version');
        assert.equal(upHeaders['anthropic-beta'], undefined, 'chat 转换同样删除 anthropic-beta');
        assert.deepEqual(Object.keys(upHeaders).filter(k => k.startsWith('x-stainless-')), [], 'chat 转换同样删除 x-stainless-*');
    });

    it('Chat 回归 C1:stream=true + 上游 4xx JSON → JSON 错误体(不是残缺 SSE)', async () => {
        const { res, text } = await postJson(`${svc.baseUrl}/chaterr/v1/messages`, {
            model: 'claude-b', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(res.status, 400, '状态码保持上游值');
        assert.match(res.headers.get('content-type') || '', /application\/json/, '上游 4xx 应回 JSON 错误体');
        assert.deepEqual(JSON.parse(text), { type: 'error', error: { type: 'invalid_request_error', message: 'chat bad' } });
        assert.ok(!text.includes('event: message_stop'), '不应吐出没有 message_start 的残缺 SSE');
    });
});
