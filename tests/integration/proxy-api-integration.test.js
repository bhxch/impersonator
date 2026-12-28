// proxy-api-integration.test.js
// 代理转发主链路「契约面」集成测试:拉起 mock 上游 + 被测服务(bun 跑 src/impersonator.js),
// 直接打 HTTP,断言精确的状态码 / 响应头 / 上游实际收到的请求内容(method/path/headers/body)。
//
// 覆盖范围(全部为 src/impersonator.js 主 server handler 的契约面):
//   ① 端点匹配与入站鉴权:404 Endpoint not found / 401 Unauthorized(路径存在但凭据不符,
//      与 404 语义区分)/ inboundApiKey 入站认证 / Bearer+ApiKey 双凭据 OR 语义
//   ② 请求体快路径:不读 body 字节级透传(决策1:非法 JSON/超限不再由网关拦,交上游裁决)
//   ③ 出站请求头构造:hop-by-hop 头剥离、出站 Host 只含主机名、入站凭据键名与方案大小写保真、
//      x-api-key → Authorization: Bearer 转换、Content-Length 按转换后正文重算、Accept-Encoding 删改
//   ④ 目标路径拼接:stripPathPrefix、后端 target 的 _basePath、query string 透传、端点前缀按配置顺序命中
//   ⑤ 模型识别:x-model-id / x-model-name 请求头优先于 body.model 参与映射判定
//   ⑥ 上游响应:429/529 状态码与正文原样透传、maxRetryAfter 钳制 Retry-After(端点级优先于后端级)、
//      上游响应头剥离清单
//   ⑦ responseModel=requested 端到端改写(非流式 JSON + SSE)与改写后 content-length 重算
//   ⑧ 协议转换接线:转换后 Content-Length、上游 >=400 转 Anthropic 错误格式、上游非 JSON 正文原样透传、
//      非 JSON 请求体不转换但响应仍转 Anthropic 形态(请求/响应转换不对称)
//   ⑨ 后端不可用:502 Backend not configured / 502 Proxy upstream error
//   ⑩ 压缩请求体:Content-Encoding 解码/重压/谎报矩阵——四编码×快路径原字节透传、档2 未命中原字节、
//      档3a 重编码(四编码全覆盖:解压后=splice 产物、CE 保留、CL 重算)、谎报剥头明文出站
//      (档3a 与档3b 转换两格)、部分谎报/坏数据 400、解压炸弹 413(maxOutputLength 生效)
//
// 怎么跑(本文件独占端口段 27700 起,避免与其它集成测试文件撞端口):
//   bun test tests/integration/proxy-api-integration.test.js
//
// 依赖:
//   - tests/helpers/mock-harness.js(共享脚手架:startMockUpstream / startService / headersToObject / requestRaw)
//   - tools/mock-backend.js(mock 上游,用规则声明预置响应)
//   - 本机需安装 bun(被测服务以 bun 运行 src/impersonator.js)
//
// 关于夹具的三点说明:
//   ① 出站头的「键名大小写保真」用 mock 上游的 rawHeaders 记录 + harness 的 rawHeadersToObject
//      断言(mock 的 headers 字段被 Node 规范化成小写,只有 rawHeaders 保留原始大小写)。
//   ② mock 上游记录的 path 是 URL 的 pathname(不含查询串),故「query string 透传」那组用例
//      另起一个本文件内的原始上游记录器(raw-recorder),记录完整的 req.url。
//   ③ hop-by-hop 用例要发 Node HTTP 客户端不允许发的头(trailer/keep-alive 等),故用裸 socket 发原始报文。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const zlib = require('node:zlib');
const h = require('../helpers/mock-harness');

// 本文件独占端口段:脚手架从 portBase 起探测空闲端口,每个 describe 递增 10 避免自撞
const PORT_BASE = 27700;

// ---------- 本文件内的两个小工具 ----------

/**
 * 原始上游记录器:记录 req.url(含查询串)。
 * mock 上游记录的 path 是 pathname(不含查询串),表达不了「查询串透传」这项契约,故本文件自建。
 */
function startRawRecorder() {
    const records = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            records.push({
                method: req.method,
                url: req.url,                       // 原始请求行目标:含查询串
                rawHeaders: req.rawHeaders.slice(), // [k, v, k, v...],键名保留原始大小写
                headers: { ...req.headers },
                body: Buffer.concat(chunks).toString('utf8'),
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
        });
    });
    return {
        records,
        listen: () => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
        close: () => new Promise(resolve => {
            if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
            server.close(resolve);
        }),
    };
}

/**
 * 用 node:http 客户端发请求(不用 fetch:fetch(undici)会拒收 keep-alive/trailer 等头,
 * 也无法设置头名大小写——bun 的 fetch 还会把出站头名规范化成 Title-Case)。
 * 实现复用共享脚手架的 requestRaw,返回 {status, headers, body}。
 */
function request(baseUrl, pathname, { method = 'GET', headers = {}, body = null } = {}) {
    return h.requestRaw(baseUrl, { method, path: pathname, headers, body });
}

/** 裸 socket 发原始 HTTP 报文(用于 hop-by-hop 头:trailer/keep-alive/upgrade 等 Node 客户端拒收的头) */
function socketRequest(port, rawText) {
    return new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => sock.write(rawText));
        let buf = '';
        sock.on('data', d => { buf += d.toString('utf8'); });
        sock.on('error', reject);
        sock.on('close', () => resolve(buf));
        setTimeout(() => { try { sock.destroy(); } catch {} }, 5000);
    });
}

/** 扁平 header 数组 → 对象(键名统一小写,便于按名断言;大小写保真断言用 h.rawHeadersToObject) */
function headerMap(rawHeaders) {
    const out = {};
    for (let i = 0; i < rawHeaders.length; i += 2) out[rawHeaders[i].toLowerCase()] = rawHeaders[i + 1];
    return out;
}

// ---------- ① 端点匹配与入站鉴权 ----------

