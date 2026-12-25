# Anthropic→Responses 协议转换与 Chat 补全 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 增加 Anthropic Messages 入 → OpenAI Responses（`/v1/responses`）出的双向协议转换，并按缺口清单补齐现有 Anthropic→OpenAI Chat 出的适配。

**Architecture:** 转换器按 `backend.protocol` 分派（`openai`→chat、`openai-responses`→responses），两个目标单跳直连；`src/converters/{shared,chat,responses}.js` 承载实现，`src/converter.js` 保留为兼容 facade；`src/impersonator.js` 只做分派、路径/头清理与出口形态判定。

**Tech Stack:** CommonJS（Node ≥22.15 / Bun ≥1.5.0），`node:test` + `assert/strict`，bun test，stream.Transform，无新增依赖。

**Spec:** `docs/superpowers/specs/2026-12-25-responses-conversion-design.md`

## Global Constraints

- 所有测试命令带 `TZ=Asia/Shanghai`，且 `bun test` 必须带文件/目录参数：`TZ=Asia/Shanghai bun test tests/unit/converter.test.js`。
- CommonJS；不得新增 npm 依赖；不破坏 Node ≥22.15 兼容。
- `src/converter.js` 原有 13 个导出的名字与既有调用签名必须继续可用（可选参数只能追加在末尾）。
- 直连（passthrough）路径、peak/mapping/reload 语义不改；抓包四侧字段语义不改。
- Responses 出站请求只允许 spec §3 白名单字段：绝不发 `stream_options`、`include`、`truncation`、`previous_response_id`、`background`、`top_k`、`stop_sequences`、`cache_control`。
- 成功流必须含 `message_start`，并以 `content_block_stop`（所有开块）→ `message_delta` → `message_stop` 收尾；错误用 `event: error`（流）或 Anthropic 错误 JSON（HTTP），不得在错误后补发正常终止事件。
- 每任务结束提交一个 commit，Conventional Commits，中文描述，只 `git add` 列出的文件。
- 注释风格与仓库一致（中文、解释 why）。

## Review Focus

1. `response.completed` 携带完整 `output` 与已流式发出的 delta 重叠时，正文/参数不得重复或遗漏（Task 8 测试）。
2. CRLF 分帧（`\r\n\r\n`）、无结束空行的尾部事件、单事件多 `data:` 行、`data:` 无空格（Task 9 测试）。
3. 上游流中途 EOF（无 `response.completed`）：必须产出合法终止序列并保留已发正文（Task 9 测试）。
4. 交错并行 `function_call`（多 item 独立块）与 item 元数据迟到（arguments delta 先到，需暂存）（Task 8/9 测试）。
5. 畸形上游响应：无 `choices`、无 `output`、坏 `arguments`、`{}`；以及 `stream=true` 下 2xx 错误体与非 SSE 成功体的出口形态（Task 4 / 7 / 11 测试）。

---

### Task 1: 拆分 Chat 转换到 `src/converters/chat.js`（行为不变）

**Files:**
- Create: `src/converters/chat.js`
- Modify: `src/converter.js`
- Test: `tests/unit/converter.test.js`（不改）

**Interfaces:**
- Produces: `src/converters/chat.js` 导出与现 `src/converter.js` 完全相同的 13 个名字：`convertContentBlock`, `convertUserContent`, `convertAssistantContent`, `convertAnthropicMessages`, `convertAnthropicTools`, `convertAnthropicToolChoice`, `convertAnthropicToOpenaiRequest`, `convertOpenaiToAnthropicResponse`, `buildAnthropicUsage`, `estimateInputTokens`, `createAnthropicStreamTransformer`, `createModelRewriteStream`, `convertOpenaiErrorToAnthropic`。
- Produces: `src/converter.js` = `module.exports = require('./converters/chat');`（后续任务在此 facade 上追加 re-export）。

- [ ] **Step 1: 基线确认**

Run: `TZ=Asia/Shanghai bun test tests/unit/converter.test.js`
Expected: 全部 PASS（记录用例数）。

- [ ] **Step 2: 迁移**

把现 `src/converter.js` 全文原样移到 `src/converters/chat.js`（顶部注释改为 `// converters/chat.js — Anthropic ↔ OpenAI Chat 协议转换`），`src/converter.js` 改为一行 re-export facade。

- [ ] **Step 3: 验证行为不变**

Run: `TZ=Asia/Shanghai bun test tests/unit/converter.test.js`
Expected: 与 Step 1 相同的用例全部 PASS。

- [ ] **Step 4: Commit**

```bash
git add src/converters/chat.js src/converter.js
git commit -m "refactor(converter): 拆分 Chat 转换到 converters/chat.js 并保留 converter.js 门面"
```

---

### Task 2: 共享基础件 `src/converters/shared.js`

**Files:**
- Create: `src/converters/shared.js`
- Modify: `src/converters/chat.js`（改用 shared 的 `formatSSE`、`normalizeStrictSchema`、`convertThinkingConfig`、`buildAnthropicUsage`、`convertOpenaiErrorToAnthropic`）
- Modify: `src/converter.js`（facade re-export chat + shared）
- Test: `tests/unit/converter-shared.test.js`（新建）；`tests/unit/converter.test.js`（改一条既有断言）

**Interfaces:**
- Produces（`src/converters/shared.js`，全部经 facade 导出）：
  - `conversionTarget(endpoint, backendConfig): 'chat' | 'responses' | null`
  - `formatSSE(eventType: string, data: object): string`
  - `newMessageId(): string`（`msg_` + 24 位 hex）、`newToolUseId(): string`（`toolu_` + 去横线 uuid）
  - `parseArguments(raw): object`（JSON 解析成功且为纯对象才返回，否则 `{}`）
  - `convertUpstreamErrorToAnthropic(body, statusCode): {type:'error', error:{type, message}}`
  - `convertOpenaiErrorToAnthropic = convertUpstreamErrorToAnthropic`（旧名别名）
  - `sanitizeToolName(name: string, ctx?: {toolNameMap?: Map}): string`
  - `restoreToolName(name: string, ctx?: {toolNameMap?: Map}): string`
  - `normalizeStrictSchema(schema): void`（从 chat 原样迁入）
  - `convertThinkingConfig(thinking, outputConfig): string | null`（从 chat 原样迁入）
  - `mapServiceTier(v): 'auto' | 'default' | undefined`
  - `buildAnthropicUsage(oaiUsage): {input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens}`（从 chat 原样迁入）
  - `buildResponsesAnthropicUsage(respUsage): 同结构`
  - `anthropicMessageToSse(message): string`

**`shared.js` 规则：**
- `STATUS_ERROR_MAP` 在既有表基础上补 `413: 'request_too_large'`；合法 type 集合 `ANTHROPIC_ERROR_TYPES = {invalid_request_error, authentication_error, permission_error, not_found_error, request_too_large, rate_limit_error, api_error, overloaded_error}`。
- `convertUpstreamErrorToAnthropic`：`const b = body && typeof body === 'object' ? body : {}; const err = b.error;`
  - `message` 顺序：`err&&typeof err==='object'&&err.message` → `typeof err==='string' ? err` → `b.message` → `err&&err.code` → `statusCode ? 'HTTP '+statusCode` → `'Unknown error'`。
  - `type`：`err&&err.type` 在合法集合内则保留，否则 `STATUS_ERROR_MAP[statusCode] || 'api_error'`。
