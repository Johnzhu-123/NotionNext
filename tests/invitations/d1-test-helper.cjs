const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const readline = require('node:readline')
const { spawn } = require('node:child_process')

/** Only the transport is mocked: production SQL runs in the real SQLite fixture. */
module.exports = async function startD1Fixture() {
  const fetchDirect = globalThis.fetch
  const child = spawn(
    'python',
    [
      '-u',
      path.join(__dirname, 'd1-fixture.py'),
      '--schema',
      path.join(__dirname, '../../scripts/invitations/schema.sql')
    ],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  )
  let stderr = ''
  child.stderr.on('data', chunk => {
    stderr = (stderr + chunk.toString()).slice(-2000)
  })
  const ready = await new Promise((resolve, reject) => {
    const lines = readline.createInterface({ input: child.stdout })
    const timeout = setTimeout(
      () => reject(new Error('SQLite API fixture did not start')),
      5000
    )
    child.once('error', reject)
    child.once('exit', code =>
      reject(new Error(`SQLite API fixture exited ${code}: ${stderr}`))
    )
    lines.once('line', line => {
      clearTimeout(timeout)
      lines.close()
      try {
        resolve(JSON.parse(line))
      } catch (error) {
        reject(error)
      }
    })
  })
  assert.equal(Number.isSafeInteger(ready.port), true)
  const baseUrl = `http://127.0.0.1:${ready.port}`
  const mappedFetch = async (url, options) => {
    const destination = new URL(url)
    assert.equal(destination.origin, 'https://api.cloudflare.com')
    assert.equal(
      destination.pathname,
      '/client/v4/accounts/' +
        'b'.repeat(32) +
        '/d1/database/22222222-2222-4222-8222-222222222222/query'
    )
    const body = JSON.parse(options.body)
    assert.equal(Array.isArray(body), false)
    assert.equal(typeof body.sql, 'string')
    return fetchDirect(`${baseUrl}/query`, options)
  }
  return {
    mappedFetch,
    async query(sql, params = []) {
      const response = await fetchDirect(`${baseUrl}/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql, params })
      })
      const body = await response.json()
      assert.equal(body.success, true)
      return body.result[0].results
    },
    async close() {
      if (child.exitCode === null) {
        const exited = new Promise(resolve => child.once('exit', resolve))
        child.stdin.end('shutdown\n')
        let timeout
        await Promise.race([
          exited,
          new Promise(resolve => {
            timeout = setTimeout(() => {
              child.kill()
              resolve()
            }, 4000)
          })
        ])
        clearTimeout(timeout)
      }
      if (fs.existsSync(ready.directory)) {
        const target = path.resolve(ready.directory)
        assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()))
        assert.match(path.basename(target), /^notionnext-invitations-fixture-/)
        fs.rmSync(target, { recursive: true, force: true })
      }
    }
  }
}
