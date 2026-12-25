# Anthropic→Responses 协议转换与 Chat 出适配补全设计

日期：2026-12-25
状态：待批准

## 背景与问题

impersonator 目前的协议转换只有一条路：`endpoint.protocol === 'anthropic-compat'` 且 `backend.protocol === 'openai'`（`src/impersonator.js:1414,1569`）时，Anthropic Messages 入站请求被转换成 OpenAI Chat Completions（路径 `/messages` → `/chat/completions`），响应（非流式 JSON、SSE 流、错误体）再转回 Anthropic 形态。

现在要新增第二个出口协议：**Anthropic Messages 入 → OpenAI Responses 出**（`POST /v1/responses`），响应同样转回 Anthropic。用户已确认：

- Responses 出口打的是**第三方网关**（不是 OpenAI 官方直连），按 OpenAI Responses `/v1/responses` 的**标准公共子集**设计，响应侧按宽容解析对付三方网关常见的简化/缺省事件流；
- 原提议中的 Gemini 出口**放弃**；
- 对照 new-api、apisix 参考代码，顺带审查并补齐现有 Anthropic→Chat 出的适配缺口。

参考实现要点（调研结论）：

- new-api `relaykit/relayconvert` 对 Claude↔Responses 有**直连**转换：请求 `internal/claude_messages/to_oai_responses_req.go`；响应非流式 `internal/oai_responses/to_claude_messages_resp.go`、流式 `to_claude_messages_stream_resp.go`；公共 reasoning/usage/错误规则在 `reasoning/`、`internal/shared/claude/`。这是 Responses 方向映射基准。
- APISIX 的 `ai-protocols/converters/anthropic-messages-to-openai-chat.lua` 是 Anthropic→Chat 的完整参考（工具名清洗、内置工具过滤、头清理、结构化输出 strict 规范化等），但没有 Responses 转换；Gemini 支持只是 OpenAI 兼容端点，与本次无关。
- 关键差异：Responses API 的 tools 是扁平结构 `{type:'function', name, description, parameters}`；会话数组叫 `input`（元素是 message / function_call / function_call_output item）；系统提示叫 `instructions`；token 上限叫 `max_output_tokens`；推理是 `reasoning:{effort, summary}`；结构化输出是 `text.format`；流式事件以 `response.*` 命名、带 `output_index/item_id`。

## 目标、非目标、反目标

**目标**

1. 新增后端协议值 `openai-responses`（读取兼容别名 `responses`）。`anthropic-compat` 端点命中此类后端（含经 mapping 切换到的后端）时：
   - 请求体：Anthropic Messages → OpenAI Responses 请求；
   - 路径：`/messages` → `/responses`；鉴权：`x-api-key` → `Authorization: Bearer`（与 Chat 同）；
   - 响应：非流式 JSON、SSE 流、错误体均转回 Anthropic 形态；`count_tokens` 沿用本地估算；`responseModel: requested`、模型映射、峰值闸门、抓包、管理面照常工作。
2. 按 §8 清单补齐 Anthropic→Chat 出的 P0/P1 缺口（与 Responses 共用规则的部分一并抽取共用）。
3. 更新配置归一、管理台 Playground 徽标、查看器族识别权威信号、文档与 env 示例。
4. 单元测试、集成测试全绿；现有 Chat 行为只按清单有意修正，其余不变。

**非目标**

- 不做 Gemini 出口（已放弃）。
- 不做其他入站协议的转换（Chat/Responses 入站仍 `passthrough` 直连）。
- 不引入 new-api 式格式矩阵 / 通用 IR / 多跳转换框架。
- 不做 Responses 内置工具（`web_search` 等）与 Anthropic server tools 的互转；不做 citations/annotations 映射（见「已知损失」）。
- 不依赖 Responses 服务端状态（不发 `previous_response_id`，不读/不回传 reasoning 历史）；不改 passthrough 直连语义；不改 peak / mapping / reload 语义。
- 不改 `max_tokens` 的转发口径（仍发 `max_tokens`，不切 `max_completion_tokens`，见 §8 P2）。

**反目标（不能出现）**

- 向 Responses 上游发送标准之外的字段，或依赖官方私有参数（如 `include`、`truncation`、`service_tier` 之外的 OpenAI 内部字段）导致三方网关 400。
- 宽容解析丢正文、重复正文，或流以一个不完整的事件序列结束（缺 `message_start`、缺 `content_block_stop`、缺 `message_delta`/`message_stop`）；错误必须走 Anthropic `event: error` 或 JSON 错误体。
- 转换不改变直连（passthrough）路径已有的字节级行为；抓包四侧记录语义不变。

## 方案对比与选型（用户已拍板：A）

| 方案 | 做法 | 取舍 |
|---|---|---|
| **A（选中）** 单跳直连 + 按 `backend.protocol` 分派 | 新增直连的 Anthropic↔Responses 请求/响应/流转换；`backend.protocol` 取值决定转换目标；Chat 转换保留并补缺 | 保真最高；new-api 本方向就是直连；改动集中在转换器与接线；两套目标各写一份转换，共用 usage/错误/工具名/SSE 基础件 |
| B 两步拼接 | Claude→Chat 复用现有转换，再 Chat↔Responses | 省代码但 thinking/reasoning、tool_result 媒体、usage 缓存口径、stop_reason 折返丢信息（new-api 对两跳组合自评 discouraged） |
| C 格式矩阵框架 | new-api relayconvert 式格式注册表与步进链 | new-api 该包约 2.2 万行，本项目只有 Anthropic 入站与 passthrough 两类入口，绝大多数组合用不到，成本远超需求 |

## 用户已拍板 / 设计者自定

**用户拍板**

1. 放弃 Gemini，只做 Anthropic 入→Responses 出 + Chat 出补全。
2. 方案 A：单跳直连，按 `backend.protocol` 分派。
3. Responses 出口是第三方网关，按 `/v1/responses` 设计。

**设计者自定（可被纠正）**

