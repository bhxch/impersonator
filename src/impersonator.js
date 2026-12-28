// Agent Safe Server - 高级出口伪装代理 (Bun 极致伪装版)
// 功能：保留原始 Header 大小写与顺序、镜像凭据方案前缀、极致性能转发

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PassThrough } = require('stream');
const converter = require('./converter');
const admin = require('./admin');
const logbuf = require('./logbuf');
const store = require('./endpoints-store');
const capture = require('./capture');
const archive = require('./capture-archive');
const peak = require('./peak');
const codec = require('./body-codec');
const { MAX_BODY_SIZE } = codec; // readBody 的全量缓冲上限（唯一出处 body-codec）
const jsonScan = require('./viewer/json-scan'); // 请求侧严格 JSON 校验/顶层 model 扫描（档2/3 判定与 splice 定位）
const holidays = require('./holidays'); // 中国法定节假日日历(工厂消费:实例由 holidayCal 持有)

// --- 1. 配置加载(快照) ---
const configMod = require('./config');
const ADMIN_COOKIE = 'admin_session';
const SUDO_COOKIE = 'admin_sudo';
// 浏览器共享模块白名单：src/viewer/ 下的纯逻辑模块直接发给浏览器，
// node 单测与页面共用同一份实现。仅白名单文件名，不按路径拼接（无穿越面），
// 绝不暴露整个 src/（含服务端配置代码）。
const VIEWER_MODULES = ['json-scan', 'sse-assemble', 'families'];

// 配置代数(rev):启动秒级时间戳 + 成功重载计数;reload 失败保旧配置时代数不变,
// 管理接口以 currentRev() 做乐观并发校验(陈旧 rev 的写入会被拒绝)
const bootTs = Math.floor(Date.now() / 1000);
let revCounter = 0;
function currentRev() { return `${bootTs}-${revCounter}`; }

// 按 ENV_FILE 列表(冒号分隔,前者为准)读取全部 env 文件;
// ENV_FILE 未设置时不读任何文件(= spec 现状:直接用进程 env,手动运行不受影响;
// 不做默认路径回退——同目录残留文件会静默覆盖显式 env)
function readEnvFiles() {
    const list = process.env.ENV_FILE
        ? process.env.ENV_FILE.split(':').map(s => s.trim()).filter(Boolean)
        : [];
    const parsed = [], failures = [];
    for (const f of list) {
        try { parsed.push({ path: f, env: configMod.parseEnvFile(fs.readFileSync(f, 'utf8'), m => console.warn(`[${new Date().toISOString()}] ${f}: ${m}`)) }); }
        catch (e) { failures.push(`${f}: ${e.message}`); }
    }
    return { parsed, failures };
}

// 读 ENDPOINTS_FILE 指向的端点文件(裸文本,JSON 合法性与形态由 parseEndpointsFileText 校验)。
// 返回 {content} 成功 / {missing} 文件不存在 / {error} 存在但不可读;
// 不做 ENOENT 回退——显式配置了文件路径而文件缺失即配置错误(先配键后建文件不再可用)。
function readEndpointsFile(file) {
    let content;
    try {
        content = fs.readFileSync(file, 'utf8');
    } catch (e) {
        if (e.code === 'ENOENT') return { missing: file };
        return { error: `${file}: ${e.message}` };
    }
    return { content };
}

// env 层 BACKENDS 任一后端含自有 peak 属性 → true(供 ENDPOINTS_FILE 覆盖告警);
// 解析失败 → false:坏 BACKENDS 稍后由 buildConfig 拒掉,告警助手不越权报错。
// 数组形态 → false:此处不判其合法性(数组元素上的 peak 属性不构成"env 后端写了 peak",
// 先发"peak 不再生效"告警只会误导排查);合法性由 buildConfig 自行处置,现行为静默接受。
// 只看后端级:端点/映射级 peak 不受 ENDPOINTS_FILE 模式影响(config.js 两模式均解析)。
function envBackendsHavePeak(mergedEnv) {
    try {
        const backends = JSON.parse(mergedEnv.BACKENDS);
        if (Array.isArray(backends)) return false; // T3-4:数组防护
        return Object.values(backends).some(b => b && typeof b === 'object' && Object.hasOwn(b, 'peak'));
    } catch (e) {
        return false;
    }
}

// reloadEndpointsOnly 的 env 层基线(启动/成功 merge 时刷新,值全为字符串的浅拷贝快照)
let lastMergedEnv = null;

// 读 env 层并合并(SIGHUP 重载与网页保存共用同一条路径,消除两处平行实现的漂移):
// 返回 { parsed, failures, mergedEnv };mergeEnvFirstWins 抛错(敏感 key 违规放置)原样上抛,
// 由调用方按各自语义处置(reload 保旧 / 保存 500 拒写盘)。
// 完整合并成功时刷新 lastMergedEnv(reload-endpoints 专用基线):ENV_FILE 存在却全部不可读
// 的降级态不记录——那会把基线回落到裸进程 env,丢失文件层配置(如文件层的 ADMIN_PASSWORD)。
function buildMergedEnv() {
    const { parsed, failures } = readEnvFiles();
    const mergedEnv = configMod.mergeEnvFirstWins(process.env, parsed.map(p => p.env));
    if (failures.length === 0 && !(process.env.ENV_FILE && parsed.length === 0)) {
        lastMergedEnv = { ...mergedEnv }; // 值全为字符串,浅拷贝即独立快照
    }
    return { parsed, failures, mergedEnv };
}

// "ENDPOINTS_FILE 已配置"(config 路由的 endpointsFileAvailable):与 applyEndpointsFile 同源读
// mergedEnv——ENDPOINTS_FILE 属敏感 key,写在 ENV_FILE 第一文件是合法部署,进程 env 不一定有;
// 每次构建 merged env 时刷新,reload 后反映最新合并结果
let endpointsFileAvailable = false;

// 把 ENDPOINTS_FILE 内容套用到合并 env 上(覆盖任何来源的 ENDPOINTS)。
// ENDPOINTS_FILE 属第一文件敏感键:直接读 merged env(进程 env/第一文件值已并入),不走文件层覆盖。
// 文件缺失/不可读/形态无效/坏 JSON 抛错,由调用方决定语义:启动退出,reload 保旧;
// env 层同有 ENDPOINTS 时告警被覆盖,env 各后端写了 peak 时告警不再生效(后端级一律以文件为准)。
function applyEndpointsFile(mergedEnv) {
    endpointsFileAvailable = !!mergedEnv.ENDPOINTS_FILE;
    const file = mergedEnv.ENDPOINTS_FILE;
    if (!file) return; // 未配置 → 行为与现状完全一致(ENDPOINTS 按原有层序生效)
    if (mergedEnv.ENDPOINTS !== undefined) {
        console.warn(`[${new Date().toISOString()}] ENDPOINTS_FILE=${file} 已配置,覆盖 env 层的 ENDPOINTS`);
    }
    const r = readEndpointsFile(file);
    if (r.missing) throw new Error(`ENDPOINTS_FILE 不存在: ${r.missing}`);
    if (r.error) throw new Error(`ENDPOINTS_FILE 读取失败: ${r.error}`);
    // 形态解析(旧数组 → backendPeaks:{}):坏形态与坏 JSON 同语义,在此抛错
    const parsed = store.parseEndpointsFileText(r.content);
    if (envBackendsHavePeak(mergedEnv)) {
        console.warn(`[${new Date().toISOString()}] ENDPOINTS_FILE=${file} 已配置,env 层 BACKENDS[*].peak 不再生效`);
    }
    mergedEnv.ENDPOINTS = JSON.stringify(parsed.endpoints);
    mergedEnv.BACKEND_PEAKS = JSON.stringify(parsed.backendPeaks); // 始终注入:键存在即文件模式(config.js)
}

let config; // 配置快照;SIGHUP 热重载时整体替换
try {
    const { parsed, failures } = readEnvFiles();
    if (failures.length) throw new Error(failures.join('; ')); // 启动时任一文件失败即退出
    const mergedEnv = configMod.mergeEnvFirstWins(process.env, parsed.map(p => p.env));
    lastMergedEnv = { ...mergedEnv }; // 启动基线:reloadEndpointsOnly 的 env 层认知起点
    applyEndpointsFile(mergedEnv);
    config = configMod.buildConfig(mergedEnv);
} catch (e) {
    console.error(`[${new Date().toISOString()}] 配置解析失败: ${e.message}`);
    process.exit(1);
}

// --- 1.05 节假日日历持有者:以当前配置的数据源构造日历实例,全部调用点(status/闸门/赦免/
// Retry-After)读此持有者,不再引用 holidays 模块单例。reload 比对 holidaySource.raw 变更时
// 整体重建(旧实例连同在途拉取一并弃用);重建后至数据就绪前 isOffDay 对缺失年份返回 null,
// 闸门按「未知照拦」降级,计费安全方向不变
let holidayCal = holidays.createHolidayCalendar(config.holidaySource.sources);

// 节假日日历后台拉取(peak holiday:'cn' 数据源):取当年+次年,启动与 reload 换源后立即执行,
// 之后每 24h 硬刷新。纯异步旁路:失败不抛出、不影响转发。日志分级:lastError → warn(全源
// 聚合错误,真实故障要响,保留「按普通日照拦」尾注);pending → info(次年未公布属预期态,
// 追加中性 info 不告警);无错误时照常输出就绪摘要(措辞不变)。
function holidayTick() {
    const cal = holidayCal; // 捕获当时实例:在途 tick 不受换源 reload 影响,日志不串实例
    const now = new Date();
    cal.refreshYears(now.getFullYear(), now.getFullYear() + 1).then(() => {
        const st = cal.status();
        if (st.lastError) {
            console.warn(`[${new Date().toISOString()}] 节假日日历拉取失败(holiday-cn): ${st.lastError.year} ${st.lastError.message}——按普通日照拦`);
            return;
        }
        console.log(`[${new Date().toISOString()}] 节假日日历就绪: ${st.offDays.length} 个休息日(${st.years.map(x => x.year).join('/')})`);
        if (st.pending.length) {
            console.log(`[${new Date().toISOString()}] 节假日 ${st.pending.join('/')} 未公布,按日历推断(周末放行/工作日照拦)`);
        }
    });
}

// --- 1.1 日志环形缓冲:config 快照可用后安装(seq 纪元从 0 开始);
// 运行期只 reset 不 install——install 会清缓冲并归零 seq,错乱增量拉取的客户端 ---
logbuf.install(config.log.bufferSize);

// --- 1.5 配置热重载(SIGHUP,全部同步) ---
function refreshAdminHtml() {
    try {
        ADMIN_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
    } catch (e) {
        console.warn(`[${new Date().toISOString()}] admin.html 重读失败,保留旧内容: ${e.message}`);
    }
}

// 新配置应用尾段(全量 reload 与仅端点 reload 共用):审计 diff(路由/鉴权变更可见,不静默
// 生效)+ 单次赋值原子替换 + rev 推进 + 日志缓冲容量调整 + 管理页面重读 + 节假日换源热切换。
// 调用方保证 next 已通过 buildConfig 校验;失败路径(保旧)不进入本函数
function applyNewConfig(next) {
    const oldPaths = new Set(config.endpoints.map(ep => ep.path));
    const newPaths = new Set(next.endpoints.map(ep => ep.path));
    const added = [...newPaths].filter(p => !oldPaths.has(p));
    const removed = [...oldPaths].filter(p => !newPaths.has(p));
    if (added.length || removed.length) {
        const parts = [...added.map(p => '+' + p), ...removed.map(p => '-' + p)].join(' ');
        console.log(`[${new Date().toISOString()}] 端点变更: ${parts}`);
    }
    const authState = (ep) => !!(ep.inboundBearer || ep.inboundApiKey);
    const oldAuth = new Map(config.endpoints.map(ep => [ep.path, authState(ep)]));
    const authChanged = next.endpoints
        .filter(ep => oldAuth.has(ep.path) && oldAuth.get(ep.path) !== authState(ep))
        .map(ep => ep.path);
    if (authChanged.length) console.log(`[${new Date().toISOString()}] 鉴权变更: ${authChanged.join(' ')}`);
    // 别名指向变更审计:旧别名(path -> alias_target)与新配置比较,指向发生变化的旧别名端点留痕
    const aliasTargetOf = (eps) => new Map(eps
        .filter(ep => typeof ep.alias_target === 'string' && ep.alias_target !== '')
        .map(ep => [ep.path, ep.alias_target]));
    const oldAliasTargets = aliasTargetOf(config.endpoints);
    const newAliasTargets = aliasTargetOf(next.endpoints);
    const newPathSet = new Set(next.endpoints.map(ep => ep.path));
    const aliasChanged = [...oldAliasTargets]
        .filter(([p, t]) => newPathSet.has(p) && newAliasTargets.get(p) !== t)
        .map(([p, t]) => `${p} ${t} -> ${newAliasTargets.has(p) ? newAliasTargets.get(p) : '(非别名)'}`);
    if (aliasChanged.length) console.log(`[${new Date().toISOString()}] 别名指向变更: ${aliasChanged.join(', ')}`);
    // 禁用状态变更审计：两端都存在的端点按 path 比较；映射按 (pattern, 出现次序) 配对
    const disabledLabel = (v) => (v ? '禁用' : '启用');
    const oldEpByPath = new Map(config.endpoints.map(ep => [ep.path, ep]));
    const disabledChanges = [];
    for (const ep of next.endpoints) {
        const prev = oldEpByPath.get(ep.path);
        if (!prev) continue;
        if (!!prev.disabled !== !!ep.disabled) {
            disabledChanges.push(`端点 ${ep.path} ${disabledLabel(prev.disabled)}->${disabledLabel(ep.disabled)}`);
        }
        if (!Array.isArray(prev.mappings) || !Array.isArray(ep.mappings)) continue;
        const oldByPattern = new Map();
        for (const m of prev.mappings) {
            if (!oldByPattern.has(m.pattern)) oldByPattern.set(m.pattern, []);
            oldByPattern.get(m.pattern).push(m);
        }
        const newCounts = new Map();
        for (const m of ep.mappings) {
            const nth = newCounts.get(m.pattern) || 0;
            newCounts.set(m.pattern, nth + 1);
            const pm = (oldByPattern.get(m.pattern) || [])[nth];
            if (!pm || !!pm.disabled === !!m.disabled) continue;
            disabledChanges.push(`映射 ${ep.path} :: ${m.pattern} ${disabledLabel(pm.disabled)}->${disabledLabel(m.disabled)}`);
        }
    }
    if (disabledChanges.length) console.log(`[${new Date().toISOString()}] 禁用状态变更: ${disabledChanges.join(', ')}`);
    const prevHolidayRaw = config.holidaySource.raw; // 换源比对基准:须在赋值前捕获旧快照 raw
    config = next; // 单次赋值原子替换;在途请求持旧快照跑完,新请求用新配置
    revCounter++; // 新配置代数生效;上面的失败路径不经过此处,rev 保持不变
    // reload 亦清空网页日志环形缓冲（spec §5.5 字面仅明定进程重启清空，此处为有意偏离，
    // 已在 README 挑明）：seq 单调不归零，增量客户端按 since 续拉无感，仅旧条目不再可见
    logbuf.reset(next.log.bufferSize); // 容量随新配置调整
    refreshAdminHtml();
    // 换源热重载:raw 整串比对,变更即重建空实例并立即异步重拉(fire-and-forget,不等 24h
    // tick;失败走 holidayTick 内日志分级);未变则保留实例,避免无谓重拉
    if (next.holidaySource.raw !== prevHolidayRaw) {
        console.log(`[${new Date().toISOString()}] 节假日数据源变更: ${next.holidaySource.sources.length} 个源,重建日历并立即重拉`);
        holidayCal = holidays.createHolidayCalendar(next.holidaySource.sources);
        holidayTick();
    }
}

