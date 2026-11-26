const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const path = require('node:path')
const readline = require('node:readline')
const { spawn, spawnSync } = require('node:child_process')
const store = require('../../lib/invitations/store')

const fixtureScript = path.join(__dirname, 'redis-fixture.py')
const dependencyCheck = spawnSync('python', [fixtureScript, '--check'], {
  windowsHide: true,
  encoding: 'utf8'
})
const available = dependencyCheck.status === 0
let fixture
let baseUrl
let originalFetch
let mappedFetch
let originalEnvironment
const namespace = `test:invites:${crypto.randomBytes(6).toString('hex')}`
const rootKey = `${namespace}:{invitations}`
const environment = {
  INVITATION_STORE_BACKEND: 'redis',
  INVITATION_REDIS_REST_URL: 'https://invitation-redis-fixture.invalid',
  INVITATION_REDIS_REST_TOKEN: 'redis-fixture-token',
  INVITATION_STORE_NAMESPACE: namespace,
  INVITATION_ADMIN_USER_IDS: ''
}

function randomHash() {
  return crypto.randomBytes(32).toString('hex')
}
function userId(label = 'lua') {
  return `user_${label}_${crypto.randomBytes(8).toString('hex')}`
}
function externalId() {
  return String(
    1000000000000000000000000n +
      BigInt(`0x${crypto.randomBytes(8).toString('hex')}`)
  )
}
function records(count = 1) {
  const batchId = crypto.randomUUID()
  const issuedAt = Date.now()
  return Array.from({ length: count }, () => ({
    hash: randomHash(),
    batchId,
    issuedAt,
    legacy: false
  }))
}
function isError(error, code) {
  assert.equal(error instanceof store.InvitationStoreError, true)
  assert.equal(error.code, code)
  return true
}
async function rawRedis(command) {
  const response = await originalFetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(command)
  })
  assert.equal(response.ok, true)
  const body = await response.json()
  assert.equal(body.error, undefined)
  return body.result
}
async function reserved() {
  const [record] = records()
  const token = randomHash()
  await store.issueInvites([record])
  await store.reserveInvite(record.hash, token)
  return { record, token }
}
async function changeRecord(key, hash, mutation) {
  const current = JSON.parse(await rawRedis(['HGET', key, hash]))
  Object.assign(current, mutation)
  await rawRedis(['HSET', key, hash, JSON.stringify(current)])
}

