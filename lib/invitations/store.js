/*
 * Authoritative invitation storage. This module also runs in Next middleware:
 * keep Node-only packages and client configuration out of it.
 */
const DEFAULT_NAMESPACE = 'notionnext:invites:v2'
const RESERVATION_SECONDS = 30 * 60

class InvitationStoreError extends Error {
  constructor(code) {
    super(code)
    this.name = 'InvitationStoreError'
    this.code = code
  }
}

function fail(code) {
  throw new InvitationStoreError(code)
}

function isHash(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function isUserId(value) {
  return typeof value === 'string' && /^user_[A-Za-z0-9_-]{1,128}$/.test(value)
}

function isLegacyExternalId(value) {
  // Keep provider IDs as strings: Number would round large decimal IDs.
  return typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value)
}

function legacyExternalKey(externalId) {
  if (!isLegacyExternalId(externalId)) fail('INVITATION_INVALID_ENTITLEMENTS')
  return `linux_do:${externalId}`
}

function isAdminUser(userId) {
  if (!isUserId(userId)) return false
  return (process.env.INVITATION_ADMIN_USER_IDS || '')
    .split(',')
    .map(value => value.trim())
    .includes(userId)
}

function readConfig() {
  const redisUrl =
    process.env.INVITATION_REDIS_REST_URL || process.env.UPSTASH_REDIS_REST_URL
  const redisToken =
    process.env.INVITATION_REDIS_REST_TOKEN ||
    process.env.UPSTASH_REDIS_REST_TOKEN
  const backend =
    process.env.INVITATION_STORE_BACKEND ||
    (redisUrl || redisToken ? 'redis' : 'd1')
  if (backend === 'redis') {
    const namespace =
      process.env.INVITATION_STORE_NAMESPACE || DEFAULT_NAMESPACE
    if (!redisUrl || !redisToken || !/^[A-Za-z0-9:_-]{1,80}$/.test(namespace)) {
      fail('INVITATION_STORE_UNCONFIGURED')
    }
    let url
    try {
      url = new URL(redisUrl)
    } catch {
      fail('INVITATION_STORE_UNCONFIGURED')
    }
    const localTest =
      process.env.NODE_ENV !== 'production' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (
      (url.protocol !== 'https:' && !(localTest && url.protocol === 'http:')) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      fail('INVITATION_STORE_UNCONFIGURED')
    }
    return {
      backend,
      url: url.href.replace(/\/$/, ''),
      token: redisToken,
      namespace
    }
  }
  if (backend === 'd1') {
    const account = process.env.INVITATION_D1_ACCOUNT_ID
    const database = process.env.INVITATION_D1_DATABASE_ID
    const token = process.env.INVITATION_D1_API_TOKEN
    if (
      !account ||
      !/^[a-f0-9]{32}$/i.test(account) ||
      !database ||
      !/^[a-f0-9-]{36}$/i.test(database) ||
      !token
    ) {
      fail('INVITATION_STORE_UNCONFIGURED')
    }
    return {
      backend,
      url: `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`,
      token
    }
  }
  fail('INVITATION_STORE_UNCONFIGURED')
}

// Do not return the config: callers must never serialize storage credentials.
function validateConfig() {
  readConfig()
  return true
}

async function request(config, body) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    fail('INVITATION_TLS_VERIFICATION_REQUIRED')
  }
  if (config.backend === 'd1' && Array.isArray(body)) {
    // The public D1 REST API accepts one {sql, params} object. Do not infer the
    // transactional semantics of the Workers binding's batch() from this API.
    const results = []
    for (const statement of body)
      results.push(...(await request(config, statement)))
    return results
  }
  let response
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(8000)
    })
    if (!response.ok) fail('INVITATION_STORE_UNAVAILABLE')
    const data = await response.json()
    if (config.backend === 'redis') {
      if (
        !data ||
        data.error ||
        !Object.prototype.hasOwnProperty.call(data, 'result')
      ) {
        fail('INVITATION_STORE_UNAVAILABLE')
      }
      return data.result
    }
    if (
      data?.success !== true ||
      !Array.isArray(data.result) ||
      data.result.some(
        item => item.success !== true || !Array.isArray(item.results)
      )
    ) {
      fail('INVITATION_STORE_UNAVAILABLE')
    }
    return data.result
  } catch {
    // Network errors and provider bodies can contain credential-bearing URLs.
    fail('INVITATION_STORE_UNAVAILABLE')
  }
}

function redisKeys(config, tokenHash) {
  // All Lua keys share a Redis Cluster hash slot.
  const root = `${config.namespace}:{invitations}`
  return {
    issued: `${root}:issued`,
    users: `${root}:users`,
    legacyEntitlements: `${root}:legacy:entitlements`,
    legacyClaims: `${root}:legacy:claims`,
    legacyUsers: `${root}:legacy:users`,
    reservation: `${root}:reservation:${tokenHash || ''}`,
    rate: `${root}:rate:`
  }
}

function parseRecord(value) {
  if (value === null || value === undefined) return null
  try {
    return typeof value === 'string' ? JSON.parse(value) : value
  } catch {
    fail('INVITATION_STORE_UNAVAILABLE')
  }
}

function reservationRecord(value) {
  const record = parseRecord(value)
  if (record === null) return null
  if (
    !isHash(record?.codeHash) ||
    typeof record.batchId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(record.batchId) ||
    !Number.isSafeInteger(record.expiresAt) ||
    record.expiresAt <= Date.now()
  ) {
    fail('INVITATION_STORE_UNAVAILABLE')
  }
  return {
    codeHash: record.codeHash,
    batchId: record.batchId,
    expiresAt: record.expiresAt
  }
}

