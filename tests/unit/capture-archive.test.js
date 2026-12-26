// 归档扫描器与元数据索引单测
//
// 夹具要点：抓包文件必须"已收尾"才能扫出内容——zstd 压缩器从不 flush，未 end() 的
// 文件在盘上是 0 字节（spec §7.2）。故夹具一律 end() 后再扫。

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('node:zlib');
const archive = require('../../src/capture-archive');

// 临时目录统一登记，测试结束统一清理
const tmpDirs = [];
const mkDir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'));
    tmpDirs.push(d);
    return d;
};
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

// 统计抓包文件的读盘次数：环形缓冲命中与"重扫"的唯一外部可见差异
// （命中即秒回 → 不再 createReadStream）
async function withReadCount(fn) {
    const orig = fs.createReadStream;
    let n = 0;
    fs.createReadStream = function (...args) { n += 1; return orig.apply(fs, args); };
    try { await fn(); } finally { fs.createReadStream = orig; }
    return n;
}

// 写原始文本（异常形态用：坏行/空行）
function writeRaw(dir, name, text) {
    const zstd = zlib.createZstdCompress();
    const stream = fs.createWriteStream(path.join(dir, name));
    zstd.pipe(stream);
    zstd.end(Buffer.from(text, 'utf8'));
    return new Promise((res) => stream.on('finish', res));
}

// 写一个已收尾的抓包文件：zstd 单帧，行分隔 JSON
function writeCapture(dir, name, records) {
    return writeRaw(dir, name, records.map((r) => JSON.stringify(r) + '\n').join(''));
}

// 生产者的真实落盘形态（src/impersonator.js 记录字面量 + src/capture.js 回填）：
// 元数据段(截断标记 + 各侧字节数) → header 数组 → body → captureFile。
// 字节数在元数据段是前缀快路径成立的前提（切点取 body 字段组起点）——
// 快路径命中时 body 一字节不 parse。
const REC = (i, over = {}) => Object.assign({
    v: 1, t: `2026-12-06T00:00:0${i}.000Z`, id: i, method: 'POST', path: `/p${i}`,
    endpoint: '/e', backend: 'b', resolvedAliasTarget: null, modelRequested: 'm1', modelFinal: 'm2',
    status: 200, protocolConverted: false, stream: false, durationMs: 10,
    requestBodyTruncated: false, responseBodyTruncated: false,
    requestBodyBytes: 2, responseBodyBytes: 3, upstreamRequestBodyBytes: 0,
    requestHeaders: ['content-type', 'application/json'],
    upstreamRequestHeaders: [],
    responseHeaders: ['content-type', 'text/event-stream'],
    requestBody: 'ab', responseBody: 'cde', captureFile: 'capture-20261206-001.zst',
}, over);

// 旧格式记录（字段序重排前落盘的：三侧字节数追加在 body 之后）→ 前缀快路径取不到
// 字节数 → 扫描器必须回退整行 parse。旧文件仍在盘上，这条回退路径不能丢。
const REC_LEGACY = (i, over = {}) => Object.assign({
    v: 1, t: `2026-12-06T00:00:0${i}.000Z`, id: i, method: 'POST', path: `/p${i}`,
    endpoint: '/e', backend: 'b', modelRequested: 'm1', modelFinal: 'm2',
    status: 200, protocolConverted: false, stream: false, durationMs: 10,
    requestHeaders: ['content-type', 'application/json'],
    upstreamRequestHeaders: [],
    responseHeaders: ['content-type', 'text/event-stream'],
    requestBodyTruncated: false, responseBodyTruncated: false,
    requestBody: 'ab', responseBody: 'cde',
    captureFile: 'capture-20261206-001.zst',
    requestBodyBytes: 2, responseBodyBytes: 3, upstreamRequestBodyBytes: 0,
}, over);

// 转换/改写场景的生产形态：客户端侧的字节数与截断标记同在元数据段（与另两侧对称），
// 客户端侧正文在 body 组。
const REC_CLIENT = (i, over = {}) => Object.assign({
    v: 1, t: `2026-12-06T00:00:0${i}.000Z`, id: i, method: 'POST', path: `/p${i}`,
    endpoint: '/e', backend: 'b', modelRequested: 'm1', modelFinal: 'm2',
    status: 200, protocolConverted: true, stream: false, durationMs: 10,
    requestBodyTruncated: false, responseBodyTruncated: false,
    requestBodyBytes: 2, responseBodyBytes: 3, upstreamRequestBodyBytes: 0,
    clientResponseBodyBytes: 18, clientResponseBodyTruncated: false,
    requestHeaders: ['content-type', 'application/json'],
    upstreamRequestHeaders: [],
    responseHeaders: ['content-type', 'application/json'],
    requestBody: 'ab', responseBody: 'cde',
    clientResponseBody: '{"type":"message"}',
    captureFile: 'capture-20261206-001.zst',
}, over);

test('openArchive 扫出全部记录的轻量元数据', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2, { status: 500 })]);
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r.state, 'ok');
    assert.strictEqual(r.entries.length, 2);
    assert.strictEqual(r.entries[0].line, 1);
    assert.strictEqual(r.entries[1].status, 500);
    assert.strictEqual(r.entries[0].responseContentType, 'text/event-stream');
    assert.strictEqual(r.entries[0].requestBodyBytes, 2);
});

test('条目只带轻量元数据: 不含 header 数组与 body 原文', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1, { resolvedAliasTarget: '/t' })]);
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    const e = r.entries[0];
    assert.strictEqual(e.requestBody, undefined);
    assert.strictEqual(e.responseBody, undefined);
    assert.strictEqual(e.requestHeaders, undefined);
    assert.strictEqual(e.responseHeaders, undefined);
    assert.strictEqual(e.id, 1);
    assert.strictEqual(e.method, 'POST');
    assert.strictEqual(e.path, '/p1');
    assert.strictEqual(e.endpoint, '/e');
    assert.strictEqual(e.backend, 'b');
    assert.strictEqual(e.resolvedAliasTarget, '/t');
    assert.strictEqual(e.modelRequested, 'm1');
    assert.strictEqual(e.modelFinal, 'm2');
    assert.strictEqual(e.protocolConverted, false);
    assert.strictEqual(e.stream, false);
    assert.strictEqual(e.durationMs, 10);
    assert.strictEqual(e.upstreamRequestBodyBytes, 0);
    assert.strictEqual(e.requestBodyTruncated, false);
    assert.strictEqual(e.responseBodyTruncated, false);
    assert.strictEqual(e.requestContentType, 'application/json');
});

test('listCaptureFiles 只列 capture-*.zst 并标活动文件', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    await writeCapture(dir, 'capture-20261206-1000.zst', [REC(1)]);
    fs.writeFileSync(path.join(dir, 'other.txt'), 'x');
    const files = await archive.listCaptureFiles(dir, {
        isActiveFile: (n) => n === 'capture-20261206-1000.zst',
    });
    assert.deepStrictEqual(files.map(f => f.name).sort(),
        ['capture-20261206-001.zst', 'capture-20261206-1000.zst']);
    assert.strictEqual(files.find(f => f.name.endsWith('1000.zst')).active, true);
    assert.strictEqual(files.find(f => f.name.endsWith('001.zst')).active, false);
});

test('listCaptureFiles 按日期倒序、同日 seq 升序', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261205-002.zst', [REC(1)]);
    await writeCapture(dir, 'capture-20261206-010.zst', [REC(1)]);
    await writeCapture(dir, 'capture-20261206-002.zst', [REC(1)]);
    const files = await archive.listCaptureFiles(dir, {});
    assert.deepStrictEqual(files.map(f => f.name), [
        'capture-20261206-002.zst', 'capture-20261206-010.zst', 'capture-20261205-002.zst',
    ]);
    assert.strictEqual(files[0].seq, 2);
    assert.strictEqual(files[0].day, '20261206');
    assert.ok(files[0].bytes > 0);
    assert.ok(files[0].mtimeMs > 0);
});

test('listCaptureFiles 目录不存在时返回空列表(只读侧不建目录)', async () => {
    const dir = path.join(mkDir(), 'never-created');
    const files = await archive.listCaptureFiles(dir, {});
    assert.deepStrictEqual(files, []);
    assert.strictEqual(fs.existsSync(dir), false);   // 绝不 mkdir
});

test('未收尾文件（0 字节）标记为 unreadable 而非报错', async () => {
    const dir = mkDir();
    fs.writeFileSync(path.join(dir, 'capture-20261206-001.zst'), '');
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r.state, 'unreadable');
    assert.strictEqual(r.entries.length, 0);
});

