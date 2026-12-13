/**
 * The five model-facing tools.
 *
 * Everything the agent can do over SSH goes through one of these:
 * `ssh_host` (inventory + cached profile), `ssh_exec` (shell), `ssh_docker`,
 * `ssh_file` (SFTP) and `ssh_history` (past output). Each returns a `{ text }`
 * value; the tool's `render` turns it into one text content block.
 * @module dsh-plugin-ssh/src/tools
 */

import { headTail, newId, toLines, formatBytes, shellQuote } from './util.js'
import { mdTable } from './render.js'
import { batchHeadline, batchRows, sampleOf } from './batch.js'
import { withSuggest } from './suggest.js'
import { describeJob, renderJobs } from './jobs.js'
import { GuardError, classify } from './guard.js'
import { renderProfile } from './profiler.js'
import { redactText } from './redact.js'
import { parseFingerprint, shortFingerprint } from './known-hosts.js'
import { SshError } from './pool.js'

/** Canonical output contract shared by every tool in this plugin. */
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: 'Model-facing result text.' },
  },
  required: ['text'],
  additionalProperties: false,
}

/**
 * Render open tunnels as a Markdown table.
 * @param {import('./tunnel.js').TunnelInfo[]} infos - tunnel descriptors.
 * @returns {string} Markdown table.
 */
function tunnelRows(infos) {
  return mdTable(infos.map((info) => ({
    id: info.id,
    host: info.alias,
    local: `${info.localHost}:${info.localPort}`,
    remote: `${info.remoteHost}:${info.remotePort}`,
    conns: info.connections,
    since: info.startedAt.slice(11, 19),
  })), [
    { key: 'id', label: 'Tunnel' },
    { key: 'host', label: 'Host', width: 12 },
    { key: 'local', label: 'Local', width: 22 },
    { key: 'remote', label: 'Remote', width: 26 },
    { key: 'conns', label: 'Conns', width: 6, align: 'right' },
    { key: 'since', label: 'Since', width: 10 },
  ])
}

/**
 * Render the canonical `{ text }` value as one content block, with secrets
 * masked unless redaction was turned off.
 * @param {unknown} _args - tool arguments (unused).
 * @param {{text?: string}} value - canonical value.
 * @param {{redact?: boolean}} [options] - redaction switch.
 * @returns {{type: 'text', text: string}[]} content blocks.
 */
function renderText(_args, value, options = {}) {
  const text = String(value?.text ?? '')
  return [{ type: 'text', text: options.redact === false ? text : redactText(text).text }]
}

/** Line/byte limits before output is spilled to a log file. */
const SPILL_LINES = 100
const SPILL_BYTES = 4 * 1024

/**
 * Compose the single-line status prefix for a command result.
 * @param {{host: string, code: number | null, signal?: string, durationMs: number}} info - result facts.
 * @returns {string} status line.
 */
function statusLine(info) {
  const exit = info.code === null ? (info.signal === undefined ? 'no exit code' : `killed by ${info.signal}`) : `exit ${info.code}`
  return `[${info.host}] ${exit} · ${info.durationMs}ms`
}

/**
 * The host half's shared services plus the tool factory.
 */
export class SshToolset {
  /**
   * @param {{store: import('./hosts.js').HostStore, pool: import('./pool.js').SshPool, guard: import('./guard.js').CommandGuard, logger: import('./logger.js').CommandLogger, profiler: import('./profiler.js').Profiler, telemetry: import('./telemetry.js').Telemetry, docker: import('./docker.js').DockerService, sftp: import('./sftp.js').SftpService, jobs?: import('./jobs.js').JobStore, tunnels?: import('./tunnel.js').TunnelService, knownHosts?: import('./known-hosts.js').KnownHosts, redact?: boolean, defaultTimeoutSeconds?: number}} options - wired services.
   */
  constructor(options) {
    this.store = options.store
    this.pool = options.pool
    this.guard = options.guard
    this.logger = options.logger
    this.profiler = options.profiler
    this.telemetry = options.telemetry
    this.docker = options.docker
    this.sftp = options.sftp
    this.jobs = options.jobs
    this.tunnels = options.tunnels
    this.knownHosts = options.knownHosts
    this.redact = options.redact !== false
    this.output = {
      schema: OUTPUT_SCHEMA,
      render: (args, value) => renderText(args, value, { redact: this.redact }),
    }
    this.defaultTimeoutSeconds = options.defaultTimeoutSeconds ?? 15
    /** @type {Map<string, string>} */
    this.virtualCwd = new Map()
  }

  /**
   * Pick the target host: the explicit argument, else the sidebar's selection.
   * @param {string | undefined} alias - requested host.
   * @returns {Promise<string>} configured alias.
   */
  async target(alias) {
    if (alias !== undefined && alias !== '') return (await this.store.require(alias)).alias
    const selected = await this.store.selected()
    if (selected === undefined) {
      throw new SshError(`no host selected and no defaultHost configured; add a host to ${this.store.configPath}`, 'SSH_NO_HOST')
    }
    return (await this.store.require(selected)).alias
  }

