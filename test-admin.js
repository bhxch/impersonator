const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('./admin');

describe('maskTokenForDisplay', () => {
    it('空值返回 null（页面标注"未配置"）', () => {
        assert.equal(admin.maskTokenForDisplay(undefined), null);
        assert.equal(admin.maskTokenForDisplay(''), null);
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
    });
});
