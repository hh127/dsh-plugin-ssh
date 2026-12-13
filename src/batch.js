/**
 * Batch fan-out helpers: run one read-only command against every host carrying a tag and fold the
 * per-host results into one table, so a fleet question costs one tool call instead of N.
 *
 * Everything here is pure (no I/O, no clock): `src/tools.js` does the execution and passes plain rows,
 * so the table layout and the one-line summary stay unit-testable.
 * @module dsh-plugin-ssh/batch
 */

import { mdCell, mdTable } from './render.js'

/**
 * @typedef {{alias: string, ok: boolean, code: number | null, ms: number, sample?: string, logId?: string}} BatchRow
 */

/**
 * Trim a command's output to one short table cell: first non-empty line, collapsed whitespace.
 * @param {string | undefined} text - mixed stdout (a rendered status line may precede the body).
 * @param {number} [max] - maximum characters kept.
 * @returns {string} one-line sample.
 */
export function sampleOf(text, max = 60) {
  const lines = (text ?? '').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.replace(/\s+/gu, ' ').trim()
    if (trimmed !== '') {
      return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed
    }
  }
  return ''
}

/**
 * Fold per-host rows into one Markdown table.
 * Failures keep their own row (exit code and log id) so a partial fleet answer stays readable.
 * @param {BatchRow[]} rows - results in host order.
 * @returns {string} Markdown table, one row per host.
 */
export function batchRows(rows) {
  /** @type {{key: string, label: string, width?: number, align?: 'left' | 'right'}[]} */
  const columns = [
    { key: 'result', label: 'Result' },
    { key: 'host', label: 'Host' },
    { key: 'exit', label: 'Exit', align: 'right' },
    { key: 'cost', label: 'Cost', align: 'right' },
    { key: 'sample', label: 'Sample', width: 64 },
    { key: 'log', label: 'Log' },
  ]
  const body = rows.map(row => ({
    result: row.ok ? 'ok' : 'fail',
    host: row.alias,
    exit: row.code === null ? '—' : row.code,
    cost: `${Math.round(row.ms)}ms`,
    sample: row.sample === undefined || row.sample === '' ? '—' : row.sample,
    log: row.logId === undefined ? '—' : `logs/${row.logId}.log`,
  }))
  return mdTable(body, columns)
}

/**
 * One-line fleet summary plus the slowest host, so the model can decide whether to dig in.
 * @param {BatchRow[]} rows - results in host order.
 * @returns {{total: number, ok: number, failed: number, slowest: string | undefined}} counts and slowest alias.
 */
export function summarize(rows) {
  const ok = rows.filter(row => row.ok).length
  /** @type {BatchRow | undefined} */
  let slowest
  for (const row of rows) {
    if (slowest === undefined || row.ms > slowest.ms) slowest = row
  }
  return { total: rows.length, ok, failed: rows.length - ok, slowest: slowest?.alias }
}

/**
 * Render the model-facing head line: `2/3 hosts ok · slowest web 812ms`.
 * @param {BatchRow[]} rows - results in host order.
 * @returns {string} summary line.
 */
export function batchHeadline(rows) {
  const summary = summarize(rows)
  const slowest = rows.find(row => row.alias === summary.slowest)
  const slow = slowest === undefined ? '' : ` · slowest ${mdCell(slowest.alias)} ${Math.round(slowest.ms)}ms`
  return `${summary.ok}/${summary.total} hosts ok${summary.failed === 0 ? '' : ` · ${summary.failed} failed`}${slow}`
}
