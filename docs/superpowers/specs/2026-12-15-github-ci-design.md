# GitHub Actions CI 门禁设计（bun 运行时）

日期：2026-12-15（初版同日修订：Node 矩阵 → bun 单一运行时）
状态：待批准

## 背景

仓库此前没有任何 GitHub Actions 配置（`.github/` 目录不存在，git 历史中也没有过 workflow 文件）。本设计为从零建立的第一条流水线，定位是**合入门禁**：在 PR 与 push 到 `main` 时自动跑检查，全绿才算数。

部署维持人工（rsync 到 `/opt/impersonator` + `systemctl restart`），不纳入 CI。

## 运行时选型：bun（不是 Node）

初版设计想用「Node 22/24 矩阵」跑测试。实测把这条路走死了：

| 实测项 | 结论 |
|---|---|
| `node --test <目录>` | **只有 Node 26 支持**；Node 22/23/24 把目录当模块 require（`Cannot find module '.../tests/unit'`） |
| Node 22 跑本仓测试 | **跑不过**：2 个 zstd 用例失败 + `test-capture.js` 挂死（zstd 压缩流不收尾） |
| `engines.node: ">=22.15"` | **声明不成立**——测试实际只在 Node 26 上可跑 |
| 生产运行时 | 是 bun（`deploy/impersonator.service` 的 `ExecStart=/usr/local/bin/bun`） |

既然生产跑 bun，CI 就该跑 bun：**一个运行时、零版本矩阵**。bun 也实现了 `node:test` 的 describe/test/before/after 与 `node:assert`，本仓用例写法不用改。

### bun 侧的实测结论

| 实测项 | 结论 |
|---|---|
| `bun test` 跑本仓用例 | ✅ `describe`/`before`/`after`/`node:assert` 全部正常 |
| 文件命名 | ❌ bun 的 runner **只收** `.test.`/`.spec.`/`_test`/`_spec.` 命名的文件，本仓 24 个 `test-*.js` 收不到；bun **没有**配置命名模式的选项（只有 `--path-ignore-patterns`）→ 必须改名 |
| 用例超时 | ⚠️ bun 的 runner **默认每个用例 5 秒超时**（node:test 无默认超时）→ 抓包那些等落盘的用例会被腰斩 |
| 收集规则的坑 | ⚠️ bun 自己在报错行里印的 pattern（`**{.test,.spec,_test_,_spec_}.{js,ts,jsx,tsx}`）与它的**实际收集行为**不一致——实测收 `x.test.js`/`x.spec.js`/`x_test.js`/`x_spec.js`，**不收** `x_test_.js`/`x_spec_.js`（下划线变体是 `_test.`/`_spec.` 带点，不是 `_test_`） |
| e2e（Playwright） | ✅ `bunx playwright test` 可用，**108 passed** 全绿 |
| 单元测试 | ⚠️ 552 pass / **2 fail**（zstd 截断检测，生产运行时上的真 bug，见下） |
| 集成测试 | ⚠️ 360 pass / **3 fail**（3 条全是 header 大小写，见下） |

（以上两行是**收敛前**的快照。）合计 917 个用例（单元 554 + 集成 363），bun 下失败 5 条 = 2 条 zstd + 3 条 header 大小写；node 下同一套全绿。

**收敛后**（Task 3、Task 4 落地）：bun 与 node 下**都是 919 pass / 0 fail / 24 个文件**（单元 556 + 集成 363；单元多出的 2 条是 Task 3 新增的判据用例）。

## 实测基线（2026-12-15，Node 26）

| 检查 | 命令 | 结果 |
|---|---|---|
| 单元 + 集成 | `node --test tests/unit tests/integration` | **红**：917 用例 / 914 通过 / 0 失败 / 3 cancelled，退出码 1 |
| e2e | `cd tests/e2e && npx playwright test` | 绿：108 passed（1.8m） |

单元/集成变红的根因是 `tests/integration/test-peak-api-integration.js:796` 的 `holiday:"cn"` describe：`restSvc` 与 `workSvc` 两个服务共用同一个 `portBase: PORT_BASE + 80`，`tests/helpers/mock-harness.js` 的端口段登记表按设计直接抛错（防止两个在跑服务抢同一端口段），导致 `before` 钩子失败、其下 3 个子用例被取消。该冲突自 `734dd2f`（2026-12-11）起一直存在，是确定性失败而非偶发。

## bun 化要解决的三类问题

### ① 真 bug：zstd 截断帧检测在 bun 下失效（生产运行时）

`src/capture-archive.js` 的文件级状态判定是「解压产出为空 **或** 解压流报错 → unreadable」。截断的 zstd 帧在 **Node 26 会让解码器报错**（于是判 unreadable ✓）；在 **bun 从不报错**，且有两种表现（实测）：

- **单块小帧**：bun **什么都不吐**（产出 0 字节）→ 靠 `stateOf` 的 `produced===0` 兜底判成 unreadable，但**没有任何原因**，且 `searchArchive` 不抛错、**静默返回空结果**
- **多块/大帧**（含 4MB 单帧截到一半，实测吐 1966080 字节）：bun 只吐解得完的那些块 → `produced > 0 && !hasError` → 被判成 **ok**，坏归档静默通过

