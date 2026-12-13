/**
 * Background jobs: long commands (`build`, `rsync`, `docker compose pull`, …) start detached and are
 * polled instead of blocking a tool call. Each job keeps a JSON descriptor in `jobs/<id>.json` and its
 * combined output in the existing `logs/<id>.log`, so `ssh_history(read_log)` already reads it.
 *
 * The pool holds one channel for the job's lifetime: the host cannot idle-disconnect while it runs.
 * @module dsh-plugin-ssh/jobs
 */

import { mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { newId, writeTextAtomic } from './util.js'

/**
 * A live detached channel handed out by `SshPool.start()`.
 * @typedef {{alias: string, close: () => void, signal: (name: string) => void, done: Promise<{code: number | null, signal?: string, timedOut: boolean}>}} DetachedHandle
 */

/** Finished jobs are pruned after this long, unless the table is larger than `keep`. */
const RETENTION_MS = 24 * 60 * 60 * 1000

/**
 * @typedef {{id: string, host: string, command: string, cwd?: string, state: 'running' | 'exited', startedAt: string, finishedAt?: string, exitCode?: number | null, signal?: string, durationMs?: number, timedOut?: boolean, error?: string, logId: string}} JobRecord
 */

/**
 * @param {unknown} value - parsed JSON.
 * @returns {value is JobRecord} whether the value looks like a job descriptor.
 */
function isJobRecord(value) {
  if (value === null || typeof value !== 'object') return false
  const record = /** @type {Record<string, unknown>} */ (value)
  return typeof record.id === 'string' && typeof record.host === 'string' && typeof record.command === 'string' && typeof record.startedAt === 'string'
}

/**
 * Background job registry bound to one DSH home.
 */
export class JobStore {
  /**
   * @param {{store: import('./hosts.js').HostStore, pool: import('./pool.js').SshPool, logger: import('./logger.js').CommandLogger, defaultTimeoutSeconds?: number}} options - wired services.
   */
  constructor(options) {
    this.store = options.store
    this.pool = options.pool
    this.logger = options.logger
    this.defaultTimeoutSeconds = options.defaultTimeoutSeconds ?? 15
    /** @type {string} */
    this.dir = join(options.store.root, 'jobs')
    /** @type {Map<string, any>} */
    this.live = new Map()
  }

  /** Create the jobs directory when missing. */
  async ensureDirs() {
    await this.store.ensureDirs()
    await mkdir(this.dir, { recursive: true })
  }

  /**
   * Start one detached command. Resolves as soon as the channel is open, not when the command ends.
   * @param {{alias: string, command: string, cwd?: string, timeoutSeconds?: number}} request - what to run.
   * @returns {Promise<JobRecord>} the job descriptor.
   */
  async start(request) {
    await this.ensureDirs()
    const id = newId()
    const timeoutMs = Math.max(1, request.timeoutSeconds ?? this.defaultTimeoutSeconds) * 1000
    /** @type {JobRecord} */
    const record = {
      id,
      host: request.alias,
      command: request.command,
      cwd: request.cwd,
      state: 'running',
      startedAt: new Date().toISOString(),
      logId: id,
    }
    const sink = this.logger.openLog(id)
    let handle
    try {
      handle = await this.pool.start(request.alias, request.command, {
        cwd: request.cwd,
        timeoutMs,
        sink: () => sink.stream,
      })
    } catch (error) {
      sink.stream.destroy()
      throw error
    }
    this.live.set(id, handle)
    await this.save(record)
    handle.done
      .then(async (result) => {
        this.live.delete(id)
        Object.assign(record, {
          state: 'exited',
          finishedAt: new Date().toISOString(),
          exitCode: result.code,
          signal: result.signal,
          durationMs: Date.now() - Date.parse(record.startedAt),
          timedOut: result.timedOut === true,
        })
        await this.save(record).catch(() => undefined)
      })
      .catch(async (error) => {
        this.live.delete(id)
        Object.assign(record, {
          state: 'exited',
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - Date.parse(record.startedAt),
          error: error instanceof Error ? error.message : String(error),
        })
        await this.save(record).catch(() => undefined)
      })
    return record
  }

  /**
   * Persist one descriptor atomically.
   * @param {JobRecord} record - descriptor.
   * @returns {Promise<void>} resolves when written.
   */
  async save(record) {
    await writeTextAtomic(join(this.dir, `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`)
  }

  /**
   * Read every descriptor on disk, newest first, pruning stale finished entries.
   * @param {{host?: string, limit?: number}} [options] - filters.
   * @returns {Promise<JobRecord[]>} descriptors.
   */
  async list(options = {}) {
    await this.ensureDirs()
    let names
    try {
      names = await readdir(this.dir)
    } catch {
      return []
    }
    /** @type {JobRecord[]} */
    const records = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        const parsed = JSON.parse(await readFile(join(this.dir, name), 'utf8'))
        if (isJobRecord(parsed)) records.push(parsed)
      } catch {
        // A torn descriptor from a crash is ignored; the log file is still readable.
      }
    }
    records.sort((left, right) => right.startedAt.localeCompare(left.startedAt))
    const limit = Math.max(1, Math.min(200, options.limit ?? 20))
    const fresh = records.slice(0, limit)
    for (const record of records.slice(limit)) {
      await this.remove(record.id)
    }
    const cutoff = Date.now() - RETENTION_MS
    for (const record of fresh) {
      if (record.state === 'exited' && Date.parse(record.finishedAt ?? record.startedAt) < cutoff) {
        await this.remove(record.id)
      }
    }
    const visible = fresh.filter((record) => !(record.state === 'exited' && Date.parse(record.finishedAt ?? record.startedAt) < cutoff))
    for (const record of visible) {
      if (record.state === 'running') {
        if (this.live.has(record.id)) {
          record.durationMs = Date.now() - Date.parse(record.startedAt)
        } else {
          // The plugin restarted while the job ran: the channel is gone, so record the loss.
          record.state = 'exited'
          record.error = 'lost when the plugin restarted'
        }
      }
    }
    return options.host === undefined ? visible : visible.filter((record) => record.host === options.host)
  }

  /**
   * Look one job up by id (live or finished).
   * @param {string} id - job id.
   * @returns {Promise<JobRecord | undefined>} descriptor.
   */
  async status(id) {
    try {
      const parsed = JSON.parse(await readFile(join(this.dir, `${id}.json`), 'utf8'))
      if (!isJobRecord(parsed)) return undefined
      if (parsed.state === 'running') {
        if (this.live.has(id)) {
          parsed.durationMs = Date.now() - Date.parse(parsed.startedAt)
        } else {
          parsed.state = 'exited'
          parsed.error = 'lost when the plugin restarted'
        }
      }
      return parsed
    } catch {
      return undefined
    }
  }

  /**
   * Read a job's combined output, reusing the log pager.
   * @param {string} id - job id.
   * @param {{offset?: number, limit?: number, pattern?: string, maxLines?: number}} [options] - pager options.
   * @returns {Promise<any>} page, or undefined when absent.
   */
  async read(id, options = {}) {
    try {
      return await this.logger.readLog(id, options)
    } catch {
      return undefined
    }
  }

  /**
   * Ask one running job to stop: TERM first, then close the channel after a grace period.
   * @param {string} id - job id.
   * @returns {Promise<boolean>} true when a live job was signalled.
   */
  async kill(id) {
    const handle = this.live.get(id)
    if (handle === undefined) return false
    handle.signal('TERM')
    setTimeout(() => {
      try {
        handle.close()
      } catch {
        // The channel already closed on its own.
      }
    }, 2_000)
    return true
  }

  /**
   * Delete one finished job's descriptor and log.
   * @param {string} id - job id.
   * @returns {Promise<void>} resolves when removed.
   */
  async remove(id) {
    this.live.delete(id)
    await rm(join(this.dir, `${id}.json`), { force: true }).catch(() => undefined)
    await this.logger.removeLog(id)
  }

  /**
   * Hosts that still have a running job.
   * @returns {string[]} host aliases.
   */
  runningHosts() {
    /** @type {Set<string>} */
    const hosts = new Set()
    for (const handle of this.live.values()) hosts.add(handle.alias)
    return [...hosts]
  }

  /**
   * Close every live channel (used by shutdown).
   * @returns {Promise<void>} resolves once all handles were asked to close.
   */
  async close() {
    for (const handle of this.live.values()) {
      try {
        handle.close()
      } catch {
        // Already closed.
      }
    }
    this.live.clear()
  }
}

/**
 * Render the job list the model sees.
 * @param {JobRecord[]} jobs - descriptors.
 * @returns {string} Markdown bullets.
 */
export function renderJobs(jobs) {
  if (jobs.length === 0) return 'no background jobs'
  return jobs.map((job) => {
    const state = job.state === 'running' ? 'running' : `exit ${job.exitCode ?? '—'}${job.error === undefined ? '' : ` (${job.error})`}`
    const cost = job.durationMs === undefined ? '' : ` · ${Math.round(job.durationMs / 1000)}s`
    return `- ${job.id} ${job.host} ${state}${cost} — ${job.command}`
  }).join('\n')
}

/**
 * One-line job description shared by start/status/kill answers.
 * @param {JobRecord} job - descriptor.
 * @returns {string} human line.
 */
export function describeJob(job) {
  const state = job.state === 'running' ? 'running' : `exited ${job.exitCode ?? '—'}${job.timedOut === true ? ' (timeout)' : ''}${job.error === undefined ? '' : ` (${job.error})`}`
  return `${job.id} · ${job.host} · ${state} · ${job.command} (output: logs/${job.logId}.log)`
}