  /**
   * Current virtual cwd for a host.
   * @param {string} alias - host alias.
   * @returns {string} path, defaulting to the remote home directory.
   */
  cwdOf(alias) {
    return this.virtualCwd.get(alias) ?? '~'
  }

  /**
   * Run one guarded command and bound what the model sees.
   * @param {{alias: string, command: string, cwd?: string, timeoutSeconds?: number, toolName: string, exec: object}} request - execution request.
   * @returns {Promise<{text: string, code: number | null, logId?: string}>} rendered text plus facts.
   */
  async run(request) {
    const { alias, command, exec } = request
    const timeoutMs = Math.max(1, request.timeoutSeconds ?? this.defaultTimeoutSeconds) * 1000
    const cwd = request.cwd ?? this.virtualCwd.get(alias)
    /** @type {{level: string, reason?: string}} */
    let verdict = /** @type {{level: string, reason?: string}} */ ({})
    /** @type {string} */
    let approval = 'auto'
    try {
      const decision = await this.guard.check(command, {
        agent: /** @type {any} */ (exec).agent,
        toolName: request.toolName,
        callId: (/** @type {any} */ (exec).callId),
        signal: (/** @type {any} */ (exec).signal),
      })
      verdict = decision.verdict
      approval = decision.requestedApproval ? 'approved' : 'auto'
    } catch (error) {
      verdict = error instanceof GuardError ? error.verdict : classify(command)
      await this.logger
        .appendAudit({
          host: alias,
          command,
          verdict,
          approval: verdict.level === 'deny' ? 'blocked' : 'rejected',
          toolName: request.toolName,
          session: (/** @type {any} */ (exec).agent)?.sessionId,
        })
        .catch(() => undefined)
      throw error
    }
    const id = newId()
    /** @type {string | undefined} */
    let logId
    const started = Date.now()
    const result = await this.pool.exec(alias, command, {
      timeoutMs,
      cwd: cwd === undefined || cwd === '~' ? undefined : cwd,
      sink: () => {
        logId = id
        return this.logger.openLog(id).stream
      },
    })
    const durationMs = Date.now() - started
    if (request.cwd !== undefined) this.virtualCwd.set(alias, request.cwd)
    let body
    if (result.overflowed) {
      const excerpt = await this.logger.excerpt(logId ?? id)
      body = `… output was streamed to logs/${logId ?? id}.log (${formatBytes(result.totalBytes)}); read it with ssh_history action "read_log"\n${excerpt ?? ''}`
    } else if (Buffer.byteLength(result.stdout) > SPILL_BYTES || toLines(result.stdout).length > SPILL_LINES) {
      logId = id
      const sink = this.logger.openLog(id)
      await new Promise(resolve => sink.stream.end(result.stdout, () => resolve(undefined)))
      const trimmed = headTail(result.stdout)
      body = `${trimmed.text}… full output (${trimmed.totalLines} lines) in logs/${id}.log; read it with ssh_history action "read_log"\n`
    } else {
      body = result.stdout
    }
    const stderr = result.stderr.trim()
    const text = `${statusLine({ host: alias, code: result.code, signal: result.signal, durationMs })}\n${body}${stderr === '' ? '' : `\n--- stderr ---\n${stderr.slice(0, 2_000)}\n`}`
    await this.logger.append({
      host: alias,
      cwd: cwd ?? '~',
      command,
      exitCode: result.code,
      durationMs,
      logId: logId ?? (result.overflowed ? id : undefined),
      bytes: result.totalBytes,
      truncated: logId !== undefined || result.overflowed,
    }).catch(() => undefined)
    if (verdict.level !== 'allow' || approval !== 'auto') {
      await this.logger
        .appendAudit({
          host: alias,
          command,
          verdict,
          approval,
          toolName: request.toolName,
          session: (/** @type {any} */ (exec).agent)?.sessionId,
        })
        .catch(() => undefined)
    }
    return { text, code: result.code, logId: logId ?? (result.overflowed ? id : undefined) }
  }

  /**
   * Describe one host's inventory row.
   * @param {object} host - host row.
   * @param {boolean} [selected] - whether this host is the selected one.
   * @returns {Promise<{sel: string, alias: string, target: string, state: string, tags: string, key: string, summary: string}>} one table row.
   */
  async inventoryRow(host, selected = false) {
    const profile = await this.store.readProfile(host.alias)
    const live = this.pool.hasLive(host.alias)
    const state = live ? 'connected' : profile === undefined ? 'never-profiled' : 'cached'
    const facts = profile === undefined
      ? ''
      : `cpu${profile.cpu?.cores ?? '?'}c ram${profile.memory?.usedPct ?? '?'}% disk${profile.disk?.rootUsedPct ?? '?'}% docker ${profile.docker?.running ?? 0}/${profile.docker?.total ?? 0}`
    const key = this.knownHosts?.lookup(host.alias)
    return {
      sel: selected ? '*' : '',
      alias: host.alias,
      target: `${host.user}@${host.host}:${host.port}`,
      state,
      tags: host.tags.join(', '),
      key: key === undefined ? '—' : key.fingerprint.slice(0, 16),
      summary: [facts, host.note].filter((part) => part !== '').join(' · '),
    }
  }

