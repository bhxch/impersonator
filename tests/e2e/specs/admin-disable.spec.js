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

// 清理兜底：移除本 spec 自建、path 以 /e2e-dis 开头的端点，避免污染后续 spec。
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
        const remaining = eps.filter(e => !String(e.path).startsWith('/e2e-dis'));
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

test('卡片徽标与快捷切换：端点/映射禁用状态可切换并保存生效', async ({ page }) => {
    await loginAndSudo(page, creds);
    const card = cardOf(page, '/e2e-disable');
    await expect(card.locator('.ep-head-left')).toContainText('已禁用');
    const row = card.locator('.mappings-table tbody tr', { hasText: '^e2e-off-' });
    await expect(row).toContainText('已禁用');

    await card.locator('button[aria-label="启用端点 /e2e-disable"]').click();
    await expect(card.locator('.ep-head-left')).not.toContainText('已禁用');
    await row.locator('button[aria-label="启用映射 ^e2e-off-"]').click();
    await expect(row).not.toContainText('已禁用');
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    let cfg = await (await page.request.get('/_admin/api/config')).json();
    let ep = cfg.endpoints.find(e => e.path === '/e2e-disable');
    expect(ep.disabled).toBe(false);
    expect(ep.mappings[0].disabled).toBe(false);
    const ok = await page.request.post('/e2e-disable/v1/chat/completions', { data: { model: 'e2e-off-x' } });
    expect(ok.status()).toBe(200);

    await card.locator('button[aria-label="禁用端点 /e2e-disable"]').click();
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    await expect(card.locator('.ep-head-left')).toContainText('已禁用');
    const off = await page.request.post('/e2e-disable/v1/chat/completions', { data: { model: 'x' } });
    expect(off.status()).toBe(404);
    expect(await off.json()).toEqual({ error: 'Endpoint disabled' });
});

test('重载配置：外部修改 disabled 后页面与请求同步', async ({ page }) => {
    await loginAndSudo(page, creds);
    const card = cardOf(page, '/e2e-disable');
    const original = fs.readFileSync(creds.endpointsFile, 'utf8');
    try {
        const obj = JSON.parse(original);
        const list = Array.isArray(obj) ? obj : obj.endpoints;
        const ep = list.find(e => e.path === '/e2e-disable');
        ep.disabled = false;
        fs.writeFileSync(creds.endpointsFile, JSON.stringify(obj, null, 2));
        await page.locator('#ep-reload').click();
        await expect(card.locator('.ep-head-left')).not.toContainText('已禁用', { timeout: 15_000 });
        const r1 = await page.request.post('/e2e-disable/v1/chat/completions', { data: { model: 'x' } });
        expect(r1.status()).toBe(200);
        ep.disabled = true;
        fs.writeFileSync(creds.endpointsFile, JSON.stringify(obj, null, 2));
        await page.locator('#ep-reload').click();
        await expect(card.locator('.ep-head-left')).toContainText('已禁用', { timeout: 15_000 });
        const r2 = await page.request.post('/e2e-disable/v1/chat/completions', { data: { model: 'x' } });
        expect(r2.status()).toBe(404);
    } finally {
        fs.writeFileSync(creds.endpointsFile, original);
        await page.locator('#ep-reload').click();
        await expect(page.locator('#save-ok')).toContainText('配置已重载', { timeout: 15_000 });
    }
});

test('别名目标禁用显示与 Playground 禁用标注/错误', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#ep-add').click();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/e2e-dis-alias');
    await page.locator('#edit-form .form-row', { hasText: 'alias_target' }).locator('select').selectOption('/e2e-disable');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });

    const aliasCard = cardOf(page, '/e2e-dis-alias');
    await expect(aliasCard.locator('.ep-head-left')).toContainText('目标端点已禁用');
    await expect(aliasCard.locator('button[aria-label="禁用端点 /e2e-dis-alias"]')).toBeVisible();
    const r = await page.request.post('/e2e-dis-alias/v1/chat/completions', { data: { model: 'x' } });
    expect(r.status()).toBe(404);
    expect(await r.json()).toEqual({ error: 'Endpoint disabled' });

    await page.locator('#btn-playground').click();
    await expect(page.locator('#playground-modal')).toBeVisible();
    await expect(page.locator('#pg-endpoint option[value="/e2e-disable"]')).toContainText('（已禁用）');
    await expect(page.locator('#pg-endpoint option[value="/e2e-dis-alias"]')).toContainText('（已禁用）');
    await page.locator('#pg-endpoint').selectOption('/e2e-disable');
    await page.locator('#pg-model').fill('x');
    await page.locator('#pg-resolve').click();
    await expect(page.locator('#pg-error')).toContainText('端点已禁用');

    await page.keyboard.press('Escape');
    await expect(page.locator('#playground-modal')).not.toBeVisible();

    // 别名自身 disabled 经管理页 PUT 保存链落盘：目标启用后别名仍因自身禁用 404，徽标取自身「已禁用」
    await aliasCard.locator('button[aria-label="禁用端点 /e2e-dis-alias"]').click();
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    let cfg = await (await page.request.get('/_admin/api/config')).json();
    expect(cfg.endpoints.find(e => e.path === '/e2e-dis-alias').disabled).toBe(true);
    await cardOf(page, '/e2e-disable').locator('button[aria-label="启用端点 /e2e-disable"]').click();
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    cfg = await (await page.request.get('/_admin/api/config')).json();
    expect(cfg.endpoints.find(e => e.path === '/e2e-disable').disabled).toBe(false);
    expect(cfg.endpoints.find(e => e.path === '/e2e-dis-alias').disabled).toBe(true);
    await expect(aliasCard.locator('.ep-head-left')).toContainText('已禁用');
    await expect(aliasCard.locator('.ep-head-left')).not.toContainText('目标端点已禁用');
    const r2 = await page.request.post('/e2e-dis-alias/v1/chat/completions', { data: { model: 'x' } });
    expect(r2.status()).toBe(404);
    expect(await r2.json()).toEqual({ error: 'Endpoint disabled' });
});
