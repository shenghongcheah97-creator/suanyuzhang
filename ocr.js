// 【Claude（Anthropic）制作 · 算鱼账 第二阶段】
// ocr.js —— 拍照识别：压缩照片 → 存进本机 → 经 Worker 识别 → 严格校验 → 变成和手动一样的草稿
// 单价用单上写的；单上没写、或看得很不清楚，才用这条鱼以前的（渔船 + 鱼名 + 单据日期）。
// 跟以前差很多、看不清楚的标黄请她对（规则都在 receipts.js 的 choosePrice、lineIssues）
// 任何一步失败都丢出错误，由页面转去手动输入；照片已经存好的不会丢

import { isConfigured, post } from './sync.js';
import { parseQty, parseMoney, todayStr, addDays, isDateStr, quotaBack } from './calc.js';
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
// file 也可以是正在播的相机画面（<video>，连续拍用）
export async function compressImage(file, maxSide = 1600, quality = 0.85) { // 0.85：手写数字边缘清楚一点
  const src = file instanceof HTMLVideoElement ? file : await decode(file);
  const sw = src.videoWidth || src.width || src.naturalWidth;
  const sh = src.videoHeight || src.height || src.naturalHeight;
  const scale = Math.min(1, maxSide / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(src, 0, 0, w, h);
  src.close?.();
  const blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('压缩失败'))), 'image/jpeg', quality));
  const shotAt = file instanceof Blob ? await exifShotAt(file).catch(() => null) : null;
  return { blob, width: w, height: h, shotAt };
}

// 原图 EXIF 里的拍摄时间（DateTimeOriginal，例如 2026:11:20 07:15:02）→ 当地时间的毫秒；没有就 null
// 只读开头 128KB，不用外部套件。WhatsApp 传来的照片通常已经没有这个
export async function exifShotAt(file) {
  const buf = new DataView(await file.slice(0, 131072).arrayBuffer());
  if (buf.byteLength < 4 || buf.getUint16(0) !== 0xffd8) return null;
  let off = 2;
  while (off + 4 <= buf.byteLength) {
    if (buf.getUint8(off) !== 0xff) return null;
    const marker = buf.getUint8(off + 1);
    const len = buf.getUint16(off + 2);
    if (marker === 0xe1 && off + 10 <= buf.byteLength && buf.getUint32(off + 4) === 0x45786966) return readExifDate(buf, off + 10);
    if (marker === 0xda) return null;
    off += 2 + len;
  }
  return null;
}
function readExifDate(v, tiff) {
  if (tiff + 8 > v.byteLength) return null;
  const le = v.getUint16(tiff) === 0x4949;
  const u16 = (o) => v.getUint16(o, le), u32 = (o) => v.getUint32(o, le);
  const tag = (ifd, want) => {
    if (ifd + 2 > v.byteLength) return null;
    const n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (e + 12 > v.byteLength) return null;
      if (u16(e) === want) return e;
    }
    return null;
  };
  const str = (e) => {
    const cnt = u32(e + 4), at = tiff + u32(e + 8);
    if (at + cnt > v.byteLength) return null;
    let s = '';
    for (let i = 0; i < cnt; i++) { const c = v.getUint8(at + i); if (!c) break; s += String.fromCharCode(c); }
    return s;
  };
  const ifd0 = tiff + u32(tiff + 4);
  const sub = tag(ifd0, 0x8769);
  let e = sub ? tag(tiff + u32(sub + 8), 0x9003) : null; // DateTimeOriginal
  if (!e) e = tag(ifd0, 0x0132); // DateTime
  const m = e ? /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(str(e) || '') : null;
  if (!m) return null;
  const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return Number.isFinite(t) && t > Date.UTC(2000, 0, 1) && t < Date.now() + 86400000 ? t : null;
}

// 这张照片的拍摄日期（YYYY-MM-DD）：只有照片自己记了、而且不是今天拍的才回传（今天拍的给不了参考）
export async function photoShotDate(photoId) {
  if (!photoId) return null;
  const p = await db.dbGet('photos', photoId);
  if (!p?.shotAt) return null;
  const s = todayStr(new Date(p.shotAt));
  return s === todayStr() ? null : s;
}

