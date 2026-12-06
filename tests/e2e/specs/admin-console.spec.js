// 管理控制台 Playwright e2e:mock 上游 + impersonator 全链路。
// 流程:登录 → 提权 → UI 新增端点 → 代理转发断言(mock 预置响应) → 批量换名生效
//      → 日志条目流渲染 → 抓包开窗 → 页 B 卡片/懒加载详情/JSON 虚拟滚动查看器。
// 用例按 serial 顺序依赖前置状态(workers=1)。
const { test, expect, request } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const PROXY = `http://127.0.0.1:${creds.listenPort}`;
const MOCK = `http://127.0.0.1:${creds.mockPort}`;
const { loginAndSudo, BADGE } = require('../helpers/ui');

let api; // node 侧 request context(打代理与 mock 管理端点)

test.beforeAll(async () => {
    api = await request.newContext();
    await api.post(`${MOCK}/__reset`);
});

test.describe.configure({ mode: 'serial' });

test('登录 → 提权,徽标三态', async ({ page }) => {
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#sudo-badge')).toHaveText(BADGE.EDITABLE);

    // 提权走顶栏按钮 → #sudo-modal(Task 8 模态化),成功后模态自动关闭
    await page.locator('#btn-sudo').click();
    await expect(page.locator('#sudo-modal')).toBeVisible();
    await page.locator('#sudo-password').fill(creds.sudoPassword);
    await page.locator('#sudo-submit').click();
    await expect(page.locator('#sudo-modal')).not.toBeVisible();
    await expect(page.locator('#sudo-badge')).toContainText(BADGE.SUDO);
});

// route 改写配置:sudoEnabled=false → 徽标只读态(能力开关缺失即不可编辑,与登录态无关)
test('徽标只读态(route 改写 sudoEnabled=false)', async ({ page }) => {
    await page.route('**/_admin/api/config', async route => {
        const resp = await route.fetch();
        const data = await resp.json();
        if (!data.admin) return route.fulfill({ response: resp }); // 登录前 401 响应无 admin 字段,原样放行
        data.admin.sudoEnabled = false;
        await route.fulfill({ response: resp, body: JSON.stringify(data) });
    });
    await page.goto('/_admin');
    await page.locator('#password-input').fill(require('../.e2e-credentials.json').adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#sudo-badge')).toHaveText('只读');
});
// 后续用例各自独立 page,serial 顺序下先走幂等登录+提权

test('UI 新增端点并保存', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#ep-add').click();
    const overlay = page.locator('#edit-overlay');
    await expect(overlay).toBeVisible();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/mock/e2e');
    // default_backend 下拉选 mock(该行 label 文本定位)
    await page.locator('#edit-form .form-row', { hasText: 'default_backend' })
        .locator('select').selectOption('mock');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(overlay).not.toBeVisible();

    // 在新端点卡片上添加映射: ^claude- → mock-model(为后续转发/批量用例铺底)
    const card = page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/e2e' });
    await card.locator('button', { hasText: '+ 添加映射' }).click();
    await expect(overlay).toBeVisible();
    await page.locator('#edit-form input[placeholder^="正则"]').fill('^claude-');
    // target_backend 显式选 mock(留空 = 映射命中后 target 落空 → 502,既有代理语义)
    await page.locator('#edit-form .form-row', { hasText: 'target_backend' })
        .locator('select').selectOption('mock');
    await page.locator('#edit-form input[placeholder*="保留原模型名"]').fill('mock-model');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(overlay).not.toBeVisible();

    await page.locator('#ep-save').click();
    // 保存成功 = config 重拉后端点列表出现新 path 与映射
    await expect(page.locator('#endpoints-list')).toContainText('/mock/e2e', { timeout: 15_000 });
    await expect(page.locator('#endpoints-list')).toContainText('mock-model', { timeout: 15_000 });
});

