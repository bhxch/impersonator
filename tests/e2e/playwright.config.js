// Playwright e2e 配置:webServer 编排 mock 上游(9210)与 impersonator(9211),
// 浏览器走完整管理台 UI 流,转发/抓包断言混合 node 侧 fetch(经 request fixture)。
const { defineConfig, devices } = require('@playwright/test');

module.exports = defineConfig({
    testDir: './specs',
    timeout: 90_000,
    expect: { timeout: 15_000 },
    fullyParallel: false,          // 用例按 serial 顺序依赖前置状态(登录/提权/端点)
    workers: 1,
    retries: 0,
    reporter: [['list']],
    use: {
        baseURL: 'http://127.0.0.1:9211',
        trace: 'retain-on-failure',
    },
    webServer: [
        {
            command: 'bun ../../tools/mock-backend.js 9210 mock-rules.json',
            port: 9210,
            reuseExistingServer: false,
            timeout: 15_000,
            cwd: __dirname,
        },
        {
            command: 'bun start-impersonator.js',
            port: 9211,
            reuseExistingServer: false,
            timeout: 15_000,
            cwd: __dirname,
        },
    ],
});