// 照片一拍好就存进本机（还没挂到单据）；识别失败、单没保存，照片都留着
// shotAt：照片本身记的拍摄时间（从相册选的旧照片才有用；压缩前从原图读，压缩后就没有了）
export async function savePhoto({ blob, width, height, shotAt = null }) {
  const data = await blob.arrayBuffer(); // 事务外先读好
  const row = db.newRow({ id: crypto.randomUUID(), receiptId: null, data, mime: 'image/jpeg', width, height, bytes: data.byteLength, takenAt: Date.now(), shotAt, cloudFileId: null });
  await db.tx(['photos'], 'readwrite', (t) => db.putRow(t, 'photos', row));
  return row.id;
}

const blobToBase64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1]);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(blob);
});

// 图上鱼名的原文 → 用来比对的写法：拿掉篮子重量、「(什)」、「(6只)」、空格，Ⓐ / (A) 变成 A
export function cleanFishName(raw) {
  return String(raw ?? '')
    .replace(/^[\d\s\-–—.+]+/, '')
    .replace(/[（(]\s*(什|\d+\s*[只條条尾])\s*[)）]/g, '')
    .replace(/[（(]\s*([A-Za-z])\s*[)）]/g, '$1')
    .replace(/[Ⓐ-Ⓩ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x24b6 + 65))
    .replace(/[ⓐ-ⓩ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x24d0 + 65))
    .replace(/\s+/g, '')
    .trim();
}

// 单上已经写的金额 → 分（可以很大，例如 1212.00）；不合理就是 null
const cents = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1e6 ? Math.round(v * 100) : null);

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
      // 单上写的字不是这条鱼的名字或别名，是识别「猜」它最像这条鱼（例如单上「日月」配成「白月」）：标黄请她对一下
      nameGuess: !!item && !!cleaned && !byText.has(cleaned),
      rawText: raw,
      qtyMilli: numOk(l.qty) ? parseQty(String(l.qty)) : null, // 超过 1 位小数、0、超过 999 都变成空，要她自己填
      priceCents: numOk(l.price) ? parseMoney(String(l.price)) : null, // 超过 2 位小数、超过 999.99 都变成空
      confidence: CONF.includes(l.confidence) ? l.confidence : 'low',
      parts: partsMilli != null ? l.parts.map(Number) : null,
      partsMilli,
      row: Number.isInteger(l.row) && l.row >= 1 && l.row <= 50 ? l.row : null, // 单上第几行
      writtenAmountCents: cents(l.writtenAmount), // 船家已经写在单上的金额
      struck: l.struck === true, // 单上整行划掉的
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

// 单上印的单号、写的日期（日/月，有写年份就用单上的年份）→ 草稿用的单号和 YYYY-MM-DD；读不到就是 null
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
    // 单上写的年份（26 = 2026）：五年内、又不是以后的才信，不然当成没写
    const yr = Number.isInteger(data.year) ? (data.year < 100 ? 2000 + data.year : data.year) : null;
    if (yr && yr > y - 5 && real(make(yr)) && make(yr) <= addDays(today, 1)) date = make(yr);
    else if (mo >= 1 && mo <= 12 && real(make(y))) {
      if (make(y) > addDays(today, 1)) y--; // 还没到的日子 = 去年的单（例如一月看十二月的单）
      date = real(make(y)) ? make(y) : null;
    }
  }
  return { no, date, boat, style: slipStyleFrom(data?.style), writtenTotalCents: cents(data?.writtenTotal) };
}

