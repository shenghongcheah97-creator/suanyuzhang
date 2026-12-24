// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// pages.js —— 看记录、一张单、刚存好的、旧单价钱疑问、存了两次的、回收站、两部手机同时改的

import {
  h, btn, icon, fill, go, goBack, redraw, topBar, section, monthBar, confirmDialog, menu, toast, undoBar, showError, shareOrDownload, pageMem,
} from './ui.js';
import { todayStr, formatRM, showRM, formatQty, sumTotal, monthOf, formatDateCN, monthShortCN, formatDateTime } from './calc.js';
import * as db from './db.js';
import * as boats from './boats.js';
import * as receipts from './receipts.js';
import * as sync from './sync.js';
import { state, readOnly, deviceLabel, withReopen, photoUrl, showPhoto, lazyList, multiPick, recordCard, cardWith, boatLabel, slipView, slipPanel, sendPics } from './common.js';
import { editReceipt } from './slip.js';
import { undoAuto } from './photos.js';
import { slipFiles } from './pics.js';

const fmt = { date: formatDateCN, qty: formatQty, rm: showRM };

// 删单（一张或好几张）：结清的月份先问；下面给她撤销，撤销时结清记号也标回去
async function removeReceipts(list) {
  const ids = list.map((r) => r.id);
  const res = await withReopen((opt) => receipts.setDeletedMany(ids, 1, opt));
  if (!res) return false;
  const cur = await receipts.loadDraft();
  if (cur?.editingId && ids.includes(cur.editingId)) await receipts.clearDraft(); // 删掉的单不再接着改
  sync.kick();
  undoBar(list.length > 1 ? `删掉了 ${list.length} 张单` : '删掉了这张单', async () => {
    await receipts.setDeletedMany(ids, 0, { reopen: true });
    await res.relock();
    redraw();
  });
  return true;
}
const askRemove = (list) => confirmDialog({
  title: list.length > 1 ? `删除这 ${list.length} 张单？` : '删除这张单？',
  text: `${list.length > 1 ? '' : `${list[0].boatName}　单号 ${list[0].no || '（没填）'}　RM ${showRM(list[0].totalCents)}\n`}删掉的单在回收站留 ${receipts.TRASH_DAYS} 天，可以拿回来。`, ok: '删除', danger: true,
});
// 一次发好几张：每艘船分开发，不会把这艘的单发给那艘
function sendMany(list) {
  const byBoat = new Map();
  for (const r of list) byBoat.set(r.boatId, [...(byBoat.get(r.boatId) || []), r]);
  if (byBoat.size === 1) return sendPics(() => slipFiles(list));
  return menu('先发哪艘船的？', [...byBoat.values()].map((rs) => ({ label: `${rs[0].boatName}（${rs.length} 张）`, icon: 'boat', run: () => sendPics(() => slipFiles(rs)) })));
}

