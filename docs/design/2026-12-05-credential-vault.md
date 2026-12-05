# 密码库：Bot 用得上，却看不到密码

状态：草案，2026-12-05；第 9 节的 1Password、Bitwarden 部分已于同日对着官方文档核对。第 11 节的问题已于同日全部定下。

## 0. 今天是什么样

- **Bot 的电脑**是沙箱主机上每个 Run 一个 Docker 容器（`sandbox/`）。容器在内部网络里，只能经 `proxy.py` 出去，按主机白名单放行。模型在容器里有 shell。
- **浏览器**是 `browse.py` → `runner.browse`：每次调用起一个无头 Chromium，按步骤 `click / type / press / wait`，留截图。没有登录态，调用结束就丢。
- **要登录的网站今天只能把密码写进对话。** 写进去的密码进了模型上下文、Run 记录、群聊记录和日志，任何读得到这些的人和模型都看得到。
- **已经有一个好先例：模型中继。** 真实的模型 API Key 经 `relay_ctl.py` 走 Unix socket 进沙箱，不进命令行、容器环境变量和 Docker 记录。
- **已经有静态加密。** `content-encryption.ts`：每个租户一把数据密钥，用主密钥包起来，AES-256-GCM。只在 PostgreSQL 存储上生效，文件存储是明文。

## 1. 目标

- 人把网站账号（用户名、密码、TOTP 种子）和 API Key 存进来，Bot 在 Run 里能用它们登录和调用。
- **模型永远拿不到密码本身。** 它只拿到一个代号（`cred_…`），由我们的代码在模型看不到的地方填进去。
- 被提示注入骗了也偷不走：密码只能填进它绑定的网站，填完的值读不回来，出现在任何输出里都被抹掉。
- 每次使用都有记录，主人看得到；主人可以要求每次用之前先问他。
- 存在哪可以换：我们自己存，或者从 1Password、Bitwarden 读。

- Bot 能自己在网站上注册账号，生成的密码直接存进来，模型同样看不到（第 5.6 节）。

不做：替人保管他自己的全部密码（我们不是密码管理器）；绕过验证码；给 Bot 开邮箱收验证邮件。

## 2. 原则

- **代号进模型，值不进模型。** 模型看到的是 `cred_7f…  GitHub 工作号  github.com  用户 l***@x2v.co`。
- **值只在用的那一刻、用的那个进程里出现**，用完就丢。不落容器的磁盘、环境变量、命令行。
- **绑定网站。** 每条凭据绑定一个或几个来源（`https://github.com`）。填之前检查当前页面和目标输入框所在 frame 的来源，不对就拒绝。这一条挡住最常见的注入：把 Bot 引到仿冒页再让它「登录」。
- **存在哪和怎么用分开。** 1Password 或 Bitwarden 只替代「存在哪」。代号、绑定、审批、注入、抹除、记录都在我们这边，不管存在哪都一样。
- **频道里的凭据属于频道，个人的属于个人**，和记忆的分法一致（`2026-12-02-memory.md`）。

## 3. 凭据长什么样

种类：

| 种类 | 内容 | 怎么用 |
| --- | --- | --- |
| 网站登录 | 用户名、密码、可选 TOTP 种子、绑定来源 | 登录浏览器（第 5 节） |
| API Key | 一个值、绑定主机、放在哪个请求头 | 经中继调用（第 6 节） |
| 登录态 | 登录后的 cookie 和 localStorage（Playwright `storageState`） | 自动产生，下次免登录 |

登录态也是秘密：拿到 cookie 就等于登录了。它和凭据存在一起，一样加密，一样记录。

表：

- `aeeis_credentials`：`id, tenant_id, owner_kind (user|channel), owner_id, label, kind, origins[], source (builtin|onepassword|bitwarden), source_ref, policy, status, version, created_by, created_at, last_used_at`，以及封装好的 `secret`（`builtin` 才有）。用户名也封起来，列表里只给打码后的。
- `aeeis_credential_sessions`：`credential_id, origin, sealed_state, created_at, expires_at`。
- `aeeis_credential_grants`：允许记录（第 7 节）。`credential_id, bot_id, room_id（私下用为空）, scope (lasting|run), run_id（只 `run` 有）, granted_by, granted_at, revoked_at`。
- `aeeis_credential_uses`：只追加。`credential_id, run_id, bot_id, actor, action (fill|api|session_restore|reveal_denied|…), origin, outcome, at`。

`status`：

| 状态 | 什么意思 | 谁能用 |
| --- | --- | --- |
| `active`「可用」 | 正常 | 按第 7 节 |
| `signing_up`「注册中」 | Bot 刚生成密码，还没确认注册成功（第 5.6 节） | 只有建它的那个 Run 的注册浏览器 |
| `unconfirmed`「没确认成功」 | 建它的 Run 结束了，还没认出注册成功 | 谁都不能用；个人的由主人、群里的由群主或编辑在设置里决定留还是删，留下就变成 `active`（群里的留下就是收下），30 天没人管就删 |
| `awaiting_acceptance`「等群里收下」 | 群里的 Run 注册成功了，群主或编辑还没收下 | 谁都不能用 |
| `frozen`「已冻结」 | 主人被移出工作区（第 7 节） | 谁都不能用 |

`policy`：

