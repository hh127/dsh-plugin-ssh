/**
 * Offline smoke test for the client bundle.
 *
 * The browser half cannot be loaded in this environment (the Web GUI needs a
 * per-process launch token), so this test emulates the module loader contract
 * and a minimal React runtime: it asserts that `client.js` parses, the factory
 * runs, `apply(ctx)` registers the expected slots, and every registered
 * component renders without throwing in the "no host configured" state.
 */

import { readFile } from 'node:fs/promises'

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; console.log(`PASS  ${name}`) }
  else { fail += 1; console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

// ---------------------------------------------------------------- React shim
let hookCursor = 0
const hookValues = []
const React = {
  createElement(tag, props, ...children) {
    return { tag, props: props ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) }
  },
  useState(initial) {
    const index = hookCursor++
    // Overview render: the page starts in 'detail'; force the other view so the
    // card wall can be asserted without a click driver.
    if (globalThis.__forceOverview === true && initial === 'detail') return ['overview', () => {}]
    if (!(index in hookValues)) hookValues[index] = initial
    return [hookValues[index], (next) => { hookValues[index] = next }]
  },
  useEffect(effect) { pendingEffects.push(effect) },
  useMemo(factory) { return factory() },
  useRef(value) { return { current: value } },
  useCallback(fn) { return fn },
}

/** Effects queued by the shim during the current render pass. */
let pendingEffects = []

function resetHooks() {
  hookCursor = 0
  hookValues.length = 0
  pendingEffects = []
}

/** Keep state between passes, restart the hook cursor. */
function beginRender() {
  hookCursor = 0
  pendingEffects = []
}

/**
 * Render a component like React would: run effects, let their promises settle,
 * and render again while effects keep asking for state. Six passes is plenty for
 * the page (state → snapshot → config).
 * @param {(props: object) => object} component - hook-based component.
 * @param {object} props - slot props.
 * @returns {Promise<object>} the latest tree.
 */
async function renderToTree(component, props) {
  let tree
  for (let pass = 0; pass < 6; pass += 1) {
    beginRender()
    tree = component(props)
    if (pendingEffects.length === 0) break
    for (const effect of pendingEffects) effect()
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return tree
}

/** Flatten a shim render tree into `{ tag, props, children }` nodes. */
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (node.children === undefined) return ''
  return node.children.map(textOf).join(' ')
}

/**
 * First node in a shim tree that matches; depth-first, children in order.
 * @param {object} node - shim element.
 * @param {(node: object) => boolean} predicate - match test.
 * @returns {object|undefined} the match.
 */
function findNode(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object' || Array.isArray(node)) return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const hit = findNode(child, predicate)
    if (hit !== undefined) return hit
  }
  return undefined
}

// ------------------------------------------------------------- loader shim
// The polling effects arm intervals; a real interval would keep the process
// alive forever, so the shim registers one-shot stubs instead.
globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}
const registrations = []
const styles = []
globalThis.document = {
  visibilityState: 'visible',
  getElementById: () => null,
  createElement: () => ({ id: '', textContent: '' }),
  head: { appendChild: (node) => { styles.push(node) } },
  addEventListener: () => {},
  removeEventListener: () => {},
}
/** Session-scoped UI writes, so the view/scroll memory can be asserted. */
const storageWrites = []
globalThis.window = {
  sessionStorage: { getItem: () => '1', setItem: (key, value) => { storageWrites.push([key, value]) } },
  addEventListener: () => {},
  removeEventListener: () => {},
  __ModuleLoader__: {
    load(spec) {
      globalThis.__loaded = { id: spec.id, factory: spec.factory }
    },
  },
}
const request = (name) => {
  if (name === 'react') return React
  throw new Error(`client bundle required unexpected module: ${name}`)
}

// ------------------------------------------------------------------- load
const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
// The bundle is a classic script that calls window.__ModuleLoader__.load.
new Function('window', 'document', 'fetch', 'sessionStorage', 'require', source)(
  globalThis.window,
  globalThis.document,
  async () => ({ ok: true, text: async () => '{}' }),
  globalThis.window.sessionStorage,
  request,
)

check('module loader receives the bundle', globalThis.__loaded !== undefined)
check('bundle id is the package name', globalThis.__loaded?.id === 'dsh-plugin-ssh', globalThis.__loaded?.id)

const mod = globalThis.__loaded?.factory(request)
check('factory returns a Cordis plugin object', typeof mod?.apply === 'function' && Array.isArray(mod?.inject))
check('client plugin injects the slots service', mod?.inject?.includes('slots'), JSON.stringify(mod?.inject))

