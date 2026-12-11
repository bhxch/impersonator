# holiday-cn 数据源可配置(多源回退)实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** holiday-cn 数据源以单键 `HOLIDAY_CN_SOURCE` 可配(逗号分隔 1..5 源按序回退,网络/本地混排),次年未公布(全源 404/ENOENT)归中性 pending 不再误报告警。

**Architecture:** holidays.js 工厂改为按源列表逐源拉取(首个成功即用,全源失败聚合报错);config.js 解析校验新键并入快照;impersonator.js 持有日历实例、reload 比对 raw 变更重建;admin.html 高峰面板展示源列表/pending/lastError。

**Tech Stack:** Bun/Node 原生(fetch + AbortSignal.timeout、fs/promises),零新增依赖;单测 `node --test`,集成 spawn 真服务,e2e Playwright。

**Spec:** `docs/superpowers/specs/2026-12-06-holiday-source-config-design.md`(执行者须同读)

> **路径订正(2026-12-06 目录重整)**:本文 `Files:` 段的路径已按 2026-12-06 目录重整核对并订正为当前真实路径(`src/` `tests/` `public/` `deploy/`);重整前的原始路径见 git 历史。

## Global Constraints

- 零新增 npm 依赖;holidays.js 允许新增 `require('fs')`/`require('path')`(stdlib)。
- 代码风格:4 空格缩进、分号、注释与文案全中文(照现有文件风格)。
- 计费安全降级方向不变:数据缺失/未覆盖年份工作日照拦(`isOffDay` 返回 null),任何失败不清已有缓存。
- 缺省行为:不配置 `HOLIDAY_CN_SOURCE` = 单网络源 `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json`。
- 网络拉取超时 10s(`AbortSignal.timeout(10000)`)。
- commit 遵循 Angular 规范,中文 message(先 why 后 what)。

## Review Focus

1. URL 模板 `{year}` 占位符异常:零个 → 配置期拒绝(启动退出/reload 保旧,Task 2 测试);多个 → 全部替换不残留(Task 1 测试 split/join 替换)。
2. 本地源目录形态:尾随斜杠(`path.join` 归一,Task 1 测试)、相对路径(配置期拒绝,Task 2 测试)。
3. pending 年跨年翻转:次年变当年后仍 404 → 从 pending 转 lastError 告警(Task 1 用注入 now 测试)。
4. 网络源挂死(连接悬挂):10s 超时中止落到下一源,不空转一天(Task 1 断言 fetch 收到 `opts.signal`;真实超时时长不单测)。
5. 路径/URL 含逗号:按逗号切分后逐源校验,半截路径暴露为配置错误、绝不静默(Task 2 测试 `/data/a,b` 抛错)。

---

### Task 1: holidays.js 多源工厂 + pending 语义

**Files:**
- Modify: `src/holidays.js`(工厂整体重构;`parseYearPayload`/`isOffDay`/`ensureYears`/`refreshYears` 不动)
- Test: `tests/unit/test-holidays.js`(改写 createHolidayCalendar 块)

**Interfaces:**
- Consumes: 无(本任务自足;`parseYearPayload` 现有导出不变)
- Produces: `createHolidayCalendar(sources, io)` —
  - `sources`: `[{type:'network', urlTemplate} | {type:'local', dir}]` 有序数组;非数组或空 → 缺省 `[{type:'network', urlTemplate: HOLIDAY_CN_URL}]`(默认单例 `...createHolidayCalendar()` 展开保留)。
  - `io`(可选): `{ fetch?(url, opts), readFile?(p)→Promise<string>, now?()→Date }`,缺省全局 fetch / `fs.promises.readFile` / `new Date()`。
  - 返回 `{ ensureYears, refreshYears, isOffDay, status }`(签名不变)。
  - `status()` 新增: `pending: number[]`(升序)、`sources: [{type,urlTemplate}|{type,dir}]`;`lastError.message` 为全源聚合 `'源1[network]: …; 源2[local]: …'`,shape `{year, message, at}|null` 不变。
  - 后续任务依赖:Task 2 用 `HOLIDAY_CN_URL` 常量;Task 3 用工厂与新 `status()`。

- [ ] **Step 1: 改写 test-holidays.js 的 createHolidayCalendar 块为失败测试**

现有 3 个用例迁移到新签名(`createHolidayCalendar([{type:'network',urlTemplate:'https://cdn/…/{year}.json'}], { fetch: async (url, opts) => … })`),新增用例(全部经 io 注入,零真实网络):

