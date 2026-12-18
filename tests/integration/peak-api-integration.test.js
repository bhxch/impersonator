// peak-api-integration.test.js
// 高峰闸门与豁免 API 的**契约面**集成测试：spawn 真实服务(bun src/impersonator.js)+ 内联 mock 上游
// (tools/mock-backend.js 工厂)，端到端钉住下列行为：
//   ① 三层绑定(backend/endpoint/mapping)各自触发 429 时的响应体 / Retry-After / 拒答日志形态与差异
//      （响应体三层一致；Retry-After 各自对应**本层**窗口的结束时刻；日志按级别区分目标）；
//   ② 闸门只拦非幂等方法：GET/HEAD/OPTIONS 永不拦（按原 method 转发上游），POST/PUT/DELETE/PATCH 一律拦；
//      闸门在请求解析链中的位置：非法 JSON → 400、未匹配路径 → 404（均先于 429）；
//   ③ 豁免 once 的 exemptUntil 语义（窗内 = 当前窗次结束；窗外 = 下一窗次结束）、绑定缺失 → 404、
//      mapping/backend 层的端到端放行、以及「豁免只作用于本层、较粗层继续评估」；
//   ④ 豁免 until 的入参契约（过去时刻/非数值 → 400；未来时刻 → 200 且透传用户给定时点）、
//      level/key/mode 的入参校验（400 文案逐字断言）、sudo 门禁（403）；
//   ⑤ 撤销的幂等性（无赦免键亦 200）、非法 mode 的回显清洗（mode=-）、换行 key 的断行伪造防护；
//   ⑥ GET /_admin/api/config 里 peak.bindings 的呈现（source=file/env、effective、label 形态、
//      exemptUntil 正值回填、spillMin/holiday 字段）；
//   ⑦ holiday:'cn' 的端到端行为（休息日放行 / 工作日照拦，节假日数据走本地目录源，不依赖网络）；
//   ⑧ PUT /_admin/api/endpoints 的整体替换语义：未提交的 peak 被清空后闸门随之失效。
//
// 运行：bun test tests/integration/peak-api-integration.test.js（需本机安装 bun）
// 依赖夹具：tests/helpers/mock-harness.js（内联 mock 上游 + 被测服务 + 登录/提权脚手架）与
//           tools/mock-backend.js（mock 上游工厂）；端点文件/节假日数据写在临时目录里。
// 端口：本文件独占 27199 起的端口段（bun test 逐文件串行跑；各文件仍独占一段，避免与残留服务或手工并发跑撞端口）。

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('../helpers/mock-harness');

const PORT_BASE = 27199;              // 本文件独占端口段（与其他测试文件隔离）
const PASSWORD = 'peakapi-pass-123';
const SUDO_PASS = 'peakapi-sudo-pass-456';

// ---------- 时间窗工具 ----------
// 'HH:MM' 严格两位（入参恒为 0..1439 的当日分钟数）
const hm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const nowUtcMinute = () => { const d = new Date(); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

// 覆盖当前时刻的活动窗：起点 = 当前分钟-12，终点 = 当前分钟+lead（按当日分钟取模；
// 跨午夜时窗口自然成为跨午夜窗，now 恒在弧内）。溢出(spill)缺省 1 分钟，实际拦截窗再外扩 1 分钟，
// 故窗次结束时刻 ≈ now + (lead+1) 分钟。
const winOf = (m, lead) => ({ start: hm((m - 12 + 1440) % 1440), end: hm((m + lead) % 1440) });
// 整体落在过去的窗（弧 = 当前分钟-132 .. 当前分钟-120）：now 恒不在窗内，
// 下一窗次为次日同一弧 → once 赦免截止 ≈ now + 22 小时。
const pastWinOf = (m) => ({ start: hm((m - 132 + 1440) % 1440), end: hm((m - 120 + 1440) % 1440) });

// ---------- 请求小工具 ----------
const loginSudo = async (baseUrl) => ({
    admin: await h.login(baseUrl, PASSWORD),
    sudo: await h.sudo(baseUrl, SUDO_PASS),
});
const cookieOf = (ck) => `${ck.admin}; ${ck.sudo}`;

const exemptReq = (base, ck, body) => fetch(`${base}/_admin/api/peak/exempt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieOf(ck) },
    body: JSON.stringify(body),
});
const revokeReq = (base, ck, body) => fetch(`${base}/_admin/api/peak/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieOf(ck) },
    body: JSON.stringify(body),
});
// 走闸门的 POST（JSON 体，带 model 便于命中 mapping）
const postJson = (base, pathname, body) => fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || { model: 'm' }),
});
const getConfig = async (base, ck) => {
    const r = await fetch(`${base}/_admin/api/config`, { headers: { Cookie: cookieOf(ck) } });
    assert.equal(r.status, 200, 'config 应 200');
    return r.json();
};
// 审计行计数（高峰赦免审计走 console.log → stdout；拒答日志走 console.warn → stderr）
const auditLines = (stdout) => stdout.split('\n').filter(l => l.includes('高峰赦免审计'));

