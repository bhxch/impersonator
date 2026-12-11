# 管理控制台（sudo 写入 / 双页日志 / 抓包）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按 spec 实现 sudo 写入（ENDPOINTS_FILE + PUT endpoints）、进程内双页日志、旁路抓包（定时窗口/压缩滚动/懒加载查看），并保持代理热路径闲时零开销。

**Architecture:** 零依赖 CommonJS 模块拆分——`logbuf.js`（console patch+环形缓冲）、`capture.js`（抓包全链路：目录探测/定时窗口/掩码组装/压缩写盘队列/轮转/惰性内存缓冲）、`endpoints-store.js`（凭据合并/白名单整形/0600 原子写/保存串行链）三个新模块；`impersonator.js` 只做接线（ENDPOINTS_FILE 分层、rev、新管理路由、tee 挂点）；`admin.html` 内联演进前端。数据流严格按 spec 旁路纪律：关闭零钩子、开启仅落盘链、查看才付交互成本。

**Tech Stack:** Bun 运行时、`node:zlib` zstd（builder check 已实测 Bun 1.4.5 可用）、`node --test`（集成 spawn 真实 bun 服务）、原生 DOM（虚拟滚动/textContent，零 innerHTML）。

**Spec:** `docs/superpowers/specs/2026-12-05-admin-console-design.md`（20 节完整版，含 11–20 节拍板记录——本计划的语义来源，冲突时以 spec 为准）

> **路径订正（2026-12-06 目录重整）**：本文 `Files:` 段的路径已按 2026-12-06 目录重整核对并订正为当前真实路径（`src/` `tests/` `public/` `deploy/`）；重整前的原始路径见 git 历史。

## Global Constraints

- 零 npm 依赖、纯 CommonJS、无构建链；服务经 Bun 运行（`impersonator.service`）。
- 凭据完整值不出服务端：API 响应、日志、抓包产物一律掩码（`admin.maskToken` 单一实现）。
- 前端一律 `textContent`/`createTextNode`，**不使用 innerHTML**（spec 反目标）。
- 旁路纪律：热路径 O(1)；tee 收满即 drain 不反压；写盘队列上限 64 条超限丢新；旁路失败仅 warn 不影响代理。
- 闲时不变式：未配置 `CAPTURE_DIR` 零钩子零开销；已配置关闭允许每请求一次 O(1) 布尔判断；开启无人看仅落盘链；内存缓冲惰性填充（30s 无订阅不 push）。
- `ENDPOINTS_FILE` 文件必须存在（缺失=配置失败：启动退出/reload 保旧）；endpoints.json 写盘显式 0600；写盘前白名单整形、剥离 matchPath。
- rev 格式 `<启动时刻 epoch>-<计数>`；并发保存串行段执行时重查 rev（后到者 409）。
- commit 用 Angular 规范（feat/fix/docs/test），每任务至少一个 commit。
- 测试命令：单元 `node --test test-<file>.js`；集成 `node --test test-admin-integration.js` 等（需本机 bun）；全量回归 `node --test`。

## Review Focus

对使用此人最可能咬人的五类输入（spec 隐含但无单测覆盖的），每条已钉进对应任务的测试步骤：

1. **mapping pattern 含引号/`#`/换行** → 保存走白名单重构+`JSON.stringify` 落盘，reload 与代理照常（Task 10 集成断言）。
2. **SSE 长流 + 抓包开启** → tee 收满 `CAPTURE_MAX_BODY` 后 drain，流正常结束、截断标记 true（Task 12 集成）。
3. **双标签页同 rev 并发保存** → 执行段重查，先到生效、后到 409（Task 10 集成）。
4. **凭据完整值泄漏面** → 抓包文件与 API 响应中无完整 token（Task 4/12 掩码断言）。
5. **`CAPTURE_DIR` 指向不可创建路径** → `resolveCaptureDir` 返回 error 不抛、抓包不可用仅 warn，代理转发不受影响（Task 4 单测钉 error 分支；Task 11 集成中开抓包流程前置失败路径不进热分支）。

---

### Task 1: config.js 扩展——SENSITIVE_KEYS 与 buildConfig 新字段

**Files:**
- Modify: `src/config.js`（SENSITIVE_KEYS 行 7、buildConfig 97-174）
- Test: `tests/unit/test-reload.js`（现有 buildConfig describe 内追加）

**Interfaces:**
- Produces: `SENSITIVE_KEYS` 含 `'ENDPOINTS_FILE','SUDO_PASSWORD','CAPTURE_DIR'`；`buildConfig(env)` 返回新增 `admin.sudoPassword`（string，缺省 `''`）、`log.bufferSize`（number）、`capture = { dir, maxBody, maxFileSize, keepDays }`。后续所有任务从 `cfg.capture`、`cfg.log.bufferSize`、`cfg.admin.sudoPassword` 读配置。

