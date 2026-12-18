// capture-archive-integration.test.js
// 归档 API 集成测试（/files、/archive、/archive/record、/archive/search、/body）。
// 运行：bun test tests/integration/capture-archive-integration.test.js
//
// 夹具要点：抓包文件必须"已收尾"才能扫出内容——zstd 压缩器从不 flush，未 end() 的
// 文件在盘上是 0 字节（spec §7.2）。故夹具一律 end() 后再扫。
// 门禁口径：列文件 / 归档元数据 = 登录会话；记录详情 / 搜索 / body = sudo。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('node:zlib');
const { spawn } = require('child_process');
const adminMod = require('../../src/admin');

// 被 spawn 的主程序:入口在 src/,工作目录为仓库根(相对路径解析基准)
const APP_ENTRY = path.join(__dirname, '..', '..', 'src', 'impersonator.js');
const APP_CWD = path.join(__dirname, '..', '..');

const PASSWORD = 'arch-pass-123';
const SUDO_PASS = 'arch-sudo-pass-456';

// 夹具文件：一份已收尾的三条记录 + 一份 0 字节文件(=未收尾，落盘 0 字节)
// + 一份含坏行的文件（坏行占物理行号但不入索引 → 用来区分 indexed 与扫描总行数）
// + 一份手写原始行的文件（body 里带 \uXXXX 转义 → 用来区分"原始行文本"与"重新序列化的对象"）
// + 一份内容不是 zstd 的文件（解压报错 → 用来验证错误映射口径）
const FIXTURE_NAME = 'capture-20261206-001.zst';
const EMPTY_NAME = 'capture-20261206-002.zst';
const BADLINE_NAME = 'capture-20261206-003.zst';
const RAW_NAME = 'capture-20261206-004.zst';
const GARBAGE_NAME = 'capture-20261206-005.zst';
// 客户端侧截断夹具：一条只有 clientResponseBodyTruncated 为真的记录
// （转换部署下客户端侧正文往往比上游侧更大 → "上游未截断、客户端截断"是真实形态）
const CLITRUNC_NAME = 'capture-20261206-006.zst';
// 穿越夹具：位于抓包目录的**上级**目录，任何被放行的穿越都会读到它
const SENTINEL = 'SENTINEL-DO-NOT-LEAK';

// 记录形态与生产方一致(impersonator.js 的记录字面量 + capture.js 回填)
// 字段序 = 生产形态:元数据段(截断标记 + 各侧字节数) → header 数组 → body → captureFile
// （字节数在元数据段是归档扫描器前缀快路径成立的前提——切点取 body 字段组起点）
const REC = (i, over = {}) => Object.assign({
    v: 1,
    t: `2026-12-06T00:00:0${i}.000Z`,
    id: i,
    method: 'POST',
    path: `/plain/v1/chat/completions`,
    endpoint: '/plain',
    backend: 'up',
    modelRequested: 'gpt-4',
    modelFinal: 'gpt-4',
    status: 200,
    protocolConverted: false,
    stream: false,
    durationMs: 12,
    requestBodyTruncated: false,
    responseBodyTruncated: false,
    requestBodyBytes: 30,
    responseBodyBytes: 14,
    upstreamRequestBodyBytes: 0,
    requestHeaders: ['content-type', 'application/json'],
    upstreamRequestHeaders: ['content-type', 'application/json'],
    responseHeaders: ['content-type', 'application/json'],
    requestBody: `{"model":"gpt-4","messages":[],"n":${i}}`,
    responseBody: `resp-body-${['alpha', 'beta', 'gamma'][i - 1]}`,
    captureFile: FIXTURE_NAME,
}, over);

// 客户端侧截断记录（生产字段序：客户端侧字节数/截断标记在**元数据段**，body 字段组之前
// ——归档扫描器的快路径切在 body 字段组起点，落在那里才走快路径）
function REC_CLITRUNC(i) {
    return {
        v: 1,
        t: `2026-12-06T00:00:2${i}.000Z`,
        id: i,
        method: 'POST',
        path: '/plain/v1/chat/completions',
        endpoint: '/plain',
        backend: 'up',
        modelRequested: 'gpt-4',
        modelFinal: 'gpt-4',
        status: 200,
        protocolConverted: true,
        stream: false,
        durationMs: 12,
        requestBodyTruncated: false,
        responseBodyTruncated: false,
        requestBodyBytes: 30,
        responseBodyBytes: 14,
        upstreamRequestBodyBytes: 30,
        clientResponseBodyBytes: 1048576,
        clientResponseBodyTruncated: true,
        requestHeaders: ['content-type', 'application/json'],
        upstreamRequestHeaders: ['content-type', 'application/json'],
        responseHeaders: ['content-type', 'application/json'],
        requestBody: '{"model":"gpt-4","messages":[]}',
        responseBody: 'resp-body-upstream',
        clientResponseBody: '{"type":"message","content":[]}',
        captureFile: CLITRUNC_NAME,
    };
}

// 写一个已收尾的抓包文件（zstd 单帧，行分隔 JSON）
function writeCapture(dir, name, records) {
    return writeRaw(dir, name, records.map(r => JSON.stringify(r) + '\n').join(''));
}

// 写一个已收尾的抓包文件（原始文本：可混入坏行）
function writeRaw(dir, name, text) {
    const zstd = zlib.createZstdCompress();
    const stream = fs.createWriteStream(path.join(dir, name));
    zstd.pipe(stream);
    zstd.end(Buffer.from(text, 'utf8'));
    return new Promise((res) => stream.on('finish', res));
}

// 从 24999 起探测空闲端口，占用则递增，避免与残留服务冲突
function findFreePort(start) {
    return new Promise((resolve, reject) => {
        const tryPort = (p, left) => {
            if (left <= 0) return reject(new Error(`24999 起未找到空闲端口`));
            const srv = net.createServer();
            srv.once('error', () => tryPort(p + 1, left - 1));
            srv.once('listening', () => srv.close(() => resolve(p)));
            srv.listen(p, '127.0.0.1');
        };
        tryPort(start, 50);
    });
}

async function waitFor(fn, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
        try { await fn(); return; } catch (e) { lastErr = e; }
        await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`等待超时(${label})：${lastErr}`);
}

function cookieOf(res) {
    const sc = res.headers.get('set-cookie');
    assert.ok(sc, '响应应包含 Set-Cookie 头');
    return sc.split(';')[0];
}

// --- echo 上游：返回最小合法 OpenAI 响应（内存态 body 取数用例要真的走过一次代理）---
const echoServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            id: 'chatcmpl-echo',
            object: 'chat.completion',
            created: 1,
            model: 'echo',
            choices: [{ index: 0, message: { role: 'assistant', content: 'echo' }, finish_reason: 'stop' }],
        }));
    });
});

let echoPort = 0;