test('代理转发命中 mock 预置响应,凭据透传', async () => {
    const res = await api.post(`${PROXY}/mock/e2e/chat`, {
        headers: { authorization: 'Bearer inbound-e2e-token' },
        data: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.answer).toBe('mock-预置响应'); // mock 规则预置值

    // mock 侧断言收到转发请求
    const seen = await (await api.get(`${MOCK}/__requests`)).json();
    const hit = seen.entries.find(r => r.path === '/mock/e2e/chat');
    expect(hit, 'mock 应收到经代理转发的请求').toBeTruthy();
    const hs = hit.headers;
    // impersonator 注入/透传行为:入站无后端 apiKey → 入站 Bearer 原样透传
    expect(hs[hs.indexOf('authorization') + 1]).toBe('Bearer inbound-e2e-token');
    // 映射 ^claude- 命中 → 转发 body.model 改写为 mock-model
    expect(JSON.parse(hit.body).model).toBe('mock-model');
});

test('批量文本换名保存后映射生效', async ({ page, request: _r }) => {
    await loginAndSudo(page, creds);
    await page.locator('#ep-filter').fill('mock-model');
    await page.locator('#ep-select-matches').click();
    await page.locator('#bulk-model').fill('renamed-model');
    await page.locator('#bulk-model-apply').click();
    await page.locator('#ep-save').click();
    await expect(page.locator('#endpoints-list')).toContainText('renamed-model', { timeout: 15_000 });

    const res = await api.post(`${PROXY}/mock/e2e/chat`, {
        data: { model: 'claude-y', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.status()).toBe(200);
    const seen = await (await api.get(`${MOCK}/__requests`)).json();
    const last = seen.entries.filter(r => r.path === '/mock/e2e/chat').pop();
    expect(JSON.parse(last.body).model).toBe('renamed-model');
    // 清理筛选,避免影响后续用例视图
    await page.locator('#ep-filter').fill('');
});

test('日志条目流渲染映射日志', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 转发已产生"模型映射"日志;等 2s 轮询拉到
    await expect(page.locator('#log-stream')).toContainText('模型映射', { timeout: 15_000 });
    await expect(page.locator('#log-stream .log-line').first()).toBeVisible();
});

test('抓包开窗 → 代理请求 → 页 B 卡片/懒加载详情/JSON 查看器', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 抓包控制走顶栏按钮 → #capture-modal(Task 8 模态化);状态行在模态内,顶栏徽标同步出现
    await page.locator('#btn-capture').click();
    await expect(page.locator('#capture-modal')).toBeVisible();
    await page.locator('#capture-minutes').fill('1');
    await page.locator('#capture-start').click();
    await expect(page.locator('#capture-status')).toContainText('运行中', { timeout: 10_000 });
    await expect(page.locator('#capture-badge')).toContainText('抓包中');
    // Esc 关模态(无脏直关),后续用例需与 #cap-list 交互
    await page.keyboard.press('Escape');
    await expect(page.locator('#capture-modal')).not.toBeVisible();

    // 三类请求:小 JSON(完整)、中 JSON 300KB(<1MB 不截断 → 查看器路径)、超大 3MB(截断标记)
    await api.post(`${PROXY}/mock/e2e/chat`, {
        headers: { authorization: 'Bearer inbound-e2e-token' },
        data: { model: 'claude-z', messages: [] },
    });
    await api.get(`${PROXY}/mock/v1/__big?kb=300`);
    await api.get(`${PROXY}/mock/v1/__big?kb=3072`);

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
});

test('抓包记录与落盘一致性(mock 侧请求计数)', async () => {
    const seen = await (await api.get(`${MOCK}/__requests`)).json();
    expect(seen.entries.length).toBeGreaterThanOrEqual(3); // chat×3 + __big 至少
});

test('删除映射走确认模态:取消保留/确认删除', async ({ page }) => {
    await loginAndSudo(page, creds);
    const row = page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/e2e' })
        .locator('tbody tr', { hasText: 'renamed-model' });
    await row.locator('button', { hasText: '删除' }).click();
    await expect(page.locator('#confirm-modal')).toBeVisible();
    await expect(page.locator('#confirm-ok')).toHaveClass(/btn-danger/);
    await page.locator('#confirm-cancel').click();
    await expect(row).toBeVisible();                              // 取消 → 未删
    await row.locator('button', { hasText: '删除' }).click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#dirty-badge')).toBeVisible();     // 删除只进工作副本
    await expect(row).not.toBeVisible();
});
test('叠层 Esc 归属:确认层关闭、编辑层与焦点陷阱完好', async ({ page }) => {
    // 凭据三态切换确认层叠于编辑模态之上:Esc 只归栈顶确认层——#confirm-modal 关闭而
    // #edit-overlay 仍可见,焦点留在编辑模态内未逃逸
    await loginAndSudo(page, creds);
    await page.locator('#ep-add').click();
    // 凭据块按字段收窄(bearer/apiKey 两块同占位符,strict mode 需消歧)
    const credBlock = page.locator('#edit-form .cred-block', { hasText: 'inboundBearer' });
    await credBlock.locator('input[name="inboundBearer-mode"][value="set"]').check();
    await credBlock.locator('input[placeholder^="输入新的凭据明文"]').fill('plain-e2e-secret');
    await credBlock.locator('input[name="inboundBearer-mode"][value="keep"]').check();
    await expect(page.locator('#confirm-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#confirm-modal')).not.toBeVisible();
    await expect(page.locator('#edit-overlay')).toBeVisible();
    const focusInEdit = await page.evaluate(() => {
        const ov = document.getElementById('edit-overlay');
        return !!(ov && document.activeElement && ov.contains(document.activeElement));
    });
    expect(focusInEdit, 'Esc 关闭确认层后焦点应留在编辑模态内').toBeTruthy();
});
test('深色模式遮罩对比度', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/_admin');
    await page.locator('#password-input').fill(require('../.e2e-credentials.json').adminPassword);
    await page.locator('#login-btn').click();
    const bg = await page.locator('.edit-overlay').evaluate(el => getComputedStyle(el).backgroundColor);
    expect(bg).toBe('rgba(0, 0, 0, 0.65)');
});

