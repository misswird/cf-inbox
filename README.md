# 云端收件箱：只收 Google Voice 邮件！

> **这个项目解决的是一个很烦的问题：每次看邮件都要打开 Gmail 邮箱、
> 登录 Google 账号。** 用了它，只需要一个你自己的域名，打开自己的
> 收件页，就能直接看到邮件内容——**即使不翻墙、不用登录 Google，
> 也能看到谷歌邮箱里转发过来的内容**，比如 GV 短信、验证码。
> 多个 Gmail 账号的邮件可以汇总到同一个页面，打开即看。

> 本项目是个人开发测试的项目，出现任何问题概不负责！

不用登录 Google，也能在自己的网页上看 Gmail 里收到的 Google Voice（GV）通知邮件。
有几个 GV 号码，就接几个 Gmail 账号，全部收到同一个收件页里。项目增加了过滤规则，邮箱地址不会接收其他邮件，只显示GV邮件，需要转发其他内容到网页，可以改动规则，例如转发TG的短信。

## 这是做什么的

Google Voice 号码收到短信或语音留言时，Google 会给绑定的 Gmail 发一封通知邮件。
这个项目把那些通知邮件单独拎出来，放到一个属于你自己的实时收件页上：

- GV 收到短信 → Google 发通知邮件到 Gmail → Gmail 筛选器只转 GV 邮件 → Cloudflare 收信、存信 → 网页打开即看
- 其他 Gmail 邮件一律不转、不存、不显示
- 整套东西跑在你自己的 Cloudflare 账号和域名上，没有第三方接码平台，不会过期，也没有服务器要维护

说白了，就是一个长期能用的网页接码页：GV 号码收验证码短信，网页上直接看。

## 思路图

![云端收件箱思路图](docs/diagram.svg)

## 架构

```
有 GV 的 Gmail 账号（每个账号单独设筛选器，只转 GV 邮件）
  │ 全部转发到同一个地址 inbox@example.com
  ▼
Cloudflare Email Routing 规则：inbox@example.com → 发送到 Worker
  │ Worker email() 第二重 GV 判定
  ▼
Worker（src/worker.js）→ KV 存储（邮件全文 + 索引 + 统计）
  │ Worker fetch() 提供 JSON API
  ▼
Pages 前端（public/index.html），打开即看，每 15 秒自动刷新
```

| 部分 | 说明 |
| --- | --- |
| `src/worker.js` | Worker：收邮件、GV 二次判定、存 KV、JSON API（零依赖，内置 MIME 解析） |
| `public/index.html` | Pages 前端：单文件、跟随系统/亮色/深色/渐变四档主题（服务端保存）、手机友好 |
| `CHANGELOG.md` | 更新历史：每次更新改了什么，按日期倒序记录 |
| `wrangler.toml` | Worker 配置：名字、KV 绑定、GV 判定常量、前端域名 |
| `test/test-worker.mjs` | 本地测试（模拟 KV + 模拟邮件，不连 Cloudflare），`npm test` 应为 13/13 通过 |
| `docs/diagram.svg` | 思路图 |

### 为什么选 KV 而不是 D1

邮件是“写一次、按键读”的简单结构，不需要联表查询，KV 足够：全球复制、读延迟低、
配置最简单（一个 `[[kv_namespaces]]` 绑定）。代价是最终一致性、列表靠自维护的索引数组
（`inbox:index`，最多 500 封）、索引键每秒最多写 1 次——个人收件箱的量完全够用。

### GV 判定规则（Worker 第二重过滤）

`GV_ONLY = "true"` 时只收 GV 邮件，非 GV 直接丢弃，只把丢弃数量记在 KV 的 `meta:dropped` 里。
默认 `standard` 模式，以下任一命中即判定为 GV 邮件：

1. 发件人地址等于 `voice-noreply@google.com`，或发件人含 `googlevoice` / `voice-noreply`；
2. 发件域名等于 `txt.voice.google.com`；
3. 主题含 `Google Voice`、`New voicemail`、`New text message`、`Missed call`、`收到来自`、`新短信`、`新语音留言`、`未接来电`；
4. 正文含 `voice.google.com/voicemail`、`voice.google.com`、`有关短信的电子邮件通知`。

`strict` 模式只看第 1、2 条（发件人/域名），误判最少。判定常量都在 `wrangler.toml` 的 `[vars]` 里，改完重新部署生效。

