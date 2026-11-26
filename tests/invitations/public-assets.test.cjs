const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  collectPublicAssets,
  generatePublicAssets
} = require('../../scripts/generate-public-assets')

test('asset manifests list exact files and skip directory links outside public', t => {
  const temporaryRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'notion-public-assets-')
  )
  t.after(() => {
    const resolved = path.resolve(temporaryRoot)
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()))
    assert.match(path.basename(resolved), /^notion-public-assets-/)
    fs.rmSync(resolved, { recursive: true, force: true })
  })
  const publicDirectory = path.join(temporaryRoot, 'public')
  const outsideDirectory = path.join(temporaryRoot, 'outside')
  fs.mkdirSync(path.join(publicDirectory, 'images'), { recursive: true })
  fs.mkdirSync(outsideDirectory)
  fs.writeFileSync(path.join(publicDirectory, 'images', 'real.png'), 'image')
  fs.writeFileSync(path.join(publicDirectory, 'index.htm'), 'static')
  fs.writeFileSync(
    path.join(outsideDirectory, 'private.txt'),
    'private material'
  )
  fs.symlinkSync(
    outsideDirectory,
    path.join(publicDirectory, 'linked-directory'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  assert.deepEqual(collectPublicAssets(publicDirectory), [
    '/images/real.png',
    '/index.htm'
  ])
  const outputFile = path.join(temporaryRoot, 'manifest.json')
  generatePublicAssets({ publicDirectory, outputFile })
  const first = fs.readFileSync(outputFile, 'utf8')
  generatePublicAssets({ publicDirectory, outputFile })
  assert.equal(fs.readFileSync(outputFile, 'utf8'), first)
  assert.doesNotMatch(first, /private|linked-directory/)
})

test('the committed manifest only contains existing regular public assets', () => {
  const publicDirectory = path.resolve(__dirname, '../../public')
  const manifest = require('../../lib/invitations/public-assets.json')
  const realAssets = new Set(collectPublicAssets(publicDirectory))
  assert.equal(manifest.length, new Set(manifest).size)
  for (const filename of manifest) assert.ok(realAssets.has(filename), filename)
})