  /**
   * Record a SFTP mutation in the audit trail.
   * @param {string} alias - host alias.
   * @param {{action: string, path?: string, local_path?: string, direction?: string}} args - tool arguments.
   * @param {object} exec - tool execution context.
   * @returns {Promise<void>} resolves after the audit line is queued.
   */
  async auditFile(alias, args, exec) {
    await this.logger
      .appendAudit({
        host: alias,
        command: `sftp ${args.action} ${args.path ?? ''}${args.local_path === undefined ? '' : ` <-> ${args.local_path}`}`.trim(),
        verdict: { level: 'confirm', reason: `file ${args.action}` },
        approval: 'user-initiated tool call',
        toolName: 'ssh_file',
        session: (/** @type {any} */ (exec))?.agent?.sessionId,
      })
      .catch(() => undefined)
  }

  /**
   * Build the five tool definitions.
   * @returns {object[]} `ToolDefinition` objects for `ctx.tools.register`.
   */
  definitions() {
    /** @type {any} */
    const self = this

    const sshHost = {
      name: 'ssh_host',
      description: [
        'SSH host inventory and environment profiles. Actions:',
        '- `list`: configured hosts with tags, connection state and a one-line summary.',
        '- `profile`: read the cached environment profile (OS, CPU/RAM/disk, Docker, Compose dirs, notes) WITHOUT opening a connection.',
        '- `refresh`: run one quick probe over SSH and update the cache (single merged script, <1s on a healthy host).',
        '- `note`: store an operator note on the host profile.',
        '- `trust`: accept a host key fingerprint for the host (adds it to known_hosts.json when the connect attempt reported SSH_HOST_KEY_UNKNOWN or SSH_HOST_KEY_MISMATCH; pass `fingerprint` to pin a specific key).',
        'Call `profile` before running commands on a host you have not used yet; it is cheap and usually enough.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'profile', 'refresh', 'note', 'trust'], description: 'Operation to perform.' },
          host: { type: 'string', description: 'Host alias from hosts.yaml. Omit to use the host selected in the sidebar.' },
          note: { type: 'string', description: 'For action=note: the note to persist on this host profile.' },
          fingerprint: { type: 'string', description: 'For action=trust: SHA256 fingerprint to pin. Omit to trust the fingerprint reported by the failed connection attempt.' },
          scope: { type: 'string', enum: ['full', 'light'], description: 'For action=refresh: "full" (default) also probes df and Docker; "light" only refreshes uptime/load/memory/cpu counters and keeps the previous disk and Docker fields.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: this.output,
      execute: async (args, exec) => {
        switch (args.action) {
          case 'list': {
            const hosts = await self.store.list()
            if (hosts.length === 0) {
              return {
                text: `No hosts configured. Create ${self.store.configPath} with a "hosts" list; see hosts.yaml.example in the plugin package.\n`,
              }
            }
            const selected = await self.store.selected()
            const rows = []
            for (const host of hosts) rows.push(await self.inventoryRow(host, host.alias === selected))
            return {
              text: `${hosts.length} host(s); * = selected\n${mdTable(rows, [
                { key: 'sel', label: '*' , width: 1 },
                { key: 'alias', label: 'alias', width: 24 },
                { key: 'target', label: 'target', width: 40 },
                { key: 'state', label: 'state', width: 14 },
                { key: 'tags', label: 'tags', width: 24 },
                { key: 'key', label: 'key', width: 18 },
                { key: 'summary', label: 'summary', width: 40 },
              ])}\n` }
          }
          case 'profile': {
            const alias = await self.target(args.host)
            let { profile, stale } = await self.profiler.read(alias)
            if (profile === undefined) {
              const refreshed = await self.profiler.refresh(alias)
              profile = refreshed.profile
              stale = false
            }
            return { text: renderProfile(/** @type {object} */ (profile), { stale }) }
          }
          case 'refresh': {
            const alias = await self.target(args.host)
            const scope = args.scope === 'light' ? 'light' : 'full'
            const { profile, ms } = await self.profiler.refresh(alias, { scope })
            return { text: `${renderProfile(profile)}(${ms}ms ${scope} probe)\n` }
          }
          case 'trust': {
            const alias = await self.target(args.host)
            if (self.knownHosts === undefined) throw new Error('host key verification is not available')
            const host = await self.store.require(alias)
            const pending = self.knownHosts.pendingOf(alias)
            const fingerprint = args.fingerprint ?? pending?.fingerprint
            if (fingerprint === undefined) {
              throw new Error(`nothing to trust for "${alias}": connect once so the host presents its key, then retry with an explicit "fingerprint"`)
            }
            if (pending !== undefined && parseFingerprint(fingerprint) !== pending.fingerprint) {
              throw new Error(`fingerprint for "${alias}" does not match the key the host presented (${pending.fingerprint}); pass the presented fingerprint or use the console's trust button`)
            }
            const record = await self.knownHosts.trust({
              alias,
              host: host.host,
              port: host.port,
              algo: pending?.algo ?? 'unknown',
              fingerprint,
            })
            return { text: `trusted ${alias} (${shortFingerprint(record.fingerprint)}) ${record.algo} · ${record.host}:${record.port} since ${record.addedAt}\n` }
          }
          case 'note': {
            const alias = await self.target(args.host)
            if (args.note === undefined) throw new Error('action=note needs "note"')
            const profile = await self.store.setNote(alias, args.note)
            return { text: renderProfile(/** @type {object} */ (profile), { stale: !self.pool.hasLive(alias) }) }
          }
          default:
            throw new Error(`unknown action "${String(args.action)}"`)
        }
      },
    }

    const sshExec = {
      name: 'ssh_exec',
      description: [
        'Run a shell command on a configured host over the pooled SSH connection.',
        'The remote shell is `sh` with TERM=dumb: do not start interactive or blocking commands',
        '(vim, nano, top, htop, less, tail -f, watch, or anything that waits for input).',
        'A per-host virtual working directory is remembered; pass `cwd` to change it.',
        'Output above ~1MB or 100 lines is written to a log file and only head/tail is returned with a log_id.',
        'Mutating commands (rm, mv, chmod, chown, reboot, systemctl stop/restart, docker stop/rm/down, …) require user approval;',
        'catastrophic commands (rm -rf /, mkfs, dd onto a block device) are refused outright.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run.' },
          host: { type: 'string', description: 'Host alias. Omit to use the selected host.' },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Run one read-only command on every host carrying any of these tags (fleet probe); mutually exclusive with host.',
          },
          background: {
            type: 'boolean',
            description: 'Start a background job instead of waiting: returns a job id immediately; poll it with ssh_history action "jobs".',
          },
          cwd: { type: 'string', description: 'Working directory for this command; remembered for the host.' },
          timeout: { type: 'number', description: `Timeout in seconds (default ${this.defaultTimeoutSeconds}).` },
        },
        required: ['command'],
        additionalProperties: false,
      },
      output: this.output,
      execute: async (args, exec) => {
        if (args.background === true) {
          if (Array.isArray(args.tags) && args.tags.length > 0) throw new Error('"background" cannot be combined with "tags"')
          if (self.jobs === undefined) throw new Error('background jobs are not available: the job store is not wired')
          const alias = await self.target(args.host)
          let approval = 'auto'
          try {
            const decision = await self.guard.check(args.command, {
              agent: /** @type {any} */ (exec).agent,
              toolName: 'ssh_exec',
              callId: (/** @type {any} */ (exec).callId),
              signal: (/** @type {any} */ (exec).signal),
            })
            approval = decision.requestedApproval ? 'approved' : 'auto'
          } catch (error) {
            await self.logger
              .appendAudit({
                host: alias,
                command: args.command,
                verdict: error instanceof GuardError ? error.verdict : classify(args.command),
                approval: 'rejected',
                toolName: 'ssh_exec',
                session: (/** @type {any} */ (exec).agent)?.sessionId,
              })
              .catch(() => undefined)
            throw error
          }
          const job = await self.jobs.start({
            alias,
            command: args.command,
            cwd: args.cwd,
            timeoutSeconds: args.timeout,
          })
          await self.logger.append({
            host: alias,
            cwd: args.cwd ?? '~',
            command: args.command,
            exitCode: null,
            durationMs: 0,
            logId: job.logId,
            bytes: 0,
            truncated: false,
            job: job.id,
          }).catch(() => undefined)
          if (approval !== 'auto') {
            await self.logger
              .appendAudit({ host: alias, command: args.command, verdict: classify(args.command), approval, toolName: 'ssh_exec', session: (/** @type {any} */ (exec).agent)?.sessionId })
              .catch(() => undefined)
          }
          return { text: `started ${describeJob(job)}\npoll with ssh_history action "jobs" (job_action "status" or "read"), or "kill" to stop it.` }
        }
        if (Array.isArray(args.tags) && args.tags.length > 0) {
          if (args.host !== undefined) throw new Error('"host" and "tags" are mutually exclusive; omit host to fan out')
          const verdict = classify(args.command)
          if (verdict.level !== 'allow') {
            throw new Error(
              `batch execution only allows read-only commands (this one looks like ${verdict.reason}); run it per host with "host"`,
            )
          }
          const hosts = await self.store.listByTags(args.tags)
          if (hosts.length === 0) throw new Error(`no host carries tags ${args.tags.join(', ')}`)
          const settled = await Promise.allSettled(
            hosts.map(async (host) => {
              const started = Date.now()
              try {
                const result = await self.run({
                  alias: host.alias,
                  command: args.command,
                  cwd: args.cwd,
                  timeoutSeconds: args.timeout,
                  toolName: 'ssh_exec',
                  exec,
                })
                return {
                  alias: host.alias,
                  ok: result.code === 0,
                  code: result.code,
                  ms: Date.now() - started,
                  sample: sampleOf(result.text),
                  logId: result.logId,
                }
              } catch (error) {
                return {
                  alias: host.alias,
                  ok: false,
                  code: null,
                  ms: Date.now() - started,
                  sample: sampleOf(error instanceof Error ? error.message : String(error)),
                }
              }
            }),
          )
          const rows = settled.map((entry, index) => (entry.status === 'fulfilled'
            ? entry.value
            : { alias: hosts[index].alias, ok: false, code: null, ms: 0, sample: 'unexpected failure' }))
          return { text: `${batchHeadline(rows)}\n${batchRows(rows)}` }
        }
        const alias = await self.target(args.host)
        const result = await self.run({
          alias,
          command: args.command,
          cwd: args.cwd,
          timeoutSeconds: args.timeout,
          toolName: 'ssh_exec',
          exec,
        })
        return { text: result.text }
      },
    }

