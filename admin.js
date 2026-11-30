// admin.js
// 管理页面纯函数模块：token 脱敏、JWT 会话、配置脱敏、playground 解析

const crypto = require('crypto');

/**
 * token 掩码展示：完整值不出服务端。
 * - JWT 三段式（两个点）：header 段保留 + payload 整段掩码 + 尾段末4位
 * - 普通值：>8 位前4+...+后4；≤8 位前2+...
 * - 空值返回 null（页面标注"未配置"）
 */
function maskTokenForDisplay(t) {
    if (!t || !String(t).trim()) return null;
    const s = String(t).replace(/^(?:Bearer\s+)?/i, '');
    if (!s) return null;
    const parts = s.split('.');
    if (parts.length === 3 && parts.every(p => p.length > 0)) {
        return `${parts[0]}.***.${parts[2].slice(-4)}`;
    }
    if (s.length <= 8) return s.slice(0, 2) + '...';
    return s.slice(0, 4) + '...' + s.slice(-4);
}

const sessionKey = (password) =>
    crypto.createHash('sha256').update(`impersonator-admin:${password}`).digest(); // 派生密钥，避免口令明文直接作 HMAC key

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

const sign = (key, data) =>
    crypto.createHmac('sha256', key).update(data).digest('base64url');

/**
 * 签发 HS256 会话 JWT（payload: iat/exp），ttlSec 默认 7 天
 */
function issueSession(password, ttlSec = 7 * 24 * 3600) {
    const key = sessionKey(password);
    const header = b64url({ alg: 'HS256', typ: 'JWT' });
    const now = Math.floor(Date.now() / 1000);
    const payload = b64url({ iat: now, exp: now + ttlSec });
    return `${header}.${payload}.${sign(key, `${header}.${payload}`)}`;
}

/**
 * 校验会话 JWT：验签（timingSafeEqual）+ 验 exp
 */
function verifySession(token, password) {
    if (typeof token !== 'string') return false;
    const [h, p, s] = token.split('.');
    if (!h || !p || !s) return false;
    const expected = sign(sessionKey(password), `${h}.${p}`);
    const a = Buffer.from(s), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    try {
        const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
        return typeof payload.exp === 'number' && payload.exp > Math.floor(Date.now() / 1000);
    } catch {
        return false;
    }
}

module.exports = { maskTokenForDisplay, issueSession, verifySession };
