import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server'
import type { NextFetchEvent, NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import {
  classifyRoute,
  safeRedirectPath
} from './lib/invitations/access-policy'
import {
  getUserAccess,
  isAdminUser,
  validateConfig
} from './lib/invitations/store'

export const config = {
  // Include data requests and apparent assets: only real public files are exempt.
  matcher: [{ source: '/:path*', locale: false }]
}

const isTenantAdminRoute = createRouteMatcher([
  '/admin/(.*)/memberships',
  '/admin/(.*)/domain'
])

function privateResponse(response: NextResponse) {
  response.headers.set('Cache-Control', 'private, no-store, max-age=0')
  response.headers.set('CDN-Cache-Control', 'no-store')
  response.headers.set('Vercel-CDN-Cache-Control', 'no-store')
  response.headers.set('Vary', 'Cookie, Authorization')
  return response
}

function unavailableResponse() {
  return privateResponse(
    NextResponse.json(
      { error: 'ACCESS_UNAVAILABLE', message: '准入验证暂不可用，请稍后重试' },
      { status: 503 }
    )
  )
}

function redirectToGate(req: NextRequest, gate: '/sign-in' | '/sign-up') {
  const destination = new URL(gate, req.url)
  destination.searchParams.set(
    'redirect_url',
    safeRedirectPath(req.nextUrl.pathname + req.nextUrl.search)
  )
  return privateResponse(NextResponse.redirect(destination))
}

function routeFor(req: NextRequest) {
  return classifyRoute(req.nextUrl.pathname, {
    // NextURL already removed one base path, data prefix and locale. Remaining
    // segments are the actual page path; stripping them again could expose a
    // generic Notion content route under a repeated public-looking prefix.
    normalizedByNext: true,
    // NextURL retains buildId after normalizing /_next/data/... into its page
    // path. A JSON page request must not acquire a static file exemption.
    isDataRequest:
      typeof req.nextUrl.buildId === 'string' ||
      req.headers.get('x-nextjs-data') === '1'
  })
}

const protectedMiddleware = clerkMiddleware(async (auth, req) => {
  const route = routeFor(req)
  if (route.kind === 'public' || route.kind === 'public-api')
    return NextResponse.next()

  const { userId } = auth()
  if (!userId) {
    if (route.kind === 'private-api') {
      return privateResponse(
        NextResponse.json(
          { error: 'UNAUTHENTICATED', message: '请先登录' },
          { status: 401 }
        )
      )
    }
    return redirectToGate(req, '/sign-in')
  }

  let access
  try {
    validateConfig()
    access = await getUserAccess(userId)
  } catch {
    // Missing/unreachable durable storage must never grant access.
    return unavailableResponse()
  }

  if (
    !access ||
    access.userId !== userId ||
    typeof access.kind !== 'string' ||
    !['invite', 'legacy', 'admin'].includes(access.kind)
  ) {
    if (route.kind === 'private-api') {
      return privateResponse(
        NextResponse.json(
          { error: 'INVITATION_REQUIRED', message: '请先完成注册码绑定' },
          { status: 403 }
        )
      )
    }
    return redirectToGate(req, '/sign-up')
  }

  if (route.pathname === '/api/cache' && !isAdminUser(userId)) {
    return privateResponse(
      NextResponse.json(
        { error: 'FORBIDDEN', message: '无权执行此操作' },
        { status: 403 }
      )
    )
  }

  if (isTenantAdminRoute(req)) {
    auth().protect(
      has =>
        has({ permission: 'org:sys_memberships:manage' }) ||
        has({ permission: 'org:sys_domains_manage' })
    )
  }
  return privateResponse(NextResponse.next())
})

export default function middleware(req: NextRequest, event: NextFetchEvent) {
  const route = routeFor(req)
  if (route.kind === 'invalid' || route.kind === 'disabled') {
    return privateResponse(new NextResponse('Not Found', { status: 404 }))
  }
  if (route.kind === 'gone') {
    return privateResponse(
      new NextResponse('This authorization endpoint is no longer available', {
        status: 410
      })
    )
  }
  if (route.kind === 'static') return NextResponse.next()

  if (
    !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ||
    !process.env.CLERK_SECRET_KEY
  ) {
    return route.kind === 'public' || route.kind === 'public-api'
      ? NextResponse.next()
      : unavailableResponse()
  }
  return protectedMiddleware(req, event)
}
