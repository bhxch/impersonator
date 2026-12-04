# Impersonator 配置热重载(SIGHUP)设计

日期:2026-12-04
状态:待批准

## 意图与动因

改配置(端点/后端/模型映射)目前必须 `systemctl restart`,会掐断所有在途请求——AI 流式响应一次可持续数分钟,重启代价高。目标:像 nginx reload 一样,`systemctl reload impersonator` 让新配置对后续请求生效,在途连接完全不受影响;配置错误时不影响旧配置继续服务。另需支持配置拆分为多个 env 文件(如 BACKENDS 放只读文件、常维护的 ENDPOINTS 放可写文件),以实现维护权限分离。

## 目标 / 非目标 / 反目标

- **目标**:SIGHUP 触发重载;新配置原子生效;重载失败保留旧配置;在途流式请求零影响;`systemctl reload` 开箱即用。
- **非目标**:热升级代码版本;热改监听地址/端口(与 nginx master 一致,需重启);跨进程状态迁移。
- **反目标**:重载过程出现请求被新旧配置混用导致的诡异行为(用请求级配置快照杜绝);为重载引入新管理 API 或攻击面。

## 方案取舍

- **A. 进程内热重载(选定)**:SIGHUP → 重读 env 文件(支持多文件分层) → 重建配置快照 → 校验通过原子替换。改动小、语义与 nginx reload 对齐。拆分形态上否掉"ENDPOINTS 独立裸 JSON 文件"(可免 env 跨行引号,但引入两套配置形态、双份解析路径),维持多 env 文件分层合并。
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
  - 校验失败(JSON 语法、URL 解析)抛异常,**不** process.exit
- 同时重读 `admin.html`(成功则更新页面内容,失败保留旧内容并告警)。

### 2. impersonator.js 改造

- 启动:`const config = buildConfig(process.env)`(失败仍退出,行为不变)。
- **请求级快照**:每个请求处理入口取 `const cfg = config`,整条请求链路只用 `cfg.*`,跨 `await` 也不会新旧配置混用(对齐 nginx 每请求固定于一个配置周期)。admin 分支同样传入快照。
- SIGHUP 处理:
  - 合并 env:按序重读 `ENV_FILE` 列出的全部文件,解析后依次覆盖启动时 env 快照(`{ ...startupEnv, ...file1, ...file2, ... }`,后者覆盖前者)。key 在所有文件中都消失时,启动快照值保留(显式改值或重启才回退默认,文档写明)。
  - **ENV_FILE 多文件列表**:冒号分隔(同 PATH 惯例),如 `ENV_FILE=/opt/impersonator/impersonator.env:/etc/impersonator/endpoints.env`。动机是**配置分层与维护权限分离**:常改的 ENDPOINTS 单独放一个可写文件,含凭据的 BACKENDS 与监听/口令等放 root 只读文件,两个文件可设不同属主/权限;单文件部署不受影响(列表只有一项)。
  - **失败语义**:任一"可读列表"中的文件读取或解析失败 → 本次重载整体中止,保留旧配置并指明出错文件(对齐 nginx:部分失败不套用残缺配置);列表中全部文件都不可读 → 视为无文件部署,降级为仅刷新 admin.html 并告警。
  - **权限注意**:启动时的 env 注入由 systemd(root)完成,而重载由服务运行用户自己读文件——若日后给 unit 加 `User=`,该用户必须对列表内**所有**文件有读权限,否则启动正常但重载永远失败(文档写明)。
  - `buildConfig` 成功 → 单次赋值替换全局 `config`,记日志(端点/后端数量;若 LISTEN_* 与启动值不同,提示需重启才能生效);失败 → 保留旧配置,记错误日志。
  - handler 全程 try/catch(异常不能带崩进程,unit 有 `Restart=on-failure`);重载期间再来的 SIGHUP 合并为一次挂起重载。
  - 已知语义:env 文件中**删除**某行不会回退到默认值(启动快照仍在),显式改值或重启才回退;文档写明。

### 3. systemd 单元

```ini
EnvironmentFile=/opt/impersonator/impersonator.env
EnvironmentFile=/etc/impersonator/endpoints.env            # 可选拆分,按部署实际增删
Environment=ENV_FILE=/opt/impersonator/impersonator.env:/etc/impersonator/endpoints.env
ExecReload=/bin/kill -HUP $MAINPID
```

`EnvironmentFile=` 各行与 `ENV_FILE` 列表必须保持一致(启动注入与重载重读同一组文件,顺序一致);`systemctl reload impersonator` 即可用。启用需更新 unit + `systemctl daemon-reload` + 重启一次(此后改配置不再重启);README 部署信息同步更新,并注明:未升级的旧版本进程无 SIGHUP handler,直接 `kill -HUP` 会按信号默认行为终止进程,升级部署前勿手动发 HUP。

### 4. 文档

- `impersonator.env.example`:头注明可重载项/不可重载项、值引用规则、ENV_FILE 多文件拆分用法;LOG_* 行内注释改为独立行注释(消除两套解析器对行内注释的分叉风险)。
- 推荐拆分与权限布置示例(写进 README):`impersonator.env`(LISTEN/LOG/ADMIN_PASSWORD/BACKENDS,root 属主严格权限)+ `endpoints.env`(仅 ENDPOINTS,交给常维护端点的人写),并说明端点维护者可改写端点/映射/入口凭据,但读不到也改不了后端凭据;`/_admin` 脱敏视图同样不泄露。
- README(中/英)部署信息与管理章节补 reload 用法与语义、`User=` 部署下服务用户对全部文件需有读权限的注意点。

## 留给实现者的点

- `parseEnvFile` 对转义引号(引号内再出现引号)按 systemd/shell 惯例处理,以现有示例文件全部语法为验收基准。
- 登录限流 `loginFailures` Map 为进程全局,重载不清空(保守方向,保留)。
- admin JWT 由口令派生,重载改 `ADMIN_PASSWORD` 后旧会话自然失效,符合预期,无需迁移。

## 测试

- `test-reload.js`(单元):parseEnvFile 引号/跨行/行内注释;多文件按序合并、后者覆盖前者;buildConfig 默认值、正则编译、坏 URL 抛错、responseModel 校验、/_admin 冲突警告。
- `test-reload-integration.js`(集成,spawn 真实服务,经 `ENV_FILE` 指向临时 env 副本):SIGHUP 后新端点生效;**只改端点文件、不动基础文件即可生效**(拆分场景);SSE 在途流跨重载完整走完;坏 JSON 重载后旧配置继续服务;列表中单文件读取失败时重载中止;全部文件缺失时降级;LISTEN_* 变更被忽略。
- 既有三个测试文件不回归。

## 规模

小改动:新增 `config.js` 与两个测试文件,改造 `impersonator.js`、unit、env 示例、README。