也就是说，同一个「截断」在 bun 下有三种症状（缺原因 / 搜索静默 / 误判 ok），修法不能只对其中一种。

现成的两个红测试正好是它的护栏（`tests/unit/test-capture-archive.js` 的「截断的 zstd 帧标记为 unreadable 并给出错误原因」与「搜索损坏的抓包文件抛错」）。

**修法（运行时无关，两条判据）**：写侧每条记录都以 `\n` 结尾（`src/capture.js` 的 `Buffer.from(line + '\n')`），所以读侧不依赖解码器是否报错，改用两个与运行时无关的信号判截断：

1. **EOF 处有残余未换行内容** → 末条记录被截断。bun 的解码器对截断帧**从不报错**，它要么什么都不吐（单块小帧）、要么只吐解得完的那些块（多块大帧，或 4MB 单帧截到一半——实测吐 1966080 字节）。这条覆盖的是「**吐了部分内容**」的那一类。
2. **源文件非空（`rs.bytesRead > 0`）但解压产出为空、且解码器没报错** → bun 1.4.5 对截断帧的另一种表现是**静默放弃 → 产出 0 字节**（实测：小帧夹具截断 4 字节后解压产出 0、无报错；node 则直接报错）。此时第 1 条无从触发（没内容可解就没有残余可看），只能靠这条补上。

两条合起来覆盖 bun 的两种截断形态（吐部分内容 / 什么都不吐），且都不依赖解码器是否报错 → node 与 bun 行为一致。0 字节文件（未收尾的活动文件）不满足第 2 条的 `rs.bytesRead > 0`，仍走既有的「产出为空 → unreadable」路径。

**顺带改了一个用户可见路径（备查）**：写侧只在「有记录要写」时才开文件，但那条记录随后可能被写队列丢掉 → 盘上落下一个**内容为空但结构完整**的 zstd 帧（实测 9 字节）。这种文件的状态在改动前后都是 `unreadable`（`stateOf` 的 `produced===0` 早就这么判），但**搜索路径变了**：改动前 `searchArchive` 不抛错、静默返回空结果；改动后判据二命中 → 抛「抓包文件不可读: 抓包文件解压没有产出：…」。方向是对的（与文件显示为 unreadable 一致，不再拿「没有命中」冒充坏文件），但它确实动了一个用户可见路径，记在这里备查。

### ② 既有 bug：peak-api 端口段冲突

见上，与运行时无关，修法是给 `workSvc` 独立端口段（相距 20：单服务最多探测 20 个端口，两段可达范围不重叠）。

### ③ 测试侧的 bun 差异（两类，不改产品代码）

| 差异 | 现象 | 处理 |
|---|---|---|
| **bun 的 runner 默认 5 秒用例超时** | 抓包用例等落盘超过 5s → 超时中断 → 后续用例 ECONNREFUSED（服务已被 after 钩子停掉） | 脚本加 `--timeout 60000` |
| **bun 的 fetch 客户端把出站 header 名规范化成 Title-Case** | 测试用 `fetch` 发的 `authorization` 到上游成了 `Authorization` → 「精确大小写」断言失败 | 该处改用 `node:http` 客户端（bun 的 node:http **不**改写大小写，已实测）；断言保持精确大小写 |

实测排除掉的第三类：**抓包内存缓冲是懒的**（`pushMem` 只在最近 30 秒内有人轮询过 stream 时才收记录）曾被怀疑是 bun 下抓包用例成片失败的原因——**实测不复现**：改名后 bun 下 5 条失败里没有一条是抓包类。故不做预防性改动（YAGNI）。

补充实测（排除项，结论写进文档免得再查一遍）：

- bun 的 **http 服务端**能原样保留客户端发来的 header 名（node 客户端 → bun 服务端，`x-FOO-bar` 原样收到）；是 bun 的 **fetch 客户端**改写了出站头名。代理的「保留原始大小写」逻辑本身没问题。
- bun 的 zstd 压缩→解压往返与 node **完全一致**（同一输入产出 187 字节、精确还原）——不是 zstd 实现的锅。
- bun 的 `IncomingMessage.pipe(PassThrough)` 会正常触发 tee 的 `end` 事件——旁路收集机制本身没问题。

## 目标 / 非目标

**目标**
- PR / push 到 `main` / 手动触发时自动跑检查，全绿才算数
- CI 只依赖 bun 一个运行时，与生产一致
- 新提交自动取消同分支的旧运行

**非目标**（本次不做，后续按需增量加）
- 自动部署、自托管 runner
- 密钥扫描（gitleaks）、`public/admin.html` 体积护栏、夜间定时任务、tag 发布
- ESLint 等真实 linter（用 `bun build` 做语法校验）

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

用 bun 自带的打包器当语法校验器（bun 没有 `--check`）：

```bash
bun build --target=bun --outdir="$RUNNER_TEMP/syntax" \
  src/*.js src/viewer/*.js tools/*.js tests/unit/*.js tests/integration/*.js tests/helpers/*.js
```

