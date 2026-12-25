// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// batch.js —— 整批核对：拍好的单排在一页，要看的地方一处处问完，一次全部存
// 认好一张就先问一张，不用等全部认完；答过的马上记在清单里，关掉 App 也不会不见

import { h, fill, btn, icon, go, redraw, topBar, confirmDialog, menu, toast, undoBar, showError, fitBar } from './ui.js';
import { showRM, sumTotal, monthOf, formatDateCN, quotaBack } from './calc.js';
import * as db from './db.js';
import * as receipts from './receipts.js';
import * as ocr from './ocr.js';
import * as sync from './sync.js';
import { state, refreshSettings, deviceLabel, withReopen, photoUrl, showPhoto, lazyList, multiPick } from './common.js';
import { takePhotos, pickAlbum, onQueueChange, forHer, openQueued, knownBoat, boatAsk, boatPicked, draftFromQueue, autoSaving } from './photos.js';
import { slipDesk, nameTodos, unnamed, linkNames, autoDate, dayOf, askPanel, calm, dropSlip } from './slip.js';

const STATUS = { waiting: '排队等认字', working: '正在认字…', done: '认好了', failed: '认不出来' };

// 正在画着的那一页：排队有变化就自己更新，不整页重画，她正在看的那一题不会跳掉
let live = null;
export const batchChanged = () => (live ? live() : redraw());
let nudged = ''; // 催过哪几张去自动存：同一批只催一次

