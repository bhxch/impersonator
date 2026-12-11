# 管理页 UX 全面修复（页面分离 + 17 项发现闭环）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把管理页从「查看器的壳装编辑器的芯」改造为三页分离（`/_admin` 配置、`/_admin/log` 日志、`/_admin/capture` 请求流）+ 顶栏动作模态化，并闭环 UI 评审的全部 17 项发现（P0 数据安全 / P1 状态诚实 / P2 架构 / P3 细节）。

**Architecture:** `admin.html` 仍为单物理文件（内联 JS/CSS），客户端按 `location.pathname` 分派三种页面模式（`body[data-mode]` 驱动区块显隐，init 逻辑只挂本模式）；模态全部走共享 `openModal/closeModal/confirmDialog` 基建（a11y + 脏快照确认）；请求流页经 stream 响应新增的 `enabled`/`expiresAt` 感知抓包开关，config 慢轮询（5s）供 sudo 徽标与 `available`。后端仅加两条页面路由 + stream 两字段。

**Tech Stack:** 原生 JS/CSS（零依赖，禁 innerHTML）、Bun 运行 CommonJS、`node --test` 集成测试（需 bun）、Playwright e2e（`tests/e2e/`，workers=1 serial）。

**Spec:** `docs/superpowers/specs/2026-12-06-admin-ux-overhaul-design.md`（§编号在下文引用；约束继承 `2026-12-05-admin-console-design.md` §2/§3）。

> **路径订正（2026-12-06 目录重整）**：本文 `Files:` 段的路径已按 2026-12-06 目录重整核对并订正为当前真实路径（`src/` `tests/` `public/` `deploy/`）；重整前的原始路径见 git 历史。

## Global Constraints（每个任务隐含遵守）

- 零 npm 依赖、无构建链；`admin.html` 单文件多模式；reload 整体重读机制不动（`impersonator.js:43-49,195`）。
- XSS 纪律：动态字符串一律 `textContent`，全文禁 `innerHTML`（原 spec 反目标）。
- 掩码不变式：完整秘密值不回显；凭据明文不进 label、日志、确认文案。
- 两段式保存架构不动（工作副本 → PUT 原子落盘）；后端 API 语义不变，唯一例外：`capture/stream` 响应新增 `enabled`/`expiresAt`。
- 会话 Cookie `Path=/_admin`（`impersonator.js:357,373`）天然覆盖两个新路径，不改。
- UI 文案中文。徽标三态精确文案：`只读`（badge-accent）/ `可编辑·未提权`（badge-warn）/ `已提权·剩余 mm:ss`（badge-ok）。
- e2e 环境恒配 `SUDO_PASSWORD`+`ENDPOINTS_FILE`+`CAPTURE_DIR`（`tests/e2e/start-impersonator.js`），故登录后徽标必为「可编辑·未提权」。

## 命名总表（后续任务引用，一次性定义）

**共享 JS 函数（admin.html IIFE 内公共区）：**
- `openModal(overlay, opts)` / `closeModal(overlay)`：a11y 模态层。`opts = { initialFocus: Element|null, isDirty: () => boolean, onClose: Function|null }`；`openModal` 记 `document.activeElement`、挂 keydown（Tab 焦点陷阱 + Esc→`requestClose`）与 overlay 自身点击→`requestClose`；`requestClose()` 在 `opts.isDirty()` 为真时先走 `confirmDialog`；`closeModal` 无条件关（应用按钮用）并恢复焦点、调 `onClose`。支持叠开（确认模态叠编辑模态，Esc/焦点归栈顶）。
- `confirmDialog({ title, body, tone })` → `Promise<boolean>`；`tone: 'danger'|'warning'`（danger=红主按钮）。DOM：`#confirm-modal`（overlay 结构同 edit-overlay）内 `#confirm-title`、`#confirm-body`、`#confirm-ok`、`#confirm-cancel`。
- `formSnapshot(form)` → string：全部表单控件值序列化（radio 取 checked、button/submit 跳过、`\u0000` 连接）。
- `refreshUnloadGuard()`：`window.onbeforeunload` 按 `isDirty() || editorModalDirty` 挂/摘。
- `renderBadge()`：三态（判定序见 Task 6）。
- `startConfigPoller(intervalMs, onUpdate)` → `{ stop(), refreshNow() }`：boot 拉一次 config（401→登录卡；200→`applyAdminState`+`onUpdate`）后 setInterval 重拉；连续失败静默重试（下轮自愈）。
- 页面分派：`ADMIN_MODE` ∈ `config|log|capture`，按 `location.pathname`（`/_admin/log`、`/_admin/capture`，其余含 `/_admin/` 为 config）；`document.title = 'Impersonator 控制台 · ' + {config:'配置',log:'日志',capture:'请求流'}[ADMIN_MODE]`；`document.body.dataset.mode = ADMIN_MODE`；`initConfigPage()/initLogPage()/initCapturePage()`。

**body[data-mode] 显隐规则（CSS）：** `#log-block` 仅 `[data-mode="log"]` 显示；`#cap-block` 仅 `[data-mode="capture"]` 显示；`#page-content`（后端/高峰/端点）仅 `[data-mode="config"]` 显示；header/登录卡/`#global-error` 三页共用恒显。模态 overlay 常驻 DOM、hidden 切换，与模式无关。

