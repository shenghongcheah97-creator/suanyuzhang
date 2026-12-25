// 【Claude（Anthropic）制作 · 算鱼账 第二阶段】
// ocr.js —— 拍照识别：压缩照片 → 存进本机 → 经 Worker 识别（两个模型各读一次，reads.js 对起来）→ 严格校验 → 变成和手动一样的草稿
// 单价用单上写的；单上没写、或看得很不清楚，才用这条鱼以前的（渔船 + 鱼名 + 单据日期）。
// 跟以前差很多、看不清楚的标黄请她对（规则都在 receipts.js 的 choosePrice、lineIssues）
// 任何一步失败都丢出错误，由页面转去手动输入；照片已经存好的不会丢

import { isConfigured, post } from './sync.js';
import { parseQty, parseMoney, todayStr, addDays, isDateStr, quotaBack } from './calc.js';
import * as db from './db.js';
import * as receipts from './receipts.js';
import * as boats from './boats.js';
import { getPriceAsOf } from './prices.js';
import { cleanFishName, fishKey, fishMarks, mergeReads } from './reads.js';

export { cleanFishName };
const TIMEOUT = 90000; // 云端两个模型一起读三张，最多大约一分钟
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

// 照片上的位置 [上, 左, 下, 右]（0～1000）；不合理就当没有
const boxOk = (b) => (Array.isArray(b) && b.length === 4 && b.every((v) => Number.isInteger(v) && v >= 0 && v <= 1000) && b[0] < b[2] && b[1] < b[3] ? b : null);
const numOf = (v, parse) => ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string' ? parse(String(v)) : null);

