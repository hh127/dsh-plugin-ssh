/**
 * Unit tests for `src/redact.js`: every rule, deep value redaction, hit
 * counting and the line-buffered streaming transform.
 */

const { MASK, createRedactTransform, redactText, redactValue, totalHits } = await import('../src/redact.js')

let pass = 0
let fail = 0
function check(name, condition, detail) {
  if (condition) { pass += 1; console.log(`PASS  ${name}`) }
  else { fail += 1; console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`) }
}

// ------------------------------------------------------------ individual rules
const pem = 'before\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\nafter'
const pemOut = redactText(pem)
check('pem block masked', pemOut.text.includes('[redacted private key]') && !pemOut.text.includes('abc'), pemOut.text)
check('pem surrounds preserved', pemOut.text.startsWith('before\n') && pemOut.text.endsWith('\nafter'), pemOut.text)

const auth = 'curl -H "Authorization: Bearer sk-abc123def" https://x'
check('authorization masked', redactText(auth).text.includes(`Bearer ${MASK}`), redactText(auth).text)
const basic = 'authorization: basic dXNlcjpwYXNz'
check('basic auth masked', redactText(basic).text.includes(MASK), redactText(basic).text)

const jwt = 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
check('jwt masked', redactText(jwt).text.includes(MASK), redactText(jwt).text)

const url = 'postgres://admin:hunter2@db.internal:5432/app'
const urlOut = redactText(url).text
check('url credentials masked', urlOut.includes(`admin:${MASK}@`), urlOut)

const env = 'DB_PASSWORD=hunter2\nAPI_KEY: "abcd1234"\nSECRET_TOKEN=xyz\nexport GITHUB_TOKEN=ghp_12345678'
const envOut = redactText(env).text
check('env assignment masked', envOut.includes(`DB_PASSWORD=${MASK}`), envOut)
check('yaml style masked', envOut.includes(`API_KEY: "${MASK}"`), envOut)
check('token keyword masked', envOut.includes(`SECRET_TOKEN=${MASK}`), envOut)
check('export prefix preserved', envOut.includes('export GITHUB_TOKEN='), envOut)

// ------------------------------------------------------------ non-secrets
const harmless = 'ls -la /var/log\nNAME=production\nTIMEOUT=30'
check('harmless text untouched', redactText(harmless).text === harmless, redactText(harmless).text)
check('empty string untouched', redactText('').text === '')

// ------------------------------------------------------------ hits
const hits = redactText(`${env}\n${jwt}`).hits
check('hits reported per rule', hits.some(hit => hit.rule === 'key-value'), hits)
check('hits count > 0', hits.every(hit => hit.count > 0), hits)
check('keep limits reported rules', redactText(env, { keep: 1 }).hits.length === 1)

// ------------------------------------------------------------ deep values
const value = { env: ['TOKEN=abc12345'], nested: { password: 'p@ssw0rd' }, n: 3, ok: true, list: ['plain', 'DB_PASSWORD=zzz111'] }
const cleaned = /** @type {any} */ (redactValue(value))
check('value env masked', cleaned.env[0].includes(MASK), cleaned.env)
check('value nested masked', cleaned.nested.password === MASK, cleaned.nested)
check('value numbers kept', cleaned.n === 3 && cleaned.ok === true, cleaned)
check('value list masked', cleaned.list[1].includes(MASK), cleaned.list)
check('original untouched', value.env[0] === 'TOKEN=abc12345', value.env[0])
const state = { hits: new Map() }
redactValue(value, state)
check('totalHits counts', totalHits(state.hits) >= 3, [...state.hits])

// ------------------------------------------------------------ stream transform
const transform = createRedactTransform()
let streamed = ''
transform.on('data', chunk => { streamed += chunk.toString('utf8') })
transform.write('DB_PASSWORD=sec')
transform.write('ret\nnext line\n')
transform.end()
await new Promise(resolve => transform.once('end', resolve))
check('stream redacts split secret', streamed.includes(`DB_PASSWORD=${MASK}`) && !streamed.includes('secret'), streamed)
check('stream keeps next line', streamed.includes('next line'), streamed)
check('stream ends with newline', streamed.endsWith('\n'), streamed)

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
