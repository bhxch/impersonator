// 移动端冒烟（iPhone 13 视口 390×844）:五页无横向溢出 + 顶栏按钮无遮挡可点 + 模态在视口内。
// 背景:header 曾无 flex-wrap 撑宽整页、模态卡片被内容 min-width 链顶出右缘——本 spec 钉死回归。
// 「归档页」「大 body 独立页」是后加的两页,宽内容(归档页记录详情里的三档 tab + 超宽 JSON 预览行、
// 大 body 页的虚拟滚动行)最容易把 390px 视口撑破 → 一并纳入无横向溢出检查。
// 前两条是纯浏览型用例(登录+开/关模态),不改任何状态;第三条造一条落盘记录
// (抓包窗口用例内自开自停、收尾显式停表),不向后续 spec 泄漏运行态。
const { test, expect, devices, request } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const PROXY = `http://127.0.0.1:${creds.listenPort}`;
const { loginAndSudo } = require('../helpers/ui'); // 共享助手:登录+提权(抓包写操作与正文取数都要 sudo)

test.use({ ...devices['iPhone 13'], browserName: 'chromium' }); // 设备描述符默认 webkit,本环境仅装 chromium

let api; // node 侧 request context(打代理产生抓包记录;浏览器侧打代理会带上管理台会话 Cookie)
test.beforeAll(async () => {
    api = await request.newContext();
});

async function assertNoHorizontalOverflow(page, label) {
    const over = await page.evaluate(
        () => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth
    );
    expect(over, `${label} 页面横向溢出 ${over}px`).toBeLessThanOrEqual(1);
}

async function login(page) {
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#sudo-badge')).toContainText('可编辑');
}

// 造数：开抓包窗口 → 打一条 ~3MB 响应的代理请求(抓包按 CAPTURE_MAX_BODY 截断到 1MB
// → 归档页与大 body 页都拿到「大正文」真内容)→ 落盘收尾;返回落盘文件名与记录 id。
async function seedBigRecord(page) {
    const capRes = await page.request.post('/_admin/api/capture', { data: { durationMin: 5 } });
    expect(capRes.status()).toBe(200);
    const res = await api.post(`${PROXY}/mock/v1/__big?kb=3072`, {
        headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
        data: { model: 'claude-mobile-e2e', messages: [] },
    });
    expect(res.status()).toBe(200);
    await page.waitForTimeout(300); // 响应已结算 → 服务端 ingest 紧随其后 → 稍候再落盘
    const flushRes = await page.request.post('/_admin/api/capture/flush');
    expect(flushRes.status()).toBe(200);
    const flushed = (await flushRes.json()).flushed;
    expect(flushed && flushed.name).toMatch(/^capture-\d{8}-\d+\.zst$/);
    const listRes = await page.request.get(
        `/_admin/api/capture/archive?file=${encodeURIComponent(flushed.name)}&offset=0&limit=50`);
    expect(listRes.status()).toBe(200);
    const entries = (await listRes.json()).entries;
    expect(entries.length).toBe(1);
    return { file: flushed.name, id: entries[0].id };
}

test('三页无横向溢出', async ({ page }) => {
    await login(page);
    await assertNoHorizontalOverflow(page, '配置');
    await page.goto('/_admin/log');
    await expect(page.locator('#log-stream')).toBeVisible();
    await assertNoHorizontalOverflow(page, '日志');
    await page.goto('/_admin/capture');
    // 断 #cap-block 而非 #cap-list:无记录时 capList 是零高度空盒,Playwright 判 hidden 属正常
    await expect(page.locator('#cap-block')).toBeVisible();
    await assertNoHorizontalOverflow(page, '请求流');
});