// ===========================================================================
// ① 三层绑定各自的 429 契约
// ===========================================================================
describe('高峰闸门契约：三层绑定(backend/endpoint/mapping)各自的 429', () => {
    let mock = null;
    let svc = null;
    let ck = null;
    const LEADS = { endpoint: 50, mapping: 100, backend: 150, pri: 200 }; // 各层窗次结束时刻互差 50/100 分钟
    const W = {};

    before(async () => {
        mock = await h.startMockUpstream([]);
        const m = nowUtcMinute();
        W.endpoint = winOf(m, LEADS.endpoint);
        W.mapping = winOf(m, LEADS.mapping);
        W.backend = winOf(m, LEADS.backend);
        W.pri = winOf(m, LEADS.pri);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 0,
            backends: {
                up: { target: mock.baseUrl, protocol: 'openai' },
                // 后端层 peak：只由后端配置带峰，端点自身不带峰 → 命中必为 backend 层
                bk: { target: mock.baseUrl, protocol: 'openai', peak: { tz: 'UTC', windows: [W.backend] } },
            },
            endpoints: [
                { path: '/pk-ep', default_backend: 'up', peak: { tz: 'UTC', windows: [W.endpoint] } },
                {
                    path: '/pk-map', default_backend: 'up',
                    mappings: [{ pattern: '^opus$', target_backend: 'up', peak: { tz: 'UTC', windows: [W.mapping] } }],
                },
                { path: '/pk-bk', default_backend: 'bk' },
                // 层优先级夹具：同时具备两级峰，细到粗应为 mapping > endpoint > backend
                // /pk-pria：端点峰(lead 200) + 命中映射峰(lead 100) → 应命中 mapping 层
                {
                    path: '/pk-pria', default_backend: 'up',
                    peak: { tz: 'UTC', windows: [W.pri] },
                    mappings: [{ pattern: '^opus$', target_backend: 'up', peak: { tz: 'UTC', windows: [W.mapping] } }],
                },
                // /pk-prib：端点峰(lead 200) + 后端峰(lead 150) → 应命中 endpoint 层
                { path: '/pk-prib', default_backend: 'bk', peak: { tz: 'UTC', windows: [W.pri] } },
                { path: '/pk-ok', default_backend: 'up' },
            ],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENV_FILE: '', ENDPOINTS_FILE: '' },
        });
        ck = await loginSudo(svc.baseUrl);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('三层 429 的响应体一致：{"error":"Rate limited: peak hours"} + JSON 头', async () => {
        const bodies = [];
        for (const [pathname, body] of [['/pk-ep/c', { model: 'm' }], ['/pk-map/c', { model: 'opus' }], ['/pk-bk/c', { model: 'm' }]]) {
            const r = await postJson(svc.baseUrl, pathname, body);
            assert.equal(r.status, 429, `${pathname} 应 429`);
            assert.match(r.headers.get('content-type') || '', /application\/json/, '429 应为 JSON 响应');
            bodies.push(await r.json());
        }
        for (const b of bodies) assert.deepEqual(b, { error: 'Rate limited: peak hours' }, '三层拒答文案一致');
    });

    it('三层 Retry-After 均为秒级整数，且各对应本层窗口结束时刻（层间差 50 分钟）', async () => {
        const ra = {};
        for (const [name, pathname, body] of [['endpoint', '/pk-ep/c', { model: 'm' }], ['mapping', '/pk-map/c', { model: 'opus' }], ['backend', '/pk-bk/c', { model: 'm' }]]) {
            const r = await postJson(svc.baseUrl, pathname, body);
            const raw = r.headers.get('retry-after');
            assert.ok(/^\d+$/.test(raw || ''), `${name} 层 Retry-After 应为整数秒,实际 ${raw}`);
            ra[name] = Number(raw);
            assert.ok(ra[name] >= 1, 'Retry-After 须 ≥1');
        }
        // 本层窗口结束时刻相差 50 分钟 → Retry-After 相差 3000 秒（请求时刻差在秒级，容差 ±2）
        assert.ok(Math.abs((ra.mapping - ra.endpoint) - 3000) <= 2, `mapping 与 endpoint 的 Retry-After 应差 3000s,实际 ${ra.mapping - ra.endpoint}`);
        assert.ok(Math.abs((ra.backend - ra.mapping) - 3000) <= 2, `backend 与 mapping 的 Retry-After 应差 3000s,实际 ${ra.backend - ra.mapping}`);
    });

    it('层优先级细到粗：mapping > endpoint > backend，命中的配置取最细那层', async () => {
        // /pk-pria：端点峰(lead 200)与命中映射峰(lead 100)并存 → 应命中 mapping 层
        const rA = await postJson(svc.baseUrl, '/pk-pria/c', { model: 'opus' });
        assert.equal(rA.status, 429);
        const raA = Number(rA.headers.get('retry-after'));
        // /pk-prib：端点峰(lead 200)与后端峰(lead 150)并存 → 应命中 endpoint 层
        const rB = await postJson(svc.baseUrl, '/pk-prib/c', { model: 'm' });
        assert.equal(rB.status, 429);
        const raB = Number(rB.headers.get('retry-after'));
        // 命中层的窗口结束时刻决定 Retry-After：映射层(lead 100) 比端点层(lead 200) 早 100 分钟
        assert.ok(Math.abs((raA - raB) + 6000) <= 2, `优先命中 mapping 层时 Retry-After 应取映射窗(比端点窗早 100 分钟),实际差 ${raA - raB}`);
        await h.waitFor(() => {
            const err = svc.stderr();
            assert.ok(err.includes(`高峰拒答: 级别=mapping 目标=/pk-pria :: ^opus$ 窗口=${W.mapping.start}–${W.mapping.end}±1m`),
                '端点峰与映射峰并存时应命中 mapping 层');
            assert.ok(err.includes(`高峰拒答: 级别=endpoint 目标=/pk-prib 窗口=${W.pri.start}–${W.pri.end}±1m`),
                '端点峰与后端峰并存时应命中 endpoint 层');
        }, 5000, '层优先级日志');
    });

    it('闸门短路：429 时上游零转发', async () => {
        const before = mock.requests().length;
        await postJson(svc.baseUrl, '/pk-ep/c', { model: 'm' });
        await new Promise(r => setTimeout(r, 300));
        assert.equal(mock.requests().length, before, '被闸门拦下的请求不得转发上游');
    });

    it('无峰端点放行（对照组）：上游收到请求', async () => {
        const before = mock.requests().length;
        const r = await postJson(svc.baseUrl, '/pk-ok/c', { model: 'm' });
        assert.notEqual(r.status, 429, '无峰端点不得 429');
        await h.waitFor(() => assert.ok(mock.requests().length > before, '上游应收到请求'), 5000, '无峰端点转发上游');
    });

    it('mapping 层：命中 pattern 才拦，未命中放行', async () => {
        const hit = await postJson(svc.baseUrl, '/pk-map/c', { model: 'opus' });
        assert.equal(hit.status, 429, '命中 ^opus$ 应被 mapping 层拦');
        const miss = await postJson(svc.baseUrl, '/pk-map/c', { model: 'sonnet' });
        assert.notEqual(miss.status, 429, '未命中 pattern 不该被拦');
    });

    it('拒答日志按级别区分：级别/目标/窗口摘要/Retry-After', async () => {
        await h.waitFor(() => {
            const err = svc.stderr();
            assert.ok(err.includes(`高峰拒答: 级别=endpoint 目标=/pk-ep 窗口=${W.endpoint.start}–${W.endpoint.end}±1m`),
                'endpoint 层日志应含级别/目标/窗口摘要');
            assert.ok(err.includes(`高峰拒答: 级别=mapping 目标=/pk-map :: ^opus$ 窗口=${W.mapping.start}–${W.mapping.end}±1m`),
                'mapping 层日志目标应为「路径 :: pattern」形态');
            assert.ok(err.includes(`高峰拒答: 级别=backend 目标=bk 窗口=${W.backend.start}–${W.backend.end}±1m`),
                'backend 层日志目标应为后端 id');
        }, 5000, '三层拒答日志');
        // 日志里的 Retry-After 与响应头一致（同一 hit 的两个出口）
        const err = svc.stderr();
        const m = err.match(/级别=endpoint 目标=\/pk-ep[^\n]*Retry-After: (\d+)s/);
        assert.ok(m, '拒答日志应含 Retry-After 秒数');
        const r = await postJson(svc.baseUrl, '/pk-ep/c', { model: 'm' });
        assert.ok(Math.abs(Number(m[1]) - Number(r.headers.get('retry-after'))) <= 2, '日志 Retry-After 应与响应头一致');
    });
});

