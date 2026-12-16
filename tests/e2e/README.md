# 管理控制台 Playwright e2e 测试

mock 上游(`tools/mock-backend.js`,可预置响应) + impersonator 全链路浏览器测试。

## 运行

```bash
cd tests/e2e
npm ci                      # @playwright/test(独立工具链,不影响项目运行时零依赖)
bunx playwright install chromium   # 首次需要下载浏览器
bunx playwright test        # 编排 mock(9210) + impersonator(9211) 并跑全部用例
bunx playwright test --ui   # 交互式调试
```

要求:本机安装 bun(impersonator 运行时)。端口 9210/9211 被占用时先释放。
测试运行时是 bun(bunx),与生产一致。

## 覆盖

- 登录 → sudo 提权 → 徽标三态
- UI 新增端点 + 保存(经 ENDPOINTS_FILE 落盘)
- 代理转发命中 mock 预置响应、凭据透传、模型映射改写(`/__requests` 断言)
- 批量文本换名保存后映射生效
- 日志条目流渲染
- 抓包定时窗口 → 页 B 卡片 → 懒加载详情 → JSON 虚拟滚动查看器(行数受控/滚动内容变化) → 大 body 截断标记
- 凭据不落明文(header 掩码后原值不出现)

## 文件

- `start-impersonator.js` — webServer 包装:生成临时 env(凭据/上游/抓包目录)与初始 endpoints.json,spawn bun,退出清理;凭据快照写 `.e2e-credentials.json`(gitignore)
- `mock-rules.json` — 预置响应规则(聊天 JSON / SSE)
- `specs/admin-console.spec.js` — 用例
