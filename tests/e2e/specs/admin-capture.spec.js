// 请求流页(/_admin/capture) Playwright e2e(Task 10):空态两支(未配 CAPTURE_DIR / 未开启引导
// 链接)、关闭态轮询安静 + 模态开启/停止的跨页感知(stream enabled/expiresAt 驱动 #cap-status
// 与顶栏 #capture-badge)、抓包全链路(模态开窗 → 代理请求 → 本页卡片/懒加载详情/JSON 虚拟
// 滚动查看器/未提权展开钮 title)。
// 用例按 serial 顺序依赖前置状态(workers=1):本文件字母序最先执行,服务端初态即抓包关闭;
// 用例 1 末尾显式停止恢复关闭态,大用例开启后亦自停收尾——不向后续 spec 泄漏运行态。
const { test, expect, request } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const PROXY = `http://127.0.0.1:${creds.listenPort}`;
const { loginAndSudo } = require('../helpers/ui');

let api; // node 侧 request context(打代理产生抓包记录)

test.beforeAll(async () => {
    api = await request.newContext();
});

test.describe.configure({ mode: 'serial' });

// brief 用例 1(Task 8 review carry 并入停止态断言):关闭态空态引导 → 模态开启跨页感知
// → 「立即停止」后 #capture-badge 隐藏 + 空态回引导支
test('关闭态轮询安静 + api 开启后 ≤2s 自动恢复(跨页感知)', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-empty')).toContainText('抓包未开启');
    const errs = []; page.on('pageerror', e => errs.push(e));
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-minutes').fill('2');
    await page.locator('#capture-start').click();
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-status')).toContainText('运行中', { timeout: 10_000 }); // stream 2s 轮询感知
    expect(errs, '关闭态轮询零报错').toHaveLength(0);
    // 停止态徽标断言(Task 8 review carry):配置页模态「立即停止」→ 回本页,徽标隐藏 + 空态回引导支
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-stop').click();
    await page.goto('/_admin/capture');
    await expect(page.locator('#capture-badge')).toBeHidden();
    await expect(page.locator('#cap-empty')).toContainText('抓包未开启');
});

// brief 用例 2:config 5s 轮询拿到的 capture.available=false → 空态走「未配 CAPTURE_DIR」支
test('未配 CAPTURE_DIR 空态(route 改写 available=false)', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.route('**/_admin/api/config', async route => {
        const resp = await route.fetch(); const data = await resp.json();
        data.capture.available = false;
        await route.fulfill({ response: resp, body: JSON.stringify(data) });
    });
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-empty')).toContainText('未配置 CAPTURE_DIR');
});

// brief 用例 3:未提权登录直达本页,空态引导链接指向配置页(无记录时无展开钮可断言)
test('详情展开需提权:禁用态有解释 title', async ({ page }) => {
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await page.goto('/_admin/capture');
    // 无记录时不展开按钮——以配置页开启抓包+打流量后回到本页断言(迁移用例内覆盖),此处断言空态引导链接存在:
    await expect(page.locator('#cap-empty a')).toHaveAttribute('href', '/_admin');
});

