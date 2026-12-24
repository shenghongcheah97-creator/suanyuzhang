// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// slip.js —— 一张单：核对拍好的单、手动输入、输入一行、选鱼名、存单

import {
  h, btn, icon, fill, go, goBack, closeTo, redraw, topBar, openLayer, confirmDialog, alertDialog, chooseDialog, textPrompt, numberPrompt, keypad, dayButton, toast, undoBar, showError, fitBar,
} from './ui.js';
import { formatRM, showRM, formatQty, parseQty, parseMoney, lineAmount, sumTotal, typeKey, refusal, priceJump, todayStr, addDays, monthOf, formatDateCN, weekdayCN, normNo } from './calc.js';
import * as db from './db.js';
import * as boats from './boats.js';
import * as prices from './prices.js';
import * as receipts from './receipts.js';
import * as ocr from './ocr.js';
import * as sync from './sync.js';
import * as voice from './voice.js';
import { state, refreshSettings, deviceLabel, withReopen, photoUrl, showPhoto, slipRows, slipView, boatLabel } from './common.js';
import { openQueued, openNext, freeDraftSlot, editTouched, newBoat } from './photos.js';

// 草稿要回到哪一页：拍照的单、改旧单 → 纸单表格；手动开的新单 → 点鱼名的页面
export const draftPage = (d) => (d.source === 'photo' || d.editingId ? '#/confirm' : '#/edit');
const priceOf = async (d, itemId) => (await prices.getPriceAsOf(d.boatId, itemId, d.date))?.priceCents ?? null; // 那张单的日子以前最近的价钱

// ═════════ 日期 ═════════
// 前后单号是哪一天的；排队里还没存的、同一艘船的单也算
async function neighbors(d) {
  const extra = [], boat = await boats.getBoat(d.boatId);
  for (const q of await ocr.getQueue()) {
    if (!q.raw || q.photoId === d.photoId) continue;
    const m = ocr.slipMeta(q.raw);
    if (m.no && m.date && m.boat && boat && boats.boatMatchesText(boat, m.boat)) extra.push({ no: m.no, date: m.date });
  }
  return receipts.neighborDates(d.boatId, d.no, d.editingId, extra);
}
// 单上没写日期：先用单号排（单簿的号是照日子排的）；排得出就填上，核对时请她对一下
export async function autoDateByNo(d) {
  if (!d?.dateUnset || !d.boatId) return false;
  const { prev, next } = await neighbors(d);
  const g = receipts.guessDateByNo(d.no, prev, next, addDays);
  if (!g) return false;
  Object.assign(d, { date: g, dateUnset: false, dateFromPhoto: false, dateByNo: { prev, next, forNo: String(d.no) } });
  await followDate(d);
  return true;
}
// 换了日期：跟着「上次的价」走的那几行，换成那一天以前的价钱；单上写的、自己打的不动。回传换了几行
async function followDate(d) {
  const diffs = [];
  for (const l of d.lines) {
    if (!l.itemId) continue;
    const hist = await priceOf(d, l.itemId);
    if (l.confidence) l.histCents = hist;
    if (l.priceSrc === 'hist' && hist != null && hist !== l.priceCents) diffs.push([l, hist]);
  }
  if (!diffs.length) return 0;
  if (d.editingId && !(await confirmDialog({ // 改旧单：钱会变，先问
    title: `${formatDateCN(d.date)} 的价钱不一样`, text: diffs.map(([l, p]) => `${l.itemName}：${formatRM(l.priceCents)} 换成 ${formatRM(p)}`).join('\n'), ok: '换', cancel: '不换',
  }))) return 0;
  for (const [l, hist] of diffs) receipts.patchLine(l, { priceCents: hist });
  return diffs.length;
}
async function setDay(d, v) {
  Object.assign(d, { date: v, dateUnset: false, dateFromPhoto: false, dateByNo: null, ok: { ...d.ok, date: 1 } });
  const n = await followDate(d);
  if (n) toast(`有 ${n} 行换成那天以前的价钱`);
}
// 选日子：今天、昨天、前天一按就好，别的日子打开手机的日历
function askDay(d) {
  return new Promise((res) => {
    let val = null;
    const pick = (v) => { val = v; close(); };
    const row = (n, name) => { const v = addDays(todayStr(), n); return btn([h('span', { class: 'grow' }, name), `${formatDateCN(v)} ${weekdayCN(v)}`], () => pick(v), 'row ' + (!d.dateUnset && v === d.date ? 'primary' : 'plain')); };
    const close = openLayer([
      h('h2', { class: 'dlg-title' }, '这张单是哪一天的？'),
      row(0, '今天'), row(-1, '昨天'), row(-2, '前天'),
      dayButton([h('span', { class: 'grow' }, '选别的日子'), icon('calendar')], d.dateUnset ? '' : d.date, pick, 'row plain'),
      btn('取消', () => close(), 'plain'),
    ], { onClose: () => res(val) });
  });
}

