// 请求流页(/_admin/capture) Playwright e2e(Task 10):空态两支(未配 CAPTURE_DIR / 未开启引导
// 链接)、关闭态轮询安静 + 模态开启/停止的跨页感知(stream enabled/expiresAt 驱动 #cap-status
// 与顶栏 #capture-badge)、抓包全链路(模态开窗 → 代理请求 → 本页卡片/懒加载详情/JSON 虚拟
// 滚动查看器/未提权展开钮 title)。
// 用例按 serial 顺序依赖前置状态(workers=1):本文件字母序在 admin-capture-archive.spec.js 之后
// 执行(归档页 spec 排前面),抓包窗口的初态由前者的收尾保证(其 afterEach 显式停窗);
// 本文件用例 1 末尾亦显式停止恢复关闭态,大用例开启后自停收尾——不向后续 spec 泄漏运行态。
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

    // 归档深链(spec §7.7):元数据带 captureFile → 卡片行给「归档」入口。
    // 但**活动文件不给**:活动文件尚未收尾(压缩帧未落盘,盘上 0 字节),归档页把它标成
    // 「写入中」且不列任何记录 → 点进去是一片空。此刻抓包窗口开着,记录就在活动文件里 →
    // 按**活动文件名**定位卡片断言没有入口(收尾后的入口见「立即落盘」用例)。
    // （按文件名定位而非"第一张卡"——服务端内存缓冲跨用例共享，卡片顺序不保证）
    const st0 = await (await page.request.get('/_admin/api/capture/stream?since=0')).json();
    expect(st0.activeFile, '此刻应有正在写的活动文件').toBeTruthy();
    const activeCards = page.locator(`#cap-list .cap-item[data-capture-file="${st0.activeFile}"]`);
    await expect(activeCards.first()).toBeVisible({ timeout: 15_000 });
    await expect(activeCards.locator('.cap-row a.btn-sm')).toHaveCount(0);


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

// 抓包详情 body 内联高亮(Task 5):默认视图下的 body 即带语法着色(键/串/数/字面量/标点),
// 无需点「查看全文」进 JSON 查看器才有着色。断言 .cap-pre 内出现 .jv-key 着色片段,
// 且 <pre> 文本未被着色过程截断/篡改(回解析后与原始 body 等值)。
// 本用例自带抓包窗口(自开自停,不向后续 spec 泄漏运行态);观测页常驻以维持服务端内存
// 缓冲的惰性窗口(抓包记录只在观测页轮询活跃时才入内存缓冲)。
test('抓包详情 body 内联高亮(键/值着色生效 + 文本无截断)', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 开抓包窗口(详情属 sudo 门禁,记录也只在窗口开启期采集)
    await page.locator('#btn-capture').click();
    await page.locator('#capture-minutes').fill('2');
    await page.locator('#capture-start').click();
    await expect(page.locator('#capture-status')).toContainText('运行中', { timeout: 10_000 });
    await page.keyboard.press('Escape');
    // 观测页常驻:其 2s 轮询维持服务端内存缓冲的惰性窗口(否则抓到的记录不进缓冲)
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-status')).toContainText('运行中', { timeout: 10_000 });
    const body = { model: 'claude-hl', messages: [] };
    await api.post(`${PROXY}/mock/v1/chat`, {
        headers: { authorization: 'Bearer inbound-e2e-token' },
        data: body,
    });
    // 用唯一模型名定位本用例的记录(前序用例的卡片同在列表里,不能取 first)
    const card = page.locator('#cap-list .cap-item').filter({ hasText: 'claude-hl' }).first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.locator('.cap-expand')).toBeEnabled({ timeout: 10_000 });
    await card.locator('.cap-expand').click();
    // 内联 <pre> 内应出现 .jv-key 着色片段(纯文本 <pre> 不会有)
    await expect(card.locator('.cap-pre .jv-key').first()).toBeVisible({ timeout: 10_000 });
    // 着色不得截断/篡改文本:回解析后与原始 body 等值
    // (请求体段标题为「请求体 requestBody」;上游段是「上游请求体 upstreamRequestBody…」)
    const reqSec = card.locator('.cap-sec').filter({ hasText: '请求体 requestBody' });
    const text = await reqSec.locator('.cap-pre').first().textContent();
    expect(JSON.parse(text)).toEqual(body);
    // 收尾:停表恢复关闭态(不向后续 spec 泄漏运行态)
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-stop').click();
    await expect(page.locator('#capture-status')).toContainText('已停止', { timeout: 10_000 });
});

