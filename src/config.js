// config.js — env 文件解析与配置快照构建(配置热重载的基础模块)
// 职责:parseEnvFile(systemd EnvironmentFile 风格)、mergeEnvFirstWins(前者为准分层 + 敏感 key 限位 + 保留键拒绝)、
//       buildConfig(配置预处理与校验,失败抛错,由调用方决定退出或保留旧配置)

const { parsePeakConfig } = require('./peak'); // peak 配置校验/解析(零依赖纯函数,无循环引用)
const { HOLIDAY_CN_URL } = require('./holidays'); // holiday-cn 缺省数据源 URL 模板(未配置时兜底;holidays 不 require config,无循环引用)

// 敏感 key:只允许出现在 ENV_FILE 列表第一个文件(或 unit 环境);
// 出现在其后文件(常为可写文件)即视为配置错误/篡改,合并时抛错拒绝
const SENSITIVE_KEYS = ['BACKENDS', 'ADMIN_PASSWORD', 'ADMIN_COOKIE_SECURE', 'LISTEN_HOST', 'LISTEN_PORT', 'ENV_FILE', 'ENDPOINTS_FILE', 'SUDO_PASSWORD', 'CAPTURE_DIR'];

// 保留 key:BACKEND_PEAKS 仅由 ENDPOINTS_FILE 注入(端点文件 backendPeaks 顶替 env 各后端 peak),
// 任何 env 层(含第一文件)或进程 env 手写即配置错误,合并时抛错拒绝
const RESERVED_KEYS = ['BACKEND_PEAKS'];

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
 * 保留 key(BACKEND_PEAKS)出现在任何层(含第一文件)或 baseEnv → 抛错:该键仅由 ENDPOINTS_FILE
 * 注入后写入 mergedEnv,env 手写即配置错误(即便同名定义会被靠前层忽略也拒绝)。
 */
function mergeEnvFirstWins(baseEnv, layers) {
    const out = {};
    const layerList = Array.isArray(layers) ? layers : [layers]; // 裸对象层按单层处理(约定传数组)
    layerList.forEach((layer, idx) => {
        for (const key of Object.keys(layer)) {
            if (RESERVED_KEYS.includes(key)) {
                throw new Error(`保留键 [${key}] 仅由 ENDPOINTS_FILE 注入,不得写在 env 文件或进程环境`);
            }
            if (idx >= 1 && SENSITIVE_KEYS.includes(key)) {
                throw new Error(`敏感 key [${key}] 只允许出现在 ENV_FILE 列表第一个文件`);
            }
            if (!Object.hasOwn(out, key)) out[key] = layer[key];
        }
    });
    for (const key of Object.keys(baseEnv)) {
        if (RESERVED_KEYS.includes(key)) {
            throw new Error(`保留键 [${key}] 仅由 ENDPOINTS_FILE 注入,不得写在 env 文件或进程环境`);
        }
        if (!Object.hasOwn(out, key)) out[key] = baseEnv[key];
    }
    return out;
}

// responseModel 合法取值:upstream=透传上游返回的模型名(默认) / requested=改写为客户端请求名
const RESPONSE_MODEL_MODES = ['upstream', 'requested'];
// 映射级协议覆盖合法取值(经别名归一后)
const MAP_PROTOCOLS = ['openai', 'anthropic', 'openai-responses'];

/**
 * 数值 env 解析:未设置静默取默认;设置但非法(非严格整数形态如 '100abc'/'1e3',或 strict 时越出 [min,max])
 * → 回退默认并 warn;否则钳制 [min,max]。
 * strict 用于 CAPTURE_MAX_BODY:越界视为无效配置直接回退默认(spec:非法/越界值回退默认并 warn),
 * 其余字段越界按钳制归位。
 * allowUnlimited:额外接受哨兵值 -1 原样返回(不截断,不受 [min,max] 约束与钳制)。
 */
function intEnv(raw, def, min, max, name, strict, allowUnlimited = false) {
    if (raw === undefined) return def;
    // 严格整数形态校验:parseInt 宽松('100abc'→100、'1e3'→1),先以正则拒尾部垃圾再解析
    const v = /^-?\d+$/.test(raw) ? parseInt(raw, 10) : NaN;
    const isUnlimited = allowUnlimited && v === -1;
    if (Number.isNaN(v) || (strict && !isUnlimited && (v < min || v > max))) {
        console.warn(`[${new Date().toISOString()}] 配置 ${name}=${raw} 无效,回退默认 ${def}`);
        return def;
    }
    if (isUnlimited) return -1; // 不截断哨兵：原样返回，不进钳制
    return Math.min(Math.max(v, min), max);
}

