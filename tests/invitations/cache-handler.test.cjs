const test = require('node:test')
const assert = require('node:assert/strict')
const loadModule = require('./load-module.cjs')

function harness(options = {}) {
  const state = { userId: 'user-admin', admin: true, cleared: 0, ...options }
  const handler = loadModule(
    'pages/api/cache.js',
    {
      '@clerk/nextjs/server': {
        getAuth() {
          if (state.authError) throw state.authError
          return { userId: state.userId }
        }
      },
      '@/lib/cache/local_file_cache': {
        cleanCache() {
          state.cleared++
          if (state.cacheError) throw state.cacheError
        }
      },
      '@/lib/invitations/store': {
        isAdminUser() {
          return state.admin
        }
      }
    },
    { process: { env: { NODE_ENV: 'production' } } }
  ).default
  return {
    state,
    async call(changes = {}) {
      const res = {
        headers: {},
        statusCode: 200,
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
      await handler(
        {
          method: 'POST',
          headers: {
            origin: 'https://www.seeyjys.eu.org',
            host: 'www.seeyjys.eu.org',
            'sec-fetch-site': 'same-origin'
          },
          ...changes
        },
        res
      )
      return res
    }
  }
}

test('only authenticated administrators can perform POST cache cleanup', async () => {
  const { state, call } = harness()
  assert.equal((await call({ method: 'GET' })).statusCode, 405)
  assert.equal(state.cleared, 0)
  state.userId = null
  assert.equal((await call()).statusCode, 401)
  state.userId = 'user-ordinary'
  state.admin = false
  assert.equal((await call()).statusCode, 403)
  assert.equal(state.cleared, 0)
  state.admin = true
  const response = await call()
  assert.equal(response.statusCode, 200)
  assert.equal(state.cleared, 1)
  assert.match(response.headers['cache-control'], /private, no-store/)
})

test('cache mutations reject cross-site, absent, malformed and insecure production origins', async () => {
  const { state, call } = harness()
  for (const origin of [
    undefined,
    'https://evil.invalid',
    'not-a-url',
    'http://www.seeyjys.eu.org',
    'https://www.seeyjys.eu.org/extra'
  ]) {
    const response = await call({
      headers: { origin, host: 'www.seeyjys.eu.org' }
    })
    assert.equal(response.statusCode, 403)
  }
  assert.equal(
    (
      await call({
        headers: {
          origin: 'https://www.seeyjys.eu.org',
          host: 'www.seeyjys.eu.org',
          'sec-fetch-site': 'cross-site'
        }
      })
    ).statusCode,
    403
  )
  assert.equal(state.cleared, 0)
})

test('cache/auth failures return generic errors without private exception details', async () => {
  const { state, call } = harness({
    authError: new Error('secret credentials')
  })
  let response = await call()
  assert.equal(response.statusCode, 503)
  assert.doesNotMatch(JSON.stringify(response.body), /secret credentials/)
  state.authError = null
  state.cacheError = new Error('private cache path')
  response = await call()
  assert.equal(response.statusCode, 503)
  assert.doesNotMatch(JSON.stringify(response.body), /private cache path/)
})
