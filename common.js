// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// common.js —— 每一页都会用到的：现在的状态、照片、长清单、多选、纸单表格、发图、动到已经结清的月份时先问

import {
  h, btn, icon, fill, go, redraw, pageMem, openLayer, confirmDialog, toast, showError, canShareFiles, download,
} from './ui.js';
import { formatRM, showRM, formatQty, lineAmount, sumTotal, todayStr, monthOf, monthShortCN } from './calc.js';
import * as db from './db.js';
import * as boats from './boats.js';
import * as receipts from './receipts.js';
import * as ocr from './ocr.js';

export const APP_VERSION = 41; // 每次上线跟 sw.js 的 VERSION 一起加 1

export const state = {
  settings: null,
  recBoat: null, recMonth: monthOf(todayStr()), recText: '', // 看记录：哪艘船、哪个月、找什么
  monMonth: monthOf(todayStr()), monTab: 'receipts', // 月结：哪个月、按单据或按鱼
  just: [], // 这一批刚存好的单（可以一次全部发给船家）
  autoOpen: false, // 刚拍了一张：认出来就自己打开
};
export const readOnly = () => !!state.settings?.readOnly;
export const refreshSettings = async () => {
  state.settings = await db.getSettings();
  document.documentElement.dataset.font = state.settings?.fontSize || ''; // 字的大小：'' 标准 / l 大 / xl 特大
};

// ───────── 背景更新 ─────────
// 她正在用（开着选单、对话框，或正在打字）：背景不要重画，免得画面跳掉；等她用完再补画
export const busyNow = () => !!document.querySelector('.layer') || !!document.activeElement?.matches?.('input, textarea');
let pending = false;
export function refreshIdle(...pages) {
  if (!pages.includes(location.hash || '#/home')) return;
  if (busyNow()) pending = true; else redraw();
}
export function installIdle() {
  const catchUp = () => setTimeout(() => { if (pending && !busyNow()) { pending = false; redraw(); } }, 0);
  window.addEventListener('layer-closed', catchUp);
  document.addEventListener('focusout', catchUp);
  window.addEventListener('page-change', () => { pending = false; });
}

// 这部手机的名字（设定里可以改）：存单时记下来，修改记录看得出是谁改的
export function deviceLabel() {
  const s = state.settings || {};
  if (s.deviceName) return String(s.deviceName).slice(0, 20);
  const ua = navigator.userAgent;
  return /iPhone|iPad/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android 手机' : '电脑';
}

// ───────── 动到已经结清的月份 ─────────
// run(选项)：先照平常做；那个月结清了就问她，她说要改才改（那个月变回「还没结清」）
// 回传 { out, relock }（relock：撤销时把结清记号标回去）；她说不改就回传 null
export async function withReopen(run) {
  try {
    return { out: await run({}), relock: async () => {} };
  } catch (e) {
    if (!(e instanceof receipts.SettledError)) throw e;
    const names = e.list.map((x) => `${x.boatName} ${monthShortCN(x.month)}`).join('、');
    const ok = await confirmDialog({ title: `${names}已经结清了`, text: '改了以后总数会不一样，要跟船家再算一次。还是要改吗？', ok: '还是要改', cancel: '不改', danger: true });
    if (!ok) return null;
    const out = await run({ reopen: true });
    setTimeout(() => toast(`${names}变回「还没结清」，改完请再结清一次`), 600);
    return { out, relock: () => boats.relock(e.list) };
  }
}

// ───────── 照片 ─────────
// 照片的网址留着用（最多 60 张，最久没看的先放掉）：翻来翻去不用每次重新读
const urls = new Map();
export async function photoUrl(id) {
  if (!id) return null;
  let url = urls.get(id);
  if (url) urls.delete(id);
  else {
    const p = await db.dbGet('photos', id);
    if (!p?.data) return null;
    url = urls.get(id) || URL.createObjectURL(new Blob([p.data], { type: p.mime || 'image/jpeg' }));
  }
  urls.set(id, url);
  if (urls.size > 60) {
    const [old, u] = urls.entries().next().value;
    urls.delete(old);
    URL.revokeObjectURL(u);
  }
  return url;
}