例外：Gmail 转发地址验证邮件（`forwarding-noreply`，主题含 `Forwarding Confirmation` / `转发确认`）
会被存下来，以便点开里面的确认链接——所以要先部署 Worker 和路由规则，再做 Gmail 转发验证。

## 部署步骤

### 前置条件

- Node.js 18+、npm
- Cloudflare 账号，域名已托管在 Cloudflare 且 Email Routing 已启用
- 一个 API Token，需要的权限：Workers Scripts:Edit、Workers KV Storage:Edit、Pages:Edit、Email Routing:Edit、DNS:Edit、Zone:Read、Account:Read

### 1. 改配置

把 `wrangler.toml` 和 `public/index.html` 里的占位符换成你自己的值：

- `INBOX_ADDRESS`：收件地址，如 `inbox@example.com`
- `ALLOWED_ORIGIN`：前端域名，如 `https://mail.example.com,https://<your-pages-project>.pages.dev`（多个用逗号分隔）
- `public/index.html` 顶部的 `CONFIG.WORKER_API`：先留空，部署 Worker 后再填

### 2. 部署 Worker

```bash
npm install

# 登录（二选一）：交互登录，或用环境变量 CLOUDFLARE_API_TOKEN
npx wrangler login

# 设置访问密钥（自己定一个强口令，不要写进任何文件，不要发在聊天里）
npx wrangler secret put INBOX_TOKEN

# 部署 Worker（KV 命名空间不填 id 时会自动创建并绑定）
npx wrangler deploy
```

部署后 Worker 域名形如 `https://cf-inbox.<your-subdomain>.workers.dev`，
如果返回 404（error code 1042），需要在 Worker 设置里启用 `*.workers.dev` 子域名。
把这个域名填回 `public/index.html` 的 `CONFIG.WORKER_API`。

### 3. 部署 Pages 前端

```bash
npx wrangler pages deploy public --project-name cf-inbox-pages
```

然后在 Pages 项目里绑定自定义域名（如 `mail.example.com`），并在 DNS 里加一条 CNAME
指向 `<your-pages-project>.pages.dev`。

### 4. 建 Email Routing 规则

Cloudflare 控制台 → 域名 → Email Service → Email Routing → Routing Rules → Create：

- 收件人：`inbox`，域名选你的域名
- 动作：发送到 Worker，目标选 Worker `cf-inbox`
- 同一地址不要建第二条同名规则

### 5. Gmail 设置（每个源账号都要单独做一遍）

必须用电脑浏览器打开 Gmail 网页版，手机 Gmail App 建不了筛选器、也加不了转发地址。

1. **添加并验证转发地址**：右上角齿轮 → 查看全部设置 → “转发和 POP/IMAP” →
   “添加转发地址”，填你的收件地址（如 `inbox@example.com`）→ 确认。
   Gmail 会往该地址发一封验证邮件，它会出现在收件页里，点里面的确认链接。
   注意验证链接有时效，收到后尽快点；做完一个账号再做下一个。
2. **建筛选器**：点搜索框右边的筛选器图标，在“**包含字词**”一栏粘贴
   `from:voice-noreply@google.com OR from:txt.voice.google.com`，点“**创建筛选器**”，
   只勾选“**转发给**”并选择收件地址。不要勾删除、存档、标记已读等其他动作，
   也不要用 Gmail 的“转发所有邮件”选项。填“发件人”会把它当成一个人名去匹配，就不灵了。
   填“包含字词”才是让 Gmail 按这条搜索条件来筛。
   粘贴好后，点这个小窗口右下角的“**创建筛选器**”按钮，会弹出第二个窗口，标题大概是“符合以下条件时执行这些操作”。
   如果 Gmail 不接受这段写法，改成建两条筛选器：一条发件人填
   `voice-noreply@google.com`，另一条填 `txt.voice.google.com`，其他设置相同。
   **转发设置页里的“停用转发功能”要保持选中**，全局转发是关的，转发只靠筛选器。
3. **逐个验证**：给该账号绑定的 GV 号码发一条短信，等 1–2 分钟，收件页里应出现
   一封新的 GV 短信通知邮件，且能看到来源账号。再给该 Gmail 发一封普通邮件，
   确认它不会出现在收件页里。

### 6. 验证

