# 仓库目录结构重整 — 设计

日期：2026-12-06
状态：待批准

## 意图与动机

项目已从单文件长成 21 个文件的工程，但运行时模块、单元测试、集成测试、mock 工具、systemd 单元
全部平铺在仓库根目录，与 `docs/`、`tests/e2e/` 混在一层。目录结构不反映模块边界——读者必须逐个
读 README 的「文件说明」表才能知道哪些是运行时代码、哪些是测试、哪些是工具。

本次重整把各部分归位到工程惯例目录，让「谁在运行、谁在测试、谁在部署」一眼可辨，并同步修复
全部路径引用，使仓库重整后仍可运行、测试全绿。

## 目标

- 运行时源码、静态资源、测试、工具、部署物、文档各归其位
- 重整后仓库可运行、单元/集成/e2e 测试全绿
- 路径引用（require / spawn / 相对路径 / 文档 / systemd unit）全部修复到位
- 根目录提供统一命令入口（package.json scripts）

## 非目标

- 不改任何运行逻辑、配置语义、协议行为、默认端口
- 不改模块间依赖关系（`config → peak`/`holidays`、`admin → peak`、`capture → admin` 等平级依赖保持平级）
- 不引入构建链、类型系统、ESM 化、第三方 npm 依赖
- 不重写历史文档（`docs/plans/`、`docs/superpowers/{plans,specs}/`）里对旧路径的记述——那是当时的事实记录

## 约束

- 零 npm 依赖、零构建链；运行时为 Bun/Node 的 CommonJS
- `admin.html` 运行期必须随主程序部署（现 README 已强调「与 impersonator.js 一起部署」）
- systemd 部署根目录为 `/opt/impersonator`
- `tests/e2e/` 已有独立 `package.json` 与 Playwright 配置，本次不动其内部结构

## 方案

选定 **A：经典 Node 工程布局**（备选 B「只收拢测试、运行时留根」与 C「运行时再分层 core/server/lib」
已评估并放弃：B 保留根目录臃肿；C 把平级依赖变成跨层 require，对当前规模属过度设计）。

```
impersonator/
├── src/                    运行时（主入口 + 8 库模块，模块间 require 保持 './x'）
│   ├── impersonator.js
│   ├── converter.js
│   ├── admin.js
│   ├── config.js
│   ├── endpoints-store.js
│   ├── peak.js
│   ├── holidays.js
│   ├── capture.js
│   └── logbuf.js
├── public/
│   └── admin.html          运行期静态页（服务运行时从磁盘读）
├── tests/
│   ├── unit/               8 个单元测试
│   ├── integration/        3 个集成测试（spawn 真实服务）
│   └── e2e/                Playwright e2e（内容不动）
├── tools/
│   └── mock-backend.js     测试/排障用 mock 上游
├── deploy/
│   └── impersonator.service
├── docs/
├── package.json            新增：private、type=commonjs、start/test/test:e2e 脚本
├── README.md / README.en.md
└── impersonator.env.example
```

### 移动清单（`git mv`）

| 目标 | 源 |
|---|---|
| `src/` | `impersonator.js` `converter.js` `admin.js` `config.js` `endpoints-store.js` `peak.js` `holidays.js` `capture.js` `logbuf.js` |
| `public/` | `admin.html` |
| `tests/unit/` | `test-converter.js` `test-peak.js` `test-admin.js` `test-reload.js` `test-endpoints-store.js` `test-logbuf.js` `test-capture.js` `test-holidays.js` |
| `tests/integration/` | `test-peak-integration.js` `test-admin-integration.js` `test-reload-integration.js` |
| `tools/` | `mock-backend.js` |
| `deploy/` | `impersonator.service` |

单元/集成的判据：**是否 spawn 真实服务**。集成测试需要改 spawn 的入口与 cwd，单元测试不碰 spawn，
该差异正好映射到目录边界。文件名保持 `test-*.js` 不变——Node 测试运行器的 `^test-.+` 命名约定
对 `tests/unit`、`tests/integration` 下的文件同样生效（目录名不是 `test`，走命名约定）。

### 引用修复清单