- [ ] **Step 1: 写失败测试**（`test-reload.js` buildConfig describe 内）

```js
it('新增字段: sudoPassword/log.bufferSize/capture 且钳制生效', () => {
    const cfg = config.buildConfig({ SUDO_PASSWORD: 'sp', LOG_BUFFER_SIZE: '1',
        CAPTURE_DIR: '/tmp/cap', CAPTURE_MAX_BODY: '999', CAPTURE_MAX_FILE_SIZE: 'abc',
        CAPTURE_KEEP_DAYS: '9999' });
    assert.equal(cfg.admin.sudoPassword, 'sp');
    assert.equal(cfg.log.bufferSize, 100);            // 钳下界
    assert.deepEqual(cfg.capture, { dir: '/tmp/cap', maxBody: 1048576,   // 999 非法回退默认
        maxFileSize: 104857600, keepDays: 365 });       // abc 回退默认; 9999 钳上界
    const cfg2 = config.buildConfig({});
    assert.equal(cfg2.admin.sudoPassword, '');
    assert.equal(cfg2.log.bufferSize, 1000);
    assert.equal(cfg2.capture.dir, '');
});
it('敏感键扩充: ENDPOINTS_FILE/SUDO_PASSWORD/CAPTURE_DIR 第二文件即拒', () => {
    assert.throws(() => config.mergeEnvFirstWins({}, [{}, { SUDO_PASSWORD: 'x' }]));
    assert.throws(() => config.mergeEnvFirstWins({}, [{}, { CAPTURE_DIR: 'x' }]));
    assert.throws(() => config.mergeEnvFirstWins({}, [{}, { ENDPOINTS_FILE: 'x' }]));
});
```

- [ ] **Step 2: 跑测确认失败**：`node --test test-reload.js` → FAIL
- [ ] **Step 3: 实现**：SENSITIVE_KEYS 追加三键；buildConfig 内 `sudoPassword`、`log.bufferSize`（`parseInt` 非法/NaN → 默认 1000 + `console.warn`，再 clamp [100,100000]）、`capture`（dir 字符串原样；maxBody 默认 1048576 钳 [1024,104857600]；maxFileSize 默认 104857600 钳 [1048576, 4294967296]；keepDays 默认 7 钳 [1,365]，全部非法回退默认 + warn）。
- [ ] **Step 4: 跑测通过**：`node --test test-reload.js` → PASS
- [ ] **Step 5: Commit**：`git commit -m "feat(config): sudo/抓包/日志缓冲配置段与敏感键扩充"`

### Task 2: admin.js sudo 会话

**Files:**
- Modify: `src/admin.js`（sessionKey 附近新增，module.exports 追加）
- Test: `tests/unit/test-admin.js`

**Interfaces:**
- Produces: `sudoKey(password)`（sha256 of `impersonator-sudo:<password>`）、`issueSudo(password, ttlSec=900)` → JWT（payload `{iat, exp, sudo:true}`）、`verifySudo(token, password)` → boolean（验签 + exp + `sudo===true`）。Task 9/10 路由消费。

- [ ] **Step 1: 失败测试**（`test-admin.js` 追加 describe）

```js
describe('sudo 会话', () => {
    it('签发/验签/过期/换口令失效/sudo 标记', () => {
        const t = admin.issueSudo('sp1', 2);
        assert.equal(admin.verifySudo(t, 'sp1'), true);
        assert.equal(admin.verifySudo(t, 'sp2'), false);      // 换口令失效
        assert.equal(admin.verifySudo(t.replace(/.$/, 'x'), 'sp1'), false); // 篡改
        const expired = admin.issueSudo('sp1', -1);
        assert.equal(admin.verifySudo(expired, 'sp1'), false);
    });
    it('与 admin 会话密钥域隔离: admin token 不能过 sudo 验证', () => {
        const at = admin.issueSession('sp1', 60);
        assert.equal(admin.verifySudo(at, 'sp1'), false);
    });
});
```

- [ ] **Step 2: 跑测失败**；**Step 3: 实现**（复用现有 b64url/sign，新 sudoKey）；**Step 4: PASS** `node --test test-admin.js`
- [ ] **Step 5: Commit**：`feat(admin): sudo 会话签发与验证`

### Task 3: logbuf.js 环形日志缓冲

**Files:**
- Create: `src/logbuf.js`
- Test: `tests/unit/test-logbuf.js`（新）

**Interfaces:**
- Produces: `logbuf.install(bufferSize)`（monkey-patch `console.log/warn/error`：先 `util.format` 组串 push `{seq, t(ISO), level, msg}` 再调原函数；返回句柄）与 `logbuf.entries(since)` → `{entries: [seq>since 条目], lastSeq}`、`logbuf.reset(bufferSize)`（reload 后调容量变更）。Task 9 路由、Task 11 reload 接线消费。

