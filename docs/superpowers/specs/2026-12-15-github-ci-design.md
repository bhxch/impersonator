# GitHub Actions CI 门禁设计

日期：2026-12-15
状态：待批准

## 背景

仓库此前没有任何 GitHub Actions 配置（`.github/` 目录不存在，git 历史中也没有过 workflow 文件）。本设计为从零建立的第一条流水线，定位是**合入门禁**：在 PR 与 push 到 `main` 时自动跑三层检查，全绿才算数。

部署维持人工（rsync 到 `/opt/impersonator` + `systemctl restart`），不纳入 CI。

## 实测基线（2026-12-15）

| 检查 | 命令 | 结果 |
|---|---|---|
| 单元 + 集成 | `node --test tests/unit tests/integration` | **红**：917 用例 / 914 通过 / 0 失败 / 3 cancelled，退出码 1 |
| e2e | `cd tests/e2e && npx playwright test` | 绿：108 passed（1.8m） |

单元/集成变红的根因是 `tests/integration/test-peak-api-integration.js:796` 的 `holiday:"cn"` describe：`restSvc` 与 `workSvc` 两个服务共用同一个 `portBase: PORT_BASE + 80`，`tests/helpers/mock-harness.js` 的端口段登记表按设计直接抛错（防止两个在跑服务抢同一端口段），导致 `before` 钩子失败、其下 3 个子用例被取消。

该冲突自 `734dd2f`（2026-12-11，引入该用例）起一直存在，是确定性失败而非偶发。

**前置任务**：先把 `workSvc` 改到独立端口段（如 `PORT_BASE + 81`），单独立一个 commit（`fix(test): ...`）。CI 门禁必须建立在绿的基线上。

## 目标 / 非目标

**目标**
- PR / push 到 `main` / 手动触发时，自动跑：语法校验、单元+集成测试、e2e 测试
- 三层任一红 → 流水线红
- 新提交自动取消同分支的旧运行（省额度，也避免看错结果）

**非目标**（本次明确不做，后续按需增量加）
- 自动部署、自托管 runner
- 密钥扫描（gitleaks）、`public/admin.html` 体积护栏、夜间定时任务、tag 发布
- ESLint 等真实 linter

## 方案

单个 workflow 文件 `.github/workflows/ci.yml`，三个 job 并行。

### 触发与并发

```yaml
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true
```

`pull_request` 而非 `pull_request_target`——后者会给外部贡献者的 PR 拿到仓库 secret 与写权限，本仓库虽为私有，但没有任何场景需要这种信任。

### Job 1 — 语法校验（`syntax-check`）

零依赖，不装任何东西：

```bash
find src tools tests -name '*.js' -not -path '*/node_modules/*' -print0 \
  | xargs -0 -n1 node --check
```

`node --check` 只做语法解析，83 个文件约 5 秒。覆盖 `src/`、`tools/`、`tests/`（含 `tests/e2e/specs/`）。

`public/admin.html` 的内联 JS 不在这条校验范围内——它是一个 387KB 的单文件页面，抽取内联脚本超出本次范围。

### Job 2 — 单元 + 集成测试（`test`）

```yaml
strategy:
  fail-fast: false
  matrix:
    node: [22, 24]
```

- `actions/setup-node@v4`（Node 22 / 24）——`package.json` 的 `engines.node` 是 `>=22.15`（归档检索用到 `zlib.createZstdDecompress()`，该 API 自 Node 22.15 才有）
- `oven-sh/setup-bun@v2`——集成测试用 `spawn('bun', [APP_ENTRY])` 拉真实服务端跑（生产运行时也是 bun，见 `deploy/impersonator.service` 的 `ExecStart`）
- 执行 `node --test tests/unit tests/integration`
- `fail-fast: false`：两个 Node 版本都跑完，一眼看出是版本相关还是普遍失败
- `timeout-minutes: 15`（本地实测约 14 秒，留足余量）

