// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// photos.js —— 拍单子：连续拍、从相册选、排队认字、认好了打开来核对；没有疑问的单可以自动存
// 照片一拍好就先存进手机，再排队认字：没网、认不出来、App 被关掉，照片都不会不见

import {
  h, btn, icon, go, topBar, openLayer, confirmDialog, alertDialog, chooseDialog, textPrompt, menu, toast, undoBar, showError, redraw, pickFile, pickFiles,
} from './ui.js';
import { todayStr, addDays, formatDateCN, quotaBack } from './calc.js';
import * as db from './db.js';
import * as boats from './boats.js';
import * as receipts from './receipts.js';
import * as ocr from './ocr.js';
import * as sync from './sync.js';
import { state, busyNow, refreshIdle, deviceLabel, photoUrl, showPhoto, lazyList, multiPick } from './common.js';
import { draftPage, autoDateByNo } from './slip.js';

// ═════════ 拍、选 ═════════
// 新一批照片：认好第一张就自己打开，核对完一张接着下一张
function startBatch() {
  state.run = 0;
  state.just = [];
  state.autoOpen = true;
  go('#/batch');
}
export async function takePhotos() {
  if (!ocr.isAvailable()) return alertDialog('拍照认字还没设定好，请先用「手动输入」。');
  await burstCamera(async () => { const f = await pickFile('image/*', 'environment'); if (f) addPhotos([f]); });
}
export async function pickAlbum() {
  if (!ocr.isAvailable()) return alertDialog('拍照认字还没设定好，请先用「手动输入」。');
  addPhotos(await pickFiles('image/*'));
}
// 一张张存，哪张坏了就跳过，别张照样存；最后说清楚有几张没存到
export async function addPhotos(files) {
  if (!files.length) return;
  const note = h('p', { class: 'big-text' });
  const close = openLayer([h('div', { class: 'spinner' }), note], { keep: true });
  let bad = 0;
  for (let i = 0; i < files.length; i++) {
    note.textContent = files.length > 1 ? `正在存照片… ${i + 1} / ${files.length}` : '正在存照片…';
    try { await ocr.addToQueue(await ocr.savePhoto(await ocr.compressImage(files[i]))); } catch (e) { console.error(e); bad += 1; }
  }
  close();
  ocr.processQueue(onQueueChange);
  if (bad) await alertDialog(bad === files.length ? '照片打不开，没有存到。请重新拍，或选别的照片。' : `有 ${bad} 张照片打不开，没有存到；其他 ${files.length - bad} 张存好了。`);
  if (bad < files.length) startBatch(); else redraw();
}

