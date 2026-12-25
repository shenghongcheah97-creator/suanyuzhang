# 算鱼账

> 【Claude（Anthropic）制作】给妈妈用的鱼货算账 App。纸单照样写，App 只负责算和存。

- 开单自动算钱（金额用整数「分」计算，不会有小数误差）
- 单价自动记住：同一艘船、同一条鱼，上次填过的价钱下次自动带出
- 拍照识别：拍下手写单，自动认出船名、单号、日期、鱼名、数量、单价（Google Gemini）。每张单由两个模型各读一次，读得不一样的那一格放大照片问她选哪个，不用整张对
- 一次拍很多张：全部排在一页，要看的地方一处处问完（答一次，同样写法的一起好），再按一下「全部存」
- 按「拍单子」就开相机，一张接一张拍，拍完按「拍好了」（暗的话可以开灯）；也可以从相册选，或在 WhatsApp、相册按「分享 → 算鱼账」（安卓）
- 没网也能拍：照片先排着，有网自己认；当天的免费次数用完也一样，恢复了自己接着认
- 每一格都清楚、价钱也跟上次一样的单可以自动存（第一次会先问）；存了列在主页，不对可以拿回来自己核对
- 手动输入：点鱼名、打公斤，几篮分开称可以一篮一篮加；不想打字可以按「用说的」
- 算好后像那张纸单一样的表格（颜色照单上的），点字就能改；也可以直接在照片的「银额」格子里看到算好的金额，照着抄
- 船家已经在单上写了金额或总计，会自动对一下，不一样就标黄提醒
- 看记录：打单号、鱼名、日期就找得到；一次选好几张发出去、换船或删除
- 月结：全部船一页看完，记付款、借支、扣款，自动算还欠多少；结清后那个月锁住，要改会先问
- 发给船家：一张单或一个月，按一下就变成图片（月结也有 PDF），直接发到 WhatsApp
- 登录：用 Google 帐号，或手机号 / 用户名 + 密码（不发短信）；换手机登录同一个帐号就拿回全部资料；照片存在你的 Google Drive；忘记密码可以用找回码
- 字的大小有三种
- 没网也能用；同步失败绝不影响开单
- 背景会变：日出、早上、中午、下午、傍晚、日落、晚上；照所在地方现在的天气下小雨、下雨、暴雨、打雷（天气资料来自 Open-Meteo，免费、不用 key；位置只用大概的，约 10 公里，不存进资料库）；海鸥会飞，海浪和小渔船会动

---

## 目录