// ═════════ 鱼名 ═════════
// 自动分组：挑出这艘船里出现 2 次以上的共用字（避开 大/中/小/仔 这些）
const SKIP_CH = new Set(['大', '中', '小', '仔', '鱼', '次', '头', '号', '什']);
function fishGroups(items) {
  const counts = new Map();
  for (const it of items) {
    for (const ch of new Set([...it.name])) {
      if (!/[\u4e00-\u9fff]/.test(ch) || SKIP_CH.has(ch)) continue;
      const set = counts.get(ch) || new Set();
      set.add(it.id);
      counts.set(ch, set);
    }
  }
  const cands = [...counts.entries()].filter(([, s]) => s.size >= 2).sort((a, b) => b[1].size - a[1].size);
  const picked = [];
  for (const [ch, set] of cands) {
    if (picked.some(([, s]) => [...set].every((id) => s.has(id)))) continue;
    picked.push([ch, set]);
    if (picked.length >= 8) break;
  }
  return [
    ...(items.filter((i) => i.usageCount > 0).length >= 6 ? [{ key: 'used', label: '常用' }] : []),
    { key: 'all', label: '全部' },
    ...picked.map(([ch]) => ({ key: 'ch:' + ch, label: ch })),
  ];
}
function filterFish(items, group, query) {
  const q = String(query || '').trim().toLowerCase();
  if (q) return items.filter((i) => i.name.toLowerCase().includes(q) || (i.aliases || []).some((a) => a.text.toLowerCase().includes(q)));
  if (group === 'used') return items.filter((i) => i.usageCount > 0);
  if (group.startsWith('ch:')) return items.filter((i) => i.name.includes(group.slice(3)));
  return items;
}
// 鱼名方格：上面一排分组可以按；onPick(鱼)；getQuery 有的话就照打的字找
function fishGrid(items, onPick, { last = null, getQuery = null } = {}) {
  const groups = items.length > 9 ? fishGroups(items) : [];
  let group = groups[0]?.key || 'all';
  const chips = h('div', { class: 'filter-chips' }), grid = h('div', { class: 'grid3' });
  const paint = () => {
    const q = getQuery?.() || '';
    if (groups.length > 1) fill(chips, groups.map((g) => btn(g.label, () => { group = g.key; paint(); }, 'fchip' + (!q && group === g.key ? ' on' : ''))));
    const list = filterFish(items, group, q);
    fill(grid, list.map((it) => btn(it.name, () => onPick(it), 'tile')), last, !list.length && !last ? h('p', { class: 'big-text all' }, '没有叫这个名字的鱼') : null);
  };
  paint();
  return { el: [groups.length > 1 ? chips : null, grid], paint };
}

// 新增鱼名。跟已经有的很像，先问是不是同一种：同一种鱼开了两个名字，价钱和公斤就会分开记
export async function addFish(boatId, name) {
  try {
    const near = boats.similarItems(await boats.listItems(boatId), name).slice(0, 3);
    if (near.length) {
      const v = await chooseDialog({
        title: `「${name}」跟${near.map((i) => `「${i.name}」`).join('、')}很像，是同一种吗？`,
        options: [...near.map((i) => ({ label: `是，用「${i.name}」`, value: i.id, cls: 'row' })), { label: `不是，新增「${name}」`, value: 'new', cls: 'row' }],
      });
      if (!v) return null;
      if (v !== 'new') return near.find((i) => i.id === v);
    }
    const it = await boats.addItem(boatId, name);
    toast(`新增了鱼名「${it.name}」`);
    return it;
  } catch (e) { showError(e); return null; }
}
// 让她选是哪条鱼；单上写的字可以一按就新增。回传 鱼 / 'delete'（删掉这一行）/ null（取消）
async function chooseItem(boatId, rawText = '', { canDelete = false, from = '单上写' } = {}) {
  const items = await boats.listItems(boatId, { byUsage: true }), word = ocr.cleanFishName(rawText);
  if (word) { const share = (i) => [...word].filter((c) => i.name.includes(c)).length; items.sort((a, b) => share(b) - share(a)); } // 有同一个字的排前面
  const NEW = 'new', WRITE = 'write';
  const v = await new Promise((res) => {
    let val = null;
    const done = (x) => { val = x; close(); };
    const search = items.length > 9 ? h('input', { type: 'search', class: 'big-input', placeholder: '找鱼名（打 1 个字就行）', autocomplete: 'off', oninput: () => g.paint() }) : null;
    const g = fishGrid(word ? items.map((i) => ({ ...i, usageCount: 0 })) : items, done, { getQuery: () => search?.value.trim() });
    const close = openLayer([
      h('h2', { class: 'dlg-title' }, rawText ? `${from}「${rawText}」，是哪种鱼？` : '是哪种鱼？'),
      word && !items.some((i) => i.name === word) ? btn(`＋ 新增「${word}」`, () => done(NEW), 'primary') : null,
      search, g.el,
      h('div', { class: 'row2' }, btn([icon('pencil'), '自己写'], () => done(WRITE), 'plain'), canDelete ? btn([icon('trash'), '删掉这行'], () => done('delete'), 'danger-outline') : btn('取消', () => close(), 'plain')),
      canDelete ? btn('取消', () => close(), 'plain') : null,
    ], { onClose: () => res(val) });
  });
  if (!v || v === 'delete' || typeof v === 'object') return v;
  const name = v === NEW ? word : await textPrompt({ title: '鱼名叫什么？', value: word, placeholder: '例如：A目力' });
  if (!name) return null;
  return boats.findItemByText(items, name) || addFish(boatId, name);
}
// 这一行是这种鱼；单上同样写法、也还没认出来的别行一起改，不用一行行选
async function setFish(d, l, item) {
  const word = ocr.cleanFishName(l.rawText), was = l.itemId, usual = (await receipts.usualQty(d.boatId)).get(item.id) || null, hist = await priceOf(d, item.id);
  const same = word ? d.lines.filter((x) => x !== l && !x.checked && ocr.cleanFishName(x.rawText) === word && (!x.itemId || (x.itemId === was && x.nameGuess))) : [];
  for (const x of [l, ...same]) {
    receipts.relinkLine(x, item, hist, usual);
    x.ok = { ...x.ok, name: 1 };
  }
  if (same.length) toast(`另外 ${same.length} 行也写「${word}」，一起改成「${item.name}」`);
}

// ═════════ 换船 ═════════
async function changeBoat(d) {
  const list = (await boats.listBoats(true)).filter((b) => b.active || b.id === d.boatId);
  const v = await chooseDialog({ title: '这张单是哪艘船的？', options: [...list.map((b) => ({ label: boatLabel(b), value: b.id, mark: b.id === d.boatId })), { label: '＋ 新的船', value: 'new' }] });
  if (!v || v === d.boatId) return false;
  let b = list.find((x) => x.id === v);
  if (v === 'new') {
    const name = await textPrompt({ title: '船叫什么名字？', value: d.boatOnSlip || '', placeholder: '例如：5000' });
    if (!name) return false;
    b = await newBoat(name);
  }
  // 刚才教错了船号、或刚刚多开了一艘船：收回来
  if (d.taught && d.taught !== b.id) await boats.setBoatCode(d.taught, '');
  if (d.made && d.made !== b.id && !(await db.receiptsOfBoat(d.made)).length) await boats.deleteBoat(d.made);
  d.taught = d.made = null;
  const missing = await ocr.moveDraft(d, b);
  if (missing.length && await confirmDialog({ title: `「${b.name}」还没有这几种鱼`, text: missing.join('、'), ok: '加进去', cancel: '我自己选' })) {
    await boats.ensureItems(b.id, missing);
    await ocr.moveDraft(d, b);
  }
  if (!d.editingId && !d.noFromPhoto && !d.ok?.no) d.no = String(await boats.nextReceiptNo(b.id));
  // 单上写的船号还没有人用：记住就是这艘
  if (d.boatOnSlip && !b.code && !(await boats.listBoats(true)).some((x) => boats.boatMatchesText(x, d.boatOnSlip))) {
    await boats.setBoatCode(b.id, d.boatOnSlip);
    d.taught = b.id;
    toast(`记住了：单上写「${d.boatOnSlip}」就是 ${b.name}`);
  }
  return true;
}