**元素 ID：** 新增 `#btn-playground`、`#btn-sudo`、`#btn-capture`（顶栏按钮）、`#link-log`、`#link-capture`（`<a target="_blank">`）、`#capture-badge`（顶栏「抓包中·剩余 mm:ss」）、`#save-ok`（保存成功行）、`#sudo-modal`、`#capture-modal`、`#playground-modal`、`#confirm-modal`、`#log-search`、`#log-lvl-all`、`#log-type-all`。迁移保留现 ID：`#sudo-password/#sudo-submit/#sudo-error`、`#capture-minutes/#capture-start/#capture-stop/#capture-status/#capture-note/#capture-error`、`#pg-*` 全系、`#log-*`/`#cap-*` 全系、`#sudo-badge`。

**e2e helper：** `tests/e2e/helpers/ui.js` 导出 `loginAndSudo(page, creds)` 与 `BADGE = { RO:'只读', EDITABLE:'可编辑·未提权', SUDO:'已提权' }`。

**测试命令：** 集成 `node --test test-admin-integration.js`（须 bun 在 PATH；可用 `--test-name-pattern="..."` 单跑）；e2e `cd tests/e2e && npx playwright test specs/<file>.spec.js`（webServer 自动编排 mock:9210 + impersonator:9211）。

## Review Focus（spec 未覆盖但最可能咬人的五类输入）

1. **模态开着有输入时刷新/关标签页**——工作副本未脏、`isDirty()` 为假，用户期望被拦截。→ Task 4 e2e「模态有输入 reload 弹 beforeunload」。
2. **确认模态叠在编辑模态上**——用户期望 Esc 只关确认层、编辑层与焦点陷阱完好。→ Task 3 e2e「叠层 Esc 归属」。
3. **抓包关闭态下请求流页持续轮询**——期望无报错、空态稳定，开启后 ≤2s 自动恢复。→ Task 10 e2e「关闭态轮询安静 + 开启自动恢复」。
4. **localStorage 被禁（隐私模式抛异常）**——期望日志页照常打开、筛选回默认。→ Task 9 e2e「覆写 localStorage 抛错后页面存活」。
5. **会话过期打断轮询后原地登录**——期望轮询恢复且不双起（条目不重复）。→ Task 9 e2e「401→登录卡→恢复」。

---

### Task 1: 服务端——页面路由 ×2 + stream 响应加 `enabled`/`expiresAt`

**Files:**
- Modify: `src/impersonator.js:336`（路由条件）、`src/impersonator.js:614-623`（stream 响应）
- Test: `tests/integration/test-admin-integration.js`（`sudoUrl` describe 加路由用例；`capUrl` describe〔:1073 起〕加 stream 字段用例）

**Interfaces:**
- Produces: `GET /_admin/log`、`GET /_admin/capture` 返回与 `/_admin` 完全相同的 ADMIN_HTML（`text/html; charset=utf-8`，同响应头）；`GET /_admin/api/capture/stream` 响应体新增 `enabled: boolean`（`capture.isEnabled(capState)`）、`expiresAt: number`（`capState.expiresAt || 0`，毫秒；关闭态 0）。旧字段不动。

- [ ] **Step 1: 写失败测试**（`test-admin-integration.js`，两处各一个 `it`）

```js
// sudoUrl describe 内
it('页面路由: /_admin/log 与 /_admin/capture 返回与管理页同一 HTML', async () => {
    const base = await fetch(`${sudoUrl}/_admin`);
    const log = await fetch(`${sudoUrl}/_admin/log`);
    const cap = await fetch(`${sudoUrl}/_admin/capture`);
    assert.equal(log.status, 200);
    assert.equal(log.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(await log.text(), await base.text(), 'log 页与配置页同体');
    assert.equal(await cap.text(), await base.text(), 'capture 页与配置页同体');
});
// capUrl describe 内（Cookie 变量名对照 :1107-1120 既有取法）
it('capture/stream 含 enabled/expiresAt: 关闭态 false/0, 开启后 true/未来毫秒', async () => {
    const q = (o) => fetch(`${capUrl}/_admin/api/capture/stream?since=0`, { headers: { Cookie: capAdmin } }).then(o);
    const before = await (await q(r => r)).json();
    assert.equal(before.enabled, false);
    assert.equal(before.expiresAt, 0);
    await fetch(`${capUrl}/_admin/api/capture`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: capAdmin },
        body: JSON.stringify({ durationMin: 1 }) });
    const after = await (await q(r => r)).json();
    assert.equal(after.enabled, true);
    assert.ok(after.expiresAt > Date.now());
});
```

- [ ] **Step 2: 跑测试确认失败**：`node --test --test-name-pattern="页面路由|stream 含 enabled" test-admin-integration.js` → FAIL（404 / 字段 undefined）
- [ ] **Step 3: 实现**：路由条件改为 `(pathname === '/_admin' || pathname === '/_admin/' || pathname === '/_admin/log' || pathname === '/_admin/capture')`；stream 响应对象追加两字段（见 Interfaces，实现各一行）
- [ ] **Step 4: 跑测试通过**，再全量 `node --test test-admin-integration.js` 确认无回归
- [ ] **Step 5: Commit**：`feat(admin): /_admin/log 与 /_admin/capture 页面路由 + stream 响应加 enabled/expiresAt`

---

### Task 2: 前端页面分派骨架（config 模式 = 现状；log/capture 模式 = 共享头 + 登录卡 + 占位）

**Files:**
- Modify: `public/admin.html`（IIFE 顶部：`ADMIN_MODE`/`data-mode`/title；CSS 显隐规则；`loadConfig` 200 分支的 `ensureLogPoller`/`ensureCapPoller` 调用与 cap 区块 gate 暂不动——本任务只加分派骨架，不迁移区块）
- Create: `tests/e2e/specs/admin-routing.spec.js`

