// mapping-protocol-override-integration.test.js
// 映射级 target_protocol 覆盖 + 映射缺 target_backend 回退 default_backend 的端到端集成测试
//
// 覆盖:
//   1. 映射未配 target_protocol 且缺 target_backend → 回退 default_backend,走 chat 转换;
//   2. 映射 target_protocol=responses 且缺 target_backend → 回退 default_backend,译成 Responses;
//   3. 映射 target_protocol=anthropic → 不转换,原样直传 /v1/messages;
//   4. 映射切后端(up2,protocol=openai)+ target_protocol=responses → 映射级覆盖胜出;
//   5. 端点无 default_backend 且映射缺 target_backend → 仍 502 Backend not configured(回退不兜底此类);
//   6. needsBody 映射盲钉:defaultConverts=false(anthropic 后端)但带 target_protocol 映射仍由
//      hasMappings 兜住 needsBody 并触发转换;同端点未命中覆盖映射时按 anthropic 后端原样直传。
//
// 怎么跑(确切命令):
//   TZ=Asia/Shanghai bun test tests/integration/mapping-protocol-override-integration.test.js
//
// 端口隔离:本文件使用 29699 起的端口段(与 capture-api 测试顺序复用;bun test 逐文件串行跑)。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/mock-harness');
const PORT_BASE = 29699;

const CHAT_OK = { id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'up-chat-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
const RESP_OK = { id: 'resp_1', object: 'response', model: 'up-resp-model', status: 'completed',
    output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
const NATIVE_OK = { id: 'msg_native', type: 'message', role: 'assistant', model: 'native-model',
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 } };

const anth = (model) => ({ model, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });

describe('映射级 target_protocol 覆盖 + target_backend 回退', () => {
    let mock, svc;

    before(async () => {
        mock = await h.startMockUpstream([
            { method: 'POST', pathPrefix: '/v1/chat/completions', body: CHAT_OK },
            { method: 'POST', pathPrefix: '/v1/responses', body: RESP_OK },
            { method: 'POST', pathPrefix: '/v1/messages', body: NATIVE_OK },
        ]);
        svc = await h.startService({
            mock, portBase: PORT_BASE, label: 'mapping-protocol-override',
            backends: {
                up: { target: mock.baseUrl, protocol: 'openai' },
                up2: { target: mock.baseUrl, protocol: 'openai' },
                anth: { target: mock.baseUrl, protocol: 'anthropic' },
            },
            endpoints: [{
                // 无 default_backend + 映射缺 target_backend:仍应 502(修复回退不兜底此类)
                // 须排在 /ep 之前:端点匹配按 pathname.startsWith(ep.path),/ep 会遮蔽 /ep-nodef
                path: '/ep-nodef', protocol: 'anthropic-compat', stripPathPrefix: true,
                mappings: [{ pattern: '^ghost-' }],
            }, {
                path: '/ep', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'up',
                mappings: [
                    { pattern: '^chat-', target_model: 'up-chat-model' },
                    { pattern: '^resp-', target_protocol: 'responses' },
                    { pattern: '^native-', target_protocol: 'anthropic' },
                    { pattern: '^switch-', target_backend: 'up2', target_protocol: 'responses' },
                ],
            }, {
                // anthropic 后端:defaultConverts(映射盲)=false,但带 target_protocol 映射的端点
                // 必有 mappings → needsBody 由 hasMappings 兜住,映射覆盖仍触发转换
                path: '/xanth', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'anth',
                mappings: [{ pattern: '^toresp-', target_protocol: 'openai-responses' }],
            }],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    function post(model, basePath = '/ep') {
        return fetch(svc.baseUrl + basePath + '/v1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(anth(model)),
        });
    }

    function lastUpstream() {
        const rs = mock.requests();
        return rs[rs.length - 1];
    }

    it('未配 target_protocol 且缺 target_backend:回退 default_backend 走 chat 转换', async () => {
        mock.reset();
        const res = await post('chat-1');
        assert.equal(res.status, 200);
        const up = lastUpstream();
        assert.equal(up.path, '/v1/chat/completions');
        const sent = JSON.parse(up.body);
        assert.equal(sent.model, 'up-chat-model');
        assert.ok(Array.isArray(sent.messages), 'chat 转换请求体应有 messages');
        const client = await res.json();
        assert.equal(client.type, 'message', '客户端响应应为 Anthropic message');
    });

    it('target_protocol responses + 缺 target_backend:回退 default_backend 且译成 Responses', async () => {
        mock.reset();
        const res = await post('resp-1');
        assert.equal(res.status, 200);
        const up = lastUpstream();
        assert.equal(up.path, '/v1/responses');
        const sent = JSON.parse(up.body);
        assert.ok(Array.isArray(sent.input), 'Responses 转换请求体应有 input');
        assert.equal('messages' in sent, false, 'Responses 请求体不应带 messages');
    });

    it('target_protocol anthropic:不转换,原样直传', async () => {
        mock.reset();
        const res = await post('native-1');
        assert.equal(res.status, 200);
        const up = lastUpstream();
        assert.equal(up.path, '/v1/messages');
        const sent = JSON.parse(up.body);
        assert.equal(sent.model, 'native-1');
        assert.deepEqual(sent, anth('native-1'), '请求体应与客户端请求体深等(无转换)');
        const client = await res.json();
        assert.deepEqual(client, NATIVE_OK, '客户端响应体即上游 NATIVE_OK');
    });

    it('映射切后端 + target_protocol 覆盖仍生效', async () => {
        mock.reset();
        const res = await post('switch-1');
        assert.equal(res.status, 200);
        const up = lastUpstream();
        assert.equal(up.path, '/v1/responses');
        assert.equal(JSON.parse(up.body).model, 'switch-1', 'up2 的 protocol 是 openai,映射级 target_protocol 覆盖胜出');
    });

    it('无 default_backend 且映射缺 target_backend:仍 502 Backend not configured', async () => {
        mock.reset();
        const res = await post('ghost-1', '/ep-nodef');
        assert.equal(res.status, 502);
        const body = await res.json();
        assert.deepEqual(body, { error: 'Backend not configured' });
        assert.equal(mock.requests().length, 0, '502 应本地短路,不得转发上游');
    });

    it('needsBody 映射盲钉:defaultConverts=false 时映射覆盖仍经 hasMappings 触发转换', async () => {
        mock.reset();
        const res = await post('toresp-1', '/xanth');
        assert.equal(res.status, 200);
        const up = lastUpstream();
        assert.equal(up.path, '/v1/responses', '映射覆盖应触发 Responses 转换(needsBody 由 hasMappings 兜住)');
        const sent = JSON.parse(up.body);
        assert.ok(Array.isArray(sent.input), 'Responses 转换请求体应有 input');
        await res.text();
    });

    it('同端点未命中覆盖映射:anthropic 后端不转换,原样直传 /v1/messages', async () => {
        mock.reset();
        const res = await post('plain-1', '/xanth');
        assert.equal(res.status, 200);
        const up = lastUpstream();
        assert.equal(up.path, '/v1/messages', 'anthropic 后端不转换,路径不改写');
        const sent = JSON.parse(up.body);
        assert.equal(sent.model, 'plain-1');
        await res.text();
    });
});
