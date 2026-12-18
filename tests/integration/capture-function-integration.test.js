// capture-function-integration.test.js
// 抓包与归档链路的**功能测试**（管理员视角的端到端业务闭环）。
//
// 怎么跑（确切命令）：
//   bun test tests/integration/capture-function-integration.test.js
//
// 覆盖什么：
//   1) 完整业务闭环：开窗 → 打三种形态流量（JSON / SSE 事件流 / Anthropic↔OpenAI 转换）→
//      停窗 → 落盘 → 归档文件列表可见 → 索引出记录 → 取正文（四侧 + 权威协议信号头）→
//      正文搜索命中 → 导出下载（回盘上原样行文本）。每一步都断言具体状态码/字段/字节。
//   2) 窗口续期：extend 把 expiresAt 推后；原窗口内的请求仍落在同一个抓包文件里。
//   3) 强制落盘 flush：收尾后文件**立即可读**；之后继续写走新序号文件，旧文件字节不被追加。
//   4) 关闭态：代理请求照常转发，但一条抓包记录都不产生（开关前后记录条数对比）。
//   5) 未配 CAPTURE_DIR：开窗被拒（403），但停窗仍成功（200）——否则窗口永远收不了尾。
//   6) 崩溃残留：目录里已有同名 capture-<day>-001.zst 时，新记录顺延到 002，残留文件字节不变。
//
// 依赖什么夹具：
//   - tests/helpers/mock-harness.js：起 mock 上游（内联 tools/mock-backend.js）+ 起被测服务
//     （src/impersonator.js，bun 运行时），并提供 login / sudo / waitFor 等。
//   - 上游用 mock-backend 规则区分流量：/plain（JSON）、/sse（SSE 事件流）、/conv（转换）、
//     /fail（500）。各请求体/响应体带唯一标记，断言能定位到具体记录。
//   - 端口：本文件独占 26599 起的端口段（bun test 逐文件串行跑；各文件仍独占一段，避免与残留服务或手工并发跑撞端口）。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('node:http');
const os = require('os');
const path = require('path');
const zlib = require('node:zlib');

const h = require('../helpers/mock-harness');
const captureMod = require('../../src/capture'); // 只取 dayStr：文件名日期段与生产同口径

const PASSWORD = 'cap-fn-pass-123';
const SUDO_PASS = 'cap-fn-sudo-456';
const PORT_BASE = 26599; // 本文件独占端口段（与其他测试文件隔离）

// 当日抓包文件名（生产口径：capture-<day>-<seq 三位补零>.zst）
const captureName = (seq) => `capture-${captureMod.dayStr()}-${String(seq).padStart(3, '0')}.zst`;

// ---------------------------------------------------------------------------
// mock 上游规则：每个路径一种可区分的响应形态
// ---------------------------------------------------------------------------

// 直连 JSON 响应（OpenAI 形态）
const PLAIN_RESP = {
    id: 'chatcmpl-plain', object: 'chat.completion', created: 1, model: 'gpt-4o',
    choices: [{ index: 0, message: { role: 'assistant', content: 'PLAIN-OK' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
};
// 转换场景：上游仍是 OpenAI 形态，由被测服务转成 Anthropic 形态下发给客户端
const CONV_RESP = {
    id: 'chatcmpl-conv', object: 'chat.completion', created: 1, model: 'gpt-4o',
    choices: [{ index: 0, message: { role: 'assistant', content: 'CONV-OK' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
};

const MOCK_RULES = [
    { method: 'POST', path: '/plain/v1/chat/completions', status: 200, body: PLAIN_RESP },
    {
        method: 'POST', path: '/sse/v1/chat/completions', status: 200,
        // count=1：正文整段下发（不切片），保证响应体里能原样搜到标记
        sse: { family: 'anthropic', count: 1, text: 'SSE-MARKER-XYZ', usage: { inputTokens: 7, outputTokens: 3 } },
    },
    { method: 'POST', path: '/conv/v1/chat/completions', status: 200, body: CONV_RESP },
    { method: 'POST', path: '/fail/v1/chat/completions', status: 500, body: { error: { message: 'UPSTREAM-FAIL-MARKER' } } },
];

// 端点：/plain、/sse、/fail 直连透传；/conv 是 anthropic-compat 入口（→ openai 上游，走转换）
const ENDPOINTS = [
    { path: '/plain', default_backend: 'mock', protocol: 'openai' },
    { path: '/sse', default_backend: 'mock', protocol: 'openai' },
    { path: '/conv', default_backend: 'mock', protocol: 'anthropic' },
    { path: '/fail', default_backend: 'mock', protocol: 'openai' },
];

// 客户端请求体：各带唯一标记，便于在归档里按正文定位到具体记录。
// plain 那条刻意带非 ASCII（中文）：抓包链路的字节数口径（Content-Length /
// X-Capture-Bytes / 盘上字节）必须按 UTF-8 字节算，按字符数算的回归会被抓出来。
const REQ = {
    plain: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hello-plain 中文标记' }] },
    sse: { model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'hello-sse' }] },
    conv: { model: 'claude-3-5', max_tokens: 16, messages: [{ role: 'user', content: 'hello-conv' }] },
    fail: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hello-fail' }] },
    gz: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hello-gz' }] },
};

// 入站凭据：盘上必须是掩码形态，不得留明文（Bearer 前缀按生产口径保留）
const RAW_AUTH = 'Bearer sk-secret-token-1234567890';
const MASKED_AUTH = 'Bearer sk-s...7890'; // maskToken：前 4 + '...' + 后 4，Bearer 前缀原样保留

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

// 轮询直到 fn 不再抛错，并返回最后一次 fn 的返回值（脚手架的 waitFor 不回传值）
async function waitValue(fn, timeoutMs, label) {
    let out;
    await h.waitFor(async () => { out = await fn(); }, timeoutMs, label);
    return out;
}

// 调管理接口：返回 {status, json, text, headers}；json 解析失败时为 null（保留原文）
async function adminReq(baseUrl, pathname, { method = 'GET', body, cookie } = {}) {
    const init = { method, headers: {} };
    if (cookie) init.headers.Cookie = cookie;
    if (body !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${pathname}`, init);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应（导出原文等）保留 text */ }
    return { status: res.status, json, text, headers: res.headers };
}

// 打一次代理流量，返回 {status, text, headers}
async function proxyPost(baseUrl, p, body, headers = {}) {
    const res = await fetch(`${baseUrl}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text(), headers: res.headers };
}

// 扁平 header 数组 [k,v,k,v...] → 小写键对象
function headerMap(flat) {
    const out = {};
    for (let i = 0; i + 1 < flat.length; i += 2) out[String(flat[i]).toLowerCase()] = flat[i + 1];
    return out;
}

// 读一个已收尾的抓包文件（zstd）→ 明文
function readZstText(file) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        fs.createReadStream(file)
            .pipe(zlib.createZstdDecompress())
            .on('data', c => chunks.push(c))
            .on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
            .on('error', reject);
    });
}

// 明文 → 物理行数组（每条抓包记录一行 JSON）
function splitLines(text) {
    return text.split('\n').filter(l => l.length > 0);
}

// 小型 gzip 上游：mock-backend 规则不支持压缩响应，压缩形态在测试内自建——
// 回 gzip(PLAIN_RESP) + content-encoding: gzip 头；记录收到的请求供断言（仿 startRawRecorder）
function startGzipUpstream() {
    const records = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            records.push({ path: req.url, body: Buffer.concat(chunks).toString('utf8') });
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
            res.end(zlib.gzipSync(Buffer.from(JSON.stringify(PLAIN_RESP), 'utf8')));
        });
    });
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => resolve({
            baseUrl: `http://127.0.0.1:${server.address().port}`,
            records: () => records.slice(),
            close: () => new Promise(done => {
                if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
                server.close(done);
            }),
        }));
    });
}

