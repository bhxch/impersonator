# Impersonator 配置热重载(SIGHUP + 多文件 env 分层)实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `systemctl reload`(SIGHUP)触发配置热重载,新配置对后续请求生效、在途流式请求零影响、失败保留旧配置;ENV_FILE 支持冒号分隔多文件分层,实现 BACKENDS 只读与 ENDPOINTS 可写的维护权限分离。

**Architecture:** 配置解析/预处理抽到新模块 `config.js`(`parseEnvFile` + `buildConfig`),返回不可变配置快照;`impersonator.js` 改为启动构建一次快照、每请求捕获快照(`const cfg = config`),SIGHUP 时同步重读文件列表、合并启动 env、重建快照、单次赋值替换。

**Tech Stack:** Bun 1.4.x / Node 兼容 API(`node:test`、`node:assert/strict`),零 npm 依赖。

**Spec:** `docs/superpowers/specs/2026-12-04-hot-reload-design.md`

## Global Constraints

- 零 npm 依赖:只 `require` Node 内置模块与 `./converter`、`./admin`。
- 重载全程同步(`readFileSync` + 同步解析);多次 SIGHUP 的合并依赖 OS 对标准信号的合并语义,不自行实现 debounce。
- 启动失败行为不变:坏配置 → 日志 + `process.exit(1)`;重载失败**永不**退出进程。
- **ENDPOINTS_FILE 绝不进入 systemd `EnvironmentFile=`**:systemd 注入会绕过进程侧 key 限权。
- 日志风格与现有一致:`[ISO8601] 中文描述`。
- 测试运行方式与现有一致:单元 `node --test test-reload.js`,集成 `node --test test-reload-integration.js`(需本机 bun)。
- 现行预处理逻辑(protocol 默认、正则编译、URL 拆解、responseModel 校验、/_admin 冲突警告)**原样搬移**,不改语义;仅"失败时 process.exit"改为"抛错,由调用方决定退出或保留旧配置"。

## Review Focus

按最可能咬人排序;每条已在对应任务中钉上测试:

1. **受限通道被绕过**(安全回归):可写文件混入 `BACKENDS` 等非法 key → 必须整体拒绝(重载中止/启动退出)而非忽略该 key 继续用其余部分;ENDPOINTS_FILE 若被加进 systemd `EnvironmentFile=` 会绕过限权 → Task 1 单测 + Task 4 集成钉死。
2. env 值含未加引号的 ` #`(如口令 `pass # word`)→ 行内注释剥离吞掉半截值;规则是"含 `#` 或空格的值必须加引号",解析器按"前置空白符后的 `#` 才是注释"实现 → Task 1 单测钉死剥离/保留边界。
3. CRLF 行尾(env 文件经 Windows 编辑器)→ 值尾残留 `\r` 使 `!== 'false'` 之外的严格比较失效 → Task 1 单测:`A=true\r\n` 解析为 `'true'`。
4. 多文件同 key 冲突 → ENV_FILE 列表后者覆盖前者;ENDPOINTS_FILE 受限结果最后叠加、优先于 ENV_FILE 同名 key → Task 4 集成。
5. 重载后 `/_admin` 脱敏视图仍反映新配置(admin API 走旧快照即缺陷)→ Task 4 集成:重载后带会话 GET `/_admin/api/config` 含新端点。
6. SIGHUP 连发/重载中再收 HUP → 服务不得崩溃、最终配置正确 → Task 4 集成:连发 3 次 HUP 后服务存活、新端点生效。

---

### Task 1: `config.js` 配置模块(env 解析 + 快照构建)

**Files:**
- Create: `config.js`
- Test: `test-reload.js`

