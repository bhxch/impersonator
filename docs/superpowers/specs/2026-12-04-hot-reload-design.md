# Impersonator 配置热重载(SIGHUP)设计

日期:2026-12-04
状态:待批准

## 意图与动因

改配置(端点/后端/模型映射)目前必须 `systemctl restart`,会掐断所有在途请求——AI 流式响应一次可持续数分钟,重启代价高。目标:像 nginx reload 一样,`systemctl reload impersonator` 让新配置对后续请求生效,在途连接完全不受影响;配置错误时不影响旧配置继续服务。另需支持配置拆分为多个 env 文件(如 BACKENDS 放只读文件、常维护的 ENDPOINTS 放可写文件),以实现维护权限分离。

## 目标 / 非目标 / 反目标

- **目标**:SIGHUP 触发重载;新配置原子生效;重载失败保留旧配置;在途流式请求零影响;`systemctl reload` 开箱即用;可写配置文件**仅能影响 ENDPOINTS**(key 级限权),无法覆盖 BACKENDS 等只读 key 或自定义转发目标。
- **非目标**:热升级代码版本;热改监听地址/端口(与 nginx master 一致,需重启);跨进程状态迁移。
- **反目标**:重载过程出现请求被新旧配置混用导致的诡异行为(用请求级配置快照杜绝);为重载引入新管理 API 或攻击面。

## 方案取舍

- **A. 进程内热重载(选定)**:SIGHUP → 重读 env 文件(root 全信任文件多文件分层 + ENDPOINTS 走 key 级受限通道) → 重建配置快照 → 校验通过原子替换。改动小、语义与 nginx reload 对齐。拆分形态上否掉"ENDPOINTS 独立裸 JSON 文件"(可免 env 跨行引号,但引入两套配置形态、双份解析路径);同样否掉"纯后者覆盖的多文件合并"——可写文件写一个 `BACKENDS` 即可整体覆盖只读 key、自定义转发目标把流量导到自己机器,属安全漏洞,故可写通道必须按 key 限权。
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
- `parseEndpointsFile(text)`:解析**受限通道**文件——只允许出现 `ENDPOINTS` 一个 key(注释/空行不限),出现任何其他 key → 抛错并指明 key 名;`ENDPOINTS` 值按 env 语法解析并 `JSON.parse`,失败同样抛错。这是"文件只读 ≠ key 只读"漏洞的堵法:可写文件无论写入 `BACKENDS`/`LISTEN_PORT`/`ADMIN_PASSWORD` 什么都无法生效,只会让重载被拒并留下错误日志。
- 同时重读 `admin.html`(成功则更新页面内容,失败保留旧内容并告警)。

### 2. impersonator.js 改造

- 启动:`config = buildConfig({ ...process.env, ...(ENDPOINTS_FILE 有配置时的受限解析结果) })`(失败仍退出,行为不变)。**可写文件由进程自己在启动时读取**,systemd 的 `EnvironmentFile=` 不列它——若经 systemd 注入,可写文件里的非法 key 会绕过进程侧限权直达 `process.env`,堵洞必须在唯一入口(进程内解析)完成。
- **请求级快照**:每个请求处理入口取 `const cfg = config`,整条请求链路只用 `cfg.*`,跨 `await` 也不会新旧配置混用(对齐 nginx 每请求固定于一个配置周期)。admin 分支同样传入快照。
- SIGHUP 处理:
  - 合并 env:按序重读 `ENV_FILE` 列出的全部文件,解析后依次覆盖启动时 env 快照,最后叠加 `ENDPOINTS_FILE` 的受限解析结果(`{ ...startupEnv, ...file1, ...file2, ..., ENDPOINTS }`)。key 在所有文件中都消失时,启动快照值保留(显式改值或重启才回退默认,文档写明);`ENDPOINTS` 同时存在于 ENV_FILE 与 ENDPOINTS_FILE 时,以受限通道为准。
  - **双通道分层**(动机:配置分层与维护权限分离):
    - `ENV_FILE`(root 全信任,可冒号分隔多文件,后者覆盖前者):放 LISTEN/LOG/ADMIN_PASSWORD/BACKENDS 等敏感项,root 属主严格权限;
    - `ENDPOINTS_FILE`(受限通道,单文件,可写给常维护端点的人):**只允许携带 `ENDPOINTS` 一个 key**,由进程在启动与每次重载时自行读取(`parseEndpointsFile`);混入任何其他 key → 解析抛错。单文件部署不配置 ENDPOINTS_FILE 即可,完全不受影响。
    - **为什么不能只用 ENV_FILE 多文件分层**:`/etc/impersonator/endpoints.env` 若作为普通文件进 ENV_FILE 列表,维护者写一个 `BACKENDS` 即可整体覆盖 root-only 文件的同名 key——自定义转发目标把流量导到自己机器、透传模式下还能收客户端凭据。文件只读保护不了 key,限权必须落在解析层。
  - **失败语义**:任一 ENV_FILE 文件读取或解析失败 → 本次重载整体中止,保留旧配置并指明出错文件(对齐 nginx:部分失败不套用残缺配置);ENV_FILE 全部不可读 → 视为无文件部署,降级为仅刷新 admin.html 并告警;ENDPOINTS_FILE 已配置但读取失败或含非法 key → 本次重载中止(不静默跳过,防瞬时故障被误当"无覆盖");启动时同样硬失败退出。违规 key 与出错文件均写入日志,篡改或误操作在 `journalctl` 可见。
  - **重载审计日志(新增)**:重载成功时对比新旧快照,打印端点增删(path 列表)与入口鉴权开关变化的端点,路由改动不再静默。
  - **权限注意**:启动时的 env 注入由 systemd(root)完成,而重载由服务运行用户自己读文件——若日后给 unit 加 `User=`,该用户必须对 ENV_FILE 列表内**所有**文件与 ENDPOINTS_FILE 有读权限,否则启动正常但重载永远失败(文档写明)。
  - **信任边界(文档写明)**:endpoints.env 写权限持有者是"路由信任方"——可在已配置后端之间改路由、可改/删入口鉴权(配额盗用风险),但**不能**新增转发目标、读取后端凭据、覆盖只读 key;若维护方不完全可信,应收回写权限而非放宽限权。
  - `buildConfig` 成功 → 单次赋值替换全局 `config`,记日志(端点/后端数量;若 LISTEN_* 与启动值不同,提示需重启才能生效);失败 → 保留旧配置,记错误日志。
  - handler 全程 try/catch(异常不能带崩进程,unit 有 `Restart=on-failure`);重载期间再来的 SIGHUP 合并为一次挂起重载。
  - 已知语义:env 文件中**删除**某行不会回退到默认值(启动快照仍在),显式改值或重启才回退;文档写明。

