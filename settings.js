// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// settings.js —— 设定（每一类一页）、备份、怎么用（带图）、意见箱

import {
  h, btn, icon, fill, go, goBack, redraw, topBar, section, openLayer, confirmDialog, alertDialog, chooseDialog, textPrompt, pinPrompt, toast, showError, shareOrDownload, pickFile, pickFiles, copyText,
} from './ui.js';
import { todayStr, monthOf, addMonths, formatMonthCN, formatDateTime } from './calc.js';
import * as db from './db.js';
import * as receipts from './receipts.js';
import * as sync from './sync.js';
import * as ocr from './ocr.js';
import { APP_VERSION, state, readOnly, refreshSettings, deviceLabel, copyOn, listRow, listBox, lazyList } from './common.js';
import { isIOS, isStandalone, installSteps, confirmIdentity, editLogin, askSecret, hashPin, randomSalt } from './login.js';
import { weatherText, freshWeather, getPlace, refreshWeather } from './weather.js';

const act = (run) => async () => { try { await run(); } catch (e) { showError(e); } };
const save = async (patch) => { await db.saveSettings(patch); await refreshSettings(); redraw(); };
const switchRow = (label, sub, on, run) => h('button', { type: 'button', class: 'lr sw-row', role: 'switch', 'aria-checked': on ? 'true' : 'false', onclick: act(run) },
  h('span', { class: 'lr-label' }, label, sub ? h('small', null, sub) : null), h('span', { class: 'switch' + (on ? ' on' : '') }, on ? '开' : '关'));

// ═════════ 设定 ═════════
export async function pageSettings(show) {
  await refreshSettings();
  const s = state.settings, st = await sync.getStatus(), conflicts = readOnly() ? [] : await db.listConflicts();
  const sizes = [['', '标准'], ['l', '大'], ['xl', '特大']];
  show(
    topBar('设定'),
    h('div', { class: 'stack' },
      conflicts.length ? btn([icon('alert'), h('span', { class: 'grow' }, `${conflicts.length} 笔资料两部手机同时改了`), icon('next')], () => go('#/conflicts'), 'queue-btn') : null,
      listBox(listRow(['帐号', h('small', null, s.loginName || s.email || '')], '', () => go('#/settings/account'), { icon: 'user' })),
      listBox(
        readOnly() ? null : listRow('渔船和鱼名', '', () => go('#/boats'), { icon: 'boat' }),
        listRow('拍照和核对', '', () => go('#/settings/photo'), { icon: 'camera' }),
        listRow('提醒和天气', '', () => go('#/settings/notify'), { icon: 'sun' }),
        listRow('资料备份', st.state === 'synced' ? '' : st.state === 'pending' ? `差 ${st.pending} 笔` : '没有网络', () => go('#/settings/data'), { icon: 'cloud' }),
        listRow('锁和只读', s.readOnly ? '只读' : s.pinHash ? '有上锁' : '', () => go('#/settings/lock'), { icon: 'lock' })),
      h('div', { class: 'card stack' }, h('h2', { class: 'sec' }, '字的大小'),
        h('div', { class: 'seg' }, sizes.map(([v, label]) => btn(label, () => save({ fontSize: v || null }), (s.fontSize || '') === v ? 'on' : '')))),
      listBox(
        listRow('怎么用', '', showTutorial, { icon: 'receipt' }),
        installRow(),
        listRow('写意见', '哪里不好用', () => go('#/feedback'), { icon: 'pencil' })),
      h('p', { class: 'version' }, `算鱼账　第 ${APP_VERSION} 版`)));
}
// 放到桌面：安卓可以直接跳出安装；iPhone 只能教她按
const installRow = () => (isStandalone() ? null : state.install ? listRow('放到手机桌面', '', installApp, { icon: 'home' }) : isIOS() ? listRow('放到手机桌面', '', () => {
  const close = openLayer([h('h2', { class: 'dlg-title' }, '放到主屏幕'), installSteps(), btn('知道了', () => close(), 'primary')]);
}, { icon: 'home' }) : null);
export async function installApp() {
  const e = state.install;
  state.install = null;
  await e?.prompt();
  redraw();
}

const SUBS = { account: pageAccount, photo: pagePhoto, notify: pageNotify, data: pageData, lock: pageLock };
export const pageSettingsSub = (show, sub) => (SUBS[sub] || pageSettings)(show);