// ═════════ 那一行的照片 ═════════
// 照片上的格子量得准才有。左右可以滑，先停在要看的那一格
function rowStrip(d, l, cell, url) {
  const b = url && d.grid?.v === 2 && Number.isInteger(l?.row) ? d.grid.rows[l.row - 1] : null;
  if (!b) return null;
  const img = h('img', { src: url, alt: `第 ${l.row} 行的照片` }), box = h('div', { class: 'strip' }, img);
  const fit = () => {
    const W = img.naturalWidth, H = img.naturalHeight, vw = box.clientWidth, vh = box.clientHeight;
    if (!W || !vw) return;
    let f = vh / (((b[2] - b[0]) / 1000) * H * 1.9); // 上下各多露半行：单拍歪一点也看得到
    const from = cell === 'name' ? 0 : d.grid.q ?? b[1] - 300;
    f = Math.max(f * 0.7, Math.min(f, vw / (((b[1] - from) / 1000) * W))); // 数量和价目尽量一起看得到
    img.style.width = `${W * f}px`;
    img.style.marginTop = `${vh / 2 - (((b[0] + b[2]) / 2000) * H) * f}px`;
    box.scrollLeft = cell === 'name' ? 0 : (from / 1000) * W * f - 6;
  };
  img.addEventListener('load', fit);
  requestAnimationFrame(fit);
  return box;
}

// ═════════ 输入一行 ═════════
let editorOpen = false; // 连按两下只开一层
// idx = 改第几行（没有就是加一行）；field 先填哪一格；heard = 用说的听到的数字
// done(kind, 那一行, 原来第几行)：kind = add / edit / del
async function openLine(d, { item = null, idx = null, field = 'qty', heard = null, url = null }, done) {
  if (editorOpen || document.querySelector('.layer')) return;
  editorOpen = true;
  try {
    const l0 = idx != null ? d.lines[idx] : null;
    let it = item || (l0?.itemId ? { id: l0.itemId, name: l0.itemName } : null);
    if (!it) { // 还没认出是什么鱼：先选
      it = await chooseItem(d.boatId, l0?.rawText || '');
      if (!it) return;
    }
    const usual = await receipts.usualQty(d.boatId);
    lineEditor(d, it, l0, { hist: await priceOf(d, it.id), usual, field, heard, url }, done);
  } finally { editorOpen = false; }
}

