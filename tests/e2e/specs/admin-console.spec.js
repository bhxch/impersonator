// 管理控制台 Playwright e2e:mock 上游 + impersonator 全链路。
// 流程:登录 → 提权 → UI 新增端点 → 代理转发断言(mock 预置响应) → 批量换名生效
//      → 确认模态/叠层 Esc/脏关闭/beforeunload/Playground 模态。
// (日志页用例 Task 9 起迁至 admin-log.spec.js;抓包全链路大用例 Task 10 起迁至 admin-capture.spec.js)
// 用例按 serial 顺序依赖前置状态(workers=1)。
const { test, expect, request } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const PROXY = `http://127.0.0.1:${creds.listenPort}`;
const MOCK = `http://127.0.0.1:${creds.mockPort}`;
const { loginAndSudo, BADGE } = require('../helpers/ui');

let api; // node 侧 request context(打代理与 mock 管理端点)

// 浏览器时区显式固定(不随宿主机漂移):按周几用例按上海墙钟填窗、保存 tz=Asia/Shanghai,
// peakSummary 对「配置时区 = 浏览器时区」原样展示,摘要断言与具体时区解耦;
// DeepSeek 往返用例单独固定 UTC(其配置 tz 恒 UTC,原样展示保持 UTC 原值断言)
test.use({ timezoneId: 'Asia/Shanghai' });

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
    await page.locator('#sudo-modal button[type=submit]').click();
    await expect(page.locator('#sudo-modal')).not.toBeVisible();
    await expect(page.locator('#sudo-badge')).toContainText(BADGE.SUDO);
});