// ═════════ 帐号 ═════════
async function pageAccount(show) {
  const s = state.settings, ro = readOnly();
  const change = (run) => (ro ? null : act(async () => { await run(); redraw(); }));
  const recovery = change(async () => { // 找回码：忘记密码时用，只看得到这一次
    if (!(await confirmDialog({ title: '拿一个找回码', text: `忘记密码、手机又丢了，就靠它把帐号拿回来。请抄在纸上收好。${s.hasRecovery ? '\n拿了新的，旧的就不能用了。' : ''}`, ok: '好，给我' }))) return;
    const code = await sync.newRecoveryCode();
    await refreshSettings();
    await new Promise((done) => { // 等她按「抄好了」才往下走（接着会重画这一页，开着的框会跟着关掉）
      const close = openLayer([h('h2', { class: 'dlg-title' }, '你的找回码'), h('div', { class: 'big-code' }, code), h('p', { class: 'dlg-text' }, '只会显示这一次，请马上抄下来。'),
        btn('复制，贴到别的地方收好', () => copyText(`算鱼账找回码：${code}`), 'plain'), btn('抄好了', () => close(), 'primary big')], { onBack: () => true, onClose: done, keep: true });
    });
  });
  const rename = change(async () => {
    const name = await textPrompt({ title: '这部手机叫什么？', placeholder: '例如：妈妈的手机', value: s.deviceName || '', maxLength: 20 });
    if (name !== null) await db.saveSettings({ deviceName: name || null });
    await refreshSettings();
  });
  const others = act(async () => {
    if (!(await confirmDialog({ title: '登出其他所有手机？', text: '旧手机、丢了的手机都会被登出。这部手机不会。', ok: '登出其他手机', danger: true }))) return;
    try {
      const out = await sync.logoutOthers();
      toast(out.count ? `登出了其他 ${out.count} 部手机` : '没有其他手机登录着');
    } catch (e) { if (e.status === 404) return alertDialog('云端还没更新，这个功能暂时不能用。'); throw e; }
  });
  // 资料要先全部传上云端，才清掉这台手机的资料（下次登录会拿回来）
  const logout = act(async () => {
    if (await db.countPending()) await sync.syncNow();
    const left = (await db.countPending()) + (await db.photosToUpload(Infinity)).length;
    if (left) return alertDialog(`还有 ${left} 笔资料没传上云端，现在登出会不见。请连上网，等一下再试。`);
    if (!(await confirmDialog({ title: '要登出吗？', text: '这台手机上的资料会清掉（云端都还在），下次登录会自动拿回来。', ok: '登出', danger: true }))) return;
    await sync.logout();
    await db.deleteDB();
    history.replaceState(null, '', '#/home');
    location.reload();
  });
  sync.accountInfo().then(async (i) => { // 别的手机可能改过
    const old = JSON.stringify([s.loginName || null, s.cloudV || 0, s.hasRecovery || 0]);
    await refreshSettings();
    if (location.hash === '#/settings/account' && old !== JSON.stringify([i.loginName || null, i.v || 0, i.recovery ? 1 : 0]) && !document.querySelector('.layer')) redraw();
  }).catch(() => {});
  show(topBar('帐号', () => goBack('#/settings')), h('div', { class: 'stack' },
    listBox(
      s.email ? listRow('Google', s.email) : null,
      listRow(['手机号和密码', h('small', null, s.loginName || '还没设定')], '', change(editLogin)),
      s.cloudV >= 2 && s.loginName ? listRow(['找回码', h('small', null, '忘记密码时用')], s.hasRecovery ? '有了' : '还没拿', recovery) : null,
      listRow('手机名字', deviceLabel(), rename)),
    h('p', { class: 'small-note' }, '一家人用同一个帐号，修改记录会写是哪部手机改的。'),
    ro ? null : h('div', { class: 'footer-actions stack' }, btn('登出其他所有手机', others, 'plain'), btn('登出这部手机', logout, 'danger-outline'))));
}

// ═════════ 拍照和核对 ═════════
async function pagePhoto(show) {
  const s = state.settings;
  show(topBar('拍照和核对', () => goBack('#/settings')), listBox(
    readOnly() ? null : switchRow('没疑问的单自动存', '每一格都清楚、价钱跟上次一样才会自动存。存了会列在主页，不对可以拿回来', s.autoSave === 1, () => save({ autoSave: s.autoSave === 1 ? 0 : 1 })),
    switchRow('抄好一行就打勾', '看单据时，点一下那行的金额就变灰，不会抄重或漏抄', copyOn(), () => save({ copyTicks: copyOn() ? 0 : 1 }))));
}

