# dsh-plugin-ssh

SSH 运维控制台：每台主机一条复用长连接，向 Agent 提供 5 个工具，并在 DSH 左侧边栏底部显示实时状态。

## 它解决什么

让 Agent 直接操作你的 Linux 服务器与 NAS，而不是反复 `ssh` 起进程：

- **单连接多路复用**：进程内用 `ssh2` 直连，每主机最多 1 条 TCP/SSH 连接，`exec`、`sftp`、`docker`、监控采集共用动态 channel。
- **懒加载 + 空闲回收**：启动零连接零内存；首次操作才建连；空闲 5 分钟（可配）断开并释放 SFTP 句柄。
- **流式与内存上限**：文件传输和大日志走 Node Stream；单次命令输出内存缓冲上限 1 MB，超 4 KB / 100 行自动落盘，只回传首 20 + 末 60 行与 `log_id`。
- **环境画像**：`refresh` 用单条合并脚本在 1 秒内采集 OS / CPU / 内存 / 磁盘 / Docker / Compose 目录，写入 `profiles/<host>.json`（约 150–250 tokens），Agent 可秒读。

## 数据落盘（`~/.dsh/ssh/`）

```text
hosts.yaml          主机配置（凭证只允许 envVar 名或私钥路径）
hosts.yaml.bak      上一次保存前的配置备份
hosts.lock          跨窗口读改写的文件锁
known_hosts.json    已信任的主机密钥（alias → 算法/指纹/host/port/信任时间）
profiles/<host>.json 环境画像缓存
logs/history.jsonl  命令历史（按天轮转）
logs/audit-<date>.jsonl 变更审计（host / command / verdict / approval，按天轮转）
logs/<id>.log       大输出落盘（脱敏后写入）
```

## 工具

`ssh_host`（list / profile / refresh / note / trust）、`ssh_exec`、`ssh_docker`（ps / logs / stats / compose / inspect）、`ssh_file`（list / read / write / patch / transfer）、`ssh_history`（search / read_log / audit）。

`ssh_host(list)` 每行带 `key <短指纹>`；`ssh_host(refresh, scope="light")` 只刷 uptime/load/内存/CPU 计数并保留上次 full 探测的磁盘与 Docker 字段（`src/probe.sh` 用 `SCOPE=light` 跳过 df 与 docker）；`ssh_host(trust)` 用于接受新主机密钥或指纹变更后的显式信任；`ssh_history(audit)` 读最近的变更审计。

输出用 Markdown 渲染（DSH 的 content block 只有 text，没有 table/code 类型）：列表类（主机清单、容器、标准输出统计、SFTP 目录、历史与审计）是 Markdown 表格，单元格超宽截断加 `…`、`|` 转义；`ssh_exec` 保留命令原始文本；大输出仍是 `head + tail + log_id`。格式化函数集中在 `src/render.js`（`mdTable` / `mdCode` / `mdKeyValues` / `clip`）。

## 界面

侧边栏注册 **SSH** 面板图标（`sidebar.panellist` + `main`），点开是控制台页面：

- 主机 chips 切换默认主机；CPU / RAM / Disk / Docker 指标卡片；主机详情、挂载点进度条、异常退出容器。
- **主机配置（可视化）**：列出全部主机（状态点 / 别名 / `user@host:port` / 标签 / 默认徽章），支持添加、编辑、设为默认、删除（二次确认）；添加与编辑共用一个内联表单，凭证只填私钥路径或环境变量名。保存即写回 `~/.dsh/ssh/hosts.yaml`（先备份 `.bak`，再临时文件 + rename 原子替换），改名同时迁移 `profiles/` 缓存。
- **主机密钥**：展示当前主机的信任状态与短指纹；指纹变化导致连接被拒时，顶部出现告警横幅，可一键「信任此指纹」；已记录的主机可「遗忘密钥」（下次连接重新 TOFU）。
- **最近变更**：列出最近的变更类命令（时间 / 判定 / 主机 / 命令 / 审批结果），来自 `logs/audit-*.jsonl`。
- 「刷新列表 / 刷新画像 / 采样刷新 / 释放连接」按钮；未配置主机时给出 `hosts.yaml` 两步接入说明。
- 侧边栏底部另有紧凑状态条（主机 + 状态圆点 + CPU/RAM/Disk/Docker 角标），点击在浮层里展开详情。
- 采集只读 `/proc/*` 与 `df -P`，不启动 `top`；页面不可见或切走后暂停；连接空闲断开后展示本地缓存并置灰，不唤醒重连。