// route 改写配置:sudoEnabled=false → 徽标只读态(能力开关缺失即不可编辑,与登录态无关)。
// 判别力加固:先以未改写态断言「可编辑·未提权」,再套 route 重载,徽标须翻「只读」——
// 改写未生效时登录态徽标恒为 EDITABLE,用例必失败,消除「401 预置只读」的假通过面
test('徽标只读态(route 改写 sudoEnabled=false)', async ({ page }) => {
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#sudo-badge')).toHaveText(BADGE.EDITABLE); // 未改写基线

    await page.route('**/_admin/api/config', async route => {
        const resp = await route.fetch();
        const data = await resp.json();
        if (!data.admin) return route.fulfill({ response: resp }); // 401 等无 admin 响应原样放行
        data.admin.sudoEnabled = false;
        await route.fulfill({ response: resp, body: JSON.stringify(data) });
    });
    await page.reload();
    await expect(page.locator('#sudo-badge')).toHaveText(BADGE.RO);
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
    // 保存成功反馈行(Task 5):成功必须可见,而非仅靠徽标消失的负空间
    await expect(page.locator('#save-ok')).toContainText('已保存');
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

test('抓包记录与落盘一致性(mock 侧请求计数)', async () => {
    const seen = await (await api.get(`${MOCK}/__requests`)).json();
    // 大用例(含 __big)Task 10 迁出后,本 spec 自产 2 条 chat:代理转发 + 批量换名各一发
    expect(seen.entries.length).toBeGreaterThanOrEqual(2);
});

test('删除映射走确认模态:取消保留/确认删除', async ({ page }) => {
    await loginAndSudo(page, creds);
    const row = page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/e2e' })
        .locator('tbody tr', { hasText: 'renamed-model' });
    await row.locator('button', { hasText: '删除' }).click();
    await expect(page.locator('#confirm-modal')).toBeVisible();
    await expect(page.locator('#confirm-ok')).toHaveClass(/btn-danger/);
    await expect(page.locator('#confirm-ok')).toHaveText('确认'); // 主按钮文案可见（曾为空标签只剩红框）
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
    await expect(page.locator('#edit-overlay .edit-card > p.ctrl-note')).toContainText('需点工具栏「保存」');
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
    await expect(page.locator('#pg-endpoint option')).toHaveCount(4);   // /mock/v1 + /mock/anthropic + /mock/peak（初始 fixture）+ /mock/e2e（serial 前段 UI 新增）
    await page.locator('#pg-model').fill('claude-x');
    await page.locator('#pg-resolve').click();
    // 期望 renamed-model 而非初始 fixture 的 mock-model：serial 前段「批量文本换名」已把
    // ^claude- 映射的 target_model 改名并保存——打开现拉已保存端点的直接证据（spec §5.2）
    await expect(page.locator('#pg-final-model')).toContainText('renamed-model');
    await page.keyboard.press('Escape');                                 // 无脏 → 直关
    await expect(page.locator('#playground-modal')).not.toBeVisible();
});

// Task 11:筛选扩为 path/pattern/target_model——path 命中只显卡不选行（全选匹配项仍按行级
// rowMatches），行级命中才卷入批量。serial 尾态:/mock/e2e 存在（映射 target_model=tmp-model，
// 不含 path 串）→ path 筛选零行命中;/mock/v1 行含 renamed-model（批量换名波及双端点）→ 行级命中。
test('path 筛选:整卡可见且全选匹配项不卷入行', async ({ page }) => {
    await loginAndSudo(page, creds);  // 简报笔误省 creds 参数:helpers/ui.js 的 loginAndSudo 必传
    await page.locator('#ep-filter').fill('/mock/e2e');
    await expect(page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/e2e' })).toBeVisible();
    await page.locator('#ep-select-matches').click();
    await expect(page.locator('#bulk-bar')).toBeHidden();          // path 命中零行选中
    await page.locator('#ep-filter').fill('renamed-model');        // 行级命中 → 选中生效
    await page.locator('#ep-select-matches').click();
    await expect(page.locator('#bulk-bar')).toBeVisible();
});
test('箭头按钮 a11y 与 bulk-bar 动态避让', async ({ page, browser }) => {
    await loginAndSudo(page, creds);  // 同上:简报省 creds 参数,按 helpers 签名补齐
    const up = page.locator('#endpoints-list .endpoint-card button[title*="上移"]').first();
    await expect(up).toHaveAttribute('aria-label', /.+/);
    const ctx = await browser.newContext({ viewport: { width: 375, height: 667 } });
    const p2 = await ctx.newPage();
    await loginAndSudo(p2, creds);
    await p2.locator('#ep-filter').fill('renamed-model');
    await p2.locator('#ep-select-matches').click();
    const pad = await p2.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.container')).paddingBottom));
    const barH = await p2.evaluate(() => document.querySelector('#bulk-bar').offsetHeight);
    // 不变量:应用底 padding ≥ 栏实高 + 24px 余量(实现公式 padding = barH + 24,恰等号成立)
    expect(pad, '容器底 padding 须 ≥ bulk-bar 实高+24px 余量').toBeGreaterThanOrEqual(barH + 24);
});

// Task 12 收尾:区块标题层级(§5.8,仅 #page-content 内三处;auth-card h2 自有覆写不受影响)
// 与 JSON 字面量配色(jv-lit true/false/null 由 danger 红改中性 muted,红色只留给真错误)。
// jv-lit 简化为断言 CSS 规则存在(经 CSSOM 读回,声明值 var(--muted) 为确定性形态)
test('区块标题层级与 JSON 字面量配色', async ({ page }) => {
    await loginAndSudo(page, creds);  // 简报省 creds 参数,按 helpers 签名补齐;config 模式下断言 h2
    const fs = await page.locator('#page-content h2').first().evaluate(el => getComputedStyle(el).fontSize);
    expect(parseInt(fs, 10)).toBeGreaterThanOrEqual(16);
    const lit = await page.evaluate(() => {
        for (const sheet of document.styleSheets) {
            for (const r of sheet.cssRules) if (r.selectorText === '.jv-lit') return r.style.color;
        }
    });
    expect(lit).toBe('var(--muted)');
});

test('高峰编辑器:按周几模式(工作日窗)保存→面板摘要与徽标→恢复不限', async ({ page }) => {
    await loginAndSudo(page, creds);
    const card = page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/v1' });
    await card.locator('.ep-actions button', { hasText: '编辑' }).click();
    await expect(page.locator('#edit-overlay')).toBeVisible();

    // 按周几模式:窗口 09:00–10:00,仅周一~周五(去掉周六/周日两枚 chips);溢出显式 0
    // (编辑器缺省 1 会延伸窗口,摘要断言按原窗)
    await page.locator('#edit-form input[name^="peak-mode"][value="weekdays"]').check();
    await page.locator('#edit-form input[aria-label="peak 窗口溢出分钟"]').fill('0');
    await page.locator('#edit-form input[aria-label="窗口开始"]').fill('09:00');
    await page.locator('#edit-form input[aria-label="窗口结束"]').fill('10:00');
    await page.locator('#edit-form .peak-day', { hasText: '六' }).locator('input').uncheck();
    await page.locator('#edit-form .peak-day', { hasText: '日' }).locator('input').uncheck();
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    await page.locator('#ep-save').click();
    // 高峰面板(区块 13)出现 /mock/v1 绑定:摘要带周几范围,模式徽标「按周几」
    const row = page.locator('#peak-tbody tr', { hasText: '/mock/v1' });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText('09:00–10:00（周一至周五）');
    await expect(row).toContainText('按周几');

    // 重开:挡位推断回显「按周几」
    await card.locator('.ep-actions button', { hasText: '编辑' }).click();
    await expect(page.locator('#edit-form input[name^="peak-mode"][value="weekdays"]')).toBeChecked();

    // 恢复不限并保存:绑定消失,不留残余影响后续 spec
    await page.locator('#edit-form input[name^="peak-mode"][value="off"]').check();
    await page.locator('#edit-form button[type=submit]').click();
    await page.locator('#ep-save').click();
    await expect(page.locator('#peak-tbody tr', { hasText: '/mock/v1' })).toHaveCount(0, { timeout: 15_000 });
});

// DeepSeek 挡的配置 tz 恒 UTC:浏览器侧也固定 UTC,摘要走 peakSummary 原样展示分支,
// 断言保持 UTC 原值形态(换算展示分支由 admin-peak-tz.spec.js 独立覆盖)
test.describe('高峰编辑器非节假日与 DeepSeek 往返(浏览器 UTC)', () => {
    test.use({ timezoneId: 'UTC' });
    test('高峰编辑器:非节假日模式与 DeepSeek 模式往返', async ({ page }) => {
    await loginAndSudo(page, creds);
    const card = page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/v1' });
    await card.locator('.ep-actions button', { hasText: '编辑' }).click();
    await expect(page.locator('#edit-overlay')).toBeVisible();

    // 非节假日模式:窗口 09:00–18:00(无 chips——窗口每天生效、休息日整日放行),holiday:'cn';
    // 溢出显式 0(编辑器缺省 1 会延伸窗口,摘要断言按原窗)
    await page.locator('#edit-form input[name^="peak-mode"][value="workday"]').check();
    await expect(page.locator('#edit-form .peak-days').first()).toBeHidden(); // chips 仅按周几挡显示
    await page.locator('#edit-form input[aria-label="peak 窗口溢出分钟"]').fill('0');
    await page.locator('#edit-form input[aria-label="窗口开始"]').fill('09:00');
    await page.locator('#edit-form input[aria-label="窗口结束"]').fill('18:00');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();

    await page.locator('#ep-save').click();
    const row = page.locator('#peak-tbody tr', { hasText: '/mock/v1' });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText('09:00–18:00');
    await expect(row).toContainText('非节假日');

    // DeepSeek 模式:挡位 radio 即固定官方组合,编辑区收起为说明,应用即 canonical
    await card.locator('.ep-actions button', { hasText: '编辑' }).click();
    await expect(page.locator('#edit-form input[name^="peak-mode"][value="workday"]')).toBeChecked(); // 挡位推断回显
    await page.locator('#edit-form input[name^="peak-mode"][value="deepseek"]').check();
    await expect(page.locator('#edit-form .peak-detail')).toBeHidden();       // 编辑区收起
    await expect(page.locator('#edit-form')).toContainText('DeepSeek 官方高峰定义');
    await page.locator('#edit-form button[type=submit]').click();
    await page.locator('#ep-save').click();
    await expect(row).toContainText('01:00–04:00', { timeout: 15_000 });
    await expect(row).toContainText('06:00–10:00');
    await expect(row).toContainText('DeepSeek');

    // 恢复不限并保存:绑定消失,不留残余影响后续 spec
    await card.locator('.ep-actions button', { hasText: '编辑' }).click();
    await expect(page.locator('#edit-form input[name^="peak-mode"][value="deepseek"]')).toBeChecked(); // canonical 精确匹配回显
    await page.locator('#edit-form input[name^="peak-mode"][value="off"]').check();
    await page.locator('#edit-form button[type=submit]').click();
    await page.locator('#ep-save').click();
    await expect(page.locator('#peak-tbody tr', { hasText: '/mock/v1' })).toHaveCount(0, { timeout: 15_000 });
    });
});

// 节假日数据源注记(数据源可配置特性):env 固定 /mock/peak 绑定 → peak-section 常显,
// 注记随面板可见。启动器夹具为「双本地源 + 仅当年文件」:面板应展示多源链次序;次年
// 两源皆 ENOENT(notFound)→ 确定性 pending(未公布注记),属预期态不记 lastError。
// pending 年份动态(Y+1),断言用固定子串不带年份数字
test('节假日数据源注记随高峰面板展示', async ({ page }) => {
    await loginAndSudo(page, creds);
    const note = page.locator('#holiday-src-note');
    await expect(note).toContainText('节假日数据源'); // 源列表来自配置,与拉取成败无关
    await expect(note).toContainText('(本地) → '); // 多源链按序展示(源1 → 源2)
    await expect(note).toContainText('未公布(按日历推断)'); // 次年双源 ENOENT → pending 中性注记
    await expect(page.locator('#holiday-error')).toBeHidden(); // 无 lastError(未公布属预期态不告警)
});