// ───────── 在照片上找「银额」每一行的格子（用来在照片上直接写金额）─────────
// 识别只负责告诉我们「银额」那一栏大概在左右哪里（这个它读得准）；上下哪一行，由手机自己找照片上印的横线：
// 在那一栏里一横排一横排看，深色点占了大半的就是格线；格线之间一样高的格子，从上往下就是第 1、2、3…行
// 两个要小心的地方（第二批真单试出来的）：
//   表头下面那条线常常是浅色的（蓝线），要用比较松的标准再找一次，不然第 1 行会跟表头并在一起
//   「总计」格子紧接在最后一行下面、一样高，要用识别给的总计位置把它分出来，不能当成一行
// 给了「数量」那一栏的位置，还会看每一行数量格里有没有手写字（inked：有字的是第几行），用来改正识别读错的行号
// 回传 { rows: [[ymin, xmin, ymax, xmax] …]（第 1 行开始，0～1000）, total, inked }；找不到就回传 null
// mode = 'faint'：旧单簿那种淡红线。不看「够不够黑」，看「有没有比上下的纸深一点」，照片斜了也顺着斜的方向找
export async function findAmountRows(blob, col, totalBox = null, qtyCol = null, mode = 'dark') {
  if (!Array.isArray(col) || col.length !== 2 || !(col[0] < col[1])) return null;
  const bmp = await createImageBitmap(blob);
  const W = bmp.width, H = bmp.height;
  const x0 = (col[0] / 1000) * W, x1 = (col[1] / 1000) * W;
  const sx = Math.round(x0 + (x1 - x0) * 0.1), sw = Math.max(12, Math.round((x1 - x0) * 0.8));
  const cv = document.createElement('canvas');
  cv.width = sw; cv.height = H;
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.drawImage(bmp, sx, 0, sw, H, 0, 0, sw, H);
  const px = g.getImageData(0, 0, sw, H).data;
  // 每一横排：这一排的亮度（取比较亮的那些点 = 纸的颜色）
  const rowLum = new Float32Array(H * sw);
  const paper = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    const vals = [];
    for (let x = 0; x < sw; x++) {
      const i = (y * sw + x) * 4;
      const v = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      rowLum[y * sw + x] = v;
      vals.push(v);
    }
    vals.sort((a, b) => a - b);
    paper[y] = vals[Math.floor(vals.length * 0.9)];
  }
  // 纸的亮度取上下 20 排里最亮的（格线那一排本身整排都暗，不能拿它当纸）
  const prof = new Float32Array(H);
  const weak = new Float32Array(H); // 比较松的标准：浅色的线也算
  for (let y = 0; y < H; y++) {
    let p = 0;
    for (let k = Math.max(0, y - 20); k <= Math.min(H - 1, y + 20); k++) p = Math.max(p, paper[k]);
    let dark = 0, light = 0;
    for (let x = 0; x < sw; x++) {
      const v = rowLum[y * sw + x];
      if (v < p * 0.62) dark++;
      if (v < p * 0.82) light++;
    }
    prof[y] = dark / sw;
    weak[y] = light / sw;
  }
  let tilt = 0; // 横线往右每 1 点掉下几点（只有 faint 会量）
  if (mode === 'faint') tilt = faintProfile(rowLum, sw, H, prof, weak);
  // 照片有点斜时格线会占好几排：上下 2 排合起来看
  const lines = [];
  let start = -1;
  for (let y = 0; y <= H; y++) {
    const v = y < H ? Math.max(prof[y], y > 0 ? prof[y - 1] : 0, y + 1 < H ? prof[y + 1] : 0) : 0;
    if (v >= 0.45 && start < 0) start = y;
    if (v < 0.45 && start >= 0) { lines.push((start + y - 1) / 2); start = -1; }
  }
  const merged = lines.filter((y, i) => i === 0 || y - lines[i - 1] > 6);
  const gaps = merged.slice(1).map((y, i) => [merged[i], y]);
  if (gaps.length < 4) return null;
  const hs = gaps.map(([a, b]) => b - a).sort((a, b) => a - b);
  const rowH = hs[Math.floor(hs.length / 2)];
  // 最长一串高度差不多的格子 = 第 1 行到最后一行
  let best = [], cur = [];
  for (const gp of gaps) {
    const hgt = gp[1] - gp[0];
    if (hgt > rowH * 0.7 && hgt < rowH * 1.35) cur.push(gp); else cur = [];
    if (cur.length > best.length) best = [...cur];
  }
  if (best.length < 4) { bmp.close?.(); return null; }
  const n = (v, total) => Math.round((v / total) * 1000);
  const paperOf = ([a, b]) => { let s = 0; for (let y = Math.ceil(a) + 2; y < b - 2; y++) s += paper[y]; return s / Math.max(1, b - a - 4); };
  const bodyPaper = best.map(paperOf).sort((a, b) => a - b)[Math.floor(best.length / 2)];

  // 总计格子：识别给的总计位置落在哪一格，那一格（和它下面的）就不是行
  let total = null;
  let lastBand = false; // 总计是不是拿表格最后一格当的
  if (Array.isArray(totalBox) && totalBox.length === 4) {
    const mid = ((totalBox[0] + totalBox[2]) / 2 / 1000) * H;
    let k = best.findIndex(([a, b]) => mid >= a && mid <= b); // 先找刚好包住的那一格，找不到才放宽一点
    if (k < 0) k = best.findIndex(([a, b]) => mid >= a - rowH * 0.3 && mid <= b + rowH * 0.3);
    if (k >= 1) {
      const at = k >= best.length - 3 ? best.length - 1 : k; // 总计一定在最下面：落在最后三格，多半是差一两行（下面再用数量栏的线确认）
      lastBand = at === best.length - 1;
      total = best[at];
      best = best.slice(0, at);
    } else if (k < 0) {
      const last = best[best.length - 1][1];
      // 落在表格下面不远：总计格子就紧接在最后一行下面（识别给的位置常常偏低，压到签名那里）
      if (mid > last && mid < last + rowH * 4) {
        // 最后一格的底线没有横过数量栏 = 它本身就是总计格子
        const lastIsTotal = Array.isArray(qtyCol) && qtyCol.length === 2 && qtyCol[0] < qtyCol[1] && !qtyLineAt(bmp, W, H, qtyCol, last, rowH);
        total = lastIsTotal ? best.pop() : [last, last + rowH];
      }
    }
  }

  // 总计格子跟最后一行一样高、分不清：看「数量」那一栏 —— 表格每一行的底线都横过数量栏，
  // 总计格子只在右边，它的底线不会横过数量栏。底线横过数量栏 = 这一格其实是最后一行，总计在它下面
  if (lastBand && Array.isArray(qtyCol) && qtyCol.length === 2 && qtyCol[0] < qtyCol[1] && qtyLineAt(bmp, W, H, qtyCol, total[1], rowH)) {
    best.push(total);
    total = [total[1], total[1] + rowH];
  }

  // 表头刚好跟一行一样高时会被算进来：最上面那格底色有颜色（比白纸暗，或明显偏某个颜色），就拿掉
  const tintOf = ([a, b]) => { // 这一格纸的颜色偏多少（蓝 - 红、绿 - 红取大的），不看格线和字
    let s = 0, c = 0;
    for (let y = Math.ceil(a) + 3; y < b - 3; y++) for (let x = 0; x < sw; x++) {
      const i = (y * sw + x) * 4;
      if (rowLum[y * sw + x] < paper[y] * 0.8) continue;
      s += Math.max(px[i + 2] - px[i], px[i + 1] - px[i], px[i] - px[i + 2]);
      c++;
    }
    return c ? s / c : 0;
  };
  const bodyTint = best.map(tintOf).sort((a, b) => a - b)[Math.floor(best.length / 2)];
  while (best.length > 4 && (paperOf(best[0]) < bodyPaper * 0.93 || tintOf(best[0]) > bodyTint + 10)) best.shift();

  // 往上补：表头下面那条浅色的线（下面是白底的格子就是一行，是有颜色的底就是表头了，停）
  for (let step = 0; step < 3; step++) {
    const top = best[0][0];
    let at = -1, max = 0;
    for (let y = Math.max(0, Math.round(top - rowH * 1.35)); y <= top - rowH * 0.65; y++) if (weak[y] > max) { max = weak[y]; at = y; }
    if (at < 0 || max < 0.4 || paperOf([at, top]) < bodyPaper * 0.93) break;
    best.unshift([at, top]);
  }

  // 每一行的数量格里有没有手写字：有字的格子，深色点会比空格子多很多
  let inked = null;
  if (Array.isArray(qtyCol) && qtyCol.length === 2 && qtyCol[0] < qtyCol[1]) {
    const qx = Math.round((qtyCol[0] / 1000) * W), qw = Math.max(12, Math.round(((qtyCol[1] - qtyCol[0]) / 1000) * W));
    const ix = Math.round(qw * 0.12), iw = Math.max(6, Math.round(qw * 0.76));
    const c2 = document.createElement('canvas');
    c2.width = iw; c2.height = H;
    const g2 = c2.getContext('2d', { willReadFrequently: true });
    g2.drawImage(bmp, qx + ix, 0, iw, H, 0, 0, iw, H);
    const q = g2.getImageData(0, 0, iw, H).data;
    const drop = tilt * (qx + qw / 2 - (sx + sw / 2)); // 斜的照片：数量栏那边的格子高一点或低一点
    const ink = best.map(([a, b]) => {
      const y0 = Math.max(0, Math.round(a + (b - a) * 0.22 + drop)), y1 = Math.min(H, Math.round(b - (b - a) * 0.22 + drop));
      const vals = [];
      for (let y = y0; y < y1; y++) for (let x = 0; x < iw; x++) { const i = (y * iw + x) * 4; vals.push(0.299 * q[i] + 0.587 * q[i + 1] + 0.114 * q[i + 2]); }
      if (!vals.length) return 0;
      const sorted = [...vals].sort((m, k) => m - k);
      const pap = sorted[Math.floor(sorted.length * 0.9)];
      return vals.filter((v) => v < pap * (mode === 'faint' ? 0.7 : 0.6)).length / vals.length;
    });
    inked = ink.map((v, i) => (v > 0.025 ? i + 1 : 0)).filter(Boolean);
  }
  // 第 1 格是不是表头：「银额」这一栏表头印了字，下面一格是空的
  const amtInk = ([a, b]) => {
    let d = 0, c = 0;
    for (let y = Math.round(a + (b - a) * 0.22); y < b - (b - a) * 0.22; y++) for (let x = 0; x < sw; x++) { c++; if (rowLum[y * sw + x] < paper[y] * 0.75) d++; }
    return c ? d / c : 0;
  };
  const head = amtInk(best[0]) > 0.02 && amtInk(best[1]) < amtInk(best[0]) * 0.5;
  bmp.close?.();
  return {
    head,
    rows: best.map(([a, b]) => [n(a, H), n(x0, W), n(b, H), n(x1, W)]),
    total: total ? [n(total[0], H), n(x0, W), n(total[1], H), n(x1, W)] : (totalBox || null),
    inked,
  };
}