// ------------------------------------------------------------------- apply
mod.apply({
  slots: {
    inject(name, callback) { callback() },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  },
})

const bySlot = (name) => registrations.filter((entry) => entry.options.name === name)
const main = bySlot('main')
const panel = bySlot('sidebar.panellist')
const strip = bySlot('sidebar.footer.action')
const overlay = bySlot('shell.overlay')

check('registers exactly one main panel', main.length === 1, `got ${main.length}`)
check('main panel key is ssh-console', main[0]?.options.key === 'ssh-console', JSON.stringify(main[0]?.options))
check('registers exactly one sidebar panel icon', panel.length === 1, `got ${panel.length}`)
check('sidebar icon id matches the main key', panel[0]?.options.id === main[0]?.options.key,
  `${panel[0]?.options.id} vs ${main[0]?.options.key}`)
check('sidebar icon carries a label', panel[0]?.options.label === 'SSH', String(panel[0]?.options.label))
check('keeps the compact footer strip', strip.length === 1, `got ${strip.length}`)
check('keeps the detail overlay', overlay.length === 1, `got ${overlay.length}`)
check('CSS is injected once', styles.length === 1, `got ${styles.length}`)

// --------------------------------------------------------------- rendering
for (const entry of registrations) {
  const label = `${entry.options.name}:${entry.options.id ?? entry.options.key ?? 'entry'}`
  resetHooks()
  let tree
  try {
    tree = await renderToTree(entry.component, { size: 16, active: true, wide: true })
  } catch (error) {
    check(`renders ${label}`, false, error instanceof Error ? error.message : String(error))
    continue
  }
  // The overlay legitimately renders nothing until the popover is opened.
  if (entry.options.name === 'shell.overlay') {
    check(`renders ${label}`, tree === null, 'closed popover must render null')
    continue
  }
  check(`renders ${label}`, tree !== undefined && tree !== null, String(tree))
}

// The dashboard page must explain the onboarding path while unconfigured.
const pageTree = await (async () => { resetHooks(); return renderToTree(main[0].component, {}) })()
const pageText = textOf(pageTree)
check('page explains how to configure hosts', pageText.includes('hosts.yaml'), pageText.slice(0, 80))
check('page names the agent tools', /ssh_exec/.test(pageText), pageText.slice(0, 80))
check('page renders the sidebar title', pageText.includes('SSH'), pageText.slice(0, 40))
check('page offers the host form entry point', pageText.includes('添加主机'), pageText.slice(0, 120))

// Without a layout service the close control must stay inert, not throw: the
// offline context and older hosts expose no `layout` object.
const pageClose = findNode(pageTree, (node) => node.tag === 'button' && textOf(node).trim() === '关闭')
check('page renders a close control', pageClose !== undefined, pageText.slice(0, 120))
let inertThrew = false
try { pageClose?.props?.onClick?.() } catch { inertThrew = true }
check('close control stays inert without a layout service', inertThrew === false)

