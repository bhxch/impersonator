// 高峰时段 429 拒答全链路 Playwright e2e。
// 初始 endpoints.json 预置 /mock/peak 端点(UTC 全天双窗,含头不含尾恰铺满全天 → 恒段内),
// mock 规则预置 POST /mock/peak/chat → {ok:'mock-peak-hit'}——该值仅在真实转发上游后可见,
// 用以区分「429 本地短路」与「赦免放行后的真实转发」。
// 流程:登录提权 → 面板 /mock/peak 绑定段内 → api POST 429(Retry-After 头 + 拒答文案
//      + mock 零收到) → UI「赦免一次」→ 状态「已赦免至」→ 同一 POST 200(mock 预置响应体)
//      → UI「撤销」→ 状态回「段内」→ POST 复拦 429
//      → 端点编辑器给 /mock/v1 加 peak → 保存 → 面板出现新绑定。
// 用例按 serial 顺序依赖前置状态(workers=1);独立文件不受 admin-console.spec.js 状态影响,
// 亦不干扰其用例(其 POST 走 /mock/e2e,/mock/v1 仅 GET,GET 永不拦)。
const { test, expect, request } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const PROXY = `http://127.0.0.1:${creds.listenPort}`;
const MOCK = `http://127.0.0.1:${creds.mockPort}`;

let api; // node 侧 request context(打代理与 mock 管理端点)

test.beforeAll(async () => {
    api = await request.newContext();
});

async function loginAndSudo(page) {
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#sudo-badge')).toContainText('只读');
    await page.locator('#sudo-password').fill(creds.sudoPassword);
    await page.locator('#sudo-submit').click();
    await expect(page.locator('#sudo-badge')).toContainText('已提权');
}

test.describe.configure({ mode: 'serial' });

test('面板可见 /mock/peak 全天双窗绑定,状态段内', async ({ page }) => {
    await loginAndSudo(page);
    const row = page.locator('#peak-tbody tr', { hasText: '/mock/peak' });
    await expect(row).toBeVisible();
    await expect(row).toContainText('endpoint');     // level 徽标
    await expect(row).toContainText('00:00–12:00');  // 时段摘要(多窗逗号连接,peakSummary 形态)
    await expect(row).toContainText('UTC');
    // 全天双窗恒段内;倒计时「剩 mm:ss」秒数每秒跳动,宽松匹配
    await expect(row.locator('.peak-status-text')).toContainText('段内');
});

test('POST 过闸 429:Retry-After 头 + 拒答文案 + mock 零收到(本地短路);GET 永不拦', async () => {
    const res = await api.post(`${PROXY}/mock/peak/chat`, { data: { model: 'x', messages: [] } });
    expect(res.status()).toBe(429);
    expect(res.headers()['retry-after'], 'Retry-After 头须为正整数秒').toMatch(/^[1-9]\d*$/);
    expect((await res.json()).error).toBe('Rate limited: peak hours');
    // 本地短路:429 不产生转发,mock 上游零收到
    const seen = await (await api.get(`${MOCK}/__requests`)).json();
    expect(seen.entries.filter(r => r.path === '/mock/peak/chat' && r.method === 'POST')).toHaveLength(0);

    // 同路径 GET 不受闸门影响,照常转发(mock 无 GET 规则 → echo 模式 200 回显)
    const get = await api.get(`${PROXY}/mock/peak/chat`);
    expect(get.status()).toBe(200);
});

test('赦免一次 → 状态「已赦免至」→ 同一 POST 200 且命中 mock 预置响应(真实转发)', async ({ page }) => {
    await loginAndSudo(page);
    const row = page.locator('#peak-tbody tr', { hasText: '/mock/peak' });
    await row.locator('button', { hasText: '赦免一次' }).click();
    // peakPost 成功后 loadConfig 刷新,状态翻「已赦免至 <时刻>」(once = 当前窗次结束,全天双窗下为下一 12:00/00:00 边界)
    await expect(row.locator('.peak-status-text')).toContainText('已赦免至');

    const res = await api.post(`${PROXY}/mock/peak/chat`, { data: { model: 'x', messages: [] } });
    expect(res.status()).toBe(200);
    expect((await res.json()).ok).toBe('mock-peak-hit'); // mock 规则预置值 → 走了真实转发,非本地短路
    const seen = await (await api.get(`${MOCK}/__requests`)).json();
    expect(seen.entries.filter(r => r.path === '/mock/peak/chat' && r.method === 'POST')).toHaveLength(1);
});

test('撤销 → 状态回「段内」→ POST 复拦 429', async ({ page }) => {
    await loginAndSudo(page);
    const row = page.locator('#peak-tbody tr', { hasText: '/mock/peak' });
    await row.locator('button', { hasText: '撤销' }).click();
    await expect(row.locator('.peak-status-text')).toContainText('段内');

    const res = await api.post(`${PROXY}/mock/peak/chat`, { data: { model: 'x', messages: [] } });
    expect(res.status()).toBe(429);
    expect(res.headers()['retry-after']).toBeTruthy();
    // 复拦 = 未转发,mock 侧 POST 计数维持赦免期的 1 次
    const seen = await (await api.get(`${MOCK}/__requests`)).json();
    expect(seen.entries.filter(r => r.path === '/mock/peak/chat' && r.method === 'POST')).toHaveLength(1);
});

test('端点编辑器给 /mock/v1 加 peak → 保存 → 面板出现新绑定', async ({ page }) => {
    await loginAndSudo(page);
    const card = page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/v1' });
    await card.locator('button[title="编辑端点"]').click();
    const overlay = page.locator('#edit-overlay');
    await expect(overlay).toBeVisible();
    // peak 区:radio 切「配置时段」,tz 留空 = 服务器本地,窗口 03:00–04:00
    await page.locator('#edit-form input[name="peak-mode"][value="on"]').check();
    await page.locator('#edit-form input[aria-label="窗口开始"]').fill('03:00');
    await page.locator('#edit-form input[aria-label="窗口结束"]').fill('04:00');
    await page.locator('#edit-form button[type=submit]').click();
    await expect(overlay).not.toBeVisible();

    await page.locator('#ep-save').click();
    const newRow = page.locator('#peak-tbody tr', { hasText: '/mock/v1' });
    await expect(newRow).toBeVisible();
    await expect(newRow).toContainText('endpoint');
    await expect(newRow.locator('.peak-summary')).toContainText('03:00–04:00');
});
