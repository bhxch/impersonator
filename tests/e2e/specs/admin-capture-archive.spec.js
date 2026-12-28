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
    // 失败后不得留「正在扫描该文件…」——扫描没在进行，与错误横幅并列会误导
    await expect(page.locator('#arc-note')).not.toContainText('正在扫描该文件');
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

// Task 17：大 body 独立页（/_admin/capture/body?id=&file=&side=）与 body 段三档 tab。
// 造数：开窗 → 打一条请求 → 落盘收尾（每个用例各落一个文件，互不串味）。
// 注意：本用例**不开抓包页**（抓包页轮询 /api/capture/stream 会把记录塞进服务端内存缓冲，
// 被后续 spec 的「页 B 卡片计数」看见——跨 spec 串味）；归档页不轮询流，安全。

// 造数：一条请求（指定路径与 body）→ 落盘收尾；返回落盘文件名
async function seedOneRecord(page, reqPath, body, opts) {
    const o = opts || {};
    const capRes = await page.request.post('/_admin/api/capture', { data: { durationMin: 5 } });
    expect(capRes.status()).toBe(200);
    const res = await api.post(`${PROXY}${reqPath}`, {
        headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
        data: body,
    });
    expect(res.status()).toBe(o.status || 200);
    await page.waitForTimeout(300); // 响应已结算 → 服务端 ingest 紧随其后 → 稍候再落盘
    const flushRes = await page.request.post('/_admin/api/capture/flush');
    expect(flushRes.status()).toBe(200);
    const flushed = (await flushRes.json()).flushed;
    expect(flushed && flushed.name).toMatch(/^capture-\d{8}-\d+\.zst$/);
    return flushed;
}

// 归档列表取某文件的记录条目（正文按 (file, id) 定位）
async function archiveEntriesOf(page, file) {
    const res = await page.request.get(
        `/_admin/api/capture/archive?file=${encodeURIComponent(file)}&offset=0&limit=50`);
    expect(res.status()).toBe(200);
    return (await res.json()).entries;
}

// 归档页打开某文件的唯一记录详情 → 返回该记录里指定 body 段的定位器
// （secText 用段标题文字，如 '请求体 requestBody' / '响应体 responseBody'）
async function openArchiveSec(page, file, secText) {
    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: file })
        .locator('.arc-file-name').click();
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(1);
    await page.locator('#archive-entries .jv-line:visible').first().click();
    await expect(page.locator('#archive-detail')).toContainText(secText);
    return page.locator('#archive-detail .cap-sec').filter({ hasText: secText });
}

// 大 body 独立页：百万级正文必须虚拟滚动（DOM 行数远小于总行数），且截断要明示。
// 夹具：mock 的 /__big?kb=3072 返回 ~3MB JSON，抓包按 CAPTURE_MAX_BODY(1MB) 截断落盘。
test('大 body 独立页：虚拟滚动渲染且行数远小于总量', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedOneRecord(page, '/mock/v1/__big?kb=3072',
        { model: 'claude-big-e2e', messages: [] });
    const entries = await archiveEntriesOf(page, flushed.name);
    expect(entries.length).toBe(1);
    const rec = entries[0];

    await page.goto(`/_admin/capture/body?id=${rec.id}&file=${encodeURIComponent(flushed.name)}&side=response`);

    // 顶栏：来源（记录 id）+ 体量 + 截断标记（截断必须明示，不静默给半截正文）
    await expect(page.locator('#body-source')).toContainText('#' + rec.id);
    await expect(page.locator('#body-size')).toContainText(/\d/);
    await expect(page.locator('#body-trunc')).toBeVisible();
    await expect(page.locator('#body-error')).toBeHidden();

    // 三档 tab 在位
    await expect(page.locator('.body-tab')).toHaveCount(3);

    // JSON 档：增量扫描 + 虚拟滚动（DOM 行数远小于总量——大 body 不得整段进 DOM）
    await page.locator('.body-tab', { hasText: 'JSON' }).click();
    const jsonPanel = page.locator('.body-tab-panel[data-tab="json"]');
    await expect(jsonPanel.locator('.jv-scroller')).toBeVisible({ timeout: 30_000 });
    const rows = await jsonPanel.locator('.jv-line').count();
    expect(rows).toBeGreaterThan(5);
    expect(rows, '大 body 必须虚拟化：DOM 行数应远小于总行数').toBeLessThan(300);

    // 原文档：按原文换行位置切片（此处正文是 minified 单行 → 只有一行，也不整段进 DOM）
    await page.locator('.body-tab', { hasText: '原文' }).click();
    const rawPanel = page.locator('.body-tab-panel[data-tab="raw"]');
    await expect(rawPanel.locator('.jv-scroller')).toBeVisible({ timeout: 30_000 });
    expect(await rawPanel.locator('.jv-line').count()).toBeLessThan(300);
});

// 大 body 独立页的定位失败态：缺参数与找不到记录都要给明确文案（不得静默空页）
test('大 body 独立页：缺参数与找不到记录都给出明确文案', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 无 id → 空态文案（不是白屏）
    await page.goto('/_admin/capture/body');
    await expect(page.locator('#body-empty')).toContainText('缺少定位参数');
    await expect(page.locator('#body-error')).toBeHidden();
    // id 指向不存在的记录 → 错误文案（说清为什么找不到、去哪找）
    await page.goto('/_admin/capture/body?id=999999&side=response');
    await expect(page.locator('#body-error')).toContainText('请到归档页按文件名查找');
    await expect(page.locator('#body-empty')).toBeHidden();
});

// 中等体量 body（~150KB 紧凑 JSON）：通用 JSON 档必须有**行数护栏**——字节达标但 pretty
// 后上万行时，逐行建 span 会造出近十万 DOM 节点（展开秒级）。断言走虚拟滚动：
// DOM 行数 < 300，且占位高度体现总行数（远超可视窗）。
test('中等体量 body：JSON 档落虚拟滚动（行数护栏生效，不建十万节点）', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 紧凑 JSON：~150KB 字节，pretty 后约十万行（远超 CAP_INLINE_LINES=2000）
    const mid = '{"model":"claude-mid-e2e","items":['
        + Array.from({ length: 25000 }, (_, i) => i).join(',') + ']}';
    expect(mid.length).toBeGreaterThan(100 * 1024);
    expect(mid.length).toBeLessThan(256 * 1024); // 仍在「字节门槛」以内 → 只能靠行数护栏拦住
    const flushed = await seedOneRecord(page, '/mock/v1/chat', mid);
    const entries = await archiveEntriesOf(page, flushed.name);
    expect(entries.length).toBe(1);

    await page.goto(`/_admin/capture/body?id=${entries[0].id}&file=${encodeURIComponent(flushed.name)}&side=request`);

    const jsonPanel = page.locator('.body-tab-panel[data-tab="json"]');
    await expect(jsonPanel.locator('.jv-scroller')).toBeVisible({ timeout: 30_000 });
    const domRows = await jsonPanel.locator('.jv-line').count();
    expect(domRows, '中等体量 body 也必须虚拟化：DOM 行数应远小于总行数').toBeLessThan(300);
    const spacerH = await jsonPanel.locator('.jv-spacer').evaluate(el => el.clientHeight || el.offsetHeight);
    expect(spacerH, '占位高度应体现总行数（远超可视窗）').toBeGreaterThan(2000 * 20);
});

