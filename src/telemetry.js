/**
 * Cheap live sampling for the sidebar monitor.
 *
 * The rules this module exists to enforce:
 * - one `exec` per sample, reading `/proc` — never `top`, `htop` or `free`;
 * - CPU% from the delta between two `/proc/stat` reads, so no `vmstat` either;
 * - nothing sampled for a host whose connection is not already open, so the UI
 *   can never wake an idle connection just to repaint a number;
 * - Docker is sampled on its own slower clock because `docker ps` is far more
 *   expensive than reading a file.
 * @module dsh-plugin-ssh/src/telemetry
 */

import { SshError } from './pool.js'
import { readTextIfPresent, writeJsonAtomic } from './util.js'

/** Separator between the file blobs in one sample. */
const MARK = '@@--@@'

/**
 * Shell program for one light sample.
 * @returns {string} command printing `/proc` blobs separated by [MARK].
 */
export function sampleScript() {
  return [
    'export LANG=C LC_ALL=C',
    'head -1 /proc/stat 2>/dev/null',
    'echo "@@--@@"',
    'cat /proc/meminfo 2>/dev/null',
    'echo "@@--@@"',
    'cat /proc/loadavg 2>/dev/null',
    'echo "@@--@@"',
    'cat /proc/uptime 2>/dev/null',
    'echo "@@--@@"',
    'df -P -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null',
  ].join('\n')
}

/**
 * Shell program for the slower Docker sample.
 * @returns {string} command printing running/total counts and recently exited names.
 */
export function dockerSampleScript() {
  return [
    'export LANG=C LC_ALL=C',
    'docker ps -q 2>/dev/null | wc -l | tr -d " "',
    'docker ps -aq 2>/dev/null | wc -l | tr -d " "',
    'docker ps -a --filter status=exited --format "{{.Names}}" 2>/dev/null | head -5 | tr "\\n" " "',
  ].join('; ')
}

/**
 * Parse the first line of `/proc/stat`.
 * @param {string} line - `cpu  user nice system idle iowait irq softirq steal …`.
 * @returns {{idle: number, total: number} | undefined} counters.
 */
export function parseCpuState(line) {
  const fields = line.trim().split(/\s+/)
  if (fields[0] !== 'cpu') return undefined
  const values = fields.slice(1).map(Number)
  if (values.length < 4 || values.some(value => !Number.isFinite(value))) return undefined
  const total = values.reduce((sum, value) => sum + value, 0)
  const idle = values[3] + (values[4] ?? 0)
  return { idle, total }
}

/**
 * CPU usage percentage between two snapshots.
 * @param {{idle: number, total: number} | undefined} previous - earlier counters.
 * @param {{idle: number, total: number} | undefined} current - later counters.
 * @returns {number | undefined} 0–100, or undefined when there is no baseline.
 */
export function cpuPercent(previous, current) {
  if (previous === undefined || current === undefined) return undefined
  const total = current.total - previous.total
  const idle = current.idle - previous.idle
  if (total <= 0) return undefined
  const percent = Math.round((1 - idle / total) * 100)
  return Math.max(0, Math.min(100, percent))
}

/**
 * Read one key from `/proc/meminfo`.
 * @param {string} meminfo - file contents.
 * @param {string} key - e.g. `MemTotal`.
 * @returns {number} kB value, or 0.
 */
function meminfoKb(meminfo, key) {
  const match = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(meminfo)
  return match === null ? 0 : Number(match[1])
}

/**
 * Parse `df -P` output into mount rows.
 * @param {string} text - df output.
 * @returns {{mount: string, usedPct: number, availableGb: number, sizeGb: number}[]} rows.
 */
export function parseDf(text) {
  const rows = []
  for (const line of text.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 6) continue
    // POSIX output: Filesystem 1024-blocks Used Available Capacity Mounted-on
    const [filesystem, blocks, , available, capacity, mount] = fields
    if (mount === undefined || !filesystem.startsWith('/')) continue
    rows.push({
      mount,
      sizeGb: Math.round((Number(blocks) || 0) / 1024 / 1024),
      availableGb: Math.round((Number(available) || 0) / 1024 / 1024),
      usedPct: Number(String(capacity).replace('%', '')) || 0,
    })
  }
  return rows
}