// 高亮保真(把此前只在一次性脚本里验过的性质固化成提交内测试):buildHighlightedPre 的输出文本
// 必须与输入逐字节相同 —— tokenizeJsonLine 的 flushPlain 边界写错会静默截断/篡改文本,
// 而旧 e2e 只断言 .jv-key 存在 → 文本被吞掉也照样通过。
test('高亮保真:buildHighlightedPre 输出文本与输入逐字节一致', async ({ page }) => {
    await page.goto('/_admin/capture');
    const bad = await page.evaluate(() => {
        const cases = [
            '{"a":1,"b":[true,false,null],"c":"x","d":-1.5e3}',
            '{"a":"未闭合',                 // 未闭合字符串 → 整行降级纯文本
            'not json at all',             // 非 JSON 行 → 纯文本片段
            '',                             // 空串
            '中文"引号"\\反斜杠',           // 非 ASCII + 转义
            '{"deep":{"x":{"y":[1,2,{"z":null}]}}}',
            '第一行\n第二行',                // 多行
        ];
        const out = [];
        for (const t of cases) {
            const pre = window.__captureViewer.buildHighlightedPre(t);
            if (pre.textContent !== t) out.push({ input: t, got: pre.textContent });
        }
        return out;
    });
    expect(bad, '高亮输出文本必须与输入逐字节一致').toEqual([]);
});

// body 渲染行数护栏(spec §7.5):字节 ≤64KB 但 pretty 后行数超 CAP_INLINE_LINES(2000) 的 body
// 不走 ① 档内联直渲(逐行建 span → 万级节点),落 ② 档:原文预览 + 「查看全文」→ 虚拟滚动查看器。
// 断言:① 档确实消失(预览文本 = 发出的原始 body 逐字节,pretty 版会含换行缩进 → 不等),
// 且预览文本未被截断/篡改,「查看全文」能进虚拟滚动查看器(退路本身可解卡)。
test('body 行数超限落 ② 档:预览原文逐字节一致 + 查看全文进虚拟滚动', async ({ page }) => {
    await loginAndSudo(page, creds);
    // 开抓包窗口(详情属 sudo 门禁,记录也只在窗口开启期采集)
    await page.locator('#btn-capture').click();
    await page.locator('#capture-minutes').fill('2');
    await page.locator('#capture-start').click();
    await expect(page.locator('#capture-status')).toContainText('运行中', { timeout: 10_000 });
    await page.keyboard.press('Escape');
    // 观测页常驻:其 2s 轮询维持服务端内存缓冲的惰性窗口
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-status')).toContainText('运行中', { timeout: 10_000 });
    // 紧凑数组:原始 ~14KB(≤64KB),但 pretty 后 3000+ 行(>2000)→ 必须落 ② 档
    const raw = '{"model":"claude-guard","items":['
        + Array.from({ length: 3000 }, (_, i) => i).join(',') + ']}';
    expect(raw.length, '原始 body 应 ≤64KB(本用例只测行数维度)').toBeLessThan(64 * 1024);
    await api.post(`${PROXY}/mock/v1/chat`, {
        headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
        data: raw,
    });
    // 用唯一模型名定位本用例的记录(前序用例的卡片同在列表里,不能取 first)
    const card = page.locator('#cap-list .cap-item').filter({ hasText: 'claude-guard' }).first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.locator('.cap-expand').click();
    // 请求体段(标题含「请求体 requestBody」;上游段是「上游请求体 upstreamRequestBody…」)
    const reqSec = card.locator('.cap-sec').filter({ hasText: '请求体 requestBody' });
    await expect(reqSec.locator('.cap-pre')).toBeVisible({ timeout: 10_000 });
    // ① 档已消失 + 内容零篡改:预览文本与发出的原始 body 逐字节相同
    expect(await reqSec.locator('.cap-pre').textContent()).toBe(raw);
    // ② 档出口:「查看全文」→ 虚拟滚动查看器(行数再多也只渲染窗口内的行)
    const fullBtn = reqSec.locator('button', { hasText: '查看全文' });
    await expect(fullBtn).toBeVisible({ timeout: 10_000 });
    await fullBtn.click();
    await expect(reqSec.locator('.jv-scroller')).toBeVisible({ timeout: 15_000 });
    const rowCount = await reqSec.locator('.jv-line').count();
    expect(rowCount).toBeGreaterThan(5);
    expect(rowCount).toBeLessThan(300);
    // 收尾:停表恢复关闭态(不向后续 spec 泄漏运行态)
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-stop').click();
    await expect(page.locator('#capture-status')).toContainText('已停止', { timeout: 10_000 });
});

