// 【Claude（Anthropic）制作 · 算鱼账 第二、三阶段 + Google 登录】
// worker.js —— Cloudflare Worker：Google 登录 + 拍照识别代理 + D1 云端同步 + 照片转存 Google Drive
//
// 端点（全部 POST，登录凭证只放在 body 里，绝不放网址）：
//   /auth/google 用 Google 给的 ID 凭证换一个本 App 的登录凭证（session）
//   /auth/logout 登出（删掉这个登录凭证）
//   /auth/register 用「手机号或用户名 + 密码」开一本新账
//   /auth/password 用「手机号或用户名 + 密码」登录
//   /auth/set-login 已登录的手机给这本账设定（或改）用户名和密码；忘记密码也用这个改
//   /auth/recovery/new 已登录的手机拿一个找回码（12 个数字，抄在纸上；拿了新的，旧的作废）
//   /auth/recover 忘记密码、又没有登录着的手机：用户名 + 找回码 → 换新密码并登录
//   /auth/info   这本账现在的用户名、有没有找回码、云端是第几版（设定页显示）
//   /push/subscribe   这台手机要收通知（存推送地址和要收哪几种）
//   /push/unsubscribe 这台手机不收通知了
//   /push/test        发一个测试通知给这台手机
//   /feedback/send    写意见（同一个 id 重送不会多一条）；马上通知这本账开了「有人写意见」的其他手机
//   /feedback/list    这本账的意见（最新 100 条）
//   /feedback/done    标成处理好了 / 改回没处理
//   /feedback/part    意见附的照片、视频：一小块一小块传上来（存在 D1）
//   /feedback/part/get  拿回一小块（自己这本账的；管理员看得到全部）
//   /admin/login      输入管理员口令，这台手机变成管理员（口令只放 wrangler secret ADMIN_PASSWORD）
//   /admin/logout     这台手机不当管理员了
//   /admin/feedback/list  管理员：看所有帐号的意见
//   /admin/feedback/done  管理员：标任何帐号的意见处理好了
//   定时（每小时一次）：马来西亚晚上 9 点发「该休息了」；每月 1 号早上 9 点发「上个月可以结账了」；有问题超过 1 小时发「出问题了」
//   /ocr         拍照识别（鱼名、数量、单价）
//   /sync/pull   拿回版本号比 since 新的资料
//   /sync/push   上传本机改过的资料（带 baseSeq 做版本比对，先到先赢）
//   /photo/put   照片转存到 Google Drive（经 Apps Script，按 photoId 去重）
//   /photo/get   从 Google Drive 拿回照片（换手机恢复用）
//
// 身份：每个 Google 帐号一本账（family_hash = SHA-256("google:" + Google 帐号编号 sub)）
//       用户名注册的账：family_hash = SHA-256("user:" + 随机数)，改用户名不会换账
//       一本账可以同时用 Google 和一个用户名登录（logins 表，一本账最多一个用户名）
//
// 安全：
//   Google 凭证用 Google 公开金钥验签名，并核对发给谁（aud）、谁发的（iss）、有没有过期
//   Gemini key、Apps Script 网址和密钥只放 wrangler secret，代码里没有
//   只接受白名单网址（ALLOWED_ORIGINS）发来的请求，其他一律 403
//   同一个 IP 每分钟最多 60 次；登录失败或登录凭证不对连续 5 次，封锁该 IP 15 分钟
//   同一个用户名密码（或找回码）错 10 次，这个用户名封锁 15 分钟（防很多 IP 一起猜）
//   管理员口令错 10 次，管理员登录封锁 15 分钟；口令只在 wrangler secret，代码和资料库里都没有
//   密码、找回码用 PBKDF2-SHA256 加盐存，云端没有原文
//   通知用 Web Push：内容加密（RFC 8291），只送到 Google / Mozilla / 微软 / 苹果的推送服务，别的地址一律拒绝
//   每本账每天最多识别 200 张
//   云端只存登录凭证、IP 的 SHA-256 哈希；不写任何日志
//   Gemini 回传的内容先在这里校验一次，前端还会再校验一次

const MAX_BODY = 4_000_000;       // 请求体上限（照片 base64 后）
const MAX_IMAGE_B64 = 3_500_000;  // 照片 base64 上限，约 2.6MB 原图
const MAX_LINES = 60;
const CONF = ['high', 'medium', 'low'];
const SESSION = /^[A-Za-z0-9_-]{43}$/; // 32 字节随机数的 base64url
const MAX_PHOTOS = 3;             // 一次最多读几张单（Google 每分钟、每天算的是「次」，几张一起读才不会一下子用完）
const PER_MODEL_TIMEOUT = 45000;  // 一个模型最多等几秒，卡住就换下一个
const READ_TIMEOUT = 65000;       // 全部加起来最多几秒（手机等 90 秒）
const READ_MORE = 25000;          // 有一个读好了，另一个最多再等几秒
const READ_OLD = 18000;           // 旧版手机只等 20 秒：谁先读好就用谁的
const RATE_PER_MIN = 60;
const FAIL_LIMIT = 5;
const BLOCK_MS = 15 * 60 * 1000;
const SESSION_IDLE_MS = 180 * 86400000; // 登录凭证多久没用就作废
const OCR_PER_DAY = 200;
const PAGE = 200;                 // 每次拉回最多几笔
const MAX_CHANGES = 30;           // 每次上传最多几笔（免费层每个请求最多 50 个 D1 查询）
const TABLES = ['boats', 'items', 'receipts', 'photos'];
const NAME_FAIL_LIMIT = 10;
const PBKDF2_ITER = 50000;        // 免费版每次请求 CPU 时间很少，5 万次够用（另外有封锁防猜）
const CODE_ITER = 10000;          // 找回码是机器乱数出的，不怕猜常用字；少算一点，跟换密码合起来才不会超过 CPU 时间
const API_VERSION = 3;            // 手机看这个决定要不要显示新功能（1 = 没有这个栏位）
const MAX_SUBS = 10;              // 每本账最多几台手机收通知
const MAX_PUSH_PER_RUN = 40;      // 每次定时最多发几个通知（免费版每次最多 50 个对外连线）
// 出问题的种类：多久没好、失败几次才通知；通知过的 24 小时内不再重复
const PROBLEM_ROUTES = { '/sync/push': 'sync', '/sync/pull': 'sync', '/photo/put': 'photo', '/photo/get': 'photo', '/ocr': 'ocr' };
const PROBLEM_TEXT = {
  sync: ['资料传不上云端', '资料都还在手机里，照常开单。请打开算鱼账看看，或找 Claude 帮忙。'],
  photo: ['照片存不进 Google Drive', '照片都还在手机里。可能要重新授权 Apps Script（README 第 6 节）。'],
  ocr: ['拍照识别一直失败', '可以先手动输入。可能是 Google 换了模型，要改 GEMINI_MODEL（README 第 4 节）。'],
};

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!allowed.includes(origin)) return new Response('forbidden', { status: 403 });

    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors },
    });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const route = ROUTES[new URL(request.url).pathname];
    if (request.method !== 'POST' || !route) return json({ error: 'not_found' }, 404);
    if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY) return json({ error: 'too_large' }, 413);

    let body;
    try {
      const text = await request.text();
      if (text.length > MAX_BODY) return json({ error: 'too_large' }, 413);
      body = JSON.parse(text);
    } catch {
      return json({ error: 'bad_request' }, 400);
    }
    if (!body || typeof body !== 'object') return json({ error: 'bad_request' }, 400);
    const isLogin = LOGIN_ROUTES.includes(route);
    if (!isLogin && (typeof body.session !== 'string' || !SESSION.test(body.session))) return json({ error: 'login', message: '请先登录' }, 401);
    if (!env.DB) return json({ error: 'not_configured' }, 500);

    try {
      const now = Date.now();
      const db = env.DB;
      const ip = await sha256('ip:' + (request.headers.get('CF-Connecting-IP') || 'local'));

      // 登录失败太多次 → 封锁 15 分钟
      const fail = await db.prepare("SELECT window_start, count FROM rate_limit WHERE ip_hash = ? AND kind = 'fail'").bind(ip).first();
      if (fail && fail.count >= (Number(env.FAIL_LIMIT) || FAIL_LIMIT) && now - fail.window_start < BLOCK_MS) {
        return json({ error: 'blocked', message: '登录失败太多次，请 15 分钟后再试' }, 429);
      }
      // 同一个 IP 每分钟最多 60 次
      const minute = Math.floor(now / 60000);
      const hits = await db.prepare(`INSERT INTO rate_limit (ip_hash, kind, window_start, count) VALUES (?1, 'req', ?2, 1)
        ON CONFLICT (ip_hash, kind) DO UPDATE SET count = CASE WHEN window_start = ?2 THEN count + 1 ELSE 1 END, window_start = ?2
        RETURNING count`).bind(ip, minute).first('count');
      if (hits > (Number(env.RATE_PER_MIN) || RATE_PER_MIN)) return json({ error: 'rate', message: '太频繁了，请等一分钟再试' }, 429); // RATE_PER_MIN 只给本机测试放宽用

      const addFail = () => db.prepare(`INSERT INTO rate_limit (ip_hash, kind, window_start, count) VALUES (?1, 'fail', ?2, 1)
        ON CONFLICT (ip_hash, kind) DO UPDATE SET count = CASE WHEN ?2 - window_start > ?3 THEN 1 ELSE count + 1 END, window_start = ?2`)
        .bind(ip, now, BLOCK_MS).run();
      const clearFail = () => (fail ? db.prepare("DELETE FROM rate_limit WHERE ip_hash = ? AND kind = 'fail'").bind(ip).run() : null);

      if (isLogin) {
        const [status, out] = await route(env, body, now);
        await (status === 200 ? clearFail() : status === 401 ? addFail() : null); // 用户名被占用之类不算失败
        return json(out, status);
      }

      // 登录凭证 → 这是哪一本账
      // 登录凭证 180 天没用就作废（旧手机、丢了的手机不会一直能看能改）；有在用就每天往后延
      // sessions.created_at 现在当作「最后用的时间」
      const tokenHash = await sha256('session:' + body.session);
      const sess = await db.prepare('SELECT family_hash, created_at FROM sessions WHERE token_hash = ?').bind(tokenHash).first();
      let fam = sess?.family_hash || null;
      if (sess && now - sess.created_at > SESSION_IDLE_MS) {
        await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
        fam = null;
      } else if (sess && now - sess.created_at > 86400000) {
        await db.prepare('UPDATE sessions SET created_at = ? WHERE token_hash = ?').bind(now, tokenHash).run();
      }
      if (!fam) {
        await addFail();
        return json({ error: 'login', message: '请重新登录' }, 401);
      }
      await clearFail(); // 对了就重新算

      const kind = PROBLEM_ROUTES[new URL(request.url).pathname];
      let status, out;
      try {
        [status, out] = await route(env, body, fam, now, request);
      } catch (e) {
        if (kind) await noteProblem(env, fam, kind, false, now).catch(() => {});
        throw e;
      }
      // 只有云端这边的错才算坏掉；成功才算好了（照片 404 没这张、409 还没同步、429 次数用完、Google 太忙：都不动记录）
      const bad = (status >= 500 && out.error !== 'busy') || (kind === 'sync' && status === 400);
      if (kind && (bad || status === 200)) await noteProblem(env, fam, kind, !bad, now).catch(() => {});
      return json(out, status);
    } catch {
      return json({ error: 'server_error' }, 500); // 不回传细节，也不记日志
    }
  },

  // 每小时跑一次（wrangler.toml 的 [triggers]）
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env, event.scheduledTime || Date.now()));
  },
};

