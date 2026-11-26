import type { NextApiRequest, NextApiResponse } from 'next'

/** The unused legacy callback exposed OAuth tokens in URLs and logs. */
export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0')
  return res.status(410).json({
    error: 'NOTION_OAUTH_DISABLED',
    message: '此授权入口已停用，请通过本站登录页面登录'
  })
}
