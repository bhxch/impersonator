# 管理页 UX 全面修复：页面分离 + 评审 17 项发现闭环 — 设计文档

日期：2026-12-06
状态：已定稿（builder check 已回，四问落定并入 §5/§7/§9.5-9.8）
前置文档：`docs/superpowers/specs/2026-12-05-admin-console-design.md`（下称「原 spec」，其反目标与约束除本文明示修订者外全部继承）

## 1. 背景与动机

2026-12-06 对管理页做了一轮严格 UI 评审，得出 17 项发现，分四级：

- **P0（会丢数据）**：① 无 `beforeunload` 守卫，脏状态下关页/刷新静默丢失全部编辑；② 编辑模态遮罩点击直接 `closeEditor()` 无确认（`admin.html:2118`），正在填写的表单（含凭据明文）静默丢弃；③ 模态按钮「保存此端点/保存此映射/保存高峰设置」承诺「保存」实际只写内存工作副本，落盘需再点工具栏「保存」。
- **P1（页面对自己撒谎）**：④ 头部「只读」徽标在「sudoEnabled+fileAvailable 但未提权」状态下与事实相反（页面实际可编辑）；⑤ 保存成功零反馈（仅警告才有横幅）；⑥ Playground 与编辑态脱节（`fillEndpointSelect` 只在 `loadConfig` 调用，新增端点不进下拉框；重拉重置选中并藏结果区）；⑦ 会话过期体验不一致（config 401 平滑回登录卡，日志/抓包轮询 401 只留一行「请刷新页面」）。
- **P2（信息架构）**：⑧ 七区块单页堆叠无导航，最高频的日志沉底；⑨ h2 区块标题 14px 灰色与正文同级，层级塌陷；⑩ 表格 `white-space:nowrap` + 横滚使窄屏不可用，`bulk-bar` 固定高度与容器写死 `padding-bottom:110px` 在小屏相互遮挡。
- **P3（控件细节）**：⑪ ↑/↓ 按钮无 aria-label、触控目标 ~27px；⑫ 筛选只匹配 pattern/target_model 不含端点 path，无子串高亮；⑬ 日志区 12 个筛选复选框平铺、无文本搜索、时间戳无日期、340px 高度不可放大、偏好不持久化；⑭ 模态无 role=dialog/aria-modal/焦点陷阱/焦点归还；⑮ 抓包「展开」禁用无原因提示；⑯ 原生 `confirm()` ×4 与自定义模态混用，深色模式下遮罩/底栏阴影几乎不可见；⑰ 杂项：标题「配置查看」名不副实、登录无 429 处理、JSON 查看器 `true/false/null` 染 danger 红、首载前徽标闪默认「只读」。

结论：防泄漏做到了偏执级，防丢失为零；「查看器的壳装了编辑器的芯」。本设计闭环全部 17 项。

## 2. 目标 / 非目标 / 反目标

### 目标

- 三页分离：`/_admin`（配置）、`/_admin/log`（日志）、`/_admin/capture`（请求流），URL 可收藏、可独立刷新、轮询按页面天然隔离。
- 主页面聚焦为纯配置编辑器：顶栏（徽标 + 提权/抓包/Playground 三按钮 + 日志/请求流链接）、后端表、高峰面板、端点列表（含批量底栏）。
- P0 安全网闭环：beforeunload、模态关闭确认、文案诚实（「应用」≠「保存」）。
- P1 状态诚实闭环：徽标三态、保存成功反馈、Playground 模态化现拉现显、会话过期统一处理。
- P2/P3 全部落地（详见 §5）。

### 非目标

- 不改两段式保存架构（工作副本 → PUT 原子落盘 + 乐观锁），只改文案与反馈。
- 不改后端 API 语义（唯一例外：capture/stream 响应新增两个状态字段，见 §6）。
- 不引入任何 npm 依赖、构建链、框架、跨标签页同步机制（BroadcastChannel/WebSocket 等）。
- 不做映射/端点的拖拽排序与跨行移动（保持单步 ↑/↓）。（2026-12-07 翻转：应用户要求补
  拖拽排序——端点卡头部与映射行首列加拖拽手柄，鼠标即拖、触屏长按激活，↑/↓ 保留用于
  单步精调与读屏路径；零依赖纪律不变，纯 pointer events 实现，见 §5.9）
