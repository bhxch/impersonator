// 端点折叠 / 拖拽排序(端点+映射行)/ 重载配置按钮 Playwright e2e。
// 与其他 spec 的状态契约:折叠是浏览器侧 localStorage(独立 context 互不影响);
// 拖拽只动 working 副本,用例末「放弃更改」复位,不落盘;重载用例改 ENDPOINTS_FILE
// 后必须恢复原内容并再次重载(后续 spec 断言绑定/选项计数依赖初始形态)。
// 拖拽用 mouse API 走 pointer events(鼠标按下即拖,无长按窗口);触屏长按路径由
// 手柄 touch-action:none + 250ms 计时实现,浏览器级行为不在 e2e 覆盖范围。
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const { loginAndSudo } = require('../helpers/ui');

const cards = page => page.locator('#endpoints-list .endpoint-card');
const cardByPath = (page, p) => page.locator('#endpoints-list .endpoint-card', { hasText: p });

async function discardChanges(page) {
    await page.locator('#ep-discard').click();
    await page.locator('#confirm-ok').click(); // 确认模态:放弃
    await expect(page.locator('#confirm-modal')).not.toBeVisible();
}

test('端点卡片折叠:开合 + localStorage 跨刷新记忆(只读模式同样可用)', async ({ page }) => {
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    const card = cardByPath(page, '/mock/peak');
    await expect(card).toBeVisible();
    const fold = card.locator('.ep-fold');
    const badges = card.locator('.badge-row');
    await expect(badges).toBeVisible(); // 默认展开

    await fold.click();
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await expect(fold).toHaveText('▸');
    await expect(badges).not.toBeVisible(); // body 收起

    await page.reload(); // 记忆跨刷新(JWT 会话 Cookie 仍有效,无需重新登录)
    const card2 = cardByPath(page, '/mock/peak');
    await expect(card2.locator('.badge-row')).not.toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('impersonator.epCollapsed')))
        .toContain('/mock/peak');

    await card2.locator('.ep-fold').click(); // 展开
    await expect(card2.locator('.badge-row')).toBeVisible();
    await expect(card2.locator('.ep-fold')).toHaveAttribute('aria-expanded', 'true');
});

test('端点卡片折叠:编辑模式同样可用(记忆与只读模式共享)', async ({ page }) => {
    await loginAndSudo(page, creds);
    const card = cardByPath(page, '/mock/v1');
    const fold = card.locator('.ep-fold');
    const badges = card.locator('.badge-row');
    await expect(badges).toBeVisible();

    await fold.click();
    await expect(badges).not.toBeVisible(); // body 收起(含映射表)
    await expect(card.locator('.mappings-table')).not.toBeVisible();

    await fold.click(); // 展开复原
    await expect(badges).toBeVisible();
    await expect(card.locator('.mappings-table')).toBeVisible();
});

test('端点拖拽(触屏长按):250ms 长按激活后拖动生效', async ({ page, context }) => {
    // CDP touch 事件走 Chromium 输入管线合成 pointerType='touch' 的 pointer 事件,
    // 覆盖手柄长按激活分支(快速滑动取消窗口在下,同 mouse 用例不再重复断言恢复)
    await loginAndSudo(page, creds);
    const v1 = cardByPath(page, '/mock/v1');
    const peak = cardByPath(page, '/mock/peak');
    const relOrder = () => cards(page).evaluateAll(els => {
        const paths = els.map(e => e.querySelector('.endpoint-path').textContent);
        return paths.indexOf('/mock/v1') < paths.indexOf('/mock/peak');
    });
    expect(await relOrder()).toBe(true);

    const handle = peak.locator('.drag-handle');
    await handle.scrollIntoViewIfNeeded();
    const hb = await handle.boundingBox();
    const tb = await v1.boundingBox();
    const vy = Math.max(tb.y + tb.height * 0.3, 20);
    const px = hb.x + hb.width / 2, py = hb.y + hb.height / 2;
    const session = await context.newCDPSession(page);
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: px, y: py }] });
    await page.waitForTimeout(400); // 越过长按窗口(DRAG_LONGPRESS_MS=250)激活
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
        const y = py + (vy - py) * (i / steps);
        await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tb.x + tb.width / 2, y }] });
    }
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(await relOrder()).toBe(false); // 长按激活路径同样完成重排
    await discardChanges(page);
    expect(await relOrder()).toBe(true);
});

test('端点拖拽(mouse):交换卡片顺序 + 脏徽标,放弃更改恢复', async ({ page }) => {
    await loginAndSudo(page, creds);
    const v1 = cardByPath(page, '/mock/v1');
    const peak = cardByPath(page, '/mock/peak');
    // 初始相对序:/mock/v1 在 /mock/peak 前(fixture 顺序;前序 spec 可能新增端点,
    // 故只断言相对序不断言全列表)
    const relOrder = () => cards(page).evaluateAll(els => {
        const paths = els.map(e => e.querySelector('.endpoint-path').textContent);
        return paths.indexOf('/mock/v1') < paths.indexOf('/mock/peak');
    });
    expect(await relOrder()).toBe(true);

    const handle = peak.locator('.drag-handle');
    // 滚动手柄自身入视口(mouse 合成事件不命中视口外坐标);目标点取 v1 中线「以上」
    // (插入语义:第一个中线在指针之下的元素 = v1 → peak 插到其前)且 clamp 在视口内
    await handle.scrollIntoViewIfNeeded();
    const hb = await handle.boundingBox();
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await page.mouse.down();
    const tb = await v1.boundingBox();
    const vy = Math.max(tb.y + tb.height * 0.3, 20);
    await page.mouse.move(tb.x + tb.width / 2, vy, { steps: 8 });
    await page.mouse.up();

    expect(await relOrder()).toBe(false); // DOM 序已换(peak 现于 v1 前)
    await expect(page.locator('#dirty-badge')).toBeVisible(); // working 重排 → 待保存

    await discardChanges(page);
    expect(await relOrder()).toBe(true); // 复位
});

