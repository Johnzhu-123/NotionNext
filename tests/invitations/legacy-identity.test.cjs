const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const loadModule = require('./load-module.cjs')
const store = require('../../lib/invitations/store')

const trustedUser = 'user_verifiedLegacyIdentity'
function account(overrides = {}) {
  return {
    provider: 'oauth_custom_linux_do',
    externalId: '1234567890123456789012345',
    verification: { status: 'verified' },
    ...overrides
  }
}
function helper(getUser) {
  return loadModule('lib/invitations/legacy-identity.js', {
    '@clerk/nextjs/server': { clerkClient: { users: { getUser } } },
    './store': store
  }).getVerifiedLinuxDoExternalId
}

test('legacy identity queries only the authenticated user and uses the verified exact provider', async () => {
  const calls = []
  const read = helper(async id => {
    calls.push(id)
    return {
      id,
      externalId: 'editable-user-external-id',
      publicMetadata: { externalId: '111' },
      unsafeMetadata: { externalId: '222' },
      externalAccounts: [
        account({ provider: 'oauth_google', externalId: '333' }),
        account()
      ]
    }
  })
  assert.equal(await read(trustedUser), '1234567890123456789012345')
  assert.deepEqual(calls, [trustedUser])
  for (const id of [null, 'other', 123, 'user_', 'user_bad/id']) {
    assert.equal(await read(id), null)
  }
  assert.deepEqual(calls, [trustedUser])
})

test('unmatched, unverified, ambiguous and noncanonical identities cannot claim legacy access', async () => {
  for (const accounts of [
    [],
    [account({ provider: 'linux_do' })],
    [account({ provider: 'oauth_custom_LINUX_DO' })],
    [account({ verification: { status: 'unverified' } })],
    [account({ verification: null })],
    [account(), account()],
    [account(), account({ externalId: '7' })],
    ...[
      null,
      123,
      '0',
      '01',
      '+1',
      '1e3',
      '1.0',
      ' 123',
      '123 ',
      '9'.repeat(33)
    ].map(externalId => [account({ externalId })]),
    [
      {
        provider: 'oauth_custom_linux_do',
        providerUserId: '123',
        verification: { status: 'verified' }
      }
    ]
  ]) {
    const read = helper(async id => ({
      id,
      externalAccounts: accounts,
      publicMetadata: {
        provider: 'oauth_custom_linux_do',
        externalId: '123',
        verified: true
      }
    }))
    assert.equal(await read(trustedUser), null)
  }
  assert.equal(
    await helper(async id => ({
      id,
      externalAccounts: [account({ externalId: '9'.repeat(32) })]
    }))(trustedUser),
    '9'.repeat(32)
  )
})

test('Clerk errors, invalid user responses and disabled TLS are safe service errors', async () => {
  for (const getUser of [
    async () => {
      throw new Error('FORBIDDEN_CLERK_TOKEN_AND_PROVIDER_DETAIL')
    },
    async () => null,
    async () => ({ id: 'user_different', externalAccounts: [account()] }),
    async id => ({ id, externalAccounts: null })
  ]) {
    await assert.rejects(helper(getUser)(trustedUser), error => {
      assert.equal(error instanceof store.InvitationStoreError, true)
      assert.equal(error.code, 'INVITATION_IDENTITY_UNAVAILABLE')
      assert.doesNotMatch(String(error), /FORBIDDEN|TOKEN|PROVIDER_DETAIL/)
      return true
    })
  }
  const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  let calls = 0
  try {
    await assert.rejects(
      helper(async () => {
        calls++
        return null
      })(trustedUser),
      {
        code: 'INVITATION_IDENTITY_UNAVAILABLE'
      }
    )
    assert.equal(calls, 0)
  } finally {
    if (saved === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved
  }
})

test('the installed Clerk v5 SDK maps BAPI provider_user_id to externalAccount.externalId', async () => {
  const requireSdk = createRequire(require.resolve('@clerk/nextjs/server'))
  const filename = requireSdk.resolve('@clerk/backend')
  const cached = require.cache[filename]
  const originalFetch = globalThis.fetch
  const requests = []
  // The SDK captures fetch during module loading. Supply only a fixture
  // transport, then exercise its real User/ExternalAccount deserialization.
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), method: options.method })
    return new Response(
      JSON.stringify({
        object: 'user',
        id: trustedUser,
        external_id: 'editable-user-field',
        public_metadata: { externalId: '999' },
        external_accounts: [
          {
            object: 'external_account',
            id: 'eac_fixture',
            provider: 'oauth_custom_linux_do',
            provider_user_id: '1234567890123456789012345',
            verification: {
              status: 'verified',
              strategy: 'oauth_custom_linux_do'
            }
          }
        ]
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }
  delete require.cache[filename]
  let sdk
  try {
    sdk = requireSdk('@clerk/backend').createClerkClient({
      secretKey: 'sk_test_local_identity_fixture',
      apiUrl: 'https://identity-clerk-fixture.invalid',
      telemetry: { disabled: true }
    })
  } finally {
    globalThis.fetch = originalFetch
    delete require.cache[filename]
    if (cached) require.cache[filename] = cached
  }
  const read = loadModule('lib/invitations/legacy-identity.js', {
    '@clerk/nextjs/server': { clerkClient: sdk },
    './store': store
  }).getVerifiedLinuxDoExternalId
  assert.equal(await read(trustedUser), '1234567890123456789012345')
  assert.equal(requests.length, 1)
  assert.equal(
    requests[0].url,
    `https://identity-clerk-fixture.invalid/v1/users/${trustedUser}`
  )
  assert.equal(requests[0].method, 'GET')
})
