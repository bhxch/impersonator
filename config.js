// config.js — env 文件解析与配置快照构建(配置热重载的基础模块)
// 职责:parseEnvFile(systemd EnvironmentFile 风格)、mergeEnvFirstWins(前者为准分层 + 敏感 key 限位)、
//       buildConfig(配置预处理与校验,失败抛错,由调用方决定退出或保留旧配置)

// 敏感 key:只允许出现在 ENV_FILE 列表第一个文件(或 unit 环境);
// 出现在其后文件(常为可写文件)即视为配置错误/篡改,合并时抛错拒绝
const SENSITIVE_KEYS = ['BACKENDS', 'ADMIN_PASSWORD', 'ADMIN_COOKIE_SECURE', 'LISTEN_HOST', 'LISTEN_PORT', 'ENV_FILE', 'ENDPOINTS_FILE', 'SUDO_PASSWORD', 'CAPTURE_DIR'];

/**
 * 解析 systemd EnvironmentFile 风格文本为 { KEY: value }。
 * 规则:'#'/';' 整行注释;按首个 '=' 切分,无 '=' 或空 key 的行跳过;
 * 单/双引号值内部字面量原样(可跨行,含换行与 '#'),无变量展开、无转义处理;
 * 闭引号后剩余内容忽略;未加引号值中"前置空白符后的 '#'"起尾部剥离(行内注释),两端空白裁剪(兼收 \r)。
 * 引号值未闭合(吞至文件末尾)不抛错,经 onWarning(message) 回调上报,由调用方记日志。
 */