// 看大图：点一下放大 / 缩小，手机上也可以两指放大
export function showPhoto(url) {
  const img = h('img', { src: url, class: 'photo-big', alt: '单据照片', onclick: () => img.classList.toggle('zoom') });
  const close = openLayer([
    h('div', { class: 'photo-scroll' }, img),
    h('div', { class: 'row2' }, btn('放大 / 缩小', () => img.classList.toggle('zoom'), 'plain'), btn('关闭', () => close(), 'primary')),
  ], { full: true, cls: 'photo-layer' });
}

// ───────── 长清单 ─────────
// 先画一屏多，快滑到底之前就接着画（一个月几百张单也不卡，拨得快也不会撞到底）；从里面返回时画回原来的数量，才停得回原来的位置
export function lazyList(items, render, { cls = 'stack', step = 24, root = null, remember = true } = {}) {
  const mem = remember ? pageMem() : {};
  const box = h('div', { class: cls }), end = h('div', { class: 'list-end' });
  let n = 0, io = null;
  const more = (k) => {
    const part = items.slice(n, n + k);
    n += part.length;
    end.before(...part.map(render));
    mem.rows = n;
    if (n >= items.length) { io?.disconnect(); end.remove(); }
  };
  box.append(end);
  const want = Math.max(step, mem.rows || 0);
  more(want);
  if (n < items.length) {
    io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) more(step); }, { root, rootMargin: '3000px 0px' });
    io.observe(end);
  }
  return box;
}

// ───────── 多选 ─────────
// 盖在上面的一层：勾好几个，下面一排按钮一次做完；按返回键只是离开多选
// actions: [{ label: 几个 => 字, icon, cls, run: async 选中的 => true（做好了，关掉） }]
export function multiPick({ title, unit, items, getId, renderItem, actions }) {
  const picked = new Set(), rows = new Map();
  const head = h('h1'), allBtn = btn('', () => {
    const all = picked.size === items.length;
    if (all) picked.clear(); else items.forEach((x) => picked.add(getId(x)));
    rows.forEach((_, id) => paintRow(id));
    paint();
  }, 'plain small-btn');
  const foot = actions.map((a) => {
    const b = btn([icon(a.icon), h('span')], async () => {
      b.disabled = true;
      try { if (await a.run(items.filter((x) => picked.has(getId(x))))) { close(); redraw(); return; } } catch (e) { showError(e); }
      b.disabled = !picked.size;
    }, a.cls);
    return [a, b];
  });
  const paintRow = (id) => {
    const on = picked.has(id), r = rows.get(id);
    r.el.classList.toggle('on', on);
    r.box.classList.toggle('on', on);
    fill(r.box, on ? icon('check') : null);
  };
  const paint = () => {
    head.textContent = `${title}（${picked.size} ${unit}）`;
    allBtn.textContent = picked.size === items.length ? '取消全选' : '全选';
    for (const [a, b] of foot) { b.lastChild.textContent = a.label(picked.size); b.disabled = !picked.size; }
  };
  const list = h('div', { class: 'pick-list' });
  const close = openLayer([
    h('header', { class: 'topbar' }, btn([icon('back'), '返回'], () => close(), 'back'), head, allBtn),
    list,
    h('div', { class: foot.length > 1 ? 'row2' : '' }, foot.map(([, b]) => b)),
  ], { full: true, keep: true, cls: 'pick-layer' });
  list.append(lazyList(items, (x) => {
    const id = getId(x), box = h('span', { class: 'pick-box' });
    const el = h('button', { type: 'button', class: 'pick-row', onclick: () => { picked.has(id) ? picked.delete(id) : picked.add(id); paintRow(id); paint(); } }, box, renderItem(x));
    rows.set(id, { el, box });
    if (picked.has(id)) paintRow(id);
    return el;
  }, { root: list, remember: false }));
  paint();
}

