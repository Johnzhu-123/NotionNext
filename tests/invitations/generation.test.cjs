const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { hashInviteCode } = require('../../lib/invitation')
const generator = require('../../scripts/generate-invites')
const manager = require('../../scripts/manage-invites')

function temporaryWorkspace(context) {
  const temporaryRoot = fs.realpathSync(os.tmpdir())
  const directory = fs.mkdtempSync(
    path.join(temporaryRoot, 'notionnext-invites-test-')
  )
  const init = spawnSync('git', ['init', '--quiet'], {
    cwd: directory,
    encoding: 'utf8',
    windowsHide: true
  })
  assert.equal(init.status, 0)
  fs.writeFileSync(
    path.join(directory, '.gitignore'),
    'ldstore-cards-*.txt\ninvites-*.txt\n/private/\n'
  )
  context.after(() => {
    const resolved = path.resolve(directory)
    assert.equal(path.dirname(resolved), temporaryRoot)
    assert.equal(
      path.basename(resolved).startsWith('notionnext-invites-test-'),
      true
    )
    fs.rmSync(resolved, { recursive: true, force: true })
  })
  return directory
}

test('draft generation produces 100 unique private lines and a manifest containing only hashes', async context => {
  const root = temporaryWorkspace(context)
  let calls = 0
  const result = await generator.run(
    { count: 100, prefix: 'YJYS', register: false },
    {
      root,
      issueInvites: async () => {
        calls++
        throw new Error('must not call')
      }
    }
  )
  const cards = fs.readFileSync(result.cardsPath, 'utf8')
  const codes = cards.trimEnd().split('\n')
  assert.equal(codes.length, 100)
  assert.equal(new Set(codes).size, 100)
  assert.equal(cards.endsWith('\n'), true)
  assert.equal(cards.includes('\r'), false)
  assert.notEqual(cards.charCodeAt(0), 0xfeff)
  const manifestRaw = fs.readFileSync(result.manifestPath, 'utf8')
  const manifest = manager.validateManifest(JSON.parse(manifestRaw))
  assert.equal(manifest.count, 100)
  assert.equal(
    manifest.records.every(record => /^[a-f0-9]{64}$/.test(record.hash)),
    true
  )
  assert.equal(
    codes.some(code => manifestRaw.includes(code)),
    false
  )
  assert.equal(calls, 0)
  assert.equal(result.registration, null)
  assert.equal(
    spawnSync('git', ['check-ignore', '--quiet', result.cardsPath], {
      cwd: root
    }).status,
    0
  )
  assert.equal(
    spawnSync('git', ['check-ignore', '--quiet', result.manifestPath], {
      cwd: root
    }).status,
    0
  )
})

test('generation never overwrites inventory or writes to public, tracked or unignored destinations', async context => {
  const root = temporaryWorkspace(context)
  const existing = path.join(root, 'ldstore-cards-existing.txt')
  fs.writeFileSync(existing, 'keep this inventory unchanged\n')
  const base = { count: 1, prefix: 'YJYS', register: false }
  for (const outFile of [
    'ldstore-cards-existing.txt',
    'public/ldstore-cards-leak.txt',
    '../ldstore-cards-outside.txt',
    '.vercel/ldstore-cards-leak.txt'
  ]) {
    await assert.rejects(
      generator.run({ ...base, outFile }, { root }),
      generator.InvitationCliError
    )
  }
  assert.throws(
    () => generator.assertSafeOutputPath('unignored.txt', root),
    generator.InvitationCliError
  )
  const tracked = path.join(root, 'ldstore-cards-tracked.txt')
  fs.writeFileSync(tracked, 'tracked\n')
  assert.equal(
    spawnSync('git', ['add', '--force', 'ldstore-cards-tracked.txt'], {
      cwd: root
    }).status,
    0
  )
  assert.throws(
    () => generator.assertSafeOutputPath(tracked, root),
    generator.InvitationCliError
  )
  assert.equal(
    fs.readFileSync(existing, 'utf8'),
    'keep this inventory unchanged\n'
  )
  assert.equal(fs.existsSync(path.join(root, 'private')), false)
  assert.equal(fs.existsSync(path.join(root, 'public')), false)
})