function lineEditor(d, item, l0, { hist, usual, field, heard, url }, done) {
  const before = l0 ? null : [...d.lines].reverse().find((l) => l.itemId === item.id && !l.aside && l.priceCents > 0); // 这张单已经有这种鱼：先用一样的价
  const p0 = heard?.priceCents ?? (l0 ? l0.priceCents : before?.priceCents ?? hist), q0 = heard?.qtyMilli ?? l0?.qtyMilli;
  let src = heard?.priceCents ? 'typed' : l0 ? l0.priceSrc ?? null : before ? before.priceSrc ?? null : hist != null ? 'hist' : null; // 这个单价从哪里来
  const f = { // fresh：第一下按数字 = 整个换掉
    qty: { str: q0 ? formatQty(q0) : '', fresh: !!q0 },
    price: { str: p0 ? formatRM(p0) : '', fresh: !!p0 },
  };
  const baskets = []; // 一篮一篮加：前面几篮的公斤（千分之一）
  let active = field === 'price' ? 'price' : 'qty', dirty = !!heard, note = '';

  const now = () => parseQty(f.qty.str), sum = () => baskets.reduce((a, b) => a + b, 0);
  const qty = () => (baskets.length ? sum() + (now() || 0) : now());
  const price = () => parseMoney(f.price.str);
  const setPrice = (cents, from) => { f.price = { str: formatRM(cents), fresh: true }; src = from; dirty = true; paint(); };
  const setQty = (milli) => { baskets.length = 0; f.qty = { str: formatQty(milli), fresh: true }; dirty = true; paint(); };

  const nameEl = h('span', { class: 'grow' }), qtyVal = h('div', { class: 'fval' }), priceVal = h('div', { class: 'fval' });
  const cell = (what, label, val) => h('button', { type: 'button', class: 'field', onclick: () => { active = what; note = ''; paint(); } }, h('div', { class: 'flabel' }, label), val);
  const qtyBox = cell('qty', '公斤', qtyVal), priceBox = cell('price', '单价', priceVal);
  const amountEl = h('div', { class: 'amount-live' }), msg = h('div', { class: 'le-msg' });
  const okBtn = btn('', save, 'primary big');
  const plus = btn([icon('plus'), '一篮'], () => {
    const c = now();
    if (!c) { note = '先打这一篮几公斤，再按「＋一篮」'; active = 'qty'; return paint(); }
    if (sum() + c > 999000) { note = '一行最多 999 公斤'; return paint(); }
    baskets.push(c);
    f.qty = { str: '', fresh: false };
    active = 'qty'; dirty = true; note = '';
    paint();
  }, 'plain le-plus');

  function paint() {
    const q = qty(), p = price(), amt = q && p ? lineAmount(q, p) : 0, w = l0?.writtenAmountCents;
    nameEl.textContent = item.name;
    qtyVal.textContent = q ? (baskets.length ? formatQty(q) : f.qty.str) : f.qty.str || ' ';
    priceVal.textContent = f.price.str || ' ';
    qtyBox.classList.toggle('active', active === 'qty');
    priceBox.classList.toggle('active', active === 'price');
    amountEl.textContent = amt ? `= RM ${showRM(amt)}` : '';
    const fix = (text, label, run) => h('div', { class: 'hint fix' }, h('span', { class: 'grow' }, text), label ? btn(label, run, 'plain small-btn') : null);
    const slip = l0?.photoPriceCents, parts = l0?.partsMilli, odd = q && !baskets.length ? receipts.oddQty(q, usual.get(item.id)) : null;
    fill(msg,
      note ? h('div', { class: 'hint red' }, note) : null,
      baskets.length ? h('div', { class: 'baskets' }, `${baskets.map(formatQty).join(' + ')} + ${f.qty.str || '…'} = ${formatQty(q)} 公斤`) : null,
      hist == null && !p ? h('div', { class: 'hint' }, `「${item.name}」还没有价钱，要填一次，以后会自动带出来`) : null,
      slip != null && p !== slip ? fix(`单上写 ${formatRM(slip)}`, `用 ${formatRM(slip)}`, () => setPrice(slip, 'slip')) : null,
      parts && q !== parts && !baskets.length ? fix(`篮子 ${l0.parts.join(' + ')} = ${formatQty(parts)}`, `用 ${formatQty(parts)}`, () => setQty(parts)) : null,
      p && hist != null && slip !== p && priceJump(p, hist) ? fix(`上次 ${formatRM(hist)}，差很多`, `用 ${formatRM(hist)}`, () => setPrice(hist, 'hist')) : null,
      odd ? fix(`平常 ${formatQty(usual.get(item.id).lo)}～${formatQty(usual.get(item.id).hi)} 公斤，这次 ${formatQty(q)}`, odd.fix ? `改 ${formatQty(odd.fix)}` : '', () => setQty(odd.fix)) : null,
      w != null && amt && w !== amt ? h('div', { class: 'hint' }, `船家写 RM ${showRM(w)}，不一样`) : null);
    const next = active === 'qty' && q && !p;
    okBtn.textContent = !q ? '先打公斤' : !p ? (next ? '再填单价' : '先打单价') : l0 ? '改好了' : '加入';
    okBtn.disabled = !next && !(q && p && amt > 0);
  }

  function save() {
    const q = qty(), p = price();
    if (q && !p) { active = 'price'; note = ''; return paint(); }
    if (!(q && p && lineAmount(q, p) > 0)) return;
    const all = [...baskets, ...(now() ? [now()] : [])];
    const extra = { priceSrc: src, ...(baskets.length ? { parts: all.map((m) => m / 1000), partsMilli: q } : {}) };
    let l = l0;
    if (l0) {
      delete l0.maybeSub;
      receipts.patchLine(l0, { ...extra, qtyMilli: q, priceCents: p, checked: true, aside: 0, autoAside: null, ...(l0.confidence ? { histCents: hist } : {}) });
    } else {
      l = receipts.makeLine(item, q, p, extra);
      d.lines.push(l);
    }
    close();
    done(l0 ? 'edit' : 'add', l);
    toast(`${l0 ? '改好了' : '加进去了'}　${item.name}　RM ${showRM(l.amountCents)}`);
  }
  const swap = async () => { // 换鱼名：公斤不动；单价照规则重挑（自己打的留着）
    const it = await chooseItem(d.boatId, l0?.rawText || '');
    if (!it || it.id === item.id) return;
    item = it;
    hist = await priceOf(d, it.id);
    if (l0) { await setFish(d, l0, it); if (src !== 'typed') { f.price = { str: l0.priceCents ? formatRM(l0.priceCents) : '', fresh: !!l0.priceCents }; src = l0.priceSrc ?? null; } } else if (src !== 'typed') { f.price = { str: hist ? formatRM(hist) : '', fresh: !!hist }; src = hist != null ? 'hist' : null; }
    dirty = true;
    paint();
  };
  const remove = async () => { // 照片上认出来的行：小计、划掉的可以留着看，只是不算钱
    const what = l0.confidence ? await chooseDialog({ title: item.name, options: [{ label: '这行不算钱（小计、划掉的）', value: 'skip', cls: 'row' }, { label: '删掉这行', value: 'del', cls: 'row danger-text' }] }) : 'del';
    if (!what) return;
    const i = d.lines.indexOf(l0);
    if (what === 'del') d.lines.splice(i, 1); else { delete l0.maybeSub; receipts.patchLine(l0, { aside: 1 }); }
    close();
    done(what === 'del' ? 'del' : 'edit', l0, i);
    if (what === 'skip') toast('这行不算进总数');
  };
  const say = async () => {
    const v = voice.parseLine(await voice.listen(active === 'qty' ? '几公斤？' : '一公斤多少钱？') || '');
    if (v.qtyMilli && v.priceCents) { setQty(v.qtyMilli); setPrice(v.priceCents, 'typed'); } else if (v.nums.length) {
      const milli = parseQty(v.nums[0]), cents = parseMoney(v.nums[0]);
      if (active === 'qty' && milli) setQty(milli); else if (active === 'price' && cents) setPrice(cents, 'typed');
    }
  };
  // 打了数字还没加进去就按返回：先问，免得白打
  const leave = async () => { if (!dirty || await confirmDialog({ title: '刚才打的不要了？', ok: '不要了', cancel: '接着打', danger: true })) close(); };
  const kp = keypad((k) => {
    const x = f[active];
    let s = x.str;
    if (x.fresh) { x.fresh = false; if (k !== 'back') s = ''; }
    if (k === 'back' && active === 'qty' && !s && baskets.length) { s = formatQty(baskets.pop()); note = ''; } // 退回上一篮
    else { note = refusal(s, k, active); s = typeKey(s, k, active); }
    x.str = s;
    dirty = true;
    if (active === 'price') src = 'typed';
    paint();
  });
  const close = openLayer([
    h('div', { class: 'le-head' },
      btn([nameEl, h('span', { class: 'le-swap' }, '换')], swap, 'plain le-name-btn'),
      voice.canListen() ? h('button', { type: 'button', class: 'btn plain le-ic', 'aria-label': '用说的', onclick: say }, icon('mic')) : null,
      l0 ? h('button', { type: 'button', class: 'btn danger-outline le-ic', 'aria-label': '删掉这一行', onclick: remove }, icon('trash')) : null),
    l0 ? rowStrip(d, l0, 'qty', url) : null,
    h('div', { class: 'row2 le-fields' }, qtyBox, priceBox),
    h('div', { class: 'le-mid' }, amountEl, plus),
    msg, kp,
    h('div', { class: 'le-foot' }, btn('取消', leave, 'plain'), okBtn),
  ], { full: true, cls: 'le-layer', onBack: () => { leave(); return true; } });
  paint();
}
// 删掉一行：不用先问，下面给她撤销
function undoLine(d, l, i) {
  undoBar(`删掉了「${l.itemName}」这一行`, async () => {
    const cur = await receipts.loadDraft();
    if (cur?.draftId !== d.draftId) return;
    cur.lines.splice(Math.min(i, cur.lines.length), 0, l);
    await receipts.saveDraft(cur);
    redraw();
  });
}