- `GET /api/health`：健康检查，不用鉴权，返回 `ok`、`gvOnly`、`droppedNonGv`（被丢弃的非 GV 邮件数）和当前主题；自动清理天数只在带 token 请求时返回。
- 打开收件页，在访问密钥框里填入 `INBOX_TOKEN`（只存在浏览器本地），应看到邮件列表。
- 如果 GV 短信没出现：先看 `/api/health` 里的 `droppedNonGv` 是否增加了——
  增加了说明邮件到了 Worker 但被判定为非 GV，需要核对判定常量；
  没增加说明 Gmail 筛选器没转发，检查筛选器条件和转发地址是否已验证。

## API 说明（Worker 提供）

| 接口 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查：`ok`、`gvOnly`、`gvMatchMode`、`droppedNonGv`、鉴权状态、当前主题。不用鉴权；清理天数只在带 token 时返回。 |
| `GET /api/theme` | 公开读当前主题（只返回 `theme`，不暴露其他设置/邮件），访客打开页面即看到服务端保存的主题颜色。不用鉴权。 |
| `GET /api/inbox?limit=50&cursor=0` | 邮件列表（最新在前），含 `total`、`unread`、`messages`、`nextCursor`。 |
| `GET /api/message?id=...` | 单封全文（含 `text`、`html`、附件元数据、`sourceAccount` 来源账号）。 |
| `POST /api/read?id=...` | 标为已读。 |
| `POST /api/delete?id=...` | 删除（KV 记录 + 索引一起删，无法恢复）。 |
| `GET /api/settings` | 读设置（清理天数 `retentionDays` + 主题 `theme`）。需鉴权。 |
| `POST /api/settings` | 改设置，JSON 体可含 `retentionDays`（1\|3\|7\|30）和/或 `theme`（auto\|light\|dark\|gradient），只改一项另一项保留；改天数保存到 KV 并立即按新天数清理一次。需鉴权，无 token 改不了颜色也改不了天数。 |

除 `/api/health` 和 `GET /api/theme` 外，所有接口都要带请求头 `Authorization: Bearer <INBOX_TOKEN>`
或 `X-Inbox-Token: <INBOX_TOKEN>`。跨域只允许 `ALLOWED_ORIGIN` 里的前端域名。

KV 键：`msg:<id>` 单封邮件完整 JSON；`inbox:index` 摘要数组（最新在前，最多 500 封）；
`meta:stats` 统计；`meta:dropped` 被丢弃的非 GV 邮件数；`meta:settings` 设置（自动清理天数 + 主题）。
附件只存元数据（文件名、类型、大小），不存内容；正文单字段超过 20 万字符会被截断并标记。

## 历史消息自动清理，天数可自选（1 / 3 / 7 天 / 1 个月）

收件页页眉有「自动清理」按钮：**1天 / 3天 / 7天 / 1个月** 四档，点一下
即保存（显示「已保存」），当前档位高亮。设置存在服务端 KV
（`meta:settings`），换设备打开也一致；读写设置接口都要访问密钥鉴权，
没密钥改不了。默认 3 天。邮件存入满所选天数后自动删除：

- **新邮件**：写入 KV 时带 `expirationTtl=2592000`（最大值 30 天）兜底，
  避免把保留期调大后旧邮件被 KV 提前过期删掉；实际删不删由
  `cleanupExpired` 按当前所选天数判定。
- **存量邮件**：由 `cleanupExpired` 按存入时间删除，索引条目和全文一起删，
  不在索引里的孤儿全文也会扫掉。改小天数保存时立即按新值清理一次，
  改大不会误删。页面上改小天数会先弹确认框，写明将立即删除存入超过
  新天数的邮件、删除后无法恢复，确认后才保存，取消保持原值；
  改大或选相同值不弹框，直接保存。
- **清理时机**：每天 UTC 03:17 由 cron 定时清理（`wrangler.toml` 的 `[triggers]`，Worker 的 `scheduled` 入口）；另外收到新邮件、打开收件箱、改清理天数时也会顺带清理。没有过期项时不写 KV，收件页轮询没有额外开销。
- **存入时间判定**：优先用 `receivedAt`，旧摘要没有该字段时用 id 前缀内嵌的存入时间，最后才用邮件的 `timestamp`；三者都判定不了的消息**不删**，不盲删无日期数据。
- **标已读不重置保留期**：标已读重写全文时 TTL 按 30 天上限的剩余量设置，
  从存入起算满所选天数照样删。