// ===========================================================================
// ② 只拦非幂等方法 + 闸门在请求解析链中的位置
// ===========================================================================
describe('高峰闸门契约：只拦非幂等方法', () => {
    let mock = null;
    let svc = null;
    const W = {};

    before(async () => {
        mock = await h.startMockUpstream([]);
        W.win = winOf(nowUtcMinute(), 60);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 10,
            backends: { up: { target: mock.baseUrl, protocol: 'openai' } },
            // 快路径语义翻转后无 mappings 的端点不再读 body（非法 JSON 不再 400），
            // 本组契约是「闸门在解析链之后」，故挂一条不命中流量的映射保持端点走解析路径
            // （pattern 永不命中 → 不改路由/模型名，仅让 hasMappings 为真）
            endpoints: [{ path: '/pk-m', default_backend: 'up', peak: { tz: 'UTC', windows: [W.win] }, mappings: [{ pattern: '^no-such-model-xyz$', target_backend: 'up' }] }],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENV_FILE: '', ENDPOINTS_FILE: '' },
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('GET/HEAD/OPTIONS 永不拦，且按原 method 转发上游', async () => {
        const before = mock.requests().length;
        for (const method of ['GET', 'HEAD', 'OPTIONS']) {
            const r = await fetch(`${svc.baseUrl}/pk-m/v1/models`, { method });
            assert.notEqual(r.status, 429, `${method} 不得被高峰闸门拦`);
            await r.text();
        }
        await h.waitFor(() => {
            const recs = mock.requests().slice(before);
            for (const method of ['GET', 'HEAD', 'OPTIONS']) {
                assert.ok(recs.some(x => x.method === method), `${method} 应按原 method 转发上游`);
            }
        }, 5000, '幂等方法转发上游');
    });

    it('POST/PUT/DELETE/PATCH 一律 429（非幂等方法全拦，非仅 POST）', async () => {
        for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
            const r = await fetch(`${svc.baseUrl}/pk-m/v1/chat/completions`, {
                method, headers: { 'Content-Type': 'application/json' }, body: '{"model":"m"}',
            });
            assert.equal(r.status, 429, `${method} 应被高峰闸门拦`);
            assert.deepEqual(await r.json(), { error: 'Rate limited: peak hours' });
        }
    });

    it('闸门在请求解析链之后：非法 JSON → 400、未匹配路径 → 404（均非 429）', async () => {
        const badJson = await fetch(`${svc.baseUrl}/pk-m/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{ 坏',
        });
        assert.equal(badJson.status, 400, '非法 JSON 应先 400（早于闸门）');
        assert.deepEqual(await badJson.json(), { error: 'Invalid JSON body' });

        const noPath = await fetch(`${svc.baseUrl}/no-such-path/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"model":"m"}',
        });
        assert.equal(noPath.status, 404, '未匹配端点应先 404（早于闸门）');
        assert.deepEqual(await noPath.json(), { error: 'Endpoint not found' });
    });
});

