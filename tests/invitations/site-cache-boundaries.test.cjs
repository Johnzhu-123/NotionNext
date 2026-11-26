const test = require('node:test')
const assert = require('node:assert/strict')
const loadModule = require('./load-module.cjs')
const normalizeUtil = require('../../lib/db/notion/normalizeUtil')
const publicProps = require('../../lib/invitations/public-props')
const pageIdHelpers = require('../../lib/utils/pageId')

const siteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const postId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const collectionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const siteKey = `site_${siteId}`
const quietConsole = { log() {}, warn() {}, error() {} }
const environment = { NODE_ENV: 'production', npm_lifecycle_event: 'build' }

function cacheFixture(initial = {}, failWrites = false) {
  const files = new Map(Object.entries(initial))
  const memory = new Map()
  const deletes = []
  const writes = []
  function store(values) {
    return {
      async getCache(key) {
        return values.get(key)
      },
      async setCache(key, data) {
        if (failWrites) throw new Error('SIMULATED_CACHE_WRITE_FAILURE')
        writes.push(key)
        values.set(key, data)
      },
      async delCache(key) {
        deletes.push(key)
        values.delete(key)
      }
    }
  }
  const cache = loadModule(
    'lib/cache/cache_manager.js',
    {
      '@/blog.config': { ENABLE_CACHE: 'true', REDIS_URL: '', isProd: false },
      './local_file_cache': store(files),
      './memory_cache': store(memory),
      './redis_cache': store(new Map())
    },
    {
      process: { env: environment, pid: 1, on() {} },
      console: quietConsole
    }
  )
  return { cache, files, memory, deletes, writes }
}

function recordMap(empty = false) {
  return {
    block: {
      [siteId]: {
        value: {
          type: 'collection_view_page',
          collection_id: collectionId,
          view_ids: []
        }
      },
      ...(empty ? {} : { [postId]: { value: { id: postId, type: 'page' } } })
    },
    collection: {
      [collectionId]: {
        value: { schema: { title: { name: 'title', type: 'title' } } }
      }
    },
    collection_query: { ids: empty ? [] : [postId] },
    collection_view: {}
  }
}

function siteFixture({
  initial = {},
  upstream = () => recordMap(),
  credential = 'site-fixture-credential'
} = {}) {
  const fixture = cacheFixture(initial)
  let reads = 0
  const postBlocks = {
    async fetchNotionPageBlocks(id) {
      assert.equal(id, siteId)
      reads++
      return upstream()
    },
    fetchInBatches: async () => {
      throw new Error('Unexpected block fetch')
    },
    formatNotionBlock: blocks => blocks
  }
  const blog = {
    NOTION_PAGE_ID: siteId,
    NOTION_TOKEN_V2: credential,
    BUNDLE_ANALYZER: false,
    LINK: 'https://site-fixture.invalid',
    NOTION_PROPERTY_NAME: { tags: 'tags', category: 'category' }
  }
  const site = loadModule(
    'lib/db/SiteDataApi.js',
    {
      '@/blog.config': blog,
      '@/lib/invitations/public-props': publicProps,
      '../cache/cache_manager': fixture.cache,
      '@/lib/db/notion/getAllCategories': { getAllCategories: () => [] },
      '@/lib/db/notion/getAllPageIds': query => query.ids,
      '@/lib/db/notion/getAllTags': { getAllTags: () => [] },
      '@/lib/db/notion/getNotionConfig': {
        getConfigMapFromConfigPage: async () => ({})
      },
      '@/lib/db/notion/getPageProperties': {
        __esModule: true,
        default: async id => ({
          id,
          slug: 'fresh-paper',
          title: 'Fresh paper',
          type: 'Post',
          status: 'Published',
          tags: []
        }),
        adjustPageProperties() {}
      },
      '@/lib/db/notion/getPostBlocks': postBlocks,
      '@/lib/db/notion/mapImage': {
        compressImage: value => value,
        mapImgUrl: value => value
      },
      '@/lib/utils': { deepClone: value => structuredClone(value) },
      'notion-utils': { idToUuid: value => value },
      '../config': { siteConfig: (key, fallback) => fallback },
      '../utils/pageId': pageIdHelpers,
      './notion/normalizeUtil': normalizeUtil,
      '../utils/post': { processPostData: async () => {} },
      '../utils/notion.util': { adapterNotionBlockMap: value => value },
      './notion/getAllTags': { getAllTags: () => [] },
      './notion/getNotionPost': {},
      './notion/getPostBlocks': postBlocks
    },
    {
      process: { env: environment },
      console: quietConsole
    }
  )
  return { ...fixture, site, reads: () => reads }
}