- `sanitizeToolName`：`/^[a-zA-Z0-9_-]{1,64}$/` 直接返回；否则 `base = String(name??'').replace(/[^a-zA-Z0-9_-]/g,'_')`，`out = base.slice(0,55) + '_' + sha256(原名).slice(0,8)`；`ctx.toolNameMap`（不存在则创建）`set(out, 原名)`；返回 `out`。
- `restoreToolName`：`ctx?.toolNameMap?.get(name) ?? name`。
- `mapServiceTier`：`'auto'→'auto'`，`'standard_only'→'default'`，其余 `undefined`。
- `buildResponsesAnthropicUsage`：`input = num(u.input_tokens)`，`cached = num(u.input_tokens_details?.cached_tokens)`，`output = num(u.output_tokens)`；返回 `{ input_tokens: Math.max(0, input - cached), cache_creation_input_tokens: 0, cache_read_input_tokens: cached, output_tokens: output }`。
- `conversionTarget`：按 spec §1 实现（非 `anthropic-compat` 端点或后端缺失返回 null；`openai`→chat，`openai-responses`→responses）。
- `anthropicMessageToSse(message)`：依次产出 `message_start`（message：原 id/model/type/role，`content: []`，`stop_reason: null`，`stop_sequence: null`，`usage: message.usage || {output_tokens:0}`）；对每个 `message.content[i]`：
  - `text`：`content_block_start {type:'text',text:''}` → 非空文本 `content_block_delta text_delta` → `content_block_stop`；
  - `thinking`：start `{type:'thinking',thinking:'',signature: block.signature || ''}` → 非空 `thinking_delta` → 非空 signature 发 `signature_delta` → stop；
  - `tool_use`：start `{type:'tool_use', id: block.id, name: block.name, input: {}}` → `input_json_delta` 一次发 `JSON.stringify(block.input ?? {})` → stop；
  - 其它块：start 直接带该块 → stop；
  - 最后 `message_delta {delta:{stop_reason: message.stop_reason || 'end_turn', stop_sequence: message.stop_sequence ?? null}, usage: message.usage || {output_tokens:0}}` 与 `message_stop`。

- [ ] **Step 1: 写失败测试** `tests/unit/converter-shared.test.js`（`node:test` + `assert/strict`，`require('../../src/converter')`，`assembleSse` 来自 `../../src/viewer/sse-assemble`）：
```js
// conversionTarget
assert.equal(conversionTarget({protocol:'anthropic-compat'},{protocol:'openai'}), 'chat');
assert.equal(conversionTarget({protocol:'anthropic-compat'},{protocol:'openai-responses'}), 'responses');
assert.equal(conversionTarget({protocol:'anthropic-compat'},{protocol:'anthropic'}), null);
assert.equal(conversionTarget({protocol:'passthrough'},{protocol:'openai'}), null);
assert.equal(conversionTarget({protocol:'anthropic-compat'}, null), null);

// convertUpstreamErrorToAnthropic
assert.deepEqual(convertUpstreamErrorToAnthropic({error:{type:'invalid_request_error',message:'bad'}},400), {type:'error',error:{type:'invalid_request_error',message:'bad'}});
assert.equal(convertUpstreamErrorToAnthropic({error:{type:'insufficient_quota',message:'quota'}},429).error.type, 'rate_limit_error');
assert.deepEqual(convertUpstreamErrorToAnthropic({error:'boom'},400).error, {type:'invalid_request_error',message:'boom'});
assert.deepEqual(convertUpstreamErrorToAnthropic({message:'top'},500).error, {type:'api_error',message:'top'});
assert.deepEqual(convertUpstreamErrorToAnthropic({error:{}},500).error, {type:'api_error',message:'HTTP 500'});
assert.deepEqual(convertUpstreamErrorToAnthropic(null,413).error, {type:'request_too_large',message:'HTTP 413'});

// sanitizeToolName / restoreToolName
const ctx = {};
assert.equal(sanitizeToolName('get_weather', ctx), 'get_weather');
assert.equal(ctx.toolNameMap, undefined, '合法名不建映射');
const s = sanitizeToolName('get weather!', ctx);
assert.match(s, /^[a-zA-Z0-9_-]{1,64}$/);
assert.equal(ctx.toolNameMap.get(s), 'get weather!');
assert.equal(restoreToolName(s, ctx), 'get weather!');
const long = sanitizeToolName('a'.repeat(80), {});
assert.equal(long.length, 64);
assert.equal(sanitizeToolName('a'.repeat(80), {}), long, '同输入稳定');
assert.equal(restoreToolName('unknown_tool', ctx), 'unknown_tool');

// mapServiceTier / parseArguments / buildResponsesAnthropicUsage / new ids
assert.equal(mapServiceTier('auto'), 'auto'); assert.equal(mapServiceTier('standard_only'), 'default'); assert.equal(mapServiceTier('flex'), undefined);
assert.deepEqual(parseArguments('{"a":1}'), {a:1}); assert.deepEqual(parseArguments('[1]'), {}); assert.deepEqual(parseArguments('x'), {});
assert.deepEqual(buildResponsesAnthropicUsage({input_tokens:100,input_tokens_details:{cached_tokens:40},output_tokens:7}), {input_tokens:60,cache_creation_input_tokens:0,cache_read_input_tokens:40,output_tokens:7});
assert.deepEqual(buildResponsesAnthropicUsage(undefined), {input_tokens:0,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:0});
assert.match(newMessageId(), /^msg_[0-9a-f]{24}$/); assert.match(newToolUseId(), /^toolu_/);

// anthropicMessageToSse 往返（经查看器组装器）
const msg = { id:'msg_1', type:'message', role:'assistant', model:'m', stop_reason:'tool_use', stop_sequence:null,
  content:[ {type:'thinking',thinking:'想',signature:''}, {type:'text',text:'你好'}, {type:'tool_use',id:'t1',name:'f',input:{a:1}} ],
  usage:{input_tokens:5,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:3} };
const r = assembleSse(anthropicMessageToSse(msg), {});
assert.equal(r.family, 'anthropic'); assert.equal(r.ok, true);
assert.deepEqual(r.result.content, msg.content);
assert.equal(r.result.stop_reason, 'tool_use'); assert.equal(r.result.usage.output_tokens, 3);
```
- [ ] **Step 2: 运行确认失败**

Run: `TZ=Asia/Shanghai bun test tests/unit/converter-shared.test.js`
Expected: FAIL（`conversionTarget is not a function` 等）。

- [ ] **Step 3: 实现 `src/converters/shared.js`，改 `chat.js` 引用，facade re-export**

`chat.js` 删除已迁出的本地定义，改为 `const { formatSSE, normalizeStrictSchema, convertThinkingConfig, buildAnthropicUsage, convertOpenaiErrorToAnthropic } = require('./shared');`；facade 导出合并 chat + shared（去重）。更新 `tests/unit/converter.test.js` 既有 `{error:{},500}` 断言：message 原期望 `'Unknown error'` 改为 `'HTTP 500'`。

- [ ] **Step 4: 跑测试**

Run: `TZ=Asia/Shanghai bun test tests/unit/converter-shared.test.js tests/unit/converter.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/converters/shared.js src/converters/chat.js src/converter.js tests/unit/converter-shared.test.js tests/unit/converter.test.js
git commit -m "feat(converter): 抽出跨目标共享的 usage/错误/工具名/SSE 基础件"
```

---

### Task 3: Chat 请求侧补全（C4/C5/C7/C8/C9-请求/C12）

