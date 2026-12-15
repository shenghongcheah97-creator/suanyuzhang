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
import { lineAmount, sumTotal, todayStr, isDateStr, normNo, dupGroups, heldDupIds, sameContent } from './calc.js';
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

// 单号重复：带着已经存在的那张单，开单页可以给她看
export class DuplicateNoError extends db.UserError {
  constructor(r) {
    super(`这艘船已经有单号 ${r.no} 的单了（${Number(r.date.slice(5, 7))}月${Number(r.date.slice(8))}日，RM ${(r.totalCents / 100).toFixed(2)}）。同一张单不用再存；如果真的是另一张，请改单号。`);
    this.existing = r;
  }
}

// 修改记录里每个版本存的样子：日期、单号、每行（鱼名、公斤、单价）、总数、谁、什么时候
const HISTORY_MAX = 20;
export function snapshot(r) {
  return {
    at: r.editedAt || r.savedAt || r.createdAt || null, by: r.savedBy || null,
    date: r.date, no: r.no ?? '', totalCents: sumTotal(r.lines),
    lines: r.lines.map((l) => [l.itemName, l.qtyMilli, l.priceCents]),
  };
}

// 两个版本差在哪里：白话中文一句一句（修改记录用）
export function describeChange(a, b, fmt) {
  const out = [];
  if (a.date !== b.date) out.push(`日期 ${fmt.date(a.date)} → ${fmt.date(b.date)}`);
  if (String(a.no) !== String(b.no)) out.push(`单号 ${a.no || '（没填）'} → ${b.no || '（没填）'}`);
  const key = (l) => l[0];
  const bm = new Map(b.lines.map((l) => [key(l), l]));
  const am = new Map(a.lines.map((l) => [key(l), l]));
  for (const l of a.lines) {
    const n = bm.get(key(l));
    if (!n) out.push(`删掉「${l[0]}」`);
    else if (n[1] !== l[1] || n[2] !== l[2]) {
      const parts = [];
      if (n[1] !== l[1]) parts.push(`${fmt.qty(l[1])} → ${fmt.qty(n[1])} 公斤`);
      if (n[2] !== l[2]) parts.push(`单价 RM ${fmt.rm(l[2])} → ${fmt.rm(n[2])}`);
      out.push(`「${l[0]}」${parts.join('，')}`);
    }
  }
  for (const l of b.lines) if (!am.has(key(l))) out.push(`加了「${l[0]}」`);
  if (a.totalCents !== b.totalCents) out.push(`总数 RM ${fmt.rm(a.totalCents)} → ${fmt.rm(b.totalCents)}`);
  return out;
}

// 同一艘船：这个单号前面最近的单号到它之间，缺了哪些号（最多看 10 号；超过就当是换了一本单簿，不提醒）
export async function missingNosBefore(boatId, no, exceptId = null) {
  if (!/^\d{1,9}$/.test(String(no ?? ''))) return [];
  const n = Number(no);
  const rs = (await db.tx(['receipts'], 'readonly', (t) => db.getAllByIndex(t, 'receipts', 'boatId', boatId)))
    .filter((r) => !r.deleted && r.id !== exceptId && /^\d{1,9}$/.test(String(r.no ?? '')));
  const nums = new Set(rs.map((r) => Number(r.no)));
  const lower = Math.max(-1, ...[...nums].filter((x) => x < n));
  if (lower < 0 || n - lower < 2 || n - lower > 10) return [];
  const miss = [];
  for (let x = lower + 1; x < n; x++) miss.push(String(x));
  return miss;
}