test('坏行跳过并计数,不中断扫描', async () => {
    const dir = mkDir();
    const out = path.join(dir, 'capture-20261206-001.zst');
    const zstd = zlib.createZstdCompress();
    const stream = fs.createWriteStream(out);
    zstd.pipe(stream);
    zstd.write(JSON.stringify(REC(1)) + '\n');
    zstd.write('{不是 JSON\n');
    zstd.write(JSON.stringify(REC(2)) + '\n');
    zstd.end();
    await new Promise((res) => stream.on('finish', res));
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r.entries.length, 2);
    assert.strictEqual(r.badLines, 1);
});

test('空行跳过不计坏行, 行号按物理行计', async () => {
    const dir = mkDir();
    await writeRaw(dir, 'capture-20261206-001.zst',
        JSON.stringify(REC(1)) + '\n\n' + JSON.stringify(REC(2)) + '\n');
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r.entries.length, 2);
    assert.strictEqual(r.badLines, 0);
    assert.deepStrictEqual(r.entries.map(e => e.line), [1, 3]);
});

test('文件不存在时抛错不吞', async () => {
    const dir = mkDir();
    await assert.rejects(() => archive.openArchive(dir, 'capture-20261206-009.zst', {}));
});

test('非法文件名(路径穿越)抛错', async () => {
    const dir = mkDir();
    fs.writeFileSync(path.join(dir, 'secret.zst'), 'x');
    await assert.rejects(() => archive.openArchive(dir, '../secret.zst', {}));
    await assert.rejects(() => archive.openArchive(dir, 'secret.zst', {}));
});

test('活动文件 state 为 active', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {
        isActiveFile: () => true,
    });
    assert.strictEqual(r.state, 'active');
});

test('元数据前缀快路径: 生产字段序（字节数在元数据段）下只解析行首, 不整行 parse', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    const origParse = JSON.parse;
    let wholeLine = 0;
    JSON.parse = function (text, ...rest) {
        // 整行 parse 的文本里含 body 键; 前缀 parse 的文本里没有
        if (typeof text === 'string' && text.includes(',"requestBody":')) wholeLine += 1;
        return origParse.call(JSON, text, ...rest);
    };
    let r;
    try {
        r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    } finally {
        JSON.parse = origParse;
    }
    assert.strictEqual(wholeLine, 0, '快路径命中时不应整行 parse');
    assert.strictEqual(r.state, 'ok');
    assert.strictEqual(r.entries[0].requestBodyBytes, 2);
    assert.strictEqual(r.entries[0].requestContentType, 'application/json');
    assert.strictEqual(r.entries[0].responseContentType, 'text/event-stream');
});

test('旧格式记录（字节数在 body 之后）回退整行 parse, 结果仍然正确', async () => {
    // 字段序重排前落盘的旧文件仍在盘上 → 快路径取不到字节数 → 必须回退整行 parse
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC_LEGACY(1)]);
    const origParse = JSON.parse;
    let wholeLine = 0;
    JSON.parse = function (text, ...rest) {
        if (typeof text === 'string' && text.includes(',"requestBody":')) wholeLine += 1;
        return origParse.call(JSON, text, ...rest);
    };
    let r;
    try {
        r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    } finally {
        JSON.parse = origParse;
    }
    assert.strictEqual(wholeLine, 1, '取不到元数据段字段时必须回退整行 parse');
    assert.strictEqual(r.entries[0].requestBodyBytes, 2);
    assert.strictEqual(r.entries[0].responseContentType, 'text/event-stream');
});

test('客户端侧截断标记进元数据段: 快路径也能取到（列表标得出客户端侧截断）', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC_CLIENT(1, { clientResponseBodyTruncated: true }),
    ]);
    const origParse = JSON.parse;
    let wholeLine = 0;
    JSON.parse = function (text, ...rest) {
        if (typeof text === 'string' && text.includes(',"requestBody":')) wholeLine += 1;
        return origParse.call(JSON, text, ...rest);
    };
    let r;
    try {
        r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    } finally {
        JSON.parse = origParse;
    }
    assert.strictEqual(wholeLine, 0, '快路径命中时不应整行 parse');
    assert.strictEqual(r.entries[0].clientResponseBodyTruncated, true, '条目应带客户端侧截断标记');
    assert.strictEqual(r.entries[0].clientResponseBodyBytes, 18, '条目应带客户端侧字节数');
    // 直连未改写的记录没有客户端侧 → 条目也不带该标记（不得凭空补 false）
    const dir2 = mkDir();
    await writeCapture(dir2, 'capture-20261206-001.zst', [REC(1)]);
    const r2 = await archive.openArchive(dir2, 'capture-20261206-001.zst', {});
    assert.strictEqual(r2.entries[0].clientResponseBodyTruncated, undefined,
        '无客户端侧的记录不得带该标记');
});

test('索引缓存: 文件未变命中缓存, 文件改动后失效', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    const r1 = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    const r2 = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r1.entries.length, 1);
    assert.strictEqual(r2.entries.length, 1);
    // entries 共享同一份（不复制：50 万条数组复制是每次请求几 MB 的纯浪费），
    // 但数组被冻结 → 调用方误原地改会立刻抛错，而不是静默污染缓存
    assert.strictEqual(r1.entries, r2.entries);
    assert.ok(Object.isFrozen(r1.entries), 'entries 数组应被冻结（误改立刻抛错，不静默污染缓存）');
    assert.throws(() => { r1.entries.push({ line: 99 }); }, TypeError);
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2)]);
    const r3 = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r3.entries.length, 2);
});

test('同名文件在不同目录不串缓存', async () => {
    const dirA = mkDir();
    const dirB = mkDir();
    await writeCapture(dirA, 'capture-20261206-001.zst', [REC(1)]);
    await writeCapture(dirB, 'capture-20261206-001.zst', [REC(1), REC(2)]);
    const a = await archive.openArchive(dirA, 'capture-20261206-001.zst', {});
    const b = await archive.openArchive(dirB, 'capture-20261206-001.zst', {});
    assert.strictEqual(a.entries.length, 1);
    assert.strictEqual(b.entries.length, 2);
});

test('同文件并发扫描去重: 两个并发请求只扫一次', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2)]);
    // 代理指标用「读盘次数」而非 parse 次数：生产字段序下快路径命中（不整行 parse），
    // parse 次数不再是「扫了几遍」的可靠信号；读盘次数与字段序无关。
    let a, b;
    const reads = await withReadCount(async () => {
        [a, b] = await Promise.all([
            archive.openArchive(dir, 'capture-20261206-001.zst', {}),
            archive.openArchive(dir, 'capture-20261206-001.zst', {}),
        ]);
    });
    assert.strictEqual(a.entries.length, 2);
    assert.strictEqual(b.entries.length, 2);
    assert.strictEqual(reads, 1, '并发请求应共用同一次扫描（不重复扫盘）');
});

test('maxIndexEntries 超限只索引前 N 条并标 truncated', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', { maxIndexEntries: 2 });
    assert.strictEqual(r.entries.length, 2);
    assert.strictEqual(r.truncated, true);
    assert.strictEqual(r.total, 2);
});

test('记录数恰好等于上限时不误报 truncated', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2)]);
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', { maxIndexEntries: 2 });
    assert.strictEqual(r.entries.length, 2);
    assert.strictEqual(r.truncated, false, '未截断不得报截断');
    assert.strictEqual(r.total, 2);
});

test('上限命中时末尾无换行的残余行也不得超限入库', async () => {
    const dir = mkDir();
    await writeRaw(dir, 'capture-20261206-001.zst',
        JSON.stringify(REC(1)) + '\n' + JSON.stringify(REC(2)) + '\n' + JSON.stringify(REC(3)));
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', { maxIndexEntries: 2 });
    assert.strictEqual(r.entries.length, 2, '入库数不得超上限');
    assert.strictEqual(r.truncated, true);
});

test('缓存键含索引上限: 小上限的预览不污染后续全量请求', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    const preview = await archive.openArchive(dir, 'capture-20261206-001.zst', { maxIndexEntries: 1 });
    assert.strictEqual(preview.entries.length, 1);
    const full = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(full.entries.length, 3, '全量请求不得拿到小上限的结果');
});

test('活动文件滚动收尾后, 缓存不得把 active 状态固化', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    const active = await archive.openArchive(dir, 'capture-20261206-001.zst', { isActiveFile: () => true });
    assert.strictEqual(active.state, 'active');
    // 同一文件（size/mtime 未变 → 命中同一缓存条目），但已不是活动文件
    const settled = await archive.openArchive(dir, 'capture-20261206-001.zst', { isActiveFile: () => false });
    assert.strictEqual(settled.state, 'ok', 'state 必须按本次调用现算，不得随缓存固化');
});

