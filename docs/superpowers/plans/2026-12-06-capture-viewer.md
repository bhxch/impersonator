# 抓包观测增强 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 抓包观测页补齐四类缺口——body 语法高亮、族专用结构化视图(八种样式)、SSE 组装结果、大体量虚拟滚动与大包独立页;并新增落盘抓包结果的归档浏览页(浏览/筛选/搜索/导出)。

**Architecture:** 三个共享纯逻辑模块放 `src/viewer/`(浏览器安全的 UMD 模块,node 与浏览器共用一份实现),一个增量 JSON 扫描器吐 SAX 事件流供两个消费者(JSON 逻辑行 / 族解析器)使用;归档检索是独立的只读后端模块 `src/capture-archive.js`,异步分片扫描不阻塞代理主链路;写路径只新增字段与在转换出口多挂一道 capped tee,落盘格式不变。

**Tech Stack:** Node.js ≥18(运行时 Bun)、CommonJS、零第三方依赖、vanilla JS(无构建步骤)、`node --test`、`Playwright`(tests/e2e)。

**Spec:** `docs/superpowers/specs/2026-12-06-capture-viewer-design.md` —— 实施时**必须先读该 spec**,本计划是它的执行分解,冲突处以 spec 为准。

> **路径订正(2026-12-06 目录重整)**:本文 `Files:` 段的路径已按 2026-12-06 目录重整核对为当前真实路径(`src/` `tests/` `public/` `deploy/`)。本文写于目录重整之后,路径本就与重整后一致,无需改动;重整前的原始路径见 git 历史。

---

## Global Constraints

- **零第三方依赖**:不得新增 npm 依赖(既有 `package.json` 只有 devDependencies 之外的空依赖)。
- **admin.html 是单文件、无构建步骤**:所有前端代码内联或经 `/_admin/viewer/*.js` 白名单路由加载;**不得引入外链 CDN**。
- **CSP**:管理页响应头为 `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`。本计划**放宽 `script-src` 为 `'unsafe-inline' 'self'`**(spec §7.17),其余指令不变。
- **XSS 纪律**:全文不使用 `innerHTML`;所有动态字符串经 `textContent` / `document.createTextNode` 注入。
- **`src/viewer/` 下的模块**:不得 require 任何 node 内建模块、不得触碰 DOM(浏览器与 node 双端可运行)。
- **落盘格式不变**:仍是"一个文件一条 zstd 流 + JSON 行追加";单条记录永不跨文件;不改压缩参数。
- **写队列纪律**:已入队记录先落盘再收尾(任何收尾/滚动/强制落盘操作都必须排在写队列尾部)。
- **归档页只读**:归档侧路径解析**不得创建目录**。
- **sudo 门禁**:写操作(`/api/capture/flush`)、记录详情、搜索、body 取数一律 sudo;文件列表与归档元数据只需登录会话。
- **命名与文案**:面向用户的文案用中文;代码注释用中文,与既有 `src/*.js` 风格一致。
- **提交规范**:Conventional Commits(feat/fix/docs/test/refactor),一个 commit 一件事,提交前 `git add` 逐个确认。
- **测试命令**:`npm test`(= `node --test tests/unit tests/integration`);e2e 用 `npm run test:e2e`(在 `tests/e2e` 下跑 Playwright)。

---

## Review Focus

以下五类输入/失效模式是 spec 蕴含、但极易被实现漏掉的。每一条都在下面对应的任务里有测试钉住。

1. **抓包进行中打开归档页** —— 活动抓包文件在盘上是 0 字节(压缩器从不 flush),归档页必须显示"仍在写入,内容将在窗口停止后完整",而不是给一个空列表让人以为没抓到。(Task 10 / Task 16)
2. **被 `CAPTURE_MAX_BODY` 截断的 body** —— 结构化视图必须**部分呈现**(已扫出的消息块照常显示)+ 末尾"已截断"标记,不得整块报错或静默空白。(Task 7 / Task 9 / Task 16)
3. **协议转换部署下客户端侧与上游侧并存** —— `responseBody`(上游 OpenAI)与 `clientResponseBody`(客户端 Anthropic)是两条独立线索,族不同,两者都不能互相覆盖;直连未改写时 `clientResponseBody` **必须不存在**。(Task 15)
4. **结构上歧义的请求体**(无 `system`、无 `tools` 的 `{model, max_tokens, messages:[{role:'user',content:[{type:'text'}]}]}`) —— 不得自动判成 OpenAI Chat(会导致 usage 别名与段类型全错);必须落到"手动选择族"。(Task 6 / Task 9)
5. **上游 SSE 末块的 `choices` 是空数组**(只带 `usage`)—— 组装与族识别必须容忍空 `choices`,不得抛错、不得误判族。(Task 8)

---

## 文件结构

**新增**
| 路径 | 职责 |
|---|---|
| `src/viewer/json-scan.js` | 增量 JSON 扫描器(SAX 事件流)+ JSON 逻辑行消费者。浏览器/node 双端。 |
| `src/viewer/sse-assemble.js` | SSE 文本 → 事件数组;三族组装(Anthropic / OpenAI chat / OpenAI responses)。 |
| `src/viewer/families.js` | 族描述表、族识别、六个族解析器(IR 增量构建)。 |
| `src/capture-archive.js` | 归档只读检索:文件枚举、扫描器、元数据索引、环形缓冲、取行、搜索。 |
| `tests/unit/test-json-scan.js` | 扫描器与逻辑行的单测。 |
| `tests/unit/test-viewer-sse.js` | SSE 解析与组装的单测。 |
| `tests/unit/test-viewer-families.js` | 族识别与族解析器的单测。 |
| `tests/unit/test-capture-archive.js` | 归档模块单测(注入文件读取)。 |
| `tests/integration/test-capture-archive-integration.js` | 归档 API 集成测(含强制落盘)。 |
| `tests/e2e/specs/admin-capture-archive.spec.js` | 归档页 / 大 body 页 / 族视图 / SSE 组装的 e2e。 |

**修改**
| 路径 | 改动 |
|---|---|
| `src/capture.js` | 新增字段回填、`flushCurrent`、`fileDateOf` 放宽、抽出纯路径解析。 |
| `src/impersonator.js` | 客户端侧 tee、新增 6 个 API、`/_admin/viewer/*.js` 静态路由、CSP 放宽。 |
| `public/admin.html` | 新模式(archive / body)、虚拟滚动泛化、内联高亮、三档 tab、族视图、归档页、大 body 页。 |
| `tests/unit/test-capture.js` | 新字段、强制落盘、fileDateOf 放宽的用例。 |
| `tools/mock-backend.js` + `tests/e2e/mock-rules.json` | 发真形态 SSE(Anthropic 形态)。 |
| `README.md` / `README.en.md` / `impersonator.env.example` | 文档同步。 |

---

# Part A —— 共享模块与前端地基

### Task 1: 共享模块骨架、静态路由与 CSP 放宽

**Files:**
- Create: `src/viewer/json-scan.js`（本任务只建骨架与一个占位导出）
- Modify: `src/impersonator.js`（新增静态路由 + 放宽 CSP）
- Test: `tests/integration/test-viewer-modules-integration.js`

**Interfaces:**
- Consumes: 无（首个任务）
- Produces:
  - `src/viewer/json-scan.js` 导出 `module.exports = { apiVersion: 1 }`,并挂 `globalThis.ViewerJsonScan`。
  - 服务端路由:`GET /_admin/viewer/<name>.js` → 白名单 `['json-scan','sse-assemble','families']` 中存在的文件返回 `application/javascript; charset=utf-8` + `Cache-Control: no-store` + `X-Content-Type-Options: nosniff`;不在白名单或文件不存在 → 404 `{error:'not found'}`。
  - 管理页 CSP 响应头 `script-src` 值改为 `'unsafe-inline' 'self'`。

- [ ] **Step 1: 写失败的测试**

在 `tests/integration/test-viewer-modules-integration.js` 新建：

```js
// 集成测:浏览器共享模块的静态路由 + 管理页 CSP
test('GET /_admin/viewer/json-scan.js 返回可执行的 JS', async () => {
    const res = await fetch(`${BASE}/_admin/viewer/json-scan.js`);
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/javascript/);
    const text = await res.text();
    assert.ok(text.includes('ViewerJsonScan'), '模块应挂到全局 ViewerJsonScan');
});

test('白名单外的文件名 404(不泄露 src/ 目录)', async () => {
    for (const name of ['config', 'impersonator', '../config', 'json-scan.js']) {
        const res = await fetch(`${BASE}/_admin/viewer/${name}.js`);
        assert.strictEqual(res.status, 404, `name=${name} 应 404`);
    }
});

test('管理页 CSP 的 script-src 含 self', async () => {
    const res = await fetch(`${BASE}/_admin`);
    assert.match(res.headers.get('content-security-policy'), /script-src 'unsafe-inline' 'self'/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/integration/test-viewer-modules-integration.js`
Expected: FAIL —— 路由 404（`/_admin/viewer/json-scan.js` 未实现）。

- [ ] **Step 3: 建 `src/viewer/json-scan.js` 骨架（UMD 包装）**

新建文件,内容为 UMD 包装 + 占位导出:

```js
// json-scan.js —— 增量 JSON 扫描器（浏览器/node 双端共享模块）
//
// 本文件在 node 侧被 require、在浏览器侧经 /_admin/viewer/json-scan.js 加载，
// 两侧共用同一份实现（避免"两份解析逻辑漂移"）。
//
// 约束：不依赖任何 node 内建模块、不触碰 DOM。

(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.ViewerJsonScan = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const API_VERSION = 1;

    return { apiVersion: API_VERSION };
});
```

- [ ] **Step 4: 加静态路由与 CSP 放宽**

在 `src/impersonator.js` 的 `handleAdminRequest` 里,**页面本体路由那段之后、登录路由之前**插入:

```js
// 浏览器共享模块静态路由（白名单）：src/viewer/ 下的纯逻辑模块直接发给浏览器，
// node 单测与页面共用同一份实现。仅白名单文件名，不按路径拼接（无穿越面），
// 绝不暴露整个 src/（含服务端配置代码）。
const VIEWER_MODULES = ['json-scan', 'sse-assemble', 'families'];
if (req.method === 'GET' && pathname.startsWith('/_admin/viewer/')) {
    const name = pathname.slice('/_admin/viewer/'.length).replace(/\.js$/, '');
    if (!VIEWER_MODULES.includes(name)) return adminJson(res, 404, { error: 'not found' });
    const file = path.join(__dirname, 'viewer', name + '.js');
    if (!fs.existsSync(file)) return adminJson(res, 404, { error: 'not found' });
    res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    });
    res.end(fs.readFileSync(file));
    return;
}
```

同时把页面本体路由的 CSP 头里 `script-src 'unsafe-inline'` 改为 `script-src 'unsafe-inline' 'self'`。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test tests/integration/test-viewer-modules-integration.js`
Expected: PASS(3 个用例全绿)。

- [ ] **Step 6: 提交**

```bash
git add src/viewer/json-scan.js src/impersonator.js tests/integration/test-viewer-modules-integration.js
git commit -m "feat(viewer): 浏览器共享模块骨架 + 白名单静态路由 + CSP 放宽

why: SSE 组装/族解析/JSON 扫描三处纯逻辑若不放宽 CSP 就得写两份实现,
node 单测与页面会漂移;共享一份实现可删掉对拍用例。
what: src/viewer/ 目录与 UMD 包装骨架;/_admin/viewer/<name>.js 白名单路由;
管理页 CSP 的 script-src 放宽为 'unsafe-inline' 'self'。"
```

---

### Task 2: 写路径新字段与既有缺陷修复

**Files:**
- Modify: `src/capture.js`
- Test: `tests/unit/test-capture.js`

**Interfaces:**
- Consumes: Task 1 的 `src/viewer/` 目录结构（本任务不依赖其导出）
- Produces:
  - `capture.js` 新导出:`flushCurrent(state)` → `{ flushed: { name, bytes } | null, done: Promise }`；`resolveCaptureDirPath(dirEnv)` → `string`（纯路径解析，无 IO）。
  - `fileDateOf(name)` 的正则放宽为 `/^capture-(\d{8})-\d{3,}\./`。
  - 记录新增字段:`captureFile`(文件名)、`requestBodyBytes`、`responseBodyBytes`、`upstreamRequestBodyBytes`(UTF-8 字节数)；`upstreamRequestBodyTruncated` 恒为 false（不落盘该字段，缺省即 false）。

- [ ] **Step 1: 写失败的测试**

在 `tests/unit/test-capture.js` 追加:

```js
// 记录落盘时带 captureFile 与三侧字节数
test('ingest 回填 captureFile 与各侧字节数字段', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
    const state = capture.createState();
    capture.enable(state, 10);
    state.dirResolved = dir;
    capture.ingest(state, { capture: { dir, maxBody: 1024, maxFileSize: 0, keepDays: 7 } }, {
        v: 1, t: '2026-12-06T00:00:00.000Z', id: 1, method: 'POST', path: '/x',
        requestBody: 'ab', responseBody: 'cde',
    });
    await capture.closeCurrent(state);
    const files = fs.readdirSync(dir);
    assert.strictEqual(files.length, 1);
    assert.match(files[0], /^capture-\d{8}-\d{3,}\.zst$/);
    const rec = await readFirstRecord(dir, files[0]);
    assert.strictEqual(rec.captureFile, files[0]);
    assert.strictEqual(rec.requestBodyBytes, 2);
    assert.strictEqual(rec.responseBodyBytes, 3);
    assert.ok('upstreamRequestBodyBytes' in rec);
});