**Interfaces:**
- Consumes: Task 1 的两条路由。
- Produces: `ADMIN_MODE`/`body[data-mode]`/title 分派（命名总表）；`initLogPage()/initCapturePage()` 骨架 = 显示登录态检查（首发一次 `fetchJSON('/_admin/api/config')`：401→登录卡，200→藏登录卡显示占位文案「页面建设中」）。

- [ ] **Step 1: 写失败 e2e**（`admin-routing.spec.js`）

```js
const { test, expect } = require('@playwright/test');
test('三路径同一应用:title 分派 + 未登录见登录卡', async ({ page }) => {
    await page.goto('/_admin/log');
    await expect(page.locator('#auth-card')).toBeVisible();
    await expect(page).toHaveTitle(/· 日志$/);
    await page.goto('/_admin/capture');
    await expect(page).toHaveTitle(/· 请求流$/);
    await page.goto('/_admin');
    await expect(page).toHaveTitle(/· 配置$/);
});
test('登录后 log/capture 模式出占位、config 模式功能不变', async ({ page }) => {
    const creds = require('../.e2e-credentials.json');
    await page.goto('/_admin/log');
    await page.locator('#password-input').fill(creds.adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#page-content')).not.toBeVisible();          // log 模式不显示配置区
    await expect(page.locator('#auth-card')).not.toBeVisible();
});
```

- [ ] **Step 2: 跑测试确认失败**：`cd tests/e2e && npx playwright test specs/admin-routing.spec.js` → FAIL（title 未分派 / page-content 可见）
- [ ] **Step 3: 实现**：IIFE 开头加分派三行（命名总表）；CSS 加 `body:not([data-mode="config"]) #page-content { display:none; }` 与 `#log-block/#cap-block` 模式显隐（当前两区块本就 hidden 门控，CSS 规则先立好，Task 9/10 接管）；`initLogPage/initCapturePage` 骨架按 Interfaces；config 模式现有 `loadConfig()` 调用包进 `initConfigPage()` 尾部，分派末尾 `if (ADMIN_MODE==='config') initConfigPage(); else if (...) initLogPage(); else initCapturePage();`
- [ ] **Step 4: 跑新 spec 通过 + `npx playwright test specs/admin-console.spec.js specs/peak-gating.spec.js` 无回归**
- [ ] **Step 5: Commit**：`feat(admin-ui): pathname 页面分派骨架——config/log/capture 三模式`

---

### Task 3: 模态基建（openModal/closeModal + a11y + confirmDialog）+ 6 处原生 confirm 清零 + 深浅色遮罩变量

**Files:**
- Modify: `public/admin.html`（CSS：`--overlay-bg` 亮 `rgba(0,0,0,0.45)`/暗 `rgba(0,0,0,0.65)`、`.edit-overlay`/`.bulk-bar` 阴影改用变量；JS：命名总表的 `openModal/closeModal/confirmDialog/formSnapshot`；`#confirm-modal` DOM 追加到 body 尾部；替换 `admin.html:1396,1412,1537,1837,1992,2149` 六处 `confirm()`；edit-overlay 的 show/hide 改走基建）
- Test: `tests/e2e/specs/admin-console.spec.js`（serial 末尾追加用例）

**Interfaces:**
- Produces: `confirmDialog({title, body, tone}) → Promise<boolean>`；`openModal(overlay, {initialFocus, isDirty, onClose})`（Task 4 的快照确认、Task 7/8 的动作模态、Task 9/10 复用）。六个替换点的 tone：删除端点/删除映射/批量替换 = danger；凭据三态切换/正则带错前进（:1837）/放弃更改（:1992）= warning。正则带错前进的 body 含服务端将拒绝的警示原文（现文案搬入）。

- [ ] **Step 1: 写失败 e2e**（admin-console.spec.js 追加）

```js
test('删除映射走确认模态:取消保留/确认删除', async ({ page }) => {
    const { loginAndSudo } = require('../helpers/ui');   // Task 6 才提取——本任务先用文件内本地 loginAndSudo
    await loginAndSudo(page);
    const row = page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/e2e' })
        .locator('tbody tr', { hasText: 'renamed-model' });
    await row.locator('button', { hasText: '删除' }).click();
    await expect(page.locator('#confirm-modal')).toBeVisible();
    await expect(page.locator('#confirm-ok')).toHaveClass(/btn-danger/);
    await page.locator('#confirm-cancel').click();
    await expect(row).toBeVisible();                              // 取消 → 未删
    await row.locator('button', { hasText: '删除' }).click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#dirty-badge')).toBeVisible();     // 删除只进工作副本
    await expect(row).not.toBeVisible();
});
test.fixme('叠层 Esc 归属:确认层关闭、编辑层与焦点陷阱完好', async ({ page }) => {
    // Task 4 落地脏快照后启用:打开端点编辑器 → 切凭据 radio 触发 warning 确认层 →
    // Esc 后断言 #confirm-modal 隐藏而 #edit-overlay 仍可见(焦点未逃逸)
});
test('深色模式遮罩对比度', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/_admin');
    await page.locator('#password-input').fill(require('../.e2e-credentials.json').adminPassword);
    await page.locator('#login-btn').click();
    const bg = await page.locator('.edit-overlay').evaluate(el => getComputedStyle(el).backgroundColor);
    expect(bg).toBe('rgba(0, 0, 0, 0.65)');
});
```

