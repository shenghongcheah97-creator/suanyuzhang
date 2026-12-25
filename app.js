// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// app.js —— 启动、网址对到哪一页、底部按钮、主页、背景里发生的事
// 每一页在自己的文件：photos 拍照 / batch 整批核对 / slip 核对一张、手动输入 / pages 看记录和单据 / month 月结 / boatpages 渔船和鱼名 / settings 设定 / login 登录

import { h, fill, btn, icon, mount, go, redraw, pageMem, startNav, openLayer, toast, showError, installGlobal, fitBar } from './ui.js';
import { showRM, todayStr, addMonths, monthOf, formatDateCN, weekdayCN, monthShortCN, isRestTime, nightOf } from './calc.js';
import * as db from './db.js';
import * as boats from './boats.js';
import * as receipts from './receipts.js';
import * as sync from './sync.js';
import * as ocr from './ocr.js';
import { state, readOnly, refreshSettings, refreshIdle, installIdle, busyNow, recordCard, boatText } from './common.js';
import { takePhotos, pickAlbum, onQueueChange, pageShared } from './photos.js';
import { pageBatch } from './batch.js';
import { draftPage, startManual, pageConfirm, pageEdit, pageNew } from './slip.js';
import { pageRecords, pageReceipt, pageSaved, pageDoubts, pageDups, pageTrash, pageConflicts } from './pages.js';
import { pageMonthly, pageMonth } from './month.js';
import { pageBoats, pageBoat, pageItem } from './boatpages.js';
import { pageSettings, pageSettingsSub, pageFeedback, showTutorial, installApp } from './settings.js';
import { startFirstRun, showLogin, showLock, onLogin, isStandalone } from './login.js';
import { applyTheme, startWeather, refreshWeather, weatherText } from './weather.js';