1. 后端协议值定为 `openai-responses`，读取兼容别名 `responses`（`config.js` 归一为 `openai-responses`）；`openai`/`anthropic`/`openai-responses` 之外的未知值保持现状（不转换）。
2. 请求固定发送 `store: false`：本代理无状态、客户端每轮送全量历史，不依赖服务端会话保存（三方 Codex 类网关也普遍要求/接受此字段）。
3. 请求字段取「标准公共子集」：`model / instructions / input / tools / tool_choice / parallel_tool_calls / max_output_tokens / temperature / top_p / stream / store / reasoning / text.format / user / service_tier / metadata`；不发 `include`、`truncation`、`previous_response_id`、`background` 等。`metadata.user_id → user` 与 Chat 同口径（不整包转发 metadata）。
4. 响应解析按宽容原则：事件缺失/简化/只有终态都能拼出合法 Anthropic 流（§5 事件表 + 兜底规则）；非流式忽略未知 output item。
5. `content_filter` 的 stop_reason 定为 `refusal`（new-api 口径；现有 Chat 是 `end_turn`，一并改）；`finish_reason: 'stop'` 但已有 tool_calls 时判 `tool_use`。
6. Chat 缺口分两批：P0/P1 纳入本次，P2 留档不做（§8）。
7. thinking 块统一补 `signature: ""`（非流式块与流式起始块），与 APISIX 一致，满足严格要求该字段的 SDK。
8. 错误体统一由共享的 `convertUpstreamErrorToAnthropic` 处理：未知 `error.type` 按 HTTP 状态归一到 Anthropic 合法类型集合，保留上游 message。
9. 转换（两个目标）时清理 Anthropic 特征请求头：删除 `anthropic-version`、`anthropic-beta`、`x-stainless-*`，并在有 `Authorization` 时删除 `x-api-key`；`accept-encoding` 维持现有删除行为。
10. 代码布局：新建 `src/converters/` 目录（`shared.js` / `chat.js` / `responses.js`），`src/converter.js` 保留为公共入口（re-export，原有导出与签名兼容，避免测试与调用方大改）。
11. `stream === true` 且上游以 2xx 返回错误体时，回 HTTP 2xx + 单条 SSE `event: error`（不补 message_start）；`status >= 400` 一律回 JSON 错误体（两者 SDK 各自能正确抛错，见 §7）。
12. `service_tier` 做取值映射：`auto`→`auto`、`standard_only`→`default`，其它值不转发（避免 strict 网关 400）。

## 详细设计

### 1. 配置与分派

- `src/config.js`：后端协议归一新增别名 `responses` → `openai-responses`（与端点协议归一同一位置，`PROTOCOL_ALIASES` 旁边）。`backends[id].protocol` 缺省仍为 `openai`；不做强校验（未知值＝不转换，现状）。
- 新增分派函数（`src/converters/shared.js` 或 `src/converter.js` 导出）：

```js
// null | 'chat' | 'responses'
function conversionTarget(endpoint, backendConfig) {
    if (!endpoint || endpoint.protocol !== 'anthropic-compat' || !backendConfig) return null;
    if (backendConfig.protocol === 'openai') return 'chat';
    if (backendConfig.protocol === 'openai-responses') return 'responses';
    return null;
}
```

- `src/impersonator.js` 接线（全部把布尔 `needsConversion` 改为 target）：
  - `defaultConverts`（`needsBody` 判定，:1414）→ `conversionTarget(endpoint, defaultBackendCfg) !== null`；
  - `[C-2]`（:1569）→ `const convTarget = conversionTarget(endpoint, backendConfig)`；`needsConversion = convTarget !== null`（后续分支可沿用布尔或直接用 target）；
  - 请求转换（:1596-1603）：按 target 选 `convertAnthropicToOpenaiRequest` / `convertAnthropicToResponsesRequest`；
  - 路径（:1637-1639）：`targetPath.replace(/\/messages$/, convTarget === 'chat' ? '/chat/completions' : '/responses')`；
  - 鉴权（:1658-1674）：两个目标走现有 `x-api-key`→`Authorization: Bearer` 同一逻辑；
  - `count_tokens`（:1589）：条件改为 `needsConversion`（已覆盖两个目标），逻辑不变；
  - 响应出口（:1940 起）：按 target 选 Chat 或 Responses 的流式/非流式/错误转换；出口形态判定见 §7；
  - 日志（:1603）：按目标输出 `Anthropic→OpenAI Chat` / `Anthropic→OpenAI Responses`；`capture.protocolConverted` 仍为布尔。
- `src/admin.js` `resolvePlayground`：`protocolConversion` 改为 `conversionTarget(...) !== null`（覆盖两个目标），新增返回 `conversionTarget`（`'chat'`/`'responses'`/`null`）；`buildSanitizedConfig` 的 `protocol` 原样透出（前端只展示）。
- `public/admin.html`：Playground 徽标按 `conversionTarget` 显示 `Anthropic → OpenAI Chat 协议转换` / `Anthropic → OpenAI Responses 协议转换`；后端表格直接显示 protocol 值，无需改；注释里 `cfgBackendProtocols` 取值说明补 `openai-responses`。
- `src/viewer/families.js` `detectFamilyForSide`（:299-320）：`side==='upstreamRequest'` 时新增 `backendProtocol === 'openai-responses'` → `'openai-responses'`；其余不变。查看器里 `openai-responses` 族的请求/响应/SSE 组装解析器**已经存在**，直接复用，不新增族。
- `impersonator.env.example`（后端 `protocol` 注释与示例）与 `README.md` / `README.en.md`：补 `openai-responses` 取值、转换触发条件、已知损失。

### 2. 出站路径、鉴权与请求头

