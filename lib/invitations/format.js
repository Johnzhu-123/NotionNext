// Shared with browser/Edge code. Keep this module free of Node imports and
// server configuration; it describes syntax, never issuance or authorization.
const SAFE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
const INVITATION_PREFIXES = Object.freeze(['YJYS', 'LINUXDO'])
const MAX_INVITATION_INPUT_LENGTH = 256
const characters = `[${SAFE_ALPHABET}]`
const canonicalPattern = new RegExp(
  `^(YJYS|LINUXDO)-(?:${characters}{4}-${characters}{4}|${characters}{8}-${characters}{8}-${characters}{8}-${characters}{8})$`
)
const compactCharacters = new RegExp(`^${characters}+$`)

/**
 * Return a canonical code or null. Case, whitespace, and omitted hyphens are
 * tolerated; partial signatures, arbitrary prefixes and variable lengths are
 * rejected. Legacy 4-4 codes still need an explicit issuance record.
 */
function normalizeInviteCode(rawCode) {
  if (
    typeof rawCode !== 'string' ||
    rawCode.length === 0 ||
    rawCode.length > MAX_INVITATION_INPUT_LENGTH ||
    !/^[A-Za-z0-9\s-]+$/.test(rawCode)
  ) {
    return null
  }
  const clean = rawCode.replace(/\s+/g, '').toUpperCase()
  if (clean.includes('-')) {
    return canonicalPattern.test(clean) ? clean : null
  }
  const prefix = INVITATION_PREFIXES.find(value => clean.startsWith(value))
  if (!prefix) return null
  const value = clean.slice(prefix.length)
  if (!compactCharacters.test(value)) return null
  if (value.length === 8) {
    return `${prefix}-${value.slice(0, 4)}-${value.slice(4)}`
  }
  if (value.length === 32) {
    return `${prefix}-${value.match(/.{8}/g).join('-')}`
  }
  return null
}

function isLegacyInviteCode(rawCode) {
  const code = normalizeInviteCode(rawCode)
  return Boolean(code && code.split('-').length === 3)
}

module.exports = {
  SAFE_ALPHABET,
  INVITATION_PREFIXES,
  MAX_INVITATION_INPUT_LENGTH,
  normalizeInviteCode,
  isLegacyInviteCode
}
