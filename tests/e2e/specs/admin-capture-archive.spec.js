// 归档浏览页(/_admin/archive) Playwright e2e(Task 16)
// 覆盖：落盘文件列表 → 选文件 → 记录虚拟滚动列表 → 状态码筛选 → 正文搜索 → 记录详情 → 单条导出；
//       外加空态两支（未配 CAPTURE_DIR / 目录为空，文案各自不同）与「活动文件」只读提示。
// 前置：本用例自带抓包窗口（自开自停），收尾显式停表恢复关闭态，不向后续 spec 泄漏运行态。
// 造数据：node 侧 request context 打代理产生抓包记录（代理无需登录态）；
//         开窗/落盘走页面上下文（page.request 与浏览器共享 Cookie，含 admin 会话与 sudo 会话）。
// 注意：**不得轮询 /api/capture/stream** —— 该端点会打开服务端内存缓冲的惰性窗口，
// 本用例的记录会进内存缓冲并被后续 spec 的「页 B 卡片计数」断言看见（跨 spec 串味）。
// 记录是否已入库改由「响应已结算 + 短暂等待」保证（ingest 在响应结算后的微任务里完成，
// 远早于客户端拿到响应；300ms 是数量级的余量）。
const { test, expect, request } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.e2e-credentials.json'), 'utf8'));
const PROXY = `http://127.0.0.1:${creds.listenPort}`;
const { loginAndSudo } = require('../helpers/ui');

let api; // node 侧 request context（打代理产生抓包记录）

test.beforeAll(async () => {
    api = await request.newContext();
});

test.describe.configure({ mode: 'serial' });

// 收尾：停抓包窗口（服务端运行态跨 spec 共享，本用例自开窗必须自停，
// 否则后续 spec 会看到「抓包开启」残留）。用例中途失败时同样兜底。
test.afterEach(async ({ page }) => {
    try {
        await page.request.post('/_admin/api/capture', { data: { enabled: false } });
    } catch (e) { /* 收尾失败不影响用例结论 */ }
});

// 归档 API 读某文件的索引统计（会话级；未收尾文件返回 state=active）
async function archiveStat(page, file) {
    const res = await page.request.get(
        `/_admin/api/capture/archive?file=${encodeURIComponent(file)}&offset=0&limit=1`);
    expect(res.status()).toBe(200);
    return await res.json();
}

// 造数：开窗 → 打一条 200 + 一条 500 的代理请求 → 落盘收尾（记录落在同一文件）
async function seedArchiveFile(page) {
    const capRes = await page.request.post('/_admin/api/capture', { data: { durationMin: 5 } });
    expect(capRes.status()).toBe(200);
    const okRes = await api.post(`${PROXY}/mock/v1/chat`, {
        headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
        data: { model: 'claude-archive-e2e', messages: [] },
    });
    expect(okRes.status()).toBe(200);
    const errRes = await api.post(`${PROXY}/mock/v1/__err`, {
        headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
        data: { model: 'claude-archive-e2e', messages: [] },
    });
    expect(errRes.status()).toBe(500);
    // 响应已结算 → 服务端 ingest 紧随其后（微任务）→ 稍候再落盘，两条记录必在本文件内
    await page.waitForTimeout(300);
    const flushRes = await page.request.post('/_admin/api/capture/flush');
    expect(flushRes.status()).toBe(200);
    const flushed = (await flushRes.json()).flushed;
    expect(flushed && flushed.name).toMatch(/^capture-\d{8}-\d+\.zst$/);
    return flushed;
}

