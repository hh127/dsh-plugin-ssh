# dsh-plugin-ssh 优化路线（文件级实施方案）

本文把 21 条优化项落到具体文件、函数签名、数据结构、API 路由、UI 组件与验收方式。
约定：每条给出 **改哪些文件 → 具体改动 → 测试 → 验收**，并按依赖排了 6 个阶段。
标 `[verify]` 的步骤要求在动手前先读源码确认契约，不得臆造。

当前基线（v0.3.0）：`index.js` / `client.js` / `src/*.js` 19 个文件，
测试 `test/run-all.mjs`（unit + client-smoke 37）与 `test/run-e2e.mjs`（e2e 86）全绿。
阶段 0–4 全部落地（E1–E5）；阶段 5 的 F1 资产（`tsconfig.json` / `typecheck` 脚本）与 F3 CI 已就绪，
typecheck 的本地实跑受「开发机离线、npm registry 不可达」阻塞，留待联网环境验证。

---

## 阶段 0｜先修正确性（P0，1–2 天）

### A1. 超时同时终止远端进程

> **状态：已实施（v0.1.1）。** 见 `src/pool.js`（`wrapWithTimeout` / `#acquire` / `close`）、`src/hosts.js`（`#writeHosts`）、`src/util.js`（`withFileLock`）与新增回归用例。

**问题**：`src/pool.js:284-295` 的 `setTimeout` 只 `settle(SshError(..., 'SSH_TIMEOUT'))`，
不关 channel、不发信号，远端命令继续跑；且 `settle` 里 `sink.end()` 之后 stream 仍在 `absorb`，
可能 `ERR_STREAM_WRITE_AFTER_END`。

**改动**
- `src/pool.js`
  - 新增导出函数：
    ```js
    /**
     * @param {string} command - raw remote command.
     * @param {number} timeoutMs - local budget.
     * @returns {string} command wrapped so the remote side also dies.
     */
    export function wrapWithTimeout(command, timeoutMs)
    ```
    生成：
    ```sh
    if command -v timeout >/dev/null 2>&1; then timeout -k 2 <ceil(sec)> sh -c '<cmd>'; else sh -c '<cmd>'; fi
    ```
    用 `shellQuote(command)` 拼 `sh -c`，不改变退出码语义（`timeout` 返回 124，映射为 `SSH_TIMEOUT`）。
  - `exec()` 内部：`const full = wrapWithTimeout(<原 full>, timeoutMs)`；`cwd` 前缀保留在最内层 `sh -c` 里。
  - `settle` 增加 `finishing` 标志：`absorb` 首行 `if (settled) return`；超时分支里
    `try { stream.close() } catch {}`，`sink.destroy()` 而非 `end()`（仅超时路径）。
  - 退出码 124 且 `settled` 尚未发生 → 仍走 timeout 文案；124 且命令自己超时则照常返回 `code:124`。
- `src/tools.js`：`ssh_exec` 超时错误文案补一句「远端进程已被 timeout 终止」。

**测试**
- `test/e2e.mjs` 新增用例：`ssh_exec("{command:'sleep 300', timeout:1}")` 断言 `SSH_TIMEOUT` 且 <2s 返回；
  再执行 `pgrep -f 'sleep 300'` 断言为空（伪服务器是真 shell，可直接查进程）。
- `test/unit/pool-wrap.test.js`：`wrapWithTimeout` 字符串快照（含引号/管道/分号命令）。

**验收**：超时后远端无残留进程；不出现 write-after-end 告警。

### A2. 每主机 channel 信号量与排队

> **状态：已实施（v0.1.1）。** 见 `src/pool.js`（`wrapWithTimeout` / `#acquire` / `close`）、`src/hosts.js`（`#writeHosts`）、`src/util.js`（`withFileLock`）与新增回归用例。

**问题**：`client.exec` 无并发上限；ssh2 单连接 channel 有限，Agent 批量巡检会
`Channel open failure` 或长时间排队且无提示。

**改动**
- `src/pool.js`
  - 常量 `const DEFAULT_MAX_CHANNELS = 8`、`const QUEUE_TIMEOUT_MS = 30_000`。
  - `SshPool` 构造参数增加 `maxChannelsPerHost`。
  - entry 增字段：`channels: { active: 0, waiters: [] }`。
  - 新增私有方法：
    ```js
    async #acquire(alias, timeoutMs) // 返回 release()，超时抛 SshError('...', 'SSH_BUSY')
    #release(entry)                  // active--, 唤醒 waiters[0]
    ```
  - `exec()`、`SftpService` 的 `openSftp`（`src/sftp.js` 调 `pool.sftp(alias)`）都包一层
    `withChannel(alias, fn)`；`SFTP` 句柄已缓存，只占 1 个 channel，初始化时计数。
