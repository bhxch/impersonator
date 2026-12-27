// admin.js
// 管理页面纯函数模块：token 脱敏、JWT 会话、配置脱敏、playground 解析

const crypto = require('crypto');
const peak = require('./peak'); // bindingKey/pickGateHit：peak 绑定状态与 playground 判定共用闸门实现
const { conversionTarget } = require('./converters/shared'); // 端点/后端协议 → 转换目标分派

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
 * JWT 通用校验骨架（会话/sudo 共用）：三段段检查 + timingSafeEqual 验签 + payload 解析，
 * payload 附加条件由 extraCheck 谓词表达（会话无附加、sudo 要求 sudo===true），
 * exp 时效（number 且严格大于当前秒）共用。通过返回 payload 对象，任何失败返回 null。
 */
function verifyJwt(token, key, extraCheck) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    if (!h || !p || !s) return null;
    const expected = sign(key, `${h}.${p}`);
    const a = Buffer.from(s), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
        return (extraCheck(payload) && typeof payload.exp === 'number' && payload.exp > Math.floor(Date.now() / 1000))
            ? payload
            : null;
    } catch {
        return null;
    }
}

/**
 * 校验会话 JWT（布尔投影）：验签 + 验 exp
 */
function verifySession(token, password) {
    return verifyJwt(token, sessionKey(password), () => true) !== null;
}

const sudoKey = (password) =>
    crypto.createHash('sha256').update(`impersonator-sudo:${password}`).digest(); // 密钥域与 sessionKey 隔离，admin token 无法冒充 sudo

/**
 * 签发短期提权会话 JWT（payload: iat/exp/sudo:true），ttlSec 默认 900 秒。
 * nowSec 可选：调用方已有取好的秒级时刻时传入，保证 exp 与响应字段同一时钟读数
 */
function issueSudo(password, ttlSec = 900, nowSec = Math.floor(Date.now() / 1000)) {
    const key = sudoKey(password);
    const header = b64url({ alg: 'HS256', typ: 'JWT' });
    const payload = b64url({ iat: nowSec, exp: nowSec + ttlSec, sudo: true });
    return `${header}.${payload}.${sign(key, `${header}.${payload}`)}`;
}

/**
 * 校验 sudo JWT 并返回 payload（{iat, exp, sudo:true}）：验签（timingSafeEqual）+ 验 exp + 验 sudo 标记；
 * 无效/过期/签名不符返回 null。verifySudo 为其布尔投影，config 的 sudoExpiresAt 取 payload.exp。
 */
function sudoPayload(token, password) {
    return verifyJwt(token, sudoKey(password), (pl) => pl.sudo === true);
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
        if (m.disabled) continue;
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

// _peak（parse 后 {tz, holiday:'cn'|null, windows:[{startMin,endMin,days?}], windowsRaw:[{start,end,days?}]}）
// → 生效原始值 {tz, holiday?, windows:[{start,end,days?}]}（与配置输入同形态，管理页可直接回显/回写；
// days=ISO 周几 1=周一..7=周日缺省=每天；holiday='cn' = 排除中国法定节假日）或 null
function displayPeak(p) {
    if (!p) return null;
    return {
        tz: p.tz,
        spillMin: p.spill, // 恒写生效值（缺省物化 1）——缺席会让前端按缺省物化，显式 0 回写时漂移成 1
        ...(p.holiday ? { holiday: p.holiday } : {}),
        windows: p.windowsRaw,
    };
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
            peak: displayPeak(b._peak), // 生效原始值（文件顶替后或 env 直配）；被文件覆盖的 env peak 不在此
        }])),
        endpoints: ENDPOINTS.map(ep => ({
            path: ep.path,
            alias_target: ep.alias_target || null,
            protocol: ep.protocol || 'passthrough',
            stripPathPrefix: !!ep.stripPathPrefix,
            responseModel: ep.responseModel || 'upstream',
            maxRetryAfter: ep.maxRetryAfter ?? null,
            default_backend: ep.default_backend || null,
            inboundBearer: maskTokenForDisplay(ep.inboundBearer),
            inboundApiKey: maskTokenForDisplay(ep.inboundApiKey),
            peak: displayPeak(ep._peak),
            disabled: !!ep.disabled,
            mappings: (ep.mappings || []).map(m => ({
                pattern: m.pattern,
                target_backend: m.target_backend || null,
                target_model: m.target_model || null,
                target_protocol: m.target_protocol || null,
                peak: displayPeak(m._peak),
                disabled: !!m.disabled,
            })),
        })),
    };
}

