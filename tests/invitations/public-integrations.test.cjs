const test = require('node:test')
const assert = require('node:assert/strict')
const loadModule = require('./load-module.cjs')
const {
  getRouteRegex
} = require('next/dist/shared/lib/router/utils/route-regex')
const {
  getRouteMatcher
} = require('next/dist/shared/lib/router/utils/route-matcher')

function article(overrides = {}) {
  return {
    id: 'post-public',
    slug: 'public-paper',
    type: 'Post',
    status: 'Published',
    title: 'Public title',
    summary: 'Public abstract',
    category: ['Research'],
    tags: ['Linux'],
    publishDay: '2026-11-26',
    lastEditedDate: '2026-11-26',
    content: 'FORBIDDEN_PAID_BODY',
    blockMap: { block: { text: 'FORBIDDEN_BLOCK_BODY' } },
    recordMap: { content: 'FORBIDDEN_RECORD_BODY' },
    toc: [{ text: 'FORBIDDEN_PAID_HEADING' }],
    CLERK_SECRET_KEY: 'FORBIDDEN_SERVER_SECRET',
    ...overrides
  }
}

function algoliaHarness({ configured = true, browser = false } = {}) {
  const stored = new Map([
    ['post-public', { objectID: 'post-public', content: 'FORBIDDEN_OLD_BODY' }],
    [
      'deleted-post',
      { objectID: 'deleted-post', content: 'FORBIDDEN_ORPHAN_BODY' }
    ]
  ])
  const calls = { initialized: 0, replaced: [], saved: [] }
  const index = {
    replaceAllObjects(records, options) {
      calls.replaced.push({ records, options })
      return {
        async wait() {
          stored.clear()
          for (const record of records) stored.set(record.objectID, record)
        }
      }
    },
    saveObject(record) {
      calls.saved.push(record)
      return {
        async wait() {
          stored.set(record.objectID, record)
        }
      }
    }
  }
  const loaded = loadModule(
    'lib/plugins/algolia.js',
    {
      '@/blog.config': configured
        ? {
            ALGOLIA_APP_ID: 'test-app',
            ALGOLIA_ADMIN_APP_KEY: 'test-admin',
            ALGOLIA_INDEX: 'test-index'
          }
        : {},
      algoliasearch() {
        calls.initialized++
        return {
          initIndex() {
            return index
          }
        }
      }
    },
    browser ? { window: {} } : {}
  )
  return { ...loaded, calls, stored }
}

test('public Algolia snapshot replaces old bodies and removed articles with only curated metadata', async () => {
  const fixture = algoliaHarness()
  const rows = [
    article(),
    article({ id: 'page-public', slug: 'about', type: 'Page' }),
    article({
      id: 'hidden',
      status: 'Invisible',
      slug: 'FORBIDDEN_HIDDEN_SLUG'
    }),
    article({ id: 'draft', status: 'Draft', slug: 'FORBIDDEN_DRAFT_SLUG' }),
    article({ id: 'notice', type: 'Notice', slug: 'FORBIDDEN_NOTICE_SLUG' }),
    article({ id: 'menu', type: 'Menu', slug: 'FORBIDDEN_MENU_SLUG' }),
    article({ id: 'locked', password: 'FORBIDDEN_LOCK_PASSWORD' })
  ]
  await fixture.checkDataFromAlgolia({ allPages: rows })
  assert.equal(fixture.calls.replaced.length, 1)
  assert.equal(fixture.calls.replaced[0].options.safe, true)
  assert.deepEqual([...fixture.stored.keys()].sort(), [
    'page-public',
    'post-public'
  ])
  const serialized = JSON.stringify([...fixture.stored.values()])
  assert.doesNotMatch(serialized, /FORBIDDEN_/)
  assert.match(serialized, /Public title|Public abstract/)
  for (const record of fixture.stored.values()) {
    assert.equal(record.content, undefined)
    assert.equal(record.blockMap, undefined)
    assert.equal(record.recordMap, undefined)
    assert.equal(record.toc, undefined)
  }
})

test('single article refresh fully replaces historical indexed body and refuses hidden/locked rows', async () => {
  const fixture = algoliaHarness()
  await fixture.uploadDataToAlgolia(article())
  assert.equal(fixture.calls.saved.length, 1)
  assert.doesNotMatch(
    JSON.stringify(fixture.stored.get('post-public')),
    /FORBIDDEN_/
  )
  for (const row of [
    article({ status: 'Invisible' }),
    article({ status: 'Draft' }),
    article({ type: 'Menu' }),
    article({ password: 'locked' })
  ])
    await fixture.uploadDataToAlgolia(row)
  assert.equal(fixture.calls.saved.length, 1)
})

test('indexed metadata rejects structured values that could carry body or credentials', async () => {
  const fixture = algoliaHarness()
  await fixture.uploadDataToAlgolia(
    article({
      title: { content: 'FORBIDDEN_STRUCTURED_TITLE' },
      summary: { body: 'FORBIDDEN_STRUCTURED_SUMMARY' },
      tags: ['Public tag', { secret: 'FORBIDDEN_STRUCTURED_TAG' }],
      category: [
        { content: 'FORBIDDEN_STRUCTURED_CATEGORY' },
        'Public category'
      ]
    })
  )
  const stored = fixture.stored.get('post-public')
  assert.doesNotMatch(JSON.stringify(stored), /FORBIDDEN_/)
  assert.equal(stored.title, undefined)
  assert.equal(stored.summary, undefined)
  assert.equal(stored.tags.join(','), 'Public tag')
  assert.equal(stored.category.join(','), 'Public category')
})