describe('端点匹配与入站鉴权(404 / 401 / inboundApiKey / 双凭据 OR)', () => {
    let mock = null;
    let svc = null;

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE,
            endpoints: [
                { path: '/pl', default_backend: 'mock' },                                   // 无鉴权:仅按路径匹配
                { path: '/au', inboundBearer: 'inbound-tok', default_backend: 'mock' },     // Bearer 入站认证
                { path: '/ky', inboundApiKey: 'k-123', default_backend: 'mock' },            // x-api-key 入站认证
                { path: '/or', inboundBearer: 'inbound-tok', inboundApiKey: 'k-123', default_backend: 'mock' }, // 双凭据
            ],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('路径未命中任何端点 → 404 Endpoint not found,上游零转发', async () => {
        const before = mock.requests().length;
        const r = await fetch(`${svc.baseUrl}/nope/v1/x`);
        assert.equal(r.status, 404, '未匹配任何端点应 404');
        assert.deepEqual(await r.json(), { error: 'Endpoint not found' });
        assert.equal(mock.requests().length, before, '404 分支不得向上游发请求');
    });

    it('路径命中端点但 Bearer 凭据不符 → 401 Unauthorized(与 404 区分),上游零转发', async () => {
        const before = mock.requests().length;
        const r = await fetch(`${svc.baseUrl}/au/v1/x`, { headers: { Authorization: 'Bearer wrong-tok' } });
        assert.equal(r.status, 401, '路径存在但凭据不符应 401(不是 404)');
        assert.deepEqual(await r.json(), { error: 'Unauthorized' });
        assert.equal(mock.requests().length, before, '401 分支不得向上游发请求');
    });

    it('路径命中端点但完全不带凭据 → 401 Unauthorized,上游零转发', async () => {
        const before = mock.requests().length;
        const r = await fetch(`${svc.baseUrl}/au/v1/x`);
        assert.equal(r.status, 401);
        assert.deepEqual(await r.json(), { error: 'Unauthorized' });
        assert.equal(mock.requests().length, before, '401 分支不得向上游发请求');
    });

    it('inboundApiKey 匹配 → 转发成功,上游收到请求且 x-api-key 原样送达', async () => {
        const before = mock.requests().length;
        const r = await fetch(`${svc.baseUrl}/ky/v1/x`, { headers: { 'x-api-key': 'k-123' } });
        assert.equal(r.status, 200, '正确的 inboundApiKey 应放行');
        const reqs = mock.requests();
        assert.equal(reqs.length, before + 1, '应向上游转发一次');
        const up = h.headersToObject(reqs[reqs.length - 1].headers);
        assert.equal(up['x-api-key'], 'k-123', '上游应收到入站的 x-api-key(后端未配 apiKey 时透传)');
        assert.equal(reqs[reqs.length - 1].path, '/ky/v1/x', '未配 stripPathPrefix 时端点前缀保留');
    });

    it('inboundApiKey 不匹配 → 401 Unauthorized,上游零转发', async () => {
        const before = mock.requests().length;
        const r = await fetch(`${svc.baseUrl}/ky/v1/x`, { headers: { 'x-api-key': 'nope' } });
        assert.equal(r.status, 401);
        assert.deepEqual(await r.json(), { error: 'Unauthorized' });
        assert.equal(mock.requests().length, before, '401 分支不得向上游发请求');
    });

    it('端点同时配 inboundBearer 与 inboundApiKey:任一凭据满足即通过(OR 语义)', async () => {
        const r1 = await fetch(`${svc.baseUrl}/or/v1/x`, { headers: { Authorization: 'Bearer inbound-tok' } });
        assert.equal(r1.status, 200, 'Bearer 命中即放行');
        const r2 = await fetch(`${svc.baseUrl}/or/v1/x`, { headers: { 'x-api-key': 'k-123' } });
        assert.equal(r2.status, 200, 'x-api-key 命中亦放行(OR 语义)');
        const r3 = await fetch(`${svc.baseUrl}/or/v1/x`, { headers: { Authorization: 'Bearer nope', 'x-api-key': 'k-123' } });
        assert.equal(r3.status, 200, '两者都命中,任一满足即可');
        const r4 = await fetch(`${svc.baseUrl}/or/v1/x`, { headers: { Authorization: 'Bearer nope', 'x-api-key': 'nope' } });
        assert.equal(r4.status, 401, '两个凭据都不满足才拒');
    });
});

// ---------- ② 请求体快路径(不读 body,字节透传) ----------

describe('请求体快路径：不读 body，字节级透传（决策1：非法/超限不再由网关拦）', () => {
    let mock = null;
    let svc = null;

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 10,
            endpoints: [{ path: '/bd', default_backend: 'mock' }],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('非法 JSON 透传上游（快路径不读 body，不再 400）', async () => {
        const before = mock.requests().length;
        const r = await fetch(`${svc.baseUrl}/bd/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad',
        });
        assert.equal(r.status, 200, '快路径不解析 body，上游说了算');
        assert.equal(mock.requests().length, before + 1, '应原样转发到上游');
        assert.equal(mock.requests()[mock.requests().length - 1].body, '{bad',
            '上游收到的正文应与入站逐字节相同（含非法 JSON 本身）');
    });

    it('对照:非规范格式 JSON 逐字节透传（E1 请求侧字节保真）', async () => {
        const before = mock.requests().length;
        const body = '{"z":1,  "a" : 2,\n"nested":{"k":"v"}}';
        // 反向断言：夹具确实会被 JSON.stringify(JSON.parse()) 改写（保证用例有判别力）
        assert.notEqual(JSON.stringify(JSON.parse(body)), body, '夹具必须是非规范形态');
        const r = await fetch(`${svc.baseUrl}/bd/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        });
        assert.equal(r.status, 200);
        assert.equal(mock.requests()[mock.requests().length - 1].body, body,
            '上游收到的正文应与入站逐字节相同（空白/键序保真）');
    });
});

// ---------- ③ 出站请求头构造 ----------

