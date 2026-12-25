// 【Claude（Anthropic）制作 · 算鱼账 第一阶段】
// boats.js —— 渔船、鱼名、别名；鱼名使用次数和下一个单号（都从单据推算）
// 渔船和鱼名可停用或软删除；旧单存的是快照，改名、停用、删除都不影响旧单

import * as db from './db.js';
import { heldDupIds } from './calc.js';
import { rebuildDayPrices } from './prices.js';
import { fishKey } from './reads.js';

export const SEED_ITEMS = [
  '毛仔', '大蓝成', '牛腩', '利仔', '成仔', '什鱼', '三班', '双牙', '目空', '咕',
  '中毛', '大毛', '蓝成', '牛尾', '大板', '中板', '金板', '石仔', '硬尾', '大目力',
  '目力', '午鱼', '甘文', '圆利', '白月', '来哥', '黄尾', '中牛', '大牛',
];

const uuid = () => crypto.randomUUID();

function cleanName(s) {
  const v = String(s ?? '').trim().replace(/\s+/g, ' ');
  if (!v) throw new db.UserError('名字不能空着');
  if (v.length > 20) throw new db.UserError('名字太长了，最多 20 个字');
  return v;
}

const bySort = (a, b) => (a.sortOrder || 0) - (b.sortOrder || 0);

// ───────── 渔船 ─────────
export async function listBoats(includeInactive = true) {
  return (await db.dbGetAll('boats')).filter((b) => !b.deleted && (includeInactive || b.active)).sort(bySort);
}

export const getBoat = (id) => db.dbGet('boats', id);

// 看记录、月结用：还有单子的船都算，停用的、删掉的也在（钱还没算完，不能跟着船一起不见）；删掉的排后面
export async function boatsWithSlips() {
  const has = new Set((await db.allReceipts()).filter((r) => !r.deleted).map((r) => r.boatId));
  return (await db.dbGetAll('boats')).filter((b) => !b.deleted || has.has(b.id)).sort((a, b) => (a.deleted - b.deleted) || bySort(a, b));
}
// 删掉的船（渔船页最下面可以拿回来）；并进别的船的不算
export const listDeletedBoats = async () => (await db.dbGetAll('boats')).filter((b) => b.deleted && !b.mergedInto).sort((a, b) => b.updatedAt - a.updatedAt);

export async function addBoat(name) {
  name = cleanName(name);
  return db.tx(['boats'], 'readwrite', async (t) => {
    const all = (await db.getAll(t, 'boats')).filter((b) => !b.deleted);
    if (all.some((b) => b.name === name)) throw new db.UserError('已经有这艘船了');
    const row = db.newRow({ id: uuid(), name, code: '', note: '', sortOrder: Math.max(0, ...all.map((b) => b.sortOrder || 0)) + 1, active: 1 });
    await db.putRow(t, 'boats', row);
    return row;
  });
}

export async function renameBoat(id, name) {
  name = cleanName(name);
  return db.tx(['boats'], 'readwrite', async (t) => {
    const all = (await db.getAll(t, 'boats')).filter((b) => !b.deleted);
    if (all.some((b) => b.name === name && b.id !== id)) throw new db.UserError('已经有这艘船了');
    const row = all.find((b) => b.id === id);
    if (!row) throw new db.UserError('找不到这艘船');
    row.name = name;
    await db.putRow(t, 'boats', row);
    return row;
  });
}

// 船号：单上手写的船名或号码（例如 5000），拍照时用来自动认出是哪艘船
export const setBoatCode = (id, code) => db.updateRow('boats', id, (b) => { b.code = String(code ?? '').trim().slice(0, 20); });
const boatKey = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase();
// 单上写的船名/船号 → 哪艘船（船名或船号一模一样才算，不猜）
export function findBoatByText(list, text) {
  const k = boatKey(text);
  if (!k) return null;
  const hits = list.filter((b) => boatKey(b.code) === k || boatKey(b.name) === k);
  return hits.length === 1 ? hits[0] : null;
}
// 这艘船纸单的颜色（照片读到的会自动记住；auto=0 是她自己选的，照片不再盖过）
export const setSlipStyle = (id, style) => db.updateRow('boats', id, (b) => {
  if (JSON.stringify(b.slipStyle || null) === JSON.stringify(style || null)) return false;
  b.slipStyle = style || null;
});

export const boatMatchesText = (b, text) => !!text && (boatKey(b.code) === boatKey(text) || boatKey(b.name) === boatKey(text));

