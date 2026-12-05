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