// 大 body 独立页顶部的扫描进度（spec §7.8「页面顶部显示"扫描中(已扫 N%)"进度」）：
// JSON 档的增量扫描是后台分片推进的 → 进度可见（不是一次同步扫完、进度来不及显示）。
// 进度只闪一瞬，必须靠 MutationObserver 抓中间态；扫描完成后提示收起。
test('大 body 独立页：顶部显示扫描中(已扫 N%)，扫完收起', async ({ page }) => {
    await loginAndSudo(page, creds);
    const mid = '{"model":"claude-scanprog-e2e","items":['
        + Array.from({ length: 25000 }, (_, i) => i).join(',') + ']}';
    const flushed = await seedOneRecord(page, '/mock/v1/chat', mid);
    const entries = await archiveEntriesOf(page, flushed.name);
    expect(entries.length).toBe(1);

    await page.goto(`/_admin/capture/body?id=${entries[0].id}&file=${encodeURIComponent(flushed.name)}&side=request`);
    // 进度文本变化快：在**页面内**记录每次变化（跨进程回调会丢中间态）
    await page.evaluate(() => {
        window.__prog = [];
        const el = document.getElementById('body-progress');
        new MutationObserver(() => { window.__prog.push(el.textContent); })
            .observe(el, { childList: true, characterData: true, subtree: true });
    });

    await page.locator('.body-tab', { hasText: 'JSON' }).click();
    // 页面顶部出现扫描进度（spec §7.8：页面顶部显示"扫描中(已扫 N%)"）
    await expect(page.locator('#body-progress')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#body-progress')).toHaveText(/已扫 \d+%/);
    // 扫完全文后收尾为「扫描完成（已扫 100%）」（不是直接消失——"扫完了"本身是结果信息）
    await expect(page.locator('#body-progress')).toHaveText(/扫描完成（已扫 100%）/);
    // 扫完后 JSON 档内不再残留「扫描中」提示
    await expect(page.locator('.body-tab-panel[data-tab="json"]')).not.toContainText('扫描中');
    // 期间出现过的进度文案都应是「已扫 N%」形态（扫得慢时能抓到多档百分比）
    const seen = await page.evaluate(() => window.__prog || []);
    for (const t of seen) expect(t).toMatch(/^$|已扫 \d+%/);
});

// 族选择器（主路径）：大多数真实 body 认不出族（无 system/tools 等强特征）→ 落到
// 「无法自动识别协议族，请手动选择」+ 族选择器。选定后按该族解析器重渲染，
// 并把选中的族写回 URL（刷新/分享不丢）。
test('族选择器：认不出族时给手动选择器，选定后重渲染并写回 URL', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 结构判据认不出族：顶层无 system/thinking/stop_sequences，messages 里也没有 system 角色
    const body = { model: 'claude-hl', messages: [{ role: 'user', content: 'hi' }] };
    const flushed = await seedOneRecord(page, '/mock/v1/chat', body);
    const entries = await archiveEntriesOf(page, flushed.name);
    expect(entries.length).toBe(1);

    await page.goto(`/_admin/capture/body?id=${entries[0].id}&file=${encodeURIComponent(flushed.name)}&side=request`);

    // 认不出族 → 默认落在 JSON 档；点「结构化」给出手动选择器（不隐藏该档）
    await page.locator('.body-tab', { hasText: '结构化' }).click();
    await expect(page.locator('.body-tab-panel[data-tab="structured"]')).toContainText('无法自动识别协议族，请手动选择');
    const sel = page.locator('.body-tab-panel[data-tab="structured"] .fam-family-select');
    await expect(sel).toBeVisible();

    // 选 Anthropic → 按该族解析器重渲染（族专用时间线出现，内容正确）
    await sel.selectOption('anthropic');
    const struct = page.locator('.body-tab-panel[data-tab="structured"]');
    await expect(struct.locator('.fam-timeline')).toBeVisible();
    await expect(struct.locator('.fam-role-user')).toBeVisible();
    await expect(struct.locator('.fam-timeline')).toContainText('hi');

    // 选中的族写回 URL（刷新/分享不丢）
    await expect(page).toHaveURL(/family=anthropic/);
});

// ?family= 参数被采纳：直链进来就落在结构化档（不必先点选择器）
test('?family= 参数被采纳：直链落在结构化档', async ({ page }) => {
    await loginAndSudo(page, creds);
    const body = { model: 'claude-hl', messages: [{ role: 'user', content: 'hi' }] };
    const flushed = await seedOneRecord(page, '/mock/v1/chat', body);
    const entries = await archiveEntriesOf(page, flushed.name);
    expect(entries.length).toBe(1);

    await page.goto(`/_admin/capture/body?id=${entries[0].id}&file=${encodeURIComponent(flushed.name)}&side=request&family=anthropic`);

    // 默认档 = 结构化（有手动指定的族）→ 时间线直接出现
    const struct = page.locator('.body-tab-panel[data-tab="structured"]');
    await expect(struct.locator('.fam-timeline')).toBeVisible();
    await expect(struct.locator('.fam-role-user')).toBeVisible();
    await expect(page.locator('.body-tab', { hasText: '结构化' })).toHaveClass(/is-active/);
});

// body 段三档 tab：结构化 | JSON | 原文
// 抓一条 Anthropic 形态请求（/mock/anthropic 端点：入站 protocol=anthropic-compat → 必是
// Anthropic 形态），展开记录详情 → 断言三档 tab 在位；默认「结构化」给族专用时间线，
// 「JSON」给 pretty 形态，「原文」给未 pretty 的原始字节（逐字节等于发出的 body）。
test('body 段三档 tab：结构化 / JSON / 原文', async ({ page }) => {
    await loginAndSudo(page, creds);
    const body = {
        model: 'claude-anthropic-e2e',
        max_tokens: 64,
        system: '你是助手',
        messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    };
    const flushed = await seedOneRecord(page, '/mock/anthropic/v1/messages', body);

    const reqSec = await openArchiveSec(page, flushed.name, '请求体 requestBody');

    // 三档 tab 在位
    await expect(reqSec.locator('.body-tab')).toHaveCount(3);
    await expect(reqSec.locator('.body-tab', { hasText: '结构化' })).toBeVisible();
    await expect(reqSec.locator('.body-tab', { hasText: 'JSON' })).toBeVisible();
    await expect(reqSec.locator('.body-tab', { hasText: '原文' })).toBeVisible();

    // 默认停在「结构化」：族专用时间线（system 侧块 + user 消息卡）
    await expect(reqSec.locator('.fam-timeline')).toBeVisible();
    await expect(reqSec.locator('.fam-role-system')).toBeVisible();
    await expect(reqSec.locator('.fam-role-user')).toBeVisible();
    await expect(reqSec.locator('.fam-timeline')).toContainText('你好');

    // 「JSON」档：pretty 形态（带换行缩进，语义与原文等值）
    await reqSec.locator('.body-tab', { hasText: 'JSON' }).click();
    const jsonText = await reqSec.locator('.cap-pre').textContent();
    expect(jsonText).toContain('\n');
    expect(JSON.parse(jsonText)).toEqual(body);

    // 「原文」档：未 pretty 的原始字节（逐字节等于发出的 body）
    await reqSec.locator('.body-tab', { hasText: '原文' }).click();
    const rawText = await reqSec.locator('.fam-raw').textContent();
    expect(rawText).toBe(JSON.stringify(body));
});

// ---------------------------------------------------------------------------
// Task 18：SSE 真形态（Anthropic 事件流）→ 响应体三档 tab 的语义 + 组装告警的明示渲染。
// 造数：mock 的 /mock/v1/sse-anthropic（Anthropic 形态事件流：族认得出、组装得出规范对象）
//       与 /mock/v1/sse-warn（同形态 + 一个组装器不认的事件 → "未纳入组装"告警）。
// 注意：**不开抓包页**（抓包页轮询 /api/capture/stream 会打开服务端内存缓冲的惰性窗口，
// 记录进缓冲后会被后续 spec 的卡片计数断言看见——跨 spec 串味）；归档页不轮询流，安全。

// SSE 响应体：结构化档给族专用时间线（Anthropic）+ usage 摘要徽标
test('SSE 响应：结构化 tab 显示族专用时间线与 usage', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedOneRecord(page, '/mock/v1/sse-anthropic',
        { model: 'claude-sse-e2e', messages: [] });
    const sec = await openArchiveSec(page, flushed.name, '响应体 responseBody');

    // 响应体是 SSE → 三档 tab 在位；组装成功 → 默认落在「结构化」档
    await expect(sec.locator('.body-tab')).toHaveCount(3);
    await expect(sec.locator('.body-tab', { hasText: '结构化' })).toHaveClass(/is-active/);

    // 族专用时间线：认出的族 + assistant 消息卡 + 正文段
    await expect(sec.locator('.fam-timeline')).toBeVisible();
    await expect(sec.locator('.fam-timeline')).toContainText('Anthropic Messages');
    await expect(sec.locator('.fam-role-assistant')).toBeVisible();
    await expect(sec.locator('.fam-seg-text')).toContainText('预置SSE');

    // usage 摘要徽标：输入 10 → 输出 5（组装自 message_start/message_delta 的 usage）
    await expect(sec.locator('.fam-summary')).toContainText('Token：10 → 5');
    // 未截断的流不得出现"基于截断的流组装"警示（否则警示成了噪音）
    await expect(sec.locator('.fam-notice').filter({ hasText: '基于截断的流组装' })).toHaveCount(0);
});

