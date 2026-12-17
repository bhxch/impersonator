# 抓包默认不截断（CAPTURE_MAX_BODY 默认 -1）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 抓包默认完整收集各侧报文：`CAPTURE_MAX_BODY` 默认改为 `-1`（不截断），显式设正值仍可按上限截断。

**Architecture:** 只改配置层（`src/config.js` 的 `intEnv` 增加 `-1` 哨兵允许）、文档与测试；运行期 `attachTee` 与各截断判断早已按 `maxBody > 0` 支持不截断，不改 `src/impersonator.js`。

**Tech Stack:** Bun 1.4.5 运行 `src/impersonator.js`；测试用 bun test（`node:test` 写法）。

**Spec:** `docs/superpowers/specs/2026-12-17-capture-max-body-design.md`

## Global Constraints

- `CAPTURE_MAX_BODY` 默认值 `-1`，表示不截断
- 正值合法区间 `[1024, 104857600]`（字节），作为截断上限
- 其他值（`0`、`1..1023`、越界、非严格整数）按既有 strict 口径 warn 并回退默认 `-1`
- 不改运行期抓包收集逻辑（`src/impersonator.js`）
- 测试命令：`bun test --timeout 60000 <files>`；全量 `npm test`（bun runner，期望 0 fail）
- 提交遵循 Conventional Commits，why 在前，原子化

## Review Focus

- `intEnv` 的 `-1` 必须原样返回，不能被 `Math.min/Math.max` 钳成 `1024` —— Task 1 单测覆盖。
- 非 `CAPTURE_MAX_BODY` 的 `intEnv` 调用方（`LOG_BUFFER_SIZE` / `CAPTURE_MAX_FILE_SIZE` / `CAPTURE_KEEP_DAYS`）行为不变 —— Task 1 既有用例覆盖。
- 显式 `CAPTURE_MAX_BODY=-1` 时请求体/响应体均超旧默认 1MB，仍完整入记录且两侧 `Truncated=false` —— Task 1 集成用例覆盖。
- 非法值（`0` / `1..1023` / 越界 / 尾部垃圾）不能悄悄生效，必须回退 `-1` 并 warn —— Task 1 单测覆盖。
- 文档三处（env 示例 / README 中英文）默认值与内存上界口径一致（默认不限时无固定上界）—— Task 2 覆盖。

---

### Task 1: `CAPTURE_MAX_BODY` 默认 `-1`、接受 `-1` 哨兵（配置层 + 单测 + 集成回归）

**Files:**
- Modify: `src/config.js:112-127`（`intEnv`）、`src/config.js:183`（`buildConfig` 的 `maxBody` 行）
- Modify: `tests/unit/reload.test.js:180-190`（既有断言）、`buildConfig` describe 内新增用例
- Test: `tests/integration/capture-api-integration.test.js`（文件末尾追加新 describe）

**Interfaces:**
- Consumes: 无
- Produces: `config.buildConfig(env).capture.maxBody: number` —— `-1` 不截断；正值为截断上限（`[1024, 104857600]`）；其他输入回退 `-1` 并 warn。`intEnv(raw, def, min, max, name, strict, allowUnlimited = false)`：`allowUnlimited` 为真时值 `-1` 原样返回，不参与 `[min,max]` 校验与钳制。

- [ ] **Step 1: 写失败单测（tests/unit/reload.test.js）**

把「新增字段」用例里的默认期望改为 `-1`：

```js
        assert.deepEqual(cfg.capture, { dir: '/tmp/cap', maxBody: -1,   // 999 非法回退默认(-1 不截断)
            maxFileSize: 104857600, keepDays: 365 });       // abc 回退默认; 9999 钳上界
```

在 `describe('buildConfig', ...)` 内（「新增字段」用例之后）新增：

```js
    it('CAPTURE_MAX_BODY: 默认 -1 不截断；-1 与正值合法；其余非法回退 -1 并 warn', () => {
        assert.equal(config.buildConfig({}).capture.maxBody, -1, '未设置默认 -1（不截断）');
        assert.equal(config.buildConfig({ CAPTURE_MAX_BODY: '-1' }).capture.maxBody, -1, '-1 原样返回');
        assert.equal(config.buildConfig({ CAPTURE_MAX_BODY: '1024' }).capture.maxBody, 1024, '下界正值合法');
        assert.equal(config.buildConfig({ CAPTURE_MAX_BODY: '104857600' }).capture.maxBody, 104857600, '上界正值合法');

        const origWarn = console.warn;
        const warns = [];
        console.warn = (m) => warns.push(String(m));
        let bad;
        try {
            bad = ['0', '1023', '104857601', '10MB', '1e6']
                .map(v => config.buildConfig({ CAPTURE_MAX_BODY: v }).capture.maxBody);
        } finally {
            console.warn = origWarn;
        }
        assert.deepEqual(bad, [-1, -1, -1, -1, -1], '非法/越界值回退默认 -1');
        assert.equal(warns.length, 5, '每个非法值各发一条回退告警');
        assert.ok(warns.every(m => m.includes('CAPTURE_MAX_BODY')), '告警应点名 CAPTURE_MAX_BODY');
    });
```

