const { test } = require('node:test')
const assert = require('node:assert/strict')
const loadModule = require('./load-module.cjs')
const publicProps = require('../../lib/invitations/public-props')
const pageId = require('../../lib/utils/pageId')

const lockHash = '0123456789abcdef0123456789abcdef'
const curatedPages = [
  {
    id: 'abcdefab-cdef-4abc-8def-abcdefabcdef',
    slug: 'research-paper',
    type: 'Post',
    status: 'Published'
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    slug: 'private-notes',
    type: 'Post',
    status: 'Invisible'
  },
  {
    id: '33333333-3333-4333-8333-333333333333',
    slug: 'about-members',
    type: 'Page',
    status: 'Published'
  },
  {
    id: '44444444-4444-4444-8444-444444444444',
    slug: 'internal/methods',
    type: 'Page',
    status: 'Invisible'
  }
]

function siteData(pages) {
  return {
    allPages: structuredClone(pages),
    latestPosts: [],
    allNavPages: [],
    categoryOptions: [],
    tagOptions: [],
    notice: null,
    NOTION_TOKEN_V2: 'FORBIDDEN_TOPLEVEL_NOTION_TOKEN',
    DATABASE_PASSWORD: 'FORBIDDEN_TOPLEVEL_DATABASE_PASSWORD',
    NOTION_CONFIG: {
      TITLE: 'Curated private library',
      PASSWORD: lockHash,
      NOTION_TOKEN_V2: 'FORBIDDEN_NOTION_TOKEN',
      REDIS_URL: 'FORBIDDEN_REDIS_URL',
      CLERK_SECRET_KEY: 'FORBIDDEN_CLERK_SECRET',
      INVITATION_D1_API_TOKEN: 'FORBIDDEN_D1_TOKEN',
      INLINE_CONFIG: {
        TITLE: 'Public label',
        PRIVATE_KEY: 'FORBIDDEN_INLINE_PRIVATE_KEY',
        PASSWORD: lockHash
      }
    }
  }
}

function resolver(pages) {
  const cachedData = siteData(pages)
  const blockReads = []
  const fallbackReads = []
  const processed = []
  const fetchNotionPageBlocks = async id => {
    blockReads.push(id)
    return {
      block: {
        [id]: {
          value: {
            id,
            type: 'page',
            content: ['CURATED_BODY'],
            TOKEN: 'FORBIDDEN_BLOCK_TOKEN'
          }
        }
      }
    }
  }
  const postBlocks = {
    fetchNotionPageBlocks,
    fetchInBatches: async () => {
      throw new Error('unexpected global Notion fetch')
    },
    formatNotionBlock: blocks => blocks
  }
  const loaded = loadModule(
    'lib/db/SiteDataApi.js',
    {
      '@/blog.config': {
        NOTION_PAGE_ID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        BUNDLE_ANALYZER: false,
        LINK: 'https://library-fixture.invalid'
      },
      '@/lib/invitations/public-props': publicProps,
      '../cache/cache_manager': {
        getOrSetDataWithCache: async () => structuredClone(cachedData)
      },
      '@/lib/db/notion/getAllCategories': { getAllCategories: () => [] },
      '@/lib/db/notion/getAllPageIds': () => [],
      '@/lib/db/notion/getAllTags': { getAllTags: () => [] },
      '@/lib/db/notion/getNotionConfig': {
        getConfigMapFromConfigPage: async () => ({})
      },
      '@/lib/db/notion/getPageProperties': { adjustPageProperties() {} },
      '@/lib/db/notion/getPostBlocks': postBlocks,
      '@/lib/db/notion/mapImage': {
        compressImage: value => value,
        mapImgUrl: value => value
      },
      '@/lib/utils': { deepClone: value => structuredClone(value) },
      'notion-utils': { idToUuid: value => value },
      '../config': { siteConfig: (key, fallback) => fallback },
      '../utils/pageId': pageId,
      './notion/normalizeUtil': {},
      '../utils/post': {
        processPostData: async props => {
          processed.push(props.post.id)
        }
      },
      '../utils/notion.util': { adapterNotionBlockMap: value => value },
      './notion/getAllTags': { getAllTags: () => [] },
      './notion/getNotionPost': {
        fetchPageFromNotion: async id => {
          fallbackReads.push(id)
          throw new Error('unlisted Notion fallback must never execute')
        }
      },
      './notion/getPostBlocks': postBlocks
    },
    {
      console: { log() {}, warn() {}, error() {} },
      process: { env: {} }
    }
  )
  return {
    resolve: loaded.resolvePostProps,
    cachedData,
    blockReads,
    fallbackReads,
    processed
  }
}

function assertNoCredentials(props) {
  assert.doesNotMatch(JSON.stringify(props), /FORBIDDEN_/)
  assert.equal(props.NOTION_TOKEN_V2, undefined)
  assert.equal(props.DATABASE_PASSWORD, undefined)
  assert.equal(props.NOTION_CONFIG.PASSWORD, undefined)
  assert.equal(props.NOTION_CONFIG.INLINE_CONFIG.PASSWORD, undefined)
}

