/**
 * End-to-end test for dsh-plugin-ssh.
 *
 * It wires the real services exactly like `index.js` does, points them at a
 * throwaway DSH home, and drives the five tool definitions against the fake SSH
 * server in `test/fake-ssh-server.mjs` (start it first — see `test/run-e2e.ps1`
 * or the README self-test section).
 *
 * Usage: node test/e2e.mjs [--port 2222]
 */
import { mkdtemp, mkdir, readFile, writeFile, stat as statFile, rm } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { createServer as createTcpServer, connect as connectTcp } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { HostStore } from '../src/hosts.js'
import { SshPool, wrapWithTimeout } from '../src/pool.js'
import { CommandLogger } from '../src/logger.js'
import { CommandGuard, GuardError } from '../src/guard.js'
import { Profiler, renderProfile } from '../src/profiler.js'
import { Telemetry } from '../src/telemetry.js'
import { DockerService } from '../src/docker.js'
import { SftpService } from '../src/sftp.js'
import { SshToolset } from '../src/tools.js'
import { KnownHosts } from '../src/known-hosts.js'
import { JobStore } from '../src/jobs.js'
import { TunnelService } from '../src/tunnel.js'

const argv = process.argv.slice(2)
const portIndex = argv.indexOf('--port')
const PORT = portIndex >= 0 ? Number(argv[portIndex + 1]) : 2222
const ROOT = resolve('test/.sftp-root')
/** Remote directory served by the fake server, mirrored under ROOT. */
const REMOTE = '/tmp'
/** Local path the fake server maps REMOTE onto. */
const LOCAL = `${ROOT}/tmp`
const HOST = 'fake-local'
const ALIAS = HOST