根 `package.json` 无 dependencies、无 lock 文件 → 本 job 不需要任何 install 步骤。

Node 版本矩阵与 bun 运行时是正交的两层：`node --test` runner 与被测的 node builtin 行为受 Node 版本影响；服务端运行时代码（`src/`）由 bun 执行。

### Job 3 — e2e（`e2e`）

- `cd tests/e2e && npm ci`（有 `package-lock.json`，Playwright 是独立工具链，不进项目运行时依赖）
- `npx playwright install --with-deps chromium`
- 同样需要 bun：`tests/e2e/playwright.config.js` 的 webServer 用 `bun ../../tools/mock-backend.js` 与 `bun start-impersonator.js` 起 mock 上游（9210）与被测服务（9211）
- `npx playwright test`
- 失败时**始终**上传 artifact：`tests/e2e/test-results/`（`trace: 'retain-on-failure'` 留下的 trace.zip 与失败截图）与 `tests/e2e/playwright-report/`
  - 注意：默认 reporter 是 `[['list']]`，不产 HTML 报告；CI 里改用 `npx playwright test --reporter=list,html` 才有 `playwright-report/`
- `timeout-minutes: 20`（本地实测 1.8m）

### 权限与缓存

- 顶层 `permissions: contents: read`——三条流水线都只读代码，不写
- `actions/setup-node` 开启 `cache: npm`，`cache-dependency-path: tests/e2e/package-lock.json`（e2e 是唯一有依赖的地方；bun 无依赖不缓存）
- action 一律用主版本 tag（`@v4` / `@v2`），不 pin SHA：私有仓库、个人维护项目，可读性优先；若日后在意供应链再统一 pin

### 仓库侧配套（不在仓库文件内）

GitHub 仓库设置里把 `syntax-check` / `test` / `e2e` 配成 `main` 的必需状态检查（branch protection）。这一步在网页上点，代码里管不了。

## 考虑过但没做

| 选项 | 不做的理由 |
|---|---|
| ESLint | 引入 devDependency + 一份配置 + 83 个文件的整改，首版收益不抵成本；`node --check` 先挡住语法错这一类。后续想加随时能加，不影响已有结构 |
| 让 harness 支持 node 运行时（CI 跑纯 node 一轮） | 要改 `tests/helpers/mock-harness.js` 与 `tests/e2e/start-impersonator.js`，多一份失败面。生产是 bun，CI 跟着生产走即可 |
| 自托管 runner 自动部署 | CI 任务将与生产服务同机运行，代价与收益不匹配；门禁价值高于自动上线 |
| gitleaks 密钥扫描 | 值得做（仓库满地 API key），但不在本次选定范围，可作为下一个 workflow 增量加 |
| `admin.html` 体积护栏 | 同上，独立增量 |

## 留给实现者的

1. 先修 `tests/integration/test-peak-api-integration.js` 的端口段冲突，`workSvc` 用独立段（如 `PORT_BASE + 81`），独立 commit，单独验证该文件绿
2. 写 `.github/workflows/ci.yml`
3. 本地自检：在有 bun 的机器上逐条跑 `node --check` 全量、`node --test tests/unit tests/integration`、`cd tests/e2e && npx playwright test`
4. 首次推送后看 GitHub 上三条 job 的实际耗时与结论，再按实测定 `timeout-minutes` 与是否保留 Node 24 档

## 风险与已知缺口

- **依赖 GitHub 托管 runner 出网**：e2e 要装 Chromium，holiday-cn 相关测试在 CI 里走的是本地夹具源（`tests/e2e/start-impersonator.js` 写死了本地节假日目录），不依赖网络
- **私有仓库额度**：免费账户私有仓库 2000 分钟/月；e2e 单次约 2–3 分钟，Node 矩阵 × 2 档，常规 PR 量下够用
- **Node 24 为当前 LTS、Node 22 为维护期**：两档都留，若将来想省额度砍掉 22 档即可
