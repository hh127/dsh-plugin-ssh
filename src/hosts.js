/**
 * Host configuration (`hosts.yaml`), selection state and the on-disk layout
 * under `~/.dsh/ssh/`.
 *
 * Secrets never live in this file: a key travels as a path (`keyPath`), a
 * password as the NAME of an environment variable (`passwordEnv`), or — when the
 * user saves one in the console — as an encrypted entry in `secrets.json` keyed
 * by alias. The configuration, the profile cache, the history log and every
 * model prompt stay free of credentials.
 * @module dsh-plugin-ssh/src/hosts
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { MAX_PASSWORD_LENGTH, SecretStore } from './secrets.js'
import { ConfigError, contentStamp, expandHome, parseConfigDocument, readTextIfPresent, withFileLock, writeJsonAtomic, writeTextAtomic } from './util.js'

/** Default SSH port. */
const DEFAULT_PORT = 22

/** Console preferences before the user changes one. */
const DEFAULT_UI = { statusBar: true }

/**
 * Reduce an alias to a portable file-name stem.
 * @param {string} alias - configured alias.
 * @returns {string} safe stem.
 */
export function aliasSlug(alias) {
  return String(alias).replaceAll(/[^A-Za-z0-9._-]/g, '_')
}

/**
 * Read one host row into its normal form.
 * @param {string | undefined} fallbackAlias - alias taken from a map key, when the list form is not used.
 * @param {Record<string, unknown>} raw - row from the configuration file.
 * @param {number} index - position, for error messages.
 * @param {string} file - file name, for error messages.
 * @returns {object} normalized host.
 */
function normalizeHost(fallbackAlias, raw, index, file) {
  const row = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const alias = String(row.alias ?? row.name ?? fallbackAlias ?? '').trim()
  if (alias === '') throw new ConfigError(`${file}: hosts[${index}] is missing "alias"`)
  const host = String(row.host ?? row.hostname ?? '').trim()
  if (host === '') throw new ConfigError(`${file}: host "${alias}" is missing "host"`)
  const port = Number(row.port ?? DEFAULT_PORT)
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new ConfigError(`${file}: host "${alias}" has an invalid port "${String(row.port)}"`)
  }
  const tags = Array.isArray(row.tags)
    ? row.tags.map(tag => String(tag).trim()).filter(tag => tag !== '')
    : String(row.tags ?? '').split(',').map(tag => tag.trim()).filter(tag => tag !== '')
  return {
    alias,
    host,
    port,
    user: String(row.user ?? row.username ?? 'root').trim(),
    keyPath: typeof row.keyPath === 'string' && row.keyPath.trim() !== '' ? expandHome(row.keyPath.trim()) : undefined,
    passphraseEnv: typeof row.passphraseEnv === 'string' ? row.passphraseEnv : undefined,
    passwordEnv: typeof row.passwordEnv === 'string' ? row.passwordEnv : undefined,
    tags,
    label: String(row.label ?? alias),
    note: typeof row.note === 'string' ? row.note : '',
    idleTimeoutMinutes: Number.isFinite(Number(row.idleTimeoutMinutes)) ? Number(row.idleTimeoutMinutes) : undefined,
    hostKeyPolicy: ['tofu', 'strict', 'off'].includes(String(row.hostKeyPolicy ?? '')) ? String(row.hostKeyPolicy) : undefined,
  }
}

/** Characters allowed in an alias: the alias is also the slug of the profile file. */
const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** Tokens that would be re-read as a boolean, null or number by the YAML reader. */
const SCALAR_LIKE = /^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/

/**
 * Render one value as a safe YAML scalar for the subset reader in util.js.
 * @param {unknown} value - string, number or boolean.
 * @returns {string} scalar token.
 */
function yamlScalar(value) {
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  const text = String(value)
  const plain = /^[A-Za-z0-9_./@:~-]+$/.test(text)
    && !SCALAR_LIKE.test(text)
    && !text.startsWith('-')
    && !text.startsWith('~')
    && !/:\s/.test(text)
  if (plain) return text
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\t', '\\t')}"`
}

/**
 * Convert an absolute path back to `~/...` for a human-editable file.
 * @param {string} path - absolute path.
 * @returns {string} tilde form when possible.
 */
