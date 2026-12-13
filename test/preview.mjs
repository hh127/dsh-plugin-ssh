/**
 * Static preview renderer for the console page.
 *
 * The browser half needs the DSH per-process launch token, so this script
 * emulates the module loader + React runtime, renders the page with a fake
 * fleet, and writes `test/preview.html` — a self-contained page that can be
 * screenshotted (headless Edge/Chrome) to review the visual design.
 */

import { readFile, writeFile } from 'node:fs/promises'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

let hookCursor = 0
let forceOpenArmed = false
const hookValues = []
let pendingEffects = []

const React = {
  createElement(tag, props, ...children) {
    return { tag, props: props ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) }
  },
  useState(initial) {
    const index = hookCursor++
    if (OVERVIEW && initial === 'detail') {
      return ['overview', (next) => { globalThis.__view = next }]
    }
    if (forceOpenArmed && index === 0) {
      hookValues[0] = true
      return [true, (next) => { hookValues[0] = next }]
    }
    if (!(index in hookValues)) hookValues[index] = initial
    return [hookValues[index], (next) => { hookValues[index] = next }]
  },
  useEffect(effect) { pendingEffects.push(effect) },
  useMemo(factory) { return factory() },
  useRef(value) { return { current: value } },
  useCallback(fn) { return fn },
}

globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}

const jsonResponse = (body) => ({ ok: true, text: async () => JSON.stringify(body) })
const EMPTY = process.argv.includes('--empty')
const NO_POP = process.argv.includes('--no-pop')
const OVERVIEW = process.argv.includes('--overview')
const EN = process.argv.includes('--en')
const fleet = {
  hosts: EMPTY
    ? []
    : [
        { alias: 'nas', label: 'NAS', host: '192.168.1.10', port: 22, user: 'root', tags: ['nas', 'storage'], selected: true, online: true, state: 'online', note: 'Docker 宿主机' },
        { alias: 'web', label: 'web-prod', host: '10.0.0.2', port: 2222, user: 'deploy', tags: ['prod'], selected: false, online: false, state: 'cached', note: '' },
        { alias: 'edge', label: 'edge-box', host: '172.16.0.9', port: 22, user: 'ops', tags: ['edge'], selected: false, online: false, state: 'unknown', note: '' },
      ],
  selected: EMPTY ? null : 'nas',
  configured: !EMPTY,
  configPath: 'C:/Users/me/.dsh/ssh/hosts.yaml',
  intervalMs: 8000,
  live: [],
}

