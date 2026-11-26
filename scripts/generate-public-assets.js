const fs = require('node:fs')
const path = require('node:path')

function collectPublicAssets(publicDirectory) {
  const root = path.resolve(publicDirectory)
  const rootInfo = fs.lstatSync(root)
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error('The public asset directory must be a regular directory')
  }
  const assets = []
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name)
      const info = fs.lstatSync(filename)
      // Also skips Windows junctions and files that link outside public/.
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) visit(filename)
      else if (info.isFile())
        assets.push(
          '/' + path.relative(root, filename).split(path.sep).join('/')
        )
    }
  }
  visit(root)
  return assets.sort()
}

function generatePublicAssets({ publicDirectory, outputFile }) {
  const assets = collectPublicAssets(publicDirectory)
  const content = JSON.stringify(assets, null, 2) + '\n'
  fs.mkdirSync(path.dirname(outputFile), { recursive: true })
  if (
    !fs.existsSync(outputFile) ||
    fs.readFileSync(outputFile, 'utf8') !== content
  )
    fs.writeFileSync(outputFile, content, 'utf8')
  return assets
}

if (require.main === module) {
  const projectDirectory = path.resolve(__dirname, '..')
  const assets = generatePublicAssets({
    publicDirectory: path.join(projectDirectory, 'public'),
    outputFile: path.join(
      projectDirectory,
      'lib',
      'invitations',
      'public-assets.json'
    )
  })
  console.log(`Public asset manifest updated (${assets.length} files)`)
}

module.exports = { collectPublicAssets, generatePublicAssets }