// ② 档预览切片的着色门槛(spec §7.5):raw 切片的价值是"看原始字节长什么样",着色收益远小于
// 代价 → 超门槛(行数或片段预算)就纯文本单节点。断言 >64KB 的 body 落 ② 档后,预览里没有
// 着色 span(否则就是几万节点的 span 风暴),且预览文本 = 原文前 64KB 切片(逐字节)。
// 两个 body 分别压两道门槛:minified 单行(行数少但片段爆表)与多行(行数超门槛)。
test('body 超 64KB 落 ② 档:预览切片纯文本无着色 span + 逐字节等于原文切片', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#btn-capture').click();
    await page.locator('#capture-minutes').fill('2');
    await page.locator('#capture-start').click();
    await expect(page.locator('#capture-status')).toContainText('运行中', { timeout: 10_000 });
    await page.keyboard.press('Escape');
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-status')).toContainText('运行中', { timeout: 10_000 });
    // ① minified 单行:行数少(1 行)但 tokenize 片段爆表 → 片段预算兜底
    const items = [];
    for (let i = 0; i < 20000; i++) items.push(i);
    const minified = '{"model":"claude-gate-min","items":[' + items.join(',') + ']}';
    expect(minified.length, 'minified body 应 >64KB').toBeGreaterThan(64 * 1024);
    // ② 多行:行数超门槛 → 行数门槛兜底
    const lines = ['{', '  "model": "claude-gate-lines",', '  "items": ['];
    for (let i = 0; i < 9000; i++) lines.push('    ' + i + (i < 8999 ? ',' : ''));
    lines.push('  ]', '}');
    const multiline = lines.join('\n');
    expect(multiline.length, '多行 body 应 >64KB').toBeGreaterThan(64 * 1024);
    for (const data of [minified, multiline]) {
        await api.post(`${PROXY}/mock/v1/chat`, {
            headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
            data,
        });
    }
    for (const [model, raw] of [['claude-gate-min', minified], ['claude-gate-lines', multiline]]) {
        const card = page.locator('#cap-list .cap-item').filter({ hasText: model }).first();
        await expect(card).toBeVisible({ timeout: 15_000 });
        await card.locator('.cap-expand').click();
        const reqSec = card.locator('.cap-sec').filter({ hasText: '请求体 requestBody' });
        await expect(reqSec.locator('.cap-pre')).toBeVisible({ timeout: 10_000 });
        // 超门槛 → 纯文本单节点:不得出现着色 span
        expect(await reqSec.locator('.cap-pre span').count()).toBe(0);
        // 预览文本 = 原文前 64KB 切片(逐字节)
        expect(await reqSec.locator('.cap-pre').textContent()).toBe(raw.slice(0, 64 * 1024));
    }
    // 收尾:停表恢复关闭态(不向后续 spec 泄漏运行态)
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-stop').click();
    await expect(page.locator('#capture-status')).toContainText('已停止', { timeout: 10_000 });
});

