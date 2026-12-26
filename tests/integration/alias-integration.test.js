// alias-integration.test.js
// 端点别名路由委托(alias_target)端到端集成测试
//
// 覆盖:
//   1. 鉴权自治:别名用自己的 key,目标端点 key 敲别名 401,无 key 401;
//   2. 别名委托目标 mappings:target_model 改写生效,入口 path 剥离按别名;
//   3. 免鉴权别名:无 inbound 配置任何人可敲,委托 /alt 的映射;
//   4. 改指向:手改文件 + POST /_admin/api/endpoints/reload 即时生效;坏别名配置 reload 500 保旧;
//      改指向成功时输出别名指向变更审计日志;
//   5. PUT 保存链:等价默认放行、实质覆盖 400 保旧、经 PUT 切换指向生效;
//   6. 高峰窗口共享:别名请求被目标窗口 429;按目标绑定键 once 赦免后经别名放行;
//   7. 抓包:endpoint=入口 path,resolvedAliasTarget=目标 path;X-Capture-Endpoint-Protocol 取目标协议;
//   8. 日志观测字段取入口鉴权状态(/keyed 入口有鉴权不记 Token;/gate 入口无鉴权记 Token);
//   9. 别名 + 映射协议覆盖叠加:经 /danth 访问命中 /anth 的 target_protocol 映射转 Responses。
//
// 怎么跑(确切命令):
//   TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/alias-integration.test.js
//
// 端口隔离:本文件独占 29399 起的端口段(bun test 逐文件串行跑,各文件独占一段,端口互不踩)。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('../helpers/mock-harness');
const peakMod = require('../../src/peak');

