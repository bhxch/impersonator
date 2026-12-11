# 管理控制台：sudo 写入 / 滚动日志 / 可选抓包 — 设计文档

日期：2026-12-05
状态：待评审
前置：2026-12-04-hot-reload-design.md（配置热重载，已落地）

## 1. 背景与动机

`/_admin` 页面目前完全只读（登录、脱敏看配置、Playground 试解析）。运维者（单人）
每次调整模型映射都要 SSH 改 env 文件再 `systemctl reload`。本次改造目标：

1. **sudo 模式**：网页上直接增/改/删端点与映射，支持按当前映射名搜索多选后批量调整
   （典型场景：上游模型换代改名，如 `glm-5.3-flash` → `glm-5.4-flash`，需要把散布在
   多个端点里的旧名一次性替换），保存后自动 reload，任一步失败旧配置原样保留。
2. **滚动日志页**：网页上实时滚动查看服务日志（当前只进 journald，远程看不到）。
3. **可选抓包**：开启后成对落盘"收到的请求报文 + 后端返回的报文"，用于排查映射/
   协议转换问题。默认关闭。

## 2. 目标 / 非目标 / 反目标

### 目标
- 端点级与映射级的完整增删改（含端点排序、映射排序——两者都是顺序敏感的）。
- 多选 + 批量操作：改 target_backend、改 target_model、文本替换（作用于 pattern
  和/或 target_model），支持按名称筛选后全选。
- 保存 = 校验 → 原子写映射文件 → 进程内 reload → 结果回显；任一步失败旧配置原样保留。
- 日志双页:条目流(预解析高亮 + 级别/类型筛选)与请求流视图(活跃连接数 + 请求→响应
  报文对,数据来自抓包内存缓冲,抓包开启后出现)。
- 抓包:目录由 env 配置(自动创建 + 尾段探测,见 5.6),网页 sudo 区随时开/关(运行时
  即时生效);压缩滚动落盘(按天 + size 序号)+ 内存环形缓冲供网页实时查看请求对(须 sudo)。

### 非目标
- BACKENDS 及其 apiKey 不进网页写路径（秘密只住 env）。
- 抓包目录路径不进网页(由 env 配置,网页只开关);不做按端点的抓包开关。(网页浏览
  抓包内容原为反目标,三轮修订反转:门禁定为 admin 会话 + sudo,见 5.6/7/8。)
- 日志不做持久化（journald 仍是完整归档）；不做 WebSocket 推送（轮询够用）。
- 不做多人/角色体系（单 sudo 口令）。
- 不改变现有代理转发、协议转换、reload 的任何行为。

### 反目标（出现即算失败）
- 写路径破坏"校验失败/写失败 → 保留旧配置"的语义。
- backends apiKey、ADMIN_PASSWORD/SUDO_PASSWORD 经网页明文回显，或进入日志/抓包
  产物（完整值不出服务端的不变式不变）。
  注：inboundBearer/inboundApiKey 允许明文落在 endpoints.json——这与 env.example
  既有的"端点拆可写文件"示例（inboundBearer 本就住那里）一致；但它们不得回显到
  API 响应、不得进日志/抓包文件。
- 抓包在代理热路径上同步写盘，拖慢转发。
- 日志/抓包旁路反压或阻塞主流程：tee 停读、写盘队列无界堆积、旁路路径出现同步 IO
  或把背压传导回转发链路。旁路纪律：热路径上只做 O(1) 内存操作；旁路消费不过来时
  丢弃数据（日志丢旧、抓包丢新），绝不阻塞、绝不反压——旁路自身有界与不反压主流程
  是同一条纪律的两半。
- 抓包关闭时产生任何可测量的 CPU/内存开销：**未配置 CAPTURE_DIR** 时，代理的 CPU/内存
   占用必须与引入抓包前基本一致——零钩子、零分支、无常驻结构、无后台定时器；已配置
   但开关关闭时，允许每请求一次 O(1) 布尔判断（启停即时生效的必要代价），此外不得有
   任何其他开销。
- 抓包开启但无人查看时产生落盘以外的持续消耗：此状态下允许的开销仅"tee → 组装 →
   掩码 → 压缩落盘"一条异步旁路链；内存请求对缓冲零填充（惰性），轮询/详情接口
   无人请求即零，前端处理（高亮/虚拟滚动/pretty-print）仅由浏览行为触发。
- 前端用 innerHTML 渲染 pattern 等外部可控字符串（现有 XSS 规则：一律 textContent）。

## 3. 约束（来自现状，实现时不可违背）

- 纯 CommonJS、零 npm 依赖、无构建链；Bun 运行（`impersonator.service:15`），
  测试用 `node --test`（integration 用例 spawn 真实服务，需 bun）。
- 不引入 TypeScript 构建链与 npm devDependency:新模块接口用 JSDoc 类型注解,Bun
  直跑 CommonJS 不变;模块边界稳定后如需 TS,Bun 可直跑 .ts,迁移成本低——是否走
  的评估见第 13 节(tsgo --checkJs 可选作 lint 级检查,不进运行链)。
- `admin.html` 单文件、内联 JS/CSS，CSP `script-src 'unsafe-inline'`（impersonator.js:195）；
  reload 时整个重读（refreshAdminHtml，impersonator.js:43-49），UI 改动随 reload 生效。
- 配置快照模型：请求级 `const cfg = config`（impersonator.js:273），reload 整体替换。
  所有新配置字段走同一快照模式。
- `parseEnvFile` 引号值"字面量原样、无任何转义"（config.js:41-55）——JSON 直接写进
  env 值会破坏文件（JSON 自带双引号，正则可能含单引号/`#`/换行）。
- 敏感 key 只允许出现在 ENV_FILE 第一个文件（config.js:7,74-88）。
- `maskToken` 不变式：完整秘密值绝不回传浏览器（admin.js:24-38,128-152）。
- 映射解析是顺序首中（admin.js:99-105）；端点匹配也是顺序首中（impersonator.js:315-325）。
- reload 语义：任一 env 文件读取失败且还有可读文件 → 中止保留旧配置（impersonator.js:54-57）；
  buildConfig 抛错 → 保留旧配置（impersonator.js:68-72）。

## 4. 方案取舍

### 4.1 网页改动的落盘位置（已定：B，独立 JSON 文件）
- **A. 写回 env 文件**：first-wins 定位属主文件后行级重写。保持单一事实源，但要处理
  env 引号转义（见约束：无转义机制，正则含引号即写坏），且服务用户需要 env 写权限。
