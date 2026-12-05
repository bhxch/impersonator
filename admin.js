// admin.js
// 管理页面纯函数模块：token 脱敏、JWT 会话、配置脱敏、playground 解析

const crypto = require('crypto');

/**
 * 完全掩码：用 s 中不存在的字符重复填充，保证结果不含原值
 * （用于极短值兜底，以及原值形似掩码的自指情形）
 */
function fullMask(s) {
    const ch = ['*', '#', '@', '%', '~'].find(c => !s.includes(c)) || 'X';
    return ch.repeat(Math.min(Math.max(s.length, 3), 8));
}

/**
 * token 掩码核心（页面与日志共用唯一实现）：
 * - 剥离 Bearer 前缀
 * - 长度 1~2：整体掩码（回显前 2 位会等于回显完整值，违反"完整值不出服务端"）
 * - 长度 3~8：前2 + 分隔符
 * - 长度 >8：前4 + 分隔符 + 后4
 * - 空值返回 null
 * 不变式：返回值绝不包含完整原值
 */
function maskToken(value, sep = '...') {
    if (!value || !String(value).trim()) return null;
    const s = String(value).replace(/^(?:Bearer\s+)?/i, '');
    if (!s) return null;
    let masked;
    if (s.length <= 2) {
        masked = '***';
    } else if (s.length <= 8) {
        masked = s.slice(0, 2) + sep;
    } else {
        masked = s.slice(0, 4) + sep + s.slice(-4);
    }
    // 兜底：原值本身形似掩码时（如含 '...' 的串），回退到完全掩码，杜绝自指泄漏
    return masked.includes(s) ? fullMask(s) : masked;
}

/**
 * token 掩码展示（管理页面）：在核心规则之上额外处理 JWT 三段式形态，
 * 保留 header 段与签名段末 4 位，payload 整段掩码。
 */
function maskTokenForDisplay(t) {
    if (!t || !String(t).trim()) return null;
    const s = String(t).replace(/^(?:Bearer\s+)?/i, '');
    if (!s) return null;
    const parts = s.split('.');
    if (parts.length === 3 && parts.every(p => p.length > 0)) {
        const jwtMask = `${parts[0]}.***.${parts[2].slice(-4)}`;
        return jwtMask.includes(s) ? fullMask(s) : jwtMask;
    }
    return maskToken(s);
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
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [h, p, s] = parts;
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

const sudoKey = (password) =>
    crypto.createHash('sha256').update(`impersonator-sudo:${password}`).digest(); // 密钥域与 sessionKey 隔离，admin token 无法冒充 sudo

/**
 * 签发短期提权会话 JWT（payload: iat/exp/sudo:true），ttlSec 默认 900 秒
 */
function issueSudo(password, ttlSec = 900) {
    const key = sudoKey(password);
    const header = b64url({ alg: 'HS256', typ: 'JWT' });
    const now = Math.floor(Date.now() / 1000);
    const payload = b64url({ iat: now, exp: now + ttlSec, sudo: true });
    return `${header}.${payload}.${sign(key, `${header}.${payload}`)}`;
}

/**
 * 校验 sudo JWT 并返回 payload（{iat, exp, sudo:true}）：验签（timingSafeEqual）+ 验 exp + 验 sudo 标记；
 * 无效/过期/签名不符返回 null。verifySudo 为其布尔投影，config 的 sudoExpiresAt 取 payload.exp。
 */
function sudoPayload(token, password) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    if (!h || !p || !s) return null;
    const expected = sign(sudoKey(password), `${h}.${p}`);
    const a = Buffer.from(s), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
        return (payload.sudo === true && typeof payload.exp === 'number' && payload.exp > Math.floor(Date.now() / 1000))
            ? payload
            : null;
    } catch {
        return null;
    }
}

/**
 * 校验 sudo JWT（布尔）：验签 + 验 exp + 验 sudo 标记
 */
function verifySudo(token, password) {
    return sudoPayload(token, password) !== null;
}