// SSE 响应体三档语义：结构化=族时间线 / JSON=组装结果 / 原文=原始事件流
test('SSE 响应：三档语义（结构化=族时间线 / JSON=组装结果 / 原文=原始事件流）', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedOneRecord(page, '/mock/v1/sse-anthropic',
        { model: 'claude-sse-e2e', messages: [] });
    const sec = await openArchiveSec(page, flushed.name, '响应体 responseBody');

    // 结构化档：族时间线（正文进消息卡，不是原始事件流）
    await expect(sec.locator('.fam-timeline')).toBeVisible();
    await expect(sec.locator('.fam-seg-text')).toContainText('预置SSE');
    await expect(sec.locator('.fam-timeline')).not.toContainText('event: message_start');

    // JSON 档：组装结果（与官方 SDK 收到的非流式响应同构），并标注事件数
    await sec.locator('.body-tab', { hasText: 'JSON' }).click();
    await expect(sec.locator('.body-tab-note')).toContainText('由 7 个事件组装');
    const assembled = JSON.parse(await sec.locator('.cap-pre').textContent());
    // 逐字段钉住：真形态的 message 字段与仓库自己的发射端（src/converter.js）同构
    expect(assembled).toMatchObject({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: '预置SSE' }],
        usage: { input_tokens: 10, output_tokens: 5 },
        stop_reason: 'end_turn',
        stop_sequence: null,
    });
    // 组装结果里不该残留原始事件流的事件名
    expect(JSON.stringify(assembled)).not.toContain('content_block_delta');

    // 原文档：原始事件流（未经组装的 SSE 字节）
    await sec.locator('.body-tab', { hasText: '原文' }).click();
    const rawText = await sec.locator('.fam-raw').textContent();
    expect(rawText).toContain('event: message_start');
    expect(rawText).toContain('event: content_block_delta');
    expect(rawText).toContain('event: message_stop');
    // 正文在流里是分片下发的（增量），拼接后逐字节等于原文
    const pieces = [...rawText.matchAll(/"text":"([^"]*)"/g)].map(m => m[1]);
    expect(pieces.join('')).toBe('预置SSE');
});

// SSE 组装告警：组装器不认的事件不得静默丢弃，页面上要明示"未纳入组装"；
// 且不认的事件之后**仍继续组装**后续事件（未知事件在流中段，其后还有 message_delta/message_stop）
test('SSE 组装告警：未纳入组装的事件在页面上明示，且后续事件仍被组装', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedOneRecord(page, '/mock/v1/sse-warn',
        { model: 'claude-sse-e2e', messages: [] });
    const sec = await openArchiveSec(page, flushed.name, '响应体 responseBody');

    // 族仍认得出（Anthropic），时间线照常渲染
    await expect(sec.locator('.fam-timeline')).toBeVisible();
    await expect(sec.locator('.fam-seg-text')).toContainText('预置SSE');

    // 未知事件被登记为告警（"第 N 个事件（mystery_event）未纳入组装"）
    await expect(sec.locator('.fam-notice')).toContainText('事件流告警');
    await expect(sec.locator('.fam-notice')).toContainText('mystery_event');
    await expect(sec.locator('.fam-notice')).toContainText('未纳入组装');

    // 不认的事件之后仍继续组装：其后的 message_delta（结束原因 + usage）照样进结果
    await expect(sec.locator('.fam-summary')).toContainText('结束原因：end_turn');
    await expect(sec.locator('.fam-summary')).toContainText('Token：10 → 5');

    // 原文档里该事件也在（组装只登记告警，不丢事件）
    await sec.locator('.body-tab', { hasText: '原文' }).click();
    expect(await sec.locator('.fam-raw').textContent()).toContain('event: mystery_event');
});

// SSE 组装纯函数：page.evaluate 直调浏览器全局（节点同源的共享模块）
// 注意：本用例**不登录**——未登录时抓包页不启流轮询（config 401 → 停表），
// 不会打开服务端内存缓冲的惰性窗口，记录不会被后续 spec 的卡片计数断言看见。
test('SSE 组装纯函数：page.evaluate 直调浏览器全局', async ({ page }) => {
    await page.goto('/_admin/capture');
    const out = await page.evaluate(() => {
        const r = window.ViewerSse.assembleSse(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"m","model":"c","content":[]}}\n\n' +
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
            {});
        const ir = window.ViewerFamilies.parseResponseFamily('anthropic', r.result);
        return {
            family: r.family,
            text: r.result && r.result.content[0].text,
            irFamily: ir.family,
            irRole: ir.blocks && ir.blocks[0] && ir.blocks[0].role,
            irText: ir.blocks && ir.blocks[0] && ir.blocks[0].segments
                && ir.blocks[0].segments[0] && ir.blocks[0].segments[0].text,
        };
    });
    expect(out.family).toBe('anthropic');
    expect(out.text).toBe('hi');
    // 组装结果再喂响应侧族解析器 → 与请求侧同构的 IR（族视图的数据源）
    expect(out.irFamily).toBe('anthropic');
    expect(out.irRole).toBe('assistant');
    expect(out.irText).toBe('hi');
});

// 截断流的可信度必须标注（spec §7.6 + 反目标「组装结果与官方 SDK 不一致」视为失败）：
// SSE 响应体被 CAPTURE_MAX_BODY 截断后，组装结果"看起来完整"但缺尾（usage / stop_reason /
// 末尾 delta）→ 组装视图必须给警示条；未截断的流不得出现这条警示（否则警示成了噪音）。
test('SSE 截断流:组装视图顶部给「基于截断的流组装」警示条(未截断时不给)', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 截断夹具：上游发 ~1.1MB 的 Anthropic 形态事件流 → 抓包按 CAPTURE_MAX_BODY(1MB) 截断
    const flushed = await seedOneRecord(page, '/mock/v1/__sse-big?kb=1100',
        { model: 'claude-sse-trunc', messages: [] });
    const sec = await openArchiveSec(page, flushed.name, '响应体 responseBody');
    // 截断标记在位（说明正文确实被截断 → 组装结果不可全信）
    await expect(sec).toContainText('已截断', { timeout: 30_000 });
    // 警示条：组装视图里给，且文案点明尾部可能缺失
    const notice = sec.locator('.fam-notice').filter({ hasText: '基于截断的流组装' });
    await expect(notice).toHaveCount(1, { timeout: 30_000 });
    await expect(notice).toContainText('usage / stop_reason 可能不全');
});

// 归档页首扫期间必须有加载态（spec §7.9「扫描中 → 加载态 + 耗时」）：大文件首扫要数秒，
// 这段时间右栏不得静默空白（用户会以为页面坏了）。
test('归档页:首扫期间给「正在扫描该文件…」加载态', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedArchiveFile(page);
    await page.goto('/_admin/archive');

    // 按住首扫请求 → 加载态必须可见
    let release;
    const gate = new Promise((r) => { release = r; });
    await page.route(/\/_admin\/api\/capture\/archive\?/, async (route) => {
        await gate;
        await route.continue();
    });
    await page.locator('#archive-files .arc-file', { hasText: flushed.name })
        .locator('.arc-file-name').click();
    await expect(page.locator('#arc-empty')).toContainText('正在扫描该文件');

    // 放行 → 加载态让位给真实记录列表
    release();
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(2, { timeout: 15_000 });
    await expect(page.locator('#arc-empty')).toBeHidden();
    await page.unroute(/\/_admin\/api\/capture\/archive\?/);
});

// 大 body 独立页的「← 返回」按**来源页**回跳（spec §7.8「用 document.referrer 或显式参数
// from」）：管理台响应带 Referrer-Policy: no-referrer → document.referrer 恒空 →
// 「在新页面查看」链接必须带上 from=archive，返回链接据此回到归档页（并带上文件定位）。
test('大 body 独立页:从归档页进入时「← 返回」回归档页(带文件定位)', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedOneRecord(page, '/mock/v1/__big?kb=3072',
        { model: 'claude-big-e2e', messages: [] });
    const sec = await openArchiveSec(page, flushed.name, '响应体 responseBody');
    // 归档页的「在新页面查看」链接带 from=archive
    const link = sec.locator('a', { hasText: '在新页面查看' }).first();
    await expect(link).toHaveAttribute('href', /from=archive/);
    const href = await link.getAttribute('href');

    // 打开大 body 页 → 「← 返回」指向归档页（带 file 定位，落回同一个文件）
    await page.goto(href);
    await expect(page.locator('#body-back')).toHaveAttribute('href', '/_admin/archive?file=' + flushed.name);
});