1. `多源链:首源失败次源成功` — 源1 fetch 503、源2 readFile 返回合法 payload → `refreshYears` 后 `lastError===null`、`offDays` 有数据;调用记录证明源3未触碰。
2. `全源失败聚合错误` — status().lastError.message 同时含 `源1[network]` 与 `源2[local]` 子串。
3. `pending:未来年全源 404/ENOENT 静默` — io.now 固定 2027 年;refreshYears(2027,2028),2028 全源 notFound → `status().pending` 含 2028、`lastError===null`;2027 任一源 500 → lastError 记录、不进 pending。
4. `当前年全源 404 → lastError`(同上 io.now,当年 404)。
5. `有缓存年份全源失败:旧数据照用 + lastError` — 先成功拉 2026,再全源 404 → `isOffDay('2026-01-01')===true` 仍成立,lastError 已记。
6. `pending 年份遇网络错误 → lastError 且 pending 保留`。
7. `成功清双态` — pending+lastError 态下刷新成功 → pending 移除、lastError 为 null。
8. `跨年翻转` — io.now 2027:2028 404 → pending;io.now 改 2028:2028 再 404 → lastError(pending 可保留)。
9. `本地源形态` — dir 带尾随斜杠 `/hc/` 经 path.join 读 `/hc/2026.json`;readFile 抛 `{code:'ENOENT'}` → notFound 语义。
10. `URL 模板 {year} 全替换 + fetch 收到 signal` — 模板 `https://x/{year}/y/{year}.json` 断言两处均替换,且 `opts.signal` 存在(10s 超时的载体)。

- [ ] **Step 2: 运行确认失败**

Run: `node --test test-holidays.js`
Expected: FAIL(新签名不存在/断言不满足)

- [ ] **Step 3: 实现 holidays.js 工厂重构**

要点(签名与测试已钉死,仅列测试定不了的决策):文件头加 `require('fs')`/`require('path')`;`refreshYear` 内按序 `for` 逐源尝试,成功路径 `years.set + pending.delete + lastError=null`;全源失败后分类——`errors.some(e=>!e.notFound)` → lastError(聚合格式 `源N[type]: msg`),否则 `year > io.now().getFullYear() && !years.has(year)` → `pending.add`,否则 lastError;网络 404 与本地 `e.code==='ENOENT'` 打 `notFound` 标记;网络 fetch 传 `{ signal: AbortSignal.timeout(10000) }`;URL 替换用 `urlTemplate.split('{year}').join(String(year))`。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test-holidays.js`
Expected: PASS(全部用例)

- [ ] **Step 5: Commit**

```bash
git add holidays.js test-holidays.js
git commit -m "feat(holidays): 数据源多源按序回退 + 次年未公布 pending 语义