// ═════════ 看记录 ═════════
export async function pageRecords(show) {
  const [all, boatList, dups] = await Promise.all([receipts.listReceipts(), boats.boatsWithSlips(), receipts.listDupGroups()]);
  const dup = new Set(dups.map((g) => g.keep.id)), withSlips = new Set(all.map((r) => r.boatId));
  const list = boatList.filter((b) => withSlips.has(b.id));
  if (state.recBoat && !withSlips.has(state.recBoat)) state.recBoat = null;
  const mine = () => all.filter((r) => !state.recBoat || r.boatId === state.recBoat);
  const months = h('div'), body = h('div', { class: 'stack' }), chips = h('div', { class: 'filter-chips' });
  let shown = [];

  const paint = () => {
    const text = state.recText.trim(), rs = mine();
    shown = text ? rs.filter((r) => receipts.matchReceipt(r, text)) : rs.filter((r) => monthOf(r.date) === state.recMonth);
    fill(chips, [{ id: null, name: '全部船' }, ...list].map((b) => btn(b.id ? boatLabel(b) : b.name, () => { state.recBoat = b.id; delete pageMem().rows; paint(); }, 'fchip' + (state.recBoat === b.id ? ' on' : ''))));
    fill(months, text ? null : monthBar(state.recMonth, (v) => { state.recMonth = v; delete pageMem().rows; paint(); }));
    const near = !text && !shown.length ? rs.find((r) => monthOf(r.date) < state.recMonth) || rs[rs.length - 1] : null; // 这个月没有：指给她最近有单的那个月
    fill(body,
      h('div', { class: 'sum-line' }, h('span', null, text ? `找到 ${shown.length} 张` : `${shown.length} 张`), h('b', null, `RM ${showRM(shown.reduce((s, r) => s + r.totalCents, 0))}`)),
      shown.length ? lazyList(shown, (r) => recordCard(r, { dup: dup.has(r.id) }))
        : h('p', { class: 'big-text' }, text ? '没有找到。可以打单号、鱼名、船名、日期（12/24）或总数。' : all.length ? '这个月没有单。' : '还没有存过单。'),
      near ? btn(`看 ${monthShortCN(monthOf(near.date))}的单`, () => { state.recMonth = monthOf(near.date); paint(); }, 'plain') : null);
  };
  const search = h('input', { type: 'search', class: 'big-input search', placeholder: '单号、鱼名、日期', autocomplete: 'off', enterkeyhint: 'search' });
  search.value = state.recText;
  search.addEventListener('input', () => { state.recText = search.value; delete pageMem().rows; paint(); });
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') search.blur(); });
  const pick = () => multiPick({
    title: '多选', unit: '张', items: shown, getId: (r) => r.id,
    renderItem: (r) => [h('div', { class: 'grow' }, h('div', { class: 'rec-boat' }, r.boatName), h('div', { class: 'rec-sub' }, `${formatDateCN(r.date)}　单号 ${r.no || '（没填）'}`)), h('div', { class: 'rec-amt' }, showRM(r.totalCents))],
    actions: [
      { label: (n) => (n ? `发送 ${n} 张` : '发送'), icon: 'send', cls: 'primary', run: async (rs) => { await sendMany(rs); return false; } },
      readOnly() ? null : { label: (n) => (n ? `删除 ${n} 张` : '删除'), icon: 'trash', cls: 'danger', run: async (rs) => (await askRemove(rs)) && removeReceipts(rs) },
    ].filter(Boolean),
  });
  paint();
  show(
    topBar('看记录', null, all.length > 1 ? btn('多选', pick, 'plain small-btn') : null),
    h('div', { class: 'stack' }, search, list.length > 1 ? chips : null, months, body),
    h('div', { class: 'footer-actions' }, btn([icon('trash'), '回收站（删掉的单）'], () => go('#/trash'), 'link-btn')));
}