function tildify(path) {
  const home = homedir()
  if (path === home) return '~'
  if (path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)) return `~/${path.slice(home.length + 1)}`
  return path
}

/**
 * Turn a normalized host into the plain row written to `hosts.yaml`.
 * @param {object} host - normalized host.
 * @returns {Record<string, unknown>} configuration row.
 */
export function hostToRow(host) {
  /** @type {Record<string, unknown>} */
  const row = { alias: host.alias }
  if (host.label !== undefined && host.label !== host.alias) row.label = host.label
  row.host = host.host
  if (host.port !== DEFAULT_PORT) row.port = host.port
  row.user = host.user
  if (host.keyPath !== undefined) row.keyPath = tildify(host.keyPath)
  if (host.passphraseEnv !== undefined) row.passphraseEnv = host.passphraseEnv
  if (host.passwordEnv !== undefined) row.passwordEnv = host.passwordEnv
  if (host.tags.length > 0) row.tags = host.tags
  if (host.note !== '') row.note = host.note
  if (host.idleTimeoutMinutes !== undefined) row.idleTimeoutMinutes = host.idleTimeoutMinutes
  if (host.hostKeyPolicy !== undefined) row.hostKeyPolicy = host.hostKeyPolicy
  return row
}

/**
 * Serialize the whole `hosts.yaml` document.
 *
 * Only scalar top-level keys survive a round trip exactly; a nested unknown key
 * is dropped rather than written back in a form the subset reader cannot read.
 * @param {Record<string, unknown>} document - configuration document.
 * @returns {string} YAML text.
 */
export function serializeHostsDocument(document) {
  const hosts = Array.isArray(document.hosts) ? document.hosts : []
  const lines = [
    '# Managed by the DSH SSH console (plugin dsh-plugin-ssh).',
    '# Hand edits are preserved in hosts.yaml.bak on the next save.',
  ]
  for (const [key, value] of Object.entries(document)) {
    if (key === 'hosts' || value === undefined || value === null) continue
    if (Array.isArray(value)) {
      if (value.every(item => item === null || typeof item !== 'object')) {
        lines.push(`${key}:`)
        for (const item of value) lines.push(`  - ${yamlScalar(item)}`)
      }
      continue
    }
    if (typeof value === 'object') continue
    lines.push(`${key}: ${yamlScalar(value)}`)
  }
  if (hosts.length === 0) {
    lines.push('hosts: []')
  } else {
    lines.push('hosts:')
    for (const host of hosts) {
      const entries = Object.entries(host)
      entries.forEach(([key, value], position) => {
        const lead = position === 0 ? '  - ' : '    '
        if (Array.isArray(value)) {
          lines.push(`${lead}${key}:`)
          for (const item of value) lines.push(`      - ${yamlScalar(item)}`)
        } else {
          lines.push(`${lead}${key}: ${yamlScalar(value)}`)
        }
      })
    }
  }
  return `${lines.join('\n')}\n`
}

/**
 * The `~/.dsh/ssh/` tree plus the host list and selection state.
 */
export class HostStore {
  /**
   * @param {{homeDir?: string, secrets?: SecretStore, logger?: {warn: Function}}} [options] - `homeDir` overrides `$DSH_HOME`.
   */
  constructor(options = {}) {
    const dshHome = options.homeDir ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
    /** Root of every file this plugin owns. */
    this.root = join(dshHome, 'ssh')
    /** Configuration file. */
    this.configPath = join(this.root, 'hosts.yaml')
    /** JSON alternative to the configuration file. */
    this.configJsonPath = join(this.root, 'hosts.json')
    /** Selected-host state. */
    this.statePath = join(this.root, 'state.json')
    /** Console preferences: what the widget shows, never what a host needs. */
    this.uiPath = join(this.root, 'ui.json')
    /** Profile cache directory. */
    this.profilesDir = join(this.root, 'profiles')
    /** Log directory. */
    this.logsDir = join(this.root, 'logs')
    /** Serializes read-modify-write cycles across processes. */
    this.lockPath = join(this.root, 'hosts.lock')
    /** Encrypted passwords typed into the console (never in `hosts.yaml`). */
    this.secrets = options.secrets ?? new SecretStore({ file: join(this.root, 'secrets.json'), logger: options.logger })
    /** @type {{hosts: object[], byAlias: Map<string, object>, defaultHost?: string, source: string, document: Record<string, unknown>, format: string, stamp: string} | undefined} */
    this.loaded = undefined
    /** @type {{selected?: string} | undefined} */
    this.state = undefined
  }

