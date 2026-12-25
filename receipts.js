// 【Claude（Anthropic）制作 · 算鱼账 第一阶段】
// receipts.js —— 唯一的开单流程：手动输入和拍照识别（阶段二）都先变成同一种「草稿」，
//                再走同一个开单页、同一个 commit() 保存
//
// 草稿（存在 meta.draft，本机专用，同步永远碰不到它）：
//   { draftId, editingId, boatId, boatName, date, no, lines[], source, photoId, startedAt }
// 单据每一行（全部是快照，鱼名改名或停用都不影响）：
//   { lineId, itemId, itemName, rawText, ocrItemId, confidence, qtyMilli, priceCents, amountCents }
//   拍照单才有：rawText 图上原文、ocrItemId 识别配对到的鱼、confidence 识别把握、checked 她点开核对过、
//   photoPriceCents 单上写的单价、histCents 这条鱼上次的单价、
//   priceSrc 现在用的单价从哪里来：slip 单上写的 / hist 以前的 / typed 她自己打的
//   also 两次认字不一样的地方（另一次读的）：{ qtyMilli, priceCents, fish, struck, only }；box 数量和单价在照片上哪里
//   aside = 1：这一行不算钱（船家先写的小计、划掉重写的）。草稿里跟别的行放一起，存成单据时另外放在 aside，
//   这样总数、价钱、统计、备份检查都只看 lines，不会算错

import * as db from './db.js';
import { lineAmount, sumTotal, todayStr, isDateStr, normNo, dupGroups, heldDupIds, sameContent, formatQty, formatRM, showRM, priceJump } from './calc.js';
import { rebuildDayPrices, rebuildAllPrices } from './prices.js';
import { nextReceiptNo, rebuildItemStatsForBoat, rebuildAllItemStats, learnAlias, boatsWithSlips, ledgerSum } from './boats.js';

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
  const lines = structuredClone([...r.lines, ...(r.aside || [])]);
  if (r.aside?.length && lines.every((l) => Number.isInteger(l.row))) lines.sort((a, b) => a.row - b.row); // 不算的行放回单上原来的位置
  for (const l of lines) if (l.confidence) l.checked = true; // 存过 = 她看过了，不再一行行问
  return {
    draftId: r.id, editingId: r.id, baseSeq: r.serverSeq ?? null, boatId: r.boatId, boatName: r.boatName,
    date: r.date, no: r.no, lines, source: r.source, photoId: r.photoId || null, startedAt: Date.now(),
    slipStyle: r.slipStyle || null, grid: r.grid || null, writtenTotalCents: r.writtenTotalCents ?? null,
  };
}

// 这一行多少钱：不算的行、还没填好的都是 0
export const amountOf = (l) => (!l.aside && l.qtyMilli > 0 && l.priceCents > 0 ? lineAmount(l.qtyMilli, l.priceCents) : 0);
export function makeLine(item, qtyMilli, priceCents, extra = {}) {
  const l = {
    lineId: crypto.randomUUID(), itemId: item.id, itemName: item.name,
    rawText: null, ocrItemId: null, confidence: null,
    ...extra, qtyMilli, priceCents,
  };
  l.amountCents = amountOf(l);
  return l;
}
// 改一行的几格（一按就改的按钮用），金额跟着重算
export function patchLine(l, patch) {
  Object.assign(l, patch);
  l.amountCents = amountOf(l);
  return l;
}

// 单价听谁的：单上写的就是这次的价钱，以前的只拿来核对；字真的看不清（low）才先用以前的
export function choosePrice(slip, hist, conf) {
  if (slip == null) return { priceCents: hist ?? null, priceSrc: hist == null ? null : 'hist' };
  return hist != null && conf === 'low' ? { priceCents: hist, priceSrc: 'hist' } : { priceCents: slip, priceSrc: 'slip' };
}
// 这一行换成另一种鱼（或换了船）：她自己打的（或不知道哪里来的）单价留着；单上写的、以前带出来的重新照上面的规则挑
export function relinkLine(l, item, hist = null, usual = null) {
  Object.assign(l, { itemId: item?.id ?? null, itemName: item?.name || l.rawText || '没认出', histCents: hist, usual });
  const auto = !(l.priceCents > 0) || l.priceSrc === 'hist' || l.priceSrc === 'slip';
  return settle(patchLine(l, auto ? choosePrice(l.photoPriceCents ?? null, hist, l.confidence) : {}));
}

// 两次认字不一样，但有别的东西可以对：跟上次的价钱一样、跟篮子加起来一样、跟船家写的金额对得上的那个就是对的，不用问
export function settle(l) {
  const a = l.also, two = (k, v) => (a && k in a ? [v, a[k]].filter((x) => x > 0) : []);
  const price = two('priceCents', l.photoPriceCents).find((v) => v === l.histCents);
  if (price) { delete a.priceCents; patchLine(l, slipPrice(price)); }
  const fits = (q) => q === l.partsMilli || (l.writtenAmountCents != null && !('priceCents' in a) && l.priceCents > 0 && lineAmount(q, l.priceCents) === l.writtenAmountCents);
  const qty = two('qtyMilli', l.qtyMilli).find(fits);
  if (qty) { delete a.qtyMilli; patchLine(l, { qtyMilli: qty }); }
  if (a && !Object.keys(a).length) delete l.also;
  return l;
}
const slipPrice = (cents) => ({ priceCents: cents, photoPriceCents: cents, priceSrc: 'slip' });

// 单号重复：带着已经存在的那张单，开单页可以给她看
export class DuplicateNoError extends db.UserError {
  constructor(r) {
    super(`这艘船已经有单号 ${r.no} 的单了（${Number(r.date.slice(5, 7))}月${Number(r.date.slice(8))}日，RM ${showRM(r.totalCents)}）。同一张单不用再存；如果真的是另一张，请改单号。`);
    this.existing = r;
  }
}