test('映射行拖拽(mouse):同端点行序交换,放弃更改恢复', async ({ page }) => {
    await loginAndSudo(page, creds);
    const card = cardByPath(page, '/mock/v1');
    // 加第二行映射(工作副本,不落盘):pattern ^zz- → mock
    await card.locator('button', { hasText: '+ 添加映射' }).click();
    await page.locator('#edit-form input[aria-label="映射 pattern"]').fill('^zz-');
    await page.locator('#edit-form select').first().selectOption('mock');
    await page.locator('#edit-form button[type=submit]').click(); // 应用
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    const rows = card.locator('.mappings-table tbody tr');
    await expect(rows).toHaveCount(2);
    const patOf = () => rows.evaluateAll(els => els.map(e => e.querySelector('.cell-wrap').textContent));
    expect(await patOf()).toEqual(['^claude-', '^zz-']); // 初始:claude 在前

    const handle = rows.nth(1).locator('.drag-handle');
    await rows.nth(0).scrollIntoViewIfNeeded(); // 手柄/目标行均入视口(mouse 事件不命中视口外)
    const hb = await handle.boundingBox();
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await page.mouse.down();
    const firstRow = await rows.nth(0).boundingBox();
    await page.mouse.move(firstRow.x + firstRow.width / 2, firstRow.y + 2, { steps: 8 });
    await page.mouse.up();

    expect(await patOf()).toEqual(['^zz-', '^claude-']); // 行序已换
    await expect(page.locator('#dirty-badge')).toBeVisible();

    await discardChanges(page);
    expect(await patOf()).toEqual(['^claude-']); // 复位:新增行随 working 复位消失
});

test('重载配置(dirty):确认模态先行——取消保留工作副本,确认丢弃后重载', async ({ page }) => {
    await loginAndSudo(page, creds);
    const card = cardByPath(page, '/mock/v1');
    // 制造脏:加一行映射(仅工作副本)
    await card.locator('button', { hasText: '+ 添加映射' }).click();
    await page.locator('#edit-form input[aria-label="映射 pattern"]').fill('^zz-');
    await page.locator('#edit-form select').first().selectOption('mock');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();
    await expect(page.locator('#dirty-badge')).toBeVisible();

    await page.locator('#ep-reload').click();
    await expect(page.locator('#confirm-title')).toContainText('重载配置');
    await page.locator('#confirm-cancel').click(); // 取消:不发请求,working 保留
    await expect(page.locator('#confirm-modal')).not.toBeVisible();
    await expect(page.locator('#dirty-badge')).toBeVisible();
    await expect(page.locator('#save-ok')).toBeHidden(); // 未发生重载

    await page.locator('#ep-reload').click();
    await page.locator('#confirm-ok').click(); // 确认丢弃
    await expect(page.locator('#save-ok')).toContainText('配置已重载');
    await expect(page.locator('#dirty-badge')).toBeHidden(); // working 复位
    // 新增行随 working 丢弃消失(文件未改,重载后基线还原)
    await expect(card.locator('.mappings-table tbody tr')).toHaveCount(1, { timeout: 15_000 });
});

test('重载配置按钮:改 JSON 后免 SIGHUP 生效;坏 JSON 报明确错误;恢复原样', async ({ page }) => {
    await loginAndSudo(page, creds);
    const original = fs.readFileSync(creds.endpointsFile, 'utf8');
    const reloadBtn = page.locator('#ep-reload');

    try {
        // 1) 追加端点 → 点重载 → 卡片出现 + 成功反馈(文件形态兼容:前序 spec 保存会把
        // 数组旧形态升级为 {endpoints, backendPeaks} 对象,两种都处理)
        const parsed = JSON.parse(original);
        if (Array.isArray(parsed)) {
            parsed.push({ path: '/reloaded', protocol: 'openai', default_backend: 'mock' });
            fs.writeFileSync(creds.endpointsFile, JSON.stringify(parsed, null, 2));
        } else {
            parsed.endpoints.push({ path: '/reloaded', protocol: 'openai', default_backend: 'mock' });
            fs.writeFileSync(creds.endpointsFile, JSON.stringify(parsed, null, 2));
        }
        await reloadBtn.click();
        await expect(cardByPath(page, '/reloaded')).toBeVisible({ timeout: 15_000 });
        await expect(page.locator('#save-ok')).toContainText('配置已重载');

        // 2) 坏 JSON → 点重载 → 工具栏错误行透传服务端具体原因,旧配置仍在
        fs.writeFileSync(creds.endpointsFile, '{ "endpoints": [ 坏');
        await reloadBtn.click();
        await expect(page.locator('#ep-save-error')).toContainText('reload 失败');
        await expect(page.locator('#ep-save-error')).toContainText('JSON');
        await expect(cardByPath(page, '/reloaded')).toBeVisible(); // 旧配置继续生效
    } finally {
        // 3) 恢复原文件并重载(后续 spec 依赖初始形态)
        fs.writeFileSync(creds.endpointsFile, original);
        await page.locator('#ep-reload').click();
        await expect(cardByPath(page, '/reloaded')).toHaveCount(0, { timeout: 15_000 });
        await expect(cardByPath(page, '/mock/v1')).toBeVisible();
    }
});