// 淡的格线：每一点跟它上面、下面几点比，深一点就算；再试几个倾斜角度，取线条最集中的那个。
// 结果写进 prof / weak（每一排有几成的点是线），回传斜度
function faintProfile(rowLum, sw, H, prof, weak) {
  const off = Math.max(3, Math.round(H / 300));
  const hit = new Uint8Array(H * sw);
  for (let y = off; y < H - off; y++) for (let x = 0; x < sw; x++) {
    const i = y * sw + x, v = rowLum[i];
    if (v < 0.95 * Math.min(rowLum[i - off * sw], rowLum[i + off * sw])) hit[i] = 1;
  }
  let best = null;
  for (let k = -12; k <= 12; k++) {
    const slope = k / 100, p = new Float32Array(H);
    let e = 0;
    for (let y = 0; y < H; y++) {
      let c = 0;
      for (let x = 0; x < sw; x++) { const yy = Math.round(y + slope * (x - sw / 2)); if (yy >= 0 && yy < H) c += hit[yy * sw + x]; }
      p[y] = c / sw;
      e += p[y] ** 3;
    }
    if (!best || e > best.e) best = { e, p, slope };
  }
  for (let y = 0; y < H; y++) { prof[y] = best.p[y]; weak[y] = Math.min(1, best.p[y] * 1.3); }
  return best.slope;
}