// 那个月已经跟船家结清了，总数却要变：先停下来问她。她说要改（reopen），就在同一个事务里改回「未结清」
export class SettledError extends db.UserError {
  constructor(list) { // [{ boatId, boatName, month }]
    super(`${list.map((x) => `${x.boatName} ${Number(x.month.slice(5))}月`).join('、')}已经结清了，不能直接改`);
    this.list = list;
  }
}
// moves: [[单据, 1 加进来 / -1 拿掉], …]；同一艘船同一个月加起来没变（例如只改鱼名）就不算动到
async function lockSettled(t, moves, reopen) {
  const sum = new Map();
  for (const [r, sign] of moves) {
    const k = r.boatId + '|' + r.date.slice(0, 7);
    sum.set(k, (sum.get(k) || 0) + sign * r.totalCents);
  }
  const hit = [];
  for (const [k, cents] of sum) {
    if (!cents) continue;
    const at = k.lastIndexOf('|'), boatId = k.slice(0, at), month = k.slice(at + 1);
    const b = await db.get(t, 'boats', boatId);
    if (!b?.settled?.[month]) continue;
    hit.push({ boatId, boatName: b.name, month, at: b.settled[month], info: b.settledInfo?.[month] || null }); // at、info：撤销时原样标回去
    if (reopen) {
      // 以前只有「结清」记号、没记付了多少：那时候的总数就是付掉的，先补一笔，不然整个月又变成还欠着
      const rs = await db.boatReceipts(t, boatId), held = heldDupIds(rs);
      const total = b.settledInfo?.[month]?.total ?? rs.filter((r) => !r.deleted && !held.has(r.id) && r.date.startsWith(month)).reduce((s, r) => s + r.totalCents, 0);
      const left = total - ledgerSum(b, month);
      if (left > 0) b.ledger = { ...(b.ledger || {}), ['s' + month]: { month, kind: 'paid', cents: left, date: todayStr(new Date(b.settled[month])), note: '结清时付的', at: Date.now() } };
      delete b.settled[month];
      if (b.settledInfo) delete b.settledInfo[month];
      await db.putRow(t, 'boats', b);
    }
  }
  if (hit.length && !reopen) throw new SettledError(hit);
  return hit;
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
  // 同一种鱼可以有好几行（目力 A、B）：没变的先对掉，剩下的同名的照顺序对
  const added = [...b.lines], take = (same) => { const i = added.findIndex(same); return i < 0 ? null : added.splice(i, 1)[0]; };
  const kg = (l) => `「${l[0]}」${fmt.qty(l[1])} 公斤`;
  for (const l of a.lines.filter((x) => !take((n) => n[0] === x[0] && n[1] === x[1] && n[2] === x[2]))) {
    const n = take((x) => x[0] === l[0]);
    if (!n) out.push(`删掉${kg(l)}`);
    else {
      const parts = [];
      if (n[1] !== l[1]) parts.push(`${fmt.qty(l[1])} → ${fmt.qty(n[1])} 公斤`);
      if (n[2] !== l[2]) parts.push(`单价 RM ${fmt.rm(l[2])} → ${fmt.rm(n[2])}`);
      out.push(`「${l[0]}」${parts.join('，')}`);
    }
  }
  for (const l of added) out.push(`加了${kg(l)}`);
  if (a.totalCents !== b.totalCents) out.push(`总数 RM ${fmt.rm(a.totalCents)} → ${fmt.rm(b.totalCents)}`);
  return out;
}

// 同一艘船：这个单号前面最近的单号到它之间，缺了哪些号（最多看 10 号；超过就当是换了一本单簿，不提醒）
// others：同一批还没存的单号
export async function missingNosBefore(boatId, no, others = []) {
  if (!/^\d{1,9}$/.test(String(no ?? ''))) return [];
  const n = Number(no);
  const rs = (await db.receiptsOfBoat(boatId)).filter((r) => !r.deleted).map((r) => r.no);
  const nums = new Set([...rs, ...others].filter((x) => /^\d{1,9}$/.test(String(x ?? ''))).map(Number));
  const lower = Math.max(-1, ...[...nums].filter((x) => x < n));
  if (lower < 0 || n - lower < 2 || n - lower > 10) return [];
  const miss = [];
  for (let x = lower + 1; x < n; x++) miss.push(String(x));
  return miss;
}

// 认不出来的那张照片是几号：存过的、同一批的单号中间缺的那一号多半就是它；没有缺就是下一号
export async function likelyNo(boatId, others = []) {
  const nums = new Set([...(await db.receiptsOfBoat(boatId)).filter((r) => !r.deleted).map((r) => r.no), ...others].filter((x) => /^\d{1,9}$/.test(String(x ?? ''))).map(Number));
  const top = Math.max(0, ...nums);
  for (let x = top - 1; x > top - 10; x--) if (!nums.has(x) && nums.has(x - 1)) return String(x);
  return String(top + 1);
}

