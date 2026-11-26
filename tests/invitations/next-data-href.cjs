/** Generate the URI with Next's actual client method, rather than guessing
 * where i18n inserts a locale or represents the homepage's index asset. */
module.exports = function nextDataHref(href, locale = 'zh-CN', basePath = '') {
  const original = {
    __NEXT_I18N_SUPPORT: process.env.__NEXT_I18N_SUPPORT,
    __NEXT_ROUTER_BASEPATH: process.env.__NEXT_ROUTER_BASEPATH
  }
  process.env.__NEXT_I18N_SUPPORT = '1'
  process.env.__NEXT_ROUTER_BASEPATH = ''
  try {
    const mod = require('next/dist/client/page-loader')
    const PageLoader = mod.default || mod
    const relative = PageLoader.prototype.getDataHref.call(
      { buildId: 'build' },
      { href, asPath: href, locale }
    )
    // The fixture varies basePath without reloading Next's client module,
    // where the production build substitutes it as a compile-time constant.
    return basePath + relative
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}
