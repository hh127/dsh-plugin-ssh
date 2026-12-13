/**
 * Host key trust store (TOFU) for the plugin's SSH connections.
 *
 * ssh2 verifies nothing unless it is given a `hostVerifier`, which is the same
 * as `StrictHostKeyChecking=no`. This module keeps the fingerprints the console
 * has already seen, so the first connection to a host can be trusted once and
 * every later key change is refused with a readable error.
 *
 * The file is JSON (not OpenSSH `known_hosts`) on purpose: the sidebar shows
 * fingerprints and offers a "trust again" button, which needs structured data.
 * @module dsh-plugin-ssh/src/known-hosts
 */

import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { writeTextAtomic } from './util.js'

/** @typedef {'tofu' | 'strict' | 'off'} HostKeyPolicy */
/** @typedef {{host: string, port: number, algo: string, fingerprint: string, addedAt: string}} KnownHostRecord */

const POLICIES = new Set(['tofu', 'strict', 'off'])

/**
 * Read the algorithm name out of an SSH wire-format host key blob.
 * The blob starts with a 4-byte big-endian length followed by the name.
 * @param {Buffer} key - raw host key blob as delivered by ssh2.
 * @returns {string} the algorithm name, or `unknown`.
 */
export function algorithmOf(key) {
  if (!Buffer.isBuffer(key) || key.length < 4) return 'unknown'
  const length = key.readUInt32BE(0)
  if (length === 0 || length > 64 || key.length < 4 + length) return 'unknown'
  const name = key.subarray(4, 4 + length).toString('ascii')
  return /^[a-z0-9@.-]+$/.test(name) ? name : 'unknown'
}

/**
 * OpenSSH-style SHA256 fingerprint of a host key blob.
 * @param {Buffer} key - raw host key bytes.
 * @returns {string} `SHA256:` followed by base64 without padding.
 */
export function fingerprintOf(key) {
  const buffer = Buffer.isBuffer(key) ? key : Buffer.from(String(key))
  return `SHA256:${createHash('sha256').update(buffer).digest('base64').replace(/=+$/, '')}`
}

/**
 * Accept a fingerprint typed by a human, with or without the `SHA256:` prefix.
 * @param {string} text - fingerprint text.
 * @returns {string} canonical `SHA256:…` form.
 */
export function parseFingerprint(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') throw new Error('fingerprint is empty')
  if (/^SHA256:/i.test(trimmed)) return `SHA256:${trimmed.slice(7).replace(/=+$/, '')}`
  if (/^MD5:/i.test(trimmed)) return trimmed.toLowerCase()
  return `SHA256:${trimmed.replace(/=+$/, '')}`
}

/**
 * Shorten a fingerprint for one-line display: `SHA256:AbCd…` with 12 hash chars.
 * @param {string | undefined} fingerprint - full fingerprint.
 * @returns {string | undefined} the short form.
 */
export function shortFingerprint(fingerprint) {
  if (typeof fingerprint !== 'string' || fingerprint === '') return undefined
  const [scheme, hash = ''] = fingerprint.split(':')
  return `${scheme}:${hash.slice(0, 12)}…`
}

/** Thrown when a host presents a key the console does not trust. */
export class HostKeyError extends Error {
  /**
   * @param {string} message - user-facing explanation.
   * @param {'SSH_HOST_KEY_MISMATCH' | 'SSH_HOST_KEY_UNKNOWN'} code - stable code.
   * @param {{expected?: string, actual?: string}} [detail] - fingerprints involved.
   */
  constructor(message, code, detail = {}) {
    super(message)
    this.name = 'HostKeyError'
    this.code = code
    this.expected = detail.expected
    this.actual = detail.actual
  }
}

export class KnownHosts {
  /** @type {Map<string, {host: string, port: number, algo: string, fingerprint: string}>} */
  #pending = new Map()

  /**
   * @param {{path: string, policy?: HostKeyPolicy, logger?: {warn?: (message: string) => void}}} options - store location and default policy.
   */
  constructor(options) {
    this.path = options.path
    this.policy = options.policy !== undefined && POLICIES.has(/** @type {HostKeyPolicy} */ (options.policy)) ? /** @type {HostKeyPolicy} */ (options.policy) : 'tofu'
    this.logger = options.logger
    /** @type {Map<string, KnownHostRecord> | undefined} */
    this.records = undefined
  }

  /**
   * Set the effective policy (called once from the plugin config).
   * @param {string | undefined} policy - configured policy.
   * @returns {void}
   */
  setPolicy(policy) {
    if (policy !== undefined && POLICIES.has(/** @type {HostKeyPolicy} */ (policy))) this.policy = /** @type {HostKeyPolicy} */ (policy)
  }