test('total 记扫描到的总行数, indexed 记入库记录数', async () => {
    const dir = mkDir();
    await writeRaw(dir, 'capture-20261206-001.zst',
        JSON.stringify(REC(1)) + '\n{不是 JSON\n' + JSON.stringify(REC(2)) + '\n');
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r.total, 3);        // 物理行数（含坏行）
    assert.strictEqual(r.indexed, 2);      // 入库记录数
    assert.strictEqual(r.badLines, 1);
});

test('content-type 缺失时置 null（不缺省, 前端只处理一种空值形态）', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst',
        [REC(1, { requestHeaders: [], responseHeaders: [] })]);
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    const e = r.entries[0];
    assert.ok('requestContentType' in e);
    assert.ok('responseContentType' in e);
    assert.ok('clientResponseContentType' in e);
    assert.strictEqual(e.requestContentType, null);
    assert.strictEqual(e.responseContentType, null);
    assert.strictEqual(e.clientResponseContentType, null);
});

test('截断的 zstd 帧标记为 unreadable 并给出错误原因', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    const full = fs.readFileSync(path.join(dir, 'capture-20261206-001.zst'));
    fs.writeFileSync(path.join(dir, 'capture-20261206-002.zst'), full.subarray(0, full.length - 4));
    const r = await archive.openArchive(dir, 'capture-20261206-002.zst', {});
    assert.strictEqual(r.state, 'unreadable');
    assert.ok(r.error, 'unreadable 必须带错误原因, 便于区分帧未收尾/文件损坏/权限不足');
});

// 截断判据（运行时无关）：写侧每条记录都以 '\n' 结尾（src/capture.js），故读侧
// EOF 处仍有残余（末条记录没换行结尾）即判文件被截断——不依赖解码器是否报错
// （bun ≤1.4.x 的 zstd 解码器对截断帧不报错，Node 与 bun ≥1.5 会报错）。
// 本用例用「完整帧但内容末尾没有换行」固定住这条判据：帧解得完（解码器不报错），
// 末条记录却没结尾换行 → 判截断。真实抓包文件由写侧保证每条记录都以 '\n' 结尾，
// 这种内容只可能来自"末条记录被切在中间"。
test('末条记录没有换行结尾（EOF 有残余）判截断：unreadable 且给出原因', async () => {
    const dir = mkDir();
    await writeRaw(dir, 'capture-20261206-001.zst',
        JSON.stringify(REC(1)) + '\n' + JSON.stringify(REC(2)));
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r.state, 'unreadable');
    assert.ok(r.error, '必须带错误原因');
    assert.match(r.error, /末尾不完整/, '原因须说明末条记录未收尾');
});

// 判据二的**负向面**：0 字节文件（未收尾的活动文件）不得被归因为"截断/损坏"。
// 判据二的守卫是「源文件非空」（rs.bytesRead > 0）——源文件明明是空的，说它帧被截断
// 是误导。此断言把守卫钉住：改坏守卫只有本用例能第一时间发现（集成层虽有未收尾用例，
// 但它只查 state，查不出"归因错了"）。
// 另钉住运行时差异：bun ≥1.5 / Node 的 zstd 对空输入也报 Z_BUF_ERROR，该错误必须被
// 清掉（hasError=false、无 error）——否则上层据 hasError 会把"未收尾"报成"可能已损坏"。
test('0 字节文件（未收尾）判 unreadable 且不视为损坏（hasError=false）', async () => {
    const dir = mkDir();
    fs.writeFileSync(path.join(dir, 'capture-20261206-001.zst'), '');
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r.state, 'unreadable');
    assert.strictEqual(r.hasError, false, '空文件不是损坏：hasError 必须为 false（上层据此区分未收尾/损坏）');
    assert.strictEqual(r.error, undefined, '空文件不得带截断/损坏原因');
});

// 「是否出错」是布尔事实，不能靠错误消息文本的真值判定：消息为空串时（如某些流错误
// 只带 code 不带 message），用 `if (scan.error)` 判错会得到假值 → 损坏文件被判成 ok，
// 用户看到一份"读得好好的"归档，实际内容是坏的。
test('错误消息为空串时损坏文件仍判 unreadable（不靠消息文本判错）', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    const compressed = fs.readFileSync(path.join(dir, 'capture-20261206-001.zst'));

    // 读流桩：先吐出合法压缩数据（解压后有产出），再以**空 message** 的错误收场。
    // 不 push(null)：流保持打开，直到我们主动报错——这样 produced > 0 且确有错误。
    const orig = fs.createReadStream;
    fs.createReadStream = () => {
        const { Readable } = require('node:stream');
        const s = new Readable({ read() {} });
        s.push(compressed);
        setTimeout(() => s.emit('error', new Error('')), 50);
        return s;
    };
    try {
        const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
        assert.strictEqual(r.hasError, true, '有流错误必须如实标出');
        assert.strictEqual(r.state, 'unreadable', '损坏文件不得判成 ok（哪怕错误消息为空串）');
    } finally {
        fs.createReadStream = orig;
    }
});

test('非法目录参数抛中文错误', async () => {
    await assert.rejects(() => archive.openArchive(null, 'capture-20261206-001.zst', {}), /抓包目录/);
    await assert.rejects(() => archive.openArchive(123, 'capture-20261206-001.zst', {}), /抓包目录/);
});

test('扫描分片让出事件循环, 不得整体阻塞', async () => {
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 1000; i++) records.push(REC(i));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    const origImmediate = globalThis.setImmediate;
    let yields = 0;
    globalThis.setImmediate = function (fn, ...args) {
        yields += 1;
        return origImmediate(fn, ...args);
    };
    let r;
    try {
        r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    } finally {
        globalThis.setImmediate = origImmediate;
    }
    assert.strictEqual(r.entries.length, 1000);
    assert.ok(yields >= 5, `每 200 行让出一次 → 1000 行至少 5 次, 实得 ${yields}`);
});

// ---------------------------------------------------------------------------
// T11：环形缓冲、按 id 定位与取行
// ---------------------------------------------------------------------------

test('getArchiveRecord 返回指定行的完整记录', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    const rec = await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 2);
    assert.strictEqual(rec.id, 2);
    assert.strictEqual(rec.responseBody, 'cde');
});

test('getArchiveRecordJson：合法记录直接回原文行（不物化对象树再序列化）', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2)]);
    const r = await archive.getArchiveRecordJson(dir, 'capture-20261206-001.zst', 2);
    assert.ok(r, '应取到该行');
    assert.strictEqual(r.bytes, Buffer.byteLength(r.json, 'utf8'), 'bytes 须与 json 的字节数一致');
    // 回的原文行本身是合法 JSON，且内容与解析后一致
    const parsed = JSON.parse(r.json);
    assert.strictEqual(parsed.id, 2);
    assert.strictEqual(parsed.responseBody, 'cde');
    // 与 getArchiveRecord 同源（同一份记录，两条路径给的内容一致）
    const viaObj = await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 2);
    assert.deepStrictEqual(parsed, viaObj);
});

test('getArchiveRecordJson：原文行残缺时退回解析路径（不得 404）', async () => {
    const dir = mkDir();
    // 手工造一行：元数据完整、body 被截断（字面量未闭合）→ 整行不是合法 JSON
    await writeRaw(dir, 'capture-20261206-001.zst',
        '{"v":1,"t":"2026-12-06T00:00:20.000Z","id":30,"method":"POST","path":"/p30",' +
        '"endpoint":"/e","backend":"b","modelRequested":"m","modelFinal":"m","status":200,' +
        '"protocolConverted":false,"stream":false,"durationMs":10,"requestBodyTruncated":true,' +
        '"responseBodyTruncated":false,"requestBodyBytes":2,"responseBodyBytes":3,' +
        '"upstreamRequestBodyBytes":0,"requestHeaders":["content-type","application/json"],' +
        '"upstreamRequestHeaders":[],"responseHeaders":[],"requestBody":"未闭合\n');
    const r = await archive.getArchiveRecordJson(dir, 'capture-20261206-001.zst', 1);
    assert.ok(r, '残缺行也应给出内容（列表里有的行点开不能 404）');
    const parsed = JSON.parse(r.json);
    assert.strictEqual(parsed.id, 30);
});

test('getArchiveRecordJson：行号不存在 / 文件不存在返回 null', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    assert.strictEqual(await archive.getArchiveRecordJson(dir, 'capture-20261206-001.zst', 99), null);
    assert.strictEqual(await archive.getArchiveRecordJson(dir, 'capture-20261209-001.zst', 1), null);
});