- 路径：沿用 `[D]` 现有拼接（`stripPathPrefix` + `backend._basePath`），在 `[D-1]` 把结尾 `/messages` 换成 `/responses`（Chat 仍 `/chat/completions`）。典型：客户端 `POST /anthropic/v1/messages` → 后端 target `https://gw.example/v1` → `POST /v1/responses`。查询串原样保留。
- 鉴权：与 Chat 相同——`backend.apiKey` 或透传的客户端 `x-api-key` 有其一且无 `Authorization` 时，转成 `Authorization: Bearer <key>` 并删除 `x-api-key`。third-party 网关按 Bearer 鉴权。
- 请求头清理（两个转换目标共用，§用户自定 9）：
  - 删除 `anthropic-version`、`anthropic-beta`、所有 `x-stainless-*`（大小写不敏感前缀）；
  - 只要出站已有 `Authorization` 就删除 `x-api-key`（覆盖客户端同时带两种头、或后端 apiKey 注入的情形）；
  - `accept-encoding` 维持现有「转换时删除」；`content-length` 按转换后字节重算（已有）；其余 hop-by-hop 规则不变。
- `isJsonPost`/`needsBody` 判定不变（转换端点必读 body）。

### 3. 请求转换：Anthropic Messages → Responses（`convertAnthropicToResponsesRequest(body, ctx)`）

整份转为白名单对象（未知字段丢弃）。`body.model` 已由现有 mapping 流程替换为目标模型名。

**顶层字段**

| Anthropic | Responses | 说明 |
|---|---|---|
| `model` | `model` | 原样（已含映射替换） |
| `system` | `instructions` | 字符串原样；块数组只拼接 `type==='text'` 的文本（`anthropicSystemText` 口径，`\n` 连接）；空则不发 |
| `messages` | `input` | 见下；恒为数组 |
| `tools` | `tools` | 见下；转换后为空则整个字段省略 |
| `tool_choice` | `tool_choice` + `parallel_tool_calls` | 见下；仅在有有效 tools 时下发 |
| `max_tokens` | `max_output_tokens` | 数字时原样 |
| `temperature` / `top_p` | 同名 | 数字时原样 |
| `stream` | `stream` | 布尔原样；**不发** `stream_options`（Responses 终结事件自带 usage） |
| — | `store: false` | 固定（§用户自定 2） |
| `thinking`（+ `output_config.effort`） | `reasoning` | 见下 |
| `output_format` / `output_config.format` | `text.format` | 见下；两者皆无则不发明细 |
| `metadata.user_id` | `user` | 仅字符串时（与 Chat 同口径） |
| `service_tier` | `service_tier` | 按映射表转发：`auto`→`auto`、`standard_only`→`default`，其它值不转发（Anthropic 与 OpenAI 取值集不同，原样发会被 strict 网关 400；§8 C12） |
| `stop_sequences` | — | Responses 无等价，丢弃（见「已知损失」） |
| `top_k` / `cache_control` / `context_management` / `mcp_servers` / `container` 等 | — | 丢弃 |

**messages → input**

按消息顺序、块顺序遍历；`content` 为字符串时输出 `{role, content}`（字符串原样）。`content` 为数组时：

- 连续的「内容块」（text / image / document）累积成当前消息 item 的 `content` 数组；遇到 `tool_use` / `tool_result` 时先把已累积的内容 flush 成 `{role, content:[...]}` 消息 item，再输出对应的独立 item——保持原始块顺序。
- 消息 `role` 取原值（`user` / `assistant` / `system`；空 role 跳过）。
- 内容块映射：
  - `text` → `{type: role === 'assistant' ? 'output_text' : 'input_text', text}`；丢弃 `cache_control` / `citations`。
  - `image`：`source.type==='base64'` → `{type:'input_image', image_url:'data:<media_type>;base64,<data>', detail:'auto'}`；`source.type==='url'` → `{type:'input_image', image_url:<url>, detail:'auto'}`；其它（如 Files API 的 `file`）→ 跳过该块（不产出坏字段）。
  - `document`：`source.type==='text'` → `{type:'input_text', text:<source.data>}`；`source.type==='base64'` → `{type:'input_file', file_data:'data:<media_type>;base64,<data>', filename:<block.title || 'document'>}`；`source.type==='url'` → `{type:'input_file', file_url:<url>}`（标准 Responses `input_file` 的 URL 字段是 `file_url`，`file_data` 只放 base64 / data URL）；其余跳过。
  - `tool_use` → `{type:'function_call', call_id:<block.id>, name:<sanitizeName(block.name)>, arguments: JSON.stringify(block.input ?? {})}`（`input` 缺失/null → `'{}'`）。
  - `tool_result` → `{type:'function_call_output', call_id:<block.tool_use_id>, output:<string | parts[]>}`：
    - 字符串 content 原样；数组 → 逐个块转成 parts：`text`→`input_text`、`image`→`input_image`（同 image 规则）、`document`→`input_file`（同 document 规则）、`tool_reference`→`input_text '[tool_reference] <tool_name>'`（沿用现有文本约定）、其它块→`input_text '[' + type + ']'` 占位。
    - 若 `is_error === true`，按现有 Chat 约定加错误前缀：字符串输出以 `'[tool_error]\n'` 开头；parts 数组在首位插入 `{type:'input_text', text:'[tool_error]'}`。
    - 数组转完为空则输出空串。
  - `thinking` / `redacted_thinking` → 跳过（历史推理不回传）。
  - 其它未知类型 → 跳过。
- 所有块都跳过的消息不产生 item；末尾 flush 剩余内容。

**tools / tool_choice**

- 只保留「函数工具」：`typeof tool.name === 'string'` 且 `tool.input_schema` 是对象；无 `input_schema` 的 server/built-in 工具（`web_search_*`、`computer_*`、`bash_*`、`text_editor_*`、`code_execution_*` 等）跳过。转换后 `tools` 为空数组则省略 `tools` 字段。
- 每个函数工具 → `{type:'function', name:<sanitizeName(name)>, description?, parameters:<input_schema>}`（`description` 非空才带；`strict`/`defer_loading`/`cache_control`/`input_examples` 不转发）。
- `tool_choice`（仅当最终有 tools）：
  - `'auto'` 或 `{type:'auto'}` → `'auto'`；`'any'` 或 `{type:'any'}` → `'required'`；`'none'` 或 `{type:'none'}` → `'none'`；
  - `{type:'tool', name}` → `{type:'function', name: sanitizeName(name)}`；若该名字不在最终 tools 里 → 整个 `tool_choice` 省略；
  - `{... , disable_parallel_tool_use: true}` 且 choice 不是 `none` → `parallel_tool_calls: false`（默认省略，即上游默认 true）。