describe('出站请求头构造(hop-by-hop 剥离 / Host / 凭据大小写保真 / Content-Length / Accept-Encoding)', () => {
    let mock = null;
    let svc = null;
    const BACKEND_KEY = 'sk-BACKEND-key-123';

    // 取上游最近一次收到的请求记录(mock 的 rawHeaders 保留头名原始大小写)
    const lastUp = () => mock.requests()[mock.requests().length - 1];

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 20,
            backends: {
                mock: { target: mock.baseUrl, protocol: 'openai' },
                keyed: { target: mock.baseUrl, protocol: 'openai', apiKey: BACKEND_KEY },
            },
            endpoints: [
                { path: '/hd', default_backend: 'mock' },                                                      // 直连,后端无 apiKey
                { path: '/hk', default_backend: 'keyed' },                                                    // 直连,后端有 apiKey
                { path: '/hc', protocol: 'anthropic-compat', default_backend: 'keyed', stripPathPrefix: true }, // 协议转换
                { path: '/mp', default_backend: 'mock', mappings: [{ pattern: '^m-', target_backend: 'mock', target_model: 'up-mapped' }, { pattern: '^123$', target_backend: 'mock', target_model: 'up-mapped' }] }, // 档2/3a/回退:有 mappings 需解析
                // 判别端点:两条映射 target_model 不同,「路由用了哪个 model 值」看改写产物即知
                { path: '/mq', default_backend: 'mock', mappings: [{ pattern: '^123$', target_backend: 'mock', target_model: 'up-numeric' }, { pattern: '^m-', target_backend: 'mock', target_model: 'up-mapped' }] },
            ],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('hop-by-hop 头(connection/te/trailer/proxy-authorization/keep-alive/upgrade)不入出站请求', async () => {
        const raw = [
            'GET /hd/v1/x HTTP/1.1',
            'Host: 127.0.0.1',
            'Connection: close',
            'TE: trailers',
            'Trailer: X-Foo',
            'Proxy-Authorization: Basic zzz',
            'Keep-Alive: timeout=5',
            'Upgrade: h2c',
            'X-Custom: keep',
            '', '',
        ].join('\r\n');
        const resp = await socketRequest(svc.port, raw);
        assert.match(resp, /^HTTP\/1\.1 200/, `带 hop-by-hop 头的请求应正常转发(实际响应头:${resp.split('\r\n')[0]})`);
        const up = headerMap(lastUp().rawHeaders);
        for (const h of ['te', 'trailer', 'proxy-authorization', 'keep-alive', 'upgrade']) {
            assert.equal(up[h], undefined, `hop-by-hop 头 ${h} 不得透传给上游`);
        }
        assert.notEqual(up.connection, 'close', '入站 connection 不得原样透传(上游看到的是 Node 自身的 keep-alive)');
        assert.equal(up['x-custom'], 'keep', '非 hop-by-hop 头应原样透传');
    });

    it('出站 Host 头只含主机名、不含端口', async () => {
        await request(svc.baseUrl, '/hd/v1/x');
        const up = headerMap(lastUp().rawHeaders);
        assert.equal(up.host, '127.0.0.1', '出站 Host 应为后端主机名(不含端口)');
    });

    it('入站 authorization 键名与方案前缀大小写保真,值被换成后端 apiKey', async () => {
        await request(svc.baseUrl, '/hk/v1/x', { headers: { authorization: 'bearer client-tok' } });
        const raw = lastUp().rawHeaders;
        const idx = raw.findIndex(k => k.toLowerCase() === 'authorization');
        assert.notEqual(idx, -1, '出站应有 authorization 头');
        assert.equal(raw[idx], 'authorization', '出站头键名应保留客户端的原始大小写(小写)');
        assert.equal(raw[idx + 1], `bearer ${BACKEND_KEY}`, '出站方案前缀(bearer)与后端 key 应拼接');
        assert.equal(raw.filter(k => k.toLowerCase() === 'authorization').length, 1, '不得同时出现两种大小写的 authorization');
    });

    it('入站 x-api-key 的原始键名大小写保真,值被换成后端 apiKey', async () => {
        await request(svc.baseUrl, '/hk/v1/x', { headers: { 'X-API-KEY': 'client-key' } });
        const raw = lastUp().rawHeaders;
        const idx = raw.findIndex(k => k.toLowerCase() === 'x-api-key');
        assert.notEqual(idx, -1, '出站应有 x-api-key 头');
        assert.equal(raw[idx], 'X-API-KEY', '出站头键名应保留客户端的原始大小写(大写)');
        assert.equal(raw[idx + 1], BACKEND_KEY, 'x-api-key 值应被替换为后端 apiKey');
    });

    it('后端配了 apiKey 但客户端未带任何凭据 → 出站不带任何凭据头(当前实际行为)', async () => {
        await request(svc.baseUrl, '/hk/v1/x');
        const up = headerMap(lastUp().rawHeaders);
        assert.equal(up.authorization, undefined, '客户端无凭据时不得凭空注入 Authorization');
        assert.equal(up['x-api-key'], undefined, '客户端无凭据时不得凭空注入 x-api-key');
    });

    it('协议转换:出站 Content-Length 按转换后正文重算(不等于入站正文长度)', async () => {
        const orig = JSON.stringify({
            model: 'claude-x', system: 'You are helpful', max_tokens: 10,
            messages: [{ role: 'user', content: 'hi' }],
        });
        await request(svc.baseUrl, '/hc/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: orig,
        });
        const up0 = lastUp();
        const up = headerMap(up0.rawHeaders);
        const sent = JSON.parse(up0.body);
        assert.deepEqual(sent.messages, [
            { role: 'system', content: 'You are helpful' },
            { role: 'user', content: 'hi' },
        ], '上游应收到转换后的 OpenAI 形态正文');
        assert.equal(Number(up['content-length']), Buffer.byteLength(up0.body), '出站 Content-Length 应等于转换后正文字节数');
        assert.notEqual(Number(up['content-length']), Buffer.byteLength(orig), '出站 Content-Length 不应沿用入站正文长度');
    });

    it('协议转换:入站 x-api-key 转成 Authorization: Bearer <后端key>,且不再出站 x-api-key', async () => {
        await request(svc.baseUrl, '/hc/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': 'client-key' },
            body: JSON.stringify({ model: 'claude-x', max_tokens: 10, messages: [] }),
        });
        const raw = lastUp().rawHeaders;
        const up = headerMap(raw);
        assert.equal(up.authorization, `Bearer ${BACKEND_KEY}`, '转换端点应把 x-api-key 转成 Authorization: Bearer <后端key>');
        assert.equal(up['x-api-key'], undefined, '转换端点出站不得再带 x-api-key');
        const authIdx = raw.findIndex(k => k.toLowerCase() === 'authorization');
        assert.equal(raw[authIdx], 'Authorization', '转换端点新建的凭据头用标准大小写 Authorization');
    });

    it('Accept-Encoding:直连端点原样保留,协议转换端点删除', async () => {
        await request(svc.baseUrl, '/hd/v1/x', { headers: { 'accept-encoding': 'gzip, deflate' } });
        const direct = headerMap(lastUp().rawHeaders);
        assert.equal(direct['accept-encoding'], 'gzip, deflate', '直连端点应原样保留 accept-encoding');

        await request(svc.baseUrl, '/hc/v1/messages', { headers: { 'accept-encoding': 'gzip, deflate' } });
        const conv = headerMap(lastUp().rawHeaders);
        assert.equal(conv['accept-encoding'], undefined, '协议转换端点应删除 accept-encoding(正文需重新序列化)');
    });

    it('快路径保留客户端 Accept-Encoding 原样转发（不删）', async () => {
        const r = await request(svc.baseUrl, '/hd/v1/x', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'accept-encoding': 'br' },
            body: '{"other":1}',
        });
        assert.equal(r.status, 200);
        const raw = h.rawHeadersToObject(lastUp().rawHeaders);
        const ae = Object.keys(raw).find(k => k.toLowerCase() === 'accept-encoding');
        assert.ok(ae, '快路径不应删除 Accept-Encoding');
        assert.equal(raw[ae], 'br');
    });

    it('档3a mapping 改写：只替换 model 值，其余字节原样保留（splice 语义）', async () => {
        const body = '{  "messages" : [ ],\n  "model" :  "m-1"  }';
        const r = await fetch(`${svc.baseUrl}/mp/v1/x`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        });
        assert.equal(r.status, 200);
        const up = mock.requests()[mock.requests().length - 1];
        assert.equal(up.body, '{  "messages" : [ ],\n  "model" :  "up-mapped"  }',
            '只有 model 值被替换，空白/键序/其余字段逐字节保留');
    });

    it('档2 mapping 未命中：原字节透传（不做 parse→stringify）', async () => {
        const body = '{"other":"x"}';
        const r = await fetch(`${svc.baseUrl}/mp/v1/x`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        });
        assert.equal(r.status, 200);
        assert.equal(mock.requests()[mock.requests().length - 1].body, body,
            '未命中映射不产生改写字节，原样转发');
    });

    it('档2/3 非法 JSON → 400 Invalid JSON body（有 mappings 需要解析）', async () => {
        const r = await fetch(`${svc.baseUrl}/mp/v1/x`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad',
        });
        assert.equal(r.status, 400);
        assert.deepEqual(await r.json(), { error: 'Invalid JSON body' });
    });

    it('档3 回退（spec §2）：顶层 model 重复键 → 全量 parse 改写重序列化,路由与改写不分裂', async () => {
        const body = '{"model":"m-1","x":1,"model":"m-2"}';
        const r = await fetch(`${svc.baseUrl}/mp/v1/x`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        });
        assert.equal(r.status, 200);
        const up = mock.requests()[mock.requests().length - 1];
        const sent = JSON.parse(up.body);
        assert.equal(sent.model, 'up-mapped', '重复键不可 splice,回退全量 parse 改写:上游收到 target_model');
        assert.deepEqual(sent, { model: 'up-mapped', x: 1 }, '重序列化保留其余字段(x=1)');
    });

    it('档3 回退（spec §2）：顶层 model 值非字符串(真值) → parse 改写,路由按值的字符串形态匹配', async () => {
        const r = await fetch(`${svc.baseUrl}/mp/v1/x`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"model":123}',
        });
        assert.equal(r.status, 200);
        const up = mock.requests()[mock.requests().length - 1];
        assert.deepEqual(JSON.parse(up.body), { model: 'up-mapped' },
            '真值非字符串 model 与旧口径一致:regex 按值的字符串形态命中并改写为 target_model');
    });

    it('档3 回退（spec §2）：混合类型重复键 → 路由/改写按 parse last-key（最后同名键非字符串时与扫描分叉）', async () => {
        // 扫描器的「最后字符串值」是首个 model("m-1"),而 JSON.parse last-key 是 123——
        // spec §2 权威口径为 parse last-key,路由与改写必须同源:123 命中 ^123$ → up-numeric
        const r = await fetch(`${svc.baseUrl}/mq/v1/x`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"model":"m-1","x":1,"model":123}',
        });
        assert.equal(r.status, 200);
        const up = mock.requests()[mock.requests().length - 1];
        assert.deepEqual(JSON.parse(up.body), { model: 'up-numeric', x: 1 },
            '路由按 parse last-key(123)命中 ^123$ → up-numeric,改写与路由同源不分裂');
    });
});

