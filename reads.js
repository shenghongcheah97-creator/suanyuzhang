// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// reads.js —— 同一张单，两个模型各读一次：一行行对起来，一样的就信，不一样的记下来问她
// 只算东西，不碰手机、不碰网络（在电脑上量「读错几行」用的也是这一份）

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

// 大小、等级记号：价钱跟着它走，差一个就是另一种鱼
const MARKS = /[A-Z大中小次仔头①-⑳]/g;
export const fishMarks = (raw) => (cleanFishName(raw).match(MARKS) || []).sort().join('');
// 同一种鱼的几种写法变成同一串字：记号写前面、写后面、有没有括号都一样；「目力」写得近像「助」，「咕咕」像「古古」
const keys = new Map(); // 算过的记着：找很像的鱼名时，同一个名字会算很多次
export const fishKey = (raw) => {
  if (!keys.has(raw)) {
    const s = cleanFishName(raw).replace(/[（()）]/g, '').replace(/助/g, '目力').replace(/[咕古吉]{2}/g, '咕');
    keys.set(raw, `${fishMarks(s)}|${s.replace(MARKS, '')}`);
  }
  return keys.get(raw);
};

// 两次读的行对起来：照单上的顺序，选总分最高的配法（有一次漏读、多读一行也对得回来）
function pairUp(a, b) {
  const score = (x, y) => {
    const kx = fishKey(x.rawText), ky = fishKey(y.rawText);
    return (x.row && x.row === y.row ? 2 : 0) + (kx === ky ? 3 : [...kx].some((c) => c !== '|' && ky.includes(c)) ? 1 : 0)
      + (x.qty != null && x.qty === y.qty ? 3 : 0) + (x.price != null && x.price === y.price ? 2 : 0) - 2;
  };
  const best = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0)), from = best.map((r) => [...r]);
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    const c = [best[i - 1][j - 1] + score(a[i - 1], b[j - 1]), best[i - 1][j], best[i][j - 1]];
    from[i][j] = c.indexOf(Math.max(...c));
    best[i][j] = c[from[i][j]];
  }
  const out = [];
  for (let i = a.length, j = b.length; i || j;) {
    const k = i && j ? from[i][j] : i ? 1 : 2;
    out.unshift([k === 2 ? null : a[--i], k === 1 ? null : b[--j]]);
  }
  return out;
}

const same = (x, y) => (x ?? null) === (y ?? null);
// 一行：先用比较准的那次；只差在有没有小数的，先用有小数的（小数点最容易漏看）。另一次读的放在 also，等她选
function mergeLine(x, y) {
  if (!x || !y) return { ...(x || y), also: { only: true } };
  const out = { ...x, confidence: x.confidence === 'low' && y.confidence === 'low' ? 'low' : 'high', dot: !!(x.dot || y.dot) }, also = {};
  for (const k of ['qty', 'price']) {
    const p = x[k] ?? null, q = y[k] ?? null;
    if (same(p, q)) continue;
    const swap = p == null || (q != null && Number.isInteger(p) && !Number.isInteger(q) && Math.floor(q) === p);
    [out[k], also[k]] = swap ? [q, p] : [p, q];
  }
  if (x.rawText !== y.rawText || !same(x.matchedItemName, y.matchedItemName)) also.name = { rawText: y.rawText, matchedItemName: y.matchedItemName ?? null };
  if (!!x.struck !== !!y.struck) { out.struck = false; also.struck = true; }
  for (const k of ['row', 'box', 'parts']) out[k] = x[k] ?? y[k] ?? null;
  // 船家写的金额两次不一样：信跟「数量 × 单价」对得上的那个
  const fits = (v) => v != null && out.qty != null && out.price != null && Math.abs(v - out.qty * out.price) < 0.011;
  out.writtenAmount = [x.writtenAmount, y.writtenAmount].find(fits) ?? x.writtenAmount ?? y.writtenAmount ?? null;
  if (Object.keys(also).length) out.also = also;
  return out;
}

// reads：云端回来的 [{ by 哪个模型, strong, lines, slipNo, date … }]。同一个模型只算一次；比较准的先用，最多用两次
// 回传跟读一次同样格式的一份（后面的步骤不用分两种），不一样的地方在 also；没有一次读得出来就是 null
// solo：只有一次读得出来、或两次都是比较会看错的模型 → 没有对照，不能当成都对
export function mergeReads(reads) {
  const seen = new Set(), list = (reads || []).filter((r) => Array.isArray(r?.lines) && r.lines.length && !(r.by && seen.has(r.by)) && seen.add(r.by)).sort((x, y) => !!y.strong - !!x.strong), [a, b] = list;
  if (!a) return null;
  if (!b) return { ...a, solo: 1 };
  const out = { ...a, lines: pairUp(a.lines, b.lines).map(([x, y]) => mergeLine(x, y)) }, also = {};
  for (const k of ['slipNo', 'date', 'boat', 'writtenTotal']) {
    out[k] = a[k] ?? b[k] ?? null;
    if (a[k] != null && b[k] != null && a[k] !== b[k]) also[k] = b[k];
  }
  out.year = same(a.year, b.year) ? a.year ?? null : a.year == null ? b.year : b.year == null ? a.year : null; // 两次年份不一样：当成没写，用今年
  for (const k of ['style', 'dateBox', 'totalBox', 'amountCol', 'qtyCol']) out[k] = a[k] ?? b[k] ?? null;
  out.turn = a.turn || b.turn || 0; // 照片要转几度才是正的；两次说的不一样就不一定
  out.turnSure = (a.turn || 0) === (b.turn || 0);
  if (Object.keys(also).length) out.also = also;
  if (!list.some((r) => r.strong)) out.solo = 1;
  return out;
}
