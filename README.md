# dsh-plugin-ssh

[![ci](https://github.com/hh127/dsh-plugin-ssh/actions/workflows/ci.yml/badge.svg)](https://github.com/hh127/dsh-plugin-ssh/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

给 DeepSeek Harness 的 SSH 运维插件：**每台主机一条复用的 SSH 长连接**，向 Agent 暴露 6 个高内聚工具，并在左侧边栏底部提供一块实时状态部件。

> **English** — `dsh-plugin-ssh` is a DeepSeek Harness plugin that keeps **one multiplexed SSH connection per host** and exposes six Agent tools (`ssh_host`, `ssh_exec`, `ssh_docker`, `ssh_file`, `ssh_history`, `ssh_tunnel`), a live sidebar widget and a full console page. Credentials are a private-key path, a login password saved from the console (sealed at rest) or an environment-variable name; nothing is stored in plain text. Requires DSH >= 0.2.2-rc.3 and Node >= 20. MIT licensed.

- 主机配置 `~/.dsh/ssh/hosts.yaml`；凭证支持私钥路径、控制台保存的登录密码（加密存于 `secrets.json`）或环境变量名
- 懒加载：插件启动零连接；命中才建连；空闲 5 分钟（可配）自动断开并释放 SFTP
- 单次命令输出内存上限 1MB，超过 4KB / 100 行自动落盘，只回传首 20 + 末 60 行与 `log_id`
- 危险命令双层护栏：毁灭性命令硬拦截 + 变更类命令走 DSH 原生审批

---

## 1. 调研结论（对齐的是本机 DSH 0.2.2-rc.5 真实接口）

以下写法都从本机 `app.asar` 解包出的 `@deepseek-ai/*` 源码与 `cordis_inspect_*` 实测确认，不是猜测:

| 关注点 | 结论 |
| --- | --- |
| 插件注册 | 包内 `cordis.patch.yml` 用 `- insert:` 行挂载；`package.json` 需 `dsh.bundle.patch` 指向它。宿主入口 `export function apply(ctx, config)`，可 `export const inject = [...]`。用 `ctx.effect(fn, label)` 做可回收注册，`ctx.on('dispose')` 可用但 effect 更安全。 |
| 工具注册 | `ctx.tools.register(definition, { when })`，返回 disposer。`definition.execute(args, exec)` 的返回值必须**本身就是** `output.schema` 描述的 JSON 值（宿主会再序列化一次），不是字符串化结果；`output.render(args, value)` 返回 `ContentBlock[]`（`{ type: 'text', text }`）。 |
| 权限审批 | `ctx.get('approval')` → `ApprovalService.request({ agent, toolName, callId, reason, displayReason, signal })` → `'allowed-once' \| 'rejected' \| 'cancelled' \| 'unavailable'`；"从未询问"策略下会直接返回 `unavailable`，插件应据此拒绝执行，而不是放行。 |
| 侧边栏插槽 | 没有"侧边栏顶部"的 additive 槽位（`sidebar` 下的 `brand.mark` / `toggle.badge` / `panellist.actions` / `session.action` 都是替换型或 HOC）。官方推荐的"整页 UI"挂法是 **`sidebar.panellist` 图标 + `main` 页面**：`main` 是 keyed 槽位（注册 `{ key }`），`sidebar.panellist` 用同一个 id 注册图标（组件收到 `{ size, active }`），点图标即切到该页面 —— `dsh-context`、「插件管理」都是这么做的。`sidebar.footer.action`（list）与 `shell.overlay`（list）是另外两个 additive 槽位，用来放底部状态条与浮层。 |
| 前后端通信 | 用 `ctx.get('webServer').register({ kind: 'prefix', path: '/ssh/api', handler })` 暴露 HTTP 路由（`/ssh/api/health` 等）。客户端用 `fetch` 拉状态 —— 不需要自己起 WebSocket，也不需要 `child_process`。 |
| 客户端半边 | 包声明 `dsh.client = { platform: 'web', inject: ['@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar'] }` 且 `exports` 里有 `"./client"`；`apply(ctx)` 里读服务必须用 `ctx.get('locale')` —— 客户端是严格注入模式，未在 `inject` 里声明的服务直接点属性会抛 `cannot get property "X" without inject`，该异常被运行时吞掉，表现就是四个插槽一个都不出现；`client.js` 以 `window.__ModuleLoader__.load({ id: '<包名>', factory(require) { … return { inject, apply(ctx) } } })` 形式导出，组件 React 从 `require('react')` 拿。 |

没有采用的方案与原因：`child_process` 调系统 `ssh`（每命令一个进程，开销高且难复用）、顶部插槽方案（接口不存在）、自建 WebSocket（`webServer` 路由足够且更省资源）。

---

## 2. 安装与启用

```bash
git clone https://github.com/hh127/dsh-plugin-ssh.git
cd dsh-plugin-ssh
npm install          # 唯一运行时依赖：ssh2
```

在 DSH 会话里执行（或用 GUI 插件市场"安装本地目录"）：

```text
plugin_manager(action="install_bundle",
               target="<上一步 clone 出来的目录，绝对路径>")
```

安装后工具 `ssh_host / ssh_exec / ssh_docker / ssh_file / ssh_history / ssh_tunnel` 立即出现。若在 GUI 里没看到侧边栏状态条，刷新一次页面即可 —— 客户端包在页面加载时注入。

依赖只有 `ssh2`（`package.json` 声明 `ssh2@1.17.0`），不引入任何重型图表库。

---

## 3. 配置主机

两种方式等价，推荐第一种：

**方式 A：在控制台页面里可视化配置（推荐）**

左侧边栏点开 **SSH** 面板 →「主机配置」卡片 →「+ 添加主机」，填表保存即可。支持增删主机、修改任一字段、改名（自动迁移画像缓存）、设置默认主机；无需重启，`hosts.yaml` 立即生效。

- 表单字段：别名、显示名、Host、Port、User、私钥路径、登录密码、密码环境变量名、Passphrase 环境变量名、标签、备注、空闲超时、单机主机密钥策略。
- 凭证三选一：**私钥路径**（支持 `~`）、**登录密码**（直接填在表单里，加密保存到 `~/.dsh/ssh/secrets.json`，`hosts.yaml` 里只多一个 `hasPassword` 标记）、**环境变量名**。密码框永远不回显已保存的值，留空表示不改；勾选「清除已保存密码」才会删除。优先级为私钥 > 保存的密码 > `passwordEnv`。
- 每次保存前自动把旧文件备份为 `~/.dsh/ssh/hosts.yaml.bak`；写入是原子操作（临时文件 + rename），写坏也不会留下半截配置。
- 也可以在这张卡片里删除主机、把某台设为默认主机（等价于写 `defaultHost`）。

**方式 B：手工编辑 `~/.dsh/ssh/hosts.yaml`**

完整字段见 [`hosts.example.yaml`](./hosts.example.yaml)。最小可用配置：

```yaml
defaultHost: nas

hosts:
  - alias: nas
    host: 192.168.1.10
    user: root
    keyPath: ~/.ssh/id_ed25519
    tags: [nas]
  - alias: web-prod
    host: web.example.com
    port: 2222
    user: deploy
    passwordEnv: DSH_SSH_WEB_PROD_PASSWORD
```

- `keyPath` 支持 `~` 展开；`passwordEnv` / `passphraseEnv` 只写**环境变量名**。
- `hosts.yaml` **不会**出现密码：控制台填入的密码单独加密保存在 `secrets.json`，只有 `hasPassword` 会经 API 回传；主机改名时密码跟随，删除主机时同步删除。
- 每台主机可覆盖 `idleTimeoutMinutes`；插件级默认值在 `cordis.patch.yml` 的 `config` 里。
- 同一台主机的并发命令默认上限 8 条（`maxChannelsPerHost`），超出时排队等待最多 30 秒（`channelWaitMs`）再报错，而不是无限堆叠 SSH channel。
- `ssh_exec` 的超时由远端 `timeout` 一并执行：到点后**远端进程被终止**，不会留一个继续跑的孤儿进程。目标机缺少 GNU `timeout` 时退化为只断流。
- 页面编辑与另一个窗口的编辑互不覆盖：`hosts.yaml` 写入带 `hosts.lock` 与内容戳，冲突时返回 409 并自动载入最新配置。
- 侧边栏里选中的主机会成为 Agent 未显式指定 `host` 时的默认目标（写回 `defaultHost`）。
- 页面内的可视化编辑与手工编辑写的是同一个 `hosts.yaml`；页面编辑后 `hosts.json`（旧格式）会被备份并清理。

---

## 4. 六个 Agent 工具

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `ssh_host` | `action: list \| profile \| refresh \| note \| trust` | `list` 带在线状态与主机指纹短码；`profile` 只读本地缓存画像（不建连）；`refresh` 用**单条合并脚本** 1 秒内探测并落盘；`note` 追加人工备注；`trust` 接受新主机密钥/指纹变更。 |
| `ssh_exec` | `host? command timeout? cwd?` | 每台主机维护虚拟 `cwd`；设置 `TERM=dumb`；禁止 `vim`/`top`/`htop`/`tail -f` 等阻塞交互命令。 |
| `ssh_docker` | `action: ps \| logs \| stats \| compose \| inspect` | 统一 `--format '{{json .}}'` 并裁剪字段；`logs` 默认 `--tail 100 --timestamps`；`stats` 固定 `--no-stream`。 |
| `ssh_file` | `action: list \| read \| write \| patch \| transfer` | 复用 SFTP channel；`read` 行号分页且拒绝二进制；`write`/`patch` 先写 `.bak`；`transfer` 流式上传/下载，`resume: true` 断点续传（从已有大小继续，拒绝目标更大的一方）。 |
| `ssh_history` | `action: search \| read_log \| audit \| jobs` | 检索 `logs/history.jsonl`，按行号/正则读 `logs/<id>.log`，读最近的变更审计 `logs/audit-*.jsonl`，或管理后台任务（`job_action: list \| status \| read \| kill \| remove`）。 |
| `ssh_tunnel` | `action: open \| list \| close \| close_all` | 本地端口转发（等价 `ssh -L`）：复用同一条 SSH 连接，`open` 返回 `127.0.0.1:<port>`，只允许回环绑定（显式给 `local_host` 才放宽），随进程退出而关闭。 |

大输出策略：单次输出 > 4KB 或 > 100 行时写入 `logs/<id>.log`，只回传首 20 行 + 末 60 行 + `log_id`，后续用 `ssh_history(action="read_log")` 分页读取。`ssh_docker(action="logs")` 直接走流式落盘，不会再在内存里拼出整份日志。

---

## 5. 界面

插件在左侧边栏注册一个 **SSH 面板入口**（`sidebar.panellist` 图标 + `main` 页面，和 `dsh-context` 的挂载方式一致），点开是完整控制台页面：

![控制台页面](docs/images/console.png)

展开态（底部状态条浮层）与首次使用（未配置主机）：

<p><img src="docs/images/popover.png" width="46%" alt="浮层展开态" /> <img src="docs/images/empty.png" width="46%" alt="未配置主机" /></p>

英文界面（跟随 DSH 客户端 locale，`npm run preview:en` 可重新生成）：

![English console](docs/images/console-en.png)

状态条右下角 `×` 关闭后会记住这个选择，控制台「界面」卡片是恢复入口（写入 `~/.dsh/ssh/ui.json`）：

<p><img src="docs/images/prefs.png" width="70%" alt="界面开关" /></p>


- **控制台页面**：页头（状态、主机数、采样间隔、`user@host:port` 与操作按钮）→ 当前主机 chips（点选即切换默认主机；超过 6 台自动折叠，可搜别名 / 地址 / 标签）→ CPU / RAM / Disk / Docker 四张指标卡 →「主机详情 + 挂载点」双列 → 异常退出容器 → 最近变更（审计）→「界面」（状态卡持久开关）→ 主机配置表格。

页面还包含三块运维操作区：「快捷命令」（只读诊断一键执行，变更类命令二次确认）、「容器操作」（容器列表 / 日志 / 重启 / 停止）、「文件浏览」（SFTP 目录列表与文本预览）；指标卡下方是「最近 60 次采样」的 CPU/内存趋势曲线（序列侧写到 `profiles/<host>.series.json`，默认 20 秒节流，刷新或重启后曲线仍在），审计下方是「最近命令」时间线。主机配置表支持多选，可批量刷新画像或批量断开连接。操作按钮为「刷新列表 / 刷新画像 / 采样刷新 / 释放连接 / 关闭」。右上角「关闭」（或按 `Esc`）收起控制台、回到会话界面，当前会话不切换；`Esc` 在主机的编辑表单打开时只关闭表单，不会误关面板。关闭后焦点自动回到会话输入框；控制台会记住上次的「单机 / 总览」视图与滚动位置，页头状态经 `aria-live` 播报给读屏软件。未配置主机时显示两步接入说明和 YAML 示例。
- **主机配置（可视化）**：页面底部「主机配置」卡片列出全部主机（状态点、别名、`user@host:port`、标签、默认徽章），支持「+ 添加主机」「编辑」「设为默认」「删除」（删除需二次确认）；保存走 `POST /ssh/api/config`，自动 `.bak` 备份 + 原子写入 `~/.dsh/ssh/hosts.yaml`。
- **底部紧凑状态条**（`sidebar.footer.action`）：主机名 + 状态圆点（绿=live / 灰=cache / 黄=connecting）+ `CPU%`、`RAM 已用`、`Disk%`、Docker 角标（完整数值在悬停提示与浮层里）；点击展开浮层详情，右侧 `×` 关闭并**记住**这个选择（写入 `~/.dsh/ssh/ui.json`，刷新页面或重启 DSH 后仍隐藏；控制台「界面」卡片里的开关可随时恢复；窄侧栏下自动隐藏 Disk 与 Docker 角标）。
- **低开销采集**：复用 SSH 连接读 `/proc/stat`、`/proc/meminfo`、`/proc/loadavg` 与 `df -P`（绝不启动 `top`）；只采当前选中主机；页面 `visibilitychange` 隐藏时暂停轮询；页面切走后控制台即卸载、停止采样；Docker 计数独立低频（默认 45 秒）。
- **离线降级**：连接被空闲回收后**不唤醒重连**，直接展示 `profiles/<host>.json` 缓存并置灰圆点（状态条、页面、API 三处一致）。
- **国际化**：界面文案跟随 DSH 客户端语言（简体中文 / English）；命令、路径与文件内容不做翻译；预览可用 `npm run preview:en` 生成英文截图。
- **视觉与主题**：颜色全部取自 DSH 前端设计令牌（`--dsw-alias-bg-*` / `--dsw-alias-label-*` / `--dsw-alias-state-*` / `--dsw-alias-button-primary-*`），明暗主题自动跟随；卡片圆角 14px、hover 轻微上浮、在线点呼吸动画，`prefers-reduced-motion` 下自动关闭动画；宽度 ≤820px 时双列折叠为单列。

---

- **主机密钥**：卡片展示全局策略与当前主机的信任记录（算法、短指纹、记录时间）；连接因指纹未信任/变更被拒时，顶部告警横幅直接给出「信任此指纹」按钮；已记录的主机可「遗忘密钥」。表单里还能为单台主机单独选择 `tofu / strict / off`。
- **最近变更**：时间线列出最近的变更类命令（时间、判定、主机、命令、审批结果），数据来自 `logs/audit-*.jsonl`，Agent 侧可用 `ssh_history(action="audit")` 读同样的内容。

## 6. 安全护栏

- 主机密钥：首次连接按 TOFU 记录指纹（`~/.dsh/ssh/known_hosts.json`）；之后算法/指纹不一致直接拒绝（`SSH_HOST_KEY_MISMATCH`），核对后可在控制台「主机密钥」卡片一键信任，或用 `ssh_host(action="trust")`；`hostKeyPolicy: strict` 可强制“未信任即拒绝”，`off` 关闭校验（不建议）。
- 硬拦截：`rm -rf /`、`mkfs`、`dd if=` 写块设备、fork 炸弹等直接拒绝并给出原因。
- 人工确认：`rm `、`mv `、`chmod`、`chown`、`reboot`、`shutdown`、`systemctl stop/restart`、`docker stop/rm/compose down` 走 `approval.request`；返回 `unavailable`（当前策略从不询问）即拒绝。
- 凭证从不进入 Prompt、日志或历史记录；`history.jsonl` 只记录 `id, host, cwd, command, exit_code, duration_ms, timestamp`。
- 保存的密码永不明文：优先交给系统密钥库（Windows DPAPI / macOS Keychain / Linux libsecret）；密钥库不可用时用 AES-256-GCM 加密，密钥文件 `~/.dsh/ssh/secrets.key`（0600）与密文分开存放。两种方式都只能防止“只拷走 JSON”，挡不住以同一用户身份运行的进程——需要更强隔离时仍应用私钥。`secrets.json` 损坏时会备份为 `secrets.json.corrupt-<时间戳>` 并从空开始，不会让插件起不来。
- 输出脱敏：工具回传的文本与 API JSON 会按规则掩码（PEM 私钥、`Authorization`、JWT、URL 里的 `user:pass@`、`KEY=VALUE` 形态的密钥）；`logs/<id>.log` 写入时逐行脱敏。`redact: false` 可关闭（默认开）。
- 审计：每次变更类命令的判定（allow / confirm / deny）与审批结果写入 `logs/audit-YYYY-MM-DD.jsonl`，控制台「最近变更」与 `ssh_history(action="audit")` 可查。

---

## 7. 自测验证步骤

```bash
cd dsh-plugin-ssh
node test/e2e.mjs            # 需先起假 SSH 服务器，见下
node test/client-smoke.mjs   # 离线冒烟，验证面板注册与渲染
node test/config-store.mjs   # 本机已通过：47/47 config store checks passed
node test/known-hosts.mjs    # 本机已通过：28/28 host key checks passed
node test/redact.mjs         # 本机已通过：24/24 redaction checks passed
node test/preview.mjs        # 可选：把控制台渲染成静态 test/preview.html，便于目检 UI
node test/preview.mjs --empty # 未配置主机的首屏；--no-pop 只渲染页面（默认带动画的浮层）
```

自测覆盖：单连接复用与并发信号量（12 路排队 / 超限 SSH_BUSY）、远端超时终止、hosts.yaml 并发写锁与 409 冲突、虚拟 cwd、危险命令硬拦截与审批拒绝/放行、大输出落盘与 `read_log` 分页/正则、画像 refresh、telemetry 采样与离线降级、SFTP 读写分页/`.bak`/双向传输字节一致/二进制拒绝、空闲回收、`/ssh/api/config` 主机增删改（含编辑换名、默认主机、二次确认）；客户端侧用模拟 ModuleLoader + React 运行时验证 `client.js` 能加载、`apply(ctx)` 注册的槽位（`main` / `sidebar.panellist` / `sidebar.footer.action` / `shell.overlay`）正确，四个组件在「未配置主机」状态下能渲染，且「已配置两台主机」时控制台页能渲染主机配置表格、默认徽章、备份提示、主机密钥卡片与最近变更；host key 侧覆盖 TOFU 接受/拒绝/指纹变更、`strict` 未信任即拒绝与 `off` 放行；脱敏侧覆盖私钥块、Bearer/Basic、JWT、URL 凭证、`KEY=VALUE` 与跨 chunk 流式切分。

手工联调（无需真实服务器）：

```bash
# 终端 A：起一个假 SSH 服务器（ed25519，SFTP 落在 test/.sftp-root）
node test/fake-ssh-server.mjs --port 2222 --key test/host_key --root test/.sftp-root

# 终端 B：API 冒烟
curl -s http://127.0.0.1:59653/ssh/api/health
curl -s http://127.0.0.1:59653/ssh/api/state
```

最后在 GUI 里刷新页面：左侧边栏会出现 **SSH** 面板图标（在插件管理 / 任务管理旁边），点开即是控制台页面；底部还会有一条紧凑状态条。切换主机后 Agent 的默认目标同步变化。

---

## 8. 优化路线

`docs/ROADMAP.md` 把 21 条优化项（超时杀远端、channel 信号量、host key 校验、输出脱敏、审计日志、
结构化 render、后台任务、隧道、断点续传、sparkline、命令历史时间线、容器抽屉、i18n、typecheck、CI 等）
细化到了文件与函数级：每项都写明改哪些文件、新增的函数签名、数据结构、API 路由、测试用例与验收标准，
并给出 6 个阶段的依赖顺序。

---

## 9. 已知限制

- 浏览器内渲染无法在本机的 headless 环境里自动断言（GUI 需要页面令牌），需人工刷新页面确认；API 与工具注册已实测。
- 假服务器没有 Docker，`ssh_docker` 在该环境返回 `Docker is not available on this host`，属预期。
- 仅支持 SSH2 目标；跳板机 / ProxyJump 未实现。