// 数量栏在 y 这一排附近有没有横的格线（中间 76%，不看左右的竖线）
function qtyLineAt(bmp, W, H, qtyCol, y, rowH) {
  const qx = Math.round((qtyCol[0] / 1000) * W), qw = Math.max(12, Math.round(((qtyCol[1] - qtyCol[0]) / 1000) * W));
  const x0 = qx + Math.round(qw * 0.12), w = Math.max(6, Math.round(qw * 0.76));
  const y0 = Math.max(0, Math.round(y - rowH * 0.45)), h = Math.min(H - y0, Math.round(rowH * 0.9));
  if (h < 6) return false;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const g = cv.getContext('2d', { willReadFrequently: true });
  g.drawImage(bmp, x0, y0, w, h, 0, 0, w, h);
  const px = g.getImageData(0, 0, w, h).data;
  const lum = (i) => 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
  const all = [];
  for (let i = 0; i < px.length; i += 4) all.push(lum(i));
  const paper = [...all].sort((a, b) => a - b)[Math.floor(all.length * 0.9)];
  const near = Math.max(2, Math.round(rowH * 0.15)), mid = y - y0;
  for (let r = Math.max(0, Math.round(mid - near)); r <= Math.min(h - 1, Math.round(mid + near)); r++) {
    let dark = 0;
    for (let x = 0; x < w; x++) if (all[r * w + x] < paper * 0.7) dark++;
    if (dark / w >= 0.5) return true;
  }
  return false;
}