function userRecord(row) {
  if (!row || row.revokedAt || row.revoked_at) return null
  const userId = row.userId || row.user_id
  const kind = row.kind
  const createdAt = Number(row.createdAt || row.created_at)
  const codeHash = row.codeHash || row.code_hash || undefined
  if (
    !isUserId(userId) ||
    !['invite', 'legacy'].includes(kind) ||
    !Number.isSafeInteger(createdAt) ||
    createdAt <= 0 ||
    (kind === 'invite' && !isHash(codeHash))
  ) {
    fail('INVITATION_STORE_UNAVAILABLE')
  }
  return { userId, kind, createdAt, ...(codeHash ? { codeHash } : {}) }
}

async function getUserAccess(userId) {
  if (!isUserId(userId)) return null
  if (isAdminUser(userId)) return { userId, kind: 'admin' }
  const config = readConfig()
  if (config.backend === 'redis') {
    const keys = redisKeys(config)
    const script = `local raw = redis.call('HGET', KEYS[1], ARGV[1])
      if not raw then return nil end
      local user = cjson.decode(raw)
      if user.revokedAt then return nil end
      if user.kind == 'invite' then
        local issued = redis.call('HGET', KEYS[2], user.codeHash)
        if not issued then return nil end
        local code = cjson.decode(issued)
        if code.revokedAt or code.redeemedBy ~= ARGV[1] then return nil end
      end
      return raw`
    const row = parseRecord(
      await request(config, [
        'EVAL',
        script,
        2,
        keys.users,
        keys.issued,
        userId
      ])
    )
    const user = userRecord(row)
    if (user && user.userId !== userId) fail('INVITATION_STORE_UNAVAILABLE')
    return user
  }
  const result = await request(config, [
    {
      sql: `SELECT u.user_id, u.kind, u.created_at, u.code_hash, u.revoked_at
      FROM invitation_users u LEFT JOIN invitation_codes c ON c.hash = u.code_hash
      WHERE u.user_id = ? AND (u.kind = 'legacy' OR
        (c.revoked_at IS NULL AND c.redeemed_by = u.user_id)) LIMIT 1`,
      params: [userId]
    }
  ])
  return userRecord(result[0]?.results[0])
}

const ISSUE_SCRIPT = `
local added = 0
for i = 1, #ARGV, 2 do
  local current = redis.call('HGET', KEYS[1], ARGV[i])
  if current then
    local old = cjson.decode(current)
    local new = cjson.decode(ARGV[i + 1])
    if old.batchId ~= new.batchId or old.legacy ~= new.legacy then
      return {'CONFLICT'}
    end
  end
end
for i = 1, #ARGV, 2 do
  added = added + redis.call('HSETNX', KEYS[1], ARGV[i], ARGV[i + 1])
end
return {'OK', added}
`

function validateIssued(records) {
  if (!Array.isArray(records) || records.length < 1 || records.length > 2000) {
    fail('INVITATION_INVALID_BATCH')
  }
  const seen = new Set()
  return records.map(record => {
    if (
      !isHash(record?.hash) ||
      seen.has(record.hash) ||
      typeof record.batchId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(record.batchId) ||
      !Number.isSafeInteger(record.issuedAt) ||
      record.issuedAt <= 0 ||
      typeof record.legacy !== 'boolean'
    ) {
      fail('INVITATION_INVALID_BATCH')
    }
    seen.add(record.hash)
    return {
      hash: record.hash,
      batchId: record.batchId,
      issuedAt: record.issuedAt,
      legacy: record.legacy
    }
  })
}

async function issueInvites(input) {
  const records = validateIssued(input)
  const config = readConfig()
  let added = 0
  if (config.backend === 'redis') {
    const keys = redisKeys(config)
    const args = records.flatMap(record => [
      record.hash,
      JSON.stringify(record)
    ])
    const result = await request(config, [
      'EVAL',
      ISSUE_SCRIPT,
      1,
      keys.issued,
      ...args
    ])
    if (result?.[0] === 'CONFLICT') fail('INVITATION_BATCH_CONFLICT')
    if (result?.[0] !== 'OK' || result.length !== 2 || !isCount(result[1])) {
      fail('INVITATION_STORE_UNAVAILABLE')
    }
    added = result[1]
  } else {
    // Stay below D1's per-statement binding limit. Retry is safe after a partial
    // network failure: inserts never overwrite a code's reservation or owner.
    for (let offset = 0; offset < records.length; offset += 80) {
      const chunk = records.slice(offset, offset + 80)
      const before = await request(config, [
        {
          sql: `SELECT hash, batch_id, legacy FROM invitation_codes WHERE hash IN (${chunk.map(() => '?').join(',')})`,
          params: chunk.map(record => record.hash)
        }
      ])
      for (const row of before[0].results) {
        const record = chunk.find(item => item.hash === row.hash)
        if (
          row.batch_id !== record.batchId ||
          Boolean(row.legacy) !== record.legacy
        ) {
          fail('INVITATION_BATCH_CONFLICT')
        }
      }
      const statements = []
      for (let start = 0; start < chunk.length; start += 20) {
        const group = chunk.slice(start, start + 20)
        statements.push({
          sql: `INSERT INTO invitation_codes (hash, batch_id, issued_at, legacy) VALUES ${group.map(() => '(?,?,?,?)').join(',')} ON CONFLICT(hash) DO NOTHING RETURNING hash`,
          params: group.flatMap(record => [
            record.hash,
            record.batchId,
            record.issuedAt,
            Number(record.legacy)
          ])
        })
      }
      const result = await request(config, statements)
      added += result.reduce((count, item) => count + item.results.length, 0)
      const after = await request(config, [
        {
          sql: `SELECT hash, batch_id, legacy FROM invitation_codes WHERE hash IN (${chunk.map(() => '?').join(',')})`,
          params: chunk.map(record => record.hash)
        }
      ])
      if (after[0].results.length !== chunk.length)
        fail('INVITATION_STORE_UNAVAILABLE')
      for (const row of after[0].results) {
        const record = chunk.find(item => item.hash === row.hash)
        if (
          row.batch_id !== record.batchId ||
          Boolean(row.legacy) !== record.legacy
        ) {
          fail('INVITATION_BATCH_CONFLICT')
        }
      }
    }
  }
  if (!isCount(added) || added > records.length)
    fail('INVITATION_STORE_UNAVAILABLE')
  return { added, existing: records.length - added, total: records.length }
}