// 服务器 IANA 时区名：peak tz:null 的服务端语义是「服务器本地时区」，bindings 出口据此把
// null 解析为具体名字，管理页状态判定经浏览器 Intl 按同一时区计算（浏览器时区 ≠ 服务器时区
// 时不再给出相反状态）。进程生命周期内时区不变，取一次即可。
const SERVER_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * 高峰绑定状态列表（管理页 peak 段）：三层各「配置了 peak（生效或被覆盖）」的绑定一条，
 * 条目 {level, key, label, source, effective, tz, tzRaw, windowsRaw, exemptUntil}。
 * tz:null（= 服务器本地时区）在本出口解析为服务器 IANA 名（面板状态判定恒按 tz 计算），
 * tzRaw 保留原值供面板「时段」列显示「服务器本地」；tz 已设置时两者同值透传。
 * backend 层：_peak 生效 → source=peakBackendSource/effective=true；仅被文件覆盖的 env peak
 * （peakOverriddenEnv[id]）→ source='env'/effective=false（不拦请求，仅展示）。
 * endpoint/mapping 层：source 随 ENDPOINTS_FILE 可用性（file|env）、effective 随自身 _peak。
 * exemptUntil 经注入的 exemptLookup 读取（0 = 无赦免）；holiday:'cn' 绑定带 holiday 字段
 * （前端结合 config.holiday.offDays 做本地休息日判定）。本模块不读全局状态。
 */
function buildPeakBindings(BACKENDS, ENDPOINTS, peakBackendSource, peakOverriddenEnv, exemptLookup, endpointsFileAvailable) {
    const epSrc = endpointsFileAvailable ? 'file' : 'env';
    const entry = (level, key, label, source, effective, p) => ({
        level,
        key,
        label,
        source,
        effective,
        tz: p.tz || SERVER_TZ,
        tzRaw: p.tz,
        windowsRaw: p.windowsRaw,
        spillMin: p.spill, // 生效溢出分钟(parse 已物化缺省):面板时段展示/本地判定据此延伸
        ...(p.holiday ? { holiday: p.holiday } : {}),
        exemptUntil: exemptLookup(key) || 0,
    });
    const out = [];
    for (const [id, b] of Object.entries(BACKENDS)) {
        if (b._peak) {
            out.push(entry('backend', peak.bindingKey('backend', id), id, peakBackendSource, true, b._peak));
        } else if (peakOverriddenEnv && peakOverriddenEnv[id]) {
            out.push(entry('backend', peak.bindingKey('backend', id), id, 'env', false, peakOverriddenEnv[id]));
        }
    }
    for (const ep of ENDPOINTS) {
        if (ep.disabled) continue;
        if (ep._peak) {
            out.push(entry('endpoint', peak.bindingKey('endpoint', ep.path), ep.path, epSrc, true, ep._peak));
        }
        for (const m of ep.mappings || []) {
            if (m.disabled) continue;
            if (m._peak) {
                out.push(entry('mapping', peak.bindingKey('mapping', ep.path, m.pattern), `${ep.path} :: ${m.pattern}`, epSrc, true, m._peak));
            }
        }
    }
    return out;
}

/**
 * playground 映射解析结果（只读预览，不发真实请求）。
 *
 * 别名解析：入口端点带 alias_target 时先按全等匹配解析目标端点（配置期已校验，目标缺失
 * 时返回 { error: 'ENDPOINT_NOT_FOUND' }）；行为字段（mappings / default_backend / protocol /
 * peak）一律取目标端点模拟，与热路径委托一致。返回对象保留入口信息：
 *   - endpoint: { path: 入口（别名）path, protocol: 生效协议（别名时取目标端点） }
 *   - viaAlias: 是否经别名委托；resolvedTargetPath: 目标端点 path（直连为 null）
 * 映射解析：resolveMapping 按目标端点 mappings 顺序首中；命中映射缺 target_backend 时回退
 * 目标端点 default_backend（修复此前必 502）。
 * protocolOverride：命中映射的 target_protocol（缺省 null）；仅入口生效协议为
 * anthropic-compat 时输出（passthrough 端点不转换，映射覆盖不生效，恒 null）。
 * peakCtx = {exemptLookup, holidayLookup, nowMs} 缺省时结果.peak 恒 null（无判定）；有则按「当前
 * 时刻发起 POST」模拟细到粗三链（holidayLookup 供 holiday:'cn' 绑定的休息日过滤，与热路径同源）。
 * 候选三元组（mapping → endpoint → backend）的绑定键取目标端点 path——别名与直连目标共享
 * 同一套高峰窗口（别名请求按目标窗口 blocked 判定）：
 * peak = null（无生效 peak 在窗）| {blocked, level, key, label, exemptUntil}——
 * blocked=true 即真实 POST 会被 429；blocked=false 即会被赦免放行，exemptUntil 为该层赦免截止。
 */