// `--many` grows the fixture past the chip-collapse threshold, so the search
// box and the "show all" toggle can be reviewed without editing the fixture.
const MANY = process.argv.includes('--many')
if (MANY && !EMPTY) {
  for (let index = fleet.hosts.length; index < 10; index += 1) {
    fleet.hosts.push({ alias: `node${index}`, label: `node-${index}`, host: `10.0.1.${index}`, port: 22, user: 'ops', tags: ['fleet'], selected: false, online: false, state: 'cached', note: '' })
  }
}
const snapshot = {
  alias: 'nas', source: 'live', online: true, at: '2026-12-12T19:12:04.000Z',
  cpu: 23.4, memory: { totalMb: 16_384, usedMb: 6_712, usedPct: 41 },
  load: [0.42, 0.31, 0.28], uptimeSeconds: 61 * 86_400 + 7 * 3_600,
  os: { pretty: 'Debian GNU/Linux 12 (bookworm)', kernel: '6.1.0-18-amd64' },
  mounts: [
    { mount: '/', usedPct: 61.2, availableGb: 121, sizeGb: 320 },
    { mount: '/mnt/data', usedPct: 88.4, availableGb: 142, sizeGb: 1_200 },
    { mount: '/mnt/backup', usedPct: 24.1, availableGb: 730, sizeGb: 1_000 },
  ],
  docker: { running: 11, total: 12, exited: [{ name: 'immich-machine-learning', exitCode: 137 }] },
  series: Array.from({ length: 60 }, (_, index) => ({
    at: new Date(Date.UTC(2026, 11, 12, 19, index)).toISOString(),
    cpu: 18 + Math.round(Math.sin(index / 3.4) * 7) + (index % 5),
    mem: 38 + Math.round(Math.sin(index / 5.1) * 4) + (index % 3),
  })),
}
const fetchStub = async (url) => {
  const target = String(url)
  if (target.includes('/fingerprints')) {
    return jsonResponse({
      policy: 'tofu',
      hosts: EMPTY
        ? []
        : [{ alias: 'nas', host: '192.168.1.10', port: 22, algo: 'ssh-ed25519', fingerprint: 'SHA256:q7Zk3WmR9cT2pLxB5nVdYfHs1aGjKe8uNwQr4XiMv6E', trustedAt: '2026-11-30T08:12:41.000Z' }],
    })
  }
  if (target.includes('/audit')) {
    return jsonResponse({
      entries: EMPTY
        ? []
        : [
            { timestamp: '2026-12-12T19:08:12.000Z', host: 'nas', command: 'docker compose -f /opt/stacks/immich/compose.yml pull', verdict: { level: 'confirm', reason: 'compose pull' }, approval: 'approved', toolName: 'ssh_docker' },
            { timestamp: '2026-12-12T18:41:55.000Z', host: 'nas', command: 'systemctl restart nginx', verdict: { level: 'confirm', reason: 'systemctl restart' }, approval: 'approved', toolName: 'ssh_exec' },
            { timestamp: '2026-12-12T17:03:09.000Z', host: 'web', command: 'rm -rf /var/log/app/*.gz', verdict: { level: 'deny', reason: 'recursive delete' }, approval: 'blocked', toolName: 'ssh_exec' },
          ],
    })
  }
  if (target.includes('/snapshot')) return jsonResponse({ snapshot })
  if (target.includes('/docker')) {
    const body = JSON.parse(globalThis.__lastBody ?? '{}')
    if (body.op === 'logs') return jsonResponse({ text: '[nas] nginx 2026/12/12 19:12:03 "GET /health HTTP/1.1" 200 2ms', logId: 'log_preview', totalLines: 100 })
    if (body.op === 'restart' || body.op === 'stop') return jsonResponse({ ok: true, exitCode: 0, output: body.container })
    return jsonResponse({
      containers: EMPTY
        ? []
        : [
            { Names: 'immich-server', State: 'running', Ports: '0.0.0.0:2283->2283/tcp', Image: 'ghcr.io/immich-app/immich-server:v1.119' },
            { Names: 'immich-machine-learning', State: 'exited', Ports: '', Image: 'ghcr.io/immich-app/immich-machine-learning:v1.119' },
            { Names: 'nginx', State: 'running', Ports: '0.0.0.0:80->80/tcp, :::80->80/tcp', Image: 'nginx:1.27-alpine' },
          ],
    })
  }
  if (target.includes('/files')) {
    const body = JSON.parse(globalThis.__lastBody ?? '{}')
    if (body.op === 'read') return jsonResponse({ path: body.path, lines: ['server {', '  listen 80;', '  location /health { return 200; }', '}'], totalLines: 4, truncated: false, size: 68 })
    return jsonResponse({
      path: body.path ?? '/etc',
      entries: [
        { name: 'nginx', type: 'dir', size: 4096, modified: '' },
        { name: 'hosts', type: 'file', size: 312, modified: '' },
        { name: 'fstab', type: 'file', size: 771, modified: '' },
      ],
    })
  }
  if (target.includes('/exec')) return jsonResponse({ exitCode: 0, runtimeMs: 42, output: 'Linux nas 6.1.0-18-amd64 #1 SMP PREEMPT_DYNAMIC Debian 6.1.76-1 x86_64 GNU/Linux' })
  if (target.includes('/batch')) return jsonResponse({ action: 'refresh', results: [] })
  if (target.includes('/fleet')) {
    return jsonResponse({
      selected: 'nas',
      hosts: EMPTY
        ? []
        : [
            { alias: 'nas', label: 'NAS', user: 'root', host: '192.168.1.10', port: 22, tags: ['nas', 'storage'], selected: true, online: true, source: 'live', os: 'Debian GNU/Linux 12 (bookworm)', cpu: 23.4, memory: { usedPct: 41 }, diskPct: 61.2, docker: { running: 11, total: 12 }, fingerprint: 'SHA256:q7Zk3WmR9cT2pLxB5nVdYfHs1aGjKe8uNwQr4XiMv6E', at: '2026-12-12T19:12:04.000Z' },
            { alias: 'web', label: 'web-prod', user: 'deploy', host: '10.0.0.2', port: 2222, tags: ['prod'], selected: false, online: false, source: 'cache', os: 'Ubuntu 24.04 LTS', cpu: undefined, memory: { usedPct: 12 }, diskPct: 34.5, docker: { running: 0, total: 0 }, fingerprint: undefined, at: '2026-12-11T08:00:00.000Z' },
            { alias: 'edge', label: 'edge-box', user: 'ops', host: '172.16.0.9', port: 22, tags: ['edge'], selected: false, online: false, source: 'cache', os: 'Alpine Linux 3.20', memory: { usedPct: 66 }, diskPct: 88.1, docker: { running: 4, total: 4 }, at: '2026-12-10T21:00:00.000Z' },
          ],
    })
  }
  if (target.includes('/history')) {
    return jsonResponse({
      entries: EMPTY
        ? []
        : [
            { id: 'log_preview_3', host: 'nas', command: 'docker compose -f /opt/stacks/immich/compose.yml pull', exit_code: 0, duration_ms: 18420, timestamp: '2026-12-12T19:08:12.000Z' },
            { id: 'log_preview_2', host: 'nas', command: 'systemctl restart nginx', exit_code: 0, duration_ms: 1203, timestamp: '2026-12-12T18:41:55.000Z' },
            { id: 'log_preview_1', host: 'nas', command: 'df -h; free -m; uptime', exit_code: 0, duration_ms: 87, timestamp: '2026-12-12T17:22:40.000Z' },
            { id: 'log_preview_0', host: 'nas', command: 'journalctl -u immich -n 50 --no-pager | tail -c 2000', exit_code: 1, duration_ms: 640, timestamp: '2026-12-12T15:02:11.000Z' },
          ],
    })
  }
  if (target.includes('/config')) {
    return jsonResponse({
      config: {
        configPath: 'C:/Users/me/.dsh/ssh/hosts.yaml',
        source: 'C:/Users/me/.dsh/ssh/hosts.yaml',
        format: 'yaml',
        defaultHost: 'nas',
        hosts: fleet.hosts.map((row) => ({ ...row })),
      },
    })
  }
  return jsonResponse(fleet)
}