// 起一套被测环境（mock 上游 + 服务实例 + 登录/提权 cookie）
async function boot(portBase, { captureDir, env = {}, endpoints = ENDPOINTS, extraBackends = {} } = {}) {
    const mock = await h.startMockUpstream(MOCK_RULES);
    const svc = await h.startService({
        mock,
        backends: { mock: { target: mock.baseUrl, protocol: 'openai' }, ...extraBackends },
        endpoints,
        portBase,
        env: Object.assign({
            ADMIN_PASSWORD: PASSWORD,
            SUDO_PASSWORD: SUDO_PASS,
            CAPTURE_DIR: captureDir,
            ENV_FILE: '',
            ENDPOINTS_FILE: '',
        }, env),
    });
    const adminCookie = await h.login(svc.baseUrl, PASSWORD);
    const sudoCookie = await h.sudo(svc.baseUrl, SUDO_PASS);
    return {
        mock,
        svc,
        adminCookie,
        sudoCookie,
        both: `${adminCookie}; ${sudoCookie}`, // 管理接口：会话 + sudo 两把钥匙
        baseUrl: svc.baseUrl,
        async stop() {
            await svc.stop();
            await mock.close();
        },
    };
}

// ===========================================================================
// 1) 完整业务闭环
// ===========================================================================
describe('抓包观测完整闭环（开窗 → 流量 → 停窗 → 落盘 → 归档检索 → 导出）', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-capfn-'));
    const captureDir = path.join(tmp, 'impersonator'); // 末段恰为 impersonator → 专属目录
    let env = null;
    let gzUp = null; // gzip 响应上游（mock 规则不支持压缩 → 自建，/gz 端点指向它）

    before(async () => {
        gzUp = await startGzipUpstream();
        env = await boot(PORT_BASE, {
            captureDir,
            endpoints: [...ENDPOINTS, { path: '/gz', default_backend: 'gz' }],
            extraBackends: { gz: { target: gzUp.baseUrl, protocol: 'openai' } },
        });
    });

    after(async () => {
        if (env) await env.stop();
        if (gzUp) await gzUp.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('开窗：POST /capture 返回 ok 与未来 expiresAt，config 同步报 enabled', async () => {
        const before0 = Date.now();
        const r = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { durationMin: 10 }, cookie: env.both,
        });
        assert.equal(r.status, 200, '开窗应 200');
        assert.equal(r.json.ok, true, '开窗应回 ok:true');
        assert.ok(Number.isFinite(r.json.expiresAt), 'expiresAt 应是毫秒时间戳');
        // 10 分钟窗口：截止时刻应落在 now+10min 附近（容忍 5s 时钟/处理偏差）
        const delta = r.json.expiresAt - before0;
        assert.ok(delta > 9 * 60 * 1000 && delta <= 10 * 60 * 1000 + 5000,
            `expiresAt 应约等于 now+10min，实际差 ${delta}ms`);

        const cfg = await adminReq(env.baseUrl, '/_admin/api/config', { cookie: env.adminCookie });
        assert.equal(cfg.status, 200, 'config 应 200');
        assert.equal(cfg.json.capture.available, true, '配了 CAPTURE_DIR → available true');
        assert.equal(cfg.json.capture.enabled, true, '开窗后 config 应报 enabled');
        assert.equal(cfg.json.capture.expiresAt, r.json.expiresAt, 'config.expiresAt 应与开窗响应一致');

        const st = await adminReq(env.baseUrl, '/_admin/api/capture/stream?since=0', { cookie: env.adminCookie });
        assert.equal(st.status, 200, 'stream 应 200');
        assert.equal(st.json.enabled, true, 'stream 应报窗口已开');
        assert.equal(st.json.expiresAt, r.json.expiresAt, 'stream.expiresAt 应与开窗响应一致');
    });

    it('三种形态流量正常转发：上游收到可区分的请求，客户端拿到对应形态的响应', async () => {
        // 先轮询一次 stream：noteStreamPoll 打开内存缓冲的惰性窗口（无人轮询时记录不入内存）
        const warm = await adminReq(env.baseUrl, '/_admin/api/capture/stream?since=0', { cookie: env.adminCookie });
        assert.equal(warm.status, 200, 'stream 应 200');

        const plain = await proxyPost(env.baseUrl, '/plain/v1/chat/completions', REQ.plain,
            { Authorization: RAW_AUTH });
        assert.equal(plain.status, 200, '直连 JSON 应 200');
        assert.equal(JSON.parse(plain.text).choices[0].message.content, 'PLAIN-OK', '直连应原样转发上游 JSON');

        const sse = await proxyPost(env.baseUrl, '/sse/v1/chat/completions', REQ.sse);
        assert.equal(sse.status, 200, 'SSE 应 200');
        assert.match(sse.headers.get('content-type') || '', /text\/event-stream/, 'SSE 响应类型应为 event-stream');
        assert.match(sse.text, /SSE-MARKER-XYZ/, 'SSE 响应体应含上游标记');
        assert.match(sse.text, /message_start/, 'Anthropic 形态事件流应含 message_start');

        const conv = await proxyPost(env.baseUrl, '/conv/v1/messages', REQ.conv);
        assert.equal(conv.status, 200, '转换请求应 200');
        const convJson = JSON.parse(conv.text);
        assert.equal(convJson.type, 'message', '客户端应收到 Anthropic 形态（上游是 OpenAI 形态）');
        assert.equal(convJson.content[0].text, 'CONV-OK', '转换后正文应来自上游');
        assert.equal(convJson.usage.input_tokens, 10, 'usage 应按 Anthropic 口径换算');
        assert.equal(convJson.usage.output_tokens, 5, 'usage 输出 token 应来自上游 completion_tokens');

        const fail = await proxyPost(env.baseUrl, '/fail/v1/chat/completions', REQ.fail);
        assert.equal(fail.status, 500, '上游 500 应原样透传给客户端');
        assert.equal(JSON.parse(fail.text).error.message, 'UPSTREAM-FAIL-MARKER', '错误正文应原样透传');

        // gzip 响应上游：客户端拿到的应是解压后的上游 JSON（主链路不因压缩变形）
        const gz = await proxyPost(env.baseUrl, '/gz/v1/chat/completions', REQ.gz);
        assert.equal(gz.status, 200, 'gzip 响应请求应 200');
        assert.equal(JSON.parse(gz.text).choices[0].message.content, 'PLAIN-OK', '客户端应拿到解压后的上游 JSON');
        assert.equal(gzUp.records().length, 1, 'gzip 上游应恰好收到这条请求');

        // 上游侧：四条请求路径各不相同，转换请求的 /messages 已被改写成 /chat/completions
        const up = env.mock.requests();
        assert.equal(up.length, 4, '上游应收到 4 条请求');
        assert.deepEqual(up.map(r => r.path), [
            '/plain/v1/chat/completions',
            '/sse/v1/chat/completions',
            '/conv/v1/chat/completions',
            '/fail/v1/chat/completions',
        ], '上游路径应可区分：转换请求的 /messages 已被改写为 /chat/completions');
        assert.match(up[2].body, /"messages"/, '转换请求发往上游的应是 OpenAI 形态');
    });

    it('观测页内存列表：只给元数据投影（不含 headers/body），五条记录可定位', async () => {
        // 记录组装是异步的：轮询到 5 条记录全部入内存缓冲
        const st = await waitValue(async () => {
            const r = await adminReq(env.baseUrl, '/_admin/api/capture/stream?since=0', { cookie: env.adminCookie });
            assert.equal(r.status, 200, 'stream 应 200');
            assert.equal(r.json.entries.length, 5, '应看到 5 条抓包记录');
            return r;
        }, 10000, '抓包记录入内存缓冲');

        const e = st.json.entries;
        assert.deepEqual(e.map(x => x.method), ['POST', 'POST', 'POST', 'POST', 'POST'], '五条都应是 POST');
        assert.deepEqual(e.map(x => x.path), [
            '/plain/v1/chat/completions', '/sse/v1/chat/completions',
            '/conv/v1/messages', '/fail/v1/chat/completions', '/gz/v1/chat/completions',
        ], '路径应与实际请求一一对应');
        assert.deepEqual(e.map(x => x.status), [200, 200, 200, 500, 200], '状态码应与上游一致');
        assert.equal(e[1].stream, true, 'SSE 那条应标 stream=true');
        assert.equal(e[0].stream, false, 'JSON 那条不应标 stream');
        assert.equal(e[2].protocolConverted, true, '转换那条应标 protocolConverted=true');
        assert.equal(e[0].protocolConverted, false, '直连那条不应标 protocolConverted');
        assert.equal(e[0].captureFile, captureName(1), '直连那条应带上落盘文件名（归档深链用）');
        // Task 5 快路径抓包 model 回填：/fail 无 mappings 走快路径（网关不读 body），
        // finalize 时对 tee 收集的请求体扫顶层 model → modelRequested 应取请求体里的 gpt-4o
        assert.equal(e[3].modelRequested, 'gpt-4o', 'modelRequested 应取请求体里的模型名');

        // 列表视图只是元数据投影：绝不能带报文正文/头
        for (const entry of e) {
            for (const forbidden of ['requestBody', 'responseBody', 'clientResponseBody', 'upstreamRequestBody',
                'requestHeaders', 'responseHeaders', 'upstreamRequestHeaders']) {
                assert.equal(forbidden in entry, false, `列表条目不应带 ${forbidden}`);
            }
        }
        // 内容级防泄漏：整份响应文本里都不该出现正文标记或明文凭据
        // （逐字段断言挡不住"换了个字段名塞正文"这类回归）
        assert.equal(st.text.includes('hello-plain'), false, '列表响应不得含请求正文内容');
        assert.equal(st.text.includes('PLAIN-OK'), false, '列表响应不得含响应正文内容');
        assert.equal(st.text.includes(RAW_AUTH), false, '列表响应不得含明文凭据');
        assert.equal(st.json.activeFile, captureName(1), '窗口开着时应有活动文件');
    });

    it('停窗并落盘：归档文件列表可见，索引出五条记录（含 500 那条）', async () => {
        const stop = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { enabled: false }, cookie: env.both,
        });
        assert.equal(stop.status, 200, '停窗应 200');
        assert.equal(stop.json.ok, true, '停窗应回 ok:true');

        // 落盘是异步的（写队列排空 + 压缩帧收尾）：轮询到文件可读
        const files = await waitValue(async () => {
            const r = await adminReq(env.baseUrl, '/_admin/api/capture/files', { cookie: env.adminCookie });
            assert.equal(r.status, 200, 'files 应 200');
            assert.equal(r.json.available, true, '配了 CAPTURE_DIR → available true');
            const f = r.json.files.find(x => x.name === captureName(1));
            assert.ok(f, `归档文件列表应含 ${captureName(1)}`);
            assert.ok(f.bytes > 0, '收尾后文件字节数应 > 0（未收尾时是 0 字节）');
            assert.equal(f.active, false, '停窗后不应再标活动文件');
            assert.equal(f.seq, 1, '首个抓包文件序号应为 1');
            assert.equal(f.day, captureMod.dayStr(), '日期段应为当日');
            return r;
        }, 10000, '抓包文件落盘');

        assert.equal('dir' in files.json, false, 'files 响应不得回服务端抓包目录路径');
        assert.equal(files.json.files.length, 1, '本次只应产生一个抓包文件');

        const arch = await waitValue(async () => {
            const r = await adminReq(env.baseUrl, `/_admin/api/capture/archive?file=${captureName(1)}`,
                { cookie: env.adminCookie });
            assert.equal(r.status, 200, 'archive 应 200');
            assert.equal(r.json.state, 'ok', '收尾后的文件状态应是 ok');
            assert.equal(r.json.total, 5, '索引应出 5 条记录');
            return r;
        }, 10000, '归档索引可读');

        assert.equal(arch.json.totalAll, 5, 'totalAll（索引条数）应为 5');
        assert.equal(arch.json.badLines, 0, '不应有坏行');
        assert.equal(arch.json.truncated, false, '不应被截断');
        assert.deepEqual(arch.json.entries.map(x => x.line), [1, 2, 3, 4, 5], '行号应连续 1..5');
        assert.deepEqual(arch.json.entries.map(x => x.status), [200, 200, 200, 500, 200], '状态码应与上游一致');
        assert.equal(arch.json.entries[2].protocolConverted, true, '索引条目应带协议转换标记');
        assert.equal(arch.json.entries[1].stream, true, '索引条目应带流式标记');
        // 索引条目是轻量元数据：不带报文正文/头
        for (const entry of arch.json.entries) {
            for (const forbidden of ['requestBody', 'responseBody', 'requestHeaders', 'responseHeaders']) {
                assert.equal(forbidden in entry, false, `索引条目不应带 ${forbidden}`);
            }
        }
        // 内容级防泄漏：索引响应里不得出现任何一侧的正文内容或明文凭据
        assert.equal(arch.text.includes('hello-plain'), false, '索引响应不得含请求正文内容');
        assert.equal(arch.text.includes('PLAIN-OK'), false, '索引响应不得含响应正文内容');
        assert.equal(arch.text.includes('CONV-OK'), false, '索引响应不得含转换响应正文内容');
        assert.equal(arch.text.includes(RAW_AUTH), false, '索引响应不得含明文凭据');

        // 落盘的字节：凭据必须是掩码形态，且各侧正文都在
        const text = await readZstText(path.join(captureDir, captureName(1)));
        const lines = splitLines(text);
        assert.equal(lines.length, 5, '盘上应有 5 行记录');
        assert.equal(text.includes(RAW_AUTH), false, '盘上不得出现明文凭据');
        const first = JSON.parse(lines[0]);
        assert.equal(headerMap(first.requestHeaders).authorization, MASKED_AUTH, '入站凭据应掩码后落盘');
        assert.match(first.requestBody, /hello-plain/, '请求侧正文应落盘');
        assert.match(first.responseBody, /PLAIN-OK/, '上游响应侧正文应落盘');
        const convRec = JSON.parse(lines[2]);
        assert.match(convRec.upstreamRequestBody, /"messages"/, '转换记录的转换后请求体应落盘');
        assert.match(convRec.clientResponseBody, /"type":"message"/, '转换记录的客户端侧产物应落盘');

        // gzip 响应那条（按请求体标记定位）：落盘的是解压后明文，不是 gzip 乱码——
        // 页面/搜索/组装拿到 responseBody 即可直接按文本消费
        const gzRec = JSON.parse(lines.find(l => l.includes('hello-gz')));
        assert.doesNotThrow(() => JSON.parse(gzRec.responseBody), 'gzip 响应侧正文应为解压后明文（合法 JSON）');
        assert.equal(JSON.parse(gzRec.responseBody).choices[0].message.content, 'PLAIN-OK', '解压明文应含上游标记');
        assert.equal(gzRec.responseBodyTruncated, false, '未超上限不应标截断');
        assert.equal('responseBodyDecodeError' in gzRec, false, '解码成功不得带 DecodeError 字段');
        assert.equal(gzRec.responseBodyBytes, Buffer.byteLength(gzRec.responseBody, 'utf8'),
            '字节数应按解压后明文计');
    });

    it('记录详情与四侧正文：/archive/record 给完整记录，/body 按侧取正文并给协议信号头', async () => {
        const rec = await adminReq(env.baseUrl,
            `/_admin/api/capture/archive/record?file=${captureName(1)}&line=1`, { cookie: env.both });
        assert.equal(rec.status, 200, 'record 应 200');
        assert.equal(rec.json.id, 1, '第 1 行应是第 1 条记录');
        assert.equal(rec.json.method, 'POST', '记录方法应是 POST');
        assert.equal(rec.json.path, '/plain/v1/chat/completions', '记录路径应是原始请求路径');
        assert.equal(rec.json.status, 200, '记录状态码应是 200');
        assert.equal(rec.json.captureFile, captureName(1), '记录应带自己的落盘文件名');
        assert.match(rec.json.requestBody, /hello-plain/, '详情应含请求正文');
        assert.match(rec.json.responseBody, /PLAIN-OK/, '详情应含上游响应正文');
        assert.equal(headerMap(rec.json.requestHeaders).authorization, MASKED_AUTH, '详情里的凭据应是掩码形态');

        // 直连记录只有两侧正文：客户端侧/上游请求侧不存在 → 404 body unavailable
        const noClient = await adminReq(env.baseUrl,
            `/_admin/api/capture/body?id=1&side=clientResponse&file=${captureName(1)}`, { cookie: env.both });
        assert.equal(noClient.status, 404, '直连记录无客户端侧正文 → 404');
        assert.equal(noClient.json.error, 'body unavailable', '404 错误码应为 body unavailable');
        assert.equal(noClient.json.message, '该侧正文不可用', '404 应给中文原因');

        const noUpstream = await adminReq(env.baseUrl,
            `/_admin/api/capture/body?id=1&side=upstreamRequest&file=${captureName(1)}`, { cookie: env.both });
        assert.equal(noUpstream.status, 404, '直连记录无上游请求侧正文 → 404');
        assert.equal(noUpstream.json.error, 'body unavailable', '404 错误码应为 body unavailable');

        // 直连记录的响应侧：正文 + 权威协议信号头
        const resp = await adminReq(env.baseUrl,
            `/_admin/api/capture/body?id=1&side=response&file=${captureName(1)}`, { cookie: env.both });
        assert.equal(resp.status, 200, '响应侧正文应可取');
        assert.match(resp.text, /PLAIN-OK/, '响应侧正文应是上游原文');
        assert.equal(resp.headers.get('x-capture-side'), 'response', '应回 side 信号头');
        assert.equal(resp.headers.get('x-capture-truncated'), '0', '未截断应报 0');
        assert.equal(resp.headers.get('x-capture-bytes'), String(Buffer.byteLength(resp.text, 'utf8')),
            '字节数信号头应等于正文实际字节数');
        assert.equal(resp.headers.get('x-capture-endpoint-protocol'), 'passthrough',
            '端点协议信号头应为 passthrough（openai 入口归一后的值）');
        assert.equal(resp.headers.get('x-capture-backend-protocol'), 'openai', '后端协议信号头应为 openai');

        // 非 ASCII 正文：字节数口径必须按 UTF-8 字节算（按字符数算会偏小）
        const reqBody = await adminReq(env.baseUrl,
            `/_admin/api/capture/body?id=1&side=request&file=${captureName(1)}`, { cookie: env.both });
        assert.equal(reqBody.status, 200, '请求侧正文应可取');
        assert.match(reqBody.text, /hello-plain 中文标记/, '请求侧正文应是客户端原始请求体');
        assert.ok(reqBody.text.length < Buffer.byteLength(reqBody.text, 'utf8'),
            '本用例正文应含多字节字符（否则测不出字节/字符口径差）');
        assert.equal(reqBody.headers.get('x-capture-bytes'), String(Buffer.byteLength(reqBody.text, 'utf8')),
            '字节数信号头应按 UTF-8 字节算');
        assert.equal(reqBody.headers.get('content-length'), String(Buffer.byteLength(reqBody.text, 'utf8')),
            'Content-Length 应按 UTF-8 字节算');

        // 转换记录：四侧正文齐备
        const convReq = await adminReq(env.baseUrl,
            `/_admin/api/capture/body?id=3&side=request&file=${captureName(1)}`, { cookie: env.both });
        assert.equal(convReq.status, 200, '转换记录请求侧应可取');
        assert.match(convReq.text, /hello-conv/, '请求侧应是客户端原始 Anthropic 请求体');

        const convUp = await adminReq(env.baseUrl,
            `/_admin/api/capture/body?id=3&side=upstreamRequest&file=${captureName(1)}`, { cookie: env.both });
        assert.equal(convUp.status, 200, '转换记录上游请求侧应可取');
        assert.match(convUp.text, /"messages"/, '上游请求侧应是转换后的 OpenAI 形态');
        assert.equal(convUp.headers.get('x-capture-truncated'), '0', '上游请求侧从不截断，应恒为 0');

        const convResp = await adminReq(env.baseUrl,
            `/_admin/api/capture/body?id=3&side=response&file=${captureName(1)}`, { cookie: env.both });
        assert.equal(convResp.status, 200, '转换记录响应侧应可取');
        assert.match(convResp.text, /"object":"chat\.completion"/, '响应侧应是上游 OpenAI 原文');

        const convClient = await adminReq(env.baseUrl,
            `/_admin/api/capture/body?id=3&side=clientResponse&file=${captureName(1)}`, { cookie: env.both });
        assert.equal(convClient.status, 200, '转换记录客户端侧应可取');
        assert.match(convClient.text, /"type":"message"/, '客户端侧应是下发给客户端的 Anthropic 产物');
        assert.equal(convClient.headers.get('x-capture-endpoint-protocol'), 'anthropic-compat',
            '转换端点的协议信号头应为 anthropic-compat');
        assert.equal(convClient.headers.get('x-capture-truncated'), '0', '未截断应报 0');

        // SSE 那条：响应侧正文是事件流原文
        const sseBody = await adminReq(env.baseUrl,
            `/_admin/api/capture/body?id=2&side=response&file=${captureName(1)}`, { cookie: env.both });
        assert.equal(sseBody.status, 200, 'SSE 记录响应侧应可取');
        assert.match(sseBody.text, /SSE-MARKER-XYZ/, 'SSE 响应侧正文应含事件流标记');
    });

    it('正文搜索：命中行号与侧别；无命中时为空结果', async () => {
        const hit = await adminReq(env.baseUrl,
            `/_admin/api/capture/archive/search?file=${captureName(1)}&q=hello-plain`, { cookie: env.both });
        assert.equal(hit.status, 200, 'search 应 200');
        assert.equal(hit.json.total, 1, 'hello-plain 只应命中 1 处');
        assert.equal(hit.json.truncated, false, '未达上限不应报截断');
        assert.equal(hit.json.scannedLines, 5, '应扫过全部 5 行');
        assert.equal(hit.json.hits.length, 1, '命中条目应有 1 条');
        assert.equal(hit.json.hits[0].line, 1, '命中应在第 1 行');
        assert.equal(hit.json.hits[0].side, 'request', '命中侧应是请求侧');
        assert.match(hit.json.hits[0].snippet, /hello-plain/, '片段应含关键词');

        // 同一行多侧命中：固定侧别序 request → upstreamRequest → response → clientResponse
        const conv = await adminReq(env.baseUrl,
            `/_admin/api/capture/archive/search?file=${captureName(1)}&q=CONV-OK`, { cookie: env.both });
        assert.equal(conv.status, 200, 'search 应 200');
        assert.equal(conv.json.total, 2, 'CONV-OK 在上游响应侧与客户端侧各命中一次');
        assert.deepEqual(conv.json.hits.map(x => x.line), [3, 3], '两处命中应在同一行');
        assert.deepEqual(conv.json.hits.map(x => x.side), ['response', 'clientResponse'],
            '同行多侧命中应按固定侧别序排列');

        // 限定侧别
        const onlyClient = await adminReq(env.baseUrl,
            `/_admin/api/capture/archive/search?file=${captureName(1)}&q=CONV-OK&side=clientResponse`,
            { cookie: env.both });
        assert.equal(onlyClient.status, 200, '限定侧别应 200');
        assert.equal(onlyClient.json.total, 1, '限定客户端侧只应命中 1 处');
        assert.equal(onlyClient.json.hits[0].side, 'clientResponse', '命中侧应是客户端侧');

        const miss = await adminReq(env.baseUrl,
            `/_admin/api/capture/archive/search?file=${captureName(1)}&q=NO-SUCH-TOKEN-12345`, { cookie: env.both });
        assert.equal(miss.status, 200, '无命中仍应 200');
        assert.equal(miss.json.total, 0, '无命中 total 应为 0');
        assert.deepEqual(miss.json.hits, [], '无命中命中列表应为空');
    });

    it('导出下载：回盘上原样行文本（与盘上那一行逐字节一致）', async () => {
        const dl = await adminReq(env.baseUrl,
            `/_admin/api/capture/archive/record?file=${captureName(1)}&line=1&download=1`, { cookie: env.both });
        assert.equal(dl.status, 200, '导出应 200');
        assert.match(dl.headers.get('content-disposition') || '',
            /^attachment; filename="capture-capture-\d{8}-001\.zst-line-1\.json"$/,
            '导出应是 attachment 且文件名带文件与行号');
        assert.equal(dl.headers.get('x-content-type-options'), 'nosniff', '导出应带 nosniff');
        assert.equal(dl.headers.get('content-length'), String(Buffer.byteLength(dl.text, 'utf8')),
            'Content-Length 应等于实际字节数');

        const text = await readZstText(path.join(captureDir, captureName(1)));
        const lines = splitLines(text);
        assert.equal(dl.text, lines[0], '导出内容应与盘上第 1 行逐字节一致');
        assert.doesNotThrow(() => JSON.parse(dl.text), '导出内容应是合法 JSON');
        assert.equal(JSON.parse(dl.text).id, 1, '导出内容应是第 1 条记录');
    });
});