// 序号超过三位仍可解析日期段（既有缺陷：capture-20261206-1000.zst 被漏掉）
test('fileDateOf 接受三位以上序号', () => {
    assert.strictEqual(capture.fileDateOf('capture-20261206-1000.zst'), '20261206');
    assert.strictEqual(capture.fileDateOf('capture-20261206-001.zst'), '20261206');
    assert.strictEqual(capture.fileDateOf('nope.txt'), null);
});

// 纯路径解析不创建目录
test('resolveCaptureDirPath 不做 IO', () => {
    const p = capture.resolveCaptureDirPath('/tmp/does-not-exist-xyz/impersonator');
    assert.strictEqual(p, '/tmp/does-not-exist-xyz/impersonator');
    assert.strictEqual(fs.existsSync('/tmp/does-not-exist-xyz'), false);
});
```

（`readFirstRecord` 是该测试文件内的辅助函数:用 `zlib.createZstdDecompress` 解压文件并 `JSON.parse` 第一行。）

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/unit/test-capture.js`
Expected: FAIL —— `fileDateOf('capture-20261206-1000.zst')` 返回 null;`captureFile` 字段缺失;`resolveCaptureDirPath` 未导出。

- [ ] **Step 3: 实现纯路径解析并让 `resolveCaptureDir` 复用**

在 `src/capture.js` 里,把现有 `resolveCaptureDir` 拆成两个:

```js
// 纯路径解析（无 IO）：dirEnv 末段恰为 `impersonator` 时直接用之，
// 否则视为共享父目录，落在 `<dirEnv>/impersonator` 子目录。只读路径（归档侧）用这个。
function resolveCaptureDirPath(dirEnv) {
    return path.basename(dirEnv) === 'impersonator'
        ? dirEnv
        : path.join(dirEnv, 'impersonator');
}

// 探测并创建抓包目录：resolveCaptureDirPath + mkdirSync(0700)；失败返回 {error}
function resolveCaptureDir(dirEnv) {
    const target = resolveCaptureDirPath(dirEnv);
    try {
        fs.mkdirSync(target, { recursive: true, mode: 0o700 });
        return { dir: target };
    } catch (e) {
        return { error: e.message };
    }
}
```

- [ ] **Step 4: 放宽 `fileDateOf` 正则**

把 `src/capture.js` 中的:

```js
const m = /^capture-(\d{8})-\d{3}\./.exec(name);
```

改为:

```js
const m = /^capture-(\d{8})-\d{3,}\./.exec(name);
```

（`openFile` 的 seq 不封顶,序号到 1000 会产出 `capture-20261206-1000.zst`;原正则既让归档枚举漏文件,也让过期清理永不删它。）

- [ ] **Step 5: 在 `ingest` 里回填新字段（注意循环依赖）**

**循环依赖**:`captureFile` 的值取决于"写到哪个文件",而文件由滚动判定决定,滚动判定又依赖"序列化后的长度"——而 `captureFile` 必须在序列化**之前**写进记录。故**滚动判定不能用含 `captureFile` 的最终长度**。

**解法:滚动判定改用体积预估**,序列化只做一次:

```js
// 体积预估（仅用于滚动判定）：body 字节 + 元数据常数开销。
// 与真实 size 相差 captureFile 字段长度（约 40 字节），对 maxFileSize 判定无实质影响。
// （captureFile 必须在序列化前写入，而文件名依赖滚动判定 → 只能预估）
const estSize = Buffer.byteLength(String(record.requestBody || ''), 'utf8')
    + Buffer.byteLength(String(record.responseBody || ''), 'utf8')
    + Buffer.byteLength(String(record.upstreamRequestBody || ''), 'utf8')
    + 512;

const day = dayStr();
const prev = state.files;
// 滚动：跨天 / 上文件标毒 / 已有内容且放不下本条（用预估体积判定）
if (!prev || prev.poisoned || prev.day !== day
    || (prev.bytes > 0 && cap.maxFileSize > 0 && prev.bytes + estSize > cap.maxFileSize)) {
    if (prev) closeCurrent(state);
    const startSeq = prev && prev.day === day ? prev.seq + 1 : 1;
    state.files = openFile(state, day, startSeq);
    if (prev && prev.day !== day) cleanupOld(state, cap).catch(() => {});
}
const file = state.files;

// 回填定位字段与各侧字节数（captureFile 供归档页定位；字节数供前缀快路径读取）
record.captureFile = makeName(file.day, file.seq);
record.requestBodyBytes = Buffer.byteLength(String(record.requestBody || ''), 'utf8');
record.responseBodyBytes = Buffer.byteLength(String(record.responseBody || ''), 'utf8');
record.upstreamRequestBodyBytes = Buffer.byteLength(String(record.upstreamRequestBody || ''), 'utf8');

let line;
try { line = JSON.stringify(record); } catch { return; }   // 循环引用等坏记录：丢本条
const size = Buffer.byteLength(line) + 1;                   // 含换行的未压缩字节（精确值，仅用于记账）
```

- 现有 `ingest` 里 `JSON.stringify(record)` 与 `size` 的计算在滚动判定**之前**,本步骤要把这两行**下移**到滚动判定之后(上面已给出目标形态)。
- `file.bytes += size` 仍用**精确** `size` 记账;滚动判定用 `estSize`,两者误差 ≤ 约 40 字节。
- `estSize` 的常数 512 覆盖元数据与 header 数组的体积;宁可略高估(提前滚动)也不要低估。

- [ ] **Step 6: 实现 `flushCurrent`**

在 `src/capture.js` 的写流水线区追加:

```js
// 强制收尾当前文件（页面「立即落盘」用）：压缩帧 end() 落盘 → 该文件变成可读的
// 已收尾文件。closeCurrent 把收尾操作挂在写队列尾部，已入队记录先落盘再收尾（不丢记录）；
// 收尾后 state.files 置空，下一次 ingest 自动开新序号文件。
// 无活动文件 → { flushed: null }（幂等）。
function flushCurrent(state) {
    const file = state.files;
    if (!file) return { flushed: null, done: state.queue };
    const name = makeName(file.day, file.seq);
    const done = closeCurrent(state);
    return { flushed: { name, bytes: file.bytes }, done };
}
```

并在 `module.exports` 里加上 `resolveCaptureDirPath` 与 `flushCurrent`。

- [ ] **Step 7: 运行测试确认通过**

Run: `node --test tests/unit/test-capture.js`
Expected: PASS(既有用例 + 3 个新用例全绿)。

- [ ] **Step 8: 提交**

```bash
git add src/capture.js tests/unit/test-capture.js
git commit -m "feat(capture): 记录回填 captureFile 与各侧字节数 + 强制落盘 + 修复 fileDateOf

why: 归档页要按 (file, id) 定位记录，需要记录自带文件名与各侧体量；用户还需
能在页面上把当前文件强制落盘（未收尾文件盘上是 0 字节，读不出来）。
另修既有缺陷：fileDateOf 只认三位序号，导致序号≥1000 的文件既不被归档
枚举识别、也不被过期清理删除。
what: ingest 回填 captureFile/requestBodyBytes/responseBodyBytes/
upstreamRequestBodyBytes；新增 flushCurrent（强制收尾，写队列保证不丢记录）
与 resolveCaptureDirPath（纯路径解析，读路径不建目录）；fileDateOf 正则放宽。"
```

---

### Task 3: 增量 JSON 扫描器（SAX 事件流）

**Files:**
- Modify: `src/viewer/json-scan.js`
- Test: `tests/unit/test-json-scan.js`

**Interfaces:**
- Consumes: Task 1 的 UMD 骨架
- Produces: `src/viewer/json-scan.js` 导出
  - `scan(text, startOffset = 0)` → **generator**,逐个产出事件:
    `{ type: 'beginObject'|'endObject'|'beginArray'|'endArray'|'key'|'string'|'number'|'bool'|'null', value?, start, end }`
    - `key` 事件的 `value` = 解码后的键名;`string` 事件的 `value` = **解码后**的字符串内容;`number` 事件的 `value` = **原始文本**(未归一化);`bool`/`null` 的 `value` = `true`/`false`/`null`。
    - `start`/`end` = 该 token 在原文中的字符偏移(`end` 为开区间)。
    - 结构未闭合时**正常结束**(不抛);消费方由"有 begin 无 end"自行判断 truncated。
  - `scanAll(text)` → `{ events: [...], truncated: boolean }`(便捷封装,单测与小数据用)。

- [ ] **Step 1: 写失败的测试**

新建 `tests/unit/test-json-scan.js`:

```js
const { scan, scanAll } = require('../../src/viewer/json-scan');

test('scan 产出完整事件序列', () => {
    const { events } = scanAll('{"a":[1,true,null],"b":"x\\ny"}');
    assert.deepStrictEqual(events.map(e => e.type),
        ['beginObject','key','beginArray','number','bool','null','endArray','key','string','endObject']);
    const arr = events.filter(e => e.type === 'beginArray')[0];
    assert.strictEqual(events[1].value, 'a');
    assert.strictEqual(events[3].value, '1');
    assert.strictEqual(events[8].value, 'x\ny', '字符串应解码');
    assert.ok(arr.start === 5 && arr.end === 6, '偏移应指向原文');
});

test('偏移能切回原文片段', () => {
    const text = '{"k":"v","n":12.5}';
    const { events } = scanAll(text);
    const num = events.find(e => e.type === 'number');
    assert.strictEqual(text.slice(num.start, num.end), '12.5');
});

test('截断输入正常结束且不抛', () => {
    const { events, truncated } = scanAll('{"a":[1,2');
    assert.strictEqual(truncated, true);
    assert.ok(events.length > 0);
    assert.doesNotThrow(() => scanAll('{"a":'));
});

test('完整 JSON 的 truncated 为 false', () => {
    assert.strictEqual(scanAll('{"a":1}').truncated, false);
    assert.strictEqual(scanAll('[]').truncated, false);
    assert.strictEqual(scanAll('"x"').truncated, false);
});

test('提前停止消费可中断且已产出事件不丢', () => {
    const g = scan('{"a":1,"b":2,"c":3}');
    const first = g.next();
    assert.strictEqual(first.value.type, 'beginObject');
    const second = g.next();
    assert.strictEqual(second.value.type, 'key');
    assert.strictEqual(g.return().done, true, 'return 应安全结束');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/unit/test-json-scan.js`
Expected: FAIL —— `scan is not a function`。

- [ ] **Step 3: 实现扫描器**

在 `src/viewer/json-scan.js` 的 UMD 工厂内实现:

- 手写字符级状态机,不用 `JSON.parse`。
- 状态:`i`(当前下标)、`stack`(容器类型数组)、`inString`、`escape`。
- 顶层值解析:`scanValue()` 分派到对象/数组/字符串/数字/字面量。
- 字符串:`"` 起,处理 `\\` `\"` `\n` `\t` `\r` `\b` `\f` `\uXXXX`(含代理对)→ 解码后作为 `value`;转义只认合法序列,非法转义按原样保留字符。
- 数字:`-` 或数字起,吃到非数字字符为止(`[0-9eE+.-]`),`value` = 原始文本。
- 字面量:`true`/`false`/`null` 精确匹配,否则视为非法 → 停止扫描(已产出事件保留)。
- 空白:` ` `\t` `\n` `\r` 跳过。
- `key` 事件:对象内 `string` 之后若下一个非空白字符是 `:` → 该 string 事件改发 `key` 事件(键名)。
- 事件偏移:`start` = token 首字符下标,`end` = 末字符下标 + 1。
- `scanAll(text)`:跑完 generator,若栈未清空则 `truncated = true`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/unit/test-json-scan.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/viewer/json-scan.js tests/unit/test-json-scan.js
git commit -m "feat(viewer): 增量 JSON 扫描器（SAX 事件流）

why: 大 body 若要先 JSON.parse 全文再渲染局部，首屏要付全文代价且内存翻倍；
渲染局部只处理部分 JSON 的落点是一个可提前停止的字符级扫描器。
what: scan() 生成器产出 begin/end/key/string/number/bool/null 事件，事件带
原文偏移；scanAll() 便捷封装并给出 truncated 标志（截断不抛错）。"
```

---

### Task 4: JSON 逻辑行消费者与等价性

**Files:**
- Modify: `src/viewer/json-scan.js`
- Test: `tests/unit/test-json-scan.js`

**Interfaces:**
- Consumes: Task 3 的 `scan` / `scanAll`
- Produces: `src/viewer/json-scan.js` 新增导出
  - `toLogicalLines(text, options)` → `{ lines: [ { text, tokens, srcStart, srcEnd, indent } ], truncated, partial }`
    - `truncated` = **只表示"输入本身非法/未闭合"**（与 `scanAll` 同义）。**早停时为 false**（"未证明非法"）。
    - `partial` = **因 `options.maxLines` 早停,未覆盖全文**。
    - 两个字段必须可区分:下游要判断"body 内容被截断"不能看 `truncated`（那是 JSON 文本自身的合法性),
      要看抓包侧的 `X-Capture-Truncated` 响应头。
    - `options.maxLines`:可选;`undefined`/非数值 = 不限;`0` = 零行(不是"不限")。
    - `text` = 该逻辑行的完整文本(缩进 + 内容),对齐 `JSON.stringify(_, null, 2)`。
    - `tokens` = `[{ cls, text }]`,`cls ∈ 'jv-key'|'jv-str'|'jv-num'|'jv-lit'|'jv-pun'|null`;`null` 表示纯文本片段。
    - **`srcStart` / `srcEnd` = 该逻辑行覆盖的原文区间**(不含缩进),`indent` = 该行缩进层数。
      → 大 body 页的行索引存这三项即可**随机渲染任意行**,**不需要"从字节偏移续扫"**
      （续扫需要恢复容器栈,扫描器接口不承载该状态）。
      > **原 ledger 文档未入库,判定就地展开**——本条即原「ledger Ruling 5」的判定:
      > 增量扫描器只支持"从给定起点顺序向前扫",**不支持从任意字节偏移续扫**
      > （续扫需恢复该偏移处的容器栈:嵌套深度、当前在对象还是数组、键/值如何区分;
      > 扫描器接口不承载该状态）。因此大 JSON 的随机访问只能靠**行索引**
      > （行文本 + 该行覆盖的原文区间 + 缩进）,不能靠字节偏移续扫。
  - `formatScalar(event)` → `{ cls, text }`:字符串 → `{cls:'jv-str', text: JSON.stringify(value)}`;数字 → `{cls:'jv-num', text: JSON.stringify(Number(raw))}`;bool/null → `{cls:'jv-lit', text: String(value)}`。

- [ ] **Step 1: 写失败的测试**

在 `tests/unit/test-json-scan.js` 追加:

```js
const { toLogicalLines } = require('../../src/viewer/json-scan');