// ───────── 连续拍 ─────────
// App 里自己开相机：按一下拍一张，马上存进清单、开始认，不用每张都回到 App 再按「拍照」
// 手机不给开相机（太旧 / 不允许）→ fallback() 用原来的一次拍一张
async function burstCamera(fallback) {
  if (!navigator.mediaDevices?.getUserMedia) return fallback();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1920 } } });
  } catch (e) {
    if (e?.name === 'NotAllowedError') await alertDialog('相机没有打开。要连续拍，请允许算鱼账用相机。现在先用一次拍一张。');
    return fallback();
  }
  const track = stream.getVideoTracks()[0];
  const video = h('video', { class: 'cam-video', autoplay: true, muted: true, playsinline: true });
  video.srcObject = stream;
  video.play().catch(() => {});
  let count = 0;
  let saving = Promise.resolve();
  const countEl = h('div', { class: 'cam-count' }, '一张张拍，拍完按「拍好了」');
  const thumb = h('img', { class: 'cam-thumb', alt: '' });
  const flash = h('div', { class: 'cam-flash' });
  const shoot = () => {
    if (!video.videoWidth) return;
    const shot = ocr.compressImage(video); // 先把这一刻的画面画下来，存的时候可以继续拍
    navigator.vibrate?.(40);
    flash.classList.remove('go'); void flash.offsetWidth; flash.classList.add('go');
    count += 1;
    countEl.textContent = `已经拍了 ${count} 张`;
    saving = saving.then(async () => {
      try {
        const img = await shot;
        await ocr.addToQueue(await ocr.savePhoto(img));
        if (thumb.src) URL.revokeObjectURL(thumb.src);
        thumb.src = URL.createObjectURL(img.blob);
        ocr.processQueue(onQueueChange);
      } catch (e) {
        count -= 1;
        countEl.textContent = `这张没存好，请再拍一次（已经拍了 ${count} 张）`;
      }
    });
  };
  let torchOn = false;
  const torch = track.getCapabilities?.().torch
    ? btn([icon('sun'), '开灯'], async () => {
      torchOn = !torchOn;
      await track.applyConstraints({ advanced: [{ torch: torchOn }] }).catch(() => {});
      torch.lastChild.textContent = torchOn ? '关灯' : '开灯';
      torch.classList.toggle('on', torchOn);
    }, 'cam-torch')
    : null;
  // 按「拍好了」或手机的返回键都一样：拍了的都算数，去核对
  const close = openLayer([h('div', { class: 'cam' },
    video,
    h('div', { class: 'cam-frame' }),
    flash,
    h('div', { class: 'cam-top' }, countEl, torch, h('div', { class: 'cam-hint' }, '单放平、光线够，整张放进框里，按白色圆按钮')),
    h('div', { class: 'cam-bottom' },
      thumb,
      h('button', { type: 'button', class: 'cam-shutter', 'aria-label': '拍这张', onclick: shoot }),
      btn('拍好了', () => close(), 'primary cam-done')))],
  { full: true, keep: true, onClose: async () => {
    stream.getTracks().forEach((t) => t.stop());
    await saving;
    if (thumb.src) URL.revokeObjectURL(thumb.src);
    if (count) startBatch(); else redraw();
  } });
}

// ═════════ 排队的有变化 ═════════
// 每认好一张就叫一次：可以自动存的先存；在清单页等着的就自己打开第一张；其他时候只更新画面
let autoRun = Promise.resolve();
export async function onQueueChange() {
  if (state.settings?.autoSave) {
    autoRun = autoRun.then(autoSaveAll).catch((e) => console.error(e));
    await autoRun;
  }
  if (state.autoOpen && location.hash === '#/batch' && !busyNow()) return openFirst();
  refreshIdle('#/home', '#/batch');
}
// 要她看的：认好了，而且试过了不能自动存（没开自动存，就是认好的全部）
const forHer = (q) => q.status === 'done' && !!(!state.settings?.autoSave || q.noAuto || q.draft);
// 清单里第一张要她看的；没有就继续等。全部都自动存好了，就给她看存了哪几张
async function openFirst() {
  const queue = await ocr.getQueue(), next = queue.find(forHer);
  if (!next && (queue.length || !(await db.getMeta('autoSaved'))?.length)) return redraw();
  state.autoOpen = false;
  return next ? openQueued(next) : go('#/saved/auto', { level: 1 });
}

// ═════════ 这张单是哪艘船的 ═════════
// 新开一艘船：鱼名先照抄常用的那艘，不用一个个打
export async function newBoat(name, code = '') {
  const b = await boats.addBoat(name);
  if (code) await boats.setBoatCode(b.id, code);
  const others = (await boats.listBoats(true)).filter((x) => x.id !== b.id);
  const from = others.find((x) => x.id === state.settings?.lastBoatId) || others[0];
  if (!from || !(await boats.copyItems(from.id, b.id))) await boats.ensureItems(b.id, boats.SEED_ITEMS);
  return boats.getBoat(b.id);
}

