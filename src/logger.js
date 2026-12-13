/**
 * Structured history and large-output storage.
 *
 * Every executed command appends one line to `~/.dsh/ssh/logs/history.jsonl`
 * (rotated per day), and any output that grows past the in-memory budget is
 * streamed to its own `~/.dsh/ssh/logs/<id>.log` file so the model receives only
 * a bounded excerpt plus the id needed to page the rest back.
 * @module dsh-plugin-ssh/src/logger
 */

import { createReadStream, createWriteStream } from 'node:fs'
import { rename, rm, stat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { newId, toLines } from './util.js'
import { createRedactTransform, redactText } from './redact.js'

/** How many rotated history files to keep. */
const RETENTION_DAYS = 14

/**
 * Calendar day in local time, used as the rotation key.
 * @param {number} [now] - epoch milliseconds.
 * @returns {string} `YYYY-MM-DD`.
 */
function dayOf(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10)
}

/**
 * Append-only command history plus per-command output logs.
 */
export class CommandLogger {
  /**
   * @param {{store: import('./hosts.js').HostStore, retentionDays?: number, redact?: boolean}} options - storage wiring.
   */
  constructor(options) {
    this.store = options.store
    this.retentionDays = options.retentionDays ?? RETENTION_DAYS
    this.redact = options.redact !== false
    /** @type {string | undefined} */
    this.currentDay = undefined
    /** Serializes appends so concurrent tools never interleave a partial line. */
    this.writing = Promise.resolve()
  }

  /** @returns {string} active history file. */
  historyPath() {
    return join(this.store.logsDir, 'history.jsonl')
  }

  /** @returns {string} absolute path of one output log. */
  logPath(id) {
    return join(this.store.logsDir, `${id}.log`)
  }

  /**
   * Append one execution record, rotating the file when the local day changes.
   * @param {{host: string, cwd?: string, command: string, exitCode: number | null, durationMs: number, logId?: string, bytes?: number, truncated?: boolean}} record - what ran.
   * @returns {Promise<string>} the record id.
   */
  async append(record) {
    const id = newId()
    const day = dayOf()
    const safe = this.redact
      ? { ...record, command: redactText(record.command).text }
      : record
    const line = JSON.stringify({ id, ...safe, timestamp: new Date().toISOString() })
    this.writing = this.writing.then(async () => {
      await this.store.ensureDirs()
      const path = this.historyPath()
      if (this.currentDay !== undefined && this.currentDay !== day) {
        await this.rotate(this.currentDay)
      }
      this.currentDay = day
      await new Promise((resolve, reject) => {
        const stream = createWriteStream(path, { flags: 'a', encoding: 'utf8' })
        stream.once('error', reject)
        stream.end(`${line}\n`, () => resolve(undefined))
      })
    })
    await this.writing
    return id
  }

