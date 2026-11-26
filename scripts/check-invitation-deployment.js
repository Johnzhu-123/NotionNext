const { checkStoreHealth } = require('../lib/invitations/store')
const { validateOfficialConfiguration } = require('../lib/db/notion/OfficialNotionAPI.cjs')

async function checkDeployment() {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('TLS_VERIFICATION_REQUIRED')
  }
  const publicKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || ''
  const privateKey = process.env.CLERK_SECRET_KEY || ''
  const keyMode =
    process.env.VERCEL_ENV === 'production' ? 'live' : '(?:live|test)'
  if (
    !new RegExp(`^pk_${keyMode}_`).test(publicKey) ||
    !new RegExp(`^sk_${keyMode}_`).test(privateKey)
  ) {
    throw new Error('CLERK_CONFIGURATION_REQUIRED')
  }
  const notionBackend = process.env.NOTION_SOURCE_BACKEND || 'unofficial'
  if (!['official', 'unofficial'].includes(notionBackend)) {
    throw new Error('NOTION_SOURCE_BACKEND_INVALID')
  }
  if (process.env.VERCEL_ENV === 'production') {
    if (notionBackend === 'official') {
      validateOfficialConfiguration({
        token: process.env.NOTION_API_TOKEN,
        rootPageIds: process.env.NOTION_PAGE_ID,
        dataSourceId: process.env.NOTION_DATA_SOURCE_ID,
        apiVersion: process.env.NOTION_API_VERSION,
        viewIndex: process.env.NEXT_PUBLIC_NOTION_INDEX
      })
    } else if (!process.env.NOTION_TOKEN_V2?.trim()) {
      throw new Error('PRIVATE_NOTION_CREDENTIAL_REQUIRED')
    }
  }
  const health = await checkStoreHealth()
  // A valid backend secret must point at a working Clerk instance. This reads
  // no code and creates no account or invitation.
  const response = await fetch('https://api.clerk.com/v1/users?limit=1', {
    headers: { Authorization: `Bearer ${privateKey}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(8000)
  })
  if (!response.ok) throw new Error('CLERK_CONFIGURATION_INVALID')
  const users = await response.json()
  if (!Array.isArray(users)) throw new Error('CLERK_CONFIGURATION_INVALID')
  return health
}

async function main() {
  if (process.argv.includes('--reject-static-export')) {
    throw Object.assign(new Error('Static export is disabled'), {
      code: 'STATIC_EXPORT_DISABLED'
    })
  }
  if (
    process.argv.includes('--production-build') &&
    process.env.VERCEL_ENV !== 'production'
  ) {
    console.log(
      'Invitation production preflight deferred for local/preview build'
    )
    return
  }
  console.log(JSON.stringify({ ready: true, ...(await checkDeployment()) }))
}

if (require.main === module) {
  main().catch(error => {
    console.error(
      'Invitation deployment preflight failed:',
      error.code || 'CONFIGURATION_OR_BACKEND_ERROR'
    )
    process.exitCode = 1
  })
}

module.exports = { checkDeployment }