// 大 body 独立页的大正文二次确认（spec §7.8「body 超 64MB 时先弹确认」）：
// 取全文会把整份正文读成一个 JS 字符串（UTF-16 约两倍字节数）→ 体积大时先问一句。
// 用例把服务端给的真实字节数改成 70MB（X-Capture-Bytes）来触发这条路径。
test('大 body 独立页:超 64MB 二次确认(取消不加载正文 / 确认照常加载)', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedOneRecord(page, '/mock/v1/__big?kb=3072',
        { model: 'claude-big-e2e', messages: [] });
    const entries = await archiveEntriesOf(page, flushed.name);
    const rec = entries[0];
    await page.route('**/_admin/api/capture/body?*', async (route) => {
        const resp = await route.fetch();
        const headers = Object.assign({}, resp.headers());
        headers['x-capture-bytes'] = String(70 * 1024 * 1024);
        await route.fulfill({ response: resp, headers });
    });

    // ① 取消 → 二次确认出现，正文不加载（明确文案，不静默空白）
    // 确认层用台内通用 confirmDialog 模态（不用原生 window.confirm：阻塞 JS 线程）
    await page.goto(`/_admin/capture/body?id=${rec.id}&file=${encodeURIComponent(flushed.name)}&side=response`);
    await expect(page.locator('#confirm-modal')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#confirm-body')).toContainText('体积较大');
    await page.locator('#confirm-cancel').click();
    await expect(page.locator('#body-empty')).toContainText('已取消加载');
    await expect(page.locator('.body-tab')).toHaveCount(0);

    // ② 确认 → 正文照常加载
    await page.goto(`/_admin/capture/body?id=${rec.id}&file=${encodeURIComponent(flushed.name)}&side=response`);
    await expect(page.locator('#confirm-modal')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('#confirm-body')).toContainText('体积较大');
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.body-tab')).toHaveCount(3);
    await expect(page.locator('#body-empty')).toBeHidden();
});

// 族解析器内部抛错时，结构化档必须降级为可见告警（不得整块空白、不得只进控制台）：
// families.js 对未知族是"内部处理"的，但对畸形正文仍可能抛——IR 的 notices 覆盖不到这一路。
test('族解析器抛错:结构化档给明确告警(不空白、不吞异常)', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedOneRecord(page, '/mock/anthropic/v1/messages', {
        model: 'claude-parse-boom', max_tokens: 64, system: 's',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e && e.message)));

    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: flushed.name })
        .locator('.arc-file-name').click();
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(1);
    // 让族解析器抛错（模拟解析器内部异常）
    await page.evaluate(() => {
        window.ViewerFamilies.parseRequestFamily = function () { throw new Error('模拟解析器内部异常'); };
    });
    await page.locator('#archive-entries .jv-line:visible').first().click();

    const sec = page.locator('#archive-detail .cap-sec').filter({ hasText: '请求体 requestBody' });
    await expect(sec.locator('.fam-notice')).toContainText('解析失败', { timeout: 15_000 });
    await expect(sec.locator('.fam-notice')).toContainText('模拟解析器内部异常');
    expect(errs, '解析失败不得冒泡成未捕获异常').toEqual([]);
});

// SSE 结构化分支的族解析抛错：必须与已修的非 SSE 分支同口径——给可见告警，
// 不得整块空白、不得让异常冒泡（回退修复后精确红在告警断言上）。
test('SSE 族解析器抛错:结构化档给明确告警(不空白、不吞异常)', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedOneRecord(page, '/mock/v1/sse-anthropic',
        { model: 'claude-sse-boom', messages: [] });
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e && e.message)));

    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: flushed.name })
        .locator('.arc-file-name').click();
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(1);
    // 让响应侧族解析器抛错（SSE 分支走的就是 parseResponseFamily）
    await page.evaluate(() => {
        window.ViewerFamilies.parseResponseFamily = function () { throw new Error('模拟SSE解析器内部异常'); };
    });
    await page.locator('#archive-entries .jv-line:visible').first().click();

    const sec = page.locator('#archive-detail .cap-sec').filter({ hasText: '响应体 responseBody' });
    await expect(sec.locator('.fam-notice')).toContainText('解析失败', { timeout: 15_000 });
    await expect(sec.locator('.fam-notice')).toContainText('模拟SSE解析器内部异常');
    expect(errs, '解析失败不得冒泡成未捕获异常').toEqual([]);
});

// 块数护栏溢出（spec §7.5「结构化 tab 另设块数护栏」）：消息块 ≤ 500、段 ≤ 5000，
// 超出只渲染前 N 条并提示 + 给"在新页面查看"按钮（否则一个 5000 条消息的请求会建出
// 上万个 DOM 节点，用户还只能对着半截内容发呆）。
// 断言：溢出提示可见 + 入口按钮在 + 入口指向该记录的大 body 独立页。
test('块数护栏溢出:提示带"在新页面查看"入口(指向该记录的大 body 页)', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 600 条消息 → 块数护栏触发（>500）
    const msgs = Array.from({ length: 600 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user', content: 'hi' + i,
    }));
    const flushed = await seedOneRecord(page, '/mock/v1/chat', {
        model: 'claude-blockoverflow', messages: msgs,
    });
    const entries = await archiveEntriesOf(page, flushed.name);
    expect(entries.length).toBe(1);

    await page.goto(`/_admin/capture/body?id=${entries[0].id}&file=${encodeURIComponent(flushed.name)}&side=request`);
    // 结构化档默认不激活（JSON 档是默认档）→ 点它才渲染
    await page.locator('.body-tab', { hasText: '结构化' }).click();
    const struct = page.locator('.body-tab-panel[data-tab="structured"]');
    // 这份 body 无 system/tools/thinking → 结构判据认不出族（"不猜"原则）→ 手动选 Anthropic
    await struct.locator('.fam-family-select').waitFor({ timeout: 30_000 });
    await struct.locator('.fam-family-select').selectOption('anthropic');
    await struct.locator('.fam-timeline').waitFor({ timeout: 30_000 });

    // 溢出提示可见
    await expect(struct.locator('.fam-notice').filter({ hasText: '消息块超过' })).toBeVisible();
    // 只渲染前 500 块（护栏真的限住了 DOM 量）
    expect(await struct.locator('.fam-block').count()).toBeLessThanOrEqual(500);
    // 「看全量」入口在（本页即大 body 独立页 → 给「在 JSON tab 查看全部」按钮：
    // 该档是虚拟滚动，看得到全部行）
    const entryBtn = struct.locator('button').filter({ hasText: '在 JSON tab 查看全部' });
    await expect(entryBtn).toBeVisible();
    // 点了它切到 JSON 档，且能看到全部 600 条消息对应的内容（不被 500 块护栏截断）
    await entryBtn.click();
    await expect(page.locator('.body-tab-panel[data-tab="json"]')).toBeVisible();

    // 抓包页/归档页的详情段（能定位到记录）→ 入口是「新页面」链接，指向该记录的大 body 页
    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: flushed.name })
        .locator('.arc-file-name').click();
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(1);
    await page.locator('#archive-entries .jv-line:visible').first().click();
    const reqSec = page.locator('#archive-detail .cap-sec').filter({ hasText: '请求体 requestBody' });
    await reqSec.locator('.body-tab', { hasText: '结构化' }).click();
    const struct2 = reqSec.locator('.body-tab-panel[data-tab="structured"]');
    await struct2.locator('.fam-family-select').waitFor({ timeout: 30_000 });
    await struct2.locator('.fam-family-select').selectOption('anthropic');
    await struct2.locator('.fam-timeline').waitFor({ timeout: 30_000 });
    const npLink = struct2.locator('a').filter({ hasText: '在新页面查看' });
    await expect(npLink).toBeVisible();
    const href = await npLink.getAttribute('href');
    expect(href, '入口应指向该记录的大 body 独立页').toContain('/_admin/capture/body');
    expect(href).toContain('id=' + entries[0].id);
    expect(href).toContain('side=request');
});

