/**
 * Minimal SSH server for the plugin's end-to-end test.
 *
 * It is deliberately dumb: `exec` runs the received command through the local
 * `bash`, and `sftp` maps the received paths under one root directory. That is
 * enough to exercise the real ssh2 client paths (channel multiplexing, exec
 * capture, streaming transfers, profile probes) without a remote machine.
 *
 * Usage: node test/fake-ssh-server.mjs --port 2222 --key test/host_key --root <dir> [--password <secret>]
 * Prints `READY <port>` on stdout once listening.
 */
import ssh2 from 'ssh2'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

const argv = process.argv.slice(2)
function arg(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
}

const port = Number(arg('port', '2222'))
const keyPath = arg('key', 'test/host_key')
const root = path.resolve(arg('root', 'test/.sftp-root'))
fs.mkdirSync(root, { recursive: true })

/**
 * When set, password authentication only succeeds with this exact value and the
 * keyless "none" probe is rejected, so a test can prove the client really sent
 * the stored password. Public key auth keeps working for the other hosts.
 */
const requiredPassword = arg('password', undefined)

/** Map a remote path onto the sandbox root. */
function mapPath(remote) {
  const normalized = String(remote).replace(/\\/g, '/').replace(/^\/+/, '')
  const resolved = path.resolve(root, normalized)
  if (!resolved.startsWith(root)) throw new Error('escape')
  return resolved
}

const V3 = { READ: 1, WRITE: 2, APPEND: 4, CREAT: 8, TRUNC: 16, EXCL: 32 }

/** Increments per emulated /proc/stat read so CPU deltas are non-zero. */
let sampleTick = 0

function handleSftp(sftp) {
  const handles = new Map()
  let next = 1
  const newHandle = (value) => {
    const id = next++
    handles.set(id, value)
    const buffer = Buffer.alloc(4)
    buffer.writeUInt32BE(id, 0)
    return buffer
  }
  const ok = (reqid, message) => sftp.status(reqid, 0, message)
  const handleOk = (reqid, value) => sftp.handle(reqid, newHandle(value))
  const fail = (reqid) => sftp.status(reqid, 2)

  const attrsOf = (stat) => ({
    mode: stat.mode,
    uid: stat.uid,
    gid: stat.gid,
    size: stat.size,
    atime: Math.floor(stat.atimeMs / 1000),
    mtime: Math.floor(stat.mtimeMs / 1000),
  })

  sftp.on('REALPATH', (reqid, remote) => {
    if (remote === '.' || remote === '/') return sftp.name(reqid, [{ filename: '/', longname: '/', attrs: {} }])
    sftp.name(reqid, [{ filename: remote, longname: remote, attrs: {} }])
  })

  sftp.on('STAT', (reqid, remote) => {
    try {
      sftp.attrs(reqid, attrsOf(fs.statSync(mapPath(remote))))
    } catch { fail(reqid) }
  })

  sftp.on('LSTAT', (reqid, remote) => {
    try {
      sftp.attrs(reqid, attrsOf(fs.lstatSync(mapPath(remote))))
    } catch { fail(reqid) }
  })

  sftp.on('FSTAT', (reqid, handle) => {
    try {
      const entry = handles.get(handle.readUInt32BE(0))
      if (entry?.fd === undefined) return fail(reqid)
      sftp.attrs(reqid, attrsOf(fs.fstatSync(entry.fd)))
    } catch { fail(reqid) }
  })

  sftp.on('OPEN', (reqid, remote, flags, attrs) => {
    try {
      const target = mapPath(remote)
      let mode = 'r'
      if (flags & V3.WRITE) {
        if (flags & V3.APPEND) mode = 'a'
        else mode = flags & V3.TRUNC ? 'w+' : 'r+'
      } else if (flags & V3.CREAT) {
        mode = fs.existsSync(target) ? 'r+' : 'w+'
      } else if (flags & V3.CREAT) {
        mode = 'w+'
      }
      if ((flags & V3.CREAT) && mode === 'r') mode = 'r+'
      const fd = fs.openSync(target, mode)
      handleOk(reqid, { fd })
    } catch { fail(reqid) }
  })

  sftp.on('READ', (reqid, handle, offset, length) => {
    try {
      const entry = handles.get(handle.readUInt32BE(0))
      if (entry?.fd === undefined) return fail(reqid)
      const buffer = Buffer.alloc(length)
      const read = fs.readSync(entry.fd, buffer, 0, length, offset)
      if (read <= 0) return sftp.status(reqid, 1)
      sftp.data(reqid, buffer.subarray(0, read))
    } catch { fail(reqid) }
  })

  sftp.on('WRITE', (reqid, handle, offset, data) => {
    try {
      const entry = handles.get(handle.readUInt32BE(0))
      if (entry?.fd === undefined) return fail(reqid)
      fs.writeSync(entry.fd, data, 0, data.length, offset)
      ok(reqid)
    } catch { fail(reqid) }
  })

  sftp.on('CLOSE', (reqid, handle) => {
    try {
      const entry = handles.get(handle.readUInt32BE(0))
      handles.delete(handle.readUInt32BE(0))
      if (entry?.fd !== undefined) fs.closeSync(entry.fd)
      ok(reqid)
    } catch { fail(reqid) }
  })

  sftp.on('OPENDIR', (reqid, remote) => {
    try {
      const entries = fs.readdirSync(mapPath(remote), { withFileTypes: true }).map((entry) => {
        const full = path.join(mapPath(remote), entry.name)
        const stat = fs.lstatSync(full)
        return { filename: entry.name, longname: `${entry.name}`, attrs: attrsOf(stat) }
      })
      handleOk(reqid, { entries })
    } catch { fail(reqid) }
  })

  sftp.on('READDIR', (reqid, handle) => {
    const entry = handles.get(handle.readUInt32BE(0))
    if (entry?.entries === undefined) return fail(reqid)
    if (entry.entries.length === 0) return sftp.status(reqid, 1)
    sftp.name(reqid, entry.entries)
    entry.entries = []
  })

  sftp.on('MKDIR', (reqid, remote) => {
    try {
      fs.mkdirSync(mapPath(remote), { recursive: true })
      ok(reqid)
    } catch { fail(reqid) }
  })

  sftp.on('RMDIR', (reqid, remote) => {
    try {
      fs.rmdirSync(mapPath(remote))
      ok(reqid)
    } catch { fail(reqid) }
  })

  sftp.on('REMOVE', (reqid, remote) => {
    try {
      fs.unlinkSync(mapPath(remote))
      ok(reqid)
    } catch { fail(reqid) }
  })

  sftp.on('RENAME', (reqid, from, to) => {
    try {
      fs.renameSync(mapPath(from), mapPath(to))
      ok(reqid)
    } catch { fail(reqid) }
  })

  sftp.on('SETSTAT', (reqid, remote, attrs) => {
    try {
      if (attrs?.size !== undefined) fs.truncateSync(mapPath(remote), attrs.size)
      ok(reqid)
    } catch { fail(reqid) }
  })

  sftp.on('FSETSTAT', (reqid) => { ok(reqid) })
}