**Files:**
- Modify: `src/converters/chat.js`
- Test: `tests/unit/converter.test.js`（新增 describe `Chat 请求侧补全`）

**Interfaces:**
- `convertAnthropicToOpenaiRequest(anthropicBody, ctx?)`：新行为——
  - tools：只保留 `typeof name === 'string'` 且 `input_schema` 为非 null 纯对象的工具（server/built-in 工具跳过）；名字经 `sanitizeToolName(name, ctx)`；`tools` 为空则不设 `openaiBody.tools`；
  - `tool_choice` 仅在最终有 tools 时处理：`'auto'`/`{type:'auto'}`→`'auto'`，`'any'`/`{type:'any'}`→`'required'`，`'none'`/`{type:'none'}`→`'none'`，`{type:'tool',name}`→`{type:'function',function:{name:sanitizeToolName(name,ctx)}}` 且该 name 不在保留工具集合时整项省略；
  - `typeof toolChoice === 'object' && toolChoice.disable_parallel_tool_use === true && 映射结果 !== 'none'` → `openaiBody.parallel_tool_calls = false`；
  - `service_tier`：`mapServiceTier(...)` 有值才设 `openaiBody.service_tier`。
- `convertAnthropicTools(tools, ctx?)`：保持旧签名；过滤规则同上；返回值可能为 `[]`（既有无输入返回 `undefined` 的测试保留）。
- `convertAnthropicToolChoice(toolChoice)`：补对象式（返回同字符串形态）；未知返回 `undefined`。
- `convertAnthropicMessages(messages, ctx?)`：
  - tool_result 数组内容拆成 `{text, mediaParts}`（内部 helper）：text/字符串/tool_reference/其它占位进文本（沿用现文本约定与 `[tool_error]\n` 前缀）；`image`（合法 base64/url 源）转 `{type:'image_url', image_url:{url,detail:'auto'}}` 进 `mediaParts`；`document` 按 C8 规则转成 text 或 file part 进 mediaParts；纯媒体无文本时 tool 消息 content 为 `'[image]'`；
  - 同一条 Anthropic 消息里所有 tool_result 的 mediaParts 合并，放进该消息的后续 user 消息（若有剩余 user 文本则与其合并为 parts 数组：文本在前、媒体在后；无剩余文本则 user 消息 content 就是 mediaParts）；无 mediaParts 时保持原形态（单 text 简化为字符串）；
  - `convertAssistantContent`：无 text 且无 tool_use 时返回 `text: ''`；有 tool_use 无 text 仍为 `null`。
- `convertContentBlock(block)`：image 源非 base64/url（如 `file`）返回 null；document：`source.type==='text'`→`{type:'text', text: source.data}`，base64 且 media_type 为 `application/pdf` → `{type:'file', file:{filename: block.title || 'document.pdf', file_data:'data:application/pdf;base64,'+data}}`，其余返回 null。

- [ ] **Step 1: 写失败测试**（加在 `tests/unit/converter.test.js`）：
  - 内置工具过滤：`tools:[{type:'web_search_20250305',name:'web_search'},{name:'f',input_schema:{type:'object'}}]` → 只剩 `f`；全内置 → 无 `tools` 且无 `tool_choice`（即使 body 带 `tool_choice:'auto'`）。
  - 工具名清洗：工具名 `'get weather!'` + `tool_choice:{type:'tool',name:'get weather!'}` → 两者都是同一已清洗名（`/^[a-zA-Z0-9_-]{1,64}$/`）；传同样 `ctx` 时 `ctx.toolNameMap.get(clean)==='get weather!'`。
  - tool_choice 对象式与并行：`{type:'auto',disable_parallel_tool_use:true}`→ `tool_choice:'auto'` 且 `parallel_tool_calls:false`；`{type:'none',disable_parallel_tool_use:true}`→`tool_choice:'none'` 且无 `parallel_tool_calls`；`{type:'tool',name:'not_declared'}`→ 无 `tool_choice`。
  - tool_result 图片外提：content `[{type:'text',text:'见截图'},{type:'image',source:{type:'base64',media_type:'image/png',data:'img'}}]` → `[0]` tool 消息 content `'见截图'`，`[1]` user 消息 content `[{type:'image_url',image_url:{url:'data:image/png;base64,img',detail:'auto'}}]`；纯图片 → tool content `'[image]'` + user 图片消息；`is_error:true` 且文本 `'x'` → tool content `'[tool_error]\nx'`。
  - document：user 文本文档 `source:{type:'text',data:'doc text'}` → text block `'doc text'`；base64 PDF → file part（`file.data` 为 data URL、`filename:'document.pdf'`）；url 文档跳过；image `source:{type:'file',file_id:'f1'}` 跳过不产生 image_url。
  - 只有 thinking 的 assistant 消息 → `{role:'assistant', content:''}`，无 tool_calls。
  - service_tier：`auto`→`auto`；`standard_only`→`default`；`flex`→字段不存在。

- [ ] **Step 2: 运行确认失败**

Run: `TZ=Asia/Shanghai bun test tests/unit/converter.test.js`
Expected: 新用例 FAIL。

- [ ] **Step 3: 实现**（按上方 Interfaces；内部整合同 Task 2 的 shared 引用）。

- [ ] **Step 4: 运行确认通过**

Run: `TZ=Asia/Shanghai bun test tests/unit/converter.test.js tests/unit/converter-shared.test.js`
Expected: 全部 PASS（含既有用例）。

- [ ] **Step 5: Commit**

```bash
git add src/converters/chat.js tests/unit/converter.test.js
git commit -m "fix(converter): Chat 出请求侧补齐内置工具过滤/tool_choice/媒体与空内容"
```

---

### Task 4: Chat 非流式响应补全（C2 非流式/C3/C6 非流式/C9 非流式/C11 非流式）

**Files:**
- Modify: `src/converters/chat.js`
- Test: `tests/unit/converter.test.js`（新增 describe `Chat 非流式响应补全`；改 `content_filter` 既有断言）

**Interfaces:**
- `convertOpenaiToAnthropicResponse(openaiRes, model, ctx?)`：
  - `const choice = openaiRes?.choices?.[0] || {}; const message = choice.message || {};`
  - 文本：`message.content` 为数组时拼接各 part 的 `text`（`join('')`）；
  - reasoning：`message.reasoning_content ?? message.reasoning`（非空字符串）→ thinking 块 `{type:'thinking', thinking, signature:''}`；
  - tool_calls：`id: tc.id || newToolUseId()`，`name: restoreToolName(tc.function?.name || '', ctx)`，`input: parseArguments(tc.function?.arguments)`；
  - stop_reason（内部 `mapChatFinishReason(finishReason, hasToolUse)`）：`length`→`max_tokens`；`content_filter`→`refusal`；`tool_calls`/`function_call`→`tool_use`；`stop`/缺失/其它 → `hasToolUse ? 'tool_use' : 'end_turn'`；`hasToolUse` 看是否产出过 tool_use；
  - 无任何 content 块 → 补 `{type:'text', text:''}`；
  - usage 仍走 `buildAnthropicUsage(openaiRes.usage)`。

