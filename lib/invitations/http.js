const { createHash, randomBytes } = require('node:crypto')
const { RESERVATION_SECONDS, checkRateLimit } = require('./store')

function secureResponse(res) {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0')
  res.setHeader('Vercel-CDN-Cache-Control', 'no-store')
  res.setHeader('CDN-Cache-Control', 'no-store')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'same-origin')
}

function cookieName() {
  return process.env.NODE_ENV === 'production'
    ? '__Host-notion_invite_reservation'
    : 'notion_invite_reservation'
}

function tokenFromRequest(req) {
  const value = req.cookies?.[cookieName()]
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
    ? value
    : null
}

function tokenHash(token) {
  return createHash('sha256').update(`reservation:${token}`).digest('hex')
}

function newToken() {
  return randomBytes(32).toString('base64url')
}

function appendCookie(res, value) {
  const current = res.getHeader('Set-Cookie')
  res.setHeader('Set-Cookie', [
    ...(Array.isArray(current) ? current : current ? [current] : []),
    value
  ])
}

function setReservationCookie(res, token, clear = false) {
  const options = [
    `${cookieName()}=${clear ? '' : token}`,
    'Path=/',
    `Max-Age=${clear ? 0 : RESERVATION_SECONDS}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(process.env.NODE_ENV === 'production' ? ['Secure'] : [])
  ]
  appendCookie(res, options.join('; '))
  appendCookie(
    res,
    [
      'notion_invite_verified=',
      'Path=/',
      'Max-Age=0',
      'HttpOnly',
      'SameSite=Lax',
      ...(process.env.NODE_ENV === 'production' ? ['Secure'] : [])
    ].join('; ')
  )
}

function sameOrigin(req) {
  const raw = req.headers?.origin
  if (typeof raw !== 'string' || raw === 'null') return false
  let origin
  try {
    const url = new URL(raw)
    if (url.origin !== raw || !['https:', 'http:'].includes(url.protocol))
      return false
    origin = url.origin
  } catch {
    return false
  }
  const allowed = new Set([
    'https://www.seeyjys.eu.org',
    'https://seeyjys.eu.org',
    ...(process.env.INVITATION_ALLOWED_ORIGINS || '')
      .split(',')
      .map(value => value.trim()),
    ...(process.env.VERCEL_URL ? [`https://${process.env.VERCEL_URL}`] : [])
  ])
  if (process.env.NODE_ENV !== 'production') {
    allowed.add('http://localhost:3000')
    allowed.add('http://127.0.0.1:3000')
  }
  return allowed.has(origin)
}

function requirePost(req, res) {
  if (!sameOrigin(req)) {
    res
      .status(403)
      .json({ success: false, message: '请求来源无效，请从本站页面操作' })
    return false
  }
  if (
    typeof req.headers?.['content-type'] !== 'string' ||
    !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'])
  ) {
    res.status(415).json({ success: false, message: '请求格式无效' })
    return false
  }
  return true
}

async function limitRequest(req, res, userId) {
  const forwarded =
    req.headers?.['x-vercel-forwarded-for'] || req.headers?.['x-forwarded-for']
  const ip =
    process.env.VERCEL === '1'
      ? (typeof forwarded === 'string'
          ? forwarded.split(',')[0].trim()
          : null) ||
        req.socket?.remoteAddress ||
        'unknown'
      : req.socket?.remoteAddress || 'unknown'
  const identity = userId || String(ip).slice(0, 100)
  for (const [label, count, window] of [
    [`client:${identity}`, 20, 600],
    ['global:invitation-requests', 1000, 60]
  ]) {
    const hash = createHash('sha256').update(label).digest('hex')
    const result = await checkRateLimit(hash, count, window)
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfter))
      res
        .status(429)
        .json({ success: false, message: '操作过于频繁，请稍后重试' })
      return false
    }
  }
  return true
}

function handleError(error, res) {
  if (
    ['INVITATION_UNAVAILABLE', 'INVITATION_INVALID_CODE'].includes(error?.code)
  ) {
    return res.status(400).json({
      success: false,
      verified: false,
      message: '注册码无效、已使用或正在另一处注册，请核对或稍后重试'
    })
  }
  console.error('Invitation service unavailable', error?.code || 'UNEXPECTED')
  res.setHeader('Retry-After', '30')
  return res.status(503).json({
    success: false,
    verified: false,
    message: '注册服务暂时不可用，请稍后重试；已有的成功结果可恢复'
  })
}

module.exports = {
  secureResponse,
  tokenFromRequest,
  tokenHash,
  newToken,
  setReservationCookie,
  sameOrigin,
  requirePost,
  limitRequest,
  handleError
}
