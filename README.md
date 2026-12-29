# dsh-har-doctor · HAR 抓包排障医生

**面向 DeepSeek Harness 的零依赖 `.har` 抓包手术台：本地自动一致化脱敏、静态噪音折叠、0-Token 八类网络病灶预检、双请求 Diff 与一键导出复现脚本。**

[English](./README.en.md)

---

## 界面预览

### 0-Token 体检总览、精简瀑布流与 AI 脱敏视图
![HAR 抓包排障工作台总览](./docs/assets/workbench-overview.png)

### 双请求结构化 Diff（成功 vs 失败一键对比 JWT / Cookie / JSON 差异）
![双请求结构化 Diff](./docs/assets/workbench-diff.png)

---

## 为什么需要它？

前后端联调、排查线上报错时，浏览器 F12 或 Charles / Fiddler 导出的 `.har` 文件动辄 20–100 MB：
- **直接塞给 AI**：瞬间爆上下文，而且满篇都是 `Cookie`、`Bearer JWT`、手机号等敏感信息；
- **肉眼翻 DevTools**：几十上百个请求里找哪一步 Cookie 丢了、JWT 过期了、伪 200 业务码挂了、还是 React `useEffect` 打出请求风暴，极其耗时。

**`dsh-har-doctor` 在本机 0 Token 完成预处理，再让 DeepSeek 像外科医生一样按需下钻：**

1. **一致化双视图脱敏（默认强制）**：相同敏感原文映射为同一指纹（如 `<JWT#1>`、`<COOKIE#1>`），零泄露的同时保留跨请求对比能力；JWT 自动提取非敏感 `alg / exp / expired` 诊断信息，`Set-Cookie` 保留 `HttpOnly / SameSite / Secure` 属性。
- **智能降噪与 GraphQL 识别**：自动折叠成功的图片/字体/JS/CSS 静态资源（失败的静态资源强制保留），自动识别 `/graphql` 的 `query / mutation` 操作名，折叠超大 Base64 与长数组。
- **疑似责任归属分布 + 第一张多米诺骨牌**：自动按后端服务、鉴权/Cookie、网关 CORS、前端调用聚合病灶，快速厘清责任边界。
- **工作区 `.har` 自动发现**：自动扫描当前工作区里的 `.har` 文件，一键点击载入。
3. **0-Token 八类确定性病灶体检**：
   - HTTP 4xx / 5xx 与 `status=0` 断连
   - **伪 200 业务报错**（`HTTP 200` 但 JSON 返回 `code != 0` / `success: false` / `error`）
   - CORS 预检失败、缺少 `ACAO` 或 `Credentials + *` 冲突
   - 鉴权异常（JWT 已过期、`SameSite=None` 缺少 `Secure`、后续请求丢失已下发 Cookie）
   - 重复请求风暴（3 秒内连发 ≥ 3 次相同请求）
   - 慢接口瓶颈归因（区分 DNS/TLS vs 后端 TTFB vs 大包下载）
   - 重定向异常（HTTPS→HTTP 降级、POST 遇 301/302）
   - 并发写重叠与 GET 后发先至乱序风险
4. **双请求结构化 Diff**：勾选「成功那次 vs 失败那次」，瞬间高亮 Status、Cookie/JWT 指纹、Header、Query 和 JSON 字段差异。
5. **一键导出脱敏复现脚本**：支持 `cURL`、`fetch`、`Playwright` 测试、`MSW v2` Mock Handler（永不自动重放写请求）。

---

## 安装

需要 Node.js `>= 20.0.0` 与 DeepSeek Harness `>= 0.2.3`。

```bash
dsh plugin add @qingfeng155/dsh-har-doctor
```

或者从本仓库安装：

```bash
dsh plugin add github:lzk2040/dsh-har-doctor
```

---

## 使用方式

### 1. 在 DSH 工作台中使用
打开左侧栏 **「HAR 排障」**（或在 **设置 → HAR 抓包排障** 中打开）：
- 拖拽 `.har` 文件、输入本地路径，或直接粘贴 DevTools「Copy all as HAR」得到的 JSON；
- 立即查看 0-Token 体检评分、病灶胶囊、疑似根因起点（第一张多米诺骨牌）与精简瀑布流；
- 点击单条请求查看 **AI 脱敏视图预览** 或导出 `curl / fetch / playwright / msw`；
- 勾选 2 条请求一键对比 **Diff**，或点击 **「复制 DeepSeek 诊断指令」** 送入对话深度定位代码根因。

### 2. 在对话中直接让 DeepSeek 调用工具
插件默认注册 5 个渐进式披露工具（如希望零工具注入，可在 `cordis.patch.yml` 将 `registerTools` 设为 `false`）：
- `har_summary`：载入本地 `.har` 路径或已有 `har_id`，获取体检总览
- `har_search`：按 URL、状态码、病灶类型、耗时、关键字检索条目
- `har_inspect`：深挖单条脱敏请求/响应详情
- `har_diff`：结构化对比两条请求差异
- `har_export_repro`：生成脱敏复现代码（`curl` / `fetch` / `playwright` / `msw`）

### 3. 离线 CLI（零依赖，可单独运行）

```bash
node ./src/cli/index.js inspect ./examples/demo-checkout-bug.har
node ./src/cli/index.js diff ./examples/demo-checkout-bug.har e2 e3
node ./src/cli/index.js export ./examples/demo-checkout-bug.har e3 --format msw
```

---

## 安全与隐私承诺

- **全量路由准入**：所有 `/api/dsh-har-doctor/*` HTTP 路由均接入 DSH 官方 `connection.admit()` 路由准入，叠加本地回环、Origin 与写操作 CSRF 头校验。
- **只读不重放**：插件永远不会自动重放 HAR 中的任何网络请求。
- **零外发、不落盘明文**：所有解析与脱敏均在本机内存完成，不向任何第三方服务上传数据。

## License

MIT
