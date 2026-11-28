const API_ORIGIN = 'https://api.notion.com/v1'
const API_VERSIONS = new Set(['2026-03-11'])
const DEFAULT_API_VERSION = '2026-03-11'
const DIRECTORY_TTL = 60 * 1000
const SUPPORTED_BLOCKS = new Set([
  'paragraph', 'heading_1', 'heading_2', 'heading_3', 'bulleted_list_item',
  'numbered_list_item', 'quote', 'to_do', 'toggle', 'code', 'callout', 'file',
  'divider', 'breadcrumb', 'table_of_contents', 'column_list', 'column',
  'bookmark', 'link_to_page', 'child_page', 'synced_block', 'equation',
  'child_database', 'table', 'table_row', 'pdf', 'video', 'embed', 'image',
  'audio', 'link_preview'
])
const RENDERABLE_VIEWS = new Set(['table', 'list', 'gallery'])
const DEFAULT_ANNOTATIONS = {
  bold: false, italic: false, strikethrough: false, underline: false,
  code: false, color: 'default'
}

function failure(code, blockType) {
  const error = new Error(code)
  error.code = code
  // Only a public API type name may accompany an error. Never retain an Axios
  // error, response body or request config, which can contain the bearer token.
  if (blockType && /^[a-z_]+$/.test(blockType)) error.blockType = blockType
  return error
}

async function officialTransport(config) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw failure('NOTION_TLS_VERIFICATION_REQUIRED')
  }
  const url = new URL(config.url)
  if (url.origin !== 'https://api.notion.com' || !url.pathname.startsWith('/v1/') || url.username || url.password || url.hash) {
    throw failure('NOTION_OFFICIAL_ORIGIN_REQUIRED')
  }
  for (const [name, value] of Object.entries(config.params || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(name, String(value))
  }
  const response = await fetch(url, {
    method: config.method,
    headers: config.headers,
    ...(config.data !== undefined ? { body: JSON.stringify(config.data) } : {}),
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(config.timeout || 15000)
  })
  if (response.status !== 200) {
    const error = new Error('OFFICIAL_HTTP_STATUS')
    error.response = { status: response.status, headers: { 'retry-after': response.headers.get('retry-after') } }
    await response.body?.cancel()
    throw error
  }
  const maximum = config.maxContentLength || 10 * 1024 * 1024
  if (Number(response.headers.get('content-length')) > maximum) {
    await response.body?.cancel()
    throw failure('NOTION_OFFICIAL_RESPONSE_TOO_LARGE')
  }
  const reader = response.body?.getReader()
  if (!reader) throw failure('NOTION_OFFICIAL_RESPONSE_INVALID')
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maximum) {
      await reader.cancel()
      throw failure('NOTION_OFFICIAL_RESPONSE_TOO_LARGE')
    }
    chunks.push(value)
  }
  const joined = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength }
  let data
  try { data = JSON.parse(new TextDecoder().decode(joined)) } catch {
    throw failure('NOTION_OFFICIAL_RESPONSE_INVALID')
  }
  return { status: response.status, data }
}

function uuid(value) {
  if (typeof value !== 'string') throw failure('NOTION_OFFICIAL_ID_INVALID')
  const compact = value.trim().replace(/-/g, '')
  if (!/^[a-f0-9]{32}$/i.test(compact)) {
    throw failure('NOTION_OFFICIAL_ID_INVALID')
  }
  return compact.toLowerCase().replace(
    /^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})$/, '$1-$2-$3-$4-$5'
  )
}

function propertyId(value) {
  if (typeof value !== 'string' || !value) {
    throw failure('NOTION_OFFICIAL_SCHEMA_INVALID')
  }
  try { return decodeURIComponent(value) } catch { return value }
}

