import { NotionAPI as NotionLibrary } from 'notion-client'
import { OfficialNotionAPI } from './OfficialNotionAPI.cjs'
import { convertBlock, convertPageBlock, convertRichText } from './officialConverters.mjs'
import BLOG from '@/blog.config'
import path from 'path'
import { RateLimiter } from './RateLimiter'

// 限流配置，打包编译阶段避免接口频繁，限制频率
const useRateLimiter = process.env.BUILD_MODE || process.env.EXPORT
const lockFilePath = path.resolve(process.cwd(), '.notion-api-lock')
const rateLimiter = new RateLimiter(50, lockFilePath)

const globalStore = { notion: null, inflight: new Map() }

function getRawNotion() {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('NOTION_TLS_VERIFICATION_REQUIRED')
  }
  const backend = BLOG.NOTION_SOURCE_BACKEND || 'unofficial'
  if (!['official', 'unofficial'].includes(backend)) {
    throw new Error('NOTION_SOURCE_BACKEND_INVALID')
  }
  if (backend === 'official') {
    if (!globalStore.notion) {
      globalStore.notion = new OfficialNotionAPI({
        token: BLOG.NOTION_API_TOKEN,
        rootPageIds: BLOG.NOTION_PAGE_ID,
        dataSourceId: BLOG.NOTION_DATA_SOURCE_ID,
        apiVersion: BLOG.NOTION_API_VERSION,
        viewIndex: BLOG.NOTION_INDEX,
        propertyNames: BLOG.NOTION_PROPERTY_NAME,
        // Resolve the ESM-only converters as static dependencies before the
        // CJS reader runs. Its dynamic fallback is for standalone Node usage.
        converters: { convertBlock, convertPageBlock, convertRichText }
      })
    }
    return globalStore.notion
  }
  if (process.env.NODE_ENV === 'production' &&
      (typeof BLOG.NOTION_TOKEN_V2 !== 'string' || !BLOG.NOTION_TOKEN_V2.trim())) {
    throw new Error('PRIVATE_NOTION_CREDENTIAL_REQUIRED')
  }
  if (!globalStore.notion) {
    const apiUrl = new URL(BLOG.API_BASE_URL || 'https://www.notion.so/api/v3')
    if (apiUrl.protocol !== 'https:') throw new Error('NOTION_HTTPS_REQUIRED')
    globalStore.notion = new NotionLibrary({
      apiBaseUrl: BLOG.API_BASE_URL || 'https://www.notion.so/api/v3',
      activeUser: BLOG.NOTION_ACTIVE_USER || null,
      authToken: BLOG.NOTION_TOKEN_V2 || null,
      userTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      kyOptions: {
        mode: 'cors',
        hooks: {
          beforeRequest: [
            (request) => {
              const url = request.url.toString()
              if (url.includes('/api/v3/syncRecordValues')) {
                return new Request(
                  url.replace('/api/v3/syncRecordValues', '/api/v3/syncRecordValuesMain'),
                  request
                )
              }
              return request
            }
          ]
        }
      }
    })
  }
  return globalStore.notion
}

async function callNotion(methodName, ...args) {
  const notion = getRawNotion()
  const original = notion[methodName]
  if (typeof original !== 'function') throw new Error(`${methodName} is not a function`)

  const key = `${methodName}-${JSON.stringify(args)}`

  if (globalStore.inflight.has(key)) return globalStore.inflight.get(key)

  const execute = async () => await original.apply(notion, args)
  const requestPromise = useRateLimiter
    ? rateLimiter.enqueue(key, execute)
    : execute()
  const promise = requestPromise.finally(() => globalStore.inflight.delete(key))

  globalStore.inflight.set(key, promise)
  return promise
}

export const notionAPI = {
  getPage: (...args) => callNotion('getPage', ...args),
  getBlocks: (...args) => callNotion('getBlocks', ...args),
  getUsers: (...args) => callNotion('getUsers', ...args),
  __call: callNotion
}

export default notionAPI
