// 【Claude（Anthropic）制作 · 算鱼账 第一阶段】
// db.js —— IndexedDB：本机唯一主数据源
//
// 表分三类：
//   同步表（以后会上传）：boats、items、receipts、photos —— 只软删除（deleted=1），永不真删
//   推算表（只在本机，随时可从单据重建）：prices、itemStats
//   本机专用：settings、meta（草稿等）、backups（自动备份）、conflicts（同步冲突另存，阶段三用）
//
// 规则：在 tx() 的事务函数里，只能 await IndexedDB 请求，不能 await 别的东西（网络、加密、读文件），
//       否则事务会自动提交，后面的写入会报错。非 IndexedDB 的准备工作一律在开事务之前做好。

import { ZipWriter, readZip } from './zip.js';
import { lineAmount, isDateStr, todayStr } from './calc.js';

const DB_VERSION = 2;
let dbName = 'suanyuzhang';
let dbPromise = null;

export const SYNC_STORES = ['boats', 'items', 'receipts', 'photos'];
const DATA_STORES = ['boats', 'items', 'receipts']; // 资料备份包含的表（照片另外按月打包）
const DAY = 86400000;

// 给用户看的错误：message 就是白话中文
export class UserError extends Error {
  constructor(msg) {
    super(msg);
    this.userMessage = msg;
  }
}

// 测试页用：换一个库名，不碰真资料
export function useDB(name) {
  dbPromise?.then((d) => d.close()).catch(() => {});
  dbName = name;
  dbPromise = null;
  dropReceipts();
}

export async function deleteDB() {
  dropReceipts();
  if (dbPromise) { (await dbPromise.catch(() => null))?.close(); dbPromise = null; }
  await new Promise((res, rej) => {
    const r = indexedDB.deleteDatabase(dbName);
    r.onsuccess = () => res();
    r.onerror = () => rej(r.error);
    r.onblocked = () => res();
  });
}

// 第 1 版的全部表；以后加版本只能「加」，写在 if (oldVersion < 2) 里
function createV1(db) {
  db.createObjectStore('boats', { keyPath: 'id' });
  db.createObjectStore('items', { keyPath: 'id' }).createIndex('boatId', 'boatId');
  const receipts = db.createObjectStore('receipts', { keyPath: 'id' });
  receipts.createIndex('date', 'date');
  receipts.createIndex('boatId', 'boatId');
  receipts.createIndex('boatDate', ['boatId', 'date']);
  const photos = db.createObjectStore('photos', { keyPath: 'id' });
  photos.createIndex('receiptId', 'receiptId');
  photos.createIndex('takenAt', 'takenAt');
  db.createObjectStore('prices', { keyPath: 'id' }).createIndex('boatItemDate', ['boatId', 'itemId', 'effectiveDate']);
  db.createObjectStore('itemStats', { keyPath: 'itemId' });
  db.createObjectStore('settings', { keyPath: 'id' });
  db.createObjectStore('meta', { keyPath: 'key' });
  db.createObjectStore('backups', { keyPath: 'id' }).createIndex('createdAt', 'createdAt');
  db.createObjectStore('conflicts', { keyPath: 'id' });
}

// 第 2 版：照片表加索引。以前要知道「几张没上传、几张要拿回来」得把每张照片整张读一遍，一年几千张会卡住
function addV2(photos) {
  photos.createIndex('syncedAt', 'syncedAt');
  photos.createIndex('cloudFileId', 'cloudFileId');
  photos.createIndex('noImg', 'noImg');
  const r = photos.openCursor();
  r.onsuccess = () => {
    const c = r.result;
    if (!c) return;
    if (!c.value.data) c.update(markImg(c.value));
    c.continue();
  };
}
// 这部手机没有图档的照片才有 noImg 这一格：'cloud' = 云端有、可以拿回来；'none' = 云端也没有（或还没传上去）
export function markImg(p) {
  if (p.data) delete p.noImg;
  else p.noImg = p.cloudFileId && !p.cloudMissing ? 'cloud' : 'none';
  return p;
}

