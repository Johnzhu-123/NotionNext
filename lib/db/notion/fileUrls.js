function isPresignedFileUrl(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) &&
      [...url.searchParams.keys()].some(key => /^(x-amz-signature|signature|sig|token)$/i.test(key))
  } catch { return false }
}
module.exports = { isPresignedFileUrl }
