/**
 * Host profiling: one merged probe, one small JSON cache per host.
 *
 * `refresh` sends a single shell program (`probe.sh`, shipped with the package)
 * that reads `/etc/os-release`, `/proc` and one `df -P`, and derives the Docker
 * picture from container labels. The merged document is stored at
 * `~/.dsh/ssh/profiles/<host>.json` and rendered to ~150–250 tokens so an agent
 * can know a machine without spending a round trip.
 * @module dsh-plugin-ssh/src/profiler
 */

import { readFileSync } from 'node:fs'
import { SshError } from './pool.js'

/** Cached probe program; read once from the file shipped with the package. */
const PROBE = readFileSync(new URL('./probe.sh', import.meta.url), 'utf8')

/**
 * The probe program. Kept to one exec so a refresh costs a single channel and
 * well under a second on a healthy host.
 * @param {'full' | 'light'} [scope] - `light` skips `df` and every docker call.
 * @returns {string} shell program that prints `@@KEY@@value` lines.
 */
export function probeScript(scope = 'full') {
  return scope === 'light' ? `SCOPE=light\n${PROBE}` : PROBE
}

/**
 * Parse the probe's `@@KEY@@value` output.
 * @param {string} stdout - probe output.
 * @returns {Record<string, string>} raw values by key.
 */
export function parseProbe(stdout) {
  /** @type {Record<string, string>} */
  const values = {}
  for (const line of stdout.split('\n')) {
    const match = /^@@([A-Z]+)@@(.*)$/.exec(line.trimEnd())
    if (match === null) continue
    values[match[1]] = match[2]
  }
  return values
}

/**
 * Turn raw probe values into the compact profile document.
 * @param {object} host - host row.
 * @param {Record<string, string>} raw - parsed probe values.
 * @returns {object} profile document.
 */
export function buildProfile(host, raw) {
  const [osId = '', osVersion = '', osPretty = ''] = (raw.OS ?? '').split('|')
  const memKb = (raw.MEM ?? '').trim().split(/\s+/).map(Number)
  const totalKb = Number.isFinite(memKb[0]) ? memKb[0] : 0
  const availableKb = Number.isFinite(memKb[1]) ? memKb[1] : 0
  const mounts = (raw.DISK ?? '')
    .trim()
    .split(/\s+/)
    .map(token => token.split('|'))
    .filter(parts => parts.length === 3)
    .map(([mount, size, usedPct]) => ({
      mount,
      sizeGb: Math.round((Number(size) || 0) / 1024 / 1024 / 1024),
      usedPct: Number(usedPct) || 0,
    }))
    .filter(mount => mount.mount !== '')
  const [running = '0', total = '0'] = (raw.CONTAINERS ?? '0/0').split('/')
  return {
    alias: host.alias,
    host: host.host,
    user: host.user,
    reachable: true,
    updatedAt: new Date().toISOString(),
    os: {
      id: osId || 'linux',
      version: osVersion,
      pretty: osPretty || osId || 'linux',
      kernel: raw.KERNEL ?? '',
      arch: raw.ARCH ?? '',
    },
    hostname: raw.HOST ?? '',
    uptimeSeconds: Number(raw.UP) || 0,
    cpu: {
      cores: Number(raw.CORES) || 0,
      model: (raw.CPUMODEL ?? '').trim().slice(0, 60),
      load: (raw.LOAD ?? '').trim().split(/\s+/).map(Number).filter(Number.isFinite),
    },
    memory: {
      totalMb: Math.round(totalKb / 1024),
      availableMb: Math.round(availableKb / 1024),
      usedPct: totalKb > 0 ? Math.round(((totalKb - availableKb) / totalKb) * 100) : 0,
    },
    disk: {
      rootUsedPct: mounts.find(entry => entry.mount === '/')?.usedPct ?? 0,
      mounts: mounts.slice(0, 6),
    },
    partial: raw.SCOPE === 'light',
    docker: {
      version: (raw.DOCKERV ?? '').trim(),
      running: Number(running) || 0,
      total: Number(total) || 0,
      composeProjects: (raw.PROJECTS ?? '').trim() === '' ? [] : (raw.PROJECTS ?? '').trim().split(/\s+/).slice(0, 6),
      composeFiles: (raw.COMPOSEFILES ?? '').trim() === '' ? [] : (raw.COMPOSEFILES ?? '').trim().split(/\s+/).slice(0, 6),
    },
    notes: host.note ?? '',
  }
}

/**
 * Merge a light probe into the previous full profile.
 *
 * A light probe only carries counters (uptime, load, memory, cores), so the
 * expensive fields discovered by a full probe (OS, mounts, docker) must be
 * carried over instead of being reset to their zero values.
 * @param {object} previous - last stored profile.
 * @param {object} light - profile built from the light probe.
 * @returns {object} merged profile, marked `partial: false`.
 */