// 非 JSON 大正文(>64KB 且 ≤2MB)的「查看全文」不得整份进 <pre>(spec §7.5 标红的
// 「必须修掉的既有卡顿路径」)：旧实现把整份纯文本塞进一个 <pre>——默认 CAPTURE_MAX_BODY=1MB
// 时任何超限 JSON 被截断后正是非法 JSON，正好落进这条路。断言走原文虚拟滚动：
// 有 .jv-scroller、DOM 行数远小于总行数、且不再残留整份 <pre>。
test('非 JSON 大正文:查看全文走虚拟滚动(不再整份进 <pre>)', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-minutes').fill('2');
    await page.locator('#capture-start').click();
    await expect(page.locator('#capture-status')).toContainText('运行中', { timeout: 10_000 });
    await page.keyboard.press('Escape');
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-status')).toContainText('运行中', { timeout: 10_000 });

    // 上游回 300KB 纯文本（text/plain，非 JSON）→ 抓包的响应体侧是非 JSON 大正文
    await api.post(`${PROXY}/mock/v1/__text?kb=300`, {
        headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
        data: { model: 'claude-text-body', messages: [] },
    });
    const card = page.locator('#cap-list .cap-item').filter({ hasText: 'claude-text-body' }).first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.locator('.cap-expand').click();
    const sec = card.locator('.cap-sec').filter({ hasText: '响应体 responseBody' });
    await expect(sec).toContainText('响应体 responseBody');

    // 默认落在 JSON 档：64KB 预览 + 「查看全文」钮
    const fullBtn = sec.locator('button', { hasText: '查看全文' });
    await expect(fullBtn).toBeVisible({ timeout: 10_000 });
    await fullBtn.click();

    // 走原文虚拟滚动：可视窗内只渲染少量行，且整份 <pre> 不再存在
    await expect(sec.locator('.jv-scroller')).toBeVisible({ timeout: 15_000 });
    const rows = await sec.locator('.jv-line').count();
    expect(rows, '非 JSON 大正文必须虚拟化：DOM 行数应远小于总行数').toBeLessThan(300);
    expect(await sec.locator('.cap-pre').count(), '不得再有整份 <pre>（旧实现的卡顿路径）').toBe(0);

    // 收尾:停表恢复关闭态(不向后续 spec 泄漏运行态)
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-stop').click();
    await expect(page.locator('#capture-status')).toContainText('已停止', { timeout: 10_000 });
});

// 抓包页详情面板的**第四个 body 段**（spec §7.16「body 侧数从三侧变四侧」）：协议转换部署下
// 客户端实收的响应字节（clientResponseBody）此前只在归档页显示 → Anthropic 响应族视图在
// 抓包页不可达、且两侧形态无法上下对照。断言：转换部署的记录展开后有四段 body。
test('抓包页详情:四侧 body 段(含客户端响应体 clientResponseBody)', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-minutes').fill('2');
    await page.locator('#capture-start').click();
    await expect(page.locator('#capture-status')).toContainText('运行中', { timeout: 10_000 });
    await page.keyboard.press('Escape');
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-status')).toContainText('运行中', { timeout: 10_000 });

    // /mock/anthropic 是 anthropic-compat 端点：客户端发 Anthropic 形态、上游收 OpenAI 形态
    // → 响应被转换 → 客户端侧字节单独记录（clientResponseBody）
    await api.post(`${PROXY}/mock/anthropic/v1/messages`, {
        headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
        data: { model: 'claude-fourth-side', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
    });
    const card = page.locator('#cap-list .cap-item').filter({ hasText: 'claude-fourth-side' }).first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.locator('.cap-expand').click();
    const detail = card.locator('.cap-detail');
    await expect(detail).toContainText('请求体 requestBody', { timeout: 10_000 });
    await expect(detail).toContainText('上游请求体 upstreamRequestBody');
    await expect(detail).toContainText('响应体 responseBody');
    // 第四段：客户端实收的响应字节（此前抓包页缺这一段）
    await expect(detail).toContainText('客户端响应体 clientResponseBody');
    // 四段 body 段标题齐备（正文是攻击者可控内容 → 断言只落在标题与结构上）
    const titles = await detail.locator('.cap-sec-title').allTextContents();
    expect(titles.filter(t => /体 (requestBody|upstreamRequestBody|responseBody|clientResponseBody)/.test(t)).length,
        '应有四段 body').toBe(4);

    // 收尾:停表恢复关闭态(不向后续 spec 泄漏运行态)
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-stop').click();
    await expect(page.locator('#capture-status')).toContainText('已停止', { timeout: 10_000 });
});

