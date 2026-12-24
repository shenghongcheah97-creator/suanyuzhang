// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// boatpages.js —— 渔船、一艘船、一种鱼：改名、船号、颜色、停用、删除、合并、抄鱼名

import {
  h, btn, icon, fill, go, goBack, redraw, topBar, section, pageMem, confirmDialog, chooseDialog, menu, textPrompt, toast, undoBar, showError,
} from './ui.js';
import { formatRM, showRM, monthShortCN, formatDateCN } from './calc.js';
import * as db from './db.js';
import * as boats from './boats.js';
import * as prices from './prices.js';
import * as receipts from './receipts.js';
import * as ocr from './ocr.js';
import * as sync from './sync.js';
import { state, readOnly, lazyList, multiPick, listRow, listBox, boatLabel } from './common.js';
import { newBoat } from './photos.js';
import { addFish } from './slip.js';

const act = (run) => async () => { try { await run(); } catch (e) { showError(e); } };
const upDown = (i, n, move) => h('div', { class: 'updown' },
  h('button', { type: 'button', class: 'btn ud', 'aria-label': '往上', disabled: i === 0, onclick: () => move(-1) }, '▲'),
  h('button', { type: 'button', class: 'btn ud', 'aria-label': '往下', disabled: i === n - 1, onclick: () => move(1) }, '▼'));

// ═════════ 渔船 ═════════
export async function pageBoats(show) {
  const [list, gone, table] = await Promise.all([boats.listBoats(true), boats.listDeletedBoats(), receipts.monthTable()]);
  const owed = new Map(), mem = pageMem(), ro = readOnly();
  for (const x of table) if (!x.settled) owed.set(x.boat.id, (owed.get(x.boat.id) || 0) + x.owed);
  const add = act(async () => {
    const name = await textPrompt({ title: '新渔船叫什么名字？', placeholder: '例如：5000' });
    if (!name) return;
    const b = await newBoat(name);
    toast(`新增了「${b.name}」，鱼名也准备好了`);
    go('#/boat/' + b.id);
  });
  const pick = () => multiPick({
    title: '多选', unit: '艘', items: list, getId: (b) => b.id, renderItem: (b) => h('span', { class: 'grow mgr-title' }, boatLabel(b)),
    actions: [{ label: (n) => (n ? `删除 ${n} 艘` : '删除'), icon: 'trash', cls: 'danger', run: removeBoats }],
  });
  const subOf = (b) => [b.code && b.code !== b.name ? `船号 ${b.code}` : '', owed.get(b.id) > 0 ? `还欠 RM ${showRM(owed.get(b.id))}` : ''].filter(Boolean).map((t) => h('span', { class: 'nb' }, t));
  show(
    topBar('渔船', () => goBack('#/settings'), list.length > 1 && !ro ? btn(mem.sort ? '排好了' : '调顺序', () => { mem.sort = !mem.sort; redraw(); }, 'plain small-btn') : null),
    h('div', { class: 'stack' },
      list.length ? null : h('p', { class: 'big-text' }, '还没有渔船。'),
      list.map((b, i) => h('div', { class: 'mgr-row' },
        btn([icon('boat'), h('span', { class: 'grow mgr-info' }, h('span', { class: 'mgr-title' }, boatLabel(b)), h('span', { class: 'mgr-sub' }, subOf(b))), icon('next')], () => go('#/boat/' + b.id), 'mgr-name row'),
        mem.sort ? upDown(i, list.length, (dir) => act(async () => { await boats.moveBoat(b.id, dir); redraw(); })()) : null)),
      ro ? null : btn([icon('plus'), '新增渔船'], add, list.length ? 'plain' : 'primary'),
      list.length > 1 && !ro ? btn('一次删好几艘', pick, 'link-btn') : null,
      gone.length ? h('details', { class: 'card fold' }, h('summary', null, `删掉的船（${gone.length}）`), h('div', { class: 'stack' }, gone.map((b) => h('div', { class: 'q-row' }, h('span', { class: 'grow big-text' }, b.name),
        ro ? null : btn('拿回来', act(async () => { await boats.restoreBoat(b.id); sync.kick(); toast(`「${b.name}」拿回来了`); redraw(); }), 'plain small-btn'))))) : null));
}