// ───────── 一张单的卡片 ─────────
export function recordCard(r, { dup = false, title = r.boatName, sub = null, onclick = () => go('#/receipt/' + r.id) } = {}) {
  const [, m, d] = r.date.split('-').map(Number);
  const tags = [
    r.editedAt ? h('span', { class: 'tag' }, '改过') : null,
    dup ? h('span', { class: 'tag yellow' }, '单号重复') : null,
    r.auto ? h('span', { class: 'tag' }, '自动存的') : null,
  ].filter(Boolean);
  return h('button', { type: 'button', class: 'rec', onclick },
    h('div', { class: 'rec-date' }, h('b', null, String(d)), h('span', null, `${m}月`)),
    h('div', { class: 'rec-mid' },
      h('div', { class: 'rec-line' }, h('span', { class: 'rec-boat' }, title), h('span', { class: 'rec-amt' }, h('small', null, 'RM '), showRM(r.totalCents))),
      h('div', { class: 'rec-sub' }, sub ?? `单号 ${r.no || '（没填）'}`),
      tags.length ? h('div', { class: 'rec-tags' }, tags) : null));
}
// 卡片下面多一颗按钮（例如「拿回来」）
export const cardWith = (card, button) => h('div', { class: 'rec-act' }, card, button);
export const boatText = (name) => (/^\d+$/.test(name) ? '船\u00a0' + name : name); // 船名常常就是船号：旁边有金额时写「船 5000」，不然会看成 5000 块
export const boatLabel = (b) => b.name + (b.deleted ? '（已删除）' : b.active ? '' : '（已停用）');

// ───────── 一行一行的选单（像手机的设定）─────────
// 左边是什么，右边是现在的样子，点了去改；没有 onclick 就只是给她看
export const listRow = (label, value, onclick, { icon: ic = null, cls = '' } = {}) => h(onclick ? 'button' : 'div', { ...(onclick ? { type: 'button', onclick } : {}), class: 'lr ' + cls },
  ic ? icon(ic) : null, h('span', { class: 'lr-label' }, label), value != null && value !== '' ? h('span', { class: 'lr-val' }, value) : null, onclick ? icon('next') : null);
export const listBox = (...rows) => h('div', { class: 'lr-box' }, rows);

// ═════════ 纸单表格（核对、看单据都用这个）═════════
// 跟纸单一样：白纸、同样的栏位（行 / 摘要 / 数量 / 价目 / 银额）、同样的行号（中间空行也留着）、同样颜色的表头和格线。
// 要抄到纸上的只有银额和总计，所以只有它们是黄底大字；抄写打勾开着时，点银额 = 这行抄好了（变灰）
const COPY_KEY = 'copiedRows';
export const copyOn = () => state.settings?.copyTicks !== 0;
async function getCopied(id) { return new Set(((await db.getMeta(COPY_KEY)) || {})[id] || []); }
async function setCopied(id, set) {
  const m = (await db.getMeta(COPY_KEY)) || {};
  delete m[id]; // 放回最后，超过 200 张单就清掉最旧的打勾记录
  if (set.size) m[id] = [...set];
  const keys = Object.keys(m);
  while (keys.length > 200) delete m[keys.shift()];
  await db.setMeta(COPY_KEY, m);
}

// 每一行放在单上的第几行：识别读到的行号优先；没有的（手动加的）接在后面；至少画 4 行
export function slipRows(lines) {
  const placed = new Map(), used = new Set();
  lines.forEach((l, idx) => { if (Number.isInteger(l.row) && l.row >= 1 && !placed.has(l.row)) { placed.set(l.row, idx); used.add(idx); } });
  let next = Math.max(0, ...placed.keys());
  lines.forEach((l, idx) => { if (!used.has(idx)) placed.set(++next, idx); });
  const last = Math.max(4, ...placed.keys());
  return Array.from({ length: last }, (_, i) => ({ no: i + 1, idx: placed.has(i + 1) ? placed.get(i + 1) : null }));
}
export const allLines = (rec) => (rec.aside?.length ? [...rec.lines, ...rec.aside] : rec.lines); // 存好的单：不算的行另外放
const asideNote = (l) => (l.struck ? '划掉的，不算' : l.autoAside ? '小计，不算' : '不算');