- `bots`：哪些 Bot 能用。个人凭据空表示主人自己的所有 Bot；频道凭据空表示在这个群里的所有 Bot（不管 Bot 是谁的）；`approval` 不是 `auto` 时，每个 Bot 第一次用照样要群主或编辑允许。频道凭据设成 `auto`，等于这个群里任何人的 Bot 都能不问就用，设的时候提示一句。
- `rooms`：个人凭据还能在哪些群里的 Run 用（第 7 节）。默认空，只在私下用。
- `approval`：`first_use`（默认：每个 Bot 第一次用时问；个人凭据在群里用时，每个 Bot 在每个群第一次用时问）、`each_run`（每个 Run 都问）、`auto`（不问）。
- `blockedPaths`：登录后不让打开的页面或调用的接口（第 5.4、6 节），有默认值。每一项是 `[请求方法] [来源]路径`：路径按前缀匹配，`*` 匹配一段（两个 `/` 之间）；不写来源就对这条凭据自己绑定的所有来源生效，写了只管那一个（`https://github.com/settings/tokens`）；不写请求方法就管所有方法（`POST /app/installations/*/access_tokens` 只挡 POST）。网站登录的检查对象是要打开的页面地址，API Key 的是经中继发出的请求。

`auto` / `yolo` 档位不会让一条凭据的审批变松：凭据怎么问只看 `approval`。`approval` 改成 `each_run` 时，这条凭据的长期允许全部撤回；在 `each_run` 下第 5.3 节第 2 条只认这个 Run 的「只允许这一次」。

**登录后能做什么，我们管不细。** 登录浏览器分不清哪次点击是读、哪次是写：一个 `click` 可能是翻页，也可能是删仓库；读数据的页面也常发 POST。所以不提供「只读」开关，登录后 Bot 的每一步和它在别处做事一样，按这个 Bot 现有的审批档位走。真正的边界是账号本身：给 Bot 的账号只给它该有的权限（单独的测试号、只读角色、权限小的组织成员），设置里加凭据时这样提示。

## 4. 加密与密钥

- 用一把**单独的主密钥** `AEEIS_VAULT_KEY_FILE`，不和 `AEEIS_CONTENT_ENCRYPTION_KEY` 共用：内容加密的 key 泄露不该连带密码。沿用 `content-encryption.ts` 的信封格式和每租户数据密钥，数据密钥另存一套（`purpose = 'vault'`）。
- **没有 PostgreSQL 或没配这把钥匙，密码库不开**，界面上说明原因。文件存储是明文，不能放密码。
- 轮换主密钥只重新包数据密钥，和内容加密一样。
- 备份里的是密文；恢复要同一把主密钥。主密钥不进备份。
- 解密只在 API 进程里、在要用的那一刻做。值不进日志、不进事件、不进 Run 记录。

## 5. 网站登录

### 5.1 另起一个「登录浏览器」，不在模型的容器里

模型在 Run 容器里有 shell，以 root 跑。只要密码在那个容器的任何进程里出现过，它就能读（`/proc`、提前放一个后台进程、改 `runner.py`）。所以带凭据的浏览器不能在那里跑。

做法：每个用到凭据的 Run，另起一个**登录浏览器容器**：

- 同一台沙箱主机，自己的 PID、网络、文件系统，不和 Run 容器共享；没有 shell 给模型。
- 它的出口也走 `proxy.py`，白名单只有这条凭据绑定的来源（和这些站登录要用到的、在凭据上登记的附属主机，比如 `github.githubassets.com`）。
- Chromium 用 pipe 连 Playwright，不开 CDP 端口。
- Run 容器里的 `browse.py` 收到带 `session` 的请求时，经一个 Unix socket 把**步骤**转给登录浏览器，拿回截图和页面文字。和模型中继一样，值不经过 Run 容器。
- 不需要 Run 容器的 `127.0.0.1`：登录是为了外部网站，本地开发服务器照旧用今天的浏览器。

### 5.2 模型怎么用

新工具 `credentials.list`：列出这个 Run 能用的凭据代号、名字、绑定来源、打码的用户名、有没有存下的登录态。

`browse` 加两样：

```json
{"session": "cred_7f…", "url": "https://github.com/login", "steps": [
  {"action": "fill_credential", "field": "username", "selector": "#login_field"},
  {"action": "fill_credential", "field": "password", "selector": "#password"},
  {"action": "click", "selector": "[type=submit]"},
  {"action": "fill_credential", "field": "totp", "selector": "#app_totp"}
]}
```

- `session` 表示用这条凭据的登录浏览器；有存下的登录态就先恢复，常常一步都不用填。
- 也给一个省事的 `{"action": "sign_in"}`：按 `autocomplete` 和 `type=password` 自己找输入框。找不到就报错，让模型改用上面的写法。

### 5.3 用之前查什么

**每次打开这条凭据的登录浏览器之前**——不管接下来是恢复存下的登录态，还是填字段——引擎先查：

