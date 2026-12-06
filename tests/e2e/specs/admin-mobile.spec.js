// 移动端冒烟（iPhone 13 视口 390×844）:三页无横向溢出 + 顶栏按钮无遮挡可点 + 模态在视口内。
// 背景:header 曾无 flex-wrap 撑宽整页、模态卡片被内容 min-width 链顶出右缘——本 spec 钉死回归。
// 纯浏览型用例(登录+开/关模态),不改任何状态,serial 序中任意位置可跑。
const { test, expect, devices } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));

test.use({ ...devices['iPhone 13'], browserName: 'chromium' }); // 设备描述符默认 webkit,本环境仅装 chromium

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