test('historical inventory is compared before generation and incomplete batches fail', context => {
  const root = temporaryWorkspace(context)
  fs.mkdirSync(path.join(root, 'private', 'invitations'), { recursive: true })
  fs.writeFileSync(path.join(root, 'ldstore-cards-old.txt'), 'YJYS-AAAA-BBBB\n')
  fs.writeFileSync(
    path.join(root, 'private/invitations/invites-old.txt'),
    '# header\nLINUXDO-CCCC-DDDD\n'
  )
  const history = generator.readExistingCodes(root)
  assert.equal(history.size, 2)
  assert.equal(history.has('YJYS-AAAA-BBBB'), true)
  const first = 'YJYS-AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA'
  const second = 'YJYS-BBBBBBBB-BBBBBBBB-BBBBBBBB-BBBBBBBB'
  let calls = 0
  assert.deepEqual(
    generator.generateBatch(1, {
      excludedCodes: new Set([first]),
      generator: () => (++calls === 1 ? first : second)
    }),
    [second]
  )
  assert.throws(
    () => generator.generateBatch(2, { generator: () => first }),
    generator.InvitationCliError
  )
})

test('registration failure or partial registration never creates a sale receipt', async context => {
  const root = temporaryWorkspace(context)
  const options = { count: 2, prefix: 'YJYS', register: true }
  await assert.rejects(
    generator.run(options, {
      root,
      issueInvites: async () => {
        throw new Error('private-credential-must-not-appear')
      }
    }),
    error =>
      error instanceof generator.InvitationCliError &&
      !error.message.includes('private-credential')
  )
  await assert.rejects(
    generator.run(options, {
      root,
      issueInvites: async () => ({ added: 1, existing: 0, total: 1 })
    }),
    generator.InvitationCliError
  )
  assert.equal(
    fs
      .readdirSync(path.join(root, generator.PRIVATE_DIRECTORY))
      .some(name => name.startsWith('invites-registration-')),
    false
  )
})

test('successful full registration records the exact issued hashes and a private receipt', async context => {
  const root = temporaryWorkspace(context)
  let received
  const result = await generator.run(
    { count: 3, prefix: 'LINUXDO', register: true },
    {
      root,
      issueInvites: async records => {
        received = records
        return { added: records.length, existing: 0, total: records.length }
      }
    }
  )
  const codes = fs.readFileSync(result.cardsPath, 'utf8').trimEnd().split('\n')
  assert.deepEqual(
    received.map(record => record.hash),
    codes.map(hashInviteCode)
  )
  assert.equal(result.registration.result.total, 3)
  assert.equal(fs.existsSync(result.registration.receiptPath), true)
})

test('legacy import requires an explicit file and flag and never auto-imports other batches', async context => {
  const root = temporaryWorkspace(context)
  fs.writeFileSync(
    path.join(root, 'invites-issued.txt'),
    '# issued list\nYJYS-AAAA-BBBB\n'
  )
  fs.writeFileSync(
    path.join(root, 'ldstore-cards-unsold.txt'),
    'YJYS-CCCC-DDDD\n'
  )
  assert.throws(
    () => manager.parseArgs(['import', '--legacy']),
    generator.InvitationCliError
  )
  assert.throws(
    () => manager.parseIssuedList('YJYS-AAAA-BBBB', { legacy: false }),
    generator.InvitationCliError
  )
  let received
  const options = manager.parseArgs([
    'import',
    '--file=invites-issued.txt',
    '--legacy'
  ])
  const dependencies = {
    root,
    issueInvites: async records => {
      received = records
      return { added: records.length, existing: 0, total: records.length }
    }
  }
  const result = await manager.run(options, dependencies)
  assert.equal(received.length, 1)
  assert.equal(received[0].hash, hashInviteCode('YJYS-AAAA-BBBB'))
  assert.equal(received[0].legacy, true)
  const repeated = await manager.run(options, {
    root,
    issueInvites: async records => {
      assert.deepEqual(records, received)
      return { added: 0, existing: 1, total: 1 }
    }
  })
  assert.equal(result.manifestPath, repeated.manifestPath)
  assert.equal(repeated.registration.result.existing, 1)
})