- **B. 独立映射文件（选定）**：新 env `ENDPOINTS_FILE` 指向一个裸 JSON 文件，内容就是
  现在 `ENDPOINTS` 的数组本身。网页只写这个文件；reload 时读取并覆盖 env 里的
  `ENDPOINTS`。无转义问题、diff 友好、与 env.example 里已有的"端点拆可写文件"方向
  （impersonator.env.example:182-197）一致。代价：配置分两处（env 管后端/密钥，文件管
  端点），首次启用要做一次迁移（把 ENDPOINTS 数组搬进文件）。
- 子决策：文件是**裸 JSON**（数组本身），不是 env 风格的 `ENDPOINTS='[...]'` 文件——
  理由同上，绕开 env 转义雷区。

### 4.2 sudo 口令（已定：独立 `SUDO_PASSWORD`）
- 复用 ADMIN_PASSWORD 被否：查看与写入应可独立轮换，写权限单独一把钥匙。
- `SUDO_PASSWORD` 未设置 → 所有写接口 403，sudo 模式整体关闭（页面上也不出现编辑入口）。

### 4.3 写范围（已定：连端点一起管）
- 端点本身的增删改（path、protocol、stripPathPrefix、responseModel、maxRetryAfter、
  default_backend、inbound 凭据的设/清）全部纳入；BACKENDS 仍只读展示。
- 映射必须挂在端点上，新增客户端接入路径 = 新增端点，不开放端点管理则需求自相矛盾。

### 4.4 日志来源（已定：进程内环形缓冲）
- 读 journald（child_process journalctl）被否：与 systemd 耦合、需要额外权限、
  输出解析脆弱。进程内 monkey-patch `console.log/warn/error` 双写环形缓冲，
  零侵入覆盖所有现有日志点。

### 4.5 抓包启停方式（已定：网页运行时开关）
- 仅 env（`CAPTURE_DIR` 设置即抓）被否：抓包是排障用的间歇动作，要求随时开/关而不
  动配置、不重启。落盘目录仍由 env 固定（网页不指定路径，避免路径注入面），启停
  为 sudo 区的运行时开关；重启后默认关闭。

## 5. 设计明细

### 5.1 ENDPOINTS_FILE 分层

- 新 env `ENDPOINTS_FILE`（**加入 SENSITIVE_KEYS**，限第一文件）：映射文件绝对路径。
- 读取点：与 `readEnvFiles` 并列新增 `readEndpointsFile()`（impersonator.js），启动与
  每次 reload 都重读。语义：
  - `ENDPOINTS_FILE` 未设置 → 行为与现状完全一致（env `ENDPOINTS` 生效）。
  - 设置（文件必须存在、可读、JSON 合法，任一不满足即配置失败：启动即退出，
    reload 保留旧配置并报错，与 env 文件失败语义完全对齐）→ 文件内容作为
    `ENDPOINTS` 的值参与 buildConfig（覆盖 env 层）。不做"文件缺失回退 env
    ENDPOINTS"的降级：静默回退到可能过时的 env 值比显式失败更危险；误删/移走
    文件时 reload 失败保旧，代理不中断，但错误立刻可见。
  - 若 env 里同时还有 `ENDPOINTS` → 启动/reload 时 console.warn 提示被文件覆盖，
    并提示迁移完成后应从 env 删除 ENDPOINTS 行，消除双处维护与长期 warn。
  - 迁移顺序固定：先建 endpoints.json（内容 = 现 env ENDPOINTS 数组）→ 配
    ENDPOINTS_FILE → reload；"先配键后建文件"不再可用（文件缺失即失败）。
- 实现上不改 `buildConfig` 签名：impersonator.js 在合并后的 env 对象上直接赋值
  `mergedEnv.ENDPOINTS = 文件内容字符串` 再进 buildConfig。
- 手工编辑 endpoints.json + `systemctl reload` 依然有效（reload 每次重读文件）；
  网页保存与手工编辑共用同一条读路径，不出现两套事实源。
- endpoints.json 属主/权限：写盘显式 **0660**、root 属主（unit 现以 root 运行；不得依赖
   umask，见 5.3 步骤 3）；内含端点入站凭据，不得放宽为**全员可读**（0660 = 属主+属组，
   其他用户无任何权限；不涉及 0664/0644 那种"全员可读"）。
   - 口径订正（2026-12-11）：本文原写 0600，实现 `e8a7e80` 已改为 0660 并显式
     `chmodSync`（writeFileSync 的 mode 受 umask 掩蔽，systemd 默认 022 会抹掉组写位）。
     改的理由是**部署形态**：ENDPOINTS_FILE 放在组共享目录（share-proxy-worker 组），
     0600 会在每次网页保存后抹掉组访问权，组内其他进程读不到配置。README、
     impersonator.env.example 与测试断言均已按 0660 同步。

### 5.2 sudo 会话

- `POST /_admin/api/sudo`，body `{password}`：
  - 未配置 `SUDO_PASSWORD` → 403 `{error:'sudo 模式未启用'}`。
  - 校验方式与登录一致：sha256 + timingSafeEqual（impersonator.js:217-222）；
    失败复用同一套 IP 限流（LOGIN_MAX_FAILS/锁定，impersonator.js:140-173），
    sudo 失败与登录失败共享计数。
  - 成功 → 签发独立 sudo JWT（HS256，payload `{iat, exp, sudo:true}`，TTL 固定
    15 分钟），HMAC key 从 `impersonator-sudo:<SUDO_PASSWORD>` 派生（与
    admin.js:56-57 的派生方式同构）。cookie 名 `admin_sudo`，HttpOnly、
    `Path=/_admin`、SameSite=Lax、Max-Age=900、Secure 跟随 `ADMIN_COOKIE_SECURE`。
  - 换 `SUDO_PASSWORD` 后旧 sudo cookie 全部自然失效（key 随口令派生）。
- 状态形状：`POST /_admin/api/sudo` 成功返回 `{ok:true, expiresAt:<epoch 秒>}`；
  `GET /_admin/api/config` 的 `admin` 对象为 `{sudoEnabled, sudoActive, sudoExpiresAt,
  endpointsFileAvailable}`——sudoActive 为布尔，UI 倒计时由 sudoExpiresAt 推算。
- 写接口（5.3 端点保存、5.6 抓包开关）的鉴权链：先 `checkAdminAuth`（现状，401）→ 再验 sudo cookie
  （无/过期/未启用分别 403，error 区分文案）。open 模式（无 ADMIN_PASSWORD）下
  写接口依然被 sudo 口令挡住——写权限永远有且只有一把钥匙。

### 5.3 写接口与保存流程

单一写接口，整体状态替换（客户端在内存里改完整个 endpoints 数组后一次提交）：