export async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ───────── Google 登录 ─────────
const b64urlToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

// Google 的公开金钥，按 Google 给的 max-age 存在记忆体里
let googleKeys = null;
async function getGoogleKeys(env) {
  if (env.TEST_GOOGLE_JWKS) return JSON.parse(env.TEST_GOOGLE_JWKS).keys; // 只给本机测试用；正式环境绝不设定
  if (googleKeys && googleKeys.until > Date.now()) return googleKeys.keys;
  const res = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!res.ok) throw new Error('certs');
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('Cache-Control') || '')?.[1]) || 3600;
  googleKeys = { keys: (await res.json()).keys, until: Date.now() + maxAge * 1000 };
  return googleKeys.keys;
}

// 验 Google ID 凭证（JWT）：签名、发给这个 App、Google 发的、没过期。不通过回传 null
export async function verifyGoogleToken(token, env, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try { header = b64urlJson(parts[0]); payload = b64urlJson(parts[1]); } catch { return null; }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
  const jwk = (await getGoogleKeys(env)).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;
  const t = Math.floor(now / 1000);
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss)) return null;
  if (!env.GOOGLE_CLIENT_ID || payload.aud !== env.GOOGLE_CLIENT_ID) return null;
  if (!(payload.exp > t - 60) || (payload.iat && payload.iat > t + 300)) return null; // 容许手机时间差一点
  if (typeof payload.sub !== 'string' || !payload.sub || payload.email_verified === false) return null;
  return { sub: payload.sub, email: String(payload.email || ''), name: String(payload.name || '') };
}

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// 开一个新的登录凭证；account 是这本账的代号（手机用来确认换帐号时不会把资料混进别本账）
async function newSession(env, fam, now, extra = []) {
  const session = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO families (family_hash, seq, created_at) VALUES (?, 0, ?)').bind(fam, now),
    ...extra,
    env.DB.prepare('INSERT INTO sessions (token_hash, family_hash, created_at) VALUES (?, ?, ?)').bind(await sha256('session:' + session), fam, now),
  ]);
  return { session, account: fam.slice(0, 16) };
}

async function authGoogleRoute(env, body, now) {
  const who = await verifyGoogleToken(body.credential, env, now);
  if (!who) return [401, { error: 'google', message: 'Google 登录没有成功，请再试一次' }];
  const s = await newSession(env, await sha256('google:' + who.sub), now);
  return [200, { ...s, email: who.email, name: who.name }];
}

// ───────── 手机号 / 用户名 + 密码 ─────────
// 手机号：去掉空格、横线、+，60 开头换成 0（+60 12-345 6789 和 012-3456789 是同一个）
// 用户名：不分大小写；3~30 个字，可用中文、英文、数字、. _ -
export function normalizeName(raw) {
  if (typeof raw !== 'string') return null;
  const t = raw.trim().normalize('NFKC');
  if (/^[+\d\s-]+$/.test(t)) {
    let d = t.replace(/\D/g, '');
    if (d.startsWith('60') && d.length >= 11) d = '0' + d.slice(2);
    return d.length >= 9 && d.length <= 15 ? d : null;
  }
  const n = t.toLowerCase();
  return /^[\p{L}\p{N}._-]{3,30}$/u.test(n) ? n : null;
}
const okPassword = (p) => typeof p === 'string' && p.length >= 6 && p.length <= 64;
const BAD_NAME = { error: 'name', message: '手机号或用户名不对：手机号要 9 位以上；用户名要 3~30 个字，只能有中文、英文、数字' };
const BAD_PW = { error: 'password', message: '密码要 6 个字以上' };
const TAKEN = { error: 'taken', message: '这个手机号或用户名已经有人用了，请换一个' };

export async function hashPassword(pw, salt = crypto.getRandomValues(new Uint8Array(16)), iter = PBKDF2_ITER) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
  return `pbkdf2$${iter}$${b64url(salt)}$${b64url(new Uint8Array(bits))}`;
}
export async function checkPassword(pw, stored) {
  const [kind, iter, salt] = String(stored).split('$');
  if (kind !== 'pbkdf2' || !salt) return false;
  const again = await hashPassword(pw, b64urlToBytes(salt), Number(iter));
  let diff = again.length ^ stored.length; // 逐字比对，花的时间不看对了几个字
  for (let i = 0; i < Math.min(again.length, stored.length); i++) diff |= again.charCodeAt(i) ^ stored.charCodeAt(i);
  return diff === 0;
}

async function authRegisterRoute(env, body, now) {
  const name = normalizeName(body.name);
  if (!name) return [400, BAD_NAME];
  if (!okPassword(body.password)) return [400, BAD_PW];
  if (await env.DB.prepare('SELECT 1 FROM logins WHERE name = ?').bind(name).first()) return [409, TAKEN];
  const fam = await sha256('user:' + b64url(crypto.getRandomValues(new Uint8Array(32))));
  const pw = await hashPassword(body.password);
  try {
    const s = await newSession(env, fam, now, [env.DB.prepare('INSERT INTO logins (name, family_hash, pw, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(name, fam, pw, now, now)]);
    return [200, { ...s, loginName: name }];
  } catch {
    return [409, TAKEN]; // 两个人同时注册同一个名字
  }
}

// 密码、找回码共用：同一个用户名错太多次就先封锁。check() 对了回传 { fam, extra }，不对回传 null
async function guarded(env, name, now, wrong, check) {
  const key = await sha256('name:' + name);
  const f = await env.DB.prepare("SELECT window_start, count FROM rate_limit WHERE ip_hash = ? AND kind = 'fail'").bind(key).first();
  if (f && f.count >= NAME_FAIL_LIMIT && now - f.window_start < BLOCK_MS) return [429, { error: 'blocked', message: '错太多次了，请 15 分钟后再试' }];
  const ok = await check();
  if (!ok) {
    await env.DB.prepare(`INSERT INTO rate_limit (ip_hash, kind, window_start, count) VALUES (?1, 'fail', ?2, 1)
      ON CONFLICT (ip_hash, kind) DO UPDATE SET count = CASE WHEN ?2 - window_start > ?3 THEN 1 ELSE count + 1 END, window_start = ?2`)
      .bind(key, now, BLOCK_MS).run();
    return wrong;
  }
  const extra = [...ok.extra, ...(f ? [env.DB.prepare("DELETE FROM rate_limit WHERE ip_hash = ? AND kind = 'fail'").bind(key)] : [])];
  return [200, { ...(await newSession(env, ok.fam, now, extra)), loginName: name }];
}

async function authPasswordRoute(env, body, now) {
  const name = normalizeName(body.name);
  const wrong = [401, { error: 'password', message: '手机号、用户名或密码不对' }];
  if (!name || typeof body.password !== 'string' || body.password.length > 64) return wrong;
  return guarded(env, name, now, wrong, async () => {
    const row = await env.DB.prepare('SELECT family_hash, pw FROM logins WHERE name = ?').bind(name).first();
    return row && (await checkPassword(body.password, row.pw)) ? { fam: row.family_hash, extra: [] } : null;
  });
}

// ───────── 找回码（忘记密码、手机又丢了） ─────────
// 12 个数字，只在拿的时候显示一次；云端只存打乱过的。用过还能再用，拿新的才作废
const codeDigits = (v) => (typeof v === 'string' ? v.normalize('NFKC').replace(/\D/g, '') : '');
const recoveryRow = (env, fam) => env.DB.prepare('SELECT code FROM recovery WHERE family_hash = ?').bind(fam).first().catch(() => null); // 还没有人拿过：表还没开

async function recoveryNewRoute(env, body, fam, now) {
  if (!(await env.DB.prepare('SELECT 1 FROM logins WHERE family_hash = ?').bind(fam).first())) return [400, { error: 'no_login', message: '先设定手机号和密码，才需要找回码' }];
  const code = [...crypto.getRandomValues(new Uint32Array(3))].map((n) => String(n % 10000).padStart(4, '0')).join(' ');
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS recovery (family_hash TEXT PRIMARY KEY, code TEXT NOT NULL, created_at INTEGER NOT NULL)').run();
  await env.DB.prepare('INSERT OR REPLACE INTO recovery (family_hash, code, created_at) VALUES (?, ?, ?)').bind(fam, await hashPassword(codeDigits(code), undefined, CODE_ITER), now).run();
  return [200, { code }];
}

async function authRecoverRoute(env, body, now) {
  const name = normalizeName(body.name), code = codeDigits(body.code);
  const wrong = [401, { error: 'recovery', message: '手机号（用户名）或找回码不对' }];
  if (!okPassword(body.password)) return [400, BAD_PW];
  if (!name || code.length !== 12) return wrong;
  return guarded(env, name, now, wrong, async () => {
    const fam = await env.DB.prepare('SELECT family_hash FROM logins WHERE name = ?').bind(name).first('family_hash');
    const row = fam && (await recoveryRow(env, fam));
    if (!row || !(await checkPassword(code, row.code))) return null;
    return { fam, extra: [env.DB.prepare('UPDATE logins SET pw = ?, updated_at = ? WHERE family_hash = ?').bind(await hashPassword(body.password), now, fam)] };
  });
}

// 已登录：给这本账设定（或改）用户名和密码。一本账只有一个用户名，设新的，旧的就不能用了
async function setLoginRoute(env, body, fam, now) {
  const name = normalizeName(body.name);
  if (!name) return [400, BAD_NAME];
  if (!okPassword(body.password)) return [400, BAD_PW];
  const owner = await env.DB.prepare('SELECT family_hash FROM logins WHERE name = ?').bind(name).first('family_hash');
  if (owner && owner !== fam) return [409, TAKEN];
  const pw = await hashPassword(body.password);
  try {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM logins WHERE family_hash = ? AND name <> ?').bind(fam, name),
      env.DB.prepare(`INSERT INTO logins (name, family_hash, pw, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
        ON CONFLICT (name) DO UPDATE SET pw = ?3, updated_at = ?4 WHERE logins.family_hash = ?2`).bind(name, fam, pw, now),
    ]);
  } catch {
    return [409, TAKEN];
  }
  return [200, { loginName: name }];
}

async function infoRoute(env, body, fam) {
  const name = await env.DB.prepare('SELECT name FROM logins WHERE family_hash = ?').bind(fam).first('name');
  return [200, { loginName: name || null, account: fam.slice(0, 16), v: API_VERSION, recovery: !!(await recoveryRow(env, fam)) }];
}

// 登出同一本账的其他所有手机（这部留着）
async function logoutOthersRoute(env, body, fam) {
  const me = await sha256('session:' + body.session);
  const others = `SELECT token_hash FROM sessions WHERE family_hash = ?1 AND token_hash <> ?2`;
  const res = await env.DB.batch([
    env.DB.prepare(`DELETE FROM push_subs WHERE session_hash IN (${others})`).bind(fam, me),
    env.DB.prepare(`DELETE FROM admins WHERE session_hash IN (${others})`).bind(fam, me),
    env.DB.prepare('DELETE FROM sessions WHERE family_hash = ?1 AND token_hash <> ?2').bind(fam, me),
  ]);
  return [200, { ok: true, count: res[2].meta.changes }];
}

async function logoutRoute(env, body) {
  const h = await sha256('session:' + body.session);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(h),
    env.DB.prepare('DELETE FROM push_subs WHERE session_hash = ?').bind(h), // 登出的手机不再收通知
    env.DB.prepare('DELETE FROM admins WHERE session_hash = ?').bind(h),
  ]);
  return [200, { ok: true }];
}