function validateOfficialConfiguration(options = {}) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw failure('NOTION_TLS_VERIFICATION_REQUIRED')
  }
  if (typeof options.token !== 'string' || !options.token.trim()) {
    throw failure('PRIVATE_NOTION_CREDENTIAL_REQUIRED')
  }
  if (/\s/.test(options.token.trim())) {
    throw failure('NOTION_OFFICIAL_CREDENTIAL_INVALID')
  }
  const apiVersion = options.apiVersion || DEFAULT_API_VERSION
  if (!API_VERSIONS.has(apiVersion)) {
    throw failure('NOTION_OFFICIAL_API_VERSION_UNSUPPORTED')
  }
  const configuredIds = Array.isArray(options.rootPageIds)
    ? options.rootPageIds
    : String(options.rootPageIds || '').split(',')
  // Existing multi-language IDs may have an "en:" prefix. URLs, arbitrary
  // paths and IDs supplied by a caller are never accepted as configured roots.
  const roots = [...new Set(configuredIds.map(value => uuid(
    String(value).trim().replace(/^[a-z][a-z0-9_-]*:\s*/i, '')
  ))) ]
  if (!roots.length) throw failure('NOTION_OFFICIAL_ROOT_REQUIRED')
  const viewIndex = Number(options.viewIndex || 0)
  if (!Number.isInteger(viewIndex) || viewIndex < -1) {
    throw failure('NOTION_OFFICIAL_VIEW_INDEX_INVALID')
  }
  return {
    token: options.token.trim(), apiVersion, roots, viewIndex,
    dataSourceId: options.dataSourceId ? uuid(options.dataSourceId) : null
  }
}

function fileUrl(value) {
  if (!value) return ''
  if (value.type === 'emoji') return value.emoji || ''
  if (value.type === 'external') return value.external?.url || ''
  if (value.type === 'file') return value.file?.url || ''
  if (value.type === 'custom_emoji') return value.custom_emoji?.url || ''
  return ''
}

function boxed(value) { return { role: 'reader', value } }
function emptyRecordMap() {
  return {
    block: {}, collection: {}, collection_view: {}, collection_query: {},
    notion_user: {}, signed_urls: {}
  }
}
function mergeRecordMap(target, source) {
  for (const field of Object.keys(emptyRecordMap())) {
    Object.assign(target[field], source[field] || {})
  }
}
function queryResult(ids, type = 'table') {
  return {
    type, total: ids.length, blockIds: ids, aggregationResults: [],
    collection_group_results: { type: 'results', blockIds: ids, hasMore: false }
  }
}

/**
 * A reader for the official, bot-scoped Notion API. The converters are from
 * notion-compat; its resolver is deliberately unused because it follows
 * parents/mentions and catches permission errors instead of rejecting them.
 */
class OfficialNotionAPI {
  constructor(options = {}) {
    const config = validateOfficialConfiguration(options)
    this.token = config.token
    this.apiVersion = config.apiVersion
    this.roots = config.roots
    this.dataSourceId = config.dataSourceId
    this.viewIndex = config.viewIndex
    this.propertyNames = options.propertyNames || {}
    this.transport = options.transport || officialTransport
    this.converters = options.converters || null
    this.requestInterval = options.requestInterval ?? 80
    this.maxConcurrency = Math.max(1, Number(options.maxConcurrency || 3))
    this.directories = new Map()
    this.activeRequests = 0
    this.waitQueue = []
    this.nextRequestAt = 0
    this.users = new Map()
  }

  async getConverters() {
    // Keep the package import in a native ESM module. Next's webpack loader
    // treats imports originating in .cjs as CommonJS package requests, while
    // notion-compat is ESM-only. The bridge also works in the Node CLI reader.
    if (!this.converters) this.converters = await import('./officialConverters.mjs')
    return this.converters
  }

  async acquireSlot() {
    while (this.activeRequests >= this.maxConcurrency) {
      await new Promise(resolve => this.waitQueue.push(resolve))
    }
    this.activeRequests++
  }

  releaseSlot() {
    this.activeRequests = Math.max(0, this.activeRequests - 1)
    const next = this.waitQueue.shift()
    if (next) next()
  }