const NEW = '\u0000new';
// 单上写的船号认得就直接用，只有一艘船也不用问；其他才问她。回传 { boat, taught, made }，她按取消就是 null
//   taught = 刚刚教它「5000 就是渔船 A」；made = 刚刚新开的船：等一下她说选错了，要收得回来
async function boatForSlip(text) {
  const all = await boats.listBoats(true), list = all.filter((b) => b.active);
  const hit = text ? boats.findBoatByText(all, text) : null; // 停用的船也认：船不卖了，旧单还是会拿来
  if (hit) return { boat: hit };
  if (list.length === 1 && !text) return { boat: list[0] };
  if (list.length === 1 && await boats.isUnusedDemo(list[0])) { // 第一次用：手机里只有还没用过的示范船，那艘就是它
    const boat = await boats.claimDemo(list[0].id, text);
    toast(`单上写「${text}」，船名就叫 ${boat.name}`);
    return { boat };
  }
  const last = state.settings?.lastBoatId;
  const gone = text ? (await boats.listDeletedBoats()).find((b) => boats.boatMatchesText(b, text)) : null;
  const row = (label, value, mark = false) => ({ label, value, mark, cls: 'row' });
  const options = text ? [
    gone ? row(`拿回删掉的船「${gone.name}」`, gone.id, true) : row(`新的船「${text}」`, NEW, true),
    ...list.filter((b) => !b.code).map((b) => row(`「${text}」就是 ${b.name}`, b.id)),
    ...list.filter((b) => b.code).map((b) => row(`${b.name}（船号 ${b.code}）`, b.id)),
  ] : [...list.map((b) => row(b.name, b.id, b.id === last)), row('＋ 新的船', NEW)];
  const id = await chooseDialog({ title: text ? `单上写「${text}」，是哪艘船？` : '单上没写船名，是哪艘船？', options });
  if (!id) return null;
  if (id === NEW) {
    const name = text || await textPrompt({ title: '船叫什么名字？', placeholder: '例如：5000' });
    if (!name) return null;
    const boat = await newBoat(name, text || '');
    toast(`新的船「${boat.name}」开好了`);
    return { boat, made: boat.id };
  }
  if (id === gone?.id) { await boats.restoreBoat(id); await boats.setBoatActive(id, 1); return { boat: await boats.getBoat(id) }; }
  const boat = list.find((b) => b.id === id);
  if (text && !boat.code) { // 记住：下次单上写这个就直接认出这艘船。已经有船号的船不动它，免得教错
    await boats.setBoatCode(id, text);
    toast(`记住了：单上写「${text}」就是 ${boat.name}`);
    return { boat: await boats.getBoat(id), taught: id };
  }
  return { boat };
}

// ═════════ 认好的照片 → 草稿 ═════════
async function draftFromQueue(q, boat) {
  const meta = q.raw ? ocr.slipMeta(q.raw) : {};
  try {
    const d = await ocr.toDraft(boat, q.photoId, ocr.validateOcr(q.raw, await boats.listItems(boat.id)), meta);
    d.boatOnSlip = meta.boat || null;
    d.gridAsk = ocr.gridAsk(d, q.raw); // 照片上的格子等画面出来了再量，不用她等
    d.clean = isClean(d);
    return d;
  } catch { // 没认出来、或认出来的东西不能用：对着照片手动输入
    const d = await receipts.newDraft(boat, 'manual', q.photoId);
    if (meta.date) d.date = meta.date;
    else { d.dateUnset = true; d.shotDate = await ocr.photoShotDate(q.photoId); }
    if (meta.no) d.no = meta.no;
    return d;
  }
}
// 每一格都清楚：没有小计、没有要看的地方，连「价钱跟上次不同」「第一次的价钱」都没有
function isClean(d) {
  const sure = receipts.totalProven(d);
  return !d.dateUnset && !!d.dateFromPhoto && !!d.noFromPhoto && d.lines.length > 0 && (d.writtenTotalCents == null || sure)
    && d.lines.every((l) => !l.aside && !receipts.lineIssues(l, sure).length);
}