test('unlisted UUIDs and slugs return no post and never read arbitrary Notion content', async () => {
  const fixture = resolver(curatedPages)
  const unknown = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  for (const options of [
    { slug: 'unknown-post' },
    { slug: unknown },
    { slug: unknown.replaceAll('-', '') },
    { prefix: 'article', slug: unknown },
    { prefix: 'article', slug: 'unlisted', suffix: [unknown] }
  ]) {
    const props = await fixture.resolve(options)
    assert.equal(props.post, null)
    assert.equal(props.allPages, undefined)
    assertNoCredentials(props)
  }
  assert.deepEqual(fixture.blockReads, [])
  assert.deepEqual(fixture.fallbackReads, [])
  assert.deepEqual(fixture.processed, [])
  assert.equal(fixture.cachedData.allPages.length, curatedPages.length)
})

test('Draft articles and published nonarticle rows cannot be read through slug or UUID aliases', async () => {
  const denied = [
    {
      id: '55555555-5555-4555-8555-555555555555',
      slug: 'draft-post',
      type: 'Post',
      status: 'Draft'
    },
    {
      id: '66666666-6666-4666-8666-666666666666',
      slug: 'draft-page',
      type: 'Page',
      status: 'Draft'
    },
    {
      id: '77777777-7777-4777-8777-777777777777',
      slug: 'published-menu',
      type: 'Menu',
      status: 'Published'
    },
    {
      id: '88888888-8888-4888-8888-888888888888',
      slug: 'published-notice',
      type: 'Notice',
      status: 'Published'
    }
  ]
  const fixture = resolver([...curatedPages, ...denied])
  for (const page of denied) {
    for (const options of [
      { slug: page.slug },
      { slug: page.id },
      { prefix: 'article', slug: page.id.replaceAll('-', '') }
    ]) {
      assert.equal((await fixture.resolve(options)).post, null)
    }
  }
  assert.deepEqual(fixture.blockReads, [])
  assert.deepEqual(fixture.fallbackReads, [])
  assert.deepEqual(fixture.processed, [])
})

test('curated Published and Invisible Post/Page rows resolve by full slug, full UUID and final UUID aliases', async () => {
  const fixture = resolver(curatedPages)
  for (const page of curatedPages) {
    const compact = page.id.replaceAll('-', '')
    const nested = page.slug.includes('/')
      ? { prefix: page.slug.split('/')[0], slug: page.slug.split('/')[1] }
      : { slug: page.slug }
    for (const options of [
      { slug: page.slug },
      nested,
      { slug: page.id },
      { slug: compact.toUpperCase() },
      { prefix: 'article', slug: page.id },
      { prefix: 'article', slug: 'alias', suffix: [compact] }
    ]) {
      const props = await fixture.resolve(options)
      assert.equal(props.post.id, page.id)
      assert.equal(props.post.status, page.status)
      assert.equal(props.post.type, page.type)
      assert.equal(fixture.blockReads.at(-1), page.id)
      assert.match(JSON.stringify(props.post.blockMap), /CURATED_BODY/)
      assertNoCredentials(props)
    }
  }
  assert.equal(fixture.blockReads.length, curatedPages.length * 6)
  assert.equal(fixture.processed.length, curatedPages.length * 6)
  assert.deepEqual(fixture.fallbackReads, [])
})

test('private resolver preserves only the article MD5 lock while stripping configuration and Notion/database credentials', async () => {
  const page = { ...curatedPages[0], password: lockHash }
  const fixture = resolver([page])
  const props = await fixture.resolve({ slug: page.slug })
  assert.equal(props.post.password, lockHash)
  assert.match(JSON.stringify(props.post.blockMap), /CURATED_BODY/)
  assertNoCredentials(props)
  assert.equal(fixture.cachedData.allPages[0].password, lockHash)
  const publicData = publicProps.sanitizePublicProps({
    posts: [props.post],
    NOTION_CONFIG: props.NOTION_CONFIG
  })
  assert.equal(publicData.posts[0].password, undefined)
  assert.equal(publicData.posts[0].blockMap, undefined)
  assertNoCredentials(publicData)
})

test('private sanitizer never restores a plaintext or malformed article password', () => {
  for (const password of [
    'PLAINTEXT_PRIVATE_PASSWORD',
    'a'.repeat(31),
    'z'.repeat(32),
    null
  ]) {
    const props = publicProps.sanitizeServerConfig({
      post: { ...curatedPages[0], password },
      NOTION_CONFIG: {
        PASSWORD: lockHash,
        NOTION_TOKEN_V2: 'FORBIDDEN_NOTION_TOKEN'
      }
    })
    assert.equal(props.post.password, undefined)
    assert.equal(props.NOTION_CONFIG.PASSWORD, undefined)
    assert.doesNotMatch(
      JSON.stringify(props),
      /FORBIDDEN_|PLAINTEXT_PRIVATE_PASSWORD/
    )
  }
})
