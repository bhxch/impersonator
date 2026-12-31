# 输入 token 估算改进 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `estimateInputTokens` 从整段 JSON 字符数/4 改为结构化遍历：媒体块固定 token、不数 base64，文本按 CJK/非 CJK 分类计字。

**Architecture:** 只改 `src/converters/chat.js` 一个估算函数（两份流转换与 `count_tokens` 共用它），不改任何事件时序或协议行为；用单元测试钉住估算口径，用既有代理集成测试钉住 `count_tokens` 链路。

**Tech Stack:** Node.js/CommonJS（Bun 跑测试），`node:test` + `node:assert/strict`。

**Spec:** `docs/superpowers/specs/2026-12-31-input-token-estimate-design.md`

## Global Constraints

- 图片块（`type: 'image'` 且 `isPlainObject(source)`）每块固定 **1024** token，忽略 `source.data` / `source.url`。
- 文档块（`type: 'document'` 且 `isPlainObject(source)`）：`source.type === 'text'` 的 `source.data` 按文本计；其余每块固定 **1024** token，忽略 base64。
- 文本计数：CJK 字符数 `/ 1.2`，其余字符 `/ 3.6`，仅最终结果 `Math.ceil`；空/非法 body 返回 `0`。
- `thinking.signature` 与 `redacted_thinking` 的数据不计；thinking 正文计入。
- 不改 `message_start`/`message_delta` 时序、不改 `count_tokens` 响应形状、不改 viewer/转发/缓存。
- 测试命令必须带 `TZ=Asia/Shanghai`（bun 测试在 CST 凌晨会因时区错位失败）。

## Review Focus

- 空对象 / `null` / `undefined` / 原始类型 body：返回 `0` 且不抛异常。
- 多 MB base64（图片/PDF）与短数据：估算值必须完全相同（数据长度不得影响结果，也不得把数据复制进被 stringify 的结构）。
- 嵌套在 `tool_result.content` 数组里的图片/文档：同样计数且不漏不重。
- CJK 正文与全角标点混合 ASCII：按估计的字符数与公式一致，明显高于旧 chars/4 口径。
- `thinking.signature` / `redacted_thinking.data` 巨大密文：估算不随其长度增长；空 body 之外的健壮性。

---

### Task 1: 重写 `estimateInputTokens` 与单元测试

**Files:**
- Modify: `src/converters/chat.js:282-290`（`estimateInputTokens` 及其注释）
- Modify: `tests/unit/converter.test.js:1035-1056`（`describe('estimateInputTokens')`）

**Interfaces:**
- Consumes: `isPlainObject`（已在 `src/converters/chat.js` 顶部从 `./shared` 引入）。
- Produces: `estimateInputTokens(anthropicBody) -> number`（非负整数），导出名与签名不变；`src/converter` 仍转出该函数。

- [ ] **Step 1: 写失败测试**

把 `tests/unit/converter.test.js` 的 `describe('estimateInputTokens', ...)` 整块替换为：