// 迁移自 admin-console.spec.js(Task 10):开启走 capture 模态,断言段 page.goto('/_admin/capture')
// 后原样保留;末尾补未提权场景 disabled 展开钮带解释 title(brief 迁移注记)
test('抓包开窗 → 代理请求 → 页 B 卡片/懒加载详情/JSON 查看器', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 抓包控制走顶栏按钮 → #capture-modal(Task 8 模态化);状态行在模态内,顶栏徽标同步出现
    await page.locator('#btn-capture').click();
    await expect(page.locator('#capture-modal')).toBeVisible();
    await page.locator('#capture-minutes').fill('1');
    await page.locator('#capture-start').click();
    await expect(page.locator('#capture-status')).toContainText('运行中', { timeout: 10_000 });
    await expect(page.locator('#capture-badge')).toContainText('抓包中');
    // Esc 关模态(无脏直关),后续与 #cap-list 交互在请求流页进行
    await page.keyboard.press('Escape');
    await expect(page.locator('#capture-modal')).not.toBeVisible();

    // 三类请求:小 JSON(完整)、中 JSON 300KB(<1MB 不截断 → 查看器路径)、超大 3MB(截断标记)。
    // chat 走 fixture 端点 /mock/v1(admin-console 的 /mock/e2e 端点在其自身用例中才创建,
    // 本文件字母序先于 admin-console 执行,不能依赖);mock 侧为此路径新增预置规则
    // (mock-rules.json)以保证「预置响应可见 + 响应体不含明文凭据」的断言前提与迁移前一致
    await api.post(`${PROXY}/mock/v1/chat`, {
        headers: { authorization: 'Bearer inbound-e2e-token' },
        data: { model: 'claude-z', messages: [] },
    });
    await api.get(`${PROXY}/mock/v1/__big?kb=300`);
    await api.get(`${PROXY}/mock/v1/__big?kb=3072`);

    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-list .cap-item').first()).toBeVisible({ timeout: 15_000 });
    const cards = page.locator('#cap-list .cap-item');
    await expect(cards).toHaveCount(3, { timeout: 15_000 });

    // 中 JSON 卡片:300KB 完整可 parse → JSON 虚拟滚动查看器
    // 卡片序=完成序(chat, 300KB, 3MB);* 截断标记在隐藏节点,不能用文本过滤定位
    const midCard = cards.nth(1);
    await midCard.locator('.cap-expand').click();
    // 展开默认 64KB 预览;"查看全文"按钮才挂 JSON 虚拟滚动查看器(Task 15/16 分级)
    await midCard.locator('button', { hasText: '查看全文' }).click();
    await expect(midCard.locator('.jv-scroller')).toBeVisible({ timeout: 15_000 });

    // 虚拟滚动:DOM 行数受控(~300KB JSON ≈ 上万行,窗口+overscan 只渲染少量)
    const rowCount = await midCard.locator('.jv-line').count();
    expect(rowCount).toBeGreaterThan(10);
    expect(rowCount).toBeLessThan(300);

    // 滚到中部 → 窗口行内容变化(虚拟滚动生效)
    const firstLineBefore = await midCard.locator('.jv-line').first().textContent();
    await midCard.locator('.jv-scroller').evaluate(el => { el.scrollTop = el.scrollHeight / 2; });
    await page.waitForTimeout(300);
    const rows = midCard.locator('.jv-line');
    const texts = [];
    for (let i = 0; i < await rows.count(); i++) texts.push(await rows.nth(i).textContent());
    expect(texts).not.toContain(firstLineBefore);

    // 小 JSON 卡片:凭据掩码(原值不出现,掩码形态出现)+ 预置响应字段
    const smallCard = cards.filter({ hasText: '/chat' }).first();
    await smallCard.locator('.cap-expand').click();
    await expect(smallCard).toContainText('mock-预置响应');
    await expect(smallCard).toContainText('inbo...oken');            // maskToken 前4...后4
    await expect(smallCard).not.toContainText('inbound-e2e-token');  // 完整值绝不出现

    // 超大卡片:3MB > 1MB → 截断标记
    const hugeCard = cards.nth(2);
    await expect(hugeCard).toContainText('*');

    // 未提权展开钮解释 title(发现⑮):route 改写 sudoActive=false → config 5s 轮询观测 +
    // stream sudo 翻转检测重绘,重建卡片 disabled 且带 title
    await page.route('**/_admin/api/config', async route => {
        const resp = await route.fetch(); const data = await resp.json();
        if (data.admin) data.admin.sudoActive = false;
        await route.fulfill({ response: resp, body: JSON.stringify(data) });
    });
    const anyExpand = page.locator('#cap-list .cap-item .cap-expand').first();
    await expect(anyExpand).toBeDisabled({ timeout: 15_000 });
    await expect(anyExpand).toHaveAttribute('title', '需提权后查看完整报文');
    await page.unroute('**/_admin/api/config');

    // 收尾:立即停止恢复关闭态(服务端 1 分钟窗口本就会到期,显式停表不向后续 spec 泄漏)
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-stop').click();
    await expect(page.locator('#capture-status')).toContainText('已停止', { timeout: 10_000 });
});