- 截图：`docs/images/console.png`（页面）、`docs/images/popover.png`（底部状态条浮层）、`docs/images/empty.png`（未配置首屏），由 `test/preview.mjs` 静态渲染后 headless Edge 截图得到。
- 视觉：颜色全部映射到 DSH 前端令牌（`--dsw-alias-bg-layer-*`、`--dsw-alias-label-*`、`--dsw-alias-state-*`、`--dsw-alias-button-primary-*`），明暗主题自动跟随；卡片 hover 上浮、在线点呼吸动效受 `prefers-reduced-motion` 约束。开发时可用 `node test/preview.mjs` 生成 `test/preview.html` 静态目检（headless Edge 截图即可）。

### 批量扇出（`tags`）

`ssh_exec` 接受 `tags: ["prod"]`：对每个携带该标签的主机各跑一次**只读**命令，结果折叠成一张表（`Result/Host/Exit/Cost/Sample/Log`），首行是 `2/3 hosts ok · 1 failed · slowest web 812ms`。与 `host` 互斥；`classify()` 判定为 confirm/deny 的命令在批量模式下直接拒绝（破坏性操作必须逐台走审批）。每台仍各自写 `history.jsonl`，大输出各自的 `logs/<id>.log` 可继续用 `ssh_history(read_log)` 读。实现：`src/hosts.js listByTags()` + `src/batch.js batchRows/summarize/batchHeadline`（纯函数，可单测）。

### 后台长任务（`background: true`）

`ssh_exec(background: true)` 把命令挂到后台：连接池开出**专用 channel**（复用同一条 SSH 连接，不另建 TCP），命令输出整体流式写入 `logs/<id>.log`，`jobs/<id>.json` 记录 `{id, host, command, state, startedAt, finishedAt, exitCode, durationMs, timedOut}`。工具立刻返回 job id；之后用 `ssh_history`：

- `action: "jobs", job_action: "list"` — 最近 20 条任务（含运行时间）；
- `"status" + job_id` — 单条状态（`exited 0` / `running` / `timeout`）；
- `"read" + job_id`（可带 start/end/pattern）— 分页读输出；
- `"kill"` — 先发 TERM，2 秒后关闭 channel；`"remove"` — 删除描述与日志。

运行中的 job 会占住 `inflight` 计数，空闲回收器不会断连；侧边栏「断开连接」在存在运行中任务时返回 409。插件重启后残留的 `running` 描述会被标记为 `lost when the plugin restarted`（channel 已随进程消失）。完成的任务 24 小时后自动清理。`src/jobs.js` 的 `renderJobs/describeJob` 是纯函数，单测覆盖 `test/jobs.test.js`。

## 错误与自愈

失败信息末尾带一行 `Hint:`：由 `src/suggest.js` 的 `suggest(error, context)` 规则表给出（`SSH_NO_KEY_FILE`、`SSH_HOST_KEY_*`、`SSH_TIMEOUT`、`SSH_BUSY`、`ECONNREFUSED`、docker 不存在/无 socket 权限/守护进程未运行、exit 127、`ENOSPC`、只读文件系统、SFTP 路径/二进制/补丁未命中等），`withSuggest` 保证同一错误只追加一次。docker 子命令非 0 退出不再被当成「没有容器」，而是抛 `DOCKER_FAILED` 并附建议。

## 安全

主机密钥：首次连接按 TOFU 记录指纹，之后算法/指纹不一致即拒绝（`SSH_HOST_KEY_MISMATCH`），需人工核对后显式信任（`ssh_host(action="trust")` 或控制台按钮）；也可用 `hostKeyPolicy: strict` 强制“未信任即拒绝”。

毁灭性命令（`rm -rf /`、`mkfs`、对块设备 `dd`、fork 炸弹）硬拦截；变更类命令（`rm`、`mv`、`chmod`、`reboot`、`systemctl stop/restart`、`docker stop/rm/compose down` 等）经 DSH 原生审批；审批不可用即拒绝。凭证不进入 Prompt、日志或历史；工具输出与回传的 API JSON 会按内置规则脱敏（PEM 私钥、`Authorization`、JWT、URL 里的账号密码、`KEY=VALUE` 形态的密钥），`logs/<id>.log` 在写入时逐行脱敏；每次变更类命令的判定（allow / confirm / deny）与审批结果都会写入 `logs/audit-*.jsonl`。

## 配置

`config` 位于 bundle patch 的 `dsh-ssh` 行：`idleTimeoutMinutes`、`execTimeoutSeconds`、`telemetryIntervalSeconds`、`dockerIntervalSeconds`、`maxChannelsPerHost`（默认 8）、`channelWaitMs`（默认 30000）、`hostKeyPolicy`（`tofu` 默认 / `strict` / `off`）、`redact`（默认 true）。主机清单见 `hosts.example.yaml`。

并发与超时：