    const sshDocker = {
      name: 'ssh_docker',
      description: [
        'Docker and Compose operations on a host, with JSON-trimmed answers (no raw `docker ps` noise).',
        'Actions: `ps` (containers), `logs` (tail of one container, timestamps on),',
        '`stats` (one non-streaming snapshot), `compose` (lifecycle), `inspect` (one container, trimmed).',
        'Compose accepts project_dir and/or a compose file, plus an optional service.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['ps', 'logs', 'stats', 'compose', 'inspect'], description: 'Operation to perform.' },
          host: { type: 'string', description: 'Host alias. Omit to use the selected host.' },
          container: { type: 'string', description: 'Container name or id (logs/inspect; optional filter for stats).' },
          tail: { type: 'number', description: 'For action=logs: lines to tail (default 100).' },
          all: { type: 'boolean', description: 'For action=ps: include stopped containers.' },
          compose_action: { type: 'string', enum: ['up', 'restart', 'pull', 'down', 'config'], description: 'For action=compose.' },
          project_dir: { type: 'string', description: 'For action=compose: directory holding docker-compose.yml.' },
          file: { type: 'string', description: 'For action=compose: compose file path.' },
          service: { type: 'string', description: 'For action=compose: restrict to one service.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: this.output,
      execute: async (args, exec) => {
        const alias = await self.target(args.host)
        if (args.action === 'ps') {
          const result = await self.docker.ps(alias, { all: args.all === true })
          await self.logger.append({ host: alias, command: 'docker ps', exitCode: 0, durationMs: 0 }).catch(() => undefined)
          return {
            text: `[${alias}] docker ps · ${result.running}/${result.total} running\n${mdTable(result.containers, [
              { key: 'Names', label: 'Name', width: 34 },
              { key: 'State', label: 'State', width: 10 },
              { key: 'Status', label: 'Status', width: 28 },
              { key: 'Image', label: 'Image', width: 36 },
            ], { empty: 'no containers' })}\n` }
        }
        if (args.action === 'logs') {
          if (args.container === undefined) throw new Error('action=logs needs "container"')
          const result = await self.docker.logs(alias, {
            container: args.container, tail: args.tail, since: args.since, timestamps: args.timestamps,
          })
          if (result.logId !== undefined) {
            return {
              text: `[${alias}] docker logs ${args.container} · ${result.totalLines} lines · full in logs/${result.logId}.log\n${result.text}`,
            }
          }
          return { text: `[${alias}] docker logs ${args.container}\n${result.text}` }
        }
        if (args.action === 'stats') {
          const containers = args.container === undefined ? [] : [args.container]
          const rows = await self.docker.stats(alias, { containers })
          return {
            text: `[${alias}] docker stats --no-stream\n${mdTable(rows, [
              { key: 'Name', label: 'Name', width: 30 },
              { key: 'CPUPerc', label: 'CPU', width: 8, align: 'right' },
              { key: 'MemUsage', label: 'Mem', width: 20, align: 'right' },
              { key: 'MemPerc', label: 'Mem%', width: 8, align: 'right' },
              { key: 'NetIO', label: 'Net I/O', width: 20 },
            ], { empty: 'no containers' })}\n` }
        }
        if (args.action === 'compose') {
          if (args.compose_action === undefined) throw new Error('action=compose needs "compose_action"')
          const command = ['docker', 'compose', args.compose_action, args.file ?? '', args.service ?? ''].filter(part => part !== '').join(' ')
          await self.guard.check(command, {
            agent: /** @type {any} */ (exec).agent,
            toolName: 'ssh_docker',
            callId: /** @type {any} */ (exec).callId,
            signal: /** @type {any} */ (exec).signal,
          })
          const result = await self.docker.compose(alias, {
            action: args.compose_action,
            projectDir: args.project_dir,
            file: args.file,
            service: args.service,
          })
          await self.logger.append({ host: alias, cwd: args.project_dir, command: result.command, exitCode: result.code, durationMs: 0 }).catch(() => undefined)
          const text = result.text.trim()
          return { text: `[${alias}] ${result.command} · exit ${result.code ?? '?'}\n${text.slice(0, 4_000)}\n` }
        }
        if (args.action === 'inspect') {
          if (args.container === undefined) throw new Error('action=inspect needs "container"')
          const info = await self.docker.inspect(alias, { container: args.container })
          return { text: `${JSON.stringify(info, undefined, 2)}\n` }
        }
        throw new Error(`unknown action "${String(args.action)}"`)
      },
    }

    const sshFile = {
      name: 'ssh_file',
      description: [
        'File operations over SFTP on a configured host.',
        'Actions: `list` (directory), `read` (text file, line-paginated, binaries refused),',
        '`write` (replace a file; the previous version is kept as <path>.bak),',
        '`patch` (replace an exact snippet; also backs up), `transfer` (stream a local<->remote file).',
        'Use `read` with start/end for large files; download big or binary files with `transfer`.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'read', 'write', 'patch', 'transfer'], description: 'Operation to perform.' },
          host: { type: 'string', description: 'Host alias. Omit to use the selected host.' },
          path: { type: 'string', description: 'Remote path (file, or directory for list).' },
          content: { type: 'string', description: 'For action=write: full new file contents.' },
          find: { type: 'string', description: 'For action=patch: exact text to replace.' },
          replace: { type: 'string', description: 'For action=patch: replacement text.' },
          expected: { type: 'number', description: 'For action=patch: required occurrence count; fails instead of guessing.' },
          direction: { type: 'string', enum: ['upload', 'download'], description: 'For action=transfer.' },
          local_path: { type: 'string', description: 'For action=transfer: local file path.' },
          resume: { type: 'boolean', description: 'For action=transfer: continue a partial upload/download from the current size instead of restarting.' },
          start: { type: 'number', description: 'For action=read: first line (1-based).' },
          end: { type: 'number', description: 'For action=read: last line (inclusive).' },
          max_lines: { type: 'number', description: 'For action=read: hard line cap (default 400).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: this.output,
      execute: async (args, exec) => {
        const alias = await self.target(args.host)
        if (args.action === 'list') {
          if (args.path === undefined) throw new Error('action=list needs "path"')
          const entries = await self.sftp.list(alias, args.path)
          return {
            text: `[${alias}] ${args.path} · ${entries.length} entries\n${mdTable(entries.map((entry) => ({ ...entry, name: entry.type === 'dir' ? `${entry.name}/` : entry.name, size: entry.type === 'dir' ? '—' : formatBytes(entry.size) })), [
              { key: 'type', label: 'Type', width: 6 },
              { key: 'size', label: 'Size', width: 10, align: 'right' },
              { key: 'modified', label: 'Mtime', width: 20 },
              { key: 'name', label: 'Name', width: 60 },
            ], { empty: 'directory is empty' })}\n` }
        }
        if (args.action === 'read') {
          if (args.path === undefined) throw new Error('action=read needs "path"')
          const page = await self.sftp.read(alias, args.path, { start: args.start, end: args.end, maxLines: args.max_lines })
          const range = `${page.totalLines} lines, ${formatBytes(page.size)}`
          const note = page.truncated ? `\n… more lines exist; raise max_lines or use start/end\n` : '\n'
          return { text: `[${alias}] ${args.path} · ${range}\n${page.lines.map((line, index) => `${index + (args.start ?? 1)}| ${line}`).join('\n')}${note}` }
        }
        if (args.action === 'write') {
          if (args.path === undefined || args.content === undefined) throw new Error('action=write needs "path" and "content"')
          const written = await self.sftp.write(alias, args.path, args.content)
          await self.auditFile(alias, args, exec)
          return { text: `[${alias}] wrote ${written.bytes} bytes to ${written.path}${written.backup === undefined ? '' : ` (previous version: ${written.backup})`}\n` }
        }
        if (args.action === 'patch') {
          if (args.path === undefined || args.find === undefined || args.replace === undefined) {
            throw new Error('action=patch needs "path", "find" and "replace"')
          }
          const patched = await self.sftp.patch(alias, { path: args.path, find: args.find, replace: args.replace, expected: args.expected })
          await self.auditFile(alias, args, exec)
          return { text: `[${alias}] patched ${patched.replaced} occurrence(s) in ${patched.path}${patched.backup === undefined ? '' : ` (backup ${patched.backup})`}\n` }
        }
        if (args.action === 'transfer') {
          if (args.path === undefined || args.local_path === undefined || args.direction === undefined) {
            throw new Error('action=transfer needs "path", "local_path" and "direction"')
          }
          const moved = await self.sftp.transfer(alias, { direction: args.direction, localPath: args.local_path, remotePath: args.path, resume: args.resume === true })
          await self.auditFile(alias, args, exec)
          const resumeNote = moved.resumedFrom > 0 ? ` (resumed at ${formatBytes(moved.resumedFrom)} of ${formatBytes(moved.totalBytes)})` : ''
          return { text: `[${alias}] ${moved.direction} ${formatBytes(moved.bytes)} between ${moved.localPath} and ${moved.remotePath}${resumeNote}\n` }
        }
        throw new Error(`unknown action "${String(args.action)}"`)
      },
    }

    const sshHistory = {
      name: 'ssh_history',
      description: [
        'Read what this plugin already ran and stored.',
        '`search`: find past commands by host and keyword (newest first).',
        '`read_log`: page a spilled output file by id, optionally filtering with a JS/C++-style regex.',
        '`audit`: recent mutation decisions (verdict + approval) for a day, newest first.',
        '`jobs`: background jobs started with ssh_exec background=true (list/status/read/kill/remove).',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['search', 'read_log', 'audit', 'jobs'], description: 'Operation to perform.' },
          job_action: { type: 'string', enum: ['list', 'status', 'read', 'kill', 'remove'], description: 'For action=jobs: what to do (default list).' },
          job_id: { type: 'string', description: 'For action=jobs: job id (status/read/kill/remove).' },
          host: { type: 'string', description: 'For search: restrict to one host.' },
          query: { type: 'string', description: 'For search: keyword in command or cwd.' },
          limit: { type: 'number', description: 'For search: max records (default 15).' },
          log_id: { type: 'string', description: 'For read_log: id shown next to a spilled output.' },
          start: { type: 'number', description: 'For read_log: first line (1-based).' },
          end: { type: 'number', description: 'For read_log: last line (inclusive).' },
          pattern: { type: 'string', description: 'For read_log: keep only lines matching this regex.' },
          max_lines: { type: 'number', description: 'For read_log: hard line cap (default 200).' },
          day: { type: 'string', description: 'For audit: day as YYYY-MM-DD (default today).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: this.output,
      execute: async (args) => {
        if (args.action === 'search') {
          const records = await self.logger.search({ host: args.host, query: args.query, limit: args.limit })
          if (records.length === 0) return { text: 'no matching history\n' }
          return {
            text: `${records.length} record(s), newest first\n${mdTable(records.map((record) => ({
              time: String(record.timestamp ?? '').slice(11, 19) || String(record.timestamp ?? ''),
              host: record.host,
              exit: record.exitCode ?? '?',
              duration: `${record.durationMs ?? 0}ms`,
              log: record.logId ?? '',
              command: String(record.command ?? ''),
            })), [
              { key: 'time', label: 'Time', width: 10 },
              { key: 'host', label: 'Host', width: 12 },
              { key: 'exit', label: 'Exit', width: 5, align: 'right' },
              { key: 'duration', label: 'Cost', width: 8, align: 'right' },
              { key: 'log', label: 'Log', width: 10 },
              { key: 'command', label: 'Command', width: 60 },
            ])}\n` }
        }
        if (args.action === 'read_log') {
          if (args.log_id === undefined) throw new Error('action=read_log needs "log_id"')
          try {
            const page = await self.logger.readLog(args.log_id, { start: args.start, end: args.end, pattern: args.pattern, maxLines: args.max_lines })
            const heading = `log ${args.log_id} · ${page.totalLines} lines · ${page.matched} matched`
            const note = page.truncated ? '\n… truncated; narrow with start/end/pattern\n' : '\n'
            return { text: `${heading}\n${page.lines.join('\n')}${note}` }
          } catch (error) {
            throw new SshError(`log "${args.log_id}" is not readable: ${error instanceof Error ? error.message : String(error)}`, 'SSH_NO_LOG')
          }
        }
        if (args.action === 'jobs') {
          if (self.jobs === undefined) throw new Error('background jobs are not available: the job store is not wired')
          const jobAction = args.job_action ?? 'list'
          if (jobAction === 'list') {
            const jobs = await self.jobs.list({ host: args.host, limit: 20 })
            return { text: `${jobs.length} job(s), newest first\n${renderJobs(jobs)}\n` }
          }
          if (args.job_id === undefined) throw new Error(`action=jobs job_action=${jobAction} needs "job_id"`)
          if (jobAction === 'status') {
            const job = await self.jobs.status(args.job_id)
            if (job === undefined) throw new Error(`job "${args.job_id}" is not known`)
            return { text: describeJob(job) + '\n' }
          }
          if (jobAction === 'read') {
            const page = await self.jobs.read(args.job_id, { start: args.start, end: args.end, pattern: args.pattern, maxLines: args.max_lines })
            if (page === undefined) throw new Error(`job "${args.job_id}" has no output file`)
            const note = page.truncated ? '\n… truncated; narrow with start/end/pattern\n' : '\n'
            return { text: `job ${args.job_id} · ${page.totalLines} lines · ${page.matched} matched\n${page.lines.join('\n')}${note}` }
          }
          if (jobAction === 'kill') {
            const killed = await self.jobs.kill(args.job_id)
            return { text: killed ? `sent TERM to job ${args.job_id}\n` : `job ${args.job_id} is not running\n` }
          }
          if (jobAction === 'remove') {
            await self.jobs.remove(args.job_id)
            return { text: `removed job ${args.job_id}\n` }
          }
          throw new Error(`unknown job_action "${jobAction}"`)
        }
        if (args.action === 'audit') {
          const entries = await self.logger.readAudit({ day: args.day, limit: args.limit })
          if (entries.length === 0) return { text: 'no audit entries\n' }
          return {
            text: `${entries.length} audit entr${entries.length === 1 ? 'y' : 'ies'}, newest first\n${mdTable(entries.map((entry) => ({
              time: String(entry.timestamp ?? '').slice(11, 19) || String(entry.timestamp ?? ''),
              host: entry.host,
              level: entry.verdict?.level ?? '?',
              approval: entry.approval ?? '?',
              tool: entry.toolName ?? '',
              command: String(entry.command ?? ''),
            })), [
              { key: 'time', label: 'Time', width: 10 },
              { key: 'host', label: 'Host', width: 12 },
              { key: 'level', label: 'Verdict', width: 8 },
              { key: 'approval', label: 'Approval', width: 16 },
              { key: 'tool', label: 'Tool', width: 10 },
              { key: 'command', label: 'Command', width: 60 },
            ])}\n` }
        }
        throw new Error(`unknown action "${String(args.action)}"`)
      },
    }

    const sshTunnel = {
      name: 'ssh_tunnel',
      description: [
        'Local port forwarding over the pooled connection (like `ssh -L`).',
        '`open`: listen on 127.0.0.1:<local_port> (0 = pick a free port) and forward each accepted connection to remote_host:remote_port from the host.',
        '`list`: open tunnels; `close`: one tunnel by id; `close_all`: every tunnel (optionally one host).',
        'Tunnels bind to loopback unless local_host is given explicitly, and die with the DSH process.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['open', 'list', 'close', 'close_all'], description: 'Operation to perform.' },
          host: { type: 'string', description: 'Host alias to open/close tunnels on. Omit to use the selected host.' },
          remote_host: { type: 'string', description: 'For open: address the host should reach (default 127.0.0.1).' },
          remote_port: { type: 'number', description: 'For open: remote port to forward to.' },
          local_port: { type: 'number', description: 'For open: local port to listen on (default 0 = ephemeral).' },
          local_host: { type: 'string', description: 'For open: bind address (default 127.0.0.1; 0.0.0.0 exposes the tunnel).' },
          tunnel_id: { type: 'string', description: 'For close: id returned by open.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: this.output,
      execute: async (args) => {
        if (self.tunnels === undefined) throw new Error('port forwarding is not available: the tunnel service is not wired')
        if (args.action === 'open') {
          if (typeof args.remote_port !== 'number') throw new Error('"open" needs remote_port')
          const alias = await self.target(args.host)
          const info = await self.tunnels.open(alias, {
            remoteHost: args.remote_host,
            remotePort: args.remote_port,
            localPort: args.local_port,
            localHost: args.local_host,
          })
          return {
            text: `opened tunnel ${info.id}\n${tunnelRows([info])}\nlocal address: ${info.localHost}:${info.localPort} -> ${alias} -> ${info.remoteHost}:${info.remotePort}\n`,
          }
        }
        if (args.action === 'list') {
          const alias = args.host === undefined ? undefined : (await self.target(args.host))
          const infos = self.tunnels.list(alias)
          return { text: `${infos.length} open tunnel(s)\n${infos.length === 0 ? '' : tunnelRows(infos)}\n` }
        }
        if (args.action === 'close') {
          if (typeof args.tunnel_id !== 'string') throw new Error('"close" needs tunnel_id')
          const closed = await self.tunnels.close(args.tunnel_id)
          return { text: closed ? `closed tunnel ${args.tunnel_id}\n` : `tunnel ${args.tunnel_id} is not open\n` }
        }
        if (args.action === 'close_all') {
          const alias = args.host === undefined ? undefined : (await self.target(args.host))
          const closed = await self.tunnels.closeAll(alias)
          return { text: `closed ${closed} tunnel(s)${alias === undefined ? '' : ` on ${alias}`}\n` }
        }
        throw new Error(`unknown action "${String(args.action)}"`)
      },
    }

    const definitions = [sshHost, sshExec, sshDocker, sshFile, sshHistory, sshTunnel]
    // Every tool failure gets a fix hint (util.suggest) exactly once, so the
    // model can correct itself instead of repeating the same call.
    return definitions.map((definition) => ({
      ...definition,
      execute: async (args, exec) => {
        try {
          return await definition.execute(args, exec)
        } catch (error) {
          throw withSuggest(error, `${definition.name} ${String(args?.action ?? '')}`.trim())
        }
      },
    }))
  }
}

/**
 * Register every tool on the tools service.
 * @param {{tools: any, toolset: SshToolset}} options - service and toolset.
 * @returns {() => void} disposer that unregisters every tool.
 */
export function registerTools(options) {
  /** @type {Array<() => void>} */
  const disposers = []
  for (const definition of options.toolset.definitions()) {
    const dispose = options.tools.register(definition)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {}
    }
  }
}

export { GuardError, SshError, classify, shellQuote }