// 「正在做的单」只有一个位置，要做别张之前先空出来：
// 照片还在清单里的，放回清单那一张上面（下次打开接着做）；手动的、改到一半的旧单先问她
export async function freeDraftSlot() {
  const old = await receipts.loadDraft();
  if (!old) return true;
  if (!old.editingId && ((!old.lines.length && !old.photoId) || await ocr.parkDraft(old))) { await receipts.clearDraft(); return true; }
  if (old.editingId && !(await editTouched(old))) { await receipts.clearDraft(); return true; }
  const v = await chooseDialog({
    title: old.editingId ? `${old.boatName} 单号 ${old.no || '（没填）'} 改到一半，还没存` : `还有一张没做完的单（${old.boatName}，${old.lines.length} 行）`,
    options: [{ label: '先做完那张', value: 'go', mark: true }, { label: old.editingId ? '那张不改了' : '那张不要了', value: 'drop' }],
  });
  if (v === 'go') go(draftPage(old));
  if (v !== 'drop') return false;
  await receipts.clearDraft();
  return true;
}
// 改旧单：真的有改到东西吗
export async function editTouched(d) {
  const orig = await receipts.getReceipt(d.editingId);
  const key = (r, lines) => JSON.stringify([r.date, r.no, r.boatId, lines.map((l) => [l.itemId, l.qtyMilli, l.priceCents, l.aside ? 1 : 0]).sort()]);
  return !!orig && key(orig, [...orig.lines, ...(orig.aside || [])]) !== key(d, d.lines);
}

// 打开清单里的一张来核对；replace = 核对完一张接着下一张（返回时不用一张张退）
let opening = null; // 正在打开哪一张：连按两下只开一次，自动存也不碰它
export async function openQueued(q0, { replace = false } = {}) { // 真的打开了才回传 true
  if (opening) return false;
  opening = q0.photoId;
  try {
    const wait = autoNow?.photoId === q0.photoId && autoNow.job; // 刚好正在自动存这一张：等它存完
    if (wait) await wait;
    if (!(await freeDraftSlot())) return false;
    const q = (await ocr.getQueue()).find((x) => x.photoId === q0.photoId);
    if (!q) { if (wait) toast('这张刚刚自动存好了'); redraw(); return false; }
    let d = q0.raw === null && q.raw ? null : q.draft; // 她选了「手动输入」就不用之前认的
    if (!d) {
      const raw = q0.raw === null ? null : q.raw, meta = raw ? ocr.slipMeta(raw) : {};
      const pick = await boatForSlip(meta.boat);
      if (!pick) return false;
      if (meta.style && pick.boat.slipStyle?.auto !== 0) await boats.setSlipStyle(pick.boat.id, { ...meta.style, auto: 1 }).catch(() => {});
      d = await draftFromQueue({ ...q, raw }, pick.boat);
      if (raw && d.source !== 'photo') toast('这张看不出每一行，请对着照片输入', 'error');
      Object.assign(d, { taught: pick.taught || null, made: pick.made || null });
      await autoDateByNo(d).catch(() => false);
    }
    await receipts.saveDraft(d);
    go(draftPage(d), { replace, fresh: true });
    return true;
  } catch (e) { showError(e); return false; } finally { opening = null; }
}

// 核对完这一批里的下一张；没有认好的就回清单等；全部做完回传 false
export async function openNext() {
  const queue = await ocr.getQueue();
  const next = queue.find(forHer);
  if (next) {
    if (!(await openQueued(next, { replace: true }))) go('#/batch', { replace: true });
    return true;
  }
  if (!queue.length) return false;
  state.autoOpen = queue.some((q) => q.status !== 'failed'); // 还在认、还在自动存：好了自己打开
  go('#/batch', { replace: true });
  return true;
}