// 大 body 独立页的族识别须用**权威协议信号**（spec §7.12.4）：典型 Anthropic 请求体
// （无 system/tools/thinking）结构判据返回 null → 每次都要手动选族。
// 服务端按记录的 endpoint/backend 查当前配置，把协议放在响应头里，前端据此定族。
test('大 body 页:权威协议信号定族(典型 Anthropic 请求体无需手动选)', async ({ page }) => {
    await loginAndSudo(page, creds);
    // anthropic-compat 端点 + 典型 Anthropic 请求体（无 system/tools/thinking）
    const flushed = await seedOneRecord(page, '/mock/anthropic/v1/messages', {
        model: 'claude-nosignal', max_tokens: 64,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });
    const entries = await archiveEntriesOf(page, flushed.name);
    expect(entries.length).toBe(1);

    await page.goto(`/_admin/capture/body?id=${entries[0].id}&file=${encodeURIComponent(flushed.name)}&side=request`);
    const struct = page.locator('.body-tab-panel[data-tab="structured"]');
    // 直接按 Anthropic 族渲染出时间线——没有手动选族器（认不出族才会给）
    await struct.locator('.fam-timeline').waitFor({ timeout: 30_000 });
    await expect(struct.locator('.fam-seg-label')).toContainText('Anthropic');
    await expect(struct.locator('.fam-family-select')).toHaveCount(0);
});

// 筛选 + 分页的组合口径：total = 筛选后命中总数（不是当页条数），
// entries = 当页条目。服务端改成"计数与取页一次扫完"（不复制整份 entries）后，
// 这两个值必须仍是筛选口径，不能退化成"当页条数"或"未筛选总数"。
test('归档筛选 + 分页:total 是筛选后总数,entries 是当页条目', async ({ page }) => {
    await loginAndSudo(page, creds);
    const flushed = await seedArchiveFile(page);   // 两条记录：200 与 500

    const q = async (qs) => {
        const res = await page.request.get(
            `/_admin/api/capture/archive?file=${encodeURIComponent(flushed.name)}${qs}`);
        expect(res.status()).toBe(200);
        return await res.json();
    };

    // 不筛选：total=2，取 1 条 → 当页 1 条
    const all = await q('&offset=0&limit=1');
    expect(all.total).toBe(2, 'total 须是筛选后命中总数');
    expect(all.totalAll).toBe(2);
    expect(all.entries.length).toBe(1, 'entries 须是当页条目');
    expect(all.offset).toBe(0);

    // 按状态码筛选（500）：total=1，取 1 条 → 当页 1 条
    const filtered = await q('&status=500&offset=0&limit=1');
    expect(filtered.total).toBe(1, 'total 须是筛选后的命中数');
    expect(filtered.entries.length).toBe(1);
    expect(filtered.entries[0].status).toBe(500, '当页条目须是筛选命中的那条');

    // 筛选后取第二页（offset=1）：当页为空（只有 1 条命中）
    const page2 = await q('&status=500&offset=1&limit=1');
    expect(page2.total).toBe(1);
    expect(page2.entries.length).toBe(0, '超出命中数的页应为空');
});

// ---------------------------------------------------------------------------
// 遗留项 A5-②：SSE「认不出协议族」的降级路径。
// 族识别只看**事件结构**（src/viewer/sse-assemble.js 的 detectFamily：认 Anthropic 靠事件名、
// 认 Chat 靠 choices、认 Responses 靠 response.* 前缀）——三者都不沾 → assembleSse 返回
// { ok:false, reason:'unknown-family' } → 结构化档降级为**事件列表**
// （不是空白页，也不是族解析器崩了）。
// 挡住的是哪类回归：
//   ① 降级分支被改坏 → 结构化档空白，用户只看到「什么都没有」（最常见的坏法）；
//   ② 组装/族识别内部抛错且未被接住 → 异常冒泡，整块渲染中断；
//   ③ 降级时硬套某一族 → 给出与真实协议不符的结构化视图（比空白更危险：看错协议）。
// 造数：mock 的 /mock/v1/sse —— 通用 SSE（data: {chunk,n} ×3 + data: [DONE]），
//   不含任何族特征（无 Anthropic 事件名、无 choices、无 response.* ）→ 必然认不出族。

test('SSE 认不出协议族：结构化档降级为事件列表（不空白、不吞异常）', async ({ page }) => {
    // 未捕获异常收集：降级路径不得把异常抛到页面外（抛了就等于整块渲染中断）
    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push(String(e && e.message ? e.message : e)));
    await loginAndSudo(page, creds);
    const flushed = await seedOneRecord(page, '/mock/v1/sse',
        { model: 'claude-sse-unknown', messages: [] });
    const sec = await openArchiveSec(page, flushed.name, '响应体 responseBody');

    // 认不出族 → 默认落在 JSON 档（同一条降级逻辑的另一路，不得静默空白）
    await expect(sec.locator('.body-tab-panel[data-tab="json"]'))
        .toContainText('事件流组装失败，JSON 档不可用：认不出协议族');

    // 结构化档：降级为事件列表 + 明确原因
    await sec.locator('.body-tab', { hasText: '结构化' }).click();
    const struct = sec.locator('.body-tab-panel[data-tab="structured"]');
    await expect(struct.locator('.fam-notice')).toContainText('事件流无法组装为结构化视图：认不出协议族');
    // 事件列表在位且**有可见内容**（不是空盒）：4 个事件（3 条 data + 1 条 [DONE]）
    await expect(struct.locator('.fam-events')).toBeVisible();
    await expect(struct.locator('.fam-events .fam-seg-label')).toContainText('事件序列（4 个）');
    await expect(struct.locator('.fam-event')).toHaveCount(4);
    await expect(struct.locator('.fam-event-name').first()).toHaveText(/\S/);
    await expect(struct.locator('.fam-event-name').last()).toHaveText(/\S/);
    // 认不出族不得硬套某一族：不该出现族时间线
    await expect(struct.locator('.fam-timeline')).toHaveCount(0);
    // 降级路径不得抛未捕获异常
    expect(pageErrors, 'SSE 降级路径不得冒泡未捕获异常').toEqual([]);
});

// 事件名的可见性：通用 SSE 没有 event 名，事件列表只能给回退名。
// 这里用 route 拦截正文接口，塞一条**有事件名但仍无族特征**的流
// （event: mystery_* ；data 里既无 Anthropic 事件名、也无 choices、也无 response.* 前缀）
// → 认不出族，但事件名必须逐条可见（事件列表不是「无名事件堆」）。
test('SSE 认不出协议族：事件列表逐条给出事件名（route 拦截正文接口造命名事件流）', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push(String(e && e.message ? e.message : e)));
    await loginAndSudo(page, creds);
    const sseBody = [
        'event: mystery_alpha',
        'data: {"step": 1}',
        '',
        'event: mystery_beta',
        'data: {"step": 2}',
        '',
    ].join('\n');
    await page.route('**/_admin/api/capture/body*', route => route.fulfill({
        status: 200,
        contentType: 'text/event-stream; charset=utf-8',
        headers: { 'X-Capture-Bytes': String(Buffer.byteLength(sseBody, 'utf8')) },
        body: sseBody,
    }));

    await page.goto('/_admin/capture/body?id=1&file=capture-20260101-001.zst&side=response');
    await expect(page.locator('.body-tab')).toHaveCount(3);
    await page.locator('.body-tab', { hasText: '结构化' }).click();

    const struct = page.locator('.body-tab-panel[data-tab="structured"]');
    await expect(struct.locator('.fam-notice')).toContainText('认不出协议族');
    await expect(struct.locator('.fam-events')).toBeVisible();
    await expect(struct.locator('.fam-event')).toHaveCount(2);
    await expect(struct.locator('.fam-event-name').nth(0)).toHaveText('mystery_alpha');
    await expect(struct.locator('.fam-event-name').nth(1)).toHaveText('mystery_beta');
    await expect(struct.locator('.fam-timeline')).toHaveCount(0);
    expect(pageErrors, 'SSE 降级路径不得冒泡未捕获异常').toEqual([]);
});