// ═════════ 一张单 ═════════
export async function pageReceipt(show, id) {
  const r = await receipts.getReceipt(id);
  if (!r) return go('#/records');
  const ro = readOnly(), url = await photoUrl(r.photoId), draft = await receipts.loadDraft();
  const group = r.deleted ? null : (await receipts.listDupGroups()).find((g) => g.others.some((x) => x.id === r.id));
  const keeper = r.deleted && r.dupOf ? await receipts.getReceipt(r.dupOf) : null;
  const clash = ro ? null : (await receipts.pendingReceiptConflicts()).find((c) => c.rowId === r.id);
  const doubt = ro || r.deleted ? [] : r.lines.filter(receipts.oldPriceDoubt);
  const half = draft?.editingId === r.id;
  const canEdit = !ro && !r.deleted;
  const askEdit = async () => { if (await confirmDialog({ title: '要改这张单吗？', ok: '修改', cancel: '不改' })) editReceipt(r); };
  const box = slipPanel(r, () => ({ copyId: r.id, onLocked: canEdit ? askEdit : null }), 'receipt', 'photo');
  await box.repaint();

  const saveImg = async () => shareOrDownload(await (await fetch(url)).blob(), `单据照片-${r.date}-${r.boatName}-单号${r.no || '无'}.jpg`);
  const del = async () => { if (await askRemove([r]) && await removeReceipts([r]).catch(showError)) goBack('#/records'); };
  const back = async () => {
    const res = await withReopen((opt) => receipts.setDeletedMany([r.id], 0, opt)).catch(showError);
    if (!res) return;
    sync.kick();
    toast('拿回来了');
    redraw();
  };
  const more = () => menu('这张单', [
    url && { label: '看原来的照片', icon: 'image', run: () => showPhoto(url) },
    url && { label: '把照片存到手机', icon: 'down', run: saveImg },
    canEdit && { label: '删除这张单', icon: 'trash', danger: true, run: del },
  ]);
  show(
    topBar(r.deleted ? '删掉的单' : '单据', () => goBack(r.deleted ? '#/trash' : '#/records'), url || canEdit ? btn('更多', more, 'plain small-btn') : null),
    h('div', { class: 'stack' },
      half ? h('div', { class: 'hint red stack' }, '这张单改到一半，还没有保存。', h('div', { class: 'row2' }, btn('接着改', () => go('#/confirm'), 'primary'), btn('不改了', async () => { await receipts.clearDraft(); redraw(); }, 'plain'))) : null,
      r.deleted ? h('div', { class: 'hint red' }, '这张单已经删掉，不算钱。') : null,
      keeper ? h('div', { class: 'hint stack' }, '这张跟另一张是同一张单（单号一样），只留了另一张。', btn('看留下的那张', () => go('#/receipt/' + keeper.id), 'plain')) : null,
      group ? h('div', { class: 'hint red stack' }, `单号 ${group.keep.no} 存了两张，多半是同一张单。这张现在先不算钱。`, btn('选留哪张', () => go('#/dups'), 'plain')) : null,
      clash ? h('div', { class: 'hint red stack' }, '两部手机同时改了这张单，另一份也留着。', btn('去看要哪一份', () => go('#/conflicts'), 'plain')) : null,
      doubt.length ? doubtBox(r, doubt) : null,
      box,
      r.writtenTotalCents != null && r.writtenTotalCents !== r.totalCents ? h('p', { class: 'small-note' }, `船家在单上写的总计是 ${showRM(r.writtenTotalCents)}。`) : null,
      historyBox(r)),
    h('div', { class: 'bottom-bar' }, r.deleted
      ? (ro ? null : btn('拿回来', back, 'primary big'))
      : h('div', { class: ro ? '' : 'send-row' },
        btn([icon('send'), '发给船家'], () => sendPics(() => slipFiles([r], box.mode())), 'primary big'),
        ro ? null : btn('修改', () => editReceipt(r), 'plain big'))));
}

// 修改记录：平常收起来，点开才看（最新的在上面）
function historyBox(r) {
  const versions = [...(r.history || []), receipts.snapshot(r)], rows = [];
  if (versions.length < 2) return r.savedBy ? h('p', { class: 'small-note' }, `${formatDateTime(r.createdAt || r.savedAt)}　${r.savedBy}存的${r.auto ? '（自动存）' : ''}`) : null;
  for (let i = versions.length - 1; i >= 1; i--) {
    const a = versions[i - 1], b = versions[i], changes = receipts.describeChange(a, b, fmt);
    rows.push(h('div', { class: 'hist-row stack' }, h('b', null, `${b.at ? formatDateTime(b.at) : ''}　${b.by || '（不知道是哪部手机）'}`), (changes.length ? changes : ['（看不出改了什么）']).map((t) => h('div', null, t))));
  }
  const first = versions[0];
  rows.push(h('div', { class: 'hist-row' }, `${first.at ? formatDateTime(first.at) : ''}　第一次存${first.by ? `（${first.by}）` : ''}：RM ${showRM(first.totalCents)}`));
  return h('details', { class: 'card fold' }, h('summary', null, `改过 ${versions.length - 1} 次，看改了什么`), h('div', { class: 'stack' }, rows));
}