test('findLineById：带 idMap 时走映射（O(1)），结果与线性扫一致', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    // 映射路径
    assert.strictEqual(archive.findLineById(r.entries, 2, r.idMap), 2);
    assert.strictEqual(archive.findLineById(r.entries, 999, r.idMap), null);
    // 无映射 → 线性扫（两条路径口径必须一致）
    assert.strictEqual(archive.findLineById(r.entries, 2), 2);
    assert.strictEqual(archive.findLineById(r.entries, 999), null);
});

test('getArchiveRecordRaw 返回盘上原样的行文本（保留转义与键序）', async () => {
    const dir = mkDir();
    // 手写原始行：body 里的 \uXXXX 转义在 JSON.parse 后会被还原，
    // 重新序列化就变了——原始行文本必须原样返回（导出用的就是它）
    const raw = '{"v":1,"t":"2026-12-06T00:00:20.000Z","id":20,"method":"POST","path":"/p20",'
        + '"endpoint":"/e","backend":"b","modelRequested":"m1","modelFinal":"m2","status":200,'
        + '"protocolConverted":false,"stream":false,"durationMs":10,'
        + '"requestBodyTruncated":false,"responseBodyTruncated":false,'
        + '"requestBodyBytes":0,"responseBodyBytes":2,"upstreamRequestBodyBytes":0,'
        + '"requestHeaders":[],"upstreamRequestHeaders":[],"responseHeaders":[],'
        + '"requestBody":"{\\"\\u4e2d\\u6587\\":1}","responseBody":"ok"}';
    await writeRaw(dir, 'capture-20261206-001.zst', raw + '\n');
    const text = await archive.getArchiveRecordRaw(dir, 'capture-20261206-001.zst', 1);
    assert.strictEqual(text, raw, '应返回盘上原样的行文本');
    assert.ok(text.includes('\\u4e2d\\u6587'), '不得把 \\uXXXX 转义还原');
});

test('getArchiveRecordRaw：缓冲命中与重扫两条路径给出同一份原文', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    await archive.openArchive(dir, 'capture-20261206-001.zst', {});   // 建索引并填缓冲
    const hit = await archive.getArchiveRecordRaw(dir, 'capture-20261206-001.zst', 3);  // 缓冲命中
    const dir2 = mkDir();
    await writeCapture(dir2, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    const rescanned = await archive.getArchiveRecordRaw(dir2, 'capture-20261206-001.zst', 3); // 重扫
    assert.strictEqual(hit, rescanned, '两条路径必须给出同一份原文');
    assert.strictEqual(JSON.parse(hit).id, 3);
});

test('getArchiveRecordRaw：行号不存在 / 文件不存在返回 null，非法文件名抛错', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    assert.strictEqual(await archive.getArchiveRecordRaw(dir, 'capture-20261206-001.zst', 99), null);
    assert.strictEqual(await archive.getArchiveRecordRaw(dir, 'capture-20261206-001.zst', 0), null);
    assert.strictEqual(await archive.getArchiveRecordRaw(dir, 'capture-20261206-009.zst', 1), null);
    await assert.rejects(() => archive.getArchiveRecordRaw(dir, '../secret.zst', 1), /抓包文件名/);
});

test('getArchiveRecordRaw 对空物理行返回 null（空行不是记录）', async () => {
    const dir = mkDir();
    await writeRaw(dir, 'capture-20261206-001.zst', '\n' + JSON.stringify(REC(1)) + '\n');
    assert.strictEqual(await archive.getArchiveRecordRaw(dir, 'capture-20261206-001.zst', 1), null,
        '空物理行应返回 null（导出它只会得到空响应体）');
    const rec = await archive.getArchiveRecordRaw(dir, 'capture-20261206-001.zst', 2);
    assert.strictEqual(JSON.parse(rec).id, 1, '第 2 行仍是正常记录');
});

test('findLineById 命中正确行', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(archive.findLineById(r.entries, 3), 3);
    assert.strictEqual(archive.findLineById(r.entries, 999), null);
});

test('环形缓冲命中与重扫两条路径返回同一条记录', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    await archive.openArchive(dir, 'capture-20261206-001.zst', {});   // 建索引并填缓冲
    const hit = await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 3);  // 缓冲命中
    assert.strictEqual(hit.id, 3);
    // 未命中路径（重扫）必须给出同一条记录
    const dir2 = mkDir();
    await writeCapture(dir2, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    const rescanned = await archive.getArchiveRecord(dir2, 'capture-20261206-001.zst', 3);
    assert.deepStrictEqual(hit, rescanned);
});

test('缓冲命中不再读盘（详情秒回）', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    await archive.openArchive(dir, 'capture-20261206-001.zst', {});   // 建索引并填缓冲
    const reads = await withReadCount(async () => {
        const rec = await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 2);
        assert.strictEqual(rec.id, 2);
    });
    assert.strictEqual(reads, 0, '缓冲命中不得再打开文件');
});

test('缓冲未命中时重扫到该行', async () => {
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 100; i++) records.push(REC(i));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    await archive.openArchive(dir, 'capture-20261206-001.zst', {});   // 缓冲只留最近访问的 64 条
    const rec = await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 1);  // 早已被淘汰 → 重扫
    assert.strictEqual(rec.id, 1);
    assert.strictEqual(rec.path, '/p1');
});

test('每文件 64 条上限：第 37 行仍在缓冲，第 36 行已被淘汰', async () => {
    // 护栏用例：断言**淘汰行为**（读盘次数），不是断言取到的值——
    // 上限一旦失效（常量被改大），被淘汰的行会变成缓冲命中 → 本用例必须变红。
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    const records = [];
    for (let i = 1; i <= 100; i++) records.push(REC(i));
    await writeCapture(dir, name, records);
    await archive.openArchive(dir, name, {});   // 缓冲留最近访问的 64 条 = 第 37..100 行
    // 先验仍在缓冲的那行（命中不改缓冲，故不影响下一条断言）
    const kept = await withReadCount(async () => {
        const rec = await archive.getArchiveRecord(dir, name, 37);
        assert.strictEqual(rec.id, 37);
    });
    assert.strictEqual(kept, 0, '第 37 行仍在缓冲 → 不得读盘');
    // 再验已淘汰的那行：必须重扫
    const dropped = await withReadCount(async () => {
        const rec = await archive.getArchiveRecord(dir, name, 36);
        assert.strictEqual(rec.id, 36);
    });
    assert.strictEqual(dropped, 1, '第 36 行应已被 64 条上限淘汰 → 必须重扫');
});

test('全局 16MB 明文上限：超出后早期行已被淘汰', async () => {
    // 护栏用例：把 RING_MAX_BYTES 改大（上限失效）时本用例必须变红。
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    const big = 'z'.repeat(1024 * 1024);       // 1MB/条
    const records = [];
    for (let i = 1; i <= 20; i++) records.push({ id: i, path: `/p${i}`, responseBody: big });
    await writeCapture(dir, name, records);    // 明文 20MB > 16MB 上限
    await archive.openArchive(dir, name, {});
    const dropped = await withReadCount(async () => {
        const rec = await archive.getArchiveRecord(dir, name, 1);
        assert.strictEqual(rec.id, 1);
    });
    assert.strictEqual(dropped, 1, '第 1 行应已被 16MB 上限淘汰 → 必须重扫');
});

test('getArchiveRecord 行号不存在返回 null', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2)]);
    assert.strictEqual(await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 99), null);
    assert.strictEqual(await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 0), null);
});

test('getArchiveRecord 文件不存在返回 null', async () => {
    const dir = mkDir();
    assert.strictEqual(await archive.getArchiveRecord(dir, 'capture-20261206-009.zst', 1), null);
});

test('getArchiveRecord 非法文件名抛错（杜绝路径穿越）', async () => {
    const dir = mkDir();
    fs.writeFileSync(path.join(dir, 'secret.zst'), 'x');
    await assert.rejects(() => archive.getArchiveRecord(dir, '../secret.zst', 1), /抓包文件名/);
    await assert.rejects(() => archive.getArchiveRecord(dir, 'secret.zst', 1), /抓包文件名/);
});

test('文件改写后不得返回旧缓冲里的内容', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    // 改写文件（内容长度不同 → size 变 → 环形缓冲的键失效）
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1, { path: '/p1-rewritten-longer' })]);
    const rec = await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 1);
    assert.strictEqual(rec.path, '/p1-rewritten-longer', '旧缓冲内容不得返回');
});