const RESERVE_SCRIPT = `
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then return {'UNAVAILABLE'} end
local code = cjson.decode(raw)
local now = tonumber(ARGV[3])
if code.redeemedBy or code.revokedAt then return {'UNAVAILABLE'} end
if code.reservedUntil and code.reservedUntil > now and code.reservedFor ~= ARGV[2] then
  return {'UNAVAILABLE'}
end
local existing = redis.call('GET', KEYS[2])
if existing then
  local reservation = cjson.decode(existing)
  if reservation.codeHash ~= ARGV[1] then return {'UNAVAILABLE'} end
end
local expiresAt = now + tonumber(ARGV[4]) * 1000
code.reservedFor = ARGV[2]
code.reservedUntil = expiresAt
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(code))
local reservation = {codeHash = ARGV[1], batchId = code.batchId, expiresAt = expiresAt}
redis.call('SET', KEYS[2], cjson.encode(reservation), 'EX', ARGV[4])
return {'OK', cjson.encode(reservation)}
`

async function reserveInvite(codeHash, tokenHash) {
  if (!isHash(codeHash) || !isHash(tokenHash)) fail('INVITATION_INVALID_CODE')
  const config = readConfig()
  const now = Date.now()
  if (config.backend === 'redis') {
    const keys = redisKeys(config, tokenHash)
    const result = await request(config, [
      'EVAL',
      RESERVE_SCRIPT,
      2,
      keys.issued,
      keys.reservation,
      codeHash,
      tokenHash,
      now,
      RESERVATION_SECONDS
    ])
    if (result?.[0] !== 'OK') fail('INVITATION_UNAVAILABLE')
    const reservation = reservationRecord(result[1])
    if (!reservation || reservation.codeHash !== codeHash)
      fail('INVITATION_STORE_UNAVAILABLE')
    return reservation
  }
  const result = await request(config, [
    {
      sql: `UPDATE invitation_codes SET reserved_hash = ?, reserved_until = ?
      WHERE hash = ? AND redeemed_by IS NULL AND revoked_at IS NULL
      AND (reserved_until IS NULL OR reserved_until <= ? OR reserved_hash = ?)
      RETURNING hash, batch_id, reserved_until`,
      params: [
        tokenHash,
        now + RESERVATION_SECONDS * 1000,
        codeHash,
        now,
        tokenHash
      ]
    }
  ])
  const row = result[0]?.results[0]
  if (!row) fail('INVITATION_UNAVAILABLE')
  return reservationRecord({
    codeHash: row.hash,
    batchId: row.batch_id,
    expiresAt: row.reserved_until
  })
}

const RESERVATION_SCRIPT = `
local raw = redis.call('GET', KEYS[2])
if not raw then return nil end
local reservation = cjson.decode(raw)
local issued = redis.call('HGET', KEYS[1], reservation.codeHash)
if not issued then return nil end
local code = cjson.decode(issued)
if code.redeemedBy or code.revokedAt or code.reservedFor ~= ARGV[1]
  or not code.reservedUntil or code.reservedUntil <= tonumber(ARGV[2]) then return nil end
return raw
`

async function getReservation(tokenHash) {
  if (!isHash(tokenHash)) return null
  const config = readConfig()
  if (config.backend === 'redis') {
    const keys = redisKeys(config, tokenHash)
    return reservationRecord(
      await request(config, [
        'EVAL',
        RESERVATION_SCRIPT,
        2,
        keys.issued,
        keys.reservation,
        tokenHash,
        Date.now()
      ])
    )
  }
  const result = await request(config, [
    {
      sql: `SELECT hash, batch_id, reserved_until FROM invitation_codes
      WHERE reserved_hash = ? AND reserved_until > ? AND redeemed_by IS NULL
      AND revoked_at IS NULL LIMIT 1`,
      params: [tokenHash, Date.now()]
    }
  ])
  const row = result[0]?.results[0]
  return row
    ? reservationRecord({
        codeHash: row.hash,
        batchId: row.batch_id,
        expiresAt: row.reserved_until
      })
    : null
}

