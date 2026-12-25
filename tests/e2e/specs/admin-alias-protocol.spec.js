// 管理页端点别名与映射级协议覆盖 e2e:别名端点创建/卡片下拉切换指向/Playground 委托链展示,
// 映射编辑器协议覆盖下拉与 Playground 映射覆盖徽标。
// 用例结束删除自建端点并保存,使 #pg-endpoint option 数量回到基线(后续 admin-console.spec.js
// 断言 option 数为 4,不能被污染)。
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const { loginAndSudo } = require('../helpers/ui');

test.describe.configure({ mode: 'serial' });

test('新建别名端点并一键切换指向', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#ep-add').click();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/e2e-alias');
    await page.locator('#edit-form .form-row', { hasText: 'alias_target' })
        .locator('select').selectOption('/mock/anthropic');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    const card = page.locator('#endpoints-list .endpoint-card', { hasText: '/e2e-alias' });
    await expect(card).toContainText('别名 → /mock/anthropic');
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
});

test('Playground 经别名显示委托链', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#btn-playground').click();
    await expect(page.locator('#playground-modal')).toBeVisible();
    const opt = page.locator('#pg-endpoint option[value="/e2e-alias"]');
    await expect(opt).toContainText('别名 → /mock/anthropic');
    await page.locator('#pg-endpoint').selectOption('/e2e-alias');
    await page.locator('#pg-model').fill('claude-x');
    await page.locator('#pg-resolve').click();
    await expect(page.locator('#pg-alias-row')).toBeVisible();
    await expect(page.locator('#pg-alias-target')).toContainText('/mock/anthropic');
    await expect(page.locator('#pg-proto-badge')).toContainText('Anthropic → OpenAI Chat 协议转换');
});

test('卡片下拉切换指向并保存', async ({ page }) => {
    await loginAndSudo(page, creds);
    const card = page.locator('#endpoints-list .endpoint-card', { hasText: '/e2e-alias' });
    await card.locator('.alias-flip-select').selectOption('/mock/v1');
    await expect(card).toContainText('别名 → /mock/v1');
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    await expect(card).toContainText('别名 → /mock/v1');

    await page.locator('#btn-playground').click();
    await expect(page.locator('#playground-modal')).toBeVisible();
    await page.locator('#pg-endpoint').selectOption('/e2e-alias');
    await page.locator('#pg-model').fill('claude-x');
    await page.locator('#pg-resolve').click();
    await expect(page.locator('#pg-alias-target')).toContainText('/mock/v1');
    await expect(page.locator('#pg-proto-badge')).toHaveText('直连透传');
});

test('编辑器新建带协议覆盖的映射 + Playground 映射覆盖徽标', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#ep-add').click();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/e2e-resp');
    await page.locator('#edit-form .form-row', { hasText: 'protocol' })
        .locator('select').selectOption('anthropic-compat');
    await page.locator('#edit-form .form-row', { hasText: 'default_backend' })
        .locator('select').selectOption('mock');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    const card = page.locator('#endpoints-list .endpoint-card', { hasText: '/e2e-resp' });
    await card.locator('button', { hasText: '+ 添加映射' }).click();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    await page.locator('#edit-form input[placeholder^="正则"]').fill('^gpt-resp');
    await page.locator('#edit-form .form-row', { hasText: 'target_backend' })
        .locator('select').selectOption('mock');
    await page.locator('#edit-form .form-row', { hasText: 'target_protocol' })
        .locator('select').selectOption('openai-responses');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });

    await page.locator('#btn-playground').click();
    await expect(page.locator('#playground-modal')).toBeVisible();
    await page.locator('#pg-endpoint').selectOption('/e2e-resp');
    await page.locator('#pg-model').fill('gpt-resp-1');
    await page.locator('#pg-resolve').click();
    await expect(page.locator('#pg-proto-badge')).toContainText('Anthropic → OpenAI Responses 协议转换');
    await expect(page.locator('#pg-proto-badge')).toContainText('（映射覆盖）');
});

test('清理', async ({ page }) => {
    await loginAndSudo(page, creds);
    for (const p of ['/e2e-alias', '/e2e-resp']) {
        const card = page.locator('#endpoints-list .endpoint-card', { hasText: p });
        await expect(card).toBeVisible();
        await card.locator('.ep-actions button', { hasText: '删除' }).click();
        await expect(page.locator('#confirm-modal')).toBeVisible();
        await page.locator('#confirm-ok').click();
        await expect(page.locator('#confirm-modal')).not.toBeVisible();
        await expect(card).toHaveCount(0);
    }
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
    await expect(page.locator('#endpoints-list')).not.toContainText('/e2e-alias');
    await expect(page.locator('#endpoints-list')).not.toContainText('/e2e-resp');
});