// ---------------------------------------------------------------------------
// 遗留项 A5：归档页的筛选 / 文件状态 / 分页 / 门禁护栏（此前无 e2e 覆盖，回归会静默）。
//
// 造数分两类，各有理由：
//   ① 自造归档文件（往抓包目录直写 zstd 压缩的 JSON 行）——用于需要**精确控制记录
//      内容 / 时间戳 / 条数**的场景（时间范围筛选、>200 行分页、unreadable 态）。
//      抓包目录路径由 start-impersonator.js 写进 .e2e-credentials.json 的 captureDir。
//   ② 真打代理造抓包记录——用于**截断标记**：截断是抓包时按 CAPTURE_MAX_BODY 发生的
//      行为，伪造记录绕过了它就等于没测。
//
// 记录字段集与 src/impersonator.js 落盘的记录同形（扫描器按字段名取元数据，
// 少字段的整行 parse 回落路径也能吃下，但字段齐备才能走快路径、语义才对得上）。
// ---------------------------------------------------------------------------

const zlib = require('zlib');
// 抓包目录：start-impersonator.js 把 CAPTURE_DIR 写进凭据文件，但服务端是按
// src/capture.js 的 resolveCaptureDirPath 解析的——末段不是 "impersonator" 时
// 实际落在 <CAPTURE_DIR>/impersonator 子目录 → 这里同口径解析（归档 API 不回目录路径）。
const CAPTURE_DIR = path.basename(creds.captureDir) === 'impersonator'
    ? creds.captureDir
    : path.join(creds.captureDir, 'impersonator');

// 自造文件的序号基线：与服务端自己开的文件（序号 1 起）错开，避免撞名
let fabSeq = 900;
// 自造文件清单：用例收尾清掉（抓包目录是服务端运行态，残留会串到别的 spec）
const fabPaths = [];

test.afterEach(async () => {
    while (fabPaths.length) {
        const p = fabPaths.pop();
        try { fs.unlinkSync(p); } catch (e) { /* 已不在盘上：忽略 */ }
    }
});

// 造一条归档记录（字段集与落盘记录同形）
function fabRecord(o) {
    const t = o.t || '2026-12-10T12:00:00.000Z';
    const model = o.model || 'claude-e2e';
    return {
        v: 1,
        t,
        id: o.id,
        method: o.method || 'POST',
        path: o.path,
        endpoint: o.endpoint || '/mock/v1',
        backend: o.backend || 'mock',
        modelRequested: model,
        modelFinal: model,
        status: o.status === undefined ? 200 : o.status,
        protocolConverted: false,
        stream: false,
        durationMs: o.durationMs === undefined ? 12 : o.durationMs,
        requestBodyTruncated: !!o.requestBodyTruncated,
        responseBodyTruncated: !!o.responseBodyTruncated,
        requestBodyBytes: o.requestBodyBytes === undefined ? 40 : o.requestBodyBytes,
        responseBodyBytes: o.responseBodyBytes === undefined ? 80 : o.responseBodyBytes,
        upstreamRequestBodyBytes: 0,
        requestHeaders: ['content-type', 'application/json'],
        responseHeaders: ['content-type', 'application/json'],
        requestBody: o.requestBody === undefined ? JSON.stringify({ model }) : o.requestBody,
        responseBody: o.responseBody === undefined ? JSON.stringify({ ok: true }) : o.responseBody,
    };
}

// 造一个落盘归档文件（zstd 压缩的 JSON 行）→ 返回文件名
//   records=null → 0 字节（未收尾的抓包文件在盘上就是这个形态）
//   opts.broken  → 垃圾字节（文件损坏）
function writeArchiveFile(records, opts) {
    const o = opts || {};
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const name = `capture-${day}-${String(++fabSeq).padStart(3, '0')}.zst`;
    const p = path.join(CAPTURE_DIR, name);
    fabPaths.push(p);
    fs.mkdirSync(CAPTURE_DIR, { recursive: true, mode: 0o700 }); // 抓包未开过时目录可能还不存在
    if (o.broken) {
        fs.writeFileSync(p, Buffer.from('这不是一个 zstd 帧', 'utf8'));
    } else if (records === null) {
        fs.writeFileSync(p, Buffer.alloc(0));
    } else {
        const text = records.map(r => JSON.stringify(r)).join('\n') + '\n';
        fs.writeFileSync(p, zlib.zstdCompressSync(Buffer.from(text, 'utf8')));
    }
    return name;
}

// 造数：一个抓包窗口内打多条代理请求 → 落盘收尾（记录落在同一文件）
async function seedRecords(page, reqs) {
    const capRes = await page.request.post('/_admin/api/capture', { data: { durationMin: 5 } });
    expect(capRes.status()).toBe(200);
    for (const r of reqs) {
        const res = await api.post(`${PROXY}${r.path}`, {
            headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
            data: r.body,
        });
        expect(res.status()).toBe(r.status || 200);
    }
    await page.waitForTimeout(300); // 响应已结算 → 服务端 ingest 紧随其后 → 稍候再落盘
    const flushRes = await page.request.post('/_admin/api/capture/flush');
    expect(flushRes.status()).toBe(200);
    const flushed = (await flushRes.json()).flushed;
    expect(flushed && flushed.name).toMatch(/^capture-\d{8}-\d+\.zst$/);
    return flushed;
}

// A5-① 时间范围筛选（from/to）
// 挡住的是哪类回归：
//   ① 筛选参数被忽略/写反（from 与 to 传反、闭区间当开区间）→ 命中集与请求不符；
//   ② total 退化成"当页条数"或"未筛选总数"→ 页面上的"筛选后 N 条"与实际不符；
//   ③ totalAll 跟着筛选一起变 → 用户看不到"这个文件一共多少条"的真相；
//   ④ 非法时间串被静默忽略（当没填）→ 用户以为筛过却拿到全量。
// 造数：自造一个归档文件，三条记录的时间跨 40 分钟（分钟级互不重叠 → UI 的
//      datetime-local 分钟窗能精确切出一条）。
test('归档时间范围筛选:from/to 只留命中记录,total 是命中数,totalAll 不受筛选影响', async ({ page }) => {
    await loginAndSudo(page, creds);
    const T1 = '2026-12-10T10:00:00.000Z';
    const T2 = '2026-12-10T10:20:00.000Z';
    const T3 = '2026-12-10T10:40:00.000Z';
    const file = writeArchiveFile([
        fabRecord({ id: 9001, t: T1, path: '/mock/v1/time-a' }),
        fabRecord({ id: 9002, t: T2, path: '/mock/v1/time-b' }),
        fabRecord({ id: 9003, t: T3, path: '/mock/v1/time-c' }),
    ]);

    const q = async (qs) => {
        const res = await page.request.get(
            `/_admin/api/capture/archive?file=${encodeURIComponent(file)}${qs}`);
        expect(res.status()).toBe(200);
        return await res.json();
    };

    // 不筛选：三条
    const all = await q('&offset=0&limit=10');
    expect(all.total).toBe(3);
    expect(all.totalAll).toBe(3);
    expect(all.entries.length).toBe(3);

    // 精确窗口（毫秒级闭区间）：只命中中间那条
    const mid = await q(`&from=${encodeURIComponent(T2)}&to=${encodeURIComponent(T2)}&offset=0&limit=10`);
    expect(mid.total).toBe(1, 'total 必须是筛选后的命中数');
    expect(mid.totalAll).toBe(3, 'totalAll 是不受筛选影响的索引总数');
    expect(mid.entries.length).toBe(1);
    expect(mid.entries[0].t).toBe(T2);
    expect(mid.entries[0].path).toBe('/mock/v1/time-b');

    // 区间：from=T1&to=T2 → 两条（未命中的那条不得混进来）
    const range = await q(`&from=${encodeURIComponent(T1)}&to=${encodeURIComponent(T2)}&offset=0&limit=10`);
    expect(range.total).toBe(2);
    expect(range.totalAll).toBe(3);
    expect(range.entries.map(e => e.path).sort())
        .toEqual(['/mock/v1/time-a', '/mock/v1/time-b']);

    // 只有 from（T2 起）→ 后两条；只有 to（T2 止）→ 前两条
    const fromOnly = await q(`&from=${encodeURIComponent(T2)}&offset=0&limit=10`);
    expect(fromOnly.total).toBe(2);
    expect(fromOnly.entries.every(e => e.t >= T2), 'from 之后的记录才该命中').toBe(true);
    const toOnly = await q(`&to=${encodeURIComponent(T2)}&offset=0&limit=10`);
    expect(toOnly.total).toBe(2);
    expect(toOnly.entries.every(e => e.t <= T2), 'to 之前的记录才该命中').toBe(true);

    // 非法时间串 → 400（不静默忽略）
    const bad = await page.request.get(
        `/_admin/api/capture/archive?file=${encodeURIComponent(file)}&from=not-a-time`);
    expect(bad.status()).toBe(400);

    // --- 页面：时间起/时间止 两栏 → 只剩中间那条 ---
    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: file })
        .locator('.arc-file-name').click();
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(3);

    // datetime-local 只到分钟 → 用**浏览器本地时区**把 T2 折成 "YYYY-MM-DDTHH:mm"
    const localMinute = await page.evaluate((iso) => {
        const d = new Date(iso);
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    }, T2);
    await page.locator('#arc-from').fill(localMinute);
    await page.locator('#arc-to').fill(localMinute);

    // 提示行：两个口径不得混（筛选后 1 条 / 索引 3 条）
    await expect(page.locator('#arc-note')).toContainText('筛选后 1 条');
    await expect(page.locator('#arc-note')).toContainText('索引 3 条');
    // 记录列表只剩命中那条（未命中的两条不得混进来）
    const rows = page.locator('#archive-entries .jv-line:visible');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('/mock/v1/time-b');
});