- `index.js`：`new SshPool({ ..., maxChannelsPerHost: positiveNumber(config.maxChannelsPerHost, 8) })`。
- `cordis.patch.yml`：config 增 `maxChannelsPerHost: 8`。

**测试**
- `test/unit/pool-semaphore.test.js`：假 pool 注入 4 上限，并发 16 个 `sleep 0.2`，峰值 active ≤4；
  队首等待 30s 用 `timeoutMs` 参数降到 100ms 验证 `SSH_BUSY`。
- `test/e2e.mjs`：并发 12 条 `ssh_exec echo` 全部成功（不报 channel failure）。

### A3. `hosts.yaml` 并发写保护

> **状态：已实施（v0.1.1）。** 见 `src/pool.js`（`wrapWithTimeout` / `#acquire` / `close`）、`src/hosts.js`（`#writeHosts`）、`src/util.js`（`withFileLock`）与新增回归用例。

**问题**：`HostStore.saveHosts` 是「读-改-写」无锁；两个窗口同时保存，后写者覆盖前者。

**改动**
- `src/util.js` 新增：
  ```js
  /**
   * @param {string} lockPath
   * @param {() => Promise<T>} work
   * @param {{timeoutMs?: number, staleMs?: number}} [options]
   * @returns {Promise<T>}
   */
  export async function withFileLock(lockPath, work, options)
  ```
  `open(lockPath, 'wx')` 拿锁；`EEXIST` 时按 40ms 退避重试；`staleMs`(15s) 后按 mtime 清理僵尸锁。
- `src/hosts.js`
  - `load()` 记录 `this.stamp = { mtimeMs, sha1 }`（`createHash('sha1')` 对 `text`）。
  - `saveHosts(hosts, patch = {})` 改为 `withFileLock(join(this.root, 'hosts.lock'), async () => {...})`，
    内层先 `await this.load(true)`，若调用方传入 `expectStamp` 且与磁盘不符 →
    `throw new ConfigError('hosts.yaml 已被其他窗口修改，请重新加载后再保存')`。
  - `upsertHost / removeHost / setDefaultHost` 透传 `options.expectStamp`。
- `src/api.js` `configAction`：`save` 分支读取 body `stamp` 透传；捕获 `ConfigError` 且消息含「已修改」→ `409`。
- `client.js`：保存冲突时 toast「配置已被其他窗口修改，已为你重新载入」并重新 `GET /config`。

**测试**
- `test/config-store.mjs` 增 3 例：旧 stamp 保存 → 抛错；并行两次 `saveHosts` 都成功且内容为后提交者；
  僵尸锁（伪造 20s 前 mtime）可被清理。

---

## 阶段 1｜安全（P1，2–3 天）

### B1. Host key 校验（TOFU + 可选 strict）

> **状态：已实施（v0.1.2）。** 见 `src/known-hosts.js`、`src/pool.js`（`connectOptions` 的 `hostVerifier`）、
> `ssh_host(action="trust")`、`GET /fingerprints`、`POST /trust|/forget-key` 与控制台「主机密钥」卡片；
> 回归用例 `test/known-hosts.mjs`(28) + `test/e2e.mjs` 的 7 个 hostKey 场景。

**问题**：`src/pool.js` `connectOptions()` 无 `hostVerifier`，ssh2 默认不校验，等价
`StrictHostKeyChecking=no`；内网 MITM 可直接接管。

**改动**
- 新建 `src/known-hosts.js`
  ```js
  export function fingerprintOf(key)      // Buffer → 'SHA256:base64(no padding)'
  export function parseFingerprint(text)  // 兼容 'SHA256:...' / 'MD5:..' 输入
  export class KnownHosts {
    constructor({ path })                 // path = ~/.dsh/ssh/known_hosts.json
    async load()                          // 缓存 { "<alias>": {host, port, algo, fingerprint, addedAt} }
    lookup(alias)                         // sync, 读缓存
    async trust(alias, host, port, algo, fingerprint)  // TOFU 记录
    async forget(alias)
    async verify(alias, host, port, keyBuffer) // 'ok' | 'new' | 'mismatch'
  }
  ```
  文件格式用 JSON（不是 OpenSSH known_hosts），便于 UI 展示与迁移；`~/.dsh/ssh/known_hosts.json`。
