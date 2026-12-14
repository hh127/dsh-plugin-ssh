/**
 * Unit tests for the visual host editor backend: `HostStore.saveHosts`,
 * `upsertHost`, `removeHost`, `setDefaultHost` and the YAML writer.
 *
 * Runs against a throwaway `$DSH_HOME` so the real `~/.dsh/ssh` is untouched.
 */

import { mkdtemp, readFile, rm as removeDir, writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { HostStore, hostToRow, serializeHostsDocument } = await import('../src/hosts.js')
const { ConfigError } = await import('../src/util.js')

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; console.log(`PASS  ${name}`) }
  else { fail += 1; console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`) }
}
async function exists(path) {
  try { await access(path); return true } catch { return false }
}
async function expectConfigError(name, action) {
  try {
    await action()
    check(name, false, 'no error thrown')
  } catch (error) {
    check(name, error instanceof ConfigError, String(error))
  }
}

const home = await mkdtemp(join(tmpdir(), 'dsh-ssh-config-'))
const store = new HostStore({ homeDir: home })
await store.ensureDirs()

// ------------------------------------------------------------ YAML writer
const document = serializeHostsDocument({
  defaultHost: 'nas',
  connectTimeoutSeconds: 20,
  hosts: [
    { alias: 'nas', label: 'NAS box', host: '192.168.1.10', port: 22, user: 'root', tags: ['nas', 'storage'], note: 'line one\nline two', keyPath: '~/.ssh/id_ed25519' },
    { alias: 'web', host: '10.0.0.2', port: 2222, user: 'deploy', passwordEnv: 'DSH_WEB_PW' },
  ],
})
check('writer keeps the managed-by header', document.startsWith('# Managed by the DSH SSH console'))
check('writer quotes the multi-line note', document.includes('"line one\\nline two"'), document)
check('writer emits block tags', document.includes('    tags:\n      - nas\n      - storage'), document)
check('writer keeps the tilde path as a scalar', document.includes('keyPath:') && document.includes('~/.ssh/id_ed25519'), document)

// --------------------------------------------------------- initial save
const host = (overrides) => ({
  alias: 'nas', label: 'NAS box', host: '192.168.1.10', port: 22, user: 'root',
  keyPath: '~/.ssh/id_ed25519', tags: ['nas'], note: '', ...overrides,
})
await store.saveHosts([host()])
const first = await store.load(true)
check('save writes yaml', first.format === 'yaml')
check('round-trips the alias', first.hosts.length === 1 && first.hosts[0].alias === 'nas')
check('round-trips the key path as an absolute path', typeof first.hosts[0].keyPath === 'string' && first.hosts[0].keyPath.replaceAll('\\', '/').endsWith('.ssh/id_ed25519'), first.hosts[0].keyPath)
check('round-trips tags', JSON.stringify(first.hosts[0].tags) === '["nas"]', first.hosts[0].tags)
check('no backup on the very first write', (await exists(`${store.configPath}.bak`)) === false)

await store.saveHosts([host({ note: 'second write' })])
check('second write keeps a .bak', await exists(`${store.configPath}.bak`))
check('backup holds the previous content', (await readFile(`${store.configPath}.bak`, 'utf8')).includes('NAS box'))

// ------------------------------------------- legacy hosts.json retirement
await writeFile(store.configJsonPath, JSON.stringify({ hosts: [{ alias: 'old', host: '1.1.1.1', user: 'root' }] }), 'utf8')
await store.saveHosts([host()])
check('legacy hosts.json is retired', (await exists(store.configJsonPath)) === false)
check('retired hosts.json is backed up', await exists(`${store.configJsonPath}.bak`))

// ------------------------------------------------------------- upsert
await store.upsertHost(host({ alias: 'web', host: '10.0.0.2', port: 2222, user: 'deploy', keyPath: '' }))
let configuration = await store.load(true)
check('upsert appends a host', configuration.hosts.map((entry) => entry.alias).join(',') === 'nas,web')
check('upsert defaults the port', configuration.hosts[1].port === 2222)

await store.upsertHost({ ...hostToRow(configuration.hosts[1]), user: 'ops', tags: 'prod, edge' })
configuration = await store.load(true)
check('upsert edits in place', configuration.hosts.length === 2 && configuration.hosts[1].user === 'ops')
check('upsert accepts comma separated tags', JSON.stringify(configuration.hosts[1].tags) === '["prod","edge"]', configuration.hosts[1].tags)

// Per-host key policy flows through the form payload, the YAML file and the reload.
await store.upsertHost({ ...hostToRow((await store.load(true)).hosts[1]), hostKeyPolicy: 'strict' })
configuration = await store.load(true)
check('upsert stores a per-host key policy', configuration.hosts[1].hostKeyPolicy === 'strict', String(configuration.hosts[1].hostKeyPolicy))
check('per-host key policy survives the file', (await readFile(store.configPath, 'utf8')).includes('hostKeyPolicy: strict'))
check('describe exposes the key policy', (await store.describe()).hosts[1].hostKeyPolicy === 'strict')
await store.upsertHost({ ...hostToRow((await store.load(true)).hosts[1]), hostKeyPolicy: 'bogus' })
check('unknown key policies are dropped', (await store.load(true)).hosts[1].hostKeyPolicy === undefined)

// ------------------------------------------------------------- rename
await store.writeProfile('web', { alias: 'web', os: { pretty: 'Debian' } })
await store.select('web')
await store.setDefaultHost('web')
await store.upsertHost({ ...hostToRow((await store.load(true)).hosts[1]), alias: 'web-new' }, 'web')
configuration = await store.load(true)
check('rename replaces the alias', configuration.hosts.map((entry) => entry.alias).join(',') === 'nas,web-new')
check('rename moves the profile cache', await exists(join(store.profilesDir, 'web-new.json')) && !(await exists(join(store.profilesDir, 'web.json'))))
check('rename follows the default host', (await store.describe()).defaultHost === 'web-new')
check('rename follows the selection', (await store.selected()) === 'web-new')

// ---------------------------------------------------------- validation
await expectConfigError('rejects a blank alias', () => store.upsertHost({ ...host(), alias: '  ' }))
await expectConfigError('rejects a bad alias', () => store.upsertHost({ ...host(), alias: '-bad alias-' }))
await expectConfigError('rejects a duplicate alias', () => store.upsertHost({ ...host(), alias: 'nas' }, 'web-new'))
await expectConfigError('rejects an unknown delete', () => store.removeHost('ghost'))
await expectConfigError('rejects an unknown default', () => store.setDefaultHost('ghost'))

// ------------------------------------------------------------- delete
await store.removeHost('web-new')
configuration = await store.load(true)
check('delete removes the host', configuration.hosts.map((entry) => entry.alias).join(',') === 'nas')
check('delete removes the profile', (await exists(join(store.profilesDir, 'web-new.json'))) === false)
check('delete falls back to the first host', (await store.selected()) === 'nas')
check('delete clears a dangling default', (await store.describe()).defaultHost === undefined)

await store.setDefaultHost('nas')
await store.removeHost('nas')
configuration = await store.load(true)
check('deleting the last host leaves an empty config', configuration.hosts.length === 0)
check('deleting the last host clears the selection', (await store.selected()) === undefined && !(await exists(store.statePath)))

// --------------------------------------------- empty list + re-read file
await store.upsertHost(host({ alias: 'again' }))
check('empty config can be refilled', (await store.load(true)).hosts[0].alias === 'again')
const text = await readFile(store.configPath, 'utf8')
check('saved file is valid yaml-ish text', text.includes('hosts:') && text.includes('- alias: again'), text)

// ------------------------------------------- concurrent-save protection
const lockPath = store.lockPath
const stamped = await store.describe()
check('describe exposes a content stamp', typeof stamped.stamp === 'string' && stamped.stamp.length > 0, stamped.stamp)
check('a save leaves no lock file behind', (await exists(lockPath)) === false)
await store.upsertHost(host({ alias: 'locked' }), undefined, { expectStamp: stamped.stamp })
check('a save with the current stamp is accepted', (await store.load(true)).hosts.some((entry) => entry.alias === 'locked'))
await expectConfigError('a stale stamp is rejected', () =>
  store.upsertHost(host({ alias: 'stale' }), undefined, { expectStamp: stamped.stamp }))

await writeFile(lockPath, 'other window\n')
const lockStarted = Date.now()
await expectConfigError('a held lock makes the save fail fast', () => store.upsertHost(host({ alias: 'blocked' })))
check('the lock wait gives up quickly', Date.now() - lockStarted < 4_000, Date.now() - lockStarted)
const lockAge = new Date(Date.now() - 60_000)
await import('node:fs/promises').then(({ utimes }) => utimes(lockPath, lockAge, lockAge))
await store.upsertHost(host({ alias: 'after-stale' }))
check('a stale lock is reclaimed', (await store.load(true)).hosts.some((entry) => entry.alias === 'after-stale'))
check('the reclaimed lock is cleaned up', (await exists(lockPath)) === false)

// Two writers racing: the lock must serialize load→write so neither edit is lost.
await Promise.all([
  store.upsertHost(host({ alias: 'race-a' })),
  store.upsertHost(host({ alias: 'race-b' })),
])
const raced = (await store.load(true)).hosts.map((entry) => entry.alias)
check('racing saves keep both hosts', raced.includes('race-a') && raced.includes('race-b'), raced)

// ------------------------------------------------------- saved passwords
// The form can store a login password; it must land in the encrypted sidecar,
// never in hosts.yaml, and it must follow the host on rename and delete.
await store.upsertHost(host({ alias: 'pw-host', keyPath: '', password: 'hunter2' }))
let described = await store.describe()
const pwRow = described.hosts.find((entry) => entry.alias === 'pw-host')
check('upsert records a saved password', pwRow?.hasPassword === true, pwRow)
check('describe never returns the password itself', JSON.stringify(described).includes('hunter2') === false)
check('describe reports where the secrets live', typeof described.secretPath === 'string' && described.secretPath.endsWith('secrets.json'), described.secretPath)
check('the secret sidecar decrypts the password', (await store.secrets.get('pw-host')) === 'hunter2')
check('hosts.yaml stays free of the password', (await readFile(store.configPath, 'utf8')).includes('hunter2') === false)

await store.upsertHost({ ...hostToRow((await store.load(true)).hosts.find((entry) => entry.alias === 'pw-host')), password: '' })
check('an empty password keeps the stored one', (await store.secrets.get('pw-host')) === 'hunter2')
check('an empty password keeps hasPassword', (await store.describe()).hosts.find((entry) => entry.alias === 'pw-host')?.hasPassword === true)

await store.upsertHost({ ...hostToRow((await store.load(true)).hosts.find((entry) => entry.alias === 'pw-host')), clearPassword: true })
check('clearPassword drops the stored password', (await store.secrets.get('pw-host')) === undefined)
check('clearPassword clears hasPassword', (await store.describe()).hosts.find((entry) => entry.alias === 'pw-host')?.hasPassword === false)
await expectConfigError('rejects an over-long password', () => store.upsertHost(host({ alias: 'pw-host', password: 'x'.repeat(4097) })))

await store.upsertHost(host({ alias: 'pw-host', keyPath: '', password: 'keep-me' }))
await store.upsertHost({ ...hostToRow((await store.load(true)).hosts.find((entry) => entry.alias === 'pw-host')), alias: 'pw-renamed' }, 'pw-host')
check('rename carries the password to the new alias', (await store.secrets.get('pw-renamed')) === 'keep-me' && (await store.secrets.get('pw-host')) === undefined)
check('rename keeps the console flag in sync', (await store.describe()).hosts.find((entry) => entry.alias === 'pw-renamed')?.hasPassword === true)

await store.removeHost('pw-renamed')
check('delete removes the stored password', (await store.secrets.get('pw-renamed')) === undefined)

// ------------------------------------------------------- console preferences
// The strip switch is a preference file, not host config: writing it must not
// touch hosts.yaml, and a corrupt file must fall back to "everything visible".
check('preferences default to visible', JSON.stringify(await store.readUi()) === JSON.stringify({ statusBar: true }))
check('preferences never appear in hosts.yaml', (await readFile(store.configPath, 'utf8')).includes('statusBar') === false)
const savedUi = await store.writeUi({ statusBar: false })
check('writeUi returns the stored value', savedUi.statusBar === false)
check('writeUi lands in ui.json', JSON.parse(await readFile(store.uiPath, 'utf8')).statusBar === false)
check('preferences survive a new store instance', (await new HostStore({ homeDir: home }).readUi()).statusBar === false)
await writeFile(store.uiPath, '{not json', 'utf8')
check('a corrupt preference file falls back to visible', (await store.readUi()).statusBar === true)
check('host config is untouched by preference writes', (await store.load(true)).hosts.some((entry) => entry.alias === 'race-a'))

await removeDir(home, { recursive: true, force: true })
console.log('')
console.log(`${pass}/${pass + fail} config store checks passed`)
process.exitCode = fail === 0 ? 0 : 1