// ═════════ 提醒和天气 ═════════
async function pageNotify(show) {
  const s = state.settings, n = s.notify || {}, w = freshWeather();
  const where = { gps: '照手机定位', ip: '照网络的大概位置', default: '马六甲' };
  const flip = (key) => async () => {
    const next = Object.fromEntries(['rest', 'problems', 'feedback', 'month'].map((k) => [k, (k === key ? !n[k] : n[k]) ? 1 : 0]));
    const close = openLayer([h('div', { class: 'spinner' }), h('p', { class: 'big-text' }, '正在设定…')]);
    try { await sync.setNotify(next); } finally { close(); }
    await refreshSettings();
    toast(next[key] ? '开了，手机会收到通知' : '关了');
    redraw();
  };
  const locate = act(async () => {
    if (s.weatherGeo) await db.saveSettings({ weatherGeo: null });
    else {
      try { await db.saveSettings({ weatherGeo: await getPlace() }); } catch { await alertDialog('没有拿到位置（可能没有允许）。先用网络的大概位置。'); }
    }
    await refreshSettings();
    await refreshWeather(true);
    redraw();
  });
  const can = sync.pushSupported(), blocked = can && Notification.permission === 'denied';
  show(topBar('提醒和天气', () => goBack('#/settings')), h('div', { class: 'stack' },
    blocked ? h('div', { class: 'hint red' }, '手机把通知挡住了。请到手机的「设定 → 应用 → 算鱼账（或 Chrome）→ 通知」打开。') : null,
    can ? listBox(
      s.cloudV >= 2 ? switchRow('月底没结清时提醒', '每个月 1 号早上，手机跳通知', !!n.month, flip('month')) : null,
      switchRow('晚上 9 点提醒休息', '算鱼账关着也会跳通知', !!n.rest, flip('rest')),
      switchRow('出问题时提醒', '照片或资料一直存不上云端', !!n.problems, flip('problems')),
      switchRow('有人写意见时提醒', s.admin ? '任何人写了意见都会跳通知' : '同一个帐号的另一部手机写了意见', !!n.feedback, flip('feedback')))
      : h('div', { class: 'hint' }, isIOS() && !isStandalone() ? '要先把「算鱼账」放到主屏幕，从桌面打开，才能收通知。' : '这台手机不能收通知。'),
    can && !blocked && Object.values(n).some(Boolean) ? btn('发一个测试通知', act(async () => { await sync.testPush(); toast('发出了，请看手机上方'); }), 'link-btn') : null,
    listBox(switchRow('晚上叫我休息', '9 点以后打开算鱼账，跳出一句「很晚了」', s.restPopup !== 0, () => save({ restPopup: s.restPopup === 0 ? 1 : 0 }))),
    section('天气', h('p', null, w ? `现在：${weatherText()}（${where[w.src] || ''}）` : '现在：还没拿到天气（要有网络）'),
      h('p', { class: 'small-note' }, '背景的天空跟着外面的天气变。下雨资料来自雷达：', h('a', { href: 'https://www.rainviewer.com/', target: '_blank', rel: 'noopener' }, 'RainViewer')), // 免费使用的条件：要注明来源并附连结
      btn(s.weatherGeo ? '不用手机定位' : [icon('cloud'), '用手机定位（比较准）'], locate, 'plain'))));
}

