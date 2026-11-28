import { useMemo, useState } from 'react'

const OS_TABS = ['全部', 'Windows', 'macOS']

function extractPwd(url) {
  if (!url) return ''
  try {
    const u = new URL(url)
    return u.searchParams.get('pwd') || ''
  } catch {
    const m = String(url).match(/[?&]pwd=([^&#]+)/i)
    return m ? decodeURIComponent(m[1]) : ''
  }
}

export default function SoftwareCatalogView({ items = [] }) {
  const [osFilter, setOsFilter] = useState('全部')
  const [categoryFilter, setCategoryFilter] = useState('全部分类')
  const [keyword, setKeyword] = useState('')
  const [groupByFamily, setGroupByFamily] = useState(true)

  const osCounts = useMemo(() => {
    const counts = { 全部: items.length, Windows: 0, macOS: 0 }
    for (const it of items) {
      if (it.os === 'Windows') counts.Windows += 1
      else if (it.os === 'macOS') counts.macOS += 1
    }
    return counts
  }, [items])

  const categories = useMemo(() => {
    const set = new Set()
    for (const it of items) {
      if (osFilter === '全部' || it.os === osFilter) {
        if (it.category) set.add(it.category)
      }
    }
    return ['全部分类', ...Array.from(set)]
  }, [items, osFilter])

  const filtered = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    return items.filter(it => {
      if (osFilter !== '全部' && it.os !== osFilter) return false
      if (categoryFilter !== '全部分类' && it.category !== categoryFilter) {
        return false
      }
      if (!q) return true
      const hay = `${it.name} ${it.family} ${it.category} ${it.os} ${it.tutorialTitle || ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [items, osFilter, categoryFilter, keyword])

  const grouped = useMemo(() => {
    if (!groupByFamily) {
      return [{ key: 'all', title: '', items: filtered }]
    }
    const map = new Map()
    for (const it of filtered) {
      const key = `${it.os} · ${it.category} · ${it.family}`
      if (!map.has(key)) {
        map.set(key, {
          key,
          os: it.os,
          category: it.category,
          family: it.family,
          items: []
        })
      }
      map.get(key).items.push(it)
    }
    return Array.from(map.values())
  }, [filtered, groupByFamily])

  const handleOsChange = nextOs => {
    setOsFilter(nextOs)
    setCategoryFilter('全部分类')
  }

  return (
    <div className='w-full text-gray-800 dark:text-gray-100'>
      {/* 顶部控制条：OS 切换 + 搜索 + 统计 */}
      <div className='rounded-2xl border border-gray-200 dark:border-gray-700 bg-white/90 dark:bg-[#1e1f26] p-4 md:p-5 mb-5 shadow-sm'>
        <div className='flex flex-col md:flex-row md:items-center md:justify-between gap-3 mb-4'>
          <div className='flex flex-wrap items-center gap-2'>
            {OS_TABS.map(tab => {
              const active = osFilter === tab
              return (
                <button
                  key={tab}
                  type='button'
                  onClick={() => handleOsChange(tab)}
                  className={`px-3.5 py-1.5 rounded-xl text-sm font-semibold transition-all ${
                    active
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700'
                  }`}>
                  {tab}
                  <span
                    className={`ml-1.5 text-xs ${active ? 'text-indigo-100' : 'text-gray-500 dark:text-gray-400'}`}>
                    {osCounts[tab] ?? 0}
                  </span>
                </button>
              )
            })}
          </div>

          <div className='flex items-center gap-2 w-full md:w-80'>
            <div className='relative flex-1'>
              <input
                type='search'
                value={keyword}
                onChange={e => setKeyword(e.target.value)}
                placeholder='搜索软件名、分类（如 Photoshop / Stata / EndNote）'
                className='w-full px-3.5 py-2 text-sm rounded-xl border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-[#16171d] text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-indigo-500'
              />
            </div>
            {keyword && (
              <button
                type='button'
                onClick={() => setKeyword('')}
                className='px-2.5 py-2 text-xs rounded-xl bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-300 dark:hover:bg-gray-600'>
                清空
              </button>
            )}
          </div>
        </div>

        {/* 分类筛选药丸 */}
        <div className='flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-gray-100 dark:border-gray-800'>
          <div className='flex flex-wrap items-center gap-1.5'>
            {categories.map(cat => {
              const active = categoryFilter === cat
              return (
                <button
                  key={cat}
                  type='button'
                  onClick={() => setCategoryFilter(cat)}
                  className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${
                    active
                      ? 'bg-indigo-100 dark:bg-indigo-900/60 text-indigo-700 dark:text-indigo-200 border border-indigo-300 dark:border-indigo-700'
                      : 'bg-gray-100/80 dark:bg-gray-800/70 text-gray-600 dark:text-gray-300 border border-transparent hover:bg-gray-200/80 dark:hover:bg-gray-700'
                  }`}>
                  {cat}
                </button>
              )
            })}
          </div>

          <div className='flex items-center gap-3 text-xs text-gray-500 dark:text-gray-400'>
            <span>
              当前显示 <strong className='text-gray-800 dark:text-gray-100'>{filtered.length}</strong> / {items.length} 款
            </span>
            <label className='inline-flex items-center gap-1.5 cursor-pointer select-none'>
              <input
                type='checkbox'
                checked={groupByFamily}
                onChange={e => setGroupByFamily(e.target.checked)}
                className='rounded border-gray-300 text-indigo-600 focus:ring-indigo-500'
              />
              按分组展示
            </label>
          </div>
        </div>
      </div>

      {/* 空状态 */}
      {filtered.length === 0 ? (
        <div className='rounded-2xl border border-dashed border-gray-300 dark:border-gray-700 py-14 text-center text-sm text-gray-500 dark:text-gray-400'>
          未找到匹配「{keyword}」的软件资源，可尝试切换系统或缩短关键词。
        </div>
      ) : (
        <div className='space-y-4'>
          {grouped.map(group => (
            <div
              key={group.key}
              className='rounded-2xl border border-gray-200 dark:border-gray-700/80 bg-white dark:bg-[#1e1f26] overflow-hidden shadow-sm'>
              {groupByFamily && (
                <div className='px-4 py-2.5 bg-gray-50/90 dark:bg-[#252730] border-b border-gray-200 dark:border-gray-700/80 flex items-center justify-between gap-2'>
                  <div className='flex items-center gap-2 min-w-0'>
                    <span
                      className={`px-2 py-0.5 rounded-md text-[11px] font-semibold shrink-0 ${
                        group.os === 'Windows'
                          ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-200'
                          : 'bg-purple-100 text-purple-700 dark:bg-purple-900/50 dark:text-purple-200'
                      }`}>
                      {group.os}
                    </span>
                    <span className='text-xs text-gray-500 dark:text-gray-400 shrink-0'>
                      {group.category}
                    </span>
                    <span className='text-gray-300 dark:text-gray-600 shrink-0'>/</span>
                    <h3 className='text-sm font-bold text-gray-800 dark:text-gray-100 truncate'>
                      {group.family}
                    </h3>
                  </div>
                  <span className='text-xs text-gray-400 shrink-0 tabular-nums'>
                    {group.items.length} 项
                  </span>
                </div>
              )}

              {/* 使用 CSS Grid 代替 <table>，彻底规避 styles/notion.css 全局 table/thead/tbody display 覆盖导致的错位 */}
              <div>
                {/* 桌面端列头（使用 fr 轨道自动扣除 gap，避免 100% + gap 溢出） */}
                <div className='hidden md:grid md:grid-cols-[minmax(0,30fr)_minmax(0,38fr)_minmax(0,18fr)_minmax(0,14fr)] items-center gap-x-3 px-4 py-2 border-b border-gray-100 dark:border-gray-800 bg-gray-50/50 dark:bg-[#1b1c22] text-xs font-medium text-gray-500 dark:text-gray-400'>
                  <div className='text-left'>软件名称</div>
                  <div className='text-left'>下载通道</div>
                  <div className='text-left'>配套安装教程</div>
                  <div className='text-left'>学习课程</div>
                </div>

                {/* 列表行 */}
                <div className='divide-y divide-gray-100 dark:divide-gray-800/80'>
                  {group.items.map(it => {
                    const baiduPwd = extractPwd(it.baiduUrl)
                    const quarkPwd = extractPwd(it.quarkUrl)
                    return (
                      <div
                        key={it.id}
                        className='grid grid-cols-1 md:grid-cols-[minmax(0,30fr)_minmax(0,38fr)_minmax(0,18fr)_minmax(0,14fr)] items-start md:items-center gap-y-2 md:gap-x-3 px-4 py-3 text-sm hover:bg-indigo-50/40 dark:hover:bg-indigo-950/20 transition-colors'>
                        {/* 列 1：软件名称 */}
                        <div className='min-w-0 flex items-center gap-1.5 flex-wrap'>
                          <span className='font-medium text-gray-900 dark:text-gray-100 break-words leading-snug'>
                            {it.name}
                          </span>
                          {!groupByFamily && (
                            <span className='px-1.5 py-0.5 rounded text-[10px] bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400 shrink-0'>
                              {it.os} · {it.category}
                            </span>
                          )}
                          {it.verifyStatus === '缺夸克镜像' && (
                            <span className='px-1.5 py-0.5 rounded text-[10px] bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 shrink-0'>
                              仅百度盘
                            </span>
                          )}
                        </div>

                        {/* 列 2：下载通道 */}
                        <div className='min-w-0 flex flex-wrap items-center gap-1.5'>
                          {it.baiduUrl && (
                            <a
                              href={it.baiduUrl}
                              target='_blank'
                              rel='noopener noreferrer'
                              title={baiduPwd ? `提取码: ${baiduPwd}` : '打开百度网盘'}
                              className='inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium whitespace-nowrap bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border border-sky-200/80 dark:border-sky-800/80 hover:bg-sky-100 dark:hover:bg-sky-900/60 transition-colors'>
                              百度盘
                              {baiduPwd && (
                                <span className='text-[10px] opacity-75 font-mono'>
                                  ({baiduPwd})
                                </span>
                              )}
                            </a>
                          )}
                          {it.quarkUrl && (
                            <a
                              href={it.quarkUrl}
                              target='_blank'
                              rel='noopener noreferrer'
                              title={quarkPwd ? `提取码: ${quarkPwd}` : '打开夸克网盘'}
                              className='inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium whitespace-nowrap bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200/80 dark:border-emerald-800/80 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 transition-colors'>
                              夸克盘
                              {quarkPwd && (
                                <span className='text-[10px] opacity-75 font-mono'>
                                  ({quarkPwd})
                                </span>
                              )}
                            </a>
                          )}
                          {it.officialUrl && (
                            <a
                              href={it.officialUrl}
                              target='_blank'
                              rel='noopener noreferrer'
                              className='inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium whitespace-nowrap bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200/80 dark:border-indigo-800/80 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 transition-colors'>
                              官网下载
                            </a>
                          )}
                          {!it.baiduUrl && !it.quarkUrl && !it.officialUrl && (
                            <span className='text-xs text-gray-400'>—</span>
                          )}
                        </div>

                        {/* 列 3：配套安装教程 */}
                        <div
                          className={
                            it.tutorialHref
                              ? 'min-w-0 flex items-center gap-2 md:block'
                              : 'hidden md:block min-w-0'
                          }>
                          <span className='md:hidden text-xs text-gray-400 shrink-0'>教程：</span>
                          {it.tutorialHref ? (
                            <a
                              href={it.tutorialHref}
                              target='_blank'
                              rel='noopener noreferrer'
                              className='inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline whitespace-nowrap'>
                              查看安装教程 ↗
                            </a>
                          ) : (
                            <span className='text-xs text-gray-400'>—</span>
                          )}
                        </div>

                        {/* 列 4：学习课程 */}
                        <div
                          className={
                            it.courseUrl
                              ? 'min-w-0 flex items-center gap-2 md:block'
                              : 'hidden md:block min-w-0'
                          }>
                          <span className='md:hidden text-xs text-gray-400 shrink-0'>课程：</span>
                          {it.courseUrl ? (
                            <a
                              href={it.courseUrl}
                              target='_blank'
                              rel='noopener noreferrer'
                              className='inline-flex items-center gap-1 text-xs font-medium text-amber-600 dark:text-amber-400 hover:underline break-words'>
                              {it.courseLabel || '配套课程'} ↗
                            </a>
                          ) : (
                            <span className='text-xs text-gray-400'>—</span>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