// 同一艘船：这个单号前后最近、日期已定的单（相差 20 号以内），用来推这张单大概是哪天的
export async function neighborDates(boatId, no, exceptId = null, extra = []) {
  if (!boatId || !/^\d{1,9}$/.test(String(no ?? ''))) return { prev: null, next: null };
  const n = Number(no);
  const rs = (await db.tx(['receipts'], 'readonly', (t) => db.getAllByIndex(t, 'receipts', 'boatId', boatId)))
    .filter((r) => !r.deleted && r.id !== exceptId && r.date && /^\d{1,9}$/.test(String(r.no ?? '')))
    .map((r) => ({ no: String(r.no), n: Number(r.no), date: r.date }))
    // 还在排队、单上读得到日期的同一艘船的单也算（一次拍很多张旧单时，前后的单还没存）
    .concat(extra.filter((x) => x?.date && /^\d{1,9}$/.test(String(x.no ?? ''))).map((x) => ({ no: String(x.no), n: Number(x.no), date: x.date })))
    .filter((r) => r.n !== n && Math.abs(r.n - n) <= 20);
  const before = rs.filter((r) => r.n < n).sort((a, b) => b.n - a.n)[0] || null;
  const after = rs.filter((r) => r.n > n).sort((a, b) => a.n - b.n)[0] || null;
  // 前后两张日期对不上（前面的比后面的晚），说明有一张日期本身就错了，不拿来推
  if (before && after && before.date > after.date) return { prev: null, next: null };
  return { prev: before && { no: before.no, date: before.date }, next: after && { no: after.no, date: after.date } };
}

// 单上没日期：用单号排。前后两张同一天 → 就是那天；差几天（7 天内）→ 按单号在中间的位置推；
// 只有一边、或差太多天 → 推不出（null），还是要她自己选
export function guessDateByNo(no, prev, next, addDaysFn) {
  if (!prev || !next || !/^\d{1,9}$/.test(String(no ?? ''))) return null;
  if (prev.date === next.date) return prev.date;
  const days = datesBetween(prev, next, addDaysFn);
  if (!days.length) return null;
  const pos = (Number(no) - Number(prev.no)) / (Number(next.no) - Number(prev.no));
  return days[Math.round(pos * (days.length - 1))];
}

// 按前后单号推出来的可能日期（最多 7 天）；推不出就空
export function datesBetween(prev, next, addDaysFn) {
  if (!prev || !next) return [];
  const out = [];
  for (let d = prev.date; d <= next.date && out.length < 8; d = addDaysFn(d, 1)) out.push(d);
  return out.length <= 7 ? out : [];
}

// 单号跟这艘船最近的单号差很远（超过 50 号）：多半是单号读错了（换新单簿也会这样，所以只提醒）
export async function farNo(boatId, no, exceptId = null) {
  if (!/^\d{1,9}$/.test(String(no ?? ''))) return null;
  const n = Number(no);
  const nums = (await db.tx(['receipts'], 'readonly', (t) => db.getAllByIndex(t, 'receipts', 'boatId', boatId)))
    .filter((r) => !r.deleted && r.id !== exceptId && /^\d{1,9}$/.test(String(r.no ?? ''))).map((r) => Number(r.no));
  if (nums.length < 3) return null;
  const near = nums.reduce((m, x) => (Math.abs(x - n) < Math.abs(m - n) ? x : m), nums[0]);
  return Math.abs(near - n) > 50 ? String(near) : null;
}

// 同一艘船、同一个单号的另一张（没删的）单；没有就 null
export async function findSameNo(boatId, no, exceptId = null) {
  const v = normNo(no);
  if (!v) return null;
  const rs = await db.tx(['receipts'], 'readonly', (t) => db.getAllByIndex(t, 'receipts', 'boatId', boatId));
  return rs.find((r) => !r.deleted && r.id !== exceptId && normNo(r.no) === v) || null;
}

// 一艘船：最后一次交易的日期、有单但还没标结清的月份（停用渔船前给她看）
export async function boatOpenMonths(boat) {
  const raw = await db.tx(['receipts'], 'readonly', (t) => db.getAllByIndex(t, 'receipts', 'boatId', boat.id));
  const held = heldDupIds(raw);
  const rs = raw.filter((r) => !r.deleted && !held.has(r.id));
  const last = rs.reduce((m, r) => (r.date > m ? r.date : m), '');
  const months = new Map();
  for (const r of rs) {
    const m = r.date.slice(0, 7);
    if (boat.settled?.[m]) continue;
    months.set(m, (months.get(m) || 0) + r.totalCents);
  }
  return { last: last || null, count: rs.length, open: [...months.entries()].sort().map(([month, totalCents]) => ({ month, totalCents })) };
}