test('归档页：选文件 → 浏览记录 → 筛选 → 搜索 → 详情 → 导出', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedArchiveFile(page);

    // 落盘后的文件：可读、两条记录
    const stat = await archiveStat(page, flushed.name);
    expect(stat.state).toBe('ok');
    expect(stat.totalAll).toBe(2);

    // 第三条请求 → 落在新序号文件（活动文件：盘上未收尾，页面上带「落盘」钮且只给提示）
    const third = await api.post(`${PROXY}/mock/v1/chat`, {
        headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
        data: { model: 'claude-archive-e2e', messages: [] },
    });
    expect(third.status()).toBe(200);
    await page.waitForTimeout(300);

    // --- 归档页 ---
    await page.goto('/_admin/archive');

    // 文件列表：出现 capture-*.zst；活动文件带「落盘」钮
    await expect(page.locator('#archive-files .arc-file-name').first()).toContainText('capture-');
    await expect(page.locator('#archive-files .arc-file', { hasText: flushed.name })).toHaveCount(1);
    await expect(page.locator('#archive-files .arc-flush')).toHaveCount(1);

    // 点活动文件（正在写、未收尾）→ 读不出内容，给「仍在写入」提示而非空列表
    // （点文件名而非行中心：行中心可能落在「落盘」钮上）
    await page.locator('#archive-files .arc-file', { has: page.locator('.arc-flush') })
        .locator('.arc-file-name').click();
    await expect(page.locator('#arc-empty')).toContainText('仍在写入');

    // 点选已落盘文件 → 记录列表出现两条（200 / 500）
    await page.locator('#archive-files .arc-file', { hasText: flushed.name })
        .locator('.arc-file-name').click();
    const rows = page.locator('#archive-entries .jv-line:visible');
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: '/mock/v1/chat' })).toHaveCount(1);
    const errRow = rows.filter({ hasText: '/mock/v1/__err' });
    await expect(errRow).toHaveCount(1);
    await expect(errRow).toContainText('500');

    // 记录数回填（扫过的文件才有条数；未扫显示 —）
    await expect(page.locator('#archive-files .arc-file', { hasText: flushed.name })
        .locator('.arc-file-count')).toHaveText('2');

    // 状态码筛选 500 → 记录列表只剩该条
    await page.locator('#arc-code').fill('500');
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(1);
    await expect(page.locator('#archive-entries .jv-line:visible').first()).toContainText('/mock/v1/__err');

    // 清掉筛选 → 两条回来
    await page.locator('#arc-code').fill('');
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(2);

    // 正文搜索（限响应侧）→ 命中提示 + 命中列表
    await page.locator('#arc-side').selectOption('response');
    await page.locator('#arc-q').fill('mock-500-marker');
    await page.locator('#arc-search').click();
    await expect(page.locator('#archive-hits')).toContainText('共 1 条');
    await expect(page.locator('#archive-hits .arc-hit')).toHaveCount(1);

    // 点命中 → 记录详情（headers 段 + 该条状态/路径）
    await page.locator('#archive-hits .arc-hit').first().click();
    await expect(page.locator('#archive-detail')).toContainText('请求头');
    await expect(page.locator('#archive-detail')).toContainText('500');
    await expect(page.locator('#archive-detail')).toContainText('/mock/v1/__err');

    // 导出单条 → 响应头含 content-disposition（服务端按盘上原文回）
    const dlResp = page.waitForEvent('response', r =>
        r.url().includes('/_admin/api/capture/archive/record') && r.url().includes('download=1'));
    await page.locator('#arc-export').click();
    const exportResp = await dlResp;
    expect(exportResp.status()).toBe(200);
    expect(exportResp.headers()['content-disposition']).toContain('attachment');

    // 活动文件「落盘」→ 该文件收尾后可读（活动标记消失，落盘结果有反馈）
    await page.locator('#archive-files .arc-flush').click();
    await expect(page.locator('#arc-flash')).toContainText('已落盘');
    await expect(page.locator('#archive-files .arc-flush')).toHaveCount(0);
});

// 空态两支（各自不同的文案，不得静默）：未配 CAPTURE_DIR / 目录为空
test('归档页空态：未配 CAPTURE_DIR 与无落盘文件分别给不同提示', async ({ page }) => {
    await loginAndSudo(page, creds);

    // 未配 CAPTURE_DIR → 「服务端未配置 CAPTURE_DIR」+ 配置页链接
    await page.route('**/_admin/api/capture/files', async route => {
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ available: false, files: [] }),
        });
    });
    await page.goto('/_admin/archive');
    await expect(page.locator('#arc-files-empty')).toContainText('服务端未配置 CAPTURE_DIR');
    await expect(page.locator('#arc-files-empty a')).toHaveAttribute('href', '/_admin');

    // 目录为空 → 「暂无落盘抓包文件」（与上一支文案不同）
    await page.unroute('**/_admin/api/capture/files');
    await page.route('**/_admin/api/capture/files', async route => {
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ available: true, files: [] }),
        });
    });
    await page.goto('/_admin/archive');
    await expect(page.locator('#arc-files-empty')).toContainText('暂无落盘抓包文件');
});