const REDEEM_SCRIPT = `
local existing = redis.call('HGET', KEYS[2], ARGV[2])
if existing then
  local user = cjson.decode(existing)
  if user.revokedAt then return {'UNAVAILABLE'} end
  if user.kind == 'invite' then
    local issued = redis.call('HGET', KEYS[1], user.codeHash)
    if not issued then return {'UNAVAILABLE'} end
    local code = cjson.decode(issued)
    if code.revokedAt or code.redeemedBy ~= ARGV[2] then return {'UNAVAILABLE'} end
  end
  return {'OK', existing}
end
local raw = redis.call('GET', KEYS[3])
if not raw then return {'UNAVAILABLE'} end
local reservation = cjson.decode(raw)
local issued = redis.call('HGET', KEYS[1], reservation.codeHash)
if not issued then return {'UNAVAILABLE'} end
local code = cjson.decode(issued)
local now = tonumber(ARGV[3])
if code.redeemedBy or code.revokedAt or code.reservedFor ~= ARGV[1]
  or not code.reservedUntil or code.reservedUntil <= now then return {'UNAVAILABLE'} end
code.redeemedBy = ARGV[2]
code.redeemedAt = now
code.reservedFor = nil
code.reservedUntil = nil
local user = {userId = ARGV[2], kind = 'invite', codeHash = reservation.codeHash,
  createdAt = now, batchId = code.batchId}
redis.call('HSET', KEYS[1], reservation.codeHash, cjson.encode(code))
redis.call('HSET', KEYS[2], ARGV[2], cjson.encode(user))
redis.call('DEL', KEYS[3])
return {'OK', cjson.encode(user)}
`

async function redeemReservation(tokenHash, userId) {
  if (!isHash(tokenHash) || !isUserId(userId)) fail('INVITATION_INVALID_CODE')
  const config = readConfig()
  const now = Date.now()
  if (config.backend === 'redis') {
    const keys = redisKeys(config, tokenHash)
    const result = await request(config, [
      'EVAL',
      REDEEM_SCRIPT,
      3,
      keys.issued,
      keys.users,
      keys.reservation,
      tokenHash,
      userId,
      now
    ])
    if (result?.[0] !== 'OK') fail('INVITATION_UNAVAILABLE')
    return userRecord(parseRecord(result[1]))
  }
  // One INSERT plus the schema's trigger is one SQLite transaction, including
  // marking the code used. No multi-request REST transaction is assumed.
  const result = await request(config, [
    {
      sql: `INSERT INTO invitation_users (user_id, code_hash, kind, created_at)
      SELECT ?, hash, 'invite', ? FROM invitation_codes
      WHERE reserved_hash = ? AND reserved_until > ? AND redeemed_by IS NULL
      AND revoked_at IS NULL AND NOT EXISTS
        (SELECT 1 FROM invitation_users WHERE user_id = ?)
      ON CONFLICT DO NOTHING
      RETURNING user_id, kind, created_at, code_hash, revoked_at`,
      params: [userId, now, tokenHash, now, userId]
    }
  ])
  const user =
    userRecord(result[0]?.results[0]) || (await getUserAccess(userId))
  if (!user) fail('INVITATION_UNAVAILABLE')
  return user
}

const RATE_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {count, redis.call('PTTL', KEYS[1])}
`

async function checkRateLimit(identifierHash, limit = 20, windowSeconds = 600) {
  if (
    !isHash(identifierHash) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isSafeInteger(windowSeconds) ||
    windowSeconds < 1
  ) {
    fail('INVITATION_INVALID_LIMIT')
  }
  const config = readConfig()
  let count
  let retryAfter
  if (config.backend === 'redis') {
    const keys = redisKeys(config)
    const result = await request(config, [
      'EVAL',
      RATE_SCRIPT,
      1,
      keys.rate + identifierHash,
      windowSeconds * 1000
    ])
    count = Number(result?.[0])
    retryAfter = Math.max(1, Math.ceil(Number(result?.[1]) / 1000))
  } else {
    const now = Date.now()
    const result = await request(config, [
      {
        sql: `INSERT INTO invitation_limits (key, count, reset_at) VALUES (?, 1, ?)
        ON CONFLICT(key) DO UPDATE SET
          count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
          reset_at = CASE WHEN reset_at <= ? THEN ? ELSE reset_at END
        RETURNING count, reset_at`,
        params: [
          identifierHash,
          now + windowSeconds * 1000,
          now,
          now,
          now + windowSeconds * 1000
        ]
      }
    ])
    const row = result[0]?.results[0]
    count = Number(row?.count)
    retryAfter = Math.max(1, Math.ceil((Number(row?.reset_at) - now) / 1000))
  }
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    !Number.isFinite(retryAfter)
  ) {
    fail('INVITATION_STORE_UNAVAILABLE')
  }
  return { allowed: count <= limit, retryAfter }
}

async function grantLegacyUsers(userIds) {
  if (
    !Array.isArray(userIds) ||
    userIds.length < 1 ||
    userIds.length > 2000 ||
    userIds.some(id => !isUserId(id)) ||
    new Set(userIds).size !== userIds.length
  ) {
    fail('INVITATION_INVALID_USERS')
  }
  const config = readConfig()
  const now = Date.now()
  let added = 0
  if (config.backend === 'redis') {
    const keys = redisKeys(config)
    const script = `local added = 0
      for i = 1, #ARGV, 2 do added = added + redis.call('HSETNX', KEYS[1], ARGV[i], ARGV[i+1]) end
      return added`
    const args = userIds.flatMap(userId => [
      userId,
      JSON.stringify({ userId, kind: 'legacy', createdAt: now })
    ])
    added = await request(config, ['EVAL', script, 1, keys.users, ...args])
  } else {
    for (let offset = 0; offset < userIds.length; offset += 20) {
      const group = userIds.slice(offset, offset + 20)
      const result = await request(config, [
        {
          sql: `INSERT INTO invitation_users (user_id, kind, created_at) VALUES ${group.map(() => "(?,'legacy',?)").join(',')} ON CONFLICT(user_id) DO NOTHING RETURNING user_id`,
          params: group.flatMap(userId => [userId, now])
        }
      ])
      added += result[0].results.length
    }
  }
  if (!isCount(added) || added > userIds.length)
    fail('INVITATION_STORE_UNAVAILABLE')
  return { added, existing: userIds.length - added, total: userIds.length }
}

function validateLegacyEntitlements(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 2000) {
    fail('INVITATION_INVALID_ENTITLEMENTS')
  }
  const externalIds = new Set()
  const userIds = new Set()
  return input.map(record => {
    if (
      !record ||
      typeof record !== 'object' ||
      Array.isArray(record) ||
      Object.keys(record).some(
        key => !['externalId', 'userId'].includes(key)
      ) ||
      !isLegacyExternalId(record.externalId) ||
      externalIds.has(record.externalId) ||
      (record.userId !== undefined &&
        (!isUserId(record.userId) || userIds.has(record.userId)))
    ) {
      fail('INVITATION_INVALID_ENTITLEMENTS')
    }
    externalIds.add(record.externalId)
    if (record.userId !== undefined) userIds.add(record.userId)
    return {
      externalKey: legacyExternalKey(record.externalId),
      ...(record.userId !== undefined ? { userId: record.userId } : {})
    }
  })
}

function legacyRedisKeys(config) {
  const keys = redisKeys(config)
  return [
    keys.legacyEntitlements,
    keys.legacyClaims,
    keys.legacyUsers,
    keys.users
  ]
}

// Validate all key types and persistence before any Lua mutation. A wrong type
// or an expiring ownership ledger must fail, never be repaired by overwriting.
const LEGACY_LEDGER_GUARD = `
local function positiveInteger(value)
  return type(value) == 'number' and value > 0 and
    value <= 9007199254740991 and value == math.floor(value)
