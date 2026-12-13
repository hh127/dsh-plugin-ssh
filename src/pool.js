/**
 * The SSH connection pool.
 *
 * One TCP/SSH connection per configured host, opened lazily on the first
 * operation and reused by every later `exec`, SFTP request and telemetry sample
 * through fresh channels on that connection — no `child_process` calls to the
 * system `ssh`, no second handshake per command, no idle connections for hosts
 * nobody touches.
 *
 * Memory is bounded on purpose: output is collected into a 64 KB head window
 * and a rolling 64 KB tail window. Past 1 MB the stream is handed to a caller
 * supplied sink (the log file) and buffering stops, so a runaway `yes` cannot
 * exhaust the host process.
 * @module dsh-plugin-ssh/src/pool
 */

import { existsSync, readFileSync } from 'node:fs'
import ssh2 from 'ssh2'
import { HostKeyError, algorithmOf } from './known-hosts.js'
import { withSuggest } from './suggest.js'
import { shellQuote } from './util.js'

const { Client } = ssh2

/** Bytes retained from the start of the output. */
const HEAD_BYTES = 64 * 1024
/** Bytes retained from the end of the output. */
const TAIL_BYTES = 64 * 1024
/** Above this many output bytes the stream goes to the sink instead of memory. */
export const SPILL_BYTES = 1024 * 1024
/** Bytes retained from stderr before the rest is dropped. */
const STDERR_BYTES = 16 * 1024
/** Channels one host may run at once (ssh2 opens one channel per exec/SFTP). */
const DEFAULT_MAX_CHANNELS = 8
/** How long a caller waits for a free channel before `SSH_BUSY`. */
const DEFAULT_CHANNEL_WAIT_MS = 30_000

/**
 * Wrap a command so the REMOTE side honours the timeout too.
 *
 * The local timer can only stop waiting; it leaves the remote process running.
 * `timeout -k 2` terminates it after the budget and escalates to SIGKILL after a
 * short grace period. Hosts without coreutils fall back to the unwrapped
 * command (the local timer still returns, the remote process may linger).
 * @param {string} command - raw remote command.
 * @param {number} timeoutMs - local budget in milliseconds.
 * @returns {string} command that cannot outlive the budget on the remote side.
 */
export function wrapWithTimeout(command, timeoutMs) {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000))
  const quoted = shellQuote(command)
  return `if command -v timeout >/dev/null 2>&1; then timeout -k 2 ${seconds} sh -c ${quoted}; else sh -c ${quoted}; fi`
}

/**
 * An error raised for an SSH-level failure, carrying a stable code so tools can
 * report a short, actionable message.
 */
export class SshError extends Error {
  /**
   * @param {string} message - model-facing explanation.
   * @param {string} code - stable code such as `SSH_TIMEOUT`.
   * @param {{cause?: unknown}} [options] - original failure.
   */
  constructor(message, code, options = {}) {
    super(message, options)
    this.name = 'SshError'
    this.code = code
  }
}

/**
 * Turn a host row into `ssh2` connect options, resolving secrets at connect
 * time only.
 *
 * Precedence is deliberate: a key file wins (it needs no stored secret), then a
 * password saved in the console, then the `passwordEnv` variable. ssh2 itself
 * falls back from the key to the password, which is what hosts with a
 * passphrase-protected key plus a login password need.
 * @param {object} host - normalized host row.
 * @param {{hostVerifier?: (key: Buffer) => boolean}} [trust] - host-key check, when enabled.
 * @param {import('./secrets.js').SecretStore} [secrets] - console-saved passwords.
 * @returns {Promise<Record<string, unknown>>} connect options.
 */
