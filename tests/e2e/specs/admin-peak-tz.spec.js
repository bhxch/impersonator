// 高峰时段浏览器时区换算展示 Playwright e2e(浏览器时区固定 Asia/Kolkata = UTC+5:30,无 DST)。
// 与 peak-gating.spec.js(浏览器时区 UTC,原样展示分支)互补:本文件覆盖换算分支——
// 1) 面板时段摘要按浏览器时区换算 + 尾注来源 + title 配置原值;
// 2) peak 编辑器新配置 tz 下拉默认选浏览器时区(fixture 后端 mock 无 peak → buildPeakEditor(null));
// 3) DeepSeek 挡说明的本地换算动态渲染(UTC 官方窗 → IST)。
// IST 换算恒定无 DST 漂移:UTC 00:00–12:00/12:00–00:00 → 05:30–17:30/17:30–05:30;
// DeepSeek 窗 01:00–04:00/06:00–10:00 → 06:30–09:30/11:30–15:30(同日,days 无平移)。
// 断言用 Asia/Calcutta:Chromium 的 resolvedOptions().timeZone 对 timezoneId 'Asia/Kolkata'
// 返回 ICU 规范别名 Asia/Calcutta(同一时区),产品侧 browserTzName 如实取该值。
// 只读检查不落盘(编辑器取消关闭),不影响其他 spec 状态;/mock/peak 绑定为初始 fixture,全程存在。
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const { loginAndSudo } = require('../helpers/ui');

test.use({ timezoneId: 'Asia/Kolkata' });

test('面板时段摘要按浏览器时区换算(IST),title 携带配置原值', async ({ page }) => {
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    const row = page.locator('#peak-tbody tr', { hasText: '/mock/peak' });
    await expect(row).toBeVisible();
    const summary = row.locator('.peak-summary');
    await expect(summary).toContainText('05:30–17:30, 17:30–05:30'); // UTC 全天双窗 → IST
    await expect(summary).toContainText('Asia/Calcutta');            // 尾注浏览器时区(ICU 规范别名)
    await expect(summary).toContainText('换算自 UTC');               // 尾注换算来源
    await expect(summary).toHaveAttribute('title', /配置原值：00:00–12:00, 12:00–00:00 UTC/);
});

test('peak 编辑器新配置 tz 下拉默认选浏览器时区,DeepSeek 说明动态换算', async ({ page }) => {
    await loginAndSudo(page, creds);
    // fixture 后端 mock 无 peak → 编辑器为「新配置」实例(默认值路径)
    await page.locator('#backends-tbody tr', { hasText: 'mock' })
        .locator('button[title^="编辑后端高峰时段"]').click();
    const overlay = page.locator('#edit-overlay');
    await expect(overlay).toBeVisible();
    const tzSelect = page.locator('#edit-form select[aria-label="peak 时区 tz"]');
    await expect(tzSelect).toHaveValue('Asia/Calcutta');                 // 默认 = 浏览器时区
    await expect(tzSelect.locator('option:checked')).toHaveText(/Asia\/Calcutta（浏览器）/);
    await expect(page.locator('#edit-form input[aria-label="peak 窗口溢出分钟"]')).toHaveValue('1'); // 溢出缺省 1

    // 切「每周固定时段」后默认值保持(所见即所得:time 输入填的就是浏览器墙钟)
    await page.locator('#edit-form input[name^="peak-mode"][value="weekdays"]').check();
    await expect(tzSelect).toHaveValue('Asia/Calcutta');

    // DeepSeek 挡说明:UTC 官方窗按浏览器时区动态渲染(此前硬编码「北京」)
    await page.locator('#edit-form input[name^="peak-mode"][value="deepseek"]').check();
    await expect(page.locator('#edit-form .ctrl-note', { hasText: 'DeepSeek 官方高峰定义' }))
        .toContainText('（Asia/Calcutta 06:30–09:30、11:30–15:30（周一至周五））');

    // 只读检查:取消关闭,不落盘
    await page.locator('#edit-form button', { hasText: '取消' }).click();
    await expect(overlay).not.toBeVisible();
});

test('DeepSeek 挡溢出:应用后后端卡片摘要显示延伸窗(换算+含溢出尾注)', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#backends-tbody tr', { hasText: 'mock' })
        .locator('button[title^="编辑后端高峰时段"]').click();
    const overlay = page.locator('#edit-overlay');
    await expect(overlay).toBeVisible();
    // DeepSeek 挡:溢出输入可见且默认 1(编辑区收起但溢出仍可调)
    await page.locator('#edit-form input[name^="peak-mode"][value="deepseek"]').check();
    await expect(page.locator('#edit-form input[aria-label="peak 窗口溢出分钟"]')).toHaveValue('1');
    await page.locator('#edit-form button[type=submit]').click(); // 应用(仅 working)
    await expect(overlay).not.toBeVisible();

    // 后端卡片摘要:官方窗+1 延伸后换算到 IST(UTC 00:59–04:01/05:59–10:01 → IST 06:29–09:31/11:29–15:31),
    // 尾注含溢出;title 为配置原值(官方窗)
    const summary = page.locator('#backends-tbody tr', { hasText: 'mock' }).locator('.peak-summary');
    await expect(summary).toContainText('06:29–09:31（周一至周五）, 11:29–15:31（周一至周五）');
    await expect(summary).toContainText('含溢出 1 分钟');
    await expect(summary).toHaveAttribute('title', /01:00–04:00（周一至周五）, 06:00–10:00（周一至周五） UTC/);

    await page.locator('#ep-discard').click();
    await page.locator('#confirm-ok').click(); // 放弃更改复位,不落盘
    await expect(page.locator('#confirm-modal')).not.toBeVisible();
});