// ===========================================================================
// 2) 窗口续期
// ===========================================================================
describe('抓包窗口续期：extend 推后截止时刻，原窗口请求仍落同一文件', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-capfn-ext-'));
    const captureDir = path.join(tmp, 'impersonator');
    let env = null;

    before(async () => {
        env = await boot(PORT_BASE + 10, { captureDir });
    });

    after(async () => {
        if (env) await env.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('续期前后的请求落在同一个抓包文件里，expiresAt 被推后', async () => {
        const open = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { durationMin: 1 }, cookie: env.both,
        });
        assert.equal(open.status, 200, '开窗应 200');
        const expires1 = open.json.expiresAt;

        const before = await proxyPost(env.baseUrl, '/plain/v1/chat/completions', REQ.plain);
        assert.equal(before.status, 200, '续期前的请求应正常转发');

        const ext = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { durationMin: 5 }, cookie: env.both,
        });
        assert.equal(ext.status, 200, '续期应 200');
        assert.equal(ext.json.ok, true, '续期应回 ok:true');
        assert.ok(ext.json.expiresAt > expires1 + 3 * 60 * 1000,
            `续期后截止时刻应显著推后（原 ${expires1} → 新 ${ext.json.expiresAt}）`);

        const after = await proxyPost(env.baseUrl, '/plain/v1/chat/completions', REQ.plain);
        assert.equal(after.status, 200, '续期后的请求应正常转发');

        // 续期只是推后截止时刻，不切断写盘链 → 两条记录在同一个文件里
        const stop = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { enabled: false }, cookie: env.both,
        });
        assert.equal(stop.status, 200, '停窗应 200');

        const arch = await waitValue(async () => {
            const r = await adminReq(env.baseUrl, `/_admin/api/capture/archive?file=${captureName(1)}`,
                { cookie: env.adminCookie });
            assert.equal(r.status, 200, 'archive 应 200');
            assert.equal(r.json.state, 'ok', '收尾后文件应可读');
            assert.equal(r.json.total, 2, '续期前后两条记录应在同一文件里');
            return r;
        }, 10000, '归档索引可读');
        assert.deepEqual(arch.json.entries.map(x => x.line), [1, 2], '两条记录行号应为 1、2');

        const files = await adminReq(env.baseUrl, '/_admin/api/capture/files', { cookie: env.adminCookie });
        assert.equal(files.json.files.length, 1, '续期不应新开文件');
        assert.equal(files.json.files[0].name, captureName(1), '续期前后同属第一个抓包文件');
    });
});

