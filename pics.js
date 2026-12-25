// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// pics.js —— 发给船家的东西：一张单的图（写好金额的照片，或跟纸单一样的表格）、月结的图和 PDF
// 全部在手机里自己画，不用网络

import { showRM, formatRM, formatQty, lineAmount, sumTotal, formatDateCN } from './calc.js';
import * as db from './db.js';
import * as ocr from './ocr.js';
import { photoUrl, photoGridOk, slipRows, allLines } from './common.js';

const FONT = '"PingFang SC","Noto Sans CJK SC","Noto Sans SC","Microsoft YaHei",sans-serif';
const W = 1080, PAGE_H = 1527, M = 48; // 一页 = A4 的比例，WhatsApp 压小了字还看得清楚
const canvas = (w, h) => {
  const c = document.createElement('canvas');
  Object.assign(c, { width: Math.round(w), height: Math.round(h) });
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.textBaseline = 'middle';
  return [c, g];
};
const jpegOf = (c) => new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new db.UserError('做不出图，请再试一次'))), 'image/jpeg', 0.9));
// 写字：太长就缩小，还是放不下就用 … 收尾
function text(g, s, x, y, { size = 34, bold = false, align = 'left', max = Infinity, color = '#1a1a1a' } = {}) {
  const font = (n) => { g.font = `${bold ? 700 : 400} ${n}px ${FONT}`; };
  s = String(s);
  font(size);
  while (g.measureText(s).width > max && size > 20) font(--size);
  while (g.measureText(s).width > max && s.length > 1) s = s.slice(0, -2) + '…';
  g.fillStyle = color;
  g.textAlign = align;
  g.fillText(s, x, y);
}
const cleanFile = (s) => String(s).replace(/[\\/:*?"<>|\s]+/g, '-');

// ═════════ 一张单 ═════════
// mode：photo 金额写在照片上（格子都量准的才行）/ table 画成表格；没说就看哪种可以
export async function slipFiles(list, mode = 'photo') {
  const out = [];
  for (const r of list) {
    const url = mode === 'photo' && photoGridOk(r) ? await photoUrl(r.photoId) : null;
    const c = (url && await photoPic(r, url).catch(() => null)) || tablePic(r, await boatStyle(r));
    out.push(new File([await jpegOf(c)], `${r.date}-${cleanFile(r.boatName)}-${cleanFile(r.no || '单')}.jpg`, { type: 'image/jpeg' }));
    c.width = c.height = 0; // 马上还掉内存：一次可能做几十张
  }
  return out;
}
const boatStyle = async (r) => r.slipStyle || (await db.dbGet('boats', r.boatId))?.slipStyle || ocr.DEFAULT_SLIP_STYLE;

async function photoPic(r, url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight)), [c, g] = canvas(img.naturalWidth * k, img.naturalHeight * k);
  g.drawImage(img, 0, 0, c.width, c.height);
  const put = (box, cents, total) => {
    const [y0, x0, y1, x1] = [box[0] * c.height, box[1] * c.width, box[2] * c.height, box[3] * c.width].map((v) => v / 1000), hh = y1 - y0;
    g.fillStyle = total ? 'rgba(255,241,166,.92)' : 'rgba(255,250,220,.86)';
    g.fillRect(x0, y0 + hh * 0.06, x1 - x0, hh * 0.88);
    text(g, showRM(cents), x1 - (x1 - x0) * 0.05, (y0 + y1) / 2 + hh * 0.03, { size: Math.round(hh * 0.66), bold: true, align: 'right', max: (x1 - x0) * 0.92, color: '#0b3a9b' });
  };
  let miss = false;
  for (const l of r.lines) {
    const b = Number.isInteger(l.row) ? r.grid.rows[l.row - 1] : null;
    if (!b) { miss = true; break; }
    put(b, lineAmount(l.qtyMilli, l.priceCents));
  }
  if (miss || !r.grid.total) return null; // 后来加的行照片上没有位置，写上去总数会对不起来：改画表格
  put(r.grid.total, sumTotal(r.lines), true);
  return c;
}