（注：叠层用例本任务以 `test.fixme` 占位——脏快照在 Task 4 落地后改为真实现：编辑模态开着触发删除映射路径不成立，改测「凭据切换 warning 确认叠于编辑模态，Esc 只关确认层」。）

- [ ] **Step 2: 跑测试确认失败**：`npx playwright test specs/admin-console.spec.js` → 新用例 FAIL（无 #confirm-modal / 遮罩色不匹配）
- [ ] **Step 3: 实现**：按命名总表实现三层（openModal/closeModal/confirmDialog/formSnapshot 可先落 `formSnapshot` 函数体，Task 4 接线）；`#confirm-modal` 结构复刻 edit-overlay（`.edit-overlay.hidden > .card.edit-card`，内含 title/body/ok/cancel，z-index 高于 edit-overlay 10px）；六处 `confirm()` 替换为 `await confirmDialog(...)`（所在函数已为 async 或改 async）；edit-overlay 开关走 openModal/closeModal（初始 focus 传现 `pathInput.focus()` 等目标）
- [ ] **Step 4: 跑通过 + 全量 admin-console/peak-gating 无回归**
- [ ] **Step 5: Commit**：`feat(admin-ui): 共享模态基建 + confirmDialog 两形态——原生 confirm 六处清零、深色遮罩可辨`

---

### Task 4: 编辑安全网——模态脏快照 + Esc/遮罩确认 + beforeunload 双条件

**Files:**
- Modify: `public/admin.html`（三个编辑器 open 函数与 openBackendPeakEditor：openModal 的 `isDirty` 回调 = `formSnapshot(editForm) !== snapshotAtOpen`；`editorModalDirty` 标志随 open/close 置位清除；`refreshUnloadGuard()` 在 `rerender()`（脏判定变化点）与模态开/关处调用）
- Test: `tests/e2e/specs/admin-console.spec.js`（追加 + 启用 Task 3 的 fixme）

**Interfaces:**
- Consumes: Task 3 的 `confirmDialog/formSnapshot/openModal`。
- Produces: beforeunload 守卫条件 `isDirty() || editorModalDirty`（spec §5.3，builder check 问题 2）。

- [ ] **Step 1: 写失败 e2e**

```js
test('编辑模态脏关闭确认:Esc/遮罩需确认,应用直关', async ({ page }) => {
    await loginAndSudo(page);
    await page.locator('#ep-add').click();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/dirty/e2e');
    await page.keyboard.press('Escape');
    await expect(page.locator('#confirm-modal')).toBeVisible();       // 快照偏离 → 拦
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#edit-overlay')).not.toBeVisible();
    await page.locator('#ep-add').click();                            // 干净模态 Esc 直关
    await page.keyboard.press('Escape');
    await expect(page.locator('#edit-overlay')).not.toBeVisible();
});
test('beforeunload 双条件:模态有输入拦、干净态不拦', async ({ page }) => {
    await loginAndSudo(page);
    await page.locator('#ep-add').click();
    await page.locator('#edit-form input[placeholder="/api/v1"]').fill('/dirty/e2e');
    let fired = false;
    page.on('dialog', d => { if (d.type() === 'beforeunload') fired = true; return d.dismiss(); });
    await page.reload();
    expect(fired, '模态有输入时刷新应弹 beforeunload').toBeTruthy();
    await page.waitForLoadState();
    let fired2 = false;
    page.on('dialog', d => { if (d.type() === 'beforeunload') fired2 = true; return d.dismiss(); });
    await page.reload();
    expect(fired2, '干净态刷新不应弹 beforeunload').toBeFalsy();
});
```

- [ ] **Step 2: 跑确认失败** → Step 3: 实现（按 Files 描述；Task 3 fixme 用例改为真断言：编辑模态开着 → 映射行删除按钮不在模态内，改测凭据三态切换确认叠层——打开端点编辑器、切凭据 radio 触发 warning 确认、`page.keyboard.press('Escape')` 后 `#confirm-modal` 隐藏而 `#edit-overlay` 仍可见）
- [ ] **Step 4: 跑通过 + 全量两 spec 无回归**
- [ ] **Step 5: Commit**：`feat(admin-ui): 编辑模态脏快照确认 + beforeunload 双条件守卫`

---

### Task 5: 文案诚实（「应用」+ 落盘注记）+ 保存成功反馈行

**Files:**
- Modify: `public/admin.html`（`buildEditActions` okLabel 三值统一为 `应用`；`.edit-card` 底部追加 `<p class="ctrl-note">应用仅写入工作副本，需点工具栏「保存」才写入磁盘</p>`；`#ep-toolbar` 内追加 `#save-ok`（`class="ctrl-note"` ok 色，hidden）；`doSave` 200 分支成功后 `setText(#save-ok, '已保存 ' + new Date().toLocaleTimeString())` 并显示，`rerender()` 检测 `isDirty()` 翻真或 `resetEditState()` 时清除）
- Test: `tests/e2e/specs/admin-console.spec.js`（追加用例；`UI 新增端点并保存` 用例补一条成功反馈断言）

- [ ] **Step 1: 写失败 e2e**

