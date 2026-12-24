// 【Claude（Anthropic）制作 · 算鱼账 第一、三阶段】
// sync.js —— 登录（Google / 手机号或用户名）+ 云端同步
//
// 原则：本机优先。同步是背景行为，绝不阻塞开单和保存，失败也不弹窗。
//   上传：本机 syncedAt 为空的资料（离线时就排在这里），带上 baseSeq（手机记得的云端版本）
//   下载：只拿云端版本号（seq）比上次新的，分页拉完；不看手机时间
//   冲突：先上传的赢；被挤掉的那份存进本机 conflicts 表，设定页让人选
//   开单草稿在 meta 里，同步永远碰不到它
//   价格历史、使用次数不上传，拉回单据后本机重算
// 时机：打开 App、保存后、App 开着时每 5 分钟、网络恢复、切回 App；不依赖关掉后的背景同步（iPhone 不支持）

import * as db from './db.js';
import { rebuildTouched, resolveDups, snapshot } from './receipts.js';
import { mergeLedger } from './boats.js';
import { todayStr } from './calc.js';

// Google 登录的「OAuth 用户端 ID」（公开的），跟 wrangler.toml 的 GOOGLE_CLIENT_ID 要一样
export const GOOGLE_CLIENT_ID = '293554179442-4n0t2tbm69fvasid269p8e3kld2379su.apps.googleusercontent.com';

// Worker 网址：在电脑上测试（localhost）自动用本机的 wrangler dev；正式网址部署后填进来
const PROD_WORKER_URL = 'https://suanyuzhang.suanyuzhang-family.workers.dev';
const LOCAL = typeof location !== 'undefined' && ['localhost', '127.0.0.1'].includes(location.hostname);
export let WORKER_URL = LOCAL ? 'http://localhost:8787' : PROD_WORKER_URL;
export const setWorkerUrl = (u) => { WORKER_URL = u; }; // 测试页用
export const isConfigured = () => !!WORKER_URL && !WORKER_URL.includes('YOUR-');

const PUSH_BATCH = 30;
const PHOTOS_PER_SYNC = 5;
const FAIL_BAR_AFTER = 3600000; // 连续失败超过 1 小时才显示黄色提示条

// ───────── Google 登录 ─────────
// 一个 Google 帐号一本账；登录后 Worker 给一个长期有效的登录凭证（session），存在本机 settings
export const isLoggedIn = (s) => !!s?.session;

// 载入 Google 的登录按钮程式（要连网；只有登录画面才载入）
let gisPromise = null;
function loadGis() {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (!gisPromise) {
    gisPromise = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client?hl=zh-CN';
      s.async = true;
      s.onload = () => res();
      s.onerror = () => { gisPromise = null; rej(new SyncError('offline')); };
      document.head.append(s);
    });
  }
  return gisPromise;
}

// 在 el 里画出 Google 的「用 Google 登录」按钮；登录成功回传 Google 的 ID 凭证给 onCredential
export async function renderGoogleButton(el, onCredential) {
  await loadGis();
  google.accounts.id.initialize({ client_id: GOOGLE_CLIENT_ID, callback: (r) => onCredential(r.credential), ux_mode: 'popup', auto_select: false });
  google.accounts.id.renderButton(el, { type: 'standard', theme: 'filled_blue', size: 'large', text: 'signin_with', shape: 'pill', locale: 'zh_CN', width: Math.min(400, el.clientWidth || 320) });
}

// 向 Worker 换登录凭证，先不存：kind = 'google' {credential} / 'password' {name, password} / 'register' {name, password} / 'recover' {name, code, password}
export const authenticate = (kind, body) => callWorker('/auth/' + kind, body, 30000);

// 确认没问题才存进这台手机
export async function useSession(out) {
  const patch = { session: out.session, account: out.account };
  if (out.email) Object.assign(patch, { email: out.email, name: out.name });
  if (out.loginName) patch.loginName = out.loginName;
  await db.saveSettings(patch);
}

// 只用来确认身份、不用的登录凭证：马上作废
export async function discardSession(out) {
  try { await callWorker('/auth/logout', { session: out.session }, 10000); } catch { /* 作废不了也只是多一个没人用的凭证 */ }
}

