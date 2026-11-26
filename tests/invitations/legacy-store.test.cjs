const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const store = require('../../lib/invitations/store')
const { schemaStatements } = require('../../scripts/setup-invitation-store')
const startD1Fixture = require('./d1-test-helper.cjs')

let fixture
let originalFetch
let originalEnvironment
const environment = {
  INVITATION_STORE_BACKEND: 'd1',
  INVITATION_D1_ACCOUNT_ID: 'b'.repeat(32),
  INVITATION_D1_DATABASE_ID: '22222222-2222-4222-8222-222222222222',
  INVITATION_D1_API_TOKEN: 'legacy-sqlite-fixture-token',
  INVITATION_ADMIN_USER_IDS: ''
}
function externalId() {
  return String(
    1000000000000000000000000n +
      BigInt(`0x${crypto.randomBytes(8).toString('hex')}`)
  )
}
function userId(label = 'legacy') {
  return `user_${label}_${crypto.randomBytes(8).toString('hex')}`
}
function hash() {
  return crypto.randomBytes(32).toString('hex')
}
async function inviteUser(id) {
  const code = {
    hash: hash(),
    batchId: crypto.randomUUID(),
    issuedAt: Date.now(),
    legacy: false
  }
  const token = hash()
  await store.issueInvites([code])
  await store.reserveInvite(code.hash, token)
  await store.redeemReservation(token, id)
  return code
}
before(async () => {
  originalFetch = globalThis.fetch
  originalEnvironment = Object.fromEntries(
    Object.keys(environment).map(key => [key, process.env[key]])
  )
  Object.assign(process.env, environment)
  fixture = await startD1Fixture()
  globalThis.fetch = fixture.mappedFetch
})
after(async () => {
  globalThis.fetch = originalFetch
  for (const [key, value] of Object.entries(originalEnvironment || {})) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (fixture) await fixture.close()
})

test('unknown and noncanonical external IDs grant nothing and are never treated as numbers', async () => {
  const id = userId('unknown')
  assert.equal(await store.claimLegacyEntitlement(externalId(), id), null)
  assert.equal(await store.getUserAccess(id), null)
  for (const value of [
    0,
    123,
    '',
    '0',
    '01',
    '-1',
    '+1',
    '1.0',
    '1e3',
    ' 1',
    '1 ',
    '9'.repeat(33)
  ]) {
    assert.equal(store.isLegacyExternalId(value), false)
    await assert.rejects(store.claimLegacyEntitlement(value, id), {
      code: 'INVITATION_INVALID_ENTITLEMENTS'
    })
  }
  for (const records of [
    [],
    [{ externalId: externalId(), metadata: { verified: true } }],
    [{ externalId: externalId(), userId: 'admin' }]
  ]) {
    await assert.rejects(store.registerLegacyEntitlements(records), {
      code: 'INVITATION_INVALID_ENTITLEMENTS'
    })
  }
  assert.equal(store.isLegacyExternalId('9'.repeat(32)), true)
})

test('100 purchase IDs register 95 atomic bindings and 5 future claims within D1 bind limits', async () => {
  const base = BigInt(externalId())
  const records = Array.from({ length: 100 }, (_, index) => ({
    externalId: String(base + BigInt(index)),
    ...(index < 95 ? { userId: userId('prebound') } : {})
  }))
  const transport = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    assert.equal(JSON.parse(options.body).params.length <= 100, true)
    return transport(url, options)
  }
  try {
    const result = await store.registerLegacyEntitlements(records)
    assert.equal(result.added, 100)
    assert.equal(result.bindingsAdded, 95)
    assert.equal(result.summary.ready, true)
    assert.equal(result.summary.bound, 95)
    assert.equal(result.summary.pending, 5)
    const rows = await fixture.query(
      'SELECT user_id, kind FROM invitation_users WHERE user_id = ?',
      [records[0].userId]
    )
    assert.equal(rows[0].kind, 'legacy')
    const repeated = await store.registerLegacyEntitlements(records)
    assert.equal(repeated.added, 0)
    assert.equal(repeated.bindingsAdded, 0)
    assert.deepEqual(repeated.summary, result.summary)
    assert.deepEqual(
      await store.getLegacyEntitlementSummary(records),
      result.summary
    )
    assert.doesNotMatch(JSON.stringify(result), /user_prebound_|linux_do:/)
    const futureUser = userId('firstLogin')
    assert.equal(
      (await store.claimLegacyEntitlement(records[99].externalId, futureUser))
        .kind,
      'legacy'
    )
    assert.equal((await store.getLegacyEntitlementSummary(records)).pending, 4)
  } finally {
    globalThis.fetch = transport
  }
})

