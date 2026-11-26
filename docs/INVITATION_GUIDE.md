# 注册码发行与一次核销

新码由 32 个独立安全字符组成，约 158 位随机熵，格式为 `YJYS-XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX`。字符格式本身不授予权限，只有持久存储里的 SHA-256 发行清单能够授权。

用户先在 `/sign-up` 输入码，服务器预约 30 分钟，并设置随机、HttpOnly 的凭证。完成 Clerk 登录后，服务器把码永久核销并绑定唯一的 Clerk userId。注册中断不会永久消耗码；同一账户的网络重试不会再消耗另一枚码。核销记录和账户资格没有到期时间。

文章、Next 数据请求和业务 API 都在服务端检查账户资格。浏览器 cookie、sessionStorage、Clerk unsafeMetadata 或仅仅拥有 Clerk 账户都不能授予站内权限。首页、目录、搜索只返回公开元数据。存储故障时受保护请求返回 503。

## 发行

先按 [部署与旧用户迁移](INVITATION_SECURITY_ROLLOUT.md) 配置持久存储，然后使用本地私有环境文件：

```powershell
node --env-file=.env.production.local scripts/generate-invites.js 100 --register
```

输出包括纯文本卡密文件、只含 hash 的 manifest 和完整登记 receipt。只有完整登记成功的批次可以出售。默认不打印任何码或密钥，不覆盖文件，拒绝写入公开目录、Git 已跟踪或未忽略的路径。单批数量为 1–2000，并与已有库存比较去重。

没有配置存储时，可先运行 `node scripts/generate-invites.js 100` 生成草稿。草稿不可出售。配置完成后登记原有 manifest，无需重新生成：

```powershell
node --env-file=.env.production.local scripts/manage-invites.js register --file=private/invitations/实际-manifest.json
```

源码中的旧 HMAC 密钥、通用口令和前端关闭开关已停用。旧版 4+4 码因熵不足，不再通过公开接口核销。原买家凭订单迁移；不要导入所有旧文件或仅按“部署前已注册”批量授权。

## 运维

`INVITATION_ADMIN_USER_IDS` 只在服务端设置明确的管理员 userId。`/api/cache` 要求管理员登录、本站来源和 POST。持久存储须独立于文章缓存，不能设置缓存 TTL；Redis 的发行及用户 hash 必须永久保存并启用持久化。

```powershell
npm run test:invitations
node --env-file=.env.production.local scripts/check-invitation-deployment.js
```

Redis Lua 测试需要 Python 的 fakeredis/lupa，测试依赖仅安装在被忽略的私有目录，详见 [测试依赖](../tests/invitations/redis-requirements.txt)。D1 测试直接执行 Python 标准库 SQLite 的 SQL 与触发器，覆盖并发核销、失败回滚和丢失响应恢复。

代码入口：[格式与随机码](../lib/invitation.js)、[持久存储](../lib/invitations/store.js)、[预约接口](../pages/api/auth/verify-invite.js)、[账户绑定](../pages/api/auth/activate-user.js)、[服务端门禁](../middleware.ts)。
