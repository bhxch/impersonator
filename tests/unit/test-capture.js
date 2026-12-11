const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('node:zlib');
const capture = require('../../src/capture');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('目录探测', () => {
    it('目录探测: 专属目录直接用, 共享父目录加 impersonator 子目录', () => {
        const a = capture.resolveCaptureDir(path.join(tmp, 'impersonator'));   // 自动创建, 0700
        assert.equal(a.dir, path.join(tmp, 'impersonator'));
        const b = capture.resolveCaptureDir(path.join(tmp, 'other'));          // → other/impersonator
        assert.equal(b.dir, path.join(tmp, 'other', 'impersonator'));
        assert.equal((fs.statSync(b.dir).mode & 0o777), 0o700);
    });
    it('不可创建路径返回 error 而不抛', () => {
        const r = capture.resolveCaptureDir('/proc/nope/deeper');
        assert.ok(r.error);
    });
    it('resolveCaptureDirPath: 纯路径解析, 不建目录(只读侧用)', () => {
        const missing = path.join(os.tmpdir(), 'does-not-exist-xyz');
        const p = capture.resolveCaptureDirPath(path.join(missing, 'impersonator'));
        assert.equal(p, path.join(missing, 'impersonator'));      // 末段 impersonator → 直接用
        assert.equal(capture.resolveCaptureDirPath(path.join(missing, 'other')),
            path.join(missing, 'other', 'impersonator'));         // 共享父目录 → 追加子目录
        assert.equal(fs.existsSync(missing), false);               // 纯解析: 零 IO 副作用
    });
});

describe('header 掩码', () => {
    it('maskHeaders: 凭据类头掩码保序, 其余原样', () => {
        const out = capture.maskHeaders(['authorization','Bearer sk-secret-abcdef123456',
            'content-type','application/json','x-api-key','sk-xyz-longsecret99']);
        assert.ok(/^Bearer sk-s\.\.\.3456$/.test(out[1]));   // 掩码形态: 前缀 + 前4 + ... + 后4
        assert.ok(!JSON.stringify(out).includes('sk-secret-abcdef123456'));
        assert.ok(!JSON.stringify(out).includes('sk-xyz-longsecret99'));
        assert.equal(out[2], 'content-type'); assert.equal(out[3], 'application/json');
        assert.equal(out.length, 6);                          // 扁平数组保序不丢键值
    });

    it('掩码键名大小写不敏感: Authorization/X-API-KEY/COOKIE 大写变体均掩码', () => {
        const out = capture.maskHeaders(['Authorization', 'Bearer sk-secret-abcdef123456',
            'X-API-KEY', 'sk-xyz-longsecret99', 'COOKIE', 'sid=TOPSECRET-987654']);
        assert.equal(out[1], 'Bearer sk-s...3456');
        assert.equal(out[3], 'sk-x...et99');
        assert.equal(out[5], 'sid=...7654');
        assert.ok(!JSON.stringify(out).includes('TOPSECRET'), '大写变体键不得漏掩');
    });

    it('值剥 Bearer 后为空 → 带前缀兜底 Bearer ***; 奇长扁平数组末尾孤儿项原样透传', () => {
        const out = capture.maskHeaders(['authorization', 'Bearer ', 'orphan-key']);
        assert.equal(out[1], 'Bearer ***');                   // 观感一致: 不裸 ***
        assert.equal(out[2], 'orphan-key');                   // 孤儿项位于偶数位(键位), 原样透传
        assert.equal(out.length, 3);                          // 保长度
        const bare = capture.maskHeaders(['cookie', ' ']);    // 纯空白值同样兜底
        assert.equal(bare[1], '***');
    });
});

describe('文件名', () => {
    it('fileDateOf/makeName', () => {
        assert.equal(capture.fileDateOf('capture-20261205-002.zst'), '20261205');
        assert.equal(capture.fileDateOf('impersonator.env'), null);
        assert.equal(capture.makeName('20261205', 2), 'capture-20261205-002.zst');
    });
    it('fileDateOf: 序号超过三位仍解析日期段(既有缺陷: 序号≥1000 曾被漏掉)', () => {
        assert.equal(capture.fileDateOf('capture-20261206-1000.zst'), '20261206');
        assert.equal(capture.fileDateOf('capture-20261206-001.zst'), '20261206');
        assert.equal(capture.fileDateOf('nope.txt'), null);
    });
});