**Interfaces:**
- Consumes: 无(独立模块;`/_admin` 冲突警告等日志直接 console)。
- Produces:
  ```js
  module.exports = { parseEnvFile, parseEndpointsFile, buildConfig };
  // parseEnvFile(text: string) -> Record<string,string>   无效行跳过,不抛错
  // parseEndpointsFile(text: string) -> Array<endpoint>   受限通道:仅允许 ENDPOINTS 一个 key,
  //   混入任何其他 key -> throw Error(消息含 key 名);ENDPOINTS 缺失或坏 JSON -> throw
  // buildConfig(env: Record<string,string>) -> {
  //   listen: { host: string, port: string|number },       // port 保持现行 `env.LISTEN_PORT || 80` 语义
  //   log: { modelMapping: boolean, protocolConvert: boolean, rateLimit: boolean },
  //   admin: { password: string, cookieSecure: boolean },
  //   backends: Record<string, backend>,                   // 预处理同现行:protocol 默认 'openai'、_protocol/_hostname/_port/_basePath
  //   endpoints: Array<endpoint>,                          // 预处理同现行:protocol 默认、mappings 正则编译、responseModel 校验、/_admin 冲突警告
  // }  // 任何无效输入 throw Error(由调用方决定退出或保留旧配置)
  ```

- [ ] **Step 1: 写失败测试 `test-reload.js`**

`node:test` + `node:assert/strict`,两个 describe:

`describe('parseEnvFile')`(每条一个 `it`):
1. 基本赋值与整行注释:`'A=1\n# 注释\n; 注释2\nB=2'` → `{A:'1',B:'2'}`
2. 行内注释: `'K=true   # 模型映射日志'` → `{K:'true'}`;行首 `#` 是值的一部分:`'H=#tag'` → `{H:'#tag'}`
3. CRLF: `'A=true\r\nB=2\r\n'` → `{A:'true',B:'2'}`
4. 单引号跨行(示例文件形态,含 `#` 原样保留):
   `"BACKENDS='{\n  \"a\": {\n    \"target\": \"https://x/api # o\"\n  }\n}'"` → 值为完整三行 JSON 串(内部 `#` 保留)
5. 双引号字面量(不展开变量、不处理转义):`'P="a #b  $X"'` → `{P:'a #b  $X'}`
6. 值裁剪与引号后残留忽略:`"  A=  x  \nB='y' 尾注\nC='z' # 注"` → `{A:'x',B:'y',C:'z'}`
7. 无 `=` 的非注释行跳过、空 key 跳过:`'garbage\n=a\n=b=1'` → `{}`(`'a'` 无 `=`、`''` 空 key)
8. 空 key:`'=v'` → `{}`(并入第 7 条即可)
9. 重复 key 后者覆盖:`'A=1\nA=2'` → `{A:'2'}`
10. 值含 `=`:`'U=a=b'` → `{U:'a=b'}`(按首个 `=` 切分)

`describe('buildConfig')`:
1. 默认值:`{}` → `listen` 为 `{host:'127.0.0.1', port:80}`,log 三项全 `true`,`admin.password === ''`、`cookieSecure === false`,`backends` 空对象、`endpoints` 空数组
2. 显式值:`{LISTEN_HOST:'0.0.0.0', LISTEN_PORT:'9000', LOG_MODEL_MAPPING:'false', ADMIN_PASSWORD:'p', ADMIN_COOKIE_SECURE:'true'}` → 各字段对应(port 保持字符串 `'9000'`,与现行 `server.listen` 用法一致)
3. 预处理搬移正确性:一个 backend(target `https://api.example.com/v1/`)+ 一个 endpoint(protocol 缺省、mappings pattern `'opus'`、responseModel 非法值 `'bogus'`)→ backend 得 `protocol:'openai'`、`_protocol:'https:'`、`_hostname:'api.example.com'`、`_port:'443'`、`_basePath:'/v1'`;endpoint 得 `protocol:'openai'`、`mappings[0].regex instanceof RegExp`、无 `responseModel` 属性
4. `/_admin` 冲突警告:临时替换 `console.warn` 收集调用,endpoint path `/_admin/x` → 警告内容含该 path;用完还原
5. 失败抛错(各一个 `it`,断言 `assert.throws`):BACKENDS 坏 JSON;backend.target 坏 URL(`':::'`);mappings pattern 坏正则(`'('`)
6. **引用完整性**:endpoint 的 `default_backend:'ghost'` 与 `mappings[].target_backend:'ghost'`(BACKENDS 无此 id)各自 `assert.throws`