- [ ] **Step 2: 写失败集成回归（tests/integration/capture-api-integration.test.js 末尾追加）**

```js
describe('CAPTURE_MAX_BODY=-1：不截断（超旧默认 1MB 的四侧全量收集，截断标记不误报）', () => {
    const { tmp, dir } = newCaptureDir('imp-capapi-unlimited-');
    const BIG_KB = 1200;                    // > 旧默认 1MB：旧配置下必被截断
    let mock = null;
    let svc = null;
    let admin = '';
    let sudo = '';

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE,
            env: {
                CAPTURE_DIR: dir,
                CAPTURE_MAX_BODY: '-1',     // 显式写 -1：不依赖宿主环境未设该变量
                ADMIN_PASSWORD: PASSWORD,
                SUDO_PASSWORD: SUDO_PASS,
            },
            endpoints: [{ path: '/plain', default_backend: 'mock', protocol: 'openai' }],
        });
        admin = await h.login(svc.baseUrl, PASSWORD);
        sudo = await h.sudo(svc.baseUrl, SUDO_PASS);
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('请求体与响应体均超 1MB：完整入记录，两侧 Truncated 均为 false', async () => {
        const on = await fetch(`${svc.baseUrl}/_admin/api/capture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `${admin}; ${sudo}` },
            body: JSON.stringify({ durationMin: 5 }),
        });
        assert.equal(on.status, 200, '开窗应 200');

        const bigReq = JSON.stringify({ model: 'gpt-4', messages: [{ role: 'user', content: 'q'.repeat(BIG_KB * 1024) }] });
        const bigRes = await fetch(`${svc.baseUrl}/plain/v1/__big?kb=${BIG_KB}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bigReq,
        });
        assert.equal(bigRes.status, 200, '大响应请求应被转发');
        const resText = await bigRes.text();
        assert.ok(Buffer.byteLength(resText, 'utf8') > 1048576, '夹具：响应应超过旧默认 1MB');
        assert.ok(Buffer.byteLength(bigReq, 'utf8') > 1048576, '夹具：请求应超过旧默认 1MB');

        const fl = await fetch(`${svc.baseUrl}/_admin/api/capture/flush`, {
            method: 'POST', headers: { Cookie: `${admin}; ${sudo}` },
        });
        assert.equal(fl.status, 200);
        const { flushed } = await fl.json();
        assert.ok(flushed && flushed.name, 'flush 应回落盘文件名');

        const recs = await readCaptureFile(path.join(dir, flushed.name));
        const rec = recs.find(r => r.path === '/plain/v1/__big');
        assert.ok(rec, '落盘文件里应有该记录');

        assert.equal(rec.requestBodyTruncated, false, '不限时请求侧不得报截断');
        assert.equal(rec.responseBodyTruncated, false, '不限时响应侧不得报截断');
        assert.equal(rec.requestBody, bigReq, '请求侧应完整入记录（与入站原文一致）');
        assert.equal(rec.responseBody, resText, '响应侧应完整入记录');
        assert.equal(rec.responseBodyBytes, Buffer.byteLength(resText, 'utf8'), '字节数应与完整响应一致');
    });
});
```

- [ ] **Step 3: 跑测确认失败**

Run: `bun test --timeout 60000 tests/unit/reload.test.js tests/integration/capture-api-integration.test.js`
Expected: 新增用例失败——单测得到 `1048576` 而非 `-1`；集成用例 `requestBodyTruncated` 为 `true` / 正文被截到 1MB；既有「新增字段」用例也因 `maxBody` 仍为 `1048576` 失败。

- [ ] **Step 4: 改 `src/config.js`**

`intEnv` 改为（同时更新上方注释：`allowUnlimited` 允许 `-1` 原样返回，不受 `[min,max]` 约束与钳制）：

```js
function intEnv(raw, def, min, max, name, strict, allowUnlimited = false) {
    if (raw === undefined) return def;
    // 严格整数形态校验:parseInt 宽松('100abc'→100、'1e3'→1),先以正则拒尾部垃圾再解析
    const v = /^-?\d+$/.test(raw) ? parseInt(raw, 10) : NaN;
    const isUnlimited = allowUnlimited && v === -1;
    if (Number.isNaN(v) || (strict && !isUnlimited && (v < min || v > max))) {
        console.warn(`[${new Date().toISOString()}] 配置 ${name}=${raw} 无效,回退默认 ${def}`);
        return def;
    }
    if (isUnlimited) return -1; // 不截断哨兵：原样返回，不进钳制
    return Math.min(Math.max(v, min), max);
}
```

`src/config.js:183` 的 `maxBody` 行改为：

```js
        maxBody: intEnv(env.CAPTURE_MAX_BODY, -1, 1024, 104857600, 'CAPTURE_MAX_BODY', true, true),
```

- [ ] **Step 5: 跑目标测试确认通过**

Run: `bun test --timeout 60000 tests/unit/reload.test.js tests/integration/capture-api-integration.test.js`
Expected: PASS，0 fail。

- [ ] **Step 6: 跑全量测试**

Run: `npm test`
Expected: 全绿（0 fail；原 919 条 + 新增 2 条）。

- [ ] **Step 7: 提交**

```bash
git add src/config.js tests/unit/reload.test.js tests/integration/capture-api-integration.test.js
git commit -m "feat(capture): CAPTURE_MAX_BODY 默认 -1 不截断并接受 -1 哨兵

默认 1MB 会截断三侧报文、与上游请求体不截断的口径不一致；
-1 为不截断哨兵，正值仍作截断上限，非法值按既有口径回退默认。"
```

---

### Task 2: 文档同步（默认值与内存上界口径）

**Files:**
- Modify: `impersonator.env.example:115-125` 与 `#CAPTURE_MAX_BODY=1048576` 行
- Modify: `README.md:118-119`
- Modify: `README.en.md:103-104`

**Interfaces:**
- Consumes: Task 1 的语义（默认 `-1` 不截断；正值截断）
- Produces: 无代码接口

- [ ] **Step 1: 改 `impersonator.env.example`**

`CAPTURE_MAX_BODY` 注释段替换为：

```
# CAPTURE_MAX_BODY：单侧报文最大收集字节数（请求体/响应体/客户端响应体各算一侧）；
#   默认 -1 即不截断（全量收集，内存随流量增长）；设正值则截断，合法区间
#   [1024,104857600]；非法或越界回退默认(-1)。超出部分只计数不落盘并标记截断。
#   ⚠️ 协议转换场景的上游请求体**不受此上限约束**（存的是转换后的完整 body，
#   只受入站读体 100MB 上限约束）→ 内存上界按四侧算，详见 README「抓包」段
```

示例默认值行改为：

```
#CAPTURE_MAX_BODY=-1
```

- [ ] **Step 2: 改 `README.md:118-119`**

`**落盘**` 一条中：
`CAPTURE_MAX_BODY`（默认 1MB）截断单侧报文。
改为：
`CAPTURE_MAX_BODY` 默认 `-1` 不截断（完整收集各侧报文），显式设正值（`[1024, 104857600]` 字节）则截断单侧报文并标记。

`**内存上界**` 一条整条替换为：

```
- **内存上界**：落盘写队列最多暂存 64 条未落盘记录（超限丢新记录并告警一次）。单条记录最多**四侧** body 并存：请求体 / 响应体 / 客户端响应体三侧受 `CAPTURE_MAX_BODY` 约束（默认 `-1` 不截断，完整驻留），而**上游请求体不截断**（存的是协议转换后的完整 body，量级受入站读体的 100MB 上限约束）。默认不截断时没有固定内存上界（随实际流量增长）；**需要上界时显式设 `CAPTURE_MAX_BODY` 为正字节数**：协议转换部署下单条最坏 ≈ 3 × `CAPTURE_MAX_BODY` + 100MB，队列最坏 ≈ 64 × (3 × `CAPTURE_MAX_BODY` + 100MB)（设为 1MB 时约 6.6GB；100MB 时约 25.6GB）——调大前先掂量内存预算。直连部署无客户端侧与上游请求体，最坏 ≈ 64 × 2 × `CAPTURE_MAX_BODY`
```

- [ ] **Step 3: 改 `README.en.md:103-104`**

`**On disk**` 一条中：
`CAPTURE_MAX_BODY` (1MB by default) truncates each side of a record.
改为：
`CAPTURE_MAX_BODY` defaults to `-1` (no truncation: every side is captured in full); set it to a positive number of bytes (`[1024, 104857600]`) to truncate each side and flag it.

`**Memory bound**` 一条整条替换为：

```
- **Memory bound**: the disk write queue holds at most 64 pending records (once full, new records are dropped with a one-time warning). A record carries up to **four** body sides: request body / response body / client response body are each bounded by `CAPTURE_MAX_BODY` (with the default `-1` they are not truncated and are kept in full), while the **upstream request body is not truncated** (it holds the full body after protocol conversion, bounded only by the 100MB inbound read limit). With the default of no truncation there is no fixed memory bound (it grows with traffic); **set `CAPTURE_MAX_BODY` to a positive byte count if you need a bound**: in a protocol-conversion deployment the worst case per record ≈ 3 × `CAPTURE_MAX_BODY` + 100MB, and the queue's worst case ≈ 64 × (3 × `CAPTURE_MAX_BODY` + 100MB) (~6.6GB at 1MB; ~25.6GB at 100MB) — budget memory before raising it. On a direct connection there is neither a client side nor an upstream request body, so the worst case ≈ 64 × 2 × `CAPTURE_MAX_BODY`
```

- [ ] **Step 4: 检查残留口径**

Run: `rg -n "CAPTURE_MAX_BODY" README.md README.en.md impersonator.env.example`
Expected: 所有命中均为 `-1` 默认/正值截断口径，无「默认 1MB」/「1MB by default」的旧表述。

- [ ] **Step 5: 提交**

```bash
git add impersonator.env.example README.md README.en.md
git commit -m "docs(capture): 同步 CAPTURE_MAX_BODY 默认 -1 与内存上界口径"
```
