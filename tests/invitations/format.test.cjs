const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const invitation = require('../../lib/invitation')
const format = require('../../lib/invitations/format')

test('empty, truncated, oversized and arbitrary-prefix codes cannot pass syntax checks', () => {
  const malicious = [
    'YJYS-AAAA-',
    'YJYS--',
    '--',
    'ARBITRARY-AAAA-',
    'YJYS-AAAA-A',
    'YJYS-AAAA-AAAAA',
    'YJYS-A-AAAA',
    'OTHER-AAAA-BBBB',
    'YJYS-AAAA-BBBB-extra',
    'YJYS-0000-BBBB',
    'YJYS-OOOO-BBBB',
    'YJYS-IIII-BBBB',
    'YJYS-LLLL-BBBB',
    'YJYS_AAAA_BBBB',
    'YJYS-AAAAAAAA-AAAAAAAA-AAAAAAAA',
    'YJYS-AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAA',
    'YJYS-AAAAAAAA-AAAAAAAA-AAAAAAAA-AAAAAAAAA',
    'YJYſ-AAAA-BBBB',
    'YJYS–AAAA–BBBB',
    ' '.repeat(256) + 'YJYS-AAAA-BBBB',
    '',
    '   ',
    null,
    undefined,
    123,
    {}
  ]
  for (const value of malicious) {
    assert.equal(format.normalizeInviteCode(value), null)
    assert.throws(() => invitation.hashInviteCode(value), {
      code: 'INVALID_INVITE_FORMAT'
    })
  }
})

test('permitted input aliases have one stable registry identity', () => {
  const canonical = 'YJYS-AAAA-BBBB'
  const aliases = ['yjys-aaaa-bbbb', 'YJYSAAAABBBB', '  yjys aa aa bb bb\n']
  for (const alias of aliases) {
    assert.equal(format.normalizeInviteCode(alias), canonical)
    assert.equal(
      invitation.hashInviteCode(alias),
      invitation.hashInviteCode(canonical)
    )
  }
  assert.equal(
    format.normalizeInviteCode('linuxdoaaaabbbb'),
    'LINUXDO-AAAA-BBBB'
  )
  assert.equal(format.isLegacyInviteCode(canonical), true)
})

test('new batches are high entropy random codes with a fixed canonical shape', () => {
  const seen = new Set()
  for (let index = 0; index < 1000; index++) {
    const code = invitation.generateInviteCode({
      prefix: index % 2 ? 'YJYS' : 'LINUXDO'
    })
    assert.equal(format.normalizeInviteCode(code), code)
    assert.equal(format.isLegacyInviteCode(code), false)
    assert.equal(code.split('-').slice(1).join('').length, 32)
    assert.equal(
      format.normalizeInviteCode(code.replaceAll('-', '').toLowerCase()),
      code
    )
    assert.equal(seen.has(code), false)
    seen.add(code)
  }
})

test('public configuration and old signing options cannot authorize or create legacy codes', () => {
  for (const removed of [
    'verifyInviteCode',
    'computeSignature',
    'signUserActivation',
    'verifyUserActivation'
  ]) {
    assert.equal(invitation[removed], undefined)
  }
  assert.throws(() =>
    invitation.generateInviteCode({ secret: 'public-old-secret' })
  )
  assert.throws(() => invitation.generateInviteCode({ sigLength: 0 }))
  assert.throws(() => invitation.generateInviteCode({ prefix: 'ARBITRARY' }))
  assert.equal(
    invitation.hashInviteCode('YJYS-AAAA-BBBB'),
    crypto.createHash('sha256').update('YJYS-AAAA-BBBB', 'utf8').digest('hex')
  )
})

test('shared format module works without Node globals or server imports', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '../../lib/invitations/format.js'),
    'utf8'
  )
  const context = { module: { exports: {} } }
  vm.runInNewContext(source, context)
  assert.equal(
    context.module.exports.normalizeInviteCode('yjysaaaabbbb'),
    'YJYS-AAAA-BBBB'
  )
  assert.equal(context.module.exports.normalizeInviteCode('YJYS--'), null)
})