// 用 Google 凭证换本 App 的登录凭证（测试页用）
export async function login(credential) {
  const out = await authenticate('google', { credential });
  await useSession(out);
  return out;
}

// 给这本账设定（或改）手机号/用户名和密码
export async function setLogin(name, password) {
  const out = await post('/auth/set-login', { name, password }, 30000);
  await db.saveSettings({ loginName: out.loginName });
  return out;
}

// 这本账现在的手机号/用户名（顺便存起来，没网时设定页也能显示）
export async function accountInfo() {
  const out = await post('/auth/info', {}, 15000);
  await db.saveSettings({ loginName: out.loginName, account: out.account, cloudV: out.v || 0, hasRecovery: out.recovery ? 1 : 0 }); // cloudV：云端是第几版，太旧就不显示新功能
  return out;
}
// 拿一个新的找回码（忘记密码时用；旧的马上作废）。云端只存打乱过的，所以只看得到这一次
export async function newRecoveryCode() {
  const { code } = await post('/auth/recovery/new', {}, 20000);
  await db.saveSettings({ hasRecovery: 1 });
  return code;
}

// ───────── 手机通知（Web Push）─────────
// 公开金钥（不是机密），跟 Worker 的 VAPID_PUBLIC_KEY 要一样
export const VAPID_PUBLIC_KEY = 'BIeeqOW7M4U3jHePWPG8bOH1a7TWivZt7aa7NNhKmLM7JIiWKPystbfO3A5SmX4S9HJg-wCA7aDf1P_agxOrnO8';
export const pushSupported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const keyBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const pushReg = () => navigator.serviceWorker.ready;

// prefs = { rest 晚上提醒休息, problems 出问题时, feedback 有人写意见, month 月底还没结清 }（0/1）；全关 = 这台手机不收通知
const anyOn = (p) => !!(p && (p.rest || p.problems || p.feedback || p.month));
export async function setNotify(prefs) {
  const reg = await pushReg();
  let sub = await reg.pushManager.getSubscription();
  if (!anyOn(prefs)) {
    if (sub) {
      try { await post('/push/unsubscribe', { endpoint: sub.endpoint }, 15000); } catch { /* 云端那边下次发不到会自己拿掉 */ }
      await sub.unsubscribe().catch(() => {});
    }
    await db.saveSettings({ notify: prefs, notifyEndpoint: null });
    return;
  }
  if ((await Notification.requestPermission()) !== 'granted') {
    throw new SyncError('denied', '手机没有允许通知。请到手机的「设定 → 应用 → 算鱼账（或 Chrome）→ 通知」打开，再试一次。');
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(VAPID_PUBLIC_KEY) });
  await post('/push/subscribe', { subscription: sub.toJSON(), prefs }, 15000);
  await db.saveSettings({ notify: prefs, notifyEndpoint: sub.endpoint });
}

// 打开 App 时：推送地址换了（浏览器会不定时换）就重新告诉云端
export async function refreshPush() {
  const s = await db.getSettings();
  const prefs = s?.notify;
  if (!pushSupported() || !prefs || !anyOn(prefs) || Notification.permission !== 'granted') return;
  const reg = await pushReg();
  const sub = await reg.pushManager.getSubscription();
  if (!sub || sub.endpoint !== s.notifyEndpoint) await setNotify(prefs);
}

export async function testPush() {
  const sub = await (await pushReg()).pushManager.getSubscription();
  if (!sub) throw new SyncError('no_sub', '这台手机还没开通知');
  await post('/push/test', { endpoint: sub.endpoint }, 20000);
}

