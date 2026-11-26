const test = require('node:test')
const assert = require('node:assert/strict')
const loadModule = require('./load-module.cjs')
const policy = require('../../lib/invitations/access-policy')
const { NextURL } = require('next/dist/server/web/next-url')
const nextDataHref = require('./next-data-href.cjs')

class MockResponse extends Response {
  static next() {
    return new MockResponse(null, { status: 200 })
  }
  static json(body, options) {
    return new MockResponse(JSON.stringify(body), options)
  }
  static redirect(url) {
    return new MockResponse(null, {
      status: 307,
      headers: { location: String(url) }
    })
  }
}

function harness(options = {}) {
  const state = {
    userId: null,
    access: null,
    storeError: null,
    admin: false,
    reads: 0,
    env: {
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'public',
      CLERK_SECRET_KEY: 'test'
    },
    ...options
  }
  const middleware = loadModule(
    'middleware.ts',
    {
      '@clerk/nextjs/server': {
        clerkMiddleware: callback => request =>
          callback(() => ({ userId: state.userId, protect() {} }), request),
        createRouteMatcher: () => () => false
      },
      'next/server': { NextResponse: MockResponse },
      './blog.config': {
        LANG: 'zh-CN',
        NOTION_PAGE_ID: 'database,en:database-en'
      },
      './lib/invitations/access-policy': policy,
      './lib/invitations/store': {
        validateConfig() {
          if (state.configError) throw state.configError
        },
        async getUserAccess() {
          state.reads++
          if (state.storeError) throw state.storeError
          return state.access
        },
        isAdminUser() {
          return state.admin
        }
      }
    },
    { process: { env: state.env } }
  ).default
  return {
    state,
    request(pathname, extras = {}) {
      const url = new URL(pathname, 'https://www.seeyjys.eu.org')
      const nextUrl = new NextURL(url, {
        nextConfig: state.nextConfig || {
          i18n: { locales: ['zh-CN', 'en'], defaultLocale: 'zh-CN' }
        }
      })
      return middleware(
        {
          url: String(url),
          headers: new Headers(),
          nextUrl,
          ...extras
        },
        {}
      )
    }
  }
}

test('anonymous users cannot fetch protected pages or APIs through prefix/data bypasses', async () => {
  const { request } = harness()
  for (const pathname of [
    '/article/paper',
    '/sign-in-untrusted/12345678-1234-1234-1234-123456789abc',
    '/_next/data/build/zh-CN/article/paper.json',
    '/article.js'
  ]) {
    const response = await request(pathname)
    assert.equal(response.status, 307, pathname)
    assert.equal(new URL(response.headers.get('location')).pathname, '/sign-in')
  }
  assert.equal((await request('/api/user')).status, 401)
})

test('NextURL normalized data requests cannot obtain a static asset exemption', async () => {
  const { request } = harness()
  const nextUrl = new NextURL(
    'https://www.seeyjys.eu.org/_next/data/build/zh-CN/_next/static/12345678-1234-1234-1234-123456789abc.json',
    {
      nextConfig: { i18n: { locales: ['zh-CN'], defaultLocale: 'zh-CN' } }
    }
  )
  assert.equal(nextUrl.buildId, 'build')
  assert.equal((await request(nextUrl.pathname, { nextUrl })).status, 307)
  assert.equal(
    (
      await request('/js/custom.js', {
        headers: new Headers({ 'x-nextjs-data': '1' })
      })
    ).status,
    307
  )
  assert.equal((await request('/js/custom.js')).status, 200)
})

test('repeated locale and nested data prefixes cannot bypass actual NextURL middleware policy', async () => {
  const { request } = harness()
  const uuid = '12345678-1234-1234-1234-123456789abc'
  for (const pathname of [
    `/zh-CN/zh-CN/sign-in/${uuid}`,
    `/en/en/sign-up/${uuid}`,
    `/zh-CN/zh-CN/_next/static/${uuid}`,
    `/_next/data/build/zh-CN/zh-CN/sign-in/${uuid}.json`,
    `/_next/data/build/zh-CN/zh-CN/_next/static/${uuid}.json`,
    `/_next/data/outer/zh-CN/_next/data/inner/zh-CN/sign-in/${uuid}.json.json`
  ]) {
    const response = await request(pathname)
    assert.equal(response.status, 307, pathname)
    assert.match(response.headers.get('cache-control'), /private, no-store/)
  }
})