- `PUT /_admin/api/endpoints`，body `{rev, endpoints: [...]}`（数组结构与 `ENDPOINTS`
  一致；端点对象可带 `matchPath` = 该端点对应的原 path，仅服务端合并凭据现值用，
  见下；另加秘密字段语义与乐观锁）。
- 前置条件：`ENDPOINTS_FILE` 未配置 → 直接 403（文案指明"需先在 env 配置
  ENDPOINTS_FILE"），绝不自动选路径写盘；UI 编辑入口按
  `sudoEnabled && endpointsFileAvailable` 显隐，避免"已提权但保存必失败"的界面态。
  `endpointsFileAvailable` 即"ENDPOINTS_FILE 已配置"（文件必须存在的语义下，运行中
  的服务文件必曾读取成功；两次 reload 之间文件被删/损坏属边缘——保存自愈：提交数组
  原子覆盖写，reload 即恢复正常，见步骤 1）。
- **乐观锁**：`GET /_admin/api/config` 返回 `rev`（不透明字符串，格式
  `<启动时刻 epoch>-<成功 reload 计数>`，每次成功 reload 计数自增）；PUT 带 `rev`，
  与服务端当前值不符 → 409 `{error, rev}`，前端提示刷新后重试——防止两个标签页/
  两次编辑互相静默覆盖。rev 携带启动时刻，进程重启后必变：旧标签页提交得到 409
  并刷新，不会误匹配新进程。
- **秘密字段语义（inboundBearer / inboundApiKey）**：
  - 字段**缺席** = 保持现值不变；
  - 字段为 `null` = 清除；
  - 字段为字符串 = 设置新值。
  脱敏值（`****abcd` 形态）绝不从客户端回传——编辑表单对已配置的凭据只显示
  "已配置（尾 4 位）"，提供 [保持不变 | 清除 | 输入新值] 三态。服务端合并逻辑：
  每个提交端点按 `matchPath`（缺省 = 自身 path）在当前配置中定位现端点，取其凭据
  现值，按上述语义覆盖后一起校验、写盘——有了 matchPath，"改端点 path"不再误触
  "按新 path 找不到现端点 → 凭据静默清空"；匹配不到现端点的提交端点视为新增，
  凭据为空。追加防线：提交值若匹配掩码形态（前端的脱敏展示值被原样回传），
  400 拒绝。
- 保存流程（顺序固定）：
  1. 读当前 env 层 → 构造候选 merged env，`ENDPOINTS` = 提交数组 JSON.stringify 的
     结果。env 层读取失败（文件不可读/解析失败）→ 直接 500 拒绝保存、不写盘：此状态
     下随后的 reload 亦必中止，提前拒绝避免"文件已写盘但配置未生效"的磁盘/内存
     不一致。**现有 endpoints.json 不读**：候选 ENDPOINTS 完全来自提交数组，现文件
     内容不进候选；文件损坏/被删时保存照常执行（原子覆盖写新文件，reload 读新文件
     必成功）——自愈，不需要回 SSH。
  2. `buildConfig(候选)` 全量校验（坏正则、坏后端引用在此被拒）。buildConfig 会
     改写入参（预编译 regex、填默认值），因此校验对象是"将要写盘的那个字符串"
     现场重新 parse 出的副本，写盘的是提交原文，不受变异污染。
  3. 校验通过 → 写盘前按字段白名单重构对象（端点：path/protocol/stripPathPrefix/
     responseModel/maxRetryAfter/default_backend/inboundBearer/inboundApiKey/mappings；
     映射：pattern/target_backend/target_model），剥离 matchPath 等传输期字段，杜绝
     客户端夹带杂字段沉淀进文件；同目录 tmp 文件显式 0660（见上文权限口径订正）+ `fs.renameSync`
     原子替换 endpoints.json（文件含明文入站凭据，不得依赖 umask）。
  4. 调用进程内 `reloadConfig()`（重读全部来源，含刚写好的文件；成功即生效并
     打出现有审计日志：端点变更/鉴权变更，impersonator.js:77-90），失败则旧配置
     仍在（理论上到不了：候选在步骤 2 已通过；若真发生，500 + 错误日志）。
  5. 响应 `{ok:true}`；前端随后重新 GET config 重渲染（服务端配置是唯一真相）。
- 网页保存额外的路径检查（buildConfig 不加，手工 env 行为不变）：端点 path 完全
  重复 → 400 拒绝（首中语义下后者永远不匹配，必为错误）；path 前缀重叠（如已有
  /glm 又新增 /glm/v2）→ 放行但响应带 `warnings`，UI 明示遮蔽风险。
- 校验失败 → 400 `{error: buildConfig 的错误消息}`，不写盘、不 reload、配置不动。
- 并发保存：进程内 promise 链把"读-校验-写-reload"串行化；rev 校验放在**串行段执行
   时**重查——先到者已完成 reload、rev 已自增，后到者 409 提示刷新重试。入队口校验
   会让两个同持旧 rev 的提交先后落盘，恰好重新打开乐观锁要堵的"双标签页静默覆盖"，
   故必须在执行段重查。
- 保存成功额外打一条审计日志：`配置已通过管理页面更新（sudo 会话）`。
- 请求体大小沿用 readBody 上限（本次由 10MB 提至 100MB，见第 16 节）。

### 5.4 批量操作语义

- **筛选**：输入子串（大小写不敏感的普通文本匹配，非正则），匹配对象为每条映射的
  `pattern` 与 `target_model` 文本；命中的行高亮，"全选匹配项"一键勾选全部命中行
  （跨所有端点）。
- **批量改 target_model**：选中行统一设置（输入留空 = 清除，即"保留原名"）。
- **批量改 target_backend**：选中行统一设置，取值来自 BACKENDS 现有 id 下拉。
- **批量文本替换**：查找串 + 替换串 + 作用域勾选（pattern / target_model，可同时），
  字面量全量替换（split/join，非正则，避免转义歧义）；执行前 UI 显示"将影响 N 处"。
- 所有批量操作只改客户端内存副本，点"保存"才生效。

### 5.5 滚动日志

- 新模块（建议 `logbuf.js`）：启动时 monkey-patch `console.log/warn/error`，
  原行为不变（透传 util.format 后调用原函数），同时 push
  `{seq, t(ISO), level(info/warn/error), msg}` 进环形数组。
  容量 env `LOG_BUFFER_SIZE`，默认 1000，钳制到 [100, 100000]（钳制在 buildConfig
  内执行，配置快照为权威，logbuf 只读 cfg）。
- `GET /_admin/api/logs?since=<seq>`（仅需 admin 会话）：返回
  `{entries: [...seq > since 的条目, 单次最多 500], lastSeq}`；不传 since 返回缓冲
  尾部。缓冲满后序号不回绕（单调递增），客户端发现条目不连续即全量重拉。
