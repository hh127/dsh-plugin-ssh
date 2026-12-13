/**
 * At-rest storage for the SSH passwords typed into the console form.
 *
 * Passwords are the one credential this plugin cannot leave in the environment:
 * a NAS login is the first thing a new user has, and exporting a variable before
 * starting DSH is exactly the step people skip. So the console can save one, but
 * it is never written in plaintext:
 *
 * - When Electron's `safeStorage` is available (DPAPI on Windows, Keychain on
 *   macOS, libsecret on Linux) the password is sealed by the OS keychain and the
 *   file only holds that ciphertext.
 * - Otherwise a 32-byte key is generated once next to the file (mode 0600) and
 *   the password is sealed with AES-256-GCM. That protects against copying the
 *   JSON alone, not against a process running as the same user — the README says
 *   so plainly.
 *
 * `hosts.yaml` never sees a password: it keeps `keyPath`/`passwordEnv` for people
 * who want credentials outside the plugin, and `hasPassword` is the only thing
 * the API reports back.
 * @module dsh-plugin-ssh/src/secrets
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileLock, writeTextAtomic } from './util.js'

/** Format version of `secrets.json`. */
const VERSION = 1
/** Cipher used when the OS keychain is not available. */
const ALGORITHM = 'aes-256-gcm'
/** AES-256 key length. */
const KEY_BYTES = 32
/** GCM nonce length, in bytes. */
const IV_BYTES = 12
/** GCM authentication tag length, in bytes. */
const TAG_BYTES = 16
/** Longest password this store accepts; anything longer is a paste accident. */
export const MAX_PASSWORD_LENGTH = 4096

/**
 * A failure while reading or writing saved passwords, carrying a stable code.
 */
export class SecretsError extends Error {
  /**
   * @param {string} message - user-facing explanation.
   * @param {string} code - stable code such as `SSH_SECRET_LOCKED`.
   * @param {{cause?: unknown}} [options] - original failure.
   */
  constructor(message, code, options = {}) {
    super(message, options)
    this.name = 'SecretsError'
    this.code = code
  }
}

/**
 * Encrypted per-host password storage.
 */
export class SecretStore {
  /**
   * @param {{file: string, keyPath?: string, safeStorage?: {isEncryptionAvailable: () => boolean, encryptString: (text: string) => Buffer, decryptString: (data: Buffer) => string}, logger?: {warn: Function}}} options - `file` is `secrets.json`; `safeStorage` is injectable for tests.
   */
  constructor(options) {
    if (options === undefined || typeof options.file !== 'string' || options.file === '') {
      throw new SecretsError('SecretStore needs a file path', 'SSH_SECRET_NO_FILE')
    }
    /** Encrypted document. */
    this.file = options.file
    /** Key file used when no OS keychain is available. */
    this.keyPath = options.keyPath ?? join(dirname(options.file), 'secrets.key')
    /** Serializes read-modify-write cycles across processes. */
    this.lockPath = `${options.file}.lock`
    this.logger = options.logger
    /** Injected keychain (tests); `undefined` means "ask Electron". */
    this.injected = options.safeStorage
    /** @type {Promise<{kind: 'os' | 'local', safeStorage?: any}> | undefined} */
    this.backendPromise = undefined
  }

  /**
   * Which backend seals new entries.
   * @returns {Promise<'os' | 'local'>} `os` for the system keychain.
   */
  async backend() {
    const backend = await this.#detect()
    return backend.kind
  }

  /**
   * Aliases that currently have a stored password, without decrypting anything.
   * @returns {Promise<string[]>} aliases.
   */
  async list() {
    const document = await this.#read()
    return Object.keys(document.entries)
  }

  /**
   * Whether one host has a stored password.
   * @param {string} alias - host alias.
   * @returns {Promise<boolean>} true when an entry exists.
   */
  async has(alias) {
    const document = await this.#read()
    return Object.prototype.hasOwnProperty.call(document.entries, alias)
  }

  /**
   * Decrypt the password for one host.
   * @param {string} alias - host alias.
   * @returns {Promise<string | undefined>} the password, or `undefined` when none is stored.
   */
  async get(alias) {
    const document = await this.#read()
    const entry = document.entries[alias]
    if (entry === undefined) return undefined
    return this.#open(entry, alias)
  }