// ═════════ 资料和备份 ═════════
async function pageData(show) {
  const s = state.settings, ro = readOnly();
  const [counts, backups, photos, lastSyncAt, photoFail, pending] = await Promise.all([db.countLocal(), db.listBackups(), db.countPhotos(), db.getMeta('lastSyncAt'), db.getMeta('photoFailSince'), db.countPending()]);
  const syncBtn = act(async () => {
    const r = await sync.syncNow();
    toast(r === 'ok' ? '都存到云端了' : '现在连不上，等一下会自动再试', r === 'ok' ? 'ok' : 'error');
    redraw();
  });
  const exportAll = act(async () => shareOrDownload(new Blob([JSON.stringify(await db.exportData())], { type: 'application/json' }), `算鱼账资料备份-${todayStr()}.json`));
  const exportPhotos = act(async () => {
    const now = monthOf(todayStr()), month = await chooseDialog({ title: '存哪个月的照片？', options: [0, -1, -2, -3, -4, -5].map((n) => ({ label: formatMonthCN(addMonths(now, n)), value: addMonths(now, n), cls: 'row' })) });
    if (!month) return;
    const r = await db.exportPhotosZip(month);
    if (!r) return alertDialog(`${formatMonthCN(month)}没有照片。`);
    await shareOrDownload(r.blob, `算鱼账照片-${month}.zip`);
    await db.saveSettings({ lastPhotoExport: { ...(s.lastPhotoExport || {}), [month]: Date.now() } });
  });
  show(topBar('资料和备份', () => goBack('#/settings')), h('div', { class: 'stack' },
    listBox(
      listRow('单据', `${counts.receipts} 张`), listRow('照片', `${counts.photos} 张（云端 ${photos.cloud} 张）`),
      listRow('云端', pending ? `${pending} 笔还没上去` : lastSyncAt ? `${formatDateTime(lastSyncAt)} 存好了` : '还没有')),
    photoFail ? h('div', { class: 'hint' }, '照片暂时传不上云端，会自动再试。') : null,
    btn([icon('cloud'), '现在存到云端'], syncBtn, 'plain'),
    h('p', { class: 'small-note' }, '有网络就会自动存到云端，平常不用管。换手机时登录同一个帐号，全部会回来。'),
    section('另外存一份',
      btn('存全部资料', exportAll, 'plain'), btn('存一个月的照片', exportPhotos, 'plain'),
      ro ? null : btn('放回备份的文件', act(importBackup), 'plain')),
    section('自动备份（每 7 天一份，留最近 4 份）', backups.length ? listBox(backups.map((b) => listRow(formatDateTime(b.createdAt), `${b.receipts} 张单`,
      () => shareOrDownload(new Blob([b.json], { type: 'application/json' }), `算鱼账自动备份-${todayStr(new Date(b.createdAt))}.json`)))) : h('p', { class: 'small-note' }, '还没有。'))));
}
async function importBackup() {
  if (!(await confirmDialog({ title: '放回备份', text: '只会把比较新的资料加进来，不会删掉现在的。', ok: '选文件' }))) return;
  const f = await pickFile('.json,.zip,application/json,application/zip');
  if (!f) return;
  if (/\.zip$/i.test(f.name)) {
    const r = await db.importPhotosZip(await f.arrayBuffer());
    await alertDialog(`新加照片 ${r.added} 张，本来就有的 ${r.skipped} 张没动。`, { title: '好了' });
  } else {
    let obj;
    try { obj = JSON.parse(await f.text()); } catch { throw new db.UserError('这个文件打不开，可能不是算鱼账的备份'); }
    const r = await db.importData(obj);
    await receipts.rebuildAllDerived();
    await alertDialog(`新加 ${r.added} 笔，更新 ${r.updated} 笔，没变 ${r.skipped} 笔。`, { title: '好了' });
  }
  redraw();
}

// ═════════ 锁和只读 ═════════
async function pageLock(show) {
  const s = state.settings;
  const pin = async () => {
    if (s.pinHash) {
      const p = await pinPrompt('请输入现在的密码');
      if (p == null) return;
      if ((await hashPin(p, s.pinSalt)) !== s.pinHash) return alertDialog('密码不对');
      toast('不上锁了');
      return save({ pinHash: null, pinSalt: null });
    }
    const p1 = await pinPrompt('设 4 个数字的密码');
    if (p1 == null) return;
    const p2 = await pinPrompt('再按一次');
    if (p2 == null) return;
    if (p1 !== p2) return alertDialog('两次不一样，请重新设');
    const pinSalt = randomSalt();
    await save({ pinHash: await hashPin(p1, pinSalt), pinSalt }); // 先存好才说锁好了
    return alertDialog('下次打开要按密码。忘记了可以再登录一次打开。', { title: '锁好了' });
  };
  const ro = async () => {
    if (s.readOnly) { if (!(await confirmIdentity('关掉只读'))) return; } else if (!(await confirmDialog({ title: '这部手机只能看？', text: '只能看记录和月结，不能开单、不能改。要关掉时，得再登录一次。', ok: '好' }))) return;
    await save({ readOnly: s.readOnly ? 0 : 1 });
  };
  const admin = act(async () => {
    if (s.admin) { await sync.adminLogout(); toast('退出管理员了'); } else {
      const pw = await askSecret('管理员口令');
      if (!pw) return;
      await sync.adminLogin(pw);
      await alertDialog('意见箱现在看得到所有人写的意见。', { title: '已开启管理员' });
    }
    await refreshSettings();
    redraw();
  });
  show(topBar('锁和只读', () => goBack('#/settings')), h('div', { class: 'stack' },
    listBox(
      s.readOnly ? null : switchRow('打开时要按密码', '4 个数字，别人拿到手机也看不到账', !!s.pinHash, pin),
      switchRow('这部手机只能看', '不能开单、不能改，给别人看账时用', !!s.readOnly, ro)),
    listBox(listRow('管理员', s.admin ? '开着（点一下退出）' : '', admin))));
}

