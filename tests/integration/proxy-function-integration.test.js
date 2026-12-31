// proxy-function-integration.test.js
// 代理转发主链路 —— 功能测试(端到端业务流视角)
//
// 覆盖什么(按业务流组织,一次调用串多个环节,而非单点字段):
//   1. 协议转换全链:客户端 Anthropic 形态 → 上游收到 OpenAI 形态 → 客户端收到 Anthropic 形态(非流式 + 流式);
//      以及 Anthropic 原生上游的事件流直通(请求/响应两侧均不转换)。
//   2. 映射与凭据生命周期:命中映射 → 模型改写 + 后端切换 → 上游收到的凭据随之变化;
//      改映射并热重载 → 新模型名立刻生效、旧名不再命中(前后状态对比)。
//   3. 请求合法性短路:404(未匹配端点)/ 401(路径存在但凭据不符)/ 400(非法 JSON)/ 413(超限请求体)
//      / 502(后端未配置、上游连不上)——均断言「上游零转发」这一用户视角的结果。
//   4. 上游响应语义:429/529 状态与正文原样透传、Retry-After 被 maxRetryAfter 钳制(端点级优先于后端级)、
//      上游响应头剥离清单生效、协议转换下上游错误转 Anthropic 错误格式、上游非 JSON 正文原样透传。
//   5. 路径与出站细节:端点前缀匹配按配置顺序首个命中、backend basePath 前缀拼接、查询串原样透传、
//      出站 Host 只含主机名、hop-by-hop 头不入出站、转换场景删 accept-encoding。
//   6. 大响应体往返:上游 1MB+ 响应经代理逐字节完整送达(不被中间层截断)。
//   7. responseModel=requested:非流式 JSON 顶层 model 改写 + content-length 重算;
//      SSE 每条 data 行顶层 model 字节级改写。
//
// 怎么跑(确切命令):
//   bun test tests/integration/proxy-function-integration.test.js
//
// 依赖什么夹具:
//   - bun(生产运行时;被测服务由 bun 拉起 src/impersonator.js)
//   - tests/helpers/mock-harness.js(共享脚手架:startMockUpstream/startService/login/sudo/headersToObject/requestRaw)
//   - tools/mock-backend.js(可内联的 mock 上游;规则声明式预置响应,收到的请求可断言)
//   - node:http(裸上游与裸客户端:mock 只记 pathname,查询串/请求行/hop-by-hop 头只能用裸上游断言)
//
// 端口隔离:本文件独占 28999 起,每个 describe 用 100 的步长再错开一档
// (bun test 逐文件串行跑,各文件仍独占一段,端口互不踩)。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('../helpers/mock-harness');
const captureMod = require('../../src/capture'); // 仅用 dayStr 对齐抓包文件名日期段(与被测服务同 TZ)

const PASSWORD = 'proxy-fn-pass-123';
const SUDO_PASS = 'proxy-fn-sudo-pass-456';

// 各 describe 的服务端口基址(步长 100,互不重叠)
const PORT_A = 28999; // 协议转换端到端
const PORT_B = 29099; // 映射/凭据生命周期
const PORT_C = 29199; // 请求合法性短路
const PORT_D = 29299; // 上游响应语义
const PORT_E = 29399; // 路径与出站细节
const PORT_F = 29499; // 大响应体往返
const PORT_G = 29599; // 响应模型名改写

// rawHeaders(扁平数组)→ 对象:保留头名原始大小写。
// 优先用共享脚手架提供的转换,缺失时本地兜底(req.headers 被 Node 小写化,
// 「出站保留客户端原始大小写」这类语义只能从 rawHeaders 断言)。
const rawToObj = h.rawHeadersToObject || ((flat) => {
    const out = {};
    for (let i = 0; i < flat.length; i += 2) {
        if (!Object.hasOwn(out, flat[i])) out[flat[i]] = flat[i + 1];
    }
    return out;
});

// 上游收到的最后一次请求(mock 记录数组按到达顺序追加)
function lastRequest(mock) {
    const rs = mock.requests();
    return rs[rs.length - 1];
}

// 裸上游:记录收到的请求行(req.url 含查询串)与原始头,再交给 handler 回响应。
// tools/mock-backend.js 只记 pathname,查询串与「上游实际收到的请求行」从这里断言。
function startRawUpstream(handler) {
    const records = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            records.push({
                method: req.method,
                url: req.url,
                headers: req.headers,
                rawHeaders: req.rawHeaders,
                body: Buffer.concat(chunks).toString('utf8'),
            });
            handler(req, res);
        });
    });
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => {
            resolve({
                port: server.address().port,
                baseUrl: `http://127.0.0.1:${server.address().port}`,
                records: () => records.slice(),
                close: () => new Promise(done => {
                    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
                    server.close(done);
                }),
            });
        });
    });
}

// 裸客户端:node:http 直发,便于构造任意请求头(含 hop-by-hop 头与头名大小写)。
// 不用 fetch:bun 的 fetch 客户端会把出站头名规范化成 Title-Case。
function rawRequest(port, { method = 'POST', urlPath = '/', headers = {}, body = '' } = {}) {
    return h.requestRaw(`http://127.0.0.1:${port}`, { method, path: urlPath, headers, body });
}

