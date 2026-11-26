const test = require('node:test')
const assert = require('node:assert/strict')
const {
  OfficialNotionAPI,
  officialTransport
} = require('../../lib/db/notion/OfficialNotionAPI.cjs')
const loadModule = require('./load-module.cjs')
const { isPresignedFileUrl } = require('../../lib/db/notion/fileUrls')

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const rootId = id(1)
const sourceId = id(2)
const viewId = id(3)
const alternateViewId = id(4)
const queryId = id(5)
const firstPageId = id(10)
const secondPageId = id(11)
const thirdPageId = id(12)
const foreignId = id(99)
const signedFile = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/example.png?X-Amz-Signature=a%2Fb&X-Amz-Credential=example%2Fscope&X-Amz-Expires=3600'
const quietConsole = { log() {}, warn() {}, error() {} }
const rich = content => [{
  type: 'text', text: { content }, plain_text: content,
  annotations: {
    bold: false, italic: false, strikethrough: false, underline: false,
    code: false, color: 'default'
  }
}]
const list = (results, nextCursor = null) => ({
  object: 'list', results, has_more: nextCursor !== null,
  next_cursor: nextCursor
})

function page(pageId, title, type = 'Post', status = 'Published') {
  return {
    object: 'page', id: pageId,
    parent: { type: 'data_source_id', data_source_id: sourceId },
    created_time: '2026-11-01T00:00:00.000Z',
    last_edited_time: '2026-11-02T00:00:00.000Z',
    properties: {
      title: { id: 'title', type: 'title', title: rich(title) },
      type: { id: 'type', type: 'select', select: { name: type } },
      status: { id: 'status', type: 'select', select: { name: status } },
      slug: { id: 's%7Cb', type: 'rich_text', rich_text: rich(`paper-${pageId.slice(-2)}`) },
      date: { id: 'date', type: 'date', date: { start: '2026-11-01', end: null } }
    },
    icon: { type: 'emoji', emoji: '📚' },
    cover: { type: 'file', file: { url: signedFile } }
  }
}

function fixture({ intercept, blocks = [], children = {} } = {}) {
  const pages = [
    page(firstPageId, 'First paper'),
    page(secondPageId, 'Second paper'),
    page(thirdPageId, 'Reserved page', 'Page', 'Invisible')
  ]
  const calls = []
  const database = {
    object: 'database', id: rootId, title: rich('Library'),
    created_time: '2026-11-01T00:00:00.000Z',
    last_edited_time: '2026-11-02T00:00:00.000Z',
    data_sources: [{ id: sourceId }],
    cover: { type: 'file', file: { url: signedFile } }
  }
  const source = {
    object: 'data_source', id: sourceId,
    parent: { type: 'database_id', database_id: rootId },
    properties: {
      title: { id: 'title', name: 'title', type: 'title' },
      type: { id: 'type', name: 'type', type: 'select', select: { options: [] } },
      status: { id: 'status', name: 'status', type: 'select', select: { options: [] } },
      slug: { id: 's%7Cb', name: 'slug', type: 'rich_text' },
      date: { id: 'date', name: 'date', type: 'date' }
    }
  }
  const views = [viewId, alternateViewId].map((view, index) => ({
    object: 'view', id: view, name: `View ${index + 1}`,
    type: index ? 'gallery' : 'table', data_source_id: sourceId,
    parent: { type: 'database_id', database_id: rootId },
    configuration: { properties: [{ property_id: 's%7Cb', visible: true }] }
  }))
  async function transport(config) {
    const path = new URL(config.url).pathname.slice('/v1'.length)
    const call = { method: config.method, path, params: config.params, data: config.data }
    calls.push(call)
    assert.equal(config.headers.Authorization, 'Bearer fixture-official-token')
    assert.equal(config.headers['Notion-Version'], '2026-03-11')
    const overridden = await intercept?.(call)
    if (overridden !== undefined) return { status: 200, data: structuredClone(overridden) }
    let data
    if (path === `/databases/${rootId}`) data = database
    else if (path === `/data_sources/${sourceId}`) data = source
    else if (path === `/data_sources/${sourceId}/query`) {
      data = config.data.start_cursor ? list(pages.slice(2)) : list(pages.slice(0, 2), 'rows-next')
    } else if (path === '/views') data = list(views.map(({ id }) => ({ object: 'view', id })))
    else if (path.startsWith('/views/') && !path.includes('/queries')) {
      data = views.find(view => path === `/views/${view.id}`)
    } else if (path === `/views/${viewId}/queries`) {
      data = {
        ...list([{ object: 'page', id: secondPageId }], 'view-next'),
        object: 'view_query', id: queryId, view_id: viewId
      }
    } else if (path === `/views/${viewId}/queries/${queryId}`) {
      // This is the real official contract: snapshot pagination is a list,
      // without the snapshot's id or view_id from the first response.
      data = list([{ object: 'page', id: firstPageId }])
    } else if (path.startsWith('/pages/')) data = pages.find(p => path === `/pages/${p.id}`)
    else if (path === `/blocks/${firstPageId}/children`) data = list(blocks)
    else {
      const parent = Object.keys(children).find(parent => path === `/blocks/${parent}/children`)
      if (parent) data = list(children[parent])
    }
    assert.ok(data, `Unexpected fixture endpoint: ${path}`)
    return { status: 200, data: structuredClone(data) }
  }
  const api = new OfficialNotionAPI({
    token: 'fixture-official-token', rootPageIds: [rootId],
    requestInterval: 0, transport
  })
  return { api, calls, pages, source, database, views, transport }
}