- 不做多主题切换（保持 `prefers-color-scheme` 自动）。

### 反目标（出现即算失败）

原 spec 全部反目标继承，另有：

- 任何页面路径的任何 DOM 写入使用 innerHTML（textContent 纪律）。
- 凭据明文出现在任何新模态的 label、日志、确认文案中。
- 抓包关闭态下服务端产生新的持续开销（stream 响应加字段是响应组装，非热路径，不违反原旁路纪律）。
- 日志/请求流页在无对应功能时仍起空转轮询（页面模式分派后只初始化本页功能）。

## 3. 约束（继承 + 修订）

继承原 spec §3 全部条款，其中一条明示修订：

- **修订**：「admin.html 单文件」→「admin.html 单文件多模式」：仍是一个物理文件、内联 JS/CSS、reload 整体重读（`refreshAdminHtml` 机制不动），但页面 JS 启动时按 `location.pathname` 分派三种页面模式（见 §5.1）。服务端为 `/_admin/log`、`/_admin/capture` 返回同一份 ADMIN_HTML。
- 纯 CommonJS、零 npm 依赖、无构建链；textContent 纪律；掩码不变式；`maskToken` 完整值不出服务端；配置快照模型；CSP `script-src 'unsafe-inline'` 不变。
- 现有 e2e 约 50 处选择器/文案断言依赖页面结构，本设计造成的断言变更属预期工作量（见 §7）。

## 4. 方案取舍

**IA 形态（已定：页面分离，即设计者方案）**：

- 方案 A（原壳加固：sticky 锚点导航 + 折叠）：改动最小，但日志仍是「页面里的一个盒子」，观测空间天花板低。
- 方案 B（配置/观测双 tab）：观测一等空间 + 按页轮询隔离，但同 URL 内状态互扰，e2e 回归面最宽。
- 方案 C（观测为主、配置抽屉）：翻转页面定位，除非值守场景否则过激。
- **页面分离（选定）**：以真 URL 分离实现 B 的收益（观测一等空间、轮询按页面隔离、可收藏直达），主页面区块锐减后连锚点导航都不再需要；改动面近 A。A 的锚点方案作废。

**多页面实现路径（已定：单文件多模式）**：

- 拆三个 HTML：每页小而聚焦，但共享 CSS/登录/徽标/提权模态要么复制三份（必然漂移），要么服务端运行时拼接（复杂度上升）。
- **单文件多模式（选定）**：零代码复制，改一处三页生效；代价是文件涨到 ~4500 行，可接受（现有区块注释密度高）。

**请求流页与抓包开关关系（已定：只读 + 引导）**：

- 开关（开启/停止/续期）只留主页面顶栏抓包模态一处入口；请求流页遇「抓包未开启」显示空态引导「去配置页开启」。
- 状态感知不靠跨页通知：**stream 响应新增 `enabled`/`expiresAt` 字段**，请求流页单接口轮询即知一切。主页面开启后，请求流页下个 tick（≤2s）自动切到实时流；停止/到期对称回空态。关闭态轮询只读一个状态位，符合旁路纪律。

## 5. 设计明细

### 5.1 页面架构与路由

- 服务端：`/_admin`、`/_admin/log`、`/_admin/capture` 三条路径均返回同一 ADMIN_HTML（现有 `/_admin` 处理逻辑扩展两分支；API 前缀 `/_admin/api/*` 不受影响）。
- 客户端：IIFE 内按 `pathname` 分派：
  - `initConfigPage()`：顶栏 + 后端 + 高峰 + 端点 + 批量底栏 + 三个动作模态；
  - `initLogPage()`：共享 boot（auth/徽标/ticker）+ 日志流；
  - `initCapturePage()`：共享 boot + 请求流（只读）。
- 共享模块（单文件内的公共函数区）：fetchJSON（含 403-sudo 弹提权模态挂钩）、登录卡、徽标三态渲染、提权模态、抓包模态（仅配置页挂入口）、确认模态、config 轮询辅助（`startConfigPoller`：boot 拉一次 + 慢频刷新，见 §5.7）、el/badge/setText/setClass 等工具、模态 a11y 基建（§5.4）。
- 各页 title：「Impersonator 控制台 · 配置 / 日志 / 请求流」。
- 主页面顶栏「日志」「请求流」为 `<a href>`，`target="_blank"` 新标签打开（观测与编辑并排场景）。

