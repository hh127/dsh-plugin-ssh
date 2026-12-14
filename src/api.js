/**
 * The JSON API the sidebar widget talks to.
 *
 * One prefix route on the web server (`/ssh/api`, configurable) instead of a
 * WebSocket: a status card that polls every few seconds needs no push channel,
 * and a plain GET/POST surface cannot leak a half-open connection after a HMR
 * reload. Every response is JSON; nothing here touches credentials.
 * @module dsh-plugin-ssh/src/api
 */

import { classify } from './guard.js'
import { redactValue } from './redact.js'
import { ConfigError } from './util.js'

/** Largest request body accepted, in bytes. */
const BODY_LIMIT = 64 * 1024

/** Docker container names the console may act on. */
const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {number} status - HTTP status.
 * @param {unknown} value - JSON-serializable body.
 * @returns {void}
 */
function sendJson(res, status, value) {
  const body = JSON.stringify(redactValue(value))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * Read a JSON request body.
 * @param {import('node:http').IncomingMessage} req - request.
 * @returns {Promise<Record<string, unknown>>} parsed body (`{}` when empty).
 */
async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > BODY_LIMIT) throw new Error('request body too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  const parsed = JSON.parse(text)
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
}

/**
 * Shape one host row for the widget.
 * @param {object} host - configured host.
 * @param {{pool: import('./pool.js').SshPool, store: import('./hosts.js').HostStore, knownHosts?: import('./known-hosts.js').KnownHosts}} services - wired services.
 * @param {string | undefined} selected - selected alias.
 * @returns {Promise<object>} UI row.
 */
async function hostRow(host, services, selected) {
  const profile = await services.store.readProfile(host.alias)
  const online = services.pool.hasLive(host.alias)
  const known = services.knownHosts?.lookup(host.alias)
  return {
    alias: host.alias,
    label: host.label,
    user: host.user,
    host: host.host,
    port: host.port,
    tags: host.tags,
    selected: host.alias === selected,
    online,
    state: online ? 'online' : profile === undefined ? 'unknown' : 'cached',
    profiledAt: profile?.updatedAt,
    note: profile?.notes ?? host.note,
    hostKeyPolicy: host.hostKeyPolicy ?? services.knownHosts?.policy,
    fingerprint: known?.fingerprint,
    keyAlgo: known?.algo,
    trustedAt: known?.addedAt,
  }
}

/**
 * Apply one configuration mutation coming from the console form.
 * @param {{store: import('./hosts.js').HostStore, pool: import('./pool.js').SshPool, telemetry: import('./telemetry.js').Telemetry}} options - wired services.
 * @param {Record<string, unknown>} body - request body.
 * @returns {Promise<{status: number, body: object}>} response to send.
 */
async function configAction(options, body) {
  const action = typeof body.action === 'string' ? body.action : 'save'
  const expectStamp = typeof body.stamp === 'string' && body.stamp !== '' ? body.stamp : undefined
  try {
    if (action === 'save') {
      const form = body.host !== null && typeof body.host === 'object' && !Array.isArray(body.host) ? body.host : {}
      const originalAlias = typeof body.originalAlias === 'string' && body.originalAlias.trim() !== ''
        ? body.originalAlias.trim()
        : undefined
      const row = await options.store.upsertHost(form, originalAlias, { expectStamp })
      if (originalAlias !== undefined && originalAlias !== row.alias) {
        await options.pool.close(originalAlias)
        options.telemetry.forget(originalAlias)
      }
      // A changed endpoint or credential must not keep the previous connection.
      await options.pool.close(row.alias)
      return { status: 200, body: { ok: true, alias: row.alias, config: await options.store.describe() } }
    }
    if (action === 'delete') {
      const alias = typeof body.alias === 'string' ? body.alias.trim() : ''
      if (alias === '') return { status: 400, body: { error: '删除主机需要 alias' } }
      const removed = await options.store.removeHost(alias, { expectStamp })
      await options.pool.close(alias)
      options.telemetry.forget(alias)
      return { status: 200, body: { ok: true, selected: removed.selected, config: await options.store.describe() } }
    }
    if (action === 'default') {
      const alias = typeof body.alias === 'string' && body.alias.trim() !== '' ? body.alias.trim() : undefined
      await options.store.setDefaultHost(alias, { expectStamp })
      return { status: 200, body: { ok: true, config: await options.store.describe() } }
    }
    return { status: 400, body: { error: `unknown config action "${action}"` } }
  } catch (error) {
    if (error instanceof ConfigError) {
      // A stamp mismatch means another window saved first: hand the fresh
      // document back so the console can reload instead of retrying blindly.
      const conflicted = error.message.includes('已被其他窗口修改')
      return {
        status: conflicted ? 409 : 400,
        body: { error: error.message, conflict: conflicted || undefined, config: conflicted ? await options.store.describe() : undefined },
      }
    }
    throw error
  }
}