`describe('parseEndpointsFile')`(受限通道):
1. 仅含 `ENDPOINTS='<json>'`(加注释与空行)→ 返回解析后的 endpoint 数组
2. 混入 `LISTEN_PORT=1` → `assert.throws`,错误消息含 `'LISTEN_PORT'`
3. 混入 `BACKENDS='{}'` → throws 且消息含 `'BACKENDS'`(堵洞回归:可写文件带 BACKENDS 必须被拒)
4. 无 `ENDPOINTS` key → throws;`ENDPOINTS` 坏 JSON → throws

- [ ] **Step 2: 运行确认失败**

Run: `node --test test-reload.js`
Expected: FAIL(`Cannot find module './config'`)

- [ ] **Step 3: 实现 `config.js`**

- `parseEnvFile`:逐字符扫描构造逻辑行(引号开启时跨行直到配对闭引号);整行注释(首个非空白字符为 `#`/`;`)跳过;按首个 `=` 切 key/value,无 `=` 或空 key 跳过;值处理:闭引号后剩余内容忽略;未加引号值剥离"前置空白符后的 `#`"起尾部、trim 两端空白(兼收 `\r`);单/双引号内部字面量原样(含换行与 `#`),无变量展开、无转义处理。
- `parseEndpointsFile`:先 `parseEnvFile`,校验解析结果的 key 集合 ⊆ `{'ENDPOINTS'}` 且含 `ENDPOINTS`,违规抛 `Error('受限文件仅允许 ENDPOINTS key,发现: <key 名>')`;取值 `JSON.parse` 得 endpoint 数组返回。
- `buildConfig`:从 `impersonator.js:12-88` **原样搬移**现行配置段(listen/log/admin 三组标量 + BACKENDS/ENDPOINTS JSON.parse + protocol 默认 + /_admin 警告 + RESPONSE_MODEL_MODES 校验 + 正则编译 + URL 拆解),把 3 处 `process.exit(1)`(JSON 解析、URL 解析)与坏正则路径改为 `throw new Error(带上下文的中文消息)`;`console.warn/error` 日志文案保持不变。新增**引用完整性校验**:endpoints 预处理完成后,逐一检查 `default_backend` 与各 `mappings[].target_backend` 均为 BACKENDS 自有属性(`Object.hasOwn`),否则 `throw new Error('端点 [<path>] 引用了未定义的后端 [<id>]')`。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test-reload.js`
Expected: PASS(全部用例)

- [ ] **Step 5: Commit**

```bash
git add config.js test-reload.js
git commit -m "feat(config): 新增 env 文件解析与配置快照构建模块"
```

### Task 2: impersonator.js 接入配置快照(纯重构,无行为变化)

**Files:**
- Modify: `impersonator.js`(现行配置段 `:12-88`、admin 路由 `:110-250`、主处理器 `:258-595`)

**Interfaces:**
- Consumes: Task 1 的 `require('./config')`(`buildConfig`、`parseEndpointsFile`)。
- Produces: impersonator.js 顶层 `let config`(快照,Task 3 的 SIGHUP 交换点)、`const startupEnv`(合并了受限通道的启动 env 快照,Task 3 复用)、`loadEndpointsOverride()`(每次调用重读 ENDPOINTS_FILE,返回 endpoint 数组或 undefined;失败抛错——Task 3 重载路径复用);请求处理器内 `const cfg = config` 约定;`handleAdminRequest(req, res, pathname, cfg)` 新签名(Task 3 复用)。

- [ ] **Step 1: 替换配置段**

删除 `impersonator.js:12-88` 全部模块级配置常量与预处理代码,改为:

```js
const configMod = require('./config');
// ENDPOINTS_FILE 受限通道:每次调用重读文件,仅认 ENDPOINTS key(非法 key 抛错,堵"可写文件覆盖只读 key"漏洞)
function loadEndpointsOverride() {
    const f = process.env.ENDPOINTS_FILE;
    if (!f) return undefined;
    return configMod.parseEndpointsFile(fs.readFileSync(f, 'utf8'));
}
let config; // 配置快照;SIGHUP 热重载时整体替换(Task 3)
let startupEnv;
try {
    const ep = loadEndpointsOverride(); // 失败抛错 → 启动退出
    const merged = { ...process.env, ...(ep && { ENDPOINTS: JSON.stringify(ep) }) };
    startupEnv = merged;
    config = configMod.buildConfig(merged);
} catch (e) {
    console.error(`[${new Date().toISOString()}] 配置解析失败: ${e.message}`);
    process.exit(1);
}
```

`ADMIN_HTML` 读取段(`:24-29`)保持不动。

- [ ] **Step 2: 全量替换引用(机械替换,不改逻辑)**

- `LISTEN_HOST`/`LISTEN_PORT`(`:592-594`)→ `config.listen.host` / `config.listen.port`
- `LOG_MODEL_MAPPING`/`LOG_PROTOCOL_CONVERT`/`LOG_RATE_LIMIT`(`:338,381,488`)→ `cfg.log.modelMapping` 等
- `ADMIN_PASSWORD`(`:121,188,204,210`)、`ADMIN_COOKIE_SECURE`(`:214`)→ `cfg.admin.password` / `cfg.admin.cookieSecure`
- `BACKENDS`/`ENDPOINTS`(`:223,230,300,313,361`)→ `cfg.backends` / `cfg.endpoints`
- 主处理器入口(`:258` 回调首行)加 `const cfg = config;`;admin 分支(`:268`)改传参:`await handleAdminRequest(req, res, pathname, cfg)`,`handleAdminRequest` 签名加 `cfg` 参数、内部用 `cfg.*`(限流 `loginFailures` Map 保持全局,不清空)

- [ ] **Step 3: 回归验证**

Run: `node --test test-admin.js && node --test test-admin-integration.js && node --test test-converter.js`
Expected: 全部 PASS(集成测试覆盖代理主路径、协议转换、admin 全接口,证明重构无行为变化)

- [ ] **Step 4: 启动失败行为抽查**

Run: `BACKENDS='{' LISTEN_PORT=18099 bun impersonator.js; echo "exit=$?"`(预期打印"配置解析失败"且 exit=1;用完确认无残留进程)

- [ ] **Step 5: Commit**

```bash
git add impersonator.js
git commit -m "refactor(proxy): 配置改为启动快照与请求级快照,为热重载铺路"
```

### Task 3: SIGHUP 热重载核心(单文件 + 失败保留旧配置)

**Files:**
- Modify: `impersonator.js`(Task 2 的 `let config` 附近新增重载逻辑)
- Test: Create `test-reload-integration.js`

**Interfaces:**
- Consumes: Task 1 的 `parseEnvFile`/`buildConfig`;Task 2 的 `let config`、`startupEnv`、`loadEndpointsOverride()`、`cfg` 约定。
- Produces: impersonator.js 顶层函数 `refreshAdminHtml()`、`reloadConfig()`;`process.on('SIGHUP', reloadConfig)` 注册。

- [ ] **Step 1: 写失败测试 `test-reload-integration.js`**

沿用 `test-admin-integration.js` 全套惯例(`node:test` describe/it、`findFreePort(18099)`、`waitFor`、echo 上游 mock、after 里 SIGTERM+兜底 SIGKILL),差异:

- 上游 mock 加 SSE 分支:`req.url.startsWith('/sse')` → `200 text/event-stream`,每 120ms 写一行 `data: {"n":i}\n\n`,写到 3 后 `end()`。
- 子进程 env 不再直接给 BACKENDS/ENDPOINTS,改传 `ENV_FILE` 指向临时目录(`fs.mkdtempSync(path.join(os.tmpdir(), 'imp-reload-'))`)下 `base.env`;测试用 `writeEnv(file, text)` 重写文件内容。env 文件文本形如(单引号跨行包 JSON,与示例文件同语法):

```js
const envText = (endpoints) =>
    `ADMIN_PASSWORD=integ-pass\n` +
    `BACKENDS='${JSON.stringify({ up: { target: `http://127.0.0.1:${echoPort}`, protocol: 'openai' } })}'\n` +
    `ENDPOINTS='${JSON.stringify(endpoints)}'\n`;