- 前端:管理页"日志"区拆两个视图。条目流(journal 式):2 秒轮询;级别过滤
  (info/warn/error 多选)+ 类型筛选(按日志类型:映射/转换/限流/端点变更/鉴权变更/
  重载等);预解析高亮(类型着色,行内 IP/模型名/状态码/Retry-After 强调;解析必须
  宽松,日志格式变化不得崩页);暂停/继续、清屏(仅本地);自动滚底,向上滚动时暂停
  自动滚。msg 一律 textContent。
- 缓冲随进程重启**或配置重载**清空，页面顶部注明"仅最近 N 条，完整日志见 journald"。
  > 口径订正(2026-12-11):本文原写"随进程重启清空"。实现是**每次配置重载**(SIGHUP / 网页保存成功)都清(`src/impersonator.js` 的 `applyNewConfig` 尾段 `logbuf.reset`)——重载意味着配置变了,旧的日志与新配置对不上,留着反而误导;README 已就此挑明,此处补齐 spec。
- 旁路性质：patch 内 push 为 O(1) 内存操作、缓冲满后覆盖最旧，日志路径无任何 IO；
  读取仅经 /_admin 管理分支（代理分支提前 return，天然隔离）——与抓包 tee 同理，
  两处旁路均不反压、不阻塞主流程。

### 5.6 抓包（默认关）

- `CAPTURE_DIR`(**加入 SENSITIVE_KEYS**,限第一文件):抓包数据父目录;只有配置了它,
  网页开关才可用;未设置时代价为零(不进任何热路径分支)。目录语义:路径尾段恰为
  `impersonator` → 视为专属目录,不存在则自动创建;否则视为共享父目录,自动在其下
  创建并使用 `impersonator/` 子目录(设 /var/tmp → 实际用 /var/tmp/impersonator)。
  创建走 mkdir -p、权限 0700;创建失败 → 抓包不可用(warn,开关置灰)。目录被外部
  删除(systemd-tmpfiles 对 /var/tmp 的 30 天兜底清理,与本设计 KEEP_DAYS=7 并存
  且通常后触发)→ 下次开关开启/滚动时自动重建。改路径需改 env + reload;网页永不
  指定路径(避免路径注入面)。env.example 建议默认 /var/tmp/impersonator(想永久
  保留则改放 /var/lib 下)。
- `CAPTURE_MAX_BODY`:单侧报文捕获上限字节数,默认 1MB(1048576 字节),非法/越界值
   回退默认并 warn,钳制 [1024, 104857600](上限对齐代理请求体上限;本次同步把代理
   MAX_BODY_SIZE 由 10MB 提至 100MB,impersonator.js:15,影响所有 POST JSON 路径的
   413 阈值)。设为上限值时请求侧永不截断(请求体天然 ≤ 上限);响应侧 SSE 流无界,
   截断仍必要。
- `CAPTURE_MAX_FILE_SIZE`(非敏感,默认 100MB,钳 [1, 4096] MB):单文件滚动阈值,
  按未压缩字节计;当前文件累计 + 本条超限 → 关闭压缩流、当日内序号 +1 开新文件
  (常见日志系统的 size 滚动语义)。
- **运行时开关 = 定时窗口（放网页 sudo 区）**：点一次按钮 = 开启抓包并把截止时刻设为
   now + 时长（默认 15 分钟，常量写死；输入框可自定义，仅校验正整数分钟、不设上限
   ——sudo 使用，后果自负，有[立即停止]与重启兜底）；窗口内
   再次点击 = 截止时刻重置为 now + 时长（续期，不叠加）。到期由进程内 timer 自动
   停止并打审计日志（超大 durationMin 需自续 timer：setTimeout 单次上限约 24.8 天），
   UI 另有[立即停止]。启停/续期即时生效——进程内独立状态，不进
  配置快照、不等 reload；重启后默认关闭（宁可少抓，不经操作不自动落盘）。开启/
  停止/续期/到期自动停均打审计日志。
- 落盘:`<CAPTURE_DIR>/capture-YYYYMMDD-NNN.<ext>`,按天 + 当日内序号(3 位)滚动
  (size 阈值见 `CAPTURE_MAX_FILE_SIZE`);一行一个 JSON 对象,请求与响应天然成对
  (<ext> 由压缩决策定,见写盘段)。
  > 口径订正(2026-12-11):示例里的 `"id":"a1b2c3"` 改为 `"id":1`——实现的 `id` 是
  > **进程内自增整数**(抓包页列表、详情接口 `/capture/detail?id=` 与归档定位都按整数 id
  > 走),不是随机串。

  ```json
  {"v":1,"t":"2026-12-05T12:34:56.789Z","id":1,"method":"POST",
   "path":"/glm/v1/messages","endpoint":"/glm","backend":"newapi",
   "modelRequested":"claude-opus-4-1","modelFinal":"glm-5.3-flash",
   "status":200,"protocolConverted":true,"stream":true,"durationMs":1234,
   "requestHeaders":["authorization","Bearer sk-1...abcd","content-type","application/json"],
   "upstreamRequestHeaders":["authorization","Bearer sk-9...wxyz","content-type","application/json"],
   "responseHeaders":["content-type","text/event-stream","x-request-id","req-42"],
   "requestBodyTruncated":false,"responseBodyTruncated":false,
   "requestBody":"{...收到的原始请求体...}",
   "upstreamRequestBody":"{...协议转换后发给上游的报文，未转换时无此字段...}",
   "responseBody":"{...上游返回的原始响应体（SSE 为原始文本），截断于 CAPTURE_MAX_BODY..."}
  ```

- 记录格式约定：每行一条 UTF-8 JSON（`JSON.stringify` 单行，无换行歧义）；`v` 为
   格式版本号，演进以升版本兼容读方；请求与响应同行成对，`id` 为请求对标识；header
   三元组（入站原始 / 发给上游 / 上游返回）以扁平数组 [k,v,...] 保序落盘——原始
   大小写与顺序正是本项目伪装卖点，协议转换排查需对比入口/出口差异；凭据类 header
   （小写匹配 authorization / x-api-key / proxy-authorization / cookie / set-cookie）
   值一律掩码（复用 admin.maskToken），其余原样；`upstreamRequestBody` 仅协议转换时
   存在；body 截断以 *Truncated 标记；失败请求（proxyReq error）记 `status:0` 与
   `error` 字段（错误消息本身不含凭据）；`/_admin` 请求永不入记录。

  发生协议转换时，`requestBody` 仍记**收到的**原始报文，另加
  `upstreamRequestBody`（发给上游的转换后报文）字段——排查转换 bug 的核心诉求。
