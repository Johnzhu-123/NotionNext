const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
const readline = require('node:readline')
const { spawn } = require('node:child_process')
const store = require('../../lib/invitations/store')
const { schemaStatements } = require('../../scripts/setup-invitation-store')

let fixture
let fixtureDirectory
let baseUrl
let originalFetch
let originalEnvironment
let mappedFetch

const fixtureEnvironment = {
  INVITATION_STORE_BACKEND: 'd1',
  INVITATION_D1_ACCOUNT_ID: 'a'.repeat(32),
  INVITATION_D1_DATABASE_ID: '11111111-1111-4111-8111-111111111111',
  INVITATION_D1_API_TOKEN: 'fixture-token',
  INVITATION_ADMIN_USER_IDS: ''
}

function randomHash() {
  return crypto.randomBytes(32).toString('hex')
}

function userId(label = 'reviewed') {
  return `user_${label}_${crypto.randomBytes(8).toString('hex')}`
}

function records(count = 1) {
  const batchId = crypto.randomUUID()
  const issuedAt = Date.now()
  return Array.from({ length: count }, () => ({
    hash: randomHash(),
    batchId,
    issuedAt,
    legacy: false
  }))
}

async function rawQuery(sql, params = []) {
  const response = await originalFetch(`${baseUrl}/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql, params })
  })
  assert.equal(response.ok, true)
  const body = await response.json()
  assert.equal(body.success, true)
  return body.result[0].results
}

async function reservedCode() {
  const [record] = records()
  const token = randomHash()
  await store.issueInvites([record])
  await store.reserveInvite(record.hash, token)
  return { record, token }
}

function assertStoreError(error, code) {
  assert.equal(error instanceof store.InvitationStoreError, true)
  assert.equal(error.code, code)
  return true
}

before(async () => {
  originalFetch = globalThis.fetch
  originalEnvironment = Object.fromEntries(
    Object.keys(fixtureEnvironment).map(key => [key, process.env[key]])
  )
  Object.assign(process.env, fixtureEnvironment)
  fixture = spawn(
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
  fixture.stderr.on('data', chunk => {
    stderr = (stderr + chunk.toString()).slice(-2000)
  })
  const ready = await new Promise((resolve, reject) => {
    const lines = readline.createInterface({ input: fixture.stdout })
    const timeout = setTimeout(
      () => reject(new Error('SQLite fixture did not start')),
      5000
    )
    fixture.once('error', reject)
    fixture.once('exit', code =>
      reject(new Error(`SQLite fixture exited ${code}: ${stderr}`))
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
  fixtureDirectory = ready.directory
  baseUrl = `http://127.0.0.1:${ready.port}`
  mappedFetch = async (url, options) => {
    // Production config still targets the fixed official provider. Only the
    // test transport maps that HTTPS URL to the local SQLite HTTP fixture.
    const official = new URL(url)
    assert.equal(official.origin, 'https://api.cloudflare.com')
    assert.equal(
      official.pathname.endsWith(
        '/d1/database/11111111-1111-4111-8111-111111111111/query'
      ),
      true
    )
    const body = JSON.parse(options.body)
    assert.equal(Array.isArray(body), false)
    assert.equal(typeof body.sql, 'string')
    return originalFetch(`${baseUrl}/query`, options)
  }
  globalThis.fetch = mappedFetch
})

after(async () => {
  if (originalFetch) globalThis.fetch = originalFetch
  if (originalEnvironment) {
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  if (fixture && fixture.exitCode === null) {
    const exited = new Promise(resolve => fixture.once('exit', resolve))
    fixture.stdin.end('shutdown\n')
    let timeout
    await Promise.race([
      exited,
      new Promise(resolve => {
        timeout = setTimeout(() => {
          fixture.kill()
          resolve()
        }, 4000)
      })
    ])
    clearTimeout(timeout)
  }
  if (fixtureDirectory && fs.existsSync(fixtureDirectory)) {
    const target = path.resolve(fixtureDirectory)
    assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()))
    assert.equal(
      path.basename(target).startsWith('notionnext-invitations-fixture-'),
      true
    )
    fs.rmSync(target, { recursive: true, force: true })
  }
})

