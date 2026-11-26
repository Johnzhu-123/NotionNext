const test = require('node:test')
const assert = require('node:assert/strict')
const {
  classifyRoute,
  normalizePathname,
  safeRedirectPath
} = require('../../lib/invitations/access-policy')
const {
  getMiddlewareMatchers
} = require('next/dist/build/analysis/get-page-static-info')
const {
  getRouteRegex
} = require('next/dist/shared/lib/router/utils/route-regex')
const {
  getRouteMatcher
} = require('next/dist/shared/lib/router/utils/route-matcher')
const loadModule = require('./load-module.cjs')
const { NextURL } = require('next/dist/server/web/next-url')
const nextDataHref = require('./next-data-href.cjs')

test('Next client homepage and actual index-page data assets cannot be conflated', () => {
  const nextConfig = { i18n: { locales: ['zh-CN'], defaultLocale: 'zh-CN' } }
  const home = nextDataHref('/', 'zh-CN')
  const index = nextDataHref('/index', 'zh-CN')
  assert.notEqual(home, index)
  assert.equal(classifyRoute(home, { locales: ['zh-CN'] }).kind, 'public')
  assert.equal(classifyRoute(index, { locales: ['zh-CN'] }).kind, 'private')
  const next = new NextURL(`https://audit.invalid${index}`, { nextConfig })
  assert.equal(next.pathname, '/index')
  assert.equal(
    classifyRoute(next.pathname, {
      normalizedByNext: true,
      isDataRequest: true
    }).kind,
    'private'
  )
})

test('Next data page requests do not become anonymous static file requests after normalization', () => {
  const options = { locales: ['zh-CN'] }
  for (const target of [
    '_next/static/12345678-1234-1234-1234-123456789abc',
    'js/custom.js',
    'favicon.ico'
  ]) {
    const raw = `/_next/data/build/zh-CN/${target}.json`
    const url = new NextURL(`https://www.seeyjys.eu.org${raw}`, {
      nextConfig: { i18n: { locales: ['zh-CN'], defaultLocale: 'zh-CN' } }
    })
    assert.equal(url.buildId, 'build')
    assert.equal(classifyRoute(raw, options).kind, 'private')
    assert.equal(
      classifyRoute(url.pathname, {
        ...options,
        normalizedByNext: true,
        isDataRequest: Boolean(url.buildId)
      }).kind,
      'private'
    )
  }
})

test('already-normalized NextURL paths never strip a second locale or base path', () => {
  const uuid = '12345678-1234-1234-1234-123456789abc'
  for (const [raw, nextConfig] of [
    [
      `/zh-CN/zh-CN/sign-in/${uuid}`,
      { i18n: { locales: ['zh-CN'], defaultLocale: 'zh-CN' } }
    ],
    [
      `/zh-CN/zh-CN/_next/static/${uuid}`,
      { i18n: { locales: ['zh-CN'], defaultLocale: 'zh-CN' } }
    ],
    [
      `/app/app/sign-in/${uuid}`,
      { basePath: '/app', i18n: { locales: ['zh-CN'], defaultLocale: 'zh-CN' } }
    ],
    [
      `/app/app/_next/static/${uuid}`,
      { basePath: '/app', i18n: { locales: ['zh-CN'], defaultLocale: 'zh-CN' } }
    ]
  ]) {
    const next = new NextURL(`https://audit.invalid${raw}`, { nextConfig })
    const options = {
      normalizedByNext: true,
      locales: ['zh-CN'],
      basePath: '/app',
      isDataRequest: typeof next.buildId === 'string'
    }
    assert.equal(normalizePathname(next.pathname, options), next.pathname)
    assert.equal(classifyRoute(next.pathname, options).kind, 'private', raw)
    assert.equal(
      getRouteMatcher(getRouteRegex('/sign-in/[[...index]]'))(next.pathname),
      false
    )
    assert.ok(
      getRouteMatcher(getRouteRegex('/[prefix]/[slug]/[...suffix]'))(
        next.pathname
      )
    )
  }
})