- 轮转：每日文件本身即按天滚动；另设 `CAPTURE_KEEP_DAYS`（非敏感，默认 7，钳制
   [1, 365]），保留最近 N 天的 capture-* 文件。清理时机：跨天写入首个请求对之前，
   以及抓包开关每次开启时；按文件名中的日期段（第 9–16 位，YYYYMMDD）比较判定过期，异步 unlink、失败仅
   console.warn，绝不影响代理。单日体量由 `CAPTURE_MAX_FILE_SIZE` 滚动控制；不做
   写入熔断——熔断停写会让排障现场缺数据，窗口+滚动+保留期三层已足够。
- 挂点（均为"capture 开启时才生效"的旁路）：
  - 请求体：POST JSON 路径已有全量缓冲（impersonator.js:342-358，`rawBody`）；
    非 JSON/GET 的 pipe 路径（impersonator.js:599-604）在 capture 开启时加 capped tee
    （PassThrough 分流，只收前 CAPTURE_MAX_BODY 字节），不改变转发行为与流式语义；
    tee 收满上限后必须继续 drain（丢弃后续数据）而非停读/反压，响应侧各出口路径
    的 tee 同理——SSE 长流可远超上限，tee 停读会卡死转发。
  - 响应体：proxyRes 四条出口路径（直连 pipe :539-540、改写 SSE :510-514、改写 JSON
    缓冲 :517-536、转换 SSE :550-560 / 转换 JSON 缓冲 :562-587）同样经 capped tee；
    SSE 场景捕获的是上游返回的原始 SSE 文本（截断于上限）。
  - `/_admin` 请求永不抓包（管理分支在 :282 提前 return，天然隔离；登录口令不得落盘）。
- 写盘:响应 end/close(含 proxyReq error 的失败记录)后组装记录,交 per-file promise
  队列异步消费(压缩 + 追加写);任何写盘失败只 console.warn,绝不影响代理。队列
  有界:上限 64 条,超限丢弃新到的记录并 console.warn 一次——磁盘变慢时宁可丢抓包,
  绝不无限堆积内存(旁路自身有界,见反目标旁路纪律)。
- 压缩(**前置 spike 结论,2026-12-11 订正**):spike 的结论是「zstd 恒可用,无需 fallback」。
  依据:项目声明的运行时必然提供 `zlib.createZstdCompress` —— `package.json` 的
  `engines.node` 要求 `>= 22.15`(该 API 自 22.15 引入),生产运行时是 Bun(Bun 的
  `node:zlib` 同样提供)。故**只实现 `.zst` 一路流式写入**;本文原写的 fallback 链
  (gzip 流 `.gz` → 跨天 systemd timer 调系统 zstd 命令)**不实现**——它服务的正是被
  `engines` 明确排除的运行时,却要付出双压缩路径的维护负担与双份分支测试
  (归档侧要同时支持 `.zst`/`.gz` 的文件名匹配、解压与快路径)。
  不支持的运行时上,开启抓包会得到**明确中文错误**(「当前运行时不支持 zstd 压缩
  (需 Node ≥ 22.15 或 Bun),抓包不可用」),而不是等到写盘时抛 TypeError。
  压缩只发生在队列消费端,热路径零压缩 CPU。崩溃降级:重启/滚动
  一律新开序号文件,尾部损坏的历史文件原样保留并 warn 一次(zstdcat 读到哪算哪),
  不尝试修复。
- 隐私：**记录全部 header**（见上记录格式——凭据类值掩码，BACKENDS apiKey 明文
   不落盘、不经网页回显的反目标不破）；body 只记内容与元数据；文件含用户对话内容，
   env.example 与 README 明确警告目录权限（建议 700、root 属主）。
- 内存请求对缓冲（请求流视图数据源）：环形缓冲双界常量写死不进 env：最多 64 条且
   未压缩字节总量 ≤128MB，任一越界丢最旧（旁路纪律）。**惰性填充**：仅当有活跃订阅者
   （最近 30s 内出现过 capture/stream 请求）才 push——抓包开着但没人看时，缓冲零
   填充、零常驻内存，服务端闲时只剩"tee → 组装 → 掩码 → 压缩落盘"这一条落盘链。
   代价：页 B 只显示打开页面之后的请求对（此前的在落盘文件里，zstdcat 可看），页 B
   定位即实时排障，成立。缓冲随进程重启**或配置重载**清空（见上文订正）。
- 懒加载通道（防一次性吐全量）：`GET /_admin/api/capture/stream?since=<seq>`（仅
   admin 会话）只返回**元数据行**——id/方法/路径/端点/后端/模型/状态/耗时/截断
   标记/时间，不含 headers 与 body，单条数百字节量级，2s 轮询带宽可忽略；响应附
   lastSeq 与 activeConnections（口径=**在途请求数**：request 计 +1、响应 close 计
   -1；不用 TCP socket 数——keep-alive 空闲连接会让指标常驻非零，误导排障）。
   上）。详情走 `GET /_admin/api/capture/detail?id=<id>`（**admin 会话 + sudo**）
   按需整条取回（headers 三元组 + body），前端展开时才请求并缓存（上限 20 条，越界
   丢最旧）。门禁分层：元数据不含内容，admin 足矣；内容（body/headers）一律 sudo
   ——与开启抓包同一把钥匙，不低于落盘 0700 的暴露面。
- 启停走运行时开关接口,不重启不重载;重启后默认关闭。

### 5.7 前端（admin.html 内演进）

- 页头徽标从固定"只读"改为动态：`sudo 未启用` / `只读` / `已提权`（提权时显示剩余
  分钟数）；旁挂一个小提权表单（输 SUDO_PASSWORD → POST sudo）。写接口返回 403 时
  弹出提权表单。
- sudo 提权表单旁挂**抓包开关**：旁置时长输入框（默认 15 分钟，可改）；显示当前
  状态（运行中·剩余 mm:ss / 已停止 / 未配置目录）与[立即停止]按钮；未配置
  `CAPTURE_DIR` 时置灰；未提权时只读展示，提权后可操作；点按 = 开启或把截止时刻
  重置为 now + 时长。
- 编辑/保存入口仅在 `sudoEnabled && endpointsFileAvailable` 时显示；缺任一条件时
  页面注明原因（如"需在 env 配置 ENDPOINTS_FILE 后方可网页编辑"）。