test('repeated base paths cannot become public but normal configured base/locale paths remain available', async () => {
  const { request } = harness({
    nextConfig: {
      basePath: '/app',
      i18n: { locales: ['zh-CN', 'en'], defaultLocale: 'zh-CN' }
    }
  })
  const uuid = '12345678-1234-1234-1234-123456789abc'
  for (const pathname of [
    `/app/app/sign-in/${uuid}`,
    `/app/app/_next/static/${uuid}`
  ]) {
    assert.equal((await request(pathname)).status, 307, pathname)
  }
  for (const pathname of [
    '/app/zh-CN/sign-in',
    '/app/en/category/Physics',
    nextDataHref('/', 'zh-CN', '/app'),
    '/app/js/custom.js'
  ]) {
    assert.equal((await request(pathname)).status, 200, pathname)
  }
  assert.equal(
    (await request('/app/_next/data/build/en/article/paper.json')).status,
    307
  )
})

test('normal localized public pages and data lists remain public while article pages and data remain private', async () => {
  const { request } = harness()
  for (const pathname of [
    '/zh-CN/sign-in',
    '/en/sign-up',
    '/en/category/' + encodeURIComponent('学术'),
    '/_next/data/build/en/category/Physics.json'
  ]) {
    assert.equal((await request(pathname)).status, 200, pathname)
  }
  for (const pathname of [
    '/zh-CN/article/paper',
    '/en/article/paper',
    '/_next/data/build/en/article/paper.json'
  ]) {
    assert.equal((await request(pathname)).status, 307, pathname)
  }
})

test('a Clerk account without a server grant cannot access content or APIs using forged cookies', async () => {
  const { request } = harness({ userId: 'user-new' })
  const page = await request('/article/paper?section=1', {
    cookies: { notion_invite_verified: 'true' }
  })
  const destination = new URL(page.headers.get('location'))
  assert.equal(page.status, 307)
  assert.equal(destination.pathname, '/sign-up')
  assert.equal(
    destination.searchParams.get('redirect_url'),
    '/article/paper?section=1'
  )
  assert.equal((await request('/api/user')).status, 403)
})

test('server grants only authorize their bound Clerk user and bypasses remain denied', async () => {
  const { request, state } = harness({
    userId: 'user-1',
    access: { userId: 'user-other', kind: 'invite' }
  })
  assert.equal((await request('/api/user')).status, 403)
  state.access = { userId: 'user-1', kind: 'unexpected' }
  assert.equal((await request('/api/user')).status, 403)
  state.access = { userId: 'user-1', kind: 'invite' }
  const response = await request('/article/paper')
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control'), /private, no-store/)
  assert.equal(response.headers.get('vercel-cdn-cache-control'), 'no-store')
  assert.match(response.headers.get('vary'), /Cookie/)
})

test('missing/unreachable store and absent Clerk configuration fail closed', async () => {
  const { request, state } = harness({
    userId: 'user-1',
    storeError: Object.assign(new Error('private connection'), {
      code: 'INVITATION_STORE_UNAVAILABLE'
    })
  })
  for (const pathname of ['/article/paper', '/api/user'])
    assert.equal((await request(pathname)).status, 503)
  state.storeError = null
  state.configError = new Error('private configuration')
  assert.equal((await request('/article/paper')).status, 503)
  state.env.CLERK_SECRET_KEY = ''
  assert.equal((await request('/article/paper')).status, 503)
  assert.equal((await request('/api/user')).status, 503)
  assert.equal((await request('/sign-up')).status, 200)
})

test('public metadata/assets remain available during store outages and legacy token endpoints are gone', async () => {
  const { request, state } = harness({
    userId: 'user-1',
    storeError: new Error('offline')
  })
  for (const pathname of [
    '/',
    '/search/physics',
    '/sign-in',
    '/api/auth/verify-invite',
    '/js/custom.js'
  ])
    assert.equal((await request(pathname)).status, 200, pathname)
  assert.equal(state.reads, 0)
  assert.equal((await request('/auth?code=old-token')).status, 410)
  assert.equal(
    (await request('/api/auth/callback/notion?code=old-token')).status,
    410
  )
})

test('ordinary activated users cannot run the cache administration endpoint', async () => {
  const { request, state } = harness({
    userId: 'user-1',
    access: { userId: 'user-1', kind: 'invite' }
  })
  assert.equal((await request('/api/cache')).status, 403)
  state.admin = true
  assert.equal((await request('/api/cache')).status, 200)
})
