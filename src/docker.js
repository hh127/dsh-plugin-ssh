/**
 * Docker and Compose wrappers with JSON trimming.
 *
 * Every list query asks Docker for `{{json .}}` and keeps only the fields an
 * agent actually reasons about. That is the difference between ~15 tokens per
 * container and ~120, and it is why this module exists instead of passing raw
 * `docker ps` output through.
 * @module dsh-plugin-ssh/src/docker
 */

import { SshError } from './pool.js'
import { newId } from './util.js'
import { withSuggest } from './suggest.js'

/** Container fields kept from `docker ps --format '{{json .}}'`. */
const PS_FIELDS = ['ID', 'Names', 'Image', 'State', 'Status']

/**
 * Fail loudly when a docker command exits non-zero instead of returning an
 * empty list: "docker missing" and "no permission" must not look like "no
 * containers".
 * @param {{code: number | null, stdout: string, stderr: string}} result - exec result.
 * @param {string} what - subcommand name for the message.
 * @returns {void}
 */
function assertOk(result, what) {
  if (result.code === 0 || result.code === null) return
  const output = `${result.stdout}\n${result.stderr}`.trim()
  throw withSuggest(
    new SshError(`docker ${what} exited ${result.code}: ${output.slice(0, 300)}`, 'DOCKER_FAILED'),
    `docker ${what}`,
  )
}

/**
 * Reduce one JSON container record to its useful fields.
 * @param {Record<string, unknown>} row - parsed `docker ps` record.
 * @returns {Record<string, string>} trimmed record.
 */
function trimContainer(row, fields = PS_FIELDS) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const field of fields) {
    const value = row[field]
    if (typeof value === 'string' && value !== '') out[field] = value.length > 80 ? `${value.slice(0, 77)}…` : value
  }
  return out
}

/**
 * Reduce a Compose "list projects" record.
 * @param {Record<string, unknown>} row - parsed record.
 * @returns {Record<string, string>} trimmed record.
 */
function trimProject(row) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const field of ['Name', 'Status', 'ConfigFiles']) {
    const value = row[field]
    if (typeof value === 'string' && value !== '') out[field] = value
  }
  return out
}

/**
 * Parse newline-delimited JSON, ignoring lines that are not objects.
 * @param {string} stdout - command output.
 * @returns {Record<string, unknown>[]} parsed records.
 */
function parseJsonLines(stdout) {
  const rows = []
  for (const line of stdout.split('\n')) {
    const text = line.trim()
    if (text === '' || !text.startsWith('{')) continue
    try {
      const parsed = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) rows.push(parsed)
    } catch {
      // A truncated or interleaved line is not worth failing the whole query for.
    }
  }
  return rows
}

/**
 * Docker operations bound to one pooled connection.
 */
export class DockerService {
  /**
   * @param {{pool: import('./pool.js').SshPool, logger?: import('./logger.js').CommandLogger}} options - dependencies.
   */
  constructor(options) {
    this.pool = options.pool
    this.logger = options.logger
  }

  /**
   * List containers.
   * @param {string} alias - host alias.
   * @param {{all?: boolean, ports?: boolean}} [options] - include stopped containers / published ports.
   * @returns {Promise<{containers: Record<string, string>[], running: number, total: number}>} containers and counts.
   */
  async ps(alias, options = {}) {
    const all = options.all === true
    const fields = options.ports === true ? [...PS_FIELDS, 'Ports'] : PS_FIELDS
    const result = await this.pool.exec(
      alias,
      `docker ps ${all ? '-a' : ''} --format '{{json .}}' 2>&1`,
      { timeoutMs: 15_000 },
    )
    assertOk(result, 'ps')
    const containers = parseJsonLines(result.stdout).map(row => trimContainer(row, fields))
    const running = containers.filter(row => row.State === 'running').length
    return { containers, running, total: containers.length }
  }

  /**
   * Tail container logs.
   * @param {string} alias - host alias.
   * @param {{container: string, tail?: number, since?: string, timestamps?: boolean}} options - container and limits.
   * @returns {Promise<{text: string, command: string, logId?: string, totalLines?: number, totalBytes?: number}>} logs (already bounded by the pool's buffer policy).
   */
  async logs(alias, options) {
    const tail = Math.max(1, Math.min(options.tail ?? 100, 2_000))
    const timestamps = options.timestamps === false ? '' : ' --timestamps'
    const since = options.since === undefined ? '' : ` --since ${JSON.stringify(options.since)}`
    const command = `docker logs --tail ${tail}${timestamps}${since} ${JSON.stringify(options.container)} 2>&1`
    const logId = this.logger === undefined ? undefined : newId()
    const result = await this.pool.exec(alias, command, {
      timeoutMs: 20_000,
      ...(logId === undefined ? {} : { sink: () => /** @type {import('./logger.js').CommandLogger} */ (this.logger).openLog(logId).stream }),
    })
    if (result.overflowed && logId !== undefined) {
      // The stream already went to logs/<id>.log; show the bounded excerpt only.
      // The sink closes asynchronously, so give the file a tick to flush.
      await new Promise((resolve) => setTimeout(resolve, 60))
      const logger = /** @type {import('./logger.js').CommandLogger} */ (this.logger)
      const page = await logger.readLog(logId, { maxLines: 200 })
      return {
        text: (await logger.excerpt(logId)) ?? '',
        logId,
        totalLines: page.totalLines,
        totalBytes: result.totalBytes,
        command,
      }
    }
    return { text: result.stdout + (result.stderr === '' ? '' : `\n${result.stderr}`), command }
  }

