# Impersonator 配置热重载(SIGHUP)设计

日期:2026-12-04
状态:待批准

## 意图与动因

改配置(端点/后端/模型映射)目前必须 `systemctl restart`,会掐断所有在途请求——AI 流式响应一次可持续数分钟,重启代价高。目标:像 nginx reload 一样,`systemctl reload impersonator` 让新配置对后续请求生效,在途连接完全不受影响;配置错误时不影响旧配置继续服务。另需支持配置拆分为多个 env 文件(如 BACKENDS 放只读文件、常维护的 ENDPOINTS 放可写文件),以实现维护权限分离。

## 目标 / 非目标 / 反目标

- **目标**:SIGHUP 触发重载;新配置原子生效;重载失败保留旧配置;在途流式请求零影响;`systemctl reload` 开箱即用;ENV_FILE 多文件**前者为准**(后者不可覆盖前者),敏感 key 仅允许出现在列表第一个文件——可写文件既覆盖不了 root 已定义的 key,也新增不了敏感 key。
- **非目标**:热升级代码版本;热改监听地址/端口(与 nginx master 一致,需重启);跨进程状态迁移。
- **反目标**:重载过程出现请求被新旧配置混用导致的诡异行为(用请求级配置快照杜绝);为重载引入新管理 API 或攻击面。

## 方案取舍

- **A. 进程内热重载(选定)**:SIGHUP → 重读 env 文件(多文件**前者为准**分层) → 重建配置快照 → 校验通过原子替换。改动小、语义与 nginx reload 对齐。拆分形态上:否掉"ENDPOINTS 独立裸 JSON 文件"(两套配置形态、双份解析路径);否掉"后者覆盖"合并(可写文件写一个 `BACKENDS` 即可覆盖 root key、自定义转发目标导流到自己机器,属安全漏洞);也否掉"ENDPOINTS 专用受限通道"(只能拆 ENDPOINTS 一个 key,不灵活)——最终取"前者为准 + 敏感 key 仅限第一文件":灵活(任意非敏感 key 可放任意文件)且可执行(覆盖与新增两条路都堵死)。
- B. SO_REUSEPORT 多进程重叠:需迁移到 Bun 原生 serve API + 排空逻辑,收益(热换代码)超出需求,放弃。
- C. USR2 + FD 继承:实现最重,同 B 放弃。

## 设计

### 1. 配置构建抽取为新模块 `config.js`

- `parseEnvFile(text)`:解析 systemd EnvironmentFile 风格内容——`KEY=value`、`#`/`;` 整行注释、单/双引号(可跨行)、未加引号值中前置空白符后的 `#` 视为行内注释(与 shell 语义一致)。值含 `#`/空格必须加引号,写入 env 示例文件说明。
- `buildConfig(env)`:从传入 env 解析并预处理全部可重载配置,返回快照对象 `{ listen, log, admin, backends, endpoints }`:
  - `listen`: host/port(仅启动时用于绑定,重载不应用)
  - `log`: modelMapping / protocolConvert / rateLimit 三个开关
  - `admin`: password / cookieSecure
  - `backends`/`endpoints`:现行全部预处理逻辑(protocol 默认值、mappings 正则编译、target URL 拆解为 `_protocol/_hostname/_port/_basePath`、responseModel 校验、`/_admin` 冲突警告)原样搬入
  - **引用完整性校验(新增)**:`default_backend` 与 `mappings[].target_backend` 引用了 BACKENDS 中不存在的 id → 抛错(启动即退出;重载被拒,对齐 nginx"无效配置不生效",且把现在"运行时才 502"的坏配置提前拦截)
  - 校验失败(JSON 语法、URL 解析、坏正则、坏引用)抛异常,**不** process.exit
- `mergeEnvFirstWins(baseEnv, parsedLayers)`:多文件合并,**前者为准**——按层序遍历,key 已被更早层(或 baseEnv)定义则忽略,未定义才采纳;`SENSITIVE_KEYS`(BACKENDS、ADMIN_PASSWORD、ADMIN_COOKIE_SECURE、LISTEN_HOST、LISTEN_PORT、ENV_FILE)出现在第 2 层及之后 → 抛错并指明 key 名(敏感 key 只允许 baseEnv/unit 环境或列表第一文件定义)。这是"前者为准"能成为规则而非惯例的落点:可写文件既覆盖不了、也新增不了敏感 key;非敏感 key(如 ENDPOINTS、LOG_*)可放任意文件,同名靠前者赢。
- 同时重读 `admin.html`(成功则更新页面内容,失败保留旧内容并告警)。

