const paidContentFields = new Set([
  'blockMap',
  'recordMap',
  'block',
  'content',
  'contentText',
  'pageContent',
  'articleContent',
  'markdown',
  'results',
  'toc',
  'softwareCatalog'
])

function isServerSecretKey(key) {
  return (
    (/^INVITATION_(?:STORE|REDIS|D1)_/i.test(key) &&
      key !== 'INVITATION_STORE_URL') ||
    /^(?:UPSTASH_REDIS|KV)_/i.test(key) ||
    /(?:SECRET|PASSWORD|PASSWD|PRIVATE[_-]?KEY|ADMIN.*KEY|(?:^|_)(?:TOKEN|API_KEY)(?:_|$))/i.test(
      key
    ) ||
    /^(?:NEXT_PUBLIC_)?(?:REDIS_URL|AI_SUMMARY_KEY|MAILCHIMP_API_KEY|INVITATION_CODE)$/i.test(
      key
    ) ||
    /^(?:UPSTASH_REDIS|KV)_(?:REST_API_URL|REST_API_TOKEN|URL)$/i.test(key) ||
    /^INVITATION_(?:ADMIN|LEGACY)_USER_IDS$/i.test(key)
  )
}

function copyPublicValue(value, keepBody = false) {
  if (Array.isArray(value))
    return value.map(item => copyPublicValue(item, keepBody))
  if (!value || typeof value !== 'object') return value
  const result = {}
  for (const [key, item] of Object.entries(value)) {
    if (
      ['__proto__', 'constructor', 'prototype'].includes(key) ||
      isServerSecretKey(key)
    )
      continue
    if (!keepBody && paidContentFields.has(key)) continue
    result[key] = copyPublicValue(item, keepBody)
  }
  return result
}

/** Public lists contain metadata, never paid blocks, search snippets or secrets. */
function sanitizePublicProps(props) {
  if (!props || typeof props !== 'object') return {}
  const result = {}
  for (const [key, value] of Object.entries(props)) {
    if (
      ['allPages', '__proto__', 'constructor', 'prototype'].includes(key) ||
      isServerSecretKey(key)
    )
      continue
    const isPublishedNotice =
      key === 'notice' &&
      value?.type === 'Notice' &&
      value?.status === 'Published'
    result[key] = copyPublicValue(value, isPublishedNotice)
  }
  return result
}

function sanitizeServerConfig(config) {
  const result = copyPublicValue(config, true)
  // Preserve the existing private article-lock UI's MD5 hash, never plaintext
  // passwords or any similarly named configuration/credential field.
  const password = config?.post?.password
  if (
    result?.post &&
    typeof password === 'string' &&
    /^[a-f0-9]{32}$/i.test(password)
  ) {
    result.post.password = password
  }
  return result
}

function filterPublicPosts(posts, keyword) {
  const query = typeof keyword === 'string' ? keyword.trim().toLowerCase() : ''
  if (!query) return []
  return (posts || [])
    .filter(post => {
      if (post?.type !== 'Post' || post?.status !== 'Published') return false
      const text = [post.title, post.summary, post.tags, post.category]
        .map(value => (Array.isArray(value) ? value.join(' ') : value || ''))
        .join(' ')
        .toLowerCase()
      return text.includes(query)
    })
    .map(post => copyPublicValue(post))
}

module.exports = {
  sanitizePublicProps,
  sanitizeServerConfig,
  filterPublicPosts
}
