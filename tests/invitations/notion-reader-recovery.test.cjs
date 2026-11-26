const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const loadModule = require('./load-module.cjs')

const root = path.resolve(__dirname, '../..')
const pageId = '11111111-1111-4111-8111-111111111111'

function recoveryScenario(buildMode) {
  const assert = require('node:assert/strict')
  const loadModule = require('./tests/invitations/load-module.cjs')
  let calls = 0
  let queued = 0
  const outage = new Error('SIMULATED_NOTION_OUTAGE')
  class NotionLibrary {
    async getPage() {
      calls++
      if (calls === 1) {
        await new Promise(resolve => setImmediate(resolve))
        throw outage
      }
      return { block: {} }
    }
  }
  class RateLimiter {
    enqueue(key, execute) {
      queued++
      return Promise.resolve().then(execute)
    }
  }
  const reader = loadModule(
    'lib/db/notion/getNotionAPI.js',
    {
      'notion-client': { NotionAPI: NotionLibrary },
      './officialConverters.mjs': {},
      '@/blog.config': { NOTION_TOKEN_V2: 'reader-fixture-credential' },
      './RateLimiter': { RateLimiter }
    },
    {
      process: {
        env: {
          NODE_ENV: 'production',
          NODE_TLS_REJECT_UNAUTHORIZED: '1',
          ...(buildMode ? { BUILD_MODE: 'true' } : {})
        },
        cwd: () => process.cwd()
      }
    }
  ).default
  return (async () => {
    const id = '11111111-1111-4111-8111-111111111111'
    const failed = await Promise.allSettled([
      reader.getPage(id),
      reader.getPage(id)
    ])
    assert.equal(calls, 1)
    for (const result of failed) {
      assert.equal(result.status, 'rejected')
      assert.equal(result.reason, outage)
    }
    assert.deepEqual(await reader.getPage(id), { block: {} })
    assert.equal(calls, 2)
    assert.equal(queued, buildMode ? 2 : 0)
    // Strict rejection handling catches any orphan created by inflight cleanup.
    await new Promise(resolve => setImmediate(resolve))
    process.stdout.write('NOTION_READER_RECOVERED')
  })()
}

for (const buildMode of [false, true]) {
  test(`Notion ${buildMode ? 'queued build' : 'runtime'} failures deduplicate and recover without orphan rejections`, () => {
    const source = `(${recoveryScenario.toString()})(${buildMode}).catch(() => { process.exitCode = 1 })`
    const result = spawnSync(
      process.execPath,
      ['--unhandled-rejections=strict', '-e', source],
      {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000
      }
    )
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'NOTION_READER_RECOVERED')
  })
}

test('private Notion configuration failures reject before any upstream call', async () => {
  for (const [configuration, environment, expected] of [
    [{}, {}, 'PRIVATE_NOTION_CREDENTIAL_REQUIRED'],
    [
      { NOTION_TOKEN_V2: 'reader-fixture-credential' },
      { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
      'NOTION_TLS_VERIFICATION_REQUIRED'
    ],
    [
      {
        NOTION_TOKEN_V2: 'reader-fixture-credential',
        API_BASE_URL: 'http://upstream-fixture.invalid/api/v3'
      },
      {},
      'NOTION_HTTPS_REQUIRED'
    ]
  ]) {
    let clients = 0
    class NotionLibrary {
      constructor() {
        clients++
      }
      getPage() {
        throw new Error('Unexpected upstream call')
      }
    }
    const reader = loadModule(
      'lib/db/notion/getNotionAPI.js',
      {
        'notion-client': { NotionAPI: NotionLibrary },
        './officialConverters.mjs': {},
        '@/blog.config': configuration,
        './RateLimiter': { RateLimiter: class {} }
      },
      {
        process: {
          env: {
            NODE_ENV: 'production',
            NODE_TLS_REJECT_UNAUTHORIZED: '1',
            ...environment
          },
          cwd: () => root
        }
      }
    ).default
    await assert.rejects(reader.getPage(pageId), { message: expected })
    assert.equal(clients, 0)
  }
})