- 带 token 请求 `GET /api/health` 返回当前 `retentionDays`，可确认设置已生效；不带 token 的公开 health 不暴露清理天数。

注意：KV 是最终一致性，清理结果在收件页上最多延迟约一分钟可见，属正常。

## 主题：跟随系统 / 亮色 / 深色 / 渐变（服务端保存，token 才能改）

收件页页眉有主题切换四档：**跟随系统**（默认，按 `prefers-color-scheme`，
系统切换亮/暗页面实时跟随）、**亮色**、**深色**、**渐变**（紫→粉→橙
晚霞渐变背景 + 半透明毛玻璃卡片，纯 CSS 无图片）。

主题保存在服务端 KV（`meta:settings`，和清理天数同一设置存储），
不是只存浏览器：**访问页面时显示的是服务端保存的主题颜色**。
只有输入访问密钥（token）才能更改颜色：没输入 token 时主题按钮变淡，
点击会提示先输入 token、颜色不变；token 不正确被接口拒绝（401），
颜色也不变。读主题走公开接口 `GET /api/theme`，只暴露主题值，
不暴露清理天数等其他设置和邮件数据。浏览器 localStorage
（键 `INBOX_THEME`）只作首帧缓存避免闪错色，打开页面后以服务端值为准；
服务端还没设过主题、且本机有旧主题并已输入 token 时，会自动迁移上去。
设为「跟随系统」时，访客页面按访客自己系统的亮/暗显示；
其他三档访客看到固定颜色。

## 不只转发 GV 邮件：任意邮件都能玩

这个项目表面上是 GV 接码页，原理其实是通用的：**Gmail 筛选器按条件
转发 + Worker 按放行规则显示**。两边规则改成什么，就收什么，不单单
可以转发 GV 邮件，任意邮件都能玩，在于自己玩法。例如：

- Telegram 等应用的通知邮件
- pp.ua / NIC.UA 这类域名服务的验证码、登录提醒邮件
  （本项目已放行这类验证邮件，和 GV 邮件同页显示）
- 银行、交易所的到账和安全通知
- 专门收验证码的邮箱、订阅通知、服务器报警邮件

玩法要点，两边要配合改：

1. **Gmail 端决定转什么**：改筛选器条件（发件人、主题关键词等），
   只转你想看的那类邮件。每个 Gmail 账号单独设筛选器，多个账号
   可以全部转到同一个收件地址，汇总到一个页面。
2. **Worker 端决定显示什么**：改 `src/worker.js` 的放行判定和
   `wrangler.toml` 里的判定常量，让转过来的邮件能通过过滤存下来；
   不放行的会被丢弃、只记数量。只改一边没用：Gmail 不转，Worker
   收不到；Worker 不放行，转过来也不显示。

提醒：

- **不要开全量转发**。只用筛选器转你需要的那类邮件，不然所有邮件
  都进收件页，隐私和存储都失控。
- **敏感邮件慎转**。银行、交易所通知里可能有余额、交易细节，
  转之前想清楚；收件页靠 `INBOX_TOKEN` 保护，密钥不要外泄，
  不要把带密钥的链接或截图发给别人。
- 历史消息会自动清理（天数页面自选），重要邮件别只存在这里。

## 更新历史

每次更新了什么，见 [CHANGELOG.md](CHANGELOG.md)（按日期倒序）。
本仓库惯例：改代码的同时更新 CHANGELOG，提交说明写清本次更新内容；
更新历史只记录新增和更改的内容，不记录对话过程。

## 安全与隐私

- `INBOX_TOKEN` 访问密钥绝不进代码或配置文件；前端密钥只存在本机浏览器 localStorage。
- 附件内容不存 KV，只存元数据；被丢弃的非 GV 邮件不存内容，只记一个数字。
- 收件页本身没有登录页，靠 `INBOX_TOKEN` 请求头鉴权；不要把带密钥的链接或截图发给别人。
- 不要把你真实的 Gmail 地址、收件地址、域名写进公开仓库——先用占位符替换。

## 小白不会部署的话，可以去CF里建立一个全部权限的token，丢给muse让AI帮你部署，部署好以后在删除token就可以了

# 觉得有用的，点个赞吧😘


[![Star History Chart](https://api.star-history.com/svg?repos=misswird/cf-inbox&type=Date)](https://star-history.com/#misswird/cf-inbox&Date)