// ===========================================================================
// ③ 豁免 once：窗内/窗外、绑定缺失、三层端到端、层间语义
// ===========================================================================
describe('高峰闸门契约：豁免 once', () => {
    let mock = null;
    let svc = null;
    let ck = null;
    const W = {};

    before(async () => {
        mock = await h.startMockUpstream([]);
        const m = nowUtcMinute();
        W.inWin = winOf(m, 50);      // 覆盖当前时刻
        W.outWin = pastWinOf(m);     // 整体在过去
        W.same = winOf(m, 50);       // 与 W.inWin 同窗（层间语义用例）
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 20,
            backends: {
                up: { target: mock.baseUrl, protocol: 'openai' },
                bk: { target: mock.baseUrl, protocol: 'openai', peak: { tz: 'UTC', windows: [W.inWin] } },
            },
            endpoints: [
                { path: '/pe-in', default_backend: 'up', peak: { tz: 'UTC', windows: [W.inWin] } },
                { path: '/pe-out', default_backend: 'up', peak: { tz: 'UTC', windows: [W.outWin] } },
                { path: '/pe-map', default_backend: 'up', mappings: [{ pattern: '^opus$', target_backend: 'up', peak: { tz: 'UTC', windows: [W.inWin] } }] },
                { path: '/pe-bk', default_backend: 'bk' },
                // 同时带映射峰与端点峰：验证「豁免只作用于本层、较粗层继续评估」
                {
                    path: '/pe-both', default_backend: 'up',
                    peak: { tz: 'UTC', windows: [W.same] },
                    mappings: [{ pattern: '^sonnet$', target_backend: 'up', peak: { tz: 'UTC', windows: [W.same] } }],
                },
            ],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENV_FILE: '', ENDPOINTS_FILE: '' },
        });
        ck = await loginSudo(svc.baseUrl);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('once 窗内：exemptUntil = 当前窗次结束（约 now+51 分钟），且请求放行', async () => {
        assert.equal((await postJson(svc.baseUrl, '/pe-in/c', { model: 'm' })).status, 429, '前置：窗内应被拦');
        const r = await exemptReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-in', mode: 'once' });
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.equal(body.ok, true);
        const delta = body.exemptUntil - Date.now();
        assert.ok(delta > 40 * 60e3 && delta < 60 * 60e3, `窗内 once 的 exemptUntil 应≈窗次结束(now+51min),实际 ${delta}ms`);
        const before = mock.requests().length;
        assert.notEqual((await postJson(svc.baseUrl, '/pe-in/c', { model: 'm' })).status, 429, '赦免后应放行');
        await h.waitFor(() => assert.ok(mock.requests().length > before, '赦免后应转发上游'), 5000, '赦免后转发上游');
    });

    it('once 窗外：exemptUntil = 下一窗次结束（约 now+22 小时），明显晚于窗内', async () => {
        const r = await exemptReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-out', mode: 'once' });
        assert.equal(r.status, 200);
        const body = await r.json();
        const delta = body.exemptUntil - Date.now();
        assert.ok(delta > 18 * 3600e3 && delta < 30 * 3600e3, `窗外 once 的 exemptUntil 应≈下一窗次结束(now+22h),实际 ${delta}ms`);
        const inWin = await exemptReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-in', mode: 'once' });
        const inWinDelta = (await inWin.json()).exemptUntil - Date.now();
        assert.ok(body.exemptUntil > inWinDelta + 3600e3, '窗外的截止应比窗内晚至少 1 小时');
    });

    it('once 绑定不存在 → 404「未找到该绑定的高峰配置」（三层 level 各测一次）', async () => {
        for (const body of [
            { level: 'endpoint', key: 'e:/nope' },
            { level: 'mapping', key: 'm:/nope::x' },
            { level: 'backend', key: 'b:nope' },
        ]) {
            const r = await exemptReq(svc.baseUrl, ck, { ...body, mode: 'once' });
            assert.equal(r.status, 404, `${body.level} 未知绑定应 404`);
            assert.deepEqual(await r.json(), { error: '未找到该绑定的高峰配置' });
        }
    });

    it('mapping 层 once 豁免：命中该映射的 POST 放行', async () => {
        assert.equal((await postJson(svc.baseUrl, '/pe-map/c', { model: 'opus' })).status, 429, '前置：mapping 层应拦');
        const r = await exemptReq(svc.baseUrl, ck, { level: 'mapping', key: 'm:/pe-map::^opus$', mode: 'once' });
        assert.equal(r.status, 200);
        assert.ok((await r.json()).exemptUntil > Date.now(), 'exemptUntil 应为未来时刻');
        const before = mock.requests().length;
        assert.notEqual((await postJson(svc.baseUrl, '/pe-map/c', { model: 'opus' })).status, 429, 'mapping 层赦免后应放行');
        await h.waitFor(() => assert.ok(mock.requests().length > before, 'mapping 赦免后应转发上游'), 5000, 'mapping 赦免转发上游');
    });

    it('backend 层 once 豁免：后端峰生效的端点放行', async () => {
        assert.equal((await postJson(svc.baseUrl, '/pe-bk/c', { model: 'm' })).status, 429, '前置：backend 层应拦');
        const r = await exemptReq(svc.baseUrl, ck, { level: 'backend', key: 'b:bk', mode: 'once' });
        assert.equal(r.status, 200);
        assert.ok((await r.json()).exemptUntil > Date.now());
        const before = mock.requests().length;
        assert.notEqual((await postJson(svc.baseUrl, '/pe-bk/c', { model: 'm' })).status, 429, 'backend 层赦免后应放行');
        await h.waitFor(() => assert.ok(mock.requests().length > before, 'backend 赦免后应转发上游'), 5000, 'backend 赦免转发上游');
    });

    it('豁免只作用于本层：映射层被赦免后，端点层继续评估（仍 429）', async () => {
        assert.equal((await postJson(svc.baseUrl, '/pe-both/c', { model: 'sonnet' })).status, 429, '前置：细层应拦');
        const ex = await exemptReq(svc.baseUrl, ck, { level: 'mapping', key: 'm:/pe-both::^sonnet$', mode: 'once' });
        assert.equal(ex.status, 200);
        const r = await postJson(svc.baseUrl, '/pe-both/c', { model: 'sonnet' });
        assert.equal(r.status, 429, '映射层豁免后，端点层仍应拦');
        // 粗层也被赦免后才放行
        const ex2 = await exemptReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-both', mode: 'once' });
        assert.equal(ex2.status, 200);
        assert.notEqual((await postJson(svc.baseUrl, '/pe-both/c', { model: 'sonnet' })).status, 429, '两层都赦免后应放行');
    });
});

