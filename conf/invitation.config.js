/**
 * 注册邀请码与 LDstore 销售相关配置
 */
module.exports = {
  // 这里只包含公开展示配置。授权由服务端发行/核销库决定，前端不能关闭。
  ENABLE_INVITATION_CODE: true,

  // 默认邀请码前缀
  INVITATION_CODE_PREFIX:
    process.env.NEXT_PUBLIC_INVITATION_CODE_PREFIX || 'YJYS',

  // 邀请码提示文案
  INVITATION_TIPS:
    process.env.NEXT_PUBLIC_INVITATION_TIPS ||
    '本站实行专属邀请注册制，注册时必须填写有效邀请码。',

  // LDstore 购买邀请码的跳转链接（可在 Vercel 环境变量中配置上架后的商品直达链接）
  INVITATION_STORE_URL:
    process.env.NEXT_PUBLIC_INVITATION_STORE_URL ||
    'https://ldcstore.com/product/12974',

  // LDstore 邀请码定价（LDC 积分）
  INVITATION_PRICE_LDC: process.env.NEXT_PUBLIC_INVITATION_PRICE_LDC || 99,

  // 获取邀请码的外部链接或联系方式（留空则优先使用 LDstore 链接）
  INVITATION_CONTACT_URL: process.env.NEXT_PUBLIC_INVITATION_CONTACT_URL || '',

  // 获取邀请码的按钮文案
  INVITATION_CONTACT_TEXT:
    process.env.NEXT_PUBLIC_INVITATION_CONTACT_TEXT || '前往 LDstore 购买邀请码'
}