async function connectOptions(host, trust = {}, secrets) {
  const options = {
    host: host.host,
    port: host.port,
    username: host.user,
    readyTimeout: 20_000,
    keepaliveInterval: 20_000,
    keepaliveCountMax: 3,
    algorithms: undefined,
  }
  if (host.keyPath !== undefined) {
    // ssh2 wants the key material, not the path, so read it here. A missing
    // file is reported as a config problem rather than a parse failure.
    if (!existsSync(host.keyPath)) {
      throw new SshError(
        `host "${host.alias}" points keyPath at "${host.keyPath}", which does not exist`,
        'SSH_NO_KEY_FILE',
      )
    }
    options.privateKey = readFileSync(host.keyPath)
  }
  if (host.passphraseEnv !== undefined) {
    const passphrase = process.env[host.passphraseEnv]
    if (passphrase === undefined || passphrase === '') {
      throw new SshError(
        `host "${host.alias}" expects its key passphrase in $${host.passphraseEnv}, which is not set in the DSH process`,
        'SSH_NO_SECRET',
      )
    }
    options.passphrase = passphrase
  }
  if (secrets !== undefined) {
    try {
      const stored = await secrets.get(host.alias)
      if (stored !== undefined && stored !== '') options.password = stored
    } catch (error) {
      // A stored password that cannot be opened is a configuration problem the
      // user can fix in the console; say so instead of failing the handshake.
      const detail = error instanceof Error ? error.message : String(error)
      throw new SshError(
        `host "${host.alias}" has a saved password that could not be used: ${detail}`,
        'SSH_SECRET_LOCKED',
        { cause: error },
      )
    }
  }
  if (host.passwordEnv !== undefined) {
    const password = process.env[host.passwordEnv]
    if (password !== undefined && password !== '') {
      // A password typed in the console is more recent than an env var, so it wins.
      if (options.password === undefined) options.password = password
    } else if (options.password === undefined) {
      throw new SshError(
        `host "${host.alias}" expects its password in $${host.passwordEnv}, which is not set in the DSH process`,
        'SSH_NO_SECRET',
      )
    }
  }
  if (options.privateKey === undefined && options.password === undefined) {
    throw new SshError(
      `host "${host.alias}" has no credential: set "keyPath", save a password in the console, or point "passwordEnv" at an environment variable`,
      'SSH_NO_CREDENTIAL',
    )
  }
  if (trust.hostVerifier !== undefined) options.hostVerifier = trust.hostVerifier
  return options
}

/**
 * Give ssh2's bare "All configured authentication methods failed" a stable code
 * and a remedy; that message is what a wrong saved password produces.
 * @param {unknown} error - failure raised by the client.
 * @returns {unknown} the original error, or a coded SshError.
 */
function explainConnectFailure(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (!/authentication methods failed/i.test(message)) return error
  return new SshError(
    '认证失败：服务器拒绝了这组凭据。可在侧边栏 SSH 面板 →「主机配置」重新填写密码，或检查 keyPath / passwordEnv。',
    'SSH_AUTH_FAILED',
    { cause: error },
  )
}

/**
 * Create one multiplexed connection per host.
 */
export class SshPool {
  /**
   * @param {{store: import('./hosts.js').HostStore, secrets?: import('./secrets.js').SecretStore, idleTimeoutMs?: number, keepaliveIntervalMs?: number, maxChannelsPerHost?: number, channelWaitMs?: number, knownHosts?: import('./known-hosts.js').KnownHosts, logger?: {info: Function, warn: Function}}} options - pool wiring.
   */
  constructor(options) {
    this.store = options.store
    this.secrets = options.secrets
    this.logger = options.logger
    this.knownHosts = options.knownHosts
    this.idleTimeoutMs = options.idleTimeoutMs ?? 5 * 60_000
    this.maxChannelsPerHost = Math.max(1, options.maxChannelsPerHost ?? DEFAULT_MAX_CHANNELS)
    this.channelWaitMs = Math.max(100, options.channelWaitMs ?? DEFAULT_CHANNEL_WAIT_MS)
    /** @type {Map<string, {host: object, client: ssh2.Client, ready: boolean, connecting?: Promise<void>, lastUsed: number, inflight: number, closed: boolean, sftp?: Promise<ssh2.SFTPWrapper>, sftpRelease?: () => void, channels: {active: number, waiters: any[]}}>} */
    this.entries = new Map()
    /** @type {Map<string, number>} */
    this.lastSamples = new Map()
  }

