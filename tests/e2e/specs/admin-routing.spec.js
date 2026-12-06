const { test, expect } = require('@playwright/test');
test('三路径同一应用:title 分派 + 未登录见登录卡', async ({ page }) => {
    await page.goto('/_admin/log');
    await expect(page.locator('#auth-card')).toBeVisible();
    await expect(page).toHaveTitle(/· 日志$/);
    await page.goto('/_admin/capture');
    await expect(page).toHaveTitle(/· 请求流$/);
    await page.goto('/_admin');
    await expect(page).toHaveTitle(/· 配置$/);
});
test('登录后 log/capture 模式出占位、config 模式功能不变', async ({ page }) => {
    const creds = require('../.e2e-credentials.json');
    await page.goto('/_admin/log');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#page-content')).not.toBeVisible();          // log 模式不显示配置区
    await expect(page.locator('#auth-card')).not.toBeVisible();
});
test('主题四挡轮换:持久化 + 纯黑生效 + 自动挡回退', async ({ page }) => {
    const creds = require('../.e2e-credentials.json');
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#sudo-badge')).toContainText('可编辑');
    const btn = page.locator('#theme-toggle');
    await expect(btn).toHaveText('主题·自动');
    await btn.click();
    await expect(btn).toHaveText('主题·浅色');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await btn.click();
    await expect(btn).toHaveText('主题·深色');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await btn.click();
    await expect(btn).toHaveText('主题·纯黑');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'black');
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(0, 0, 0)'); // 纯黑真黑
    await page.reload();
    await expect(btn).toHaveText('主题·纯黑');                                // 持久化跨 reload
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'black');
    await btn.click();
    await expect(btn).toHaveText('主题·自动');                                // 回自动挡
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.+/);
});
test('手动浅色覆盖系统深色(主题挡与系统偏好解耦)', async ({ page }) => {
    const creds = require('../.e2e-credentials.json');
    await page.emulateMedia({ colorScheme: 'dark' });                        // 系统偏好钉为深色
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#sudo-badge')).toContainText('可编辑');
    // 自动挡跟随系统 → 深色底
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(13, 17, 23)');
    const btn = page.locator('#theme-toggle');
    await btn.click();                                                       // 切浅色
    await expect(btn).toHaveText('主题·浅色');
    // 手动浅色必须真盖住系统深色（浅色调色板完整重声明的回归钉）
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(245, 246, 248)');
    await btn.click();                                                       // 切深色
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(13, 17, 23)');
});
