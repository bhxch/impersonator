# 只读配置查看页面 + Playground 设计

日期：2026-11-30
状态：已确认

## 背景与目标

Impersonator 是常驻代理网关，配置（BACKENDS/ENDPOINTS）全部来自环境变量，运行期无法直观查看当前生效的端点与映射。本设计在服务内新增**只读**管理页面：

1. 查看后端与端点配置，所有 token 类字段脱敏展示，完整值永不出服务端。
2. Playground：选择端点、输入模型名，实时预览映射解析结果（不发真实请求）。
3. 访问保护：可选口令（`ADMIN_PASSWORD`），会话采用 JWT。

非目标：不支持在线修改配置；不做请求级测试；不做用户体系。

## 架构决策

- **主服务内嵌管理路由**：`impersonator.js` 请求入口最前端拦截 `/_admin` 前缀，进入独立管理分支后直接 return，不触碰代理匹配逻辑（端点匹配、body 解析、转发均不受影响）。
- **页面独立文件 `admin.html`**：部署在 `public/admin.html`（与 `src/` 同级），服务端按 `__dirname/../public/admin.html` 读取。
  > 口径订正(2026-12-11):本文原写"与 `converter.js` 同级"——那是 2026-12-06 目录重整**之前**的布局（`converter.js` 现已搬到 `src/`）。部署为目录级（systemd ExecStart 指向 /opt/impersonator）不变，多一个目录不改变部署习惯。页面为原生 HTML/JS/CSS，零依赖。
- 新增环境变量 `ADMIN_PASSWORD`（可选）：未配置则页面完全开放（内网可信模式）；配置后所有 `/api` 请求需有效会话。

## API 设计

| 路由 | 方法 | 说明 |
|---|---|---|
| `/_admin` | GET | 返回 admin.html |
| `/_admin/api/config` | GET | 脱敏配置 JSON |
| `/_admin/api/resolve` | POST | `{endpointPath, model}` → 映射解析结果 |
| `/_admin/api/login` | POST | `{password}` → 签发 JWT（HttpOnly Cookie） |

### JWT 会话

- 签发：HS256，密钥取 `sha256(ADMIN_PASSWORD)` 派生值（避免口令明文直接作 key）；payload 含 `iat`、`exp`（7 天）。
- 校验：验签 + 验 exp，失败或缺失返回 401；页面收到 401 显示口令输入框。
- 无状态：服务端不存会话，重启不掉登录；改口令即全体失效。
- 登录失败限流：按来源 IP 计数，15 分钟窗口内连续失败 5 次锁定 5 分钟（返回 429 + Retry-After），仅作用于 login 端点。
- 会话 Cookie 作用域 `Path=/_admin`（避免代理请求把会话令牌带给上游）；`ADMIN_COOKIE_SECURE=true` 可选加 `Secure` 标志。
- 实现用 Node 内置 `crypto` 手写签发/校验，不引依赖。

## 脱敏规则

脱敏对象仅三类：`backend.apiKey`、`endpoint.inboundBearer`、`endpoint.inboundApiKey`。

- JWT 形态（含两个 `.`）：保留 header 段 + 尾段末 4 位，payload 段整体掩码。
- 普通 token：复用现有 `maskToken` 语义（>8 位前 4 + `...` + 后 4；3~8 位前 2 + `...`；≤2 位整体掩码——回显前 2 位会等于回显完整值，违反"完整值永不出服务端"的不变式；空为"未配置"）。掩码结果保证不含完整原值。
- 其余字段（protocol、path、mappings 的 pattern/target_model、responseModel 等）明文返回。
- `backend.target` 经展示层剥离内嵌凭据（userinfo），口令不随页面外泄。

## Playground

- 端点下拉框（path + protocol 标注）+ 模型名输入框 → 调 `/_admin/api/resolve`。
- 服务端复用现有 `resolveMapping`（按 mappings 顺序首个命中），保证与代理行为一致。
- 返回并展示：命中规则 pattern（未命中则标注 default_backend 兜底）、target_backend、最终模型名（命中且 target_model 存在时为 target_model，否则原样）、是否触发 Anthropic→OpenAI 协议转换。
- 已知边角：代理在模型名来自 `x-model-id`/`x-model-name` 头且 body 无 `model` 字段时会按头中的名字选路但**不改写** body；Playground 按模型名输入预览，不覆盖这一差异。

## 页面结构

1. 口令框（401 时显示，登录后隐藏）。
2. 后端表格：id、target、protocol、apiKey 掩码、maxRetryAfter；无 apiKey 标注"透传模式"。
3. 端点卡片列表：path、protocol、default_backend、stripPathPrefix、responseModel、inboundBearer/inboundApiKey 掩码、mappings 明细表（pattern → target_backend / target_model）。
4. Playground 区。

样式：简洁单页，内联 CSS，跟随系统深浅色。

## 错误处理

- 管理分支内异常统一捕获，返回 JSON 错误，不影响主进程。
- `resolve` 入参缺失/端点不存在返回 400/404 语义化错误。
- admin.html 读取失败（文件缺失）返回 500 提示，不影响代理功能。

## 测试计划

用示例 env 启动服务，curl 验证：

1. `/_admin/api/config` 返回值中三类 token 均为掩码，无完整值泄漏。
2. `resolve` 各分支：命中映射 / 未命中走 default_backend / target_model 缺省保留原名 / 协议转换标注正确。
3. 设置 `ADMIN_PASSWORD` 后：未登录 API 返回 401 → login 签发 JWT → 带 Cookie 访问成功 → 篡改 JWT 返回 401 → 过期语义正确。
4. 不设 `ADMIN_PASSWORD` 时 API 直接放行。
5. 回归：`/glm` 等代理路径行为不变（401/404/转发逻辑不受 `/_admin` 分支影响）。