/**
 * Register the API route.
 * @param {{webServer: any, store: import('./hosts.js').HostStore, pool: import('./pool.js').SshPool, telemetry: import('./telemetry.js').Telemetry, profiler: import('./profiler.js').Profiler, knownHosts?: import('./known-hosts.js').KnownHosts, jobs?: any, tunnels?: any, docker?: any, sftp?: any, logger: {warn: Function, readAudit: Function, recentHistory: Function}, prefix?: string, intervalMs?: number}} options - wired services.
 * @returns {() => void} disposer that unregisters the route.
 */
export function registerApi(options) {
  const prefix = (options.prefix ?? '/ssh/api').replace(/\/$/, '')
  const services = { store: options.store, pool: options.pool, knownHosts: options.knownHosts }
  const dispose = options.webServer.register({
    kind: 'prefix',
    path: prefix,
    handler: async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const route = url.pathname.slice(prefix.length).replace(/\/$/, '') || '/state'
        const host = url.searchParams.get('host') ?? undefined
        if (req.method === 'GET' || req.method === 'HEAD') {
          if (route === '/health') {
            sendJson(res, 200, { ok: true, plugin: 'dsh-plugin-ssh' })
            return
          }
          if (route === '/state') {
            const hosts = await options.store.list()
            const selected = await options.store.selected()
            const rows = []
            for (const row of hosts) rows.push(await hostRow(row, services, selected))
            sendJson(res, 200, {
              hosts: rows,
              selected,
              configured: hosts.length > 0,
              configPath: options.store.configPath,
              intervalMs: options.intervalMs ?? 8000,
              live: options.pool.stats(),
              // Console preferences: the console page renders them and the
              // footer strip reads the same file, so both stay in step.
              ui: await options.store.readUi(),
            })
            return
          }
          if (route === '/fleet') {
            const hosts = await options.store.list()
            const selected = await options.store.selected()
            const cards = []
            for (const host of hosts) {
              const row = await hostRow(host, services || { pool: options.pool, store: options.store }, selected)
              const profile = await options.store.readProfile(host.alias)
              const live = options.telemetry.cached?.(host.alias)
              const mounts = live?.mounts ?? profile?.disk?.mounts ?? []
              const root = mounts.find(mount => mount.mount === '/') ?? mounts[0]
              cards.push({
                alias: row.alias,
                label: row.label,
                user: row.user,
                host: row.host,
                port: row.port,
                tags: row.tags,
                selected: row.selected,
                online: row.online,
                source: row.online ? 'live' : profile === undefined ? 'unknown' : 'cache',
                os: live?.os?.pretty ?? profile?.os?.pretty,
                cpu: live?.cpu,
                memory: live?.memory ?? profile?.memory,
                diskPct: root?.usedPct,
                docker: live?.docker ?? profile?.docker,
                fingerprint: row.fingerprint,
                note: row.note,
                at: live?.at ?? profile?.updatedAt,
              })
            }
            sendJson(res, 200, { hosts: cards, selected })
            return
          }
          if (route === '/history') {
            const limit = Number(url.searchParams.get('limit') ?? 20)
            const query = url.searchParams.get('q') ?? undefined
            const entries = await options.logger.recentHistory({
              host,
              query,
              limit: Number.isFinite(limit) ? limit : 20,
            })
            sendJson(res, 200, { entries })
            return
          }
          if (route === '/fingerprints') {
            if (options.knownHosts === undefined) {
              sendJson(res, 200, { policy: 'off', hosts: [] })
              return
            }
            await options.knownHosts.load()
            sendJson(res, 200, { policy: options.knownHosts.policy, hosts: options.knownHosts.list() })
            return
          }
          if (route === '/config') {
            sendJson(res, 200, { config: await options.store.describe() })
            return
          }
          if (route === '/ui') {
            sendJson(res, 200, { ui: await options.store.readUi() })
            return
          }
          if (route === '/jobs') {
            if (options.jobs === undefined) {
              sendJson(res, 200, { jobs: [] })
              return
            }
            const jobs = await options.jobs.list({
              host,
              limit: Number(url.searchParams.get('limit') ?? 20),
            })
            sendJson(res, 200, { jobs })
            return
          }
          if (route === '/audit') {
            const entries = await options.logger.readAudit({
              day: url.searchParams.get('day') ?? undefined,
              limit: Number(url.searchParams.get('limit') ?? 100),
            })
            sendJson(res, 200, { entries })
            return
          }
          if (route === '/profile') {
            const alias = host ?? (await options.store.selected())
            if (alias === undefined) {
              sendJson(res, 200, { profile: undefined, stale: true })
              return
            }
            const cached = await options.store.readProfile(alias)
            sendJson(res, 200, { alias, profile: cached, stale: cached !== undefined && !options.pool.hasLive(alias) })
            return
          }
          if (route === '/snapshot') {
            const alias = host ?? (await options.store.selected())
            if (alias === undefined) {
              sendJson(res, 200, { snapshot: undefined, hosts: [] })
              return
            }
            const snapshot = await options.telemetry.snapshot(alias)
            const sync = url.searchParams.get('sync') === '1'
            if (snapshot.source === 'live' && sync) await options.telemetry.syncProfile(alias)
            sendJson(res, 200, { snapshot })
            return
          }
          sendJson(res, 404, { error: `unknown route ${route}` })
          return
        }
        if (req.method === 'POST') {
          const body = await readJson(req)
          if (route === '/config') {
            const result = await configAction(options, body)
            sendJson(res, result.status, result.body)
            return
          }
          if (route === '/jobs') {
            if (options.jobs === undefined) {
              sendJson(res, 400, { error: 'background jobs are not available' })
              return
            }
            const jobId = typeof body.job_id === 'string' ? body.job_id : undefined
            const action = typeof body.job_action === 'string' ? body.job_action : 'kill'
            if (jobId === undefined) {
              sendJson(res, 400, { error: 'job_id is required' })
              return
            }
            if (action === 'kill') {
              const killed = await options.jobs.kill(jobId)
              sendJson(res, 200, { ok: true, killed })
              return
            }
            if (action === 'remove') {
              await options.jobs.remove(jobId)
              sendJson(res, 200, { ok: true, removed: true })
              return
            }
            sendJson(res, 400, { error: `unknown job_action ${action}` })
            return
          }
          const alias = typeof body.host === 'string' && body.host !== '' ? body.host : host
          if (route === '/ui') {
            // Only a boolean is a preference; anything else is a typo we must
            // not persist as "hidden".
            if (typeof body.statusBar !== 'boolean') {
              sendJson(res, 400, { error: 'statusBar must be a boolean' })
              return
            }
            sendJson(res, 200, { ok: true, ui: await options.store.writeUi({ statusBar: body.statusBar }) })
            return
          }
          if (route === '/select') {
            if (alias === undefined) {
              sendJson(res, 400, { error: 'select needs a host' })
              return
            }
            await options.store.select(alias)
            sendJson(res, 200, { selected: alias })
            return
          }
          if (route === '/refresh') {
            const target = alias ?? (await options.store.selected())
            if (target === undefined) {
              sendJson(res, 400, { error: 'no host to refresh' })
              return
            }
            const scope = body.scope === 'telemetry' ? 'telemetry' : body.scope === 'light' ? 'light' : 'profile'
            if (scope === 'profile' || scope === 'light') {
              const { profile, ms } = await options.profiler.refresh(target, { scope: scope === 'light' ? 'light' : 'full' })
              sendJson(res, 200, { profile, ms })
              return
            }
            const snapshot = await options.telemetry.sample(target)
            await options.telemetry.syncProfile(target)
            sendJson(res, 200, { snapshot })
            return
          }
          if (route === '/disconnect') {
            if (alias === undefined) {
              sendJson(res, 400, { error: 'disconnect needs a host' })
              return
            }
            if (options.jobs !== undefined && options.jobs.runningHosts().includes(alias)) {
              sendJson(res, 409, { error: `host "${alias}" still runs a background job; kill it with /jobs first` })
              return
            }
            await options.tunnels?.closeAll(alias).catch(() => 0)
            const closed = await options.pool.close(alias)
            options.telemetry.forget(alias)
            sendJson(res, 200, { closed })
            return
          }
          if (route === '/trust' || route === '/forget-key') {
            if (options.knownHosts === undefined) {
              sendJson(res, 400, { error: 'host key verification is disabled (hostKeyPolicy: off)' })
              return
            }
            if (alias === undefined) {
              sendJson(res, 400, { error: 'trust needs a host' })
              return
            }
            if (route === '/forget-key') {
              const forgotten = await options.knownHosts.forget(alias)
              sendJson(res, 200, { forgotten })
              return
            }
            const host = await options.store.require(alias)
            const fingerprint = typeof body.fingerprint === 'string' && body.fingerprint !== ''
              ? body.fingerprint
              : undefined
            if (fingerprint === undefined) {
              sendJson(res, 400, { error: 'trust needs the fingerprint that was shown out of band' })
              return
            }
            const record = await options.knownHosts.trust({
              alias,
              host: host.host,
              port: host.port,
              algo: typeof body.algo === 'string' ? body.algo : 'unknown',
              fingerprint,
            })
            sendJson(res, 200, { trusted: record })
            return
          }
          if (route === '/docker') {
            if (options.docker === undefined) {
              sendJson(res, 400, { error: 'docker actions are not available' })
              return
            }
            if (alias === undefined) {
              sendJson(res, 400, { error: 'docker needs a host' })
              return
            }
            const op = typeof body.op === 'string' ? body.op : 'ps'
            const container = typeof body.container === 'string' ? body.container : ''
            if (op !== 'ps' && !CONTAINER_NAME.test(container)) {
              sendJson(res, 400, { error: 'invalid container name' })
              return
            }
            if (op === 'ps') {
              sendJson(res, 200, await options.docker.ps(alias, { all: body.all === true, ports: body.ports === true }))
              return
            }
            if (op === 'logs') {
              const tail = typeof body.tail === 'number' ? Math.max(1, Math.min(body.tail, 1000)) : 100
              const result = await options.docker.logs(alias, { container, tail })
              sendJson(res, 200, {
                text: result.text,
                logId: result.logId ?? null,
                totalLines: result.totalLines ?? null,
              })
              return
            }
            if (op === 'restart' || op === 'stop') {
              const run = await options.pool.exec(alias, `docker ${op} ${container}`, { timeoutMs: 40_000 })
              sendJson(res, 200, {
                ok: run.code === 0,
                exitCode: run.code,
                output: `${run.stdout ?? ''}${run.stderr ?? ''}`.slice(0, 4000),
              })
              return
            }
            sendJson(res, 400, { error: `unknown docker op ${op}` })
            return
          }
          if (route === '/files') {
            if (options.sftp === undefined) {
              sendJson(res, 400, { error: 'file actions are not available' })
              return
            }
            if (alias === undefined) {
              sendJson(res, 400, { error: 'files need a host' })
              return
            }
            const path = typeof body.path === 'string' && body.path !== '' ? body.path : '/'
            if (body.op === 'list') {
              sendJson(res, 200, { path, entries: await options.sftp.list(alias, path) })
              return
            }
            if (body.op === 'read') {
              const start = typeof body.start === 'number' ? body.start : 1
              const page = await options.sftp.read(alias, path, { start, maxLines: 200 })
              sendJson(res, 200, { path, ...page })
              return
            }
            sendJson(res, 400, { error: `unknown files op ${String(body.op)}` })
            return
          }
          if (route === '/exec') {
            if (alias === undefined) {
              sendJson(res, 400, { error: 'exec needs a host' })
              return
            }
            const command = typeof body.command === 'string' ? body.command.trim() : ''
            if (command === '') {
              sendJson(res, 400, { error: 'exec needs a command' })
              return
            }
            if (command.length > 4000) {
              sendJson(res, 400, { error: 'command is longer than 4000 characters' })
              return
            }
            const verdict = classify(command)
            if (verdict.level === 'deny') {
              sendJson(res, 403, { error: `refused: this command looks like ${verdict.reason}`, verdict })
              return
            }
            if (verdict.level === 'confirm' && body.confirm !== true) {
              sendJson(res, 409, { needsConfirm: true, reason: verdict.reason, verdict })
              return
            }
            const run = await options.pool.exec(alias, command, {
              timeoutMs: 15_000,
              cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
            })
            sendJson(res, 200, {
              exitCode: run.code,
              runtimeMs: run.runtimeMs,
              overflowed: run.overflowed === true,
              output: `${run.stdout ?? ''}${run.stderr ?? ''}`.slice(0, 20_000),
            })
            return
          }
          if (route === '/batch') {
            const requested = Array.isArray(body.hosts)
              ? body.hosts.filter(item => typeof item === 'string').slice(0, 20)
              : []
            if (requested.length === 0) {
              sendJson(res, 400, { error: 'batch needs at least one host' })
              return
            }
            const action = body.action === 'disconnect' ? 'disconnect' : 'refresh'
            const results = []
            for (const name of requested) {
              try {
                if (action === 'disconnect') {
                  await options.tunnels?.closeAll(name).catch(() => 0)
                  const closed = await options.pool.close(name)
                  options.telemetry.forget(name)
                  results.push({ host: name, ok: true, closed })
                } else {
                  const { ms } = await options.profiler.refresh(name, { scope: 'light' })
                  results.push({ host: name, ok: true, ms })
                }
              } catch (error) {
                results.push({ host: name, ok: false, error: error instanceof Error ? error.message : String(error) })
              }
            }
            sendJson(res, 200, { action, results })
            return
          }
          sendJson(res, 404, { error: `unknown route ${route}` })
          return
        }
        sendJson(res, 405, { error: `method ${req.method ?? '?'} not allowed` })
      } catch (error) {
        options.logger.warn?.(`[ssh] api ${req.method ?? '?'} ${req.url ?? ''} failed: ${error instanceof Error ? error.message : String(error)}`)
        if (!res.headersSent) sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        else res.end()
      }
    },
  })
  return dispose
}