// opts：
//   sure 总计对得上（数字一定读对了）；cur { idx, cell } 现在带她看的那一格；draft 正在核对或修改的单（会标颜色）
//   onCell(第几个, name/qty/price/row)；onHead(boat/no/date)；onLocked 点了要先问要不要改；copyId 抄写打勾用
export async function slipView(rec, { draft = false, sure = false, cur = null, onCell = null, onHead = null, onLocked = null, copyId = null, onChange = () => {} } = {}) {
  const st = rec.slipStyle || ocr.DEFAULT_SLIP_STYLE;
  const copied = copyId && copyOn() ? await getCopied(copyId) : new Set();
  const boat = await boats.getBoat(rec.boatId);
  const lines = allLines(rec);
  const cell = (cls, content, onTap, label) => h('td', { class: cls },
    onTap ? h('button', { type: 'button', class: 'cellbtn', 'aria-label': label, onclick: onTap }, content) : content);
  const tap = (idx, what) => (onCell ? () => onCell(idx, what) : onLocked);
  const tapAmt = (l) => async () => {
    if (!copyId || !copyOn()) return toast('金额是自动算的：数量 × 价目');
    copied.has(l.lineId) ? copied.delete(l.lineId) : copied.add(l.lineId);
    await setCopied(copyId, copied);
    onChange('copy');
  };

  const rows = slipRows(lines).map(({ no, idx }) => {
    if (idx == null) return h('tr', { class: 'blank' }, h('td', { class: 'n' }, String(no)), h('td'), h('td'), h('td'), h('td', { class: 'amt' }));
    const l = lines[idx], fish = l.itemId || !draft ? l.itemName : l.rawText || '没认出';
    if (l.aside) {
      return h('tr', { class: 'aside', 'data-idx': String(idx) },
        h('td', { class: 'n' }, String(no)),
        cell('name', [h('span', { class: 'fish' }, fish), h('span', { class: 'note' }, asideNote(l))], tap(idx, 'row'), '这行要不要算'),
        h('td', { class: 'num' }, l.qtyMilli ? formatQty(l.qtyMilli) : ''), h('td', { class: 'num' }, l.priceCents ? formatRM(l.priceCents) : ''), h('td', { class: 'num amt' }, '—'));
    }
    const issues = draft ? receipts.lineIssues(l, sure) : [];
    const warn = new Set(issues.filter((x) => x.level !== 'weak').map((x) => x.cell));
    const at = cur?.idx === idx ? cur.cell : null;
    const w = (cls, k) => cls + (warn.has(k) ? ' warn' : '') + (at === k ? ' at' : '');
    const done = copied.has(l.lineId);
    // 价目格子下面的小字：跟上次、跟单上写的不一样时写出来，不用点进去就看得到
    const slip = l.photoPriceCents ?? null, hist = l.histCents ?? null;
    const small = !draft || !l.confidence || l.checked || !l.priceCents ? null
      : slip != null && slip !== l.priceCents ? h('span', { class: 'note bad' }, `单上${formatRM(slip)}`)
        : slip == null ? h('span', { class: 'note' }, '上次的价') : hist == null ? h('span', { class: 'note' }, '第一次')
          : hist !== l.priceCents ? h('span', { class: 'note' }, `上次${formatRM(hist)}`) : null;
    return h('tr', { class: [draft ? receipts.lineState(l, sure) : '', done ? 'copied' : '', at ? 'cur' : ''].join(' ').trim(), 'data-idx': String(idx) },
      h('td', { class: 'n' }, done ? icon('check') : String(no)),
      cell(w('name', 'name'), [l.parts?.length ? h('span', { class: 'parts' }, l.parts.join('-')) : null, h('span', { class: 'fish' }, fish)], tap(idx, 'name'), '改鱼名'),
      cell(w('num', 'qty'), l.qtyMilli ? formatQty(l.qtyMilli) : '？', tap(idx, 'qty'), '改数量'),
      cell(w('num', 'price'), l.priceCents ? [formatRM(l.priceCents), small] : '？', tap(idx, 'price'), '改价目'),
      cell(w('num amt', 'amt'), l.qtyMilli && l.priceCents ? showRM(lineAmount(l.qtyMilli, l.priceCents)) : '', tapAmt(l), '抄好了'));
  });

  const field = (cls, text, what) => (onHead ? h('button', { type: 'button', class: 'slip-field ' + cls, onclick: () => onHead(what) }, text) : h('span', { class: 'slip-field ' + cls }, text));
  const unset = draft && rec.dateUnset;
  return h('div', { class: 'slip', style: `--slip-hbg:${st.headerBg};--slip-htext:${st.headerText};--slip-line:${st.line}` },
    h('div', { class: 'slip-head' },
      h('div', { class: 'slip-boat' }, h('span', { class: 'slip-lab' }, '船 '),
        field('boat', [h('span', { class: 'grow' }, boat?.code && boat.code !== rec.boatName ? `${rec.boatName}　${boat.code}` : rec.boatName), onHead ? icon('down') : null], 'boat')),
      h('div', { class: 'slip-right' },
        h('div', null, h('span', { class: 'slip-lab' }, '单号 '), field('no', rec.no || '（没填）', 'no')),
        h('div', null, h('span', { class: 'slip-lab' }, '日期 '), field('date' + (unset ? ' unset' : ''), unset ? '请选' : `${Number(rec.date.slice(8))}/${Number(rec.date.slice(5, 7))}`, 'date')))),
    h('table', { class: 'slip-t' },
      h('colgroup', null, h('col', { class: 'c-n' }), h('col'), h('col', { class: 'c-q' }), h('col', { class: 'c-p' }), h('col', { class: 'c-a' })),
      h('thead', null, h('tr', null, h('th', null, '行'), h('th', null, '摘要'), h('th', null, '数量'), h('th', null, '价目'), h('th', null, '银额'))),
      h('tbody', null, rows),
      h('tfoot', null, h('tr', { class: 'tot' }, h('td', { colspan: '3', class: 'tot-lab' }, '总计'), h('td', { colspan: '2', class: 'num amt' }, showRM(sumTotal(rec.lines)))))));
}