// HOLIDAY_CN_SOURCE 源数上限:封顶最坏情形的逐源重试链长度与单条校验报错的体积
const HOLIDAY_SOURCE_MAX = 5;

/**
 * 解析 HOLIDAY_CN_SOURCE env 值 → { sources, raw }(holidaySource 快照)。
 * 逗号分隔 1..HOLIDAY_SOURCE_MAX 个数据源按序回退:按逗号切分、两端空白裁剪、空段丢弃;
 * 切分后为空(未设置/空串/仅逗号空白)→ 缺省单网络源 HOLIDAY_CN_URL,raw 为空串。
 * 逐源判型:http(s):// 开头为网络源(scheme 不区分大小写,判型用、值原样保留不归一),须含 {year} 占位符;其余为本地源目录,须绝对路径
 * (systemd 部署无 cwd 保证)。违规抛 Error,消息以键名 HOLIDAY_CN_SOURCE 开头。
 * 配置期只校验形态,不做目录存在性 IO(缺失/不可读留给运行期按年处理)。
 * 各源元素的 raw 为该项裁剪后的原值,外层 raw 为 env 原值(reload 以整串 raw 比对变更)。
 */
function parseHolidaySourceEnv(raw) {
    const value = typeof raw === 'string' ? raw : '';
    const items = value.split(',').map(s => s.trim()).filter(s => s.length > 0);
    if (items.length === 0) {
        return { sources: [{ type: 'network', urlTemplate: HOLIDAY_CN_URL, raw: '' }], raw: '' };
    }
    if (items.length > HOLIDAY_SOURCE_MAX) {
        throw new Error(`HOLIDAY_CN_SOURCE 源数超上限 ${HOLIDAY_SOURCE_MAX}(实为 ${items.length} 个)`);
    }
    const sources = items.map((item) => {
        if (/^https?:\/\//i.test(item)) {
            if (!item.includes('{year}')) {
                throw new Error(`HOLIDAY_CN_SOURCE 网络源须含 {year} 占位符 [${item}]`);
            }
            return { type: 'network', urlTemplate: item, raw: item };
        }
        if (!item.startsWith('/')) {
            throw new Error(`HOLIDAY_CN_SOURCE 本地源须为绝对路径(systemd 部署无 cwd 保证) [${item}]`);
        }
        return { type: 'local', dir: item, raw: item };
    });
    return { sources, raw: value };
}