export function mergeLightProfile(previous, light) {
  const merged = { ...light }
  merged.os = previous.os ?? light.os
  merged.hostname = previous.hostname !== '' ? previous.hostname : light.hostname
  merged.disk = previous.disk ?? light.disk
  merged.docker = previous.docker ?? light.docker
  merged.cpu = {
    ...light.cpu,
    cores: light.cpu.cores > 0 ? light.cpu.cores : previous.cpu?.cores ?? 0,
    model: light.cpu.model !== '' ? light.cpu.model : previous.cpu?.model ?? '',
  }
  merged.memory = {
    ...light.memory,
    totalMb: light.memory.totalMb > 0 ? light.memory.totalMb : previous.memory?.totalMb ?? 0,
  }
  merged.partial = false
  merged.lastFullAt = previous.lastFullAt ?? previous.updatedAt
  return merged
}

/**
 * Render a profile as a token-frugal block for the model.
 * @param {object} profile - profile document.
 * @param {{stale?: boolean}} [options] - set `stale` when the data comes from disk and the host is offline.
 * @returns {string} compact multi-line summary.
 */
export function renderProfile(profile, options = {}) {
  const lines = []
  lines.push(`${profile.alias} (${profile.user}@${profile.host}) · ${options.stale === true ? 'cached' : 'live'}`)
  lines.push(`OS ${profile.os.pretty} ${profile.os.version} · kernel ${profile.os.kernel} · ${profile.os.arch}`)
  const days = Math.floor((profile.uptimeSeconds ?? 0) / 86_400)
  const hours = Math.floor(((profile.uptimeSeconds ?? 0) % 86_400) / 3600)
  lines.push(`CPU ${profile.cpu.cores}c ${profile.cpu.model} · load ${(profile.cpu.load ?? []).join(' ')} · up ${days}d${hours}h`)
  lines.push(`RAM ${profile.memory.usedPct}% of ${profile.memory.totalMb}MB · disk / ${profile.disk.rootUsedPct}%`)
  const mounts = (profile.disk.mounts ?? []).filter(mount => mount.mount !== '/').slice(0, 4)
  if (mounts.length > 0) lines.push(`mounts ${mounts.map(mount => `${mount.mount}:${mount.usedPct}%`).join(' ')}`)
  const docker = profile.docker ?? {}
  const projectText = (docker.composeProjects ?? []).length > 0 ? ` · projects ${docker.composeProjects.join(',')}` : ''
  lines.push(`docker ${docker.version === '' || docker.version === undefined ? 'absent' : docker.version} · ${docker.running ?? 0}/${docker.total ?? 0} running${projectText}`)
  if (Boolean(profile.notes)) lines.push(`notes ${profile.notes}`)
  return `${lines.join('\n')}\n`
}

/**
 * Refresh and cache host profiles.
 */
export class Profiler {
  /**
   * @param {{pool: import('./pool.js').SshPool, store: import('./hosts.js').HostStore, logger?: {warn: Function}}} options - dependencies.
   */
  constructor(options) {
    this.pool = options.pool
    this.store = options.store
    this.logger = options.logger
    /** Hosts whose refresh is currently running, so concurrent reads share one probe. */
    this.inflight = new Map()
  }

  /**
   * Probe one host and replace (or, for `light`, refresh) its cache.
   * @param {string} alias - host alias.
   * @param {{timeoutMs?: number, scope?: 'full' | 'light'}} [options] - probe timeout and scope.
   * @returns {Promise<{profile: object, ms: number}>} the fresh profile.
   */
  async refresh(alias, options = {}) {
    const running = this.inflight.get(alias)
    if (running !== undefined) return running
    const scope = options.scope === 'light' ? 'light' : 'full'
    const task = (async () => {
      const host = await this.store.require(alias)
      const started = Date.now()
      const result = await this.pool.exec(alias, probeScript(scope), { timeoutMs: options.timeoutMs ?? 20_000 })
      const raw = parseProbe(result.stdout)
      if (raw.DONE !== 'ok') {
        throw new SshError(
          `probe on "${alias}" did not finish; stderr: ${result.stderr.trim().slice(0, 300) || '(empty)'}`,
          'SSH_PROBE_FAILED',
        )
      }
      const profile = buildProfile(host, raw)
      const previous = await this.store.readProfile(alias)
      if (previous !== undefined && typeof previous.notes === 'string' && previous.notes !== '') profile.notes = previous.notes
      const merged = scope === 'light' && previous !== undefined ? mergeLightProfile(previous, profile) : profile
      await this.store.writeProfile(alias, merged)
      return { profile: merged, ms: Date.now() - started }
    })().finally(() => {
      this.inflight.delete(alias)
    })
    this.inflight.set(alias, task)
    return task
  }

  /**
   * Read the cached profile, reporting whether the host is currently offline.
   * @param {string} alias - host alias.
   * @param {{requireProfile?: boolean}} [options] - when true, a missing cache is an error.
   * @returns {Promise<{profile: object | undefined, stale: boolean}>} cache contents and offline flag.
   */
  async read(alias, options = {}) {
    const profile = await this.store.readProfile(alias)
    const live = this.pool.hasLive(alias)
    if (profile === undefined) {
      if (options.requireProfile === true) {
        throw new SshError(
          `no cached profile for "${alias}" yet; run ssh_host with action "refresh" while the host is reachable`,
          'SSH_NO_PROFILE',
        )
      }
      return { profile: undefined, stale: !live }
    }
    return { profile, stale: !live }
  }
}