// ===========================================================================
// ④ 豁免 until：入参契约 + level/key/mode 校验 + sudo 门禁
// ===========================================================================
describe('高峰闸门契约：豁免 until 与入参校验', () => {
    let mock = null;
    let svc = null;
    let ck = null;
    const W = {};

    before(async () => {
        mock = await h.startMockUpstream([]);
        W.win = winOf(nowUtcMinute(), 50);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 30,
            backends: { up: { target: mock.baseUrl, protocol: 'openai' } },
            endpoints: [{ path: '/pe-u', default_backend: 'up', peak: { tz: 'UTC', windows: [W.win] } }],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENV_FILE: '', ENDPOINTS_FILE: '' },
        });
        ck = await loginSudo(svc.baseUrl);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('until 未来时刻：200 且 exemptUntil 原样透传用户给定时点，并跨窗次放行', async () => {
        const until = Date.now() + 3600e3;
        const r = await exemptReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-u', mode: 'until', until });
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.equal(body.ok, true);
        assert.equal(body.exemptUntil, until, 'until 模式应原样回显用户给定的时点');
        // 窗次结束时刻（约 now+51min）早于 until → 该赦免覆盖窗次结束之后
        const once = await exemptReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-u', mode: 'once' });
        const onceUntil = (await once.json()).exemptUntil;
        assert.ok(until > onceUntil, 'until 给定时点应晚于当前窗次结束（跨窗次）');
        assert.notEqual((await postJson(svc.baseUrl, '/pe-u/c', { model: 'm' })).status, 429, 'until 赦免后应放行');
    });

    it('until 过去时刻 / 非数值 → 400「until 须为大于当前时刻的数值（epoch ms）」', async () => {
        const cases = [
            { label: '过去时刻', until: Date.now() - 1000 },
            { label: '字符串数值', until: '123' },
            { label: '非数值串', until: 'x' },
            { label: 'null', until: null },
            { label: '布尔', until: true },
        ];
        for (const c of cases) {
            const r = await exemptReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-u', mode: 'until', until: c.until });
            assert.equal(r.status, 400, `${c.label} 应 400`);
            assert.deepEqual(await r.json(), { error: 'until 须为大于当前时刻的数值（epoch ms）' }, `${c.label} 错误文案`);
        }
    });

    it('level/key 非法 → 400「level 须为 backend|endpoint|mapping，key 须为非空字符串」（exempt 与 revoke 同款）', async () => {
        const bad = [
            { label: 'level 非枚举', body: { level: 'bogus', key: 'e:/pe-u', mode: 'once' } },
            { label: 'level 缺失', body: { key: 'e:/pe-u', mode: 'once' } },
            { label: 'key 空串', body: { level: 'endpoint', key: '', mode: 'once' } },
            { label: 'key 非字符串', body: { level: 'endpoint', key: 123, mode: 'once' } },
            { label: 'key 缺失', body: { level: 'endpoint', mode: 'once' } },
        ];
        for (const c of bad) {
            const r = await exemptReq(svc.baseUrl, ck, c.body);
            assert.equal(r.status, 400, `exempt ${c.label} 应 400`);
            assert.deepEqual(await r.json(), { error: 'level 须为 backend|endpoint|mapping，key 须为非空字符串' }, `exempt ${c.label} 错误文案`);
            const rv = await revokeReq(svc.baseUrl, ck, c.body);
            assert.equal(rv.status, 400, `revoke ${c.label} 应 400`);
            assert.deepEqual(await rv.json(), { error: 'level 须为 backend|endpoint|mapping，key 须为非空字符串' }, `revoke ${c.label} 错误文案`);
        }
    });

    it('mode 非法或缺失 → 400「mode 须为 once|until」', async () => {
        for (const body of [
            { level: 'endpoint', key: 'e:/pe-u', mode: 'bogus' },
            { level: 'endpoint', key: 'e:/pe-u' },
        ]) {
            const r = await exemptReq(svc.baseUrl, ck, body);
            assert.equal(r.status, 400, '非法/缺失 mode 应 400');
            assert.deepEqual(await r.json(), { error: 'mode 须为 once|until' });
        }
    });

    it('until 模式不查绑定：可对不存在的键预授未来时点（200），但 GET config 即被惰性清理', async () => {
        const until = Date.now() + 600e3;
        const r = await exemptReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/ghost', mode: 'until', until });
        assert.equal(r.status, 200, 'until 模式不查绑定，应 200');
        assert.equal((await r.json()).exemptUntil, until);
        const cfg = await getConfig(svc.baseUrl, ck);
        const keys = (cfg.peak.bindings || []).map(b => b.key);
        assert.ok(!keys.includes('e:/ghost'), '未被任何绑定引用的预授键应在 GET config 时被惰性清理');
    });

    it('无 sudo → 403（exempt 与 revoke 同款门禁）', async () => {
        const noSudo = await fetch(`${svc.baseUrl}/_admin/api/peak/exempt`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ck.admin },
            body: JSON.stringify({ level: 'endpoint', key: 'e:/pe-u', mode: 'once' }),
        });
        assert.equal(noSudo.status, 403, '无 sudo 提权应 403');
        const noSudoRevoke = await fetch(`${svc.baseUrl}/_admin/api/peak/revoke`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ck.admin },
            body: JSON.stringify({ level: 'endpoint', key: 'e:/pe-u' }),
        });
        assert.equal(noSudoRevoke.status, 403, '无 sudo 提权应 403');
    });
});

// ===========================================================================
// ⑤ 撤销：幂等 + mode 回显清洗 + 换行 key 防护
// ===========================================================================
describe('高峰闸门契约：撤销的幂等与审计回显', () => {
    let mock = null;
    let svc = null;
    let ck = null;
    const W = {};

    before(async () => {
        mock = await h.startMockUpstream([]);
        W.win = winOf(nowUtcMinute(), 50);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 40,
            backends: { up: { target: mock.baseUrl, protocol: 'openai' } },
            endpoints: [{ path: '/pe-r', default_backend: 'up', peak: { tz: 'UTC', windows: [W.win] } }],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENV_FILE: '', ENDPOINTS_FILE: '' },
        });
        ck = await loginSudo(svc.baseUrl);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('撤销幂等：从无赦免的键撤销亦 200，且重复撤销仍 200', async () => {
        const r1 = await revokeReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/never-exempted' });
        assert.equal(r1.status, 200);
        assert.deepEqual(await r1.json(), { ok: true });
        const r2 = await revokeReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/never-exempted' });
        assert.equal(r2.status, 200, '重复撤销应幂等');
        assert.deepEqual(await r2.json(), { ok: true });
    });

    it('撤销后复拦：先赦免放行，撤销后回到 429', async () => {
        assert.equal((await postJson(svc.baseUrl, '/pe-r/c', { model: 'm' })).status, 429, '前置：应被拦');
        const ex = await exemptReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-r', mode: 'once' });
        assert.equal(ex.status, 200);
        assert.notEqual((await postJson(svc.baseUrl, '/pe-r/c', { model: 'm' })).status, 429, '赦免后应放行');
        const rv = await revokeReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-r' });
        assert.equal(rv.status, 200);
        assert.equal((await postJson(svc.baseUrl, '/pe-r/c', { model: 'm' })).status, 429, '撤销后应复拦');
    });

    it('mode 回显清洗：非法 mode 仍 200，审计行 mode 记为 "-"', async () => {
        const before = auditLines(svc.stdout()).length;
        const r = await revokeReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-r', mode: { evil: 1 } });
        assert.equal(r.status, 200, 'revoke 不校验 mode');
        assert.deepEqual(await r.json(), { ok: true });
        await h.waitFor(() => assert.ok(auditLines(svc.stdout()).length > before, '应产生一行审计'), 5000, '审计行');
        const line = auditLines(svc.stdout()).filter(l => l.includes('revoke') && l.includes('e:/pe-r')).pop();
        assert.ok(line, '应含 revoke 审计行');
        assert.match(line, /mode=-(\s|$)/, `非法 mode 应回显为 -,实际行: ${line}`);
    });

    it('合法 mode 照原样回显（once / until）', async () => {
        await revokeReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-r', mode: 'once' });
        await revokeReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-r', mode: 'until' });
        const lines = auditLines(svc.stdout()).filter(l => l.includes('revoke') && l.includes('e:/pe-r'));
        assert.ok(lines.some(l => /mode=once(\s|$)/.test(l)), 'mode=once 应原样回显');
        assert.ok(lines.some(l => /mode=until(\s|$)/.test(l)), 'mode=until 应原样回显');
    });

    it('换行 key 不伪造审计行：清洗后与审计同处一行', async () => {
        const before = auditLines(svc.stdout()).length;
        const r = await revokeReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/pe-r\nFORGED audit line', mode: 'once' });
        assert.equal(r.status, 200, '换行 key 应幂等 200，不得崩溃');
        await h.waitFor(() => assert.ok(auditLines(svc.stdout()).length > before, '应产生一行审计'), 5000, '审计行');
        const lines = svc.stdout().split('\n');
        const forged = lines.filter(l => l.includes('FORGED audit line'));
        assert.equal(forged.length, 1, 'FORGED 文本只应出现在一行内');
        assert.ok(forged[0].includes('高峰赦免审计'), 'FORGED 文本须与审计行同行（断行即伪造）');
        assert.ok(forged[0].includes('key=e:/pe-r FORGED audit line'), `key 应被清洗成同行空格分隔,实际: ${forged[0]}`);
    });
});