export async function pageBatch(show) {
  const half = await receipts.loadDraft();
  if (half?.photoId && !half.editingId && await ocr.parkDraft(half)) await receipts.clearDraft(); // 刚才打开来核对的那张，放回来一起看
  const slips = new Map(); // photoId → { d 草稿, others 同一艘船的别张, desk, todo 要问的（key：照什么算的，没变就不用重算）, ver 改过几次, n 还有几处, job 量格子 }
  const rows = new Map(), later = new Set(); // 清单每一行；她按了「等下再看」的
  let queue = [], strangers = new Map(), at = null, turn = 0, drawn = null, gaps = { key: '', nos: [] }, names = { key: '', list: [] }; // strangers：不认得的船名 → 哪几张；gaps：缺了哪些单号；names：没记过的鱼名
  const list = h('div'), top = h('div'), under = h('div', { class: 'stack slip-under' }), bar = h('div', { class: 'bottom-bar panel' });
  const mine = () => queue.map((q) => slips.get(q.photoId)).filter(Boolean);
  const photoOnes = () => mine().filter((s) => s.d.source === 'photo');

  // ── 清单 → 草稿 ──
  function put(q, d) {
    const s = { d, todo: [], key: null, ver: 0, n: 0 };
    s.others = () => { const all = photoOnes(), i = all.indexOf(s); return all.filter((x) => x !== s && x.d.boatId === d.boatId).map((x) => ({ ...dayOf(x.d), before: all.indexOf(x) < i })); };
    s.desk = slipDesk(d, { changed, drop: dropSlip, open: () => openQueued(q), others: s.others, ds: () => photoOnes().map((x) => x.d).filter((x) => x.boatId === d.boatId) });
    slips.set(q.photoId, s);
    return s;
  }
  async function load(build) {
    queue = await ocr.getQueue();
    const ids = new Set(queue.map((q) => q.photoId)), dirty = new Set();
    for (const id of slips.keys()) if (!ids.has(id)) slips.delete(id);
    strangers = new Map();
    for (const q of queue) {
      if (slips.has(q.photoId)) continue;
      if (q.draft?.source === 'photo' && q.raw && (await db.dbGet('boats', q.draft.boatId))?.deleted) q.draft = null; // 那艘船删掉了：重新认船，认不出就问她
      if (q.draft) { if (await linkNames(q.draft)) dirty.add(q.draft); put(q, q.draft); continue; }
      if (!build || !forHer(q) || q.bad) continue;
      const meta = ocr.slipMeta(q.raw), boat = await knownBoat(meta), key = meta.boat || q.photoId;
      if (!boat) { strangers.set(key, { text: meta.boat, qs: [...(strangers.get(key)?.qs || []), q] }); continue; }
      const d = await draftFromQueue(q, { boat });
      if (d.source !== 'photo') { q.bad = 1; await ocr.setQueueItem(q.photoId, { bad: 1 }); continue; } // 看不出每一行：跟认不出来的一样，请她手动
      put(q, d);
      dirty.add(d);
      if (dirty.size === 3) { more1 = true; break; } // 做好三张就先画出来给她看，剩下的接着做
    }
    for (const d of await guessDays()) dirty.add(d);
    if (dirty.size) await ocr.setQueueDrafts([...dirty]);
    if (!counted) { for (const s of slips.values()) s.key = null; names.key = null; } // 存好的单、鱼名可能也变了：全部重算
    counted = false;
  }
  // 日期还不一定的：别张来了、或她刚答了别张，说不定就推得出来。回传试过的那几张
  async function guessDays() {
    const out = photoOnes().filter((s) => (s.d.dateUnset || s.d.date2) && !s.d.ok?.date);
    for (const s of out) { await autoDate(s.d, s.others()); s.ver += 1; }
    return out.map((s) => s.d);
  }
  const changed = async (ds) => {
    for (const d of ds) d.touched = 1;
    for (const s of slips.values()) if (ds.includes(s.d)) s.ver += 1;
    const also = await guessDays();
    await paint(); // 先换下一题，再写进手机：清单很长时写一次要 0.1 秒
    await ocr.setQueueDrafts([...ds, ...also]);
  };

  // ── 要她看的 ──
  const failed = (q) => !slips.has(q.photoId) && (q.status === 'failed' || (q.status === 'done' && q.bad));
  async function findAll() {
    const out = [];
    for (const [key, { text, qs }] of strangers) {
      const { title, options } = await boatAsk(text);
      out.push({ key: 'boat|' + key, photoId: qs[0].photoId, level: 'red', title, text: qs.length > 1 ? `这样写的有 ${qs.length} 张，选一次就好。` : '', acts: options.map((o) => [o.label, async () => {
        const pick = await boatPicked(text, o.value);
        if (!pick) return;
        const ds = [];
        for (const q of qs) ds.push(await draftFromQueue(q, pick));
        await ocr.setQueueDrafts(ds.filter((d) => d.source === 'photo'));
        await refresh();
      }, o.mark ? 'primary' : 'plain']) });
    }
    for (const s of mine()) {
      const hand = s.d.source !== 'photo', key = hand || s.ver + JSON.stringify(s.others()); // 自己没改、别张的单号和日期也没变：上次算的还能用
      if (s.key !== key) s.todo = hand ? [{ key: 'hand|' + s.d.draftId, d: s.d, title: '手动输入到一半', text: `打了 ${s.d.lines.length} 行，还没存。`, acts: [['接着打', () => openQueued({ photoId: s.d.photoId }), 'primary']] }] : await s.desk.findTodo();
      s.key = key;
      s.n = s.todo.length + (!hand && s.d.lines.some(unnamed) ? 1 : 0); // 没记过的鱼名，最后一次一起问：几种都算一处
      for (const x of s.todo) out.push(x.where === 'no' ? x : { ...x, title: `${s.d.no} ${x.title}` });
    }
    const news = photoOnes().flatMap((s) => s.d.lines.filter(unnamed).map((l) => l.lineId + l.itemName)).join();
    if (names.key !== news) names = { key: news, list: await nameTodos(photoOnes().map((s) => s.d), changed) };
    out.push(...names.list);
    for (const q of queue) {
      if (failed(q)) out.push({ key: 'fail|' + q.photoId, photoId: q.photoId, level: 'red', title: '有一张认不出来', text: q.error || '可能太暗、太模糊，或没有拍到整张。', acts: [['对着照片输入', () => openQueued({ ...q, raw: null }), 'primary'], ['再认一次', () => again(q)], ['拿掉', () => remove([q])]] });
    }
    const seen = new Set(), all = out.filter((x) => !seen.has(x.key) && seen.add(x.key));
    if (all.every((x) => later.has(x.key))) later.clear(); // 全部都说等下再看：从头再来
    return all.sort((a, b) => later.has(a.key) - later.has(b.key));
  }

  // ── 画面 ──
  const again = async (q) => { slips.delete(q.photoId); await ocr.retryQueue(q.photoId); ocr.processQueue(onQueueChange, { force: true }); await refresh(); };
  const remove = async (qs) => {
    const ok = await confirmDialog({ title: qs.length > 1 ? `这 ${qs.length} 张照片不用开单？` : '这张照片不用开单？', text: '只是从这里拿掉，照片还留在手机里。', ok: '拿掉', danger: true });
    if (!ok) return false;
    const keep = qs.map((q) => ({ ...q, draft: slips.get(q.photoId)?.d || null }));
    await ocr.removeManyFromQueue(qs.map((q) => q.photoId));
    undoBar(`拿掉了 ${qs.length} 张`, async () => { await ocr.addManyToQueue(keep); redraw(); });
    await refresh();
    return true;
  };
  const more = async (q) => {
    const url = await photoUrl(q.photoId);
    return menu(STATUS[q.status] + (q.error ? `：${q.error}` : ''), [
      { label: '对着照片手动输入', icon: 'pencil', run: () => openQueued({ ...q, raw: null }) },
      url && { label: '看照片', icon: 'image', run: () => showPhoto(url) },
      q.status !== 'working' && { label: '再认一次', icon: 'camera', run: () => again(q) },
      { label: '拿掉，不用开单', icon: 'trash', danger: true, run: () => remove([q]) },
    ]);
  };
  const thumb = (q) => { const img = h('img', { class: 'q-thumb', alt: '', loading: 'lazy', decoding: 'async' }); photoUrl(q.photoId).then((u) => { if (u) img.src = u; }); return img; };
  // 清单一行：只换字，照片不重画
  function rowOf(q0) {
    const name = h('b'), sub = h('span'), tag = h('span'), get = () => queue.find((q) => q.photoId === q0.photoId) || q0;
    const tap = () => { const q = get(); return slips.has(q.photoId) || (q.status === 'done' && !q.bad) ? openQueued(q) : more(q); };
    const el = h('div', { class: 'q-row' }, h('button', { type: 'button', class: 'q-main', onclick: tap }, thumb(q0), h('div', { class: 'q-mid' }, name, h('div', { class: 'q-sub' }, sub, tag))),
      h('button', { type: 'button', class: 'q-more', 'aria-label': '更多', onclick: () => more(get()) }, icon('more')));
    const paintRow = (cur, many) => {
      const q = get(), s = slips.get(q.photoId), d = s?.d, bad = failed(q);
      const bits = (...a) => a.filter(Boolean).map((x) => h('span', { class: 'bit' }, x));
      fill(name, d ? bits(d.no || '没有单号', d.dateUnset ? '没写日期' : formatDateCN(d.date)) : bad ? STATUS.failed : STATUS[q.status]);
      fill(sub, d ? bits(many && d.boatName, `RM ${showRM(sumTotal(d.lines))}`) : bad ? q.error || '点这里手动输入，或再认一次' : null);
      tag.className = 'tag ' + (bad ? 'red' : !d ? '' : s.n ? 'yellow' : 'green');
      tag.textContent = bad ? '看一下' : !d || s.key == null ? '' : s.n ? `看 ${s.n} 处` : '没问题';
      tag.hidden = !tag.textContent;
      el.classList.toggle('cur', cur === q.photoId);
    };
    return { el, paintRow };
  }
  const row = (q) => { if (!rows.has(q.photoId)) rows.set(q.photoId, rowOf(q)); return rows.get(q.photoId); };
  function paintRows(cur) {
    const ids = queue.map((q) => q.photoId).join();
    if (ids !== drawn) { drawn = ids; fill(list, queue.length ? lazyList(queue, (q) => row(q).el) : h('p', { class: 'big-text' }, '没有等着核对的单。拍好的单会排在这里。')); }
    const many = new Set(mine().map((s) => s.d.boatId)).size > 1;
    for (const q of queue) row(q).paintRow(cur, many);
  }
  const camera = (main) => h('div', { class: 'row2' }, btn([icon('camera'), queue.length ? '继续拍' : '拍单子'], takePhotos, main ? 'primary' : 'plain'), btn([icon('image'), '从相册选'], pickAlbum, 'plain'));

  async function paint() {
    const my = ++turn, [todos, pause] = await Promise.all([findAll(), ocr.queuePause()]);
    const wait = queue.filter((q) => q.status === 'waiting' || q.status === 'working'), unseen = queue.filter((q) => q.status === 'done' && !forHer(q));
    const held = wait.length && wait.every((q) => q.after > Date.now()); // 剩下的都在等比较准的模型有空
    const x = todos.find((t) => t.key === at) || todos[0] || null, photoId = x?.photoId || x?.d?.photoId || null, url = await photoUrl(photoId);
    const ready = mine().filter((s) => !s.n && s.d.source === 'photo' && !receipts.validateDraft(s.d).length), sum = ready.reduce((n, s) => n + sumTotal(s.d.lines), 0);
    const nos = wait.length ? [] : photoOnes().map((s) => s.d), key = nos.map((d) => d.boatId + d.no).join();
    if (gaps.key !== key) {
      const miss = new Set();
      for (const d of nos) for (const no of await receipts.missingNosBefore(d.boatId, d.no, nos.filter((y) => y.boatId === d.boatId).map((y) => y.no))) miss.add(no);
      gaps = { key, nos: [...miss] };
    }
    if (my !== turn) return; // 她又答了一题：让后面那次画
    at = x?.key || null;

    const note = !wait.length ? null
      : !navigator.onLine ? '现在没有网络。照片都存好了，有网就会自己接着认。'
        : pause ? `今天免费的认字次数用完了，${quotaBack().text}会自己接着认。赶时间就点那张照片，手动输入。`
          : held ? `认字的电脑现在很忙，还有 ${wait.length} 张没认准。过一会儿会自己再认，可以先做别的。` : null;
    const force = () => { ocr.processQueue(onQueueChange, { force: true }); toast('再试一次…'); };
    const now = async () => { await ocr.useReads(); await refresh(); };
    fill(top, note ? h('div', { class: 'hint stack q-note' }, note, held && wait.some((q) => q.reads?.length) ? btn('不等了，先看', now, 'plain') : btn('再试一次', force, 'plain'))
      : wait.length || unseen.length ? h('div', { class: 'working' }, h('div', { class: 'spinner small' }), h('p', null, !wait.length ? '正在看哪几张可以自动存…' : `正在认字，还有 ${wait.length} 张…`)) : null);

    paintRows(photoId);

    const saveBtn = (label, cls) => btn(label, calm(ready.map((s) => s.d.draftId).join(), 'save')(() => save(ready)), cls + ' wrap'), busy = x || ready.length;
    fill(under, gaps.nos.length ? h('p', { class: 'small-note' }, `单号 ${gaps.nos.join('、')} 没有拍到，也没有记过。有漏的话记得补拍。`) : null,
      busy ? camera() : null, x && ready.length ? saveBtn(`没问题的 ${ready.length} 张先存`, 'plain') : null);
    if (x) askPanel(bar, x, { url, left: todos.length, skip: todos.length > 1 ? btn('等下再看', () => { later.add(x.key); at = null; paint(); }, 'p-skip') : null });
    else fill(bar, ready.length ? saveBtn([h('span', null, `${ready.length === queue.length ? '全部存' : '先存'} ${ready.length} 张`), h('span', null, `RM ${showRM(sum)}`)], 'primary big') : camera(true));
    fitBar();
    measure();
  }

  // ── 照片上的格子 ── 一张张在后面慢慢量：以后看单、发给船家时，金额直接写在照片上
  const grid = (s) => (s.job ||= ocr.measureGrid(s.d.photoId, s.d.gridAsk).catch(() => null).then((g) => { delete s.d.gridAsk; if (g) s.d.grid = g; }));
  let measuring = false;
  async function measure() {
    if (measuring) return;
    measuring = true;
    let some = false;
    for (let s; live === refresh && (s = photoOnes().find((y) => y.d.gridAsk));) { await grid(s); some = true; }
    if (some) await ocr.setQueueDrafts(photoOnes().map((s) => s.d)).catch((e) => console.error(e));
    measuring = false;
  }

  // ── 一次全部存 ──
  let saving = false;
  async function save(ss) {
    if (saving) return;
    saving = true;
    document.body.classList.add('saving');
    try {
      await autoSaving();
      for (const s of ss) if (s.d.gridAsk) await grid(s);
      const r = await withReopen((opt) => receipts.commitMany(ss.map((s) => ({ ...s.d, by: deviceLabel() })), opt));
      if (!r) return;
      await ocr.removeManyFromQueue(r.out.map((x) => x.photoId));
      await refreshSettings();
      sync.kick();
      state.recMonth = state.monMonth = r.out.map((x) => monthOf(x.date)).sort().at(-1); // 旧单存进以前的月份：看记录、月结就先翻到那个月
      state.just = [...new Set([...state.just, ...r.out.map((x) => x.id)])];
      toast(`存好了 ${r.out.length} 张　RM ${showRM(r.out.reduce((n, x) => n + x.totalCents, 0))}`);
      if ((await ocr.getQueue()).length) return await refresh();
      go(state.just.length > 1 ? '#/saved/just' : '#/receipt/' + state.just[0], { level: 1 });
    } catch (e) {
      showError(e);
      refresh();
    } finally {
      saving = false;
      document.body.classList.remove('saving');
    }
  }

  // ── 更新 ── 一次做一个；做到一半又有变化，做完再来一次
  let busy = false, more1 = false, counted = false; // counted：刚打开时已经全部算过，紧接着的那次更新不用再算
  async function refresh() {
    more1 = true;
    if (busy) return;
    busy = true;
    try {
      while (more1) {
        more1 = false;
        queue = await ocr.getQueue();
        if (queue.length > 1 && !state.settings?.autoSave) state.autoOpen = false;
        if (state.autoOpen && queue.length === 1 && forHer(queue[0])) { state.autoOpen = false; if (await openQueued(queue[0])) return; }
        if (state.autoOpen && !queue.length && (await db.getMeta('autoSaved'))?.length) { state.autoOpen = false; return go('#/saved/auto', { level: 1 }); } // 全部都自动存好了
        const key = queue.filter((q) => q.status === 'done' && !forHer(q)).map((q) => q.photoId).join();
        if (key && key !== nudged) { nudged = key; onQueueChange(); }
        await load(true);
        await paint();
      }
    } catch (e) { showError(e); } finally { busy = false; }
  }

  await load(false);
  const first = !live; // 从别页进来：先给她看清单，要问的算好了再出来（单很多时要一秒）；在这一页重画就等算好才换，下面那一块不会闪
  live = refresh;
  window.addEventListener('page-change', () => { if (live === refresh) live = null; }, { once: true });
  if (first) paintRows(); else await paint();
  show(
    topBar('等核对', () => go('#/home'), queue.length > 1 ? btn('多选', () => multiPick({
      title: '拿掉', unit: '张', items: queue, getId: (q) => q.photoId,
      renderItem: (q) => [thumb(q), h('span', { class: 'grow' }, slips.has(q.photoId) ? `单号 ${slips.get(q.photoId).d.no}` : STATUS[q.status])],
      actions: [{ label: (n) => `拿掉 ${n} 张`, icon: 'trash', cls: 'danger', run: remove }],
    }), 'plain small-btn') : null),
    top, list, under, bar);
  if (first) await paint();
  counted = true;
  if (live === refresh) await refresh();
}