// ===========================================================================
// 1. 协议转换端到端:客户端 Anthropic 形态 ⇄ 上游 OpenAI 形态
// ===========================================================================
describe('代理转发主链路 · 协议转换端到端(客户端 Anthropic ⇄ 上游 OpenAI)', () => {
    // 上游(OpenAI 形态)的非流式响应:模型名 upstream-model,用量 prompt 11 / completion 7
    const OPENAI_JSON = {
        id: 'chatcmpl-mock', object: 'chat.completion', created: 1, model: 'upstream-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hello from upstream' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    };
    // 上游(OpenAI 形态)的流式响应:两个内容增量 + 一个 finish_reason chunk + [DONE]
    const OPENAI_SSE = [
        'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'upstream-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'hello ' }, finish_reason: null }] }) + '\n\n',
        'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'upstream-model', choices: [{ index: 0, delta: { content: 'streaming' }, finish_reason: null }] }) + '\n\n',
        'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'upstream-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 } }) + '\n\n',
        'data: [DONE]\n\n',
    ].join('');

    let mockJson, mockSse, mockNative, svc;

    before(async () => {
        // 三个上游各自独立:OpenAI JSON / OpenAI SSE / Anthropic 原生 SSE
        mockJson = await h.startMockUpstream([
            { method: 'POST', path: '/v1/chat/completions', status: 200, body: OPENAI_JSON },
        ]);
        mockSse = await h.startMockUpstream([
            { method: 'POST', path: '/v1/chat/completions', status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: OPENAI_SSE },
        ]);
        mockNative = await h.startMockUpstream([
            { method: 'POST', path: '/v1/messages', status: 200, sse: { family: 'anthropic', count: 2, text: 'hello anthropic', usage: { inputTokens: 7, outputTokens: 5 } } },
        ]);
        svc = await h.startService({
            portBase: PORT_A,
            backends: {
                json: { target: mockJson.baseUrl, protocol: 'openai' },
                sse: { target: mockSse.baseUrl, protocol: 'openai' },
                native: { target: mockNative.baseUrl, protocol: 'anthropic' },
                jsonKey: { target: mockJson.baseUrl, protocol: 'openai', apiKey: 'sk-BACKEND-A' },
            },
            endpoints: [
                // /ai 与 /sseai 前缀互不包含:端点按配置顺序「首个命中」,路径互为前缀会互相遮蔽
                { path: '/ai', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'json' },
                { path: '/sseai', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'sse' },
                { path: '/native', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'native' },
                // 端点路径互不为彼此的前缀:端点按配置顺序「首个命中」,'/ai' 是 '/aik' 这类命名的前缀,
                // 若用 '/aik' 会被 '/ai' 遮蔽(实测请求落到无 apiKey 的 json 后端),
                // 故带后端 key 的端点取名 '/keyai'
                { path: '/keyai', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'jsonKey' },
            ],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        for (const m of [mockJson, mockSse, mockNative]) if (m) await m.close();
    });

    it('非流式全链:客户端 Anthropic 形态进 → 上游收到 OpenAI 形态 → 客户端收到 Anthropic 形态响应', async () => {
        const beforeCount = mockJson.requests().length;

        const res = await fetch(`${svc.baseUrl}/ai/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'bearer client-tok-A' },
            body: JSON.stringify({
                model: 'claude-x',
                max_tokens: 100,
                system: '你是助手',
                messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
            }),
        });
        const text = await res.text();

        // —— 客户端视角:拿到的是 Anthropic 形态的 message(不是上游的 OpenAI 形态)——
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'application/json');
        const client = JSON.parse(text);
        assert.equal(client.type, 'message', '转换后应是 Anthropic message 类型');
        assert.equal(client.role, 'assistant');
        assert.deepEqual(client.content, [{ type: 'text', text: 'hello from upstream' }], '正文取自上游 OpenAI choices[0].message.content');
        assert.equal(client.stop_reason, 'end_turn', '上游 finish_reason=stop 映射为 end_turn');
        assert.equal(client.usage.input_tokens, 11, 'prompt_tokens 11 → input_tokens 11');
        assert.equal(client.usage.output_tokens, 7, 'completion_tokens 7 → output_tokens 7');
        assert.equal(client.model, 'upstream-model', '未配 responseModel=requested 时透传上游模型名');

        // —— 上游视角:收到的是 OpenAI 形态,且路径已改写 ——
        const reqs = mockJson.requests();
        assert.equal(reqs.length, beforeCount + 1, '上游应恰好收到一次请求(链路只转发一次)');
        const up = reqs[reqs.length - 1];
        assert.equal(up.path, '/v1/chat/completions', 'Anthropic 的 /messages 结尾被改写为 /chat/completions');
        const upBody = JSON.parse(up.body);
        assert.equal(upBody.model, 'claude-x');
        assert.deepEqual(upBody.messages, [
            { role: 'system', content: '你是助手' },
            { role: 'user', content: 'hi' },
        ], 'Anthropic 消息数组转成 OpenAI messages(system 独立成条)');
        assert.equal(upBody.max_tokens, 100, 'max_tokens 透传');
        assert.ok(!('stream_options' in upBody), '非流式请求不应带 stream_options');

        // —— 出站 Content-Length 按转换后正文重算(不是入站长度)——
        const raw = rawToObj(up.rawHeaders);
        assert.equal(Number(raw['Content-Length']), Buffer.byteLength(up.body), 'Content-Length 应等于转换后正文字节数');
        assert.notEqual(Number(raw['Content-Length']), Buffer.byteLength(JSON.stringify({
            model: 'claude-x', max_tokens: 100, system: '你是助手',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })), 'Content-Length 不应等于原始 Anthropic 正文长度');
    });

    it('OpenAI Chat 路径(/chat/completions)打 anthropic-compat 端点:不触发转换,请求与响应原样透传', async () => {
        const beforeCount = mockJson.requests().length;
        const rawBody = '{"model":"gpt-x",  "messages":[{"role":"user","content":"hi"}]}';

        const res = await fetch(`${svc.baseUrl}/ai/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'bearer client-tok-A' },
            body: rawBody,
        });
        const text = await res.text();

        assert.equal(res.status, 200);
        assert.equal(text, JSON.stringify(OPENAI_JSON), 'OpenAI Chat 响应应原样返回,不被转成 Anthropic message');
        const reqs = mockJson.requests();
        assert.equal(reqs.length, beforeCount + 1, '应转发一次到上游');
        const up = reqs[reqs.length - 1];
        assert.equal(up.path, '/v1/chat/completions', '路径原样转发,不改写');
        assert.equal(up.body, rawBody, '请求体原样透传,不做 Anthropic→OpenAI 转换');
    });

    it('count_tokens:转换端点本地估算响应,不转发上游(不再 404)', async () => {
        const beforeCount = mockJson.requests().length;
        const body = {
            model: 'claude-x',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hello count_tokens' }] }],
            tools: [{ name: 't', description: 'd', input_schema: { type: 'object' } }],
        };
        const res = await fetch(`${svc.baseUrl}/ai/v1/messages/count_tokens`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
        assert.equal(res.status, 200, '转换端点应本地响应 count_tokens,而非把路径发给 OpenAI 上游吃 404');
        assert.match(res.headers.get('content-type') || '', /^application\/json/);
        const out = await res.json();
        assert.deepEqual(Object.keys(out), ['input_tokens'], 'Anthropic count_tokens 响应形状');
        assert.equal(out.input_tokens, require('../../src/converter').estimateInputTokens(body),
            '输入 token 采用与 message_start 占位同口径的估算');
        assert.equal(mockJson.requests().length, beforeCount, '不应向上游转发 count_tokens 请求');
    });

    it('count_tokens:base64 图片固定约 1024 token,不按 base64 长度虚高', async () => {
        const beforeCount = mockJson.requests().length;
        const body = {
            model: 'claude-x',
            messages: [{ role: 'user', content: [
                { type: 'text', text: 'look' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(500000) } },
            ] }],
        };
        const res = await fetch(`${svc.baseUrl}/ai/v1/messages/count_tokens`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
        assert.equal(res.status, 200);
        const out = await res.json();
        assert.equal(out.input_tokens, require('../../src/converter').estimateInputTokens(body),
            'count_tokens 与 message_start 占位共用同一估算口径');
        assert.ok(out.input_tokens >= 1024 && out.input_tokens < 1200,
            `图片应固定约 1024 token,而非随 base64 增长: ${out.input_tokens}`);
        assert.equal(mockJson.requests().length, beforeCount, '不应向上游转发 count_tokens 请求');
    });

    it('流式全链:客户端收到 Anthropic 形态事件流,不含上游 OpenAI 原始 chunk', async () => {
        const beforeCount = mockSse.requests().length;

        const res = await fetch(`${svc.baseUrl}/sseai/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-x', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        });
        const text = await res.text();

        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'text/event-stream', '流式响应出口为 SSE');
        const events = [...text.matchAll(/^event: (\S+)$/gm)].map(m => m[1]);
        assert.deepEqual(events, [
            'message_start', 'content_block_start',
            'content_block_delta', 'content_block_delta', // 上游两个内容增量 → 两个 text_delta
            'content_block_stop', 'message_delta', 'message_stop',
        ], '客户端应收到完整 Anthropic 事件序列');
        const deltas = [...text.matchAll(/"type":"text_delta","text":"([^"]*)"/g)].map(m => m[1]);
        assert.equal(deltas.join(''), 'hello streaming', '两个增量拼回上游原文');
        assert.ok(!text.includes('chat.completion.chunk'), '客户端不应看到上游 OpenAI chunk 的原始标记');
        assert.ok(!text.includes('"finish_reason"'), '客户端不应看到 OpenAI 的 finish_reason 字段');

        // —— 上游视角:流式请求被补上 stream_options.include_usage(真实用量回补的前提)——
        const reqs = mockSse.requests();
        assert.equal(reqs.length, beforeCount + 1);
        const upBody = JSON.parse(reqs[reqs.length - 1].body);
        assert.equal(upBody.stream, true);
        assert.deepEqual(upBody.stream_options, { include_usage: true });
    });

    it('Anthropic 原生上游:请求不转换、响应事件流原样直通', async () => {
        const beforeCount = mockNative.requests().length;

        const res = await fetch(`${svc.baseUrl}/native/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-x', stream: true, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
        });
        const text = await res.text();

        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'text/event-stream');
        assert.ok(text.includes('event: message_start'), '上游 Anthropic 事件名原样透传');
        assert.ok(text.includes('"id":"msg_mock"'), '上游 Anthropic 事件体原样透传');
        assert.ok(text.includes('"text":"hello an"') && text.includes('"text":"thropic"'), '增量正文按上游切分原样透传');
        assert.ok(!text.includes('chat.completion'), 'Anthropic 原生链路不应出现 OpenAI 痕迹');

        // —— 上游视角:请求体逐字节未被转换(请求侧不转换、响应侧也不转换的对称链路)——
        const reqs = mockNative.requests();
        assert.equal(reqs.length, beforeCount + 1);
        const upBody = JSON.parse(reqs[reqs.length - 1].body);
        assert.deepEqual(upBody.messages, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], 'Anthropic 请求体未被转换');
        assert.ok(!('stream_options' in upBody), '未发生协议转换,不应补 stream_options');
    });

    it('出站凭据形态:方案大小写与头名保真;转换模式下 x-api-key 转成 Authorization', async () => {
        // ① 透传模式(后端无 apiKey):入站 authorization 的头名与方案原样透传
        await h.requestRaw(svc.baseUrl, {
            method: 'POST',
            path: '/ai/v1/messages',
            headers: { 'content-type': 'application/json', authorization: 'bearer client-tok-A' },
            body: JSON.stringify({ model: 'claude-x', messages: [] }),
        });
        let raw = rawToObj(lastRequest(mockJson).rawHeaders);
        assert.equal(raw['authorization'], 'bearer client-tok-A', '后端无 apiKey 时客户端凭据原样透传(方案小写也保留)');
        assert.equal(raw['Authorization'], undefined, '不应另起一个大写 Authorization 头');

        // ② 后端配了 apiKey:客户端凭据被换成后端 key,方案大小写沿用客户端
        await h.requestRaw(svc.baseUrl, {
            method: 'POST',
            path: '/keyai/v1/messages',
            headers: { 'content-type': 'application/json', authorization: 'bearer client-tok-A' },
            body: JSON.stringify({ model: 'claude-x', messages: [] }),
        });
        raw = rawToObj(lastRequest(mockJson).rawHeaders);
        assert.equal(raw['authorization'], 'bearer sk-BACKEND-A', '客户端 bearer 方案 + 后端 key 组合');
        assert.ok(!('Authorization' in raw), '不应重复出现大写 Authorization 头');

        // ③ 转换模式 + 入站只有 x-api-key:转成 Authorization: Bearer <后端 key>,并删除 x-api-key
        await h.requestRaw(svc.baseUrl, {
            method: 'POST',
            path: '/keyai/v1/messages',
            headers: { 'content-type': 'application/json', 'X-API-KEY': 'k-client-A' },
            body: JSON.stringify({ model: 'claude-x', messages: [] }),
        });
        raw = rawToObj(lastRequest(mockJson).rawHeaders);
        assert.equal(raw['Authorization'], 'Bearer sk-BACKEND-A', 'x-api-key 被转成 Authorization: Bearer <后端 key>');
        assert.equal(raw['X-API-KEY'], undefined, '入站 x-api-key 不应再出现在出站请求里');
        assert.equal(raw['x-api-key'], undefined);
    });

    it('出站凭据缺省现状:客户端不带任何凭据时,出站请求不带任何凭据头(锁定当前实际行为,现状非待办)', async () => {
        const res = await fetch(`${svc.baseUrl}/keyai/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-x', messages: [] }),
        });
        await res.text();
        const raw = rawToObj(lastRequest(mockJson).rawHeaders);
        // 当前实际行为:后端配了 apiKey,但客户端未带 Authorization/x-api-key 时,
        // 代理不会注入后端 key → 上游收不到任何凭据头。
        // 与「后端配了 apiKey 就该带上」的直觉不符,但这是**现状**而非待办:本用例
        // 把它锁住,不改生产代码。
        assert.equal(raw['authorization'], undefined, '现状:无入站凭据时不注入 authorization');
        assert.equal(raw['Authorization'], undefined);
        assert.equal(raw['x-api-key'], undefined);
        assert.equal(raw['X-API-KEY'], undefined);
    });
});

// ===========================================================================
// 2. 映射与凭据生命周期(改映射 → 新名生效 / 旧名失效 / 上游凭据随之后端切换)
// ===========================================================================
describe('代理转发主链路 · 模型映射与凭据生命周期(改映射热生效)', () => {
    let mockA, mockB, mockC, svc, tmpDir, epFile;

    // 端点文件内容:映射命中换后端 + 换模型名;未命中走 default_backend
    const writeEndpointFile = (mappings) => {
        fs.writeFileSync(epFile, JSON.stringify({
            endpoints: [{
                path: '/plain', protocol: 'passthrough', default_backend: 'mockC',
                mappings,
            }],
            backendPeaks: {},
        }));
    };

    before(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-proxy-fn-'));
        epFile = path.join(tmpDir, 'endpoints.json');
        writeEndpointFile([
            { pattern: '^model-a$', target_backend: 'mockA', target_model: 'upstream-alpha' },
            { pattern: '^header-model$', target_backend: 'mockA', target_model: 'via-header' },
            { pattern: '^body-model$', target_backend: 'mockC', target_model: 'via-body' },
        ]);

        mockA = await h.startMockUpstream([]);
        mockB = await h.startMockUpstream([]);
        mockC = await h.startMockUpstream([]);
        svc = await h.startService({
            portBase: PORT_B,
            backends: {
                mockA: { target: mockA.baseUrl, protocol: 'openai', apiKey: 'sk-BACKEND-A' },
                mockB: { target: mockB.baseUrl, protocol: 'openai', apiKey: 'sk-BACKEND-B' },
                mockC: { target: mockC.baseUrl, protocol: 'openai' }, // 无 apiKey:透传模式
            },
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENDPOINTS_FILE: epFile },
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        for (const m of [mockA, mockB, mockC]) if (m) await m.close();
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 以某个模型名打一次代理请求,返回上游收到的请求记录
    // 用 node:http 客户端(而非 fetch):上游断言的是「客户端原始大小写的头名」,
    // bun 的 fetch 会把出站头名规范化成 Title-Case,改写后断言必然取不到。
    async function callProxy(model, extraHeaders = {}) {
        const res = await h.requestRaw(svc.baseUrl, {
            method: 'POST',
            path: '/plain/v1/x',
            headers: Object.assign({ 'content-type': 'application/json', authorization: 'Bearer client-tok-B' }, extraHeaders),
            body: JSON.stringify({ model, messages: [] }),
        });
        return res.status;
    }

    it('映射命中:模型名改写 + 后端切换,上游收到的凭据随之变化', async () => {
        const beforeA = mockA.requests().length;
        const beforeC = mockC.requests().length;

        // 命中 ^model-a$ 映射 → 后端切到 mockA(有 apiKey),body.model 改写为 upstream-alpha
        const status = await callProxy('model-a');
        assert.equal(status, 200);
        assert.equal(mockA.requests().length, beforeA + 1, '命中映射后应转发到映射指定的后端');
        assert.equal(mockC.requests().length, beforeC, '未命中映射的 default_backend 不该收到请求');
        const upA = lastRequest(mockA);
        assert.equal(JSON.parse(upA.body).model, 'upstream-alpha', 'body.model 被改写为映射的 target_model');
        assert.equal(rawToObj(upA.rawHeaders)['authorization'], 'Bearer sk-BACKEND-A', '有 apiKey 的后端:客户端凭据被换成后端 key');

        // 未命中映射 → 走 default_backend(mockC,无 apiKey)→ 客户端凭据原样透传
        const beforeC2 = mockC.requests().length;
        await callProxy('model-zzz');
        assert.equal(mockC.requests().length, beforeC2 + 1, '未命中映射走 default_backend');
        const upC = lastRequest(mockC);
        assert.equal(JSON.parse(upC.body).model, 'model-zzz', '未命中映射时 body.model 原样透传');
        assert.equal(rawToObj(upC.rawHeaders)['authorization'], 'Bearer client-tok-B', '无 apiKey 的后端:客户端凭据原样透传');
    });

    it('x-model-id 请求头优先于 body.model 参与映射判定', async () => {
        const beforeA = mockA.requests().length;
        const beforeC = mockC.requests().length;

        // body.model=body-model(映射到 mockC),但请求头 x-model-id=header-model(映射到 mockA):
        // 头优先 → 命中 header 映射(mockA),body.model 也被改写成 via-header
        const status = await callProxy('body-model', { 'x-model-id': 'header-model' });
        assert.equal(status, 200);
        assert.equal(mockA.requests().length, beforeA + 1, '请求头指定的模型优先,应转发到 header 映射的后端');
        assert.equal(mockC.requests().length, beforeC, 'body.model 指向的映射不应命中');
        assert.equal(JSON.parse(lastRequest(mockA).body).model, 'via-header', 'body.model 被改写为请求头命中的映射 target_model');
    });

    it('改映射并热重载:新模型名立刻生效、旧模型名不再命中(前后状态对比)', async () => {
        // —— 重载前:model-a 命中映射,model-b 不命中 ——
        const beforeA = mockA.requests().length;
        const beforeB = mockB.requests().length;
        const beforeC = mockC.requests().length;
        await callProxy('model-a');
        await callProxy('model-b');
        assert.equal(mockA.requests().length, beforeA + 1, '重载前 model-a 命中 mockA');
        assert.equal(JSON.parse(lastRequest(mockA).body).model, 'upstream-alpha');
        assert.equal(mockB.requests().length, beforeB, '重载前 model-b 无映射,不会落到 mockB');
        assert.equal(mockC.requests().length, beforeC + 1, '重载前 model-b 未命中映射,走 default_backend mockC');
        assert.equal(JSON.parse(lastRequest(mockC).body).model, 'model-b', '重载前 model-b 原样透传');

        // —— 改映射:^model-a$ → ^model-b$,且换后端(mockB)与换模型名(upstream-beta)——
        writeEndpointFile([{ pattern: '^model-b$', target_backend: 'mockB', target_model: 'upstream-beta' }]);
        const session = await h.login(svc.baseUrl, PASSWORD);
        const sudoCookie = await h.sudo(svc.baseUrl, SUDO_PASS);
        const reload = await fetch(`${svc.baseUrl}/_admin/api/endpoints/reload`, {
            method: 'POST',
            headers: { Cookie: `${session}; ${sudoCookie}` },
        });
        assert.equal(reload.status, 200, '端点文件热重载应成功');

        // —— 重载后:model-b 立刻命中新映射,model-a 不再命中 ——
        const afterA = mockA.requests().length;
        const afterB = mockB.requests().length;
        const afterC = mockC.requests().length;
        await callProxy('model-a');
        await callProxy('model-b');
        assert.equal(mockA.requests().length, afterA, '旧模型名不再命中:不应再转发到旧映射后端');
        assert.equal(mockB.requests().length, afterB + 1, '新模型名命中新映射,转发到新后端');
        assert.equal(mockC.requests().length, afterC + 1, '旧模型名退化为未命中,走 default_backend');
        assert.equal(JSON.parse(lastRequest(mockB).body).model, 'upstream-beta', '新映射的 target_model 生效');
        assert.equal(rawToObj(lastRequest(mockB).rawHeaders)['authorization'], 'Bearer sk-BACKEND-B', '上游凭据随映射切换的后端一起变');
        assert.equal(JSON.parse(lastRequest(mockC).body).model, 'model-a', '旧模型名原样透传');
    });
});

// ===========================================================================
// 3. 请求合法性短路:4xx/502 与「上游零转发」
// ===========================================================================
describe('代理转发主链路 · 请求合法性短路(错误语义与零上游转发)', () => {
    let mock, svc;

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            portBase: PORT_C,
            backends: {
                mock: { target: mock.baseUrl, protocol: 'openai' },
                mockKey: { target: mock.baseUrl, protocol: 'openai', apiKey: 'sk-BACKEND-C' },
                dead: { target: 'http://127.0.0.1:1', protocol: 'openai' }, // 必然连接失败
            },
            endpoints: [
                { path: '/plain', protocol: 'passthrough', default_backend: 'mock' },
                // 档2/3 对照端点:有 mappings 需解析,保留 400/413 错误语义(快路径 /plain 不再拦)
                { path: '/mp', protocol: 'passthrough', default_backend: 'mock', mappings: [{ pattern: '^m-', target_backend: 'mock', target_model: 'up-mapped' }] },
                { path: '/auth', protocol: 'passthrough', default_backend: 'mock', inboundBearer: 'client-tok-C' },
                { path: '/keyed', protocol: 'passthrough', default_backend: 'mockKey', inboundApiKey: 'k-client-C' },
                { path: '/dual', protocol: 'passthrough', default_backend: 'mock', inboundBearer: 'client-tok-C', inboundApiKey: 'k-client-C' },
                { path: '/ghost' }, // 无 default_backend:配置校验放行,运行期 502
                { path: '/dead', protocol: 'passthrough', default_backend: 'dead' },
            ],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('路径未匹配任何端点 → 404 且上游零转发', async () => {
        const before = mock.requests().length;
        const res = await fetch(`${svc.baseUrl}/nomatch/v1/x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"m"}' });
        assert.equal(res.status, 404);
        assert.deepEqual(await res.json(), { error: 'Endpoint not found' });
        assert.equal(mock.requests().length, before, '未命中端点不应触达上游');
    });

    it('路径命中但凭据不符 → 401(与 404 语义区分)且上游零转发', async () => {
        const before = mock.requests().length;
        const res = await fetch(`${svc.baseUrl}/auth/v1/x`, {
            method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
            body: '{"model":"m"}',
        });
        assert.equal(res.status, 401);
        assert.deepEqual(await res.json(), { error: 'Unauthorized' });
        assert.equal(mock.requests().length, before, '鉴权失败不应触达上游');
    });

    it('需解析路径(有 mappings)上非法 JSON 请求体 → 400 且上游零转发', async () => {
        const before = mock.requests().length;
        const res = await fetch(`${svc.baseUrl}/mp/v1/x`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad',
        });
        assert.equal(res.status, 400);
        assert.deepEqual(await res.json(), { error: 'Invalid JSON body' });
        assert.equal(mock.requests().length, before, '请求体解析失败不应触达上游');
    });

    it('快路径 /plain 非法 JSON 透传上游 200(网关不读 body,上游说了算)', async () => {
        const before = mock.requests().length;
        const res = await fetch(`${svc.baseUrl}/plain/v1/x`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad',
        });
        assert.equal(res.status, 200, '快路径不解析 body,非法 JSON 交上游裁决');
        assert.equal(mock.requests().length, before + 1, '应原样转发到上游');
        assert.equal(lastRequest(mock).body, '{bad', '上游收到的正文应与入站逐字节相同');
    });

    it('端点未配后端 → 502 "Backend not configured",不发起上游连接', async () => {
        const before = mock.requests().length;
        const res = await fetch(`${svc.baseUrl}/ghost/v1/x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"m"}' });
        assert.equal(res.status, 502);
        assert.deepEqual(await res.json(), { error: 'Backend not configured' });
        assert.equal(mock.requests().length, before);
    });

    it('上游连接失败 → 502 "Proxy upstream error"(不是 500 也不是挂起)', async () => {
        const res = await fetch(`${svc.baseUrl}/dead/v1/x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"m"}' });
        assert.equal(res.status, 502);
        assert.deepEqual(await res.json(), { error: 'Proxy upstream error' });
    });

    it('端点同时配 Bearer 与 x-api-key:任一凭据满足即放行', async () => {
        const cases = [
            ['只带正确的 Bearer', { authorization: 'Bearer client-tok-C' }, 200],
            ['只带正确的 x-api-key', { 'x-api-key': 'k-client-C' }, 200],
            ['Bearer 错但 x-api-key 对', { authorization: 'Bearer wrong', 'x-api-key': 'k-client-C' }, 200],
            ['Bearer 对但 x-api-key 错', { authorization: 'Bearer client-tok-C', 'x-api-key': 'wrong' }, 200],
            ['两个都错', { authorization: 'Bearer wrong', 'x-api-key': 'wrong' }, 401],
        ];
        for (const [label, headers, expect] of cases) {
            const res = await fetch(`${svc.baseUrl}/dual/v1/x`, {
                method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, headers), body: '{"model":"m"}',
            });
            assert.equal(res.status, expect, `${label} 应返回 ${expect}`);
        }
    });

    it('入站 x-api-key 命中 → 转发且客户端的 x-api-key 值被换成后端 key(头名大小写保留)', async () => {
        const before = mock.requests().length;
        // 用 node:http 客户端:断言的是「上游收到的头名原始大小写」,不能依赖 bun 的 fetch
        // 恰好不改写非标准头名(规范化表一变这条就会无征兆地红)
        const res = await h.requestRaw(svc.baseUrl, {
            method: 'POST', path: '/keyed/v1/x',
            headers: { 'content-type': 'application/json', 'X-API-KEY': 'k-client-C' },
            body: '{"model":"m"}',
        });
        assert.equal(res.status, 200);
        assert.equal(mock.requests().length, before + 1, '凭据命中后应转发到上游');
        const raw = rawToObj(lastRequest(mock).rawHeaders);
        assert.equal(raw['X-API-KEY'], 'sk-BACKEND-C', '客户端的 x-api-key 值被换成后端 key');
        assert.equal(raw['x-api-key'], undefined, '不应另起一个小写 x-api-key 头');
        assert.ok(!Object.values(raw).includes('k-client-C'), '客户端凭据不应出现在出站请求里');
    });

    it('需解析路径请求体超过 100MB 上限 → 413(且不触达上游;仅仍需解析的路径保留 413,快路径不读 body 不再 413)', async () => {
        const before = mock.requests().length;
        const total = 101 * 1024 * 1024; // MAX_BODY_SIZE=100MB,超 1MB 即触发
        const chunk = Buffer.alloc(1024 * 1024, 0x61);
        const result = await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1', port: svc.port, method: 'POST', path: '/mp/v1/x',
                headers: { 'content-type': 'application/json', 'content-length': String(total) },
            }, (res) => {
                const chunks = [];
                res.on('data', d => chunks.push(d));
                res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
            });
            req.on('error', reject);
            let written = 0;
            const pump = () => {
                while (written < total) {
                    const n = Math.min(chunk.length, total - written);
                    written += n;
                    if (!req.write(chunk.subarray(0, n))) { req.once('drain', pump); return; }
                }
                req.end();
            };
            pump();
        });
        assert.equal(result.status, 413);
        assert.deepEqual(JSON.parse(result.body), { error: 'Payload too large' });
        assert.equal(mock.requests().length, before, '超限请求不应触达上游');
    });
});