end
local function validEntitlement(value, externalKey)
  return type(value) == 'table' and value.externalKey == externalKey and
    positiveInteger(value.registeredAt) and
    (value.revokedAt == nil or positiveInteger(value.revokedAt))
end
local function validClaim(value, externalKey)
  return type(value) == 'table' and value.externalKey == externalKey and
    type(value.userId) == 'string' and #value.userId <= 133 and
    string.match(value.userId, '^user_[%w_-]+$') and positiveInteger(value.claimedAt)
end
local function validUser(value, userId)
  return type(value) == 'table' and value.userId == userId and
    positiveInteger(value.createdAt) and
    (value.revokedAt == nil or positiveInteger(value.revokedAt)) and
    (value.kind == 'legacy' or (value.kind == 'invite' and
      type(value.codeHash) == 'string' and #value.codeHash == 64 and
      string.match(value.codeHash, '^[a-f0-9]+$')))
end
for i = 1, #KEYS do
  local kind = redis.call('TYPE', KEYS[i]).ok
  if (kind ~= 'none' and kind ~= 'hash') or redis.call('PTTL', KEYS[i]) > -1 then
    return {'INVALID'}
  end
end
`

const REGISTER_LEGACY_SCRIPT = `${LEGACY_LEDGER_GUARD}
local records = cjson.decode(ARGV[1])
local now = tonumber(ARGV[2])
-- Parse and check the whole batch before writing: Redis Lua does not roll back
-- earlier writes if a later command fails with a runtime error.
for i, record in ipairs(records) do
  local raw = redis.call('HGET', KEYS[1], record.externalKey)
  if raw then
    local entitlement = cjson.decode(raw)
    if not validEntitlement(entitlement, record.externalKey) then return {'INVALID'} end
    record.entitlement = entitlement
  end
  local claimRaw = redis.call('HGET', KEYS[2], record.externalKey)
  if claimRaw then
    local claim = cjson.decode(claimRaw)
    if not record.entitlement or not validClaim(claim, record.externalKey) or
      redis.call('HGET', KEYS[3], claim.userId) ~= record.externalKey or
      not redis.call('HGET', KEYS[4], claim.userId) then return {'INVALID'} end
    if not validUser(cjson.decode(redis.call('HGET', KEYS[4], claim.userId)), claim.userId) then
      return {'INVALID'}
    end
    if record.userId and claim.userId ~= record.userId then return {'CONFLICT'} end
    record.claim = claim
  end
  if record.userId then
    local other = redis.call('HGET', KEYS[3], record.userId)
    if other and other ~= record.externalKey then return {'CONFLICT'} end
    if other and not record.claim then return {'INVALID'} end
    if record.entitlement and record.entitlement.revokedAt and not record.claim then
      return {'CONFLICT'}
    end
    local userRaw = redis.call('HGET', KEYS[4], record.userId)
    if userRaw then
      local user = cjson.decode(userRaw)
      if not validUser(user, record.userId) then return {'INVALID'} end
    end
  end
end
local added = 0
local bindingsAdded = 0
for i, record in ipairs(records) do
  if not record.entitlement then
    redis.call('HSET', KEYS[1], record.externalKey,
      cjson.encode({externalKey = record.externalKey, registeredAt = now}))
    added = added + 1
  end
  if record.userId and not record.claim then
    redis.call('HSETNX', KEYS[4], record.userId,
      cjson.encode({userId = record.userId, kind = 'legacy', createdAt = now}))
    redis.call('HSET', KEYS[2], record.externalKey,
      cjson.encode({externalKey = record.externalKey, userId = record.userId, claimedAt = now}))
    redis.call('HSET', KEYS[3], record.userId, record.externalKey)
    bindingsAdded = bindingsAdded + 1
  end
