// mock 上游契约 Playwright e2e:钉住「浏览器层(管理台 UI + 代理转发链路) ↔ mock 上游」之间
// 看得见的约定。既有 spec 各管一段(admin-console 管配置 CRUD、admin-log 管日志渲染、
// admin-capture 管抓包详情、peak-gating 过高峰闸门),本文件专盯**契约**:UI 上预告的东西
// 必须与上游实际收到的东西逐字一致。
//
// 覆盖的契约面:
//   ① Playground 预览(徽标/文案) ≡ 上游实收(模型名/后端/请求体)
//   ② 出站请求头保留客户端**原始大小写**与认证方案前缀,Content-Length 按改写后 body 重算
//   ③ 入站凭据(authorization / x-api-key)原样抵达上游
//   ④ 上游错误状态码 / 大响应体 / SSE 事件流原样透传给客户端
//   ⑤ 协议转换部署:客户端 Anthropic 形态 ↔ 上游 OpenAI 形态(路径与凭据一并改写)
//   ⑥ 配置面(端点列表) ≡ 数据面(代理受理的路径),日志页/抓包页与上游实收一致
//
// 断言口径:UI 上一律断**看得见的**东西(徽标文案、卡片行、段标题、掩码后的值);
// 上游侧用 mock 的 /__requests 与 echo 回显做字节级对照。映射目标模型不写死——
// 一律从 Playground 预览或上游实收动态取,故不受前序 spec(admin-console 批量改名)影响。
const { test, expect, request } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const PROXY = `http://127.0.0.1:${creds.listenPort}`;
const MOCK = `http://127.0.0.1:${creds.mockPort}`;
const { loginAndSudo } = require('../helpers/ui');

let api; // node 侧 request context(打代理 / 打 mock 管理端点)

// 收尾:抓包窗口是服务端运行态(跨 spec 共享),本文件用例自开窗必须自停,
// 否则后续 spec 会看到「抓包开启」残留。用例中途失败时同样兜底。
test.afterEach(async ({ page }) => {
    try {
        await page.request.post('/_admin/api/capture', { data: { enabled: false } });
    } catch (e) { /* 收尾失败不影响用例结论 */ }
});

test.beforeAll(async () => {
    api = await request.newContext();
});

// 上游实收:按路径取 mock 侧收到的最后一条记录(mock /__requests)
async function lastUpstream(upstreamPath) {
    const seen = await (await api.get(`${MOCK}/__requests`)).json();
    return seen.entries.filter(r => r.path === upstreamPath).pop() || null;
}

// 出站 header 的**原始大小写**键名列表(rawHeaders 是扁平数组 [k,v,k,v...])
function rawKeys(entry) {
    const raw = (entry && entry.rawHeaders) || [];
    const out = [];
    for (let i = 0; i < raw.length; i += 2) out.push(raw[i]);
    return out;
}

// 按**精确**键名(含大小写)取值:大小写敏感——键名若被小写化,精确匹配即落空
function rawValue(entry, exactKey) {
    const raw = (entry && entry.rawHeaders) || [];
    const i = raw.findIndex(k => k === exactKey);
    return i < 0 ? null : raw[i + 1];
}