test('malformed, duplicated or plaintext-bearing manifests and mixed legacy imports are rejected', () => {
  const code = 'YJYS-AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA'
  const manifest = generator.createManifest([code], 'YJYS')
  assert.equal(manager.validateManifest(manifest), manifest)
  assert.throws(
    () => manager.validateManifest({ ...manifest, codes: [code] }),
    generator.InvitationCliError
  )
  assert.throws(
    () => manager.validateManifest({ ...manifest, count: 2 }),
    generator.InvitationCliError
  )
  assert.throws(
    () =>
      manager.validateManifest({
        ...manifest,
        records: [{ ...manifest.records[0], code }]
      }),
    generator.InvitationCliError
  )
  assert.throws(
    () =>
      manager.parseIssuedList('YJYS-AAAA-BBBB\nyjysaaaabbbb', { legacy: true }),
    generator.InvitationCliError
  )
  assert.throws(
    () => manager.parseIssuedList(`YJYS-AAAA-BBBB\n${code}`, { legacy: true }),
    generator.InvitationCliError
  )
  assert.throws(
    () =>
      manager.validateManifest({
        ...manifest,
        records: [{ ...manifest.records[0], legacy: true }]
      }),
    generator.InvitationCliError
  )
})

test('CLI count validation rejects zero, huge values and old secret flags', () => {
  for (const args of [
    ['0'],
    ['2001'],
    ['999999999999999999'],
    ['1', '2'],
    ['-1'],
    ['10', '--secret=old']
  ]) {
    assert.throws(() => generator.parseArgs(args), generator.InvitationCliError)
  }
  assert.equal(generator.parseArgs(['100', '--register']).count, 100)
})

test('verified user migration is private, explicit, deduplicated and read-only by default', async context => {
  const root = temporaryWorkspace(context)
  const directory = path.join(root, generator.PRIVATE_DIRECTORY)
  fs.mkdirSync(directory, { recursive: true })
  const filename = path.join(directory, 'verified-userIds.json')
  fs.writeFileSync(
    filename,
    JSON.stringify(['user_reviewedA', 'user_reviewedB', 'user_reviewedA'])
  )
  const before = fs.readdirSync(directory)
  let calls = 0
  const options = manager.parseArgs(['grant-users', `--file=${filename}`])
  const dependencies = {
    root,
    grantLegacyUsers: async () => {
      calls++
      throw new Error('must not write')
    }
  }
  const result = await manager.run(options, dependencies)
  assert.equal(result.count, 2)
  assert.equal(result.duplicateCount, 1)
  assert.equal(result.registration, null)
  assert.equal(calls, 0)
  assert.deepEqual(fs.readdirSync(directory), before)
  const registered = await manager.run(
    { ...options, register: true },
    {
      root,
      grantLegacyUsers: async userIds => {
        assert.deepEqual(userIds, ['user_reviewedA', 'user_reviewedB'])
        return { added: 1, existing: 1, total: 2 }
      }
    }
  )
  assert.equal(registered.registration.result.total, 2)
  assert.equal(fs.existsSync(registered.registration.receiptPath), true)
})

test('user grants reject unreviewed formats, public and tracked files, and hidden mutation flags', async context => {
  const root = temporaryWorkspace(context)
  for (const raw of [
    JSON.stringify({ users: ['user_one'] }),
    '[]',
    '["role_admin"]',
    '["user_one", {}]'
  ]) {
    assert.throws(
      () => manager.parseVerifiedUsers(raw),
      generator.InvitationCliError
    )
  }
  assert.throws(
    () => manager.parseArgs(['grant-users', '--file=users.json', '--legacy']),
    generator.InvitationCliError
  )
  assert.throws(
    () => manager.parseArgs(['register', '--file=manifest.json', '--register']),
    generator.InvitationCliError
  )
  const publicDirectory = path.join(root, 'public')
  fs.mkdirSync(publicDirectory)
  fs.writeFileSync(path.join(publicDirectory, 'users.json'), '["user_one"]')
  await assert.rejects(
    manager.run(
      { command: 'grant-users', file: 'public/users.json', register: true },
      { root }
    ),
    generator.InvitationCliError
  )
  fs.writeFileSync(path.join(root, 'users.json'), '["user_one"]')
  await assert.rejects(
    manager.run(
      { command: 'grant-users', file: 'users.json', register: false },
      { root }
    ),
    generator.InvitationCliError
  )
})

function legacySummary(count = 2, prebound = 1) {
  return {
    total: count,
    registered: count,
    missing: 0,
    prebound,
    matchedBindings: prebound,
    bindingConflicts: 0,
    bound: prebound,
    pending: count - prebound,
    revokedEntitlements: 0,
    revokedUsers: 0,
    ready: true
  }
}