- [ ] **Step 1: 写失败测试**：
  - `{choices: []}` 不抛错：content `[{type:'text',text:''}]`、stop_reason `end_turn`、usage 全 0。
  - content 数组 `[{type:'text',text:'a'},{type:'text',text:'b'}]` → text `'ab'`。
  - `message.reasoning:'R'` → thinking 块 `signature:''`；`reasoning_content` 优先于 `reasoning`。
  - `finish_reason:'stop'` + 有 tool_calls → `tool_use`；`finish_reason:'function_call'` → `tool_use`；`finish_reason:'content_filter'` → `refusal`（更新既有断言）。
  - tool_call 缺 `id` → `id` 匹配 `/^toolu_/`；`arguments:'not json'` → `input {}`；传 `ctx.toolNameMap`（sanitized→original）→ 响应 `tool_use.name` 还原原名。
  - 空响应（无 content 无 tool_calls）→ 补空 text 块。

- [ ] **Step 2: 运行确认失败**：`TZ=Asia/Shanghai bun test tests/unit/converter.test.js`

- [ ] **Step 3: 实现**

- [ ] **Step 4: 运行确认通过**：`TZ=Asia/Shanghai bun test tests/unit/converter.test.js`

- [ ] **Step 5: Commit**

```bash
git add src/converters/chat.js tests/unit/converter.test.js
git commit -m "fix(converter): Chat 非流式响应补齐 stop_reason/别名/缺块与工具 id"
```

---

### Task 5: Chat 流式 transformer 补全（C1 流内错误/C2 流式/C6 流式/C11 流式）

**Files:**
- Modify: `src/converters/chat.js`
- Test: `tests/unit/converter.test.js`（新增 describe `Chat 流式 transformer 补全`）

**Interfaces:**
- `createAnthropicStreamTransformer(model, inputTokens, ctx?)` 新增行为：
  - 内部 `ensureStart(stream)`：未发过 `message_start` 时发一次（形状不变：`model || upstreamModel || 'unknown'`，`usage:{input_tokens: inputTokens || 0, output_tokens: 1}`）；首个 choice 与 `finalize` 都调用它（零事件流 / 仅 usage 流也先有 `message_start`）；
  - `sawToolUse`：出现 tool_calls delta 时置真；finish 时用 `mapChatFinishReason(finish_reason, sawToolUse)`（与 Task 4 共用同一内部函数）；`finalize` 无 pending stop 时 `sawToolUse ? 'tool_use' : 'end_turn'`；
  - 流内错误：`processSSEBlock` 中解析 JSON 后，若 `parsed.error` 为真 或 `parsed.type === 'error'` 或所在块 `event:` 行为 `error` → 输出 `formatSSE('error', convertUpstreamErrorToAnthropic(parsed, undefined))`，置 `errored = true` 并停止处理后续事件；`finalize` 在 `errored` 时直接返回（不发 message_delta/message_stop）；
  - thinking `content_block_start` 的 `content_block` 改为 `{type:'thinking', thinking:'', signature:''}`；
  - tool_use 缺 id 时用 `newToolUseId()`；name 经 `restoreToolName(name, ctx)`。

- [ ] **Step 1: 写失败测试**：
  - 空输入流（无任何块）→ 输出事件含 `message_start`、`message_delta.stop_reason='end_turn'`、`message_stop`（顺序 start 在 delta 前）。
  - 只有 `choices:[]` + usage chunk → 有 `message_start`，`message_delta.usage.input_tokens` 等来自 usage。
  - `data: {"error":{"message":"boom","type":"server_error"}}` → 输出含 `event: error`，data.error.message `'boom'`、type `api_error`（非法 type 经归一），且无 `message_delta`/`message_stop`。
  - `event: error\ndata: {"error":{"message":"e2e"}}` → 同样。
  - `finish_reason:'stop'` 且此前有 tool_calls delta → `message_delta.delta.stop_reason='tool_use'`。
  - `finish_reason:'function_call'` → `tool_use`。
  - 无 finish_reason、有 tool_calls、EOF → `tool_use`。
  - tool_calls delta 无 id → `content_block_start.content_block.id` 匹配 `/^toolu_/`。
  - thinking 起始块含 `signature:''`。
  - 传 `ctx.toolNameMap` 时流式 tool_use `name` 被还原。

- [ ] **Step 2: 运行确认失败**：`TZ=Asia/Shanghai bun test tests/unit/converter.test.js`

- [ ] **Step 3: 实现**

- [ ] **Step 4: 运行确认通过**：`TZ=Asia/Shanghai bun test tests/unit/converter.test.js tests/unit/converter-shared.test.js`

- [ ] **Step 5: Commit**

```bash
git add src/converters/chat.js tests/unit/converter.test.js
git commit -m "fix(converter): Chat 流式补齐错误事件/空流起始/stop_reason 与签名"
```

---

### Task 6: Responses 请求转换 `convertAnthropicToResponsesRequest`

**Files:**
- Create: `src/converters/responses.js`
- Modify: `src/converter.js`（facade 改为对象展开合并 `./converters/chat`、`./converters/shared`、`./converters/responses` 三个模块的导出，后续任务给 responses.js 加的函数自动可用）
- Test: `tests/unit/converter-responses.test.js`（新建）

**Interfaces:**
- Produces: `convertAnthropicToResponsesRequest(anthropicBody, ctx?) → object`（白名单 Responses 请求体，规则完整见 spec §3）。实现要点：
  - `instructions` = 顶层 system 文本（字符串原样；数组取 `type==='text'` 拼接 `\n`；空不发）；
  - `input`：字符串 content → `{role, content}`；数组按块序累积 message item，遇 `tool_use`/`tool_result` 先 flush 再输出独立 item；块映射按 spec §3 表（`input_text`/`output_text`、`input_image`+`detail:'auto'`、`input_file`（text→input_text / base64→`file_data`+`filename` / url→`file_url`）、`function_call`、`function_call_output`（字符串或 parts，含 tool_reference 文本、未知占位、is_error 前缀 `[tool_error]\n` 或首部插入 `input_text`））；`thinking`/`redacted_thinking` 与未知跳过；空 role 跳过；
  - `tools`：只留 `name` 字符串 + 纯对象 `input_schema` 的函数工具 → `{type:'function', name: sanitizeToolName(name, ctx), ...(description ? {description} : {}), parameters: input_schema}`；为空则省略；
  - `tool_choice` 仅在有 tools 时：字符串/对象式同上映射（`any`→`required`，`{type:'tool',name}`→`{type:'function',name:clean}`，指向未保留工具时省略）；`disable_parallel_tool_use===true && choice!=='none'` → `parallel_tool_calls:false`；
  - `max_tokens`→`max_output_tokens`（number 才带）；`temperature`/`top_p`（number 才带）；`stream`（boolean 才带）；
  - 恒 `store: false`；
  - `thinking`：`effort = convertThinkingConfig(thinking, output_config)` 非空 → `reasoning: {effort, summary:'detailed'}`；
  - 结构化输出（`output_format` 优先，否则 `output_config.format`，`type==='json_schema'` 且 schema 非空对象）→ `text: {format:{type:'json_schema', name:'structured_output', schema: <copy+normalizeStrictSchema>, strict:true}}`；
  - `metadata.user_id` 字符串 → `user`；`service_tier` 经 `mapServiceTier`；其它字段丢弃。