// ═════════ 旧单的价钱疑问 ═════════
// 第 38 版以前，单上写的价钱会被上次的价盖过：列出来，照单上的改，或说现在的没错
function doubtBox(r, lines, { full = false } = {}) {
  const run = (useSlip) => async () => {
    const res = await withReopen((opt) => receipts.fixOldPrices(r.id, useSlip, { by: deviceLabel(), ...opt })).catch(showError);
    if (!res) return;
    sync.kick();
    toast(useSlip ? `改好了　RM ${showRM(res.out.totalCents)}` : '好，不再问');
    redraw();
  };
  return h('div', { class: full ? 'card stack' : 'hint stack' },
    full ? h('button', { type: 'button', class: 'plain-link', onclick: () => go('#/receipt/' + r.id) }, `${r.boatName}　${formatDateCN(r.date)}　单号 ${r.no || '（没填）'}`, icon('next')) : h('b', null, '单上写的单价，跟存的不一样：'),
    lines.map((l) => h('div', null, `${l.itemName}：单上写 ${formatRM(l.photoPriceCents)}，存的是 ${formatRM(l.priceCents)}`)),
    h('div', { class: 'row2' }, btn('用单上写的', run(true), 'primary'), btn('现在的没错', run(false), 'plain')));
}
export async function pageDoubts(show) {
  const list = await receipts.priceDoubts();
  show(topBar('旧单的单价', () => goBack()),
    h('p', { class: 'step' }, list.length ? '以前的版本，单上写的单价有时会被上次的价钱盖过。请看一下是哪个对。' : '都对好了。'),
    lazyList(list, (r) => doubtBox(r, r.lines.filter(receipts.oldPriceDoubt), { full: true })));
}

// ═════════ 刚存好的 / 自动存的 ═════════
export async function pageSaved(show, kind) {
  const auto = kind === 'auto', saved = auto ? (await db.getMeta('autoSaved')) || [] : [];
  const rows = (await Promise.all((auto ? saved.map((x) => x.id) : state.just).map((id) => receipts.getReceipt(id)))).filter((r) => r && !r.deleted);
  if (!rows.length) {
    if (auto) await db.delMeta('autoSaved');
    return go('#/home');
  }
  const byBoat = new Map();
  for (const r of rows) byBoat.set(r.boatId, [...(byBoat.get(r.boatId) || []), r]);
  const redo = (r) => async () => { await undoAuto([r.id]); toast('放回「等核对的单」了'); redraw(); };
  show(
    topBar(auto ? '自动存好的单' : '存好了', () => go('#/home')),
    h('div', { class: 'stack' },
      auto ? h('p', { class: 'step' }, '这些单每一格都清楚，价钱也跟上次一样，已经帮你存了。') : null,
      [...byBoat.values()].map((rs) => h('section', { class: 'stack boat-group' },
        h('div', { class: 'sum-line' }, h('span', null, `${rs[0].boatName}　${rs.length} 张`), h('b', null, `RM ${showRM(rs.reduce((s, r) => s + r.totalCents, 0))}`)),
        btn([icon('send'), rs.length > 1 ? `${rs.length} 张一次发给船家` : '发给船家'], () => sendPics(() => slipFiles(rs)), 'primary'),
        rs.map((r) => (auto ? cardWith(recordCard(r), btn('不对，自己核对', redo(r), 'plain')) : recordCard(r)))))),
    h('div', { class: 'bottom-bar' }, btn(auto ? '看过了，没问题' : '做完了', async () => { if (auto) await db.delMeta('autoSaved'); go('#/home'); }, auto ? 'primary big' : 'plain big')));
}