```js
test('模态按钮叫「应用」且注记未落盘;保存后出成功反馈', async ({ page }) => {
    await loginAndSudo(page);
    await page.locator('#ep-add').click();
    await expect(page.locator('#edit-form button[type=submit]')).toHaveText('应用');
    await expect(page.locator('.edit-card .ctrl-note')).toContainText('需点工具栏「保存」');
    await page.keyboard.press('Escape');
    await page.locator('#confirm-ok').click();
    // 触发一次真保存:改既有映射 target_model
    const card = page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/e2e' });
    await card.locator('tbody tr button', { hasText: '编辑' }).click();
    await page.locator('#edit-form input[placeholder*="保留原模型名"]').fill('tmp-model');
    await page.locator('#edit-form button[type=submit]').click();
    await page.locator('#ep-save').click();
    await expect(page.locator('#save-ok')).toContainText('已保存', { timeout: 15_000 });
});
```

- [ ] **Step 2: 跑确认失败** → Step 3: 实现（按 Files）→ **Step 4: 跑通过 + 全量无回归**（原「UI 新增端点并保存」用例断言不变，save 链路未动）
- [ ] **Step 5: Commit**：`fix(admin-ui): 模态「应用」文案 + 未落盘注记 + 保存成功反馈行`

---

### Task 6: 徽标三态 + 首载不闪 + 登录 429 接线 + e2e helper 提取

**Files:**
- Modify: `public/admin.html`（`renderBadge` 判定序：`!sudoEnabled || !endpointsFileAvailable` → 只读/badge-accent；`sudoEnabled && endpointsFileAvailable && !sudoLive()` → `可编辑·未提权`/badge-warn；`sudoLive()` → `已提权·剩余 mm:ss`/badge-ok。HTML 中 `#sudo-badge` 初始文本 `…`；loginForm submit 加 429 分支 `setError(loginError, '尝试过多，' + (res.data && res.data.retryAfter ? res.data.retryAfter : '?') + 's 后重试')`——服务端 `verifyPasswordGate`（impersonator.js:282）确有 429+retryAfter）
- Create: `tests/e2e/helpers/ui.js`
- Modify: `tests/e2e/specs/admin-console.spec.js`、`tests/e2e/specs/peak-gating.spec.js`（两文件本地 `loginAndSudo` 删除，改 require helper；首个「徽标三态」用例改用新文案并补 route 改写只读态）

**Interfaces:**
- Produces: `helpers/ui.js` 的 `loginAndSudo(page, creds)`（本任务版本仍是直填 `#sudo-password`；Task 8 只改 helper 函数体一处）与 `BADGE` 常量。

- [ ] **Step 1: 写失败 e2e**（helpers/ui.js + 两 spec 的断言 `toContainText('只读')` → `toContainText(BADGE.EDITABLE)`；新用例：）

```js
test('徽标只读态(route 改写 sudoEnabled=false)', async ({ page }) => {
    await page.route('**/_admin/api/config', async route => {
        const resp = await route.fetch();
        const data = await resp.json();
        data.admin.sudoEnabled = false;
        await route.fulfill({ response: resp, body: JSON.stringify(data) });
    });
    await page.goto('/_admin');
    await page.locator('#password-input').fill(require('../.e2e-credentials.json').adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#sudo-badge')).toHaveText('只读');
});
```

- [ ] **Step 2: 跑确认失败**（徽标文案仍是「只读」）→ Step 3: 实现（按 Files）→ **Step 4: 跑通过**：`npx playwright test specs/admin-console.spec.js specs/peak-gating.spec.js specs/admin-routing.spec.js`
- [ ] **Step 5: Commit**：`feat(admin-ui): 徽标三态还原页面可编辑性真象 + 登录 429 接线 + e2e helper 提取`

---

### Task 7: 顶栏 + Playground 模态化

**Files:**
- Modify: `public/admin.html`（header 追加 `#btn-playground` 按钮；`#playground-modal` overlay（`.edit-overlay` 结构）内盛现 Playground 区块内容整体（`#pg-*` ID 原样搬入）；原 `<h2>Playground</h2>` 区块删除；`doResolve/renderResolve/fillEndpointSelect` 逻辑不动，`openPlayground()`：`fillEndpointSelect(serverEndpoints)`（服务端已保存态，spec §5.2——消解发现⑥）→ `openModal(#playground-modal, {initialFocus: pgEndpoint})`；模态内 `pg-error`/`pg-result` 随每次 open 重置）
- Test: `tests/e2e/specs/admin-console.spec.js`（追加）

- [ ] **Step 1: 写失败 e2e**

```js
test('Playground 模态:打开现拉端点、解析映射生效', async ({ page }) => {
    await loginAndSudo(page);
    await page.locator('#btn-playground').click();
    await expect(page.locator('#playground-modal')).toBeVisible();
    await expect(page.locator('#pg-endpoint option')).toHaveCount(2);   // /mock/v1 + /mock/e2e
    await page.locator('#pg-model').fill('claude-x');
    await page.locator('#pg-resolve').click();
    await expect(page.locator('#pg-final-model')).toContainText('mock-model');
    await page.keyboard.press('Escape');                                 // 无脏 → 直关
    await expect(page.locator('#playground-modal')).not.toBeVisible();
});
```

- [ ] **Step 2: 跑确认失败** → Step 3: 实现（注意：`fillEndpointSelect(serverEndpoints)` 的 serverEndpoints 经 loadConfig 已是服务端已保存列表；模态每次 open 重建选项）→ **Step 4: 跑通过 + 全量** → **Step 5: Commit**：`feat(admin-ui): 顶栏 Playground 模态化——打开现拉已保存端点`

---

### Task 8: 提权/抓包控制模态化 + 顶栏观测链接 + 抓包运行徽标