function reloadConfig() {
    let parsed, failures, mergedEnv;
    try { ({ parsed, failures, mergedEnv } = buildMergedEnv()); }
    catch (e) {
        // 敏感 key 违规放置等 env 层合并错误在此被拒,保旧
        console.error(`[${new Date().toISOString()}] 配置重载失败,保留旧配置: ${e.message}`);
        return;
    }
    // 部分失败:不套用残缺配置(对齐 nginx),保留旧配置并指明出错文件
    if (failures.length && parsed.length) {
        console.error(`[${new Date().toISOString()}] 配置重载中止,文件读取失败,保留旧配置: ${failures.join('; ')}`);
        return;
    }
    // 全部不可读且 ENV_FILE 有值:维持降级(对齐 nginx,杜绝以部分残缺的文件层重载),
    // 仅刷新管理页面
    if (!parsed.length && process.env.ENV_FILE) {
        console.warn(`[${new Date().toISOString()}] ENV_FILE 均不可读,跳过配置重载,仅刷新管理页面`);
        refreshAdminHtml();
        return;
    }
    // 走到这里的 !parsed.length 必为 ENV_FILE 未设的无文件部署:mergedEnv 即进程 env
    // (与启动时的构建路径一致),照常重载——手工编辑 ENDPOINTS_FILE + SIGHUP 因此生效
    let next;
    try {
        applyEndpointsFile(mergedEnv); // ENDPOINTS_FILE 缺失/不可读/坏 JSON 在此被拒,保旧
        next = configMod.buildConfig(mergedEnv);
    } catch (e) {
        // 坏 JSON/坏 URL/坏正则/坏引用/ENDPOINTS_FILE 失败都在此被拒
        console.error(`[${new Date().toISOString()}] 配置重载失败,保留旧配置: ${e.message}`);
        return;
    }
    if (next.listen.host !== config.listen.host || String(next.listen.port) !== String(config.listen.port)) {
        console.warn(`[${new Date().toISOString()}] 监听配置变更需重启才能生效`);
    }
    applyNewConfig(next);
    console.log(`[${new Date().toISOString()}] 配置已重载: ${next.endpoints.length} 个端点, ${Object.keys(next.backends).length} 个后端`);
}
process.on('SIGHUP', reloadConfig);

// 仅重载 ENDPOINTS_FILE(env 层维持最后成功合并的认知):systemd 等托管启动下进程 env
// 已固化,重读 env 文件层既无意义(变更不进进程 env)也易因 env 层偶发问题中止 JSON 生效
// ——agent 改配置 JSON 后的诉求只是「文件内容生效」。env 基线取 lastMergedEnv 浅拷贝
// (值全为字符串,buildConfig 的键覆写不穿透缓存)。
// 校验链(重载前全过,任一失败即拒绝保旧并给出明确错误):文件存在/可读(readEndpointsFile)
// → 形态与 JSON 语法(parseEndpointsFileText)→ 全量配置校验(buildConfig:URL/正则/引用/
// peak 形状等,与保存链同源)。返回 {ok:true, next} | {ok:false, error}——error 为链上首个
// 失败的具体 message(含文件路径/解析位置),供接口原样透传给调用方。
// 保存链(PUT)不走此函数:它必须以最新 env 层校验后才写盘,语义不同
function reloadEndpointsOnly() {
    if (!lastMergedEnv) return { ok: false, error: 'env 合并基线不可用（进程未完成启动）' };
    const mergedEnv = { ...lastMergedEnv };
    let next;
    try {
        applyEndpointsFile(mergedEnv); // ENDPOINTS_FILE 缺失/不可读/坏 JSON/坏形态在此被拒
        next = configMod.buildConfig(mergedEnv);
    } catch (e) {
        console.error(`[${new Date().toISOString()}] 端点配置重载失败,保留旧配置: ${e.message}`);
        return { ok: false, error: e.message };
    }
    applyNewConfig(next);
    console.log(`[${new Date().toISOString()}] 端点配置已重载(仅 ENDPOINTS_FILE,env 层维持原认知): ${next.endpoints.length} 个端点, ${Object.keys(next.backends).length} 个后端`);
    return { ok: true, next };
}

let ADMIN_HTML = null;
try {
    ADMIN_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
} catch (e) {
    console.error(`[${new Date().toISOString()}] admin.html 读取失败，管理页面不可用（代理功能不受影响）: ${e.message}`);
}

/**
 * 读取请求体并限制大小
 */
async function readBody(req) {
    return new Promise((resolve, reject) => {
        let body = [];
        let currentSize = 0;
        req.on('data', chunk => { 
            currentSize += chunk.length;
            if (currentSize > MAX_BODY_SIZE) {
                reject(new Error('Payload too large'));
                return;
            }
            body.push(chunk); 
        });
        req.on('end', () => resolve(Buffer.concat(body)));
        req.on('error', reject);
    });
}

// --- 1.5 管理路由（/_admin） ---
function parseCookies(req) {
    const out = {};
    (req.headers.cookie || '').split(';').forEach(p => {
        const i = p.indexOf('=');
        if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
    });
    return out;
}

function checkAdminAuth(req, cfg) {
    if (!cfg.admin.password) return true; // 未配置口令：内网开放模式
    return admin.verifySession(parseCookies(req)[ADMIN_COOKIE], cfg.admin.password);
}

// --- 登录失败限流：按来源 IP 计数，超阈值后短暂锁定，抵御口令在线爆破 ---
const LOGIN_MAX_FAILS = 5;          // 窗口内允许的连续失败次数
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 失败计数窗口
const LOGIN_LOCK_MS = 5 * 60 * 1000;    // 触发阈值后的锁定时长
const loginFailures = new Map();   // ip -> { count, firstFailAt, lockedUntil }

function loginClientKey(req) {
    // 经反向代理时 remoteAddress 为代理 IP；同一代理下的攻击者会共享计数，属保守方向
    return req.socket.remoteAddress || 'unknown';
}

function isLoginLocked(ip, now) {
    const rec = loginFailures.get(ip);
    if (!rec) return false;
    if (rec.lockedUntil && rec.lockedUntil > now) return true;
    if (rec.lockedUntil && rec.lockedUntil <= now) {
        // 锁定已过期，重置计数
        loginFailures.set(ip, { count: 0, firstFailAt: now, lockedUntil: 0 });
    }
    return false;
}

function recordLoginFailure(ip, now) {
    const rec = loginFailures.get(ip);
    if (!rec || now - rec.firstFailAt > LOGIN_WINDOW_MS) {
        loginFailures.set(ip, { count: 1, firstFailAt: now, lockedUntil: 0 });
        return;
    }
    rec.count += 1;
    if (rec.count >= LOGIN_MAX_FAILS) rec.lockedUntil = now + LOGIN_LOCK_MS;
}

function clearLoginFailures(ip) {
    loginFailures.delete(ip);
}

function adminJson(res, code, obj) {
    res.writeHead(code, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify(obj));
}

// 登录与提权共用的口令校验链：先查 IP 锁定（读 body 之前），再 sha256 + timingSafeEqual 比对；
// 失败计共享限流计数并写 401，成功清零计数。返回 false 表示响应已写完，调用方直接返回。
async function verifyPasswordGate(req, res, password) {
    const ip = loginClientKey(req);
    const now = Date.now();
    if (isLoginLocked(ip, now)) {
        const rec = loginFailures.get(ip);
        const retryAfter = Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000));
        res.writeHead(429, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Retry-After': String(retryAfter),
        });
        res.end(JSON.stringify({ error: 'Too many failed attempts, try again later', retryAfter }));
        return false;
    }
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    const a = crypto.createHash('sha256').update(typeof body.password === 'string' ? body.password : '').digest();
    const b = crypto.createHash('sha256').update(password).digest();
    if (!crypto.timingSafeEqual(a, b)) {
        recordLoginFailure(ip, now);
        adminJson(res, 401, { error: 'Wrong password' });
        return false;
    }
    clearLoginFailures(ip);
    return true;
}

// peak 赦免路由的绑定查找：按 level 遍历对应层，用 peak.bindingKey 重算键匹配（客户端提交的
// key 不被信任为查找索引），返回 parse 后的 _peak；无匹配 → null（once 赦免以此为 404 依据）。
function findBindingPeak(cfg, level, key) {
    if (level === 'backend') {
        for (const [id, b] of Object.entries(cfg.backends)) {
            if (b._peak && peak.bindingKey('backend', id) === key) return b._peak;
        }
        return null;
    }
    for (const ep of cfg.endpoints) {
        if (ep.disabled) continue;
        if (level === 'endpoint') {
            if (ep._peak && peak.bindingKey('endpoint', ep.path) === key) return ep._peak;
        } else {
            for (const m of ep.mappings || []) {
                if (m.disabled) continue;
                if (m._peak && peak.bindingKey('mapping', ep.path, m.pattern) === key) return m._peak;
            }
        }
    }
    return null;
}

// 审计行 key 清洗：exempt/revoke 的 key 仅校验「非空字符串」，[\r\n] 可在日志里伪造后续审计行
// （level/mode 已枚举、until/时间戳为数值/ISO，仅 key 有此面）。统一过此助手再入日志。
const auditSafeKey = (k) => String(k).replace(/[\r\n]+/g, ' ');

// ---------------------------------------------------------------------------
// 归档 API 辅助（落盘抓包文件的只读检索）
// ---------------------------------------------------------------------------

// 归档文件名白名单：只允许 capture-YYYYMMDD-NNN.zst，杜绝路径穿越
// （归档模块内另有同款白名单；路由层独立校验——不依赖模块的入参校验兜底）
const isCaptureFileName = (name) =>
    typeof name === 'string' && /^capture-\d{8}-\d{3,}\.zst$/.test(name);

// body 的四侧：侧别 → 记录里的正文字段名 + 该侧的截断标记字段名
// （clientResponseBody 仅转换/改写场景有：直连未改写时字段缺失，该侧自然取不到正文）
//
// upstreamRequest 侧**从不截断**：存的是协议转换后的完整请求体（转换需要原文，
// 截了就没法转发），只受入站读体的 100MB 上限约束 → 故该侧没有截断标记字段，
// truncated 恒为 null（下游读它等于读 false，即"未截断"——语义正确）。
const BODY_SIDE_FIELDS = {
    request: { body: 'requestBody', truncated: 'requestBodyTruncated' },
    upstreamRequest: { body: 'upstreamRequestBody', truncated: null },
    response: { body: 'responseBody', truncated: 'responseBodyTruncated' },
    clientResponse: { body: 'clientResponseBody', truncated: 'clientResponseBodyTruncated' },
};
const BODY_SIDES = Object.keys(BODY_SIDE_FIELDS);

// 当前正在写的抓包文件名：由 capState.files 的 day/seq 反推
// （capture.js 没有「活动文件名访问器」，files 里也没有 name 字段）
function activeCaptureFileName() {
    const f = capState.files;
    if (!f) return null;
    return capture.makeName(f.day, f.seq);
}

// 归档目录（只读消费者）：resolveCaptureDirPath 是纯路径解析，绝不建目录；
// 未配 CAPTURE_DIR → null（归档路由据此明确回「未配置」而不是静默空列表）
function captureArchiveDir(cfg) {
    if (!cfg.capture.dir) return null;
    return archive.resolveCaptureDirPath(cfg.capture.dir);
}

// sudo 门禁（所有需要提权的路由共用）：未启用 / 未提权 / 已过期分别给出可区分的中文原因。
// needHint：未提权时的补充文案（如「再保存」），缺省用通用文案。
function requireSudo(req, res, cfg, needHint) {
    if (!cfg.admin.sudoPassword) {
        adminJson(res, 403, { error: 'sudo 模式未启用' });
        return false;
    }
    const sudoToken = parseCookies(req)[SUDO_COOKIE];
    if (!sudoToken) {
        adminJson(res, 403, { error: needHint || '需要 sudo 提权，请先完成提权' });
        return false;
    }
    if (!admin.verifySudo(sudoToken, cfg.admin.sudoPassword)) {
        adminJson(res, 403, { error: 'sudo 会话已过期或无效，请重新提权' });
        return false;
    }
    return true;
}

// 查询串里的整数：只认纯数字串（parseInt('1abc') 会静默取 1），非法 → null
function queryInt(raw) {
    if (typeof raw !== 'string') return null;
    const t = raw.trim();
    if (!/^-?\d+$/.test(t)) return null;
    const n = Number(t);
    return Number.isSafeInteger(n) ? n : null;
}

// 查询串里的正整数（id / line）
function queryPositiveInt(raw) {
    const n = queryInt(raw);
    return n !== null && n > 0 ? n : null;
}

// 归档筛选参数：status（逗号分隔状态码）/ from / to（ISO 时间，闭区间）/ trunc=1（只看截断）
// 非法参数 → 400（不做静默忽略：忽略会让用户以为筛过却拿到全量）
function parseArchiveFilter(params) {
    const filter = { statuses: null, from: null, to: null, trunc: false };
    const statusRaw = (params.get('status') || '').trim();
    if (statusRaw) {
        const set = new Set();
        for (const c of statusRaw.split(',').map(s => s.trim()).filter(Boolean)) {
            if (!/^\d{1,3}$/.test(c)) {
                return { ok: false, error: 'status 须为逗号分隔的状态码（如 404,500）' };
            }
            set.add(Number(c));
        }
        if (!set.size) return { ok: false, error: 'status 须为逗号分隔的状态码（如 404,500）' };
        filter.statuses = set;
    }
    for (const key of ['from', 'to']) {
        const raw = (params.get(key) || '').trim();
        if (!raw) continue;
        const t = Date.parse(raw);
        if (!Number.isFinite(t)) {
            return { ok: false, error: `${key} 须为 ISO 时间串（如 2026-12-06T00:00:00Z）` };
        }
        filter[key] = t;
    }
    filter.trunc = params.get('trunc') === '1';
    return { ok: true, filter };
}

// 单条索引条目是否命中筛选条件
function archiveEntryMatches(e, filter) {
    if (filter.statuses && !filter.statuses.has(Number(e.status))) return false;
    if (filter.from !== null || filter.to !== null) {
        const t = Date.parse(e.t);
        if (!Number.isFinite(t)) return false;
        if (filter.from !== null && t < filter.from) return false;
        if (filter.to !== null && t > filter.to) return false;
    }
    // 三侧的截断标记都参与（spec §7.16：body 侧数统一为四侧）：转换部署下客户端侧
    // （clientResponseBody）往往比上游侧更大，"上游未截断、客户端截断"正是
    // "客户端拿到了不完整回答"的那些记录——只看截断必须能筛出它们
    if (filter.trunc && !(e.requestBodyTruncated || e.responseBodyTruncated || e.clientResponseBodyTruncated)) return false;
    return true;
}