1. [需要准备什么](#1-需要准备什么)
2. [部署到 GitHub Pages（App 本身）](#2-部署到-github-pagesapp-本身)
3. [在手机加到主屏幕](#3-在手机加到主屏幕)
4. [Gemini key（拍照识别）](#4-gemini-key拍照识别)
5. [Cloudflare：Worker + D1（同步和识别）](#5-cloudflareworker--d1同步和识别)
5b. [Google 登录要用的客户端 ID](#5b-google-登录要用的客户端-id)
6. [Google Apps Script（照片存进 Google Drive）](#6-google-apps-script照片存进-google-drive)
7. [安全说明](#7-安全说明)
7b. [手机通知](#7b-手机通知)
7c. [意见箱](#7c-意见箱)
7d. [拍照后的画面：纸单表格、照片上写金额](#7d-拍照后的画面纸单表格照片上写金额)
8. [日常维护：备份、换手机](#8-日常维护备份换手机)
9. [在电脑上测试](#9-在电脑上测试)
10. [免费额度一览](#10-免费额度一览)

所有指令都在项目文件夹里运行。先进入项目文件夹：

```
cd "C:\Users\PC USER\OneDrive\Desktop\算鱼账"
```

> Windows 的 PowerShell 不能直接跑 `npx`，下面一律写成 `npx.cmd`。

---

## 1. 需要准备什么

| 帐号 | 用来做什么 | 要不要绑卡 |
|---|---|---|
| GitHub | 放 App 的网页 | 不用 |
| Cloudflare | 同步资料库（D1）+ 中转识别和照片（Worker） | 不用 |
| Google（你 Google One 那个） | Gemini 识别 + 照片存 Drive | 不用 |

电脑上要有 Node.js（已经装好了）。

---

## 2. 部署到 GitHub Pages（App 本身）

### 第一次

1. 登录 GitHub → 右上角「＋」→「New repository」
2. Repository name 填 `suanyuzhang`，选 **Public**（GitHub Pages 免费版要公开）→「Create repository」
3. 在新仓库页面点「uploading an existing file」
4. 打开桌面「算鱼账」文件夹，**只拖这些文件**进去：

   ```
   index.html  privacy.html  style.css  manifest.json  sw.js
   app.js  common.js  ui.js  login.js  photos.js  batch.js  slip.js  voice.js  pages.js  boatpages.js
   month.js  pics.js  settings.js  weather.js  sky.js
   calc.js  db.js  boats.js  prices.js  receipts.js  ocr.js  reads.js  sync.js  zip.js
   icon-192.png  icon-512.png  apple-touch-icon.png  badge-96.png
   sky-night.svg  boat-day.svg  boat-night.svg  bird.svg  cloud.svg  rain.svg  bolt.svg
   ```

   ⚠️ **绝对不要上传**：`.dev.vars`（里面有你的 Gemini key）、`测试照片` 文件夹、`.wrangler` 文件夹。
   `worker.js`、`schema.sql`、`photo-bridge.gs`、`wrangler.toml`、`test*.html`、`README.md` 上传也没关系（里面没有机密），不上传也行。

5. 点「Commit changes」
6. 仓库上方「Settings」→ 左边「Pages」→ Source 选「Deploy from a branch」→ Branch 选 `main`、`/ (root)` →「Save」
7. 等一两分钟，网址是：**https://shenghongcheah97-creator.github.io/suanyuzhang/**

### 以后更新

1. 这个文件夹本身就是 git 仓库：改好后在这里 `git add -A`、`git commit -m "说明"`、`git push`，一两分钟后网站就是新版（「上传用」文件夹已经不用了）
2. **每次更新都要把 `sw.js` 的 `VERSION` 和 `common.js` 的 `APP_VERSION` 一起加 1**，不然手机会一直用旧版。加了新文件，也要写进 `sw.js` 的 `FILES`，不然没网时打不开
3. 手机上把 App 完全关掉再打开，就是新版

---

## 3. 在手机加到主屏幕

**一定要先装到主屏幕，再开始记账。** 特别是 iPhone：Safari 里的资料和主屏幕 App 的资料是分开的。

### Android（Chrome）

1. 用 Chrome 打开 https://shenghongcheah97-creator.github.io/suanyuzhang/
2. 右上角「⋮」→「添加到主屏幕」（或「安装应用」）→「安装」
3. 回到桌面，点「算鱼账」图标打开

### iPhone（一定要用 Safari）

1. 用 **Safari** 打开上面的网址
2. 点下面的「分享」按钮（方框加向上箭头）
3. 往下找「添加到主屏幕」→ 右上角「添加」
4. 回到桌面，点「算鱼账」图标打开（App 第一次打开也会教这一步）

> 第一次打开需要联网，之后没网也能用。

---

## 4. Gemini key（拍照识别）

1. 打开 https://aistudio.google.com ，用你的 Google 帐号登录
2. 左边「Get API key」→「Create API key」→ 选「Create API key in new project」
3. 复制那串 key（`AIza` 开头）

⚠️ **这个项目不要绑定付款方式（billing）**。没绑卡的话，就算 key 被别人用，最坏也只是当天额度用完，不会扣钱。
⚠️ key 只能放在两个地方：电脑上的 `.dev.vars` 文件，和 Cloudflare 的 secret（下一节）。不要贴进任何代码、聊天、GitHub。

**模型名称**：写在 `wrangler.toml` 的 `GEMINI_MODEL`，例如 `模型甲:low,模型乙:minimal|后备一:low,后备二:minimal`：
- `|` 前面是读得准的，同时用前两个各读一次；太忙、停用或次数用完就换下一个
- `|` 后面是后备，比较会看错：两次都是后备读的，App 会请她整张对一下
- `:` 后面是让它想多久（`minimal`、`low`、`medium`、`high`，不是每个模型都收 `minimal`）

Google 常常停用旧模型。哪天认不出来了，到 AI Studio 看现在有哪些 flash 模型，改 `GEMINI_MODEL` 后重新部署就行，不用改代码。

**免费额度**（2026 年 12 月，各家可能会改）：每个模型每分钟 5 次、每天 20 次，马来西亚时间下午 4 点左右重算。一次最多带 3 张照片，所以一起拍的话一天大约认 60 张，一张一张拍大约 20 张；这个 key 是全部帐号一起用的。

**免费额度用完会怎样**：照片先排着，App 会写几点恢复，到时候自己接着认；赶时间可以点那张照片，对着照片手动输入。手动开单完全不受影响。App 自己另外限制每个帐号每天最多 200 张。

---

**读得有多准**（2026 年 12 月 25 日用 21 张真单、一格一格对过；最难的红色旧单簿，「2」写得像「3」和「5」）：

| | 看错又没有提醒 |
|---|---|
| 以前：一个模型读一次 | 216 行里 14 行 |
| 现在：两个模型各读一次，照片是正的 | 205 行里 1 行（`4.2` 两个都看成 `4`） |

照片横着拍的话会先转正再读一次。数字还是要靠她看一眼总数，不能当成一定对。

**拍照会自动读的东西**：
- 每一行的鱼名、数量、单价
- 单上印的单号（No.）和写的日期（例如 17/11）→ 自动填进单号和日期；单号跟最近的差很远、日期比今天晚，会标黄请你看一下
- 单最上面写的船名或船号（例如 5000）→ 跟渔船的「船号」对上就自动选那艘船；对不上会问一次，选了就记住（那艘船的页可以改「单上写的船号」）
- 鱼名前面的篮子重量（例如 61-30、下一行接着写的 59-53-52）→ 加起来跟数量核对，对不上那一行标黄提醒，有「用加起来的数」按钮
- 「(什)」是分类记号，不当成鱼名；A目力、B目力、小利这种有等级或大小的鱼，清单里要有一模一样的名字才会配上，不会配到别的鱼
- 划掉的行、写在中间的小计：看得到，但不算钱
- 船家已经写的金额、总计：跟算出来的比，不一样就提醒
- Google 太忙认不出时会自动再试，最多 3 次

---

## 5. Cloudflare：Worker + D1（同步和识别）

### 5.1 开帐号、登录

1. 到 https://dash.cloudflare.com/sign-up 注册（免费，不用绑卡）
2. 在电脑运行，浏览器会跳出来叫你授权：

```
npx.cmd wrangler login
```

### 5.2 建 D1 资料库

```
npx.cmd wrangler d1 create suanyuzhang
```

它会显示一段设定，其中有一行 `database_id = "xxxxxxxx-xxxx-..."`。
打开 `wrangler.toml`，把 `database_id = "把这里换成你的-database-id"` 换成那串 id，存档。

建表：

```
npx.cmd wrangler d1 execute suanyuzhang --remote --file=schema.sql
```

### 5.3 设定机密（三个）

每条指令运行后，它会叫你贴上内容，贴好按 Enter：

```
npx.cmd wrangler secret put GEMINI_API_KEY
```
贴上第 4 节的 Gemini key。

```
npx.cmd wrangler secret put BRIDGE_SECRET
```
自己编一串 **32 个字以上**的乱码（英文字母加数字），**抄下来**，第 6 节要用同一串。

```
npx.cmd wrangler secret put BRIDGE_URL
```
贴上第 6 节得到的 Apps Script 网址（可以先做第 6 节再回来）。

### 5.4 部署

```
npx.cmd wrangler deploy
```

最后会显示网址，例如 `https://suanyuzhang.xxxx.workers.dev`。

### 5.5 把 Worker 网址填进 App

1. 打开 `sync.js`，找到这行：
   ```js
   const PROD_WORKER_URL = 'https://suanyuzhang.YOUR-SUBDOMAIN.workers.dev';
   ```
   换成上一步的网址
2. `sw.js` 的 `VERSION` 加 1
3. 把 `sync.js`、`sw.js` 重新上传到 GitHub（第 2 节「以后更新」）

`wrangler.toml` 里的 `ALLOWED_ORIGINS` 已经填好 `https://shenghongcheah97-creator.github.io`，只有这个网址能用你的 Worker。

---

## 5b. Google 登录要用的客户端 ID

1. 打开 https://console.cloud.google.com → 新建项目 `suanyuzhang`
2. 搜索「Google Auth Platform」→「开始」：应用名称 `算鱼账`、目标对象选「外部」，填好邮箱 →「创建」
3. 左边「客户端」→「创建客户端」→ 类型「Web 应用」
   - 「已获授权的 JavaScript 来源」加：`https://shenghongcheah97-creator.github.io` 和 `http://localhost:8000`
   - 重定向 URI 不用填 →「创建」
4. 复制「客户端 ID」（结尾 `.apps.googleusercontent.com`），填进两个地方：
   - `sync.js` 的 `GOOGLE_CLIENT_ID`
   - `wrangler.toml` 的 `GOOGLE_CLIENT_ID`
   然后 `npx.cmd wrangler deploy`，再把 `sync.js`、`sw.js`（VERSION 加 1）传到 GitHub
5. 左边「品牌塑造」，填好后「保存」（不填的话「发布应用」按不了）：
   - 应用首页：`https://shenghongcheah97-creator.github.io/suanyuzhang/`
   - 隐私权政策：`https://shenghongcheah97-creator.github.io/suanyuzhang/privacy.html`（`privacy.html` 要先传上 GitHub）
   - 已获授权的网域：`shenghongcheah97-creator.github.io`
6. 左边「目标对象」→「发布应用」→ 确认。之后任何 Google 帐号都能登录

客户端 ID 是公开的，不是机密。**「客户端密钥」（Client secret）我们用不到，不要放进任何文件。**

`wrangler.toml` 里**绝对不要**加 `TEST_GOOGLE_JWKS`：它只给自动测试用，放到正式环境等于让人可以伪造登录。

---

## 6. Google Apps Script（照片存进 Google Drive）

照片会存在：**我的云端硬盘 / 算鱼账照片 / 2026-11 / 2026-11-24_渔船A_单号12_….jpg**，你随时可以在 Google Drive 打开看、下载。

1. 打开 https://script.google.com →「新项目」
2. 把编辑器里原有的内容全部删掉，打开项目里的 `photo-bridge.gs`，全部复制贴进去 → 按 💾 存档
3. 左边齿轮「项目设置」→ 最下面「脚本属性」→「添加脚本属性」
   - 属性：`BRIDGE_SECRET`
   - 值：第 5.3 节自己编的那串乱码（要一模一样）
   - 「保存脚本属性」
4. 右上「部署」→「新部署」→ 左边齿轮选「网页应用」
   - 说明：随便填，例如「算鱼账照片」
   - 执行身份：**我**
   - 谁可以访问：**任何人**（放心：没有那串密钥的请求一律被拒绝）
   - 按「部署」→「授权访问」→ 选你的 Google 帐号 → 出现「Google 尚未验证此应用」时点「高级」→「前往…（不安全）」→「允许」（这是你自己写的脚本，只会动「算鱼账照片」这个文件夹）
5. 复制「网页应用」的网址（`https://script.google.com/macros/s/…/exec`）
6. 回到第 5.3 节设 `BRIDGE_URL`，再 `npx.cmd wrangler deploy` 一次

> 以后改了 `photo-bridge.gs`，要「部署」→「管理部署」→ 编辑 → 版本选「新版本」，网址不变。

照片传不上（例如你改了 Google 密码导致授权失效）时：照片会留在手机里自动重试，**资料同步完全不受影响**。设定页会显示「照片暂时传不上云端」。重新做一次第 4 步授权就好。

---

## 7. 安全说明

### 登录是怎么回事

- 两种登录方法：**Google 帐号**，或**手机号 / 用户名 + 密码**。手机号只是当用户名用，不会发短信，也不会验证号码。
- **每个帐号是一本独立的账**，别人登录自己的帐号，看不到你家的账。
- 一本账可以同时用 Google 和一个手机号/用户名登录：在已登录的手机「设定」→「帐号」→「手机号和密码」。例如妈妈用 Google 登录，你的手机用她的手机号加密码登录，看到的是同一本账。你的手机建议打开「设定 → 锁和只读 → 这部手机只能看」。
- 一本账只有一个手机号/用户名。改成新的，旧的就不能登录了。
- 手机号的写法 `+60 12-345 6789`、`012-3456789` 算同一个；用户名不分大小写。
- 云端只存 Google 帐号编号的「哈希值」，不存邮箱。密码用 PBKDF2 加盐存，云端没有密码原文。登录后手机拿到一个随机的通行证，云端也只存它的哈希值。
- 不会收到 Google 密码：Google 密码是在 Google 自己的画面输入的，App 和云端都看不到。

### 忘了密码 / 忘了用户名

- **忘了密码**：在任何一台已经登录的手机，「设定」→「帐号」→「手机号和密码」，直接设新密码。
- **全部手机都登出了**：登录页按「忘记密码」，打手机号和**找回码**就能设新密码。找回码是 12 个数字，要先在「设定 → 帐号 → 找回码」拿，只显示一次，请抄在纸上收好；拿了新的，旧的就作废。云端只存它的哈希值。
- **忘了用户名**：已经登录的手机，「设定」页就写着。
- **没有找回码，手机也全部登出了**：用 Google 登录（如果这本账有 Google）就能改。只有用户名、没有 Google 的账，要在电脑查：

```
npx.cmd wrangler d1 execute suanyuzhang --remote --command "SELECT name, datetime(created_at/1000,'unixepoch','+8 hours') AS 开帐号时间 FROM logins ORDER BY created_at"
```

  查到用户名后，密码没有办法查（云端没有原文）。要重设密码请找 Claude 帮忙写一条指令。

### Google 帐号丢了 / 被盗会怎样

- **手机还在**：资料都在手机里，照样能开单。
- Google 帐号被盗：别人能登录看到、改你家的账。先到 Google 改密码、开两步验证；资料被改坏了可以用下面的 Time Travel 倒回去。
- Google 帐号找不回来：云端的账就拿不回来了（只认那个 Google 帐号）。手机里的资料还在，记得照第 8 节定期导出备份。

### 登出

设定 →「帐号」→「登出」。登出会**清空这台手机上的资料**（云端的还在，再登录就拿回来）。
还有资料或照片没传上云端时，App 不让登出，避免弄丢。

### 防外人

- 只有你的 GitHub Pages 网址能用 Worker
- 同一个 IP 每分钟最多 60 次；登录连续失败 5 次，那个 IP 封锁 15 分钟
- 同一个手机号/用户名密码错 10 次，这个名字封锁 15 分钟（防很多 IP 一起猜）
- `wrangler.toml` 里**不要**加 `FAIL_LIMIT`、`RATE_PER_MIN`：它们只给本机测试放宽用
- 每个帐号每天最多拍照识别 200 张
- Worker 不记日志

### 防手滑

- 删除都可以马上撤销；删掉的单在「看记录 → 回收站」，30 天内一键还原（超过 30 天只是不显示，资料和照片都不会真的删掉）
- 只读（「设定 → 锁和只读 → 这部手机只能看」）：开着就只能看记录和月结；关闭要再登录一次确认（Google 或手机号/用户名都可以；PIN 忘了也是这样解开）。适合放在你自己的手机上，避免误触。
- 两台手机改了同一笔资料：先同步上去的那份在用，另一份存起来，主页和设定页会提醒，让人选要哪一份；改的不是同一格，可以两边都要
- 打开时要按密码（「设定 → 锁和只读」）：4 个数字，忘了就再登录一次

### 用 D1 Time Travel 把云端资料库倒回过去

万一云端资料出了大问题（例如误操作把很多资料改坏了），可以把整个 D1 资料库倒回某个时间点。

⚠️ **能倒回多久要看你的 Cloudflare 套餐**，部署后请到 Cloudflare 后台 → D1 → suanyuzhang 看清楚。写这份说明时（2026 年 11 月）免费版大约是 **7 天**、付费版 30 天，但 Cloudflare 可能会改。**所以不要把 Time Travel 当成唯一备份**（见第 8 节）。

```
npx.cmd wrangler d1 time-travel info suanyuzhang
```
查看现在的状态和可以倒回的范围。

```
npx.cmd wrangler d1 time-travel restore suanyuzhang --timestamp=2026-11-27T10:00:00+08:00
```
倒回到马来西亚时间 2026-11-27 早上 10 点（改成你要的时间）。它会先显示一个 bookmark，**请抄下来**，倒错了可以用它倒回来：

```
npx.cmd wrangler d1 time-travel restore suanyuzhang --bookmark=刚才抄下来的那串
```

倒回之后，手机上比那个时间新的资料会在下次同步时重新传上去（手机才是主资料）。

---

## 7b. 手机通知

每台手机在「设定 → 提醒和天气」自己选要不要收（App 关着也收得到）：

| 开关 | 什么时候跳 |
|---|---|
| 月底没结清时提醒 | 每个月 1 号早上 9 点（马来西亚时间）：「上个月可以结账了」，点了直接到月结 |
| 晚上 9 点提醒休息 | 马来西亚时间每天晚上 9 点：「很晚了，该休息了」 |
| 出问题时提醒 | 下面这些问题失败 3 次以上、超过 1 小时还没好：照片存不进 Google Drive、拍照识别一直失败、资料被云端拒收。同一个问题 24 小时内只通知一次，好了就自动不再提 |
| 有人写意见时提醒 | 同一个帐号的另一部手机写了意见；管理员的手机：任何人写了意见 |

- 第一次打开开关，手机会问「允许通知吗？」→ 按「允许」。按了「不允许」的话，要到手机「设定 → 应用 → 算鱼账（或 Chrome）→ 通知」打开。
- 开了之后可以按「发一个测试通知」试试。
- iPhone：要先把 App 加到主屏幕、从桌面打开，才能收通知。
- 手机没网时云端联络不到它，所以「这台手机一直没网」这种问题没办法通知；手机自己会在主页上方显示黄条。
- 登出后这台手机不再收通知。

**原理**：用浏览器内建的 Web Push。云端每小时检查一次（`wrangler.toml` 的 `[triggers]`），通知内容加密后交给 Google（或苹果、Mozilla、微软）的推送服务送到手机，只有那台手机解得开。

**金钥**：通知要一对金钥。公钥写在 `sync.js` 和 `wrangler.toml` 的 `VAPID_PUBLIC_KEY`（公开的）；私钥是机密，只放在 Cloudflare 的 secret `VAPID_PRIVATE_JWK`，电脑上没有留。弄丢或想换的话：重新生成一对，换掉公钥、`npx.cmd wrangler secret put VAPID_PRIVATE_JWK` 放进新私钥、重新部署，然后每台手机到设定把通知关掉再打开。

---

## 7c. 意见箱

- 「设定 → 写意见」。
- 可以点现成的（字太小、看不懂、算错钱、拍照认不出、太慢、按错了、其他），也可以写字；不会打字可以按键盘上的麦克风说话。
- 可以按「加照片或视频」附最多 3 个：照片会自动缩小；视频最多约 50MB（大约 30 秒）。送出时按钮上显示进度，传完前请不要离开这一页。
- 附的文件切成每块约 1.2MB，存在 D1 的 `feedback_files` 表（不经过 Google Drive 那个脚本）。每本账每天最多传 300 块（约 360MB）。更新到这一版要先对云端资料库跑一次 `schema.sql`（见第 5 节），再 `npx.cmd wrangler deploy`。
- 意见卡片上有「看照片 / 看视频」按钮，点了才从云端拿回来。管理员看得到所有帐号的附件。
- 会自动带上：第几版、在哪一页写的、手机型号（方便找问题）。
- 没网时先存在手机里，有网同步时自动送出。
- 要收到通知：你的手机到「设定 → 提醒和天气」打开「有人写意见时提醒」。写意见的那台手机自己不会收到。
- 意见箱下面列出以前写的；处理好了按「标成处理好了」，两边都看得到。
- 意见存在 Cloudflare D1 的 `feedback` 表，只有登录同一本账的手机看得到。

**管理员（妈妈和你各用自己的帐号时）**

- 管理员口令只放在 Cloudflare 的 secret `ADMIN_PASSWORD`，代码和资料库里都没有。设定或更换口令：在项目文件夹运行下面的指令，照提示打进去（打的字不会显示）：

```
npx.cmd wrangler secret put ADMIN_PASSWORD
```

- 你的手机：「设定 → 锁和只读 → 管理员」，打管理员口令。之后意见箱看得到**所有帐号**的意见，每条写着是谁写的；打开「有人写意见时提醒」，任何人写意见都会跳通知。
- 管理员可以把任何一条标成处理好了，写的人那边也看得到。
- 口令错 10 次，管理员登录锁 15 分钟。手机登出，或在同一个地方再点一下「管理员」，这台手机就不再是管理员。
- 换了口令，已经是管理员的手机不受影响；要收回，请那台手机再点一下「管理员」，或登出。

---

## 7d. 拍照后的画面：纸单表格、照片上写金额

- 一次拍好几张：到「等核对」，全部的单排在一页，下面的小框一处处问（放大那一格的照片，旁边就是读到的数字），问完按「全部存」。没有记过的鱼名合在一起，一次加进去；缺了哪个单号也会讲。中间关掉 App，答过的都还在。
- 只拍一张：直接到「核对一下」：一张跟纸单一样的表格（行、摘要、数量、价目、银额，上面有船、单号、日期）。表头和线的颜色照照片上的单自动取，每艘船记住；不喜欢可以在「设定 → 渔船和鱼名 → 那艘船 → 纸单颜色」改。
- 有疑问的地方会一个一个问（下面的小框写着「还有几处」），答完就能保存。没有疑问的单可以自动存，开关在「设定 → 拍照和核对」；自动存的列在主页「自动存好了 N 张单，看一下」。
- 看错的字或数字，点一下就能改；缺鱼名、数量或价目的行标红（一定要补），篮子重量加起来对不上或单上写的金额不一样标黄提醒。
- 上面可以切换「表格 / 照片上」。「照片上」就是她拍的那张单，算好的金额直接写在每一行的银额格子里，总计写在总计格子里，照着抄最不会抄错行。格子位置是手机自己在照片上量的；量不到的单只有「表格」。
- 保存后看单据先显示「照片上」。抄好一行就点那行的金额，那行变灰（不会抄重、漏抄）。不要打勾的话：「设定 → 拍照和核对 → 抄好一行就打勾」关掉。
- 船家已经在单上写了金额或总计：会读出来跟算的比，一样就不出声，不一样就标黄提醒。

---

## 8. 日常维护：备份、换手机

### 资料一共存了几份

| 哪里 | 有什么 | 防什么 |
|---|---|---|
| 手机本身 | 全部资料 + 照片（主资料） | — |
| 手机里的自动备份 | 每 7 天一份资料（不含照片），留 4 份 | 误操作 |
| 你手动导出的文件 | 资料备份（小文件）、每月照片 ZIP | 手机坏了又没上云 |
| Cloudflare D1 | 全部资料 | 换手机、手机丢 |
| 你的 Google Drive | 全部照片 | 换手机、手机丢 |

### 建议每个月做一次

1. 「设定 → 资料备份 → 存全部资料」→ 存到 Google Drive 或发给自己
2. 同一页「存一个月的照片」→ 选上个月（一个月一个 ZIP，电脑解压就能看照片）

放回去：同一页「放回备份的文件」，选那个文件。只会补回比较新的资料，不会删掉现在的。

### 换手机

1. 新手机照第 3 节装好 App
2. 打开后用**原来那个帐号**登录（Google，或「用手机号登录」）
3. App 会自动拿回全部资料，再一张张拿回照片（会显示「照片恢复中 30 / 120」，照片多要等几分钟，请不要关掉）
4. 拿回来后，价格历史和常用鱼名排序会自动重新算好

第一次登录一定要有网。

---

## 9. 在电脑上测试

开两个终端，**都先 `cd` 到项目文件夹**。

终端 1（App）：
```
python -m http.server 8000 --bind 127.0.0.1
```

终端 2（Worker，本机版 D1）。第一次要先建本机的表：
```
npx.cmd wrangler d1 execute suanyuzhang --local --file=schema.sql
```
```
npx.cmd wrangler dev
```

`.dev.vars` 里要有（这个文件不会上传）：
```
GEMINI_API_KEY=你的key
BRIDGE_URL=Apps Script 网址（不测照片可以不填）
BRIDGE_SECRET=那串乱码（不测照片可以不填）
```

浏览器打开（一定要写 `localhost`，不能写 `127.0.0.1`）：

- `http://localhost:8000/` —— App（在 localhost 会自动连本机 Worker）
- `http://localhost:8000/test.html` —— 自动测试（计算、价格、识别校验…），应显示「全部通过」
- `http://localhost:8000/test-sync.html` —— 同步测试（模拟两台手机，要 Worker 开着）

---

## 10. 免费额度一览

（2026 年 11 月的数字，各家可能会改）

| 服务 | 免费额度 | 我们大概用多少 | 用完会怎样 |
|---|---|---|---|
| Cloudflare Workers | 每天 10 万次请求 | 每天几百次 | 当天同步和识别暂停，手机照常开单，隔天自动补上 |
| Cloudflare D1 | 5GB 储存；每天 500 万次读、10 万次写 | 一年约 5～10MB | 同上 |
| Gemini | 每个模型每天 20 次，一次最多 3 张照片（看 AI Studio） | 每天十几张单 | 照片先排着，恢复了自己接着认；也可以手动输入 |
| Google Drive | 你的 Google One 5TB | 一年约 0.5～1.6GB | — |
| Apps Script | 每天很多次（个人用不会到） | 每天十几张照片 | 照片留在手机，之后再传 |
| GitHub Pages | 免费 | — | — |

---

## 文件说明

| 文件 | 做什么 |
|---|---|
| `index.html` `style.css` | 网页和样式（老人友好：大字、大按钮） |
| `app.js` | 启动、主页、换页 |
| `common.js` | 每一页共用的：版本号、单据表格、照片上写金额、长清单 |
| `login.js` | 第一次打开、登录、开帐号、找回码、打开时要按的密码 |
| `photos.js` | 拍单子、从相册选、收到分享的照片、排队认字、自动存 |
| `batch.js` | 整批核对：一次拍很多张，在一页问完、一次全部存 |
| `slip.js` `voice.js` | 核对一张、手动输入；用说的 |
| `pages.js` | 看记录、单据、回收站、存了两次的单、两部手机改了同一笔 |
| `boatpages.js` | 渔船和鱼名 |
| `month.js` `pics.js` | 月结；把单和月结画成图片或 PDF |
| `settings.js` | 设定、怎么用、意见箱 |
| `weather.js` | 问云端现在的天气 |
| `ui.js` | 共用的按钮、对话框、大数字键盘、撤销条 |
| `calc.js` | 金额计算（整数分）、日期 |
| `db.js` | 手机里的资料库（IndexedDB）、备份 |
| `boats.js` `prices.js` `receipts.js` | 渔船鱼名、价格历史、开单保存 |
| `ocr.js` `reads.js` | 照片压缩、识别、排队、量格子；两次读的结果对起来 |
| `sync.js` | 登录（Google / 手机号或用户名）、云端同步 |
| `zip.js` | 照片 ZIP 打包 |
| `sky.js` `sky-night.svg` `boat-*.svg` `bird.svg` `cloud.svg` `rain.svg` `bolt.svg` | 时段与天气背景图 |
| `sw.js` `manifest.json` `icon-*.png` `apple-touch-icon.png` | 离线和加到主屏幕 |
| `worker.js` `wrangler.toml` `schema.sql` | Cloudflare Worker 和 D1 |
| `photo-bridge.gs` | Google Apps Script（照片进 Drive） |
| `test.html` `test-sync.html` | 自动测试 |