const EQUIV_FIXTURES = [
    '{"a":1}',
    '{"a":[1,2,3],"b":{"c":null}}',
    '{"s":"x\\ny\\u00e9\\ud83d\\ude00","n":1.0,"m":1e3,"z":-0}',
    '[]', '{}', '[[],{}]',
    '"plain"', '42', 'true', 'null',
    '{"arr":[{"x":[1,{"y":"z"}]}],"t":true}',
];

test('逻辑行与 JSON.stringify(_, null, 2) 逐行等价', () => {
    for (const fixture of EQUIV_FIXTURES) {
        const expected = JSON.stringify(JSON.parse(fixture), null, 2).split('\n');
        const { lines } = toLogicalLines(fixture);
        assert.deepStrictEqual(lines.map(l => l.text), expected, `fixture=${fixture}`);
    }
});

test('token 片段拼回等于该行文本', () => {
    const { lines } = toLogicalLines('{"a":[1,"x"]}');
    for (const line of lines) {
        const joined = line.tokens.map(t => t.text).join('');
        assert.strictEqual(joined, line.text);
    }
});

test('键与值分别着色', () => {
    const { lines } = toLogicalLines('{"a":1}');
    const keyTokens = lines.flatMap(l => l.tokens).filter(t => t.cls === 'jv-key');
    assert.strictEqual(keyTokens.length, 1);
    assert.strictEqual(keyTokens[0].text, '"a"');
});

test('截断输入返回已完成部分且不抛', () => {
    const { lines, truncated } = toLogicalLines('{"a":1,"b":');
    assert.strictEqual(truncated, true);
    assert.ok(lines.length >= 1);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/unit/test-json-scan.js`
Expected: FAIL —— `toLogicalLines is not a function`。

- [ ] **Step 3: 实现逻辑行消费者**

在 `src/viewer/json-scan.js` 的工厂内追加 `toLogicalLines`。排版规则(**必须严格对齐 `JSON.stringify(_, null, 2)`**):

- 缩进 = 2 空格 × 当前容器深度;成员行缩进用"入栈后"的深度,闭合行缩进用"出栈后"的深度。
- 对象成员行格式:`"key": value`;数组元素行格式:`value`。
- 容器紧跟在键之后时,开括号**与键同行**:`"a": {`;容器作为数组元素时**另起一行**。
- 空容器闭合括号**与开括号同行**:`{}` / `[]`;非空容器闭合括号**另起一行**,缩进为外层深度。
- 逗号:在**下一个**成员/元素开始前,补到上一行末尾(故上一行以 `,` 结尾)。
- 标量文本:`string` → `JSON.stringify(value)`;`number` → `JSON.stringify(Number(raw))`(与 `JSON.parse`→`JSON.stringify` 的归一化一致,`1.0`→`1`、`1e3`→`1000`);`bool`/`null` → 字面量。
- token 着色:键 → `jv-key`;字符串 → `jv-str`;数字 → `jv-num`;`true/false/null` → `jv-lit`;`{ } [ ] , :` → `jv-pun`;缩进空白 → `cls: null` 的纯文本片段。
- `tokens` 拼接必须**逐字等于** `text`(含缩进空白片段)。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/unit/test-json-scan.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/viewer/json-scan.js tests/unit/test-json-scan.js
git commit -m "feat(viewer): JSON 逻辑行消费者（与 JSON.stringify 逐行等价）

why: 大 JSON 的 JSON tab 需要缩进后的逻辑行与 token 片段；若要全文 parse
再排版，首屏代价与内存都无法接受。
what: toLogicalLines() 消费 SAX 事件流产出 {text, tokens} 行数组，排版严格
对齐 JSON.stringify(_, null, 2)（含数字归一化），并给出逐行等价性单测。"
```

---

### Task 5: 前端虚拟滚动泛化与 body 内联高亮

**Files:**
- Modify: `public/admin.html`
- Test: `tests/e2e/specs/admin-capture.spec.js`（追加用例）

**Interfaces:**
- Consumes: Task 4 的 `window.ViewerJsonScan.toLogicalLines`（浏览器全局）
- Produces: admin.html 内的两个函数
  - `mountVirtualText(container, opts)` → `{ render, destroy }`,`opts = { lineCount, getLine(index) -> string | null, height, lineHeight = 20, highlight, onReady }`
    - `highlight(lineText) -> [{cls, text}] | null`;为 null 时整行 textNode。
    - `getLine` 返回 `null` 表示该行尚未扫到 → 渲染占位并触发 `opts.onNeedMore`。
    - 保留既有 `mountJsonViewer` 的行池上限 `JV_POOL_MAX`、可视窗 ±`JV_OVERSCAN`、行内容按行号 memo、rAF 节流、`destroy()` 防在途帧空跑。
  - `buildHighlightedPre(text)` → `<pre class="cap-pre">` 元素,内部逐行按 `tokenizeJsonLine` 建 span。

- [ ] **Step 1: 写失败的 e2e**

在 `tests/e2e/specs/admin-capture.spec.js` 追加:

```js
test('抓包详情 body 内联高亮(键/值着色生效)', async ({ page }) => {
    await api.post(`${PROXY}/mock/e2e/chat`, {
        headers: { authorization: 'Bearer inbound-e2e-token' },
        data: { model: 'claude-z', messages: [] },
    });
    await page.goto('/_admin/capture');
    const card = page.locator('#cap-list .cap-item').first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.locator('.cap-expand').click();
    await expect(card.locator('.cap-pre .jv-key').first()).toBeVisible({ timeout: 10_000 });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd tests/e2e && npx playwright test specs/admin-capture.spec.js -g "内联高亮"`
Expected: FAIL —— `.cap-pre .jv-key` 找不到(当前 body 是纯文本 `<pre>`)。

- [ ] **Step 3: 实现 `buildHighlightedPre`**

在 admin.html 的抓包视图区(`buildBodyPre` 附近)追加:

```js
// 高亮 <pre>：按行 tokenize，键/串/数/字面量/标点着色；tokenizeJsonLine 对非 JSON
// 行会退化为纯文本片段，不会抛错。
function buildHighlightedPre(text) {
    var pre = el('pre', 'cap-pre');
    var lines = String(text).split('\n');
    for (var i = 0; i < lines.length; i++) {
        if (i > 0) pre.appendChild(document.createTextNode('\n'));
        var frags = tokenizeJsonLine(lines[i]);
        if (!frags) { pre.appendChild(document.createTextNode(lines[i])); continue; }
        for (var j = 0; j < frags.length; j++) {
            var f = frags[j];
            if (f.cls) {
                var sp = document.createElement('span');
                sp.className = f.cls;
                sp.textContent = f.text;
                pre.appendChild(sp);
            } else {
                pre.appendChild(document.createTextNode(f.text));
            }
        }
    }
    return pre;
}
```

- [ ] **Step 4: 把 `buildBodySection` 的直渲分支切到高亮,并加两条护栏**

在 `buildBodySection` 中,把 `total <= CAP_PREVIEW` 分支里的 `area.appendChild(buildBodyPre(full, true));` 改为:

```js
area.appendChild(buildHighlightedPre(bodyDisplayText(full, true)));
```

预览切片分支(`full.slice(0, CAP_PREVIEW)`)同样改用 `buildHighlightedPre(...)`;切片**不 parse**(用 `bodyDisplayText(full.slice(0, CAP_PREVIEW), false)`)。

**两条护栏(缺了任一条都会卡顿——实测数字见 spec §7.5)**:

1. **① 直渲的行数护栏 `CAP_INLINE_LINES` = 2000**:先算出 ① 将要渲染的 pretty 文本
   (`bodyDisplayText(full, true)`),**按渲染后行数**判定。行数 > 2000 → **走 ② 档**
   (64KB 预览 + "查看全文"按钮 → 虚拟滚动查看器),**即使字节 ≤64KB**。
   实测:紧凑 JSON body 16KB 起就超过 2000 行,逐行建 span 到万级节点、展开秒级。
   注意 ① 分支现在是 `if (total <= CAP_PREVIEW) { ...; return sec; }` 直接 return——
   要让 ≤64KB 但行数超限的 body 也能进入 ② 分支。
2. **预览着色的行数门槛 `CAP_PREVIEW_COLOR_LINES` = 20**:预览切片行数 > 20 → **不逐 token 着色**,
   用纯文本单节点。理由:minified JSON 的 64KB 切片常是 1 行,逐 token 着色产 3 万+ 个 span。
   **否则"① 超限退回 ② 档"这个退路本身并不解卡。**

**还要补一条保真 e2e**(当前内联 `tokenizeJsonLine` 全仓零覆盖,改坏会让 body 文本被静默篡改而 e2e 照样绿):
在抓包详情展开后,断言 `.cap-pre` 的 `textContent` 与原始 body 字符串一致。

- [ ] **Step 5: 实现 `mountVirtualText`**

把既有 `mountJsonViewer` 泛化:新增 `mountVirtualText(container, opts)`,实现**惰性取行 + 可为 null(未扫到) + 可选 highlight 回调**;`mountJsonViewer` 改为薄封装:

```js
function mountJsonViewer(container, lines) {
    if (!Array.isArray(lines) || lines.length === 0
        || lines.length * JV_LINE_H > JV_MAX_SPACER) return null;
    return mountVirtualText(container, {
        lineCount: lines.length,
        getLine: function (i) { return lines[i]; },
        highlight: tokenizeJsonLine,
    });
}
```

`mountVirtualText` 内部保留既有行池 / overscan / rAF 节流 / 行号 memo 逻辑,把 `lines[i]` 的取用换成 `opts.getLine(i)`;`getLine` 返回 null 时该行渲染占位文本 `…` 并调用 `opts.onNeedMore`（若提供）。

- [ ] **Step 6: 运行 e2e 确认通过**

Run: `cd tests/e2e && npx playwright test specs/admin-capture.spec.js`
Expected: PASS(新用例 + 既有 4 个用例全绿)。

- [ ] **Step 7: 提交**

```bash
git add public/admin.html tests/e2e/specs/admin-capture.spec.js
git commit -m "feat(admin): body 内联高亮 + 虚拟滚动视图泛化

why: 抓包详情默认视图下 body 全是黑白纯文本，只有点进 JSON 查看器才有着色；
且现状非 JSON 大文本会整份塞进 <pre>，大 body 下卡顿。
what: buildHighlightedPre() 逐行 tokenize 建着色 span；buildBodySection 的直渲
与预览分支改用高亮；mountVirtualText() 泛化既有 mountJsonViewer，支持惰性
取行与 null(未扫到)占位。"
```

---

# Part B —— 族专用查看器

### Task 6: 族描述表与族识别

**Files:**
- Create: `src/viewer/families.js`
- Test: `tests/unit/test-viewer-families.js`

**Interfaces:**
- Consumes: Task 3 的 `scan` / `scanAll`（用于结构判据）
- Produces: `src/viewer/families.js` 导出
  - `FAMILIES` —— 族描述表,键为 `'anthropic'` / `'openai-chat'` / `'openai-responses'`,每项含:`label`、`accent`、`fields`(字段名映射)、`usage`(`{input, output}` 字段名)、`stop`(结束原因字段名)、`endEvent`、`request`(请求侧字段与参数清单)、`response`(响应侧字段与 usage 清单)。
  - `detectFamily(text)` → `'anthropic' | 'openai-chat' | 'openai-responses' | null`(**纯结构判据,判不出就返回 null,绝不猜**)。
  - `detectFamilyForSide(text, opts)` → 族或 null;`opts = { endpointProtocol, backendProtocol, side }`;`side='request'` 时 `endpointProtocol==='anthropic-compat'` 直接判 Anthropic;`side='upstreamRequest'` 时按 `backendProtocol` 判(`'anthropic'` → Anthropic,`'openai'` → OpenAI chat)。

- [ ] **Step 1: 写失败的测试**

新建 `tests/unit/test-viewer-families.js`:

```js
const { detectFamily, detectFamilyForSide, FAMILIES } = require('../../src/viewer/families');

test('Responses 族:顶层 input / instructions', () => {
    assert.strictEqual(detectFamily('{"model":"m","input":"hi"}'), 'openai-responses');
    assert.strictEqual(detectFamily('{"model":"m","instructions":"sys"}'), 'openai-responses');
});

test('Anthropic 族:区分性字段', () => {
    assert.strictEqual(detectFamily('{"model":"m","system":"s","messages":[]}'), 'anthropic');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"tools":[{"name":"t","input_schema":{}}]}'), 'anthropic');
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"user","content":[{"type":"thinking","thinking":"x"}]}]}'), 'anthropic');
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"user","content":[{"type":"tool_use","name":"t","input":{}}]}]}'), 'anthropic');
});

test('OpenAI Chat 族:区分性字段', () => {
    assert.strictEqual(detectFamily('{"model":"m","messages":[{"role":"system","content":"s"}]}'), 'openai-chat');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"tools":[{"type":"function","function":{"name":"t","parameters":{}}}]}'), 'openai-chat');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"stream_options":{"include_usage":true}}'), 'openai-chat');
    assert.strictEqual(detectFamily('{"model":"m","messages":[],"response_format":{"type":"json_object"}}'), 'openai-chat');
});

test('结构歧义不猜(text 块两边都用)', () => {
    const ambiguous = '{"model":"m","max_tokens":100,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}]}';
    assert.strictEqual(detectFamily(ambiguous), null, '歧义必须返回 null');
});

test('端点协议是权威信号', () => {
    const ambiguous = '{"model":"m","max_tokens":100,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}]}';
    assert.strictEqual(detectFamilyForSide(ambiguous, { endpointProtocol: 'anthropic-compat', side: 'request' }), 'anthropic');
    assert.strictEqual(detectFamilyForSide('{"model":"m","messages":[]}', { backendProtocol: 'anthropic', side: 'upstreamRequest' }), 'anthropic');
    assert.strictEqual(detectFamilyForSide('{"model":"m","messages":[]}', { backendProtocol: 'openai', side: 'upstreamRequest' }), 'openai-chat');
});

test('描述表三族齐备且字段名正确', () => {
    for (const k of ['anthropic', 'openai-chat', 'openai-responses']) {
        assert.ok(FAMILIES[k], `缺族 ${k}`);
        assert.ok(FAMILIES[k].label);
        assert.ok(FAMILIES[k].usage.input && FAMILIES[k].usage.output);
    }
    assert.strictEqual(FAMILIES.anthropic.usage.input, 'input_tokens');
    assert.strictEqual(FAMILIES['openai-chat'].usage.input, 'prompt_tokens');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/unit/test-viewer-families.js`
Expected: FAIL —— 模块不存在。

- [ ] **Step 3: 建 `src/viewer/families.js`（UMD 骨架 + 描述表）**

用与 `src/viewer/json-scan.js` 相同的 UMD 包装。导出 `FAMILIES`,三族描述:

```js
const FAMILIES = {
    'anthropic': {
        id: 'anthropic', label: 'Anthropic Messages',
        usage: { input: 'input_tokens', output: 'output_tokens' },
        stop: 'stop_reason', endEvent: 'message_stop',
        request: { system: 'system', messages: 'messages', tools: 'tools',
                   params: ['temperature', 'max_tokens', 'top_p', 'stream'] },
        response: { id: 'id', model: 'model', content: 'content', stop: 'stop_reason' },
    },
    'openai-chat': {
        id: 'openai-chat', label: 'OpenAI Chat',
        usage: { input: 'prompt_tokens', output: 'completion_tokens' },
        stop: 'finish_reason', endEvent: '[DONE]',
        request: { messages: 'messages', tools: 'tools',
                   params: ['temperature', 'max_tokens', 'stream', 'response_format'] },
        response: { id: 'id', model: 'model', choices: 'choices', stop: 'finish_reason' },
    },
    'openai-responses': {
        id: 'openai-responses', label: 'OpenAI Responses',
        usage: { input: 'input_tokens', output: 'output_tokens' },
        stop: 'status', endEvent: 'response.completed',
        request: { instructions: 'instructions', input: 'input', tools: 'tools',
                   params: ['temperature', 'max_output_tokens', 'store', 'stream'] },
        response: { id: 'id', model: 'model', output: 'output', stop: 'status' },
    },
};
```

- [ ] **Step 4: 实现 `detectFamily`**

用 `scanAll` 取顶层键集合与浅层结构(只扫第一层与 `messages[]` 元素的浅层 content 块 type,遇大数组早停即可),按以下**区分性字段**判定:

- Responses:顶层有 `input` 或 `instructions`。
- Anthropic:顶层有 `system` / `thinking` / `stop_sequences` / `metadata`;或 `tools[]` 元素有 `input_schema`;或 `messages[].content` 数组块含 `type ∈ {thinking, tool_use, tool_result, image}`。
- OpenAI Chat:顶层有 `response_format` / `stream_options` / `parallel_tool_calls` / `max_completion_tokens` / `n` / `seed`;或 `tools[]` 元素有 `function` 或 `type==='function'`;或 `messages[]` 里有 `role==='system'`。
- **都不命中 → 返回 null**。**`text` 块、`max_tokens` 一律不作判据**（两边都有）。

- [ ] **Step 5: 实现 `detectFamilyForSide`**

- `side==='request'` 且 `endpointProtocol==='anthropic-compat'` → `'anthropic'`。
- `side==='upstreamRequest'` 且 `backendProtocol==='anthropic'` → `'anthropic'`;`'openai'` → `'openai-chat'`。
- 其余 → `detectFamily(text)`。

- [ ] **Step 6: 运行测试确认通过**

Run: `node --test tests/unit/test-viewer-families.js`
Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add src/viewer/families.js tests/unit/test-viewer-families.js
git commit -m "feat(viewer): 族描述表与族识别

why: 族专用查看器要先知道这是哪一族；Anthropic 与 OpenAI Chat 的请求体都含
messages，且 text 块与 max_tokens 两边都有，不能拿它们当判据（会误判）。
what: FAMILIES 描述表（字段映射/usage 别名/结束标记/参数清单）；
detectFamily 纯结构判据，判不出返回 null 绝不猜；detectFamilyForSide 用
端点协议/后端协议作权威信号。"
```

---

### Task 7: 请求侧族解析器（V1/V2/V3）

**Files:**
- Modify: `src/viewer/families.js`
- Test: `tests/unit/test-viewer-families.js`

**Interfaces:**
- Consumes: Task 3 的 `scan`、Task 6 的 `FAMILIES`
- Produces: `src/viewer/families.js` 新增导出
  - `createRequestParser(family)` → `{ handle(event), finish() }`,`finish()` 返回 **IR**:
    ```
    { family, title, summary: [{label, value, kind}], blocks: [{role, segments: [{kind, text?, name?, input?, toolUseId?, content?}], meta}], tools: [{name, description, schema}], notices: [string], truncated: bool }
    ```
    - `kind ∈ 'text'|'thinking'|'reasoning'|'tool_use'|'tool_result'|'image'`
    - `summary.kind ∈ 'model'|'id'|'stop'|'usage'|'param'`
  - `parseRequestFamily(family, text)` → IR(便捷封装:跑扫描器并喂给 parser)。

- [ ] **Step 1: 写失败的测试**

在 `tests/unit/test-viewer-families.js` 追加:

```js
const { parseRequestFamily } = require('../../src/viewer/families');

test('Anthropic 请求:system + 多轮消息 + tool_use', () => {
    const ir = parseRequestFamily('anthropic', JSON.stringify({
        model: 'claude-opus-4-1', max_tokens: 100, system: '你是助手',
        messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: [
                { type: 'thinking', thinking: '想一想' },
                { type: 'text', text: '你好' },
                { type: 'tool_use', id: 'tu1', name: 'get_weather', input: { city: '北京' } },
            ] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '晴' }] },
        ],
        tools: [{ name: 'get_weather', description: '查天气', input_schema: { type: 'object' } }],
    }));
    assert.strictEqual(ir.family, 'anthropic');
    assert.deepStrictEqual(ir.blocks.map(b => b.role), ['system', 'user', 'assistant', 'user']);
    const asst = ir.blocks[2];
    assert.deepStrictEqual(asst.segments.map(s => s.kind), ['thinking', 'text', 'tool_use']);
    assert.strictEqual(asst.segments[2].name, 'get_weather');
    assert.deepStrictEqual(asst.segments[2].input, { city: '北京' });
    assert.strictEqual(ir.tools.length, 1);
    assert.strictEqual(ir.tools[0].name, 'get_weather');
});

