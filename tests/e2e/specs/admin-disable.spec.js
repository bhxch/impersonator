// 管理页端点/映射禁用（disabled）e2e：编辑器复选框落盘往返、徽标/快捷切换、重载同步、
// 别名目标禁用显示与 Playground 禁用标注/错误。
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const { loginAndSudo } = require('../helpers/ui');

const cardOf = (page, p) => page.locator('#endpoints-list .endpoint-card')
    .filter({ has: page.locator('h3.endpoint-path', { hasText: new RegExp('^' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') }) });

test.describe.configure({ mode: 'serial' });

// 清理兜底：移除本 spec 自建、path 以 /e2e-disable 开头的端点，避免污染后续 spec。
test.afterAll(async () => {
    try {
        const base = `http://127.0.0.1:${creds.listenPort}`;
        const lr = await fetch(`${base}/_admin/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: creds.adminPassword }),
        });
        if (lr.status !== 200) throw new Error('login HTTP ' + lr.status);
        const adminCookie = (lr.headers.get('set-cookie') || '').split(';')[0];
        const sr = await fetch(`${base}/_admin/api/sudo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: creds.sudoPassword }),
        });
        if (sr.status !== 200) throw new Error('sudo HTTP ' + sr.status);
        const sudoCookie = (sr.headers.get('set-cookie') || '').split(';')[0];
        const cookie = `${adminCookie}; ${sudoCookie}`;
        const cr = await fetch(`${base}/_admin/api/config`, { headers: { Cookie: cookie } });
        if (cr.status !== 200) throw new Error('config HTTP ' + cr.status);
        const cfg = await cr.json();
        const eps = Array.isArray(cfg.endpoints) ? cfg.endpoints : [];
        const remaining = eps.filter(e => !String(e.path).startsWith('/e2e-disable'));
        if (remaining.length === eps.length) return;
        const put = await fetch(`${base}/_admin/api/endpoints`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ rev: cfg.rev, endpoints: remaining, backendPeaks: cfg.backendPeaks || {} }),
        });
        if (put.status !== 200) {
            console.log('[afterAll] 清理 PUT 失败: HTTP ' + put.status + ' ' + (await put.text()));
        }
    } catch (e) {
        console.log('[afterAll] 清理兜底异常(忽略): ' + e.message);
    }
});

test('编辑器 disabled 复选框：新建端点/映射落盘往返，改其他字段不丢', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#ep-add').click();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/e2e-disable');
    await page.locator('#edit-form .form-row', { hasText: 'default_backend' }).locator('select').selectOption('mock');
    await page.locator('#edit-form .form-row', { hasText: 'stripPathPrefix' }).locator('input[type=checkbox]').check();
    await page.locator('#edit-form .form-row', { hasText: 'disabled' }).locator('input[type=checkbox]').check();
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    const card = cardOf(page, '/e2e-disable');
    await card.locator('button', { hasText: '+ 添加映射' }).click();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    await page.locator('#edit-form input[aria-label="映射 pattern"]').fill('^e2e-off-');
    await page.locator('#edit-form .form-row', { hasText: 'disabled' }).locator('input[type=checkbox]').check();
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    let cfg = await (await page.request.get('/_admin/api/config')).json();
    let ep = cfg.endpoints.find(e => e.path === '/e2e-disable');
    expect(ep.disabled).toBe(true);
    expect(ep.mappings[0].disabled).toBe(true);

    await card.locator('.ep-actions button', { hasText: '编辑' }).click();
    const epCb = page.locator('#edit-form .form-row', { hasText: 'disabled' }).locator('input[type=checkbox]');
    await expect(epCb).toBeChecked();
    await page.locator('#edit-form .form-row', { hasText: 'responseModel' }).locator('select').selectOption('requested');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    const row = card.locator('.mappings-table tbody tr', { hasText: '^e2e-off-' });
    await row.locator('button', { hasText: '编辑' }).click();
    const mapCb = page.locator('#edit-form .form-row', { hasText: 'disabled' }).locator('input[type=checkbox]');
    await expect(mapCb).toBeChecked();
    await page.locator('#edit-form input[aria-label="映射 target_model"]').fill('kept-model');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    cfg = await (await page.request.get('/_admin/api/config')).json();
    ep = cfg.endpoints.find(e => e.path === '/e2e-disable');
    expect(ep.disabled).toBe(true);
    expect(ep.responseModel).toBe('requested');
    expect(ep.mappings[0].disabled).toBe(true);
    expect(ep.mappings[0].target_model).toBe('kept-model');
});