  /**
   * Create the directories this plugin writes to.
   * @returns {Promise<void>} resolves once the tree exists.
   */
  async ensureDirs() {
    await mkdir(this.profilesDir, { recursive: true })
    await mkdir(this.logsDir, { recursive: true })
  }

  /**
   * Absolute path of one host's profile cache.
   * @param {string} alias - host alias.
   * @returns {string} path of `profiles/<alias>.json`.
   */
  profilePath(alias) {
    return join(this.profilesDir, `${aliasSlug(alias)}.json`)
  }

  /**
   * Path of the rolling sampling series that belongs to one host profile.
   * @param {string} alias - host alias.
   * @returns {string} `profiles/<alias>.series.json`.
   */
  seriesPath(alias) {
    return this.profilePath(alias).replace(/\.json$/, '.series.json')
  }

  /**
   * Load (and cache) the configuration file.
   * @param {boolean} [force] - re-read the file even when cached.
   * @returns {Promise<{hosts: object[], byAlias: Map<string, object>, defaultHost?: string, source: string, document: Record<string, unknown>, format: string, stamp: string}>} configuration.
   */
  async load(force = false) {
    if (this.loaded !== undefined && !force) return this.loaded
    await this.ensureDirs()
    let source = this.configPath
    let text = await readTextIfPresent(this.configPath)
    if (text === undefined) {
      source = this.configJsonPath
      text = await readTextIfPresent(this.configJsonPath)
    }
    if (text === undefined) {
      this.loaded = { hosts: [], byAlias: new Map(), source, document: {}, format: 'yaml', stamp: 'empty' }
      return this.loaded
    }
    const stamp = contentStamp(text)
    const format = source.endsWith('.json') ? 'json' : 'yaml'
    const document = parseConfigDocument(text, format === 'json' ? 'hosts.json' : 'hosts.yaml')
    const rows = document.hosts
    /** @type {object[]} */
    const hosts = []
    if (Array.isArray(rows)) {
      rows.forEach((raw, index) => hosts.push(normalizeHost(undefined, raw, index, source)))
    } else if (rows !== null && typeof rows === 'object') {
      let index = 0
      for (const [alias, raw] of Object.entries(rows)) {
        hosts.push(normalizeHost(alias, /** @type {Record<string, unknown>} */ (raw ?? {}), index, source))
        index += 1
      }
    } else if (rows !== undefined && rows !== null) {
      throw new ConfigError(`${source}: "hosts" must be a list or a mapping of alias to host settings`)
    }
    const byAlias = new Map()
    for (const host of hosts) {
      if (byAlias.has(host.alias)) throw new ConfigError(`${source}: duplicate host alias "${host.alias}"`)
      byAlias.set(host.alias, host)
    }
    const defaultHost = typeof document.defaultHost === 'string' && byAlias.has(document.defaultHost)
      ? document.defaultHost
      : undefined
    this.loaded = { hosts, byAlias, defaultHost, source, document, format, stamp }
    return this.loaded
  }

  /**
   * Resolve one configured host.
   * @param {string} alias - host alias.
   * @returns {Promise<object>} the host row.
   */
  async require(alias) {
    const configuration = await this.load()
    const host = configuration.byAlias.get(alias)
    if (host === undefined) {
      const known = configuration.hosts.map(entry => entry.alias).join(', ') || 'none'
      throw new ConfigError(`unknown host "${alias}" (configured: ${known}); check ${this.configPath}`)
    }
    return host
  }

  /**
   * List every configured host.
   * @returns {Promise<object[]>} host rows.
   */
  async list() {
    const configuration = await this.load()
    return configuration.hosts
  }

