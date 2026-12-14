#!/usr/bin/env node
/**
 * The `/ui` preference endpoint: the footer strip's switch round-trips through
 * `ui.json`, and `/state` carries the same value so the console page and the
 * footer widget cannot disagree. Runs against a throwaway `$DSH_HOME`.
 */

import { mkdtemp, readFile, rm as removeDir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { registerApi } = await import('../src/api.js')
const { HostStore } = await import('../src/hosts.js')

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; console.log(`PASS  ${name}`) }
  else { fail += 1; console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`) }
}

const home = await mkdtemp(join(tmpdir(), 'dsh-ssh-api-ui-'))
const store = new HostStore({ homeDir: home })

/** Capture the prefix route so the handlers can be driven directly. */
let route
const dispose = registerApi({
  webServer: { register(registered) { route = registered; return () => { route = undefined } } },
  store,
  pool: { stats: () => [], hasLive: () => false },
  telemetry: { cached: () => undefined },
  profiler: {},
  logger: { warn() {}, readAudit: async () => ({ entries: [] }), recentHistory: async () => ({ entries: [] }) },
  intervalMs: 8000,
})
check('registerApi exposes one prefix route', route?.kind === 'prefix' && route.path === '/ssh/api', route?.path)

/**
 * Drive the handler like the web server would.
 * @param {string} method - HTTP verb.
 * @param {string} path - path below the prefix.
 * @param {unknown} [body] - JSON body.
 * @returns {Promise<{status: number, body: any}>} response.
 */
async function call(method, path, body) {
  const response = { status: 0, text: '' }
  const res = {
    writeHead(status) { response.status = status; return res },
    end(text) { response.text = text },
  }
  const req = {
    method,
    url: path,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
  await route.handler(req, res)
  return { status: response.status, body: response.text === '' ? undefined : JSON.parse(response.text) }
}

const initial = await call('GET', '/ssh/api/state')
check('state carries the display preferences', initial.body?.ui?.statusBar === true, initial.body?.ui)

const hidden = await call('POST', '/ssh/api/ui', { statusBar: false })
check('POST /ui stores the preference', hidden.status === 200 && hidden.body?.ui?.statusBar === false, hidden.body)
check('the preference lands in ui.json', JSON.parse(await readFile(join(home, 'ssh', 'ui.json'), 'utf8')).statusBar === false)

const read = await call('GET', '/ssh/api/ui')
check('GET /ui returns the stored preference', read.status === 200 && read.body?.ui?.statusBar === false, read.body)
check('state reflects the stored preference', (await call('GET', '/ssh/api/state')).body?.ui?.statusBar === false)

const bad = await call('POST', '/ssh/api/ui', { statusBar: 'hidden' })
check('POST /ui rejects a non-boolean', bad.status === 400 && typeof bad.body?.error === 'string', bad.body)
check('a rejected write leaves the preference alone', (await call('GET', '/ssh/api/ui')).body?.ui?.statusBar === false)

const shown = await call('POST', '/ssh/api/ui', { statusBar: true })
check('POST /ui can show the strip again', shown.body?.ui?.statusBar === true, shown.body)

dispose()
check('the disposer drops the route', route === undefined)

await removeDir(home, { recursive: true, force: true })
console.log('')
console.log(`${pass}/${pass + fail} api preference checks passed`)
process.exitCode = fail === 0 ? 0 : 1