test('unconfigured deployments and browser imports never initialize administration or write an index', async () => {
  for (const options of [{ configured: false }, { browser: true }]) {
    const fixture = algoliaHarness(options)
    await fixture.uploadDataToAlgolia(article())
    await fixture.checkDataFromAlgolia({ allPages: [article()] })
    assert.equal(fixture.calls.initialized, 0)
    assert.equal(fixture.calls.saved.length, 0)
    assert.equal(fixture.calls.replaced.length, 0)
  }
})

test('article regeneration waits for metadata index replacement before completing', async () => {
  let release
  const pending = new Promise(resolve => {
    release = resolve
  })
  const loaded = loadModule('lib/utils/post.js', {
    '@/blog.config': { ALGOLIA_APP_ID: 'test-app' },
    '.': { isHttpLink: () => false },
    '@/lib/config': { siteConfig: () => null },
    '../plugins/algolia': { uploadDataToAlgolia: () => pending },
    '@/lib/db/notion/getPageContentText': { getPageContentText: () => '' },
    '../db/notion/getPageTableOfContents': { getPageTableOfContents: () => [] },
    '../plugins/wordCount': {
      countWords: () => ({ wordCount: 0, readTime: 0 })
    }
  })
  const props = { post: article({ blockMap: null }), allPages: [] }
  let completed = false
  const regeneration = loaded.processPostData(props).then(() => {
    completed = true
  })
  await Promise.resolve()
  assert.equal(completed, false)
  release()
  await regeneration
  assert.equal(completed, true)
  assert.equal(props.allPages, undefined)
})

function mixedPages() {
  return [
    article(),
    article({
      id: 'page',
      slug: 'public-page',
      type: 'Page',
      publishDay: 'invalid'
    }),
    article({ id: 'hidden', status: 'Invisible', slug: 'FORBIDDEN_HIDDEN' }),
    article({ id: 'draft', status: 'Draft', slug: 'FORBIDDEN_DRAFT' }),
    article({ id: 'notice', type: 'Notice', slug: 'FORBIDDEN_NOTICE' }),
    article({ id: 'menu', type: 'Menu', slug: 'FORBIDDEN_MENU' })
  ]
}

test('generated sitemap includes only published articles/pages, never bodies or hidden metadata', () => {
  const writes = new Map()
  const loaded = loadModule('lib/utils/sitemap.xml.js', {
    '@/blog.config': { LINK: 'https://site.invalid/' },
    fs: {
      writeFileSync(filename, contents) {
        writes.set(filename, contents)
      }
    },
    '../config': { siteConfig: (key, fallback) => fallback }
  })
  const pages = mixedPages()
  pages.push(article({ id: 'xml', slug: 'paper?tag=a&extra=<private>' }))
  loaded.generateSitemapXml({ allPages: pages, NOTION_CONFIG: {} })
  const xml = writes.get('./public/sitemap.xml')
  assert.doesNotMatch(xml, /FORBIDDEN_|<private>/)
  assert.match(xml, /https:\/\/site\.invalid\/public-paper/)
  assert.match(xml, /https:\/\/site\.invalid\/public-page/)
  assert.match(xml, /tag=a&amp;extra=&lt;private&gt;/)
  assert.equal((xml.match(/<url>/g) || []).length, 7)
})

test('server sitemap uses canonical publication state and does not reveal private fields or invalid locale text', async () => {
  let fields
  const loaded = loadModule('pages/sitemap.xml.js', {
    '@/blog.config': {
      NOTION_PAGE_ID: 'database',
      NOTION_PROPERTY_NAME: { status_publish: '已发布' }
    },
    '@/lib/config': { siteConfig: (key, fallback) => fallback },
    '@/lib/db/SiteDataApi': {
      async fetchGlobalAllData() {
        return {
          allPages: mixedPages(),
          siteInfo: { link: 'https://site.invalid/' },
          NOTION_CONFIG: {}
        }
      }
    },
    '@/lib/utils/pageId': {
      extractLangId: value => value,
      extractLangPrefix: () => undefined
    },
    'next-sitemap': {
      getServerSideSitemap(ctx, value) {
        fields = value
        return { props: {} }
      }
    }
  })
  const result = await loaded.getServerSideProps({ res: { setHeader() {} } })
  assert.equal(fields.length, 7)
  assert.doesNotMatch(JSON.stringify(fields), /FORBIDDEN_|undefined/)
  assert.ok(
    fields.some(field => field.loc === 'https://site.invalid/public-paper')
  )
  assert.ok(
    fields.some(field => field.loc === 'https://site.invalid/public-page')
  )
  assert.equal(JSON.stringify(result.props), '{}')
})

test('missing manifest and redirect files cannot exempt their generic article routes from access control', () => {
  const policy = loadModule('lib/invitations/access-policy.js', {
    './public-assets.json': ['/favicon.ico']
  })
  const articleRoute = getRouteMatcher(getRouteRegex('/[prefix]'))
  for (const pathname of ['/manifest.json', '/redirect.json']) {
    assert.ok(articleRoute(pathname))
    assert.equal(policy.classifyRoute(pathname).kind, 'private')
    assert.equal(policy.classifyRoute(pathname + '.html').kind, 'private')
    assert.equal(
      policy.classifyRoute('/_next/data/build/zh-CN' + pathname + '.json', {
        locales: ['zh-CN']
      }).kind,
      'private'
    )
  }
  const realFiles = loadModule('lib/invitations/access-policy.js', {
    './public-assets.json': ['/manifest.json', '/redirect.json']
  })
  assert.equal(realFiles.classifyRoute('/manifest.json').kind, 'static')
  assert.equal(realFiles.classifyRoute('/redirect.json').kind, 'static')
  assert.equal(
    realFiles.classifyRoute('/manifest.json', { isDataRequest: true }).kind,
    'private'
  )
})
