# 请求体透传、压缩报文与抓包一致性 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 网关不需要看/改请求体时字节级透传（不读 body），需要时最小改动（model 用 json-scan 扫描 + splice，转换才全量 parse），压缩请求体按 `Content-Encoding` 解码→处理→重压回原编码（未改内容原样透传），抓包各侧记录解码后明文。

**Architecture:** 新增 `src/body-codec.js`（编码链解码/重编码/谎报检测纯函数）与 `src/viewer/json-scan.js` 的严格校验入口（`scanStrict`）；`src/impersonator.js` 的 `[C]` 段重写为三档判定（快路径 / 档 2 只读 model / 档 3 改写或转换），发送分支按「改写字节 / 原字节 / pipe」三分；抓包侧加解码收集与 `upstreamRequestBody` 补齐、model 元数据回填。

**Tech Stack:** Bun 1.4.5 运行时（`zlib.*Sync` 带 `maxOutputLength`）；`node:test` + bun test；Playwright e2e 不动。

**Spec:** `docs/superpowers/specs/2026-12-18-body-passthrough-design.md`

## Global Constraints

- 快路径（无 mappings、无需从 body 取 model、无转换）**不读 body**；非法 JSON / 超 100MB 在快路径透传给上游（不再 400/413）
- 档 2/3 的 JSON 合法性接受集与 `JSON.parse` 一致（严格校验）；档 2 不得用整份 `JSON.parse` 校验
- 压缩体：解码按声明列表逆序逐层，每层 `maxOutputLength: MAX_BODY_SIZE`（100MB，超限 413 `Payload too large`）；部分谎报（已解 ≥1 层后失败）→ 400 `Invalid JSON body`；整条链未解成且原始字节通过严格 JSON 校验 → `encodingLied=true`，按明文处理并删除出站 `Content-Encoding`；重编码按声明列表原顺序、保留 `Content-Encoding` 原头、`Content-Length` 按最终出站字节重算
- 未改内容的路径（档 1 / 档 2）原样转发原始线上字节，不解压→重压、不 parse→stringify
- 抓包各侧 body 记录解码后明文；`CAPTURE_MAX_BODY` 正值按解码后字节截断；默认 `-1` 时未压缩 body 不截断、带需解码编码的 body 硬上限 `MAX_BODY_SIZE`；解压失败降级存原始采集字节并写 `requestBodyDecodeError` / `responseBodyDecodeError`（仅出错时出现）
- `upstreamRequestBody` 仅档 3（改写/转换后字节变化）写入（存编码前明文），`upstreamRequestBodyBytes` 同口径；档 1/2 恒 `0` / 字段缺失
- 测试一律 `TZ=Asia/Shanghai`（本机 00:00–08:00 CST 裸 `npm test` 有既有 UTC/CST 日期失败）；全量命令 `TZ=Asia/Shanghai npm test`
- 提交遵循 Conventional Commits（why 在前，原子化）；生产运行时 bun，不改 `converter.js` 的转换算法

## Review Focus

- 快路径抓包 tee 收满后绝不能反压主链路（SSE 长流）——Task 6 集成用例（大响应 + 关闭抓包对照）覆盖。
- `scanStrict` 对空串/纯空白/`01`/`1.2.3`/`tru`/尾随内容/非法 `\uZZZZ` 必须全部拒绝（与 `JSON.parse` 同判据）——Task 1 单测覆盖。
- 多层编码部分谎报（`gzip, br` 只有 br）必须 400，不得剥头转发矛盾头——Task 2 单测 + Task 3 集成覆盖。
- 压缩炸弹：`Content-Encoding: gzip` + 高压缩比体在档 2/3 必须被 `maxOutputLength` 拦为 413，不炸内存——Task 2 单测覆盖。
- 抓包解码失败必须降级存原始字节并带 `*DecodeError` 字段，不得丢记录或影响主转发——Task 6 集成用例覆盖。

---

### Task 1: json-scan 严格校验入口 `scanStrict`

**Files:**
- Modify: `src/viewer/json-scan.js`（新增 `scanStrict` 导出；不改既有 `scan`/`scanAll`/`toLogicalLines` 行为）
- Test: `tests/unit/json-scan.test.js`（文件末尾新增 describe）

**Interfaces:**
- Produces: `scanStrict(text) -> { valid: boolean, model: {value: string, start: number, end: number}|null, modelCount: number }`——`valid` 与 `JSON.parse` 接受集一致（空/纯空白 false；顶层标量 true：`"x"`/`42`/`true`/`null`；结构坏/未闭合/尾随内容/畸形数字/非法转义/字符串含未转义控制字符 false）；`model` 取顶层（深度 1）最后一个字符串值型 `model` 键（`start/end` 为含引号的字符偏移区间，值非字符串或空串时仍记录 `{value:'', start, end}` 但 `valid` 不受影响）；`modelCount` 为顶层 `model` 键出现次数。`scanStrict` 复用 `scan(text)` 事件流 + 严格校验层（数字文法正则 `/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/`、转义合法性、未转义控制字符 <0x20、顶层恰好一个完整值、结束后无残留非空白），不改 `scanString` 现有宽松行为（非法转义仍宽松解码，`scanStrict` 在事件层判非法）。
- 非法转义判据：`\` 后必须为 `"\/bfnrtu` 之一；`\u` 后必须恰 4 位十六进制。控制字符判据：字符串 token 的原文区间内出现码位 <0x20 的未转义字符即非法（从原文本 `charCodeAt` 检查，不用解码值）。

- [ ] **Step 1: 写失败单测（tests/unit/json-scan.test.js 末尾追加）**