- `src/pool.js`
  - `SshPool` 构造增加 `knownHosts`。
  - `connectOptions(host)` 增同步 `hostVerifier(key)`：`new → true 并 async trust`；`ok → true`；
    `mismatch → false`（ssh2 抛 `Host key verification failed`），外层包装为
    `SshError('...', 'SSH_HOST_KEY_MISMATCH')`，错误里带新旧两个指纹短串。
  - 连接前 `await knownHosts.load()`（在 `connection()` 里）。
  - 配置 `hostKeyPolicy`：`tofu`(默认) / `strict`(未知即失败) / `off`(兼容旧行为，测试与内网专用)。
- `index.js`：`new KnownHosts({ path: join(store.root, 'known_hosts.json') })`，注入 pool 与 api。
- `src/api.js`：`GET /state` 的 host 行增 `fingerprint`（`knownHosts.lookup` 结果，无则 `undefined`）；
  新增 `POST /trust` `{host, fingerprint}`（仅 strict 模式或 mismatch 后人工确认用）。
- `client.js`：主机配置页「指纹」列 + 「信任/重置」按钮；mismatch 时页面顶部红色告警条。
- `src/tools.js` `ssh_host`：
  - `list` 行尾追加 `key=SHA256:…`（截断 16 字符）；
  - 新增 action `trust`：`{action:'trust', host, fingerprint}` → 更新 known_hosts，返回新指纹；
  - `profile` 返回体加 `keyFingerprint`。
- `hosts.example.yaml` / `README.md`：说明 TOFU 行为与三种 policy。

**测试**
- `test/unit/known-hosts.test.js`：由 `test/host_key.pub` 生成指纹，格式 `SHA256:` + 43 字符；JSON 读写往返。
- `test/e2e.mjs`：首次连接写入 known_hosts；篡改 JSON 后连接 → `SSH_HOST_KEY_MISMATCH`；
  `hostKeyPolicy:'off'` 时放行；`strict` + 未记录 → 拒绝。

### B2. 敏感输出脱敏

> **状态：已实施（v0.1.2）。** 见 `src/redact.js`、`src/tools.js` 的 `renderText`、`src/logger.js` 的
> `openLog` 流式脱敏与 `src/api.js` 的 `sendJson`；回归用例 `test/redact.mjs`(24)。

**改动**
- 新建 `src/redact.js`
  ```js
  export function redactText(text, { keep = 0 } = {})  // → { text, hits }
  export function redactValue(value)                   // 深拷贝并对字符串值脱敏
  ```
  规则（按序）：PEM 私钥块 → `[redacted private key]`；
  `(?i)(pass(word|wd)?|secret|token|api[_-]?key|private[_-]?key)(\s*[=:]\s*)(\S+)` → 保留键名 + `[redacted]`；
  `Authorization: Bearer \S+`；URL 里的 `user:pass@`；JWT（`eyJ…` 三段）。
- 接入点：
  - `src/tools.js`：`execute` 返回值在 `render` 前统一过 `redactValue`（`renderText` 首行）；
    `ssh_file read` 内容亦然。
  - `src/logger.js`：`append()` 写 history 前脱敏 `command`；`openLog()` 返回的 Writable 包一层
    `Transform` 做流式脱敏（按行缓冲 ≤64KB，跨块拼接）。
  - `src/api.js`：`sendJson` 前 `redactValue`（覆盖 `docker inspect` 的环境变量）。
- `index.js`：`config.redact !== false` 时启用（默认开）。

**测试**：`test/unit/redact.test.js` 12 组样例（含私钥、`DB_PASSWORD=hunter2`、Bearer、JWT、URL 凭证）；
e2e：`ssh_exec("env | head")` 输出不含明文，history 中 command 不含明文。

### B3. 审计日志

> **状态：已实施（v0.1.2）。** 见 `src/logger.js`(`appendAudit`/`readAudit`)、`src/guard.js` 的 `verdict`、
> `src/tools.js` 的 `auditFile` 与 `ssh_history(audit)`、`GET /audit`、控制台「最近变更」；
> 字段名按实现为 `timestamp/host/command/verdict/approval/toolName`。

**改动**
- `src/logger.js`：新增 `auditPath(day)`、`async appendAudit(record)`（`audit-YYYY-MM-DD.jsonl`，复用 `rotate` 的按天逻辑与 `prune` 保留期）。
  记录结构：`{ts, id, host, command, level, approval, agent, exit_code, duration_ms}`。
- `src/guard.js`：`check()` 返回值增加 `verdict: {level, reason}`（不改变现有字段）。
- `src/tools.js` `ssh_exec`：执行结束后 `logger.appendAudit(...)`，`level` 来自 guard，
  `approval` ∈ `allowed-once|rejected|none`（`GuardError` 分支也要记 `rejected`）。