- `SshPool.exec` 先用 `wrapWithTimeout()` 把命令包成 `command -v timeout … && timeout -k 2 <秒> sh -c '<cmd>'`，超时到点由远端 `timeout` 发 TERM、2 秒后 KILL，再关闭 channel；目标机没有 GNU `timeout` 时退化为原文命令（仅本地断流）。返回值的 `command` 仍是调用方传入的原文。
- 每台主机的 channel 由信号量限制（默认 8）：空闲槽位立即可用，满载时排队，`channelWaitMs` 内没等到就抛 `SSH_BUSY`；SFTP 会话常驻占一个槽位，`close()` 会唤醒所有排队者并释放槽位。
- `hosts.yaml` 的读改写都在 `hosts.lock`（`withFileLock`）内完成，并用文件内容的 sha1 前 16 位作为 `stamp` 做乐观并发控制；`describe()` 返回 `stamp`，保存时带回，过期则抛 `ConfigError`，API 层映射为 409 + 最新配置。

## 端口转发（ssh_tunnel）

监控/临时访问容器内服务时，不必再开一条 SSH：`ssh_tunnel(action="open")` 在本地回环监听一个端口，
每个连进来的 socket 通过 `client.forwardOut()` 变成一条 `direct-tcpip` channel，跑在同一台主机的池化连接上。

```json
{ "action": "open", "host": "nas", "remote_host": "127.0.0.1", "remote_port": 8080 }
```

返回 `opened tunnel ssh_xxx` + 一张表（Tunnel / Host / Local / Remote / Conns / Since）。默认绑定
`127.0.0.1`，只有显式传 `local_host: "0.0.0.0"` 才会对外暴露；`close` 单个、`close_all` 全部（可带 host）。
隧道只存在内存里，DSH 退出或 `/disconnect` 时随之关闭，不会留下后台监听。
```bash
curl http://127.0.0.1:<local_port>/health
```

## 断点续传（ssh_file action="transfer" resume）

大文件传一半断了不用从头再来：

- 上传：先读远端 `size`，用 `r+` + `start` 从该偏移继续读本地文件；远端比本地大 → `SFTP_RESUME_AHEAD`。
- 下载：本地已有 `size` 时以追加模式写，从远端该偏移继续读；本地比远端大 → `SFTP_RESUME_AHEAD`。
- 两边大小相等 → 返回 `bytes: 0`，不做任何写入。

返回里的 `resumedFrom / totalBytes` 会出现在工具输出中（例如 `resumed at 120 KB of 240 KB`）。

## 容器日志落盘（ssh_docker action="logs"）

`docker logs` 的输出经过 `pool.exec` 的 sink 直接流式写到 `logs/<id>.log`（超过 4KB 即切换），
工具只回传首 20 行 + 末 60 行 + `log_id`，用 `ssh_history(action="read_log")` 或
`ssh_history(action="jobs")` 分页读。默认参数 `--tail 100 --timestamps`，可用 `tail / since / timestamps` 覆盖。

## 趋势采样与命令历史（v0.2.0）

**趋势**：`telemetry.sample()` 每次成功采样后把 `{at, cpu, mem}` 推入进程内环形数组（`this.series`，上限 60 点，
仅内存、不落盘）；`GET /snapshot` 返回 `series`，离线缓存分支同样带上内存里已有的点。前端用 24 行的
`sparkline()` 画 `polyline`（`viewBox 100×26`、`preserveAspectRatio="none"`），没有图表库依赖。

**命令历史**：`logger.recentHistory({host, query, limit})` 只读当天的 `history.jsonl`（已轮转的旧文件用
`ssh_history action="read_log"` 访问），逐行 `JSON.parse` 并跳过损坏行；`GET /history?host=&q=&limit=`
返回最新在前的结果。页面「最近命令」小节展示时间、exit 徽章、主机、命令、耗时，并在切换主机时自动重载。

## 国际化（v0.3.0）

界面文案跟随 DSH 客户端 locale。实现方式是**不改调用点**的整串映射：`client.js` 用 `h()` 包装
`React.createElement`，创建元素时把字符串子节点（含数组递归）与 `title / placeholder / aria-label / alt`
属性交给 `translateText()`；命中 `EN_TEXT`（157 条静态文案）或 `EN_RULES`（12 条计数模板，如
`12 台主机` / `占用 41%` / `策略 tofu`）就替换，否则原样透传 —— 命令、路径、容器名、文件内容因此不会被误翻。

locale 来源是客户端服务：`ctx.locale.getLocale()` 取当前快照的 `id`（`en` / `zh-CN`），`subscribe()` 在
切换语言时更新模块级 `localeId`；没有 locale 服务（smoke、预览）时回退 `zh-CN`。语言切换在下一次渲染
生效（状态条每次轮询都会渲染，控制台 20 秒状态轮询同样会刷新）。

验证：`test/client-smoke.mjs` 以 `{ id: 'en' }` stub 重新 `apply` 后断言英文标题、分区文案出现，命令字面量
保持不变，且可见文本无中文残留（37 项）；`npm run preview:en` 生成英文静态预览，`docs/images/console-en.png`
是它的截图。
