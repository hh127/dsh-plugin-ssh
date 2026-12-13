/**
 * Small, dependency-free helpers shared by the plugin's host half.
 *
 * The YAML reader is deliberately a SUBSET reader: `hosts.yaml` is a file the
 * user edits by hand, so it must survive a corrupt line with a useful message
 * rather than a stack trace, and the plugin must not add a YAML dependency to
 * the profile just to read six keys per host. Anything outside the subset is
 * reported with the offending line number.
 * @module dsh-plugin-ssh/src/util
 */

import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'

/** Raised for a malformed configuration file; the message is user-facing. */
export class ConfigError extends Error {
  /**
   * @param {string} message - what is wrong and how to fix it.
   */
  constructor(message) {
    super(message)
    this.name = 'ConfigError'
  }
}

/**
 * Expand a leading `~` so `keyPath: ~/.ssh/id_ed25519` works on every platform.
 * @param {string} input - raw path from the configuration file.
 * @returns {string} absolute path.
 */
export function expandHome(input) {
  if (input === '~') return homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(homedir(), input.slice(2))
  return input
}

/**
 * Quote one shell word for `sh`.
 * @param {string} value - raw argument.
 * @returns {string} single-quoted word.
 */
export function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

/**
 * Create a fresh, sortable, collision-resistant id.
 * @param {number} [now] - epoch milliseconds; injectable for tests.
 * @returns {string} id such as `20261212-174015-a1b2c3`.
 */
export function newId(now = Date.now()) {
  const stamp = new Date(now).toISOString().replaceAll(/[-:TZ.]/g, '').slice(0, 14)
  const rand = Math.random().toString(36).slice(2, 8)
  return `${stamp}-${rand}`
}

/**
 * Split text into lines without keeping the trailing newline of the last line.
 * @param {string} text - any text.
 * @returns {string[]} lines.
 */
export function toLines(text) {
  if (text === '') return []
  return text.replace(/\n$/, '').split('\n')
}

/**
 * Keep the head and tail of a long text block and describe what was dropped.
 * @param {string} text - full output.
 * @param {{head?: number, tail?: number}} [limits] - retained line counts.
 * @returns {{text: string, omitted: number, totalLines: number}} the trimmed block.
 */
export function headTail(text, limits = {}) {
  const head = limits.head ?? 20
  const tail = limits.tail ?? 60
  const lines = toLines(text)
  if (lines.length <= head + tail) return { text: [...lines, ''].join('\n'), omitted: 0, totalLines: lines.length }
  const kept = [...lines.slice(0, head), `… ${lines.length - head - tail} lines omitted …`, ...lines.slice(-tail)]
  return { text: `${kept.join('\n')}\n`, omitted: lines.length - head - tail, totalLines: lines.length }
}

/**
 * Format a byte count for humans.
 * @param {number} bytes - count.
 * @returns {string} e.g. `1.4 MB`.
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/**
 * Read a file, returning `undefined` when it does not exist.
 * @param {string} path - file.
 * @returns {Promise<string | undefined>} contents.
 */