// 第一张单就写了船号、手机里却只有还没用过的示范船：那艘就是它，改成单上的名字（鱼名表照用）
export const isUnusedDemo = async (b) => b.note === '示范渔船，可以改名' && !(await db.receiptsOfBoat(b.id)).length;
export const claimDemo = (id, text) => db.updateRow('boats', id, (b) => { b.name = cleanName(text); b.code = cleanName(text); b.note = ''; });

// 以前的示范渔船带了没意义的船号「A」：清掉，免得挡住拍照认船号
export async function clearDemoCode() {
  for (const b of await listBoats(true)) if (b.code === 'A' && b.note === '示范渔船，可以改名') await setBoatCode(b.id, '');
}

export const setBoatActive = (id, active) => db.updateRow('boats', id, (b) => { if (b.active === active) return false; b.active = active; });
export const deleteBoat = (id) => db.updateRow('boats', id, (b) => { if (b.deleted) return false; b.deleted = 1; });
export const restoreBoat = (id) => db.updateRow('boats', id, (b) => { if (!b.deleted) return false; b.deleted = 0; });
// 月结「已结清」标记：存在渔船的 settled = { '2026-12': 时间戳 } 里，自动同步到别的手机
// sum = { total, count }：结清那时候的总数和张数，记在 settledInfo；之后单子有变，月结页看得出来差多少
export const setMonthSettled = (boatId, month, settled, sum = null) => db.updateRow('boats', boatId, (b) => {
  const map = { ...(b.settled || {}) }, info = { ...(b.settledInfo || {}) };
  if (settled) {
    map[month] = Date.now();
    if (sum) info[month] = { total: sum.total, count: sum.count };
  } else {
    delete map[month];
    delete info[month];
  }
  b.settled = map;
  b.settledInfo = info;
});

// 撤销时把结清记号原样标回去：list = SettledError 给的那几个月
export async function relock(list) {
  for (const x of list) await db.updateRow('boats', x.boatId, (b) => {
    b.settled = { ...(b.settled || {}), [x.month]: x.at };
    if (x.info) b.settledInfo = { ...(b.settledInfo || {}), [x.month]: x.info };
    const auto = b.ledger?.['s' + x.month]; // 改回未结清时自动补的那笔付款，也收回来
    if (auto) b.ledger = { ...b.ledger, ['s' + x.month]: { ...auto, deleted: 1 } };
  });
}

// ───────── 付款、借支、扣款 ─────────
// 记在渔船的 ledger = { 编号: { month, kind, cents, date, note, at, by, deleted? } }，跟着渔船同步到别的手机。
// 三种都是「已经给了船家、或不用给的钱」：还欠 = 这个月的鱼钱 − 全部加起来。删掉的只做记号，不真的拿掉
export const LEDGER_KINDS = { paid: '付款', advance: '借支', deduct: '扣款' };
export const ledgerOf = (boat, month) => Object.entries(boat?.ledger || {})
  .filter(([, e]) => e.month === month && !e.deleted).map(([id, e]) => ({ id, ...e }))
  .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.at - b.at));
export const ledgerSum = (boat, month) => ledgerOf(boat, month).reduce((s, e) => s + e.cents, 0);
export async function addLedger(boatId, { month, kind, cents, date, note = '', by = null }) {
  if (!LEDGER_KINDS[kind] || !(cents > 0)) throw new db.UserError('请先填多少钱');
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  await db.updateRow('boats', boatId, (b) => {
    b.ledger = { ...(b.ledger || {}), [id]: { month, kind, cents, date, at: Date.now(), ...(note ? { note: String(note).trim().slice(0, 30) } : {}), ...(by ? { by } : {}) } };
    if (JSON.stringify(b).length > 45000) throw new db.UserError('这艘船的付款记录太多，放不下了'); // 云端一笔资料最多 5 万个字
  });
  return id;
}
export const setLedgerDeleted = (boatId, id, deleted) => db.updateRow('boats', boatId, (b) => {
  const e = b.ledger?.[id];
  if (!e || !!e.deleted === !!deleted) return false;
  b.ledger = { ...b.ledger, [id]: { ...e, deleted: deleted ? 1 : 0 } };
});
// 两部手机各记了一笔：两边的都要。删掉的以删掉为准
export function mergeLedger(a, b) {
  const out = { ...(a || {}) };
  for (const [id, e] of Object.entries(b || {})) out[id] = out[id] ? { ...out[id], ...(e.deleted || out[id].deleted ? { deleted: 1 } : {}) } : e;
  return out;
}

