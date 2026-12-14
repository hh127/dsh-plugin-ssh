# Changelog

## 1.4.0 — 2026-12-14

### 新增
- **状态卡开关持久化**：状态条右侧 `×` 不再只是“本次加载内隐藏”，而是把偏好写入 `~/.dsh/ssh/ui.json`，刷新页面与重启 DSH 后都保持隐藏。控制台新增「界面」卡片，用一枚开关随时恢复或再次隐藏状态卡——这也是状态条被关闭后的恢复入口；开关、状态条与控制台三处共用同一份值，不会互相打架。
- API：`GET/POST /ssh/api/ui` 读写偏好（只接受布尔值，别的类型返回 400 且不落盘），`/ssh/api/state` 同时返回 `ui`，控制台据此渲染开关。
- 测试：新增 `test/api-ui.mjs`（10 项，含拒绝非布尔与写入幂等）；`test/config-store.mjs` 增加 6 项偏好用例（默认可见、不污染 `hosts.yaml`、跨实例保留、损坏文件回退为可见）；`client-smoke` 新增 3 条断言（关闭时确实写入 API、控制台开关反映存储值、开关可恢复状态条）。

### 变更
- 版本 1.3.1 → 1.4.0。

## 1.3.1 — 2026-12-14

### 新增
- **左下角状态条可关闭**：侧栏底部状态条右侧新增 `×`（常驻低透明度、悬停与键盘聚焦时变亮），点击即隐藏该部件并收起浮层，本次页面加载内不再出现，刷新页面恢复；浮层底部同时补了一枚「关闭」按钮（原先只有右上角的 `×` 与 Esc）。
- `client-smoke` 新增两条断言：状态条带关闭控件、关闭后槽位渲染为 null。

### 修复
- 状态条在窄侧栏（≈280px）下指标文字互相重叠：指标改为不收缩，并用容器查询在 <340px 时隐藏 Disk、<270px 时隐藏 Docker 角标；RAM 只显示已用值，完整数值移入悬停提示。

### 变更
- 版本 1.3.0 → 1.3.1。

## 1.3.0 — 2026-12-14

### 新增
- **记住上次的位置**：控制台的「单机 / 总览」视图与滚动位置写入 sessionStorage，重开面板回到离开时的样子，不再每次从详情页顶部开始。
- **关闭后焦点归还会话输入框**：关闭面板或按 Esc 后，焦点送到会话输入区（依次尝试 textarea 与 contenteditable），键盘用户不用重新 Tab 一圈。
- **状态读屏播报**：页头新增 role="status" aria-live="polite" 的视觉隐藏区域，切换主机、刷新、保存失败、连接异常都会念出来。
- **主机多了可以搜**：主机 chips 超过 6 台时折叠为 6 个（当前主机始终置顶可见），并提供搜索框（别名 / 地址 / 标签 / 备注）与「显示全部 N 台 / 收起主机」。
- **趋势曲线持久化**：每台主机的滚动采样序列侧写到 profiles/<alias>.series.json（默认 20s 节流，最多 60 点），刷新界面或重启 DSH 后曲线仍在；删除 / 改名主机时与画像一起清理。

### 修复
- 面板关闭时仍在飞行的轮询请求改由 AbortSignal 取消，卸载后不再 setState，也不会占着一条 SSH 采样。
- 布局服务调用失败时丢弃缓存、console.warn 后重试一次：宿主重建布局服务后「关闭」按钮不再静默失效。

### 变更
- npm test 现在串联 tsc -p tsconfig.json（typecheck 脚本不变），类型漂移在提交前暴露；新增 test/telemetry-series.test.js（5 项）。
- 版本 1.2.0 → 1.3.0。
## 1.2.0 — 2026-12-14

### 新增
- **控制台可关闭**：页头新增「关闭」按钮，调用宿主 `ctx.layout.selectPanel(null)` 回到会话界面（宿主保留 `main` 面板的 `null` 语义，当前会话不变）；`Esc` 等效，主机的编辑表单打开时只关闭表单。
- 布局服务按需解析：`apply` 只记住插件上下文，首次点击时再读 `ctx.layout`（`ctx.get('layout')` 优先，回退直接属性访问），宿主不提供布局服务时按钮保持惰性、不抛错；`client-smoke` 新增关闭按钮与惰性路径断言。

### 变更
- 版本 `1.1.0` → `1.2.0`。

## 1.1.0 — 2026-12-14

### 新增
- **控制台保存登录密码**：主机配置表单新增「登录密码」，密码加密保存到 `~/.dsh/ssh/secrets.json`，`hosts.yaml` 里不会出现密码；编辑已有密码的主机会显示提示并可勾选「清除已保存密码」。加密优先交给系统密钥库（Windows DPAPI / macOS Keychain / Linux libsecret），不可用时回退 AES-256-GCM，密钥文件 `secrets.key`（0600）与密文分开存放；`secrets.json` 损坏时自动备份为 `secrets.json.corrupt-<时间戳>` 并从空开始。
- 主机配置表新增「认证」列：按 密码 / 私钥 / 环境变量 / 未配置 标出每台主机的实际凭据来源，未配置的主机标红。
- 凭据优先级明确为 `keyPath` → 控制台保存的密码 → `passwordEnv`；认证被服务器拒绝时返回 `SSH_AUTH_FAILED`，提示去「主机配置」改密码。
- 主机改名时密码跟随别名迁移，删除主机时同步删除；手改 `hosts.yaml` 删掉的主机，其残留密码在下次保存时清理（`SecretStore.retain`）。
- 新增 `test/secrets.mjs`（38 项）：加密落盘、密钥库回退、改名/删除/清理、损坏恢复与并发写；`config-store` / `client-smoke` / `e2e` 增补密码断言，假 SSH 服务器新增 `--password` 参数以验证真实密码握手（错密码必须失败）。

