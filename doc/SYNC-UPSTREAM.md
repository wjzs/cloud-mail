# 同步上游更新（maillab/cloud-mail）

本仓库是 `maillab/cloud-mail` 的 fork，并在其上做了定制。上游发新版时按本文操作。

## 当前基线

- 上游远端：`upstream` → `https://github.com/maillab/cloud-mail.git`（已配置）
- 上次同步的上游版本：`v3.6.2`（commit `20662c51`，2026-12-10）
- 上次同步的合并基点：`a792cdc`（v3.5.0）
- 本地定制提交数：见 `git log --oneline upstream/main..main`

## v3.6.2 同步记录（2026-12-18）

这次同步跨了 27 个上游提交（v3.5.0 → v3.6.2），冲突点比上次多，记几个关键结论：

| 上游变化 | 影响 | 处理方式 |
|---|---|---|
| 新增 WebSocket 实时推送（`MailHub` Durable Object + `/realtime`） | `index.js` 新增路由、`wrangler*.toml` 新增 DO 绑定与 migration `v1` | 照单全收，勿删 `[[durable_objects.bindings]]` 与 `[[migrations]]` |
| 新增图片代理 `/proxy` | `index.js` 新增路由分支 | 照单全收 |
| **数据库改为自动初始化**：`settingService.query()` 里首次访问调 `dbInit.init(c)` | `/api/init` 端点已删除，`api/init-api.js` 不存在 | **workflow 里的 `Initialize database` 步骤必须删掉**，否则一定 404 |
| `dbInit.init()` 返回值改为 void，末尾调 `userService.initAdmin(c)` | 原来的 `return c.text('success')` 和 `settingService.refresh(c)` 都不需要了 | init.js 合并时清掉，否则引入循环依赖 |
| 新增迁移 `v3_6DB`（`login_verify` 等列） | 与我们的 `customMailDB` 同处迁移链 | 上游 `v3_6DB` 在前，`customMailDB` 保持最后一行 |
| 依赖大升级（wrangler 4.171+、vite 7.3、hono 4.13、drizzle 0.45、vitest 4） | 两个 `package.json` + lock 全冲突 | 取上游版本，再 `pnpm install --lockfile-only` 重新生成 lock |
| `mail-worker/pnpm-workspace.yaml` 上游补了 `allowBuilds` | 与我们手工加的一致 | 取上游即可 |

## 新增功能：批量添加邮箱（2026-12-18）

对齐 BillionMail 的批量建号方式（非粘贴邮箱列表，而是**前缀 + 数量自动生成**）。
参考实现：BillionMail `core/internal/service/mail_boxes/mail_boxes.go` 的 `BatchAdd`
与 `core/frontend/src/views/mailbox/components/MailboxBatchAdd.vue`。

流程：

1. 弹层表单：**域名**（项目域名下拉）、**邮箱前缀**、**用户名长度**（可选，1–64）、
   **邮箱数量**（1–200，默认 10）、**密码**（可选）、**角色**（BillionMail 无角色/配额概念，这里保留角色）
2. 用户名生成规则：
   - 用户名长度留空：`{prefix}{序号}{2位随机小写字母}@{domain}`（BillionMail 原规则），
     前缀留空时先随机 4 位小写字母
   - 用户名长度填了（1–64）：用户名总长度固定。有前缀时 = `前缀 + 序号`，
     不足的位数用随机小写字母补齐（前缀+序号超过设定长度直接报错）；
     前缀留空时生成等长的随机小写字母（批内去重）
   - 入库前再按系统设置校验：`minEmailPrefix`（邮箱名最少位数）、`emailPrefixFilter`（禁用前缀）、
     本地部分不超过 64 字符 —— 与注册/添加邮箱同一套规则
3. 密码：
   - 留空：每个邮箱独立的 8 位随机密码（BillionMail 行为）
   - 填写：所有邮箱共用这个密码，长度校验 6–30 位（与登录/改密规则一致）