- [ ] **Step 1: 写失败测试** `tests/unit/converter-responses.test.js`（`require('../../src/converter')`）：
  - 最小请求：`{model:'m',max_tokens:100,messages:[{role:'user',content:'hi'}],stream:true}` → `{model:'m',input:[{role:'user',content:'hi'}],max_output_tokens:100,stream:true,store:false}`（`deepEqual` 全部键，不多不少）；不带 `stream_options`。
  - system 字符串/块数组/纯非文本 → `instructions` 存在/为拼接文本/省略。
  - 消息块各形态（逐条断言）：user text→input_text；assistant text→output_text；role system 保留；image base64/url→input_image（含 detail:'auto'），file 源跳过；document text→input_text、base64→input_file `{file_data:'data:application/pdf;base64,pdf', filename:'document'}` / title 优先、url→`{type:'input_file', file_url:'https://x/d'}`；tool_use→`function_call{call_id,name,arguments}`（input null→'{}'）；tool_result 字符串/parts（text→input_text、image→input_image、document→input_file、tool_reference→`'[tool_reference] fn'`、未知→`'[weird]'`）、is_error 前缀（字符串与 parts 两形态）；thinking 跳过；空消息不产 item；块序保持（text 后 tool_use 先 flush message item 再 function_call）。
  - tools/choice：内置跳过、description 可选、`strict` 不转发；`{type:'tool',name}` 映射；`disable_parallel_tool_use` → `parallel_tool_calls:false`；`none` 不带 parallel；无 tools 省略三字段；指向未声明工具的 choice 省略。
  - thinking→reasoning：adaptive+effort 原样、adaptive 缺省 medium、enabled budget 2048→medium / 4096→high、disabled 无 reasoning。
  - 结构化输出：`output_format` 优先于 `output_config.format`，normalize 后 `additionalProperties:false`、`required` 全字段、`strict:true`。
  - `metadata.user_id→user`；`service_tier` 映射（auto/standard_only/未知丢弃）；`stop_sequences`/`top_k`/`cache_control`/`context_management`/`mcp_servers` 不出现在输出。
  - 清洗名进 `ctx.toolNameMap`。

- [ ] **Step 2: 运行确认失败**：`TZ=Asia/Shanghai bun test tests/unit/converter-responses.test.js`

- [ ] **Step 3: 实现 `src/converters/responses.js` + facade re-export**

- [ ] **Step 4: 运行确认通过**：`TZ=Asia/Shanghai bun test tests/unit/converter-responses.test.js tests/unit/converter.test.js`

- [ ] **Step 5: Commit**

```bash
git add src/converters/responses.js src/converter.js tests/unit/converter-responses.test.js
git commit -m "feat(converter): 新增 Anthropic→Responses 请求转换"
```

---

### Task 7: Responses 非流式响应 `convertResponsesToAnthropicResponse`

**Files:**
- Modify: `src/converters/responses.js`
- Test: `tests/unit/converter-responses.test.js`（追加 describe）

**Interfaces:**
- Produces: `convertResponsesToAnthropicResponse(resp, model, ctx?) → Anthropic message`（spec §4；`resp` 为 null/非对象时按 `{}` 处理）：
  - id `newMessageId()`；`type:'message'`、`role:'assistant'`、`model: model || resp.model`、`stop_sequence:null`；
  - output item：`reasoning` → `content[].text` 拼接优先，空则 `summary[].text` 拼接（`\n`），非空产出 `{type:'thinking', thinking, signature:''}`；`message` → `output_text`→text、`refusal`→text（`part.refusal ?? part.text ?? ''`）；`function_call` → `{type:'tool_use', id: call_id||id||newToolUseId(), name: restoreToolName(name,ctx), input: parseArguments(arguments)}`；其它忽略；
  - 空内容 → `[{type:'text',text:''}]`；
  - stop_reason：completed/缺失 且产出过 tool_use → `tool_use`；completed/缺失 无 tool_use → `end_turn`；incomplete + `max_output_tokens` → `max_tokens`；incomplete + `content_filter` → `refusal`；其它 → `end_turn`；
  - usage `buildResponsesAnthropicUsage(resp.usage)`。

- [ ] **Step 1: 写失败测试**：
  - 文本：output `[{type:'message',role:'assistant',content:[{type:'output_text',text:'hello'}]}]` → content text、model 透传、`/^msg_/`、stop end_turn。
  - reasoning：`summary` 文本 → thinking `signature:''`；同时有 `content:[{type:'reasoning_text',text:'raw'}]` 时优先 raw；空 reasoning 跳过。
  - message 内 `output_text` + `refusal` → 两个 text 块。
  - function_call → tool_use（call_id 优先；arguments 解析；坏 JSON→`{}`；缺 call_id/id → `/^toolu_/`；ctx 还原名）；未知 item 忽略；自定义工具类型忽略。
  - stop_reason 矩阵（5 种）：completed 无工具、completed 有函数、incomplete/max_output_tokens、incomplete/content_filter、status 缺失+function_call→tool_use。
  - usage：`{input_tokens:100,input_tokens_details:{cached_tokens:40},output_tokens:7}` → input 60 / cache_read 40 / cache_creation 0 / output 7；缺 usage → 全 0。
  - 空 output（`{}`、`{output:[]}`）→ 空 text 块、end_turn、usage 0。
  - `model` 覆盖参数优先。

- [ ] **Step 2: 运行确认失败**：`TZ=Asia/Shanghai bun test tests/unit/converter-responses.test.js`

- [ ] **Step 3: 实现**

- [ ] **Step 4: 运行确认通过**：`TZ=Asia/Shanghai bun test tests/unit/converter-responses.test.js`

- [ ] **Step 5: Commit**

```bash
git add src/converters/responses.js tests/unit/converter-responses.test.js
git commit -m "feat(converter): 新增 Responses→Anthropic 非流式响应转换"
```

---

### Task 8: Responses 流式转换核心 `createAnthropicResponsesStreamTransformer`

**Files:**
- Modify: `src/converters/responses.js`
- Test: `tests/unit/converter-responses.test.js`（追加 describe）

**Interfaces:**
- Produces: `createAnthropicResponsesStreamTransformer(model, inputTokens, ctx?) → Transform`（SSE 字节进 → Anthropic SSE 字节出；帧解析与 Chat transformer 同款字节安全）。
- 事件处理按 spec §5 表（核心部分）：
  - 事件类型取 `json.type`，缺失用 `event:` 行；`response.created`/`in_progress` 记录 `response.model` 并 `ensureStart`；任何内容事件前保证 `message_start`（形状同 spec §5，`model` 参数非 null 固定，否则跟随上游名，缺省 `unknown`）；
  - `response.output_item.added`：`function_call` 开 tool_use 块（id=call_id||item.id||newToolUseId()，name=restoreToolName，input:{}）；`message`/`reasoning` 只记元数据，懒开块；
  - `response.content_part.added`（output_text/refusal）确保 text 块开；`response.output_text.delta`/`refusal.delta` → text_delta；`reasoning_summary_text.delta`/`reasoning_text.delta` → 懒开 thinking 块（start 带 `signature:''`）+ thinking_delta；
  - `function_call_arguments.delta` → input_json_delta（元数据未到则暂存 `pendingArgs`，开块时 flush）；
  - `output_item.done`：关该 item 的块（`content_block_stop`）；
  - `response.completed`/`response.incomplete`/`response.done`：吸收 `response`，对未收尾 item 按 done 补全并关块，关闭全部开块（按 index 升序），stop_reason 按 §4 规则，`message_delta`（usage 用 `buildResponsesAnthropicUsage(response.usage)`，无 usage 则 `{output_tokens:0}`）+ `message_stop`，置 done；已流式发过的 item 不重复发完整 output（前缀/已发标记判断）。