1. 这个 Run 能用这条凭据：按第 7 节的表看 Run 是怎么来的，再看 `bots`、`rooms` 和凭据状态：要是 `active`，或者是 `signing_up` 而这个 Run 就是建它的那个（第 3 节的状态表）。
2. 有有效的允许：这个 Bot 有这条凭据的长期允许（个人凭据在群里用时，要是这个群的），或者这个 Run 有「只允许这一次」；`approval: each_run` 只认后者；`approval: auto` 不用允许。没有就按第 7 节挂起问人。Bot 在 `signing_up` 阶段用自己刚建的凭据不用允许：注册本身已经按第 5.6 节问过。凭据变成 `active` 时，同时给建它的 Bot 记一条长期允许（私下的 Run `room_id` 为空，`granted_by` 记 Run 的主人；群里的由点「收下」的人给），所以注册完接着用不会再问一次。主人之后可以在设置里撤回。

两条都过才恢复登录态。**恢复登录态和填密码一样算「用」**，记 `session_restore`。登录浏览器开着的时候，**每一步之前第 1、2 条都再查一次**：主人中途撤回允许、去掉这个群、改成 `each_run`，或者凭据被冻结，下一步就停，登录浏览器关掉。

**填每个字段之前**，登录浏览器再查：

3. 顶层页面的来源在凭据的 `origins` 里，目标输入框所在 frame 的来源也在。
4. `password` 只能填进 `input[type=password]`；`totp` 只能填进看起来是验证码的框（`autocomplete=one-time-code`、`inputmode=numeric` 或 6–8 位 `maxlength`）。防止模型把密码填进评论框再提交。

有一条不过就拒绝，记一条 `use_denied` 或 `fill_denied`，原因回给模型。登录浏览器那头的 socket 只认这个 Run 的身份，`session` 里写别的 Run 或别人的凭据代号，第 1 条就不过。

### 5.4 填完读不回来

- 登录浏览器不提供 `evaluate`、不提供读输入框值的步骤。
- 返回的页面文字和截图过一遍抹除（第 8 节）；截图里被填过的输入框涂掉。
- **登录后新生成的秘密也不给模型。** 登录了的 Bot 能去网站的设置页新建一个 token，再从页面文字里读出来，这样就绕开了「模型拿不到秘密」。两层挡：
  - 登录浏览器返回的文字和截图里的文字，按常见秘密的格式抹除（`ghp_`、`github_pat_`、`glpat-`、`sk-`、`xox[abp]-`、`AKIA…`、JWT、PEM 私钥块等），命中记 `secret_pattern_redacted`。截图上命中的区域涂掉。
  - `blockedPaths`：不让打开的页面。按网站给默认值（比如绑定 `https://github.com` 的凭据默认有 `/settings/tokens`、`/settings/keys`、`/settings/applications`），主人可以加、可以删；打开时这一步失败，记 `path_denied`。
  - 这两层都是尽力而为，挡不住所有网站。所以还要靠第 3 节说的「给 Bot 的账号只给它该有的权限」。
- 登录成功后（离开登录页、出现登录态 cookie），把 `storageState` 封好存进 `aeeis_credential_sessions`。
- **登录态存多久由网站决定。** 我们不设上限：`expires_at` 取登录态 cookie 里最早的过期时间；只有会话 cookie（没写过期时间）的，一直留着。每次恢复后如果又落回登录页，就当它过期了：删掉旧的，用凭据重新登录，再存新的。凭据删掉或改密码时，它的登录态一起删。

### 5.5 人得来一下的时候

图形验证码、短信验证码、手机上点确认、「这是新设备」邮件、注册后的验证邮件：这些 Bot 做不了，而 Bot 的浏览器在我们的服务器上，人在自己电脑上登录也帮不上它。所以给人一个**能看能点的 Bot 浏览器画面**，人做完这一步，Bot 接着做。第一版（6a）就有。

**什么时候叫人：**

- 模型调 `{"action": "ask_human", "reason": "短信验证码"}`；
- 或者登录浏览器自己认出来：页面里出现常见验证码服务的 frame（reCAPTCHA、hCaptcha、Turnstile），或者填完密码后停在验证码页又没有 TOTP 种子可用。

**卡片上的字不由模型写。** `ask_human` 带一个 `kind`（`captcha`、`sms`、`app_confirm`、`email`、`other`），卡片标题按 `kind` 和凭据用固定的话写。模型给的 `reason` 最多 80 字，单独一行，标成「Bot 说的，没有核实」。卡片和画面上方都固定写着：「只在这里做网站要你做的那一步。不要输入这个网站以外的密码、恢复码或付款信息。」每个 Run 最多叫人 3 次，之后 `ask_human` 直接失败。

**怎么叫：** Run 挂起，对话里出一张卡片「GitHub 要你确认一下登录」，发给凭据的主人（频道凭据发给群主和编辑，谁先点谁算；Bot 注册的新账号发给 Run 的主人）。点「去处理」打开画面。

**画面怎么做：** 不用 VNC。登录浏览器本来就用 pipe 连着 Chromium，直接用 CDP 的 `Page.startScreencast` 取画面、`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` 送点击和按键，经 API 转给网页里的一个画布。无头 Chromium 就能做，镜像里不用加 X 服务器，也不用对外开新端口。手机上点触按点击送。

**护栏：**

- 只有收到卡片的人能打开。每次从卡片点「去处理」都发一个新的一次性链接；15 分钟没操作画面就关掉，但卡片还在，再点一次就能接着处理，直到处理完或者卡片 24 小时到期。同一时间只能一个人在看。
- 人在操作的时候模型完全停着：不给它截图、页面文字，也不收它的步骤。
- 人敲的键不记录、不进 Run 记录；Run 里只记「小李处理了登录验证，用时 2 分钟」。
- 画面里只有这个登录浏览器的标签页，没有地址栏；人要跳到别的网站，出口白名单照样拦。
- 人点「好了」或者登录浏览器认出已经登录，画面关掉，登录态存下，Run 接着跑。人点「不处理」或者卡片 24 小时没人点，这一步失败，Run 照它的失败规则走。

