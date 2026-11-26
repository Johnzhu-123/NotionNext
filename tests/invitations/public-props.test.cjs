const test = require('node:test')
const assert = require('node:assert/strict')
const {
  sanitizePublicProps,
  sanitizeServerConfig,
  filterPublicPosts
} = require('../../lib/invitations/public-props')

function article() {
  return {
    id: 'post-1',
    type: 'Post',
    status: 'Published',
    title: 'Linux research',
    summary: 'Public abstract',
    tags: ['学术'],
    category: ['Physics'],
    password: 'private-hash',
    blockMap: { block: { value: { content: 'paid body' } } },
    results: ['paid search result'],
    content: ['paid-text'],
    toc: ['paid-heading']
  }
}

test('public serializers remove article blocks/snippets everywhere without mutating cached data', () => {
  const post = article()
  const data = {
    allPages: [post],
    posts: [post],
    latestPosts: [post],
    archivePosts: { '2026-11': [post] }
  }
  const sanitized = sanitizePublicProps(data)
  assert.equal(sanitized.allPages, undefined)
  for (const value of [
    sanitized.posts[0],
    sanitized.latestPosts[0],
    sanitized.archivePosts['2026-11'][0]
  ]) {
    assert.equal(value.blockMap, undefined)
    assert.equal(value.results, undefined)
    assert.equal(value.content, undefined)
    assert.equal(value.password, undefined)
    assert.equal(value.title, 'Linux research')
    assert.equal(value.summary, 'Public abstract')
  }
  assert.ok(post.blockMap)
  assert.deepEqual(post.results, ['paid search result'])
})

test('published notices retain their public text while disguised article notices do not', () => {
  const notice = {
    type: 'Notice',
    status: 'Published',
    blockMap: { block: { text: 'Public announcement' } }
  }
  assert.deepEqual(
    sanitizePublicProps({ notice }).notice.blockMap,
    notice.blockMap
  )
  assert.equal(
    sanitizePublicProps({ notice: article() }).notice.blockMap,
    undefined
  )
})

test('server secrets are stripped recursively, including Notion INLINE_CONFIG', () => {
  const config = {
    THEME: 'heo',
    INVITATION_SECRET: 'secret',
    NEXT_PUBLIC_INVITATION_CODE: 'old-password',
    REDIS_URL: 'redis://private',
    UPSTASH_REDIS_REST_TOKEN: 'token',
    CLERK_SECRET_KEY: 'clerk',
    NOTION_API_TOKEN: 'official-fixture-token',
    NOTION_TOKEN_V2: 'unofficial-fixture-token',
    INLINE_CONFIG: {
      AI_SUMMARY_KEY: 'api-key',
      ALGOLIA_ADMIN_APP_KEY: 'admin',
      INVITATION_ADMIN_USER_IDS: 'ids',
      TITLE: 'Public title'
    },
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'public-key',
    INVITATION_STORE_URL: 'https://ldcstore.com/product/12974'
  }
  const sanitized = sanitizePublicProps({ NOTION_CONFIG: config }).NOTION_CONFIG
  assert.equal(sanitized.INVITATION_SECRET, undefined)
  assert.equal(sanitized.NEXT_PUBLIC_INVITATION_CODE, undefined)
  assert.equal(sanitized.REDIS_URL, undefined)
  assert.equal(sanitized.UPSTASH_REDIS_REST_TOKEN, undefined)
  assert.equal(sanitized.NOTION_API_TOKEN, undefined)
  assert.equal(sanitized.NOTION_TOKEN_V2, undefined)
  assert.equal(sanitized.INVITATION_STORE_URL, 'https://ldcstore.com/product/12974')
  assert.deepEqual(sanitized.INLINE_CONFIG, { TITLE: 'Public title' })
  assert.equal(sanitized.THEME, 'heo')
  assert.equal(sanitized.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY, 'public-key')
  assert.deepEqual(sanitizeServerConfig(config), sanitized)
  assert.equal(config.INVITATION_SECRET, 'secret')
})

test('public search matches only published metadata and cannot be used to extract full text', () => {
  const post = article()
  assert.equal(filterPublicPosts([post], 'paid').length, 0)
  assert.equal(filterPublicPosts([post], ' linux ').length, 1)
  assert.equal(filterPublicPosts([post], '学术').length, 1)
  assert.equal(filterPublicPosts([post], 'PHYSICS').length, 1)
  assert.equal(
    filterPublicPosts([{ ...post, status: 'Draft' }], 'linux').length,
    0
  )
  assert.equal(filterPublicPosts([post], '').length, 0)
  assert.equal(filterPublicPosts([post], 'research')[0].blockMap, undefined)
  assert.equal(filterPublicPosts([post], 'research')[0].results, undefined)
})