// ═════════ 存单 ═════════
let saving = false;
async function saveSlip(d, wait = null) {
  const errs = receipts.validateDraft(d);
  if (errs.length) return alertDialog(errs[0]);
  if (saving) return;
  saving = true;
  document.body.classList.add('saving');
  try {
    await wait; // 照片上的格子还在量：等它一下，不然以后不能把金额写在照片上
    const r = await withReopen((opt) => receipts.commit({ ...d, by: deviceLabel() }, opt));
    if (r) await afterSave(r.out, d);
  } catch (e) {
    if (e instanceof receipts.DuplicateNoError) {
      if (await confirmDialog({ title: '这个单号存过了', text: e.message, ok: '看那张', cancel: '回去改单号' })) go('#/receipt/' + e.existing.id);
    } else showError(e);
  } finally {
    saving = false;
    document.body.classList.remove('saving');
  }
}
// 存好了：还有照片就接着下一张；都做完了给她看这张（或这一批），可以马上发给船家
async function afterSave(r, d) {
  if (r.photoId) await ocr.removeFromQueue(r.photoId);
  await refreshSettings();
  sync.kick();
  state.recMonth = state.monMonth = monthOf(r.date); // 旧单存进以前的月份：看记录、月结就先翻到那个月
  if (d.editingId) { toast(`改好了　RM ${showRM(r.totalCents)}`); return closeTo('#/receipt/' + r.id); }
  toast(`存好了　RM ${showRM(r.totalCents)}`);
  if (!d.photoId) { state.just = [r.id]; return go('#/receipt/' + r.id, { level: 1 }); }
  state.run += 1;
  state.just = [...state.just.filter((id) => id !== r.id), r.id];
  if (d.clean && !d.touched && state.settings?.autoSave == null) await offerAuto();
  if (await openNext()) return;
  state.run = 0;
  if (state.just.length > 1) go('#/saved/just', { level: 1 }); else go('#/receipt/' + r.id, { level: 1 });
}
// 只问一次：这张什么都不用改，以后这种要不要自动存
async function offerAuto() {
  const ok = await confirmDialog({ title: '这张单什么都不用改', text: '以后像这样每一格都清楚、价钱也跟上次一样的单，要自动存好吗？\n存了会列在主页，不对可以拿回来改。', ok: '好，自动存', cancel: '我自己看' });
  await db.saveSettings({ autoSave: ok ? 1 : 0 });
  await refreshSettings();
}
// 改一张存好的单
export async function editReceipt(r) {
  if (!(await freeDraftSlot())) return;
  await receipts.saveDraft(receipts.draftFromReceipt(r));
  go('#/confirm');
}
// 不要这张单：照片从清单拿掉（照片本身还在）；撤销就拿回来
async function dropSlip(d) {
  const q = d.photoId ? (await ocr.getQueue()).find((x) => x.photoId === d.photoId) : null;
  await receipts.clearDraft();
  if (q) await ocr.removeFromQueue(q.photoId);
  undoBar('这张单不要了', async () => {
    if (q) { await ocr.addToQueue(q.photoId, { ...q, draft: d }); await openQueued(q); return; }
    if (!(await freeDraftSlot())) return;
    await receipts.saveDraft(d);
    go(draftPage(d), { fresh: true });
  });
  if (q && await openNext()) return;
  go('#/home');
}