test('invalid cached site objects are removed and freshly read without deleting other data', async () => {
  for (const invalid of [
    {},
    { allPages: [] },
    { tagOptions: [] },
    { allPages: {}, tagOptions: [] },
    { allPages: [], tagOptions: {} }
  ]) {
    const untouched = { marker: 'preserved' }
    const fixture = siteFixture({
      initial: {
        [siteKey]: invalid,
        page_block_other: untouched,
        invitation_other: untouched
      }
    })
    const data = await fixture.site.fetchGlobalAllData({
      from: 'cache-regression'
    })
    assert.equal(fixture.reads(), 1)
    assert.equal(data.allPages[0].id, postId)
    assert.ok(Array.isArray(data.tagOptions))
    assert.ok(fixture.deletes.length > 0)
    assert.ok(fixture.deletes.every(key => key === siteKey))
    assert.equal(fixture.files.get('page_block_other'), untouched)
    assert.equal(fixture.files.get('invitation_other'), untouched)
    assert.ok(Array.isArray(fixture.files.get(siteKey).allPages))
  }
})

test('valid cached sites including empty arrays remain cached and never refetch', async () => {
  for (const allPages of [[], [{ id: postId }]]) {
    const data = { allPages, tagOptions: [] }
    const fixture = cacheFixture({ [siteKey]: data })
    let reads = 0
    const result = await fixture.cache.getOrSetDataWithCache(
      siteKey,
      async () => {
        reads++
        throw new Error('Unexpected refetch')
      }
    )
    assert.equal(result, data)
    assert.equal(reads, 0)
    assert.equal(fixture.deletes.length, 0)
  }
})

test('simultaneous invalid-site refreshes deduplicate upstream work and recover after rejection', async () => {
  const fixture = cacheFixture({ [siteKey]: {} })
  let reads = 0
  let rejectPending
  const upstream = () => {
    reads++
    return new Promise((resolve, reject) => {
      rejectPending = reject
    })
  }
  const pending = Promise.allSettled([
    fixture.cache.getOrSetDataWithCache(siteKey, upstream),
    fixture.cache.getOrSetDataWithCache(siteKey, upstream)
  ])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 1)
  rejectPending(new Error('SIMULATED_SITE_OUTAGE'))
  const failed = await pending
  assert.ok(failed.every(result => result.status === 'rejected'))
  assert.equal(fixture.files.has(siteKey), false)
  const recovered = await fixture.cache.getOrSetDataWithCache(
    siteKey,
    async () => {
      reads++
      return { allPages: [], tagOptions: [] }
    }
  )
  assert.equal(reads, 2)
  assert.ok(Array.isArray(recovered.allPages))
})

test('missing private credentials fail clearly without upstream calls or replacement cache data', async () => {
  const fixture = siteFixture({ initial: { [siteKey]: {} }, credential: '' })
  await assert.rejects(
    fixture.site.fetchGlobalAllData({ from: 'cache-regression' }),
    { message: 'PRIVATE_NOTION_CREDENTIAL_REQUIRED' }
  )
  assert.equal(fixture.reads(), 0)
  assert.equal(fixture.writes.length, 0)
  assert.equal(fixture.files.has(siteKey), false)
})