// 归档页与大 body 独立页:390px 视口下也不许有横向滚动。
// 挡住的是哪类回归:这两页的宽内容撑破视口 → 整页冒出横向滚动条,手机上正文被推出屏幕右缘。
// 宽内容有三处,逐个走到:归档页记录详情里的「结构化/JSON/原文」三档 tab 栏、
// 归档页 JSON 档里一行到底的 minified 正文预览(64KB 单行)、大 body 页的虚拟滚动行
// (white-space:pre 的长行,只在 .jv-scroller 内部横向滚动,不该把整页顶宽)。
test('归档页与大 body 页无横向溢出', async ({ page }) => {
    await loginAndSudo(page, creds);
    try {
        const rec = await seedBigRecord(page);

        // --- 归档页:文件列表 → 记录列表 → 记录详情 ---
        await page.goto('/_admin/archive');
        await expect(page.locator('#archive-files .arc-file', { hasText: rec.file })).toHaveCount(1);
        await assertNoHorizontalOverflow(page, '归档页（文件列表）');

        await page.locator('#archive-files .arc-file', { hasText: rec.file })
            .locator('.arc-file-name').click();
        await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(1);
        await assertNoHorizontalOverflow(page, '归档页（记录列表）');

        await page.locator('#archive-entries .jv-line:visible').first().click();
        await expect(page.locator('#archive-detail')).toContainText('响应体 responseBody');
        const respSec = page.locator('#archive-detail .cap-sec').filter({ hasText: '响应体 responseBody' });
        await expect(respSec.locator('.body-tab')).toHaveCount(3); // 三档 tab 在位
        await respSec.locator('.body-tab', { hasText: 'JSON' }).click();
        await expect(respSec.locator('.cap-pre')).toBeVisible();    // 超宽 JSON 预览行在位
        await assertNoHorizontalOverflow(page, '归档页（记录详情）');

        // --- 大 body 独立页:三档逐个看(结构化 / JSON / 原文) ---
        await page.goto(`/_admin/capture/body?id=${rec.id}&file=${encodeURIComponent(rec.file)}&side=response`);
        await expect(page.locator('.body-tab')).toHaveCount(3);
        await page.locator('.body-tab', { hasText: '结构化' }).click();
        await expect(page.locator('.body-tab-panel[data-tab="structured"]')).toBeVisible();
        await assertNoHorizontalOverflow(page, '大 body 页（结构化档）');

        await page.locator('.body-tab', { hasText: 'JSON' }).click();
        await expect(page.locator('.body-tab-panel[data-tab="json"] .jv-scroller'))
            .toBeVisible({ timeout: 30_000 });                       // 虚拟滚动行在位
        await assertNoHorizontalOverflow(page, '大 body 页（JSON 档）');

        await page.locator('.body-tab', { hasText: '原文' }).click();
        await expect(page.locator('.body-tab-panel[data-tab="raw"] .jv-scroller'))
            .toBeVisible({ timeout: 30_000 });
        await assertNoHorizontalOverflow(page, '大 body 页（原文档）');
    } finally {
        // 收尾:停抓包窗口(服务端运行态跨 spec 共享,自开窗必须自停)
        try { await page.request.post('/_admin/api/capture', { data: { enabled: false } }); } catch (e) { /* 收尾失败不影响用例结论 */ }
    }
});

test('顶栏按钮无遮挡可点,模态在视口内', async ({ page }) => {
    await login(page);
    // Playwright click 自带 actionability 检查:被其他元素遮挡即超时失败——成功即「无遮挡」断言
    await page.locator('#btn-playground').click();
    await expect(page.locator('#playground-modal')).toBeVisible();
    const card = await page.locator('#playground-modal .edit-card').boundingBox();
    const vw = page.viewportSize().width;
    expect(card.x, 'Playground 模态左缘出视口').toBeGreaterThanOrEqual(-1);
    expect(card.x + card.width, 'Playground 模态右缘出视口').toBeLessThanOrEqual(vw + 1);
    await page.keyboard.press('Escape');
    await expect(page.locator('#playground-modal')).not.toBeVisible();

    await page.locator('#btn-capture').click();
    await expect(page.locator('#capture-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#capture-modal')).not.toBeVisible();
});