### 5.2 配置主页

- 顶栏：标题 + 徽标（三态，见 §5.3）+ 三按钮「提权」「抓包」「Playground」（各开对应模态）+ 链接「日志」「请求流」。sudo 未启用时「提权」按钮隐藏；capture 不可用时「抓包」按钮隐藏。抓包运行中时顶栏徽标区显示「抓包中·剩余 mm:ss」倒计时（沿用现逻辑），点击「抓包」按钮重开模态可续期/停止。
- 抓包模态：时长输入 + 开启/续期/立即停止 + 状态行（现 sudo-card 的 capture-wrap 内容整体迁入）。
- Playground 模态：端点下拉 + 模型输入 + 解析 + 结果区（现区块内容整体迁入）。每次打开模态时以**服务端已保存配置**（serverEndpoints）重建端点选项；resolve 现发现显。模态关闭即弃，不再有「结果区被重拉藏掉」问题（发现⑥随模态化消解）。
- 提权模态：现 sudo-form 迁入模态；403 自动弹提权模态的全局挂钩（fetchJSON）保持，改为弹模态并聚焦。
- 区块顺序：后端 → 高峰时段 → 端点。区块标题 h2 层级增强（16px、前景色、去弱化 letter-spacing），配折叠交互可选（builder 裁量，主页面已短，非必须）。
- 端点卡片保持现结构（head/badges/inbound/mappings），改进见 §5.3-§5.5。

### 5.3 编辑安全网（P0）与状态诚实（P1）

- **beforeunload（发现①）**：配置页守卫条件为 `isDirty() || 编辑模态打开且表单偏离初始快照`（快照复用下条模态关闭确认的初始快照机制）——补上「工作副本未脏但模态里正输入凭据明文时刷新/关页」的同类洞（builder check 问题 2 落定）。实现：`event.preventDefault()` + `event.returnValue=''`；条件不满足即移除守卫。日志/请求流页无编辑态，不挂。
- **模态关闭确认（发现②）**：每个编辑模态打开时记录表单初始快照（打开时刻各控件的值序列化）；遮罩点击与 Esc 走同一关闭路径，当前值与快照不一致 → 复用确认模态（§5.5）「放弃未保存的修改？」；一致则直接关。「应用」按钮照常直关。
- **文案诚实（发现③）**：模态确认按钮改「应用」（端点/映射/高峰通用）；模态底部加一行 ctrl-note：「应用仅写入工作副本，需点工具栏『保存』才写入磁盘」。
- **徽标三态（发现④）**：
  - `sudoEnabled && endpointsFileAvailable && 未提权` → 「可编辑·未提权」（badge-warn）；
  - 已提权 → 「已提权·剩余 mm:ss」（badge-ok）；
  - 其余（sudo 未启用 / 文件不可用）→ 「只读」（badge-accent）。
  语义拆分：徽标只描述**页面可编辑性 + 提权余量**，不再用「只读」覆盖「可编辑未提权」态。徽标只出现在需要它的页面：配置页（三态）与请求流页（只读/已提权，sudo 状态经 config 轮询获得，见 §5.7）；**日志页不显示 sudo 徽标**——该页无任何 sudo 门禁功能，显示反成噪音（builder check 问题 1 落定）。
- **保存成功反馈（发现⑤）**：保存 200 后工具栏出现一次性成功行「已保存 HH:MM:SS」（ok 色），下次任何编辑（dirty 翻真）或重拉后清除；有遮蔽警告时仍按现逻辑显示警告横幅（两者可并存，警告优先展示位）。
- **会话过期统一（发现⑦）**：日志页/请求流页遇任何接口 401 → 停轮询并显示共享登录卡；登录成功后原地重启本页轮询与渲染，不再要求手动刷新。配置页现行为保持。
- **登录 429（发现⑰ 部分）**：登录与提权同款处理 429（展示 retryAfter 倒计时文案）。builder 核实服务端 login 是否有 429 语义：有则接，无则登录分支不新增（以服务端为准，不臆造）。

### 5.4 模态基建与 a11y（发现⑭⑯）

共享 `openModal/closeModal` 层，所有模态（编辑、提权、抓包、Playground、确认）统一：