// ═════════ 照片上直接写金额 ═════════
// 不画新表格，直接用她拍的那张单（跟手上的纸一模一样），在每一行的「银额」格子里写上算好的金额
// 格子位置是手机自己量的（rec.grid）；只有每一行都对过的（v 2）才写在照片上：以前存的没对过，可能写错行，只给看表格
export const photoGridOk = (rec) => rec.grid?.v === 2 && !!rec.grid.rows?.length;
async function photoSlipView(rec, { copyId = null, onChange = () => {} } = {}) {
  const url = photoGridOk(rec) ? await photoUrl(rec.photoId) : null;
  if (!url) return null;
  const copied = copyId && copyOn() ? await getCopied(copyId) : new Set();
  const pos = (b) => `top:${b[0] / 10}%;left:${b[1] / 10}%;height:${(b[2] - b[0]) / 10}%;width:${(b[3] - b[1]) / 10}%`;
  const tap = (l) => async () => {
    if (!copyId || !copyOn()) return toast('这是算好的金额，照着写到单上就可以');
    copied.has(l.lineId) ? copied.delete(l.lineId) : copied.add(l.lineId);
    await setCopied(copyId, copied);
    onChange('copy');
  };
  const labels = [], missing = [];
  for (const l of rec.lines) {
    if (l.aside) continue;
    const b = Number.isInteger(l.row) ? rec.grid.rows[l.row - 1] : null;
    if (!b) { missing.push(l); continue; }
    const amt = l.qtyMilli && l.priceCents ? showRM(lineAmount(l.qtyMilli, l.priceCents)) : '？';
    labels.push(h('button', {
      type: 'button', style: pos(b), onclick: tap(l), 'aria-label': `${l.itemName} RM ${amt}`,
      class: 'ov' + (copied.has(l.lineId) ? ' copied' : '') + (receipts.writtenDiffers(l) ? ' diff' : ''),
    }, copied.has(l.lineId) ? [icon('check'), amt] : amt));
  }
  const total = rec.grid.total ? h('div', { class: 'ov total', style: pos(rec.grid.total) }, showRM(sumTotal(rec.lines))) : null;
  const img = h('img', { src: url, alt: '单据照片' });
  const box = h('div', { class: 'ph-slip' }, img, labels, total);
  const fit = () => box.querySelectorAll('.ov').forEach((el) => { el.style.fontSize = Math.max(11, Math.round(el.clientHeight * 0.62)) + 'px'; }); // 字的大小跟着格子的高度
  img.addEventListener('load', fit);
  const zoomBtn = btn([icon('search'), '放大看'], () => {
    box.classList.toggle('zoom');
    zoomBtn.lastChild.textContent = box.classList.contains('zoom') ? '缩小' : '放大看';
    requestAnimationFrame(fit);
  }, 'plain');
  return h('div', { class: 'stack' },
    h('div', { class: 'ph-scroll' }, box),
    zoomBtn,
    missing.length ? h('div', { class: 'hint' }, `照片上没有位置的（后来加的）：${missing.map((l) => `${l.itemName} RM ${showRM(l.amountCents)}`).join('、')}`) : null);
}

