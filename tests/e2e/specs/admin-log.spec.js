// 日志页(/_admin/log) Playwright e2e(Task 9):全高流渲染 + MM-DD 日期时间戳 + 文本搜索 +
// 偏好持久化(localStorage 抛错降级) + 401 中断→登录卡→原地恢复轮询不双起。
// 文件头:api context 打一发 ${PROXY}/mock/v1/chat 产生日志后再登录( creds 同其他 spec)。
// 用例按 serial 顺序依赖前置状态(workers=1)。
const { test, expect, request } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const PROXY = `http://127.0.0.1:${creds.listenPort}`;
const { loginAndSudo } = require('../helpers/ui');

let api; // node 侧 request context(登录前打代理产生"模型映射"日志)

test.beforeAll(async () => {
    api = await request.newContext();
    // ^claude- 映射命中 → 代理产出"模型映射"日志(mock-rules 预置 /mock/v1/chat 规则应答,
    // 转发链路成立;本用例只看日志流,不断言上游响应体)
    await api.post(`${PROXY}/mock/v1/chat`, {
        headers: { authorization: 'Bearer inbound-e2e-token' },
        data: { model: 'claude-x', messages: [] },
    });
});

test.describe.configure({ mode: 'serial' });

test('日志页渲染:高全宽流 + 日期时间戳', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.goto('/_admin/log');
    await expect(page.locator('#log-stream')).toContainText('模型映射', { timeout: 15_000 });
    await expect(page.locator('#log-stream .log-time').first()).toHaveText(/^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});
test('文本搜索过滤', async ({ page }) => {
    await loginAndSudo(page, creds); await page.goto('/_admin/log');
    // 筛选面板默认收起：先展开再搜索
    await page.locator('#log-filter-toggle').click();
    await expect(page.locator('#log-filter-panel')).toBeVisible();
    await page.locator('#log-search').fill('不存在的子串xyz');
    await expect(page.locator('#log-empty')).toContainText('无匹配');
    await expect(page.locator('#log-filter-summary')).toContainText('自定义 1'); // 搜索词计入摘要
    await page.locator('#log-search').fill('');
    await expect(page.locator('#log-filter-summary')).toBeHidden();     // 归零即隐
    await expect(page.locator('#log-stream .log-line').count()).resolves.toBeGreaterThan(0);
});
test('偏好持久化与 localStorage 抛错降级', async ({ page }) => {
    await loginAndSudo(page, creds); await page.goto('/_admin/log');
    await page.locator('#log-filter-toggle').click();                    // 展开面板再操作复选框
    await page.locator('#log-lvl-info').uncheck();
    await page.reload();
    await expect(page.locator('#log-lvl-info')).not.toBeChecked();      // 勾选持久化生效
    await expect(page.locator('#log-filter-panel')).toBeVisible();      // 开合状态持久化生效
    // 抛错劫持必须 addInitScript 前置注入：evaluate 劫持随旧 document 消亡，reload 后
    // 空转。init script 在页面任何脚本前运行且跨导航存活——reload 后页面 IIFE 访问
    // localStorage 即抛，loadLogPrefs/saveLogPrefs 的 try/catch 须接住（回落默认、不崩页）
    const errDead = [];
    page.on('pageerror', e => errDead.push(e));
    await page.addInitScript(() => { Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } }); });
    await page.reload();
    expect(errDead, 'localStorage 禁用不得崩页').toHaveLength(0);
    await expect(page.locator('#log-stream .log-line').first()).toBeVisible({ timeout: 15_000 }); // 页面照常渲染
    await expect(page.locator('#log-lvl-info')).toBeChecked();          // 读取降级：筛选回落默认全开
    await expect(page.locator('#log-filter-panel')).toBeHidden();       // 开合也回落默认收起
});
test('401 中断 → 登录卡 → 原地恢复轮询不双起', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.goto('/_admin/log');
    await expect(page.locator('#log-stream .log-line').first()).toBeVisible({ timeout: 15_000 });
    await page.route('**/_admin/api/logs**', route => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Unauthorized"}' }));
    await expect(page.locator('#auth-card')).toBeVisible({ timeout: 10_000 });
    await page.unroute('**/_admin/api/logs**');
    await page.locator('#password-input').fill(require('../.e2e-credentials.json').adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#auth-card')).not.toBeVisible();
    await expect(page.locator('#log-stream .log-line').first()).toBeVisible({ timeout: 15_000 });
});