### 3. systemd 单元

```ini
EnvironmentFile=/opt/impersonator/impersonator.env
# 可选拆分:ENV_FILE 可列多个 root 全信任文件(顺序与覆盖优先级一致,须与 EnvironmentFile= 各行对应)
# EnvironmentFile=/etc/impersonator/extra.env
Environment=ENV_FILE=/opt/impersonator/impersonator.env
# 可写端点文件走受限通道:由进程自行读取、只认 ENDPOINTS key;切勿加入 EnvironmentFile=
Environment=ENDPOINTS_FILE=/etc/impersonator/endpoints.env
ExecReload=/bin/kill -HUP $MAINPID
```

`ENV_FILE` 列表与 root 全信任的 `EnvironmentFile=` 各行必须保持一致(启动注入与重载重读同一组文件,顺序一致);**ENDPOINTS_FILE 绝不能列入 `EnvironmentFile=`**——systemd 注入会绕过进程侧 key 限权。`systemctl reload impersonator` 即可用。启用需更新 unit + `systemctl daemon-reload` + 重启一次(此后改配置不再重启);README 部署信息同步更新,并注明:未升级的旧版本进程无 SIGHUP handler,直接 `kill -HUP` 会按信号默认行为终止进程,升级部署前勿手动发 HUP。

### 4. 文档

- `impersonator.env.example`:头注明可重载项/不可重载项、值引用规则、`ENV_FILE` 多文件用法与 `ENDPOINTS_FILE` 受限通道(只认 ENDPOINTS key,勿列入 EnvironmentFile=);LOG_* 行内注释改为独立行注释(消除两套解析器对行内注释的分叉风险)。
- 推荐拆分与权限布置示例(写进 README):`impersonator.env`(LISTEN/LOG/ADMIN_PASSWORD/BACKENDS,root 属主严格权限)+ `endpoints.env`(仅 ENDPOINTS,交给常维护端点的人写);写明**信任边界**:端点维护者可在已配置后端间改路由、可改/删入口鉴权(对外暴露时有配额盗用风险),但不能新增转发目标、读不到后端凭据、覆盖不了任何只读 key(混入非法 key 会让重载被拒并留日志);`/_admin` 脱敏视图同样不泄露。
- README(中/英)部署信息与管理章节补 reload 用法与语义、`User=` 部署下服务用户对 ENV_FILE 列表全部文件及 ENDPOINTS_FILE 需有读权限的注意点。

## 留给实现者的点

- `parseEnvFile` 对转义引号(引号内再出现引号)按 systemd/shell 惯例处理,以现有示例文件全部语法为验收基准。
- 登录限流 `loginFailures` Map 为进程全局,重载不清空(保守方向,保留)。
- admin JWT 由口令派生,重载改 `ADMIN_PASSWORD` 后旧会话自然失效,符合预期,无需迁移。

## 测试

- `test-reload.js`(单元):parseEnvFile 引号/跨行/CRLF/行内注释;`parseEndpointsFile` 只认 ENDPOINTS key、混入其他 key 抛错并指明 key 名、坏 ENDPOINTS JSON 抛错;buildConfig 默认值、正则编译、坏 URL 抛错、responseModel 校验、`/_admin` 冲突警告、**backend 引用不存在抛错**。
- `test-reload-integration.js`(集成,spawn 真实服务,经 `ENV_FILE`/`ENDPOINTS_FILE` 指向临时文件副本):SIGHUP 后新端点生效;**只改端点文件、不动基础文件即可生效**(受限通道拆分场景);SSE 在途流跨重载完整走完;坏 JSON 重载后旧配置继续服务;**可写文件混入 BACKENDS → 重载被拒、旧配置继续服务、日志指明非法 key**(堵洞回归用例);ENV_FILE 列表单文件读取失败时重载中止;全部不可读时降级;ENDPOINTS_FILE 读取失败时中止;LISTEN_* 变更被忽略;重载审计日志出现端点增删摘要。
- 既有三个测试文件不回归。

## 规模

小改动:新增 `config.js` 与两个测试文件,改造 `impersonator.js`、unit、env 示例、README。
