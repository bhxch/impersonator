// mock-backend.js — 可预置响应的 mock 上游服务(测试/排障用,零依赖)
// 用法: bun tools/mock-backend.js [port] [rules.json]   (env: MOCK_PORT / MOCK_RULES 同效)
//
// rules.json: 规则数组,首条命中即用(前缀匹配时注意顺序:/v1/sse 会命中 /v1/sse-*):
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
// sse 规则两种形态:
//   ① 通用(缺省):data: {chunk, n} × count + data: [DONE] —— 不属于任何协议族,
//      族识别只会落到 unknown 降级支路(测不到组装与族视图)。
//   ② family="anthropic":Anthropic 真形态事件流 —— message_start / content_block_start /
//      content_block_delta × count / content_block_stop / message_delta / message_stop,
//      族识别与组装都走真实路径。字段形态对齐仓库自己的发射端(src/converter.js 的
//      message_start / message_delta),故组装结果与真实 Anthropic message 逐字段同构。
//      可选字段:
//        count        增量条数(缺省 1)
//        text         正文(按 count 段切开逐块下发,拼接后逐字节等于原文;缺省空串)
//        usage        {inputTokens, outputTokens}(缺省 input=10、output=text 字符数;
//                     该值是 message_delta 里结算的最终输出 token 数)
//        id / model   message_start 里的 id 与 model
//        stopReason   message_delta 的结束原因(缺省 end_turn)
//        unknownEvent 非空时在流中段(content_block_stop 与 message_delta 之间)补一个该名字的
//                     事件(组装器不认 → 产生"未纳入组装"告警,且后续事件仍被组装)
//   ③ family="openai-responses":OpenAI Responses 真形态事件流 —— response.created /
//      reasoning / message / function_call 的 output_item 事件 / response.completed。
//      可选字段:count 文本与思考分片数(缺省 1)、text 正文、reasoning 思考摘要、
//      toolCalls [{name,arguments}]、model、id、usage {inputTokens,outputTokens,cachedTokens}
//      (缺省 input=10、output=text 长度、cached=0)
//
// 内建管理端点(/__ 前缀,不参与规则匹配,供测试断言):
//   GET  /__health                → {ok:true}
//   GET  /__requests?since=<seq>  → {entries:[seq>since 的收到请求], lastSeq}
//      每条: {seq, t, method, path, headers(扁平数组), body(≤64KB 字符串)}
//   POST /__reset                 → 清空请求记录
//   (路径以 /__big 结尾 → ~kb KB 的大 JSON 响应;以 /__text 结尾 → ~kb KB 的大纯文本响应;
//    以 /__sse-big 结尾 → ~kb KB 的大 Anthropic 形态 SSE 事件流)
//
// 测试编排示例见 tests/e2e/(Playwright e2e 用本服务作为 impersonator 的上游)。

const http = require('http');
const fs = require('fs');

// 规则形态校验:规则必须是数组。传对象(而非数组)会在首次匹配时炸在 rules.find,
// 且日志把 rules.length 打成 undefined——加载期即拒,给出可读原因
function normalizeRules(raw, label) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) {
        throw new Error(`mock-backend 规则须为数组(收到 ${typeof raw}): ${label}`);
    }
    return raw;
}

// 文本 → count 段(拼接后逐字节等于原文;不足 count 段时补空串)
function splitText(text, count) {
    const n = Math.max(1, count | 0);
    const out = [];
    const base = Math.floor(text.length / n);
    const rest = text.length % n;
    let pos = 0;
    for (let i = 0; i < n; i++) {
        const size = base + (i < rest ? 1 : 0);
        out.push(text.slice(pos, pos + size));
        pos += size;
    }
    return out;
}

// 一个 SSE 事件块:event 字段 + data 字段(空行收尾)
function sseBlock(name, payload) {
    return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
}