test('public D1 REST fixture rejects array bodies and executes real single-statement transactions', async () => {
  const rejected = await originalFetch(`${baseUrl}/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([{ sql: 'SELECT 1', params: [] }])
  })
  assert.equal(rejected.status, 400)
  const triggers = await rawQuery(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'invitation_redeem'"
  )
  assert.equal(triggers.length, 1)
  assert.equal(store.validateConfig(), true)
})

test('24 concurrent reservations of one issued code grant only one browser token', async () => {
  const [record] = records()
  await store.issueInvites([record])
  const tokens = Array.from({ length: 24 }, randomHash)
  const attempts = await Promise.allSettled(
    tokens.map(token => store.reserveInvite(record.hash, token))
  )
  const winners = attempts.flatMap((result, index) =>
    result.status === 'fulfilled' ? [index] : []
  )
  assert.equal(winners.length, 1)
  for (const result of attempts) {
    if (result.status === 'rejected')
      assertStoreError(result.reason, 'INVITATION_UNAVAILABLE')
  }
  assert.equal(
    (await store.getReservation(tokens[winners[0]])).codeHash,
    record.hash
  )
  const rows = await rawQuery(
    'SELECT reserved_hash, redeemed_by FROM invitation_codes WHERE hash = ?',
    [record.hash]
  )
  assert.equal(rows[0].reserved_hash, tokens[winners[0]])
  assert.equal(rows[0].redeemed_by, null)
})

test('40 concurrent accounts sharing one reservation bind exactly one account atomically', async () => {
  const { record, token } = await reservedCode()
  const users = Array.from({ length: 40 }, () => userId('race'))
  const attempts = await Promise.allSettled(
    users.map(id => store.redeemReservation(token, id))
  )
  const winners = attempts.flatMap((result, index) =>
    result.status === 'fulfilled' ? [index] : []
  )
  assert.equal(winners.length, 1)
  const winner = users[winners[0]]
  for (const result of attempts) {
    if (result.status === 'rejected')
      assertStoreError(result.reason, 'INVITATION_UNAVAILABLE')
  }
  const owned = await rawQuery(
    'SELECT user_id FROM invitation_users WHERE code_hash = ?',
    [record.hash]
  )
  assert.deepEqual(
    owned.map(row => row.user_id),
    [winner]
  )
  const code = (
    await rawQuery(
      'SELECT redeemed_by, reserved_hash, reserved_until FROM invitation_codes WHERE hash = ?',
      [record.hash]
    )
  )[0]
  assert.equal(code.redeemed_by, winner)
  assert.equal(code.reserved_hash, null)
  assert.equal(code.reserved_until, null)
  assert.equal((await store.getUserAccess(winner)).codeHash, record.hash)
  assert.equal(await store.getReservation(token), null)
})

test('same-account retries stay idempotent and never consume a second code', async () => {
  const { record, token } = await reservedCode()
  const id = userId('retry')
  const first = await store.redeemReservation(token, id)
  const retries = await Promise.all(
    Array.from({ length: 20 }, () => store.redeemReservation(token, id))
  )
  assert.equal(
    retries.every(
      result => result.userId === id && result.codeHash === record.hash
    ),
    true
  )
  const second = await reservedCode()
  assert.deepEqual(await store.redeemReservation(second.token, id), first)
  const secondRow = (
    await rawQuery('SELECT redeemed_by FROM invitation_codes WHERE hash = ?', [
      second.record.hash
    ])
  )[0]
  assert.equal(secondRow.redeemed_by, null)
})

test('a redeemed code remains unusable after the former 180-day expiry and after reissue attempts', async context => {
  const { record, token } = await reservedCode()
  const id = userId('permanent')
  await store.redeemReservation(token, id)
  const future = Date.now() + 181 * 86400 * 1000
  context.mock.method(Date, 'now', () => future)
  await assert.rejects(store.reserveInvite(record.hash, randomHash()), error =>
    assertStoreError(error, 'INVITATION_UNAVAILABLE')
  )
  assert.equal((await store.getUserAccess(id)).userId, id)
  assert.deepEqual(await store.issueInvites([record]), {
    added: 0,
    existing: 1,
    total: 1
  })
  await assert.rejects(
    store.issueInvites([{ ...record, batchId: crypto.randomUUID() }]),
    error => assertStoreError(error, 'INVITATION_BATCH_CONFLICT')
  )
  const row = (
    await rawQuery('SELECT redeemed_by FROM invitation_codes WHERE hash = ?', [
      record.hash
    ])
  )[0]
  assert.equal(row.redeemed_by, id)
})

test('expired pre-registration reservations release without consuming the code', async () => {
  const { record, token } = await reservedCode()
  await rawQuery(
    'UPDATE invitation_codes SET reserved_until = ? WHERE hash = ?',
    [Date.now() - 1, record.hash]
  )
  assert.equal(await store.getReservation(token), null)
  await assert.rejects(
    store.redeemReservation(token, userId('expired')),
    error => assertStoreError(error, 'INVITATION_UNAVAILABLE')
  )
  const replacement = randomHash()
  assert.equal(
    (await store.reserveInvite(record.hash, replacement)).codeHash,
    record.hash
  )
  assert.equal(
    (await store.redeemReservation(replacement, userId('replacement')))
      .codeHash,
    record.hash
  )
})

test('a forged verified-cookie token, unknown code and unlisted account cannot obtain access', async () => {
  const fakeToken = crypto
    .createHash('sha256')
    .update('notion_invite_verified=true')
    .digest('hex')
  const id = userId('forged')
  assert.equal(await store.getReservation(fakeToken), null)
  assert.equal(await store.getUserAccess(id), null)
  await assert.rejects(store.reserveInvite(randomHash(), fakeToken), error =>
    assertStoreError(error, 'INVITATION_UNAVAILABLE')
  )
  await assert.rejects(store.redeemReservation(fakeToken, id), error =>
    assertStoreError(error, 'INVITATION_UNAVAILABLE')
  )
  await assert.rejects(store.redeemReservation('true', id), error =>
    assertStoreError(error, 'INVITATION_INVALID_CODE')
  )
  assert.equal(await store.getUserAccess(id), null)
})

test('revoked codes cannot be reserved or redeemed and revoked users cannot regain access by replay or grant', async () => {
  const pending = await reservedCode()
  await rawQuery('UPDATE invitation_codes SET revoked_at = ? WHERE hash = ?', [
    Date.now(),
    pending.record.hash
  ])
  assert.equal(await store.getReservation(pending.token), null)
  await assert.rejects(
    store.reserveInvite(pending.record.hash, randomHash()),
    error => assertStoreError(error, 'INVITATION_UNAVAILABLE')
  )
  await assert.rejects(
    store.redeemReservation(pending.token, userId('revokedCode')),
    error => assertStoreError(error, 'INVITATION_UNAVAILABLE')
  )
  const redeemed = await reservedCode()
  const id = userId('revokedUser')
  await store.redeemReservation(redeemed.token, id)
  await rawQuery(
    'UPDATE invitation_users SET revoked_at = ? WHERE user_id = ?',
    [Date.now(), id]
  )
  assert.equal(await store.getUserAccess(id), null)
  await assert.rejects(store.redeemReservation(redeemed.token, id), error =>
    assertStoreError(error, 'INVITATION_UNAVAILABLE')
  )
  assert.deepEqual(await store.grantLegacyUsers([id]), {
    added: 0,
    existing: 1,
    total: 1
  })
  assert.equal(await store.getUserAccess(id), null)
})

test('concurrent rate-limit updates admit exactly the limit and preserve every attempt', async () => {
  const identifier = randomHash()
  const results = await Promise.all(
    Array.from({ length: 24 }, () => store.checkRateLimit(identifier, 5, 600))
  )
  assert.equal(results.filter(result => result.allowed).length, 5)
  assert.equal(
    results.every(result => result.retryAfter > 0),
    true
  )
  const row = (
    await rawQuery('SELECT count FROM invitation_limits WHERE key = ?', [
      identifier
    ])
  )[0]
  assert.equal(row.count, 24)
})

test('lost reservation and redemption responses recover for the same browser and account', async context => {
  const [record] = records()
  await store.issueInvites([record])
  const token = randomHash()
  let dropReservation = true
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body)
    const response = await mappedFetch(url, options)
    if (
      dropReservation &&
      body.sql.startsWith('UPDATE invitation_codes SET reserved_hash')
    ) {
      dropReservation = false
      await response.arrayBuffer()
      throw new Error('simulated response lost after commit')
    }
    return response
  })
  await assert.rejects(store.reserveInvite(record.hash, token), error =>
    assertStoreError(error, 'INVITATION_STORE_UNAVAILABLE')
  )
  assert.equal(
    (await store.reserveInvite(record.hash, token)).codeHash,
    record.hash
  )
  await assert.rejects(store.reserveInvite(record.hash, randomHash()), error =>
    assertStoreError(error, 'INVITATION_UNAVAILABLE')
  )
  let dropRedemption = true
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body)
    const response = await mappedFetch(url, options)
    if (dropRedemption && body.sql.startsWith('INSERT INTO invitation_users')) {
      dropRedemption = false
      await response.arrayBuffer()
      throw new Error('simulated response lost after commit')
    }
    return response
  })
  const id = userId('recovered')
  await assert.rejects(store.redeemReservation(token, id), error =>
    assertStoreError(error, 'INVITATION_STORE_UNAVAILABLE')
  )
  assert.equal((await store.getUserAccess(id)).codeHash, record.hash)
  assert.equal((await store.redeemReservation(token, id)).codeHash, record.hash)
  await assert.rejects(
    store.redeemReservation(token, userId('replay')),
    error => assertStoreError(error, 'INVITATION_UNAVAILABLE')
  )
})

test('partial issuance caused by a lost response can retry without duplicating or replacing records', async context => {
  const input = records(81)
  let drop = true
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body)
    const response = await mappedFetch(url, options)
    if (drop && body.sql.startsWith('INSERT INTO invitation_codes')) {
      drop = false
      await response.arrayBuffer()
      throw new Error('simulated issue response lost after commit')
    }
    return response
  })
  await assert.rejects(store.issueInvites(input), error =>
    assertStoreError(error, 'INVITATION_STORE_UNAVAILABLE')
  )
  const retried = await store.issueInvites(input)
  assert.deepEqual(retried, { added: 61, existing: 20, total: 81 })
  const rows = await rawQuery(
    'SELECT hash FROM invitation_codes WHERE batch_id = ?',
    [input[0].batchId]
  )
  assert.equal(rows.length, 81)
  assert.equal(new Set(rows.map(row => row.hash)).size, 81)
})

test('network failures and missing production configuration fail closed and redact provider errors', async context => {
  context.mock.method(globalThis, 'fetch', async () => {
    throw new Error('provider failure containing fixture-token')
  })
  for (const operation of [
    () => store.getUserAccess(userId('outage')),
    () => store.getReservation(randomHash()),
    () => store.reserveInvite(randomHash(), randomHash()),
    () => store.redeemReservation(randomHash(), userId('outage')),
    () => store.issueInvites(records()),
    () => store.checkRateLimit(randomHash())
  ]) {
    await assert.rejects(operation(), error => {
      assert.equal(error.message.includes('fixture-token'), false)
      return assertStoreError(error, 'INVITATION_STORE_UNAVAILABLE')
    })
  }
  const original = process.env.INVITATION_D1_API_TOKEN
  delete process.env.INVITATION_D1_API_TOKEN
  try {
    await assert.rejects(store.getUserAccess(userId('unconfigured')), error =>
      assertStoreError(error, 'INVITATION_STORE_UNCONFIGURED')
    )
    assert.throws(
      () => store.validateConfig(),
      error => assertStoreError(error, 'INVITATION_STORE_UNCONFIGURED')
    )
  } finally {
    process.env.INVITATION_D1_API_TOKEN = original
  }
})

test('the real redemption trigger rolls back an invalid direct insert without consuming a code', async () => {
  const [record] = records()
  await store.issueInvites([record])
  const id = userId('triggerRollback')
  const response = await originalFetch(`${baseUrl}/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sql: "INSERT INTO invitation_users (user_id, code_hash, kind, created_at) VALUES (?, ?, 'invite', ?)",
      params: [id, record.hash, Date.now()]
    })
  })
  assert.equal(response.ok, true)
  assert.equal((await response.json()).success, false)
  assert.equal(await store.getUserAccess(id), null)
  const row = (
    await rawQuery('SELECT redeemed_by FROM invitation_codes WHERE hash = ?', [
      record.hash
    ])
  )[0]
  assert.equal(row.redeemed_by, null)
})

