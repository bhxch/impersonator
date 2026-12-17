# 抓包默认不截断（CAPTURE_MAX_BODY 默认 -1）设计

日期：2026-12-17
状态：待批准

## 背景与目标

抓包当前默认 `CAPTURE_MAX_BODY=1MB`，请求体 / 响应体 / 客户端响应体三侧默认被截断，抓到的报文可能不完整；而上游请求体一侧从不截断，同一条记录四侧口径不一致。

目标：**默认抓到完整报文**——`CAPTURE_MAX_BODY` 默认改为 `-1`（不截断）。显式设正值时仍按原上限截断，保留内存紧张部署的逃生口。

非目标：

- 不改截断标记、归档浏览、UI 警示等既有语义
- 不改 `CAPTURE_MAX_FILE_SIZE` / `CAPTURE_KEEP_DAYS` 等其它键
- 不处理上游请求体不截断的既有现状（那是 `/var/tmp/handoff-20261217.md` D 段的事）

## 现状

- **运行期早已支持不截断**：`attachTee`（`src/impersonator.js:1215-1257`）按 `maxBody<=0` 全量收集；各处截断判断均带 `maxBody > 0`（`src/impersonator.js:1355`、`:1639`、`:1650`）。
- **只有配置层拦住**：`src/config.js:183` 的 `intEnv(env.CAPTURE_MAX_BODY, 1048576, 1024, 104857600, 'CAPTURE_MAX_BODY', true)` 以 strict 区间判 `-1` 越界 → 回退默认 1MB 并 warn。
- **文档口径**：`README.md:118-119`、`README.en.md:103-104`、`impersonator.env.example:115-125` 均以 1MB 为默认并给出内存上界公式。
- **测试**：`tests/unit/reload.test.js:180-188` 断言 `999` 回退 `1048576`；集成 / e2e 的截断用例都显式设了 `CAPTURE_MAX_BODY`（1024 或 1048576），不受默认值变化影响。

## 方案

**选定方案 A**：`CAPTURE_MAX_BODY=-1` 表示不截断，未设置时默认 `-1`；正值仍按原区间 `[1024, 104857600]` 校验为截断上限；其他值（`0`、`1..1023`、越界、非严格整数）按现有 strict 口径 warn 并回退默认（`-1`）。只改配置层 + 文档 + 测试，运行期代码不动。

落选方案：

- **B：删掉 `CAPTURE_MAX_BODY`，永不截断** —— 拿掉内存逃生口，还要拆掉截断标记 / UI 告警一整条链，改动面大。
- **C：默认调为有限大值（10MB / 100MB）** —— 长 SSE 仍会被截断，不算完整；内存风险却已接近不设限，不上不下。

## 行为细节

- 配置校验：`-1` 合法；其余须在 `[1024, 104857600]`，否则 warn 回退默认 `-1`。
- 默认不限时：截断标记（`requestBodyTruncated` / `responseBodyTruncated` / `clientResponseBodyTruncated`）恒为 `false`，`X-Capture-Truncated` 为 `0`；`truncated` 相关 UI 仅在显式设正值且超限时出现。
- 内存：默认不限后，单条记录的四侧 body 全部完整驻留，不再存在固定最坏值；`README` 的内存上界段改写为「仅在显式设正上限时成立」，并提示需要上界就设正值。

## 文档与测试要点

- `impersonator.env.example`、`README.md`、`README.en.md` 同步默认值与说明；示例注释改为 `#CAPTURE_MAX_BODY=-1`。
- `tests/unit/reload.test.js`：默认断言改 `-1`；`999` 仍非法、回退默认 `-1`；新增 `-1` 合法、正值合法、非法 / 越界 warn 回退 `-1` 的断言。
- 补一条运行期用例：`maxBody=-1` 时全量收集且 `truncated=false`（截断标记不误报）。