export async function readTextIfPresent(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && /** @type {any} */ (error).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Write JSON atomically so a crash cannot leave a half-written cache file.
 * @param {string} path - destination.
 * @param {unknown} value - JSON-serializable value.
 * @returns {Promise<void>} resolves after the rename.
 */
export async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(value, undefined, 2)}\n`, 'utf8')
  await rename(temp, path)
}

/**
 * Write text atomically, optionally keeping the previous contents as `.bak`.
 *
 * `hosts.yaml` is a file the user may also edit by hand, so a destructive save
 * keeps the previous version one rename away instead of trusting a single write.
 * @param {string} path - destination.
 * @param {string} text - full new contents.
 * @param {{backup?: boolean}} [options] - `backup: false` skips `<path>.bak`.
 * @returns {Promise<string | undefined>} path of the backup, when one was written.
 */
export async function writeTextAtomic(path, text, options = {}) {
  await mkdir(dirname(path), { recursive: true })
  let backup
  if (options.backup !== false) {
    const previous = await readTextIfPresent(path)
    if (previous !== undefined && previous !== text) {
      backup = `${path}.bak`
      await writeFile(backup, previous, 'utf8')
    }
  }
  const temp = `${path}.${process.pid}.tmp`
  await writeFile(temp, text, 'utf8')
  await rename(temp, path)
  return backup
}

/**
 * Content hash of a configuration file, used to detect concurrent edits.
 * @param {string} text - file contents.
 * @returns {string} first 16 hex characters of the SHA-1.
 */
export function contentStamp(text) {
  return createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Run `work` while holding an exclusive lock file.
 *
 * The lock is an `O_EXCL` create, so it works across processes: two DSH windows
 * (or an agent and the console form) cannot interleave a read-modify-write on
 * `hosts.yaml`. A lock older than `staleMs` is assumed to belong to a crashed
 * writer and is removed instead of blocking forever.
 * @template T
 * @param {string} lockPath - lock file to create.
 * @param {() => Promise<T>} work - critical section.
 * @param {{timeoutMs?: number, staleMs?: number}} [options] - wait budget and stale age.
 * @returns {Promise<T>} whatever `work` returns.
 */
export async function withFileLock(lockPath, work, options = {}) {
  const timeoutMs = options.timeoutMs ?? 3_000
  const staleMs = options.staleMs ?? 15_000
  const deadline = Date.now() + timeoutMs
  let handle
  for (;;) {
    try {
      handle = await open(lockPath, 'wx')
      break
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error
      let stale = false
      try {
        stale = Date.now() - (await stat(lockPath)).mtimeMs > staleMs
      } catch {
        // The holder removed it between the failed create and the stat.
        stale = true
      }
      if (stale) {
        await unlink(lockPath).catch(() => {})
        continue
      }
      if (Date.now() > deadline) {
        throw new ConfigError(`${lockPath} 被另一个窗口占用，请稍后重试`)
      }
      await new Promise(resolve => setTimeout(resolve, 40))
    }
  }
  try {
    await handle.writeFile(`${process.pid} ${randomBytes(4).toString('hex')}\n`, 'utf8')
    return await work()
  } finally {
    await handle.close().catch(() => {})
    await unlink(lockPath).catch(() => {})
  }
}

/**
 * Strip a trailing `#` comment that is not inside quotes.
 * @param {string} line - raw YAML line.
 * @returns {string} the line without its comment.
 */
function stripComment(line) {
  let quote
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]
    if (quote !== undefined) {
      if (character === quote) quote = undefined
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === '#' && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index)
  }
  return line
}

/**
 * Convert one YAML scalar token to a JavaScript value.
 * @param {string} raw - token.
 * @returns {unknown} scalar.
 */