### 2. impersonator.js 改造

- 启动:进程**自己读 ENV_FILE 文件**并经 `mergeEnvFirstWins(process.env, ...)` 合并后交给 `buildConfig`(任一文件读取失败即退出,行为从"依赖 systemd 注入"收紧为"与重载同一套解析")。启动与重载共用同一条合并路径,语义天然一致;不配 ENV_FILE 时等于现状(直接用进程 env),手动运行不受影响。
- **请求级快照**:每个请求处理入口取 `const cfg = config`,整条请求链路只用 `cfg.*`,跨 `await` 也不会新旧配置混用(对齐 nginx 每请求固定于一个配置周期)。admin 分支同样传入快照。
- SIGHUP 处理:
  - 合并 env:与启动共用同一逻辑——重读 `ENV_FILE` 列出的全部文件,`mergeEnvFirstWins(process.env, 各文件解析结果)`。key 在所有文件中都消失时,process.env(启动注入值)保留(显式改值或重启才回退默认,文档写明)。
  - **分层规则(前者为准)**:
    - 同名 key 以列表**靠前**的文件为准,靠后文件的同名定义一律忽略;
    - **敏感 key(BACKENDS/ADMIN_PASSWORD/ADMIN_COOKIE_SECURE/LISTEN_HOST/LISTEN_PORT/ENV_FILE)只允许出现在列表第一个文件**(或 unit 环境);出现在第 2 层及之后 → 抛错、重载被拒并留日志;
    - 非敏感 key(ENDPOINTS、LOG_* 等)可放任意文件;**拆分纪律:ENDPOINTS 从第一个(root)文件挪出去**,只放可写文件,否则按前者为准维护者的修改永远不生效;
    - 结果:可写文件既覆盖不了 root 已定义的任何 key,也新增不了敏感 key——"可写文件写入 BACKENDS 自定义转发目标"这条路被堵死,且不牺牲灵活性。
  - **失败语义**:任一 ENV_FILE 文件读取或解析失败 → 本次重载整体中止,保留旧配置并指明出错文件(对齐 nginx:部分失败不套用残缺配置);列表全部不可读 → 视为无文件部署,降级为仅刷新 admin.html 并告警;敏感 key 违规放置 → 同样中止并指明 key 与文件。启动时任一文件读取失败则硬失败退出。所有拒绝都写日志,篡改或误操作在 `journalctl` 可见。
  - **重载审计日志(新增)**:重载成功时对比新旧快照,打印端点增删(path 列表)与入口鉴权开关变化的端点,路由改动不再静默。
  - **权限注意**:若日后给 unit 加 `User=`,该用户必须对 ENV_FILE 列表内**所有**文件有读权限,否则启动正常但重载永远失败(文档写明)。
  - **信任边界(文档写明)**:endpoints.env 写权限持有者可在非敏感 key 范围内改路由配置(如 ENDPOINTS 的端点/映射/入口鉴权,对外暴露时有配额盗用风险),但**不能**覆盖 root 已定义的 key、不能新增敏感 key、读不到后端凭据;ENV_FILE 列表第一个文件必须是 root 全信任文件;若维护方不完全可信,应收回写权限而非放宽限权。
  - `buildConfig` 成功 → 单次赋值替换全局 `config`,记日志(端点/后端数量;若 LISTEN_* 与启动值不同,提示需重启才能生效);失败 → 保留旧配置,记错误日志。
  - handler 全程 try/catch(异常不能带崩进程,unit 有 `Restart=on-failure`);重载期间再来的 SIGHUP **不自行合并**——
    依赖 OS 对标准信号的合并语义(标准信号在阻塞期间多次到达只投递一次)。
    > 口径订正(2026-12-11):本文原写"合并为一次挂起重载"。实施计划
    > `docs/superpowers/plans/2026-12-04-hot-reload.md` 早已改成"多次 SIGHUP 的合并依赖 OS 对标准信号的
    > 合并语义,不自行实现 debounce",实现(`src/impersonator.js` 的 `process.on('SIGHUP', reloadConfig)`)
    > 与计划一致。
  - 已知语义:env 文件中**删除**某行不会回退到默认值(启动快照仍在),显式改值或重启才回退;文档写明。