// ===========================================================================
// ⑥ config 里 peak.bindings 的呈现
// ===========================================================================
describe('高峰闸门契约：GET config 的 peak.bindings 呈现', () => {
    let mock = null;
    let envSvc = null;   // 无 ENDPOINTS_FILE → endpoint/mapping 来源标 env
    let fileSvc = null;  // 有 ENDPOINTS_FILE → endpoint/mapping 来源标 file
    let tmp = null;
    let ckEnv = null;
    let ckFile = null;
    const W = {};

    before(async () => {
        mock = await h.startMockUpstream([]);
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-peak-api-'));
        const m = nowUtcMinute();
        W.win = winOf(m, 50);
        const peakOf = () => ({ tz: 'UTC', windows: [W.win] });

        // --- env 形态实例：ENDPOINTS 走进程 env，无 ENDPOINTS_FILE ---
        envSvc = await h.startService({
            mock,
            portBase: PORT_BASE + 50,
            backends: {
                up: { target: mock.baseUrl, protocol: 'openai' },
                'cf-bk': { target: mock.baseUrl, protocol: 'openai', peak: peakOf() },
            },
            endpoints: [
                { path: '/cf-ep', default_backend: 'up', peak: peakOf() },
                {
                    path: '/cf-map', default_backend: 'up',
                    mappings: [{ pattern: '^opus$', target_backend: 'up', peak: peakOf() }],
                },
                { path: '/cf-bk', default_backend: 'cf-bk' },
                { path: '/cf-plain', default_backend: 'up' },
            ],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENV_FILE: '', ENDPOINTS_FILE: '' },
        });
        ckEnv = await loginSudo(envSvc.baseUrl);

        // --- file 形态实例：ENDPOINTS_FILE 供端点与 backendPeaks ---
        const epFile = path.join(tmp, 'endpoints.json');
        fs.writeFileSync(epFile, JSON.stringify({
            endpoints: [
                { path: '/cf-ep', default_backend: 'up', peak: peakOf() },
                {
                    path: '/cf-map', default_backend: 'up',
                    mappings: [{ pattern: '^opus$', target_backend: 'up', peak: peakOf() }],
                },
                { path: '/cf-bk', default_backend: 'cf-bk' },
                { path: '/cf-bkfile', default_backend: 'cf-bkfile' },
            ],
            // 文件赋峰的后端：cf-bkfile（env 层无峰）；cf-bk 的 env 峰被文件顶替（文件未给峰）
            backendPeaks: { 'cf-bkfile': peakOf() },
        }, null, 2));
        fileSvc = await h.startService({
            mock,
            portBase: PORT_BASE + 60,
            backends: {
                up: { target: mock.baseUrl, protocol: 'openai' },
                'cf-bk': { target: mock.baseUrl, protocol: 'openai', peak: peakOf() },
                'cf-bkfile': { target: mock.baseUrl, protocol: 'openai' },
            },
            env: {
                ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENV_FILE: '', ENDPOINTS_FILE: epFile,
            },
        });
        ckFile = await loginSudo(fileSvc.baseUrl);
    });

    after(async () => {
        if (envSvc) await envSvc.stop();
        if (fileSvc) await fileSvc.stop();
        if (mock) await mock.close();
        if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('env 形态：endpoint/mapping 来源标 env，label 形态为路径与「路径 :: pattern」', async () => {
        const cfg = await getConfig(envSvc.baseUrl, ckEnv);
        const b = cfg.peak.bindings;
        const ep = b.find(x => x.level === 'endpoint' && x.key === 'e:/cf-ep');
        assert.ok(ep, '应含 endpoint 绑定');
        assert.equal(ep.source, 'env', '无 ENDPOINTS_FILE 时端点 peak 来源标 env');
        assert.equal(ep.effective, true);
        assert.equal(ep.label, '/cf-ep', 'endpoint 层 label 为端点路径');
        const mp = b.find(x => x.level === 'mapping' && x.key === 'm:/cf-map::^opus$');
        assert.ok(mp, '应含 mapping 绑定');
        assert.equal(mp.label, '/cf-map :: ^opus$', 'mapping 层 label 为「路径 :: pattern」');
        assert.equal(mp.source, 'env');
        const bk = b.find(x => x.level === 'backend' && x.key === 'b:cf-bk');
        assert.ok(bk, '应含 backend 绑定');
        assert.equal(bk.label, 'cf-bk', 'backend 层 label 为后端 id');
        assert.equal(bk.source, 'env', 'env 模式下后端峰来源标 env');
        assert.equal(bk.effective, true);
    });

    it('file 形态：endpoint/mapping 来源标 file；后端峰 effective/source 分别为 file 与 env(被顶替)', async () => {
        const cfg = await getConfig(fileSvc.baseUrl, ckFile);
        const b = cfg.peak.bindings;
        const ep = b.find(x => x.level === 'endpoint' && x.key === 'e:/cf-ep');
        assert.ok(ep, '应含 endpoint 绑定');
        assert.equal(ep.source, 'file', 'ENDPOINTS_FILE 可用时端点 peak 来源标 file');
        assert.equal(ep.effective, true);
        const mp = b.find(x => x.level === 'mapping' && x.key === 'm:/cf-map::^opus$');
        assert.equal(mp.source, 'file', 'mapping 层来源同样随 ENDPOINTS_FILE');
        const bkFile = b.find(x => x.level === 'backend' && x.key === 'b:cf-bkfile');
        assert.ok(bkFile, '文件 backendPeaks 赋峰的后端应出现在 bindings');
        assert.equal(bkFile.source, 'file');
        assert.equal(bkFile.effective, true);
        const bkEnv = b.find(x => x.level === 'backend' && x.key === 'b:cf-bk');
        assert.ok(bkEnv, '被文件顶替的 env peak 后端应仍出现在 bindings');
        assert.equal(bkEnv.source, 'env');
        assert.equal(bkEnv.effective, false, '被文件顶替的 env peak 标不生效');
    });

    it('被文件顶替的 env peak 不拦请求（计费安全的反向断言）', async () => {
        const before = mock.requests().length;
        const r = await postJson(fileSvc.baseUrl, '/cf-bk/c', { model: 'm' });
        assert.notEqual(r.status, 429, '被文件顶替的 env peak 不得拦请求');
        await h.waitFor(() => assert.ok(mock.requests().length > before, '应转发上游'), 5000, '被顶替后端转发上游');
    });

    it('bindings 出参字段：tz/tzRaw/windowsRaw/spillMin/holiday/exemptUntil', async () => {
        const cfg = await getConfig(envSvc.baseUrl, ckEnv);
        const ep = cfg.peak.bindings.find(x => x.key === 'e:/cf-ep');
        assert.equal(ep.tz, 'UTC');
        assert.equal(ep.tzRaw, 'UTC');
        assert.deepEqual(ep.windowsRaw, [W.win], 'windowsRaw 应回显配置的原始 HH:MM');
        assert.equal(ep.spillMin, 1, 'spillMin 缺省物化为 1');
        assert.ok(!('holiday' in ep), '未配 holiday 时不应出现该字段');
        assert.equal(ep.exemptUntil, 0, '无赦免时 exemptUntil 为 0');
    });

    it('未配 holiday 的绑定不带 holiday 字段', async () => {
        const cfg = await getConfig(envSvc.baseUrl, ckEnv);
        const mp = cfg.peak.bindings.find(x => x.key === 'm:/cf-map::^opus$');
        assert.ok(!('holiday' in mp), '未配 holiday 的映射不应带该字段');
        const ep = cfg.peak.bindings.find(x => x.key === 'e:/cf-ep');
        assert.ok(!('holiday' in ep), '未配 holiday 的端点不应带该字段');
    });
});

// ===========================================================================
// ⑥' 豁免后 config 回填 exemptUntil 正值
// ===========================================================================
describe('高峰闸门契约：豁免后 config 的 exemptUntil 回填', () => {
    let mock = null;
    let svc = null;
    let ck = null;

    before(async () => {
        mock = await h.startMockUpstream([]);
        const win = winOf(nowUtcMinute(), 50);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 70,
            backends: { up: { target: mock.baseUrl, protocol: 'openai' } },
            endpoints: [{ path: '/ex-ep', default_backend: 'up', peak: { tz: 'UTC', windows: [win] } }],
            env: { ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENV_FILE: '', ENDPOINTS_FILE: '' },
        });
        ck = await loginSudo(svc.baseUrl);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('once 赦免后对应条目的 exemptUntil 回填为有效 epoch（0 才表示无赦免）', async () => {
        const before = await getConfig(svc.baseUrl, ck);
        assert.equal(before.peak.bindings.find(b => b.key === 'e:/ex-ep').exemptUntil, 0, '赦免前应为 0');
        const r = await exemptReq(svc.baseUrl, ck, { level: 'endpoint', key: 'e:/ex-ep', mode: 'once' });
        assert.equal(r.status, 200);
        const exemptUntil = (await r.json()).exemptUntil;
        const after = await getConfig(svc.baseUrl, ck);
        const entry = after.peak.bindings.find(b => b.key === 'e:/ex-ep');
        assert.ok(entry, '应含该绑定条目');
        assert.equal(entry.exemptUntil, exemptUntil, 'config 回填的 exemptUntil 应与豁免接口回显一致');
        assert.ok(entry.exemptUntil > Date.now(), '回填值应为未来时刻');
    });
});

// ===========================================================================
// ⑦ holiday:'cn' 端到端：休息日放行 / 工作日照拦
// ===========================================================================
describe('高峰闸门契约：holiday:"cn" 的端到端过滤', () => {
    let mock = null;
    let restSvc = null;  // 今天登记为休息日 → 放行
    let workSvc = null;  // 今天登记为工作日 → 照拦
    let ckRest = null;
    let ckWork = null;
    const tmp = [];

    // 写本地节假日数据源目录：当年把「今天」登记为指定休息/工作状态
    function writeHolidayDir(isOffDay) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-peak-hol-'));
        tmp.push(dir);
        const utcYear = new Date().getUTCFullYear();
        const todayUtc = new Date().toISOString().slice(0, 10);
        const years = new Set([utcYear - 1, utcYear, utcYear + 1, new Date().getFullYear(), new Date().getFullYear() + 1]);
        for (const y of years) {
            const days = [{ name: '测试日', date: `${y}-01-01`, isOffDay: false }];
            if (todayUtc.startsWith(String(y))) days.push({ name: '今天', date: todayUtc, isOffDay });
            fs.writeFileSync(path.join(dir, `${y}.json`), JSON.stringify({ days }));
        }
        return dir;
    }

    before(async () => {
        mock = await h.startMockUpstream([]);
        const win = winOf(nowUtcMinute(), 50);
        const peak = { tz: 'UTC', holiday: 'cn', windows: [win] };
        const restDir = writeHolidayDir(true);
        const workDir = writeHolidayDir(false);
        const common = {
            mock, portBase: PORT_BASE + 80,
            backends: { up: { target: mock.baseUrl, protocol: 'openai' } },
            endpoints: [{ path: '/hol', default_backend: 'up', peak }],
        };
        restSvc = await h.startService({
            ...common,
            env: {
                ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENV_FILE: '', ENDPOINTS_FILE: '',
                HOLIDAY_CN_SOURCE: restDir,
            },
        });
        workSvc = await h.startService({
            ...common,
            // 基址必须与 restSvc 不同：harness 按基址登记占用，同段并发直接报错；
            // 相距 20 正是 harness startService 的 maxAttempts 默认值（tests/helpers/mock-harness.js
            // 的 opts.portAttempts || 20）：restSvc 绑定失败重试最多向后占 20 个端口，段距 ≥ 20
            // 才不闯进本段。非硬保证：真撞端口由 findFreePort 跳过占用端口 + EADDRINUSE 重试兜底
            portBase: PORT_BASE + 100,
            env: {
                ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENV_FILE: '', ENDPOINTS_FILE: '',
                HOLIDAY_CN_SOURCE: workDir,
            },
        });
        ckRest = await loginSudo(restSvc.baseUrl);
        ckWork = await loginSudo(workSvc.baseUrl);
        // 等节假日日历就绪（后台异步拉取；未就绪时按「未知照拦」降级）
        for (const [base, ck] of [[restSvc.baseUrl, ckRest], [workSvc.baseUrl, ckWork]]) {
            await h.waitFor(async () => {
                const cfg = await getConfig(base, ck);
                assert.ok(cfg.holiday.ready, '节假日日历应就绪');
                assert.ok(cfg.holiday.years.some(y => y.year === new Date().getUTCFullYear()), '应含当年数据');
            }, 10000, '节假日日历就绪');
        }
    });

    after(async () => {
        if (restSvc) await restSvc.stop();
        if (workSvc) await workSvc.stop();
        if (mock) await mock.close();
        for (const d of tmp) fs.rmSync(d, { recursive: true, force: true });
    });

    it('休息日：窗口内也放行（不 429）', async () => {
        const before = mock.requests().length;
        const r = await postJson(restSvc.baseUrl, '/hol/c', { model: 'm' });
        assert.notEqual(r.status, 429, '休息日应放行');
        await h.waitFor(() => assert.ok(mock.requests().length > before, '休息日应转发上游'), 5000, '休息日转发上游');
    });

    it('工作日：窗口内照拦 429（且上游零转发）', async () => {
        const before = mock.requests().length;
        const r = await postJson(workSvc.baseUrl, '/hol/c', { model: 'm' });
        assert.equal(r.status, 429, '工作日应照拦');
        await new Promise(res => setTimeout(res, 300));
        assert.equal(mock.requests().length, before, '工作日被拦时不得转发上游');
    });

    it('holiday:"cn" 的绑定带 holiday 字段（面板据此渲染徽标）', async () => {
        const cfg = await getConfig(workSvc.baseUrl, ckWork);
        const entry = cfg.peak.bindings.find(b => b.key === 'e:/hol');
        assert.ok(entry, '应含该端点的绑定条目');
        assert.equal(entry.holiday, 'cn', 'holiday:"cn" 的绑定应带 holiday 字段');
        assert.equal(entry.spillMin, 1, 'spillMin 缺省物化为 1');
    });
});

