# 输入 token 估算改进设计

日期：2026-12-31
状态：已批准

## 背景与问题

协议转换（Anthropic Messages → OpenAI Chat/Responses）时，`message_start.usage.input_tokens`
只能先填本地估算占位；真实值来自上游流末尾的 usage chunk，由 `message_delta` 覆盖
（[C-3]/stream_options.include_usage，见 `src/converters/chat.js:735`）。
占位值同时是 `POST .../messages/count_tokens` 的唯一返回值（`src/impersonator.js:1673`）。

现实现 `estimateInputTokens`（`src/converters/chat.js:286`）为
`Math.ceil(JSON.stringify([system, messages, tools]).length / 4)`，存在三类误差：

1. **base64 图片按普通文本计**：一张 1MB 截图占位约 26 万 token，比各家真实值
   （1k–2.5k/张，上限 1,024–6,144）虚高 100–250 倍。
2. **中文低估约 4 倍**：JS `.length` 按 UTF-16 码元计，CJK 一字约 1 token 而公式按 0.25 计。
3. 无 usage 流（`errored` / 上游不认 `stream_options`）时占位残留为终值，放大上述误差。

协议时序（start 占位 → delta 覆盖）受 Anthropic 协议约束，无法等真值再发 start；
本地 tokenizer 需多模型词表，不做。只改估算函数本身。

## 目标、非目标、反目标

**目标**

1. 重写 `estimateInputTokens` 为结构化遍历，不再 stringify base64 数据。
2. 图片块（`image`）每块固定 1,024 token，忽略 `source.data`/`source.url` 体积。
3. 文档块（`document`）：文本源（`source.type === 'text'`）按文本计数；非文本源
   （base64 PDF / url）每块固定 1,024 token，忽略 `source.data`。
4. 文本计数按字符分类：CJK 字符数 `/1.2`，其余字符（英文、代码、JSON 键与标点）`/3.6`，
   结果向上取整。
5. 加密/签名类不可计数字段不计：`thinking.signature`、`redacted_thinking.data` 不入估算
   （thinking 正文计入）。
6. `message_start` 占位、`message_delta` 真值覆盖、`count_tokens` 共用同口径，均不改时序。

**非目标**

- 不做本地 tokenizer、不按模型名查表区分各家上限（映射后上游模型可能不透明）。
- 不引入图片尺寸解码（PNG/JPEG 头解析）；不做按像素公式的动态图片估算。
- 不改 `message_start`/`message_delta` 事件时序与覆盖语义；不把 start 改成 0。
- 不改 viewer 的 SSE 合并逻辑、不改解析/转发/缓存行为。

**反目标（不能出现）**

- 任何 base64 数据（图片、PDF、thinking signature 等）进入字符计数。
- 负值、NaN、非整数或抛异常（非法/缺省 body 返回 0）。
- 图片/文档块在 `tool_result` 嵌套内容里漏计或重复计。
- 改变 `count_tokens` 响应形状与既有转发行为。

## 方案对比与选型（用户已拍板）

| 方案 | 做法 | 取舍 |
|---|---|---|
| **A（选中）结构化遍历 + 图片/文档固定值** | 递归遍历 body，base64 数据旁路；文本按 CJK/非 CJK 分类计数；图片/非文本文档块各固定 1,024 | 一次改完所有误差源；`count_tokens` 同步受益；零依赖。代价是图片 token 为固定近似 |
| B 最小改动：stringify 前剔除 `source.data` | 递归替换图片数据后仍 chars/4 | 治标：中文仍低估约 4 倍，图片块本身计 0 |
| C start 写 0，delta 补估算 | 改占位策略 | 断流残留从虚高变低估；错误流不发 delta 根本覆盖不到；正常流 UI 先 0 后跳 |

## 用户已拍板 / 设计者自定

**用户拍板**

1. 选方案 A。
2. 图片块固定 **1,024 token/张**：等于 DeepSeek 硬上限，与 Gemini 3 默认 1,120、
   GPT-4o 系列 765、Claude 1024² 1,369、Qwen3-VL 1024² 1,026 同量级；对 GLM/Qwen
   大截图偏低 1.3–2.6 倍但远优于千倍虚高，且低估不会触发提前压缩。
3. 非文本文档块固定 **1,024 token/块**。

**设计者自定（可被纠正）**

1. 字符分类范围按 CJK 常用区段判定：`U+2E80–U+9FFF`、`U+AC00–U+D7AF`（韩文）、
   `U+F900–U+FAFF`、`U+FF00–U+FFEF`（全角）；其余一律按非 CJK `/3.6`。
2. 结构遍历顺序：`system`（字符串或块数组）、`messages`、`tools`；递归通用对象时保留
   键名与标点计入（`JSON.stringify` 净化后的结构再按同一字符分类计数）。
3. 图片块判定需 `type === 'image'` 且带对象 `source`；文档块同理。块内其余字段
   （`cache_control`、`title` 等）不额外计；`title` 等字符串文本如存在按普通文本算。
4. `tool_use.input`、`input_schema` 等对象按 JSON 结构计数（其字符串值是真实输入）。
5. 浮点累加后仅最终 `Math.ceil`；空/缺省 body 返回 0。

## 影响面

- `src/converters/chat.js`：重写 `estimateInputTokens`（`responses.js` 流转换与
  `chat.js` 流转换共用它，无重复实现）。
- `tests/unit/converter.test.js`：更新既有 `estimateInputTokens` 用例（硬编码 chars/4），
  新增图片/中文/tool_result 嵌套媒体/文档/空 body 用例。
- 集成测试中 `count_tokens` 断言调用同一函数，无需改口径。
