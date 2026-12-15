// 主页面区块折叠（后端/高峰时段）+ 端点卡片一键折叠/展开 Playwright e2e。
// 折叠态存浏览器侧 localStorage：区块折叠 impersonator.sectionsCollapsed，卡片折叠
// impersonator.epCollapsed（两者各存各的）；独立 context 互不影响，各用例自给自足。
// 端点数不写死：前序 spec（admin-console）会新增并保存端点，用例只断言「每张卡片都随动」。
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const { loginAndSudo } = require('../helpers/ui');

const cards = page => page.locator('#endpoints-list .endpoint-card');

async function login(page) {
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#backends-table')).toBeVisible(); // 后端表已渲染
}

// 逐卡断言折叠态（重绘后 locator 仍指向当前 DOM，逐个查当前节点而非旧句柄）
async function expectAllFolded(page, folded) {
    const n = await cards(page).count();
    expect(n, '端点列表应有卡片').toBeGreaterThan(0);
    for (let i = 0; i < n; i++) {
        const card = cards(page).nth(i);
        if (folded) {
            await expect(card.locator('.ep-body')).not.toBeVisible();
            await expect(card.locator('.ep-fold')).toHaveAttribute('aria-expanded', 'false');
        } else {
            await expect(card.locator('.ep-body')).toBeVisible();
            await expect(card.locator('.ep-fold')).toHaveAttribute('aria-expanded', 'true');
        }
    }
}

test('后端区块折叠:收起/展开 + 记忆跨刷新', async ({ page }) => {
    await login(page);
    const btn = page.locator('#backends-fold');
    const body = page.locator('#backends-body');
    await expect(body).toBeVisible();
    await expect(btn).toHaveText('收起 ▾');
    await expect(btn).toHaveAttribute('aria-expanded', 'true');

    await btn.click();
    await expect(body).not.toBeVisible(); // 内容收起
    await expect(btn).toHaveText('展开 ▸');
    await expect(btn).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#backends-table')).not.toBeVisible();

    await page.reload(); // 记忆跨刷新（JWT 会话 Cookie 仍有效，无需重新登录）
    await expect(page.locator('#backends-body')).not.toBeVisible();
    await expect(page.locator('#backends-fold')).toHaveText('展开 ▸');

    await page.locator('#backends-fold').click();
    await expect(page.locator('#backends-body')).toBeVisible();
    await expect(page.locator('#backends-fold')).toHaveText('收起 ▾');
});

test('高峰时段区块折叠:面板内容收起,标题行保留', async ({ page }) => {
    await login(page);
    await expect(page.locator('#peak-tbody tr', { hasText: '/mock/peak' })).toBeVisible();
    const btn = page.locator('#peak-fold');
    await expect(page.locator('#peak-body')).toBeVisible();

    await btn.click();
    await expect(page.locator('#peak-body')).not.toBeVisible(); // 面板内容收起
    await expect(page.locator('#peak-section')).toBeVisible();  // 区块整体未被隐藏：标题行仍在
    await expect(page.locator('#peak-section h2')).toHaveText('高峰时段');
    await expect(btn).toHaveText('展开 ▸');

    await btn.click();
    await expect(page.locator('#peak-body')).toBeVisible();
    await expect(btn).toHaveText('收起 ▾');
});

test('端点一键折叠/展开全部:所有卡片随之开合', async ({ page }) => {
    await login(page);
    await expectAllFolded(page, false); // 初始全展开

    await page.locator('#ep-fold-all').click();
    await expectAllFolded(page, true);

    await page.locator('#ep-unfold-all').click();
    await expectAllFolded(page, false);
});

test('端点批量折叠:记忆跨刷新,与单卡折叠钮共享同一份记忆', async ({ page }) => {
    await login(page);
    await page.locator('#ep-fold-all').click();
    await page.reload();
    await expectAllFolded(page, true); // 记忆跨刷新

    // 单卡折叠钮翻的是同一份记忆：展开一张，其余仍折叠
    const first = cards(page).first();
    await first.locator('.ep-fold').click();
    await expect(first.locator('.ep-body')).toBeVisible();
    await expect(cards(page).nth(1).locator('.ep-body')).not.toBeVisible();

    await page.locator('#ep-unfold-all').click();
    await expectAllFolded(page, false);
});

test('筛选激活时批量折叠两钮禁用(筛选期间端点一律展开)', async ({ page }) => {
    await loginAndSudo(page, creds); // 筛选框在编辑工具栏内，仅可编辑模式可见
    await expect(page.locator('#ep-fold-all')).toBeEnabled();

    await page.locator('#ep-filter').fill('mock/peak');
    await expect(page.locator('#ep-fold-all')).toBeDisabled();
    await expect(page.locator('#ep-unfold-all')).toBeDisabled();
    await expect(page.locator('#ep-fold-all')).toHaveAttribute('title', /筛选激活时端点一律展开/);

    await page.locator('#ep-filter').fill('');
    await expect(page.locator('#ep-fold-all')).toBeEnabled();
    await expect(page.locator('#ep-unfold-all')).toBeEnabled();
});
