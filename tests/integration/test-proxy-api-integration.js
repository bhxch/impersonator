// test-proxy-api-integration.js
// 代理转发主链路「契约面」集成测试:拉起 mock 上游 + 被测服务(bun 跑 src/impersonator.js),
// 直接打 HTTP,断言精确的状态码 / 响应头 / 上游实际收到的请求内容(method/path/headers/body)。
//
// 覆盖范围(全部为 src/impersonator.js 主 server handler 的契约面):
//   ① 端点匹配与入站鉴权:404 Endpoint not found / 401 Unauthorized(路径存在但凭据不符,
//      与 404 语义区分)/ inboundApiKey 入站认证 / Bearer+ApiKey 双凭据 OR 语义
//   ② 请求体解析:400 Invalid JSON body / 413 Payload too large(>100MB)/ 上游零转发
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
//
// 怎么跑(本文件独占端口段 27700 起,避免与并行跑的其它集成测试文件撞端口):
//   cd /share/rw/repo/tools/impersonator && node --test tests/integration/test-proxy-api-integration.js
//
// 依赖:
//   - tests/helpers/mock-harness.js(共享脚手架:startMockUpstream / startService / headersToObject)
//   - tools/mock-backend.js(mock 上游,用规则声明预置响应)
//   - 本机需安装 bun(被测服务以 bun 运行 src/impersonator.js)
//
// 关于夹具的两点说明:
//   ① mock 上游的记录形态是 {path(=URL 的 pathname,不含查询串), headers(Node 已把键名小写化)},
//      无法表达「查询串透传」「出站头键名大小写保真」两项契约,故这两组用例另起一个本文件内的
//      原始上游记录器(raw-recorder),记录 req.url 与 req.rawHeaders(保留头名原始大小写)。
//   ② hop-by-hop 用例要发 Node HTTP 客户端不允许发的头(trailer/keep-alive 等),故用裸 socket 发原始报文。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const h = require('../helpers/mock-harness');

// 本文件独占端口段:脚手架从 portBase 起探测空闲端口,每个 describe 递增 10 避免自撞
const PORT_BASE = 27700;

// ---------- 本文件内的两个小工具 ----------

/**
 * 原始上游记录器:记录 req.url(含查询串)与 req.rawHeaders(保留头名原始大小写)。
 * mock 上游的记录形态表达不了这两项契约,故本文件自建。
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
 * 也无法设置头名大小写)。返回 {status, headers, body}。
 */
function request(baseUrl, pathname, { method = 'GET', headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(pathname, baseUrl);
        const hdrs = { ...headers };
        if (body != null && !Object.keys(hdrs).some(k => k.toLowerCase() === 'content-length')) {
            hdrs['Content-Length'] = Buffer.byteLength(body);
        }
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: hdrs }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            }));
        });
        req.on('error', reject);
        if (body != null) req.write(body);
        req.end();
    });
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