**thinking → reasoning**

复用现有 `convertThinkingConfig(thinking, output_config)` 推导 `effort`（adaptive 取 `output_config.effort` 缺省 `medium`；enabled 按 budget 分档 1024/2048/4096 → minimal/low/medium/high；disabled → 无）。有 effort 时输出：

```json
"reasoning": { "effort": "<effort>", "summary": "detailed" }
```

`summary: 'detailed'` 是为了让上游在 output 里给出 reasoning summary（供转成 thinking 块）；disabled/无 thinking 时不发 `reasoning`。

**结构化输出**

与 Chat 完全同源：`output_format` 优先，否则 `output_config.format`；仅 `type==='json_schema'` 且 schema 为非空对象时，复制后 `normalizeStrictSchema`，输出：

```json
"text": { "format": { "type": "json_schema", "name": "structured_output", "schema": <规范化后>, "strict": true } }
```

（`text` 下仅放 `format`；如将来有 `text.verbosity` 另行设计。）

**工具名清洗（Chat/Responses 共用，见 §8 C7）**

`sanitizeToolName(name, ctx)`：满足 OpenAI 约束 `^[a-zA-Z0-9_-]{1,64}$` 则原样；否则 `name.replace(/[^a-zA-Z0-9_-]/g,'_')` 后若超长/含非法字符 → 取前 55 字符 + `'_'` + `sha256(原名).slice(0,8)`（总长 64），并在 `ctx.toolNameMap`（sanitized → 原名）登记用于响应还原。所有工具定义名、`tool_choice.name` 经同一映射。

**转换上下文 `ctx`**

每个发生转换的请求创建 `const convCtx = {}`（仅在转换路径分配）。请求转换器向 `convCtx.toolNameMap`（Map）写入映射；响应转换器/流式转换器的 `tool_use.name` 经 `restoreToolName(name, ctx)` 还原（查不到则原样）。签名向后兼容：请求转换器第二参可选，响应/流式转换器第三参可选。

### 4. 非流式响应转换：Responses JSON → Anthropic message（`convertResponsesToAnthropicResponse(resp, model, ctx)`）

`resp` 为上游 JSON 对象；`model` 为可选覆盖（`responseModel=requested` 时传客户端请求名；缺省用 `resp.model`，与现有 Chat 转换器同签名习惯）。

**content**

遍历 `resp.output`（缺失/非数组按空数组）：

| output item | 产出 Anthropic content block |
|---|---|
| `type==='reasoning'` | 取文本：优先 `item.content[].text` 拼接（`reasoning_text`），为空则 `item.summary[].text` 拼接（`summary_text`），以 `\n` 连接；非空 → `{type:'thinking', thinking:<text>, signature:''}`；空则跳过 |
| `type==='message'` | 遍历 `item.content[]`：`output_text` → `{type:'text', text}`（`annotations` 忽略，见「已知损失」）；`refusal` → `{type:'text', text: part.refusal ?? part.text ?? ''}`；其它忽略 |
| `type==='function_call'` | `{type:'tool_use', id: item.call_id || item.id || 'toolu_<uuid>', name: restoreToolName(item.name), input: parseArguments(item.arguments)}` |
| `custom_tool_call` / `web_search_call` / 其它 | 忽略 |

`parseArguments(raw)`：`JSON.parse(raw)` 成功且为纯对象（`typeof === 'object' && !Array.isArray && !== null`）→ 原值；否则 `{}`（与现有 Chat 口径一致，不让坏 JSON 中断转换）。

没有任何 content block 时补一个 `{type:'text', text:''}`（Anthropic message 内容不为空）。

**stop_reason**

| 条件 | stop_reason |
|---|---|
| `status === 'completed'`（或 status 缺失），output 中有 `function_call`（即产出过 tool_use） | `tool_use` |
| `status === 'completed'` 且无 tool_use | `end_turn` |
| `status === 'incomplete'` 且 `incomplete_details.reason === 'max_output_tokens'` | `max_tokens` |
| `status === 'incomplete'` 且 `incomplete_details.reason === 'content_filter'` | `refusal` |
| 其它 incomplete / failed / cancelled | `end_turn`（body 带 `error` 时走错误分支，不进此函数） |

`stop_sequence` 恒 `null`。

**usage**

```js
const u = resp.usage || {};
const input = num(u.input_tokens);
const cached = num(u.input_tokens_details?.cached_tokens);
const output = num(u.output_tokens); // 含 reasoning 输出（output_tokens_details.reasoning_tokens），与 Anthropic 把 thinking 计入 output 的口径一致
usage = {
    input_tokens: Math.max(0, input - cached), // Responses 的 input_tokens 是含缓存的总数，Anthropic 语义要扣除（同 buildAnthropicUsage 注释）
    cache_creation_input_tokens: 0,            // Responses 无 cache-write 计数
    cache_read_input_tokens: cached,
    output_tokens: output,
};
```

**其余字段**

`id: 'msg_' + uuid24`（与 Chat 同，合成 Anthropic 形态 id）、`type:'message'`、`role:'assistant'`、`model: model || resp.model`、`stop_reason`、`stop_sequence: null`、`usage`。

**错误分支**：`proxyRes.statusCode >= 400 || resp.error` → `{ type:'error', error:{ type, message } }`（§6 共享错误转换），HTTP 状态码保持上游值。

### 5. 流式响应转换：Responses SSE → Anthropic SSE（`createAnthropicResponsesStreamTransformer(model, inputTokens, ctx)`）