// ═════════ 怎么用（带图，第一次登录后跳出；设定页可以再看）═════════
// 图是用画面同样的零件拼出来的小画面，不用另外下载图片
const mini = (...kids) => h('div', { class: 'tut-pic', 'aria-hidden': 'true' }, kids);
const cell = (t, cls = '') => h('span', { class: cls }, t);
const TUTORIAL = [
  ['拍单子', '按「拍单子」，对着纸单拍。很多张可以一张接一张拍，拍完再按「拍好了」。', () => mini(h('div', { class: 'tp-paper' }, icon('receipt'), icon('receipt'), icon('receipt')), h('div', { class: 'tp-btn' }, icon('camera'), '拍单子'))],
  ['只看有疑问的地方', '看得清楚的都帮你填好了。看不准的会放大照片问你，按对的那个就好。问完按「全部存」。', () => mini(h('div', { class: 'tp-table' }, cell('白月'), cell('24.5'), cell('8.50'), cell('208.25'), cell('红鸡'), cell('10'), cell('3.50', 'warn'), cell('35.00')), h('div', { class: 'tp-ask' }, cell('单价 3.50？'), cell('没错', 'yes')))],
  ['发给船家', '存好了按「发给船家」，选 WhatsApp，就把写好金额的单发过去。', () => mini(h('div', { class: 'tp-chat' }, h('div', { class: 'tp-table small' }, cell('总计'), cell('243.25', 'sum')), icon('check')))],
  ['月底结账', '「月结」帮你加好整个月。付了钱、借支都可以记，还欠多少一看就知道。', () => mini(h('div', { class: 'tp-owed' }, cell('还欠'), h('b', null, 'RM 3,152.21')), h('div', { class: 'tp-btn soft' }, icon('check'), '结清'))],
  ['WhatsApp 里的照片', '安卓手机：在 WhatsApp 点开照片，按「分享」选「算鱼账」。苹果手机：先存照片，再按「从相册选」。', () => mini(h('div', { class: 'tp-paper' }, icon('image'), icon('send'), icon('receipt')))],
];
export function showTutorial() {
  let i = 0;
  const box = h('div', { class: 'tut stack' });
  const finish = () => { db.setMeta('tutorialDone', 1).catch(() => {}); close(); };
  const paint = () => {
    const [title, text, pic] = TUTORIAL[i], last = i === TUTORIAL.length - 1;
    fill(box, pic(), h('h2', { class: 'tut-title' }, title), h('p', { class: 'tut-text' }, text),
      h('div', { class: 'tut-dots' }, TUTORIAL.map((_, k) => h('span', { class: k === i ? 'on' : '' }))),
      btn(last ? '开始用' : '下一页', () => { if (last) finish(); else { i++; paint(); } }, 'primary big'),
      i ? btn('上一页', () => { i--; paint(); }, 'link-btn') : btn('跳过', finish, 'link-btn'));
  };
  const close = openLayer([box], { full: true, keep: true, cls: 'tut-layer', onBack: () => { if (!i) return finish(), true; i--; paint(); return true; } });
  paint();
}

// ═════════ 意见箱 ═════════
// 点几个现成的、或写几个字（可以按键盘上的麦克风说话）→ 送到云端，另一台手机马上收到通知
// 没网就先存在手机里，有网同步时自动送出。下面列出以前的意见，处理好了可以标起来
const FEEDBACK_TAGS = ['字太小', '看不懂', '算错钱', '拍照认不出', '太慢', '按错了', '其他']; // 跟 worker.js 的一样
const PAGE_NAMES = [['#/home', '主页'], ['#/new', '选船'], ['#/batch', '等着核对'], ['#/shared', '分享进来的照片'], ['#/saved', '存好的单'], ['#/edit', '手动输入'], ['#/confirm', '核对页'],
  ['#/records', '看记录'], ['#/receipt', '单据'], ['#/trash', '回收站'], ['#/boats', '渔船和鱼名'], ['#/boat', '渔船'],
  ['#/item', '鱼名'], ['#/monthly', '月结'], ['#/month', '一艘船的月结'], ['#/settings', '设定'], ['#/conflicts', '两部手机同时改的'], ['#/dups', '存了两次的单'], ['#/doubts', '旧单的单价']];