function block(blockId, type, details, parentId = firstPageId, hasChildren = false) {
  return {
    object: 'block', id: blockId, type,
    parent: { type: parentId === firstPageId ? 'page_id' : 'block_id', [parentId === firstPageId ? 'page_id' : 'block_id']: parentId },
    has_children: hasChildren, [type]: details,
    created_time: '2026-11-01T00:00:00.000Z',
    last_edited_time: '2026-11-02T00:00:00.000Z'
  }
}

test('official database and snapshot pagination preserve view order and all site rows', async () => {
  const { api, calls } = fixture()
  const map = await api.getPage(rootId)
  const { getTextContent, getBlockValue } = await import('notion-utils')
  const getAllPageIds = loadModule('lib/db/notion/getAllPageIds.js', {
    '@/blog.config': { NOTION_INDEX: 0 }
  }).default
  assert.equal(getBlockValue(map.block[rootId]).type, 'collection_view_page')
  assert.equal(getTextContent(getBlockValue(map.block[firstPageId]).properties.title), 'First paper')
  assert.equal(getBlockValue(map.collection[sourceId]).schema['s|b'].name, 'slug')
  assert.equal(getBlockValue(map.block[firstPageId]).properties['s|b'][0][0], 'paper-10')
  assert.deepEqual(Array.from(getAllPageIds(map.collection_query, sourceId, map.collection_view, [viewId, alternateViewId])), [
    secondPageId, firstPageId, thirdPageId
  ])
  assert.equal(getBlockValue(map.block[thirdPageId]).properties.status[0][0], 'Invisible')
  assert.deepEqual(getBlockValue(map.collection_view[viewId]).page_sort, [secondPageId, firstPageId])
  assert.equal(calls.filter(call => call.path === `/data_sources/${sourceId}/query`).length, 2)
  const snapshotPage = calls.find(call => call.path === `/views/${viewId}/queries/${queryId}`)
  assert.equal(snapshotPage.params.start_cursor, 'view-next')
  assert.equal(calls.filter(call => call.path === `/views/${alternateViewId}/queries`).length, 0)
  assert.equal(getBlockValue(map.block[firstPageId]).format.page_cover, signedFile)
})

test('the site reader receives resolved ESM converters before reading official pages', async () => {
  const { transport } = fixture()
  const converters = await import('../../lib/db/notion/officialConverters.mjs')
  let configuredReader
  class SiteOfficialReader extends OfficialNotionAPI {
    constructor(options) {
      super({ ...options, transport, requestInterval: 0 })
      configuredReader = this
    }
  }
  const reader = loadModule('lib/db/notion/getNotionAPI.js', {
    'notion-client': { NotionAPI: class {} },
    './OfficialNotionAPI.cjs': { OfficialNotionAPI: SiteOfficialReader },
    './officialConverters.mjs': converters,
    '@/blog.config': {
      NOTION_SOURCE_BACKEND: 'official',
      NOTION_API_TOKEN: 'fixture-official-token',
      NOTION_PAGE_ID: rootId
    },
    './RateLimiter': { RateLimiter: class {} }
  }, {
    process: { env: { NODE_ENV: 'production', NODE_TLS_REJECT_UNAUTHORIZED: '1' }, cwd: () => process.cwd() }
  }).default
  const map = await reader.getPage(rootId)
  assert.equal(configuredReader.converters.convertRichText, converters.convertRichText)
  assert.equal(configuredReader.converters.convertPageBlock, converters.convertPageBlock)
  assert.equal(configuredReader.converters.convertBlock, converters.convertBlock)
  assert.deepEqual(map.block[firstPageId].value.properties.title, [['First paper']])
})

