const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('./admin');

describe('maskTokenForDisplay', () => {
    it('空值返回 null（页面标注"未配置"）', () => {
        assert.equal(admin.maskTokenForDisplay(undefined), null);
        assert.equal(admin.maskTokenForDisplay(''), null);
    });

    it('纯空白串返回 null', () => {
        assert.equal(admin.maskTokenForDisplay('   '), null);
    });

    it('普通长 token 前4 + ... + 后4', () => {
        assert.equal(admin.maskTokenForDisplay('sk-abcdefgh12345678'), 'sk-a...5678');
    });

    it('短 token（≤8）前2 + ...', () => {
        assert.equal(admin.maskTokenForDisplay('abcdef12'), 'ab...');
    });

    it('剥离 Bearer 前缀后再掩码', () => {
        assert.equal(admin.maskTokenForDisplay('Bearer sk-abcdefgh12345678'), 'sk-a...5678');
    });

    it('JWT 三段式保留 header 段与尾段末4位，payload 整段掩码', () => {
        const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJmb28iOiJiYXIifQ.qQQzy8vBxT123456';
        assert.equal(admin.maskTokenForDisplay(jwt), 'eyJhbGciOiJIUzI1NiJ9.***.3456');
    });

    it('合法完整值绝不出现在掩码中', () => {
        const t = 'sk-verysecretvalue123456';
        const masked = admin.maskTokenForDisplay(t);
        assert.ok(!masked.includes('verysecret'));
        assert.equal(masked, 'sk-v...3456');
    });
});

describe('JWT session', () => {
    const PASSWORD = 'test-pass-123';

    it('签发后可校验通过，且为三段式 JWT', () => {
        const token = admin.issueSession(PASSWORD);
        assert.equal(token.split('.').length, 3);
        assert.equal(admin.verifySession(token, PASSWORD), true);
    });

    it('错误口令签发的 token 校验失败', () => {
        const token = admin.issueSession(PASSWORD);
        assert.equal(admin.verifySession(token, 'wrong'), false);
    });

    it('篡改 payload 校验失败', () => {
        const token = admin.issueSession(PASSWORD);
        const [h, p, s] = token.split('.');
        const forged = Buffer.from(JSON.stringify({ iat: 1, exp: 9999999999 })).toString('base64url');
        assert.equal(admin.verifySession(`${h}.${forged}.${s}`, PASSWORD), false);
    });

    it('过期 token 校验失败', () => {
        const token = admin.issueSession(PASSWORD, -10); // exp 在过去
        assert.equal(admin.verifySession(token, PASSWORD), false);
    });

    it('缺失/畸形 token 校验失败', () => {
        assert.equal(admin.verifySession(undefined, PASSWORD), false);
        assert.equal(admin.verifySession('abc', PASSWORD), false);
        assert.equal(admin.verifySession('a.b.c', PASSWORD), false);
    });
});