test('OpenAI Chat 请求:tool_calls 与 tool 结果消息', () => {
    const ir = parseRequestFamily('openai-chat', JSON.stringify({
        model: 'gpt-x', messages: [
            { role: 'system', content: 's' },
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: null, tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } } ] },
            { role: 'tool', tool_call_id: 'c1', content: '42' },
        ],
    }));
    assert.deepStrictEqual(ir.blocks.map(b => b.role), ['system', 'user', 'assistant', 'tool']);
    assert.strictEqual(ir.blocks[2].segments[0].kind, 'tool_use');
    assert.deepStrictEqual(ir.blocks[2].segments[0].input, { a: 1 });
    assert.strictEqual(ir.blocks[3].segments[0].kind, 'tool_result');
});

test('Responses 请求:instructions + input 数组项', () => {
    const ir = parseRequestFamily('openai-responses', JSON.stringify({
        model: 'gpt-5', instructions: 'sys',
        input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
            { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
            { type: 'function_call_output', call_id: 'c1', output: 'ok' },
        ],
    }));
    assert.deepStrictEqual(ir.blocks.map(b => b.role), ['system', 'user', 'assistant', 'tool']);
});

test('截断请求体仍产出部分 IR 并标 truncated', () => {
    const ir = parseRequestFamily('anthropic', '{"model":"m","messages":[{"role":"user","content":"hi"}');
    assert.strictEqual(ir.truncated, true);
    assert.ok(ir.blocks.length >= 1, '已扫出的消息块应保留');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/unit/test-viewer-families.js`
Expected: FAIL —— `parseRequestFamily is not a function`。

- [ ] **Step 3: 实现 IR 构建与请求侧解析器**

在 `src/viewer/families.js` 追加:

- `createIRBuilder(family)` → 内部维护 `ir` 对象,提供 `pushSummary/pushBlock/pushSegment/pushTool/notice/finish`。
- `createRequestParser(family)` → 用**状态栈**消费事件:
  - 维护"当前路径"(顶层键 / 对象内键 / 数组内元素索引)。
  - 遇到 `key` 且其值是数组(`messages`/`input`/`tools`)→ 进入数组上下文,逐元素按族规则建块/工具。
  - 遇到 `key` 且其值是字符串且键在族描述表的 `request.system`/`instructions` → 建 system 块。
  - 遇到 `key` 且其值是对象/数组且键是 `input_schema`/`parameters`/`input`/`arguments` → **子收集器**:用事件的 `start`/`end` 偏移从原文切出该子串,单独 `JSON.parse`(失败则保留原始串)。
  - 遇到 `key` 属于族描述表 `request.params` → 摘要卡加一条 `kind:'param'`。
- `parseRequestFamily(family, text)` → 建 parser、跑 `scanAll(text)`、逐事件 `handle`、`finish()` 返回 IR。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/unit/test-viewer-families.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/viewer/families.js tests/unit/test-viewer-families.js
git commit -m "feat(viewer): 请求侧族解析器（Anthropic/Chat/Responses）

why: 族专用视图要求能识别出的请求值有针对性设计；解析必须流式，截断体
也要能部分呈现。
what: createIRBuilder 增量 IR + createRequestParser 事件处理器（system/
messages/tools/参数映射，嵌套对象用偏移子收集器单独 parse）+
parseRequestFamily 便捷封装。"
```

---

### Task 8: SSE 事件解析与三族组装

**Files:**
- Create: `src/viewer/sse-assemble.js`
- Test: `tests/unit/test-viewer-sse.js`

**Interfaces:**
- Consumes: 无（独立模块）
- Produces: `src/viewer/sse-assemble.js` 导出
  - `parseSseEvents(text)` → `[{ event, data, json, raw }]`;`event` = `event:` 字段值或 null;`data` = 多行 data 以 `\n` 拼接;`json` = `data` 的 `JSON.parse` 结果(失败为 null);`raw` = 原始块文本。`data: [DONE]` 的 `json` 为 null 且 `data === '[DONE]'`。
  - `assembleSse(text, opts)` → `{ ok, family, result, reason, truncated, warnings }`
    - `family` ∈ `'anthropic'|'openai-chat'|'openai-responses'|null`
    - `result` = 组装出的规范对象(该族的 message / chat.completion / response)
    - `reason` ∈ `null|'unknown-family'|'parse-error'|'empty'`
    - `truncated` = 来自 `opts.truncated`(调用方告知该流被截断)
    - `warnings` = 未纳入组装的事件说明数组

- [ ] **Step 1: 写失败的测试**

新建 `tests/unit/test-viewer-sse.js`:

```js
const { parseSseEvents, assembleSse } = require('../../src/viewer/sse-assemble');

test('parseSseEvents 解析 event/data/注释/[DONE]', () => {
    const text = 'event: message_start\ndata: {"a":1}\n\n: keepalive\n\ndata: [DONE]\n\n';
    const evs = parseSseEvents(text);
    assert.strictEqual(evs.length, 2);
    assert.strictEqual(evs[0].event, 'message_start');
    assert.deepStrictEqual(evs[0].json, { a: 1 });
    assert.strictEqual(evs[1].data, '[DONE]');
    assert.strictEqual(evs[1].json, null);
});

test('Anthropic 族组装出完整 message', () => {
    const text = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.family, 'anthropic');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.result.content[0].text, '你好');
    assert.strictEqual(r.result.stop_reason, 'end_turn');
    assert.strictEqual(r.result.usage.output_tokens, 5);
});

test('Anthropic 工具入参增量用 partial_json', () => {
    const text = [
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"f","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"a\\":"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"1}"}}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.result.content[0].input.a, 1, 'partial_json 拼成的参数应可解析');
});

test('OpenAI chat 族组装出 chat.completion', () => {
    const text = [
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"role":"assistant","content":"He"}}]}\n\n',
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"content":"llo"}}]}\n\n',
        'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: {"id":"c1","model":"gpt","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
        'data: [DONE]\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.family, 'openai-chat');
    assert.strictEqual(r.result.choices[0].message.content, 'Hello');
    assert.strictEqual(r.result.choices[0].finish_reason, 'stop');
    assert.strictEqual(r.result.usage.prompt_tokens, 3);
});

test('OpenAI responses 族组装出 response', () => {
    const text = [
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"i1","type":"message","status":"in_progress","content":[]}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":0,"delta":"Hi"}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":0,"delta":"!"}\n\n',
    ].join('');
    const r = assembleSse(text, {});
    assert.strictEqual(r.family, 'openai-responses');
    assert.strictEqual(r.result.output[0].content[0].text, 'Hi!');
});

test('末块 choices 为空数组不得误判或抛错', () => {
    const text = 'data: {"id":"c1","model":"gpt","choices":[],"usage":{"prompt_tokens":1}}\n\ndata: [DONE]\n\n';
    const r = assembleSse(text, {});
    assert.strictEqual(r.family, 'openai-chat');
    assert.strictEqual(r.ok, true);
});

test('认不出的族降级为 unknown', () => {
    const r = assembleSse('data: {"chunk":"x","n":1}\n\ndata: [DONE]\n\n', {});
    assert.strictEqual(r.family, null);
    assert.strictEqual(r.reason, 'unknown-family');
});

test('truncated 标志透传', () => {
    const r = assembleSse('data: {"choices":[{"delta":{"content":"x"}}]}\n\n', { truncated: true });
    assert.strictEqual(r.truncated, true);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/unit/test-viewer-sse.js`
Expected: FAIL —— 模块不存在。

- [ ] **Step 3: 实现 `parseSseEvents`**

在 `src/viewer/sse-assemble.js` 的 UMD 工厂内:

- 按空行分块;块内逐行:以 `event:` 开头取事件名;以 `data:` 开头取数据(去掉前缀与**一个**可选空格);以 `:` 开头为注释(忽略);其余行忽略。
- 多个 `data:` 行用 `\n` 连接。
- `json` = `JSON.parse(data)`,失败为 null;`[DONE]` 的 json 为 null。
- 空块忽略。

- [ ] **Step 4: 实现 `assembleSse`**

- 先 `parseSseEvents`,空 → `{ ok:false, reason:'empty' }`。
- **族识别**(按事件结构,不看声明):
  - 出现 `type === 'message_start'` 的事件 → `'anthropic'`;
  - 出现 `json.choices` 为数组且元素有 `delta` 或 `message` → `'openai-chat'`;
  - 出现 `json.type` 以 `'response.'` 开头 → `'openai-responses'`;
  - 都不命中 → `{ ok:false, family:null, reason:'unknown-family' }`。
- **组装**(按族,细节照 spec §7.6):
  - Anthropic:`message_start.message` 为骨架;`content_block_start` 按 `index` 建块(`text`/`thinking`/`tool_use`);`content_block_delta` 按 `delta.type` 追加(`text_delta`→text、`thinking_delta`→thinking、`input_json_delta`→累加到 `partialJson` 串,块结束时 `JSON.parse` 成 `input`,失败保留原串);`content_block_stop` 封块;`message_delta` 覆盖 `stop_reason`/`stop_sequence` 并合并 `usage`;`message_stop` 结束。
  - OpenAI chat:骨架取首个有 `choices[0]` 的块(`id`/`model`/`created`/`object:'chat.completion'`);`delta.role`→`message.role`;`delta.content`→`message.content` 拼接;`delta.reasoning_content`→`message.reasoning_content`;`delta.tool_calls[]`→`message.tool_calls[]`;`finish_reason`→`choices[0].finish_reason`;带 `usage` 的块→`usage`。**空 `choices` 的块只取 usage,不得报错。**
  - OpenAI responses:`response.output_item.added` 取载荷里的 **`item`** 追加到 `output[]`;`response.output_text.delta` 按 `output_index` 定位输出项、按 `content_index` 定位内容块(缺内容块则建),追加 `delta` 文本;`response.function_call_arguments.delta` 追加到该项的 `arguments`;`response.completed` 用载荷的 `response` 覆盖整体。
- 无法解释的事件 → 记入 `warnings`,不丢弃。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test tests/unit/test-viewer-sse.js`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/viewer/sse-assemble.js tests/unit/test-viewer-sse.js
git commit -m "feat(viewer): SSE 事件解析与三族组装

why: 抓包只存上游原始字节，排查时看不到这条流最终说了什么；组装口径必须
与官方 SDK 收到的结构对齐。
what: parseSseEvents 按空行分块解析 event/data/[DONE]；assembleSse 按事件
结构自动认族（anthropic / openai-chat / openai-responses）并组装出规范对象；
Anthropic 工具入参按 partial_json 拼解，Responses 按 output_index+content_index
定位，空 choices 末块容忍。"
```

---

### Task 9: 响应侧族解析器（V4/V5/V6）

**Files:**
- Modify: `src/viewer/families.js`
- Test: `tests/unit/test-viewer-families.js`

**Interfaces:**
- Consumes: Task 3 的 `scan`、Task 6 的 `FAMILIES`
- Produces: `src/viewer/families.js` 新增导出
  - `createResponseParser(family)` → `{ handle(event), finish() }`,IR 结构与请求侧一致。
  - `parseResponseFamily(family, text)` → IR。

- [ ] **Step 1: 写失败的测试**

在 `tests/unit/test-viewer-families.js` 追加:

```js
const { parseResponseFamily } = require('../../src/viewer/families');

test('Anthropic 响应:content 块与 usage', () => {
    const ir = parseResponseFamily('anthropic', JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude',
        content: [
            { type: 'thinking', thinking: '想' },
            { type: 'text', text: '答' },
            { type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } },
        ],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
    }));
    assert.strictEqual(ir.blocks.length, 1);
    assert.strictEqual(ir.blocks[0].role, 'assistant');
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['thinking', 'text', 'tool_use']);
    const summary = Object.fromEntries(ir.summary.map(s => [s.kind, s.value]));
    assert.strictEqual(summary.model, 'claude');
    assert.strictEqual(summary.stop, 'end_turn');
});

test('OpenAI chat 响应:choices[0].message 与 usage 别名', () => {
    const ir = parseResponseFamily('openai-chat', JSON.stringify({
        id: 'c1', model: 'gpt', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi', tool_calls: [
            { id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }));
    assert.strictEqual(ir.blocks[0].segments[0].kind, 'text');
    assert.strictEqual(ir.blocks[0].segments[1].kind, 'tool_use');
    const summary = Object.fromEntries(ir.summary.map(s => [s.kind, s.value]));
    assert.strictEqual(summary.usage, '3 → 2');
});

test('OpenAI responses 响应:output 项与 reasoning', () => {
    const ir = parseResponseFamily('openai-responses', JSON.stringify({
        id: 'r1', model: 'gpt-5', object: 'response', status: 'completed',
        output: [
            { type: 'reasoning', summary: [{ type: 'summary_text', text: '想' }] },
            { type: 'message', content: [{ type: 'output_text', text: '答' }] },
        ],
        usage: { input_tokens: 1, output_tokens: 2 },
    }));
    assert.deepStrictEqual(ir.blocks[0].segments.map(s => s.kind), ['reasoning', 'text']);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/unit/test-viewer-families.js`
Expected: FAIL —— `parseResponseFamily is not a function`。

- [ ] **Step 3: 实现响应侧解析器**

在 `src/viewer/families.js` 追加 `createResponseParser` / `parseResponseFamily`:

- Anthropic:顶层 `content[]` 的块 → 单一 assistant 块的段(`text`/`thinking`/`tool_use`);顶层 `id`/`model`/`stop_reason` → 摘要卡(`kind` 分别为 `id`/`model`/`stop`);`usage` → 摘要卡 `kind:'usage'`,`value` = `<input> → <output>`(按族的 usage 别名)。
- OpenAI chat:`choices[0].message.content` → text 段;`message.reasoning_content` → reasoning 段;`message.tool_calls[]` → tool_use 段;`choices[0].finish_reason` → stop;`usage` → usage 摘要。
- OpenAI responses:`output[]` 逐项:`type==='reasoning'` 的 `summary[].text` → reasoning 段;`type==='message'` 的 `content[].text` → text 段;`type==='function_call'` → tool_use 段;顶层 `status` → stop。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/unit/test-viewer-families.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/viewer/families.js tests/unit/test-viewer-families.js
git commit -m "feat(viewer): 响应侧族解析器（Anthropic/Chat/Responses）

why: 响应对象要与请求侧共用同一渲染器，且 usage 别名各族不同（input_tokens
vs prompt_tokens），口径错会让用户读错数据。
what: createResponseParser/parseResponseFamily 把各族的规范对象映射到同
一 IR；摘要卡按族显示 model/id/结束原因/usage。"
```

---

# Part C —— 归档检索后端

### Task 10: 归档扫描器与元数据索引

**Files:**
- Create: `src/capture-archive.js`
- Test: `tests/unit/test-capture-archive.js`

**Interfaces:**
- Consumes: `src/capture.js` 的 `resolveCaptureDirPath`、`fileDateOf`、`makeName`（Task 2）
- Produces: `src/capture-archive.js` 导出
  - `resolveCaptureDirPath`（从 capture.js 转出或直接 require 之）——**归档侧只用纯路径版,不得 mkdir**。
  - `listCaptureFiles(dir, opts)` → `[{ name, bytes, mtimeMs, day, seq, active }]`;`opts = { isActiveFile(name) }`;按日期倒序、同日 seq 升序。
  - `openArchive(dir, name, opts)` → Promise,返回
    ```
    { name, entries: [ {line, t, id, method, path, endpoint, backend, modelRequested, modelFinal,
                         status, protocolConverted, stream, durationMs,
                         requestBodyBytes, responseBodyBytes, upstreamRequestBodyBytes,
                         requestBodyTruncated, responseBodyTruncated,
                         requestContentType, responseContentType, clientResponseContentType} ],
      total, scanMs, state: 'ok'|'active'|'unreadable', badLines, truncated }
    ```
    - `entries[].line` 从 1 起;`state` 三态见 spec §7.2。
    - `opts = { maxIndexEntries = 500000, isActiveFile(name), onProgress }`。
  - 索引缓存:模块内按 `name|size|mtimeMs` 缓存,LRU 上限 8 个文件。

- [ ] **Step 1: 写失败的测试**

新建 `tests/unit/test-capture-archive.js`:

```js
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const archive = require('../../src/capture-archive');

function writeCapture(dir, name, records) {
    const out = path.join(dir, name);
    const zstd = zlib.createZstdCompress();
    const stream = fs.createWriteStream(out);
    zstd.pipe(stream);
    for (const rec of records) zstd.write(JSON.stringify(rec) + '\n');
    zstd.end();
    return new Promise((res) => stream.on('finish', res));
}

const REC = (i, over = {}) => Object.assign({
    v: 1, t: `2026-12-06T00:00:0${i}.000Z`, id: i, method: 'POST', path: `/p${i}`,
    endpoint: '/e', backend: 'b', modelRequested: 'm1', modelFinal: 'm2',
    status: 200, protocolConverted: false, stream: false, durationMs: 10,
    requestHeaders: ['content-type', 'application/json'], responseHeaders: ['content-type', 'text/event-stream'],
    requestBodyTruncated: false, responseBodyTruncated: false,
    requestBody: 'ab', responseBody: 'cde', requestBodyBytes: 2, responseBodyBytes: 3,
    upstreamRequestBodyBytes: 0, captureFile: 'capture-20261206-001.zst',
}, over);

test('openArchive 扫出全部记录的轻量元数据', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'));
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2, { status: 500 })]);
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r.state, 'ok');
    assert.strictEqual(r.entries.length, 2);
    assert.strictEqual(r.entries[0].line, 1);
    assert.strictEqual(r.entries[1].status, 500);
    assert.strictEqual(r.entries[0].responseContentType, 'text/event-stream');
    assert.strictEqual(r.entries[0].requestBodyBytes, 2);
});

