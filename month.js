// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// month.js —— 月结：全部船一页看完；一艘船一个月：鱼钱、付款、借支、扣款、还欠多少、结清、发给船家

import {
  h, btn, icon, fill, go, goBack, redraw, topBar, monthBar, confirmDialog, chooseDialog, menu, numberPrompt, textPrompt, undoBar, showError, copyText,
} from './ui.js';
import { showRM, formatQty, parsePay, monthOf, todayStr, addMonths, formatDateCN, formatMonthCN, monthShortCN } from './calc.js';
import * as boats from './boats.js';
import * as receipts from './receipts.js';
import * as sync from './sync.js';
import { state, readOnly, deviceLabel, lazyList, recordCard, boatLabel, boatText, sendPics } from './common.js';
import { monthFiles, slipFiles } from './pics.js';

const { LEDGER_KINDS } = boats;

// ═════════ 全部船 ═════════
export async function pageMonthly(show) {
  const [table, list] = await Promise.all([receipts.monthTable(), boats.boatsWithSlips()]);
  const active = list.filter((b) => b.active && !b.deleted);
  if (list.length === 1) return pageMonth(show, list[0].id, state.monMonth, true); // 只有一艘船：不用再选
  const month = state.monMonth, rows = new Map(table.filter((x) => x.month === month).map((x) => [x.boat.id, x]));
  const now = list.filter((b) => rows.has(b.id) || (active.includes(b) && month === monthOf(todayStr()))).map((b) => rows.get(b.id) || receipts.monthOfBoat(b, month));
  const older = table.filter((x) => x.month < month && (x.changed || (!x.settled && x.owed)));
  const sum = (k) => now.reduce((s, x) => s + x[k], 0);
  const row = (x, withMonth) => h('button', { type: 'button', class: 'rec mon-row', onclick: () => go(`#/month/${x.boat.id}/${x.month}`) },
    h('div', { class: 'rec-mid' }, h('div', { class: 'rec-boat' }, withMonth ? `${monthShortCN(x.month)}　${boatLabel(x.boat)}` : boatLabel(x.boat)), h('div', { class: 'rec-sub' }, x.count ? `${x.count} 张单　鱼钱 ${showRM(x.total)}` : '没有单')),
    x.changed ? h('span', { class: 'tag yellow' }, '结清后改过') : x.settled ? h('span', { class: 'tag green' }, '✓ 结清')
      : x.owed ? h('div', { class: 'rec-amt' }, h('small', null, x.owed < 0 ? '多付了' : '还欠'), showRM(Math.abs(x.owed))) : x.count ? h('span', { class: 'tag' }, '付清了') : null);
  show(
    topBar('月结'),
    h('div', { class: 'stack' },
      monthBar(month, (v) => { state.monMonth = v; redraw(); }),
      !list.length ? h('p', { class: 'big-text' }, '还没有渔船。') : [
        h('div', { class: 'summary-card flat' }, h('div', { class: 'sum-label' }, `全部船　${sum('count')} 张单`), h('div', { class: 'sum-big' }, h('small', null, 'RM '), showRM(sum('total')))),
        now.length ? now.map((x) => row(x)) : h('p', { class: 'big-text' }, '这个月没有单。')],
      older.length ? [h('h2', { class: 'sec' }, '以前还没结清的'), lazyList(older, (x) => row(x, true))] : null));
}

// ═════════ 一艘船一个月 ═════════
// 画面、文字、图、PDF 都用这一份算好的
async function monthData(boat, month) {
  const list = (await receipts.listReceipts()).filter((r) => r.boatId === boat.id && monthOf(r.date) === month)
    .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : (x.savedAt || 0) - (y.savedAt || 0)));
  const fish = new Map();
  let qty = 0;
  for (const r of list) for (const l of r.lines) {
    const f = fish.get(l.itemName) || { name: l.itemName || '（没有名字）', qtyMilli: 0, cents: 0 };
    f.qtyMilli += l.qtyMilli || 0;
    f.cents += l.amountCents || 0;
    qty += l.qtyMilli || 0;
    fish.set(l.itemName, f);
  }
  return {
    ...receipts.monthOfBoat(boat, month, { count: list.length, total: list.reduce((s, r) => s + r.totalCents, 0) }),
    list, qty, fish: [...fish.values()].sort((a, b) => b.cents - a.cents), ledger: boats.ledgerOf(boat, month), title: `${boat.name}　${formatMonthCN(month)}`,
  };
}
const owedText = (x) => (x.settled && !x.changed ? '已结清' : x.owed < 0 ? `多付了 RM ${showRM(-x.owed)}` : x.owed ? `还欠 RM ${showRM(x.owed)}` : '已付清');
const entryText = (e) => `${LEDGER_KINDS[e.kind]}${e.note ? `（${e.note}）` : ''}`;
function monthText(x) {
  const line = '──────────';
  return [x.title, line, ...x.list.map((r) => `${formatDateCN(r.date)}　单号 ${r.no || '—'}　RM ${showRM(r.totalCents)}`), line,
    `${x.count} 张单　${formatQty(x.qty)} 公斤`, `鱼钱 RM ${showRM(x.total)}`,
    ...x.ledger.map((e) => `${formatDateCN(e.date)}　${entryText(e)} RM ${showRM(e.cents)}`), owedText(x)].join('\n');
}

