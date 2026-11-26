const publicAssets = require('./public-assets.json')

const publicAssetPaths = new Set(
  publicAssets.flatMap(asset => {
    const encoded = asset.split('/').map(encodeURIComponent).join('/')
    // A literal percent in a filename must itself be encoded; treating it as
    // a URL escape would whitelist a different resource after Next decodes it.
    return /[%?#]/.test(asset) ? [encoded] : [asset, encoded]
  })
)
const publicApiPaths = new Set([
  '/api/auth/verify-invite',
  '/api/auth/activate-user',
  '/api/subscribe'
])

function isPublicAssetPath(pathname) {
  // Percent-escape case is URI-equivalent. Normalize it only for the exact
  // asset lookup, never to change the page name or decode a path segment.
  const candidate = pathname.replace(/%[a-f0-9]{2}/gi, escape =>
    escape.toUpperCase()
  )
  return publicAssetPaths.has(candidate)
}

/** Normalize data/locale paths without treating encoded separators as routes. */
function normalizePathname(
  pathname,
  { locales = [], basePath = '', normalizedByNext = false } = {}
) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null
  let normalized = pathname.split(/[?#]/, 1)[0]
  if (!normalized || normalized.startsWith('//')) return null
  if (/[\\\u0000-\u001f\u007f]/.test(normalized)) return null
  if (/%(?:2f|5c|3f|23)/i.test(normalized)) return null
  let decoded
  try {
    decoded = decodeURIComponent(normalized)
  } catch {
    return null
  }
  if (/[\\\u0000-\u001f\u007f]/.test(decoded)) return null
  if (/%(?:2f|5c|3f|23|25)/i.test(decoded)) return null
  if (decoded.split('/').some(segment => segment === '.' || segment === '..'))
    return null
  if (decoded.includes('//')) return null
  // Next matches fixed page names against the encoded pathname, then decodes
  // dynamic parameters. Preserve that pathname for route classification.
  if (!normalizedByNext) {
    if (
      basePath &&
      (normalized === basePath || normalized.startsWith(`${basePath}/`))
    ) {
      normalized = normalized.slice(basePath.length) || '/'
    }
    const dataRoute = normalized.match(/^\/_next\/data\/[^/]+\/(.+)\.json$/)
    if (dataRoute) {
      // /index.json is the unlocalized homepage asset. /<locale>/index.json
      // names the actual /index page; never turn that page into a public home.
      normalized = dataRoute[1] === 'index' ? '/' : `/${dataRoute[1]}`
    }
    const firstSegment = normalized.split('/')[1]
    if (locales.includes(firstSegment))
      normalized = normalized.slice(firstSegment.length + 1) || '/'
  }
  return normalized.length > 1 ? normalized.replace(/\/$/, '') : normalized
}

function classifyRoute(pathname, options) {
  const isDataRequest =
    options?.isDataRequest === true ||
    (options?.normalizedByNext !== true &&
      typeof pathname === 'string' &&
      pathname.includes('/_next/data/'))
  let normalized = normalizePathname(pathname, options)
  if (normalized === null) return { kind: 'invalid', pathname: '/' }
  // Real public HTML files are served directly; other .html URLs use the
  // pseudo-static page rewrite declared in next.config.js.
  if (!isPublicAssetPath(normalized) && normalized.endsWith('.html')) {
    normalized = normalized.slice(0, -5) || '/'
  }
  if (normalized === '/auth' || normalized === '/api/auth/callback/notion') {
    return { kind: 'gone', pathname: normalized }
  }
  if (/^\/(?:feed|rss)(?:\/|$)/.test(normalized) || normalized === '/rss.xml') {
    return { kind: 'disabled', pathname: normalized }
  }
  if (
    !isDataRequest &&
    (isPublicAssetPath(normalized) ||
      normalized.startsWith('/_next/static/') ||
      normalized === '/_next/image' ||
      ['/robots.txt', '/sitemap.xml'].includes(normalized))
  )
    return { kind: 'static', pathname: normalized }
  if (publicApiPaths.has(normalized))
    return { kind: 'public-api', pathname: normalized }
  if (/^\/(?:api|trpc)(?:\/|$)/.test(normalized))
    return { kind: 'private-api', pathname: normalized }
  if (
    [
      '/',
      '/archive',
      '/category',
      '/tag',
      '/search',
      '/404',
      '/500',
      '/auth/result'
    ].includes(normalized) ||
    /^\/sign-(?:in|up)(?:\/.*)?$/.test(normalized) ||
    /^\/page\/[1-9]\d*$/.test(normalized) ||
    /^\/(?:category|tag|search)\/[^/]+(?:\/page\/[1-9]\d*)?$/.test(normalized)
  )
    return { kind: 'public', pathname: normalized }
  return { kind: 'private', pathname: normalized }
}

/** Only return a relative destination on this site, including its query. */
function safeRedirectPath(value, fallback = '/') {
  if (typeof value !== 'string' || value.length > 2048) return fallback
  if (!value.startsWith('/') || value.startsWith('//')) return fallback
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return fallback
  try {
    const destination = new URL(value, 'https://redirect.invalid')
    if (destination.origin !== 'https://redirect.invalid') return fallback
    if (normalizePathname(destination.pathname) === null) return fallback
    return destination.pathname + destination.search + destination.hash
  } catch {
    return fallback
  }
}

module.exports = { normalizePathname, classifyRoute, safeRedirectPath }
