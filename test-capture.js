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