export const loadDraft = () => db.getMeta('draft');
export const saveDraft = (d) => db.setMeta('draft', d);
export const clearDraft = () => db.delMeta('draft');

// 拍照单每行的颜色：red = 算不出钱（没鱼名 / 缺数量或单价），一定要补；
// yellow = 很可能看错（篮子重量加起来、或船家写的金额跟算的不一样），提醒一下但不挡保存；其他都白底（看错了点一下就能改）
export function lineState(l) {
  if (!l.itemId || !l.qtyMilli || !l.priceCents) return 'red';
  if (l.checked || !l.confidence) return '';
  return partsDiffer(l) || writtenDiffers(l) || unsure(l) || nameGuessed(l) || photoPriceDiffers(l) || l.priceFromPhoto ? 'yellow' : '';
}
// 单上的字跟鱼名、别名都对不上，是猜的：识别常常这时候连数字也一起看错，就算它说有把握也标黄
export const nameGuessed = (l) => !!l.nameGuess && !!l.itemId && l.itemId === l.ocrItemId;
// 哪一格要她特别对一下（表格里那一格加框）：name / qty / price / amt
export function warnCells(l) {
  const c = new Set();
  if (l.checked || !l.confidence) return c;
  if (nameGuessed(l)) c.add('name');
  if (partsDiffer(l)) c.add('qty');
  if (photoPriceDiffers(l) || l.priceFromPhoto) c.add('price');
  if (writtenDiffers(l)) c.add('amt');
  return c;
}
// 识别自己说没把握（字太乱、看不清）：medium / low
export const unsure = (l) => l.confidence === 'medium' || l.confidence === 'low';
// 单上写的单价跟现在用的不一样（现在用的多半是这条鱼上次的价钱）：可能价钱变了，也可能认错鱼
export const photoPriceDiffers = (l) => l.photoPriceCents != null && l.priceCents > 0 && l.photoPriceCents !== l.priceCents;
// 单上分开写的篮子重量（61-30）加起来跟数量不一样：多半是数量读错了
export const partsDiffer = (l) => l.partsMilli != null && l.qtyMilli != null && l.partsMilli !== l.qtyMilli;
// 船家已经在单上写了金额，跟算出来的不一样（可能是谁算错了，或数量单价读错了）
export const writtenDiffers = (l) => l.writtenAmountCents != null && l.qtyMilli > 0 && l.priceCents > 0 && l.writtenAmountCents !== lineAmount(l.qtyMilli, l.priceCents);

