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
const { loginAndSudo } = require('../helpers/ui');

// 浏览器时区显式固定 UTC = 服务器时区(start-impersonator.js TZ=UTC):peakSummary 对
// 「配置时区 = 浏览器时区」原样展示,本文件的时段摘要断言(UTC 原值形态)由此保持确定;
// 换算展示分支由 admin-peak-tz.spec.js(浏览器时区 Asia/Kolkata)独立覆盖
test.use({ timezoneId: 'UTC' });

let api; // node 侧 request context(打代理与 mock 管理端点)

test.beforeAll(async () => {
    api = await request.newContext();
});

test.describe.configure({ mode: 'serial' });

test('面板可见 /mock/peak 全天双窗绑定,状态段内', async ({ page }) => {
    await loginAndSudo(page, creds);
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
    // once 赦免至下一 UTC 12:00/00:00 边界;若此刻距边界 <5s,「已赦免至」断言与随后的
    // POST 之间可能跨过边界(赦免已过期 → 复拦),断言随机翻车——诚实跳过(每日约 2×5s
    // 暴露面),不改变用例语义
    const nowMs = Date.now();
    const d = new Date(nowMs);
    const boundary = new Date(d);
    boundary.setUTCMinutes(0, 0, 0);
    boundary.setUTCHours(d.getUTCHours() < 12 ? 12 : 24);
    if (boundary.getTime() - nowMs < 5000) test.skip(true, '边界竞态窗口，跳过本用例');
    await loginAndSudo(page, creds);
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
    await loginAndSudo(page, creds);
    const row = page.locator('#peak-tbody tr', { hasText: '/mock/peak' });
    await row.locator('button', { hasText: '撤销' }).click();
    await expect(row.locator('.peak-status-text')).toContainText('段内');

    const res = await api.post(`${PROXY}/mock/peak/chat`, { data: { model: 'x', messages: [] } });
    expect(res.status()).toBe(429);
    expect(res.headers()['retry-after'], '复拦 Retry-After 须为正整数秒(与首拦一致)').toMatch(/^[1-9]\d*$/);
    // 复拦 = 未转发,mock 侧 POST 计数维持赦免期的 1 次
    const seen = await (await api.get(`${MOCK}/__requests`)).json();
    expect(seen.entries.filter(r => r.path === '/mock/peak/chat' && r.method === 'POST')).toHaveLength(1);
});

test('端点编辑器给 /mock/v1 加 peak → 保存 → 面板出现新绑定(段外)', async ({ page }) => {
    // 相对当前 UTC 时刻构造 [start, start+1h) 直窗(取整到分钟):默认取未来窗 [now+2h, now+3h),
    // 当前墙钟距窗起点 ≥2h、距窗终点 ≥1h → 恒段外;若起点墙钟 ≥23:00 直窗将跨午夜
    // (start>end 会被服务端解释为跨午夜窗并反包含当前时刻),改用等距过去窗
    // [now-2h, now-1h)(起点小时 ≤21,恒直窗,当前距窗终点 ≥1h)——两分支均恒段外。
    // tz 留空覆盖「缺省=服务器本地」的摘要显示;impersonator 由 start-impersonator.js 以
    // TZ=UTC 启动(服务器本地=UTC),状态判定按 UTC 墙钟与窗对表,段外结论确定成立
    const pad = n => String(n).padStart(2, '0');
    const wall = ms => { const d = new Date(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
    const alignUp = ms => Math.ceil(ms / 60000) * 60000;
    let startMs = alignUp(Date.now() + 2 * 3600000);
    if (new Date(startMs).getUTCHours() >= 23) startMs = alignUp(Date.now() - 2 * 3600000);
    const start = wall(startMs);
    const end = wall(startMs + 3600000);
    await loginAndSudo(page, creds);
    const card = page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/v1' });
    await card.locator('button[title="编辑端点"]').click();
    const overlay = page.locator('#edit-overlay');
    await expect(overlay).toBeVisible();
    // peak 区:radio 切「按周几」,tz 显式选回首项「服务器本地时区」(新配置现默认浏览器时区,
    // 浏览器=UTC;tz=null 路径须显式选回),窗口 [start, end)
    // (radio 组名按控件实例自增唯一,用前缀匹配)
    await page.locator('#edit-form input[name^="peak-mode"][value="weekdays"]').check();
    await page.locator('#edit-form select[aria-label="peak 时区 tz"]').selectOption('');
    // 溢出显式 0(编辑器缺省 1 会把窗口前后各延伸 1 分钟,摘要断言按原窗)
    await page.locator('#edit-form input[aria-label="peak 窗口溢出分钟"]').fill('0');
    await page.locator('#edit-form input[aria-label="窗口开始"]').fill(start);
    await page.locator('#edit-form input[aria-label="窗口结束"]').fill(end);
    await page.locator('#edit-form button[type=submit]').click();
    await expect(overlay).not.toBeVisible();

    await page.locator('#ep-save').click();
    const newRow = page.locator('#peak-tbody tr', { hasText: '/mock/v1' });
    await expect(newRow).toBeVisible();
    await expect(newRow).toContainText('endpoint');
    await expect(newRow.locator('.peak-summary')).toContainText(`${start}–${end}`);
    await expect(newRow.locator('.peak-summary')).toContainText('服务器本地');
    // 相对未来窗,当前不在窗内 → 状态段外(全套件唯一覆盖段外状态的断言)
    await expect(newRow.locator('.peak-status-text')).toContainText('段外');
});
