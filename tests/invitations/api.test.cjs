const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const loadModule = require('./load-module.cjs')
const startD1Fixture = require('./d1-test-helper.cjs')
const invitation = require('../../lib/invitation')
const store = require('../../lib/invitations/store')
const http = require('../../lib/invitations/http')

let fixture
let originalFetch
let originalEnvironment
let clientNumber = 0
const clerkUsers = new Map()
const clerkBapiFailures = new Set()
const clerkUserReads = []
const environment = {
  NODE_ENV: 'production',
  INVITATION_STORE_BACKEND: 'd1',
  INVITATION_D1_ACCOUNT_ID: 'b'.repeat(32),
  INVITATION_D1_DATABASE_ID: '22222222-2222-4222-8222-222222222222',
  INVITATION_D1_API_TOKEN: 'api-fixture-token',
  INVITATION_ADMIN_USER_IDS: '',
  INVITATION_ALLOWED_ORIGINS: '',
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'api-fixture-publishable',
  CLERK_SECRET_KEY: 'api-fixture-secret',
  VERCEL_URL: 'api-fixture-preview.vercel.app'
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

function userId(label) {
  return `user_${label}_${crypto.randomBytes(8).toString('hex')}`
}

function externalId() {
  return String(
    1000000000000000000000000n +
      BigInt(`0x${crypto.randomBytes(8).toString('hex')}`)
  )
}

function verifiedIdentity(id, external) {
  clerkUsers.set(id, {
    id,
    externalAccounts: [
      {
        provider: 'oauth_custom_linux_do',
        externalId: external,
        verification: { status: 'verified' }
      }
    ]
  })
}

function handler(kind) {
  const clerk = {
    getAuth(req) {
      if (req.clerkFault) throw new Error('FORBIDDEN_PRIVATE_CLERK_DETAIL')
      return { userId: req.clerkUserId || null }
    },
    clerkClient: {
      users: {
        async getUser(id) {
          clerkUserReads.push(id)
          if (clerkBapiFailures.has(id))
            throw new Error('FORBIDDEN_PRIVATE_CLERK_BAPI_DETAIL')
          return clerkUsers.get(id) || { id, externalAccounts: [] }
        }
      }
    }
  }
  const legacyIdentity = loadModule('lib/invitations/legacy-identity.js', {
    '@clerk/nextjs/server': clerk,
    './store': store
  })
  return loadModule(`pages/api/auth/${kind}.js`, {
    '@clerk/nextjs/server': clerk,
    '@/lib/invitation': invitation,
    '@/lib/invitations/store': store,
    '@/lib/invitations/http': http,
    '@/lib/invitations/legacy-identity': legacyIdentity
  }).default
}

async function call(kind, options = {}) {
  const request = {
    method: options.method || 'POST',
    headers: {
      host: 'www.seeyjys.eu.org',
      origin: 'https://www.seeyjys.eu.org',
      'content-type': 'application/json',
      ...options.headers
    },
    cookies: options.cookies || {},
    body: options.body || {},
    socket: {
      remoteAddress:
        options.ip || `2001:db8:${(++clientNumber).toString(16)}::1`
    },
    clerkUserId: options.clerkUserId || null,
    clerkFault: options.clerkFault || false
  }
  const response = {
    statusCode: 200,
    headers: {},
    getHeader(key) {
      return this.headers[key.toLowerCase()]
    },
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = value
    },
    status(code) {
      this.statusCode = code
      return this
    },
    json(body) {
      this.body = body
      return this
    }
  }
  await handler(kind)(request, response)
  return response
}

function cookiesFromResponse(response, cookies = {}) {
  for (const entry of response.headers['set-cookie'] || []) {
    const [pair] = entry.split(';')
    const index = pair.indexOf('=')
    const name = pair.slice(0, index)
    const value = pair.slice(index + 1)
    if (value) cookies[name] = value
    else delete cookies[name]
  }
  return cookies
}