// ───────── 出问题记录 ─────────
async function noteProblem(env, fam, kind, ok, now) {
  if (ok) return env.DB.prepare('DELETE FROM problems WHERE family_hash = ? AND kind = ?').bind(fam, kind).run();
  return env.DB.prepare(`INSERT INTO problems (family_hash, kind, since, count, notified_at) VALUES (?, ?, ?, 1, NULL)
    ON CONFLICT (family_hash, kind) DO UPDATE SET count = count + 1`).bind(fam, kind, now).run();
}

// ───────── 手机通知（Web Push）─────────
// 只送到这些推送服务（防止被拿来连到别的地方）
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^([\w-]+\.)*push\.services\.mozilla\.com$/, /^([\w-]+\.)*notify\.windows\.com$/, /^([\w-]+\.)*push\.apple\.com$/];
export function pushEndpointOk(endpoint, env) {
  let u;
  try { u = new URL(endpoint); } catch { return false; }
  if (env.TEST_PUSH_ORIGIN && u.origin === env.TEST_PUSH_ORIGIN) return true; // 只给本机测试用；正式环境绝不设定
  return u.protocol === 'https:' && !u.port && PUSH_HOSTS.some((re) => re.test(u.hostname));
}
const b64urlBytes = (s) => b64urlToBytes(String(s));
const concat = (...arrs) => {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let i = 0;
  for (const a of arrs) { out.set(a, i); i += a.length; }
  return out;
};
const utf8 = (s) => new TextEncoder().encode(s);
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}

// RFC 8291 + RFC 8188（aes128gcm）：只有那台手机解得开
export async function encryptPush(payload, p256dh, auth) {
  const uaPublic = b64urlBytes(p256dh);
  const authSecret = b64urlBytes(auth);
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error('bad keys');
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(utf8('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(utf8(payload), new Uint8Array([2]))));
  return concat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([65]), asPublic, cipher); // 记录大小 4096
}

// VAPID：用我们的私钥签一张 12 小时有效的证明，推送服务才肯送
export async function vapidHeader(endpoint, env, now = Date.now()) {
  const jwk = JSON.parse(env.VAPID_PRIVATE_JWK);
  const key = await crypto.subtle.importKey('jwk', { ...jwk, key_ops: ['sign'] }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const enc = (o) => b64url(utf8(JSON.stringify(o)));
  const unsigned = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT });
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(unsigned)));
  return `vapid t=${unsigned}.${b64url(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

// 发一个通知；回传 true 成功 / 'gone' 这台手机已经不收了 / false 暂时失败
export async function sendPush(env, sub, msg, ttl = 3600) {
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC_KEY || !pushEndpointOk(sub.endpoint, env)) return false;
  const body = await encryptPush(JSON.stringify(msg), sub.p256dh, sub.auth);
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidHeader(sub.endpoint, env), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(ttl), Urgency: 'normal' },
    body,
  });
  if (res.status === 404 || res.status === 410) return 'gone';
  return res.ok;
}

const PREF_KEYS = ['rest', 'month', 'problems', 'feedback'];
function cleanPrefs(p) {
  const out = {};
  for (const k of PREF_KEYS) out[k] = p && p[k] ? 1 : 0;
  return out;
}
function cleanSub(b) {
  const s = b && b.subscription;
  if (!s || typeof s.endpoint !== 'string' || s.endpoint.length > 1000 || !s.keys) return null;
  const { p256dh, auth } = s.keys;
  if (typeof p256dh !== 'string' || !/^[\w-]{80,100}$/.test(p256dh) || typeof auth !== 'string' || !/^[\w-]{16,32}$/.test(auth)) return null;
  return { endpoint: s.endpoint, p256dh, auth };
}

async function pushSubscribeRoute(env, body, fam, now) {
  const sub = cleanSub(body);
  if (!sub || !pushEndpointOk(sub.endpoint, env)) return [400, { error: 'bad_request' }];
  const prefs = JSON.stringify(cleanPrefs(body.prefs));
  const eh = await sha256('push:' + sub.endpoint);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO push_subs (endpoint_hash, family_hash, session_hash, endpoint, p256dh, auth, prefs, created_at, updated_at, fails)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 0)
      ON CONFLICT (endpoint_hash) DO UPDATE SET family_hash = ?2, session_hash = ?3, p256dh = ?5, auth = ?6, prefs = ?7, updated_at = ?8, fails = 0`)
      .bind(eh, fam, await sha256('session:' + body.session), sub.endpoint, sub.p256dh, sub.auth, prefs, now),
    // 一本账最多 MAX_SUBS 台，旧的先拿掉
    env.DB.prepare(`DELETE FROM push_subs WHERE family_hash = ?1 AND endpoint_hash NOT IN
      (SELECT endpoint_hash FROM push_subs WHERE family_hash = ?1 ORDER BY updated_at DESC LIMIT ${MAX_SUBS})`).bind(fam),
  ]);
  return [200, { ok: true }];
}

async function pushUnsubscribeRoute(env, body, fam) {
  if (typeof body.endpoint !== 'string') return [400, { error: 'bad_request' }];
  await env.DB.prepare('DELETE FROM push_subs WHERE endpoint_hash = ? AND family_hash = ?').bind(await sha256('push:' + body.endpoint), fam).run();
  return [200, { ok: true }];
}

async function pushTestRoute(env, body, fam) {
  if (typeof body.endpoint !== 'string') return [400, { error: 'bad_request' }];
  const sub = await env.DB.prepare('SELECT endpoint, p256dh, auth FROM push_subs WHERE endpoint_hash = ? AND family_hash = ?')
    .bind(await sha256('push:' + body.endpoint), fam).first();
  if (!sub) return [404, { error: 'no_sub', message: '这台手机还没开通知' }];
  let r;
  try { r = await sendPush(env, sub, { title: '算鱼账 测试通知', body: '收到这个，通知就设定好了。', tag: 'test' }, 600); } catch { r = false; }
  return r === true ? [200, { ok: true }] : [502, { error: 'push_failed', message: '通知发不出去，请再试一次' }];
}

// ───────── 意见箱 ─────────
const FEEDBACK_TAGS = ['字太小', '看不懂', '算错钱', '拍照认不出', '太慢', '按错了', '其他'];
const FB_ID = /^[\w-]{8,64}$/;
// 意见附的照片、视频：存在 D1，一个文件切成很多块（每块 base64 约 1.6MB：D1 一行最多 2MB，请求最多 4MB）
// 存 base64 文字、不解码：免费版每次请求的 CPU 时间很少
const FB_PART = 1_200_000;  // 每块原本几个字节（跟 sync.js 的一样）
const FB_MAX_PARTS = 45;           // 一个文件最多约 54MB
const FB_MAX_FILES = 3;
const FB_PARTS_PER_DAY = 300;      // 每本账每天最多传几块（约 360MB）
const FB_MIMES = ['image/jpeg', 'video/mp4', 'video/quicktime', 'video/webm'];
// 是不是 base64。用「有没有别的字」来找：照片很大，从头对到尾的写法要多花十倍时间
const isB64 = (s) => typeof s === 'string' && s.length > 0 && !/[^A-Za-z0-9+/=]/.test(s);

export function cleanFiles(list) {
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > FB_MAX_FILES) return null;
  const out = [];
  for (const f of list) {
    if (!f || !FB_ID.test(f.id ?? '') || !FB_MIMES.includes(f.mime) || !Number.isInteger(f.parts) || f.parts < 1 || f.parts > FB_MAX_PARTS
      || !Number.isInteger(f.bytes) || f.bytes <= FB_PART * (f.parts - 1) || f.bytes > FB_PART * f.parts) return null;
    out.push({ id: f.id, mime: f.mime, parts: f.parts, bytes: f.bytes });
  }
  return new Set(out.map((f) => f.id)).size === out.length ? out : null;
}