- 请求流视图（抓包开启后出现的独立区块）：页头显示活跃连接数 + 抓包状态；卡片列表
   只渲染轮询来的元数据行（方法/路径/端点/后端/请求模型→最终模型/状态码/耗时/截断
   标记）；展开卡片才拉 detail（headers 三元组 + body），已取详情缓存、不重复请求；
   单侧 body 超过 64KB 时先渲染前 64KB 预览，提示"完整 N KB/MB，点击查看全文/下载"
   （主动点击，带宽自负）；sudo 过期后展开不可用、仅剩元数据行。轮询 2s 同节奏，
   走 capture/stream 增量。
   列表从打开页面时刻的实时流开始（服务端缓冲惰性填充，不回放更早记录，更早内容在
   落盘文件）。
- JSON 查看器（零依赖，详情 body 展示）：body 为 JSON 时先 pretty-print（JSON.parse +
   stringify(,2)——字符串值内换行被转义，保证单 token 不跨行，逐行 tokenize 天然成立）；
   **虚拟滚动**：滚动容器 + spacer 占位（总高 = 行数 × 等宽行高），scroll 计算可见窗口
   （±20 行 overscan），DOM 行池复用，只渲染与高亮可见区域，几万行 body 滚动无压力；
   **JSON 高亮**：逐行轻量 tokenizer（key 字符串/字符串值/数字/true|false|null/标点
   五类），全部经 createTextNode + span 构建，**不使用 innerHTML**（textContent 铁律
   不破）。分级：<64KB 预览直渲；64KB–10MB pretty + 虚拟滚动；>10MB 不做主线程解析、
   提供下载（避免 UI 长阻塞；Blob worker 需放宽 CSP，不做）。非 JSON body 按纯文本
   走同一虚拟滚动。
- 端点区：每张端点卡片加 [↑][↓][编辑][删除]；列表上方 [＋新增端点]；
  "保存 / 放弃更改"常驻顶栏，有未保存改动时徽标提示（脏状态）。
- 映射表：行首加 checkbox，行尾加 [编辑][删除][↑][↓]；端点卡片头部加"全选本端点"。
- 批量栏：选中数 ≥1 时出现常驻底栏（选中 N 项）：[改 target_backend]
  [改 target_model] [文本替换] [取消选择]。
- 编辑表单（复用一个隐藏 card，新增/编辑共用）：端点字段 path/protocol(下拉)/
  stripPathPrefix(勾选)/responseModel(下拉)/maxRetryAfter/default_backend(下拉)/
  inbound 凭据三态控件（见 5.3）；映射字段 pattern/target_backend(下拉)/target_model。
  pattern 旁给即时校验提示（`new RegExp` try/catch），但服务端仍是权威。
- 所有动态字符串仍走 textContent（XSS 规则不变）。

## 6. 新 env 键汇总

| 键 | 敏感 | 默认 | 说明 |
|---|---|---|---|
| `ENDPOINTS_FILE` | 是 | 未设 | 端点/映射 JSON 文件绝对路径；设置后覆盖 env `ENDPOINTS` |
| `SUDO_PASSWORD` | 是 | 未设 | sudo 提权口令；未设则写功能整体关闭 |
| `LOG_BUFFER_SIZE` | 否 | 1000 | 日志环形缓冲条数，钳制 [100,100000] |
| `CAPTURE_DIR` | 是 | 未设 | 抓包数据父目录;尾段恰为 impersonator 即专属目录,否则自动创建并使用其下 impersonator/ 子目录;未设则抓包整体不可用 |
| `CAPTURE_MAX_FILE_SIZE` | 否 | 104857600 | 单文件滚动阈值(字节,未压缩计),默认 100MB,钳 [1MB,4GB];超限新开当日内序号文件 |
| `CAPTURE_MAX_BODY` | 否 | 1048576 | 单侧报文捕获上限(字节),默认 1MB,非法/越界回退默认并 warn,钳 [1024,104857600],超出截断 |
| `CAPTURE_KEEP_DAYS` | 否 | 7 | 抓包文件保留天数，钳 [1,365]；跨天与开关开启时按文件名日期清理过期文件 |

SENSITIVE_KEYS 扩充：`SUDO_PASSWORD`、`ENDPOINTS_FILE`、`CAPTURE_DIR`
（行为塑形键统一限第一文件，与 LISTEN_* 同理）。

## 7. 新 API 汇总

| 方法/路径 | 鉴权 | 说明 |
|---|---|---|
| `POST /_admin/api/sudo` | 无需登录态 | 提权，失败计入登录限流；未配置 SUDO_PASSWORD → 403 |
| `PUT /_admin/api/endpoints` | admin 会话 + sudo，且 ENDPOINTS_FILE 已配 | `{rev, endpoints}` 整体替换（端点可带 matchPath 供凭据合并）；rev 不符 409；校验→写盘→reload |
| `POST /_admin/api/capture` | admin 会话 + sudo | `{durationMin}` 开启/续期窗口（默认 15，正整数、无上限）；`{enabled:false}` 立即停止；即时生效，不 reload |
| `GET /_admin/api/capture/stream` | admin 会话 | `?since=<seq>` 增量拉取请求对**元数据**（不含 headers/body，单条数百字节），附 lastSeq/activeConnections |
| `GET /_admin/api/capture/detail` | admin 会话 + sudo | `?id=<id>` 按需返回完整记录（headers 三元组 + body），前端展开卡片时调用 |
| `GET /_admin/api/logs` | admin 会话 | `?since=<seq>` 增量日志 |
| `GET /_admin/api/config`（改） | admin 会话 | 响应增加 `admin:{sudoEnabled,sudoActive,sudoExpiresAt,endpointsFileAvailable}`、`capture:{available,enabled,expiresAt}` 与 `rev` |

## 8. 测试计划

- 单元（node --test，延续现有风格）：
  - sudo 会话：签发/验签/过期/换口令失效（admin.js）。
  - endpoints 提交校验：坏正则/坏后端引用 → 拒绝；秘密字段三态合并语义；
    matchPath 合并（改 path 凭据保留、新增端点凭据为空）、掩码形态回传 400。
  - 日志缓冲：容量钳制、seq 单调、since 增量。
  - 替换/筛选等纯函数。