- [ ] **Step 1: 失败测试**

```js
const logbuf = require('./logbuf');
it('patch 覆盖三种级别且透传原输出', () => { /* 调 install(100) 后 console.log('a','b')、
   warn、error 各一条;断言 entries(0) 拿到 3 条 level 正确、msg 为 util.format 结果 'a b' */ });
it('环形钳制与 seq 单调、since 增量', () => { /* install(3) 后打 5 条: entries(0).entries.length===3
   且 seq 为 [3,4,5]; entries(4).entries.length===1; lastSeq===5 */ });
it('reset 换容量', () => { /* install(5)→reset(2)→打 3 条→entries(0) 只剩 2 条 */ });
```

- [ ] **Step 2: 失败**；**Step 3: 实现**（数组 + 头指针或 splice，容量钳制由调用方保证）；**Step 4: PASS** `node --test test-logbuf.js`
- [ ] **Step 5: Commit**：`feat(logbuf): console 环形缓冲`

### Task 4: capture.js 纯函数——目录探测 / header 掩码 / 文件名日期

**Files:**
- Create: `src/capture.js`（本任务只含纯函数区）
- Test: `tests/unit/test-capture.js`（新）

**Interfaces:**
- Produces: `resolveCaptureDir(dirEnv)` → `{dir}`（mkdirSync recursive 0700 成功）或 `{error}`（尾段探测：basename 恰为 `impersonator` → 用之；否则 `<dirEnv>/impersonator`；**不落盘不调用时零副作用**——此函数仅在 enable/首次落盘时调用）；`maskHeaders(flatArr)` → 新扁平数组（小写匹配 authorization/x-api-key/proxy-authorization/cookie/set-cookie 的**值**走 `admin.maskToken(v,'...')`，其余原样，保序）；`fileDateOf(name)` → `'YYYYMMDD'|null`（解析 `capture-YYYYMMDD-NNN.*` 第 9–16 位）；`makeName(day, seq)` → `capture-${day}-${String(seq).padStart(3,'0')}.zst`。Task 5/6/12 消费。

- [ ] **Step 1: 失败测试**

```js
it('目录探测: 专属目录直接用, 共享父目录加 impersonator 子目录', () => {
    const a = capture.resolveCaptureDir(path.join(tmp, 'impersonator'));   // 自动创建, 0700
    assert.equal(a.dir, path.join(tmp, 'impersonator'));
    const b = capture.resolveCaptureDir(path.join(tmp, 'other'));          // → other/impersonator
    assert.equal(b.dir, path.join(tmp, 'other', 'impersonator'));
    assert.equal((fs.statSync(b.dir).mode & 0o777), 0o700);
});
it('不可创建路径返回 error 而不抛', () => {
    const r = capture.resolveCaptureDir('/proc/nope/deeper');
    assert.ok(r.error);
});
it('maskHeaders: 凭据类头掩码保序, 其余原样', () => {
    const out = capture.maskHeaders(['authorization','Bearer sk-secret-abcdef123456',
        'content-type','application/json','x-api-key','sk-xyz-longsecret99']);
    assert.ok(/^Bearer sk-s\.\.\.3456$/.test(out[1]));   // 掩码形态: 前缀 + 前4 + ... + 后4
    assert.ok(!JSON.stringify(out).includes('sk-secret-abcdef123456'));
    assert.ok(!JSON.stringify(out).includes('sk-xyz-longsecret99'));
    assert.equal(out[2], 'content-type'); assert.equal(out[3], 'application/json');
    assert.equal(out.length, 6);                          // 扁平数组保序不丢键值
});
it('fileDateOf/makeName', () => {
    assert.equal(capture.fileDateOf('capture-20261205-002.zst'), '20261205');
    assert.equal(capture.fileDateOf('impersonator.env'), null);
    assert.equal(capture.makeName('20261205', 2), 'capture-20261205-002.zst');
});
```

- [ ] **Step 2: 失败**；**Step 3: 实现**（掩码规则：值先剥 `Bearer ` 前缀再 maskToken，前缀保留）；**Step 4: PASS** `node --test test-capture.js`
- [ ] **Step 5: Commit**：`feat(capture): 目录探测/header 掩码/文件名纯函数`

### Task 5: capture.js 状态机——定时窗口 / 惰性内存缓冲 / 在途计数

**Files:**
- Modify: `src/capture.js`（追加状态区）
- Test: `tests/unit/test-capture.js`

