const { test } = require('node:test')
const assert = require('node:assert/strict')
const { parseSoftwareCatalogRecordMap } = require('../../lib/db/notion/softwareCatalog')
const publicProps = require('../../lib/invitations/public-props')

test('parseSoftwareCatalogRecordMap resolves Relation tutorials, safe URLs, and sort order', () => {
  const colId = '4260b28f-4871-81fe-8aa5-000bd62ca688'
  const tutPageId = '1a80b28f-4871-80aa-bbbb-cccccccccccc'
  const draftTutId = '1a80b28f-4871-80dd-eeee-ffffffffffff'

  const recordMap = {
    collection: {
      [colId]: {
        value: {
          id: colId,
          schema: {
            title: { name: 'name', type: 'title' },
            p_os: { name: 'os', type: 'select' },
            p_cat: { name: 'category', type: 'select' },
            p_fam: { name: 'family', type: 'select' },
            p_bd: { name: 'baidu_url', type: 'url' },
            p_qk: { name: 'quark_url', type: 'url' },
            p_of: { name: 'official_url', type: 'url' },
            p_tut: { name: 'tutorial', type: 'relation' },
            p_turl: { name: 'tutorial_url', type: 'url' },
            p_crs: { name: 'course_url', type: 'url' },
            p_clbl: { name: 'course_label', type: 'text' },
            p_st: { name: 'verify_status', type: 'select' },
            p_ord: { name: 'sort_order', type: 'number' },
            p_chk: { name: 'last_checked', type: 'date' }
          }
        }
      }
    },
    block: {
      'row-2': {
        value: {
          id: 'row-2',
          type: 'page',
          parent_id: colId,
          properties: {
            title: [['MATLAB 2023b']],
            p_os: [['Windows']],
            p_cat: [['科研应用']],
            p_fam: [['Matlab']],
            p_bd: [['https://pan.baidu.com/s/test?pwd=1234']],
            p_qk: [['javascript:alert(1)']],
            p_tut: [['‣', [['p', tutPageId]]]],
            p_crs: [['https://matlabacademy.mathworks.com/cn/']],
            p_clbl: [['MATLAB Onramp']],
            p_st: [['已核验']],
            p_ord: [['2']],
            p_chk: [['‣', [['d', { type: 'date', start_date: '2026-11-28' }]]]]
          }
        }
      },
      'row-1': {
        value: {
          id: 'row-1',
          type: 'page',
          parent_id: colId,
          properties: {
            title: [['RC定制版Chrome']],
            p_os: [['Windows']],
            p_cat: [['装机必备']],
            p_fam: [['浏览器']],
            p_of: [['https://www.lanzouo.com/b0ufru1i']],
            p_tut: [['‣', [['p', draftTutId]]]],
            p_turl: [['https://www.runningcheese.com/chrome-usage']],
            p_st: [['已核验']],
            p_ord: [['1']]
          }
        }
      }
    }
  }

  const allPages = [
    { id: tutPageId, slug: 'matlab-2023b-guide', title: 'MATLAB 2023b 教程', status: 'Invisible' },
    { id: draftTutId, slug: 'draft-secret', title: 'Draft', status: 'Draft' }
  ]

  const items = parseSoftwareCatalogRecordMap(recordMap, allPages)
  assert.equal(items.length, 2)
  assert.equal(items[0].name, 'RC定制版Chrome')
  // Draft relation is ignored; falls back to safe external tutorial_url
  assert.equal(items[0].tutorialHref, 'https://www.runningcheese.com/chrome-usage')

  assert.equal(items[1].name, 'MATLAB 2023b')
  assert.equal(items[1].baiduUrl, 'https://pan.baidu.com/s/test?pwd=1234')
  // javascript: URL must be rejected by safeHref
  assert.equal(items[1].quarkUrl, '')
  assert.equal(items[1].tutorialHref, '/article/matlab-2023b-guide')
  assert.equal(items[1].courseLabel, 'MATLAB Onramp')
  assert.equal(items[1].lastChecked, '2026-11-28')
})

test('sanitizePublicProps strips softwareCatalog from public payloads', () => {
  const sanitized = publicProps.sanitizePublicProps({
    post: {
      title: 'Software',
      softwareCatalog: [{ id: '1', name: 'Secret', baiduUrl: 'https://pan.baidu.com/s/secret' }]
    }
  })
  assert.equal(sanitized.post.softwareCatalog, undefined)
})