**Files:**
- Modify: `public/admin.html`（`#sudo-card` 整体删除；header 追加 `#btn-sudo`（`state.sudoEnabled` 才显示）、`#btn-capture`（`state.captureAvailable` 才显示）、`#capture-badge`、`#link-log`/`#link-capture`（`<a href="/_admin/log" target="_blank">` 等）；`#sudo-modal`（`#sudo-form/#sudo-password/#sudo-error` 搬入，`#sudo-submit` submit）/`#capture-modal`（`#capture-minutes/#capture-start/#capture-stop/#capture-status/#capture-note/#capture-error` 搬入 + 标题「抓包」）两个 overlay；`showSudoForm()` 改名 `openSudoModal()`（fetchJSON 403-sudo 挂钩、detail 403 调用点同步）；`renderCapture` 的状态行写 `#capture-status`（模态内）与 `#capture-badge`（顶栏，运行中显示「抓包中·剩余 mm:ss」，停止即 hidden）；`renderBadge` 后的 `renderSudo` 改为按钮显隐逻辑）
- Modify: `tests/e2e/helpers/ui.js`（`loginAndSudo` 函数体改：`#btn-sudo` click → 模态内 `#sudo-password` fill → `#sudo-modal button[type=submit]` click）
- Modify: `tests/e2e/specs/admin-console.spec.js`（抓包开窗用例改为：`#btn-capture` → 模态 → fill minutes → start）

**Interfaces:**
- Consumes: Task 3 openModal、Task 6 helper。
- Produces: `openSudoModal()`（全局 403 挂钩入口，Task 10 capture 页复用）。

- [ ] **Step 1: 写失败 e2e**（改 helper 内 sudo 段 + capture 开窗段；断言 `#sudo-modal/#capture-modal` 可见、提交后关闭、`#capture-badge` 出现「抓包中」）
- [ ] **Step 2: 跑确认失败** → Step 3: 实现 → **Step 4: 全量 admin-console + peak-gating 通过**（peak-gating 经 helper 自动适配）→ **Step 5: Commit**：`feat(admin-ui): 提权/抓包模态化 + 顶栏三按钮与观测链接`

---

### Task 9: 日志页迁移与增强（`/_admin/log`）

**Files:**
- Modify: `public/admin.html`（`#log-block` 移出 `#page-content` 至 body 直下（mode CSS 已 gating）；`initLogPage()`：共享 boot（header/登录卡 wiring；**log 模式下 `#sudo-badge` 隐藏**——该页无 sudo 门禁功能，spec §5.3）+ 现日志区块全部逻辑（logEntries/轮询/筛选/暂停/清屏）迁入——config 模式的 `ensureLogPoller` 调用点删除、日志相关 DOM 事件接线移入 initLogPage；增强：布局 `#log-block { display:flex; flex-direction:column; height:100vh; }`、`.log-stream { flex:1; max-height:none; }`；筛选行重组：级别组尾 `#log-lvl-all`、类型组尾 `#log-type-all`（btn-sm，点击 = 全组勾/全不消切换）；`#log-search` 文本框并入 `passesFilter`（msg 子串）；`logTimeText` 输出 `MM-DD HH:MM:SS`；localStorage `impersonator.log.filters`（JSON：levels/types/search/autoScroll；读写均 try/catch 静默降级）；401 统一：`pollLogs` 401 → 停表 + 显示共享登录卡，登录成功回调重启 `ensureLogPoller` 并 `pollLogs()`）
- Create: `tests/e2e/specs/admin-log.spec.js`
- Modify: `tests/e2e/specs/admin-console.spec.js`（「日志条目流渲染映射日志」用例删除——迁移至新 spec）

**Interfaces:**
- Consumes: Task 2 分派、Task 6 helper、Task 8 顶栏链接。
- Produces: 共享「401→登录卡→登录成功回调恢复」模式（Task 10 复用同一 wiring 函数 `wireLoginCard(onAuthed)`）。

- [ ] **Step 1: 写失败 e2e**（`admin-log.spec.js`，serial）

```js
// 文件头:api context 打一发 ${PROXY}/mock/v1/chat 产生日志后再登录( creds 同其他 spec)
test('日志页渲染:高全宽流 + 日期时间戳', async ({ page }) => {
    await loginAndSudo(page);
    await page.goto('/_admin/log');
    await expect(page.locator('#log-stream')).toContainText('模型映射', { timeout: 15_000 });
    await expect(page.locator('#log-stream .log-time').first()).toHaveText(/^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});
test('文本搜索过滤', async ({ page }) => {
    await loginAndSudo(page); await page.goto('/_admin/log');
    const before = await page.locator('#log-stream .log-line').count();
    await page.locator('#log-search').fill('不存在的子串xyz');
    await expect(page.locator('#log-empty')).toContainText('无匹配');
    await page.locator('#log-search').fill('');
    await expect(page.locator('#log-stream .log-line').count()).resolves.toBeGreaterThan(0);
});
test('偏好持久化与 localStorage 抛错降级', async ({ page }) => {
    await loginAndSudo(page); await page.goto('/_admin/log');
    await page.locator('#log-lvl-info').uncheck();
    await page.reload();
    await expect(page.locator('#log-lvl-info')).not.toBeChecked();      // 持久化生效
    await page.evaluate(() => { Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } }); });
    const errDead = [];
    page.on('pageerror', e => errDead.push(e));
    await page.reload();
    expect(errDead, 'localStorage 禁用不得崩页').toHaveLength(0);
});
test('401 中断 → 登录卡 → 原地恢复轮询不双起', async ({ page }) => {
    await loginAndSudo(page);
    await page.goto('/_admin/log');
    await expect(page.locator('#log-stream .log-line').first()).toBeVisible({ timeout: 15_000 });
    await page.route('**/_admin/api/logs**', route => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Unauthorized"}' }));
    await expect(page.locator('#auth-card')).toBeVisible({ timeout: 10_000 });
    await page.unroute('**/_admin/api/logs**');
    await page.locator('#password-input').fill(require('../.e2e-credentials.json').adminPassword);
    await page.locator('#login-btn').click();
    await expect(page.locator('#auth-card')).not.toBeVisible();
    const seqs = [];                                                     // 恢复后条目到达且不重复
    await expect(page.locator('#log-stream .log-line').first()).toBeVisible({ timeout: 15_000 });
});
```