// ===========================================================================
// 3) 强制落盘 flush
// ===========================================================================
describe('抓包强制落盘 flush：收尾后立即可读，之后写新文件且旧文件不被追加', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-capfn-flush-'));
    const captureDir = path.join(tmp, 'impersonator');
    let env = null;
    let firstFileBytes = 0;

    before(async () => {
        env = await boot(PORT_BASE + 20, { captureDir });
    });

    after(async () => {
        if (env) await env.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('flush 后文件立即可读；继续写落到新序号文件，旧文件字节不变', async () => {
        const open = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { durationMin: 10 }, cookie: env.both,
        });
        assert.equal(open.status, 200, '开窗应 200');

        const r1 = await proxyPost(env.baseUrl, '/plain/v1/chat/completions', REQ.plain);
        assert.equal(r1.status, 200, '第一条请求应正常转发');

        // 等抓包文件真正被打开（文件一出现就说明 state.files 已指向它）
        await waitValue(async () => {
            const r = await adminReq(env.baseUrl, '/_admin/api/capture/files', { cookie: env.adminCookie });
            assert.equal(r.status, 200, 'files 应 200');
            assert.ok(r.json.files.some(f => f.name === captureName(1)), '抓包文件应已出现');
            return r;
        }, 10000, '抓包文件创建');

        // 未收尾的文件在盘上是 0 字节（压缩器从不 flush）：此时归档侧读不出内容
        const pre = await adminReq(env.baseUrl, `/_admin/api/capture/archive?file=${captureName(1)}`,
            { cookie: env.adminCookie });
        assert.equal(pre.status, 200, 'archive 应 200');
        assert.equal(pre.json.state, 'active', '窗口开着时文件应标 active（正在写）');

        const fl = await adminReq(env.baseUrl, '/_admin/api/capture/flush', {
            method: 'POST', body: {}, cookie: env.both,
        });
        assert.equal(fl.status, 200, 'flush 应 200');
        assert.equal(fl.json.ok, true, 'flush 应回 ok:true');
        assert.equal(fl.json.flushed.name, captureName(1), 'flush 应报出收尾的文件名');
        assert.ok(fl.json.flushed.bytes > 0, 'flush 应报出已落盘字节数');

        // 收尾后立即可读（不等额外轮询）
        const post = await adminReq(env.baseUrl, `/_admin/api/capture/archive?file=${captureName(1)}`,
            { cookie: env.adminCookie });
        assert.equal(post.status, 200, 'archive 应 200');
        assert.equal(post.json.state, 'ok', 'flush 收尾后文件应立即可读');
        assert.equal(post.json.total, 1, '应索引出第一条记录');
        firstFileBytes = fs.statSync(path.join(captureDir, captureName(1))).size;

        // 继续写：新记录进新序号文件，旧文件字节不被追加
        const r2 = await proxyPost(env.baseUrl, '/plain/v1/chat/completions', REQ.plain);
        assert.equal(r2.status, 200, 'flush 之后的请求应正常转发');

        const stop = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { enabled: false }, cookie: env.both,
        });
        assert.equal(stop.status, 200, '停窗应 200');

        await waitValue(async () => {
            const r = await adminReq(env.baseUrl, `/_admin/api/capture/archive?file=${captureName(2)}`,
                { cookie: env.adminCookie });
            assert.equal(r.status, 200, 'archive 应 200');
            assert.equal(r.json.state, 'ok', '第二个文件收尾后应可读');
            assert.equal(r.json.total, 1, '第二个文件应有 1 条记录');
            return r;
        }, 10000, '第二个抓包文件可读');

        const old = await adminReq(env.baseUrl, `/_admin/api/capture/archive?file=${captureName(1)}`,
            { cookie: env.adminCookie });
        assert.equal(old.json.total, 1, '旧文件仍只有第一条记录（不得被追加）');
        assert.equal(fs.statSync(path.join(captureDir, captureName(1))).size, firstFileBytes,
            '旧文件字节数应与 flush 后完全一致（不得被追加）');

        const files = await adminReq(env.baseUrl, '/_admin/api/capture/files', { cookie: env.adminCookie });
        assert.deepEqual(files.json.files.map(f => f.name), [captureName(1), captureName(2)],
            '归档列表应有两个文件，同日按序号升序');
        assert.equal(files.json.files[0].bytes, firstFileBytes, '列表里的旧文件字节数应不变');
    });

    it('停窗后再 flush：幂等返回 flushed:null（无活动文件）', async () => {
        const fl = await adminReq(env.baseUrl, '/_admin/api/capture/flush', {
            method: 'POST', body: {}, cookie: env.both,
        });
        assert.equal(fl.status, 200, 'flush 应 200');
        assert.equal(fl.json.ok, true, 'flush 应回 ok:true');
        assert.equal(fl.json.flushed, null, '无活动文件时应回 flushed:null（幂等）');
    });
});