// 通用虚拟滚动视图(mountVirtualText)的惰性取行契约:getLine 返回 null = 该行尚未扫到
// → 渲染占位「…」并回调 onNeedMore(起始行号, 缺行数);消费方补齐数据后调 render() 即补实。
// 走页面测试钩子(window.__captureViewer,spec §7.9)直调 DOM 层函数,不依赖抓包链路。
test('通用虚拟滚动视图:惰性取行占位 + onNeedMore 回调 + 补齐后重绘', async ({ page }) => {
    await page.goto('/_admin/capture');
    const out = await page.evaluate(async () => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const lines = ['{"a":1}', null];   // 第二行尚未扫到
        const need = [];
        let readyArg = null;
        const view = window.__captureViewer.mountVirtualText(host, {
            lineCount: lines.length,
            getLine: (i) => lines[i],       // 未扫到的行以 null 表示
            onNeedMore: (index, count) => need.push([index, count]),
            onReady: (render) => { readyArg = typeof render; },
        });
        await new Promise((r) => setTimeout(r, 50));   // 等上报定时器
        const before = {
            texts: [...host.querySelectorAll('.jv-line')].map((n) => n.textContent),
            need: need.slice(),
            ready: readyArg,
            scroller: !!host.querySelector('.jv-scroller'),
        };
        // 消费方补齐第二行后重绘
        lines[1] = '{"c":3}';
        view.render();
        const after = [...host.querySelectorAll('.jv-line')].map((n) => n.textContent);
        view.destroy();
        return { before, after, afterDestroy: host.textContent };
    });
    // 挂载出滚动容器
    expect(out.before.scroller, '应挂载 .jv-scroller 容器').toBe(true);
    // onReady 回调拿到 render 句柄
    expect(out.before.ready, 'onReady 应收到 render 函数').toBe('function');
    // 未扫到的行渲染占位「…」
    expect(out.before.texts[1], '未扫到的行应渲染占位').toBe('…');
    expect(out.before.texts[0], '已扫到的行应渲染正文').toBe('{"a":1}');
    // 缺口上报 onNeedMore:带起始行号 + 缺行数(消费方据此决定扫描批次大小)
    expect(out.before.need.length, '应上报一次缺口').toBeGreaterThan(0);
    expect(out.before.need[0][0], '上报的行号应为缺口起始行').toBe(1);
    expect(out.before.need[0][1], '上报应带缺行数').toBeGreaterThanOrEqual(1);
    // 补齐后重绘 → 占位被正文替换
    expect(out.after[1], '补齐后重绘应替换占位').toBe('{"c":3}');
    // destroy 清空容器
    expect(out.afterDestroy, 'destroy 后容器应清空').toBe('');
});

// 抓包页「立即落盘」(spec §7.18)：抓包进行中、当前那个文件在盘上是 0 字节（压缩器从不 flush）
// → 归档页读不出内容。抓包页顶部的「立即落盘」钮一键收尾，页面回显「已落盘 <文件名>」
// 并给归档页深链——不必切到归档页再找那个标着"写入中"的文件。
// 钮的禁用态：抓包未运行 / 无活动文件 / 未提权（见 spec §7.18）。
test('抓包页「立即落盘」:收尾当前文件 + 回显文件名 + 归档页深链', async ({ page }) => {
    await loginAndSudo(page, creds);
    const btn = page.locator('#cap-flush');

    // 关闭态：抓包未运行 → 钮禁用
    await page.goto('/_admin/capture');
    await expect(btn).toBeDisabled();

    // 开窗（抓包开关在配置页顶栏「抓包」钮 → 模态）+ 造一条记录
    // → 落盘管线开文件 → 活动文件出现 → 钮可用
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-minutes').fill('2');
    await page.locator('#capture-start').click();
    await expect(page.locator('#capture-status')).toContainText('运行中', { timeout: 10_000 });
    await page.keyboard.press('Escape');
    await page.goto('/_admin/capture');
    await api.post(`${PROXY}/mock/v1/chat`, {
        headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
        data: { model: 'claude-flush-btn', messages: [] },
    });
    await expect(btn).toBeEnabled({ timeout: 15_000 });

    // 卡片本身要渲染出来（惰性填充窗口：页面有 stream 轮询时记录才入内存缓冲）
    await expect(page.locator('#cap-list .cap-item').first()).toBeVisible({ timeout: 15_000 });
    // 收尾前:记录在活动文件里(尚未收尾 → 归档页读不出)→ 该文件的卡片行**不给**归档深链
    const stBefore = await (await page.request.get('/_admin/api/capture/stream?since=0')).json();
    expect(stBefore.activeFile, '此刻应有正在写的活动文件').toBeTruthy();
    await expect(page.locator(`#cap-list .cap-item[data-capture-file="${stBefore.activeFile}"] .cap-row a.btn-sm`)).toHaveCount(0);

    // 点一下 → 收尾当前文件 → 明确回显 + 归档页深链
    await btn.click();
    await expect(page.locator('#cap-flush-msg')).toContainText('已落盘 capture-');
    const href = await page.locator('#cap-flush-msg a').getAttribute('href');
    expect(href, '应给归档页深链').toMatch(/^\/_admin\/archive\?file=capture-\d{8}-\d+\.zst$/);

    // 收尾后:该文件已可读 → 该文件卡片的「归档」入口出现(活动文件名变化 → 列表重绘)
    const flushedName = decodeURIComponent((href.match(/file=([^&]+)/) || [])[1] || '');
    const cardLink = page.locator(`#cap-list .cap-item[data-capture-file="${flushedName}"] .cap-row a.btn-sm`);
    await expect(cardLink).toHaveCount(1, { timeout: 15_000 });
    await expect(cardLink).toHaveText('归档');
    await expect(cardLink).toHaveAttribute('href', /^\/_admin\/archive\?file=capture-\d{8}-\d{3}\.zst$/);
    await expect(cardLink).toHaveAttribute('target', '_blank');

    // 深链落到归档页并选中那个刚落盘的文件
    await page.goto(href);
    await expect(page.locator('#archive-files .arc-file.sel')).toContainText('capture-');

    // 收尾:停表恢复关闭态(不向后续 spec 泄漏运行态)
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-stop').click();
    await expect(page.locator('#capture-status')).toContainText('已停止', { timeout: 10_000 });
});