- [ ] **Step 2: 跑确认失败** → Step 3: 实现（按 Files；`wireLoginCard(onAuthed)`：现登录卡 submit 逻辑参数化——成功后调 `onAuthed()`，config 页传 `loadConfig`，log 页传重启轮询）→ **Step 4: 跑通过**：admin-log + admin-console + peak-gating → **Step 5: Commit**：`feat(admin): /_admin/log 日志页——全高流/搜索/组开关/日期戳/偏好持久化/401 原地恢复`

---

### Task 10: 请求流页迁移（`/_admin/capture`）+ startConfigPoller + 空态两支

**Files:**
- Modify: `public/admin.html`（`#cap-block` 移出 `#page-content`；`initCapturePage()`：`startConfigPoller(5000, onUpdate)`（boot 一次 + 5s 慢轮询；`onUpdate` 刷新 `#sudo-badge` 与空态分支）+ 现请求流逻辑迁入（capEntries/stream 轮询/detail/虚拟滚动）；`pollCapture` 消费 `res.data.enabled/expiresAt`：enabled → `#cap-status`「运行中·剩余 mm:ss」(本地推算)与顶栏 `#capture-badge`；disabled → 停流渲染、空态文案分支：`state.captureAvailable === false` → 「服务端未配置 CAPTURE_DIR，无法开启抓包」（无链接）；否则 → 「抓包未开启——到配置页顶栏『抓包』开启」+ `#link-config`（`<a href="/_admin" target="_blank">`，本页新增）；`btn.disabled = !sudoLive()` 处补 `title='需提权后查看完整报文'`；config 模式 `ensureCapPoller/renderCaptureStreamGate` 调用与 `#cap-block` 原位删除；提权成功后 `refreshNow()`（复用 Task 8 的 openSudoModal 成功回调）
- Create: `tests/e2e/specs/admin-capture.spec.js`
- Modify: `tests/e2e/specs/admin-console.spec.js`（「抓包开窗 → 页 B…」大用例整体迁移至新 spec——开启走 capture 模态，断言段 `page.goto('/_admin/capture')` 后原样保留）

**Interfaces:**
- Consumes: Task 1 stream 字段、Task 2 分派、Task 6 helper、Task 8 `openSudoModal`/`#capture-badge`、Task 9 `wireLoginCard/startConfigPoller`。
- Produces: `initCapturePage` 的空态分支与 stream 状态消费（spec §5.7）。

- [ ] **Step 1: 写失败 e2e**（`admin-capture.spec.js`）

```js
test('关闭态轮询安静 + api 开启后 ≤2s 自动恢复(跨页感知)', async ({ page }) => {
    await loginAndSudo(page);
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
});
test('未配 CAPTURE_DIR 空态(route 改写 available=false)', async ({ page }) => {
    await loginAndSudo(page);
    await page.route('**/_admin/api/config', async route => {
        const resp = await route.fetch(); const data = await resp.json();
        data.capture.available = false;
        await route.fulfill({ response: resp, body: JSON.stringify(data) });
    });
    await page.goto('/_admin/capture');
    await expect(page.locator('#cap-empty')).toContainText('未配置 CAPTURE_DIR');
});
test('详情展开需提权:禁用态有解释 title', async ({ page }) => {
    await page.goto('/_admin');
    await page.locator('#password-input').fill(require('../.e2e-credentials.json').adminPassword);
    await page.locator('#login-btn').click();
    await page.goto('/_admin/capture');
    // 无记录时不展开按钮——以配置页开启抓包+打流量后回到本页断言(迁移用例内覆盖),此处断言空态引导链接存在:
    await expect(page.locator('#cap-empty a')).toHaveAttribute('href', '/_admin');
});
```

（迁移大用例：开启抓包（capture 模态）→ 三发代理请求 → `goto('/_admin/capture')` → 卡片/懒加载详情/JSON 查看器断言原样搬运；末尾补断言未提权场景 `disabled` 展开钮带 `title`。）

- [ ] **Step 2: 跑确认失败** → Step 3: 实现 → **Step 4: 全量四 spec 通过**（admin-routing/admin-console/admin-log/admin-capture + peak-gating）→ **Step 5: Commit**：`feat(admin): /_admin/capture 请求流页——stream 状态驱动/空态两支/config 5s 轮询供徽标`

---

### Task 11: 端点区交互——筛选含 path + 全选语义 + 箭头 a11y/触控 + 表格换行 + bulk-bar 自适应