// ---------- ④ 目标路径拼接与查询串 ----------

describe('目标路径拼接(stripPathPrefix / _basePath / query string / 端点前缀顺序)', () => {
    let rec = null;
    let svc = null;

    before(async () => {
        rec = startRawRecorder();
        const recPort = await rec.listen();
        svc = await h.startService({
            portBase: PORT_BASE + 30,
            backends: {
                rec: { target: `http://127.0.0.1:${recPort}`, protocol: 'openai' },
                based: { target: `http://127.0.0.1:${recPort}/base`, protocol: 'openai' },
            },
            endpoints: [
                { path: '/sp', default_backend: 'rec', stripPathPrefix: true },
                { path: '/bp', default_backend: 'based', stripPathPrefix: true },
                { path: '/pfx', default_backend: 'rec', stripPathPrefix: true },
                { path: '/pfx/deep', default_backend: 'rec', stripPathPrefix: true },
            ],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (rec) await rec.close();
    });

    it('stripPathPrefix:上游收到剥掉端点前缀的路径', async () => {
        await request(svc.baseUrl, '/sp/v1/x');
        assert.equal(rec.records[rec.records.length - 1].url, '/v1/x', '端点前缀 /sp 应被剥离');
    });

    it('后端 target 的 basePath 前缀拼在转发路径之前', async () => {
        await request(svc.baseUrl, '/bp/v1/x');
        assert.equal(rec.records[rec.records.length - 1].url, '/base/v1/x', '后端 target 的 /base 应拼在剥前缀后的路径之前');
    });

    it('query string 原样透传到上游', async () => {
        await request(svc.baseUrl, '/sp/v1/x?a=1&b=2%20c');
        assert.equal(rec.records[rec.records.length - 1].url, '/v1/x?a=1&b=2%20c', '查询串应原样带到上游');
    });

    it('端点前缀并列时按配置顺序首个命中(不是最长匹配)', async () => {
        await request(svc.baseUrl, '/pfx/deep/thing');
        assert.equal(rec.records[rec.records.length - 1].url, '/deep/thing',
            '/pfx 配在前面应先命中,剥掉的是 /pfx(而非 /pfx/deep)');
    });
});

// ---------- ⑤ 模型识别来源(x-model-id / x-model-name) ----------

describe('模型识别来源(x-model-id / x-model-name 请求头优先于 body.model)', () => {
    let mock = null;
    let svc = null;

    before(async () => {
        mock = await h.startMockUpstream([
            { pathPrefix: '/mr', status: 200, body: { model: 'upstream-model', hello: 'world' } },
        ]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 40,
            endpoints: [
                {
                    path: '/mp', default_backend: 'mock',
                    mappings: [{ pattern: '^special$', target_model: 'mapped-model', target_backend: 'mock' }],
                },
                { path: '/mr', default_backend: 'mock', responseModel: 'requested' },
            ],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('body.model 命中映射 → 上游收到 target_model', async () => {
        await request(svc.baseUrl, '/mp/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'special', messages: [] }),
        });
        const reqs = mock.requests();
        assert.equal(JSON.parse(reqs[reqs.length - 1].body).model, 'mapped-model', '命中映射后 body.model 应被改写为 target_model');
    });

    it('x-model-id 请求头命中映射 → 上游收到 target_model(头优先于 body.model)', async () => {
        await request(svc.baseUrl, '/mp/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-model-id': 'special' },
            body: JSON.stringify({ model: 'body-model', messages: [] }),
        });
        const reqs = mock.requests();
        assert.equal(JSON.parse(reqs[reqs.length - 1].body).model, 'mapped-model',
            'x-model-id 命中映射时,body.model 也应被改写为 target_model');
    });

    it('x-model-name 请求头命中映射 → 上游收到 target_model', async () => {
        await request(svc.baseUrl, '/mp/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-model-name': 'special' },
            body: JSON.stringify({ model: 'body-model', messages: [] }),
        });
        const reqs = mock.requests();
        assert.equal(JSON.parse(reqs[reqs.length - 1].body).model, 'mapped-model');
    });

    it('请求头给出的模型名未命中映射 → 不再用 body.model 判定映射(body.model 保持原值)', async () => {
        await request(svc.baseUrl, '/mp/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-model-id': 'other-model' },
            body: JSON.stringify({ model: 'special', messages: [] }),
        });
        const reqs = mock.requests();
        assert.equal(JSON.parse(reqs[reqs.length - 1].body).model, 'special',
            '模型识别以请求头为准:头未命中映射则不再用 body.model 判定,body.model 保持客户端原值');
    });

    it('responseModel=requested:上游的 model=upstream-model → 客户端收到客户端请求名', async () => {
        const r = await request(svc.baseUrl, '/mr/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'client-model', messages: [] }),
        });
        assert.equal(r.status, 200);
        assert.equal(JSON.parse(r.body).model, 'client-model', '响应模型名应被改写回客户端请求名');
    });
});

// ---------- ⑥ 上游响应:429/529 透传、Retry-After 钳制、响应头剥离 ----------