// 删船：还有没结清的月份先讲清楚；旧单都留着，拿得回来
async function removeBoats(list) {
  const lines = [];
  let slips = 0;
  for (const b of list) {
    const info = await receipts.boatOpenMonths(b);
    slips += info.count;
    if (info.open.length) lines.push(`「${b.name}」${info.open.map((x) => monthShortCN(x.month)).join('、')}还没结清。`);
  }
  const ok = await confirmDialog({
    title: list.length > 1 ? `删除这 ${list.length} 艘船？` : `删除「${list[0].name}」？`,
    text: [...lines, slips ? `${slips} 张旧单都还在，看记录和月结照样看得到。` : '', '删错了，可以在「渔船和鱼名」最下面拿回来。'].filter(Boolean).join('\n'),
    ok: lines.length ? '还是要删除' : '删除', danger: true,
  });
  if (!ok) return false;
  const cur = await receipts.loadDraft();
  for (const b of list) {
    await boats.deleteBoat(b.id);
    if (cur?.boatId === b.id) await receipts.clearDraft();
  }
  sync.kick();
  undoBar(list.length > 1 ? `删掉了 ${list.length} 艘船` : `删掉了「${list[0].name}」`, async () => { for (const b of list) await boats.restoreBoat(b.id); redraw(); });
  return true;
}

// 纸单颜色：可以跟照片自动，也可以自己选
const SLIP_PRESETS = [
  ['浅蓝表头、黑线', { headerBg: '#dbe9f7', headerText: '#24589a', line: '#2b2b2b' }],
  ['浅蓝表头、蓝线', { headerBg: '#dbe9f7', headerText: '#24589a', line: '#2f62a8' }],
  ['粉红表头、红线', { headerBg: '#fbe3e1', headerText: '#a3241c', line: '#b8312a' }],
  ['浅绿表头、绿线', { headerBg: '#e1f1e3', headerText: '#1f6b34', line: '#2d7a42' }],
  ['全部黑白', { headerBg: '#eeeeee', headerText: '#1a1a1a', line: '#1a1a1a' }],
];

