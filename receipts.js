// 【Claude（Anthropic）制作 · 算鱼账 第一阶段】
// receipts.js —— 唯一的开单流程：手动输入和拍照识别（阶段二）都先变成同一种「草稿」，
//                再走同一个开单页、同一个 commit() 保存
//
// 草稿（存在 meta.draft，本机专用，同步永远碰不到它）：
//   { draftId, editingId, boatId, boatName, date, no, lines[], source, photoId, startedAt }
// 单据每一行（全部是快照，鱼名改名或停用都不影响）：
//   { lineId, itemId, itemName, rawText, ocrItemId, confidence, qtyMilli, priceCents, amountCents }
//   rawText / ocrItemId / confidence / checked / priceFromPhoto / photoPriceCents 只有拍照单才有：
//   图上原文、识别配对到的鱼、识别把握、她点开核对过、单价是照片上读的（这条鱼以前没有价钱）、单上写的单价

import * as db from './db.js';
import { lineAmount, sumTotal, todayStr, isDateStr } from './calc.js';
import { rebuildDayPrice, rebuildAllPrices } from './prices.js';
import { nextReceiptNo, rebuildItemStatsForBoat, rebuildAllItemStats, learnAlias } from './boats.js';

const DAY = 86400000;
export const TRASH_DAYS = 30;

// ───────── 草稿 ─────────
export async function newDraft(boat, source = 'manual', photoId = null) {
  return {
    draftId: crypto.randomUUID(), editingId: null,
    boatId: boat.id, boatName: boat.name,
    date: todayStr(), no: String(await nextReceiptNo(boat.id)),
    lines: [], source, photoId, startedAt: Date.now(), slipStyle: boat.slipStyle || null,
  };
}

export function draftFromReceipt(r) {
  return {
    draftId: r.id, editingId: r.id, baseSeq: r.serverSeq ?? null, boatId: r.boatId, boatName: r.boatName,
    date: r.date, no: r.no, lines: structuredClone(r.lines), source: r.source, photoId: r.photoId || null, startedAt: Date.now(),
    slipStyle: r.slipStyle || null, grid: r.grid || null, writtenTotalCents: r.writtenTotalCents ?? null,
  };
}

export function makeLine(item, qtyMilli, priceCents, extra = {}) {
  return {
    lineId: crypto.randomUUID(), itemId: item.id, itemName: item.name,
    rawText: null, ocrItemId: null, confidence: null,
    ...extra,
    qtyMilli, priceCents, amountCents: qtyMilli && priceCents ? lineAmount(qtyMilli, priceCents) : 0, // 拍照单可能还没填好
  };
}

export const loadDraft = () => db.getMeta('draft');
export const saveDraft = (d) => db.setMeta('draft', d);
export const clearDraft = () => db.delMeta('draft');

// 拍照单每行的颜色：red = 必须处理（没认出鱼名 / 识别把握低 / 缺数量或单价）；yellow = 可能不对；空 = 白底
// 她点开核对过（checked）就不再要求
export function lineState(l) {
  if (!l.itemId || !l.qtyMilli || !l.priceCents) return 'red';
  if (l.checked || !l.confidence) return '';
  if (l.priceFromPhoto || priceDiffers(l) || partsDiffer(l) || writtenDiffers(l)) return 'red'; // 单价是照片上读的 / 单上的价跟以前的不一样 / 篮子重量对不上 / 单上写的金额不一样
  return l.confidence === 'low' ? 'red' : l.confidence === 'medium' ? 'yellow' : '';
}
export const priceDiffers = (l) => l.photoPriceCents != null && l.photoPriceCents !== l.priceCents;
// 单上分开写的篮子重量（61-30）加起来跟数量不一样：多半是数量读错了
export const partsDiffer = (l) => l.partsMilli != null && l.qtyMilli != null && l.partsMilli !== l.qtyMilli;
// 船家已经在单上写了金额，跟算出来的不一样（可能是谁算错了，或数量单价读错了）
export const writtenDiffers = (l) => l.writtenAmountCents != null && l.qtyMilli > 0 && l.priceCents > 0 && l.writtenAmountCents !== lineAmount(l.qtyMilli, l.priceCents);
const needsCheck = (l) => (l.confidence === 'low' || l.priceFromPhoto || priceDiffers(l) || partsDiffer(l) || writtenDiffers(l)) && !l.checked;

// 保存前检查；返回白话中文错误列表（空 = 可以保存）
export function validateDraft(d) {
  const errs = [];
  if (!isDateStr(d.date)) errs.push('日期不对，请重新选');
  if (!d.lines.length) errs.push('还没有加任何鱼');
  d.lines.forEach((l, i) => {
    if (!l.itemId) errs.push(`第 ${i + 1} 行还没选鱼名`);
    else if (!(l.qtyMilli > 0)) errs.push(`第 ${i + 1} 行「${l.itemName}」还没填数量`);
    else if (!(l.priceCents > 0)) errs.push(`第 ${i + 1} 行「${l.itemName}」还没填单价`);
    else if (!(lineAmount(l.qtyMilli, l.priceCents) > 0)) errs.push(`第 ${i + 1} 行「${l.itemName}」金额是 0，请检查`);
    else if (needsCheck(l)) errs.push(`第 ${i + 1} 行「${l.itemName}」是红色的，请点开核对`);
  });
  return errs;
}