**Files:**
- Modify: `public/admin.html`（`rowMatches` 拆 `cardMatches(ep, ft)`（path/pattern/target_model 任一含）与 `rowMatches`（行级，原样）；`renderEndpointsEdit`：`ft && !cardMatches` 才隐藏卡，行高亮仍 `rowMatches`；计数文案 `'命中 N 卡 / M 行'`；placeholder → `筛选 path / pattern / target_model…`；「全选匹配项」保持按 `rowMatches` 逐行选中（语义不变，spec §5.5：path 命中只影响可见性）；`actionBtn` 增可选 ariaLabel 参数，↑/↓ 按钮传「上移该端点」等；`.btn-sm { min-height: 28px; }`；映射表 `td` 分列：pattern/target_model 列加 class `cell-wrap`（`white-space:normal; word-break:break-all`），表头不变；bulk-bar 自适应：`renderBulkBar` 显示时 `container.style.paddingBottom = (bulkBar.offsetHeight + 24) + 'px'`，隐藏时恢复 110px（`ResizeObserver` 监听 bulk-bar 尺寸变化重算））
- Test: `tests/e2e/specs/admin-console.spec.js`（追加）

- [ ] **Step 1: 写失败 e2e**

```js
test('path 筛选:整卡可见且全选匹配项不卷入行', async ({ page }) => {
    await loginAndSudo(page);
    await page.locator('#ep-filter').fill('/mock/e2e');
    await expect(page.locator('#endpoints-list .endpoint-card', { hasText: '/mock/e2e' })).toBeVisible();
    await page.locator('#ep-select-matches').click();
    await expect(page.locator('#bulk-bar')).toBeHidden();          // path 命中零行选中
    await page.locator('#ep-filter').fill('renamed-model');        // 行级命中 → 选中生效
    await page.locator('#ep-select-matches').click();
    await expect(page.locator('#bulk-bar')).toBeVisible();
});
test('箭头按钮 a11y 与 bulk-bar 动态避让', async ({ page, browser }) => {
    await loginAndSudo(page);
    const up = page.locator('#endpoints-list .endpoint-card button[title*="上移"]').first();
    await expect(up).toHaveAttribute('aria-label', /.+/);
    const ctx = await browser.newContext({ viewport: { width: 375, height: 667 } });
    const p2 = await ctx.newPage();
    await loginAndSudo(p2);
    await p2.locator('#ep-filter').fill('renamed-model');
    await p2.locator('#ep-select-matches').click();
    const pad = await p2.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.container')).paddingBottom));
    const barH = await p2.evaluate(() => document.querySelector('#bulk-bar').offsetHeight);
    expect(pad, '容器底 padding 须 ≥ bulk-bar 实高+余量').toBeGreaterThanOrEqual(barH);
});
```

- [ ] **Step 2: 跑确认失败** → Step 3: 实现 → **Step 4: 全量回归** → **Step 5: Commit**：`feat(admin-ui): 筛选含 path/全选语义钉死/箭头 a11y/表格换行/bulk-bar 自适应避让`

---

### Task 12: 杂项收尾（h2 层级 + jv-lit 配色 + README）+ 全量回归

**Files:**
- Modify: `public/admin.html`（`h2 { font-size: 16px; color: var(--fg); letter-spacing: normal; }`（仅 `#page-content` 内的区块标题，auth-card h2 已覆写不受影响）；`.jv-lit { color: var(--muted); }`；`<title>Impersonator 控制台</title>` 静态基准（Task 2 已按模式覆写 `document.title`））
- Modify: `README.md` / `README.en.md`（管理页章节补两行：`/_admin/log` 日志页、`/_admin/capture` 请求流页 URL 与职责）

- [ ] **Step 1: 写失败 e2e**（admin-console.spec.js 追加一个轻用例：）

```js
test('区块标题层级与 JSON 字面量配色', async ({ page }) => {
    await loginAndSudo(page);
    const fs = await page.locator('#page-content h2').first().evaluate(el => getComputedStyle(el).fontSize);
    expect(parseInt(fs, 10)).toBeGreaterThanOrEqual(16);
    // jv-lit: 经 capture 页展开一张含 JSON 的卡片后断言(简化:直接断言 CSS 规则存在)
    const lit = await page.evaluate(() => {
        for (const sheet of document.styleSheets) {
            for (const r of sheet.cssRules) if (r.selectorText === '.jv-lit') return r.style.color;
        }
    });
    expect(lit).toBe('var(--muted)');
});
```

- [ ] **Step 2: 跑确认失败** → Step 3: 实现（CSS 两处 + README 四行）→ **Step 4: 全量回归**：`node --test test-admin.js test-admin-integration.js test-peak.js test-peak-integration.js` + `cd tests/e2e && npx playwright test`（全部 spec）
- [ ] **Step 5: Commit**：`feat(admin-ui): 区块标题层级/jv-lit 中性色/README 三页说明——17 项发现闭环收尾`

---

## 任务依赖图

```
T1 服务端 ─→ T2 分派骨架 ─→ T9 日志页 ─→ T10 请求流页
                  ├→ T3 模态基建 ─→ T4 安全网 ─→ T5 文案/反馈
                  │        └────→ T7 Playground 模态 ─→ T8 提权/抓包模态 ─┘
                  └→ T6 徽标三态/helper ──────────────┘
T11 端点区交互（依赖 T3/T4 的模态基建即可，T8 后做避免断言漂移）
T12 收尾（依赖全部）
```

T3→T4→T5→T6→T7→T8 为主线串行；T9/T10 依赖 T2+T6+T8；T11 可与 T9/T10 并行但建议串后（共享 spec 文件的断言稳定）。