- `src/tools.js` `ssh_history`：新增 action `audit`（`{action:'audit', host?, limit?}`）读最近审计行。
- `src/api.js`：`GET /audit?host=&limit=` 供 UI 时间线「变更记录」筛选。

---

## 阶段 2｜Agent 体验（P2，3–4 天）

### C1. 结构化 render（Markdown，不是新块类型）— 已实施

**事实**：`ContentBlockMap` 只有 `text / reasoning / image / file / tool-call / tool-addition / tool-removal`，
**没有** code/table 块。所以「结构化」= 单个 `{type:'text'}` 里放 Markdown 表格与围栏代码，
由 transcript 渲染；不要臆造块类型。

**改动**
- 新建 `src/render.js`
  ```js
  export function mdTable(rows, columns, { maxWidth = 48 } = {}) // 单元格内 | 换行转义
  export function mdCode(text, lang = '')
  export function mdKeyValues(pairs)
  export function clip(text, { head = 20, tail = 60, note = '…' })
  ```
- `src/tools.js`：把 `renderText` 拆成每工具 renderer（`renderHostList`、`renderDockerPs`、`renderDockerStats`、
  `renderFileList`、`renderHistory`），`definitions()` 里各工具的 `output.render` 分别指过去。
  - `ssh_docker ps` → 表格 `Name | State | Status | Ports`；
  - `ssh_docker stats` → `Name | CPU% | MEM | NET I/O`；
  - `ssh_host list` → `* | alias | host | tags | state | summary`；
  - `ssh_file list` → `Type | Size | Mtime | Name`；
  - `ssh_history search` → `when | host | exit | ms | command`；
  - `ssh_exec` 保持纯文本（命令输出原样，含 log_id 提示行）。
- 表格单元超过 `maxWidth` 截断加 `…`；名字中的 `|` 转义为 `\|`。

**测试**：`test/unit/render.test.js`（含管道符、CJK 宽度不做填充对齐只截断）；
client-smoke 不涉及；e2e 抽查一条 `docker ps` 含 `| Name |`。

### C2. 画像刷新分级 — 已实施

**改动**
- `src/probe.sh`：接受参数 `full|light`（缺省 `full`）；`light` 只读 `/proc/stat`、`/proc/meminfo`、
  `/proc/loadavg`、`uptime`，跳过 `docker info`、`df`、`compose ls`。
- `src/profiler.js`：`refresh(alias, { scope = 'full' })`，`light` 时合并到已有 profile（只更新
  `cpu/memory/load/uptime`，保留 OS/磁盘/Docker 字段），`parseProbe` 增 `partial` 标记。
- `src/tools.js` `ssh_host`：`refresh` 参数增 `scope: enum['full','light']`（默认 `full`）。
- `src/api.js` `/refresh`：`body.scope === 'light'` 路由到 `profiler.refresh(alias, {scope:'light'})`。

**测试**：`test/unit/profiler-merge.test.js`（light 结果不覆盖 mounts/docker）；e2e 计时（light < 300ms）。

### C3. 后台长任务 — 已实施

**改动**
- 新建 `src/jobs.js`
  ```js
  export class JobRegistry {
    constructor({ pool, store, logger, maxJobs = 32 })
    async start(alias, command, { cwd, name }) // → { jobId, pid, logPath }
    async status(jobId)                        // → { state:'running'|'exited', pid, exitCode?, startedAt }
    async stop(jobId)                          // kill 远端进程组
    async list(alias)
    forget(jobId)
  }
  ```
  远端落盘：`~/.dsh-ssh/jobs/<jobId>.log`（首次调用建目录）；
  启动命令：`mkdir -p ~/.dsh-ssh/jobs && nohup sh -c '<cmd>' > <log> 2>&1 & echo $!`；
  `status` 用 `kill -0 <pid>`（权限/僵尸时回退 `ps -p <pid>`）；`stop` 用 `kill -TERM -<pid>` 再 `-KILL`。
  本地元数据存 `~/.dsh/ssh/jobs.json`（`{jobId:{alias, command, pid, startedAt, logPath}}`）。
- `src/pool.js`：`exec` 增 `options.detach`（跳过超时包装；`stream` 立即结束）。
- `src/tools.js` `ssh_exec`：参数增
  `detach: boolean`（`true` = 立即返回 jobId）、`job_id: string`、`action: enum['start','status','stop','list']`（`detach` 缺省时默认 `start`）。
  返回体含 `jobId` + `log_id`（远端日志经 SFTP 拉回前 200 行，或提示用 `ssh_file read` 直接读）。