// ===========================================================================
// 4) 关闭态：不产生抓包记录
// ===========================================================================
describe('抓包关闭态：代理照常转发，但不产生任何抓包记录', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-capfn-off-'));
    const captureDir = path.join(tmp, 'impersonator');
    let env = null;

    before(async () => {
        env = await boot(PORT_BASE + 30, { captureDir });
    });

    after(async () => {
        if (env) await env.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('窗口关闭时请求照常转发、零抓包记录；开窗后记录条数才增长', async () => {
        // 先轮询一次 stream 打开内存缓冲的惰性窗口：否则"记录不入内存"会掩盖
        // "窗口关着根本不抓包"这一事实（惰性窗口与开关判定是两回事）
        const warm = await adminReq(env.baseUrl, '/_admin/api/capture/stream?since=0', { cookie: env.adminCookie });
        assert.equal(warm.status, 200, 'stream 应 200');

        // 关闭态：转发正常
        const closed = await proxyPost(env.baseUrl, '/plain/v1/chat/completions',
            { model: 'gpt-4o', messages: [{ role: 'user', content: 'PHASE-CLOSED-MARKER' }] });
        assert.equal(closed.status, 200, '关闭态代理请求应照常转发');
        assert.equal(JSON.parse(closed.text).choices[0].message.content, 'PLAIN-OK', '关闭态响应应是上游原文');
        assert.equal(env.mock.requests().length, 1, '上游应确实收到关闭态的请求');

        // 关闭态：零抓包记录（内存列表空、归档列表空、抓包目录甚至没被建出来）
        const st = await adminReq(env.baseUrl, '/_admin/api/capture/stream?since=0', { cookie: env.adminCookie });
        assert.equal(st.status, 200, 'stream 应 200');
        assert.equal(st.json.enabled, false, '窗口应是关闭态');
        assert.equal(st.json.expiresAt, 0, '关闭态截止时刻应为 0');
        assert.deepEqual(st.json.entries, [], '关闭态不应有抓包记录');
        assert.equal(st.json.lastSeq, 0, '关闭态不应有记录序号');

        const files = await adminReq(env.baseUrl, '/_admin/api/capture/files', { cookie: env.adminCookie });
        assert.equal(files.json.available, true, '配了 CAPTURE_DIR → available true');
        assert.deepEqual(files.json.files, [], '关闭态归档列表应为空');
        assert.equal(fs.existsSync(captureDir), false, '关闭态不应创建抓包目录（零副作用）');

        // 开窗后记录条数才增长
        const open = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { durationMin: 5 }, cookie: env.both,
        });
        assert.equal(open.status, 200, '开窗应 200');
        const openReq = await proxyPost(env.baseUrl, '/plain/v1/chat/completions',
            { model: 'gpt-4o', messages: [{ role: 'user', content: 'PHASE-OPEN-MARKER' }] });
        assert.equal(openReq.status, 200, '开窗后请求应正常转发');

        const stop = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { enabled: false }, cookie: env.both,
        });
        assert.equal(stop.status, 200, '停窗应 200');

        const arch = await waitValue(async () => {
            const r = await adminReq(env.baseUrl, `/_admin/api/capture/archive?file=${captureName(1)}`,
                { cookie: env.adminCookie });
            assert.equal(r.status, 200, 'archive 应 200');
            assert.equal(r.json.state, 'ok', '收尾后文件应可读');
            assert.equal(r.json.total, 1, '只有开窗后的那一条被记录');
            return r;
        }, 10000, '归档索引可读');

        // 关闭态那条请求确实没进抓包：正文标记搜不到
        const miss = await adminReq(env.baseUrl,
            `/_admin/api/capture/archive/search?file=${captureName(1)}&q=PHASE-CLOSED-MARKER`,
            { cookie: env.both });
        assert.equal(miss.status, 200, 'search 应 200');
        assert.equal(miss.json.total, 0, '关闭态的请求不应进抓包（搜不到标记）');

        const hit = await adminReq(env.baseUrl,
            `/_admin/api/capture/archive/search?file=${captureName(1)}&q=PHASE-OPEN-MARKER`,
            { cookie: env.both });
        assert.equal(hit.status, 200, 'search 应 200');
        assert.equal(hit.json.total, 1, '开窗后的请求应能被搜到');
        assert.equal(hit.json.hits[0].line, 1, '命中应在第 1 行');
        assert.equal(arch.json.entries.length, 1, '归档里只有开窗后的那一条');
    });
});