// ═════════ 一艘船 ═════════
export async function pageBoat(show, id) {
  const b = await boats.getBoat(id);
  if (!b || b.deleted) return go('#/boats', { replace: true });
  const [items, priceMap, trade, all] = await Promise.all([boats.listItems(id, { includeInactive: true }), prices.currentPricesForBoat(id), receipts.boatOpenMonths(b), boats.listBoats(true)]);
  const ro = readOnly(), mem = pageMem(), others = all.filter((x) => x.id !== id);
  const change = (run) => (ro ? null : act(async () => { if (await run() !== false) { sync.kick(); redraw(); } }));

  const rename = change(async () => {
    const name = await textPrompt({ title: '船名', value: b.name });
    if (!name || name === b.name) return false;
    await boats.renameBoat(id, name);
    toast('改好了');
  });
  const setCode = change(async () => {
    const v = await textPrompt({ title: '单上写的船号', value: b.code || '', placeholder: '例如 5000', maxLength: 20, hint: '拍照时靠它认出是这艘船。空着就是不用。' });
    if (v === null) return false;
    await boats.setBoatCode(id, v);
    toast('改好了');
  });
  const setColor = change(async () => {
    const v = await chooseDialog({ title: '纸单的颜色', options: [{ label: '跟照片一样（自动）', value: 'auto', mark: b.slipStyle?.auto !== 0, cls: 'row' }, ...SLIP_PRESETS.map(([label], i) => ({ label, value: String(i), cls: 'row' }))] });
    if (v === null) return false;
    await boats.setSlipStyle(id, v === 'auto' ? null : { ...SLIP_PRESETS[Number(v)][1], auto: 0 });
  });
  const toggle = change(async () => {
    if (!b.active) { await boats.setBoatActive(id, 1); return toast('可以用了'); }
    const lines = ['停用后开单不会出现这艘船，旧单都还在。'];
    if (trade.open.length) lines.push(`${trade.open.map((x) => monthShortCN(x.month)).join('、')}还没结清，最好先跟船家算清楚。`);
    if (!(await confirmDialog({ title: `停用「${b.name}」？`, text: lines.join('\n'), ok: '停用', danger: true }))) return false;
    await boats.setBoatActive(id, 0);
    undoBar(`停用了「${b.name}」`, async () => { await boats.setBoatActive(id, 1); redraw(); });
  });
  const remove = act(async () => { if (await removeBoats([b])) goBack('#/boats'); });
  // 同一艘船开了两次：单子、鱼名、付款全部搬到另一艘
  const merge = act(async () => {
    const v = await chooseDialog({ title: `「${b.name}」其实是哪一艘？`, options: others.map((x) => ({ label: boatLabel(x), value: x.id })) });
    const to = others.find((x) => x.id === v);
    if (!to || !(await confirmDialog({ title: `把「${b.name}」并进「${to.name}」？`, text: `${trade.count} 张单、鱼名和付款记录都搬到「${to.name}」，「${b.name}」就不见了。\n这一步不能撤销。`, ok: '合起来', danger: true }))) return;
    await db.maybeAutoBackup(true); // 先留一份备份
    const n = await boats.mergeBoats(id, to.id), d = await receipts.loadDraft();
    if (d?.boatId === id) { await ocr.moveDraft(d, await boats.getBoat(to.id)); await receipts.saveDraft(d); }
    await receipts.resolveDups();
    sync.kick();
    toast(`${n} 张单搬到「${to.name}」了`);
    go('#/boat/' + to.id, { replace: true });
  });
  const more = () => menu(b.name, [
    { label: b.active ? '停用这艘船' : '重新启用', icon: 'boat', run: toggle },
    others.length ? { label: '跟另一艘是同一艘船，合起来', icon: 'share', run: merge } : null,
    { label: '删除这艘船', icon: 'trash', danger: true, run: remove },
  ]);

  const addItem = act(async () => {
    const name = await textPrompt({ title: '新鱼名叫什么？' });
    if (name && await addFish(id, name)) { sync.kick(); redraw(); }
  });
  const copyFrom = act(async () => {
    const v = others.length === 1 ? others[0].id : await chooseDialog({ title: '抄哪艘船的鱼名？', options: others.map((x) => ({ label: boatLabel(x), value: x.id })) });
    if (!v) return;
    const from = others.find((x) => x.id === v), n = await boats.copyItems(v, id);
    toast(n ? `从「${from.name}」抄了 ${n} 个鱼名` : `「${from.name}」的鱼名这里都有了`);
    if (n) { sync.kick(); redraw(); }
  });
  const pick = () => multiPick({
    title: '多选', unit: '个', items, getId: (i) => i.id, renderItem: (i) => h('span', { class: 'grow mgr-title' }, i.name),
    actions: [{ label: (n) => (n ? `删除 ${n} 个` : '删除'), icon: 'trash', cls: 'danger', run: async (list) => {
      if (!(await confirmDialog({ title: `删除这 ${list.length} 个鱼名？`, text: '开单时不会再出现，以前的单不受影响。', ok: '删除', danger: true }))) return false;
      for (const i of list) await boats.deleteItem(i.id);
      sync.kick();
      undoBar(`删掉了 ${list.length} 个鱼名`, async () => { for (const i of list) await boats.restoreItem(i.id); redraw(); });
      return true;
    } }],
  });
  const st = b.slipStyle || ocr.DEFAULT_SLIP_STYLE;
  const swatch = h('span', { class: 'lr-swatch', style: `background:${st.headerBg};color:${st.headerText};border-color:${st.line}` }, '摘要');
  const box = h('div', { class: 'stack' });
  const paint = (q = '') => {
    const list = q ? items.filter((i) => i.name.includes(q) || i.aliases.some((a) => a.text.includes(q))) : items;
    fill(box, list.length ? lazyList(list, (it) => {
      const pr = priceMap.get(it.id), i = items.indexOf(it);
      return h('div', { class: 'mgr-row' },
        btn([h('span', { class: 'grow mgr-title' }, it.name), it.active ? null : h('span', { class: 'tag red' }, '停用'), h('span', { class: 'mgr-sub' }, pr ? `RM ${formatRM(pr.priceCents)}` : '还没有价钱'), icon('next')], () => go('#/item/' + it.id), 'mgr-name row slim'),
        mem.sort ? upDown(i, items.length, (dir) => act(async () => { await boats.moveItem(id, it.id, dir); redraw(); })()) : null);
    }) : h('p', { class: 'big-text' }, q ? '没有叫这个名字的鱼。' : '还没有鱼名。'));
  };
  paint();
  show(
    topBar(b.name, () => goBack('#/boats'), ro ? null : btn('更多', more, 'plain small-btn')),
    h('div', { class: 'stack' },
      b.active ? null : h('div', { class: 'hint red' }, '这艘船已经停用。'),
      listBox(
        listRow('船名', b.name, rename),
        listRow('单上写的船号', b.code || '还没有', setCode),
        listRow('纸单颜色', swatch, setColor),
        listRow('最后一张单', trade.last ? formatDateCN(trade.last) : '还没有', trade.last ? () => { state.recBoat = id; state.recMonth = trade.last.slice(0, 7); go('#/records', { level: 1 }); } : null),
        trade.last ? listRow('月结', trade.open.length ? `${trade.open.length} 个月没结清` : '都结清了', () => go(`#/month/${id}/${(trade.open[0] || { month: trade.last.slice(0, 7) }).month}`)) : null),
      h('div', { class: 'sec-row' }, h('h2', { class: 'sec' }, `鱼名（${items.length}）`), items.length > 1 && !ro ? btn(mem.sort ? '排好了' : '调顺序', () => { mem.sort = !mem.sort; redraw(); }, 'plain small-btn') : null),
      ro ? null : h('div', { class: others.length ? 'row2' : '' }, btn([icon('plus'), '加鱼名'], addItem, 'plain'), others.length ? btn('从别的船抄', copyFrom, 'plain') : null),
      items.length > 12 ? h('input', { type: 'search', class: 'big-input search', placeholder: '找鱼名', autocomplete: 'off', oninput: (e) => paint(e.target.value.trim()) }) : null,
      box,
      items.length > 1 && !ro ? btn('一次删好几个鱼名', pick, 'link-btn') : null));
}