const pageName = (hash) => PAGE_NAMES.find(([p]) => hash === p || hash.startsWith(p + '/'))?.[1] || '主页';
let before = '#/home'; // 写意见时记下她刚才在哪一页
window.addEventListener('page-change', () => { if (location.hash !== '#/feedback') before = location.hash; });
const whoAmI = () => { const s = state.settings || {}; return String(s.name || s.loginName || s.email || '').slice(0, 40); };

// 看意见附的照片、视频：一小块一小块从云端拿回来（还没送出的直接用手机里的）
async function viewFile(file) {
  toast('正在打开，请稍等…');
  const url = URL.createObjectURL(await sync.feedbackFile(file)), isVideo = file.mime.startsWith('video/');
  const media = isVideo ? h('video', { src: url, class: 'photo-big', controls: true, playsinline: true, autoplay: true }) : h('img', { src: url, class: 'photo-big', alt: '意见附的照片', onclick: () => media.classList.toggle('zoom') });
  const close = openLayer([h('div', { class: 'photo-scroll' }, media), btn('关闭', () => close(), 'primary')], { full: true, cls: 'photo-layer', onClose: () => URL.revokeObjectURL(url) });
}

function feedbackCard(f, { queued = false, admin = false } = {}) {
  const c = f.context || {}, files = f.files || c.files || [];
  const mark = act(async () => {
    await (admin ? sync.markAnyFeedback(f.id, !f.done) : sync.markFeedback(f.id, !f.done));
    toast(f.done ? '改回没处理' : '标成处理好了');
    redraw();
  });
  return h('section', { class: 'card stack fb-card' + (f.done ? ' done' : '') },
    h('div', { class: 'fb-top' }, h('span', null, formatDateTime(f.createdAt || c.writtenAt || Date.now())),
      queued ? h('span', { class: 'tag yellow' }, '还没送出') : f.done ? h('span', { class: 'tag green' }, '处理好了') : h('span', { class: 'tag' }, '还没处理')),
    f.tags?.length ? h('div', { class: 'chips' }, f.tags.map((t) => h('span', { class: 'tag' }, t))) : null,
    f.text ? h('p', { class: 'fb-body' }, f.text) : null,
    files.length ? h('div', { class: 'row2 fb-files' }, files.map((x) => btn([icon(x.mime.startsWith('video/') ? 'eye' : 'image'), x.mime.startsWith('video/') ? '看视频' : '看照片'], act(() => viewFile(x)), 'plain'))) : null,
    admin && f.from ? h('div', { class: 'fb-from' }, `来自：${f.from}`) : null,
    h('div', { class: 'fb-meta' }, [c.version, c.page ? `在「${c.page}」写的` : ''].filter(Boolean).join('　')),
    queued ? null : btn(f.done ? '改回没处理' : '标成处理好了', mark, 'plain small-btn'));
}