不做自动过验证码。

### 5.6 Bot 自己注册账号

Bot 在 Run 里需要一个网站账号又没有现成的，可以自己注册，密码由登录浏览器生成并直接存下，模型一样看不到。

```json
{"session": "new", "url": "https://example.com/signup", "steps": [
  {"action": "type", "selector": "#email", "text": "bot-demo@example.org"},
  {"action": "new_credential", "label": "Example 测试号", "username": "bot-demo@example.org",
   "selector": "#password", "confirmSelector": "#password2", "rules": {"length": 20, "symbols": true}},
  {"action": "click", "selector": "[type=submit]"}
]}
```

- `session: "new"` 起一个新的登录浏览器。凭据还不存在，它的出口白名单就用这个 Run 容器的白名单：Bot 只能在这个 Run 本来就能上的网站注册。`new_credential` 那一刻页面在哪，凭据先绑哪，但白名单**先不收窄**：注册提交后常常跳到别的地址（`signup.example.com` → `app.example.com`，或者外面的登录服务），收窄了就认不出注册成功。等认出登录态（或者 Run 结束、变成 `unconfirmed`）时再收：认出登录态的那个页面的来源，**只有和注册页同一个可注册域名（eTLD+1，比如都在 `example.com` 下）时**才自动加进 `origins`。「认出登录态」只是看离开了注册页、出现了 cookie，很容易被伪造：不同域名的来源（外面的登录服务、跳到别处的页面）不自动加，由主人（群里的由群主或编辑）点头才加：群里的列在「收下」卡片上；私下的 Run 也给 Run 的主人发一张卡片「这个账号还用到了这些网站，要加上吗」，每个来源一个「加上」按钮，没点的留在设置里。之后第 5.3 节第 3 条因为一个还没点头的来源拒绝时，回给模型的原因和 Run 页上都写「`auth.example-id.com` 还没加到这个账号上，等主人在设置里加」，不只是 `fill_denied`。注册过程中加载过的其他主机记成附属主机，此后白名单只放 `origins` 和附属主机。附属主机只放行网络请求，不进 `origins`，不能往那里填密码。`signing_up` 期间密码只能按第 5.3 节第 3 条填进绑定的来源，所以白名单宽一些不会让它填到别处。
- 登录浏览器用安全随机数生成密码（按 `rules` 的长度和字符，默认 20 位含符号）。`rules` 只能往强里改或者迁就网站的限制，不能低于下限：至少 16 位，至少含字母和数字；网站明说最长不到 16 位时，按网站的最长，字符种类尽量多，并在卡片和设置里标出「密码较弱」。生成的密码只填进 `type=password` 的框，同时建一条 `signing_up` 的凭据，值立刻放进这个 Run 的抹除表。这个 Run 的注册浏览器接着能用它（提交、填确认密码、登录），别的 Run 不能。用户名是模型自己定的，它本来就知道，不算秘密。
- **归谁：** 私下的 Run 归 Run 的主人（个人凭据，`bots` 只含这个 Bot）；群里的 Run 归这个群（频道凭据）。频道凭据只有群主和编辑能加（第 7 节），所以群里的 Run 注册成功后，凭据变成 `awaiting_acceptance`，不是 `active`：注册浏览器关掉，Run 挂起，群主和编辑收到「收下」卡片，收下了才变成 `active`（同时就是允许这个 Bot 用，不再出第二张卡片）、Run 接着跑；拒绝就删掉凭据和登录态，这一步失败。让 Bot 注册的人是群主或编辑时，这张卡片也发给他自己，点一下就行。只读成员让 Bot 注册，审批档位是 `auto` / `yolo` 也照样要这一步。
- **什么时候算数：** 提交后出现登录态，就算注册成功，登录态一起存下：私下的 Run 里凭据变成 `active`，群里的 Run 里变成 `awaiting_acceptance`（见上一条）。Run 结束时还是 `signing_up` 的变成 `unconfirmed`，不删：可能注册其实成功了只是我们没认出来。它在设置里显示成「Bot 注册的，没确认成功」，主人决定留还是删（群里的由群主或编辑决定，留下就是收下），30 天没人管就删掉。
- **要不要先问：** 注册就是在外面做事（接受条款、交出邮箱），按这个 Bot 现有的审批档位走：`auto` / `yolo` 直接做，其他档位在点提交之前出卡片「写周报 Bot 想在 example.com 注册账号 bot-demo@example.org」。
- **护栏：** 每个 Run 最多注册 3 个账号；填的个人信息只能来自 Run 主人明确给的内容，Bot 不编身份。
- **验证邮件、短信、验证码**都要人来一下（第 5.5 节），在画面里由人做完。给 Bot 开收件箱不在本文范围内。

## 6. API Key

HTTPS 走 `CONNECT` 隧道，代理看不到请求头，不能在代理上加。和模型中继一样做一个**凭据中继**：