async function issuedCode(code = invitation.generateInviteCode()) {
  const hash = invitation.hashInviteCode(code)
  await store.issueInvites([
    {
      hash,
      batchId: `api_${crypto.randomUUID()}`,
      issuedAt: Date.now(),
      legacy: code.split('-').length === 3
    }
  ])
  return { code, hash }
}

async function reservation() {
  const record = await issuedCode()
  const response = await call('verify-invite', { body: { code: record.code } })
  assert.equal(response.statusCode, 200)
  return { ...record, response, cookies: cookiesFromResponse(response) }
}

async function codeState(hash) {
  const [row] = await fixture.query(
    'SELECT hash, reserved_hash, reserved_until, redeemed_by, redeemed_at FROM invitation_codes WHERE hash = ?',
    [hash]
  )
  return row
}

test('forged legacy boolean cookies and unregistered random reservation cookies do not verify GET status', async () => {
  for (const cookies of [
    { notion_invite_verified: 'true' },
    {
      '__Host-notion_invite_reservation': 'true',
      notion_invite_verified: 'true'
    },
    {
      '__Host-notion_invite_reservation': crypto
        .randomBytes(32)
        .toString('base64url')
    }
  ]) {
    const response = await call('verify-invite', { method: 'GET', cookies })
    assert.equal(response.statusCode, 200)
    assert.equal(response.body.verified, false)
    assert.equal(response.body.active, false)
    assert.equal(response.headers['set-cookie'], undefined)
  }
})

test('unknown high-entropy codes and legacy 4-4 codes cannot authorize registration', async () => {
  const unknown = invitation.generateInviteCode()
  const rejected = await call('verify-invite', { body: { code: unknown } })
  assert.equal(rejected.statusCode, 400)
  assert.equal(rejected.body.verified, false)
  const legacy = await issuedCode('YJYS-2345-6789')
  const old = await call('verify-invite', { body: { code: legacy.code } })
  assert.equal(old.statusCode, 400)
  assert.equal(old.body.legacyCode, true)
  assert.equal((await codeState(legacy.hash)).reserved_hash, null)
  assert.equal((await codeState(legacy.hash)).redeemed_by, null)
})

test('verification rejects non-string, excessive and malformed invitation inputs', async () => {
  for (const code of [
    null,
    123,
    '',
    'YJYS-' + 'A'.repeat(300),
    'YJYS-AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAA!'
  ]) {
    assert.equal(
      (await call('verify-invite', { body: { code } })).statusCode,
      400
    )
  }
})