// Anthropic 真形态事件流(族识别靠事件名,组装靠事件结构)
// 字段形态对齐仓库自己的发射端(src/converter.js 的 message_start / message_delta):
// message_start.message 带 type/stop_reason/stop_sequence,message_delta.delta 带 stop_sequence ——
// 这些字段会原样进入组装结果,缺了就不是"真形态"了。
function anthropicSseBlocks(sse) {
    const {
        count = 1,             // 增量条数(text 按此切段下发)
        text = '',
        usage = {},
        id = 'msg_mock',
        model = 'mock-model',
        stopReason = 'end_turn',
        unknownEvent = '',
    } = sse;
    const body = typeof text === 'string' ? text : '';
    const u = usage || {};
    const inputTokens = u.inputTokens !== undefined ? u.inputTokens : 10;
    const outputTokens = u.outputTokens !== undefined ? u.outputTokens : body.length;
    const blocks = [];
    blocks.push(sseBlock('message_start', {
        type: 'message_start',
        message: {
            id,
            type: 'message',
            role: 'assistant',
            content: [],
            model,
            stop_reason: null,
            stop_sequence: null,
            // 起始 usage 是占位(与转换端同款):真正的输出 token 数随 message_delta 结算
            usage: { input_tokens: inputTokens, output_tokens: 1 },
        },
    }));
    blocks.push(sseBlock('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
    }));
    for (const piece of splitText(body, count)) {
        if (!piece) continue;   // 空增量不发(真实流不发空的 text_delta)
        blocks.push(sseBlock('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: piece },
        }));
    }
    blocks.push(sseBlock('content_block_stop', { type: 'content_block_stop', index: 0 }));
    if (unknownEvent) {
        // 组装器不认的事件名 → 触发"未纳入组装"告警(消费方须明示,不得静默丢弃)。
        // 位置放在流中段(content_block_stop 与 message_delta 之间):真实提供方不会在
        // message_stop 之后还发事件;放中段还能证明"遇到不认的事件后组装器继续处理后续事件"。
        blocks.push(sseBlock(unknownEvent, { type: unknownEvent }));
    }
    blocks.push(sseBlock('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: outputTokens },
    }));
    blocks.push(sseBlock('message_stop', { type: 'message_stop' }));
    return blocks;
}