// 按 ▲▼ 调顺序：交换后整列重新编号 1、2、3…
async function move(store, rows, id, dir) {
  const i = rows.findIndex((r) => r.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= rows.length) return;
  await db.tx([store], 'readwrite', async (t) => {
    const fresh = [];
    for (const r of rows) fresh.push(await db.get(t, store, r.id));
    [fresh[i], fresh[j]] = [fresh[j], fresh[i]];
    for (let k = 0; k < fresh.length; k++) {
      if (fresh[k].sortOrder !== k + 1) { fresh[k].sortOrder = k + 1; await db.putRow(t, store, fresh[k]); }
    }
  });
}
export const moveBoat = async (id, dir) => move('boats', await listBoats(true), id, dir);

// ───────── 鱼名 ─────────
// byUsage=true：开单用，按使用次数多→少，同次数按顺序；否则按管理页顺序
export async function listItems(boatId, { includeInactive = false, byUsage = false } = {}) {
  return db.tx(['items', 'itemStats'], 'readonly', async (t) => {
    const items = (await db.getAllByIndex(t, 'items', 'boatId', boatId)).filter((i) => !i.deleted && (includeInactive || i.active));
    const stats = await Promise.all(items.map((it) => db.get(t, 'itemStats', it.id))); // 一起要，不要一条条等：鱼名多的船，慢的手机要等半秒
    const out = items.map((it, i) => ({ ...it, usageCount: stats[i]?.usageCount || 0, lastUsedAt: stats[i]?.lastUsedAt || 0 }));
    out.sort(byUsage ? (a, b) => b.usageCount - a.usageCount || bySort(a, b) : bySort);
    return out;
  });
}

export const getItem = (id) => db.dbGet('items', id);

// 这艘船里，这个写法是不是已经被某条鱼用了（名字或别名）
function usedBy(items, text, exceptId) {
  return items.find((i) => !i.deleted && i.id !== exceptId && (i.name === text || i.aliases.some((a) => a.text === text)));
}
// 照名字或别名找鱼（名字一样的优先）
export const findItemByText = (items, text) => (text ? items.find((i) => !i.deleted && i.name === text) || usedBy(items, text) || null : null);
// 新一条鱼的资料
const itemRow = (boatId, name, sortOrder, aliases = []) => db.newRow({ id: uuid(), boatId, name, aliases, sortOrder, active: 1 });
const nextSort = (rows) => Math.max(0, ...rows.filter((r) => !r.deleted).map((r) => r.sortOrder || 0)) + 1;

export async function addItem(boatId, name) {
  name = cleanName(name);
  return db.tx(['items'], 'readwrite', async (t) => {
    const all = await db.getAllByIndex(t, 'items', 'boatId', boatId);
    const dup = usedBy(all, name);
    if (dup?.active) throw new db.UserError(dup.name === name ? '这艘船已经有这个鱼名了' : `「${name}」已经是「${dup.name}」的另一种写法`);
    return addOrRevive(t, boatId, all, name);
  });
}
// 停用了、或删掉了的同一个鱼名：拿回来用（以前的价钱、次数都还在），没有才新开一条
async function addOrRevive(t, boatId, all, name, aliases = []) {
  let row = findItemByText(all, name) || all.find((i) => i.deleted && !i.mergedInto && i.name === name);
  if (row?.active && !row.deleted) return row;
  if (row) Object.assign(row, { deleted: 0, active: 1 });
  else { row = itemRow(boatId, name, nextSort(all), aliases); all.push(row); }
  await db.putRow(t, 'items', row);
  return row;
}
// 把这些鱼名加进这艘船（已经有的、本来就是别名的不会多加）；回传 Map：名字 → 鱼
export async function ensureItems(boatId, names) {
  return db.tx(['items'], 'readwrite', async (t) => {
    const all = await db.getAllByIndex(t, 'items', 'boatId', boatId);
    const out = new Map();
    for (const n of names) out.set(n, await addOrRevive(t, boatId, all, cleanName(n)));
    return out;
  });
}
// 把一艘船的鱼名整份抄给另一艘（连别名）；已经有的跳过。回传加了几个
export async function copyItems(fromId, toId) {
  return db.tx(['items'], 'readwrite', async (t) => {
    const all = await db.getAllByIndex(t, 'items', 'boatId', toId);
    const src = (await db.getAllByIndex(t, 'items', 'boatId', fromId)).filter((i) => !i.deleted && i.active).sort(bySort);
    let n = 0;
    for (const i of src) {
      if (findItemByText(all, i.name)?.active) continue;
      await addOrRevive(t, toId, all, i.name, i.aliases.filter((a) => !usedBy(all, a.text)).map((a) => ({ ...a })));
      n++;
    }
    return n;
  });
}