- [ ] **Step 1: 写失败测试**（用 `Readable.from([...])` + 收集输出的辅助函数，同 converter.test.js 风格）：
  - 标准完整序列：`response.created`(model up-model)→reasoning item added→summary delta ×2→reasoning item done→message item added→content_part.added→output_text.delta ×2→output_text.done→message done→completed(带完整 output + usage `{input_tokens:100,input_tokens_details:{cached_tokens:40},output_tokens:7}`)；断言：首事件 `message_start`（model 'up-model'，usage.input_tokens=传入占位）；thinking 块 start 带 `signature:''`、thinking_delta 拼接正确、stop；text delta 拼接正确；`message_delta.stop_reason='end_turn'`、usage `{input_tokens:60,cache_creation_input_tokens:0,cache_read_input_tokens:40,output_tokens:7}`；`message_stop` 最后。**completed 自带相同 output 时正文不重复**（Review Focus 1）。
  - tool：function_call item + arguments delta ×2 + done + completed → tool_use start id/name/input `{}`、input_json_delta 拼接为完整 JSON、stop；两个并行 function_call（交错 args delta）→ 两个独立块（index 递增、各自 args 正确）；call_id 缺失时 id 匹配 `/^toolu_/`（同一 item 多次事件用同一 id）；ctx 还原名。
  - incomplete：`response.incomplete` + `incomplete_details:{reason:'max_output_tokens'}` → stop_reason `max_tokens`；`content_filter` → `refusal`。
  - model 模式：`model='req-model'` 时 message_start.model 固定 `req-model`；`model=null` 时跟随 `response.created.response.model`。
  - text 与 reasoning 混合（先 thinking 后 text）产生两个块 index 0/1。

- [ ] **Step 2: 运行确认失败**：`TZ=Asia/Shanghai bun test tests/unit/converter-responses.test.js`

- [ ] **Step 3: 实现**

- [ ] **Step 4: 运行确认通过**：`TZ=Asia/Shanghai bun test tests/unit/converter-responses.test.js tests/unit/converter.test.js`

- [ ] **Step 5: Commit**

```bash
git add src/converters/responses.js tests/unit/converter-responses.test.js
git commit -m "feat(converter): 新增 Responses SSE→Anthropic SSE 流式转换核心"
```

---

### Task 9: Responses 流式宽容解析与错误路径

**Files:**
- Modify: `src/converters/responses.js`
- Test: `tests/unit/converter-responses.test.js`（追加 describe）

**Interfaces:**
- 同一 transformer 补齐 spec §5 的兜底/错误行为：
  - 事件帧：按 `\r?\n\r?\n` 兼容 CRLF 分块；块内支持多条 `data:` 行（`\n` 连接）、无空格 `data:`、`event:` 行提供类型；flush 时 tail 若非空也按一块处理；`data: [DONE]` 触发收尾；JSON 解析失败/注释/心跳忽略。
  - 简化网关：无 `response.created` 首个 delta 时懒发 `message_start`；只有 `output_text.delta` 也能产出完整流；`output_item.done` 才首次出现 item（从未开块）→ 按 item 内容补开块 + 一次性发文本/arguments 再关；`response.completed` 直接带完整 output（无任何中间事件）→ 吸收产出所有块；`output_text.done`/`refusal.done`/`function_call_arguments.done`/`reasoning_summary_text.done`/`reasoning_text.done`/`reasoning_summary_part.done` 兜底：仅当该 part 未收到任何 delta 时发全文；已发 delta 时不重复（截前缀/后缀补齐规则按 spec §5）；多段 reasoning summary 间以 `\n\n` 连接。
  - 错误：`response.failed` → 取 `response.error`（缺失用 `{message:'response failed',type:'api_error'}`）转 `event: error` 并终止；`error` 事件 / `json.type==='error'` / 顶层 `error` → `event: error` 并终止（已 done 则忽略）；错误后不发 message_delta/message_stop；未开流时出错只发 error 事件（不补 message_start）。
  - EOF/flush：未 done 时按完成收尾：未发 `message_start` 先补，未关块全关，`message_delta` 的 stop_reason 取 `lastStopReason || 'end_turn'`（spec §5；`lastStopReason` 由 completed/incomplete 收尾路径设置），usage 无则 `{output_tokens:0}`，发 `message_stop`。

- [ ] **Step 1: 写失败测试**：
  - 无 created、仅 `output_text.delta` ×2、`[DONE]` → 组装后 text 正确、合法 start/delta/stop（`assembleSse` ok）。
  - 仅 `output_item.done`（message item 含完整 output_text）→ 产出 text 块。
  - 仅 `response.completed` 带完整 output（reasoning+message+function_call）与 usage → 三种块齐全、stop_reason tool_use、usage 正确。
  - 仅 `output_text.done`（无 delta）→ 发全文一次；有 delta 且 done 全文相同 → 不重复（text_delta 只出现 1 次）。
  - function_call：`function_call_arguments.done` 只有全文 → 发一次 input_json_delta；arguments delta 先于 `output_item.added` 到达 → 元数据到达后 flush 且不丢。
  - 多段 reasoning summary done（无 delta）→ 拼接为 `a\n\nb`。
  - 空 reasoning item（added + done 无文本）→ 不产出 thinking 块（事件里无 thinking start）。
  - 失败：`response.failed` 带 `response.error:{code:'server_error',message:'down'}` → 输出单 `event: error` 事件（message 'down'、type 'api_error'）、无 message_start/message_stop。
  - `error` 事件（`event: error` + data `{"error":{"message":"x"}}`）→ `event: error`，终止；之后再来 `output_text.delta` 不产出内容。
  - 流中途 EOF（有 text delta、无 completed、无 finish）→ 输出含 text、`content_block_stop`、`message_delta.stop_reason='end_turn'`、`message_stop`（Review Focus 3）。
  - 空 EOF（无任何事件）→ `message_start` + `message_delta end_turn` + `message_stop`。
  - CRLF 分帧（`event: ...\r\ndata: ...\r\n\r\n`）+ `data:` 无空格 + 一事件两条 data 行（拼接成 JSON）→ 正常解析（Review Focus 2）。
  - 尾部无空行的最后事件（flush 时 tail 为完整 data 行）→ 正常处理。
  - UTF-8 字节跨 chunk 断开 → 文本完整。
  - 未知事件（`response.output_text.annotation.added`、`response.content_part.done`、`ping`）忽略不报错。

- [ ] **Step 2: 运行确认失败**：`TZ=Asia/Shanghai bun test tests/unit/converter-responses.test.js`

- [ ] **Step 3: 实现**

- [ ] **Step 4: 运行确认通过**：`TZ=Asia/Shanghai bun test tests/unit/converter-responses.test.js tests/unit/converter.test.js tests/unit/converter-shared.test.js`

- [ ] **Step 5: Commit**

```bash
git add src/converters/responses.js tests/unit/converter-responses.test.js
git commit -m "fix(converter): Responses 流式宽容解析简化网关事件与错误收尾"
```

---

### Task 10: 配置归一、管理面与查看器

**Files:**
- Modify: `src/config.js`
- Modify: `src/admin.js`
- Modify: `public/admin.html`
- Modify: `src/viewer/families.js`
- Test: `tests/unit/reload.test.js`, `tests/unit/admin.test.js`, `tests/unit/viewer-families.test.js`

