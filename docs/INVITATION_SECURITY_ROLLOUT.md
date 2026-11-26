# 注册漏洞修复：生产部署与旧权益迁移

本地实现已移除空签名验证、公开默认密钥、可复用口令、伪造浏览器状态、假公开路径读正文、前端全文搜索泄露和遗留 Notion OAuth token 转发。新权限来自服务端持久清单，一码只能永久绑定一个 Clerk userId。

静态导出已强制停用；`npm run export` 和 `EXPORT=true` 均会失败。部署必须运行 Next middleware 与服务端 API，不能把文章 HTML/JSON 导出后直接托管。

Notion 内容源也必须私有：创建仅具读取权限的官方 Notion 连接，将其连接到本站数据库及内容，配置服务端 `NOTION_API_TOKEN` 并确认能够读取。旧读取器也支持专用只读账户的 `NOTION_TOKEN_V2` 会话凭据，两种凭据不能混用。新版部署及正常访问验证后，关闭本站数据库及文章的 Share to web/发布，并检查匿名访问源站不再返回正文。仅有站点门禁不能让已公开的 Notion 原文变成私有。生产构建预检和读取器拒绝缺少私有凭据；文章地址仅解析本站清单中的 Post/Page（Published 或 Invisible），内部站点配置与公告仍可读取本站 Config/Notice 行。未知工作区页面 UUID 不再由服务器代理读取。生产 Notion 的实际发布状态仍需在其管理界面核验。

HTTPS 证书校验必须启用。存储、Clerk 预检及 Notion 读取器均拒绝 `NODE_TLS_REJECT_UNAUTHORIZED=0`；本机测试和构建命令使用进程内的安全值，不改用户的全局设置。

若当前 PowerShell 会话继承了值 0，运行下述手动管理命令前先执行 `$env:NODE_TLS_REJECT_UNAUTHORIZED = '1'`；它只影响当前终端会话，不修改系统设置。

## 官方只读 Notion 接入

无需创建个人 Notion 账户。在 Notion 创建内部连接，能力仅启用读取内容，并在数据库的连接设置授予本站内容的访问权限。将以下配置写入被忽略的 `.env.production.local` 与 Vercel 服务端环境变量；密钥不能带 `NEXT_PUBLIC_` 前缀，也不能放入 Notion 页面内的站点配置。

```dotenv
NOTION_SOURCE_BACKEND=official
NOTION_API_TOKEN=<internal-connection-token>
NOTION_API_VERSION=2026-03-11
NOTION_PAGE_ID=<site-database-uuid>
# 数据库存在多个数据源时，必须指定本站数据源；单数据源可省略。
# NOTION_DATA_SOURCE_ID=<site-data-source-uuid>
```

当前适配器使用官方数据库、数据源与视图 API，支持 `2026-03-11` 版本。它完整读取数据源分页，再从所选视图的查询快照保留排序；`NEXT_PUBLIC_NOTION_INDEX` 默认为 `0`，可用 `-1` 选择最后一个视图。数据库仍需保留 `title`、`type`、`status` 与 `slug` 字段，已有的 `NEXT_PUBLIC_NOTION_PROPERTY_*` 字段名映射继续生效。其他视图未显示的站点配置与 Invisible 页面仍从本站数据源清单读取。

文章的嵌套块、图片、文件及表格转换为现有 Notion 渲染格式；嵌套数据库支持 table、list 与 gallery 视图。指向授权树之外的同步块、未知块类型、重复分页游标或截断查询会明确失败，不能用缺内容的响应完成构建。页面提及不会导致服务器读取外部工作区正文。

官方 API 返回的文件 URL 已签名且会过期。图片映射、压缩和块格式化保持签名 URL 的原始字节，不添加查询参数或经过旧 Notion 公开图片代理；官方内容与站点数据缓存最长五分钟，且使用独立缓存键，避免复用旧读取器的长期缓存。

```powershell
node --env-file=.env.production.local scripts/check-invitation-deployment.js
npm run test:invitations
npm run build
```