const styleSink = []
const documentStub = {
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() {},
  createElement() { return { id: '', textContent: '' } },
  head: { appendChild(node) { styleSink.push(node) } },
  getElementById() { return null },
}
globalThis.window = {
  sessionStorage: { getItem: () => '1', setItem() {} },
  addEventListener() {},
  removeEventListener() {},
  __ModuleLoader__: {
    load(spec) { globalThis.__loaded = { id: spec.id, factory: spec.factory } },
  },
}
globalThis.document = documentStub

new Function('window', 'document', 'fetch', 'sessionStorage', 'require', source)(
  globalThis.window, documentStub, fetchStub, globalThis.window.sessionStorage, () => React,
)
const module = globalThis.__loaded.factory(() => React)

const registrations = []
module.apply({
  slots: {
    inject(name, callback) { callback() },
    register(options, component) { registrations.push({ options, component }); return () => {} },
  },
  locale: { getLocale: () => ({ id: EN ? 'en' : 'zh-CN' }), subscribe: () => () => {} },
})
const css = styleSink[0]?.textContent ?? ''

async function renderToTree(component, props, forceOpen = false) {
  let tree
  for (let pass = 0; pass < 6; pass += 1) {
    hookCursor = 0
    pendingEffects = []
    tree = component(props)
    if (pendingEffects.length === 0) break
    for (const effect of pendingEffects) effect()
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  if (forceOpen) {
    hookCursor = 0
    pendingEffects = []
    forceOpenArmed = true
    tree = component(props)
    forceOpenArmed = false
    for (const effect of pendingEffects) effect()
    await new Promise((resolve) => setTimeout(resolve, 30))
    for (let pass = 0; pass < 4; pass += 1) {
      hookCursor = 0
      pendingEffects = []
      tree = component(props)
      if (pendingEffects.length === 0) break
      for (const effect of pendingEffects) effect()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  return tree
}

const escapeHtml = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const styleToCss = (style) => Object.entries(style).map(([key, value]) => `${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}:${value}`).join(';')
const VOID = new Set(['input', 'img', 'br', 'hr', 'meta', 'link'])
function toHtml(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node)
  if (Array.isArray(node)) return node.map(toHtml).join('')
  const { tag, props = {}, children = [] } = node
  const attrs = []
  for (const [key, value] of Object.entries(props)) {
    if (key === 'children' || value === undefined || value === null || value === false) continue
    if (key === 'style') { attrs.push(`style="${escapeHtml(styleToCss(value))}"`); continue }
    if (key === 'className') { attrs.push(`class="${escapeHtml(value)}"`); continue }
    if (key.startsWith('on')) continue
    attrs.push(`${key}="${escapeHtml(value === true ? '' : value)}"`)
  }
  const open = `<${tag}${attrs.length > 0 ? ` ${attrs.join(' ')}` : ''}>`
  if (VOID.has(tag)) return open
  return `${open}${children.map(toHtml).join('')}</${tag}>`
}

const page = registrations.find((entry) => entry.options.name === 'main')
const strip = registrations.find((entry) => entry.options.name === 'sidebar.footer.action')
const overlay = registrations.find((entry) => entry.options.name === 'shell.overlay')
const pageTree = await renderToTree(page.component, {})
hookCursor = 0
hookValues.length = 0
const stripTree = await renderToTree(strip.component, { wide: true })
hookCursor = 0
hookValues.length = 0
const popTree = EMPTY || NO_POP ? null : await renderToTree(overlay.component, {}, true)

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>dsh-plugin-ssh preview</title>
<style>
  html,body{margin:0;height:100%;background:#161616;color:#ededed;font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans SC",sans-serif}
  body{display:flex;align-items:stretch}
  .rail{width:280px;flex:none;background:#1b1b1b;border-right:1px solid rgba(127,127,127,.18);display:flex;flex-direction:column;padding:10px;gap:6px}
  .rail-title{font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:#6f6f6f;padding:6px 8px}
  .rail-filler{flex:1}
  .rail-foot{border-top:1px solid rgba(127,127,127,.18);padding-top:8px;display:flex;flex-direction:column;gap:4px}
  .rail-row{display:flex;align-items:center;gap:8px;padding:7px 8px;border-radius:9px;color:#9a9a9a;font-size:12px}
  .frame{flex:1;min-width:0;background:#111;display:flex;flex-direction:column}
  .frame-top{height:44px;border-bottom:1px solid rgba(127,127,127,.14);display:flex;align-items:center;padding:0 18px;color:#8b8b8b;font-size:12px}
  .stage{flex:1;min-height:0;background:#161616}
  ${css}
</style></head>
<body>
  <aside class="rail">
    <div class="rail-title">Sessions</div>
    <div class="rail-row"># deploy checklist</div>
    <div class="rail-row"># nginx tuning</div>
    <div class="rail-filler"></div>
    <div class="rail-foot">
      ${toHtml(stripTree)}
      <div class="rail-row">⚙ Settings</div>
    </div>
  </aside>
  <div class="frame">
    <div class="frame-top">NAS · ssh-console</div>
    <div class="stage">${toHtml(pageTree)}${toHtml(popTree)}</div>
  </div>
</body></html>`

const outName = EN ? './preview-en.html' : EMPTY ? './preview-empty.html' : NO_POP ? './preview.html' : './preview-pop.html'
await writeFile(new URL(outName, import.meta.url), html, 'utf8')

if (EN) {
  const textOf = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    return [textOf(node.children), textOf(node.props?.children)].join('')
  }
  const visible = textOf(pageTree)
  const cjk = [...new Set(visible.match(/[\u4e00-\u9fff][^\n]{0,40}/g) ?? [])]
  console.log('en visible cjk leftovers:', cjk.length, cjk.slice(0, 20))
}
console.log(`wrote test/${outName.slice(2)} (${html.length} bytes)`)