**Interfaces:**
- `src/config.js`：在设置后端默认 protocol 后（`src/config.js:203-206` 附近）按别名表归一 `backends[id].protocol = BACKEND_PROTOCOL_ALIASES[backends[id].protocol] || backends[id].protocol`，其中 `BACKEND_PROTOCOL_ALIASES = { responses: 'openai-responses' }`。未知值原样保留。
- `src/admin.js`：`require('./converters/shared')` 取 `conversionTarget`；`resolvePlayground` 返回对象新增 `conversionTarget: conversionTarget(ep, backend) || null`，`protocolConversion` 改为 `conversionTarget !== null`（其余字段不变）。
- `public/admin.html`：Playground 徽标（约 :1381）改为按 `r.conversionTarget` 显示：`responses` → `'Anthropic → OpenAI Responses 协议转换'`，`chat` → `'Anthropic → OpenAI Chat 协议转换'`（`protocolConversion` 为假仍 `'直连透传'`）；:1477 注释补 `openai-responses`。
- `src/viewer/families.js` `detectFamilyForSide`：`side==='upstreamRequest'` 时 `backendProtocol === 'openai-responses'` → 返回 `'openai-responses'`（在 `'openai'` 分支后）；其余逻辑不动。

- [ ] **Step 1: 写失败测试**：
  - `tests/unit/reload.test.js`：`buildConfig` 用 `BACKENDS='{"gw":{"target":"https://gw.example/v1","protocol":"responses"}}'` + 引用它的端点 → `backends.gw.protocol === 'openai-responses'`；`protocol:'openai'`/`'anthropic'`/缺省仍分别为 `'openai'`/`'anthropic'`/`'openai'`。
  - `tests/unit/admin.test.js` `resolvePlayground`：BACKENDS 增加 `'resp-b': {target:'https://gw.example/v1', protocol:'openai-responses'}`；anthropic-compat 端点默认该后端 → `protocolConversion === true` 且 `conversionTarget === 'responses'`；既有 openai 后端用例补 `conversionTarget === 'chat'`；anthropic 后端用例 `conversionTarget === null`。
  - `tests/unit/viewer-families.test.js`：`detectFamilyForSide(ambiguous, {backendProtocol:'openai-responses', side:'upstreamRequest'}) === 'openai-responses'`；`'openai'` 仍 `'openai-chat'`；未知协议走结构判据（同现有兜底用例）。
  - `admin.html` 若 `tests/unit/admin.test.js` 有静态断言相关行，按需更新。

- [ ] **Step 2: 运行确认失败**：`TZ=Asia/Shanghai bun test tests/unit/reload.test.js tests/unit/admin.test.js tests/unit/viewer-families.test.js`

- [ ] **Step 3: 实现**

- [ ] **Step 4: 运行确认通过**：同上命令。

- [ ] **Step 5: Commit**

```bash
git add src/config.js src/admin.js public/admin.html src/viewer/families.js tests/unit/reload.test.js tests/unit/admin.test.js tests/unit/viewer-families.test.js
git commit -m "feat(admin): 支持 openai-responses 后端协议归一与 Playground/查看器识别"
```

---

### Task 11: `impersonator.js` 接线 + mock-backend 扩展 + 集成测试

**Files:**
- Modify: `src/impersonator.js`
- Modify: `tools/mock-backend.js`
- Create: `tests/integration/proxy-responses-integration.test.js`
- Modify: `tests/integration/proxy-api-integration.test.js` / `proxy-function-integration.test.js`（仅在受影响断言处）

**Interfaces / 接线规则：**
1. `src/impersonator.js`：
   - 顶部引入 facade 已有函数（`conversionTarget` 等）。
   - handler 顶部与 `needsConversion` 同处声明 `let convTarget = null;`（响应回调闭包要用）。
   - `defaultConverts`（:1414）= `conversionTarget(endpoint, defaultBackendCfg) !== null`。
   - `[C-2]`（:1569）：`const convTarget = conversionTarget(endpoint, backendConfig);` `needsConversion = convTarget !== null;`；随后 `const convCtx = needsConversion ? {} : null;`。
   - 请求转换（:1596-1603）：`convTarget === 'chat'` → `convertAnthropicToOpenaiRequest(bodyJson, convCtx)`；`'responses'` → `convertAnthropicToResponsesRequest(bodyJson, convCtx)`；日志写 `Anthropic→OpenAI Chat` / `Anthropic→OpenAI Responses`。
   - `[D-1]`（:1637-1639）：`targetPath.replace(/\/messages$/, convTarget === 'chat' ? '/chat/completions' : '/responses')`。
   - 请求头（C13，`needsConversion` 时）：删除 `anthropic-version`、`anthropic-beta`、`x-stainless-*`（小写前缀匹配）；在鉴权改写之后，只要出站存在 `authorization`（任意大小写）就删除 `x-api-key`（任意大小写）。
   - 响应出口（替换 :1936-1987）：
     - `delete responseHeaders['content-encoding']; delete responseHeaders['transfer-encoding'];`
     - `const isStreaming = bodyJson?.stream === true;`
     - `const upstreamIsSse = (proxyRes.headers['content-type'] || '').includes('text/event-stream');`
     - `isStreaming && upstreamIsSse`：写 `text/event-stream` 头 + `res.socket.setNoDelay(true)`；`transformer = convTarget === 'chat' ? createAnthropicStreamTransformer(rewriteModel ? requestedModel : null, anthropicInputTokens, convCtx) : createAnthropicResponsesStreamTransformer(rewriteModel ? requestedModel : null, anthropicInputTokens, convCtx)`；原有 `wireClientTee`/`pipe`/`wireResTee` 保持；
     - 否则缓冲：收集 `rawBuf`，`parsedOk` 标志区分 JSON 解析成败；
       - `parsedOk && (proxyRes.statusCode >= 400 || (parsed && (parsed.error || parsed.type === 'error')))` → 错误体：`errObj = convertUpstreamErrorToAnthropic(parsed, proxyRes.statusCode)`；若 `isStreaming && proxyRes.statusCode < 400` → 响应 `text/event-stream`、body 为单条 `formatSSE('error', errObj)`；否则 `application/json`、body `JSON.stringify(errObj)`；状态码保持 `proxyRes.statusCode`；
       - `parsedOk && !错误`：`isStreaming` → 用非流式转换器（按 `convTarget`，传 `rewriteModel ? requestedModel : undefined, convCtx`）得 message，`body = anthropicMessageToSse(message)`、`content-type: text/event-stream`；否则 message JSON、`application/json`；删除旧 `content-length`；
       - `!parsedOk` → 原样透传 `rawBuf`（现有行为）；整段转换用 try/catch 兜底，失败回退原样 `rawBuf`；
       - 以上各出口都调用 `captureClientBody`（已存在）、最后 `captureBufferedBody(rawBuf)`。
   - 其余 `needsConversion` 使用点（count_tokens、capture 标记、accept-encoding 删除等）不变。