/**
 * 模型映射解析：按 mappings 顺序首个命中（与 impersonator.js 代理行为一致）。
 * 依赖 endpoint.mappings[].regex（由主文件预编译）。
 */
function resolveMapping(endpoint, modelName) {
    if (!endpoint.mappings || !modelName) return null;
    for (const m of endpoint.mappings) {
        if (m.regex.test(modelName)) return m;
    }
    return null;
}

/**
 * 剥离 target 中的内嵌凭据（userinfo），如 https://user:pass@host/api → https://host/api。
 * 代理转发用的是解析后的 _hostname，凭据不会外发，但展示页若原样回显会把口令泄露给
 * 所有能打开管理页的人。无凭据或解析失败时原样返回（解析失败的配置在启动时即被拒绝）。
 */
function sanitizeTarget(t) {
    if (typeof t !== 'string' || !t.includes('@')) return t;
    try {
        const u = new URL(/^https?:\/\//i.test(t) ? t : 'https://' + t);
        if (!u.username && !u.password) return t;
        u.username = '';
        u.password = '';
        return u.origin + u.pathname + u.search + u.hash;
    } catch {
        return t;
    }
}

/**
 * 生成脱敏后的配置视图（白名单字段，内部字段如 _hostname/regex 不外泄）
 */
function buildSanitizedConfig(BACKENDS, ENDPOINTS) {
    return {
        backends: Object.fromEntries(Object.entries(BACKENDS).map(([id, b]) => [id, {
            target: sanitizeTarget(b.target),
            protocol: b.protocol || 'openai',
            maxRetryAfter: b.maxRetryAfter ?? null,
            apiKey: maskTokenForDisplay(b.apiKey), // null = 透传模式
        }])),
        endpoints: ENDPOINTS.map(ep => ({
            path: ep.path,
            protocol: ep.protocol || 'openai',
            stripPathPrefix: !!ep.stripPathPrefix,
            responseModel: ep.responseModel || 'upstream',
            maxRetryAfter: ep.maxRetryAfter ?? null,
            default_backend: ep.default_backend || null,
            inboundBearer: maskTokenForDisplay(ep.inboundBearer),
            inboundApiKey: maskTokenForDisplay(ep.inboundApiKey),
            mappings: (ep.mappings || []).map(m => ({
                pattern: m.pattern,
                target_backend: m.target_backend || null,
                target_model: m.target_model || null,
            })),
        })),
    };
}

/**
 * playground 映射解析结果（只读预览，不发真实请求）
 */
function resolvePlayground(BACKENDS, ENDPOINTS, endpointPath, model) {
    const ep = ENDPOINTS.find(e => e.path === endpointPath);
    if (!ep) return { error: 'ENDPOINT_NOT_FOUND' };
    const mapping = resolveMapping(ep, model);
    const targetBackendId = mapping ? mapping.target_backend : ep.default_backend;
    // 仅取自有属性：BACKENDS 来自 JSON.parse，若 targetBackendId 恰为 'constructor'
    // 等原型链属性名，直接下标会取到 Object.prototype 上的函数，导致"后端存在"误判
    const backend = Object.hasOwn(BACKENDS, targetBackendId) ? BACKENDS[targetBackendId] : undefined;
    const backendProtocol = backend ? (backend.protocol || 'openai') : null;
    return {
        endpoint: { path: ep.path, protocol: ep.protocol || 'openai' },
        model: model || '',
        matched: !!mapping,
        pattern: mapping ? mapping.pattern : null,
        viaDefault: !mapping,
        targetBackendId: targetBackendId || null,
        backendExists: !!backend,
        backendTarget: backend ? backend.target : null,
        finalModel: (mapping && mapping.target_model) ? mapping.target_model : (model || ''),
        protocolConversion: !!(ep.protocol === 'anthropic' && backendProtocol === 'openai'),
    };
}

module.exports = { maskToken, maskTokenForDisplay, issueSession, verifySession, issueSudo, verifySudo, sudoPayload, resolveMapping, buildSanitizedConfig, resolvePlayground };