// ===========================================================================
// 4. 上游响应语义:状态码/正文透传、Retry-After 钳制、响应头剥离、错误格式转换
// ===========================================================================
describe('代理转发主链路 · 上游响应语义(透传/钳制/剥离/错误转换)', () => {
    // 上游在 429 响应里塞满「应被剥离」的头,另留一个不在清单里的 x-keep 验证其余头原样透传
    const STRIP_HEADERS = {
        'server': 'nginx/1.25', 'x-powered-by': 'mock', 'x-request-id': 'req-1', 'via': '1.1 mock',
        'x-cache': 'HIT', 'access-control-allow-origin': '*', 'content-security-policy': "default-src 'none'",
        'strict-transport-security': 'max-age=1', 'x-content-type-options': 'nosniff',
    };
    let mock, svc;

    // 直连逐字节透传专用正文:刻意非标准格式(多余空格、非 ASCII 转义、换行),
    // mock 对字符串 body 原样发出(不走 JSON.stringify),故这份字节就是上游原文。
    // 代理若重新序列化(缩进/键序/空白规范化)字节必变 → 断言得以咬住。
    const RAW_BODY = '{"z":1,  "a" : 2,\n"nested":{"k":"v"}}';

    before(async () => {
        mock = await h.startMockUpstream([
            { method: 'POST', pathPrefix: '/v1/rl', status: 429, headers: Object.assign({ 'retry-after': '999', 'x-keep': 'keep-me' }, STRIP_HEADERS), body: { error: { message: 'rate limited', type: 'rate_limit_error' } } },
            { method: 'POST', pathPrefix: '/v1/err', status: 500, body: { error: { message: 'boom', type: 'server_error' } } },
            { method: 'POST', pathPrefix: '/v1/text', status: 200, headers: { 'Content-Type': 'text/plain' }, body: 'not json at all' },
            { method: 'POST', path: '/v1/ok', status: 200, body: { id: 'x', model: 'upstream-model', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } } },
            { method: 'POST', path: '/v1/raw', status: 200, body: RAW_BODY },
        ]);
        svc = await h.startService({
            portBase: PORT_D,
            backends: {
                mock: { target: mock.baseUrl, protocol: 'openai' },
                mockRl: { target: mock.baseUrl, protocol: 'openai', maxRetryAfter: 30 },
            },
            endpoints: [
                { path: '/plain', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'mock' },
                { path: '/conv', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'mock' },
                { path: '/rlmax', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'mock', maxRetryAfter: 5 },
                { path: '/rlbmax', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'mockRl' },
            ],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    const post = (p, body) => fetch(`${svc.baseUrl}${p}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || { model: 'm' }),
    });

    it('上游 429:状态码与正文原样透传给客户端(代理不改写状态码)', async () => {
        const res = await post('/plain/v1/rl');
        assert.equal(res.status, 429, '上游 429 原样透传');
        assert.deepEqual(await res.json(), { error: { message: 'rate limited', type: 'rate_limit_error' } }, '上游正文原样透传');
    });

    it('端点级 maxRetryAfter 优先于后端级:Retry-After 被钳制为秒数', async () => {
        // 端点级 5 秒(后端级 30 秒)→ 端点级生效
        let res = await post('/rlmax/v1/rl');
        assert.equal(res.status, 429);
        assert.equal(res.headers.get('retry-after'), '5', '端点级 maxRetryAfter=5 生效');

        // 端点未配 maxRetryAfter → 落到后端级 30 秒
        res = await post('/rlbmax/v1/rl');
        assert.equal(res.status, 429);
        assert.equal(res.headers.get('retry-after'), '30', '后端级 maxRetryAfter=30 生效');

        // 两级都没配 → 上游原值不动
        res = await post('/plain/v1/rl');
        assert.equal(res.headers.get('retry-after'), '999', '未配置钳制时保留上游 Retry-After');
    });

    it('上游响应头剥离清单生效,清单外的头原样透传', async () => {
        const res = await post('/plain/v1/rl');
        for (const name of Object.keys(STRIP_HEADERS)) {
            assert.equal(res.headers.get(name), null, `${name} 应被剥离`);
        }
        assert.equal(res.headers.get('x-keep'), 'keep-me', '不在剥离清单里的头原样透传');
    });

    it('协议转换下上游 500 → Anthropic 错误格式,状态码保持上游值', async () => {
        const res = await post('/conv/v1/err/messages');
        assert.equal(res.status, 500, '状态码保持上游值');
        // 上游 type='server_error' 不在 Anthropic 合法类型集 → 按 HTTP 500 归一为 api_error(§6)
        assert.deepEqual(await res.json(), { type: 'error', error: { type: 'api_error', message: 'boom' } });
    });

    it('协议转换下上游 429 → 状态码与 Retry-After 都在,正文转 Anthropic 错误格式', async () => {
        const res = await post('/conv/v1/rl/messages');
        assert.equal(res.status, 429);
        assert.equal(res.headers.get('retry-after'), '999');
        assert.deepEqual(await res.json(), { type: 'error', error: { type: 'rate_limit_error', message: 'rate limited' } });
    });

    it('协议转换下上游返回非 JSON 正文 → 客户端收到上游原文(不 500、不空体)', async () => {
        const res = await post('/conv/v1/text/messages');
        assert.equal(res.status, 200);
        assert.equal(await res.text(), 'not json at all');
    });

    it('直连场景上游正文逐字节透传(代理不改写)', async () => {
        const res = await post('/plain/v1/ok');
        assert.equal(res.status, 200);
        const body = await res.text();
        assert.equal(JSON.parse(body).choices[0].message.content, 'hi', '上游 OpenAI 响应未被改写');
        assert.equal(JSON.parse(body).model, 'upstream-model');
    });

    // 字节级判定:只比字段的话,代理把正文重新序列化(缩进/键序/空白变化)照样通过。
    // 上游给的是刻意非标准格式的正文,任何一次重新序列化都会改变字节。
    it('直连场景上游正文逐字节一致(重新序列化会露馅)', async () => {
        const res = await post('/plain/v1/raw');
        assert.equal(res.status, 200);
        const body = await res.text();
        assert.equal(body, RAW_BODY, '客户端收到的正文须与上游原文逐字节一致');
        // 反向确认:这份正文确实是「非标准格式」,即该断言有判别力
        assert.notEqual(body, JSON.stringify(JSON.parse(body)), '夹具须是重新序列化会改变字节的形态');
    });
});

// ===========================================================================
// 5. 路径拼装与出站请求细节
// ===========================================================================
describe('代理转发主链路 · 路径拼装与出站请求细节', () => {
    let upBase, upLong, upPlain, svc;

    before(async () => {
        const handler = (req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
        };
        upBase = await startRawUpstream(handler);
        upLong = await startRawUpstream(handler);
        upPlain = await startRawUpstream(handler);
        svc = await h.startService({
            portBase: PORT_E,
            backends: {
                // base 后端 target 带 basePath(/base)→ 转发路径应拼在其后
                base: { target: upBase.baseUrl + '/base', protocol: 'openai' },
                long: { target: upLong.baseUrl, protocol: 'openai' },
                plain: { target: upPlain.baseUrl, protocol: 'openai' },
            },
            endpoints: [
                // 端点按配置顺序首个命中:/q 在前,故 /q/long 被 /q 遮蔽
                { path: '/q', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'base' },
                { path: '/q/long', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'long' },
                { path: '/plain', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'plain' },
                { path: '/conv', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'plain' },
            ],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        for (const u of [upBase, upLong, upPlain]) if (u) await u.close();
    });

    it('端点前缀匹配按配置顺序首个命中(不是最长匹配),前缀被剥离后拼上后端 basePath', async () => {
        const res = await rawRequest(svc.port, {
            urlPath: '/q/long/thing',
            headers: { 'content-type': 'application/json', 'content-length': '2' },
            body: '{}',
        });
        assert.equal(res.status, 200);
        assert.equal(upLong.records().length, 0, '/q/long 端点被前面的 /q 遮蔽,不应收到请求');
        const rec = upBase.records()[upBase.records().length - 1];
        assert.equal(rec.url, '/base/long/thing', '命中 /q(剥离 /q)+ 后端 basePath(/base)');
    });

    it('转发路径保留入站查询串', async () => {
        const res = await rawRequest(svc.port, {
            urlPath: '/plain/v1/x?a=1&b=2%20c',
            headers: { 'content-type': 'application/json', 'content-length': '2' },
            body: '{}',
        });
        assert.equal(res.status, 200);
        const rec = upPlain.records()[upPlain.records().length - 1];
        assert.equal(rec.url, '/v1/x?a=1&b=2%20c', '查询串原样带到上游');
    });

    it('出站 Host 只含主机名不含端口,hop-by-hop 头不入出站', async () => {
        const res = await rawRequest(svc.port, {
            urlPath: '/plain/v1/x',
            headers: {
                'content-type': 'application/json', 'content-length': '2',
                'connection': 'keep-alive', 'keep-alive': 'timeout=5',
                'proxy-authorization': 'Basic should-not-forward', 'proxy-authenticate': 'Basic should-not-forward',
                'te': 'trailers', 'upgrade': 'h2c',
            },
            body: '{}',
        });
        assert.equal(res.status, 200);
        const rec = upPlain.records()[upPlain.records().length - 1];
        assert.equal(rec.headers.host, '127.0.0.1', '出站 Host 只有主机名,不带端口');
        // connection/keep-alive 由 Node 的出站 HTTP 客户端自己补,无法据此区分;
        // 其余 hop-by-hop 头若被转发就会出现在上游,故逐个断言其缺席
        for (const name of ['proxy-authorization', 'proxy-authenticate', 'te', 'upgrade']) {
            assert.equal(rec.headers[name], undefined, `hop-by-hop 头 ${name} 不应进入出站请求`);
        }
    });

    it('转换场景删除出站 Accept-Encoding,直连场景原样保留', async () => {
        await rawRequest(svc.port, {
            urlPath: '/plain/v1/x',
            headers: { 'content-type': 'application/json', 'content-length': '2', 'accept-encoding': 'gzip, deflate' },
            body: '{}',
        });
        let rec = upPlain.records()[upPlain.records().length - 1];
        assert.equal(rec.headers['accept-encoding'], 'gzip, deflate', '直连场景保留客户端 Accept-Encoding');

        await rawRequest(svc.port, {
            urlPath: '/conv/v1/messages',
            headers: { 'content-type': 'application/json', 'content-length': '2', 'accept-encoding': 'gzip, deflate' },
            body: '{}',
        });
        rec = upPlain.records()[upPlain.records().length - 1];
        assert.equal(rec.headers['accept-encoding'], undefined, '协议转换场景删除 Accept-Encoding(响应体会被重新序列化)');
    });
});

// ===========================================================================
// 6. 大响应体往返:上游 1MB+ 响应完整送达
// ===========================================================================
describe('代理转发主链路 · 大响应体往返(不被中间层截断)', () => {
    // 1.2MB 的确定性正文(客户端与上游两侧都能独立算出同一份)
    const BIG_BODY = JSON.stringify({ model: 'upstream-model', blob: 'x'.repeat(1200 * 1024) });
    // SSE 形态大流(~1.2MB,确定性):供「快路径 + 开抓包 tee」用例,与 JSON 大响应同量级
    const sseChunk = () => 'data: ' + JSON.stringify({
        id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'upstream-model',
        choices: [{ index: 0, delta: { content: 'x'.repeat(1000) }, finish_reason: null }],
    }) + '\n\n';
    const BIG_SSE = Array.from({ length: 1100 }, sseChunk).join('') + 'data: [DONE]\n\n';
    // 抓包 body 截断上限取小值:大流远超上限,tee 快速收满进入「只计数不存内容」状态
    const CAP_MAX = 1024;
    const tmpCap = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-cap-big-'));
    const capDir = path.join(tmpCap, 'impersonator'); // 尾段恰为 impersonator → 专属目录,落盘路径可预期
    let mock, svc;

    // 抓包落盘文件(日期段与被测服务同 TZ 对齐;窗口每开关一轮滚动一个 seq)
    const capFile = (seq) => path.join(capDir, `capture-${captureMod.dayStr()}-${String(seq).padStart(3, '0')}.zst`);

    const readZst = (p) => new Promise((resolve, reject) => {
        const chunks = [];
        fs.createReadStream(p).pipe(zlib.createZstdDecompress())
            .on('data', c => chunks.push(c))
            .on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
            .on('error', reject);
    });

    before(async () => {
        mock = await h.startMockUpstream([
            { method: 'POST', path: '/v1/big', status: 200, body: BIG_BODY },
            { method: 'POST', path: '/v1/big-sse', status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: BIG_SSE },
        ]);
        svc = await h.startService({
            portBase: PORT_F,
            backends: { mock: { target: mock.baseUrl, protocol: 'openai' } },
            endpoints: [{ path: '/plain', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'mock' }],
            env: {
                ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS,
                CAPTURE_DIR: capDir,                 // 抓包能力就绪(窗口默认关:首用例零影响)
                CAPTURE_MAX_BODY: String(CAP_MAX),
            },
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        fs.rmSync(tmpCap, { recursive: true, force: true });
    });

    it('上游 1MB+ 响应经代理完整送达客户端(逐字节一致)', async () => {
        const before = mock.requests().length;
        const res = await fetch(`${svc.baseUrl}/plain/v1/big`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"m"}',
        });
        const text = await res.text();
        assert.equal(res.status, 200);
        assert.equal(mock.requests().length, before + 1);
        assert.equal(Buffer.byteLength(text), Buffer.byteLength(BIG_BODY), '响应字节数与上游一致(未被截断)');
        assert.equal(text, BIG_BODY, '响应正文与上游逐字节一致');
        assert.ok(text.length > 1024 * 1024, '用例确实覆盖了 1MB 以上的大响应体');
    });

    it('快路径大流不反压:开抓包 tee 收满上限后客户端仍完整收完全部字节', async () => {
        // 开抓包窗口(login + sudo + POST /_admin/api/capture)
        const admin = await h.login(svc.baseUrl, PASSWORD);
        const sudo = await h.sudo(svc.baseUrl, SUDO_PASS);
        const capPost = (pathname, body) => fetch(`${svc.baseUrl}${pathname}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${admin}; ${sudo}` },
            body: JSON.stringify(body),
        });
        const rOn = await capPost('/_admin/api/capture', { durationMin: 1 });
        assert.equal(rOn.status, 200, '提权后开启抓包应 200');

        // 快路径打 SSE 大流:总量 ~1.2MB 远超 tee 上限 CAP_MAX=1024
        const before = mock.requests().length;
        const res = await fetch(`${svc.baseUrl}/plain/v1/big-sse`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"m"}',
        });
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.equal(mock.requests().length, before + 1);
        assert.equal(Buffer.byteLength(text), Buffer.byteLength(BIG_SSE), '客户端收到的字节数与上游一致(tee 收满不得反压主链路)');
        assert.equal(text, BIG_SSE, 'SSE 正文与上游逐字节一致');

        // 停窗(排空写队列)→ 落盘稳定 → 读记录:截断口径与 CAPTURE_MAX_BODY 一致
        const rOff = await capPost('/_admin/api/capture', { enabled: false });
        assert.equal(rOff.status, 200);
        const file = capFile(1);
        await h.waitFor(() => { assert.ok(fs.existsSync(file), '抓包文件未落盘'); }, 5000, '抓包文件出现');
        await h.waitFor(async () => {
            const size = fs.statSync(file).size;
            assert.ok(size > 0, '抓包文件应为非空');
            await new Promise(r => setTimeout(r, 200));
            assert.equal(fs.statSync(file).size, size, '文件字节数应稳定(写队列已排空)');
        }, 5000, '抓包文件稳定');
        const recs = (await readZst(file)).split('\n').filter(Boolean).map(l => JSON.parse(l));
        const rec = recs.find(r => r.path === '/plain/v1/big-sse');
        assert.ok(rec, '应存在大流 SSE 的抓包记录');
        assert.equal(rec.stream, true, '大流响应按流式记录');
        assert.equal(rec.responseBodyTruncated, true, `线上字节远超 CAPTURE_MAX_BODY=${CAP_MAX} 应标记截断`);
        assert.equal(Buffer.byteLength(rec.responseBody), CAP_MAX, '抓包响应体恰截断于 CAPTURE_MAX_BODY 字节(无编码即解码后口径)');
    });
});

// ===========================================================================
// 7. responseModel=requested:响应模型名改写
// ===========================================================================
describe('代理转发主链路 · responseModel=requested 响应模型名改写', () => {
    const OPENAI_SSE = [
        'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'upstream-model', choices: [{ index: 0, delta: { content: 'he' }, finish_reason: null }] }) + '\n\n',
        'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'upstream-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n',
        'data: [DONE]\n\n',
    ].join('');
    let mock, svc;

    before(async () => {
        mock = await h.startMockUpstream([
            { method: 'POST', path: '/v1/json', status: 200, body: { id: 'x', model: 'upstream-model', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } } },
            { method: 'POST', path: '/v1/sse', status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: OPENAI_SSE },
        ]);
        svc = await h.startService({
            portBase: PORT_G,
            backends: { mock: { target: mock.baseUrl, protocol: 'openai' } },
            endpoints: [
                { path: '/rewrite', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'mock', responseModel: 'requested' },
                { path: '/plain', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'mock' },
            ],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('非流式:响应顶层 model 改写为客户端请求名,content-length 按改写后正文重算', async () => {
        const res = await fetch(`${svc.baseUrl}/rewrite/v1/json`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"client-model"}',
        });
        const text = await res.text();
        assert.equal(res.status, 200);
        const body = JSON.parse(text);
        assert.equal(body.model, 'client-model', '响应模型名改写回客户端请求名');
        assert.equal(body.choices[0].message.content, 'hi', '其余字段原样保留');
        assert.equal(res.headers.get('content-length'), String(Buffer.byteLength(text)), 'content-length 与改写后正文一致');
        assert.notEqual(res.headers.get('content-length'), String(Buffer.byteLength(JSON.stringify({
            id: 'x', model: 'upstream-model', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 },
        }))), 'content-length 不应等于上游原始正文长度');
    });

    it('流式:每条 data 行的顶层 model 被改写,流式直通不缓冲', async () => {
        const res = await fetch(`${svc.baseUrl}/rewrite/v1/sse`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"client-model"}',
        });
        const text = await res.text();
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'text/event-stream');
        const dataLines = text.split('\n').filter(l => l.startsWith('data: '));
        assert.ok(dataLines.length >= 2, 'SSE 行数不少');
        for (const line of dataLines) {
            const payload = line.slice('data: '.length).trim();
            if (payload === '[DONE]') continue;
            assert.equal(JSON.parse(payload).model, 'client-model', '每条 data 行的顶层 model 都被改写');
        }
        assert.ok(!text.includes('upstream-model'), '上游模型名不应残留在客户端可见的流里');
    });
});