一个 `Transform` 流，输入上游 SSE 字节流，输出 Anthropic SSE 事件流（`formatSSE`）。帧解析复用现有 Chat transformer 的做法：Buffer 累积、按 `\n\n` 切块、跨 chunk UTF-8 安全；解析每块时收集 `event:` 行（可缺省）与一条或多条 `data:` 行（支持 `data:` 无空格；多条按 SSE 规范以 `\n` 连接），`data === '[DONE]'` 触发收尾；JSON 解析失败的块跳过；其余行（注释/心跳）忽略。**事件类型取 `json.type`，缺失时退回 `event:` 行名**（三方网关两种写法都有）。

**状态**

- `msgId`、`sentStart`、`upstreamModel`、`done`；
- `blocks`：按 `item_id`（缺失退回 `output_index`）索引的内容块记录 `{ index, kind:'text'|'thinking'|'tool_use', emittedText?, emittedArgs?, opened, closed, meta }`；`text` 块在存在多个 content part 时按 `(item_id, content_index)` 细分；
- `openBlocks`：未关闭的 Anthropic 块下标集合（并行 tool 块可同时打开，同现有 Chat transformer 的 `openBlocks` 模式）；
- `nextIndex`：Anthropic content block 序号（从 0 递增，按创建顺序分配）；
- `pendingArgs`：`item` 元数据未到时的 arguments 分片暂存（按 item key）；
- `finalResponse`：`response.completed/incomplete` 的 response 对象；
- `lastStopReason`、`sawToolUse`。

`message_start` 懒发：收到 `response.created`（或首个需要产出内容的事件）时发一次，形状与现有 Chat transformer 相同：

```json
{"type":"message_start","message":{"id":"<msgId>","type":"message","role":"assistant","content":[],"model":"<覆盖名 || 上游名 || unknown>","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":<inputTokens||0>,"output_tokens":1}}}
```

上游名从事件里的 `response.model`（`response.created` / `response.completed` 等）或顶层 `model` 捕获；`model` 参数非 null（`responseModel=requested`）时固定用该名，不跟随。

**事件映射表**

| 上游事件（`type` 或 event 行） | 动作 |
|---|---|
| `response.created` / `response.in_progress` | 记录 `response.model`/usage；发 `message_start`（懒发一次） |
| `response.output_item.added` | 记下 `item_id`/`output_index` 的元数据（item.type、call_id、name 等）；`function_call` → 开 `tool_use` 块（`content_block_start`：id=call_id||item.id||`toolu_<uuid>`，name=restoreToolName(name)，input={}），flush 该 item 暂存的 `pendingArgs`；`reasoning` → 只记元数据、**不开块**（与 `message` 同：等首个非空文本 delta/done 再懒开 thinking 块，避免空 thinking 块；与非流式「空则跳过」一致） |
| `response.content_part.added` | part 为 `output_text`/`refusal` 时确保对应 text 块已开 |
| `response.output_text.delta` / `response.refusal.delta` | 确保 text 块已开；发 `content_block_delta` `text_delta`（`delta` 非空）；累计 `emittedText` |
| `response.output_text.done` / `response.refusal.done` | 兜底：若该 part 没收到过 delta 且 `text` 非空 → 发一次 `text_delta`；若已有 delta 且 `text` 以 `emittedText` 开头且更长 → 补发剩余后缀；否则忽略（不重复正文） |
| `response.function_call_arguments.delta` | 开块元数据未到 → 暂存 `pendingArgs`；已开块 → 发 `input_json_delta`（`partial_json: delta`），累计 `emittedArgs` |
| `response.function_call_arguments.done` | 兜底：没发过任何 args delta 且 `arguments` 非空 → 一次性发 `input_json_delta`（`partial_json: arguments`） |
| `response.reasoning_summary_text.delta` / `response.reasoning_text.delta` | 确保 thinking 块已开；发 `thinking_delta`（`thinking: delta`）；累计 |
| `response.reasoning_summary_text.done` / `response.reasoning_text.done` / `response.reasoning_summary_part.done` | 兜底：没收到过 delta 则发整段 `text`（`thinking_delta`）；同一 reasoning item 的多段 summary 之间以 `\n\n` 分隔（若前一整段已发完且新段开始，首发时前缀 `\n\n`）；已收到 delta 则忽略 done 的全文 |
| `response.output_item.done` | 若该 item 从未开过块（网关只发 done）：按 item 内容补全——message → 开 text 块并一次性发其 `output_text/refusal` 文本；function_call → 开 tool 块并一次性发 `arguments`；reasoning → 提取文本非空才开 thinking 块并一次性发文本（为空则跳过、不产块）。若已开块：function_call 且未发过 args 则发 `item.arguments`；text/thinking 按 done 规则补齐后缀；然后 `content_block_stop` 关该块 |
| `response.completed` / `response.incomplete` / `response.done` | 吸收 `response`（output/usage/status/incomplete_details/model）；对 `output` 里尚未收尾的 item 按 `output_item.done` 同款补全并关块；关闭所有剩余 open 块；按 §4 规则定 stop_reason；发 `message_delta`（`delta:{stop_reason, stop_sequence:null}`，`usage`=§4 usage 规则；若完全无 usage 则 `{output_tokens:0}`）+ `message_stop`；标记 `done` |
| `response.failed` | 取 `response.error`（缺失则 `{message:'response failed', type:'api_error'}`）→ `event: error`（§6 映射）；标记 `done`（不发 message_delta/message_stop） |
| `error` 事件 / data 为 `{type:'error'}` / 顶层含 `error` | 同上，转 `event: error` 并终止（若流已 `done` 则忽略） |
| `response.output_text.annotation.added`、`response.content_part.done`、`response.reasoning_summary_part.added`、`ping`、未知 | 忽略 |
| `[DONE]` / 输入流 EOF（flush） | 若尚未 `done`：走 `response.completed` 的收尾逻辑，用 `finalResponse`（若有）或最后已知状态；`sentStart` 为假时也要先发 `message_start` 再 `message_delta` + `message_stop`（stop_reason 取 `lastStopReason || (sawToolUse ? 'tool_use' : 'end_turn')`，usage 无则 `{output_tokens:0}`） |