// ───────── 意见箱 ─────────
// 先存进这台手机的「待送出」，马上试着送；没网就等下次同步再送（同一个 id 云端不会重复）
const FB_KEY = 'feedbackOutbox';
export const feedbackOutbox = async () => (await db.getMeta(FB_KEY)) || [];
// fb.files = [{ id, mime, data: ArrayBuffer }]：照片、视频切成小块先传，最后才送意见
const FB_PART = 1_200_000; // 跟 worker.js 的一样
const toB64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1]);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(blob);
});
async function sendOneFeedback(fb, onProgress) {
  const files = fb.files || [];
  const total = files.reduce((n, f) => n + Math.ceil(f.data.byteLength / FB_PART), 0);
  let done = 0;
  // shortcut: 重送时每一块都再传一次；常常断线才需要记住传到哪里
  for (const f of files) {
    for (let i = 0; i * FB_PART < f.data.byteLength; i++) {
      const data = await toB64(new Blob([f.data.slice(i * FB_PART, (i + 1) * FB_PART)]));
      await post('/feedback/part', { fbId: fb.id, fileId: f.id, part: i, data }, 60000);
      onProgress?.(++done, total);
    }
  }
  const meta = files.map((f) => ({ id: f.id, mime: f.mime, parts: Math.ceil(f.data.byteLength / FB_PART), bytes: f.data.byteLength }));
  await post('/feedback/send', { ...fb, files: meta }, 20000);
}
// 拿回意见附的照片、视频（还没送出的直接用手机里的）
export async function feedbackFile(f) {
  if (f.data) return new Blob([f.data], { type: f.mime });
  const parts = [];
  for (let i = 0; i < f.parts; i++) {
    const { data } = await post('/feedback/part/get', { fileId: f.id, part: i }, 60000);
    parts.push(base64ToAb(data));
  }
  return new Blob(parts, { type: f.mime });
}
export async function sendFeedback(fb, onProgress) {
  await db.setMeta(FB_KEY, [...(await feedbackOutbox()), fb]);
  try { await flushFeedback(onProgress); } catch { /* 下次同步再送 */ }
  return (await feedbackOutbox()).some((x) => x.id === fb.id) ? 'queued' : 'sent';
}
let fbBusy = null;
export function flushFeedback(onProgress) {
  if (!fbBusy) {
    fbBusy = (async () => {
      for (const fb of await feedbackOutbox()) {
        try {
          await sendOneFeedback(fb, onProgress);
        } catch (e) {
          if (e.code !== 'bad_request') throw e; // 没网之类：留着下次再送
        }
        await db.setMeta(FB_KEY, (await feedbackOutbox()).filter((x) => x.id !== fb.id)); // 送出了（或格式坏了送不出）就拿掉
      }
    })().finally(() => { fbBusy = null; });
  }
  return fbBusy;
}
export const listFeedback = () => post('/feedback/list', {}, 20000);
export const markFeedback = (id, done) => post('/feedback/done', { id, done: done ? 1 : 0 }, 20000);

// ───────── 管理员（看所有帐号的意见）─────────
export async function adminLogin(password) {
  await post('/admin/login', { password }, 20000);
  await db.saveSettings({ admin: 1 });
}
export async function adminLogout() {
  await post('/admin/logout', {}, 20000);
  await db.saveSettings({ admin: 0 });
}
export const listAllFeedback = () => post('/admin/feedback/list', {}, 20000);
export const markAnyFeedback = (id, done) => post('/admin/feedback/done', { id, done: done ? 1 : 0 }, 20000);

// 登出这个帐号的其他所有手机（旧手机、丢了的手机）；这部手机留着
export const logoutOthers = () => post('/auth/logout-others', {}, 20000);

export async function logout() {
  if (pushSupported()) {
    // 不等它：浏览器还没装好 service worker 时 ready 会一直等
    Promise.race([pushReg(), new Promise((r) => setTimeout(r, 2000))])
      .then((reg) => reg?.pushManager.getSubscription()).then((sub) => sub?.unsubscribe()).catch(() => {});
  }
  try { await post('/auth/logout', {}, 10000); } catch { /* 连不上也照样登出这台手机 */ }
  window.google?.accounts?.id?.disableAutoSelect?.();
}

// ───────── 呼叫 Worker ─────────
export class SyncError extends Error {
  constructor(code, message, status) {
    super(code);
    this.code = code;
    this.status = status;
    if (message) this.userMessage = message; // Worker 给的白话中文（例如识别次数用完）
  }
}

async function callWorker(path, body, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(WORKER_URL + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    let out = null;
    try { out = await res.json(); } catch { /* 不是 JSON 就当失败 */ }
    if (!res.ok || !out) throw new SyncError(out?.error || 'http', out?.message, res.status);
    return out;
  } finally {
    clearTimeout(timer);
  }
}

