// capture-api-integration.test.js
// 抓包与归档 API 的**契约面**集成测试（补 tests/integration/capture-archive-integration.test.js
// 已覆盖行为之外的缺口）。
//
// 覆盖什么：
//   1. 抓包开关契约：durationMin 边界矩阵（缺席→缺省 15；null/0/负数/非整数/字符串/布尔→400）、
//      续期重置截止时刻（不叠加）、非法续期不改动窗口状态、停止幂等。
//   2. POST /_admin/api/capture 的两分支不对称：未配 CAPTURE_DIR 时「开启」被 403 拒，
//      而「停止」{enabled:false} 仍 200（停止与是否配置 CAPTURE_DIR 无关——把 403 守卫
//      提到停止分支之前，管理员将永远无法停窗，正在写盘的抓包文件收不了尾）。
//   3. /body 四侧契约：侧别 → 正文字段映射（request/upstreamRequest/response/clientResponse）、
//      该侧正文缺失时的 404 语义、upstreamRequest 侧**恒不截断**（其余侧超上限被截断时它仍是 '0'）。
//   4. 权威协议信号头 X-Capture-Endpoint-Protocol / X-Capture-Backend-Protocol：按记录的
//      endpoint/backend 查**当前**配置下发；查不到（端点/后端已改名或删除）时给空串。
//   5. 崩溃残留的同名抓包文件（capture-<day>-001.zst）：新记录必须落进下一个序号的新文件，
//      残留文件字节保持原样——绝不向旧文件追加 zstd 帧。
//   6. 归档读取契约：status 多值并集、trunc=1、from/to 闭区间、offset 越界、limit 上限、
//      筛选与分页组合、索引 state 三态（ok / unreadable / active）、搜索命中顺序（四侧固定序）、
//      纯空白关键词、搜索 limit 的缺省与硬上限、目录形态的 capture-*.zst 不得进文件列表、
//      路径穿越的新形状在每个归档路由上都被拒。
//
// 怎么跑：
//   bun test tests/integration/capture-api-integration.test.js
//
// 依赖什么夹具：
//   - tests/helpers/mock-harness.js（共享脚手架）：mock 上游（tools/mock-backend.js 内联工厂）
//     + 被测服务（bun 跑 src/impersonator.js）+ 登录/提权会话。
//   - 本文件独占端口段 29699 起（bun test 逐文件串行跑；各文件仍独占一段，避免与残留服务或手工并发跑撞端口）。
//   - 归档侧用**手写夹具**：自己用 zstd 压缩器写「已收尾」的抓包文件（压缩器从不 flush，
//     未 end 的文件在盘上是 0 字节 → 读不出内容），记录形态与生产方一致（字段序 = 生产形态：
//     元数据段(截断标记 + 各侧字节数) → header 数组 → body → captureFile）。
//   - 生产代码只读：src/** 与 public/** 一律不改；发现的生产缺陷只记在本文件的注释与报告里。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('node:http');
const os = require('os');
const path = require('path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const h = require('../helpers/mock-harness');
const captureMod = require('../../src/capture');

const PORT_BASE = 29699;              // 本文件独占端口段（与其他测试文件隔离）
const PASSWORD = 'capapi-pass-123';
const SUDO_PASS = 'capapi-sudo-pass-456';

// 抓包目录：末段恰为 impersonator → resolveCaptureDirPath 直接用之（不建 impersonator 子目录）
function newCaptureDir(prefix) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const dir = path.join(tmp, 'impersonator');
    fs.mkdirSync(dir, { recursive: true });
    return { tmp, dir };
}

// 写一个「已收尾」的抓包文件（zstd 单帧，行分隔 JSON）；坏行可原样混入
function writeCaptureFile(dir, name, records) {
    const text = records.map(r => JSON.stringify(r) + '\n').join('');
    const zstd = zlib.createZstdCompress();
    const stream = fs.createWriteStream(path.join(dir, name));
    zstd.pipe(stream);
    zstd.end(Buffer.from(text, 'utf8'));
    return new Promise(res => stream.on('finish', res));
}

// 读一个已收尾的抓包文件里的全部记录
async function readCaptureFile(file) {
    const chunks = [];
    await new Promise((res, rej) => {
        fs.createReadStream(file)
            .pipe(zlib.createZstdDecompress())
            .on('data', c => chunks.push(c))
            .on('end', res)
            .on('error', rej);
    });
    return Buffer.concat(chunks).toString('utf8')
        .split('\n').filter(Boolean).map(l => JSON.parse(l));
}

// 手写夹具记录：字段序 = 生产形态（impersonator.js 记录字面量 + capture.js 回填）。
// 元数据段（截断标记 + 各侧字节数）排在 header 数组之前 → 归档扫描器的前缀快路径成立。
//
// 两条硬约束（写夹具时必须遵守，否则用例断言的不是生产形态）：
//   ① 客户端侧的 clientResponseBodyBytes / clientResponseBodyTruncated 必须落在**元数据段**
//      （header 数组之前）。生产形态如此；放在 body 字段组之后会被前缀快路径整段丢掉
//      （快路径切在 body 字段组起点），trunc=1 筛选就会漏掉客户端侧截断的记录。
//   ② captureFile 是落盘时回填的 → 恒为最后一个键。
function REC(id, o = {}) {
    const rec = {
        v: 1,
        t: o.t || `2026-12-06T00:00:${String(id % 100).padStart(2, '0')}.000Z`,
        id,
        method: 'POST',
        path: o.path || '/plain/v1/chat/completions',
        endpoint: o.endpoint || '/plain',
        backend: o.backend || 'up',
        modelRequested: 'gpt-4',
        modelFinal: 'gpt-4',
        status: o.status === undefined ? 200 : o.status,
        protocolConverted: !!o.protocolConverted,
        stream: false,
        durationMs: 12,
        requestBodyTruncated: !!o.requestBodyTruncated,
        responseBodyTruncated: !!o.responseBodyTruncated,
        requestBodyBytes: 30,
        responseBodyBytes: 14,
        upstreamRequestBodyBytes: o.upstreamRequestBody ? Buffer.byteLength(o.upstreamRequestBody, 'utf8') : 0,
        ...(o.clientResponseBody !== undefined
            ? { clientResponseBodyBytes: Buffer.byteLength(o.clientResponseBody, 'utf8') }
            : null),
        ...(o.clientResponseBodyTruncated !== undefined
            ? { clientResponseBodyTruncated: !!o.clientResponseBodyTruncated }
            : null),
        requestHeaders: ['content-type', 'application/json'],
        upstreamRequestHeaders: ['content-type', 'application/json'],
        responseHeaders: ['content-type', 'application/json'],
        requestBody: o.requestBody === undefined ? `{"model":"gpt-4","messages":[],"n":${id}}` : o.requestBody,
        responseBody: o.responseBody === undefined ? `resp-body-${id}` : o.responseBody,
    };
    // 上游请求体 / 客户端响应体：生产形态里排在 responseBody 之后（captureFile 之前）
    if (o.upstreamRequestBody !== undefined) rec.upstreamRequestBody = o.upstreamRequestBody;
    if (o.clientResponseBody !== undefined) rec.clientResponseBody = o.clientResponseBody;
    rec.captureFile = o.captureFile || 'capture-20261206-010.zst';
    return rec;
}