  /**
   * Take one channel slot on a host, waiting while the host is saturated.
   * @param {string} alias - host alias.
   * @returns {Promise<() => void>} release function; call it exactly once.
   */
  async #acquire(alias) {
    const entry = this.entries.get(alias)
    if (entry === undefined || entry.closed) {
      throw new SshError(`connection to "${alias}" is not open`, 'SSH_CLOSED')
    }
    const channels = entry.channels
    if (channels.active < this.maxChannelsPerHost) {
      channels.active += 1
      return () => this.#release(entry)
    }
    return new Promise((resolve, reject) => {
      /** @type {any} */
      const waiter = { resolve, reject, timer: undefined }
      waiter.timer = setTimeout(() => {
        channels.waiters = channels.waiters.filter(item => item !== waiter)
        reject(new SshError(
          `"${alias}" is already running ${this.maxChannelsPerHost} commands; waited ${this.channelWaitMs}ms for a free channel — run fewer commands in parallel or raise maxChannelsPerHost`,
          'SSH_BUSY',
        ))
      }, this.channelWaitMs)
      channels.waiters.push(waiter)
    })
  }

  /**
   * Hand a released slot to the oldest waiter, or shrink the active count.
   * @param {any} entry - pool entry owning the channel.
   * @returns {void}
   */
  #release(entry) {
    const channels = entry.channels
    const next = channels.waiters.shift()
    if (next !== undefined) {
      clearTimeout(next.timer)
      next.resolve(() => this.#release(entry))
      return
    }
    channels.active = Math.max(0, channels.active - 1)
  }

  /**
   * Run `work` while holding one channel slot on a host.
   * @template T
   * @param {string} alias - host alias.
   * @param {() => Promise<T>} work - channel-using operation.
   * @returns {Promise<T>} the work result.
   */
  async withChannel(alias, work) {
    const release = await this.#acquire(alias)
    try {
      return await work()
    } finally {
      release()
    }
  }

  /**
   * Current pool state, for diagnostics and the UI.
   * @returns {{alias: string, ready: boolean, lastUsed: number, inflight: number, channels: number}[]} one row per live entry.
   */
  stats() {
    return [...this.entries.values()].map(entry => ({
      alias: entry.host.alias,
      ready: entry.ready && !entry.closed,
      lastUsed: entry.lastUsed,
      inflight: entry.inflight,
      channels: entry.channels.active,
    }))
  }

  /**
   * Whether a usable connection already exists — the check behind the UI's
   * "never wake a sleeping host just to redraw" rule.
   * @param {string} alias - host alias.
   * @returns {boolean} true when a connection is ready.
   */
  hasLive(alias) {
    const entry = this.entries.get(alias)
    return entry !== undefined && entry.ready && !entry.closed
  }

  /**
   * Open (or reuse) the connection for one host.
   * @param {string} alias - host alias.
   * @returns {Promise<ssh2.Client>} the connected client.
   */
  async connection(alias) {
    const existing = this.entries.get(alias)
    if (existing !== undefined && existing.ready && !existing.closed) return existing.client
    if (existing !== undefined && existing.connecting !== undefined) {
      await existing.connecting
      return existing.client
    }
    const host = await this.store.require(alias)
    const secretStore = this.secrets ?? this.store?.secrets
    const policy = host.hostKeyPolicy ?? this.knownHosts?.policy ?? 'off'
    /** @type {import('./known-hosts.js').HostKeyError | undefined} */
    let keyFailure
    /** @type {((key: Buffer) => boolean) | undefined} */
    let hostVerifier
    if (this.knownHosts !== undefined && policy !== 'off') {
      const knownHosts = this.knownHosts
      await knownHosts.load()
      hostVerifier = (key) => {
        const verdict = knownHosts.check(alias, host.host, host.port, key)
        if (verdict.state === 'ok') return true
        if (verdict.state === 'new') {
          if (policy === 'strict') {
            keyFailure = new HostKeyError(
              `host "${alias}" (${host.host}:${host.port}) is not trusted yet and hostKeyPolicy is "strict"; run ssh_host action="trust" with ${verdict.fingerprint}`,
              'SSH_HOST_KEY_UNKNOWN',
              { actual: verdict.fingerprint },
            )
            return false
          }
          // TOFU: remember the key after the session is up, never before.
          knownHosts
            .trust({ alias, host: host.host, port: host.port, algo: algorithmOf(key), fingerprint: verdict.fingerprint })
            .then(() => this.logger?.info?.(`[ssh] trusted host key ${verdict.fingerprint} for "${alias}"`))
            .catch((error) => this.logger?.warn?.(`[ssh] could not save the host key for "${alias}": ${error instanceof Error ? error.message : String(error)}`))
          return true
        }
        keyFailure = new HostKeyError(
          `host "${alias}" (${host.host}:${host.port}) presented ${verdict.fingerprint}, but the trusted key is ${verdict.record?.fingerprint}; the host may have been rebuilt or impersonated (run ssh_host action="trust" after verifying it out of band)`,
          'SSH_HOST_KEY_MISMATCH',
          { expected: verdict.record?.fingerprint, actual: verdict.fingerprint },
        )
        return false
      }
    }
    // Resolved before the entry exists: a missing or unreadable credential
    // fails the call without leaving a half-open pool entry behind.
    const options = await connectOptions(host, { hostVerifier }, secretStore)
    const client = new Client()
    /** @type {any} */
    const entry = { host, client, ready: false, lastUsed: Date.now(), inflight: 0, closed: false, channels: { active: 0, waiters: [] } }
    this.entries.set(alias, entry)
    entry.connecting = new Promise((resolve, reject) => {
      let settled = false
      /**
       * Settle the connect attempt exactly once.
       * @param {Error | undefined} error - failure, when any.
       * @returns {void}
       */
      const settle = (error) => {
        if (settled) return
        settled = true
        if (error === undefined) {
          entry.ready = true
          resolve(undefined)
        } else {
          entry.closed = true
          if (this.entries.get(alias) === entry) this.entries.delete(alias)
          try {
            client.end()
          } catch {
            // The client is already gone; nothing to release.
          }
          reject(withSuggest(explainConnectFailure(keyFailure ?? error), `connect ${alias}`))
        }
      }
      client.once('ready', () => settle(undefined))
      client.once('error', error => settle(error instanceof Error ? error : new Error(String(error))))
      client.once('close', () => {
        entry.closed = true
        if (this.entries.get(alias) === entry) this.entries.delete(alias)
        settle(new SshError(`connection to "${alias}" closed before it was ready`, 'SSH_CLOSED'))
      })
      try {
        client.connect(options)
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)))
      }
    })
    await entry.connecting
    entry.lastUsed = Date.now()
    return client
  }

  /**
   * Run one command on a reused connection.
   * @param {string} alias - host alias.
   * @param {string} command - shell command.
   * @param {{timeoutMs?: number, cwd?: string, sink?: () => import('node:stream').Writable | undefined}} [options] - execution limits and the overflow sink.
   * @returns {Promise<{stdout: string, stderr: string, code: number | null, signal?: string, overflowed: boolean, totalBytes: number, truncatedStderr: boolean, command: string, runtimeMs: number}>} bounded result.
   */
  async exec(alias, command, options = {}) {
    const startedAt = Date.now()
    const timeoutMs = options.timeoutMs ?? 15_000
    const visible = options.cwd === undefined || options.cwd === ''
      ? command
      : `cd ${shellQuote(options.cwd)} && ${command}`
    // The wrapper is invisible to callers: `command` in the result stays the
    // user-facing string, while the remote side gets the `timeout` guard.
    const full = wrapWithTimeout(visible, timeoutMs)
    const client = await this.connection(alias)
    const release = await this.#acquire(alias)
    const entry = this.entries.get(alias)
    if (entry !== undefined) entry.inflight += 1
    try {
      return await new Promise((resolve, reject) => {
        let settled = false
        let sink
        /** @type {Buffer[]} */
        const head = []
        let headBytes = 0
        /** @type {Buffer[]} */
        const tail = []
        let tailBytes = 0
        let stdoutBytes = 0
        let stderrText = ''
        let truncatedStderr = false
        let overflowed = false
        /** @type {ssh2.ClientChannel | undefined} */
        let stream
        /** @type {NodeJS.Timeout | undefined} */
        let timer
        /**
         * Settle the call exactly once and release the timer.
         * @param {Error | undefined} error - failure, when any.
         * @param {object} [value] - success payload.
         * @returns {void}
         */
        const settle = (error, value) => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          if (sink !== undefined && !sink.destroyed) sink.end()
          if (error !== undefined) reject(error)
          else resolve(value)
        }
        /**
         * Push one buffer chunk into the bounded windows.
         * @param {Buffer} chunk - stdout bytes.
         * @returns {void}
         */
        const absorb = (chunk) => {
          if (settled) return
          stdoutBytes += chunk.length
          if (headBytes < HEAD_BYTES) {
            const slice = chunk.subarray(0, HEAD_BYTES - headBytes)
            head.push(slice)
            headBytes += slice.length
          }
          tail.push(chunk)
          tailBytes += chunk.length
          while (tailBytes > TAIL_BYTES && tail.length > 0) {
            const dropped = tail.shift()
            if (dropped === undefined) break
            tailBytes -= dropped.length
            if (tailBytes > TAIL_BYTES && tail.length > 0) {
              const excess = tailBytes - TAIL_BYTES
              const first = tail[0]
              if (first.length <= excess) {
                tail.shift()
                tailBytes -= first.length
              } else {
                tail[0] = first.subarray(excess)
                tailBytes -= excess
              }
            }
          }
          if (!overflowed && stdoutBytes > SPILL_BYTES && options.sink !== undefined) {
            overflowed = true
            sink = options.sink()
            if (sink !== undefined) {
              sink.on('error', () => { /* the log file is best effort; the command result still returns */ })
              for (const buffered of head) sink.write(buffered)
              tail.length = 0
              tailBytes = 0
            }
          }
          if (overflowed && sink !== undefined) sink.write(chunk)
        }
        timer = setTimeout(() => {
          // Close the channel so no bytes arrive after the promise settles, and
          // stop the spill sink: a late write to an ended stream would throw.
          if (stream !== undefined) {
            try {
              stream.close()
            } catch {
              // The channel is already gone.
            }
          }
          if (sink !== undefined) {
            try {
              sink.destroy()
            } catch {
              // The sink is already closed.
            }
            sink = undefined
          }
          settle(new SshError(`command timed out after ${timeoutMs}ms on "${alias}"; the remote process was terminated (use the timeout parameter for longer work)`, 'SSH_TIMEOUT'))
        }, timeoutMs)
        client.exec(full, { pty: false }, (error, channel) => {
          if (error !== undefined && error !== null) {
            settle(withSuggest(new SshError(`could not start a command on "${alias}": ${error.message}`, 'SSH_EXEC_FAILED'), `exec ${alias}`))
            return
          }
          if (settled) {
            // The timeout fired before the channel opened; nothing may run.
            try {
              channel.close()
            } catch {
              // The channel is already gone.
            }
            return
          }
          stream = channel
          channel.on('data', (chunk) => {
            absorb(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
          })
          channel.stderr.on('data', (chunk) => {
            if (truncatedStderr || settled) return
            const text = String(chunk)
            stderrText += text
            if (stderrText.length > STDERR_BYTES) {
              stderrText = stderrText.slice(0, STDERR_BYTES)
              truncatedStderr = true
            }
          })
          channel.on('close', (code, signal) => {
            const stdout = overflowed ? '' : Buffer.concat(head.slice(0, Math.max(0, head.length))).toString('utf8')
            settle(undefined, {
              stdout: overflowed ? '' : stdout,
              stderr: stderrText,
              code: typeof code === 'number' ? code : null,
              signal: typeof signal === 'string' && signal !== '' ? signal : undefined,
              overflowed,
              totalBytes: stdoutBytes,
              truncatedStderr,
              command: visible,
              runtimeMs: Date.now() - startedAt,
            })
          })
          channel.on('error', (streamError) => {
            settle(withSuggest(new SshError(`command stream failed on "${alias}": ${streamError.message}`, 'SSH_STREAM_FAILED'), `exec ${alias}`))
          })
        })
      })
    } finally {
      const current = this.entries.get(alias)
      if (current !== undefined) {
        current.inflight = Math.max(0, current.inflight - 1)
        current.lastUsed = Date.now()
      }
      release()
    }
  }

  /**
   * Start a detached command whose output streams to `options.sink` for its whole lifetime.
   * Resolves when the channel opens (not when the command ends); `done` settles on exit.
   * The host stays connected while the job runs because the inflight counter is held.
   * @param {string} alias - host alias.
   * @param {string} command - command text.
   * @param {{cwd?: string, timeoutMs?: number, sink: () => import('node:stream').Writable}} options - cwd, timeout and sink factory.
   * @returns {Promise<import('./jobs.js').DetachedHandle>} handle for the running channel.
   */
  async start(alias, command, options) {
    const timeoutMs = options.timeoutMs ?? 15_000
    const visible = options.cwd === undefined || options.cwd === ''
      ? command
      : `cd ${shellQuote(options.cwd)} && ${command}`
    const full = wrapWithTimeout(visible, timeoutMs)
    const client = await this.connection(alias)
    const release = await this.#acquire(alias)
    const entry = this.entries.get(alias)
    if (entry !== undefined) entry.inflight += 1
    /** @type {NodeJS.Timeout | undefined} */
    let timer
    /** @type {import('node:stream').Writable | undefined} */
    let sink
    let finished = false
    /** @type {(result: {code: number | null, signal?: string, timedOut: boolean}) => void} */
    let resolveDone = () => {}
    const done = new Promise((resolve) => { resolveDone = resolve })
    /**
     * Release the channel exactly once and resolve `done`.
     * @param {{code: number | null, signal?: string, timedOut: boolean}} result - exit facts.
     * @returns {void}
     */
    const finish = (result) => {
      if (finished) return
      finished = true
      if (timer !== undefined) clearTimeout(timer)
      try {
        sink?.end()
      } catch {
        // The sink is already closed.
      }
      const current = this.entries.get(alias)
      if (current !== undefined) {
        current.inflight = Math.max(0, current.inflight - 1)
        current.lastUsed = Date.now()
      }
      release()
      resolveDone(result)
    }
    return await new Promise((resolve, reject) => {
      client.exec(full, { pty: false }, (error, channel) => {
        if (error !== undefined && error !== null) {
          finish({ code: null, timedOut: false })
          reject(withSuggest(new SshError(`could not start a background command on "${alias}": ${error.message}`, 'SSH_EXEC_FAILED'), `exec ${alias}`))
          return
        }
        sink = options.sink()
        sink.on('error', () => { /* the log file is best effort */ })
        channel.on('data', (chunk) => {
          try {
            sink?.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
          } catch {
            // A closed log file must not kill the job bookkeeping.
          }
        })
        channel.stderr.on('data', (chunk) => {
          try {
            sink?.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
          } catch {
            // Same as above.
          }
        })
        channel.on('close', (code, signal) => {
          finish({ code: typeof code === 'number' ? code : null, signal: typeof signal === 'string' && signal !== '' ? signal : undefined, timedOut: false })
        })
        channel.on('error', (streamError) => {
          this.logger?.warn?.(withSuggest(new SshError(`background command stream failed on "${alias}": ${String(/** @type {any} */ (streamError)?.message ?? streamError)}`, 'SSH_STREAM_FAILED'), `exec ${alias}`).message)
          try {
            channel.close()
          } catch {
            // Already gone.
          }
          finish({ code: null, timedOut: false })
        })
        timer = setTimeout(() => {
          try {
            channel.close()
          } catch {
            // Already gone.
          }
          finish({ code: null, timedOut: true })
        }, timeoutMs)
        resolve({
          alias,
          close: () => {
            try {
              channel.close()
            } catch {
              // Already gone.
            }
          },
          signal: (name) => {
            try {
              channel.signal(name)
            } catch {
              // The remote side may not support signals.
            }
          },
          done,
        })
      })
    })
  }

  /**
   * Get the host's SFTP session, opening it on first use.
   * @param {string} alias - host alias.
   * @returns {Promise<ssh2.SFTPWrapper>} SFTP session bound to the shared connection.
   */
  async sftp(alias) {
    const entry = this.entries.get(alias)
    if (entry !== undefined && entry.sftp !== undefined && entry.ready && !entry.closed) return entry.sftp
    const client = await this.connection(alias)
    const current = this.entries.get(alias)
    if (current === undefined) throw new SshError(`connection to "${alias}" vanished`, 'SSH_CLOSED')
    if (current.sftp === undefined) {
      // An SFTP session is a long-lived channel: it holds one slot until the
      // connection closes, so parallel execs cannot starve it.
      const release = await this.#acquire(alias)
      current.sftpRelease = release
      current.sftp = new Promise((resolve, reject) => {
        client.sftp((error, session) => {
          if (error !== undefined && error !== null) {
            reject(new SshError(`could not open SFTP on "${alias}": ${error.message}`, 'SFTP_FAILED'))
            return
          }
          resolve(session)
        })
      })
      current.sftp.catch(() => {
        if (current === this.entries.get(alias)) {
          current.sftp = undefined
          current.sftpRelease = undefined
          release()
        }
      })
    }
    return current.sftp
  }

  /**
   * Close one host's connection, releasing its SFTP session.
   * @param {string} alias - host alias.
   * @returns {Promise<boolean>} true when a live connection was closed.
   */
  async close(alias) {
    const entry = this.entries.get(alias)
    if (entry === undefined) return false
    this.entries.delete(alias)
    entry.closed = true
    entry.ready = false
    // Wake every command queued behind the channel semaphore: the connection
    // is gone, so none of them can ever run.
    for (const waiter of entry.channels.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(new SshError(`connection to "${alias}" closed while waiting for a channel`, 'SSH_CLOSED'))
    }
    try {
      entry.sftpRelease?.()
      entry.sftpRelease = undefined
      if (entry.sftp !== undefined) {
        const session = await entry.sftp.catch(() => undefined)
        session?.end()
      }
    } catch {
      // The session is already torn down with the connection.
    }
    try {
      entry.client.end()
    } catch {
      // Already closed.
    }
    this.lastSamples.delete(alias)
    return true
  }

  /**
   * Close every connection (plugin dispose).
   * @returns {Promise<void>} resolves once all clients were asked to end.
   */
  async closeAll() {
    const aliases = [...this.entries.keys()]
    await Promise.all(aliases.map(alias => this.close(alias)))
  }

  /**
   * Close connections that have been idle longer than the configured TTL.
   * @param {number} [now] - injectable clock.
   * @returns {Promise<string[]>} aliases closed by this sweep.
   */
  async sweep(now = Date.now()) {
    const closed = []
    for (const [alias, entry] of [...this.entries]) {
      if (entry.inflight > 0 || !entry.ready) continue
      const ttl = (entry.host.idleTimeoutMinutes ?? this.idleTimeoutMs / 60_000) * 60_000
      if (now - entry.lastUsed < ttl) continue
      await this.close(alias)
      closed.push(alias)
      this.logger?.info?.(`[ssh] closed idle connection to "${alias}"`)
    }
    return closed
  }
}
