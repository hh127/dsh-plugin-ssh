/**
 * SFTP file operations over the pooled connection.
 *
 * Reads are paginated by line and refuse binary content; writes back up the
 * previous file as `<path>.bak` before touching it; transfers are piped
 * stream-to-stream so a 2 GB download never becomes a 2 GB string.
 * @module dsh-plugin-ssh/src/sftp
 */

import { createReadStream, createWriteStream } from 'node:fs'
import { stat as statLocal } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { createInterface } from 'node:readline'
import { SshError } from './pool.js'

/** Refuse to load files larger than this into one string. */
const MAX_INLINE_BYTES = 8 * 1024 * 1024
/** Bytes inspected to decide whether a file is binary. */
const SNIFF_BYTES = 8 * 1024

/**
 * Promisify one callback-style SFTP call.
 * @template T
 * @param {Function} callFn - function whose last argument is a callback.
 * @returns {Promise<T>} the callback's value.
 */
function call(callFn, ...args) {
  return new Promise((resolve, reject) => {
    callFn(...args, (error, result) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve(result)
    })
  })
}

/**
 * Read up to `bytes` from the start of a remote file.
 * @param {import('ssh2').SFTPWrapper} sftp - session.
 * @param {string} path - remote path.
 * @param {number} bytes - how many bytes to sniff.
 * @returns {Promise<Buffer>} the prefix.
 */
async function sniff(sftp, path, bytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    const stream = sftp.createReadStream(path, { start: 0, end: bytes - 1 })
    stream.on('data', (chunk) => {
      chunks.push(chunk)
      size += chunk.length
    })
    stream.once('error', reject)
    stream.once('close', () => resolve(Buffer.concat(chunks).subarray(0, size)))
  })
}

/**
 * Decide whether a prefix looks binary.
 * @param {Buffer} prefix - first bytes of the file.
 * @returns {boolean} true when the content should not be shown to the model.
 */
function looksBinary(prefix) {
  if (prefix.includes(0)) return true
  let control = 0
  for (const byte of prefix) {
    const isText = byte === 9 || byte === 10 || byte === 13 || byte >= 32
    if (!isText) control += 1
  }
  return prefix.length > 0 && control / prefix.length > 0.02
}

/**
 * Ensure a remote directory exists.
 * @param {import('ssh2').SFTPWrapper} sftp - session.
 * @param {string} dir - remote directory.
 * @returns {Promise<void>} resolves once the path exists.
 */
async function mkdirp(sftp, dir) {
  if (dir === '' || dir === '/' || dir === '.') return
  const parts = dir.split('/').filter(part => part !== '')
  const absolute = dir.startsWith('/')
  let current = absolute ? '' : '.'
  for (const part of parts) {
    current = current === '' ? `/${part}` : current === '.' ? part : `${current}/${part}`
    try {
      await call(sftp.stat.bind(sftp), current)
    } catch {
      await call(sftp.mkdir.bind(sftp), current)
    }
  }
}

/**
 * SFTP operations bound to the pool.
 */
export class SftpService {
  /**
   * @param {{pool: import('./pool.js').SshPool}} options - dependencies.
   */
  constructor(options) {
    this.pool = options.pool
  }

  /**
   * Stat one remote path.
   * @param {string} alias - host alias.
   * @param {string} path - remote path.
   * @returns {Promise<{path: string, exists: boolean, type: string, size: number, modified: string | undefined}>} descriptor.
   */
  async stat(alias, path) {
    const sftp = await this.pool.sftp(alias)
    try {
      const info = await call(sftp.stat.bind(sftp), path)
      const type = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
      return {
        path,
        exists: true,
        type,
        size: info.size,
        modified: typeof info.mtime === 'number' ? new Date(info.mtime * 1000).toISOString() : undefined,
      }
    } catch {
      return { path, exists: false, type: 'missing', size: 0, modified: undefined }
    }
  }

  /**
   * List a remote directory.
   * @param {string} alias - host alias.
   * @param {string} path - remote directory.
   * @returns {Promise<{name: string, type: string, size: number, modified: string}[]>} entries.
   */
  async list(alias, path) {
    const sftp = await this.pool.sftp(alias)
    const entries = await call(sftp.readdir.bind(sftp), path)
    return entries
      .map((entry) => {
        const type = entry.attrs.isDirectory() ? 'dir' : entry.attrs.isFile() ? 'file' : 'other'
        return {
          name: entry.filename,
          type,
          size: entry.attrs.size ?? 0,
          modified: typeof entry.attrs.mtime === 'number' ? new Date(entry.attrs.mtime * 1000).toISOString() : '',
        }
      })
      .sort((left, right) => {
        if (left.type !== right.type) return left.type === 'dir' ? -1 : 1
        return left.name.localeCompare(right.name)
      })
  }

