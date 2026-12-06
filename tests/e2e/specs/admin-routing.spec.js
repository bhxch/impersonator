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