test('verified external migration is private and read-only by default with a redacted durable receipt', async context => {
  const root = temporaryWorkspace(context)
  const directory = path.join(root, generator.PRIVATE_DIRECTORY)
  fs.mkdirSync(directory, { recursive: true })
  const filename = path.join(directory, 'verified-entitlements.json')
  const records = [
    {
      externalId: '1234567890123456789012345',
      userId: 'user_reviewedExternalFixture'
    },
    { externalId: '1234567890123456789012346' }
  ]
  fs.writeFileSync(filename, JSON.stringify([...records, records[0]]))
  const options = manager.parseArgs([
    'register-entitlements',
    `--file=${filename}`
  ])
  let writes = 0
  const before = fs.readdirSync(directory)
  const local = await manager.run(options, {
    root,
    registerLegacyEntitlements: async () => {
      writes++
      throw new Error()
    }
  })
  assert.equal(local.count, 2)
  assert.equal(local.preboundCount, 1)
  assert.equal(local.pendingCount, 1)
  assert.equal(local.duplicateCount, 1)
  assert.equal(local.registration, null)
  assert.equal(writes, 0)
  assert.deepEqual(fs.readdirSync(directory), before)
  const result = await manager.run(
    { ...options, register: true },
    {
      root,
      registerLegacyEntitlements: async input => {
        assert.deepEqual(input, records)
        return {
          added: 2,
          existing: 0,
          total: 2,
          bindingsAdded: 1,
          bindingsExisting: 0,
          summary: {
            ...legacySummary(),
            leakedProviderDetail: 'FORBIDDEN_RECEIPT_DETAIL'
          },
          leakedToken: 'FORBIDDEN_RECEIPT_TOKEN'
        }
      }
    }
  )
  const receipt = fs.readFileSync(result.registration.receiptPath, 'utf8')
  assert.doesNotMatch(
    receipt,
    /user_reviewedExternalFixture|123456789012345678901234|FORBIDDEN/
  )
  const parsed = JSON.parse(receipt)
  assert.match(parsed.listHash, /^[a-f0-9]{64}$/)
  assert.deepEqual(parsed.registration.summary, legacySummary())
  assert.equal(parsed.registration.bindingsAdded, 1)
})

test('check-entitlements verifies only persisted counts without writing files or granting access', async context => {
  const root = temporaryWorkspace(context)
  const directory = path.join(root, generator.PRIVATE_DIRECTORY)
  fs.mkdirSync(directory, { recursive: true })
  const filename = path.join(directory, 'check-entitlements.json')
  const records = [
    { externalId: '123', userId: 'user_checkedExternalFixture' },
    { externalId: '124' }
  ]
  fs.writeFileSync(filename, JSON.stringify(records))
  const before = fs.readdirSync(directory)
  const options = manager.parseArgs([
    'check-entitlements',
    `--file=${filename}`
  ])
  let checks = 0
  const result = await manager.run(options, {
    root,
    getLegacyEntitlementSummary: async input => {
      checks++
      assert.deepEqual(input, records)
      return { ...legacySummary(), rawIdentity: 'FORBIDDEN_CHECK_IDENTITY' }
    },
    registerLegacyEntitlements: async () => {
      throw new Error('must not register')
    }
  })
  assert.equal(checks, 1)
  assert.deepEqual(result.summary, legacySummary())
  assert.doesNotMatch(
    JSON.stringify(result),
    /user_checkedExternalFixture|FORBIDDEN/
  )
  assert.deepEqual(fs.readdirSync(directory), before)
  const incomplete = await manager.run(options, {
    root,
    getLegacyEntitlementSummary: async () => ({
      ...legacySummary(),
      registered: 1,
      missing: 1,
      pending: 0,
      ready: false
    })
  })
  assert.equal(incomplete.summary.ready, false)
})