// A5-② 只看截断（trunc=1）
// 挡住的是哪类回归：
//   ① trunc 筛选被忽略/写反 → 被截断的记录与完整记录混在一起，用户看不出哪条缺了内容；
//   ② 只认某一侧的截断标记（漏掉 clientResponseBodyTruncated）→ 转换部署下
//      "客户端拿到的是半截"这类记录筛不出来（spec §7.16：四侧任一被截断即命中）；
//   ③ 截断标记与文件级"索引截断"（truncated 字段）语义串台。
// 造数：真打代理（截断是抓包时按 CAPTURE_MAX_BODY=1MB 发生的，伪造记录绕不过去）：
//   · 请求体 2MB → 请求侧被截断；· 响应体 ~3MB（mock 的 /__big?kb=3072）→ 响应侧被截断；
//   · 一条正常请求 → 三侧都不截断。
test('归档只看截断:trunc=1 只命中被截断的记录,完整记录不混进来', async ({ page }) => {
    await loginAndSudo(page, creds);
    const bigReq = JSON.stringify({
        model: 'claude-trunc-req', messages: [], pad: 'x'.repeat(2 * 1024 * 1024),
    });
    const flushed = await seedRecords(page, [
        { path: '/mock/v1/chat', body: bigReq },                                  // 请求侧超限
        { path: '/mock/v1/__big?kb=3072', body: { model: 'claude-trunc-res', messages: [] } }, // 响应侧超限
        { path: '/mock/v1/chat', body: { model: 'claude-trunc-ok', messages: [] } },          // 不截断
    ]);

    const q = async (qs) => {
        const res = await page.request.get(
            `/_admin/api/capture/archive?file=${encodeURIComponent(flushed.name)}${qs}`);
        expect(res.status()).toBe(200);
        return await res.json();
    };

    // 三条记录，截断标记各就各位（先钉住造数本身：标记没打上，后面的断言都是空的）
    const all = await q('&offset=0&limit=10');
    expect(all.total).toBe(3);
    const byModel = {};
    for (const e of all.entries) byModel[e.modelRequested] = e;
    expect(byModel['claude-trunc-req'].requestBodyTruncated, '请求体超限 → 请求侧截断').toBe(true);
    expect(byModel['claude-trunc-res'].responseBodyTruncated, '响应体超限 → 响应侧截断').toBe(true);
    expect(byModel['claude-trunc-ok'].requestBodyTruncated).toBe(false);
    expect(byModel['claude-trunc-ok'].responseBodyTruncated).toBe(false);

    // trunc=1 → 只剩两条被截断的
    const trunc = await q('&trunc=1&offset=0&limit=10');
    expect(trunc.total, 'trunc=1 只该命中被截断的记录').toBe(2);
    expect(trunc.totalAll, 'totalAll 不受筛选影响').toBe(3);
    expect(trunc.entries.map(e => e.modelRequested).sort())
        .toEqual(['claude-trunc-req', 'claude-trunc-res']);
    expect(trunc.entries.some(e => e.modelRequested === 'claude-trunc-ok'),
        '未截断的记录不得混进 trunc=1 的结果').toBe(false);

    // --- 页面：勾「只看截断」→ 记录列表只剩两条，且行上带截断标记 ---
    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: flushed.name })
        .locator('.arc-file-name').click();
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(3);
    await page.locator('#arc-trunc').check();
    const rows = page.locator('#archive-entries .jv-line:visible');
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: 'req*' })).toHaveCount(1);
    await expect(rows.filter({ hasText: 'res*' })).toHaveCount(1);
    await expect(page.locator('#arc-note')).toContainText('筛选后 2 条');
    await expect(page.locator('#arc-note')).toContainText('索引 3 条');
});

// A5-③ 文件状态 unreadable（0 字节未收尾 / 文件损坏）
// 挡住的是哪类回归：
//   ① unreadable 被判成 ok → 用户点开一个坏文件，看到"读得好好的"空归档，
//      真实原因（没写完/坏了）被吞掉，运维会被带偏；
//   ② 状态虽有但错误原因不是中文/为空 → 页面只能显示 HTTP 码，用户看不懂；
//   ③ 坏文件被当成 0 条记录的正常文件 → 与"这个文件里真的没有记录"混为一谈。
// 造数：往抓包目录直写 0 字节文件（未收尾的抓包文件在盘上就是这个形态）与垃圾字节文件（损坏）。
test('归档 unreadable 态:未收尾/损坏文件给中文原因,页面不得装作正常', async ({ page }) => {
    await loginAndSudo(page, creds);
    const emptyFile = writeArchiveFile(null);            // 0 字节：未收尾
    const brokenFile = writeArchiveFile(null, { broken: true }); // 垃圾字节：损坏

    // 0 字节 → state=unreadable + 中文原因
    const st1 = await archiveStat(page, emptyFile);
    expect(st1.state, '0 字节文件不得被判成 ok').toBe('unreadable');
    expect(st1.error, '0 字节必须给"未收尾"的中文原因').toBe('抓包文件未收尾（0 字节，暂不可读）');
    expect(st1.total).toBe(0);

    // 损坏 → state=unreadable + 中文原因
    const st2 = await archiveStat(page, brokenFile);
    expect(st2.state, '损坏文件不得被判成 ok').toBe('unreadable');
    expect(st2.error, '损坏必须给"可能已损坏"的中文原因').toBe('归档文件不可读（可能已损坏）');

    // --- 页面：给明确提示（错误横幅 + 空态文案），不是空白也不是"假装 ok" ---
    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: emptyFile })
        .locator('.arc-file-name').click();
    await expect(page.locator('#arc-error')).toContainText('抓包文件未收尾（0 字节，暂不可读）');
    await expect(page.locator('#arc-empty')).toContainText('暂不可读');
    // 坏文件不得被当成正常文件列出记录
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(0);

    // 损坏文件同样给提示（不是只对 0 字节那支有反馈）
    await page.locator('#archive-files .arc-file', { hasText: brokenFile })
        .locator('.arc-file-name').click();
    await expect(page.locator('#arc-error')).toContainText('归档文件不可读（可能已损坏）');
    await expect(page.locator('#arc-empty')).toContainText('暂不可读');
});