- `role="dialog"` + `aria-modal="true"` + `aria-labelledby` 指向标题；
- 焦点陷阱（Tab 循环于模态内）、打开时初始聚焦（沿用各编辑器现 focus 目标）、关闭后焦点归还触发元素；
- Esc 关闭（编辑模态走 §5.3 快照确认；纯展示/操作模态直接关）；
- 遮罩颜色改 CSS 变量（亮色 `rgba(0,0,0,.45)` / 暗色 `rgba(0,0,0,.65)`），`bulk-bar` 阴影同理按主题取值（发现⑯ 深色不可见部分）。

**原生 confirm 替换（发现⑯）**：全页共 **6 处**清零（builder check 问题 4 落定，逐一列举）：删端点（:1396）、删映射（:1412）、凭据三态切换（:1537）、「正则无效仍要应用」（:1837）、「放弃全部未保存更改」（:1992）、批量替换确认（:2149）。共享 `confirmDialog({title, body, tone})` 返回 Promise<boolean>，两形态：`tone: 'danger'`（红主按钮——删除、批量替换）与 `tone: 'warning'`（中性主按钮——带错前进 :1837、放弃更改 :1992）；beforeunload 与 esc/遮罩确认亦复用同一模态。

### 5.5 端点区细节（P3）

- **↑/↓（发现⑪）**：全部箭头按钮加 `aria-label`（「上移该端点」「下移该映射」等）；`.btn-sm` 触控目标最小高 ~32px（padding 调整）。
- **筛选（发现⑫）**：filterText 匹配范围扩为 path + pattern + target_model。path 命中 → 整卡显示（行不高亮）；pattern/model 命中 → 卡显示 + 行底色（现行为）。命中计数文案含三种命中口径；placeholder 更新为「筛选 path / pattern / target_model…」。子串级 `<mark>` 高亮为可选项（builder 裁量；实现须 textContent 安全：可用文本节点 splitText + span 包装）。**「全选匹配项」语义（builder check 问题 3 落定）**：选中集恒等于「行级高亮命中集」（pattern/target_model 匹配），path 命中只影响卡片可见性、不扩大选中集——守住「所见选中即所高亮」的不变式，避免 path 筛选下整卡行被静默卷入批量替换；「全选某端点全部映射」走既有的表头全选框。
- **bulk-bar 遮挡（发现⑩ 部分）**：容器底部 padding 改为随 bulk-bar 实际高度自适应（ResizeObserver 或等效），验收标准：375px 宽视口下滚动到底时最后一张卡片完整可见。
- **表格 nowrap（发现⑩ 部分）**：pattern/target_model 列允许换行（`white-space:normal` + `word-break:break-all`），操作列与状态列保持 nowrap；表格在窄屏不再横向溢出（table-wrap 横滚保留为兜底）。

### 5.9 端点折叠 / 拖拽排序 / 重载配置（2026-12-07 追加）

- **端点卡片折叠**：读/编辑模式卡片头部加 chevron 折叠钮（aria-expanded），badges/inbound/
  mappings 收入 body 容器就地显隐；折叠记忆按 path 存 localStorage（`impersonator.epCollapsed`），
  筛选激活时一律展开（筛选命中语义优先于折叠记忆，避免「计数对但看不见行」）。
- **拖拽排序**：端点卡头部与映射行首列加 `⠿` 手柄，pointer events 统一鼠标（按下即拖）与
  触屏/手写笔（长按 250ms 激活；激活前位移 >10px 视为滚动手势放行浏览器；handle
  `touch-action:none`）；激活后 move/up 挂 document（setPointerCapture 对合成指针/部分
  触控栈不可靠），实时移动 DOM 所见即所得，松手按 DOM 序重排 working 三平行数组/映射
  并重映射选中键——顺序写入既有 PUT 全量保存链，无新持久化语义。拖回原位不标脏；
  筛选激活时手柄禁用（隐藏卡片使 DOM 序≠数据序）；pointercancel 按数据重绘恢复。
  拖拽期间无全量重建风险：renderEndpoints 仅在结构操作/筛选输入/门控翻转时调用。