// ① Playground 预览 ≡ 上游实收:UI 预告的最终模型名/后端必须与上游收到的一致
test('Playground 预览与上游实收一致(映射命中:模型名/后端/路径/预置响应)', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#btn-playground').click();
    await expect(page.locator('#playground-modal')).toBeVisible();
    await page.locator('#pg-endpoint').selectOption('/mock/v1');
    await page.locator('#pg-model').fill('claude-contract-preview');
    await page.locator('#pg-resolve').click();

    // UI 预览:命中徽标 + 命中的 pattern + 协议徽标 + 最终模型名 + 目标后端(含上游地址)
    await expect(page.locator('#pg-match-badge')).toHaveText('映射命中');
    await expect(page.locator('#pg-pattern')).toContainText('^claude-');
    await expect(page.locator('#pg-proto-badge')).toHaveText('直连透传');
    const finalModel = (await page.locator('#pg-final-model').textContent()).trim();
    expect(finalModel, '最终模型名不得为空').not.toBe('');
    await expect(page.locator('#pg-backend')).toContainText('mock');
    await expect(page.locator('#pg-backend')).toContainText(`http://127.0.0.1:${creds.mockPort}`);

    // 实际转发:同一模型名打同一条端点 → 上游收到改写后的模型名,客户端收到 mock 预置响应
    const res = await api.post(`${PROXY}/mock/v1/chat`, {
        headers: { authorization: 'Bearer contract-preview-token', 'content-type': 'application/json' },
        data: { model: 'claude-contract-preview', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.status()).toBe(200);
    expect((await res.json()).answer).toBe('mock-预置响应'); // mock 规则预置值

    const hit = await lastUpstream('/mock/v1/chat');
    expect(hit, '上游须收到经代理转发的请求').toBeTruthy();
    expect(JSON.parse(hit.body).model, '上游实收模型名必须与 Playground 预览逐字一致').toBe(finalModel);
    expect(JSON.parse(hit.body).messages).toEqual([{ role: 'user', content: 'hi' }]);
});

// ①' 默认后端兜底:未命中映射时,UI 徽标与上游实收模型名都保持原样(不改写分支)
test('默认后端兜底:未命中映射时 UI 徽标翻兜底且上游收到原模型名', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#btn-playground').click();
    await page.locator('#pg-endpoint').selectOption('/mock/v1');
    await page.locator('#pg-model').fill('gpt-contract-unmapped');
    await page.locator('#pg-resolve').click();
    await expect(page.locator('#pg-match-badge')).toHaveText('默认后端兜底');
    await expect(page.locator('#pg-final-model')).toHaveText('gpt-contract-unmapped');

    const res = await api.post(`${PROXY}/mock/v1/chat`, {
        headers: { 'content-type': 'application/json' },
        data: { model: 'gpt-contract-unmapped', messages: [] },
    });
    expect(res.status()).toBe(200);
    const hit = await lastUpstream('/mock/v1/chat');
    expect(JSON.parse(hit.body).model, '未命中映射时上游须收到原模型名(不改写)').toBe('gpt-contract-unmapped');
});

// ② 出站请求头:原始大小写 + 认证方案前缀保留,Content-Length 按改写后 body 重算
test('出站请求头保留原始大小写与认证方案前缀,Content-Length 按改写后 body 重算', async () => {
    const clientBody = { model: 'claude-hdr-case-0123456789', messages: [] };
    const res = await api.post(`${PROXY}/mock/v1/contract-hdr`, {
        headers: { 'X-Mock-Trace': 'trace-abc', authorization: 'bearer lower-scheme-token' },
        data: clientBody,
    });
    expect(res.status()).toBe(200);

    const hit = await lastUpstream('/mock/v1/contract-hdr');
    expect(hit, '上游须收到转发请求').toBeTruthy();
    const keys = rawKeys(hit);
    expect(keys, '上游须收到原始大小写的 X-Mock-Trace').toContain('X-Mock-Trace');
    expect(keys, '自定义 header 名不得被小写化').not.toContain('x-mock-trace');
    expect(rawValue(hit, 'X-Mock-Trace')).toBe('trace-abc');
    // 认证方案前缀原样保留(不被规范化为 Bearer)
    const authKey = keys.find(k => k.toLowerCase() === 'authorization');
    expect(authKey, '上游须收到 authorization 头').toBeTruthy();
    expect(rawValue(hit, authKey)).toBe('bearer lower-scheme-token');
    // Content-Length 按**改写后** body 的字节数重算(模型名被改写 → 长度必变)
    const clKey = keys.find(k => k.toLowerCase() === 'content-length');
    expect(clKey, '上游须收到 content-length 头').toBeTruthy();
    const cl = Number(rawValue(hit, clKey));
    expect(cl, '出站 Content-Length 须等于改写后 body 的字节数').toBe(Buffer.byteLength(hit.body));
    expect(cl, '长度未随改写重算即回归').not.toBe(Buffer.byteLength(JSON.stringify(clientBody)));
});