// ═════════ 网址 → 页面 ═════════
// [网址规则, 页面函数, 只读模式不能进]
const routes = [
  [/^#\/home$/, pageHome],
  [/^#\/new$/, pageNew, true],
  [/^#\/batch$/, pageBatch, true],
  [/^#\/shared$/, pageShared, true],
  [/^#\/edit$/, pageEdit, true],
  [/^#\/confirm$/, pageConfirm, true],
  [/^#\/saved\/(just|auto)$/, pageSaved, true],
  [/^#\/doubts$/, pageDoubts, true],
  [/^#\/dups$/, pageDups],
  [/^#\/conflicts$/, pageConflicts, true],
  [/^#\/records$/, pageRecords],
  [/^#\/receipt\/([^/]+)$/, pageReceipt],
  [/^#\/trash$/, pageTrash],
  [/^#\/monthly$/, pageMonthly],
  [/^#\/month\/([^/]+)\/([^/]+)$/, pageMonth],
  [/^#\/boats$/, pageBoats, true],
  [/^#\/boat\/([^/]+)$/, pageBoat, true],
  [/^#\/item\/([^/]+)$/, pageItem, true],
  [/^#\/settings$/, pageSettings],
  [/^#\/settings\/([^/]+)$/, pageSettingsSub],
  [/^#\/feedback$/, pageFeedback],
];
let seq = 0;
async function render() {
  const my = ++seq, hash = location.hash || '#/home';
  if (!sync.isLoggedIn(state.settings)) return showLogin();
  for (const [re, fn, blockRO] of routes) {
    const m = re.exec(hash);
    if (!m) continue;
    if (blockRO && readOnly()) return go('#/home');
    // show() 只在还是当前这一页时才画：换得很快时，旧页面不会盖掉新页面
    const show = (...nodes) => { if (my === seq) { paintTabs(hash); mount(...nodes); } };
    try { await fn(show, ...m.slice(1).map(decodeURIComponent)); } catch (e) { showError(e); }
    return;
  }
  go('#/home');
}

// ═════════ 底部按钮 ═════════
const TAB_LIST = [['#/home', 'home', '主页'], ['#/records', 'receipt', '看记录'], ['#/monthly', 'calendar', '月结'], ['#/settings', 'settings', '设定']];
let tabbar = null;
function paintTabs(hash) {
  const on = TAB_LIST.some(([p]) => p === hash);
  document.body.classList.toggle('has-tabs', on);
  document.body.classList.toggle('at-home', hash === '#/home');
  if (!on) return tabbar?.remove();
  tabbar ||= h('nav', { id: 'tabbar' }, TAB_LIST.map(([p, ic, label]) => h('button', { type: 'button', 'data-to': p, onclick: () => { mark(p); go(p); } }, icon(ic), h('span', null, label))));
  mark(hash);
  if (!tabbar.isConnected) document.body.append(tabbar);
}
const mark = (hash) => tabbar.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.to === hash)); // 按下去马上变色，不等页面

// ═════════ 主页 ═════════
async function pageHome(show) {
  const ro = readOnly(), today = todayStr(), now = monthOf(today), last = addMonths(now, -1);
  const [st, all, dups, conflicts, queue, draft, saved, doubts, table, noInstall] = await Promise.all([
    sync.getStatus(), receipts.listReceipts(), receipts.listDupGroups(), ro ? [] : db.listConflicts(), ro ? [] : ocr.getQueue(), ro ? null : receipts.loadDraft(),
    ro ? null : db.getMeta('autoSaved'), ro ? [] : receipts.priceDoubts(), receipts.monthTable(), db.getMeta('installNo')]);
  let count = 0, sum = 0, monthSum = 0;
  const newest = []; // 最近存的 3 张：照「什么时候存」排，补存旧月份的单也看得到
  for (const r of all) {
    if (r.date === today) { count++; sum += r.totalCents; }
    if (r.date.startsWith(now)) monthSum += r.totalCents;
    const at = newest.findIndex((x) => (x.savedAt || 0) < (r.savedAt || 0));
    if (at >= 0) newest.splice(at, 0, r); else newest.push(r);
    if (newest.length > 3) newest.pop();
  }
  // 要她做的事：一件一行，没有就不出现
  const todo = (ic, text, run, cls = '') => h('button', { type: 'button', class: 'todo ' + cls, onclick: run }, icon(ic), h('span', { class: 'grow' }, text), icon('next'));
  const ready = queue.filter((q) => q.status === 'done' || q.draft).length, unpaid = new Date().getDate() <= 10 ? table.filter((x) => x.month === last && !x.settled && x.owed > 0) : [];
  const half = draft && !queue.some((q) => q.photoId === draft.photoId) && (draft.editingId ? draft.touched : draft.lines.length || draft.photoId);
  const todos = [
    queue.length ? todo('camera', ready === queue.length ? `${queue.length} 张单等你核对` : ready ? `${queue.length} 张照片，${ready} 张可以核对了` : `${queue.length} 张照片正在认字`, () => go('#/batch'), 'main') : null,
    half ? todo('pencil', `${draft.editingId ? '有一张单改到一半' : '有一张单做到一半'}：${draft.boatName}　单号 ${draft.no || '（没填）'}`, () => go(draftPage(draft)), 'main') : null,
    saved?.length ? todo('check', `自动存好了 ${saved.length} 张单，看一下`, () => go('#/saved/auto')) : null,
    dups.length ? todo('receipt', `${dups.length} 张单存了两次，选留哪张`, () => go('#/dups')) : null,
    conflicts.length ? todo('alert', `${conflicts.length} 笔两部手机同时改了，选要哪一份`, () => go('#/conflicts')) : null,
    doubts.length ? todo('money', `${doubts.length} 张旧单的单价要对一下`, () => go('#/doubts')) : null,
    unpaid.length ? todo('calendar', unpaid.length === 1 ? `${monthShortCN(last)}还欠${boatText(unpaid[0].boat.name)} RM\u00a0${showRM(unpaid[0].owed)}` : `${monthShortCN(last)}没结清：${unpaid.length} 艘船`, () => { state.monMonth = last; go(unpaid.length === 1 ? `#/month/${unpaid[0].boat.id}/${last}` : '#/monthly'); }) : null,
    state.install && !isStandalone() && !noInstall ? h('div', { class: 'todo' }, icon('home'), h('span', { class: 'grow' }, '放到手机桌面，下次一按就开'), btn('放', installApp, 'primary small-btn'), btn('不用', async () => { await db.setMeta('installNo', 1); redraw(); }, 'plain small-btn')) : null,
  ];
  // 最多占两行：拍单子的大按钮一定要看得到。超过两件，其余的收起来，按了才打开
  const jobs = todos.filter(Boolean), box = h('div', { class: 'stack' }), mem = pageMem();
  const paintJobs = () => fill(box, jobs.length < 3 || mem.allJobs ? jobs : [jobs[0], h('button', { type: 'button', class: 'todo', onclick: () => { mem.allJobs = true; paintJobs(); } }, icon('more'), h('span', { class: 'grow' }, `还有 ${jobs.length - 1} 件事要看`), icon('down'))]);
  paintJobs();
  const label = st.state === 'synced' ? '已存好' : st.state === 'pending' ? '正在存…' : '没有网络';
  show(
    h('header', { class: 'home-head' },
      h('h1', { class: 'app-name' }, '算鱼账'),
      h('div', { class: 'home-date' }, `${formatDateCN(today)}　${weekdayCN(today)}　`, h('span', { class: 'wx' }, weatherText())),
      h('button', { type: 'button', class: 'status', onclick: async () => { const r = await sync.syncNow(); toast(r === 'ok' ? '都存到云端了' : '现在连不上，等一下会自动再试', r === 'ok' ? 'ok' : 'error'); redraw(); } },
        h('span', { class: 'dot ' + ({ synced: 'green', pending: 'yellow', offline: 'grey' }[st.state]) }), label)),
    h('div', { class: 'stack' },
      ro ? h('div', { class: 'hint' }, '这部手机只能看，不能改。') : null,
      jobs.length ? box : null,
      h('button', { type: 'button', class: 'summary-card', onclick: () => { Object.assign(state, { recBoat: null, recText: '', recMonth: now }); go('#/records'); } },
        h('div', { class: 'sum-label' }, count ? `今天 ${count} 张单` : '今天还没有单'),
        h('div', { class: 'sum-big' }, h('small', null, 'RM '), showRM(sum)),
        h('div', { class: 'sum-sub' }, `${monthShortCN(now)}总共 RM ${showRM(monthSum)}`)),
      ro ? null : [btn([icon('camera', 'big-icon'), '拍单子'], takePhotos, 'primary home-main'),
        h('div', { class: 'row2' }, btn([icon('image'), '从相册选'], pickAlbum, 'plain'), btn([icon('pencil'), '手动输入'], () => startManual().catch(showError), 'plain'))],
      newest.length ? [h('h2', { class: 'sec' }, '最近存的'), newest.map((r) => recordCard(r))] : null),
    isRestTime() ? h('div', { class: 'rest-note' }, icon('moon'), '很晚了，早点休息吧') : null);
  remindRest();
}

// 晚上 9 点以后打开主页：提醒休息，每晚只提醒一次；设定可以关掉
async function remindRest() {
  if (!isRestTime() || state.settings?.restPopup === 0 || document.querySelector('.layer')) return;
  const night = nightOf();
  if ((await db.getMeta('restReminded')) === night || !(await db.getMeta('tutorialDone'))) return; // 第一次用：先看怎么用，不要一打开就叫她休息
  await db.setMeta('restReminded', night);
  const close = openLayer([
    h('div', { class: 'rest-moon' }, icon('moon')), h('h2', { class: 'dlg-title' }, '很晚了，该休息了'),
    h('p', { class: 'dlg-text' }, '今天辛苦了！资料都存好了，明天再算也可以。'),
    btn('好，我去休息', () => { close(); toast('晚安，好好睡'); }, 'primary big'), btn('还有一点要做', () => close(), 'plain'),
  ], { keep: true });
}

// ═════════ 背景里发生的事 ═════════
// 连续同步失败超过 1 小时：顶部黄色提示条（资料都还在手机里，不影响开单）
async function paintSyncBar() {
  const st = await sync.getStatus(), bar = document.getElementById('syncbar');
  if (!st.showBar || !sync.isLoggedIn(state.settings)) return bar?.remove(); // 登录过期不是网络的问题：那时只请她重新登录
  if (!bar) document.body.prepend(h('div', { id: 'syncbar', class: 'hint syncbar' }, '网络有问题，资料还没存到云端（都在手机里，照常开单）'));
}
// 新帐号放一艘示范渔船。要先成功拿过一次云端的资料才放：没网时登录旧帐号，不会多出一艘
async function seed() {
  if (!(await db.getMeta('lastSyncAt')) || (await db.dbGetAll('boats')).length) return;
  await boats.seedDemo();
  refreshIdle('#/home', '#/boats');
}

let started = false;
function start() {
  if (started) return go('#/home');
  started = true;
  installIdle();
  startNav(render);
  window.addEventListener('sync-status', () => { paintSyncBar(); seed().catch(console.error); refreshIdle('#/home'); }); // 只更新主页，绝不重画她正在用的页面
  window.addEventListener('need-login', async () => { await refreshSettings(); paintSyncBar(); toast('请重新登录', 'error'); redraw(); }); // 登录过期，或在别处被登出
  window.addEventListener('dups-merged', (e) => { // 另一部手机也存了同一张单、内容一模一样：已经自动只留一张
    const m = e.detail || [];
    toast(m.length === 1 ? `${m[0].boatName} 单号 ${m[0].no} 两部手机都存了，已经合成一张` : `${m.length} 张单两部手机都存了，已经合成一张`);
  });
  window.addEventListener('conflicts-new', () => { toast('两部手机同时改了同一张单，主页可以选要哪一份'); refreshIdle('#/home'); });
  const wake = () => { if (navigator.onLine && document.visibilityState === 'visible') ocr.processQueue(onQueueChange); }; // 没网时拍的，有网就接着认
  window.addEventListener('online', wake);
  document.addEventListener('visibilitychange', wake);
  sync.startAutoSync();
  ocr.resumeQueue(onQueueChange);
  db.maybeAutoBackup().catch((e) => console.error(e));
  // 不急的事等画面出来再做
  setTimeout(async () => {
    seed().catch(() => {});
    if (!readOnly()) await receipts.resolveDups().catch(() => {}); // 以前就存了两次、一模一样的单：合成一张
    boats.clearDemoCode().catch(() => {});
    sync.refreshPush().catch(() => {}); // 推送地址换了就重新登记
    if (navigator.onLine) sync.accountInfo().then(refreshSettings).catch(() => {});
    if (!(await db.getMeta('tutorialDone')) && !document.querySelector('.layer') && location.hash === '#/home') { // 第一次用
      await db.setMeta('restReminded', nightOf()); // 刚看完怎么用，今晚就不叫她休息了
      showTutorial();
    }
  }, 800);
}

// ═════════ 启动 ═════════
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); state.install = e; refreshIdle('#/home', '#/settings'); });
window.addEventListener('appinstalled', () => { state.install = null; refreshIdle('#/home', '#/settings'); });
window.addEventListener('resize', fitBar);

function installWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadOld = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('./sw.js').catch(() => {});
  // 新版本装好了：在安全的页面马上换；开单、核对时不打断，离开那一页再换
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadOld) return; // 第一次装，不用重开
    const safe = () => !busyNow() && !/^#\/(edit|confirm|batch|shared|feedback)/.test(location.hash) && !document.querySelector('.spinner') && ![...document.querySelectorAll('input')].some((i) => i.value);
    if (safe()) return location.reload();
    window.addEventListener('page-change', () => setTimeout(() => { if (safe()) location.reload(); }, 0));
  });
}

async function boot() {
  applyTheme();
  installGlobal();
  installWorker();
  navigator.storage?.persist?.().catch(() => {}); // 请浏览器不要自动清掉资料
  try {
    await db.openDB();
    await refreshSettings();
  } catch (e) {
    console.error(e);
    return mount(h('p', { class: 'big-text' }, '这台手机打不开资料库。请用 Chrome（安卓）或 Safari（苹果）打开。'));
  }
  startWeather();
  onLogin(() => { refreshWeather(true); start(); });
  if (!sync.isLoggedIn(state.settings)) return startFirstRun();
  if (state.settings.pinHash) return showLock(start);
  start();
}
boot();