// 大 body 独立页的「← 返回」按**来源页**回跳（spec §7.8）：管理台响应带
// Referrer-Policy: no-referrer → document.referrer 恒空 → 「在新页面查看」链接必须带上
// from=capture，返回链接据此回到抓包页。
test('大 body 独立页:从抓包页进入时「← 返回」回抓包页', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-minutes').fill('2');
    await page.locator('#capture-start').click();
    await expect(page.locator('#capture-status')).toContainText('运行中', { timeout: 10_000 });
    await page.keyboard.press('Escape');
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-status')).toContainText('运行中', { timeout: 10_000 });

    // 3MB 响应 → 被 CAPTURE_MAX_BODY 截断 → 出现「在新页面查看」入口
    // （用唯一模型名定位本用例的记录：前序用例也打过同一条路径，不能取 first）
    await api.post(`${PROXY}/mock/v1/__big?kb=3072`, {
        headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
        data: { model: 'claude-big-back', messages: [] },
    });
    const card = page.locator('#cap-list .cap-item').filter({ hasText: 'claude-big-back' }).first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.locator('.cap-expand').click();
    const link = card.locator('a', { hasText: '在新页面查看' }).first();
    await expect(link).toHaveAttribute('href', /from=capture/);
    await page.goto(await link.getAttribute('href'));
    await expect(page.locator('#body-back')).toHaveAttribute('href', '/_admin/capture');

    // 收尾:停表恢复关闭态(不向后续 spec 泄漏运行态)
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-stop').click();
    await expect(page.locator('#capture-status')).toContainText('已停止', { timeout: 10_000 });
});

