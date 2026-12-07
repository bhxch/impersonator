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

// 落盘形态一：header 数组在字节数之前（非规范序 → 扫描器必须回退整行 parse）
const REC = (i, over = {}) => Object.assign({
    v: 1, t: `2026-12-06T00:00:0${i}.000Z`, id: i, method: 'POST', path: `/p${i}`,
    endpoint: '/e', backend: 'b', modelRequested: 'm1', modelFinal: 'm2',
    status: 200, protocolConverted: false, stream: false, durationMs: 10,
    requestHeaders: ['content-type', 'application/json'], responseHeaders: ['content-type', 'text/event-stream'],
    requestBodyTruncated: false, responseBodyTruncated: false,
    requestBody: 'ab', responseBody: 'cde', requestBodyBytes: 2, responseBodyBytes: 3,
    upstreamRequestBodyBytes: 0, captureFile: 'capture-20261206-001.zst',
}, over);

// 落盘形态二：规范序（元数据段 → header 数组 → body）——扫描器走前缀快路径
const REC_CANON = (i, over = {}) => Object.assign({
    v: 1, t: `2026-12-06T00:00:0${i}.000Z`, id: i, method: 'POST', path: `/p${i}`,
    endpoint: '/e', backend: 'b', modelRequested: 'm1', modelFinal: 'm2',
    status: 200, protocolConverted: false, stream: false, durationMs: 10,
    requestBodyTruncated: false, responseBodyTruncated: false,
    requestBodyBytes: 2, responseBodyBytes: 3, upstreamRequestBodyBytes: 0,
    requestHeaders: ['content-type', 'application/json'],
    upstreamRequestHeaders: [], responseHeaders: ['Content-Type', 'text/event-stream'],
    requestBody: 'ab', responseBody: 'cde', captureFile: 'capture-20261206-001.zst',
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
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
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

test('元数据前缀快路径: 规范字段序下只解析行首, 不整行 parse', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC_CANON(1)]);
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

test('非规范字段序回退整行 parse, 结果仍然正确', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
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

test('索引缓存: 文件未变命中缓存, 文件改动后失效', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    const r1 = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    const r2 = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r1.entries.length, 1);
    assert.strictEqual(r2.entries.length, 1);
    assert.notStrictEqual(r1.entries, r2.entries);   // 返回副本: 调用方改不到缓存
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
    const origParse = JSON.parse;
    let wholeLine = 0;
    JSON.parse = function (text, ...rest) {
        if (typeof text === 'string' && text.includes(',"requestBody":')) wholeLine += 1;
        return origParse.call(JSON, text, ...rest);
    };
    let a, b;
    try {
        [a, b] = await Promise.all([
            archive.openArchive(dir, 'capture-20261206-001.zst', {}),
            archive.openArchive(dir, 'capture-20261206-001.zst', {}),
        ]);
    } finally {
        JSON.parse = origParse;
    }
    assert.strictEqual(a.entries.length, 2);
    assert.strictEqual(b.entries.length, 2);
    assert.strictEqual(wholeLine, 2, '并发请求应共用同一次扫描（不重复扫）');
});

test('maxIndexEntries 超限只索引前 N 条并标 truncated', async () => {
    const dir = mkDir();
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', { maxIndexEntries: 2 });
    assert.strictEqual(r.entries.length, 2);
    assert.strictEqual(r.truncated, true);
    assert.strictEqual(r.total, 2);
});

test('扫描分片让出事件循环, 不得整体阻塞', async () => {
    const dir = mkDir();
    const records = [];
    for (let i = 1; i <= 1000; i++) records.push(REC_CANON(i));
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