// 表格 / 照片上：两种看法可以换；有照片格子的单才有「照片上」。getOpts() 每次重画时再拿，才会是最新的
const slipModeMem = {};
export function slipPanel(rec, getOpts, page, defaultMode) {
  const wrap = h('div', { class: 'stack' });
  let mode = null;
  wrap.mode = () => (photoGridOk(rec) && rec.photoId ? slipModeMem[page] || defaultMode : 'table');
  const pick = (m) => { slipModeMem[page] = m; paint(); };
  const paint = async () => {
    mode = wrap.mode();
    const seg = photoGridOk(rec) && rec.photoId ? h('div', { class: 'seg' },
      btn([icon('receipt'), '表格'], () => pick('table'), mode === 'table' ? 'on' : ''),
      btn([icon('image'), '照片'], () => pick('photo'), mode === 'photo' ? 'on' : '')) : null;
    const base = getOpts();
    const o = { ...base, onChange: async (what) => { await base.onChange?.(what); paint(); } };
    fill(wrap, seg, (mode === 'photo' && (await photoSlipView(rec, o))) || (await slipView(rec, o)));
  };
  wrap.repaint = paint;
  return wrap;
}

// ═════════ 发给船家 ═════════
// make() 做好图（[File]）→ 手机上跳出分享，选 WhatsApp 就发出去；手机要她再按一次、或不支持分享，就先给她看图
const SHARE_MAX = 10; // 手机一次最多分享 10 张
export async function sendPics(make) {
  const close = openLayer([h('div', { class: 'spinner' }), h('p', { class: 'big-text' }, '正在做图…')], { keep: true });
  let files;
  try { files = await make(); } catch (e) { return showError(e); } finally { close(); }
  if (!files?.length) return;
  if (files.length <= SHARE_MAX && canShareFiles(files)) {
    try { await navigator.share({ files }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  picLayer(files);
}
function picLayer(files) {
  const pics = files.filter((f) => f.type.startsWith('image/')).map((f) => URL.createObjectURL(f));
  const can = canShareFiles(files.slice(0, SHARE_MAX));
  let from = 0;
  const label = () => (files.length <= SHARE_MAX ? '发送' : `发送第 ${from + 1}～${Math.min(files.length, from + SHARE_MAX)} 张`);
  const sendBtn = btn([icon('send'), h('span', null, label())], async () => {
    try { await navigator.share({ files: files.slice(from, from + SHARE_MAX) }); } catch (e) { if (e.name !== 'AbortError') toast('分享不了，请先存到手机再发', 'error'); return; }
    from += SHARE_MAX;
    if (from >= files.length) return close();
    sendBtn.lastChild.textContent = label();
  }, 'primary big');
  const close = openLayer([
    h('div', { class: 'pic-list' }, pics.length ? pics.map((u) => h('img', { src: u, alt: '要发的图' })) : h('p', { class: 'big-text' }, files.map((f) => f.name).join('、'))),
    can ? null : h('p', { class: 'dlg-text' }, '先存下来，再到 WhatsApp 里选这张图发出去。'),
    can ? sendBtn : null,
    h('div', { class: 'row2' }, btn('存下来', () => { files.forEach((f) => download(f, f.name)); toast('存好了'); }, can ? 'plain' : 'primary'), btn('关闭', () => close(), 'plain')),
  ], { full: true, cls: 'pic-layer', onClose: () => pics.forEach((u) => URL.revokeObjectURL(u)) });
}