4. 分块入库后返回「邮箱 + 明文密码」清单，前端可一键复制（密码只入库为哈希，过后无法找回）

文件清单：

- `mail-worker/src/service/batch-user-service.js` —— **全新文件**，批量创建全部逻辑在这里
- `mail-worker/src/api/user-api.js` —— 一行路由 `POST /user/batchAdd`
- `mail-worker/src/security/security.js` —— `requirePerms` 加路径，`premKey['user:add']` 加映射（复用已有权限，**不需要改数据库里的角色数据**）
- `mail-worker/src/i18n/{zh,en}.js`、`mail-vue/src/i18n/{zh,en}.js` —— `batch*` 开头的文案
- `mail-vue/src/request/user.js` —— `userBatchAdd`
- `mail-vue/src/views/user/index.vue` —— 工具栏入口 + 自绘批量弹层（`Teleport` + `.batch-mask/.batch-panel`，**不用 el-dialog**，避免被本页 `:deep(.el-dialog){width:400px!important}` 压住）

**性能相关**：D1 单条 SQL 绑定参数有上限，批量插入按 `user` 9 行/批、`account` 20 行/批切分，
查已存在邮箱按 50 条一批做 `IN` 查询，改为一次性插入会报参数过多。单次上限 200 个（`MAX_BATCH`）。

> **踩坑记录 1**：`mail-vue` 的 i18n 文案里出现裸 `@`（例如邮箱示例 `sales0ab@example.com`）会让
> vue-i18n 当成 linked-message 语法解析，运行时报 `SyntaxError: Invalid linked format`，
> 导致整个弹层渲染失败。必须写成 `{'@'}` 字面量插值。等价的 @ 例子：`sales0ab{'@'}example.com`。
>
> **踩坑记录 2（z-index）**：自绘弹层 `.batch-mask` 的 `z-index` 必须**低于 Element Plus 的浮层基准 2000**
> （现为 1990）。之前写 3000 时，弹层里的 `el-select` 下拉（teleport 到 body，z-index 2000+）会被遮罩盖住，
> 表现为「下拉出现在弹层下面、能看见但点不到、选不了」。页面布局层最高才 101，1990 足够压住整页。
>
> **踩坑记录 3（用户名长度）**：批量生成也要遵守系统设置里的 `minEmailPrefix` 和 `emailPrefixFilter`，
> 否则会造出单条添加接口不允许的账号。

同步上游时这块基本不会冲突：只要 `user-api.js` 里那一行路由、`security.js` 里那两处映射还在即可。


## 两个实例与部署方式

同一份代码部署了两个独立 Worker，各有自己的 D1 / KV / AI 绑定：

| Worker | 域名 | 部署方式 | 配置 |
|---|---|---|---|
| `cloud-mail` | `dl.edu.kg`、`eve.edu.pl` | GitHub Actions job `Deploy-cloud-mail` | `wrangler-action.toml`（CI 由 `wrangler.toml` 渲染） |
| `cloud-mail-eve` | `du.edu.kg` | GitHub Actions job `Deploy-cloud-mail-eve` | `wrangler-eve.toml`（模板，CI 注入密钥） |

两个 job 串行：主实例成功后才跑 eve。eve 的 `EVE_*` secrets 不全时会自动跳过，不影响主实例。

eve 需要的 secrets：`EVE_NAME`、`EVE_DOMAIN`、`EVE_ADMIN`、`EVE_JWT_SECRET`、
`EVE_D1_DATABASE_ID`、`EVE_KV_NAMESPACE_ID`（都已配好）。

> `wrangler-eve.toml` 里的 `admin` / `jwt_secret` 是 `${ADMIN_EVE}` / `${JWT_SECRET_EVE}`
> 占位符，CI 用 sed 渲染。**不要把真实密钥直接写进这个文件提交**。

## 2026-12-18 部署故障复盘

同步上游后 CI 连续失败，实际是**两个独立问题叠在一起**，排查顺序值得记下来：

**问题 1：校验正则不认数组形态（已修复）**