- **重载配置**：工具栏新增「重载配置」按钮 → `POST /_admin/api/endpoints/reload`（sudo
  门控对齐 PUT）：仅重读 ENDPOINTS_FILE 并热重载，**env 层维持最后成功合并的认知**
  （systemd 等托管启动下进程 env 已固化，重读 env 文件层无意义也易因 env 层偶发问题
  中止 JSON 生效）——agent/脚本改配置 JSON 后免 SIGHUP。重载前全量校验（文件→JSON
  语法→buildConfig 规则，与保存链同源），失败保旧并 500 透传首个具体错误；dirty 时
  前端先确认丢弃工作副本。env 基线：lastMergedEnv（启动/完整合并成功时刷新；ENV_FILE
  全不可读的降级态不记录，防基线回落裸进程 env 丢文件层配置）。

### 5.6 日志页（`/_admin/log`）

- 布局：100vh——共享顶栏 + 筛选行 + 日志流占剩余全部高度（`flex` 布局），彻底告别 340px 盒子（发现⑧⑬）。
- 筛选行重组：级别组（info/warn/error）+ 类型组（9 项）保留复选框但紧凑排布，各组尾部「全选/全不选」切换；新增**消息文本搜索框**（前端子串过滤，并入 `passesFilter`）；自动滚底/暂停/清屏保持现行为。
- 时间戳（发现⑬）：日志行显示「MM-DD HH:MM:SS」，跨天不再歧义。
- 偏好持久化（发现⑬）：级别/类型勾选、搜索词、自动滚底存 localStorage（key 前缀 `impersonator.log.*`），加载时恢复。
- 空态文案三种区分（清屏/无日志/无匹配）沿用现逻辑。

### 5.7 请求流页（`/_admin/capture`）

- 只读观测页：共享顶栏（含 sudo 徽标与「抓包中·剩余 mm:ss」状态行）+ 活跃连接数 + 流列表。
- **状态来源（builder check 问题 1 落定）**：请求流页 = 共享 boot 拉一次 `config`（auth/徽标/`capture.available` 一次到位）+ 慢频 config 轮询（5s，走共享 `startConfigPoller`；提权模态成功后立即重拉一次，与现 doSudo 行为同款）+ stream 轮询（`enabled`/`expiresAt` 实时）。徽标陈旧上限 5s，不引入跨标签页同步机制；关闭态下 stream 轮询只读一个状态位，config 轮询为轻量 JSON GET，均不违反旁路纪律。
- 空态两种（以 config 的 `capture.available` 区分，避免死胡同引导）：`available === false` → 「服务端未配置 CAPTURE_DIR，无法开启抓包」（无链接，配置页此时本就隐藏抓包按钮）；`available === true && !enabled` → 「抓包未开启——到配置页顶栏『抓包』开启」（附配置页链接）。两态下均保持轮询等开启。
- detail 403 → 弹提权模态（共享）；401 → 登录卡（§5.3）。
- 「展开」按钮禁用时 `title="需提权后查看完整报文"`（发现⑮），页面未提权时状态行给出同款说明。
- 其余（虚拟滚动 JSON 查看器、下载出口、纪元重置、LRU 详情缓存）全部沿用现实现，仅迁移宿主页面。
- JSON 查看器配色微调（发现⑰）：`jv-lit`（true/false/null）从 danger 红改为 muted 灰，消除错误暗示；数字 amber、键 accent、串 ok 色不变。

### 5.8 杂项收尾

- `<title>` 与 h1 改「Impersonator 控制台」（发现⑰）。
- 首载闪烁（发现⑰）：徽标初始渲染「…」或 hidden，首个 config 响应后再定文案。
- 日志/请求流从配置页移除后，配置页不再起 logPoller/capPoller（原 `ensureLogPoller`/`ensureCapPoller` 调用点随页面分派迁移）。

## 6. 新增路由与 API 字段汇总

- 路由：`GET /_admin/log`、`GET /_admin/capture` → 返回 ADMIN_HTML（与 `/_admin` 同体）。
- `GET /_admin/api/capture/stream` 响应体新增：`enabled: boolean`、`expiresAt: number`（毫秒；关闭态 0，与 impersonator.js 实现一致）。旧字段不动，config 接口不变。

## 7. 测试影响与计划

- `tests/e2e/specs/admin-console.spec.js`：
  - 徽标断言改三态文案（「只读」→ 按状态）；
  - 提权流程改走顶栏按钮 + 提权模态；
  - Playground 断言迁移至模态内选择器；
  - 日志/请求流相关断言拆出。