// ═════════ 自动存 ═════════
// 设定里开了才会：船、日期、单号都是单上清楚写着的，每一行都没有要看的地方。存了会列在主页，不对可以放回去自己看
let autoNow = null; // 正在自动存的那张 { photoId, job }
let asked = ''; // 清单页催过哪几张去自动存：同一批只催一次（存不进手机时才不会一直重画）
async function autoSaveAll() {
  for (const { photoId } of await ocr.getQueue()) {
    const q = (await ocr.getQueue()).find((x) => x.photoId === photoId); // 存前面几张的时候，她可能已经打开这张、或拿掉了
    const hers = (await receipts.loadDraft())?.photoId; // 她正在核对的那张不碰
    if (q?.status !== 'done' || q.draft || q.noAuto || photoId === hers || photoId === opening) continue;
    autoNow = { photoId, job: autoSaveItem(q) };
    try { await autoNow.job; } finally { autoNow = null; }
  }
}
async function autoSaveItem(q) {
  const r = await autoSaveOne(q).catch((e) => { console.error(e); return null; }); // 出错就留给她看
  if (!r) return ocr.setQueueItem(q.photoId, { noAuto: 1 });
  const list = (await db.getMeta('autoSaved')) || [];
  await db.setMeta('autoSaved', [...list, { id: r.id, item: { ...q, noAuto: 1 } }].slice(-60));
  await ocr.removeFromQueue(q.photoId);
  sync.kick();
}
async function autoSaveOne(q) {
  const meta = ocr.slipMeta(q.raw), today = todayStr();
  if (!meta.no || !meta.date || meta.date > today || meta.date < addDays(today, -35)) return null;
  const list = await boats.listBoats(false);
  const boat = meta.boat ? boats.findBoatByText(list, meta.boat) : list.length === 1 ? list[0] : null;
  if (!boat || (await receipts.farNo(boat.id, meta.no))) return null;
  const d = await draftFromQueue(q, boat);
  if (d.source !== 'photo' || !d.clean) return null;
  const grid = await ocr.measureGrid(q.photoId, d.gridAsk).catch(() => null);
  if (grid) d.grid = grid;
  try {
    return await receipts.commit({ ...d, auto: 1, by: deviceLabel() });
  } catch (e) {
    if (e instanceof db.UserError) return null; // 单号重复、那个月结清了：留在清单给她自己看
    throw e;
  }
}
// 自动存的不对：删掉那张单，照片放回清单自己核对
export async function undoAuto(ids) {
  const list = (await db.getMeta('autoSaved')) || [], hit = list.filter((x) => ids.includes(x.id));
  await receipts.setDeletedMany(hit.map((x) => x.id), 1);
  await ocr.addManyToQueue(hit.map((x) => x.item));
  await db.setMeta('autoSaved', list.filter((x) => !ids.includes(x.id)));
}