// 筛选 + 分页：**计数与取页一次扫完**，不复制整份 entries。
// 原实现 filter() 出整份命中数组（模块上限 50 万条 → 数 MB 分配/请求，
// 且归档页按需分页取数时频率高）——计数必须全量扫（无法避免），
// 但复制整份数组可以避免：只把当页窗口内的条目收进结果数组。
// 返回 { total, entries }：total = 命中总数，entries = 当页条目。
function filterArchivePage(entries, filter, offset, limit) {
    let total = 0;
    const page = [];
    for (const e of entries) {
        if (!archiveEntryMatches(e, filter)) continue;
        if (total >= offset && page.length < limit) page.push(e);
        total += 1;
    }
    return { total, entries: page };
}

// 分页参数：offset 默认 0；limit 默认 200、上限 1000。
// 非法值一律 400（与筛选参数同策略：不做静默兜底——静默改写会让分页结果与请求对不上）
function parseArchivePage(params) {
    const offsetRaw = params.get('offset');
    let offset = 0;
    if (offsetRaw !== null && offsetRaw.trim() !== '') {
        const n = queryInt(offsetRaw);
        if (n === null || n < 0) return { ok: false, error: 'offset 须为非负整数' };
        offset = n;
    }
    const limitRaw = params.get('limit');
    let limit = 200;
    if (limitRaw !== null && limitRaw.trim() !== '') {
        const n = queryInt(limitRaw);
        if (n === null || n <= 0) return { ok: false, error: 'limit 须为正整数' };
        limit = Math.min(n, 1000);   // 超上限按 1000 钳制（设计文档定的上限，不是错误）
    }
    return { ok: true, offset, limit };
}

// 从错误消息里取 errno 码（Node 的 fs 错误形如 "EACCES: permission denied, open '/abs/path'"）；
// 取不到 → null。**完整消息不进响应**（含服务端绝对路径与英文细节）——只进服务端日志。
function errnoOf(message) {
    const m = /^(E[A-Z]{2,})[:：]/.exec(String(message || ''));
    return m ? m[1] : null;
}

// 归档读盘失败 → 固定中文原因 + errno 码。状态码口径与 /files 一致：
// 文件不存在 → 404；其余（权限、帧损坏等）→ 500（服务端数据/环境问题，不是"没有这条记录"）。
// 服务端绝对路径只记日志，不进用户可见响应（门禁最低只到登录会话）。
function archiveFail(res, e) {
    const code = e && typeof e.code === 'string' ? e.code : '';
    const msg = e && typeof e.message === 'string' ? e.message : '';
    if (code === 'ENOENT') return adminJson(res, 404, { error: '抓包文件不存在' });
    console.error(`[${new Date().toISOString()}] 归档读盘失败(${code || '无 errno'}): ${msg}`);
    if (code === 'EACCES' || code === 'EPERM') {
        return adminJson(res, 500, { error: '抓包目录或文件无访问权限', detail: code });
    }
    if (/文件为空/.test(msg)) {
        return adminJson(res, 500, { error: '抓包文件未收尾（0 字节，暂不可读）', detail: errnoOf(msg) || undefined });
    }
    return adminJson(res, 500, { error: '抓包文件不可读（可能已损坏）', detail: code || errnoOf(msg) || undefined });
}