- 新增 `admin-log.spec.js`、`admin-capture.spec.js`：各自先导航至对应路径（登录态共享）；覆盖：空态引导、stream enabled 字段驱动显隐、401 回登录卡、文本搜索过滤。
- 新增用例（配置页）：遮罩/Esc dirty 确认、beforeunload 两条件（工作副本脏；模态开着有输入）、徽标三态矩阵、保存成功反馈行、path 筛选命中整卡且「全选匹配项」不卷入 path 命中卡片的未高亮行。
- 新增用例（请求流页）：空态两分支（未配置 CAPTURE_DIR / 未开启）、config 轮询驱动 sudo 徽标与状态行翻转、401 回登录卡。
- `peak-gating.spec.js`：builder 核实其是否触达 Playground/日志区块，触达则随迁移更新。
- 单测：stream 响应整形新增字段的白名单测试；`buildPeakBindings` 等不变。

## 8. 留给实现者的决策（**已于实现时定稿**，2026-12-11 逐条回填）

> 口径订正：本节原文是"留给实现者的决策"，实现已全部落地并定了具体做法。逐条回填如下，
> 以免后续读者把"待决"误读成"还没定"。

- 模态 dirty 快照的具体实现 → **打开时序列化**（`public/admin.html` 的 `formSnapshot`）。
- 确认模态与编辑模态叠加时的 z-index 与焦点层次 → 确认模态 `z-index: 50`，与编辑模态同层堆叠，
  焦点走统一的模态基建（`openModal`/`closeModal`/`confirmDialog`）。
- h2 折叠是否做（主页面已短，倾向不做）→ **已决：不做**（实现里 `h2` 只做字号与层级处理，
  没有折叠交互）。
- 子串 `<mark>` 高亮是否做 → **已决：不做**。筛选只影响**卡片可见性与命中计数**
  （`rowMatches`/`cardMatches`），命中行以底色标注，不做文本级 `<mark>` 高亮；
  实现里全文无 `<mark>` 元素。理由：外部可控字符串要走 `textContent` 安全路径，
  拆文本节点包 span 会引入一处需要额外防 XSS 的写法，而收益只是"更醒目"。
- bulk-bar 自适应避让的具体技术选型 → **ResizeObserver**（单例，创建后复用，监听栏高变化实时重算）。
- 日志页筛选「全选/全不选」的交互形态 → **组尾小按钮**（`#log-lvl-all` / `#log-type-all`，双态切换）。
- localStorage key 具体命名与容错 → `impersonator.theme`；隐私模式禁用 localStorage 时静默降级
  （try/catch 包住读写）。
- e2e 断言的具体改写与新增用例的边界 → 见 `tests/e2e/specs/admin-console.spec.js` 与
  `tests/e2e/specs/admin-reorder.spec.js`（实跑全量 `npx playwright test` 覆盖）。

## 9. 拍板记录（2026-12-06 对话定案）

1. **页面分离**（设计者方案）：主页面纯配置 + 顶栏三按钮模态化（提权/抓包/Playground）+ 日志与请求流独立页面，替代评审建议的 sticky 锚点方案（锚点随主页面变短而失去必要性）。
2. **单文件多模式**：不拆 HTML 文件，客户端按 pathname 分派；服务端加两条路由返回同一文件。
3. **请求流页只读**：抓包开关单一入口留主页面；状态感知经 stream 响应新增 `enabled`/`expiresAt` 字段实现，不做跨标签页同步机制；关闭态空页引导「去配置页开启」。
4. 徽标三态、两段式保存文案修正、原生 confirm 清零、模态 a11y 基建、日志页全高 + 文本搜索 + 偏好持久化——按 §5 各条执行。

### builder check 回填（2026-12-06，助手在职权内落定，设计者可复核推翻）

5. 观测页状态来源：请求流页 config boot + 5s 慢轮询 + 提权成功即重拉；stream 字段清单不变（仅 `enabled`/`expiresAt`）；日志页去 sudo 徽标；空态按 `capture.available` 分两支避免死胡同。
6. beforeunload 守卫条件扩展：工作副本脏 **或** 编辑模态开着且有输入，两者其一即拦。
7. 「全选匹配项」选中集恒等行级高亮命中集，path 命中仅影响可见性；整卡全选走表头框。
8. 原生 confirm 清零口径修正：实为 6 处（评审原列 4 处漏了 ：1837 正则带错前进与 ：1992 放弃更改）；confirmDialog 增 `tone: 'warning'` 形态。