```js
describe('scanStrict：JSON.parse 同判据的严格校验 + 顶层 model 区间', () => {
    it('合法形态接受：对象/数组/顶层标量/空白包裹', () => {
        for (const t of ['{"a":1}', ' [] ', '"x"', '42', '-0.5e3', 'true', 'null', '{"model":"gpt-4"}']) {
            assert.strictEqual(scanStrict(t).valid, true, JSON.stringify(t));
        }
    });
    it('非法形态拒绝：与 JSON.parse 同判据', () => {
        for (const t of ['', '   ', '{', '{"a":1', '{"a":1}x', '{,}', '[1}', '{"a":1,}', '01', '1.2.3', '+1', '.5', 'tru', '{"a":01}', '{"a":"\\q"}', '{"a":"\\uZZZZ"}', '"a\tb"', '{"a":1}{"b":2}']) {
            assert.strictEqual(scanStrict(t).valid, false, JSON.stringify(t));
            assert.throws(() => JSON.parse(t), JSON.stringify(t) + ' 应确为 JSON.parse 拒绝的输入');
        }
    });
    it('model 区间：顶层字符串 model 给出含引号区间，多次出现取最后一个并计数', () => {
        const one = scanStrict('{"model":"gpt-4","messages":[]}');
        assert.deepEqual(one, { valid: true, model: { value: 'gpt-4', start: 1, end: 16 }, modelCount: 1 });
        const two = scanStrict('{"model":"a","x":{"model":"b"},"model":"c"}');
        assert.equal(two.modelCount, 2, '嵌套对象的 model 不计顶层');
        assert.equal(two.model.value, 'c');
        const nonStr = scanStrict('{"model":42}');
        assert.equal(nonStr.model, null, '非字符串值不给 model');
        assert.equal(scanStrict('{"nomodel":1}').model, null);
        assert.equal(scanStrict('[]').modelCount, 0);
    });
    it('转义/大文本一致性：合法转义模型值解码正确', () => {
        const r = scanStrict('{"model":"a\\"b"}');
        assert.equal(r.model.value, 'a"b');
    });
});
```

- [ ] **Step 2: 跑测确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/json-scan.test.js`
Expected: FAIL——`scanStrict is not a function`。

- [ ] **Step 3: 在 `src/viewer/json-scan.js` 实现 `scanStrict`**

导出对象改为 `{ apiVersion: API_VERSION, scan, scanAll, toLogicalLines, formatScalar, scanStrict }`。实现要点：消费 `scan(text)` 事件流，深度计数（begin/end 对），维护顶层 `model` 键的候选区间（key 事件 `value==='model'` 且深度为 1 时，标记期待值；下一个标量事件若是 string 记录 `{value, start, end}` 并 `modelCount++`；非 string 只 `modelCount++`）；严格校验在事件层做（数字文法正则、转义与控制字符对原文本区间复查、顶层单值、结束后无残留）。`scanStrict` 不建事件数组（逐个消费，`it.next()` 循环）。

- [ ] **Step 4: 跑测确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/json-scan.test.js`
Expected: PASS（既有用例不红——`scan`/`scanAll` 行为未变）。

- [ ] **Step 5: 跑全量测试**

Run: `TZ=Asia/Shanghai npm test`
Expected: 全绿 0 fail（921+ 条）。

- [ ] **Step 6: 提交**

```bash
git add src/viewer/json-scan.js tests/unit/json-scan.test.js
git commit -m "feat(viewer): json-scan 增加严格校验入口 scanStrict

档 2/3 请求体合法性要与 JSON.parse 同判据，宽松扫描器不能当判据；
默认查看器路径行为不变，严格入口仅供代理请求侧使用。"
```

---

### Task 2: `src/body-codec.js` 编码链解码 / 重编码 / 谎报检测

**Files:**
- Create: `src/body-codec.js`
- Test: `tests/unit/body-codec.test.js`（新建）

**Interfaces:**
- Produces（供 Task 3/5/6 消费）:
  - `parseEncoding(raw) -> string[]`：逗号切分、trim、小写、去空段、去 `identity`；空/未定义 → `[]`。不认识的 token 原样保留在数组里（调用方按层处理时判失败）。
  - `decodeChain(buf, encodings, maxOutput) -> { ok: true, data: Buffer } | { ok: false, reason: 'unknown'|'corrupt'|'too-large', layersDecoded: number, lied: boolean }`——按 `encodings` **逆序**逐层解；`gzip`/`x-gzip` 用 `zlib.gunzipSync(data, {maxOutputLength: maxOutput})`（魔数 `1f8b` 不符该层按失败）、`deflate` 用 `inflateSync`、`br` 用 `brotliDecompressSync`、`zstd` 用 `zstdDecompressSync`（魔数 `28b52ffd` 不符按失败）；未知 token → `{ok:false, reason:'unknown'}`；解压抛 `ERR_BUFFER_TOO_LARGE` → `reason:'too-large'`；其他解压错误 → `reason:'corrupt'`；返回 `layersDecoded`（成功层数）与 `lied`（= `layersDecoded === 0 && encodings.length > 0`，即一层都没解成——「整条链是谎报」由调用方结合严格 JSON 校验判定）。
  - `encodeChain(buf, encodings) -> Buffer`：按 `encodings` **原顺序**依次压（`gzipSync`/`deflateSync`/`brotliCompressSync`/`zstdCompressSync`，默认参数）；未知 token 直接抛 `Error('unknown content-encoding: ' + token)`（调用方保证只在 `decodeChain ok` 且未谎报的链上调用）；`identity` 不在数组里（parse 时已去）→ 空数组原样返回 buf。
  - `ENCODINGS`：支持的 token 集合 `['gzip','x-gzip','deflate','br','zstd']`（导出供错误信息/测试用）。
  - 常量 `MAX_BODY_SIZE = 100 * 1024 * 1024` 从 `src/impersonator.js:27` 同值定义于此模块并导出（impersonator.js 改为 require 本模块的常量，删除本地定义）。
- 模块风格：CommonJS（`module.exports = {...}`），零依赖（仅 `node:zlib`），与 `src/capture.js` 等一致。

- [ ] **Step 1: 写失败单测（tests/unit/body-codec.test.js 新建）**