// 拍照单：量好照片上的格子（给「照片上写金额」、核对时看那一行的照片用）
// ask = 识别给的栏位 + 每一行在单上第几行：{ amountCol, qtyCol, totalBox, rows }；量不准就回传 null
export async function measureGrid(photoId, ask) {
  if (!photoId || !ask?.amountCol) return null;
  const p = await db.dbGet('photos', photoId);
  if (!p?.data) return null;
  const blob = new Blob([p.data], { type: p.mime || 'image/jpeg' });
  const founds = [];
  for (const mode of ['dark', 'faint']) {
    founds.push(await findAmountRows(blob, ask.amountCol, ask.totalBox, ask.qtyCol, mode).catch(() => null));
    await new Promise((r) => setTimeout(r, 0)); // 让画面先动一下，不要一直卡着
  }
  const ok = pickGrid(founds, ask.rows);
  return ok ? { v: 2, rows: ok.rows, total: ok.total, q: ask.qtyCol?.[0] ?? null } : null; // v 2 = 每一行都对过，才准写在照片上；q = 数量那一栏从左边哪里开始
}
export const gridAsk = (d, raw) => (raw?.amountCol ? { amountCol: raw.amountCol, qtyCol: raw.qtyCol || null, totalBox: raw.totalBox || null, rows: d.lines.map((l) => l.row) } : null);
export async function measureDraft(d, raw) {
  const grid = await measureGrid(d.photoId, gridAsk(d, raw));
  if (grid) d.grid = grid;
}

// 两种找法挑一个能用的：自己的行号要全对；另一种找法看到的有字行数不能比识别的多
// （比较多 = 这一种少找了最上面一行，或识别漏读了一行，写上去会错行）
export function pickGrid(founds, modelRows) {
  const n = founds.map((f) => (f?.inked?.length || 0) - (f?.head && f.inked?.[0] === 1 ? 1 : 0));
  return founds.find((f, i) => f && n.every((c, k) => k === i || c <= modelRows.length) && alignRows(f, modelRows)) || null;
}

// 识别读的行号 vs 手机看到有手写字的行：
//   每一行都一样 → 可以用
//   每一行都刚好多 1 → 手机把表头当成第 1 行了，拿掉那一格就可以用
//   其他（行数不同、有一行对不上）→ 不能确定，回传 null：宁可不写在照片上，也不要写错行
// found 会被改（拿掉表头那一格）；回传每一行的行号，或 null
export function alignRows(found, modelRows) {
  let ink = found?.inked;
  if (!ink?.length || !modelRows.length || !modelRows.every(Number.isInteger)) return null;
  if (found.head && ink[0] === 1 && ink.length === modelRows.length + 1) ink = ink.slice(1); // 表头「数量」两个字也被当成有字
  const k = ink[0] - modelRows[0];
  if (ink.length !== modelRows.length || k < 0 || k > 1 || (k && ink.length < 2) || !ink.every((r, i) => r - modelRows[i] === k)) return null;
  if (found.rows.length - k < 4) return null;
  found.rows = found.rows.slice(k);
  found.inked = [...modelRows];
  return [...modelRows];
}