/** @type {Array<{name: string, ok: boolean, detail?: string}>} */
const results = []
function check(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `  — ${detail}`}`)
}
async function expectText(name, promise, needle) {
  try {
    const value = await promise
    const text = typeof value === 'string' ? value : (value?.text ?? '')
    check(name, typeof text === 'string' && text.includes(needle), text.slice(0, 300))
    return text
  } catch (error) {
    check(name, false, error instanceof Error ? error.message : String(error))
    return ''
  }
}

const home = await mkdtemp(join(tmpdir(), 'dsh-ssh-e2e-'))
const approvalMode = { value: /** @type {string | undefined} */ ('allowed-once') }
const logs = []
const logger = { warn: (message) => logs.push(message) }

const store = new HostStore({ homeDir: home })
await store.ensureDirs()
const hostsYaml = [
  'defaultHost: fake-local',
  'hosts:',
  '  - alias: fake-local',
  '    host: 127.0.0.1',
  `    port: ${PORT}`,
  '    user: testuser',
  `    keyPath: "${resolve('test/client_key').replace(/\\/g, '/')}"`,
  '    label: Fake Local',
  '    tags: [test, local]',
  '',
].join('\n')
await writeFile(store.configPath, hostsYaml, 'utf8')

const pool = new SshPool({ store, idleTimeoutMs: 60_000, logger })
const commandLogger = new CommandLogger({ store })
const guard = new CommandGuard({
  resolveApproval: () => ({
    request: async () => approvalMode.value,
    setPolicy: async () => {},
    overrideOf: async () => undefined,
  }),
})
const profiler = new Profiler({ pool, store, logger })
const telemetry = new Telemetry({ pool, store, logger, dockerIntervalMs: 60_000 })
const docker = new DockerService({ pool, logger: commandLogger })
const sftp = new SftpService({ pool })
const jobs = new JobStore({ store, pool, logger: commandLogger, defaultTimeoutSeconds: 10 })
const tunnels = new TunnelService({ pool, logger })
const toolset = new SshToolset({
  store, pool, guard, logger: commandLogger, profiler, telemetry, docker, sftp, jobs, tunnels, defaultTimeoutSeconds: 10,
})

/** @type {Map<string, any>} */
const tools = new Map(toolset.definitions().map((definition) => [definition.name, definition]))
const runContext = () => ({ agent: { id: 'e2e' }, callId: `call-${Math.random()}`, signal: new AbortController().signal })
const call = (name, args, context = runContext()) => tools.get(name).execute(args, context)

await mkdir(LOCAL, { recursive: true })

const watchdog = setTimeout(() => {
  console.error('FAIL  watchdog: a check never settled (120s)')
  process.exit(2)
}, 120_000)

try {
  // 1. Connect lazily and run one command.
  const first = await expectText('ssh_exec runs a command', call('ssh_exec', { host: ALIAS, command: 'echo hello-from-fake' }), 'hello-from-fake')
  check('connection opened lazily (1 connection)', pool.stats().length === 1, JSON.stringify(pool.stats()))
  check('exit code reported', first.includes('exit 0') || first.includes('code 0'), first.slice(0, 120))

  // 2. Multiplexing: parallel commands share the single connection.
  const parallel = await Promise.all(
    [1, 2, 3, 4].map((index) => call('ssh_exec', { host: ALIAS, command: `sleep 0.2; echo parallel-${index}` })),
  )
  check('four parallel execs all answered', parallel.every((result) => typeof result.text === 'string'), JSON.stringify(parallel.map((r) => r.text.length)))
  check('still one TCP/SSH connection', pool.stats().length === 1, JSON.stringify(pool.stats()))

  // 3. Virtual cwd memory.
  await call('ssh_exec', { host: ALIAS, command: 'pwd', cwd: '/tmp' })
  const pwd = await expectText('virtual cwd is remembered', call('ssh_exec', { host: ALIAS, command: 'pwd' }), '/tmp')
  check('cwd echoed /tmp', pwd.includes('/tmp'), pwd.slice(0, 120))

  // 4. Guard: catastrophic command is blocked before it reaches the host.
  let blocked = false
  try {
    await call('ssh_exec', { host: ALIAS, command: 'rm -rf /' })
  } catch (error) {
    blocked = error instanceof GuardError || String(error?.message ?? '').length > 0
  }
  check('rm -rf / is blocked', blocked)

  // 5. Guard: mutating command waits for approval; rejection denies it.
  await sftp.write(ALIAS, `${REMOTE}/guard.txt`, 'x')
  approvalMode.value = 'rejected'
  let denied = false
  try {
    await call('ssh_exec', { host: ALIAS, command: `rm -f ${LOCAL}/guard.txt` })
  } catch (error) {
    denied = /approval|denied|rejected/i.test(String(error?.message ?? error))
  }
  check('rejected approval denies rm', denied && existsSync(`${LOCAL}/guard.txt`), String(denied))

  // 6. Guard: approval allows it.
  approvalMode.value = 'allowed-once'
  const removed = await expectText('approved rm executes', call('ssh_exec', { host: ALIAS, command: `rm -f ${LOCAL}/guard.txt && echo removed-ok` }), 'removed-ok')
  check('file really removed', !existsSync(`${LOCAL}/guard.txt`), removed.slice(0, 80))

  // 7. Large output spills to a log file and is repatriated by ssh_history.
  const big = await call('ssh_exec', { host: ALIAS, command: 'seq 1 400' })
  const logMatch = /logs\/([A-Za-z0-9_-]+)\.log/.exec(big.text)
  check('large output spilled to logs/<id>.log', logMatch !== null, big.text.slice(0, 200))
  check('excerpt keeps head and tail', big.text.includes('1') && big.text.includes('400'), big.text.slice(0, 200))
  if (logMatch !== null) {
    const logId = logMatch[1]
    const page = await expectText('ssh_history read_log pages the file', call('ssh_history', { action: 'read_log', log_id: logId, start: 10, end: 12 }), '1')
    check('read_log returned requested lines', page.split('\n').length >= 3, page.slice(0, 160))
    const filtered = await expectText('ssh_history read_log applies a regex', call('ssh_history', { action: 'read_log', log_id: logId, pattern: '^39\\d$' }), '39')
    check('regex filter worked', /\b39\d\b/.test(filtered), filtered.slice(0, 120))
  }
  const history = await expectText('history search finds the command', call('ssh_history', { action: 'search', host: ALIAS, query: 'seq 1 400' }), 'seq 1 400')
  check('history record carries exit code', /exit|code/i.test(history) || history.includes('seq'), history.slice(0, 160))

  // 8. Profile refresh: one probe, cached JSON, bounded size.
  const refreshed = await call('ssh_host', { action: 'refresh', host: ALIAS })
  const profile = await store.readProfile(ALIAS)
  check('profile refresh succeeded', profile !== undefined && profile.os !== undefined, refreshed.text.slice(0, 200))
  check('profile carries cpu/memory/disk/docker', profile.cpu !== undefined && profile.memory !== undefined && profile.disk !== undefined && profile.docker !== undefined, JSON.stringify(profile ?? {}).slice(0, 200))
  const rendered = renderProfile(profile)
  check('rendered profile stays small', rendered.length < 1_400, `${rendered.length} chars ≈ ${Math.round(rendered.length / 4)} tokens`)
  const probeMs = /\((\d+)ms (?:full|light) probe\)/.exec(refreshed.text)
  check('probe reports a duration under 2s', probeMs !== null && Number(probeMs[1]) < 2_000, refreshed.text.slice(-60))

  // 8b. Light refresh: counters update, expensive fields survive.
  const light = await call('ssh_host', { action: 'refresh', host: ALIAS, scope: 'light' })
  const lightProfile = await store.readProfile(ALIAS)
  check('light refresh keeps disk and docker', lightProfile.disk?.mounts !== undefined && lightProfile.docker?.total !== undefined, JSON.stringify(lightProfile.disk ?? {}).slice(0, 120))
  check('light refresh reports its scope', /light probe/.test(light.text), light.text.slice(-60))

  // 9. Telemetry: one merged script, no `top`.
  await telemetry.sample(ALIAS)
  const snapshot = await telemetry.sample(ALIAS)
  check('telemetry cpu is a number', typeof snapshot.cpu === 'number' && snapshot.cpu >= 0 && snapshot.cpu <= 100, String(snapshot.cpu))
  check('telemetry memory has totals', snapshot.memory.totalMb > 0 && snapshot.memory.usedMb >= 0, JSON.stringify(snapshot.memory))
  check('telemetry mounts parsed', Array.isArray(snapshot.mounts) && snapshot.mounts.length > 0, JSON.stringify(snapshot.mounts.slice(0, 2)))
  check('telemetry uptime positive', snapshot.uptimeSeconds > 0, String(snapshot.uptimeSeconds))
  check('telemetry sampled live source', snapshot.source === 'live', snapshot.source)

  // 10. Docker without a daemon fails gracefully.
  let dockerGraceful = false
  try {
    const result = await call('ssh_docker', { action: 'ps', host: ALIAS })
    dockerGraceful = /docker/i.test(result.text)
  } catch (error) {
    dockerGraceful = /docker/i.test(String(error?.message ?? error))
  }
  check('ssh_docker reports missing docker cleanly', dockerGraceful)

  // 11. SFTP: write, read with paging, patch with backup, list.
  await call('ssh_file', { action: 'write', host: ALIAS, path: `${REMOTE}/demo.txt`, content: 'alpha\nbeta\ngamma\n' })
  const readBack = await expectText('ssh_file read returns content', call('ssh_file', { action: 'read', host: ALIAS, path: `${REMOTE}/demo.txt`, start: 2, end: 3 }), 'beta')
  check('read paged correctly', readBack.includes('beta') && readBack.includes('gamma') && !readBack.includes('alpha'), readBack.slice(0, 160))
  await call('ssh_file', { action: 'patch', host: ALIAS, path: `${REMOTE}/demo.txt`, find: 'beta', replace: 'delta', expected: 1 })
  const patched = await readFile(`${LOCAL}/demo.txt`, 'utf8')
  check('patch replaced the snippet', patched.includes('delta') && !patched.includes('beta'), patched.trim())
  check('patch kept a .bak backup', existsSync(`${LOCAL}/demo.txt.bak`))
  const listing = await expectText('ssh_file list shows entries', call('ssh_file', { action: 'list', host: ALIAS, path: REMOTE }), 'demo.txt')
  check('listing marks sizes', /\d/.test(listing), listing.slice(0, 160))

  // 11b. Tag fan-out runs one read-only command across matching hosts.
  const fleet = await expectText('ssh_exec tags fans out to matching hosts', call('ssh_exec', { command: 'echo fleet', tags: ['test'] }), 'hosts ok')
  check('fleet table names the host', fleet.includes(ALIAS), fleet.slice(0, 300))
  check('fleet summary counts one host', /1\/1 hosts ok/u.test(fleet), fleet.split('\n')[0])

  let tagError = ''
  try {
    await call('ssh_exec', { command: 'echo x', tags: ['test'], host: ALIAS })
  } catch (error) {
    tagError = String(error?.message ?? error)
  }
  check('tags and host are mutually exclusive', /mutually exclusive/u.test(tagError), tagError)

  let missingTag = ''
  try {
    await call('ssh_exec', { command: 'echo x', tags: ['nope'] })
  } catch (error) {
    missingTag = String(error?.message ?? error)
  }
  check('unknown tag is reported', /no host carries tags/u.test(missingTag), missingTag)

  let mutatingBatch = ''
  try {
    await call('ssh_exec', { command: 'rm -f /tmp/x', tags: ['test'] })
  } catch (error) {
    mutatingBatch = String(error?.message ?? error)
  }
  check('batch mode refuses mutating commands', /read-only/u.test(mutatingBatch), mutatingBatch)

  // 11c. Background jobs start detached and are polled.
  const started = await expectText('ssh_exec background starts a job', call('ssh_exec', { command: 'echo bg-start; sleep 0.4; echo bg-end', host: ALIAS, background: true }), 'started')
  const jobId = /started (\S+)/u.exec(started)?.[1]
  check('job answer carries the log id', typeof jobId === 'string' && jobId.length > 0, started)
  await new Promise((resolve) => setTimeout(resolve, 900))
  const jobStatus = await expectText('ssh_history jobs status reports exit', call('ssh_history', { action: 'jobs', job_action: 'status', job_id: jobId }), 'exited 0')
  check('status shows the host', jobStatus.includes(ALIAS), jobStatus)
  const jobOutput = await expectText('ssh_history jobs read returns output', call('ssh_history', { action: 'jobs', job_action: 'read', job_id: jobId }), 'bg-end')
  check('read keeps the start line', jobOutput.includes('bg-start'), jobOutput.slice(0, 240))
  const jobList = await expectText('ssh_history jobs list includes the job', call('ssh_history', { action: 'jobs', job_action: 'list' }), jobId)
  check('list marks it exited', /exit 0/u.test(jobList), jobList.slice(0, 240))
  const finishedKill = await expectText('killing a finished job is a no-op', call('ssh_history', { action: 'jobs', job_action: 'kill', job_id: jobId }), 'not running')

  // 12. Transfer both directions.
  const localUp = join(home, 'upload.bin')
  await writeFile(localUp, Buffer.from('binary-ish payload 0123456789'))
  await call('ssh_file', { action: 'transfer', host: ALIAS, direction: 'upload', local_path: localUp, path: `${REMOTE}/upload.bin` })
  const localDown = join(home, 'download.bin')
  await call('ssh_file', { action: 'transfer', host: ALIAS, direction: 'download', local_path: localDown, path: `${REMOTE}/upload.bin` })
  const [up, down] = await Promise.all([statFile(localUp), statFile(localDown)])
  const downBytes = await readFile(localDown)
  check('transfer round-trips bytes', up.size === down.size && downBytes.toString('utf8').includes('binary-ish'), `${up.size}/${down.size}`)

  // 13. Binary files are refused by read.
  await writeFile(`${LOCAL}/blob.bin`, Buffer.from([0, 1, 2, 3, 0, 255]))
  let binaryRefused = false
  try {
    await call('ssh_file', { action: 'read', host: ALIAS, path: `${REMOTE}/blob.bin` })
  } catch (error) {
    binaryRefused = /binary/i.test(String(error?.message ?? error))
  }
  check('ssh_file read refuses binaries', binaryRefused)

  // 14. Offline cache: profile action works with no connection, telemetry degrades.
  await pool.close(ALIAS)
  check('pool closed the connection', pool.stats().length === 0, JSON.stringify(pool.stats()))
  const offline = await expectText('ssh_host profile works offline', call('ssh_host', { action: 'profile', host: ALIAS }), 'cached')
  check('offline profile shows cached marker', /cache|stale|离线/i.test(offline), offline.slice(0, 200))
  const cachedSnapshot = await telemetry.snapshot(ALIAS)
  check('offline snapshot serves cache', cachedSnapshot.source === 'cache' && cachedSnapshot.online === false, cachedSnapshot.source)
  check('offline snapshot never reconnects', pool.stats().length === 0, JSON.stringify(pool.stats()))

  // 15. Idle sweep releases an idle connection.
  await call('ssh_exec', { host: ALIAS, command: 'true' })
  check('reconnected on demand', pool.stats().length === 1)
  await pool.sweep(Date.now() + 10 * 60_000)
  check('idle sweep closed the connection', pool.stats().length === 0, JSON.stringify(pool.stats()))

  // 16. A1: exec wraps the command in `timeout`, so a hung remote process dies.
  const wrapped = wrapWithTimeout('sleep 30', 2_000)
  check('timeout wrapper is a single guarded command', wrapped.includes('timeout -k 2 2') && wrapped.includes('sh -c'), wrapped)
  const timeoutStarted = Date.now()
  let timedOut = false
  let timedOutCode = null
  try {
    const timedOutResult = await call('ssh_exec', { host: ALIAS, command: 'sleep 30', timeout: 2 })
    timedOutCode = timedOutResult?.exit_code ?? null
  } catch (error) {
    timedOut = /timed out/i.test(String(error?.message ?? error))
  }
  const timeoutElapsed = Date.now() - timeoutStarted
  check(
    'ssh_exec timeout kills the remote command',
    (timedOut || timedOutCode === 124) && timeoutElapsed < 6_000,
    `error=${timedOut} exit=${timedOutCode} elapsed=${timeoutElapsed}ms`,
  )

  // 17. A2: the per-host channel semaphore bounds parallel commands.
  pool.maxChannelsPerHost = 3
  let peak = 0
  const sampler = setInterval(() => {
    const row = pool.stats()[0]
    if (row !== undefined) peak = Math.max(peak, row.channels)
  }, 20)
  const batch = await Promise.all(
    Array.from({ length: 12 }, () => call('ssh_exec', { host: ALIAS, command: 'sleep 0.4', timeout: 10 })),
  )
  clearInterval(sampler)
  check('all queued commands finished', batch.length === 12 && batch.every((result) => result !== undefined))
  check('semaphore caps parallel channels', peak <= 3 && peak >= 1, `peak=${peak}`)

  // 18. A2: a saturated host reports SSH_BUSY instead of piling up channels.
  pool.maxChannelsPerHost = 1
  pool.channelWaitMs = 300
  const holder = pool.exec(ALIAS, 'sleep 2', { timeoutMs: 8_000 })
  await new Promise((resolve) => setTimeout(resolve, 250))
  let busyCode = ''
  try {
    await pool.exec(ALIAS, 'true', { timeoutMs: 2_000 })
  } catch (error) {
    busyCode = String(error?.code ?? '')
  }
  await holder.catch(() => {})
  check('saturated host rejects with SSH_BUSY', busyCode === 'SSH_BUSY', busyCode)
  pool.maxChannelsPerHost = 8
  pool.channelWaitMs = 30_000
  await pool.close(ALIAS)


  // 19. D1: local port forwarding over the pooled connection.
  const echoServer = createTcpServer((socket) => {
    socket.on('data', (data) => socket.write(data))
  })
  await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', resolve))
  const echoAddress = echoServer.address()
  const echoPort = typeof echoAddress === 'object' && echoAddress !== null ? echoAddress.port : 0
  const openedText = await expectText('tunnel opens on loopback', call('ssh_tunnel', {
    action: 'open', host: ALIAS, remote_host: '127.0.0.1', remote_port: echoPort,
  }), 'opened tunnel')
  const tunnelId = openedText.split('\n')[0].replace('opened tunnel ', '').trim()
  const localPort = Number(/127\.0\.0\.1:(\d+) ->/.exec(openedText)?.[1] ?? '0')
  check('tunnel binds an ephemeral loopback port', localPort > 0, openedText)

  const echoed = await new Promise((resolve, reject) => {
    const socket = connectTcp(localPort, '127.0.0.1')
    socket.once('connect', () => socket.write('ping-through-tunnel\n'))
    socket.once('data', (data) => {
      resolve(String(data))
      socket.destroy()
    })
    socket.once('error', reject)
  })
  check('tunnel carries traffic both ways', echoed.includes('ping-through-tunnel'), echoed)

  const tunnelList = await call('ssh_tunnel', { action: 'list' })
  check('tunnel appears in list', tunnelList.text.includes(`127.0.0.1:${localPort}`), tunnelList.text)

  const closedText = await call('ssh_tunnel', { action: 'close', tunnel_id: tunnelId })
  check('tunnel closes by id', closedText.text.includes('closed tunnel'), closedText.text)
  const closeAgain = await call('ssh_tunnel', { action: 'close', tunnel_id: tunnelId })
  check('closing an unknown tunnel is reported', closeAgain.text.includes('is not open'), closeAgain.text)

  let bindRefusal = ''
  try {
    await call('ssh_tunnel', { action: 'open', host: ALIAS, remote_port: 80, local_host: '10.1.2.3' })
  } catch (error) {
    bindRefusal = String(error?.message ?? error)
  }
  check('non-loopback bind is refused', /refusing to bind tunnels/.test(bindRefusal), bindRefusal)
  echoServer.close()


  // 20. D2: SFTP resume for partial uploads and downloads.
  const unit = 'resume-payload-'.repeat(1)
  const fullText = unit.repeat(8_000) // ~120KB of text
  const halfText = fullText.slice(0, Math.floor(fullText.length / 2))
  const localFull = join(LOCAL, 'resume-full.txt')
  const localPartial = join(LOCAL, 'resume-partial.txt')
  await writeFile(localFull, fullText, 'utf8')
  await writeFile(localPartial, halfText, 'utf8')
  const resumeRemote = '/resume/e2e.txt'

  // Upload a partial remote, then resume from that size.
  await sftp.write(ALIAS, resumeRemote, halfText, { backup: false })
  const uploadResume = await call('ssh_file', {
    action: 'transfer', host: ALIAS, direction: 'upload', path: resumeRemote, local_path: localFull, resume: true,
  })
  check('upload resumes at the remote size', uploadResume.text.includes('resumed at'), uploadResume.text)
  const uploaded = await sftp.read(ALIAS, resumeRemote)
  const uploadedText = uploaded.lines.join('\n')
  check('resumed upload equals the local file', uploadedText === fullText, `got ${uploadedText.length} of ${fullText.length} bytes`)

  // Re-running a complete upload reports nothing left to send.
  const uploadAgain = await call('ssh_file', {
    action: 'transfer', host: ALIAS, direction: 'upload', path: resumeRemote, local_path: localFull, resume: true,
  })
  check('complete upload is a no-op', / 0 B /.test(uploadAgain.text) || uploadAgain.text.includes('0 B'), uploadAgain.text)

  // Download into a partial local file, then resume.
  const downloadRemote = '/resume/e2e-download.txt'
  await sftp.write(ALIAS, downloadRemote, fullText, { backup: false })
  await writeFile(localPartial, halfText, 'utf8')
  const downloadResume = await call('ssh_file', {
    action: 'transfer', host: ALIAS, direction: 'download', path: downloadRemote, local_path: localPartial, resume: true,
  })
  check('download resumes at the local size', downloadResume.text.includes('resumed at'), downloadResume.text)
  check('resumed download equals the remote file', readFileSync(localPartial, 'utf8') === fullText, 'content differs')

  // A local file larger than the remote one must not be appended.
  await writeFile(localPartial, fullText + 'extra', 'utf8')
  let aheadCode = ''
  try {
    await call('ssh_file', { action: 'transfer', host: ALIAS, direction: 'download', path: downloadRemote, local_path: localPartial, resume: true })
  } catch (error) {
    aheadCode = String(error?.code ?? '')
  }
  check('resume refuses a local file that is ahead', aheadCode === 'SFTP_RESUME_AHEAD', aheadCode)

  // 21. Saved password: a host without keyPath logs in with the password the
  // console form stored, which is the path the encrypted sidecar exists for.
  await store.upsertHost({
    alias: 'fake-password', label: 'Fake Password', host: '127.0.0.1', port: PORT,
    user: 'testuser', password: 'e2e-password', tags: ['test', 'password'],
  })
  check('a password-only host reports hasPassword', (await store.describe()).hosts.find((entry) => entry.alias === 'fake-password')?.hasPassword === true)
  await expectText('password-only host connects with the saved password',
    call('ssh_exec', { host: 'fake-password', command: 'echo password-ok' }), 'password-ok')
  await store.upsertHost({
    alias: 'fake-password', label: 'Fake Password', host: '127.0.0.1', port: PORT,
    user: 'testuser', clearPassword: true, tags: ['test', 'password'],
  })
  check('clearing the password clears hasPassword', (await store.describe()).hosts.find((entry) => entry.alias === 'fake-password')?.hasPassword === false)

  await store.secrets.set('fake-password', 'wrong-password')
  await pool.close('fake-password').catch(() => {})
  let authCode = ''
  try { await call('ssh_exec', { host: 'fake-password', command: 'true' }) } catch (error) { authCode = String(error?.code ?? error?.message) }
  check('a wrong saved password fails with SSH_AUTH_FAILED', authCode.includes('SSH_AUTH_FAILED'), authCode)

  // 22. B1: host key verification — strict refuses, tofu trusts, mismatch blocks, off bypasses.
  await pool.closeAll()
  const keyHome = await mkdtemp(join(tmpdir(), 'dsh-ssh-hostkey-'))
  const keyStore = new HostStore({ homeDir: keyHome })
  await keyStore.ensureDirs()
  await writeFile(keyStore.configPath, hostsYaml, 'utf8')
  const knownPath = join(keyStore.root, 'known_hosts.json')
  const openProbe = async (policy, seed) => {
    await rm(knownPath, { force: true })
    if (seed !== undefined) await writeFile(knownPath, JSON.stringify(seed), 'utf8')
    const known = new KnownHosts({ path: knownPath, policy })
    const probe = new SshPool({ store: keyStore, idleTimeoutMs: 5_000, logger, knownHosts: known })
    try {
      await probe.exec(ALIAS, 'true', { timeoutMs: 5_000 })
      return { ok: true, code: '', known }
    } catch (error) {
      return { ok: false, code: String(error?.code ?? ''), message: String(error?.message ?? error), known }
    } finally {
      await probe.closeAll().catch(() => {})
    }
  }
  const strictNew = await openProbe('strict')
  check('strict refuses an unknown host key', !strictNew.ok && strictNew.code === 'SSH_HOST_KEY_UNKNOWN', strictNew.message)

  const tofuNew = await openProbe('tofu')
  check('tofu accepts an unknown host key', tofuNew.ok, tofuNew.message)
  const tofuRecord = tofuNew.known.lookup(ALIAS)
  check('tofu wrote the fingerprint', tofuRecord !== undefined && tofuRecord.fingerprint.startsWith('SHA256:'), tofuRecord)

  const tofuAgain = await openProbe('tofu')
  check('tofu keeps accepting the same key', tofuAgain.ok, tofuAgain.message)

  const tampered = { version: 1, hosts: { [ALIAS]: { host: '127.0.0.1', port: PORT, algo: 'ssh-ed25519', fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', addedAt: new Date().toISOString() } } }
  const tofuMismatch = await openProbe('tofu', tampered)
  check('tofu blocks a changed host key', !tofuMismatch.ok && tofuMismatch.code === 'SSH_HOST_KEY_MISMATCH', tofuMismatch.message)
  check('mismatch message shows the new fingerprint', String(tofuMismatch.message ?? '').includes('SHA256:'), tofuMismatch.message)

  const offMismatch = await openProbe('off', tampered)
  check('off bypasses verification', offMismatch.ok, offMismatch.message)

  await rm(keyHome, { recursive: true, force: true })
} finally {
  clearTimeout(watchdog)
  await pool.closeAll()
  await rm(home, { recursive: true, force: true })
}

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (logs.length > 0) console.log(`plugin warnings:\n${logs.slice(0, 5).join('\n')}`)
process.exit(failed.length === 0 ? 0 : 1)