function parseEnvFile(text, onWarning) {
    const out = {};
    let i = 0;
    const n = text.length;
    while (i < n) {
        // 跳过空白与换行
        while (i < n && (text[i] === '\n' || text[i] === '\r' || text[i] === ' ' || text[i] === '\t')) i++;
        if (i >= n) break;
        // 整行注释
        if (text[i] === '#' || text[i] === ';') {
            while (i < n && text[i] !== '\n') i++;
            continue;
        }
        // 行内扫描 key(至 '=' 或行尾)
        let j = i;
        while (j < n && text[j] !== '=' && text[j] !== '\n') j++;
        if (j >= n || text[j] === '\n') { i = j + 1; continue; } // 无 '=' 的行跳过
        const key = text.slice(i, j).trim();
        i = j + 1;
        if (!key) { // 空 key:丢弃整行剩余部分
            while (i < n && text[i] !== '\n') i++;
            continue;
        }
        // 跳过 '=' 后的前导空白
        while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i++;
        if (i < n && (text[i] === '"' || text[i] === "'")) {
            // 引号值:字面量,可跨行,内部无任何处理
            const q = text[i++];
            const start = i;
            while (i < n && text[i] !== q) i++;
            if (i >= n) {
                // 未闭合:吞至 EOF(方向为漏配),经回调上报
                if (onWarning) {
                    const line = text.slice(0, start).split('\n').length;
                    onWarning(`KEY [${key}] 的引号值未闭合,自第 ${line} 行起吞至文件末尾(可能吞掉后续配置)`);
                }
            }
            out[key] = text.slice(start, i);
            if (i < n) i++; // 越过闭引号
            while (i < n && text[i] !== '\n') i++; // 闭引号后剩余内容忽略
        } else {
            // 未加引号:取到行尾,剥离行内注释(前置空白符后的 '#'),裁剪两端空白
            const start = i;
            while (i < n && text[i] !== '\n') i++;
            let val = text.slice(start, i);
            const hash = val.search(/\s#/);
            if (hash !== -1) val = val.slice(0, hash);
            out[key] = val.trim();
        }
    }
    return out;
}

/**
 * 多层合并:文件层前者为准(同 key 以靠前文件为准,靠后层同名定义一律忽略),
 * baseEnv(启动注入值)仅作兜底——所有文件都不再定义的 key 回退 baseEnv(删行回退启动值)。
 * 敏感 key 出现在 layers[1] 及之后(常为可写文件)→ 抛错,堵"可写文件定义敏感配置"漏洞。
 */
function mergeEnvFirstWins(baseEnv, layers) {
    const out = {};
    layers.forEach((layer, idx) => {
        for (const key of Object.keys(layer)) {
            if (idx >= 1 && SENSITIVE_KEYS.includes(key)) {
                throw new Error(`敏感 key [${key}] 只允许出现在 ENV_FILE 列表第一个文件`);
            }
            if (!Object.hasOwn(out, key)) out[key] = layer[key];
        }
    });
    for (const key of Object.keys(baseEnv)) {
        if (!Object.hasOwn(out, key)) out[key] = baseEnv[key];
    }
    return out;
}

// responseModel 合法取值:upstream=透传上游返回的模型名(默认) / requested=改写为客户端请求名
const RESPONSE_MODEL_MODES = ['upstream', 'requested'];

/**
 * 数值 env 解析:未设置静默取默认;设置但非法(非严格整数形态如 '100abc'/'1e3',或 strict 时越出 [min,max])
 * → 回退默认并 warn;否则钳制 [min,max]。
 * strict 用于 CAPTURE_MAX_BODY:越界视为无效配置直接回退默认(spec:非法/越界值回退默认并 warn),
 * 其余字段越界按钳制归位。
 */
function intEnv(raw, def, min, max, name, strict) {
    if (raw === undefined) return def;
    // 严格整数形态校验:parseInt 宽松('100abc'→100、'1e3'→1),先以正则拒尾部垃圾再解析
    const v = /^-?\d+$/.test(raw) ? parseInt(raw, 10) : NaN;
    if (Number.isNaN(v) || (strict && (v < min || v > max))) {
        console.warn(`[${new Date().toISOString()}] 配置 ${name}=${raw} 无效,回退默认 ${def}`);
        return def;
    }
    return Math.min(Math.max(v, min), max);
}

/**
 * 从 env 构建配置快照。预处理逻辑与现行 impersonator.js 一致(原样搬移),
 * 失败(坏 JSON/坏 URL/坏正则/坏引用)抛 Error,由调用方决定启动退出或保留旧配置。
 */
function buildConfig(env) {
    const listen = { host: env.LISTEN_HOST || '127.0.0.1', port: env.LISTEN_PORT || 80 };
    const log = {
        modelMapping: env.LOG_MODEL_MAPPING !== 'false',
        protocolConvert: env.LOG_PROTOCOL_CONVERT !== 'false',
        rateLimit: env.LOG_RATE_LIMIT !== 'false',
        bufferSize: intEnv(env.LOG_BUFFER_SIZE, 1000, 100, 100000, 'LOG_BUFFER_SIZE'),
    };
    const admin = {
        password: env.ADMIN_PASSWORD || '',
        cookieSecure: env.ADMIN_COOKIE_SECURE === 'true',
        sudoPassword: env.SUDO_PASSWORD || '',
    };
    const capture = {
        dir: env.CAPTURE_DIR || '',
        maxBody: intEnv(env.CAPTURE_MAX_BODY, 1048576, 1024, 104857600, 'CAPTURE_MAX_BODY', true),
        maxFileSize: intEnv(env.CAPTURE_MAX_FILE_SIZE, 104857600, 1048576, 4294967296, 'CAPTURE_MAX_FILE_SIZE'),
        keepDays: intEnv(env.CAPTURE_KEEP_DAYS, 7, 1, 365, 'CAPTURE_KEEP_DAYS'),
    };

    let backends = {};
    let endpoints = [];
    try {
        backends = JSON.parse(env.BACKENDS || '{}');
        endpoints = JSON.parse(env.ENDPOINTS || '[]');
    } catch (e) {
        throw new Error(`配置文件解析失败: ${e.message}`);
    }

    // 设置默认 protocol
    Object.keys(backends).forEach(id => {
        backends[id].protocol = backends[id].protocol || 'openai';
    });
    endpoints.forEach(ep => {
        ep.protocol = ep.protocol || 'openai';
        if (ep.path === '/_admin' || ep.path.startsWith('/_admin/')) {
            console.warn(`[${new Date().toISOString()}] 端点 [${ep.path}] 与管理页面路径冲突,该端点将被管理分支遮蔽`);
        }
    });

    // 预编译正则 & responseModel 校验
    endpoints.forEach(ep => {
        if (ep.mappings) {
            ep.mappings.forEach(m => {
                try {
                    m.regex = new RegExp(m.pattern);
                } catch (e) {
                    throw new Error(`端点 [${ep.path}] mappings 正则编译失败 [${m.pattern}]: ${e.message}`);
                }
            });
        }
        if (ep.responseModel && !RESPONSE_MODEL_MODES.includes(ep.responseModel)) {
            console.warn(`[${new Date().toISOString()}] 端点 [${ep.path}] responseModel 取值无效: ${ep.responseModel},回退为 upstream`);
            delete ep.responseModel;
        }
    });

    // 解析后端 target 为结构化配置
    Object.keys(backends).forEach(id => {
        const backend = backends[id];
        let targetUrl = backend.target;
        if (!targetUrl.match(/^https?:\/\//)) targetUrl = 'https://' + targetUrl;
        let parsed;
        try {
            parsed = new URL(targetUrl);
        } catch (e) {
            throw new Error(`后端URL解析失败 [${id}]: ${backend.target}`);
        }
        backend._protocol = parsed.protocol; // 'http:' or 'https:'
        backend._hostname = parsed.hostname;
        backend._port = parsed.port || (parsed.protocol === 'https:' ? 443 : 80);
        backend._basePath = parsed.pathname.replace(/\/$/, ''); // 移除末尾斜杠
    });

    // 引用完整性:endpoint 引用的后端 id 必须存在于 BACKENDS(把运行时 502 提前到配置期)
    endpoints.forEach(ep => {
        const refs = [ep.default_backend, ...(ep.mappings || []).map(m => m.target_backend)];
        for (const ref of refs) {
            if (ref != null && !Object.hasOwn(backends, ref)) {
                throw new Error(`端点 [${ep.path}] 引用了未定义的后端 [${ref}]`);
            }
        }
    });

    return { listen, log, admin, capture, backends, endpoints };
}

module.exports = { parseEnvFile, mergeEnvFirstWins, SENSITIVE_KEYS, buildConfig };