// 保存前检查；返回白话中文错误列表（空 = 可以保存）
export function validateDraft(d) {
  const errs = [];
  if (d.dateUnset) errs.push('单上读不到日期，请先选这张单是哪一天的');
  else if (!isDateStr(d.date)) errs.push('日期不对，请重新选');
  if (!d.lines.length) errs.push('还没有加任何鱼');
  d.lines.forEach((l, i) => {
    if (!l.itemId) errs.push(`第 ${i + 1} 行还没选鱼名`);
    else if (!(l.qtyMilli > 0)) errs.push(`第 ${i + 1} 行「${l.itemName}」还没填数量`);
    else if (!(l.priceCents > 0)) errs.push(`第 ${i + 1} 行「${l.itemName}」还没填单价`);
    else if (!(lineAmount(l.qtyMilli, l.priceCents) > 0)) errs.push(`第 ${i + 1} 行「${l.itemName}」金额是 0，请检查`);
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
    // 同一艘船、同一个单号已经有一张（没删的）：多半是同一张单存了两次，直接挡下
    // 改旧单时单号没改就不挡（旧资料里已经重复的，要让她还能打开来改）
    const old = d.editingId ? await db.get(t, 'receipts', d.editingId) : null;
    if (no && (!old || normNo(old.no) !== normNo(no))) {
      const same = (await db.getAllByIndex(t, 'receipts', 'boatId', d.boatId)).find((r) => !r.deleted && r.id !== d.editingId && normNo(r.no) === normNo(no));
      if (same) throw new DuplicateNoError(same);
    }
    if (d.editingId) {
      row = old;
      if (!row) throw new db.UserError('这张单找不到了');
      const otherCopy = structuredClone(row); // 另一部手机改的那份（还没加她这次的修改记录），冲突时另存用
      // 修改记录：改之前的样子留下来（最多 20 次），看得到谁、什么时候改了什么
      const before = snapshot(row);
      const after = snapshot({ ...row, no, date: d.date, lines });
      if (JSON.stringify({ ...before, at: 0, by: 0 }) !== JSON.stringify({ ...after, at: 0, by: 0 })) {
        row.history = [...(row.history || []), before].slice(-HISTORY_MAX);
      }
      // 改单途中，别的手机改过的版本被同步进来了：以她这份为准，被盖掉的那份另存，不丢
      if ('baseSeq' in d && (row.serverSeq ?? null) !== d.baseSeq) {
        await db.putRaw(t, 'conflicts', { id: `receipts|${row.id}|${Date.now()}`, store: 'receipts', rowId: row.id, local: otherCopy, at: Date.now(), resolved: 0 });
      }
      for (const l of row.lines) touched.add(l.itemId + '\n' + row.date);
    } else {
      row = db.newRow({ id: d.draftId, editedAt: null, createdAt: Date.now() }); // 第一次存的时间：两部手机存了同一张单时，留先存的
    }
    Object.assign(row, {
      no, date: d.date, boatId: d.boatId, boatName: d.boatName, lines, totalCents,
      photoId: d.photoId || null, source: d.source || 'manual', savedAt: db.stamp(), slipStyle: d.slipStyle || null,
      grid: d.grid || null, writtenTotalCents: d.writtenTotalCents ?? null, // 照片上的格子位置（照片上写金额用）、单上写的总计
      editedAt: d.editingId ? Date.now() : null,
      savedBy: d.by || row.savedBy || null, // 哪一部手机存的（设定里可以取名，例如「妈妈的手机」）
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

// 软删除 / 还原：单据和它的照片一起，价格和使用次数跟着重算（必须在含这几个表的读写事务里）
const DEL_STORES = ['receipts', 'photos', 'prices', 'itemStats', 'items'];
async function markDeleted(t, r, deleted, extra = {}) {
  r.deleted = deleted;
  Object.assign(r, extra);
  if (!deleted) delete r.dupOf; // 从回收站拿回来：不再是「重复存的」
  await db.putRow(t, 'receipts', r);
  if (r.photoId) {
    const p = await db.get(t, 'photos', r.photoId);
    if (p && p.deleted !== deleted) { p.deleted = deleted; await db.putRow(t, 'photos', p); } // 照片资料本身永远留着
  }
}
async function rebuildFor(t, rs) {
  for (const r of rs) for (const itemId of new Set(r.lines.map((l) => l.itemId))) await rebuildDayPrice(t, r.boatId, itemId, r.date);
  for (const boatId of new Set(rs.map((r) => r.boatId))) await rebuildItemStatsForBoat(t, boatId);
}
async function setDeleted(id, deleted) {
  return db.tx(DEL_STORES, 'readwrite', async (t) => {
    const r = await db.get(t, 'receipts', id);
    if (!r || r.deleted === deleted) return r;
    await markDeleted(t, r, deleted);
    await rebuildFor(t, [r]);
    return r;
  });
}
export const deleteReceipt = (id) => setDeleted(id, 1);
export const restoreReceipt = (id) => setDeleted(id, 0);

// ───────── 同一张单存了两次 ─────────
// 两部手机各自存了同一张单（离线时互相看不到，所以保存时挡不了），同步回来后：
//   内容一模一样 → 自动只留一张（另一张进回收站，30 天内拿得回来）
//   有一点不一样（例如有人打错一个数字）→ 先只算一张的钱，另一张等她选留哪张
// 每部手机算出来留的是同一张（有照片的、先存的），所以两部手机一起做也不会打架
export async function resolveDups({ rebuild = true } = {}) {
  return db.tx(DEL_STORES, 'readwrite', async (t) => {
    const merged = [];
    for (const g of dupGroups(await db.getAll(t, 'receipts'))) {
      for (const r of g.others) {
        if (!sameContent(g.keep, r)) continue;
        await markDeleted(t, r, 1, { dupOf: g.keep.id });
        merged.push({ id: r.id, keepId: g.keep.id, boatName: g.keep.boatName, no: g.keep.no, by: r.savedBy || null });
      }
    }
    if (merged.length && rebuild) await rebuildFor(t, await Promise.all(merged.map((m) => db.get(t, 'receipts', m.keepId))));
    return merged;
  });
}

// 还没选的重复单：[{ keep, others }]（keep 是现在算钱的那张）
export const listDupGroups = async () => dupGroups(await db.dbGetAll('receipts'));

// 她选了留 keepId 这张：同一艘船、同一个单号的其他张都进回收站
export async function keepDup(keepId) {
  return db.tx(DEL_STORES, 'readwrite', async (t) => {
    const keep = await db.get(t, 'receipts', keepId);
    if (!keep || keep.deleted) throw new db.UserError('这张单找不到了');
    const drop = (await db.getAllByIndex(t, 'receipts', 'boatId', keep.boatId))
      .filter((r) => !r.deleted && r.id !== keep.id && normNo(r.no) && normNo(r.no) === normNo(keep.no));
    for (const r of drop) await markDeleted(t, r, 1, { dupOf: keep.id });
    await rebuildFor(t, [keep, ...drop]);
    return drop.length;
  });
}

// 导入备份、换手机恢复后：价格和使用次数全部从单据重建
export const rebuildAllDerived = () => db.tx(['receipts', 'prices', 'itemStats'], 'readwrite', async (t) => {
  await rebuildAllPrices(t);
  await rebuildAllItemStats(t);
});

// ───────── 查询 ─────────
export const getReceipt = (id) => db.dbGet('receipts', id);

const newestFirst = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (b.savedAt || 0) - (a.savedAt || 0));

// 算钱用的单：没删的；同一张单存了两次的只算一张（另一张在「重复的单」等她选）
export async function listReceipts() {
  const all = await db.dbGetAll('receipts');
  const held = heldDupIds(all);
  return all.filter((r) => !r.deleted && !held.has(r.id)).sort(newestFirst);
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
    if (r.deleted || !normNo(r.no)) continue;
    const k = r.boatId + '|' + normNo(r.no);
    groups.set(k, [...(groups.get(k) || []), r.id]);
  }
  const out = new Set();
  for (const ids of groups.values()) if (ids.length > 1) ids.forEach((id) => out.add(id));
  return out;
}

// ───────── 两部手机同时改同一张单 ─────────
// 两份都从同一个旧版本改过来：找出那个旧版本（两边修改记录里都有的、最近的那一份）
const snapKey = (s) => JSON.stringify(s);
const snapLine = (x) => [x[0], x[1], x[2], x[3] || 0];
const liveLine = (l) => [l.itemName, l.qtyMilli, l.priceCents, l.deductMilli || 0];
export function commonBase(a, b) {
  const hb = new Set((b.history || []).map(snapKey));
  const ha = a.history || [];
  for (let i = ha.length - 1; i >= 0; i--) if (hb.has(snapKey(ha[i]))) return ha[i];
  return null;
}

// 两边改的地方不一样（例如一部改数量、一部改单价）就合起来，两边改的都留下；
// 同一格两边改成不同的数，或者行数两边都变了，就合不起来，要她自己选一份
// cur = 现在在用的那份；other = 被挤掉的那份。回传 { lines, no, date, clash: [白话], changes: { cur: [...], other: [...] } }
export function mergeEdits(cur, other) {
  const out = { clash: [], lines: null, no: null, date: null };
  if (!cur || !other) { out.clash.push('其中一份已经没有了'); return out; }
  if (!!cur.deleted !== !!other.deleted) { out.clash.push('一部手机把这张单删掉了，另一部还在改'); return out; }
  const base = commonBase(cur, other);
  if (!base) { out.clash.push('找不到两部手机改之前的样子'); return out; }
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const pick = (label, b, x, y) => {
    if (same(x, y) || same(y, b)) return x; // 两边一样，或另一部没改：用现在的
    if (same(x, b)) return y; // 现在这份没改这一格：用另一部改的
    out.clash.push(label);
    return x;
  };
  out.no = pick('单号', String(base.no ?? ''), String(cur.no ?? ''), String(other.no ?? ''));
  out.date = pick('日期', base.date, cur.date, other.date);
  const bl = base.lines.map(snapLine);
  const cl = cur.lines.map(liveLine);
  const ol = other.lines.map(liveLine);
  if (bl.length !== cl.length || bl.length !== ol.length) {
    if (same(cl, bl)) out.lines = other.lines.map((l) => ({ ...l }));
    else if (same(ol, bl) || same(cl, ol)) out.lines = cur.lines.map((l) => ({ ...l }));
    else out.clash.push('两部手机都加了或删了鱼');
  } else {
    out.lines = cur.lines.map((l, i) => {
      const o = other.lines[i];
      const fish = pick(`第 ${i + 1} 行鱼名`, bl[i][0], cl[i][0], ol[i][0]);
      const nameFrom = fish === cl[i][0] ? l : o;
      const x = {
        ...l, itemId: nameFrom.itemId, itemName: nameFrom.itemName,
        qtyMilli: pick(`第 ${i + 1} 行「${fish}」的数量`, bl[i][1], cl[i][1], ol[i][1]),
        priceCents: pick(`第 ${i + 1} 行「${fish}」的单价`, bl[i][2], cl[i][2], ol[i][2]),
      };
      const ded = pick(`第 ${i + 1} 行「${fish}」扣的公斤`, bl[i][3], cl[i][3], ol[i][3]);
      if (ded) { x.deductMilli = ded; x.deductSet = 1; } else { delete x.deductMilli; delete x.deductSet; }
      x.amountCents = lineAmount(x.qtyMilli, x.priceCents);
      return x;
    });
  }
  if (out.clash.length) out.lines = null;
  out.base = base;
  return out;
}

// 她按了「两边都要」：合起来的那份当成新的修改存下（修改记录多一笔），同步时传上去
export async function applyMerge(conflictId, by = null) {
  const res = await db.tx(['receipts', 'conflicts'], 'readwrite', async (t) => {
    const c = await db.get(t, 'conflicts', conflictId);
    if (!c || c.resolved || c.store !== 'receipts') throw new db.UserError('这笔已经处理过了');
    const cur = await db.get(t, 'receipts', c.rowId);
    const m = mergeEdits(cur, c.local);
    if (m.clash.length) throw new db.UserError('两部手机改了同一格，合不起来，请选一份');
    const before = snapshot(cur);
    const row = { ...cur, no: m.no, date: m.date, lines: m.lines, totalCents: sumTotal(m.lines), editedAt: Date.now(), savedBy: by || cur.savedBy || null, merged: 1 };
    row.history = [...(cur.history || []), before].slice(-HISTORY_MAX);
    await db.putRow(t, 'receipts', row);
    await db.putRaw(t, 'conflicts', { ...c, resolved: 1, merged: 1, resolvedAt: Date.now() });
    return row;
  });
  await rebuildAllDerived();
  return res;
}

// 还没处理的「两部手机同时改」的单：首页、单据页提醒用
export async function pendingReceiptConflicts() {
  return (await db.listConflicts()).filter((c) => c.store === 'receipts');
}