async function handleAdminRequest(req, res, pathname, cfg) {
    try {
        // 页面本体：总是返回，401 由页面 JS 处理；/_admin/log、/_admin/capture、
        // /_admin/archive、/_admin/capture/body 为多页路由别名，同一 HTML 由页面 JS
        // 按 pathname 分视图（置于会话门前，语义同 /_admin）。
        // 注：/_admin/capture/body 的「body」视图分支随大 body 页任务一并落地，
        // 在那之前该路径按 config 视图渲染（同一 HTML，无额外暴露面）
        if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/_admin' || pathname === '/_admin/' || pathname === '/_admin/log' || pathname === '/_admin/capture' || pathname === '/_admin/archive' || pathname === '/_admin/capture/body')) {
            if (ADMIN_HTML == null) return adminJson(res, 500, { error: 'admin.html missing' });
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-Frame-Options': 'DENY',          // 防点击劫持
                'Referrer-Policy': 'no-referrer',
                'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline' 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            });
            res.end(req.method === 'HEAD' ? undefined : ADMIN_HTML);
            return;
        }

        // 浏览器共享模块静态路由：白名单内的文件名 → src/viewer/<name>.js 原样发给浏览器
        // （node 单测与页面共用同一份实现）；不在白名单或文件缺失 → 404
        if (req.method === 'GET' && pathname.startsWith('/_admin/viewer/')) {
            const name = pathname.slice('/_admin/viewer/'.length).replace(/\.js$/, '');
            if (!VIEWER_MODULES.includes(name)) return adminJson(res, 404, { error: 'not found' });
            const file = path.join(__dirname, 'viewer', name + '.js');
            if (!fs.existsSync(file)) return adminJson(res, 404, { error: 'not found' });
            res.writeHead(200, {
                'Content-Type': 'application/javascript; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            });
            res.end(fs.readFileSync(file));
            return;
        }

        if (pathname === '/_admin/api/login' && req.method === 'POST') {
            if (!cfg.admin.password) return adminJson(res, 200, { ok: true, openMode: true });
            if (!(await verifyPasswordGate(req, res, cfg.admin.password))) return;
            const token = admin.issueSession(cfg.admin.password, 7 * 24 * 3600);
            res.writeHead(200, {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
                'Set-Cookie': `${ADMIN_COOKIE}=${token}; HttpOnly; Path=/_admin; SameSite=Lax; Max-Age=${7 * 24 * 3600}${cfg.admin.cookieSecure ? '; Secure' : ''}`
            });
            res.end(JSON.stringify({ ok: true }));
            return;
        }

        // 提权路由：无需登录态（置于 checkAdminAuth 之前——写权限永远有且只有一把钥匙，
        // open 模式下写接口也被 sudo 口令挡住），失败与登录共享同一套 IP 限流
        if (pathname === '/_admin/api/sudo' && req.method === 'POST') {
            if (!cfg.admin.sudoPassword) return adminJson(res, 403, { error: 'sudo 模式未启用' });
            if (!(await verifyPasswordGate(req, res, cfg.admin.sudoPassword))) return;
            const nowSec = Math.floor(Date.now() / 1000); // JWT exp 与响应 expiresAt 同一时刻,杜绝双取时钟 1s 偏差
            const token = admin.issueSudo(cfg.admin.sudoPassword, 900, nowSec);
            res.writeHead(200, {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
                'Set-Cookie': `${SUDO_COOKIE}=${token}; HttpOnly; Path=/_admin; SameSite=Lax; Max-Age=900${cfg.admin.cookieSecure ? '; Secure' : ''}`,
            });
            res.end(JSON.stringify({ ok: true, expiresAt: nowSec + 900 }));
            return;
        }

        if (!checkAdminAuth(req, cfg)) return adminJson(res, 401, { error: 'Unauthorized' });

        if (pathname === '/_admin/api/config' && req.method === 'GET') {
            // sudo 状态从 cookie payload 取 exp 供 UI 倒计时；响应不含任何秘密（sudoPassword 永不出服务端）
            const sudo = admin.sudoPayload(parseCookies(req)[SUDO_COOKIE], cfg.admin.sudoPassword);
            const sanitized = admin.buildSanitizedConfig(cfg.backends, cfg.endpoints);
            // 生效原始值 map：仅收录生效（非 null）的后端 peak；被文件顶替的 env peak 不在此，
            // 以 effective:false 条目出现在 peak.bindings（计费安全默认：覆盖即不拦）
            const backendPeaks = Object.fromEntries(
                Object.entries(sanitized.backends).filter(([, b]) => b.peak != null).map(([id, b]) => [id, b.peak])
            );
            const peakBindings = admin.buildPeakBindings(
                cfg.backends, cfg.endpoints, cfg.peakBackendSource, cfg.peakOverriddenEnv,
                k => peakExempts.get(k) || 0, endpointsFileAvailable,
            );
            // 惰性清理(spec §5.4)：绑定已随配置重载消失（peak 被删/改名）的赦免条目在此删除，
            // 幽灵条目不再存活至重启——豁免表只服务现存绑定；until 模式预授的未绑定键同样被清。
            const liveKeys = new Set(peakBindings.map(b => b.key));
            for (const k of peakExempts.keys()) {
                if (!liveKeys.has(k)) peakExempts.delete(k);
            }
            return adminJson(res, 200, {
                ...sanitized,
                backendPeaks,
                peak: {
                    bindings: peakBindings,
                },
                rev: currentRev(),
                serverTz: admin.SERVER_TZ, // 管理页 tz 下拉的「服务器本地时区」选项回显用
                admin: {
                    sudoEnabled: !!cfg.admin.sudoPassword,
                    sudoActive: !!sudo,
                    sudoExpiresAt: sudo ? sudo.exp : 0,
                    endpointsFileAvailable, // spec §5.3："ENDPOINTS_FILE 已配置"即可用，独立于 sudo 是否启用
                },
                // capture 由运行时状态机驱动（开关不进配置快照，启停即时生效不等 reload）
                capture: {
                    available: !!cfg.capture.dir,
                    enabled: capture.isEnabled(capState),
                    expiresAt: capState.expiresAt,
                },
                // 节假日日历状态（peak holiday:'cn' 的数据源）：offDays 供管理页面板本地判定
                // 「段内/段外」，ready/lastError 供亮「数据不可用照拦」告警徽标，
                // pending（次年未公布，中性）/sources（生效数据源次序）随快照暴露
                holiday: holidayCal.status(),
            });
        }
        // PUT /_admin/api/endpoints:端点保存全链(spec §5.3,顺序固定)
        // 401 → 403 sudo(无/过期/未启用文案区分) → 403 ENDPOINTS_FILE 未配 → 409 快速路径
        // → 400 endpoints 数组/400 backendPeaks 必填(元素级预校验,不入串行段)
        // → saveChain 串行段[rev 重查 → env 读取 → merge → dupPath → reshape → 注入 ENDPOINTS/BACKEND_PEAKS
        //   → buildConfig 校验副本 → 对象形态 0600 原子写 → reload → 审计日志]
        if (pathname === '/_admin/api/endpoints' && req.method === 'PUT') {
            // 鉴权链第二环:sudo。open 模式(无 ADMIN_PASSWORD)下写接口也被 sudo 口令挡住
            if (!requireSudo(req, res, cfg, '需要 sudo 提权，请先完成提权再保存')) return;
            // ENDPOINTS_FILE 未配置:直接 403,绝不自动选路径写盘
            if (!endpointsFileAvailable) return adminJson(res, 403, { error: '需先在 env 配置 ENDPOINTS_FILE' });

            const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
            // 乐观锁快速路径:rev 缺失或不符不入串行段直接 409(串行段内 revCheck 还会二次重查)
            if (typeof body.rev !== 'string' || body.rev !== currentRev()) {
                return adminJson(res, 409, { error: store.REV_STALE_ERROR, rev: currentRev() });
            }
            // 元素级预校验（saveChain 之前）：null/原始值/数组等非端点对象元素会让
            // mergeCredentials/reshapeWhitelist 抛 TypeError 落进外层 catch 变 500
            if (!Array.isArray(body.endpoints)
                || body.endpoints.some(ep => !ep || typeof ep !== 'object' || Array.isArray(ep))) {
                return adminJson(res, 400, { error: 'endpoints 必须为端点对象数组' });
            }
            // backendPeaks 必填(可为空对象):缺席/非对象/数组一律 400——峰值绑定是显式语义,
            // 不做"缺席默认 {}"的静默降级,防旧客户端在不知情时清空全部高峰绑定
            if (!body.backendPeaks || typeof body.backendPeaks !== 'object' || Array.isArray(body.backendPeaks)) {
                return adminJson(res, 400, { error: 'backendPeaks 必填（可为空对象）' });
            }

            let warnings;
            try {
                warnings = await store.saveChain(async () => {
                    // env 层读取失败 → 500 拒绝不写盘:此状态下随后的 reload 亦必中止,
                    // 提前拒绝避免"文件已写盘但配置未生效"的磁盘/内存不一致
                    let parsed, failures, mergedEnv;
                    try { ({ parsed, failures, mergedEnv } = buildMergedEnv()); }
                    catch (e) { throw { code: 500, error: `env 配置合并失败，已拒绝保存：${e.message}` }; }
                    if (failures.length && parsed.length) {
                        console.error(`[${new Date().toISOString()}] 保存拒绝(env 文件读取失败): ${failures.join('; ')}`);
                        throw { code: 500, error: 'env 配置文件读取失败，已拒绝保存（避免写盘后 reload 中止）' };
                    }
                    if (!parsed.length && process.env.ENV_FILE) {
                        throw { code: 500, error: 'ENV_FILE 均不可读，已拒绝保存（避免写盘后 reload 中止）' };
                    }
                    // epFilePath 由模块级 endpointsFileAvailable 守卫(链外 403 已拒)。串行段同步
                    // 执行无变更窗口:SIGHUP 变更必先推 rev 触发链内 revCheck 409,此处只取值供写盘
                    const epFilePath = mergedEnv.ENDPOINTS_FILE;

                    // 校验链顺序:merge → dupPath → reshape → 注入保留键 → buildConfig
                    const mergedCred = store.mergeCredentials(body.endpoints, cfg.endpoints);
                    if (mergedCred.error) throw { code: 400, error: mergedCred.error };
                    const dup = store.validateNoDupPath(mergedCred.arr);
                    if (dup.error) throw { code: 400, error: dup.error };
                    const reshaped = store.reshapeWhitelist(mergedCred.arr);
                    mergedEnv.ENDPOINTS = JSON.stringify(reshaped);
                    // BACKEND_PEAKS 是保留键,仅此处合法注入 env 合并结果;随后的 buildConfig 副本校验
                    // 天然覆盖其引用完整性(未知后端)与各 peak 形状,非法即 400 透传,不写盘
                    mergedEnv.BACKEND_PEAKS = JSON.stringify(body.backendPeaks);

                    // buildConfig 会改写入参(预编译 regex、填默认值):校验跑在现场 JSON.parse 出的
                    // 副本上,写盘保持提交数据原文,不受变异污染
                    try {
                        configMod.buildConfig({ ...mergedEnv });
                    } catch (e) {
                        throw { code: 400, error: e.message };
                    }

                    store.atomicWrite0660(epFilePath, store.serializeEndpointsFile(reshaped, body.backendPeaks));
                    const revBefore = currentRev();
                    reloadConfig(); // 内部失败保旧配置并 console.error
                    if (currentRev() === revBefore) {
                        throw { code: 500, error: '配置已写入但 reload 失败，旧配置仍在生效', warnings: dup.warnings };
                    }
                    console.log(`[${new Date().toISOString()}] 配置已通过管理页面更新（sudo 会话）`);
                    return dup.warnings;
                }, () => currentRev() === body.rev);
            } catch (e) {
                if (e && typeof e.code === 'number' && typeof e.error === 'string') {
                    const payload = { error: e.error };
                    if (e.code === 409) payload.rev = currentRev();
                    if (e.warnings) payload.warnings = e.warnings;
                    return adminJson(res, e.code, payload);
                }
                throw e; // Payload too large / SyntaxError 等交外层 catch
            }
            return adminJson(res, 200, warnings.length ? { ok: true, warnings } : { ok: true });
        }
        // POST /_admin/api/endpoints/reload:仅重读 ENDPOINTS_FILE 并热重载——agent/脚本直接
        // 改配置 JSON 后无需登主机发 SIGHUP,调本接口即生效;env 层维持最后成功合并的认知
        // (systemd 等托管启动下进程 env 已固化,重读 env 文件层无意义,见 reloadEndpointsOnly)。
        // 门控对齐 PUT(写级操作:reload 改变运行配置,同为 sudo 会话)。
        // 重载前全量校验(文件→JSON 语法→配置规则,与保存链同源);失败保旧并 500 透传
        // 首个具体错误(文件路径/解析位置/违规字段),agent 可据此修文件重试。
        if (pathname === '/_admin/api/endpoints/reload' && req.method === 'POST') {
            if (!cfg.admin.sudoPassword) return adminJson(res, 403, { error: 'sudo 模式未启用' });
            const sudoToken = parseCookies(req)[SUDO_COOKIE];
            if (!sudoToken) return adminJson(res, 403, { error: '需要 sudo 提权，请先完成提权再重载' });
            if (!admin.verifySudo(sudoToken, cfg.admin.sudoPassword)) {
                return adminJson(res, 403, { error: 'sudo 会话已过期或无效，请重新提权' });
            }
            if (!endpointsFileAvailable) return adminJson(res, 403, { error: '需先在 env 配置 ENDPOINTS_FILE' });
            console.log(`[${new Date().toISOString()}] 端点配置重载请求（管理 API，sudo 会话）`);
            const applied = reloadEndpointsOnly();
            if (!applied.ok) {
                return adminJson(res, 500, { error: `reload 失败，旧配置仍在生效：${applied.error}` });
            }
            return adminJson(res, 200, { ok: true, rev: currentRev() });
        }
        if (pathname === '/_admin/api/logs' && req.method === 'GET') {
            const since = parseInt(new URL(req.url, 'http://localhost').searchParams.get('since'), 10) || 0;
            const data = logbuf.entries(since);
            // spec §5.5 单次响应上限 500 条：LOG_BUFFER_SIZE 钳制上界 10 万，不截断时一次
            // stringify 数十万条会阻塞事件循环；lastSeq 仍返回全局值，前端游标按本页末条
            // 推进自然续拉（admin.html pollLogs）
            return adminJson(res, 200, { entries: data.entries.slice(0, 500), lastSeq: data.lastSeq });
        }
        if (pathname === '/_admin/api/resolve' && req.method === 'POST') {
            const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
            if (typeof body.endpointPath !== 'string' || typeof body.model !== 'string') {
                return adminJson(res, 400, { error: 'endpointPath 与 model 为必填字符串' });
            }
            // peakCtx 注入实时赦免表、节假日表与当前时刻：resolve 结果带 peak 判定（null = 无生效 peak 在窗）
            const result = admin.resolvePlayground(cfg.backends, cfg.endpoints, body.endpointPath, body.model, {
                exemptLookup: k => peakExempts.get(k) || 0,
                holidayLookup: d => holidayCal.isOffDay(d),
                nowMs: Date.now(),
            });
            if (result.error === 'ENDPOINT_NOT_FOUND' || result.error === 'ENDPOINT_DISABLED') return adminJson(res, 404, result);
            return adminJson(res, 200, result);
        }
        // 抓包开关：admin 会话 + sudo。运行时内存态即时生效，不进配置快照不等 reload；
        // {enabled:false} 停止（与 CAPTURE_DIR 是否配置无关）；{durationMin} 开启/续期（需先配 CAPTURE_DIR）
        if (pathname === '/_admin/api/capture' && req.method === 'POST') {
            if (!requireSudo(req, res, cfg)) return;
            const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
            if (body.enabled === false) {
                capture.disable(capState);
                console.log(`[${new Date().toISOString()}] 抓包审计: 管理页面手动停止`);
                return adminJson(res, 200, { ok: true });
            }
            if (!cfg.capture.dir) return adminJson(res, 403, { error: '需先在 env 配置 CAPTURE_DIR' });
            // capture.extend 对 disabled 状态不设防（Task 5 复审遗留），路由层以 isEnabled
            // 守住语义分叉：disabled → enable（重置写盘链），enabled → extend（重置截止时刻）
            const wasEnabled = capture.isEnabled(capState);
            const r = wasEnabled
                ? capture.extend(capState, body.durationMin)
                : capture.enable(capState, body.durationMin);
            if (r.error) return adminJson(res, 400, { error: r.error });
            // 审计日志记**生效**时长（缺省时是 15，不是请求里的 undefined）
            console.log(`[${new Date().toISOString()}] 抓包审计: 窗口${wasEnabled ? '续期' : '开启'} ${r.durationMin} 分钟`);
            return adminJson(res, 200, { ok: true, expiresAt: capState.expiresAt });
        }
        // 强制落盘当前抓包文件：压缩帧收尾 → 该文件变成可读的"已收尾"文件。
        // 与开启/停止同款 sudo 门禁（写操作，且落的是完整报文）。
        // 必须 await 收尾完成才回响应，否则前端跳归档页会扑空（文件还没落盘）。
        // 无活动文件 → flushed: null（幂等，不报错）。
        if (pathname === '/_admin/api/capture/flush' && req.method === 'POST') {
            if (!requireSudo(req, res, cfg)) return;
            const r = capture.flushCurrent(capState);
            await r.done;                      // 收尾排在写队列尾部：已入队记录先落盘再收尾
            console.log(`[${new Date().toISOString()}] 抓包审计: 强制落盘 ${r.flushed ? r.flushed.name : '(无活动文件)'}`);
            return adminJson(res, 200, { ok: true, flushed: r.flushed });
        }
        // 高峰赦免：admin 会话 + sudo（守卫链与 capture POST 逐行同构——赦免放行的请求同样打到
        // 计费上游，暴露面对齐抓包）。once 按绑定 peak 算窗次截止；until 只验数值与未来性，
        // 不查绑定（用户可预授任意未来时点）。两模式均写内存 peakExempts（重启即清零）。
        if (pathname === '/_admin/api/peak/exempt' && req.method === 'POST') {
            if (!requireSudo(req, res, cfg)) return;
            const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
            if ((body.level !== 'backend' && body.level !== 'endpoint' && body.level !== 'mapping')
                || typeof body.key !== 'string' || body.key === '') {
                return adminJson(res, 400, { error: 'level 须为 backend|endpoint|mapping，key 须为非空字符串' });
            }
            if (body.mode === 'once') {
                const bindingPeak = findBindingPeak(cfg, body.level, body.key);
                if (!bindingPeak) return adminJson(res, 404, { error: '未找到该绑定的高峰配置' });
                const exemptUntil = peak.computeOnceUntilMs(bindingPeak, Date.now(), d => holidayCal.isOffDay(d));
                peakExempts.set(body.key, exemptUntil);
                console.log(`[${new Date().toISOString()}] 高峰赦免审计: exempt level=${body.level} key=${auditSafeKey(body.key)} mode=once until=${new Date(exemptUntil).toISOString()}`);
                return adminJson(res, 200, { ok: true, exemptUntil });
            }
            if (body.mode === 'until') {
                if (typeof body.until !== 'number' || !Number.isFinite(body.until) || body.until <= Date.now()) {
                    return adminJson(res, 400, { error: 'until 须为大于当前时刻的数值（epoch ms）' });
                }
                peakExempts.set(body.key, body.until);
                console.log(`[${new Date().toISOString()}] 高峰赦免审计: exempt level=${body.level} key=${auditSafeKey(body.key)} mode=until until=${new Date(body.until).toISOString()}`);
                return adminJson(res, 200, { ok: true, exemptUntil: body.until });
            }
            return adminJson(res, 400, { error: 'mode 须为 once|until' });
        }
        // 高峰撤销：同守卫；幂等删除（无赦免的键同样 200）。返回前取旧值仅供审计回显被撤销的截止时刻。
        if (pathname === '/_admin/api/peak/revoke' && req.method === 'POST') {
            if (!requireSudo(req, res, cfg)) return;
            const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
            if ((body.level !== 'backend' && body.level !== 'endpoint' && body.level !== 'mapping')
                || typeof body.key !== 'string' || body.key === '') {
                return adminJson(res, 400, { error: 'level 须为 backend|endpoint|mapping，key 须为非空字符串' });
            }
            const prev = peakExempts.get(body.key) || 0;
            peakExempts.delete(body.key);
            // mode 仅回显枚举合法值（T5-1）：revoke 不校验 mode，任意类型原样进日志会成注入面
            const modeEcho = (body.mode === 'once' || body.mode === 'until') ? body.mode : '-';
            console.log(`[${new Date().toISOString()}] 高峰赦免审计: revoke level=${body.level} key=${auditSafeKey(body.key)} mode=${modeEcho} until=${prev ? new Date(prev).toISOString() : '-'}`);
            return adminJson(res, 200, { ok: true });
        }
        // 抓包流：仅 admin 会话（元数据不含 headers/body，无需 sudo）；noteStreamPoll 维持
        // 内存缓冲的惰性填充窗口——没人轮询时新记录不入内存零常驻
        if (pathname === '/_admin/api/capture/stream' && req.method === 'GET') {
            capture.noteStreamPoll(capState);
            const since = parseInt(new URL(req.url, 'http://localhost').searchParams.get('since'), 10) || 0;
            const meta = capture.memMetaSince(capState, since);
            return adminJson(res, 200, {
                entries: meta.entries,
                lastSeq: meta.lastSeq,
                activeConnections: capState.activeRequests,
                enabled: capture.isEnabled(capState),   // 窗口开关态（观测页状态源）
                expiresAt: capState.expiresAt || 0,     // 截止毫秒；关闭态 0
                // 当前正在写的落盘文件名（无则 null）：抓包页「立即落盘」钮据此定禁用态
                // （spec §7.18：抓包未运行或无活动文件时禁用）。文件名口径与 /files 一致，
                // 不泄漏目录路径。
                activeFile: activeCaptureFileName(),
            });
        }
        // ---------- 归档 API（落盘抓包文件的只读检索） ----------
        // 列文件：登录会话即可（条目只有文件名/大小/日期/序号，无报文内容）；
        // 未配 CAPTURE_DIR → available false（页面据此给空态引导）
        if (pathname === '/_admin/api/capture/files' && req.method === 'GET') {
            const dir = captureArchiveDir(cfg);
            if (!dir) return adminJson(res, 200, { available: false, files: [] });
            const active = activeCaptureFileName();
            let files;
            try {
                files = await archive.listCaptureFiles(dir, { isActiveFile: (n) => n === active });
            } catch (e) {
                // 目录读不出来：中文原因 + errno 码；服务端绝对路径只进日志
                const code = e && typeof e.code === 'string' ? e.code : '';
                console.error(`[${new Date().toISOString()}] 抓包目录读取失败: ${e.message}`);
                return adminJson(res, 500, { error: '抓包目录读取失败', detail: code || undefined });
            }
            // 不回抓包目录路径：这是唯一泄漏服务端文件系统路径的接口，门禁却只到登录会话
            return adminJson(res, 200, { available: true, files });
        }
        // 归档元数据：登录会话即可（条目是轻量元数据，绝不带 headers/body）；
        // 筛选在已建好的索引上做（不重扫文件），offset/limit 只切已过滤的结果
        if (pathname === '/_admin/api/capture/archive' && req.method === 'GET') {
            const params = new URL(req.url, 'http://localhost').searchParams;
            const file = params.get('file');
            if (!isCaptureFileName(file)) return adminJson(res, 404, { error: '抓包文件名不合法' });
            const dir = captureArchiveDir(cfg);
            if (!dir) return adminJson(res, 404, { error: '服务端未配置 CAPTURE_DIR，无归档可查' });
            const parsed = parseArchiveFilter(params);
            if (!parsed.ok) return adminJson(res, 400, { error: parsed.error });
            const page = parseArchivePage(params);
            if (!page.ok) return adminJson(res, 400, { error: page.error });
            let scan;
            try {
                scan = await archive.openArchive(dir, file, { isActiveFile: (n) => n === activeCaptureFileName() });
            } catch (e) {
                return archiveFail(res, e);
            }
            const { offset, limit } = page;
            // 计数 + 取页一次扫完：不复制整份 entries（50 万条 → 数 MB/请求）
            const filtered = filterArchivePage(scan.entries, parsed.filter, offset, limit);
            // 文件级错误的完整消息（含服务端路径）只进日志：响应里只给中文原因 + errno 码
            // hasError 是布尔事实：error 文本可能为空串，不能拿它判"有没有错"
            if (scan.hasError) {
                console.error(`[${new Date().toISOString()}] 归档文件不可读(${file}): ${scan.error || '(无错误信息)'}`);
            }
            return adminJson(res, 200, {
                file,
                total: filtered.total,      // 过滤后的条数
                totalAll: scan.indexed,     // 索引到的条数（≠ 扫描总行数：那个含坏行）
                offset,
                entries: filtered.entries,   // 当页条目（filterArchivePage 已按 offset/limit 取好）
                scanMs: scan.scanMs,
                state: scan.state,          // ok / active / unreadable（每次调用现算，不入缓存）
                badLines: scan.badLines,
                truncated: scan.truncated,
                // 文件级错误：仅 unreadable 时给原因，且必须是中文；
                // detail 只留 errno 码（完整消息含服务端路径，只进服务端日志）
                error: scan.state === 'unreadable'
                    ? (scan.hasError ? '归档文件不可读（可能已损坏）' : '抓包文件未收尾（0 字节，暂不可读）')
                    : undefined,
                detail: scan.hasError ? errnoOf(scan.error) || undefined : undefined,
            });
        }
        // 归档记录详情：sudo（headers/body 内容与开启抓包同一把钥匙，不低于落盘 0700 的暴露面）
        if (pathname === '/_admin/api/capture/archive/record' && req.method === 'GET') {
            if (!requireSudo(req, res, cfg)) return;
            const params = new URL(req.url, 'http://localhost').searchParams;
            const file = params.get('file');
            if (!isCaptureFileName(file)) return adminJson(res, 404, { error: '抓包文件名不合法' });
            const dir = captureArchiveDir(cfg);
            if (!dir) return adminJson(res, 404, { error: '服务端未配置 CAPTURE_DIR，无归档可查' });
            const line = queryPositiveInt(params.get('line'));
            if (line === null) return adminJson(res, 400, { error: 'line 须为正整数' });
            if (params.get('download') === '1') {
                // 导出：回**盘上原样的行文本**（键序、\uXXXX 转义都与落盘一致），
                // 不做 JSON.parse/再序列化——重新序列化会规范化掉原始写法。
                // 取舍：导出是**原文导出**，坏行也照样导出原文（内容即盘上原样），
                // 与非下载路径"这一行算不算一条记录"（坏行 → 404）的口径刻意不同。
                let raw;
                try {
                    raw = await archive.getArchiveRecordRaw(dir, file, line);
                } catch (e) {
                    return archiveFail(res, e);
                }
                if (raw === null) return adminJson(res, 404, { error: '归档记录不存在' });
                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    'Content-Disposition': `attachment; filename="capture-${file}-line-${line}.json"`,
                    'Content-Length': String(Buffer.byteLength(raw, 'utf8')),
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                });
                return res.end(raw);
            }
            let rec;
            try {
                rec = await archive.getArchiveRecordJson(dir, file, line);
            } catch (e) {
                return archiveFail(res, e);
            }
            if (!rec) return adminJson(res, 404, { error: '归档记录不存在' });
            // 直接回原文行（它本身就是合法 JSON）：省掉"整行 parse 成对象树 + 再
            // stringify 回来"两份物化（50MB body 实测 parse 39ms + stringify 87ms，
            // 且都同步阻塞事件循环）
            res.writeHead(200, {
                'Content-Type': 'application/json',
                'Content-Length': String(rec.bytes),
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            });
            return res.end(rec.json);
        }
        // 归档正文搜索：sudo（命中片段含报文正文，与详情同级暴露面）
        if (pathname === '/_admin/api/capture/archive/search' && req.method === 'GET') {
            if (!requireSudo(req, res, cfg)) return;
            const params = new URL(req.url, 'http://localhost').searchParams;
            const file = params.get('file');
            if (!isCaptureFileName(file)) return adminJson(res, 404, { error: '抓包文件名不合法' });
            const dir = captureArchiveDir(cfg);
            if (!dir) return adminJson(res, 404, { error: '服务端未配置 CAPTURE_DIR，无归档可查' });
            const keyword = params.get('q');
            if (typeof keyword !== 'string' || keyword === '') {
                return adminJson(res, 400, { error: 'q 必填（关键词）' });
            }
            const side = params.get('side') || 'both';
            if (side !== 'both' && !Object.hasOwn(BODY_SIDE_FIELDS, side)) {
                return adminJson(res, 400, { error: `side 须为 both|${BODY_SIDES.join('|')}` });
            }
            const limitRaw = queryInt(params.get('limit'));
            const limit = limitRaw !== null && limitRaw > 0 ? limitRaw : 200;
            let out;
            try {
                out = await archive.searchArchive(dir, file, keyword, { side, limit });
            } catch (e) {
                return archiveFail(res, e);
            }
            return adminJson(res, 200, {
                hits: out.hits,
                total: out.total,
                truncated: out.truncated,
                scannedLines: out.scannedLines,
            });
        }
        // 抓包正文取数：sudo。内存优先、磁盘回落——
        // 活动文件未收尾时记录只在内存里（磁盘上还没有），故先查内存缓冲；
        // 未命中且给了 file 才落盘：(file,id) → 行号 → 整行记录。
        if (pathname === '/_admin/api/capture/body' && req.method === 'GET') {
            if (!requireSudo(req, res, cfg)) return;
            const params = new URL(req.url, 'http://localhost').searchParams;
            const id = queryPositiveInt(params.get('id'));
            if (id === null) return adminJson(res, 400, { error: 'id 须为正整数' });
            const side = params.get('side') || 'response';
            const field = Object.hasOwn(BODY_SIDE_FIELDS, side) ? BODY_SIDE_FIELDS[side] : null;
            if (!field) return adminJson(res, 400, { error: `side 须为 ${BODY_SIDES.join('|')}` });
            const file = params.get('file');
            // 文件名白名单**无条件**校验：放在内存查询之前——否则内存命中会让非法文件名
            // 被忽略（且该行为会随"内存里有没有这条记录"漂移）
            if (file !== null && !isCaptureFileName(file)) {
                return adminJson(res, 404, { error: '抓包文件名不合法' });
            }
            let rec = capture.getDetail(capState, id);   // 1) 内存缓冲优先
            if (!rec && file) {
                const dir = captureArchiveDir(cfg);
                if (!dir) return adminJson(res, 404, { error: '服务端未配置 CAPTURE_DIR，无归档可查' });
                let scan;
                try {
                    scan = await archive.openArchive(dir, file, { isActiveFile: (n) => n === activeCaptureFileName() });
                } catch (e) {
                    return archiveFail(res, e);
                }
                // (file, id) → 行号：必须在已建好的索引里查（findLineById 不自建索引）
                // 带 idMap → O(1) 查表；否则线性扫 50 万条 entries
                const line = archive.findLineById(scan.entries, id, scan.idMap);
                if (line === null) {
                    // 判定顺序：**先看 state**（state 由文件名反推，不依赖解压）——
                    //   active   → 正在写的文件（压缩帧未收尾）→ 404「未收尾」
                    //   unreadable + error → 文件真坏了 → 500「损坏」
                    //   unreadable（0 字节）→ 同样没落盘 → 404「未收尾」
                    //   可读但索引里没这个 id → 404「未落盘」
                    // 注意顺序不可换：Node 与 bun ≥1.5 的 zstd 对未收尾帧抛 Z_BUF_ERROR
                    // （scan.hasError 为真；bun ≤1.4.x 静默不报），先看错误会把"抓包进行中"
                    // 误判成"归档文件损坏"。
                    if (scan.state === 'active' || (scan.state === 'unreadable' && !scan.hasError)) {
                        return adminJson(res, 404, {
                            error: 'record not in memory and file not finalized',
                            message: '该记录所在的抓包文件尚未收尾，暂不可读',
                        });
                    }
                    if (scan.hasError) {
                        // 文件真坏了：报真实原因（不得说成"记录未落盘"，运维会被带偏）
                        console.error(`[${new Date().toISOString()}] 归档文件不可读(${file}): ${scan.error || '(无错误信息)'}`);
                        return adminJson(res, 500, {
                            error: '归档文件不可读（可能已损坏）',
                            detail: errnoOf(scan.error) || undefined,
                        });
                    }
                    return adminJson(res, 404, { error: 'record not written', message: '该记录未落盘' });
                }
                try {
                    rec = await archive.getArchiveRecord(dir, file, line);
                } catch (e) {
                    return archiveFail(res, e);
                }
                if (!rec) return adminJson(res, 404, { error: 'record not written', message: '该记录未落盘' });
            }
            if (!rec) {
                return adminJson(res, 404, {
                    error: 'captureFile missing',
                    message: '该记录未给出落盘文件名，无法定位归档位置',
                });
            }
            const body = rec[field.body];
            // 残缺行只返回元数据、没有正文（宁可少字段也不把整条记录判死）
            if (typeof body !== 'string' || body === '') {
                return adminJson(res, 404, { error: 'body unavailable', message: '该侧正文不可用' });
            }
            const bytes = Buffer.byteLength(body, 'utf8');
            // 权威协议信号（spec §7.12.4）：大 body 独立页靠结构判据认族会失手
            // （典型 Anthropic 请求体无 system/tools/thinking → 判据返回 null → 每次
            // 都要手动选族）。记录里有 endpoint（路径）与 backend（id），据此查当前
            // 配置的协议——这是权威信号（入站形态由端点协议定，上游形态由后端协议定）。
            const epCfgRaw = rec.endpoint ? cfg.endpoints.find(ep => ep.path === rec.endpoint) : null;
            // 别名端点(薄指针):入站协议取目标端点,使信号头反映别名目标的协议
            const epCfg = (epCfgRaw && typeof epCfgRaw.alias_target === 'string' && epCfgRaw.alias_target)
                ? (cfg.endpoints.find(e => e.path === epCfgRaw.alias_target) || null)
                : epCfgRaw;
            const beCfg = (rec.backend && Object.hasOwn(cfg.backends, rec.backend))
                ? cfg.backends[rec.backend] : null;
            res.writeHead(200, {
                'Content-Type': 'text/plain; charset=utf-8',
                'Content-Length': String(bytes),
                'X-Capture-Truncated': (field.truncated && rec[field.truncated]) ? '1' : '0',
                'X-Capture-Bytes': String(bytes),
                'X-Capture-Side': side,
                // 权威协议信号（空串 = 查不到，前端退回结构判据）
                'X-Capture-Endpoint-Protocol': (epCfg && epCfg.protocol) || '',
                'X-Capture-Backend-Protocol': (beCfg && beCfg.protocol) || '',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            });
            return res.end(body);
        }
        // 抓包详情：admin 会话 + sudo（headers/body 内容与开启抓包同一把钥匙，
        // 不低于落盘 0700 的暴露面）
        if (pathname === '/_admin/api/capture/detail' && req.method === 'GET') {
            if (!requireSudo(req, res, cfg)) return;
            const id = parseInt(new URL(req.url, 'http://localhost').searchParams.get('id'), 10);
            const rec = Number.isInteger(id) ? capture.getDetail(capState, id) : null;
            if (!rec) return adminJson(res, 404, { error: 'Not found' });
            return adminJson(res, 200, rec);
        }
        return adminJson(res, 404, { error: 'Not found' });
    } catch (e) {
        console.error(`[${new Date().toISOString()}] 管理接口异常: ${e.message}`);
        if (res.headersSent) {
            // 响应头已发出：仅收尾，不再写新头，避免连接悬挂
            res.end();
            return;
        }
        if (e.message === 'Payload too large') {
            return adminJson(res, 413, { error: 'Payload too large' });
        }
        if (e instanceof SyntaxError) {
            return adminJson(res, 400, { error: 'Invalid JSON body' });
        }
        adminJson(res, 500, { error: 'Internal error' });
    }
}