// ═════════ 核对（纸单表格）═════════
// 上面是跟纸单一样的表格，下面一格一格带她看有疑问的地方；没有疑问了就是一个大大的「确认保存」
export async function pageConfirm(show) {
  const d = await receipts.loadDraft();
  if (!d) return go('#/home');
  if (!d.editingId && d.source !== 'photo') return go('#/edit', { replace: true });
  if (d.dateUnset) await autoDateByNo(d).catch(() => false);
  const isNew = !d.editingId, url = await photoUrl(d.photoId), orig = isNew ? null : await receipts.getReceipt(d.editingId);
  const queue = isNew ? await ocr.getQueue() : [], count = queue.some((q) => q.photoId === d.photoId) ? state.run + queue.length : 1;
  const box = h('div'), under = h('div', { class: 'stack slip-under' }), bar = h('div', { class: 'bottom-bar panel' });
  let todo = [];

  const changed = async () => { d.touched = 1; await receipts.saveDraft(d); await paint(); };
  const okay = (what) => { d.ok = { ...d.ok, [what]: 1 }; return changed(); };
  const lineDone = (kind, l, i) => { if (kind === 'del') undoLine(d, l, i); return changed(); };
  const changeNo = async () => {
    const v = await numberPrompt({ title: '单号', value: d.no });
    if (v === null) return;
    d.no = v;
    if (d.dateByNo && d.dateByNo.forNo !== v) { d.dateUnset = true; d.dateByNo = null; } // 日期是照单号排的：重排
    if (d.dateUnset) await autoDateByNo(d).catch(() => false);
    okay('no');
  };
  const pickDay = async (v) => { if (v) { await setDay(d, v); changed(); } };
  const onHead = async (what) => {
    if (what === 'no') return changeNo();
    if (what === 'date') return pickDay(await askDay(d));
    if (await changeBoat(d)) changed();
  };
  const onCell = async (idx, what) => {
    const l = d.lines[idx];
    if (l.aside) {
      const v = await chooseDialog({ title: `「${l.itemName}」这行没有算进总数`, options: [{ label: '要算进去', value: 'in' }, { label: '删掉这一行', value: 'del' }] });
      if (v === 'in') { receipts.patchLine(l, { aside: 0, autoAside: null, struck: 0 }); return changed(); }
      if (v === 'del') { d.lines.splice(idx, 1); return lineDone('del', l, idx); }
      return;
    }
    if (what !== 'name') return openLine(d, { idx, field: what, url }, lineDone);
    const it = await chooseItem(d.boatId, l.rawText || '', { canDelete: true });
    if (it === 'delete') { d.lines.splice(idx, 1); return lineDone('del', l, idx); }
    if (it) { await setFish(d, l, it); changed(); }
  };

  // ── 要她看的地方，照顺序一个个来：{ where, idx, cell, level, title, text, acts: [[字, 做什么, 样子]] } ──
  async function findTodo() {
    const out = [], today = todayStr(), sum = sumTotal(d.lines), ok = d.ok || {};
    const same = await receipts.findSameNo(d.boatId, d.no, d.editingId);
    const blocked = same && (!orig || normNo(orig.no) !== normNo(d.no) || orig.boatId !== d.boatId); // 旧资料里早就重复的不挡
    if (blocked) {
      const twin = isNew && (same.date === d.date || same.totalCents === sum);
      out.push({ where: 'no', level: 'red', title: `单号 ${d.no}`, text: `${twin ? '这张单存过了' : '已经有这个单号的单'}：${formatDateCN(same.date)}，RM ${showRM(same.totalCents)}`,
        acts: [isNew ? ['同一张，不用再存', () => dropSlip(d), 'primary'] : null, ['看那张', () => go('#/receipt/' + same.id)], ['改单号', changeNo]] });
    }
    if (d.dateUnset) {
      const { prev, next } = await neighbors(d), days = receipts.datesBetween(prev, next, addDays), acts = [];
      const add = (v, why) => { if (v && acts.length < 3 && !acts.some((a) => a.v === v)) acts.push(Object.assign([`${formatDateCN(v)}${why ? `（${why}）` : ''}`, () => pickDay(v)], { v })); };
      if (days.length && days.length <= 3) days.forEach((v) => add(v, '照单号'));
      else { if (prev) add(prev.date, '跟前一张同一天'); if (next) add(next.date, '跟后一张同一天'); }
      add(d.shotDate, '拍照那天');
      add(today, '今天');
      add(addDays(today, -1), '昨天');
      out.push({ where: 'date', level: 'red', title: '日期', text: '单上没写日期。看一下纸单，是哪一天的？', acts, day: true });
    } else if (isNew && !ok.date) {
      const b = d.dateByNo, why = b ? `单上没写日期，照单号排是 ${formatDateCN(d.date)}（${b.prev.no} 是 ${formatDateCN(b.prev.date)}，${b.next.no} 是 ${formatDateCN(b.next.date)}）`
        : !d.dateFromPhoto ? '' : d.date > today ? `日期看成 ${formatDateCN(d.date)}，比今天还晚` : d.date < addDays(today, -35) ? `日期看成 ${formatDateCN(d.date)}，是一个多月以前` : '';
      if (why) out.push({ where: 'date', level: 'strong', title: '日期', text: why, acts: [['没错', () => okay('date')], ['改日子', () => onHead('date')]] });
    }
    if (isNew && !ok.no && !blocked) {
      const far = d.noFromPhoto ? await receipts.farNo(d.boatId, d.no) : null;
      if (!d.noFromPhoto || far) out.push({ where: 'no', level: 'strong', title: '单号', text: far ? `单号 ${d.no} 跟最近的 ${far} 差很远，是不是看错了？` : `单上的单号看不清，先填 ${d.no}`, acts: [['没错', () => okay('no')], ['改单号', changeNo]] });
    }
    const sure = receipts.totalProven(d), rowNo = new Map(slipRows(d.lines).map((r) => [r.idx, r.no]));
    const order = d.lines.map((_, i) => i).sort((a, b) => rowNo.get(a) - rowNo.get(b));
    for (const idx of order) {
      const l = d.lines[idx];
      for (const x of receipts.lineIssues(l, sure)) if (x.level !== 'weak') out.push({ where: 'line', idx, cell: x.cell, level: x.level, title: `第 ${rowNo.get(idx)} 行　${l.itemName}`, text: x.text, acts: lineActs(l, idx, x) });
    }
    const w = d.writtenTotalCents;
    if (w != null && w !== sum && !ok.total) out.push({ where: 'total', level: 'strong', title: '总计', text: `船家写 ${showRM(w)}，算出来 ${showRM(sum)}，差 ${showRM(Math.abs(w - sum))}`, acts: [['照算出来的', () => okay('total')]] });
    return out;
  }
  function lineActs(l, idx, x) {
    const yes = (label) => [label, () => { if (x.cell === 'row') delete l.maybeSub; l.ok = { ...l.ok, [x.cell]: 1 }; return changed(); }, 'yes-btn'];
    const fixes = x.fixes.map((f) => [f.label, () => { if (x.cell === 'row') delete l.maybeSub; receipts.patchLine(l, f.patch); l.ok = { ...l.ok, [x.cell]: 1 }; return changed(); }, 'primary']);
    const word = ocr.cleanFishName(l.rawText);
    if (x.cell === 'name' && x.level === 'red') {
      return [['选鱼名', () => onCell(idx, 'name'), 'primary'], word ? [`新增「${word}」`, async () => { const it = await addFish(d.boatId, word); if (it) { await setFish(d, l, it); changed(); } }] : null];
    }
    if (x.cell === 'name') return [yes(`对，是${l.itemName}`), ['选别的鱼', () => onCell(idx, 'name')]];
    if (x.cell === 'row') return l.aside ? [yes('对，不用算'), ...fixes.map(([label, run]) => [label, run])] : [...fixes, yes('不是，要算')]; // 最可能对的放前面
    if (x.level === 'red') return [[x.cell === 'qty' ? '填公斤' : '填单价', () => onCell(idx, x.cell), 'primary'], ['这行不算', () => { receipts.patchLine(l, { aside: 1 }); changed(); }]];
    return [...fixes, yes('没错'), ['自己改', () => onCell(idx, x.cell === 'price' ? 'price' : 'qty')]];
  }

  function paintBar(x) {
    const sum = sumTotal(d.lines);
    if (!x) return fill(bar, btn(`${isNew ? '确认保存' : '保存修改'}　RM ${showRM(sum)}`, () => saveSlip(d, gridJob), 'primary big'));
    const strip = x.where === 'line' ? rowStrip(d, d.lines[x.idx], x.cell, url) : null;
    const acts = x.acts.filter(Boolean);
    if (url && !strip) acts.push(['照片', () => showPhoto(url), 'p-pic']);
    fill(bar,
      h('div', { class: 'p-top' }, h('b', { class: 'grow' }, x.title), h('span', { class: 'p-count' }, todo.length > 1 ? `还有 ${todo.length} 处` : '最后 1 处'),
        todo.some((t) => t.level === 'red') ? null : btn('直接保存', () => saveSlip(d, gridJob), 'p-skip')),
      h('p', { class: 'p-text' + (x.level === 'red' ? ' red' : '') }, x.text),
      strip,
      h('div', { class: 'p-acts' }, acts.map(([label, run, cls = 'plain']) => btn(label, run, cls)), x.day ? dayButton('别的日子', '', pickDay) : null));
  }
  async function paintUnder() {
    const w = d.writtenTotalCents, miss = isNew ? await receipts.missingNosBefore(d.boatId, d.no) : [];
    fill(under,
      w != null && w === sumTotal(d.lines) ? h('p', { class: 'ok-line' }, icon('check'), '跟船家写的总计一样') : null,
      miss.length ? h('p', { class: 'small-note' }, `前面的单号 ${miss.join('、')} 还没有记到。有漏的话记得补。`) : null);
  }
  // 现在要看的那一行滑到看得到的地方（下面那一条会挡住）
  function showCur(x) {
    const el = !x ? null : x.where === 'line' ? box.querySelector('tr.cur') : x.where === 'total' ? box.querySelector('tr.tot') : box.querySelector('.slip-head');
    if (!el) return;
    const r = el.getBoundingClientRect(), room = window.innerHeight - bar.getBoundingClientRect().height;
    if (r.top < 60 || r.bottom > room - 8) window.scrollBy({ top: r.top - Math.max(60, room * 0.4), behavior: 'smooth' });
  }
  async function paint() {
    todo = await findTodo();
    const x = todo[0] || null;
    fill(box, await slipView(d, { draft: true, sure: receipts.totalProven(d), cur: x?.where === 'line' ? x : null, onCell, onHead }));
    await paintUnder();
    paintBar(x);
    fitBar();
    showCur(x);
  }

  // 照片上的格子：先出画面，再慢慢量；量好了就看得到那一行的照片
  let alive = true;
  window.addEventListener('page-change', () => { alive = false; }, { once: true });
  const gridJob = !d.gridAsk ? null : ocr.measureGrid(d.photoId, d.gridAsk).catch(() => null).then(async (grid) => {
    delete d.gridAsk;
    if (grid) d.grid = grid;
    const cur = await receipts.loadDraft();
    if (cur?.draftId === d.draftId) { delete cur.gridAsk; if (grid) cur.grid = grid; await receipts.saveDraft(cur); }
    if (alive && grid && todo[0]?.where === 'line') { paintBar(todo[0]); fitBar(); }
  });

  const back = async () => {
    if (isNew) { toast('帮你存着，随时可以接着核对'); return goBack(); }
    if (await editTouched(d) && !(await confirmDialog({ title: '修改还没有保存', ok: '不改了', cancel: '接着改', danger: true }))) return;
    await receipts.clearDraft();
    closeTo('#/receipt/' + d.editingId);
  };
  const drop = async () => { if (await confirmDialog({ title: '这张单不要了？', text: d.photoId ? '照片还留在手机里。' : '', ok: '不要了', cancel: '接着核对', danger: true })) dropSlip(d); };
  const addLine = async () => {
    const it = await chooseItem(d.boatId);
    if (it) openLine(d, { item: it }, lineDone);
  };
  show(
    topBar(!isNew ? '修改这张单' : count > 1 ? `第 ${state.run + 1} / ${count} 张` : '核对一下', back),
    box, under,
    h('div', { class: 'row3 slip-tools' },
      btn([icon('plus'), '加一行'], addLine, 'plain'),
      url ? btn([icon('image'), '照片'], () => showPhoto(url), 'plain') : h('span'),
      isNew ? btn('不要了', drop, 'danger-outline') : btn('不改了', back, 'plain')),
    bar);
  await paint();
}