| # | 位置 | 现状 | 改为 |
|---|---|---|---|
| 1 | `src/*.js` 模块间 | `require('./peak')` 等 | **不变**（同在 `src/`） |
| 2 | `src/impersonator.js:155`、`:230` | `path.join(__dirname, 'admin.html')` | `path.join(__dirname, '..', 'public', 'admin.html')` |
| 3 | 8 个单元测试 | `require('./logbuf')` 等 | `require('../../src/logbuf')` 等 |
| 4 | `tests/unit/test-admin.js:351` | `path.join(__dirname, 'admin.html')` | `path.join(__dirname, '..', '..', 'public', 'admin.html')` |
| 5 | 3 个集成测试（多处 spawn） | `spawn('bun', ['impersonator.js'], { cwd: __dirname })` | 入口 `path.join(__dirname,'..','..','src','impersonator.js')`，cwd `path.join(__dirname,'..','..')` |
| 6 | `tests/integration/test-reload-integration.js:52` | `path.join(__dirname, 'admin.html')` | `path.join(__dirname,'..','..','public','admin.html')` |
| 7 | `tests/e2e/playwright.config.js` | `bun ../../mock-backend.js` | `bun ../../tools/mock-backend.js` |
| 8 | `tests/e2e/start-impersonator.js:62` | `spawn('bun', ['impersonator.js'], { cwd: '../../' })` | `spawn('bun', ['src/impersonator.js'], { cwd: '../../' })` |
| 9 | `deploy/impersonator.service` | `ExecStart=… /opt/impersonator/impersonator.js` | `ExecStart=… /opt/impersonator/src/impersonator.js` |
| 10 | `README.md` / `README.en.md` | 「文件说明」表按旧平铺列表 | 按新目录重写；「admin.html 需与 impersonator.js 一起部署」一句改为「需与 src/ 一并部署于 public/」 |
| 11 | 根 `package.json` | 不存在 | 新增：`{"name":"impersonator","private":true,"type":"commonjs","scripts":{"start":"bun src/impersonator.js","test":"node --test tests/unit tests/integration","test:e2e":"cd tests/e2e && npx playwright test"}}` |

`docs/plans/`、`docs/superpowers/{plans,specs}/` 下的历史计划与设计文档**不改**——它们记录的是当时
的路径事实，改写等于篡改历史。

## 部署影响

`/opt/impersonator` 从「平铺若干文件」变为「含 `src/` 与 `public/` 两个子目录」，`admin.html`
不再与主程序同级。systemd unit 的 `ExecStart` 相应改指 `src/impersonator.js`；README 中关于
`admin.html` 必须随主程序部署的提醒改为指向 `public/`。除此之外部署方式（unit + env 文件 +
`/usr/local/bin/bun`）不变。

## 执行顺序

用户指定：先移动、后修引用，中间提交。

1. `git mv` 全部文件 → 提交 `refactor!: 重组仓库目录结构`
   ——此提交后仓库**暂不可运行**（require 路径失效），是刻意留下的中间态，便于回溯。
2. 修复全部引用与文档 → 提交 `refactor: 修复目录重组后的引用路径`
3. 全量回归验证。

移动与修复分成两个原子提交：移动提交只含 rename，修复提交只含内容改动，便于日后 `git log --follow`
追溯单个文件的演化。

## 验证

- `node --test tests/unit`（8 文件）
- `node --test tests/integration`（3 文件，spawn 真实服务）
- `cd tests/e2e && npx playwright test`（Playwright 全量 spec）
- 手动 `bun src/impersonator.js` 起一次服务，确认 `/_admin` 页面可读（验证 `public/admin.html` 路径解析）
- `git status` 干净，无遗留未跟踪文件（根目录遗留的空 `test-results/` 一并加进 `.gitignore`）

## 遗留与后续（本次不做）

- 历史文档（`docs/plans/`、`docs/superpowers/`）中的旧路径记述保持原样
  - **口径订正(2026-12-11)**:这一条后来被部分推翻——旧路径记述不再是"保持原样"，
    而是**按图索骥会真的找不到文件**(plan 的 `Files:` 段落与 `Run:` 命令都是可直接执行的),
    属于实质障碍。故 2026-12-11 起按"订正 + 就地注明"处理(逐份 plan 的 `Files:` 路径、
    `Run:` 命令、悬空的 ledger 引用等均已订正,每处注明订正依据与对应提交)。
    订正的只是**路径与可执行命令**;任务描述等历史记述仍保持原样。
- 未新增 CI 配置、Lint、格式化规则
- `tests/e2e` 内部结构（specs/helpers/package.json）未调整