function resolvePlayground(BACKENDS, ENDPOINTS, endpointPath, model, peakCtx) {
    const entry = ENDPOINTS.find(e => e.path === endpointPath);
    if (!entry) return { error: 'ENDPOINT_NOT_FOUND' };
    if (entry.disabled) return { error: 'ENDPOINT_DISABLED' };
    let ep = entry;
    let resolvedTargetPath = null;
    if (typeof entry.alias_target === 'string') {
        ep = ENDPOINTS.find(e => e.path === entry.alias_target);
        if (!ep) return { error: 'ENDPOINT_NOT_FOUND' }; // 配置期已校验,理论不可达
        if (ep.disabled) return { error: 'ENDPOINT_DISABLED' };
        resolvedTargetPath = ep.path;
    }
    const mapping = resolveMapping(ep, model);
    // 缺 target_backend 回退 default_backend，修复此前必 502
    const targetBackendId = (mapping && mapping.target_backend) || ep.default_backend;
    // 仅取自有属性：BACKENDS 来自 JSON.parse，若 targetBackendId 恰为 'constructor'
    // 等原型链属性名，直接下标会取到 Object.prototype 上的函数，导致"后端存在"误判
    const backend = Object.hasOwn(BACKENDS, targetBackendId) ? BACKENDS[targetBackendId] : undefined;
    const convTarget = conversionTarget(ep, backend, mapping);
    // 与热路径闸门同序同键构造 candidates（mapping→endpoint→backend 细到粗），label 与 bindings 同款
    const candidates = [];
    if (mapping && mapping._peak) candidates.push({ level: 'mapping', key: peak.bindingKey('mapping', ep.path, mapping.pattern), peak: mapping._peak, label: `${ep.path} :: ${mapping.pattern}` });
    if (ep._peak) candidates.push({ level: 'endpoint', key: peak.bindingKey('endpoint', ep.path), peak: ep._peak, label: ep.path });
    if (backend && backend._peak) candidates.push({ level: 'backend', key: peak.bindingKey('backend', targetBackendId), peak: backend._peak, label: targetBackendId });
    let peakVerdict = null;
    if (peakCtx && candidates.length) {
        // pickGateHit 为热路径构件，返回 {level,key,peak,retryAfterSec} 不含展示名 label；
        // 此处按 key 回查 candidates 补齐（bindingKey 全局唯一，find 安全）
        const labelOf = key => { const c = candidates.find(x => x.key === key); return c ? c.label : key; };
        const hit = peak.pickGateHit(candidates, peakCtx.nowMs, peakCtx.exemptLookup, peakCtx.holidayLookup);
        if (hit) {
            peakVerdict = { blocked: true, level: hit.level, key: hit.key, label: labelOf(hit.key), exemptUntil: peakCtx.exemptLookup(hit.key) || 0 };
        } else {
            // 全链放行：用零豁免重查定位首个在窗层——被赦免时给出 blocked:false 与赦免截止
            const target = peak.pickGateHit(candidates, peakCtx.nowMs, () => 0, peakCtx.holidayLookup);
            if (target) {
                peakVerdict = { blocked: false, level: target.level, key: target.key, label: labelOf(target.key), exemptUntil: peakCtx.exemptLookup(target.key) || 0 };
            }
        }
    }
    return {
        endpoint: { path: entry.path, protocol: ep.protocol || 'passthrough' },
        model: model || '',
        matched: !!mapping,
        pattern: mapping ? mapping.pattern : null,
        viaDefault: !mapping,
        targetBackendId: targetBackendId || null,
        backendExists: !!backend,
        backendTarget: backend ? backend.target : null,
        finalModel: (mapping && mapping.target_model) ? mapping.target_model : (model || ''),
        protocolConversion: convTarget !== null,
        conversionTarget: convTarget || null,
        // 映射覆盖仅对 anthropic-compat 端点生效(conversionTarget 同判据):passthrough 端点恒 null
        protocolOverride: ep.protocol === 'anthropic-compat' ? ((mapping && mapping.target_protocol) || null) : null,
        viaAlias: resolvedTargetPath !== null,
        resolvedTargetPath,
        peak: peakVerdict,
    };
}

module.exports = { maskToken, maskTokenForDisplay, issueSession, verifySession, issueSudo, verifySudo, sudoPayload, resolveMapping, buildSanitizedConfig, buildPeakBindings, resolvePlayground, SERVER_TZ };