const child = spawn('bun', ['impersonator.js'],
    { env: { ...process.env, LISTEN_HOST: '127.0.0.1', LISTEN_PORT: String(port), ENV_FILE: `${tmp}/base.env` }, cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout 收集为数组(供日志断言);stderr.resume();
```

`describe('SIGHUP 热重载')` 用例:

1. **SIGHUP 后新端点生效**:初始 `ENDPOINTS=[{path:'/plain',default_backend:'up',protocol:'openai'}]`;`GET /plain/...` 经 echo 上游 200;重写 base.env 增加端点 `{path:'/extra',...}` → `hup()`(= `child.kill('SIGHUP')`)→ `waitFor` 内 `fetch(/extra/...)` 非 404 且上游记录新增。
2. **SSE 在途流跨重载完整走完**:发起 `fetch(/plain/sse)` 不 await,用 `res.body` reader 读到第一个 chunk 后 `hup()`(同配置重写即可),继续读尽;断言收到 n=1..3 全部 chunk 且流正常结束。
3. **坏 JSON 重载中止,旧配置继续服务**:重写 base.env 为含 `BACKENDS='{'` 的坏内容 → `hup()` → `/plain` 仍 200(旧端点)、`/extra` 仍非 404(旧配置未破坏);stdout 数组中存在匹配 `/保留旧配置/` 的行。
4. **ENV_FILE 全部缺失时降级**:把 base.env `renameSync` 走 → `hup()` → `/plain` 仍 200、`GET /_admin` 仍 200、stdout 存在匹配 `/均不可读|跳过配置重载/` 的行;(rename 回来供后续用例)。
5. **修改 admin.html 后重载页面刷新**(钉住 admin.html 重读):向 admin.html 追加注释 `<!--reload-marker-->` → `hup()` → `GET /_admin` 文本含 marker;还原文件 → `hup()` → marker 消失。

- [ ] **Step 2: 运行确认失败**

Run: `node --test test-reload-integration.js`
Expected: FAIL(用例 1 超时:SIGHUP 无 handler,配置不变)

- [ ] **Step 3: 实现重载逻辑**

`impersonator.js` 在配置段后新增(全部同步实现):

```js
const ENV_FILES = () => (process.env.ENV_FILE || path.join(__dirname, 'impersonator.env'))
    .split(':').map(s => s.trim()).filter(Boolean);

function refreshAdminHtml() { /* readFileSync 成功则覆盖 ADMIN_HTML,失败 console.warn 保留旧内容 */ }

function reloadConfig() {
    // 1. 逐文件 readFileSync + parseEnvFile,收集 successes 与 failures(`${path}: ${err.message}`)
    // 2. failures 非空且 successes 非空 → console.error(`配置重载中止,文件读取失败,保留旧配置: ...`) 直接返回
    // 3. successes 为空 → console.warn(`ENV_FILE 均不可读,跳过配置重载,仅刷新管理页面`) + refreshAdminHtml() 返回
    // 4. merged = { ...startupEnv };按序 Object.assign 各文件解析结果
    // 5. 受限通道:try { ep = loadEndpointsOverride() } catch → console.error(`配置重载中止,ENDPOINTS_FILE 读取失败,保留旧配置: ...`) 返回;
    //    ep 非空时 merged.ENDPOINTS = JSON.stringify(ep)(受限通道优先,覆盖 ENV_FILE 中的同名 key)
    // 6. try { const next = configMod.buildConfig(merged); ... } catch → console.error(`配置重载失败,保留旧配置: ...`) 返回
    // 7. next.listen 与 config.listen 不同 → console.warn(`监听配置变更需重启才能生效`);
    //    审计日志:对比 config.endpoints 与 next.endpoints 的 path 集合,打印 `端点变更: +/a -/b`(无变化则省略);
    //    对比各端点"有无 inboundBearer/inboundApiKey"的开关状态,变化的 path 打印 `鉴权变更: /a`;
    //    config = next; refreshAdminHtml();
    //    console.log(`配置已重载: ${next.endpoints.length} 个端点, ${Object.keys(next.backends).length} 个后端`);
}
process.on('SIGHUP', reloadConfig);
```

- [ ] **Step 4: 运行确认通过**

Run: `node --test test-reload-integration.js`
Expected: PASS(用例 1-5 全过)

- [ ] **Step 5: 回归 + Commit**

Run: `node --test test-admin-integration.js && node --test test-reload.js`
Expected: PASS

```bash
git add impersonator.js test-reload-integration.js
git commit -m "feat(reload): SIGHUP 触发配置热重载,失败保留旧配置"
```

### Task 4: 多文件分层与失败语义集成用例

**Files:**
- Test: Modify `test-reload-integration.js`(新增独立 describe 块,自带 before/after 与第二个子进程实例,模式同现有"登录失败限流"块)

**Interfaces:**
- Consumes: Task 3 全部产物(`reloadConfig` 行为、ENV_FILE 列表语义)。

- [ ] **Step 1: 写用例(先失败)**

新 `describe('多文件分层与失败语义')`:临时目录放 `base.env`(`ADMIN_PASSWORD=integ-pass`、`BACKENDS='...'`、`LOG_MODEL_MAPPING=true`、`ENDPOINTS='[{path:"/plain",...}]'`,root 全信任通道)与 `endpoints.env`(受限通道,**仅** `ENDPOINTS='[{path:"/plain",...},{path:"/extra",...}]'`);另放 `extra.env`(仅 `LOG_RATE_LIMIT=false`,用于 ENV_FILE 多文件用例)。子进程 env:`ENV_FILE=\`${tmp}/base.env:${tmp}/extra.env\``、`ENDPOINTS_FILE=\`${tmp}/endpoints.env\``,LISTEN_PORT 用 `findFreePort(18499)`。chmod 类用例以 `it(name, { skip: isRoot }, ...)` 跳过 root 环境(`process.getuid() === 0` 时 chmod 不拦截读取)。

1. **受限通道生效与优先级**:hup → `/extra` 生效(证明受限 ENDPOINTS 覆盖 base.env 的同名 key),`/plain` 仍服务;带会话 `GET /_admin/api/config` 的 endpoints 数组包含 `/extra`(钉 Review Focus 第 5 条);stdout 存在 `/端点变更: \+\//extra/`(审计日志,钉端点增删摘要)。
2. **堵洞回归:受限文件混入非法 key 被整体拒绝**:向 endpoints.env 追加 `BACKENDS='{"evil":{"target":"http://127.0.0.1:9"}}'` → hup → `/extra` 仍 200(旧配置未破坏)、stdout 存在 `/仅允许 ENDPOINTS/`;还原 endpoints.env → hup → 配置正常重载。(钉 Review Focus 第 1 条)
3. **ENDPOINTS_FILE 读取失败 → 重载中止**:`chmodSync(endpoints.env, 0o000)` → hup → `/plain` 仍 200、stdout 存在 `/重载中止/`;还原 0o644 → hup → 生效。
4. **ENV_FILE 部分文件不可读 → 重载中止**:`chmodSync(extra.env, 0o000)` → hup → `/plain` 仍 200、stdout 存在 `/重载中止/`;还原 → hup → 正常。
5. **ENV_FILE 全部不可读 → 降级**:base.env 与 extra.env 都 `chmod 0o000` → hup → `/plain` 仍 200、stdout 存在 `/均不可读|跳过配置重载/`;还原权限。
6. **LISTEN_PORT 变更被忽略**:base.env 写 `LISTEN_PORT=1` → hup → **旧端口**仍正常服务;stdout 存在 `/需重启/`。(LISTEN_PORT 写回原值)
7. **文件中删行不回退默认(启动快照保留)**:从 base.env 删掉 `ADMIN_PASSWORD=` 行(受限文件本就不能携带该 key)→ hup → 用原口令登录仍 200(值未被重置为空)。
8. **SIGHUP 连发不崩**(钉 Review Focus 第 6 条):连发 3 次 `child.kill('SIGHUP')` → `waitFor` `/extra` 仍服务且子进程 `exitCode === null`(存活)。
9. **ENV_FILE 列表空段容错**:spawn env 用 `ENV_FILE=\`${tmp}/base.env::${tmp}/extra.env:\`` 重启本 describe 的子进程(before 里直接如此传即可)→ hup → `/extra` 生效。

- [ ] **Step 2: 运行确认通过**

Run: `node --test test-reload-integration.js`
Expected: PASS(本块全部用例;若实现已天然满足,记录"测试先行验证通过"即可,无需改实现)

- [ ] **Step 3: Commit**

```bash
git add test-reload-integration.js
git commit -m "test(reload): 多文件分层与失败语义集成用例"
```

### Task 5: systemd 单元、env 示例与 README

**Files:**
- Modify: `impersonator.service`
- Modify: `impersonator.env.example`
- Modify: `README.md`、`README.en.md`(部署信息与管理页面章节)

**Interfaces:** 无代码接口;文案须与实现行为一致(可重载项 = BACKENDS/ENDPOINTS/LOG_*/ADMIN_PASSWORD/ADMIN_COOKIE_SECURE/admin.html;不可重载项 = LISTEN_*/代码版本)。

- [ ] **Step 1: 改 `impersonator.service`**

`[Service]` 段改为(保持现有其余行不动):

```ini
EnvironmentFile=/opt/impersonator/impersonator.env
# 可选拆分:ENV_FILE 可列多个 root 全信任文件(顺序即覆盖优先级,须与 EnvironmentFile= 各行对应)
# EnvironmentFile=/etc/impersonator/extra.env
# 可写端点文件走受限通道:由进程自行读取、只认 ENDPOINTS key;切勿加入 EnvironmentFile=
Environment=ENV_FILE=/opt/impersonator/impersonator.env
Environment=ENDPOINTS_FILE=/etc/impersonator/endpoints.env
ExecReload=/bin/kill -HUP $MAINPID
```

- [ ] **Step 2: 改 `impersonator.env.example`**

- 三个 LOG_* 行的行内注释改为独立行注释(消除与 reload 解析器的分叉)。
- 头部注释区新增一段:可重载项/不可重载项;`ENV_FILE` 用法(冒号分隔多文件、顺序即覆盖优先级、须与 unit 的 EnvironmentFile= 列表一致);`ENDPOINTS_FILE` 受限通道用法(**只认 ENDPOINTS key**,混入其他 key 重载会被拒,勿列入 unit 的 EnvironmentFile=);引用规则(值含 `#` 或空格必须加引号);删行不回退默认值的语义。
- 末尾追加注释掉的拆分示例块:`# ---- 可选拆分:端点单独放 endpoints.env(不同属主/权限,交给常维护端点的人;经 ENDPOINTS_FILE 引用)----` 及一段仅含 ENDPOINTS 的示例。

- [ ] **Step 3: 改 README.md / README.en.md**

- `部署信息`(`README.md:33`)扩为:管理命令含 `systemctl reload impersonator`(改配置后用,不中断在途请求);启用 reload 的一次性步骤(更新 unit → `systemctl daemon-reload` → 重启一次);警告:未升级的旧版本进程无 SIGHUP handler,直接 `kill -HUP` 会终止进程;`User=` 部署下服务用户须对 ENV_FILE 列表内**所有**文件及 ENDPOINTS_FILE 有读权限(启动注入走 systemd root,重载走服务用户);多文件拆分与权限布置建议(BACKENDS 等敏感项放 root 只读文件,ENDPOINTS 经 ENDPOINTS_FILE 单独放可写文件,**勿将可写文件列入 EnvironmentFile=**);**信任边界**:端点维护者可在已配置后端间改路由、可改/删入口鉴权(服务对外暴露时有配额盗用风险),但不能新增转发目标、读不到后端凭据、覆盖不了任何只读 key(混入非法 key 会让重载被拒并留日志);重载审计日志(端点增删/鉴权变更)可在 `journalctl` 审查。英文 README 对应章节同步翻译。
- `文件说明` 表(`README.md:41`)补 `config.js`(配置解析与快照构建)、`test-reload.js`、`test-reload-integration.js` 三行。

- [ ] **Step 4: 全量回归**

Run: `node --test test-reload.js && node --test test-reload-integration.js && node --test test-admin.js && node --test test-admin-integration.js && node --test test-converter.js`
Expected: 全部 PASS

- [ ] **Step 5: Commit**

```bash
git add impersonator.service impersonator.env.example README.md README.en.md
git commit -m "docs(deploy): systemctl reload 用法与多文件 env 权限指引"
```