test('编辑模态脏关闭确认:Esc/遮罩需确认,应用直关', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#ep-add').click();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/dirty/e2e');
    await page.keyboard.press('Escape');
    await expect(page.locator('#confirm-modal')).toBeVisible();       // 快照偏离 → 拦
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();
    await page.locator('#ep-add').click();                            // 干净模态 Esc 直关
    await page.keyboard.press('Escape');
    await expect(page.locator('#edit-overlay')).not.toBeVisible();
});

test('beforeunload 双条件:模态有输入拦、干净态不拦', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#ep-add').click();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/dirty/e2e');
    let fired = false;
    // beforeunload 弹层用 accept 放行:dismiss 会取消导航,page.reload() 等不到 load 永远挂起;
    // accept 让 reload 真正完成,页面回到干净态,第二段 reload 才构成「干净态不拦」的前提
    page.on('dialog', d => { if (d.type() === 'beforeunload') fired = true; return d.accept(); });
    await page.reload();
    expect(fired, '模态有输入时刷新应弹 beforeunload').toBeTruthy();
    await page.waitForLoadState();
    let fired2 = false;
    page.on('dialog', d => { if (d.type() === 'beforeunload') fired2 = true; return d.accept(); });
    await page.reload();
    expect(fired2, '干净态刷新不应弹 beforeunload').toBeFalsy();
});

test('模态按钮叫「应用」且注记未落盘;保存后出成功反馈', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#ep-add').click();
    await expect(page.locator('#edit-form button[type=submit]')).toHaveText('应用');
    // Task 8 起抓包模态复用 .edit-card 且内含 .ctrl-note,断言收窄到 #edit-overlay 作用域
    await expect(page.locator('#edit-overlay .ctrl-note')).toContainText('需点工具栏「保存」');
    // 空表单是干净态 Esc 直关(无确认层);按 Task 4 舞步先制造脏快照再 Esc → confirm-ok 放弃
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/dirty/e2e');
    await page.keyboard.press('Escape');
    await expect(page.locator('#confirm-modal')).toBeVisible();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();
    // 触发一次真保存:改既有映射 target_model
    const card = page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/e2e' });
    await card.locator('tbody tr button', { hasText: '编辑' }).click();
    await page.locator('#edit-form input[placeholder*="保留原模型名"]').fill('tmp-model');
    await page.locator('#edit-form button[type=submit]').click();
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
});

test('Playground 模态:打开现拉端点、解析映射生效', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#btn-playground').click();
    await expect(page.locator('#playground-modal')).toBeVisible();
    await expect(page.locator('#pg-endpoint option')).toHaveCount(3);   // /mock/v1 + /mock/peak（初始 fixture）+ /mock/e2e（serial 前段 UI 新增）
    await page.locator('#pg-model').fill('claude-x');
    await page.locator('#pg-resolve').click();
    // 期望 renamed-model 而非初始 fixture 的 mock-model：serial 前段「批量文本换名」已把
    // ^claude- 映射的 target_model 改名并保存——打开现拉已保存端点的直接证据（spec §5.2）
    await expect(page.locator('#pg-final-model')).toContainText('renamed-model');
    await page.keyboard.press('Escape');                                 // 无脏 → 直关
    await expect(page.locator('#playground-modal')).not.toBeVisible();
});