配置预检验证凭据与存储；真实构建还会读取数据库清单及实际文章，需完整通过后再发布。切换内容读取方式不会重建或清空注册码核销库。官方接口参考：[数据源查询](https://developers.notion.com/reference/query-a-data-source)、[视图](https://developers.notion.com/reference/list-views)。

## 配置持久存储

选择专用 Cloudflare D1 或专用持久化 Redis REST。凭据放在 `.env.production.local` 和 Vercel 项目服务端环境变量中，不能使用 `NEXT_PUBLIC_` 前缀。禁止与博客缓存共用可清空、可淘汰的数据。

| D1 环境变量                   | 用途                                 |
| ----------------------------- | ------------------------------------ |
| `INVITATION_STORE_BACKEND=d1` | 固定后端，故障时不会切换到另一份数据 |
| `INVITATION_D1_ACCOUNT_ID`    | Cloudflare account ID                |
| `INVITATION_D1_DATABASE_ID`   | 专用 D1 database ID                  |
| `INVITATION_D1_API_TOKEN`     | 限定该账户 D1 权限的服务端 token     |

| Redis 环境变量                   | 用途                                                   |
| -------------------------------- | ------------------------------------------------------ |
| `INVITATION_STORE_BACKEND=redis` | 固定 Redis 后端                                        |
| `INVITATION_REDIS_REST_URL`      | HTTPS REST endpoint，也支持 `UPSTASH_REDIS_REST_URL`   |
| `INVITATION_REDIS_REST_TOKEN`    | 服务端 token，也支持 `UPSTASH_REDIS_REST_TOKEN`        |
| `INVITATION_STORE_NAMESPACE`     | 可选，默认 `notionnext:invites:v2`；上线后不要随意更改 |

Clerk 保留 `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` 和 `CLERK_SECRET_KEY`，生产必须匹配 live 实例。将真实站主的 `user_...` 放入 `INVITATION_ADMIN_USER_IDS`。自定义域或预览别名另加 `INVITATION_ALLOWED_ORIGINS`（英文逗号分隔完整 origin）；生产主域和 `VERCEL_URL` 已自动支持。

```powershell
node --env-file=.env.production.local scripts/setup-invitation-store.js
```

D1 初始化表、唯一约束和核销触发器，也会向已安装的旧 schema 安全追加历史外部权益表与永久绑定触发器，不重建既有用户或核销记录。绑定用户的单条 INSERT 与触发器核销在同一 SQLite 事务中成功或回滚，未假设 REST 多请求有事务。Redis 使用 Lua 原子操作；发行、用户、历史权益和双向绑定 hash 均没有 TTL，不能在控制台设置过期或淘汰。启用 Redis 持久化与备份。预检会拒绝缺失的迁移触发器、错误类型或带 TTL 的权益清单。

## 保留已购买权益

1. 从 LD士多服务端商品 12974 的完整订单与已售卡密核实原购买权益。本次已核对 121 条订单及 100 条已售卡密；以订单的不可变 LINUX DO `buyer_user_id` 匹配 Clerk 服务端已验证的自定义 LINUX DO 外部账户，95 位买家已有唯一匹配的 Clerk 账户，另 5 位尚未创建 Clerk 账户。私有报告只用于审核，不进入 Git、公开资源、日志或客户端 props。
2. 将全部 100 位买家的外部 ID 建成 `private/invitations/verified-external-entitlements.json` JSON 数组。每条只包含 `externalId` 正十进制字符串，以及已有唯一匹配账户时的可选 `userId`。示例为 `[{"externalId":"1234567890123456789012345","userId":"user_example"},{"externalId":"1234567890123456789012346"}]`；这些只是格式示例。仅支持 `oauth_custom_linux_do`，ID 保留字符串，允许 1 至 32 位并拒绝零、前导零、浮点数、指数或 Number。不能根据 metadata、可编辑昵称、邮箱或注册日期建立这份清单。
3. 先查看本地去重与预绑定数量，再明确登记，最后只读核验服务端：

```powershell
node scripts/manage-invites.js register-entitlements --file=private/invitations/verified-external-entitlements.json
node --env-file=.env.production.local scripts/manage-invites.js register-entitlements --file=private/invitations/verified-external-entitlements.json --register
node --env-file=.env.production.local scripts/manage-invites.js check-entitlements --file=private/invitations/verified-external-entitlements.json
```

登记只在完整读回确认后保存私有回执，回执及终端摘要仅含数量和清单摘要 hash。`check-entitlements` 不写数据；`ready: true` 表示全部期望权益已持久登记、预绑定与审核清单一致。部分 D1 请求成功后断网、预绑定冲突或不完整响应都不会产生成功回执；原清单可安全重试，不能重置旧所有者。首次完成时应为 `registered: 100`、`matchedBindings: 95`、`pending: 5`。5 位买家领取后 `bound` 增加、`pending` 减少；已撤销记录会独立计数，完整登记不会恢复其权限。

4. 95 条预绑定在单条 SQLite INSERT 与触发器的同一事务中创建缺失的 `legacy` 用户。未预绑定的 5 条权益保留在持久清单中，买家以后首次使用 LINUX DO 登录并进入 `/sign-up` 门禁时，即使没有新注册码 reservation，门禁也会调用 `/api/auth/activate-user`。API 只使用 `getAuth` 得到的账户 ID，通过 `clerkClient.users.getUser(userId)` 读取 `verified` 的 `oauth_custom_linux_do` 外部账户。在安装的 Clerk v5 SDK 中，外部账户的 `externalId` 对应 BAPI `provider_user_id`，与 User 顶层 `externalId` 或 metadata 无关。客户端提供的 externalId、userId、metadata 和旧 cookie 均不能领取权益；未知或不匹配账户返回 403，Clerk/存储故障保持 503。旧 `/auth/result` 保持停用，不反射历史 token 查询参数。
5. `invitation_legacy_claims.external_key` 主键和 `user_id` 唯一约束保证一个购买身份永久只绑定一个 Clerk 账户，一个账户也只能绑定一个历史身份；SQLite 禁止更新或删除 claim，Redis Lua 保持双向不可覆盖绑定。已有管理员、人工授权、注册码核销记录和用户撤销状态均保留。撤销已绑定账户时保留 claim 并设置 `invitation_users.revoked_at`，不要删除用户、释放外部 ID 或改成 `legacy`；停止尚未领取的权益可设置 `invitation_legacy_entitlements.revoked_at`，登记重试不会清除该值。

旧 4+4 码不再作为公开 bearer 凭据；公开密钥让其未知空间只有约 923,521 种，即使白名单也可被猜。CLI 的显式 `--legacy` 导入仅供历史核对，不会使旧码重新通过新版公开接口。独立且已明确审核的人工 userId 授权仍可使用 `grant-users --file=... --register`，不能据此推断其他账户应获授权。

此前默认密钥生成的 `ldstore-cards-YJYS-20261126-020136.txt` 是旧草稿，不能销售，也不能当作已售记录迁移。新批次不重复使用本地旧库存。

## 发布顺序

先配置存储、创建 schema、迁移合法用户和准备新版发行清单，然后做预览部署与生产预检。生产构建会在预检失败时停止，避免把无核销库的版本上线导致所有合法用户无法访问。

```powershell
npm run test:invitations
npm run type-check
node --env-file=.env.production.local scripts/check-invitation-deployment.js
npm run build
```

上线后检查：匿名请求正常文章、假公开前缀路径及 Next data 均不能返回正文；未授权的 Clerk 账户/API 被拒绝；合法旧账户可登录；独立测试码完成一次注册后另一账户不能使用；数据库中最多有一条账户绑定。测试码必须另发，不能消耗待售 100 枚。最后按 [LD士多指南](LDSTORE_SELLER_GUIDE.md) 加入已登记的新卡密并核对平台结果。

Clerk 可以创建身份账户，但这不等于获得本站准入：经托管注册页创建的账户仍需服务端注册码绑定。若业务还要求禁止创建任何未授权的 Clerk 身份账户，需要另行启用 Clerk restricted/invitation 流程，并先确认 OAuth-only 的身份与邀请要求；本实现不把客户端表单当作这种限制。

## 回滚与隐私

保留 D1/Redis 数据及备份。不得为了回滚清空核销表、更换 namespace 或恢复默认 HMAC 验证；否则会丢失已售码的使用记录。存储故障保持拒绝放行，先恢复后端。日志不记录码、cookie、私钥或服务端 provider 原始错误。

官方契约：[D1 REST query](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query/)、[SQLite trigger](https://www.sqlite.org/lang_createtrigger.html)、[SQLite transaction](https://www.sqlite.org/lang_transaction.html)。