// ═════════ 存了两次的单：选留哪张 ═════════
// 两部手机各存了同一张单（离线时互相看不到），内容又不完全一样：现在只算一张的钱，请她对着纸单选
export async function pageDups(show) {
  const groups = await receipts.listDupGroups(), ro = readOnly();
  const keepIt = async (r, n) => {
    if (!(await confirmDialog({ title: '留这张？', text: `留 RM ${showRM(r.totalCents)} 这张，另外 ${n} 张放进回收站。`, ok: '留这张' }))) return;
    const res = await withReopen((opt) => receipts.keepDup(r.id, opt)).catch(showError);
    if (!res) return;
    sync.kick();
    toast('好了，只留这一张');
    redraw();
  };
  const card = (r, i, g) => {
    const diff = i ? receipts.describeChange(receipts.snapshot(g.keep), receipts.snapshot(r), fmt) : [];
    return h('div', { class: 'card stack' },
      h('div', { class: 'rec-top' }, h('b', null, i ? '这张现在不算钱' : '这张现在算钱'), h('span', { class: 'money' }, `RM ${showRM(r.totalCents)}`)),
      h('div', null, `${formatDateCN(r.date)}的单${r.savedAt ? `，${r.savedBy ? r.savedBy + ' ' : ''}${formatDateTime(r.savedAt)} 存的` : ''}${r.photoId ? '，有照片' : ''}`),
      r.lines.map((l) => h('div', null, `${l.itemName}　${formatQty(l.qtyMilli)} 公斤 × ${formatRM(l.priceCents)}`)),
      diff.length ? h('div', { class: 'hint' }, h('b', null, '跟上面那张不一样：'), diff.map((t) => h('div', null, t))) : null,
      h('div', { class: ro ? '' : 'row2' }, btn('看这张单', () => go('#/receipt/' + r.id), 'plain'), ro ? null : btn('留这张', () => keepIt(r, g.others.length), 'primary')));
  };
  show(
    topBar('存了两次的单', () => goBack()),
    h('p', { class: 'step' }, groups.length ? '同一个单号有两张，现在只算一张的钱。请对着纸单，留对的那张。' : '没有存了两次的单。'),
    h('div', { class: 'stack' }, groups.map((g) => section(`${g.keep.boatName}　单号 ${g.keep.no}`,
      [g.keep, ...g.others].map((r, i) => card(r, i, g)),
      ro ? null : btn('两张都是真的单：改单号', () => editReceipt(g.others[0]), 'plain')))));
}

// ═════════ 回收站 ═════════
export async function pageTrash(show) {
  const list = await receipts.listTrash(), ro = readOnly();
  const back = (r) => async () => {
    const res = await withReopen((opt) => receipts.setDeletedMany([r.id], 0, opt)).catch(showError);
    if (!res) return;
    sync.kick();
    toast('拿回来了');
    redraw();
  };
  show(
    topBar('回收站', () => goBack('#/records')),
    h('p', { class: 'step' }, list.length ? `${receipts.TRASH_DAYS} 天内删掉的单，可以拿回来。` : '回收站是空的。'),
    lazyList(list, (r) => cardWith(recordCard(r, { sub: r.dupOf ? '同一张单存了两次' : `单号 ${r.no || '（没填）'}　${formatDateCN(todayStr(new Date(r.updatedAt)))}删的` }), ro ? null : btn('拿回来', back(r), 'plain'))));
}

