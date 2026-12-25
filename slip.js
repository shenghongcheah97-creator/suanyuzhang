// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// slip.js —— 一张单：核对拍好的单、手动输入、输入一行、选鱼名、存单（整批核对在 batch.js，问的方法一样）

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
import { fishKey } from './reads.js';
import { state, refreshSettings, deviceLabel, withReopen, photoUrl, showPhoto, slipRows, slipView, boatLabel } from './common.js';
import { openQueued, freeDraftSlot, editTouched, newBoat } from './photos.js';

// 草稿要回到哪一页：拍照的单、改旧单 → 纸单表格；手动开的新单 → 点鱼名的页面
export const draftPage = (d) => (d.source === 'photo' || d.editingId ? '#/confirm' : '#/edit');
const priceOf = async (d, itemId) => (await prices.getPriceAsOf(d.boatId, itemId, d.date))?.priceCents ?? null; // 那张单的日子以前最近的价钱

// ═════════ 日期 ═════════
// 排队里同一艘船的别张单：[{ no, date, sure }]。还没存，也拿来看前后是哪一天
export async function queueDates(d) {
  if (d.editingId) return [];
  const boat = await boats.getBoat(d.boatId), out = [];
  for (const q of await ocr.getQueue()) {
    if (q.photoId === d.photoId) continue;
    if (q.draft) { if (q.draft.boatId === d.boatId) out.push(dayOf(q.draft)); continue; }
    const m = q.raw ? ocr.slipMeta(q.raw) : {};
    if (m.no && m.date && !m.date2 && boats.boatMatchesText(boat, m.boat)) out.push({ no: m.no, date: m.date });
  }
  return out;
}
// 给别张单参考的日期：还没选、还不一定是哪个、照单号推出来的不算；sure = 她看过了
export const dayOf = (d) => ({ no: d.no, date: d.dateUnset || d.dateByNo || d.date2 ? null : d.date, sure: !!d.ok?.date });
// 日期还不一定的，看前后单号（单簿的号是照日子用的）：
//   单上没写 → 推得出就填上，核对时请她对一下；两次看到的不一样、只有一个排得进前后两张中间 → 就是那个，不用问
export async function autoDate(d, others = null) {
  if (!d?.boatId || !(d.dateUnset || d.date2)) return;
  const { prev, next } = await receipts.neighborDates(d.boatId, d.no, d.editingId, others || await queueDates(d));
  if (d.dateUnset) {
    const g = receipts.guessDateByNo(d.no, prev, next, addDays);
    if (!g) return;
    Object.assign(d, { date: g, dateUnset: false, dateFromPhoto: false, dateByNo: { prev, next, forNo: String(d.no) } });
  } else {
    const fits = (v) => (!prev || v >= prev.date) && (!next || v <= next.date);
    if (fits(d.date) === fits(d.date2)) return;
    if (!fits(d.date)) d.date = d.date2;
    d.date2 = null;
  }
  await followDate(d);
}
// 换了日期：跟着「上次的价」走的那几行，换成那一天以前的价钱；单上写的、自己打的不动。回传换了几行
async function followDate(d) {
  const diffs = [], hists = await Promise.all(d.lines.map((l) => (l.itemId ? priceOf(d, l.itemId) : null)));
  for (const [i, l] of d.lines.entries()) {
    if (!l.itemId) continue;
    const hist = hists[i];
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
  Object.assign(d, { date: v, date2: null, dateUnset: false, dateFromPhoto: false, dateByNo: null, ok: { ...d.ok, date: 1 } });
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
// 单上写的字 → 新鱼名怎么写：「目力」两个字写得近，会被认成「助」
const newName = (raw) => ocr.cleanFishName(raw).replace(/助/g, '目力');
// 这一行的鱼名还没有记过，要新增
export const unnamed = (l) => !l.aside && !l.itemId && !l.also?.fish && !!newName(l.rawText);
// 等着核对的单跟着鱼名走：别张单刚加过、这张也写一样的就接上；鱼名改了、合到别的鱼去了，也跟着换（钱不动）。有换回传 true
export async function linkNames(d) {
  const items = await boats.listItems(d.boatId, { includeInactive: true }), active = items.filter((i) => i.active);
  let hit = false;
  for (const l of d.lines) {
    const it = l.itemId ? items.find((i) => i.id === l.itemId) || boats.findItemByText(items, l.itemName) : unnamed(l) && boats.findItemByText(active, newName(l.rawText));
    if (!it || (it.id === l.itemId && it.name === l.itemName)) continue;
    if (l.itemId) Object.assign(l, { itemId: it.id, itemName: it.name }); else await setFish([d], l, it, { quiet: true });
    hit = true;
  }
  return hit;
}
// 让她选是哪条鱼；单上写的字可以一按就新增。回传 鱼 / 'delete'（删掉这一行）/ null（取消）
async function chooseItem(boatId, rawText = '', { canDelete = false, from = '单上写', pic = null } = {}) {
  const items = await boats.listItems(boatId, { byUsage: true }), word = newName(rawText);
  if (word) { const share = (i) => [...word].filter((c) => i.name.includes(c)).length; items.sort((a, b) => share(b) - share(a)); } // 有同一个字的排前面
  const NEW = 'new', WRITE = 'write';
  const v = await new Promise((res) => {
    let val = null;
    const done = (x) => { val = x; close(); };
    const search = items.length > 9 ? h('input', { type: 'search', class: 'big-input', placeholder: '找鱼名（打 1 个字就行）', autocomplete: 'off', oninput: () => g.paint() }) : null;
    const g = fishGrid(word ? items.map((i) => ({ ...i, usageCount: 0 })) : items, done, { getQuery: () => search?.value.trim() });
    const close = openLayer([
      h('h2', { class: 'dlg-title' }, rawText ? `${from}「${rawText}」，是哪种鱼？` : '是哪种鱼？'), pic,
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
// 这一行是这种鱼；ds（同一批、同一艘船的草稿）里同样写法、也还没对过的别行一起改，不用一行行选。回传改到的草稿
async function setFish(ds, l, item, { quiet = false } = {}) {
  const key = newName(l.rawText) && fishKey(l.rawText), was = l.itemId;
  const same = (x) => x === l || (key && x.rawText && !x.checked && !x.also?.fish && fishKey(x.rawText) === key && (!x.itemId || (x.itemId === was && x.nameGuess)));
  const hits = ds.map((d) => [d, d.lines.filter(same)]).filter(([, ls]) => ls.length), n = hits.reduce((s, [, ls]) => s + ls.length, 0);
  for (const [d, ls] of hits) {
    const usual = (await receipts.usualQty(d.boatId)).get(item.id) || null, hist = await priceOf(d, item.id);
    for (const x of ls) {
      if (x.itemId !== item.id) receipts.relinkLine(x, item, hist, usual); // 本来就是这条鱼（她说「对」）：公斤、单价不动
      receipts.answered(x, { cell: 'name' });
      if (x.also?.fish) receipts.answered(x, { flag: 'fish' });
    }
  }
  if (n > 1 && !quiet && item.name !== newName(l.rawText)) toast(`另外 ${n - 1} 行也写「${newName(l.rawText)}」，一起改成「${item.name}」`);
  return hits.map(([d]) => d);
}
const apart = new Set(); // 她说过「不是同一种」的两个新鱼名：不用反过来再问一次
const pairOf = (a, b) => [a, b].sort().join('|');
// 还没有记过的鱼名：同一艘船、同样写法的合成一种，最后一次全部加进去；跟已经有的很像的先单独问
export async function nameTodos(ds, changed) {
  const out = [], kinds = new Map();
  for (const d of ds) for (const l of d.lines) {
    const name = newName(l.rawText), key = `${d.boatId}|${fishKey(name)}`;
    if (unnamed(l) && !kinds.has(key)) kinds.set(key, { key, d, l, name });
  }
  for (const boatId of new Set([...kinds.values()].map((k) => k.d.boatId))) {
    const items = await boats.listItems(boatId), mine = ds.filter((d) => d.boatId === boatId), fresh = [];
    for (const k of kinds.values()) {
      if (k.d.boatId !== boatId) continue;
      const use = async (it) => { if (it) await changed(await setFish(mine, k.l, it.id ? it : (await boats.ensureItems(boatId, [it.name])).get(it.name))); };
      const add = [`新增「${k.name}」`, () => use({ name: k.name }), 'primary'];
      const pick = async () => use(await chooseItem(boatId, k.l.rawText, { pic: linePic(k.d, k.l, 'name', await photoUrl(k.d.photoId)) }));
      const near = boats.similarItems([...items, ...fresh.map((x) => ({ name: x.name, aliases: [], active: 1 }))], k.name).filter((i) => !apart.has(pairOf(i.name, k.name))).slice(0, 2);
      const ask = (text, acts) => ({ key: 'name|' + k.key, where: 'line', d: k.d, idx: k.d.lines.indexOf(k.l), cell: 'name', level: 'red', title: `新鱼名「${k.name}」`, text, area: lineArea(k.d, k.l, 'name'), acts: [...acts, ['选别的鱼', pick]] });
      if (near.length) out.push(ask(`跟${near.map((i) => `「${i.name}」`).join('、')}很像，是同一种吗？`, [...near.map((i) => [`是，用「${i.name}」`, () => use(i), 'yes-btn']), ['不是，' + add[0], () => { for (const i of near) apart.add(pairOf(i.name, k.name)); return add[1](); }, 'yes-btn']]));
      else fresh.push({ ...k, pick, one: ask('以前没有记过这种鱼，要加进去吗？', [add]) });
    }
    if (fresh.length < 2) { out.push(...fresh.map((k) => k.one)); continue; }
    out.push({
      key: 'names|' + boatId, where: 'names', d: fresh[0].d, level: 'red', title: `${fresh.length} 种新鱼名`, text: '以前没有记过这几种鱼。字不对的点一下改，都对就一次加进去。',
      chips: fresh.map((k) => [k.name, k.pick]),
      acts: [['全部加进去', async () => {
        const made = await boats.ensureItems(boatId, fresh.map((k) => k.name)), hit = new Set();
        for (const k of fresh) for (const d of await setFish(mine, k.l, made.get(k.name), { quiet: true })) hit.add(d);
        toast(`加了 ${fresh.length} 种鱼`);
        await changed([...hit]);
      }, 'primary big']],
    });
  }
  return out;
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
  const others = (await ocr.getQueue()).filter((q) => q.draft && q.photoId !== d.photoId).map((q) => q.draft.boatId); // 同一批别张还在用那艘船：不收
  if (d.taught && d.taught !== b.id && !others.includes(d.taught)) await boats.setBoatCode(d.taught, '');
  if (d.made && d.made !== b.id && !others.includes(d.made) && !(await db.receiptsOfBoat(d.made)).length) await boats.deleteBoat(d.made);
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

// ═════════ 那一格的照片 ═════════
// 这一行在照片上哪里 [上, 左, 下, 右]：上下用量好的格子（照片斜了，左边和右边高低不同），左右用识别给的；没有量到就只用识别给的，都没有就是 null
function lineArea(d, l, cell) {
  const g = d.grid?.v === 2 && Number.isInteger(l?.row) ? d.grid.rows[l.row - 1] : null, b = l?.box || (g && [g[0], d.grid.q ?? Math.max(0, g[1] - 300), g[2], g[3]]);
  if (!b) return null;
  const by = cell === 'name' && d.lines.some((x) => x.parts?.length) ? 300 : 1000; // 有写每篓公斤（61-30）的单，鱼名写在数量旁边，不在最左边
  const [x0, x1] = cell === 'name' ? [Math.max(0, b[1] - by), b[1]] : cell === 'row' ? [0, b[3]] : cell === 'amt' ? [b[1], 1000] : [b[1], b[3]];
  const [y0, y1] = g ? [g[0], g[2]].map((y) => y + (d.grid.t || 0) * ((x0 + x1 - g[1] - g[3]) / 2)) : [b[0], b[2]];
  return [y0, x0, y1, x1];
}
// 照片上的一小块，放大给她看：左右可以滑，点一下看整张
function photoPart(url, [top, left, bottom, right]) {
  const img = h('img', { src: url, alt: '单上这一格' }), box = h('div', { class: 'strip', onclick: () => showPhoto(url) }, img);
  const fit = () => {
    const W = img.naturalWidth, H = img.naturalHeight, vw = box.clientWidth, vh = box.clientHeight;
    if (!W || !vw) return;
    const most = vh / (((bottom - top) / 1000) * H * 1.9); // 上下各多露半行：单拍歪一点也看得到
    const f = Math.max(most * 0.7, Math.min(most, vw / (((right - left) / 1000) * W * 1.1))); // 整块尽量一起看得到
    img.style.width = `${W * f}px`;
    img.style.marginTop = `${vh / 2 - ((top + bottom) / 2000) * H * f}px`;
    box.scrollLeft = Math.min((left / 1000) * W * f - 6, ((left + right) / 2000) * W * f - vw / 2);
  };
  img.addEventListener('load', fit);
  requestAnimationFrame(fit);
  return box;
}
const linePic = (d, l, cell, url) => { const a = url && lineArea(d, l, cell); return a ? photoPart(url, a) : null; };

// ═════════ 问问题的那一条 ═════════
// 换了一题（或换成「存」）的头 0.4 秒不理：连按两下，第二下才不会把下一题也答掉；同一颗按钮做完之前再按也不理
const shown = {}; // 哪个位置（问题 / 存）现在是哪一题、什么时候换上来的
export function calm(key, place = 'ask') {
  if (shown[place]?.key !== key) shown[place] = { key, at: performance.now() };
  let busy = false;
  return (run) => async () => {
    if (busy || performance.now() - shown[place].at < 400) return;
    busy = true;
    try { await run(); } finally { busy = false; }
  };
}
// 一次问一处：什么地方、什么问题、那一格的放大照片、一按就好的按钮。left 还有几处；skip 右上角的小字按钮
//   x = { key, title, text, level, area 照片上哪里, chips / acts [[字, 做什么, 样子]], day 选别的日子 }
export function askPanel(bar, x, { url, left, skip = null }) {
  const acts = x.acts.filter(Boolean), safe = calm(x.key), count = left > 1 ? `还有 ${left} 处` : '最后 1 处';
  const sig = x.area && bar.isConnected ? JSON.stringify([x.key, x.idx, x.title, x.text, acts.map((a) => a[0]), !!skip]) : null;
  const old = bar.querySelector('.p-count');
  if (sig && old && bar.sig === sig) { old.textContent = count; return; } // 同一题：只换「还有几处」，照片不要闪
  bar.sig = sig;
  const pic = url && x.area ? photoPart(url, x.area) : null;
  if (url && !pic && !x.chips) acts.push(['照片', () => showPhoto(url), 'p-pic']);
  fill(bar,
    h('div', { class: 'p-top' }, h('b', null, x.title), h('div', { class: 'p-side' }, h('span', { class: 'p-count' }, count), skip)),
    x.text ? h('p', { class: 'p-text' + (x.level === 'red' ? ' red' : '') }, x.text) : null,
    x.chips ? h('div', { class: 'chips' }, x.chips.map(([label, run]) => btn(label, safe(run), 'chip'))) : null,
    pic,
    h('div', { class: 'p-acts' }, acts.map(([label, run, cls = 'plain']) => btn(label, safe(run), cls)), x.day ? dayButton('别的日子', '', x.day) : null));
}

// ═════════ 输入一行 ═════════
let editorOpen = false; // 连按两下只开一层
// idx = 改第几行（没有就是加一行）；field 先填哪一格；heard = 用说的听到的数字
// done(kind, 那一行, 原来第几行)：kind = add / edit / del
async function openLine(d, { item = null, idx = null, field = 'qty', heard = null, url = null }, done) {
  if (editorOpen || document.querySelector('.layer')) return;
  editorOpen = true;
  try {
    const l0 = idx != null ? d.lines[idx] : null, it = item || { id: l0.itemId, name: l0.itemName }; // 还不知道是哪种鱼的（id 是空的）也可以先改数字
    lineEditor(d, it, l0, { hist: it.id ? await priceOf(d, it.id) : null, usual: await receipts.usualQty(d.boatId), field, heard, url }, done);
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

  async function save() {
    const q = qty(), p = price();
    if (q && !p) { active = 'price'; note = ''; return paint(); }
    if (!(q && p && lineAmount(q, p) > 0)) return;
    close();
    toast(`${l0 ? '改好了' : '加进去了'}　${item.name}　RM ${showRM(lineAmount(q, p))}`);
    const all = [...baskets, ...(now() ? [now()] : [])];
    const extra = { priceSrc: src, ...(baskets.length ? { parts: all.map((m) => m / 1000), partsMilli: q } : {}) };
    let l = l0;
    if (l0) {
      if (l0.itemId !== item.id) await setFish([d], l0, item); // 刚才按「换」换了鱼名
      delete l0.maybeSub;
      receipts.patchLine(l0, { ...extra, qtyMilli: q, priceCents: p, checked: true, aside: 0, autoAside: null, struck: 0, ...(l0.confidence ? { histCents: hist } : {}) });
    } else {
      l = receipts.makeLine(item, q, p, extra);
      d.lines.push(l);
    }
    done(l0 ? 'edit' : 'add', l);
  }
  const swap = async () => { // 换鱼名：公斤不动；单价照规则重挑（自己打的留着）。按「改好了」才真的换
    const it = await chooseItem(d.boatId, l0?.rawText || '');
    if (!it || it.id === item.id) return;
    item = it;
    hist = await priceOf(d, it.id);
    if (src !== 'typed') {
      const to = l0 ? receipts.relinkLine(structuredClone(l0), it, hist) : { priceCents: hist, priceSrc: hist != null ? 'hist' : null };
      f.price = { str: to.priceCents ? formatRM(to.priceCents) : '', fresh: !!to.priceCents };
      src = to.priceSrc ?? null;
    }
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
    l0 ? linePic(d, l0, 'qty', url) : null,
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
    const put = (x) => { x.lines.splice(Math.min(i, x.lines.length), 0, l); return x; };
    const cur = await receipts.loadDraft();
    if (cur?.draftId === d.draftId) await receipts.saveDraft(put(cur));
    else { const q = (await ocr.getQueue()).find((x) => x.draft?.draftId === d.draftId); if (!q) return; await ocr.setQueueDrafts([put(q.draft)]); }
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
// 存好了：还有别张就回到整批那一页；都做完了给她看这张（或这一批），可以马上发给船家
async function afterSave(r, d) {
  if (r.photoId) await ocr.removeFromQueue(r.photoId);
  await refreshSettings();
  sync.kick();
  state.recMonth = state.monMonth = monthOf(r.date); // 旧单存进以前的月份：看记录、月结就先翻到那个月
  if (d.editingId) { toast(`改好了　RM ${showRM(r.totalCents)}`); return closeTo('#/receipt/' + r.id); }
  toast(`存好了　RM ${showRM(r.totalCents)}`);
  if (!d.photoId) { state.just = [r.id]; return go('#/receipt/' + r.id, { level: 1 }); }
  state.just = [...state.just.filter((id) => id !== r.id), r.id];
  if (d.clean && !d.touched && state.settings?.autoSave == null) await offerAuto();
  if ((await ocr.getQueue()).length) return closeTo('#/batch');
  go(state.just.length > 1 ? '#/saved/just' : '#/receipt/' + r.id, { level: 1 });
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
export async function dropSlip(d) {
  const q = d.photoId ? (await ocr.getQueue()).find((x) => x.photoId === d.photoId) : null, batch = location.hash === '#/batch';
  if (!batch) await receipts.clearDraft();
  if (q) await ocr.removeFromQueue(q.photoId);
  undoBar('这张单不要了', async () => {
    if (q) { await ocr.addToQueue(q.photoId, { ...q, draft: d }); return location.hash === '#/batch' ? redraw() : openQueued(q); }
    if (!(await freeDraftSlot())) return;
    await receipts.saveDraft(d);
    go(draftPage(d), { fresh: true });
  });
  if (batch) return redraw();
  if (q && (await ocr.getQueue()).length) return closeTo('#/batch');
  go('#/home');
}

// ═════════ 一张单要看的地方 ═════════
// 核对一张、整批核对（batch.js）都用这一份，问的、按的都一样
//   changed([改过的草稿]) 存起来、重画；drop(d) 这张不要了；open() 打开整张来看（整批核对才有）；orig 改的是哪张旧单
//   others() 同一艘船、还没存的别张单 [{ no, date, sure, before }]：before = 同一批排在前面的，单号不能一样
//   ds() 同一艘船的草稿：同样写法的鱼名一起改
export function slipDesk(d, { changed, drop, open = null, url = null, orig = null, others = () => [], ds = () => [d] }) {
  const isNew = !d.editingId, save = () => changed([d]);
  const okay = (what) => { d.ok = { ...d.ok, [what]: 1 }; return save(); };
  const lineDone = (kind, l, i) => { if (kind === 'del') undoLine(d, l, i); return save(); };
  const cut = (idx) => lineDone('del', d.lines.splice(idx, 1)[0], idx);
  const pick = async (l, item) => { if (item) await changed(await setFish(ds(), l, item)); };
  const setNo = async (v) => {
    Object.assign(d, { no: v, no2: null });
    if (d.dateByNo && d.dateByNo.forNo !== v) Object.assign(d, { dateUnset: true, dateByNo: null }); // 日期是照单号排的：重排
    await autoDate(d, others());
    return okay('no');
  };
  const changeNo = async () => { const v = await numberPrompt({ title: '单号', value: d.no }); if (v !== null) await setNo(v); };
  const pickDay = async (v) => { if (v) { await setDay(d, v); await save(); } };
  const onHead = async (what) => {
    if (what === 'no') return changeNo();
    if (what === 'date') return pickDay(await askDay(d));
    if (await changeBoat(d)) await save();
  };
  const onCell = async (idx, what) => {
    const l = d.lines[idx];
    if (l.aside) {
      const v = await chooseDialog({ title: `「${l.itemName}」这行没有算进总数`, options: [{ label: '要算进去', value: 'in' }, { label: '删掉这一行', value: 'del' }] });
      if (v === 'in') { receipts.patchLine(l, { aside: 0, autoAside: null, struck: 0 }); return save(); }
      return v === 'del' ? cut(idx) : null;
    }
    if (what !== 'name') return openLine(d, { idx, field: what, url }, lineDone);
    const it = await chooseItem(d.boatId, l.rawText || '', { canDelete: true, pic: linePic(d, l, 'name', url) });
    return it === 'delete' ? cut(idx) : pick(l, it);
  };
  const addLine = async () => { const it = await chooseItem(d.boatId); if (it) openLine(d, { item: it }, lineDone); };

  // ── 要她看的地方，照顺序：[{ key, d, where: no/date/line/total/solo, idx, cell, level, title, text, area 照片上哪里, acts, day }] ──
  async function findTodo() {
    const out = [], ok = d.ok || {}, sum = sumTotal(d.lines), today = todayStr(), extra = others(), no = normNo(d.no), n = Number(d.no);
    const add = (x) => out.push({ key: [d.draftId, x.where, x.id].join('|'), d, ...x });

    const same = await receipts.findSameNo(d.boatId, d.no, d.editingId);
    if (same && (!orig || normNo(orig.no) !== no || orig.boatId !== d.boatId)) { // 旧资料里早就重复的不挡
      const twin = isNew && (same.date === d.date || same.totalCents === sum);
      add({ where: 'no', level: 'red', title: `单号 ${d.no}`, text: `${twin ? '这张单存过了' : '已经有这个单号的单'}：${formatDateCN(same.date)}，RM ${showRM(same.totalCents)}`,
        acts: [isNew && ['同一张，不用再存', () => drop(d), 'primary'], ['看那张', () => go('#/receipt/' + same.id)], ['改单号', changeNo]] });
    } else if (no && extra.some((x) => x.before && normNo(x.no) === no)) {
      add({ where: 'no', level: 'red', title: `单号 ${d.no}`, text: '这一批有两张都是这个单号，是同一张拍了两次吗？', acts: [['同一张，拿掉', () => drop(d), 'primary'], ['改单号', changeNo]] });
    } else if (isNew && !ok.no) {
      const far = d.noFromPhoto ? await receipts.farNo(d.boatId, d.no, extra.map((x) => x.no)) : null;
      if (d.no2) add({ where: 'no', level: 'strong', title: '单号', text: `单号看成 ${d.no} 或 ${d.no2}，单上写哪个？`, acts: [...[d.no, d.no2].map((v) => [v, () => setNo(v), 'yes-btn']), ['自己改', changeNo]] });
      else if (!d.noFromPhoto || far) add({ where: 'no', level: 'strong', title: '单号', text: far ? `单号 ${d.no} 跟最近的 ${far} 差很远，是不是看错了？` : `单上的单号看不清，先填 ${d.no}`, acts: [['没错', () => okay('no'), 'yes-btn'], ['改单号', changeNo]] });
    }

    if (d.dateUnset) {
      const { prev, next } = await receipts.neighborDates(d.boatId, d.no, d.editingId, extra), days = receipts.datesBetween(prev, next, addDays), acts = [];
      const put = (v, why) => { if (v && acts.length < 3 && !acts.some((a) => a.v === v)) acts.push(Object.assign([`${formatDateCN(v)}（${why}）`, () => pickDay(v)], { v })); };
      if (days.length && days.length <= 3) days.forEach((v) => put(v, '照单号'));
      else { put(prev?.date, '跟前一张同一天'); put(next?.date, '跟后一张同一天'); }
      put(d.shotDate, '拍照那天');
      put(today, '今天');
      put(addDays(today, -1), '昨天');
      add({ where: 'date', level: 'red', title: '日期', text: '单上没写日期。看一下纸单，是哪一天的？', acts, day: pickDay });
    } else if (isNew && !ok.date) {
      // 单号是照日子用的：跟前后几张排起来不顺的，才问她
      const near = await receipts.nearDates(d.boatId, d.no, null, extra), odd = receipts.oddDates([...near, { no: String(d.no), n, date: d.date }].sort((a, b) => a.n - b.n));
      const good = near.filter((x) => !odd.has(x.no)), prev = good.filter((x) => x.n < n).at(-1), next = good.find((x) => x.n > n);
      const b = d.dateByNo, days = receipts.datesBetween(prev, next, addDays), wrong = odd.has(String(d.no));
      const years = !!d.date2 && d.date2.slice(4) === d.date.slice(4); // 只有年份不一样
      const day = formatDateCN(d.date), said = (x) => `${x.no} 是 ${formatDateCN(x.date)}`;
      const why = b ? `单上没写日期，照单号排是 ${day}（${said(b.prev)}，${said(b.next)}）`
        : years ? `照单上写的年份是 ${day}，一年多以前了。这张单是哪一年的？`
        : d.date2 ? `日期看成 ${day} 或 ${formatDateCN(d.date2)}，单上写哪个？`
          : !d.dateFromPhoto ? '' : d.date > today ? `日期看成 ${day}，比今天还晚`
            : wrong ? `日期看成 ${day}，可是 ${[prev, next].filter(Boolean).map(said).join('，')}`
              : d.date < addDays(today, -35) && !near.some((x) => x.date >= addDays(d.date, -31) && x.date <= addDays(d.date, 31)) ? `日期看成 ${day}，是一个多月以前` : '';
      const list = [d.date, d.date2, ...(days.length <= 3 ? days : []), ...(wrong && !days.length ? [prev?.date, next?.date] : [])];
      if (why) add({ where: 'date', level: 'strong', title: '日期', text: why, area: d.dateBox, day: pickDay, acts: [...new Set(list.filter(Boolean))].sort((p, q) => ((p > q) !== years ? 1 : -1)).map((v) => [years ? `${v.slice(0, 4)} 年` : formatDateCN(v) + (v === d.date && !d.date2 ? '，没错' : ''), () => pickDay(v), 'yes-btn']) });
    }

    const sure = receipts.totalProven(d), rowNo = new Map(slipRows(d.lines).map((r) => [r.idx, r.no]));
    for (const idx of d.lines.map((_, i) => i).sort((a, b) => rowNo.get(a) - rowNo.get(b))) {
      const l = d.lines[idx];
      for (const x of receipts.lineIssues(l, sure)) {
        if (x.level === 'weak' || (x.cell === 'name' && unnamed(l))) continue; // 没记过的鱼名留到最后一起问（nameTodos）
        const guess = x.cell === 'name' && !x.flag && l.itemId; // 同样猜的鱼名，整批只问一次
        add({ where: 'line', id: [l.lineId, x.cell, x.flag], ...(guess ? { key: ['guess', d.boatId, fishKey(l.rawText), l.itemId].join('|') } : {}),
          idx, cell: x.cell, level: x.level, title: `第 ${rowNo.get(idx)} 行 ${l.itemName}`, text: x.text, area: lineArea(d, l, x.cell), acts: lineActs(l, idx, x) });
      }
    }
    const w = d.writtenTotalCents;
    if (w != null && w !== sum && !ok.total) add({ where: 'total', level: 'strong', title: '总计', text: `船家写 ${showRM(w)}，算出来 ${showRM(sum)}，差 ${showRM(Math.abs(w - sum))}`, area: d.totalBox, acts: [['照算出来的', () => okay('total'), 'yes-btn']] });
    if (isNew && d.solo && !ok.solo && !sure) {
      add({ where: 'solo', level: 'strong', title: '整张对一下', text: '这张只认了一次字，没有第二次可以对，可能有看错的。请对着照片看一遍。', acts: [open && ['打开来对', open, 'primary'], [open ? '不用对' : '对过了', () => okay('solo'), open ? 'plain' : 'yes-btn']] });
    }
    return out;
  }
  // 两次看到的鱼名不一样，她选了一个：记过的就是那条鱼；没记过的，跟别的新鱼名最后一起加
  const takeFish = async (l, f) => {
    l.rawText = f.rawText; // 只有对的那个写法才记成别名
    const item = f.itemId ? { id: f.itemId, name: f.itemName } : boats.findItemByText(await boats.listItems(d.boatId), newName(f.rawText)); // 认的时候还没有、刚才别张单加过了
    if (item) return pick(l, item);
    receipts.relinkLine(l, null);
    receipts.answered(l, { flag: 'fish' });
    return save();
  };
  function lineActs(l, idx, x) {
    const done = (patch) => () => {
      const hit = new Set([d]);
      if (patch) receipts.patchLine(l, patch);
      else if (x.cell === 'price') for (const e of ds()) for (const y of e.lines) { // 她说这个价钱没错：同一批里同一种鱼，也拿这个价来比
        if (y !== l && y.itemId === l.itemId && y.priceSrc === 'slip' && y.histCents === l.histCents) { y.histCents = l.priceCents; hit.add(e); }
      }
      receipts.answered(l, x);
      return changed([...hit]);
    };
    const fixes = x.fixes.map((f) => [f.label, f.drop ? () => cut(idx) : f.fish ? () => takeFish(l, f.fish) : done(f.patch), x.yes === null ? 'yes-btn' : 'primary']); // 两个里面选一个：两颗一样大
    const yes = x.yes && [x.yes, x.cell === 'name' ? () => pick(l, { id: l.itemId, name: l.itemName }) : done(), 'yes-btn'];
    if (x.cell === 'name') return [...fixes, l.itemId && yes, [l.itemId || fixes.length ? '选别的鱼' : '选鱼名', () => onCell(idx, 'name'), l.itemId || fixes.length ? 'plain' : 'primary']];
    if (x.cell === 'row') return x.flag === 'only' ? [yes, ...fixes] : [...fixes, yes]; // 最可能对的放前面
    if (x.level === 'red') { // 别行都写了单价、只有这行没写：多半是小计或划掉的，「不算」放前面
      const no = x.cell === 'price' && l.blankPrice, put = [x.cell === 'qty' ? '填公斤' : '填单价', () => onCell(idx, x.cell), no ? 'plain' : 'primary'], skip = ['这行不算', done({ aside: 1 }), no ? 'primary' : 'plain'];
      return no ? [skip, put] : [put, skip];
    }
    return [...fixes, yes, ['自己改', () => onCell(idx, x.cell === 'price' ? 'price' : 'qty')]];
  }
  return { findTodo, onHead, onCell, addLine };
}

// ═════════ 核对（纸单表格）═════════
// 上面是跟纸单一样的表格，下面一格一格带她看有疑问的地方；没有疑问了就是一个大大的「确认保存」
export async function pageConfirm(show) {
  const d = await receipts.loadDraft();
  if (!d) return go('#/home');
  if (!d.editingId && d.source !== 'photo') return go('#/edit', { replace: true });
  const isNew = !d.editingId, url = await photoUrl(d.photoId), orig = isNew ? null : await receipts.getReceipt(d.editingId);
  let near = await queueDates(d), boatId = d.boatId, todo = [];
  await autoDate(d, near).catch((e) => console.error(e));
  const box = h('div'), under = h('div', { class: 'stack slip-under' }), bar = h('div', { class: 'bottom-bar panel' });

  const changed = async () => {
    d.touched = 1;
    if (d.boatId !== boatId) { boatId = d.boatId; near = await queueDates(d); }
    await receipts.saveDraft(d);
    await paint();
  };
  const desk = slipDesk(d, { changed, drop: dropSlip, url, orig, others: () => near });

  function paintBar(x) {
    const save = () => saveSlip(d, gridJob);
    if (x) return askPanel(bar, x, { url, left: todo.length, skip: todo.some((t) => t.level === 'red') ? null : btn('直接保存', save, 'p-skip') });
    fill(bar, btn([h('span', null, isNew ? '确认保存' : '保存修改'), h('span', null, `RM ${showRM(sumTotal(d.lines))}`)], calm(d.draftId, 'save')(save), 'primary big wrap'));
  }
  async function paintUnder() {
    const w = d.writtenTotalCents, miss = isNew ? await receipts.missingNosBefore(d.boatId, d.no) : [];
    fill(under,
      w != null && w === sumTotal(d.lines) ? h('p', { class: 'ok-line' }, icon('check'), '跟船家写的总计一样') : null,
      miss.length ? h('p', { class: 'small-note' }, `前面的单号 ${miss.join('、')} 还没有记到。有漏的话记得补。`) : null);
  }
  // 现在要看的那一行滑到看得到的地方（下面那一条会挡住）
  function showCur(x) {
    const el = x && box.querySelector({ line: 'tr.cur', total: 'tr.tot', no: '.slip-head', date: '.slip-head' }[x.where] || 'none');
    if (!el) return;
    const r = el.getBoundingClientRect(), room = window.innerHeight - bar.getBoundingClientRect().height;
    if (r.top < 60 || r.bottom > room - 8) window.scrollBy({ top: r.top - Math.max(60, room * 0.4), behavior: 'smooth' });
  }
  async function paint() {
    todo = [...await desk.findTodo(), ...await nameTodos([d], changed)];
    const x = todo[0] || null;
    fill(box, await slipView(d, { draft: true, sure: receipts.totalProven(d), cur: x?.where === 'line' ? x : null, onCell: desk.onCell, onHead: desk.onHead }));
    await paintUnder();
    paintBar(x);
    fitBar();
    showCur(x);
  }

  // 照片上的格子：先出画面，再慢慢量；还没有放大照片的那一题，量好了就看得到
  let alive = true;
  window.addEventListener('page-change', () => { alive = false; }, { once: true });
  const gridJob = !d.gridAsk ? null : ocr.measureGrid(d.photoId, d.gridAsk).catch(() => null).then(async (grid) => {
    delete d.gridAsk;
    if (grid) d.grid = grid;
    const cur = await receipts.loadDraft();
    if (cur?.draftId === d.draftId) { delete cur.gridAsk; if (grid) cur.grid = grid; await receipts.saveDraft(cur); }
    if (alive && grid && todo[0]?.where === 'line' && !todo[0].area) await paint();
  });

  const back = async () => {
    if (isNew) { toast('帮你存着，随时可以接着核对'); return goBack(); }
    if (await editTouched(d) && !(await confirmDialog({ title: '修改还没有保存', ok: '不改了', cancel: '接着改', danger: true }))) return;
    await receipts.clearDraft();
    closeTo('#/receipt/' + d.editingId);
  };
  const drop = async () => { if (await confirmDialog({ title: '这张单不要了？', text: d.photoId ? '照片还留在手机里。' : '', ok: '不要了', cancel: '接着核对', danger: true })) dropSlip(d); };
  show(
    topBar(isNew ? '核对一下' : '修改这张单', back),
    box, under,
    h('div', { class: 'row3 slip-tools' },
      btn([icon('plus'), '加一行'], desk.addLine, 'plain'),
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