**Interfaces:**
- Consumes: Task 4 纯函数。
- Produces: `createState()` → `{enabled:false, expiresAt:0, timer:null, mem:[], memBytes:0, lastStreamAt:0, lastSeq:0, activeRequests:0}`；`enable(state, durationMin)`（expiresAt = now+min*1000，自续 timer 到期自动 `disable` 并返回审计文案）、`disable(state)`、`extend(state, durationMin)`；`noteStreamPoll(state)`（lastStreamAt=now）；`pushMem(state, rec)`（`now-lastStreamAt>30000` 时直接 return；双界 64 条/128MB 越界丢最旧含字节数回退）、`memMetaSince(state, since)` → `{entries:[仅元数据字段], lastSeq}`（元数据字段集：`v,t,id,method,path,endpoint,backend,modelRequested,modelFinal,status,protocolConverted,stream,durationMs,requestBodyTruncated,responseBodyTruncated`——**不含 headers/body**）、`getDetail(state, id)`；`reqInc(state)/reqDec(state)`。

- [ ] **Step 1: 失败测试**（用假计时：enable 后断言 `enabled&&expiresAt>now`；把 state.expiresAt 改过去后调内部 `checkExpiry(state)` 断言 disabled；durationMin=10080 接受、`0`/`-1`/`'x'` → error）
- [ ] **Step 2: 失败**；**Step 3: 实现**；**Step 4: PASS**
- [ ] **Step 5: Commit**：`feat(capture): 定时窗口状态机与惰性内存缓冲`

### Task 6: capture.js 写盘链——压缩流 / 有界队列 / 滚动 / 清理

**Files:**
- Modify: `src/capture.js`
- Test: `tests/unit/test-capture.js` + 集成留 Task 12

**Interfaces:**
- Consumes: Task 4/5 全部。
- Produces: `ingest(state, cfg, record)`（入口：`enabled===false` 直接 return；跨天或 `bytes+size>maxFileSize` → 关流换 `makeName` 新序号文件；写入 per-file promise 队列消费端做 zstd 压缩追加；队列上限 64 条超限丢新并 `console.warn` 一次；`CAPTURE_MAX_BODY=0` 时 record.body 不截断）、`closeCurrent(state)`、`cleanupOld(state, cfg)`（跨天/开启时：删除日期段 < today-keepDays 的 capture-* 文件，异步 unlink 失败仅 warn）、`decodeFixture` 不需要——测试直接读 `.zst` 用 `zlib.createZstdDecompress` 解开断言。

- [ ] **Step 1: 失败测试**（临时目录 + 小 maxFileSize=200）

```js
it('ingest 落盘: zstd 流成对记录/掩码/size 滚动新开序号', async () => {
    // resolveCaptureDir(tmp) → ingest 三条大记录(>200B 触发滚动) → closeCurrent
    // 读目录: capture-<today>-001.zst 与 -002.zst 存在
    // zstdcat 内容: 每行 JSON.parse 成功, 含 requestHeaders/responseHeaders, 无完整凭据
});
it('KEEP_DAYS 清理: 预置过期日期文件被删, 今日不动', async () => { /* 预置 capture-20260101-001.zst
   → cleanupOld → 文件消失; 今日文件仍在 */ });
```

- [ ] **Step 2: 失败**；**Step 3: 实现**（`createZstdCompress` 管道入 createWriteStream；队列 promise 链）；**Step 4: PASS**
- [ ] **Step 5: Commit**：`feat(capture): zstd 写盘队列与滚动清理`

### Task 7: endpoints-store.js——合并 / 白名单 / 原子写 / 串行链

**Files:**
- Create: `src/endpoints-store.js`
- Test: `tests/unit/test-endpoints-store.js`（新）

**Interfaces:**
- Consumes: `config.buildConfig`（校验）、`admin.maskToken` 形态判定。
- Produces: `mergeCredentials(submitted, currentEndpoints)` → `{arr}` 或 `{error}`（matchPath 缺省=自身 path 匹配现端点；inbound 字段缺席=保持/null=清除/字符串=设置；提交值匹配掩码形态 `/\*{3,}/` 或含 `'...'` 且尾 4 位重复现掩码 → error 文案）；`reshapeWhitelist(arr)` → 新数组（端点仅 path/protocol/stripPathPrefix/responseModel/maxRetryAfter/default_backend/inboundBearer/inboundApiKey/mappings；映射仅 pattern/target_backend/target_model；matchPath 剥离）；`validateNoDupPath(arr)` → `{warnings:[...]}`（完全重复=error 文案，前缀重叠=warnings）；`atomicWrite0660(filePath, content)`（tmp 同目录 + `writeFileSync(tmp, content, {mode:0o660})` + 显式 `chmodSync(tmp, 0o660)` + `renameSync`）；`saveChain(run)`（promise 链串行化，`run(revCheck)` 在执行段调 `revCheck()` 不符则 throw `{code:409}`）。Task 10 消费。

- [ ] **Step 1: 失败测试**