- `src/api.js`：`GET /jobs?host=`、`POST /jobs` `{op:'start'|'stop', ...}`（供后续 UI）。
- `client.js`：暂不做任务面板（阶段 4 的容器抽屉同款思路，可复用）。

**测试**：e2e：`start('sh -c "sleep 2; echo done"')` → status running → 2.5s 后 exited 且 log 含 done；
`stop` 一个 `sleep 300` 后 `kill -0` 失败。

### C4. tags 批量执行

**改动**
- `src/hosts.js`：`listByTags(tags)`（`tags` 命中任一即选，`alias` 精确优先）。
- 新建 `src/batch.js`（纯函数，便于单测）
  ```js
  export function batchRows(results) // [{alias, ok, code, ms, sample}] → Markdown 表
  export function summarize(results)  // {total, ok, failed, slowest}
  ```
- `src/tools.js` `ssh_exec`：参数增 `tags: string[]`（与 `host` 互斥；都不给用侧栏选中）；
  内部 `Promise.allSettled`（并发受 A2 信号量约束，上限 `min(hosts, maxChannelsPerHost)`），
  输出汇总表 + 每台 `log_id`。只读命令才允许批量（`guard.classify` 命中 confirm → 直接拒绝并提示逐台执行）。
- `src/api.js`：不暴露（避免 UI 误触发写操作）。

**测试**：`test/unit/batch.test.js` 聚合/失败混合；e2e：伪服务器跑 1 台，`tags` 命中 1 台正常返回。

### C5. 错误信息带修复建议 — 已实施

**改动**
- `src/util.js`：`export function suggest(error, context)` → `string | undefined`；
  规则表：`exit 127` → 「命令不存在，先 `command -v <bin>`」；`EACCES` 且含 docker.sock →
  「当前用户不在 docker 组：`sudo usermod -aG docker $USER` 后重新登录」；`SSH_NO_KEY_FILE` →
  「检查 hosts.yaml 的 keyPath，或改用 passwordEnv」；`ENOSPC` → 「磁盘满，先 `df -h`」。
- `src/pool.js` / `src/docker.js` / `src/sftp.js`：抛错前 append `suggest(...)`（保持 `code` 不变）。
- `src/tools.js`：错误分支把 suggestion 拼到 message 末尾（模型可据此自纠）。

---

## 阶段 3｜功能（P3，4–6 天）

### D1. 端口转发 / 隧道 — 已实施

> **状态：已实施（v0.1.6）。** 见 `src/tunnel.js`（`TunnelService`）、`src/tools.js` 的 `ssh_tunnel`、`test/fake-ssh-server.mjs` 的 `tcpip` 桥接与 `test/e2e.mjs` 的 7 项隧道检查；未做 D1 里规划的 `hosts.yaml` 自动隧道与 UI tab。

- 新建 `src/tunnel.js`
  ```js
  export class TunnelManager {
    constructor({ pool, logger })
    async open(alias, { kind:'local', remoteHost, remotePort, localPort = 0 }) // → { id, localPort, close }
    list()   // [{id, alias, localPort, remoteHost, remotePort, since, bytes}]
    async close(id)
    async closeAll()
  }
  ```
  `pool` 增加 `raw(alias)` 暴露 ssh2 client；用 `client.forwardOut('127.0.0.1', 0, remoteHost, remotePort)` +
  `net.createServer` 在本地监听；字节计数用于 UI。
- `src/hosts.js` normalizeHost：可选 `tunnels: [{remoteHost, remotePort, localPort, autoStart}]`。
- `index.js`：`ctx.effect(() => tunnel.closeAll(), 'dsh-plugin-ssh:tunnels')`；`autoStart` 在建连后启动。
- `src/api.js`：`GET /tunnels`、`POST /tunnels` `{op:'open'|'close', host, remoteHost, remotePort, localPort}`。
- `client.js`：主机配置页新增「隧道」tab（列表 + 表单 + 开关）。
- `test/fake-ssh-server.mjs`：补 `server.on('tcpip', ...)`（把 `destIP:destPort` 连到本地 echo 服务）。
- `test/e2e.mjs`：开隧道后本地 `net.connect` 发「ping」收到回显。

### D2. SFTP 断点续传 — 已实施

> **状态：已实施（v0.1.6）。** 见 `src/sftp.js` 的 `transfer(..., resume)`、`src/tools.js` 的 `resume` 参数与 `test/e2e.mjs` 的 6 项续传检查（文本负载，非 1MB sha256）。