export async function pageFeedback(show) {
  const picked = new Set(), ta = h('textarea', { class: 'big-input fb-text', maxlength: '1000', placeholder: '哪里不好用？想改什么？' });
  const chips = h('div', { class: 'chips' }, FEEDBACK_TAGS.map((t) => {
    const b = btn(t, () => { picked.has(t) ? picked.delete(t) : picked.add(t); b.classList.toggle('on', picked.has(t)); }, 'chip');
    return b;
  }));
  // 附的照片、视频：照片缩小成 JPEG；视频最多约 50MB（大约 30 秒），最多 3 个
  const attached = [], MAX_FILES = 3, MAX_BYTES = 50_000_000; // { id, mime, data: ArrayBuffer, url }
  window.addEventListener('page-change', () => attached.forEach((a) => URL.revokeObjectURL(a.url)), { once: true });
  const attachBox = h('div', { class: 'stack' });
  const addBtn = btn([icon('camera'), '加照片或视频'], act(async () => {
    for (const f of await pickFiles('image/*,video/*')) {
      if (attached.length >= MAX_FILES) { await alertDialog(`最多附 ${MAX_FILES} 个照片或视频。`); break; }
      let mime, data;
      if (f.type.startsWith('image/') || /\.(jpe?g|png|heic|webp)$/i.test(f.name)) {
        mime = 'image/jpeg';
        data = await (await ocr.compressImage(f)).blob.arrayBuffer();
      } else {
        mime = f.type || (/\.mov$/i.test(f.name) ? 'video/quicktime' : /\.webm$/i.test(f.name) ? 'video/webm' : 'video/mp4');
        if (!['video/mp4', 'video/quicktime', 'video/webm'].includes(mime)) { await alertDialog('这种视频传不上去，请换一个。'); continue; }
        if (f.size > MAX_BYTES) { await alertDialog('视频太长了（最多约 30 秒），请拍短一点。'); continue; }
        data = await f.arrayBuffer();
      }
      attached.push({ id: crypto.randomUUID(), mime, data, url: URL.createObjectURL(new Blob([data], { type: mime })) });
    }
    paintAttach();
  }), 'plain');
  const paintAttach = () => {
    fill(attachBox, attached.map((a) => h('div', { class: 'fb-att' },
      a.mime.startsWith('video/') ? h('video', { src: a.url, class: 'fb-att-media', controls: true, playsinline: true, preload: 'metadata' }) : h('img', { src: a.url, class: 'fb-att-media', alt: '要附的照片' }),
      btn([icon('x'), '拿掉'], () => { URL.revokeObjectURL(a.url); attached.splice(attached.indexOf(a), 1); paintAttach(); }, 'plain small-btn'))));
    addBtn.hidden = attached.length >= MAX_FILES;
  };
  const sendBtn = btn('送出', async () => {
    const text = ta.value.trim();
    if (!text && !picked.size && !attached.length) return alertDialog('请点一个上面的按钮，或写几个字。');
    sendBtn.disabled = true;
    try {
      const r = await sync.sendFeedback({
        id: crypto.randomUUID(), text, tags: [...picked], files: attached.map(({ id, mime, data }) => ({ id, mime, data })),
        context: { version: `第 ${APP_VERSION} 版`, page: pageName(before), device: navigator.userAgent.slice(0, 200), from: whoAmI(), writtenAt: Date.now() },
      }, (n, total) => { sendBtn.textContent = `正在送出 ${n} / ${total}，请不要离开`; });
      await alertDialog(r === 'sent' ? '送出了，谢谢！' : '现在没网，先存在手机里，有网会自动送出。', { title: '收到了' });
      ta.value = '';
      redraw();
    } catch (e) {
      sendBtn.disabled = false;
      sendBtn.textContent = '送出';
      showError(e);
    }
  }, 'primary big');
  const listEl = h('div', { class: 'stack' }, h('div', { class: 'spinner' }));
  show(topBar('意见箱', () => goBack()),
    h('section', { class: 'card stack' }, h('h2', { class: 'sec' }, '哪里不好用？'), h('p', { class: 'small-note' }, '点一下，或写几个字。不想打字可以按键盘上的麦克风用说的。'), chips, ta, attachBox, addBtn, sendBtn),
    h('h2', { class: 'sec' }, state.settings?.admin ? '所有人写的（管理员）' : '以前写的'), listEl);
  const queued = await sync.feedbackOutbox();
  try {
    let admin = !!state.settings?.admin, items;
    if (admin) {
      try { ({ items } = await sync.listAllFeedback()); } catch (e) {
        if (e.code !== 'not_admin') throw e;
        admin = false; // 云端说已经不是管理员（例如登出过）：改回只看自己的
        await db.saveSettings({ admin: 0 });
        await refreshSettings();
      }
    }
    if (!admin) ({ items } = await sync.listFeedback());
    const all = [...queued.map((f) => [f, { queued: true }]), ...items.filter((f) => !queued.some((q) => q.id === f.id)).map((f) => [f, { admin }])];
    fill(listEl, all.length ? lazyList(all, ([f, o]) => feedbackCard(f, o), { step: 10 }) : h('p', { class: 'small-note' }, '还没有。'));
  } catch {
    fill(listEl, queued.map((f) => feedbackCard(f, { queued: true })), h('div', { class: 'hint' }, '连上网才看得到以前的意见。'));
  }
}