// 复审 fix round 1 的五处（各须有明确反馈，不得静默）：
//   ① 空关键词 → 明确文案；② 未提权时搜索 → 给文案、**不弹提权框**（用户没点任何钮）；
//   ③ 文件清单失败 → 回显服务端中文原因；④ 取页失败 → 自动重试自愈（不留「…」死占位）；
//   ⑤ 重新登录后按新清单校验旧选择 → 旧文件已删则丢弃并重选。
test('归档页：空关键词/未提权搜索/清单失败/取页重试/旧选择失效 各有明确反馈', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedArchiveFile(page);

    // ① 空关键词 → 明确文案（不是静默清空命中区）
    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: flushed.name })
        .locator('.arc-file-name').click();
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(2);
    await page.locator('#arc-search').click(); // 关键词为空
    await expect(page.locator('#archive-hits')).toContainText('请输入关键词后搜索');

    // ② 未提权时搜索 → 「需要 sudo 提权」文案，**不弹提权模态**
    //   （抹掉提权态：config 轮询回 sudoActive=false，页面据此禁用搜索钮）
    await page.route('**/_admin/api/config', async route => {
        const resp = await route.fetch();
        const data = await resp.json();
        if (data.admin) data.admin.sudoActive = false;
        await route.fulfill({ response: resp, body: JSON.stringify(data) });
    });
    await expect(page.locator('#arc-search')).toBeDisabled({ timeout: 15_000 }); // 门禁生效
    await page.locator('#arc-q').fill('mock-500-marker');
    await page.waitForTimeout(800); // 等输入防抖触发自动搜索
    await expect(page.locator('#arc-error')).toContainText('搜索需要 sudo 提权');
    await expect(page.locator('#sudo-modal')).toBeHidden(); // 不得弹提权框
    await page.unroute('**/_admin/api/config');

    // ③ 文件清单失败 → 回显服务端中文原因（不只给 HTTP 码）
    await page.route('**/_admin/api/capture/files', async route => {
        await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: '抓包目录读取失败' }),
        });
    });
    await page.reload();
    await expect(page.locator('#arc-files-error')).toContainText('抓包目录读取失败');
    await page.unroute('**/_admin/api/capture/files');

    // ④a 取页失败 → 明确错误文案（一直断 → 重试也失败 → 错误行常驻，不静默）
    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: flushed.name })
        .locator('.arc-file-name').click();
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(2);
    await page.route(/\/_admin\/api\/capture\/archive\?/, route => route.abort('failed'));
    await page.locator('#arc-refresh').click();
    await expect(page.locator('#arc-error')).toContainText('归档记录拉取失败');
    await page.unroute(/\/_admin\/api\/capture\/archive\?/);

    // ④b 取页失败 → 自动重试自愈（断一次 → 重试成功 → 记录行回来，不留死占位）
    let broken = true;
    await page.route(/\/_admin\/api\/capture\/archive\?/, async route => {
        if (broken) { broken = false; await route.abort('failed'); return; }
        await route.continue();
    });
    await page.locator('#arc-refresh').click(); // 重新取页 → 被断一次
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(2, { timeout: 15_000 });
    await page.unroute(/\/_admin\/api\/capture\/archive\?/);

    // ⑤ 重新登录后按新清单校验旧选择 → 旧文件已不在清单则丢弃并重选首个
    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: flushed.name })
        .locator('.arc-file-name').click();
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(2);
    // 清单换掉旧文件 → 恢复路径（重新登录/刷新）须丢弃失效选择，不持着无效选择拉记录
    await page.route('**/_admin/api/capture/files', async route => {
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ available: true, files: [] }),
        });
    });
    await page.locator('#arc-refresh').click();
    await expect(page.locator('#arc-files-empty')).toContainText('暂无落盘抓包文件');
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(0);
    await page.unroute('**/_admin/api/capture/files');
});
