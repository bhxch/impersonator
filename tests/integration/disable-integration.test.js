// disable-integration.test.js
// 端点与映射禁用（disabled）端到端集成测试
//
// 覆盖：禁用端点 404 Endpoint disabled 不向后匹配；鉴权先于禁用判定；禁用映射跳过与
// default_backend 兜底；全映射禁用等价无 mappings（快路径透传）；别名自身/目标禁用；
// Playground 与高峰绑定禁用口径；reload/PUT/审计日志。
//
// 怎么跑（确切命令）：
//   TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/disable-integration.test.js
//
// 端口隔离：本文件独占 29899 起的端口段（bun test 逐文件串行跑，各文件独占一段）。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('../helpers/mock-harness');
const peakMod = require('../../src/peak');

const PASSWORD = 'disable-admin-pass';
const SUDO_PASS = 'disable-sudo-pass';
const CHAT_OK = {
    id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'up-chat-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

const PEAK_ALL_DAY = { tz: 'UTC', spillMin: 0, windows: [
    { start: '00:00', end: '12:00' }, { start: '12:00', end: '00:00' },
] };

const initialEndpoints = () => [
    { path: '/off', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', disabled: true },
    { path: '/off/vip', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up' },
    { path: '/auth-off', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', disabled: true, inboundApiKey: 'off-key-12345678' },
    { path: '/on', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', mappings: [
        { pattern: '^gone$', target_backend: 'up', target_model: 'never', disabled: true, peak: PEAK_ALL_DAY },
        { pattern: '^m-1', target_backend: 'up', target_model: 'first', disabled: true },
        { pattern: '^m-', target_backend: 'up', target_model: 'second' },
    ] },
    { path: '/door-off', alias_target: '/on', stripPathPrefix: true, disabled: true },
    { path: '/blocked', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', disabled: true },
    { path: '/via', alias_target: '/blocked', stripPathPrefix: true },
    { path: '/alloff', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', mappings: [
        { pattern: '^x', target_backend: 'up', target_model: 'never', disabled: true },
    ] },
    { path: '/peak-off', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', disabled: true,
      peak: PEAK_ALL_DAY, mappings: [{ pattern: '^p', target_backend: 'up', peak: PEAK_ALL_DAY }] },
    { path: '/peak-live', protocol: 'passthrough', stripPathPrefix: true, default_backend: 'up', peak: PEAK_ALL_DAY },
];

describe('端点与映射禁用', () => {
    let tmp, epFile, mock, svc, ck;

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

    const cfgJson = async () => (await adminFetch('GET', '/_admin/api/config')).json();
    const reload = async () => {
        const r = await adminFetch('POST', '/_admin/api/endpoints/reload');
        assert.equal(r.status, 200);
        await r.text();
    };

    const post = (p, model, headers = {}) => fetch(svc.baseUrl + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ model }),
    });

    const lastUpstream = () => {
        const rs = mock.requests();
        return rs[rs.length - 1];
    };

    before(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-disable-'));
        epFile = path.join(tmp, 'endpoints.json');
        writeEndpoints(initialEndpoints());

        mock = await h.startMockUpstream([
            { method: 'POST', pathPrefix: '/v1/chat/completions', body: CHAT_OK },
        ]);
        svc = await h.startService({
            mock, portBase: 29899, label: 'disable-integration',
            backends: { up: { target: mock.baseUrl, protocol: 'openai' } },
            env: {
                ENDPOINTS_FILE: epFile,
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
            },
        });
        const admin = await h.login(svc.baseUrl, PASSWORD);
        const sudo = await h.sudo(svc.baseUrl, SUDO_PASS);
        ck = { admin, sudo, both: `${admin}; ${sudo}` };
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('禁用端点 404 Endpoint disabled：不向后匹配前缀重叠端点、不打上游', async () => {
        mock.reset();
        const r = await post('/off/v1/chat/completions', 'm');
        assert.equal(r.status, 404);
        assert.deepEqual(await r.json(), { error: 'Endpoint disabled' });
        assert.equal(mock.requests().length, 0, '不得承接给 /off/vip 或打到上游');
    });

    it('鉴权先于禁用判定：无凭据 401，带正确凭据命中后 404 Endpoint disabled', async () => {
        mock.reset();
        const noKey = await post('/auth-off/v1/chat/completions', 'm');
        assert.equal(noKey.status, 401);
        await noKey.text();
        const ok = await post('/auth-off/v1/chat/completions', 'm', { 'x-api-key': 'off-key-12345678' });
        assert.equal(ok.status, 404);
        assert.deepEqual(await ok.json(), { error: 'Endpoint disabled' });
        assert.equal(mock.requests().length, 0);
    });

    it('禁用映射跳过：命中后续映射 / 全部不中兜底 default_backend；mapping 级 peak 不触发', async () => {
        mock.reset();
        const hit = await post('/on/v1/chat/completions', 'm-1-hit');
        assert.equal(hit.status, 200);
        await hit.text();
        assert.equal(JSON.parse(lastUpstream().body).model, 'second');
        const gone = await post('/on/v1/chat/completions', 'gone');
        assert.equal(gone.status, 200, '禁用映射的全天 peak 不得触发 429');
        await gone.text();
        assert.equal(JSON.parse(lastUpstream().body).model, 'gone', '禁用映射不改写模型名，回退 default_backend');
    });

    it('全映射禁用等价无 mappings：非法 JSON 走快路径透传上游（不 400）', async () => {
        mock.reset();
        const r = await fetch(svc.baseUrl + '/alloff/v1/chat/completions', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad',
        });
        assert.equal(r.status, 200);
        await r.text();
        assert.equal(lastUpstream().body, '{bad');
    });

    it('别名自身禁用与别名目标禁用均 404 Endpoint disabled', async () => {
        mock.reset();
        for (const p of ['/door-off', '/blocked', '/via']) {
            const r = await post(p + '/v1/chat/completions', 'm');
            assert.equal(r.status, 404, p);
            assert.deepEqual(await r.json(), { error: 'Endpoint disabled' }, p);
        }
        assert.equal(mock.requests().length, 0);
    });

    it('resolve：禁用端点/别名目标禁用返回 404 ENDPOINT_DISABLED；禁用映射按跳过结果渲染', async () => {
        const off = await adminFetch('POST', '/_admin/api/resolve', { endpointPath: '/blocked', model: 'x' });
        assert.equal(off.status, 404);
        assert.deepEqual(await off.json(), { error: 'ENDPOINT_DISABLED' });
        const via = await adminFetch('POST', '/_admin/api/resolve', { endpointPath: '/via', model: 'x' });
        assert.equal(via.status, 404);
        assert.deepEqual(await via.json(), { error: 'ENDPOINT_DISABLED' });
        const skipped = await adminFetch('POST', '/_admin/api/resolve', { endpointPath: '/on', model: 'gone' });
        assert.equal(skipped.status, 200);
        const sj = await skipped.json();
        assert.equal(sj.matched, false);
        assert.equal(sj.finalModel, 'gone');
        assert.equal(sj.targetBackendId, 'up');
        const hit = await adminFetch('POST', '/_admin/api/resolve', { endpointPath: '/on', model: 'm-1-hit' });
        assert.equal(hit.status, 200);
        const hj = await hit.json();
        assert.equal(hj.matched, true);
        assert.equal(hj.pattern, '^m-');
        assert.equal(hj.finalModel, 'second');
    });

    it('peak.bindings 不列禁用端点/映射；禁用绑定 once 赦免 404', async () => {
        const cfg = await (await adminFetch('GET', '/_admin/api/config')).json();
        const keys = cfg.peak.bindings.map(b => b.key);
        assert.ok(!keys.includes(peakMod.bindingKey('endpoint', '/peak-off')));
        assert.ok(!keys.includes(peakMod.bindingKey('mapping', '/peak-off', '^p')));
        assert.ok(!keys.includes(peakMod.bindingKey('mapping', '/on', '^gone$')));
        assert.ok(keys.includes(peakMod.bindingKey('endpoint', '/peak-live')));
        const ex = await adminFetch('POST', '/_admin/api/peak/exempt', {
            level: 'endpoint', key: peakMod.bindingKey('endpoint', '/peak-off'), mode: 'once',
        });
        assert.equal(ex.status, 404);
        assert.deepEqual(await ex.json(), { error: '未找到该绑定的高峰配置' });
    });

    it('reload API：文件改 disabled 即时生效并审计日志；非法类型 500 保旧', async () => {
        try {
            writeEndpoints(initialEndpoints().map(ep => ep.path === '/on' ? { ...ep, disabled: true } : ep));
            await reload();
            await h.waitFor(() => {
                if (!svc.stdout().includes('禁用状态变更: 端点 /on 启用->禁用')) throw new Error('尚无端点禁用审计日志');
            }, 5000, '端点禁用审计日志');
            const off = await post('/on/v1/chat/completions', 'm');
            assert.equal(off.status, 404);
            assert.deepEqual(await off.json(), { error: 'Endpoint disabled' });

            writeEndpoints(initialEndpoints().map(ep => ep.path === '/on'
                ? { ...ep, mappings: ep.mappings.map(m => m.pattern === '^m-1' ? { ...m, disabled: false } : m) } : ep));
            await reload();
            await h.waitFor(() => {
                if (!svc.stdout().includes('映射 /on :: ^m-1 禁用->启用')) throw new Error('尚无映射启用审计日志');
            }, 5000, '映射启用审计日志');
            const enabled = await post('/on/v1/chat/completions', 'm-1-hit');
            assert.equal(enabled.status, 200);
            await enabled.text();
            assert.equal(JSON.parse(lastUpstream().body).model, 'first', '启用后的映射生效');

            writeEndpoints(initialEndpoints().map(ep => ep.path === '/on' ? { ...ep, disabled: 'yes' } : ep));
            const bad = await adminFetch('POST', '/_admin/api/endpoints/reload');
            assert.equal(bad.status, 500);
            assert.match((await bad.json()).error, /端点 \[\/on\] disabled 须为布尔值/);
            const still = await post('/on/v1/chat/completions', 'm');
            assert.equal(still.status, 200, 'reload 失败保旧配置');
            await still.text();
        } finally {
            writeEndpoints(initialEndpoints());
            await reload();
        }
    });

    it('SIGHUP：文件改 disabled 即时生效', async () => {
        try {
            writeEndpoints(initialEndpoints().map(ep => ep.path === '/on' ? { ...ep, disabled: true } : ep));
            process.kill(svc.child.pid, 'SIGHUP');
            await h.waitFor(async () => {
                const r = await post('/on/v1/chat/completions', 'm');
                await r.text();
                if (r.status !== 404) throw new Error('status ' + r.status);
            }, 5000, 'SIGHUP 禁用生效');
        } finally {
            writeEndpoints(initialEndpoints());
            process.kill(svc.child.pid, 'SIGHUP');
            await h.waitFor(async () => {
                const r = await post('/on/v1/chat/completions', 'm');
                await r.text();
                if (r.status !== 200) throw new Error('status ' + r.status);
            }, 5000, 'SIGHUP 恢复');
        }
    });

    it('PUT 保存链：disabled 落盘、回显、生效并可逆', async () => {
        try {
            const cfg = await cfgJson();
            const eps = initialEndpoints().map(ep => ep.path === '/on' ? { ...ep, disabled: true } : ep);
            const put = await adminFetch('PUT', '/_admin/api/endpoints', { rev: cfg.rev, endpoints: eps, backendPeaks: {} });
            assert.equal(put.status, 200);
            await put.text();
            const cfg2 = await cfgJson();
            const on = cfg2.endpoints.find(e => e.path === '/on');
            assert.equal(on.disabled, true);
            assert.equal(on.mappings.find(m => m.pattern === '^gone$').disabled, true);
            const file = JSON.parse(fs.readFileSync(epFile, 'utf8'));
            assert.equal(file.endpoints.find(e => e.path === '/on').disabled, true, '落盘保留 disabled');
            const off = await post('/on/v1/chat/completions', 'm');
            assert.equal(off.status, 404);
            await off.text();
        } finally {
            const cfg = await cfgJson();
            const put = await adminFetch('PUT', '/_admin/api/endpoints', {
                rev: cfg.rev, endpoints: initialEndpoints(), backendPeaks: {},
            });
            assert.equal(put.status, 200);
            await put.text();
        }
    });

    it('禁用带 peak 的端点后：绑定消失且既有赦免被 liveKeys 清理，重新启用不恢复', async () => {
        const key = peakMod.bindingKey('endpoint', '/peak-live');
        const until = Date.now() + 60000;
        const ex = await adminFetch('POST', '/_admin/api/peak/exempt', { level: 'endpoint', key, mode: 'until', until });
        assert.equal(ex.status, 200);
        await ex.text();
        assert.ok((await cfgJson()).peak.bindings.find(b => b.key === key).exemptUntil > 0);
        try {
            writeEndpoints(initialEndpoints().map(ep => ep.path === '/peak-live' ? { ...ep, disabled: true } : ep));
            await reload();
            const cfgOff = await cfgJson(); // GET config 触发 liveKeys 惰性清理
            assert.ok(!cfgOff.peak.bindings.some(b => b.key === key), '禁用后绑定不列出');
            writeEndpoints(initialEndpoints());
            await reload();
            const cfgOn = await cfgJson();
            const back = cfgOn.peak.bindings.find(b => b.key === key);
            assert.ok(back, '重新启用后绑定恢复');
            assert.equal(back.exemptUntil, 0, '禁用期间赦免已被清理，不自动恢复');
        } finally {
            writeEndpoints(initialEndpoints());
            await reload();
        }
    });
});
