// impersonator 启动包装(Playwright webServer 调用):
// 生成临时 env 文件(凭据/上游/抓包目录)与初始 endpoints.json,spawn bun src/impersonator.js,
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
// /mock/peak: 全天双窗形态示范(UTC 00:00-12:00 + 12:00-00:00,含头不含尾恰铺满全天恒段内),
// peak-gating.spec.js 依赖「任意时刻 POST 均过闸 429」这一确定性
fs.writeFileSync(endpointsFile, JSON.stringify([
    { path: '/mock/v1', protocol: 'openai', default_backend: 'mock',
      mappings: [{ pattern: '^claude-', target_backend: 'mock', target_model: 'mock-model' }] },
    // anthropic-compat 端点(protocol:'anthropic' 经 PROTOCOL_ALIASES 归一为 anthropic-compat)
    // + openai 后端 = 协议转换部署:客户端发 Anthropic 形态、上游收 OpenAI 形态。
    // 客户端侧响应字节(转换后的形态)只有这种部署下才存在。
    { path: '/mock/anthropic', protocol: 'anthropic', default_backend: 'mock',
      mappings: [{ pattern: '^claude-', target_backend: 'mock', target_model: 'mock-model' }] },
    { path: '/mock/peak', protocol: 'openai', default_backend: 'mock',
      peak: { tz: 'UTC', spillMin: 0, windows: [{ start: '00:00', end: '12:00' }, { start: '12:00', end: '00:00' }] } },
], null, 2));

const envFile = path.join(tmp, 'imp.env');
// 节假日数据源夹具:双本地源 + 仅当年文件——当年在源 1 命中;次年源 1/源 2 双 ENOENT
// (皆 notFound)→ 确定性 pending(「未公布」预期态,不记 lastError),与网络无关,
// e2e 全程离线不变。admin-console spec 据此断言面板多源链次序(「1. …(本地) → 2. …(本地)」)
// 与未公布注记。
const holidayDir = path.join(tmp, 'holiday-cn');
fs.mkdirSync(holidayDir, { recursive: true });
const holidayDirNext = path.join(tmp, 'holiday-cn-next'); // 空目录:次年源 2 亦 ENOENT → pending
fs.mkdirSync(holidayDirNext, { recursive: true });
const Y = new Date().getFullYear();
fs.writeFileSync(path.join(holidayDir, `${Y}.json`),
    JSON.stringify({ days: [{ name: 'e2e-off', date: `${Y}-05-01`, isOffDay: true }] }));
fs.writeFileSync(envFile, [
    `LISTEN_PORT=${LISTEN_PORT}`,
    `ADMIN_PASSWORD=${ADMIN_PASSWORD}`,
    `SUDO_PASSWORD=${SUDO_PASSWORD}`,
    `ENV_FILE=${envFile}`,
    `ENDPOINTS_FILE=${endpointsFile}`,
    `CAPTURE_DIR=${captureDir}`,
    'CAPTURE_MAX_BODY=1048576',
    `HOLIDAY_CN_SOURCE=${holidayDir},${holidayDirNext}`,
    `BACKENDS=${JSON.stringify({ mock: { target: `http://127.0.0.1:${MOCK_PORT}`, protocol: 'openai' } })}`,
].join('\n'));

// 凭据写入临时文件供测试进程/排障读取(不进仓库)
fs.writeFileSync(path.join(__dirname, '.e2e-credentials.json'), JSON.stringify({
    adminPassword: ADMIN_PASSWORD,
    sudoPassword: SUDO_PASSWORD,
    listenPort: LISTEN_PORT,
    mockPort: MOCK_PORT,
    captureDir,
    endpointsFile, // 重载用例直接改写该文件再点「重载配置」(agent 免 SIGHUP 全链路)
}));

const child = spawn('bun', ['src/impersonator.js'], {
    cwd: path.join(__dirname, '..', '..'),
    // TZ 显式固定 UTC：不随宿主机时区漂移——peak-gating 用例 5 的「tz 留空=服务器本地」
    // 相对窗「恒段外」判定、状态摘要推导均依赖服务器时区确定（= UTC）
    env: Object.assign({}, process.env, { ENV_FILE: envFile, TZ: 'UTC' }),
    stdio: 'inherit',
});
const cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} };
child.on('exit', code => { cleanup(); process.exit(code ?? 0); });
for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { child.kill(sig); });
}