```js
it('matchPath: 改 path 凭据保留, 新增端点凭据空, null 清除, 掩码回传 400 文案', () => {
    const cur = [{ path:'/old', inboundBearer:'sk-real-123456789' }];
    const r1 = store.mergeCredentials([{ matchPath:'/old', path:'/new', mappings:[] }], cur);
    assert.equal(r1.arr[0].inboundBearer, 'sk-real-123456789');
    const r2 = store.mergeCredentials([{ path:'/brand-new', mappings:[] }], cur);
    assert.ok(!('inboundBearer' in r2.arr[0]) || r2.arr[0].inboundBearer == null);
    const r3 = store.mergeCredentials([{ path:'/old', inboundBearer:null, mappings:[] }], cur);
    assert.equal(r3.arr[0].inboundBearer, null);
    const e = store.mergeCredentials([{ path:'/old', inboundBearer:'sk-re...6789', mappings:[] }], cur);
    assert.ok(e.error && /掩码/.test(e.error));
});
it('白名单整形剥离杂字段与 matchPath', () => {
    const out = store.reshapeWhitelist([{ path:'/a', matchPath:'/a', evil:'x', mappings:[{pattern:'p', target_backend:'b', extra:1}] }]);
    assert.deepEqual(Object.keys(out[0]).sort(), ['default_backend','inboundApiKey','inboundBearer','mappings','maxRetryAfter','path','protocol','responseModel','stripPathPrefix']);
    assert.deepEqual(Object.keys(out[0].mappings[0]), ['pattern','target_backend','target_model']);
});
it('path 完全重复 400 文案 / 前缀重叠 warnings', () => { /* '/a' 与 '/a' → error; '/a' 与 '/a/v2' → warnings */ });
it('atomicWrite0660: 内容落位且权限 0660', () => { /* 写后 statSync.mode&0o777===0o660, 内容一致 */ });
```

- [ ] **Step 2: 失败**；**Step 3: 实现**；**Step 4: PASS** `node --test test-endpoints-store.js`
- [ ] **Step 5: Commit**：`feat(store): 凭据合并/白名单整形/0600 原子写`

### Task 8: impersonator.js——ENDPOINTS_FILE 分层 + rev + reload 集成

**Files:**
- Modify: `src/impersonator.js`（readEnvFiles 旁新增 `readEndpointsFile`、启动块、reloadConfig、`MAX_BODY_SIZE` 10MB→100MB、模块级 rev）
- Test: `tests/integration/test-reload-integration.js`（扩展）

**Interfaces:**
- Consumes: Task 1 的 SENSITIVE_KEYS。
- Produces: 模块级 `currentRev()`（`${bootTs}-${n}`）；`readEndpointsFile()` 返回 `{content?|missing?|error?}`；reload 语义：ENDPOINTS_FILE 已配置且文件缺失/不可读/JSON 非法 → 启动 `process.exit(1)`、reload 保旧并报错；env 同有 ENDPOINTS → warn。`MAX_BODY_SIZE = 100*1024*1024`。Task 9-12 消费 `currentRev()`。

- [ ] **Step 1: 失败集成测试**（test-reload-integration 追加 describe）

```js
it('ENDPOINTS_FILE: 存在则覆盖 env ENDPOINTS; 缺失 reload 失败保旧', async () => {
    // env1: ENDPOINTS(端点 A) + ENDPOINTS_FILE=ep.json; 先不建 ep.json → 启动应退出(单独 spawn 断言 exitCode!==0)
    // 建 ep.json=[端点 B] → 启动成功, 请求 B 路径 200/401 生效, A 路径 404
    // SIGHUP 前把 ep.json 删除 → SIGHUP → 旧配置仍生效(B 仍通), 日志含"保留旧配置"
    // 恢复 ep.json → SIGHUP → 生效
});
it('MAX_BODY_SIZE=100MB: 11MB 请求体不再 413', async () => { /* POST 11MB JSON body 到端点 → 非 413 */ });
```

- [ ] **Step 2: 失败**；**Step 3: 实现**（启动块：`mergedEnv.ENDPOINTS_FILE` 已配置而 readEndpointsFile 失败 → `console.error` + exit；成功 → `mergedEnv.ENDPOINTS = content`；reloadConfig 同路径，失败 return 保旧 + rev 不动；成功 → `revCounter++`。注意：`mergeEnvFirstWins` 层序——ENDPOINTS_FILE 属第一文件敏感键，本实现直接读进程 env/第一文件值，不走文件层覆盖）
- [ ] **Step 4: PASS** `node --test test-reload-integration.js`
- [ ] **Step 5: Commit**：`feat(reload): ENDPOINTS_FILE 分层与 rev 代数`

### Task 9: 管理路由第一批——GET config 扩展 + POST sudo + GET logs

