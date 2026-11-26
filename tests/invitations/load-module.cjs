const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const ts = require('typescript')

module.exports = function loadModule(
  relativeFilename,
  mocks = {},
  globals = {}
) {
  const filename = path.resolve(__dirname, '../..', relativeFilename)
  const source = fs.readFileSync(filename, 'utf8')
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true
    }
  }).outputText
  const loaded = { exports: {} }
  const requireFromFile = createRequire(filename)
  vm.runInNewContext(
    output,
    {
      module: loaded,
      exports: loaded.exports,
      require: specifier =>
        Object.hasOwn(mocks, specifier)
          ? mocks[specifier]
          : requireFromFile(specifier),
      URL,
      Response,
      Headers,
      process,
      console,
      ...globals
    },
    { filename }
  )
  return loaded.exports
}