describe('抓包状态机', () => {
    it('createState 初始态(状态机 + 写盘链)', () => {
        const s = capture.createState();
        assert.equal(s.enabled, false);
        assert.equal(s.expiresAt, 0);
        assert.equal(s.timer, null);
        assert.deepEqual(s.mem, []);
        assert.equal(s.memBytes, 0);
        assert.equal(s.lastStreamAt, 0);
        assert.equal(s.lastSeq, 0);
        assert.equal(s.activeRequests, 0);
        // 写盘链初始态:未开文件 / 空队列 / 目录未探测
        assert.equal(s.files, null);
        assert.ok(s.queue instanceof Promise);
        assert.equal(s.pending, 0);
        assert.equal(s.warnedFull, false);
        assert.equal(s.dirResolved, null);
        assert.equal(s.dirError, null);
    });

    it('enable: durationMin=10080(一周分钟数)接受, expiresAt 为分钟毫秒映射', () => {
        const s = capture.createState();
        const before = Date.now();
        const r = capture.enable(s, 10080);
        assert.ok(!r.error);
        assert.equal(s.enabled, true);
        assert.ok(s.expiresAt >= before + 10080 * 60000);          // 分钟→毫秒
        assert.ok(s.timer);
        capture.disable(s);
        assert.equal(s.enabled, false);                            // 手动停: 清计时器归零
        assert.equal(s.expiresAt, 0);
        assert.equal(s.timer, null);
    });

    it('enable/extend: 非正整数(0/-1/x/1.5/null) → error 且状态不动', () => {
        for (const bad of [0, -1, 'x', 1.5, null]) {
            const s = capture.createState();
            assert.ok(capture.enable(s, bad).error, `enable(${JSON.stringify(bad)})`);
            assert.equal(s.enabled, false);
            assert.equal(s.expiresAt, 0);
            assert.ok(capture.extend(s, bad).error);
            assert.equal(s.timer, null);
        }
    });

    it('enable: 运行时无 zstd 支持 → 明确中文错误（不抛 TypeError）', () => {
        // 项目声明的运行时（Node ≥ 22.15 / Bun）恒有 zstd；但万一跑在更老的运行时上，
        // 开启抓包必须给明确错误，而不是等到写盘时抛 TypeError。
        const zlib = require('zlib');
        const orig = zlib.createZstdCompress;
        delete zlib.createZstdCompress;
        try {
            const s = capture.createState();
            const r = capture.enable(s, 5);
            assert.ok(r.error, '无 zstd 支持时 enable 应给错误');
            assert.match(r.error, /zstd/);
            assert.equal(s.enabled, false, '不得进入已开启态');
            assert.equal(s.expiresAt, 0);
        } finally {
            zlib.createZstdCompress = orig;
        }
        // 恢复后仍可正常开启
        const s2 = capture.createState();
        assert.ok(!capture.enable(s2, 5).error);
        capture.disable(s2);
    });

    it('enable/extend: durationMin 缺席 → 缺省 15 分钟（显式非法值仍 400）', () => {
        const s = capture.createState();
        const before = Date.now();
        const r = capture.enable(s, undefined);
        assert.ok(!r.error);
        assert.equal(r.durationMin, 15);                             // 回传生效值供审计日志
        assert.equal(s.enabled, true);
        assert.ok(s.expiresAt >= before + 15 * 60000);
        assert.ok(s.expiresAt <= Date.now() + 15 * 60000);
        capture.disable(s);
        // 续期同理：缺席 → 15 分钟
        const s2 = capture.createState();
        capture.enable(s2, 5);
        const r2 = capture.extend(s2, undefined);
        assert.ok(!r2.error);
        assert.equal(r2.durationMin, 15);
        assert.ok(s2.expiresAt > Date.now() + 14 * 60000);
        capture.disable(s2);
    });

    it('checkExpiry 假计时: 未到期不动; 改过期时刻后自动停并打审计', () => {
        const s = capture.createState();
        capture.enable(s, 5);
        capture.checkExpiry(s);
        assert.equal(s.enabled, true);                             // 未到期: 无操作
        s.expiresAt = Date.now() - 1;                              // 强制视为已到期
        const warns = [];
        const ow = console.warn; console.warn = m => warns.push(String(m));
        try { capture.checkExpiry(s); } finally { console.warn = ow; }
        assert.equal(s.enabled, false);
        assert.equal(s.expiresAt, 0);
        assert.ok(warns.some(w => w.includes('到期自动停止')), warns.join('|'));
    });

    it('到期链路(真实 50ms 定时器): 到期自动 disable + 审计 warn', async () => {
        const s = capture.createState();
        capture.enable(s, 1);
        s.expiresAt = Date.now() + 50;                             // 测试缩短窗口后重挂
        capture.armTimer(s);
        const warns = [];
        const ow = console.warn; console.warn = m => warns.push(String(m));
        try { await new Promise(r => setTimeout(r, 150)); }
        finally { console.warn = ow; }
        assert.equal(s.enabled, false);
        assert.equal(s.timer, null);
        assert.ok(warns.some(w => w.includes('到期自动停止')));
    });

    it('定时器分片: 各时长首段钳 24h 自续链, 不触发 Node 上限钳 1ms 提前到期', () => {
        const a = capture.createState();
        capture.enable(a, 10080);                                  // 7 天 → 7 段 24h 链
        assert.equal(a.timer._idleTimeout, 24 * 60 * 60 * 1000);
        capture.disable(a);
        const b = capture.createState();
        capture.enable(b, 60000);                                  // ≈41.7 天 > setTimeout 上限
        assert.equal(b.timer._idleTimeout, 24 * 60 * 60 * 1000);   // 否则被 Node 钳成 1ms
        capture.disable(b);
    });

    it('extend: 截止时刻重置为 now+时长(不叠加), 计时器重挂', () => {
        const s = capture.createState();
        capture.enable(s, 10);
        const t1 = s.timer;
        const at = Date.now();
        capture.extend(s, 20);
        assert.ok(s.timer !== t1);                                 // 重挂新计时器
        assert.ok(s.expiresAt >= at + 20 * 60000);                 // ≈ now+20min
        assert.ok(s.expiresAt <= Date.now() + 20 * 60000);         // 叠加则会 ≥ +30min
        capture.disable(s);
    });

    it('extend 对未启用状态设防: {error:抓包未运行} 且状态不动', () => {
        const s = capture.createState();
        assert.deepEqual(capture.extend(s, 10), { error: '抓包未运行' });
        assert.equal(s.timer, null);
        assert.equal(s.expiresAt, 0);
    });

    it('pushMem 惰性: 距上次轮询 >30000ms 直接丢弃, 窗口内才入缓冲', () => {
        const s = capture.createState();
        capture.pushMem(s, { v: 1, id: 'cold' });                  // lastStreamAt=0 → 无人订阅
        assert.equal(s.mem.length, 0);
        s.lastStreamAt = Date.now() - 31000;                       // 超 30s 窗口
        capture.pushMem(s, { v: 1, id: 'stale' });
        assert.equal(s.mem.length, 0);
        s.lastStreamAt = Date.now() - 29000;                       // 窗口内
        capture.pushMem(s, { v: 1, id: 'fresh' });
        assert.equal(s.mem.length, 1);
        assert.equal(s.mem[0].seq, 1);
        assert.equal(s.lastSeq, 1);
    });

    it('pushMem 条数界: >64 条丢最旧, seq 连续不回退', () => {
        const s = capture.createState();
        capture.noteStreamPoll(s);
        for (let i = 0; i < 66; i++) capture.pushMem(s, { v: 1, id: `r${i}` });
        assert.equal(s.mem.length, 64);
        assert.equal(s.mem[0].id, 'r2');                           // r0/r1 被丢
        assert.equal(s.mem[63].id, 'r65');
        assert.equal(s.mem[63].seq, 66);
        assert.equal(s.lastSeq, 66);
    });

    it('pushMem 字节界: 单条 ~70MB 两条超 128MB 丢最旧并回退 memBytes', () => {
        const s = capture.createState();
        capture.noteStreamPoll(s);
        const big = 'x'.repeat(70 * 1024 * 1024);
        capture.pushMem(s, { v: 1, id: 'a', requestBody: big });
        assert.equal(s.memBytes, Buffer.byteLength(JSON.stringify(s.mem[0])));
        assert.ok(!JSON.stringify(s.mem[0]).includes('_bytes'), '_bytes 缓存非枚举,不污染序列化');
        capture.pushMem(s, { v: 1, id: 'b', requestBody: big });   // ≈140MB > 128MB → 丢 a
        assert.equal(s.mem.length, 1);
        assert.equal(s.mem[0].id, 'b');
        assert.ok(s.memBytes <= 128 * 1024 * 1024);
        assert.equal(s.memBytes, Buffer.byteLength(JSON.stringify(s.mem[0])));
    });

    it('memMetaSince: seq 过滤 + 仅元数据投影, 绝不含 headers/body', () => {
        const s = capture.createState();
        capture.noteStreamPoll(s);
        capture.pushMem(s, {
            v: 1, t: 'T1', id: 'a', method: 'POST', path: '/p', endpoint: '/e',
            backend: 'b', modelRequested: 'm1', modelFinal: 'm2', status: 200,
            protocolConverted: true, stream: true, durationMs: 5,
            requestHeaders: ['authorization', 'Bearer sk-secret-abcdef123456'],
            requestBody: '{RAW-REQ}', upstreamRequestBody: '{UP-REQ}',
            responseBody: 'SSE-RAW', responseBodyTruncated: false, requestBodyTruncated: false,
        });
        capture.pushMem(s, { v: 1, t: 'T2', id: 'b', method: 'GET', path: '/q', status: 404 });
        const all = capture.memMetaSince(s, 0);
        assert.equal(all.entries.length, 2);
        assert.equal(all.lastSeq, 2);
        const inc = capture.memMetaSince(s, 1);                    // 增量: seq > 1
        assert.equal(inc.entries.length, 1);
        assert.equal(inc.entries[0].id, 'b');
        assert.equal(inc.entries[0].seq, 2);
        const banned = ['requestHeaders', 'upstreamRequestHeaders', 'responseHeaders',
            'requestBody', 'upstreamRequestBody', 'responseBody'];
        for (const e of all.entries) for (const k of banned) assert.ok(!(k in e), k);
        const flat = JSON.stringify(all.entries);
        for (const leak of ['sk-secret-abcdef123456', '{RAW-REQ}', '{UP-REQ}', 'SSE-RAW']) {
            assert.ok(!flat.includes(leak), leak);
        }
        assert.equal(all.entries[0].status, 200);                  // 元数据字段透传
        assert.equal(all.entries[0].durationMs, 5);
    });

    it('memMetaSince: 带 captureFile 的记录投影出该字段（列表页据此给归档深链）', () => {
        const s = capture.createState();
        capture.noteStreamPoll(s);
        capture.pushMem(s, {
            v: 1, t: 'T1', id: 'a', method: 'POST', path: '/p', status: 200,
            captureFile: 'capture-20261211-001.zst',
        });
        capture.pushMem(s, { v: 1, t: 'T2', id: 'b', method: 'GET', path: '/q', status: 200 });
        const all = capture.memMetaSince(s, 0);
        assert.equal(all.entries.length, 2);
        assert.equal(all.entries[0].captureFile, 'capture-20261211-001.zst');
        // 未落盘的记录没有该字段 → 不得凭空补出空串（前端据此决定给不给深链）
        assert.ok(!('captureFile' in all.entries[1]), '未落盘的记录不应带 captureFile 键');
    });

    it('getDetail: 完整记录含 body/headers, 未命中返回 null', () => {
        const s = capture.createState();
        capture.noteStreamPoll(s);
        capture.pushMem(s, { v: 1, id: 'a', requestBody: 'RAW', requestHeaders: ['x', 'y'] });
        assert.equal(capture.getDetail(s, 'a').requestBody, 'RAW');
        assert.deepEqual(capture.getDetail(s, 'a').requestHeaders, ['x', 'y']);
        assert.equal(capture.getDetail(s, 'zzz'), null);
    });

    it('reqInc/reqDec: 在途计数与 0 下限', () => {
        const s = capture.createState();
        capture.reqInc(s); capture.reqInc(s);
        assert.equal(s.activeRequests, 2);
        capture.reqDec(s);
        assert.equal(s.activeRequests, 1);
        capture.reqDec(s); capture.reqDec(s);
        assert.equal(s.activeRequests, 0);                         // 不为负
    });
});