  /**
   * Hosts carrying any of the requested tags (case-insensitive).
   * @param {string[]} tags - tag names; empty or missing yields no hosts.
   * @returns {Promise<Array<{alias: string, host: string, port: number, user: string, tags: string[], label?: string, default?: boolean, hostKeyPolicy?: string}>>} matching hosts in configured order.
   */
  async listByTags(tags) {
    if (!Array.isArray(tags) || tags.length === 0) return []
    const wanted = new Set(tags.map(tag => String(tag).trim().toLowerCase()).filter(tag => tag !== ''))
    if (wanted.size === 0) return []
    const hosts = await this.list()
    return hosts.filter(host => host.tags.some(tag => wanted.has(tag.toLowerCase())))
  }

  /**
   * Read the selected-host state, falling back to `defaultHost` then the first host.
   * @returns {Promise<string | undefined>} selected alias.
   */
  async selected() {
    const configuration = await this.load()
    if (this.state === undefined) {
      const text = await readTextIfPresent(this.statePath)
      if (text !== undefined) {
        try {
          const parsed = JSON.parse(text)
          this.state = parsed !== null && typeof parsed === 'object' ? { selected: typeof parsed.selected === 'string' ? parsed.selected : undefined } : {}
        } catch {
          this.state = {}
        }
      } else {
        this.state = {}
      }
    }
    const stored = this.state.selected
    if (stored !== undefined && configuration.byAlias.has(stored)) return stored
    if (configuration.defaultHost !== undefined) return configuration.defaultHost
    return configuration.hosts[0]?.alias
  }

  /**
   * Persist the selected host.
   * @param {string} alias - configured alias.
   * @returns {Promise<void>} resolves after the write.
   */
  async select(alias) {
    await this.require(alias)
    this.state = { ...this.state, selected: alias }
    await writeJsonAtomic(this.statePath, { selected: alias, updatedAt: new Date().toISOString() })
  }