拉取失败沿用上次成功版本(计费安全),告警含义为数据陈旧化;
未来年全源 404/ENOENT 归中性 pending 不再永久误报,跨年翻转
后仍未公布则转错误告警。工厂签名迁移 createHolidayCalendar(sources, io)。"
```

### Task 2: config.js 解析 HOLIDAY_CN_SOURCE

**Files:**
- Modify: `src/config.js`(顶部 require `HOLIDAY_CN_URL`;新增解析函数;`buildConfig` 快照)
- Test: `tests/unit/test-reload.js`(新增 describe 块)

**Interfaces:**
- Consumes: Task 1 的 `HOLIDAY_CN_URL`(`require('./holidays')`,无循环引用)
- Produces: `buildConfig(env)` 返回对象新增 `holidaySource`:
  - `{ sources: [{type:'network', urlTemplate, raw} | {type:'local', dir, raw}], raw: string }`
  - 未设置/空值/切分后空 → 缺省单源,`raw:''`;校验失败抛 Error,消息以 `HOLIDAY_CN_SOURCE` 开头。
  - Task 3 依赖:`config.holidaySource.sources` 传工厂、`raw` 做 reload 比对;Task 4 依赖 admin 接口透出(经 `holidays.status().sources`,不必另加字段)。

- [ ] **Step 1: test-reload.js 新增失败测试**

```js
describe('buildConfig HOLIDAY_CN_SOURCE', () => {
    // 以下各用例以最小合法 env 调 buildConfig({ ...最小必填, HOLIDAY_CN_SOURCE: X })
    it('未设置/空串/仅逗号空白 → 缺省单网络源,raw 为空串', () => { /* sources 长度 1、type network、urlTemplate===HOLIDAY_CN_URL、raw==='' */ });
    it('网络源缺 {year} → 抛错且消息含 HOLIDAY_CN_SOURCE', () => { /* assert.throws(/HOLIDAY_CN_SOURCE/) */ });
    it('本地源相对路径 → 抛错', () => { /* 'data/hc' → throws */ });
    it('超 5 源 → 抛错', () => { /* 6 个逗号项 → throws */ });
    it('切分/裁剪/空段丢弃/顺序保留/混排', () => { /* '/d/hc , ,https://x/{year}.json ' → 恰 2 源,[local,network] 有序,raw 为原串 */ });
    it('路径含逗号 → 切分后暴露为配置错误', () => { /* '/data/a,b' → throws(后半段非绝对路径) */ });
    it('非 http(s) scheme 按本地路径校验', () => { /* 'ftp://x/{year}' → throws */ });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test-reload.js`
Expected: FAIL(无 holidaySource 字段)

- [ ] **Step 3: 实现 config.js 解析**

`buildConfig` 内新增 `const holidaySource = parseHolidaySourceEnv(env.HOLIDAY_CN_SOURCE)` 并入返回对象;解析:切分→trim→滤空→(0 项按未配置)→`length>5` 抛错→逐项 `/^https?:\/\//` 判型,网络须含 `{year}`、本地须 `/` 开头,违规抛错(消息以 `HOLIDAY_CN_SOURCE` 开头)。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test-reload.js`
Expected: PASS(含既有用例不回归)

- [ ] **Step 5: Commit**

```bash
git add config.js test-reload.js
git commit -m "feat(config): 新增 HOLIDAY_CN_SOURCE 多源解析校验

逗号分隔 1..5 源按序回退,scheme 判型(网络模板须含 {year}/
本地目录须绝对路径);配置期只校验形态,不做存在性 IO。"
```

### Task 3: impersonator.js 接线(持有者 + reload 重建 + 日志分级)

**Files:**
- Modify: `src/impersonator.js`(:110 配置构建后、:135 reloadConfig、:424/:534/:584/:881 调用点、:1236-1254 tick)
- Test: `tests/integration/test-reload-integration.js`(新增用例)

**Interfaces:**
- Consumes: Task 1 `createHolidayCalendar(sources)`;Task 2 `config.holidaySource.{sources,raw}`
- Produces: 模块级 `let holidayCal`(日历持有者)与模块级 `function holidayTick()`;`/:424` config 接口的 `holiday` 字段 = `holidayCal.status()`(含 pending/sources,Task 4 消费)。

- [ ] **Step 1: test-reload-integration.js 新增失败用例**

```js
it('节假日数据源变更:重建日历并立即重拉', async () => {
    // 夹具:tmp 下 dirA/currentYear.json 含 1 个 isOffDay:true(日期用当前年,如 `${Y}-05-01`);
    // dirB 同形含 2 个。env 依次写 HOLIDAY_CN_SOURCE=<dirA> → 断言 stdout 出现「节假日日历就绪: 1 个休息日」;
    // 改写 env 为 <dirB> → hup() → 轮询(stdoutText, 截止 10s)出现「节假日数据源变更」与「2 个休息日」。
    // 次年文件不存在 → pending 路径。注意:启动时(env 未配源)jsDelivr 拉取可能已留下「拉取失败」warn,
    // 「无拉取失败」断言只统计「节假日数据源变更」标记之后新增的行。
});
```

(复用该文件现有 spawn/env 改写/hup/轮询助手;夹具年-月-日须 `YYYY-MM-DD` 合法形态,过 `parseYearPayload` 校验。注意该文件多个 it 共用同一 spawn 服务与本 env 文件——本用例改写 env 会波及后续用例,须放在 describe 末尾或用后还原。)

- [ ] **Step 2: 运行确认失败**

Run: `node --test test-reload-integration.js`
Expected: 新用例 FAIL(reload 不重建日历,日志无「节假日数据源变更」)

- [ ] **Step 3: 实现 impersonator.js 接线**

1. 配置构建成功后(现 :120 try 块之后)加 `let holidayCal = holidays.createHolidayCalendar(config.holidaySource.sources);`
2. `holidayTick` 移到模块级(用 `holidayCal.refreshYears`),日志分级:`st.lastError` → warn(含聚合消息,保留「按普通日照拦」尾注);否则 `st.pending.length` → info「`Y1/Y2` 未公布,按日历推断(周末放行/工作日照拦)」;否则现「就绪」日志不变。`server.listen` 回调只留 `holidayTick(); setInterval(holidayTick, 24*3600*1000);`。
3. `reloadConfig`:在 `config = next` 前捕获 `const prevHolidayRaw = config.holidaySource.raw`;赋值后比对 `next.holidaySource.raw !== prevHolidayRaw` → `console.log(…节假日数据源变更…)` → `holidayCal = holidays.createHolidayCalendar(next.holidaySource.sources)` → `holidayTick()`(fire-and-forget,不等 24h)。
4. 四处调用点换持有者:`:424 holidays.status()` → `holidayCal.status()`;`:534/:584/:881 holidays.isOffDay` → `holidayCal.isOffDay`。`const holidays = require('./holidays')` 保留(工厂消费)。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test-reload-integration.js && node --test test-reload.js && node --test test-holidays.js`
Expected: PASS(含既有用例)

- [ ] **Step 5: Commit**

```bash
git add impersonator.js test-reload-integration.js
git commit -m "feat(impersonator): 日历持有者接线——换源热重载即重建即拉取

reload 比对 holidaySource.raw,变更重建空实例并立即异步拉取
(就绪前按未知照拦,计费安全);tick 日志分级:错误 warn、
未公布 info、就绪照旧。"
```

### Task 4: admin.html 数据源/pending/lastError 展示

**Files:**
- Modify: `public/admin.html`(峰值面板 HTML `:429-446`、`loadConfig` `:2609-2610` 附近、区块 13 `:4050` 附近新增渲染函数)
- Test: `tests/e2e/specs/admin-console.spec.js`(新增断言)

**Interfaces:**
- Consumes: Task 3 的 config 接口 `holiday` 字段(`status()`:含 `sources`/`pending`/`lastError`/`offDays`)
- Produces: 面板内两个新节点 `#holiday-src-note`(empty-note)与 `#holiday-error`(error-line);无新接口。

- [ ] **Step 1: admin-console.spec.js 新增失败断言**

```js
// 登录后 config 已加载的上下文中(前提:e2e 部署含 /mock/peak 绑定 → peak-section 常显,note 才可见):
const note = page.locator('#holiday-src-note');
await expect(note).toContainText('节假日数据源'); // 缺省单源也显示(源列表来自配置,与拉取成败无关)
```

- [ ] **Step 2: 运行确认失败**

Run: `npx playwright test tests/e2e/specs/admin-console.spec.js`
Expected: FAIL(元素不存在)

- [ ] **Step 3: 实现 admin.html**

1. `peak-error` 行(`:445`)后加:
```html
<p id="holiday-src-note" class="empty-note"></p>
<p id="holiday-error" class="error-line hidden"></p>
```
2. 新函数 `renderHolidayNote(h)`(放区块 13,`renderPeakPanel` 邻位):`h.sources` 缺失 → 清空两行;否则 note 文本 `'节假日数据源: ' + sources.map((s,i) => (i+1)+'. '+(s.type==='local' ? s.dir+'(本地)' : s.urlTemplate+'(网络)')).join(' → ')`,有 `h.pending.length` 追加 `' · '+h.pending.join('/')+' 未公布(按日历推断)'`;`h.lastError` → error 行显示其 `message` 并显示,否则隐藏。
3. `loadConfig` 存 `holidayOffDays` 处(`:2609`)之后调用 `renderHolidayNote(res.data.holiday)`。

- [ ] **Step 4: 运行确认通过**

Run: `npx playwright test tests/e2e/specs/admin-console.spec.js tests/e2e/specs/peak-gating.spec.js`
Expected: PASS(新断言 + 既有回归)

- [ ] **Step 5: Commit**

```bash
git add admin.html tests/e2e/specs/admin-console.spec.js
git commit -m "feat(admin): 高峰面板展示节假日数据源链与未公布/错误状态

源列表按回退次序展示;pending 中性提示不亮告警;lastError
维持告警语义(数据陈旧化要看见)。"
```

### Task 5: 文档(env.example + README)

**Files:**
- Modify: `impersonator.env.example`(CAPTURE 段后、BACKENDS 段前插入新段;BACKENDS peak holiday 说明同步)
- Modify: `README.md:58`(数据源描述重写;README.en.md 无 holiday 段,不动)

**Interfaces:** 无(纯文档)

- [ ] **Step 1: env.example 新段(照抄)**

```markdown
# =============================================================================
# 节假日数据源 (HOLIDAY_CN_SOURCE)：peak holiday:'cn' 的 holiday-cn 数据拉取源
# 逗号分隔 1..5 个源，按序自动回退——每年拉取从第 1 源起逐源尝试，首个成功即用
# 每源形态：
#   - http:// 或 https:// 开头 = 网络源，URL 须含 {year} 占位符（按年替换，可出现多次）
#   - 其余 = 本地源目录（绝对路径），目录内放 {year}.json（holiday-cn 按年 JSON 形态，
#     可由 cron rsync/git pull 同步 NateScarlet/holiday-cn 仓库维护）
# 未配置 = 缺省单网络源 https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json
# 次年数据未公布（全源 404/文件缺失）不算错误：状态中性提示、按日历推断
# （周末放行/工作日照拦），公布当日由每日刷新自动收录；已有数据的年份刷新失败
# 沿用上次成功版本并告警提示陈旧化。网络拉取 10s 超时。可热重载：变更后清缓存立即重拉。
# 示例（纯网络链：jsDelivr 失败落 raw，再落反代时追加第三项即可）：
#HOLIDAY_CN_SOURCE=https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json,https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/{year}.json
# 示例（本地优先，CDN 兜底）：
#HOLIDAY_CN_SOURCE=/data/holiday-cn,https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json
# =============================================================================
```

同文件 BACKENDS 段 peak 说明中「数据源 holiday-cn 经 jsDelivr CDN 按年拉取，启动+每 24h 刷新，闸门内存查表；拉取失败/未覆盖年份按普通日照拦——计费安全；需部署环境可出网访问 CDN」改为「数据源 holiday-cn 按年拉取（`HOLIDAY_CN_SOURCE` 可配多源按序回退，缺省 jsDelivr），启动+每 24h 刷新，闸门内存查表；拉取失败/未覆盖年份按普通日照拦——计费安全；全内网部署可配本地源，不必出网」。

- [ ] **Step 2: README.md:58 数据源句改写(照抄替换)**

将「数据源 [NateScarlet/holiday-cn](https://github.com/NateScarlet/holiday-cn)（jsDelivr CDN 按年 JSON），进程启动拉当年+次年、每 24h 刷新，」改为「数据源 [NateScarlet/holiday-cn](https://github.com/NateScarlet/holiday-cn)，经 `HOLIDAY_CN_SOURCE` 配置拉取链（逗号分隔 1..5 源按序回退：网络 URL 模板含 `{year}`，或本地目录放按年 JSON；缺省 jsDelivr CDN），进程启动拉当年+次年、每 24h 刷新，」。同段末句「注意该过滤要求部署环境可出网访问 CDN；全内网部署请勿启用 `holiday` 字段。」改为「次年数据未公布（全源 404/文件缺失）为中性 pending 态、按日历推断，公布当日自动收录；已有数据的年份刷新失败沿用上次成功版本并告警。全内网部署经 `HOLIDAY_CN_SOURCE` 配本地源即可启用 `holiday` 字段，不必出网。」

- [ ] **Step 3: Commit**

```bash
git add impersonator.env.example README.md
git commit -m "docs(config): HOLIDAY_CN_SOURCE 多源回退配置说明

env 示例新增键段落(网络链/混排示例),README 数据源与
内网部署表述同步;修正 peak holiday 段「必须出网」的过时约束。"
```

### Task 6: e2e 离线化(本地夹具源)

**Files:**
- Modify: `tests/e2e/start-impersonator.js`(tmp 夹具目录生成 + env 追加一行)

**Interfaces:** 无对外接口;行为约束:e2e 全程零外网请求(现 start 即打 jsDelivr,离线环境留失败告警噪音)。

- [ ] **Step 1: start-impersonator.js 生成夹具并注入 env**

在 `envFile` 写入前(现 `fs.writeFileSync(envFile, …)` 处)生成:

```js
const holidayDir = path.join(tmp, 'holiday-cn');
fs.mkdirSync(holidayDir, { recursive: true });
const Y = new Date().getFullYear();
for (const y of [Y, Y + 1]) {
    fs.writeFileSync(path.join(holidayDir, `${y}.json`),
        JSON.stringify({ days: [{ name: 'e2e-off', date: `${y}-05-01`, isOffDay: true }] }));
}
// env 数组追加一行:
`HOLIDAY_CN_SOURCE=${holidayDir}`,
```

- [ ] **Step 2: 全量 e2e 回归**

Run: `npx playwright test`
Expected: PASS(peak-gating/admin-console 等既有用例不回归)

- [ ] **Step 3: Commit**

```bash
git add tests/e2e/start-impersonator.js
git commit -m "test(e2e): 节假日数据源指本地夹具,e2e 全程离线确定

启动即打 jsDelivr 的外网依赖移除,离线环境不再有拉取失败告警噪音。"
```
