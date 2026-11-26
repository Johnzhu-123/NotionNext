import { getAuth } from '@clerk/nextjs/server'
import {
  claimLegacyEntitlement,
  getUserAccess,
  redeemReservation,
  validateConfig
} from '@/lib/invitations/store'
import { getVerifiedLinuxDoExternalId } from '@/lib/invitations/legacy-identity'
import {
  handleError,
  limitRequest,
  requirePost,
  secureResponse,
  setReservationCookie,
  tokenFromRequest,
  tokenHash
} from '@/lib/invitations/http'

export const config = { api: { bodyParser: { sizeLimit: '1kb' } } }

export default async function handler(req, res) {
  secureResponse(res)
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ success: false, message: '请求方法不支持' })
  }
  if (!requirePost(req, res)) return
  try {
    validateConfig()
    const { userId } = getAuth(req)
    if (!userId)
      return res
        .status(401)
        .json({ success: false, message: '请先完成账户登录' })
    if (await getUserAccess(userId)) {
      setReservationCookie(res, '', true)
      return res.status(200).json({ success: true, active: true })
    }
    if (!(await limitRequest(req, res, userId))) return
    const externalId = await getVerifiedLinuxDoExternalId(userId)
    if (externalId && (await claimLegacyEntitlement(externalId, userId))) {
      setReservationCookie(res, '', true)
      return res.status(200).json({ success: true, active: true })
    }
    const token = tokenFromRequest(req)
    if (!token) {
      return res
        .status(403)
        .json({
          success: false,
          message: '此账户暂无访问权限，请使用原购买账户登录或验证注册码'
        })
    }
    await redeemReservation(tokenHash(token), userId)
    setReservationCookie(res, '', true)
    return res.status(200).json({ success: true, active: true })
  } catch (error) {
    return handleError(error, res)
  }
}