// 登录凭证只放在 POST body。被登出了（例如在别处按了登出）就清掉，App 会回到登录画面
export async function post(path, body, timeout = 30000) {
  const s = await db.getSettings();
  if (!s?.session) throw new SyncError('login');
  try {
    return await callWorker(path, { ...body, session: s.session }, timeout);
  } catch (e) {
    if (e.code === 'login') {
      await db.saveSettings({ session: null });
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('need-login'));
    }
    throw e;
  }
}

// ───────── 状态 ─────────
const notify = () => typeof window !== 'undefined' && window.dispatchEvent(new CustomEvent('sync-status'));

// 状态点：synced 绿「已同步」/ pending 黄「待同步 N 笔」/ offline 灰「离线」
export async function getStatus() {
  const pending = await db.countPending();
  const failSince = (await db.getMeta('syncFailSince')) || null;
  const showBar = !!failSince && Date.now() - failSince > FAIL_BAR_AFTER;
  if (!isConfigured() || !navigator.onLine || failSince) return { state: 'offline', pending, showBar };
  return { state: pending ? 'pending' : 'synced', pending, showBar };
}

// ───────── 同步 ─────────
let running = null;
let retryTimer = 0;
let retryDelay = 0;

export function syncNow() {
  if (!isConfigured()) return Promise.resolve('disabled');
  if (!running) running = doSync().finally(() => { running = null; });
  return running;
}
export const kick = () => { syncNow(); };

async function doSync() {
  const s = await db.getSettings();
  if (!s?.session) return 'disabled';
  clearTimeout(retryTimer);
  try {
    await push();
    await pull();
    await db.delMeta('syncFailSince');
    await db.setMeta('lastSyncAt', Date.now());
    retryDelay = 0;
  } catch (e) {
    if (!(await db.getMeta('syncFailSince'))) await db.setMeta('syncFailSince', Date.now());
    retryDelay = Math.min(Math.max(30000, retryDelay * 2), 600000); // 30 秒、1 分、2 分…最多 10 分钟
    retryTimer = setTimeout(syncNow, retryDelay);
    notify();
    return e;
  }
  // 照片另外处理：失败只等下次再试，不影响资料同步
  try {
    await flushFeedback().catch(() => {}); // 意见送不出不影响照片
    await uploadPhotos(PHOTOS_PER_SYNC);
    await downloadPhotos(PHOTOS_PER_SYNC);
    await db.delMeta('photoFailSince');
  } catch {
    if (!(await db.getMeta('photoFailSince'))) await db.setMeta('photoFailSince', Date.now());
  }
  notify();
  return 'ok';
}

// 上传：一次最多 30 笔
async function push() {
  for (const store of db.SYNC_STORES) {
    const dirty = await db.listDirty(store);
    for (let i = 0; i < dirty.length; i += PUSH_BATCH) {
      const chunk = dirty.slice(i, i + PUSH_BATCH);
      const out = await post('/sync/push', {
        changes: chunk.map((r) => ({ tbl: store, id: r.id, baseSeq: r.serverSeq ?? null, deleted: r.deleted ? 1 : 0, data: toWire(store, r) })),
      });
      const lost = [];
      for (const res of out.results || []) {
        const local = chunk.find((r) => r.id === res.id);
        if (!local) continue;
        if (res.ok) await db.markSynced(store, res.id, local.localRevision, res.seq, res.serverUpdatedAt);
        else if (res.server) lost.push(res.server);
      }
      if (lost.length) await afterNewRows(await applyRows(lost));
    }
  }
}

// 只上传人写的资料；本机专用的栏位和照片图档不上传
const LOCAL_FIELDS = ['syncedAt', 'localRevision', 'serverSeq', 'serverUpdatedAt', 'deleted', 'data', 'cloudFileId', 'noImg'];
function toWire(store, r) {
  const out = {};
  for (const [k, v] of Object.entries(r)) if (!LOCAL_FIELDS.includes(k) || (k === 'data' && store !== 'photos')) out[k] = v;
  return out;
}