/**
 * Parse the light sample into one snapshot.
 * @param {string} stdout - sample output.
 * @param {{idle: number, total: number} | undefined} previousCpu - baseline for CPU%.
 * @returns {{cpu: number | undefined, cpuState: {idle: number, total: number} | undefined, memory: object, load: number[], uptimeSeconds: number, mounts: object[]}} snapshot.
 */
export function parseSample(stdout, previousCpu) {
  const [statPart = '', meminfo = '', loadavg = '', uptime = '', dfPart = ''] = stdout.split(MARK)
  const cpuState = parseCpuState(statPart.trim().split('\n')[0] ?? '')
  const totalKb = meminfoKb(meminfo, 'MemTotal')
  const availableKb = meminfoKb(meminfo, 'MemAvailable')
  const usedKb = Math.max(0, totalKb - availableKb)
  return {
    cpu: cpuPercent(previousCpu, cpuState),
    cpuState,
    memory: {
      totalMb: Math.round(totalKb / 1024),
      usedMb: Math.round(usedKb / 1024),
      usedPct: totalKb > 0 ? Math.round((usedKb / totalKb) * 100) : 0,
    },
    load: loadavg.trim().split(/\s+/).slice(0, 3).map(Number).filter(Number.isFinite),
    uptimeSeconds: Math.round(Number.parseFloat(uptime) || 0),
    mounts: parseDf(dfPart),
  }
}

/**
 * Live sampling state for the UI and the profile cache.
 */
export class Telemetry {
  /**
   * @param {{pool: import('./pool.js').SshPool, store: import('./hosts.js').HostStore, dockerIntervalMs?: number, seriesIntervalMs?: number, logger?: {warn: Function}}} options - wiring.
   */
  constructor(options) {
    this.pool = options.pool
    this.store = options.store
    this.dockerIntervalMs = options.dockerIntervalMs ?? 45_000
    this.logger = options.logger
    /** @type {Map<string, {cpuState?: {idle: number, total: number}}>} */
    this.baselines = new Map()
    /** @type {Map<string, {snapshot: object, at: number}>} */
    this.last = new Map()
    /** Rolling CPU/RAM series per host, oldest first, capped at 60 points. */
    this.series = new Map()
    /** @type {Map<string, {docker: object, at: number}>} */
    this.dockerCache = new Map()
    /** Per-host in-flight sample, so a slow host cannot pile up requests. */
    this.inflight = new Map()
    /** Hosts whose series sidecar was already merged into memory. */
    this.seriesLoaded = new Set()
    /** Last sidecar write per host, so a fast sample clock does not turn into a write per sample. */
    this.seriesWritten = new Map()
    this.seriesIntervalMs = options.seriesIntervalMs ?? 20_000
  }

  /**
   * Path of the rolling series sidecar for one host, next to its profile.
   * @param {string} alias - host alias.
   * @returns {string} `profiles/<alias>.series.json`.
   */
  seriesPath(alias) {
    return this.store.seriesPath(alias)
  }

  /**
   * Merge the persisted series into memory once per host, so reopening the
   * console after a restart still draws a trend instead of an empty chart.
   * @param {string} alias - host alias.
   * @returns {Promise<object[]>} points, oldest first.
   */
  async hydrateSeries(alias) {
    if (this.seriesLoaded.has(alias)) return this.series.get(alias) ?? []
    this.seriesLoaded.add(alias)
    const text = await readTextIfPresent(this.seriesPath(alias))
    if (typeof text !== 'string' || text.trim() === '') return this.series.get(alias) ?? []
    try {
      const parsed = JSON.parse(text)
      const points = Array.isArray(parsed?.points) ? parsed.points : []
      const clean = points.filter(point => point !== null && typeof point === 'object').slice(-60)
      if (clean.length > 0 && (this.series.get(alias) ?? []).length === 0) this.series.set(alias, clean)
    } catch {
      // A corrupt sidecar only costs one empty trend; the next sample rewrites it.
      this.logger?.warn?.(`ssh: ignoring corrupt series file for ${alias}`)
    }
    return this.series.get(alias) ?? []
  }