export function cleanFeedback(b) {
  if (!b || !FB_ID.test(b.id ?? '')) return null;
  const text = typeof b.text === 'string' ? b.text.trim().slice(0, 1000) : '';
  const tags = Array.isArray(b.tags) ? [...new Set(b.tags.filter((t) => FEEDBACK_TAGS.includes(t)))] : [];
  const files = cleanFiles(b.files);
  if (!files || (!text && !tags.length && !files.length)) return null;
  const c = b.context && typeof b.context === 'object' ? b.context : {};
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
  const context = { version: str(c.version, 20), page: str(c.page, 30), device: str(c.device, 200), from: str(c.from, 40), writtenAt: Number.isSafeInteger(c.writtenAt) ? c.writtenAt : null };
  if (files.length) context.files = files;
  return { id: b.id, text, tags, context };
}

async function feedbackPartRoute(env, body, fam, now) {
  const { fbId, fileId, part, data } = body;
  if (!FB_ID.test(fbId ?? '') || !FB_ID.test(fileId ?? '') || !Number.isInteger(part) || part < 0 || part >= FB_MAX_PARTS
    || !isB64(data) || data.length > Math.ceil(FB_PART / 3) * 4) return [400, { error: 'bad_request' }];
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM feedback_files WHERE family_hash = ? AND created_at > ?').bind(fam, now - 86400000).first('n');
  if (n >= FB_PARTS_PER_DAY) return [429, { error: 'too_many', message: '今天传的照片、视频太多了，明天再试' }];
  await env.DB.prepare(`INSERT INTO feedback_files (family_hash, file_id, part, feedback_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (family_hash, file_id, part) DO UPDATE SET data = excluded.data, feedback_id = excluded.feedback_id`).bind(fam, fileId, part, fbId, data, now).run();
  return [200, { ok: true }];
}

async function feedbackPartGetRoute(env, body, fam) {
  const { fileId, part } = body;
  if (!FB_ID.test(fileId ?? '') || !Number.isInteger(part) || part < 0 || part >= FB_MAX_PARTS) return [400, { error: 'bad_request' }];
  const admin = (await isAdmin(env, body)) ? 1 : 0;
  const row = await env.DB.prepare('SELECT data FROM feedback_files WHERE file_id = ?1 AND part = ?2 AND (family_hash = ?3 OR ?4 = 1) LIMIT 1')
    .bind(fileId, part, fam, admin).first();
  return row ? [200, { data: row.data }] : [404, { error: 'not_found' }];
}

async function feedbackSendRoute(env, body, fam, now) {
  const fb = cleanFeedback(body);
  if (!fb) return [400, { error: 'bad_request' }];
  if (fb.context.files) { // 照片、视频每一块都要先传上来
    const got = (await env.DB.prepare('SELECT file_id, COUNT(*) AS n FROM feedback_files WHERE family_hash = ? AND feedback_id = ? GROUP BY file_id')
      .bind(fam, fb.id).all()).results;
    if (!fb.context.files.every((f) => got.some((g) => g.file_id === f.id && g.n === f.parts))) return [409, { error: 'files_missing' }];
  }
  const res = await env.DB.prepare(`INSERT OR IGNORE INTO feedback (id, family_hash, created_at, text, tags, context, done, done_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, NULL)`).bind(fb.id, fam, now, fb.text, JSON.stringify(fb.tags), JSON.stringify(fb.context)).run();
  if (res.meta.changes === 1) {
    // 通知这本账的其他手机（写意见的这台不用）
    const me = await sha256('session:' + body.session);
    const subs = (await env.DB.prepare(`SELECT DISTINCT endpoint_hash, endpoint, p256dh, auth FROM push_subs
      WHERE session_hash <> ?2 AND json_extract(prefs, '$.feedback') = 1
        AND (family_hash = ?1 OR session_hash IN (SELECT session_hash FROM admins)) LIMIT 20`).bind(fam, me).all()).results;
    const nf = fb.context.files?.length;
    const line = [fb.tags.join('、'), fb.text].filter(Boolean).join('：') + (nf ? `（附 ${nf} 个照片/视频）` : '');
    const title = fb.context.from ? `${fb.context.from} 写了意见` : '有新的意见';
    for (const sub of subs) {
      let r;
      try { r = await sendPush(env, sub, { title, body: line.slice(0, 120), tag: 'feedback-' + fb.id, url: './#/feedback' }, 7 * 86400); } catch { r = false; }
      if (r === 'gone') await env.DB.prepare('DELETE FROM push_subs WHERE endpoint_hash = ?').bind(sub.endpoint_hash).run();
    }
  }
  return [200, { ok: true }];
}

async function feedbackListRoute(env, body, fam) {
  const rows = (await env.DB.prepare('SELECT id, created_at, text, tags, context, done, done_at FROM feedback WHERE family_hash = ? ORDER BY created_at DESC LIMIT 100')
    .bind(fam).all()).results;
  return [200, { items: rows.map((r) => ({ id: r.id, createdAt: r.created_at, text: r.text, tags: JSON.parse(r.tags), context: JSON.parse(r.context), done: r.done, doneAt: r.done_at })) }];
}

async function feedbackDoneRoute(env, body, fam, now) {
  if (!FB_ID.test(body.id ?? '')) return [400, { error: 'bad_request' }];
  const done = body.done ? 1 : 0;
  const res = await env.DB.prepare('UPDATE feedback SET done = ?, done_at = ? WHERE id = ? AND family_hash = ?').bind(done, done ? now : null, body.id, fam).run();
  return res.meta.changes ? [200, { ok: true }] : [404, { error: 'not_found' }];
}

// ───────── 管理员 ─────────
// 口令放在 wrangler secret ADMIN_PASSWORD（自己在电脑上打，代码和资料库里都没有）
// 口令对了，这台手机的登录凭证记进 admins 表；登出就不再是管理员
const isAdmin = async (env, body) => !!(await env.DB.prepare('SELECT 1 FROM admins WHERE session_hash = ?').bind(await sha256('session:' + body.session)).first());
async function sameSecret(a, b) { // 先做哈希再逐字比，花的时间不看对了几个字
  const [x, y] = await Promise.all([sha256('admin:' + a), sha256('admin:' + b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}

async function adminLoginRoute(env, body, fam, now) {
  if (!env.ADMIN_PASSWORD) return [503, { error: 'no_admin', message: '还没设定管理员口令（要先在电脑上设定）' }];
  const key = await sha256('name:@admin');
  const f = await env.DB.prepare("SELECT window_start, count FROM rate_limit WHERE ip_hash = ? AND kind = 'fail'").bind(key).first();
  if (f && f.count >= NAME_FAIL_LIMIT && now - f.window_start < BLOCK_MS) return [429, { error: 'blocked', message: '口令错太多次，请 15 分钟后再试' }];
  const ok = typeof body.password === 'string' && body.password.length <= 128 && (await sameSecret(body.password, env.ADMIN_PASSWORD));
  if (!ok) {
    await env.DB.prepare(`INSERT INTO rate_limit (ip_hash, kind, window_start, count) VALUES (?1, 'fail', ?2, 1)
      ON CONFLICT (ip_hash, kind) DO UPDATE SET count = CASE WHEN ?2 - window_start > ?3 THEN 1 ELSE count + 1 END, window_start = ?2`)
      .bind(key, now, BLOCK_MS).run();
    return [401, { error: 'password', message: '管理员口令不对' }];
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_limit WHERE ip_hash = ? AND kind = 'fail'").bind(key),
    env.DB.prepare('INSERT OR REPLACE INTO admins (session_hash, created_at) VALUES (?, ?)').bind(await sha256('session:' + body.session), now),
  ]);
  return [200, { admin: true }];
}

async function adminLogoutRoute(env, body) {
  await env.DB.prepare('DELETE FROM admins WHERE session_hash = ?').bind(await sha256('session:' + body.session)).run();
  return [200, { admin: false }];
}

const NOT_ADMIN = [403, { error: 'not_admin', message: '这台手机不是管理员' }];

async function adminFeedbackListRoute(env, body) {
  if (!(await isAdmin(env, body))) return NOT_ADMIN;
  const rows = (await env.DB.prepare(`SELECT f.id, f.family_hash, f.created_at, f.text, f.tags, f.context, f.done, f.done_at,
      (SELECT name FROM logins WHERE logins.family_hash = f.family_hash) AS login_name
    FROM feedback f ORDER BY f.created_at DESC LIMIT 200`).all()).results;
  return [200, {
    items: rows.map((r) => {
      const context = JSON.parse(r.context);
      return {
        id: r.id, createdAt: r.created_at, text: r.text, tags: JSON.parse(r.tags), context, done: r.done, doneAt: r.done_at,
        account: r.family_hash.slice(0, 16), from: context.from || r.login_name || '帐号 ' + r.family_hash.slice(0, 4),
      };
    }),
  }];
}

async function adminFeedbackDoneRoute(env, body, fam, now) {
  if (!(await isAdmin(env, body))) return NOT_ADMIN;
  if (!FB_ID.test(body.id ?? '')) return [400, { error: 'bad_request' }];
  const done = body.done ? 1 : 0;
  const res = await env.DB.prepare('UPDATE feedback SET done = ?, done_at = ? WHERE id = ?').bind(done, done ? now : null, body.id).run();
  return res.meta.changes ? [200, { ok: true }] : [404, { error: 'not_found' }];
}

// ───────── 定时：晚上 9 点提醒休息、每月 1 号提醒结账、出问题通知 ─────────
export async function runCron(env, now) {
  const my = new Date(now + 8 * 3600000); // 当成 UTC 来看就是马来西亚时间
  const hourMY = Number(env.TEST_CRON_HOUR ?? my.getUTCHours()); // TEST_CRON_HOUR 只给本机测试用
  const jobs = [];
  const toAll = async (pref, msg, ttl) => {
    const subs = (await env.DB.prepare('SELECT endpoint_hash, endpoint, p256dh, auth FROM push_subs WHERE json_extract(prefs, ?) = 1').bind('$.' + pref).all()).results;
    for (const s of subs) jobs.push([s, msg, ttl]);
  };
  if (hourMY === 21) await toAll('rest', { title: '很晚了，该休息了', body: '今天辛苦了！资料都存好了，明天再算也可以。', tag: 'rest', url: './#/home' }, 3 * 3600);
  if (hourMY === 9 && my.getUTCDate() === 1) await toAll('month', { title: '上个月可以结账了', body: '点这里看看哪几艘船还没结清。', tag: 'month', url: './#/monthly' }, 12 * 3600);
  const probs = (await env.DB.prepare(`SELECT family_hash, kind FROM problems
    WHERE count >= 3 AND since <= ?1 AND (notified_at IS NULL OR notified_at <= ?2)`).bind(now - 3600000, now - 86400000).all()).results;
  for (const p of probs) {
    const [title, text] = PROBLEM_TEXT[p.kind] || ['算鱼账出问题了', '请打开算鱼账看看。'];
    const subs = (await env.DB.prepare("SELECT endpoint_hash, endpoint, p256dh, auth FROM push_subs WHERE family_hash = ? AND json_extract(prefs, '$.problems') = 1")
      .bind(p.family_hash).all()).results;
    for (const s of subs) jobs.push([s, { title, body: text, tag: 'problem-' + p.kind, url: './#/settings' }, 24 * 3600]);
    await env.DB.prepare('UPDATE problems SET notified_at = ? WHERE family_hash = ? AND kind = ?').bind(now, p.family_hash, p.kind).run();
  }
  let sent = 0;
  for (const [s, msg, ttl] of jobs.slice(0, MAX_PUSH_PER_RUN)) {
    let r;
    try { r = await sendPush(env, s, msg, ttl); } catch { r = false; }
    if (r === true) { sent++; continue; }
    // 手机已经不收（卸载、关掉通知）或连续失败 10 次：拿掉
    await env.DB.prepare(r === 'gone' ? 'DELETE FROM push_subs WHERE endpoint_hash = ?'
      : 'UPDATE push_subs SET fails = fails + 1 WHERE endpoint_hash = ?').bind(s.endpoint_hash).run();
  }
  const oldDay = new Date(now + 8 * 3600000 - 7 * 86400000).toISOString().slice(0, 10);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM push_subs WHERE fails >= 10'),
    env.DB.prepare('DELETE FROM feedback_files WHERE created_at < ? AND feedback_id NOT IN (SELECT id FROM feedback)').bind(now - 86400000),
    env.DB.prepare("DELETE FROM rate_limit WHERE (kind = 'req' AND window_start < ?) OR (kind = 'fail' AND window_start < ?)").bind(Math.floor(now / 60000) - 5, now - BLOCK_MS),
    env.DB.prepare('DELETE FROM ocr_usage WHERE day < ?').bind(oldDay),
    env.DB.prepare('DELETE FROM sessions WHERE created_at < ?').bind(now - SESSION_IDLE_MS), // 太久没用的登录
  ]);
  return { sent, jobs: jobs.length };
}