### 变更
- 版本 `1.0.0` → `1.1.0`。

## 1.0.0 — 2026-12-13

首个公开发布版本（GitHub）。

### 修复
- **客户端四个插槽一个都不出现**：`apply(ctx)` 里直接读 `ctx.locale` 触发 Cordis 严格注入错误（`cannot get property "locale" without inject`），异常被运行时 `logger.error` 吞掉，后续 `ctx.slots.inject/register` 全部没执行。改为先 `ctx.get('locale')`、再回退 `ctx.locale`，并整体 try/catch 兜底。
- **known-hosts 写入崩溃**：`src/known-hosts.js` 中对象字面量后紧跟 `(this.records).set(...)`，ASI 把括号当成函数调用，运行时报 `TypeError: ... is not a function`；补分号并改为独立语句。
- **`/ssh/api/*` 全部 404**：`apply` 执行时 `webServer` 服务尚未就绪，`ctx.get('webServer')` 得到 `undefined`，路由没注册。改为 `ctx.inject(['webServer'], webCtx => webCtx.effect(() => registerApi(...)))`。

### 变更
- 版本 `0.3.0` → `1.0.0`；去掉 `private`，补齐 `license` / `repository` / `homepage` / `bugs` / `keywords`。
- 新增 `LICENSE`（MIT）、`.gitignore`、`.gitattributes`。
- 客户端 `dsh.client.inject` 收敛为 `dsh-client-locale`、`dsh-client-ui-layout`、`dsh-client-ui-sidebar` 三项（`dsh-client-ui-slots` 不在客户端入口图里，移除）。

### 移除
- 排查期间加入的临时探针：客户端 beacon、宿主 `GET /probe` 路由与 `host-boot.log` 追踪代码。

## 0.3.0 — 2026-12-13

### 新增
- **界面国际化（E5）**：控制台与侧边栏状态条跟随 DSH 客户端 locale（English / 简体中文）。
  文案在 `h()` 包装层做整串映射（157 条静态文案 + 12 条计数模板），命令、路径与文件内容原样透传；
  由 `ctx.locale.getLocale()` / `subscribe()` 驱动，缺少 locale 服务时回退简中。
- 预览新增英文模式：`npm run preview:en` → `test/preview-en.html` 与 `docs/images/console-en.png`。
- `tsconfig.json`（`allowJs/checkJs/strict`）与 `npm run typecheck`；devDependencies 增 `typescript`、`@types/node`、`@types/ssh2`（F1）。
- `.github/workflows/ci.yml`：Node 20/22 矩阵执行 typecheck + `npm test` + `npm run test:e2e`（F3）。

### 变更
- 版本 `0.2.0` → `0.3.0`。

### 说明
- 开发机当前离线（npm registry 不可达），`npm run typecheck` 的本地实跑留待联网环境；CI 已编排该步骤。

## 0.2.0 — 2026-12-13

### 新增
- **控制台操作台**：快捷命令（变更类二次确认）、容器操作（列出 / 日志 / 重启 / 停止）、文件浏览（SFTP 目录列表 + 只读预览）。
- **批量操作**：主机配置表支持多选，批量刷新画像、批量断开连接（`POST /batch`）。
- **趋势曲线**：每主机保留最近 60 次 CPU/内存采样（纯内存，不落盘），页面新增「最近 60 次采样」小节。
- **命令历史**：`GET /history` + 页面「最近命令」时间线（exit 徽章、耗时、主机），切换主机自动重载。
- **测试脚本化**：`npm test`（`test/run-all.mjs`）、`npm run test:e2e`（`test/run-e2e.mjs`，自动起停 fake SSH server）、`npm run preview`。
- 新增 API：`GET /history`、`POST /docker`、`POST /files`、`POST /exec`、`POST /batch`。

### 修复
- 预览渲染器不再把 `<svg>` 当空元素，趋势曲线可以截图核对。
- README 测试步骤改为 `npm test` / `npm run test:e2e`（与真实脚本一致）。

## 0.1.6 — 2026-12-12

### 新增
- `ssh_tunnel`：本地端口转发，多跳共享单连接，空闲 TTL 回收。
- `ssh_file action="transfer"` 支持 `resume: true` 断点续传。
- `ssh_docker action="logs"`：docker logs 流式落盘 + `log_id` + 头尾摘录。
- `ssh_history action="jobs"`：列出后台任务。

### 变更
- 主机密钥校验（TOFU / strict / off）+ `known_hosts.json`。
- 输出敏感信息脱敏（私钥、Authorization、URL 凭据、password/token 等键）。
- 高危命令判定 + 审计日志（`logs/audit-*.jsonl`）。
- 主机配置可视化编辑（`POST /config`，写前备份、stamp 冲突 409）。