// ═════════ 手动输入 ═════════
// 只有一艘船就直接开始，不用选
export async function startManual() {
  if (!(await freeDraftSlot())) return;
  const list = await boats.listBoats(false);
  if (!list.length) { await alertDialog('还没有渔船，先加一艘。'); return go('#/boats'); }
  if (list.length > 1) return go('#/new');
  await receipts.saveDraft(await receipts.newDraft(list[0], 'manual'));
  go('#/edit');
}
export async function pageNew(show) {
  const last = state.settings?.lastBoatId;
  const start = async (b) => { await receipts.saveDraft(await receipts.newDraft(b, 'manual')); go('#/edit', { replace: true }); };
  show(topBar('哪艘船的单？', () => goBack()),
    h('div', { class: 'stack' }, (await boats.listBoats(false)).map((b) =>
      btn([icon('boat'), h('span', { class: 'grow' }, b.name), b.id === last ? h('span', { class: 'tag green' }, '上次') : null, icon('next')], () => start(b), 'boat-btn' + (b.id === last ? ' last' : '')))));
}

export async function pageEdit(show) {
  const d = await receipts.loadDraft();
  if (!d) return go('#/home');
  if (d.source === 'photo' || d.editingId) return go('#/confirm', { replace: true });
  const items = await boats.listItems(d.boatId, { byUsage: true }), url = await photoUrl(d.photoId), many = (await boats.listBoats(false)).length > 1;
  const total = h('b'), linesBox = h('div', { class: 'stack' }), title = h('h2', { class: 'sec' }), noHint = h('div', { class: 'stack' });
  const noBtn = btn('', async () => {
    const v = await numberPrompt({ title: '单号', value: d.no });
    if (v !== null) { d.no = v; d.ok = { ...d.ok, no: 1 }; changed(); }
  }, 'plain'), dayBtn = btn('', async () => {
    const v = await askDay(d);
    if (v) { await setDay(d, v); changed(); }
  }, 'plain');

  const changed = async () => { await receipts.saveDraft(d).catch(showError); await paint(); };
  const lineDone = (kind, l, i) => { if (kind === 'del') undoLine(d, l, i); return changed(); };
  const add = (it, heard = null) => openLine(d, { item: it, heard }, lineDone);
  const lineRow = (l, i) => h('div', { class: 'line' },
    h('button', { type: 'button', class: 'line-main', onclick: () => openLine(d, { idx: i }, lineDone) },
      h('div', { class: 'line-name' }, l.itemName),
      h('div', { class: 'line-calc' }, `${l.parts?.length ? l.parts.join(' + ') + ' = ' : ''}${formatQty(l.qtyMilli)} 公斤 × ${formatRM(l.priceCents)}`),
      h('div', { class: 'money' }, showRM(l.amountCents))),
    h('button', { type: 'button', class: 'line-del', 'aria-label': '删掉这一行', onclick: () => { d.lines.splice(i, 1); lineDone('del', l, i); } }, icon('x')));

  async function paint() {
    total.textContent = `RM ${showRM(sumTotal(d.lines))}`;
    fill(noBtn, h('span', null, '单号'), h('b', null, d.no || '没填'));
    fill(dayBtn, h('span', null, d.dateUnset ? '日期' : d.date === todayStr() ? '今天' : weekdayCN(d.date)), h('b', null, d.dateUnset ? '请选' : formatDateCN(d.date)));
    dayBtn.classList.toggle('danger', !!d.dateUnset);
    title.textContent = d.lines.length ? `加好了 ${d.lines.length} 行` : '';
    fill(linesBox, d.lines.map(lineRow));
    const same = await receipts.findSameNo(d.boatId, d.no), miss = same ? [] : await receipts.missingNosBefore(d.boatId, d.no), far = same ? null : await receipts.farNo(d.boatId, d.no);
    fill(noHint,
      same ? h('div', { class: 'hint red' }, `单号 ${d.no} 已经有一张了（${formatDateCN(same.date)}，RM ${showRM(same.totalCents)}），请改单号。`) : null,
      far ? h('div', { class: 'hint' }, `单号 ${d.no} 跟最近的 ${far} 差很远，请看一下有没有打错。`) : null,
      miss.length ? h('p', { class: 'small-note' }, `前面的单号 ${miss.join('、')} 还没有记到。`) : null);
  }

  const plus = btn([icon('plus'), '新鱼名'], async () => {
    const name = await textPrompt({ title: '新鱼名叫什么？' });
    if (!name) return;
    const it = boats.findItemByText(items, name) || await addFish(d.boatId, name);
    if (!it) return;
    if (!items.some((i) => i.id === it.id)) { items.push({ ...it, usageCount: 0 }); grid.paint(); }
    add(it);
  }, 'tile plus');
  const grid = fishGrid(items, (it) => add(it), { last: plus });
  const say = async () => { // 「红鸡 二十四点五 八块半」→ 选好鱼、填好两个数字，看过再按加入
    const text = await voice.listen('说鱼名、几公斤、多少钱');
    if (!text) return;
    const v = voice.parseLine(text, items), it = v.item || await chooseItem(d.boatId, v.name, { from: '听到' });
    if (!it) return;
    if (!v.item && v.name) boats.addAlias(it.id, v.name, 1).catch(() => {}); // 记住这种听法（甘文听成干文），下次就认得
    add(it, v.qtyMilli || v.priceCents ? v : null);
  };
  const back = async () => {
    if (!d.lines.length && !d.photoId) await receipts.clearDraft(); // 一行都没加：不用留
    else toast('帮你存着，主页可以接着做');
    goBack();
  };
  const drop = async () => { if (!d.lines.length || await confirmDialog({ title: '这张单不要了？', text: `已经加了 ${d.lines.length} 行`, ok: '不要了', cancel: '接着打', danger: true })) dropSlip(d); };
  const save = async () => {
    if (d.dateUnset) { const v = await askDay(d); if (!v) return; await setDay(d, v); await changed(); }
    saveSlip(d);
  };
  await paint();
  show(
    h('div', { class: 'sticky-top' },
      h('div', { class: 'edit-head' }, btn([icon('back'), '返回'], back, 'back'),
        btn([h('span', { class: 'boat-name' }, d.boatName), many ? icon('down') : null], async () => { if (many && await changeBoat(d)) { await receipts.saveDraft(d); redraw(); } }, 'boat-pick')),
      h('div', { class: 'row2 edit-sub' }, noBtn, dayBtn)),
    noHint,
    url ? h('button', { type: 'button', class: 'thumb-btn', onclick: () => showPhoto(url) }, h('img', { src: url, class: 'thumb', alt: '单据照片' }), '点一下看大图') : null,
    title, linesBox,
    h('div', { class: 'sec-row' }, h('h2', { class: 'sec' }, '点鱼名加一行'), voice.canListen() ? btn([icon('mic'), '用说的'], say, 'plain small-btn') : null),
    grid.el,
    h('div', { class: 'footer-actions' }, btn('这张单不要了', drop, 'link-btn danger-text')),
    h('div', { class: 'bottom-bar save-row' }, h('div', { class: 'save-sum' }, h('span', null, '总共'), total), btn('存单', save, 'primary big')));
}