// ① 档的行数判定不得物化 pretty 串（spec §7.5「行数护栏是硬门槛」）：
// 紧凑 JSON 的 pretty 会膨胀 2-4 倍，原实现先造出整份 pretty 再数行——行数超限时
// 整份白付（还占内存）。改判后：行数超限 → 不造 pretty 串，直接落 ② 档。
// 探针：拦下页面内 JSON.stringify(_, null, 2)（带缩进的那条 = pretty 路径），按入参
// 的 items 元素数区分是哪一侧 body —— 同一张卡片还有响应体等其它段，它们各自判档。
test('① 档行数超限时不物化 pretty 串(不白付一次全量 pretty)', async ({ page }) => {
    await loginAndSudo(page, creds);
    await page.locator('#btn-capture').click();
    await page.locator('#capture-minutes').fill('2');
    await page.locator('#capture-start').click();
    await expect(page.locator('#capture-status')).toContainText('运行中', { timeout: 10_000 });
    await page.keyboard.press('Escape');
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-status')).toContainText('运行中', { timeout: 10_000 });

    // 紧凑数组：原始 ~14KB(≤64KB)，但 pretty 后 3000+ 行(>2000)→ 必须落 ② 档
    const raw = '{"model":"claude-nopretty","items":['
        + Array.from({ length: 3000 }, (_, i) => i).join(',') + ']}';
    expect(raw.length, '原始 body 应 ≤64KB').toBeLessThan(64 * 1024);
    await api.post(`${PROXY}/mock/v1/chat`, {
        headers: { authorization: 'Bearer inbound-e2e-token', 'content-type': 'application/json' },
        data: raw,
    });
    const card = page.locator('#cap-list .cap-item').filter({ hasText: 'claude-nopretty' }).first();
    await expect(card).toBeVisible({ timeout: 15_000 });

    // 探针：数带缩进的 JSON.stringify 调用次数
    await page.evaluate(() => {
        window.__prettyCalls = [];
        const orig = JSON.stringify;
        JSON.stringify = function (value, replacer, space) {
            if (space === 2) {
                window.__prettyCalls.push({
                    items: (value && Array.isArray(value.items)) ? value.items.length : -1,
                    stack: new Error('pretty').stack,
                });
            }
            return orig.apply(JSON, arguments);
        };
    });
    await card.locator('.cap-expand').click();
    const reqSec = card.locator('.cap-sec').filter({ hasText: '请求体 requestBody' });
    await expect(reqSec.locator('.cap-pre')).toBeVisible({ timeout: 10_000 });
    // 落 ② 档（预览 = 原文逐字节）
    expect(await reqSec.locator('.cap-pre').textContent()).toBe(raw);
    const calls = await page.evaluate(() => window.__prettyCalls);
    // 同一张卡片还有响应体等其它 body 段（它们各自独立判档，可能合法地落 ① 档）。
    // 本用例只关心**请求体段**：它的 pretty 行数超限 → 不得为它物化 pretty 串。
    const targetCalls = calls.filter(c => c.items === 3000);
    expect(targetCalls.length, '行数超限时不得为该 body 物化 pretty 串（造出来再丢弃是白付）').toBe(0);

    // 收尾:停表恢复关闭态(不向后续 spec 泄漏运行态)
    await page.goto('/_admin');
    await page.locator('#btn-capture').click();
    await page.locator('#capture-stop').click();
    await expect(page.locator('#capture-status')).toContainText('已停止', { timeout: 10_000 });
});