// ---------------------------------------------------------------------------
// 写盘链(Task 6): zstd 压缩落盘 / 有界写队列 / 滚动 / 过期清理
// ---------------------------------------------------------------------------

// 解压 .zst 文件为文本(读流管道收集)
const readZst = (p) => new Promise((resolve, reject) => {
    const chunks = [];
    fs.createReadStream(p)
        .pipe(zlib.createZstdDecompress())
        .on('data', c => chunks.push(c))
        .on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        .on('error', reject);
});

// 解压 .zst 并解析首行记录(归档侧定位: 文件名 + id → 行)
const readFirstRecord = async (dir, name) => {
    const text = await readZst(path.join(dir, name));
    const line = text.split('\n').filter(Boolean)[0];
    return JSON.parse(line);
};

// 轮询等待条件成立(createWriteStream 的 open 是异步的,文件名在盘上有时延)
const until = async (fn, ms = 2000) => {
    const t0 = Date.now();
    while (!fn()) {
        if (Date.now() - t0 > ms) throw new Error(`until 超时: ${fn}`);
        await new Promise(r => setTimeout(r, 5));
    }
};

describe('写盘链', () => {
    const today = capture.dayStr(); // 与落盘命名同一出处,不本地重算(午夜翻日语义一致)

    // 组装带掩码 header 的记录(生产中掩码发生在上游记录组装,测试对齐该形态)
    const mkRecord = (id, tag) => ({
        v: 1, t: 'T1', id, method: 'POST', path: '/v1/chat', endpoint: '/e', backend: 'b',
        requestHeaders: capture.maskHeaders(['authorization', 'Bearer sk-secret-abcdef123456',
            'content-type', 'application/json']),
        responseHeaders: capture.maskHeaders(['set-cookie', 'sid=TOPSECRET-987654', 'x-ok', '1']),
        requestBody: `{"tag":"${tag}"}`,
    });

    it('ingest 落盘: zstd 流成对记录/掩码保效/size 滚动新序号', async () => {
        const s = capture.createState();
        const cfg = { capture: { dir: path.join(tmp, 'pipe'), maxFileSize: 200, keepDays: 7 } };
        capture.enable(s, 1);
        try {
            capture.ingest(s, cfg, mkRecord('a', 'a'.repeat(120)));   // 每条 >200B
            capture.ingest(s, cfg, mkRecord('b', 'b'.repeat(120)));
            capture.ingest(s, cfg, mkRecord('c', 'c'.repeat(120)));
            await capture.closeCurrent(s);                            // 排空写队列再读盘
            const files = fs.readdirSync(s.dirResolved)
                .filter(n => /^capture-.*\.zst$/.test(n)).sort();
            assert.ok(files.includes(`capture-${today}-001.zst`), files.join(','));
            assert.ok(files.includes(`capture-${today}-002.zst`), files.join(','));
            assert.ok(files.includes(`capture-${today}-003.zst`), files.join(','));
            let all = '';
            for (const f of files) {
                const text = await readZst(path.join(s.dirResolved, f));
                const lines = text.split('\n').filter(Boolean);
                assert.equal(lines.length, 1, `${f}: 一文件一记录`);
                const rec = JSON.parse(lines[0]);                     // 每行均可解析
                assert.ok(Array.isArray(rec.requestHeaders));
                assert.ok(Array.isArray(rec.responseHeaders));
                all += text;
            }
            for (const leak of ['sk-secret-abcdef123456', 'TOPSECRET-987654']) {
                assert.ok(!all.includes(leak), `明文凭据泄漏: ${leak}`);
            }
            assert.ok(all.includes('Bearer sk-s...3456'));            // 掩码形态在盘
        } finally { capture.disable(s); }
    });

    it('ingest 回填 captureFile 与各侧字节数字段', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-fields-'));
        const s = capture.createState();
        capture.enable(s, 10);
        s.dirResolved = dir;                                    // 固定目录(跳过目录探测)
        try {
            capture.ingest(s, { capture: { dir, maxFileSize: 0, keepDays: 7 } }, {
                v: 1, t: '2026-12-06T00:00:00.000Z', id: 1, method: 'POST', path: '/x',
                requestBody: 'ab', responseBody: 'cde',
            });
            await capture.closeCurrent(s);                       // 排空写队列再读盘
            const files = fs.readdirSync(dir);
            assert.equal(files.length, 1);
            assert.match(files[0], /^capture-\d{8}-\d{3,}\.zst$/);
            const rec = await readFirstRecord(dir, files[0]);
            assert.equal(rec.captureFile, files[0]);             // 归档页按 (file, id) 定位
            assert.equal(rec.requestBodyBytes, 2);
            assert.equal(rec.responseBodyBytes, 3);
            assert.equal(rec.upstreamRequestBodyBytes, 0);       // 无该侧 body → 0(字段恒存在)
        } finally { capture.disable(s); }
    });

    it('体积预估计入客户端侧 body：转换场景的滚动阈值不再低估', async () => {
        // 转换部署下记录有四侧 body（request / upstreamRequest / response / clientResponse），
        // 客户端侧那一份也是落盘内容的一部分 —— 体积预估漏算它，文件就会超出
        // CAPTURE_MAX_FILE_SIZE 最多一个 CAPTURE_MAX_BODY。
        // 同一组记录跑两遍：只差第二条有没有 clientResponseBody，滚动结论必须不同。
        const MAX_FILE = 1200;
        const run = async (dirTag, withClientBody) => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), dirTag));
            const s = capture.createState();
            capture.enable(s, 10);
            s.dirResolved = dir;                                // 固定目录(跳过目录探测)
            try {
                capture.ingest(s, { capture: { dir, maxFileSize: MAX_FILE, keepDays: 7 } },
                    mkRecord('a', 'a'.repeat(50)));
                const bytesA = s.files.bytes;                    // 首条落盘后的精确字节数
                const rec = mkRecord('b', 'b'.repeat(50));
                if (withClientBody) rec.clientResponseBody = 'c'.repeat(400);
                capture.ingest(s, { capture: { dir, maxFileSize: MAX_FILE, keepDays: 7 } }, rec);
                await capture.closeCurrent(s);                  // 排空写队列再读盘
                const files = fs.readdirSync(dir).filter(n => /^capture-.*\.zst$/.test(n));
                return { count: files.length, bytesA };
            } finally { capture.disable(s); }
        };
        const noCli = await run('cap-est-nocli-', false);
        const withCli = await run('cap-est-cli-', true);
        // 前提自检：首条字节数须落在两条路径的分界区间内（否则断言的前提不成立）
        assert.ok(noCli.bytesA <= 638, `前提：首条字节数 ${noCli.bytesA} 需让无客户端侧的记录不滚动`);
        assert.ok(withCli.bytesA > 238, `前提：首条字节数 ${withCli.bytesA} 需让带客户端侧的记录滚动`);
        assert.equal(noCli.count, 1, '客户端侧无 body 时两条应落在同一文件');
        assert.equal(withCli.count, 2, '客户端侧 body 计入体积后应滚动到新文件');
    });

    it('ingest 回填字节数不改键位（元数据段在 body 之前 → 归档前缀快路径可取）', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-order-'));
        const s = capture.createState();
        capture.enable(s, 10);
        s.dirResolved = dir;
        try {
            // 生产形态：字节数在记录字面量里已位于 body 之前（impersonator.js 的记录字面量）
            capture.ingest(s, { capture: { dir, maxFileSize: 0, keepDays: 7 } }, {
                v: 1, t: 'T1', id: 1, method: 'POST', path: '/x',
                requestBodyBytes: 0, responseBodyBytes: 0, upstreamRequestBodyBytes: 0,
                requestHeaders: [], upstreamRequestHeaders: [], responseHeaders: [],
                requestBody: 'ab', responseBody: 'cde',
            });
            await capture.closeCurrent(s);                       // 排空写队列再读盘
            const files = fs.readdirSync(dir).filter(n => n.endsWith('.zst'));
            assert.equal(files.length, 1);
            const line = (await readZst(path.join(dir, files[0]))).split('\n').filter(Boolean)[0];
            // 键位以字面量首次插入为准：ingest 回填同值不挪位置 → 字节数仍在 body 之前
            assert.ok(line.indexOf('"requestBodyBytes"') < line.indexOf('"requestBody":'),
                '字节数必须落在 body 字段组之前（归档快路径的切点在 body 起点）');
            assert.ok(line.indexOf('"requestBodyBytes"') < line.indexOf('"requestHeaders"'),
                '字节数必须落在 header 数组之前（元数据段）');
            const rec = JSON.parse(line);
            assert.equal(rec.requestBodyBytes, 2);                // 回填的是实际字节数
            assert.equal(rec.responseBodyBytes, 3);
        } finally { capture.disable(s); }
    });

    it('ingest: captureFile 与所在文件一致(同文件多条相同, 滚动后变更)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-file-'));
        const s = capture.createState();
        capture.enable(s, 10);
        s.dirResolved = dir;
        try {
            const cfg = { capture: { dir, maxFileSize: 1e9, keepDays: 7 } };
            capture.ingest(s, cfg, mkRecord('r1', 'A'));
            capture.ingest(s, cfg, mkRecord('r2', 'B'));
            await capture.closeCurrent(s);
            const files = fs.readdirSync(dir).filter(n => n.endsWith('.zst')).sort();
            assert.equal(files.length, 1, '大阈值: 两条同文件');
            const recs = (await readZst(path.join(dir, files[0]))).split('\n').filter(Boolean)
                .map(l => JSON.parse(l));
            assert.equal(recs.length, 2);
            for (const r of recs) assert.equal(r.captureFile, files[0]);   // 同文件 → 同名
        } finally { capture.disable(s); }

        const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-file2-'));
        const s2 = capture.createState();
        capture.enable(s2, 10);
        s2.dirResolved = dir2;
        try {
            const cfg = { capture: { dir: dir2, maxFileSize: 1, keepDays: 7 } };  // 必滚动
            capture.ingest(s2, cfg, mkRecord('r1', 'A'));
            capture.ingest(s2, cfg, mkRecord('r2', 'B'));
            await capture.closeCurrent(s2);
            const files = fs.readdirSync(dir2).filter(n => n.endsWith('.zst')).sort();
            assert.equal(files.length, 2, '小阈值: 每条独占文件');
            const names = new Set();
            for (const f of files) {
                const line = (await readZst(path.join(dir2, f))).split('\n').filter(Boolean)[0];
                const rec = JSON.parse(line);
                assert.equal(rec.captureFile, f);                        // 名字即所在文件
                names.add(rec.captureFile);
            }
            assert.equal(names.size, 2, '滚动后 captureFile 变更');
        } finally { capture.disable(s2); }
    });

    it('flushCurrent: 强制收尾当前文件(记录不丢), 收尾后继续写新序号文件, 无活动文件幂等', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-flush-'));
        const cfg = { capture: { dir, maxFileSize: 0, keepDays: 7 } };
        const s = capture.createState();
        capture.enable(s, 10);
        s.dirResolved = dir;
        try {
            capture.ingest(s, cfg, mkRecord('f1', 'FLUSH-ONE'));
            const r = capture.flushCurrent(s);
            assert.ok(r.flushed, '有活动文件 → 返回 flushed');
            assert.match(r.flushed.name, /^capture-\d{8}-\d{3,}\.zst$/);
            assert.ok(r.flushed.bytes > 0, '已入队记录计入字节数');
            assert.equal(s.files, null, '收尾后当前文件置空');
            capture.ingest(s, cfg, mkRecord('f2', 'FLUSH-TWO'));  // 收尾后继续写 → 新序号文件
            await r.done;                                        // 收尾完成 → 文件可读
            await capture.closeCurrent(s);
            const files = fs.readdirSync(dir).filter(n => n.endsWith('.zst')).sort();
            assert.equal(files.length, 2);
            const other = files.find(f => f !== r.flushed.name);
            const t1 = await readZst(path.join(dir, r.flushed.name));
            assert.ok(t1.includes('FLUSH-ONE'));
            assert.ok(!t1.includes('FLUSH-TWO'), '收尾后新记录不得写回已收尾文件(一文件一条 zstd 流)');
            assert.ok((await readZst(path.join(dir, other))).includes('FLUSH-TWO'));
            const r2 = capture.flushCurrent(s);                  // 幂等: 无活动文件
            assert.equal(r2.flushed, null);
            await r2.done;
        } finally { capture.disable(s); }
    });

    it('空闲不变式: 未开启/空目录/无 cfg 不探测不落盘, 目录失败停摆, 坏记录不抛', () => {
        const s = capture.createState();
        const before = fs.readdirSync(tmp).sort();
        capture.ingest(s, { capture: { dir: path.join(tmp, 'idle') } }, { id: 'x' }); // 未开启
        assert.equal(fs.existsSync(path.join(tmp, 'idle')), false);
        capture.enable(s, 1);
        capture.ingest(s, { capture: { dir: '' } }, { id: 'x' });     // 空目录: 空串不进 resolveCaptureDir
        capture.ingest(s, null, { id: 'x' });                         // 无 cfg: 不抛
        capture.ingest(s, { capture: { dir: '/proc/nope/deeper' } }, { id: 'x' }); // 目录失败
        assert.ok(s.dirError);                                        // 停摆至重新开启
        capture.ingest(s, { capture: { dir: path.join(tmp, 'idle') } }, { id: 'x' }); // 停摆后不再探测
        assert.equal(fs.existsSync(path.join(tmp, 'idle')), false);
        assert.deepEqual(fs.readdirSync(tmp).sort(), before);         // 全程零目录副作用
        capture.disable(s);
        // 循环引用记录: 丢弃不抛(JSON.stringify 失败被吞)
        const s2 = capture.createState();
        capture.enable(s2, 1);
        const cyc = {}; cyc.self = cyc;
        capture.ingest(s2, { capture: { dir: path.join(tmp, 'circ'), maxFileSize: 1e9 } }, cyc);
        // 目录建了但无文件(坏记录在序列化阶段即被丢: 尚未开文件、未入队)
        assert.deepEqual(fs.readdirSync(path.join(tmp, 'circ', 'impersonator')), []);
        capture.disable(s2);
    });

    it('坏记录(序列化失败)不留空文件、不消耗序号', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-bad-'));
        const s = capture.createState();
        capture.enable(s, 10);
        s.dirResolved = dir;
        try {
            const cyc = {}; cyc.self = cyc;                       // 循环引用 → JSON.stringify 抛错
            capture.ingest(s, { capture: { dir, maxFileSize: 0, keepDays: 7 } }, cyc);
            await new Promise(r => setTimeout(r, 30));            // 等一 tick: 异步建文件若存在必已现形
            assert.deepEqual(fs.readdirSync(dir), [], '坏记录不得留下空文件');
            assert.equal(s.files, null, '坏记录不得开文件');
            // 序号未被消耗: 下一条正常记录仍落在 001
            capture.ingest(s, { capture: { dir, maxFileSize: 0, keepDays: 7 } }, mkRecord('good', 'GOOD'));
            await capture.closeCurrent(s);
            const files = fs.readdirSync(dir).filter(n => n.endsWith('.zst'));
            assert.deepEqual(files, [`capture-${today}-001.zst`]);
            const rec = await readFirstRecord(dir, files[0]);
            assert.equal(rec.id, 'good');
        } finally { capture.disable(s); }
    });

    it('队列容量 64: 超限丢新记录仅告警一次, 排空后复位', async () => {
        const s = capture.createState();
        capture.enable(s, 1);
        const cfg = { capture: { dir: path.join(tmp, 'cap'), maxFileSize: 1e9 } };
        const warns = [];
        const ow = console.warn; console.warn = m => warns.push(String(m));
        try {
            capture.ingest(s, cfg, mkRecord('first', 'HEAD'));
            let gate;                                                 // 可控闸门卡住队头制造积压
            const blocked = new Promise(r => { gate = r; });
            s.queue = s.queue.then(() => blocked);
            for (let i = 0; i < 70; i++) {
                // pending 达 64 前受理 63 条(i=0..62),其余 7 条(i=63..69)被丢
                capture.ingest(s, cfg, mkRecord(`drop-${i}`, i < 63 ? `KEEP-${i}` : 'DROPTAG'));
            }
            assert.equal(s.pending, 64);                              // 上界恰为 64
            assert.equal(s.warnedFull, true);
            assert.equal(warns.filter(w => w.includes('写队列已满')).length, 1); // 仅一次
            gate();                                                   // 放行排空
            await capture.closeCurrent(s);
            assert.equal(s.pending, 0);
            assert.equal(s.warnedFull, false);                        // 复位可再告警
        } finally { console.warn = ow; capture.disable(s); }
        const files = fs.readdirSync(s.dirResolved).filter(n => n.endsWith('.zst'));
        assert.equal(files.length, 1);
        const text = await readZst(path.join(s.dirResolved, files[0]));
        assert.ok(text.includes('HEAD'));                             // 受理记录全部落盘
        assert.ok(text.includes('KEEP-0'));
        assert.ok(!text.includes('DROPTAG'));                         // 超限记录被丢
    });

    it('写盘故障降级: 流故障告警标毒, 下一条滚动新序号', async () => {
        const s = capture.createState();
        const cfg = { capture: { dir: path.join(tmp, 'fault'), maxFileSize: 1e9 } };
        capture.enable(s, 1);
        try {
            capture.ingest(s, cfg, mkRecord('a', 'GOOD-A'));
            s.files.stream.emit('error', Object.assign(new Error('boom'), { code: 'EIO' }));
            assert.equal(s.files.poisoned, true);
            capture.ingest(s, cfg, mkRecord('b', 'GOOD-B'));          // 毒文件不再写入
            assert.equal(s.files.seq, 2);
            await capture.closeCurrent(s);
            const text = await readZst(path.join(s.dirResolved, `capture-${today}-002.zst`));
            assert.ok(text.includes('GOOD-B'));
            assert.ok(!text.includes('GOOD-A'));                      // 标毒文件的在途记录已丢
        } finally { capture.disable(s); }
    });

    it('回归: 流销毁且 fd close 发完后再收尾, 写队列不悬挂仍推进', async () => {
        const s = capture.createState();
        const cfg = { capture: { dir: path.join(tmp, 'hangreg'), maxFileSize: 1e9 } };
        capture.enable(s, 1);
        try {
            capture.ingest(s, cfg, mkRecord('a', 'FAULTED'));
            s.files.stream.emit('error', Object.assign(new Error('boom'), { code: 'EIO' }));
            // 事件循环空转至 fd close 完成、'close' 事件无人监听发完(原缺陷:此后
            // closeFileNow 补挂 finish/close 监听永不触发,写队列永久悬挂)
            for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
            await new Promise(r => setTimeout(r, 20));
            assert.ok(s.files.stream.destroyed);
            capture.ingest(s, cfg, mkRecord('b', 'AFTER-FAULT'));     // 滚动: 收尾死文件
            capture.ingest(s, cfg, mkRecord('c', 'AFTER-FAULT-2'));   // 新文件继续写入
            let to;                                                   // 悬挂哨兵: 修复前此处超时
            const guard = new Promise((_, rej) => {
                to = setTimeout(() => rej(new Error('closeCurrent 悬挂')), 1000);
            });
            try { await Promise.race([capture.closeCurrent(s), guard]); }
            finally { clearTimeout(to); }
            const text = await readZst(path.join(s.dirResolved, `capture-${today}-002.zst`));
            assert.ok(text.includes('AFTER-FAULT'));                  // 队列已推进,记录落盘
            assert.ok(text.includes('AFTER-FAULT-2'));
        } finally { capture.disable(s); }
    });

    it('跨天滚动: files.day 落后时关旧开新, 序号顺延', async () => {
        const s = capture.createState();
        const cfg = { capture: { dir: path.join(tmp, 'day'), maxFileSize: 1e9 } };
        capture.enable(s, 1);
        try {
            capture.ingest(s, cfg, mkRecord('a', 'OLD-DAY'));
            await until(() => fs.existsSync(path.join(s.dirResolved, `capture-${today}-001.zst`)));
            s.files.day = '19990101';                                 // 伪装为旧日期文件
            capture.ingest(s, cfg, mkRecord('b', 'NEW-DAY'));         // 触发跨天滚动
            await capture.closeCurrent(s);
            const text1 = await readZst(path.join(s.dirResolved, `capture-${today}-001.zst`));
            const text2 = await readZst(path.join(s.dirResolved, `capture-${today}-002.zst`));
            assert.ok(text1.includes('OLD-DAY'));
            assert.ok(text2.includes('NEW-DAY'));
        } finally { capture.disable(s); }
    });

    it('KEEP_DAYS 清理: 预置过期文件被删, 今日文件与非 capture 文件不动', async () => {
        const s = capture.createState();
        const dir = capture.resolveCaptureDir(path.join(tmp, 'clean')).dir;
        s.dirResolved = dir;
        fs.writeFileSync(path.join(dir, 'capture-20260101-001.zst'), 'dummy');   // 过期
        fs.writeFileSync(path.join(dir, `capture-${today}-009.zst`), 'dummy');   // 今日
        fs.writeFileSync(path.join(dir, 'impersonator.env'), 'keep');            // 非 capture 前缀
        await capture.cleanupOld(s, { capture: { dir, keepDays: 7 } });
        assert.equal(fs.existsSync(path.join(dir, 'capture-20260101-001.zst')), false);
        assert.equal(fs.existsSync(path.join(dir, `capture-${today}-009.zst`)), true);
        assert.equal(fs.existsSync(path.join(dir, 'impersonator.env')), true);
    });

    it('清理单文件失败仅告警: 目录伪装的 capture-* 不删不中断', async () => {
        const s = capture.createState();
        const dir = capture.resolveCaptureDir(path.join(tmp, 'cleanfail')).dir;
        s.dirResolved = dir;
        fs.mkdirSync(path.join(dir, 'capture-20260101-002.zst'));     // 目录伪装成过期文件
        const warns = [];
        const ow = console.warn; console.warn = m => warns.push(String(m));
        try { await capture.cleanupOld(s, { capture: { dir, keepDays: 7 } }); }
        finally { console.warn = ow; }
        assert.ok(fs.existsSync(path.join(dir, 'capture-20260101-002.zst')));
        assert.ok(warns.some(w => w.includes('抓包清理')), warns.join('|'));
    });

    it('cleanupOld 并发: 同文件双删 ENOENT 静默,不产生重复告警', async () => {
        const s = capture.createState();
        const dir = capture.resolveCaptureDir(path.join(tmp, 'cleanrace')).dir;
        s.dirResolved = dir;
        fs.writeFileSync(path.join(dir, 'capture-20260101-003.zst'), 'dummy');
        const warns = [];
        const ow = console.warn; console.warn = m => warns.push(String(m));
        try {
            // 两轮 readdir 先于 unlink 完成各自快照 → 同一文件被并发删除,恰一次 ENOENT
            await Promise.all([
                capture.cleanupOld(s, { capture: { dir, keepDays: 7 } }),
                capture.cleanupOld(s, { capture: { dir, keepDays: 7 } }),
            ]);
        } finally { console.warn = ow; }
        assert.equal(fs.existsSync(path.join(dir, 'capture-20260101-003.zst')), false);
        assert.deepEqual(warns.filter(w => w.includes('抓包清理')), [], warns.join('|'));
    });

    it('目录写打开持续故障: 连续两次后停摆闩(告警不随流量线性), 跨天复位重试', async () => {
        const s = capture.createState();
        const cfg = { capture: { dir: path.join(tmp, 'openfail'), maxFileSize: 1e9 } };
        capture.enable(s, 1);
        const warns = [];
        const ow = console.warn; console.warn = m => warns.push(String(m));
        try {
            capture.ingest(s, cfg, mkRecord('a', 'OK-A'));
            s.files.stream.emit('error', Object.assign(new Error('boom'), { code: 'EIO' })); // 故障 1
            capture.ingest(s, cfg, mkRecord('b', 'OK-B'));            // 单次故障不停摆:滚动 seq2
            assert.equal(s.dirOpenFailing, false);
            s.files.stream.emit('error', Object.assign(new Error('boom'), { code: 'EIO' })); // 故障 2 → 闩
            assert.equal(s.dirOpenFailing, true);
            assert.equal(s.dirOpenFailDay, today);
            capture.ingest(s, cfg, mkRecord('c', 'DROPPED-C'));       // 停摆:不重开不落盘不告警
            assert.equal(s.files.seq, 2);
            s.dirOpenFailDay = '19990101';                            // 伪装昨日:跨天复位
            capture.ingest(s, cfg, mkRecord('d', 'RETRY-D'));
            assert.equal(s.dirOpenFailing, false);
            assert.equal(s.files.seq, 3);
            await capture.closeCurrent(s);
        } finally { console.warn = ow; capture.disable(s); }
        assert.equal(warns.filter(w => w.includes('写盘故障')).length, 2, '告警恰 2 次,不随记录数线性');
    });
});