// ───────── 保存 ─────────
// 第一步（事务外）：检查、算好每行金额和总额
// 第二步（一个读写事务，里面只有 IndexedDB 读写）：单据 + 照片 + 价格重算 + 使用次数 + 别名学习 + 清草稿
// 任何一步出错，整个事务撤回，一笔都不会写进去
export async function commit(d) {
  const errs = validateDraft(d);
  if (errs.length) throw new db.UserError(errs[0]);
  const lines = d.lines.map((l) => ({ ...l, amountCents: lineAmount(l.qtyMilli, l.priceCents) }));
  const totalCents = sumTotal(lines);
  const no = String(d.no ?? '').trim();

  return db.tx(['receipts', 'photos', 'prices', 'itemStats', 'items', 'settings', 'meta', 'conflicts'], 'readwrite', async (t) => {
    let row;
    const touched = new Set(); // 受影响的「鱼 + 日期」，要重算价格
    if (d.editingId) {
      row = await db.get(t, 'receipts', d.editingId);
      if (!row) throw new db.UserError('这张单找不到了');
      // 改单途中，别的手机改过的版本被同步进来了：以她这份为准，被盖掉的那份另存，不丢
      if ('baseSeq' in d && (row.serverSeq ?? null) !== d.baseSeq) {
        await db.putRaw(t, 'conflicts', { id: `receipts|${row.id}|${Date.now()}`, store: 'receipts', rowId: row.id, local: structuredClone(row), at: Date.now(), resolved: 0 });
      }
      for (const l of row.lines) touched.add(l.itemId + '\n' + row.date);
    } else {
      row = db.newRow({ id: d.draftId, editedAt: null });
    }
    Object.assign(row, {
      no, date: d.date, boatId: d.boatId, boatName: d.boatName, lines, totalCents,
      photoId: d.photoId || null, source: d.source || 'manual', savedAt: db.stamp(), slipStyle: d.slipStyle || null,
      grid: d.grid || null, writtenTotalCents: d.writtenTotalCents ?? null, // 照片上的格子位置（照片上写金额用）、单上写的总计
      editedAt: d.editingId ? Date.now() : null,
    });
    await db.putRow(t, 'receipts', row);

    if (row.photoId) {
      const p = await db.get(t, 'photos', row.photoId);
      if (p && p.receiptId !== row.id) { p.receiptId = row.id; await db.putRow(t, 'photos', p); }
    }

    // 别名学习：识别配对的鱼被她改成别的鱼 → 把图上原文记成这条鱼的别名
    for (const l of lines) if (l.rawText && l.ocrItemId !== l.itemId) await learnAlias(t, l.itemId, l.rawText);

    for (const l of lines) touched.add(l.itemId + '\n' + row.date);
    for (const k of touched) {
      const [itemId, date] = k.split('\n');
      await rebuildDayPrice(t, row.boatId, itemId, date);
    }
    await rebuildItemStatsForBoat(t, row.boatId);

    const st = await db.get(t, 'settings', 'main');
    if (st) { st.lastBoatId = row.boatId; await db.putRaw(t, 'settings', st); }
    const md = await db.get(t, 'meta', 'draft');
    if (md && md.value?.draftId === d.draftId) await db.delRaw(t, 'meta', 'draft');
    return row;
  });
}

// 软删除 / 还原：单据和它的照片一起，价格和使用次数跟着重算
async function setDeleted(id, deleted) {
  return db.tx(['receipts', 'photos', 'prices', 'itemStats', 'items'], 'readwrite', async (t) => {
    const r = await db.get(t, 'receipts', id);
    if (!r || r.deleted === deleted) return r;
    r.deleted = deleted;
    await db.putRow(t, 'receipts', r);
    if (r.photoId) {
      const p = await db.get(t, 'photos', r.photoId);
      if (p && p.deleted !== deleted) { p.deleted = deleted; await db.putRow(t, 'photos', p); } // 照片资料本身永远留着
    }
    for (const itemId of new Set(r.lines.map((l) => l.itemId))) await rebuildDayPrice(t, r.boatId, itemId, r.date);
    await rebuildItemStatsForBoat(t, r.boatId);
    return r;
  });
}
export const deleteReceipt = (id) => setDeleted(id, 1);
export const restoreReceipt = (id) => setDeleted(id, 0);

// 导入备份、换手机恢复后：价格和使用次数全部从单据重建
export const rebuildAllDerived = () => db.tx(['receipts', 'prices', 'itemStats'], 'readwrite', async (t) => {
  await rebuildAllPrices(t);
  await rebuildAllItemStats(t);
});

// ───────── 查询 ─────────
export const getReceipt = (id) => db.dbGet('receipts', id);

const newestFirst = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (b.savedAt || 0) - (a.savedAt || 0));

export async function listReceipts() {
  return (await db.dbGetAll('receipts')).filter((r) => !r.deleted).sort(newestFirst);
}

// 回收站：30 天内删掉的；超过 30 天只是不显示，资料和照片都不真删
export async function listTrash() {
  const since = Date.now() - TRASH_DAYS * DAY;
  return (await db.dbGetAll('receipts')).filter((r) => r.deleted && r.updatedAt >= since).sort((a, b) => b.updatedAt - a.updatedAt);
}

// 同一艘船出现相同单号的单据 id（提醒用，不阻止保存）
export function findDuplicateNos(receipts) {
  const groups = new Map();
  for (const r of receipts) {
    if (r.deleted || !r.no) continue;
    const k = r.boatId + '|' + r.no;
    groups.set(k, [...(groups.get(k) || []), r.id]);
  }
  const out = new Set();
  for (const ids of groups.values()) if (ids.length > 1) ids.forEach((id) => out.add(id));
  return out;
}