  /**
   * Persist the rolling series, throttled by `seriesIntervalMs`.
   * @param {string} alias - host alias.
   * @param {object[]} points - series, oldest first.
   * @returns {Promise<void>} resolves once the write settled or was skipped.
   */
  async persistSeries(alias, points) {
    const last = this.seriesWritten.get(alias) ?? 0
    if (Date.now() - last < this.seriesIntervalMs) return
    this.seriesWritten.set(alias, Date.now())
    try {
      await writeJsonAtomic(this.seriesPath(alias), {
        version: 1,
        alias,
        updatedAt: new Date().toISOString(),
        points,
      })
    } catch (error) {
      this.logger?.warn?.(`ssh: cannot persist series for ${alias}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Snapshot for the UI. Never opens a connection: when the host is idle the
   * answer is built from the on-disk profile and flagged `stale`.
   * @param {string} alias - host alias.
   * @returns {Promise<object>} snapshot with `source: 'live' | 'cache'`.
   */
  async snapshot(alias) {
    await this.hydrateSeries(alias)
    // A closed connection wins over the memo: the UI must show grey cache data,
    // never a stale live sample, and must not be tempted to reconnect.
    if (!this.pool.hasLive(alias)) {
      const profile = await this.store.readProfile(alias)
      return {
        alias,
        source: 'cache',
        online: false,
        at: profile?.updatedAt,
        os: profile?.os,
        cpu: undefined,
        memory: { totalMb: profile?.memory?.totalMb ?? 0, usedMb: 0, usedPct: profile?.memory?.usedPct ?? 0 },
        load: profile?.cpu?.load ?? [],
        uptimeSeconds: profile?.uptimeSeconds ?? 0,
        mounts: (profile?.disk?.mounts ?? []).map(mount => ({ mount: mount.mount, usedPct: mount.usedPct, availableGb: undefined, sizeGb: mount.sizeGb })),
        docker: {
          running: profile?.docker?.running ?? 0,
          total: profile?.docker?.total ?? 0,
          exited: [],
          at: profile?.updatedAt,
        },
        series: this.series.get(alias) ?? [],
      }
    }
    const cached = this.last.get(alias)
    if (cached !== undefined && Date.now() - cached.at < 2_000) return cached.snapshot
    const profile = await this.store.readProfile(alias)
    const sample = await this.sample(alias)
    return { ...sample, os: profile?.os, series: this.series.get(alias) ?? [] }
  }

  /**
   * Run one light sample over the existing connection.
   * @param {string} alias - host alias.
   * @returns {Promise<object>} live snapshot.
   */
  async sample(alias) {
    const running = this.inflight.get(alias)
    if (running !== undefined) return running
    await this.hydrateSeries(alias)
    const task = (async () => {
      const previous = this.baselines.get(alias)
      const result = await this.pool.exec(alias, sampleScript(), { timeoutMs: 8_000 })
      const parsed = parseSample(result.stdout, previous?.cpuState)
      if (parsed.cpuState !== undefined) this.baselines.set(alias, { cpuState: parsed.cpuState })
      const snapshot = {
        alias,
        source: 'live',
        online: true,
        at: new Date().toISOString(),
        cpu: parsed.cpu,
        memory: parsed.memory,
        load: parsed.load,
        uptimeSeconds: parsed.uptimeSeconds,
        mounts: parsed.mounts,
        docker: await this.dockerSnapshot(alias),
      }
      const previousSeries = this.series.get(alias) ?? []
      const nextSeries = [...previousSeries, {
        at: snapshot.at,
        cpu: typeof parsed.cpu === 'number' ? Math.round(parsed.cpu) : null,
        mem: typeof parsed.memory?.usedPct === 'number' ? Math.round(parsed.memory.usedPct) : null,
      }].slice(-60)
      this.series.set(alias, nextSeries)
      const withSeries = { ...snapshot, series: nextSeries }
      this.last.set(alias, { snapshot: withSeries, at: Date.now() })
      // Fire and forget: a slow disk must never delay the sample itself.
      void this.persistSeries(alias, nextSeries)
      return withSeries
    })().finally(() => {
      this.inflight.delete(alias)
    })
    this.inflight.set(alias, task)
    return task
  }

  /**
   * Docker counts on the slower clock; reuses the cached value until it ages out.
   * @param {string} alias - host alias.
   * @param {boolean} [force] - ignore the cache.
   * @returns {Promise<{running: number, total: number, exited: string[], at: string}>} docker picture.
   */
  async dockerSnapshot(alias, force = false) {
    const cached = this.dockerCache.get(alias)
    if (!force && cached !== undefined && Date.now() - cached.at < this.dockerIntervalMs) return cached.docker
    if (!this.pool.hasLive(alias)) {
      const profile = await this.store.readProfile(alias)
      return {
        running: profile?.docker?.running ?? 0,
        total: profile?.docker?.total ?? 0,
        exited: [],
        at: profile?.updatedAt ?? new Date().toISOString(),
      }
    }
    const result = await this.pool.exec(alias, dockerSampleScript(), { timeoutMs: 8_000 })
    const lines = result.stdout.split('\n')
    const docker = {
      running: Number.parseInt(lines[0] ?? '0', 10) || 0,
      total: Number.parseInt(lines[1] ?? '0', 10) || 0,
      exited: (lines[2] ?? '').trim() === '' ? [] : (lines[2] ?? '').trim().split(/\s+/).slice(0, 5),
      at: new Date().toISOString(),
    }
    this.dockerCache.set(alias, { docker, at: Date.now() })
    return docker
  }

  /**
   * Fold the newest live sample into the on-disk profile so `ssh_host(profile)`
   * sees what the sidebar just saw.
   * @param {string} alias - host alias.
   * @returns {Promise<void>} resolves after the cache write.
   */
  async syncProfile(alias) {
    const cached = this.last.get(alias)
    if (cached === undefined) return
    const profile = await this.store.readProfile(alias)
    if (profile === undefined) return
    const snapshot = cached.snapshot
    const next = {
      ...profile,
      updatedAt: snapshot.at,
      uptimeSeconds: snapshot.uptimeSeconds,
      cpu: { ...profile.cpu, load: snapshot.load },
      memory: { ...profile.memory, totalMb: snapshot.memory.totalMb, availableMb: Math.max(0, snapshot.memory.totalMb - snapshot.memory.usedMb), usedPct: snapshot.memory.usedPct },
      disk: {
        ...profile.disk,
        mounts: snapshot.mounts.length > 0
          ? snapshot.mounts.slice(0, 6).map(mount => ({ mount: mount.mount, sizeGb: mount.sizeGb ?? 0, usedPct: mount.usedPct }))
          : profile.disk.mounts,
      },
      docker: { ...profile.docker, running: snapshot.docker.running, total: snapshot.docker.total },
    }
    await this.store.writeProfile(alias, next)
  }

  /**
   * Forget a host's baselines when its connection closes, so the next sample
   * does not compute CPU% against a stale counter pair.
   * @param {string} alias - host alias.
   * @returns {void}
   */
  /**
   * Last live sample held in memory. Never opens a connection: the fleet
   * overview must stay free when every host is idle-disconnected.
   * @param {string} alias - host alias.
   * @returns {object | undefined} snapshot or undefined.
   */
  cached(alias) {
    return this.last.get(alias)?.snapshot
  }

  forget(alias) {
    this.baselines.delete(alias)
    this.last.delete(alias)
    this.dockerCache.delete(alias)
  }

  /**
   * A snapshot failure is not worth propagating to the UI; log and cache the miss.
   * @param {string} alias - host alias.
   * @param {unknown} error - failure.
   * @returns {void}
   */
  report(alias, error) {
    const message = error instanceof SshError ? `${error.code}: ${error.message}` : String(error)
    this.logger?.warn?.(`[ssh] telemetry for "${alias}" failed: ${message}`)
  }
}