describe('上游响应处理(429/529 原样透传 / maxRetryAfter 钳制 / 响应头剥离清单)', () => {
    let mock = null;
    let svc = null;

    before(async () => {
        mock = await h.startMockUpstream([
            { pathPrefix: '/rl/over999', status: 529, headers: { 'retry-after': '999' }, body: { error: 'overloaded' } },
            { pathPrefix: '/rl/over3', status: 529, headers: { 'retry-after': '3' }, body: { error: 'overloaded' } },
            { pathPrefix: '/rl/rate999', status: 429, headers: { 'retry-after': '999' }, body: { error: 'slow down' } },
            { pathPrefix: '/re/over999', status: 529, headers: { 'retry-after': '999' }, body: { error: 'overloaded' } },
            {
                pathPrefix: '/rh/hdr', status: 200,
                headers: {
                    'server': 'mock-srv', 'x-powered-by': 'mock-pw', 'x-request-id': 'rid', 'via': 'v1',
                    'x-cache': 'HIT', 'access-control-allow-origin': '*', 'content-security-policy': "default-src 'none'",
                    'strict-transport-security': 'max-age=1', 'x-content-type-options': 'nosniff', 'x-keep': 'keep-value',
                },
                body: { ok: 1 },
            },
        ]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 50,
            backends: {
                bk: { target: mock.baseUrl, protocol: 'openai', maxRetryAfter: 7 },
                mock: { target: mock.baseUrl, protocol: 'openai' },
            },
            endpoints: [
                { path: '/rl', default_backend: 'bk' },                            // 仅后端级 maxRetryAfter=7
                { path: '/re', default_backend: 'bk', maxRetryAfter: 5 },          // 端点级 5,优先级高于后端级
                { path: '/rh', default_backend: 'mock' },                          // 用于响应头剥离
            ],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('上游 529 → 客户端 529,响应体原样透传', async () => {
        const r = await request(svc.baseUrl, '/rl/over999');
        assert.equal(r.status, 529, '上游 529 应原样透传状态码');
        assert.deepEqual(JSON.parse(r.body), { error: 'overloaded' }, '529 响应体应原样透传');
    });

    it('上游 429 → 客户端 429,响应体原样透传', async () => {
        const r = await request(svc.baseUrl, '/rl/rate999');
        assert.equal(r.status, 429, '上游 429 应原样透传状态码');
        assert.deepEqual(JSON.parse(r.body), { error: 'slow down' }, '429 响应体应原样透传');
    });

    it('端点级 maxRetryAfter=5 优先于后端级 7:上游 retry-after:999 → 客户端 retry-after:5', async () => {
        const r = await request(svc.baseUrl, '/re/over999');
        assert.equal(r.status, 529);
        assert.equal(r.headers['retry-after'], '5', '端点级 maxRetryAfter 应优先于后端级');
    });

    it('仅后端级 maxRetryAfter=7:上游 retry-after:999 → 客户端 retry-after:7', async () => {
        const r = await request(svc.baseUrl, '/rl/over999');
        assert.equal(r.status, 529);
        assert.equal(r.headers['retry-after'], '7', '后端级 maxRetryAfter 应生效');
    });

    it('上游 retry-after 未超上限 → 不被钳制', async () => {
        const r = await request(svc.baseUrl, '/rl/over3');
        assert.equal(r.status, 529);
        assert.equal(r.headers['retry-after'], '3', 'retry-after(3) 未超过上限(7)应保持原值');
    });

    it('上游响应头剥离清单生效:9 个头不透传,清单外的头原样透传', async () => {
        const r = await request(svc.baseUrl, '/rh/hdr');
        assert.equal(r.status, 200);
        for (const name of ['server', 'x-powered-by', 'x-request-id', 'via', 'x-cache',
            'access-control-allow-origin', 'content-security-policy', 'strict-transport-security',
            'x-content-type-options']) {
            assert.equal(r.headers[name], undefined, `上游响应头 ${name} 应被剥离,不得透传给客户端`);
        }
        assert.equal(r.headers['x-keep'], 'keep-value', '不在剥离清单内的上游响应头应原样透传');
    });
});

// ---------- ⑦ responseModel=requested 端到端改写 ----------

describe('responseModel=requested 端到端改写(非流式 JSON / SSE)', () => {
    let mock = null;
    let svc = null;
    const SSE_UPSTREAM = 'data: {"model":"upstream-model","n":1}\n\ndata: {"model":"upstream-model","n":2}\n\n';

    before(async () => {
        mock = await h.startMockUpstream([
            { pathPrefix: '/rw/json', status: 200, body: { model: 'upstream-model', hello: 'world' } },
            { pathPrefix: '/rw/sse', status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: SSE_UPSTREAM },
        ]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 60,
            endpoints: [{ path: '/rw', default_backend: 'mock', responseModel: 'requested' }],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('非流式 JSON:顶层 model 被改回客户端请求名,content-length 按改写后正文重算', async () => {
        const r = await request(svc.baseUrl, '/rw/json', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'client-model', messages: [] }),
        });
        assert.equal(r.status, 200);
        assert.deepEqual(JSON.parse(r.body), { model: 'client-model', hello: 'world' }, '响应顶层 model 应被改写为客户端请求名');
        assert.equal(Number(r.headers['content-length']), Buffer.byteLength(r.body), 'content-length 应等于改写后正文字节数');
        assert.equal(r.headers['transfer-encoding'], undefined, '改写后应去掉 transfer-encoding');
    });

    it('SSE:每条 data 行的 model 被改写,其余字段原样,流式直通', async () => {
        const r = await request(svc.baseUrl, '/rw/sse', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'client-model', messages: [] }),
        });
        assert.equal(r.status, 200);
        assert.match(r.headers['content-type'] || '', /text\/event-stream/, 'SSE 响应的 content-type 应保持 text/event-stream');
        assert.equal(r.body,
            'data: {"model":"client-model","n":1}\n\ndata: {"model":"client-model","n":2}\n\n',
            'SSE 每条 data 行的 model 应被改写为客户端请求名,其余字段逐字节不变');
    });
});

// ---------- ⑧ 协议转换接线 ----------