export function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((res, rej) => {
      const r = indexedDB.open(dbName, DB_VERSION);
      r.onupgradeneeded = (e) => {
        if (e.oldVersion < 1) createV1(r.result);
        if (e.oldVersion < 2) addV2(r.transaction.objectStore('photos'));
      };
      r.onsuccess = () => {
        const d = r.result;
        d.onversionchange = () => d.close();
        res(d);
      };
      r.onerror = () => rej(r.error);
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

export const req = (r) => new Promise((res, rej) => {
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});

// 开一个事务执行 fn(t)；fn 出错就整个事务撤回（一笔都不写）
export async function tx(stores, mode, fn) {
  const d = await openDB();
  const t = d.transaction(stores, mode);
  const done = new Promise((res, rej) => {
    t.oncomplete = () => { keepReceipts(t); res(); };
    t.onabort = () => rej(t.error || new Error('事务中止'));
  });
  let result;
  try {
    result = await fn(t);
  } catch (e) {
    try { t.abort(); } catch { /* 已经结束 */ }
    done.catch(() => {});
    throw e;
  }
  await done;
  return result;
}

const S = (t, store) => t.objectStore(store);
export const get = (t, store, key) => req(S(t, store).get(key));
export const getAll = (t, store) => req(S(t, store).getAll());
export const getAllByIndex = (t, store, index, query) => req(S(t, store).index(index).getAll(query));
export function putRaw(t, store, row) {
  if (store === 'receipts') wrote(t).set(row.id, structuredClone(row));
  return req(S(t, store).put(row));
}
export function delRaw(t, store, key) {
  if (store === 'receipts') wrote(t).drop = true;
  return req(S(t, store).delete(key));
}
export function clearStore(t, store) {
  if (store === 'receipts') wrote(t).drop = true;
  return req(S(t, store).clear());
}

// ───────── 单据留一份在内存 ─────────
// 每一页都要看全部单据，一年几千张，每次从资料库搬出来要大半秒。第一次读完就留着，之后存单、删单跟着改。
// 事务真的完成了才改内存；中途出错撤回就不动。另一个分页改了单据，会通知这里重读。
// 拿到的单据是大家共用的，只能看、不能改；要改的请在事务里用 get() 另外读一张
// shortcut: 全部单据都在内存，一万张大约 30MB；真的到好几万张再改成只留最近两年
let rc = null;      // id → 单据（包括已删除的）；null = 还没读
let rcVer = 0;      // 每改一次加 1，算好的东西可以跟着它记住
let rcLoad = null;
let rcBoats = { v: -1, m: null };
const rcWrites = new WeakMap(); // 事务 → 这次写了哪些单据
const wrote = (t) => { if (!rcWrites.has(t)) rcWrites.set(t, new Map()); return rcWrites.get(t); };
const rcTabs = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('suanyuzhang-receipts');
if (rcTabs) rcTabs.onmessage = () => dropReceipts();
function dropReceipts() { rc = null; rcLoad = null; rcVer++; }
function keepReceipts(t) {
  const w = rcWrites.get(t);
  if (!w || (!w.size && !w.drop)) return;
  if (w.drop || w.size > 500) dropReceipts();
  else { rcVer++; if (rc) for (const [id, row] of w) rc.set(id, row); }
  rcTabs?.postMessage(1);
}
export const receiptsVersion = () => rcVer;
async function loadReceipts() {
  while (!rc) {
    rcLoad ||= tx(['receipts'], 'readonly', (t) => getAll(t, 'receipts'));
    const p = rcLoad;
    const rows = await p;
    if (!rc && p === rcLoad) { rc = new Map(rows.map((r) => [r.id, r])); rcLoad = null; } // 读到一半被清掉的不算，重读
  }
  return rc;
}
// 全部单据（包括已删除的）
export const allReceipts = async () => [...(await loadReceipts()).values()];
function rowsOfBoat(boatId) {
  if (rcBoats.v !== rcVer || !rcBoats.m) {
    const m = new Map();
    for (const r of rc.values()) { const a = m.get(r.boatId); if (a) a.push(r); else m.set(r.boatId, [r]); }
    rcBoats = { v: rcVer, m };
  }
  return rcBoats.m.get(boatId) || [];
}
// 一艘船的全部单据（包括已删除的）
export async function receiptsOfBoat(boatId) {
  await loadReceipts();
  return [...rowsOfBoat(boatId)];
}
// 同上，在事务里用：把这个事务刚写的也算进去。boatId 不给 = 全部渔船
export async function boatReceipts(t, boatId) {
  if (!rcWrites.has(t)) { wrote(t); await get(t, 'receipts', ''); } // 先读一次：排在前面的写入都做完、内存也跟上了，才看内存
  if (!rc) return boatId ? getAllByIndex(t, 'receipts', 'boatId', boatId) : getAll(t, 'receipts');
  const w = rcWrites.get(t);
  const rows = boatId ? rowsOfBoat(boatId) : [...rc.values()];
  return w?.size ? [...rows.filter((r) => !w.has(r.id)), ...[...w.values()].filter((r) => !boatId || r.boatId === boatId)] : [...rows];
}

// 单次读取的便捷写法
export const dbGet = (store, key) => tx([store], 'readonly', (t) => get(t, store, key));
export const dbGetAll = (store) => tx([store], 'readonly', (t) => getAll(t, store));

// 严格递增的时间戳：同一毫秒保存两张单也分得出先后
let lastStamp = 0;
export function stamp() {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return lastStamp;
}

// 同步表新行的共同字段
export function newRow(fields) {
  return { ...fields, updatedAt: 0, deleted: 0, syncedAt: null, serverUpdatedAt: null, serverSeq: null, localRevision: 0 };
}

let onWrite = null;
export const setOnWrite = (fn) => { onWrite = fn; };

// 同步表写入一律走这里：标记待上传、本机版本 +1
export function putRow(t, store, row) {
  row.updatedAt = stamp();
  row.syncedAt = null;
  row.localRevision = (row.localRevision || 0) + 1;
  onWrite?.();
  return putRaw(t, store, row);
}

// 读一行 → 交给 fn 修改 → 写回；fn 返回 false 表示不用写
export function updateRow(store, id, fn) {
  return tx([store], 'readwrite', async (t) => {
    const row = await get(t, store, id);
    if (!row) throw new UserError('找不到这笔资料');
    if ((await fn(row, t)) === false) return row;
    await putRow(t, store, row);
    return row;
  });
}

// 上传回执（阶段三用）：只有本机版本没变才清除「待上传」，上传途中又改过就继续排队
export function markSynced(store, id, sentRevision, serverSeq, serverUpdatedAt) {
  return tx([store], 'readwrite', async (t) => {
    const row = await get(t, store, id);
    if (!row) return false;
    row.serverSeq = serverSeq;
    row.serverUpdatedAt = serverUpdatedAt;
    if (row.localRevision === sentRevision) row.syncedAt = Date.now();
    await putRaw(t, store, row);
    return row.syncedAt !== null;
  });
}

// ───────── 设定 / 本机键值 ─────────
export const getSettings = () => dbGet('settings', 'main');

export function saveSettings(patch) {
  return tx(['settings'], 'readwrite', async (t) => {
    const cur = (await get(t, 'settings', 'main')) || {
      id: 'main', session: null, account: null, email: null, name: null, loginName: null, lastBoatId: null, lastBackupAt: null, lastPhotoExport: {},
      readOnly: 0, pinHash: null, pinSalt: null,
    };
    const row = { ...cur, ...patch, updatedAt: Date.now() };
    await putRaw(t, 'settings', row);
    return row;
  });
}

export const getMeta = async (key) => (await dbGet('meta', key))?.value;
export const setMeta = (key, value) => tx(['meta'], 'readwrite', (t) => putRaw(t, 'meta', { key, value }));
export const delMeta = (key) => tx(['meta'], 'readwrite', (t) => delRaw(t, 'meta', key));

export async function countLocal() {
  return {
    receipts: (await allReceipts()).filter((r) => !r.deleted).length,
    photos: await tx(['photos'], 'readonly', (t) => req(S(t, 'photos').count())),
  };
}

// 照片：某个索引里没有的那些 id（空的不会进索引，所以「没进索引」= 那一格是空的）。只读 id，不读图档
async function photoKeysWithout(t, index) {
  const has = new Set(await req(S(t, 'photos').index(index).getAllKeys()));
  return (await req(S(t, 'photos').getAllKeys())).filter((id) => !has.has(id));
}

// 待上传笔数
export async function countPending() {
  const dirty = (rows) => rows.filter((r) => r.syncedAt === null).length;
  const rest = await tx(['boats', 'items', 'photos'], 'readonly', async (t) =>
    dirty(await getAll(t, 'boats')) + dirty(await getAll(t, 'items'))
    + (await req(S(t, 'photos').count())) - (await req(S(t, 'photos').index('syncedAt').count())));
  return rest + dirty(await allReceipts());
}

// 待上传的资料（照片只拿资料，不带图档）
export async function listDirty(store) {
  if (store === 'receipts') return (await allReceipts()).filter((r) => r.syncedAt === null);
  return tx([store], 'readonly', async (t) => {
    if (store !== 'photos') return (await getAll(t, store)).filter((r) => r.syncedAt === null);
    const out = [];
    for (const id of await photoKeysWithout(t, 'syncedAt')) {
      const { data, ...meta } = await get(t, 'photos', id); // 一张张读，不会一次全部进内存
      out.push(meta);
    }
    return out;
  });
}

// 资料已经在云端、图档还没传到 Drive 的照片 id
export function photosToUpload(max) {
  return tx(['photos'], 'readonly', async (t) => {
    const ids = [];
    for (const id of await photoKeysWithout(t, 'cloudFileId')) {
      const p = await get(t, 'photos', id);
      if (p.data && p.serverSeq != null) ids.push(id);
      if (ids.length >= max) break;
    }
    return ids;
  });
}

// 本机没有图档、云端有的照片 id
export const photosToDownload = (max) => tx(['photos'], 'readonly', (t) =>
  req(S(t, 'photos').index('noImg').getAllKeys('cloud', Number.isFinite(max) ? max : undefined)));

// 设定页：本机有图档的照片、云端已存的照片
export const countPhotos = () => tx(['photos'], 'readonly', async (t) => ({
  local: (await req(S(t, 'photos').count())) - (await req(S(t, 'photos').index('noImg').count())),
  cloud: await req(S(t, 'photos').index('cloudFileId').count()),
}));

// 换家庭码：这台手机的资料全部当成新的，下次同步搬进新家庭码
export async function resetSyncState() {
  await tx([...SYNC_STORES, 'meta'], 'readwrite', async (t) => {
    wrote(t).drop = true;
    for (const s of SYNC_STORES) {
      await new Promise((res, rej) => { // 一笔笔改（照片很多时，不能一次全部读进内存）
        const q = S(t, s).openCursor();
        q.onerror = () => rej(q.error);
        q.onsuccess = () => {
          const c = q.result;
          if (!c) return res();
          const r = c.value;
          Object.assign(r, { syncedAt: null, serverSeq: null, serverUpdatedAt: null, localRevision: (r.localRevision || 0) + 1 });
          if (s === 'photos') { r.cloudFileId = null; markImg(r); }
          c.update(r);
          c.continue();
        };
      });
    }
    await delRaw(t, 'meta', 'syncCursor');
  });
}

// 同步冲突：没处理的
export async function listConflicts() {
  return (await dbGetAll('conflicts')).filter((c) => !c.resolved).sort((a, b) => b.at - a.at);
}

// ───────── 资料备份（不含照片）─────────
export async function exportData() {
  const out = { app: 'suanyuzhang', kind: 'data', version: 1, exportedAt: Date.now() };
  await tx(DATA_STORES, 'readonly', async (t) => {
    for (const s of DATA_STORES) out[s] = await getAll(t, s);
  });
  return out; // 故意不含登录凭证：备份文件可能发到聊天里，不能让人拿去登录
}

const isInt = (n) => Number.isInteger(n) && n >= 0;
function validRow(store, r) {
  if (!r || typeof r.id !== 'string' || !r.id || typeof r.updatedAt !== 'number') return false;
  if (r.deleted !== 0 && r.deleted !== 1) return false;
  if (store === 'boats') return typeof r.name === 'string';
  if (store === 'items') return typeof r.name === 'string' && typeof r.boatId === 'string' && Array.isArray(r.aliases);
  if (store === 'receipts') {
    if (typeof r.boatId !== 'string' || !isDateStr(r.date) || !Array.isArray(r.lines)) return false;
    for (const l of r.lines) {
      if (!l || typeof l.itemId !== 'string' || !isInt(l.qtyMilli) || !isInt(l.priceCents)) return false;
      if (l.amountCents !== lineAmount(l.qtyMilli, l.priceCents)) return false; // 金额对不上就不收
    }
    return true;
  }
  return false;
}

// 导入：按「不覆盖较新的资料」合并，绝不整库覆盖。导入后呼叫方要重建推算表
export async function importData(obj) {
  if (!obj || obj.app !== 'suanyuzhang' || obj.kind !== 'data') throw new UserError('这不是算鱼账的资料备份文件');
  const res = { added: 0, updated: 0, skipped: 0 };
  await tx(DATA_STORES, 'readwrite', async (t) => {
    for (const s of DATA_STORES) {
      for (const row of Array.isArray(obj[s]) ? obj[s] : []) {
        if (!validRow(s, row)) { res.skipped++; continue; }
        const cur = await get(t, s, row.id);
        if (cur && cur.updatedAt >= row.updatedAt) { res.skipped++; continue; }
        const r = { ...row, syncedAt: null, localRevision: (cur?.localRevision || 0) + 1, serverSeq: cur?.serverSeq ?? row.serverSeq ?? null };
        if (s === 'receipts') r.totalCents = r.lines.reduce((a, l) => a + l.amountCents, 0);
        await putRaw(t, s, r);
        cur ? res.updated++ : res.added++;
      }
    }
  });
  if (res.added || res.updated) onWrite?.();
  return res;
}

// 每 7 天自动备份一份（不含照片），只留最近 4 份
export async function maybeAutoBackup(force = false) {
  const s = await getSettings();
  if (!s) return false;
  const now = Date.now();
  if (!force && s.lastBackupAt && now - s.lastBackupAt < 7 * DAY) return false;
  const data = await exportData();
  const json = JSON.stringify(data);
  await tx(['backups', 'settings'], 'readwrite', async (t) => {
    await putRaw(t, 'backups', { id: 'b' + now, createdAt: now, json, receipts: data.receipts.filter((r) => !r.deleted).length });
    const all = (await getAll(t, 'backups')).sort((a, b) => b.createdAt - a.createdAt);
    for (const b of all.slice(4)) await delRaw(t, 'backups', b.id); // 旧备份副本，不是用户资料
    const st = await get(t, 'settings', 'main');
    st.lastBackupAt = now;
    await putRaw(t, 'settings', st);
  });
  return true;
}

export async function listBackups() {
  return (await dbGetAll('backups')).sort((a, b) => b.createdAt - a.createdAt);
}

// ───────── 照片备份（按月一个 ZIP）─────────
const extOf = (mime) => ({ 'image/png': '.png', 'image/webp': '.webp' }[mime] || '.jpg');
const safeName = (s) => String(s ?? '').replace(/[\\/:*?"<>|\s]+/g, '').slice(0, 20);
function monthRangeMs(month) {
  const [y, m] = month.split('-').map(Number);
  return [new Date(y, m - 1, 1).getTime(), new Date(y, m, 1).getTime() - 1];
}

// 该月的照片 = 单据日期在该月的照片 + 还没挂到单据、拍照日期在该月的照片
export async function exportPhotosZip(month) {
  const targets = await tx(['receipts', 'photos'], 'readonly', async (t) => {
    const rs = await getAllByIndex(t, 'receipts', 'date', IDBKeyRange.bound(month + '-01', month + '-31'));
    const list = rs.filter((r) => r.photoId).map((r) => ({
      id: r.photoId,
      base: `${r.date}_${safeName(r.boatName)}_单号${safeName(r.no) || '无'}${r.deleted ? '_已删除' : ''}`,
      when: new Date(r.date + 'T12:00:00'),
    }));
    const [lo, hi] = monthRangeMs(month);
    const keys = await req(S(t, 'photos').index('takenAt').getAllKeys(IDBKeyRange.bound(lo, hi)));
    for (const id of keys) if (!list.some((x) => x.id === id)) list.push({ id, base: null, when: null, orphan: true });
    return list;
  });
  const zip = new ZipWriter();
  const manifest = [];
  for (const x of targets) {
    const p = await dbGet('photos', x.id); // 一张一张读，读完就交给 Blob
    if (!p?.data || (x.orphan && p.receiptId)) continue; // 图档还没拿回来的先不放
    const taken = new Date(p.takenAt || Date.now());
    const file = `${x.base || '未存单_' + todayStr(taken)}_${p.id}${extOf(p.mime)}`;
    zip.add(file, new Uint8Array(p.data), x.when || taken);
    const { data, ...meta } = p;
    manifest.push({ ...meta, file });
  }
  if (!manifest.length) return null;
  zip.add('photos.json', new TextEncoder().encode(JSON.stringify({ app: 'suanyuzhang', kind: 'photos', month, photos: manifest })));
  return { blob: zip.finish(), count: manifest.length };
}

// 导入照片 ZIP：本机已经有图档的照片不动，只补没有的（包括只有资料、图档还没拿回来的）
export async function importPhotosZip(buf) {
  let files;
  try { files = readZip(buf); } catch { throw new UserError('这个文件打不开，可能不是算鱼账的照片备份'); }
  const mf = files.find((f) => f.name === 'photos.json');
  let manifest;
  try { manifest = JSON.parse(new TextDecoder().decode(mf.data)); } catch { manifest = null; }
  if (!manifest || manifest.app !== 'suanyuzhang' || manifest.kind !== 'photos') throw new UserError('这不是算鱼账的照片备份文件');
  const byName = new Map(files.map((f) => [f.name, f.data]));
  let added = 0, skipped = 0;
  for (const m of manifest.photos || []) {
    const data = byName.get(m.file);
    if (typeof m.id !== 'string' || !data || data.length !== m.bytes) { skipped++; continue; }
    const ok = await tx(['photos'], 'readwrite', async (t) => {
      const cur = await get(t, 'photos', m.id);
      if (cur?.data) return false;
      if (cur) { // 只补图档，资料和同步状态不动
        Object.assign(cur, { data: data.slice().buffer, bytes: data.length, cloudMissing: 0 });
        await putRaw(t, 'photos', markImg(cur));
        return true;
      }
      const { file, noImg, ...meta } = m;
      await putRaw(t, 'photos', { ...meta, data: data.slice().buffer, syncedAt: null, localRevision: (meta.localRevision || 0) + 1, updatedAt: stamp() });
      return true;
    });
    ok ? added++ : skipped++;
  }
  return { added, skipped };
}