test('already-normalized NextURL paths never strip a nested data prefix', () => {
  const raw =
    '/_next/data/outer/zh-CN/_next/data/inner/zh-CN/sign-in/12345678-1234-1234-1234-123456789abc.json.json'
  const next = new NextURL(`https://audit.invalid${raw}`, {
    nextConfig: { i18n: { locales: ['zh-CN'], defaultLocale: 'zh-CN' } }
  })
  assert.equal(next.buildId, 'outer')
  assert.equal(
    next.pathname,
    '/_next/data/inner/zh-CN/sign-in/12345678-1234-1234-1234-123456789abc.json'
  )
  const options = {
    normalizedByNext: true,
    locales: ['zh-CN'],
    isDataRequest: true
  }
  assert.equal(normalizePathname(next.pathname, options), next.pathname)
  assert.equal(classifyRoute(next.pathname, options).kind, 'private')
})

test('normal NextURL locales, base paths and data routes retain their intended policy after exactly one normalization', () => {
  const nextConfig = {
    basePath: '/app',
    i18n: { locales: ['zh-CN', 'en'], defaultLocale: 'zh-CN' }
  }
  for (const [raw, expected] of [
    ['/app/zh-CN/sign-in', 'public'],
    ['/app/en/category/' + encodeURIComponent('学术研究'), 'public'],
    [nextDataHref('/', 'zh-CN', '/app'), 'public'],
    ['/app/_next/data/build/en/category/Physics.json', 'public'],
    ['/app/_next/data/build/en/article/paper.json', 'private'],
    ['/app/en/article/paper', 'private'],
    ['/app/en/js/custom.js', 'static']
  ]) {
    const next = new NextURL(`https://audit.invalid${raw}`, { nextConfig })
    const options = {
      normalizedByNext: true,
      isDataRequest: typeof next.buildId === 'string'
    }
    assert.equal(classifyRoute(next.pathname, options).kind, expected, raw)
  }
})

test('encoded public prefixes cannot reclassify a generic Next content route', () => {
  const uuid = '12345678-1234-1234-1234-123456789abc'
  for (const [encoded, fixedRoute] of [
    ['%73ign-in', '/sign-in/[[...index]]'],
    ['sign%2dup', '/sign-up/[[...index]]'],
    ['se%61rch', '/search/[keyword]'],
    ['categ%6fry', '/category/[category]'],
    ['%74ag', '/tag/[tag]']
  ]) {
    const pathname = `/${encoded}/${uuid}`
    assert.equal(getRouteMatcher(getRouteRegex(fixedRoute))(pathname), false)
    assert.ok(getRouteMatcher(getRouteRegex('/[prefix]/[slug]'))(pathname))
    assert.equal(classifyRoute(pathname).kind, 'private', pathname)
    assert.equal(
      classifyRoute(`/_next/data/build/zh-CN/${encoded}/${uuid}.json`, {
        locales: ['zh-CN']
      }).kind,
      'private'
    )
  }
  assert.equal(
    classifyRoute(`/%65n/sign-in/${uuid}`, { locales: ['en'] }).kind,
    'private'
  )
  assert.equal(
    classifyRoute(`/%61pp/sign-in/${uuid}`, { basePath: '/app' }).kind,
    'private'
  )
})

test('encoded category keywords remain public while fixed route names stay encoded', () => {
  const keyword = encodeURIComponent('学术研究')
  const pathname = `/category/${keyword}`
  const matched = getRouteMatcher(getRouteRegex('/category/[category]'))(
    pathname
  )
  assert.equal(matched.category, '学术研究')
  assert.equal(classifyRoute(pathname).kind, 'public')
  assert.equal(normalizePathname(pathname), pathname)
})

test('public asset encoding is exact and does not reinterpret literal percent filenames', () => {
  const policy = loadModule('lib/invitations/access-policy.js', {
    './public-assets.json': ['/images/学术 banner.png', '/images/%31.svg']
  })
  const unicodeAsset = '/images/' + encodeURIComponent('学术 banner.png')
  assert.equal(policy.classifyRoute(unicodeAsset).kind, 'static')
  assert.equal(policy.classifyRoute(unicodeAsset.toLowerCase()).kind, 'static')
  assert.equal(policy.classifyRoute('/images/%2531.svg').kind, 'static')
  assert.equal(policy.classifyRoute('/images/%31.svg').kind, 'private')
  assert.notEqual(policy.classifyRoute('/images/%252531.svg').kind, 'static')
})