const LOGIN_ROUTES = [authGoogleRoute, authRegisterRoute, authPasswordRoute, authRecoverRoute];
const ROUTES = {
  '/auth/google': authGoogleRoute,
  '/auth/register': authRegisterRoute,
  '/auth/password': authPasswordRoute,
  '/auth/recover': authRecoverRoute,
  '/auth/recovery/new': recoveryNewRoute,
  '/auth/set-login': setLoginRoute,
  '/auth/info': infoRoute,
  '/auth/logout': logoutRoute,
  '/auth/logout-others': logoutOthersRoute,
  '/push/subscribe': pushSubscribeRoute,
  '/push/unsubscribe': pushUnsubscribeRoute,
  '/push/test': pushTestRoute,
  '/feedback/send': feedbackSendRoute,
  '/feedback/list': feedbackListRoute,
  '/feedback/done': feedbackDoneRoute,
  '/feedback/part': feedbackPartRoute,
  '/feedback/part/get': feedbackPartGetRoute,
  '/admin/login': adminLoginRoute,
  '/admin/logout': adminLogoutRoute,
  '/admin/feedback/list': adminFeedbackListRoute,
  '/admin/feedback/done': adminFeedbackDoneRoute,
  '/ocr': ocrRoute,
  '/sync/pull': pullRoute,
  '/sync/push': pushRoute,
  '/photo/put': photoPutRoute,
  '/photo/get': photoGetRoute,
  '/weather': weatherRoute,
};

// ───────── 天气（只给背景画面用） ─────────
// 位置：手机给了定位（已经四舍五入到约 10 公里）就用；没有就用 Cloudflare 按网络大概猜的位置；再没有就用马六甲
// 问 Open-Meteo（免费、不用 key）；同一个格子 15 分钟内只问一次（Cloudflare 帮忙缓存）；位置不存进资料库
export function weatherPlace(body, cf) {
  const ok = (a, b) => typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180;
  const r = (v) => Math.round(v * 10) / 10;
  // 手机定位留到约 1 公里给雷达用（雷达只拿到整张格子图，不知道准确位置）；给天气网站时再四舍五入
  if (ok(body?.lat, body?.lon)) return { lat: Math.round(body.lat * 100) / 100, lon: Math.round(body.lon * 100) / 100, src: 'gps' };
  const lat = Number(cf?.latitude), lon = Number(cf?.longitude);
  if (cf?.latitude != null && ok(lat, lon)) return { lat: r(lat), lon: r(lon), src: 'ip' };
  return { lat: 2.2, lon: 102.2, src: 'default' };
}

const skyCode = (cloud) => (cloud == null ? 3 : cloud < 30 ? 1 : cloud < 70 ? 2 : 3);

export function cleanWeather(d) {
  const c = d?.current;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const hm = (v) => (typeof v === 'string' && /T\d\d:\d\d/.test(v) ? v.slice(11, 16) : null);
  if (!Number.isInteger(c?.weather_code)) return null;
  // current 的雨量只是这一格（通常 15 分钟）的，要换成「每小时」才对得上画面的标准
  const perHour = (v, sec) => (num(v) == null ? null : (v * 3600) / (num(sec) || 900));
  let code = c.weather_code;
  let rain = perHour(c.precipitation, c.interval);
  // 天气模型常慢半拍：过去一小时打过雷就当还在打雷；雨量取最近半小时最大的
  const m = d?.minutely_15;
  const past = Array.isArray(m?.time) ? m.time.map((t, i) => ({ t, code: m.weather_code?.[i], rain: perHour(m.precipitation?.[i], 900) })).filter((p) => typeof p.t === 'string' && p.t <= String(c.time)) : [];
  if (code < 95 && past.some((p) => Number.isInteger(p.code) && p.code >= 95)) code = 95;
  for (const p of past.slice(-2)) if (p.rain != null && (rain == null || p.rain > rain)) rain = p.rain;
  if (rain != null) rain = Math.round(rain * 10) / 10;
  // 高空薄云在热带几乎不挡太阳，不能全算阴天：有分层云量时以低、中云为主（高云只算 15%）
  const low = num(c.cloud_cover_low), mid = num(c.cloud_cover_mid), high = num(c.cloud_cover_high);
  const cloud = low != null && mid != null ? Math.min(100, Math.round(Math.max(low, mid) + (high ?? 0) * 0.15)) : num(c.cloud_cover);
  // 白天看太阳有几成照到地面：模型的日照 ÷ 晴天该有的日照（大气层顶的八成；太阳越低，穿过的空气越厚，就越少）。热带的云量常常算太多，有太阳也说阴天
  // 跟向日葵卫星对过 12 个地方、8,500 个小时：晴和阴讲反的从 9.4% 降到 2.8%，早上和傍晚也一样。晚上就还是看云量
  const lit = num(c.shortwave_radiation), top = num(c.terrestrial_radiation), sun = lit != null && top >= 60 ? lit / (top * 0.8 * Math.exp(-80 / top)) : null;
  const sky = sun == null ? skyCode(cloud) : sun >= 0.8 ? 1 : sun >= 0.46 ? 2 : 3;
  if ((sun != null || (low != null && mid != null)) && (code <= 3 || (code >= 51 && code < 95 && rain != null && rain < 0.5))) code = sky;
  return { code, sky, temp: num(c.temperature_2m), rain, cloud, sunrise: hm(d?.daily?.sunrise?.[0]), sunset: hm(d?.daily?.sunset?.[0]) };
}