test('重扫只解析目标行：前面的行不 JSON.parse', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    const origParse = JSON.parse;
    let wholeLine = 0;
    JSON.parse = function (text, ...rest) {
        if (typeof text === 'string' && text.includes(',"requestBody":')) wholeLine += 1;
        return origParse.call(JSON, text, ...rest);
    };
    let rec;
    try {
        rec = await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 3);
    } finally {
        JSON.parse = origParse;
    }
    assert.strictEqual(rec.id, 3);
    assert.strictEqual(wholeLine, 1, '重扫只应解析目标行');
});

test('重扫分片让出事件循环, 不得整体阻塞', async () => {
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 1000; i++) records.push(REC(i));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    const origImmediate = globalThis.setImmediate;
    let yields = 0;
    globalThis.setImmediate = function (fn, ...args) {
        yields += 1;
        return origImmediate(fn, ...args);
    };
    let rec;
    try {
        rec = await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 1000);
    } finally {
        globalThis.setImmediate = origImmediate;
    }
    assert.strictEqual(rec.id, 1000);
    assert.ok(yields >= 4, `每 200 行让出一次 → 1000 行至少 4 次, 实得 ${yields}`);
});

test('扫描与重扫的行号口径一致（空行占号 / 末尾无换行残余）', async () => {
    // 行号是"按行号取记录"的唯一依据：扫描器（建索引）与重扫（取行）必须同口径。
    // 口径：每个 '\n' 结尾的段占一个号（空行也占），末尾无换行的残余段非空白才占号。
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    const raw = `{"id":1}\n\n{"id":2}\n{"id":3}`;   // 空行 + 末尾无换行残余
    await writeRaw(dir, name, raw);
    const r = await archive.openArchive(dir, name, {});
    assert.deepStrictEqual(r.entries.map((e) => e.line), [1, 3, 4]);
    // 逐行重扫，行号 → id 必须与扫描完全一致
    const seen = [];
    for (let ln = 1; ln <= r.total + 1; ln++) {
        const rec = await archive.getArchiveRecord(dir, name, ln);
        if (rec) seen.push([ln, rec.id]);
    }
    assert.deepStrictEqual(seen, [[1, 1], [3, 2], [4, 3]]);
});

test('缓冲的文件数上限生效（最久未用的文件缓冲被逐出）', async () => {
    // 归档文件天天滚动，缓冲不得无限增长：只保留最近 8 个文件的原文。
    const dir = mkDir();
    const names = [];
    for (let i = 1; i <= 10; i++) {
        const n = `capture-20261206-${String(i).padStart(3, '0')}.zst`;
        names.push(n);
        await writeCapture(dir, n, [REC(1)]);
        await archive.openArchive(dir, n, {});   // 每个文件各填一份缓冲
    }
    const first = names[0];
    const reads = await withReadCount(async () => {
        const rec = await archive.getArchiveRecord(dir, first, 1);
        assert.strictEqual(rec.id, 1);
    });
    assert.strictEqual(reads, 1, '最早的缓冲已被逐出 → 必须重扫');
});

test('扫描器与取记录口径一致：整行残缺的行点开不得 404', async () => {
    // 生产字段序（字节数在元数据段）下，快路径会成功——但整行可能已被截断。
    // 扫描器会把它索引进列表；取行也必须给得出内容，
    // 否则归档列表里有一行，点开却是 404（列表与详情口径不一致）。
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    const good = JSON.stringify(REC(1)) + '\n';
    const broken = JSON.stringify(REC(2)).slice(0, -30) + '\n';   // 尾部截掉 30 字节
    await writeRaw(dir, name, good + broken);
    const r = await archive.openArchive(dir, name, {});
    assert.strictEqual(r.indexed, 2, '快路径成功 → 该行仍入索引');
    assert.strictEqual(r.badLines, 0);
    // 路径一：缓冲命中
    const hit = await archive.getArchiveRecord(dir, name, 2);
    assert.ok(hit, '缓冲命中路径：列表里有这行 → 点开必须给得出记录（不得 404）');
    assert.strictEqual(hit.id, 2);
    // 路径二：缓冲未命中 → 重扫（同一内容另置一份，该路径缓冲里没有它）
    const dir2 = mkDir();
    await writeRaw(dir2, name, good + broken);
    const rescanned = await archive.getArchiveRecord(dir2, name, 2);
    assert.ok(rescanned, '重扫路径：同样不得 404');
    assert.strictEqual(rescanned.id, 2);
});

test('行号 / 记录 id 只接受有限正整数', async () => {
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    await writeCapture(dir, name, [REC(1)]);
    // true / 数组 / 浮点 / 负数 / 空串 → 一律按"不存在"处理，
    // 不得像 Number(true) === 1 那样静默选中第 1 行
    for (const bad of [true, ['3'], 1.5, -1, '', ' ', null, undefined, {}, NaN, Infinity]) {
        assert.strictEqual(await archive.getArchiveRecord(dir, name, bad), null,
            `行号入参 ${JSON.stringify(bad)} 应被拒`);
    }
    // 数字字符串仍可用（查询串形态）
    const rec = await archive.getArchiveRecord(dir, name, '1');
    assert.strictEqual(rec.id, 1);
    // findLineById 同口径
    const r = await archive.openArchive(dir, name, {});
    assert.strictEqual(archive.findLineById(r.entries, '1'), 1);
    for (const bad of [true, ['1'], 0, -1, '', null, undefined, {}, NaN]) {
        assert.strictEqual(archive.findLineById(r.entries, bad), null,
            `id 入参 ${JSON.stringify(bad)} 应被拒`);
    }
});

// ---------------------------------------------------------------------------
// T12：正文关键词搜索
// ---------------------------------------------------------------------------

test('搜索命中行号与片段,大小写不敏感', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: '{"q":"Hello World"}' }),
        REC(2, { requestBody: '{"q":"无关"}' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'hello', { side: 'both' });
    assert.strictEqual(r.hits.length, 1);
    assert.strictEqual(r.hits[0].line, 1);
    assert.ok(r.hits[0].snippet.includes('Hello World'));
});

test('搜索可限定侧', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: 'needle', responseBody: 'haystack' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request' });
    assert.strictEqual(r.hits.length, 1);
    assert.strictEqual(r.hits[0].side, 'request');
    const r2 = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'response' });
    assert.strictEqual(r2.hits.length, 0);
});

test('搜索命中片段取前后各 120 字符', async () => {
    const dir = mkDir();
    const body = 'x'.repeat(200) + 'NEEDLE' + 'y'.repeat(200);
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1, { requestBody: body })]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request' });
    assert.strictEqual(r.hits.length, 1);
    const s = r.hits[0].snippet;
    assert.strictEqual(s.length, 120 + 6 + 120);
    assert.ok(s.startsWith('x'.repeat(120)));
    assert.ok(s.endsWith('y'.repeat(120)));
});

test('同一行多处命中只取前 3 处', async () => {
    const dir = mkDir();
    const body = 'needle needle needle needle needle';
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1, { requestBody: body })]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request' });
    assert.strictEqual(r.hits.length, 3, '同一行至多 3 处命中');
    assert.ok(r.hits.every((h) => h.line === 1 && h.side === 'request'));
});

test('四侧各自可搜,缺失的侧不影响其他侧', async () => {
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    await writeCapture(dir, name, [
        REC(1, {
            requestBody: 'rq-NEEDLE', upstreamRequestBody: 'uq-NEEDLE',
            responseBody: 'rs-NEEDLE', clientResponseBody: 'cr-NEEDLE',
        }),
    ]);
    for (const [side, mark] of [['request', 'rq-'], ['upstreamRequest', 'uq-'],
        ['response', 'rs-'], ['clientResponse', 'cr-']]) {
        const r = await archive.searchArchive(dir, name, 'needle', { side });
        assert.strictEqual(r.hits.length, 1, `${side} 侧应命中`);
        assert.strictEqual(r.hits[0].side, side);
        assert.ok(r.hits[0].snippet.includes(mark));
    }
    // 记录里没有 clientResponseBody（直连未改写场景该字段不存在）→ 该侧无命中,其它侧照常
    await writeCapture(dir, name, [REC(1, { requestBody: 'rq-NEEDLE' })]);
    const r2 = await archive.searchArchive(dir, name, 'needle', { side: 'both' });
    assert.strictEqual(r2.hits.length, 1);
    assert.strictEqual(r2.hits[0].side, 'request');
});

test('命中条目上限 200,超出置 truncated', async () => {
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 250; i++) records.push(REC(i, { requestBody: 'needle' }));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request' });
    assert.strictEqual(r.hits.length, 200);
    assert.strictEqual(r.truncated, true);
    assert.strictEqual(r.total, 200, 'total = 本次返回的命中条目数（早停口径）');
});

