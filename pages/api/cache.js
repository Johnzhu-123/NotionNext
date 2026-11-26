import { getAuth } from '@clerk/nextjs/server'
import { cleanCache } from '@/lib/cache/local_file_cache'
import { isAdminUser } from '@/lib/invitations/store'

export default function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0')
  res.setHeader('CDN-Cache-Control', 'no-store')
  res.setHeader('Vercel-CDN-Cache-Control', 'no-store')
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' })
  }

  let userId
  try {
    userId = getAuth(req).userId
  } catch {
    return res.status(503).json({ error: 'AUTH_UNAVAILABLE' })
  }
  if (!userId) return res.status(401).json({ error: 'UNAUTHENTICATED' })
  if (!isAdminUser(userId)) return res.status(403).json({ error: 'FORBIDDEN' })

  // A cross-site form must not trigger an authenticated mutation.
  const origin = req.headers.origin
  const host = req.headers.host
  if (typeof origin !== 'string' || typeof host !== 'string') {
    return res.status(403).json({ error: 'INVALID_ORIGIN' })
  }
  try {
    const url = new URL(origin)
    if (
      url.origin !== origin ||
      url.host !== host ||
      !['http:', 'https:'].includes(url.protocol) ||
      (process.env.NODE_ENV === 'production' && url.protocol !== 'https:')
    ) {
      return res.status(403).json({ error: 'INVALID_ORIGIN' })
    }
  } catch {
    return res.status(403).json({ error: 'INVALID_ORIGIN' })
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    return res.status(403).json({ error: 'INVALID_ORIGIN' })
  }

  try {
    cleanCache()
    return res
      .status(200)
      .json({ status: 'success', message: 'Clean cache successful!' })
  } catch {
    return res
      .status(503)
      .json({ status: 'error', message: 'Clean cache failed!' })
  }
}
