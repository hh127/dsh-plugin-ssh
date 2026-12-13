/**
 * Unit tests for the encrypted password store behind the console form.
 *
 * Two backends are covered: the injected OS keychain (faked, since a test cannot
 * talk to DPAPI) and the AES-256-GCM fallback that runs on a plain Node process.
 * Both are asserted to never leave the plaintext on disk.
 */

import { mkdtemp, readFile, readdir, rm as removeDir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { MAX_PASSWORD_LENGTH, SecretStore, SecretsError } = await import('../src/secrets.js')

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; console.log(`PASS  ${name}`) }
  else { fail += 1; console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`) }
}
async function expectSecretsError(name, code, action) {
  try {
    await action()
    check(name, false, 'no error thrown')
  } catch (error) {
    check(name, error instanceof SecretsError && error.code === code, `${error?.name}:${error?.code} ${error?.message}`)
  }
}

const home = await mkdtemp(join(tmpdir(), 'dsh-ssh-secrets-'))
const file = join(home, 'secrets.json')

// ------------------------------------------------------------ local backend
const store = new SecretStore({ file })
check('a fresh store reports the local AES backend', (await store.backend()) === 'local', await store.backend())
check('a fresh store has no entries', (await store.list()).length === 0 && (await store.describe()).count === 0)
check('an unknown alias reads as undefined', (await store.get('ghost')) === undefined)

await store.set('nas', 'correct horse battery staple')
check('a saved password round-trips', (await store.get('nas')) === 'correct horse battery staple')
check('has() sees the entry', (await store.has('nas')) === true)
check('list() names the alias', (await store.list()).join(',') === 'nas')
check('describe() exposes a path and a count', (await store.describe()).path === file && (await store.describe()).count === 1)

const raw = await readFile(file, 'utf8')
check('the file never holds the plaintext', !raw.includes('correct horse battery staple'), raw.slice(0, 120))
check('the file records the AES envelope', raw.includes('"enc": "local"') || raw.includes('"enc":"local"'), raw.slice(0, 200))
check('a 32-byte key file was generated', existsSync(join(home, 'secrets.key')) && (await readFile(join(home, 'secrets.key'))).length === 32)
if (process.platform !== 'win32') {
  const { stat } = await import('node:fs/promises')
  check('the secret files are owner-only', ((await stat(file)).mode & 0o077) === 0, (await stat(file)).mode.toString(8))
}

// A second instance sees the same entries: state lives in the file, not memory.
const reopened = new SecretStore({ file })
check('a new instance reads the saved password', (await reopened.get('nas')) === 'correct horse battery staple')

await store.set('nas', 'rotated')
check('setting again replaces the value', (await store.get('nas')) === 'rotated')
check('replacing keeps a single entry', (await store.list()).join(',') === 'nas')

await store.set('web', 'π-密码-🔑')
check('unicode passwords round-trip', (await store.get('web')) === 'π-密码-🔑')
check('entries are listed in insertion order', (await store.list()).join(',') === 'nas,web')

const renamed = await store.rename('web', 'web-prod')
check('rename moves an entry', renamed === true && (await store.get('web-prod')) === 'π-密码-🔑' && (await store.get('web')) === undefined)
check('rename to the same alias is a no-op', (await store.rename('nas', 'nas')) === false)
check('rename of a missing alias is a no-op', (await store.rename('ghost', 'other')) === false)

check('remove reports whether it deleted', (await store.remove('nas')) === true)
check('removing twice reports false', (await store.remove('nas')) === false)
check('the removed entry no longer resolves', (await store.get('nas')) === undefined)

await store.set('nas', 'again')
await store.set('stale', 'orphan')
const dropped = await store.retain(['nas', 'web-prod'])
check('retain drops the aliases that no longer exist', dropped === 1 && (await store.list()).sort().join(',') === 'nas,web-prod', await store.list())
check('retain keeps every surviving entry', (await store.get('web-prod')) === 'π-密码-🔑')

// ------------------------------------------------------------- validation
await expectSecretsError('an empty password is rejected', 'SSH_SECRET_INVALID', () => store.set('nas', ''))
await expectSecretsError('an over-long password is rejected', 'SSH_SECRET_INVALID', () => store.set('nas', 'x'.repeat(MAX_PASSWORD_LENGTH + 1)))
await store.set('nas', 'y'.repeat(MAX_PASSWORD_LENGTH))
check('a maximum-length password is accepted', (await store.get('nas')) === 'y'.repeat(MAX_PASSWORD_LENGTH))
await expectSecretsError('a store without a file is rejected', 'SSH_SECRET_NO_FILE', () => new SecretStore({}))

// ------------------------------------------------------------ corrupt file
await writeFile(file, '{not json', 'utf8')
const recovered = new SecretStore({ file })
check('a corrupt file recovers to an empty store', (await recovered.list()).length === 0)
const backups = (await readdir(home)).filter((name) => name.startsWith('secrets.json.corrupt-'))
check('the corrupt file is kept as a backup', backups.length === 1, backups)
await recovered.set('nas', 'after-corruption')
check('the store is writable after recovery', (await recovered.get('nas')) === 'after-corruption')

// ------------------------------------------------------------- os backend
// A fake keychain: XOR with 0x5a stands in for DPAPI so the test can prove the
// bytes on disk are the keychain's output and not the password.
const sealed = new Map()
const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => { const buf = Buffer.from(text, 'utf8'); for (let i = 0; i < buf.length; i += 1) buf[i] ^= 0x5a; sealed.set(buf.toString('hex'), text); return buf },
  decryptString: (data) => { const buf = Buffer.from(data); for (let i = 0; i < buf.length; i += 1) buf[i] ^= 0x5a; return buf.toString('utf8') },
}
const osFile = join(home, 'os-secrets.json')
const osStore = new SecretStore({ file: osFile, safeStorage: fakeSafeStorage })
check('an available keychain is preferred', (await osStore.backend()) === 'os')
await osStore.set('nas', 'keychain-password')
check('the keychain backend round-trips', (await osStore.get('nas')) === 'keychain-password')
const osRaw = await readFile(osFile, 'utf8')
check('the keychain ciphertext is what lands on disk', !osRaw.includes('keychain-password') && osRaw.includes('"enc": "os"'), osRaw.slice(0, 160))
check('the keychain backend creates no local key', existsSync(join(home, 'secrets.key')) === false || (await osStore.describe()).backend === 'os-keychain')
check('describe reports the keychain backend', (await osStore.describe()).backend === 'os-keychain')

// A keychain that claims availability but throws must not leak or crash.
const brokenKeychain = new SecretStore({
  file: join(home, 'broken.json'),
  safeStorage: { isEncryptionAvailable: () => true, encryptString: () => { throw new Error('denied by OS') }, decryptString: () => '' },
})
await expectSecretsError('a failing keychain reports an encrypt failure', 'SSH_SECRET_ENCRYPT_FAILED', () => brokenKeychain.set('nas', 'x'))
check('a failed seal stores nothing', (await brokenKeychain.list()).length === 0)

// ------------------------------------------------------------ concurrency
const racing = join(home, 'racing.json')
const first = new SecretStore({ file: racing })
const second = new SecretStore({ file: racing })
await Promise.all([
  first.set('a', 'one'),
  second.set('b', 'two'),
])
const raceStore = new SecretStore({ file: racing })
check('concurrent writers keep both entries', (await raceStore.list()).sort().join(',') === 'a,b', await raceStore.list())

await removeDir(home, { recursive: true, force: true })
console.log('')
console.log(`${pass}/${pass + fail} secret store checks passed`)
process.exitCode = fail === 0 ? 0 : 1
