const { test } = require('node:test')
const assert = require('node:assert/strict')
const loadModule = require('./load-module.cjs')
const policy = require('../../lib/invitations/access-policy')

function gateFixture(activationStatus = 200) {
  const originalKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
  process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = 'gate-local-fixture'
  let auth = { isLoaded: true, isSignedIn: false, userId: null }
  let cursor = 0
  let effects = []
  const state = []
  const calls = []
  const redirects = []
  const element = (type, props) => ({ type, props })
  const router = { isReady: true, query: { redirect_url: '/purchased-article' },
    async replace(path) { redirects.push(path) } }
  const loaded = loadModule('components/InvitationGate.js', {
    '@/lib/config': { siteConfig: (_key, fallback) => fallback },
    '@/lib/invitations/access-policy': policy,
    '@clerk/nextjs': { SignUp: () => null, useAuth: () => auth },
    'next/link': () => null,
    'next/router': { useRouter: () => router },
    'react/jsx-runtime': { jsx: element, jsxs: element },
    react: {
      useEffect(effect) { effects.push(effect) },
      useRef() { return { current: null } },
      useState(initial) {
        const index = cursor++
        if (!(index in state)) state[index] = initial
        return [state[index], value => { state[index] = value }]
      }
    }
  }, { fetch: async (url, options = {}) => {
    calls.push({ url, ...options })
    if (url === '/api/auth/verify-invite') return {
      ok: true, async json() { return { verified: false, active: false } }
    }
    assert.equal(url, '/api/auth/activate-user')
    return {
      ok: activationStatus === 200,
      async json() { return activationStatus === 200
        ? { success: true, active: true }
        : { success: false, message: `activation-denied-${activationStatus}` } }
    }
  } })
  return {
    state, calls, redirects,
    async check(nextAuth = auth) {
      auth = nextAuth
      cursor = 0
      effects = []
      const wrapper = loaded.default({})
      wrapper.type(wrapper.props)
      effects[0]()
      // All mocked transports resolve in microtasks; wait for the real async
      // effect, including its final state update, without mocking its logic.
      await new Promise(setImmediate)
    },
    close() {
      if (originalKey === undefined) delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
      else process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = originalKey
    }
  }
}

test('the real gate activates a newly signed-in buyer without any code reservation', async () => {
  const fixture = gateFixture()
  try {
    await fixture.check()
    assert.equal(fixture.calls.length, 1)
    assert.deepEqual(fixture.redirects, [])
    await fixture.check({ isLoaded: true, isSignedIn: true, userId: 'user_gateBuyer' })
    assert.deepEqual(fixture.calls.map(call => call.url), [
      '/api/auth/verify-invite', '/api/auth/verify-invite', '/api/auth/activate-user'
    ])
    const activation = fixture.calls[2]
    assert.equal(activation.method, 'POST')
    assert.equal(activation.credentials, 'same-origin')
    assert.equal(activation.headers['Content-Type'], 'application/json')
    assert.equal(activation.body, '{}')
    assert.deepEqual(fixture.redirects, ['/purchased-article'])
    assert.equal(fixture.state[3], false)
  } finally { fixture.close() }
})

test('the real gate keeps unmatched and unavailable signed-in accounts denied', async () => {
  for (const status of [403, 503]) {
    const fixture = gateFixture(status)
    try {
      await fixture.check({ isLoaded: true, isSignedIn: true, userId: 'user_gateUnknown' })
      assert.equal(fixture.calls[1].url, '/api/auth/activate-user')
      assert.equal(fixture.calls[1].body, '{}')
      assert.deepEqual(fixture.redirects, [])
      assert.equal(fixture.state[1], false)
      assert.equal(fixture.state[3], false)
      assert.equal(fixture.state[4], `activation-denied-${status}`)
    } finally { fixture.close() }
  }
})