  /**
   * Read one host's profile cache without touching the network.
   * @param {string} alias - host alias.
   * @returns {Promise<object | undefined>} cached profile.
   */
  async readProfile(alias) {
    const text = await readTextIfPresent(this.profilePath(alias))
    if (text === undefined) return undefined
    try {
      const parsed = JSON.parse(text)
      return parsed !== null && typeof parsed === 'object' ? parsed : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Replace one host's profile cache.
   * @param {string} alias - host alias.
   * @param {object} profile - profile document.
   * @returns {Promise<void>} resolves after the write.
   */
  async writeProfile(alias, profile) {
    await this.ensureDirs()
    await writeJsonAtomic(this.profilePath(alias), profile)
  }

  /**
   * Merge a note into one host's cached profile, creating the cache if needed.
   * @param {string} alias - host alias.
   * @param {string} note - free-form operator note.
   * @returns {Promise<object>} the updated profile.
   */
  async setNote(alias, note) {
    const existing = await this.readProfile(alias) ?? { alias }
    const updated = { ...existing, alias, notes: note, notesUpdatedAt: new Date().toISOString() }
    await this.writeProfile(alias, updated)
    return updated
  }

  /**
   * Read a configuration file verbatim, for diagnostics.
   * @returns {Promise<string | undefined>} file contents.
   */
  async rawConfig() {
    const text = await readTextIfPresent(this.configPath)
    if (text !== undefined) return text
    return readTextIfPresent(this.configJsonPath)
  }

  /**
   * Read a file under the plugin's log directory.
   * @param {string} name - file name.
   * @returns {Promise<string>} contents.
   */
  async readLog(name) {
    return readFile(join(this.logsDir, name), 'utf8')
  }

  /**
   * Editable view of the configuration, for the console form.
   * @returns {Promise<{configPath: string, secretPath: string, secretBackend: string, source: string, format: string, stamp: string, defaultHost?: string, hosts: Record<string, unknown>[]}>} editable view.
   */
  async describe() {
    const configuration = await this.load(true)
    const [stored, secrets] = await Promise.all([this.secrets.list(), this.secrets.describe()])
    const withPassword = new Set(stored)
    return {
      configPath: this.configPath,
      secretPath: secrets.path,
      secretBackend: secrets.backend,
      source: configuration.source,
      format: configuration.format,
      stamp: configuration.stamp,
      defaultHost: configuration.defaultHost,
      // `hasPassword` is the only trace of a saved password the API exposes.
      hosts: configuration.hosts.map(host => ({ ...hostToRow(host), hasPassword: withPassword.has(host.alias) })),
    }
  }

  /**
   * Read the console preferences.
   *
   * A missing or unreadable file means "everything visible": a corrupt
   * preference file must never hide a control the user did not hide.
   * @returns {Promise<{statusBar: boolean}>} preferences.
   */
  async readUi() {
    const text = await readTextIfPresent(this.uiPath)
    if (text === undefined) return { ...DEFAULT_UI }
    try {
      const parsed = JSON.parse(text)
      const row = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
      return { statusBar: row.statusBar !== false }
    } catch {
      return { ...DEFAULT_UI }
    }
  }

  /**
   * Persist one console preference, merged into the file on disk.
   * @param {{statusBar?: boolean}} [patch] - preference patch.
   * @returns {Promise<{statusBar: boolean}>} the stored preferences.
   */
  async writeUi(patch = {}) {
    const current = await this.readUi()
    const next = {
      statusBar: typeof patch.statusBar === 'boolean' ? patch.statusBar : current.statusBar,
    }
    await writeJsonAtomic(this.uiPath, next)
    return next
  }

  /**
   * Persist a whole host list, keeping the previous file as `hosts.yaml.bak`.
   *
   * The read-modify-write runs under `hosts.lock`, and a caller that passes the
   * stamp it loaded (`expectStamp`) gets a `ConfigError` instead of silently
   * overwriting an edit made in another window.
   * @param {object[]} hosts - normalized hosts in display order.
   * @param {Record<string, unknown>} [patch] - top-level keys to change; `null` deletes one.
   * @param {{expectStamp?: string}} [options] - stamp the caller built its edit on.
   * @returns {Promise<{backup?: string, configPath: string}>} the saved paths.
   */
  async saveHosts(hosts, patch = {}, options = {}) {
    return withFileLock(this.lockPath, async () => {
      const saved = await this.#writeHosts(hosts, patch, options)
      // A raw YAML edit that drops a host must drop its password too.
      await this.secrets.retain(hosts.map(host => host.alias))
      return saved
    })
  }

  /**
   * Write the host list while the caller already holds `hosts.lock`.
   *
   * `load(true)` runs inside the lock so a read-modify-write in `upsertHost` /
   * `removeHost` / `setDefaultHost` cannot silently drop a concurrent edit.
   * @param {object[]} hosts - normalized hosts in display order.
   * @param {Record<string, unknown>} patch - top-level keys to change; `null` deletes one.
   * @param {{expectStamp?: string}} [options] - stamp the caller built its edit on.
   * @returns {Promise<{backup?: string, configPath: string}>} the saved paths.
   */
  async #writeHosts(hosts, patch = {}, options = {}) {
    const configuration = await this.load(true)
    if (options.expectStamp !== undefined && options.expectStamp !== configuration.stamp) {
      throw new ConfigError('hosts.yaml 已被其他窗口修改，请重新加载后再保存')
    }
    /** @type {Record<string, unknown>} */
    const document = { ...(configuration.document ?? {}) }
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === undefined) delete document[key]
      else document[key] = value
    }
    document.hosts = hosts.map(hostToRow)
    if (typeof document.defaultHost === 'string' && !hosts.some(host => host.alias === document.defaultHost)) {
      delete document.defaultHost
    }
    const backup = await writeTextAtomic(this.configPath, serializeHostsDocument(document))
    // A `hosts.json` sibling would shadow nothing, but leaving two sources of
    // truth next to each other is worse than retiring it.
    const sibling = await readTextIfPresent(this.configJsonPath)
    if (sibling !== undefined) {
      await writeFile(`${this.configJsonPath}.bak`, sibling, 'utf8')
      await rm(this.configJsonPath, { force: true })
    }
    this.loaded = undefined
    return { backup, configPath: this.configPath }
  }

  /**
   * Create or replace one host from the console form (rename supported).
   * @param {object} input - form values.
   * @param {string} [originalAlias] - alias being edited, when it may be renamed.
   * @param {{expectStamp?: string}} [options] - configuration stamp the form was loaded from.
   * @returns {Promise<object>} the stored host.
   */
  async upsertHost(input, originalAlias, options = {}) {
    return withFileLock(this.lockPath, async () => {
      const configuration = await this.load(true)
      const alias = String(input?.alias ?? '').trim()
      if (alias === '') throw new ConfigError('主机别名不能为空')
      if (!ALIAS_PATTERN.test(alias)) {
        throw new ConfigError(`别名 "${alias}" 不合法：只能使用字母、数字、点、下划线或连字符，以字母或数字开头，最多 64 个字符`)
      }
      const replacing = String(originalAlias ?? alias).trim()
      const hosts = [...configuration.hosts]
      const index = hosts.findIndex(host => host.alias === replacing)
      if (hosts.some(host => host.alias === alias && host.alias !== replacing)) {
        throw new ConfigError(`别名 "${alias}" 已被其他主机占用`)
      }
      // Validated before any file is touched: a rejected form must not leave
      // hosts.yaml updated while the password stayed unsaved.
      const password = typeof input?.password === 'string' ? input.password : undefined
      if (password !== undefined && password.length > MAX_PASSWORD_LENGTH) {
        throw new ConfigError(`密码过长（最多 ${MAX_PASSWORD_LENGTH} 个字符）`)
      }
      const row = normalizeHost(undefined, { ...input, alias }, 0, '主机表单')
      const previous = index >= 0 ? hosts[index] : undefined
      if (index >= 0) hosts[index] = row
      else hosts.push(row)
      const renamed = previous !== undefined && previous.alias !== alias
      await this.#writeHosts(
        hosts,
        renamed && configuration.defaultHost === previous.alias ? { defaultHost: alias } : {},
        { expectStamp: options.expectStamp },
      )
      if (renamed) {
        const cached = await this.readProfile(previous.alias)
        if (cached !== undefined) {
          await this.writeProfile(alias, { ...cached, alias })
          await rm(this.profilePath(previous.alias), { force: true })
          await rm(this.seriesPath(previous.alias), { force: true })
        }
        if (this.state?.selected === previous.alias) await this.select(alias)
      }
      if (renamed) await this.secrets.rename(previous.alias, alias)
      // An empty field means "keep what is stored"; only a value replaces it.
      if (password !== undefined && password !== '') {
        await this.secrets.set(alias, password)
      } else if (input?.clearPassword === true) {
        await this.secrets.remove(alias)
      }
      return row
    })
  }

  /**
   * Remove one host together with its cached profile.
   * @param {string} alias - host alias.
   * @param {{expectStamp?: string}} [options] - configuration stamp the console loaded.
   * @returns {Promise<{hosts: object[], selected?: string}>} remaining hosts and selection.
   */
  async removeHost(alias, options = {}) {
    return withFileLock(this.lockPath, async () => {
      const configuration = await this.load(true)
      if (!configuration.byAlias.has(alias)) throw new ConfigError(`未知主机 "${alias}"`)
      const hosts = configuration.hosts.filter(host => host.alias !== alias)
      await this.#writeHosts(
        hosts,
        configuration.defaultHost === alias ? { defaultHost: null } : {},
        { expectStamp: options.expectStamp },
      )
      await rm(this.profilePath(alias), { force: true })
      await rm(this.seriesPath(alias), { force: true })
      await this.secrets.remove(alias)
      let selected
      if (this.state?.selected === alias) {
        const next = hosts[0]?.alias
        if (next === undefined) {
          this.state = {}
          await rm(this.statePath, { force: true })
        } else {
          await this.select(next)
          selected = next
        }
      }
      return { hosts, selected }
    })
  }

  /**
   * Choose which host the console opens first.
   * @param {string} [alias] - host alias; omit (or null) to clear.
   * @param {{expectStamp?: string}} [options] - configuration stamp the console loaded.
   * @returns {Promise<void>} resolves after the write.
   */
  async setDefaultHost(alias, options = {}) {
    await withFileLock(this.lockPath, async () => {
      const configuration = await this.load(true)
      if (alias !== undefined && alias !== null && !configuration.byAlias.has(alias)) {
        throw new ConfigError(`未知主机 "${alias}"`)
      }
      await this.#writeHosts(configuration.hosts, { defaultHost: alias ?? null }, { expectStamp: options.expectStamp })
    })
  }
}
