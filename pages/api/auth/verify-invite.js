import { getAuth } from '@clerk/nextjs/server'
import { hashInviteCode, normalizeInviteCode } from '@/lib/invitation'
import {
  getReservation,
  getUserAccess,
  redeemReservation,
  reserveInvite,
  validateConfig
} from '@/lib/invitations/store'
import {
  handleError,
  limitRequest,
  newToken,
  requirePost,
  secureResponse,
  setReservationCookie,
  tokenFromRequest,
  tokenHash
} from '@/lib/invitations/http'

export const config = { api: { bodyParser: { sizeLimit: '1kb' } } }

/** Verifying reserves a code; authenticated completion permanently redeems it. */
export default async function handler(req, res) {
  secureResponse(res)
  if (!['GET', 'POST'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST')
    return res.status(405).json({ success: false, message: '请求方法不支持' })
  }
  if (req.method === 'POST' && !requirePost(req, res)) return
  let pendingToken = null
  try {
    validateConfig()
    if (
      !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ||
      !process.env.CLERK_SECRET_KEY
    ) {
      throw new Error('CLERK_UNCONFIGURED')
    }
    const { userId } = getAuth(req)
    if (!(await limitRequest(req, res, userId))) return
    const access = userId ? await getUserAccess(userId) : null
    if (access) {
      if (req.method === 'POST') setReservationCookie(res, '', true)
      return res
        .status(200)
        .json({ success: true, verified: true, active: true })
    }

    const existingToken = tokenFromRequest(req)
    if (req.method === 'GET') {
      const reservation = existingToken
        ? await getReservation(tokenHash(existingToken))
        : null
      return res.status(200).json({
        verified: Boolean(reservation),
        active: false,
        ...(reservation ? { expiresAt: reservation.expiresAt } : {})
      })
    }

    const code = normalizeInviteCode(req.body?.code)
    if (!code) {
      return res.status(400).json({
        success: false,
        verified: false,
        message: '注册码格式错误，请核对输入'
      })
    }
    // Old 4+4 codes have ~20 bits of unknown entropy: their signing key was
    // public. Do not restore these weak codes as public bearer grants.
    if (code.split('-').length !== 5) {
      return res.status(400).json({
        success: false,
        verified: false,
        legacyCode: true,
        message:
          '旧版注册码已停止核销，请联系卖家凭原订单更换新码；已授权账户可直接登录'
      })
    }
    const codeHash = hashInviteCode(code)
    const currentReservation = existingToken
      ? await getReservation(tokenHash(existingToken))
      : null
    if (currentReservation && currentReservation.codeHash !== codeHash) {
      return res.status(409).json({
        success: false,
        verified: false,
        message: '当前浏览器已验证另一枚注册码，请先完成该次注册'
      })
    }
    const token = currentReservation ? existingToken : newToken()
    const digest = tokenHash(token)
    pendingToken = token
    const reservation =
      currentReservation || (await reserveInvite(codeHash, digest))
    if (userId) {
      await redeemReservation(digest, userId)
      setReservationCookie(res, '', true)
      return res
        .status(200)
        .json({ success: true, verified: true, active: true })
    }
    setReservationCookie(res, token)
    return res.status(200).json({
      success: true,
      verified: true,
      active: false,
      expiresAt: reservation.expiresAt,
      message: '注册码验证通过，请继续注册'
    })
  } catch (error) {
    // A known rejection must not overwrite a concurrent successful cookie.
    // An unknown commit result still needs its nonce so the browser can retry.
    if (
      pendingToken &&
      !['INVITATION_UNAVAILABLE', 'INVITATION_INVALID_CODE'].includes(
        error?.code
      )
    ) {
      setReservationCookie(res, pendingToken)
    }
    return handleError(error, res)
  }
}
