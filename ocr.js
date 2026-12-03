// 【Claude（Anthropic）制作 · 算鱼账 第二阶段】
// ocr.js —— 拍照识别：压缩照片 → 存进本机 → 经 Worker 识别 → 严格校验 → 变成和手动一样的草稿
// 单价优先按（渔船 + 鱼名 + 单据日期）从价格历史带出；这条鱼从来没有价钱，才用照片上读到的单价，
// 而且标红（priceFromPhoto），她一定要点开核对才能保存 —— 单价错了最伤
// 任何一步失败都丢出错误，由页面转去手动输入；照片已经存好的不会丢

import { isConfigured, post } from './sync.js';
import { parseQty, parseMoney, todayStr, addDays, isDateStr } from './calc.js';
import * as db from './db.js';
import * as receipts from './receipts.js';
import * as boats from './boats.js';
import { getPriceAsOf } from './prices.js';

const TIMEOUT = 20000; // 原规格 10 秒；2026-11 Google 免费模型太塞，放宽到 20 秒
const MAX_LINES = 60;
const CONF = ['high', 'medium', 'low'];

export const isAvailable = () => isConfigured();

// 读照片：createImageBitmap 按 EXIF 转正；不支持就退回用 <img>（现在的浏览器也会自动转正）
async function decode(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

// 长边缩到 1600px 以内，用 canvas 重画成 JPEG —— 重画后 EXIF（含拍照位置）全部去掉
export async function compressImage(file, maxSide = 1600, quality = 0.85) { // 0.85：手写数字边缘清楚一点
  const src = await decode(file);
  const sw = src.width || src.naturalWidth;
  const sh = src.height || src.naturalHeight;
  const scale = Math.min(1, maxSide / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(src, 0, 0, w, h);
  src.close?.();
  const blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('压缩失败'))), 'image/jpeg', quality));
  return { blob, width: w, height: h };
}

// 照片一拍好就存进本机（还没挂到单据）；识别失败、单没保存，照片都留着
export async function savePhoto({ blob, width, height }) {
  const data = await blob.arrayBuffer(); // 事务外先读好
  const row = db.newRow({ id: crypto.randomUUID(), receiptId: null, data, mime: 'image/jpeg', width, height, bytes: data.byteLength, takenAt: Date.now(), cloudFileId: null });
  await db.tx(['photos'], 'readwrite', (t) => db.putRow(t, 'photos', row));
  return row.id;
}

const blobToBase64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1]);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(blob);
});

// 图上鱼名的原文 → 用来比对的写法：拿掉篮子重量、「(什)」、空格，Ⓐ / (A) 变成 A
export function cleanFishName(raw) {
  return String(raw ?? '')
    .replace(/^[\d\s\-–—.+]+/, '')
    .replace(/[（(]\s*什\s*[)）]/g, '')
    .replace(/[（(]\s*([A-Za-z])\s*[)）]/g, '$1')
    .replace(/[Ⓐ-Ⓩ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x24b6 + 65))
    .replace(/[ⓐ-ⓩ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x24d0 + 65))
    .replace(/\s+/g, '')
    .trim();
}

// 篮子重量 [61, 30] → 加起来的千分之一公斤（91000）；有一个不合理就当没有
function partsSum(parts) {
  if (!Array.isArray(parts) || !parts.length || parts.length > 20) return null;
  let sum = 0;
  for (const x of parts) {
    const v = (typeof x === 'number' || typeof x === 'string') ? parseQty(String(x)) : null;
    if (v == null) return null;
    sum += v;
  }
  return sum;
}

