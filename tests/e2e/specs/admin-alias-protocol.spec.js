// 管理页端点别名与映射级协议覆盖 e2e:别名端点创建/卡片下拉切换指向/Playground 委托链展示,
// 映射编辑器协议覆盖下拉与 Playground 映射覆盖徽标。
// 用例结束删除自建端点并保存,使 #pg-endpoint option 数量回到基线(后续 admin-console.spec.js
// 断言 option 数为 4,不能被污染)。
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const { loginAndSudo } = require('../helpers/ui');

// 按 path 精确定位端点卡片:h3 标题全等,避免别名卡片下拉候选 <option> 文本命中
// hasText 子串过滤(如 /e2e-alias 卡候选里含 /e2e-resp 时,hasText:'/e2e-resp' 会双命中)
const cardOf = (page, p) => page.locator('#endpoints-list .endpoint-card')
    .filter({ has: page.locator('h3.endpoint-path', { hasText: new RegExp('^' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') }) });

test.describe.configure({ mode: 'serial' });

// 清理兜底:下方「清理」用例失败时也把自建端点从服务端移除,避免污染后续 spec
// (admin-console.spec.js 断言 #pg-endpoint option 数为 4)。失败只 log 不让 afterAll 报错。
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
        const leftovers = eps.filter(e => e.path === '/e2e-alias' || e.path === '/e2e-resp');
        if (leftovers.length === 0) return;
        const remaining = eps.filter(e => e.path !== '/e2e-alias' && e.path !== '/e2e-resp');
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

test('编辑器别名模式:继承类字段隐藏/禁用,非别名改别名丢弃须确认', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 新增临时普通端点 /e2e-conv(anthropic-compat + default_backend,有实质继承字段)
    await page.locator('#ep-add').click();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/e2e-conv');
    await page.locator('#edit-form .form-row', { hasText: 'protocol' }).locator('select').selectOption('anthropic-compat');
    await page.locator('#edit-form .form-row', { hasText: 'default_backend' }).locator('select').selectOption('mock');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    const card = cardOf(page, '/e2e-conv');
    await expect(card).toBeVisible();
    // 加一条映射并选中该行:验证改别名确认文案列出 mappings,应用后选中键随映射丢弃清除
    await card.locator('button', { hasText: '+ 添加映射' }).click();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    await page.locator('#edit-form input[placeholder^="正则"]').fill('^tmp-');
    await page.locator('#edit-form .form-row', { hasText: 'target_backend' }).locator('select').selectOption('mock');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();
    await card.locator('input[aria-label="选中该映射行"]').check();
    await expect(page.locator('#bulk-bar')).toBeVisible();
    await expect(page.locator('#bulk-bar')).toContainText('已选 1 项映射');

    await card.locator('.ep-actions button', { hasText: '编辑' }).click();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    const protoRow = page.locator('#edit-form .form-row', { hasText: 'protocol' });
    await expect(protoRow).toBeVisible();

    // 选为别名 → 继承类字段行隐藏,提示可见
    await page.locator('#edit-form .form-row', { hasText: 'alias_target' }).locator('select').selectOption('/mock/anthropic');
    await expect(protoRow).toBeHidden();
    await expect(page.locator('#edit-form .alias-inherit-note')).toBeVisible();
    await expect(page.locator('#edit-form .alias-inherit-note')).toContainText('继承目标端点');

    // 提交:非别名→别名且有实质字段 → 确认模态;取消则留在编辑器
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#confirm-modal')).toBeVisible();
    await expect(page.locator('#confirm-body')).toContainText('改为别名');
    await expect(page.locator('#confirm-body')).toContainText('mappings');
    await page.locator('#confirm-cancel').click();
    await expect(page.locator('#confirm-modal')).not.toBeVisible();
    await expect(page.locator('#edit-overlay')).toBeVisible();

    // 再次提交并确认 → 应用为别名;映射及选中键清除(批量栏消失)
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#confirm-modal')).toBeVisible();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#confirm-modal')).not.toBeVisible();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();
    await expect(card).toContainText('别名 → /mock/anthropic');
    await expect(page.locator('#bulk-bar')).toBeHidden();

    // 打开已有别名端点即处于别名模式;切回非别名恢复继承类字段可见
    await card.locator('.ep-actions button', { hasText: '编辑' }).click();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    await expect(page.locator('#edit-form .form-row', { hasText: 'protocol' })).toBeHidden();
    await expect(page.locator('#edit-form .alias-inherit-note')).toBeVisible();
    await page.locator('#edit-form .form-row', { hasText: 'alias_target' }).locator('select').selectOption('');
    await expect(page.locator('#edit-form .form-row', { hasText: 'protocol' })).toBeVisible();
    await page.locator('#edit-form button', { hasText: '取消' }).click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    // 删除临时端点(未保存到服务端,仅工作副本)→ 工作副本回到干净态
    await card.locator('.ep-actions button', { hasText: '删除' }).click();
    await expect(page.locator('#confirm-modal')).toBeVisible();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#confirm-modal')).not.toBeVisible();
    await expect(card).toHaveCount(0);
});

test('清理', async ({ page }) => {
    await loginAndSudo(page, creds);
    for (const p of ['/e2e-alias', '/e2e-resp']) {
        const card = cardOf(page, p);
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