```js
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const codec = require('../../src/body-codec');

describe('parseEncoding', () => {
    it('切分/小写/去空段/去 identity/保序', () => {
        assert.deepEqual(codec.parseEncoding('gzip, br'), ['gzip', 'br']);
        assert.deepEqual(codec.parseEncoding('GZIP ,identity, zstd'), ['gzip', 'zstd']);
        assert.deepEqual(codec.parseEncoding('br'), ['br']);
        assert.deepEqual(codec.parseEncoding('identity'), []);
        assert.deepEqual(codec.parseEncoding(''), []);
        assert.deepEqual(codec.parseEncoding(undefined), []);
    });
});

describe('decodeChain', () => {
    const plain = Buffer.from('{"model":"gpt-4"}');
    it('单层/多层按逆序解', () => {
        const g = zlib.gzipSync(plain);
        assert.deepEqual(codec.decodeChain(g, ['gzip'], 1 << 20), { ok: true, data: plain });
        const bg = zlib.brotliCompressSync(zlib.gzipSync(plain));
        assert.deepEqual(codec.decodeChain(bg, ['gzip', 'br'], 1 << 20), { ok: true, data: plain });
    });
    it('zstd/deflate roundtrip', () => {
        assert.deepEqual(codec.decodeChain(zlib.zstdCompressSync(plain), ['zstd'], 1 << 20), { ok: true, data: plain });
        assert.deepEqual(codec.decodeChain(zlib.deflateSync(plain), ['deflate'], 1 << 20), { ok: true, data: plain });
    });
    it('谎报：魔数不符 / br 解不出 / 未解任何层 → lied=true', () => {
        const r1 = codec.decodeChain(plain, ['gzip'], 1 << 20);
        assert.equal(r1.ok, false);
        assert.equal(r1.lied, true);
        assert.equal(r1.layersDecoded, 0);
        const r2 = codec.decodeChain(plain, ['br'], 1 << 20);
        assert.equal(r2.ok, false);
        assert.equal(r2.lied, true);
    });
    it('部分谎报：已解一层后失败 → ok=false 且 lied=false', () => {
        // br(gzip(plain)) 但声明只有 br 内层正确、外层 gzip 缺失：解 br 成功、再解 gzip 失败
        const bg = zlib.brotliCompressSync(zlib.gzipSync(plain));
        const r = codec.decodeChain(bg, ['br'], 1 << 20); // 声明 br，实际是 gzip 内层
        assert.equal(r.ok, false);
        assert.equal(r.layersDecoded, 0); // br 解出来的是 gzip 字节，仍是一层
    });
    it('未知编码 token → reason unknown', () => {
        const r = codec.decodeChain(plain, ['compress'], 1 << 20);
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'unknown');
    });
    it('坏压缩数据 → reason corrupt', () => {
        const r = codec.decodeChain(Buffer.from([0x1f, 0x8b, 0x00, 0x99]), ['gzip'], 1 << 20);
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'corrupt');
    });
    it('超上限 → reason too-large（gzip 炸弹）', () => {
        const bomb = zlib.gzipSync(Buffer.alloc(4 * 1024 * 1024, 0x20)); // 全空格高压缩比
        const r = codec.decodeChain(bomb, ['gzip'], 1024); // 上限 1KB
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'too-large');
    });
    it('空编码数组原样返回', () => {
        assert.deepEqual(codec.decodeChain(plain, [], 1 << 20), { ok: true, data: plain });
    });
});

describe('encodeChain', () => {
    const plain = Buffer.from('{"model":"m"}');
    it('按声明顺序压回且可逆序解回', () => {
        const out = codec.encodeChain(plain, ['gzip', 'br']);
        assert.deepEqual(zlib.gunzipSync(zlib.brotliDecompressSync(out)), plain);
    });
    it('空数组原样返回同一 Buffer', () => {
        assert.equal(codec.encodeChain(plain, []), plain);
    });
    it('未知 token 抛错', () => {
        assert.throws(() => codec.encodeChain(plain, ['compress']), /unknown content-encoding/);
    });
});
```

- [ ] **Step 2: 跑测确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/body-codec.test.js`
Expected: FAIL——`Cannot find module '../../src/body-codec'`。

- [ ] **Step 3: 实现 `src/body-codec.js`**

按 Interfaces 的签名实现。要点：魔数检查在解压前（`gzip` `1f8b`，`zstd` `28b52ffd`，不符按该层失败走 `corrupt` 之前的 lied 判定路径——返回 `{ok:false, reason:'corrupt', lied:true...}` 与真实坏数据区分开由 `layersDecoded/lied` 表达）；`decodeChain` 的 `lied` 恒为 `layersDecoded === 0 && encodings.length > 0`；每层 `maxOutputLength: maxOutput`。

- [ ] **Step 4: 跑测确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/body-codec.test.js`
Expected: PASS。

- [ ] **Step 5: 跑全量测试**

Run: `TZ=Asia/Shanghai npm test`
Expected: 全绿 0 fail。

- [ ] **Step 6: 提交**

```bash
git add src/body-codec.js tests/unit/body-codec.test.js
git commit -m "feat(proxy): Content-Encoding 链解码/重编码纯函数模块

压缩请求体要按声明链逆序解、处理后按原链压回；解压上限用
maxOutputLength 防炸弹，谎报以 layersDecoded 表达供调用方裁决。"
```

---

### Task 3: 三档判定与发送分支（快路径 / 档 2 / 档 3）

**Files:**
- Modify: `src/impersonator.js`（`[C]` 段 `1352-1381`、`needsConversion` 后 `1486-1488`、发送分支 `1785-1796`、`finalizeCapture` 的 model 字段 `1526-1527` 与 `upstreamRequestBody` `1539/1554`）
- Test: `tests/integration/proxy-api-integration.test.js`（改 ② 段三用例 + 新增档 2/3a 用例）、`tests/integration/proxy-function-integration.test.js`（改 400/413 两条用例）