  /**
   * One non-streaming resource snapshot.
   * @param {string} alias - host alias.
   * @param {{containers?: string[]}} [options] - restrict to specific containers.
   * @returns {Promise<Record<string, string>[]>} trimmed rows with CPU, memory and network.
   */
  async stats(alias, options = {}) {
    const names = (options.containers ?? []).map(name => JSON.stringify(name)).join(' ')
    const result = await this.pool.exec(
      alias,
      `docker stats --no-stream --format '{{json .}}' ${names} 2>&1`,
      { timeoutMs: 20_000 },
    )
    assertOk(result, 'stats')
    return parseJsonLines(result.stdout).map((row) => {
      /** @type {Record<string, string>} */
      const out = {}
      for (const field of ['Name', 'CPUPerc', 'MemUsage', 'MemPerc', 'NetIO']) {
        const value = row[field]
        if (typeof value === 'string' && value !== '') out[field] = value
      }
      return out
    })
  }

  /**
   * Inspect one container, keeping the fields worth tokens.
   * @param {string} alias - host alias.
   * @param {{container: string}} options - container name or id.
   * @returns {Promise<Record<string, unknown>>} trimmed inspect document.
   */
  async inspect(alias, options) {
    const result = await this.pool.exec(
      alias,
      `docker inspect ${JSON.stringify(options.container)} 2>&1`,
      { timeoutMs: 15_000 },
    )
    assertOk(result, `inspect ${options.container ?? ''}`.trim())
    let parsed
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      throw new Error(`docker inspect ${options.container} did not return JSON: ${result.stdout.slice(0, 300)}`)
    }
    const row = Array.isArray(parsed) ? parsed[0] : parsed
    if (row === null || typeof row !== 'object') throw new Error(`docker inspect ${options.container} returned no container`)
    const state = row.State ?? {}
    const config = row.Config ?? {}
    const hostConfig = row.HostConfig ?? {}
    const network = row.NetworkSettings ?? {}
    return {
      name: String(row.Name ?? '').replace(/^\//, ''),
      image: config.Image,
      state: {
        status: state.Status,
        running: state.Running,
        exitCode: state.ExitCode,
        startedAt: state.StartedAt,
        finishedAt: state.FinishedAt,
        health: state.Health?.Status,
      },
      restart: { policy: hostConfig.RestartPolicy?.Name, maxRetries: hostConfig.RestartPolicy?.MaximumRetryCount },
      compose: {
        project: config.Labels?.['com.docker.compose.project'],
        service: config.Labels?.['com.docker.compose.service'],
        file: config.Labels?.['com.docker.compose.project.config_files'],
      },
      ports: Object.entries(network.Ports ?? {}).flatMap(([containerPort, bindings]) =>
        Array.isArray(bindings) && bindings.length > 0
          ? bindings.map(binding => `${binding.HostPort}->${containerPort}`)
          : [containerPort]),
      mounts: Array.isArray(row.Mounts)
        ? row.Mounts.slice(0, 8).map(mount => `${mount.Source}:${mount.Destination}`)
        : [],
    }
  }

  /**
   * List Compose projects known to the daemon.
   * @param {string} alias - host alias.
   * @returns {Promise<Record<string, string>[]>} trimmed projects.
   */
  async projects(alias) {
    const result = await this.pool.exec(alias, `docker compose ls --format json 2>/dev/null`, { timeoutMs: 15_000 })
    assertOk(result, 'compose ls')
    return parseJsonLines(result.stdout).map(trimProject)
  }

  /**
   * Run one Compose lifecycle action.
   * @param {string} alias - host alias.
   * @param {{action: 'up' | 'restart' | 'pull' | 'down' | 'config', projectDir?: string, service?: string, file?: string, timeoutMs?: number}} options - action and target.
   * @returns {Promise<{command: string, code: number | null, text: string}>} what ran and what it printed.
   */
  async compose(alias, options) {
    const file = options.file === undefined ? '' : ` -f ${JSON.stringify(options.file)}`
    const service = options.service === undefined ? '' : ` ${JSON.stringify(options.service)}`
    let command
    switch (options.action) {
      case 'up':
        command = `docker compose${file} up -d${service}`
        break
      case 'restart':
        command = `docker compose${file} restart${service}`
        break
      case 'pull':
        command = `docker compose${file} pull${service}`
        break
      case 'down':
        command = `docker compose${file} down`
        break
      case 'config':
        command = `docker compose${file} config`
        break
      default:
        throw new Error(`unsupported compose action "${String(options.action)}"`)
    }
    const result = await this.pool.exec(alias, `${command} 2>&1`, {
      timeoutMs: options.timeoutMs ?? 120_000,
      cwd: options.projectDir,
    })
    if (result.code !== 0 && result.code !== null) {
      const error = new SshError(`docker compose ${options.action} exited ${result.code}: ${(result.stdout || result.stderr).slice(0, 500)}`, 'DOCKER_FAILED')
      throw withSuggest(error, `docker compose ${options.action}`)
    }
    return { command: result.command, code: result.code, text: result.stdout || result.stderr }
  }
}