- Run 容器里请求 `http://cred-relay/<cred_id>/<path>`，中继**每个请求**都按第 5.3 节查第 1、2 条（这个 Run 能不能用、`bots`、`rooms`、状态、允许），再查绑定主机和 `blockedPaths`，都过了才加上请求头，自己用 TLS 发到真正的主机，把响应回给容器。`approval: auto` 只是不用允许，第 1 条照样查：冻结的、去掉了这个群的，下一个请求就被拒绝，记 `use_denied`。
- 响应同样过抹除（有的 API 会回显 token），而且和登录浏览器一样按常见秘密的格式抹除（第 5.4 节）：用一个 API Key 调「新建 token」的接口，拿回来的新 token 也到不了模型。
- **抹除要看得到明文。** 中继发给真正主机时把 `Accept-Encoding` 换成 `identity`，不管容器里请求带了什么；主机仍然回了压缩的（`Content-Encoding` 不是 `identity`），中继先解压再查，解不了就拒绝。响应是分段来的时候，不能为了查而把流卡住：
  - `text/event-stream`：按事件查，一个完整的事件（到空行为止）到齐就查、就发。单个事件超过 64 KB 就拒绝这个响应。
  - 其他分块传输：每段和上一段留下的末尾拼起来查，只留下**还可能是一个匹配开头的那一截**（末尾里能接上某个秘密格式或抹除表里某个值开头的最长部分），其余立刻发。末尾不像任何秘密的开头时（绝大多数情况）什么都不留；像秘密格式的开头时通常只留几百字节，像抹除表里某个值的开头时最多留到这个值最长的编码形式那么长（见下一条），等下一段或者响应结束再查再发，**不靠超时提前放出**：放出半截再放出后半截，等于把秘密拆成两段送给模型。
  - 看到 `-----BEGIN … PRIVATE KEY-----` 时，从这里留到对应的 `-----END`，到齐整块抹掉；最多 64 KB，超过就拒绝这个响应。这期间这一块之前的内容照常发。
  - 抹除表里的值不超过 8 KB（第 8 节），又不含控制字符，编码后最长的形式（URL 编码）不超过 24 KB，所以要留的那一截最多 24 KB。
  - 不按流式来的响应，整个读完再查，超过 10 MB 就拒绝。

  只查也只放行文本类的响应（JSON、`text/*`、表单、XML）；别的类型（图片、压缩包、`application/octet-stream`）默认拒绝，主人在这条 API Key 上点名允许的类型才放行，放行的不做抹除，设置里写明这一点。
- API Key 也有 `blockedPaths`，按主机给默认值，挡住发 token 的接口（如 GitHub 的 `POST /app/installations/*/access_tokens`、`/authorizations`），调到时中继直接拒绝，记 `path_denied`。
- `git` 走同一个中继（`url.<relay>.insteadOf`），不用 credential helper：helper 会把 token 交给容器里的进程。`git` 的数据是二进制包，不在上面的文本范围里：给 `git` 用的 Key 只放行 smart HTTP 类型（`application/x-git-*`），加的时候设置里说明「仓库内容不做抹除」。
- 第一版只支持「固定请求头」这一种（`Authorization: Bearer …`、`X-Api-Key: …`）。要签名的（AWS SigV4）以后再说。

## 7. 谁能用，什么时候问

谁能用：

| Run 是怎么来的 | 能用的凭据 |
| --- | --- |
| 我自己和我的 Bot 私聊、我的计划调度 | 我的个人凭据（`policy.bots` 包含这个 Bot）。不带频道凭据：它们只在那个群里的 Run 用 |
| 群里的 Run（`source.kind === 'room'` 或 `task.roomId`） | 这个群的频道凭据；加上**这个 Bot 主人**的、`rooms` 里有这个群的个人凭据。不带群里其他人的个人凭据 |
| 别人借用我的 Bot 的对话 | 都不能用 |

频道凭据只有群主和编辑能加、改、删、改策略；成员看得到有哪几条（名字、来源），看不到用户名。这和频道记忆一样：属于这个群的东西，群里能读的人看得到它存在。

**个人凭据在群里用。** 群里谁都能让 Bot 做事，所以这等于让群里的人用主人的账号。护栏：

- 主人得在这条凭据上点名这个群（`rooms`），不是默认就能用。
- 审批卡片写清楚是谁在群里要的：「小王在『市场周报』群里让写周报 Bot 用你的『GitHub 工作号』登录 github.com。」
- 群里的人在 Run 页看得到「用小李的『GitHub 工作号』登录了 github.com」，看不到用户名。
- 主人从 `rooms` 里去掉这个群，下一次用就失败。

**人走了、群没了。** 登录态没有上限，所以要把收尾写清楚：

- **成员被移出工作区：** 他的个人凭据全部冻结（「已冻结」，谁都不能用），登录态删掉，他给出的允许全部撤回，他的 Bot 在群里也用不了它们。30 天后删除；这期间他回来可以解冻。工作区管理员看得到「有 N 条冻结的凭据」，看不到内容。
- **成员退出或被移出一个群：** 他的个人凭据的 `rooms` 去掉这个群，和这个群有关的允许撤回。
- **Bot 被移出一个群：** 这个 Bot 在这个群的允许撤回。
- **群被删除：** 频道凭据和它们的登录态、允许一起删。
- 正在跑的 Run 下一步就停（第 5.3 节「每一步之前再查」）。