test('达上限即早停：不再扫描后面的记录', async () => {
    // 早停是"满命中场景不必解压完整个大文件"的保证：命中条目到上限就停流。
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 400; i++) records.push(REC(i, { requestBody: 'needle' }));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request' });
    assert.strictEqual(r.hits.length, 200);
    assert.strictEqual(r.truncated, true);
    // 早停 → 最后一条命中不可能来自文件末尾（第 400 条记录之后还有内容）
    assert.ok(r.hits[r.hits.length - 1].line < 400, '早停后不应扫到文件末尾');
});

test('命中数未超上限时不置 truncated', async () => {
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 3; i++) records.push(REC(i, { requestBody: 'needle' }));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request' });
    assert.strictEqual(r.hits.length, 3);
    assert.strictEqual(r.truncated, false);
    assert.strictEqual(r.total, 3);
});

test('limit 可调小返回条数,但不得越过硬上限 200', async () => {
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 250; i++) records.push(REC(i, { requestBody: 'needle' }));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle',
        { side: 'request', limit: 10 });
    assert.strictEqual(r.hits.length, 10);
    assert.strictEqual(r.truncated, true);
    const r2 = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle',
        { side: 'request', limit: 9999 });
    assert.strictEqual(r2.hits.length, 200, '硬上限 200 不得被 limit 越过');
});

test('side 缺省/非法值均回落 both', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: 'rq-NEEDLE', responseBody: 'rs-NEEDLE' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', {});
    assert.strictEqual(r.hits.length, 2);
    const r2 = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: '乱填' });
    assert.strictEqual(r2.hits.length, 2);
});

test('空关键词不命中任何记录', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1, { requestBody: 'needle' })]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', '', { side: 'both' });
    assert.deepStrictEqual(r, {
        hits: [], total: 0, truncated: false, badLines: 0, badBodies: 0, scannedLines: 0,
    });
});

test('空关键词也先校验文件（不存在则抛错,不静默返回空）', async () => {
    const dir = mkDir();
    await assert.rejects(
        () => archive.searchArchive(dir, 'capture-20261206-009.zst', '', { side: 'both' }),
        /ENOENT/,
    );
});

test('首尾有意义的空白不被吃掉（按原始 q 检索）', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1, { requestBody: 'ab cd' })]);
    // 关键词 ' cd'（带前导空格）应命中；被 trim 掉就会漏
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', ' cd', { side: 'request' });
    assert.strictEqual(r.hits.length, 1, '首尾空白是有意义的检索内容,不得被 trim 掉');
});

test('搜索不做整行 JSON.parse:只单独取 body 字段', async () => {
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 20; i++) records.push(REC(i, { requestBody: `body-${i} needle` }));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    const origParse = JSON.parse;
    let wholeLine = 0;
    let literalParse = 0;
    JSON.parse = function (text, ...rest) {
        // 只取 body 字面量时,解析文本就是那段正文（"body-N needle"）；
        // 整行 parse 的文本里必然**带 body 正文**（判正文而不是判 body 键：
        // 判键会漏掉"正文被摘空、只留结构"的那种 parse）。
        if (typeof text === 'string' && text.startsWith('"body-')) literalParse += 1;
        else if (typeof text === 'string' && text.includes('body-')) wholeLine += 1;
        return origParse.call(JSON, text, ...rest);
    };
    let r;
    try {
        // 关键词**能命中** → 走的是真实命中路径(不是空转),断言才有意义
        r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request' });
    } finally {
        JSON.parse = origParse;
    }
    assert.strictEqual(r.hits.length, 20, '应真的命中 20 条');
    assert.ok(literalParse > 0, '应确实解析过 body 字面量');
    assert.strictEqual(wholeLine, 0, '搜索不得把 body 正文连同整行一起 JSON.parse');
});

test('搜索分片让出事件循环, 不得整体阻塞', async () => {
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 1000; i++) records.push(REC(i, { requestBody: 'x'.repeat(50) }));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    const origImmediate = globalThis.setImmediate;
    let yields = 0;
    globalThis.setImmediate = function (fn, ...args) {
        yields += 1;
        return origImmediate(fn, ...args);
    };
    let r;
    try {
        r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'both' });
    } finally {
        globalThis.setImmediate = origImmediate;
    }
    assert.strictEqual(r.hits.length, 0);
    assert.ok(yields >= 4, `每 200 行让出一次 → 1000 行至少 4 次, 实得 ${yields}`);
});

test('搜索不缓存结果: 每次都重新扫盘', async () => {
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    await writeCapture(dir, name, [REC(1, { requestBody: 'needle' })]);
    const reads = await withReadCount(async () => {
        const a = await archive.searchArchive(dir, name, 'needle', { side: 'both' });
        const b = await archive.searchArchive(dir, name, 'needle', { side: 'both' });
        assert.strictEqual(a.hits.length, 1);
        assert.strictEqual(b.hits.length, 1);
    });
    assert.strictEqual(reads, 2, '两次搜索应各自读盘一次（不得缓存搜索结果）');
});

test('搜索行号口径与归档索引一致（空行占号）', async () => {
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    await writeRaw(dir, name,
        JSON.stringify(REC(1)) + '\n\n' + JSON.stringify(REC(2, { requestBody: 'needle' })) + '\n');
    const r = await archive.searchArchive(dir, name, 'needle', { side: 'both' });
    assert.deepStrictEqual(r.hits.map((h) => h.line), [3]);
    const idx = await archive.openArchive(dir, name, {});
    assert.deepStrictEqual(idx.entries.map((e) => e.line), [1, 3]);
});

test('搜索非法文件名抛错, 文件不存在抛错', async () => {
    const dir = mkDir();
    fs.writeFileSync(path.join(dir, 'secret.zst'), 'x');
    await assert.rejects(() => archive.searchArchive(dir, '../secret.zst', 'x', {}), /抓包文件名/);
    await assert.rejects(() => archive.searchArchive(dir, 'secret.zst', 'x', {}), /抓包文件名/);
    await assert.rejects(() => archive.searchArchive(dir, 'capture-20261206-009.zst', 'x', {}), /ENOENT/);
});

test('搜索目录不存在时抛错且不建目录（只读侧）', async () => {
    const dir = path.join(mkDir(), 'never-created');
    await assert.rejects(() => archive.searchArchive(dir, 'capture-20261206-001.zst', 'x', {}));
    assert.strictEqual(fs.existsSync(dir), false, '只读侧绝不 mkdir');
});

test('搜索损坏的抓包文件抛错（不得静默返回空结果）', async () => {
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    await writeCapture(dir, name, [REC(1, { requestBody: 'needle' })]);
    const full = fs.readFileSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name), full.subarray(0, full.length - 4));
    await assert.rejects(() => archive.searchArchive(dir, name, 'needle', { side: 'both' }), /不可读/);
});

test('搜索未收尾的抓包文件（0 字节）抛错', async () => {
    // 压缩器从不 flush → 未收尾文件在盘上是 0 字节（spec §7.2）
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    fs.writeFileSync(path.join(dir, name), '');
    await assert.rejects(() => archive.searchArchive(dir, name, 'needle', { side: 'both' }), /不可读/);
});

test('搜索按解码后的正文匹配（含转义与引号的 body）', async () => {
    const dir = mkDir();
    // 落盘后 body 是 JSON 字符串：引号被转义、反斜杠被转义
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: 'say "hi"\nbye\\end' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'say "hi"', { side: 'request' });
    assert.strictEqual(r.hits.length, 1, '关键词含引号时按解码后的正文匹配');
    assert.ok(r.hits[0].snippet.includes('say "hi"'));
    const r2 = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'hi', { side: 'request' });
    assert.strictEqual(r2.hits.length, 1);
    const r3 = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'bye\\end', { side: 'request' });
    assert.strictEqual(r3.hits.length, 1, '关键词含反斜杠时按解码后的正文匹配');
});

test('同行多侧:每侧各取前 3 处（请求侧命中不盖掉响应侧）', async () => {
    // 上限按「行 + 侧」各计:请求侧 3 处不应吃掉响应侧的命中
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: 'n n n', responseBody: 'n' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'n', { side: 'both' });
    assert.strictEqual(r.hits.length, 4, '请求侧 3 处 + 响应侧 1 处');
    assert.strictEqual(r.hits.filter((h) => h.side === 'request').length, 3);
    assert.strictEqual(r.hits.filter((h) => h.side === 'response').length, 1, '响应侧的命中不得被请求侧挤掉');
});