test('32 concurrent accounts sharing one purchase ID create exactly one permanent legacy user', async () => {
  const external = externalId()
  await store.registerLegacyEntitlements([{ externalId: external }])
  const users = Array.from({ length: 32 }, () => userId('race'))
  const results = await Promise.all(
    users.map(id => store.claimLegacyEntitlement(external, id))
  )
  const winners = results.flatMap((result, index) => (result ? [index] : []))
  assert.equal(winners.length, 1)
  const winner = users[winners[0]]
  const rows = await fixture.query(
    'SELECT user_id FROM invitation_legacy_claims WHERE external_key = ?',
    [`linux_do:${external}`]
  )
  assert.deepEqual(rows, [{ user_id: winner }])
  const replay = await Promise.all(
    Array.from({ length: 16 }, () =>
      store.claimLegacyEntitlement(external, winner)
    )
  )
  assert.equal(
    replay.every(value => value.userId === winner),
    true
  )
  await assert.rejects(
    store.registerLegacyEntitlements([
      { externalId: external, userId: userId('reassign') }
    ]),
    {
      code: 'INVITATION_LEGACY_CONFLICT'
    }
  )
  assert.deepEqual(
    await fixture.query(
      'SELECT user_id FROM invitation_legacy_claims WHERE external_key = ?',
      [`linux_do:${external}`]
    ),
    rows
  )
})

test('one account racing two historical identities can permanently bind only one', async () => {
  const externals = [externalId(), externalId()]
  await store.registerLegacyEntitlements(
    externals.map(externalId => ({ externalId }))
  )
  const id = userId('twoIdentities')
  const results = await Promise.all(
    externals.map(external => store.claimLegacyEntitlement(external, id))
  )
  assert.equal(results.filter(Boolean).length, 1)
  assert.equal(
    (
      await fixture.query(
        'SELECT external_key FROM invitation_legacy_claims WHERE user_id = ?',
        [id]
      )
    ).length,
    1
  )
})

test('migration preserves manual grants, administrators, invited users and all prior revocations', async () => {
  const manual = userId('manual')
  const revoked = userId('revoked')
  await store.grantLegacyUsers([manual, revoked])
  await fixture.query(
    'UPDATE invitation_users SET revoked_at = ? WHERE user_id = ?',
    [Date.now(), revoked]
  )
  const invited = userId('invited')
  const revokedCodeUser = userId('revokedCode')
  const code = await inviteUser(invited)
  const revokedCode = await inviteUser(revokedCodeUser)
  await fixture.query(
    'UPDATE invitation_codes SET revoked_at = ? WHERE hash = ?',
    [Date.now(), revokedCode.hash]
  )
  const beforeUsers = await fixture.query(
    'SELECT * FROM invitation_users WHERE user_id IN (?,?,?,?)',
    [manual, revoked, invited, revokedCodeUser]
  )
  const beforeCode = await fixture.query(
    'SELECT * FROM invitation_codes WHERE hash IN (?,?)',
    [code.hash, revokedCode.hash]
  )
  const entries = [manual, revoked, invited, revokedCodeUser].map(userId => ({
    externalId: externalId(),
    userId
  }))
  const result = await store.registerLegacyEntitlements(entries)
  assert.equal(result.summary.revokedUsers, 1)
  assert.deepEqual(
    await fixture.query(
      'SELECT * FROM invitation_users WHERE user_id IN (?,?,?,?)',
      [manual, revoked, invited, revokedCodeUser]
    ),
    beforeUsers
  )
  assert.deepEqual(
    await fixture.query('SELECT * FROM invitation_codes WHERE hash IN (?,?)', [
      code.hash,
      revokedCode.hash
    ]),
    beforeCode
  )
  assert.equal(
    (await store.claimLegacyEntitlement(entries[0].externalId, manual)).kind,
    'legacy'
  )
  assert.equal(
    (await store.claimLegacyEntitlement(entries[2].externalId, invited)).kind,
    'invite'
  )
  assert.equal(
    await store.claimLegacyEntitlement(entries[1].externalId, revoked),
    null
  )
  assert.equal(
    await store.claimLegacyEntitlement(entries[3].externalId, revokedCodeUser),
    null
  )
  assert.equal(
    await store.claimLegacyEntitlement(
      entries[1].externalId,
      userId('newAfterRevoke')
    ),
    null
  )
  process.env.INVITATION_ADMIN_USER_IDS = manual
  try {
    assert.equal((await store.getUserAccess(manual)).kind, 'admin')
  } finally {
    process.env.INVITATION_ADMIN_USER_IDS = ''
  }
})

