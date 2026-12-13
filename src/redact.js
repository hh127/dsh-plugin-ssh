/**
 * Best-effort secret redaction for everything that leaves the host process:
 * tool results shown to the model, history records, log files and API JSON.
 *
 * This is defense in depth, not a guarantee: a secret inside an arbitrary
 * base64 blob is invisible to any regex. The rules below cover the shapes that
 * actually show up in `env`, `docker inspect`, `cat .env` and similar commands.
 * @module dsh-plugin-ssh/src/redact
 */

import { Transform } from 'node:stream'

/** Replacement text for a redacted value. */
export const MASK = '[redacted]'

/** @typedef {{pattern: RegExp, replace: (match: string, ...groups: string[]) => string, name: string}} Rule */

/** @type {Rule[]} */
const RULES = [
  {
    name: 'private-key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => '[redacted private key]',
  },
  {
    name: 'authorization',
    pattern: /(authorization\s*:\s*(?:bearer|basic|token)\s+)[^\s"',;]+/gi,
    replace: (_match, prefix) => `${prefix}${MASK}`,
  },
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => MASK,
  },
  {
    name: 'url-credentials',
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi,
    replace: (_match, scheme, user) => `${scheme}${user}:${MASK}@`,
  },
  {
    // `DB_PASSWORD=hunter2`, `api_key: abc`, `--token abc`, `export SECRET='x'`.
    name: 'key-value',
    pattern: /\b([A-Za-z0-9_.-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret)[A-Za-z0-9_.-]*)(\s*[=:]\s*)(["']?)([^\s"',;]{3,})\3/gi,
    replace: (_match, key, separator, quote) => `${key}${separator}${quote}${MASK}${quote}`,
  },
]

/** Key names that imply their value is a secret (`{"password": "..."}`). */
const SECRET_KEY = /pass(?:word|wd)?|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret/i

/**
 * Whether an object key names a secret, so its value can be masked wholesale.
 * @param {string} key - object key.
 * @returns {boolean} true when the key looks secret.
 */
export function isSecretKey(key) {
  return typeof key === 'string' && SECRET_KEY.test(key)
}

/**
 * Redact secrets from a string.
 * @param {string} text - text to clean.
 * @param {{keep?: number}} [options] - `keep` limits how many hits to report.
 * @returns {{text: string, hits: {rule: string, count: number}[]}} cleaned text and per-rule hit counts.
 */
export function redactText(text, options = {}) {
  if (typeof text !== 'string' || text === '') return { text: typeof text === 'string' ? text : '', hits: [] }
  let output = text
  /** @type {{rule: string, count: number}[]} */
  const hits = []
  for (const rule of RULES) {
    let count = 0
    output = output.replace(rule.pattern, (...args) => {
      count += 1
      return rule.replace(...args)
    })
    if (count > 0) hits.push({ rule: rule.name, count })
  }
  const limit = options.keep ?? 0
  if (limit > 0) {
    // The caller only needs to know that *something* was redacted.
    return { text: output, hits: hits.slice(0, limit) }
  }
  return { text: output, hits }
}

/**
 * Deep-copy a JSON-like value, redacting every string it contains.
 * @param {unknown} value - value to clean.
 * @param {{count?: boolean, hits?: Map<string, number>}} [state] - accumulator across recursion.
 * @returns {unknown} cleaned copy; non-JSON values are returned as-is.
 */
export function redactValue(value, state = {}) {
  const hits = state.hits ?? new Map()
  if (typeof value === 'string') {
    const result = redactText(value)
    for (const hit of result.hits) hits.set(hit.rule, (hits.get(hit.rule) ?? 0) + hit.count)
    state.hits = hits
    return result.text
  }
  if (Array.isArray(value)) return value.map(item => redactValue(item, { hits }))
  if (value !== null && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const copy = {}
    for (const [key, item] of Object.entries(value)) {
      if (isSecretKey(key) && (typeof item === 'string' || typeof item === 'number')) {
        hits.set('secret-key', (hits.get('secret-key') ?? 0) + 1)
        copy[key] = MASK
        continue
      }
      copy[key] = redactValue(item, { hits })
    }
    state.hits = hits
    return copy
  }
  return value
}

/**
 * Total number of redactions recorded by `redactValue`.
 * @param {Map<string, number>} hits - accumulator.
 * @returns {number} total count.
 */
export function totalHits(hits) {
  let total = 0
  for (const count of hits.values()) total += count
  return total
}

/**
 * Collect cleanup for a partially-buffered line (a chunk boundary can cut a
 * secret in half, so redaction runs per completed line, not per chunk).
 * @param {{buffer: string}} state - carry between chunks.
 * @param {string} chunk - incoming text.
 * @returns {string} redacted text safe to forward.
 */
function redactLines(state, chunk) {
  state.buffer += chunk
  const lines = state.buffer.split('\n')
  state.buffer = lines.pop() ?? ''
  // Bound the carry so a stream without newlines cannot grow without limit.
  if (state.buffer.length > 64 * 1024) {
    const overflow = state.buffer
    state.buffer = ''
    return `${redactText(overflow).text}\n`
  }
  if (lines.length === 0) return ''
  return lines.map(line => redactText(line).text).join('\n') + '\n'
}

/**
 * Streaming redactor for log sinks: line-buffered so multi-chunk secrets are
 * still caught. Call `flush()` semantics via `_flush` on end.
 * @returns {Transform} transform accepting buffers or strings.
 */
export function createRedactTransform() {
  const state = { buffer: '' }
  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        callback(null, redactLines(state, chunk.toString('utf8')))
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)))
      }
    },
    flush(callback) {
      try {
        const rest = state.buffer === '' ? '' : redactText(state.buffer).text
        state.buffer = ''
        callback(null, rest)
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)))
      }
    },
  })
}