test('pre-signup verification only reserves and cannot trust user IDs or active flags in the body', async () => {
  const record = await issuedCode()
  const forgedUser = userId('body_forgery')
  const response = await call('verify-invite', {
    body: {
      code: record.code,
      userId: forgedUser,
      active: true,
      verified: true
    }
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.active, false)
  const state = await codeState(record.hash)
  assert.ok(state.reserved_hash)
  assert.equal(state.redeemed_by, null)
  assert.equal(state.redeemed_at, null)
  assert.equal(await store.getUserAccess(forgedUser), null)
})

test('concurrent first verification keeps the successful cookie in either response arrival order', async () => {
  const record = await issuedCode()
  const responses = await Promise.all([
    call('verify-invite', { body: { code: record.code } }),
    call('verify-invite', { body: { code: record.code } })
  ])
  assert.deepEqual(
    responses.map(response => response.statusCode).sort(),
    [200, 400]
  )
  const success = responses.find(response => response.statusCode === 200)
  const rejected = responses.find(response => response.statusCode === 400)
  assert.equal(rejected.headers['set-cookie'], undefined)
  for (const order of [
    [success, rejected],
    [rejected, success]
  ]) {
    const cookies = {}
    for (const response of order) cookiesFromResponse(response, cookies)
    const status = await call('verify-invite', { method: 'GET', cookies })
    assert.equal(status.statusCode, 200)
    assert.equal(status.body.verified, true)
    assert.equal(status.body.active, false)
  }
  assert.equal((await codeState(record.hash)).redeemed_by, null)
})

test('a committed reservation with a lost provider response retains its cookie and resumes', async () => {
  const record = await issuedCode()
  const transport = globalThis.fetch
  let lost
  globalThis.fetch = async (url, options) => {
    const response = await transport(url, options)
    if (
      /^UPDATE invitation_codes SET reserved_hash/.test(
        JSON.parse(options.body).sql
      )
    )
      throw new Error('FORBIDDEN_LOST_RESERVATION_RESPONSE_DETAIL')
    return response
  }
  try {
    lost = await call('verify-invite', { body: { code: record.code } })
    assert.equal(lost.statusCode, 503)
    assert.doesNotMatch(JSON.stringify(lost), /FORBIDDEN_LOST_RESERVATION/)
  } finally {
    globalThis.fetch = transport
  }
  const cookies = cookiesFromResponse(lost)
  const token = cookies['__Host-notion_invite_reservation']
  assert.match(token, /^[A-Za-z0-9_-]{43}$/)
  const committed = await codeState(record.hash)
  assert.equal(committed.reserved_hash, http.tokenHash(token))
  const status = await call('verify-invite', { method: 'GET', cookies })
  assert.equal(status.body.verified, true)
  const resumed = await call('verify-invite', {
    body: { code: record.code },
    cookies
  })
  assert.equal(resumed.statusCode, 200)
  assert.equal(resumed.body.verified, true)
  assert.deepEqual(await codeState(record.hash), committed)
})

test('a known redemption rejection does not replace the browser reservation cookie', async () => {
  const record = await issuedCode()
  const revokedUser = userId('revoked_verification')
  await fixture.query(
    "INSERT INTO invitation_users (user_id, kind, created_at, revoked_at) VALUES (?, 'legacy', ?, ?)",
    [revokedUser, Date.now(), Date.now()]
  )
  const response = await call('verify-invite', {
    body: { code: record.code },
    clerkUserId: revokedUser
  })
  assert.equal(response.statusCode, 400)
  assert.equal(response.headers['set-cookie'], undefined)
  assert.equal(await store.getUserAccess(revokedUser), null)
  assert.equal((await codeState(record.hash)).redeemed_by, null)
})

test('reservation cookies are random opaque HttpOnly production cookies and never contain the code', async () => {
  const first = await reservation()
  const second = await reservation()
  const firstToken = first.cookies['__Host-notion_invite_reservation']
  const secondToken = second.cookies['__Host-notion_invite_reservation']
  assert.match(firstToken, /^[A-Za-z0-9_-]{43}$/)
  assert.notEqual(firstToken, secondToken)
  const raw = first.response.headers['set-cookie'].find(value =>
    value.startsWith('__Host-notion_invite_reservation=')
  )
  for (const attribute of [
    'HttpOnly',
    'Secure',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${store.RESERVATION_SECONDS}`
  ])
    assert.ok(raw.includes(attribute), attribute)
  assert.doesNotMatch(raw, /Domain=|YJYS|LINUXDO/)
  assert.equal(JSON.stringify(first.response).includes(first.code), false)
  assert.equal(
    (await codeState(first.hash)).reserved_hash,
    http.tokenHash(firstToken)
  )
  assert.match(first.response.headers['cache-control'], /private, no-store/)
  assert.equal(first.response.headers['vercel-cdn-cache-control'], 'no-store')
})

test('GET reservation status does not redeem or prolong the invitation', async () => {
  const pending = await reservation()
  const before = await codeState(pending.hash)
  const response = await call('verify-invite', {
    method: 'GET',
    cookies: pending.cookies
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.verified, true)
  assert.equal(response.body.active, false)
  assert.equal(response.body.expiresAt, before.reserved_until)
  assert.deepEqual(await codeState(pending.hash), before)
  assert.equal(response.headers['set-cookie'], undefined)
})

test('a new unknown code cannot be falsely verified using an existing reservation for a different code', async () => {
  const pending = await reservation()
  const original = await codeState(pending.hash)
  const unknown = invitation.generateInviteCode()
  const response = await call('verify-invite', {
    cookies: pending.cookies,
    body: { code: unknown }
  })
  assert.equal(response.statusCode, 409)
  assert.equal(response.body.verified, false)
  assert.deepEqual(await codeState(pending.hash), original)
  assert.equal(response.headers['set-cookie'], undefined)
  const trustedUser = userId('different_code')
  const authenticated = await call('verify-invite', {
    clerkUserId: trustedUser,
    cookies: pending.cookies,
    body: { code: unknown }
  })
  assert.equal(authenticated.statusCode, 409)
  assert.equal(await store.getUserAccess(trustedUser), null)
  assert.deepEqual(await codeState(pending.hash), original)
})

test('the same code can resume its existing reservation without prolonging or redeeming it', async () => {
  const pending = await reservation()
  const original = await codeState(pending.hash)
  const response = await call('verify-invite', {
    cookies: pending.cookies,
    body: { code: pending.code.toLowerCase().replaceAll('-', '') }
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.active, false)
  assert.deepEqual(await codeState(pending.hash), original)
  assert.deepEqual(cookiesFromResponse(response), pending.cookies)
})

test('unregistered client-chosen cookies cannot fix the token of a new server reservation', async () => {
  const record = await issuedCode()
  const chosen = 'A'.repeat(43)
  const response = await call('verify-invite', {
    body: { code: record.code },
    cookies: { '__Host-notion_invite_reservation': chosen }
  })
  assert.equal(response.statusCode, 200)
  const token =
    cookiesFromResponse(response)['__Host-notion_invite_reservation']
  assert.match(token, /^[A-Za-z0-9_-]{43}$/)
  assert.notEqual(token, chosen)
  assert.equal(
    (await codeState(record.hash)).reserved_hash,
    http.tokenHash(token)
  )
  assert.equal(await store.getReservation(http.tokenHash(chosen)), null)
})

test('authenticated verification binds only the trusted Clerk user and clears the reservation cookie', async () => {
  const record = await issuedCode()
  const trustedUser = userId('trusted')
  const forgedUser = userId('forged')
  const response = await call('verify-invite', {
    clerkUserId: trustedUser,
    body: { code: record.code, userId: forgedUser }
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.active, true)
  assert.equal((await store.getUserAccess(trustedUser)).codeHash, record.hash)
  assert.equal(await store.getUserAccess(forgedUser), null)
  assert.equal((await codeState(record.hash)).redeemed_by, trustedUser)
  assert.equal(
    cookiesFromResponse(response)['__Host-notion_invite_reservation'],
    undefined
  )
})

test('completion requires Clerk authentication and a server reservation cookie, never body credentials', async () => {
  const pending = await reservation()
  const trustedUser = userId('complete')
  let response = await call('activate-user', {
    cookies: pending.cookies,
    body: { userId: trustedUser }
  })
  assert.equal(response.statusCode, 401)
  response = await call('activate-user', {
    clerkUserId: trustedUser,
    body: {
      token: pending.cookies['__Host-notion_invite_reservation'],
      userId: trustedUser
    }
  })
  assert.equal(response.statusCode, 403)
  response = await call('activate-user', {
    clerkUserId: trustedUser,
    cookies: { notion_invite_verified: 'true' }
  })
  assert.equal(response.statusCode, 403)
  assert.equal((await codeState(pending.hash)).redeemed_by, null)
  assert.equal(await store.getUserAccess(trustedUser), null)
})

test('completion binds the authenticated user once and rejects replay from another account', async () => {
  const pending = await reservation()
  const first = userId('first')
  const second = userId('second')
  const response = await call('activate-user', {
    cookies: pending.cookies,
    clerkUserId: first,
    body: { userId: second }
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.active, true)
  assert.equal((await codeState(pending.hash)).redeemed_by, first)
  assert.equal(await store.getUserAccess(second), null)
  const replay = await call('activate-user', {
    cookies: pending.cookies,
    clerkUserId: second
  })
  assert.equal(replay.statusCode, 400)
  assert.equal(await store.getUserAccess(second), null)
})

test('unmatched activation rejects forged external identity and metadata with 403', async () => {
  const external = externalId()
  const trustedUser = userId('unknownLegacy')
  const forgedUser = userId('forgedLegacy')
  await store.registerLegacyEntitlements([{ externalId: external }])
  const before = clerkUserReads.length
  const response = await call('activate-user', {
    clerkUserId: trustedUser,
    cookies: { notion_invite_verified: 'true' },
    body: {
      userId: forgedUser,
      externalId: external,
      externalAccounts: [
        {
          provider: 'oauth_custom_linux_do',
          externalId: external,
          verification: { status: 'verified' }
        }
      ],
      metadata: { verified: true, externalId: external }
    }
  })
  assert.equal(response.statusCode, 403)
  assert.deepEqual(clerkUserReads.slice(before), [trustedUser])
  assert.equal(await store.getUserAccess(trustedUser), null)
  assert.equal(await store.getUserAccess(forgedUser), null)
  assert.equal(
    (await store.getLegacyEntitlementSummary([{ externalId: external }])).bound,
    0
  )
})

test('a future buyer claims a registered purchase using only the Clerk BAPI verified account', async () => {
  const external = externalId()
  const trustedUser = userId('futureBuyer')
  const forgedUser = userId('futureForged')
  await store.registerLegacyEntitlements([{ externalId: external }])
  verifiedIdentity(trustedUser, external)
  const before = clerkUserReads.length
  const response = await call('activate-user', {
    clerkUserId: trustedUser,
    body: { userId: forgedUser, externalId: externalId() }
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.active, true)
  assert.deepEqual(clerkUserReads.slice(before), [trustedUser])
  assert.equal((await store.getUserAccess(trustedUser)).kind, 'legacy')
  assert.equal(await store.getUserAccess(forgedUser), null)
  assert.deepEqual(
    await fixture.query(
      'SELECT user_id FROM invitation_legacy_claims WHERE external_key = ?',
      [`linux_do:${external}`]
    ),
    [{ user_id: trustedUser }]
  )
  const original = await fixture.query(
    'SELECT * FROM invitation_users WHERE user_id = ?',
    [trustedUser]
  )
  assert.equal(
    (await call('activate-user', { clerkUserId: trustedUser })).statusCode,
    200
  )
  assert.deepEqual(
    await fixture.query('SELECT * FROM invitation_users WHERE user_id = ?', [
      trustedUser
    ]),
    original
  )
})

test('activation cannot substitute another provider or an unverified Clerk external account', async () => {
  const external = externalId()
  await store.registerLegacyEntitlements([{ externalId: external }])
  for (const account of [
    {
      provider: 'oauth_google',
      externalId: external,
      verification: { status: 'verified' }
    },
    {
      provider: 'linux_do',
      externalId: external,
      verification: { status: 'verified' }
    },
    {
      provider: 'oauth_custom_linux_do',
      externalId: external,
      verification: { status: 'unverified' }
    },
    {
      provider: 'oauth_custom_linux_do',
      externalId: Number(external),
      verification: { status: 'verified' }
    }
  ]) {
    const id = userId('untrustedExternal')
    clerkUsers.set(id, {
      id,
      publicMetadata: { externalId: external, verified: true },
      externalAccounts: [account]
    })
    assert.equal(
      (await call('activate-user', { clerkUserId: id })).statusCode,
      403
    )
    assert.equal(await store.getUserAccess(id), null)
  }
  assert.equal(
    (await store.getLegacyEntitlementSummary([{ externalId: external }])).bound,
    0
  )
})

test('24 API accounts presenting one verified purchase ID activate only one permanent owner', async () => {
  const external = externalId()
  await store.registerLegacyEntitlements([{ externalId: external }])
  const users = Array.from({ length: 24 }, () => userId('legacyApiRace'))
  users.forEach(id => verifiedIdentity(id, external))
  const results = await Promise.all(
    users.map(clerkUserId => call('activate-user', { clerkUserId }))
  )
  assert.equal(results.filter(result => result.statusCode === 200).length, 1)
  assert.equal(results.filter(result => result.statusCode === 403).length, 23)
  const winner = users[results.findIndex(result => result.statusCode === 200)]
  assert.deepEqual(
    await fixture.query(
      'SELECT user_id FROM invitation_legacy_claims WHERE external_key = ?',
      [`linux_do:${external}`]
    ),
    [{ user_id: winner }]
  )
})

test('Clerk BAPI faults return redacted 503 responses before any legacy grant', async () => {
  const external = externalId()
  const id = userId('legacyBapiFault')
  await store.registerLegacyEntitlements([{ externalId: external }])
  verifiedIdentity(id, external)
  clerkBapiFailures.add(id)
  try {
    const response = await call('activate-user', { clerkUserId: id })
    assert.equal(response.statusCode, 503)
    assert.doesNotMatch(
      JSON.stringify(response),
      /FORBIDDEN_PRIVATE|api-fixture-secret|legacyBapiFault/
    )
    assert.equal(await store.getUserAccess(id), null)
    assert.equal(
      (await store.getLegacyEntitlementSummary([{ externalId: external }]))
        .bound,
      0
    )
  } finally {
    clerkBapiFailures.delete(id)
  }
})

test('verified legacy identity cannot revive a revoked user or change an invited grant', async () => {
  const revoked = userId('legacyRevoked')
  await fixture.query(
    "INSERT INTO invitation_users (user_id,kind,created_at,revoked_at) VALUES (?,'legacy',?,?)",
    [revoked, Date.now(), Date.now()]
  )
  const external = externalId()
  verifiedIdentity(revoked, external)
  await store.registerLegacyEntitlements([{ externalId: external }])
  const before = await fixture.query(
    'SELECT * FROM invitation_users WHERE user_id = ?',
    [revoked]
  )
  assert.equal(
    (await call('activate-user', { clerkUserId: revoked })).statusCode,
    403
  )
  assert.deepEqual(
    await fixture.query('SELECT * FROM invitation_users WHERE user_id = ?', [
      revoked
    ]),
    before
  )
  const pending = await reservation()
  const invited = userId('legacyAlreadyInvited')
  await call('activate-user', {
    clerkUserId: invited,
    cookies: pending.cookies
  })
  verifiedIdentity(invited, externalId())
  const reads = clerkUserReads.length
  assert.equal(
    (await call('activate-user', { clerkUserId: invited })).statusCode,
    200
  )
  assert.equal(clerkUserReads.length, reads)
  assert.equal((await store.getUserAccess(invited)).codeHash, pending.hash)
})

test('legacy API activation recovers a lost committed response and rejects a different account', async () => {
  const external = externalId()
  const first = userId('legacyLostResponse')
  const second = userId('legacyLostReplay')
  await store.registerLegacyEntitlements([{ externalId: external }])
  verifiedIdentity(first, external)
  verifiedIdentity(second, external)
  const transport = globalThis.fetch
  let drop = true
  globalThis.fetch = async (url, options) => {
    const response = await transport(url, options)
    if (
      drop &&
      JSON.parse(options.body).sql.startsWith(
        'INSERT INTO invitation_legacy_claims'
      )
    ) {
      drop = false
      await response.arrayBuffer()
      throw new Error('FORBIDDEN_LEGACY_RESPONSE_LOST')
    }
    return response
  }
  try {
    assert.equal(
      (await call('activate-user', { clerkUserId: first })).statusCode,
      503
    )
  } finally {
    globalThis.fetch = transport
  }
  assert.equal(
    (await call('activate-user', { clerkUserId: first })).statusCode,
    200
  )
  assert.equal(
    (await call('activate-user', { clerkUserId: second })).statusCode,
    403
  )
  assert.deepEqual(
    await fixture.query(
      'SELECT user_id FROM invitation_legacy_claims WHERE external_key = ?',
      [`linux_do:${external}`]
    ),
    [{ user_id: first }]
  )
})

test('repeated same-user completion is idempotent and does not consume another purchased code', async () => {
  const first = await reservation()
  const trustedUser = userId('idempotent')
  assert.equal(
    (
      await call('activate-user', {
        cookies: first.cookies,
        clerkUserId: trustedUser
      })
    ).statusCode,
    200
  )
  const original = await codeState(first.hash)
  assert.equal(
    (
      await call('activate-user', {
        cookies: first.cookies,
        clerkUserId: trustedUser
      })
    ).statusCode,
    200
  )
  assert.deepEqual(await codeState(first.hash), original)
  const second = await reservation()
  assert.equal(
    (
      await call('activate-user', {
        cookies: second.cookies,
        clerkUserId: trustedUser
      })
    ).statusCode,
    200
  )
  assert.equal((await codeState(second.hash)).redeemed_by, null)
  const grants = await fixture.query(
    'SELECT code_hash FROM invitation_users WHERE user_id = ?',
    [trustedUser]
  )
  assert.equal(grants.length, 1)
  assert.equal(grants[0].code_hash, first.hash)
})

test('concurrent API completion by two different accounts creates exactly one grant', async () => {
  const pending = await reservation()
  const users = [userId('concurrent_one'), userId('concurrent_two')]
  const responses = await Promise.all(
    users.map(clerkUserId =>
      call('activate-user', { clerkUserId, cookies: pending.cookies })
    )
  )
  assert.deepEqual(
    responses.map(response => response.statusCode).sort(),
    [200, 400]
  )
  const winner =
    users[responses.findIndex(response => response.statusCode === 200)]
  assert.equal((await codeState(pending.hash)).redeemed_by, winner)
  const grants = await fixture.query(
    'SELECT user_id FROM invitation_users WHERE code_hash = ?',
    [pending.hash]
  )
  assert.equal(grants.length, 1)
  assert.equal(grants[0].user_id, winner)
})

test('completion recovers after a committed provider response is lost without consuming twice', async () => {
  const pending = await reservation()
  const trustedUser = userId('response_lost')
  const transport = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    const response = await transport(url, options)
    const statement = JSON.parse(options.body).sql
    if (/^INSERT INTO invitation_users/.test(statement))
      throw new Error('FORBIDDEN_LOST_RESPONSE_DETAIL')
    return response
  }
  try {
    const lost = await call('activate-user', {
      clerkUserId: trustedUser,
      cookies: pending.cookies
    })
    assert.equal(lost.statusCode, 503)
    assert.doesNotMatch(JSON.stringify(lost), /FORBIDDEN_LOST_RESPONSE/)
  } finally {
    globalThis.fetch = transport
  }
  const committed = await codeState(pending.hash)
  assert.equal(committed.redeemed_by, trustedUser)
  const recovered = await call('activate-user', {
    clerkUserId: trustedUser,
    cookies: pending.cookies
  })
  assert.equal(recovered.statusCode, 200)
  assert.equal(recovered.body.active, true)
  assert.deepEqual(await codeState(pending.hash), committed)
})

test('existing authorized users can recover GET status without consuming a code', async () => {
  const pending = await reservation()
  const trustedUser = userId('get_active')
  await call('activate-user', {
    cookies: pending.cookies,
    clerkUserId: trustedUser
  })
  const original = await codeState(pending.hash)
  const response = await call('verify-invite', {
    method: 'GET',
    clerkUserId: trustedUser
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.active, true)
  assert.equal(response.body.verified, true)
  assert.deepEqual(await codeState(pending.hash), original)
})

test('unavailable configuration and provider/Clerk failures return safe 503 responses', async () => {
  const savedToken = process.env.INVITATION_D1_API_TOKEN
  delete process.env.INVITATION_D1_API_TOKEN
  try {
    for (const kind of ['verify-invite', 'activate-user'])
      assert.equal((await call(kind)).statusCode, 503)
  } finally {
    process.env.INVITATION_D1_API_TOKEN = savedToken
  }
  const transport = globalThis.fetch
  try {
    for (const failure of [
      async () => {
        throw new Error('FORBIDDEN_PRIVATE_PROVIDER_DETAIL')
      },
      async () =>
        new Response(
          JSON.stringify({
            success: false,
            errors: [{ message: 'FORBIDDEN_PRIVATE_PROVIDER_DETAIL' }]
          }),
          { status: 200 }
        ),
      async () =>
        new Response('FORBIDDEN_PRIVATE_PROVIDER_DETAIL', { status: 200 })
    ]) {
      globalThis.fetch = failure
      for (const kind of ['verify-invite', 'activate-user']) {
        const response = await call(kind, {
          clerkUserId: userId('unavailable')
        })
        assert.equal(response.statusCode, 503)
        assert.doesNotMatch(
          JSON.stringify(response),
          /FORBIDDEN_PRIVATE|api-fixture-token|api-fixture-secret/
        )
      }
    }
  } finally {
    globalThis.fetch = transport
  }
  for (const kind of ['verify-invite', 'activate-user']) {
    const response = await call(kind, { clerkFault: true })
    assert.equal(response.statusCode, 503)
    assert.doesNotMatch(JSON.stringify(response), /FORBIDDEN_PRIVATE/)
  }
})

test('POST handlers reject missing/foreign origins, non-JSON bodies and unsupported methods', async () => {
  for (const kind of ['verify-invite', 'activate-user']) {
    for (const origin of [
      undefined,
      'null',
      'https://evil.invalid',
      'https://www.seeyjys.eu.org/extra',
      'http://www.seeyjys.eu.org'
    ])
      assert.equal((await call(kind, { headers: { origin } })).statusCode, 403)
    for (const contentType of [
      undefined,
      'text/plain',
      'application/x-www-form-urlencoded'
    ])
      assert.equal(
        (await call(kind, { headers: { 'content-type': contentType } }))
          .statusCode,
        415
      )
    for (const method of ['DELETE', 'PUT', 'PATCH']) {
      const response = await call(kind, { method })
      assert.equal(response.statusCode, 405)
      assert.ok(response.headers.allow)
    }
  }
  assert.equal((await call('activate-user', { method: 'GET' })).statusCode, 405)
})

test('POST guessing is throttled with 429 and Retry-After before reservation', async () => {
  const ip = '2001:db8:ffff::1'
  const code = invitation.generateInviteCode()
  for (let attempt = 0; attempt < 20; attempt++)
    assert.equal(
      (await call('verify-invite', { ip, body: { code } })).statusCode,
      400
    )
  const response = await call('verify-invite', { ip, body: { code } })
  assert.equal(response.statusCode, 429)
  assert.ok(Number(response.headers['retry-after']) > 0)
  assert.equal(response.headers['set-cookie'], undefined)
})

test('GET random-cookie probes are throttled with 429 and cannot bypass the POST request limit', async () => {
  const ip = '2001:db8:fffe::1'
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await call('verify-invite', {
      method: 'GET',
      ip,
      cookies: {
        '__Host-notion_invite_reservation': crypto
          .randomBytes(32)
          .toString('base64url')
      }
    })
    assert.equal(response.statusCode, 200)
    assert.equal(response.body.verified, false)
  }
  const limited = await call('verify-invite', { method: 'GET', ip })
  assert.equal(limited.statusCode, 429)
  assert.ok(Number(limited.headers['retry-after']) > 0)
  const post = await call('verify-invite', {
    ip,
    body: { code: invitation.generateInviteCode() }
  })
  assert.equal(post.statusCode, 429)
})

test('trusted Vercel forwarded client addresses keep anonymous rate limits separate', async () => {
  const previous = process.env.VERCEL
  process.env.VERCEL = '1'
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await call('verify-invite', {
        method: 'GET',
        ip: '127.0.0.1',
        headers: { 'x-forwarded-for': '203.0.113.44, 10.0.0.1' }
      })
      assert.equal(response.statusCode, 200)
    }
    assert.equal(
      (
        await call('verify-invite', {
          method: 'GET',
          ip: '127.0.0.1',
          headers: { 'x-forwarded-for': '203.0.113.44, 10.0.0.1' }
        })
      ).statusCode,
      429
    )
    assert.equal(
      (
        await call('verify-invite', {
          method: 'GET',
          ip: '127.0.0.1',
          headers: { 'x-forwarded-for': '203.0.113.45, 10.0.0.1' }
        })
      ).statusCode,
      200
    )
  } finally {
    if (previous === undefined) delete process.env.VERCEL
    else process.env.VERCEL = previous
  }
})
