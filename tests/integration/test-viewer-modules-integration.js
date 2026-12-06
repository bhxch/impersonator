// test-viewer-modules-integration.js
// 浏览器共享模块（src/viewer/）集成测试：spawn 真实服务（bun src/impersonator.js），
// 验证 /_admin/viewer/<name>.js 白名单静态路由与、管理页 CSP 的 script-src 放宽。
// 运行：node --test tests/integration/test-viewer-modules-integration.js（需本机安装 bun）
// 模式复制 test-admin-integration.js（findFreePort/waitFor/spawn/after 兜底强杀）。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

// 被 spawn 的主程序:入口在 src/,工作目录为仓库根(相对路径解析基准)
const APP_ENTRY = path.join(__dirname, '..', '..', 'src', 'impersonator.js');
const APP_CWD = path.join(__dirname, '..', '..');

const PASSWORD = 'viewer-pass-123';

let child = null;
let BASE = '';    // 形如 http://127.0.0.1:<port>，各用例据此拼接路径
let cookie = '';  // admin 会话 cookie：白名单用例里 '../config' 经 URL 归一化后落到
                   // /_admin/config.js（普通管理路由），带会话才落到 404 而非 401

// 从 26099 起探测空闲端口，占用则递增，避免与残留服务冲突
function findFreePort(start) {
    return new Promise((resolve, reject) => {
        const tryPort = (p, left) => {
            if (left <= 0) return reject(new Error(`26099 起未找到空闲端口`));
            const srv = net.createServer();
            srv.once('error', () => tryPort(p + 1, left - 1));
            srv.once('listening', () => srv.close(() => resolve(p)));
            srv.listen(p, '127.0.0.1');
        };
        tryPort(start, 50);
    });
}

async function waitFor(fn, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
        try { await fn(); return; } catch (e) { lastErr = e; }
        await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`等待超时(${label})：${lastErr}`);
}

before(async () => {
    const port = await findFreePort(26099);
    BASE = `http://127.0.0.1:${port}`;

    const env = {
        ...process.env,
        LISTEN_HOST: '127.0.0.1',
        LISTEN_PORT: String(port),
        ENV_FILE: '',        // 不读外部 env 文件，防本机环境干扰
        ENDPOINTS_FILE: '',
        ADMIN_PASSWORD: PASSWORD,
        BACKENDS: '{}',
        ENDPOINTS: '[]',
    };

    child = spawn('bun', [APP_ENTRY], { env, cwd: APP_CWD, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.resume(); // 服务日志量小，持续排空避免 pipe 缓冲阻塞
    child.stderr.resume();

    await waitFor(async () => {
        const r = await fetch(`${BASE}/_admin`);
        if (r.status !== 200) throw new Error(`status ${r.status}`);
    }, 15000, 'impersonator 服务启动');

    const lr = await fetch(`${BASE}/_admin/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(lr.status, 200, 'login 应成功');
    cookie = (lr.headers.get('set-cookie') || '').split(';')[0];
});

after(async () => {
    if (child) {
        child.kill('SIGTERM');
        await new Promise(resolve => {
            if (child.exitCode !== null) return resolve(); // 已退出
            child.once('exit', resolve);
            setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 2000); // 兜底强杀
        });
    }
});

describe('浏览器共享模块静态路由', () => {
    it('GET /_admin/viewer/json-scan.js 返回可执行的 JS', async () => {
        const res = await fetch(`${BASE}/_admin/viewer/json-scan.js`);
        assert.strictEqual(res.status, 200);
        assert.match(res.headers.get('content-type'), /application\/javascript/);
        assert.equal(res.headers.get('cache-control'), 'no-store', '模块应带 Cache-Control: no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff', '模块应带 X-Content-Type-Options: nosniff');
        const text = await res.text();
        assert.ok(text.includes('ViewerJsonScan'), '模块应挂到全局 ViewerJsonScan');
    });

    it('node 侧可 require 同一份实现', async () => {
        const mod = require('../../src/viewer/json-scan');
        assert.equal(mod.apiVersion, 1, 'UMD 的 node 分支应导出 apiVersion');
        // T3 起模块承载增量 JSON 扫描器，T4 起再加 JSON 逻辑行消费者
        assert.equal(typeof mod.scan, 'function', '应导出 scan 生成器');
        assert.equal(typeof mod.scanAll, 'function', '应导出 scanAll 便捷封装');
        // T17 的大 body 页直接用浏览器全局的这两个函数
        assert.equal(typeof mod.toLogicalLines, 'function', '应导出 toLogicalLines 逻辑行消费者');
        assert.equal(typeof mod.formatScalar, 'function', '应导出 formatScalar 标量归一化');
    });

    it('浏览器侧全局挂上完整的导出面', async () => {
        const res = await fetch(`${BASE}/_admin/viewer/json-scan.js`);
        assert.equal(res.status, 200);
        const text = await res.text();
        // 在"无 module、有 self"的上下文里执行 → 走 UMD 的浏览器分支
        const sandbox = { self: {} };
        vm.runInNewContext(text, sandbox);
        const api = sandbox.self.ViewerJsonScan;
        assert.ok(api, 'self.ViewerJsonScan 应被挂上');
        assert.equal(api.apiVersion, 1, '浏览器分支应导出 apiVersion');
        assert.equal(typeof api.scan, 'function', '应导出 scan 生成器');
        assert.equal(typeof api.scanAll, 'function', '应导出 scanAll 便捷封装');
        assert.equal(typeof api.toLogicalLines, 'function', '应导出 toLogicalLines 逻辑行消费者');
        assert.equal(typeof api.formatScalar, 'function', '应导出 formatScalar 标量归一化');
        // 浏览器分支与 node 分支是同一份实现：行为一致
        // （vm 上下文里的对象跨 realm，比对用字符串拼接避开原型差异）
        const lines = api.toLogicalLines('{"a":[1,"x"]}');
        assert.strictEqual(lines.lines.map(l => l.text).join('\n'),
            ['{', '  "a": [', '    1,', '    "x"', '  ]', '}'].join('\n'));
    });

    it('白名单外的文件名 404(不泄露 src/ 目录)', async () => {
        // 'config'/'impersonator' 在 src/ 下确实存在 → 404 证明未按路径拼接暴露整个 src/
        // '../config' 被 URL 归一化为 /_admin/config.js（普通管理路由）→ 同样 404
        // 'json-scan.js' 叠一层后缀 → 白名单不匹配 → 404
        for (const name of ['config', 'impersonator', '../config', 'json-scan.js']) {
            const res = await fetch(`${BASE}/_admin/viewer/${name}.js`, { headers: { Cookie: cookie } });
            assert.strictEqual(res.status, 404, `name=${name} 应 404`);
        }
    });
});

describe('管理页 CSP', () => {
    it('管理页 CSP 的 script-src 含 self', async () => {
        const res = await fetch(`${BASE}/_admin`);
        const csp = res.headers.get('content-security-policy');
        assert.match(csp, /script-src 'unsafe-inline' 'self'/);
        assert.equal(csp, "default-src 'none'; script-src 'unsafe-inline' 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            'CSP 除 script-src 放宽一档外其余指令应一字不动');
    });
});