test('listCaptureFiles 只列 capture-*.zst 并标活动文件', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'));
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1)]);
    await writeCapture(dir, 'capture-20261206-1000.zst', [REC(1)]);
    fs.writeFileSync(path.join(dir, 'other.txt'), 'x');
    const files = await archive.listCaptureFiles(dir, {
        isActiveFile: (n) => n === 'capture-20261206-1000.zst',
    });
    assert.deepStrictEqual(files.map(f => f.name).sort(),
        ['capture-20261206-001.zst', 'capture-20261206-1000.zst']);
    assert.strictEqual(files.find(f => f.name.endsWith('1000.zst')).active, true);
});

test('未收尾文件（0 字节）标记为 unreadable 而非报错', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'));
    fs.writeFileSync(path.join(dir, 'capture-20261206-001.zst'), '');
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r.state, 'unreadable');
    assert.strictEqual(r.entries.length, 0);
});

test('坏行跳过并计数,不中断扫描', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'));
    const out = path.join(dir, 'capture-20261206-001.zst');
    const zstd = zlib.createZstdCompress();
    const stream = fs.createWriteStream(out);
    zstd.pipe(stream);
    zstd.write(JSON.stringify(REC(1)) + '\n');
    zstd.write('{不是 JSON\n');
    zstd.write(JSON.stringify(REC(2)) + '\n');
    zstd.end();
    await new Promise((res) => stream.on('finish', res));
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(r.entries.length, 2);
    assert.strictEqual(r.badLines, 1);
});