// A5-④ total（筛选后命中数）与 totalAll（索引总数）不得混
// 挡住的是哪类回归：
//   ① total 被写成 totalAll（筛选后仍报全量数）→ 用户以为筛出 10 条其实有 1000 条；
//   ② total 被写成当页条数 → 分页时"筛选后 N 条"随翻页变，用户无法判断还有多少；
//   ③ 两个字段直接互换 → 前端拿 total 当当页条数、拿 totalAll 当命中数，全错。
// 造数：自造一个归档文件，三条记录状态码各异（200/500/404）。
test('归档 total 与 totalAll 两个口径:筛选命中 1 条时 total=1,totalAll 仍是全部条数', async ({ page }) => {
    await loginAndSudo(page, creds);
    const file = writeArchiveFile([
        fabRecord({ id: 9101, path: '/mock/v1/c-200', status: 200 }),
        fabRecord({ id: 9102, path: '/mock/v1/c-500', status: 500 }),
        fabRecord({ id: 9103, path: '/mock/v1/c-404', status: 404 }),
    ]);

    const q = async (qs) => {
        const res = await page.request.get(
            `/_admin/api/capture/archive?file=${encodeURIComponent(file)}${qs}`);
        expect(res.status()).toBe(200);
        return await res.json();
    };

    // 不筛选：total=totalAll=3
    const all = await q('&offset=0&limit=10');
    expect(all.total).toBe(3);
    expect(all.totalAll).toBe(3);

    // 按状态码筛到 1 条：total=1（筛选后命中数），totalAll 仍是 3（索引总数）
    const one = await q('&status=500&offset=0&limit=10');
    expect(one.total, 'total 必须是筛选后的命中数').toBe(1);
    expect(one.totalAll, 'totalAll 是不受筛选影响的索引总数').toBe(3);
    expect(one.entries.length).toBe(1);
    expect(one.entries[0].status).toBe(500);
    expect(one.entries[0].path).toBe('/mock/v1/c-500');

    // 多状态码筛选：命中 2 条
    const two = await q('&status=404,500&offset=0&limit=10');
    expect(two.total).toBe(2);
    expect(two.totalAll).toBe(3);

    // --- 页面：状态码筛到 1 条 → 提示行两个口径分开报 ---
    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: file })
        .locator('.arc-file-name').click();
    await expect(page.locator('#archive-entries .jv-line:visible')).toHaveCount(3);
    await page.locator('#arc-code').fill('500');
    await expect(page.locator('#arc-note')).toContainText('筛选后 1 条');
    await expect(page.locator('#arc-note')).toContainText('索引 3 条');
    const rows = page.locator('#archive-entries .jv-line:visible');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('/mock/v1/c-500');
});

// A5-⑤ 门禁：未登录 → 401（页面给登录卡，不崩溃）
// 挡住的是哪类回归：
//   ① 归档接口漏掉登录校验 → 未登录的人拿到抓包内容（抓包里含 Authorization 等凭据）；
//   ② 401 时页面崩掉/白屏 → 用户看到浏览器报错页而不是登录卡。
// 造数：node 侧 request context 不带任何 Cookie → 即"未登录"。
test('归档门禁:未登录访问归档 API 返 401,页面给登录卡而不是崩溃', async ({ page }) => {
    // 归档元数据接口：未登录 → 401
    const res = await api.get(`${PROXY}/_admin/api/capture/archive?file=capture-20260101-001.zst&offset=0&limit=1`);
    expect(res.status(), '未登录访问归档接口必须 401').toBe(401);
    expect((await res.json()).error).toBe('Unauthorized');

    // 页面本体照常返回（200，401 由页面 JS 处理）→ 收登录卡、藏归档区块
    await page.goto('/_admin/archive');
    await expect(page.locator('#auth-card'), '未登录应给登录卡').toBeVisible();
    await expect(page.locator('#archive-block'), '未登录不得露出归档区块').toBeHidden();
});

// A5-⑥ 门禁：已登录未提权访问 sudo 级接口 → 403
// 挡住的是哪类回归：
//   ① sudo 门禁被摘掉 → 只要登录就能拿到完整报文（含请求体里的凭据）；
//   ② 门禁位置放错（把登录级接口也拦成 403，或把 sudo 级接口放成登录级）→ 一头误伤、
//      一头漏放；本用例两头都钉：未提权时 record/search 是 403，元数据接口是 200。
// 造数：自造一个归档文件（有记录才能查详情）。
test('归档门禁:已登录未提权访问 sudo 接口(记录详情/正文搜索)返 403', async ({ page }) => {
    const file = writeArchiveFile([
        fabRecord({ id: 9201, path: '/mock/v1/deny', model: 'claude-deny' }),
    ]);

    // 只登录，不提权（sudo 门禁未过的状态）
    await page.goto('/_admin');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#sudo-badge')).toContainText('未提权');

    // 记录详情（sudo 级）→ 403
    const rec = await page.request.get(
        `/_admin/api/capture/archive/record?file=${encodeURIComponent(file)}&line=1`);
    expect(rec.status(), '未提权访问记录详情必须 403').toBe(403);
    expect((await rec.json()).error, '403 必须给中文原因').toBe('需要 sudo 提权，请先完成提权');

    // 正文搜索（sudo 级）→ 403
    const srch = await page.request.get(
        `/_admin/api/capture/archive/search?file=${encodeURIComponent(file)}&q=ok`);
    expect(srch.status(), '未提权访问正文搜索必须 403').toBe(403);
    expect((await srch.json()).error, '403 必须给中文原因').toBe('需要 sudo 提权，请先完成提权');

    // 元数据接口只需登录 → 200（证明 403 来自 sudo 门禁，不是接口坏了）
    const meta = await page.request.get(
        `/_admin/api/capture/archive?file=${encodeURIComponent(file)}&offset=0&limit=1`);
    expect(meta.status(), '元数据接口只需登录，不该被 sudo 门禁拦下').toBe(200);
});

// A5-⑦ 超过 200 行时的分页
// 挡住的是哪类回归：
//   ① offset/limit 被忽略或被夹在 200 → 翻页拿不到第 201 条之后的数据；
//   ② 分页序号按"未筛选序号"算 → 筛选后翻页会漏记录/重记录；
//   ③ 翻页内容重复（同一页被取两次）→ 用户看到重复条目，以为抓包重复了；
//   ④ limit 上限被放大 → 一次拉爆内存（服务端定的是 1000）。
// 造数：自造一个归档文件，1100 条记录（>200，页步长 200 → 6 页）。
test('归档分页:超过 200 行时 offset/limit 仍正确,翻页内容不重复,limit 上限 1000', async ({ page }) => {
    await loginAndSudo(page, creds);
    const N = 1100;
    const recs = [];
    for (let i = 0; i < N; i++) {
        recs.push(fabRecord({ id: 10000 + i, path: `/mock/v1/page-${i}` }));
    }
    const file = writeArchiveFile(recs);

    const q = async (qs) => {
        const res = await page.request.get(
            `/_admin/api/capture/archive?file=${encodeURIComponent(file)}${qs}`);
        expect(res.status()).toBe(200);
        return await res.json();
    };

    // 第一页：limit=200 → 当页 200 条，total 是全部条数（不是当页条数）
    const p1 = await q('&offset=0&limit=200');
    expect(p1.entries.length, 'entries 是当页条目').toBe(200);
    expect(p1.total, 'total 是命中总数').toBe(N);
    expect(p1.totalAll).toBe(N);
    expect(p1.offset).toBe(0);

    // 第二页：offset=200 → 又 200 条，与第一页**不重复**（id 与 path 都不重复）
    const p2 = await q('&offset=200&limit=200');
    expect(p2.entries.length).toBe(200);
    expect(p2.total).toBe(N);
    expect(p2.offset).toBe(200);
    const ids1 = p1.entries.map(e => e.id);
    const ids2 = p2.entries.map(e => e.id);
    expect(new Set(ids1).size, '页内 id 不得重复').toBe(200);
    expect(new Set(ids2).size, '页内 id 不得重复').toBe(200);
    expect(ids2.filter(id => ids1.includes(id)), '两页内容不得重叠').toEqual([]);

    // 末页：offset=1000 → 剩 100 条；越界页 → 0 条但 total 仍是全部条数
    const last = await q('&offset=1000&limit=200');
    expect(last.entries.length).toBe(100);
    expect(last.total).toBe(N);
    const over = await q(`&offset=${N}&limit=200`);
    expect(over.entries.length).toBe(0);
    expect(over.total).toBe(N);

    // limit 上限 1000：请求 5000 被钳到 1000（不是按请求值全量返回）
    const capped = await q('&offset=0&limit=5000');
    expect(capped.entries.length, 'limit 须钳在 1000').toBe(1000);

    // --- 页面：提示行报全量条数（虚拟滚动按需翻页，不改 total 口径） ---
    await page.goto('/_admin/archive');
    await page.locator('#archive-files .arc-file', { hasText: file })
        .locator('.arc-file-name').click();
    await expect(page.locator('#arc-note')).toContainText(`筛选后 ${N} 条`);
    await expect(page.locator('#arc-note')).toContainText(`索引 ${N} 条`);
    // 首页行渲染的是第 0 条（虚拟滚动按需取页，不串号）
    await expect(page.locator('#archive-entries .jv-line:visible').first())
        .toContainText('/mock/v1/page-0');
});
