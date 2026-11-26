import BLOG from '@/blog.config'
import algoliasearch from 'algoliasearch'

let algoliaIndex

function getAlgoliaIndex() {
  // Administration and indexing only run on the server. Loading shared post
  // utilities in a browser or an unconfigured deployment must not initialize it.
  if (
    typeof window !== 'undefined' ||
    !BLOG.ALGOLIA_APP_ID ||
    !BLOG.ALGOLIA_ADMIN_APP_KEY ||
    !BLOG.ALGOLIA_INDEX
  )
    return null
  if (!algoliaIndex) {
    algoliaIndex = algoliasearch(
      BLOG.ALGOLIA_APP_ID,
      BLOG.ALGOLIA_ADMIN_APP_KEY
    ).initIndex(BLOG.ALGOLIA_INDEX)
  }
  return algoliaIndex
}

/** Search uses the same deliberately public metadata as article lists. */
export function publicSearchRecord(post) {
  if (
    !post ||
    !['Post', 'Page'].includes(post.type) ||
    post.status !== 'Published' ||
    post.password ||
    typeof post.id !== 'string' ||
    !post.id ||
    typeof post.slug !== 'string' ||
    !post.slug
  )
    return null
  const record = { objectID: post.id }
  for (const key of [
    'title',
    'slug',
    'summary',
    'pageCover',
    'lastEditedDate'
  ]) {
    if (typeof post[key] === 'string') record[key] = post[key]
  }
  for (const key of ['category', 'tags']) {
    if (typeof post[key] === 'string') record[key] = post[key]
    else if (Array.isArray(post[key]))
      record[key] = post[key].filter(value => typeof value === 'string')
  }
  return record
}

/** Replacing the snapshot also removes historic body fields and orphan rows. */
export async function generateAlgoliaSearch({ allPages } = {}) {
  const index = getAlgoliaIndex()
  if (!index || !Array.isArray(allPages)) return
  const records = allPages.map(publicSearchRecord).filter(Boolean)
  // saveObject updates alone would leave removed posts from the former full
  // text index searchable. safe waits for the metadata snapshot to be ready.
  await index.replaceAllObjects(records, { safe: true }).wait()
}

export async function checkDataFromAlgolia(props) {
  await generateAlgoliaSearch(props)
}

/** Individual regeneration can never publish private content or hidden rows. */
export async function uploadDataToAlgolia(post) {
  const index = getAlgoliaIndex()
  const record = publicSearchRecord(post)
  if (!index || !record) return
  // saveObject replaces the object; partial updates would retain old content.
  await index.saveObject(record).wait()
}