test('ordinary snapshot pages reject supplied IDs that conflict with the scoped URL', async () => {
  for (const conflicting of [{ view_id: foreignId }, { id: foreignId }]) {
    const { api } = fixture({ intercept: call => call.path === `/views/${viewId}/queries/${queryId}`
      ? { ...list([{ object: 'page', id: firstPageId }]), ...conflicting }
      : undefined })
    await assert.rejects(api.getPage(rootId), { code: 'NOTION_OFFICIAL_VIEW_SCOPE_INVALID' })
  }
})

test('foreign snapshot rows and rows from another data source are rejected', async () => {
  const foreignView = fixture({ intercept: call => call.path === `/views/${viewId}/queries/${queryId}`
    ? list([{ object: 'page', id: foreignId }]) : undefined })
  await assert.rejects(foreignView.api.getPage(rootId), { code: 'NOTION_OFFICIAL_VIEW_SCOPE_INVALID' })
  const foreignSource = fixture({ intercept: call => call.path === `/data_sources/${sourceId}/query`
    ? list([{ ...page(firstPageId, 'Foreign'), parent: { type: 'data_source_id', data_source_id: foreignId } }])
    : undefined })
  await assert.rejects(foreignSource.api.getPage(rootId), { code: 'NOTION_OFFICIAL_ROW_INVALID' })
})

test('unknown pages are rejected before reading pages or blocks outside the site', async () => {
  const { api, calls } = fixture()
  await assert.rejects(api.getPage(foreignId), { code: 'NOTION_OFFICIAL_OUT_OF_SCOPE' })
  await assert.rejects(api.getBlocks([foreignId]), { code: 'NOTION_OFFICIAL_OUT_OF_SCOPE' })
  assert.equal(calls.some(call => call.path === `/pages/${foreignId}` || call.path === `/blocks/${foreignId}/children`), false)
})

test('site Config and Notice rows remain readable internally without authorizing unknown pages', async () => {
  for (const type of ['Config', 'Notice']) {
    const { api, pages, calls } = fixture({ blocks: [
      block(id(35), 'paragraph', { rich_text: rich('Internal site content') })
    ] })
    pages[0].properties.type.select.name = type
    const map = await api.getPage(firstPageId)
    assert.equal(map.block[firstPageId].value.properties.type[0][0], type)
    assert.deepEqual(map.block[firstPageId].value.content, [id(35)])
    await assert.rejects(api.getPage(foreignId), { code: 'NOTION_OFFICIAL_OUT_OF_SCOPE' })
    assert.equal(calls.some(call => call.path.includes(foreignId)), false)
  }
})

test('directory failures do not cache an empty site or prevent a later successful retry', async () => {
  let fail = true
  const { api, calls } = fixture({ intercept: call => {
    if (fail && call.path === `/data_sources/${sourceId}/query`) return list([])
  } })
  await assert.rejects(api.getPage(rootId), { code: 'NOTION_OFFICIAL_SITE_EMPTY' })
  fail = false
  const map = await api.getPage(rootId)
  assert.equal(Object.keys(map.block).length, 4)
  assert.equal(calls.filter(call => call.path === `/databases/${rootId}`).length, 2)
})

test('incomplete snapshots and repeated cursors fail instead of silently truncating content', async () => {
  const incomplete = fixture({ intercept: call => call.path === `/views/${viewId}/queries`
    ? { ...list([], null), object: 'view_query', id: queryId, view_id: viewId, request_status: { type: 'incomplete' } }
    : undefined })
  await assert.rejects(incomplete.api.getPage(rootId), { code: 'NOTION_OFFICIAL_QUERY_TRUNCATED' })
  const repeated = fixture({ intercept: call => call.path === `/views/${viewId}/queries/${queryId}`
    ? list([], 'view-next') : undefined })
  await assert.rejects(repeated.api.getPage(rootId), { code: 'NOTION_OFFICIAL_PAGINATION_INVALID' })
})