// ------------------------------------- configured state: host list + editor
const jsonResponse = (body) => ({ ok: true, text: async () => JSON.stringify(body) })
const fleet = {
  hosts: [
    { alias: 'nas', label: 'NAS', host: '192.168.1.10', port: 22, user: 'root', tags: ['nas'], selected: true, online: false, state: 'cached', note: '' },
    { alias: 'web', label: 'web', host: '10.0.0.2', port: 2222, user: 'deploy', tags: ['prod'], selected: false, online: false, state: 'unknown', note: '' },
  ],
  selected: 'nas',
  configured: true,
  configPath: 'C:/tmp/.dsh/ssh/hosts.yaml',
  intervalMs: 8000,
  live: [],
}
/** Every request the client makes, so a preference write can be asserted. */
const fetchCalls = []
const configuredFetch = async (url, init) => {
  fetchCalls.push({ url: String(url), init })
  const target = String(url)
  if (target.includes('/config')) {
    return jsonResponse({
      config: {
        configPath: 'C:/tmp/.dsh/ssh/hosts.yaml',
        source: 'C:/tmp/.dsh/ssh/hosts.yaml',
        format: 'yaml',
        defaultHost: 'nas',
        hosts: [
          { alias: 'nas', host: '192.168.1.10', port: 22, user: 'root', tags: ['nas'], keyPath: '~/.ssh/id_ed25519', note: '' },
          { alias: 'web', host: '10.0.0.2', port: 2222, user: 'deploy', tags: ['prod'], note: '' },
        ],
      },
    })
  }
  if (target.includes('/fingerprints')) {
    return jsonResponse({
      policy: 'tofu',
      hosts: [{ alias: 'nas', host: '192.168.1.10', port: 22, algo: 'ssh-ed25519', fingerprint: 'SHA256:AAAABBBBCCCCDDDDEEEEFFFF', trustedAt: '2026-12-12T10:00:00.000Z' }],
    })
  }
  if (target.includes('/audit')) {
    return jsonResponse({
      entries: [{ timestamp: '2026-12-12T10:00:00.000Z', host: 'nas', command: 'docker compose restart', verdict: { level: 'confirm', reason: 'compose restart' }, approval: 'approved', toolName: 'ssh_docker' }],
    })
  }
  if (target.includes('/fleet')) {
    return jsonResponse({
      selected: 'nas',
      hosts: [
        { alias: 'nas', label: 'NAS', user: 'root', host: '192.168.1.10', port: 22, tags: ['nas'], selected: true, online: true, source: 'live', os: 'Debian 12', cpu: 23.4, memory: { usedPct: 41 }, diskPct: 61.2, docker: { running: 11, total: 12 }, fingerprint: 'SHA256:AAAABBBBCCCCDDDD' },
        { alias: 'web', label: 'web-prod', user: 'deploy', host: '10.0.0.2', port: 2222, tags: ['prod'], selected: false, online: false, source: 'cache', os: 'Ubuntu 24.04', memory: { usedPct: 12 }, diskPct: 34.5, docker: { running: 0, total: 0 } },
      ],
    })
  }
  if (target.includes('/history')) {
    return jsonResponse({ entries: [{ id: 'log_a', host: 'nas', command: 'docker compose restart', exit_code: 0, duration_ms: 1234, timestamp: '2026-12-12T10:00:00.000Z' }] })
  }
  if (target.includes('/snapshot')) return jsonResponse({ snapshot: { alias: 'nas', source: 'cached', online: false, cpu: 12 } })
  return jsonResponse(fleet)
}

const secondRegistrations = []
new Function('window', 'document', 'fetch', 'sessionStorage', 'require', source)(
  globalThis.window,
  globalThis.document,
  configuredFetch,
  globalThis.window.sessionStorage,
  request,
)
// The host layout service is what a panel close goes through: `null` means
// the Conversation, so record every selection instead of faking a DOM.
const layoutCalls = []
const configuredMod = globalThis.__loaded.factory(request)
configuredMod.apply({
  slots: {
    inject(name, callback) { callback() },
    register(options, component) {
      secondRegistrations.push({ options, component })
      return () => {}
    },
  },
  layout: {
    selectPanel(panelId) { layoutCalls.push(panelId) },
  },
})
const configuredPage = secondRegistrations.find((entry) => entry.options.name === 'main')
const configuredTree = await (async () => { resetHooks(); return renderToTree(configuredPage.component, {}) })()
const configuredText = textOf(configuredTree)
check('configured page renders the host configuration section', configuredText.includes('主机配置'), configuredText.slice(0, 120))
check('configured page lists every configured host', configuredText.includes('nas') && configuredText.includes('web'), configuredText.slice(0, 200))
check('configured page marks the default host', configuredText.includes('默认'), configuredText.slice(0, 200))
check('configured page shows the backup hint', configuredText.includes('.bak'), configuredText.slice(0, 200))
check('configured page repeats the agent tool hint', /ssh_docker/.test(configuredText), configuredText.slice(0, 200))
check('configured page labels the auth column', configuredText.includes('认证'), configuredText.slice(0, 240))
check('configured page badges a key-only host', configuredText.includes('私钥'), configuredText.slice(0, 240))
check('configured page shows the host key panel', configuredText.includes('主机密钥') && configuredText.includes('SHA256:AAAABBBBCCCCD'), configuredText.slice(0, 240))
check('configured page offers forgetting a key', configuredText.includes('遗忘密钥'), configuredText.slice(0, 240))
check('configured page lists recent mutations', configuredText.includes('最近变更') && configuredText.includes('docker compose restart'), configuredText.slice(0, 240))
check('configured page lists recent commands', configuredText.includes('最近命令') && configuredText.includes('1234ms'), configuredText.slice(0, 240))
// Screen readers need a live region: the page otherwise updates silently.
const liveRegion = findNode(configuredTree, (node) => node.props?.['aria-live'] === 'polite')
check('configured page announces status through a live region', liveRegion !== undefined && textOf(liveRegion) !== '', textOf(liveRegion ?? {}).slice(0, 120))
check('the chosen view is remembered for the session', storageWrites.some(([key]) => key === 'dsh-ssh:view'), JSON.stringify(storageWrites.slice(0, 6)))
check('small fleets keep the plain chip row', findNode(configuredTree, (node) => node.props?.className === 'dsh-ssh-search') === undefined)