**块管理细则**

- Anthropic 块下标按创建顺序单调递增；同一 item 的同一 part 只会有一个块（重复 `output_item.added` 不重开）。
- thinking 块懒开：reasoning item 在没有任何非空文本前不建块；`output_item.done` / `completed` 时提取文本仍为空则整项跳过（不产出空 thinking 块）。
- 并行/交错 function_call：各 item 独立开块、独立收；流结束时全部关闭（按 index 升序发 `content_block_stop`）。
- 事件携带 `item_id` 缺失时用 `output_index` 作 key；两者都缺时用 `content_index`/单块退化。
- 文本/思考块的 done 兜底按「已发内容是否是 final 文本的前缀」判断，只发缺失后缀，避免重复。
- `event: error` 的 data 形状：`{type:'error', error:{type, message}}`，type 用过 §6 归一；该事件后不再发其他事件。

### 6. 共享错误转换（`convertUpstreamErrorToAnthropic(body, statusCode)`，替代/扩展现有 `convertOpenaiErrorToAnthropic`）

输入可能是：`{error:{type, message, code}}`、`{error:"字符串"}`、顶层 `{message}`、`{type:'error', error:{...}}`（流内）、`{type:'response.failed', response:{error:{code,message}}}`（归并到 error 后调用）。

- `message`：`error.message` → `typeof error === 'string' ? error : body.message` → `error.code` → `HTTP ${statusCode}` → `'Unknown error'`。
- `type`：取 `error.type`；若不属于 Anthropic 合法集合 `invalid_request_error | authentication_error | permission_error | not_found_error | request_too_large | rate_limit_error | api_error | overloaded_error`，则按 `STATUS_ERROR_MAP[statusCode]` 归一，仍无则 `api_error`。
- 输出 `{ type:'error', error:{ type, message } }`（现有形状不变）。HTTP 状态码由调用方保持上游值；流内错误走 `event: error` + 同 data。
- Chat 与 Responses 两个目标共用。

### 7. 转换出口形态判定（Chat/Responses 共用）

转换分支（`needsConversion` 为真）不再只看请求的 `stream` 标志，而是看**上游实际响应**：

- `upstreamIsSse = (proxyRes.headers['content-type'] || '').includes('text/event-stream')`。
- `stream === true && upstreamIsSse` → 流式出口：`proxyRes.pipe(transformer).pipe(res)`（现有链路），按 target 选 transformer。
- 其余 → 缓冲出口（收集完整 body 再处理）：
  - 解析失败（非 JSON 正文）→ 原样透传上游正文（现有 catch 行为）；
  - 解析成功且为错误体（`parsed.error` 或 `parsed.type==='error'`）：
    - `status >= 400` → Anthropic 错误 **JSON**（状态码保持；`content-type: application/json`）——流式 SDK 收到非 2xx 时按 JSON 错误体抛错，不需要 SSE；
    - `status < 400 && stream === true` → `HTTP <status>` + `content-type: text/event-stream`，只发一个 `event: error` 事件（data 为 §6 错误对象，**不补 message_start**；Anthropic SDK 遇 error 事件直接抛错，error 事件单独出现是合法终止）；
    - `status < 400 && stream !== true` → Anthropic 错误 JSON（状态码保持，同现有非流式行为）；
  - 解析成功且非错误：
    - `stream === true`（网关忽略 stream 回了 JSON 成功体）→ 用非流式转换器得到 message 后展开成完整 Anthropic SSE 事件序列（`message_start` → 每个 content block 的 `start/delta/stop` → `message_delta` → `message_stop`）发回，`content-type: text/event-stream`；helper `anthropicMessageToSse(message)` 放 shared，纯函数便于单测；
    - `stream !== true` → Anthropic message JSON（非流式转换器；`content-type: application/json`）。

这样同时修掉现有 Chat 的一个缺陷（stream 请求上游 4xx JSON 被当 SSE 空转、客户端拿到没有 message_start 的残缺流）。

### 8. Chat 出适配补全清单

每项标注现状位置（`src/converter.js`）与修法。P0/P1 纳入本次；P2 仅记录，不做。

**P0（正确性 / 主链路）**

| # | 缺口 | 现状 | 修法 |
|---|---|---|---|
| C1 | 流式请求的上游错误与流内错误被吞 | 转换分支在 `isStreaming` 时无条件 `pipe(transformer)`（`impersonator.js:1942-1954`）：上游 4xx JSON 被当 SSE 输入，finalize 发出无 `message_start` 的 `message_delta/message_stop`；流内 `data:{"error":...}` 因无 `choices` 被跳过（`converter.js:408`），流以 `end_turn` 正常收尾；零事件流 finalize 也缺 `message_start`（:373-385） | 按 §7 判出口；流内 error 对象 → `event: error` 并终止；finalize 前保证已发 `message_start` |
| C2 | stop_reason 判定不全 | `FINISH_REASON_MAP` 无 `function_call`；`finish_reason:'stop'` 但已产出 tool_calls 仍判 `end_turn`；`content_filter` → `end_turn`（:201-206, 316, 428） | 流式记录 `sawToolUse`，非流式看 content 有无 tool_use：有 tool_use 且 finish 为 `stop`/缺失 → `tool_use`；`function_call` → `tool_use`；`content_filter` → `refusal` |
| C3 | 非流式读取不健壮 | 非流式只认 `reasoning_content`，不认 OpenRouter 的 `message.reasoning`（流式两者都认，:296 vs :432）；`message.content` 是数组 part 时整数组塞进 `text`；`choices` 空/缺失直接抛错（:292） | 非流式补 `reasoning` 别名；content 为数组时拼接 `text` 字段；choices 缺失按空内容处理（补空 text） |
| C4 | tool_choice / tools 处理 | 对象式 `{type:'auto'\|'any'\|'none', disable_parallel_tool_use}` 返回 undefined（:190-199）；`disable_parallel_tool_use` 未转 `parallel_tool_calls:false`；无有效 tools 时仍发 tool_choice；无 `input_schema` 的内置/server 工具被当 function 工具发出（`parameters: undefined`，:175-185） | 对象式 tool_choice 与 `disable_parallel_tool_use` 支持；只保留有 `name` + 对象 `input_schema` 的函数工具，内置工具跳过；tools 为空省略 `tools`/`tool_choice`/`parallel_tool_calls`；`tool_choice` 指向未保留工具时省略 |
| C5 | tool_result 内媒体丢失 | `extractToolResultContent` 把 image/document 压成 `[image]` 占位文本（:80-101） | 按 new-api 口径：tool 消息只留文本（无文本且纯媒体时 `[image]` 占位；`is_error` 前缀保留）；image 块提取为紧随其后的 user 消息 `image_url` part（document 按 C8 处理）；多 tool_result 的媒体按出现顺序放进同一条后续 user 消息 |
| C6 | tool id 缺失 | 非流式 `id: tc.id` 可为 undefined（:306）；流式 `tc.id || ''`（:485） | 两处缺 id 时生成 `toolu_<uuid>`（new-api 同口径） |