// ═════════ 两部手机同时改的 ═════════
// 先传上去的已经在用，另一份存在这里，让她看过再决定；没选的那份不删
// 单据：两边改的不是同一格（一部改数量、一部改单价）就可以「两边都要」，合成一份
export async function pageConflicts(show) {
  const list = await db.listConflicts();
  const describe = async (store, row) => {
    if (!row) return h('p', null, '（已经没有了）');
    if (store === 'receipts') return row.deleted ? h('p', { class: 'big-text' }, '（这份是删掉的）') : slipView(row);
    return h('p', { class: 'big-text' }, `${row.name ?? ''}${row.deleted ? '（已删除）' : ''}${row.active === 0 ? '（已停用）' : ''}`);
  };
  const changed = (base, row) => (base && row && !row.deleted ? receipts.describeChange(base, receipts.snapshot(row), fmt).filter((x) => !x.startsWith('总数')) : []); // 这一份比改之前改了什么
  const resolve = async (c, useLocal) => {
    await db.tx([...db.SYNC_STORES, 'conflicts'], 'readwrite', async (t) => {
      if (useLocal) {
        const cur = await db.get(t, c.store, c.rowId);
        const row = { ...c.local, serverSeq: cur?.serverSeq ?? null, serverUpdatedAt: cur?.serverUpdatedAt ?? null, localRevision: cur?.localRevision ?? 0 };
        if (c.store === 'photos') { row.data = cur?.data ?? null; row.cloudFileId = cur?.cloudFileId ?? null; }
        await db.putRow(t, c.store, row); // 当成新的修改，下次同步盖过去
      }
      await db.putRaw(t, 'conflicts', { ...c, resolved: 1, usedLocal: useLocal ? 1 : 0, resolvedAt: Date.now() });
    });
    if (useLocal) { await receipts.rebuildAllDerived(); sync.kick(); }
    toast('好了');
    redraw();
  };
  const merge = async (c) => {
    try {
      await receipts.applyMerge(c.id, deviceLabel());
      sync.kick();
      toast('两边改的都留下了');
      redraw();
    } catch (e) { showError(e); }
  };
  const cards = [];
  for (const c of list) {
    const cur = await db.dbGet(c.store, c.rowId);
    if (c.store !== 'receipts') {
      cards.push(section({ boats: '渔船', items: '鱼名', photos: '照片' }[c.store] || '',
        h('div', { class: 'hint' }, '现在在用的'), await describe(c.store, cur),
        h('div', { class: 'hint' }, '被盖掉的（另一部手机，或改之前的）'), await describe(c.store, c.local),
        h('div', { class: 'row2' }, btn('用现在的', () => resolve(c, false), 'primary'), btn('用被盖掉的', () => resolve(c, true), 'plain'))));
      continue;
    }
    const m = receipts.mergeEdits(cur, c.local), ok = !m.clash.length;
    const nameA = cur?.savedBy || '现在在用的', nameB = c.local?.savedBy || '另一部手机', same = nameA === nameB;
    const chA = changed(m.base, cur), chB = changed(m.base, c.local), r0 = cur || c.local;
    cards.push(section(`${r0.boatName}　单号 ${r0.no || '（没填）'}`,
      ok ? h('div', { class: 'hint stack' },
        h('b', null, '两部手机改的地方不一样，可以两边都要：'),
        chA.map((x) => h('div', null, `${same ? '' : nameA + '：'}${x}`)), chB.map((x) => h('div', null, `${same ? '' : nameB + '：'}${x}`)),
        h('div', null, `合起来总数 RM ${showRM(sumTotal(m.lines))}`))
        : h('div', { class: 'hint red stack' }, h('b', null, '两部手机改了同一个地方，请对着纸单选一份：'), m.clash.map((x) => h('div', null, x))),
      ok ? btn('两边改的都要', () => merge(c), 'primary big') : null,
      ok ? h('details', { class: 'fold' }, h('summary', null, '看合起来的样子'), await slipView({ ...cur, lines: m.lines, aside: m.aside, no: m.no, date: m.date })) : null,
      h('div', { class: 'hint' }, same ? '上面这份（现在在用的）' : `上面这份：${nameA}改的（现在在用的）`), !ok ? chA.map((x) => h('div', null, '改了：' + x)) : null, await describe('receipts', cur),
      h('div', { class: 'hint' }, same ? '下面这份（被盖掉的）' : `下面这份：${nameB}改的（被盖掉的）`), !ok ? chB.map((x) => h('div', null, '改了：' + x)) : null, await describe('receipts', c.local),
      h('div', { class: 'row2' }, btn('要上面的', () => resolve(c, false), ok ? 'plain' : 'primary'), btn('要下面的', () => resolve(c, true), 'plain'))));
  }
  show(topBar('两边都改了', () => goBack()),
    h('p', { class: 'step' }, cards.length ? '两部手机改了同一笔资料，两份都留着。请选要哪一份。' : '都看好了。'),
    h('div', { class: 'stack' }, cards));
}