function tablePic(r, st) {
  const lines = allLines(r), rows = slipRows(lines).filter((x) => x.idx != null), H = 66, top = 214;
  const cols = [M, M + 64, 520, 662, 804, W - M]; // 行、摘要、数量、价目、银额 的左右边；银额要放得下 12,345.60
  const room = (i) => cols[i + 1] - cols[i] - 24;
  const [c, g] = canvas(W, top + H * (rows.length + 2) + M);
  text(g, r.boatName, M, 78, { size: 60, bold: true, max: 600 });
  text(g, `单号 ${r.no || '—'}`, W - M, 62, { size: 40, bold: true, align: 'right', max: 380 });
  text(g, formatDateCN(r.date), W - M, 122, { size: 36, align: 'right' });
  const y = (i) => top + H * i;
  g.fillStyle = st.headerBg;
  g.fillRect(cols[0], y(0), cols[5] - cols[0], H);
  ['行', '摘要', '数量', '价目', '银额'].forEach((t, i) => text(g, t, (cols[i] + cols[i + 1]) / 2, y(0) + H / 2, { size: 32, bold: true, align: 'center', color: st.headerText }));
  rows.forEach(({ no, idx }, i) => {
    const l = lines[idx], mid = y(i + 1) + H / 2, color = l.aside ? '#999' : '#1a1a1a';
    text(g, no, (cols[0] + cols[1]) / 2, mid, { size: 26, align: 'center', color: '#777' });
    const kg = (l.parts || []).join('-'), two = kg.length > 17; // 篓数多：公斤写上面，鱼名写下面，不会被切掉
    if (two) text(g, kg, cols[1] + 14, mid - 17, { size: 26, max: room(1), color });
    text(g, (kg && !two ? kg + '　' : '') + l.itemName, cols[1] + 14, two ? mid + 14 : mid, { size: two ? 32 : 38, max: room(1), color });
    text(g, l.qtyMilli ? formatQty(l.qtyMilli) : '', cols[3] - 14, mid, { size: 38, align: 'right', max: room(2), color });
    text(g, l.priceCents ? formatRM(l.priceCents) : '', cols[4] - 14, mid, { size: 38, align: 'right', max: room(3), color });
    text(g, l.aside ? '不算' : showRM(lineAmount(l.qtyMilli, l.priceCents)), cols[5] - 14, mid, { size: 40, bold: !l.aside, align: 'right', max: room(4), color });
  });
  const end = y(rows.length + 1);
  g.fillStyle = '#fff6d6';
  g.fillRect(cols[0], end, cols[5] - cols[0], H);
  text(g, '总计', cols[4] - 14, end + H / 2, { size: 38, bold: true, align: 'right' });
  text(g, showRM(sumTotal(r.lines)), cols[5] - 14, end + H / 2, { size: 44, bold: true, align: 'right', max: room(4) });
  g.strokeStyle = st.line;
  g.lineWidth = 2;
  g.beginPath();
  for (let i = 0; i <= rows.length + 2; i++) { g.moveTo(cols[0], y(i)); g.lineTo(cols[5], y(i)); }
  cols.forEach((x, i) => { g.moveTo(x, y(0)); g.lineTo(x, i > 0 && i < 4 ? end : end + H); });
  g.stroke();
  return c;
}