test('simultaneous first-time redemption of two codes for one account consumes exactly one', async () => {
  const first = await reservedCode()
  const second = await reservedCode()
  const id = userId('oneAccount')
  const results = await Promise.all([
    store.redeemReservation(first.token, id),
    store.redeemReservation(second.token, id)
  ])
  assert.equal(results[0].codeHash, results[1].codeHash)
  const rows = await rawQuery(
    'SELECT redeemed_by FROM invitation_codes WHERE hash IN (?, ?)',
    [first.record.hash, second.record.hash]
  )
  assert.equal(rows.filter(row => row.redeemed_by === id).length, 1)
  assert.equal(rows.filter(row => row.redeemed_by === null).length, 1)
})

test('revoking an already redeemed code removes its linked account access and replay cannot restore it', async () => {
  const { record, token } = await reservedCode()
  const id = userId('revokedBinding')
  await store.redeemReservation(token, id)
  await rawQuery('UPDATE invitation_codes SET revoked_at = ? WHERE hash = ?', [
    Date.now(),
    record.hash
  ])
  assert.equal(await store.getUserAccess(id), null)
  await assert.rejects(store.redeemReservation(token, id), error =>
    assertStoreError(error, 'INVITATION_UNAVAILABLE')
  )
  assert.deepEqual(await store.grantLegacyUsers([id]), {
    added: 0,
    existing: 1,
    total: 1
  })
  assert.equal(await store.getUserAccess(id), null)
})