before(async () => {
  if (!available) return
  originalFetch = globalThis.fetch
  originalEnvironment = Object.fromEntries(
    Object.keys(environment).map(key => [key, process.env[key]])
  )
  Object.assign(process.env, environment)
  fixture = spawn('python', ['-u', fixtureScript], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let stderr = ''
  fixture.stderr.on('data', chunk => {
    stderr = (stderr + chunk.toString()).slice(-2000)
  })
  const ready = await new Promise((resolve, reject) => {
    const lines = readline.createInterface({ input: fixture.stdout })
    const timeout = setTimeout(
      () => reject(new Error('Redis Lua fixture did not start')),
      5000
    )
    fixture.once('error', reject)
    fixture.once('exit', code =>
      reject(new Error(`Redis Lua fixture exited ${code}: ${stderr}`))
    )
    lines.once('line', line => {
      clearTimeout(timeout)
      lines.close()
      try {
        resolve(JSON.parse(line))
      } catch (error) {
        reject(error)
      }
    })
  })
  assert.equal(Number.isSafeInteger(ready.port), true)
  baseUrl = `http://127.0.0.1:${ready.port}`
  mappedFetch = async (url, options) => {
    assert.equal(new URL(url).origin, environment.INVITATION_REDIS_REST_URL)
    assert.equal(Array.isArray(JSON.parse(options.body)), true)
    return originalFetch(baseUrl, options)
  }
  globalThis.fetch = mappedFetch
})

after(async () => {
  if (originalFetch) globalThis.fetch = originalFetch
  if (originalEnvironment)
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  if (fixture && fixture.exitCode === null) {
    const exited = new Promise(resolve => fixture.once('exit', resolve))
    fixture.stdin.end('shutdown\n')
    let timeout
    await Promise.race([
      exited,
      new Promise(resolve => {
        timeout = setTimeout(() => {
          fixture.kill()
          resolve()
        }, 4000)
      })
    ])
    clearTimeout(timeout)
  }
})

test(
  'production Redis scripts execute in a real Lua engine',
  {
    skip: available
      ? false
      : 'Install redis-requirements.txt into private/invitations/test-deps/redis-lua to execute Lua tests'
  },
  async context => {
    await context.test(
      '24 concurrent browsers reserve one code for exactly one token',
      async () => {
        const [record] = records()
        await store.issueInvites([record])
        const tokens = Array.from({ length: 24 }, randomHash)
        const attempts = await Promise.allSettled(
          tokens.map(token => store.reserveInvite(record.hash, token))
        )
        const winners = attempts.flatMap((result, index) =>
          result.status === 'fulfilled' ? [index] : []
        )
        assert.equal(winners.length, 1)
        for (const result of attempts)
          if (result.status === 'rejected')
            isError(result.reason, 'INVITATION_UNAVAILABLE')
        assert.equal(
          (await store.getReservation(tokens[winners[0]])).codeHash,
          record.hash
        )
        assert.equal(await rawRedis(['PTTL', `${rootKey}:issued`]), -1)
      }
    )

    await context.test(
      '40 concurrent accounts sharing a token bind exactly one permanent account',
      async () => {
        const { record, token } = await reserved()
        const users = Array.from({ length: 40 }, () => userId('race'))
        const attempts = await Promise.allSettled(
          users.map(id => store.redeemReservation(token, id))
        )
        const winners = attempts.flatMap((result, index) =>
          result.status === 'fulfilled' ? [index] : []
        )
        assert.equal(winners.length, 1)
        for (const result of attempts)
          if (result.status === 'rejected')
            isError(result.reason, 'INVITATION_UNAVAILABLE')
        const id = users[winners[0]]
        assert.equal((await store.getUserAccess(id)).codeHash, record.hash)
        assert.equal(await store.getReservation(token), null)
        assert.equal(await rawRedis(['PTTL', `${rootKey}:users`]), -1)
        assert.equal(await rawRedis(['PTTL', `${rootKey}:issued`]), -1)
        const replay = await Promise.all(
          Array.from({ length: 20 }, () => store.redeemReservation(token, id))
        )
        assert.equal(
          replay.every(value => value.codeHash === record.hash),
          true
        )
      }
    )

    await context.test(
      'same-account simultaneous claims consume only one code',
      async () => {
        const first = await reserved()
        const second = await reserved()
        const id = userId('oneAccount')
        const results = await Promise.all([
          store.redeemReservation(first.token, id),
          store.redeemReservation(second.token, id)
        ])
        assert.equal(results[0].codeHash, results[1].codeHash)
        const rows = await Promise.all(
          [first.record.hash, second.record.hash].map(hash =>
            rawRedis(['HGET', `${rootKey}:issued`, hash]).then(JSON.parse)
          )
        )
        assert.equal(rows.filter(row => row.redeemedBy === id).length, 1)
      }
    )

    await context.test(
      'duplicate issue preserves redemption and a conflicting batch adds no partial records',
      async () => {
        const { record, token } = await reserved()
        const id = userId('dedupe')
        await store.redeemReservation(token, id)
        assert.deepEqual(await store.issueInvites([record]), {
          added: 0,
          existing: 1,
          total: 1
        })
        const [other] = records()
        await assert.rejects(
          store.issueInvites([
            other,
            { ...record, batchId: crypto.randomUUID() }
          ]),
          error => isError(error, 'INVITATION_BATCH_CONFLICT')
        )
        assert.equal(
          await rawRedis(['HGET', `${rootKey}:issued`, other.hash]),
          null
        )
        const row = JSON.parse(
          await rawRedis(['HGET', `${rootKey}:issued`, record.hash])
        )
        assert.equal(row.redeemedBy, id)
        await assert.rejects(
          store.reserveInvite(record.hash, randomHash()),
          error => isError(error, 'INVITATION_UNAVAILABLE')
        )
      }
    )

    await context.test(
      'expired reservations can be released and forged cookies never grant access',
      async () => {
        const { record, token } = await reserved()
        await changeRecord(`${rootKey}:issued`, record.hash, {
          reservedUntil: Date.now() - 1
        })
        assert.equal(await store.getReservation(token), null)
        const replacement = randomHash()
        assert.equal(
          (await store.reserveInvite(record.hash, replacement)).codeHash,
          record.hash
        )
        const forged = randomHash()
        assert.equal(await store.getReservation(forged), null)
        assert.equal(await store.getUserAccess(userId('unlisted')), null)
        await assert.rejects(
          store.redeemReservation(forged, userId('forged')),
          error => isError(error, 'INVITATION_UNAVAILABLE')
        )
      }
    )

    await context.test(
      'revoked bound codes and users immediately block access and idempotent replays',
      async () => {
        const linked = await reserved()
        const id = userId('revokedCode')
        await store.redeemReservation(linked.token, id)
        await changeRecord(`${rootKey}:issued`, linked.record.hash, {
          revokedAt: Date.now()
        })
        assert.equal(await store.getUserAccess(id), null)
        await assert.rejects(store.redeemReservation(linked.token, id), error =>
          isError(error, 'INVITATION_UNAVAILABLE')
        )
        const active = await reserved()
        const revokedUser = userId('revokedUser')
        await store.redeemReservation(active.token, revokedUser)
        await changeRecord(`${rootKey}:users`, revokedUser, {
          revokedAt: Date.now()
        })
        assert.equal(await store.getUserAccess(revokedUser), null)
        await assert.rejects(
          store.redeemReservation(active.token, revokedUser),
          error => isError(error, 'INVITATION_UNAVAILABLE')
        )
        assert.deepEqual(await store.grantLegacyUsers([revokedUser]), {
          added: 0,
          existing: 1,
          total: 1
        })
        assert.equal(await store.getUserAccess(revokedUser), null)
      }
    )

    await context.test(
      'Lua limits serialize concurrent attempts and keep their expiry',
      async () => {
        const identifier = randomHash()
        const results = await Promise.all(
          Array.from({ length: 24 }, () =>
            store.checkRateLimit(identifier, 5, 600)
          )
        )
        assert.equal(results.filter(value => value.allowed).length, 5)
        assert.equal(
          Number(await rawRedis(['GET', `${rootKey}:rate:${identifier}`])),
          24
        )
        assert.equal(
          (await rawRedis(['PTTL', `${rootKey}:rate:${identifier}`])) > 0,
          true
        )
      }
    )

    await context.test(
      'verified purchases register 95 bindings and 5 future identities without TTLs',
      async () => {
        const base = BigInt(externalId())
        const entries = Array.from({ length: 100 }, (_, index) => ({
          externalId: String(base + BigInt(index)),
          ...(index < 95 ? { userId: userId('legacyPrebound') } : {})
        }))
        const first = await store.registerLegacyEntitlements(entries)
        assert.equal(first.added, 100)
        assert.equal(first.bindingsAdded, 95)
        assert.equal(first.summary.ready, true)
        assert.equal(first.summary.pending, 5)
        const repeat = await store.registerLegacyEntitlements(entries)
        assert.equal(repeat.added, 0)
        assert.equal(repeat.bindingsAdded, 0)
        assert.deepEqual(repeat.summary, first.summary)
        assert.deepEqual(
          await store.getLegacyEntitlementSummary(entries),
          first.summary
        )
        for (const suffix of ['entitlements', 'claims', 'users']) {
          assert.equal(
            await rawRedis(['PTTL', `${rootKey}:legacy:${suffix}`]),
            -1
          )
        }
        const future = userId('futureLegacy')
        assert.equal(
          (await store.claimLegacyEntitlement(entries[99].externalId, future))
            .kind,
          'legacy'
        )
        assert.equal(
          (await store.getLegacyEntitlementSummary(entries)).pending,
          4
        )
      }
    )

    await context.test(
      '40 simultaneous legacy accounts claim only one permanent external owner',
      async () => {
        const external = externalId()
        await store.registerLegacyEntitlements([{ externalId: external }])
        const users = Array.from({ length: 40 }, () => userId('legacyRace'))
        const results = await Promise.all(
          users.map(id => store.claimLegacyEntitlement(external, id))
        )
        const winners = results.flatMap((value, index) =>
          value ? [index] : []
        )
        assert.equal(winners.length, 1)
        const winner = users[winners[0]]
        const claim = JSON.parse(
          await rawRedis([
            'HGET',
            `${rootKey}:legacy:claims`,
            `linux_do:${external}`
          ])
        )
        assert.equal(claim.userId, winner)
        assert.equal(
          await rawRedis(['HGET', `${rootKey}:legacy:users`, winner]),
          `linux_do:${external}`
        )
        const repeat = await Promise.all(
          Array.from({ length: 20 }, () =>
            store.claimLegacyEntitlement(external, winner)
          )
        )
        assert.equal(
          repeat.every(value => value.userId === winner),
          true
        )
        const other = externalId()
        await store.registerLegacyEntitlements([{ externalId: other }])
        assert.equal(await store.claimLegacyEntitlement(other, winner), null)
        assert.equal(
          await rawRedis([
            'HGET',
            `${rootKey}:legacy:claims`,
            `linux_do:${other}`
          ]),
          null
        )
      }
    )

    await context.test(
      'unknown and invalid external identities never create a Redis user',
      async () => {
        const id = userId('unknownLegacy')
        assert.equal(await store.claimLegacyEntitlement(externalId(), id), null)
        assert.equal(await store.getUserAccess(id), null)
        for (const external of [123, '01', '1e3', '9'.repeat(33)]) {
          await assert.rejects(
            store.claimLegacyEntitlement(external, id),
            error => isError(error, 'INVITATION_INVALID_ENTITLEMENTS')
          )
        }
      }
    )

    await context.test(
      'one Redis account racing two legacy identities binds only one identity',
      async () => {
        const externalIds = [externalId(), externalId()]
        await store.registerLegacyEntitlements(
          externalIds.map(externalId => ({ externalId }))
        )
        const id = userId('legacyDoubleIdentity')
        const results = await Promise.all(
          externalIds.map(external =>
            store.claimLegacyEntitlement(external, id)
          )
        )
        assert.equal(results.filter(Boolean).length, 1)
        const winner = externalIds[results.findIndex(Boolean)]
        assert.equal(
          await rawRedis(['HGET', `${rootKey}:legacy:users`, id]),
          `linux_do:${winner}`
        )
        assert.equal(
          (
            await store.getLegacyEntitlementSummary(
              externalIds.map(externalId => ({ externalId }))
            )
          ).bound,
          1
        )
      }
    )

    await context.test(
      'legacy registration keeps invite ownership and revocations byte-for-byte',
      async () => {
        const active = await reserved()
        const invited = userId('legacyInvited')
        await store.redeemReservation(active.token, invited)
        const revoked = userId('legacyRevoked')
        await store.grantLegacyUsers([revoked])
        await changeRecord(`${rootKey}:users`, revoked, {
          revokedAt: Date.now()
        })
        const revokedCode = await reserved()
        const revokedCodeUser = userId('legacyRevokedCode')
        await store.redeemReservation(revokedCode.token, revokedCodeUser)
        await changeRecord(`${rootKey}:issued`, revokedCode.record.hash, {
          revokedAt: Date.now()
        })
        const before = await Promise.all(
          [invited, revoked, revokedCodeUser].map(id =>
            rawRedis(['HGET', `${rootKey}:users`, id])
          )
        )
        const beforeCodes = await Promise.all(
          [active.record.hash, revokedCode.record.hash].map(hash =>
            rawRedis(['HGET', `${rootKey}:issued`, hash])
          )
        )
        const entries = [invited, revoked, revokedCodeUser].map(userId => ({
          externalId: externalId(),
          userId
        }))
        await store.registerLegacyEntitlements(entries)
        assert.deepEqual(
          await Promise.all(
            [invited, revoked, revokedCodeUser].map(id =>
              rawRedis(['HGET', `${rootKey}:users`, id])
            )
          ),
          before
        )
        assert.deepEqual(
          await Promise.all(
            [active.record.hash, revokedCode.record.hash].map(hash =>
              rawRedis(['HGET', `${rootKey}:issued`, hash])
            )
          ),
          beforeCodes
        )
        assert.equal(
          (await store.claimLegacyEntitlement(entries[0].externalId, invited))
            .kind,
          'invite'
        )
        assert.equal(
          await store.claimLegacyEntitlement(entries[1].externalId, revoked),
          null
        )
        assert.equal(
          await store.claimLegacyEntitlement(
            entries[2].externalId,
            revokedCodeUser
          ),
          null
        )
        assert.equal(
          await store.claimLegacyEntitlement(
            entries[1].externalId,
            userId('revokedReplay')
          ),
          null
        )
        assert.deepEqual(
          await Promise.all(
            [invited, revoked, revokedCodeUser].map(id =>
              rawRedis(['HGET', `${rootKey}:users`, id])
            )
          ),
          before
        )
      }
    )

    await context.test(
      'a conflicting legacy batch writes no partial identities or replacement owners',
      async () => {
        const external = externalId()
        const owner = userId('legacyOwner')
        await store.registerLegacyEntitlements([
          { externalId: external, userId: owner }
        ])
        const other = externalId()
        await assert.rejects(
          store.registerLegacyEntitlements([
            { externalId: other },
            { externalId: external, userId: userId('legacyReplacement') }
          ]),
          error => isError(error, 'INVITATION_LEGACY_CONFLICT')
        )
        assert.equal(
          await rawRedis([
            'HGET',
            `${rootKey}:legacy:entitlements`,
            `linux_do:${other}`
          ]),
          null
        )
        assert.equal(
          (await store.claimLegacyEntitlement(external, owner)).userId,
          owner
        )
      }
    )

    await context.test(
      'an unclaimed revoked entitlement remains revoked across retries',
      async () => {
        const external = externalId()
        const entries = [{ externalId: external }]
        await store.registerLegacyEntitlements(entries)
        await changeRecord(
          `${rootKey}:legacy:entitlements`,
          `linux_do:${external}`,
          { revokedAt: Date.now() }
        )
        const id = userId('revokedPurchase')
        assert.equal(await store.claimLegacyEntitlement(external, id), null)
        assert.equal(
          (await store.registerLegacyEntitlements(entries)).summary
            .revokedEntitlements,
          1
        )
        await assert.rejects(
          store.registerLegacyEntitlements([
            { externalId: external, userId: id }
          ]),
          error => isError(error, 'INVITATION_LEGACY_CONFLICT')
        )
        assert.equal(await store.getUserAccess(id), null)
      }
    )

    await context.test(
      'lost Lua legacy registration and claim responses retry without regranting',
      async inner => {
        const external = externalId()
        const owner = userId('legacyLostOwner')
        const entries = [{ externalId: external, userId: owner }]
        let drop = true
        const stub = inner.mock.method(
          globalThis,
          'fetch',
          async (url, options) => {
            const response = await mappedFetch(url, options)
            const command = JSON.parse(options.body)
            if (
              drop &&
              command[0] === 'EVAL' &&
              command[1].includes('local bindingsAdded = 0')
            ) {
              drop = false
              await response.arrayBuffer()
              throw new Error('FORBIDDEN_LOST_LEGACY_LUA_RESPONSE')
            }
            return response
          }
        )
        await assert.rejects(store.registerLegacyEntitlements(entries), error =>
          isError(error, 'INVITATION_STORE_UNAVAILABLE')
        )
        stub.mock.restore()
        const repeat = await store.registerLegacyEntitlements(entries)
        assert.equal(repeat.added, 0)
        assert.equal(repeat.bindingsAdded, 0)
        assert.equal(repeat.summary.ready, true)
        const pending = externalId()
        await store.registerLegacyEntitlements([{ externalId: pending }])
        drop = true
      const buyer = userId('legacyLostClaim')
        const claimStub = inner.mock.method(
          globalThis,
          'fetch',
          async (url, options) => {
            const response = await mappedFetch(url, options)
            const command = JSON.parse(options.body)
            if (
              drop &&
              command[0] === 'EVAL' &&
            command[2] === 4 &&
            command[3] === `${rootKey}:legacy:entitlements` &&
            command[7] === `linux_do:${pending}` &&
            command[8] === buyer
            ) {
              drop = false
              await response.arrayBuffer()
              throw new Error('FORBIDDEN_LOST_LEGACY_CLAIM')
            }
            return response
          }
        )
        await assert.rejects(
          store.claimLegacyEntitlement(pending, buyer),
          error => isError(error, 'INVITATION_STORE_UNAVAILABLE')
        )
        claimStub.mock.restore()
        assert.equal(
          (await store.claimLegacyEntitlement(pending, buyer)).userId,
          buyer
        )
        assert.equal(
          await store.claimLegacyEntitlement(
            pending,
            userId('legacyLostReplay')
          ),
          null
        )
      }
    )

    await context.test(
      'expiring or malformed legacy ledgers fail before any partial mutation',
      async () => {
        const key = `${rootKey}:legacy:entitlements`
        const external = externalId()
        assert.equal(await rawRedis(['PEXPIRE', key, 600000]), 1)
        try {
          await assert.rejects(
            store.registerLegacyEntitlements([{ externalId: external }]),
            error => isError(error, 'INVITATION_STORE_UNAVAILABLE')
          )
          assert.equal(
            await rawRedis(['HGET', key, `linux_do:${external}`]),
            null
          )
        } finally {
          await rawRedis(['PERSIST', key])
        }
        const inverse = `${rootKey}:legacy:users`
        const backup = `${inverse}:fixture_saved`
        await rawRedis(['RENAME', inverse, backup])
        await rawRedis(['SET', inverse, 'wrong-type'])
        try {
          await assert.rejects(
            store.registerLegacyEntitlements([{ externalId: external }]),
            error => isError(error, 'INVITATION_STORE_UNAVAILABLE')
          )
          assert.equal(
            await rawRedis(['HGET', key, `linux_do:${external}`]),
            null
          )
        } finally {
          await rawRedis(['DEL', inverse])
          await rawRedis(['RENAME', backup, inverse])
        }
      }
    )

    await context.test(
      'malformed authoritative identity JSON cannot create a claim or partial batch',
      async () => {
        const external = externalId()
        const key = `${rootKey}:legacy:entitlements`
        await store.registerLegacyEntitlements([{ externalId: external }])
        const current = await rawRedis(['HGET', key, `linux_do:${external}`])
        await rawRedis([
          'HSET',
          key,
          `linux_do:${external}`,
          JSON.stringify({
            externalKey: `linux_do:${external}`,
            registeredAt: null
          })
        ])
        const id = userId('invalidLegacyLedger')
        const other = externalId()
        try {
          await assert.rejects(
            store.claimLegacyEntitlement(external, id),
            error => isError(error, 'INVITATION_STORE_UNAVAILABLE')
          )
          await assert.rejects(
            store.registerLegacyEntitlements([
              { externalId: other },
              { externalId: external }
            ]),
            error => isError(error, 'INVITATION_STORE_UNAVAILABLE')
          )
          assert.equal(await store.getUserAccess(id), null)
          assert.equal(
            await rawRedis([
              'HGET',
              `${rootKey}:legacy:claims`,
              `linux_do:${external}`
            ]),
            null
          )
          assert.equal(await rawRedis(['HGET', key, `linux_do:${other}`]), null)
        } finally {
          await rawRedis(['HSET', key, `linux_do:${external}`, current])
        }
      }
    )

    await context.test(
      'a lost successful Lua redemption response retries safely for the original account',
      async inner => {
        const { record, token } = await reserved()
        const id = userId('lostResponse')
        let drop = true
        inner.mock.method(globalThis, 'fetch', async (url, options) => {
          const command = JSON.parse(options.body)
          const response = await mappedFetch(url, options)
          if (
            drop &&
            command[0] === 'EVAL' &&
            command[1].includes('code.redeemedBy = ARGV[2]')
          ) {
            drop = false
            await response.arrayBuffer()
            throw new Error('simulated response lost after Lua execution')
          }
          return response
        })
        await assert.rejects(store.redeemReservation(token, id), error =>
          isError(error, 'INVITATION_STORE_UNAVAILABLE')
        )
        assert.equal((await store.getUserAccess(id)).codeHash, record.hash)
        assert.equal(
          (await store.redeemReservation(token, id)).codeHash,
          record.hash
        )
        await assert.rejects(
          store.redeemReservation(token, userId('replay')),
          error => isError(error, 'INVITATION_UNAVAILABLE')
        )
      }
    )

    await context.test(
      'network and provider failures fail closed without credential disclosure',
      async inner => {
        const transport = inner.mock.method(globalThis, 'fetch', async () => {
          throw new Error('private redis-fixture-token failure')
        })
        for (const operation of [
          () => store.getUserAccess(userId('offline')),
          () => store.getReservation(randomHash()),
          () => store.reserveInvite(randomHash(), randomHash()),
          () => store.redeemReservation(randomHash(), userId('offline')),
          () => store.issueInvites(records()),
          () => store.checkRateLimit(randomHash()),
          () =>
            store.claimLegacyEntitlement(externalId(), userId('offlineLegacy')),
          () =>
            store.registerLegacyEntitlements([{ externalId: externalId() }]),
          () =>
            store.getLegacyEntitlementSummary([{ externalId: externalId() }])
        ])
          await assert.rejects(operation(), error => {
            assert.equal(error.message.includes('redis-fixture-token'), false)
            return isError(error, 'INVITATION_STORE_UNAVAILABLE')
          })
        for (const raw of ['true', '1', 'null', '"unexpected"']) {
          transport.mock.mockImplementation(async () => new Response(
            JSON.stringify({ result: ['OK', raw] }), { status: 200 }
          ))
          await assert.rejects(store.getLegacyEntitlementSummary([{ externalId: externalId() }]),
            error => isError(error, 'INVITATION_STORE_UNAVAILABLE'))
        }
      }
    )

    await context.test(
      'Redis health rejects expiring issued or user ledgers without resetting their contents',
      async () => {
        const healthy = await store.checkStoreHealth()
        assert.equal(healthy.backend, 'redis')
        assert.equal(healthy.issuedCount > 0, true)
        assert.equal(healthy.authorizedCount > 0, true)
        for (const key of [
          `${rootKey}:issued`,
          `${rootKey}:users`,
          `${rootKey}:legacy:entitlements`,
          `${rootKey}:legacy:claims`,
          `${rootKey}:legacy:users`
        ]) {
          assert.equal(await rawRedis(['PEXPIRE', key, 600000]), 1)
          try {
            await assert.rejects(store.checkStoreHealth(), error =>
              isError(error, 'INVITATION_STORE_UNAVAILABLE')
            )
          } finally {
            assert.equal(await rawRedis(['PERSIST', key]), 1)
          }
          assert.deepEqual(await store.checkStoreHealth(), healthy)
        }
      }
    )
  }
)