// 第二道校验（Worker 已经校验过一次，这里不信任它，再来一次）
// items：这艘船的鱼名（含别名）；回传 [{ item|null, rawText, qtyMilli|null, priceCents|null, confidence, parts, partsMilli }]
export function validateOcr(data, items) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.lines)) throw new Error('格式不对');
  if (!data.lines.length || data.lines.length > MAX_LINES) throw new Error('行数不对');
  const byText = new Map();
  for (const it of items) byText.set(it.name, it);
  for (const it of items) for (const a of it.aliases || []) if (!byText.has(a.text)) byText.set(a.text, it);
  return data.lines.map((l) => {
    if (!l || typeof l !== 'object' || Array.isArray(l)) throw new Error('格式不对');
    const name = typeof l.matchedItemName === 'string' ? l.matchedItemName.trim() : '';
    const numOk = (v) => (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string';
    const raw = typeof l.rawText === 'string' ? l.rawText.trim().slice(0, 20) : '';
    const partsMilli = partsSum(l.parts);
    const cleaned = cleanFishName(raw);
    let item = byText.get(cleaned) || (name && byText.get(name)) || null;
    // 图上有等级或大小记号（A目力、B目力、小利仔、大目力），却配到没有这个记号的鱼（目力、利仔）→ 不算：
    // 等级、大小不同价钱不同，要她自己选或新增
    const mark = /^[A-Z大中小次]/.test(cleaned) ? cleaned[0] : null;
    if (item && !byText.has(cleaned) && ((mark && !item.name.startsWith(mark)) || /[①-⑳]/.test(cleaned))) item = null;
    return {
      item,
      rawText: raw,
      qtyMilli: numOk(l.qty) ? parseQty(String(l.qty)) : null, // 超过 1 位小数、0、超过 999 都变成空，要她自己填
      priceCents: numOk(l.price) ? parseMoney(String(l.price)) : null, // 超过 2 位小数、超过 999.99 都变成空
      confidence: CONF.includes(l.confidence) ? l.confidence : 'low',
      parts: partsMilli != null ? l.parts.map(Number) : null,
      partsMilli,
    };
  }).reduce((out, l) => {
    // 只有篮子重量、没鱼名没数量的一行：是上一行写不下接过来的，并进上一行
    const prev = out[out.length - 1];
    if (prev && !l.item && l.qtyMilli == null && l.priceCents == null && /^[\d\s\-–—.+]*$/.test(l.rawText) && (l.parts || l.rawText)) {
      const more = l.parts || l.rawText.split(/[^\d.]+/).filter(Boolean).map(Number);
      const merged = [...(prev.parts || []), ...more];
      const sum = partsSum(merged);
      if (sum != null) { prev.parts = merged; prev.partsMilli = sum; }
      return out;
    }
    out.push(l);
    return out;
  }, []);
}