- `src/sftp.js` `transfer(alias, { localPath, remotePath, direction, resume = false })`：
  - 上传：`stat(remote)` 得 `size`；`createWriteStream(remote, { flags:'r+', start:size })`；
    读流 `createReadStream(local, { start:size })`；`size` 大于本地 → 报错。
  - 下载：`createWriteStream(local, { flags:'a' })`，远端 `createReadStream(remote, { start: localSize })`。
  - 返回 `{ bytes, resumedFrom }`。
- `src/tools.js` `ssh_file` `transfer` 增 `resume: boolean`。
- 测试：`test/unit/sftp-range.test.js`（伪服务器上传 1MB，断在 400KB 后 resume，sha256 一致）。

### D3. 容器日志落盘 — 已实施

> **状态：已实施（v0.1.6）。** 见 `src/docker.js` 的 `logs()`（sink + `excerpt`）、`src/tools.js` 的 `ssh_docker logs` 分支与 `test/docker-logs.test.js`（4 项）。

- `src/docker.js` `logs(alias, { container, tail = 100, timestamps = true, since })`：
  用 `logger.openLog(newId())` 作 `sink` 传给 `pool.exec`，超 4KB/100 行自动落盘；
  返回 `{ excerpt, logId, totalLines }`（`logger.excerpt(logId)` 的 head20/tail60）。
- `src/tools.js` `ssh_docker` `logs`：输出改为 excerpt + `log_id`，提示 `ssh_history(read_log)`。
- 测试：e2e 用伪 docker（脚本输出 300 行）断言 `log_id` 可读。

---

## 阶段 4｜UI（P4，5–7 天，改 `client.js` 单文件）

`client.js` 现状：单文件 React 组件 + 注入 CSS，页面 key `ssh-console`，侧栏 `MonitorStrip`/`MonitorPopover`。
新增内容全部放同文件，控制体积：每加一块先抽 `renderXxx()` 纯函数，便于 smoke 测。

### E1. Sparkline（CPU/内存 60 点）— 已实施（v0.2.0）

> **实际实现**：`src/telemetry.js` 用 `this.series`（`Map<alias, Array<{at,cpu,mem}>>`，上限 60 点）替代计划里的 `history`；
> `/snapshot` 透传 `series`（含离线缓存分支）；`client.js` 的 `sparkline(points, field, tone)` 生成
> `viewBox="0 0 100 26"` 的 `polyline` + `polygon` 面积填充，页面新增「最近 60 次采样」小节。
> 回归：`client-smoke` 29 项、`test/preview.mjs` 预览可截图核对。未做 popover 内嵌（页面小节已覆盖）。
- `src/telemetry.js`：`this.history = new Map()`；`sample()` 成功后 push `{t, cpu, memPct}` 并 `slice(-60)`；
  `snapshot()` 返回 `history: [...]`；`forget(alias)` 清空。
- `src/api.js`：`/snapshot` 原样透传（无需改路由）。
- `client.js`：`function Sparkline({ points, color })` → 24 行 SVG `polyline`（viewBox 100×28），
  popover 内 CPU/RAM 标题右侧各一条；`data-testid="ssh-spark-cpu"`。
- 测试：client-smoke 断言两条 polylines 且点数 = 60；`test/unit/telemetry-ring.test.js` 断言裁剪。

### E2. 命令历史时间线（价值最高）— 已实施（v0.2.0）

> **实际实现**：`src/logger.js` 新增 `recentHistory({host, query, limit})`（读当前 `history.jsonl`、坏行跳过、`slice(-limit).reverse()`）；
> `GET /history?host=&q=&limit=` 返回 `{entries}`；`client.js` 页面新增「最近命令」小节（时间 / exit 徽章 / 主机 / 命令 / 耗时 + 刷新）。
> 与计划的差异：未做「今天/昨天/更早」分组与点开详情（保持一次请求、零额外路由）。
- `src/logger.js`：`async historyPage({ host, query, limit = 50, offset = 0 })`（复用 `search` 的文件扫描，补分页与 host 过滤）。
- `src/api.js`：`GET /history?host=&q=&limit=&offset=` → `{ rows: [{id, ts, host, cwd, command, exitCode, durationMs, logId}], total }`。
- `client.js`：页面新增 `HistorySection`（`<section data-testid="ssh-history">`）：
  时间分组（今天/昨天/更早）→ 行内 `命令 / 退出码 pill / 耗时 / 主机`；点击行展开 `GET /history?id=` 取 log excerpt；
  筛选输入框（防抖 300ms）+ 主机下拉。