// 新鱼名跟已经有的很像（差一个字、字调换了）：多半是同一种打错了，先问她。
// 只是大小、等级不同的（大目力 / 目力 / A目力）价钱本来就不同，不算像；两个字的名字差一个字是常事，也不算
export function similarItems(items, name) {
  const near = (a, b) => {
    const x = fishKey(a), y = fishKey(b); // 「大小等级记号|其他字」
    if (a === b) return false;
    if (x === y) return true; // 双牙(大) / 大双牙
    if (x.split('|')[1] === y.split('|')[1]) return false; // 各里① / 各里②、双牙(大) / 双牙(小)
    if ([...a].sort().join('') === [...b].sort().join('')) return true;
    if (Math.min(a.length, b.length) < 3 || Math.abs(a.length - b.length) > 1) return false;
    let i = 0, j = 0;
    while (a[i] && a[i] === b[i]) i++;
    while (j < Math.min(a.length, b.length) - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
    return Math.max(a.length, b.length) - i - j <= 1;
  };
  return items.filter((i) => !i.deleted && i.active && [i.name, ...i.aliases.map((a) => a.text)].some((x) => near(x, name)));
}

// 两个鱼名其实是同一种：旧单、价钱、别名都并到 to，from 收起来。回传的东西给「撤销」用
const MERGE_STORES = ['items', 'receipts', 'prices', 'itemStats'];
export async function mergeItems(fromId, toId) {
  return db.tx(MERGE_STORES, 'readwrite', async (t) => {
    const from = await db.get(t, 'items', fromId), to = await db.get(t, 'items', toId);
    if (!from || !to || from.boatId !== to.boatId || fromId === toId) throw new db.UserError('这两个鱼名不能合起来');
    const undo = { fromId, toId, aliases: to.aliases, lines: [] };
    const moved = await moveLines(t, from.boatId, (l) => l.itemId === fromId, () => ({ itemId: to.id, itemName: to.name }), undo.lines);
    const all = (await db.getAllByIndex(t, 'items', 'boatId', from.boatId)).filter((i) => i.id !== fromId);
    const extra = [{ text: from.name, auto: 0, addedAt: Date.now() }, ...from.aliases].filter((a) => !usedBy(all, a.text));
    await db.putRow(t, 'items', { ...to, aliases: [...to.aliases, ...extra] });
    await db.putRow(t, 'items', { ...from, deleted: 1, mergedInto: toId });
    await rebuildDayPrices(t, from.boatId, moved.flatMap((d) => [[fromId, d], [toId, d]]));
    await rebuildItemStatsForBoat(t, from.boatId);
    return undo;
  });
}
export async function undoMergeItems(u) {
  return db.tx(MERGE_STORES, 'readwrite', async (t) => {
    const from = await db.get(t, 'items', u.fromId), to = await db.get(t, 'items', u.toId);
    const mine = new Set(u.lines);
    const moved = await moveLines(t, from.boatId, (l) => mine.has(l.lineId), () => ({ itemId: from.id, itemName: from.name }));
    await db.putRow(t, 'items', { ...to, aliases: u.aliases });
    const { mergedInto, ...rest } = from;
    await db.putRow(t, 'items', { ...rest, deleted: 0 });
    await rebuildDayPrices(t, from.boatId, moved.flatMap((d) => [[u.fromId, d], [u.toId, d]]));
    await rebuildItemStatsForBoat(t, from.boatId);
  });
}
// 一艘船的旧单里，符合条件的行换掉几格（钱不动）；回传动到哪几天
async function moveLines(t, boatId, hit, patch, log = []) {
  const days = new Set();
  for (const r0 of await db.boatReceipts(t, boatId)) {
    if (![...r0.lines, ...(r0.aside || [])].some(hit)) continue;
    const r = await db.get(t, 'receipts', r0.id);
    for (const l of [...r.lines, ...(r.aside || [])]) if (hit(l)) { log.push(l.lineId); Object.assign(l, patch(l)); }
    await db.putRow(t, 'receipts', r);
    days.add(r.date);
  }
  return [...days];
}

// 同一艘船开了两次（例如换手机时没网，多出一艘示范船）：单子、鱼名、付款记录全部并过去，多的那艘收起来
export async function mergeBoats(fromId, toId) {
  return db.tx(['boats', ...MERGE_STORES], 'readwrite', async (t) => {
    const from = await db.get(t, 'boats', fromId), to = await db.get(t, 'boats', toId);
    if (!from || !to || fromId === toId) throw new db.UserError('这两艘船不能合起来');
    const all = await db.getAllByIndex(t, 'items', 'boatId', toId);
    const used = new Set((await db.boatReceipts(t, fromId)).flatMap((r) => [...r.lines, ...(r.aside || [])]).map((l) => l.itemId));
    const map = new Map();
    for (const i of (await db.getAllByIndex(t, 'items', 'boatId', fromId)).sort(bySort)) {
      if (!used.has(i.id)) continue; // 没用过的鱼名不搬，免得多出一堆
      map.set(i.id, await addOrRevive(t, toId, all, i.name, i.aliases.filter((a) => !usedBy(all, a.text)).map((a) => ({ ...a }))));
    }
    let n = 0;
    const pairs = [], months = (rows) => new Set(rows.filter((r) => !r.deleted).map((r) => r.date.slice(0, 7)));
    const mFrom = months(await db.boatReceipts(t, fromId)), mTo = months(await db.boatReceipts(t, toId));
    for (const r0 of await db.boatReceipts(t, fromId)) {
      const r = await db.get(t, 'receipts', r0.id);
      for (const l of [...r.lines, ...(r.aside || [])]) { const it = map.get(l.itemId); if (it) Object.assign(l, { itemId: it.id, itemName: it.name }); }
      Object.assign(r, { boatId: toId, boatName: to.name });
      await db.putRow(t, 'receipts', r);
      for (const l of r.lines) pairs.push([l.itemId, r.date]);
      if (!r.deleted) n++;
    }
    const oldPrices = await db.getAllByIndex(t, 'prices', 'boatItemDate', IDBKeyRange.bound([fromId], [fromId, '\uffff']));
    for (const p of oldPrices) await db.delRaw(t, 'prices', p.id);
    await rebuildDayPrices(t, toId, pairs);
    // 一个月要两边都结清（或那边那个月根本没有单）才算结清
    const settled = { ...(to.settled || {}) }, settledInfo = { ...(to.settledInfo || {}) };
    for (const m of mFrom) {
      const at = from.settled?.[m], info = from.settledInfo?.[m];
      if (!at || (mTo.has(m) && !settled[m])) { delete settled[m]; delete settledInfo[m]; continue; }
      const old = mTo.has(m) ? settledInfo[m] : { total: 0, count: 0 };
      settled[m] = Math.max(at, settled[m] || 0);
      if (info && old) settledInfo[m] = { total: info.total + old.total, count: info.count + old.count };
      else delete settledInfo[m];
    }
    await db.putRow(t, 'boats', { ...to, settled, settledInfo, code: to.code || from.code || '', ledger: mergeLedger(to.ledger, from.ledger) });
    await db.putRow(t, 'boats', { ...from, deleted: 1, mergedInto: toId });
    await rebuildItemStatsForBoat(t, toId);
    return n;
  });
}

export async function renameItem(id, name) {
  name = cleanName(name);
  return db.tx(['items'], 'readwrite', async (t) => {
    const row = await db.get(t, 'items', id);
    if (!row) throw new db.UserError('找不到这个鱼名');
    const dup = usedBy(await db.getAllByIndex(t, 'items', 'boatId', row.boatId), name, id);
    if (dup) throw new db.UserError('这艘船已经有这个鱼名了');
    if (row.aliases.some((a) => a.text === name)) row.aliases = row.aliases.filter((a) => a.text !== name);
    row.name = name;
    await db.putRow(t, 'items', row);
    return row;
  });
}

export const setItemActive = (id, active) => db.updateRow('items', id, (i) => { if (i.active === active) return false; i.active = active; });
export const deleteItem = (id) => db.updateRow('items', id, (i) => { if (i.deleted) return false; i.deleted = 1; });
export const restoreItem = (id) => db.updateRow('items', id, (i) => { if (!i.deleted) return false; i.deleted = 0; });
export const moveItem = async (boatId, id, dir) => move('items', await listItems(boatId, { includeInactive: true }), id, dir);

// ───────── 别名 ─────────
export async function addAlias(itemId, text, auto = 0) {
  text = cleanName(text);
  return db.tx(['items'], 'readwrite', async (t) => {
    const it = await db.get(t, 'items', itemId);
    if (!it) throw new db.UserError('找不到这个鱼名');
    if (it.name === text || it.aliases.some((a) => a.text === text)) throw new db.UserError('这个写法已经有了');
    const dup = usedBy(await db.getAllByIndex(t, 'items', 'boatId', it.boatId), text, itemId);
    if (dup) throw new db.UserError(`「${text}」已经是「${dup.name}」的写法了`);
    it.aliases.push({ text, auto, addedAt: Date.now() });
    await db.putRow(t, 'items', it);
    return it;
  });
}

export async function removeAlias(itemId, text) {
  let removed = null;
  await db.updateRow('items', itemId, (it) => {
    const i = it.aliases.findIndex((a) => a.text === text);
    if (i < 0) return false;
    removed = it.aliases.splice(i, 1)[0];
  });
  return removed;
}

// 撤销删除别名用
export const restoreAlias = (itemId, alias) => db.updateRow('items', itemId, (it) => {
  if (it.aliases.some((a) => a.text === alias.text)) return false;
  it.aliases.push(alias);
});

// 自动学习别名（阶段二拍照单保存时调用，在保存单据的事务里）
// 这个写法已经被这艘船别的鱼用了就不学，免得同一个写法指向两条鱼
export async function learnAlias(t, itemId, text) {
  text = String(text ?? '').trim();
  if (!text || text.length > 20) return;
  const it = await db.get(t, 'items', itemId);
  if (!it || it.name === text || it.aliases.some((a) => a.text === text)) return;
  if (usedBy(await db.getAllByIndex(t, 'items', 'boatId', it.boatId), text, itemId)) return;
  it.aliases.push({ text, auto: 1, addedAt: Date.now() });
  await db.putRow(t, 'items', it);
}

// ───────── 推算：单号、使用次数 ─────────
// 下一个单号 = 这艘船全部单据（包括已删除的）里最大的数字单号 + 1 → 删单后不会回退重复
export async function nextReceiptNo(boatId) {
  let max = 0;
  for (const r of await db.receiptsOfBoat(boatId)) if (/^\d{1,9}$/.test(r.no)) max = Math.max(max, Number(r.no));
  return max + 1;
}

// 每张未删除单据用到某条鱼算一次
function countUsage(receipts) {
  const m = new Map();
  const held = heldDupIds(receipts); // 重复存的单（等她选）不算
  for (const r of receipts) {
    if (r.deleted || held.has(r.id)) continue;
    for (const id of new Set(r.lines.map((l) => l.itemId))) {
      const s = m.get(id) || { usageCount: 0, lastUsedAt: 0 };
      s.usageCount++;
      s.lastUsedAt = Math.max(s.lastUsedAt, r.savedAt || 0);
      m.set(id, s);
    }
  }
  return m;
}

// shortcut: 每次保存都扫一遍这艘船的全部单据（在内存里扫，几千张也只要几毫秒）；只写有变的
export async function rebuildItemStatsForBoat(t, boatId) {
  const items = await db.getAllByIndex(t, 'items', 'boatId', boatId);
  const stats = countUsage(await db.boatReceipts(t, boatId));
  for (const it of items) {
    const want = stats.get(it.id) || { usageCount: 0, lastUsedAt: 0 };
    const cur = await db.get(t, 'itemStats', it.id);
    if (cur?.usageCount !== want.usageCount || cur?.lastUsedAt !== want.lastUsedAt) await db.putRaw(t, 'itemStats', { itemId: it.id, ...want });
  }
}

export async function rebuildAllItemStats(t) {
  await db.clearStore(t, 'itemStats');
  for (const [itemId, s] of countUsage(await db.getAll(t, 'receipts'))) await db.putRaw(t, 'itemStats', { itemId, ...s });
}

// ───────── 示范资料 ─────────
export async function seedDemo() {
  return db.tx(['boats', 'items'], 'readwrite', async (t) => {
    if ((await db.getAll(t, 'boats')).length) return null; // 已经有船就不再放
    const boat = db.newRow({ id: uuid(), name: '渔船 A', code: '', note: '示范渔船，可以改名', sortOrder: 1, active: 1 });
    await db.putRow(t, 'boats', boat);
    for (let i = 0; i < SEED_ITEMS.length; i++) {
      await db.putRow(t, 'items', db.newRow({ id: uuid(), boatId: boat.id, name: SEED_ITEMS[i], aliases: [], sortOrder: i + 1, active: 1 }));
    }
    return boat;
  });
}
