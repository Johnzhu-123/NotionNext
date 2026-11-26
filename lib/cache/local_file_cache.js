import fs from 'fs'

const path = require('path')
// 文件缓存持续10秒
const cacheInvalidSeconds = 1000000000 * 1000
// 文件名
const jsonFile = path.resolve('./data.json')

export function getCache(key) {
  const exist = fs.existsSync(jsonFile)
  if (!exist) return null
  const data = fs.readFileSync(jsonFile)
  let json = null
  if (!data) return null
  try {
    json = JSON.parse(data)
  } catch (error) {
    console.error('读取JSON缓存文件失败')
    return null
  }
  // 缓存超过有效期就作废
  const writtenAt = Number(json[key + '_expire_time'])
  const customSeconds = Number(json[key + '_ttl_seconds'])
  const duration = Number.isFinite(customSeconds) && customSeconds > 0
    ? customSeconds * 1000
    : cacheInvalidSeconds
  if (!Number.isFinite(writtenAt) || writtenAt + duration <= Date.now()) {
    return null
  }
  return json[key]
}

/**
 * 并发请求写文件异常； Vercel生产环境不支持写文件。
 * @param key
 * @param data
 * @returns {Promise<null>}
 */
export function setCache(key, data, customCacheTime) {
  const exist = fs.existsSync(jsonFile)
  const json = exist ? JSON.parse(fs.readFileSync(jsonFile)) : {}
  json[key] = data
  json[key + '_expire_time'] = new Date().getTime()
  if (Number.isFinite(customCacheTime) && customCacheTime > 0) {
    json[key + '_ttl_seconds'] = customCacheTime
  } else {
    delete json[key + '_ttl_seconds']
  }
  fs.writeFileSync(jsonFile, JSON.stringify(json))
}

export function delCache(key) {
  const exist = fs.existsSync(jsonFile)
  const json = exist ? JSON.parse(fs.readFileSync(jsonFile)) : {}
  delete json[key]
  delete json[key + '_expire_time']
  delete json[key + '_ttl_seconds']
  fs.writeFileSync(jsonFile, JSON.stringify(json))
}

/**
 * 清理缓存
 */
export function cleanCache() {
  const json = {}
  fs.writeFileSync(jsonFile, JSON.stringify(json))
}

export default { getCache, setCache, delCache }