// 下载：从上次的游标继续，分页拉到没有为止
async function pull(onProgress) {
  let since = (await db.getMeta('syncCursor')) || 0;
  const touched = { receipts: [], boatIds: new Set() };
  let got = 0;
  for (;;) {
    const out = await post('/sync/pull', { since });
    if (out.rows?.length) {
      const x = await applyRows(out.rows);
      touched.receipts.push(...x.receipts);
      x.boatIds.forEach((id) => touched.boatIds.add(id));
      got += out.rows.length;
      onProgress?.(got);
    }
    since = out.cursor;
    await db.setMeta('syncCursor', since);
    if (!out.more) break;
  }
  await afterNewRows(touched); // 价格和使用次数从单据重算
  return got;
}

// 别的手机的单进来了：两部手机各存了同一张单的话，一模一样的自动合成一张，不一样的先只算一张等她选
async function afterNewRows({ receipts, boatIds }) {
  if (!receipts.length && !boatIds.size) return;
  const merged = receipts.length ? await resolveDups({ rebuild: false }) : [];
  await rebuildTouched(receipts, boatIds);
  if (merged.length && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('dups-merged', { detail: merged }));
}

// 把云端的资料写进本机。本机有改过还没上传的 → 冲突：云端优先，本机那份另存，不丢
// 回传动到的单据（改之前、改之后的样子）和鱼名有变的船：只重算这些的价格和使用次数
async function applyRows(rows) {
  const touched = { receipts: [], boatIds: new Set() };
  let clashed = false;
  await db.tx([...db.SYNC_STORES, 'conflicts'], 'readwrite', async (t) => {
    for (const r of rows) {
      if (!db.SYNC_STORES.includes(r.tbl) || typeof r.id !== 'string' || !r.data || typeof r.data !== 'object') continue;
      const local = await db.get(t, r.tbl, r.id);
      if (local && local.serverSeq === r.seq) continue; // 已经是这个版本（例如自己刚上传的）
      // 两边都是删掉（例如两部手机都把同一张重复单拿掉）：结果一样，不算冲突
      // 两部手机改成一模一样（例如两人都把同一个价钱改对）：结果一样，也不算冲突
      const sameEdit = r.tbl === 'receipts' && local && !local.deleted && !r.deleted && Array.isArray(local.lines) && Array.isArray(r.data.lines)
        && JSON.stringify({ ...snapshot(local), at: 0, by: 0 }) === JSON.stringify({ ...snapshot(r.data), at: 0, by: 0 });
      // 渔船：只差付款记录的不算冲突，两部手机各记的都留下（钱的记录不能少一笔）
      const pays = r.tbl === 'boats' && local?.syncedAt === null ? mergeLedger(r.data.ledger, local.ledger) : null;
      const besides = ({ ledger, updatedAt, ...x }) => JSON.stringify(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)));
      const onlyPays = pays && besides(toWire('boats', local)) === besides(r.data);
      if (local && local.syncedAt === null && !(local.deleted && r.deleted) && !sameEdit && !onlyPays) {
        const { data, ...meta } = local; // 照片图档不放进冲突表
        await db.putRaw(t, 'conflicts', { id: `${r.tbl}|${r.id}|${Date.now()}`, store: r.tbl, rowId: r.id, local: r.tbl === 'photos' ? meta : local, at: Date.now(), resolved: 0 });
        clashed = true;
      }
      const row = { ...r.data, id: r.id, deleted: r.deleted ? 1 : 0, serverSeq: r.seq, serverUpdatedAt: r.serverUpdatedAt, syncedAt: Date.now(), localRevision: (local?.localRevision || 0) + 1 };
      if (r.tbl === 'photos') {
        row.data = local?.data ?? null; // 图档另外下载
        row.cloudFileId = r.cloudFileId ?? local?.cloudFileId ?? null;
        db.markImg(row);
      }
      if (pays && JSON.stringify(pays) !== JSON.stringify(r.data.ledger || {})) { row.ledger = pays; row.syncedAt = null; } // 合起来的再传上去
      await db.putRaw(t, r.tbl, row);
      if (r.tbl === 'receipts') { if (Array.isArray(local?.lines)) touched.receipts.push(local); if (Array.isArray(row.lines)) touched.receipts.push(row); }
      if (r.tbl === 'items' && row.boatId) touched.boatIds.add(row.boatId);
    }
  });
  if (clashed && typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new CustomEvent('conflicts-new'));
  return touched;
}