end
return {'OK', added, bindingsAdded}
`

const CLAIM_LEGACY_SCRIPT = `${LEGACY_LEDGER_GUARD}
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then return {'UNAVAILABLE'} end
local entitlement = cjson.decode(raw)
if not validEntitlement(entitlement, ARGV[1]) then return {'INVALID'} end
local claimRaw = redis.call('HGET', KEYS[2], ARGV[1])
if claimRaw then
  local claim = cjson.decode(claimRaw)
  if not validClaim(claim, ARGV[1]) or
    redis.call('HGET', KEYS[3], claim.userId) ~= ARGV[1] or
    not redis.call('HGET', KEYS[4], claim.userId) then return {'INVALID'} end
  if not validUser(cjson.decode(redis.call('HGET', KEYS[4], claim.userId)), claim.userId) then
    return {'INVALID'}
  end
  if claim.userId ~= ARGV[2] then return {'UNAVAILABLE'} end
  return {'OK'}
end
if entitlement.revokedAt then return {'UNAVAILABLE'} end
local other = redis.call('HGET', KEYS[3], ARGV[2])
if other then
  if other == ARGV[1] then return {'INVALID'} end
  return {'UNAVAILABLE'}
end
local userRaw = redis.call('HGET', KEYS[4], ARGV[2])
if userRaw then
  local user = cjson.decode(userRaw)
  if not validUser(user, ARGV[2]) then return {'INVALID'} end
end
local now = tonumber(ARGV[3])
redis.call('HSETNX', KEYS[4], ARGV[2],
  cjson.encode({userId = ARGV[2], kind = 'legacy', createdAt = now}))
redis.call('HSET', KEYS[2], ARGV[1],
  cjson.encode({externalKey = ARGV[1], userId = ARGV[2], claimedAt = now}))
redis.call('HSET', KEYS[3], ARGV[2], ARGV[1])
return {'OK'}
`

async function claimLegacyEntitlement(externalId, userId) {
  const externalKey = legacyExternalKey(externalId)
  if (!isUserId(userId)) fail('INVITATION_INVALID_ENTITLEMENTS')
  const config = readConfig()
  if (config.backend === 'redis') {
    const result = await request(config, [
      'EVAL',
      CLAIM_LEGACY_SCRIPT,
      4,
      ...legacyRedisKeys(config),
      externalKey,
      userId,
      Date.now()
    ])
    if (result?.[0] === 'UNAVAILABLE' && result.length === 1) return null
    if (result?.[0] !== 'OK' || result.length !== 1) {
      fail('INVITATION_STORE_UNAVAILABLE')
    }
  } else {
    // A single INSERT owns both the unique identity and its new legacy user.
    // The AFTER INSERT trigger preserves any existing invitation_users row.
    const result = await request(config, {
      sql: `INSERT INTO invitation_legacy_claims (external_key, user_id, claimed_at)
        SELECT external_key, ?, ? FROM invitation_legacy_entitlements
        WHERE external_key = ? AND revoked_at IS NULL
        ON CONFLICT DO NOTHING RETURNING external_key, user_id`,
      params: [userId, Date.now(), externalKey]
    })
    const inserted = result[0]?.results[0]
    const row =
      inserted ||
      (
        await request(config, {
          sql: 'SELECT external_key, user_id FROM invitation_legacy_claims WHERE external_key = ? LIMIT 1',
          params: [externalKey]
        })
      )[0]?.results[0]
    if (!row) return null
    if (row.external_key !== externalKey || !isUserId(row.user_id)) {
      fail('INVITATION_STORE_UNAVAILABLE')
    }
    if (row.user_id !== userId) return null
  }
  // A claim remains permanent even when access was revoked. It must never
  // turn an existing revoked user or revoked redeemed code back into legacy.
  return getUserAccess(userId)
}

const LEGACY_SUMMARY_SCRIPT = `${LEGACY_LEDGER_GUARD}
local rows = {}
for i, externalKey in ipairs(ARGV) do
  local raw = redis.call('HGET', KEYS[1], externalKey)
  if raw then
    local entitlement = cjson.decode(raw)
    if not validEntitlement(entitlement, externalKey) then return {'INVALID'} end
    local row = {external_key = entitlement.externalKey,
      registered_at = entitlement.registeredAt, revoked_at = entitlement.revokedAt}
    local claimRaw = redis.call('HGET', KEYS[2], externalKey)
    if claimRaw then
      local claim = cjson.decode(claimRaw)
      if not validClaim(claim, externalKey) or
        redis.call('HGET', KEYS[3], claim.userId) ~= externalKey then return {'INVALID'} end
      local userRaw = redis.call('HGET', KEYS[4], claim.userId)
      if not userRaw then return {'INVALID'} end
      local user = cjson.decode(userRaw)
      if not validUser(user, claim.userId) then return {'INVALID'} end
      row.user_id = claim.userId
      row.claimed_at = claim.claimedAt
      row.kind = user.kind
      row.created_at = user.createdAt
      row.user_revoked_at = user.revokedAt
    end
    table.insert(rows, row)
  elseif redis.call('HGET', KEYS[2], externalKey) then
    return {'INVALID'}
  end