- 集成（spawn 真实服务，bun）：
  - ENDPOINTS_FILE 分层：优先级、文件缺失/不可读/坏 JSON 均拒绝 reload（保旧）、
    手工编辑 + SIGHUP；新敏感键（ENDPOINTS_FILE/SUDO_PASSWORD/CAPTURE_DIR）
    出现在第二文件即拒。
  - PUT endpoints：成功路径（写盘 + reload 生效 + 审计日志）、校验失败路径
    （400 + 旧配置仍在 + 文件未被改动）、未提权 403、sudo 过期 403、未配
    ENDPOINTS_FILE 403、rev 不匹配 409、path 完全重复 400、前缀重叠带 warnings、
    env 读取失败时 500 且不写盘、并发保存：同 rev 两提交先到者生效、后到者 409（串行段执行时重查）、
    跨进程重启后旧 rev 提交 409。
  - sudo/登录共享限流：sudo 连续失败计入侵入登录锁定（同 IP），反之亦然。
  - 日志 API：轮询增量、级别字段。
  - 抓包：经开关 API 开启后发一次请求，断言 JSONL 成对记录、截断标记；
    未提权调用开关 403，服务重启后默认关闭，关闭状态目录零写入，/_admin 请求不入抓包；
    轮转：预置过期日期的 capture 文件后跨天写入/重开开关，断言过期文件被删、
    保留期内文件不动。
    目录探测:设共享父目录/专属目录两种 env,断言实际落盘路径、自动创建与 0700;
    size 滚动:单文件超 `CAPTURE_MAX_FILE_SIZE` 后新开序号文件,按日期清理仍工作;
    capture/stream：仅返回元数据（断言无 headers/body 字段）；capture/detail：门禁
    （无 sudo 403）、不存在 id 404。
    定时窗口：开启后到期自动停（含审计日志）、窗口内再点重置截止时刻、立即停止、
    durationMin 大值（如 10080）接受、非正整数 400；凭据类 header 掩码落盘且完整值
    不出现在文件中，非敏感 header 原样且保序。
- 手工验证：浏览器走通 提权 → 新增端点 → 批量换名 → 保存自动生效（resolve
  playground 验证）→ 日志页滚动 → 抓包文件落盘；大 body 展开：虚拟滚动流畅、高亮正确、>10MB 走下载。
- 闲时水位对比：关闭抓包时 CPU/内存与功能引入前基线基本一致；开启抓包但页面关闭
   时，仅见落盘链的磁盘写入（无内存缓冲常驻、无轮询流量）。

## 9. 文档更新

- `impersonator.env.example`：新键 + ENDPOINTS_FILE 与 env ENDPOINTS 的覆盖关系警示
  （"文件存在时 env 里的 ENDPOINTS 不再生效"）。
- `README.md` / `README.en.md`：sudo 模式、日志页、抓包章节。
- `impersonator.service`：注释示例加 `Environment=ENDPOINTS_FILE=/etc/impersonator/endpoints.json`
  等可选行。

## 10. 留给实现者的决策——**已于实现时定稿**,2026-12-11 逐条回填

> 口径订正:原文是"留给实现者的决策",实现早已全部落地。逐条回填如下。

- 模块边界(定案) → **已按此拆分**:`impersonator.js` 只保留 HTTP 入口、转发链路、reload 编排与
  管理路由分发;会话/脱敏在 `admin.js`,`logbuf`、`capture`、`endpoints` 写盘/校验各自独立模块,
  主文件只 require 与挂钩——"附加功能不写进主 js"。
- tmp 文件命名 → **同目录** `<目标路径>.tmp-<pid>-<8 位 hex>`(pid 防同进程多写,
  `crypto.randomBytes(4).toString('hex')` 定长随机段防碰撞),写完 `renameSync` 原子替换,
  失败清理 tmp。
- utf8 截断的边界处理 → **按 Buffer 字节边界截断**(capped tee 用 `chunk.subarray(0, take)`),
  容忍尾字符损毁(半个多字节字符解码为替换字符,不因此丢整条记录)。
- 日志轮询失败退避 → **不指数退避**:按固定间隔继续轮询,只用"连续失败只提示一次"的闩
  (`logFailing`)避免提示刷屏,成功一轮即清除(抓包写盘队列上限已定案：64 条、超限丢新)。
- UI 细节打磨（间距、徽标文案）→ 沿用既有视觉体系。
- sudo TTL → **固定 15 分钟**(如未来需要可调再引入 env)。

## 11. builder check 落定记录（设计者拍板，2026-12-05）

审查代理提出五点，均已按以下方案并入上文（反目标、5.1、5.2、5.3、5.7、7、8）：

1. 只设 SUDO_PASSWORD、未设 ENDPOINTS_FILE：写接口 403，绝不自动选路径写盘；
   编辑入口显隐加 endpointsFileAvailable 条件。
2. "秘密不进新文件"反目标与 5.3 的字面冲突：反目标改述为"不回显、不进日志/抓包
   产物"；inbound 凭据落 endpoints.json 沿用既有拆分方案先例，补属主/权限指引。
3. 端点 path 完全重复 → 400；前缀重叠 → warnings 放行；仅网页保存路径执行，
   不动 buildConfig（手工 env 行为不变）。
4. sudo 会话带 expiresAt/sudoExpiresAt（epoch 秒），供 UI 倒计时。
5. 并发保存加 rev 乐观锁（409），防双标签页静默覆盖。

## 12. 二轮修订拍板记录（设计者拍板，2026-12-05）

针对落盘位置、保存流程、日志与抓包三块重议，结论已并入上文（5.1、5.2、5.3、5.5、5.6、6、7、8）：

1. ENDPOINTS_FILE 文件缺失语义由"ENOENT 回退 env"改为"文件必须存在"（启动退出/
   reload 保旧），消除双事实源静默回退；迁移顺序固定为先建文件再配键；
   `endpointsFileAvailable` 随之定义为"ENDPOINTS_FILE 已配置"。
2. 秘密三态"保持现值"的匹配键定为提交携带的 matchPath（缺省 = 自身 path），修复
   "改端点 path → 凭据静默清空"的洞；掩码形态回传一律 400 拒绝。
3. 抓包不做写入熔断，改为保留期轮转：`CAPTURE_KEEP_DAYS` 默认 7、钳 [1,365]，
   跨天与开关开启时按文件名日期清理过期文件。
4. 顺带一致化：rev 加启动时刻前缀（重启必 409）；保存流程 env 读取失败提前 500
   不写盘；LOG_BUFFER_SIZE/CAPTURE_MAX_BODY 钳制点与规则落定；capped tee 收满后
   继续 drain（防反压卡死转发）；5.2 重复的 admin 对象定义删并；测试计划补敏感键
   限位、sudo/登录共享限流、并发保存串行化、轮转清理用例。

## 13. 三轮修订拍板记录(设计者拍板,2026-12-05)

1. 日志拆双页:条目流(预解析高亮 + 类型筛选)与请求流视图(活跃连接数 + 请求对,
   数据取自抓包内存缓冲,抓包开启后出现);随之反转非目标"网页不浏览抓包内容",
   门禁定为 admin 会话 + sudo(与开启抓包同一把钥匙)。
