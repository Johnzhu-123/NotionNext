/**
 * Parse a Software Catalog child_database from an OfficialNotionAPI recordMap
 * into a clean, serializable array of software items with resolved internal
 * tutorial links (via Relation -> allPages slug lookup).
 */

function normalizeId(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/-/g, '').toLowerCase()
}

function readPlainText(richText) {
  if (!Array.isArray(richText)) return ''
  return richText
    .map(seg => {
      if (typeof seg === 'string') return seg
      if (Array.isArray(seg) && typeof seg[0] === 'string') return seg[0]
      return ''
    })
    .join('')
    .trim()
}

function readRelationIds(richText) {
  if (!Array.isArray(richText)) return []
  const ids = []
  for (const seg of richText) {
    if (!Array.isArray(seg) || seg[0] !== '‣' || !Array.isArray(seg[1])) continue
    for (const dec of seg[1]) {
      if (Array.isArray(dec) && dec[0] === 'p' && typeof dec[1] === 'string') {
        ids.push(dec[1])
      }
    }
  }
  return ids
}

function readDateStart(richText) {
  if (!Array.isArray(richText)) return ''
  for (const seg of richText) {
    if (!Array.isArray(seg) || seg[0] !== '‣' || !Array.isArray(seg[1])) continue
    for (const dec of seg[1]) {
      if (Array.isArray(dec) && dec[0] === 'd' && dec[1]?.start_date) {
        return String(dec[1].start_date)
      }
    }
  }
  return ''
}

function safeHref(url) {
  if (typeof url !== 'string') return ''
  const trimmed = url.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
  } catch {
    return ''
  }
  return ''
}

function parseSoftwareCatalogRecordMap(recordMap, allPages = []) {
  if (!recordMap || typeof recordMap !== 'object') return []
  const collections = recordMap.collection || {}
  const blocks = recordMap.block || {}

  // Build id -> { slug, title } map from curated site pages (Published / Invisible)
  const pageById = new Map()
  for (const p of allPages || []) {
    if (!p?.id || !p?.slug) continue
    if (!['Published', 'Invisible'].includes(p.status)) continue
    pageById.set(normalizeId(p.id), {
      slug: String(p.slug).replace(/^\/+/, ''),
      title: p.title || ''
    })
  }

  // Locate the Software Catalog collection by its required schema properties
  let targetCollectionId = null
  let schemaByName = null
  for (const [colId, boxed] of Object.entries(collections)) {
    const col = boxed?.value || boxed
    const schema = col?.schema
    if (!schema || typeof schema !== 'object') continue
    const byName = {}
    for (const [propId, def] of Object.entries(schema)) {
      if (def?.name) byName[def.name] = propId
    }
    if (byName.name && byName.os && byName.category) {
      targetCollectionId = colId
      schemaByName = byName
      break
    }
  }
  if (!targetCollectionId || !schemaByName) return []

  const normColId = normalizeId(targetCollectionId)
  const readProp = (props, name) => {
    const key = schemaByName[name]
    if (!key) return null
    return props?.[key] ?? (name === 'name' ? props?.title : null)
  }

  const items = []
  for (const [blockId, boxed] of Object.entries(blocks)) {
    const val = boxed?.value || boxed
    if (!val || val.type !== 'page') continue
    if (normalizeId(val.parent_id) !== normColId) continue
    const props = val.properties || {}
    const name = readPlainText(readProp(props, 'name') || props.title)
    if (!name) continue

    const os = readPlainText(readProp(props, 'os')) || 'Windows'
    const category = readPlainText(readProp(props, 'category')) || '其他'
    const family = readPlainText(readProp(props, 'family')) || category
    const baiduUrl = safeHref(readPlainText(readProp(props, 'baidu_url')))
    const quarkUrl = safeHref(readPlainText(readProp(props, 'quark_url')))
    const officialUrl = safeHref(readPlainText(readProp(props, 'official_url')))
    const courseUrl = safeHref(readPlainText(readProp(props, 'course_url')))
    const courseLabel = readPlainText(readProp(props, 'course_label'))
    const verifyStatus = readPlainText(readProp(props, 'verify_status')) || '已核验'
    const sortRaw = Number(readPlainText(readProp(props, 'sort_order')))
    const sortOrder = Number.isFinite(sortRaw) ? sortRaw : 9999
    const lastChecked = readDateStart(readProp(props, 'last_checked'))

    // Resolve Relation -> internal site tutorial link (/article/<slug> or /<slug>)
    let tutorialHref = ''
    let tutorialTitle = ''
    const relIds = readRelationIds(readProp(props, 'tutorial'))
    for (const rid of relIds) {
      const target = pageById.get(normalizeId(rid))
      if (target?.slug) {
        tutorialHref = target.slug.startsWith('http')
          ? ''
          : `/article/${target.slug.replace(/^article\//i, '')}`
        tutorialTitle = target.title || ''
        break
      }
    }
    if (!tutorialHref) {
      tutorialHref = safeHref(readPlainText(readProp(props, 'tutorial_url')))
    }

    items.push({
      id: blockId,
      name,
      os,
      category,
      family,
      baiduUrl,
      quarkUrl,
      officialUrl,
      tutorialHref,
      tutorialTitle,
      courseUrl,
      courseLabel,
      verifyStatus,
      sortOrder,
      lastChecked
    })
  }

  items.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'zh-CN'))
  return items
}

module.exports = {
  parseSoftwareCatalogRecordMap
}