test('D1 health requires the atomic trigger and schema initialization is idempotent without resetting redeemed data', async () => {
  const { record, token } = await reservedCode()
  const id = userId('schemaHealth')
  await store.redeemReservation(token, id)
  const source = fs.readFileSync(
    path.join(__dirname, '../../scripts/invitations/schema.sql'),
    'utf8'
  )
  const statements = schemaStatements(source)
  const before = await store.checkStoreHealth()
  assert.equal(before.backend, 'd1')
  assert.equal(before.issuedCount > 0, true)
  assert.equal(before.usedCount > 0, true)
  assert.deepEqual(await store.initializeD1Schema(statements), before)
  assert.deepEqual(await store.initializeD1Schema(statements), before)
  assert.equal((await store.getUserAccess(id)).codeHash, record.hash)
  await assert.rejects(store.reserveInvite(record.hash, randomHash()), error =>
    assertStoreError(error, 'INVITATION_UNAVAILABLE')
  )
  await rawQuery('DROP TRIGGER invitation_redeem')
  try {
    await assert.rejects(store.checkStoreHealth(), error =>
      assertStoreError(error, 'INVITATION_STORE_UNAVAILABLE')
    )
  } finally {
    assert.deepEqual(await store.initializeD1Schema(statements), before)
  }
  const row = (
    await rawQuery('SELECT redeemed_by FROM invitation_codes WHERE hash = ?', [
      record.hash
    ])
  )[0]
  assert.equal(row.redeemed_by, id)
})
