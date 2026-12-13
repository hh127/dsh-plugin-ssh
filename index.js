/**
 * dsh-plugin-ssh — SSH console for DeepSeek Harness.
 *
 * Host-side entry. Wires the pool, guard, logger, profiler, telemetry, Docker
 * and SFTP services together, registers the five Agent tools and (when the host
 * exposes one) the `/ssh/api` route the sidebar widget talks to.
 *
 * Everything is lazy: applying the plugin opens no socket, reads no profile and
 * allocates nothing beyond the service objects. The first tool call or the
 * first API request is what wakes a host up.
 */

import { join } from 'node:path'
import { CommandGuard } from './src/guard.js'
import { CommandLogger } from './src/logger.js'
import { DockerService } from './src/docker.js'
import { HostStore } from './src/hosts.js'
import { JobStore } from './src/jobs.js'
import { KnownHosts } from './src/known-hosts.js'
import { Profiler } from './src/profiler.js'
import { SftpService } from './src/sftp.js'
import { SshPool } from './src/pool.js'
import { SshToolset, registerTools } from './src/tools.js'
import { Telemetry } from './src/telemetry.js'
import { TunnelService } from './src/tunnel.js'
import { registerApi } from './src/api.js'

/** Tool registration needs the tool service; the web route is optional. */
export const inject = ['tools']

/** Sweep interval for idle connections, in milliseconds. */
const SWEEP_INTERVAL_MS = 30_000

/**
 * Read one positive number from the config block.
 * @param {unknown} value - configured value.
 * @param {number} fallback - value to use when the config is unusable.
 * @param {number} [min] - smallest accepted value.
 * @returns {number} the resolved number.
 */
function positiveNumber(value, fallback, min = 1) {
  const number = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''))
  if (!Number.isFinite(number) || number < min) return fallback
  return number
}

/**
 * Mount the plugin.
 * @param {any} ctx - Cordis context.
 * @param {{idleTimeoutMinutes?: number, execTimeoutSeconds?: number, telemetryIntervalSeconds?: number, dockerIntervalSeconds?: number, maxChannelsPerHost?: number, channelWaitMs?: number, hostKeyPolicy?: 'tofu' | 'strict' | 'off', redact?: boolean, dshHome?: string}} [config] - row config from `cordis.patch.yml`.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const logger = ctx.get('logger') ?? console
  const store = new HostStore({ homeDir: config.dshHome })

  const idleTimeoutMs = positiveNumber(config.idleTimeoutMinutes, 5) * 60_000
  const execTimeoutSeconds = positiveNumber(config.execTimeoutSeconds, 15, 0.5)
  const telemetryIntervalMs = positiveNumber(config.telemetryIntervalSeconds, 8, 2) * 1000
  const dockerIntervalMs = positiveNumber(config.dockerIntervalSeconds, 45, 10) * 1000
  const maxChannelsPerHost = positiveNumber(config.maxChannelsPerHost, 8)
  const channelWaitMs = positiveNumber(config.channelWaitMs, 30_000, 100)

  const knownHosts = new KnownHosts({
    path: join(store.root, 'known_hosts.json'),
    policy: typeof config.hostKeyPolicy === 'string' ? config.hostKeyPolicy : 'tofu',
    logger,
  })
  const pool = new SshPool({ store, idleTimeoutMs, logger, maxChannelsPerHost, channelWaitMs, knownHosts })
  const redact = config.redact !== false
  const commandLogger = new CommandLogger({ store, redact })
  const guard = new CommandGuard({ resolveApproval: () => ctx.get('approval') })
  const profiler = new Profiler({ pool, store, logger })
  const telemetry = new Telemetry({ pool, store, dockerIntervalMs, logger })
  const docker = new DockerService({ pool, logger: commandLogger })
  const sftp = new SftpService({ pool })
  const jobs = new JobStore({ store, pool, logger: commandLogger, defaultTimeoutSeconds: execTimeoutSeconds })
  const tunnels = new TunnelService({ pool, logger })
  const toolset = new SshToolset({
    store,
    pool,
    guard,
    logger: commandLogger,
    profiler,
    telemetry,
    docker,
    sftp,
    jobs,
    tunnels,
    knownHosts,
    redact,
    defaultTimeoutSeconds: execTimeoutSeconds,
  })

  // Tools. `registerTools` returns the disposer list; `ctx.effect` runs it when
  // the row is unloaded or the profile shuts down.
  ctx.effect(() => registerTools({ tools: ctx.tools, toolset }), 'dsh-plugin-ssh:tools')

  // HTTP API for the sidebar widget. The web server may be registered after
  // this row, so wait for it the way the shipped plugins do: `ctx.inject` runs
  // the callback when the service is — or becomes — available.
  ctx.inject(['webServer'], webCtx => {
    webCtx.effect(
      () =>
        registerApi({
          webServer: webCtx.webServer,
          store,
          pool,
          telemetry,
          profiler,
          jobs,
          tunnels,
          knownHosts,
          docker,
          sftp,
          logger: {
            warn: message => logger.warn?.(message),
            readAudit: options => commandLogger.readAudit(options),
            recentHistory: options => commandLogger.recentHistory(options),
          },
          intervalMs: telemetryIntervalMs,
        }),
      'dsh-plugin-ssh:api',
    )
  })

  // Idle reaper: closes connections nothing has touched for `idleTimeoutMs`.
  // `unref()` keeps the timer from holding the process open on its own.
  const sweeper = setInterval(() => {
    pool.sweep().catch(error => logger.warn?.(`[ssh] idle sweep failed: ${error?.message ?? error}`))
  }, SWEEP_INTERVAL_MS)
  sweeper.unref?.()

  ctx.effect(
    () => async () => {
      clearInterval(sweeper)
      await jobs.close().catch(() => {})
      await tunnels.closeAll().catch(() => {})
      await pool.closeAll().catch(() => {})
    },
    'dsh-plugin-ssh:teardown',
  )

  logger.info?.('[ssh] plugin ready — no connections opened yet')
}