**Files:**
- Modify: `src/impersonator.js`（handleAdminRequest 内、reloadConfig 接 logbuf、启动接 `logbuf.install`）
- Test: `tests/integration/test-admin-integration.js`（扩展）

**Interfaces:**
- Consumes: Task 1/2/3/8。
- Produces: `GET /_admin/api/config` 响应顶层 `{...buildSanitizedConfig, rev, admin:{sudoEnabled,sudoActive,sudoExpiresAt,endpointsFileAvailable}, capture:{available,enabled,expiresAt}}`；`POST /_admin/api/sudo` body `{password}`（未配置 403 `sudo 模式未启用`；错口令计共享限流 401；成功 Set-Cookie `admin_sudo`，HttpOnly Path=/_admin SameSite=Lax Max-Age=900，Secure 随 cfg，返回 `{ok:true,expiresAt}`）；`GET /_admin/api/logs?since=`（admin 会话）→ logbuf.entries。

- [ ] **Step 1: 失败集成测试**

```js
it('config 响应含 rev/admin/capture 且无任何秘密', async () => { /* GET config: rev 匹配 /^\d+-\d+/;
   admin.sudoEnabled===true(配置了 SUDO_PASSWORD); 响应文本不含 SUDO_PASSWORD 明文与 backends apiKey */ });
it('sudo: 错口令 401 计限流, 正确口令得 cookie 与 expiresAt, open 模式写接口仍 403', async () => { /* POST sudo 全链 */ });
it('logs: 无会话 401, 有会话返回 entries/lastSeq 且 seq 单调', async () => { /* 先触发一次 reload 日志再拉 */ });
```

- [ ] **Step 2: 失败**；**Step 3: 实现**（sudo 校验放 checkAdminAuth **之前**——`/_admin/api/sudo` 无需登录态；失败与登录共享 `recordLoginFailure`；logbuf 在 config 加载后 install(cfg.log.bufferSize)，reloadConfig 成功后 `logbuf.reset(next.log.bufferSize)`）
- [ ] **Step 4: PASS** `node --test test-admin-integration.js`
- [ ] **Step 5: Commit**：`feat(admin): sudo 提权/日志 API/config 扩展`

### Task 10: PUT /_admin/api/endpoints——保存全链

**Files:**
- Modify: `src/impersonator.js`（路由 + 模块级保存串行链）
- Test: `tests/integration/test-admin-integration.js`（扩展）

**Interfaces:**
- Consumes: Task 7 全部 + Task 8 rev + Task 9 sudo。
- Produces: `PUT /_admin/api/endpoints`：鉴权 admin+sudo；`ENDPOINTS_FILE` 未配置 → 403；body `{rev, endpoints}`；校验链（串行段执行时 `revCheck()` 不符 → 409 `{error, rev}`）→ `mergeCredentials` → `validateNoDupPath` → 白名单 → `buildConfig(候选 parse 副本)` → 原子写 0600 → `reloadConfig()` → `{ok:true}`；成功打审计日志 `配置已通过管理页面更新（sudo 会话）`。

- [ ] **Step 1: 失败集成测试**（spec §8 全断言）