test('real list/auth routes stay public and arbitrary prefix lookalikes stay protected', () => {
  for (const pathname of [
    '/',
    '/archive',
    '/category/学术/page/2',
    '/tag/linux',
    '/search/physics',
    '/page/2',
    '/sign-in/sso-callback',
    '/sign-up'
  ]) {
    assert.equal(classifyRoute(pathname).kind, 'public', pathname)
  }
  const uuid = '12345678-1234-1234-1234-123456789abc'
  for (const prefix of [
    'sign-in-untrusted',
    'sign-up-untrusted',
    'archive-anything',
    'auth-anything',
    'search-other',
    'page-anything',
    'images',
    'js'
  ]) {
    assert.equal(classifyRoute(`/${prefix}/${uuid}`).kind, 'private', prefix)
  }
  assert.equal(classifyRoute(`/archive/${uuid}`).kind, 'private')
})

test('only exact real assets bypass access, never arbitrary suffixes or secret files', () => {
  assert.equal(classifyRoute('/favicon.ico').kind, 'static')
  assert.equal(classifyRoute('/js/custom.js').kind, 'static')
  assert.equal(classifyRoute('/_next/static/chunks/app.js').kind, 'static')
  for (const pathname of [
    '/article.js',
    '/article.png',
    '/images/not-real.png',
    '/ldstore-cards-YJYS.txt',
    '/invites-secret.txt',
    '/_next/static-untrusted/page'
  ]) {
    assert.equal(classifyRoute(pathname).kind, 'private', pathname)
  }
})

test('Next data requests, i18n, base paths and pseudo-static rewrites share access policy', () => {
  const options = { locales: ['zh-CN', 'en'], basePath: '/app' }
  assert.equal(
    normalizePathname(nextDataHref('/', 'zh-CN', '/app'), options),
    '/'
  )
  assert.equal(
    classifyRoute('/app/_next/data/build/en/article/paper.json', options).kind,
    'private'
  )
  assert.equal(
    classifyRoute(
      '/app/_next/data/build/zh-CN/category/研究/page/2.json',
      options
    ).kind,
    'public'
  )
  assert.equal(classifyRoute('/article/paper.html').kind, 'private')
  assert.equal(classifyRoute('/sign-in-untrusted/paper.html').kind, 'private')
})

test('middleware matcher includes private HTML, data requests and apparent assets', () => {
  const matchers = getMiddlewareMatchers(
    [{ source: '/:path*', locale: false }],
    { i18n: { locales: ['zh-CN'], defaultLocale: 'zh-CN' } }
  )
  const regexes = matchers.map(matcher => new RegExp(matcher.regexp))
  for (const pathname of [
    '/article/paper',
    '/article.js',
    '/_next/data/build/zh-CN/article/paper.json',
    '/api/cache',
    '/js/custom.js'
  ]) {
    assert.ok(
      regexes.some(regex => regex.test(pathname)),
      pathname
    )
  }
})

test('only the invitation entry points are public APIs', () => {
  for (const pathname of [
    '/api/auth/verify-invite',
    '/api/auth/activate-user',
    '/api/subscribe'
  ]) {
    assert.equal(classifyRoute(pathname).kind, 'public-api')
  }
  for (const pathname of [
    '/api/cache',
    '/api/user',
    '/api/auth/verify-invite-extra',
    '/api/auth/admin',
    '/trpc/query'
  ]) {
    assert.equal(classifyRoute(pathname).kind, 'private-api')
  }
  assert.equal(classifyRoute('/auth').kind, 'gone')
  assert.equal(classifyRoute('/api/auth/callback/notion').kind, 'gone')
})

test('ambiguous encoded separators and malformed paths cannot become public routes', () => {
  for (const pathname of [
    '/sign-in%2Funtrusted',
    '/sign-in%252Funtrusted',
    '/%2e%2e/sign-in',
    '/sign-in\\untrusted',
    '/sign-in%00',
    '/sign-in%zz',
    '//sign-in'
  ]) {
    assert.equal(classifyRoute(pathname).kind, 'invalid', pathname)
  }
})

test('redirect destinations stay on this site and preserve legitimate queries', () => {
  assert.equal(
    safeRedirectPath('/article/paper?s=linux%20do#part'),
    '/article/paper?s=linux%20do#part'
  )
  for (const pathname of [
    'https://evil.invalid',
    '//evil.invalid',
    '/\\evil.invalid',
    '/%2f%2fevil.invalid',
    '/%252f%252fevil.invalid',
    '/\n/evil.invalid',
    'javascript:alert(1)'
  ]) {
    assert.equal(safeRedirectPath(pathname), '/', pathname)
  }
})
