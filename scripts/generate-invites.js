/**
 * Generate private invitation drafts, then register their hashes before sale.
 *   node scripts/generate-invites.js 100
 *   node scripts/generate-invites.js 100 --register
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const {
  generateInviteCode,
  normalizeInviteCode,
  hashInviteCode,
  INVITATION_PREFIXES
} = require('../lib/invitation')

const MAX_BATCH_SIZE = 2000
const PRIVATE_DIRECTORY = path.join('private', 'invitations')
const IGNORED_SCAN_DIRECTORIES = new Set([
  '.git',
  '.next',
  '.vercel',
  '.yarn',
  'node_modules',
  'out',
  'build',
  'coverage'
])

class InvitationCliError extends Error {
  constructor(message) {
    super(message)
    this.name = 'InvitationCliError'
  }
}

function validateCount(count) {
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_BATCH_SIZE) {
    throw new InvitationCliError(`生成数量必须是 1 到 ${MAX_BATCH_SIZE} 的整数`)
  }
}

function parseArgs(args = process.argv.slice(2)) {
  let count = 20
  let countProvided = false
  let prefix = 'YJYS'
  let outFile = ''
  let register = false
  let help = false
  for (const argument of args) {
    if (/^\d+$/.test(argument)) {
      if (countProvided) throw new InvitationCliError('生成数量只能指定一次')
      count = Number(argument)
      countProvided = true
    } else if (argument.startsWith('--prefix=')) {
      prefix = argument.slice('--prefix='.length).toUpperCase()
    } else if (
      argument.startsWith('--out=') ||
      argument.startsWith('--output=')
    ) {
      if (outFile) throw new InvitationCliError('输出路径只能指定一次')
      outFile = argument.slice(argument.indexOf('=') + 1)
      if (!outFile) throw new InvitationCliError('输出路径不能为空')
    } else if (argument === '--register') {
      register = true
    } else if (argument === '--help' || argument === '-h') {
      help = true
    } else {
      throw new InvitationCliError('不支持此参数；使用 --help 查看用法')
    }
  }
  validateCount(count)
  if (!INVITATION_PREFIXES.includes(prefix)) {
    throw new InvitationCliError('仅支持 YJYS 或 LINUXDO 前缀')
  }
  return { count, prefix, outFile, register, help }
}

function git(root, args) {
  return spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true
  })
}

function assertSafeOutputPath(target, root) {
  const absoluteRoot = fs.realpathSync(root)
  const absoluteTarget = path.resolve(root, target)
  const relative = path.relative(absoluteRoot, absoluteTarget)
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new InvitationCliError('卡密文件必须保存在当前项目内')
  }
  const components = relative.split(path.sep)
  const prohibited = new Set([
    '.git',
    '.next',
    '.vercel',
    'public',
    'node_modules',
    'out',
    'build'
  ])
  if (components.some(component => prohibited.has(component.toLowerCase()))) {
    throw new InvitationCliError('禁止将卡密写入可发布目录或工具目录')
  }
  let ancestor = absoluteRoot
  for (const component of components) {
    ancestor = path.join(ancestor, component)
    if (fs.existsSync(ancestor) && fs.lstatSync(ancestor).isSymbolicLink()) {
      throw new InvitationCliError('卡密输出路径不能包含符号链接')
    }
  }
  const tracked = git(absoluteRoot, [
    'ls-files',
    '--error-unmatch',
    '--',
    relative
  ])
  if (tracked.error || tracked.status === 0 || tracked.status === 128) {
    throw new InvitationCliError('无法确认输出路径安全，或文件已被 Git 跟踪')
  }
  const ignored = git(absoluteRoot, ['check-ignore', '--quiet', '--', relative])
  if (ignored.error || ignored.status !== 0) {
    throw new InvitationCliError('输出路径必须已被 .gitignore 忽略')
  }
  if (fs.existsSync(absoluteTarget)) {
    throw new InvitationCliError('输出文件已存在，禁止覆盖')
  }
  return absoluteTarget
}

function readExistingCodes(root) {
  const codes = new Set()
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const location = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!IGNORED_SCAN_DIRECTORIES.has(entry.name)) visit(location)
      } else if (
        entry.isFile() &&
        /^(?:ldstore-cards-|invites-).*\.txt$/i.test(entry.name)
      ) {
        if (fs.statSync(location).size > 2 * 1024 * 1024) {
          throw new InvitationCliError('历史卡密文件过大，请先检查文件格式')
        }
        for (const line of fs.readFileSync(location, 'utf8').split(/\r?\n/)) {
          const code = normalizeInviteCode(line)
          if (code) codes.add(code)
        }
      }
    }
  }
  visit(root)
  return codes
}

function generateBatch(count = 20, options = {}) {
  validateCount(count)
  const excludedCodes = options.excludedCodes || new Set()
  const codes = new Set()
  const generator = options.generator || generateInviteCode
  const maxAttempts = count * 15
  for (
    let attempts = 0;
    codes.size < count && attempts < maxAttempts;
    attempts++
  ) {
    const canonical = normalizeInviteCode(
      generator({ prefix: options.prefix || 'YJYS' })
    )
    if (canonical && !excludedCodes.has(canonical)) codes.add(canonical)
  }
  if (codes.size !== count) {
    throw new InvitationCliError(
      '无法生成完整且不重复的批次，未写入任何卡密文件'
    )
  }
  return Array.from(codes)
}

function createManifest(
  codes,
  prefix,
  now = new Date(),
  batchId = crypto.randomUUID()
) {
  const issuedAt = now.getTime()
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) {
    throw new InvitationCliError('发行时间必须是有效的正整数毫秒时间戳')
  }
  return {
    version: 2,
    batchId,
    issuedAt,
    prefix,
    count: codes.length,
    records: codes.map(code => ({
      hash: hashInviteCode(code),
      batchId,
      issuedAt,
      legacy: false
    }))
  }
}

function writePrivateFile(filename, contents, root) {
  const target = assertSafeOutputPath(filename, root)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, contents, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600
  })
  return target
}

function validateRegistration(result, expected) {
  if (
    !result ||
    result.total !== expected ||
    !Number.isSafeInteger(result.added) ||
    !Number.isSafeInteger(result.existing) ||
    result.added < 0 ||
    result.existing < 0 ||
    result.added + result.existing !== expected
  ) {
    throw new InvitationCliError('服务端未确认完整登记，卡密仍为草稿，禁止上架')
  }
  return result
}

async function registerManifest(manifest, root, issueInvites) {
  let result
  try {
    const issue =
      issueInvites || require('../lib/invitations/store').issueInvites
    result = validateRegistration(await issue(manifest.records), manifest.count)
  } catch (error) {
    if (error instanceof InvitationCliError) throw error
    throw new InvitationCliError('服务端发行登记失败；卡密仍为草稿，禁止上架')
  }
  const receiptFile = path.join(
    PRIVATE_DIRECTORY,
    `invites-registration-${manifest.batchId}-${crypto.randomUUID().slice(0, 8)}.json`
  )
  const receiptPath = writePrivateFile(
    receiptFile,
    JSON.stringify(
      {
        version: 2,
        batchId: manifest.batchId,
        registeredAt: new Date().toISOString(),
        ...result
      },
      null,
      2
    ) + '\n',
    root
  )
  return { result, receiptPath }
}

async function run(options, dependencies = {}) {
  const root = fs.realpathSync(dependencies.root || path.join(__dirname, '..'))
  const codes = generateBatch(options.count, {
    prefix: options.prefix,
    excludedCodes: readExistingCodes(root)
  })
  const manifest = createManifest(codes, options.prefix)
  const stamp = new Date(manifest.issuedAt)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '-')
    .slice(0, 15)
  const suffix = manifest.batchId.slice(0, 8)
  const cardsFile =
    options.outFile || `ldstore-cards-${options.prefix}-${stamp}-${suffix}.txt`
  if (!/^ldstore-cards-.+\.txt$/i.test(path.basename(cardsFile))) {
    throw new InvitationCliError(
      '卡密文件名必须使用 ldstore-cards-*.txt，便于历史去重'
    )
  }
  const manifestFile = path.join(
    PRIVATE_DIRECTORY,
    `invites-manifest-${manifest.batchId}.json`
  )
  // Check both destinations before writing. Exclusive creation also prevents
  // another process from accidentally overwriting an existing inventory file.
  assertSafeOutputPath(cardsFile, root)
  assertSafeOutputPath(manifestFile, root)
  const cardsPath = writePrivateFile(cardsFile, codes.join('\n') + '\n', root)
  const manifestPath = writePrivateFile(
    manifestFile,
    JSON.stringify(manifest, null, 2) + '\n',
    root
  )
  const registration = options.register
    ? await registerManifest(manifest, root, dependencies.issueInvites)
    : null
  return { count: codes.length, cardsPath, manifestPath, registration }
}

async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args)
  if (options.help) {
    console.log(
      '用法：node scripts/generate-invites.js <1..2000> [--prefix=YJYS|LINUXDO] [--out=ldstore-cards-名称.txt] [--register]'
    )
    console.log(
      '默认仅生成草稿；配置专用 Redis REST 凭据后使用 --register 完成发行登记。'
    )
    return
  }
  const result = await run(options)
  console.log(`已生成 ${result.count} 个不重复注册码，终端不显示卡密。`)
  console.log(`卡密文件：${result.cardsPath}`)
  console.log(`发行清单：${result.manifestPath}`)
  console.log(
    result.registration
      ? '已在服务端完成发行登记，可将卡密文件导入 LDStore。'
      : '当前为草稿，尚不可销售。先使用 manage-invites.js register --file=发行清单 完成登记。'
  )
}

if (require.main === module) {
  main().catch(error => {
    console.error(
      error instanceof InvitationCliError
        ? error.message
        : '生成失败，未确认发行登记；禁止上架此批次。'
    )
    process.exitCode = 1
  })
}

module.exports = {
  InvitationCliError,
  MAX_BATCH_SIZE,
  PRIVATE_DIRECTORY,
  parseArgs,
  validateCount,
  assertSafeOutputPath,
  readExistingCodes,
  generateBatch,
  createManifest,
  writePrivateFile,
  validateRegistration,
  registerManifest,
  run,
  main
}