test('upstream failures and missing responses reject safely instead of caching fake empty sites', async () => {
  for (const upstream of [
    () => {
      throw new Error('FORBIDDEN_PROVIDER_DETAIL')
    },
    () => null
  ]) {
    const fixture = siteFixture({ initial: { [siteKey]: {} }, upstream })
    await assert.rejects(
      fixture.site.fetchGlobalAllData({ from: 'cache-regression' }),
      { message: 'NOTION_SITE_FETCH_FAILED' }
    )
    assert.equal(fixture.reads(), 1)
    assert.equal(fixture.writes.length, 0)
    assert.equal(fixture.files.has(siteKey), false)
  }
})

test('non-database and truncated database responses cannot become successful empty sites', async () => {
  for (const response of [
    { block: { [siteId]: { value: { type: 'page' } } } },
    { block: { [siteId]: { value: { type: 'collection_view_page' } } } },
    { ...recordMap(true), collection: {} },
    { ...recordMap(true), collection: { [collectionId]: { value: {} } } }
  ]) {
    const fixture = siteFixture({ upstream: () => response })
    await assert.rejects(
      fixture.site.fetchGlobalAllData({ from: 'cache-regression' }),
      { message: 'NOTION_SITE_DATA_INVALID' }
    )
    assert.equal(fixture.writes.length, 0)
    assert.equal(fixture.files.has(siteKey), false)
  }
})

test('a genuine empty database remains a valid site and subsequent access uses its cache', async () => {
  const fixture = siteFixture({ upstream: () => recordMap(true) })
  const first = await fixture.site.fetchGlobalAllData({
    from: 'cache-regression'
  })
  const second = await fixture.site.fetchGlobalAllData({
    from: 'cache-regression'
  })
  assert.equal(first.allPages.length, 0)
  assert.equal(first.tagOptions.length, 0)
  assert.equal(first.postCount, 0)
  assert.equal(second.allPages.length, 0)
  assert.equal(fixture.reads(), 1)
})

test('invalid fetched or directly written site data is rejected before cache writes', async () => {
  const fixture = cacheFixture()
  await assert.rejects(
    fixture.cache.getOrSetDataWithCache(siteKey, async () => ({})),
    { message: 'INVALID_NOTION_SITE_DATA' }
  )
  await assert.rejects(fixture.cache.setDataToCache(siteKey, {}), {
    message: 'INVALID_NOTION_SITE_DATA'
  })
  assert.equal(fixture.writes.length, 0)
  await fixture.cache.setDataToCache('page_block_other', {})
  assert.equal(fixture.writes.length, 1)
})

test('a complete site cache write failure is explicit while other cache fallback behavior is preserved', async () => {
  const fixture = cacheFixture({}, true)
  await assert.rejects(
    fixture.cache.setDataToCache(siteKey, { allPages: [], tagOptions: [] }),
    { message: 'CACHE_WRITE_FAILED' }
  )
  await fixture.cache.setDataToCache('page_block_other', {})
})

test('file cache invalidation deletes only the requested key and its expiry metadata', () => {
  let document = {
    [siteKey]: {},
    [`${siteKey}_expire_time`]: 1,
    other: { preserved: true },
    other_expire_time: 2
  }
  let writes = 0
  const fileCache = loadModule(
    'lib/cache/local_file_cache.js',
    {
      fs: {
        existsSync: () => true,
        readFileSync: () => JSON.stringify(document),
        writeFileSync(filename, data) {
          writes++
          document = JSON.parse(data)
        }
      }
    },
    { console: quietConsole }
  )
  fileCache.delCache(siteKey)
  assert.equal(writes, 1)
  assert.equal(Object.hasOwn(document, siteKey), false)
  assert.equal(Object.hasOwn(document, `${siteKey}_expire_time`), false)
  assert.deepEqual(document, {
    other: { preserved: true },
    other_expire_time: 2
  })
})