/** 发一个超大 JSON 体(>100MB),用于验证代理路径的 413;服务端回 413 后会主动断链,写侧报错属预期 */
function sendOversizeJson(baseUrl, pathname, totalBytes) {
    return new Promise((resolve, reject) => {
        const u = new URL(pathname, baseUrl);
        let responded = false;
        const req = http.request({
            hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST',
            headers: { 'Content-Type': 'application/json' },
        }, res => {
            responded = true;
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', e => { if (!responded) reject(e); }); // 响应已到后的写侧 EPIPE 忽略
        const chunk = Buffer.alloc(1024 * 1024, 0x61); // 1MB 一块,共 101MB
        let sent = 0;
        const write = () => {
            while (sent * chunk.length < totalBytes) {
                sent++;
                if (!req.write(chunk)) { req.once('drain', write); return; }
            }
            req.end();
        };
        write();
    });
}

/** 扁平 header 数组 → 对象(取头名原样的小写形式),便于按名断言 */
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
        assert.equal(mock.requests().length, before, '401 分支不得向上站发请求');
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

// ---------- ② 请求体解析与体积上限 ----------

describe('代理路径请求体解析(400 Invalid JSON body / 413 Payload too large)', () => {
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

    it('POST application/json 正文非法 → 400 Invalid JSON body,上游零转发', async () => {
        const before = mock.requests().length;
        const r = await fetch(`${svc.baseUrl}/bd/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{bad',
        });
        assert.equal(r.status, 400, '非法 JSON 正文应 400');
        assert.deepEqual(await r.json(), { error: 'Invalid JSON body' });
        assert.equal(mock.requests().length, before, 'JSON 解析失败不得向上游发请求');
    });

    it('POST application/json 正文超 100MB → 413 Payload too large,上游零转发', async () => {
        const before = mock.requests().length;
        const r = await sendOversizeJson(svc.baseUrl, '/bd/v1/chat/completions', 101 * 1024 * 1024);
        assert.equal(r.status, 413, '超过 MAX_BODY_SIZE(100MB) 应 413');
        assert.deepEqual(JSON.parse(r.body), { error: 'Payload too large' });
        assert.equal(mock.requests().length, before, '413 分支不得向上游发请求');
    });

    it('对照:POST application/json 正文合法 → 200 且上游收到逐字节相同的正文', async () => {
        const before = mock.requests().length;
        const body = JSON.stringify({ model: 'm-1', messages: [{ role: 'user', content: 'hi' }] });
        const r = await fetch(`${svc.baseUrl}/bd/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
        });
        assert.equal(r.status, 200);
        const reqs = mock.requests();
        assert.equal(reqs.length, before + 1, '合法 JSON 应转发一次');
        assert.equal(reqs[reqs.length - 1].body, body, '上游收到的正文应与入站逐字节相同');
    });
});

// ---------- ③ 出站请求头构造 ----------

describe('出站请求头构造(hop-by-hop 剥离 / Host / 凭据大小写保真 / Content-Length / Accept-Encoding)', () => {
    let rec = null;
    let svc = null;
    const BACKEND_KEY = 'sk-BACKEND-key-123';

    before(async () => {
        rec = startRawRecorder();
        const recPort = await rec.listen();
        svc = await h.startService({
            portBase: PORT_BASE + 20,
            backends: {
                rec: { target: `http://127.0.0.1:${recPort}`, protocol: 'openai' },
                keyed: { target: `http://127.0.0.1:${recPort}`, protocol: 'openai', apiKey: BACKEND_KEY },
            },
            endpoints: [
                { path: '/hd', default_backend: 'rec' },                                                      // 直连,后端无 apiKey
                { path: '/hk', default_backend: 'keyed' },                                                    // 直连,后端有 apiKey
                { path: '/hc', protocol: 'anthropic-compat', default_backend: 'keyed', stripPathPrefix: true }, // 协议转换
            ],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (rec) await rec.close();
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
        const up = headerMap(rec.records[rec.records.length - 1].rawHeaders);
        for (const h of ['te', 'trailer', 'proxy-authorization', 'keep-alive', 'upgrade']) {
            assert.equal(up[h], undefined, `hop-by-hop 头 ${h} 不得透传给上游`);
        }
        assert.notEqual(up.connection, 'close', '入站 connection 不得原样透传(上游看到的是 Node 自身的 keep-alive)');
        assert.equal(up['x-custom'], 'keep', '非 hop-by-hop 头应原样透传');
    });

    it('出站 Host 头只含主机名、不含端口', async () => {
        await request(svc.baseUrl, '/hd/v1/x');
        const up = headerMap(rec.records[rec.records.length - 1].rawHeaders);
        assert.equal(up.host, '127.0.0.1', '出站 Host 应为后端主机名(不含端口)');
    });

    it('入站 authorization 键名与方案前缀大小写保真,值被换成后端 apiKey', async () => {
        await request(svc.baseUrl, '/hk/v1/x', { headers: { authorization: 'bearer client-tok' } });
        const raw = rec.records[rec.records.length - 1].rawHeaders;
        const idx = raw.findIndex(k => k.toLowerCase() === 'authorization');
        assert.notEqual(idx, -1, '出站应有 authorization 头');
        assert.equal(raw[idx], 'authorization', '出站头键名应保留客户端的原始大小写(小写)');
        assert.equal(raw[idx + 1], `bearer ${BACKEND_KEY}`, '出站方案前缀(bearer)与后端 key 应拼接');
        assert.equal(raw.filter(k => k.toLowerCase() === 'authorization').length, 1, '不得同时出现两种大小写的 authorization');
    });

    it('入站 x-api-key 的原始键名大小写保真,值被换成后端 apiKey', async () => {
        await request(svc.baseUrl, '/hk/v1/x', { headers: { 'X-API-KEY': 'client-key' } });
        const raw = rec.records[rec.records.length - 1].rawHeaders;
        const idx = raw.findIndex(k => k.toLowerCase() === 'x-api-key');
        assert.notEqual(idx, -1, '出站应有 x-api-key 头');
        assert.equal(raw[idx], 'X-API-KEY', '出站头键名应保留客户端的原始大小写(大写)');
        assert.equal(raw[idx + 1], BACKEND_KEY, 'x-api-key 值应被替换为后端 apiKey');
    });

    it('后端配了 apiKey 但客户端未带任何凭据 → 出站不带任何凭据头(当前实际行为)', async () => {
        await request(svc.baseUrl, '/hk/v1/x');
        const up = headerMap(rec.records[rec.records.length - 1].rawHeaders);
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
        const rec0 = rec.records[rec.records.length - 1];
        const up = headerMap(rec0.rawHeaders);
        const sent = JSON.parse(rec0.body);
        assert.deepEqual(sent.messages, [
            { role: 'system', content: 'You are helpful' },
            { role: 'user', content: 'hi' },
        ], '上游应收到转换后的 OpenAI 形态正文');
        assert.equal(Number(up['content-length']), Buffer.byteLength(rec0.body), '出站 Content-Length 应等于转换后正文字节数');
        assert.notEqual(Number(up['content-length']), Buffer.byteLength(orig), '出站 Content-Length 不应沿用入站正文长度');
    });

    it('协议转换:入站 x-api-key 转成 Authorization: Bearer <后端key>,且不再出站 x-api-key', async () => {
        await request(svc.baseUrl, '/hc/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': 'client-key' },
            body: JSON.stringify({ model: 'claude-x', max_tokens: 10, messages: [] }),
        });
        const raw = rec.records[rec.records.length - 1].rawHeaders;
        const up = headerMap(raw);
        assert.equal(up.authorization, `Bearer ${BACKEND_KEY}`, '转换端点应把 x-api-key 转成 Authorization: Bearer <后端key>');
        assert.equal(up['x-api-key'], undefined, '转换端点出站不得再带 x-api-key');
        const authIdx = raw.findIndex(k => k.toLowerCase() === 'authorization');
        assert.equal(raw[authIdx], 'Authorization', '转换端点新建的凭据头用标准大小写 Authorization');
    });

    it('Accept-Encoding:直连端点原样保留,协议转换端点删除', async () => {
        await request(svc.baseUrl, '/hd/v1/x', { headers: { 'accept-encoding': 'gzip, deflate' } });
        const direct = headerMap(rec.records[rec.records.length - 1].rawHeaders);
        assert.equal(direct['accept-encoding'], 'gzip, deflate', '直连端点应原样保留 accept-encoding');

        await request(svc.baseUrl, '/hc/v1/x', { headers: { 'accept-encoding': 'gzip, deflate' } });
        const conv = headerMap(rec.records[rec.records.length - 1].rawHeaders);
        assert.equal(conv['accept-encoding'], undefined, '协议转换端点应删除 accept-encoding(正文需重新序列化)');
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

    before(async () => {
        mock = await h.startMockUpstream([
            { pathPrefix: '/cv/v1/chat/completions', status: 200, body: OPENAI_OK },
            { pathPrefix: '/cv/text', status: 200, headers: { 'Content-Type': 'text/plain' }, body: 'not json at all' },
            { pathPrefix: '/cv/err', status: 500, body: { error: { message: 'boom' } } },
        ]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 70,
            endpoints: [{ path: '/cv', protocol: 'anthropic-compat', default_backend: 'mock' }],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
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
        const r = await request(svc.baseUrl, '/cv/err', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'claude-x', max_tokens: 10, messages: [] }),
        });
        assert.equal(r.status, 500, '状态码应保持上游值');
        assert.deepEqual(JSON.parse(r.body), { type: 'error', error: { type: 'api_error', message: 'boom' } },
            '错误响应应转成 Anthropic 错误格式');
    });

    it('上游返回非 JSON 正文 → 客户端逐字节收到上游原文(不 500、不空体)', async () => {
        const r = await request(svc.baseUrl, '/cv/text', {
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