const { Server } = ssh2
const server = new Server({ hostKeys: [fs.readFileSync(keyPath)] }, (client) => {
  client.on('authentication', (ctx) => {
    if (requiredPassword !== undefined) {
      if (ctx.method === 'publickey') return ctx.accept()
      if (ctx.method === 'password' && ctx.password === requiredPassword) return ctx.accept()
      return ctx.reject(['password', 'publickey'])
    }
    if (ctx.method === 'password' || ctx.method === 'publickey' || ctx.method === 'none') ctx.accept()
    else ctx.reject(['password', 'publickey'])
  })
  client.on('ready', () => {
    // Loopback forwarding: bridge direct-tcpip channels to a real local socket.
    client.on('tcpip', (accept, reject, info) => {
      const stream = accept()
      const target = net.connect(info.destPort, info.destIP || '127.0.0.1', () => {
        stream.pipe(target).pipe(stream)
      })
      target.on('error', () => {
        try {
          stream.close()
        } catch {}
      })
      stream.on('close', () => target.destroy())
    })
    client.on('session', (accept) => {
      const session = accept()
      session.on('exec', (acceptExec, rejectExec, info) => {
        const stream = acceptExec()
        // Emulate Linux /proc so telemetry parsing is meaningful on any host OS.
        if (info.command.includes('/proc/stat') && info.command.includes('@@--@@')) {
          sampleTick += 1
          const idle = 8000 + sampleTick * 50
          const busy = 500 + sampleTick * 25
          stream.write([
            `cpu  ${1000 + sampleTick * 30} 0 ${busy} ${idle} 200 0 0 0`,
            '@@--@@',
            'MemTotal:       16384000 kB',
            'MemFree:         8192000 kB',
            'MemAvailable:    8192000 kB',
            '@@--@@',
            '0.52 0.41 0.35 1/200 12345',
            '@@--@@',
            '98765.43 123456.78',
            '@@--@@',
            'Filesystem     1024-blocks    Used Available Capacity Mounted on',
            '/dev/sda1        104857600 52428800  52428800      50% /',
            '/dev/sdb1        209715200 10485760 199229440       5% /data',
            '',
          ].join('\n'))
          stream.exit(0)
          stream.end()
          return
        }
        const child = spawn('bash', ['-c', info.command], {
          env: { ...process.env, TERM: 'dumb', LANG: 'C' },
          cwd: root,
        })
        child.stdout.on('data', (chunk) => stream.write(chunk))
        child.stderr.on('data', (chunk) => stream.stderr.write(chunk))
        child.on('close', (code) => {
          stream.exit(code ?? 0)
          stream.end()
        })
      })
      session.on('sftp', (acceptSftp) => handleSftp(acceptSftp()))
      session.on('pty', (acceptPty, rejectPty) => rejectPty())
      session.on('shell', (acceptShell, rejectShell) => rejectShell())
    })
  })
  client.on('error', () => {})
})

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`READY ${port}\n`)
})

process.on('SIGTERM', () => { server.close(); process.exit(0) })