```js
describe('estimateInputTokens', () => {
    const { estimateInputTokens } = converter;

    it('should count system + messages + tools', () => {
        const body = {
            system: 'You are helpful.',
            messages: [{ role: 'user', content: 'Hi' }],
            tools: [{ name: 'search', input_schema: { type: 'object' } }]
        };
        assert.equal(estimateInputTokens(body), 30);
    });

    it('should handle body with only messages', () => {
        const body = { messages: [{ role: 'user', content: 'Hello world' }] };
        assert.equal(estimateInputTokens(body), 12);
    });

    it('图片块固定 1024 token,忽略 base64 长度', () => {
        const make = (n) => ({
            model: 'claude-x',
            messages: [{ role: 'user', content: [
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(n) } }
            ] }]
        });
        assert.equal(estimateInputTokens(make(4)), 1034);
        assert.equal(estimateInputTokens(make(2000000)), 1034, 'base64 体积不得进入估算');
    });

    it('中文按 CJK 字符加权计数,不再低估约 4 倍', () => {
        const body = { messages: [{ role: 'user', content: '你好世界'.repeat(25) }] };
        assert.equal(estimateInputTokens(body), 93);
        assert.ok(estimateInputTokens(body) > Math.ceil(JSON.stringify([body.messages]).length / 4));
    });

    it('tool_result 内嵌套的图片同样计数', () => {
        const body = {
            messages: [{ role: 'user', content: [{
                type: 'tool_result', tool_use_id: 't1',
                content: [
                    { type: 'text', text: 'ok' },
                    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'B'.repeat(500000) } }
                ]
            }] }]
        };
        assert.equal(estimateInputTokens(body), 1057);
    });

    it('document:文本源按文本计,base64 源每块固定 1024 且忽略数据长度', () => {
        const textDoc = {
            messages: [{ role: 'user', content: [
                { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'hello document' } }
            ] }]
        };
        assert.equal(estimateInputTokens(textDoc), 35);
        const makePdf = (n) => ({
            messages: [{ role: 'user', content: [
                { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'C'.repeat(n) } }
            ] }]
        });
        assert.equal(estimateInputTokens(makePdf(4)), 1034);
        assert.equal(estimateInputTokens(makePdf(3000000)), 1034);
    });

    it('thinking.signature 与 redacted_thinking 加密数据不计,thinking 正文计入', () => {
        const make = (n) => ({
            messages: [{ role: 'assistant', content: [
                { type: 'thinking', thinking: 'let me think', signature: 'S'.repeat(n) },
                { type: 'text', text: 'answer' }
            ] }]
        });
        assert.equal(estimateInputTokens(make(4)), 32);
        assert.equal(estimateInputTokens(make(100000)), 32);
        const redacted = {
            messages: [{ role: 'assistant', content: [
                { type: 'redacted_thinking', data: 'R'.repeat(100000) }
            ] }]
        };
        assert.ok(estimateInputTokens(redacted) < 20, 'redacted_thinking 加密数据不计入');
    });

    it('空/非法 body 返回 0 不抛异常', () => {
        assert.equal(estimateInputTokens({}), 0);
        assert.equal(estimateInputTokens(null), 0);
        assert.equal(estimateInputTokens(undefined), 0);
        assert.equal(estimateInputTokens('not-an-object'), 0);
    });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/converter.test.js`
Expected: `estimateInputTokens` 相关用例 FAIL（旧实现返回 chars/4 的值：如 body1 得 27、图片 case 得 250003+ 等）。

- [ ] **Step 3: 实现 `estimateInputTokens`**

用以下实现替换 `src/converters/chat.js` 中 `estimateInputTokens` 的注释与函数体（位于 `mapChatFinishReason` 之后、`convertOpenaiToAnthropicResponse` 之前）：

```js
// 输入 token 估算：图片/非文本文档每块固定 token（取 DeepSeek 硬上限 1024，贴近
// 主流 1k–2.5k/张量级）；文本按字符分类：CJK 约 1.2 字/token，其余约 3.6 字符/token。
const EST_IMAGE_TOKENS = 1024;
const EST_DOCUMENT_TOKENS = 1024;
const EST_CJK_CHARS_PER_TOKEN = 1.2;
const EST_OTHER_CHARS_PER_TOKEN = 3.6;
const EST_CJK_RE = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;

function estimateTextTokens(str) {
    let cjk = 0;
    let other = 0;
    for (const ch of str) {
        if (EST_CJK_RE.test(ch)) cjk++;
        else other++;
    }
    return cjk / EST_CJK_CHARS_PER_TOKEN + other / EST_OTHER_CHARS_PER_TOKEN;
}

// 递归净化待估算结构：媒体块只记固定 token，不把 base64 带进 JSON；
// thinking.signature 与 redacted_thinking 的密文不计。返回可安全 stringify 的结构。
function collectEstimate(value, state) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(v => collectEstimate(v, state));
    if (!isPlainObject(value)) return value;
    const type = value.type;
    if (type === 'image' && isPlainObject(value.source)) {
        state.mediaTokens += EST_IMAGE_TOKENS;
        return null;
    }
    if (type === 'document' && isPlainObject(value.source)) {
        if (value.source.type === 'text' && typeof value.source.data === 'string') {
            const out = {};
            for (const [k, v] of Object.entries(value)) out[k] = collectEstimate(v, state);
            return out;
        }
        state.mediaTokens += EST_DOCUMENT_TOKENS;
        return null;
    }
    if (type === 'redacted_thinking') return null;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (k === 'signature' && type === 'thinking') continue;
        out[k] = collectEstimate(v, state);
    }
    return out;
}

/**
 * 估算 Anthropic 请求体的输入 token 数：message_start 占位与 count_tokens 共用。
 * 结构化遍历 system/messages/tools，媒体块固定 token，文本按 CJK/非 CJK 加权。
 */
function estimateInputTokens(anthropicBody) {
    const state = { mediaTokens: 0 };
    const parts = [anthropicBody?.system, anthropicBody?.messages, anthropicBody?.tools]
        .filter(p => p !== undefined && p !== null)
        .map(p => collectEstimate(p, state));
    if (parts.length === 0) return state.mediaTokens;
    return Math.ceil(state.mediaTokens + estimateTextTokens(JSON.stringify(parts)));
}
```