test('粗筛前提:body 含中文/emoji 搜得到（落盘形态与写盘方一致）', async () => {
    // 粗筛在**原始行文本**上做 → 前提是落盘形态与写盘方一致。
    // 这里锁住该前提:中文/emoji 落盘后原样出现,故能搜到。
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: '前缀 中文内容 后缀' }),
        REC(2, { requestBody: 'emoji 😀 在这里' }),
    ]);
    const zh = await archive.searchArchive(dir, 'capture-20261206-001.zst', '中文内容', { side: 'request' });
    assert.strictEqual(zh.hits.length, 1, 'body 含中文必须搜得到');
    assert.strictEqual(zh.hits[0].line, 1);
    const emo = await archive.searchArchive(dir, 'capture-20261206-001.zst', '😀', { side: 'request' });
    assert.strictEqual(emo.hits.length, 1, 'body 含 emoji 必须搜得到');
    assert.strictEqual(emo.hits[0].line, 2);
});

test('粗筛前提:body 含 / 搜得到', async () => {
    // JSON 不转义正斜杠 → 落盘后原样出现
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: '路径 /v1/chat/completions 命中' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', '/v1/chat', { side: 'request' });
    assert.strictEqual(r.hits.length, 1, 'body 含 / 必须搜得到');
});

test('粗筛与写盘方的转义偏好无关:body 被 \\uXXXX 转义后仍搜得到', async () => {
    // 粗筛在**原始行文本**上做 → 若它只认字面量,写盘方一改成 ensureAscii
    // （非 ASCII 写成 \uXXXX）就会**静默返回 0 命中**。
    // 这里锁住该性质:落盘形态是 \uXXXX 转义时,搜索照样命中。
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    // 手写一行:body 的非 ASCII 被转义成 \uXXXX（ensureAscii 的形态）
    const line = '{"v":1,"id":1,"method":"POST","path":"/p1",'
        + '"requestBody":"\\u4e2d\\u6587\\u5185\\u5bb9","responseBody":"ok"}';
    await writeRaw(dir, name, line + '\n');
    const r = await archive.searchArchive(dir, name, '中文内容', { side: 'request' });
    assert.strictEqual(r.hits.length, 1, '\\uXXXX 转义的 body 必须搜得到（粗筛不得漏报）');
    assert.strictEqual(r.hits[0].line, 1);
});

test('粗筛与写盘方的转义偏好无关:关键词大小写不同也搜得到', async () => {
    // body 落盘成 A（\\u0041），关键词用小写 ab → 大小写不敏感必须命中
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    await writeRaw(dir, name,
        '{"v":1,"id":1,"method":"POST","path":"/p1","requestBody":"\\u0041\\u0042"}\n');
    for (const q of ['AB', 'ab', 'Ab']) {
        const r = await archive.searchArchive(dir, name, q, { side: 'request' });
        assert.strictEqual(r.hits.length, 1, `关键词 ${q} 必须命中（\\uXXXX 形态下大小写不等价）`);
    }
});

test('粗筛不漏报:随机 body/关键词下搜索结果与逐条解码一致', async () => {
    // 粗筛（行级 + 侧级）是"只在原文上猜"的优化 → 必须证明它**只多不漏**。
    // 随机生成 body 与关键词,对同一批记录比较:
    //   期望 = 逐条 JSON.parse 后用同样的大小写不敏感规则匹配;
    //   实际 = searchArchive 的命中条数与行号。
    let seed = 20261208;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000;
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const CHARS = ['a', 'b', 'Z', '中', '😀', ' ', '/', '"', '\\', '\n', '\t', 'é', '1'];
    const mkBody = (n) => {
        let s = '';
        for (let i = 0; i < n; i++) s += pick(CHARS);
        return s;
    };
    const dir = mkDir();
    const bodies = [];
    const records = [];
    for (let i = 0; i < 12; i++) {
        const body = mkBody(1 + Math.floor(rnd() * 8));
        const resp = mkBody(1 + Math.floor(rnd() * 6));
        bodies.push(body, resp);
        records.push(REC(i + 1, { requestBody: body, responseBody: resp }));
    }
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    const terms = [];
    for (let i = 0; i < 25; i++) {
        const b = pick(bodies);
        const at = Math.floor(rnd() * b.length);
        terms.push(b.slice(at, at + 1 + Math.floor(rnd() * 3)));
        // 再叠一层大小写变体:body 里的 'Z' 与关键词里的 'z' 在大小写不敏感下必须等价
        if (i % 2 === 0) {
            const t = pick(bodies).slice(0, 2);
            if (t) terms.push(rnd() < 0.5 ? t.toUpperCase() : t.toLowerCase());
        }
    }
    // 期望值:逐条**解码后**匹配(与实现同一条正则、同一条 per-line 上限),
    // 差别只在"是否先在原始行文本上粗筛" → 粗筛只允许多命中,不许漏命中。
    const countHits = (term, field) => {
        const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        let n = 0;
        for (const rec of records) {
            const body = String(rec[field]);
            re.lastIndex = 0;
            let m, c = 0;
            while (c < 3 && (m = re.exec(body)) !== null) c += 1;   // 同行本侧至多 3 处
            n += c;
        }
        return n;
    };
    for (const term of terms) {
        if (!term) continue;
        for (const [side, field] of [['request', 'requestBody'], ['response', 'responseBody']]) {
            const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', term, { side });
            assert.strictEqual(r.hits.length, countHits(term, field),
                `关键词 ${JSON.stringify(term)} 在 ${side} 侧的命中数与逐条解码不一致（粗筛漏报）`);
        }
    }
});

test('关键词只出现在元数据里 → 0 命中（不得被元数据带偏）', async () => {
    // 元数据里有 content-type / captureFile 等;搜索只看正文,不得把元数据当命中
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: 'no keyword here' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'application/json', { side: 'both' });
    assert.strictEqual(r.hits.length, 0, '元数据里的 content-type 不得算命中');
    const r2 = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'capture-20261206-001', { side: 'both' });
    assert.strictEqual(r2.hits.length, 0, '元数据里的 captureFile 不得算命中');
});

test('坏记录计数 badLines（不得静默当作无命中）', async () => {
    const dir = mkDir();
    // 一行正常 + 一行 body 字面量非法（截断）
    await writeRaw(dir, 'capture-20261206-001.zst',
        JSON.stringify(REC(1, { requestBody: 'needle' })) + '\n'
        + '{"v":1,"id":2,"requestBody":"broken\\' + '\n');
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request' });
    assert.ok(r.badLines >= 1, '坏记录必须被计数,不得静默当作无命中');
});

test('limit 非法值(0/负数/小数/非数字)回落默认 200', async () => {
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 250; i++) records.push(REC(i, { requestBody: 'needle' }));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    for (const bad of [0, -5, 10.5, 'abc', null, undefined, NaN]) {
        const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request', limit: bad });
        assert.strictEqual(r.hits.length, 200, `limit=${String(bad)} 应回落默认 200`);
    }
});

test('body 内含形似字段名的内容不得干扰取字段', async () => {
    const dir = mkDir();
    // requestBody 的内容里带一个形似键名的片段：不得被当成真的字段边界
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: '{"a":"x","requestBody":"decoy"}', responseBody: 'real-NEEDLE' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'both' });
    assert.strictEqual(r.hits.length, 1);
    assert.strictEqual(r.hits[0].side, 'response');
    const r2 = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'decoy', { side: 'request' });
    assert.strictEqual(r2.hits.length, 1, '正文里的 decoy 仍能搜到');
});

test('关键词按字面量匹配（正则元字符不得当模式）', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: 'a.b and axb' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'a.b', { side: 'request' });
    assert.strictEqual(r.hits.length, 1, 'a.b 不得匹配 axb');
    assert.ok(r.hits[0].snippet.includes('a.b'));
    const r2 = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'a(b', { side: 'request' });
    assert.strictEqual(r2.hits.length, 0);
});

test('生产字段序（字节数在元数据段）下搜索同样可用', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: 'rq-NEEDLE', responseBody: 'rs-NEEDLE' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'both' });
    assert.strictEqual(r.hits.length, 2);
    assert.deepStrictEqual(r.hits.map((h) => h.side).sort(), ['request', 'response']);
});