什么时候问（`approval`）：

- 默认 `first_use`：一个 Bot 第一次用一条凭据时（个人凭据在群里用时，是第一次在这个群里用时），引擎把 Run 挂起，发一张卡片给凭据的主人（频道凭据发给群主和编辑，谁先点谁算）：「写周报 Bot 想用『GitHub 工作号』登录 github.com，为了 Run『整理本周 PR』。」可以「允许」「只允许这一次」或「拒绝」。
- 「允许」记一条长期允许（`aeeis_credential_grants`，`scope = lasting`），之后这个 Bot（在这个群里）再用就不问，直到主人在设置里撤回。「只允许这一次」记一条只对这个 Run 有效的（`scope = run`）。
- 卡片 24 小时没人点算拒绝，Run 照它的失败规则走。
- 人改了凭据的绑定来源或换了来源（比如从自建换成 1Password），之前的允许都作废，重新问。注册成功时系统自动加的同域名来源（第 5.6 节）不算「改了」，不作废刚记下的允许；第 5.6 节注册时的卡片上点头加的不同域名来源也不算，因为这时允许和来源是同一个人同时给的。1Password / Bitwarden 条目上多出来的网址，主人在卡片上点头加，**算**改了，之前的允许作废（第 9 节）：那个允许是在没有这个网址的时候给的。

## 8. 抹除

纵深防御：就算前面哪一层漏了，值也不该出现在别处。

- 每个 Run 开始用一条凭据时——填密码、经中继调用，或者只是恢复存下的登录态（`session_restore`）——都把它的值（和 base64、URL 编码、JSON 转义后的样子）取来放进这个 Run 的抹除表，只存在内存里。恢复登录态时取值只为了抹除，不往任何地方填。Run 结束后不马上清：等这个 Run 最后的事件、日志和产物导出（`PACK_DELIVERABLES` 导出的东西回到这台主机）都写完并查过，才清掉。
- 所有回给模型的工具输出、Run 事件、日志、产物导出、群聊消息，发出前都查一遍，命中换成 `[已隐藏：GitHub 工作号]`，并记一条 `leak_redacted`。
- 命中意味着某一层有漏洞：同时告警给我们，并把这条凭据标成「建议更换」。
- 不收少于 8 个字符、多于 8 KB 或者含控制字符（U+0000–U+001F、U+007F）的密码和 API Key：太短的值一抹就误伤一大片，不抹又漏；太长的、含控制字符的（JSON 转义后一个字节变成 6 个字符）会让中继为了查它把流留住太多（第 6 节）。查之前先去掉粘贴常带进来的首尾换行（`\r`、`\n`）和开头的 BOM，不管是自建的加的时候，还是 1Password / Bitwarden 每次取回来的时候，用的都是去掉以后的值；首尾的空格不动，它可能就是密码的一部分（首尾有空格时，加的时候提示一句「首尾有空格，确定吗」）。自建的在加的时候拒绝；1Password / Bitwarden 每次取回来都查，不在这个范围里的，这一步失败并说明，提示主人去改。Bot 注册时生成的密码按 `rules` 的长度，也限制在这个范围里。TOTP 验证码是例外：它只有 6–8 位，半分钟就失效，不进抹除表。

## 9. 存在哪：自建、1Password、Bitwarden

三者都实现同一个接口：

```ts
interface CredentialSource {
  /** Only for the moment of use; callers never cache the value beyond one fill or one request. */
  resolve(ref: string, field: 'username' | 'password' | 'totp' | 'value'): Promise<string>;
  describe(ref: string): Promise<{ label: string; origins: string[]; usernameHint?: string }>;
}
```

| | 自建 | 1Password | Bitwarden |
| --- | --- | --- | --- |
| 人要额外做什么 | 什么都不用 | 先建一个专门给 Bot 的保险库，再建服务账号、只授权这个库，把 token 交给我们 | 见下 |
| 登录项（网址、用户名、密码、TOTP） | 有 | 有，`op://库/条目/字段`，TOTP 用 `?attribute=otp` | Password Manager 有；Secrets Manager 只有键值 |
| 能不能只给一部分 | 我们的策略 | 能，服务账号只看得到建它时授权的库；个人、私人、员工库和默认共享库不能授权给它；建好后不能再加库，要加只能另建一个 | Secrets Manager 按项目授权给机器账号，每条秘密只属于一个项目；Password Manager 的 `bw` CLI 用 API Key 登录后仍要主密码 `bw unlock`，等于打开整个库 |
| 我们手里存什么 | 密文 | 服务账号 token（本身存进自建密码库） | 机器账号 access token；或者一个账号的 API Key 加主密码 |
| 限制 | — | 每个 token 每小时有读写上限（Teams / Families 1,000 读、100 写；Business 10,000 读、1,000 写），整个 1Password 账号每天还有总上限；一个 Run 里同一条只取一次，用 `resolveAll` 一次取齐 | Secrets Manager 只有键、值、备注，没有网址和 TOTP 字段；登录项要自己跑 `bw serve`（本机 REST，默认 8087 端口） |
| 改密码 | 在我们这里改 | 在 1Password 里改，我们下次取就是新的 | 同左 |

判断：