test('文件不存在时抛错不吞', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'));
    await assert.rejects(() => archive.openArchive(dir, 'capture-20261206-009.zst', {}));
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/unit/test-capture-archive.js`
Expected: FAIL —— 模块不存在。

- [ ] **Step 3: 实现模块骨架与文件枚举**

新建 `src/capture-archive.js`（CommonJS,服务端专用,不走浏览器共享目录）:

- `require('./capture')` 取 `resolveCaptureDirPath` / `fileDateOf` / `makeName`。
- `listCaptureFiles(dir, opts)`:`fs.promises.readdir` → 只保留 `fileDateOf(name)` 非 null 的 → `fs.promises.stat` 取 size/mtimeMs → `day`/`seq` 从文件名解析(`seq` = 去掉 `capture-<day>-` 前缀与 `.zst` 后缀)→ `active` 由 `opts.isActiveFile(name)` 决定 → 排序(日期倒序、同日 seq 升序)。

- [ ] **Step 4: 实现扫描器 `openArchive`**

- 解压:`zlib.createZstdDecompress()` 管道 + 逐行切分;用 `for await` 消费流。
- **异步分片**:每处理 200 行或累计 256KB,`await new Promise(setImmediate)` 让出事件循环一次。
- **元数据前缀快路径**:取行首到 `,"requestHeaders"` 之前的片段 + `}` → `JSON.parse`;失败 → 整行 `JSON.parse`;再失败 → 计入 `badLines` 并跳过。
  - **必须回退的另一种情形**:前缀里**取不到所需字段**时(例如字节数与截断标记不在元数据段——记录由别处构造时)→ 同样回退整行 parse。快路径是**优化**,不是**前提**:字段取不到就走全量 parse,不得静默给出缺字段的记录。
  - 记录字段顺序(元数据段 = `v`…`durationMs` + 截断标记 + 三侧字节数,之后才是 header 数组与 body)由 **T15 的记录字面量重排**保证;两者配套,缺一则退化为全量 parse(功能仍正确,只是慢)。
- `state` 判定:
  - `opts.isActiveFile(name)` 为真 → `'active'`;
  - 解压产出为空且文件字节数 > 0 → `'unreadable'`;
  - 解压流报错 → `'unreadable'`;
  - 否则 `'ok'`。
- 索引缓存:模块级 `Map`,键 `name|size|mtimeMs`,LRU 上限 8。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test tests/unit/test-capture-archive.js`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/capture-archive.js tests/unit/test-capture-archive.js
git commit -m "feat(archive): 归档扫描器与元数据索引

why: 落盘抓包结果目前完全无法在网页上查看；扫描 100MB 压缩文件若同步跑
会整体卡住代理主链路与在途 SSE 流。
what: src/capture-archive.js——文件枚举、异步分片 zstd 解压扫描、元数据
前缀快路径（只 parse 行首几百字节）、文件级三态（ok/active/unreadable）、
LRU 索引缓存。"
```

---

### Task 11: 环形缓冲、按 id 定位与取行

**Files:**
- Modify: `src/capture-archive.js`
- Test: `tests/unit/test-capture-archive.js`

**Interfaces:**
- Consumes: Task 10 的 `openArchive` / 索引缓存
- Produces: `src/capture-archive.js` 新增导出
  - `getArchiveRecord(dir, name, line)` → Promise<记录对象 | null>
  - `findLineById(entries, id)` → `line | null`
  - 环形缓冲:每个已扫描文件保留最近访问的 64 条原始行文本,总字节上限 16MB。

- [ ] **Step 1: 写失败的测试**

在 `tests/unit/test-capture-archive.js` 追加:

```js
test('getArchiveRecord 返回指定行的完整记录', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'));
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    const rec = await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 2);
    assert.strictEqual(rec.id, 2);
    assert.strictEqual(rec.responseBody, 'cde');
});

test('findLineById 命中正确行', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'));
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    const r = await archive.openArchive(dir, 'capture-20261206-001.zst', {});
    assert.strictEqual(archive.findLineById(r.entries, 3), 3);
    assert.strictEqual(archive.findLineById(r.entries, 999), null);
});