// 起一个服务实例（env 覆盖项由用例给出；runtime 默认 bun，可指定 node 跑 Node 运行时行为）
async function startService(extraEnv, runtime) {
    const port = await findFreePort(24999);
    const url = `http://127.0.0.1:${port}`;
    const child = spawn(runtime || 'bun', [APP_ENTRY], {
        env: {
            ...process.env,
            LISTEN_HOST: '127.0.0.1',
            LISTEN_PORT: String(port),
            ENV_FILE: '',
            ENDPOINTS_FILE: '',
            ADMIN_PASSWORD: PASSWORD,
            ...extraEnv,
        },
        cwd: APP_CWD,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.resume(); // 服务日志量小，持续排空避免 pipe 缓冲阻塞
    child.stderr.resume();
    await waitFor(async () => {
        const r = await fetch(`${url}/_admin`);
        if (r.status !== 200) throw new Error(`status ${r.status}`);
    }, 15000, 'impersonator 服务启动');
    return { child, url };
}

// 未收尾的 zstd 帧：截掉完整帧的尾部 → Node 解压必报 "unexpected end of file"
// （Bun 静默 end 不报错——Node/Bun 的这个分歧正是"活动文件优先于损坏判定"要覆盖的）
async function truncatedZstdFrame(text) {
    const zstd = zlib.createZstdCompress();
    const chunks = [];
    zstd.on('data', c => chunks.push(c));
    const done = new Promise(res => zstd.on('end', res));
    zstd.end(Buffer.from(text, 'utf8'));
    await done;
    const buf = Buffer.concat(chunks);
    return buf.subarray(0, buf.length - 5);   // 截掉帧尾
}

async function killService(child) {
    if (!child) return;
    child.kill('SIGTERM');
    await new Promise(resolve => {
        if (child.exitCode !== null) return resolve(); // 已退出
        child.once('exit', resolve);
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 2000); // 兜底强杀
    });
}

// ---------- 归档 API 主实例（登录 + sudo 门禁两档都要） ----------
describe('归档 API（/files、/archive、/archive/record、/archive/search、/body）', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-arch-'));
    const captureDir = path.join(tmp, 'impersonator'); // 尾段恰为 impersonator → 专属目录
    let child = null;
    let baseUrl = '';
    let adminCookie = '';
    let sudoCookie = '';
    let memProbeId = 0;   // 内存探针用例产生的记录 id（后续用例验证白名单先于内存命中）
    // Node 运行时实例（独立抓包目录）：Node/Bun 在未收尾 zstd 帧上的行为不同
    const nodeCaptureDir = path.join(tmp, 'node-impersonator');
    let nodeChild = null;
    let nodeUrl = '';
    let nodeAdmin = '';
    let nodeSudo = '';

    const q = (pathname, params, cookie) => {
        const u = new URL(`${baseUrl}/_admin/api/capture/${pathname}`);
        for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
        return fetch(u, { headers: { Cookie: cookie } });
    };

    before(async () => {
        await new Promise(resolve => echoServer.listen(0, '127.0.0.1', resolve));
        echoPort = echoServer.address().port;

        fs.mkdirSync(captureDir, { recursive: true });
        // 穿越夹具放在抓包目录的上级：任何被放行的穿越都会读到它
        fs.writeFileSync(path.join(tmp, 'secret.txt'), SENTINEL);
        await writeCapture(captureDir, FIXTURE_NAME, [
            REC(1),
            REC(2, { status: 500, responseBodyTruncated: true, t: '2026-12-06T00:00:02.000Z' }),
            REC(3, { requestBodyTruncated: true, t: '2026-12-07T00:00:03.000Z' }),
        ]);
        // 0 字节文件 = 未收尾的抓包文件（压缩器从不 flush）
        fs.writeFileSync(path.join(captureDir, EMPTY_NAME), '');
        // 含坏行的文件：坏行占物理行号但不入索引（totalAll 必须取 indexed 而非扫描总行数）
        await writeRaw(captureDir, BADLINE_NAME, [
            JSON.stringify(REC(11, { captureFile: BADLINE_NAME, t: '2026-12-06T00:00:11.000Z' })),
            '{ 这不是合法 JSON',
            JSON.stringify(REC(12, { captureFile: BADLINE_NAME, t: '2026-12-06T00:00:12.000Z' })),
        ].join('\n') + '\n');
        // 手写原始行：body 里的 \uXXXX 转义经 JSON.parse 会被还原，重新序列化就变了——
        // 导出必须回盘上原样的行文本
        const rawLine = '{"v":1,"t":"2026-12-06T00:00:20.000Z","id":20,"method":"POST","path":"/plain/v1/chat/completions",'
            + '"endpoint":"/plain","backend":"up","modelRequested":"gpt-4","modelFinal":"gpt-4","status":200,'
            + '"protocolConverted":false,"stream":false,"durationMs":12,'
            + '"requestBodyTruncated":false,"responseBodyTruncated":false,'
            + '"requestBodyBytes":0,"responseBodyBytes":2,"upstreamRequestBodyBytes":0,'
            + '"requestHeaders":[],"upstreamRequestHeaders":[],"responseHeaders":[],'
            + '"requestBody":"{\\"\\u4e2d\\u6587\\":1}","responseBody":"ok",'
            + '"captureFile":"' + RAW_NAME + '"}';
        await writeRaw(captureDir, RAW_NAME, rawLine + '\n');
        // 内容不是 zstd 的文件：解压必报错（用来验证错误映射口径）——直接写未压缩字节
        fs.writeFileSync(path.join(captureDir, GARBAGE_NAME), '这不是 zstd 帧\n');
        // 客户端侧截断夹具：只有 clientResponseBodyTruncated 为真（另两侧未截断）
        await writeCapture(captureDir, CLITRUNC_NAME, [REC_CLITRUNC(1)]);
        // 目录里存在、但不是抓包文件的名字（白名单之外的形状）
        fs.writeFileSync(path.join(captureDir, 'other.txt'), 'not-a-capture-file');

        const s = await startService({
            SUDO_PASSWORD: SUDO_PASS,
            CAPTURE_DIR: captureDir,
            BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } }),
            ENDPOINTS: JSON.stringify([{ path: '/plain', default_backend: 'up', protocol: 'openai' }]),
        });
        child = s.child;
        baseUrl = s.url;

        // Node 运行时实例：Node 的 zstd 对未收尾帧抛 Z_BUF_ERROR（Bun 静默 end），
        // "活动文件 vs 损坏"的判定顺序只有在 Node 下才暴露差异
        const ns = await startService({
            SUDO_PASSWORD: SUDO_PASS,
            CAPTURE_DIR: nodeCaptureDir,
            BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } }),
            ENDPOINTS: JSON.stringify([{ path: '/plain', default_backend: 'up', protocol: 'openai' }]),
        }, 'node');
        nodeChild = ns.child;
        nodeUrl = ns.url;

        const lr = await fetch(`${baseUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(lr.status, 200, 'login 应成功');
        adminCookie = cookieOf(lr);
        const sr = await fetch(`${baseUrl}/_admin/api/sudo`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS }),
        });
        assert.equal(sr.status, 200, 'sudo 提权应成功');
        sudoCookie = cookieOf(sr);

        // Node 实例的会话
        const nlr = await fetch(`${nodeUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(nlr.status, 200, 'node 实例 login 应成功');
        nodeAdmin = cookieOf(nlr);
        const nsr = await fetch(`${nodeUrl}/_admin/api/sudo`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS }),
        });
        assert.equal(nsr.status, 200, 'node 实例 sudo 应成功');
        nodeSudo = cookieOf(nsr);
    });

    after(async () => {
        await killService(child);
        await killService(nodeChild);
        if (typeof echoServer.closeIdleConnections === 'function') echoServer.closeIdleConnections();
        await new Promise(resolve => echoServer.close(resolve));
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('GET /files：列出夹具文件（含大小/日期/序号/活动标记），且不回服务端目录路径', async () => {
        const r = await q('files', {}, adminCookie);
        assert.equal(r.status, 200, 'files 应 200');
        const out = await r.json();
        assert.equal(out.available, true, '已配 CAPTURE_DIR → available true');
        assert.equal('dir' in out, false, '响应不得回服务端抓包目录路径（唯一泄漏文件系统路径的接口）');
        assert.ok(Array.isArray(out.files), 'files 应为数组');
        const f = out.files.find(x => x.name === FIXTURE_NAME);
        assert.ok(f, 'files 应含夹具文件');
        assert.ok(f.bytes > 0, '夹具文件应有字节数');
        assert.equal(f.day, '20261206', 'day 应从文件名解析');
        assert.equal(f.seq, 1, 'seq 应从文件名解析');
        assert.equal(f.active, false, '夹具文件不是当前活动文件');
        assert.equal(typeof f.mtimeMs, 'number', 'mtimeMs 应为数值');
    });

    it('GET /archive：entries 长度等于记录数，state=ok，totalAll=索引条数', async () => {
        const r = await q('archive', { file: FIXTURE_NAME }, adminCookie);
        assert.equal(r.status, 200, 'archive 应 200');
        const out = await r.json();
        assert.equal(out.file, FIXTURE_NAME);
        assert.equal(out.entries.length, 3, 'entries 应为三条记录');
        assert.equal(out.total, 3, 'total 应为过滤后的条数');
        assert.equal(out.totalAll, 3, 'totalAll 应为索引到的条数');
        assert.equal(out.offset, 0, 'offset 默认 0');
        assert.equal(out.state, 'ok', 'state 应为 ok（文件已收尾且可解压）');
        assert.equal(out.badLines, 0, '夹具无坏行');
        assert.equal(out.truncated, false, '未达索引上限 → truncated false');
        assert.equal(typeof out.scanMs, 'number', 'scanMs 应为数值');
        // 轻量元数据：不得带 body 原文
        assert.equal(out.entries[0].responseBody, undefined, '条目不得含 body 原文');
        assert.equal(out.entries[0].id, 1, '条目应含 id');
    });

    it('GET /archive?status=500：只返回该状态的记录', async () => {
        const r = await q('archive', { file: FIXTURE_NAME, status: '500' }, adminCookie);
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.entries.length, 1, '只应返回一条');
        assert.equal(out.entries[0].status, 500);
        assert.equal(out.total, 1, 'total 为过滤后条数');
        assert.equal(out.totalAll, 3, 'totalAll 仍是索引条数');
    });

    it('GET /archive?trunc=1：只返回有截断标记的记录', async () => {
        const r = await q('archive', { file: FIXTURE_NAME, trunc: '1' }, adminCookie);
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.entries.length, 2, '两条记录有截断标记');
        for (const e of out.entries) {
            assert.ok(e.requestBodyTruncated || e.responseBodyTruncated, '只应含截断记录');
        }
    });

    // spec §7.16：body 侧数统一为四侧 → 客户端侧的截断标记也参与"只看截断"过滤。
    // 转换部署下客户端侧正文往往比上游侧更大，"上游未截断、客户端截断"正是
    // "客户端拿到了不完整回答"的那些记录——只看截断必须能筛出它们。
    it('GET /archive?trunc=1：客户端侧截断的记录也要命中', async () => {
        const r = await q('archive', { file: CLITRUNC_NAME, trunc: '1' }, adminCookie);
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.entries.length, 1, '只有客户端侧截断的记录也应命中"只看截断"');
        assert.equal(out.entries[0].clientResponseBodyTruncated, true);
        assert.equal(out.entries[0].requestBodyTruncated, false);
        assert.equal(out.entries[0].responseBodyTruncated, false);
        // 对照组：不带 trunc 时同样能取到（证明命中来自过滤口径而非"该文件只有一条"）
        const all = await q('archive', { file: CLITRUNC_NAME }, adminCookie);
        assert.equal(all.status, 200);
        assert.equal((await all.json()).entries.length, 1);
    });

    it('GET /archive?from=&to=：时间区间过滤（闭区间）', async () => {
        const r = await q('archive', {
            file: FIXTURE_NAME, from: '2026-12-07T00:00:00.000Z', to: '2026-12-07T23:59:59.999Z',
        }, adminCookie);
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.entries.length, 1, '只有第三条落在 12-07 区间');
        assert.equal(out.entries[0].id, 3);
    });

    it('GET /archive?offset=&limit=：分页切片', async () => {
        const r = await q('archive', { file: FIXTURE_NAME, offset: '1', limit: '1' }, adminCookie);
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.offset, 1, 'offset 应回显');
        assert.equal(out.entries.length, 1, 'limit 应生效');
        assert.equal(out.entries[0].line, 2, '应取第二行');
        assert.equal(out.total, 3, 'total 是过滤后总条数（不受分页影响）');
    });

    it('GET /archive：坏行不入索引，totalAll 取 indexed（≠ 扫描总行数），行号是物理行号', async () => {
        const r = await q('archive', { file: BADLINE_NAME }, adminCookie);
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.entries.length, 2, '两条合法记录入索引');
        assert.equal(out.totalAll, 2, 'totalAll 必须是索引到的条数（坏行不计）');
        assert.equal(out.badLines, 1, '坏行应被计数');
        assert.equal(out.entries[0].line, 1, '行号是物理行号');
        assert.equal(out.entries[1].line, 3, '坏行仍占一个物理行号');

        // 按物理行号取记录：坏行之后的记录仍可取到（行号与索引同源）
        const rec = await q('archive/record', { file: BADLINE_NAME, line: '3' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(rec.status, 200, '第 3 物理行应可取到');
        assert.equal((await rec.json()).id, 12, '取到的应是坏行之后的记录');
    });

    it('参数校验：非法筛选/行号/侧别/分页 → 400；不存在的文件 → 404；limit 超上限被钳制', async () => {
        const badStatus = await q('archive', { file: FIXTURE_NAME, status: 'abc' }, adminCookie);
        assert.equal(badStatus.status, 400, '非法 status 应 400');

        const badTime = await q('archive', { file: FIXTURE_NAME, from: 'not-a-time' }, adminCookie);
        assert.equal(badTime.status, 400, '非法 from 应 400');

        const badLine = await q('archive/record', { file: FIXTURE_NAME, line: 'abc' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(badLine.status, 400, '非法 line 应 400');

        const badSide = await q('body', { id: '1', file: FIXTURE_NAME, side: 'bogus' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(badSide.status, 400, '非法 side 应 400');

        const badSearchSide = await q('archive/search', { file: FIXTURE_NAME, q: 'x', side: 'bogus' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(badSearchSide.status, 400, '非法 side 应 400');

        const noKeyword = await q('archive/search', { file: FIXTURE_NAME }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(noKeyword.status, 400, '缺 q 应 400');

        // 分页参数与筛选参数同策略：非法值一律 400（不静默兜底）
        for (const [k, v] of [['offset', '-5'], ['offset', 'abc'], ['limit', '0'], ['limit', 'abc']]) {
            const r = await q('archive', { file: FIXTURE_NAME, [k]: v }, adminCookie);
            assert.equal(r.status, 400, `非法 ${k}=${v} 应 400`);
        }

        const missingFile = await q('archive', { file: 'capture-20261206-999.zst' }, adminCookie);
        assert.equal(missingFile.status, 404, '不存在的文件应 404');

        const bigLimit = await q('archive', { file: FIXTURE_NAME, limit: '99999' }, adminCookie);
        assert.equal(bigLimit.status, 200, '超上限 limit 应被钳制而非报错');
        assert.equal((await bigLimit.json()).entries.length, 3, '钳制后仍应返回全部三条');
    });

    it('归档文件损坏：状态与错误原因明确（不得报成"记录未落盘"）', async () => {
        // 0 字节文件（未收尾）：unreadable + 中文原因（不得是英文原始消息）
        const unf = await q('archive', { file: EMPTY_NAME }, adminCookie);
        assert.equal(unf.status, 200);
        const unfOut = await unf.json();
        assert.equal(unfOut.state, 'unreadable', '未收尾文件应是 unreadable');
        assert.match(unfOut.error || '', /未收尾|0 字节/, `应给中文原因（实得 ${unfOut.error}）`);

        // 内容不是 zstd 的文件：openArchive 不抛错，报 state=unreadable + error 原因
        const r = await q('archive', { file: GARBAGE_NAME }, adminCookie);
        assert.equal(r.status, 200, '扫描失败以状态字段表达，不抛 5xx');
        const out = await r.json();
        assert.equal(out.state, 'unreadable', '损坏文件应是 unreadable');
        assert.match(out.error || '', /抓包|归档/, '应给出中文错误原因');
        assert.ok(!/[A-Za-z]{4,}/.test(out.error || ''), `错误文案不应夹带英文原文（实得 ${out.error}）`);
        assert.ok(!out.detail || /^[A-Z]+$/.test(out.detail), 'detail 只应是 errno 码（完整消息只进服务端日志）');
        assert.equal(out.entries.length, 0, '损坏文件没有可读条目');

        // 搜索走 searchArchive：解压报错 → 统一的中文 500（不得回英文原始消息）
        const s = await q('archive/search', { file: GARBAGE_NAME, q: 'x' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(s.status, 500, '归档读盘失败应是 500（服务端数据问题，不是 404）');
        const body = await s.json();
        assert.match(body.error, /抓包/, `错误原因应为中文（实得 ${body.error}）`);
        assert.ok(!/[A-Za-z]{4,}/.test(body.error), `不得把英文原始消息直接抛给用户（实得 ${body.error}）`);

        // /body：损坏文件不得报成"记录未落盘"（运维会被带偏）
        const b = await q('body', { id: '999', file: GARBAGE_NAME }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(b.status, 500, '归档文件损坏应是 500，不是"记录未落盘"的 404');
        assert.match((await b.json()).error, /损坏/, '应说明文件损坏');
    });

    it('GET /archive?status=500,200：多状态码并集筛选', async () => {
        const r = await q('archive', { file: FIXTURE_NAME, status: '500,200' }, adminCookie);
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.entries.length, 3, '两个状态码都应命中');
        assert.equal(out.total, 3);
    });

    it('GET /archive/record：返回完整记录（含 body）', async () => {
        const r = await q('archive/record', { file: FIXTURE_NAME, line: '1' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(r.status, 200, 'record 应 200');
        const rec = await r.json();
        assert.equal(rec.id, 1, 'id 应与夹具一致');
        assert.equal(rec.responseBody, 'resp-body-alpha', '完整记录应含 body');
        assert.ok(Array.isArray(rec.requestHeaders), '完整记录应含 header 数组');
    });

    it('GET /archive/record?download=1：带 Content-Disposition: attachment', async () => {
        const r = await q('archive/record', { file: FIXTURE_NAME, line: '1', download: '1' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(r.status, 200);
        assert.match(r.headers.get('content-disposition') || '', /attachment/, '应带 attachment 头');
        assert.match(r.headers.get('content-type') || '', /application\/json/, '应为 application/json');
        const rec = JSON.parse(await r.text());
        assert.equal(rec.id, 1, '下载内容应与记录一致');
    });

    it('GET /archive/record?download=1：回盘上原样的行文本（不重新序列化）', async () => {
        const r = await q('archive/record', { file: RAW_NAME, line: '1', download: '1' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(r.status, 200);
        const text = await r.text();
        assert.ok(text.includes('\\u4e2d\\u6587'), '下载内容应保留盘上的 \\uXXXX 转义（未被 JSON.parse/再序列化规范化）');
        assert.ok(text.startsWith('{"v":1,"t":'), '下载内容应是盘上原样的行（键序不变）');
        assert.equal(JSON.parse(text).id, 20, '内容仍是同一条记录');

        // 非下载路径回解析后的对象：转义已还原（两条路径的差异即"原样 vs 解析"）
        const obj = await (await q('archive/record', { file: RAW_NAME, line: '1' }, `${adminCookie}; ${sudoCookie}`)).json();
        assert.equal(obj.requestBody, '{"中文":1}', '对象路径应给解析后的记录');
    });

    it('GET /archive/record：行号不存在 → 404', async () => {
        const r = await q('archive/record', { file: FIXTURE_NAME, line: '99' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(r.status, 404, '不存在的行号应 404');
    });

    it('GET /archive/search：命中行号与侧别', async () => {
        const r = await q('archive/search', { file: FIXTURE_NAME, q: 'resp-body-alpha' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(r.status, 200, 'search 应 200');
        const out = await r.json();
        assert.ok(Array.isArray(out.hits), 'hits 应为数组');
        assert.equal(out.hits.length, 1, '应只有一条命中');
        assert.equal(out.hits[0].line, 1, '命中行号');
        assert.equal(out.hits[0].side, 'response', '命中侧别');
        assert.ok(out.hits[0].snippet.includes('resp-body-alpha'), '片段应含关键词');
        assert.equal(out.total, 1, 'total 为命中条数');
        assert.equal(out.truncated, false, '未达上限 → truncated false');
    });

    it('GET /archive/search?side=request：限定侧别后无命中', async () => {
        const r = await q('archive/search', { file: FIXTURE_NAME, q: 'resp-body-alpha', side: 'request' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(r.status, 200);
        const out = await r.json();
        assert.equal(out.hits.length, 0, '请求侧不应命中');
        assert.equal(out.total, 0);
    });

    it('GET /body：磁盘回落取到正文，带截断/字节/侧别响应头', async () => {
        const r = await q('body', { id: '1', file: FIXTURE_NAME, side: 'response' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(r.status, 200, 'body 应 200');
        assert.match(r.headers.get('content-type') || '', /text\/plain/, '应为 text/plain');
        assert.equal(r.headers.get('x-capture-side'), 'response', '应带侧别头');
        assert.equal(r.headers.get('x-capture-truncated'), '0', '未截断记录 → 0');
        assert.equal(r.headers.get('x-capture-bytes'), String(Buffer.byteLength('resp-body-alpha', 'utf8')), '字节数头');
        assert.equal(await r.text(), 'resp-body-alpha', '正文应等于夹具里的 responseBody');
    });

    it('GET /body：截断记录带 x-capture-truncated: 1', async () => {
        const r = await q('body', { id: '2', file: FIXTURE_NAME, side: 'response' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('x-capture-truncated'), '1', '响应侧截断 → 1');
        assert.equal(await r.text(), 'resp-body-beta');
    });

    it('GET /body：id 非整数 → 400', async () => {
        const r = await q('body', { id: 'abc', file: FIXTURE_NAME }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(r.status, 400, '非法 id 应 400');
    });

    it('GET /body：三种 404 语义可区分', async () => {
        const noFile = await q('body', { id: '999' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(noFile.status, 404, '未给 file 且内存无记录 → 404');
        assert.equal((await noFile.json()).error, 'captureFile missing', '缺 file → captureFile missing');

        const notWritten = await q('body', { id: '999', file: FIXTURE_NAME }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(notWritten.status, 404);
        assert.equal((await notWritten.json()).error, 'record not written', '文件可读但无此 id → record not written');

        const notFinal = await q('body', { id: '999', file: EMPTY_NAME }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(notFinal.status, 404);
        assert.equal((await notFinal.json()).error, 'record not in memory and file not finalized',
            '未收尾文件 → record not in memory and file not finalized');
    });

    it('内存优先：/body 命中内存缓冲（未落盘的记录也能取到）', async () => {
        // 开窗 → 走一次代理 → 轮询 stream 建立内存惰性窗口 → 停窗
        const on = await fetch(`${baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${adminCookie}; ${sudoCookie}` },
            body: JSON.stringify({ durationMin: 1 }),
        });
        assert.equal(on.status, 200, '开窗应 200');
        await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();

        const pr = await fetch(`${baseUrl}/plain/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'mem-probe', messages: [] }),
        });
        assert.notEqual(pr.status, 404, '代理请求应被转发');
        await pr.text();

        const stream = await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();
        const entry = stream.entries[stream.entries.length - 1];
        assert.ok(entry, '内存缓冲应有记录');
        memProbeId = entry.id;   // 供后续用例：内存里已有命中记录时也必须先过文件名白名单

        // 活动文件标记：开窗写入后，当前正在写的文件应被标 active
        const filesOut = await (await fetch(`${baseUrl}/_admin/api/capture/files`, { headers: { Cookie: adminCookie } })).json();
        assert.ok(filesOut.files.some(f => f.active === true), '应有活动文件被标记 active');
        assert.ok(filesOut.files.some(f => f.name === FIXTURE_NAME && f.active === false), '已收尾的夹具文件不应是活动文件');

        // 只给 id（不给 file）：内存命中即可取到 body
        const r = await q('body', { id: String(entry.id), side: 'response' }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(r.status, 200, '内存命中应 200');
        assert.equal(r.headers.get('x-capture-side'), 'response');
        const text = await r.text();
        assert.ok(text.includes('chatcmpl-echo'), '内存 body 应为上游响应原文');

        const off = await fetch(`${baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${adminCookie}; ${sudoCookie}` },
            body: JSON.stringify({ enabled: false }),
        });
        assert.equal(off.status, 200, '停窗应 200');
    });

    it('Node 运行时：进行中的抓包文件判"未收尾"而非"损坏"（active 优先于 error）', async () => {
        // Node 的 zstd 对未收尾帧抛 Z_BUF_ERROR（scan.error 有值），
        // 但活动文件（state=active，由文件名反推）必须判"未收尾"，不是"损坏"。
        const nodeQ = async (pathname, params, cookie) => {
            const u = new URL(`${nodeUrl}/_admin/api/capture/${pathname}`);
            for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
            return fetch(u, { headers: { Cookie: cookie } });
        };
        const on = await fetch(`${nodeUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${nodeAdmin}; ${nodeSudo}` },
            body: JSON.stringify({ durationMin: 1 }),
        });
        assert.equal(on.status, 200, 'node 实例开窗应 200');
        await (await fetch(`${nodeUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: nodeAdmin } })).json();

        // 打一次代理请求 → 落盘并开出活动文件
        const pr = await fetch(`${nodeUrl}/plain/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'node-probe', messages: [] }),
        });
        assert.notEqual(pr.status, 404, 'node 实例代理请求应被转发');
        await pr.text();

        const files = await (await nodeQ('files', {}, nodeAdmin)).json();
        const activeFile = files.files.find(f => f.active === true);
        assert.ok(activeFile, '应有活动文件（active 标记）');

        // 把活动文件换成"未收尾的 zstd 帧"：Node 解压必报 unexpected end of file
        const truncated = await truncatedZstdFrame('x'.repeat(200));
        fs.writeFileSync(path.join(nodeCaptureDir, activeFile.name), truncated);

        const b = await nodeQ('body', { id: '999', file: activeFile.name }, `${nodeAdmin}; ${nodeSudo}`);
        assert.equal(b.status, 404, '进行中的抓包文件应判"未收尾"(404)，不是"损坏"(500)');
        assert.equal((await b.json()).error, 'record not in memory and file not finalized',
            '活动文件应报未收尾');

        // /archive 侧：活动文件的 state 是 active（不是 unreadable）
        const arch = await (await nodeQ('archive', { file: activeFile.name }, nodeAdmin)).json();
        assert.equal(arch.state, 'active', '活动文件应是 active');
        assert.equal(arch.error, undefined, 'active 不是错误态，不该带 error');

        // 收尾（不遗留运行时窗口）
        await fetch(`${nodeUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${nodeAdmin}; ${nodeSudo}` },
            body: JSON.stringify({ enabled: false }),
        });
    });

    it('归档路由的响应体不含服务端目录路径', async () => {
        for (const [route, extra] of [
            ['files', {}],
            ['archive', { file: FIXTURE_NAME }],
            ['archive', { file: GARBAGE_NAME }],
            ['archive/record', { file: GARBAGE_NAME, line: '1' }],
            ['archive/search', { file: GARBAGE_NAME, q: 'x' }],
            ['body', { id: '999', file: GARBAGE_NAME }],
        ]) {
            const r = await q(route, extra, `${adminCookie}; ${sudoCookie}`);
            const text = await r.text();
            assert.ok(!text.includes(captureDir), `${route} 响应含服务端抓包目录路径`);
            assert.ok(!text.includes(tmp), `${route} 响应含服务端临时目录路径`);
            assert.ok(!/\/(tmp|var|home)\//.test(text), `${route} 响应含疑似服务端绝对路径`);
        }
    });

    it('路径穿越：各种形状一律被路由层白名单拒绝，且不泄漏内容', async () => {
        const badFiles = [
            '../secret.txt', '..%2Fsecret.txt', 'etc%2Fpasswd', '../capture-20261206-001.zst',
            '/etc/passwd', '/tmp/whatever.zst', '', 'other.txt',            // 绝对路径 / 空 / 目录内非抓包文件
            'capture-20261206-001.zst\n../../etc/passwd',                     // 含换行
            'capture-20261206-001.zst\u0000.txt',                                // 含 NUL
        ];
        for (const bad of badFiles) {
            for (const [route, extra] of [
                ['archive', {}],
                ['archive/record', { line: '1' }],
                ['archive/search', { q: 'x' }],
                ['body', { id: '1' }],
            ]) {
                const r = await q(route, { file: bad, ...extra }, `${adminCookie}; ${sudoCookie}`);
                assert.ok(r.status === 404 || r.status === 400,
                    `${route}?file=${JSON.stringify(bad)} 应 404/400，实得 ${r.status}`);
                const text = await r.text();
                assert.ok(!text.includes(SENTINEL), `${route}?file=${bad} 泄漏了文件内容`);
                // 必须是**路由层**白名单拒绝（模块内另有同款白名单：靠模块兜底不算数）
                assert.equal(JSON.parse(text).error, '抓包文件名不合法',
                    `${route}?file=${JSON.stringify(bad)} 应由路由层文件名白名单拒绝`);
            }
        }
        // 内存里已有命中记录时也必须先过白名单（校验不得依赖"内存是否命中"）
        assert.ok(memProbeId, '前置用例应已产生内存记录');
        const m = await q('body', { file: '../secret.txt', id: String(memProbeId) }, `${adminCookie}; ${sudoCookie}`);
        assert.equal(m.status, 404, '内存命中也不得绕过文件名白名单');
        assert.equal((await m.json()).error, '抓包文件名不合法', '应先报文件名不合法');
    });

    it('sudo 门禁先于文件处理：未提权 + 非法文件名 → 403（不是 404）', async () => {
        for (const [route, extra] of [
            ['archive/record', { line: '1' }],
            ['archive/search', { q: 'x' }],
            ['body', { id: '1' }],
        ]) {
            const r = await q(route, { file: '../secret.txt', ...extra }, adminCookie);
            assert.equal(r.status, 403, `${route} 未提权应先回 403（门禁先于文件处理）`);
            assert.match((await r.json()).error, /提权/, `${route} 应回提权文案`);
        }
    });

    it('sudo 门禁：未提权时 record/search/body → 403；files/archive → 200', async () => {
        for (const [route, extra] of [
            ['archive/record', { file: FIXTURE_NAME, line: '1' }],
            ['archive/search', { file: FIXTURE_NAME, q: 'alpha' }],
            ['body', { id: '1', file: FIXTURE_NAME }],
        ]) {
            const r = await q(route, extra, adminCookie);
            assert.equal(r.status, 403, `${route} 未提权应 403`);
        }
        const files = await q('files', {}, adminCookie);
        assert.equal(files.status, 200, 'files 只需登录会话');
        const arch = await q('archive', { file: FIXTURE_NAME }, adminCookie);
        assert.equal(arch.status, 200, 'archive 只需登录会话');
    });

    it('sudo 门禁：sudo 会话已过期 → 403（与"未提权"文案可区分）', async () => {
        const expired = adminMod.issueSudo(SUDO_PASS, -10); // key 随口令确定性派生
        const r = await q('archive/record', { file: FIXTURE_NAME, line: '1' },
            `${adminCookie}; admin_sudo=${expired}`);
        assert.equal(r.status, 403, '过期 sudo 应 403');
        const body = await r.json();
        assert.match(body.error, /过期/, '过期文案应与"未提权"可区分');
    });

    it('无登录会话：归档路由一律 401', async () => {
        for (const [route, extra] of [
            ['files', {}],
            ['archive', { file: FIXTURE_NAME }],
            ['archive/record', { file: FIXTURE_NAME, line: '1' }],
            ['archive/search', { file: FIXTURE_NAME, q: 'alpha' }],
            ['body', { id: '1' }],
        ]) {
            const r = await q(route, extra, '');
            assert.equal(r.status, 401, `${route} 无会话应 401`);
        }
    });

    // ---------- 强制落盘（flush）----------
    it('POST /_admin/api/capture/flush：收尾后文件立即可读（归档页能扫出记录）', async () => {
        // 开窗（sudo）：抓包进行中，当前文件在盘上是 0 字节（压缩器从不 flush）
        const on = await fetch(`${baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${adminCookie}; ${sudoCookie}` },
            body: JSON.stringify({ durationMin: 5 }),
        });
        assert.equal(on.status, 200, '开窗应 200');
        // 先轮询一次 stream：建立内存惰性窗口（否则新记录不进内存缓冲，探测不到）
        await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();

        // 经代理打一个请求 → 产生一条记录
        const pr = await fetch(`${baseUrl}/plain/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'flush-probe', messages: [] }),
        });
        assert.notEqual(pr.status, 404, '代理请求应被转发');
        await pr.text();

        // 等记录真的入队：ingest 先于 pushMem，内存里看得到 → 写队列里已有它
        // （定位用「最后一条 + path」是有意为之：环形缓冲跨窗口保留旧记录，按
        //   modelRequested 匹配会被旧记录提前满足；model 回填已落地，非因缺元数据）
        let probeId = 0;
        await waitFor(async () => {
            const s = await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();
            const e = s.entries[s.entries.length - 1];
            assert.ok(e && e.path === '/plain/v1/chat/completions', '内存缓冲里尚无该记录');
            probeId = e.id;
        }, 5000, '抓包记录入队');

        // 强制落盘：收尾压缩帧 → 该文件变成可读的"已收尾"文件
        const fr = await fetch(`${baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: `${adminCookie}; ${sudoCookie}` },
        });
        assert.equal(fr.status, 200, 'flush 应 200');
        const out = await fr.json();
        assert.equal(out.ok, true, 'ok 应为 true');
        assert.ok(out.flushed && typeof out.flushed.name === 'string' && out.flushed.name.length > 0,
            'flushed.name 应非空');
        assert.match(out.flushed.name, /^capture-\d{8}-\d{3,}\.zst$/, 'flushed.name 应是抓包文件名');
        assert.ok(out.flushed.bytes > 0, 'flushed.bytes 应为已入队的字节数');

        // 响应返回时文件已可读：立刻扫归档应扫出那条记录
        const ar = await q('archive', { file: out.flushed.name }, adminCookie);
        assert.equal(ar.status, 200, 'archive 应 200');
        const arch = await ar.json();
        assert.equal(arch.state, 'ok', '收尾后的文件应可读（state=ok）');
        assert.ok(arch.entries.length >= 1, '落盘后应立刻扫出记录');
        assert.ok(arch.entries.some(e => e.id === probeId), '应扫出刚才那条记录');

        // 幂等：收尾后当前文件已置空，再 flush → flushed: null（明确结果，不报错）
        const again = await fetch(`${baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: `${adminCookie}; ${sudoCookie}` },
        });
        assert.equal(again.status, 200, '二次 flush 应 200');
        assert.equal((await again.json()).flushed, null, '无活动文件 → flushed 为 null');

        // 停窗（不留运行时窗口）
        await fetch(`${baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${adminCookie}; ${sudoCookie}` },
            body: JSON.stringify({ enabled: false }),
        });
    });

    it('POST /_admin/api/capture/flush：未提权 → 403；无登录会话 → 401', async () => {
        // 有登录会话但未提权 → 403（写操作，与开启/停止同一把钥匙）
        const r = await fetch(`${baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: adminCookie },
        });
        assert.equal(r.status, 403, '未提权应 403');
        assert.match((await r.json()).error, /提权/, '应回提权文案');

        // 无登录会话 → 401
        const anon = await fetch(`${baseUrl}/_admin/api/capture/flush`, { method: 'POST' });
        assert.equal(anon.status, 401, '无会话应 401');
    });

    // 抓包页「立即落盘」钮的禁用态依据（spec §7.18）：钮在"抓包未运行 / 无活动文件"时禁用，
    // 「无活动文件」这一条只能由服务端给出 → stream 响应带 activeFile（当前正在写的文件名）
    it('GET /api/capture/stream：activeFile 随活动文件出现/收尾而变', async () => {
        const on = await fetch(`${baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${adminCookie}; ${sudoCookie}` },
            body: JSON.stringify({ durationMin: 5 }),
        });
        assert.equal(on.status, 200, '开窗应 200');
        await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();

        // 还没有记录落盘 → 落盘管线尚未开文件 → 无活动文件
        let s = await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();
        assert.equal(s.activeFile, null, '尚无记录落盘 → 无活动文件 → activeFile 为 null');

        // 打一条请求 → 记录进落盘管线 → 活动文件出现
        const pr = await fetch(`${baseUrl}/plain/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'active-file-probe', messages: [] }),
        });
        assert.notEqual(pr.status, 404, '代理请求应被转发');
        await pr.text();
        await waitFor(async () => {
            s = await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();
            assert.ok(s.activeFile, '记录落盘后应有活动文件');
        }, 5000, '活动文件出现');
        assert.match(s.activeFile, /^capture-\d{8}-\d{3,}\.zst$/, 'activeFile 应是抓包文件名');

        // 强制落盘 → 该文件收尾 → 不再是活动文件（下一个记录才开新文件）
        const fr = await fetch(`${baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: `${adminCookie}; ${sudoCookie}` },
        });
        assert.equal(fr.status, 200, 'flush 应 200');
        const flushedName = (await fr.json()).flushed.name;
        s = await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();
        assert.equal(s.activeFile, null, '收尾后无活动文件 → activeFile 为 null');
        assert.notEqual(s.activeFile, flushedName, '刚收尾的文件不再是活动文件');

        // 停窗（不留运行时窗口）
        await fetch(`${baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${adminCookie}; ${sudoCookie}` },
            body: JSON.stringify({ enabled: false }),
        });
    });
});

// ---------- sudo 未启用：归档的取数类路由一律 403 ----------
describe('归档 API：sudo 未启用时取数类路由 403', () => {
    let child = null;
    let baseUrl = '';
    let adminCookie = '';

    before(async () => {
        const s = await startService({
            SUDO_PASSWORD: '', // 未配 sudo 口令
            CAPTURE_DIR: path.join(os.tmpdir(), 'imp-arch-nosudo'),
            BACKENDS: '{}',
            ENDPOINTS: '[]',
        });
        child = s.child;
        baseUrl = s.url;
        const lr = await fetch(`${baseUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(lr.status, 200, 'login 应成功');
        adminCookie = cookieOf(lr);
    });

    after(async () => {
        await killService(child);
    });

    it('record/search/body → 403 sudo 模式未启用', async () => {
        for (const [route, extra] of [
            ['archive/record', { file: FIXTURE_NAME, line: '1' }],
            ['archive/search', { file: FIXTURE_NAME, q: 'alpha' }],
            ['body', { id: '1' }],
        ]) {
            const u = new URL(`${baseUrl}/_admin/api/capture/${route}`);
            for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
            const r = await fetch(u, { headers: { Cookie: adminCookie } });
            assert.equal(r.status, 403, `${route} 应 403`);
            assert.equal((await r.json()).error, 'sudo 模式未启用');
        }
    });
});

// ---------- 未配 CAPTURE_DIR：/files 回 available:false，/archive 明确说未配置 ----------
describe('归档 API：未配 CAPTURE_DIR', () => {
    let child = null;
    let baseUrl = '';
    let adminCookie = '';

    before(async () => {
        const s = await startService({
            SUDO_PASSWORD: SUDO_PASS,
            CAPTURE_DIR: '',              // 未配置抓包目录
            BACKENDS: '{}',
            ENDPOINTS: '[]',
        });
        child = s.child;
        baseUrl = s.url;
        const lr = await fetch(`${baseUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(lr.status, 200, 'login 应成功');
        adminCookie = cookieOf(lr);
    });

    after(async () => {
        await killService(child);
    });

    it('/files → available:false + 空列表，且不含 dir 字段', async () => {
        const r = await fetch(`${baseUrl}/_admin/api/capture/files`, { headers: { Cookie: adminCookie } });
        assert.equal(r.status, 200, 'files 应 200');
        const out = await r.json();
        assert.equal(out.available, false, '未配 CAPTURE_DIR → available false');
        assert.deepEqual(out.files, [], '文件列表应为空');
        assert.equal('dir' in out, false, '不得回目录路径');
    });

    it('/archive → 404 且明确说明未配置（不得静默空列表）', async () => {
        const r = await fetch(`${baseUrl}/_admin/api/capture/archive?file=${FIXTURE_NAME}`, {
            headers: { Cookie: adminCookie },
        });
        assert.equal(r.status, 404, '未配置时 archive 应 404');
        assert.match((await r.json()).error, /CAPTURE_DIR/, '错误原因应说明未配置 CAPTURE_DIR');
    });
});

// ---------- 抓包目录不可读（EACCES）：错误口径与路径不外泄 ----------
describe('归档 API：抓包目录不可读（EACCES）', () => {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-arch-eacces-'));
    const blocked = path.join(tmp, 'blocked', 'impersonator'); // 末段 impersonator → 专属目录
    let child = null;
    let baseUrl = '';
    let adminCookie = '';

    before(async () => {
        fs.mkdirSync(blocked, { recursive: true });
        fs.chmodSync(blocked, 0o000);   // readdir → EACCES（root 下不生效，用例跳过）
        const s = await startService({
            SUDO_PASSWORD: SUDO_PASS,
            CAPTURE_DIR: path.join(tmp, 'blocked'),
            BACKENDS: '{}',
            ENDPOINTS: '[]',
        });
        child = s.child;
        baseUrl = s.url;
        const lr = await fetch(`${baseUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(lr.status, 200, 'login 应成功');
        adminCookie = cookieOf(lr);
    });

    after(async () => {
        await killService(child);
        try { fs.chmodSync(blocked, 0o755); } catch { /* 已删 */ }
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('/files → 500 + 中文原因 + errno 码，响应不含服务端路径', { skip: isRoot }, async () => {
        const r = await fetch(`${baseUrl}/_admin/api/capture/files`, { headers: { Cookie: adminCookie } });
        assert.equal(r.status, 500, '目录不可读应 500');
        const text = await r.text();
        assert.ok(!text.includes(tmp), '响应不得含服务端目录路径');
        assert.ok(!/\/(tmp|var|home)\//.test(text), '响应不得含疑似服务端绝对路径');
        const body = JSON.parse(text);
        assert.match(body.error, /抓包目录读取失败/, `应是中文原因（实得 ${body.error}）`);
        assert.equal(body.detail, 'EACCES', 'detail 只应是 errno 码');
    });
});

// ---------- 客户端侧响应字节（写路径 tee） ----------
// 转换部署(anthropic-compat → openai)下客户端收到的是 Anthropic 形态，
// 而抓包记的是上游原始字节(OpenAI 形态)→ 客户端真正收到的对象必须在抓包里。
describe('客户端侧响应字节：转换场景抓客户端字节，直连未改写不抓', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-client-'));
    const captureDir = path.join(tmp, 'impersonator'); // 尾段恰为 impersonator → 专属目录
    let upstream = null;
    let child = null;
    let baseUrl = '';
    let adminCookie = '';
    let sudoCookie = '';

    // mock 上游：非流式回最小合法 OpenAI chat completion，流式回 OpenAI SSE chunk
    // （转换链路的输入形态；客户端侧字节 = 转换后的 Anthropic 形态）
    const startUpstream = () => new Promise((resolve) => {
        const srv = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8');
                if (body.includes('"stream":true')) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.end([
                        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"echo","choices":[{"index":0,"delta":{"role":"assistant","content":"echo"},"finish_reason":null}]}',
                        '',
                        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"echo","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
                        '',
                        'data: [DONE]',
                        '',
                        '',
                    ].join('\n'));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    id: 'chatcmpl-echo', object: 'chat.completion', created: 1, model: 'echo',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'echo' }, finish_reason: 'stop' }],
                }));
            });
        });
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });

    // 读一个已收尾抓包文件里的全部记录（zstd 单帧 → JSON 行）
    const readRecords = async (name) => {
        const chunks = [];
        await new Promise((resolve, reject) => {
            fs.createReadStream(path.join(captureDir, name))
                .pipe(zlib.createZstdDecompress())
                .on('data', c => chunks.push(c))
                .on('end', resolve)
                .on('error', reject);
        });
        return Buffer.concat(chunks).toString('utf8')
            .split('\n').filter(Boolean).map(l => JSON.parse(l));
    };

    // 开窗 → 打一个请求 → 等记录入队 → 强制落盘 → 读回该条记录
    const captureOne = async (pathname, body) => {
        const on = await fetch(`${baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${adminCookie}; ${sudoCookie}` },
            body: JSON.stringify({ durationMin: 1 }),
        });
        assert.equal(on.status, 200, '开窗应 200');
        // 先轮询一次 stream：建立内存惰性窗口（否则新记录不进内存缓冲，探测不到）
        await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();

        const pr = await fetch(`${baseUrl}${pathname}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        assert.equal(pr.status, 200, '代理请求应被转发');
        const clientText = await pr.text();

        // 等记录真的入队：ingest 先于 pushMem，内存里看得到 → 写队列里已有它
        // （取最后一条按 path 校验是有意为之：环形缓冲里前一次子用例的旧记录会让
        //   some/modelRequested 匹配提前满足；model 回填已落地，此口径与元数据无关）
        await waitFor(async () => {
            const s = await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();
            const last = s.entries[s.entries.length - 1];
            assert.ok(last && last.path === pathname, '内存缓冲里尚无该记录');
        }, 5000, '抓包记录入队');

        // 强制落盘：收尾压缩帧 → 该文件变成可读的"已收尾"文件
        const fr = await fetch(`${baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: `${adminCookie}; ${sudoCookie}` },
        });
        assert.equal(fr.status, 200, 'flush 应 200');
        const flushed = (await fr.json()).flushed;
        assert.ok(flushed && flushed.name, '应有落盘文件');
        const recs = await readRecords(flushed.name);
        assert.equal(recs.length, 1, '该文件里应只有这一条记录');
        return { clientText, rec: recs[0] };
    };

    const stopCapture = () => fetch(`${baseUrl}/_admin/api/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `${adminCookie}; ${sudoCookie}` },
        body: JSON.stringify({ enabled: false }),
    });

    before(async () => {
        upstream = await startUpstream();
        fs.mkdirSync(captureDir, { recursive: true });
        const s = await startService({
            SUDO_PASSWORD: SUDO_PASS,
            CAPTURE_DIR: captureDir,
            BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${upstream.address().port}`, protocol: 'openai' } }),
            ENDPOINTS: JSON.stringify([
                { path: '/plain', default_backend: 'up', protocol: 'openai' },       // 直连未改写
                { path: '/anthropic', default_backend: 'up', protocol: 'anthropic' }, // anthropic-compat → openai
            ]),
        });
        child = s.child;
        baseUrl = s.url;

        const lr = await fetch(`${baseUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(lr.status, 200, 'login 应成功');
        adminCookie = cookieOf(lr);
        const sr = await fetch(`${baseUrl}/_admin/api/sudo`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS }),
        });
        assert.equal(sr.status, 200, 'sudo 提权应成功');
        sudoCookie = cookieOf(sr);
    });

    after(async () => {
        await killService(child);
        if (upstream) await new Promise(resolve => upstream.close(resolve));
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('转换场景：记录里同时有上游响应体与客户端响应体（形态不同）', async () => {
        const { clientText, rec } = await captureOne('/anthropic/v1/messages', {
            model: 'claude-3-5-sonnet', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }],
        });
        // 客户端真正收到的是 Anthropic 形态
        assert.equal(JSON.parse(clientText).type, 'message', '客户端应收到 Anthropic 形态');
        // 上游侧记的是上游原始字节（OpenAI 形态）
        assert.match(rec.responseBody, /"object":"chat\.completion"/, '上游响应体应是 OpenAI 形态');
        // 客户端侧记的是实际下发给客户端的字节（Anthropic 形态）
        assert.match(rec.clientResponseBody, /"type":"message"/, '客户端响应体应是 Anthropic 形态');
        assert.ok(rec.clientResponseBodyBytes > 0, '客户端响应体字节数应 > 0');
        assert.equal(rec.clientResponseBodyTruncated, false, '小响应不该截断');
        assert.notEqual(rec.clientResponseBody, rec.responseBody, '两侧字节应不同');
        await stopCapture();
    });

    it('直连未改写：不产生 clientResponseBody 字段（客户端字节 == 上游字节）', async () => {
        const { rec } = await captureOne('/plain/v1/chat/completions', {
            model: 'gpt-4', messages: [{ role: 'user', content: 'hi' }],
        });
        assert.equal(rec.clientResponseBody, undefined, '直连未改写不得有客户端响应体');
        assert.equal(rec.clientResponseBodyBytes, undefined, '直连未改写不得有客户端响应体字节数');
        assert.ok(rec.responseBody, '上游响应体照常记录');
        await stopCapture();
    });

    it('流式转换场景：客户端侧记的是转换后的事件流（上游侧仍是原始 chunk）', async () => {
        const { clientText, rec } = await captureOne('/anthropic/v1/messages', {
            model: 'claude-3-5-sonnet', max_tokens: 16, stream: true,
            messages: [{ role: 'user', content: 'hi' }],
        });
        assert.match(clientText, /event: message_start/, '客户端应收到 Anthropic 事件流');
        assert.match(rec.responseBody, /chat\.completion\.chunk/, '上游响应体应是 OpenAI 事件流');
        assert.match(rec.clientResponseBody, /event: message_start/, '客户端响应体应是 Anthropic 事件流');
        assert.ok(rec.clientResponseBodyBytes > 0, '客户端响应体字节数应 > 0');
        assert.equal(rec.clientResponseBodyTruncated, false, '小响应不该截断');
        await stopCapture();
    });
});

// ---------- 抓包截断标记：上限边界（恰好到上限 vs 超过上限） ----------
// 各侧 body 按 CAPTURE_MAX_BODY 截断并带标记。边界语义：恰好收满上限且之后没有更多
// 数据 → 未截断（不得误报）；收满后还有数据 → 必须报截断（哪怕多的那部分只有几字节）。
describe('抓包截断标记：恰好到上限不报截断，超上限必报截断', () => {
    const MAX = 1024;   // CAPTURE_MAX_BODY 的配置下限（config.js: min=1024）
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-trunc-'));
    const captureDir = path.join(tmp, 'impersonator');
    let upstream = null;
    let child = null;
    let baseUrl = '';
    let port = 0;
    let adminCookie = '';
    let sudoCookie = '';

    // mock 上游：按查询串控制响应形态
    //   ?bytes=N   → 响应体 N 字节
    //   ?more=M    → 首块之后再写 M 字节（独立 chunk：制造"恰好收满、之后还有数据"的边界）
    //   ?big=1     → 回一条内容超长的合法 OpenAI 响应（转换链路的输入）
    //   ?sse=1     → 回 OpenAI SSE chunk（流式转换链路的输入）
    const startUpstream = () => new Promise((resolve) => {
        const srv = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                const u = new URL(req.url, 'http://x');
                const bytes = Number(u.searchParams.get('bytes') || 0);
                const more = Number(u.searchParams.get('more') || 0);
                const big = u.searchParams.get('big');
                if (u.searchParams.get('sse')) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({
                        id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'echo',
                        choices: [{ index: 0, delta: { role: 'assistant', content: 'z'.repeat(big ? 2000 : 10) }, finish_reason: null }],
                    })}\n\n`);
                    res.write('data: [DONE]\n\n');
                    res.end();
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                if (big) {
                    res.end(JSON.stringify({
                        id: 'chatcmpl-echo', object: 'chat.completion', created: 1, model: 'echo',
                        choices: [{ index: 0, message: { role: 'assistant', content: 'z'.repeat(2000) }, finish_reason: 'stop' }],
                    }));
                    return;
                }
                res.write('x'.repeat(bytes));
                if (more) {
                    // 延后写第二块 → 客户端/服务端看到的是两个独立 chunk
                    setTimeout(() => { res.write('y'.repeat(more)); res.end(); }, 30);
                } else {
                    res.end();
                }
            });
        });
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });

    const readRecords = async (name) => {
        const chunks = [];
        await new Promise((resolve, reject) => {
            fs.createReadStream(path.join(captureDir, name))
                .pipe(zlib.createZstdDecompress())
                .on('data', c => chunks.push(c))
                .on('end', resolve)
                .on('error', reject);
        });
        return Buffer.concat(chunks).toString('utf8')
            .split('\n').filter(Boolean).map(l => JSON.parse(l));
    };

    // 分块写请求体（请求侧 tee 的边界用例）：两次 write 之间必须让前一块先落地，
    // 否则可能被合并成一个 chunk，"恰好收满、之后还有"的边界就测不出来。
    const postChunked = (pathname, chunks) => new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port, path: pathname, method: 'POST',
            headers: {
                'Content-Type': 'text/plain',
                'Content-Length': String(chunks.reduce((n, c) => n + c.length, 0)),
            },
        }, (res) => { res.resume(); res.on('end', resolve); });
        req.on('error', reject);
        (async () => {
            for (const c of chunks) {
                req.write(c);
                await new Promise(r => setTimeout(r, 60));
            }
            req.end();
        })();
    });

    const post = (pathname, body) => fetch(`${baseUrl}${pathname}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

    const openWindow = async () => {
        const on = await fetch(`${baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${adminCookie}; ${sudoCookie}` },
            body: JSON.stringify({ durationMin: 1 }),
        });
        assert.equal(on.status, 200, '开窗应 200');
        // 先轮询一次 stream：建立内存惰性窗口（否则新记录不进内存缓冲，探测不到）
        await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();
    };
    const closeWindow = () => fetch(`${baseUrl}/_admin/api/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `${adminCookie}; ${sudoCookie}` },
        body: JSON.stringify({ enabled: false }),
    });
    // 等 n 条记录入队（ingest 先于 pushMem：内存里看得到 → 写队列里已有它）
    const waitRecords = async (n) => {
        await waitFor(async () => {
            const s = await (await fetch(`${baseUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: adminCookie } })).json();
            assert.ok(s.entries.length >= n, `内存缓冲里尚无 ${n} 条记录（实得 ${s.entries.length}）`);
        }, 5000, '抓包记录入队');
    };
    // 强制落盘 → 读回该文件里的全部记录
    const flushAndRead = async () => {
        const fr = await fetch(`${baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: `${adminCookie}; ${sudoCookie}` },
        });
        assert.equal(fr.status, 200, 'flush 应 200');
        const flushed = (await fr.json()).flushed;
        assert.ok(flushed && flushed.name, '应有落盘文件');
        return { name: flushed.name, recs: await readRecords(flushed.name) };
    };

    before(async () => {
        upstream = await startUpstream();
        fs.mkdirSync(captureDir, { recursive: true });
        const s = await startService({
            SUDO_PASSWORD: SUDO_PASS,
            CAPTURE_DIR: captureDir,
            CAPTURE_MAX_BODY: String(MAX),   // 截断上限取配置下限，便于构造边界
            BACKENDS: JSON.stringify({ up: { target: `http://127.0.0.1:${upstream.address().port}`, protocol: 'openai' } }),
            ENDPOINTS: JSON.stringify([
                { path: '/plain', default_backend: 'up', protocol: 'openai' },       // 直连未改写
                { path: '/anthropic', default_backend: 'up', protocol: 'anthropic' }, // anthropic-compat → openai
            ]),
        });
        child = s.child;
        baseUrl = s.url;
        port = Number(new URL(baseUrl).port);

        const lr = await fetch(`${baseUrl}/_admin/api/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: PASSWORD }),
        });
        assert.equal(lr.status, 200, 'login 应成功');
        adminCookie = cookieOf(lr);
        const sr = await fetch(`${baseUrl}/_admin/api/sudo`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: SUDO_PASS }),
        });
        assert.equal(sr.status, 200, 'sudo 提权应成功');
        sudoCookie = cookieOf(sr);
    });

    after(async () => {
        await killService(child);
        if (upstream) await new Promise(resolve => upstream.close(resolve));
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('响应侧：恰好到上限不报截断；收满后还有数据必须报截断且只留上限字节', async () => {
        await openWindow();
        await (await post(`/plain/x?bytes=${MAX}`, { model: 'gpt-4' })).text();          // 恰好到上限
        await (await post(`/plain/x?bytes=${MAX}&more=5`, { model: 'gpt-4' })).text(); // 收满后还有 5 字节
        await waitRecords(2);
        const { recs } = await flushAndRead();
        assert.equal(recs.length, 2);
        assert.equal(recs[0].responseBodyTruncated, false, '恰好到上限不该报截断');
        assert.equal(Buffer.byteLength(recs[0].responseBody, 'utf8'), MAX, '恰好到上限应完整记录');
        assert.equal(recs[1].responseBodyTruncated, true, '收满后还有数据必须报截断');
        assert.equal(Buffer.byteLength(recs[1].responseBody, 'utf8'), MAX, '只留上限字节');
        await closeWindow();
    });

    it('请求侧：恰好到上限不报截断；收满后还有数据必须报截断', async () => {
        await openWindow();
        await postChunked('/plain/y', ['a'.repeat(MAX)]);                  // 恰好到上限
        await postChunked('/plain/y', ['a'.repeat(MAX), 'b'.repeat(5)]);   // 收满后还有 5 字节
        await waitRecords(2);
        const { recs } = await flushAndRead();
        assert.equal(recs.length, 2);
        assert.equal(recs[0].requestBodyTruncated, false, '恰好到上限不该报截断');
        assert.equal(Buffer.byteLength(recs[0].requestBody, 'utf8'), MAX, '恰好到上限应完整记录');
        assert.equal(recs[1].requestBodyTruncated, true, '收满后还有数据必须报截断');
        assert.equal(Buffer.byteLength(recs[1].requestBody, 'utf8'), MAX, '只留上限字节');
        await closeWindow();
    });

    it('客户端侧（非流式转换）：超限必须报截断且只留上限字节', async () => {
        await openWindow();
        const clientText = await (await post('/anthropic/v1/messages?big=1', {
            model: 'claude-3-5-sonnet', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }],
        })).text();
        assert.ok(clientText.length > MAX, '客户端实收应超上限（否则测不到截断）');
        await waitRecords(1);
        const { name, recs } = await flushAndRead();
        const rec = recs[0];
        assert.equal(rec.clientResponseBodyTruncated, true, '客户端侧超限必须报截断');
        assert.equal(Buffer.byteLength(rec.clientResponseBody, 'utf8'), MAX, '客户端侧只留上限字节');
        assert.equal(rec.clientResponseBodyBytes, MAX, '客户端侧字节数按截断后的正文算');
        // 上游侧各按自己的上限截，互不影响
        assert.equal(rec.responseBodyTruncated, true, '上游侧同样超限');
        // 归档列表条目也要标得出客户端侧截断（标记在元数据段，快路径即可取到）
        const arch = await (await fetch(`${baseUrl}/_admin/api/capture/archive?file=${name}`,
            { headers: { Cookie: adminCookie } })).json();
        assert.equal(arch.entries[0].clientResponseBodyTruncated, true, '归档列表条目应带客户端侧截断标记');
        await closeWindow();
    });

    it('客户端侧（流式转换，tee 出口）：超限必须报截断且只留上限字节', async () => {
        await openWindow();
        const clientText = await (await post('/anthropic/v1/messages?big=1&sse=1', {
            model: 'claude-3-5-sonnet', max_tokens: 16, stream: true,
            messages: [{ role: 'user', content: 'hi' }],
        })).text();
        assert.ok(clientText.length > MAX, '客户端实收应超上限（否则测不到截断）');
        await waitRecords(1);
        const { recs } = await flushAndRead();
        const rec = recs[0];
        assert.equal(rec.clientResponseBodyTruncated, true, '客户端侧超限必须报截断');
        assert.equal(Buffer.byteLength(rec.clientResponseBody, 'utf8'), MAX, '客户端侧只留上限字节');
        assert.equal(rec.clientResponseBodyBytes, MAX, '客户端侧字节数按截断后的正文算');
        await closeWindow();
    });
});