// ③ 入站凭据原样抵达上游:authorization 与 x-api-key 双通道(mock echo 回显上游所见)
test('入站凭据原样抵达上游:authorization 与 x-api-key 双通道回显', async () => {
    const res = await api.post(`${PROXY}/mock/v1/contract-echo`, {
        headers: { authorization: 'Bearer contract-echo-token', 'x-api-key': 'contract-echo-key' },
        data: { model: 'claude-echo-case', messages: [] },
    });
    expect(res.status()).toBe(200);
    const echo = await res.json(); // mock 无规则命中 → echo 模式:回显上游收到的东西
    expect(echo.echo).toBe(true);
    expect(echo.path).toBe('/mock/v1/contract-echo');
    expect(echo.authorization, '入站 Authorization 须原样抵达上游').toBe('Bearer contract-echo-token');
    expect(echo.xApiKey, '入站 x-api-key 须原样抵达上游').toBe('contract-echo-key');
});

// ⑤ 协议转换部署:客户端发 Anthropic 形态,上游收 OpenAI 形态(路径与凭据一并改写)
test('协议转换部署:客户端 Anthropic 形态 ↔ 上游 OpenAI 形态(路径/凭据/请求体)', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#btn-playground').click();
    await page.locator('#pg-endpoint').selectOption('/mock/anthropic');
    await page.locator('#pg-model').fill('claude-anthropic-case');
    await page.locator('#pg-resolve').click();
    // UI 预告这一部署会做协议转换(徽标可见)
    await expect(page.locator('#pg-proto-badge')).toHaveText('Anthropic → OpenAI Chat 协议转换');
    const finalModel = (await page.locator('#pg-final-model').textContent()).trim();

    // 客户端发 Anthropic 形态
    const res = await api.post(`${PROXY}/mock/anthropic/v1/messages`, {
        headers: { 'x-api-key': 'contract-anthropic-key', 'content-type': 'application/json' },
        data: {
            model: 'claude-anthropic-case',
            max_tokens: 64,
            system: 'sys-prompt',
            messages: [{ role: 'user', content: 'hi' }],
        },
    });
    expect(res.status()).toBe(200);
    // 上游实收从 mock /__requests 核对:转换端点会把 echo 响应也转成 Anthropic message,
    // 客户端侧拿不到原始 echo 对象
    // 路径改写:Anthropic 的 /messages → OpenAI 的 /chat/completions
    const hit = await lastUpstream('/mock/anthropic/v1/chat/completions');
    expect(hit, '上游须收到改写后的 OpenAI 路径').toBeTruthy();
    // 上游收到的是 OpenAI 形态
    const upstreamBody = JSON.parse(hit.body);
    expect(upstreamBody.messages[0], 'Anthropic 的 system 须折进 OpenAI messages').toEqual({ role: 'system', content: 'sys-prompt' });
    expect(upstreamBody.messages[1]).toEqual({ role: 'user', content: 'hi' });
    expect(upstreamBody.max_tokens).toBe(64);
    expect(upstreamBody.system, '转换后不得残留 Anthropic 的 system 顶层字段').toBeUndefined();
    expect(upstreamBody.model, '转换后的模型名仍取映射结果').toBe(finalModel);
    // 凭据归一:x-api-key → Authorization: Bearer
    const keys = rawKeys(hit);
    const authKey = keys.find(k => k.toLowerCase() === 'authorization');
    expect(authKey, '上游须收到 authorization 头').toBeTruthy();
    expect(rawValue(hit, authKey)).toBe('Bearer contract-anthropic-key');
    expect(keys.some(k => k.toLowerCase() === 'x-api-key'), '转换后 x-api-key 不得再出现在上游请求里').toBe(false);
});