  /**
   * Encrypt and store one password, replacing any previous value.
   * @param {string} alias - host alias.
   * @param {string} password - plaintext password.
   * @returns {Promise<void>} resolves after the file is replaced.
   */
  async set(alias, password) {
    if (typeof password !== 'string' || password === '') {
      throw new SecretsError('密码不能为空', 'SSH_SECRET_INVALID')
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      throw new SecretsError(`密码过长（最多 ${MAX_PASSWORD_LENGTH} 个字符）`, 'SSH_SECRET_INVALID')
    }
    const entry = await this.#seal(password)
    await this.#mutate((document) => {
      document.entries[alias] = entry
      return true
    })
  }

  /**
   * Drop one stored password.
   * @param {string} alias - host alias.
   * @returns {Promise<boolean>} true when an entry was removed.
   */
  async remove(alias) {
    let removed = false
    await this.#mutate((document) => {
      if (!Object.prototype.hasOwnProperty.call(document.entries, alias)) return false
      delete document.entries[alias]
      removed = true
      return true
    })
    return removed
  }

  /**
   * Move a stored password when a host is renamed.
   * @param {string} from - previous alias.
   * @param {string} to - new alias.
   * @returns {Promise<boolean>} true when an entry moved.
   */
  async rename(from, to) {
    if (from === to) return false
    let moved = false
    await this.#mutate((document) => {
      if (!Object.prototype.hasOwnProperty.call(document.entries, from)) return false
      document.entries[to] = document.entries[from]
      delete document.entries[from]
      moved = true
      return true
    })
    return moved
  }

  /**
   * Keep only the passwords of hosts that still exist.
   * @param {string[]} aliases - aliases present in `hosts.yaml`.
   * @returns {Promise<number>} how many entries were dropped.
   */
  async retain(aliases) {
    const keep = new Set(aliases)
    let dropped = 0
    await this.#mutate((document) => {
      for (const alias of Object.keys(document.entries)) {
        if (keep.has(alias)) continue
        delete document.entries[alias]
        dropped += 1
      }
      return dropped > 0
    })
    return dropped
  }

  /**
   * Non-secret description for the console: where entries live and how they are sealed.
   * @returns {Promise<{path: string, backend: 'os-keychain' | 'local-aes', count: number}>} description.
   */
  async describe() {
    const [document, kind] = await Promise.all([this.#read(), this.backend()])
    return {
      path: this.file,
      backend: kind === 'os' ? 'os-keychain' : 'local-aes',
      count: Object.keys(document.entries).length,
    }
  }

  /**
   * Pick the sealing backend once per process.
   * @returns {Promise<{kind: 'os' | 'local', safeStorage?: any}>} backend.
   */
  async #detect() {
    if (this.backendPromise === undefined) {
      this.backendPromise = (async () => {
        const candidate = this.injected ?? await electronSafeStorage()
        if (candidate !== undefined && typeof candidate.isEncryptionAvailable === 'function') {
          try {
            if (candidate.isEncryptionAvailable() === true) return { kind: 'os', safeStorage: candidate }
          } catch {
            // A keychain that is present but unusable falls back like a missing one.
          }
        }
        return { kind: 'local' }
      })()
    }
    return this.backendPromise
  }

  /**
   * Encrypt one password.
   * @param {string} password - plaintext.
   * @returns {Promise<{v: number, enc: 'os' | 'local', data: string}>} stored entry.
   */
  async #seal(password) {
    const backend = await this.#detect()
    if (backend.kind === 'os') {
      let sealed
      try {
        sealed = backend.safeStorage.encryptString(password)
      } catch (error) {
        throw new SecretsError('系统密钥库加密失败；密码未保存', 'SSH_SECRET_ENCRYPT_FAILED', { cause: error })
      }
      if (!Buffer.isBuffer(sealed) || sealed.length === 0) {
        throw new SecretsError('系统密钥库返回了空密文；密码未保存', 'SSH_SECRET_ENCRYPT_FAILED')
      }
      return { v: VERSION, enc: 'os', data: sealed.toString('base64') }
    }
    const key = await this.#localKey(true)
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv(ALGORITHM, key, iv)
    const ciphertext = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return { v: VERSION, enc: 'local', data: Buffer.concat([iv, tag, ciphertext]).toString('base64') }
  }

  /**
   * Decrypt one entry.
   * @param {{enc?: string, data?: string}} entry - stored entry.
   * @param {string} alias - host alias, for the error message.
   * @returns {Promise<string>} plaintext password.
   */
  async #open(entry, alias) {
    if (entry.enc === 'os') {
      const backend = await this.#detect()
      if (backend.kind !== 'os') {
        throw new SecretsError(`主机 "${alias}" 的密码由系统密钥库加密，但当前进程无法访问密钥库；请在控制台重新输入密码`, 'SSH_SECRET_LOCKED')
      }
      try {
        return String(backend.safeStorage.decryptString(Buffer.from(String(entry.data), 'base64')))
      } catch (error) {
        throw new SecretsError(`主机 "${alias}" 的密码无法由系统密钥库解密；请在控制台重新输入密码`, 'SSH_SECRET_LOCKED', { cause: error })
      }
    }
    if (entry.enc === 'local') {
      const raw = Buffer.from(String(entry.data), 'base64')
      if (raw.length <= IV_BYTES + TAG_BYTES) {
        throw new SecretsError(`主机 "${alias}" 的密码条目已损坏；请在控制台重新输入密码`, 'SSH_SECRET_CORRUPT')
      }
      const key = await this.#localKey(false)
      const decipher = createDecipheriv(ALGORITHM, key, raw.subarray(0, IV_BYTES))
      decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES))
      try {
        return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8')
      } catch (error) {
        throw new SecretsError(`主机 "${alias}" 的密码无法解密（secrets.key 可能已更换）；请在控制台重新输入密码`, 'SSH_SECRET_CORRUPT', { cause: error })
      }
    }
    throw new SecretsError(`主机 "${alias}" 的密码条目格式未知；请在控制台重新输入密码`, 'SSH_SECRET_CORRUPT')
  }

  /**
   * Read (never creating) the AES key.
   * @param {boolean} create - generate the key when it is missing.
   * @returns {Promise<Buffer>} 32-byte key.
   */
  async #localKey(create) {
    const read = async () => {
      const key = await readFile(this.keyPath)
      if (key.length !== KEY_BYTES) {
        throw new SecretsError(`${this.keyPath} 长度不对（应为 ${KEY_BYTES} 字节）；请在控制台重新输入密码`, 'SSH_SECRET_CORRUPT')
      }
      return key
    }
    try {
      return await read()
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'ENOENT') throw error
      if (create !== true) {
        throw new SecretsError(`密码用本地密钥加密，但 ${this.keyPath} 不存在；请在控制台重新输入密码`, 'SSH_SECRET_LOCKED')
      }
    }
    // Two windows may race to create the key; the lock makes the first one win.
    return withFileLock(`${this.keyPath}.lock`, async () => {
      try {
        return await read()
      } catch (error) {
        if (/** @type {any} */ (error)?.code !== 'ENOENT') throw error
      }
      const key = randomBytes(KEY_BYTES)
      await mkdir(dirname(this.keyPath), { recursive: true })
      await writeFile(this.keyPath, key, { mode: 0o600 })
      await chmod(this.keyPath, 0o600).catch(() => {})
      return key
    })
  }

  /**
   * Read and normalize the document.
   * @returns {Promise<{version: number, entries: Record<string, {v: number, enc: string, data: string}>}>} document.
   */
  async #read() {
    let text
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') return { version: VERSION, entries: {} }
      throw new SecretsError(`无法读取 ${this.file}: ${error instanceof Error ? error.message : String(error)}`, 'SSH_SECRET_IO', { cause: error })
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      // Never overwrite an unparseable file silently: keep a copy first, then
      // start empty so the console still works.
      const backup = `${this.file}.corrupt-${Date.now()}`
      await writeFile(backup, text, 'utf8').catch(() => {})
      this.logger?.warn?.(`[ssh] ${this.file} 不是合法 JSON，已备份到 ${backup} 并重新开始`)
      return { version: VERSION, entries: {} }
    }
    const entries = parsed !== null && typeof parsed === 'object' && parsed.entries !== null && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
      ? parsed.entries
      : {}
    return { version: VERSION, entries: { ...entries } }
  }

  /**
   * Run a read-modify-write cycle under the secrets lock.
   * @param {(document: {version: number, entries: Record<string, any>}) => boolean} change - mutates the document; returns whether it changed.
   * @returns {Promise<void>} resolves after the write.
   */
  async #mutate(change) {
    await withFileLock(this.lockPath, async () => {
      const document = await this.#read()
      if (change(document) !== true) return
      const body = `${JSON.stringify({ version: VERSION, entries: document.entries }, undefined, 2)}\n`
      await writeTextAtomic(this.file, body)
      await chmod(this.file, 0o600).catch(() => {})
    })
  }
}

/**
 * Ask Electron for its `safeStorage` bridge.
 *
 * Under plain Node the `electron` package resolves to a path string (or is
 * absent entirely), so both cases fall through to the local AES backend.
 * @returns {Promise<any | undefined>} the bridge, when this process has one.
 */
async function electronSafeStorage() {
  try {
    // Non-literal specifier: `electron` is optional and has no type package here.
    const specifier = 'electron'
    const module = await import(specifier)
    const candidate = module?.safeStorage ?? module?.default?.safeStorage
    return candidate !== null && typeof candidate === 'object' ? candidate : undefined
  } catch {
    return undefined
  }
}