**Interfaces:**
- Consumes: Task 1 `scanStrict(text)`；Task 2 `codec.decodeChain/encodeChain/parseEncoding/MAX_BODY_SIZE`
- Produces: 请求处理内部约定——
  - `needsBody = isJsonPost && (hasMappings || wantsModelFromBody || defaultConverts)`（`hasMappings = Array.isArray(endpoint.mappings) && endpoint.mappings.length > 0`；`wantsModelFromBody = endpoint.responseModel === 'requested' && !requestedModel`；`defaultConverts = endpoint.protocol === 'anthropic-compat' && defaultBackend?.protocol === 'openai'`，`defaultBackend` 为 `Object.hasOwn(cfg.backends, endpoint.default_backend)` 时的配置）
  - `outboundBody: Buffer|null`（仅档 3 非空）；`rawClientBody: Buffer|null`（档 2/3 已解码缓冲；档 2 用它转发原字节）
  - 档 3 出站：`Content-Length` 删旧写新（先 `encodeChain` 后 `Buffer.byteLength`）；`Content-Encoding` 仅 `encodingLied` 时大小写不敏感删全部同名键；档 2 谎报同样删 `Content-Encoding`；档 1 不改头
  - `modelFinal` 口径不变；`upstreamRequestBody` = 档 3 的编码前明文（`needsConversion` 或档 3a 改写成功时），`upstreamRequestBodyBytes = Buffer.byteLength(upstreamRequestBody,'utf8')`

- [ ] **Step 1: 写失败集成测试（tests/integration/proxy-api-integration.test.js ② 段改写）**

把 `describe('代理路径请求体解析...')`（`:215-261`）改为（端点 `/bd` 无 mappings 无 responseModel、后端 protocol openai → 快路径）：