// ④ 上游 500 原样透传:状态码与错误体都不被代理改写
test('上游 500 原样透传:状态码与错误体逐字不改', async () => {
    const res = await api.post(`${PROXY}/mock/v1/__err`, {
        headers: { 'content-type': 'application/json' },
        data: { model: 'claude-err-case', messages: [] },
    });
    expect(res.status()).toBe(500);
    expect(res.headers()['content-type']).toContain('application/json');
    const body = await res.json();
    expect(body.error).toBe('mock-500-marker');
    expect(body.detail).toContain('上游故意返回 500');
    expect(await lastUpstream('/mock/v1/__err'), '上游须确实收到该请求(非本地短路)').toBeTruthy();
});

// 未配置端点:本地短路 404,上游零收到
test('未配置端点路径:404 且上游零收到(本地短路)', async () => {
    const res = await api.post(`${PROXY}/contract-unknown-path/chat`, {
        headers: { 'content-type': 'application/json' },
        data: { model: 'claude-unknown-case', messages: [] },
    });
    expect(res.status()).toBe(404);
    expect((await res.json()).error).toBe('Endpoint not found');
    const seen = await (await api.get(`${MOCK}/__requests`)).json();
    expect(seen.entries.filter(r => r.path === '/contract-unknown-path/chat')).toHaveLength(0);
});

// ④ 上游大响应体原样透传:与直连上游逐字节相同(query 参数也一并透传)
test('上游大响应体原样透传:与直连上游逐字节相同', async () => {
    const viaProxy = await api.get(`${PROXY}/mock/v1/__big?kb=64`);
    expect(viaProxy.status()).toBe(200);
    const proxyText = await viaProxy.text();
    const direct = await api.get(`${MOCK}/mock/v1/__big?kb=64`);
    expect(direct.status()).toBe(200);
    expect(proxyText, '代理链路的响应字节须与上游直连逐字节相同').toBe(await direct.text());
    // kb=64 → 上游生成 1024 项,每项 data 48 字节(query 参数确已抵达上游)
    const body = JSON.parse(proxyText);
    expect(body.total).toBe(1024);
    expect(body.items).toHaveLength(1024);
    expect(body.items[0].data).toHaveLength(48);
});

// ④ 上游 SSE 事件流原样透传:事件名与增量正文都在
test('上游 SSE 事件流原样透传:事件名与增量正文拼接逐字节等于预置文本', async () => {
    const res = await api.post(`${PROXY}/mock/v1/sse-anthropic`, {
        headers: { 'content-type': 'application/json' },
        data: { model: 'claude-sse-case', messages: [] },
    });
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('event: message_start');
    expect(text).toContain('event: content_block_delta');
    expect(text).toContain('event: message_stop');
    const deltas = [...text.matchAll(/event: content_block_delta\ndata: (.*)\n/g)]
        .map(m => JSON.parse(m[1]).delta.text);
    expect(deltas.join(''), '增量正文拼接须逐字节等于上游预置文本').toBe('预置SSE');
});