2. `tools/mock-backend.js`：`sendSse` 新增 `sse.family === 'openai-responses'` → `streamSseBlocks(res, responsesSseBlocks(sse), intervalMs)`。`responsesSseBlocks(sse)` 支持字段：`text`（默认 ''）、`count`（文本分片数，默认 1）、`reasoning`（默认 ''）、`toolCalls`（数组 `{name, arguments}`，默认 `[]`）、`model`（默认 `'mock-model'`）、`id`（默认 `'resp_mock'`）、`usage`（`{inputTokens, outputTokens, cachedTokens}`，缺省 input 10、output=text 长度、cached 0）。事件序列：`response.created` →（有 reasoning 时）`response.output_item.added`(reasoning) + `response.reasoning_summary_text.delta`（`splitText(reasoning,count)`）+ `response.output_item.done`(summary) → message 的 `output_item.added` + `content_part.added` + `output_text.delta`（`splitText(text,count)`）+ `output_text.done` + `content_part.done` + `output_item.done` → 每个 toolCall 的 `output_item.added` + `function_call_arguments.delta` + `function_call_arguments.done` + `output_item.done` → `response.completed`（response 带 model、完整 output、usage 含 `input_tokens_details.cached_tokens` / `output_tokens_details:{reasoning_tokens:0}` / `total_tokens`）。每条用 `sseBlock(type, payload)`。

- [ ] **Step 1: 写集成测试** `tests/integration/proxy-responses-integration.test.js`（参考 `proxy-function-integration.test.js` 的 mock/harness 用法；`portBase` 用 `29799`（A）与 `29899`（B），与现有端口段不冲突）：
  - A（成功链路 + 周边）：
    - 非流式：Anthropic 请求（system、tools、tool_choice、thinking adaptive+output_config.effort、output_format、metadata.user_id、service_tier:'standard_only'、messages）→ mock 返回 Responses JSON（reasoning summary + output_text + function_call，usage 带 cached_tokens）。断言：上游 path `/v1/responses`；`Authorization: Bearer sk-gw` 且无 `x-api-key`/`anthropic-version`/`anthropic-beta`/`x-stainless-*`；body：`instructions`、`input`、扁平 `tools`、`max_output_tokens`、`reasoning{effort,summary:'detailed'}`、`text.format`、`store:false`、`user`、`service_tier:'default'`、无 `stream_options`；客户端 Anthropic message：thinking(signature '')+text+tool_use、stop_reason tool_use、usage input 60/cache_read 40/cache_creation 0/output 20、model 透传。
    - 流式：mock 用 `sse:{family:'openai-responses', reasoning:'想', text:'hello world', count:2, toolCalls:[{name:'f',arguments:'{"a":1}'}], model:'up-model', usage:{inputTokens:11,outputTokens:5,cachedTokens:3}}`；客户端收到 SSE 用 `assembleSse` 组装 `ok===true`、content 含 thinking/text/tool_use、usage input 8/output 5。
    - `responseModel:'requested'`：非流式 model === 请求名；流式 `message_start.message.model === 请求名`。
    - 映射 `target_model` 先生效（上游收到 mapped model）。
    - 映射切到 `openai-responses` 后端：默认 backend 为 chat 的端点 + mapping target `responses` 后端 → 上游收到 `/responses`。
    - `count_tokens` 本地估算（同现有 Chat 用例）。
  - B（出口形态与错误）：
    - stream=false + 上游 400 JSON 错误 → 400 JSON Anthropic 错误体（`content-type: application/json`）。
    - stream=true + 上游 400 JSON 错误 → 400 JSON Anthropic 错误体（不是 SSE）。
    - stream=true + 上游 200 `{"error":{"type":"server_error","message":"boom"}}` → 200、`text/event-stream`、单 `event: error` 帧、无 `message_start`、无 `message_stop`。
    - stream=true + 上游 200 非 SSE 成功 JSON（Responses response body）→ `text/event-stream`，`assembleSse` 组装出对应 message。
    - stream=true + 上游 Responses SSE 仅含 `response.failed`（mock 规则 `headers:{'Content-Type':'text/event-stream'}, body: 'event: response.failed\ndata: {...}\n\n'`）→ 客户端输出 `event: error`、无 `message_stop`。
    - Chat 回归 C13：chat 转换端点带 `anthropic-version`/`x-stainless-*` 头 → 上游收不到；Chat stream=true + 上游 4xx JSON → JSON 错误体（C1）。
  - 运行既有集成测试确认无回归；受影响断言更新。

- [ ] **Step 2: 运行确认失败**：`TZ=Asia/Shanghai bun test tests/integration/proxy-responses-integration.test.js`
Expected: FAIL（Responses 端点未接线/路径不对等）。

- [ ] **Step 3: 实现 `impersonator.js` 接线与 `mock-backend.js` 扩展**

- [ ] **Step 4: 运行测试**

Run: `TZ=Asia/Shanghai bun test tests/integration/proxy-responses-integration.test.js tests/integration/proxy-function-integration.test.js tests/integration/proxy-api-integration.test.js`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/impersonator.js tools/mock-backend.js tests/integration/proxy-responses-integration.test.js tests/integration/proxy-api-integration.test.js tests/integration/proxy-function-integration.test.js
git commit -m "feat(proxy): 接线 openai-responses 后端协议转换与出口形态判定"
```

---

### Task 12: 文档与最终回归

**Files:**
- Modify: `impersonator.env.example`
- Modify: `README.md`
- Modify: `README.en.md`
- Test: 全量 `TZ=Asia/Shanghai bun test tests/unit tests/integration`（+ 如有 e2e 断言相关项）

- [ ] **Step 1: 更新 `impersonator.env.example`**

后端 `protocol` 注释改为「后端协议 (openai=OpenAI Chat / anthropic=Anthropic 原生透传 / openai-responses=OpenAI Responses（别名 responses），默认 openai)」，并给一个示例后端对象（target 含 `/v1`，protocol `openai-responses`）与端点示例说明（`anthropic-compat` + `openai-responses` → 路径 `/messages` 转 `/responses`）。

- [ ] **Step 2: 更新 `README.md` 与 `README.en.md`**

按 spec §9 更新协议转换表述（支持 Anthropic ↔ OpenAI Chat 与 Anthropic ↔ OpenAI Responses；触发条件 `backend.protocol`；`/responses` 路径；第三方网关宽容解析；已知损失清单摘要：`stop_sequences` 不生效、历史 thinking 不回传、`cache_control`/citations 不映射、server tools 跳过）；目录结构表把 `src/converter.js` 说明改为「协议转换公共入口（re-export `src/converters/`）」，新增 `src/converters/` 行。

- [ ] **Step 3: 最终回归**

Run: `TZ=Asia/Shanghai bun test tests/unit tests/integration`
Expected: 全部 PASS。
Run: `git status --short` 确认无残留临时文件（忽略已知 `.idea/.mcp.json/.vscode`）。

- [ ] **Step 4: Commit**

```bash
git add impersonator.env.example README.md README.en.md
git commit -m "docs: 补充 openai-responses 协议转换配置与已知损失说明"
```

---

## 自检（写计划时已核对）

- Spec 覆盖：§1 分派（Task 10/11）、§2 路径/鉴权/头（Task 11）、§3 请求（Task 6）、§4 非流式（Task 7）、§5 流式（Task 8/9）、§6 错误（Task 2）、§7 出口形态（Task 11）、§8 Chat C1–C13（Task 3/4/5 + Task 11 头清理）、§9 管理面/查看器/文档（Task 10/12）、§10 布局（Task 1/2/6）、测试计划（各任务 + Task 11）。P2 明确不做。
- Review Focus 5 条分别有测试：1→Task 8；2→Task 9；3→Task 9；4→Task 8/9；5→Task 4/7/11。
- 导出名/签名跨任务一致：`conversionTarget`、`convertUpstreamErrorToAnthropic`、`sanitizeToolName`/`restoreToolName`、`mapServiceTier`、`buildResponsesAnthropicUsage`、`anthropicMessageToSse`、三个新 Responses 函数，facade 统一导出。
