const fs = require('node:fs')
const path = require('node:path')
const {
  checkStoreHealth,
  initializeD1Schema
} = require('../lib/invitations/store')

// The schema is repo-owned; keep a trigger's BEGIN ... END in one statement.
function schemaStatements(source) {
  const statements = []
  let current = ''
  let trigger = false
  for (const line of source.split(/\r?\n/)) {
    if (!current && (!line.trim() || /^\s*--/.test(line))) continue
    current += line + '\n'
    if (/^\s*CREATE\s+TRIGGER\b/i.test(line)) trigger = true
    if (
      (trigger && /^\s*END;\s*$/.test(line)) ||
      (!trigger && /;\s*$/.test(line))
    ) {
      statements.push(current.trim())
      current = ''
      trigger = false
    }
  }
  if (current.trim()) throw new Error('INCOMPLETE_INVITATION_SCHEMA')
  return statements
}

async function main() {
  if (!['d1', 'redis'].includes(process.env.INVITATION_STORE_BACKEND)) {
    throw new Error('SET_INVITATION_STORE_BACKEND_EXPLICITLY')
  }
  const health =
    process.env.INVITATION_STORE_BACKEND === 'd1'
      ? await initializeD1Schema(
          schemaStatements(
            fs.readFileSync(
              path.join(__dirname, 'invitations/schema.sql'),
              'utf8'
            )
          )
        )
      : await checkStoreHealth()
  console.log(JSON.stringify({ ready: true, ...health }))
}

if (require.main === module) {
  main().catch(error => {
    console.error(
      'Invitation store setup failed:',
      error.code || 'CONFIGURATION_OR_SCHEMA_ERROR'
    )
    process.exitCode = 1
  })
}

module.exports = { schemaStatements }