// ═════════ 等着核对的照片 ═════════
const STATUS = { waiting: '排队等认字', working: '正在认字…', done: '认好了', failed: '认不出来' };
export async function pageBatch(show) {
  const queue = await ocr.getQueue();
  const done = queue.filter((q) => q.status === 'done'), wait = queue.filter((q) => q.status === 'waiting' || q.status === 'working');
  const pause = await ocr.queuePause(), now = await receipts.loadDraft();
  const unseen = done.filter((q) => !forHer(q) && q.photoId !== now?.photoId), ready = done.filter((q) => !unseen.includes(q)); // unseen：还没看过能不能自动存的
  const key = unseen.map((q) => q.photoId).join();
  if (key && key !== asked && !autoNow) { asked = key; onQueueChange(); }

  const remove = async (list) => {
    const ok = await confirmDialog({ title: list.length > 1 ? `这 ${list.length} 张照片不用开单？` : '这张照片不用开单？', text: '只是从这里拿掉，照片还留在手机里。', ok: '拿掉', danger: true });
    if (!ok) return false;
    await ocr.removeManyFromQueue(list.map((q) => q.photoId));
    undoBar(`拿掉了 ${list.length} 张`, async () => { await ocr.addManyToQueue(list); redraw(); });
    return true;
  };
  const again = async (q) => { await ocr.retryQueue(q.photoId); ocr.processQueue(onQueueChange, { force: true }); redraw(); };
  const more = async (q) => {
    const url = await photoUrl(q.photoId);
    return menu(STATUS[q.status] + (q.error ? `：${q.error}` : ''), [
      { label: '对着照片手动输入', icon: 'pencil', run: () => openQueued({ ...q, raw: null }) },
      url && { label: '看照片', icon: 'image', run: () => showPhoto(url) },
      q.status !== 'working' && { label: '再认一次', icon: 'camera', run: () => again(q) },
      { label: '拿掉，不用开单', icon: 'trash', danger: true, run: async () => { if (await remove([q])) redraw(); } },
    ]);
  };

  const row = (q) => {
    const img = h('img', { class: 'q-thumb', alt: '', loading: 'lazy', decoding: 'async' });
    photoUrl(q.photoId).then((u) => { if (u) img.src = u; });
    const meta = q.raw ? ocr.slipMeta(q.raw) : {}, half = q.draft || now?.photoId === q.photoId;
    const ready = q.status === 'done', tag = half ? ['yellow', '核对到一半'] : ready ? ['green', '核对'] : q.status === 'failed' ? ['red', '看一下'] : null;
    return h('div', { class: 'q-row' },
      h('button', { type: 'button', class: 'q-main', onclick: () => (ready || half ? openQueued(q) : more(q)) },
        img,
        h('div', { class: 'q-mid' },
          h('b', null, ready ? meta.boat || '没写船名' : STATUS[q.status]),
          h('span', null, ready ? [meta.no ? `单号 ${meta.no}` : '没写单号', meta.date ? formatDateCN(meta.date) : '没写日期'].join('　') : q.status === 'failed' ? (q.error || '点这里手动输入，或再认一次') : '')),
        tag ? h('span', { class: 'tag ' + tag[0] }, tag[1]) : null),
      h('button', { type: 'button', class: 'q-more', 'aria-label': '更多', onclick: () => more(q) }, icon('more')));
  };

  const note = !wait.length ? null
    : !navigator.onLine ? '现在没有网络。照片都存好了，有网就会自己接着认。'
      : pause ? `今天免费的认字次数用完了，${quotaBack().text}会自己接着认。赶时间就点那张照片，手动输入。` : null;
  const force = () => { ocr.processQueue(onQueueChange, { force: true }); toast('再试一次…'); redraw(); };

  show(
    topBar('等核对', () => go('#/home'), queue.length > 1 ? btn('多选', () => multiPick({
      title: '拿掉', unit: '张', items: queue, getId: (q) => q.photoId,
      renderItem: (q) => { const img = h('img', { class: 'q-thumb', alt: '' }); photoUrl(q.photoId).then((u) => { if (u) img.src = u; }); return [img, h('span', { class: 'grow' }, STATUS[q.status])]; },
      actions: [{ label: (n) => `拿掉 ${n} 张`, icon: 'trash', cls: 'danger', run: remove }],
    }), 'plain small-btn') : null),
    note ? h('div', { class: 'hint stack' }, note, pause || !navigator.onLine ? btn('再试一次', force, 'plain') : null) : null,
    wait.length && !note ? h('div', { class: 'working' }, h('div', { class: 'spinner small' }), h('p', null, wait.length === 1 ? '正在认字，等几秒…' : `正在认字，还有 ${wait.length} 张…`))
      : unseen.length ? h('div', { class: 'working' }, h('div', { class: 'spinner small' }), h('p', null, '正在看哪几张可以自动存…')) : null,
    queue.length ? lazyList(queue, row) : h('p', { class: 'big-text' }, '没有等着核对的单。拍好的单会排在这里。'),
    h('div', { class: 'bottom-bar stack' },
      ready.length ? btn(queue.length === 1 ? '开始核对' : `开始核对（${ready.length} 张认好了）`, () => { if (!state.run) state.just = []; openQueued(ready[0]); }, 'primary big') : null,
      h('div', { class: 'row2' }, btn([icon('camera'), queue.length ? '继续拍' : '拍单子'], takePhotos, ready.length ? 'plain' : 'primary'), btn([icon('image'), '从相册选'], pickAlbum, 'plain'))));
  if (state.autoOpen && done.some(forHer)) openFirst(); // 先有画面再开：她在「是哪艘船」按了取消，才不会留在空的页面
}

// ═════════ 从 WhatsApp 分享进来 ═════════
// 安卓：在 WhatsApp 长按照片 → 分享 → 算鱼账。sw.js 先把照片放进缓存 shared-photos，这里拿出来排队
export async function pageShared() {
  const files = [];
  try {
    const box = await caches.open('shared-photos');
    for (const req of await box.keys()) {
      const res = await box.match(req);
      files.push(new File([await res.blob()], 'photo.jpg', { type: res.headers.get('content-type') || 'image/jpeg' }));
      await box.delete(req);
    }
  } catch (e) { console.error(e); }
  history.replaceState(history.state, '', '#/home');
  if (files.length) return addPhotos(files);
  go('#/home', { level: 0 });
  toast('没有收到照片，请再分享一次', 'error');
}