test('revoking an unclaimed purchase prevents future binding and registration cannot reset it', async () => {
  const external = externalId()
  await store.registerLegacyEntitlements([{ externalId: external }])
  await fixture.query(
    'UPDATE invitation_legacy_entitlements SET revoked_at = ? WHERE external_key = ?',
    [Date.now(), `linux_do:${external}`]
  )
  const id = userId('revokedEntitlement')
  assert.equal(await store.claimLegacyEntitlement(external, id), null)
  assert.equal(await store.getUserAccess(id), null)
  assert.equal(
    (await store.registerLegacyEntitlements([{ externalId: external }])).summary
      .revokedEntitlements,
    1
  )
  await assert.rejects(
    store.registerLegacyEntitlements([{ externalId: external, userId: id }]),
    { code: 'INVITATION_LEGACY_CONFLICT' }
  )
  assert.equal(await store.getUserAccess(id), null)
})

test('a committed claim with a lost response retries for its owner without a second grant', async () => {
  const external = externalId()
  const id = userId('lostResponse')
  await store.registerLegacyEntitlements([{ externalId: external }])
  const transport = globalThis.fetch
  let dropped = false
  globalThis.fetch = async (url, options) => {
    const response = await transport(url, options)
    if (
      !dropped &&
      JSON.parse(options.body).sql.startsWith(
        'INSERT INTO invitation_legacy_claims'
      )
    ) {
      dropped = true
      await response.arrayBuffer()
      throw new Error('FORBIDDEN_PROVIDER_RESPONSE_LOST')
    }
    return response
  }
  try {
    await assert.rejects(store.claimLegacyEntitlement(external, id), {
      code: 'INVITATION_STORE_UNAVAILABLE'
    })
  } finally {
    globalThis.fetch = transport
  }
  const original = await fixture.query(
    'SELECT * FROM invitation_users WHERE user_id = ?',
    [id]
  )
  assert.equal((await store.claimLegacyEntitlement(external, id)).userId, id)
  assert.equal(
    await store.claimLegacyEntitlement(external, userId('late')),
    null
  )
  assert.deepEqual(
    await fixture.query('SELECT * FROM invitation_users WHERE user_id = ?', [
      id
    ]),
    original
  )
})

test('partially committed D1 registration remains incomplete until its idempotent retry finishes', async () => {
  const base = BigInt(externalId())
  const records = Array.from({ length: 100 }, (_, index) => ({
    externalId: String(base + BigInt(index)),
    ...(index < 95 ? { userId: userId('partialRegistry') } : {})
  }))
  const transport = globalThis.fetch
  let drop = true
  globalThis.fetch = async (url, options) => {
    const response = await transport(url, options)
    if (
      drop &&
      JSON.parse(options.body).sql.startsWith(
        'INSERT INTO invitation_legacy_entitlements'
      )
    ) {
      drop = false
      await response.arrayBuffer()
      throw new Error('FORBIDDEN_PARTIAL_REGISTRY_RESPONSE')
    }
    return response
  }
  try {
    await assert.rejects(store.registerLegacyEntitlements(records), {
      code: 'INVITATION_STORE_UNAVAILABLE'
    })
  } finally {
    globalThis.fetch = transport
  }
  const incomplete = await store.getLegacyEntitlementSummary(records)
  assert.equal(incomplete.ready, false)
  assert.equal(incomplete.registered, 50)
  assert.equal(incomplete.missing, 50)
  assert.equal(incomplete.bound, 0)
  const retry = await store.registerLegacyEntitlements(records)
  assert.equal(retry.added, 50)
  assert.equal(retry.existing, 50)
  assert.equal(retry.bindingsAdded, 95)
  assert.equal(retry.summary.ready, true)
})

