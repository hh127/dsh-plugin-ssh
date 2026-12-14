/**
 * Control surface for dsh-plugin-ssh.
 *
 * Three registered pieces:
 * - `main` + `sidebar.panellist` — the full console page: live metrics, host
 *   detail, mounts, exits and the visual host editor that writes `hosts.yaml`.
 * - `sidebar.footer.action` — a compact always-visible strip above Settings.
 * - `shell.overlay` — the frame-wide layer that renders the detail popover.
 *
 * The widgets never open an SSH connection by themselves: they poll
 * `/ssh/api/state` and `/ssh/api/snapshot`, and the snapshot endpoint answers
 * from the on-disk profile cache while the pool holds no connection (grey dot =
 * cached values). One telemetry refresh runs once per browser session, so the
 * strip has something live to show without waking idle hosts.
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-ssh',
  factory(require) {
    const React = require('react')
    /**
     * Interface copy. The map keys are the zh-CN source strings used in the
     * render pipeline; when the client locale is English the wrapper below
     * swaps them (and a few counter templates) on the way into React. Dynamic
     * sentences that embed numbers or paths are covered by EN_RULES.
     */
    const EN_TEXT = {
      快捷命令: 'Quick commands',
      '只读诊断；变更类命令会要求二次确认': 'Read-only diagnostics; mutating commands ask for confirmation',
      '任意命令（变更类会先确认）': 'Any command (mutations ask first)',
      '执行中…': 'Running…',
      执行: 'Run',
      确认执行: 'Confirm run',
      容器操作: 'Containers',
      '仅异常 ✓': 'Failing ✓',
      仅异常: 'Failing',
      '刷新中…': 'Refreshing…',
      刷新容器: 'Refresh containers',
      '加载中…': 'Loading…',
      '该主机无 Docker 或暂不可用': 'Docker is unavailable on this host',
      容器: 'Container',
      状态: 'State',
      端口: 'Ports',
      镜像: 'Image',
      操作: 'Actions',
      日志: 'Logs',
      重启: 'Restart',
      停止: 'Stop',
      文件浏览: 'Files',
      '目录列表与文本预览 · SFTP': 'Directory listing and text preview · SFTP',
      浏览: 'Browse',
      '输入远端路径后点「浏览」；文本文件可「预览」前 200 行。': 'Enter a remote path and hit Browse; text files can preview the first 200 lines.',
      预览: 'Preview',
      在线: 'Online',
      连接中: 'Connecting',
      离线缓存: 'Offline (cache)',
      接口错误: 'API error',
      未配置: 'Not configured',
      未知: 'Unknown',
      未记录: 'Not recorded',
      未配置主机: 'No host configured',
      在控制台页面添加第一台主机: 'Add your first host on the SSH console page',
      关闭: 'Close',
      '还没有主机配置。打开侧边栏 SSH 面板，在「主机配置」里添加第一台。': 'No hosts yet. Open the SSH panel and add your first host under Host config.',
      运行状态: 'Runtime',
      实时采样: 'Live sampling',
      '离线 · 缓存数据': 'Offline · cached data',
      缓存: 'Cache',
      指纹: 'Fingerprint',
      挂载点: 'Mounts',
      收起: 'Collapse',
      刷新画像: 'Refresh profile',
      '采样中…': 'Sampling…',
      采样刷新: 'Refresh sample',
      '断开中…': 'Disconnecting…',
      释放连接: 'Release connection',
      基础: 'Basics',
      '别名 *': 'Alias *',
      '字母/数字/._-，同时用作文件名': 'Letters/digits/._- (also the file name)',
      显示名: 'Display name',
      默认与别名相同: 'Defaults to the alias',
      '地址 *': 'Address *',
      '192.168.1.10 或 nas.local': '192.168.1.10 or nas.local',
      用户: 'User',
      '认证（只填私钥路径或环境变量名）': 'Auth (key path or env var name only)',
      私钥路径: 'Key path',
      '~/.ssh/id_ed25519（推荐）': '~/.ssh/id_ed25519 (recommended)',
      密码环境变量名: 'Password env var',
      '例如 NAS_PASSWORD': 'e.g. NAS_PASSWORD',
      私钥口令环境变量名: 'Key passphrase env var',
      '可选，例如 KEY_PASSPHRASE': 'Optional, e.g. KEY_PASSPHRASE',
      元信息: 'Metadata',
      标签: 'Tags',
      '逗号分隔，例如 nas,storage': 'Comma separated, e.g. nas,storage',
      备注: 'Note',
      '给 Agent 的说明，例如「NAS 只跑 Docker」': 'Hint for the Agent, e.g. "NAS runs Docker only"',
      '空闲回收（分钟）': 'Idle recycle (minutes)',
      '默认 5': 'Default 5',
      主机密钥校验: 'Host key check',
      跟随全局策略: 'Follow global policy',
      'TOFU（首次自动记录）': 'TOFU (record on first connect)',
      'strict（未信任即拒绝）': 'strict (reject untrusted)',
      'off（不校验，危险）': 'off (no check, unsafe)',
      '保存中…': 'Saving…',
      保存主机: 'Save host',
      取消: 'Cancel',
      关闭: 'Close',
      '关闭面板（Esc）': 'Close panel (Esc)',
      '保存前自动备份为 hosts.yaml.bak': 'Backed up to hosts.yaml.bak before saving',
      '认证（私钥优先；也可直接存密码）': 'Auth (key first; a saved password also works)',
      登录密码: 'Login password',
      '留空则不修改；保存到本机（加密）': 'Leave blank to keep; stored locally, encrypted',
      '已保存密码（不回显）。填写新密码会覆盖。': 'A password is saved and never shown; a new value replaces it.',
      清除已保存密码: 'Clear saved password',
      '不能同时填写新密码和清除已保存密码': 'Type a new password or clear the saved one — not both',
      认证: 'Auth',
      密码: 'Password',
      私钥: 'Key',
      环境变量: 'Env var',
      未配置: 'Not set',
      别名不能为空: 'Alias is required',
      地址不能为空: 'Address is required',
      '端口必须是 1-65535 的整数': 'Port must be an integer between 1 and 65535',
      空闲回收必须是正整数分钟: 'Idle recycle must be a positive whole number of minutes',
      '配置已被其他窗口修改，已载入最新内容，请核对后再保存': 'Config changed in another window; latest content loaded, review and save again',
      '配置已被其他窗口修改，已载入最新内容，请重新确认删除': 'Config changed in another window; latest content loaded, confirm the delete again',
      '配置已被其他窗口修改，已载入最新内容': 'Config changed in another window; latest content loaded',
      'SSH 控制台': 'SSH console',
      单机: 'Detail',
      总览: 'Overview',
      刷新列表: 'Refresh list',
      快速开始: 'Quick start',
      接入你的第一台主机: 'Add your first host',
      '在下方「主机配置」里点「+ 添加主机」即可，无需手写 YAML。也可以直接创建 ': 'Click “+ Add host” under Host config below — no YAML needed. Or create ',
      '，凭证可用私钥、密码或环境变量。': ' directly; credentials can be a key, a saved password, or an env var.',
      '选中主机后，Agent 的 ssh_exec 等工具默认连它；更多字段见 hosts.example.yaml。': 'The selected host is the default target for ssh_exec and friends; see hosts.example.yaml for every field.',
      当前主机: 'Current host',
      '点选即切换，Agent 默认目标同步更新': 'Click to switch; the Agent default target follows',
      暂无负载数据: 'No load data',
      内存: 'Memory',
      暂无内存数据: 'No memory data',
      '磁盘 /': 'Disk /',
      暂无磁盘数据: 'No disk data',
      全部运行中: 'All running',
      '暂无 Docker 数据': 'No Docker data',
      '最近 60 次采样': 'Last 60 samples',
      实时: 'Live',
      'CPU % · 内存 %': 'CPU % · Memory %',
      主机详情: 'Host details',
      '实时 · 采样中': 'Live · sampling',
      '缓存 · 连接已释放': 'Cached · connection released',
      目标: 'Target',
      更新时间: 'Updated',
      '还没有挂载点数据 —— 点「刷新画像」采集一次。': 'No mount data yet — hit Refresh profile.',
      异常退出容器: 'Exited containers',
      已断开: 'Disconnected',
      画像已刷新: 'Profile refreshed',
      最近命令: 'Recent commands',
      刷新: 'Refresh',
      '这台主机还没有命令历史；Agent 执行后会出现在这里。': 'No command history yet; Agent runs will show up here.',
      主机配置: 'Host config',
      '+ 添加主机': '+ Add host',
      '写入 ': 'Writes to ',
      '，保存前自动备份为 .bak。密码单独加密保存在 secrets.json，不会写进 hosts.yaml。': ', with an automatic .bak backup. Passwords live encrypted in secrets.json, never in hosts.yaml.',
      还没有主机: 'No hosts yet',
      '点右上角「+ 添加主机」填第一台，填完立即生效。': 'Click “+ Add host” above to add your first; it takes effect immediately.',
      勾选主机可批量操作: 'Select hosts for batch actions',
      批量刷新画像: 'Refresh profiles',
      批量断开: 'Disconnect',
      清空: 'Clear',
      选择: 'Select',
      主机: 'Host',
      地址: 'Address',
      选择这台主机: 'Select this host',
      默认: 'Default',
      编辑: 'Edit',
      设为默认: 'Set default',
      确认删除: 'Confirm delete',
      删除: 'Delete',
      'Agent 用 ssh_host(profile) 读这台主机的画像；侧边栏选中的主机是 ssh_exec 的默认目标。': 'The Agent reads this host via ssh_host(profile); the selected host is ssh_exec’s default target.',
      舰队总览: 'Fleet overview',
      '离线卡片读本地画像缓存，不会唤醒连接': 'Offline cards read the local profile cache without waking a connection',
      当前: 'Current',
      未采集画像: 'No profile yet',
      无指纹: 'No fingerprint',
      主机密钥: 'Host keys',
      '首次连接按 TOFU 记录主机指纹；指纹变化时连接会被拒绝，核对无误后再信任。': 'TOFU records the host key on first connect; a changed key is rejected until you verify and trust it.',
      未选择主机: 'No host selected',
      '未信任 · 首次连接自动记录': 'Untrusted · recorded automatically on first connect',
      遗忘密钥: 'Forget key',
      主机密钥校验未通过: 'Host key verification failed',
      '信任中…': 'Trusting…',
      '搜索主机：别名 / 地址 / 标签': 'Search hosts: alias / address / tags',
      搜索主机: 'Search hosts',
      '没有匹配的主机，换个关键词或清空搜索。': 'No host matches; try another keyword or clear the search.',
      收起主机: 'Collapse hosts',
      '正在切换主机': 'Switching host',
      '正在刷新列表': 'Refreshing list',
      '正在刷新画像': 'Refreshing profile',
      '正在采样': 'Sampling',
      '正在释放连接': 'Releasing connection',
      '正在信任指纹': 'Trusting fingerprint',
      '正在遗忘密钥': 'Forgetting key',
      '正在读取主机状态': 'Reading host state',
      '尚未配置主机': 'No host configured yet',
      关闭: 'Close',
      '关闭面板（Esc）': 'Close panel (Esc)',
      '显示全部': 'Show all',
      '关闭状态卡': 'Dismiss card',
      '关闭状态卡（可在 SSH 控制台重新打开）': 'Dismiss card (reopen it in the SSH console)',
      界面: 'Appearance',
      '在侧栏底部显示状态卡': 'Show the status card above Settings',
      '关闭后刷新和重启都保持，勾选即可恢复': 'Stays off across reloads and restarts; tick to bring it back',
      信任此指纹: 'Trust this fingerprint',
      最近变更: 'Recent changes',
    }

    /** Counter templates: matched in order, each gets the regex match array. */
    const EN_RULES = [
      [/^(\d+) 台主机$/, (m) => `${m[1]} hosts`],
      [/^采样 (\d+)s$/, (m) => `sample ${m[1]}s`],
      [/^(\d+) 个$/, (m) => String(m[1])],
      [/^策略 (.*)$/, (m) => `policy ${m[1]}`],
      [/^(\d+) 个已记录$/, (m) => `${m[1]} recorded`],
      [/^(\d+) 台主机已断开$/, (m) => `${m[1]} hosts disconnected`],
      [/^(\d+) 台主机画像已刷新$/, (m) => `${m[1]} profiles refreshed`],
      [/^(\d+) 台成功，(\d+) 台失败：/, (m) => `${m[1]} ok, ${m[2]} failed: `],
      [/^(\d+) 个异常退出$/, (m) => `${m[1]} exited`],
      [/^占用 (\d+)%$/, (m) => `${m[1]}% used`],
      [/^剩余 ([\d.]+)G$/, (m) => `${m[1]}G free`],
      [/^异常退出容器 · (\d+)$/, (m) => `Exited containers · ${m[1]}`],
      [/^显示全部 (\d+) 台$/, (m) => `Show all ${m[1]}`],
      [/^连接异常：(.*)$/, (m) => `Connection error: ${m[1]}`],
    ]

    /** Active client locale id; defaults to the zh-CN source copy. */
    let localeId = 'zh-CN'

    /** Plugin context captured in `apply`; the layout service is read from it. */
    let pluginContext = null

    /** Cached host layout service: the only supported way off a `main` panel. */
    let hostLayout = undefined

    /**
     * Resolve the host's layout service, caching the first hit. Read lazily so a
     * service mounted after `apply`, or a host without one, stays harmless.
     * @returns {object|undefined} the layout service, when the host exposes one.
     */
    function resolveLayout() {
      if (hostLayout !== undefined) return hostLayout
      if (pluginContext === null) return undefined
      try {
        const found = typeof pluginContext.get === 'function' ? pluginContext.get('layout') : undefined
        if (found !== undefined) {
          hostLayout = found
          return found
        }
      } catch { /* the context does not expose the service through get */ }
      try {
        const found = pluginContext.layout
        if (found !== undefined) {
          hostLayout = found
          return found
        }
      } catch { /* hosts without a layout service keep the button inert */ }
      return undefined
    }

    /**
     * Forget the cached layout service. A rebuilt host bundle can leave the
     * cache pointing at a detached controller, so a failed call re-resolves
     * instead of leaving the button permanently dead.
     * @param {unknown} reason - the failure that proved the cache stale.
     */
    function dropLayout(reason) {
      hostLayout = undefined
      try {
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn('dsh-plugin-ssh: layout service call failed, re-resolving', reason)
        }
      } catch { /* hosts without a console */ }
    }

    /**
     * Hand focus back to the Conversation after the panel closes: without it
     * the keyboard focus lands on <body> and the next keystroke is lost. Runs
     * one tick late so the panel's own fields are unmounted first.
     * @returns {void}
     */
    function focusConversation() {
      if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return
      const deliver = () => {
        const selectors = [
          '[data-dsh-composer] textarea',
          '[data-dsh-composer] [contenteditable="true"]',
          'main textarea',
          'main [contenteditable="true"]',
          'textarea',
        ]
        for (const selector of selectors) {
          let target
          try { target = document.querySelector(selector) } catch { target = null }
          if (target !== null && target !== undefined && typeof target.focus === 'function') {
            try { target.focus(); return } catch { /* detached node */ }
          }
        }
      }
      try {
        if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
          window.setTimeout(deliver, 0)
          return
        }
      } catch { /* no window timer */ }
      deliver()
    }

    /**
     * Leave the console panel for the Conversation: the host reserves `null`
     * for the Conversation and keeps the current Session. Inert, never fatal,
     * when the host exposes no layout service.
     * @returns {boolean} whether the panel selection was handed to the host.
     */
    function closePanel() {
      let layout = resolveLayout()
      if (layout === undefined || typeof layout.selectPanel !== 'function') return false
      try {
        layout.selectPanel(null)
      } catch (error) {
        dropLayout(error)
        layout = resolveLayout()
        if (layout === undefined || typeof layout.selectPanel !== 'function') return false
        try {
          layout.selectPanel(null)
        } catch (second) {
          dropLayout(second)
          return false
        }
      }
      focusConversation()
      return true
    }

    function isEnglish() {
      return String(localeId).toLowerCase().startsWith('en')
    }

    /** Translate one zh-CN interface string when the locale is English. */
    function translateText(text) {
      if (!isEnglish()) return text
      const known = EN_TEXT[text]
      if (known !== undefined) return known
      for (const [pattern, swap] of EN_RULES) {
        const match = pattern.exec(text)
        if (match !== null) return swap(match)
      }
      return text
    }

    function translateChild(child) {
      if (typeof child === 'string') return translateText(child)
      if (Array.isArray(child)) return child.map(translateChild)
      return child
    }

    /** Attributes that carry user-visible copy and are safe to translate. */
    const ATTR_TEXT = new Set(['title', 'placeholder', 'aria-label', 'alt'])

    function translateProps(props) {
      if (props === null || props === undefined || !isEnglish()) return props
      let next = null
      for (const [key, value] of Object.entries(props)) {
        if (!ATTR_TEXT.has(key) || typeof value !== 'string') continue
        const swapped = translateText(value)
        if (swapped === value) continue
        next = next ?? { ...props }
        next[key] = swapped
      }
      return next ?? props
    }

    /**
     * React.createElement wrapper that translates interface copy on the way
     * in, so every render site keeps one literal per label while the widget
     * still follows the client locale.
     */
    const h = (tag, props, ...children) =>
      React.createElement(tag, translateProps(props), ...children.map(translateChild))
    const { useCallback, useEffect, useRef, useState } = React

    const API = '/ssh/api'
    const STATE_POLL_MS = 20_000
    const FALLBACK_SAMPLE_MS = 8_000

    /** Tiny external store for the popover, shared by the two slot components. */
    const popover = { open: false, listeners: new Set() }
    function setPopover(open) {
      if (popover.open === open) return
      popover.open = open
      for (const listener of popover.listeners) listener()
    }
    function usePopoverOpen() {
      const [open, setOpen] = useState(popover.open)
      useEffect(() => {
        const listener = () => setOpen(popover.open)
        popover.listeners.add(listener)
        return () => popover.listeners.delete(listener)
      }, [])
      return open
    }

    /**
     * Whether the footer strip is shown.
     *
     * The choice is a preference, not a per-load state: it is written to
     * `~/.dsh/ssh/ui.json` through the API, so it survives a reload and a
     * restart. `null` means "not read from the host yet"; callers treat that as
     * visible, so a failed read never hides the strip on its own.
     */
    const statusBar = { value: null, listeners: new Set() }
    function setStatusBar(visible) {
      if (statusBar.value === visible) return
      statusBar.value = visible
      for (const listener of statusBar.listeners) listener()
    }
    function useStatusBar() {
      const [visible, setVisible] = useState(statusBar.value)
      useEffect(() => {
        const listener = () => setVisible(statusBar.value)
        statusBar.listeners.add(listener)
        return () => statusBar.listeners.delete(listener)
      }, [])
      return statusBar.value
    }
    /** One shared read of the stored preference; a failure retries next mount. */
    let statusBarLoad = null
    function loadStatusBar() {
      if (statusBarLoad === null) {
        statusBarLoad = request('/ui').then((payload) => {
          setStatusBar(payload?.ui?.statusBar !== false)
        }).catch(() => {
          statusBarLoad = null
          if (statusBar.value === null) setStatusBar(true)
        })
      }
      return statusBarLoad
    }
    /** Show or hide the strip and remember the choice on this computer. */
    function rememberStatusBar(visible) {
      setStatusBar(visible)
      return request('/ui', { statusBar: visible }).catch(() => undefined)
    }

    /**
     * Read one session-scoped UI value. Storage can be unavailable (private
     * mode, embedded webview), so every failure falls back silently.
     * @param {string} key - storage key.
     * @param {string} fallback - value when nothing is stored.
     * @returns {string} the stored string or the fallback.
     */
    function readSession(key, fallback) {
      try {
        if (typeof window === 'undefined' || window.sessionStorage === undefined) return fallback
        const value = window.sessionStorage.getItem(key)
        return value === null || value === undefined ? fallback : String(value)
      } catch { return fallback }
    }

    /**
     * Write one session-scoped UI value, ignoring storage failures.
     * @param {string} key - storage key.
     * @param {string|number} value - value to store as text.
     * @returns {void}
     */
    function writeSession(key, value) {
      try {
        if (typeof window === 'undefined' || window.sessionStorage === undefined) return
        window.sessionStorage.setItem(key, String(value))
      } catch { /* storage unavailable */ }
    }

    /** True when a fetch was cut off through its AbortSignal. */
    function isAbortError(error) {
      if (error === null || typeof error !== 'object') return false
      const name = /** @type {any} */ (error).name
      return name === 'AbortError' || name === 'TimeoutError'
    }

    /**
     * GET/POST one JSON endpoint; throws a readable error on a non-2xx answer.
     * @param {string} path - endpoint under the plugin API root.
     * @param {object} [body] - JSON body for a POST.
     * @param {AbortSignal} [signal] - cancels the fetch when the caller unmounts.
     * @returns {Promise<any>} parsed answer.
     */
    async function request(path, body, signal) {
      const init = body === undefined
        ? { headers: { accept: 'application/json' }, signal }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal }
      const response = await fetch(`${API}${path}`, init)
      const text = await response.text()
      const payload = text === '' ? {} : JSON.parse(text)
      if (!response.ok) {
        const error = new Error(payload.error ?? `HTTP ${response.status}`)
        /** Status and body stay on the error so callers can react to a conflict. */
        error.status = response.status
        error.payload = payload
        throw error
      }
      return payload
    }

    /**
     * Turn a failed config write into a console message. A stamp conflict
     * (another window saved first) also reloads the fresh document.
     * @param {unknown} error - failure from `request`.
     * @param {(config: object) => void} [applyConfig] - setter for the reloaded document.
     * @returns {boolean} true when the caller should keep its form open.
     */
    function handleConfigError(error, applyConfig) {
      const conflict = error !== null && typeof error === 'object' && /** @type {any} */ (error).status === 409
      if (conflict && typeof applyConfig === 'function') {
        const fresh = /** @type {any} */ (error).payload?.config
        if (fresh !== undefined) applyConfig(fresh)
        return true
      }
      return false
    }

    /**
     * Poll the plugin API. Polling pauses while the tab is hidden so a
     * backgrounded window costs nothing.
     * @param {boolean} enabled - false disables all polling (rail, no host…).
     * @returns {object} view model plus the action callbacks.
     */
    function useMonitor(enabled) {
      const [state, setState] = useState({ loading: true, error: null, payload: null })
      const [snapshot, setSnapshot] = useState(null)
      const [busy, setBusy] = useState(null)
      const mounted = useRef(true)
      const selectedRef = useRef(null)
      /** Cancels every in-flight request when the panel unmounts. */
      const abortRef = useRef(null)

      const applyState = useCallback((payload) => {
        selectedRef.current = payload?.selected ?? null
        setState({ loading: false, error: null, payload })
      }, [])

      const loadState = useCallback(async () => {
        try {
          const payload = await request('/state', undefined, abortRef.current?.signal)
          if (mounted.current) applyState(payload)
          return payload
        } catch (error) {
          if (isAbortError(error)) return null
          if (mounted.current) setState((current) => ({ ...current, loading: false, error: error instanceof Error ? error.message : String(error) }))
          return null
        }
      }, [applyState])

      const loadSnapshot = useCallback(async () => {
        if (selectedRef.current === null) return
        try {
          const payload = await request(`/snapshot?host=${encodeURIComponent(selectedRef.current)}`, undefined, abortRef.current?.signal)
          if (mounted.current) setSnapshot(payload?.snapshot ?? null)
        } catch (error) {
          if (isAbortError(error)) return
          if (mounted.current) setSnapshot(null)
        }
      }, [])

      useEffect(() => {
        mounted.current = true
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        abortRef.current = controller
        return () => {
          mounted.current = false
          abortRef.current = null
          if (controller !== null) controller.abort()
        }
      }, [])

      // First load + the once-per-session telemetry warm-up.
      useEffect(() => {
        if (!enabled) return undefined
        let cancelled = false
        void (async () => {
          const payload = await loadState()
          if (cancelled || payload?.selected == null) return
          const key = `dsh-ssh:warm:${payload.selected}`
          let warmed = true
          try {
            warmed = window.sessionStorage.getItem(key) === '1'
            window.sessionStorage.setItem(key, '1')
          } catch { /* storage unavailable: warm up every load */ }
          if (warmed) { await loadSnapshot(); return }
          try {
            await request('/refresh', { host: payload.selected, scope: 'telemetry' })
          } catch { /* the host may be unreachable; the cache branch still renders */ }
          if (!cancelled) await loadSnapshot()
        })()
        return () => { cancelled = true }
      }, [enabled, loadState, loadSnapshot])

      // State + snapshot polling, suspended while the tab is hidden.
      useEffect(() => {
        if (!enabled) return undefined
        let stateTimer
        let sampleTimer
        const start = () => {
          stop()
          stateTimer = setInterval(() => { void loadState() }, STATE_POLL_MS)
          const interval = state?.payload?.intervalMs ?? FALLBACK_SAMPLE_MS
          sampleTimer = setInterval(() => { void loadSnapshot() }, Math.max(2_000, interval))
        }
        const stop = () => {
          if (stateTimer !== undefined) clearInterval(stateTimer)
          if (sampleTimer !== undefined) clearInterval(sampleTimer)
          stateTimer = undefined
          sampleTimer = undefined
        }
        const onVisibility = () => {
          if (document.visibilityState === 'visible') {
            void loadState()
            void loadSnapshot()
            start()
          } else {
            stop()
          }
        }
        if (document.visibilityState === 'visible') start()
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          document.removeEventListener('visibilitychange', onVisibility)
          stop()
        }
      }, [enabled, loadState, loadSnapshot])

      const select = useCallback(async (alias) => {
        setBusy('select')
        try {
          await request('/select', { host: alias })
          const payload = await loadState()
          if (payload?.selected != null) {
            selectedRef.current = payload.selected
            setSnapshot(null)
            try {
              await request('/refresh', { host: payload.selected, scope: 'telemetry' })
            } catch { /* unreachable host: the cache branch still renders */ }
            await loadSnapshot()
          }
        } catch (error) {
          if (mounted.current) setState((current) => ({ ...current, error: error instanceof Error ? error.message : String(error) }))
        } finally {
          if (mounted.current) setBusy(null)
        }
      }, [loadState, loadSnapshot])

      const refresh = useCallback(async (scope) => {
        const alias = selectedRef.current
        if (alias === null) return
        setBusy(scope)
        try {
          await request('/refresh', { host: alias, scope })
          await loadState()
          await loadSnapshot()
        } catch (error) {
          if (mounted.current) setState((current) => ({ ...current, error: error instanceof Error ? error.message : String(error) }))
        } finally {
          if (mounted.current) setBusy(null)
        }
      }, [loadState, loadSnapshot])

      const disconnect = useCallback(async () => {
        const alias = selectedRef.current
        if (alias === null) return
        setBusy('disconnect')
        try {
          await request('/disconnect', { host: alias })
          await loadState()
          await loadSnapshot()
        } catch (error) {
          if (mounted.current) setState((current) => ({ ...current, error: error instanceof Error ? error.message : String(error) }))
        } finally {
          if (mounted.current) setBusy(null)
        }
      }, [loadState, loadSnapshot])

      const [keys, setKeys] = useState(null)
      const [audit, setAudit] = useState([])

      /** Host-key store snapshot: policy plus one record per trusted alias. */
      const loadKeys = useCallback(async () => {
        try {
          const payload = await request('/fingerprints')
          if (mounted.current) setKeys(payload)
        } catch {
          // Older host half without the route: the console simply omits the row.
          if (mounted.current) setKeys(null)
        }
      }, [])

      /** Recent mutation decisions, newest first. */
      const loadAudit = useCallback(async () => {
        try {
          const payload = await request('/audit?limit=20')
          if (mounted.current) setAudit(Array.isArray(payload?.entries) ? payload.entries : [])
        } catch {
          if (mounted.current) setAudit([])
        }
      }, [])

      /** Accept a host key (explicit fingerprint, or the pending one the host presented). */
      const trustKey = useCallback(async (alias, fingerprint) => {
        setBusy('trust')
        try {
          await request('/trust', { host: alias, fingerprint })
          await loadKeys()
          await loadState()
          await loadAudit()
        } catch (error) {
          if (mounted.current) setState((current) => ({ ...current, error: error instanceof Error ? error.message : String(error) }))
        } finally {
          if (mounted.current) setBusy(null)
        }
      }, [loadAudit, loadKeys, loadState])

      /** Forget a trusted key so the next connection is TOFU again. */
      const forgetKey = useCallback(async (alias) => {
        setBusy('forget')
        try {
          await request('/forget-key', { host: alias })
          await loadKeys()
          await loadState()
        } catch (error) {
          if (mounted.current) setState((current) => ({ ...current, error: error instanceof Error ? error.message : String(error) }))
        } finally {
          if (mounted.current) setBusy(null)
        }
      }, [loadKeys, loadState])

      useEffect(() => {
        if (!enabled) return undefined
        void loadKeys()
        void loadAudit()
        return undefined
      }, [enabled, loadKeys, loadAudit])

      return {
        state, snapshot, busy, select, refresh, disconnect, reload: loadState,
        keys, audit, loadKeys, loadAudit, trustKey, forgetKey,
        send: (path, body) => request(path, body, abortRef.current?.signal),
      }
    }

    /** `12.3` → `12.3`; keeps the strip short. */
    function formatNumber(value, digits) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return value.toFixed(digits)
    }

    /** `16.0` MiB totals are shown as GiB with one decimal. */
    function formatMb(mb) {
      if (typeof mb !== 'number' || !Number.isFinite(mb) || mb <= 0) return '—'
      return mb >= 1024 ? `${(mb / 1024).toFixed(1)}G` : `${Math.round(mb)}M`
    }

    function formatUptime(seconds) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '—'
      const days = Math.floor(seconds / 86_400)
      const hours = Math.floor((seconds % 86_400) / 3_600)
      return days > 0 ? `${days}d ${hours}h` : `${hours}h ${Math.floor((seconds % 3_600) / 60)}m`
    }

    /** Green = live, amber = connecting/unknown, grey = cached (offline). */
    function dotState(host, snapshot, error) {
      if (error !== null) return 'error'
      if (host === undefined) return 'unknown'
      if (host.online) return 'online'
      if (snapshot?.online === true) return 'online'
      return host.state === 'unknown' ? 'unknown' : 'cached'
    }

    /** One-click commands; all read-only diagnostics. */
    const QUICK_COMMANDS = [
      'uname -a',
      'df -h',
      'free -m',
      'uptime',
      'docker ps',
      'systemctl status nginx',
      'df -h; free -m; uptime',
    ]

    /**
     * Container actions, a quick-command bar and a remote file browser.
     * Everything goes through the JSON API, so the widget needs no extra
     * transport; failed actions surface inline instead of throwing.
     */
    function renderOps(props) {
      const { monitor, alias, dockerOn, enabled } = props
      const [rows, setRows] = useState(null)
      const [note, setNote] = useState('')
      const [log, setLog] = useState('')
      const [command, setCommand] = useState('')
      const [commandOut, setCommandOut] = useState('')
      const [pending, setPending] = useState(null)
      const [path, setPath] = useState('/etc')
      const [entries, setEntries] = useState(null)
      const [preview, setPreview] = useState('')
      const [busyOp, setBusyOp] = useState('')
      const [onlyFailing, setOnlyFailing] = useState(false)

      const post = useCallback((body) => monitor.send('/docker', { host: alias, ...body }), [monitor, alias])
      const files = useCallback((body) => monitor.send('/files', { host: alias, ...body }), [monitor, alias])

      const containers = useCallback(async () => {
        setBusyOp('ps')
        try {
          const data = await post({ op: 'ps', all: true, ports: true })
          setRows(Array.isArray(data?.containers) ? data.containers : [])
          setNote('')
        } catch (error) {
          setNote(error instanceof Error ? error.message : String(error))
        } finally {
          setBusyOp('')
        }
      }, [post])

      const act = useCallback(async (op, container) => {
        setBusyOp(`${op}:${container}`)
        try {
          const data = await post({ op, container })
          setLog(op === 'logs'
            ? String(data?.text ?? '')
            : `${op} ${container} → exit ${data?.exitCode ?? '?'}\n${data?.output ?? ''}`.trim())
          await containers()
        } catch (error) {
          setLog(error instanceof Error ? error.message : String(error))
        } finally {
          setBusyOp('')
        }
      }, [post, containers])

      const run = useCallback(async (text, confirm) => {
        const value = String(text ?? '').trim()
        if (value === '') return
        setBusyOp('exec')
        try {
          const data = await monitor.send('/exec', { host: alias, command: value, confirm: confirm === true })
          setPending(null)
          setCommandOut(`$ ${value}\nexit ${data?.exitCode ?? '?'} · ${data?.runtimeMs ?? '?'}ms\n\n${data?.output ?? ''}`.trim())
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (/needs approval|确认/.test(message)) setPending({ command: value, reason: message })
          setCommandOut(`$ ${value}\n${message}`)
        } finally {
          setBusyOp('')
        }
      }, [monitor, alias])

      const browse = useCallback(async (target) => {
        setBusyOp('files')
        try {
          const data = await files({ op: 'list', path: target })
          setEntries(Array.isArray(data?.entries) ? data.entries : [])
          setPath(String(data?.path ?? target))
          setPreview('')
        } catch (error) {
          setEntries(null)
          setPreview(error instanceof Error ? error.message : String(error))
        } finally {
          setBusyOp('')
        }
      }, [files])

      const openFile = useCallback(async (name) => {
        setBusyOp('read')
        try {
          const data = await files({ op: 'read', path: name })
          const lines = Array.isArray(data?.lines) ? data.lines.join('\n') : ''
          setPreview(`${name} · ${data?.totalLines ?? '?'} lines${data?.truncated === true ? ' (first 200 shown)' : ''}\n\n${lines}`)
        } catch (error) {
          setPreview(error instanceof Error ? error.message : String(error))
        } finally {
          setBusyOp('')
        }
      }, [files])

      useEffect(() => {
        setRows(null)
        setEntries(null)
        setPreview('')
        setLog('')
        setCommandOut('')
        setPending(null)
        if (dockerOn) void containers()
        else void browse('/etc')
        // Only re-run when the host changes; the loaders are stable callbacks.
      }, [alias])

      if (enabled !== true || alias === '') return null

      return h('div', { className: 'dsh-ssh-ops' },
        h('section', { className: 'dsh-ssh-surface' },
          h('div', { className: 'dsh-ssh-surface-head' },
            h('div', { className: 'dsh-ssh-surface-head-main' },
              h('h2', { className: 'dsh-ssh-surface-title' }, '快捷命令'),
              h('span', { className: 'dsh-ssh-hint-inline' }, '只读诊断；变更类命令会要求二次确认'),
            ),
          ),
          h('div', { className: 'dsh-ssh-chips' }, QUICK_COMMANDS.map(text => h('button', {
            type: 'button',
            key: text,
            className: 'dsh-ssh-chip',
            disabled: busyOp !== '',
            onClick: () => { setCommand(text); void run(text, false) },
          }, text))),
          h('div', { className: 'dsh-ssh-chips' },
            h('input', {
              className: 'dsh-ssh-input dsh-ssh-ops-input',
              placeholder: '任意命令（变更类会先确认）',
              value: command,
              onChange: event => { setCommand(event.target.value); setPending(null) },
            }),
            button(busyOp === 'exec' ? '执行中…' : '执行', () => { void run(command, pending !== null && pending.command === command.trim()) }, { variant: 'primary', disabled: busyOp !== '' || command.trim() === '' }),
            pending === null ? null : button('确认执行', () => { void run(pending.command, true) }, { variant: 'danger' }),
          ),
          pending === null ? null : h('p', { className: 'dsh-ssh-hint-inline' }, `该命令需要确认：${pending.reason}`),
          commandOut === '' ? null : h('pre', { className: 'dsh-ssh-output' }, commandOut),
        ),
        h('section', { className: 'dsh-ssh-surface' },
          h('div', { className: 'dsh-ssh-surface-head' },
            h('div', { className: 'dsh-ssh-surface-head-main' },
              h('h2', { className: 'dsh-ssh-surface-title' }, '容器操作'),
              rows === null ? null : h('span', { className: 'dsh-ssh-count' }, `${rows.filter(row => String(row.State) === 'running').length}/${rows.length}`),
            ),
            h('div', { className: 'dsh-ssh-row-actions' },
              button(onlyFailing ? '仅异常 ✓' : '仅异常', () => setOnlyFailing(value => !value), { variant: onlyFailing ? 'primary' : undefined, disabled: busyOp !== '' }),
              button(busyOp === 'ps' ? '刷新中…' : '刷新容器', () => { void containers() }, { disabled: busyOp !== '' }),
            ),
          ),
          note === '' ? null : h('p', { className: 'dsh-ssh-hint-inline' }, note),
          rows === null
            ? h('p', { className: 'dsh-ssh-hint-inline' }, dockerOn ? '加载中…' : '该主机无 Docker 或暂不可用')
            : h('div', { className: 'dsh-ssh-table' },
                h('div', { className: 'dsh-ssh-thead dsh-ssh-ops-head dsh-ssh-ops-head--containers' },
                  h('span', null, '容器'), h('span', null, '状态'), h('span', null, '端口'), h('span', null, '镜像'), h('span', null, '操作')),
                rows.filter(row => (onlyFailing ? String(row.State) !== 'running' : true)).slice(0, 12).map((row, index) => h('div', { key: `${row.Names ?? index}`, className: 'dsh-ssh-trow dsh-ssh-ops-row dsh-ssh-ops-row--containers' },
                  h('code', { className: 'dsh-ssh-code' }, String(row.Names ?? '—')),
                  h('span', { className: 'dsh-ssh-pill', 'data-state': String(row.State) === 'running' ? 'online' : 'cached' }, String(row.State ?? '?')),
                  h('span', { className: 'dsh-ssh-hint-inline dsh-ssh-ports', title: String(row.Ports ?? '') }, String(row.Ports ?? '—').slice(0, 48)),
                  h('span', { className: 'dsh-ssh-hint-inline' }, String(row.Image ?? '')),
                  h('div', { className: 'dsh-ssh-row-actions' },
                    button('日志', () => { void act('logs', String(row.Names ?? '')) }, { disabled: busyOp !== '' }),
                    button('重启', () => { void act('restart', String(row.Names ?? '')) }, { disabled: busyOp !== '' }),
                    button('停止', () => { void act('stop', String(row.Names ?? '')) }, { variant: 'danger', disabled: busyOp !== '' }),
                  ),
                )),
              ),
          log === '' ? null : h('pre', { className: 'dsh-ssh-output' }, log),
        ),
        h('section', { className: 'dsh-ssh-surface' },
          h('div', { className: 'dsh-ssh-surface-head' },
            h('div', { className: 'dsh-ssh-surface-head-main' },
              h('h2', { className: 'dsh-ssh-surface-title' }, '文件浏览'),
              h('span', { className: 'dsh-ssh-hint-inline' }, '目录列表与文本预览 · SFTP'),
            ),
          ),
          h('div', { className: 'dsh-ssh-chips' },
            h('input', {
              className: 'dsh-ssh-input dsh-ssh-ops-input',
              placeholder: '/etc/nginx',
              value: path,
              onChange: event => setPath(event.target.value),
              onKeyDown: event => { if (event.key === 'Enter') void browse(path) },
            }),
            button('浏览', () => { void browse(path) }, { disabled: busyOp !== '' }),
          ),
          entries === null
            ? h('p', { className: 'dsh-ssh-hint-inline' }, '输入远端路径后点「浏览」；文本文件可「预览」前 200 行。')
            : h('div', { className: 'dsh-ssh-table' }, entries.slice(0, 40).map(entry => h('div', { key: entry.name, className: 'dsh-ssh-trow dsh-ssh-ops-row' },
                h('span', { className: 'dsh-ssh-cost-icon' }, entry.type === 'dir' ? 'DIR' : 'FILE'),
                h('span', { className: 'dsh-ssh-kv-value' }, `${path === '/' ? '' : path}/${entry.name}`),
                h('span', { className: 'dsh-ssh-hint-inline' }, entry.type === 'file' ? `${entry.size} B` : ''),
                button('预览', () => { void openFile(`${path === '/' ? '' : path}/${entry.name}`) }, { disabled: entry.type !== 'file' || busyOp !== '' }),
              ))),
          preview === '' ? null : h('pre', { className: 'dsh-ssh-output' }, preview),
        ),
      )
    }

    const STATE_TEXT = { online: '在线', unknown: '连接中', cached: '离线缓存', error: '接口错误', unconfigured: '未配置' }

    function mountLabel(mount) {
      const pct = typeof mount.usedPct === 'number' ? `${Math.round(mount.usedPct)}%` : '—'
      const free = typeof mount.availableGb === 'number' ? ` · ${mount.availableGb}G free` : ''
      return `${mount.mount} ${pct}${free}`
    }

    /**
     * Inline SVG line for one series: no chart library, no layout thrash.
     * @param {Array<{cpu?: number|null, mem?: number|null}>} points - series, oldest first.
     * @param {'cpu'|'mem'} field - value to plot.
     * @param {string} [tone] - stroke tone.
     * @returns {object|null} svg element or null when there is nothing to draw.
     */
    function sparkline(points, field, tone = 'ok') {
      const values = points.map((point) => point[field]).filter((value) => typeof value === 'number')
      if (values.length < 2) return null
      const width = 100
      const height = 26
      const step = width / (values.length - 1)
      const line = values.map((value, index) => `${(index * step).toFixed(2)},${(height - (Math.max(0, Math.min(100, value)) / 100) * (height - 3) - 1.5).toFixed(2)}`).join(' ')
      const area = `0,${height} ${line} ${width},${height}`
      return h('svg', {
        className: 'dsh-ssh-spark',
        viewBox: `0 0 ${width} ${height}`,
        preserveAspectRatio: 'none',
        'data-tone': tone,
        role: 'img',
        'aria-label': `${field === 'cpu' ? 'CPU' : 'RAM'} trend`,
      },
        h('polygon', { className: 'dsh-ssh-spark-area', points: area }),
        h('polyline', { className: 'dsh-ssh-spark-line', points: line }),
      )
    }

    /** Shared button factory: one visual language for every action. */
    function button(label, onClick, options = {}) {
      const { variant, disabled, title, key, className: extra } = options
      return h('button', {
        type: 'button',
        key,
        className: `dsh-ssh-btn${variant ? ` dsh-ssh-btn--${variant}` : ''}${extra ? ` ${extra}` : ''}`,
        title,
        disabled: disabled === true,
        onClick,
      }, label)
    }

    /** Compact strip above Settings: one host, four numbers, one chevron. */
    function MonitorStrip(props) {
      const wide = props?.wide !== false
      const visible = useStatusBar()
      const hidden = visible === false
      // One shared read of the stored preference; the console page writes it
      // back, so a change on either side is reflected everywhere.
      useEffect(() => {
        if (statusBar.value === null) void loadStatusBar()
      }, [])
      const monitor = useMonitor(!hidden)
      const open = usePopoverOpen()
      const hosts = monitor.state.payload?.hosts ?? []
      const configured = monitor.state.payload?.configured === true
      const host = hosts.find((row) => row.selected) ?? hosts[0]
      const snapshot = monitor.snapshot
      const dot = configured ? dotState(host, snapshot, monitor.state.error) : 'unconfigured'
      const cpu = snapshot?.cpu
      const mem = snapshot?.memory
      const disk = (snapshot?.mounts ?? []).find((mount) => mount.mount === '/') ?? snapshot?.mounts?.[0]
      const docker = snapshot?.docker
      const dockerText = docker !== undefined && docker.total > 0 ? `${docker.running}/${docker.total}` : '—'
      const title = host === undefined
        ? 'dsh-plugin-ssh — no host configured'
        : `${host.label} (${host.user}@${host.host}:${host.port}) · ${dot === 'online' ? 'live' : 'cached'}`

      const metric = (label, value, full) => h('span', {
        className: 'dsh-ssh-strip-metric',
        key: label,
        'data-metric': label.toLowerCase(),
        title: full ?? `${label} ${value}`,
      },
        h('span', { className: 'dsh-ssh-strip-metric-label' }, label),
        h('span', { className: 'dsh-ssh-strip-metric-value' }, value),
      )

      if (hidden) return null

      return h('div', { className: 'dsh-ssh-strip-wrap' },
        h('button', {
          type: 'button',
          className: `dsh-ssh-strip${open ? ' is-open' : ''}`,
          title,
          'aria-expanded': open,
          'aria-label': `SSH monitor ${host?.alias ?? 'none'}`,
          onClick: () => { setPopover(!open) },
        },
        h('span', { className: 'dsh-ssh-strip-mark' },
          h('span', { className: 'dsh-ssh-dot', 'data-state': dot }),
        ),
        h('span', { className: 'dsh-ssh-strip-body' },
          h('span', { className: 'dsh-ssh-strip-top' },
            h('span', { className: 'dsh-ssh-strip-host' }, host?.label ?? host?.alias ?? 'SSH'),
            h('span', { className: 'dsh-ssh-strip-tag', 'data-state': dot }, STATE_TEXT[dot] ?? '未知'),
          ),
          wide
            ? h('span', { className: 'dsh-ssh-strip-metrics' },
                metric('CPU', typeof cpu === 'number' ? `${Math.round(cpu)}%` : '—'),
                metric('RAM', mem !== undefined ? formatMb(mem.usedMb) : '—',
                  mem !== undefined ? `RAM ${formatMb(mem.usedMb)} / ${formatMb(mem.totalMb)}` : undefined),
                metric('Disk', typeof disk?.usedPct === 'number' ? `${Math.round(disk.usedPct)}%` : '—',
                  disk !== undefined ? `${disk.mount} ${Math.round(disk.usedPct ?? 0)}% · ${disk.availableGb ?? '—'}G free` : undefined),
                h('span', { className: 'dsh-ssh-strip-docker', title: 'Docker' }, dockerText),
              )
            : h('span', { className: 'dsh-ssh-strip-metrics' },
                h('span', { className: 'dsh-ssh-strip-metric-value' }, typeof cpu === 'number' ? `${Math.round(cpu)}%` : 'SSH'),
              ),
        ),
        h('span', { className: 'dsh-ssh-strip-chevron', 'aria-hidden': 'true' }, '›'),
        ),
        h('button', {
          type: 'button',
          className: 'dsh-ssh-strip-close',
          title: '关闭状态卡（可在 SSH 控制台重新打开）',
          'aria-label': '关闭状态卡',
          onClick: (event) => {
            if (event !== undefined && typeof event.stopPropagation === 'function') event.stopPropagation()
            setPopover(false)
            void rememberStatusBar(false)
          },
        }, '×'),
      )
    }

    /** One label/value line of the detail grid. */
    function kv(label, value, tone) {
      return h('div', { className: 'dsh-ssh-kv', key: label },
        h('span', { className: 'dsh-ssh-kv-label' }, label),
        h('span', { className: 'dsh-ssh-kv-value', 'data-tone': tone ?? '' }, value),
      )
    }

    /** The detail popover, rendered by the frame-wide overlay. */
    function MonitorPopover() {
      const open = usePopoverOpen()
      const monitor = useMonitor(open)
      const [expandedMounts, setExpandedMounts] = useState(false)

      useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => { if (event.key === 'Escape') setPopover(false) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      if (!open) return null

      const hosts = monitor.state.payload?.hosts ?? []
      const host = hosts.find((row) => row.selected) ?? hosts[0]
      const snapshot = monitor.snapshot
      const configured = monitor.state.payload?.configured === true
      const dot = configured ? dotState(host, snapshot, monitor.state.error) : 'unconfigured'
      const mem = snapshot?.memory
      const cpu = snapshot?.cpu
      const mounts = snapshot?.mounts ?? []
      const visibleMounts = expandedMounts ? mounts : mounts.slice(0, 4)
      const docker = snapshot?.docker
      const exited = docker?.exited ?? []
      const busy = monitor.busy
      const source = snapshot?.source ?? 'cache'
      const popKey = host?.alias === undefined ? undefined : (monitor.keys?.hosts ?? []).find((record) => record.alias === host.alias)
      const popKeyFingerprint = typeof popKey?.fingerprint === 'string' ? popKey.fingerprint : ''
      const popKeyLabel = popKeyFingerprint === '' ? '未记录' : `${popKeyFingerprint.slice(7, 23)}…`

      const meters = h('div', { className: 'dsh-ssh-pop-meters' },
        stat('CPU', typeof cpu === 'number' ? `${Math.round(cpu)}%` : '—', cpu, (cpu ?? 0) >= 85 ? 'warn' : 'ok'),
        stat('RAM', mem !== undefined ? `${formatMb(mem.usedMb)} / ${formatMb(mem.totalMb)}` : '—', mem?.usedPct, (mem?.usedPct ?? 0) >= 90 ? 'warn' : 'ok'),
      )

      return h('div', {
        className: 'dsh-ssh-scrim',
        onMouseDown: (event) => { if (event.target === event.currentTarget) setPopover(false) },
      },
        h('div', { className: 'dsh-ssh-pop', role: 'dialog', 'aria-label': 'SSH monitor' },
          h('header', { className: 'dsh-ssh-pop-head' },
            h('span', { className: 'dsh-ssh-dot', 'data-state': dot }),
            h('span', { className: 'dsh-ssh-pop-head-text' },
              h('span', { className: 'dsh-ssh-pop-head-title' }, host?.label ?? host?.alias ?? '未配置主机'),
              h('span', { className: 'dsh-ssh-pop-head-sub' },
                host !== undefined ? `${host.user}@${host.host}:${host.port}` : '在控制台页面添加第一台主机',
              ),
            ),
            h('button', {
              type: 'button',
              className: 'dsh-ssh-pop-close',
              title: '关闭',
              'aria-label': '关闭',
              onClick: () => { setPopover(false) },
            }, '×'),
          ),

          hosts.length > 1
            ? h('div', { className: 'dsh-ssh-pop-switch' }, h('select', {
                className: 'dsh-ssh-select',
                value: host?.alias ?? '',
                disabled: busy !== null,
                onChange: (event) => { void monitor.select(event.target.value) },
              }, hosts.map((row) => h('option', { key: row.alias, value: row.alias }, row.label))))
            : null,

          monitor.state.error !== null
            ? h('p', { className: 'dsh-ssh-banner dsh-ssh-banner--error' }, `接口错误：${monitor.state.error}`)
            : null,

          configured === false
            ? h('p', { className: 'dsh-ssh-empty' },
                '还没有主机配置。打开侧边栏 SSH 面板，在「主机配置」里添加第一台。',
              )
            : null,

          meters,

          h('section', { className: 'dsh-ssh-pop-section' },
            h('span', { className: 'dsh-ssh-eyebrow' }, '运行状态'),
            h('div', { className: 'dsh-ssh-kv-grid' },
              kv('状态', dot === 'online'
                ? `${source === 'live' ? '实时采样' : '在线'}`
                : `${source === 'cache' ? '离线 · 缓存数据' : '缓存'}${snapshot?.at ? ` · ${String(snapshot.at).slice(0, 16).replace('T', ' ')}` : ''}`, dot),
              kv('Uptime', formatUptime(snapshot?.uptimeSeconds)),
              kv('Load', (snapshot?.load ?? []).length > 0 ? snapshot.load.map((value) => formatNumber(value, 2)).join(' / ') : '—'),
              kv('Docker', docker !== undefined
                ? `${docker.running}/${docker.total} running${exited.length > 0 ? ` · ${exited.length} exited` : ''}`
                : '—'),
              kv('指纹', popKeyLabel, popKeyFingerprint === '' ? 'warn' : 'ok'),
            ),
          ),

          mounts.length > 0
            ? h('section', { className: 'dsh-ssh-pop-section' },
                h('div', { className: 'dsh-ssh-pop-section-head' },
                  h('span', { className: 'dsh-ssh-eyebrow' }, '挂载点'),
                  mounts.length > 4
                    ? h('button', {
                        type: 'button',
                        className: 'dsh-ssh-act',
                        onClick: () => { setExpandedMounts(!expandedMounts) },
                      }, expandedMounts ? '收起' : `全部 ${mounts.length}`)
                    : null,
                ),
                visibleMounts.map((mount) => h('div', { key: mount.mount, className: 'dsh-ssh-mount' },
                  h('span', { className: 'dsh-ssh-mount-name', title: mount.mount }, mount.mount),
                  h('span', { className: 'dsh-ssh-meter' },
                    h('span', {
                      className: 'dsh-ssh-meter-fill',
                      'data-tone': (mount.usedPct ?? 0) >= 90 ? 'warn' : 'ok',
                      style: { width: `${Math.min(100, Math.max(0, mount.usedPct ?? 0))}%` },
                    }),
                  ),
                  h('span', { className: 'dsh-ssh-mount-pct' },
                    typeof mount.usedPct === 'number' ? `${Math.round(mount.usedPct)}% · ${mount.availableGb ?? '—'}G` : '—',
                  ),
                )),
              )
            : null,

          exited.length > 0
            ? h('section', { className: 'dsh-ssh-pop-section' },
                h('span', { className: 'dsh-ssh-eyebrow' }, `异常退出容器 · ${exited.length}`),
                exited.slice(0, 6).map((container) => h('div', { key: container.name, className: 'dsh-ssh-exited-row' },
                  h('span', { className: 'dsh-ssh-exited-name' }, container.name),
                  h('span', { className: 'dsh-ssh-exited-code' }, `exit ${container.exitCode ?? '?'}`),
                )),
              )
            : null,

          h('footer', { className: 'dsh-ssh-pop-foot' },
            button(busy === 'profile' ? '刷新中…' : '刷新画像', () => { void monitor.refresh('profile') }, { disabled: busy !== null || host === undefined }),
            button(busy === 'telemetry' ? '采样中…' : '采样刷新', () => { void monitor.refresh('telemetry') }, { disabled: busy !== null || host === undefined }),
            button(busy === 'disconnect' ? '断开中…' : '释放连接', () => { void monitor.disconnect() }, { variant: 'danger', disabled: busy !== null || host === undefined || host?.online !== true }),
            button('关闭', () => { setPopover(false) }, { className: 'dsh-ssh-pop-dismiss' }),
          ),
        ),
      )
    }

    const ONBOARD_YAML = [
      'defaultHost: nas',
      '',
      'hosts:',
      '  - alias: nas',
      '    host: 192.168.1.10',
      '    user: root',
      '    keyPath: ~/.ssh/id_ed25519',
      '    tags: [nas]',
    ].join('\n')

    /** Sidebar panel glyph: a server rack above a prompt caret. */
    function SshPanelIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
        className: 'dsh-ssh-glyph',
        'data-active': props?.active === true ? 'true' : 'false',
        stroke: 'currentColor',
        strokeWidth: 1.25,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
        h('rect', { x: 2.1, y: 2.3, width: 11.8, height: 3.6, rx: 1.1 }),
        h('path', { d: 'M4.5 4.1h.01M6.4 4.1h.01' }),
        h('path', { d: 'M4.4 10.6l1.6 1.5-1.6 1.5' }),
        h('path', { d: 'M8.2 13.6h3.4' }),
      )
    }

    /**
     * Form fields, grouped. `*` marks the ones the API requires.
     * [key, label, placeholder, required]
     */
    const HOST_FIELD_GROUPS = [
      ['基础', [
        ['alias', '别名 *', '字母/数字/._-，同时用作文件名', true],
        ['label', '显示名', '默认与别名相同', false],
        ['host', '地址 *', '192.168.1.10 或 nas.local', true],
        ['port', '端口', '22', false],
        ['user', '用户', 'root', false],
      ]],
      ['认证（私钥优先；也可直接存密码）', [
        ['keyPath', '私钥路径', '~/.ssh/id_ed25519（推荐）', false],
        ['password', '登录密码', '留空则不修改；保存到本机（加密）', false, 'password'],
        ['passwordEnv', '密码环境变量名', '例如 NAS_PASSWORD', false],
        ['passphraseEnv', '私钥口令环境变量名', '可选，例如 KEY_PASSPHRASE', false],
      ]],
      ['元信息', [
        ['tags', '标签', '逗号分隔，例如 nas,storage', false],
        ['note', '备注', '给 Agent 的说明，例如「NAS 只跑 Docker」', false],
        ['idleTimeoutMinutes', '空闲回收（分钟）', '默认 5', false],
        ['hostKeyPolicy', '主机密钥校验', '', [
          { value: '', label: '跟随全局策略' },
          { value: 'tofu', label: 'TOFU（首次自动记录）' },
          { value: 'strict', label: 'strict（未信任即拒绝）' },
          { value: 'off', label: 'off（不校验，危险）' },
        ]],
      ]],
    ]

    /** A blank form draft. */
    function emptyHostDraft() {
      return {
        alias: '', label: '', host: '', port: '22', user: 'root', keyPath: '',
        password: '', clearPassword: false, passwordEnv: '', passphraseEnv: '', tags: '', note: '',
        idleTimeoutMinutes: '', hostKeyPolicy: '',
      }
    }

    /** Turn one `/config` host row into editable text fields. */
    function draftFromHost(row) {
      return {
        alias: row?.alias ?? '',
        label: row?.label ?? '',
        host: row?.host ?? '',
        port: String(row?.port ?? 22),
        user: row?.user ?? 'root',
        keyPath: row?.keyPath ?? '',
        // Never round-trips a secret: only whether one exists does.
        password: '',
        clearPassword: false,
        passwordEnv: row?.passwordEnv ?? '',
        passphraseEnv: row?.passphraseEnv ?? '',
        tags: Array.isArray(row?.tags) ? row.tags.join(', ') : '',
        note: row?.note ?? '',
        idleTimeoutMinutes: row?.idleTimeoutMinutes === undefined ? '' : String(row.idleTimeoutMinutes),
        hostKeyPolicy: row?.hostKeyPolicy ?? '',
      }
    }

    /** Turn a form draft into the payload the API stores. */
    function draftPayload(draft) {
      const text = (value) => String(value ?? '').trim()
      const optional = (value) => {
        const trimmed = text(value)
        return trimmed === '' ? undefined : trimmed
      }
      const idle = text(draft.idleTimeoutMinutes)
      return {
        alias: text(draft.alias),
        label: text(draft.label) || text(draft.alias),
        host: text(draft.host),
        port: Number(text(draft.port) || 22),
        user: text(draft.user) || 'root',
        keyPath: optional(draft.keyPath),
        // Empty keeps the stored password; `clearPassword` is the only way to drop it.
        password: String(draft.password ?? ''),
        clearPassword: draft.clearPassword === true,
        passwordEnv: optional(draft.passwordEnv),
        passphraseEnv: optional(draft.passphraseEnv),
        tags: text(draft.tags).split(',').map((tag) => tag.trim()).filter((tag) => tag !== ''),
        note: text(draft.note),
        idleTimeoutMinutes: idle === '' ? undefined : Number(idle),
        hostKeyPolicy: optional(draft.hostKeyPolicy),
      }
    }

    /** Inline editor for one host row, grouped into three field sets. */
    function renderHostForm(draft, savedPassword, onChange, onSubmit, onCancel, saving, error) {
      const field = ([key, label, placeholder, options, type]) => h('label', { className: 'dsh-ssh-field', key },
        h('span', { className: 'dsh-ssh-field-label' }, label),
        Array.isArray(options)
          ? h('select', {
              className: 'dsh-ssh-input dsh-ssh-field-select',
              value: draft[key] ?? '',
              onChange: (event) => { onChange(key, event.target.value) },
            }, options.map((option) => h('option', { key: option.value, value: option.value }, option.label)))
          : h('input', {
          className: 'dsh-ssh-input',
          type: type ?? 'text',
          value: draft[key] ?? '',
          placeholder,
          spellCheck: 'false',
          autoComplete: type === 'password' ? 'new-password' : 'off',
          'data-field': key,
          onChange: (event) => onChange({ ...draft, [key]: event.target.value }),
        }),
      )
      return h('div', { className: 'dsh-ssh-form' },
        HOST_FIELD_GROUPS.map(([title, fields]) => h('fieldset', { className: 'dsh-ssh-fieldset', key: title },
          h('legend', { className: 'dsh-ssh-fieldset-title' }, title),
          h('div', { className: 'dsh-ssh-fieldset-grid' }, fields.map(field)),
        )),
        savedPassword
          ? h('div', { className: 'dsh-ssh-secret-note' },
              h('span', { className: 'dsh-ssh-hint-inline' }, '已保存密码（不回显）。填写新密码会覆盖。'),
              h('label', { className: 'dsh-ssh-secret-clear' },
                h('input', {
                  type: 'checkbox',
                  className: 'dsh-ssh-check',
                  checked: draft.clearPassword === true,
                  onChange: (event) => onChange({ ...draft, clearPassword: event.target.checked, password: '' }),
                }),
                h('span', null, '清除已保存密码'),
              ),
            )
          : null,
        error !== '' ? h('p', { className: 'dsh-ssh-banner dsh-ssh-banner--error' }, error) : null,
        h('div', { className: 'dsh-ssh-form-foot' },
          button(saving ? '保存中…' : '保存主机', () => onSubmit(), { variant: 'primary', disabled: saving }),
          button('取消', () => onCancel(), { disabled: saving }),
          h('span', { className: 'dsh-ssh-hint-inline' }, '保存前自动备份为 hosts.yaml.bak'),
        ),
      )
    }

    /** One dashboard stat: label, big value, meter, footnote. */
    function stat(label, value, pct, tone, foot) {
      return h('div', { className: 'dsh-ssh-stat', 'data-tone': tone ?? 'ok', key: label },
        h('div', { className: 'dsh-ssh-stat-head' },
          h('span', { className: 'dsh-ssh-stat-label' }, label),
          h('span', { className: 'dsh-ssh-stat-dot', 'data-tone': tone ?? 'ok' }),
        ),
        h('span', { className: 'dsh-ssh-stat-value' }, value),
        h('span', { className: 'dsh-ssh-meter' },
          h('span', {
            className: 'dsh-ssh-meter-fill',
            'data-tone': tone ?? 'ok',
            style: { width: `${Math.min(100, Math.max(0, typeof pct === 'number' ? pct : 0))}%` },
          }),
        ),
        foot !== undefined ? h('span', { className: 'dsh-ssh-stat-foot' }, foot) : null,
      )
    }

    /**
     * Full console page, registered into the `main` keyed slot and selected
     * from its `sidebar.panellist` icon. Polling lives in useMonitor, so the
     * page stops sampling as soon as another main panel is selected.
     */
    function SshConsolePage() {
      const monitor = useMonitor(true)
      const [config, setConfig] = useState(undefined)
      const [edit, setEdit] = useState(null)
      const [editError, setEditError] = useState('')
      const [saving, setSaving] = useState(false)
      const [confirmAlias, setConfirmAlias] = useState('')
      const [picked, setPicked] = useState([])
      const [batchNote, setBatchNote] = useState('')

      const loadConfig = useCallback(async () => {
        try {
          const payload = await request('/config')
          setConfig(payload?.config)
        } catch { /* /state still renders the chips, so a failed config read is not fatal */ }
      }, [])

      useEffect(() => { void loadConfig() }, [loadConfig])
      // The footer strip's visibility is a stored preference shared with that
      // widget: the page seeds it from /state once, then its switch owns it.
      const stripShown = useStatusBar() !== false
      useEffect(() => {
        const stored = monitor.state.payload?.ui?.statusBar
        if (statusBar.value === null && typeof stored === 'boolean') setStatusBar(stored)
      }, [monitor.state.payload])
      const payload = monitor.state.payload
      const hosts = payload?.hosts ?? []
      const configured = payload?.configured === true
      const host = hosts.find((row) => row.selected) ?? hosts[0]
      const snapshot = monitor.snapshot
      const error = monitor.state.error
      const dot = configured ? dotState(host, snapshot, error) : 'unconfigured'
      const busy = monitor.busy
      const cpu = snapshot?.cpu
      const mem = snapshot?.memory
      const mounts = snapshot?.mounts ?? []
      const docker = snapshot?.docker
      const exited = docker?.exited ?? []
      const source = snapshot?.source ?? 'cache'
      const intervalSec = Math.max(2, Math.round((payload?.intervalMs ?? FALLBACK_SAMPLE_MS) / 1000))
      const rootDisk = mounts.find((mount) => mount.mount === '/') ?? mounts[0]
      const noHost = host === undefined
      const configHosts = config?.hosts ?? []
      const configPath = config?.configPath ?? payload?.configPath ?? '~/.dsh/ssh/hosts.yaml'
      const selectedAlias = host?.alias
      const load = snapshot?.load ?? []
      const keyPolicy = monitor.keys?.policy
      const keyRecords = monitor.keys?.hosts ?? []
      const keyOf = (alias) => keyRecords.find((record) => record.alias === alias)
      const currentKey = selectedAlias === undefined ? undefined : keyOf(selectedAlias)
      const hostKeyError = typeof error === 'string' && /SSH_HOST_KEY_(MISMATCH|UNKNOWN)/.test(error)
      const shownFingerprint = hostKeyError ? ((error.match(/SHA256:[A-Za-z0-9+/=]+/) ?? [])[0] ?? '') : ''
      const shortKey = (fingerprint) => (typeof fingerprint === 'string' ? fingerprint.slice(0, 21) : '—')

      // The chosen view survives remounts, so reopening the panel returns to
      // the card wall instead of snapping back to the single-host detail.
      const [view, setView] = useState(readSession('dsh-ssh:view', 'detail') === 'overview' ? 'overview' : 'detail')
      const [fleet, setFleet] = useState(null)
      const [hostQuery, setHostQuery] = useState('')
      const [hostsExpanded, setHostsExpanded] = useState(false)
      const [history, setHistory] = useState([])
      const [historyNote, setHistoryNote] = useState('')
      const loadHistory = useCallback(async () => {
        try {
          const suffix = selectedAlias === undefined ? '' : `&host=${encodeURIComponent(selectedAlias)}`
          const data = await monitor.send(`/history?limit=15${suffix}`)
          setHistory(Array.isArray(data?.entries) ? data.entries : [])
          setHistoryNote('')
        } catch (error) {
          if (isAbortError(error)) return
          setHistory([])
          setHistoryNote(error instanceof Error ? error.message : String(error))
        }
      }, [monitor, selectedAlias])
      useEffect(() => { writeSession('dsh-ssh:view', view) }, [view])

      /** Scroll container of the page; its offset is remembered per session. */
      const pageRef = useRef(null)
      useEffect(() => {
        const node = pageRef.current
        if (node === null || node === undefined || typeof node.addEventListener !== 'function') return undefined
        const saved = Number(readSession('dsh-ssh:scroll', '0'))
        if (Number.isFinite(saved) && saved > 0) node.scrollTop = saved
        let frame = 0
        const onScroll = () => {
          if (frame !== 0) return
          if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
            writeSession('dsh-ssh:scroll', node.scrollTop)
            return
          }
          frame = window.requestAnimationFrame(() => { frame = 0; writeSession('dsh-ssh:scroll', node.scrollTop) })
        }
        node.addEventListener('scroll', onScroll, { passive: true })
        return () => {
          node.removeEventListener('scroll', onScroll)
          if (frame !== 0 && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame)
          writeSession('dsh-ssh:scroll', node.scrollTop)
        }
      }, [])

      useEffect(() => {
        if (configured) void loadHistory()
      }, [configured, selectedAlias, loadHistory])

      // Esc leaves the panel the way the close button does. While the host
      // form is open it is dismissed first, so the key never skips a draft.
      useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          if (edit !== null) {
            event.preventDefault()
            setEdit(null)
            setEditError('')
            return
          }
          if (closePanel()) event.preventDefault()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [edit])

      useEffect(() => {
        if (!configured || view !== 'overview') return
        let cancelled = false
        monitor.send('/fleet')
          .then((data) => { if (!cancelled) setFleet(Array.isArray(data?.hosts) ? data.hosts : []) })
          .catch(() => { if (!cancelled) setFleet([]) })
        return () => { cancelled = true }
      }, [configured, view, monitor])

      const submitHost = async () => {
        const draft = edit?.draft ?? emptyHostDraft()
        if (draft.alias.trim() === '') { setEditError('别名不能为空'); return }
        if (draft.host.trim() === '') { setEditError('地址不能为空'); return }
        const portText = draft.port.trim()
        if (portText !== '' && (!/^\d+$/.test(portText) || Number(portText) < 1 || Number(portText) > 65_535)) {
          setEditError('端口必须是 1-65535 的整数')
          return
        }
        const idleText = draft.idleTimeoutMinutes.trim()
        if (idleText !== '' && (!/^\d+$/.test(idleText) || Number(idleText) <= 0)) {
          setEditError('空闲回收必须是正整数分钟')
          return
        }
        if (draft.clearPassword === true && String(draft.password ?? '') !== '') {
          setEditError('不能同时填写新密码和清除已保存密码')
          return
        }
        setSaving(true)
        setEditError('')
        try {
          const data = await request('/config', { action: 'save', stamp: config?.stamp, originalAlias: edit?.originalAlias, host: draftPayload(draft) })
          setConfig(data?.config)
          setEdit(null)
          setConfirmAlias('')
          await monitor.reload()
        } catch (error) {
          if (handleConfigError(error, setConfig)) {
            setEditError('配置已被其他窗口修改，已载入最新内容，请核对后再保存')
          } else {
            setEditError(error instanceof Error ? error.message : String(error))
          }
        } finally {
          setSaving(false)
        }
      }

      const deleteHost = async (alias) => {
        if (confirmAlias !== alias) { setConfirmAlias(alias); return }
        setSaving(true)
        setEditError('')
        try {
          const data = await request('/config', { action: 'delete', alias, stamp: config?.stamp })
          setConfig(data?.config)
          setConfirmAlias('')
          if (edit?.originalAlias === alias) setEdit(null)
          await monitor.reload()
        } catch (error) {
          if (handleConfigError(error, setConfig)) {
            setConfirmAlias('')
            setEditError('配置已被其他窗口修改，已载入最新内容，请重新确认删除')
          } else {
            setEditError(error instanceof Error ? error.message : String(error))
          }
        } finally {
          setSaving(false)
        }
      }

      const makeDefault = async (alias) => {
        setSaving(true)
        setEditError('')
        try {
          const data = await request('/config', { action: 'default', alias, stamp: config?.stamp })
          setConfig(data?.config)
        } catch (error) {
          if (handleConfigError(error, setConfig)) {
            setEditError('配置已被其他窗口修改，已载入最新内容')
          } else {
            setEditError(error instanceof Error ? error.message : String(error))
          }
        } finally {
          setSaving(false)
        }
      }

      /** One polite announcement for screen readers: the page is otherwise silent. */
      const BUSY_TEXT = {
        select: '正在切换主机', reload: '正在刷新列表', profile: '正在刷新画像',
        telemetry: '正在采样', disconnect: '正在释放连接', trust: '正在信任指纹', forget: '正在遗忘密钥',
      }
      const liveText = (() => {
        if (typeof error === 'string' && error !== '') return `连接异常：${error}`
        if (busy !== null) return BUSY_TEXT[busy] ?? '正在处理'
        if (editError !== '') return editError
        if (monitor.state.loading) return '正在读取主机状态'
        if (!configured) return '尚未配置主机'
        if (batchNote !== '') return batchNote
        return STATE_TEXT[dot] ?? ''
      })()

      const hero = h('header', { className: 'dsh-ssh-hero' },
        h('div', { className: 'dsh-ssh-hero-main' },
          h('span', { className: 'dsh-ssh-eyebrow' }, 'Infrastructure / SSH'),
          h('h1', { className: 'dsh-ssh-title' }, 'SSH 控制台'),
          h('div', { className: 'dsh-ssh-hero-meta' },
            h('span', { className: 'dsh-ssh-meta-item' },
              h('span', { className: 'dsh-ssh-dot', 'data-state': dot }),
              configured ? STATE_TEXT[dot] ?? '未知' : '未配置主机',
            ),
            configured ? h('span', { className: 'dsh-ssh-meta-sep' }, '·') : null,
            configured ? h('span', { className: 'dsh-ssh-meta-item' }, `${hosts.length} 台主机`) : null,
            configured ? h('span', { className: 'dsh-ssh-meta-sep' }, '·') : null,
            configured ? h('span', { className: 'dsh-ssh-meta-item' }, `采样 ${intervalSec}s`) : null,
            configured && host !== undefined ? h('span', { className: 'dsh-ssh-meta-sep' }, '·') : null,
            configured && host !== undefined ? h('span', { className: 'dsh-ssh-meta-item dsh-ssh-mono' }, `${host.user}@${host.host}:${host.port}`) : null,
          ),
        ),
        h('div', { className: 'dsh-ssh-actions' },
          configured
            ? button(view === 'overview' ? '单机' : '总览', () => setView(value => (value === 'overview' ? 'detail' : 'overview')), { variant: view === 'overview' ? 'primary' : undefined })
            : null,
          button(busy === 'reload' ? '刷新中…' : '刷新列表', () => { void monitor.reload() }, { disabled: busy !== null }),
          button(busy === 'profile' ? '刷新中…' : '刷新画像', () => { void monitor.refresh('profile') }, { disabled: busy !== null || noHost }),
          button(busy === 'telemetry' ? '采样中…' : '采样刷新', () => { void monitor.refresh('telemetry') }, { disabled: busy !== null || noHost }),
          button(busy === 'disconnect' ? '断开中…' : '释放连接', () => { void monitor.disconnect() }, { variant: 'danger', disabled: busy !== null || noHost || host?.online !== true }),
          button('关闭', () => { closePanel() }, { title: '关闭面板（Esc）', className: 'dsh-ssh-close' }),
        ),
      )

      const onboard = configured ? null : h('section', { className: 'dsh-ssh-surface dsh-ssh-onboard' },
        h('div', { className: 'dsh-ssh-onboard-head' },
          h('span', { className: 'dsh-ssh-onboard-badge' }, '快速开始'),
          h('h2', { className: 'dsh-ssh-surface-title' }, '接入你的第一台主机'),
        ),
        h('p', { className: 'dsh-ssh-surface-sub' },
          '在下方「主机配置」里点「+ 添加主机」即可，无需手写 YAML。也可以直接创建 ',
          h('code', { className: 'dsh-ssh-code' }, '~/.dsh/ssh/hosts.yaml'),
          '，凭证可用私钥、密码或环境变量。',
        ),
        h('pre', { className: 'dsh-ssh-pre' }, ONBOARD_YAML),
        h('p', { className: 'dsh-ssh-hint-inline' }, '选中主机后，Agent 的 ssh_exec 等工具默认连它；更多字段见 hosts.example.yaml。'),
      )

      /** Host switcher: search + collapse keep a large fleet from filling the page. */
      const HOST_COLLAPSE_AT = 6
      const hostQueryText = hostQuery.trim().toLowerCase()
      const hostMatches = hostQueryText === ''
        ? hosts
        : hosts.filter((row) => [row.alias, row.label, row.host, row.user, (row.tags ?? []).join(' '), row.note ?? '']
            .filter((part) => typeof part === 'string')
            .join(' ')
            .toLowerCase()
            .includes(hostQueryText))
      // The selected host stays visible at the top while the list is collapsed.
      const hostMatchesSorted = [...hostMatches].sort((left, right) => Number(right.selected === true) - Number(left.selected === true))
      const hostNeedsToggle = hostMatchesSorted.length > HOST_COLLAPSE_AT
      const hostVisible = hostsExpanded ? hostMatchesSorted : hostMatchesSorted.slice(0, HOST_COLLAPSE_AT)

      const switchHost = configured && hosts.length > 0
        ? h('section', { className: 'dsh-ssh-surface dsh-ssh-switcher' },
            h('div', { className: 'dsh-ssh-switcher-head' },
              h('span', { className: 'dsh-ssh-eyebrow' }, '当前主机'),
              h('span', { className: 'dsh-ssh-hint-inline' }, '点选即切换，Agent 默认目标同步更新'),
            ),
            hosts.length > HOST_COLLAPSE_AT
              ? h('div', { className: 'dsh-ssh-switcher-tools' },
                  h('input', {
                    type: 'search',
                    className: 'dsh-ssh-search',
                    placeholder: '搜索主机：别名 / 地址 / 标签',
                    'aria-label': '搜索主机',
                    value: hostQuery,
                    onChange: (event) => setHostQuery(event.target.value),
                  }),
                  hostNeedsToggle ? h('span', { className: 'dsh-ssh-hint-inline' }, `${hostVisible.length}/${hostMatchesSorted.length} 台`) : null,
                )
              : null,
            h('div', { className: 'dsh-ssh-chips' }, hostVisible.map((row) => h('button', {
                type: 'button',
                key: row.alias,
                className: `dsh-ssh-host-chip${row.selected ? ' is-active' : ''}`,
                title: `${row.user}@${row.host}:${row.port}${row.tags.length > 0 ? ` · ${row.tags.join(',')}` : ''}`,
                disabled: busy !== null,
                onClick: () => { void monitor.select(row.alias) },
              },
                h('span', { className: 'dsh-ssh-dot', 'data-state': dotState(row, row.selected ? snapshot : null, null) }),
                h('span', { className: 'dsh-ssh-chip-name' }, row.label),
                h('span', { className: 'dsh-ssh-chip-addr' }, `${row.user}@${row.host}`),
                row.online ? null : h('span', { className: 'dsh-ssh-chip-cache' }, 'cache'),
              )),
            ),
            hostVisible.length === 0 ? h('p', { className: 'dsh-ssh-hint-inline' }, '没有匹配的主机，换个关键词或清空搜索。') : null,
            hostNeedsToggle
              ? h('div', { className: 'dsh-ssh-chips-actions' },
                  button(hostsExpanded ? '收起主机' : `显示全部 ${hostMatchesSorted.length} 台`, () => setHostsExpanded((value) => !value)),
                )
              : null,
          )
        : null

      const metrics = configured
        ? h('section', { className: 'dsh-ssh-tiles' },
            stat('CPU', typeof cpu === 'number' ? `${Math.round(cpu)}%` : '—', cpu, (cpu ?? 0) >= 85 ? 'warn' : 'ok',
              load.length > 0 ? `load ${load.map((value) => formatNumber(value, 2)).join(' / ')}` : '暂无负载数据'),
            stat('内存', mem !== undefined ? `${formatMb(mem.usedMb)} / ${formatMb(mem.totalMb)}` : '—', mem?.usedPct, (mem?.usedPct ?? 0) >= 90 ? 'warn' : 'ok',
              mem !== undefined ? `占用 ${Math.round(mem.usedPct ?? 0)}%` : '暂无内存数据'),
            stat('磁盘 /', rootDisk !== undefined ? `${Math.round(rootDisk.usedPct ?? 0)}%` : '—', rootDisk?.usedPct, (rootDisk?.usedPct ?? 0) >= 90 ? 'warn' : 'ok',
              rootDisk !== undefined && rootDisk.availableGb !== undefined ? `剩余 ${rootDisk.availableGb}G` : '暂无磁盘数据'),
            stat('Docker', docker !== undefined ? `${docker.running}/${docker.total}` : '—',
              docker !== undefined && docker.total > 0 ? (docker.running / docker.total) * 100 : 0,
              exited.length > 0 ? 'warn' : 'ok',
              exited.length > 0 ? `${exited.length} 个异常退出` : docker !== undefined ? '全部运行中' : '暂无 Docker 数据'),
          )
        : null

      const series = snapshot?.series ?? []
      const trend = configured && series.length >= 2
        ? h('section', { className: 'dsh-ssh-surface' },
            h('div', { className: 'dsh-ssh-surface-head' },
              h('div', { className: 'dsh-ssh-surface-head-main' },
                h('h2', { className: 'dsh-ssh-surface-title' }, '最近 60 次采样'),
                h('span', { className: 'dsh-ssh-pill', 'data-state': source === 'live' ? 'online' : 'cached' }, source === 'live' ? '实时' : '缓存'),
              ),
              h('span', { className: 'dsh-ssh-hint-inline' }, 'CPU % · 内存 %'),
            ),
            h('div', { className: 'dsh-ssh-sparks' },
              h('div', { className: 'dsh-ssh-spark-box' },
                h('span', { className: 'dsh-ssh-spark-label' }, 'CPU'),
                sparkline(series, 'cpu', (cpu ?? 0) >= 85 ? 'warn' : 'ok'),
              ),
              h('div', { className: 'dsh-ssh-spark-box' },
                h('span', { className: 'dsh-ssh-spark-label' }, 'RAM'),
                sparkline(series, 'mem', (mem?.usedPct ?? 0) >= 90 ? 'warn' : 'ok'),
              ),
            ),
          )
        : null

      const detail = configured
        ? h('div', { className: 'dsh-ssh-columns' },
            h('section', { className: 'dsh-ssh-surface' },
              h('div', { className: 'dsh-ssh-surface-head' },
                h('h2', { className: 'dsh-ssh-surface-title' }, '主机详情'),
                h('span', { className: 'dsh-ssh-pill', 'data-state': dot },
                  dot === 'online' ? (source === 'live' ? '实时 · 采样中' : '实时') : '缓存 · 连接已释放'),
              ),
              h('div', { className: 'dsh-ssh-kv-grid' },
                kv('目标', noHost ? '—' : `${host.user}@${host.host}:${host.port}`, undefined),
                kv('显示名', noHost ? '—' : host.label),
                kv('OS', snapshot?.os !== undefined
                  ? `${snapshot.os.pretty ?? snapshot.os.id ?? 'linux'}${snapshot.os.kernel ? ` · ${snapshot.os.kernel}` : ''}`
                  : '—'),
                kv('Uptime', formatUptime(snapshot?.uptimeSeconds)),
                kv('更新时间', snapshot?.at !== undefined ? String(snapshot.at).slice(0, 19).replace('T', ' ') : '—'),
                kv('备注', host?.note || '—'),
              ),
            ),

            h('section', { className: 'dsh-ssh-surface' },
              h('div', { className: 'dsh-ssh-surface-head' },
                h('h2', { className: 'dsh-ssh-surface-title' }, '挂载点'),
                h('span', { className: 'dsh-ssh-hint-inline' }, mounts.length > 0 ? `${mounts.length} 个` : ''),
              ),
              mounts.length === 0
                ? h('p', { className: 'dsh-ssh-empty' }, '还没有挂载点数据 —— 点「刷新画像」采集一次。')
                : h('div', { className: 'dsh-ssh-mounts' }, mounts.slice(0, 6).map((mount) => h('div', { key: mount.mount, className: 'dsh-ssh-mount' },
                    h('span', { className: 'dsh-ssh-mount-name', title: mount.mount }, mount.mount),
                    h('span', { className: 'dsh-ssh-meter' },
                      h('span', {
                        className: 'dsh-ssh-meter-fill',
                        'data-tone': (mount.usedPct ?? 0) >= 90 ? 'warn' : 'ok',
                        style: { width: `${Math.min(100, Math.max(0, mount.usedPct ?? 0))}%` },
                      }),
                    ),
                    h('span', { className: 'dsh-ssh-mount-pct' }, `${Math.round(mount.usedPct ?? 0)}%`),
                    h('span', { className: 'dsh-ssh-mount-free' }, mount.availableGb !== undefined ? `${mount.availableGb}G free` : ''),
                  ))),
            ),
          )
        : null

      const exits = configured && exited.length > 0
        ? h('section', { className: 'dsh-ssh-surface' },
            h('div', { className: 'dsh-ssh-surface-head' },
              h('h2', { className: 'dsh-ssh-surface-title' }, '异常退出容器'),
              h('span', { className: 'dsh-ssh-pill', 'data-state': 'error' }, `${exited.length} 个`),
            ),
            h('div', { className: 'dsh-ssh-exits' }, exited.slice(0, 8).map((container) => h('div', { key: container.name, className: 'dsh-ssh-exited-row' },
              h('span', { className: 'dsh-ssh-exited-name' }, container.name),
              h('span', { className: 'dsh-ssh-exited-code' }, `exit ${container.exitCode ?? '?'}`),
            ))),
          )
        : null

      const togglePicked = (alias) => {
        setPicked((current) => current.includes(alias)
          ? current.filter((item) => item !== alias)
          : [...current, alias])
      }

      const runBatch = async (action) => {
        if (picked.length === 0) return
        setBatchNote('')
        try {
          const data = await monitor.send('/batch', { hosts: picked, action })
          const results = Array.isArray(data?.results) ? data.results : []
          const failed = results.filter((item) => item.ok !== true)
          setBatchNote(failed.length === 0
            ? `${picked.length} 台主机${action === 'disconnect' ? '已断开' : '画像已刷新'}`
            : `${results.length - failed.length} 台成功，${failed.length} 台失败：${failed.map((item) => `${item.host}（${item.error}）`).join('；')}`)
          if (action === 'disconnect') setPicked([])
          await monitor.reload()
        } catch (error) {
          setBatchNote(error instanceof Error ? error.message : String(error))
        }
      }

      const timeline = configured
        ? h('section', { className: 'dsh-ssh-surface' },
            h('div', { className: 'dsh-ssh-surface-head' },
              h('div', { className: 'dsh-ssh-surface-head-main' },
                h('h2', { className: 'dsh-ssh-surface-title' }, '最近命令'),
                h('span', { className: 'dsh-ssh-count' }, String(history.length)),
              ),
              h('div', { className: 'dsh-ssh-row-actions' },
                button('刷新', () => { void loadHistory() }, { disabled: busy !== null }),
              ),
            ),
            historyNote === '' ? null : h('p', { className: 'dsh-ssh-hint-inline' }, historyNote),
            history.length === 0
              ? h('p', { className: 'dsh-ssh-hint-inline' }, '这台主机还没有命令历史；Agent 执行后会出现在这里。')
              : h('div', { className: 'dsh-ssh-audit-list' }, history.slice(0, 15).map((entry, index) => h('div', { key: `${entry.id ?? index}`, className: 'dsh-ssh-audit-row' },
                  h('span', { className: 'dsh-ssh-audit-time' }, String(entry.timestamp ?? '').slice(11, 19)),
                  h('span', { className: 'dsh-ssh-pill', 'data-state': entry.exit_code === 0 ? 'online' : 'error' }, `exit ${entry.exit_code ?? '?'}`),
                  h('span', { className: 'dsh-ssh-audit-host' }, entry.host ?? '—'),
                  h('code', { className: 'dsh-ssh-audit-cmd', title: String(entry.command ?? '') }, String(entry.command ?? '').slice(0, 90)),
                  h('span', { className: 'dsh-ssh-hint-inline' }, entry.duration_ms === undefined ? '' : `${entry.duration_ms}ms`),
                ))),
          )
        : null

      /** Auth badge for one configuration row; `hasPassword` never reveals the value. */
      const authBadge = (row) => {
        const kind = row.hasPassword === true
          ? 'password'
          : (typeof row.keyPath === 'string' && row.keyPath !== '' ? 'key' : (row.passwordEnv ? 'env' : 'none'))
        const text = { password: '密码', key: '私钥', env: '环境变量', none: '未配置' }[kind]
        return h('span', { className: 'dsh-ssh-auth-badge', 'data-auth': kind }, text)
      }

      const hostConfig = h('section', { className: 'dsh-ssh-surface dsh-ssh-hosts' },
        h('div', { className: 'dsh-ssh-surface-head' },
          h('div', { className: 'dsh-ssh-surface-head-main' },
            h('h2', { className: 'dsh-ssh-surface-title' }, '主机配置'),
            h('span', { className: 'dsh-ssh-count' }, String(configHosts.length)),
          ),
          button('+ 添加主机', () => {
            setEdit({ draft: emptyHostDraft(), originalAlias: undefined, hasPassword: false })
            setEditError('')
            setConfirmAlias('')
          }, { variant: 'primary', disabled: saving }),
        ),
        h('p', { className: 'dsh-ssh-surface-sub' },
          '写入 ', h('code', { className: 'dsh-ssh-code' }, configPath), '，保存前自动备份为 .bak。密码单独加密保存在 secrets.json，不会写进 hosts.yaml。'),
        edit !== null
          ? renderHostForm(
              edit.draft,
              edit.hasPassword === true,
              (draft) => setEdit({ ...edit, draft }),
              () => { void submitHost() },
              () => { setEdit(null); setEditError('') },
              saving,
              editError,
            )
          : null,
        edit === null && editError !== '' ? h('p', { className: 'dsh-ssh-banner dsh-ssh-banner--error' }, editError) : null,
        configHosts.length === 0
          ? h('div', { className: 'dsh-ssh-empty-state' },
              h('span', { className: 'dsh-ssh-empty-glyph' }, '⌁'),
              h('p', { className: 'dsh-ssh-empty-title' }, '还没有主机'),
              h('p', { className: 'dsh-ssh-empty' }, '点右上角「+ 添加主机」填第一台，填完立即生效。'),
            )
          : h('div', { className: 'dsh-ssh-table' },
              h('div', { className: 'dsh-ssh-batch' },
                h('span', { className: 'dsh-ssh-hint-inline' }, picked.length === 0 ? '勾选主机可批量操作' : `已选 ${picked.length} 台`),
                button(batchNote === '' ? '批量刷新画像' : batchNote, () => { void runBatch('refresh') }, { disabled: saving || picked.length === 0 }),
                button('批量断开', () => { void runBatch('disconnect') }, { variant: 'danger', disabled: saving || picked.length === 0 }),
                picked.length === 0 ? null : button('清空', () => setPicked([]), { disabled: saving }),
              ),
              h('div', { className: 'dsh-ssh-thead' },
                h('span', null, '选择'),
                h('span', null, '主机'),
                h('span', null, '地址'),
                h('span', null, '标签'),
                h('span', null, '认证'),
                h('span', null, ''),
                h('span', { className: 'dsh-ssh-tcell-actions' }, '操作'),
              ),
              configHosts.map((row) => h('div', {
                key: row.alias,
                className: `dsh-ssh-trow${row.alias === selectedAlias ? ' is-active' : ''}`,
              },
                h('span', { className: 'dsh-ssh-tcell-state' },
                  h('input', {
                    type: 'checkbox',
                    className: 'dsh-ssh-check',
                    checked: picked.includes(row.alias),
                    onChange: () => togglePicked(row.alias),
                    title: '选择这台主机',
                  }),
                  h('span', { className: 'dsh-ssh-dot', 'data-state': dotState(hosts.find((item) => item.alias === row.alias), null, null) }),
                ),
                h('span', { className: 'dsh-ssh-tcell-name' }, row.alias),
                h('span', { className: 'dsh-ssh-tcell-addr' }, `${row.user}@${row.host}:${row.port}`),
                h('span', { className: 'dsh-ssh-tcell-tags' }, (row.tags ?? []).join(' · ')),
                h('span', { className: 'dsh-ssh-tcell-auth' }, authBadge(row)),
                h('span', { className: 'dsh-ssh-tcell-default' },
                  row.alias === config?.defaultHost ? h('span', { className: 'dsh-ssh-pill', 'data-state': 'online' }, '默认') : null,
                ),
                h('span', { className: 'dsh-ssh-tcell-actions' },
                  h('button', {
                    type: 'button',
                    className: 'dsh-ssh-act',
                    disabled: saving,
                    onClick: () => {
                      setEdit({ draft: draftFromHost(row), originalAlias: row.alias, hasPassword: row.hasPassword === true })
                      setEditError('')
                      setConfirmAlias('')
                    },
                  }, '编辑'),
                  h('button', {
                    type: 'button',
                    className: 'dsh-ssh-act',
                    disabled: saving || row.alias === config?.defaultHost,
                    onClick: () => { void makeDefault(row.alias) },
                  }, '设为默认'),
                  h('button', {
                    type: 'button',
                    className: 'dsh-ssh-act dsh-ssh-act--danger',
                    disabled: saving,
                    onClick: () => { void deleteHost(row.alias) },
                  }, confirmAlias === row.alias ? '确认删除' : '删除'),
                ),
              )),
            ),
        h('p', { className: 'dsh-ssh-hint-inline' }, 'Agent 用 ssh_host(profile) 读这台主机的画像；侧边栏选中的主机是 ssh_exec 的默认目标。'),
      )

      const openHost = async (alias) => {
        try {
          await monitor.send('/select', { host: alias })
          setView('detail')
          await monitor.reload()
        } catch {
          // A failed switch leaves the overview in place; the next poll retries.
        }
      }

      const metricBar = (label, value, pct) => h('div', { className: 'dsh-ssh-fleet-metric' },
        h('span', { className: 'dsh-ssh-fleet-metric-label' }, label),
        h('span', { className: 'dsh-ssh-fleet-metric-value' }, value),
        h('span', { className: 'dsh-ssh-bar' }, h('span', { className: 'dsh-ssh-bar-fill', style: { width: `${Math.max(0, Math.min(100, Number(pct) || 0))}%` }, 'data-tone': Number(pct) >= 85 ? 'warn' : 'ok' })),
      )

      const fleetPanel = configured
        ? h('section', { className: 'dsh-ssh-surface dsh-ssh-fleet-wrap' },
            h('div', { className: 'dsh-ssh-surface-head' },
              h('div', { className: 'dsh-ssh-surface-head-main' },
                h('h2', { className: 'dsh-ssh-surface-title' }, '舰队总览'),
                h('span', { className: 'dsh-ssh-count' }, String(hosts.length)),
              ),
              h('span', { className: 'dsh-ssh-hint-inline' }, '离线卡片读本地画像缓存，不会唤醒连接'),
            ),
            fleet === null
              ? h('p', { className: 'dsh-ssh-hint-inline' }, '加载中…')
              : h('div', { className: 'dsh-ssh-fleet' }, fleet.map((card) => h('button', {
                  key: card.alias,
                  type: 'button',
                  className: `dsh-ssh-fleet-card${card.source === 'cache' ? ' is-cached' : ''}${card.alias === selectedAlias ? ' is-selected' : ''}`,
                  'data-source': card.source,
                  title: card.note === undefined || card.note === '' ? card.alias : String(card.note),
                  onClick: () => { void openHost(card.alias) },
                },
                  h('div', { className: 'dsh-ssh-fleet-card-head' },
                    h('span', { className: 'dsh-ssh-dot', 'data-state': card.source === 'live' ? 'online' : card.source === 'cache' ? 'cached' : 'unknown' }),
                    h('strong', { className: 'dsh-ssh-fleet-card-name' }, String(card.label ?? card.alias)),
                    card.alias === selectedAlias ? h('span', { className: 'dsh-ssh-pill', 'data-state': 'online' }, '当前') : null,
                  ),
                  h('span', { className: 'dsh-ssh-fleet-card-target' }, `${card.user}@${card.host}:${card.port}`),
                  h('span', { className: 'dsh-ssh-fleet-card-os' }, String(card.os ?? '未采集画像')),
                  h('div', { className: 'dsh-ssh-fleet-metrics' },
                    metricBar('CPU', card.cpu === undefined || card.cpu === null ? '—' : `${Math.round(card.cpu)}%`, card.cpu ?? 0),
                    metricBar('RAM', card.memory?.usedPct === undefined ? '—' : `${Math.round(card.memory.usedPct)}%`, card.memory?.usedPct ?? 0),
                    metricBar('DISK', card.diskPct === undefined ? '—' : `${Math.round(card.diskPct)}%`, card.diskPct ?? 0),
                  ),
                  h('div', { className: 'dsh-ssh-fleet-card-foot' },
                    h('span', { className: 'dsh-ssh-hint-inline' }, card.docker?.total > 0 ? `Docker ${card.docker.running}/${card.docker.total}` : 'Docker —'),
                    h('span', { className: 'dsh-ssh-hint-inline dsh-ssh-mono' }, String(card.fingerprint ?? '').slice(0, 21) || '无指纹'),
                  ),
                ))),
          )
        : null

      const ops = renderOps({
        monitor,
        alias: selectedAlias ?? '',
        dockerOn: snapshot?.docker !== undefined && snapshot?.docker !== null,
        enabled: configured,
      })

      const keyPanel = configured
        ? h('section', { className: 'dsh-ssh-surface dsh-ssh-keys' },
            h('div', { className: 'dsh-ssh-surface-head' },
              h('div', { className: 'dsh-ssh-surface-head-main' },
                h('h2', { className: 'dsh-ssh-surface-title' }, '主机密钥'),
                h('span', { className: 'dsh-ssh-pill', 'data-state': keyPolicy === 'off' ? 'warn' : 'online' }, `策略 ${keyPolicy ?? '未提供'}`),
              ),
              h('span', { className: 'dsh-ssh-hint-inline' }, keyRecords.length > 0 ? `${keyRecords.length} 个已记录` : '尚未记录'),
            ),
            h('p', { className: 'dsh-ssh-surface-sub' }, '首次连接按 TOFU 记录主机指纹；指纹变化时连接会被拒绝，核对无误后再信任。'),
            h('div', { className: 'dsh-ssh-key-row' },
              h('span', { className: 'dsh-ssh-key-alias' }, noHost ? '未选择主机' : selectedAlias),
              h('code', { className: 'dsh-ssh-code' }, currentKey === undefined ? '未信任 · 首次连接自动记录' : shortKey(currentKey.fingerprint)),
              currentKey === undefined ? null : h('span', { className: 'dsh-ssh-hint-inline' }, `${currentKey.algo} · ${currentKey.host}:${currentKey.port}`),
              currentKey === undefined
                ? null
                : button('遗忘密钥', () => { void monitor.forgetKey(selectedAlias) }, { variant: 'danger', disabled: busy !== null }),
            ),
          )
        : null

      const keyBanner = hostKeyError
        ? h('section', { className: 'dsh-ssh-banner dsh-ssh-banner--warn dsh-ssh-key-banner' },
            h('div', { className: 'dsh-ssh-key-banner-text' },
              h('strong', null, '主机密钥校验未通过'),
              h('span', { className: 'dsh-ssh-hint-inline' }, shownFingerprint === '' ? error : `服务器出示的指纹：${shownFingerprint}`),
            ),
            selectedAlias === undefined
              ? null
              : button(busy === 'trust' ? '信任中…' : '信任此指纹', () => { void monitor.trustKey(selectedAlias, shownFingerprint === '' ? undefined : shownFingerprint) }, { variant: 'primary', disabled: busy !== null }),
          )
        : null

      const auditPanel = configured && monitor.audit.length > 0
        ? h('section', { className: 'dsh-ssh-surface dsh-ssh-audit' },
            h('div', { className: 'dsh-ssh-surface-head' },
              h('div', { className: 'dsh-ssh-surface-head-main' },
                h('h2', { className: 'dsh-ssh-surface-title' }, '最近变更'),
                h('span', { className: 'dsh-ssh-count' }, String(monitor.audit.length)),
              ),
              h('span', { className: 'dsh-ssh-hint-inline' }, 'logs/audit-*.jsonl'),
            ),
            h('div', { className: 'dsh-ssh-audit-list' }, monitor.audit.slice(0, 8).map((entry, index) => h('div', { key: `${entry.timestamp}-${index}`, className: 'dsh-ssh-audit-row' },
              h('span', { className: 'dsh-ssh-audit-time' }, String(entry.timestamp ?? '').slice(11, 19)),
              h('span', { className: 'dsh-ssh-pill', 'data-state': entry.verdict?.level === 'deny' ? 'error' : entry.verdict?.level === 'confirm' ? 'warn' : 'online' }, entry.verdict?.level ?? 'allow'),
              h('span', { className: 'dsh-ssh-audit-host' }, entry.host ?? '—'),
              h('code', { className: 'dsh-ssh-audit-cmd', title: String(entry.command ?? '') }, String(entry.command ?? '').slice(0, 90)),
              h('span', { className: 'dsh-ssh-hint-inline' }, entry.approval ?? ''),
            ))),
          )
        : null

      // The footer strip can be dismissed from its own ×, which would leave no
      // way back — this switch is the way back, and it shows the stored value
      // even when the strip itself is hidden.
      const prefs = h('section', { className: 'dsh-ssh-surface dsh-ssh-prefs' },
        h('div', { className: 'dsh-ssh-surface-head' },
          h('div', { className: 'dsh-ssh-surface-head-main' },
            h('h2', { className: 'dsh-ssh-surface-title' }, '界面'),
            h('span', { className: 'dsh-ssh-hint-inline' }, 'ui.json'),
          ),
        ),
        h('label', { className: 'dsh-ssh-switch' },
          h('input', {
            type: 'checkbox',
            className: 'dsh-ssh-switch-input',
            checked: stripShown,
            onChange: (event) => { void rememberStatusBar(event?.target?.checked !== false) },
          }),
          h('span', { className: 'dsh-ssh-switch-label' }, '在侧栏底部显示状态卡'),
          h('span', { className: 'dsh-ssh-hint-inline' }, '关闭后刷新和重启都保持，勾选即可恢复'),
        ),
      )

      return h('div', { className: 'dsh-ssh-page', ref: pageRef },
        h('div', { className: 'dsh-ssh-live', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }, liveText),
        hero,
        keyBanner,
        onboard,
        configured && view === 'overview'
          ? [fleetPanel, prefs]
          : [switchHost, metrics, trend, ops, detail, keyPanel, exits, auditPanel, timeline, prefs, hostConfig],
        h('footer', { className: 'dsh-ssh-foot' }, 'ssh_host · ssh_exec · ssh_docker · ssh_file · ssh_history'),
      )
    }

    const CSS = `
/* ============================== design tokens ============================== */
.dsh-ssh-page,.dsh-ssh-strip,.dsh-ssh-pop{
  --ssh-ink:var(--dsw-alias-label-primary,#ededed);
  --ssh-soft:var(--dsw-alias-label-secondary,#c5c5c5);
  --ssh-muted:var(--dsw-alias-label-tertiary,#909090);
  --ssh-faint:var(--dsw-alias-label-dimmed,#6f6f6f);
  --ssh-line:var(--dsw-alias-border-l2,rgba(127,127,127,.24));
  --ssh-line-soft:var(--dsw-alias-border-l1,rgba(127,127,127,.14));
  --ssh-surface:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06));
  --ssh-surface-2:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.10));
  --ssh-surface-3:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.16));
  --ssh-accent:var(--dsw-alias-brand-primary,#6f8cff);
  --ssh-ok:var(--dsw-alias-state-success-primary,#2fc48d);
  --ssh-warn:var(--dsw-alias-state-warn-primary,#e0a838);
  --ssh-danger:var(--dsw-alias-state-error-primary,#f06a6a);
  --ssh-aux:var(--dsw-alias-state-business-primary,#7c9cff);
  --ssh-radius:14px;
  --ssh-radius-sm:10px;
  --ssh-ease:cubic-bezier(.22,.61,.36,1);
}

/* ================================= page ================================== */
.dsh-ssh-page{display:flex;flex-direction:column;gap:18px;width:100%;max-width:1080px;margin:0 auto;height:100%;overflow:auto;padding:26px 28px 40px;color:var(--ssh-ink);font-size:13px;line-height:1.5;font-family:var(--dsw-font-family,inherit);scrollbar-width:thin}
.dsh-ssh-page,.dsh-ssh-pop,.dsh-ssh-strip{box-sizing:border-box}
.dsh-ssh-page *,.dsh-ssh-pop *,.dsh-ssh-strip *{box-sizing:border-box}
.dsh-ssh-page::-webkit-scrollbar{width:8px}
.dsh-ssh-page::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l2,rgba(127,127,127,.28));border-radius:999px}

.dsh-ssh-eyebrow{font-size:10px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:var(--ssh-muted)}
.dsh-ssh-mono,.dsh-ssh-code,.dsh-ssh-pre,.dsh-ssh-kv-value,.dsh-ssh-tcell-addr,.dsh-ssh-tcell-tags{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace)}

/* ------------------------------- hero ------------------------------------ */
.dsh-ssh-hero{position:relative;display:flex;align-items:flex-start;justify-content:space-between;gap:20px;flex-wrap:wrap;padding:2px 0 4px}
.dsh-ssh-hero-main{display:flex;flex-direction:column;gap:7px;min-width:0}
.dsh-ssh-title{margin:0;font-size:22px;font-weight:650;letter-spacing:-.02em;line-height:1.2}
.dsh-ssh-hero-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;color:var(--ssh-muted);font-size:11.5px}
.dsh-ssh-meta-item{display:inline-flex;align-items:center;gap:6px}
.dsh-ssh-meta-sep{color:var(--ssh-faint)}
.dsh-ssh-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.dsh-ssh-close{margin-left:auto}
@media (max-width:560px){.dsh-ssh-close{margin-left:0}}
.dsh-ssh-live{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.dsh-ssh-switcher-tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dsh-ssh-search{flex:0 1 320px;max-width:100%;min-width:170px;height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--ssh-line);background:var(--ssh-surface-2);color:var(--ssh-ink);font:inherit;font-size:12px;outline:none}
.dsh-ssh-search::placeholder{color:var(--ssh-faint)}
.dsh-ssh-search:focus{border-color:var(--ssh-accent);background:var(--ssh-surface-3)}
.dsh-ssh-chips-actions{display:flex;justify-content:flex-start}

/* ------------------------------ buttons ---------------------------------- */
.dsh-ssh-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:31px;padding:0 13px;border-radius:9px;border:1px solid var(--ssh-line);background:transparent;color:var(--ssh-soft);font:inherit;font-size:12px;font-weight:520;white-space:nowrap;cursor:pointer;transition:background .16s var(--ssh-ease),border-color .16s var(--ssh-ease),color .16s var(--ssh-ease),transform .16s var(--ssh-ease)}
.dsh-ssh-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--ssh-ink);border-color:var(--ssh-line)}
.dsh-ssh-btn:active:not(:disabled){transform:translateY(1px)}
.dsh-ssh-btn:disabled{opacity:.42;cursor:default}
.dsh-ssh-btn--primary{background:var(--dsw-alias-button-primary-fill,#4d6bfe);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:600}
.dsh-ssh-btn--primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#3f5ce0);color:var(--dsw-alias-label-primary-foreground,#fff)}
.dsh-ssh-btn--danger{color:var(--ssh-danger);border-color:var(--ssh-line)}
.dsh-ssh-btn--danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,rgba(240,106,106,.12));color:var(--ssh-danger)}
.dsh-ssh-act{display:inline-flex;align-items:center;height:24px;padding:0 8px;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--ssh-muted);font:inherit;font-size:11.5px;cursor:pointer;transition:background .15s var(--ssh-ease),color .15s var(--ssh-ease)}
.dsh-ssh-act:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--ssh-ink)}
.dsh-ssh-act:disabled{opacity:.4;cursor:default}
.dsh-ssh-act--danger:hover:not(:disabled){color:var(--ssh-danger);background:var(--dsw-alias-interactive-bg-hover-danger,rgba(240,106,106,.12))}

/* ------------------------------ surfaces --------------------------------- */
.dsh-ssh-surface{display:flex;flex-direction:column;gap:12px;padding:19px 21px;border-radius:var(--ssh-radius);border:1px solid var(--ssh-line-soft);background:var(--ssh-surface);box-shadow:var(--dsw-elevation-soft,0 1px 0 rgba(0,0,0,.04))}
.dsh-ssh-surface-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dsh-ssh-surface-head-main{display:flex;align-items:center;gap:8px;min-width:0}
.dsh-ssh-surface-title{margin:0;font-size:13.5px;font-weight:620;letter-spacing:-.01em;color:var(--ssh-ink)}
.dsh-ssh-surface-sub{margin:0;color:var(--ssh-muted);font-size:11.5px;line-height:1.6}
.dsh-ssh-hint-inline{margin:0;color:var(--ssh-faint);font-size:11px}
.dsh-ssh-count{min-width:20px;height:20px;padding:0 6px;border-radius:999px;background:var(--ssh-surface-3);color:var(--ssh-soft);font-size:10.5px;font-weight:600;display:inline-flex;align-items:center;justify-content:center;font-variant-numeric:tabular-nums}

/* -------------------------------- pills ---------------------------------- */
.dsh-ssh-pill{display:inline-flex;align-items:center;gap:5px;height:21px;padding:0 9px;border-radius:999px;border:1px solid var(--ssh-line);color:var(--ssh-muted);font-size:10.5px;font-weight:560;letter-spacing:.01em;white-space:nowrap}
.dsh-ssh-pill[data-state="online"]{color:var(--ssh-ok);border-color:var(--ssh-ok);background:rgba(47,196,141,.08)}
.dsh-ssh-pill[data-state="warn"],.dsh-ssh-pill[data-state="unknown"]{color:var(--ssh-warn);border-color:var(--ssh-warn);background:rgba(224,168,56,.08)}
.dsh-ssh-pill[data-state="error"]{color:var(--ssh-danger);border-color:var(--ssh-danger);background:rgba(240,106,106,.08)}

/* --------------------------------- dots ---------------------------------- */
.dsh-ssh-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--ssh-faint);position:relative}
.dsh-ssh-dot[data-state="online"]{background:var(--ssh-ok);box-shadow:0 0 0 3px rgba(47,196,141,.16)}
.dsh-ssh-dot[data-state="online"]::after{content:"";position:absolute;inset:-3px;border-radius:50%;border:1px solid var(--ssh-ok);opacity:.35;animation:dsh-ssh-pulse 2.4s var(--ssh-ease) infinite}
.dsh-ssh-dot[data-state="unknown"]{background:var(--ssh-warn);box-shadow:0 0 0 3px rgba(224,168,56,.16)}
.dsh-ssh-dot[data-state="cached"]{background:var(--ssh-faint)}
.dsh-ssh-dot[data-state="unconfigured"]{background:var(--ssh-faint)}
.dsh-ssh-dot[data-state="error"]{background:var(--ssh-danger);box-shadow:0 0 0 3px rgba(240,106,106,.16)}
@keyframes dsh-ssh-pulse{0%{transform:scale(.7);opacity:.5}70%{transform:scale(1.5);opacity:0}100%{opacity:0}}
@media (prefers-reduced-motion:reduce){.dsh-ssh-dot[data-state="online"]::after{animation:none}.dsh-ssh-meter-fill{transition:none}}

/* ------------------------------- switcher -------------------------------- */
.dsh-ssh-switcher{gap:10px}
.dsh-ssh-switcher-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap}
.dsh-ssh-chips{display:flex;gap:8px;flex-wrap:wrap}
.dsh-ssh-host-chip{display:inline-flex;align-items:center;gap:8px;padding:8px 13px;border-radius:11px;border:1px solid var(--ssh-line-soft);background:var(--ssh-surface-2);color:var(--ssh-soft);font:inherit;font-size:12px;cursor:pointer;transition:border-color .16s var(--ssh-ease),background .16s var(--ssh-ease),color .16s var(--ssh-ease),transform .16s var(--ssh-ease)}
.dsh-ssh-host-chip:hover:not(:disabled){border-color:var(--ssh-line);color:var(--ssh-ink);transform:translateY(-1px)}
.dsh-ssh-host-chip.is-active{border-color:var(--ssh-accent);background:color-mix(in srgb,var(--ssh-accent) 12%,transparent);color:var(--ssh-ink);box-shadow:0 0 0 1px color-mix(in srgb,var(--ssh-accent) 35%,transparent) inset}
.dsh-ssh-host-chip:disabled{opacity:.55;cursor:default}
.dsh-ssh-host-chip-name{font-weight:600}
.dsh-ssh-host-chip-addr{color:var(--ssh-muted);font-size:11px;font-family:var(--dsw-font-mono,ui-monospace,monospace)}
.dsh-ssh-host-chip-cache{color:var(--ssh-faint);font-size:10px;letter-spacing:.04em;text-transform:uppercase}

/* -------------------------------- tiles ---------------------------------- */
.dsh-ssh-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
.dsh-ssh-stat{display:flex;flex-direction:column;gap:8px;padding:16px 17px;border-radius:var(--ssh-radius);border:1px solid var(--ssh-line-soft);background:linear-gradient(180deg,var(--ssh-surface-2),var(--ssh-surface));box-shadow:var(--dsw-elevation-soft,0 1px 0 rgba(0,0,0,.04));transition:border-color .18s var(--ssh-ease),transform .18s var(--ssh-ease)}
.dsh-ssh-stat:hover{border-color:var(--ssh-line);transform:translateY(-1px)}
.dsh-ssh-stat-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dsh-ssh-stat-label{font-size:10px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:var(--ssh-muted)}
.dsh-ssh-stat-dot{width:6px;height:6px;border-radius:50%;background:var(--ssh-ok)}
.dsh-ssh-stat-dot[data-tone="warn"]{background:var(--ssh-warn)}
.dsh-ssh-stat-value{font-size:23px;font-weight:640;letter-spacing:-.02em;line-height:1.15;font-variant-numeric:tabular-nums;color:var(--ssh-ink)}
.dsh-ssh-stat-foot{font-size:11px;color:var(--ssh-muted);font-variant-numeric:tabular-nums}
.dsh-ssh-stat[data-tone="warn"] .dsh-ssh-stat-value{color:var(--ssh-warn)}
.dsh-ssh-meter{display:block;height:4px;border-radius:999px;background:var(--ssh-surface-3);overflow:hidden}
.dsh-ssh-meter-fill{display:block;height:100%;border-radius:999px;background:var(--ssh-ok);transition:width .4s var(--ssh-ease)}
.dsh-ssh-meter-fill[data-tone="warn"]{background:var(--ssh-warn)}
.dsh-ssh-meter-fill[data-tone="error"]{background:var(--ssh-danger)}

/* ------------------------------- columns --------------------------------- */
.dsh-ssh-columns{display:grid;grid-template-columns:minmax(260px,1.15fr) minmax(240px,.85fr);gap:12px;align-items:start}
.dsh-ssh-kv-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:2px 22px}
.dsh-ssh-kv{display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding:7px 0;border-bottom:1px solid var(--ssh-line-soft);min-width:0}
.dsh-ssh-kv:last-child{border-bottom:0}
.dsh-ssh-kv-label{flex:none;color:var(--ssh-muted);font-size:11.5px}
.dsh-ssh-kv-value{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ssh-ink);font-size:11.5px;font-variant-numeric:tabular-nums;text-align:right}
.dsh-ssh-kv-value[data-tone="online"]{color:var(--ssh-ok)}
.dsh-ssh-kv-value[data-tone="cached"]{color:var(--ssh-muted)}
.dsh-ssh-kv-value[data-tone="error"]{color:var(--ssh-danger)}

/* -------------------------------- mounts --------------------------------- */
.dsh-ssh-mounts{display:flex;flex-direction:column;gap:3px}
.dsh-ssh-exits{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:8px}
.dsh-ssh-mount{display:flex;align-items:center;gap:10px;padding:6px 0;min-width:0}
.dsh-ssh-mount-name{flex:none;width:92px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ssh-soft);font-size:11.5px;font-family:var(--dsw-font-mono,ui-monospace,monospace)}
.dsh-ssh-mount-pct{flex:none;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--ssh-muted);font-size:11px}
.dsh-ssh-pop .dsh-ssh-mount-name{width:70px}
.dsh-ssh-pop .dsh-ssh-mount{padding:5px 0;gap:8px}
.dsh-ssh-pop .dsh-ssh-meter{flex:1 1 auto;min-width:24px}
.dsh-ssh-pop .dsh-ssh-mount-pct{flex:none;width:104px;text-align:right}
.dsh-ssh-mount-pct{flex:none;width:38px;text-align:right;color:var(--ssh-muted);font-size:11px;font-variant-numeric:tabular-nums}
.dsh-ssh-mount-free{flex:none;width:64px;text-align:right;color:var(--ssh-faint);font-size:10.5px;font-variant-numeric:tabular-nums}

/* -------------------------------- exits ---------------------------------- */
.dsh-ssh-exited-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 10px;border-radius:9px;border:1px solid var(--ssh-line-soft);background:var(--ssh-surface)}
.dsh-ssh-exited-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ssh-soft);font-size:11.5px;font-family:var(--dsw-font-mono,ui-monospace,monospace)}
.dsh-ssh-exited-code{flex:none;color:var(--ssh-danger);font-size:11px;font-variant-numeric:tabular-nums}

/* -------------------------------- table ---------------------------------- */
.dsh-ssh-hosts{gap:10px}
.dsh-ssh-table{display:flex;flex-direction:column;border:1px solid var(--ssh-line-soft);border-radius:var(--ssh-radius-sm);overflow:hidden;background:var(--ssh-surface-2)}
.dsh-ssh-thead,.dsh-ssh-trow{display:grid;grid-template-columns:44px minmax(88px,1fr) minmax(140px,1.4fr) minmax(60px,.8fr) 74px 54px auto;align-items:center;gap:8px;padding:9px 13px}
.dsh-ssh-thead{font-size:10px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--ssh-faint);border-bottom:1px solid var(--ssh-line-soft);background:var(--ssh-surface)}
.dsh-ssh-trow{border-bottom:1px solid var(--ssh-line-soft);transition:background .15s var(--ssh-ease)}
.dsh-ssh-trow:last-child{border-bottom:0}
.dsh-ssh-trow:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
.dsh-ssh-trow.is-active{background:color-mix(in srgb,var(--ssh-accent) 7%,transparent)}
.dsh-ssh-tcell-state{display:flex;align-items:center;justify-content:center;gap:7px}
.dsh-ssh-tcell-name{font-weight:620;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ssh-ink)}
.dsh-ssh-tcell-addr{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ssh-muted);font-size:11.5px}
.dsh-ssh-tcell-tags{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ssh-faint);font-size:11px}
.dsh-ssh-tcell-auth{display:flex;align-items:center;min-width:0}
.dsh-ssh-auth-badge{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;border:1px solid var(--ssh-line);background:var(--ssh-surface);color:var(--ssh-muted);font-size:10px;letter-spacing:.02em;white-space:nowrap}
.dsh-ssh-auth-badge[data-auth=password]{color:var(--ssh-accent);border-color:color-mix(in srgb,var(--ssh-accent) 45%,transparent);background:color-mix(in srgb,var(--ssh-accent) 10%,transparent)}
.dsh-ssh-auth-badge[data-auth=none]{color:var(--ssh-danger);border-color:color-mix(in srgb,var(--ssh-danger) 35%,transparent)}
.dsh-ssh-secret-note{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:8px 11px;border-radius:var(--ssh-radius-sm);border:1px dashed var(--ssh-line);background:var(--ssh-surface)}
.dsh-ssh-secret-clear{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--ssh-muted);cursor:pointer}
.dsh-ssh-tcell-default{display:flex;align-items:center}
.dsh-ssh-tcell-actions{display:flex;align-items:center;justify-content:flex-end;gap:2px;padding-right:2px}

/* --------------------------------- form ---------------------------------- */
.dsh-ssh-form{display:flex;flex-direction:column;gap:14px;padding:16px 18px;border-radius:var(--ssh-radius-sm);border:1px solid var(--ssh-line);background:var(--ssh-surface-2)}
.dsh-ssh-fieldset{margin:0;padding:0;border:0;display:flex;flex-direction:column;gap:8px;min-width:0}
.dsh-ssh-fieldset-title{padding:0;margin:0 0 2px;font-size:10px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--ssh-muted)}
.dsh-ssh-fieldset-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px 12px}
.dsh-ssh-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.dsh-ssh-field-label{font-size:11px;color:var(--ssh-muted)}
.dsh-ssh-input{height:32px;padding:0 11px;border-radius:8px;border:1px solid var(--ssh-line);background:var(--ssh-surface);color:var(--ssh-ink);font:inherit;font-size:12px;transition:border-color .15s var(--ssh-ease),box-shadow .15s var(--ssh-ease),background .15s var(--ssh-ease)}
.dsh-ssh-input::placeholder{color:var(--ssh-faint)}
.dsh-ssh-input:hover{border-color:var(--ssh-line)}
.dsh-ssh-input:focus{outline:0;border-color:var(--ssh-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--ssh-accent) 22%,transparent);background:var(--ssh-surface-2)}
.dsh-ssh-form-foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:2px}

/* ------------------------------ empty/onboard ---------------------------- */
.dsh-ssh-empty{margin:0;color:var(--ssh-muted);font-size:11.5px;line-height:1.6}
.dsh-ssh-empty-state{display:flex;flex-direction:column;align-items:center;gap:6px;padding:30px 16px;border:1px dashed var(--ssh-line);border-radius:var(--ssh-radius-sm);text-align:center}
.dsh-ssh-empty-glyph{width:38px;height:38px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:var(--ssh-surface-3);color:var(--ssh-muted);font-size:18px;margin-bottom:2px}
.dsh-ssh-empty-title{margin:0;font-size:13px;font-weight:600;color:var(--ssh-ink)}
.dsh-ssh-onboard{gap:10px}
.dsh-ssh-onboard-head{display:flex;align-items:center;gap:10px}
.dsh-ssh-onboard-badge{padding:3px 9px;border-radius:999px;background:color-mix(in srgb,var(--ssh-accent) 14%,transparent);color:var(--ssh-accent);font-size:10px;font-weight:650;letter-spacing:.06em}
.dsh-ssh-code{padding:1px 6px;border-radius:5px;background:var(--ssh-surface-3);color:var(--ssh-soft);font-size:11px}
.dsh-ssh-pre{margin:0;padding:14px 16px;border-radius:var(--ssh-radius-sm);border:1px solid var(--ssh-line-soft);background:var(--ssh-surface-2);overflow:auto;color:var(--ssh-soft);font-size:11px;line-height:1.65}

/* -------------------------------- banners -------------------------------- */
.dsh-ssh-banner{margin:0;padding:9px 12px;border-radius:9px;font-size:11.5px}
.dsh-ssh-banner--error{color:var(--ssh-danger);background:rgba(240,106,106,.09);border:1px solid rgba(240,106,106,.28)}
.dsh-ssh-banner--warn{color:var(--ssh-warn);background:rgba(240,190,106,.09);border:1px solid rgba(240,190,106,.28)}
.dsh-ssh-key-banner{display:flex;align-items:center;gap:12px;justify-content:space-between}
.dsh-ssh-key-banner-text{display:flex;flex-direction:column;gap:3px;min-width:0}
.dsh-ssh-key-banner-text strong{font-size:12px;font-weight:600}
.dsh-ssh-keys .dsh-ssh-key-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:9px 11px;border-radius:9px;border:1px solid var(--ssh-line);background:var(--ssh-surface)}
.dsh-ssh-key-alias{font-variant-numeric:tabular-nums;font-size:11px;color:var(--ssh-text-strong);min-width:70px}
.dsh-ssh-audit-list{display:flex;flex-direction:column;gap:2px}
.dsh-ssh-audit-row{display:grid;grid-template-columns:56px 52px 74px minmax(0,1fr) 64px;align-items:center;gap:8px;padding:6px 4px;border-bottom:1px dashed var(--ssh-line)}
.dsh-ssh-audit-row:last-child{border-bottom:0}
.dsh-ssh-audit-time{font-family:var(--ssh-mono);font-size:10.5px;color:var(--ssh-text-muted);font-variant-numeric:tabular-nums}
.dsh-ssh-audit-host{font-size:11px;color:var(--ssh-text-strong);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-ssh-audit-cmd{font-family:var(--ssh-mono);font-size:10.5px;color:var(--ssh-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
@media (max-width:640px){.dsh-ssh-audit-row{grid-template-columns:48px 46px minmax(0,1fr) 0;}.dsh-ssh-audit-host{display:none}}
.dsh-ssh-foot{padding-top:4px;color:var(--ssh-faint);font-size:10.5px;letter-spacing:.02em;text-align:center;font-family:var(--dsw-font-mono,ui-monospace,monospace)}

/* ============================ sidebar strip ============================== */
.dsh-ssh-strip{display:flex;align-items:center;gap:10px;width:100%;min-width:0;padding:8px 9px;border:0;border-radius:10px;background:transparent;color:var(--ssh-ink);font:inherit;cursor:pointer;text-align:left;transition:background .16s var(--ssh-ease)}
.dsh-ssh-strip-wrap{display:flex;align-items:center;gap:2px;min-width:0;width:100%;container-type:inline-size}
.dsh-ssh-strip-wrap .dsh-ssh-strip{flex:1 1 auto;width:auto;min-width:0}
.dsh-ssh-strip-close{flex:none;display:flex;align-items:center;justify-content:center;width:20px;height:20px;border:0;border-radius:6px;background:transparent;color:var(--ssh-faint);font-size:14px;line-height:1;cursor:pointer;opacity:.5;transition:opacity .16s var(--ssh-ease),background .16s var(--ssh-ease),color .16s var(--ssh-ease)}
.dsh-ssh-strip-wrap:hover .dsh-ssh-strip-close,.dsh-ssh-strip-close:focus-visible{opacity:1}
.dsh-ssh-strip-close:active{background:var(--ssh-surface-3)}
.dsh-ssh-strip-close:hover{background:var(--ssh-surface-3);color:var(--ssh-ink)}
.dsh-ssh-strip:hover,.dsh-ssh-strip.is-open{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.13))}
.dsh-ssh-strip:focus-visible{outline:2px solid var(--ssh-accent);outline-offset:-2px}
.dsh-ssh-strip-mark{flex:none;display:flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:7px;background:var(--ssh-surface-3)}
.dsh-ssh-strip-body{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.dsh-ssh-strip-top{display:flex;align-items:center;gap:6px;min-width:0}
.dsh-ssh-strip-host{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:620;font-size:11.5px;color:var(--ssh-ink)}
.dsh-ssh-strip-tag{flex:none;font-size:9.5px;font-weight:600;letter-spacing:.05em;padding:1px 5px;border-radius:999px;background:var(--ssh-surface-3);color:var(--ssh-muted)}
.dsh-ssh-strip-tag[data-state="online"]{color:var(--ssh-ok);background:rgba(47,196,141,.14)}
.dsh-ssh-strip-tag[data-state="unknown"]{color:var(--ssh-warn);background:rgba(224,168,56,.14)}
.dsh-ssh-strip-tag[data-state="error"]{color:var(--ssh-danger);background:rgba(240,106,106,.14)}
.dsh-ssh-strip-metrics{display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden;white-space:nowrap;font-size:10.5px;color:var(--ssh-muted)}
.dsh-ssh-strip-metric{display:inline-flex;align-items:baseline;gap:4px;min-width:0;flex:0 0 auto}
.dsh-ssh-strip-metric-label{flex:none;font-size:9px;letter-spacing:.08em;text-transform:uppercase;color:var(--ssh-faint)}
.dsh-ssh-strip-metric-value{white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--ssh-soft);font-size:10.5px}
@container (max-width:340px){.dsh-ssh-strip-metric[data-metric="disk"]{display:none}}
@container (max-width:270px){.dsh-ssh-strip-docker{display:none}}
.dsh-ssh-strip-docker{flex:none;padding:0 6px;height:15px;display:inline-flex;align-items:center;border-radius:999px;background:var(--ssh-surface-3);font-size:9.5px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--ssh-muted)}
.dsh-ssh-strip-chevron{flex:none;font-size:14px;line-height:1;color:var(--ssh-faint);transition:transform .16s var(--ssh-ease)}
.dsh-ssh-strip.is-open .dsh-ssh-strip-chevron{transform:rotate(90deg)}

.dsh-ssh-ops{display:flex;flex-direction:column;gap:18px}
.dsh-ssh-fleet{display:grid;grid-template-columns:repeat(auto-fill,minmax(255px,1fr));gap:12px}
.dsh-ssh-fleet-card{display:flex;flex-direction:column;gap:7px;text-align:left;padding:14px 15px;border-radius:var(--ssh-radius-sm);border:1px solid var(--ssh-line);background:var(--ssh-surface-2);color:var(--ssh-ink);font:inherit;cursor:pointer;transition:border-color .16s var(--ssh-ease),background .16s var(--ssh-ease)}
.dsh-ssh-fleet-card:hover{border-color:var(--ssh-accent);background:var(--ssh-surface-3)}
.dsh-ssh-fleet-card.is-cached .dsh-ssh-fleet-card-name{color:var(--ssh-muted)}
.dsh-ssh-fleet-card.is-selected{border-color:var(--ssh-accent)}
.dsh-ssh-fleet-card-head{display:flex;align-items:center;gap:7px;min-width:0}
.dsh-ssh-fleet-card-name{font-size:13px;font-weight:620;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-ssh-fleet-card-target{font-family:var(--ssh-mono);font-size:11px;color:var(--ssh-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-ssh-fleet-card-os{font-size:11px;color:var(--ssh-faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-ssh-fleet-metrics{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:2px}
.dsh-ssh-fleet-metric{display:flex;flex-direction:column;gap:3px}
.dsh-ssh-fleet-metric-label{font-size:9.5px;letter-spacing:.08em;color:var(--ssh-faint)}
.dsh-ssh-fleet-metric-value{font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}
.dsh-ssh-bar{display:block;height:3px;border-radius:999px;background:color-mix(in srgb,var(--ssh-line) 70%,transparent)}
.dsh-ssh-bar-fill{display:block;height:100%;border-radius:999px;background:var(--ssh-ok)}
.dsh-ssh-bar-fill[data-tone="warn"]{background:var(--ssh-warn)}
.dsh-ssh-fleet-card-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:2px}
.dsh-ssh-sparks{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.dsh-ssh-spark-box{display:flex;flex-direction:column;gap:6px;background:var(--ssh-surface-2);border:1px solid var(--ssh-line);border-radius:8px;padding:10px 12px}
.dsh-ssh-spark-label{font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--ssh-faint)}
.dsh-ssh-spark{width:100%;height:44px;display:block}
.dsh-ssh-spark-line{fill:none;stroke:var(--ssh-accent);stroke-width:1.4;vector-effect:non-scaling-stroke}
.dsh-ssh-spark[data-tone="warn"] .dsh-ssh-spark-line{stroke:var(--dsw-alias-state-warning-primary,#f0a020)}
.dsh-ssh-spark-area{fill:var(--ssh-accent-soft,rgba(99,102,241,.12));stroke:none}
@media (max-width:820px){.dsh-ssh-sparks{grid-template-columns:1fr}}
.dsh-ssh-batch{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:10px 13px;border-bottom:1px solid var(--ssh-line-soft);background:var(--ssh-surface)}
.dsh-ssh-batch .dsh-ssh-btn{flex:none}
.dsh-ssh-check{appearance:none;width:13px;height:13px;border:1px solid var(--ssh-faint);border-radius:4px;background:var(--ssh-surface-2);cursor:pointer;display:inline-block;vertical-align:middle;margin:0}
.dsh-ssh-check:checked{background:var(--ssh-accent);border-color:var(--ssh-accent)}
.dsh-ssh-check:checked::after{content:'';display:block;width:3px;height:6px;border:solid var(--ssh-bg);border-width:0 1.5px 1.5px 0;transform:translate(4px,1px) rotate(45deg)}
.dsh-ssh-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.dsh-ssh-chip{appearance:none;border:1px solid var(--ssh-line);background:var(--ssh-surface-2);color:var(--ssh-ink-2);font:500 11px/1 var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);padding:6px 9px;border-radius:6px;cursor:pointer;white-space:nowrap}
.dsh-ssh-chip:hover{border-color:var(--ssh-accent);color:var(--ssh-ink)}
.dsh-ssh-chip:disabled{opacity:.5;cursor:default}
.dsh-ssh-ops-input{flex:1;min-width:180px;max-width:420px}
.dsh-ssh-row-actions{display:flex;gap:6px;justify-content:flex-end;align-items:center}
.dsh-ssh-ops-head,.dsh-ssh-ops-row{grid-template-columns:minmax(90px,1.2fr) 80px minmax(120px,1.6fr) auto}
.dsh-ssh-ops-head--containers,.dsh-ssh-ops-row--containers{grid-template-columns:minmax(90px,1.2fr) 76px minmax(96px,1fr) minmax(120px,1.5fr) auto}
.dsh-ssh-ports{font-family:var(--ssh-mono,ui-monospace,monospace);font-size:11px;color:var(--ssh-faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-ssh-output{margin:2px 0 0;max-height:240px;overflow:auto;background:var(--ssh-surface-2);border:1px solid var(--ssh-line);border-radius:8px;padding:10px 12px;font:11.5px/1.6 var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);color:var(--ssh-ink-2);white-space:pre-wrap;word-break:break-word}
/* ============================ popover overlay ============================ */
.dsh-ssh-scrim{position:fixed;inset:0;z-index:40;display:flex;align-items:flex-end;justify-content:flex-start;padding:0 0 74px 74px;background:transparent;pointer-events:auto}
.dsh-ssh-pop{display:flex;flex-direction:column;gap:14px;width:340px;max-height:min(72vh,600px);overflow:auto;padding:16px 16px 14px;border-radius:var(--ssh-radius);border:1px solid var(--ssh-line);background:var(--dsw-alias-bg-layer-2,#202020);color:var(--ssh-ink);box-shadow:var(--dsw-elevation-prominent,0 24px 60px rgba(0,0,0,.4));font-size:12px;font-family:var(--dsw-font-family,inherit);scrollbar-width:thin}
.dsh-ssh-pop::-webkit-scrollbar{width:6px}
.dsh-ssh-pop::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l2,rgba(127,127,127,.3));border-radius:999px}
.dsh-ssh-pop-head{display:flex;align-items:center;gap:10px;min-width:0}
.dsh-ssh-pop-head-text{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.dsh-ssh-pop-head-title{font-size:13px;font-weight:640;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-ssh-pop-head-sub{font-size:10.5px;color:var(--ssh-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-font-mono,ui-monospace,monospace)}
.dsh-ssh-pop-close{flex:none;width:24px;height:24px;border:0;border-radius:7px;background:transparent;color:var(--ssh-muted);font-size:16px;line-height:1;cursor:pointer;transition:background .15s var(--ssh-ease),color .15s var(--ssh-ease)}
.dsh-ssh-pop-close:hover{background:var(--ssh-surface-3);color:var(--ssh-ink)}
.dsh-ssh-pop-switch{display:flex}
.dsh-ssh-select{flex:1;min-width:0;height:30px;padding:0 9px;border-radius:8px;border:1px solid var(--ssh-line);background:var(--ssh-surface-2);color:var(--ssh-ink);font:inherit;font-size:11.5px}
.dsh-ssh-select:focus{outline:0;border-color:var(--ssh-accent)}
.dsh-ssh-pop-meters{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.dsh-ssh-pop-meters .dsh-ssh-stat{padding:11px 12px;gap:6px;border-radius:10px}
.dsh-ssh-pop-meters .dsh-ssh-stat-value{font-size:15px}
.dsh-ssh-pop-section{display:flex;flex-direction:column;gap:6px}
.dsh-ssh-pop-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dsh-ssh-pop-section .dsh-ssh-kv{padding:5px 0}
.dsh-ssh-pop-section .dsh-ssh-kv-label{width:58px;flex:none}
.dsh-ssh-pop-foot{display:flex;gap:8px;flex-wrap:wrap;padding-top:2px}
.dsh-ssh-pop-foot .dsh-ssh-btn{height:28px;font-size:11px;padding:0 10px}
.dsh-ssh-pop-dismiss{margin-left:auto}
.dsh-ssh-prefs .dsh-ssh-surface-head-main{gap:8px}
.dsh-ssh-switch{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:2px 0;cursor:pointer;user-select:none}
.dsh-ssh-switch-input{flex:none;appearance:none;-webkit-appearance:none;position:relative;width:34px;height:20px;margin:0;border-radius:999px;border:1px solid var(--ssh-line);background:var(--ssh-surface-3);cursor:pointer;transition:background .16s var(--ssh-ease),border-color .16s var(--ssh-ease)}
.dsh-ssh-switch-input::after{content:'';position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--ssh-muted);transition:transform .16s var(--ssh-ease),background .16s var(--ssh-ease)}
.dsh-ssh-switch-input:checked{background:var(--ssh-accent);border-color:transparent}
.dsh-ssh-switch-input:checked::after{transform:translateX(14px);background:#fff}
.dsh-ssh-switch-input:focus-visible{outline:2px solid var(--ssh-accent);outline-offset:2px}
.dsh-ssh-switch-label{font-size:12px;font-weight:600;color:var(--ssh-ink)}

/* ------------------------------- responsive ------------------------------ */
@media (max-width:820px){.dsh-ssh-columns{grid-template-columns:1fr}.dsh-ssh-page{padding:20px 16px 32px}.dsh-ssh-thead,.dsh-ssh-trow{grid-template-columns:22px minmax(76px,1fr) minmax(110px,1.2fr) 66px 50px auto}.dsh-ssh-thead .dsh-ssh-tcell-tags,.dsh-ssh-trow .dsh-ssh-tcell-tags{display:none}}
@media (max-width:560px){.dsh-ssh-thead .dsh-ssh-tcell-tags,.dsh-ssh-trow .dsh-ssh-tcell-tags,.dsh-ssh-thead .dsh-ssh-tcell-auth,.dsh-ssh-trow .dsh-ssh-tcell-auth{display:none}.dsh-ssh-thead,.dsh-ssh-trow{grid-template-columns:20px minmax(70px,1fr) minmax(110px,1.2fr) 46px auto}.dsh-ssh-actions{width:100%}.dsh-ssh-title{font-size:19px}}
`

    /** Inject the card CSS once per page. */
    function ensureStyles() {
      if (document.getElementById('dsh-ssh-styles') !== null) return
      const style = document.createElement('style')
      style.id = 'dsh-ssh-styles'
      style.textContent = CSS
      document.head.appendChild(style)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ensureStyles()

        // Follow the shell locale: English copy when the client locale is
        // English, the zh-CN source strings otherwise. Subscribe keeps the
        // next render in the new language; polling re-renders on its own.
        try {
          // `ctx.get` is the cordis-safe read: touching an undeclared service
          // property throws. Plain object contexts (tests, older hosts) expose
          // `locale` directly, so fall back to it when `get` yields nothing.
          let locale
          try {
            locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined
          } catch {
            locale = undefined
          }
          if (locale === undefined) {
            try {
              locale = ctx.locale
            } catch {
              locale = undefined
            }
          }
          if (locale !== undefined && typeof locale.getLocale === 'function') {
            const sync = () => {
              try {
                const snapshot = locale.getLocale()
                localeId = String(snapshot?.id ?? snapshot?.locale ?? 'zh-CN')
              } catch {
                localeId = 'zh-CN'
              }
            }
            sync()
            if (typeof locale.subscribe === 'function') locale.subscribe(sync)
          }
        } catch {
          localeId = 'zh-CN'
        }

        // Full console: the `main` keyed slot plus the sidebar icon that
        // selects it. The icon id must equal the main key (the sidebar owns the
        // button and resolves its label from the panellist entry).
        const PANEL_ID = 'ssh-console'

        // Panel closing is host-owned: remember the context so the close
        // control can read `ctx.layout` when it is used, not when it mounts.
        pluginContext = ctx
        // A new apply() can mean a rebuilt host bundle: re-resolve the service.
        hostLayout = undefined

        // One seat that fails to mount must not take the other three down: a
        // thrown registration is logged and the rest still render.
        const mount = (slot, options, Component) => {
          try {
            ctx.slots.inject(slot, () => {
              try {
                return ctx.slots.register(options, Component)
              } catch (error) {
                console.warn('[dsh-plugin-ssh] cannot register ' + slot + ':', error)
                return () => {}
              }
            })
          } catch (error) {
            console.warn('[dsh-plugin-ssh] cannot inject ' + slot + ':', error)
          }
        }

        mount('main', { name: 'main', key: PANEL_ID }, SshConsolePage)
        mount('sidebar.panellist', { name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: 'SSH' }, SshPanelIcon)

        // Compact always-visible strip above Settings.
        mount('sidebar.footer.action', { name: 'sidebar.footer.action', id: 'ssh-monitor.strip', order: 10, label: 'SSH' }, MonitorStrip)
        mount('shell.overlay', { name: 'shell.overlay', id: 'ssh-monitor.popover', order: 10 }, MonitorPopover)
      },
    }
  },
})