// OpenAI Responses 真形态事件流(族识别靠事件名/type,组装靠事件结构)
// 字段:count 文本/思考分片数;text 正文;reasoning 思考摘要;toolCalls [{name,arguments}];
//       model/id;usage {inputTokens,outputTokens,cachedTokens}(缺省 input=10、output=text 长度、cached=0)
function responsesSseBlocks(sse) {
    const {
        count = 1,
        text = '',
        reasoning = '',
        toolCalls = [],
        model = 'mock-model',
        id = 'resp_mock',
        usage = {},
    } = sse;
    const body = typeof text === 'string' ? text : '';
    const think = typeof reasoning === 'string' ? reasoning : '';
    const calls = Array.isArray(toolCalls) ? toolCalls : [];
    const u = usage || {};
    const inputTokens = u.inputTokens !== undefined ? u.inputTokens : 10;
    const outputTokens = u.outputTokens !== undefined ? u.outputTokens : body.length;
    const cachedTokens = u.cachedTokens !== undefined ? u.cachedTokens : 0;

    const blocks = [];
    const output = [];
    let outputIndex = 0;

    blocks.push(sseBlock('response.created', {
        type: 'response.created',
        response: { id, object: 'response', model, status: 'in_progress' },
    }));

    if (think) {
        const itemId = 'rs_' + id;
        const summary = [{ type: 'summary_text', text: think }];
        blocks.push(sseBlock('response.output_item.added', {
            type: 'response.output_item.added',
            output_index: outputIndex,
            item: { id: itemId, type: 'reasoning', summary: [] },
        }));
        for (const piece of splitText(think, count)) {
            if (!piece) continue; // 空增量不发(与 anthropicSseBlocks 同口径)
            blocks.push(sseBlock('response.reasoning_summary_text.delta', {
                type: 'response.reasoning_summary_text.delta',
                item_id: itemId,
                output_index: outputIndex,
                summary_index: 0,
                delta: piece,
            }));
        }
        blocks.push(sseBlock('response.output_item.done', {
            type: 'response.output_item.done',
            output_index: outputIndex,
            item: { id: itemId, type: 'reasoning', summary },
        }));
        output.push({ id: itemId, type: 'reasoning', summary });
        outputIndex++;
    }

    const msgId = 'msg_' + id;
    const msgContent = [{ type: 'output_text', text: body, annotations: [] }];
    blocks.push(sseBlock('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: { id: msgId, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
    }));
    blocks.push(sseBlock('response.content_part.added', {
        type: 'response.content_part.added',
        item_id: msgId,
        output_index: outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
    }));
    for (const piece of splitText(body, count)) {
        if (!piece) continue; // 空增量不发
        blocks.push(sseBlock('response.output_text.delta', {
            type: 'response.output_text.delta',
            item_id: msgId,
            output_index: outputIndex,
            content_index: 0,
            delta: piece,
        }));
    }
    blocks.push(sseBlock('response.output_text.done', {
        type: 'response.output_text.done',
        item_id: msgId,
        output_index: outputIndex,
        content_index: 0,
        text: body,
    }));
    blocks.push(sseBlock('response.content_part.done', {
        type: 'response.content_part.done',
        item_id: msgId,
        output_index: outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: body, annotations: [] },
    }));
    blocks.push(sseBlock('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: outputIndex,
        item: { id: msgId, type: 'message', role: 'assistant', status: 'completed', content: msgContent },
    }));
    output.push({ id: msgId, type: 'message', role: 'assistant', status: 'completed', content: msgContent });
    outputIndex++;

    for (let i = 0; i < calls.length; i++) {
        const call = calls[i] && typeof calls[i] === 'object' ? calls[i] : {};
        const name = typeof call.name === 'string' ? call.name : '';
        const args = typeof call.arguments === 'string'
            ? call.arguments
            : JSON.stringify(call.arguments ?? {});
        const itemId = `fc_${id}_${i}`;
        const callId = `call_${id}_${i}`;
        blocks.push(sseBlock('response.output_item.added', {
            type: 'response.output_item.added',
            output_index: outputIndex,
            item: { id: itemId, type: 'function_call', call_id: callId, name, arguments: '' },
        }));
        blocks.push(sseBlock('response.function_call_arguments.delta', {
            type: 'response.function_call_arguments.delta',
            item_id: itemId,
            output_index: outputIndex,
            call_id: callId,
            delta: args,
        }));
        blocks.push(sseBlock('response.function_call_arguments.done', {
            type: 'response.function_call_arguments.done',
            item_id: itemId,
            output_index: outputIndex,
            call_id: callId,
            arguments: args,
        }));
        const item = { id: itemId, type: 'function_call', call_id: callId, name, arguments: args };
        blocks.push(sseBlock('response.output_item.done', {
            type: 'response.output_item.done',
            output_index: outputIndex,
            item,
        }));
        output.push(item);
        outputIndex++;
    }

    blocks.push(sseBlock('response.completed', {
        type: 'response.completed',
        response: {
            id,
            object: 'response',
            model,
            status: 'completed',
            output,
            usage: {
                input_tokens: inputTokens,
                input_tokens_details: { cached_tokens: cachedTokens },
                output_tokens: outputTokens,
                output_tokens_details: { reasoning_tokens: 0 },
                total_tokens: inputTokens + outputTokens,
            },
        },
    }));
    return blocks;
}

// 逐块推流:按 intervalMs 写出,块写完后结束响应(客户端断连即停,防计时器悬挂)
function streamSseBlocks(res, blocks, intervalMs) {
    let i = 0;
    const timer = setInterval(() => {
        if (i < blocks.length) { res.write(blocks[i]); i++; return; }
        clearInterval(timer);
        res.end();
    }, intervalMs);
    res.on('close', () => clearInterval(timer));
}