test('环形缓冲命中与重扫两条路径返回同一条记录', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'));
    await writeCapture(dir, 'capture-20261206-001.zst', [REC(1), REC(2), REC(3)]);
    await archive.openArchive(dir, 'capture-20261206-001.zst', {});   // 建索引并填缓冲
    const hit = await archive.getArchiveRecord(dir, 'capture-20261206-001.zst', 3);  // 缓冲命中
    assert.strictEqual(hit.id, 3);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/unit/test-capture-archive.js`
Expected: FAIL —— `getArchiveRecord is not a function`。

- [ ] **Step 3: 实现取行与环形缓冲**

- 模块级 `ringBuffers: Map<fileKey, { lines: [{line, text}], bytes }>`;每条记录原始行文本入缓冲,超 64 条或 16MB 则 FIFO 丢最旧。
- `getArchiveRecord(dir, name, line)`:
  - 缓冲命中 → `JSON.parse` 返回;
  - 未命中 → **重扫**:流式解压,逐行计数,到目标行即解析返回(前面的行只做字节跳过,不 JSON.parse);扫完未到 → `null`。
- `findLineById(entries, id)` → 在 `entries` 里找 `e.id === id` 的 `line`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/unit/test-capture-archive.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/capture-archive.js tests/unit/test-capture-archive.js
git commit -m "feat(archive): 环形缓冲、按 id 定位与取行

why: 点开某条记录要能秒回；但 zstd 单帧流不能随机定位，缓冲未命中时只能重扫。
what: 每文件保留最近访问的 64 条原始行（16MB 上限）；getArchiveRecord 缓冲命中
直取、未命中重扫定位；findLineById 提供 (file,id)→line 映射。"
```

---

### Task 12: 正文关键词搜索

**Files:**
- Modify: `src/capture-archive.js`
- Test: `tests/unit/test-capture-archive.js`

**Interfaces:**
- Consumes: Task 10 的扫描能力
- Produces: `src/capture-archive.js` 新增导出
  - `searchArchive(dir, name, q, opts)` → Promise<`{ hits: [{ line, side, snippet }], total, truncated }`>
    - `side` ∈ `'both'|'request'|'upstreamRequest'|'response'|'clientResponse'`
    - `snippet` = 命中位置前后各 120 字符;同一行多处命中取前 3 处。
    - `hits` 上限 200,超出置 `truncated: true`。
    - 匹配大小写不敏感。

- [ ] **Step 1: 写失败的测试**

在 `tests/unit/test-capture-archive.js` 追加:

```js
test('搜索命中行号与片段,大小写不敏感', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'));
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: '{"q":"Hello World"}' }),
        REC(2, { requestBody: '{"q":"无关"}' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'hello', { side: 'both' });
    assert.strictEqual(r.hits.length, 1);
    assert.strictEqual(r.hits[0].line, 1);
    assert.ok(r.hits[0].snippet.includes('Hello World'));
});

test('搜索可限定侧', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'));
    await writeCapture(dir, 'capture-20261206-001.zst', [
        REC(1, { requestBody: 'needle', responseBody: 'haystack' }),
    ]);
    const r = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'request' });
    assert.strictEqual(r.hits.length, 1);
    assert.strictEqual(r.hits[0].side, 'request');
    const r2 = await archive.searchArchive(dir, 'capture-20261206-001.zst', 'needle', { side: 'response' });
    assert.strictEqual(r2.hits.length, 0);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/unit/test-capture-archive.js`
Expected: FAIL —— `searchArchive is not a function`。

- [ ] **Step 3: 实现搜索**

- 全量流式扫描(异步分片),每条记录按 `side` 取对应 body 字段,`toLowerCase().includes(q.toLowerCase())` 判定。
- 命中则记 `{ line, side, snippet }`;snippet 取命中位置前后各 120 字符(不足则取到边界)。
- 命中数达 200 即停止扫描并置 `truncated: true`。
- **不缓存搜索结果**。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/unit/test-capture-archive.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/capture-archive.js tests/unit/test-capture-archive.js
git commit -m "feat(archive): 正文关键词搜索

why: 归档页要能在文件内按关键词定位到具体记录，而不是逐条肉眼翻。
what: searchArchive 全量异步分片扫描，按 side 限定字段，大小写不敏感，
返回命中行号与上下文片段，命中数上限 200。"
```

---

### Task 13: 归档 API 路由

**Files:**
- Modify: `src/impersonator.js`
- Test: `tests/integration/test-capture-archive-integration.js`

**Interfaces:**
- Consumes: Task 10–12 的 `src/capture-archive.js` 导出、Task 2 的 `captureFile` 字段
- Produces: 新增路由（均在 `/_admin/api/capture/` 前缀下）
  - `GET /files`（登录会话）→ `{ available, dir, files: [{name, bytes, mtimeMs, day, seq, active}] }`
  - `GET /archive?file=&offset=&limit=&status=&from=&to=&trunc=`（登录会话）→ `{ file, total, totalAll, offset, entries, scanMs, state, badLines, truncated, error }`
    - `total` = **过滤后**的条数；`totalAll` = **索引到的**条数（= 归档模块的 `indexed`，**不是**扫描总行数——那个叫 `total` 且含坏行，别混）
  - `GET /archive/record?file=&line=[&download=1]`（sudo）→ 完整记录 JSON;`download=1` → `Content-Disposition: attachment` + `Content-Type: application/json`
  - `GET /archive/search?file=&q=&side=&limit=`（sudo）→ `{ hits, total, truncated }`
  - `GET /body?id=[&file=][&side=]`（sudo）→ `text/plain; charset=utf-8` + 响应头 `X-Capture-Truncated` / `X-Capture-Bytes` / `X-Capture-Side`

- [ ] **Step 1: 写失败的测试**

新建 `tests/integration/test-capture-archive-integration.js`:

```js
// 集成测：归档 API（/files、/archive、/archive/record、/archive/search、/body）
// 夹具要点：抓包文件必须先收尾才能扫出内容（未收尾文件盘上是 0 字节）。
```

测试用例(逐条列出断言):
1. `GET /_admin/api/capture/files` → 200,`files` 含刚造的 `capture-*.zst`。
2. `GET /_admin/api/capture/archive?file=<name>` → 200,`entries` 长度等于造的记录数,`state === 'ok'`。
3. `GET /_admin/api/capture/archive?file=<name>&status=500` → 只返回 status 500 的记录。
4. `GET /_admin/api/capture/archive?file=<name>&trunc=1` → 只返回 `requestBodyTruncated||responseBodyTruncated` 为真的记录。
5. `GET /_admin/api/capture/archive/record?file=<name>&line=1` → 200,返回的 `id` 与造的记录一致。
6. `GET /_admin/api/capture/archive/record?file=<name>&line=1&download=1` → 响应头含 `content-disposition: attachment`。
7. `GET /_admin/api/capture/archive/search?file=<name>&q=关键词` → 200,`hits[0].line` 命中。
8. `GET /_admin/api/capture/body?id=<id>&file=<name>&side=response` → 200,`text/plain`,响应头 `x-capture-side: response`,正文等于造的 `responseBody`。
9. **路径穿越**:`file=../config` / `file=..%2Fconfig` / `file=etc%2Fpasswd` → 404 或 400,**不得返回文件内容**。
10. **sudo 门禁**:未提权时 `/archive/record`、`/archive/search`、`/body` → 403;`/files`、`/archive` → 200。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/integration/test-capture-archive-integration.js`
Expected: FAIL —— 路由未实现(404)。

- [ ] **Step 3: 实现 `/files` 与 `/archive`**

在 `src/impersonator.js` 的 `handleAdminRequest` 里,紧跟既有的 `/api/capture/stream` 路由之后插入。

- 文件名校验辅助(模块级):
  ```js
  // 归档文件名白名单：只允许 capture-*.zst，杜绝路径穿越
  const isCaptureFileName = (name) =>
      typeof name === 'string' && /^capture-\d{8}-\d{3,}\.zst$/.test(name);
  ```
- `/files`:`cfg.capture.dir` 未配置 → `{ available: false, dir: '', files: [] }`;否则用 `archive.listCaptureFiles(archive.resolveCaptureDirPath(cfg.capture.dir), { isActiveFile })`。
  - `isActiveFile`:用 `capture.makeName(state.files.day, state.files.seq)` 反推当前活动文件名（`state.files` 无 name 字段）。
- `/archive`:`file` 不匹配白名单 → 404;否则 `await archive.openArchive(...)` 拿 entries,再按 `status`/`from`/`to`/`trunc` **在内存里过滤**,返回 `total`(过滤后)与 `totalAll`(= 归档模块的 `indexed`,即实际入库条数),`offset`/`limit` 切片(`limit` 默认 200、上限 1000)。

- [ ] **Step 4: 实现 `/archive/record`、`/archive/search`、`/body`**

- 三者都要 sudo 校验(照抄既有 `/api/capture/detail` 的 `SUDO_COOKIE` + `admin.verifySudo` 段落)。
- `/archive/record`:`await archive.getArchiveRecord(dir, file, line)`;`null` → 404。
  - **`/body` 的 (file,id) → line 路径必须先 `openArchive` 拿 entries 再 `findLineById(entries, id)`**
    （`findLineById` 的签名是"在已建好的索引里查"，不是"按 file 自行建索引"）。
- `/archive/search`:`await archive.searchArchive(dir, file, q, { side, limit })`。
- `/body`:
  - `id` 必填(非整数 → 400)。
  - 先查内存缓冲:`capture.getDetail(capState, id)` → 命中则取对应侧 body。
  - 未命中且给了 `file` → `findLineById` → `getArchiveRecord` → 取对应侧 body。
  - 都不中 → 404,`{ error }` 取值区分 `'record not in memory and file not finalized'` / `'record not written'` / `'captureFile missing'`。
  - 响应头 `X-Capture-Truncated`(`'1'`/`'0'`)、`X-Capture-Bytes`、`X-Capture-Side`;正文 `text/plain; charset=utf-8`。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test tests/integration/test-capture-archive-integration.js`
Expected: PASS(全部用例绿)。

- [ ] **Step 6: 提交**

```bash
git add src/impersonator.js tests/integration/test-capture-archive-integration.js
git commit -m "feat(admin): 归档检索 API

why: 归档页需要后端接口:列文件、取记录分页、筛选、搜索、导出、body 取数。
what: 新增 /api/capture/files、/archive、/archive/record、/archive/search、
/body 五个路由；文件名白名单防路径穿越；body/detail/search 走 sudo 门禁；
body 用响应头带截断标记与侧别。"
```

---

### Task 14: 强制落盘当前文件

**Files:**
- Modify: `src/impersonator.js`
- Test: `tests/integration/test-capture-archive-integration.js`

**Interfaces:**
- Consumes: Task 2 的 `capture.flushCurrent`
- Produces: 路由 `POST /_admin/api/capture/flush`（sudo）→ `{ ok: true, flushed: { name, bytes } | null }`;**必须 await 收尾完成才回响应**。

- [ ] **Step 1: 写失败的测试**

在 `tests/integration/test-capture-archive-integration.js` 追加:

```js
// 强制落盘：开窗 → 打请求 → flush → 立刻能扫出记录
test('POST /_admin/api/capture/flush 落盘后文件立即可读', async () => {
    // 1. sudo 提权
    // 2. POST /_admin/api/capture { durationMin: 5 } 开启抓包
    // 3. 经代理打一个请求（产生至少一条记录）
    // 4. POST /_admin/api/capture/flush → 200，flushed.name 非空
    // 5. GET /_admin/api/capture/archive?file=<flushed.name> → entries 长度 ≥ 1
});

test('未提权时 flush 403', async () => {
    // POST /_admin/api/capture/flush 无 sudo cookie → 403
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/integration/test-capture-archive-integration.js`
Expected: FAIL —— 路由未实现(404)。

- [ ] **Step 3: 实现 flush 路由**

在 `src/impersonator.js` 里,紧跟既有 `POST /api/capture` 路由之后:

```js
// 强制落盘当前抓包文件：压缩帧收尾 → 该文件变成可读的"已收尾"文件。
// 与开启/停止同款 sudo 门禁（写操作，且落的是完整报文）。
// 必须 await 收尾完成才回响应，否则前端跳归档页会扑空。
if (pathname === '/_admin/api/capture/flush' && req.method === 'POST') {
    if (!cfg.admin.sudoPassword) return adminJson(res, 403, { error: 'sudo 模式未启用' });
    const sudoToken = parseCookies(req)[SUDO_COOKIE];
    if (!sudoToken) return adminJson(res, 403, { error: '需要 sudo 提权，请先完成提权' });
    if (!admin.verifySudo(sudoToken, cfg.admin.sudoPassword)) {
        return adminJson(res, 403, { error: 'sudo 会话已过期或无效，请重新提权' });
    }
    const r = capture.flushCurrent(capState);
    await r.done;                      // 收尾完成才回响应
    console.log(`[${new Date().toISOString()}] 抓包审计: 强制落盘 ${r.flushed ? r.flushed.name : '(无活动文件)'}`);
    return adminJson(res, 200, { ok: true, flushed: r.flushed });
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/integration/test-capture-archive-integration.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/impersonator.js tests/integration/test-capture-archive-integration.js
git commit -m "feat(admin): 强制落盘当前抓包文件

why: 未收尾的抓包文件在盘上是 0 字节（压缩器从不 flush），抓包进行中无法
查看已落盘内容；用户需要一个手动出口。
what: POST /_admin/api/capture/flush（sudo）调用 capture.flushCurrent 并
await 收尾完成才回响应；收尾后该文件立即可被归档扫描读出。"
```

---

# Part D —— 客户端侧字节、页面与集成

### Task 15: 客户端侧响应字节（写路径 tee）

**Files:**
- Modify: `src/impersonator.js`
- Test: `tests/unit/test-capture.js`、`tests/integration/test-capture-archive-integration.js`

**Interfaces:**
- Consumes: Task 2 的 `captureFile` 与字节数字段回填
- Produces: 记录新增字段 `clientResponseBody` / `clientResponseBodyTruncated` / `clientResponseBodyBytes`;`capCtx` 新增同名字段。
- 规则:**仅当 `needsConversion || rewriteModel` 时抓**;直连未改写时该字段**不存在**。

- [ ] **Step 1: 写失败的测试**

在 `tests/integration/test-capture-archive-integration.js` 追加:

```js
// 协议转换场景：记录里同时有上游响应体与客户端响应体，且内容不同
test('转换场景同时记录上游响应体与客户端响应体', async () => {
    // 起一个 anthropic-compat 端点（backend 为 openai mock）
    // 打开抓包 → 打一个请求 → flush → 读记录
    // 断言 rec.responseBody 含上游特征（openai 形态）
    // 断言 rec.clientResponseBody 含客户端形态（anthropic 形态）
    // 断言 rec.clientResponseBodyBytes > 0
});

// 直连未改写场景：没有客户端响应体字段
test('直连未改写时不产生 clientResponseBody', async () => {
    // 断言 rec.clientResponseBody === undefined
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/integration/test-capture-archive-integration.js`
Expected: FAIL —— `clientResponseBody` 不存在。

- [ ] **Step 3: 准备 anthropic-compat 端点夹具（前置）**

现有 e2e 端点全是 `protocol: 'openai'`(经 `PROTOCOL_ALIASES` 映射为 `passthrough`),**没有 anthropic-compat 端点**,而"客户端侧字节"只在协议转换场景存在。

在 `tests/e2e/start-impersonator.js` 的 `endpointsFile` 初始端点数组里追加:

```js
{ path: '/mock/anthropic', protocol: 'anthropic', default_backend: 'mock',
  mappings: [{ pattern: '^claude-', target_backend: 'mock', target_model: 'mock-model' }] },
```

（`protocol: 'anthropic'` 经 `PROTOCOL_ALIASES`(config.js:208)映射为 `anthropic-compat`;后端 `mock` 的 protocol 是 `openai` → 构成"anthropic-compat → openai"转换部署。）

- [ ] **Step 4: 实现客户端侧采集**

在 `src/impersonator.js`:

- `capCtx` 初始化处加 `clientResponseBody: '', clientResponseBodyTruncated: false`。
- 新增辅助:
  ```js
  // 客户端侧响应体采集（仅转换/改写场景）：直连未改写时客户端字节 == 上游字节，
  // 不重复抓（否则响应侧体积翻倍）。
  const captureClientBody = capCtx ? (buf) => {
      capCtx.clientResponseBodyTruncated = cfg.capture.maxBody > 0 && buf.length > cfg.capture.maxBody;
      capCtx.clientResponseBody = (capCtx.clientResponseBodyTruncated
          ? buf.subarray(0, cfg.capture.maxBody)
          : buf).toString('utf8');
  } : null;
  ```
- **流式协议转换**:`proxyRes.pipe(transformer).pipe(res)` → 改为在 transformer 上再挂一道 tee:
  ```js
  proxyRes.pipe(transformer);
  if (captureClientBody) {
      const tee = attachTee(transformer, cfg.capture.maxBody);
      tee.done.then((buf) => { captureClientBody(buf); finalizeCapture(); });
      tee.pipe(res);
  } else {
      transformer.pipe(res);
  }
  ```
  （`attachTee` 内部已 `src.pipe(tee)`,故调用方只需 `tee.pipe(res)`。）
- **非流式协议转换**:`res.end(responseStr)` 前用 `captureClientBody(Buffer.from(responseStr))`。
- **`rewriteModel` + SSE**:在 `createModelRewriteStream` 的输出上挂 tee,同上。
- **`rewriteModel` + JSON**:`res.end(out)` 前用 `captureClientBody(out)`。
- **记录字面量重排(归档扫描器前缀快路径的前提)**:`src/impersonator.js` 的 `finalizeCapture` 里构造 `record` 的对象字面量,字段顺序即落盘 JSON 的字段顺序。把**截断标记与三侧字节数移到 `requestHeaders` 之前**(元数据段):
  ```
  v, t, id, method, path, endpoint, backend, modelRequested, modelFinal,
  status, protocolConverted, stream, durationMs,
  requestBodyTruncated, responseBodyTruncated,
  requestBodyBytes, responseBodyBytes, upstreamRequestBodyBytes,   // ← 本任务新增
  requestHeaders, upstreamRequestHeaders, responseHeaders,
  requestBody, responseBody, [upstreamRequestBody], [clientResponseBody…]
  ```
  - 归档扫描器(T10)的快路径切在 `,"requestBody":` 之前 → 拿到元数据段(含字节数与截断标记)+ 三个 header
    数组(content-type 在 header 数组里),**body 完全不 parse**。
  - **注意**:本条改动(把字节数等字段从 capture.js 的尾部追加改成写进字面量)是 T10 的快路径**真正生效**的前提——
    字节数现在排在 record 尾部(`requestBody` 之后),切点取不到 → 快路径会退化成整行 parse。
  - `captureFile` 由 `src/capture.js` 在选定文件后回填 → 落在 JSON 末尾;归档侧按 (file, line) 定位不需要它在前缀里,无需调整。
  - 字节数在 `src/capture.js` 的 `ingest` 里也会被重算并覆盖(同值),**键的位置仍以字面量首次插入为准** → 落盘 JSON 里字节数位于元数据段 ✓。

- **记录组装**(`finalizeCapture` 的 record 对象)追加:
  ```js
  if (capCtx.clientResponseBody) {
      record.clientResponseBody = capCtx.clientResponseBody;
      record.clientResponseBodyTruncated = capCtx.clientResponseBodyTruncated;
      record.clientResponseBodyBytes = Buffer.byteLength(capCtx.clientResponseBody, 'utf8');
  }
  ```
  （字段不存在即表示"客户端字节 == 上游字节"。）

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test tests/integration/test-capture-archive-integration.js && node --test tests/unit tests/integration`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/impersonator.js tests/integration/test-capture-archive-integration.js tests/e2e/start-impersonator.js
git commit -m "feat(capture): 记录客户端侧响应字节

why: 抓的是上游原始字节，客户端真正收到的形态（转换后的 Anthropic）不在
抓包里，结构化视图给的是上游对象，Anthropic 响应族在转换部署下不可达。
what: 转换/改写出口多挂一道 capped tee，回填 clientResponseBody/
Truncated/Bytes；直连未改写时不抓（客户端字节等于上游字节）。"
```

---

### Task 16: 归档页前端

**Files:**
- Modify: `public/admin.html`
- Test: `tests/e2e/specs/admin-capture-archive.spec.js`（新建）

**Interfaces:**
- Consumes: Task 13 的 `/api/capture/files`、`/api/capture/archive`、`/api/capture/archive/record`、`/api/capture/archive/search`;Task 5 的 `mountVirtualText`
- Produces: 新页面模式 `archive`(`/_admin/archive`)
  - `ADMIN_MODE` 增 `archive` 分支;页面标题「归档」。
  - DOM:`#archive-block` → 左 `#archive-files`、右 `#archive-toolbar` + `#archive-entries` + `#archive-detail`。
  - `initArchivePage()` → 拉文件列表 → 选中首个 → 拉记录 → 渲染。
  - `renderArchiveEntries(entries, total)` → 虚拟滚动列表。
  - `renderArchiveDetail(record)` → 复用抓包页的详情渲染(headers 三段 + body 段)。
  - 筛选:状态码、时间范围、只看截断;搜索:关键词 + 侧别。

- [ ] **Step 1: 写失败的 e2e**

新建 `tests/e2e/specs/admin-capture-archive.spec.js`:

```js
test('归档页：选文件 → 浏览记录 → 筛选 → 搜索 → 详情 → 导出', async ({ page }) => {
    // 0. 前置：用 helpers/ui.js 的 loginAndSudo(page, creds) 完成登录 + 提权
    //    （const { loginAndSudo } = require('../helpers/ui');）
    // 1. 开抓包（POST /_admin/api/capture {durationMin}）+ 打请求 + flush（造出可读文件）
    // 2. goto /_admin/archive
    // 3. 断言文件列表出现 capture-*.zst
    // 4. 点击文件 → 记录列表出现
    // 5. 状态码筛选 500 → 记录列表只剩该条
    // 6. 搜索关键词 → 命中提示出现
    // 7. 点记录 → 详情面板出现 headers 段
    // 8. 点导出 → 断言下载响应头含 content-disposition
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd tests/e2e && npx playwright test specs/admin-capture-archive.spec.js`
Expected: FAIL —— 页面 404(路由未放行 `/\_admin/archive`)。

- [ ] **Step 3: 放行页面路由并加模式**

> e2e 提示:登录 + 提权用既有助手 `require('../helpers/ui').loginAndSudo(page, creds)`
> （`creds` 从 `../.e2e-credentials.json` 读），node 侧打代理用 `@playwright/test` 的
> `request.newContext()`（同 admin-capture.spec.js 的 `api` 变量写法）。

- `src/impersonator.js`:页面本体路由的 pathname 列表加入 `/_admin/archive` 与 `/_admin/capture/body`。
- `public/admin.html`:`ADMIN_MODE` 分派加 `archive`(以及 Task 17 的 `body`);标题映射加「归档」;`bootCurrentMode` 加 archive 分支 → `resumeArchivePage()`。
- config 页顶栏加「归档」链接(`#link-archive`,`target="_blank"`),并在 `body:not([data-mode="config"])` 的隐藏规则里一并隐藏。

- [ ] **Step 4: 实现归档页 DOM 与逻辑**

- 左栏文件列表:按日期分组,显示文件名、字节数、mtime、记录数(未扫描显示 `—`);**活动文件**(后端 `active:true`)条目右侧给「落盘」按钮 → `POST /api/capture/flush` → 重新拉列表。
- 右栏工具条:状态码输入、时间起止、"只看截断"复选、搜索框 + 侧别下拉。
- 记录列表:`mountVirtualText` 虚拟滚动,固定行高,行内容 `[时间] 状态 方法 路径 → 端点@后端 模型 耗时 大小 截断标记`;分页按需拉取(offset/limit)。
- 详情面板:点行 → `GET /api/capture/archive/record?file=&line=` → 用抓包页既有的 `buildHeaderSection` / `buildBodySection` 渲染。
- 空态:未配 `CAPTURE_DIR` → "服务端未配置 CAPTURE_DIR" + 配置页链接;文件为空 → "暂无落盘抓包文件";活动文件 → "该文件仍在写入,内容将在窗口停止后完整"。
- 401 → 走既有的共享登录卡落点;403 → `openSudoModal()`。

- [ ] **Step 5: 运行 e2e 确认通过**

Run: `cd tests/e2e && npx playwright test specs/admin-capture-archive.spec.js`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add public/admin.html src/impersonator.js tests/e2e/specs/admin-capture-archive.spec.js
git commit -m "feat(admin): 归档浏览页

why: 落盘的 zstd 抓包结果此前完全无法在网页上查看，出了事只能上机器手工解压。
what: /_admin/archive 页面——文件列表（含活动文件与落盘按钮）、记录虚拟滚动
列表、状态码/时间/截断筛选、正文关键词搜索、详情面板、单条导出。"
```

---

### Task 17: 大 body 独立页与三档 tab 框架

**Files:**
- Modify: `public/admin.html`
- Test: `tests/e2e/specs/admin-capture-archive.spec.js`

**Interfaces:**
- Consumes: Task 13 的 `/api/capture/body`;Task 4 的 `window.ViewerJsonScan.toLogicalLines`;Task 5 的 `mountVirtualText` / `buildHighlightedPre`;Task 7/9 的族解析器;Task 8 的 `assembleSse`
- Produces:
  - 新页面模式 `body`(`/_admin/capture/body`),参数 `?id=&file=&side=`。
  - admin.html 内的 `renderBodyTabs(container, opts)` → 三档 tab(`结构化 | JSON | 原文`);`opts = { text, side, truncated, familyHint }`。
  - `renderFamilyTimeline(container, ir)` → 族专用时间线 DOM。

- [ ] **Step 1: 写失败的 e2e**

在 `tests/e2e/specs/admin-capture-archive.spec.js` 追加:

```js
test('大 body 独立页：虚拟滚动渲染且行数远小于总量', async ({ page }) => {
    // 用大 body 夹具（既有 __big?kb=3072 会被截断到 1MB）
    // goto /_admin/capture/body?id=<id>&file=<name>&side=response
    // 断言 .jv-scroller 可见；.jv-line 数量 < 300（虚拟化生效）
});

test('body 段三档 tab：结构化 / JSON / 原文', async ({ page }) => {
    // 抓包页展开一条 Anthropic 形态请求
    // 断言 tab 存在；切到「原文」断言能看到未 pretty 的原文
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd tests/e2e && npx playwright test specs/admin-capture-archive.spec.js`
Expected: FAIL —— 页面与 tab 不存在。

- [ ] **Step 3: 实现三档 tab 框架**

- `renderBodyTabs(container, opts)`:
  - 建 tab 栏(三个按钮),默认停在 `结构化`(若可识别或用户手动指定)否则停在 `JSON`。
  - `结构化` tab:用 `ViewerFamilies.detectFamilyForSide(text, {endpointProtocol, backendProtocol, side})` 认族;认不出 → 显示"无法自动识别协议族,请手动选择" + 族选择器(下拉:`自动 / Anthropic / Chat / Responses`);选定后用对应族解析器消费事件流 → `renderFamilyTimeline`。
  - `JSON` tab:`text` 过大时走增量路径(`ViewerJsonScan.toLogicalLines` 逐段),否则直接用;用 `buildHighlightedPre` 或虚拟滚动渲染。
  - `原文` tab:`text` 原样,逐行渲染(大文本用 `mountVirtualText`)。
  - 切 tab **不重新取数**(内容已在内存)。
- `renderFamilyTimeline(container, ir)`:
  - 摘要卡:一行徽标(model / id / 结束原因 / usage)。
  - 消息卡:左侧 role 徽标,右侧段;thinking/reasoning 段默认折叠;tool_use 段渲染成"工具调用"卡(参数 JSON 折叠高亮);tool_result 段渲染成"工具返回"卡。
  - 工具清单:折叠区。
  - 块数护栏:消息块 ≤500、段 ≤5000,超出只渲染前 N 条并提示。
  - **截断**:IR 的 `truncated` 为真 → 末尾加"内容被截断(已显示前 N 条)"标记 + "在原文 tab 查看完整字节"入口。

- [ ] **Step 4: 实现大 body 页**

- `/_admin/capture/body` 模式:读 `?id=&file=&side=` → `GET /api/capture/body?id=&file=&side=` → `resp.text()` 取正文;读 `X-Capture-Truncated` / `X-Capture-Bytes` 决定文案与体量展示。
- 文本按行起点偏移数组(`Uint32Array`)索引,可视窗惰性切行;**不预切全量行数组**。
- **大 JSON 的随机访问靠"行索引",不靠字节偏移续扫**（扫描器不支持从任意偏移续扫——那需要恢复
  容器栈,不在其接口内）。两种模式:
  - **行索引存每行的 pretty `text`**（内存与 body 同量级）→ 可拖动滚动条随机跳到任意 pretty 位置,
    渲染与全量路径**逐字一致**;
  - **总量超预算**（建议 64MB pretty 文本）→ 只存行号不存 text,**降级为顺序增量加载**
    （滚到哪里扫到哪里,不支持拖动跳转),页面明示"内容过大,已切换为顺序加载"。
- **原文 tab** 始终按原文换行位置精确切片（原文即原文,不存在 pretty/原文不一致问题）。
- **不要用 `srcStart`/`srcEnd` 切片重拼 pretty 行**:原文切片保留 `1.0`（pretty 是 `1`）、缺 `: ` 后的
  空格,与全量路径不等价。`srcStart`/`srcEnd`/`indent` 保留为"每行覆盖的原文区间 + 缩进"元数据,
  不是任何渲染路径的前置条件。
- JSON tab 用 `ViewerJsonScan.toLogicalLines` 的增量路径(大文本时只扫到可视窗)。
- 无 `id` → "缺少定位参数"空态;404 → 按服务端返回的 error 区分三种文案(未收尾 / 未落盘 / 旧格式)。

- [ ] **Step 5: 运行 e2e 确认通过**

Run: `cd tests/e2e && npx playwright test specs/admin-capture-archive.spec.js`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add public/admin.html tests/e2e/specs/admin-capture-archive.spec.js
git commit -m "feat(admin): 三档 tab 框架、族专用时间线与大 body 独立页

why: body 需要能按协议族给出针对性设计的结构化视图，且大体量要能虚拟滚
动细看；截断体也要能部分结构化。
what: renderBodyTabs（结构化|JSON|原文）+ renderFamilyTimeline（摘要卡、
消息卡、思考/工具折叠、块数护栏、截断标记）+ /_admin/capture/body 页。"
```

---

### Task 18: mock 后端真形态 SSE 与 e2e 组装断言

**Files:**
- Modify: `tools/mock-backend.js`、`tests/e2e/mock-rules.json`、`tests/e2e/specs/admin-capture-archive.spec.js`
- Test: 同上 e2e

**Interfaces:**
- Consumes: Task 8 的 `assembleSse`（浏览器全局 `ViewerSse`）
- Produces: mock 规则支持 `sse.family: 'anthropic'`,发 Anthropic 形态事件流（`message_start` / `content_block_start` / `content_block_delta` / `content_block_stop` / `message_delta` / `message_stop`）。

- [ ] **Step 1: 写失败的 e2e**

在 `tests/e2e/specs/admin-capture-archive.spec.js` 追加:

```js
test('SSE 响应：结构化 tab 显示族专用时间线与 usage', async ({ page }) => {
    // 打 mock 的 Anthropic 形态 SSE 规则
    // 展开详情 → 结构化 tab → 断言出现消息卡与 usage 数字
});

test('SSE 组装纯函数：page.evaluate 直调浏览器全局', async ({ page }) => {
    await page.goto('/_admin/capture');
    const out = await page.evaluate(() => {
        const r = window.ViewerSse.assembleSse(
            'event: message_start\\ndata: {"type":"message_start","message":{"id":"m","model":"c","content":[]}}\\n\\n' +
            'event: content_block_delta\\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\\n\\n',
            {});
        return { family: r.family, text: r.result && r.result.content[0].text };
    });
    expect(out.family).toBe('anthropic');
    expect(out.text).toBe('hi');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd tests/e2e && npx playwright test specs/admin-capture-archive.spec.js -g "SSE"`
Expected: FAIL —— mock 发的是 `data: {"chunk":...}`,不是任何一族的协议形态。

- [ ] **Step 3: 扩 mock 后端**

在 `tools/mock-backend.js` 的 `sendSse` 里,当 `rule.sse.family === 'anthropic'` 时改发 Anthropic 形态事件(依次 `message_start`、`content_block_start`、`content_block_delta`×count、`content_block_stop`、`message_delta`(带 `usage.output_tokens`)、`message_stop`);其余规则维持现状(`data: {chunk}` + `[DONE]`)。

在 `tests/e2e/mock-rules.json` 加一条:

```json
{ "method": "POST", "pathPrefix": "/mock/v1/sse-anthropic", "status": 200,
  "sse": { "family": "anthropic", "count": 2, "intervalMs": 30, "text": "预置SSE" } }
```

- [ ] **Step 4: 运行 e2e 确认通过**

Run: `cd tests/e2e && npx playwright test specs/admin-capture-archive.spec.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add tools/mock-backend.js tests/e2e/mock-rules.json tests/e2e/specs/admin-capture-archive.spec.js
git commit -m "test(e2e): mock 后端发 Anthropic 形态 SSE

why: 既有 mock 的 SSE 是 data:{chunk} + [DONE]，不属于任何协议族，族识别只
会落到 unknown 降级支路，测不到组装与族视图。
what: mock 支持 sse.family='anthropic' 的真形态事件流；新增规则
/mock/v1/sse-anthropic；e2e 断言结构化时间线、usage 与 page.evaluate 直调
浏览器全局组装器。"
```

---

### Task 19: 文档同步

**Files:**
- Modify: `README.md`、`README.en.md`、`impersonator.env.example`

**Interfaces:**
- Consumes: 全部前置任务的最终形态
- Produces: 无代码接口。

- [ ] **Step 1: 更新 README.md**

在「管理页面」一节补:
- `/_admin/archive` — 归档浏览:选落盘抓包文件 → 浏览记录 → 筛选/搜索 → 导出。
- 「请求流」条目补:body 高亮、族专用结构化视图(Anthropic/OpenAI Chat/OpenAI Responses)、SSE 三档视图、超大包新页面查看、强制落盘按钮。
- 「抓包」章节补:落盘文件需**收尾**才可读(压缩帧未 flush),页面提供「立即落盘」;记录新增 `captureFile` 与客户端侧响应体(仅转换/改写场景)。
- 「目录结构」表补 `src/viewer/`(浏览器共享模块,须随 src 部署)与 `src/capture-archive.js`。
- 部署说明:部署物从"只有 public/admin.html"改为"public/admin.html + src/viewer/"。

- [ ] **Step 2: 更新 README.en.md**

同 README.md 的英文对应版本(保持两版章节结构一致)。

- [ ] **Step 3: 更新 impersonator.env.example**

在抓包配置段补一行说明:"归档页读取同一目录下的 capture-*.zst;抓包进行中的文件尚未收尾,可在管理页『立即落盘』后再查看。"

- [ ] **Step 4: 跑全量测试确认无回归**

Run: `npm test && cd tests/e2e && npx playwright test`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add README.md README.en.md impersonator.env.example
git commit -m "docs: 归档浏览页、族专用视图与大 body 页的文档同步

why: 管理台的三个观测页与新增的共享模块目录、落盘可读性约束都需要在
README 与 env 示例里写清楚，否则部署方会漏文件、也会误以为抓包中就能翻
落盘结果。
what: README 中英双语补归档页/族视图/SSE 三档/强制落盘/部署物清单;
env 示例补归档读取说明。"
```

---

## 自查记录

- **Spec 覆盖**:spec 的每一节都落到任务——§7.1→T2/T15;§7.2→T10;§7.3→T13;§7.4→T5;§7.5→T5/T17;§7.5.1→T17;§7.6→T8;§7.7→T17;§7.8→T17;§7.9→T16;§7.9.1→T16;§7.10→T19;§7.11→T2;§7.12→T6/T7/T9/T17;§7.13→T3/T4/T5;§7.15→T6/T15/T1;§7.16→T15;§7.17→T1;§7.18→T14。**无缺口**。
- **步骤粒度**:每个步骤一个动作 + 可检查结果;接口块给出精确签名,未把实现体写进计划(排版算法等以规则形式钉住)。
- **类型一致**:`scan`/`scanAll`/`toLogicalLines`/`formatScalar`/`parseSseEvents`/`assembleSse`/`FAMILIES`/`detectFamily`/`detectFamilyForSide`/`createRequestParser`/`parseRequestFamily`/`createResponseParser`/`parseResponseFamily`/`listCaptureFiles`/`openArchive`/`getArchiveRecord`/`findLineById`/`searchArchive`/`resolveCaptureDirPath`/`flushCurrent` —— 前后一致。
- **Review Focus**:五条均有对应任务的测试(①T10/T16 ②T7/T9/T16 ③T15 ④T6/T9 ⑤T8)。
- **比例**:计划约 900 行,spec 约 950 行——计划只给决策与测试,不含实现体。