describe('协议转换接线(转换后 Content-Length / 上游错误转 Anthropic 格式 / 上游非 JSON 原文透传)', () => {
    let mock = null;
    let svc = null;
    const OPENAI_OK = {
        id: 'c1', object: 'chat.completion', model: 'upstream-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    };

    // 原始字节记录上游:mock 上游记录的 body 是 utf8 字符串,对压缩字节有损——
    // 「上游收到的是压缩字节」这项断言只能对着 Buffer 记录做。
    // 回 OPENAI_OK 形态,让响应侧转换产出合法 Anthropic message(与 mock 规则同源)。
    const records = [];
    let rawUp = null;
    const startRawUp = () => new Promise((resolve) => {
        const srv = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                records.push({ path: req.url, rawHeaders: req.rawHeaders.slice(), bodyBuf: Buffer.concat(chunks) });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(OPENAI_OK));
            });
        });
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });

    before(async () => {
        mock = await h.startMockUpstream([
            { pathPrefix: '/cv/v1/chat/completions', status: 200, body: OPENAI_OK },
            { pathPrefix: '/cv/text', status: 200, headers: { 'Content-Type': 'text/plain' }, body: 'not json at all' },
            { pathPrefix: '/cv/err', status: 500, body: { error: { message: 'boom' } } },
        ]);
        rawUp = await startRawUp();
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 70,
            backends: {
                mock: { target: mock.baseUrl, protocol: 'openai' },
                raw: { target: `http://127.0.0.1:${rawUp.address().port}`, protocol: 'openai' },
            },
            endpoints: [
                { path: '/cv', protocol: 'anthropic-compat', default_backend: 'mock' },
                // 指向原始字节记录上游:压缩体用例(路径刻意避开 /cv 前缀——startsWith 首个命中会被遮蔽)
                { path: '/cz', protocol: 'anthropic-compat', default_backend: 'raw' },
            ],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        if (rawUp) await new Promise(resolve => { rawUp.closeIdleConnections?.(); rawUp.close(resolve); });
    });

    it('Anthropic 入站 → 上游收到 OpenAI 形态正文,路径 /messages → /chat/completions,Content-Length 重算', async () => {
        const body = JSON.stringify({ model: 'claude-x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
        const r = await request(svc.baseUrl, '/cv/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
        });
        assert.equal(r.status, 200);
        const reqs = mock.requests();
        const up = reqs[reqs.length - 1];
        assert.equal(up.path, '/cv/v1/chat/completions', '转换端点的 /messages 应改写为 /chat/completions');
        const sent = JSON.parse(up.body);
        assert.deepEqual(sent.messages, [{ role: 'user', content: 'hi' }], '上游应收到 OpenAI 形态的 messages');
        const upHeaders = h.headersToObject(up.headers);
        assert.equal(Number(upHeaders['content-length']), Buffer.byteLength(up.body), '出站 Content-Length 应等于转换后正文字节数');
        assert.deepEqual(JSON.parse(r.body), {
            id: JSON.parse(r.body).id, type: 'message', role: 'assistant',
            content: [{ type: 'text', text: 'hi' }], model: 'upstream-model',
            stop_reason: 'end_turn', stop_sequence: null,
            usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 },
        }, '客户端应收到 Anthropic 形态的响应');
    });

    it('上游返回 >=400 → 响应转成 Anthropic 错误格式,状态码保持上游值', async () => {
        const r = await request(svc.baseUrl, '/cv/err/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'claude-x', max_tokens: 10, messages: [] }),
        });
        assert.equal(r.status, 500, '状态码应保持上游值');
        assert.deepEqual(JSON.parse(r.body), { type: 'error', error: { type: 'api_error', message: 'boom' } },
            '错误响应应转成 Anthropic 错误格式');
    });

    it('上游返回非 JSON 正文 → 客户端逐字节收到上游原文(不 500、不空体)', async () => {
        const r = await request(svc.baseUrl, '/cv/text/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'claude-x', max_tokens: 10, messages: [] }),
        });
        assert.equal(r.status, 200, '上游非 JSON 正文不应导致错误状态码');
        assert.equal(r.body, 'not json at all', '客户端应逐字节收到上游原文');
    });

    it('非 JSON 请求体打到 anthropic-compat 端点:请求体不转换,响应仍转 Anthropic 形态', async () => {
        const r = await request(svc.baseUrl, '/cv/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: 'raw-not-json',
        });
        assert.equal(r.status, 200);
        const reqs = mock.requests();
        assert.equal(reqs[reqs.length - 1].body, 'raw-not-json', '非 JSON 请求体不应被转换,应原样转发');
        const out = JSON.parse(r.body);
        assert.equal(out.type, 'message', '响应侧无条件转换,客户端仍收到 Anthropic 形态');
        assert.deepEqual(out.content, [{ type: 'text', text: 'hi' }], '响应内容应被转成 Anthropic 形态');
    });

    it('档3b 转换 × 真压缩体:上游收到重编码 gzip 的转换产物,而非明文+谎报头(F5 回归锚点)', async () => {
        const beforeN = records.length;
        const gz = zlib.gzipSync(Buffer.from(JSON.stringify({
            model: 'claude-x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }],
        })));
        const r = await request(svc.baseUrl, '/cz/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
            body: gz,
        });
        // 主链路正常:压缩请求照常解码→转换,客户端拿到 Anthropic 形态响应
        assert.equal(r.status, 200);
        assert.equal(JSON.parse(r.body).type, 'message', '压缩请求应照常走转换,客户端收到 Anthropic 形态');
        // 上游侧(原始字节记录):收到的是「压缩后的转换产物」,不是明文体
        assert.equal(records.length, beforeN + 1, '上游应恰好收到一次请求');
        const up = records[records.length - 1];
        assert.equal(up.path, '/cz/v1/chat/completions', '/messages 应改写为 /chat/completions');
        assert.equal(up.bodyBuf.subarray(0, 2).toString('hex'), '1f8b', '上游收到的应是 gzip 字节(魔数),不是明文');
        const sent = JSON.parse(zlib.gunzipSync(up.bodyBuf).toString('utf8'));
        assert.equal(sent.model, 'claude-x', '解压后应为转换产物的模型名');
        assert.deepEqual(sent.messages, [{ role: 'user', content: 'hi' }], '解压后应为 OpenAI 形态的转换产物');
        // 声明头与长度:真压缩(非谎报)→ content-encoding 保留,Content-Length 按压缩字节重算
        const upHeaders = h.rawHeadersToObject(up.rawHeaders);
        assert.equal(upHeaders['Content-Encoding'], 'gzip', '真压缩链的 content-encoding 头应保留');
        const clKey = Object.keys(upHeaders).find(k => k.toLowerCase() === 'content-length');
        assert.equal(Number(upHeaders[clKey]), up.bodyBuf.length, 'Content-Length 应等于压缩后正文字节数');
    });
});

// ---------- ⑨ 后端不可用 ----------

describe('后端不可用(502 Backend not configured / 502 Proxy upstream error)', () => {
    let mock = null;
    let svc = null;

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 80,
            backends: {
                mock: { target: mock.baseUrl, protocol: 'openai' },
                dead: { target: 'http://127.0.0.1:1', protocol: 'openai' }, // 无监听端口 → 连接被拒
            },
            endpoints: [
                { path: '/gh' },                        // 未配 default_backend:配置期放行,运行期 502
                { path: '/dd', default_backend: 'dead' },
            ],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('端点未配 default_backend → 502 Backend not configured,上游零转发', async () => {
        const before = mock.requests().length;
        const r = await fetch(`${svc.baseUrl}/gh/v1/x`);
        assert.equal(r.status, 502);
        assert.deepEqual(await r.json(), { error: 'Backend not configured' });
        assert.equal(mock.requests().length, before, '后端未配置时不得发起上游连接');
    });

    it('上游连接被拒 → 502 Proxy upstream error(不是 500)', async () => {
        const r = await fetch(`${svc.baseUrl}/dd/v1/x`);
        assert.equal(r.status, 502, '上游连接失败应回 502');
        assert.deepEqual(await r.json(), { error: 'Proxy upstream error' });
    });
});

// ---------- ⑩ 压缩请求体：解码 → 处理 → 重压矩阵（决策2 方案B），未改内容原样透传 ----------
//
// 契约（plan「请求侧压缩体」节）：
//   快路径与档 2（内容未改）→ 线上原压缩字节透传，CE/CL 头不动（不解压→重压）；
//   档 3（改写/转换）→ 逆序解码 → 改写 → 按原链重编码（CE 保留、CL 按出站压缩字节重算）；
//   谎报（一层未解成且原文过严格校验）→ 按明文处理并剥掉出站 Content-Encoding；
//   部分谎报（解 ≥1 层后失败）/ 坏数据 → 400 Invalid JSON body；解压输出超 100MB → 413。
//
// 档 3b（纯转换）× 真压缩已由 ⑧ 的「档3b 转换 × 真压缩体」用例锚定（/cz 指向 Buffer 记录上游），
// 不在此重测；谎报 × 档3b（明文体 + 压缩头打转换端点 → 明文转换产物出站）由本 describe 的 /ct 端点补测。
//
// 上游侧字节断言不走 mock 上游：mock 把 body 记成 utf8 串（tools/mock-backend.js），压缩字节过 utf8
// 有损——本 describe 自建 Buffer 记录上游（仿本文件 startRawRecorder 与 ⑧ 的 startRawUp），
// 所有「上游收到什么字节/头」的断言对着 records[i].bodyBuf（Buffer）与 rawHeaders 做。