async function weatherRoute(env, body, fam, now, request) {
  const p = weatherPlace(body, request?.cf);
  const r1 = (v) => Math.round(v * 10) / 10; // 天气网站只给约 10 公里的位置
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${r1(p.lat)}&longitude=${r1(p.lon)}&current=weather_code,temperature_2m,precipitation,cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high,shortwave_radiation,terrestrial_radiation&minutely_15=weather_code,precipitation&past_minutely_15=4&forecast_minutely_15=1&daily=sunrise,sunset&timezone=auto&forecast_days=1`;
  const model = (async () => {
    try {
      const res = await fetch(url, { cf: { cacheTtl: 900, cacheEverything: true } });
      return res.ok ? cleanWeather(await res.json()) : null;
    } catch { return null; } // 拿不到就算了
  })();
  const [w, r] = await Promise.all([model, radarAt(p.lat, p.lon, now)]);
  if (!w) return [502, { error: 'weather' }];
  return [200, { ...withRadar(w, r), src: p.src }];
}

// ───────── 雨量雷达（RainViewer：个人用免费、不用 key，要在 App 里注明来源） ─────────
// 天气模型常常跟不上真的雨（外面暴雨，模型还说毛毛雨）；雷达是现在真的看到的雨，每 10 分钟一张
// 免费版只给「Universal Blue」配色的格子图，按颜色反查 dBZ（雷达回波强度）；第 i 个颜色 = 15 + i dBZ
const RADAR_COLORS = ('88ddee 6cd1eb 51c5e8 36bae5 1baee2 00a3e0 009ad5 0091ca 0088bf 007fb4 0077aa 0070a3 00699c 006295 005b8e 005588 005180 004e78 004a70 004768 '
  + 'ffee00 ffe000 ffd200 ffc500 ffb700 ffaa00 ff9f00 ff9500 ff8b00 ff8100 ff4400 f23600 e62800 d91b00 cd0d00 c10000 a80000 8f0000 760000 5d0000 '
  + 'ffaaff ff9fff ff95ff ff8bff ff81ff ff77ff ff6cff ff62ff ff58ff ff4eff ffffff').split(' ').map((s) => parseInt(s, 16));

export function colorToDbz(r, g, b, a) {
  if (a < 255) return 0; // 半透明的是 15 dBZ 以下，等于没下
  let best = 0, bestD = Infinity;
  RADAR_COLORS.forEach((n, i) => {
    const d = (r - (n >> 16)) ** 2 + (g - ((n >> 8) & 255)) ** 2 + (b - (n & 255)) ** 2;
    if (d < bestD) { bestD = d; best = 15 + i; }
  });
  return best;
}

// dBZ → 每小时几毫米；马来西亚是热带对流雨，用热带公式（Rosenfeld：Z = 250·R^1.2），一般公式会把暴雨算成普通雨
export function dbzToRain(dbz) {
  return dbz < 15 ? 0 : Math.round(((10 ** (dbz / 10)) / 250) ** (1 / 1.2) * 10) / 10;
}

// 只解 8 位 RGBA、不交错的 PNG（RainViewer 的格子图就是这种），别的格式回 null
export async function pngPixels(buf) {
  const u8 = new Uint8Array(buf), v = new DataView(buf);
  let p = 8, w = 0, h = 0;
  const idat = [];
  while (p + 8 <= u8.length) {
    const len = v.getUint32(p), type = String.fromCharCode(...u8.subarray(p + 4, p + 8));
    if (type === 'IHDR') {
      w = v.getUint32(p + 8); h = v.getUint32(p + 12);
      if (u8[p + 16] !== 8 || u8[p + 17] !== 6 || u8[p + 20] !== 0 || w > 512 || h > 512) return null;
    } else if (type === 'IDAT') idat.push(u8.subarray(p + 8, p + 8 + len));
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (!w || !idat.length) return null;
  const raw = new Uint8Array(await new Response(new Blob(idat).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  const stride = w * 4, px = new Uint8Array(stride * h);
  if (raw.length < (stride + 1) * h) return null;
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? px[row + x - 4] : 0, b = y ? px[row - stride + x] : 0, c = x >= 4 && y ? px[row - stride + x - 4] : 0;
      let val = raw[src + x];
      if (f === 1) val += a;
      else if (f === 2) val += b;
      else if (f === 3) val += (a + b) >> 1;
      else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); val += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[row + x] = val;
    }
  }
  return { w, h, px };
}

// 那个点附近 ±2 格（约 2.5 公里；位置本来就只到 0.1 度）里最强的回波
export function radarDbz(img, x0, y0) {
  let dbz = 0;
  for (let y = Math.max(0, y0 - 2); y <= Math.min(img.h - 1, y0 + 2); y++) {
    for (let x = Math.max(0, x0 - 2); x <= Math.min(img.w - 1, x0 + 2); x++) {
      const i = (y * img.w + x) * 4;
      dbz = Math.max(dbz, colorToDbz(img.px[i], img.px[i + 1], img.px[i + 2], img.px[i + 3]));
    }
  }
  return dbz;
}

// shortcut: 没有雷达覆盖的地方也会当成「没下雨」；马来西亚有覆盖，要给外国用再查 RainViewer 的覆盖范围
async function radarAt(lat, lon, now) {
  try {
    const maps = await (await fetch('https://api.rainviewer.com/public/weather-maps.json', { cf: { cacheTtl: 120, cacheEverything: true } })).json();
    const last = maps?.radar?.past?.at(-1);
    if (!last?.path || now / 1000 - last.time > 30 * 60) return null; // 雷达图太旧就不用
    const z = 7, n = 2 ** z; // 免费版最多放大到 7（一格约 1.2 公里）
    const xf = ((lon + 180) / 360) * n, yf = ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n;
    const tx = Math.floor(xf), ty = Math.floor(yf);
    const res = await fetch(`${maps.host}${last.path}/256/${z}/${tx}/${ty}/2/0_0.png`, { cf: { cacheTtl: 600, cacheEverything: true } });
    if (!res.ok) return null;
    const img = await pngPixels(await res.arrayBuffer());
    if (!img) return null;
    const dbz = radarDbz(img, Math.floor((xf - tx) * img.w), Math.floor((yf - ty) * img.h));
    return { dbz, rain: dbzToRain(dbz) };
  } catch { return null; }
}

// 有雷达：雨量照雷达；很强的回波当打雷；雷达确认没下雨时看 sky 是晴是阴（不硬塞阴天）
export function withRadar(w, r) {
  if (!w || !r) return w;
  let code = w.code;
  if (r.dbz >= 50) code = 95;
  else if ((code >= 95 && r.dbz < 35) || (code >= 51 && r.rain < 0.5)) code = w.sky ?? 3;
  return { ...w, code, rain: r.rain };
}

// ───────── 识别 ─────────
async function ocrRoute(env, body, fam, now) {
  const input = checkInput(body);
  if (!input) return [400, { error: 'bad_request' }];
  if (!env.GEMINI_API_KEY) return [500, { error: 'not_configured' }];
  const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10); // 马来西亚时间的日期
  const used = await env.DB.prepare(`INSERT INTO ocr_usage (family_hash, day, count) VALUES (?1, ?2, ?3)
    ON CONFLICT (family_hash, day) DO UPDATE SET count = count + ?3 RETURNING count`).bind(fam, day, input.images.length).first('count');
  if (used > OCR_PER_DAY) return [429, { error: 'quota', message: `今天的拍照识别次数用完了（每天 ${OCR_PER_DAY} 张），请先用手动输入，明天再拍` }];
  try {
    const { reads, busy } = await readSlips(env, input);
    if (!input.many) return [200, reads[0].slips[0]]; // 旧版手机：一张照片、一次读的结果
    return [200, { busy, slips: input.images.map((_, i) => ({ reads: reads.filter((r) => r.slips[i]).map((r) => ({ by: r.by, strong: r.strong, ...r.slips[i] })) })) }];
  } catch (e) {
    // Google 免费版每个模型每天有次数（马来西亚下午 3、4 点重新算）；全部用完要讲清楚，不要只说认不出
    if (e.quota) return [429, { error: 'google_quota', message: `今天的拍照识别次数用完了，请先手动输入。${new Date(now + 8 * 3600000).getUTCHours() < 16 ? '今天' : '明天'}下午 4 点左右会恢复。` }];
    return e.busy ? [503, { error: 'busy' }] : [502, { error: 'ocr_failed' }]; // busy：手机等一下再送来
  }
}

// ───────── 同步：拉 ─────────
// 每张表各拿 PAGE 笔再合起来按 seq 排，取前 PAGE 笔 —— 这样不会漏掉任何一笔
async function pullRoute(env, body, fam) {
  const since = Number.isSafeInteger(body.since) && body.since >= 0 ? body.since : 0;
  const parts = await env.DB.batch(TABLES.map((t) => env.DB.prepare(
    `SELECT id, data, seq, server_updated_at, deleted${t === 'photos' ? ', drive_file_id' : ''} FROM ${t} WHERE family_hash = ? AND seq > ? ORDER BY seq LIMIT ?`,
  ).bind(fam, since, PAGE)));
  const all = [];
  parts.forEach((p, i) => p.results.forEach((r) => all.push({
    tbl: TABLES[i], id: r.id, seq: r.seq, serverUpdatedAt: r.server_updated_at, deleted: r.deleted,
    data: JSON.parse(r.data), ...(TABLES[i] === 'photos' ? { cloudFileId: r.drive_file_id ?? null } : {}),
  })));
  all.sort((a, b) => a.seq - b.seq);
  const rows = all.slice(0, PAGE);
  const more = all.length > PAGE || parts.some((p) => p.results.length === PAGE);
  return [200, { rows, cursor: rows.length ? rows[rows.length - 1].seq : since, more }];
}

// ───────── 同步：推 ─────────
// 每张表要额外存的栏位（从资料里取出来）
const EXTRA = {
  boats: () => [],
  items: (d) => [['boat_id', String(d.boatId ?? '')]],
  receipts: (d) => [['boat_id', String(d.boatId ?? '')], ['date', String(d.date ?? '')]],
  photos: (d) => [['receipt_id', d.receiptId ?? null], ['bytes', Number(d.bytes) || 0], ['mime', String(d.mime ?? '')]],
};

export function checkChanges(changes) {
  if (!Array.isArray(changes) || !changes.length || changes.length > MAX_CHANGES) return false;
  return changes.every((c) => c && TABLES.includes(c.tbl) && typeof c.id === 'string' && c.id.length > 0 && c.id.length <= 64
    && (c.baseSeq === null || Number.isSafeInteger(c.baseSeq)) && (c.deleted === 0 || c.deleted === 1)
    && c.data && typeof c.data === 'object' && !Array.isArray(c.data) && JSON.stringify(c.data).length <= 50000);
}

// 版本比对写在 SQL 里：只有云端现在的 seq 等于手机记得的 baseSeq 才写（新资料 baseSeq 是 null，云端已有就不写）
// 拿版本号和写入放在同一个批次（同一个交易）里，拉的人不会看到「版本号先跳、资料后到」而漏资料
async function pushRoute(env, body, fam, now) {
  const changes = body.changes;
  if (!checkChanges(changes)) return [400, { error: 'bad_request' }];
  const db = env.DB;
  const n = changes.length;
  const stmts = [db.prepare('UPDATE families SET seq = seq + ? WHERE family_hash = ?').bind(n, fam)];
  changes.forEach((c, k) => {
    const extra = EXTRA[c.tbl](c.data);
    const cols = ['family_hash', 'id', ...extra.map((e) => e[0]), 'data', 'seq', 'server_updated_at', 'deleted'];
    const vals = ['?', '?', ...extra.map(() => '?'), '?', '(SELECT seq FROM families WHERE family_hash = ?) - ? + ?', '?', '?'];
    const sets = [...extra.map((e) => e[0]), 'data', 'seq', 'server_updated_at', 'deleted'].map((col) => `${col} = excluded.${col}`);
    stmts.push(db.prepare(`INSERT INTO ${c.tbl} (${cols.join(', ')}) VALUES (${vals.join(', ')})
      ON CONFLICT (family_hash, id) DO UPDATE SET ${sets.join(', ')} WHERE ${c.tbl}.seq IS ?`)
      .bind(fam, c.id, ...extra.map((e) => e[1]), JSON.stringify(c.data), fam, n, k + 1, now, c.deleted, c.baseSeq));
  });
  stmts.push(db.prepare('SELECT seq FROM families WHERE family_hash = ?').bind(fam));
  const res = await db.batch(stmts);
  const top = res[res.length - 1].results[0].seq;
  const results = [];
  const lost = [];
  changes.forEach((c, k) => {
    if (res[k + 1].meta.changes === 1) results.push({ tbl: c.tbl, id: c.id, ok: true, seq: top - n + k + 1, serverUpdatedAt: now });
    else { results.push({ tbl: c.tbl, id: c.id, ok: false }); lost.push(c); }
  });
  // 被挤掉的：把云端现在的版本一起回传，手机改用云端版本，自己那份另存
  for (const t of TABLES) {
    const ids = lost.filter((c) => c.tbl === t).map((c) => c.id);
    if (!ids.length) continue;
    const rows = await db.prepare(`SELECT id, data, seq, server_updated_at, deleted${t === 'photos' ? ', drive_file_id' : ''} FROM ${t}
      WHERE family_hash = ? AND id IN (${ids.map(() => '?').join(', ')})`).bind(fam, ...ids).all();
    for (const r of rows.results) {
      const x = results.find((y) => y.tbl === t && y.id === r.id);
      x.server = { tbl: t, id: r.id, seq: r.seq, serverUpdatedAt: r.server_updated_at, deleted: r.deleted, data: JSON.parse(r.data), ...(t === 'photos' ? { cloudFileId: r.drive_file_id ?? null } : {}) };
    }
  }
  return [200, { results }];
}

// ───────── 照片 ↔ Google Drive ─────────
const isId = (s) => typeof s === 'string' && /^[\w-]{1,64}$/.test(s);

async function bridge(env, payload) {
  if (!env.BRIDGE_URL || !env.BRIDGE_SECRET) throw new Error('bridge not configured');
  const res = await fetch(env.BRIDGE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // Apps Script 读不到请求头，密钥放 body
    body: JSON.stringify({ secret: env.BRIDGE_SECRET, ...payload }),
    redirect: 'follow',
  });
  const out = await res.json();
  if (!out || out.ok !== true) throw new Error('bridge');
  return out;
}

async function photoPutRoute(env, body, fam, now) {
  const { photoId, folder, name, image } = body;
  if (!isId(photoId) || typeof folder !== 'string' || !/^\d{4}-\d{2}$/.test(folder) || typeof name !== 'string' || name.length > 120 || !name.includes(photoId)
    || !isB64(image) || image.length > MAX_IMAGE_B64) return [400, { error: 'bad_request' }];
  const row = await env.DB.prepare('SELECT drive_file_id, seq, server_updated_at FROM photos WHERE family_hash = ? AND id = ?').bind(fam, photoId).first();
  if (!row) return [409, { error: 'not_synced' }]; // 照片资料要先同步上来
  if (row.drive_file_id) return [200, { fileId: row.drive_file_id, seq: row.seq, serverUpdatedAt: row.server_updated_at }]; // 已经传过，不重复
  let out;
  try {
    out = await bridge(env, { action: 'put', photoId, folder, name: name.replace(/[\\/:*?"<>|]/g, ''), mime: 'image/jpeg', dataBase64: image });
  } catch {
    return [502, { error: 'photo_failed' }];
  }
  if (!isId(out.fileId)) return [502, { error: 'photo_failed' }];
  // 写回 fileId 并给新版本号，别的手机下次拉资料就知道这张照片在云端了
  const res = await env.DB.batch([
    env.DB.prepare('UPDATE families SET seq = seq + 1 WHERE family_hash = ?').bind(fam),
    env.DB.prepare('UPDATE photos SET drive_file_id = ?, seq = (SELECT seq FROM families WHERE family_hash = ?), server_updated_at = ? WHERE family_hash = ? AND id = ?')
      .bind(out.fileId, fam, now, fam, photoId),
    env.DB.prepare('SELECT seq FROM photos WHERE family_hash = ? AND id = ?').bind(fam, photoId),
  ]);
  return [200, { fileId: out.fileId, seq: res[2].results[0].seq, serverUpdatedAt: now }];
}

async function photoGetRoute(env, body, fam) {
  if (!isId(body.photoId)) return [400, { error: 'bad_request' }];
  const row = await env.DB.prepare('SELECT drive_file_id FROM photos WHERE family_hash = ? AND id = ?').bind(fam, body.photoId).first();
  if (!row?.drive_file_id) return [404, { error: 'no_photo' }]; // 只能拿自己家庭的照片
  try {
    const out = await bridge(env, { action: 'get', fileId: row.drive_file_id });
    if (!isB64(out.dataBase64)) return [502, { error: 'photo_failed' }];
    return [200, { mime: 'image/jpeg', image: out.dataBase64 }];
  } catch {
    return [502, { error: 'photo_failed' }];
  }
}

const isName = (s) => typeof s === 'string' && s.trim().length > 0 && s.length <= 20;

// 请求格式检查：照片（第一张在 image，其他在 more）、候选鱼名清单
// many：新版手机才会送 more（只有一张也送空的），回答两次读的结果；旧版只要一次。skip：这几张已经读过的模型，不用再问
export function checkInput(b) {
  if (!b || typeof b !== 'object') return null;
  if (b.mime !== 'image/jpeg') return null;
  const many = Array.isArray(b.more), images = [b.image, ...(many ? b.more : [])];
  if (images.length > MAX_PHOTOS || !images.every((d) => isB64(d) && d.length <= MAX_IMAGE_B64)) return null;
  if (!Array.isArray(b.candidates) || b.candidates.length > 300) return null; // 可以是空的：船还没有鱼名（例如全删了），认出来的鱼都让她新增
  const candidates = [];
  for (const c of b.candidates) {
    if (!c || !isName(c.name)) return null;
    const aliases = Array.isArray(c.aliases) ? c.aliases : [];
    if (aliases.length > 30 || !aliases.every(isName)) return null;
    candidates.push({ name: c.name.trim(), aliases: aliases.map((a) => a.trim()) });
  }
  return { images, many, candidates, skip: Array.isArray(b.skip) ? b.skip.filter((s) => typeof s === 'string').slice(0, 10) : [] };
}

// 2026-12 用 21 张真单一句句试出来的写法。最有用的三条：
//   数字照写的抄成文字（「4.0」和「4」分得出来；叫它填数字，4.2 常常变成 4）；
//   2 写成一条弯线的写法讲清楚；每一行要给位置（逼它真的去看那一行，手机也拿来放大给她看）
export function buildPrompt(candidates) {
  return [
    '你在读马来西亚鱼行的手写送货单。每张照片是一张单，一张照片输出一个 slips，photo 填第几张照片（从 1 开始），照顺序，不要漏，也不要把两张的内容混在一起。',
    '单上每一行从左到右三栏：鱼名、数量（公斤）、单价（RM）。照单上从上到下的顺序输出 lines。不要自己算金额或加总，不要编造没有的行。没有的格子不用写出来。',
    '',
    '【整张单】',
    'turn：照片要顺时针转几度，单上印的字才是正的：0、90、180 或 270。本来就是正的填 0。',
    'slipNo：印好的单号（No. 后面的数字，常常是红色）。boat：最上面（M/s 那一行或第一行）手写的船名或船号（例如「5000」）。没有就不写，不要猜。',
    'date：写的日期，照「日/月/年」写（例如 17/11/26）；没有写年份就只写「日/月」；没有写日期就不写。日期里的 2、3、4 也要看清楚。',
    'writtenTotal：最下面「总计 / Total」格子已经写了数字才填。',
    '位置一律用 0 到 1000（左上角 0,0，右下角 1000,1000），照现在这张照片的样子量，不要先转正。dateBox：手写日期的位置 [ymin, xmin, ymax, xmax]。amountCol：「银额 / Amount」那一栏的左右位置 [xmin, xmax]。qtyCol：「数量 / Quantity」那一栏的左右位置。totalBox：「总计 / Total」金额那一格 [ymin, xmin, ymax, xmax]。',
    'headerBg 表头的底色，headerText 表头字的颜色，line 格线的颜色，用 #RRGGBB。',
    '',
    '【每一行】',
    'row：写在表格的第几行（左边 NO. 那一栏印的数字，中间空着的行也要算）。',
    'raw：这一行鱼名的原文，照写的读，含等级、大小记号（A、B、①②③④、大、中、小、仔、次、头），不含篮子重量、只数「(6只)」和分类记号「(什)」。',
    'name：在下面的候选清单里对得上才填，填那条鱼的正式名（等号左边那个）。等级、大小记号不一样就是不同的鱼，不要配到相近的（「各里②」不是「各里③」）。记号写在前面、后面、有没有括号、有没有圈都一样（「双牙(大)」「(大)双牙」「大双牙」是同一种；Ⓐ目力、(A)目力、A目力是同一种）。对不上就不写。',
    '「目力」两个字常常写得很近，看起来像「助」：看到「助」，raw 就写「目力」，「大助」就写「大目力」。看起来像「古古」「吉吉」的是「咕咕」。',
    '鱼名右边隔一段距离写的 (小)、(仔)、(大)、(中) 也是大小记号，要写进 raw（「硬尾　　(小)」写「硬尾(小)」）。鱼名和数量之间的其他小字（例如「(总)」、另外一支笔写的字）是备注，不是鱼名也不是数量。',
    'qty：数量栏的数字，照写的一个字一个字抄（「4.0」就写 4.0，「8」就写 8，「4.ɔ」就写 4.2），最多 1 位小数。price：单价栏的数字，照写的抄，最多 2 位小数。不要对调。',
    'box：这一行的数量和单价这两个数字合起来的位置 [ymin, xmin, ymax, xmax]，刚好框住这两个手写数字，每一行都要重新看，不要照上一行推。',
    'amount：这一行「银额 / Amount」那一栏已经有人写了金额才填（「291 | 00」就是 291.00）。',
    'parts：鱼名那一栏里用短横连着的几个数字（例如「61-30」「47-60-67-66」）是每一篮的重量，照顺序放进 parts（[61,30]），加起来就是这一行的数量；它们不是鱼名也不是数量。只有篮子重量、没有鱼名也没有数量单价的一行，是接着上面那一行的，加进上面那一行的 parts，不要自己输出一行。',
    'struck：整行（鱼名、数量、单价都一起）被一条线划掉、旁边也没有改正的才填 true，照原来的字输出。',
    '',
    '【读数字】',
    '写了小数点（或逗号、短横、斜线当小数点，例如 0,9、11-1、7/5，都写成 0.9、11.1、7.5）才有小数；小数点常常很小，要看仔细（14.2 不是 142，0.7 不是 7），小数点后面的那个数字也不可以漏掉。没写小数点的就是整数公斤（191 就是 191，65 就是 65，52 就是 52），绝对不要自己加小数点，也不要少读一个 0。',
    '有些人的 2 只写一条弯线、底下没有横，像「ɔ」「)」「J」：这是 2。「ɔ.5」是 2.5，「9.ɔ」是 9.2，「5ɔ」是 52，「ɔ.0」是 2.0；它不是括号，不可以漏掉，也不是 3 或 5。3 有两个弯；5 上面有一横、下面一个弯。先看同一张单上别的 2、3、5 是怎样写的，再决定。1 和 7、4 和 9、5 和 6、0 和 6 也容易混。',
    '被划掉的数字和字一律不要用；改正的数字通常写在旁边（多数在左边），以改正的为准。旁边已经划掉的算式（「-34」「+34」）表示不用算，不是单价。单价那一格只有一条横线、没有数字，就是没有单价。',
    'conf：鱼名和两个数字都很确定填 high；有一点不确定填 medium；很不确定填 low。看不清的数字不要写，不要猜。',
    '',
    '候选清单（每行一种鱼，写法是「正式名＝这艘船的其他写法」）：',
    ...candidates.map((c) => [c.name, ...c.aliases].join('＝')),
  ].join('\n');
}

const N = { nullable: true }, STR = { type: 'STRING', ...N }, INTS = { type: 'ARRAY', items: { type: 'INTEGER' }, ...N };
const ordered = (properties, required) => ({ type: 'OBJECT', properties, required, propertyOrdering: Object.keys(properties) });
const SCHEMA = ordered({
  slips: {
    type: 'ARRAY',
    items: ordered({
      photo: { type: 'INTEGER' }, turn: { type: 'INTEGER' }, slipNo: STR, boat: STR, date: STR, writtenTotal: STR,
      dateBox: INTS, totalBox: INTS, amountCol: INTS, qtyCol: INTS, headerBg: STR, headerText: STR, line: STR,
      lines: {
        type: 'ARRAY',
        items: ordered({
          row: { type: 'INTEGER', ...N }, raw: { type: 'STRING' }, name: STR, qty: STR, price: STR, conf: { type: 'STRING', enum: CONF },
          box: { type: 'ARRAY', items: { type: 'INTEGER' } }, parts: { type: 'ARRAY', items: { type: 'NUMBER' }, ...N }, amount: STR, struck: { type: 'BOOLEAN', ...N },
        }, ['row', 'raw', 'qty', 'price', 'conf', 'box']),
      },
    }, ['photo', 'turn', 'lines']),
  },
}, ['slips']);

// GEMINI_MODEL：模型用逗号隔开，冒号后面是想多久（minimal / low）。「|」后面的比较会看错，前面的都用不了才轮到它们
export function modelList(text) {
  return String(text || 'gemini-3.8-flash').split('|').flatMap((part, i) => part.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const [name, think] = s.split(':');
    return { name, think: think || 'low', strong: i === 0 };
  }));
}

// 两个模型同时各读一次：同一格两个都看错、又错成一样的，很少（21 张真单 200 多行只有 1 行），手机把两次不一样的格子拿来问她。
// 太忙、停用、次数用完、等太久、回的东西不对，都换清单上的下一个。回传 { reads: [{ by 哪个模型, strong, slips: [每张照片] }]（最少一次）, busy }
// busy：没有两次可以对（或都是会看错的模型读的），而比较准的只是太忙 → 手机过一两分钟再送来，会比较准
async function readSlips(env, input) {
  const models = modelList(env.GEMINI_MODEL).filter((m) => !input.skip.includes(m.name)), reads = [], stop = new AbortController();
  const end = Date.now() + (input.many ? READ_TIMEOUT : READ_OLD);
  // 三张照片约 1 MB，Cloudflare 免费版一次请求自己只能算约 10 毫秒：文字排成 JSON，照片直接接上去（检查过只有 base64 的字，不用再排）
  const text = JSON.stringify({ systemInstruction: { parts: [{ text: buildPrompt(input.candidates) }] }, contents: [{ role: 'user', parts: input.images.flatMap((x, i) => [{ text: `第 ${i + 1} 张照片：` }, { inlineData: { mimeType: 'image/jpeg', data: '' } }]) }] });
  const bits = text.slice(0, -1).split('"data":""').flatMap((t, i) => (i ? ['"data":"', input.images[i - 1], '"', t] : [t]));
  let next = 0, usedUp = 0, gone = 0, hit;
  const first = new Promise((r) => { hit = r; });
  const ask = async (m) => {
    const left = Math.min(PER_MODEL_TIMEOUT, end - Date.now());
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m.name)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, // key 放 header，不放网址
        body: new Blob([...bits, ',"generationConfig":', JSON.stringify({ temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA, thinkingConfig: { thinkingLevel: m.think } }), '}']),
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(left)]),
      });
      if (!res.ok) {
        if (res.status === 429 && /PerDay/.test(await res.text())) usedUp++; else if (res.status === 404) gone++; else return null; // 太忙
        m.over = true; // 今天用完、停用：等一下再问也没有用
        return null;
      }
      const data = await res.json();
      m.over = true; // 答过了
      return cleanSlips(JSON.parse(data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('')), input.candidates, input.images.length);
    } catch { return null; }
  };
  const reader = async () => {
    while (next < models.length && !stop.signal.aborted && end - Date.now() > 1000) {
      const no = next++, slips = await ask(models[no]);
      if (slips) { reads.push({ no, by: models[no].name, strong: models[no].strong, slips }); return hit(); }
    }
  };
  await Promise.race([Promise.all([reader(), reader()]), first.then(() => new Promise((r) => setTimeout(r, input.many ? READ_MORE : 0)))]);
  stop.abort();
  const left = models.filter((m) => !m.over);
  if (!reads.length) throw Object.assign(new Error('gemini busy'), { quota: usedUp > 0 && usedUp + gone === models.length, busy: left.length > 0 });
  return { reads: reads.sort((a, b) => a.no - b.no), busy: left.some((m) => m.strong) && !(reads.length > 1 && reads.some((r) => r.strong)) }; // 清单上排前面的（比较准的）先
}

// ───────── 第一道校验 ─────────
// 照片上一个格子的位置 [ymin, xmin, ymax, xmax]（0～1000）；不合理就当没有
const box = (b) => (Array.isArray(b) && b.length === 4 && b.every((v) => Number.isInteger(v) && v >= 0 && v <= 1000) && b[0] < b[2] && b[1] < b[3] ? b : null);
// 照片上一栏的左右位置 [xmin, xmax]（0～1000）
const span = (c) => (Array.isArray(c) && c.length === 2 && c.every((v) => Number.isInteger(v) && v >= 0 && v <= 1000) && c[0] < c[1] ? c : null);
// 照写的抄成的数字（「4.0」「1,212.00」）→ 数；逗号可以是小数点；超出范围、有别的字都当看不清
const written = (v, max) => {
  const s = String(v ?? '').trim().replace(/,(?=\d{3}(\D|$))/g, '').replace(',', '.');
  return /^\d{1,6}(\.\d{1,2})?$/.test(s) && Number(s) > 0 && Number(s) <= max ? Number(s) : null;
};

// 单上写的日期，各种写法（17/11、17-11、17.11、17/11/26、17/11/2026）→ { date: '日/月', year }；看不懂就都是 null
export function slipDate(v) {
  const m = typeof v === 'string' ? /^\s*(\d{1,2})\s*[/\-.]\s*(\d{1,2})(?:\s*[/\-.]\s*(\d{4}|\d{2}))?\s*$/.exec(v) : null, [d, mo] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
  return d >= 1 && d <= 31 && mo >= 1 && mo <= 12 ? { date: `${d}/${mo}`, year: m[3] ? slipYear(Number(m[3])) : null } : { date: null, year: null };
}

// 单上写的年份：26、2026 都算 2026；不像年份就 null（手机再看一次合不合理）
export function slipYear(v) {
  const y = Number.isInteger(v) && v >= 0 ? (v < 100 ? 2000 + v : v) : 0;
  return y >= 2020 && y < 2100 ? y : null;
}

// 识别回来的几张单 → 照照片的顺序排好；哪一张没读到就是 null，全部都没有就算失败
export function cleanSlips(out, candidates, count) {
  if (!Array.isArray(out?.slips)) throw new Error('bad');
  const names = new Set(candidates.flatMap((c) => [c.name, ...c.aliases])), slips = Array(count).fill(null);
  out.slips.forEach((s, i) => { const k = Number.isInteger(s?.photo) ? s.photo - 1 : i; if (k >= 0 && k < count) slips[k] ??= cleanSlip(s, names); });
  if (!slips.some(Boolean)) throw new Error('bad');
  return slips;
}

// 一张单。鱼名不在清单里、数字超出范围，都改成 null；手机还会再校验一次
function cleanSlip(s, names) {
  if (!Array.isArray(s?.lines) || s.lines.length > MAX_LINES) return null;
  const str = (v, re) => (typeof v === 'string' && re.test(v.trim()) ? v.trim() : null), hex = (v) => str(v, /^#[0-9a-fA-F]{6}$/);
  const style = { headerBg: hex(s.headerBg), headerText: hex(s.headerText), line: hex(s.line) };
  return {
    lines: s.lines.filter((l) => l && typeof l === 'object').map((l) => {
      const name = typeof l.name === 'string' ? l.name.trim() : '';
      return {
        matchedItemName: names.has(name) ? name : null,
        rawText: typeof l.raw === 'string' ? l.raw.trim().slice(0, 20) : '',
        qty: written(l.qty, 999),
        dot: /[.,]/.test(String(l.qty ?? '')), // 数量有没有写小数点：别行都有、只有这行没有，多半是漏看了
        price: written(l.price, 999.99),
        confidence: CONF.includes(l.conf) ? l.conf : 'low',
        box: box(l.box), // 这一行的数量和单价在照片上哪里（放大给她看）
        // 篮子重量：都是合理的数字才留着（前端拿来跟数量核对）
        parts: Array.isArray(l.parts) && l.parts.length && l.parts.length <= 20 && l.parts.every((x) => written(x, 999) !== null) ? l.parts : null,
        row: Number.isInteger(l.row) && l.row >= 1 && l.row <= 50 ? l.row : null, // 单上第几行（画面照这个排，方便对着抄）
        writtenAmount: written(l.amount, 999999), // 船家已经写的金额：跟算的不一样就标红
        struck: l.struck === true, // 整行划掉的：手机照样列出来给她看，但不算钱
      };
    }),
    slipNo: str(s.slipNo, /^\d{1,9}$/), ...slipDate(s.date), boat: str(s.boat, /^[^\n]{1,20}$/),
    turn: [90, 180, 270].includes(s.turn) ? s.turn : 0, // 照片是横的、倒的：手机转正了再读一次
    style: style.headerBg || style.headerText || style.line ? style : null,
    writtenTotal: written(s.writtenTotal, 999999), dateBox: box(s.dateBox), totalBox: box(s.totalBox),
    amountCol: span(s.amountCol), qtyCol: span(s.qtyCol),
  };
}