- [ ] **Step 4: 跑单测确认通过**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit/converter.test.js`
Expected: 全部 PASS（含 8 个 `estimateInputTokens` 用例）。

- [ ] **Step 5: 提交**

```bash
git add src/converters/chat.js tests/unit/converter.test.js
git commit -m "fix(converters): 输入 token 估算结构化计数，媒体块固定 1024 token" \
  -m "占位估算按 JSON 字符数/4 会把 base64 图片计入（千倍虚高）且中文低估约 4 倍；改为遍历 body 排除媒体/密文数据，文本按 CJK 1.2 字/token、其余 3.6 字符/token 计。"
```

---

### Task 2: 集成回归与全量验证

**Files:**
- Test: `tests/integration/proxy-function-integration.test.js`（在 `112` 行开始的 describe 内、现有 `count_tokens:转换端点本地估算响应,不转发上游(不再 404)` 用例之后插入）

**Interfaces:**
- Consumes: Task 1 的 `estimateInputTokens(anthropicBody) -> number`；既有 `svc.baseUrl`、`mockJson`、`require('../../src/converter')`。

- [ ] **Step 1: 写集成回归用例**

在 `tests/integration/proxy-function-integration.test.js:256`（现有 count_tokens `it` 的结束 `});`）之后插入：

```js
    it('count_tokens:base64 图片固定约 1024 token,不按 base64 长度虚高', async () => {
        const beforeCount = mockJson.requests().length;
        const body = {
            model: 'claude-x',
            messages: [{ role: 'user', content: [
                { type: 'text', text: 'look' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(500000) } },
            ] }],
        };
        const res = await fetch(`${svc.baseUrl}/ai/v1/messages/count_tokens`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
        assert.equal(res.status, 200);
        const out = await res.json();
        assert.equal(out.input_tokens, require('../../src/converter').estimateInputTokens(body),
            'count_tokens 与 message_start 占位共用同一估算口径');
        assert.ok(out.input_tokens >= 1024 && out.input_tokens < 1200,
            `图片应固定约 1024 token,而非随 base64 增长: ${out.input_tokens}`);
        assert.equal(mockJson.requests().length, beforeCount, '不应向上游转发 count_tokens 请求');
    });
```

- [ ] **Step 2: 跑该集成测试文件**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/integration/proxy-function-integration.test.js`
Expected: 全部 PASS。

- [ ] **Step 3: 跑全量单测 + 集成测试**

Run: `TZ=Asia/Shanghai bun test --timeout 60000 tests/unit tests/integration`
Expected: 全部 PASS，0 fail。

- [ ] **Step 4: 提交**

```bash
git add tests/integration/proxy-function-integration.test.js
git commit -m "test(integration): 钉住 count_tokens 对 base64 图片的估算上限" \
  -m "旧实现按 JSON 字符数/4 会把 500KB base64 算成约 12 万 token；新增用例验证图片按固定 1024 计且与占位同口径。"
```

---

## 后续

- 代码验证通过后按既有部署约定更新两侧实例（本机 systemd 服务 + aliecs `/opt` 拷贝），重载或重启后生效。