  /**
   * Read `known_hosts.json` into memory. A corrupt file is backed up and reset
   * rather than blocking every connection.
   * @returns {Promise<void>} resolves once the cache is loaded.
   */
  async load() {
    if (this.records !== undefined) return
    this.records = new Map()
    let text
    try {
      text = await readFile(this.path, 'utf8')
    } catch {
      return
    }
    try {
      const parsed = JSON.parse(text)
      const hosts = parsed?.hosts ?? {}
      for (const [alias, record] of Object.entries(hosts)) {
        if (record === null || typeof record !== 'object') continue
        this.records.set(alias, {
          host: String(record.host ?? ''),
          port: Number(record.port ?? 22),
          algo: String(record.algo ?? 'unknown'),
          fingerprint: String(record.fingerprint ?? ''),
          addedAt: String(record.addedAt ?? new Date(0).toISOString()),
        })
      }
    } catch (error) {
      this.logger?.warn?.(`[ssh] ${this.path} is not valid JSON (${error instanceof Error ? error.message : String(error)}); starting a fresh trust store`)
      await writeTextAtomic(`${this.path}.bad`, text).catch(() => {})
      this.records = new Map()
    }
  }

  /**
   * The record for one alias, without touching the disk.
   * @param {string} alias - host alias.
   * @returns {KnownHostRecord | undefined} the stored record.
   */
  lookup(alias) {
    return this.records?.get(alias)
  }

  /**
   * Compare a presented host key with the stored one, without writing.
   * @param {string} alias - host alias.
   * @param {string} host - configured hostname.
   * @param {number} port - configured port.
   * @param {Buffer} key - presented host key blob.
   * @returns {{state: 'ok' | 'new' | 'mismatch', fingerprint: string, algo?: string, record?: KnownHostRecord}} verdict.
   */
  check(alias, host, port, key) {
    const fingerprint = fingerprintOf(key)
    const algo = algorithmOf(key)
    const record = this.records?.get(alias)
    if (record === undefined) {
      this.#rememberPending(alias, { host, port, algo, fingerprint })
      return { state: 'new', fingerprint, algo }
    }
    if (record.fingerprint !== fingerprint || record.host !== host || record.port !== port) {
      this.#rememberPending(alias, { host, port, algo, fingerprint })
      return { state: 'mismatch', fingerprint, algo, record }
    }
    return { state: 'ok', fingerprint, algo, record }
  }

  /**
   * The last key presented by a host that was not trusted yet, so
   * `ssh_host action="trust"` can accept it without the caller repeating it.
   * @param {string} alias - host alias.
   * @returns {{host: string, port: number, algo: string, fingerprint: string} | undefined} pending key.
   */
  pendingOf(alias) {
    return this.#pending.get(alias)
  }

  /**
   * Remember the presented key of a rejected connection attempt.
   * @param {string} alias - host alias.
   * @param {{host: string, port: number, algo: string, fingerprint: string}} entry - presented key.
   * @returns {void}
   */
  #rememberPending(alias, entry) {
    this.#pending.set(alias, entry)
    // A handful of aliases is plenty; the map must not grow with every typo.
    if (this.#pending.size > 64) {
      const oldest = this.#pending.keys().next().value
      if (oldest !== undefined) this.#pending.delete(oldest)
    }
  }

  /**
   * Persist a trusted key (TOFU or an explicit user confirmation).
   * @param {{alias: string, host: string, port: number, algo: string, fingerprint: string}} entry - key to remember.
   * @returns {Promise<KnownHostRecord>} the stored record.
   */
  async trust(entry) {
    await this.load()
    const record = {
      host: entry.host,
      port: entry.port,
      algo: entry.algo,
      fingerprint: parseFingerprint(entry.fingerprint),
      addedAt: new Date().toISOString(),
    }
    const records = /** @type {Map<string, KnownHostRecord>} */ (this.records)
    records.set(entry.alias, record)
    await this.#write()
    return record
  }

  /**
   * Drop the stored key for one alias (next connection is TOFU again).
   * @param {string} alias - host alias.
   * @returns {Promise<boolean>} whether a record existed.
   */
  async forget(alias) {
    await this.load()
    const existed = /** @type {Map<string, KnownHostRecord>} */ (this.records).delete(alias)
    await this.#write()
    return existed
  }

  /**
   * Every stored record, for the console and for agent listing.
   * @returns {KnownHostRecord[]} records sorted by alias.
   */
  list() {
    return [...(this.records ?? new Map())].map(([alias, record]) => ({ alias, ...record }))
  }

  /**
   * Write the store atomically, keeping the plugin's `$DSH_HOME` layout.
   * @returns {Promise<void>} resolves after the write.
   */
  async #write() {
    /** @type {Record<string, KnownHostRecord>} */
    const hosts = {}
    for (const [alias, record] of [...(this.records ?? new Map())].sort(([a], [b]) => a.localeCompare(b))) {
      hosts[alias] = record
    }
    await writeTextAtomic(this.path, `${JSON.stringify({ version: 1, hosts }, null, 2)}\n`)
  }

  /**
   * Remove the store entirely (plugin uninstall / "reset trust" action).
   * @returns {Promise<string[]>} aliases whose records were removed.
   */
  async clear() {
    const removed = [...(this.records ?? new Map()).keys()]
    this.records = new Map()
    this.#pending.clear()
    await rm(this.path, { force: true })
    return removed
  }
}