describe('抓包开关契约：durationMin 边界矩阵 / 续期重置 / 停止幂等', () => {
    const { tmp, dir } = newCaptureDir('imp-capapi-sw-');
    let mock = null;
    let svc = null;
    let admin = '';
    let sudo = '';

    const postCapture = (body) => fetch(`${svc.baseUrl}/_admin/api/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `${admin}; ${sudo}` },
        body: JSON.stringify(body),
    });
    const streamState = async () => (await fetch(`${svc.baseUrl}/_admin/api/capture/stream?since=0`,
        { headers: { Cookie: admin } })).json();

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE,
            env: { CAPTURE_DIR: dir, ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
            endpoints: [{ path: '/plain', default_backend: 'mock', protocol: 'openai' }],
        });
        admin = await h.login(svc.baseUrl, PASSWORD);
        sudo = await h.sudo(svc.baseUrl, SUDO_PASS);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('durationMin 缺席 → 缺省 15 分钟（裸 API 不传字段）', async () => {
        const r = await postCapture({});
        assert.equal(r.status, 200, 'durationMin 缺席应按缺省开窗');
        const body = await r.json();
        assert.equal(body.ok, true);
        assert.ok(Number.isFinite(body.expiresAt), '应回 expiresAt（毫秒时间戳）');
        const delta = body.expiresAt - Date.now();
        // 缺省值来自 capture.js 的 DEFAULT_DURATION_MIN = 15
        assert.ok(delta > 14 * 60000 && delta <= 15 * 60000,
            `expiresAt 应约 15 分钟后（capture.js DEFAULT_DURATION_MIN=15），实际差 ${delta}ms`);
        const st = await streamState();
        assert.equal(st.enabled, true, '窗口应为开启态');
    });

    it('durationMin 为 null / 0 / 负数 / 非整数 / 字符串 / 布尔 → 400 且不开窗', async () => {
        // 基线：先确保窗口是关闭态（失败的开窗不得留下半个开启的窗口）
        const stop = await postCapture({ enabled: false });
        assert.equal(stop.status, 200, '停止应 200');
        assert.equal((await streamState()).enabled, false, '前置：窗口应为关闭态');
        // 显式传了非法值不得被当成「没传」而静默放行（capture.js resolveDuration 只把 undefined 当缺省）
        for (const bad of [null, 0, -5, 1.5, '10', true]) {
            const r = await postCapture({ durationMin: bad });
            assert.equal(r.status, 400, `durationMin=${JSON.stringify(bad)} 应 400`);
            const body = await r.json();
            assert.equal(body.error, 'durationMin 需为正整数分钟',
                `durationMin=${JSON.stringify(bad)} 应回中文原因（实得 ${body.error}）`);
            const st = await streamState();
            assert.equal(st.enabled, false, `durationMin=${JSON.stringify(bad)} 失败后不得开窗`);
            assert.equal(st.expiresAt, 0, `durationMin=${JSON.stringify(bad)} 失败后 expiresAt 应仍为 0`);
        }
    });

    it('durationMin 合法正整数 → 200，expiresAt = now + N 分钟', async () => {
        const r = await postCapture({ durationMin: 3 });
        assert.equal(r.status, 200);
        const body = await r.json();
        const delta = body.expiresAt - Date.now();
        assert.ok(delta > 2.5 * 60000 && delta <= 3 * 60000 + 5000,
            `expiresAt 应约 3 分钟后，实际差 ${delta}ms`);
    });

    it('续期：重置截止时刻不叠加；续期同样支持缺省 15 分钟', async () => {
        const on = await postCapture({ durationMin: 1 });
        const e1 = (await on.json()).expiresAt;
        const ext = await postCapture({ durationMin: 5 });
        assert.equal(ext.status, 200);
        const e2 = (await ext.json()).expiresAt;
        assert.ok(e2 > e1 + 180000,
            `续期应重置截止时刻（now+5min），而不是在原截止时刻上叠加（e1=${e1} e2=${e2}）`);
        assert.ok(e2 <= Date.now() + 5 * 60000 + 10000, '续期后的截止时刻应约为 now+5min');

        // 续期分支同样遵守缺省 15（capture.js extend 走同一个 resolveDuration）
        const extDef = await postCapture({});
        assert.equal(extDef.status, 200, '续期时缺席 durationMin 也应按缺省 15 处理');
        const e3 = (await extDef.json()).expiresAt;
        const d3 = e3 - Date.now();
        assert.ok(d3 > 14 * 60000 && d3 <= 15 * 60000 + 5000,
            `续期缺省应约 15 分钟，实际差 ${d3}ms`);
    });

    it('已启用时非法 durationMin → 400 且窗口状态不被改动', async () => {
        const before = await streamState();
        assert.equal(before.enabled, true, '前置：窗口应处于开启态');
        const r = await postCapture({ durationMin: null });
        assert.equal(r.status, 400, '已启用时的非法续期应 400');
        const after = await streamState();
        assert.equal(after.enabled, true, '失败的续期不得关窗');
        assert.equal(after.expiresAt, before.expiresAt,
            '失败的续期不得改动截止时刻（extend 在校验失败时提前返回）');
    });

    it('enabled:false → 200，窗口关闭（enabled=false、expiresAt=0），可重复调用', async () => {
        const r = await postCapture({ enabled: false });
        assert.equal(r.status, 200);
        assert.deepEqual(await r.json(), { ok: true }, '停止只回 ok:true');
        const st = await streamState();
        assert.equal(st.enabled, false, '停止后 enabled 应为 false');
        assert.equal(st.expiresAt, 0, '停止后 expiresAt 应归零');
        const again = await postCapture({ enabled: false });
        assert.equal(again.status, 200, '重复停止应幂等 200');
    });
});

describe('抓包开关契约：未配 CAPTURE_DIR 时开启被拒、停止照常', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-capapi-nodir-'));
    let mock = null;
    let svc = null;
    let admin = '';
    let sudo = '';

    const postCapture = (body) => fetch(`${svc.baseUrl}/_admin/api/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `${admin}; ${sudo}` },
        body: JSON.stringify(body),
    });

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE,
            // 显式置空：配置侧 env.CAPTURE_DIR || '' → 未配置（不留住宿主环境的同名变量）
            env: { CAPTURE_DIR: '', ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
            endpoints: [{ path: '/plain', default_backend: 'mock', protocol: 'openai' }],
        });
        admin = await h.login(svc.baseUrl, PASSWORD);
        sudo = await h.sudo(svc.baseUrl, SUDO_PASS);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('开启分支（durationMin）未配 CAPTURE_DIR → 403 且给出中文原因', async () => {
        const r = await postCapture({ durationMin: 5 });
        assert.equal(r.status, 403, '未配 CAPTURE_DIR 时开窗应 403');
        assert.deepEqual(await r.json(), { error: '需先在 env 配置 CAPTURE_DIR' },
            '应回明确的中文原因（管理员据此知道先去配 env）');
    });

    it('停止分支（enabled:false）与 CAPTURE_DIR 无关 → 200', async () => {
        // 停止分支在 403 守卫**之前**返回：若把守卫提到停止分支之前，管理员将无法停窗，
        // 正在写盘的抓包文件永远收不了尾（压缩帧不收尾 → 归档页永远读不到）。
        const r = await postCapture({ enabled: false });
        assert.equal(r.status, 200, '停止与是否配置 CAPTURE_DIR 无关，应 200');
        assert.deepEqual(await r.json(), { ok: true });
    });

    it('停止后窗口仍是关闭态（不得误开窗）', async () => {
        const st = await (await fetch(`${svc.baseUrl}/_admin/api/capture/stream?since=0`,
            { headers: { Cookie: admin } })).json();
        assert.equal(st.enabled, false, '未配 CAPTURE_DIR 时窗口应始终关闭');
        assert.equal(st.expiresAt, 0);
        assert.equal(st.activeFile, null, '无活动文件');
    });

    it('flush 在未配 CAPTURE_DIR 时幂等：200 + flushed:null', async () => {
        const r = await fetch(`${svc.baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: `${admin}; ${sudo}` },
        });
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.equal(body.ok, true);
        assert.equal(body.flushed, null, '无活动文件时 flushed 应为 null（幂等，不报错）');
    });
});

describe('/body 四侧契约：侧别映射、正文缺失语义、upstreamRequest 恒不截断', () => {
    const MAX = 1024;                        // CAPTURE_MAX_BODY 的配置下限（config.js min=1024）
    const BIG = 'y'.repeat(4000);            // 上游响应正文：远超上限 → 触发截断
    const { tmp, dir } = newCaptureDir('imp-capapi-body-');
    let mock = null;
    let svc = null;
    let admin = '';
    let sudo = '';
    let fileName = '';
    let plainRec = null;
    let convRec = null;
    let plainReqBody = '';
    let upstreamConvBody = '';               // mock 上游收到的转换后请求体（用于交叉核对）

    const q = (pathname, params) => {
        const u = new URL(`${svc.baseUrl}/_admin/api/capture/${pathname}`);
        for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
        return fetch(u, { headers: { Cookie: `${admin}; ${sudo}` } });
    };

    before(async () => {
        mock = await h.startMockUpstream([
            {
                method: 'POST', path: '/plain/v1/chat/completions',
                body: {
                    id: 'chatcmpl-small', object: 'chat.completion', created: 1, model: 'echo',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'small-ok' }, finish_reason: 'stop' }],
                },
            },
            {
                method: 'POST', path: '/anthropic/v1/chat/completions',
                body: {
                    id: 'chatcmpl-big', object: 'chat.completion', created: 1, model: 'echo',
                    choices: [{ index: 0, message: { role: 'assistant', content: BIG }, finish_reason: 'stop' }],
                },
            },
        ]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE,
            env: {
                CAPTURE_DIR: dir,
                CAPTURE_MAX_BODY: String(MAX),
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
            },
            backends: { up: { target: mock.baseUrl, protocol: 'openai' } },
            endpoints: [
                { path: '/plain', default_backend: 'up', protocol: 'openai' },       // → passthrough（直连未改写）
                { path: '/anthropic', default_backend: 'up', protocol: 'anthropic' }, // → anthropic-compat（协议转换）
            ],
        });
        admin = await h.login(svc.baseUrl, PASSWORD);
        sudo = await h.sudo(svc.baseUrl, SUDO_PASS);

        // 开窗
        const on = await fetch(`${svc.baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${admin}; ${sudo}` },
            body: JSON.stringify({ durationMin: 5 }),
        });
        assert.equal(on.status, 200, '开窗应 200');

        // ① 直连未改写（小请求、小响应）
        plainReqBody = JSON.stringify({ model: 'gpt-4', messages: [{ role: 'user', content: 'small' }] });
        const p1 = await fetch(`${svc.baseUrl}/plain/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: plainReqBody,
        });
        assert.equal(p1.status, 200, '直连请求应被转发');
        await p1.text();

        // ② 协议转换（大请求、大响应）→ 四侧齐备
        const bigReq = JSON.stringify({
            model: 'claude-3-5-sonnet', max_tokens: 16,
            messages: [{ role: 'user', content: 'q'.repeat(4000) }],
        });
        const p2 = await fetch(`${svc.baseUrl}/anthropic/v1/messages`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bigReq,
        });
        assert.equal(p2.status, 200, '转换请求应被转发');
        await p2.text();

        // 收尾落盘（flush 会 await 写队列尾部 → 文件此刻已可读）
        const fl = await fetch(`${svc.baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: `${admin}; ${sudo}` },
        });
        assert.equal(fl.status, 200);
        const flBody = await fl.json();
        assert.ok(flBody.flushed && flBody.flushed.name, 'flush 应回落盘文件名');
        fileName = flBody.flushed.name;

        const recs = await readCaptureFile(path.join(dir, fileName));
        // Task 5 快路径抓包 model 回填落地：直连端点走快路径（网关不读 body），
        // finalize 时对 tee 收集的请求体扫顶层 model → 按 modelRequested 定位恢复
        plainRec = recs.find(r => r.modelRequested === 'gpt-4');
        convRec = recs.find(r => r.modelRequested === 'claude-3-5-sonnet');
        assert.ok(plainRec, '落盘文件里应有直连记录');
        assert.ok(convRec, '落盘文件里应有转换记录');

        // mock 上游收到的转换后请求体（与上游请求侧正文交叉核对）
        const upstreamReq = mock.requests().find(r => r.path === '/anthropic/v1/chat/completions');
        assert.ok(upstreamReq, 'mock 上游应收到转换后的请求');
        upstreamConvBody = upstreamReq.body;
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('直连未改写：request/response 侧有正文且未截断', async () => {
        const r = await q('body', { id: String(plainRec.id), file: fileName, side: 'request' });
        assert.equal(r.status, 200, 'request 侧应 200');
        assert.equal(r.headers.get('x-capture-side'), 'request');
        assert.equal(r.headers.get('x-capture-truncated'), '0', '小请求不该截断');
        assert.equal(r.headers.get('x-capture-bytes'), String(Buffer.byteLength(plainReqBody, 'utf8')),
            '字节数头应等于请求体字节数');
        assert.equal(await r.text(), plainReqBody, 'request 侧应回客户端原始请求体');

        const rr = await q('body', { id: String(plainRec.id), file: fileName, side: 'response' });
        assert.equal(rr.status, 200, 'response 侧应 200');
        assert.equal(rr.headers.get('x-capture-side'), 'response');
        assert.equal(rr.headers.get('x-capture-truncated'), '0');
        assert.match(await rr.text(), /small-ok/, 'response 侧应回上游响应原文');
    });

    it('直连未改写：upstreamRequest / clientResponse 两侧无正文 → 404 body unavailable', async () => {
        // 直连未改写：没有上游请求体（未做协议转换）、没有客户端响应体（客户端字节 == 上游字节）
        for (const side of ['upstreamRequest', 'clientResponse']) {
            const r = await q('body', { id: String(plainRec.id), file: fileName, side });
            assert.equal(r.status, 404, `${side} 侧无正文应 404`);
            const body = await r.json();
            assert.equal(body.error, 'body unavailable', `${side} 应回 body unavailable（实得 ${body.error}）`);
            assert.equal(body.message, '该侧正文不可用', `${side} 应给中文说明`);
        }
    });

    it('协议转换：request/response/clientResponse 三侧超上限被截断，各留上限字节', async () => {
        for (const side of ['request', 'response', 'clientResponse']) {
            const r = await q('body', { id: String(convRec.id), file: fileName, side });
            assert.equal(r.status, 200, `${side} 侧应 200`);
            assert.equal(r.headers.get('x-capture-truncated'), '1', `${side} 侧超上限应报截断`);
            assert.equal(r.headers.get('x-capture-bytes'), String(MAX),
                `${side} 侧截断后只留上限字节`);
            const text = await r.text();
            assert.equal(Buffer.byteLength(text, 'utf8'), MAX, `${side} 侧正文长度应恰为上限`);
        }
    });

    it('协议转换：upstreamRequest 侧恒不截断（其它侧被截断时它仍是 0，且内容超过上限）', async () => {
        // 上游请求体存的是协议转换后的完整请求（截了就没法转发）→ 该侧从不做截断
        const r = await q('body', { id: String(convRec.id), file: fileName, side: 'upstreamRequest' });
        assert.equal(r.status, 200, 'upstreamRequest 侧应 200');
        assert.equal(r.headers.get('x-capture-side'), 'upstreamRequest');
        assert.equal(r.headers.get('x-capture-truncated'), '0', '上游请求侧从不截断');
        const text = await r.text();
        const bytes = Number(r.headers.get('x-capture-bytes'));
        assert.equal(bytes, Buffer.byteLength(text, 'utf8'), '字节数头应与实际正文长度一致');
        assert.ok(bytes > MAX,
            `上游请求体不应被上限截断（实得 ${bytes} 字节，上限 ${MAX}）——它必须完整才能转发`);
        assert.equal(text, upstreamConvBody, '上游请求侧正文应与上游实际收到的请求体逐字节一致');
    });

    it('权威协议信号头：按记录的 endpoint/backend 查当前配置下发', async () => {
        const r = await q('body', { id: String(convRec.id), file: fileName, side: 'clientResponse' });
        assert.equal(r.status, 200);
        // 端点协议在 config.js 归一：anthropic → anthropic-compat；openai → passthrough
        assert.equal(r.headers.get('x-capture-endpoint-protocol'), 'anthropic-compat',
            '端点协议应取当前配置里该端点的协议');
        assert.equal(r.headers.get('x-capture-backend-protocol'), 'openai',
            '后端协议应取当前配置里该后端的协议');

        const p = await q('body', { id: String(plainRec.id), file: fileName, side: 'response' });
        assert.equal(p.headers.get('x-capture-endpoint-protocol'), 'passthrough',
            '直连端点的协议应归一为 passthrough');
        assert.equal(p.headers.get('x-capture-backend-protocol'), 'openai');
    });
});

describe('权威协议信号头的降级路径：端点/后端已改名或删除 → 头给空串', () => {
    const { tmp, dir } = newCaptureDir('imp-capapi-proto-');
    const FIXTURE = 'capture-20261206-020.zst';
    let mock = null;
    let svc = null;
    let admin = '';
    let sudo = '';

    const q = (pathname, params) => {
        const u = new URL(`${svc.baseUrl}/_admin/api/capture/${pathname}`);
        for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
        return fetch(u, { headers: { Cookie: `${admin}; ${sudo}` } });
    };

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE,
            env: { CAPTURE_DIR: dir, ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
            backends: { up: { target: mock.baseUrl, protocol: 'openai' } },
            endpoints: [{ path: '/plain', default_backend: 'up', protocol: 'openai' }],
        });
        admin = await h.login(svc.baseUrl, PASSWORD);
        sudo = await h.sudo(svc.baseUrl, SUDO_PASS);

        // 两条记录：一条的端点/后端还在当前配置里，一条的端点与后端都已不存在
        await writeCaptureFile(dir, FIXTURE, [
            REC(601, { captureFile: FIXTURE, endpoint: '/plain', backend: 'up', responseBody: 'proto-live' }),
            REC(602, { captureFile: FIXTURE, endpoint: '/gone-endpoint', backend: 'ghost-backend', responseBody: 'proto-gone' }),
        ]);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('配置里查得到的端点/后端 → 下发对应协议值', async () => {
        const r = await q('body', { id: '601', file: FIXTURE, side: 'response' });
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('x-capture-endpoint-protocol'), 'passthrough');
        assert.equal(r.headers.get('x-capture-backend-protocol'), 'openai');
    });

    it('配置里查不到的端点/后端 → 两个协议头都是空串（前端退回结构判据）', async () => {
        const r = await q('body', { id: '602', file: FIXTURE, side: 'response' });
        assert.equal(r.status, 200, '查不到配置不应影响取正文本身');
        assert.equal(await r.text(), 'proto-gone');
        // 空串 = 「查不到」，前端据此退回结构判据认族（而不是拿一个错的协议值）
        assert.equal(r.headers.get('x-capture-endpoint-protocol'), '',
            '端点已不存在时协议头应为空串（实得 ' + JSON.stringify(r.headers.get('x-capture-endpoint-protocol')) + '）');
        assert.equal(r.headers.get('x-capture-backend-protocol'), '',
            '后端已不存在时协议头应为空串（实得 ' + JSON.stringify(r.headers.get('x-capture-backend-protocol')) + '）');
    });
});

describe('崩溃残留的同名抓包文件：新记录顺延到下一个序号，残留文件字节保持原样', () => {
    const { tmp, dir } = newCaptureDir('imp-capapi-resid-');
    const day = captureMod.dayStr();       // 与服务端 dayStr 同口径（同一台机器、同一时区）
    const RESIDUE = `capture-${day}-001.zst`;
    const FRESH = `capture-${day}-002.zst`;
    let mock = null;
    let svc = null;
    let admin = '';
    let sudo = '';
    let residueBytes = null;

    const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

    const q = (pathname, params, cookie) => {
        const u = new URL(`${svc.baseUrl}/_admin/api/capture/${pathname}`);
        for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
        return fetch(u, { headers: { Cookie: cookie } });
    };

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE,
            env: { CAPTURE_DIR: dir, ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
            endpoints: [{ path: '/plain', default_backend: 'mock', protocol: 'openai' }],
        });
        admin = await h.login(svc.baseUrl, PASSWORD);
        sudo = await h.sudo(svc.baseUrl, SUDO_PASS);

        // 预置「上次进程崩溃留下的截断抓包文件」：zstd 帧尾部被截断（Node 解压必报错）
        const zstd = zlib.createZstdCompress();
        const chunks = [];
        zstd.on('data', c => chunks.push(c));
        const done = new Promise(res => zstd.on('end', res));
        zstd.end(Buffer.from('residue-from-previous-crash', 'utf8'));
        await done;
        const buf = Buffer.concat(chunks);
        fs.writeFileSync(path.join(dir, RESIDUE), buf.subarray(0, buf.length - 5));
        residueBytes = fs.readFileSync(path.join(dir, RESIDUE));
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('预置同名残留文件后开窗抓包：新记录落进下一个序号的新文件', async () => {
        const on = await fetch(`${svc.baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${admin}; ${sudo}` },
            body: JSON.stringify({ durationMin: 5 }),
        });
        assert.equal(on.status, 200, '开窗应 200');

        // 先轮询一次 stream：建立内存缓冲的惰性窗口（否则新记录不入内存，看不到 captureFile）
        await (await fetch(`${svc.baseUrl}/_admin/api/capture/stream?since=0`,
            { headers: { Cookie: admin } })).json();

        const pr = await fetch(`${svc.baseUrl}/plain/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-4', messages: [] }),
        });
        assert.notEqual(pr.status, 404, '代理请求应被转发');
        await pr.text();

        let entry = null;
        await h.waitFor(async () => {
            const s = await (await fetch(`${svc.baseUrl}/_admin/api/capture/stream?since=0`,
                { headers: { Cookie: admin } })).json();
            // Task 5 快路径抓包 model 回填落地：按请求体里的 modelRequested 定位恢复
            entry = s.entries.find(e => e.modelRequested === 'gpt-4');
            assert.ok(entry, '内存缓冲里尚无该记录');
        }, 5000, '抓包记录入内存');

        assert.equal(entry.captureFile, FRESH,
            `新记录必须落进新序号文件 ${FRESH}（绝不向同名残留文件追加 zstd 帧）`);
        // 写流是异步 open 的：文件稍后才出现在盘上（此刻是 0 字节——压缩器从不 flush）
        await h.waitFor(async () => {
            assert.equal(fs.existsSync(path.join(dir, FRESH)), true, '新序号文件尚未建出');
        }, 5000, '新序号文件建出');
    });

    it('残留文件字节保持原样（既没被追加，也没被修复/截断重写）', async () => {
        const now = fs.readFileSync(path.join(dir, RESIDUE));
        assert.equal(now.length, residueBytes.length, '残留文件长度不应变化');
        assert.equal(sha(path.join(dir, RESIDUE)), crypto.createHash('sha256').update(residueBytes).digest('hex'),
            '残留文件内容不应被改写（追加新帧会改变字节）');
    });

    it('/files 同时列出残留文件与新文件，且只有新文件被标 active', async () => {
        const out = await (await q('files', {}, admin)).json();
        assert.equal(out.available, true);
        const names = out.files.map(f => f.name);
        assert.ok(names.includes(RESIDUE), '残留文件应仍列在文件列表里');
        assert.ok(names.includes(FRESH), '新序号文件应列在文件列表里');
        const fresh = out.files.find(f => f.name === FRESH);
        const residue = out.files.find(f => f.name === RESIDUE);
        assert.equal(fresh.active, true, '正在写的文件应标 active');
        assert.equal(residue.active, false, '残留文件不是正在写的文件');
    });

    it('归档 index：活动文件 state=active（无 error 文案）；收尾后新文件可读出记录', async () => {
        // 窗口仍开着：新文件是活动文件（压缩帧未收尾）→ state=active，且不是错误态
        const active = await (await q('archive', { file: FRESH }, admin)).json();
        assert.equal(active.state, 'active', '正在写的文件应是 active');
        assert.equal(active.error, undefined, 'active 不是错误态，不该带 error 文案');

        // 收尾：压缩帧 end 落盘 → 文件变成「已收尾」，归档页能扫出记录
        const fl = await fetch(`${svc.baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: `${admin}; ${sudo}` },
        });
        assert.equal(fl.status, 200);
        assert.equal((await fl.json()).flushed.name, FRESH, '收尾的应是新序号文件');

        const done = await (await q('archive', { file: FRESH }, admin)).json();
        assert.equal(done.state, 'ok', '收尾后应是 ok');
        assert.equal(done.total, 1, '新文件里应有 1 条记录');
        assert.equal(done.entries[0].id, 1, '记录 id 应为该次抓包的自增 id');

        // 残留文件：截断帧读不出完整记录（不得把残留里的半截数据当成记录）
        const residue = await (await q('archive', { file: RESIDUE }, admin)).json();
        assert.equal(residue.entries.length, 0, '残留文件不应产出任何记录');
    });

    it('残留文件不被归档读盘改写（扫描前后字节一致）', async () => {
        const before = sha(path.join(dir, RESIDUE));
        await (await q('archive', { file: RESIDUE }, admin)).json();
        const after = sha(path.join(dir, RESIDUE));
        assert.equal(after, before, '归档扫描是只读的，不得改写盘上文件');
    });
});

describe('归档读取契约：筛选 / 分页 / 索引 state / 搜索顺序 / 文件枚举 / 路径穿越', () => {
    const { tmp, dir } = newCaptureDir('imp-capapi-arch-');
    const MAIN = 'capture-20261206-010.zst';
    const BIG = 'capture-20261206-011.zst';
    const EMPTY = 'capture-20261206-012.zst';
    const DIRLIKE = 'capture-20261206-013.zst';   // 目录形态（误建/残留）
    const LATER = 'capture-20261208-001.zst';
    const SENTINEL = 'SENTINEL-DO-NOT-LEAK';
    let mock = null;
    let svc = null;
    let admin = '';
    let sudo = '';

    const q = (pathname, params, cookie) => {
        const u = new URL(`${svc.baseUrl}/_admin/api/capture/${pathname}`);
        for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
        return fetch(u, { headers: { Cookie: cookie || `${admin}; ${sudo}` } });
    };

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE,
            env: { CAPTURE_DIR: dir, ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS },
            backends: { up: { target: mock.baseUrl, protocol: 'openai' } },
            endpoints: [{ path: '/plain', default_backend: 'up', protocol: 'openai' }],
        });
        admin = await h.login(svc.baseUrl, PASSWORD);
        sudo = await h.sudo(svc.baseUrl, SUDO_PASS);

        // 主夹具：5 条记录，状态码/时间/截断标记各不相同
        await writeCaptureFile(dir, MAIN, [
            REC(501, {
                captureFile: MAIN, t: '2026-12-06T00:00:01.000Z', status: 200, protocolConverted: true,
                requestBody: '{"model":"gpt-4","q":"alpha"}',
                responseBody: 'resp alpha 501',
                upstreamRequestBody: 'up alpha 501',
                clientResponseBody: 'cli alpha 501',
                clientResponseBodyTruncated: false,
            }),
            REC(502, {
                captureFile: MAIN, t: '2026-12-06T00:00:02.000Z', status: 404,
                requestBody: 'req-502 beta', responseBody: 'resp-502 beta', requestBodyTruncated: true,
            }),
            REC(503, {
                captureFile: MAIN, t: '2026-12-06T00:00:03.000Z', status: 500,
                requestBody: 'req-503 gamma', responseBody: 'resp-503 gamma', responseBodyTruncated: true,
            }),
            REC(504, {
                captureFile: MAIN, t: '2026-12-07T00:00:04.000Z', status: 200,
                requestBody: 'req-504 delta', responseBody: 'resp-504 delta',
            }),
            REC(505, {
                captureFile: MAIN, t: '2026-12-08T00:00:05.000Z', status: 200,
                requestBody: 'req-505 eps', responseBody: 'resp-505 eps',
                clientResponseBody: 'cli-505 eps', clientResponseBodyTruncated: true,
            }),
        ]);

        // 多命中夹具：250 条记录都含 zeta（用于搜索的 200 条硬上限）
        await writeCaptureFile(dir, BIG, Array.from({ length: 250 }, (_, i) =>
            REC(1000 + i, {
                captureFile: BIG, t: '2026-12-09T00:00:00.000Z',
                requestBody: `req zeta ${1000 + i}`, responseBody: `resp zeta ${1000 + i}`,
            })));

        // 0 字节文件 = 未收尾的抓包文件（压缩器从不 flush）
        fs.writeFileSync(path.join(dir, EMPTY), '');
        // 目录形态的 capture-*.zst（误建/残留）—— 不得被列进归档文件列表
        fs.mkdirSync(path.join(dir, DIRLIKE));
        fs.writeFileSync(path.join(dir, DIRLIKE, 'inner.txt'), 'not-a-capture-file');
        // 更晚日期的文件（排序用）
        await writeCaptureFile(dir, LATER, [
            REC(901, { captureFile: LATER, t: '2026-12-08T09:00:00.000Z', responseBody: 'later-record' }),
        ]);
        // 穿越夹具：位于抓包目录的上级目录，任何被放行的穿越都会读到它
        fs.writeFileSync(path.join(tmp, 'secret.txt'), SENTINEL);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('status 多值并集：命中任一状态码即入选；去重与空格容错', async () => {
        const both = await (await q('archive', { file: MAIN, status: '200,404' }, admin)).json();
        // 夹具里 200 → 3 条(501/504/505)、404 → 1 条(502)
        assert.equal(both.total, 4, '两个状态码应取并集');
        assert.deepEqual(both.entries.map(e => e.id).sort((a, b) => a - b), [501, 502, 504, 505]);

        const spaced = await (await q('archive', { file: MAIN, status: '200, 404' }, admin)).json();
        assert.equal(spaced.total, 4, 'status 里的空格应被容错（逐段 trim）');

        const dup = await (await q('archive', { file: MAIN, status: '404,404,404' }, admin)).json();
        assert.equal(dup.total, 1, '重复的状态码应按集合去重');
        assert.equal(dup.entries[0].id, 502);

        const none = await (await q('archive', { file: MAIN, status: '503' }, admin)).json();
        assert.equal(none.total, 0, '没有记录的状态码应命中 0 条');
        assert.equal(none.entries.length, 0);
        assert.equal(none.totalAll, 5, 'totalAll 恒为索引条数（不受筛选影响）');
    });

    it('trunc=1：命中任一侧被截断的记录（含客户端侧）', async () => {
        const out = await (await q('archive', { file: MAIN, trunc: '1' }, admin)).json();
        // 502 请求侧截断、503 响应侧截断、505 客户端侧截断
        assert.deepEqual(out.entries.map(e => e.id).sort((a, b) => a - b), [502, 503, 505]);
        assert.equal(out.total, 3);
    });

    it('from/to 是闭区间：端点时刻含在内；只给一侧时另一侧不设限', async () => {
        const closed = await (await q('archive', {
            file: MAIN, from: '2026-12-06T00:00:02.000Z', to: '2026-12-07T00:00:04.000Z',
        }, admin)).json();
        assert.deepEqual(closed.entries.map(e => e.id), [502, 503, 504], '闭区间应含两端');

        const fromOnly = await (await q('archive', { file: MAIN, from: '2026-12-06T00:00:02.000Z' }, admin)).json();
        assert.deepEqual(fromOnly.entries.map(e => e.id), [502, 503, 504, 505]);

        const toOnly = await (await q('archive', { file: MAIN, to: '2026-12-06T00:00:02.000Z' }, admin)).json();
        assert.deepEqual(toOnly.entries.map(e => e.id), [501, 502]);

        const reversed = await (await q('archive', {
            file: MAIN, from: '2026-12-07T00:00:00.000Z', to: '2026-12-06T00:00:00.000Z',
        }, admin)).json();
        assert.equal(reversed.total, 0, 'from 晚于 to 时应命中 0 条');
        assert.equal(reversed.entries.length, 0);
    });

    it('分页：offset 越界返回空页但 total 不变；limit 为上限值不报错', async () => {
        const atEnd = await (await q('archive', { file: MAIN, offset: '5' }, admin)).json();
        assert.equal(atEnd.total, 5, '越界时 total 仍是命中总条数');
        assert.equal(atEnd.entries.length, 0, 'offset == total 时应返回空页');
        assert.equal(atEnd.offset, 5, '响应应回显请求的 offset');

        const beyond = await (await q('archive', { file: MAIN, offset: '99' }, admin)).json();
        assert.equal(beyond.entries.length, 0, 'offset 远超总数时应返回空页');
        assert.equal(beyond.total, 5);

        const last = await (await q('archive', { file: MAIN, offset: '4', limit: '1' }, admin)).json();
        assert.equal(last.entries.length, 1, '应返回最后一条');
        assert.equal(last.entries[0].id, 505);

        const cap = await q('archive', { file: MAIN, limit: '1000' }, admin);
        assert.equal(cap.status, 200, 'limit 取上限值不应报错');
        assert.equal((await cap.json()).entries.length, 5);

        const overCap = await q('archive', { file: MAIN, limit: '1001' }, admin);
        assert.equal(overCap.status, 200, 'limit 超上限应被钳制而非报错');
        assert.equal((await overCap.json()).entries.length, 5);
    });

    it('筛选与分页组合：total 是筛选后的条数，entries 是当页切片', async () => {
        const out = await (await q('archive', { file: MAIN, status: '200,404', limit: '2', offset: '1' }, admin)).json();
        assert.equal(out.total, 4, 'total 应是筛选命中数');
        assert.equal(out.entries.length, 2, 'entries 应是当页切片');
        assert.deepEqual(out.entries.map(e => e.id), [502, 504], '切片应从筛选结果里取');
    });

    it('索引 state：可读文件 ok；0 字节文件 unreadable 并给中文原因', async () => {
        const ok = await (await q('archive', { file: MAIN }, admin)).json();
        assert.equal(ok.state, 'ok', '已收尾且内容完整的文件应是 ok');
        assert.equal(ok.error, undefined, 'ok 态不该带 error 文案');
        assert.equal(ok.totalAll, 5);
        assert.equal(ok.badLines, 0);

        const empty = await (await q('archive', { file: EMPTY }, admin)).json();
        assert.equal(empty.state, 'unreadable', '0 字节（未收尾）文件应是 unreadable');
        assert.match(empty.error || '', /未收尾|0 字节/, `应给中文原因（实得 ${empty.error}）`);
        assert.equal(empty.entries.length, 0);
    });

    it('搜索：同一行多侧命中的顺序固定为 request → upstreamRequest → response → clientResponse', async () => {
        const out = await (await q('archive/search', { file: MAIN, q: 'alpha' })).json();
        assert.equal(out.total, 4, '四侧各命中一处');
        assert.deepEqual(out.hits.map(h => h.side), ['request', 'upstreamRequest', 'response', 'clientResponse'],
            '命中条目顺序应按固定侧别序（否则归档页里同一行的多侧命中顺序会漂移）');
        assert.ok(out.hits.every(h => h.line === 1), '命中行号应都是 1');
    });

    it('搜索：纯空白关键词是合法检索内容（不得被当成空关键词）', async () => {
        // 空串才由路由层判 400；纯空白串要按「搜空格」处理
        const out = await (await q('archive/search', { file: MAIN, q: ' ' })).json();
        assert.ok(Array.isArray(out.hits), '应回 hits 数组');
        assert.ok(out.total > 0, '夹具正文里含空格，应有命中');
        assert.ok(out.hits.every(h => h.snippet.includes(' ')), '命中片段应含被搜的空格');
    });

    it('搜索 limit：非正数回落缺省 200（不是 0 条）；1 条时截断；硬上限 200', async () => {
        const noLimit = await (await q('archive/search', { file: BIG, q: 'zeta' })).json();
        assert.equal(noLimit.hits.length, 200, '命中数不得超过 200 条硬上限');
        assert.equal(noLimit.truncated, true, '还有更多命中时应标 truncated');

        for (const bad of ['0', '-1']) {
            const out = await (await q('archive/search', { file: BIG, q: 'zeta', limit: bad })).json();
            assert.equal(out.hits.length, 200, `limit=${bad} 应回落缺省 200（实得 ${out.hits.length}）`);
            assert.equal(out.truncated, true);
        }

        const one = await (await q('archive/search', { file: BIG, q: 'zeta', limit: '1' })).json();
        assert.equal(one.hits.length, 1, 'limit=1 只应回 1 条');
        assert.equal(one.truncated, true, '还有更多命中时应标 truncated');
    });

    it('/files：目录形态的 capture-*.zst 不入列表；按日期倒序、同日 seq 升序', async () => {
        const out = await (await q('files', {}, admin)).json();
        const names = out.files.map(f => f.name);
        assert.ok(!names.includes(DIRLIKE), '目录形态的抓包文件不得被列进归档文件列表');
        assert.ok(names.includes(MAIN) && names.includes(BIG) && names.includes(EMPTY) && names.includes(LATER));
        const days = out.files.map(f => f.day);
        const sorted = [...days].sort().reverse();
        assert.deepEqual(days, sorted, '文件列表应按日期倒序');
        const sameDay = out.files.filter(f => f.day === '20261206').map(f => f.seq);
        assert.deepEqual(sameDay, [...sameDay].sort((a, b) => a - b), '同一日期内应按 seq 升序');
    });

    it('路径穿越的新形状在每个归档路由上都被路由层白名单拒绝', async () => {
        const badFiles = [
            '%2e%2e%2fsecret.txt',              // URL 编码的 ../secret.txt
            '..%2fcapture-20261206-010.zst',      // URL 编码的 ../ + 真实抓包文件名
            'capture-20261206-010.zst/',          // 尾斜杠（会被 path.join 当目录）
            'capture-20261206-010.ZST',           // 大写扩展名
            'capture-20261206-10.zst',            // 两位序号（白名单要求 ≥3 位）
            'capture-20261206-010.zst%00',        // 尾随 NUL
        ];
        for (const bad of badFiles) {
            for (const [route, extra] of [
                ['archive', {}],
                ['archive/record', { line: '1' }],
                ['archive/search', { q: 'x' }],
                ['body', { id: '1' }],
            ]) {
                // 手工拼查询串：精确控制编码形态（searchParams.set 会二次编码）
                const qs = new URLSearchParams(extra).toString();
                const url = `${svc.baseUrl}/_admin/api/capture/${route}?file=${bad}${qs ? '&' + qs : ''}`;
                const r = await fetch(url, { headers: { Cookie: `${admin}; ${sudo}` } });
                const text = await r.text();
                assert.ok(r.status === 404 || r.status === 400,
                    `${route}?file=${bad} 应 404/400，实得 ${r.status}`);
                assert.equal(JSON.parse(text).error, '抓包文件名不合法',
                    `${route}?file=${bad} 应由路由层文件名白名单拒绝`);
                assert.ok(!text.includes(SENTINEL), `${route}?file=${bad} 泄漏了文件内容`);
            }
        }
    });
});

describe('CAPTURE_MAX_BODY=-1：不截断（直连请求/响应两侧超旧默认 1MB 的全量收集，截断标记不误报）', () => {
    const { tmp, dir } = newCaptureDir('imp-capapi-unlimited-');
    const BIG_KB = 1200;                    // > 旧默认 1MB：旧配置下必被截断
    let mock = null;
    let svc = null;
    let admin = '';
    let sudo = '';

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE,
            env: {
                CAPTURE_DIR: dir,
                CAPTURE_MAX_BODY: '-1',     // 显式写 -1：不依赖宿主环境未设该变量
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
            },
            endpoints: [{ path: '/plain', default_backend: 'mock', protocol: 'openai' }],
        });
        admin = await h.login(svc.baseUrl, PASSWORD);
        sudo = await h.sudo(svc.baseUrl, SUDO_PASS);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('请求体与响应体均超 1MB：完整入记录，两侧 Truncated 均为 false', async () => {
        const on = await fetch(`${svc.baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${admin}; ${sudo}` },
            body: JSON.stringify({ durationMin: 5 }),
        });
        assert.equal(on.status, 200, '开窗应 200');

        const bigReq = JSON.stringify({ model: 'gpt-4', messages: [{ role: 'user', content: 'q'.repeat(BIG_KB * 1024) }] });
        const bigRes = await fetch(`${svc.baseUrl}/plain/v1/__big?kb=${BIG_KB}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bigReq,
        });
        assert.equal(bigRes.status, 200, '大响应请求应被转发');
        const resText = await bigRes.text();
        assert.ok(Buffer.byteLength(resText, 'utf8') > 1048576, '夹具：响应应超过旧默认 1MB');
        assert.ok(Buffer.byteLength(bigReq, 'utf8') > 1048576, '夹具：请求应超过旧默认 1MB');

        const fl = await fetch(`${svc.baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: `${admin}; ${sudo}` },
        });
        assert.equal(fl.status, 200);
        const { flushed } = await fl.json();
        assert.ok(flushed && flushed.name, 'flush 应回落盘文件名');

        const recs = await readCaptureFile(path.join(dir, flushed.name));
        const rec = recs.find(r => r.path === '/plain/v1/__big');
        assert.ok(rec, '落盘文件里应有该记录');

        assert.equal(rec.requestBodyTruncated, false, '不限时请求侧不得报截断');
        assert.equal(rec.responseBodyTruncated, false, '不限时响应侧不得报截断');
        assert.equal(rec.requestBody, bigReq, '请求侧应完整入记录（与入站原文一致）');
        assert.equal(rec.responseBody, resText, '响应侧应完整入记录');
        assert.equal(rec.responseBodyBytes, Buffer.byteLength(resText, 'utf8'), '字节数应与完整响应一致');
    });
});

// ===========================================================================
// 抓包解码：上限与降级
//
// 压缩报文按 Content-Encoding 解码后入记录（spec §5 口径）：
//   - CAPTURE_MAX_BODY 正值按**解码后字节**计上限：先解码，再对解码结果按 cap 截断/计数
//     （不是「解码前按原字节切」——那会把 cap 用在压缩字节上，记录里的明文照样超限）；
//   - 解码失败降级：存原始采集字节 utf8 并记 responseBodyDecodeError/requestBodyDecodeError；
//   - 默认 -1：无编码 body 不截断（编码体仅套 MAX_BODY_SIZE 防解压炸弹）。
// mock-backend 规则不支持压缩响应 → 压缩形态在测试内自建小上游（仿 startRawRecorder，
// 按精确路径路由三种形态）。客户端一律走 requestRaw（node:http 不自动解压，拿到的
// 才是上游真字节；bun fetch 会自动解压 gzip，掩盖主链路语义）。
// ===========================================================================
describe('抓包解码：上限与降级', () => {
    const MAX = 1024;
    const BIG_PLAIN = JSON.stringify({ huge: 'z'.repeat(4096) }); // 解压后 ≈4.1KB（gzip 线上字节远小于上限）
    const BAD_BYTES = 'plain-bytes-not-gzip-at-all';              // gzip 头 + 非压缩字节：解码必失败
    const { tmp, dir } = newCaptureDir('imp-capapi-dec-a-');      // svcA：CAPTURE_MAX_BODY=1024
    const { tmp: tmpB, dir: dirB } = newCaptureDir('imp-capapi-dec-b-'); // svcB：默认 -1
    let gzUp = null;   // 自建压缩上游（svcA 用）
    let mockB = null;  // -1 对照的 mock 上游（__big 夹具）
    let svcA = null;
    let svcB = null;
    let admin = '';
    let sudo = '';
    let adminB = '';
    let sudoB = '';
    let fileNameA = '';
    let bigRec = null;
    let badRec = null;
    let cvzRec = null;
    let badRes = null;   // /capz/bad 的客户端直收响应
    let cvzRes = null;   // /cvz 压缩请求的客户端直收响应
    let cvzUpBuf = null; // 上游收到的转换请求线上字节（重编码 gzip）
    let cutRec = null;   // 截断请求体记录（model 字符串被上限切断）
    let unlimRec = null; // svcB 的 -1 对照记录
    let unlimRes = null;

    const q = (pathname, params) => {
        const u = new URL(`${svcA.baseUrl}/_admin/api/capture/${pathname}`);
        for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
        return fetch(u, { headers: { Cookie: `${admin}; ${sudo}` } });
    };
    const openWindow = async (svc, cookie) => {
        const on = await fetch(`${svc.baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ durationMin: 5 }),
        });
        assert.equal(on.status, 200, '开窗应 200');
    };
    const flush = async (svc, cookie) => {
        const fl = await fetch(`${svc.baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: cookie },
        });
        assert.equal(fl.status, 200, 'flush 应 200');
        const { flushed } = await fl.json();
        assert.ok(flushed && flushed.name, 'flush 应回落盘文件名');
        return flushed.name;
    };

    before(async () => {
        const upRecs = []; // gzip 上游收到的请求（path + 线上字节，断言「记录明文 ≠ 线上压缩字节」用）
        // 自建压缩上游：mock-backend 规则不支持压缩响应。/big=gzip 大 JSON、
        // /bad=gzip 头+非压缩字节、/cvz/v1/chat/completions=转换端点的 OpenAI 形态响应
        gzUp = await new Promise((resolve) => {
            const server = http.createServer((req, res) => {
                const chunks = [];
                req.on('data', c => chunks.push(c));
                req.on('end', () => {
                    const p = req.url.split('?')[0];
                    const bodyBuf = Buffer.concat(chunks);
                    const reply = (headers, payload) => {
                        res.writeHead(200, headers);
                        res.end(payload);
                    };
                    // 代理转发的是全路径（端点前缀未剥）：按尾段路由
                    if (p.endsWith('/big')) {
                        reply({ 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
                            zlib.gzipSync(Buffer.from(BIG_PLAIN, 'utf8')));
                    } else if (p.endsWith('/bad')) {
                        reply({ 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, BAD_BYTES);
                    } else {
                        upRecs.push({ path: p, bodyBuf });
                        reply({ 'Content-Type': 'application/json' }, JSON.stringify({
                            id: 'chatcmpl-cvz', object: 'chat.completion', created: 1, model: 'echo',
                            choices: [{ index: 0, message: { role: 'assistant', content: 'cvz-ok' }, finish_reason: 'stop' }],
                        }));
                    }
                });
            });
            server.listen(0, '127.0.0.1', () => resolve({
                baseUrl: `http://127.0.0.1:${server.address().port}`,
                close: () => new Promise((done) => {
                    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
                    server.close(done);
                }),
            }));
        });

        svcA = await h.startService({
            portBase: PORT_BASE,
            backends: { capz: { target: gzUp.baseUrl, protocol: 'openai' } },
            endpoints: [
                { path: '/capz', default_backend: 'capz', protocol: 'openai' },
                { path: '/cvz', default_backend: 'capz', protocol: 'anthropic' }, // anthropic-compat → 档3 转换
            ],
            env: {
                CAPTURE_DIR: dir,
                CAPTURE_MAX_BODY: String(MAX),
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
            },
        });
        admin = await h.login(svcA.baseUrl, PASSWORD);
        sudo = await h.sudo(svcA.baseUrl, SUDO_PASS);
        await openWindow(svcA, `${admin}; ${sudo}`);

        // ① gzip 大响应（解压后 > 上限）→ 解码后按 cap 截断
        const big = await h.requestRaw(svcA.baseUrl, { method: 'POST', path: '/capz/big', body: '{}' });
        assert.equal(big.status, 200, 'gzip 大响应请求应被转发');

        // ② 坏 gzip 响应（gzip 头 + 非压缩字节）→ 解码失败降级
        badRes = await h.requestRaw(svcA.baseUrl, { method: 'POST', path: '/capz/bad', body: '{}' });
        assert.equal(badRes.status, 200, '坏 gzip 响应的代理转发本身应正常');

        // ③ 档3 压缩请求（转换端点）：upstreamRequestBody 应记编码前明文
        const gzReq = zlib.gzipSync(Buffer.from(JSON.stringify({
            model: 'claude-x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }],
        })));
        cvzRes = await h.requestRaw(svcA.baseUrl, {
            method: 'POST', path: '/cvz/v1/messages',
            headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
            body: gzReq,
        });
        assert.equal(cvzRes.status, 200, '压缩请求走转换应 200');

        // ④ 截断请求体：model 字符串被上限从中间切断 → 抓包不回填残值（维持原值口径）
        const cutBody = JSON.stringify({ model: 'm'.repeat(1500), messages: [] });
        assert.ok(Buffer.byteLength(cutBody, 'utf8') > MAX, '夹具：请求体应超上限');
        assert.ok(cutBody.indexOf('"model":"') + 10 + 1500 > MAX, '夹具：model 字符串应跨越上限切点');
        const cutRes = await h.requestRaw(svcA.baseUrl, { method: 'POST', path: '/capz/bigbody', body: cutBody });
        assert.equal(cutRes.status, 200, '截断请求体的转发应正常');

        fileNameA = await flush(svcA, `${admin}; ${sudo}`);
        const recs = await readCaptureFile(path.join(dir, fileNameA));
        bigRec = recs.find(r => r.path === '/capz/big');
        badRec = recs.find(r => r.path === '/capz/bad');
        cvzRec = recs.find(r => r.path === '/cvz/v1/messages');
        cutRec = recs.find(r => r.path === '/capz/bigbody');
        assert.ok(bigRec && badRec && cvzRec && cutRec, '四条流量都应落盘');
        const upHit = upRecs.find(r => r.path === '/cvz/v1/chat/completions');
        assert.ok(upHit, 'gzip 上游应收到转换后的请求');
        cvzUpBuf = upHit.bodyBuf;

        // —— svcB：默认 -1 口径对照（显式写 -1：不依赖宿主环境未设该变量）——
        mockB = await h.startMockUpstream([]);
        svcB = await h.startService({
            mock: mockB,
            portBase: PORT_BASE + 20,
            backends: { mock: { target: mockB.baseUrl, protocol: 'openai' } },
            endpoints: [{ path: '/capz', default_backend: 'mock', protocol: 'openai' }],
            env: {
                CAPTURE_DIR: dirB,
                CAPTURE_MAX_BODY: '-1',
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
            },
        });
        adminB = await h.login(svcB.baseUrl, PASSWORD);
        sudoB = await h.sudo(svcB.baseUrl, SUDO_PASS);
        await openWindow(svcB, `${adminB}; ${sudoB}`);

        unlimRes = await h.requestRaw(svcB.baseUrl, { method: 'POST', path: '/capz/v1/__big?kb=64', body: '{}' });
        assert.equal(unlimRes.status, 200, '未压缩大响应请求应被转发');
        assert.ok(Buffer.byteLength(unlimRes.body, 'utf8') > MAX, '夹具：响应应超过 1024 字节');

        const fileNameB = await flush(svcB, `${adminB}; ${sudoB}`);
        const recsB = await readCaptureFile(path.join(dirB, fileNameB));
        unlimRec = recsB.find(r => r.path === '/capz/v1/__big');
        assert.ok(unlimRec, '落盘文件里应有 -1 对照记录');
    });

    after(async () => {
        if (svcA) await svcA.stop();
        if (svcB) await svcB.stop();
        if (mockB) await mockB.close();
        if (gzUp) await gzUp.close();
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.rmSync(tmpB, { recursive: true, force: true });
    });

    it('上限按解码后字节计：gzip 大响应解出 >1KB 明文 → 恰留上限字节并标截断', async () => {
        assert.equal(bigRec.responseBodyTruncated, true, '解码后明文超上限应标截断');
        assert.equal(Buffer.byteLength(bigRec.responseBody, 'utf8'), MAX, '解码明文应恰留上限字节');
        assert.equal(bigRec.responseBody, BIG_PLAIN.slice(0, MAX), '落盘应是解压后明文的前 cap 字节');
        assert.equal('responseBodyDecodeError' in bigRec, false, '解码成功不得带 DecodeError 字段');

        // /body 路由：截断信号头与正文一致
        const r = await q('body', { id: String(bigRec.id), file: fileNameA, side: 'response' });
        assert.equal(r.status, 200, '/body 应 200');
        assert.equal(r.headers.get('x-capture-truncated'), '1', '/body 应报 X-Capture-Truncated: 1');
        assert.equal(r.headers.get('x-capture-bytes'), String(MAX), '字节数信号头应按解码明文计');
        assert.equal(await r.text(), BIG_PLAIN.slice(0, MAX), '/body 正文应是解压明文前缀');
    });

    it('坏 gzip 降级：存原始采集字节 utf8 并记 responseBodyDecodeError，主链路不受影响', async () => {
        assert.equal(badRes.body, BAD_BYTES, '客户端应逐字节收到上游原文（主链路不因解码失败变形）');
        assert.equal(badRec.responseBody, BAD_BYTES, '降级应存原始采集字节的 utf8');
        assert.ok(typeof badRec.responseBodyDecodeError === 'string'
            && /^decode failed: /.test(badRec.responseBodyDecodeError),
            `应带 DecodeError 字段（实得 ${JSON.stringify(badRec.responseBodyDecodeError)}）`);
        assert.equal(badRec.responseBodyTruncated, false, '原始字节未超上限不应标截断');
    });

    it('档3 压缩请求：upstreamRequestBody 记编码前明文，上游线上字节仍是重编码 gzip', async () => {
        assert.equal(JSON.parse(cvzRes.body).type, 'message', '压缩请求应照常走转换，客户端收到 Anthropic 形态');
        assert.equal(cvzUpBuf.subarray(0, 2).toString('hex'), '1f8b', '上游收到的应是重编码 gzip 字节');
        assert.doesNotThrow(() => JSON.parse(cvzRec.upstreamRequestBody), 'upstreamRequestBody 应是编码前明文');
        const sent = JSON.parse(cvzRec.upstreamRequestBody);
        assert.equal(sent.model, 'claude-x', '明文应是转换产物的模型名');
        assert.deepEqual(sent.messages, [{ role: 'user', content: 'hi' }], '明文应是 OpenAI 形态的转换产物');
        assert.equal(cvzRec.upstreamRequestBodyBytes, Buffer.byteLength(cvzRec.upstreamRequestBody, 'utf8'),
            '字节数应按明文计');
    });

    it('截断请求体：model 字符串被上限切断 → 不回填残值（维持原值）', async () => {
        assert.equal(cutRec.requestBodyTruncated, true, '超上限请求体应标截断');
        assert.equal(cutRec.modelRequested, null, '截断体不得回填被切残的 model 值');
        assert.equal(cutRec.requestBodyBytes, MAX, '截断体应恰存上限字节');
        // 上游转发不受抓包截断影响：上游收到的仍是完整请求体（截断只在抓包侧）
        assert.ok(cutRec.requestBody.startsWith('{"model":"mmm'), '记录应存请求体前缀明文');
    });

    it('默认 -1 对照：未压缩大响应完整入记录，截断标记不误报', async () => {
        assert.equal(unlimRec.responseBodyTruncated, false, '-1 时未压缩大响应不得报截断');
        assert.equal(unlimRec.responseBody, unlimRes.body, '响应侧应完整入记录');
        assert.equal(unlimRec.responseBodyBytes, Buffer.byteLength(unlimRes.body, 'utf8'), '字节数应为完整响应');
    });
});
