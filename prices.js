// 【Claude（Anthropic）制作 · 算鱼账 第一阶段】
// prices.js —— 价格历史（全部从单据推算，不靠人维护，也不上传云端）
//
// 规则：
//   每「船 + 鱼 + 日期」最多一条价格记录，id 固定为 boatId|itemId|date
//   这天有单据用到这条鱼 → 记录 = 这天最后保存那张单里这条鱼最后一行的单价
//   这天没有单据用到 → 没有记录
//   每天只看当天的单据，不看前后日期，所以改、删任何旧单都不会连锁算错别的日期
//   查价：取 effectiveDate ≤ 单据日期 中最新的一条；之前从没有价格就返回 null（不拿未来价格去猜）
// prices 是推算表，删除记录用真删除没关系，随时可以从单据重建。

import { tx, req, get, getAll, getAllByIndex, putRaw, delRaw, clearStore, boatReceipts } from './db.js';
import { todayStr, heldDupIds } from './calc.js';

export const priceId = (boatId, itemId, date) => `${boatId}|${itemId}|${date}`;

// 单据日期当天或之前最新的价格记录；没有返回 null。t 可选（在别人的事务里用）
export function getPriceAsOf(boatId, itemId, date, t) {
  const run = async (tt) => {
    const idx = tt.objectStore('prices').index('boatItemDate');
    const cur = await req(idx.openCursor(IDBKeyRange.bound([boatId, itemId, ''], [boatId, itemId, date]), 'prev'));
    return cur ? cur.value : null;
  };
  return t ? run(t) : tx(['prices'], 'readonly', run);
}

// 从一批单据里，挑出每条鱼当天「最后保存那张单的最后一行」的单价
function pickPrices(receipts, held = heldDupIds(receipts)) { // held：重复存的单（等她选）不算
  const best = new Map(); // key → { savedAt, id, priceCents, boatId, itemId, date }
  for (const r of receipts) {
    if (r.deleted || held.has(r.id)) continue;
    const lastPrice = new Map();
    for (const l of r.lines) lastPrice.set(l.itemId, l.priceCents);
    for (const [itemId, priceCents] of lastPrice) {
      const key = priceId(r.boatId, itemId, r.date);
      const b = best.get(key);
      if (!b || r.savedAt > b.savedAt || (r.savedAt === b.savedAt && r.id > b.id)) {
        best.set(key, { savedAt: r.savedAt, id: r.id, priceCents, boatId: r.boatId, itemId, date: r.date });
      }
    }
  }
  return best;
}

const priceRow = (b) => ({ id: priceId(b.boatId, b.itemId, b.date), boatId: b.boatId, itemId: b.itemId, effectiveDate: b.date, priceCents: b.priceCents, updatedAt: Date.now() });

// 重算一艘船某几个「鱼 + 日期」的价格（必须在含 receipts、prices 的读写事务里调用）。没变的不写
// pairs: [[itemId, date], …]
export async function rebuildDayPrices(t, boatId, pairs) {
  const rows = await boatReceipts(t, boatId);
  const held = heldDupIds(rows);
  const days = new Set(pairs.map(([, date]) => date));
  const best = pickPrices(rows.filter((r) => days.has(r.date)), held);
  for (const id of new Set(pairs.map(([itemId, date]) => priceId(boatId, itemId, date)))) {
    const want = best.get(id), cur = await get(t, 'prices', id);
    if (want && cur?.priceCents !== want.priceCents) await putRaw(t, 'prices', priceRow(want));
    else if (!want && cur) await delRaw(t, 'prices', id);
  }
}

// 清空后从全部单据重建（导入备份、换手机恢复后用）
export async function rebuildAllPrices(t) {
  await clearStore(t, 'prices');
  for (const b of pickPrices(await getAll(t, 'receipts')).values()) await putRaw(t, 'prices', priceRow(b));
}

// 把一串按日期排好的价格，连续相同的折叠成一段：[{ priceCents, from, to }]，最新的在前
export function collapse(rows) {
  const runs = [];
  for (const r of rows) {
    const last = runs[runs.length - 1];
    if (last && last.priceCents === r.priceCents) last.to = r.effectiveDate;
    else runs.push({ priceCents: r.priceCents, from: r.effectiveDate, to: r.effectiveDate });
  }
  return runs.reverse();
}

const boatRange = (boatId) => IDBKeyRange.bound([boatId], [boatId, '￿']);

export async function getPriceHistory(boatId, itemId) {
  const rows = await tx(['prices'], 'readonly', (t) =>
    getAllByIndex(t, 'prices', 'boatItemDate', IDBKeyRange.bound([boatId, itemId, ''], [boatId, itemId, '￿'])));
  return collapse(rows);
}

// 渔船管理页用：每条鱼今天有效的价格，和这个价格从哪天开始
export async function currentPricesForBoat(boatId) {
  const today = todayStr();
  const rows = await tx(['prices'], 'readonly', (t) => getAllByIndex(t, 'prices', 'boatItemDate', boatRange(boatId)));
  const byItem = new Map();
  for (const r of rows) {
    if (r.effectiveDate > today) continue;
    if (!byItem.has(r.itemId)) byItem.set(r.itemId, []);
    byItem.get(r.itemId).push(r);
  }
  const out = new Map();
  for (const [itemId, list] of byItem) out.set(itemId, collapse(list)[0]);
  return out;
}
