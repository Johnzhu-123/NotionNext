const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { spawnSync } = require('node:child_process')
const startD1Fixture = require('./d1-test-helper.cjs')
const store = require('../../lib/invitations/store')
const { schemaStatements } = require('../../scripts/setup-invitation-store')
const { checkDeployment } = require('../../scripts/check-invitation-deployment')

const environment = {
  NODE_ENV: 'production',
  NODE_TLS_REJECT_UNAUTHORIZED: '1',
  VERCEL_ENV: 'production',
  INVITATION_STORE_BACKEND: 'd1',
  INVITATION_D1_ACCOUNT_ID: 'b'.repeat(32),
  INVITATION_D1_DATABASE_ID: '22222222-2222-4222-8222-222222222222',
  INVITATION_D1_API_TOKEN: 'deployment-private-d1-token',
  INVITATION_ADMIN_USER_IDS: '',
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_live_deployment-public-marker',
  CLERK_SECRET_KEY: 'sk_live_deployment-private-clerk-marker',
  NOTION_TOKEN_V2: 'deployment-private-notion-token'
}
let originalEnvironment
let originalFetch
let fixture
let clerkCalls = 0

before(async () => {
  originalEnvironment = Object.fromEntries(
    Object.keys(environment).map(key => [key, process.env[key]])
  )
  Object.assign(process.env, environment)
  originalFetch = globalThis.fetch
  fixture = await startD1Fixture()
  globalThis.fetch = async (url, options) => {
    if (new URL(url).origin === 'https://api.clerk.com') {
      clerkCalls++
      assert.equal(String(url), 'https://api.clerk.com/v1/users?limit=1')
      assert.equal(
        options.headers.Authorization,
        `Bearer ${environment.CLERK_SECRET_KEY}`
      )
      return new Response('[]', { status: 200 })
    }
    return fixture.mappedFetch(url, options)
  }
})

after(async () => {
  if (originalFetch) globalThis.fetch = originalFetch
  for (const [key, value] of Object.entries(originalEnvironment || {})) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (fixture) await fixture.close()
})

async function captureCli(relativeFilename, options = {}) {
  const filename = path.join(__dirname, '../..', relativeFilename)
  const source = fs.readFileSync(filename, 'utf8')
  const module = { exports: {} }
  const requireActual = createRequire(filename)
  const requireForCli = specifier =>
    Object.hasOwn(options.mocks || {}, specifier)
      ? options.mocks[specifier]
      : requireActual(specifier)
  requireForCli.main = module
  const processForCli = {
    env: { ...environment, ...(options.env || {}) },
    argv: ['node', filename, ...(options.args || [])],
    exitCode: undefined
  }
  const output = []
  let completed
  const completion = new Promise(resolve => {
    completed = resolve
  })
  const logger = (...values) => {
    output.push(values.join(' '))
    completed()
  }
  vm.runInNewContext(
    source,
    {
      module,
      require: requireForCli,
      process: processForCli,
      console: { log: logger, error: logger },
      fetch: options.fetch || globalThis.fetch,
      AbortSignal,
      __dirname: path.dirname(filename)
    },
    { filename }
  )
  let timeout
  await Promise.race([
    completion,
    new Promise((resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error('preflight CLI did not report a result')),
        2000
      )
    })
  ])
  clearTimeout(timeout)
  return { output: output.join('\n'), exitCode: processForCli.exitCode || 0 }
}

function assertRedacted(output) {
  for (const marker of Object.values(environment).filter(
    value => value.includes('marker') || value.includes('token')
  )) {
    assert.equal(output.includes(marker), false)
  }
}

test('schema parser keeps the real redemption trigger as one complete D1 REST statement', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '../../scripts/invitations/schema.sql'),
    'utf8'
  )
  const statements = schemaStatements(source)
  assert.equal(statements.length, 10)
  const triggers = statements.filter(sql => /^CREATE TRIGGER\b/i.test(sql))
  assert.equal(triggers.length, 4)
  assert.match(
    triggers[0],
    /UPDATE invitation_codes[\s\S]*SELECT CASE[\s\S]*RAISE\(ABORT/
  )
  assert.match(triggers[0], /END;$/)
  assert.throws(
    () => schemaStatements('CREATE TABLE incomplete (\n value TEXT\n)'),
    /INCOMPLETE_INVITATION_SCHEMA/
  )
})

test('production preflight validates a healthy real D1 schema before making a read-only Clerk request', async () => {
  const before = clerkCalls
  const health = await checkDeployment()
  assert.equal(health.backend, 'd1')
  assert.equal(health.issuedCount, 0)
  assert.equal(clerkCalls, before + 1)
  assert.equal(
    Object.keys(health).some(key => /token|secret|key|url/i.test(key)),
    false
  )
})

