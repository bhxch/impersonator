const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const capture = require('./capture');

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
});

describe('文件名', () => {
    it('fileDateOf/makeName', () => {
        assert.equal(capture.fileDateOf('capture-20261205-002.zst'), '20261205');
        assert.equal(capture.fileDateOf('impersonator.env'), null);
        assert.equal(capture.makeName('20261205', 2), 'capture-20261205-002.zst');
    });
});

describe('抓包状态机', () => {
    it('createState 初始态', () => {
        assert.deepEqual(capture.createState(), {
            enabled: false, expiresAt: 0, timer: null, mem: [], memBytes: 0,
            lastStreamAt: 0, lastSeq: 0, activeRequests: 0,
        });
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
        assert.deepEqual(inc.entries[0].seq, 2);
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