```js
it('PUT 成功: 写盘 0600 + reload 生效 + rev 自增 + matchPath 凭据保留', async () => { /* 改 path 的端点带 matchPath 提交 → GET config 新 path 且 inboundBearer 掩码仍显示已配置 */ });
it('PUT: 坏正则 400 + 文件未动 + 旧配置仍在', async () => { /* mappings pattern='[' → 400; GET config 旧配置; 文件 mtime 未变 */ });
it('PUT: rev 不符 409 / 未提权 403 / 未配 ENDPOINTS_FILE 403', async () => { /* 三分支 */ });
it('PUT 并发: 同 rev 两提交, 先到生效后到 409', async () => { /* 并行 fetch 两次同 rev */ });
it('PUT: pattern 含引号与 # 的 mapping 保存后 reload 生效且请求正常', async () => { /* pattern `^"q"#?$` 类; resolve playground 命中 */ });
it('PUT: 现有 ep.json 预置坏 JSON 后保存仍自愈成功', async () => { /* 文件写 '{bad' → PUT 合法数组 → 200, config 生效 */ });
```

- [ ] **Step 2: 失败**；**Step 3: 实现**（候选 env：现进程 merged env 快照中 ENDPOINTS 替换为白名单数组 stringify；`buildConfig` 用其 parse 副本校验）
- [ ] **Step 4: PASS**
- [ ] **Step 5: Commit**：`feat(admin): PUT endpoints 保存全链`

### Task 11: 抓包路由与热路径接线——POST capture / stream / detail / tee

**Files:**
- Modify: `src/impersonator.js`（createServer 内挂 capture 钩子 + 三个 GET/POST 路由；`src/capture.js` 如需补 ingest 的 req/res 侧组装入参在此对齐）
- Test: `tests/integration/test-admin-integration.js` + `tests/integration/test-reload-integration.js`（SSE 场景复用 echo 上游 `/sse`）

**Interfaces:**
- Consumes: Task 5/6 状态机与写盘链。
- Produces: `POST /_admin/api/capture` body `{durationMin}` 或 `{enabled:false}`（admin+sudo；审计日志）；`GET /_admin/api/capture/stream?since=`（仅 admin）→ `{entries:元数据, lastSeq, activeConnections}`；`GET /_admin/api/capture/detail?id=`（admin+sudo）→ 完整记录或 404；热路径：请求入口 O(1) 检查（`cfg.capture.dir && capture.isEnabled()`）→ `readBody` 已缓冲路径直接引用 rawBody，pipe 路径 `attachTee(req)`；响应五出口各 `attachTee(proxyRes)`；记录组装含 `requestHeaders`(req.rawHeaders)、`upstreamRequestHeaders`(outboundHeaders)、`responseHeaders`(proxyRes.rawHeaders) 三元组、`upstreamRequestBody`（仅转换时）；`requestBody`/`responseBody` 截断于 cfg.capture.maxBody 并标记；`/_admin` 分支（:282 提前 return）天然不入。

- [ ] **Step 1: 失败集成测试**（复用 test-reload-integration 的 SSE 上游）

```js
it('抓包端到端: 窗口开启 → JSON 请求 + SSE 请求 → zstdcat 成对/三元组/截断/掩码', async () => { /* POST capture {durationMin:1};
   发普通请求 + /sse 请求(响应远超 maxBody=1024 触发截断) → 等落盘 → 解压断言:
   每行 JSON 有 id 成对、requestHeaders/upstreamRequestHeaders/responseHeaders 保序无完整凭据、
   responseBodyTruncated===true(SSE)、流正常结束(客户端收到完整 SSE) */ });