  async request(method, path, { params, data } = {}) {
    await this.acquireSlot()
    try {
      if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
        throw failure('NOTION_TLS_VERIFICATION_REQUIRED')
      }
      const now = Date.now()
      const scheduled = Math.max(now, this.nextRequestAt)
      this.nextRequestAt = scheduled + this.requestInterval
      const delay = scheduled - now
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      const maxAttempts = 5
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const response = await this.transport({
            method, url: API_ORIGIN + path, params, data,
            headers: {
              Authorization: `Bearer ${this.token}`,
              'Notion-Version': this.apiVersion,
              'Content-Type': 'application/json'
            },
            timeout: 15000, maxRedirects: 0, maxContentLength: 10 * 1024 * 1024
          })
          if (!response || response.status !== 200 || !response.data ||
              typeof response.data !== 'object' || Array.isArray(response.data)) {
            throw failure('NOTION_OFFICIAL_RESPONSE_INVALID')
          }
          return response.data
        } catch (error) {
          if (error?.code?.startsWith('NOTION_')) throw error
          const status = Number(error?.response?.status)
          if (attempt < maxAttempts - 1 && (status === 429 || [500, 502, 503, 504].includes(status))) {
            const retryAfter = Number(error?.response?.headers?.['retry-after'])
            const wait = status === 429 && Number.isFinite(retryAfter)
              ? Math.max(500, Math.min(15000, retryAfter * 1000))
              : Math.min(8000, 700 * (attempt + 1) + Math.floor(Math.random() * 250))
            this.nextRequestAt = Math.max(this.nextRequestAt, Date.now() + wait)
            await new Promise(resolve => setTimeout(resolve, wait))
            continue
          }
          if (status === 401) throw failure('NOTION_OFFICIAL_CREDENTIAL_INVALID')
          if (status === 403 || status === 404) throw failure('NOTION_OFFICIAL_ACCESS_DENIED')
          throw failure(status === 429
            ? 'NOTION_OFFICIAL_RATE_LIMITED' : 'NOTION_OFFICIAL_REQUEST_FAILED')
        }
      }
      throw failure('NOTION_OFFICIAL_REQUEST_FAILED')
    } finally {
      this.releaseSlot()
    }
  }

  async paginate(fetchPage) {
    const results = []
    const seen = new Set()
    let cursor
    do {
      const page = await fetchPage(cursor)
      if (page.request_status?.type === 'incomplete') {
        throw failure('NOTION_OFFICIAL_QUERY_TRUNCATED')
      }
      if (!Array.isArray(page.results) || typeof page.has_more !== 'boolean') {
        throw failure('NOTION_OFFICIAL_PAGINATION_INVALID')
      }
      results.push(...page.results)
      if (!page.has_more) break
      if (typeof page.next_cursor !== 'string' || !page.next_cursor || seen.has(page.next_cursor)) {
        throw failure('NOTION_OFFICIAL_PAGINATION_INVALID')
      }
      seen.add(page.next_cursor)
      cursor = page.next_cursor
    } while (cursor)
    return results
  }

  async directory(databaseId, { parentId = null, root = false } = {}) {
    const cached = this.directories.get(databaseId)
    if (cached?.value && cached.expires > Date.now()) return cached.value
    if (cached?.pending) return cached.pending
    const pending = this.loadDirectory(databaseId, { parentId, root })
    this.directories.set(databaseId, { pending })
    try {
      const value = await pending
      this.directories.set(databaseId, { value, expires: Date.now() + DIRECTORY_TTL })
      return value
    } catch (error) {
      this.directories.delete(databaseId)
      throw error
    }
  }

  async loadDirectory(databaseId, { parentId, root }) {
    const database = await this.request('GET', `/databases/${databaseId}`)
    if (database.object !== 'database' || uuid(database.id) !== databaseId ||
        database.in_trash || database.archived || !Array.isArray(database.data_sources)) {
      throw failure('NOTION_OFFICIAL_DATABASE_INVALID')
    }
    if (parentId && database.parent?.type === 'page_id' &&
        uuid(database.parent.page_id) !== parentId) {
      throw failure('NOTION_OFFICIAL_OUT_OF_SCOPE')
    }
    if (parentId && (!['page_id', 'block_id'].includes(database.parent?.type) ||
        uuid(database.parent[database.parent.type]) !== parentId)) {
      throw failure('NOTION_OFFICIAL_OUT_OF_SCOPE')
    }
    const sources = database.data_sources.map(source => uuid(source.id))
    const selected = root && this.dataSourceId ? this.dataSourceId : sources[0]
    if (!selected || !sources.includes(selected) ||
        (sources.length > 1 && !(root && this.dataSourceId))) {
      throw failure('NOTION_OFFICIAL_DATA_SOURCE_REQUIRED')
    }
    const [source, rows, references] = await Promise.all([
      this.request('GET', `/data_sources/${selected}`),
      this.paginate(cursor => this.request('POST',
        `/data_sources/${selected}/query`, {
          data: { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }
        })),
      this.paginate(cursor => this.request('GET', '/views', {
        params: { database_id: databaseId, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }
      }))
    ])
    if (source.object !== 'data_source' || uuid(source.id) !== selected ||
        source.parent?.type !== 'database_id' ||
        uuid(source.parent.database_id) !== databaseId || source.in_trash || source.archived) {
      throw failure('NOTION_OFFICIAL_DATA_SOURCE_INVALID')
    }
    const schema = this.convertSchema(source.properties, root)
    const pages = new Map()
    for (const page of rows) {
      const id = uuid(page.id)
      if (page.object !== 'page' || !page.properties || page.in_trash || page.archived ||
          page.parent?.type !== 'data_source_id' || uuid(page.parent.data_source_id) !== selected) {
        throw failure('NOTION_OFFICIAL_ROW_INVALID')
      }
      if (pages.has(id)) throw failure('NOTION_OFFICIAL_PAGINATION_INVALID')
      pages.set(id, { ...page, id })
    }
    if (root && pages.size === 0) throw failure('NOTION_OFFICIAL_SITE_EMPTY')
    const rawViews = await Promise.all(references.map(async reference => {
      const id = uuid(reference.id)
      const view = await this.request('GET', `/views/${id}`)
      if (view.object !== 'view' || uuid(view.id) !== id ||
          view.parent?.type !== 'database_id' || uuid(view.parent.database_id) !== databaseId) {
        throw failure('NOTION_OFFICIAL_VIEW_SCOPE_INVALID')
      }
      return view.data_source_id && uuid(view.data_source_id) === selected ? { ...view, id } : null
    }))
    const views = rawViews.filter(Boolean)
    const index = root ? (this.viewIndex === -1 ? views.length - 1 : this.viewIndex) : 0
    if (!views[index]) throw failure('NOTION_OFFICIAL_VIEW_REQUIRED')
    if (!root && views.some(view => !RENDERABLE_VIEWS.has(view.type))) {
      throw failure('NOTION_OFFICIAL_UNSUPPORTED_VIEW')
    }
    const recordMap = emptyRecordMap()
    const { convertRichText } = await this.getConverters()
    const rich = value => convertRichText(this.normalizeRichText(value, pages))
    recordMap.collection[selected] = boxed({
      id: selected, version: 1, alive: true, parent_id: databaseId, parent_table: 'block',
      name: rich(database.title || source.title), description: rich(database.description || source.description),
      icon: fileUrl(database.icon), cover: fileUrl(database.cover), schema,
      format: { collection_page_properties: Object.keys(schema).map(property => ({ property, visible: true })) }
    })
    recordMap.block[databaseId] = boxed({
      id: databaseId, type: root ? 'collection_view_page' : 'collection_view',
      version: 1, alive: true, parent_id: parentId, parent_table: 'block',
      collection_id: selected, view_ids: views.map(view => view.id),
      created_time: Date.parse(database.created_time), last_edited_time: Date.parse(database.last_edited_time),
      properties: { title: rich(database.title || source.title) },
      format: { page_icon: fileUrl(database.icon), page_cover: fileUrl(database.cover) }
    })
    recordMap.collection_query[selected] = {}
    const orderedViews = [views[index], ...views.filter((_, i) => i !== index)]
    for (const view of orderedViews) {
      const ids = root && view.id !== views[index].id ? [] : await this.viewRows(view.id, pages)
      const value = this.convertView(view, schema, ids, selected)
      // getAllPageIds currently reads double-wrapped page_sort. react-notion-x
      // uses getBlockValue and supports the same native wrapper.
      recordMap.collection_view[view.id] = boxed(boxed(value))
      if (!root || view.id === views[index].id) {
        recordMap.collection_query[selected][view.id] = queryResult(ids, view.type)
      }
    }
    // A site's config and Invisible pages may be absent from the chosen view.
    // Keep the complete scoped directory, as the existing site normalizer
    // applies the Published/Invisible policy after reading all collection rows.
    recordMap.collection_query[selected].__official_all_rows__ = queryResult([...pages.keys()])
    for (const [id, page] of pages) {
      recordMap.block[id] = boxed(await this.pageBlock(page, schema, selected, []))
    }
    this.addUsers(recordMap)
    return { databaseId, dataSourceId: selected, schema, pages, recordMap }
  }

  convertSchema(properties, root) {
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
      throw failure('NOTION_OFFICIAL_SCHEMA_INVALID')
    }
    const schema = {}
    for (const [name, property] of Object.entries(properties)) {
      const id = propertyId(property?.id)
      if (Object.hasOwn(schema, id) || !property.type) throw failure('NOTION_OFFICIAL_SCHEMA_INVALID')
      const type = { rich_text: 'text', people: 'person', status: 'select', formula: 'text', rollup: 'text' }[property.type] || property.type
      schema[id] = { name: property.name || name, type }
      if (['select', 'multi_select', 'status'].includes(property.type)) {
        schema[id].options = (property[property.type]?.options || []).map(option => ({
          id: option.id, value: option.name, color: option.color || 'default'
        }))
      }
      if (property.type === 'number') schema[id].number_format = property.number?.format || 'number'
    }
    if (Object.values(schema).filter(property => property.type === 'title').length !== 1) {
      throw failure('NOTION_OFFICIAL_SCHEMA_INVALID')
    }
    if (root) {
      for (const name of ['title', 'type', 'status', 'slug']) {
        const expected = this.propertyNames[name] || name
        if (!Object.values(schema).some(property => property.name === expected)) {
          throw failure('NOTION_OFFICIAL_SITE_SCHEMA_INVALID')
        }
      }
    }
    return schema
  }

  async viewRows(viewId, pages) {
    let queryId
    const refs = await this.paginate(async cursor => {
      if (!cursor) {
        const query = await this.request('POST', `/views/${viewId}/queries`, { data: {} })
        queryId = uuid(query.id)
        if (query.object !== 'view_query' || uuid(query.view_id) !== viewId) {
          throw failure('NOTION_OFFICIAL_VIEW_SCOPE_INVALID')
        }
        return query
      }
      const query = await this.request('GET', `/views/${viewId}/queries/${queryId}`, {
        params: { start_cursor: cursor, page_size: 100 }
      })
      // The snapshot's first response is a view_query. Subsequent pages are
      // ordinary lists scoped by the immutable view/query IDs in this URL;
      // they do not repeat id or view_id. Reject conflicting IDs if supplied.
      if (query.object !== 'list' ||
          (query.view_id !== undefined && uuid(query.view_id) !== viewId) ||
          (query.id !== undefined && uuid(query.id) !== queryId)) {
        throw failure('NOTION_OFFICIAL_VIEW_SCOPE_INVALID')
      }
      return query
    })
    const ids = refs.map(ref => uuid(ref.id))
    if (new Set(ids).size !== ids.length || ids.some(id => !pages.has(id))) {
      throw failure('NOTION_OFFICIAL_VIEW_SCOPE_INVALID')
    }
    return ids
  }

  convertView(view, schema, ids, collectionId) {
    const config = view.configuration || {}
    const properties = Array.isArray(config.properties)
      ? config.properties.map(property => ({
        property: propertyId(property.property_id), visible: property.visible !== false,
        width: property.width || 200
      })).filter(property => schema[property.property])
      : Object.keys(schema).map(property => ({ property, visible: true, width: 200 }))
    const format = { collection_id: collectionId }
    if (view.type === 'table') {
      format.table_properties = properties
      format.table_wrap = config.wrap_cells === true
    } else if (view.type === 'list') format.list_properties = properties
    else if (view.type === 'gallery') {
      format.gallery_properties = properties
      format.gallery_cover = config.cover || { type: 'page_cover' }
      format.gallery_cover_size = config.cover_size || 'medium'
      format.gallery_cover_aspect = config.cover_aspect || 'cover'
    }
    return {
      id: view.id, type: view.type, name: view.name || '', version: 1, alive: true,
      parent_id: collectionId, parent_table: 'collection', format, page_sort: ids,
      query2: { filter: view.filter || undefined, sort: view.sorts || [], group_by: '' }
    }
  }

  normalizeRichText(items, pages = new Map()) {
    if (!Array.isArray(items)) return []
    return items.map(item => {
      const normalized = { ...item, annotations: { ...DEFAULT_ANNOTATIONS, ...item.annotations } }
      if (item.type === 'mention') {
        if (item.mention?.type === 'user') this.rememberUser(item.mention.user?.id)
        const referenced = item.mention?.page?.id || item.mention?.database?.id
        if (referenced && !pages.has(uuid(referenced))) {
          return {
            ...normalized, type: 'text', text: { content: item.plain_text || '' },
            mention: undefined
          }
        }
      }
      return normalized
    })
  }

  rememberUser(id) {
    if (!id) return
    const normalized = uuid(id)
    this.users.set(normalized, {
      id: normalized, given_name: 'Notion user', family_name: '', profile_photo: null
    })
  }
  addUsers(recordMap) {
    for (const [id, user] of this.users) recordMap.notion_user[id] = boxed(user)
  }

  async propertyValue(property, pages = new Map()) {
    const { convertRichText } = await this.getConverters()
    const rich = value => convertRichText(this.normalizeRichText(value, pages))
    const text = value => value == null ? [] : [[String(value)]]
    const date = value => value ? [['‣', [['d', {
      type: 'date', start_date: value.start, ...(value.end ? { end_date: value.end } : {}),
      ...(value.time_zone ? { time_zone: value.time_zone } : {})
    }]]]] : []
    switch (property.type) {
      case 'title': return rich(property.title)
      case 'rich_text': return rich(property.rich_text)
      case 'select': return text(property.select?.name)
      case 'status': return text(property.status?.name)
      case 'multi_select': return text((property.multi_select || []).map(option => option.name).join(','))
      case 'date': return date(property.date)
      case 'people':
        return (property.people || []).map(person => {
          this.rememberUser(person.id)
          return ['‣', [['u', uuid(person.id)]]]
        })
      case 'number': return text(property.number)
      case 'checkbox': return text(property.checkbox ? 'Yes' : 'No')
      case 'url': return text(property.url)
      case 'email': return text(property.email)
      case 'phone_number': return text(property.phone_number)
      case 'created_time': return text(property.created_time)
      case 'last_edited_time': return text(property.last_edited_time)
      case 'created_by':
      case 'last_edited_by': return []
      case 'files': return text((property.files || []).map(file => file.name || '').join(','))
      case 'relation': return (property.relation || []).map(page => ['‣', [['p', uuid(page.id)]]])
      case 'formula': {
        const value = property.formula
        return value?.type === 'date' ? date(value.date) : text(value?.[value?.type])
      }
      case 'rollup': {
        const value = property.rollup
        if (value?.type === 'incomplete' || value?.type === 'unsupported') {
          throw failure('NOTION_OFFICIAL_PROPERTY_INCOMPLETE')
        }
        if (value?.type === 'array') {
          const values = await Promise.all(value.array.map(item => this.propertyValue(item, pages)))
          return values.flat()
        }
        return value?.type === 'date' ? date(value.date) : text(value?.[value?.type])
      }
      case 'unique_id': return text(property.unique_id
        ? `${property.unique_id.prefix || ''}${property.unique_id.number}` : null)
      default: throw failure('NOTION_OFFICIAL_PROPERTY_UNSUPPORTED')
    }
  }

  async pageBlock(page, schema, collectionId, children, pages = new Map()) {
    const { convertPageBlock } = await this.getConverters()
    const value = convertPageBlock({
      pageId: page.id, pageMap: { [page.id]: page }, blockMap: {},
      blockChildrenMap: { [page.id]: children }, parentMap: { [page.id]: collectionId }
    })
    if (!value) throw failure('NOTION_OFFICIAL_PAGE_INVALID')
    value.properties = {}
    for (const property of Object.values(page.properties || {})) {
      const id = propertyId(property.id)
      if (!schema[id]) throw failure('NOTION_OFFICIAL_SCHEMA_INVALID')
      if (property.has_more) throw failure('NOTION_OFFICIAL_PROPERTY_INCOMPLETE')
      value.properties[id] = await this.propertyValue(property, pages)
      if (property.type === 'title') value.properties.title = value.properties[id]
    }
    value.parent_id = collectionId
    value.parent_table = 'collection'
    value.content = children
    value.format = {
      ...value.format, page_icon: fileUrl(page.icon), page_cover: fileUrl(page.cover)
    }
    return value
  }

  async rootForPage(pageId) {
    for (const databaseId of this.roots) {
      const directory = await this.directory(databaseId, { root: true })
      if (directory.pages.has(pageId)) return directory
    }
    throw failure('NOTION_OFFICIAL_OUT_OF_SCOPE')
  }

  async getPage(rawId) {
    const pageId = uuid(rawId)
    if (this.roots.includes(pageId)) {
      return (await this.directory(pageId, { root: true })).recordMap
    }
    const directory = await this.rootForPage(pageId)
    const page = await this.request('GET', `/pages/${pageId}`)
    if (page.object !== 'page' || uuid(page.id) !== pageId || page.in_trash || page.archived ||
        page.parent?.type !== 'data_source_id' ||
        uuid(page.parent.data_source_id) !== directory.dataSourceId) {
      throw failure('NOTION_OFFICIAL_OUT_OF_SCOPE')
    }
    const recordMap = emptyRecordMap()
    const blockMap = {}
    const childrenMap = {}
    const parentMap = {}
    const nestedDirectories = []
    const seen = new Set()
    const walk = async (parentId, depth = 0) => {
      if (depth > 100 || seen.has(parentId)) throw failure('NOTION_OFFICIAL_BLOCK_TREE_INVALID')
      seen.add(parentId)
      const blocks = await this.paginate(cursor => this.request('GET', `/blocks/${parentId}/children`, {
        params: { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }
      }))
      childrenMap[parentId] = []
      for (const block of blocks) {
        const id = uuid(block.id)
        if (block.object !== 'block' || !SUPPORTED_BLOCKS.has(block.type)) {
          throw failure('NOTION_OFFICIAL_UNSUPPORTED_BLOCK', block.type)
        }
        if (!['page_id', 'block_id'].includes(block.parent?.type) ||
            uuid(block.parent[block.parent.type]) !== parentId) {
          throw failure('NOTION_OFFICIAL_OUT_OF_SCOPE')
        }
        if (block.type === 'synced_block' && block.synced_block?.synced_from) {
          throw failure('NOTION_OFFICIAL_EXTERNAL_SYNC_UNSUPPORTED')
        }
        if (blockMap[id]) throw failure('NOTION_OFFICIAL_BLOCK_TREE_INVALID')
        if (block.in_trash || block.archived) continue
        childrenMap[parentId].push(id)
        parentMap[id] = parentId
        blockMap[id] = { ...block, id }
        if (block.type === 'child_database') {
          nestedDirectories.push(await this.directory(id, { parentId }))
        } else if (block.type !== 'child_page' && (block.has_children || block.type === 'synced_block')) {
          await walk(id, depth + 1)
        }
      }
    }
    await walk(pageId)
    const { convertBlock } = await this.getConverters()
    recordMap.block[pageId] = boxed(await this.pageBlock(
      { ...page, id: pageId }, directory.schema, directory.dataSourceId,
      childrenMap[pageId] || [], directory.pages
    ))
    for (const block of Object.values(blockMap)) {
      if (block.type === 'child_database') continue
      const prepared = { ...block }
      const details = prepared[prepared.type]
      if (details?.rich_text) prepared[prepared.type] = {
        ...details, rich_text: this.normalizeRichText(details.rich_text, directory.pages)
      }
      if (prepared.type === 'link_preview') {
        prepared.type = 'bookmark'
        prepared.bookmark = { url: prepared.link_preview?.url || '', caption: [] }
      }
      const value = convertBlock({
        block: prepared, children: childrenMap[block.id] || [], blockMap,
        pageMap: { [pageId]: page }, parentMap
      })
      if (prepared.type === 'synced_block') {
        // Read only the children returned for the in-scope reference. Never
        // fetch an arbitrary synced_from target outside the granted tree.
        value.type = 'transclusion_container'
        delete value.format?.transclusion_reference_pointer
      }
      if (prepared.type === 'image') {
        value.properties.caption = (await this.getConverters()).convertRichText(
          this.normalizeRichText(prepared.image?.caption || [], directory.pages)
        )
      }
      recordMap.block[block.id] = boxed(value)
    }
    for (const nested of nestedDirectories) mergeRecordMap(recordMap, nested.recordMap)
    // Referenced rows need their title for react-notion-x links, but never their
    // content. Foreign mentions are rendered as the API's plain text instead.
    for (const block of Object.values(blockMap)) {
      const details = block[block.type]
      for (const item of details?.rich_text || []) {
        const reference = item.mention?.page?.id
        if (reference && directory.pages.has(uuid(reference))) {
          const id = uuid(reference)
          if (!recordMap.block[id]) recordMap.block[id] = directory.recordMap.block[id]
        }
      }
    }
    this.addUsers(recordMap)
    return recordMap
  }

  async getBlocks(rawIds) {
    if (!Array.isArray(rawIds)) throw failure('NOTION_OFFICIAL_ID_INVALID')
    const recordMap = emptyRecordMap()
    for (const rawId of rawIds) {
      const id = uuid(rawId)
      const directory = await this.rootForPage(id)
      recordMap.block[id] = directory.recordMap.block[id]
    }
    this.addUsers(recordMap)
    return { recordMap }
  }

  async getUsers(rawIds) {
    const ids = Array.isArray(rawIds) && rawIds[0] === 'u'
      ? [rawIds[1]] : Array.isArray(rawIds) ? rawIds : [rawIds]
    const notion_user = {}
    for (const rawId of ids) {
      const id = uuid(rawId)
      if (!this.users.has(id)) throw failure('NOTION_OFFICIAL_OUT_OF_SCOPE')
      notion_user[id] = boxed(this.users.get(id))
    }
    return { recordMapWithRoles: { notion_user } }
  }
}

module.exports = {
  OfficialNotionAPI, validateOfficialConfiguration, DEFAULT_API_VERSION,
  normalizeOfficialNotionId: uuid, officialTransport
}