// Closing hands `null` to the host layout: that selects the Conversation
// panel without touching the current Session.
const closeButton = findNode(configuredTree, (node) => node.tag === 'button' && textOf(node).trim() === '关闭')
check('configured page renders the close control', closeButton !== undefined, configuredText.slice(0, 160))
closeButton?.props?.onClick?.()
check('close control returns to the conversation', layoutCalls.length === 1 && layoutCalls[0] === null, JSON.stringify(layoutCalls))

// A layout service the host rebuilt under the plugin: the cached controller
// throws once, so the close control must drop the cache and retry instead of
// dying silently.
const retryCalls = []
const retryRegistrations = []
new Function('window', 'document', 'fetch', 'sessionStorage', 'require', source)(
  globalThis.window,
  globalThis.document,
  configuredFetch,
  globalThis.window.sessionStorage,
  request,
)
const retryMod = globalThis.__loaded.factory(request)
retryMod.apply({
  slots: {
    inject(name, callback) { callback() },
    register(options, component) { retryRegistrations.push({ options, component }); return () => {} },
  },
  layout: {
    selectPanel(panelId) {
      retryCalls.push(panelId)
      if (retryCalls.length === 1) throw new Error('layout service replaced')
    },
  },
})
const retryPage = retryRegistrations.find((entry) => entry.options.name === 'main')
const retryTree = await (async () => { resetHooks(); return renderToTree(retryPage.component, {}) })()
const retryClose = findNode(retryTree, (node) => node.tag === 'button' && textOf(node).trim() === '关闭')
const quietWarn = console.warn
console.warn = () => {}
let retryThrew = false
try { retryClose?.props?.onClick?.() } catch { retryThrew = true }
console.warn = quietWarn
check('close control recovers from a stale layout service',
  retryThrew === false && retryCalls.length === 2 && retryCalls.every((panelId) => panelId === null),
  JSON.stringify(retryCalls))

// ------------------------------------------------------------- large fleets
const manyHosts = Array.from({ length: 8 }, (_, index) => ({
  alias: `h${index}`, label: `Host ${index}`, host: `10.0.0.${index}`, port: 22, user: 'root',
  tags: [], selected: index === 0, online: false, state: 'cached', note: '',
}))
const manyFetch = async (url) => {
  const target = String(url)
  if (target.includes('/state')) {
    return jsonResponse({ hosts: manyHosts, selected: 'h0', configured: true, configPath: fleet.configPath, intervalMs: 8000, live: [] })
  }
  return configuredFetch(url)
}
const manyRegistrations = []
new Function('window', 'document', 'fetch', 'sessionStorage', 'require', source)(
  globalThis.window,
  globalThis.document,
  manyFetch,
  globalThis.window.sessionStorage,
  request,
)
const manyMod = globalThis.__loaded.factory(request)
manyMod.apply({
  slots: {
    inject(name, callback) { callback() },
    register(options, component) { manyRegistrations.push({ options, component }); return () => {} },
  },
})
const manyPage = manyRegistrations.find((entry) => entry.options.name === 'main')
resetHooks()
const manyTree = await renderToTree(manyPage.component, {})
// Only the host switcher's chips carry an address line; the quick-command
// chips reuse the class name and must not be counted.
const countChips = (node) => {
  if (node === null || node === undefined || typeof node !== 'object') return 0
  const className = String(node.props?.className ?? '')
  const isHostChip = node.tag === 'button'
    && className.startsWith('dsh-ssh-host-chip')
    && findNode(node, (child) => child.props?.className === 'dsh-ssh-chip-addr') !== undefined
  const self = isHostChip ? 1 : 0
  return self + (node.children ?? []).reduce((sum, child) => sum + countChips(child), 0)
}
check('large fleets grow a host search box', findNode(manyTree, (node) => node.props?.className === 'dsh-ssh-search') !== undefined)
check('large fleets collapse to six chips', countChips(manyTree) === 6, String(countChips(manyTree)))
const expandButton = findNode(manyTree, (node) => node.tag === 'button' && textOf(node).startsWith('显示全部'))
expandButton?.props?.onClick?.()
beginRender()
const expandedTree = manyPage.component({})
check('the collapse toggle reveals every host', countChips(expandedTree) === 8, String(countChips(expandedTree)))

