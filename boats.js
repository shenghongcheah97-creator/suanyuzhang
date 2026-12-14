// 【Claude（Anthropic）制作 · 算鱼账 第一阶段】
// boats.js —— 渔船、鱼名、别名；鱼名使用次数和下一个单号（都从单据推算）
// 渔船和鱼名可停用或软删除；旧单存的是快照，改名、停用、删除都不影响旧单

import * as db from './db.js';
import { heldDupIds } from './calc.js';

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

// 以前的示范渔船带了没意义的船号「A」：清掉，免得挡住拍照认船号
export async function clearDemoCode() {
  for (const b of await listBoats(true)) if (b.code === 'A' && b.note === '示范渔船，可以改名') await setBoatCode(b.id, '');
}

export const setBoatActive = (id, active) => db.updateRow('boats', id, (b) => { if (b.active === active) return false; b.active = active; });
export const deleteBoat = (id) => db.updateRow('boats', id, (b) => { if (b.deleted) return false; b.deleted = 1; });
export const restoreBoat = (id) => db.updateRow('boats', id, (b) => { if (!b.deleted) return false; b.deleted = 0; });
// 月结「已结清」标记：存在渔船的 settled = { '2026-12': 时间戳 } 里，自动同步到别的手机
export const setMonthSettled = (boatId, month, settled) => db.updateRow('boats', boatId, (b) => {
  const map = { ...(b.settled || {}) };
  if (settled) map[month] = Date.now();
  else delete map[month];
  b.settled = map;
});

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
    const out = [];
    for (const it of items) {
      const s = await db.get(t, 'itemStats', it.id);
      out.push({ ...it, usageCount: s?.usageCount || 0, lastUsedAt: s?.lastUsedAt || 0 });
    }
    out.sort(byUsage ? (a, b) => b.usageCount - a.usageCount || bySort(a, b) : bySort);
    return out;
  });
}

export const getItem = (id) => db.dbGet('items', id);

// 这艘船里，这个写法是不是已经被某条鱼用了（名字或别名）
function usedBy(items, text, exceptId) {
  return items.find((i) => !i.deleted && i.id !== exceptId && (i.name === text || i.aliases.some((a) => a.text === text)));
}

export async function addItem(boatId, name) {
  name = cleanName(name);
  return db.tx(['items'], 'readwrite', async (t) => {
    const all = await db.getAllByIndex(t, 'items', 'boatId', boatId);
    const dup = usedBy(all, name);
    if (dup) throw new db.UserError(dup.name === name ? '这艘船已经有这个鱼名了' : `「${name}」已经是「${dup.name}」的另一种写法`);
    const live = all.filter((i) => !i.deleted);
    const row = db.newRow({
      id: uuid(), boatId, name, aliases: [],
      sortOrder: Math.max(0, ...live.map((i) => i.sortOrder || 0)) + 1, active: 1,
    });
    await db.putRow(t, 'items', row);
    return row;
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
  const rs = await db.tx(['receipts'], 'readonly', (t) => db.getAllByIndex(t, 'receipts', 'boatId', boatId));
  let max = 0;
  for (const r of rs) if (/^\d{1,9}$/.test(r.no)) max = Math.max(max, Number(r.no));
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

// shortcut: 每次保存都扫一遍这艘船的全部单据，一船一年约一两千张没问题；上万张变慢时改成增量
export async function rebuildItemStatsForBoat(t, boatId) {
  const items = await db.getAllByIndex(t, 'items', 'boatId', boatId);
  const stats = countUsage(await db.getAllByIndex(t, 'receipts', 'boatId', boatId));
  for (const it of items) await db.putRaw(t, 'itemStats', { itemId: it.id, ...(stats.get(it.id) || { usageCount: 0, lastUsedAt: 0 }) });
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