// 同一艘船、单号差 20 以内、知道是哪天的单，照单号排好：[{ no, n, date, sure }]
// extra = 同一批还没存的 [{ no, date, sure }]（一次拍很多张旧单时，前后的单还没存）；存好的一定 sure
export async function nearDates(boatId, no, exceptId = null, extra = []) {
  const num = (x) => (x.date && /^\d{1,9}$/.test(String(x.no ?? '')) ? Number(x.no) : NaN), n = num({ no, date: 1 });
  if (!boatId || Number.isNaN(n)) return [];
  const saved = (await db.receiptsOfBoat(boatId)).filter((r) => !r.deleted && r.id !== exceptId).map((r) => ({ no: r.no, date: r.date, sure: true }));
  return [...saved, ...extra].map((x) => ({ no: String(x.no), n: num(x), date: x.date, sure: !!x.sure }))
    .filter((x) => x.n !== n && Math.abs(x.n - n) <= 20).sort((a, b) => a.n - b.n); // 单号不是数字的（NaN）比什么都是 false，自己会掉出去
}
// 前后最近的两张，用来推这张单大概是哪天的
export async function neighborDates(boatId, no, exceptId = null, extra = []) {
  const all = await nearDates(boatId, no, exceptId, extra), odd = oddDates(all), near = all.filter((x) => !odd.has(x.no));
  const before = near.filter((x) => x.n < Number(no)).at(-1) || null, after = near.find((x) => x.n > Number(no)) || null;
  // 前后两张日期还是对不上（前面的比后面的晚），说明有一张日期本身就错了，不拿来推
  if (before && after && before.date > after.date) return { prev: null, next: null };
  return { prev: before && { no: before.no, date: before.date }, next: after && { no: after.no, date: after.date } };
}
// 单簿的号是照日子用的：照单号排，日子应该一张比一张晚（或同一天）。最少拿掉哪几张才会顺，那几张的日期多半看错了
// list：照单号排好的 [{ no, n, date, sure }]；存好的、她点过「没错」的（sure）不怀疑。回传可疑的单号
export function oddDates(list) {
  const weigh = (x) => (x.sure ? 1000 : 1 + Number(x.date.replace(/-/g, '')) / 1e9); // 一样多时，信日子比较近的
  const best = [], from = [];
  list.forEach((x, i) => {
    best[i] = weigh(x); from[i] = -1;
    for (let j = 0; j < i; j++) if (list[j].date <= x.date && best[j] + weigh(x) > best[i]) { best[i] = best[j] + weigh(x); from[i] = j; }
  });
  const keep = new Set();
  for (let i = best.indexOf(Math.max(...best)); i >= 0; i = from[i]) keep.add(i);
  return new Set(list.filter((x, i) => !keep.has(i) && !x.sure).map((x) => x.no));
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
export async function farNo(boatId, no, others = []) {
  if (!/^\d{1,9}$/.test(String(no ?? ''))) return null;
  const n = Number(no);
  const nums = (await db.receiptsOfBoat(boatId))
    .filter((r) => !r.deleted && /^\d{1,9}$/.test(String(r.no ?? ''))).map((r) => Number(r.no));
  if (nums.length < 3 || others.some((x) => Math.abs(Number(x) - n) <= 50)) return null;
  const near = nums.reduce((m, x) => (Math.abs(x - n) < Math.abs(m - n) ? x : m), nums[0]);
  return Math.abs(near - n) > 50 ? String(near) : null;
}

// 同一艘船、同一个单号的另一张（没删的）单；没有就 null
export async function findSameNo(boatId, no, exceptId = null) {
  const v = normNo(no);
  if (!v) return null;
  return (await db.receiptsOfBoat(boatId)).find((r) => !r.deleted && r.id !== exceptId && normNo(r.no) === v) || null;
}

// 一艘船：最后一次交易的日期、有单但还没标结清的月份（停用渔船前给她看）
export async function boatOpenMonths(boat) {
  const raw = await db.receiptsOfBoat(boat.id);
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

export async function loadDraft() {
  const d = await db.getMeta('draft');
  for (const l of d?.lines || []) { // 旧版存下来、还没存完的单：补上「单价从哪里来」
    if (!l.confidence || l.priceSrc !== undefined) continue;
    l.priceSrc = l.photoPriceCents != null && l.photoPriceCents === l.priceCents ? 'slip' : l.priceCents ? 'hist' : null;
    l.histCents = l.priceSrc === 'hist' ? l.priceCents : null;
  }
  return d;
}
export const saveDraft = (d) => db.setMeta('draft', d);
export const clearDraft = () => db.delMeta('draft');

// 一行里有什么要她看的：[{ cell: name/qty/price/amt/row, level, text, fixes: [{ label, patch / fish / drop }], yes, flag }]
//   red    = 算不出钱（没鱼名、缺数量或单价），一定要补
//   strong = 很可能看错：标黄，核对时一个个带她看；有答案的给一按就改的按钮
//   weak   = 知道一下就好（例如「上次 3.60」、划掉没算的行）：只写小字，不标黄
//   yes    = 「没错」那颗按钮写什么；null = 两个里面选一个，没有这颗
//   flag   = 记在这一行上的疑问（fish / only / struck / maybeSub）：回答了只清掉这一个，同一格别的疑问还是要问（answered）
// sure = 船家在单上写的总计跟算出来的一样：数字一定都读对了，不用再问
const NOT_COUNTED = { label: '这行不算', patch: { aside: 1 } };
export function lineIssues(l, sure = false) {
  const out = [];
  const ok = l.ok || {}, a = l.also || {};
  const add = (cell, level, text, fixes = [], yes = '没错', flag = null) => { if (level === 'red' || !(l.checked || (!flag && ok[cell]))) out.push({ cell, level, text, fixes, yes, flag }); };
  if (l.aside) { // 两次认字都说划掉了、或数量刚好是下面几行加起来：直接不算，表格里灰色写着，点一下就能算回去
    if (l.struck) add('row', 'weak', '划掉的，没有算');
    if (l.autoAside) add('row', 'weak', `小计（${l.autoAside}），没有算`);
    return out;
  }
  const q = l.qtyMilli, p = l.priceCents;
  if (a.fish) {
    const names = [{ itemId: l.itemId, itemName: l.itemName, rawText: l.rawText }, a.fish];
    add('name', l.itemId ? 'strong' : 'red', `鱼名看成「${names[0].itemName}」或「${names[1].itemName}」，单上写哪个？`, names.map((f) => ({ label: f.itemName, fish: f })), null, 'fish');
  } else if (!l.itemId) add('name', 'red', l.rawText ? `单上写「${l.rawText}」，不知道是哪种鱼` : '还没选鱼名');
  if (!(q > 0)) add('qty', 'red', '数量看不清');
  if (!(p > 0)) add('price', 'red', l.blankPrice ? '单上没写单价，这行要算钱吗？' : '还没有单价');
  if (!l.confidence) return out; // 手动加的行：都是她自己打的
  if (a.only) add('row', 'strong', `「${l.itemName}」${q > 0 ? ` ${formatQty(q)} 公斤` : ''}${p > 0 ? ` × ${formatRM(p)}` : ''}：认了两次，只有一次看到。单上有这一行吗？`, [{ label: '没有，拿掉', drop: 1 }], '有，要算', 'only');
  if (a.struck) add('row', 'strong', `「${l.itemName}」这一行像是划掉了`, [{ label: '划掉了，不算', patch: { aside: 1, struck: 1 } }], '没划掉，要算', 'struck');
  if (l.maybeSub) add('row', 'strong', `${l.maybeSub}：可能是小计，会重复算钱`, [{ label: '是小计，不算', patch: { aside: 1 } }], '不是，要算', 'maybeSub');
  if (nameGuessed(l) && !a.fish) add('name', 'strong', `单上写「${l.rawText}」，当成「${l.itemName}」`, [], `对，是${l.itemName}`);
  if (writtenDiffers(l)) add('amt', 'strong', `船家写 ${showRM(l.writtenAmountCents)}，算出来 ${showRM(lineAmount(q, p))}`, amountFixes(l));
  if (sure || (l.writtenAmountCents != null && q > 0 && p > 0 && !writtenDiffers(l))) return out; // 金额对得上 = 数量、单价都读对

  // 两次认字不一样：两个数字都给她选（没有另一个 = 那次看不清）
  const either = (cell, k, now, word, show, patch) => {
    if (!(k in a) || !(now > 0)) return false;
    if (a[k] == null) add(cell, 'strong', `${word}像是 ${show(now)}，看不太清楚`, cell === 'price' ? [NOT_COUNTED] : []);
    else add(cell, 'strong', `${word}看成 ${show(now)} 或 ${show(a[k])}，单上写哪个？`, [now, a[k]].map((v) => ({ label: show(v), patch: patch(v) })), null);
    return true;
  };
  const fixQty = (v) => [{ label: `改成 ${formatQty(v)}`, patch: { qtyMilli: v } }];
  const odd = q > 0 ? oddQty(q, l.usual) : null;
  if (either('qty', 'qtyMilli', q, '公斤', formatQty, (v) => ({ qtyMilli: v }))) { /* 先选哪个 */ }
  else if (q > 0 && l.sumFix && l.sumFix !== q) add('qty', 'strong', `跟小计对不上，应该是 ${formatQty(l.sumFix)} 公斤`, fixQty(l.sumFix));
  else if (partsDiffer(l)) add('qty', 'strong', `篮子加起来 ${formatQty(l.partsMilli)}，数量写 ${formatQty(q)}`, fixQty(l.partsMilli));
  else if (odd && (odd.fix || q > l.usual.hi)) add('qty', 'strong', `平常 ${formatQty(l.usual.lo)}～${formatQty(l.usual.hi)} 公斤，这次 ${formatQty(q)}`, odd.fix ? fixQty(odd.fix) : []);

  const slip = l.photoPriceCents ?? null, hist = l.histCents ?? null;
  const use = (cents, src) => ({ label: `用 ${formatRM(cents)}`, patch: { priceCents: cents, priceSrc: src } });
  if (either('price', 'priceCents', slip, '单价', formatRM, slipPrice)) { /* 先选哪个 */ }
  else if (p > 0 && l.priceSrc === 'hist') {
    if (slip == null) add('price', l.blankPrice ? 'strong' : 'weak', `单上没写单价，用上次的 ${formatRM(p)}`, l.blankPrice ? [NOT_COUNTED] : []);
    else if (slip !== p) add('price', 'strong', `单价看不清：单上像是 ${formatRM(slip)}，先用上次的 ${formatRM(p)}`, [use(slip, 'slip')]);
  } else if (p > 0 && l.priceSrc === 'slip') {
    if (hist == null) add('price', unsure(l) ? 'strong' : 'weak', unsure(l) ? `单价像是 ${formatRM(p)}，看不太清楚` : '第一次的价钱');
    else if (priceJump(p, hist)) add('price', 'strong', `单上写 ${formatRM(p)}，上次 ${formatRM(hist)}，差很多`, [use(hist, 'hist')]);
    else if (p !== hist) add('price', unsure(l) ? 'strong' : 'weak', unsure(l) ? `单价像是 ${formatRM(p)}，上次 ${formatRM(hist)}` : `上次 ${formatRM(hist)}`, unsure(l) ? [use(hist, 'hist')] : []);
  }
  // 识别自己说没把握：价钱跟以前一样、公斤也在平常的范围，就不吵她；其他的请她看一眼
  if (unsure(l) && q > 0 && p > 0 && !out.some((x) => x.level === 'strong')) {
    const usual = l.usual?.n >= 3 && q >= l.usual.lo / 2 && q <= l.usual.hi * 2;
    if (l.confidence === 'low' || !usual || p !== hist) add('qty', 'strong', '字不太清楚，请对一下数量');
  }
  return out;
}
// 船家写的金额对不上：从金额倒推，刚好推得出一个干净的数量或单价，就给她一按就改
function amountFixes(l) {
  const w = l.writtenAmountCents, out = [];
  const q = Math.round((w * 1000) / l.priceCents / 100) * 100, p = Math.round((w * 1000) / l.qtyMilli);
  if (q > 0 && q <= 999000 && lineAmount(q, l.priceCents) === w) out.push({ label: `数量改 ${formatQty(q)}`, patch: { qtyMilli: q } });
  if (p > 0 && p <= 99999 && lineAmount(l.qtyMilli, p) === w) out.push({ label: `单价改 ${formatRM(p)}`, patch: { priceCents: p, priceSrc: 'slip' } });
  return out;
}
// 她回答了这一处：记下来，不再问
export function answered(l, { cell, flag }) {
  if (!flag) l.ok = { ...l.ok, [cell]: 1 };
  else if (flag === 'maybeSub') delete l.maybeSub;
  else if (l.also) { delete l.also[flag]; if (!Object.keys(l.also).length) delete l.also; }
}
// 拍照单每行的颜色：red 要补 / yellow 要看 / aside 不算钱 / '' 没事
export function lineState(l, sure = false) {
  if (l.aside) return 'aside';
  const is = lineIssues(l, sure);
  return is.some((x) => x.level === 'red') ? 'red' : is.some((x) => x.level === 'strong') ? 'yellow' : '';
}
// 哪一格要她特别对一下（表格里那一格加框）：name / qty / price / amt
export const warnCells = (l, sure = false) => new Set(lineIssues(l, sure).filter((x) => x.level === 'strong').map((x) => x.cell));
// 单上写的总计跟算出来的一样
export const totalProven = (d) => d.writtenTotalCents != null && d.lines.length > 0 && d.writtenTotalCents === d.lines.reduce((s, l) => s + amountOf(l), 0);

// 单上的字跟鱼名、别名都对不上，是猜的：识别常常这时候连数字也一起看错，就算它说有把握也标黄
export const nameGuessed = (l) => !!l.nameGuess && !!l.itemId && l.itemId === l.ocrItemId;
// 识别自己说没把握（字太乱、看不清）：medium / low
export const unsure = (l) => l.confidence === 'medium' || l.confidence === 'low';
// 单上分开写的篮子重量（61-30）加起来跟数量不一样：多半是数量读错了
export const partsDiffer = (l) => l.partsMilli != null && l.qtyMilli != null && l.partsMilli !== l.qtyMilli;
// 船家已经在单上写了金额，跟算出来的不一样（可能是谁算错了，或数量单价读错了）
export const writtenDiffers = (l) => l.writtenAmountCents != null && l.qtyMilli > 0 && l.priceCents > 0 && l.writtenAmountCents !== lineAmount(l.qtyMilli, l.priceCents);

// 保存前检查；返回白话中文错误列表（空 = 可以保存）
export function validateDraft(d) {
  const errs = [];
  if (d.dateUnset) errs.push('单上读不到日期，请先选这张单是哪一天的');
  else if (!isDateStr(d.date)) errs.push('日期不对，请重新选');
  if (!d.lines.some((l) => !l.aside)) errs.push('还没有加任何鱼');
  d.lines.forEach((l, i) => {
    if (l.aside) return;
    if (!l.itemId) errs.push(`第 ${i + 1} 行还没选鱼名`);
    else if (!(l.qtyMilli > 0)) errs.push(`第 ${i + 1} 行「${l.itemName}」还没填数量`);
    else if (!(l.priceCents > 0)) errs.push(`第 ${i + 1} 行「${l.itemName}」还没填单价`);
    else if (!(lineAmount(l.qtyMilli, l.priceCents) > 0)) errs.push(`第 ${i + 1} 行「${l.itemName}」金额是 0，请检查`);
  });
  return errs;
}

// ───────── 平常几公斤 ─────────
// 每条鱼平常一行几公斤（去掉最高、最低各一成）：这次差很多就提醒，多半是少一位或多一位数
let usualMemo = { v: -1, of: null }; // 单据没变就不用再算
export async function usualQty(boatId) {
  const { v, list } = await live(), all = new Map();
  if (usualMemo.v !== v) usualMemo = { v, of: new Map() };
  if (usualMemo.of.has(boatId)) return usualMemo.of.get(boatId);
  for (const r of list) {
    if (r.boatId !== boatId) continue;
    for (const l of r.lines) { const a = all.get(l.itemId); if (a) a.push(l.qtyMilli); else all.set(l.itemId, [l.qtyMilli]); }
  }
  const out = new Map();
  for (const [id, a] of all) {
    a.sort((x, y) => x - y);
    out.set(id, { n: a.length, lo: a[Math.floor(a.length * 0.1)], hi: a[Math.ceil(a.length * 0.9) - 1] });
  }
  usualMemo.of.set(boatId, out);
  return out;
}
// 差太多（不到平常最少的三分之一、或超过最多的三倍）→ { fix: 乘十或除十刚好在平常范围的数，没有就 null }
export function oddQty(q, usual) {
  if (!usual || usual.n < 4 || (q * 3 >= usual.lo && q <= usual.hi * 3)) return null;
  const fix = [q * 10, q / 10].find((v) => v % 100 === 0 && v <= 999000 && v * 1.5 >= usual.lo && v <= usual.hi * 1.5);
  return { fix: fix || null };
}

// ───────── 小计 ─────────
// 船家有时先写总重（没写单价，划一横），下面再分等级写（B目力 76、A目力 115）。总重那一行再算一次，钱就多出一倍。
// 找法：这一行的数量 = 单上连着 2 行以上、都写了单价的数量加起来；其中一行读少一位（115 读成 11.5）也找得出来
// 回传 [{ i 第几行, sure 有没有把握, parts [哪几行], fix 读少一位的那行 { i, qtyMilli } 或 null }]
export function findSubtotals(lines) {
  const chars = (l) => new Set([...`${l.rawText || ''}${l.itemName || ''}`].filter((c) => /[\u4e00-\u9fff]/.test(c) && !'大中小次仔鱼各什没认出'.includes(c)));
  const kin = (a, b) => { const s = chars(b); return [...chars(a)].some((c) => s.has(c)); }; // 鱼名有同一个字
  const priced = (l) => l.photoPriceCents != null && l.qtyMilli > 0 && !l.aside;
  const noPrice = (l) => l.photoPriceCents == null || (!!l.also && 'priceCents' in l.also && l.also.priceCents == null); // 两次认字，有一次没看到单价：也当成没写
  const out = [];
  lines.forEach((l, i) => {
    const blank = noPrice(l), doubt = blank || l.confidence !== 'high'; // 单价清清楚楚的，要每一行都是同一种鱼才算：目力 15.5 = 目力 8 + 目孔 7.5（碰巧加起来一样的很多）
    if (!(l.qtyMilli > 0) || l.aside) return;
    let best = null;
    const offer = (x) => { if (!best || x.score > best.score) best = x; };
    for (let a = 0; a < lines.length; a++) {
      const parts = [];
      let sum = 0;
      for (let b = a; b < lines.length && parts.length < 8 && b !== i && priced(lines[b]); b++) {
        parts.push(b);
        sum += lines[b].qtyMilli;
        if (parts.length < 2) continue;
        const near = parts.some((k) => kin(l, lines[k]));
        if (!doubt && !parts.every((k) => kin(l, lines[k]))) continue;
        if (sum === l.qtyMilli) offer({ i, parts: [...parts], fix: null, sure: blank && near, score: near ? 3 : 1 });
        else if (blank && near) {
          for (const k of parts) for (const v of [lines[k].qtyMilli * 10, lines[k].qtyMilli / 10]) {
            if (v % 100 === 0 && v <= 999000 && sum - lines[k].qtyMilli + v === l.qtyMilli) offer({ i, parts: [...parts], fix: { i: k, qtyMilli: v }, sure: true, score: 2 });
          }
        }
      }
    }
    if (best) { const { score, ...x } = best; out.push(x); }
  });
  return out;
}
// 刚认好的单：有把握的小计直接不算（核对时给她看，一按就能算回去），没把握的标出来问她
export function markSubtotals(lines) {
  for (const s of findSubtotals(lines)) {
    const qty = (k) => (s.fix?.i === k ? s.fix.qtyMilli : lines[k].qtyMilli);
    const sum = `${formatQty(lines[s.i].qtyMilli)} = ${s.parts.map((k) => formatQty(qty(k))).join(' + ')}`;
    patchLine(lines[s.i], s.sure ? { aside: 1, autoAside: sum } : { maybeSub: sum });
    if (s.fix) lines[s.fix.i].sumFix = s.fix.qtyMilli;
  }
}

// ───────── 保存 ─────────
// 第一步（事务外）：检查、算好每行金额和总额
// 第二步（一个读写事务，里面只有 IndexedDB 读写）：单据 + 照片 + 价格重算 + 使用次数 + 别名学习 + 清草稿
// 任何一步出错，整个事务撤回，一笔都不会写进去
// reopen：那个月已经结清了，她说还是要改 → 改回未结清（没给就丢 SettledError 让页面先问她）
export const commit = async (d, opt) => (await commitMany([d], opt))[0];
// 整批一次存：全部存进去，或一张都没存；价格和使用次数只重算一次（一张张存，几千张单的慢手机要好几秒）
export async function commitMany(ds, { reopen = false } = {}) {
  const jobs = ds.map((d) => {
    const errs = validateDraft(d);
    if (errs.length) throw new db.UserError(errs[0]);
    const all = d.lines.map(({ usual, ok, also, ...l }) => ({ ...l, amountCents: amountOf(l), sureName: ok?.name })); // 只在核对时用的几格不存
    const lines = all.filter((l) => !l.aside), aside = all.filter((l) => l.aside);
    return { d, lines, aside, totalCents: sumTotal(lines), no: String(d.no ?? '').trim() };
  });
  return db.tx(['receipts', 'boats', 'photos', 'prices', 'itemStats', 'items', 'settings', 'meta', 'conflicts'], 'readwrite', async (t) => {
    const moves = [], seen = new Map();
    for (const x of jobs) {
      // 同一艘船、同一个单号已经有一张（没删的）：多半是同一张单存了两次，直接挡下
      // 改旧单时单号和船都没改就不挡（旧资料里已经重复的，要让她还能打开来改）
      const { d, no } = x, old = d.editingId ? await db.get(t, 'receipts', d.editingId) : null, key = d.boatId + '|' + normNo(no);
      if (d.editingId && !old) throw new db.UserError('这张单找不到了');
      if (no && (!old || normNo(old.no) !== normNo(no) || old.boatId !== d.boatId)) {
        const same = seen.get(key) || (await db.boatReceipts(t, d.boatId)).find((r) => !r.deleted && r.id !== d.editingId && normNo(r.no) === normNo(no));
        if (same) throw new DuplicateNoError(same);
      }
      const now = { id: d.draftId, no, boatId: d.boatId, date: d.date, totalCents: x.totalCents };
      seen.set(key, now);
      x.old = old;
      x.before = old && structuredClone(old); // 改之前那张：重算旧日期、旧船的价格用
      if (old && !old.deleted) moves.push([x.before, -1]);
      moves.push([now, 1]);
    }
    await lockSettled(t, moves, reopen);
    const rows = [];
    for (const x of jobs) rows.push(await writeRow(t, x));
    await rebuildFor(t, [...jobs.map((x) => x.before).filter(Boolean), ...rows]);

    const st = await db.get(t, 'settings', 'main');
    if (st) { st.lastBoatId = rows.at(-1).boatId; await db.putRaw(t, 'settings', st); }
    const md = await db.get(t, 'meta', 'draft');
    if (ds.some((d) => d.draftId === md?.value?.draftId)) await db.delRaw(t, 'meta', 'draft');
    return rows;
  });
}
// 写一张单（在 commitMany 的事务里）
async function writeRow(t, { d, lines, aside, totalCents, no, old, before }) {
  const row = old || db.newRow({ id: d.draftId, editedAt: null, createdAt: Date.now() }); // createdAt 第一次存的时间：两部手机存了同一张单时，留先存的
  if (old) {
    // 修改记录：改之前的样子留下来（最多 20 次），看得到谁、什么时候改了什么
    const was = snapshot(row), now = snapshot({ ...row, no, date: d.date, lines });
    if (JSON.stringify({ ...was, at: 0, by: 0 }) !== JSON.stringify({ ...now, at: 0, by: 0 })) row.history = [...(row.history || []), was].slice(-HISTORY_MAX);
    // 改单途中，别的手机改过的版本被同步进来了：以她这份为准，被盖掉的那份另存，不丢
    if ('baseSeq' in d && (row.serverSeq ?? null) !== d.baseSeq) {
      await db.putRaw(t, 'conflicts', { id: `receipts|${row.id}|${Date.now()}`, store: 'receipts', rowId: row.id, local: before, at: Date.now(), resolved: 0 });
    }
  }
  const clean = ({ sureName, ...l }) => l;
  Object.assign(row, {
    no, date: d.date, boatId: d.boatId, boatName: d.boatName, lines: lines.map(clean), totalCents,
    photoId: d.photoId || null, source: d.source || 'manual', savedAt: db.stamp(), slipStyle: d.slipStyle || null,
    grid: d.grid || null, writtenTotalCents: d.writtenTotalCents ?? null, // 照片上的格子位置（照片上写金额用）、单上写的总计
    editedAt: old ? Date.now() : null,
    savedBy: d.by || row.savedBy || null, // 哪一部手机存的（设定里可以取名，例如「妈妈的手机」）
  });
  if (aside.length) row.aside = aside.map(clean); else delete row.aside;
  if (d.auto) row.auto = 1; else delete row.auto; // 没有疑问、自动存的（她看过或改过就拿掉）
  await db.putRow(t, 'receipts', row);

  if (row.photoId) {
    const p = await db.get(t, 'photos', row.photoId);
    if (p && p.receiptId !== row.id) { p.receiptId = row.id; await db.putRow(t, 'photos', p); }
  }

  // 别名学习：识别配对的鱼被她改成别的鱼、或识别猜的她说「对」→ 把图上原文记成这条鱼的别名，下次就不用再问
  for (const l of lines) if (l.rawText && (l.ocrItemId !== l.itemId || (l.nameGuess && l.sureName))) await learnAlias(t, l.itemId, l.rawText);
  return row;
}

// 软删除 / 还原：单据和它的照片一起，价格和使用次数跟着重算（必须在含这几个表的读写事务里）
const DEL_STORES = ['receipts', 'boats', 'photos', 'prices', 'itemStats', 'items'];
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
// 重算这几张单动到的价格和使用次数（改之前、改之后的样子都要给）。
// 同一艘船同单号的其他张也一起算：多一张或少一张，会换成另一张算钱
async function rebuildFor(t, rs, extraBoats = []) {
  const byBoat = new Map([...extraBoats].map((b) => [b, []]));
  for (const r of rs) byBoat.set(r.boatId, [...(byBoat.get(r.boatId) || []), r]);
  for (const [boatId, mine] of byBoat) {
    const nos = new Set(mine.map((r) => normNo(r.no)).filter(Boolean));
    const near = nos.size ? (await db.boatReceipts(t, boatId)).filter((r) => nos.has(normNo(r.no))) : [];
    await rebuildDayPrices(t, boatId, [...mine, ...near].flatMap((r) => r.lines.map((l) => [l.itemId, r.date])));
    await rebuildItemStatsForBoat(t, boatId);
  }
}
// 同步进来的单：只重算动到的（以前每次都整本重算，几千张单要好几秒）。动很多就整本重算比较快
export const rebuildTouched = (rows, boatIds = []) => (rows.length > 300 ? rebuildAllDerived()
  : db.tx(['receipts', 'prices', 'itemStats', 'items'], 'readwrite', (t) => rebuildFor(t, rows, boatIds)));

// 一次删（或拿回）几张；已经结清的月份先问（SettledError）
export async function setDeletedMany(ids, deleted, { reopen = false } = {}) {
  return db.tx(DEL_STORES, 'readwrite', async (t) => {
    const rs = [];
    for (const id of ids) {
      const r = await db.get(t, 'receipts', id);
      if (r && r.deleted !== deleted) rs.push(r);
    }
    await lockSettled(t, rs.map((r) => [r, deleted ? -1 : 1]), reopen);
    for (const r of rs) await markDeleted(t, r, deleted);
    await rebuildFor(t, rs);
    return rs;
  });
}
export const deleteReceipt = async (id, opt) => (await setDeletedMany([id], 1, opt))[0];
export const restoreReceipt = async (id, opt) => (await setDeletedMany([id], 0, opt))[0];

// ───────── 同一张单存了两次 ─────────
// 两部手机各自存了同一张单（离线时互相看不到，所以保存时挡不了），同步回来后：
//   内容一模一样 → 自动只留一张（另一张进回收站，30 天内拿得回来）
//   有一点不一样（例如有人打错一个数字）→ 先只算一张的钱，另一张等她选留哪张
// 每部手机算出来留的是同一张（有照片的、先存的），所以两部手机一起做也不会打架
export async function resolveDups({ rebuild = true } = {}) {
  if (!dupGroups(await db.allReceipts()).length) return []; // 平常都没有，不用开写入的事务
  return db.tx(DEL_STORES, 'readwrite', async (t) => {
    const merged = [];
    for (const g of dupGroups(await db.boatReceipts(t))) {
      for (const r of g.others) {
        if (!sameContent(g.keep, r)) continue;
        await markDeleted(t, await db.get(t, 'receipts', r.id), 1, { dupOf: g.keep.id });
        merged.push({ id: r.id, keepId: g.keep.id, boatName: g.keep.boatName, no: g.keep.no, by: r.savedBy || null });
      }
    }
    if (merged.length && rebuild) await rebuildFor(t, await Promise.all(merged.map((m) => db.get(t, 'receipts', m.keepId))));
    return merged;
  });
}

// 还没选的重复单：[{ keep, others }]（keep 是现在算钱的那张）
export const listDupGroups = async () => dupGroups(await db.allReceipts());

// 她选了留 keepId 这张：同一艘船、同一个单号的其他张都进回收站
export async function keepDup(keepId, { reopen = false } = {}) {
  return db.tx(DEL_STORES, 'readwrite', async (t) => {
    const keep = await db.get(t, 'receipts', keepId);
    if (!keep || keep.deleted) throw new db.UserError('这张单找不到了');
    const drop = (await db.getAllByIndex(t, 'receipts', 'boatId', keep.boatId))
      .filter((r) => !r.deleted && r.id !== keep.id && normNo(r.no) && normNo(r.no) === normNo(keep.no));
    const now = dupGroups([keep, ...drop])[0]?.keep; // 现在算钱的是哪一张
    if (now) await lockSettled(t, [[now, -1], [keep, 1]], reopen);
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
// 算好的留着，单据没变就不再算（db.receiptsVersion）。拿到的单只能看，不能改
let liveMemo = { v: -1, list: [] };
async function live() {
  const all = await db.allReceipts();
  const v = db.receiptsVersion();
  if (liveMemo.v !== v) {
    const held = heldDupIds(all);
    liveMemo = { v, list: all.filter((r) => !r.deleted && !held.has(r.id)).sort(newestFirst) };
  }
  return liveMemo;
}
export const listReceipts = async () => [...(await live()).list];

// 每艘船每个月一行：几张、鱼钱、已经付的、还欠多少、结清了没有、结清后有没有再变。新的月份在前
// 停用的、删掉的船也在里面：钱没算完就不能不见
export async function monthTable() {
  const { list } = await live();
  const m = new Map();
  for (const r of list) {
    const k = r.boatId + '|' + r.date.slice(0, 7);
    const x = m.get(k) || { count: 0, total: 0 };
    x.count++;
    x.total += r.totalCents;
    m.set(k, x);
  }
  const out = [];
  for (const boat of await boatsWithSlips()) {
    const months = new Set([...m.keys()].filter((k) => k.startsWith(boat.id + '|')).map((k) => k.slice(boat.id.length + 1)));
    for (const e of Object.values(boat.ledger || {})) if (!e.deleted) months.add(e.month);
    for (const month of months) out.push(monthOfBoat(boat, month, m.get(boat.id + '|' + month)));
  }
  return out.sort((a, b) => (a.month < b.month ? 1 : a.month > b.month ? -1 : 0));
}
export function monthOfBoat(boat, month, { count, total } = { count: 0, total: 0 }) {
  const paid = ledgerSum(boat, month), settled = boat.settled?.[month] || null, info = boat.settledInfo?.[month];
  // 以前只有「结清」记号、没有付款记录的月份：当时的总数就是付掉的
  const owed = paid || !settled ? total - paid : info ? total - info.total : 0;
  return { boat, month, count, total, paid, settled, owed, changed: !!settled && !!info && info.total !== total, was: info?.total ?? null };
}

// 找单：单号、鱼名、船名、总数、日期都可以打，打几个字就要全部对得上
export function matchReceipt(r, text) {
  const [, m, d] = r.date.split('-').map(Number);
  return String(text ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean).every((w) => {
    const dm = /^(\d{1,2})[/.-](\d{1,2})$/.exec(w), cn = /^(\d{1,2})月(?:(\d{1,2})[日号]?)?$/.exec(w);
    if (dm && Number(dm[1]) === d && Number(dm[2]) === m) return true;
    if (cn) return Number(cn[1]) === m && (!cn[2] || Number(cn[2]) === d);
    const plain = w.replace(/,/g, '');
    if (/^[\d.]+$/.test(plain) && (String(r.no ?? '').includes(plain) || formatRM(r.totalCents).startsWith(plain))) return true;
    return String(r.no ?? '').toLowerCase().includes(w) || r.boatName.toLowerCase().includes(w)
      || r.lines.some((l) => l.itemName.toLowerCase().includes(w) || String(l.rawText || '').toLowerCase().includes(w));
  });
}

// 旧单的价钱疑问：useSlip = 改成单上写的价；不然就记下「现在的没错」，以后不再问
export async function fixOldPrices(id, useSlip, { by = null, reopen = false } = {}) {
  if (!useSlip) return db.updateRow('receipts', id, (r) => { for (const l of r.lines) if (oldPriceDoubt(l)) l.checked = true; });
  const r = await getReceipt(id), d = draftFromReceipt(r);
  const bad = new Set(r.lines.filter(oldPriceDoubt).map((l) => l.lineId));
  for (const l of d.lines) if (bad.has(l.lineId)) patchLine(l, { priceCents: l.photoPriceCents, priceSrc: 'slip' });
  return commit({ ...d, by }, { reopen });
}
// 以前的版本会用上次的价钱盖过单上写的（第 38 版改掉）：已经存下来、识别有把握、她没点开核对过的，列出来给她看
export const priceDoubts = async () => (await live()).list.filter((r) => r.lines.some(oldPriceDoubt));
export const oldPriceDoubt = (l) => l.confidence === 'high' && !l.checked && l.priceSrc === undefined
  && l.photoPriceCents != null && l.photoPriceCents !== l.priceCents;

// 回收站：30 天内删掉的；超过 30 天只是不显示，资料和照片都不真删
export async function listTrash() {
  const since = Date.now() - TRASH_DAYS * DAY;
  return (await db.allReceipts()).filter((r) => r.deleted && r.updatedAt >= since).sort((a, b) => b.updatedAt - a.updatedAt);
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
  const out = { clash: [], lines: null, no: null, date: null, aside: cur?.aside || null };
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
    if (same(cl, bl)) { out.lines = other.lines.map((l) => ({ ...l })); out.aside = other.aside || null; } // 不算的行跟着同一份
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
    if (m.aside?.length) row.aside = m.aside; else delete row.aside;
    await db.putRow(t, 'receipts', row);
    await db.putRaw(t, 'conflicts', { ...c, resolved: 1, merged: 1, resolvedAt: Date.now() });
    return row;
  });
  await rebuildAllDerived();
  return res;
}

// 还没处理的「两部手机同时改」的单：主页、单据页提醒用
export async function pendingReceiptConflicts() {
  return (await db.listConflicts()).filter((c) => c.store === 'receipts');
}