function sendSse(res, rule) {
    const sse = rule.sse || {};
    const { count = 3, intervalMs = 100, data = { chunk: 1 }, lastData = '[DONE]' } = sse;
    res.writeHead(rule.status || 200, Object.assign(
        { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' }, rule.headers));
    // Anthropic 真形态:族识别与组装都走真实路径
    if (sse.family === 'anthropic') {
        return streamSseBlocks(res, anthropicSseBlocks(sse), intervalMs);
    }
    // OpenAI Responses 真形态:族识别与组装都走真实路径
    if (sse.family === 'openai-responses') {
        return streamSseBlocks(res, responsesSseBlocks(sse), intervalMs);
    }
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

/**
 * 创建一个 mock 上游实例(不监听端口)。
 * 供集成测试同进程内联使用(免起子进程、免跨进程断言),CLI 入口亦复用本工厂。
 *
 * @param {object}   opts
 * @param {Array}    opts.rules  预置响应规则(须为数组;非数组抛错)
 * @returns {{server: import('http').Server, requests: Array, reset: () => void}}
 */
function createMockServer(opts = {}) {
    const rules = normalizeRules(opts.rules, opts.rulesLabel || 'opts.rules');
    const requests = []; // 收到的请求记录(测试断言数据源)
    let reqSeq = 0;

    function record(method, path, headers, body, rawHeaders) {
        requests.push({
            seq: ++reqSeq,
            t: new Date().toISOString(),
            method,
            path,
            headers: Object.keys(headers).flatMap(k => [k, headers[k]]),
            // 原始大小写的 header 扁平数组(与 headers 同形):req.headers 会被 Node 规范化成
            // 小写,而「出站保留客户端原始大小写」这类语义只能从 rawHeaders 断言
            rawHeaders: rawHeaders || [],
            body: body.length > 65536 ? body.slice(0, 65536) + '...[truncated]' : body,
        });
    }

    function matchRule(method, path) {
        return rules.find(r =>
            (!r.method || r.method.toUpperCase() === method) &&
            (r.path ? r.path === path : r.pathPrefix ? path.startsWith(r.pathPrefix) : true));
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
        // 运行时生成大**纯文本**响应(测非 JSON body 的呈现路径): 任意路径以 /__text 结尾
        // (如经代理 /mock/v1/__text) → ~kb KB 的 text/plain(非 JSON → 抓包侧落"非 JSON"分支)
        if (path.endsWith('/__text')) {
            const kb = Math.min(Math.max(Number(url.searchParams.get('kb') || 64), 1), 5120);
            const line = 'x'.repeat(63) + '\n';
            const lines = Math.ceil((kb * 1024) / line.length);
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end(line.repeat(lines));
        }
        // 运行时生成大 SSE 事件流(测截断流的组装可信度): 任意路径以 /__sse-big 结尾
        // (如经代理 /mock/v1/__sse-big) → ~kb KB 的 Anthropic 形态事件流
        // 超过 CAPTURE_MAX_BODY 时抓包侧被截断 → 组装结果"看起来完整"但缺尾 → 页面须给警示条
        if (path.endsWith('/__sse-big')) {
            const kb = Math.min(Math.max(Number(url.searchParams.get('kb') || 64), 1), 5120);
            const text = 'y'.repeat(kb * 1024); // 正文总量 ≈ kb KB（分两片发，整体仍 ≈ kb KB）
            const blocks = anthropicSseBlocks({
                family: 'anthropic', count: 2, text,
                usage: { inputTokens: 10, outputTokens: 5 },
            });
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
            return res.end(blocks.join(''));
        }

        record(req.method, path, req.headers, body, req.rawHeaders);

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

    return {
        server,
        requests,          // 实时引用:断言方可直接读
        reset() { requests.length = 0; reqSeq = 0; },
    };
}

module.exports = { createMockServer, normalizeRules };

// --- CLI 入口:仅直接运行时生效(require 本文件当库用时不监听端口) ---
if (require.main === module) {
    const port = Number(process.argv[2] || process.env.MOCK_PORT || 9090);
    const rulesFile = process.argv[3] || process.env.MOCK_RULES || '';

    let rules = [];
    if (rulesFile) {
        rules = normalizeRules(JSON.parse(fs.readFileSync(rulesFile, 'utf8')), rulesFile);
        console.log(`[mock-backend] 已加载 ${rules.length} 条规则: ${rulesFile}`);
    }

    const inst = createMockServer({ rules });
    inst.server.listen(port, '127.0.0.1', () => {
        console.log(`[mock-backend] 监听 http://127.0.0.1:${port} (规则 ${rules.length} 条${rulesFile ? ': ' + rulesFile : ', echo 模式'})`);
    });
}
