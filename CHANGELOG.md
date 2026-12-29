# Changelog

## 0.1.0 (2026-12-29)

- 初始版本发布（零第三方依赖，Node `>= 20`，DSH `>= 0.2.3`）。
- 核心引擎：HAR 1.2 容错解析与静态噪音折叠、一致化双视图脱敏（含 JWT 过期诊断与 Cookie 属性保留）、0-Token 八类网络病灶检测、双请求结构化 Diff、脱敏 `curl / fetch / playwright / msw` 复现导出。
- 宿主插件：接入 DSH 官方 `connection.admit()` 路由准入与回环/Origin/CSRF 校验；提供 5 个渐进式披露 Agent 工具（可配 `registerTools: false` 实现零 Token 税）。
- 前端工作台：支持拖放/本地路径/粘贴 HAR、红绿灯体检卡片、疑似根因起点定位、精简瀑布流、AI 脱敏视图预览与一键 Diff。
- 离线 CLI 与高仿真故障演示样本 `examples/demo-checkout-bug.har`。