  /**
   * Newest history entries, optionally filtered by host or a keyword.
   * Reads the active file only: rotated files stay openable through read_log.
   * @param {{host?: string, query?: string, limit?: number}} [options] - filters.
   * @returns {Promise<Array<Record<string, unknown>>>} entries, newest first.
   */
  async recentHistory(options = {}) {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 200))
    const query = options.query === undefined ? undefined : String(options.query).toLowerCase()
    let text = ''
    try {
      text = await readFile(this.historyPath(), 'utf8')
    } catch {
      return []
    }
    const rows = []
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        const entry = JSON.parse(line)
        if (options.host !== undefined && entry.host !== options.host) continue
        if (query !== undefined && !String(entry.command ?? '').toLowerCase().includes(query)) continue
        rows.push(entry)
      } catch {
        // A torn last line from a crash is skipped, not fatal.
      }
    }
    return rows.slice(-limit).reverse()
  }

  /**
   * Move the closing day's history aside.
   * @param {string} day - day being closed.
   * @returns {Promise<void>} resolves after the rename attempt.
   */
  async rotate(day) {
    const path = this.historyPath()
    const target = join(this.store.logsDir, `history-${day}.jsonl`)
    try {
      const info = await stat(path)
      if (info.size > 0) await rename(path, target)
    } catch {
      // Nothing to rotate yet; the next append recreates the file.
    }
  }

  /**
   * Open the streaming sink for a command whose output exceeded the memory budget.
   * Output is redacted line by line on the way to disk, so a log file can be
   * shared with the model without leaking tokens or passwords.
   * @param {string} id - record id (becomes the file stem).
   * @returns {{stream: import('node:stream').Writable, path: string}} sink and its path.
   */
  openLog(id) {
    const path = this.logPath(id)
    const file = createWriteStream(path, { encoding: 'utf8' })
    if (!this.redact) return { stream: file, path }
    const redactor = createRedactTransform()
    /** @type {import('node:stream').Writable} */
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        redactor.write(chunk, callback)
      },
      final(callback) {
        redactor.end()
        // Resolve only after the file is closed, so an immediate excerpt is complete.
        file.once('close', () => callback())
      },
    })
    redactor.pipe(file)
    file.once('error', error => sink.destroy(error))
    return { stream: sink, path }
  }

  /**
   * Append one audit line (verdict + approval) to `audit-YYYY-MM-DD.jsonl`.
   * Audit is separate from history so a user can review mutations without
   * scrolling through every read-only command.
   * @param {{host: string, command: string, verdict: {level: string, reason?: string}, approval?: string, agent?: string, toolName?: string, session?: string}} entry - what was decided.
   * @returns {Promise<void>} resolves after the line is durably queued.
   */
  async appendAudit(entry) {
    const day = dayOf()
    const record = {
      ...entry,
      command: this.redact ? redactText(entry.command).text : entry.command,
      timestamp: new Date().toISOString(),
    }
    this.writing = this.writing.then(async () => {
      await this.store.ensureDirs()
      await new Promise((resolve, reject) => {
        const stream = createWriteStream(join(this.store.logsDir, `audit-${day}.jsonl`), { flags: 'a', encoding: 'utf8' })
        stream.once('error', reject)
        stream.end(`${JSON.stringify(record)}\n`, () => resolve(undefined))
      })
    })
    await this.writing
  }

  /**
   * Read one stored output log.
   * @param {string} id - log id from `ssh_exec` / `ssh_docker`.
   * @param {{start?: number, end?: number, pattern?: string, maxLines?: number}} [options] - 1-based inclusive range, regex filter, hard cap.
   * @returns {Promise<{lines: string[], matched: number, totalLines: number, truncated: boolean}>} the selection.
   */
  async readLog(id, options = {}) {
    const path = this.logPath(id)
    const start = Math.max(1, options.start ?? 1)
    const end = options.end ?? Number.POSITIVE_INFINITY
    const maxLines = Math.max(1, options.maxLines ?? 400)
    let pattern
    if (options.pattern !== undefined && options.pattern !== '') {
      try {
        pattern = new RegExp(options.pattern)
      } catch (error) {
        throw new Error(`invalid pattern "${options.pattern}": ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const lines = []
    let totalLines = 0
    let matched = 0
    let truncated = false
    await new Promise((resolve, reject) => {
      const reader = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Number.POSITIVE_INFINITY })
      reader.on('line', (line) => {
        totalLines += 1
        if (totalLines < start || totalLines > end) return
        if (pattern !== undefined && !pattern.test(line)) return
        matched += 1
        if (lines.length >= maxLines) {
          truncated = true
          return
        }
        lines.push(line)
      })
      reader.once('error', reject)
      reader.once('close', () => resolve(undefined))
    })
    return { lines, matched, totalLines, truncated }
  }

  /**
   * Search command history by host and/or keyword.
   * @param {{host?: string, query?: string, limit?: number}} options - filters; newest records win.
   * @returns {Promise<object[]>} matching records, newest first.
   */
  async search(options = {}) {
    const limit = Math.max(1, options.limit ?? 15)
    const query = (options.query ?? '').toLowerCase()
    const files = await this.historyFiles()
    /** @type {object[]} */
    const hits = []
    for (const file of files) {
      const reader = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Number.POSITIVE_INFINITY })
      for await (const line of reader) {
        if (line.trim() === '') continue
        let record
        try {
          record = JSON.parse(line)
        } catch {
          continue
        }
        if (options.host !== undefined && record.host !== options.host) continue
        if (query !== '' && !`${record.command ?? ''} ${record.cwd ?? ''}`.toLowerCase().includes(query)) continue
        hits.push(record)
      }
    }
    return hits.slice(-limit).reverse()
  }

  /**
   * History files in chronological order (rotated days first).
   * @returns {Promise<string[]>} absolute paths.
   */
  async historyFiles() {
    const files = []
    try {
      const names = await readdir(this.store.logsDir)
      const rotated = names.filter(name => /^history-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort()
      for (const name of rotated) files.push(join(this.store.logsDir, name))
    } catch {
      return files
    }
    const active = this.historyPath()
    try {
      await stat(active)
      files.push(active)
    } catch {
      // No active history yet.
    }
    return files
  }

  /**
   * List stored output logs, newest first.
   * @param {number} [limit] - how many ids to return.
   * @returns {Promise<{id: string, bytes: number, modified: string}[]>} log descriptors.
   */
  async listLogs(limit = 20) {
    let names
    try {
      names = await readdir(this.store.logsDir)
    } catch {
      return []
    }
    const rows = []
    for (const name of names) {
      if (!name.endsWith('.log')) continue
      const path = join(this.store.logsDir, name)
      const info = await stat(path)
      rows.push({ id: name.slice(0, -4), bytes: info.size, modified: info.mtime.toISOString() })
    }
    rows.sort((left, right) => right.modified.localeCompare(left.modified))
    return rows.slice(0, limit)
  }

  /**
   * Delete rotated history and output logs older than the retention window.
   * @returns {Promise<number>} files removed.
   */
  async prune() {
    const cutoff = Date.now() - this.retentionDays * 24 * 60 * 60_000
    let removed = 0
    let names
    try {
      names = await readdir(this.store.logsDir)
    } catch {
      return 0
    }
    for (const name of names) {
      if (/^(?:history|audit)-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) {
        const day = name.slice(name.startsWith('audit-') ? 'audit-'.length : 'history-'.length, name.startsWith('audit-') ? 'audit-'.length + 10 : 'history-'.length + 10)
        if (Date.parse(`${day}T00:00:00Z`) >= cutoff) continue
        await rm(join(this.store.logsDir, name), { force: true })
        removed += 1
      }
    }
    return removed
  }

  /**
   * Read recent audit entries (newest first) for the console.
   * @param {{day?: string, limit?: number}} [options] - day (`YYYY-MM-DD`, default today) and cap.
   * @returns {Promise<object[]>} parsed entries.
   */
  async readAudit(options = {}) {
    const day = options.day ?? dayOf()
    const limit = Math.max(1, Math.min(500, options.limit ?? 100))
    try {
      const text = await readFile(join(this.store.logsDir, `audit-${day}.jsonl`), 'utf8')
      const lines = text.split('\n').filter(line => line.trim() !== '')
      /** @type {object[]} */
      const entries = []
      for (const line of lines.slice(-limit)) {
        try {
          entries.push(JSON.parse(line))
        } catch {
          // A half-written trailing line is expected while a command runs.
        }
      }
      return entries.reverse()
    } catch {
      return []
    }
  }

  /**
   * Delete one spilled log file (used when its background job is pruned).
   * @param {string} id - log id.
   * @returns {Promise<void>} resolves once removed or absent.
   */
  async removeLog(id) {
    await rm(join(this.store.logsDir, `${id}.log`), { force: true }).catch(() => undefined)
  }

  /**
   * Best-effort excerpt for a stored log, used when a tool needs to show output
   * it previously spilled.
   * @param {string} id - log id.
   * @param {{head?: number, tail?: number}} [limits] - line counts.
   * @returns {Promise<string | undefined>} excerpt, or `undefined` when missing.
   */
  async excerpt(id, limits = {}) {
    try {
      const result = await this.readLog(id, { maxLines: 100_000 })
      const head = limits.head ?? 20
      const tail = limits.tail ?? 60
      const all = result.lines
      if (all.length <= head + tail) return `${all.join('\n')}\n`
      const omitted = all.length - head - tail
      return `${[...all.slice(0, head), `… ${omitted} lines omitted …`, ...all.slice(-tail)].join('\n')}\n`
    } catch {
      return undefined
    }
  }

  /**
   * Count the lines in a text block (used to decide whether to spill).
   * @param {string} text - output text.
   * @returns {number} line count.
   */
  static lineCount(text) {
    return toLines(text).length
  }
}