**P1（保真度）**

| # | 缺口 | 修复 |
|---|---|---|
| C7 | 工具名不合 OpenAI 约束（非法字符 / 超 64） | 共享 `sanitizeToolName` + `ctx.toolNameMap`，Chat 与 Responses 同用；响应 `tool_use.name` 还原 |
| C8 | image 的 `source.type==='file'` 等不可表达源产出坏 `image_url`（url undefined）；document 块完全丢弃（:8-26） | image 不可表达源跳过（不再产出坏字段）；document：text→text part、base64 PDF→Chat `{type:'file', file:{filename:'document.pdf', file_data:'data:application/pdf;base64,...'}}`、Responses 走 §3 `input_file`、其余跳过 |
| C9 | 空内容 | 非流式无任何 content 块补 `{type:'text', text:''}`；只有 thinking 的 assistant 历史消息输出 `content: ''` 而非 `content: null`（`convertAssistantContent` :52-54） |
| C10 | 错误体转换加固 | §6 共享实现替换 `convertOpenaiErrorToAnthropic`（保持旧导出名/签名兼容） |
| C11 | thinking 块无 signature | 非流式 thinking 块补 `signature: ''`；流式 `content_block_start` 的 thinking 块补 `signature: ''`（:297, 441） |
| C12 | `service_tier` 未透传 | 共享映射后转发：`auto`→`auto`、`standard_only`→`default`，其它值不转发（Anthropic 与 OpenAI 取值集不同，原样转发会被 strict 网关 400） |
| C13 | 转换请求头泄 Anthropic 特征 | §2 头清理（两目标共用） |

**P2（本次不做，留档）**

- citations / annotations：Chat `message.annotations`、Responses `annotations(url_citation)` → Anthropic `citations` / `citations_delta`（依赖 web_search 场景）。
- Claude server tools ↔ Responses 内置工具（`web_search` 等）互转：本次直接跳过 server tools。
- `max_tokens` 与 `max_completion_tokens` 取舍：保持 `max_tokens`（兼容现有上游；APISIX 用 `max_completion_tokens` 的做法不采纳）。
- `top_k`、`cache_control`（Responses `prompt_cache_key` 等）语义映射：不转发。
- `redacted_thinking` / 真实 thinking signature 回传：无等价物。
- `assistant` 消息里 `tool_use` 与文本的严格块序（现 Chat 把所有 text 合起来 + tool_calls）：保持现状。

### 9. 管理面、查看器、抓包、文档

- 抓包：`protocolConverted` 布尔不变；`upstreamRequestBody` 已是转换后明文（Responses 请求体）、`clientResponseBody` 收集链路（流式 tee 在 transformer 上、非流式 `captureClientBody(responseStr)`）与目标无关，沿用。
- 查看器：`openai-responses` 族解析器已有；`detectFamilyForSide` 补 `openai-responses` 映射后，抓包记录的上游请求/响应自动走 Responses 族视图。
- `impersonator.js` admin 大 body 的 `X-Capture-Backend-Protocol` 响应头直接透传原始 protocol 值（含 `openai-responses`），前端经 `detectFamilyForSide` 消费，无需改头。
- 文档：`README.md` / `README.en.md` 的协议转换表述改为「Anthropic↔OpenAI Chat / Anthropic↔OpenAI Responses」，说明触发条件（`backend.protocol` 取值）、`/responses` 路径、已知损失与第三方网关宽容解析；`impersonator.env.example` 的 `protocol` 注释与示例更新。

### 10. 代码布局

```text
src/converters/shared.js      usage 映射（Chat/Responses）、错误转换、tool 名清洗/还原、
                              strict schema 规范化、thinking effort 推导、anthropicMessageToSse、
                              conversionTarget
src/converters/chat.js        现有 Chat 转换（迁入）+ §8 修复
src/converters/responses.js   新增：convertAnthropicToResponsesRequest、
                              convertResponsesToAnthropicResponse、
                              createAnthropicResponsesStreamTransformer
src/converter.js              公共入口：re-export 以上全部（原有导出名与签名保持兼容）
src/impersonator.js           接线：conversionTarget 分派、路径/头、出口形态、ctx 传递
```

- `src/converter.js` 作为 facade 的导出清单 = 现有全部导出（保持测试 `require('../../src/converter')` 不变）+ 新增 Responses 三函数 + `conversionTarget` + `convertUpstreamErrorToAnthropic`（并保留 `convertOpenaiErrorToAnthropic` 旧名指向同一实现）。
- `tests/unit/converter.test.js` 继续从 `src/converter.js` 取函数；新增 Responses 单测可另开 `tests/unit/converter-responses.test.js`。