// 结构化时间线的抓包补齐字段渲染（以真实抓包为基准）：
// 缓存标记 / 错误标记 / thinking 签名 / usage 明细 / 错误响应摘要。
// 走页面测试钩子直调 DOM 层函数，不依赖抓包链路。
test('结构化时间线:缓存/错误/签名/usage 明细/错误响应摘要的渲染', async ({ page }) => {
    await page.goto('/_admin/capture');
    const out = await page.evaluate(() => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const ir = {
            family: 'anthropic', title: 'Anthropic Messages', truncated: false,
            summary: [
                { label: '错误类型', value: 'rate_limit_error', kind: 'error' },
                { label: '错误信息', value: '限流说明', kind: 'error' },
                { label: '缓存读取 Token', value: '128', kind: 'usageCacheRead' },
                { label: '思考 Token', value: '99', kind: 'usageThinking' },
                { label: '服务等级', value: 'standard', kind: 'serviceTier' },
                { label: 'Web 搜索请求', value: '0', kind: 'serverToolUse' },
                { label: '输入 Token', value: 7695, kind: 'countTokens' },
                { label: '缓存未命中 Token', value: '698', kind: 'usageCacheMiss' },
                { label: '文本输出 Token', value: '452', kind: 'usageText' },
                { label: '图片输入 Token', value: '0', kind: 'usageImage' },
            ],
            blocks: [
                { role: 'system', meta: { outputConfig: { effort: 'max' } }, segments: [
                    { kind: 'text', text: '规则', cacheControl: { type: 'ephemeral' } },
                ] },
                { role: 'assistant', segments: [
                    { kind: 'thinking', text: '想想', signature: 'sig_xx' },
                    { kind: 'tool_use', name: 'Bash', toolUseId: 'tu1', input: { command: 'ls' },
                        cacheControl: { type: 'ephemeral' } },
                ] },
                { role: 'user', segments: [
                    { kind: 'tool_result', toolUseId: 'tu1', content: '失败了', isError: true,
                        cacheControl: { type: 'ephemeral' } },
                ] },
            ],
            tools: [{ name: 'ToolSearch', description: 'search tools', schema: { type: 'object' }, deferLoading: true }],
            notices: [], overflowNotices: [],
        };
        window.__captureViewer.renderFamilyTimeline(host, ir, {});
        const errHost = document.createElement('div');
        document.body.appendChild(errHost);
        window.__captureViewer.renderFamilyTimeline(errHost, {
            family: 'anthropic', title: 'Anthropic Messages', truncated: false,
            summary: [{ label: '错误类型', value: 'rate_limit_error', kind: 'error' }],
            blocks: [], tools: [], notices: [], overflowNotices: [],
        }, {});
        // 长 metadata 摘要徽标在窄屏内必须换行（真实抓包里 metadata.user_id 可达 200 字符）
        const wrapHost = document.createElement('div');
        wrapHost.style.width = '200px';
        wrapHost.style.overflow = 'hidden';
        document.body.appendChild(wrapHost);
        window.__captureViewer.renderFamilyTimeline(wrapHost, {
            family: 'anthropic', title: 'Anthropic Messages', truncated: false,
            summary: [{ label: 'metadata', value: '{"user_id":"' + 'x'.repeat(180) + '"}', kind: 'param' }],
            blocks: [], tools: [], notices: [], overflowNotices: [],
        }, {});
        return {
            text: host.textContent,
            cacheTags: host.querySelectorAll('.fam-cache-tag').length,
            dangerBadges: host.querySelectorAll('.badge-danger').length,
            errTags: host.querySelectorAll('.fam-seg-error').length,
            signatureVisible: [...host.querySelectorAll('summary')].some(s => s.textContent.indexOf('签名') >= 0),
            errEmptyNote: errHost.textContent,
            wrapOverflow: wrapHost.scrollWidth > wrapHost.clientWidth + 1,
            badges: [...host.querySelectorAll('.fam-summary .badge')].map(b => ({ t: b.textContent, c: b.className })),
            toolListVisible: !!host.querySelector('.fam-tools'),
            toolDeferVisible: [...host.querySelectorAll('.fam-tool-item')].some(i => i.textContent.indexOf('defer_loading') >= 0),
            metaVisible: host.textContent.indexOf('output_config') >= 0,
        };
    });
    expect(out.cacheTags, 'system 文本 / tool_use / tool_result 的 cache_control 都应标注').toBe(3);
    expect(out.dangerBadges, '错误类型与错误信息走危险徽标').toBe(2);
    expect(out.errTags, 'is_error=true 的工具返回应有错误标记').toBe(1);
    expect(out.text).toContain('缓存：ephemeral');
    expect(out.text).toContain('工具返回');
    expect(out.text).toContain('失败');
    expect(out.text).toContain('错误');
    expect(out.signatureVisible, 'thinking 签名应可见（折叠区标题）').toBe(true);
    expect(out.text).toContain('缓存读取 Token：128');
    expect(out.text).toContain('思考 Token：99');
    expect(out.text).toContain('服务等级：standard');
    expect(out.text).toContain('Web 搜索请求：0');
    expect(out.text).toContain('输入 Token：7695');
    expect(out.errEmptyNote).not.toContain('未解析出消息块');
    expect(out.wrapOverflow, '长摘要徽标不得把窄容器撑出横向滚动').toBe(false);
    for (const label of ['缓存未命中 Token：698', '文本输出 Token：452', '图片输入 Token：0']) {
        const b = out.badges.find(x => x.t === label);
        expect(b, `应有摘要徽标 ${label}`).toBeTruthy();
        expect(b.c, `${label} 应使用 usage 绿色徽标`).toContain('badge-ok');
    }
    expect(out.toolListVisible, '工具清单应渲染').toBe(true);
    expect(out.toolDeferVisible, 'defer_loading 工具应标注').toBe(true);
    expect(out.metaVisible, '消息级 output_config 应显示').toBe(true);
});