// 单上印的单号、写的日期（日/月）→ 草稿用的单号和 YYYY-MM-DD；读不到就是 null
export function slipMeta(data, today = todayStr()) {
  const no = typeof data?.slipNo === 'string' && /^\d{1,9}$/.test(data.slipNo) ? data.slipNo : null;
  const boat = typeof data?.boat === 'string' ? data.boat.replace(/\s+/g, ' ').trim().slice(0, 20) || null : null;
  let date = null;
  const m = typeof data?.date === 'string' ? /^(\d{1,2})\/(\d{1,2})$/.exec(data.date) : null;
  if (m) {
    const [d, mo] = [Number(m[1]), Number(m[2])];
    let y = Number(today.slice(0, 4));
    const make = (yy) => `${yy}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const real = (s) => { const t = new Date(s + 'T12:00:00'); return isDateStr(s) && t.getMonth() + 1 === mo && t.getDate() === d; };
    if (mo >= 1 && mo <= 12 && real(make(y))) {
      if (make(y) > addDays(today, 1)) y--; // 还没到的日子 = 去年的单（例如一月看十二月的单）
      date = real(make(y)) ? make(y) : null;
    }
  }
  return { no, date, boat };
}

// 呼叫 Worker：20 秒没回来就放弃；回传 Worker 原样的结果（还没对应到哪艘船的鱼）
// 家庭码由 sync.post 放进 POST body；识别次数用完时，错误里带白话中文（e.userMessage）
export async function recognizeRaw(blob, items) {
  return post('/ocr', {
    mime: 'image/jpeg',
    image: await blobToBase64(blob),
    candidates: items.slice(0, 300).map((i) => ({ name: i.name, aliases: (i.aliases || []).slice(0, 30).map((a) => a.text) })), // Worker 的上限
  }, TIMEOUT);
}

// ───────── 一次拍很多张：待核对清单（存在 meta.photoQueue，只在这台手机）─────────
// 每张：{ photoId, status: waiting|working|done|failed, raw: Worker 原样结果, error, addedAt }
const QKEY = 'photoQueue';
function editQueue(fn) {
  return db.tx(['meta'], 'readwrite', async (t) => {
    const q = (await db.get(t, 'meta', QKEY))?.value || [];
    const out = fn(q);
    await db.putRaw(t, 'meta', { key: QKEY, value: out });
    return out;
  });
}
export const getQueue = async () => (await db.getMeta(QKEY)) || [];
export const addToQueue = (photoId, item) => editQueue((q) => (q.some((x) => x.photoId === photoId) ? q
  : [...q, item || { photoId, status: 'waiting', raw: null, error: null, addedAt: Date.now() }]));
export const removeFromQueue = (photoId) => editQueue((q) => q.filter((x) => x.photoId !== photoId));
const setQueueItem = (photoId, patch) => editQueue((q) => q.map((x) => (x.photoId === photoId ? { ...x, ...patch } : x)));
export const retryQueue = (photoId) => setQueueItem(photoId, { status: 'waiting', error: null, tries: 0 });

// 还不知道是哪艘船：用全部渔船的鱼名（同名合并、别名合起来）去认，核对时选了船再对应
async function allBoatItems() {
  const byName = new Map();
  for (const b of await boats.listBoats(false)) {
    for (const it of await boats.listItems(b.id)) {
      const x = byName.get(it.name) || { name: it.name, aliases: [] };
      for (const a of it.aliases) if (!x.aliases.some((y) => y.text === a.text)) x.aliases.push(a);
      byName.set(it.name, x);
    }
  }
  return [...byName.values()];
}

// 背景一张张认；同一时间只跑一个
let queueBusy = false;
export async function processQueue(onChange) {
  if (queueBusy || !isConfigured()) return;
  queueBusy = true;
  try {
    for (;;) {
      const next = (await getQueue()).find((x) => x.status === 'waiting');
      if (!next) break;
      await setQueueItem(next.photoId, { status: 'working' });
      onChange?.();
      try {
        const p = await db.dbGet('photos', next.photoId);
        if (!p?.data) throw new Error('没有照片');
        const raw = await recognizeRaw(new Blob([p.data], { type: 'image/jpeg' }), await allBoatItems());
        if (!raw || !Array.isArray(raw.lines) || !raw.lines.length) throw new Error('认不出');
        await setQueueItem(next.photoId, { status: 'done', raw });
      } catch (e) {
        const tries = (next.tries || 0) + 1;
        const busy = !e.userMessage && tries < 3; // 有白话原因的（例如今天次数用完）不再试
        await setQueueItem(next.photoId, busy ? { status: 'waiting', tries } : { status: 'failed', error: e.userMessage || null, tries });
        if (busy) await new Promise((r) => setTimeout(r, 15000)); // 等一下再认
      }
      onChange?.();
    }
  } finally {
    queueBusy = false;
  }
}

// App 打开时：上次认到一半被关掉的，重新排队
export async function resumeQueue(onChange) {
  await editQueue((q) => q.map((x) => (x.status === 'working' ? { ...x, status: 'waiting' } : x)));
  processQueue(onChange);
}

// 回传 { lines, meta }：每一行 + 单上的单号和日期
export async function recognize(blob, items) {
  const raw = await recognizeRaw(blob, items);
  return { lines: validateOcr(raw, items), meta: slipMeta(raw) };
}

// 识别结果 → 草稿（和手动开单同一种草稿，同一个开单页）
export async function toDraft(boat, photoId, ocrLines, meta = {}) {
  const d = await receipts.newDraft(boat, 'photo', photoId);
  if (meta.date) { d.date = meta.date; d.dateFromPhoto = true; }
  if (meta.no) { d.no = meta.no; d.noFromPhoto = true; }
  for (const o of ocrLines) {
    const hist = o.item ? (await getPriceAsOf(boat.id, o.item.id, d.date))?.priceCents ?? null : null;
    const priceFromPhoto = hist == null && o.priceCents != null;
    const item = o.item || { id: null, name: o.rawText || '没认出' };
    d.lines.push(receipts.makeLine(item, o.qtyMilli, hist ?? o.priceCents, {
      rawText: o.rawText || null, ocrItemId: o.item?.id ?? null, confidence: o.confidence, checked: false, priceFromPhoto,
      photoPriceCents: o.priceCents, // 单上写的单价：跟以前的价钱不同就标红（可能认错鱼，或价钱变了）
      parts: o.parts || null, partsMilli: o.partsMilli ?? null, // 篮子重量加起来跟数量不一样就标红
    }));
  }
  return d;
}