2. 抓包落盘压缩:前置 spike 验证 Bun zstd 流可用性,fallback 顺序 gzip → 跨天
   systemd timer 跑系统 zstd;压缩仅在写盘队列消费端,崩溃降级为新开序号文件。
   (2026-12-11 订正:fallback 链经 spike 判定**不实现**——项目声明的运行时恒有 zstd
    (Node ≥ 22.15 / Bun),只做 `.zst` 一路;拍板原文保留备查,依据见「压缩」段)
3. Go 旁路进程评估后否决:现有设计旁路开销已贴下限(内存缓冲 + 线程池写盘),收益
   噪音级;成本(进程间数据通道引入新反压面、双进程部署、构建链)显著。"附加功能
   不进主 js"以模块边界定案满足(第 10 节);将来若需 CPU 隔离,优先 worker_threads
   或 systemd timer,不引入第二语言。
4. TypeScript 评估后不转:单人维护 + admin.html 内联 JS 无法 TS 化(覆盖不全)+
   node --test 跑 .ts 需验证 strip-types 引入新验证面 + 违背零依赖/无构建链精神;
   以 JSDoc 注解获得模块接口类型约束,Bun 直跑 .ts 保留为将来可逆选项。
5. 抓包目录语义:CAPTURE_DIR 按尾段探测(尾段恰为 impersonator → 专属目录;否则
   自动创建并使用其下 impersonator/ 子目录),0700 自动创建,systemd 30 天兜底与
   KEEP_DAYS 并存;新增 CAPTURE_MAX_FILE_SIZE 单文件滚动(未压缩字节计,默认 100MB)。

## 14. 四轮修订拍板记录（设计者拍板，2026-12-05）

1. 抓包记录新增 `inboundToken` 掩码字段（复用 admin.maskToken 单一实现），凭据只以
   掩码落盘，header 仍不记；"完整值不出服务端"不变式不变。
2. 抓包开关改定时窗口：默认 15 分钟，点按 = 截止时刻重置为 now + 时长（续期不叠加），
   自定义钳 [1,1440] 分钟；到期自动停并打审计日志，UI 加[立即停止]；重启后仍默认
   关闭。与 KEEP_DAYS / MAX_FILE_SIZE 构成三层防写满防线。
3. TypeScript 维持不转（确认第 13 节第 4 条）。

## 15. 五轮修订拍板记录（设计者拍板，2026-12-05）

1. 抓包 header 由"不记任何 header"改为**全部记录**：入站/发给上游/上游返回三元组，
   扁平数组保序；凭据类 header（authorization/x-api-key/proxy-authorization/cookie/
   set-cookie）值一律掩码——"看 header 排障"的目的全保住，BACKENDS apiKey 明文
   不落盘的反目标不破；inboundToken 字段取消（掩码后的 authorization 已覆盖其信息）。
2. 抓包窗口时长仅校验正整数、不设上限（sudo 使用，后果自负；[立即停止]与重启兜底）。
3. 抓包文件记录格式定案：`v` 版本号、`id` 请求对同行成对、单行 JSON、header 扁平
   数组保序、截断标记、失败记录 error 字段——完整规格见 5.6 记录格式约定。

## 16. 六轮修订拍板记录（设计者拍板，2026-12-05）

1. 代理请求体上限 MAX_BODY_SIZE 由 10MB 提至 100MB（常量变更，impersonator.js:15；
   全量缓冲 + JSON.parse,大请求内存峰值同步升高,属有意取舍);`CAPTURE_MAX_BODY`
   钳制上限随之对齐 100MB——设为上限值即请求侧永不截断;其默认值仍为 1MB。

## 17. 七轮修订拍板记录（设计者拍板，2026-12-05）

1. 页 B 改两段式懒加载：capture/stream 只发元数据行（不含 headers/body，单条数百
   字节，轮询带宽可忽略）；详情经 capture/detail（admin+sudo）展开时按需取回，
   前端缓存上限 20 条；大 body 先 64KB 预览、全文/下载主动点击取（带宽自负）——
   解决"一次轮询吐全量内容，浪费性能与带宽"。

## 18. 八轮修订拍板记录（设计者拍板，2026-12-05）

1. 详情 JSON 展示：pretty-print 后按行虚拟滚动（spacer + 可见窗口 + DOM 行池），
   逐行 tokenizer 高亮全部经 createTextNode/span 构建、不用 innerHTML；分级渲染
   （<64KB 直渲 / 64KB–10MB pretty+虚拟滚动 / >10MB 下载）。零依赖可行，不引三方包。

## 19. 九轮修订拍板记录（设计者拍板，2026-12-05）

1. 闲时占用分层确认：前端高亮/虚拟滚动/pretty-print 仅在打开页面并展开详情时运行，
   页面关闭即零；轮询与 detail 接口无页面即无请求；抓包开关关闭时服务端连热路径分支
   都不进。抓包开着但无人查看时，服务端常驻成本原只剩内存请求对缓冲（≤128MB）——
   改为惰性填充（30s 无 stream 订阅即跳过 push），闲时归零；页 B 相应只显示打开页面
   之后的请求对，更早内容走落盘文件。

## 20. 二轮 builder check 定案记录（设计者拍板，2026-12-05）

九轮修订后对当前版本重跑 builder check：审查代理确认行号引用全部属实、实测 Bun 1.4.5
zlib zstd 流可用（主线直接 .zst，两级 fallback 基本不触发）。以下问题均已定案并入上文：

1. 并发保存 rev 校验定在串行段执行时重查：先到者 reload 后 rev 已变，后到者 409——
   入队口校验会让同 rev 双提交先后生效，乐观锁形同虚设（5.3、8）。
2. 现有 endpoints.json 损坏/被删时保存自愈：候选 ENDPOINTS 完全来自提交数组，现文件
   不进候选，原子覆盖写 + reload 读新文件必成功，无需回 SSH（5.3）。
3. 闲时反目标验收语义精确化：未配置 CAPTURE_DIR = 零钩子零开销；已配置但开关关闭 =
   允许每请求一次 O(1) 布尔判断（即时生效的必要代价）（第 2 节反目标）。
4. 写盘前按字段白名单重构端点/映射对象、剥离 matchPath 等传输期字段；tmp 显式 0660
   不依赖 umask（5.1、5.3；权限口径见 5.1 的订正说明）。
5. activeConnections 口径改在途请求数（request +1、响应 close -1），弃 TCP socket 数
   （keep-alive 空闲连接常驻非零，误导排障；Node http.Server 亦无 connectionClose
   事件）（5.6）。
6. 文档瑕疵修正：轮转日期比较改按文件名第 9–16 位（原文"前 8 位"实为 "capture-"
   前缀，照写清理会失效）；删 CAPTURE_MAX_BODY 重复行；定时窗口补自续 timer 注
   （setTimeout 单次上限约 24.8 天）。