// --- 2. 核心服务逻辑 ---
// 日志侧掩码复用 admin.maskToken 单一实现（分隔符用 ***，与页面展示的 ... 区分）
const maskToken = (t) => {
    const masked = admin.maskToken(t, '***');
    return masked === null ? '无' : masked;
};

// 抓包运行时单例：启停即时生效（POST /_admin/api/capture），不进配置快照、不等 reload，
// 重启后默认关闭由内存态天然保证。cfg 是请求级快照：cfg.capture.dir 未配置时热路径在
// 入口布尔判定即短路（isEnabled 是 O(1) 读），抓包关 = 每请求仅一次布尔判定 + 计数器加减
const capState = capture.createState();
let captureSeq = 0; // 抓包记录 id 自增（每请求一条请求-响应成对记录）

// 高峰赦免表：绑定键（peak.bindingKey）→ 豁免截止 epoch ms；缺失/过期视为无赦免。
// 读侧仅热路径闸门的豁免查询，写侧为管理路由的 once/until 赦免（内存态，重启即清零）
const peakExempts = new Map();

// 出站 header 对象 → [k,v,...] 扁平数组（普通对象无重复键；顺序不保证，如实落盘；值统一转字符串）
const flattenHeaders = (obj) => {
    const out = [];
    for (const k of Object.keys(obj)) out.push(k, String(obj[k]));
    return out;
};

// 档3a splice 定位：json-scan 严格扫描给出的 model 区间覆盖整个顶层成员（键的开引号 →
// 值的闭引号），而改写只能替换值本身——键与冒号两侧空白必须逐字节保留。故从成员起点
// 扫过键 token（转义感知）与 ws:ws，落在值的开引号。strict.valid 已保证成员结构合法，
// 结构意外（防御）时返回 -1，调用方放弃 splice 保守退档 2（原字节转发）
function modelValueStart(text, start, end) {
    let i = start + 1; // 跳过键的开引号
    while (i < end) {
        const c = text[i];
        if (c === '\\') { i += 2; continue; } // 键内转义对整体跳过
        if (c === '"') break; // 键的闭引号
        i += 1;
    }
    if (i >= end) return -1;
    i += 1; // 越过键的闭引号
    while (i < end && /\s/.test(text[i])) i += 1; // 冒号前空白
    if (i >= end || text[i] !== ':') return -1;
    i += 1;
    while (i < end && /\s/.test(text[i])) i += 1; // 冒号后空白
    return (i < end && text[i] === '"') ? i : -1;
}

// 档3 出站字节（转换与 splice 共用）：编码前明文 → 声明了编码且未谎报时按原链重编码
// （改写过的正文必须匹配仍保留的 Content-Encoding 头），否则按实际明文出站
// （encodingLied 时 Content-Encoding 头由调用处删除）
function encodeOutbound(plainText, encodings, lied) {
    return (encodings.length && !lied)
        ? codec.encodeChain(Buffer.from(plainText, 'utf8'), encodings)
        : Buffer.from(plainText, 'utf8');
}

// 快路径抓包的顶层 model 扫描（finalize 时回填 modelRequested/modelFinal）：快路径不读
// body，请求体未经严格校验（谎报降级体甚至不是合法 JSON），scanStrict 不适用——用 scan
// 事件流宽松扫：深度 1 的 model 键后的首个事件若为 string 即取值并 it.return() 早停。
// 仅对未截断的收集体调用（截断体的 model 字符串可能被切出残值，调用方维持原值不回填）；
// 找不到/值非字符串返回 null（调用方维持原值）
function scanTopModel(text) {
    const it = jsonScan.scan(typeof text === 'string' ? text : '');
    let depth = 0;
    let pendingModel = false; // 顶层 model 键已见、等它的值（事件流保证键后第一个事件即该键的值）
    try {
        let step = it.next();
        while (!step.done) {
            const ev = step.value;
            if (pendingModel && ev.type !== 'key') {
                if (ev.type === 'string') return ev.value; // 首个顶层字符串 model 即停
                pendingModel = false; // 值非字符串（容器/其他标量）：该键放弃
            }
            if (ev.type === 'beginObject' || ev.type === 'beginArray') depth += 1;
            else if (ev.type === 'endObject' || ev.type === 'endArray') depth -= 1;
            else if (ev.type === 'key' && depth === 1 && ev.value === 'model') pendingModel = true;
            step = it.next();
        }
    } finally {
        it.return(); // 早停/扫完都显式关闭生成器
    }
    return null;
}

// capped tee（旁路分流收集器）：src 继续走原有转发管道，tee 仅旁观收集前 maxBody 字节。
// 收满后**继续计数、只不再收集内容**（drain 不反压——SSE 长流可远超上限，tee 停读会
// 卡死转发）；计数与收集必须分开：截断判据是"总字节数 > 上限"，若收满即摘监听，
// "恰好收满、之后还有数据"这种形态会漏计后面那段 → 误报未截断。
// maxBody<=0 视为不截断（全量收集，内存风险自负）；src 的 end/error/aborted/
// close 任一终态即以已收内容兑现，旁路绝不悬挂主链路资源。仅 capturing 时挂载
function attachTee(src, maxBody) {
    const chunks = [];
    let size = 0;
    let total = 0;
    let settled = false;
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    const state = { truncated: false };
    const tee = new PassThrough();
    const onData = (chunk) => {
        total += chunk.length; // 始终计数（截断判据）：收满后也要继续数，否则边界形态会误报未截断
        if (maxBody > 0 && size >= maxBody) return; // 收满：只计数，内容丢弃
        const take = maxBody > 0 ? Math.min(maxBody - size, chunk.length) : chunk.length;
        chunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
        size += take;
        // 收满后不摘监听器（还要继续计数）；tee 保持 flowing 纯排空（不反压）
    };
    const settle = () => {
        if (settled) return;
        settled = true;
        tee.removeListener('data', onData);
        tee.resume(); // 结算后旁路纯 drain：数据照常流过（不反压），内容不再收集
        state.truncated = maxBody > 0 && total > maxBody;
        resolveDone(Buffer.concat(chunks));
    };
    tee.on('data', onData);
    tee.on('end', settle);
    tee.on('error', settle);
    src.once('close', settle);
    // 备忘（有意行为差异）：tee 给 src 挂 error 监听后，上游/客户端中途 error 不再是
    // 未处理事件崩溃，而是静默结算旁路收集。主链路错误语义不变（proxyReq 'error'/
    // 管道各自处理），此处仅旁路兜底，绝不悬挂收集
    src.once('error', settle);
    src.once('aborted', settle);
    src.pipe(tee);
    return { done, state, finish: settle };
}