已实测：正常文件退出 0 且无输出；故意写 `const x = ;` 会报错并退出非 0。

### Job 2 — 单元 + 集成测试（`test`）

- `oven-sh/setup-bun@v2`（bun 1.4.5，与本仓开发/生产一致）
- `bun test tests/unit tests/integration --timeout 60000`
  - 改名后 `bun test <目录>` 能按目录过滤收集（bun 的过滤是路径正则）
  - `--timeout 60000` 覆盖 bun 默认的 5 秒用例超时
- 根 `package.json` 无依赖无 lock → 不需要 npm install
- `timeout-minutes: 20`

### Job 3 — e2e（`e2e`）

- `cd tests/e2e && npm ci`（独立 Playwright 工具链，有自己的 lock）
- `npx playwright install --with-deps chromium`
- `bunx playwright test --reporter=list,html`（已实测 bun 下 108 全绿）
- 失败时**始终**上传 `tests/e2e/test-results/`（含 trace）与 `tests/e2e/playwright-report/`
  - HTML 报告需显式 `--reporter=list,html` 才有，默认的 `list` 不产出
- `timeout-minutes: 25`

### 权限与缓存

- 顶层 `permissions: contents: read`——三条流水线都只读代码，不写
- `actions/setup-node` 仅为 `npm ci` 提供 node（runner 自带；e2e 的 Playwright 工具链是 node 生态），开 `cache: npm` + `cache-dependency-path: tests/e2e/package-lock.json`
- action 用主版本 tag（`@v4`/`@v2`），不 pin SHA：个人维护项目，可读性优先

### 仓库侧配套（不在仓库文件内）

GitHub 仓库设置里把三个 job 配成 `main` 的必需状态检查（branch protection）——这一步在网页上点，代码里管不了。

## 考虑过但没做

| 选项 | 不做的理由 |
|---|---|
| Node 版本矩阵 | 实测走死：22/23/24 不支持 `--test <目录>`，22 跑不过本仓测试；生产是 bun，CI 跟生产走 |
| 保留 `node --test` 只钉一个 Node 版本 | 等于放弃「CI 与生产同运行时」，且 `engines.node` 的声明本来就不成立 |
| ESLint | 引入 devDependency + 一份配置 + 25 个文件的整改；`bun build` 先挡住语法错这一类 |
| 自托管 runner 自动部署 | CI 任务将与生产服务同机运行，代价与收益不匹配 |
| gitleaks / 体积护栏 / 定时 / 发布 | 值得做，但不在本次选定范围，可作为下一个 workflow 增量加 |

## 留给实现者的

1. 先修 peak-api 端口段（`workSvc` 用 `PORT_BASE + 100`），独立 commit
2. 修 zstd 截断检测（读侧 EOF 残余判定），独立 commit
3. 把集成测试收敛到 bun（三类差异，逐类改测试侧）
4. 25 个测试文件改名 `test-*.js` → `*.test.js`，`package.json` 脚本切 bun
5. 写 `.github/workflows/ci.yml`
6. README 双语同步（目录结构表 30 行 + 脚本说明 + CI 徽章）
7. 首跑验证并记录实测耗时

## 首跑实测（2026-12-16，run 49747591351）

推 main 后由 `push` 触发，三条 job **全绿**，总耗时 **153 秒**：

| job | 耗时 | 本地对照 |
|---|---|---|
| 语法校验 | 7s | `bun build` 53 入口约 0.04s（CI 多的是 setup-bun 与 checkout） |
| 单元+集成测试 | 42s | 本地 `bun test --timeout 60000 tests/unit tests/integration` 约 28s |
| e2e (Playwright) | 149s | 本地 `bunx playwright test` 约 114s；CI 多的是装 chromium 与 `npm ci` |

单次全量约 2.5 分钟，对常规提交量而言额度无忧（公开仓库，托管 runner 免费无限量）。

**分支保护未配**：当前 PAT（细粒度）缺 Administration 写权限，`gh api` 设保护返回 403（连读都 403）。需在 GitHub 网页手工把三个 job 显示名 `语法校验` / `单元+集成测试` / `e2e (Playwright)` 配成 main 的必需状态检查。

**备份端同步**：三端同步时 Azure DevOps 侧返回 HTTP 503（RPC 断开），该失败被包装脚本的 `|| true` 吞掉、只留一行红字——GitLab 与 GitHub 正常。备份端落后需重试。

## 风险与已知缺口

- **改名触及面大**：25 个测试文件 + README 目录结构表 25 行 + `docs/` 里引用旧文件名的文档。改名用 `git mv` 保留历史
- **bun 的 runner 语义与 node:test 有差异**：`--timeout` 默认 5s、文件收集规则、单进程执行（node:test 是每文件独立进程）→ 集成测试的端口段登记表在 bun 下跨文件共享（更严格，但顺序执行时合法）
- **依赖 GitHub 托管 runner 出网**：e2e 要装 Chromium；holiday-cn 相关测试走本地夹具源，不依赖网络
- **额度**：仓库实测是 **public**（`private=false`，`visibility=public`）→ GitHub 托管 runner 对公开仓库免费无限量，不存在私有仓库的 2000 分钟/月限制