## 测试计划

**单元测试**

- 请求转换（Responses）：system→instructions（字符串/块数组/空）；messages→input 保序（text/image(base64,url,file)/document(text,base64,url)/tool_use/tool_result（字符串、parts、媒体、tool_reference、is_error）、role=system 消息、thinking 跳过、空块跳过）；tools 过滤与映射、sanitize 名与 `toolNameMap`；tool_choice 六种形态 + `disable_parallel_tool_use` + 无 tools 省略；`max_tokens→max_output_tokens`、temperature/top_p、`store:false`、stream；thinking→reasoning（adaptive/enabled 分档/disabled/缺省）；结构化输出→`text.format`；`metadata.user_id→user`、`service_tier` 映射（auto/standard_only/未知值丢弃）；`stop_sequences`/`top_k`/`cache_control` 不出现。
- 非流式响应（Responses）：output 各 item（reasoning content/summary 优先序、message output_text/refusal、function_call 参数解析/坏 JSON/缺 id/restore 名、未知 item）；stop_reason 全表（completed/tool_use/incomplete max_output_tokens/content_filter/failed 缺省）；usage 缓存口径（含缺 usage）；空内容补 text；model 覆盖。
- 流式 transformer（Responses）：标准完整事件序列（created→output_item.added(reasoning)→summary deltas→done→message item→text deltas→function_call（并行两个，交错 args）→completed with usage）；简化网关变体（无 created；只有 output_text.delta；只有 output_item.done / completed 带完整 output；[DONE] 收尾；无 done 仅 completed；缺 usage）；失败路径（response.failed / error 事件 / 流内 error → `event: error`、不再发 stop）；零事件 EOF → message_start + end_turn；UTF-8 跨 chunk 切分；model 跟随/覆盖；事件类型取 `json.type` vs `event:` 行；多 data 行。
- 共享：`convertUpstreamErrorToAnthropic` 各输入形态与 type 归一；`sanitizeToolName`（合法名不动、非法字符、超长 hash、还原）；`anthropicMessageToSse` 往返（展开的事件流能被查看器 sse-assemble 组装回同一 message）。
- Chat 补全（现有 `tests/unit/converter.test.js` 增补 + 修正受影响的旧断言）：C1–C13 每项至少一条“修复前失败”的用例（流内错误、stop 带 tool_calls→tool_use、function_call→tool_use、content_filter→refusal、对象式 tool_choice、disable_parallel_tool_use、内置工具过滤、tool_result 图片外提、缺 id 生成、sanitize 还原、document/text/file source、空内容、错误体归一、signature、service_tier、空流补 message_start）。

**集成测试**

- `tools/mock-backend.js` 新增 SSE family `openai-responses`（规则声明事件序列或标准最小流：created → item added → text/reasoning/function_call deltas → completed with usage；可配置缺省字段模拟简化网关），以及非流式 Responses JSON 的普通 `body` 规则（直接写 body 即可）。
- 新增 `tests/integration/proxy-responses-integration.test.js`（或并入 `proxy-function-integration.test.js` 新 describe），起真实服务 + mock 上游：
  - 非流式全链：Anthropic 请求 → 上游收到 `/v1/responses`、`Authorization: Bearer`、请求体关键字段（instructions/input/tools/max_output_tokens/store/reasoning/text.format）、`anthropic-version` 等头已剥离 → 客户端收到 Anthropic message（text/thinking/tool_use/usage/stop_reason）。
  - 流式全链：上游 SSE → 客户端 Anthropic SSE 可被现有 `src/viewer/sse-assemble.js` 组装为一致 message；错误事件 → `event: error`。
  - 错误体：上游 400/429/500 JSON → Anthropic 错误体，状态码保持；stream=true 但上游回 4xx JSON 错误 → JSON 错误体（C1）；stream=true + 上游 200 错误 JSON → 单条 SSE `event: error`；stream=true + 上游 200 非 SSE 成功 JSON → 展开成 Anthropic SSE。
  - 周边：`count_tokens` 本地估算；`responseModel=requested` 覆盖（流式 message_start / 非流式 model）；mapping `target_model` 先生效；mapping 切到 `openai-responses` 后端；抓包 `protocolConverted`/`upstreamRequestBody`/`clientResponseBody`；Playground API `protocolConversion:true` 且 `conversionTarget:'responses'`。
- 既有 Chat 集成用例回归：受 C1/C13 影响的断言按新行为更新（如头剥离新增断言）。

**回归基线**：`TZ=Asia/Shanghai npm test`（bun test，必须带目录过滤）全绿；e2e 若无相关断言可不改，但 Playground 徽标若在 e2e 有断言需同步。

## 已知损失

- `stop_sequences`（Responses 无等价参数）不生效。
- assistant 历史中的 `thinking` / `redacted_thinking` 不转发（Chat/Responses 上轮推理不回传）；响应 thinking 块无真实 signature（`signature: ''`）。
- `cache_control` 语义不映射（无 `prompt_cache_key`）。
- Responses `annotations`（url_citation）不转 citations；`refusal` 文本转成 text 块、stop_reason 可为 `refusal`。
- Anthropic server/built-in tools 跳过（不发、不映射内置工具）；上游 function 工具名被清洗时响应里还原原名。
- output item 的未知类型、未知消息块类型：忽略不报错。
- 第三方网关若对 `reasoning.summary`、`text.format`、`store` 等标准字段不兼容，属于该网关实现差异；本设计不发送自动降级重试（重试语义另议）。

## 留给构建者的决定

- 具体文件拆分细节（`shared.js` 内函数命名）、测试用例的夹具组织方式。
- 流式事件处理里的辅助数据结构（块表、暂存表）实现形态。
- `anthropicMessageToSse` 展开时 content block 内部 `input_json_delta` 的拼接方式（可一次性发完整 `JSON.stringify(input)`）。
- 单元测试与集成测试的用例排序/分组（按现有测试文件风格）。
