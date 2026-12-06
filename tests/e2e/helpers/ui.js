// e2e 共享 UI 助手:登录+提权是多数用例的前置动作,两个 spec 曾各自维护一份
// 逐字节相同的本地实现——提取至此单一来源(sudo 模态改造只改本函数体一处)。
// 徽标三态文案集中为 BADGE 常量,断言一律引用常量,文案变更不散落各 spec。
const { expect } = require('@playwright/test');

// 徽标三态:只读(未启用 sudo 或 ENDPOINTS_FILE 不可用)/ 可编辑·未提权 / 已提权
const BADGE = { RO: '只读', EDITABLE: '可编辑·未提权', SUDO: '已提权' };

// 登录 + 顶栏「提权」按钮开模态填口令(Task 8 模态化:表单迁入 #sudo-modal,
// 提交成功模态自动关闭)
async function loginAndSudo(page, creds) {
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#sudo-badge')).toContainText(BADGE.EDITABLE);
    await page.locator('#btn-sudo').click();
    await expect(page.locator('#sudo-modal')).toBeVisible();
    await page.locator('#sudo-password').fill(creds.sudoPassword);
    await page.locator('#sudo-modal button[type=submit]').click();
    await expect(page.locator('#sudo-modal')).not.toBeVisible();
    await expect(page.locator('#sudo-badge')).toContainText(BADGE.SUDO);
}

module.exports = { loginAndSudo, BADGE };
