// impersonator 启动包装(Playwright webServer 调用):
// 生成临时 env 文件(凭据/上游/抓包目录)与初始 endpoints.json,spawn bun impersonator.js,
// 退出时转发信号并清理临时目录。
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MOCK_PORT = 9210;
const LISTEN_PORT = 9211;
const ADMIN_PASSWORD = 'e2e-admin-pass';
const SUDO_PASSWORD = 'e2e-sudo-pass';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-e2e-'));
const captureDir = path.join(tmp, 'capture');
fs.mkdirSync(captureDir, { recursive: true });

const endpointsFile = path.join(tmp, 'endpoints.json');
// 初始端点: /mock/v1 通配转发到 mock 上游(含大响应端点与聊天端点)
fs.writeFileSync(endpointsFile, JSON.stringify([
    { path: '/mock/v1', protocol: 'openai', default_backend: 'mock',
      mappings: [{ pattern: '^claude-', target_backend: 'mock', target_model: 'mock-model' }] },
], null, 2));

const envFile = path.join(tmp, 'imp.env');
fs.writeFileSync(envFile, [
    `LISTEN_PORT=${LISTEN_PORT}`,
    `ADMIN_PASSWORD=${ADMIN_PASSWORD}`,
    `SUDO_PASSWORD=${SUDO_PASSWORD}`,
    `ENV_FILE=${envFile}`,
    `ENDPOINTS_FILE=${endpointsFile}`,
    `CAPTURE_DIR=${captureDir}`,
    'CAPTURE_MAX_BODY=1048576',
    `BACKENDS=${JSON.stringify({ mock: { target: `http://127.0.0.1:${MOCK_PORT}`, protocol: 'openai' } })}`,
].join('\n'));

// 凭据写入临时文件供测试进程/排障读取(不进仓库)
fs.writeFileSync(path.join(__dirname, '.e2e-credentials.json'), JSON.stringify({
    adminPassword: ADMIN_PASSWORD,
    sudoPassword: SUDO_PASSWORD,
    listenPort: LISTEN_PORT,
    mockPort: MOCK_PORT,
    captureDir,
}));

const child = spawn('bun', ['impersonator.js'], {
    cwd: path.join(__dirname, '..', '..'),
    env: Object.assign({}, process.env, { ENV_FILE: envFile }),
    stdio: 'inherit',
});
const cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} };
child.on('exit', code => { cleanup(); process.exit(code ?? 0); });
for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { child.kill(sig); });
}