export async function pageMonth(show, boatId, month, alone = false) {
  const boat = await boats.getBoat(boatId);
  if (!boat || !/^\d{4}-\d{2}$/.test(month)) return go('#/monthly', { replace: true });
  const x = await monthData(boat, month), ro = readOnly();
  state.monMonth = month;
  const older = alone ? (await receipts.monthTable()).filter((m) => m.month < month && (m.changed || (!m.settled && m.owed))) : [];
  const move = (v) => { state.monMonth = v; if (alone) redraw(); else go(`#/month/${boatId}/${v}`, { replace: true }); };
  const did = () => { sync.kick(); redraw(); };

  // 记一笔：付款、借支、扣款，三种都从鱼钱里扣掉
  const addEntry = async () => {
    const kind = await chooseDialog({ title: '记哪一种？', options: [
      { label: '付款（付鱼钱给船家）', value: 'paid', cls: 'row' }, { label: '借支（船家先拿的钱）', value: 'advance', cls: 'row' }, { label: '扣款（冰、油、箱子…）', value: 'deduct', cls: 'row' }] });
    if (!kind) return;
    const v = parsePay(await numberPrompt({ title: `${LEDGER_KINDS[kind]}多少钱？`, kind: 'money' }));
    if (!v) return;
    const note = kind === 'deduct' ? await textPrompt({ title: '扣什么钱？（可以不写）', placeholder: '例如：冰', maxLength: 30, ok: '好' }) : '';
    await pay(kind, v, { note: note || '' });
  };
  async function pay(kind, cents, { note = '', in: m = month } = {}) {
    try {
      const id = await boats.addLedger(boatId, { month: m, kind, cents, date: todayStr(), note, by: deviceLabel() });
      undoBar(`记好了：${LEDGER_KINDS[kind]} RM ${showRM(cents)}`, async () => { await boats.setLedgerDeleted(boatId, id, 1); did(); });
      did();
      return id;
    } catch (e) { showError(e); return null; }
  }
  const dropEntry = async (e) => {
    if (ro || !(await confirmDialog({ title: `删掉这笔${LEDGER_KINDS[e.kind]}？`, text: `${formatDateCN(e.date)}　RM ${showRM(e.cents)}`, ok: '删掉', danger: true }))) return;
    await boats.setLedgerDeleted(boatId, e.id, 1);
    undoBar('删掉了', async () => { await boats.setLedgerDeleted(boatId, e.id, 0); did(); });
    did();
  };
  // 结清：还欠的一起记成付款，这个月就锁起来（以后改这个月的单会先问）
  const settle = async () => {
    let cents = 0, next = 0;
    if (x.owed > 0) {
      const v = await chooseDialog({ title: `还欠 RM ${showRM(x.owed)}，都付给船家了吗？`, options: [{ label: '都付了，结清', value: 'all', cls: 'row' }, { label: '只付了一部分', value: 'part', cls: 'row' }] });
      if (!v) return;
      if (v === 'part') { const p = parsePay(await numberPrompt({ title: '付了多少钱？', kind: 'money' })); if (p) await pay('paid', p); return; }
      cents = x.owed;
    } else if (x.owed < 0) {
      const v = await chooseDialog({ title: `这个月多付了 RM ${showRM(-x.owed)}`, options: [{ label: `记到${monthShortCN(addMonths(month, 1))}，下次少付`, value: 'next', cls: 'row' }, { label: '不用记，直接结清', value: 'ok', cls: 'row' }] });
      if (!v) return;
      if (v === 'next') next = -x.owed;
    } else if (!(await confirmDialog({ title: `${monthShortCN(month)}结清了？`, text: `${boatText(boat.name)}　RM ${showRM(x.total)}`, ok: '结清' }))) return;
    try {
      const ids = [], by = deviceLabel(), date = todayStr();
      if (cents) ids.push(await boats.addLedger(boatId, { month, kind: 'paid', cents, date, by }));
      if (next) ids.push(await boats.addLedger(boatId, { month: addMonths(month, 1), kind: 'advance', cents: next, date, note: `${monthShortCN(month)}多付的`, by }));
      await boats.setMonthSettled(boatId, month, true, { total: x.total, count: x.count });
      undoBar(`${monthShortCN(month)}结清了`, async () => {
        for (const id of ids) await boats.setLedgerDeleted(boatId, id, 1);
        await boats.setMonthSettled(boatId, month, false);
        did();
      });
      did();
    } catch (e) { showError(e); }
  };
  const unsettle = async () => {
    if (!(await confirmDialog({ title: '改回还没结清？', text: '付款记录还留着，不对的可以点一下删掉。', ok: '改回去' }))) return;
    await boats.setMonthSettled(boatId, month, false);
    did();
  };

  const send = () => sendPics(() => monthFiles(x, owedText(x), entryText));
  const more = () => menu('用别的方式发', [
    { label: 'PDF 文件（可以打印）', icon: 'receipt', run: () => sendPics(() => monthFiles(x, owedText(x), entryText, true)) },
    { label: '复制成文字', icon: 'pencil', run: () => copyText(monthText(x)) },
    { label: `每张单的图（${x.count} 张）`, icon: 'image', run: () => sendPics(() => slipFiles(x.list)) },
  ]);
  const tabs = h('div', { class: 'stack' });
  const paintTabs = () => {
    const fish = state.monTab === 'fish', tab = (k, label) => btn(label, () => { state.monTab = k; paintTabs(); }, state.monTab === k ? 'on' : '');
    fill(tabs, h('div', { class: 'seg' }, tab('receipts', `单据（${x.count}）`), tab('fish', `鱼（${x.fish.length} 种）`)),
      fish ? h('div', { class: 'card' }, x.fish.map((f) => h('div', { class: 'fish-sum' }, h('div', { class: 'grow' }, h('div', { class: 'fish-sum-name' }, f.name), h('div', { class: 'fish-sum-qty' }, `${formatQty(f.qtyMilli)} 公斤`)), h('div', { class: 'fish-sum-amt' }, showRM(f.cents)))))
        : lazyList(x.list, (r) => recordCard(r, { title: r.no || '没有单号', sub: `${formatQty(r.lines.reduce((s, l) => s + (l.qtyMilli || 0), 0))} 公斤` })));
  };
  if (x.count) paintTabs();
  const money = (label, cents, cls = '', onclick = null) => h(onclick ? 'button' : 'div', { ...(onclick ? { type: 'button', onclick } : {}), class: 'mon-line ' + cls }, h('span', { class: 'grow' }, label), h('b', null, cents));
  show(
    topBar(alone ? '月结' : boatLabel(boat), alone ? null : () => goBack('#/monthly')),
    h('div', { class: 'stack' },
      monthBar(month, move),
      h('div', { class: 'card mon-card' },
        money(h('span', null, '鱼钱', h('small', { class: 'mon-sub' }, h('span', null, `${x.count} 张单`), h('span', null, `${formatQty(x.qty)} 公斤`))), showRM(x.total)),
        x.ledger.map((e) => money(h('span', null, entryText(e), h('small', null, `　${formatDateCN(e.date)}`)), `− ${showRM(e.cents)}`, 'entry', ro ? null : () => dropEntry(e))),
        x.settled ? null : h('div', { class: 'mon-owed' }, h('span', null, x.owed < 0 ? '多付了' : '还欠'), h('div', { class: 'sum-big' }, h('small', null, 'RM '), showRM(Math.abs(x.owed)))),
        x.settled ? h('div', { class: 'settled-bar' }, icon('check'), h('span', { class: 'grow' }, `${formatDateCN(todayStr(new Date(x.settled)))}结清`), ro ? null : btn('改回去', unsettle, 'plain small-btn')) : null,
        x.changed ? h('div', { class: 'hint red stack' }, `结清以后单子又改过：那时候 RM ${showRM(x.was)}，现在 RM ${showRM(x.total)}。`, ro ? null : btn('重新算一次', async () => { await boats.setMonthSettled(boatId, month, false); did(); }, 'plain')) : null,
        ro || x.settled ? null : h('div', { class: 'row2' }, btn([icon('money'), '记一笔'], addEntry, 'plain'), x.total || x.paid ? btn([icon('check'), '结清'], settle, 'plain') : h('span'))),
      x.count ? tabs : h('p', { class: 'big-text' }, '这个月没有单。'),
      older.length ? [h('h2', { class: 'sec' }, '以前还没结清的'), h('div', { class: 'row-wrap' }, older.map((m) => btn(`${monthShortCN(m.month)}　${m.changed ? '改过' : showRM(m.owed)}`, () => move(m.month), 'plain')))] : null),
    x.count ? h('div', { class: 'bottom-bar send-row' }, btn([icon('send'), '发给船家'], send, 'primary big'), btn('更多', more, 'plain big')) : null);
}