describe('压缩请求体：Content-Encoding 解码/重压/谎报矩阵', () => {
    let svc = null;
    let rawUp = null;
    const records = [];

    // 矩阵夹具：空白/键序非常规的 JSON——档 3a 的 splice「其余字节逐字保留」断言才有判别力
    const HIT_BODY = '{  "messages" : [ ],\n  "model" :  "m-1"  }';           // model 命中映射 ^m-
    const HIT_SPLICED = '{  "messages" : [ ],\n  "model" :  "up-mapped"  }';  // splice 产物（仅 model 值替换）
    const MISS_BODY = '{  "messages" : [ ],\n  "model" :  "plain-other"  }';  // model 未命中映射
    const SPLICED_BUF = Buffer.from(HIT_SPLICED, 'utf8');
    // 谎报 × 档3b 用例的入站明文（Anthropic 形态，打 /ct 转换端点）；与 ⑧ 压缩转换用例同源
    const CONV_BODY = JSON.stringify({
        model: 'claude-x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }],
    });
    // 原始字节上游回 OpenAI 形态：/ct 的响应侧转换需要 choices 数组（回 {ok:true} 会 500）
    const OPENAI_OK = {
        id: 'c1', object: 'chat.completion', model: 'upstream-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    };
    const COMPRESS = {
        gzip: b => zlib.gzipSync(b),
        deflate: b => zlib.deflateSync(b),
        br: b => zlib.brotliCompressSync(b),
        zstd: b => zlib.zstdCompressSync(b),
    };
    const DECOMPRESS = {
        gzip: b => zlib.gunzipSync(b),
        deflate: b => zlib.inflateSync(b),
        br: b => zlib.brotliDecompressSync(b),
        zstd: b => zlib.zstdDecompressSync(b),
    };

    // 原始字节上游：记录 req.url / rawHeaders / bodyBuf: Buffer，回固定 JSON
    const startRawUp = () => new Promise((resolve) => {
        const srv = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                records.push({ path: req.url, rawHeaders: req.rawHeaders.slice(), bodyBuf: Buffer.concat(chunks) });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(OPENAI_OK));
            });
        });
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });

    before(async () => {
        rawUp = await startRawUp();
        svc = await h.startService({
            portBase: PORT_BASE + 30,
            backends: { raw: { target: `http://127.0.0.1:${rawUp.address().port}`, protocol: 'openai' } },
            endpoints: [
                // 快路径：无映射/无转换/无 responseModel → 网关不读 body
                { path: '/fast', default_backend: 'raw' },
                // 档 2（mapping 未命中）/ 档 3a（命中改写）
                { path: '/mp', default_backend: 'raw', mappings: [{ pattern: '^m-', target_backend: 'raw', target_model: 'up-mapped' }] },
                // 档 3b（纯转换）：谎报 × 转换格打这里（真压缩 × 转换已由 ⑧ 的 /cz 锚定）
                { path: '/ct', protocol: 'anthropic-compat', default_backend: 'raw' },
            ],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (rawUp) await new Promise(resolve => { rawUp.closeIdleConnections?.(); rawUp.close(resolve); });
    });

    const lastRec = () => records[records.length - 1];

    // 用 node:http 客户端发压缩体（fetch 无法保真头名大小写、对二进制 body 有风险）：
    // 头名小写入站，出站透传/改写后的头名断言经 headerMap（小写键）做
    const send = (path, bodyBuf, enc) => h.requestRaw(svc.baseUrl, {
        method: 'POST', path,
        headers: Object.assign(
            { 'content-type': 'application/json', 'content-length': String(bodyBuf.length) },
            enc ? { 'content-encoding': enc } : {},
        ),
        body: bodyBuf,
    });

    // —— 快路径 × 四编码：内容未改 → 原压缩字节透传（不解压→重压），CE/CL 头不动 ——
    for (const enc of Object.keys(COMPRESS)) {
        it(`快路径 × ${enc}：原压缩字节逐字节透传，content-encoding/content-length 头不动`, async () => {
            const wire = COMPRESS[enc](Buffer.from(HIT_BODY, 'utf8'));
            const r = await send('/fast/v1/x', wire, enc);
            assert.equal(r.status, 200, '快路径不读 body，压缩体照常放行');
            const up = lastRec();
            assert.equal(up.path, '/fast/v1/x');
            assert.ok(up.bodyBuf.equals(wire), '上游收到的应是入站原压缩字节（逐字节相等，非解压重压产物）');
            const upH = headerMap(up.rawHeaders);
            assert.equal(upH['content-encoding'], enc, 'content-encoding 头原样保留');
            assert.equal(upH['content-length'], String(wire.length), 'content-length 头不动（仍为线上字节数）');
        });
    }

    it('档2 未命中 × gzip：解码仅用于判定，上游收到线上原压缩字节（CE/CL 头不动）', async () => {
        const wire = COMPRESS.gzip(Buffer.from(MISS_BODY, 'utf8'));
        const r = await send('/mp/v1/x', wire, 'gzip');
        assert.equal(r.status, 200);
        const up = lastRec();
        assert.ok(up.bodyBuf.equals(wire), '未命中映射不改写：转发的是线上原字节，不是解码缓冲');
        const upH = headerMap(up.rawHeaders);
        assert.equal(upH['content-encoding'], 'gzip', '原字节透传时 content-encoding 头不动');
        assert.equal(upH['content-length'], String(wire.length), 'content-length 头不动');
    });

    it('档3a × gzip：上游收到按原链重编码的改写体——解压后=splice 产物，CE 保留，CL=出站压缩字节数', async () => {
        const wire = COMPRESS.gzip(Buffer.from(HIT_BODY, 'utf8'));
        const r = await send('/mp/v1/x', wire, 'gzip');
        assert.equal(r.status, 200);
        const up = lastRec();
        assert.equal(up.bodyBuf.subarray(0, 2).toString('hex'), '1f8b', '上游应收到 gzip 压缩体（非明文）');
        assert.ok(DECOMPRESS.gzip(up.bodyBuf).equals(SPLICED_BUF),
            '解压后应逐字节等于明文 splice 产物：model 改写为 target_model，空白/键序等其余字节保留');
        assert.ok(!up.bodyBuf.equals(wire), '出站应是改写后重编码的新压缩字节，不是入站原字节');
        const upH = headerMap(up.rawHeaders);
        assert.equal(upH['content-encoding'], 'gzip', '真压缩链的 content-encoding 头应保留');
        assert.equal(upH['content-length'], String(up.bodyBuf.length), 'content-length 应按出站压缩字节数重算');
    });

    it('档3a × zstd：上游收到按原链重编码的 zstd 改写体——解压后=splice 产物，CE 保留，CL=出站压缩字节数', async () => {
        const wire = COMPRESS.zstd(Buffer.from(HIT_BODY, 'utf8'));
        const r = await send('/mp/v1/x', wire, 'zstd');
        assert.equal(r.status, 200);
        const up = lastRec();
        assert.equal(up.bodyBuf.subarray(0, 4).toString('hex'), '28b52ffd', '上游应收到 zstd 压缩体（非明文）');
        assert.ok(DECOMPRESS.zstd(up.bodyBuf).equals(SPLICED_BUF),
            '解压后应逐字节等于明文 splice 产物');
        assert.ok(!up.bodyBuf.equals(wire), '出站应是改写后重编码的新压缩字节');
        const upH = headerMap(up.rawHeaders);
        assert.equal(upH['content-encoding'], 'zstd', '真压缩链的 content-encoding 头应保留');
        assert.equal(upH['content-length'], String(up.bodyBuf.length), 'content-length 应按出站压缩字节数重算');
    });

    it('档3a × deflate：上游收到按原链重编码的 deflate 改写体——解压后=splice 产物，CE 保留，CL=出站压缩字节数', async () => {
        const wire = COMPRESS.deflate(Buffer.from(HIT_BODY, 'utf8'));
        const r = await send('/mp/v1/x', wire, 'deflate');
        assert.equal(r.status, 200);
        const up = lastRec();
        assert.equal(up.bodyBuf.subarray(0, 1).toString('hex'), '78', '上游应收到 zlib 包装的 deflate 压缩体（CMF=0x78，非明文）');
        assert.ok(DECOMPRESS.deflate(up.bodyBuf).equals(SPLICED_BUF),
            '解压后应逐字节等于明文 splice 产物：model 改写为 target_model，空白/键序等其余字节保留');
        assert.ok(!up.bodyBuf.equals(wire), '出站应是改写后重编码的新压缩字节');
        const upH = headerMap(up.rawHeaders);
        assert.equal(upH['content-encoding'], 'deflate', '真压缩链的 content-encoding 头应保留');
        assert.equal(upH['content-length'], String(up.bodyBuf.length), 'content-length 应按出站压缩字节数重算');
    });

    it('档3a × br：上游收到按原链重编码的 br 改写体——解压后=splice 产物，CE 保留，CL=出站压缩字节数', async () => {
        const wire = COMPRESS.br(Buffer.from(HIT_BODY, 'utf8'));
        const r = await send('/mp/v1/x', wire, 'br');
        assert.equal(r.status, 200);
        const up = lastRec();
        assert.notEqual(up.bodyBuf.subarray(0, 1).toString('hex'), '7b', '上游应收到 br 压缩体（首字节非明文 "{"；br 无固定魔数）');
        assert.ok(DECOMPRESS.br(up.bodyBuf).equals(SPLICED_BUF),
            '解压后应逐字节等于明文 splice 产物');
        assert.ok(!up.bodyBuf.equals(wire), '出站应是改写后重编码的新压缩字节');
        const upH = headerMap(up.rawHeaders);
        assert.equal(upH['content-encoding'], 'br', '真压缩链的 content-encoding 头应保留');
        assert.equal(upH['content-length'], String(up.bodyBuf.length), 'content-length 应按出站压缩字节数重算');
    });

    it('谎报（头声明 gzip 实为明文）× 档3a：按明文 splice、删 Content-Encoding、明文出站', async () => {
        // brief 此格写作「400」与其括注（严格校验通过、按明文 splice、明文发出）及 plan 契约
        // （一层未解成且原文过严格校验 → 按明文处理）相矛盾，按 plan 判 200
        const r = await send('/mp/v1/x', Buffer.from(HIT_BODY, 'utf8'), 'gzip');
        assert.equal(r.status, 200, '谎报但原文是合法 JSON：按明文处理放行，不 400');
        const up = lastRec();
        assert.ok(up.bodyBuf.equals(SPLICED_BUF), '应按明文 splice：model 改写、其余字节逐字保留，明文出站');
        const upH = headerMap(up.rawHeaders);
        assert.equal(upH['content-encoding'], undefined, '谎报链出站必须删 content-encoding（明文不得配压缩头）');
        assert.equal(upH['content-length'], String(SPLICED_BUF.length), 'content-length 应为明文字节数');
    });

    it('谎报（头声明 gzip 实为明文）× 档3b 转换：上游收到明文转换产物，content-encoding 头已删、CL=明文字节数', async () => {
        // 与 ⑧ 的「档3b × 真压缩体」互补：真压缩走解压→转换→重编码，谎报走明文→转换→不重压。
        // 上游侧字节断言对着本 describe 的 Buffer 记录上游（/ct 指向）。
        const r = await send('/ct/v1/messages', Buffer.from(CONV_BODY, 'utf8'), 'gzip');
        assert.equal(r.status, 200, '谎报但原文是合法 JSON：按明文处理放行，不 400');
        const up = lastRec();
        assert.notEqual(up.bodyBuf.subarray(0, 2).toString('hex'), '1f8b', '上游应收到明文转换产物（非 gzip 字节）');
        const sent = JSON.parse(up.bodyBuf.toString('utf8'));
        assert.equal(sent.model, 'claude-x', '解包应为转换产物的模型名');
        assert.deepEqual(sent.messages, [{ role: 'user', content: 'hi' }], '应为 OpenAI 形态的转换产物');
        const upH = headerMap(up.rawHeaders);
        assert.equal(upH['content-encoding'], undefined, '谎报链出站必须删 content-encoding（明文不得配压缩头）');
        assert.equal(upH['content-length'], String(up.bodyBuf.length), 'content-length 应为明文字节数');
    });

    it('部分谎报（声明 gzip, br 实际只 br 压缩）× 档2：400 Invalid JSON body，上游零转发', async () => {
        const before = records.length;
        const wire = COMPRESS.br(Buffer.from(MISS_BODY, 'utf8'));
        const r = await send('/mp/v1/x', wire, 'gzip, br'); // 逆序先解 br 得明文，gzip 层已无压缩字节可解
        assert.equal(r.status, 400, '解一层后失败=声明链不完整，不得剥头转发矛盾报文，直接拒');
        assert.deepEqual(JSON.parse(r.body), { error: 'Invalid JSON body' });
        assert.equal(records.length, before, '400 分支不得向上游发请求');
    });

    it('坏 gzip（魔数对、内容坏）× 档2：400 Invalid JSON body，上游零转发', async () => {
        const before = records.length;
        const wire = COMPRESS.gzip(Buffer.from(MISS_BODY, 'utf8'));
        wire[wire.length - 1] ^= 0xff; // 破坏尾部 CRC32：解压必败、魔数仍对（计入谎报形态）
        const r = await send('/mp/v1/x', wire, 'gzip');
        assert.equal(r.status, 400, '解压失败且原文（坏字节）非合法 JSON → 400');
        assert.deepEqual(JSON.parse(r.body), { error: 'Invalid JSON body' });
        assert.equal(records.length, before, '400 分支不得向上游发请求');
    });

    it('gzip 炸弹（解压输出 128MB 超 100MB 上限）× 档2：413 Payload too large（maxOutputLength 生效）', async () => {
        const before = records.length;
        // brief 原定 64MB 夹具实测不触发上限（64MB < MAX_BODY_SIZE=100MB，解压成功 → 非法 JSON 400），
        // 「413/maxOutputLength 生效」这格的夹具须解压输出超上限：128MB 全空格（线上仅 ~127KB）
        const wire = zlib.gzipSync(Buffer.alloc(128 * 1024 * 1024, 0x20));
        const r = await send('/mp/v1/x', wire, 'gzip');
        assert.equal(r.status, 413, '解压输出超 100MB 上限必须被 maxOutputLength 拦为 413，不炸内存');
        assert.deepEqual(JSON.parse(r.body), { error: 'Payload too large' });
        assert.equal(records.length, before, '413 分支不得向上游发请求');
    });

    it('对照：解压输出 64MB（< 100MB 上限）的高压缩体 × 档2 → 解压闸不触发，按非法 JSON 400', async () => {
        // brief 字面夹具（64MB 空格）的真实行为：解压在限内成功，明文非 JSON → 严格校验 400。
        // 钉住这条边界：解压闸只拦「解压输出超上限」，不拦「压缩比高」本身
        const before = records.length;
        const wire = zlib.gzipSync(Buffer.alloc(64 * 1024 * 1024, 0x20));
        const r = await send('/mp/v1/x', wire, 'gzip');
        assert.equal(r.status, 400, '解压输出在限内：64MB 空格非合法 JSON → 400（不是 413）');
        assert.deepEqual(JSON.parse(r.body), { error: 'Invalid JSON body' });
        assert.equal(records.length, before, '400 分支不得向上游发请求');
    });
});