```js
describe('请求体快路径：不读 body，字节级透传（决策1：非法/超限不再由网关拦）', () => {
    let mock = null;
    let svc = null;

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 10,
            endpoints: [{ path: '/bd', default_backend: 'mock' }],
        });
    });

    after(async () => {
        if (svc) await svc.stop();
        if (mock) await mock.close();
    });

    it('非法 JSON 透传上游（快路径不读 body，不再 400）', async () => {
        const before = mock.requests().length;
        const r = await fetch(`${svc.baseUrl}/bd/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad',
        });
        assert.equal(r.status, 200, '快路径不解析 body，上游说了算');
        assert.equal(mock.requests().length, before + 1, '应原样转发到上游');
        assert.equal(mock.requests()[mock.requests().length - 1].body, '{bad}');
    });

    it('对照:非规范格式 JSON 逐字节透传（E1 请求侧字节保真）', async () => {
        const before = mock.requests().length;
        const body = '{"z":1,  "a" : 2,\n"nested":{"k":"v"}}';
        // 反向断言：夹具确实会被 JSON.stringify(JSON.parse()) 改写（保证用例有判别力）
        assert.notEqual(JSON.stringify(JSON.parse(body)), body, '夹具必须是非规范形态');
        const r = await fetch(`${svc.baseUrl}/bd/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        });
        assert.equal(r.status, 200);
        assert.equal(mock.requests()[mock.requests().length - 1].body, body,
            '上游收到的正文应与入站逐字节相同（空白/键序保真）');
    });
});
```

并在「出站请求头构造」describe 的服务 `endpoints` 中追加档 2/档 3 端点（`backends` 不变）：

```js
{ path: '/mp', default_backend: 'mock', mappings: [{ pattern: '^m-', target_backend: 'mock', target_model: 'up-mapped' }] },
```

在该 describe 内新增用例：

```js
    it('档3a mapping 改写：只替换 model 值，其余字节原样保留（splice 语义）', async () => {
        const body = '{  "messages" : [ ],\n  "model" :  "m-1"  }';
        const r = await fetch(`${svc.baseUrl}/mp/v1/x`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        });
        assert.equal(r.status, 200);
        const up = mock.requests()[mock.requests().length - 1];
        assert.equal(up.body, '{  "messages" : [ ],\n  "model" :  "up-mapped"  }',
            '只有 model 值被替换，空白/键序/其余字段逐字节保留');
    });

    it('档2 mapping 未命中：原字节透传（不做 parse→stringify）', async () => {
        const body = '{"other":"x"}';
        const r = await fetch(`${svc.baseUrl}/mp/v1/x`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        });
        assert.equal(r.status, 200);
        assert.equal(mock.requests()[mock.requests().length - 1].body, body,
            '未命中映射不产生改写字节，原样转发');
    });

    it('档2/3 非法 JSON → 400 Invalid JSON body（有 mappings 需要解析）', async () => {
        const r = await fetch(`${svc.baseUrl}/mp/v1/x`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad',
        });
        assert.equal(r.status, 400);
        assert.deepEqual(await r.json(), { error: 'Invalid JSON body' });
    });
```

- [ ] **Step 2: 改 tests/integration/proxy-function-integration.test.js 的两条语义用例**

`:509` 的「代理路径上非法 JSON 请求体 → 400 且上游零转发」：该 describe 的端点 `/plain` 是快路径——把用例端点改为 `/mp`（在本 describe 的 `endpoints` 里加 `{ path: '/mp', protocol: 'passthrough', default_backend: 'mock', mappings: [{ pattern: '^m-', target_backend: 'mock', target_model: 'up-mapped' }] }`），断言保持 400 + 上游零转发；另新增一条「快路径 `/plain` 非法 JSON 透传 200」。`:566` 的 413 用例同样把端点换成 `/mp`（快路径不再 413），并在注释里写明「仅仍需解析的路径保留 413」。超 100MB 快路径透传不新测（把 100MB 灌进 echo mock 是慢测，且快路径不读 body 已由不 413 的行为定义）。

- [ ] **Step 3: 跑测确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/proxy-api-integration.test.js tests/integration/proxy-function-integration.test.js`
Expected: 新用例 FAIL（快路径现状仍 400/重序列化；`/mp` splice 未实现）。

- [ ] **Step 4: 重写 `src/impersonator.js` 的 `[C]` 段**

按 Interfaces 的 `needsBody` 判定三分支实现（顶部 `require('./body-codec')` 与 `require('./viewer/json-scan')`——后者已在 VIEWER_MODULES 白名单，直接 require 路径 `./viewer/json-scan`）。结构：

```js
// [C] 请求体三档：快路径（不读）/ 档2（只读 model，原字节转发）/ 档3（改写或转换）
const isJsonPost = req.method === 'POST' && (req.headers['content-type'] || '').includes('application/json');
const hasMappings = Array.isArray(endpoint.mappings) && endpoint.mappings.length > 0;
const defaultBackendCfg = Object.hasOwn(cfg.backends, endpoint.default_backend) ? cfg.backends[endpoint.default_backend] : undefined;
const defaultConverts = endpoint.protocol === 'anthropic-compat' && defaultBackendCfg?.protocol === 'openai';
const wantsModelFromBody = endpoint.responseModel === 'requested' && !requestedModel;
const needsBody = isJsonPost && (hasMappings || wantsModelFromBody || defaultConverts);
let outboundBody = null;   // 档3 改写后的出站字节（null = 未改）
let rawClientBody = null;  // 档2/3 已解码缓冲（档2 原字节转发用）
let encodingLied = false;
let clientEncodings = [];  // parseEncoding(客户端 Content-Encoding)
```

- `!needsBody && isJsonPost` 且 `!detectedModel` 时维持现有路径尾段兜底 `detectedModel`；`!isJsonPost` 的 else-if 分支原样保留。
- `needsBody` 分支内：`const rawWire = await readBody(req)` → `clientEncodings = codec.parseEncoding(req.headers['content-encoding'])` → `clientEncodings.length ? codec.decodeChain(rawWire, clientEncodings, codec.MAX_BODY_SIZE) : {ok:true,data:rawWire}`；`decodeChain` 结果处理：
  - `ok:false && reason==='too-large'` → 413（现有错误体）；`ok:false && lied && scanStrict(rawWire.toString('utf8')).valid` → `encodingLied=true`、`rawClientBody=rawWire`（明文，即原始线上字节）；`ok:false` 其余 → 400；`ok:true` → `rawClientBody=data`。
  - 严格校验：`const text = rawClientBody.toString('utf8'); const strict = jsonScan.scanStrict(text); if (!strict.valid) → 400`。档 3b（`defaultConverts` 且无 mappings 无 wantsModelFromBody）直接 `JSON.parse`（try/catch → 400），从解析对象补 `detectedModel/requestedModel`（仅在空时），`bodyJson` 保留供转换。
  - 档 2/3a：`strict.model` 补 `detectedModel/requestedModel`（仅在空时；`strict.model===null` 时不补）。
- mapping/后端校验（502）/峰值闸门位置不变：mapping 解析移到严格校验之后（现位置不变），`bodyJson` 的 `bodyJson.model` 替换只发生在档 3。
- `[C-2]`/`[C-3]` 之后（现有 `if (needsConversion && bodyJson)` 处）：
  - `needsConversion && bodyJson` → 现有转换 + `outboundBody = Buffer.from(JSON.stringify(converted), 'utf8')`。
  - 否则若 `mapping?.target_model && strict?.model` 且 `strict.model.value` 为非空字符串、`modelCount===1`：档 3a splice——`const sliced = text.slice(0, strict.model.start) + JSON.stringify(mapping.target_model) + text.slice(strict.model.end); outboundBody = clientEncodings.length ? codec.encodeChain(Buffer.from(sliced,'utf8'), clientEncodings) : Buffer.from(sliced,'utf8')`。
  - 否则 `outboundBody` 保持 null（档 2 原字节转发 `rawClientBody`）。
- `Content-Length`（`1486-1488`）改为：`if (outboundBody !== null) { 删除所有大小写不敏感的 content-length 键; outboundHeaders['Content-Length'] = outboundBody.length; }`；`encodingLied` 时（档 2/3 都）大小写不敏感删全部 `content-encoding` 键。
- 发送分支（`1785-1796`）改为三分：`outboundBody !== null` → `proxyReq.write(outboundBody); proxyReq.end()`；`rawClientBody !== null` → `proxyReq.write(rawWire 原始线上字节); proxyReq.end()`（档 2 转发的是**线上原字节**，不是解码缓冲——缓存一个 `rawWire` 变量）；否则现有 pipe 分支原样保留（含 `capCtx.reqTee`）。
- 抓包回填（`capCtx.requestBody`，在 `rawWire` 在手时）：解码成功（含谎报按明文）→ `capCtx.requestBody = 截断(rawClientBody)`（`cfg.capture.maxBody` 正值按字节截断，`-1` 不截）；`needsBody` 但解码失败且未谎报（已 400 返回，不落记录）无此分支。档 1 走 tee 不变。
- `finalizeCapture`（`1526-1527/1539/1554`）：`modelRequested/modelFinal` 口径不变；`upstreamRequestBody` 改为 `outboundBody` 对应的**编码前明文**：档 3 时在 splice/转换处另存 `upstreamPlain`（string），`record.upstreamRequestBody = upstreamPlain`（`needsConversion || 档3a 改写成功` 时），`upstreamRequestBodyBytes = upstreamPlain ? Buffer.byteLength(upstreamPlain,'utf8') : 0`。

- [ ] **Step 5: 跑目标测试确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/proxy-api-integration.test.js tests/integration/proxy-function-integration.test.js`
Expected: PASS 0 fail（转换/响应改写既有用例不红）。

- [ ] **Step 6: 跑全量测试**

Run: `TZ=Asia/Shanghai npm test`
Expected: 全绿 0 fail（抓包 model 元数据用例若因档 1 不读 body 而红，在 Task 5 修复前先按新口径放行并在台账记 Ruling——`capture-function-integration.test.js:286` 的 `modelRequested` 断言与 `admin-integration.test.js:1315` 转换断言应仍绿：前者走 `/plain` 快路径抓包，model 回填属 Task 5；若该用例红，临时改断言口径为「modelRequested 可为 null」并在 Task 5 恢复强断言）。

- [ ] **Step 7: 提交**

```bash
git add src/impersonator.js src/body-codec.js tests/integration/proxy-api-integration.test.js tests/integration/proxy-function-integration.test.js
git commit -m "feat(proxy): 请求体三档处理——快路径字节透传、model 扫描/splice、转换全量

不需要看 body 的请求不再读入内存（快路径语义翻转：非法 JSON/超限
交上游裁决）；mapping 改写只替换 model 值保留其余字节；仍需解析的
路径保留 400/413 错误语义。"
```

---

### Task 4: 压缩请求体端到端（E5 矩阵）

**Files:**
- Modify: `tests/integration/proxy-api-integration.test.js`（末尾新增 describe）

**Interfaces:**
- Consumes: Task 2 `codec`、Task 3 三档处理
- Produces: 无（测试任务）

- [ ] **Step 1: 写失败集成测试（新 describe，追加到文件末尾）**

```js
// ---------- ⑩ 压缩请求体：解码→处理→重压（决策2 方案B），未改内容原样透传 ----------
describe('压缩请求体：Content-Encoding 解码/重压/谎报矩阵', () => {
    let mock = null;
    let svc = null;
    const zlib = require('zlib');
    const plain = (model) => JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] });

    before(async () => {
        mock = await h.startMockUpstream([]);
        svc = await h.startService({
            mock,
            portBase: PORT_BASE + 30,
            endpoints: [
                { path: '/fast', default_backend: 'mock' },                                     // 快路径
                { path: '/mp', default_backend: 'mock', mappings: [{ pattern: '^m-', target_backend: 'mock', target_model: 'up-mapped' }] },
            ],
        });
    });
    after(async () => { if (svc) await svc.stop(); if (mock) await mock.close(); });

    const send = (path, bodyBuf, enc) => h.requestRaw(svc.baseUrl, {
        method: 'POST', path,
        headers: Object.assign({ 'content-type': 'application/json', 'content-length': String(bodyBuf.length) }, enc ? { 'content-encoding': enc } : {}),
        body: bodyBuf,
    });

    it('快路径收到 gzip 体：原压缩字节透传（不解压→重压）', async () => {
        const wire = zlib.gzipSync(plain('m-1'));
        const r = await send('/fast/v1/x', wire, 'gzip');
        assert.equal(r.status, 200);
        const up = mock.requests()[mock.requests().length - 1];
        assert.equal(up.headersToObject ? true : true);
        const raw = h.rawHeadersToObject(up.rawHeaders);
        assert.equal(raw['Content-Encoding'] || raw['content-encoding'], 'gzip', '编码头原样保留');
        assert.equal(Buffer.from(up.body, 'utf8').equals(Buffer.from(wire)), false, 'mock body 是 utf8 串——此用例改用 ⑥ 处字节对比法');
    });
});
```

> **实现注记（写给实施者）**：mock 上游把 body 记成 utf8 字符串（`tools/mock-backend.js:205`），压缩字节过 utf8 有损——压缩矩阵的字节对比不能走 `mock.requests()`。两个办法任选：**(a)** 在该 describe 内自建一个原始字节记录器（仿本文件 `startRawRecorder`，`records.push({raw: Buffer.concat(chunks), rawHeaders})`），服务 `backends` 指向它，所有压缩用例的字节断言走它；**(b)** 给 mock-backend 加 `rawBody` 字段。**选 (a)**：不动共享工具，本 describe 内自足。上面的第 1 条用例按 (a) 重写为「上游收到 Buffer 与 `wire` 逐字节相等 + `content-encoding` 头为 gzip + `content-length` 等于 wire 长度」；随后补齐矩阵：
> - gzip / deflate / br / zstd × 快路径（原字节透传、头不动）；
> - gzip × 档 2 未命中映射（原字节透传）；
> - gzip / zstd × 档 3a（上游收到压缩体；解压后内容 = splice 后文本即 model 改为 up-mapped、其余字节保留；`content-encoding` 保留；`content-length` = 出站压缩字节数）；
> - gzip × 谎报（头 gzip 实为明文）× 档 3a：400 `Invalid JSON body`（严格校验通过、按明文 splice、删 `Content-Encoding`、明文发出——注：谎报时 `encodeChain` 不可用，明文发出）；
> - `gzip, br` 部分谎报（实际只 br）：400；
> - 坏 gzip 数据（魔数对、内容坏）× 档 2：400；
> - gzip 炸弹（`zlib.gzipSync(Buffer.alloc(64*1024*1024, 0x20))`）× 档 2：413（`maxOutputLength` 生效）。

- [ ] **Step 2: 跑测确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/proxy-api-integration.test.js`
Expected: FAIL（Task 3 未实现压缩解码，gzip 体在档 2/3 直接 JSON.parse 失败 → 400；快路径透传可能已过——以矩阵中档 2/3 用例红为准）。

- [ ] **Step 3: 确认 Task 3 实现已覆盖矩阵（无产品代码改动）**

Task 3 的 `decodeChain`/`encodeChain` 接线即本任务被测行为；若某条矩阵用例红，回到 Task 3 的实现修（`systematic-debugging`），不在测试里绕。

- [ ] **Step 4: 跑测确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/proxy-api-integration.test.js`
Expected: PASS 0 fail。

- [ ] **Step 5: 跑全量测试**

Run: `TZ=Asia/Shanghai npm test`
Expected: 全绿 0 fail。

- [ ] **Step 6: 提交**

```bash
git add tests/integration/proxy-api-integration.test.js
git commit -m "test(proxy): 压缩请求体四编码×四路径矩阵与谎报/炸弹用例"
```

---

### Task 5: 抓包一致性——解码明文、upstreamRequestBody、model 回填

**Files:**
- Modify: `src/impersonator.js`（抓包旁路 `wireResTee`/`captureBufferedBody`/请求侧回填、`finalizeCapture` 的 `upstreamRequestBody`、快路径 model 回填）
- Modify: `src/capture.js`（如需通用「tee + 解码收集」helper，放这里导出；不改 `ingest` 队列语义）
- Test: `tests/integration/capture-function-integration.test.js`（改 `:286` 断言 + 新增压缩响应用例）、`tests/integration/capture-api-integration.test.js`（新增解码降级/upstreamRequestBody 用例）

**Interfaces:**
- Consumes: Task 2 `codec`（`decodeChain` 流式版不需要——抓包用缓冲出口 `zlib.*Sync` 或逐层流式；实现自选，接口不外溢）
- Produces:
  - 抓包记录新增可选字段 `requestBodyDecodeError` / `responseBodyDecodeError`（string，仅解码失败降级时出现；放在 body 字段组之后、`captureFile` 之前）
  - `wireResTee`/`captureBufferedBody` 收集的 `responseBody` 为按 `proxyRes.headers['content-encoding']` 解码后的明文；`requestBody` 同理（档 1 tee 路径）
  - 快路径抓包（`capCtx` 且 body 未缓冲）在 `finalizeCapture` 内对 `requestBody` 做提前停的顶层 model 扫描回填 `modelRequested/modelFinal`（找到首个顶层字符串 model 即停；截断/找不到维持原值）
  - 档 3 的 `upstreamRequestBody`（Task 3 已接）在压缩请求下为编码前明文（Task 3 已按此实现，此处只补断言）

- [ ] **Step 1: 写失败集成测试**

`tests/integration/capture-function-integration.test.js`：

1. `:286` 现断言「`modelRequested` 应取请求体里的模型名」——该流量走 `/plain`（快路径）；Task 3 后快路径不读 body 但抓包 tee 仍收集（解码后）`requestBody`，model 回填在 finalize 时做 → 断言应仍绿；若 Task 3 期间临时放宽过，此处恢复强断言。
2. 新增用例（加进第一个 describe 的 mock 规则与流量里）：mock 规则 `/plain/v1/chat/completions` 响应改为 gzip（mock-backend 规则不支持压缩响应 → 在测试内自建小型 gzip 上游（仿 `startRawRecorder`，返回 `zlib.gzipSync(JSON.stringify(PLAIN_RESP))` + `content-encoding: gzip` 头），端点指向它）——断言落盘记录：`responseBody` 为解压后明文（`JSON.parse(responseBody)` 成功且含 `PLAIN-OK`）、`responseBodyTruncated === false`、无 `responseBodyDecodeError` 字段。

`tests/integration/capture-api-integration.test.js`：新增 describe「抓包解码：上限与降级」——

- 服务 env `CAPTURE_MAX_BODY: '1024'`；自建 gzip 上游回大 JSON（>1KB 解压后）；断言 `responseBody` 长度恰 1024、`responseBodyTruncated === true`、`/body` 路由 `X-Capture-Truncated: 1`。
- 自建坏 gzip 上游（`content-encoding: gzip` + 非压缩字节）：断言 `responseBody` 为原始字节 utf8、存在 `responseBodyDecodeError` 字段、代理响应本身正常（主链路不受影响）。
- 默认 `-1` + 未压缩大响应（复用 `__big` 夹具形态）：`responseBodyTruncated === false`（不截断口径回归）。

- [ ] **Step 2: 跑测确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/capture-function-integration.test.js tests/integration/capture-api-integration.test.js`
Expected: 新用例 FAIL（现状压缩响应记乱码、无 DecodeError 字段）。

- [ ] **Step 3: 实现抓包解码与回填**

- `src/capture.js` 导出 `decodeCaptureBody(buf, encodingRaw, cap) -> { text, truncated, decodeError }`：`encodingRaw` 经 `codec.parseEncoding` 后空 → `{ text: utf8(buf), truncated: cap>0 && buf.length>cap, decodeError: undefined }`（截断在解码前按原字节切：`buf.subarray(0, cap)`——`CAPTURE_MAX_BODY` 正值时按解码后字节截断与按原字节截断在「只存前 cap 字节」语义上取原字节前缀即可，明文即原字节前缀的 utf8）；有编码 → `codec.decodeChain(buf, encodings, Math.max(cap, codec.MAX_BODY_SIZE))`……实现细则：`cap` 为 `-1` 时硬上限 `MAX_BODY_SIZE`，正值时 `min(cap, MAX_BODY_SIZE)` 不适用——**按设计：正值按 cap（解码后字节），`-1` 时仅编码体套 `MAX_BODY_SIZE`**；`ok:false && lied` → 按明文；`ok:false` 其余 → `{ text: utf8(原始采集 buf), truncated: false, decodeError: 'decode failed: ' + reason }`。
- `wireResTee` 的 tee 回填处与 `captureBufferedBody` 改走 `decodeCaptureBody`（编码取 `proxyRes.headers['content-encoding']`）；`truncated` 与 `decodeError` 写进 `capCtx`。
- 请求侧档 1 tee 回填（`finalizeCapture` 内 `capCtx.reqTee` 分支）同样走 `decodeCaptureBody`（编码取 `req.headers['content-encoding']`；档 2/3 已在 Task 3 缓冲回填，不走这里）。
- `finalizeCapture` 组装处：`decodeError` 非空时 `record.requestBodyDecodeError/responseBodyDecodeError = decodeError`；快路径 model 回填：`capCtx.requestBody` 非空且 `modelRequested` 为空时 `jsonScan.scanStrict` 不适用（截断文本可能非法）→ 用 `scan` 事件流提前停找首个顶层字符串 model（消费 `scan(text)`，深度 1 的 `key==='model'` 后首个 string 事件即取，`it.return()` 早停；截断文本扫到哪算哪）。
- `src/impersonator.js` 顶部 require `./body-codec`（Task 3 已加）。

- [ ] **Step 4: 跑测确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/capture-function-integration.test.js tests/integration/capture-api-integration.test.js`
Expected: PASS 0 fail。

- [ ] **Step 5: 跑全量测试**

Run: `TZ=Asia/Shanghai npm test`
Expected: 全绿 0 fail（既有「末条记录被截断」等归档用例不受影响——归档扫描逻辑未动）。

- [ ] **Step 6: 提交**

```bash
git add src/impersonator.js src/capture.js tests/integration/capture-function-integration.test.js tests/integration/capture-api-integration.test.js
git commit -m "feat(capture): 各侧 body 记录解码后明文并补 upstreamRequestBody/解码错误字段

压缩报文按 Content-Encoding 解码后入记录（页面/搜索/组装直接可用）；
解码失败降级原始字节并记 *DecodeError；快路径抓包回填 model 元数据。"
```

---

### Task 6: AE 保留用例 + 大流不反压 + 文档

**Files:**
- Modify: `tests/integration/proxy-api-integration.test.js`（AE describe 内新增快路径保留用例）
- Modify: `tests/integration/proxy-function-integration.test.js`（大响应不反压用例——快路径 + 抓包开启）
- Modify: `README.md`、`README.en.md`、`impersonator.env.example`

**Interfaces:**
- Consumes: Task 3 三档、Task 5 抓包解码
- Produces: 无（测试 + 文档）

- [ ] **Step 1: 写失败测试**

`proxy-api-integration.test.js` AE describe（`:287` 起）新增：

```js
    it('快路径保留客户端 Accept-Encoding 原样转发（不删）', async () => {
        const r = await request(svc.baseUrl, '/hd/v1/x', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'accept-encoding': 'br' },
            body: '{"other":1}',
        });
        assert.equal(r.status, 200);
        const raw = h.rawHeadersToObject(lastUp().rawHeaders);
        const ae = Object.keys(raw).find(k => k.toLowerCase() === 'accept-encoding');
        assert.ok(ae, '快路径不应删除 Accept-Encoding');
        assert.equal(raw[ae], 'br');
    });
```

`proxy-function-integration.test.js` 大响应 describe（`:820`）新增快路径大流用例：开抓包窗口（服务 env 带 `CAPTURE_DIR`）→ 请求 `/sse` 形态大响应（夹具同该 describe 既有大响应上游）→ 断言客户端收完全部字节（字节数与上游一致）且抓包 `responseBodyTruncated` 与 `CAPTURE_MAX_BODY` 口径一致——覆盖「tee 收满不反压主链路」。

- [ ] **Step 2: 跑测确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/proxy-api-integration.test.js tests/integration/proxy-function-integration.test.js`
Expected: AE 用例应已绿（Task 3 快路径本就不删 AE；若红说明实现漂移，按 systematic-debugging 修实现）；大流用例若实现正确应绿——两条都是护栏用例，红了才动手。

- [ ] **Step 3: 跑全量测试**

Run: `TZ=Asia/Shanghai npm test`
Expected: 全绿 0 fail。

- [ ] **Step 4: 文档更新**

`README.md`（中文）在「协议转换」小节后新增「请求体处理与压缩报文」：

```markdown
### 请求体处理与压缩报文

代理按端点配置把请求体分三档处理：

- **快路径**（无模型映射、无 `responseModel: requested` 需求、无协议转换）：**不读请求体**，`Content-Length`/`Content-Encoding` 等头部与正文**字节级原样透传**。非法 JSON、超大（>100MB）请求体不再由网关拦截——语义交上游裁决。
- **只读模型名**（配了 `mappings` 或需要从 body 取模型名）：缓冲并按需解码后用增量 JSON 扫描器取顶层 `model`，**原字节转发**（含压缩体原样）；JSON 非法 → `400 Invalid JSON body`，线上字节 >100MB 或解码输出 >100MB → `413 Payload too large`。
- **改写 / 协议转换**（`target_model` 命中 / anthropic-compat）：仅命中映射时**只替换顶层 `model` 值**（其余字节——空白、键序、其他字段——逐字节保留）；协议转换仍全量转换。

带 `Content-Encoding`（gzip/deflate/br/zstd，多层按序支持）的 JSON 请求体：需要处理的档按声明链**逆序解码 → 处理 → 按原链压回**（`Content-Encoding` 保留、`Content-Length` 重算）；**内容未改的档原样透传原始压缩字节**（不解压→重压）。头声明与实际不符（谎报）：一层都没解成且原文是合法 JSON → 按明文处理并剥掉 `Content-Encoding`；解过至少一层后失败 → `400`。解压输出上限 100MB（防压缩炸弹，超限 `413`）。

`Accept-Encoding` 原样透传；仅 `responseModel: requested` 改写或协议转换时删除（避免响应需要解压/字节检索）。
```

抓包小节的「记录内容」条补一句：**各侧 body 记录的是按 `Content-Encoding` 解码后的明文**（页面/归档搜索/SSE 组装直接可用）；解码失败降级存原始字节并记 `*DecodeError` 字段；`CAPTURE_MAX_BODY` 截断按解码后字节计，默认 `-1` 不限时（带需解码编码的 body 防压缩炸弹硬上限 100MB）。同步订正「原文：抓到的原始字节（所见即所抓）」为「原文：该侧落盘的文本原文（压缩报文为解码后明文，响应头保留原始 `content-encoding`）」。

`README.en.md` 同步英文版同构段落；`impersonator.env.example` 的 `CAPTURE_MAX_BODY` 注释补「截断按解码后字节计」。

- [ ] **Step 5: 检查文档口径**

Run: `rg -n "400 Invalid JSON|413|快路径|Content-Encoding" README.md README.en.md impersonator.env.example | head -20`
Expected: 三处口径一致（快路径不拦、解码上限、明文记录）。

- [ ] **Step 6: 提交**

```bash
git add tests/integration/proxy-api-integration.test.js tests/integration/proxy-function-integration.test.js README.md README.en.md impersonator.env.example
git commit -m "docs(proxy): 请求体三档/压缩报文/抓包明文口径写入 README 并补护栏用例"
```