// ===========================================================================
// ⑧ PUT /_admin/api/endpoints 整体替换：未提交的 peak 被清空 → 闸门随之失效
// ===========================================================================
describe('高峰闸门契约：PUT endpoints 整体替换清空 peak', () => {
    let mock = null;
    let svc = null;
    let ck = null;
    let epFile = null;
    let tmp = null;
    const W = {};

    before(async () => {
        mock = await h.startMockUpstream([]);
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-peak-api-put-'));
        epFile = path.join(tmp, 'endpoints.json');
        const m = nowUtcMinute();
        W.win = winOf(m, 50);
        const peak = { tz: 'UTC', windows: [W.win] };
        fs.writeFileSync(epFile, JSON.stringify({
            endpoints: [
                { path: '/hp-ep', default_backend: 'up', peak },
                { path: '/hp-bk', default_backend: 'hp-bk' },
            ],
            backendPeaks: { 'hp-bk': peak },
        }, null, 2));
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 90,
            backends: {
                up: { target: mock.baseUrl, protocol: 'openai' },
                'hp-bk': { target: mock.baseUrl, protocol: 'openai' },
            },
            env: {
                ADMIN_PASSWORD: PASSWORD, SUDO_PASSWORD: SUDO_PASS, ENV_FILE: '', ENDPOINTS_FILE: epFile,
            },
        });
        ck = await loginSudo(svc.baseUrl);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('整体替换语义：未提交 peak 的端点与空 backendPeaks 清空后，闸门不再拦', async () => {
        assert.equal((await postJson(svc.baseUrl, '/hp-ep/c', { model: 'm' })).status, 429, '前置：端点层应拦');
        assert.equal((await postJson(svc.baseUrl, '/hp-bk/c', { model: 'm' })).status, 429, '前置：后端层应拦');

        const cfg = await getConfig(svc.baseUrl, ck);
        const put = await fetch(`${svc.baseUrl}/_admin/api/endpoints`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Cookie: cookieOf(ck) },
            body: JSON.stringify({
                rev: cfg.rev,
                // 端点元素不带 peak → 该端点不再被拦；backendPeaks 传空对象 → 后端峰被清空
                endpoints: [
                    { path: '/hp-ep', default_backend: 'up' },
                    { path: '/hp-bk', default_backend: 'hp-bk' },
                ],
                backendPeaks: {},
            }),
        });
        assert.equal(put.status, 200, `PUT 应 200: ${await put.text()}`);

        const disk = JSON.parse(fs.readFileSync(epFile, 'utf8'));
        assert.ok(!disk.endpoints.find(e => e.path === '/hp-ep').peak, '落盘的端点应已无 peak 字段');
        assert.deepEqual(disk.backendPeaks, {}, '落盘的 backendPeaks 应为空对象');

        const before = mock.requests().length;
        assert.notEqual((await postJson(svc.baseUrl, '/hp-ep/c', { model: 'm' })).status, 429, '端点 peak 被清空后不应再拦');
        assert.notEqual((await postJson(svc.baseUrl, '/hp-bk/c', { model: 'm' })).status, 429, '后端峰被清空后不应再拦');
        await h.waitFor(() => assert.ok(mock.requests().length > before + 1, '两笔请求都应转发上游'), 5000, '清空后转发上游');
    });
});