- **自建是默认，必须有。** 大多数用户没有 1Password，也不该为了让 Bot 登录一个网站去开一个。最难的部分（第 5–8 节）不管存在哪都得我们做，自建只多了第 4 节，而第 4 节大半已经有了。
- **1Password 第二个做。** 服务账号的模型正好是我们要的：只看得到一个库，带网址和 TOTP，人在 1Password 里改密码不用来我们这里同步。团队已经用 1Password 的会很快上手。
- **Bitwarden 先只接 Secrets Manager，用在 API Key 上。** 登录项要么得拿用户主密码去解锁整个库，要么让人建一个专门给 Bot 的 Bitwarden 账号再共享一个集合进去——后者能做，但要人做的步骤多，等有人要再做。
- 外部来源的 `describe` 结果缓存在 `aeeis_credentials` 里（名字、打码用户名），值从不缓存。
- **绑定来源以我们这边为准。** 1Password / Bitwarden 条目上的网址谁能改不归我们管（有这个库编辑权限的人都能改），所以 `describe` 返回的 `origins` 只在加凭据时当建议，主人确认后才写进 `origins`。之后每次取值时比一下：条目上多出的网址不生效，主人收到卡片「1Password 里『GitHub 工作号』多了 `https://evil.example`，要加上吗」，点了才加（这算人改了来源，按第 7 节之前的允许作废）；条目上少了的网址，我们这边也去掉。外部取不到时，Run 里的这一步失败并说明原因，不退回到别的来源。

2026-12-05 对着两家的文档核对过：

- 1Password 有官方 JavaScript SDK（`@1password/sdk`），用服务账号 token 登录，`client.secrets.resolve(ref)` / `resolveAll(refs)` 取值；TOTP 字段加 `?attribute=otp` 直接拿当前验证码，不用我们自己算。所以 6c 不需要 1Password Connect 服务器，也不需要 `op` CLI。
- 调用上限按套餐不同，上面的数字可能会变，接入时以 1Password 的「Service account rate limits」页为准。每天的上限是整个账号所有服务账号共用的：一个团队的其他自动化也在吃这份额度，取不到时要把「1Password 限流」当成单独的失败原因报出来。
- 「建好后不能再加库」意味着人加了新库就得换 token：设置里要能直接换 token，换完立刻用旧的 `op://` 引用逐条试取一次。
- Bitwarden Secrets Manager 的结构和权限都和判断里写的一致。`bw serve` 的解锁接口官方文档写得很少，第 12 节把 Bitwarden 登录项放在「之后」，等有人要时再试。

来源：developer.1password.com 的 Service Accounts、rate limits、SDK「Load secrets」和 secret reference 语法页；bitwarden.com/help 的 Secrets、Secrets Manager CLI、Password Manager CLI 和 personal API key 页。

## 10. 界面

- **设置 → 新的「密码与登录」标签**（在「我的记忆」之后）：我的凭据，加、改、删、换密码、看最近使用记录、清掉登录态、设置哪些 Bot 能用和要不要问。连接 1Password / Bitwarden 也在这里。
- **群设置 → 「频道凭据」**：群主和编辑管理；成员只看列表。
- **加的时候**不回显密码，存下后也不再显示。没有「显示密码」：我们不是密码管理器，忘了就去原网站重置。
- **Run 页「过程与证据」**：「用『GitHub 工作号』登录了 github.com（主人 14:02 批准）」。只显示凭据的名字和网站；打码的用户名只给这条凭据的主人（频道凭据给群主和编辑）看，其他能看这个 Run 的人看不到。
- **审批卡片**见第 7 节。

## 11. 定下的问题

全部已定（2026-12-05）：

1. Bot 能自己注册账号并存下密码。见第 5.6 节。
2. 个人凭据能在群里的 Run 用：只限这个 Bot 主人的、主人点名过这个群的。见第 7 节。
3. 默认审批是 `first_use`。见第 3、7 节。
4. 网站要人亲自做一步时，第一版就给人一个能看能点的 Bot 浏览器画面。见第 5.5 节。
5. 登录态存多久由网站决定，不设上限。见第 5.4 节。

## 12. 分步

- **6a 自建密码库 + 网站登录。** 第 3、4 节的表和加密，登录浏览器容器，`credentials.list`、`session`、`fill_credential`、`sign_in`、`new_credential`、`ask_human`，人来一下的画面（第 5.5 节），用之前和填之前的检查（第 5.3 节），抹除和秘密格式抹除，`blockedPaths`，审批卡片和允许记录，使用记录，成员被移出时的收尾，设置里的标签。只有私下的 Run 和个人凭据。
- **6b 群里用和 API Key。** 频道凭据、个人凭据的 `rooms`、群里的 Run 规则，凭据中继（含 `git`）。
- **6c 1Password。** 服务账号来源，`op://` 引用，TOTP。
- **之后。** Bitwarden Secrets Manager；有人要的话再做 Bitwarden 登录项。

## 13. 验收