test('SQLite enforces canonical provider keys while retaining all 32 decimal digits', async () => {
  for (const key of [
    null,
    'linux_do:0',
    'linux_do:01',
    'linux_do:1e3',
    'linux_do:+1',
    'other:123',
    'linux_do:123 ',
    `linux_do:${'9'.repeat(33)}`
  ]) {
    await assert.rejects(
      fixture.query(
        'INSERT INTO invitation_legacy_entitlements (external_key,registered_at) VALUES (?,?)',
        [key, Date.now()]
      )
    )
  }
  const external = '9'.repeat(32)
  await store.registerLegacyEntitlements([{ externalId: external }])
  const id = userId('largeIdentity')
  assert.equal((await store.claimLegacyEntitlement(external, id)).userId, id)
  assert.equal(
    (
      await fixture.query(
        'SELECT external_key FROM invitation_legacy_claims WHERE user_id = ?',
        [id]
      )
    )[0].external_key,
    `linux_do:${external}`
  )
})

test('claim and user creation roll back together; persistent claims reject update and delete', async () => {
  const external = externalId()
  const id = userId('triggerFailure')
  await store.registerLegacyEntitlements([{ externalId: external }])
  await fixture.query(`CREATE TRIGGER legacy_fixture_abort BEFORE INSERT ON invitation_users
    WHEN NEW.user_id = '${id}' BEGIN SELECT RAISE(ABORT, 'fixture_failure'); END`)
  try {
    await assert.rejects(store.claimLegacyEntitlement(external, id), {
      code: 'INVITATION_STORE_UNAVAILABLE'
    })
    assert.deepEqual(
      await fixture.query(
        'SELECT * FROM invitation_legacy_claims WHERE external_key = ?',
        [`linux_do:${external}`]
      ),
      []
    )
    assert.equal(await store.getUserAccess(id), null)
  } finally {
    await fixture.query('DROP TRIGGER legacy_fixture_abort')
  }
  await store.claimLegacyEntitlement(external, id)
  for (const sql of [
    'DELETE FROM invitation_legacy_claims WHERE external_key = ?',
    "UPDATE invitation_legacy_claims SET user_id = 'user_reassigned' WHERE external_key = ?"
  ]) {
    await assert.rejects(fixture.query(sql, [`linux_do:${external}`]))
  }
  assert.equal((await store.claimLegacyEntitlement(external, id)).userId, id)
  for (const trigger of [
    'invitation_legacy_claim',
    'invitation_legacy_claim_no_update',
    'invitation_legacy_claim_no_delete'
  ]) {
    await fixture.query(`DROP TRIGGER ${trigger}`)
    try {
      await assert.rejects(store.checkStoreHealth(), {
        code: 'INVITATION_STORE_UNAVAILABLE'
      })
    } finally {
      const schema = fs.readFileSync(
        path.join(__dirname, '../../scripts/invitations/schema.sql'),
        'utf8'
      )
      await store.initializeD1Schema(schemaStatements(schema))
    }
  }
})

test('the complete schema safely appends new tables to the old deployed schema and can be reapplied', () => {
  const statements = schemaStatements(
    fs.readFileSync(
      path.join(__dirname, '../../scripts/invitations/schema.sql'),
      'utf8'
    )
  )
  const script = `import json, sqlite3, sys
statements = json.load(sys.stdin)
db = sqlite3.connect(':memory:')
for sql in statements[:5]: db.execute(sql)
db.execute("INSERT INTO invitation_users (user_id,kind,created_at,revoked_at) VALUES ('user_preserved','legacy',1,2)")
old = list(db.execute('SELECT * FROM invitation_users'))
for _ in range(2):
  for sql in statements: db.execute(sql)
assert list(db.execute('SELECT * FROM invitation_users')) == old
db.execute("INSERT INTO invitation_legacy_entitlements (external_key,registered_at) VALUES ('linux_do:1234567890123456789012345',1)")
db.execute("INSERT INTO invitation_legacy_claims (external_key,user_id,claimed_at) VALUES ('linux_do:1234567890123456789012345','user_new',1)")
assert db.execute("SELECT kind FROM invitation_users WHERE user_id='user_new'").fetchone()[0] == 'legacy'
print('safe_append_ok')`
  const result = spawnSync('python', ['-c', script], {
    input: JSON.stringify(statements),
    encoding: 'utf8',
    windowsHide: true
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /safe_append_ok/)
})
