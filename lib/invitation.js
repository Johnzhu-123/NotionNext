const crypto = require('crypto')
const {
  SAFE_ALPHABET,
  INVITATION_PREFIXES,
  normalizeInviteCode,
  isLegacyInviteCode
} = require('./invitations/format')

/**
 * A code's format is not proof that it was issued. Only the persistent
 * invitation registry can authorize a code or bind it to an account.
 */
function hashInviteCode(rawCode) {
  const code = normalizeInviteCode(rawCode)
  if (!code) {
    const error = new Error('邀请码格式错误')
    error.code = 'INVALID_INVITE_FORMAT'
    throw error
  }
  return crypto.createHash('sha256').update(code, 'utf8').digest('hex')
}

/**
 * Generate 32 independent, unbiased base-31 characters (about 158 bits).
 * No signature, shared password, or default signing secret authorizes it.
 */
function generateInviteCode(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('邀请码生成参数必须是对象')
  }
  const prefix = String(options.prefix || 'YJYS').toUpperCase()
  if (!INVITATION_PREFIXES.includes(prefix)) {
    throw new Error('仅支持 YJYS 或 LINUXDO 邀请码前缀')
  }
  if (
    ['secret', 'payloadLength', 'sigLength'].some(key =>
      Object.prototype.hasOwnProperty.call(options, key)
    )
  ) {
    throw new Error('旧签名生成参数已停用，请使用服务端发行清单')
  }
  const characters = Array.from(
    { length: 32 },
    () => SAFE_ALPHABET[crypto.randomInt(SAFE_ALPHABET.length)]
  ).join('')
  return `${prefix}-${characters.match(/.{8}/g).join('-')}`
}

module.exports = {
  SAFE_ALPHABET,
  INVITATION_PREFIXES,
  normalizeInviteCode,
  isLegacyInviteCode,
  hashInviteCode,
  generateInviteCode
}