test('production preflight rejects missing or test-mode Clerk keys before contacting any service', async () => {
  const before = clerkCalls
  for (const mutation of [
    { NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: '' },
    { CLERK_SECRET_KEY: '' },
    { CLERK_SECRET_KEY: 'sk_test_deployment-private-clerk-marker' },
    { NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test_deployment-public-marker' }
  ]) {
    const original = Object.fromEntries(
      Object.keys(mutation).map(key => [key, process.env[key]])
    )
    Object.assign(process.env, mutation)
    try {
      await assert.rejects(checkDeployment(), /CLERK_CONFIGURATION_REQUIRED/)
    } finally {
      Object.assign(process.env, original)
    }
  }
  assert.equal(clerkCalls, before)
})

test('production preflight rejects missing backend configuration and a missing trigger before Clerk', async () => {
  const before = clerkCalls
  const token = process.env.INVITATION_D1_API_TOKEN
  delete process.env.INVITATION_D1_API_TOKEN
  try {
    await assert.rejects(checkDeployment(), {
      code: 'INVITATION_STORE_UNCONFIGURED'
    })
  } finally {
    process.env.INVITATION_D1_API_TOKEN = token
  }
  await fixture.query('DROP TRIGGER invitation_redeem')
  try {
    await assert.rejects(checkDeployment(), {
      code: 'INVITATION_STORE_UNAVAILABLE'
    })
  } finally {
    const source = fs.readFileSync(
      path.join(__dirname, '../../scripts/invitations/schema.sql'),
      'utf8'
    )
    await store.initializeD1Schema(schemaStatements(source))
  }
  assert.equal(clerkCalls, before)
})

test('production preflight rejects Clerk authorization failures or an invalid response shape', async context => {
  const mapped = globalThis.fetch
  for (const reply of [
    () => new Response('{}', { status: 401 }),
    () =>
      new Response('{"error":"deployment-private-clerk-marker"}', {
        status: 200
      })
  ]) {
    const stub = context.mock.method(
      globalThis,
      'fetch',
      async (url, options) =>
        new URL(url).origin === 'https://api.clerk.com'
          ? reply()
          : mapped(url, options)
    )
    await assert.rejects(checkDeployment(), /CLERK_CONFIGURATION_INVALID/)
    stub.mock.restore()
  }
})

test('CLI error logs redact Clerk and storage credentials including network error messages', async () => {
  const filename = 'scripts/check-invitation-deployment.js'
  const missing = await captureCli(filename, {
    env: { CLERK_SECRET_KEY: '' },
    args: ['--production-build']
  })
  assert.equal(missing.exitCode, 1)
  assertRedacted(missing.output)
  const failure = new store.InvitationStoreError('INVITATION_STORE_UNAVAILABLE')
  failure.message = `${environment.INVITATION_D1_API_TOKEN} ${environment.CLERK_SECRET_KEY}`
  const backend = await captureCli(filename, {
    mocks: {
      '../lib/invitations/store': {
        checkStoreHealth: async () => {
          throw failure
        }
      }
    }
  })
  assert.equal(backend.exitCode, 1)
  assertRedacted(backend.output)
  const network = await captureCli(filename, {
    mocks: {
      '../lib/invitations/store': {
        checkStoreHealth: async () => ({ backend: 'd1' })
      }
    },
    fetch: async () => {
      throw new Error(`network failure with ${environment.CLERK_SECRET_KEY}`)
    }
  })
  assert.equal(network.exitCode, 1)
  assertRedacted(network.output)
  const setup = await captureCli('scripts/setup-invitation-store.js', {
    mocks: {
      '../lib/invitations/store': {
        initializeD1Schema: async () => {
          throw failure
        },
        checkStoreHealth: async () => {
          throw failure
        }
      }
    }
  })
  assert.equal(setup.exitCode, 1)
  assertRedacted(setup.output)
})

test('production-build CLI guard enforces missing config while preview builds explicitly defer preflight', () => {
  const filename = path.join(
    __dirname,
    '../../scripts/check-invitation-deployment.js'
  )
  const production = spawnSync(
    process.execPath,
    [filename, '--production-build'],
    {
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, ...environment, CLERK_SECRET_KEY: '' }
    }
  )
  assert.equal(production.status, 1)
  assertRedacted(production.stdout + production.stderr)
  const preview = spawnSync(
    process.execPath,
    [filename, '--production-build'],
    {
      windowsHide: true,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...environment,
        VERCEL_ENV: 'preview',
        CLERK_SECRET_KEY: ''
      }
    }
  )
  assert.equal(preview.status, 0)
  assert.match(preview.stdout, /preflight deferred/)
  assertRedacted(preview.stdout + preview.stderr)
})