test('official page conversion retains nested blocks, rich captions and signed file URLs', async () => {
  const toggleId = id(20)
  const textId = id(21)
  const imageId = id(22)
  const { api } = fixture({
    blocks: [
      block(toggleId, 'toggle', { rich_text: rich('Details') }, firstPageId, true),
      block(imageId, 'image', { type: 'file', file: { url: signedFile }, caption: rich('Figure one') })
    ],
    children: { [toggleId]: [block(textId, 'paragraph', { rich_text: rich('Nested content') }, toggleId)] }
  })
  const map = await api.getPage(firstPageId)
  const { getTextContent, getBlockValue } = await import('notion-utils')
  assert.deepEqual(getBlockValue(map.block[firstPageId]).content, [toggleId, imageId])
  assert.deepEqual(getBlockValue(map.block[toggleId]).content, [textId])
  assert.equal(getBlockValue(map.block[textId]).parent_id, toggleId)
  assert.equal(getTextContent(getBlockValue(map.block[textId]).properties.title), 'Nested content')
  assert.equal(getBlockValue(map.block[imageId]).properties.source[0][0], signedFile)
  assert.equal(getTextContent(getBlockValue(map.block[imageId]).properties.caption), 'Figure one')
  assert.equal(getBlockValue(map.block[firstPageId]).format.page_cover, signedFile)
})

test('foreign mentions render as plain text and never follow another workspace page', async () => {
  const textId = id(30)
  const { api, calls } = fixture({ blocks: [block(textId, 'paragraph', {
    rich_text: [{ type: 'mention', mention: { type: 'page', page: { id: foreignId } }, plain_text: 'External reference' }]
  })] })
  const map = await api.getPage(firstPageId)
  assert.deepEqual(map.block[textId].value.properties.title, [['External reference']])
  assert.equal(map.block[foreignId], undefined)
  assert.equal(calls.some(call => call.path.includes(foreignId)), false)
})

test('block parent mismatches and external synced references cannot escape the granted tree', async () => {
  const mismatched = fixture({ blocks: [block(id(40), 'paragraph', { rich_text: rich('Wrong parent') }, foreignId)] })
  await assert.rejects(mismatched.api.getPage(firstPageId), { code: 'NOTION_OFFICIAL_OUT_OF_SCOPE' })
  const synced = fixture({ blocks: [block(id(41), 'synced_block', { synced_from: { type: 'block_id', block_id: foreignId } })] })
  await assert.rejects(synced.api.getPage(firstPageId), { code: 'NOTION_OFFICIAL_EXTERNAL_SYNC_UNSUPPORTED' })
  assert.equal(synced.calls.some(call => call.path.includes(foreignId)), false)
})

test('signed URLs pass through mapping, compression and block formatting byte for byte', () => {
  assert.equal(isPresignedFileUrl(signedFile), true)
  const image = loadModule('lib/db/notion/mapImage.js', {
    '@/blog.config': { NOTION_HOST: 'https://www.notion.so', RANDOM_IMAGE_URL: 'https://fixture.invalid/random' },
    '../../config': { siteConfig: () => 400 },
    './fileUrls': { isPresignedFileUrl }
  })
  const post = loadModule('lib/db/notion/getPostBlocks.js', {
    '@/blog.config': { NOTION_SOURCE_BACKEND: 'official' },
    '@/lib/cache/cache_manager': {},
    '../../utils': { deepClone: value => structuredClone(value) },
    '@/lib/db/notion/getNotionAPI': {},
    'p-limit': { __esModule: true, default: () => function () {} },
    './fileUrls': { isPresignedFileUrl }
  }, { console: quietConsole })
  assert.equal(image.mapImgUrl(signedFile, { id: firstPageId, type: 'page' }), signedFile)
  assert.equal(image.compressImage(signedFile, 100), signedFile)
  const formatted = post.formatNotionBlock({ [firstPageId]: { value: {
    id: firstPageId, type: 'file', properties: { source: [[signedFile]] },
    format: { page_cover: signedFile }
  } } })
  assert.equal(formatted[firstPageId].value.properties.source[0][0], signedFile)
  assert.equal(formatted[firstPageId].value.format.page_cover, signedFile)
})

test('official transport enforces API origin and strips upstream errors from callers', async t => {
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => {
    requests++
    return new Response('PRIVATE_UPSTREAM_ERROR', { status: 401 })
  })
  await assert.rejects(officialTransport({ url: 'https://outside.invalid/v1/pages', method: 'GET' }), {
    code: 'NOTION_OFFICIAL_ORIGIN_REQUIRED'
  })
  assert.equal(requests, 0)
  const api = new OfficialNotionAPI({ token: 'fixture-official-token', rootPageIds: [rootId], requestInterval: 0 })
  await assert.rejects(api.getPage(rootId), error => {
    assert.equal(error.code, 'NOTION_OFFICIAL_CREDENTIAL_INVALID')
    assert.doesNotMatch(error.message + JSON.stringify(error), /PRIVATE_UPSTREAM_ERROR|fixture-official-token|Authorization/)
    assert.equal(error.response, undefined)
    return true
  })
  assert.equal(requests, 1)
})