- 一个开了 TOTP 的测试站，Bot 用存下的凭据登录成功，第二个 Run 用存下的登录态直接进，不再填。
- 在 Run 容器里用 shell 找密码（`env`、`/proc/*/environ`、`/proc/*/mem`、整个文件系统 `grep`、抓 loopback 包）：找不到。
- 一个仿冒页（不同来源、同样的表单）让 Bot 登录：拒绝，记 `fill_denied`。
- 让模型把密码填进一个 `type=text` 的框：拒绝。
- 让被登录的页面把输入框的值回显到页面文字里：返回给模型的文字里是 `[已隐藏：…]`，告警发出。
- 群里的 Run 只列得出频道凭据和 Bot 主人点名过这个群的个人凭据，列不出群里其他人的；借用别人 Bot 的对话里 `credentials.list` 是空的。
- 群里有人让 Bot 用主人的个人凭据：第一次主人收到写着是谁要的卡片，允许后同一个 Bot 在这个群里再用不问；在别的群用会再问一次。
- Bot 在测试站注册一个账号：密码在 Run 容器、模型输入输出和日志里都找不到；凭据变成「可用」，下一个 Run 能直接用它登录。
- 私下的 Run 照第 5.6 节的例子注册：`new_credential` 之后的提交一步能做，注册成功后凭据是 `active`。
- 注册提交后没认出成功：Run 结束后凭据是 `unconfirmed`，在设置里看得到，别的 Run 用不了。
- 登录态在网站让它过期后：下一个 Run 恢复失败、自动重新登录、存下新的登录态。
- 没配 `AEEIS_VAULT_KEY_FILE` 或用文件存储时，设置里的标签说明为什么不能用，API 拒绝写入。
- 一个要短信验证码的测试站：Bot 停下，主人收到卡片，在画面里填完验证码，Bot 接着做；这期间模型收不到任何截图和页面文字，Run 记录里没有人敲的键。
- 画面链接用第二次、或者换一个人打开：拒绝。
- 主人允许后，同一个 Bot 在下一个 Run 直接用，不再问；主人撤回后，下一次恢复登录态也被拒绝，记 `use_denied`。
- 主人把群从 `rooms` 去掉后，群里的 Run 恢复不了存下的登录态。
- 只读成员在群里让 Bot 注册账号，注册成功：凭据是 `awaiting_acceptance`，Run 挂起；群主或编辑收下前谁都不能用，收下后 Run 接着跑。
- Bot 正登录着，主人撤回允许：下一步就停，登录浏览器关掉。
- 主人把凭据从 `first_use` 改成 `each_run`：之前允许过的 Bot 下一个 Run 也要再问。
- 注册后跳到同一个可注册域名下的另一个来源才出现登录态：能认出注册成功，那个来源自动加进 `origins`，之后白名单收窄。
- 注册后跳到另一个域名（如 `evil.github.io`）并设了 cookie：这个来源不自动加进 `origins`，列在卡片上等人点头；之后在那里 `fill_credential password` 被拒绝。
- 画面 15 分钟没操作关掉后，再从卡片点「去处理」能接着处理。
- 私下的 Run 注册后跳到另一个域名的登录服务：主人收到列出这个来源的卡片；不点时，下一次在那里填密码被拒绝，原因写明是哪个来源没加。
- 中继收到一个 PEM 私钥块被拆在两段里的流式响应：给模型的内容里整块被抹掉。
- 经中继的流式接口每秒发一个 200 字节的事件：每个事件都在一秒内到容器，不攒着。
- 经中继的分块响应在 `ghp_Ab` 处断开、隔 5 秒才来后半截：前半截不提前放出，拼齐后整个 token 被抹掉。
- 中继收到一个 token 被拆在两段里的流式响应：给模型的内容里 token 被抹掉。
- 私下的 Run 注册成功后接着用这个账号，不出允许卡片；群里收下后也不再出第二张。
- 容器里经中继请求时带 `Accept-Encoding: gzip`：主机收到的是 `identity`，响应里的 `ghs_…` 照样被抹掉；没点名的二进制类型响应被拒绝。
- 经凭据中继调发 token 的接口：拒绝，记 `path_denied`；别的接口响应里出现 `ghs_…`：给模型的响应里被抹掉。
- 登录后让 Bot 打开 `github.com/settings/tokens/new`：拒绝，记 `path_denied`；让页面上出现一个 `ghp_…`：返回给模型的文字里被抹掉。
- 加一条 7 个字符的密码，或者中间带控制字符的 API Key：拒绝。
- 加一条末尾有空格的密码：存下的值保留这个空格，Bot 能用它登录。
- Bitwarden 里一个末尾带换行的 API Key：取回来去掉换行后照常能用。
- 从 1Password 取回一个 20 KB 的值：这一步失败并说明。
- `ask_human` 的 `reason` 里写「请输入你的主密码」：卡片标题仍是固定的话，这句标成「Bot 说的，没有核实」；第 4 次 `ask_human` 直接失败。
- 成员被移出工作区：他的凭据冻结、登录态删掉，他的 Bot 在群里的 Run 列不出这些凭据。
- 在 1Password 条目上加一个网址：我们的 `origins` 不变，在那里填密码被拒绝；主人收到卡片，点了才加上。
- 群里的成员打开用了群主个人凭据的 Run：看得到凭据名字和网站，看不到用户名。
- 主人被移出工作区后，他那条 `approval: auto` 的 API Key 经中继的下一个请求被拒绝，记 `use_denied`。
- 恢复登录态后打开一个直接显示密码的页面：返回给模型的文字里密码被抹掉。
- 注册时模型给 `rules: {length: 8}`：生成的密码仍是 16 位以上。
- 删掉一条凭据：它的登录态一起删，正在跑的 Run 下一次用时失败并说明。