上游 v3.6.2 把 `[assets] run_worker_first` 从 `true` 改成了路径数组：

```toml
run_worker_first = [ "/api/*", "/oss/*", "/static/*", "/attachments/*", "/proxy", "/realtime" ]
```

但 workflow 的两处校验还写着 `grep -qE '^run_worker_first *= *true'`，直接判失败。
→ 改成 `'^run_worker_first *= *(true|\[)'`，数组形态再逐条核对必需路径。
部署后校验同理（`raw_run_worker_first` 现在返回数组而不是 `"true"`），
不修会误判成路由错误并触发**错误回滚**。

**问题 2：GitHub Secrets 里的 `CLOUDFLARE_API_TOKEN` 已失效**

修好校验后卡在 `🚀 Start deployment`，日志：

```
✘ A request to the Cloudflare API (/accounts/***/workers/services/***) failed.
  Authentication error [code: 10000]
✘ A request to the Cloudflare API (/accounts) failed.
  Invalid access token [code: 9109]
```

这是 token 过期/被撤销，跟代码无关。换新 token 后重跑即通过。
用 REST API 更新 secret 需要 NaCl 加密（`pip install pynacl`），流程见
`actions/secrets/public-key` → SealedBox 加密 → `PUT /actions/secrets/<NAME>`。

**排查顺序建议**：先看失败在哪一步。
- 卡在 `Verify generated config` → 是校验逻辑问题（代码）
- 卡在 `Start deployment` 且报 10000/9109 → 是 token 问题（凭据）
- 卡在 `Smoke test` → 部署上去了但配置不对，看回滚是否生效

**手动触发 CI**：`workflow_dispatch` 可以，但注意 workflow 的 `paths` 过滤
只认 `mail-worker/**` 和 `mail-vue/**`，**只改 `.github/workflows/` 不会自动触发**。

## 标准流程

```bash
cd "E:/workbuddy/1943357913项目更新/cloud-mail"

git fetch upstream
git checkout -b sync/upstream-$(date +%m%d)     # 开分支，不在 main 上直接合
git merge upstream/main

# 逐个解冲突（对照下方清单），解完：
git add -A && git commit

# 本地验证：能打包即语法/依赖没问题
cd mail-worker && npx wrangler deploy --dry-run -c wrangler-dryrun.toml
cd ..

git push origin sync/upstream-xxxx              # 推分支不触发部署
```

确认无误后再合回 main 触发 CI：

```bash
git checkout main
git merge sync/upstream-xxxx
git push origin main
```

> 不要用 GitHub 网页的 “Sync fork” 按钮：它无法处理 workflow 文件的冲突，会把 CI 加固覆盖掉。

## 冲突清单（按风险排序）

