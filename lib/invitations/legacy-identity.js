import { clerkClient } from '@clerk/nextjs/server'
import { InvitationStoreError, isLegacyExternalId } from './store'

// Server-only: do not import this Clerk BAPI helper into middleware or clients.
export async function getVerifiedLinuxDoExternalId(userId) {
  if (
    typeof userId !== 'string' ||
    !/^user_[A-Za-z0-9_-]{1,128}$/.test(userId)
  ) {
    return null
  }
  try {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error()
    const user = await clerkClient.users.getUser(userId)
    if (user?.id !== userId || !Array.isArray(user.externalAccounts)) {
      throw new Error()
    }
    const accounts = user.externalAccounts.filter(
      account =>
        account?.provider === 'oauth_custom_linux_do' &&
        account.verification?.status === 'verified'
    )
    if (accounts.length !== 1) return null
    // Clerk v5 maps BAPI external_accounts[].provider_user_id to the external
    // account's externalId. User.externalId and editable metadata are unrelated.
    const externalId = accounts[0].externalId
    return isLegacyExternalId(externalId) ? externalId : null
  } catch {
    // Clerk errors can include tokens, request URLs and provider user details.
    throw new InvitationStoreError('INVITATION_IDENTITY_UNAVAILABLE')
  }
}