test('达上限即早停：扫过的行数远少于文件总行数（删掉早停必须变红）', async () => {
    // 早停的可观测证据是"扫过的行数"：命中到上限就停流，不必解压完整个大文件。
    // 只断言"最后一条命中行 < 400"区分不了早停（不早停时也一样成立）→ 必须断言行数。
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 400; i++) records.push(REC(i, { requestBody: 'needle' }));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request' });
    assert.strictEqual(r.hits.length, 200, '命中数恰好等于上限');
    assert.strictEqual(r.truncated, true);
    assert.ok(r.scannedLines < 400, `早停后不该扫完整个文件, 实扫 ${r.scannedLines} 行`);
    assert.ok(r.scannedLines <= 205, `早停后应只扫到命中上限附近, 实扫 ${r.scannedLines} 行`);
    assert.ok(r.hits[r.hits.length - 1].line < 400, '早停后不应扫到文件末尾');
});

test('恰好命中上限条且自然读完 → 不置 truncated（未截断不得误报截断）', async () => {
    // 口径与扫描器一致（capture-archive.js 的截断约定）：恰好填满上限、且后面没有更多行
    // → 循环自然结束 → truncated 保持 false。"恰好 200 条"不等于"被截断"。
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 200; i++) records.push(REC(i, { requestBody: 'needle' }));
    await writeCapture(dir, 'capture-20261206-001.zst', records);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request' });
    assert.strictEqual(r.hits.length, 200);
    assert.strictEqual(r.truncated, false, '恰好命中上限但自然读完 → 未截断');
    assert.strictEqual(r.scannedLines, 200, '应把整份文件扫完');
});

test('粗筛无前缀歧义：连续反斜杠关键词不得指数回溯', async () => {
    // 关键词里连续反斜杠 + 整段失配（尾部放一个正文里不可能出现的 'Z'）=
    // 粗筛正则的最坏回溯形态。候选集一旦出现前缀歧义（单个反斜杠 vs 双反斜杠），
    // 就会退化成 (a|aa)* 型指数回溯：一次粗筛能拖到秒级（spec §7.2 要求线性）。
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    const mkCase = async (n) => {
        const d = mkDir();
        await writeCapture(d, name, [REC(1, { requestBody: '\\'.repeat(n) })]);
        const t0 = process.hrtime.bigint();
        const r = await archive.searchArchive(d, name, '\\'.repeat(n) + 'ZZZ', { side: 'request' });
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        return { ms, hits: r.hits.length };
    };
    const small = await mkCase(10);
    const big = await mkCase(22);
    assert.strictEqual(big.hits, 0, '关键词尾部不存在 → 不得命中');
    assert.ok(big.ms < 2000, `22 个连续反斜杠的粗筛耗时 ${big.ms.toFixed(1)}ms, 不得是秒级`);
    assert.ok(big.ms < small.ms * 10 + 200,
        `耗时不得随反斜杠个数指数增长: 10 个 ${small.ms.toFixed(1)}ms → 22 个 ${big.ms.toFixed(1)}ms`);
});

test('坏行口径与扫描器同源：扫描器认作有效的行，搜索也得认（且不漏命中）', async () => {
    // 生产字段序（字节数在元数据段）下，扫描器的快路径会成功 →
    // 即使尾部被截断，那一行仍是**有效记录**（扫描器把它索引进列表）。
    // 搜索若按"行首尾必须是 {...}"判坏行，就会与扫描器打架（一个算有效一个算坏），
    // 且那行里的命中取不到（漏报）。
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    const rec = JSON.stringify(REC(2));
    const cut = rec.indexOf('"responseBody"');
    const broken = rec.slice(0, cut) + '"responseBody":"needle-in-truncated';   // 行在 body 里被截断
    await writeRaw(dir, name, JSON.stringify(REC(1)) + '\n' + broken + '\n');
    const idx = await archive.openArchive(dir, name, {});
    assert.strictEqual(idx.entries.length, 2, '扫描器: 该行有效 → 进索引');
    assert.strictEqual(idx.badLines, 0, '扫描器: 该行不是坏行');
    const r = await archive.searchArchive(dir, name, 'needle-in-truncated', { side: 'response' });
    assert.strictEqual(r.badLines, 0, '搜索: 坏行口径必须与扫描器一致');
    assert.strictEqual(r.badBodies, 1, 'body 级问题单独计数, 不混进坏行');
    assert.strictEqual(r.hits.length, 1, '扫描器认作有效的行里的命中不能漏');
    assert.strictEqual(r.hits[0].line, 2);
});

test('坏行口径与扫描器同源：同一文件的坏行数两处一致', async () => {
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    const raw = [
        JSON.stringify(REC(1)),
        '{"v":1,"id":2,"requestBody":"truncated',     // 坏行：快路径不成立 + 整行不是合法 JSON
        JSON.stringify(REC(3)),
        '',                                            // 空行：两处都不算坏行
    ].join('\n') + '\n';
    await writeRaw(dir, name, raw);
    const idx = await archive.openArchive(dir, name, {});
    const r = await archive.searchArchive(dir, name, 'needle', { side: 'both' });
    assert.strictEqual(r.badLines, idx.badLines, '两处坏行口径必须一致（不得打架）');
    assert.strictEqual(r.badLines, 1);
});

test('坏行口径与扫描器同源：随机损坏的行下两处计数一致（差分验证）', async () => {
    // 差分验证：同一份语料，扫描器（openArchive）与搜索（searchArchive）判的坏行数必须一致。
    // 语料 = 合法记录 + 随机损坏（截断 / 删字 / 插引号 / 插非法转义），两种字段序都跑。
    let seed = 20261208;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000;
    const dir = mkDir();
    const name = 'capture-20261206-001.zst';
    const lines = [];
    for (const mk of [REC, REC_LEGACY]) {
        for (let i = 1; i <= 40; i++) {
            const good = JSON.stringify(mk(i, { requestBody: 'body-"x"\\y', responseBody: 'resp' }));
            lines.push(good);
            const at = Math.floor(rnd() * good.length);
            const k = Math.floor(rnd() * 4);
            if (k === 0) lines.push(good.slice(0, at));                                  // 截断
            else if (k === 1) lines.push(good.slice(0, at) + good.slice(at + 1));         // 删字
            else if (k === 2) lines.push(good.slice(0, at) + '"' + good.slice(at));       // 插引号
            else lines.push(good.slice(0, at) + '\\q' + good.slice(at));                 // 插非法转义
        }
    }
    await writeRaw(dir, name, lines.join('\n') + '\n');
    const idx = await archive.openArchive(dir, name, {});
    const r = await archive.searchArchive(dir, name, 'body', { side: 'both' });
    assert.strictEqual(r.badLines, idx.badLines,
        `两处坏行数必须一致（扫描器 ${idx.badLines} vs 搜索 ${r.badLines}）`);
    // 更强的一条：命中所在行必须都是扫描器认作有效的行（不得从坏行里取命中）
    const validLines = new Set(idx.entries.map((e) => e.line));
    for (const h of r.hits) {
        assert.ok(validLines.has(h.line), `第 ${h.line} 行扫描器判为坏行，搜索却从中取了命中`);
    }
});


// 快路径切点口径的差分护栏：扫描器的 findBodyCut 与「复用已扫 body 键位置」的
// bodyCutFromPositions 必须给出**同一个**切点。
// 不一致的后果：快路径判定漂移 → 同一行「列表里算有效、搜索里算坏」，
// 或反之（16edde1 修过一次的正是这类口径打架）。
test('快路径切点:两个实现口径必须一致（随机差分）', () => {
    const { findBodyCut, bodyCutFromPositions, findAllBodyKeyPositions } = archive.__test;
    // 递归造随机的行：含各种 body 键、嵌套同名键、空白差异
    const rnd = (depth) => {
        const r = Math.random();
        if (depth > 2 || r < 0.5) return [1, 's', true, null][Math.floor(Math.random() * 4)];
        if (r < 0.75) return Array.from({ length: Math.floor(Math.random() * 3) }, () => rnd(depth + 1));
        const o = {};
        for (const k of ['a', 'requestBody', 'responseBody', 'clientResponseBody', 'upstreamRequestBody']) {
            if (Math.random() < 0.6) o[k] = rnd(depth + 1);
        }
        return o;
    };
    let diff = 0;
    for (let i = 0; i < 5000; i++) {
        let txt = JSON.stringify(rnd(0));
        if (Math.random() < 0.3) txt = txt.replace(/,"/g, ', "');   // 键前加空白
        const a = findBodyCut(txt);
        const b = bodyCutFromPositions(txt, findAllBodyKeyPositions(txt));
        if (a !== b) {
            diff += 1;
            if (diff <= 3) assert.fail(`切点口径不一致：findBodyCut=${a} bodyCutFromPositions=${b}\n  行：${txt.slice(0, 200)}`);
        }
    }
    assert.strictEqual(diff, 0, '两个实现的切点口径必须完全一致');
});