it('窗口: 立即停止后落盘不再增长; 未提权 POST 403; 重启后默认关', async () => { /* enabled:false → 再发请求 → 文件字节数不变 */ });
it('闲时零开销: 未配置 CAPTURE_DIR 时目录零写入, 关闭态请求正常', async () => { /* 已有"关闭状态目录零写入"用例, 断言无内存缓冲增长不可测则跳过 */ });
it('stream/detail: stream 无 headers/body 字段; detail 无 sudo 403、存在 id 返回完整记录', async () => {});
it('/_admin 请求不入抓包', async () => { /* 开着抓包调管理 API → 文件无 /_admin 路径记录 */ });
```

- [ ] **Step 2: 失败**；**Step 3: 实现**（tee：PassThrough + 计数收满后 `resume()` 丢弃；五出口逐个挂；`activeConnections` 口径=在途请求数：`server('request')` +1、`res.on('close')` −1）
- [ ] **Step 4: PASS** 两个集成文件
- [ ] **Step 5: Commit**：`feat(capture): 热路径 tee/路由接线与端到端`

### Task 12: 前端——sudo 提权 / 徽标 / 抓包开关（admin.html）

**Files:**
- Modify: `public/admin.html`（内联 JS/CSS 追加；reload 后整页重读故无状态迁移问题）

**Interfaces:**
- Consumes: Task 9/11 全部 API。
- Produces: 页头徽标三态（`sudo 未启用`/`只读`/`已提权·剩余 mm:ss`，由 config 的 admin/capture 字段驱动）；提权小表单（POST sudo → 记 expiresAt 倒计时，401/403 文案区分）；抓包开关区（时长输入默认 15、状态行 运行中·剩余 mm:ss/已停止/未配置目录、[开启/续期][立即停止]、未配置置灰、未提权只读）；全局 fetch 包装：401 → 弹登录，403 且是写接口 → 弹提权表单。

- [ ] **Step 1: 实现**（纯 textContent/DOM API）
- [ ] **Step 2: 手工验证**（按 spec §8 手工清单）：`npm` 不涉及——`systemctl --user` 或本地 `ENV_FILE=./tmp.env bun impersonator.js` + 浏览器走：登录 → 提权倒计时 → 错口令限流文案 → 开抓包 1 分钟窗口自动停 → 立即停止。
- [ ] **Step 3: Commit**：`feat(ui): sudo 提权与抓包定时窗口`

### Task 13: 前端——端点/映射编辑 + 批量操作 + 保存

**Files:**
- Modify: `public/admin.html`

**Interfaces:**
- Consumes: Task 10 PUT 语义（matchPath/三态凭据/rev）。
- Produces: 编辑入口显隐（`sudoEnabled && endpointsFileAvailable`）；端点卡片 [↑][↓][编辑][删除] + [＋新增端点]；映射行 checkbox + [编辑][删除][↑][↓] + 全选本端点；批量底栏（选中≥1：改 target_backend 下拉 / 改 target_model / 文本替换[作用域勾选 + "将影响 N 处"预览] / 取消选择）；筛选框（子串大小写不敏感，命中高亮 + 全选匹配项）；编辑表单（端点字段含 inbound 凭据三态控件 [保持不变|清除|输入新值]，映射字段含 pattern 即时 `new RegExp` try/catch 提示）；保存流：内存改副本 → 提交 `{rev, endpoints}`（每个编辑过的端点带 matchPath=原 path；凭据三态：保持不变=字段缺席、清除=null、新值=字符串）→ 409 刷新提示 / warnings 展示 / 成功重拉 config；脏状态徽标 + [保存][放弃]。

- [ ] **Step 1: 实现**
- [ ] **Step 2: 手工验证**：新增端点+设凭据 → 保存 → playground resolve 命中；改端点 path → 凭据仍"已配置（尾 4 位）"；批量文本替换 `glm-5.3-flash`→`glm-5.4-flash` 跨端点生效；双标签页同 rev 提交第二个 409。
- [ ] **Step 3: Commit**：`feat(ui): 端点映射编辑与批量操作`

### Task 14: 前端——日志双页之条目流

**Files:**
- Modify: `public/admin.html`

**Interfaces:**
- Consumes: Task 9 logs API。
- Produces: "日志"区块条目流视图：2s 轮询 `logs?since=`；级别多选过滤 + 类型筛选（前缀/关键词归类：映射/转换/限流/端点变更/鉴权变更/重载/审计）；预解析高亮（类型着色、行内 IP/模型名/状态码/Retry-After 强调；解析失败整行纯文本不崩）；暂停/继续、清屏（仅本地）、自动滚底 + 上滚暂停。全部 textContent。

- [ ] **Step 1: 实现**；**Step 2: 手工验证**：触发各类型日志 → 筛选/高亮/暂停/滚底行为正确；**Step 3: Commit**：`feat(ui): 日志条目流`

### Task 15: 前端——请求流视图 + 懒加载详情

**Files:**
- Modify: `public/admin.html`

**Interfaces:**
- Consumes: Task 11 stream/detail。
- Produces: 抓包开启后出现的区块：页头 activeConnections + 抓包状态；2s 轮询 stream（仅元数据行）；卡片列表；展开才 fetch detail（缓存 Map ≤20 条丢最旧）；单侧 body >64KB 先 64KB 预览 + "完整 N KB/MB，点击查看全文/下载"（全文用 Blob 展示或直接 window.open detail）；sudo 过期后展开禁用仅剩元数据行；列表从打开时刻开始（顶部注明）。

- [ ] **Step 1: 实现**；**Step 2: 手工验证**：开抓包发请求 → 元数据即时出现 → 展开 body 正确、大 body 预览与全文按钮工作 → 停 sudo 后展开被禁；**Step 3: Commit**：`feat(ui): 请求流视图`

### Task 16: 前端——JSON 查看器（虚拟滚动 + 高亮）

**Files:**
- Modify: `public/admin.html`

**Interfaces:**
- Consumes: Task 15 详情 body。
- Produces: body 为 JSON → `JSON.parse` + `stringify(,2)` 行数组 → 虚拟滚动组件（spacer 总高 = 行数×行高；scroll 算可见窗 ±20 行 overscan；行池 DOM 复用）；逐行 tokenizer 五类 token（key 字符串/字符串/数字/true|false|null/标点）→ `createTextNode`+span 上色，**零 innerHTML**；分级：<64KB 直渲预览、64KB–10MB pretty+虚拟滚动、>10MB 仅下载按钮；非 JSON body 纯文本同组件。

- [ ] **Step 1: 实现**；**Step 2: 手工验证**：10 万行级 body（构造大响应）滚动流畅无卡顿、高亮正确、滚到任意位置行内容与 zstdcat 原文一致；**Step 3: Commit**：`feat(ui): JSON 虚拟滚动查看器`

### Task 17: 文档更新与全量回归

**Files:**
- Modify: `impersonator.env.example`（五新键 + ENDPOINTS_FILE 覆盖警示 + CAPTURE_DIR 建议 /var/tmp/impersonator + 抓包目录隐私警告）、`README.md`/`README.en.md`（sudo 模式/日志双页/抓包章节）、`deploy/impersonator.service`（注释示例 `Environment=ENDPOINTS_FILE=...`）

- [ ] **Step 1: 更新三处文档**
- [ ] **Step 2: 全量回归**：`node --test` 全绿（含全部集成）
- [ ] **Step 3: 手工验证终验**：spec §8 手工清单完整走一遍（提权 → 新增端点 → 批量换名 → 保存生效 → 日志滚动 → 抓包落盘 zstdcat）
- [ ] **Step 4: Commit**：`docs: 管理控制台使用文档与示例配置`