// 第二道校验（Worker 已经校验过一次，这里不信任它，再来一次）
// items：这艘船的鱼名（含别名）；回传 [{ item|null, rawText, qtyMilli|null, priceCents|null, confidence, parts, partsMilli, also … }]
//   also = 两次读的不一样的地方（另一次读的）：{ qtyMilli, priceCents, fish: { item, rawText }, struck, only }
export function validateOcr(data, items) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.lines)) throw new Error('格式不对');
  if (!data.lines.length || data.lines.length > MAX_LINES) throw new Error('行数不对');
  const byText = new Map(), byKey = new Map();
  for (const it of items) byText.set(it.name, it);
  for (const it of items) for (const a of it.aliases || []) if (!byText.has(a.text)) byText.set(a.text, it);
  for (const [text, it] of byText) if (!byKey.has(fishKey(text))) byKey.set(fishKey(text), it); // 「(大)双牙」「大双牙」一样
  // 单上的字 → 哪条鱼。exact：写的就是这条鱼的名字或别名；不是的话，是识别「猜」它最像这条鱼（单上「日月」配成「白月」）
  const find = (x) => {
    const rawText = typeof x.rawText === 'string' ? x.rawText.trim().slice(0, 20) : '', word = cleanFishName(rawText);
    const hit = word ? byText.get(word) || byKey.get(fishKey(word)) : null;
    if (hit) return { item: hit, exact: true, rawText };
    const item = byText.get(typeof x.matchedItemName === 'string' ? x.matchedItemName.trim() : '') || null;
    // 图上有等级或大小记号（A目力、小利仔、各里③），却配到没有这个记号的鱼 → 不算：价钱不同，要她自己选或新增
    return { item: item && [...fishMarks(word)].every((c) => item.name.includes(c)) ? item : null, exact: false, rawText };
  };
  const fishOf = (l) => {
    const a = find(l);
    if (!l.also?.name) return a;
    const b = find(l.also.name);
    // 两次都是同一条鱼，不用问。只有一次是认得的鱼也要问：新的船清单里没有「目孔」，另一次看成「圆利」刚好有，就会悄悄存错
    if (a.item && a.item === b.item) return b.exact && !a.exact ? b : a;
    if (!a.item && !b.item && fishKey(a.rawText) === fishKey(b.rawText)) return a;
    const [x, y] = !a.item && b.item ? [b, a] : [a, b];
    return { ...x, fish: { item: y.item, rawText: y.rawText } };
  };
  return data.lines.map((l) => {
    if (!l || typeof l !== 'object' || Array.isArray(l)) throw new Error('格式不对');
    const { item, exact, rawText, fish } = fishOf(l), also = fish ? { fish } : {};
    // 两次读的数字：先用前面那个；一次看不清就用看得清的
    const two = (k, name, parse) => {
      const v = numOf(l[k], parse), w = l.also && k in l.also ? numOf(l.also[k], parse) : v;
      if (v !== w) also[name] = v == null ? v : w;
      return v ?? w;
    };
    const qtyMilli = two('qty', 'qtyMilli', parseQty), priceCents = two('price', 'priceCents', parseMoney); // 小数太多位、0、太大都变成空，要她自己填
    if (l.also?.struck === true) also.struck = 1;
    if (l.also?.only === true) also.only = 1;
    const partsMilli = partsSum(l.parts);
    return {
      item, rawText, qtyMilli, priceCents,
      nameGuess: !!item && !exact && !!cleanFishName(rawText), // 标黄请她对一下
      confidence: CONF.includes(l.confidence) ? l.confidence : 'low',
      dot: l.dot === true, // 数量有写小数点
      parts: partsMilli != null ? l.parts.map(Number) : null,
      partsMilli,
      row: Number.isInteger(l.row) && l.row >= 1 && l.row <= 50 ? l.row : null, // 单上第几行
      box: boxOk(l.box), // 数量和单价在照片上哪里
      writtenAmountCents: cents(l.writtenAmount), // 船家已经写在单上的金额
      struck: l.struck === true, // 单上整行划掉的
      ...(Object.keys(also).length ? { also } : {}),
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

// 单上写的「日/月」→ YYYY-MM-DD；读不到、不合理就是 null
function slipDay(text, year, today) {
  const m = typeof text === 'string' ? /^(\d{1,2})\/(\d{1,2})$/.exec(text) : null;
  if (!m) return null;
  const [d, mo] = [Number(m[1]), Number(m[2])], y = Number(today.slice(0, 4));
  const make = (yy) => `${yy}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const real = (s) => { const t = new Date(s + 'T12:00:00'); return isDateStr(s) && t.getMonth() + 1 === mo && t.getDate() === d; };
  // 单上写的年份（26 = 2026）：五年内、又不是以后的才信，不然当成没写
  const yr = Number.isInteger(year) ? (year < 100 ? 2000 + year : year) : null;
  if (yr && yr > y - 5 && real(make(yr)) && make(yr) <= addDays(today, 1)) return make(yr);
  if (mo < 1 || mo > 12 || !real(make(y))) return null;
  const near = make(y) > addDays(today, 1) ? y - 1 : y; // 还没到的日子 = 去年的单（例如一月看十二月的单）
  return real(make(near)) ? make(near) : null;
}
// 单上印的单号、写的日期、船名 → 草稿用的；读不到就是 null。no2、date2、boat2 = 另一次读的不一样
export function slipMeta(data, today = todayStr()) {
  const noOf = (v) => (typeof v === 'string' && /^\d{1,9}$/.test(v) ? v : null);
  const boatOf = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 20) || null : null);
  const dayOf = (v) => slipDay(v, data?.year, today), also = data?.also || {}, thisYear = (v) => slipDay(v, null, today);
  const pair = (of, a, b) => { const x = of(a), y = of(b); return [x ?? y, x && y && x !== y ? y : null]; };
  const [no, no2] = pair(noOf, data?.slipNo, also.slipNo), [date, other] = pair(dayOf, data?.date, also.date), [boat, boat2] = pair(boatOf, data?.boat, also.boat);
  // 照单上的年份是一年多以前：多半是写错（一月还写旧的年份）或看错。两个年份都留着，看前后的单号、或问她
  const [recent] = pair(thisYear, data?.date, also.date), date2 = other || (date && recent !== date ? recent : null);
  return {
    no, date, boat, style: slipStyleFrom(data?.style), writtenTotalCents: cents(data?.writtenTotal),
    ...(no2 ? { no2 } : {}), ...(date2 ? { date2 } : {}), ...(boat2 ? { boat2 } : {}), ...(also.writtenTotal ? { total2: cents(also.writtenTotal) } : {}),
    ...(data?.solo ? { solo: 1 } : {}), ...(boxOk(data?.dateBox) ? { dateBox: data.dateBox } : {}), ...(boxOk(data?.totalBox) ? { totalBox: data.totalBox } : {}),
  };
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

// 识别给了每一行「数量 + 单价」在哪里，可是常常越往下越偏，最多偏一行：照着单上印的格线拉准
//   先找照片斜多少（横线叠得最齐的那个斜度），再让头、尾各移一点点，找到每条线都压在印的线上的位置
//   最后看数量那一栏：读到的每一行都有字、最后一行的下面没有字，行号才算对；不对就回传 null，宁可不写在照片上
// ask = { rows 每一行在单上第几行, boxes 每一行的位置, amountCol, qtyCol, totalBox }（位置都是 0～1000）
// 回传 { v: 2, rows 每一行「银额」的格子, total 总计的格子, q 数量那一栏从哪里开始, t 往右 1 掉下多少 }
export async function fitRows(blob, { rows, boxes, amountCol, qtyCol, totalBox }) {
  const ls = rows.map((row, i) => ({ row, box: boxes[i] })), first = ls[0]?.row, last = ls.at(-1)?.row, n = last - first;
  if (!(n > 0) || !ls.every((l, i) => Number.isInteger(l.row) && l.box && (!i || l.row > ls[i - 1].row)) || !(amountCol?.[1] > Math.min(...boxes.map((b) => b[1])) + 50)) return null;
  const bmp = await createImageBitmap(blob), W = bmp.width, H = bmp.height, X = W / 1000, Y = H / 1000;
  const mid = (a) => [...a].sort((x, y) => x - y)[a.length >> 1], cy = (l) => ((l.box[0] + l.box[2]) / 2) * Y;
  const h0 = mid(ls.flatMap((a, i) => ls.slice(i + 1).map((b) => (cy(b) - cy(a)) / (b.row - a.row)))), y0 = mid(ls.map((l) => cy(l) - h0 * (l.row - first)));
  if (!(h0 > 8)) { bmp.close(); return null; }
  // 照片的一条（左 x0 到右 x1）有多亮，横的缩成 w 点
  const shot = (x0, x1, w) => {
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = H;
    const g = cv.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, x0, 0, x1 - x0, H, 0, 0, w, H);
    const px = g.getImageData(0, 0, w, H).data, lum = new Float32Array(H * w);
    for (let i = 0; i < lum.length; i++) lum[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
    return lum;
  };
  const k = Math.max(3, Math.round(h0 * 0.12)); // 线和字都很细：比两边 k 点外都深才算；影子的边只有一边亮，不会算进去
  // ── 横线 ──
  const N = 48, L = Math.max(0, Math.min(...ls.map((l) => l.box[1])) - 20) * X, R = amountCol[1] * X, per = (R - L) / N, xm = (L + R) / 2;
  const lum = shot(L, R, N), D = new Float32Array(H * N);
  for (let y = k; y < H - k; y++) for (let x = 0; x < N; x++) D[y * N + x] = Math.max(0, Math.min(40, Math.min(lum[(y - k) * N + x], lum[(y + k) * N + x]) - lum[y * N + x]));
  const along = (t, a = 0, b = N, from = 0, to = H) => { // 照这个斜度，每一排有多像一条线（只看第 a～b 点、第 from～to 排）
    const P = new Float32Array(H);
    for (let x = a; x < b; x++) {
      const dy = Math.round(t * (x + 0.5 - N / 2) * per);
      for (let y = Math.max(from, -dy); y < Math.min(to, H - dy); y++) P[y] += D[(y + dy) * N + x] / (b - a);
    }
    return P;
  };
  let best = null;
  const tryTilt = (t) => { const e = along(t, 0, N, Math.max(0, Math.round(y0 - h0 * 2)), Math.min(H, Math.round(y0 + h0 * (n + 2)))).reduce((s, v) => s + v * v, 0); if (!best || e > best.e) best = { t, e }; };
  for (let i = -12; i <= 12; i++) tryTilt(i / 100);
  for (const s of [0.005, 0.0025]) { const { t } = best; tryTilt(t - s); tryTilt(t + s); }
  const { t } = best, P = along(t), at = (y) => { const i = Math.round(y); return Math.max(P[i - 1] || 0, P[i] || 0, P[i + 1] || 0); };
  await new Promise((r) => setTimeout(r, 0)); // 让画面先动一下
  // ── 头移 a 行、尾移 b 行 ── 最合的那个，再留一个差了一整行的：有时两个差不多，要看有没有字才知道是哪个
  const fits = [];
  for (let a = -0.6; a <= 0.601; a += 0.05) for (let b = Math.max(-1.3, a - 1.2); b <= Math.min(1.301, a + 1.2); b += 0.05) {
    let on = 0, off = 0;
    for (let r = 0; r <= n + 1; r++) { const y = y0 + h0 * (r + a + ((b - a) * r) / n); on += at(y - h0 / 2); if (r <= n) off += at(y); }
    const s = on / (n + 2) - off / (n + 1) - 0.06 * (Math.abs(a) + Math.abs(b) / 2);
    fits.push({ s, a, b, on: on / (n + 2) });
  }
  fits.sort((p, q) => q.s - p.s);
  let h, strong, edge; // 一行多高、多深才算线、edge[r] = 第 r 行的下边
  const place = ({ a, b, on }) => {
    h = h0 * (1 + (b - a) / n); strong = on * 0.35; edge = [];
    for (let r = first - 1; r <= last + 1; r++) { // 每一条线再靠到附近最深的那一排：纸有折、有弯
      const y = y0 + h0 * a + h * (r - first + 0.5);
      let m = strong;
      edge[r] = y;
      for (let i = Math.round(y - h * 0.22); i <= y + h * 0.22; i++) { const v = (P[i] || 0) - Math.abs(i - y) * 0.02; if (v > m) { m = v; edge[r] = i; } }
    }
  };
  // ── 有没有字 ──
  const qc = qtyCol?.[0] < qtyCol?.[1] ? qtyCol : [mid(ls.map((l) => l.box[1])), mid(ls.map((l) => (l.box[1] + l.box[3]) / 2))];
  const qw = (qc[1] - qc[0]) * X, w = Math.max(8, Math.round(qw * 0.76)), ql = qc[0] * X + qw * 0.12, Q = shot(ql, ql + w, w), dq = t * (ql + w / 2 - xm);
  const dark = (y, x) => { const m = Math.min(Q[y * w + x - k], Q[y * w + x + k]); return m - Q[y * w + x] > m * 0.14; };
  const inked = (r) => {
    const a = Math.round(edge[r - 1] + dq), b = Math.round(edge[r] + dq), pad = Math.round((b - a) * 0.22), wall = new Uint8Array(w);
    for (let x = k + 1; x < w - k - 1; x++) { // 从这一行的顶到底都有的，是印的直线，不是字
      let c = 0;
      for (let y = a + 2; y < b - 2; y++) if (dark(y, x) || dark(y, x - 1) || dark(y, x + 1)) c++;
      if (c > (b - a - 4) * 0.85) wall.fill(1, Math.max(0, x - 2), x + 3);
    }
    let c = 0, all = 0;
    for (let y = a + pad; y < b - pad; y++) for (let x = k; x < w - k; x++) { all++; if (!wall[x] && dark(y, x)) c++; }
    return c > all * 0.015;
  };
  const sure = [fits[0], fits.find((f) => Math.abs(f.a + f.b - fits[0].a - fits[0].b) > 1 && f.s > fits[0].s / 2)].some((f) => {
    if (f) place(f);
    return f && ls.every((l) => inked(l.row)) && !inked(last + 1);
  });
  if (!sure) { bmp.close(); return null; }
  // ── 「银额」左边的直线（识别给的常常差一点，会盖到单价）、总计的格子 ──
  const wide = Math.round(140 * X), vl = Math.max(0, amountCol[0] * X - wide / 2), V = shot(vl, vl + wide, wide), yc = (edge[first - 1] + edge[last]) / 2;
  const upright = (x0, s, a, b) => { // 从 a 到 b，这一条直的有多像线
    let c = 0, m = 0;
    for (let y = Math.round(a); y < b; y += 4) {
      const x = Math.round(x0 + s * (y - yc));
      m++;
      if (x >= k && x < wide - k) c += Math.max(0, Math.min(40, Math.min(V[y * wide + x - k], V[y * wide + x + k]) - V[y * wide + x]));
    }
    return c / m;
  };
  let wall = { x: amountCol[0] * X - vl, s: 0, v: strong };
  const lean = (s) => { for (let x = k; x < wide - k; x++) { const v = upright(x, s, edge[first - 1], edge[last]) - Math.abs(x - wide / 2) * 0.02; if (v > wall.v) wall = { x, s, v }; } };
  for (let i = -4; i <= 12; i += 2) lean(i / 100);
  { const { s } = wall; lean(s - 0.01); lean(s + 0.01); }
  bmp.close();
  const drop = t * (((amountCol[0] + amountCol[1]) / 2) * X - xm), width = amountCol[1] - amountCol[0];
  const left = (a, b) => { // 纸会弯：每一行再往右找一下那条直线（往左会找到单价的「0」，盖住单价）
    let m = strong, x = wall.x;
    for (let i = wall.x; i <= wall.x + h * 0.8; i++) { const v = upright(i, wall.s, a, b) - (i - wall.x) * 0.2; if (v > m) { m = v; x = i; } }
    return (vl + x + wall.s * ((a + b) / 2 - yc)) / X;
  };
  const box = (y0, x0, y1, x1) => [(y0 + drop) / Y, x0, (y1 + drop) / Y, Math.min(1000, x1)].map((v) => Math.round(v * 10) / 10);
  const cell = (y0, y1) => { const x = left(y0, y1); return box(y0, x, y1, x + width); };
  let total = totalBox || null;
  if (total) { // 总计的格子接在表格下面：它的底线只在银额那一栏，不会横过数量栏
    const split = Math.max(4, Math.min(N - 4, Math.round((amountCol[0] * X - L) / per))), PA = along(t, split + 1), PB = along(t, 0, split - 1), c = cy({ box: total }) - drop;
    const seen = [];
    for (let y = Math.round(Math.max(edge[last], c - h * 2.5)); y < c + h * 2.5; y++) if (PA[y] > strong && PA[y] >= (PA[y - 1] || 0) && PA[y] > (PA[y + 1] || 0) && y - (seen.at(-1)?.y ?? -99) > h * 0.3) seen.push({ y, table: Math.max(...PB.slice(y - 3, y + 4)) > PA[y] * 0.11 });
    const i = seen.findIndex((s, i) => i && !s.table && seen[i - 1].table && s.y - seen[i - 1].y > h * 0.6 && s.y - seen[i - 1].y < h * 2.2);
    if (i > 0) total = box(seen[i - 1].y, total[1], seen[i].y, total[3]);
  }
  return { v: 2, rows: Array.from({ length: last }, (_, i) => (i + 1 < first ? null : cell(edge[i], edge[i + 1]))), total, q: qtyCol?.[0] ?? null, t: Math.round(t * (W / H) * 1e4) / 1e4 };
}

// 拍照单：量好照片上的格子（给「照片上写金额」、核对时看那一行的照片用）
// ask = 识别给的栏位 + 每一行在单上第几行、在照片上哪里：{ amountCol, qtyCol, totalBox, rows, boxes }；量不准就回传 null
export async function measureGrid(photoId, ask) {
  if (!photoId || !ask?.amountCol) return null;
  const p = await db.dbGet('photos', photoId);
  if (!p?.data) return null;
  const blob = new Blob([p.data], { type: p.mime || 'image/jpeg' });
  if (ask.boxes) return fitRows(blob, ask);
  const founds = []; // 旧的云端没有给每一行的位置：手机自己从头找
  for (const mode of ['dark', 'faint']) {
    founds.push(await findAmountRows(blob, ask.amountCol, ask.totalBox, ask.qtyCol, mode).catch(() => null));
    await new Promise((r) => setTimeout(r, 0)); // 让画面先动一下，不要一直卡着
  }
  const ok = pickGrid(founds, ask.rows);
  return ok ? { v: 2, rows: ok.rows, total: ok.total, q: ask.qtyCol?.[0] ?? null } : null; // v 2 = 每一行都对过，才准写在照片上；q = 数量那一栏从左边哪里开始
}
export const gridAsk = (d, raw) => (raw?.amountCol ? { amountCol: raw.amountCol, qtyCol: raw.qtyCol || null, totalBox: raw.totalBox || null, rows: d.lines.map((l) => l.row), boxes: d.lines.every((l) => l.box) ? d.lines.map((l) => l.box) : null } : null);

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

// 呼叫 Worker：一次送几张照片，每张两个模型各读一次。回传 { reads: [每张照片读到的几次], busy }（还没对应到哪艘船的鱼）
// busy：比较准的模型太忙没有答，过一下再送会比较准；skip：已经答过的模型，不用再问
// 家庭码由 sync.post 放进 POST body；识别次数用完时，错误里带白话中文（e.userMessage）
let oldCloud = false; // 云端还没换新版：它只会读第一张、只读一次
export async function readSlips(blobs, items, skip = []) {
  const [image, ...more] = await Promise.all(blobs.map(blobToBase64));
  const out = await post('/ocr', {
    mime: 'image/jpeg', image, more, skip,
    candidates: items.slice(0, 300).map((i) => ({ name: i.name, aliases: (i.aliases || []).slice(0, 30).map((a) => a.text) })), // Worker 的上限
  }, TIMEOUT);
  oldCloud = !Array.isArray(out?.slips);
  return oldCloud ? { reads: [[out]] } : { reads: blobs.map((_, i) => out.slips[i]?.reads || []), busy: out.busy };
}

// ───────── 一次拍很多张：待核对清单（存在 meta.photoQueue，只在这台手机）─────────
// 每张：{ photoId, status: waiting|working|done|failed, raw: 几次读的合起来, error, addedAt }
// 比较准的模型太忙：{ reads 手上读到的几次, waits 等过几次, after 几点再认 }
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
// 整批核对：几张草稿一次写进清单（刚刚被拿掉、已经存好的那几张不会跑回来）
export const setQueueDrafts = (drafts) => {
  const by = new Map(drafts.map((d) => [d.photoId, d]));
  return editQueue((q) => q.map((x) => (by.has(x.photoId) ? { ...x, draft: by.get(x.photoId) } : x)));
};
// 核对到一半先去做别张：改过的留在清单那一张上面，下次打开接着做。照片已经不在清单里就回传 false
export async function parkDraft(d) {
  if (!d?.photoId || !(await getQueue()).some((x) => x.photoId === d.photoId)) return false;
  await setQueueItem(d.photoId, { draft: d });
  return true;
}
export const retryQueue = (photoId) => setQueueItem(photoId, { status: 'waiting', error: null, tries: 0, raw: null, draft: null, bad: 0, reads: null, waits: 0, after: 0 });
const readDone = (reads) => ({ status: 'done', raw: mergeReads(reads), reads: null, after: 0 });
// 她说「不等了」：已经读到一次的先拿来用（会请她整张对一下）
export const useReads = () => editQueue((q) => q.map((x) => (x.status === 'waiting' && x.reads?.length ? { ...x, ...readDone(x.reads) } : x)));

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

// 背景一组组认：一组最多 3 张，同时最多两组
// 没网、连不上：照片留着排队，不算试过；有网就接着认（App 打开、切回来、网络恢复都会叫 processQueue）
// 今天的免费次数用完：记住几点恢复，到时候自己接着认
// 比较准的模型太忙：手上有的先留着，过 1 分钟、再过 3 分钟各再认一次，几次读到的合起来对；还是不行才用手上的（什么都没读到就每 10 分钟再试）
const PAUSE_KEY = 'ocrPauseUntil';
export const queuePause = async () => { const t = (await db.getMeta(PAUSE_KEY)) || 0; return t > Date.now() ? t : 0; };
export const pace = { group: 3, bytes: 800000, jobs: 2, gap: 13000, waits: [60000, 180000] }; // 几张一组、一组多大；同时几组、至少隔几毫秒（Google 免费版每分钟 5 次）；太忙时隔多久再认
const due = (x) => x.status === 'waiting' && !(x.after > Date.now());
let queueBusy = false, lastStart = 0, wake = null, retryTimer = 0;
const later = (onChange, ms) => { clearTimeout(retryTimer); retryTimer = setTimeout(() => processQueue(onChange), ms); };
export async function processQueue(onChange, { force = false } = {}) {
  if (!isConfigured()) return;
  if (force) { await db.delMeta(PAUSE_KEY); await editQueue((q) => q.map((x) => (x.after ? { ...x, after: 0 } : x))); }
  if (queueBusy) { wake?.(); return; } // 已经在认：叫它看一下有没有新的
  queueBusy = true;
  const jobs = new Set();
  let stop = false;
  try {
    for (;;) {
      const pause = await queuePause();
      if (pause) later(onChange, Math.min(pause - Date.now() + 60000, 3600000));
      if (!pause && !stop && navigator.onLine && jobs.size < (oldCloud ? 1 : pace.jobs) && (await getQueue()).some(due)) {
        if (!oldCloud) await new Promise((r) => setTimeout(r, Math.max(0, lastStart + pace.gap - Date.now())));
        const group = await takeGroup();
        if (!group.length) continue;
        lastStart = Date.now();
        onChange?.();
        const job = readGroup(group, onChange).then((halt) => { stop ||= halt; }).finally(() => jobs.delete(job));
        jobs.add(job);
      } else if (jobs.size) await Promise.race([...jobs, new Promise((r) => { wake = r; })]);
      else break;
    }
    const next = Math.min(...(await getQueue()).filter((x) => x.status === 'waiting' && x.after > Date.now()).map((x) => x.after));
    if (next < Infinity) later(onChange, next - Date.now() + 100);
  } finally {
    queueBusy = false;
    wake = null;
  }
}
// 拿下一组，标成「正在认」。认失败过的单独认，免得一张坏的拖累别张
async function takeGroup() {
  const out = [];
  let bytes = 0;
  for (const x of await getQueue()) {
    if (!due(x)) continue;
    if (out.length >= (oldCloud ? 1 : pace.group) || (out.length && (x.tries || out[0].tries))) break;
    const photo = await db.dbGet('photos', x.photoId), size = photo?.data?.byteLength || 0;
    if (out.length && bytes + size > pace.bytes) break;
    bytes += size;
    out.push({ ...x, photo });
  }
  const ids = new Set(out.map((x) => x.photoId));
  if (out.length) await editQueue((q) => q.map((x) => (ids.has(x.photoId) ? { ...x, status: 'working' } : x)));
  return out;
}
// 认一组；回传 true = 先不要再认了（没网、要重新登录、今天次数用完）
async function readGroup(group, onChange) {
  const back = (x, patch = {}) => setQueueItem(x.photoId, { status: 'waiting', ...patch });
  const canWait = (x) => (x.waits || 0) < pace.waits.length;
  const hold = (x, reads) => back(x, { reads, waits: (x.waits || 0) + 1, after: Date.now() + (pace.waits[x.waits || 0] || 600000) });
  const miss = (x, max, error = null) => { // 再试（下次单独认）；试够了就给她手动
    if (x.reads?.length) return setQueueItem(x.photoId, readDone(x.reads));
    const tries = (x.tries || 0) + 1;
    return tries < max && !error ? back(x, { tries }) : setQueueItem(x.photoId, { status: 'failed', error, tries });
  };
  const left = new Set(group); // 还没有结果的
  try {
    const have = group.filter((x) => x.photo?.data);
    for (const x of group) if (!x.photo?.data) { left.delete(x); await miss(x, 1); }
    if (!have.length) return false;
    const skip = (have[0].reads || []).map((r) => r.by).filter((by) => have.every((x) => x.reads?.some((r) => r.by === by)));
    const { reads, busy } = await readSlips(have.map((x) => new Blob([x.photo.data], { type: 'image/jpeg' })), await allBoatItems(), skip);
    for (const [i, x] of have.entries()) {
      const all = [...(x.reads || []), ...(reads[i] || [])], raw = mergeReads(all);
      if (i >= reads.length) await back(x); // 旧版云端只读了第一张
      else if (raw?.turn && !x.turned && (raw.turnSure || x.photo.width > x.photo.height) && !(await hasDraft(x.photoId))) await turnPhoto(x, raw.turn);
      else if ((!raw || raw.solo) && busy && canWait(x)) await hold(x, all);
      else if (!raw) await miss(x, 2);
      else await setQueueItem(x.photoId, readDone(all));
      left.delete(x);
    }
  } catch (e) {
    const quota = e.code === 'google_quota' || e.code === 'quota';
    if (quota || e.code === 'login' || e instanceof TypeError) { // 次数用完、连不上：不算试过，全部先排着
      if (quota) await db.setMeta(PAUSE_KEY, quotaBack().at);
      else if (e instanceof TypeError && navigator.onLine && group.length > 1) pace.group = group.length - 1; // 有网却连不上：可能一次送太多（云端算不完、讯号弱），下次少送一张，不要一直送同一组
      for (const x of left) await (quota && x.reads?.length ? miss(x, 0) : back(x));
      later(onChange, quota ? 3600000 : 60000);
      return true;
    }
    for (const x of left) await (e.code === 'busy' && (canWait(x) || !x.reads?.length) ? hold(x, x.reads || null) : miss(x, 3, e.userMessage || null)); // 有白话原因的不再试
  } finally { onChange?.(); }
  return false;
}
// 她等不及，已经对着这张照片在输入了：照片不要换掉
const hasDraft = async (photoId) => (await receipts.loadDraft())?.photoId === photoId || (await getQueue()).some((x) => x.photoId === photoId && x.draft);
// 照片拍横了、拍倒了：字会认错很多。转正存成新的一张，再认一次（只转一次）
async function turnPhoto(x, deg) {
  const bmp = await createImageBitmap(new Blob([x.photo.data], { type: 'image/jpeg' })), cv = document.createElement('canvas');
  [cv.width, cv.height] = deg === 180 ? [bmp.width, bmp.height] : [bmp.height, bmp.width];
  const g = cv.getContext('2d');
  g.translate(cv.width / 2, cv.height / 2);
  g.rotate((deg * Math.PI) / 180);
  g.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
  bmp.close?.();
  const blob = await new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error('转不了'))), 'image/jpeg', 0.9));
  const photoId = await savePhoto({ blob, width: cv.width, height: cv.height, shotAt: x.photo.shotAt });
  await editQueue((q) => q.map((y) => (y.photoId === x.photoId ? { ...y, photoId, turned: 1, status: 'waiting', reads: null, after: 0 } : y)));
  await db.updateRow('photos', x.photoId, (p) => { p.deleted = 1; });
}

// App 打开时：上次认到一半被关掉的，重新排队；第 38 版以前认好的只认过一次字，记下来，核对时请她整张对一下
export async function resumeQueue(onChange) {
  const once = [], solo = (x) => ({ ...x, solo: 1 });
  await editQueue((q) => q.map((x) => {
    if (x.status === 'working') return { ...x, status: 'waiting' };
    if (!x.raw || x.raw.solo || 'turnSure' in x.raw) return x;
    once.push(x.photoId);
    return { ...x, raw: solo(x.raw), draft: x.draft && solo(x.draft) };
  }));
  const d = once.length ? await receipts.loadDraft() : null;
  if (once.includes(d?.photoId)) await receipts.saveDraft(solo(d));
  processQueue(onChange);
}

// 识别结果 → 草稿（和手动开单同一种草稿，同一个开单页）
export async function toDraft(boat, photoId, ocrLines, meta = {}) {
  const d = await receipts.newDraft(boat, 'photo', photoId);
  // 日期：每张照片各自读。单上读到就用（请她对一下）；读不到就一定要她自己选，不再自动当成今天
  // （以前读不到就填今天，同一天拍了好几天的单，全部变成同一天）。照片本身的拍摄日期只当参考给她点
  if (meta.date) { d.date = meta.date; d.dateFromPhoto = true; }
  else { d.dateUnset = true; d.shotDate = await photoShotDate(photoId); }
  if (meta.no) { d.no = meta.no; d.noFromPhoto = true; }
  for (const k of ['date2', 'no2', 'solo', 'dateBox', 'totalBox']) if (meta[k]) d[k] = meta[k];
  d.slipStyle = meta.style || boat.slipStyle || null;
  const usual = await receipts.usualQty(boat.id);
  // 别行都写了单价、偏偏这行没写：多半是小计或划掉的行，不能悄悄拿以前的价钱算进去
  const priced = ocrLines.filter((o) => o.priceCents != null && !o.struck).length;
  const hists = await Promise.all(ocrLines.map((o) => (o.item ? getPriceAsOf(boat.id, o.item.id, d.date) : null)));
  // 分等级的鱼（各里①②、大毛中毛）：单上的价钱离这个等级上次的价很远，却跟另一个等级的差不多 → 那个字多半看错了，问她是哪一种
  const items = await boats.listItems(boat.id), kind = (n) => fishKey(n).split('|')[1];
  const likeOther = async (o, hist) => {
    const p = o.priceCents, near = (a, b, part) => Math.abs(a - b) * part <= b;
    if (!hist || !p || near(p, hist, 4) || (o.also && 'priceCents' in o.also)) return null;
    for (const item of items) {
      const h = item.id !== o.item.id && kind(item.name) === kind(o.item.name) && (await getPriceAsOf(boat.id, item.id, d.date))?.priceCents;
      if (h && near(p, h, 10)) return { item, rawText: item.name };
    }
    return null;
  };
  for (const [i, o] of ocrLines.entries()) {
    const hist = hists[i]?.priceCents ?? null;
    const { priceCents, priceSrc } = receipts.choosePrice(o.priceCents, hist, o.confidence);
    const item = o.item || { id: null, name: o.rawText || '没认出' }, { fish = await likeOther(o, hist), ...also } = o.also || {};
    if (fish) also.fish = { itemId: fish.item?.id ?? null, itemName: fish.item?.name || cleanFishName(fish.rawText), rawText: fish.rawText };
    d.lines.push(receipts.settle(receipts.makeLine(item, o.qtyMilli, priceCents, {
      rawText: o.rawText || null, ocrItemId: o.item?.id ?? null, confidence: o.confidence, checked: false,
      ...(o.nameGuess ? { nameGuess: 1 } : {}),
      photoPriceCents: o.priceCents, priceSrc, histCents: hist, usual: usual.get(o.item?.id) || null,
      ...(o.priceCents == null && priced * 2 >= ocrLines.length ? { blankPrice: 1 } : {}),
      parts: o.parts || null, partsMilli: o.partsMilli ?? null, // 篮子重量加起来跟数量不一样就标黄
      row: o.row ?? null, box: o.box || null, writtenAmountCents: o.writtenAmountCents ?? null,
      ...(o.struck ? { aside: 1, struck: 1 } : {}), // 划掉的行：列出来给她看，不算钱
      ...(Object.keys(also).length ? { also } : {}),
    })));
  }
  receipts.markSubtotals(d.lines);
  const sum = d.lines.reduce((s, l) => s + receipts.amountOf(l), 0), total = [meta.writtenTotalCents, meta.total2].find((v) => v === sum) ?? meta.writtenTotalCents;
  if (total != null) d.writtenTotalCents = total;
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
