// endpoints-store.js
// 端点配置写侧：凭据合并、白名单整形、重复 path 校验、0660 原子写（保持组共享可编辑）、保存串行链
// PUT /_admin/api/endpoints（Task 10）的写盘前置工具，全部零依赖纯函数（串行链除外）

const fs = require('fs');
const crypto = require('crypto');

// 端点白名单字段：落盘唯一形态，其余（含 matchPath 等提交期标记）一律剥离；
// peak（端点/映射级高峰窗口）属三层绑定中下两级，随端点与映射透传落盘
const EP_FIELDS = ['path', 'alias_target', 'protocol', 'stripPathPrefix', 'responseModel', 'maxRetryAfter',
    'default_backend', 'inboundBearer', 'inboundApiKey', 'peak', 'mappings', 'disabled'];
const MAP_FIELDS = ['pattern', 'target_backend', 'target_model', 'target_protocol', 'peak', 'disabled'];

// 乐观锁失败文案：saveChain 的 409 对象与路由快速路径共用单一出处（防字面漂移）
const REV_STALE_ERROR = '配置已被其他保存更新，请刷新后重试';

// 掩码形态判定：含 *** 或含 '...'（maskToken 分隔符）均视为展示值被原样回传
function looksMasked(v) {
    return /\*{3,}/.test(v) || v.includes('...');
}

/**
 * 凭据合并：submitted 每项按 matchPath（缺省=自身 path）定位现端点继承 inbound 凭据。
 * 凭据字段三态：缺席=保持继承值；null=清除；字符串=设置新值。
 * 字符串若呈掩码形态 → {error}（防前端把脱敏回显当新值写盘）。
 */
function mergeCredentials(submitted, currentEndpoints) {
    const arr = [];
    for (const sub of submitted || []) {
        const matchPath = sub.matchPath || sub.path;
        const cur = (currentEndpoints || []).find((e) => e.path === matchPath);
        const out = { ...sub };
        for (const f of ['inboundBearer', 'inboundApiKey']) {
            const v = sub[f];
            if (typeof v === 'string') {
                if (looksMasked(v)) {
                    return { error: '凭据字段含掩码形态值，请通过三态控件提交（保持不变/清除/输入新值）' };
                }
                out[f] = v;
            } else if (v === null) {
                out[f] = null; // 显式清除
            } else if (v === undefined) {
                out[f] = cur ? cur[f] : undefined; // 缺席=保持；新端点无继承值
            } else {
                return { error: '凭据字段必须为字符串或 null' }; // 数字/对象等：fail-fast，不静默按保持处理
            }
        }
        arr.push(out);
    }
    return { arr };
}

/**
 * 白名单整形：全新容器（新数组/新对象），值按引用透传，不做深拷贝。
 */
function reshapeWhitelist(arr) {
    return (arr || []).map((e) => {
        const out = {};
        for (const f of EP_FIELDS) out[f] = e[f];
        out.mappings = (e.mappings || []).map((m) => {
            const mo = {};
            for (const f of MAP_FIELDS) mo[f] = m[f];
            return mo;
        });
        return out;
    });
}

/**
 * 重复 path 校验：完全重复 → {error}（400 文案）；前缀重叠 → {warnings}（首中语义遮蔽提示，可并存）。
 */
function validateNoDupPath(arr) {
    const paths = (arr || []).map((e) => e.path);
    for (let i = 0; i < paths.length; i++) {
        for (let j = i + 1; j < paths.length; j++) {
            if (paths[i] === paths[j]) return { error: `端点 path 完全重复: ${paths[i]}` };
        }
    }
    const warnings = [];
    for (let i = 0; i < paths.length; i++) {
        for (let j = i + 1; j < paths.length; j++) {
            const [a, b] = [paths[i], paths[j]];
            if (a.startsWith(b) || b.startsWith(a)) {
                const [short, long] = a.length <= b.length ? [a, b] : [b, a];
                warnings.push(`端点 path 前缀重叠: ${short} 与 ${long}（首中语义下后者可能被遮蔽）`);
            }
        }
    }
    return { warnings };
}

/**
 * 原子写：tmp 同目录（同文件系统保证 rename 原子），0660 落盘（保持组共享可编辑），失败清理 tmp。
 */
function atomicWrite0660(filePath, content) {
    // randomBytes 定长 8 hex:Math.random().toString(36) 可能短于 6 字符(0 开头等),碰撞面更大
    const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
        fs.writeFileSync(tmp, content, { mode: 0o660 });
        fs.chmodSync(tmp, 0o660); // writeFileSync 的 mode 受进程 umask 掩蔽(systemd 默认 022 抹组写位)，显式 chmod 保证组共享可编辑
        fs.renameSync(tmp, filePath);
    } catch (err) {
        try { fs.unlinkSync(tmp); } catch (_) { /* tmp 可能尚未建出 */ }
        throw err;
    }
}

// 保存串行链：进程内把"校验-写-reload"串行化，防双标签页并发静默覆盖
let chain = Promise.resolve();

/**
 * saveChain(run, revCheck)：run 严格在前序结算后执行。
 * revCheck 在串行段执行时重查（乐观锁），返回 falsy → 跳过执行体并抛 {code:409}。
 * 链永不满拒：结果吞掉只保串行，本次成败由返回的 promise 表达。
 */
function saveChain(run, revCheck) {
    const exec = chain.then(() => {
        if (typeof revCheck === 'function' && !revCheck()) {
            throw { code: 409, error: REV_STALE_ERROR };
        }
        return run(revCheck);
    });
    chain = exec.then(() => {}, () => {});
    return exec;
}

/**
 * ENDPOINTS_FILE 文本解析：对象形态 {endpoints:[...], backendPeaks:{...}}。
 * 旧数组形态兼容读取（backendPeaks 视为 {}）；对象缺 endpoints 数组 → 抛错；
 * backendPeaks 缺省宽容为 {}（显式给出时须为普通对象，null/数组等 → 抛错）。
 * 全部抛错与坏 JSON 同语义（启动退出 / 重载保旧）。
 */
function parseEndpointsFileText(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (e) {
        throw new Error(`ENDPOINTS_FILE JSON 解析失败: ${e.message}`);
    }
    if (Array.isArray(parsed)) return { endpoints: parsed, backendPeaks: {} };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.endpoints)) {
        throw new Error('ENDPOINTS_FILE 形态无效: 须为端点数组（旧形态）或 {endpoints:[...], backendPeaks:{...}} 对象');
    }
    const bp = parsed.backendPeaks === undefined ? {} : parsed.backendPeaks;
    if (!bp || typeof bp !== 'object' || Array.isArray(bp)) {
        throw new Error('ENDPOINTS_FILE 形态无效: backendPeaks 须为 {后端id: peak} 普通对象');
    }
    return { endpoints: parsed.endpoints, backendPeaks: bp };
}

/**
 * ENDPOINTS_FILE 写盘序列化：对象形态整体落盘（endpoints 数组 + backendPeaks 绑定表），
 * 由 atomicWrite0660 的调用方取其返回值写入。
 */
function serializeEndpointsFile(endpoints, backendPeaks) {
    return JSON.stringify({ endpoints, backendPeaks }, null, 2);
}

module.exports = { mergeCredentials, reshapeWhitelist, validateNoDupPath, atomicWrite0660, saveChain, REV_STALE_ERROR, parseEndpointsFileText, serializeEndpointsFile };