// --------------------------------------------------------------- fleet view
globalThis.__forceOverview = true
const fleetRegistrations = []
new Function('window', 'document', 'fetch', 'sessionStorage', 'require', source)(
  globalThis.window,
  globalThis.document,
  configuredFetch,
  globalThis.window.sessionStorage,
  request,
)
const fleetMod = globalThis.__loaded.factory(request)
fleetMod.apply({
  slots: {
    inject(name, callback) { callback() },
    register(options, component) {
      fleetRegistrations.push({ options, component })
      return () => {}
    },
  },
})
const fleetPage = fleetRegistrations.find((entry) => entry.options.name === 'main')
resetHooks()
const fleetTree = await renderToTree(fleetPage.component, {})
const fleetText = textOf(fleetTree)
globalThis.__forceOverview = false
check('overview renders the fleet wall', fleetText.includes('舰队总览'), fleetText.slice(0, 240))
check('overview lists one card per host', fleetText.includes('NAS') && fleetText.includes('web-prod'), fleetText.slice(0, 240))
check('overview shows cached hosts without waking them', fleetText.includes('离线卡片读本地画像缓存'), fleetText.slice(0, 240))
check('overview renders per-host metrics', fleetText.includes('23%') && fleetText.includes('41%'), fleetText.slice(0, 240))

// ------------------------------------------------------------ english copy
fleetMod.apply({
  slots: {
    inject(name, callback) { callback() },
    register(options, component) {
      fleetRegistrations.push({ options, component })
      return () => {}
    },
  },
  locale: { getLocale: () => ({ id: 'en' }), subscribe: () => () => {} },
})
const enPage = fleetRegistrations.filter((entry) => entry.options.name === 'main').at(-1)
resetHooks()
const enTree = await renderToTree(enPage.component, {})
const enText = textOf(enTree)
check('english locale swaps the console title', enText.includes('SSH console') && !enText.includes('SSH 控制台'), enText.slice(0, 200))
check('english locale swaps section copy', enText.includes('Host config') && enText.includes('Containers') && enText.includes('Quick commands'), enText.slice(0, 240))
check('english locale keeps command literals intact', enText.includes('docker ps') && enText.includes('uname -a'), enText.slice(0, 240))
const cjkLeft = [...new Set(enText.match(/[\u4e00-\u9fff][^\n]{0,30}/g) ?? [])]
check('english locale leaves no hard-coded Chinese chrome', cjkLeft.every((item) => item.startsWith('Docker 宿主机')), JSON.stringify(cjkLeft.slice(0, 8)))

// ------------------------------------------- dismissing the footer strip
resetHooks()
const stripEntry = fleetRegistrations.find((entry) => entry.options.name === 'sidebar.footer.action')
const stripTree = await renderToTree(stripEntry.component, { size: 16, active: true, wide: true })
const dismiss = findNode(stripTree, (node) => node.tag === 'button' && String(node.props?.className ?? '').includes('dsh-ssh-strip-close'))
check('footer strip offers a dismiss control', dismiss !== undefined, textOf(stripTree).slice(0, 80))
dismiss?.props?.onClick?.({ stopPropagation() {} })
resetHooks()
const hiddenTree = await renderToTree(stripEntry.component, { size: 16, active: true, wide: true })
check('dismissing the footer strip empties the slot', hiddenTree === null, String(hiddenTree))

// The dismissal is a preference, not a page-load state: it must reach the API.
const uiCalls = fetchCalls.filter((call) => call.url.endsWith('/ui'))
check('dismissing writes the preference to the API',
  uiCalls.some((call) => call.init?.method === 'POST' && String(call.init.body).includes('"statusBar":false')),
  JSON.stringify(uiCalls.map((call) => call.init?.method)))

// The console carries the switch that brings the card back.
resetHooks()
const pageAfterDismiss = await renderToTree(fleetRegistrations.filter((entry) => entry.options.name === 'main').at(-1).component, {})
const stripSwitch = findNode(pageAfterDismiss, (node) => node.tag === 'input' && String(node.props?.className ?? '').includes('dsh-ssh-switch-input'))
check('console offers a persistent strip switch', stripSwitch !== undefined && stripSwitch.props.checked === false, JSON.stringify(stripSwitch?.props))
stripSwitch?.props?.onChange?.({ target: { checked: true } })
resetHooks()
const restoredTree = await renderToTree(stripEntry.component, { size: 16, active: true, wide: true })
check('the console switch brings the strip back', restoredTree !== null && textOf(restoredTree).includes('CPU'), textOf(restoredTree).slice(0, 80))

console.log('')
console.log(fail === 0 ? `${pass}/${pass + fail} client checks passed` : `${pass}/${pass + fail} checks passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
