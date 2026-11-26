/**
 * Register a generated hash manifest or explicitly import an issued legacy
 * list. This tool never discovers or trusts historical batches automatically.
 *   node scripts/manage-invites.js register --file=private/invitations/manifest.json
 *   node scripts/manage-invites.js import --file=issued-legacy.txt --legacy
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const {
  normalizeInviteCode,
  isLegacyInviteCode,
  hashInviteCode,
  INVITATION_PREFIXES
} = require('../lib/invitation')
const {
  InvitationCliError,
  PRIVATE_DIRECTORY,
  validateCount,
  validateRegistration,
  assertSafeOutputPath,
  writePrivateFile,
  registerManifest
} = require('./generate-invites')

function parseArgs(args = process.argv.slice(2)) {
  const options = {
    command: '',
    file: '',
    legacy: false,
    prepare: false,
    batchId: '',
    register: false,
    help: false
  }
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (
      argument === 'import' ||
      argument === 'register' ||
      argument === 'grant-users' ||
      argument === 'register-entitlements' ||
      argument === 'check-entitlements'
    ) {
      if (options.command) throw new InvitationCliError('只能指定一个登记操作')
      options.command = argument
    } else if (argument.startsWith('--file=')) {
      if (options.file) throw new InvitationCliError('来源文件只能指定一次')
      options.file = argument.slice('--file='.length)
    } else if (argument === '--file') {
      if (
        options.file ||
        !args[index + 1] ||
        args[index + 1].startsWith('--')
      ) {
        throw new InvitationCliError('--file 必须指定唯一来源文件')
      }
      options.file = args[++index]
    } else if (argument === '--legacy') {
      options.legacy = true
    } else if (argument === '--prepare') {
      options.prepare = true
    } else if (argument === '--register') {
      options.register = true
    } else if (argument.startsWith('--batch-id=')) {
      options.batchId = argument.slice('--batch-id='.length)
    } else if (argument === '--help' || argument === '-h') {
      options.help = true
    } else {
      throw new InvitationCliError('不支持此参数；使用 --help 查看用法')
    }
  }
  if (!options.help && (!options.command || !options.file)) {
    throw new InvitationCliError(
      '必须明确指定登记或核对操作以及 --file 来源文件'
    )
  }
  if (options.batchId && !/^[A-Za-z0-9_-]{1,80}$/.test(options.batchId)) {
    throw new InvitationCliError(
      '批次标识仅允许 1 到 80 位字母、数字、下划线或连字符'
    )
  }
  if (options.command === 'register' && (options.prepare || options.batchId)) {
    throw new InvitationCliError('register 不支持 --prepare 或覆盖批次标识')
  }
  if (
    !['grant-users', 'register-entitlements'].includes(options.command) &&
    options.register
  ) {
    throw new InvitationCliError(
      '--register 标记只用于 grant-users 或 register-entitlements 的明确写入'
    )
  }
  if (
    ['grant-users', 'register-entitlements', 'check-entitlements'].includes(
      options.command
    ) &&
    (options.legacy || options.prepare || options.batchId)
  ) {
    throw new InvitationCliError(
      '权益清单操作只接受 --file 和登记操作的可选 --register'
    )
  }
  return options
}

function assertPrivateUserList(filename, root) {
  const absoluteRoot = fs.realpathSync(root)
  const location = path.resolve(absoluteRoot, filename)
  const relative = path.relative(absoluteRoot, location)
  const prohibited = new Set([
    '.git',
    '.next',
    '.vercel',
    'public',
    'node_modules',
    'out',
    'build'
  ])
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    path.extname(location).toLowerCase() !== '.json' ||
    relative
      .split(path.sep)
      .some(component => prohibited.has(component.toLowerCase()))
  ) {
    throw new InvitationCliError('用户授权清单必须是项目内私有目录的 JSON 文件')
  }
  let componentPath = absoluteRoot
  for (const component of relative.split(path.sep)) {
    componentPath = path.join(componentPath, component)
    if (
      fs.existsSync(componentPath) &&
      fs.lstatSync(componentPath).isSymbolicLink()
    ) {
      throw new InvitationCliError('用户授权清单路径不能包含符号链接')
    }
  }
  const gitOptions = { cwd: absoluteRoot, encoding: 'utf8', windowsHide: true }
  const tracked = spawnSync(
    'git',
    ['ls-files', '--error-unmatch', '--', relative],
    gitOptions
  )
  const ignored = spawnSync(
    'git',
    ['check-ignore', '--quiet', '--', relative],
    gitOptions
  )
  if (
    tracked.error ||
    tracked.status === 0 ||
    tracked.status === 128 ||
    ignored.error ||
    ignored.status !== 0
  ) {
    throw new InvitationCliError('用户授权清单必须已被 Git 忽略且未被跟踪')
  }
  return location
}

function parseVerifiedUsers(raw) {
  let values
  try {
    values = JSON.parse(raw)
  } catch {
    throw new InvitationCliError('用户授权清单必须是 JSON 数组')
  }
  if (
    !Array.isArray(values) ||
    values.length < 1 ||
    values.length > 2000 ||
    values.some(
      value =>
        typeof value !== 'string' || !/^user_[A-Za-z0-9_-]{1,128}$/.test(value)
    )
  ) {
    throw new InvitationCliError(
      '用户授权清单仅允许 1 到 2000 个经过审核的 Clerk user_ 标识'
    )
  }
  const userIds = [...new Set(values)]
  return {
    userIds,
    count: userIds.length,
    duplicateCount: values.length - userIds.length
  }
}

async function grantUsers(options, root, dependencies) {
  const filename = assertPrivateUserList(options.file, root)
  const { userIds, count, duplicateCount } = parseVerifiedUsers(
    readSource(filename, root)
  )
  if (!options.register) {
    return { command: 'grant-users', count, duplicateCount, registration: null }
  }
  const receiptFile = path.join(
    PRIVATE_DIRECTORY,
    `invites-users-registration-${crypto.randomUUID()}.json`
  )
  assertSafeOutputPath(receiptFile, root)
  let result
  try {
    const grant =
      dependencies.grantLegacyUsers ||
      require('../lib/invitations/store').grantLegacyUsers
    result = validateRegistration(await grant(userIds), count)
  } catch {
    throw new InvitationCliError(
      '用户授权登记失败，未确认完整写入；请检查服务端后重试'
    )
  }
  const receiptPath = writePrivateFile(
    receiptFile,
    JSON.stringify(
      {
        version: 2,
        registeredAt: Date.now(),
        listHash: crypto
          .createHash('sha256')
          .update(userIds.slice().sort().join('\n'))
          .digest('hex'),
        ...result
      },
      null,
      2
    ) + '\n',
    root
  )
  return {
    command: 'grant-users',
    count,
    duplicateCount,
    registration: { result, receiptPath }
  }
}

function parseVerifiedEntitlements(raw) {
  let values
  try {
    values = JSON.parse(raw)
  } catch {
    throw new InvitationCliError('历史权益清单必须是 JSON 数组')
  }
  if (!Array.isArray(values) || values.length < 1 || values.length > 2000) {
    throw new InvitationCliError(
      '历史权益清单必须包含 1 到 2000 个经过核实的外部身份'
    )
  }
  const { isLegacyExternalId } = require('../lib/invitations/store')
  const byExternalId = new Map()
  const userIds = new Set()
  for (const value of values) {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).some(key => !['externalId', 'userId'].includes(key)) ||
      !isLegacyExternalId(value.externalId) ||
      (value.userId !== undefined &&
        (typeof value.userId !== 'string' ||
          !/^user_[A-Za-z0-9_-]{1,128}$/.test(value.userId)))
    ) {
      throw new InvitationCliError(
        '历史权益只接受规范正十进制 externalId 和可选的审核后 Clerk userId'
      )
    }
    const previous = byExternalId.get(value.externalId)
    if (previous) {
      if (previous.userId !== value.userId) {
        throw new InvitationCliError('同一外部身份出现冲突的账户绑定，禁止登记')
      }
      continue
    }
    if (value.userId && userIds.has(value.userId)) {
      throw new InvitationCliError('同一 Clerk 账户不能绑定多个历史外部身份')
    }
    if (value.userId) userIds.add(value.userId)
    byExternalId.set(value.externalId, {
      externalId: value.externalId,
      ...(value.userId ? { userId: value.userId } : {})
    })
  }
  const records = [...byExternalId.values()]
  return {
    records,
    count: records.length,
    preboundCount: userIds.size,
    pendingCount: records.length - userIds.size,
    duplicateCount: values.length - records.length
  }
}

function validateLegacySummary(result, count, prebound) {
  const fields = [
    'total',
    'registered',
    'missing',
    'prebound',
    'matchedBindings',
    'bindingConflicts',
    'bound',
    'pending',
    'revokedEntitlements',
    'revokedUsers'
  ]
  if (
    !result ||
    fields.some(
      field => !Number.isSafeInteger(result[field]) || result[field] < 0
    ) ||
    result.total !== count ||
    result.prebound !== prebound ||
    result.registered + result.missing !== count ||
    result.bound + result.pending !== result.registered ||
    result.matchedBindings + result.bindingConflicts > prebound ||
    result.matchedBindings + result.bindingConflicts > result.bound ||
    result.revokedEntitlements > result.registered ||
    result.revokedUsers > result.bound ||
    result.ready !==
      (result.missing === 0 &&
        result.bindingConflicts === 0 &&
        result.matchedBindings === prebound)
  ) {
    throw new InvitationCliError('服务端未返回完整可靠的历史权益核对结果')
  }
  return Object.fromEntries([
    ...fields.map(field => [field, result[field]]),
    ['ready', result.ready]
  ])
}

async function registerEntitlements(options, root, dependencies) {
  const filename = assertPrivateUserList(options.file, root)
  const { records, count, preboundCount, pendingCount, duplicateCount } =
    parseVerifiedEntitlements(readSource(filename, root))
  const local = {
    command: options.command,
    count,
    preboundCount,
    pendingCount,
    duplicateCount
  }
  if (options.command === 'check-entitlements') {
    try {
      const check =
        dependencies.getLegacyEntitlementSummary ||
        require('../lib/invitations/store').getLegacyEntitlementSummary
      return {
        ...local,
        summary: validateLegacySummary(
          await check(records),
          count,
          preboundCount
        )
      }
    } catch {
      throw new InvitationCliError(
        '历史权益只读核对失败；未确认完整登记，请检查服务端后重试'
      )
    }
  }
  if (!options.register) return { ...local, registration: null }
  const receiptFile = path.join(
    PRIVATE_DIRECTORY,
    `invites-legacy-entitlements-registration-${crypto.randomUUID()}.json`
  )
  assertSafeOutputPath(receiptFile, root)
  let result
  try {
    const register =
      dependencies.registerLegacyEntitlements ||
      require('../lib/invitations/store').registerLegacyEntitlements
    const raw = validateRegistration(await register(records), count)
    const summary = validateLegacySummary(raw.summary, count, preboundCount)
    if (
      !summary.ready ||
      !Number.isSafeInteger(raw.bindingsAdded) ||
      raw.bindingsAdded < 0 ||
      !Number.isSafeInteger(raw.bindingsExisting) ||
      raw.bindingsExisting < 0 ||
      raw.bindingsAdded + raw.bindingsExisting !== preboundCount
    ) {
      throw new Error()
    }
    // Receipts and stdout contain only counts and a digest, never buyer IDs.
    result = {
      added: raw.added,
      existing: raw.existing,
      total: raw.total,
      bindingsAdded: raw.bindingsAdded,
      bindingsExisting: raw.bindingsExisting,
      summary
    }
  } catch {
    throw new InvitationCliError(
      '历史权益登记失败，未确认完整写入；既有绑定不可覆盖，请检查服务端后重试'
    )
  }
  const receiptPath = writePrivateFile(
    receiptFile,
    JSON.stringify(
      {
        version: 1,
        provider: 'oauth_custom_linux_do',
        registeredAt: Date.now(),
        listHash: crypto
          .createHash('sha256')
          .update(
            records
              .map(record => `${record.externalId}\t${record.userId || ''}`)
              .sort()
              .join('\n')
          )
          .digest('hex'),
        registration: result
      },
      null,
      2
    ) + '\n',
    root
  )
  return { ...local, registration: { result, receiptPath } }
}

function readSource(filename, root) {
  const location = path.resolve(root, filename)
  const stat = fs.statSync(location)
  if (!stat.isFile() || stat.size === 0 || stat.size > 2 * 1024 * 1024) {
    throw new InvitationCliError('来源必须是非空且小于 2 MB 的文件')
  }
  return fs.readFileSync(location, 'utf8').replace(/^\uFEFF/, '')
}

function parseIssuedList(raw, options) {
  const lines = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
  validateCount(lines.length)
  const codes = lines.map(line => normalizeInviteCode(line))
  if (codes.some(code => !code)) {
    throw new InvitationCliError(
      '来源文件必须每行一个完整注册码，不支持 CSV 或其他字段'
    )
  }
  const expectedLegacy = Boolean(options.legacy)
  if (codes.some(code => isLegacyInviteCode(code) !== expectedLegacy)) {
    throw new InvitationCliError(
      '导入旧 4-4 注册码必须显式使用 --legacy；新旧批次不能混合'
    )
  }
  if (new Set(codes).size !== codes.length) {
    throw new InvitationCliError('来源文件存在重复注册码，请核对实际已发行清单')
  }
  const prefixes = new Set(codes.map(code => code.split('-')[0]))
  if (prefixes.size !== 1) {
    throw new InvitationCliError('一个发行批次只能包含一个前缀')
  }
  const hashes = codes.map(hashInviteCode)
  // Stable batch identity makes repeated imports idempotent, without putting
  // plaintext codes or a filename into the registry or manifest.
  const batchId =
    options.batchId ||
    `import-${crypto
      .createHash('sha256')
      .update(hashes.slice().sort().join('\n'))
      .digest('hex')
      .slice(0, 32)}`
  const issuedAt = Date.now()
  return {
    version: 2,
    batchId,
    issuedAt,
    prefix: [...prefixes][0],
    count: codes.length,
    records: hashes.map(hash => ({
      hash,
      batchId,
      issuedAt,
      legacy: expectedLegacy
    }))
  }
}

function validateManifest(manifest, options = {}) {
  const manifestKeys = new Set([
    'version',
    'batchId',
    'issuedAt',
    'prefix',
    'count',
    'records'
  ])
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    Object.keys(manifest).some(key => !manifestKeys.has(key)) ||
    manifest.version !== 2 ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(manifest.batchId || '') ||
    !INVITATION_PREFIXES.includes(manifest.prefix) ||
    !Number.isSafeInteger(manifest.issuedAt) ||
    manifest.issuedAt <= 0 ||
    !Array.isArray(manifest.records)
  ) {
    throw new InvitationCliError('发行清单格式错误或版本不受支持')
  }
  validateCount(manifest.count)
  if (manifest.records.length !== manifest.count) {
    throw new InvitationCliError('发行清单数量与记录数不一致')
  }
  const keys = new Set(['hash', 'batchId', 'issuedAt', 'legacy'])
  const hashes = new Set()
  for (const record of manifest.records) {
    if (
      !record ||
      typeof record !== 'object' ||
      Array.isArray(record) ||
      Object.keys(record).some(key => !keys.has(key)) ||
      !/^[a-f0-9]{64}$/.test(record.hash || '') ||
      record.batchId !== manifest.batchId ||
      record.issuedAt !== manifest.issuedAt ||
      typeof record.legacy !== 'boolean' ||
      record.legacy !== Boolean(options.legacy)
    ) {
      throw new InvitationCliError('发行记录无效，或旧码导入缺少显式 --legacy')
    }
    hashes.add(record.hash)
  }
  if (hashes.size !== manifest.count) {
    throw new InvitationCliError('发行清单存在重复记录')
  }
  return manifest
}

function findExistingImportManifest(batchId, root, expected) {
  const location = path.join(
    root,
    PRIVATE_DIRECTORY,
    `invites-manifest-${batchId}.json`
  )
  if (!fs.existsSync(location)) return null
  let existing
  try {
    existing = validateManifest(JSON.parse(fs.readFileSync(location, 'utf8')), {
      legacy: expected.records[0].legacy
    })
  } catch (error) {
    throw new InvitationCliError(
      '同批次已有文件无效，禁止覆盖；请检查历史登记记录'
    )
  }
  const existingHashes = existing.records.map(record => record.hash).sort()
  const expectedHashes = expected.records.map(record => record.hash).sort()
  if (
    existing.prefix !== expected.prefix ||
    existingHashes.join('\n') !== expectedHashes.join('\n')
  ) {
    throw new InvitationCliError('批次标识与已有发行清单冲突，禁止覆盖')
  }
  return { manifest: existing, manifestPath: location }
}

async function run(options, dependencies = {}) {
  const root = fs.realpathSync(dependencies.root || path.join(__dirname, '..'))
  if (options.command === 'grant-users')
    return grantUsers(options, root, dependencies)
  if (['register-entitlements', 'check-entitlements'].includes(options.command))
    return registerEntitlements(options, root, dependencies)
  const raw = readSource(options.file, root)
  let manifest
  let manifestPath
  if (options.command === 'import') {
    const imported = parseIssuedList(raw, options)
    const previous = findExistingImportManifest(
      imported.batchId,
      root,
      imported
    )
    manifest = previous ? previous.manifest : imported
    manifestPath = previous
      ? previous.manifestPath
      : writePrivateFile(
          path.join(
            PRIVATE_DIRECTORY,
            `invites-manifest-${manifest.batchId}.json`
          ),
          JSON.stringify(manifest, null, 2) + '\n',
          root
        )
  } else {
    try {
      manifest = validateManifest(JSON.parse(raw), options)
    } catch (error) {
      if (error instanceof InvitationCliError) throw error
      throw new InvitationCliError('发行清单不是有效 JSON 文件')
    }
    manifestPath = path.resolve(root, options.file)
  }
  const registration = options.prepare
    ? null
    : await registerManifest(manifest, root, dependencies.issueInvites)
  return {
    count: manifest.count,
    manifestPath,
    registration,
    legacy: manifest.records[0].legacy
  }
}

async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args)
  if (options.help) {
    console.log(
      '登记新批次：node scripts/manage-invites.js register --file=发行清单.json'
    )
    console.log(
      '导入已发行旧码：node scripts/manage-invites.js import --file=已发行旧码.txt --legacy [--prepare]'
    )
    console.log('--prepare 仅创建草稿；不得将未登记的草稿作为库存销售。')
    console.log(
      '核对用户授权：node scripts/manage-invites.js grant-users --file=private/invitations/verified-userIds.json'
    )
    console.log(
      '明确写入授权：在 grant-users 命令末尾添加 --register；不会按账户创建时间自动授权。'
    )
    console.log(
      '核对历史外部权益：node scripts/manage-invites.js register-entitlements --file=private/invitations/verified-entitlements.json'
    )
    console.log(
      '明确登记历史权益：在 register-entitlements 命令末尾添加 --register；只有核实的 Linux DO 外部 ID 可领取。'
    )
    console.log(
      '只读核验服务端完整登记：node scripts/manage-invites.js check-entitlements --file=private/invitations/verified-entitlements.json'
    )
    return
  }
  const result = await run(options)
  if (result.command === 'check-entitlements') {
    console.log(JSON.stringify(result.summary))
    if (!result.summary.ready) process.exitCode = 1
    return
  }
  if (result.command === 'register-entitlements') {
    console.log(
      `已核对 ${result.count} 个唯一历史外部身份，预绑定 ${result.preboundCount} 个账户，另 ${result.pendingCount} 个等待首次登录。`
    )
    console.log(
      result.registration
        ? '已确认历史权益与预绑定完整登记；私有回执已保存，既有核销或撤销记录不会覆盖。'
        : '仅核对清单，未写入任何权益。审核清单后添加 --register 完成登记。'
    )
    if (result.registration)
      console.log(JSON.stringify(result.registration.result.summary))
    return
  }
  if (result.command === 'grant-users') {
    console.log(
      `已读取 ${result.count} 个唯一用户标识，移除 ${result.duplicateCount} 个重复项。`
    )
    console.log(
      result.registration
        ? '已完成服务端用户授权登记；既有授权或核销记录不会被覆盖。'
        : '仅核对清单，未写入任何授权。审核清单后添加 --register 完成登记。'
    )
    return
  }
  console.log(`发行清单：${result.manifestPath}`)
  console.log(
    result.registration
      ? `已确认 ${result.count} 个${result.legacy ? '旧' : '新'}码的服务端发行登记，既有核销记录不会重置。`
      : `已准备 ${result.count} 条发行记录，尚未在服务端登记。`
  )
}

if (require.main === module) {
  main().catch(error => {
    console.error(
      error instanceof InvitationCliError
        ? error.message
        : '登记失败，未确认服务端发行状态；请勿上架。'
    )
    process.exitCode = 1
  })
}

module.exports = {
  parseArgs,
  readSource,
  parseIssuedList,
  validateManifest,
  assertPrivateUserList,
  parseVerifiedUsers,
  grantUsers,
  parseVerifiedEntitlements,
  validateLegacySummary,
  registerEntitlements,
  findExistingImportManifest,
  run,
  main
}
