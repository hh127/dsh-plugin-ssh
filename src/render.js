/**
 * Markdown helpers for tool output.
 *
 * DSH transcripts render `text` blocks as Markdown, and the content-block map
 * has no table/code block type, so "structured output" means Markdown tables
 * and fenced code inside one text block. Keep this module pure: the tool layer
 * decides what to render, this file only formats.
 * @module dsh-plugin-ssh/src/render
 */

/**
 * Escape one table cell: pipes would break the row, newlines the layout.
 * @param {unknown} value - cell value.
 * @param {number} maxWidth - hard character cap; longer cells are clipped.
 * @returns {string} safe cell text; an em dash when the value is empty.
 */
export function mdCell(value, maxWidth = 48) {
  const raw = value === null || value === undefined ? '' : String(value)
  const flat = raw.replaceAll('\r\n', ' ').replaceAll('\n', ' ').replaceAll('|', '\\|')
  if (flat.trim() === '') return '—'
  if (maxWidth <= 0 || flat.length <= maxWidth) return flat
  return `${flat.slice(0, Math.max(1, maxWidth - 1))}…`
}

/**
 * Render rows as a GitHub-flavoured Markdown table.
 * @param {Record<string, unknown>[]} rows - one object per row.
 * @param {{key: string, label: string, width?: number, align?: 'left' | 'right'}[]} columns - column spec.
 * @param {{empty?: string}} [options] - text returned when there are no rows.
 * @returns {string} Markdown table, or `options.empty`.
 */
export function mdTable(rows, columns, options = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return options.empty ?? '_none_'
  const header = `| ${columns.map((column) => column.label).join(' | ')} |`
  const divider = `| ${columns.map((column) => (column.align === 'right' ? '---:' : '---')).join(' | ')} |`
  const body = rows.map((row) => `| ${columns
    .map((column) => mdCell(row[column.key], column.width ?? 48))
    .join(' | ')} |`)
  return [header, divider, ...body].join('\n')
}

/**
 * Fence a block of text so braces, pipes and indentation survive rendering.
 * @param {string} text - body.
 * @param {string} [lang] - fence language, e.g. `json`.
 * @returns {string} fenced code block.
 */
export function mdCode(text, lang = '') {
  const body = String(text ?? '').replaceAll('\r\n', '\n')
  const fence = body.includes('```') ? '````' : '```'
  return `${fence}${lang}\n${body}\n${fence}`
}

/**
 * Render key/value pairs as a two-column table.
 * @param {[string, unknown][]} pairs - label/value pairs.
 * @returns {string} Markdown table.
 */
export function mdKeyValues(pairs) {
  return mdTable(
    pairs.map(([key, value]) => ({ key, value })),
    [{ key: 'key', label: '字段' }, { key: 'value', label: '值' }],
  )
}

/**
 * Clip long tool output to a head and a tail, with a note in between.
 * @param {string[]} lines - output lines.
 * @param {{head?: number, tail?: number, note?: (skipped: number) => string}} [options] - window sizes.
 * @returns {string[]} clipped lines.
 */
export function clip(lines, options = {}) {
  const head = Math.max(0, options.head ?? 20)
  const tail = Math.max(0, options.tail ?? 60)
  const list = Array.isArray(lines) ? lines : []
  if (list.length <= head + tail) return list
  const skipped = list.length - head - tail
  const note = options.note === undefined ? `… ${skipped} lines omitted …` : options.note(skipped)
  return [...list.slice(0, head), note, ...list.slice(list.length - tail)]
}