const server = http.createServer(async (req, res) => {
    const cfg = config; // 请求级配置快照:整条请求链路只用 cfg.*,跨 await 不受重载影响
    let convTarget = null; // null | 'chat' | 'responses'（响应回调闭包要用）
    let needsConversion = false;
    let anthropicInputTokens = 0;
    let bodyJson = null; // 仅档3b/档3 组合（转换路径）持有解析对象；档1/2/3a 恒 null
    const logPrefix = `[${new Date().toISOString()}] [${req.socket.remoteAddress}]`;
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;
    // 协议转换只对 Anthropic Messages 路径生效（端点前缀由入口端点自己剥离，这里看完整
    // pathname）：/messages 或 /v1/messages（含 /messages/count_tokens）。其余路径（如 OpenAI
    // Chat 的 /chat/completions、/v1/responses）按 OpenAI 形态原样透传，不转换请求或响应。
    const isAnthropicMessagesPath = pathname.endsWith('/messages')
        || pathname.endsWith('/messages/count_tokens');

    // [0] 管理页面分支：/_admin 前缀走只读配置页，不进入代理流程
    if (pathname === '/_admin' || pathname.startsWith('/_admin/')) {
        await handleAdminRequest(req, res, pathname, cfg);
        return;
    }

    // [0.5] 抓包入口 O(1) 判定（请求级 const，跨 await 一致）：dir 未配置或窗口关闭时
    // capCtx 为 null，此后所有旁路分支零进入。/_admin 已提前 return，管理流量永不入抓包
    const capturing = !!(cfg.capture.dir && capture.isEnabled(capState));
    const capCtx = capturing ? {
        t0: Date.now(),
        id: ++captureSeq,
        finished: false,
        stream: false,
        proxyRes: null,
        reqTee: null,
        resP: null, // 响应侧 tee 回填 promise（缓冲出口同步回填，保持 null）
        clientP: null, // 客户端侧 tee 回填 promise（缓冲出口同步回填，保持 null）
        resBuffering: false, // 缓冲出口收集进行中（客户端中途断连时兜底组装据此标 truncated）
        requestBody: '', requestBodyTruncated: false,
        responseBody: '', responseBodyTruncated: false,
        // 声明编码解码失败时的降级说明（仅失败降级时非 undefined，随记录落盘）
        requestBodyDecodeError: undefined, responseBodyDecodeError: undefined,
        // 客户端侧响应体（仅转换/改写场景有）：直连未改写时客户端字节 == 上游字节，不重复抓
        clientResponseBody: '', clientResponseBodyTruncated: false,
    } : null;

    // [A] 构建出口 Header 并保留原始大小写与顺序
    const hopByHop = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host'];
    const outboundHeaders = {};
    let clientAuthPrefix = "Bearer"; // 默认为标准大写
    let authHeaderKey = "Authorization"; // 默认标准大小写

    // 遍历 rawHeaders (格式为 [key, val, key, val...])
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i];
        const val = req.rawHeaders[i+1];
        const lowerKey = key.toLowerCase();

        if (hopByHop.includes(lowerKey)) continue;

        // 记录原始的认证 Header 键名和方案前缀 (如 Bearer/bearer)
        if (lowerKey === 'authorization') {
            authHeaderKey = key;
            const match = val.match(/^(\S+)\s+/);
            if (match) clientAuthPrefix = match[1];
        }
        
        outboundHeaders[key] = val;
    }

    // [B] 多租户匹配逻辑 (Path + Key)
    const authHeader = req.headers['authorization'];
    const apiKeyHeader = req.headers['x-api-key'];

    const entryEndpoint = cfg.endpoints.find(ep => {
        if (!pathname.startsWith(ep.path)) return false;
        // 端点无认证配置时，仅按路径匹配（透传模式）
        if (!ep.inboundBearer && !ep.inboundApiKey) return true;
        if (ep.inboundBearer && authHeader) {
            const parts = authHeader.split(/\s+/);
            if (parts.length === 2 && parts[0].toLowerCase() === "bearer" && parts[1] === ep.inboundBearer) return true;
        }
        if (ep.inboundApiKey && apiKeyHeader === ep.inboundApiKey) return true;
        return false;
    });

    if (!entryEndpoint) {
        const pathExists = cfg.endpoints.some(ep => pathname.startsWith(ep.path));
        res.writeHead(pathExists ? 401 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: pathExists ? "Unauthorized" : "Endpoint not found" }));
        return;
    }

    if (entryEndpoint.disabled) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Endpoint disabled' }));
        return;
    }

    // 别名(薄指针):行为字段(protocol 模式/mappings/default_backend/responseModel/peak/maxRetryAfter)
    // 取目标端点;入口端点贡献 path/stripPathPrefix/入站鉴权与观测标签
    let endpoint = entryEndpoint;
    let resolvedAliasTarget = null;
    if (typeof entryEndpoint.alias_target === 'string') {
        const aliasTarget = cfg.endpoints.find(ep => ep.path === entryEndpoint.alias_target);
        if (!aliasTarget) { // 配置期已校验,理论不可达;防御式兜底不放行
            console.error(`${logPrefix} 别名目标未找到: ${entryEndpoint.path} -> ${entryEndpoint.alias_target}`);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Alias target not configured' }));
            return;
        }
        endpoint = aliasTarget;
        resolvedAliasTarget = aliasTarget.path;
    }
    if (endpoint.disabled) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Endpoint disabled' }));
        return;
    }

    // [C] 请求体三档：快路径（不读 body，字节透传）/ 档2（只取 model，原字节转发）/
    // 档3（改写或转换）。needsBody = JSON POST 且网关确需看 body（映射/取 model/协议转换）；
    // 快路径语义翻转（决策1）：非法 JSON / 超 100MB 不再由网关拦，交上游裁决
    let targetBackendId = endpoint.default_backend;
    // requestedModel: 仅认 header/body 来源（不含路径尾段兜底），
    // responseModel=requested 时用于改写响应中的模型名
    let requestedModel = req.headers['x-model-id'] || req.headers['x-model-name'];
    let detectedModel = requestedModel;
    const isJsonPost = req.method === 'POST' && (req.headers['content-type'] || '').includes('application/json');
    const hasMappings = Array.isArray(endpoint.mappings) && endpoint.mappings.some(m => !m.disabled);
    const defaultBackendCfg = Object.hasOwn(cfg.backends, endpoint.default_backend) ? cfg.backends[endpoint.default_backend] : undefined;
    // 映射盲:带 target_protocol 映射的端点必有 mappings -> needsBody 恒真
    const defaultConverts = isAnthropicMessagesPath
        && converter.conversionTarget(endpoint, defaultBackendCfg) !== null;
    const wantsModelFromBody = endpoint.responseModel === 'requested' && !requestedModel;
    const needsBody = isJsonPost && (hasMappings || wantsModelFromBody || defaultConverts);
    // mapping 作用域提升：仅 needsBody 解析成功时赋值，其余路径恒 null，
    // 供 [C-1.5] 高峰闸门评估 mapping 层候选（解析逻辑本身不变）
    let mapping = null;
    let outboundBody = null;   // 档3 改写后的出站字节（null = 未改）
    let rawClientBody = null;  // 档2/3 已解码缓冲
    let rawWire = null;        // 档2/3 的线上原字节（档2 原样转发用）
    let encodingLied = false;  // Content-Encoding 整链谎报：按明文处理，出站删该头
    let clientEncodings = [];  // parseEncoding(客户端 Content-Encoding)
    let bodyText = null;       // 档2/3 解码后明文（档3a splice 基底）
    let strict = null;         // jsonScan.scanStrict 结果（档3a splice 定位用）
    let upstreamPlain = null;  // 档3 编码前明文（抓包 upstreamRequestBody）
    let modelFinalOverride = null; // 档3a splice 成功时 = target_model（上游实际收到的模型名）

    if (needsBody) {
        // —— 档2/3：读线上字节 → 按声明解码 → 严格校验（400/413 错误体与现状一致）——
        try {
            rawWire = await readBody(req);
        } catch (e) {
            if (e.message === 'Payload too large') {
                res.writeHead(413, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: "Payload too large" }));
            } else {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: "Invalid JSON body" }));
            }
            return;
        }
        clientEncodings = codec.parseEncoding(req.headers['content-encoding']);
        const decoded = clientEncodings.length
            ? codec.decodeChain(rawWire, clientEncodings, MAX_BODY_SIZE)
            : { ok: true, data: rawWire };
        if (!decoded.ok) {
            if (decoded.reason === 'too-large') { // 解压输出超限（线上字节已过 readBody 上限,此处是解压峰值闸）
                res.writeHead(413, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: "Payload too large" }));
                return;
            }
            if (decoded.lied) {
                // 整链谎报：原文可能本就是明文——按明文处理的前提是其通过下方严格校验
                rawClientBody = rawWire;
                encodingLied = true;
            } else { // 未知编码/损坏/部分谎报：不外发矛盾报文，直接拒绝
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: "Invalid JSON body" }));
                return;
            }
        } else {
            rawClientBody = decoded.data;
        }
        bodyText = rawClientBody.toString('utf8');
        strict = jsonScan.scanStrict(bodyText);
        if (!strict.valid) { // 判据与 JSON.parse 同集合：非法/空/尾随内容一律 400
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: "Invalid JSON body" }));
            return;
        }
        if (capCtx) { // 解码明文已在手：直接截断引用，不再加 tee（少一次 copy）
            capCtx.requestBodyTruncated = cfg.capture.maxBody > 0 && rawClientBody.length > cfg.capture.maxBody;
            capCtx.requestBody = (capCtx.requestBodyTruncated
                ? rawClientBody.subarray(0, cfg.capture.maxBody)
                : rawClientBody).toString('utf8');
        }
        if (defaultConverts && !hasMappings && !wantsModelFromBody) {
            // 档3b（纯转换端点）：全量解析供转换；model 补齐口径与现状同序
            try { bodyJson = JSON.parse(bodyText); } catch {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: "Invalid JSON body" }));
                return;
            }
            if (!detectedModel && bodyJson.model) detectedModel = bodyJson.model;
            if (!requestedModel && bodyJson.model) requestedModel = bodyJson.model;
        } else if (strict.model) {
            // 档2/3a：只取顶层 model 字符串值（多键取最后字符串；仅在空时补）
            const fromScan = !detectedModel; // 头未给 model 时取值来自扫描（下方覆写仅限此情形）
            if (!detectedModel) detectedModel = strict.model.value;
            if (!requestedModel) requestedModel = strict.model.value;
            if (strict.modelCount > 1 && fromScan) {
                // 重复键（spec §2 权威口径 = JSON.parse last-key）：扫描只记「最后字符串值」，
                // 最后一个同名键为非字符串时两者分叉（如 {"model":"m-1","model":123}）——
                // 先按 parse 值覆写再走下方映射解析，路由/改写/[C-1.5] 高峰闸门同源不分裂。
                // 头给过 model 时不 parse 不覆写（识别以头为准，与各分支「仅在空时补」同序）
                try { bodyJson = JSON.parse(bodyText); } catch {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: "Invalid JSON body" }));
                    return;
                }
                if (detectedModel !== bodyJson.model) detectedModel = bodyJson.model;
                if (requestedModel !== bodyJson.model) requestedModel = bodyJson.model;
            }
        } else if (strict.modelCount > 0) {
            // 顶层有 model 键但值非字符串：扫描不记非字符串区间，回退全量 parse 取值
            // （旧口径：resolveMapping 的 regex.test 对值做字符串化匹配，如 123 命中 ^123$）；
            // 解析产物供映射替换与 [C-2] 回退改写复用（strict.valid 已保证可解析）
            try { bodyJson = JSON.parse(bodyText); } catch {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: "Invalid JSON body" }));
                return;
            }
            if (!detectedModel && bodyJson.model) detectedModel = bodyJson.model;
            if (!requestedModel && bodyJson.model) requestedModel = bodyJson.model;
        }

        mapping = admin.resolveMapping(endpoint, detectedModel);
        if (mapping) {
            // 缺 target_backend 回退 default_backend，修复此前必 502
            targetBackendId = mapping.target_backend || endpoint.default_backend;
            if (mapping.target_model) {
                if (cfg.log.modelMapping) console.log(`${logPrefix} 模型映射: ${detectedModel} -> ${mapping.target_model}, 入口: ${entryEndpoint.path}, 后端: ${targetBackendId}${!(entryEndpoint.inboundBearer || entryEndpoint.inboundApiKey) ? `, Token: ${maskToken(authHeader || apiKeyHeader)}` : ''}`);
                // body.model 替换仅当已有解析产物（档3b / 非字符串回退）；档3a 走 splice 保字节，
                // 重复键（值全为字符串）在 [C-2] 回退改写，档2 不改写
                if (bodyJson && bodyJson.model) bodyJson.model = mapping.target_model;
            }
        }
    } else if (!detectedModel) {
        // 快路径（JSON POST 但网关无需看 body）与非 JSON 一致：路径尾段兜底
        const parts = pathname.split('/').filter(Boolean);
        detectedModel = parts[parts.length - 1];
    }

    // 仅取自有属性：targetBackendId 来自配置，若恰为 'constructor' 等原型链属性名，
    // 直接下标会取到 Object.prototype 上的函数/对象而非后端配置
    const backendConfig = Object.hasOwn(cfg.backends, targetBackendId) ? cfg.backends[targetBackendId] : undefined;
    if (!backendConfig) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Backend not configured" }));
        return;
    }

    // [C-1.5] 高峰闸门：仅放行 GET/HEAD/OPTIONS，其余方法过闸，mapping→endpoint→backend 细到粗评估，
    // 首个「在窗且未赦免」的层即 429 本地短路（与既有 4xx 短路同款：不组装抓包记录、无特判）。
    // GET/HEAD/OPTIONS 永不拦；peakHasAny=false（无任何生效 peak，被覆盖的 peakOverriddenEnv 不算）
    // 时整个候选构造短路，非幂等请求零数组/闭包分配（T4-1）。
    // 用 !== false 而非真值：重载瞬间在途请求持旧快照（无该字段，undefined）——按旧语义照常过闸，
    // 判定不受影响（候选照常构造；无 peak 的旧快照候选为空同样无命中）。
    if (cfg.peakHasAny !== false && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
        const candidates = [];
        if (mapping && mapping._peak) candidates.push({ level: 'mapping', key: peak.bindingKey('mapping', endpoint.path, mapping.pattern), peak: mapping._peak });
        if (endpoint._peak) candidates.push({ level: 'endpoint', key: peak.bindingKey('endpoint', endpoint.path), peak: endpoint._peak });
        if (backendConfig._peak) candidates.push({ level: 'backend', key: peak.bindingKey('backend', targetBackendId), peak: backendConfig._peak });
        const hit = candidates.length ? peak.pickGateHit(candidates, Date.now(), k => peakExempts.get(k) || 0, d => holidayCal.isOffDay(d)) : null;
        if (hit) {
            if (cfg.log.rateLimit) {
                const label = hit.level === 'mapping' ? `${endpoint.path} :: ${mapping.pattern}` : (hit.level === 'endpoint' ? endpoint.path : targetBackendId);
                // 窗口摘要定位"撞的是哪个窗"（spec peak-429：日志含级别/人 key/窗口摘要/Retry-After）
                console.warn(`${logPrefix} 高峰拒答: 级别=${hit.level} 目标=${label}${hit.windowSummary ? ' 窗口=' + hit.windowSummary : ''}, Retry-After: ${hit.retryAfterSec}s`);
            }
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(hit.retryAfterSec) });
            res.end(JSON.stringify({ error: 'Rate limited: peak hours' }));
            return;
        }
    }

    // [C-2] 协议转换
    convTarget = isAnthropicMessagesPath
        ? converter.conversionTarget(endpoint, backendConfig, mapping)
        : null;
    needsConversion = convTarget !== null;
    const convCtx = needsConversion ? {} : null;

    // [C-3] 响应模型名改写开关：responseModel=requested 且请求带模型名时，
    // 将响应中的模型名改写回客户端请求名（直连与协议转换均生效）
    const rewriteModel = endpoint.responseModel === 'requested' && !!requestedModel;

    if (needsConversion && needsBody && !bodyJson) {
        // 档3 组合路径（转换端点带 mappings / responseModel=requested）：严格校验已过，
        // 此处全量解析供转换（纯档3b 已在 [C] 解析）。先替换 mapping 目标模型再转换，与现状同序
        try { bodyJson = JSON.parse(bodyText); } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: "Invalid JSON body" }));
            return;
        }
        if (mapping && mapping.target_model && bodyJson.model) bodyJson.model = mapping.target_model;
    }

    // count_tokens 在转换端点没有 OpenAI 等价端点：本地按 message_start 占位同口径估算
    // 并返回 Anthropic count_tokens 形状（wsl 抓包实测原实现会把 /messages/count_tokens
    // 原样发给 OpenAI 上游吃 404）
    if (needsConversion && pathname.endsWith('/messages/count_tokens')) {
        const inputTokens = converter.estimateInputTokens(bodyJson || {});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: inputTokens }));
        return;
    }

    if (needsConversion && bodyJson) {
        // 估算 input tokens（纳入 system/messages/tools），仅作 message_start 占位，
        // 真实值随后在 message_delta 回补：Chat 走 stream_options.include_usage，
        // Responses 走 response.completed 里的 response.usage
        anthropicInputTokens = converter.estimateInputTokens(bodyJson);
        bodyJson = convTarget === 'chat'
            ? converter.convertAnthropicToOpenaiRequest(bodyJson, convCtx)
            : converter.convertAnthropicToResponsesRequest(bodyJson, convCtx);
        upstreamPlain = JSON.stringify(bodyJson);
        outboundBody = encodeOutbound(upstreamPlain, clientEncodings, encodingLied);
        if (cfg.log.protocolConvert) console.log(`${logPrefix} 协议转换: ${convTarget === 'chat' ? 'Anthropic→OpenAI Chat' : 'Anthropic→OpenAI Responses'}, 入口: ${entryEndpoint.path}, 后端: ${targetBackendId}${!(entryEndpoint.inboundBearer || entryEndpoint.inboundApiKey) ? `, Token: ${maskToken(authHeader || apiKeyHeader)}` : ''}`);
    } else if (mapping && mapping.target_model && strict && strict.valid) {
        const spliceable = strict.modelCount === 1 && strict.model && strict.model.value !== '';
        if (spliceable) {
            // 档3a mapping 改写：只在解码明文上替换 model 值（splice 语义），其余字节逐字节保留；
            // 未谎报且带声明编码时按原链重编码出站
            const vStart = modelValueStart(bodyText, strict.model.start, strict.model.end);
            if (vStart !== -1) {
                upstreamPlain = bodyText.slice(0, vStart) + JSON.stringify(mapping.target_model) + bodyText.slice(strict.model.end);
                modelFinalOverride = mapping.target_model;
                outboundBody = encodeOutbound(upstreamPlain, clientEncodings, encodingLied);
            }
        } else if (bodyJson || strict.modelCount > 1) {
            // 回退（spec §2）：顶层 model 重复同名键（值为字符串，无法安全 splice）→ 全量
            // parse 后改写再重序列化（接受重序列化，保持旧 parse→assign→stringify 语义；
            // 值非字符串的回退已在 [C] 解析并经 mapping 块替换）。值非真值（null/0/''…）按
            // 「无需改写」走档2 原字节转发（与旧 if (bodyJson.model) 一致）
            if (!bodyJson) bodyJson = JSON.parse(bodyText); // strict.valid 已保证可解析
            if (bodyJson.model) {
                bodyJson.model = mapping.target_model;
                upstreamPlain = JSON.stringify(bodyJson);
                outboundBody = encodeOutbound(upstreamPlain, clientEncodings, encodingLied);
            }
        }
    }

    // [D] 计算目标路径
    // entryEndpoint.stripPathPrefix: 是否从请求路径中剥离 entryEndpoint.path 前缀（默认false）
    // 路径剥离按入口端点(别名按自身 path 剥离)
    let targetPath = pathname;
    if (entryEndpoint.stripPathPrefix && entryEndpoint.path && targetPath.startsWith(entryEndpoint.path)) {
        targetPath = targetPath.slice(entryEndpoint.path.length);
    }
    targetPath = backendConfig._basePath + targetPath;
    // [D-1] Anthropic 路径映射
    if (needsConversion) {
        targetPath = targetPath.replace(/\/messages$/, convTarget === 'chat' ? '/chat/completions' : '/responses');
    }
    // 保留query string
    if (url.search) {
        targetPath += url.search;
    }

    // [E] 注入后端凭据并设置Host
    const backendKey = backendConfig.apiKey;
    if (backendKey) {
        // 后端配置了 apiKey，注入后端凭据
        if (authHeader) outboundHeaders[authHeaderKey] = `${clientAuthPrefix} ${backendKey}`;
        if (apiKeyHeader) {
            const originalKey = Object.keys(outboundHeaders).find(k => k.toLowerCase() === 'x-api-key') || 'x-api-key';
            outboundHeaders[originalKey] = backendKey;
        }
    }
    outboundHeaders['Host'] = backendConfig._hostname;

    // [E-2] 协议转换时的认证头处理
    if (needsConversion) {
        if (backendKey) {
            // 后端有配置 apiKey：x-api-key → Authorization: Bearer
            if (apiKeyHeader && !authHeader) {
                outboundHeaders['Authorization'] = `${clientAuthPrefix} ${backendKey}`;
                const xApiKey = Object.keys(outboundHeaders).find(k => k.toLowerCase() === 'x-api-key');
                if (xApiKey) delete outboundHeaders[xApiKey];
            }
        } else {
            // 透传模式：客户端凭据直接转发，x-api-key → Authorization: Bearer
            if (apiKeyHeader && !authHeader) {
                outboundHeaders['Authorization'] = `${clientAuthPrefix} ${apiKeyHeader}`;
                const xApiKey = Object.keys(outboundHeaders).find(k => k.toLowerCase() === 'x-api-key');
                if (xApiKey) delete outboundHeaders[xApiKey];
            }
        }
        // C13：清理 Anthropic 特征请求头（两个转换目标共用）
        for (const k of Object.keys(outboundHeaders)) {
            const lk = k.toLowerCase();
            if (lk === 'anthropic-version' || lk === 'anthropic-beta' || lk.startsWith('x-stainless-')) {
                delete outboundHeaders[k];
            }
        }
        // 只要出站已有 Authorization（任意大小写）就删除 x-api-key（任意大小写）
        if (Object.keys(outboundHeaders).some(k => k.toLowerCase() === 'authorization')) {
            for (const k of Object.keys(outboundHeaders)) {
                if (k.toLowerCase() === 'x-api-key') delete outboundHeaders[k];
            }
        }
    }

    // 更新 Content-Length（仅档3 改写正文时）：先大小写不敏感删旧再写新——客户端头名
    // 保留原始大小写，只按标准名赋值会留下重复的同名头
    if (outboundBody !== null) {
        for (const k of Object.keys(outboundHeaders)) {
            if (k.toLowerCase() === 'content-length') delete outboundHeaders[k];
        }
        outboundHeaders['Content-Length'] = outboundBody.length;
    }
    // 谎报的 Content-Encoding（档2/档3 都是按实际明文出站）：声明的压缩头必须删
    if (encodingLied) {
        for (const k of Object.keys(outboundHeaders)) {
            if (k.toLowerCase() === 'content-encoding') delete outboundHeaders[k];
        }
    }

    // 协议转换或响应模型名改写时不请求压缩编码，避免需要解压/字节检索失效
    if (needsConversion || rewriteModel) {
        const aeKey = Object.keys(outboundHeaders).find(k => k.toLowerCase() === 'accept-encoding');
        if (aeKey) delete outboundHeaders[aeKey];
    }

    // [F-1] 抓包记录组装（仅 capturing 时定义，off 请求零闭包分配）：响应侧出口或
    // proxyReq error 触发，幂等。等请求侧旁路结算后组装三元组/截断标记，交 ingest
    // （落盘队列）+ pushMem（内存环形缓冲）；任何组装异常仅 warn 丢弃本条，绝不影响代理
    let finalizeCapture = null;
    if (capCtx) {
        finalizeCapture = async (extra = {}) => {
            if (capCtx.finished) return;
            capCtx.finished = true;
            try {
                if (capCtx.reqTee) {
                    const buf = await capCtx.reqTee.done;
                    // 快路径请求体按声明编码解码成明文入记录，并回填 model 元数据——
                    // 快路径网关不读 body（Task 3 语义翻转），modelRequested/modelFinal
                    // 此前只能退路径尾段兜底，这里以请求体里的顶层 model 为准
                    const r = capture.decodeCaptureBody(buf, req.headers['content-encoding'], cfg.capture.maxBody, capCtx.reqTee.state.truncated);
                    capCtx.requestBody = r.text;
                    capCtx.requestBodyTruncated = r.truncated;
                    capCtx.requestBodyDecodeError = r.decodeError;
                    // 回填 model 元数据：仅完整收集的请求体（截断体的 model 字符串可能被
                    // 切出残值，按 brief 口径维持原值——路径尾段兜底或 null）
                    if (!requestedModel && !r.truncated && r.text) {
                        const m = scanTopModel(r.text);
                        if (m) {
                            requestedModel = m;
                            detectedModel = m; // 上游原样收到该 body：modelFinal 同口径
                        }
                    }
                }
                if (capCtx.resP) await capCtx.resP; // 响应侧 tee 回填完成（缓冲出口为同步回填，无 resP）
                // 客户端侧 tee 结算晚于上游侧（转换流在代理流之后才结束）→ 必须等它回填，
                // 否则组装出的记录会缺客户端侧字节（字段不存在 ≠ 直连未改写）
                if (capCtx.clientP) await capCtx.clientP; // 客户端侧 tee 回填完成（缓冲出口同步回填，无 clientP）
                // 兜底组装先于缓冲出口 'end'（客户端中途断连）时收集未完成，空体+truncated=false
                // 自相矛盾——统一标 truncated 表达"记录侧不完整"（tee 出口由 settle 的
                // total>maxBody 语义覆盖，不受此影响）
                if (capCtx.resBuffering) capCtx.responseBodyTruncated = true;
                const record = {
                    v: 1,
                    t: new Date(capCtx.t0).toISOString(),
                    id: capCtx.id,
                    method: req.method,
                    path: pathname,
                    endpoint: entryEndpoint.path,
                    backend: targetBackendId,
                    resolvedAliasTarget,
                    modelRequested: requestedModel || null,
                    // modelFinal = 上游实际收到的模型名口径：转换/档3b 看 bodyJson.model（已含映射替换），
                    // 档3a splice 看 modelFinalOverride（bodyJson 为 null），其余（含档2/快路径）退 detectedModel
                    modelFinal: (bodyJson && typeof bodyJson.model === 'string' && bodyJson.model) || modelFinalOverride || detectedModel || null,
                    status: extra.status !== undefined ? extra.status : (capCtx.proxyRes ? capCtx.proxyRes.statusCode : 0),
                    protocolConverted: needsConversion,
                    stream: capCtx.stream,
                    durationMs: Date.now() - capCtx.t0,
                    // 元数据段：截断标记 + 各侧字节数（排在 header 数组之前）。
                    // 归档扫描器的快路径切在 body 字段组起点——字节数落在元数据段才取得到，
                    // 否则只能退化成整行 parse（含上兆 body）
                    requestBodyTruncated: capCtx.requestBodyTruncated,
                    responseBodyTruncated: capCtx.responseBodyTruncated,
                    requestBodyBytes: Buffer.byteLength(capCtx.requestBody, 'utf8'),
                    responseBodyBytes: Buffer.byteLength(capCtx.responseBody, 'utf8'),
                    upstreamRequestBodyBytes: upstreamPlain !== null ? Buffer.byteLength(upstreamPlain, 'utf8') : 0,
                    // 客户端侧的字节数与截断标记同属元数据段（字段缺失 = 客户端字节等于上游字节）：
                    // 与另两侧的截断标记对称，归档列表据此标出"客户端侧截断"
                    ...(capCtx.clientResponseBody
                        ? {
                            clientResponseBodyBytes: Buffer.byteLength(capCtx.clientResponseBody, 'utf8'),
                            clientResponseBodyTruncated: capCtx.clientResponseBodyTruncated,
                        }
                        : null),
                    requestHeaders: capture.maskHeaders(req.rawHeaders),
                    upstreamRequestHeaders: capture.maskHeaders(flattenHeaders(outboundHeaders)),
                    responseHeaders: capCtx.proxyRes ? capture.maskHeaders(capCtx.proxyRes.rawHeaders) : [],
                    requestBody: capCtx.requestBody,
                    responseBody: capCtx.responseBody,
                };
                if (upstreamPlain !== null) record.upstreamRequestBody = upstreamPlain; // 仅档3（转换/改写）有：编码前明文
                if (capCtx.clientResponseBody) { // 仅转换/改写场景有（直连未改写则整组字段不存在）
                    record.clientResponseBody = capCtx.clientResponseBody;
                }
                // 解码失败降级时才出现的字段（body 字段组之后、captureFile 之前——
                // captureFile 由 ingest 落盘前回填，恒为末键）
                if (capCtx.requestBodyDecodeError) record.requestBodyDecodeError = capCtx.requestBodyDecodeError;
                if (capCtx.responseBodyDecodeError) record.responseBodyDecodeError = capCtx.responseBodyDecodeError;
                if (extra.error) record.error = extra.error; // proxyReq error → status:0 + error
                capture.ingest(capState, cfg, record);
                capture.pushMem(capState, record);
            } catch (e) {
                console.warn(`[${new Date().toISOString()}] 抓包: 记录组装异常(${e.message})，丢弃本条`);
            }
        };
        // 兜底：响应 close（含客户端提前断开）时强制结算请求侧旁路并组装，保证记录不悬挂
        res.once('close', () => {
            if (capCtx.reqTee) capCtx.reqTee.finish();
            finalizeCapture();
        });
    }

    // [F] 发起转发（根据协议选择http/https）
    const requestLib = backendConfig._protocol === 'https:' ? https : http;
    const proxyReq = requestLib.request({
        hostname: backendConfig._hostname,
        port: backendConfig._port,
        path: targetPath,
        method: req.method,
        headers: outboundHeaders,
        timeout: 0,
        keepAlive: true
    }, (proxyRes) => {
        if (capCtx) capCtx.proxyRes = proxyRes;
        // 响应头清理
        const responseHeaders = { ...proxyRes.headers };
        const toRemove = ['server', 'x-powered-by', 'x-request-id', 'via', 'x-cache',
            'access-control-allow-origin', 'content-security-policy',
            'strict-transport-security', 'x-content-type-options'];
        toRemove.forEach(h => delete responseHeaders[h]);

        // [G] 429/529 限流/过载日志 + Retry-After 覆写
        if (proxyRes.statusCode === 429 || proxyRes.statusCode === 529) {
            const isPassthrough = !(entryEndpoint.inboundBearer || entryEndpoint.inboundApiKey);
            const tokenInfo = isPassthrough ? maskToken(authHeader || apiKeyHeader) : '';
            const retryAfter = proxyRes.headers['retry-after'];
            let retryInfo = '无';
            let retryAfterSec = 0;
            if (retryAfter) {
                const asNum = Number(retryAfter);
                if (!isNaN(asNum)) {
                    retryAfterSec = asNum;
                    retryInfo = `${asNum}s`;
                } else {
                    const retryDate = new Date(retryAfter);
                    if (!isNaN(retryDate.getTime())) {
                        retryAfterSec = Math.max(0, Math.round((retryDate.getTime() - Date.now()) / 1000));
                        retryInfo = `${retryAfterSec}s`;
                    } else {
                        retryInfo = retryAfter;
                    }
                }
                // Retry-After 覆写：入口优先级高于后端
                const maxRetry = endpoint.maxRetryAfter ?? backendConfig.maxRetryAfter;
                if (maxRetry != null && retryAfterSec > maxRetry) {
                    responseHeaders['retry-after'] = String(maxRetry);
                    if (cfg.log.rateLimit) retryInfo += ` -> ${maxRetry}s`;
                }
            }
            if (cfg.log.rateLimit) console.warn(`${logPrefix} 限流/过载: 后端返回 ${proxyRes.statusCode}, Retry-After: ${retryInfo}, 模型: ${detectedModel || 'unknown'}, 入口: ${entryEndpoint.path}, 后端: ${targetBackendId}${isPassthrough ? `, Token: ${tokenInfo}` : ''}`);
        }

        // 响应侧旁路收集（仅 capturing 时非 null，off 请求零闭包分配）：tee 出口挂 capped
        // tee（同请求侧 drain 规则）；改写/转换 JSON 出口复用现有 chunks 缓冲，不再加 tee
        // （少一次 copy）。收集结算即回填 responseBody 并组装记录（幂等由 finalizeCapture 保证）
        const wireResTee = capCtx ? (stream) => {
            capCtx.stream = stream;
            const tee = attachTee(proxyRes, cfg.capture.maxBody);
            // 回填经 resP 暴露给 finalizeCapture：兜底路径若先触发组装，
            // 也必须等响应侧收集结算拿到已回填的值，绝不带空值落盘。
            // 按 Content-Encoding 解码成明文入记录；截断口径以解码后字节计
            // （tee.state.truncated 只反映线上字节，作为 collectedTruncated 传入兜底）
            capCtx.resP = tee.done.then((buf) => {
                const r = capture.decodeCaptureBody(buf, proxyRes.headers['content-encoding'], cfg.capture.maxBody, tee.state.truncated);
                capCtx.responseBody = r.text;
                capCtx.responseBodyTruncated = r.truncated;
                capCtx.responseBodyDecodeError = r.decodeError;
                finalizeCapture(); // tee 结算即组装（幂等）；兜底 res close 为候补触发
            });
        } : null;
        const captureBufferedBody = capCtx ? (buf) => {
            capCtx.resBuffering = false; // 'end' 兜底落地:收集已完成
            capCtx.stream = false;
            // 原始上游响应体按声明编码解码后入记录（缓冲出口全量在手，截断按解码后字节现算）
            const r = capture.decodeCaptureBody(buf, proxyRes.headers['content-encoding'], cfg.capture.maxBody);
            capCtx.responseBody = r.text;
            capCtx.responseBodyTruncated = r.truncated;
            capCtx.responseBodyDecodeError = r.decodeError;
            finalizeCapture();
        } : null;
        // 客户端侧响应体采集（仅转换/改写场景）：直连未改写时客户端字节 == 上游字节，
        // 不重复抓（否则响应侧体积白白翻倍）。截断上限与另两侧同口径（CAPTURE_MAX_BODY）。
        // truncated 缺省 → 按 buf 长度与上限现算（缓冲出口：全量在手，切片即可）；
        // 流式出口传 tee.state.truncated —— tee 已按上限截断，buf 长度不再反映原始长度。
        const captureClientBody = (capCtx && (needsConversion || rewriteModel)) ? (buf, truncated) => {
            const max = cfg.capture.maxBody;
            const cut = truncated === undefined ? (max > 0 && buf.length > max) : !!truncated;
            capCtx.clientResponseBodyTruncated = cut;
            capCtx.clientResponseBody = (cut && max > 0 ? buf.subarray(0, max) : buf).toString('utf8');
        } : null;
        // 客户端侧流式采集：在转换/改写流的输出上再挂一道 capped tee（与上游侧同款双出口：
        // 主链路 src.pipe(res) 不变，attachTee 内部再挂一路旁路收集）。回填经 clientP 暴露给
        // finalizeCapture：上游侧先结算不代表客户端侧已收齐，必须等它回填再组装记录。
        const wireClientTee = captureClientBody ? (src) => {
            const tee = attachTee(src, cfg.capture.maxBody);
            capCtx.clientP = tee.done.then((buf) => {
                captureClientBody(buf, tee.state.truncated);
            });
        } : null;

        if (!needsConversion) {
            if (rewriteModel) {
                const contentType = proxyRes.headers['content-type'] || '';
                // SSE：字节级改写流替换每个 chunk 中的 "model":"..."
                if (contentType.includes('text/event-stream')) {
                    delete responseHeaders['content-length'];
                    res.writeHead(proxyRes.statusCode, responseHeaders);
                    const rewriteStream = converter.createModelRewriteStream(requestedModel);
                    if (wireClientTee) wireClientTee(rewriteStream); // 客户端侧字节 = 改写后的 SSE 流
                    proxyRes.pipe(rewriteStream).pipe(res);
                    if (wireResTee) wireResTee(true);
                    return;
                }
                // 非流式 JSON：缓冲后改写顶层 model 字段
                if (contentType.includes('application/json')) {
                    const rawChunks = [];
                    if (capCtx) capCtx.resBuffering = true; // 缓冲出口开始收集
                    proxyRes.on('data', chunk => rawChunks.push(chunk));
                    proxyRes.on('end', () => {
                        const rawBody = Buffer.concat(rawChunks);
                        let out = rawBody;
                        try {
                            const obj = JSON.parse(rawBody.toString('utf8'));
                            if (obj && typeof obj.model === 'string') {
                                obj.model = requestedModel;
                                out = Buffer.from(JSON.stringify(obj));
                            }
                        } catch { /* 非 JSON 主体原样返回 */ }
                        // 内容已重新序列化：去掉 chunked 标记，按新长度回填
                        delete responseHeaders['transfer-encoding'];
                        responseHeaders['content-length'] = out.length;
                        res.writeHead(proxyRes.statusCode, responseHeaders);
                        if (captureClientBody) captureClientBody(out); // 客户端侧字节 = 改写后的产物
                        res.end(out);
                        if (captureBufferedBody) captureBufferedBody(rawBody); // 抓原始上游响应体，非改写产物
                    });
                    return;
                }
            }
            res.writeHead(proxyRes.statusCode, responseHeaders);
            proxyRes.pipe(res);
            if (wireResTee) wireResTee((proxyRes.headers['content-type'] || '').includes('text/event-stream'));
            return;
        }

        // 协议转换时移除编码相关头部（内容已被重新序列化）
        delete responseHeaders['content-encoding'];
        delete responseHeaders['transfer-encoding'];

        const isStreaming = bodyJson?.stream === true;
        const upstreamIsSse = (proxyRes.headers['content-type'] || '').includes('text/event-stream');

        if (isStreaming && upstreamIsSse) {
            responseHeaders['content-type'] = 'text/event-stream';
            delete responseHeaders['content-length'];
            res.writeHead(proxyRes.statusCode, responseHeaders);
            res.socket.setNoDelay(true);
            // model 传 null：跟随上游返回的真实模型名；requested 时固定用客户端请求名
            const transformer = convTarget === 'chat'
                ? converter.createAnthropicStreamTransformer(
                    rewriteModel ? requestedModel : null,
                    anthropicInputTokens,
                    convCtx
                )
                : converter.createAnthropicResponsesStreamTransformer(
                    rewriteModel ? requestedModel : null,
                    anthropicInputTokens,
                    convCtx
                );
            if (wireClientTee) wireClientTee(transformer); // 客户端侧字节 = 转换后的 SSE 流
            proxyRes.pipe(transformer).pipe(res);
            if (wireResTee) wireResTee(true);
        } else {
            const chunks = [];
            if (capCtx) capCtx.resBuffering = true; // 缓冲出口开始收集
            proxyRes.on('data', chunk => chunks.push(chunk));
            proxyRes.on('end', () => {
                const rawBuf = Buffer.concat(chunks);
                const rawBody = rawBuf.toString('utf8');
                let outBuf = rawBuf;          // 默认原样透传上游正文（非 JSON / 转换异常兜底）
                let outContentType = null;    // null = 不改写 content-type（原样透传分支）
                try {
                    let parsed = null;
                    let parsedOk = true;
                    try { parsed = JSON.parse(rawBody); } catch { parsedOk = false; }
                    if (parsedOk) {
                        const isError = proxyRes.statusCode >= 400
                            || (parsed && (parsed.error || parsed.type === 'error'));
                        if (isError) {
                            const errObj = converter.convertUpstreamErrorToAnthropic(parsed, proxyRes.statusCode);
                            if (isStreaming && proxyRes.statusCode < 400) {
                                // 流式请求 + 2xx 错误体：单条 SSE error 事件，不补 message_start
                                outBuf = Buffer.from(converter.formatSSE('error', errObj));
                                outContentType = 'text/event-stream';
                            } else {
                                // status>=400 或非流式：Anthropic 错误 JSON，状态码保持上游值
                                outBuf = Buffer.from(JSON.stringify(errObj));
                                outContentType = 'application/json';
                            }
                        } else {
                            const message = convTarget === 'chat'
                                ? converter.convertOpenaiToAnthropicResponse(
                                    parsed,
                                    rewriteModel ? requestedModel : undefined,
                                    convCtx
                                )
                                : converter.convertResponsesToAnthropicResponse(
                                    parsed,
                                    rewriteModel ? requestedModel : undefined,
                                    convCtx
                                );
                            if (isStreaming) {
                                // 流式请求但上游忽略 stream 回了非 SSE 成功 JSON：展开为完整 Anthropic SSE
                                outBuf = Buffer.from(converter.anthropicMessageToSse(message));
                                outContentType = 'text/event-stream';
                            } else {
                                outBuf = Buffer.from(JSON.stringify(message));
                                outContentType = 'application/json';
                            }
                        }
                        delete responseHeaders['content-length'];
                    }
                } catch {
                    // 整段转换异常兜底：回退原样透传上游正文
                    outBuf = rawBuf;
                    outContentType = null;
                }
                if (outContentType) responseHeaders['content-type'] = outContentType;
                res.writeHead(proxyRes.statusCode, responseHeaders);
                if (captureClientBody) captureClientBody(outBuf); // 客户端侧字节 = 转换产物/兜底原文
                res.end(outBuf);
                if (captureBufferedBody) captureBufferedBody(rawBuf); // 抓原始上游响应体，非转换产物
            });
        }
    });

    // 上游连接错误：capturing 时先结算请求侧旁路再组装记录（status:0 + error），均回 502
    if (capCtx) {
        proxyReq.on('error', (e) => {
            console.error(`${logPrefix} 代理层异常: ${e.message}`);
            if (capCtx.reqTee) capCtx.reqTee.finish(); // 请求侧旁路立即结算（已收内容如实入记录）
            finalizeCapture({ status: 0, error: e.message });
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: "Proxy upstream error" }));
            }
        });
    } else {
        proxyReq.on('error', (e) => {
            console.error(`${logPrefix} 代理层异常: ${e.message}`);
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: "Proxy upstream error" }));
            }
        });
    }

    if (outboundBody !== null) {
        // 档3：改写/转换后的出站字节（带声明编码时已重编码）
        proxyReq.write(outboundBody);
        proxyReq.end();
    } else if (rawWire !== null) {
        // 档2：原字节透传——转发的是线上原字节，不是解码缓冲 rawClientBody
        proxyReq.write(rawWire);
        proxyReq.end();
    } else if (capCtx && !capCtx.requestBody) {
        // 快路径与非 JSON/GET 的 pipe 路径：capturing 且请求体未经 readBody 缓冲时加 capped tee
        // （PassThrough 分流，收满 drain 丢弃）。快路径 JSON 的明文由此旁路收集（model 回填在
        // finalize）；档2/3 的 JSON 请求体已被 readBody 消费且明文在 requestBody，再挂 tee 只会
        // 拿空缓冲覆盖回填
        capCtx.reqTee = attachTee(req, cfg.capture.maxBody);
        req.pipe(proxyReq);
    } else {
        req.pipe(proxyReq);
    }
});

// 抓包在途请求计数（activeConnections 口径 = 在途请求数，非 TCP socket 数——keep-alive
// 空闲连接会让 socket 指标常驻非零）：server 'request' +1、响应 close -1。
// 挂 server 级别而非每请求 handler 内，含 /_admin 流量（仅计数，不产生抓包记录）。
// 回调首行查模块级最新 config：未配 CAPTURE_DIR 时零钩子（reload 配上/摘掉即时生效）；
// 已配置但网页开关关闭仍计数——请求流页头 activeConnections 依赖它
server.on('request', (rq, rs) => {
    if (!config.capture.dir) return;
    capture.reqInc(capState);
    rs.on('close', () => capture.reqDec(capState));
});

server.listen(config.listen.port, config.listen.host, () => {
    console.log(`[${new Date().toISOString()}] Impersonator Proxy (Bun 极致伪装版) 启动成功`);
    console.log(`[监听地址] http://${config.listen.host}:${config.listen.port}`);
    // 节假日日历后台拉取：tick 已提为模块级（读 holidayCal 持有者，reload 换源后同样立即执行）
    holidayTick();
    setInterval(holidayTick, 24 * 3600 * 1000);
});