end
return {'OK', cjson.encode(rows)}
`

async function legacyEntitlementSummary(config, records) {
  let rows = []
  if (config.backend === 'redis') {
    const result = await request(config, [
      'EVAL',
      LEGACY_SUMMARY_SCRIPT,
      4,
      ...legacyRedisKeys(config),
      ...records.map(record => record.externalKey)
    ])
    if (result?.[0] !== 'OK' || result.length !== 2) {
      fail('INVITATION_STORE_UNAVAILABLE')
    }
    rows = parseRecord(result[1])
    // Lua cjson encodes an empty table as {}, rather than [].
    if (
      rows &&
      typeof rows === 'object' &&
      !Array.isArray(rows) &&
      Object.keys(rows).length === 0
    )
      rows = []
  } else {
    for (let offset = 0; offset < records.length; offset += 80) {
      const group = records.slice(offset, offset + 80)
      const result = await request(config, {
        sql: `SELECT e.external_key, e.registered_at, e.revoked_at,
          c.user_id, c.claimed_at, u.kind, u.created_at, u.revoked_at AS user_revoked_at
          FROM invitation_legacy_entitlements e
          LEFT JOIN invitation_legacy_claims c ON c.external_key = e.external_key
          LEFT JOIN invitation_users u ON u.user_id = c.user_id
          WHERE e.external_key IN (${group.map(() => '?').join(',')})`,
        params: group.map(record => record.externalKey)
      })
      rows.push(...result[0].results)
    }
  }
  if (!Array.isArray(rows) || rows.length > records.length) {
    fail('INVITATION_STORE_UNAVAILABLE')
  }
  const expected = new Map(records.map(record => [record.externalKey, record]))
  const seen = new Set()
  const summary = {
    total: records.length,
    registered: 0,
    missing: 0,
    prebound: records.filter(record => record.userId).length,
    matchedBindings: 0,
    bindingConflicts: 0,
    bound: 0,
    pending: 0,
    revokedEntitlements: 0,
    revokedUsers: 0
  }
  for (const row of rows) {
    const record = expected.get(row?.external_key)
    if (
      !record ||
      seen.has(row.external_key) ||
      !Number.isSafeInteger(row.registered_at) ||
      row.registered_at <= 0 ||
      (row.user_id != null &&
        (!isUserId(row.user_id) ||
          !['invite', 'legacy'].includes(row.kind) ||
          !Number.isSafeInteger(row.created_at) ||
          row.created_at <= 0 ||
          !Number.isSafeInteger(row.claimed_at) ||
          row.claimed_at <= 0))
    ) {
      fail('INVITATION_STORE_UNAVAILABLE')
    }
    seen.add(row.external_key)
    summary.registered++
    if (row.revoked_at) summary.revokedEntitlements++
    if (row.user_id) {
      summary.bound++
      if (row.user_revoked_at) summary.revokedUsers++
      if (record.userId === row.user_id) summary.matchedBindings++
      else if (record.userId) summary.bindingConflicts++
    }
  }
  summary.missing = summary.total - summary.registered
  summary.pending = summary.registered - summary.bound
  return {
    ...summary,
    ready:
      summary.missing === 0 &&
      summary.bindingConflicts === 0 &&
      summary.matchedBindings === summary.prebound
  }
}

async function getLegacyEntitlementSummary(input) {
  return legacyEntitlementSummary(
    readConfig(),
    validateLegacyEntitlements(input)
  )
}

async function registerLegacyEntitlements(input) {
  const records = validateLegacyEntitlements(input)
  const config = readConfig()
  const now = Date.now()
  let added = 0
  let bindingsAdded = 0
  if (config.backend === 'redis') {
    const result = await request(config, [
      'EVAL',
      REGISTER_LEGACY_SCRIPT,
      4,
      ...legacyRedisKeys(config),
      JSON.stringify(records),
      now
    ])
    if (result?.[0] === 'CONFLICT') fail('INVITATION_LEGACY_CONFLICT')
    if (
      result?.[0] !== 'OK' ||
      result.length !== 3 ||
      !isCount(result[1]) ||
      !isCount(result[2])
    ) {
      fail('INVITATION_STORE_UNAVAILABLE')
    }
    added = result[1]
    bindingsAdded = result[2]
  } else {
    // D1 REST has no transaction spanning requests and at most 100 binds per
    // statement. Every insert is immutable; partial failures can be retried.
    for (let offset = 0; offset < records.length; offset += 50) {
      const group = records.slice(offset, offset + 50)
      const result = await request(config, {
        sql: `INSERT INTO invitation_legacy_entitlements (external_key, registered_at)
          VALUES ${group.map(() => '(?,?)').join(',')}
          ON CONFLICT(external_key) DO NOTHING RETURNING external_key`,
        params: group.flatMap(record => [record.externalKey, now])
      })
      added += result[0].results.length
    }
    const bindings = records.filter(record => record.userId)
    for (let offset = 0; offset < bindings.length; offset += 25) {
      const group = bindings.slice(offset, offset + 25)
      const result = await request(config, {
        sql: `INSERT INTO invitation_legacy_claims (external_key, user_id, claimed_at)
          SELECT input.column1, input.column2, input.column3
          FROM (VALUES ${group.map(() => '(?,?,?)').join(',')}) AS input
          JOIN invitation_legacy_entitlements e ON e.external_key = input.column1
          WHERE e.revoked_at IS NULL
          ON CONFLICT DO NOTHING RETURNING external_key, user_id`,
        params: group.flatMap(record => [
          record.externalKey,
          record.userId,
          now
        ])
      })
      bindingsAdded += result[0].results.length
    }
  }
  const summary = await legacyEntitlementSummary(config, records)
  if (
    !isCount(added) ||
    added > records.length ||
    !isCount(bindingsAdded) ||
    bindingsAdded > summary.prebound
  ) {
    fail('INVITATION_STORE_UNAVAILABLE')
  }
  if (!summary.ready) fail('INVITATION_LEGACY_CONFLICT')
  return {
    added,
    existing: records.length - added,
    total: records.length,
    bindingsAdded,
    bindingsExisting: summary.prebound - bindingsAdded,
    summary
  }
}

async function checkStoreHealth() {
  const config = readConfig()
  if (config.backend === 'redis') {
    const keys = redisKeys(config)
    const script = `${LEGACY_LEDGER_GUARD}
      local claims = redis.call('HLEN', KEYS[4])
      if claims ~= redis.call('HLEN', KEYS[5]) or
        claims > redis.call('HLEN', KEYS[3]) then return {'INVALID'} end
      return {'OK', redis.call('HLEN', KEYS[1]), redis.call('HLEN', KEYS[2]),
        redis.call('HLEN', KEYS[3]), claims}`
    const result = await request(config, [
      'EVAL',
      script,
      5,
      keys.issued,
      keys.users,
      keys.legacyEntitlements,
      keys.legacyClaims,
      keys.legacyUsers
    ])
    if (
      result?.[0] !== 'OK' ||
      result.length !== 5 ||
      !isCount(result[1]) ||
      !isCount(result[2]) ||
      !isCount(result[3]) ||
      !isCount(result[4])
    ) {
      fail('INVITATION_STORE_UNAVAILABLE')
    }
    return {
      backend: 'redis',
      issuedCount: Number(result[1]),
      authorizedCount: Number(result[2]),
      legacyEntitlementCount: Number(result[3]),
      legacyClaimCount: Number(result[4])
    }
  }
  const result = await request(config, [
    {
      sql: `SELECT (SELECT COUNT(*) FROM invitation_codes) AS issued_count,
      (SELECT COUNT(*) FROM invitation_users WHERE revoked_at IS NULL) AS authorized_count,
      (SELECT COUNT(*) FROM invitation_codes WHERE redeemed_by IS NOT NULL) AS used_count,
      (SELECT COUNT(*) FROM invitation_legacy_entitlements) AS legacy_entitlement_count,
      (SELECT COUNT(*) FROM invitation_legacy_claims) AS legacy_claim_count,
      (SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'invitation_redeem') AS trigger_sql,
      (SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'invitation_legacy_claim') AS legacy_trigger_sql,
      (SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'invitation_legacy_claim_no_update') AS legacy_update_sql,
      (SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'invitation_legacy_claim_no_delete') AS legacy_delete_sql`,
      params: []
    }
  ])
  const row = result[0]?.results[0]
  if (
    !row ||
    !isCount(row.issued_count) ||
    !isCount(row.authorized_count) ||
    !isCount(row.used_count) ||
    !isCount(row.legacy_entitlement_count) ||
    !isCount(row.legacy_claim_count) ||
    row.legacy_claim_count > row.legacy_entitlement_count
  ) {
    fail('INVITATION_STORE_UNAVAILABLE')
  }
  if (
    !row ||
    typeof row.trigger_sql !== 'string' ||
    !/AFTER\s+INSERT\s+ON\s+invitation_users/i.test(row.trigger_sql) ||
    !/RAISE\s*\(\s*ABORT\s*,\s*'invitation_unavailable'\s*\)/i.test(
      row.trigger_sql
    ) ||
    typeof row.legacy_trigger_sql !== 'string' ||
    !/AFTER\s+INSERT\s+ON\s+invitation_legacy_claims/i.test(
      row.legacy_trigger_sql
    ) ||
    !/INSERT\s+INTO\s+invitation_users/i.test(row.legacy_trigger_sql) ||
    !/ON\s+CONFLICT\s*\(\s*user_id\s*\)\s+DO\s+NOTHING/i.test(
      row.legacy_trigger_sql
    ) ||
    !/RAISE\s*\(\s*ABORT\s*,\s*'invitation_legacy_unavailable'\s*\)/i.test(
      row.legacy_trigger_sql
    ) ||
    typeof row.legacy_update_sql !== 'string' ||
    !/BEFORE\s+UPDATE\s+ON\s+invitation_legacy_claims/i.test(
      row.legacy_update_sql
    ) ||
    !/RAISE\s*\(\s*ABORT\s*,\s*'invitation_legacy_binding_immutable'\s*\)/i.test(
      row.legacy_update_sql
    ) ||
    typeof row.legacy_delete_sql !== 'string' ||
    !/BEFORE\s+DELETE\s+ON\s+invitation_legacy_claims/i.test(
      row.legacy_delete_sql
    ) ||
    !/RAISE\s*\(\s*ABORT\s*,\s*'invitation_legacy_binding_immutable'\s*\)/i.test(
      row.legacy_delete_sql
    )
  ) {
    fail('INVITATION_STORE_UNAVAILABLE')
  }
  return {
    backend: 'd1',
    issuedCount: Number(row.issued_count),
    authorizedCount: Number(row.authorized_count),
    usedCount: Number(row.used_count),
    legacyEntitlementCount: Number(row.legacy_entitlement_count),
    legacyClaimCount: Number(row.legacy_claim_count)
  }
}

async function initializeD1Schema(statements) {
  const config = readConfig()
  if (
    config.backend !== 'd1' ||
    !Array.isArray(statements) ||
    statements.length < 1 ||
    statements.length > 20 ||
    statements.some(sql => typeof sql !== 'string' || sql.length > 10000)
  ) {
    fail('INVITATION_INVALID_SCHEMA')
  }
  await request(
    config,
    statements.map(sql => ({ sql, params: [] }))
  )
  return checkStoreHealth()
}

module.exports = {
  InvitationStoreError,
  RESERVATION_SECONDS,
  isAdminUser,
  isLegacyExternalId,
  validateConfig,
  getUserAccess,
  issueInvites,
  reserveInvite,
  getReservation,
  redeemReservation,
  checkRateLimit,
  grantLegacyUsers,
  claimLegacyEntitlement,
  registerLegacyEntitlements,
  getLegacyEntitlementSummary,
  checkStoreHealth,
  initializeD1Schema
}