test('health checks reject truncated, null or noninteger provider counts instead of reporting ready', async context => {
  const source = fs.readFileSync(
    path.join(__dirname, '../../scripts/invitations/schema.sql'),
    'utf8'
  )
  const trigger = schemaStatements(source).find(sql =>
    /^CREATE TRIGGER\b/i.test(sql)
  )
  for (const counts of [
    {},
    { issued_count: null, authorized_count: 0, used_count: 0 },
    { issued_count: -1, authorized_count: 0, used_count: 0 },
    { issued_count: 0, authorized_count: 1.5, used_count: 0 }
  ]) {
    const mock = context.mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            result: [
              { success: true, results: [{ trigger_sql: trigger, ...counts }] }
            ]
          }),
          { status: 200 }
        )
    )
    await assert.rejects(store.checkStoreHealth(), {
      code: 'INVITATION_STORE_UNAVAILABLE'
    })
    mock.mock.restore()
  }
  const redisKeys = [
    'INVITATION_STORE_BACKEND',
    'INVITATION_REDIS_REST_URL',
    'INVITATION_REDIS_REST_TOKEN'
  ]
  const original = Object.fromEntries(
    redisKeys.map(key => [key, process.env[key]])
  )
  process.env.INVITATION_STORE_BACKEND = 'redis'
  process.env.INVITATION_REDIS_REST_URL =
    'https://deployment-health-fixture.invalid'
  process.env.INVITATION_REDIS_REST_TOKEN = 'health-fixture-token'
  try {
    for (const result of [
      ['OK'],
      ['OK', null, 0],
      ['OK', -1, 0],
      ['OK', 0, 1.5]
    ]) {
      const mock = context.mock.method(
        globalThis,
        'fetch',
        async () => new Response(JSON.stringify({ result }), { status: 200 })
      )
      await assert.rejects(store.checkStoreHealth(), {
        code: 'INVITATION_STORE_UNAVAILABLE'
      })
      mock.mock.restore()
    }
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('production preflight requires a nonempty private Notion credential before any outbound request', async context => {
  const original = process.env.NOTION_TOKEN_V2
  let requests = 0
  context.mock.method(globalThis, 'fetch', async () => {
    requests++
    throw new Error('unexpected outbound request')
  })
  try {
    for (const missing of ['', '   ']) {
      process.env.NOTION_TOKEN_V2 = missing
      await assert.rejects(
        checkDeployment(),
        /PRIVATE_NOTION_CREDENTIAL_REQUIRED/
      )
    }
  } finally {
    process.env.NOTION_TOKEN_V2 = original
  }
  assert.equal(requests, 0)
})

test('TLS verification disabled blocks credential-bearing store and Clerk requests before fetch', async context => {
  const names = [
    'NODE_TLS_REJECT_UNAUTHORIZED',
    'INVITATION_STORE_BACKEND',
    'INVITATION_REDIS_REST_URL',
    'INVITATION_REDIS_REST_TOKEN'
  ]
  const original = Object.fromEntries(
    names.map(name => [name, process.env[name]])
  )
  let requests = 0
  context.mock.method(globalThis, 'fetch', async () => {
    requests++
    throw new Error('credentials must not leave the process')
  })
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  try {
    await assert.rejects(checkDeployment(), /TLS_VERIFICATION_REQUIRED/)
    const hash = 'a'.repeat(64)
    const operations = [
      () => store.checkStoreHealth(),
      () => store.getUserAccess('user_tlsblocked'),
      () => store.getReservation(hash),
      () => store.reserveInvite(hash, 'b'.repeat(64)),
      () => store.redeemReservation(hash, 'user_tlsblocked'),
      () =>
        store.issueInvites([
          { hash, batchId: 'tls-fixture', issuedAt: Date.now(), legacy: false }
        ]),
      () => store.checkRateLimit(hash),
      () => store.grantLegacyUsers(['user_tlsblocked'])
    ]
    for (const operation of operations) {
      await assert.rejects(operation(), {
        code: 'INVITATION_TLS_VERIFICATION_REQUIRED'
      })
    }
    process.env.INVITATION_STORE_BACKEND = 'redis'
    process.env.INVITATION_REDIS_REST_URL =
      'https://tls-blocked-fixture.invalid'
    process.env.INVITATION_REDIS_REST_TOKEN = 'tls-private-fixture-token'
    await assert.rejects(store.checkStoreHealth(), {
      code: 'INVITATION_TLS_VERIFICATION_REQUIRED'
    })
    const cli = await captureCli('scripts/check-invitation-deployment.js', {
      env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
      fetch: async () => {
        requests++
        throw new Error('must never fetch')
      }
    })
    assert.equal(cli.exitCode, 1)
    assertRedacted(cli.output)
  } finally {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  assert.equal(requests, 0)
})

test('static export CLI always fails before deployment checks, including preview builds', async () => {
  const response = await captureCli('scripts/check-invitation-deployment.js', {
    args: ['--reject-static-export', '--production-build'],
    env: { VERCEL_ENV: 'preview', CLERK_SECRET_KEY: '', NOTION_TOKEN_V2: '' },
    fetch: async () => {
      throw new Error('static export must never fetch')
    }
  })
  assert.equal(response.exitCode, 1)
  assert.match(response.output, /STATIC_EXPORT_DISABLED/)
  assertRedacted(response.output)
})

test('loading the real next.config with EXPORT=true fails instead of producing an unprotected static site', () => {
  const filename = path.join(__dirname, '../../next.config.js')
  const response = spawnSync(
    process.execPath,
    ['-e', `require(${JSON.stringify(filename)})`],
    {
      windowsHide: true,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...environment,
        EXPORT: 'true',
        npm_lifecycle_event: 'invitations-config-test'
      }
    }
  )
  assert.notEqual(response.status, 0)
  assert.match(response.stderr, /Static export is disabled/)
  assertRedacted(response.stdout + response.stderr)
})
