// mock-backend.js — 可预置响应的 mock 上游服务(测试/排障用,零依赖)
// 用法: bun tools/mock-backend.js [port] [rules.json]   (env: MOCK_PORT / MOCK_RULES 同效)
//
// rules.json: 规则数组,首条命中即用:
//   [{ "method": "POST",            // 缺省=任意方法
//      "path": "/exact",            // 精确路径 或
//      "pathPrefix": "/v1",         // 前缀路径(二选一)
//      "status": 200,               // 缺省 200
//      "headers": {"x-mock": "1"},  // 附加响应头
//      "body": {"answer": 42},      // 对象(自动 stringify)或字符串
//      "delayMs": 50,               // 响应前延迟
//      "sse": {"count": 3, "intervalMs": 100, "data": {"n": 1}, "lastData": "[DONE]"} }]
//   无规则命中 → echo 模式:回显请求元组(JSON),供转发链路自检。
//
// 内建管理端点(/__ 前缀,不参与规则匹配,供测试断言):
//   GET  /__health                → {ok:true}
//   GET  /__requests?since=<seq>  → {entries:[seq>since 的收到请求], lastSeq}
//      每条: {seq, t, method, path, headers(扁平数组), body(≤64KB 字符串)}
//   POST /__reset                 → 清空请求记录
//
// 测试编排示例见 tests/e2e/(Playwright e2e 用本服务作为 impersonator 的上游)。

const http = require('http');
const fs = require('fs');

const port = Number(process.argv[2] || process.env.MOCK_PORT || 9090);
const rulesFile = process.argv[3] || process.env.MOCK_RULES || '';

let rules = [];
if (rulesFile) {
    rules = JSON.parse(fs.readFileSync(rulesFile, 'utf8'));
    console.log(`[mock-backend] 已加载 ${rules.length} 条规则: ${rulesFile}`);
}

const requests = []; // 收到的请求记录(测试断言数据源)
let reqSeq = 0;

function record(method, path, headers, body) {
    requests.push({
        seq: ++reqSeq,
        t: new Date().toISOString(),
        method,
        path,
        headers: Object.keys(headers).flatMap(k => [k, headers[k]]),
        body: body.length > 65536 ? body.slice(0, 65536) + '...[truncated]' : body,
    });
}

function matchRule(method, path) {
    return rules.find(r =>
        (!r.method || r.method.toUpperCase() === method) &&
        (r.path ? r.path === path : r.pathPrefix ? path.startsWith(r.pathPrefix) : true));
}

function sendSse(res, rule) {
    const { count = 3, intervalMs = 100, data = { chunk: 1 }, lastData = '[DONE]' } = rule.sse;
    res.writeHead(rule.status || 200, Object.assign(
        { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' }, rule.headers));
    let i = 0;
    const timer = setInterval(() => {
        i++;
        if (i <= count) { res.write(`data: ${JSON.stringify(Object.assign({}, data, { n: i }))}\n\n`); return; }
        clearInterval(timer);
        res.write(`data: ${lastData}\n\n`);
        res.end();
    }, intervalMs);
    res.on('close', () => clearInterval(timer)); // 客户端断连即停,防计时器悬挂
}

const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const url = new URL(req.url, 'http://localhost');
        const path = url.pathname;

        // 管理端点优先
        if (path === '/__health') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, rules: rules.length, received: reqSeq }));
        }
        if (path === '/__requests') {
            const since = Number(url.searchParams.get('since') || 0);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                entries: requests.filter(r => r.seq > since),
                lastSeq: reqSeq,
            }));
        }
        if (path === '/__reset' && req.method === 'POST') {
            requests.length = 0;
            reqSeq = 0;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true }));
        }
        // 运行时生成大 JSON 响应(测虚拟滚动/截断): 任意路径以 /__big 结尾(如经代理 /mock/v1/__big) → ~kb KB
        if (path.endsWith('/__big')) {
            const kb = Math.min(Math.max(Number(url.searchParams.get('kb') || 64), 1), 5120);
            const items = Math.ceil((kb * 1024) / 64);
            const out = JSON.stringify({
                total: items,
                items: Array.from({ length: items }, (_, i) => ({ i, data: 'x'.repeat(48), n: i * 7 % 997 })),
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(out);
        }

        record(req.method, path, req.headers, body);

        const rule = matchRule(req.method, path);
        const fire = () => {
            if (!rule) { // echo 模式
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    echo: true, method: req.method, path,
                    authorization: req.headers['authorization'] || null,
                    xApiKey: req.headers['x-api-key'] || null,
                    body: body.length > 65536 ? body.slice(0, 65536) + '...[truncated]' : body,
                }));
            }
            if (rule.sse) return sendSse(res, rule);
            const out = typeof rule.body === 'string' ? rule.body : JSON.stringify(rule.body ?? {});
            res.writeHead(rule.status || 200, Object.assign(
                { 'Content-Type': 'application/json' }, rule.headers));
            res.end(out);
        };
        rule && rule.delayMs ? setTimeout(fire, rule.delayMs) : fire();
    });
    req.on('error', () => {}); // 客户端中断不崩服务
});

server.listen(port, '127.0.0.1', () => {
    console.log(`[mock-backend] 监听 http://127.0.0.1:${port} (规则 ${rules.length} 条${rulesFile ? ': ' + rulesFile : ', echo 模式'})`);
});