test('partial, conflicting or failed external registrations never create a successful receipt', async context => {
  const root = temporaryWorkspace(context)
  const directory = path.join(root, generator.PRIVATE_DIRECTORY)
  fs.mkdirSync(directory, { recursive: true })
  const filename = path.join(directory, 'failed-entitlements.json')
  fs.writeFileSync(
    filename,
    JSON.stringify([
      { externalId: '123', userId: 'user_partialExternalFixture' },
      { externalId: '124' }
    ])
  )
  const options = manager.parseArgs([
    'register-entitlements',
    `--file=${filename}`,
    '--register'
  ])
  for (const registerLegacyEntitlements of [
    async () => {
      throw new Error('FORBIDDEN_PRIVATE_PROVIDER_ERROR')
    },
    async () => ({
      added: 1,
      existing: 0,
      total: 2,
      bindingsAdded: 1,
      bindingsExisting: 0,
      summary: legacySummary()
    }),
    async () => ({
      added: 2,
      existing: 0,
      total: 2,
      bindingsAdded: 0,
      bindingsExisting: 0,
      summary: legacySummary()
    }),
    async () => ({
      added: 2, existing: 0, total: 2, bindingsAdded: 1, bindingsExisting: 0,
      summary: { ...legacySummary(), bound: 0, pending: 2 }
    }),
    async () => ({
      added: 2,
      existing: 0,
      total: 2,
      bindingsAdded: 0,
      bindingsExisting: 1,
      summary: {
        ...legacySummary(),
        matchedBindings: 0,
        bindingConflicts: 1,
        ready: false
      }
    })
  ]) {
    const before = fs.readdirSync(directory)
    await assert.rejects(
      manager.run(options, { root, registerLegacyEntitlements }),
      error => {
        assert.equal(error instanceof generator.InvitationCliError, true)
        assert.doesNotMatch(
          String(error),
          /FORBIDDEN_PRIVATE|user_partialExternalFixture/
        )
        return true
      }
    )
    assert.deepEqual(fs.readdirSync(directory), before)
  }
})

test('external migration rejects weak identities, conflicting owners, public paths and hidden flags', async context => {
  const root = temporaryWorkspace(context)
  for (const raw of [
    '[]',
    '[123]',
    '[{"externalId":123}]',
    '[{"externalId":"01"}]',
    '[{"externalId":"123","metadata":{"verified":true}}]',
    '[{"externalId":"123","userId":"user_one"},{"externalId":"123","userId":"user_two"}]',
    '[{"externalId":"123","userId":"user_one"},{"externalId":"124","userId":"user_one"}]',
    JSON.stringify([{ externalId: '9'.repeat(33) }])
  ])
    assert.throws(
      () => manager.parseVerifiedEntitlements(raw),
      generator.InvitationCliError
    )
  for (const args of [
    ['check-entitlements', '--file=identities.json', '--register'],
    ['register-entitlements', '--file=identities.json', '--legacy'],
    ['register-entitlements', '--file=identities.json', '--prepare'],
    ['register-entitlements', '--file=identities.json', '--batch-id=override']
  ])
    assert.throws(() => manager.parseArgs(args), generator.InvitationCliError)
  fs.mkdirSync(path.join(root, 'public'))
  fs.writeFileSync(
    path.join(root, 'public', 'identities.json'),
    '[{"externalId":"123"}]'
  )
  await assert.rejects(
    manager.run(
      {
        command: 'register-entitlements',
        file: 'public/identities.json',
        register: true
      },
      { root }
    ),
    generator.InvitationCliError
  )
  fs.writeFileSync(path.join(root, 'identities.json'), '[{"externalId":"123"}]')
  await assert.rejects(
    manager.run(
      { command: 'check-entitlements', file: 'identities.json' },
      { root }
    ),
    generator.InvitationCliError
  )
})

test('generated manifest registers through the actual store contract without a network request', async context => {
  const { issueInvites } = require('../../lib/invitations/store')
  const names = [
    'INVITATION_STORE_BACKEND',
    'INVITATION_REDIS_REST_URL',
    'INVITATION_REDIS_REST_TOKEN'
  ]
  const original = Object.fromEntries(
    names.map(name => [name, process.env[name]])
  )
  process.env.INVITATION_STORE_BACKEND = 'redis'
  process.env.INVITATION_REDIS_REST_URL = 'https://invitation-test.invalid'
  process.env.INVITATION_REDIS_REST_TOKEN = 'unit-test-token'
  context.after(() => {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name]
      else process.env[name] = original[name]
    }
  })
  const code = 'YJYS-AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAA'
  const manifest = generator.createManifest([code], 'YJYS')
  assert.equal(Number.isSafeInteger(manifest.issuedAt), true)
  let calls = 0
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++
    assert.equal(
      String(url).startsWith('https://invitation-test.invalid'),
      true
    )
    const body = JSON.parse(options.body)
    assert.equal(body[0], 'EVAL')
    assert.equal(body.includes(hashInviteCode(code)), true)
    return new Response(JSON.stringify({ result: ['OK', 1] }), { status: 200 })
  })
  assert.deepEqual(await issueInvites(manifest.records), {
    added: 1,
    existing: 0,
    total: 1
  })
  assert.equal(calls, 1)
})