// ───────── 照片 ↔ Google Drive ─────────
function abToBase64(buf) {
  const u8 = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function base64ToAb(b64) {
  const s = atob(b64);
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
  return u8.buffer;
}
const safe = (s) => String(s ?? '').replace(/[\\/:*?"<>|\s]+/g, '').slice(0, 20);

// 照片资料已经同步上去、图档还没传的，一张张传（同一张不会传两次）
export async function uploadPhotos(max) {
  let n = 0;
  for (const id of await db.photosToUpload(max)) {
    const p = await db.dbGet('photos', id);
    const r = p.receiptId ? await db.dbGet('receipts', p.receiptId) : null;
    const date = r?.date || todayStr(new Date(p.takenAt || Date.now()));
    const name = r ? `${r.date}_${safe(r.boatName)}_单号${safe(r.no) || '无'}_${p.id}.jpg` : `未存单_${date}_${p.id}.jpg`;
    const out = await post('/photo/put', { photoId: p.id, folder: date.slice(0, 7), name, image: abToBase64(p.data) }, 60000);
    await db.tx(['photos'], 'readwrite', async (t) => {
      const row = await db.get(t, 'photos', id);
      Object.assign(row, { cloudFileId: out.fileId, serverSeq: out.seq, serverUpdatedAt: out.serverUpdatedAt });
      await db.putRaw(t, 'photos', row); // 不算本机修改
    });
    n++;
  }
  return n;
}

// 本机没有图档、云端有的照片，一张张拿回来（换手机恢复）
export async function downloadPhotos(max, onEach) {
  let n = 0;
  for (const id of await db.photosToDownload(max)) {
    let out;
    try {
      out = await post('/photo/get', { photoId: id }, 60000);
    } catch (e) {
      if (e.code !== 'no_photo') throw e;
      // 云端没有这张的图档：记下来跳过，不然后面的照片永远轮不到
      await db.tx(['photos'], 'readwrite', async (t) => {
        const row = await db.get(t, 'photos', id);
        if (row) { row.cloudMissing = 1; await db.putRaw(t, 'photos', db.markImg(row)); }
      });
      continue;
    }
    const data = base64ToAb(out.image);
    await db.tx(['photos'], 'readwrite', async (t) => {
      const row = await db.get(t, 'photos', id);
      if (row.data) return;
      Object.assign(row, { data, bytes: data.byteLength, mime: 'image/jpeg' });
      await db.putRaw(t, 'photos', db.markImg(row));
    });
    n++;
    onEach?.();
  }
  return n;
}

// ───────── 换手机恢复 ─────────
// onStep('资料', 已拿笔数) / onStep('照片', 已拿, 总数)
export async function restore(onStep) {
  await db.setMeta('syncCursor', 0);
  onStep?.('资料', 0);
  await pull((n) => onStep?.('资料', n));
  const total = (await db.photosToDownload(Infinity)).length;
  let done = 0;
  for (;;) {
    try {
      if (!(await downloadPhotos(200, () => onStep?.('照片', ++done, total)))) break;
    } catch (e) {
      if (e.code !== 'rate') throw e;
      await new Promise((r) => setTimeout(r, 61000)); // 一分钟最多 60 次，等一下再继续
    }
  }
  await db.setMeta('lastSyncAt', Date.now());
  notify();
  return { photos: done };
}

// ───────── 自动同步 ─────────
let autoStarted = false;
let kickTimer = 0;
export function startAutoSync() {
  if (autoStarted || !isConfigured()) return;
  autoStarted = true;
  db.setOnWrite(() => { clearTimeout(kickTimer); kickTimer = setTimeout(syncNow, 1500); });
  syncNow();
  setInterval(() => { if (document.visibilityState === 'visible') syncNow(); }, 5 * 60000);
  window.addEventListener('online', () => syncNow());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow(); });
}
