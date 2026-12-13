import ssh2 from 'ssh2'
import { readFileSync, existsSync, mkdirSync } from 'node:fs'
const { Client } = ssh2
const LOCAL = process.cwd() + '/test/.sftp-root/tmp'
mkdirSync(LOCAL, { recursive: true })

const log = (...args) => console.log(new Date().toISOString().slice(11, 23), ...args)
const c = new Client()
c.on('ready', () => {
  log('ready')
  c.sftp((err, sftp) => {
    if (err) return log('sftp err', err.message)
    log('sftp ok')
    sftp.stat('/tmp/guard.txt', (e, st) => {
      log('stat ->', e ? `err ${e.code} ${e.message}` : `ok ${st.size}`)
      sftp.mkdir('/tmp', (e2) => {
        log('mkdir ->', e2 ? `err ${e2.code}` : 'ok')
        const ws = sftp.createWriteStream('/tmp/guard.txt')
        ws.on('close', () => { log('close'); c.end() })
        ws.on('finish', () => log('finish'))
        ws.on('error', (e3) => { log('error', e3.message); c.end() })
        log('ending stream')
        ws.end('x', () => log('end callback fired'))
        setTimeout(() => { log('timeout: giving up'); c.end() }, 5000)
      })
    })
  })
})
c.on('error', (e) => log('conn error', e.message))
c.connect({ host: '127.0.0.1', port: 2222, username: 'testuser', privateKey: readFileSync('test/client_key') })