- 测试：客户端 smoke 注入 30 条假记录，断言 30 行、退出码 pill 颜色类；api 单测（临时目录 50 条分页）。

### E3. 容器抽屉 — 已实施（v0.2.0）

> **实际实现**：控制台「容器操作」区块提供 `ps`（含 `Ports`）、`logs`、`restart`、`stop`；「仅异常」过滤与
> 运行/总数计数已加；日志仍以内联 `<pre>` 展示（未做成侧滑抽屉，抽屉与内联的取舍已在 v0.2.0 收敛为内联）。

> 「容器操作」小节已实现 `ps`（名称/状态/镜像）、`logs --tail 100`、`restart`、`stop` 四类动作（`POST /docker`）；
> 未做抽屉式日志面板与「仅异常」过滤，日志以 `<pre>` 内联展示。
- `src/api.js`：`GET /containers?host=&all=1` → `docker.ps` 裁剪行；`GET /container-logs?host=&container=&tail=200` → `docker.logs`（落盘 + excerpt + `log_id`）。
- `client.js`：`ContainerDrawer({ host, onClose })`：表 `名称/状态/镜像/端口`，行点击右侧展开日志（`<pre>` 限 200 行）；
  顶部 `运行 x/y` 计数与过滤「仅异常」。
- 测试：smoke：3 个容器（1 exited）→ 表格 3 行、`异常 1` 徽标。

### E4. 舰队总览 — 已实施（v0.2.0）

> **实际实现**：`GET /ssh/api/fleet` + 页面「总览 / 单机」切换 + 卡片墙（离线卡片读本地画像、置灰、不唤醒连接）；
> 与计划的差异：未做卡片内嵌 sparkline（保留在单机页）。

> `POST /batch` 已支持对勾选主机批量「刷新画像 / 断开连接」，主机配置表支持多选；未做卡片墙总览。
- `src/api.js`：`GET /fleet` → 一次读全部 `profiles/*.json` + `knownHosts` + `initial snapshot`（缓存），
  返回 `[{alias, host, tags, online, os, cpu, mem, disk, docker, fingerprint, note}]`（并发 4 读文件）。
- `client.js`：页面顶部「总览 / 单机」切换；总览 = 卡片墙（`grid auto-fill minmax(260px,1fr)`），
  离线卡片置灰 + `data-source="cache"`；点击卡片切到该主机单机视图。
- 测试：smoke：3 卡（1 离线）→ 卡片数、离线类名。

### E5. i18n 收口 — 已实施（v0.3.0）

> **实际实现**：不改调用点的整串映射 —— `client.js` 用 `h()` 包装 `React.createElement`，在创建元素时把
> 字符串子节点与 `title/placeholder/aria-label/alt` 属性经 `translateText()` 翻译（157 条静态文案 `EN_TEXT` +
> 12 条计数模板 `EN_RULES`），命令/路径/文件内容不在映射表内，天然原样透传。
> locale 来源为客户端服务 `ctx.locale.getLocale()`（快照 `id`）+ `subscribe()`，没有该服务时回退 `zh-CN`；
> 未采用 `locale/*.json` 存 UI 文案（那两个文件是插件元数据 title/description），也不引入 `t('ui.*')` 键名体系，
> 理由是单文件客户端里「源码即键」可让映射层零侵入、零遗漏地覆盖现有 157 条文案。
> 验证：`client-smoke` 用 `{id:'en'}` locale stub 渲染，断言英文标题/分区文案出现、命令字面量不变、无中文残留（37 项）；
> `npm run preview:en` 产出英文预览与 `docs/images/console-en.png`。

---

## 阶段 5｜工程化（P5，1–2 天）

### F1. 类型检查

> **状态：资产就绪（v0.3.0），验证待联网。** `tsconfig.json`（`allowJs/checkJs/noEmit/strict`，仅 `index.js` + `src/`）、
> `npm run typecheck`、devDependencies（`typescript`/`@types/node`/`@types/ssh2`）已加；开发机离线无法安装
> TypeScript（`npm install` 无声失败），因此「0 错误」的实跑留待有 registry 的网络环境（CI 已编排）。
- `package.json` `devDependencies`: `typescript ^5.6`、`@types/ssh2 ^1.15`；scripts：`"typecheck": "tsc -p tsconfig.json"`。
- 新建 `tsconfig.json`：`allowJs/checkJs/noEmit/target ES2022/module NodeNext/moduleResolution NodeNext/strict true/types ["node"]`，
  `include: ["index.js","src/**/*.js","test/**/*.mjs"]`（测试文件可先排除）。