### 3. systemd 单元

```ini
EnvironmentFile=/opt/impersonator/impersonator.env
# 可选拆分:ENV_FILE 列表第一项必须是 root 全信任文件(敏感 key 只允许在这里定义)
# 其后可接可写文件(只放 ENDPOINTS 等非敏感 key),顺序即覆盖优先级,前者为准
# EnvironmentFile=/etc/impersonator/endpoints.env
Environment=ENV_FILE=/opt/impersonator/impersonator.env:/etc/impersonator/endpoints.env
ExecReload=/bin/kill -HUP $MAINPID
```

`ENV_FILE` 列表与 `EnvironmentFile=` 各行保持一致(同一组文件、同序)。`systemctl reload impersonator` 即可用。启用需更新 unit + `systemctl daemon-reload` + 重启一次(此后改配置不再重启);README 部署信息同步更新,并注明:未升级的旧版本进程无 SIGHUP handler,直接 `kill -HUP` 会按信号默认行为终止进程,升级部署前勿手动发 HUP。

### 4. 文档

- `impersonator.env.example`:头注明可重载项/不可重载项、值引用规则、`ENV_FILE` 多文件用法(**前者为准;敏感 key 仅限第一文件;ENDPOINTS 应从第一文件挪出、只放可写文件**);LOG_* 行内注释改为独立行注释(消除两套解析器对行内注释的分叉风险)。
- 推荐拆分与权限布置示例(写进 README):`impersonator.env`(LISTEN/LOG/ADMIN_PASSWORD/BACKENDS,root 属主严格权限,**不含 ENDPOINTS**)+ `endpoints.env`(仅 ENDPOINTS,交给常维护端点的人写);写明**信任边界**:端点维护者可在非敏感 key 范围内改端点/映射/入口鉴权(对外暴露时有配额盗用风险),但覆盖不了 root 已定义的 key、新增不了敏感 key、读不到后端凭据(违规放置会让重载被拒并留日志);`/_admin` 脱敏视图同样不泄露。
- README(中/英)部署信息与管理章节补 reload 用法与语义、`User=` 部署下服务用户对 ENV_FILE 列表全部文件需有读权限的注意点。

## 留给实现者的点——**已按此实现**(2026-12-11 补注)

> 口径订正:本节原文是"留给实现者的点",三条在实现时都已定了做法。逐条补注如下。

- `parseEnvFile` 对转义引号(引号内再出现引号)按 systemd/shell 惯例处理,**以现有示例文件全部语法为验收基准**
  ——已按此实现(`src/config.js` 的 `parseEnvFile`;验收用例见 `tests/unit/test-reload.js`)。
- 登录限流 `loginFailures` Map 为进程全局,**重载不清空**(保守方向,保留)——已按此实现。
- admin JWT 由口令派生,重载改 `ADMIN_PASSWORD` 后旧会话自然失效,符合预期,无需迁移——已按此实现
  (`src/admin.js` 的签发/校验;密钥取 `sha256(ADMIN_PASSWORD)` 派生值)。

## 测试

- `test-reload.js`(单元):parseEnvFile 引号/跨行/CRLF/行内注释;`mergeEnvFirstWins` 前者为准(后者同名被忽略)、敏感 key 出现在第 2 层及之后抛错并指明 key 名、第 1 层定义敏感 key 正常、非敏感新 key 任意层可加;buildConfig 默认值、正则编译、坏 URL 抛错、responseModel 校验、`/_admin` 冲突警告、**backend 引用不存在抛错**。
- `test-reload-integration.js`(集成,spawn 真实服务,经 `ENV_FILE` 指向临时文件副本):SIGHUP 后新端点生效;**只改可写端点文件、不动第一个文件即可生效**(拆分场景);SSE 在途流跨重载完整走完;坏 JSON 重载后旧配置继续服务;**可写文件写入 BACKENDS → 重载被拒、旧配置继续服务、日志指明敏感 key**(堵洞回归用例);前者为准:基础文件重新接管同名 key;ENV_FILE 列表单文件读取失败时重载中止;全部不可读时降级;LISTEN_* 变更被忽略;重载审计日志出现端点增删摘要。
- 既有三个测试文件不回归。

## 规模

小改动:新增 `config.js` 与两个测试文件,改造 `impersonator.js`、unit、env 示例、README。