| 文件 | 我们的定制 | 处理要点 |
|---|---|---|
| `mail-worker/src/service/email-service.js` | 渠道分流里的 Brevo 分支、4 处 `provider:` 传参 | 保住 `else if (brevoToken)` 分支、`sendBrevo` 生成器、`saveSentEmail` 的 `provider` 字段；Brevo 具体实现已移到独立文件，这里只剩薄薄几行 |
| `.github/workflows/deploy-cloudflare.yml` | `[assets]` 校验、部署后路由校验、冒烟测试、自动回滚 | **整份保留我们的版本**。若上游改了这里的步骤，只吸收与我们无关的改动（如 node 版本、step 命名），绝不能丢掉 assets 校验与回滚，否则会回到 `/api/*` 404 |
| `mail-worker/src/init/init.js` | `customMailDB()` 迁移 | 上游的 `vX_YDB` 迁移照单全收；我们的 `customMailDB` 保持在迁移链**最后一行**调用。注意上游 `init()` 已返回 void |
| `mail-worker/src/service/batch-user-service.js` | 批量添加邮箱（独立文件） | 上游不会碰这个文件，冲突时**整份保留**。只需确认 `user-api.js` 的两行路由和 `security.js` 的两处权限映射还在 |
| `mail-worker/src/api/user-api.js` | `/user/batchAdd`、`/user/batchPreview` 两条路由 | 加回 import 与两个 `app.post` |
| `mail-worker/src/security/security.js` | `requirePerms` 两条 + `premKey['user:add']` 追加映射 | 追上这三处即可，不需要动数据库角色数据 |
| `mail-vue/src/views/sys-setting/index.vue` | Brevo Token 配置项、列表对话框 | 保留 `brevoTokenForm` / `brevoTokenList` / `saveBrevoToken` / `openBrevoForm` 与模板块 |
| `mail-worker/src/entity/email.js` | `provider` 列 | 与上游新增列并存即可 |
| `mail-worker/src/entity/setting.js` | `brevoTokens` 列 | 同上 |
| `mail-worker/src/service/setting-service.js` | brevoTokens 的解析 / 脱敏 / 合并 | 保住 `JSON.parse(brevoTokens)`、脱敏、含 `******` 视为未修改的逻辑 |
| `mail-worker/src/lib/email-list-columns.js` | brief 列加 `provider` | 一行，手工加回 |
| `mail-worker/package.json`、`mail-vue/package.json` | wrangler 及 vue 依赖升级 | 优先取上游版本，再按需升 wrangler |
| `*/pnpm-lock.yaml` | 依赖锁定 | **不要手解**：`git checkout --theirs -- */pnpm-lock.yaml`，然后 `pnpm install` 重新生成并提交 |

## 合并后自检（5 条，缺一不可）

1. **迁移函数没有重名**
   ```bash
   grep -n "async v[0-9_]*DB(c)" mail-worker/src/init/init.js
   ```
   出现两个同名（如都在定义 `v3_6DB`）说明对象属性被覆盖，其中一个迁移会静默失效 → 必须把自己那份改名。

2. **workflow 的加固还在**
   ```bash
   grep -c "run_worker_first\|Smoke test\|Rolling back" .github/workflows/deploy-cloudflare.yml
   ```
   三样都在才算没被上游覆盖。

   > ⚠️ v3.6.2 起上游删了 `/api/init`，workflow 里**不能**再有 `Initialize database` 步骤（会 404 让 CI 挂掉）。
   > 用 `grep -c "Initialize database" .github/workflows/deploy-cloudflare.yml` 确认为 0。

3. **批量添加的路由与权限没丢**
   ```bash
   grep -n "batchAdd\|batchPreview" mail-worker/src/api/user-api.js mail-worker/src/security/security.js
   ```
   应当有 4 处（api 2 处 + security 2 处）。

4. **部署后查版本完整性**（CI 通过后）
   ```bash
   curl -s -H "Authorization: Bearer $CF_TOKEN" \
     "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/scripts/cloud-mail/deployments" | head -40
   ```
   最新一条应当 `source=wrangler`、`percentage=100`，且版本 bindings 数量 = 10。出现 0 bindings 的空壳说明 Cloudflare 侧的 Git 自动构建又被打开了。

5. **发信三渠道可用**
   用 `admin@eve.edu.pl` 各发一封站内、一封站外，然后查：
   ```sql
   SELECT email_id, send_email, provider, resend_email_id
   FROM email WHERE type = 1 ORDER BY email_id DESC LIMIT 5;
   ```
   站内应为 `internal`，站外应为 `brevo` 或 `resend`（取决于该域名配了哪个 key）。

## 回滚

CI 自带两道保护：部署后路由校验失败或冒烟失败会自动把上一个版本提回 100%。
手动回滚：

```bash
curl -s -X POST \
  "https://api.cloudflare.com/client/v4/accounts/$ACC/workers/scripts/cloud-mail/deployments" \
  -H "Authorization: Bearer $CF_TOKEN" -H "Content-Type: application/json" \
  -d '{"strategy":"percentage","versions":[{"version_id":"<上一个好版本 uuid>","percentage":100}]}'
```

数据库迁移没有回滚（D1 不支持 DROP COLUMN 的稳妥写法），所以新增列务必带默认值。