// ═════════ 月结 ═════════
// x = month.js 的 monthData；很多单就分几页。pdf = 每页一张图的 PDF 文件
export async function monthFiles(x, owed, entryText, pdf = false) {
  const kg = (r) => r.lines.reduce((s, l) => s + (l.qtyMilli || 0), 0);
  const blocks = [
    { h: 70, head: ['日期', '单号', '公斤', '金额'] },
    ...x.list.map((r) => ({ h: 66, row: [formatDateCN(r.date), r.no || '—', formatQty(kg(r)), showRM(r.totalCents)] })),
    { h: 90, sum: [`鱼钱　${x.count} 张单　${formatQty(x.qty)} 公斤`, showRM(x.total)] },
    ...x.ledger.map((e) => ({ h: 72, sum: [`${formatDateCN(e.date)}　${entryText(e)}`, `− ${showRM(e.cents)}`], soft: true })),
    { h: 124, big: owed },
  ];
  const pages = [[]];
  let y = 150;
  for (const b of blocks) {
    if (y + b.h > PAGE_H - 70) { pages.push([]); y = 150; }
    pages[pages.length - 1].push([y, b]);
    y += b.h;
  }
  const X = [M, 330, 600, W - M], files = [], jpegs = [], name = cleanFile(x.title);
  for (let i = 0; i < pages.length; i++) {
    const last = pages[i][pages[i].length - 1];
    const [c, g] = canvas(W, pdf ? PAGE_H : Math.min(PAGE_H, last[0] + last[1].h + 70)); // 单子少：图不用拖一大截空白
    text(g, x.title, M, 82, { size: 54, bold: true, max: W - M * 2 - (pages.length > 1 ? 120 : 0) });
    if (pages.length > 1) text(g, `${i + 1} / ${pages.length}`, W - M, 82, { size: 30, align: 'right', color: '#777' });
    for (const [top, b] of pages[i]) {
      const mid = top + b.h / 2, line = (at, w, color) => { g.fillStyle = color; g.fillRect(M, at, W - M * 2, w); };
      if (b.head) { g.fillStyle = '#e4eff9'; g.fillRect(M, top, W - M * 2, b.h); }
      const cells = b.head || b.row;
      if (cells) {
        const o = { size: b.head ? 38 : 46, bold: !!b.head };
        text(g, cells[0], X[0] + 12, mid, o);
        text(g, cells[1], X[1], mid, { ...o, max: 250 });
        text(g, cells[2], X[2] + 170, mid, { ...o, align: 'right' });
        text(g, cells[3], X[3] - 12, mid, { ...o, bold: true, align: 'right' });
        line(top + b.h - 1, 1, '#d5dbe3');
      } else if (b.sum) {
        if (!b.soft) line(top, 3, '#1a1a1a');
        text(g, b.sum[0], X[0] + 12, mid, { size: 44, max: 660, color: b.soft ? '#444' : '#1a1a1a' });
        text(g, b.sum[1], X[3] - 12, mid, { size: b.soft ? 46 : 52, bold: true, align: 'right' });
      } else {
        g.fillStyle = '#fff1a6';
        g.fillRect(M, top + 12, W - M * 2, b.h - 16);
        text(g, b.big, W / 2, mid + 4, { size: 62, bold: true, align: 'center', max: W - M * 2 - 20 });
      }
    }
    const blob = await jpegOf(c);
    if (pdf) jpegs.push({ bytes: new Uint8Array(await blob.arrayBuffer()), w: c.width, h: c.height });
    else files.push(new File([blob], `${name}${pages.length > 1 ? `-${i + 1}` : ''}.jpg`, { type: 'image/jpeg' }));
    c.width = c.height = 0;
  }
  return pdf ? [new File([pdfOf(jpegs)], `${name}.pdf`, { type: 'application/pdf' })] : files;
}

// 最简单的 PDF：每页 A4 放一张 JPEG（照格式一段一段写，最后写每一段从第几个字节开始）
export function pdfOf(jpegs) {
  const enc = new TextEncoder(), parts = [], at = [];
  let pos = 0;
  const put = (...xs) => { for (const x of xs) { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); pos += b.length; } };
  const obj = (n, ...body) => { at[n] = pos; put(`${n} 0 obj\n`, ...body, '\nendobj\n'); };
  put('%PDF-1.4\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Count ${jpegs.length} /Kids [${jpegs.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] >>`);
  jpegs.forEach((j, i) => {
    const n = 3 + i * 3, draw = 'q 595 0 0 842 0 0 cm /I Do Q';
    obj(n, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /I ${n + 1} 0 R >> >> /Contents ${n + 2} 0 R >>`);
    obj(n + 1, `<< /Type /XObject /Subtype /Image /Width ${j.w} /Height ${j.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${j.bytes.length} >>\nstream\n`, j.bytes, '\nendstream');
    obj(n + 2, `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
  });
  const xref = pos, size = at.length;
  put(`xref\n0 ${size}\n0000000000 65535 f \n${at.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}