// ===========================================================================
// 5) 未配 CAPTURE_DIR 时开关两分支不对称
// ===========================================================================
describe('未配 CAPTURE_DIR：开启抓包被拒（403），停止抓包仍成功（200）', () => {
    let env = null;

    before(async () => {
        // CAPTURE_DIR 置空 → 服务端没有落盘目录
        env = await boot(PORT_BASE + 50, { env: { CAPTURE_DIR: '' } });
    });

    after(async () => {
        if (env) await env.stop();
    });

    it('开启分支要 CAPTURE_DIR（403），停止分支与它无关（200）', async () => {
        const on = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { durationMin: 5 }, cookie: env.both,
        });
        assert.equal(on.status, 403, '未配 CAPTURE_DIR 时开窗应 403');
        assert.equal(on.json.error, '需先在 env 配置 CAPTURE_DIR', '应给中文原因');

        // 停止分支：与是否配置 CAPTURE_DIR 无关，必须仍能成功——
        // 这一条是"抓包窗口永远收不了尾"的护栏（收不了尾 → 归档页永远读不到）。
        const off = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { enabled: false }, cookie: env.both,
        });
        assert.equal(off.status, 200, '停止分支不应受 CAPTURE_DIR 缺失影响');
        assert.equal(off.json.ok, true, '停止分支应回 ok:true');

        // 未配 CAPTURE_DIR 的归档侧：明确报"未配置"，不是静默空列表
        const files = await adminReq(env.baseUrl, '/_admin/api/capture/files', { cookie: env.adminCookie });
        assert.equal(files.status, 200, 'files 应 200');
        assert.equal(files.json.available, false, '未配 CAPTURE_DIR → available false');
        assert.deepEqual(files.json.files, [], '未配 CAPTURE_DIR 时文件列表应为空');

        const arch = await adminReq(env.baseUrl,
            `/_admin/api/capture/archive?file=${captureName(1)}`, { cookie: env.adminCookie });
        assert.equal(arch.status, 404, '未配 CAPTURE_DIR 时归档查询应 404');
        assert.equal(arch.json.error, '服务端未配置 CAPTURE_DIR，无归档可查', '应明确说明未配置');
    });
});