/**
 * 从 env 构建配置快照。预处理逻辑与现行 impersonator.js 一致(原样搬移),
 * 失败(坏 JSON/坏 URL/坏正则/坏引用/坏 peak/坏 HOLIDAY_CN_SOURCE/保留键手写)抛 Error,由调用方决定启动退出或保留旧配置。
 * peak 三层解析:backends[id]._peak / endpoints[*]._peak / mappings[*]._peak(详见各段注释),
 * 返回对象附 peakBackendSource('file'|'env')与 peakOverriddenEnv(文件模式下被覆盖的 env peak,仅供展示)。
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
        maxBody: intEnv(env.CAPTURE_MAX_BODY, -1, 1024, 104857600, 'CAPTURE_MAX_BODY', true, true),
        maxFileSize: intEnv(env.CAPTURE_MAX_FILE_SIZE, 104857600, 1048576, 4294967296, 'CAPTURE_MAX_FILE_SIZE'),
        keepDays: intEnv(env.CAPTURE_KEEP_DAYS, 7, 1, 365, 'CAPTURE_KEEP_DAYS'),
    };
    // holiday-cn 数据源快照(逗号分隔多源按序回退):sources 供 createHolidayCalendar 消费,
    // raw 供 reload 以整串比对变更
    const holidaySource = parseHolidaySourceEnv(env.HOLIDAY_CN_SOURCE);

    let backends = {};
    let endpoints = [];
    try {
        backends = JSON.parse(env.BACKENDS || '{}');
        endpoints = JSON.parse(env.ENDPOINTS || '[]');
    } catch (e) {
        throw new Error(`配置文件解析失败: ${e.message}`);
    }

    // 端点协议值归一表:所有历史拼写（openai/anthropic/anthropic2openai）→ 现行值（读取兼容,
    // 网页保存落盘即现行值）;未知值按 passthrough 处理（与旧「非 anthropic 即透传」行为一致）。
    const PROTOCOL_ALIASES = {
        openai: 'passthrough',
        anthropic: 'anthropic-compat',
        'anthropic2openai': 'anthropic-compat',
        passthrough: 'passthrough',
        'anthropic-compat': 'anthropic-compat',
    };

    // 设置默认 protocol
    Object.keys(backends).forEach(id => {
        backends[id].protocol = backends[id].protocol || 'openai';
    });
    // 后端协议别名归一：responses 是 openai-responses 的简写；未知值原样保留
    // （按自有键查表，避免 constructor/toString 等原型键命中函数）
    const BACKEND_PROTOCOL_ALIASES = { responses: 'openai-responses' };
    Object.keys(backends).forEach(id => {
        const protocol = backends[id].protocol;
        backends[id].protocol = Object.hasOwn(BACKEND_PROTOCOL_ALIASES, protocol)
            ? BACKEND_PROTOCOL_ALIASES[protocol]
            : protocol;
    });
    // 端点禁用标记校验：disabled 只接受布尔（键缺席 = 启用，不物化默认）；
    // 运行期各读取点一律按布尔真值判定（本处从严校验，不接受字符串 "true" 等）
    endpoints.forEach(ep => {
        if (ep.disabled !== undefined && typeof ep.disabled !== 'boolean') {
            throw new Error(`端点 [${ep.path}] disabled 须为布尔值`);
        }
    });
    // 端点别名(alias_target)校验:必须按原始输入、协议归一之前判定(归一后 protocol 一律物化为
    // passthrough/anthropic-compat,无法再区分声明与默认)。别名是薄指针,行为字段继承目标端点:
    // 等价默认值放行,实质覆盖拒载;随后校验引用完整性(目标存在、非别名、非自身)与前缀重叠告警。
    const isAlias = (ep) => ep.alias_target !== undefined && ep.alias_target !== null;
    endpoints.forEach(ep => {
        if (!isAlias(ep)) return;
        if (typeof ep.alias_target !== 'string') {
            throw new Error(`端点 [${ep.path}] alias_target 须为字符串`);
        }
        // 别名 default_backend 空串等价缺省(与校验放行口径一致):归一为 delete,
        // 避免后续既有后端引用检查以「引用了未定义的后端 []」误拒载。非别名端点保持既有行为
        if (ep.default_backend === '') delete ep.default_backend;
        const overrides = [];
        if (ep.protocol != null) {
            const normalized = Object.hasOwn(PROTOCOL_ALIASES, ep.protocol)
                ? PROTOCOL_ALIASES[ep.protocol]
                : 'passthrough';
            if (normalized !== 'passthrough') overrides.push('protocol');
        }
        if (ep.mappings != null && !(Array.isArray(ep.mappings) && ep.mappings.length === 0)) overrides.push('mappings');
        if (ep.default_backend != null && ep.default_backend !== '') overrides.push('default_backend');
        if (ep.responseModel != null && ep.responseModel !== 'upstream') overrides.push('responseModel');
        if (ep.peak != null) overrides.push('peak');
        if (ep.maxRetryAfter != null) overrides.push('maxRetryAfter');
        if (overrides.length > 0) {
            throw new Error(`端点 [${ep.path}] 为别名端点(alias_target=${JSON.stringify(ep.alias_target)}),不得声明继承类字段: ${overrides.join(', ')}`);
        }
    });
    endpoints.forEach(ep => {
        if (!isAlias(ep)) return;
        const target = endpoints.find(e => e.path === ep.alias_target);
        if (!target) {
            throw new Error(`端点 [${ep.path}] alias_target [${ep.alias_target}] 未指向已存在的端点`);
        }
        if (ep.alias_target === ep.path || isAlias(target)) {
            throw new Error(`端点 [${ep.path}] alias_target [${ep.alias_target}] 指向了别名端点或自身(不支持别名链与环)`);
        }
    });
    // 别名 path 与其它端点 path 前缀重叠(双向 startsWith):首中语义下可能遮蔽,仅告警不拒绝
    for (let i = 0; i < endpoints.length; i++) {
        for (let j = i + 1; j < endpoints.length; j++) {
            if (!isAlias(endpoints[i]) && !isAlias(endpoints[j])) continue;
            const a = endpoints[i].path;
            const b = endpoints[j].path;
            if (typeof a === 'string' && typeof b === 'string' && (a.startsWith(b) || b.startsWith(a))) {
                console.warn(`[${new Date().toISOString()}] 端点 [${a}] 与端点 [${b}] path 前缀重叠(首中语义下可能遮蔽)`);
            }
        }
    }

    // 端点协议值归一(见上 PROTOCOL_ALIASES 注释):现行语义 passthrough = 所有格式原样透传(零转换);
    // anthropic-compat = 该端点兼容 Anthropic 入站(Anthropic 形态翻译为 OpenAI 发上游,OpenAI 形态透传)
    endpoints.forEach(ep => {
        ep.protocol = Object.hasOwn(PROTOCOL_ALIASES, ep.protocol)
            ? PROTOCOL_ALIASES[ep.protocol]
            : 'passthrough';
        ep._peak = parsePeakConfig(ep.peak, `端点 [${ep.path}]`);
        if (ep.path === '/_admin' || ep.path.startsWith('/_admin/')) {
            console.warn(`[${new Date().toISOString()}] 端点 [${ep.path}] 与管理页面路径冲突,该端点将被管理分支遮蔽`);
        }
    });

    // peak 三层解析之后端层(两模式):BACKEND_PEAKS(保留键)在 env 出现 = ENDPOINTS_FILE 已注入
    // 文件 backendPeaks——文件优先,env 各后端 peak 全部不生效(非空者解析后记入 peakOverriddenEnv 供展示);
    // 否则 env 模式,BACKENDS[*].peak 原样生效。endpoint/mapping 两级不区分模式,各自 peak 字段已在上方解析。
    let peakBackendSource = 'env';
    const peakOverriddenEnv = {};
    if (env.BACKEND_PEAKS !== undefined) {
        peakBackendSource = 'file';
        let filePeaks;
        try {
            filePeaks = JSON.parse(env.BACKEND_PEAKS || '{}');
        } catch (e) {
            throw new Error(`BACKEND_PEAKS 解析失败: ${e.message}`);
        }
        if (!filePeaks || typeof filePeaks !== 'object' || Array.isArray(filePeaks)) {
            throw new Error('BACKEND_PEAKS 须为 {后端id: peak} 对象');
        }
        // 引用完整性:backendPeaks 每个 key 必须是已定义后端(配置期报错而非运行期静默失效)
        for (const id of Object.keys(filePeaks)) {
            if (!Object.hasOwn(backends, id)) {
                throw new Error(`backendPeaks 引用了未定义的后端 [${id}]`);
            }
        }
        Object.keys(backends).forEach(id => {
            const envPeak = backends[id].peak;
            // 被覆盖的 env peak 仅作展示,但解析失败同样拒绝启动——label 注明来源便于定位(T2-2)
            if (envPeak != null) peakOverriddenEnv[id] = parsePeakConfig(envPeak, `后端 [${id}]（env peak，被文件覆盖）`);
            const filePeak = Object.hasOwn(filePeaks, id) ? filePeaks[id] : null;
            backends[id].peak = filePeak; // 生效原始值替换为文件形态(无文件项 → null 不限制)
            backends[id]._peak = parsePeakConfig(filePeak, `后端 [${id}]（backendPeaks）`);
        });
    } else {
        Object.keys(backends).forEach(id => {
            backends[id]._peak = parsePeakConfig(backends[id].peak, `后端 [${id}]`); // env 模式无括号注
        });
    }

    // 预编译正则 & responseModel 校验
    endpoints.forEach(ep => {
        if (ep.mappings) {
            ep.mappings.forEach(m => {
                if (m.disabled !== undefined && typeof m.disabled !== 'boolean') {
                    throw new Error(`端点 [${ep.path}] 映射 [${m.pattern}] disabled 须为布尔值`);
                }
                m._peak = parsePeakConfig(m.peak, `端点 [${ep.path}] 映射 [${m.pattern}]`);
                try {
                    m.regex = new RegExp(m.pattern);
                } catch (e) {
                    throw new Error(`端点 [${ep.path}] mappings 正则编译失败 [${m.pattern}]: ${e.message}`);
                }
                if (m.target_protocol == null) {
                    delete m.target_protocol; // 缺省/null = 跟随后端 protocol
                } else {
                    const tp = Object.hasOwn(BACKEND_PROTOCOL_ALIASES, m.target_protocol)
                        ? BACKEND_PROTOCOL_ALIASES[m.target_protocol] : m.target_protocol;
                    if (!MAP_PROTOCOLS.includes(tp)) {
                        throw new Error(`端点 [${ep.path}] 映射 [${m.pattern}] target_protocol 取值无效: ${m.target_protocol}`);
                    }
                    m.target_protocol = tp;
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

    // 任一层存在生效 _peak 即 true(T4-1):impersonator.js 闸门据此在无 peak 部署上短路,
    // 非幂等请求零候选数组/闭包分配;peakOverriddenEnv 的被覆盖条目不生效,不计入;
    // 禁用端点/映射不参与请求闸门,其 peak 同样不计入。
    const peakHasAny = Object.values(backends).some(b => b._peak)
        || endpoints.some(ep => !ep.disabled && (ep._peak || (ep.mappings || []).some(m => !m.disabled && m._peak)));

    return { listen, log, admin, capture, holidaySource, backends, endpoints, peakBackendSource, peakOverriddenEnv, peakHasAny };
}

module.exports = { parseEnvFile, mergeEnvFirstWins, SENSITIVE_KEYS, RESERVED_KEYS, buildConfig };