  /**
   * Read a text file, one line range at a time.
   * @param {string} alias - host alias.
   * @param {string} path - remote file.
   * @param {{start?: number, end?: number, maxLines?: number}} [options] - 1-based inclusive range.
   * @returns {Promise<{lines: string[], totalLines: number, truncated: boolean, size: number}>} page and size.
   */
  async read(alias, path, options = {}) {
    const sftp = await this.pool.sftp(alias)
    const info = await this.stat(alias, path)
    if (info.exists === false) throw new SshError(`remote path "${path}" does not exist`, 'SFTP_NOT_FOUND')
    if (info.type === 'directory') throw new SshError(`"${path}" is a directory; use action "list"`, 'SFTP_IS_DIR')
    if (info.size > MAX_INLINE_BYTES) {
      throw new SshError(
        `"${path}" is ${info.size} bytes; action "read" is for text files up to 8 MB — download it with action "transfer"`,
        'SFTP_TOO_LARGE',
      )
    }
    const prefix = await sniff(sftp, path, SNIFF_BYTES)
    if (looksBinary(prefix)) throw new SshError(`"${path}" looks like a binary file and will not be shown; use action "transfer"`, 'SFTP_BINARY')
    const start = Math.max(1, options.start ?? 1)
    const end = options.end ?? Number.POSITIVE_INFINITY
    const maxLines = Math.max(1, options.maxLines ?? 400)
    const lines = []
    let totalLines = 0
    let truncated = false
    await new Promise((resolve, reject) => {
      const stream = sftp.createReadStream(path)
      const reader = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY })
      reader.on('line', (line) => {
        totalLines += 1
        if (totalLines < start || totalLines > end) return
        if (lines.length >= maxLines) {
          truncated = true
          return
        }
        lines.push(line)
      })
      reader.once('error', reject)
      reader.once('close', () => resolve(undefined))
    })
    return { lines, totalLines, truncated, size: info.size }
  }

  /**
   * Write a text file, keeping the previous contents as `<path>.bak`.
   * @param {string} alias - host alias.
   * @param {string} path - remote file.
   * @param {string} content - full new contents.
   * @param {{backup?: boolean}} [options] - set `backup: false` for a brand new file.
   * @returns {Promise<{path: string, bytes: number, backup?: string}>} what was written.
   */
  async write(alias, path, content, options = {}) {
    const sftp = await this.pool.sftp(alias)
    const existing = await this.stat(alias, path)
    let backup
    if (existing.exists && options.backup !== false) {
      backup = `${path}.bak`
      await call(sftp.unlink.bind(sftp), backup).catch(() => undefined)
      await call(sftp.rename.bind(sftp), path, backup)
    }
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    if (parent !== '') await mkdirp(sftp, parent)
    const bytes = Buffer.byteLength(content)
    await new Promise((resolve, reject) => {
      const stream = sftp.createWriteStream(path, { mode: existing.exists ? undefined : 0o644 })
      stream.once('error', reject)
      stream.end(content, () => resolve(undefined))
    })
    return { path, bytes, backup }
  }

  /**
   * Replace one exact snippet in a remote file.
   * @param {string} alias - host alias.
   * @param {{path: string, find: string, replace: string, expected?: number}} options - patch description.
   * @returns {Promise<{path: string, replaced: number, backup?: string}>} patch result.
   */
  async patch(alias, options) {
    if (options.find === '') throw new Error('patch needs a non-empty "find" string')
    const page = await this.read(alias, options.path, { maxLines: 200_000 })
    const original = `${page.lines.join('\n')}${page.totalLines > 0 ? '\n' : ''}`
    const occurrences = original.split(options.find).length - 1
    if (occurrences === 0) throw new SshError(`"find" text was not found in "${options.path}"`, 'SFTP_PATCH_MISS')
    if (options.expected !== undefined && occurrences !== options.expected) {
      throw new SshError(
        `"find" text occurs ${occurrences} times in "${options.path}" but "expected" was ${options.expected}; nothing was written`,
        'SFTP_PATCH_AMBIGUOUS',
      )
    }
    const next = original.split(options.find).join(options.replace)
    const written = await this.write(alias, options.path, next)
    return { path: options.path, replaced: occurrences, backup: written.backup }
  }

  /**
   * Pipe a local file to the host or a remote file to disk.
   * @param {string} alias - host alias.
   * @param {{direction: 'upload' | 'download', localPath: string, remotePath: string, resume?: boolean}} options - transfer description.
   * @returns {Promise<{direction: string, localPath: string, remotePath: string, bytes: number, totalBytes?: number, resumedFrom?: number}>} bytes moved.
   */
  async transfer(alias, options) {
    const sftp = await this.pool.sftp(alias)
    if (options.direction === 'upload') {
      const local = await statLocal(options.localPath).catch(() => undefined)
      if (local === undefined) throw new SshError(`local file "${options.localPath}" does not exist`, 'SFTP_LOCAL_MISSING')
      const parent = options.remotePath.includes('/') ? options.remotePath.slice(0, options.remotePath.lastIndexOf('/')) : ''
      if (parent !== '') await mkdirp(sftp, parent)
      let start = 0
      if (options.resume === true) {
        const remote = await this.stat(alias, options.remotePath)
        if (remote.exists !== false) {
          if (remote.size > local.size) {
            throw new SshError(`remote file is larger than the local file (${remote.size} > ${local.size}); refusing to resume`, 'SFTP_RESUME_AHEAD')
          }
          if (remote.size === local.size) {
            return { direction: 'upload', localPath: options.localPath, remotePath: options.remotePath, bytes: 0, totalBytes: local.size, resumedFrom: local.size }
          }
          start = remote.size
        }
      }
      await new Promise((resolve, reject) => {
        const source = createReadStream(options.localPath, start === 0 ? undefined : { start })
        const target = start === 0
          ? sftp.createWriteStream(options.remotePath)
          : sftp.createWriteStream(options.remotePath, { flags: 'r+', start })
        source.once('error', reject)
        target.once('error', reject)
        target.once('close', () => resolve(undefined))
        source.pipe(target)
      })
      return { direction: 'upload', localPath: options.localPath, remotePath: options.remotePath, bytes: local.size - start, totalBytes: local.size, resumedFrom: start }
    }
    const remote = await this.stat(alias, options.remotePath)
    if (remote.exists === false) throw new SshError(`remote file "${options.remotePath}" does not exist`, 'SFTP_NOT_FOUND')
    let start = 0
    if (options.resume === true) {
      const local = await statLocal(options.localPath).catch(() => undefined)
      if (local !== undefined) {
        if (local.size > remote.size) {
          throw new SshError(`local file is larger than the remote file (${local.size} > ${remote.size}); refusing to resume`, 'SFTP_RESUME_AHEAD')
        }
        if (local.size === remote.size) {
          return { direction: 'download', localPath: options.localPath, remotePath: options.remotePath, bytes: 0, totalBytes: remote.size, resumedFrom: remote.size }
        }
        start = local.size
      }
    }
    await new Promise((resolve, reject) => {
      const source = sftp.createReadStream(options.remotePath, start === 0 ? undefined : { start })
      const target = start === 0
        ? createWriteStream(options.localPath)
        : createWriteStream(options.localPath, { flags: 'a' })
      source.once('error', reject)
      target.once('error', reject)
      target.once('close', () => resolve(undefined))
      source.pipe(target)
    })
    return { direction: 'download', localPath: options.localPath, remotePath: options.remotePath, bytes: remote.size - start, totalBytes: remote.size, resumedFrom: start }
  }

  /**
   * Delete one remote file (used only through the guard-approved tool path).
   * @param {string} alias - host alias.
   * @param {string} path - remote file.
   * @returns {Promise<{path: string, deleted: boolean}>} outcome.
   */
  async remove(alias, path) {
    const sftp = await this.pool.sftp(alias)
    try {
      await call(sftp.unlink.bind(sftp), path)
      return { path, deleted: true }
    } catch {
      return { path, deleted: false }
    }
  }

  /**
   * Turn a string into a remote-readable stream, for write paths that already
   * have content in memory.
   * @param {string} text - content.
   * @returns {Readable} stream.
   */
  static stream(text) {
    return Readable.from([text])
  }
}
