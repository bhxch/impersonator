[English](README.en.md) | 简体中文

# Impersonator Proxy

AI 模型代理网关，支持多后端、多端点、模型映射和 Anthropic↔OpenAI 协议转换。

## 项目特点

与 cc-switch、magpie 等切换式工具不同（同一时刻全局只有一套端点配置生效），本项目以常驻服务形式**同时暴露多组映射端点**：

- 多组预设端点并存，启动具体 agent 前设置不同 env（如 `ANTHROPIC_BASE_URL` 指向不同入口）即可使用不同的预设端点
- 一台机器上不同会话可同时使用不同映射，互不干扰，无需来回切换配置
- 模型映射与 Anthropic↔OpenAI 协议转换均在网关侧完成，客户端无感
- 端点级 `responseModel` 选项可控制响应中的模型名透传上游真实名（默认）还是回写客户端请求名，直连与协议转换均支持
- 内嵌只读管理页面 `/_admin`：脱敏查看后端/端点配置，Playground 预览模型映射解析，可选口令保护

端点与映射的具体配置见 `impersonator.env.example`，多会话多端点的使用实践见
[docs/multi-session-best-practices.md](docs/multi-session-best-practices.md)。

## 管理页面

浏览器访问 `http://<host>:<port>/_admin`：

- **配置查看**：后端表格与端点卡片，所有 token 类字段（`apiKey` / `inboundBearer` / `inboundApiKey`）脱敏展示，完整值永不出服务端；`backend.target` 中的内嵌凭据同样被剥离
- **Playground**：选择端点、输入模型名，预览映射解析结果（命中的 pattern、目标后端、最终模型名、是否协议转换），不发真实请求，解析逻辑与代理行为一致
- **访问保护**：`ADMIN_PASSWORD`（可选）——配置后所有管理 API 需口令登录，JWT 会话（7 天，HttpOnly Cookie，作用域 `Path=/_admin`）；不配置则页面完全开放，**仅建议纯内网使用，经反向代理对外暴露时务必配置强口令**。登录失败有限流（同源 15 分钟内连败 5 次锁 5 分钟）。`ADMIN_COOKIE_SECURE=true` 可为会话 Cookie 加 `Secure` 标志（前置 TLS 反代时）

注意：`admin.html` 是运行期必须的页面文件，需与 `impersonator.js` 一起部署；文件缺失时管理页面不可用（启动与访问时有日志提示），代理功能不受影响。端点 `path` 以 `/_admin` 开头会与管理页面冲突，属配置错误。

端点与映射的具体配置见 `impersonator.env.example`，多会话多端点的使用实践见
[docs/multi-session-best-practices.md](docs/multi-session-best-practices.md)。

## 部署信息

- 运行时：Bun
- 管理：systemd (`systemctl restart/stop/status/reload impersonator`;`reload` 热重载配置,不中断在途请求)
- 日志:`journalctl -u impersonator`(重载审计日志——端点增删、鉴权变更——也在这里审查)

### 配置热重载

改配置后执行 `systemctl reload impersonator`(向进程发 SIGHUP):新配置对后续请求生效,在途流式请求不受影响;配置错误时保留旧配置并记日志,服务不受影响。可重载项见 `impersonator.env.example` 头部说明。

启用 reload(一次性):更新 `impersonator.service`(含 `Environment=ENV_FILE=...` 与 `ExecReload=/bin/kill -HUP $MAINPID`)→ `systemctl daemon-reload` → `systemctl restart impersonator` 一次,此后改配置不再需要重启。

⚠️ 未升级的旧版本进程没有 SIGHUP handler,直接 `kill -HUP` 会按信号默认行为终止进程——升级部署完成前勿手动发 HUP。

### 多文件拆分与权限

`ENV_FILE`(unit 中配置)支持冒号分隔多文件,**前者为准**:

- 第一项必须是 root 全信任文件:**全量承载敏感 key**(`BACKENDS`/`ADMIN_PASSWORD`/`LISTEN_*` 等,root 属主严格权限),且**不含 ENDPOINTS**;
- 其后可接可写文件,只放 `ENDPOINTS` 等非敏感 key,交给常维护端点的人(不同属主/权限);
- 同名改动与第一文件冲突时以前者为准——把 ENDPOINTS 加回第一文件即可随时收回端点管理权。

信任边界:端点维护者可在非敏感 key 范围内改端点/映射/入口鉴权(服务对外暴露时存在配额盗用风险),但覆盖不了 root 已定义的 key、定义不了敏感 key(违规放置会让重载被拒并在 `journalctl` 留日志)、读不到后端凭据(在后端文件中)。

注意:若 unit 配置了 `User=`,服务用户必须对 ENV_FILE 列表内**所有**文件有读权限——启动注入由 systemd(root) 完成,而重载由服务用户自己读文件,缺读权限会表现为"启动正常但重载永远失败"。

## 文件说明

| 文件 | 说明 |
|---|---|
| `impersonator.js` | 代理主程序（含 `/_admin` 管理路由） |
| `converter.js` | Anthropic↔OpenAI 协议转换模块 |
| `admin.js` | 管理页面纯函数模块（token 脱敏 / JWT 会话 / 映射解析） |
| `admin.html` | 只读配置管理页面（运行期必须，随主程序部署） |
| `config.js` | 配置解析与快照构建（env 文件解析 / 前者为准合并 / 配置校验） |
| `impersonator.env.example` | 配置示例（含注释说明） |
| `impersonator.service` | systemd 服务单元文件 |
| `test-converter.js` | 协议转换单元测试 |
| `test-admin.js` | 管理模块单元测试（含 admin.html 静态校验） |
| `test-admin-integration.js` | 管理页面集成测试（spawn 真实服务） |
| `test-reload.js` | 配置模块单元测试 |
| `test-reload-integration.js` | 配置热重载集成测试（spawn 真实服务 + SIGHUP） |
