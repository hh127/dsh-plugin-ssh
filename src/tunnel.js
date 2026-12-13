/**
 * Local port forwarding (`ssh -L`): listen on loopback, carry each accepted socket over a
 * `direct-tcpip` channel on the pooled SSH connection. No second TCP/SSH connection is opened.
 *
 * Bind address is forced to loopback unless the caller explicitly asks for `0.0.0.0`, and every
 * tunnel is listed in memory only — restarting DSH closes them, which is the safe default.
 * @module dsh-plugin-ssh/tunnel
 */

import { createServer } from 'node:net'

import { newId } from './util.js'

/** Refuse ports outside the TCP range. */
const PORT_MIN = 1
const PORT_MAX = 65_535

/**
 * @typedef {{id: string, alias: string, localHost: string, localPort: number, remoteHost: string, remotePort: number, startedAt: string, connections: number}} TunnelInfo
 */

/**
 * Validate one port number.
 * @param {unknown} value - candidate.
 * @param {string} name - parameter name for the message.
 * @returns {number} the port.
 */
function portOf(value, name) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < PORT_MIN || port > PORT_MAX) {
    throw new Error(`${name} must be an integer between ${PORT_MIN} and ${PORT_MAX}`)
  }
  return port
}

/**
 * Loopback-only address unless the caller asked for a wider bind.
 * @param {string | undefined} host - requested bind address.
 * @returns {string} effective bind address.
 */
function bindHost(host) {
  if (host === undefined || host === '' || host === 'localhost' || host === '127.0.0.1') return '127.0.0.1'
  if (host === '0.0.0.0' || host === '::') return host
  throw new Error(`refusing to bind tunnels to "${host}": use 127.0.0.1, 0.0.0.0 or ::`)
}

/**
 * Open tunnels over pooled connections.
 */
export class TunnelService {
  /**
   * @param {{pool: import('./pool.js').SshPool, logger?: {info?: Function, warn?: Function}}} options - pool wiring.
   */
  constructor(options) {
    this.pool = options.pool
    this.logger = options.logger
    /** @type {Map<string, {info: TunnelInfo, server: import('node:net').Server, sockets: Set<import('node:net').Socket>}>} */
    this.tunnels = new Map()
  }

  /**
   * Start one local forward.
   * @param {string} alias - host alias.
   * @param {{remoteHost?: string, remotePort: number, localPort?: number, localHost?: string}} request - forwarding request.
   * @returns {Promise<TunnelInfo>} the tunnel descriptor.
   */
  async open(alias, request) {
    const remoteHost = String(request.remoteHost ?? '127.0.0.1').trim()
    if (remoteHost === '') throw new Error('remote_host must not be empty')
    const remotePort = portOf(request.remotePort, 'remote_port')
    const localPort = request.localPort === undefined ? 0 : portOf(request.localPort, 'local_port')
    const localHost = bindHost(request.localHost)
    const client = await this.pool.connection(alias)
    const id = newId()
    /** @type {TunnelInfo} */
    const info = {
      id,
      alias,
      localHost,
      localPort,
      remoteHost,
      remotePort,
      startedAt: new Date().toISOString(),
      connections: 0,
    }
    /** @type {Set<import('node:net').Socket>} */
    const sockets = new Set()
    const server = createServer((socket) => {
      sockets.add(socket)
      info.connections += 1
      socket.on('close', () => sockets.delete(socket))
      client.forwardOut(localHost, info.localPort, remoteHost, remotePort, (error, channel) => {
        if (error !== undefined && error !== null) {
          this.logger?.warn?.(`[ssh] tunnel ${id} could not reach ${remoteHost}:${remotePort}: ${error.message}`)
          socket.destroy()
          return
        }
        socket.pipe(channel).pipe(socket)
        channel.on('close', () => socket.end())
        socket.on('error', () => {
          try {
            channel.close()
          } catch {
            // Channel already closed.
          }
        })
      })
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(localPort, localHost, () => {
        server.removeListener('error', reject)
        resolve(undefined)
      })
    })
    const address = server.address()
    info.localPort = typeof address === 'object' && address !== null ? address.port : localPort
    this.tunnels.set(id, { info, server, sockets })
    this.logger?.info?.(`[ssh] tunnel ${id} ${localHost}:${info.localPort} -> ${alias}:${remoteHost}:${remotePort}`)
    return info
  }

  /**
   * List open tunnels, optionally for one host.
   * @param {string} [alias] - host filter.
   * @returns {TunnelInfo[]} descriptors.
   */
  list(alias) {
    const infos = [...this.tunnels.values()].map((entry) => entry.info)
    return alias === undefined ? infos : infos.filter((info) => info.alias === alias)
  }

  /**
   * Close one tunnel and its accepted sockets.
   * @param {string} id - tunnel id.
   * @returns {Promise<boolean>} true when a tunnel was open.
   */
  async close(id) {
    const entry = this.tunnels.get(id)
    if (entry === undefined) return false
    this.tunnels.delete(id)
    for (const socket of entry.sockets) socket.destroy()
    await new Promise((resolve) => {
      entry.server.close(() => resolve(undefined))
      // A listening server with no handles closes immediately; guard against a stuck close.
      setTimeout(resolve, 500).unref?.()
    })
    return true
  }

  /**
   * Close every tunnel (host disconnect or plugin teardown).
   * @param {string} [alias] - restrict to one host.
   * @returns {Promise<number>} number of tunnels closed.
   */
  async closeAll(alias) {
    const ids = [...this.tunnels.values()]
      .filter((entry) => alias === undefined || entry.info.alias === alias)
      .map((entry) => entry.info.id)
    let closed = 0
    for (const id of ids) if (await this.close(id)) closed += 1
    return closed
  }
}