- 修错策略：优先修 `src/`；`ssh2` 回调类型用窄化断言；不引入 `any`（用 JSDoc `@type`），
  必要时 `// @ts-expect-error -- <原因>`。
- 验收：`npm run typecheck` 0 错误，且不改运行时行为（三套测试仍绿）。

### F2. 测试迁移 `node:test`
- 新建 `test/unit/*.test.js`（A1/A2/A3/B1/B2/C1/C2/C4/D2 的单测），`npm test = node --test test/unit`。
- 保留 `test/e2e.mjs`（需伪服务器）与 `client-smoke.mjs`（DOM shim 不适合 node:test 进程模型，保持独立脚本）。
- `npm run test:e2e`：先启伪服务器 → 跑 e2e → kill（脚本化 `test/run-e2e.mjs`，避免手动 job_kill）。

### F3. CI

> **状态：已实施（v0.3.0）。** 见 `.github/workflows/ci.yml`：Node 20/22 矩阵，`npm install` → `npm run typecheck`
> → `npm test` → `npm run test:e2e`（伪服务器由 ssh2 自带，无需 openssh-server）。
- 新建 `.github/workflows/ci.yml`：`ubuntu-latest`，Node 20/22 矩阵，`npm ci` → `npm run typecheck` →
  `npm test` → `node test/run-e2e.mjs`（`sudo apt-get install -y openssh-server` 可选，伪服务器用 ssh2 自带，无需）。
- 缓存 `~/.npm`。

### F4. 发布

> **状态：已实施（v0.3.0）。** `CHANGELOG.md` 补 0.3.0；README 安全章节（TOFU/脱敏/审计）与国际化说明已齐；
> `npm pack --dry-run` 校验 `files` 含 `docs/`、`locale/`、`hosts.example.yaml`。市场发布仍需用户侧动作（发布到 bundle 市场）。
- 新建 `CHANGELOG.md`（Keep a Changelog），版本 `0.2.0`；`README` 增「安全模型（TOFU/脱敏/审计）」章节。
- 打包：`npm pack` 校验 `files` 字段含新增 `docs/ROADMAP.md`、`KNOWN_ISSUES`；发布到 DSH 市场前跑
  `plugin_manager install_bundle` 冒烟（本地 link 安装已可用）。

---

## 依赖与顺序

```
A1 ─┐
A2 ─┼→ A3 ─→ B1 ─→ B2 ─→ B3 ─→ C1 ─→ C2 ─→ C4 ─→ C5 ─→ D2 ─→ D3 ─→ E1 ─→ E2 ─→ E3 ─→ E4 ─→ E5
    └→ C3（依赖 A2 信号量，可与 B 并行）
D1 独立（依赖 pool.raw 与伪服务器 tcpip），可随时插入
F1/F2 可在 B 阶段后开始；F3/F4 最后
```

## 风险与决策

| 项 | 风险 | 决策 |
| --- | --- | --- |
| A1 | 远端无 `timeout`（busybox 精简镜像）→ 前置 `command -v` 分支已覆盖 | 接受；无 coreutils 时本地 close + 不保证远端存活 |
| B1 | TOFU 首次连接静默信任仍可能被首次 MITM | 默认 TOFU 但 `list`/UI 展示指纹，`strict` 可选；文档写明 |
| B1 | `hostVerifier` 是同步回调，无法弹窗询问 | 信任在 `trust` 动作/UI 完成，连接只做比对 |
| C1 | DSH 无 code/table 块 | 已确认只有 text 块；用 Markdown 渲染，不做伪块类型 |
| C3 | 远端 `~` 可能不可写（容器） | 启动前 `mkdir -p` 失败则回退 `/tmp/dsh-ssh-jobs` |
| D1 | `forwardOut` 需 `direct-tcpip` 支持 | 伪服务器补 handler；真机 OpenSSH 默认支持 |
| E2 | `history.jsonl` 14 天全扫可能慢 | 先按天文件名预筛（`mtime`+文件名），再流式读 |

## 交付验收（每阶段结束都要跑）

1. `node --check index.js client.js src/*.js`
2. `npm run typecheck`（F1 之后）
3. `node test/client-smoke.mjs` ≥ 25、`node test/config-store.mjs` ≥ 34
4. `node test/fake-ssh-server.mjs 2222 &` → `node test/e2e.mjs` 全绿 → kill
5. `node test/preview.mjs` 出三张截图，视觉无回归（改了 UI 的阶段）
6. 涉及 hosts.yaml/known_hosts 的改动，手工验证 `~/.dsh/ssh/` 落盘内容不含明文凭证
