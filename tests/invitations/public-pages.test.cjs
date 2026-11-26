const test = require('node:test')
const assert = require('node:assert/strict')
const loadModule = require('./load-module.cjs')
const publicProps = require('../../lib/invitations/public-props')

const pageFiles = [
  'pages/index.js',
  'pages/page/[page].js',
  'pages/archive/index.js',
  'pages/category/index.js',
  'pages/category/[category]/index.js',
  'pages/category/[category]/page/[page].js',
  'pages/tag/index.js',
  'pages/tag/[tag]/index.js',
  'pages/tag/[tag]/page/[page].js',
  'pages/search/index.js',
  'pages/search/[keyword]/index.js',
  'pages/search/[keyword]/page/[page].js',
  'pages/sign-in/[[...index]].js',
  'pages/sign-up/[[...index]].js',
  'pages/404.js'
]

function siteData() {
  const post = {
    id: 'post-1',
    slug: 'paper',
    type: 'Post',
    status: 'Published',
    title: 'Linux research',
    summary: 'Public abstract',
    tags: ['Linux'],
    category: ['Physics'],
    publishDate: 1795600000000,
    blockMap: { block: { value: { content: ['FORBIDDEN_PAID_BODY'] } } },
    results: ['FORBIDDEN_SEARCH_RESULT']
  }
  return {
    allPages: [post],
    latestPosts: [post],
    allNavPages: [post],
    tagOptions: [],
    categoryOptions: [],
    NOTION_CONFIG: {
      THEME: 'heo',
      POST_LIST_PREVIEW: true,
      INVITATION_SECRET: 'FORBIDDEN_CONFIG_SECRET',
      INLINE_CONFIG: { OAUTH_CLIENT_SECRET: 'FORBIDDEN_OAUTH_SECRET' }
    },
    notice: {
      type: 'Notice',
      status: 'Published',
      blockMap: { block: { text: 'PUBLIC_NOTICE' } }
    }
  }
}

for (const filename of pageFiles) {
  test(`${filename} never serializes paid data or secret config into public props`, async () => {
    const loaded = loadModule(
      filename,
      {
        '@/blog.config': {
          THEME: 'heo',
          LANG: 'zh-CN',
          NEXT_REVALIDATE_SECOND: 60
        },
        '@/lib/config': {
          siteConfig(key, fallback) {
            return key === 'POST_LIST_STYLE'
              ? 'page'
              : key === 'POST_LIST_PREVIEW'
                ? true
                : fallback
          }
        },
        '@/lib/db/SiteDataApi': {
          async fetchGlobalAllData() {
            return siteData()
          }
        },
        '@/lib/invitations/public-props': publicProps,
        '@/lib/utils/robots.txt': { generateRobotsTxt() {} },
        '@/lib/utils/sitemap.xml': { generateSitemapXml() {} },
        '@/lib/utils/redirect': { generateRedirectJson() {} },
        '@/lib/plugins/algolia': { checkDataFromAlgolia() {} },
        '@/lib/utils': { isBrowser: false },
        '@/lib/utils/formatDate': {
          formatDateFmt() {
            return '2026-11'
          }
        },
        '@/themes/theme': {
          DynamicLayout() {
            return null
          }
        },
        'next/router': {
          useRouter() {
            return { query: {} }
          }
        }
      },
      { process: { env: {} } }
    )
    const response = await loaded.getStaticProps({
      locale: 'zh-CN',
      params: { category: 'Physics', tag: 'Linux', page: '2', keyword: 'Linux' }
    })
    const serialized = JSON.stringify(response.props)
    assert.doesNotMatch(serialized, /FORBIDDEN_/)
    assert.equal(response.props.allPages, undefined)
    assert.match(serialized, /PUBLIC_NOTICE/)
  })
}

test('legacy OAuth endpoints do not exchange or reflect tokens in server props/results', async () => {
  const page = loadModule('pages/auth/index.js', { 'next/link': () => null })
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(key, value) {
      this.headers[key] = value
    }
  }
  const response = await page.getServerSideProps({
    res,
    query: { code: 'FORBIDDEN_OAUTH_TOKEN' }
  })
  assert.equal(res.statusCode, 410)
  assert.equal(JSON.stringify(response.props), '{}')
  const resultPage = loadModule('pages/auth/result.js', {
    'next/link': () => null
  })
  assert.equal(JSON.stringify(resultPage.getStaticProps().props), '{}')
  const api = loadModule('pages/api/auth/callback/notion.ts')
  const apiResponse = {
    setHeader() {},
    status(code) {
      this.statusCode = code
      return this
    },
    json(body) {
      this.body = body
      return this
    }
  }
  api.default({ query: { code: 'FORBIDDEN_OAUTH_TOKEN' } }, apiResponse)
  assert.equal(apiResponse.statusCode, 410)
  assert.doesNotMatch(JSON.stringify(apiResponse.body), /FORBIDDEN_/)
})