// ⑥ 抓包页:上游请求头保留原始大小写、凭据只给掩码、模型变迁与上游实收一致
test('抓包页:上游请求头保留原始大小写、凭据掩码、模型变迁与上游实收一致', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 开抓包窗口(记录只在窗口开启期采集)
    await page.locator('#btn-capture').click();
    await page.locator('#capture-minutes').fill('2');
    await page.locator('#capture-start').click();
    await expect(page.locator('#capture-status')).toContainText('运行中', { timeout: 10_000 });
    await page.keyboard.press('Escape');
    // 观测页常驻:其轮询维持服务端内存缓冲的惰性窗口(否则记录不入缓冲,列表看不到)
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-status')).toContainText('运行中', { timeout: 10_000 });

    const model = 'claude-capture-contract-0123456789';
    await api.post(`${PROXY}/mock/v1/chat`, {
        headers: {
            authorization: 'Bearer capture-contract-token',
            'X-Mock-Trace': 'cap-trace-1',
            'content-type': 'application/json',
        },
        data: { model, messages: [] },
    });
    const hit = await lastUpstream('/mock/v1/chat');
    const upstreamModel = JSON.parse(hit.body).model;

    const card = page.locator('#cap-list .cap-item').filter({ hasText: model }).first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    // 卡片行:模型变迁「请求模型 → 最终模型」须与上游实收一致
    await expect(card.locator('.cap-row')).toContainText(`${model} → ${upstreamModel}`);

    await card.locator('.cap-expand').click();
    const inbound = card.locator('.cap-sec').filter({ hasText: '请求头（inbound）' });
    const upstreamSec = card.locator('.cap-sec').filter({ hasText: '上游请求头' });
    await expect(inbound).toBeVisible({ timeout: 15_000 });
    await expect(upstreamSec).toBeVisible({ timeout: 15_000 });

    // 入站与出站两侧都保留原始大小写(未被小写化)
    expect(await inbound.locator('.cap-hk').allTextContents()).toContain('X-Mock-Trace');
    const upKeys = await upstreamSec.locator('.cap-hk').allTextContents();
    expect(upKeys).toContain('X-Mock-Trace');
    expect(upKeys).not.toContain('x-mock-trace');
    // 凭据只给掩码:明文绝不出现
    const upVals = await upstreamSec.locator('.cap-hv-val').allTextContents();
    expect(upVals, '出站请求头里的凭据须是掩码形态').toContain('Bearer capt...oken');
    expect(upVals.join(' ')).not.toContain('capture-contract-token');
    const inVals = await inbound.locator('.cap-hv-val').allTextContents();
    expect(inVals).not.toContain('capture-contract-token');
});

// ⑥ 日志页:模型映射条目显示「请求模型 -> 目标模型」,凭据只给掩码
test('日志页:模型映射条目显示请求模型 → 目标模型,凭据只给掩码', async ({ page }) => {
    const model = 'claude-log-contract';
    await api.post(`${PROXY}/mock/v1/chat`, {
        headers: { authorization: 'Bearer logtok-secret-value', 'content-type': 'application/json' },
        data: { model, messages: [] },
    });
    const hit = await lastUpstream('/mock/v1/chat');
    const upstreamModel = JSON.parse(hit.body).model;

    await loginAndSudo(page, creds);
    await page.goto('/_admin/log');
    const line = page.locator('#log-stream .log-line').filter({ hasText: '模型映射' }).filter({ hasText: model }).first();
    await expect(line).toBeVisible({ timeout: 15_000 });
    await expect(line).toContainText(`${model} -> ${upstreamModel}`);
    await expect(line).toContainText('入口: /mock/v1');
    await expect(line).toContainText('后端: mock');
    // 日志侧掩码用 *** 分隔(与页面展示的 ... 区分,避免日志文本被误当页面文案)
    await expect(line, '日志里的凭据须是掩码形态').toContainText('logt***alue');
    await expect(line).not.toContainText('logtok-secret-value');
});

// ⑥ 配置面 ≡ 数据面:管理台配置里的每个端点路径,代理侧都能受理(GET 永不撞高峰闸门)
test('配置面 ≡ 数据面:配置里的端点路径代理侧都受理', async ({ page }) => {
    await loginAndSudo(page, creds);
    const cfg = await (await page.request.get('/_admin/api/config')).json();
    const paths = cfg.endpoints.map(e => e.path);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths).toContain('/mock/v1');
    for (const p of paths) {
        const res = await api.get(`${PROXY}${p}/__contract-probe`);
        expect(res.status(), `端点 ${p} 须被代理受理(不得 404/502)`).toBe(200);
        // 用 mock /__requests 核对抵达上游(转换端点会改写 echo 响应,不能靠客户端回显)
        const hit = await lastUpstream(`${p}/__contract-probe`);
        expect(hit, `端点 ${p} 的请求须真的抵达上游`).toBeTruthy();
        expect(hit.method).toBe('GET');
    }
});