// ═════════ 一种鱼 ═════════
export async function pageItem(show, id) {
  const it = await boats.getItem(id);
  if (!it || it.deleted) return go('#/boats', { replace: true });
  const [boat, history] = await Promise.all([boats.getBoat(it.boatId), prices.getPriceHistory(it.boatId, it.id)]);
  const ro = readOnly();
  const change = (run) => (ro ? null : act(async () => { if (await run() !== false) { sync.kick(); redraw(); } }));
  const rename = change(async () => {
    const name = await textPrompt({ title: '鱼名', value: it.name });
    if (!name || name === it.name) return false;
    await boats.renameItem(id, name);
    toast('改好了');
  });
  const toggle = change(async () => {
    if (!it.active) { await boats.setItemActive(id, 1); return toast('可以用了'); }
    if (!(await confirmDialog({ title: `停用「${it.name}」？`, text: '开单时不会出现，旧单都还在。', ok: '停用', danger: true }))) return false;
    await boats.setItemActive(id, 0);
    undoBar(`停用了「${it.name}」`, async () => { await boats.setItemActive(id, 1); redraw(); });
  });
  const remove = act(async () => {
    if (!(await confirmDialog({ title: `删除「${it.name}」？`, text: '开单时不会再出现，以前的单不受影响。', ok: '删除', danger: true }))) return;
    await boats.deleteItem(id);
    sync.kick();
    undoBar(`删掉了「${it.name}」`, async () => { await boats.restoreItem(id); redraw(); });
    goBack('#/boat/' + it.boatId);
  });
  // 同一种鱼开了两个名字：旧单、价钱都并到另一个
  const merge = act(async () => {
    const all = (await boats.listItems(it.boatId, { byUsage: true })).filter((x) => x.id !== id), share = (x) => [...it.name].filter((c) => x.name.includes(c)).length;
    const v = await chooseDialog({ title: `「${it.name}」跟哪个是同一种？`, options: all.sort((a, b) => share(b) - share(a)).map((x) => ({ label: x.name, value: x.id })) });
    const to = all.find((x) => x.id === v);
    if (!to || !(await confirmDialog({ title: `「${it.name}」并进「${to.name}」？`, text: `以前的单也一起改成「${to.name}」，金额不变。以后单上写「${it.name}」也认得。`, ok: '合起来' }))) return;
    const u = await boats.mergeItems(id, to.id);
    sync.kick();
    go('#/item/' + to.id, { replace: true });
    undoBar(`并进「${to.name}」了`, async () => { await boats.undoMergeItems(u); go('#/item/' + id, { replace: true }); });
  });
  const more = () => menu(it.name, [
    { label: '跟别的鱼名是同一种，合起来', icon: 'share', run: merge },
    { label: it.active ? '停用' : '重新启用', icon: 'x', run: toggle },
    { label: '删除这个鱼名', icon: 'trash', danger: true, run: remove },
  ]);
  const delAlias = (a) => change(async () => {
    if (!(await confirmDialog({ title: `删掉写法「${a.text}」？`, ok: '删掉', danger: true }))) return false;
    const old = await boats.removeAlias(id, a.text);
    if (old) undoBar(`删掉了「${a.text}」`, async () => { await boats.restoreAlias(id, old); redraw(); });
  });
  const addAlias = change(async () => {
    const text = await textPrompt({ title: `「${it.name}」还会写成什么？` });
    if (!text) return false;
    await boats.addAlias(id, text);
  });
  show(
    topBar(it.name, () => goBack('#/boat/' + it.boatId), ro ? null : btn('更多', more, 'plain small-btn')),
    h('div', { class: 'stack' },
      it.active ? null : h('div', { class: 'hint red' }, '这个鱼名已经停用。'),
      listBox(listRow('鱼名', it.name, rename), listRow('渔船', boat?.name ?? '')),
      section('单上的其他写法', h('p', { class: 'small-note' }, '单上写成这些字，也认得是这种鱼。'),
        it.aliases.map((a) => h('div', { class: 'alias' }, h('span', { class: 'text' }, a.text), a.auto ? h('span', { class: 'tag' }, '自动记的') : null,
          ro ? null : h('button', { type: 'button', class: 'line-del', 'aria-label': `删掉「${a.text}」`, onclick: delAlias(a) }, icon('x')))),
        ro ? null : btn([icon('plus'), '加一个写法'], addAlias, 'plain')),
      section('以前的价钱', history.length ? lazyList(history, (r) => h('div', { class: 'hist' }, h('b', null, `RM ${formatRM(r.priceCents)}`),
        h('span', null, r.from === r.to ? formatDateCN(r.from) : `${formatDateCN(r.from)} ～ ${formatDateCN(r.to)}`)), { step: 12 }) : h('p', { class: 'small-note' }, '还没有。开单时填了单价就会记下来。'))));
}