// ===========================================================================
// 6) 崩溃残留：同名文件已存在时新记录顺延，残留文件字节不变
// ===========================================================================
describe('抓包崩溃残留：同名 capture-<day>-001.zst 已存在时新记录顺延到 002', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-capfn-res-'));
    const captureDir = path.join(tmp, 'impersonator');
    let env = null;
    const RESIDUE = Buffer.from('TRUNCATED-RESIDUE-FROM-CRASH', 'utf8');

    before(async () => {
        // 预置一个"上次进程崩溃留下的"同名残留文件（内容不是合法 zstd 帧）
        fs.mkdirSync(captureDir, { recursive: true });
        fs.writeFileSync(path.join(captureDir, captureName(1)), RESIDUE);
        env = await boot(PORT_BASE + 40, { captureDir });
    });

    after(async () => {
        if (env) await env.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('新记录写进 002，残留 001 字节保持原样（绝不向旧文件追加 zstd 帧）', async () => {
        const open = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { durationMin: 5 }, cookie: env.both,
        });
        assert.equal(open.status, 200, '开窗应 200');

        const r = await proxyPost(env.baseUrl, '/plain/v1/chat/completions', REQ.plain);
        assert.equal(r.status, 200, '请求应正常转发');

        const stop = await adminReq(env.baseUrl, '/_admin/api/capture', {
            method: 'POST', body: { enabled: false }, cookie: env.both,
        });
        assert.equal(stop.status, 200, '停窗应 200');

        const arch = await waitValue(async () => {
            const r2 = await adminReq(env.baseUrl, `/_admin/api/capture/archive?file=${captureName(2)}`,
                { cookie: env.adminCookie });
            assert.equal(r2.status, 200, 'archive 应 200');
            assert.equal(r2.json.state, 'ok', '新文件收尾后应可读');
            assert.equal(r2.json.total, 1, '新文件应有 1 条记录');
            return r2;
        }, 10000, '新抓包文件可读');
        assert.equal(arch.json.entries[0].path, '/plain/v1/chat/completions', '新记录应是这条流量');

        // 残留文件字节不得变（既没被修复，也没被追加新帧）
        const after = fs.readFileSync(path.join(captureDir, captureName(1)));
        assert.equal(after.length, RESIDUE.length, '残留文件字节数不应变化');
        assert.equal(Buffer.compare(after, RESIDUE), 0, '残留文件字节应逐字节保持原样');

        const files = await adminReq(env.baseUrl, '/_admin/api/capture/files', { cookie: env.adminCookie });
        assert.deepEqual(files.json.files.map(f => f.name), [captureName(1), captureName(2)],
            '归档列表应同时有残留文件与新文件');
    });
});