function scalarValue(raw) {
  const token = raw.trim()
  if (token === '' || token === '~' || token === 'null') return null
  if (token === 'true') return true
  if (token === 'false') return false
  if (token.startsWith('[') && token.endsWith(']')) {
    const inner = token.slice(1, -1).trim()
    return inner === '' ? [] : inner.split(',').map(part => scalarValue(part))
  }
  if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
    return token.slice(1, -1).replaceAll(/\\(["\\nt])/g, (_, code) => (code === 'n' ? '\n' : code === 't' ? '\t' : code))
  }
  if (token.startsWith("'") && token.endsWith("'") && token.length >= 2) {
    return token.slice(1, -1)
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(token)) return Number(token)
  return token
}

/**
 * Parse the YAML subset used by `hosts.yaml`: nested mappings, block lists of
 * mappings, block lists of scalars, inline `[a, b]` lists and quoted strings.
 * @param {string} text - file contents.
 * @param {string} [file] - file name for error messages.
 * @returns {Record<string, unknown>} parsed document.
 */
export function parseYamlSubset(text, file = 'hosts.yaml') {
  const rows = []
  const source = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let index = 0; index < source.length; index += 1) {
    const line = stripComment(source[index])
    if (line.trim() === '') continue
    if (/^\t/.test(line)) {
      throw new ConfigError(`${file}:${index + 1}: tabs are not allowed for indentation, use spaces`)
    }
    rows.push({ indent: line.length - line.trimStart().length, text: line.trim(), line: index + 1 })
  }
  let cursor = 0
  const KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s:#][^:#]*?):(?:\s+(.*))?$/

  /**
   * Assign one `key: value` pair, descending when the value is a nested block.
   * @param {Record<string, unknown>} target - object being built.
   * @param {string} keyText - raw key token.
   * @param {string | undefined} rest - inline value, if any.
   * @param {number} indent - indentation of the key line.
   * @returns {void}
   */
  const assignKey = (target, keyText, rest, indent) => {
    const key = String(scalarValue(keyText))
    if (rest !== undefined && rest.trim() !== '') {
      target[key] = scalarValue(rest)
      return
    }
    const next = rows[cursor]
    if (next !== undefined && next.indent > indent) target[key] = parseBlock(next.indent)
    else if (next !== undefined && next.indent === indent && next.text.startsWith('- ')) target[key] = parseBlock(indent)
    else target[key] = null
  }

  /**
   * Parse one block at the given indentation.
   * @param {number} indent - block indentation.
   * @returns {unknown} parsed block.
   */
  const parseBlock = (indent) => {
    const first = rows[cursor]
    if (first === undefined || first.indent < indent) return null
    const blockIndent = first.indent
    if (first.text.startsWith('- ') || first.text === '-') {
      const list = []
      while (cursor < rows.length && rows[cursor].indent === blockIndent && (rows[cursor].text.startsWith('- ') || rows[cursor].text === '-')) {
        const row = rows[cursor]
        const itemText = row.text === '-' ? '' : row.text.slice(2).trim()
        cursor += 1
        const keyMatch = KEY.exec(itemText)
        if (keyMatch === null) {
          if (itemText === '') list.push(null)
          else list.push(scalarValue(itemText))
          continue
        }
        /** @type {Record<string, unknown>} */
        const item = {}
        const childIndent = rows[cursor] !== undefined && rows[cursor].indent > blockIndent ? rows[cursor].indent : blockIndent + 2
        assignKey(item, keyMatch[1], keyMatch[2], childIndent)
        while (cursor < rows.length && rows[cursor].indent === childIndent && !rows[cursor].text.startsWith('- ')) {
          const inner = rows[cursor]
          const innerMatch = KEY.exec(inner.text)
          cursor += 1
          if (innerMatch === null) {
            throw new ConfigError(`${file}:${inner.line}: expected "key: value" inside the list item`)
          }
          assignKey(item, innerMatch[1], innerMatch[2], childIndent)
        }
        list.push(item)
      }
      return list
    }
    /** @type {Record<string, unknown>} */
    const object = {}
    while (cursor < rows.length && rows[cursor].indent === blockIndent) {
      const row = rows[cursor]
      if (row.text.startsWith('- ')) break
      const match = KEY.exec(row.text)
      cursor += 1
      if (match === null) throw new ConfigError(`${file}:${row.line}: expected "key: value"`)
      assignKey(object, match[1], match[2], blockIndent)
    }
    return object
  }

  if (rows.length === 0) return {}
  const parsed = parseBlock(rows[0].indent)
  if (cursor < rows.length) {
    throw new ConfigError(`${file}:${rows[cursor].line}: unexpected indentation; check the block's alignment`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError(`${file}: the document root must be a mapping of configuration keys`)
  }
  return /** @type {Record<string, unknown>} */ (parsed)
}

/**
 * Parse a document that may be JSON or the supported YAML subset.
 * @param {string} text - file contents.
 * @param {string} [file] - name used in error messages.
 * @returns {Record<string, unknown>} parsed document.
 */
export function parseConfigDocument(text, file = 'hosts.yaml') {
  const trimmed = text.replace(/^\uFEFF/, '').trimStart()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch (error) {
      throw new ConfigError(`${file}: invalid JSON (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  return parseYamlSubset(text, file)
}