// ───────── 纸单的颜色（表头底色、表头字、格线）─────────
export const DEFAULT_SLIP_STYLE = { headerBg: '#dbe9f7', headerText: '#24589a', line: '#2b2b2b' };
const lum = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const isHex = (v) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
// 照片读到的颜色 → 能用的颜色：线在白纸上要看得见，表头的字在表头底色上要看得清楚；读不到的用预设
export function slipStyleFrom(st) {
  if (!st || typeof st !== 'object') return null;
  const out = { ...DEFAULT_SLIP_STYLE };
  if (isHex(st.line) && contrast(st.line, '#ffffff') >= 3) out.line = st.line;
  if (isHex(st.headerBg) && contrast(st.headerBg, '#ffffff') < 3) out.headerBg = st.headerBg; // 表头底色要浅
  if (isHex(st.headerText)) out.headerText = st.headerText;
  if (contrast(out.headerText, out.headerBg) < 4.5) out.headerText = '#1a1a1a';
  return isHex(st.line) || isHex(st.headerBg) || isHex(st.headerText) ? out : null;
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
export const addManyToQueue = (items) => editQueue((q) => {
  const has = new Set(q.map((x) => x.photoId));
  return [...q, ...items.filter((x) => !has.has(x.photoId))];
});
export const removeFromQueue = (photoId) => editQueue((q) => q.filter((x) => x.photoId !== photoId));
export const removeManyFromQueue = (ids) => {
  const set = new Set(ids);
  return editQueue((q) => q.filter((x) => !set.has(x.photoId)));
};
export const setQueueItem = (photoId, patch) => editQueue((q) => q.map((x) => (x.photoId === photoId ? { ...x, ...patch } : x)));
// 核对到一半先去做别张：改过的留在清单那一张上面，下次打开接着做。照片已经不在清单里就回传 false
export async function parkDraft(d) {
  if (!d?.photoId || !(await getQueue()).some((x) => x.photoId === d.photoId)) return false;
  await setQueueItem(d.photoId, { draft: d });
  return true;
}
export const retryQueue = (photoId) => setQueueItem(photoId, { status: 'waiting', error: null, tries: 0, raw: null, draft: null });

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
// 没网、连不上：照片留着排队，不算试过；有网就接着认（App 打开、切回来、网络恢复都会叫 processQueue）
// 今天的免费次数用完：记住几点恢复，到时候自己接着认
const PAUSE_KEY = 'ocrPauseUntil';
export const queuePause = async () => { const t = (await db.getMeta(PAUSE_KEY)) || 0; return t > Date.now() ? t : 0; };
let queueBusy = false;
let retryTimer = 0;
const later = (onChange, ms) => { clearTimeout(retryTimer); retryTimer = setTimeout(() => processQueue(onChange), ms); };
export async function processQueue(onChange, { force = false } = {}) {
  if (queueBusy || !isConfigured()) return;
  queueBusy = true;
  try {
    if (force) await db.delMeta(PAUSE_KEY);
    const pause = await queuePause();
    if (pause) { later(onChange, Math.min(pause - Date.now() + 60000, 3600000)); return; }
    for (;;) {
      if (!navigator.onLine) break;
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
        if (e.code === 'google_quota' || e.code === 'quota') { // 次数用完：这张和后面的都先排着，不要一张张都失败
          await db.setMeta(PAUSE_KEY, quotaBack().at);
          await setQueueItem(next.photoId, { status: 'waiting' });
          later(onChange, 3600000);
          onChange?.();
          break;
        }
        if (e.code === 'login' || e instanceof TypeError) { // 连不上（没网、要重新登录）：不算试过
          await setQueueItem(next.photoId, { status: 'waiting' });
          later(onChange, 60000);
          onChange?.();
          break;
        }
        const tries = (next.tries || 0) + 1;
        const busy = !e.userMessage && tries < 3; // 有白话原因的不再试
        await setQueueItem(next.photoId, busy ? { status: 'waiting', tries } : { status: 'failed', error: e.userMessage || null, tries });
        if (busy) await new Promise((r) => setTimeout(r, tries * 4000)); // 太塞：等一下再认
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

// 回传 { lines, meta, raw }：每一行 + 单上的单号、日期、船号、颜色 + Worker 原样的结果（量格子用）
export async function recognize(blob, items) {
  const raw = await recognizeRaw(blob, items);
  return { lines: validateOcr(raw, items), meta: slipMeta(raw), raw };
}

// 识别结果 → 草稿（和手动开单同一种草稿，同一个开单页）
export async function toDraft(boat, photoId, ocrLines, meta = {}) {
  const d = await receipts.newDraft(boat, 'photo', photoId);
  // 日期：每张照片各自读。单上读到就用（请她对一下）；读不到就一定要她自己选，不再自动当成今天
  // （以前读不到就填今天，同一天拍了好几天的单，全部变成同一天）。照片本身的拍摄日期只当参考给她点
  if (meta.date) { d.date = meta.date; d.dateFromPhoto = true; }
  else { d.dateUnset = true; d.shotDate = await photoShotDate(photoId); }
  if (meta.no) { d.no = meta.no; d.noFromPhoto = true; }
  d.slipStyle = meta.style || boat.slipStyle || null;
  if (meta.writtenTotalCents != null) d.writtenTotalCents = meta.writtenTotalCents;
  const usual = await receipts.usualQty(boat.id);
  // 别行都写了单价、偏偏这行没写：多半是小计或划掉的行，不能悄悄拿以前的价钱算进去
  const priced = ocrLines.filter((o) => o.priceCents != null && !o.struck).length;
  for (const o of ocrLines) {
    const hist = o.item ? (await getPriceAsOf(boat.id, o.item.id, d.date))?.priceCents ?? null : null;
    const { priceCents, priceSrc } = receipts.choosePrice(o.priceCents, hist, o.confidence);
    const item = o.item || { id: null, name: o.rawText || '没认出' };
    d.lines.push(receipts.makeLine(item, o.qtyMilli, priceCents, {
      rawText: o.rawText || null, ocrItemId: o.item?.id ?? null, confidence: o.confidence, checked: false,
      ...(o.nameGuess ? { nameGuess: 1 } : {}),
      photoPriceCents: o.priceCents, priceSrc, histCents: hist, usual: usual.get(o.item?.id) || null,
      ...(o.priceCents == null && priced * 2 >= ocrLines.length ? { blankPrice: 1 } : {}),
      parts: o.parts || null, partsMilli: o.partsMilli ?? null, // 篮子重量加起来跟数量不一样就标黄
      row: o.row ?? null, writtenAmountCents: o.writtenAmountCents ?? null,
      ...(o.struck ? { aside: 1, struck: 1 } : {}), // 划掉的行：列出来给她看，不算钱
    }));
  }
  receipts.markSubtotals(d.lines);
  return d;
}

// 这张单改成另一艘船：鱼名在新的船里重新找（同名或别名），单价照新的船；单上写的、她自己打的数字不动
// 回传新的船没有的鱼名（页面问她要不要加进去）
export async function moveDraft(d, boat) {
  const items = await boats.listItems(boat.id), usual = await receipts.usualQty(boat.id);
  const missing = [];
  d.boatId = boat.id;
  d.boatName = boat.name;
  for (const l of d.lines) {
    const known = l.itemId ? l.itemName : l.wantName || null; // 已经知道是哪种鱼的
    const item = boats.findItemByText(items, known) || boats.findItemByText(items, l.rawText && cleanFishName(l.rawText));
    if (!item && known) { missing.push(known); l.wantName = known; } else delete l.wantName;
    const hist = item ? (await getPriceAsOf(boat.id, item.id, d.date))?.priceCents ?? null : null;
    if (l.ocrItemId && l.ocrItemId === l.itemId) l.ocrItemId = item?.id ?? null;
    receipts.relinkLine(l, item || { id: null, name: known || l.rawText }, hist, usual.get(item?.id) || null);
  }
  return [...new Set(missing)];
}