const PASSWORD = 'alias-admin-pass';
const SUDO_PASS = 'alias-sudo-pass';
const CHAT_OK = {
    id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'up-chat-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};
const RESP_OK = {
    id: 'resp_1', object: 'response', model: 'up-resp-model', status: 'completed',
    output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
};

// 初始端点集:path 两两无前缀关系(首中匹配语义下不许有遮蔽;勿改成 /door2 这类)
const initialEndpoints = () => [
    {
        path: '/real', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up',
        inboundApiKey: 'real-key-12345678',
        mappings: [{ pattern: '^m-', target_backend: 'up', target_model: 'rewritten-real' }],
    },
    {
        path: '/alt', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up',
        mappings: [{ pattern: '^m-', target_backend: 'up', target_model: 'rewritten-alt' }],
    },
    { path: '/door', alias_target: '/real', stripPathPrefix: true, inboundApiKey: 'door-key-12345678' },
    { path: '/gate', alias_target: '/alt', stripPathPrefix: true },
    // 别名有鉴权、目标无鉴权:用于区分日志 Token 判定取入口还是目标(/alt 无 inbound)
    { path: '/keyed', alias_target: '/alt', stripPathPrefix: true, inboundApiKey: 'door-key-12345678' },
    {
        path: '/anth', protocol: 'anthropic-compat', stripPathPrefix: true, default_backend: 'up',
        inboundApiKey: 'real-key-12345678',
        mappings: [{ pattern: '^resp-', target_protocol: 'openai-responses' }],
    },
    { path: '/danth', alias_target: '/anth', stripPathPrefix: true, inboundApiKey: 'door-key-12345678' },
    {
        path: '/pkh', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up',
        peak: { tz: 'UTC', spillMin: 0, windows: [{ start: '00:00', end: '12:00' }, { start: '12:00', end: '00:00' }] },
    },
    { path: '/dpkh', alias_target: '/pkh', stripPathPrefix: true },
];

describe('端点别名路由委托', () => {
    let tmp, epFile, capDir, mock, svc;
    let ck; // { admin, sudo, both }

    const writeEndpoints = (endpoints) => fs.writeFileSync(epFile,
        JSON.stringify({ endpoints, backendPeaks: {} }, null, 2));

    const adminFetch = (method, p, body) => fetch(svc.baseUrl + p, {
        method,
        headers: {
            'Content-Type': 'application/json',
            Cookie: ck.both,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });

    const post = (p, model, headers = {}) => fetch(svc.baseUrl + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ model }),
    });

    const lastUpstream = () => {
        const rs = mock.requests();
        return rs[rs.length - 1];
    };

    const getStream = async () => {
        const r = await adminFetch('GET', '/_admin/api/capture/stream?since=0');
        assert.equal(r.status, 200);
        return r.json();
    };

    before(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-alias-'));
        epFile = path.join(tmp, 'endpoints.json');
        capDir = path.join(tmp, 'capture');
        fs.mkdirSync(capDir, { recursive: true, mode: 0o700 });
        writeEndpoints(initialEndpoints());

        mock = await h.startMockUpstream([
            { method: 'POST', pathPrefix: '/v1/chat/completions', body: CHAT_OK },
            { method: 'POST', pathPrefix: '/v1/responses', body: RESP_OK },
        ]);
        svc = await h.startService({
            mock, portBase: 29399, label: 'alias-integration',
            backends: { up: { target: mock.baseUrl, protocol: 'openai' } },
            env: {
                ENDPOINTS_FILE: epFile,
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
                CAPTURE_DIR: capDir,
            },
        });
        ck = {
            admin: await h.login(svc.baseUrl, PASSWORD),
            sudo: await h.sudo(svc.baseUrl, SUDO_PASS),
        };
        ck.both = `${ck.admin}; ${ck.sudo}`;
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('鉴权自治:别名用自己的 key,目标端点 key 敲别名 401,无 key 401', async () => {
        mock.reset();
        const ok = await post('/door/v1/chat/completions', 'm-1', { 'x-api-key': 'door-key-12345678' });
        assert.equal(ok.status, 200);
        await ok.text();

        const wrongKey = await post('/door/v1/chat/completions', 'm-1', { 'x-api-key': 'real-key-12345678' });
        assert.equal(wrongKey.status, 401, '目标端点的 key 敲别名应 401(别名鉴权自治)');
        await wrongKey.text();

        const noKey = await post('/door/v1/chat/completions', 'm-1');
        assert.equal(noKey.status, 401, '无 key 敲别名应 401');
        await noKey.text();
    });

    it('别名委托目标 mappings:target_model 改写生效(入口 path 剥离按别名)', async () => {
        mock.reset();
        const res = await post('/door/v1/chat/completions', 'm-1', { 'x-api-key': 'door-key-12345678' });
        assert.equal(res.status, 200);
        await res.text();
        const up = lastUpstream();
        assert.equal(up.path, '/v1/chat/completions', '上游路径应按别名 /door 剥离前缀');
        assert.equal(JSON.parse(up.body).model, 'rewritten-real', '应命中目标 /real 的映射 target_model');
    });

    it('免鉴权别名:无 inbound 配置任何人可敲,委托 /alt 的映射', async () => {
        mock.reset();
        const res = await post('/gate/v1/chat/completions', 'm-1');
        assert.equal(res.status, 200);
        await res.text();
        const up = lastUpstream();
        assert.equal(up.path, '/v1/chat/completions', '上游路径应按别名 /gate 剥离前缀');
        assert.equal(JSON.parse(up.body).model, 'rewritten-alt', '应命中目标 /alt 的映射 target_model');
    });

    it('改指向:手改文件 + POST /_admin/api/endpoints/reload 即时生效;坏别名配置 reload 500 保旧', async () => {
        // 改指向 /alt
        writeEndpoints(initialEndpoints().map(ep =>
            ep.path === '/door' ? { ...ep, alias_target: '/alt' } : ep));
        let r = await adminFetch('POST', '/_admin/api/endpoints/reload');
        assert.equal(r.status, 200);
        await r.text();
        await h.waitFor(() => {
            if (!svc.stdout().includes('别名指向变更: /door /real -> /alt')) throw new Error('尚无别名指向变更日志');
        }, 5000, '别名指向变更审计日志(/door /real -> /alt)');
        let p = await post('/door/v1/chat/completions', 'm-1', { 'x-api-key': 'door-key-12345678' });
        assert.equal(p.status, 200);
        await p.text();
        assert.equal(JSON.parse(lastUpstream().body).model, 'rewritten-alt', 'reload 后应即时按新指向委托');

        // 坏别名配置:reload 500 且旧配置仍服务
        writeEndpoints(initialEndpoints().map(ep =>
            ep.path === '/door' ? { ...ep, alias_target: '/nope' } : ep));
        r = await adminFetch('POST', '/_admin/api/endpoints/reload');
        assert.equal(r.status, 500);
        const errBody = await r.json();
        assert.match(errBody.error, /未指向已存在的端点/);
        p = await post('/door/v1/chat/completions', 'm-1', { 'x-api-key': 'door-key-12345678' });
        assert.equal(p.status, 200);
        await p.text();
        assert.equal(JSON.parse(lastUpstream().body).model, 'rewritten-alt', 'reload 失败应保旧配置');

        // 改回 /real
        writeEndpoints(initialEndpoints());
        r = await adminFetch('POST', '/_admin/api/endpoints/reload');
        assert.equal(r.status, 200);
        await r.text();
        p = await post('/door/v1/chat/completions', 'm-1', { 'x-api-key': 'door-key-12345678' });
        assert.equal(p.status, 200);
        await p.text();
        assert.equal(JSON.parse(lastUpstream().body).model, 'rewritten-real');
        await h.waitFor(() => {
            if (!svc.stdout().includes('别名指向变更: /door /alt -> /real')) throw new Error('尚无别名指向变更日志(回 /real)');
        }, 5000, '别名指向变更审计日志(/door /alt -> /real)');
    });

    it('日志观测:Token 记录判定取入口鉴权状态', async () => {
        mock.reset();
        const gateBefore = svc.stdout().split('\n').filter(l => l.includes('入口: /gate')).length;
        const keyed = await post('/keyed/v1/chat/completions', 'm-1', { 'x-api-key': 'door-key-12345678' });
        assert.equal(keyed.status, 200);
        await keyed.text();
        const gate = await post('/gate/v1/chat/completions', 'm-1', { authorization: 'Bearer some-token-123456' });
        assert.equal(gate.status, 200);
        await gate.text();
        let keyedLine = null, gateLine = null;
        await h.waitFor(() => {
            const lines = svc.stdout().split('\n');
            keyedLine = lines.find(l => l.includes('入口: /keyed') && l.includes('模型映射:')) || null;
            const gateLines = lines.filter(l => l.includes('入口: /gate') && l.includes('模型映射:'));
            gateLine = gateLines.length > gateBefore ? gateLines[gateLines.length - 1] : null;
            if (!keyedLine || !gateLine) throw new Error('模型映射日志尚未出现');
        }, 10000, '/keyed 与 /gate 模型映射日志');
        assert.ok(!keyedLine.includes('Token:'), '入口有鉴权不应记 Token（若误用目标 /alt 的无鉴权状态会记 Token）');
        assert.ok(gateLine.includes('Token:'), '入口无鉴权应记 Token');
    });

    it('别名 + 映射协议覆盖叠加:经 /danth 命中 /anth 的 target_protocol 映射转 Responses', async () => {
        mock.reset();
        const res = await fetch(`${svc.baseUrl}/danth/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-api-key': 'door-key-12345678' },
            body: JSON.stringify({ model: 'resp-1', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(res.status, 200);
        await res.text();
        const up = lastUpstream();
        assert.equal(up.path, '/v1/responses', '目标 /anth 的映射覆盖应把 /messages 转 /responses');
        const sent = JSON.parse(up.body);
        assert.ok(Array.isArray(sent.input), 'Responses 转换请求体应有 input');
        assert.equal(sent.model, 'resp-1', '无 target_model 应保留原名');
    });

    it('PUT 保存链:等价默认放行、实质覆盖 400 保旧、经 PUT 切换指向生效', async () => {
        const readFileEps = () => JSON.parse(fs.readFileSync(epFile, 'utf8')).endpoints;
        const doorRow = (target, extra = {}) => ({
            path: '/door', alias_target: target, stripPathPrefix: true,
            inboundApiKey: 'door-key-12345678',
            protocol: 'passthrough', mappings: [], default_backend: null,
            responseModel: 'upstream', peak: null, maxRetryAfter: null,
            ...extra,
        });
        const withDoor = (row) => readFileEps().map(ep => (ep.path === '/door' ? row : ep));
        const put = async (endpoints) => {
            const cfgRes = await adminFetch('GET', '/_admin/api/config');
            assert.equal(cfgRes.status, 200);
            const { rev } = await cfgRes.json();
            const r = await adminFetch('PUT', '/_admin/api/endpoints', { rev, endpoints, backendPeaks: {} });
            const text = await r.text();
            return { status: r.status, body: text ? JSON.parse(text) : null };
        };

        // 带等价默认的全字段形态放行;PUT 切指向 /alt 生效
        let r = await put(withDoor(doorRow('/alt')));
        assert.equal(r.status, 200);
        let p = await post('/door/v1/chat/completions', 'm-1', { 'x-api-key': 'door-key-12345678' });
        assert.equal(p.status, 200);
        await p.text();
        assert.equal(JSON.parse(lastUpstream().body).model, 'rewritten-alt', 'PUT 切换指向应生效');

        // 实质覆盖继承类字段 → 400 且配置未变
        r = await put(withDoor(doorRow('/alt', { protocol: 'anthropic-compat' })));
        assert.equal(r.status, 400);
        assert.match(r.body.error, /不得声明继承类字段/);
        p = await post('/door/v1/chat/completions', 'm-1', { 'x-api-key': 'door-key-12345678' });
        assert.equal(p.status, 200);
        await p.text();
        assert.equal(JSON.parse(lastUpstream().body).model, 'rewritten-alt', '400 后配置应未变');

        // PUT 还原指向 /real
        r = await put(withDoor(doorRow('/real')));
        assert.equal(r.status, 200);
        p = await post('/door/v1/chat/completions', 'm-1', { 'x-api-key': 'door-key-12345678' });
        assert.equal(p.status, 200);
        await p.text();
        assert.equal(JSON.parse(lastUpstream().body).model, 'rewritten-real');
    });

    it('高峰窗口共享:别名请求被目标窗口 429;按目标绑定键 once 赦免后经别名放行', async () => {
        let r = await post('/pkh/v1/chat/completions', 'gpt-4');
        assert.equal(r.status, 429, '直连目标端点应被自身窗口 429');
        await r.text();
        r = await post('/dpkh/v1/chat/completions', 'gpt-4');
        assert.equal(r.status, 429, '经别名应被目标端点窗口 429');
        await r.text();

        const key = peakMod.bindingKey('endpoint', '/pkh');
        r = await adminFetch('POST', '/_admin/api/peak/exempt', { level: 'endpoint', key, mode: 'once' });
        assert.equal(r.status, 200);
        await r.text();

        r = await post('/dpkh/v1/chat/completions', 'gpt-4');
        assert.equal(r.status, 200, '按目标绑定键 once 赦免后经别名应放行');
        await r.text();

        r = await adminFetch('POST', '/_admin/api/peak/revoke', { level: 'endpoint', key });
        assert.equal(r.status, 200);
        await r.text();

        r = await post('/dpkh/v1/chat/completions', 'gpt-4');
        assert.equal(r.status, 429, '撤销赦免后经别名应再次 429');
        await r.text();
    });

    it('抓包:endpoint=入口 path,resolvedAliasTarget=目标 path;X-Capture-Endpoint-Protocol 取目标协议', async () => {
        let r = await adminFetch('POST', '/_admin/api/capture', { durationMin: 5 });
        assert.equal(r.status, 200);
        await r.text();
        // 先轮一次 stream 撑开内存缓冲惰性填充窗口(否则记录在 pushMem 时被丢弃)
        await getStream();

        const anthropicBody = { model: 'claude-x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
        const viaAlias = await fetch(`${svc.baseUrl}/danth/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-api-key': 'door-key-12345678' },
            body: JSON.stringify(anthropicBody),
        });
        assert.equal(viaAlias.status, 200);
        await viaAlias.text();

        let entry = null;
        await h.waitFor(async () => {
            const st = await getStream();
            entry = st.entries.find(e => e.endpoint === '/danth');
            if (!entry) throw new Error('尚无 /danth 抓包条目');
        }, 10000, '/danth 抓包条目进入内存缓冲');
        assert.equal(entry.resolvedAliasTarget, '/anth', '流式元数据应含 resolvedAliasTarget');

        let d = await adminFetch('GET', `/_admin/api/capture/detail?id=${entry.id}`);
        assert.equal(d.status, 200);
        let rec = await d.json();
        assert.equal(rec.endpoint, '/danth');
        assert.equal(rec.resolvedAliasTarget, '/anth');

        const bodyRes = await adminFetch('GET', `/_admin/api/capture/body?id=${entry.id}&side=request`);
        assert.equal(bodyRes.status, 200);
        assert.equal(bodyRes.headers.get('x-capture-endpoint-protocol'), 'anthropic-compat',
            'X-Capture-Endpoint-Protocol 应取别名目标的入站协议');
        await bodyRes.text();

        // 直连 /anth:resolvedAliasTarget 为 null
        const direct = await fetch(`${svc.baseUrl}/anth/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-api-key': 'real-key-12345678' },
            body: JSON.stringify(anthropicBody),
        });
        assert.equal(direct.status, 200);
        await direct.text();

        let directEntry = null;
        await h.waitFor(async () => {
            const st = await getStream();
            directEntry = st.entries.find(e => e.endpoint === '/anth');
            if (!directEntry) throw new Error('尚无 /anth 抓包条目');
        }, 10000, '/anth 抓包条目进入内存缓冲');

        d = await adminFetch('GET', `/_admin/api/capture/detail?id=${directEntry.id}`);
        assert.equal(d.status, 200);
        rec = await d.json();
        assert.equal(rec.endpoint, '/anth');
        assert.equal(rec.resolvedAliasTarget, null, '直连端点 resolvedAliasTarget 应为 null');

        r = await adminFetch('POST', '/_admin/api/capture', { enabled: false });
        assert.equal(r.status, 200);
        await r.text();
    });
});
