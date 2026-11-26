import { getAuth } from '@clerk/nextjs/server'
import type { NextApiRequest, NextApiResponse } from 'next'
import { getUserAccess } from '@/lib/invitations/store'

/**
 * Clerk 身份测试
 * @param req
 * @param res
 * @returns
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0')
  res.setHeader('CDN-Cache-Control', 'no-store')
  res.setHeader('Vercel-CDN-Cache-Control', 'no-store')
  try {
    const { userId } = getAuth(req)

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }
    if (!(await getUserAccess(userId))) {
      return res.status(403).json({ error: 'INVITATION_REQUIRED' })
    }

    // Retrieve data from your database
    res.status(200).json({ userId })
  } catch (error) {
    res.status(503).json({ error: 'ACCESS_UNAVAILABLE' })
  }
}
