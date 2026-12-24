// 【Claude（Anthropic）制作 · 算鱼账 第一阶段】
// app.js —— 启动流程、路由、所有页面
// 一屏一件事；每页都有大「返回」按钮，不靠滑动手势、不靠长按

import {
  h, btn, mount, topBar, section, openLayer, confirmDialog, alertDialog, chooseDialog, textPrompt, numberPrompt,
  pinPrompt, keypad, dateBar, monthBar, toast, undoBar, showError, installGlobal, shareOrDownload, pickFile, pickFiles, copyText, icon,
} from './ui.js';
import {
  formatRM, formatQty, parseQty, parseMoney, lineAmount, sumTotal, typeKey, priceJump,
  todayStr, addDays, monthOf, formatDateCN, weekdayCN, formatMonthCN, formatDateTime, isRestTime, nightOf, greeting,
} from './calc.js';
import { phaseOf, weatherKind, paintSky, WEATHER_NAMES } from './sky.js';
import * as db from './db.js';
import * as boats from './boats.js';
import * as prices from './prices.js';
import * as receipts from './receipts.js';
import * as sync from './sync.js';
import * as ocr from './ocr.js';

const state = {
  settings: null,
  recBoat: null, recMonth: monthOf(todayStr()), // 看记录的筛选
  monBoat: null, monMonth: monthOf(todayStr()), monTab: 'receipts', // 月结的选择
};
const readOnly = () => !!state.settings?.readOnly;
const go = (hash) => { if (location.hash === hash) route(); else location.hash = hash; };
const refreshSettings = async () => { state.settings = await db.getSettings(); };
const objectUrls = [];
const APP_VERSION = 37; // 每次上线跟 sw.js 的 VERSION 一起加 1

// ═════════ 路由 ═════════
// [网址规则, 页面函数, 只读模式下是否禁止]
const routes = [
  [/^#\/home$/, pageHome],
  [/^#\/new$/, pageNewBoat, true],
  [/^#\/new\/([^/]+)$/, pageNewMode, true],
  [/^#\/batch$/, pageBatch, true],
  [/^#\/conflicts$/, pageConflicts, true],
  [/^#\/edit$/, pageEdit, true],
  [/^#\/confirm$/, pageConfirm, true],
  [/^#\/records$/, pageRecords],
  [/^#\/receipt\/([^/]+)$/, pageReceipt],
  [/^#\/trash$/, pageTrash],
  [/^#\/dups$/, pageDups],
  [/^#\/boats$/, pageBoats, true],
  [/^#\/boat\/([^/]+)$/, pageBoat, true],
  [/^#\/item\/([^/]+)$/, pageItem, true],
  [/^#\/monthly$/, pageMonthly],
  [/^#\/settings$/, pageSettings],
  [/^#\/feedback$/, pageFeedback],
];

let routeSeq = 0;
let prevHash = '';
let multiSelecting = false; // 多选删除时暂停背景重画，避免勾一半被冲掉
async function route() {
  const my = ++routeSeq;
  multiSelecting = false;
  document.body.classList.toggle('at-home', (location.hash || '#/home') === '#/home');
  while (objectUrls.length) URL.revokeObjectURL(objectUrls.pop());
  const hash = location.hash || '#/home';
  if (hash !== '#/feedback') prevHash = hash; // 写意见时记下她刚才在哪一页
  for (const [re, fn, blockRO] of routes) {
    const m = re.exec(hash);
    if (!m) continue;
    if (blockRO && readOnly()) return go('#/home');
    // show() 只在还是当前这一页时才画，防止快速换页时旧页面盖掉新页面
    const show = (...nodes) => { if (my === routeSeq) mount(...nodes); };
    try { await fn(show, ...m.slice(1).map(decodeURIComponent)); } catch (e) { showError(e); }
    return;
  }
  go('#/home');
}

let routerStarted = false;
function startRouter() {
  if (!routerStarted) {
    window.addEventListener('hashchange', route);
    // 背景同步完：只更新主页的状态点和黄色提示条，绝不重画她正在用的页面（开单页打一半不会被冲掉）
    window.addEventListener('sync-status', () => {
      paintSyncBar();
      if (location.hash === '#/home') laterIfBusy(route);
    });
    // 她用完选单、对话框、打完字：补上刚才没画的更新
    const catchUp = () => setTimeout(() => { if (pendingRefresh && !busyNow()) { pendingRefresh = null; route(); } }, 0);
    window.addEventListener('layer-closed', catchUp);
    document.addEventListener('focusout', catchUp);
    window.addEventListener('hashchange', () => { pendingRefresh = null; });
    // 登录凭证失效（例如在别处登出了）：回到登录画面，用同一个帐号再登录
    window.addEventListener('need-login', () => { toast('请重新登录', 'error'); showLogin(); });
    // 另一部手机也存了同一张单、内容一模一样：已经自动只留一张，跟她说一声
    window.addEventListener('dups-merged', (e) => {
      const m = e.detail || [];
      toast(m.length === 1 ? `${m[0].boatName} 单号 ${m[0].no} 两部手机都存了，一模一样，已经合成一张` : `${m.length} 张单两部手机都存了，一模一样，已经合成一张`);
    });
    // 两部手机同时改了同一笔：跟她说一声，首页有按钮去选
    window.addEventListener('conflicts-new', () => { toast('两部手机同时改了同一张单，两份都留着，首页可以选要哪一份'); if (location.hash === '#/home' || location.hash === '') route(); });
    routerStarted = true;
    if (!readOnly()) receipts.resolveDups().catch(() => {}); // 以前就存了两次、一模一样的单：也合成一张
    sync.startAutoSync();
    sync.refreshPush().catch(() => {}); // 推送地址换了就重新登记
    boats.clearDemoCode().catch(() => {});
    ocr.resumeQueue(onQueueChange);
  }
  if (!location.hash || location.hash === '#') location.hash = '#/home';
  else route();
}

// 连续同步失败超过 1 小时：顶部黄色提示条（资料都还在手机里，不影响开单）
async function paintSyncBar() {
  const st = await sync.getStatus();
  let bar = document.getElementById('syncbar');
  if (!st.showBar) { bar?.remove(); return; }
  if (!bar) {
    bar = h('div', { id: 'syncbar', class: 'hint syncbar' }, '网络有问题，资料还没传到云端（都还存在手机里，照常开单）');
    document.body.prepend(bar);
  }
}

// 一次拍很多张：背景识别好一张，在待核对页就更新画面
const onQueueChange = () => { if (!multiSelecting && (location.hash === '#/batch' || location.hash === '#/home')) laterIfBusy(route); };
// 她正在用（开着选单、对话框，或正在打字）：背景不要重画，免得画面跳掉
const busyNow = () => !!document.querySelector('.layer') || !!document.activeElement?.matches?.('input, textarea');
let pendingRefresh = null; // 背景有更新但她正在用，等她用完再画
const laterIfBusy = (fn) => { if (busyNow()) pendingRefresh = fn; else fn(); };

// 通用多选删除画面：支持全选、勾选多条、一次确认删除 + 顶部 5 秒撤销
function openMultiDelete({ show, title, unit, items, getId, renderItem, card = false, action = '删除', onConfirm }) {
  multiSelecting = true;
  const picked = new Set();
  const exit = () => { multiSelecting = false; route(); };
  const paint = () => {
    const allPicked = picked.size === items.length && items.length > 0;
    const delBtn = btn([icon('trash'), `${action}选中的（${picked.size} ${unit}）`], async () => {
      if (!picked.size) return;
      const chosen = items.filter((x) => picked.has(getId(x)));
      const done = await onConfirm(chosen);
      if (done) { multiSelecting = false; route(); }
    }, 'danger big');
    delBtn.disabled = !picked.size;
    show(
      topBar(`${title}（已选 ${picked.size} ${unit}）`, exit),
      h('div', { class: 'stack' },
        h('div', { class: 'row2' },
          btn(allPicked ? '取消全选' : '全选', () => {
            if (allPicked) picked.clear(); else items.forEach((x) => picked.add(getId(x)));
            paint();
          }, 'plain'),
          btn('取消', exit, 'plain')),
        items.map((x) => {
          const id = getId(x);
          const on = picked.has(id);
          const toggle = () => { on ? picked.delete(id) : picked.add(id); paint(); };
          const box = h('span', { class: 'pick-box' + (on ? ' on' : '') }, on ? icon('check') : null);
          return card
            ? h('button', { type: 'button', class: 'pick-card stack' + (on ? ' on' : ''), onclick: toggle }, ...renderItem(x, box))
            : h('button', { type: 'button', class: 'pick-row' + (on ? ' on' : ''), onclick: toggle }, box, ...renderItem(x));
        })),
      h('div', { class: 'bottom-bar' }, delBtn));
  };
  paint();
}

// ═════════ 启动 ═════════
// ═════════ 天空：时段 + 天气 ═════════
// 按手机时间换背景（日出、早上、中午、下午、傍晚、日落、晚上），按所在地方的天气加云、雨、打雷
// 每分钟看一次时间，切回 App 也看一次；天气 20 分钟问一次（要登录、有网络；拿不到就当晴天）
let weather = null; // { at, code, temp, rain, cloud, sunrise, sunset, src }
const freshWeather = () => (weather && Date.now() - weather.at < 3 * 3600e3 ? weather : null);
const weatherText = () => {
  const w = freshWeather();
  return w ? `　${WEATHER_NAMES[weatherKind(w.code, w.rain)]}${w.temp != null ? ` ${Math.round(w.temp)}°` : ''}` : '';
};
function applyTheme() {
  const w = freshWeather();
  const changed = paintSky(phaseOf(new Date(), weather?.sunrise, weather?.sunset), w ? weatherKind(w.code, w.rain) : 'clear');
  if (changed && location.hash === '#/home') route(); // 主页的问候语跟着换
}

// 手机定位：四舍五入到约 1 公里（雷达看雨要准到这样），只存在这台手机；云端给天气网站时只给约 10 公里
const getPlace = () => new Promise((res, rej) => navigator.geolocation
  ? navigator.geolocation.getCurrentPosition((p) => res({ lat: Math.round(p.coords.latitude * 100) / 100, lon: Math.round(p.coords.longitude * 100) / 100 }), rej, { enableHighAccuracy: false, maximumAge: 3600e3, timeout: 15000 })
  : rej(new Error('no geolocation')));
// 在设定里按过「用手机定位」才用；已经允许过就顺便更新位置（不会再问），没有就用上次存的
async function weatherPlace() {
  const saved = state.settings?.weatherGeo;
  if (!saved) return null;
  let granted = false;
  try { granted = (await navigator.permissions.query({ name: 'geolocation' })).state === 'granted'; } catch { /* 旧手机没有这个 */ }
  if (!granted) return saved;
  const p = await getPlace().catch(() => null);
  if (p && (p.lat !== saved.lat || p.lon !== saved.lon)) { await db.saveSettings({ weatherGeo: p }); await refreshSettings(); }
  return p || saved;
}
async function refreshWeather(force = false) {
  if (!force && weather && Date.now() - weather.at < 10 * 60000) return; // 雨来得快，10 分钟看一次
  if (!state.settings?.session || !navigator.onLine) return;
  try {
    const w = await sync.post('/weather', (await weatherPlace()) || {}, 15000);
    weather = { code: w.code, temp: w.temp, rain: w.rain, cloud: w.cloud, sunrise: w.sunrise, sunset: w.sunset, src: w.src, at: Date.now() };
    await db.setMeta('weather', weather);
  } catch { return; }
  applyTheme();
  document.querySelectorAll('.wx').forEach((el) => { el.textContent = weatherText(); });
}

// 晚上 9 点以后打开主页：提醒休息，每晚只提醒一次；不挡着她，按一下就关
async function maybeRemindRest() {
  if (!isRestTime() || document.querySelector('.layer')) return;
  const night = nightOf();
  if ((await db.getMeta('restReminded')) === night) return;
  await db.setMeta('restReminded', night);
  const close = openLayer([
    h('div', { class: 'rest-moon' }, icon('moon')),
    h('h2', { class: 'dlg-title' }, '很晚了，该休息了'),
    h('p', { class: 'dlg-text' }, '今天辛苦了！资料都存好了，明天再算也可以。'),
    btn('好，我去休息', () => { close(); toast('晚安，好好睡'); }, 'primary big'),
    btn('还有一点要做', () => close(), 'plain'),
  ], { keep: true });
}

async function boot() {
  applyTheme();
  setInterval(applyTheme, 60000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') applyTheme(); });
  installGlobal();
  if ('serviceWorker' in navigator) {
    const hadOld = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('./sw.js').catch(() => {});
    // 新版本装好了：在安全的页面马上换新版；开单、核对时不打断，回主页再换
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadOld) return; // 第一次装，不用重开
      const safe = () => !document.querySelector('.layer') && !/^#\/(edit|confirm|batch)/.test(location.hash)
        && ![...document.querySelectorAll('input')].some((i) => i.value) && !document.querySelector('.spinner');
      if (safe()) return location.reload();
      window.addEventListener('hashchange', () => { if (safe()) location.reload(); });
    });
  }
  navigator.storage?.persist?.().catch(() => {}); // 请浏览器不要自动清掉资料
  try {
    await db.openDB();
    await refreshSettings();
    weather = (await db.getMeta('weather').catch(() => null)) || null;
    applyTheme();
    refreshWeather();
    setInterval(() => refreshWeather(), 5 * 60000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshWeather(); });
  } catch (e) {
    console.error(e);
    return mount(h('p', { class: 'big-text' }, '这台手机打不开资料库。请用 Chrome（安卓）或 Safari（苹果）打开。'));
  }
  if (!sync.isLoggedIn(state.settings)) return startFirstRun();
  if (state.settings.pinHash) return showLock(afterUnlock);
  afterUnlock();
}

function afterUnlock() {
  db.maybeAutoBackup().catch((e) => console.error(e));
  startRouter();
}

// ═════════ 首次打开 ═════════
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;

async function startFirstRun() {
  if (isIOS() && !isStandalone() && !(await db.getMeta('iosGuideDone'))) return showIOSGuide();
  showLogin();
}

// iPhone：Safari 里和主屏幕上的资料是分开存的，一定要先装好再开始记账
function showIOSGuide() {
  mount(
    h('h1', { class: 'title' }, '请先把「算鱼账」放到主屏幕'),
    h('ol', { class: 'guide' },
      h('li', null, '点屏幕下面的「分享」按钮（方框里有个向上的箭头）'),
      h('li', null, '在出来的选单里找「添加到主屏幕」，点它'),
      h('li', null, '右上角点「添加」'),
      h('li', null, '回到手机桌面，点「算鱼账」图标打开')),
    h('div', { class: 'hint', style: 'margin:20px 0' }, '一定要从桌面的图标打开。在这个网页里记的账，装好之后会看不到。'),
    btn('先不装，直接用', async () => {
      const ok = await confirmDialog({ title: '真的不装吗？', text: '在这里记的账，以后装到主屏幕后会看不到。', ok: '我知道，直接用', cancel: '回去安装', danger: true });
      if (!ok) return;
      await db.setMeta('iosGuideDone', 1);
      showLogin();
    }, 'plain'));
}

// ═════════ 登录（Google，或手机号/用户名 + 密码）═════════
// 打开 App → 登录（只要一次，之后一直保持登录）→ 主页
async function showLogin() {
  const box = h('div', { class: 'gbtn' });
  const msg = h('div', { class: 'stack' });
  mount(
    h('img', { src: 'icon-192.png', class: 'login-logo', alt: '' }),
    h('h1', { class: 'title app-name' }, '算鱼账'),
    h('p', { class: 'big-text' }, '请登录'),
    box, msg,
    btn('用手机号或用户名登录', () => showPasswordLogin('login'), 'big'),
    h('p', { class: 'dlg-text', style: 'margin-top:24px' }, '只要登录一次，之后打开就直接进去。换手机时用同一个帐号登录，资料会自动拿回来。'));
  try {
    await sync.renderGoogleButton(box, (credential) => afterLogin('google', { credential }, msg));
  } catch {
    box.replaceChildren(h('div', { class: 'hint red' }, '要连上网才能用 Google 登录'));
  }
}

// 手机号/用户名 + 密码的输入框（登录、注册、设定、确认身份共用）
function passwordFields({ name = '', twice = false } = {}) {
  const nameIn = h('input', { type: 'text', class: 'big-input', placeholder: '手机号或用户名', maxlength: '30', autocomplete: 'username', autocapitalize: 'off' });
  nameIn.value = name;
  const pw = () => h('input', { type: 'password', class: 'big-input', maxlength: '64', autocomplete: twice ? 'new-password' : 'current-password' });
  const pw1 = pw();
  const pw2 = twice ? pw() : null;
  pw1.placeholder = twice ? '密码（6 个字以上）' : '密码';
  if (pw2) pw2.placeholder = '再输入一次密码';
  const showBtn = btn('显示密码', () => {
    const show = pw1.type === 'password';
    for (const el of [pw1, pw2]) if (el) el.type = show ? 'text' : 'password';
    showBtn.textContent = show ? '隐藏密码' : '显示密码';
  }, 'plain');
  return {
    nodes: [nameIn, pw1, pw2, showBtn],
    // 回传 { name, password } 或错误文字
    read() {
      const n = nameIn.value.trim();
      if (!n) return '请输入手机号或用户名';
      if (!pw1.value) return '请输入密码';
      if (twice && pw1.value.length < 6) return '密码要 6 个字以上';
      if (twice && pw1.value !== pw2.value) return '两次密码不一样，请再输入一次';
      return { name: n, password: pw1.value };
    },
  };
}

function showPasswordLogin(mode) {
  const reg = mode === 'register';
  const f = passwordFields({ twice: reg });
  const msg = h('div', { class: 'stack' });
  const submit = () => {
    const v = f.read();
    if (typeof v === 'string') return msg.replaceChildren(h('div', { class: 'hint red' }, v));
    afterLogin(reg ? 'register' : 'password', v, msg);
  };
  mount(
    h('h1', { class: 'title' }, reg ? '开一个新帐号' : '用手机号或用户名登录'),
    reg ? h('p', { class: 'dlg-text' }, '建议直接用手机号，比较不会忘。不会发短信。') : null,
    h('div', { class: 'stack' },
      ...f.nodes, msg,
      btn(reg ? '开帐号' : '登录', submit, 'primary big'),
      reg ? btn('我已经有帐号，去登录', () => showPasswordLogin('login'), 'plain')
        : btn('我还没有帐号，开一个新的', () => showPasswordLogin('register'), 'plain'),
      btn([icon('back'), '返回'], showLogin, 'plain'),
      reg ? null : h('p', { class: 'dlg-text' }, '忘记密码：在已经登录的手机，到「设定」→「帐号」改密码。')));
}

// 登录回来的帐号是不是这台手机原来那本账（没登录过的手机一律算是）
function sameAccount(out) {
  const s = state.settings || {};
  if (s.account) return out.account === s.account;
  if (s.email) return !!out.email && out.email === s.email; // 旧版只记了 email
  return true;
}

async function afterLogin(kind, body, msg) {
  msg.replaceChildren(h('div', { class: 'spinner' }), h('p', { class: 'big-text' }, '正在登录…'));
  let out;
  try {
    out = await sync.authenticate(kind, body);
  } catch (e) {
    msg.replaceChildren(h('div', { class: 'hint red' }, e.userMessage || '登录没有成功，请检查网络再试一次'));
    return;
  }
  if (!sameAccount(out)) {
    // 被登出后换了别的帐号登录：这台手机的资料是原来那本账的，不能混进去
    await sync.discardSession(out);
    const who = state.settings.loginName || state.settings.email || '原来的帐号';
    msg.replaceChildren(h('div', { class: 'hint red' }, `这台手机的资料属于「${who}」，请用那个帐号登录。`));
    return;
  }
  const fresh = !state.settings?.account && !state.settings?.email;
  await sync.useSession(out);
  await refreshSettings();
  await setUpAccount(fresh);
}
// 登录后：以前用家庭码记的账跟着搬进帐号；拿回这个帐号在云端的资料；全新的帐号放示范渔船
// fresh = 这台手机以前没登录过任何帐号。只有这时才把手机里已有的资料当成新的传上去；
// 同一个帐号重新登录（例如登录过期）不能重置，不然每一笔都会变成「两台手机改了同一笔」
async function setUpAccount(fresh) {
  if (fresh) await db.resetSyncState();
  const status = h('p', { class: 'big-text' }, '正在拿回这个帐号的资料…');
  mount(h('h1', { class: 'title' }, '登录成功'), h('div', { class: 'spinner' }), status, h('p', { class: 'dlg-text' }, '请不要关掉算鱼账'));
  let photos = 0;
  try {
    photos = (await sync.restore((what, n, total) => {
      status.textContent = what === '资料' ? `正在拿回资料…（${n} 笔）` : `照片恢复中 ${n} / ${total}`;
    })).photos;
  } catch (e) {
    console.error(e);
    await alertDialog(e.userMessage || '现在连不上云端，资料会在有网时自动拿回。');
  }
  if (!(await boats.listBoats(true)).length) await boats.seedDemo();
  const c = await db.countLocal();
  if (c.receipts) await alertDialog(`这个帐号有 ${c.receipts} 张单、${photos} 张照片，都拿回来了。`, { title: '好了' });
  startRouter();
  go('#/home');
  if (!(await db.getMeta('tutorialDone'))) showTutorial(); // 第一次用：看一下怎么用
}

// ═════════ 使用教程（4 页，第一次登录后跳出；设定页可以再看）═════════
const TUTORIAL = [
  ['plus', '开一张单', '主页按「开新单」→ 选渔船 → 拍照或手动输入 → 对一对纸单 → 保存。'],
  ['receipt', '价钱会自己记住', '同一艘船、同一条鱼，上次填的单价下次自动带出来。红色的格子要点开填。'],
  ['calendar', '看记录和月结', '「看记录」看每一张单；「月结」看这个月一共多少钱，可以复制发给别人。'],
  ['pencil', '不好用就说', '主页最下面「哪里不好用？写下来」，写了我们就会看到。'],
];
function showTutorial() {
  let i = 0;
  const box = h('div', { class: 'tut stack' });
  const finish = () => { db.setMeta('tutorialDone', 1).catch(() => {}); close(); };
  const paint = () => {
    const [ic, title, text] = TUTORIAL[i];
    const last = i === TUTORIAL.length - 1;
    box.replaceChildren(
      h('div', { class: 'tut-step' }, `怎么用（${i + 1} / ${TUTORIAL.length}）`),
      h('div', { class: 'tut-icon' }, icon(ic)),
      h('h2', { class: 'tut-title' }, title),
      h('p', { class: 'tut-text' }, text),
      h('div', { class: 'tut-dots' }, TUTORIAL.map((_, k) => h('span', { class: k === i ? 'on' : '' }))),
      btn(last ? [icon('check'), '开始用'] : ['下一步', icon('next')], () => { if (last) finish(); else { i++; paint(); } }, 'primary big'),
      i > 0 ? btn([icon('back'), '上一步'], () => { i--; paint(); }, 'plain') : btn('跳过', finish, 'plain'));
  };
  const close = openLayer([box], { full: true, keep: true });
  paint();
}

// 再登录一次确认是本人（关闭只读模式、忘记应用锁密码时用）：Google 或手机号/用户名都可以
function confirmIdentity(title) {
  return new Promise((res) => {
    let done = false;
    const box = h('div', { class: 'gbtn' });
    const msg = h('div', { class: 'stack' });
    const f = passwordFields({ name: state.settings?.loginName || '' });
    const finish = (v) => { if (done) return; done = true; close(); res(v); };
    const check = async (kind, body) => {
      msg.replaceChildren(h('div', { class: 'spinner' }));
      try {
        const out = await sync.authenticate(kind, body);
        await sync.discardSession(out);
        if (sameAccount(out)) return finish(true);
        msg.replaceChildren(h('div', { class: 'hint red' }, '这不是这台手机登录的帐号'));
      } catch (e) {
        msg.replaceChildren(h('div', { class: 'hint red' }, e.userMessage || '确认没有成功，请检查网络再试一次'));
      }
    };
    const close = openLayer([
      h('h2', { class: 'dlg-title' }, title),
      h('p', { class: 'dlg-text' }, '请用这台手机登录的帐号再登录一次确认'),
      box,
      ...f.nodes,
      btn('用密码确认', () => { const v = f.read(); if (typeof v === 'string') msg.replaceChildren(h('div', { class: 'hint red' }, v)); else check('password', v); }, 'primary'),
      msg,
      btn('取消', () => finish(false), 'plain'),
    ], { onClose: () => { if (!done) { done = true; res(false); } } });
    sync.renderGoogleButton(box, (credential) => check('google', { credential }))
      .catch(() => box.replaceChildren());
  });
}

// 输入口令（字会遮住，可以按「显示」）；取消回传 null
function askSecret(title) {
  return new Promise((res) => {
    let done = false;
    const input = h('input', { type: 'password', class: 'big-input', maxlength: '128', autocomplete: 'off', placeholder: '口令' });
    const finish = (v) => { if (done) return; done = true; close(); res(v); };
    const show = btn('显示', () => { input.type = input.type === 'password' ? 'text' : 'password'; show.textContent = input.type === 'password' ? '显示' : '遮住'; }, 'plain');
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(input.value || null); });
    const close = openLayer([
      h('h2', { class: 'dlg-title' }, title), input, show,
      h('div', { class: 'row2' }, btn('取消', () => finish(null), 'plain'), btn('确定', () => finish(input.value || null), 'primary')),
    ], { onClose: () => { if (!done) { done = true; res(null); } } });
    setTimeout(() => input.focus(), 60);
  });
}

// 设定（或改）这本账的手机号/用户名和密码
async function editLogin() {
  await new Promise((res) => {
    const f = passwordFields({ name: state.settings?.loginName || '', twice: true });
    const msg = h('div', { class: 'stack' });
    let close;
    const save = async () => {
      const v = f.read();
      if (typeof v === 'string') return msg.replaceChildren(h('div', { class: 'hint red' }, v));
      msg.replaceChildren(h('div', { class: 'spinner' }));
      try {
        const out = await sync.setLogin(v.name, v.password);
        close();
        await alertDialog(`好了。以后可以用「${out.loginName}」和这个密码登录。`, { title: '已设定' });
      } catch (e) {
        msg.replaceChildren(h('div', { class: 'hint red' }, e.userMessage || '没有成功，请检查网络再试一次'));
      }
    };
    close = openLayer([
      h('h2', { class: 'dlg-title' }, '手机号或用户名登录'),
      h('p', { class: 'dlg-text' }, '设好后，别的手机可以用这个手机号或用户名加密码，登录同一本账。建议直接用手机号。'),
      ...f.nodes, msg,
      btn('保存', save, 'primary'),
      btn('取消', () => close(), 'plain'),
    ], { onClose: res });
  });
}

// ═════════ 应用锁 ═════════
async function hashPin(pin, salt) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pin));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}
const randomSalt = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

function showLock(onOk) {
  let pin = '';
  const dots = h('div', { class: 'pin-dots' });
  const paint = () => { dots.textContent = '●'.repeat(pin.length) + '○'.repeat(4 - pin.length); };
  const check = async () => {
    const s = state.settings;
    if ((await hashPin(pin, s.pinSalt)) === s.pinHash) return onOk();
    pin = '';
    paint();
    toast('密码不对，再试一次', 'error');
  };
  paint();
  mount(
    h('h1', { class: 'title' }, '请输入密码'), dots,
    keypad((k) => {
      if (k === 'back') pin = pin.slice(0, -1);
      else if (k === 'clear') pin = '';
      else if (/^\d$/.test(k) && pin.length < 4) pin += k;
      paint();
      if (pin.length === 4) setTimeout(check, 150);
    }, { dot: false }),
    h('div', { style: 'margin-top:24px' }, btn('忘记密码？再登录一次打开', async () => {
      if (!(await confirmIdentity('忘记密码'))) return alertDialog('要用这台手机登录的那个帐号才行');
      await db.saveSettings({ pinHash: null, pinSalt: null });
      await refreshSettings();
      await alertDialog('已经打开，应用锁也关掉了。要的话可以到「设定」重新开。');
      onOk();
    }, 'plain')));
}

// ═════════ 主页 ═════════
async function pageHome(show) {
  const [st, all] = await Promise.all([sync.getStatus(), receipts.listReceipts()]);
  const dot = { synced: 'green', pending: 'yellow', offline: 'grey' }[st.state];
  const label = st.state === 'synced' ? '已同步' : st.state === 'pending' ? `待同步 ${st.pending} 笔` : '离线';
  const ro = readOnly();
  const queue = ro ? [] : await ocr.getQueue();
  const today = todayStr();
  const todays = all.filter((r) => r.date === today);
  const monthTotal = all.filter((r) => monthOf(r.date) === monthOf(today)).reduce((s, r) => s + r.totalCents, 0);
  const dupCount = (await receipts.listDupGroups()).length;
  const confCount = ro ? 0 : (await db.listConflicts()).length;
  const tile = (ic, text, hash) => btn([icon(ic, 'tile-icon'), h('span', null, text)], () => go(hash), 'home-tile');
  show(
    h('header', { class: 'home-head' },
      h('div', null,
        h('h1', { class: 'app-name' }, '算鱼账'),
        h('div', { class: 'home-date' }, `${greeting()}　${formatDateCN(today)}　${weekdayCN(today)}`),
        // 同步状态：小小一行，不挡天上的太阳月亮；点一下马上同步
        h('button', {
          type: 'button', class: 'status',
          onclick: async () => {
            if ((await sync.syncNow()) === 'disabled') toast('现在资料只存在这台手机里');
            route();
          },
        }, h('span', { class: 'dot ' + dot }), label),
        h('span', { class: 'wx' }, weatherText()))),
    queue.length ? btn([icon('camera'), `还有 ${queue.length} 张照片没核对`, icon('next')], () => go('#/batch'), 'queue-btn') : null,
    dupCount ? btn([icon('receipt'), `有 ${dupCount} 张单存了两次，现在只算一次钱，请选留哪张`, icon('next')], () => go('#/dups'), 'queue-btn') : null,
    confCount ? btn([icon('alert'), `有 ${confCount} 笔两部手机同时改了，请看一下要哪一份`, icon('next')], () => go('#/conflicts'), 'queue-btn') : null,
    ro ? h('div', { class: 'hint' }, '只读模式：只能看，不能改') : null,
    isRestTime() ? h('div', { class: 'rest-note' }, icon('moon'), '很晚了，不要工作了，早点休息吧') : null,
    h('button', { type: 'button', class: 'summary-card', onclick: () => { state.recBoat = null; state.recMonth = monthOf(today); go('#/records'); } },
      h('div', { class: 'sum-label' }, `今天 ${todays.length} 张单`),
      h('div', { class: 'sum-big' }, h('small', null, 'RM '), formatRM(todays.reduce((s, r) => s + r.totalCents, 0))),
      h('div', { class: 'sum-sub' }, `这个月总共 RM ${formatRM(monthTotal)}`)),
    ro ? null : btn([icon('plus', 'big-icon'), '开新单'], () => go('#/new'), 'primary home-main'),
    h('div', { class: 'home-grid' },
      tile('receipt', '看记录', '#/records'),
      tile('calendar', '月结', '#/monthly'),
      ro ? null : tile('boat', '渔船管理', '#/boats'),
      tile('settings', '设定', '#/settings')),
    btn([icon('pencil'), '哪里不好用？写下来'], () => go('#/feedback'), 'plain home-link'));
  maybeRemindRest();
}

// ═════════ 开新单 ═════════
async function pageNewBoat(show) {
  const old = await receipts.loadDraft();
  if (old) return go(draftPage(old)); // 上次没做完的单，直接接着做
  const list = await boats.listBoats(false);
  if (!list.length) {
    return show(topBar('开新单', () => go('#/home')),
      h('p', { class: 'big-text' }, '还没有渔船。'), btn('去新增渔船', () => go('#/boats'), 'primary'));
  }
  const last = state.settings?.lastBoatId;
  show(
    topBar('开新单', () => go('#/home')),
    h('p', { class: 'step' }, '第 1 步：这张单是哪艘船的？'),
    h('div', { class: 'stack' }, list.map((b) =>
      btn([icon('boat'), h('span', { class: 'grow' }, b.name), b.id === last ? h('span', { class: 'tag green' }, '上次') : null, icon('next')], () => go('#/new/' + b.id), 'boat-btn' + (b.id === last ? ' last' : ''))),
      ocr.isAvailable() ? h('div', { style: 'margin-top:24px' }, btn([icon('image'), '一次拍很多张单（可以不同船）'], () => go('#/batch'), 'plain')) : null));
}

async function pageNewMode(show, boatId) {
  const b = await boats.getBoat(boatId);
  if (!b || b.deleted) return go('#/new');
  const take = async (capture) => {
    if (!ocr.isAvailable()) return alertDialog('拍照识别还没设定好，请先用「手动输入」。');
    const file = await pickFile('image/*', capture);
    if (file) runOcr(b, file);
  };
  show(
    topBar(b.name, () => go('#/new')),
    h('p', { class: 'step' }, '第 2 步：怎么输入？'),
    h('div', { class: 'hint photo-tip', style: 'margin-bottom:12px' }, '拍照时把单据放平，光线要够，拍到整张'),
    h('div', { class: 'row2 mode' },
      btn([icon('camera', 'mode-icon'), '拍照算'], () => take('environment'), 'primary'),
      btn([icon('pencil', 'mode-icon'), '手动输入'], () => startManualDraft(b), 'plain')),
    ocr.isAvailable() ? h('div', { style: 'margin-top:12px' },
      btn([icon('image'), '从相册选这张单的照片'], () => take(), 'plain')) : null);
}

// 手动输入这条路永远保留；识别失败时把已存好的照片一起挂上
async function startManualDraft(b, photoId = null) {
  const d = await receipts.newDraft(b, 'manual', photoId);
  if (photoId) { d.dateUnset = true; d.shotDate = await ocr.photoShotDate(photoId); } // 对着照片输入：照片是哪天的单不知道，要她选
  await receipts.saveDraft(d);
  go('#/edit');
}

// 压缩 → 存照片 → 识别 → 草稿 → 核对页；任何一步失败都转手动，绝不卡住
async function runOcr(b, file) {
  const close = openLayer([h('div', { class: 'spinner' }), h('p', { class: 'big-text' }, '正在看单据…'), h('p', { class: 'dlg-text' }, '最多等 20 秒')]);
  let photoId = null;
  try {
    const img = await ocr.compressImage(file);
    photoId = await ocr.savePhoto(img);
    const items = await boats.listItems(b.id);
    const { lines, meta, raw } = await ocr.recognize(img.blob, items);
    const draft = await ocr.toDraft(b, photoId, lines, meta);
    await ocr.measureDraft(draft, raw).catch(() => {});
    if (meta.boat && !boats.boatMatchesText(b, meta.boat)) {
      if (!b.code) await boats.setBoatCode(b.id, meta.boat).catch(() => {});
      else draft.boatOnSlip = meta.boat;
    }
    if (meta.style && b.slipStyle?.auto !== 0) await boats.setSlipStyle(b.id, { ...meta.style, auto: 1 }).catch(() => {});
    await receipts.saveDraft(draft);
    await autoDateByNo(draft).catch(() => false);
    close();
    go('#/confirm');
  } catch (e) {
    console.error(e);
    close();
    mount(
      h('h1', { class: 'title' }, '识别不到，请手动输入'),
      e.userMessage ? h('div', { class: 'hint' }, e.userMessage) : null,
      h('p', { class: 'big-text' }, photoId ? '照片已经存好，会挂在这张单上，可以对着照片输入。' : '可能是没网，或者照片看不清。'),
      h('div', { class: 'stack' },
        btn([icon('pencil'), '手动输入'], () => startManualDraft(b, photoId), 'primary big'),
        btn('再拍一次', async () => { const f = await pickFile('image/*', 'environment'); if (f) runOcr(b, f); else route(); }, 'plain big')));
  }
}

// ═════════ 一次拍很多张 ═════════
// 拍好的照片马上存进手机、排进待核对清单，背景一张张识别（不知道是哪艘船，所以用全部渔船的鱼名去认）
// 核对时才选船，再按那艘船的鱼名表对应；保存后从清单拿掉。照片永远留着
// 核对排队里认好的一张：认出船就直接开，认不出才问是哪艘船
async function reviewQueued(q) {
  const old = await receipts.loadDraft();
  if (old) {
    await alertDialog('还有一张单没做完，先把那张保存或放弃。');
    return go(draftPage(old));
  }
  const everyBoat = await boats.listBoats(true);
  const list = everyBoat.filter((x) => x.active);
  const last = state.settings?.lastBoatId;
  const meta = q.raw ? ocr.slipMeta(q.raw) : {};
  let b = meta.boat ? boats.findBoatByText(everyBoat, meta.boat) : null; // 停用的船也认：船不卖了，旧单还是会拿来
  if (b) toast(b.active ? `单上写「${meta.boat}」→ ${b.name}` : `单上写「${meta.boat}」→ ${b.name}（已停用，这张旧单照样记在它名下）`);
  else {
    const NEW = '\u0000new';
    const options = list.map((x) => ({ label: x.name, value: x.id, mark: !meta.boat && x.id === last }));
    if (meta.boat) options.unshift({ label: `＋ 新增船「${meta.boat}」`, value: NEW, mark: true });
    const boatId = await chooseDialog({ title: meta.boat ? `单上写「${meta.boat}」，是哪艘船？` : '这张单是哪艘船的？', options });
    if (!boatId) return;
    try {
      if (boatId === NEW) {
        b = await boats.addBoat(meta.boat);
        await boats.setBoatCode(b.id, meta.boat);
        b = await boats.getBoat(b.id);
      } else {
        b = list.find((x) => x.id === boatId);
        // 记住：下次单上写这个就直接认出这艘船
        if (meta.boat && !boats.boatMatchesText(b, meta.boat)) { await boats.setBoatCode(b.id, meta.boat); toast(`记住了：单上写「${meta.boat}」就是 ${b.name}`); }
      }
    } catch (e) { return showError(e); }
  }
  let d;
  try {
    d = await ocr.toDraft(b, q.photoId, ocr.validateOcr(q.raw, await boats.listItems(b.id)), ocr.slipMeta(q.raw));
    await ocr.measureDraft(d, q.raw).catch(() => {});
  } catch {
    d = await receipts.newDraft(b, 'manual', q.photoId); // 认出来的东西不能用，就手动对着照片输入
    d.dateUnset = true;
    d.shotDate = await ocr.photoShotDate(q.photoId);
  }
  if (meta.style && b.slipStyle?.auto !== 0) await boats.setSlipStyle(b.id, { ...meta.style, auto: 1 }).catch(() => {});
  await receipts.saveDraft(d);
  await autoDateByNo(d).catch(() => false);
  go(draftPage(d));
}

async function pageBatch(show) {
  const queue = await ocr.getQueue();
  const addFiles = async (files) => {
    if (!files.length) return;
    const close = openLayer([h('div', { class: 'spinner' }), h('p', { class: 'big-text' }, `正在存照片…（${files.length} 张）`)]);
    try {
      for (const f of files) await ocr.addToQueue(await ocr.savePhoto(await ocr.compressImage(f)));
    } catch (e) {
      showError(e);
    } finally {
      close();
    }
    ocr.processQueue(onQueueChange);
    route();
  };
  const review = reviewQueued;
  const remove = async (q) => {
    const ok = await confirmDialog({ title: '从清单拿掉这张照片？', text: '照片还是会存在手机里，只是不用开单。', ok: '拿掉', danger: true });
    if (!ok) return;
    await ocr.removeFromQueue(q.photoId);
    undoBar('已拿掉这张照片', async () => { await ocr.addToQueue(q.photoId, q); route(); });
    route();
  };
  const label = { waiting: '排队等认…', working: '正在认…', done: '认好了，请核对', failed: '认不出来，请手动输入' };
  const entries = [];
  for (const q of queue) entries.push({ q, url: await photoUrl(q.photoId) });
  const startMulti = () => openMultiDelete({
    show, title: '多选拿掉', unit: '张', action: '拿掉', card: true,
    items: entries, getId: (x) => x.q.photoId,
    renderItem: ({ q, url }, box) => [
      h('div', { class: 'pick-head' }, box, h('span', { class: 'grow' }, label[q.status] || '')),
      url ? h('img', { src: url, class: 'thumb', alt: '单据照片' }) : null,
    ],
    onConfirm: async (chosen) => {
      const ok = await confirmDialog({ title: `从清单拿掉选中的 ${chosen.length} 张照片？`, text: '照片还是会存在手机里，只是不用开单。', ok: '拿掉', danger: true });
      if (!ok) return false;
      await ocr.removeManyFromQueue(chosen.map((x) => x.q.photoId));
      undoBar(`已拿掉 ${chosen.length} 张照片`, async () => { await ocr.addManyToQueue(chosen.map((x) => x.q)); route(); });
      return true;
    },
  });
  const rows = entries.map(({ q, url }) => h('div', { class: 'card stack' },
    url ? h('button', { type: 'button', class: 'thumb-btn', onclick: () => showPhoto(url) }, h('img', { src: url, class: 'thumb', alt: '单据照片' })) : null,
    h('div', { class: 'hint' + (q.status === 'failed' ? ' red' : '') }, label[q.status] || ''),
    q.error ? h('p', null, q.error) : null,
    q.status === 'done' ? btn('核对这张', () => review(q), 'primary big') : null,
    q.status === 'failed' || q.status === 'waiting' ? btn([icon('pencil'), '对着照片手动输入'], () => review({ ...q, raw: null }), q.status === 'failed' ? 'primary' : 'plain') : null,
    q.status === 'failed' ? btn('再认一次', async () => { await ocr.retryQueue(q.photoId); ocr.processQueue(onQueueChange); route(); }, 'plain') : null,
    btn('从清单拿掉', () => remove(q), 'danger-outline')));
  show(
    topBar('一次拍很多张', () => go('#/home')),
    h('div', { class: 'stack' },
      h('div', { class: 'hint photo-tip' }, '把单据放平，光线要够，拍到整张'),
      h('div', { class: 'row2' },
        btn([icon('camera', 'mode-icon'), '连续拍'], () => burstCamera(onQueueChange, async () => { const f = await pickFile('image/*', 'environment'); if (f) addFiles([f]); }), 'primary mode-big'),
        btn([icon('image', 'mode-icon'), '从相册选'], async () => addFiles(await pickFiles('image/*')), 'plain mode-big')),
      h('p', { class: 'big-text' }, queue.length ? `还有 ${queue.length} 张要核对` : '拍好的单会排在这里，一张张核对'),
      queue.length > 1 ? btn([icon('trash'), '多选拿掉'], startMulti, 'danger-outline') : null,
      rows));
}

// ═════════ 连续拍 ═════════
// App 里自己开相机：按一下拍一张，马上存进清单、开始认，不用每张都回到 App 再按「拍照」
// 手机不给开相机（太旧 / 不允许）→ fallback() 用原来的一次拍一张
async function burstCamera(onChange, fallback) {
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
  const countEl = h('div', { class: 'cam-count' }, '已经拍了 0 张');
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
        ocr.processQueue(onChange);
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
  const close = openLayer([h('div', { class: 'cam' },
    video,
    h('div', { class: 'cam-frame' }),
    flash,
    h('div', { class: 'cam-top' }, countEl, torch, h('div', { class: 'cam-hint' }, '把整张单放进框里，按白色圆按钮拍')),
    h('div', { class: 'cam-bottom' },
      thumb,
      h('button', { type: 'button', class: 'cam-shutter', 'aria-label': '拍这张', onclick: shoot }),
      btn('拍好了', async () => { await saving; close(); }, 'primary cam-done')))],
  { full: true, keep: true, onClose: () => { stream.getTracks().forEach((t) => t.stop()); if (thumb.src) URL.revokeObjectURL(thumb.src); onChange(); } });
}

// 看大图：可以放大，手机上也可以两指放大
function showPhoto(url) {
  const img = h('img', { src: url, class: 'photo-big', alt: '单据照片' });
  const close = openLayer([
    img,
    h('div', { class: 'row2' }, btn('放大 / 缩小', () => img.classList.toggle('zoom'), 'plain'), btn('关闭', () => close(), 'primary')),
  ], { full: true });
}

async function photoUrl(photoId) {
  const p = photoId ? await db.dbGet('photos', photoId) : null;
  if (!p?.data) return null;
  const url = URL.createObjectURL(new Blob([p.data], { type: p.mime || 'image/jpeg' }));
  objectUrls.push(url);
  return url;
}

// 手动开单页（点鱼名加一行；拍照核对和改旧单直接走 #/confirm 纸单表格）
async function pageEdit(show) {
  const d = await receipts.loadDraft();
  if (!d) return go('#/home');
  if (d.source === 'photo' || d.editingId) return go('#/confirm');
  const items = await boats.listItems(d.boatId, { byUsage: true });
  const save = () => receipts.saveDraft(d).catch(showError); // 每个改动都存草稿

  const totalNum = h('span');
  const linesBox = h('div', { class: 'stack' });
  const linesTitle = h('h2', { class: 'sec' });
  const noBtn = btn('', async () => {
    const v = await numberPrompt({ title: '单号', value: d.no, kind: 'int' });
    if (v === null) return;
    d.no = v;
    paintNo();
    save();
  }, 'small-btn');
  const paintNo = () => { noBtn.replaceChildren(`单号 ${d.no || '（没填）'}`, icon('pencil')); };

  const afterChange = () => { paint(); save(); };

  const delLine = async (i) => {
    const l = d.lines[i];
    const ok = await confirmDialog({
      title: `删掉「${l.itemName}」这一行？`,
      text: `${lineCalc(l)} = RM ${formatRM(l.amountCents)}`,
      ok: '删掉', danger: true,
    });
    if (!ok) return;
    d.lines.splice(i, 1);
    afterChange();
    const draftId = d.draftId;
    undoBar(`已删掉「${l.itemName}」`, async () => {
      const cur = await receipts.loadDraft();
      if (!cur || cur.draftId !== draftId) return;
      cur.lines.splice(Math.min(i, cur.lines.length), 0, l);
      await receipts.saveDraft(cur);
      if (location.hash === '#/edit') route();
    });
  };

  const lineRow = (l, i) => h('div', { class: 'line' },
    h('button', { type: 'button', class: 'line-main', onclick: () => openLineEditor(d, { id: l.itemId, name: l.itemName }, i, afterChange) },
      h('div', { class: 'line-name' }, `${i + 1}. ${l.itemName}`),
      h('div', { class: 'line-calc' }, lineCalc(l)),
      h('div', { class: 'money' }, `RM ${formatRM(l.amountCents)}`)),
    h('button', { type: 'button', class: 'line-del', 'aria-label': '删掉这一行', onclick: () => delLine(i) }, icon('x')));

  function paint() {
    totalNum.textContent = formatRM(sumTotal(d.lines));
    linesTitle.textContent = `已经加的（${d.lines.length} 行）`;
    linesBox.replaceChildren(...(d.lines.length ? d.lines.map(lineRow) : [h('p', { class: 'big-text' }, '点上面的鱼名开始加。')]));
  }

  let editGroup = 'all';
  const plus = btn([icon('plus'), '新鱼名'], async () => {
    const name = await textPrompt({ title: '新鱼名叫什么？' });
    if (!name) return;
    try {
      const it = await boats.addItem(d.boatId, name);
      items.push({ ...it, usageCount: 0, lastUsedAt: 0 });
      editGroup = 'all';
      paintGrid();
      openLineEditor(d, it, null, afterChange);
    } catch (e) { showError(e); }
  }, 'tile plus');
  const editChips = items.length > 9 ? h('div', { class: 'filter-chips' }) : null;
  const grid = h('div', { class: 'grid3' });
  const paintGrid = () => {
    if (editChips) {
      const groups = fishGroups(items);
      editChips.replaceChildren(...groups.map((g) => btn(g.label, () => { editGroup = g.key; paintGrid(); }, 'fchip' + (editGroup === g.key ? ' on' : ''))));
    }
    grid.replaceChildren(...filterFish(items, editGroup, '').map((it) => btn(it.name, () => openLineEditor(d, it, null, afterChange), 'tile')), plus);
  };
  paintGrid();

  const discard = async () => {
    const ok = await confirmDialog({ title: '放弃这张单？', text: '已经加的鱼都会不见。', ok: '放弃', danger: true });
    if (!ok) return;
    const backup = structuredClone(d);
    await receipts.clearDraft();
    undoBar('已放弃这张单', async () => { await receipts.saveDraft(backup); go('#/edit'); });
    go('#/home');
  };

  paintNo();
  const thumbUrl = await photoUrl(d.photoId);
  show(
    h('div', { class: 'sticky-top' },
      h('div', { class: 'edit-head' },
        btn([icon('back'), '返回'], async () => {
          // 新单一行都没加、也没照片：不留草稿，不然下次「开新单」会直接跳进这艘船
          if (!d.lines.length && !d.photoId) await receipts.clearDraft();
          else if (d.lines.length) toast('这张单帮你存着，下次点「开新单」会接着做');
          go('#/home');
        }, 'back'),
        h('div', { class: 'boat-name' }, d.boatName), noBtn),
      d.dateUnset ? datePickBox(d, async () => { await receipts.saveDraft(d); route(); }) : dateBar(d.date, async (v) => { d.date = v; if (await checkDatePrices(d)) paint(); save(); }),
      h('div', { class: 'total' }, h('span', { class: 'total-label' }, '总共'), h('span', { class: 'total-num' }, h('small', null, 'RM '), totalNum))),
    thumbUrl ? h('button', { type: 'button', class: 'thumb-btn', onclick: () => showPhoto(thumbUrl) },
      h('img', { src: thumbUrl, class: 'thumb', alt: '单据照片' }), h('div', null, '点照片看大图')) : null,
    h('h2', { class: 'sec' }, '点鱼名加一行'), editChips, grid, linesTitle, linesBox,
    h('div', { style: 'margin-top:24px' }, btn('放弃这张单', discard, 'danger-outline')),
    h('div', { class: 'bottom-bar' }, btn('核对并保存', () => {
      const errs = receipts.validateDraft(d);
      if (errs.length) return alertDialog(errs[0]);
      go('#/confirm');
    }, 'primary big')));
  paint();
}

// 单上读不到日期：一定要她选。今天、昨天、前天一按就好；照片自己记了拍摄日期的，也给一个按钮当参考
// 单上读不到日期：先自己用单号排（看前后单号的日期）；排得出就直接填上，标出来请她对一下
async function autoDateByNo(d) {
  if (!d?.dateUnset || !d.boatId) return false;
  let extra = [];
  try {
    const boat = await boats.getBoat(d.boatId);
    for (const q of await ocr.getQueue()) {
      if (!q.raw || q.photoId === d.photoId) continue;
      const m = ocr.slipMeta(q.raw);
      if (m.no && m.date && m.boat && boat && boats.boatMatchesText(boat, m.boat)) extra.push({ no: m.no, date: m.date });
    }
  } catch { extra = []; }
  const { prev, next } = await receipts.neighborDates(d.boatId, d.no, d.editingId, extra);
  const g = receipts.guessDateByNo(d.no, prev, next, addDays);
  if (!g) return false;
  d.date = g;
  d.dateUnset = false;
  d.dateFromPhoto = false;
  d.dateByNo = { prev, next, forNo: String(d.no) };
  await checkDatePrices(d);
  await receipts.saveDraft(d);
  return true;
}

function datePickBox(d, onPicked) {
  const picker = h('input', { type: 'date', class: 'hidden-date', tabindex: '-1', 'aria-hidden': 'true' });
  const pick = async (v) => {
    if (!v) return;
    d.date = v;
    d.dateUnset = false;
    d.dateFromPhoto = false;
    d.dateByNo = null;
    await checkDatePrices(d);
    await onPicked();
  };
  picker.addEventListener('change', () => pick(picker.value));
  const today = todayStr();
  const quick = [[today, '今天'], [addDays(today, -1), '昨天'], [addDays(today, -2), '前天']];
  // 按前后单号推日期：单簿的号是按日子排的，前后两张的日期就是这张的范围
  const guess = h('div', { class: 'stack' });
  receipts.neighborDates(d.boatId, d.no, d.editingId).then(({ prev, next }) => {
    const md = (x) => `${x.no} 是 ${formatDateCN(x.date)}`;
    const days = receipts.datesBetween(prev, next, addDays);
    const parts = [];
    if (prev && next) parts.push(h('div', null, `按单号推算：前一张 ${md(prev)}，后一张 ${md(next)}。`));
    else if (prev) parts.push(h('div', null, `前一张单 ${md(prev)}。`));
    else if (next) parts.push(h('div', null, `后一张单 ${md(next)}。`));
    if (days.length === 1) parts.push(btn(`应该是 ${formatDateCN(days[0])}，用这天`, () => pick(days[0])));
    else if (days.length) parts.push(h('div', { class: 'row3' }, ...days.map((v) => btn(formatDateCN(v), () => pick(v), 'plain'))));
    else if (prev && !next) parts.push(btn(`和前一张同一天（${formatDateCN(prev.date)}）`, () => pick(prev.date), 'plain'));
    guess.replaceChildren(...parts);
  }).catch(() => {});
  return h('div', { class: 'hint red stack' },
    h('b', null, '单上读不到日期，这张单是哪一天的？'),
    h('div', null, '请看纸单上写的日期再选，不要直接按今天。'),
    guess,
    d.shotDate ? btn(`照片是 ${formatDateCN(d.shotDate)} 拍的，用这天`, () => pick(d.shotDate), 'plain') : null,
    h('div', { class: 'row3' }, ...quick.map(([v, label]) => btn(`${label}（${Number(v.slice(8))}日）`, () => pick(v), 'plain'))),
    btn([icon('calendar'), '选别的日子'], () => { try { picker.showPicker(); } catch { picker.focus(); picker.click(); } }, 'plain'),
    picker);
}

// 这部手机的名字（设定里可以改）：存单时记下来，修改记录看得出是谁改的
function deviceLabel() {
  const s = state.settings || {};
  if (s.deviceName) return String(s.deviceName).slice(0, 20);
  const ua = navigator.userAgent;
  return /iPhone|iPad/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android 手机' : '电脑';
}

// 保存失败：单号重复的，给她看已经存在的那张单
async function saveFailed(e) {
  if (e instanceof receipts.DuplicateNoError) {
    const ok = await confirmDialog({ title: '单号重复了', text: e.message, ok: '看已经存的那张', cancel: '回去改单号' });
    if (ok) go('#/receipt/' + e.existing.id);
    return;
  }
  showError(e);
}

// 输入一行：大字鱼名、数量、单价（自动带价）、实时金额、大数字键盘
// 需要留意的行写清楚原因
function redReason(l) {
  if (!l.checked && receipts.writtenDiffers(l)) return `单上已经写了 RM ${formatRM(l.writtenAmountCents)}，算出来是 RM ${formatRM(lineAmount(l.qtyMilli, l.priceCents))}，请对一下`;
  if (!l.checked && receipts.partsDiffer(l)) return `单上分开写的 ${l.parts.join('+')} = ${formatQty(l.partsMilli)}，数量却是 ${formatQty(l.qtyMilli)}，请点开核对`;
  if (!l.checked && receipts.photoPriceDiffers(l)) return `单上写的单价好像是 RM ${formatRM(l.photoPriceCents)}，现在用的是上次的价 RM ${formatRM(l.priceCents)}，请对一下照片`;
  if (!l.checked && receipts.nameGuessed(l)) return `单上写的是「${l.rawText}」，猜是「${l.itemName}」，请对一下鱼名和数量（这种常常连数字也看错）`;
  if (!l.checked && receipts.unsure(l)) return `字${l.confidence === 'low' ? '很' : '有点'}不清楚，请对一下照片上的鱼名、数量和单价`;
  return '请点开核对';
}
const lineCalc = (l) => `${l.qtyMilli ? formatQty(l.qtyMilli) : '？'} 公斤 × RM ${l.priceCents ? formatRM(l.priceCents) : '？'}`;
const priceOf = async (d, itemId) => (await prices.getPriceAsOf(d.boatId, itemId, d.date))?.priceCents ?? null; // 单据日期当天有效的价格

// 改了单据日期后：查一下新日期的历史价，跟现在填的不一样就提醒、可一键替换
async function checkDatePrices(d) {
  if (!d.lines.length) return false;
  const diffs = [];
  for (const l of d.lines) {
    if (!l.itemId) continue;
    const hist = await priceOf(d, l.itemId);
    if (hist != null && hist !== l.priceCents) diffs.push({ line: l, hist });
  }
  if (!diffs.length) return false;
  const preview = diffs.slice(0, 6).map(({ line, hist }) =>
    `${line.itemName}：${line.priceCents ? 'RM ' + formatRM(line.priceCents) : '没填'} → RM ${formatRM(hist)}`);
  if (diffs.length > 6) preview.push(`…共 ${diffs.length} 行`);
  const ok = await confirmDialog({
    title: `${formatDateCN(d.date)} 的价钱不一样`,
    text: `${preview.join('\n')}\n\n要换成那天以前的价钱吗？`,
    ok: '换成那天的价',
    cancel: '保留现在的价',
  });
  if (!ok) return false;
  for (const { line, hist } of diffs) {
    line.priceCents = hist;
    line.priceFromPhoto = false;
    line.amountCents = line.qtyMilli ? lineAmount(line.qtyMilli, hist) : 0;
  }
  toast('已换成那天的价钱');
  return true;
}

// 鱼名快速分组：自动挑出这艘船里出现 2 次以上的鱼名共用字（避开 大/中/小/仔 等修饰字）
const SKIP_FISH_CH = new Set(['大', '中', '小', '仔', '鱼', '次', '头', '号', '什']);
function fishGroups(items) {
  const counts = new Map();
  for (const it of items) {
    for (const ch of new Set([...it.name])) {
      if (!/[\u4e00-\u9fff]/.test(ch) || SKIP_FISH_CH.has(ch)) continue;
      const set = counts.get(ch) || new Set();
      set.add(it.id);
      counts.set(ch, set);
    }
  }
  const cands = [...counts.entries()].filter(([, s]) => s.size >= 2).sort((a, b) => b[1].size - a[1].size);
  const picked = [];
  for (const [ch, set] of cands) {
    if (picked.some(([, s]) => [...set].every((id) => s.has(id)))) continue;
    picked.push([ch, set]);
    if (picked.length >= 8) break;
  }
  return [
    { key: 'all', label: '全部' },
    ...(items.some((i) => i.usageCount > 0) ? [{ key: 'used', label: '常用' }] : []),
    ...picked.map(([ch]) => ({ key: 'ch:' + ch, label: ch })),
  ];
}
function filterFish(items, group, query) {
  const q = String(query || '').trim().toLowerCase();
  if (q) return items.filter((i) => i.name.toLowerCase().includes(q) || (i.aliases || []).some((a) => a.text.toLowerCase().includes(q)));
  if (group === 'used') return items.filter((i) => i.usageCount > 0);
  if (group.startsWith('ch:')) return items.filter((i) => i.name.includes(group.slice(3)));
  return items;
}

// 弹出这艘船的鱼名表让她选（带快速筛选和分组）
// 拍照单还可以一键把图上的写法建成新鱼名（例如分等级的「各里②」）；allowDelete 时也能直接删掉这一行
async function chooseItem(boatId, rawText, { allowDelete = false } = {}) {
  const items = await boats.listItems(boatId, { byUsage: true });
  const newName = ocr.cleanFishName(String(rawText ?? '').replace(/[（(]\s*\d+\s*只\s*[)）]/g, '')); // 「(6只)」是只数、「61-30」是篮子重量、「(什)」是分类，都不是鱼名
  const NEW = '\u0000new', WRITE = '\u0000write', DEL = '\u0000del';
  const id = await new Promise((res) => {
    let done = false;
    let group = 'all';
    const finish = (v) => { if (done) return; done = true; close(); res(v); };
    const showFilter = items.length > 9;
    const search = showFilter ? h('input', { type: 'search', class: 'big-input', placeholder: '找鱼名（打 1 个字就行）', autocomplete: 'off' }) : null;
    const groups = showFilter ? fishGroups(items) : [];
    const chipsBox = showFilter && groups.length > 1 ? h('div', { class: 'filter-chips' }) : null;
    const grid = h('div', { class: items.length > 6 ? 'grid3' : 'stack' });
    const paint = () => {
      const q = search?.value || '';
      if (chipsBox) {
        chipsBox.replaceChildren(...groups.map((g) => btn(g.label, () => {
          group = g.key;
          if (search) search.value = '';
          paint();
        }, 'fchip' + (!q.trim() && group === g.key ? ' on' : ''))));
      }
      const shown = filterFish(items, group, q);
      grid.className = shown.length > 6 || items.length > 6 ? 'grid3' : 'stack';
      grid.replaceChildren(...(shown.length
        ? shown.map((i) => btn(i.name, () => finish(i.id), 'plain' + (items.length > 6 ? ' tile' : '')))
        : [h('p', { class: 'big-text', style: 'grid-column:1/-1' }, '没有叫这个名字的鱼')]));
    };
    search?.addEventListener('input', paint);
    const close = openLayer([
      h('h2', { class: 'dlg-title' }, rawText ? `图上写「${rawText}」，是哪条鱼？` : '是哪条鱼？'),
      newName && !items.some((i) => i.name === newName) ? btn(`＋ 新增「${newName}」`, () => finish(NEW), 'primary') : null,
      search, chipsBox, grid,
      btn('✎ 自己写鱼名', () => finish(WRITE), 'plain'),
      allowDelete ? btn([icon('trash'), '删掉这一行'], () => finish(DEL), 'danger-outline') : null,
      btn('取消', () => finish(null), 'plain'),
    ], { onClose: () => { if (!done) { done = true; res(null); } } });
    paint();
  });
  if (id === DEL) return 'delete';
  let name = newName;
  if (id === WRITE) {
    name = (await textPrompt({ title: '写鱼名', value: newName || '', placeholder: '例如：A目力' }))?.trim();
    if (!name) return null;
    const same = items.find((i) => i.name === name);
    if (same) return same;
  } else if (id !== NEW) return id ? items.find((i) => i.id === id) : null;
  try {
    const it = await boats.addItem(boatId, name);
    toast(`已新增鱼名「${it.name}」`);
    return it;
  } catch (e) {
    showError(e);
    return null;
  }
}

let editorOpening = false; // 防止连按两下开出两层
async function openLineEditor(d, item, idx, onDone, startField = 'qty') {
  if (editorOpening || document.querySelector('.layer')) return;
  editorOpening = true;
  try {
    const existing = idx != null ? d.lines[idx] : null;
    let cur = item;
    if (!cur.id) { // 识别没认出鱼名：先选是哪条鱼
      cur = await chooseItem(d.boatId, existing?.rawText);
      if (!cur) return;
    }
    lineEditor(d, cur, await priceOf(d, cur.id), existing, idx, onDone, startField);
  } finally {
    editorOpening = false;
  }
}

function lineEditor(d, item, ref, existing, idx, onDone, startField = 'qty') {
  const isPhotoLine = !!existing?.confidence;
  const prevInDraft = [...d.lines].reverse().find((l) => l.itemId === item.id && l !== existing);
  const startPrice = existing?.priceCents ?? prevInDraft?.priceCents ?? ref;
  const f = {
    qty: { str: existing?.qtyMilli ? formatQty(existing.qtyMilli) : '', fresh: !!existing?.qtyMilli },
    price: { str: startPrice != null ? formatRM(startPrice) : '', fresh: startPrice != null }, // fresh：第一下按数字 = 整个换掉
  };
  let active = startField === 'price' ? 'price' : 'qty';
  let priceTyped = false;

  // 拍照的行：鱼名可以点，换成别的鱼（保存时会自动学会这个写法）
  const nameEl = h('span');
  const nameBox = isPhotoLine
    ? h('div', { class: 'stack' },
      btn([nameEl, h('span', { class: 'tag yellow' }, '换鱼名')], async () => {
        const it = await chooseItem(d.boatId, existing.rawText);
        if (!it) return;
        item = it;
        ref = await priceOf(d, it.id);
        // 换了鱼名：单价用单上写的（那才是这张单的价钱）；单上没读到才用这条鱼以前的价
        if (!priceTyped) {
          const pp = existing.photoPriceCents ?? ref;
          f.price.str = pp != null ? formatRM(pp) : '';
          f.price.fresh = pp != null;
        }
        paint();
      }, 'le-name-btn'),
      existing.rawText ? h('div', { class: 'line-raw', style: 'text-align:center' }, `图上写：${existing.rawText}`) : null)
    : h('div', { class: 'le-name' }, nameEl);

  const qtyVal = h('div', { class: 'fval' });
  const priceVal = h('div', { class: 'fval' });
  const qtyBox = h('button', { type: 'button', class: 'field', onclick: () => { active = 'qty'; paint(); } }, h('div', { class: 'flabel' }, '数量（公斤）'), qtyVal);
  const priceBox = h('button', { type: 'button', class: 'field', onclick: () => { active = 'price'; paint(); } }, h('div', { class: 'flabel' }, '单价（RM）'), priceVal);
  const amountEl = h('div', { class: 'amount-live' });
  const msg = h('div', { class: 'stack' });
  const addBtn = btn(existing ? '改好了' : '加入', add, 'primary big');

  function paint() {
    const q = parseQty(f.qty.str);
    const p = parseMoney(f.price.str);
    const amt = q && p ? lineAmount(q, p) : 0;
    nameEl.textContent = item.name;
    qtyVal.textContent = f.qty.str || '点这里填';
    qtyVal.classList.toggle('empty', !f.qty.str);
    priceVal.textContent = f.price.str || '点这里填';
    priceVal.classList.toggle('empty', !f.price.str);
    qtyBox.classList.toggle('active', active === 'qty');
    priceBox.classList.toggle('active', active === 'price');
    priceBox.classList.toggle('missing', !p);
    amountEl.textContent = `= RM ${formatRM(amt)}`;
    const hints = [];
    if (ref == null && !p) hints.push(h('div', { class: 'hint red' }, '这条鱼还没有价钱，请点「单价」填'));
    else if (!p) hints.push(h('div', { class: 'hint red' }, '请点「单价」填价钱'));
    if (existing?.priceFromPhoto && !existing.checked && !priceTyped && p) hints.push(h('div', { class: 'hint' }, '这条鱼以前没有价钱，单价是从照片读的，请对一下'));
    const photoP = existing?.photoPriceCents;
    if (photoP != null && p !== photoP) {
      hints.push(h('div', { class: 'hint stack' }, `单上好像写 RM ${formatRM(photoP)}，请对一下照片`,
        btn(`用单上的价 RM ${formatRM(photoP)}`, () => { f.price.str = formatRM(photoP); f.price.fresh = true; priceTyped = true; paint(); }, 'plain')));
    }
    const partsM = existing?.partsMilli;
    if (partsM && q !== partsM) {
      hints.push(h('div', { class: 'hint stack' }, `单上分开写的 ${existing.parts.join('+')} 加起来是 ${formatQty(partsM)} 公斤`,
        btn(`用加起来的 ${formatQty(partsM)}`, () => { f.qty.str = formatQty(partsM); f.qty.fresh = true; paint(); }, 'plain')));
    }
    if (p && ref != null && priceJump(p, ref)) hints.push(h('div', { class: 'hint' }, `上次是 RM ${formatRM(ref)}，确定吗？`));
    if (q && p && amt <= 0) hints.push(h('div', { class: 'hint red' }, '金额是 0，请检查数量和单价'));
    if (!q && p) hints.push(h('div', { class: 'hint' }, '请填数量'));
    msg.replaceChildren(...hints);
    addBtn.disabled = !(q && p && amt > 0);
  }

  function add() {
    const q = parseQty(f.qty.str);
    const p = parseMoney(f.price.str);
    if (!(q && p && lineAmount(q, p) > 0)) return;
    const line = existing
      ? { ...existing, itemId: item.id, itemName: item.name, qtyMilli: q, priceCents: p, amountCents: lineAmount(q, p), checked: true }
      : receipts.makeLine(item, q, p);
    if (existing) d.lines[idx] = line;
    else d.lines.push(line);
    close();
    onDone();
    toast(`${existing ? '已改好' : '已加入'}　${item.name}　RM ${formatRM(line.amountCents)}`);
  }

  const kp = keypad((k) => {
    const fld = f[active];
    let cur = fld.str;
    if (fld.fresh) { fld.fresh = false; if (k !== 'back') cur = ''; }
    fld.str = typeKey(cur, k, active);
    if (active === 'price') priceTyped = true;
    paint();
  });

  const delBtn = existing ? btn([icon('trash'), '删掉这一行'], async () => {
    const ok = await confirmDialog({ title: `删掉「${item.name}」这一行？`, ok: '删掉', danger: true });
    if (!ok) return;
    d.lines.splice(idx, 1);
    close();
    onDone();
    toast(`已删掉「${item.name}」`);
  }, 'danger-outline') : null;

  const close = openLayer([
    nameBox,
    h('div', { class: 'row2' }, qtyBox, priceBox),
    amountEl, msg, kp,
    h('div', { class: 'row2' }, btn('取消', () => close(), 'plain'), addBtn),
    delBtn,
  ], { full: true });
  paint();
}

// ═════════ 纸单表格（核对、保存后、看单据都用这个）═════════
// 跟纸单一样：白纸、同样的栏位（行 / 摘要 / 数量 / 价目 / 银额）、同样的行号（中间空行也留着）、
// 同样颜色的表头和格线；价目和银额分「元 | 分」两格。要抄到纸上的只有银额和总计，所以只有它们是黄底大字
// 编辑时：点鱼名、数量、价目就能改；抄写打勾开着时，点银额 = 这行抄好了（变灰）
const COPY_KEY = 'copiedRows';
const copyOn = () => state.settings?.copyTicks !== 0;
async function getCopied(id) { return new Set(((await db.getMeta(COPY_KEY)) || {})[id] || []); }
async function setCopied(id, set) {
  const m = (await db.getMeta(COPY_KEY)) || {};
  delete m[id]; // 放回最后，超过 200 张单就清掉最旧的打勾记录
  if (set.size) m[id] = [...set];
  const keys = Object.keys(m);
  while (keys.length > 200) delete m[keys.shift()];
  await db.setMeta(COPY_KEY, m);
}

// 每一行放在单上的第几行：识别读到的行号优先；没有的（手动加的）接在后面；至少画 4 行
function slipRows(lines) {
  const placed = new Map();
  lines.forEach((l, idx) => { if (Number.isInteger(l.row) && l.row >= 1 && !placed.has(l.row)) placed.set(l.row, idx); });
  let next = Math.max(0, ...placed.keys());
  lines.forEach((l, idx) => { if (![...placed.values()].includes(idx)) placed.set(++next, idx); });
  const last = Math.max(4, ...placed.keys());
  return Array.from({ length: last }, (_, i) => ({ no: i + 1, idx: placed.has(i + 1) ? placed.get(i + 1) : null }));
}

async function slipView(rec, { draft = null, copyId = null, onChange = () => {}, onLockedTap = null } = {}) {
  const st = rec.slipStyle || ocr.DEFAULT_SLIP_STYLE;
  const copied = copyId && copyOn() ? await getCopied(copyId) : new Set();
  const boat = await boats.getBoat(rec.boatId);
  const cell = (cls, content, onTap, label) => h('td', { class: cls },
    onTap ? h('button', { type: 'button', class: 'cellbtn', 'aria-label': label, onclick: onTap }, content) : content);
  const editOrAsk = (fn) => (draft ? fn : onLockedTap);

  const after = () => onChange();
  const tapName = (idx) => async () => {
    if (editorOpening || document.querySelector('.layer')) return;
    const l = draft.lines[idx];
    const it = await chooseItem(draft.boatId, l.rawText || l.itemName, { allowDelete: true });
    if (!it) return;
    if (it === 'delete') {
      const labelName = l.itemName || l.rawText || '没认出的鱼';
      const ok = await confirmDialog({ title: `删掉「${labelName}」这一行？`, ok: '删掉', danger: true });
      if (!ok) return;
      const removed = draft.lines.splice(idx, 1)[0];
      after();
      const draftId = draft.draftId;
      undoBar(`已删掉「${labelName}」`, async () => {
        const cur = await receipts.loadDraft();
        if (!cur || cur.draftId !== draftId) return;
        cur.lines.splice(Math.min(idx, cur.lines.length), 0, removed);
        await receipts.saveDraft(cur);
        if (location.hash === '#/confirm') route();
      });
      return;
    }
    if (it.id !== l.itemId) {
      // 换了别的鱼：单价照新鱼以前的价带出；这条新鱼没价钱才用单上写的
      const hist = await priceOf(draft, it.id);
      Object.assign(l, { itemId: it.id, itemName: it.name, priceCents: hist ?? l.photoPriceCents ?? null, priceFromPhoto: hist == null && l.photoPriceCents != null });
    } else {
      l.itemName = it.name;
    }
    l.amountCents = l.qtyMilli && l.priceCents ? lineAmount(l.qtyMilli, l.priceCents) : 0;
    after();
  };
  const tapNum = (idx, field) => () => { const l = draft.lines[idx]; openLineEditor(draft, { id: l.itemId, name: l.itemName }, idx, after, field); };
  const tapAmt = (l) => async () => {
    if (!copyId || !copyOn()) return toast('金额是自动算的：数量 × 价目');
    copied.has(l.lineId) ? copied.delete(l.lineId) : copied.add(l.lineId);
    await setCopied(copyId, copied);
    onChange();
  };

  const rows = slipRows(rec.lines).map(({ no, idx }) => {
    if (idx == null) return h('tr', { class: 'blank' }, h('td', { class: 'n' }, String(no)), h('td'), h('td'), h('td'), h('td', { class: 'amt' }));
    const l = rec.lines[idx];
    const state0 = draft ? receipts.lineState(l) : '';
    const warn = draft ? receipts.warnCells(l) : new Set(); // 要特别对一下的那一格加框
    const w = (cls, k) => (warn.has(k) ? cls + ' warn' : cls);
    const done = copied.has(l.lineId);
    // 单上写的价钱跟现在用的不一样：价目格子下面小字写出单上的价
    const photoP = draft && !l.checked && receipts.photoPriceDiffers(l) ? h('span', { class: 'was' }, `单上 ${formatRM(l.photoPriceCents)}`) : null;
    return h('tr', { class: [state0, done ? 'copied' : ''].join(' ').trim() },
      h('td', { class: 'n' }, done ? icon('check') : String(no)),
      cell(w('name', 'name'), [l.parts?.length ? h('span', { class: 'parts' }, l.parts.join('-')) : null, h('span', { class: 'fish' }, l.itemId ? l.itemName : (l.rawText || '没认出'))],
        editOrAsk(draft && tapName(idx)), '改鱼名'),
      cell(w('num', 'qty'), l.qtyMilli ? formatQty(l.qtyMilli) : '？', editOrAsk(draft && tapNum(idx, 'qty')), '改数量'),
      cell(w('num', 'price'), l.priceCents ? [formatRM(l.priceCents), photoP] : '？', editOrAsk(draft && tapNum(idx, 'price')), '改价目'),
      cell(w('num amt', 'amt'), l.qtyMilli && l.priceCents ? formatRM(lineAmount(l.qtyMilli, l.priceCents)) : '', tapAmt(l), '抄好了'));
  });

  // 表头：船、单号、日期（编辑时点了能改）
  const headBtn = (cls, text, fn) => (draft ? h('button', { type: 'button', class: 'slip-field ' + cls, onclick: fn }, text) : h('span', { class: 'slip-field ' + cls }, text));
  const picker = h('input', { type: 'date', class: 'hidden-date', tabindex: '-1', 'aria-hidden': 'true' });
  const unset = !!draft?.dateUnset;
  picker.value = unset ? '' : rec.date; // 还没选：随便选哪天（包括今天）都算选了
  picker.addEventListener('change', async () => {
    if (picker.value && draft) {
      draft.date = picker.value;
      draft.dateUnset = false;
      draft.dateFromPhoto = false;
      draft.dateByNo = null;
      await checkDatePrices(draft);
      onChange();
    }
  });
  const head = h('div', { class: 'slip-head' },
    h('div', { class: 'slip-boat' }, h('span', { class: 'slip-lab' }, '船 '), h('span', { class: 'slip-field boat' }, boat?.code && boat.code !== rec.boatName ? `${rec.boatName}　${boat.code}` : rec.boatName)),
    h('div', { class: 'slip-right' },
      h('div', null, h('span', { class: 'slip-lab' }, '单号 '), headBtn('no', rec.no || '（没填）', async () => {
        const v = await numberPrompt({ title: '单号', value: draft.no, kind: 'int' });
        if (v === null) return;
        draft.no = v;
        draft.noFromPhoto = false;
        onChange();
      })),
      h('div', null, h('span', { class: 'slip-lab' }, '日期 '), headBtn('date' + (unset ? ' unset' : ''), unset ? '请选' : `${Number(rec.date.slice(8))}/${Number(rec.date.slice(5, 7))}`, () => { try { picker.showPicker(); } catch { picker.click(); } }), picker)));

  return h('div', { class: 'slip', style: `--slip-hbg:${st.headerBg};--slip-htext:${st.headerText};--slip-line:${st.line}` },
    head,
    h('table', { class: 'slip-t' },
      h('colgroup', null, h('col', { class: 'c-n' }), h('col'), h('col', { class: 'c-q' }), h('col', { class: 'c-p' }), h('col', { class: 'c-a' })),
      h('thead', null, h('tr', null, h('th', null, '行'), h('th', null, '摘要'), h('th', null, '数量'), h('th', null, '价目'), h('th', null, '银额'))),
      h('tbody', null, rows),
      h('tfoot', null, h('tr', { class: 'tot' }, h('td', { colspan: '4', class: 'tot-lab' }, '总计'), h('td', { class: 'num amt' }, formatRM(sumTotal(rec.lines)))))));
}

// 渔船页可以选的纸单颜色
const SLIP_PRESETS = [
  ['浅蓝表头、黑线', { headerBg: '#dbe9f7', headerText: '#24589a', line: '#2b2b2b' }],
  ['浅蓝表头、蓝线', { headerBg: '#dbe9f7', headerText: '#24589a', line: '#2f62a8' }],
  ['粉红表头、红线', { headerBg: '#fbe3e1', headerText: '#a3241c', line: '#b8312a' }],
  ['浅绿表头、绿线', { headerBg: '#e1f1e3', headerText: '#1f6b34', line: '#2d7a42' }],
  ['全部黑白', { headerBg: '#eeeeee', headerText: '#1a1a1a', line: '#1a1a1a' }],
];

// ═════════ 照片上直接写金额 ═════════
// 不画新表格，直接用她拍的那张单（跟手上的纸一模一样：同样的字迹、位置），在每一行的「银额」格子里写上算好的金额
// 格子位置是拍照时手机自己量的（rec.grid）；量不到就没有这个画面
// 只有每一行都对过的（v 2）才写在照片上；以前存的没对过，可能写错行，只给看表格
const photoGridOk = (rec) => rec.grid?.v === 2 && !!rec.grid.rows?.length;
async function photoSlipView(rec, { copyId = null, onChange = () => {} } = {}) {
  if (!photoGridOk(rec)) return null;
  const url = await photoUrl(rec.photoId);
  if (!url) return null;
  const copied = copyId && copyOn() ? await getCopied(copyId) : new Set();
  const pos = (b) => `top:${b[0] / 10}%;left:${b[1] / 10}%;height:${(b[2] - b[0]) / 10}%;width:${(b[3] - b[1]) / 10}%`;
  const tap = (l) => async () => {
    if (!copyId || !copyOn()) return toast('这是算好的金额，照着写到单上就可以');
    copied.has(l.lineId) ? copied.delete(l.lineId) : copied.add(l.lineId);
    await setCopied(copyId, copied);
    onChange();
  };
  const labels = [];
  const missing = [];
  for (const l of rec.lines) {
    const b = Number.isInteger(l.row) ? rec.grid.rows[l.row - 1] : null;
    if (!b) { missing.push(l); continue; }
    const amt = l.qtyMilli && l.priceCents ? formatRM(lineAmount(l.qtyMilli, l.priceCents)) : '？';
    labels.push(h('button', {
      type: 'button', style: pos(b), onclick: tap(l), 'aria-label': `${l.itemName} RM ${amt}`,
      class: 'ov' + (copied.has(l.lineId) ? ' copied' : '') + (receipts.writtenDiffers(l) ? ' diff' : ''),
    }, copied.has(l.lineId) ? [icon('check'), amt] : amt));
  }
  const total = rec.grid.total ? h('div', { class: 'ov total', style: pos(rec.grid.total) }, formatRM(sumTotal(rec.lines))) : null;
  const img = h('img', { src: url, alt: '单据照片' });
  const box = h('div', { class: 'ph-slip' }, img, labels, total);
  // 字的大小跟着格子的高度
  const fit = () => box.querySelectorAll('.ov').forEach((el) => { el.style.fontSize = Math.max(11, Math.round(el.clientHeight * 0.62)) + 'px'; });
  img.addEventListener('load', fit);
  const zoomBtn = btn([icon('eye'), '放大看'], () => {
    box.classList.toggle('zoom');
    zoomBtn.lastChild.textContent = box.classList.contains('zoom') ? '缩小' : '放大看';
    requestAnimationFrame(fit);
  }, 'plain');
  return h('div', { class: 'stack' },
    h('div', { class: 'ph-scroll' }, box),
    zoomBtn,
    missing.length ? h('div', { class: 'hint' }, `照片上没有位置的（后来加的）：${missing.map((l) => `${l.itemName} RM ${formatRM(l.amountCents)}`).join('、')}`) : null);
}

// 表格 / 照片上：两种看法可以换；有照片格子的单才有「照片上」
const slipModeMem = {};
function slipPanel(rec, opts, page, defaultMode) {
  const wrap = h('div', { class: 'stack' });
  const canPhoto = photoGridOk(rec) && !!rec.photoId;
  let mode = canPhoto ? (slipModeMem[page] || defaultMode) : 'table';
  const paint = async () => {
    const seg = canPhoto ? h('div', { class: 'seg' },
      btn([icon('receipt'), '表格'], () => { mode = slipModeMem[page] = 'table'; paint(); }, mode === 'table' ? 'on' : ''),
      btn([icon('image'), '照片上'], () => { mode = slipModeMem[page] = 'photo'; paint(); }, mode === 'photo' ? 'on' : '')) : null;
    const o = { ...opts, onChange: async () => { await opts.onChange?.(); paint(); } };
    const view = (mode === 'photo' && (await photoSlipView(rec, o))) || (await slipView(rec, o));
    wrap.replaceChildren(...[seg, view].filter(Boolean));
  };
  wrap.repaint = paint;
  return wrap;
}

// 有颜色的那几行为什么有颜色（核对页表格下面列出来）：red = 一定要补；yellow = 可能看错
function slipProblems(d, kind = 'red') {
  const rows = slipRows(d.lines);
  return d.lines.map((l, idx) => [l, idx]).filter(([l]) => receipts.lineState(l) === kind)
    .map(([l, idx]) => `第 ${rows.find((r) => r.idx === idx).no} 行：${!l.itemId ? '没认出鱼名，请点鱼名选' : !l.qtyMilli ? '没有数量，请点数量填' : !l.priceCents ? '没有价目，请点价目填' : redReason(l)}`);
}
// 草稿要回到哪一页：拍照的单、改旧单 → 纸单表格；手动开的新单 → 点鱼名的开单页
const draftPage = (d) => (d.source === 'photo' || d.editingId ? '#/confirm' : '#/edit');

async function pageConfirm(show) {
  const d = await receipts.loadDraft();
  if (!d) return go('#/home');
  await autoDateByNo(d).catch(() => false); // 单号可能刚改过：再用单号排一次日期
  const probs = h('div', { class: 'stack' });
  const paintProbs = () => {
    const p = slipProblems(d);
    const y = slipProblems(d, 'yellow');
    if (d.writtenTotalCents != null && d.writtenTotalCents !== sumTotal(d.lines)) y.push(`单上已经写了总计 RM ${formatRM(d.writtenTotalCents)}，算出来是 RM ${formatRM(sumTotal(d.lines))}`);
    probs.replaceChildren(
      ...(p.length ? [h('div', { class: 'hint red stack' }, h('b', null, '还要补：'), ...p.map((t) => h('div', null, t)))] : []),
      ...(y.length ? [h('div', { class: 'hint stack' }, h('b', null, '可能看错了，对一下（点一下就能改）：'), ...y.map((t) => h('div', null, t)))] : []));
  };
  // 单号：同一艘船已经有这个号 → 红字（保存会挡下）；前面缺了几号 → 提醒可能漏了单
  const noHint = h('div', { class: 'stack' });
  const paintNoHint = async () => {
    const same = await receipts.findSameNo(d.boatId, d.no, d.editingId);
    const orig = d.editingId ? await receipts.getReceipt(d.editingId) : null;
    const blocked = same && (!orig || String(orig.no ?? '') !== String(d.no ?? '').trim());
    const miss = !same && !d.editingId ? await receipts.missingNosBefore(d.boatId, d.no) : [];
    const far = !same && !d.editingId ? await receipts.farNo(d.boatId, d.no) : null;
    noHint.replaceChildren(
      blocked ? h('div', { class: 'hint red stack' },
        h('b', null, `这艘船已经有单号 ${d.no} 的单（${formatDateCN(same.date)}，RM ${formatRM(same.totalCents)}）。`),
        h('div', null, '同一张单不用存两次。如果真的是另一张，请点上面的单号改掉。'),
        btn('看已经存的那张', () => go('#/receipt/' + same.id), 'plain')) : null,
      same && !blocked ? h('div', { class: 'hint' }, `这艘船还有另一张单号 ${d.no} 的单（${formatDateCN(same.date)}，RM ${formatRM(same.totalCents)}），请看看是不是存了两次。`) : null,
      miss.length ? h('div', { class: 'hint' }, `单号 ${miss.join('、')} 还没有记到。是漏了单吗？如果那张还没输入，可以不用管。`) : null,
      far ? h('div', { class: 'hint' }, `单号 ${d.no} 跟这艘船最近的单号 ${far} 差很远，是不是读错了？换了新单簿就不用管。`) : null);
  };
  // 单上读到的日期已经是一个多月前：可能读错了年份或月份
  const oldDate = () => !d.dateUnset && d.dateFromPhoto && d.date < addDays(todayStr(), -35);
  const futureDate = () => !d.dateUnset && d.dateFromPhoto && d.date > todayStr();
  const dateBox = h('div', { class: 'stack' });
  const paintDate = () => dateBox.replaceChildren(...[
    d.dateUnset ? datePickBox(d, async () => { await receipts.saveDraft(d); await paint(); }) : null,
    !d.dateUnset && d.dateByNo ? h('div', { class: 'hint' }, `单上没有日期，按单号排成 ${formatDateCN(d.date)}`
      + `（前一张 ${d.dateByNo.prev.no} 是 ${formatDateCN(d.dateByNo.prev.date)}，后一张 ${d.dateByNo.next.no} 是 ${formatDateCN(d.dateByNo.next.date)}）。不对的话点上面的日期改。`) : null,
    oldDate() ? h('div', { class: 'hint' }, `单上读到的日期是 ${formatDateCN(d.date)}，已经是一个多月前，请对一下。`) : null,
    futureDate() ? h('div', { class: 'hint' }, `单上读到的日期是 ${formatDateCN(d.date)}，比今天还晚，可能看错了一个数字，请对一下。`) : null,
  ].filter(Boolean));
  const box = slipPanel(d, { draft: d, copyId: d.draftId, onChange: async () => {
    // 日期是按单号排的、单号又改了：按新单号重排
    if (d.dateByNo && d.dateByNo.forNo !== String(d.no)) { d.dateUnset = true; d.dateByNo = null; await autoDateByNo(d).catch(() => false); }
    await receipts.saveDraft(d); paintProbs(); paintDate(); await paintNoHint();
  } }, 'confirm', 'table');
  const paint = async () => { await box.repaint(); paintProbs(); paintDate(); await paintNoHint(); };
  let saving = false;
  const saveBtn = btn('确认保存', async () => {
    const errs = receipts.validateDraft(d);
    if (errs.length) return alertDialog(errs[0]);
    if (saving) return;
    saving = true;
    saveBtn.disabled = true;
    try {
      d.by = deviceLabel();
      const r = await receipts.commit(d);
      if (r.photoId) await ocr.removeFromQueue(r.photoId); // 一次拍很多张：这张核对好了
      await refreshSettings();
      sync.kick();
      await afterSave(r);
    } catch (e) {
      saving = false;
      saveBtn.disabled = false;
      saveFailed(e);
    }
  }, 'primary big');
  const thumbUrl = await photoUrl(d.photoId);
  const discard = async () => {
    const ok = await confirmDialog({
      title: d.editingId ? '不改了吗？' : '放弃这张单？',
      text: d.editingId ? '刚才的修改都不要了，旧单保持原样。' : '已经加的鱼都会不见。',
      ok: d.editingId ? '不改了' : '放弃', danger: true,
    });
    if (!ok) return;
    const backup = structuredClone(d);
    await receipts.clearDraft();
    undoBar(d.editingId ? '已取消修改' : '已放弃这张单', async () => { await receipts.saveDraft(backup); go('#/confirm'); });
    go(d.editingId ? '#/receipt/' + d.editingId : '#/home');
  };
  const back = async () => {
    if (d.editingId) {
      const orig = await receipts.getReceipt(d.editingId);
      const snap = (r) => JSON.stringify([r.date, r.no, r.lines.map((l) => [l.itemId, l.qtyMilli, l.priceCents])]);
      if (orig && snap(orig) !== snap(d)) {
        const ok = await confirmDialog({ title: '还没保存修改', text: '要放弃刚才的修改，回到单据吗？', ok: '放弃修改', cancel: '继续改', danger: true });
        if (!ok) return;
      }
      await receipts.clearDraft();
      return go('#/receipt/' + d.editingId);
    }
    if (d.source === 'photo') { toast('这张单帮你存着，下次点「开新单」会接着做'); return go('#/home'); }
    go('#/edit');
  };
  show(
    topBar(d.editingId ? '修改这张单' : '核对一下', back),
    d.editingId ? h('div', { class: 'hint' }, '你正在修改一张旧单') : null,
    d.boatOnSlip ? h('div', { class: 'hint red' }, `单上写的船是「${d.boatOnSlip}」，你选的是「${d.boatName}」，请对一下。`) : null,
    d.dateFromPhoto || d.noFromPhoto ? h('div', { class: 'hint' }, `${[d.dateFromPhoto ? '日期' : '', d.noFromPhoto ? '单号' : ''].filter(Boolean).join('和')}是从单上读的，请对一下。`) : null,
    dateBox,
    h('p', { class: 'step' }, '对一对纸单。看错的字或数字，点一下就能改。黄色的行要特别看一下。'),
    box, noHint, probs,
    h('div', { class: 'stack', style: 'margin-top:12px' },
      thumbUrl ? btn([icon('image'), '看照片'], () => showPhoto(thumbUrl), 'plain') : null,
      btn([icon('plus'), '漏了的鱼，加一行'], async () => {
        const it = await chooseItem(d.boatId);
        if (it) openLineEditor(d, it, null, async () => { await receipts.saveDraft(d); await paint(); });
      }, 'plain'),
      btn(d.editingId ? '不改了' : '放弃这张单', discard, 'danger-outline')),
    h('div', { class: 'bottom-bar' }, saveBtn));
  await paint();
}

// 保存好了：还有认好的照片 → 直接开下一张；还在认 → 回清单等；都做完 → 回主页（改旧单 → 回那张单）
async function afterSave(r) {
  const queue = await ocr.getQueue();
  const next = queue.find((q) => q.status === 'done');
  toast(`已保存　RM ${formatRM(r.totalCents)}${next ? '，下一张' : ''}`);
  if (r.editedAt) return go('#/receipt/' + r.id);
  if (next) return reviewQueued(next);
  go(queue.length ? '#/batch' : '#/home');
}

// ═════════ 看记录 ═════════
function recordCard(r, dup) {
  const [, m, d] = r.date.split('-').map(Number);
  return h('button', { type: 'button', class: 'rec', onclick: () => go('#/receipt/' + r.id) },
    h('div', { class: 'rec-date' }, h('b', null, String(d)), h('span', null, `${m}月`)),
    h('div', { class: 'rec-mid' },
      h('div', { class: 'rec-boat' }, r.boatName),
      h('div', { class: 'rec-sub' }, `单号 ${r.no || '（没填）'}　${weekdayCN(r.date)}`),
      (r.editedAt || dup || r.deleted) ? h('div', { class: 'rec-tags' },
        r.editedAt ? h('span', { class: 'tag yellow' }, '已修改') : null,
        dup ? h('span', { class: 'tag yellow' }, '单号重复') : null,
        r.deleted ? h('span', { class: 'tag red' }, '已删除') : null) : null),
    h('div', { class: 'rec-amt' }, h('small', null, 'RM'), formatRM(r.totalCents)));
}

const boatOptions = (list, withAll) => [
  ...(withAll ? [{ label: '全部渔船', value: '' }] : []),
  ...list.map((b) => ({ label: b.name + (b.active ? '' : '（已停用）'), value: b.id })),
];

async function pageRecords(show) {
  const [all, boatList] = await Promise.all([receipts.listReceipts(), boats.listBoats(true)]);
  const dup = receipts.findDuplicateNos(all);
  const list = all.filter((r) => (!state.recBoat || r.boatId === state.recBoat) && monthOf(r.date) === state.recMonth);
  const total = list.reduce((s, r) => s + r.totalCents, 0);
  const boatName = state.recBoat ? boatList.find((b) => b.id === state.recBoat)?.name ?? '' : '全部渔船';
  const startMulti = () => openMultiDelete({
    show, title: '多选删除单据', unit: '张', items: list, getId: (r) => r.id,
    renderItem: (r) => [
      h('div', { class: 'grow' },
        h('div', { class: 'rec-boat' }, r.boatName),
        h('div', { class: 'rec-sub' }, `${formatDateCN(r.date)}　单号 ${r.no || '（没填）'}`)),
      h('div', { class: 'rec-amt' }, h('small', null, 'RM'), formatRM(r.totalCents)),
    ],
    onConfirm: async (chosen) => {
      const ok = await confirmDialog({ title: `删除选中的 ${chosen.length} 张单？`, text: '删掉的单会在回收站留 30 天，可以还原。', ok: '删除', danger: true });
      if (!ok) return false;
      try {
        const cur = await receipts.loadDraft();
        for (const r of chosen) {
          await receipts.deleteReceipt(r.id);
          if (cur?.editingId === r.id) await receipts.clearDraft();
        }
        undoBar(`已删除 ${chosen.length} 张单`, async () => { for (const r of chosen) await receipts.restoreReceipt(r.id); route(); });
        return true;
      } catch (e) { showError(e); return false; }
    },
  });
  show(
    topBar('看记录', () => go('#/home')),
    h('div', { class: 'stack' },
      btn([icon('boat'), h('span', { class: 'grow' }, `渔船：${boatName}`), icon('down')], async () => {
        const v = await chooseDialog({ title: '看哪艘船？', options: boatOptions(boatList, true) });
        if (v !== null) { state.recBoat = v || null; route(); }
      }, 'plain'),
      monthBar(state.recMonth, (v) => { state.recMonth = v; route(); })),
    h('div', { class: 'summary-card flat' }, h('div', { class: 'sum-label' }, `${list.length} 张单，总共`), h('div', { class: 'sum-big' }, h('small', null, 'RM '), formatRM(total))),
    !readOnly() && list.length > 1 ? h('div', { style: 'margin-bottom:12px' }, btn([icon('trash'), '多选删除'], startMulti, 'danger-outline')) : null,
    list.length ? h('div', { class: 'stack' }, list.map((r) => recordCard(r, dup.has(r.id)))) : h('p', { class: 'big-text' }, '这个月没有单。'),
    h('div', { class: 'stack footer-actions' },
      btn([icon('trash'), '回收站'], () => go('#/trash'), 'plain'),
      btn([icon('share'), '导出资料备份'], exportDataBackup, 'plain'),
      btn([icon('image'), `导出 ${formatMonthCN(state.recMonth)} 的照片`], () => exportPhotos(state.recMonth), 'plain'),
      readOnly() ? null : btn([icon('cloud'), '导入备份'], importBackup, 'plain')));
}

async function exportDataBackup() {
  try {
    const data = await db.exportData();
    await shareOrDownload(new Blob([JSON.stringify(data)], { type: 'application/json' }), `算鱼账资料备份-${todayStr()}.json`);
  } catch (e) { showError(e); }
}

async function exportPhotos(month) {
  try {
    const r = await db.exportPhotosZip(month);
    if (!r) return alertDialog(`${formatMonthCN(month)}没有照片。`);
    await shareOrDownload(r.blob, `算鱼账照片-${month}.zip`);
    const s = await db.getSettings();
    await db.saveSettings({ lastPhotoExport: { ...(s.lastPhotoExport || {}), [month]: Date.now() } });
    toast(`已导出 ${r.count} 张照片`);
  } catch (e) { showError(e); }
}

async function importBackup() {
  const ok = await confirmDialog({ title: '导入备份', text: '只会把备份里比较新的资料加进来，不会删掉现在的资料。', ok: '选文件' });
  if (!ok) return;
  const f = await pickFile('.json,.zip,application/json,application/zip');
  if (!f) return;
  try {
    if (/\.zip$/i.test(f.name)) {
      const r = await db.importPhotosZip(await f.arrayBuffer());
      await alertDialog(`导入好了：新加照片 ${r.added} 张，已经有的 ${r.skipped} 张没动。`);
    } else {
      let obj;
      try { obj = JSON.parse(await f.text()); } catch { throw new db.UserError('这个文件打不开，可能不是算鱼账的备份'); }
      const r = await db.importData(obj);
      await receipts.rebuildAllDerived();
      await alertDialog(`导入好了：新加 ${r.added} 笔，更新 ${r.updated} 笔，没变 ${r.skipped} 笔。`);
    }
    route();
  } catch (e) { showError(e); }
}

// 改一张旧单：放进草稿，到纸单表格（拍照的单）或开单页（手动的单）
async function editReceipt(r) {
  const cur = await receipts.loadDraft();
  if (cur?.draftId === r.id) return go(draftPage(receipts.draftFromReceipt(r))); // 这张单改到一半：接着改，不要把改过的冲掉
  if (cur) {
    const ok = await confirmDialog({ title: '还有一张没保存的单', text: '要放弃那张，改这张吗？', ok: '放弃那张', danger: true });
    if (!ok) return;
  }
  await receipts.saveDraft(receipts.draftFromReceipt(r));
  go(draftPage(receipts.draftFromReceipt(r)));
}

// 单据页的纸单：可以打勾抄写，点字就问要不要改
async function slipViewLive(r) {
  const box = slipPanel(r, { copyId: r.id, onLockedTap: readOnly() || r.deleted ? null : async () => {
    const ok = await confirmDialog({ title: '要改这张单吗？', ok: '改', cancel: '不要' });
    if (ok) editReceipt(r);
  } }, 'receipt', 'photo');
  await box.repaint();
  return box;
}

async function pageReceipt(show, id) {
  const r = await receipts.getReceipt(id);
  if (!r) return go('#/records');
  const url = await photoUrl(r.photoId);
  const photoEl = url ? h('div', { class: 'stack' },
    h('button', { type: 'button', class: 'thumb-btn', onclick: () => showPhoto(url) },
      h('img', { class: 'photo', src: url, alt: '单据照片' }), h('div', null, '点照片看大图')),
    btn('把照片存到手机', async () => {
      const blob = await (await fetch(url)).blob();
      await shareOrDownload(blob, `单据照片-${r.date}-${r.boatName}-单号${r.no || '无'}.jpg`);
    }, 'plain')) : null;
  const edit = () => editReceipt(r);
  const group = r.deleted ? null : (await receipts.listDupGroups()).find((g) => g.others.some((x) => x.id === r.id));
  const keeper = r.deleted && r.dupOf ? await receipts.getReceipt(r.dupOf) : null;
  const clash = readOnly() ? null : (await receipts.pendingReceiptConflicts()).find((c) => c.rowId === r.id);

  const del = async () => {
    const ok = await confirmDialog({ title: '删除这张单？', text: `${r.boatName}　单号 ${r.no || '（没填）'}　RM ${formatRM(r.totalCents)}`, ok: '删除', danger: true });
    if (!ok) return;
    try {
      await receipts.deleteReceipt(r.id);
      const cur = await receipts.loadDraft();
      if (cur?.editingId === r.id) await receipts.clearDraft(); // 删掉的单不再接着改
      undoBar('已删除这张单', async () => { await receipts.restoreReceipt(r.id); route(); });
      go('#/records');
    } catch (e) { showError(e); }
  };
  show(
    topBar('单据', () => go(r.deleted ? '#/trash' : '#/records')),
    h('div', { class: 'stack' },
      r.deleted ? h('div', { class: 'hint red' }, '这张单已经删掉，在回收站里') : null,
      keeper ? h('div', { class: 'hint stack' }, '这张单跟另一张是同一张（单号一样），只留了另一张。',
        btn('看留下的那张', () => go('#/receipt/' + keeper.id), 'plain')) : null,
      group ? h('div', { class: 'hint red stack' },
        h('b', null, `这艘船还有一张单号 ${group.keep.no} 的单（RM ${formatRM(group.keep.totalCents)}），多半是同一张单存了两次。`),
        h('div', null, '这张现在先不算钱，请选留哪张。'),
        btn('去选留哪张', () => go('#/dups'), 'plain')) : null,
      clash ? h('div', { class: 'hint red stack' },
        h('b', null, '两部手机同时改了这张单，另一份也留着。'),
        btn('去看要哪一份', () => go('#/conflicts'), 'plain')) : null,
      r.editedAt ? h('div', { class: 'hint' }, `这张单在 ${formatDateTime(r.editedAt)} 改过${r.savedBy ? `（${r.savedBy}）` : ''}`) : null,
      await slipViewLive(r), photoEl,
      historyBox(r),
      readOnly() || r.deleted ? null : btn('修改这张单', edit, 'plain big'),
      readOnly() || r.deleted ? null : btn('删除这张单', del, 'danger-outline')));
}

// 修改记录：每次改了什么、谁改的、什么时候（最新的在上面）
function historyBox(r) {
  const hist = r.history || [];
  if (!hist.length) return null;
  const fmt = { date: (v) => formatDateCN(v), qty: (v) => formatQty(v), rm: (v) => formatRM(v) };
  const versions = [...hist, receipts.snapshot(r)];
  const rows = [];
  for (let i = versions.length - 1; i >= 1; i--) {
    const a = versions[i - 1], b = versions[i];
    const changes = receipts.describeChange(a, b, fmt);
    rows.push(h('div', { class: 'hist-row stack' },
      h('b', null, `${b.at ? formatDateTime(b.at) : ''}　${b.by || '（不知道是哪部手机）'}`),
      ...(changes.length ? changes : ['（看不出改了什么）']).map((t) => h('div', null, t))));
  }
  const first = versions[0];
  rows.push(h('div', { class: 'hist-row' }, `${first.at ? formatDateTime(first.at) : ''}　第一次存${first.by ? `（${first.by}）` : ''}：RM ${formatRM(first.totalCents)}`));
  return section('修改记录', ...rows);
}

// ═════════ 存了两次的单：选留哪张 ═════════
// 两部手机各存了同一张单（离线时互相看不到），内容又不完全一样：现在只算一张的钱，请她对着纸单选
async function pageDups(show) {
  const groups = await receipts.listDupGroups();
  const ro = readOnly();
  const fmt = { date: (v) => formatDateCN(v), qty: (v) => formatQty(v), rm: (v) => formatRM(v) };
  const keepIt = async (r, n) => {
    const ok = await confirmDialog({ title: '留这张？', text: `留 RM ${formatRM(r.totalCents)} 这张，另外 ${n} 张放进回收站（30 天内可以还原）。`, ok: '留这张' });
    if (!ok) return;
    try { await receipts.keepDup(r.id); toast('好了，只留这一张'); route(); } catch (e) { showError(e); }
  };
  const card = (r, i, g) => {
    const first = receipts.snapshot(r);
    const diff = i ? receipts.describeChange(receipts.snapshot(g.keep), first, fmt) : [];
    return h('div', { class: 'card stack' },
      h('div', { class: 'rec-top' }, h('b', null, i ? '这张现在不算钱' : '这张现在算钱'), h('span', { class: 'money' }, `RM ${formatRM(r.totalCents)}`)),
      h('div', null, `${formatDateCN(r.date)}　${r.savedBy || '（不知道是哪部手机）'}存的${r.savedAt ? `，${formatDateTime(r.savedAt)}` : ''}${r.photoId ? '，有照片' : ''}`),
      ...r.lines.map((l) => h('div', null, `${l.itemName}　${formatQty(l.qtyMilli)} 公斤 × RM ${formatRM(l.priceCents)}`)),
      diff.length ? h('div', { class: 'hint' }, h('b', null, '跟上面那张不一样的地方：'), ...diff.map((t) => h('div', null, t))) : null,
      btn('看这张单', () => go('#/receipt/' + r.id), 'plain'),
      ro ? null : btn('对着纸单，这张是对的：留这张', () => keepIt(r, g.others.length), 'primary'));
  };
  show(
    topBar('存了两次的单', () => go('#/home')),
    groups.length ? h('p', { class: 'step' }, '同一艘船、同一个单号的单有两张，多半是两部手机都存了。现在每组只算一张的钱。请对着纸单，留对的那张。') : null,
    groups.length ? h('div', { class: 'stack' }, groups.map((g) => section(`${g.keep.boatName}　单号 ${g.keep.no}`,
      ...[g.keep, ...g.others].map((r, i) => card(r, i, g)),
      ro ? null : btn('两张都是真的单：改单号', () => editReceipt(g.others[0]), 'plain')))) : h('p', { class: 'big-text' }, '没有存了两次的单。'));
}

async function pageTrash(show) {
  const list = await receipts.listTrash();
  show(
    topBar('回收站', () => go('#/records')),
    h('p', { class: 'step' }, `这里有 ${receipts.TRASH_DAYS} 天内删掉的单，可以还原。`),
    list.length ? h('div', { class: 'stack' }, list.map((r) => h('div', { class: 'card stack' },
      h('div', { class: 'rec-top' }, h('span', null, `单号 ${r.no || '（没填）'}`), h('span', null, formatDateCN(r.date))),
      h('div', { class: 'rec-top' }, h('span', null, r.boatName), h('span', { class: 'money' }, `RM ${formatRM(r.totalCents)}`)),
      h('div', null, `删掉的时间：${formatDateTime(r.updatedAt)}`),
      r.dupOf ? h('div', { class: 'hint' }, '同一张单存了两次，这是多出来的那张') : null,
      readOnly() ? null : btn('还原这张单', async () => {
        try { await receipts.restoreReceipt(r.id); toast('已还原'); route(); } catch (e) { showError(e); }
      }, 'primary')))) : h('p', { class: 'big-text' }, '回收站是空的。'));
}

// ═════════ 渔船管理 ═════════
async function pageBoats(show) {
  const list = await boats.listBoats(true);
  const move = async (id, dir) => { try { await boats.moveBoat(id, dir); route(); } catch (e) { showError(e); } };
  const addBoatBtn = btn([icon('plus'), '新增渔船'], async () => {
    const name = await textPrompt({ title: '新渔船叫什么名字？', placeholder: '例如：渔船 B' });
    if (!name) return;
    try { await boats.addBoat(name); toast('已新增'); route(); } catch (e) { showError(e); }
  }, 'primary');
  const startMulti = () => openMultiDelete({
    show, title: '多选删除渔船', unit: '艘', items: list, getId: (b) => b.id,
    renderItem: (b) => [
      h('span', { class: 'grow mgr-info' }, h('span', { class: 'mgr-title' }, b.name), b.active ? null : h('span', { class: 'tag red' }, '已停用')),
    ],
    onConfirm: async (chosen) => {
      const ids = new Set(chosen.map((b) => b.id));
      const n = (await receipts.listReceipts()).filter((r) => ids.has(r.boatId)).length;
      const text = n
        ? `选中的船共有 ${n} 张旧单。删掉船后旧单都还在（看记录 → 全部渔船 里还能看），以后不会再看到这些船。`
        : '选中的船都没有开过单，删掉后不会再出现。';
      const ok = await confirmDialog({ title: `删除选中的 ${chosen.length} 艘船？`, text, ok: '删除', danger: true });
      if (!ok) return false;
      try {
        const cur = await receipts.loadDraft();
        for (const b of chosen) {
          await boats.deleteBoat(b.id);
          if (cur?.boatId === b.id) await receipts.clearDraft();
        }
        undoBar(`已删除 ${chosen.length} 艘船`, async () => { for (const b of chosen) await boats.restoreBoat(b.id); route(); });
        return true;
      } catch (e) { showError(e); return false; }
    },
  });
  show(
    topBar('渔船管理', () => go('#/home')),
    h('div', { class: 'stack' },
      list.length > 1 ? h('div', { class: 'row2' }, addBoatBtn, btn([icon('trash'), '多选删除'], startMulti, 'danger-outline')) : addBoatBtn,
      list.length ? null : h('p', { class: 'big-text' }, '还没有渔船。'),
      list.map((b, i) => h('div', { class: 'mgr-row' },
        btn([
          icon('boat'),
          h('span', { class: 'grow mgr-info' },
            h('span', { class: 'mgr-title' }, b.name),
            b.active ? null : h('span', { class: 'tag red' }, '已停用')),
          icon('next'),
        ], () => go('#/boat/' + b.id), 'mgr-name row'),
        h('div', { class: 'updown' },
          h('button', { type: 'button', class: 'btn ud', 'aria-label': '往上', disabled: i === 0, onclick: () => move(b.id, -1) }, '▲'),
          h('button', { type: 'button', class: 'btn ud', 'aria-label': '往下', disabled: i === list.length - 1, onclick: () => move(b.id, 1) }, '▼'))))));
}

async function pageBoat(show, id) {
  const b = await boats.getBoat(id);
  if (!b || b.deleted) return go('#/boats');
  const [items, priceMap, trade] = await Promise.all([boats.listItems(id, { includeInactive: true }), prices.currentPricesForBoat(id), receipts.boatOpenMonths(b)]);
  const move = async (itemId, dir) => { try { await boats.moveItem(id, itemId, dir); route(); } catch (e) { showError(e); } };
  const toggleActive = async () => {
    if (b.active) {
      const info = await receipts.boatOpenMonths(b);
      const lines = ['停用后开单时不会出现这艘船，旧单都还在。'];
      if (info.last) lines.push(`最后一次交易：${formatDateCN(info.last)}。`);
      if (info.open.length) lines.push(`还有 ${info.open.length} 个月没标结清：${info.open.map((x) => `${formatMonthCN(x.month)} RM ${formatRM(x.totalCents)}`).join('、')}。停用前最好先跟船家算清楚。`);
      const ok = await confirmDialog({ title: `停用「${b.name}」？`, text: lines.join('\n'), ok: info.open.length ? '还是要停用' : '停用', danger: true });
      if (!ok) return;
      await boats.setBoatActive(id, 0);
      undoBar(`已停用「${b.name}」`, async () => { await boats.setBoatActive(id, 1); route(); });
    } else {
      await boats.setBoatActive(id, 1);
      toast('已启用');
    }
    route();
  };
  const delBoat = async () => {
    const n = (await receipts.listReceipts()).filter((r) => r.boatId === id).length;
    const text = n
      ? `这艘船有 ${n} 张旧单。删掉船后旧单都还在（看记录 → 全部渔船 里还能看），以后不会再看到这艘船。`
      : '这艘船还没有开过单，删掉后不会再出现。';
    const ok = await confirmDialog({ title: `删除「${b.name}」？`, text, ok: '删除', danger: true });
    if (!ok) return;
    try {
      await boats.deleteBoat(id);
      const cur = await receipts.loadDraft();
      if (cur?.boatId === id) await receipts.clearDraft();
      undoBar(`已删除「${b.name}」`, async () => { await boats.restoreBoat(id); route(); });
      go('#/boats');
    } catch (e) { showError(e); }
  };
  show(
    topBar(b.name, () => go('#/boats')),
    h('div', { class: 'stack' },
      b.active ? null : h('div', { class: 'hint red' }, '这艘船已经停用'),
      trade.last ? h('p', null, `最后一次交易：${formatDateCN(trade.last)}　共 ${trade.count} 张单`) : h('p', null, '还没有开过单'),
      trade.open.length ? h('div', { class: 'hint' }, `还没标结清：${trade.open.map((x) => `${formatMonthCN(x.month)} RM ${formatRM(x.totalCents)}`).join('、')}`) : null,
      h('div', { class: 'row2' },
        btn('改名', async () => {
          const name = await textPrompt({ title: '新的船名', value: b.name });
          if (!name || name === b.name) return;
          try { await boats.renameBoat(id, name); toast('已改名'); route(); } catch (e) { showError(e); }
        }, 'plain'),
        btn(b.active ? '停用这艘船' : '重新启用', toggleActive, b.active ? 'danger-outline' : 'primary')),
      btn([icon('trash'), '删除这艘船'], delBoat, 'danger-outline'),
      section('纸单颜色',
        h('p', null, b.slipStyle?.auto === 0 ? '你自己选的颜色。' : '拍照时会自动照单上的颜色。'),
        h('div', { class: 'slip-swatch', style: `--slip-hbg:${(b.slipStyle || ocr.DEFAULT_SLIP_STYLE).headerBg};--slip-htext:${(b.slipStyle || ocr.DEFAULT_SLIP_STYLE).headerText};--slip-line:${(b.slipStyle || ocr.DEFAULT_SLIP_STYLE).line}` },
          h('span', null, '摘要'), h('span', null, '数量'), h('span', null, '银额')),
        btn('换颜色', async () => {
          const v = await chooseDialog({ title: '纸单的颜色', options: [
            { label: '跟照片自动', value: 'auto', mark: b.slipStyle?.auto !== 0 },
            ...SLIP_PRESETS.map(([label], i) => ({ label, value: String(i) })),
          ] });
          if (v === null) return;
          try {
            await boats.setSlipStyle(id, v === 'auto' ? null : { ...SLIP_PRESETS[Number(v)][1], auto: 0 });
            toast('好了');
            route();
          } catch (e) { showError(e); }
        }, 'plain')),
      section('船号',
        h('p', null, `单上写的船名或号码（例如 5000），拍照时用来自动认出这艘船。现在：${b.code || '还没有'}`),
        btn(b.code ? '改船号' : '设定船号', async () => {
          const v = await textPrompt({ title: '单上写的船号', value: b.code || '', placeholder: '例如 5000', maxLength: 20, hint: '空着按确定 = 不用船号' });
          if (v === null) return;
          try { await boats.setBoatCode(id, v); toast('好了'); route(); } catch (e) { showError(e); }
        }, 'plain')),
      h('h2', { class: 'sec' }, `鱼名（${items.length} 个）`),
      (() => {
        const addBtn = btn([icon('plus'), '新鱼名'], async () => {
          const name = await textPrompt({ title: '新鱼名叫什么？' });
          if (!name) return;
          try { await boats.addItem(id, name); toast('已新增'); route(); } catch (e) { showError(e); }
        }, 'primary');
        if (items.length <= 1) return addBtn;
        const startMulti = () => openMultiDelete({
          show, title: '多选删除鱼名', unit: '个', items, getId: (it) => it.id,
          renderItem: (it) => {
            const pr = priceMap.get(it.id);
            return [h('span', { class: 'grow mgr-info' },
              h('span', { class: 'mgr-top' }, h('span', { class: 'mgr-title' }, it.name), it.active ? null : h('span', { class: 'tag red' }, '已停用')),
              h('span', { class: 'mgr-sub' }, pr ? `RM ${formatRM(pr.priceCents)}` : '还没有价钱'))];
          },
          onConfirm: async (chosen) => {
            const ok = await confirmDialog({ title: `删除选中的 ${chosen.length} 个鱼名？`, text: '删掉后开单时不会再出现，以前开过的单不受影响。', ok: '删除', danger: true });
            if (!ok) return false;
            try {
              for (const it of chosen) await boats.deleteItem(it.id);
              undoBar(`已删除 ${chosen.length} 个鱼名`, async () => { for (const it of chosen) await boats.restoreItem(it.id); route(); });
              return true;
            } catch (e) { showError(e); return false; }
          },
        });
        return h('div', { class: 'row2' }, addBtn, btn([icon('trash'), '多选删除'], startMulti, 'danger-outline'));
      })(),
      items.map((it, i) => {
        const pr = priceMap.get(it.id);
        return h('div', { class: 'mgr-row' },
          btn([
            h('span', { class: 'mgr-top' }, h('span', { class: 'mgr-title' }, it.name), it.active ? null : h('span', { class: 'tag red' }, '已停用')),
            h('span', { class: 'mgr-sub' }, pr ? `RM ${formatRM(pr.priceCents)}（${formatDateCN(pr.from)}起）` : '还没有价钱'),
          ], () => go('#/item/' + it.id), 'mgr-name'),
          h('div', { class: 'updown' },
            h('button', { type: 'button', class: 'btn ud', 'aria-label': '往上', disabled: i === 0, onclick: () => move(it.id, -1) }, '▲'),
            h('button', { type: 'button', class: 'btn ud', 'aria-label': '往下', disabled: i === items.length - 1, onclick: () => move(it.id, 1) }, '▼')));
      })));
}

async function pageItem(show, id) {
  const it = await boats.getItem(id);
  if (!it || it.deleted) return go('#/boats');
  const boat = await boats.getBoat(it.boatId);
  const history = await prices.getPriceHistory(it.boatId, it.id);
  const toggleActive = async () => {
    if (it.active) {
      const ok = await confirmDialog({ title: `停用「${it.name}」？`, text: '停用后开单时不会出现这个鱼名，旧单都还在。', ok: '停用', danger: true });
      if (!ok) return;
      await boats.setItemActive(id, 0);
      undoBar(`已停用「${it.name}」`, async () => { await boats.setItemActive(id, 1); route(); });
    } else {
      await boats.setItemActive(id, 1);
      toast('已启用');
    }
    route();
  };
  const delAlias = async (a) => {
    const ok = await confirmDialog({ title: `删掉写法「${a.text}」？`, ok: '删掉', danger: true });
    if (!ok) return;
    try {
      const removed = await boats.removeAlias(id, a.text);
      if (removed) undoBar(`已删掉「${a.text}」`, async () => { await boats.restoreAlias(id, removed); route(); });
      route();
    } catch (e) { showError(e); }
  };
  const delItem = async () => {
    const ok = await confirmDialog({ title: `删除鱼名「${it.name}」？`, text: '删掉后开单时不会再出现，以前开过的单不受影响。', ok: '删除', danger: true });
    if (!ok) return;
    try {
      await boats.deleteItem(id);
      undoBar(`已删除「${it.name}」`, async () => { await boats.restoreItem(id); route(); });
      go('#/boat/' + it.boatId);
    } catch (e) { showError(e); }
  };
  show(
    topBar(it.name, () => go('#/boat/' + it.boatId)),
    h('div', { class: 'stack' },
      h('p', null, `渔船：${boat?.name ?? ''}`),
      it.active ? null : h('div', { class: 'hint red' }, '这个鱼名已经停用'),
      h('div', { class: 'row2' },
        btn('改名', async () => {
          const name = await textPrompt({ title: '新的鱼名', value: it.name });
          if (!name || name === it.name) return;
          try { await boats.renameItem(id, name); toast('已改名'); route(); } catch (e) { showError(e); }
        }, 'plain'),
        btn(it.active ? '停用' : '重新启用', toggleActive, it.active ? 'danger-outline' : 'primary')),
      btn([icon('trash'), '删除这个鱼名'], delItem, 'danger-outline'),

      section('这艘船的其他写法',
        h('p', null, '同一种鱼，这艘船单上可能写成别的名字。'),
        it.aliases.length ? it.aliases.map((a) => h('div', { class: 'alias' },
          h('span', { class: 'text' }, a.text),
          a.auto ? h('span', { class: 'tag yellow' }, '自动学习') : null,
          h('button', { type: 'button', class: 'line-del', 'aria-label': '删掉这个写法', onclick: () => delAlias(a) }, icon('x')))) : h('p', null, '还没有'),
        btn([icon('plus'), '加一个写法'], async () => {
          const text = await textPrompt({ title: `「${it.name}」还会写成什么？` });
          if (!text) return;
          try { await boats.addAlias(id, text); toast('已加上'); route(); } catch (e) { showError(e); }
        }, 'plain')),

      section('价格历史',
        history.length ? history.map((r) => h('div', { class: 'hist' },
          h('b', null, `RM ${formatRM(r.priceCents)}`),
          h('span', null, r.from === r.to ? formatDateCN(r.from) : `${formatDateCN(r.from)} ~ ${formatDateCN(r.to)}`)))
          : h('p', null, '还没有价钱记录。开单时填了单价就会自动记下来。'))));
}

// ═════════ 月结 ═════════
async function pageMonthly(show) {
  const boatList = await boats.listBoats(true);
  if (!boatList.length) return show(topBar('月结', () => go('#/home')), h('p', { class: 'big-text' }, '还没有渔船。'));
  if (!boatList.some((b) => b.id === state.monBoat)) {
    state.monBoat = boatList.find((b) => b.id === state.settings?.lastBoatId)?.id || boatList[0].id;
  }
  const b = boatList.find((x) => x.id === state.monBoat);
  const list = (await receipts.listReceipts())
    .filter((r) => r.boatId === b.id && monthOf(r.date) === state.monMonth)
    .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : (x.savedAt || 0) - (y.savedAt || 0)));
  const total = list.reduce((s, r) => s + r.totalCents, 0);
  const byFish = new Map();
  let totalQty = 0;
  for (const r of list) {
    for (const l of r.lines) {
      const k = l.itemName || '未命名';
      const cur = byFish.get(k) || { name: k, qtyMilli: 0, amountCents: 0 };
      cur.qtyMilli += l.qtyMilli || 0;
      cur.amountCents += l.amountCents || 0;
      totalQty += l.qtyMilli || 0;
      byFish.set(k, cur);
    }
  }
  const fishStats = [...byFish.values()].sort((x, y) => y.amountCents - x.amountCents || y.qtyMilli - x.qtyMilli);
  const settledAt = b.settled?.[state.monMonth] || null;
  const toggleSettled = async () => {
    const ok = await confirmDialog(settledAt
      ? { title: '改回未结清？', text: `${b.name}　${formatMonthCN(state.monMonth)}`, ok: '改回未结清' }
      : { title: '标成这个月已结清？', text: `${b.name}　${formatMonthCN(state.monMonth)}　RM ${formatRM(total)}`, ok: '已结清' });
    if (!ok) return;
    try {
      await boats.setMonthSettled(b.id, state.monMonth, !settledAt);
      toast(settledAt ? '已改回未结清' : '已标成结清');
      route();
    } catch (e) { showError(e); }
  };
  const settledLine = settledAt ? '（已结清）' : '';
  const text = (state.monTab === 'fish'
    ? [
      `${b.name}　${formatMonthCN(state.monMonth)} 按鱼统计${settledLine}`,
      '──────────',
      ...fishStats.map((f) => `${f.name}　${formatQty(f.qtyMilli)} 公斤　RM ${formatRM(f.amountCents)}`),
      '──────────',
      `共 ${fishStats.length} 种鱼　${formatQty(totalQty)} 公斤`,
      `总共 RM ${formatRM(total)}`,
    ]
    : [
      `${b.name}　${formatMonthCN(state.monMonth)}${settledLine}`,
      '──────────',
      ...list.map((r) => `${formatDateCN(r.date)}　单号 ${r.no || '—'}　RM ${formatRM(r.totalCents)}`),
      '──────────',
      `共 ${list.length} 张单　${formatQty(totalQty)} 公斤`,
      `总共 RM ${formatRM(total)}`,
    ]).join('\n');
  const monBoatOpts = boatList.map((x) => ({
    label: x.name + (x.active ? '' : '（已停用）') + (x.settled?.[state.monMonth] ? ' ✓已结清' : ''),
    value: x.id,
  }));
  const ro = readOnly();
  show(
    topBar('月结', () => go('#/home')),
    h('div', { class: 'stack' },
      btn([icon('boat'), h('span', { class: 'grow' }, `渔船：${b.name}`), icon('down')], async () => {
        const v = await chooseDialog({ title: '哪艘船？', options: monBoatOpts });
        if (v) { state.monBoat = v; route(); }
      }, 'plain'),
      monthBar(state.monMonth, (v) => { state.monMonth = v; route(); }),
      h('div', { class: 'summary-card flat' },
        h('div', { class: 'sum-label' }, `这个月 ${list.length} 张单${totalQty ? ` · 共 ${formatQty(totalQty)} 公斤` : ''}`),
        h('div', { class: 'sum-big' }, h('small', null, 'RM '), formatRM(total))),
      settledAt
        ? h('div', { class: 'settled-bar' },
          icon('check'),
          h('span', { class: 'grow' }, `已结清（${formatDateCN(todayStr(new Date(settledAt)))}）`),
          ro ? null : btn('改回未结清', toggleSettled, 'plain small-btn'))
        : (!ro && list.length ? btn([icon('check'), '标成这个月已结清'], toggleSettled, 'plain') : null),
      list.length ? h('div', { class: 'seg' },
        btn(`按单据（${list.length}）`, () => { state.monTab = 'receipts'; route(); }, state.monTab === 'receipts' ? 'on' : ''),
        btn(`按鱼统计（${fishStats.length}）`, () => { state.monTab = 'fish'; route(); }, state.monTab === 'fish' ? 'on' : '')) : null,
      !list.length ? h('p', { class: 'big-text' }, '这个月没有单。')
        : state.monTab === 'fish'
          ? fishStats.map((f) => h('div', { class: 'fish-sum' },
            h('div', { class: 'grow' },
              h('div', { class: 'fish-sum-name' }, f.name),
              h('div', { class: 'fish-sum-qty' }, `${formatQty(f.qtyMilli)} 公斤`)),
            h('div', { class: 'fish-sum-amt' }, `RM ${formatRM(f.amountCents)}`)))
          : list.map((r) => recordCard(r, false)),
      list.length ? btn('复制成文字（可以贴到聊天里）', () => copyText(text), 'primary big') : null));
}

// ═════════ 设定 ═════════
async function pageSettings(show) {
  await refreshSettings();
  const s = state.settings;
  const [counts, backups, photos, conflicts, lastSyncAt, photoFailSince] = await Promise.all([
    db.countLocal(), db.listBackups(), db.countPhotos(), db.listConflicts(), db.getMeta('lastSyncAt'), db.getMeta('photoFailSince')]);
  const ro = readOnly();

  // 登出：资料要先全部传上云端，才清掉这台手机的资料（下次登录会拿回来）
  const doLogout = async () => {
    if (await db.countPending()) await sync.syncNow();
    const left = await db.countPending();
    const photoLeft = (await db.photosToUpload(Infinity)).length;
    if (left || photoLeft) {
      return alertDialog(`还有 ${left + photoLeft} 笔资料没传上云端。请连上网，等主页显示「已同步」再登出，不然这些资料会不见。`);
    }
    const ok = await confirmDialog({ title: '要登出吗？', text: '登出后这台手机上的资料会清掉（云端都还在），下次用同一个帐号登录会自动拿回来。', ok: '登出', danger: true });
    if (!ok) return;
    await sync.logout();
    await db.deleteDB();
    location.hash = '';
    location.reload();
  };

  const toggleRO = async () => {
    if (!s.readOnly) {
      const ok = await confirmDialog({ title: '开启只读模式？', text: '开启后只能看记录和月结，不能开单和修改。关闭时要再登录一次确认。', ok: '开启' });
      if (!ok) return;
      await db.saveSettings({ readOnly: 1 });
    } else {
      if (!(await confirmIdentity('关闭只读模式'))) return alertDialog('要用这台手机登录的那个帐号才能关闭');
      await db.saveSettings({ readOnly: 0 });
    }
    await refreshSettings();
    toast(state.settings.readOnly ? '只读模式已开启' : '只读模式已关闭');
    route();
  };

  const togglePin = async () => {
    if (s.pinHash) {
      const pin = await pinPrompt('请输入现在的密码');
      if (pin == null) return;
      if ((await hashPin(pin, s.pinSalt)) !== s.pinHash) return alertDialog('密码不对');
      await db.saveSettings({ pinHash: null, pinSalt: null });
      toast('应用锁已关闭');
    } else {
      const p1 = await pinPrompt('设一个 4 位数字密码');
      if (p1 == null) return;
      const p2 = await pinPrompt('再输入一次');
      if (p2 == null) return;
      if (p1 !== p2) return alertDialog('两次不一样，请重新设');
      const salt = randomSalt();
      await db.saveSettings({ pinHash: await hashPin(p1, salt), pinSalt: salt });
      await alertDialog('应用锁已开启。下次打开要输入密码。忘记密码可以再登录一次打开。');
    }
    route();
  };

  // 管理员：输入口令后，这台手机看得到所有帐号的意见
  const adminBox = () => section('管理员',
    h('p', null, s.admin ? '这台手机是管理员：意见箱看得到所有人写的意见。' : '输入管理员口令后，这台手机可以看到所有人写的意见。'),
    s.admin
      ? btn('退出管理员', async () => {
        try { await sync.adminLogout(); toast('已退出管理员'); route(); } catch (e) { showError(e); }
      }, 'plain')
      : btn([icon('lock'), '输入管理员口令'], async () => {
        const pw = await askSecret('管理员口令');
        if (!pw) return;
        try {
          await sync.adminLogin(pw);
          await alertDialog('好了。这台手机现在是管理员，意见箱看得到所有人写的意见。要收通知的话，打开上面的「有人写意见时通知我」。', { title: '已开启管理员' });
          route();
        } catch (e) { showError(e); }
      }, 'plain'));

  // 通知：每台手机自己选要收哪几种
  // 天气：背景照所在地方的天气；按一下用手机定位，更准
  const weatherBox = () => {
    const w = freshWeather();
    const where = { gps: '按手机定位', ip: '按网络的大概位置', default: '按马六甲' };
    return section('天气',
      h('p', null, '背景的天空会照你所在地方现在的天气：晴天、多云、小雨、下雨、暴雨、打雷。'),
      h('p', null, w ? `现在：${WEATHER_NAMES[weatherKind(w.code, w.rain)]}${w.temp != null ? ` ${Math.round(w.temp)}°` : ''}（${where[w.src] || ''}）` : '现在：还没拿到天气（要有网络）'),
      // RainViewer 免费使用的条件：要注明资料来源并附连结
      h('p', null, '下雨资料来自雷达：', h('a', { href: 'https://www.rainviewer.com/', target: '_blank', rel: 'noopener' }, 'RainViewer')),
      s.weatherGeo
        ? btn('不用手机定位', async () => { await db.saveSettings({ weatherGeo: null }); await refreshSettings(); await refreshWeather(true); route(); }, 'plain')
        : btn([icon('cloud'), '用手机定位（天气更准）'], async () => {
          try {
            await db.saveSettings({ weatherGeo: await getPlace() });
            await refreshSettings();
            toast('好了，天气照你所在的地方');
          } catch {
            await alertDialog('没有拿到位置（可能没有允许）。先用网络的大概位置。');
          }
          await refreshWeather(true);
          route();
        }, 'plain'));
  };
  const notifyBox = () => {
    if (!sync.pushSupported()) {
      return section('通知', h('p', null, isIOS() && !isStandalone() ? '要先把「算鱼账」加到主屏幕，从桌面打开，才能收通知。' : '这台手机不支持通知。'));
    }
    const n = s.notify || {};
    const blocked = Notification.permission === 'denied';
    const flip = async (key) => {
      const next = { rest: n.rest ? 1 : 0, problems: n.problems ? 1 : 0, feedback: n.feedback ? 1 : 0 };
      next[key] = next[key] ? 0 : 1;
      const close = openLayer([h('div', { class: 'spinner' }), h('p', { class: 'big-text' }, '正在设定通知…')]);
      try {
        await sync.setNotify(next);
        close();
        toast(next[key] ? '已开启，手机会收到通知' : '已关闭');
      } catch (e) {
        close();
        showError(e);
      }
      route();
    };
    const sw = (key, label, sub) => btn([
      h('span', { class: 'grow sw-text' }, h('b', null, label), h('span', null, sub)),
      h('span', { class: 'switch' + (n[key] ? ' on' : '') }, n[key] ? '开' : '关'),
    ], () => flip(key), 'row sw-row');
    return section('通知',
      blocked ? h('div', { class: 'hint red' }, '手机把通知挡住了。请到手机的「设定 → 应用 → 算鱼账（或 Chrome）→ 通知」打开。') : null,
      sw('rest', '晚上 9 点提醒休息', '算鱼账关着也会跳通知'),
      sw('problems', '出问题时提醒', '照片存不进 Google Drive、拍照识别一直失败、资料传不上云端'),
      sw('feedback', '有人写意见时通知我', s.admin ? '管理员：任何人写了意见都会马上跳通知' : '同一个帐号的另一台手机写了意见，马上跳通知'),
      (n.rest || n.problems || n.feedback) && !blocked ? btn([icon('check'), '发一个测试通知'], async () => {
        try { await sync.testPush(); toast('已发出，请看手机上方'); } catch (e) { showError(e); }
      }, 'plain') : null);
  };

  const thisMonth = monthOf(todayStr());
  const lastExport = s.lastPhotoExport?.[thisMonth];
  // 手机号/用户名：先显示手机里记得的，有网再问云端（别的手机可能改过）
  const loginLine = h('p', null, `手机号/用户名：${s.loginName || '还没有设定'}`);
  sync.accountInfo().then((i) => { loginLine.textContent = `手机号/用户名：${i.loginName || '还没有设定'}`; }).catch(() => {});
  show(
    topBar('设定', () => go('#/home')),
    section('帐号',
      s.email ? h('p', null, `Google：${s.email}`) : null,
      loginLine,
      ro ? null : btn(s.loginName ? '改手机号/用户名或密码' : '设定手机号或用户名登录', async () => { await editLogin(); route(); }, 'plain'),
      h('p', null, `这部手机的名字：${deviceLabel()}`),
      h('p', { class: 'sub' }, '一家人用同一个帐号时，修改记录会写是哪部手机改的单。'),
      ro ? null : btn('改这部手机的名字', async () => {
        const name = await textPrompt({ title: '这部手机叫什么？', hint: '例如：妈妈的手机', value: s.deviceName || '', maxLength: 20 });
        if (name === null) return;
        await db.saveSettings({ deviceName: name.trim().slice(0, 20) || null });
        await refreshSettings();
        route();
      }, 'plain'),
      ro ? null : btn('登出其他所有手机', async () => {
        const ok = await confirmDialog({ title: '登出其他所有手机？', text: '旧手机、丢了的手机都会被登出，要重新登录才能看和改。这部手机不会被登出。', ok: '登出其他手机', danger: true });
        if (!ok) return;
        try {
          const out = await sync.logoutOthers();
          toast(out.count ? `已登出其他 ${out.count} 部手机` : '没有其他手机登录着');
        } catch (e) {
          if (e.status === 404) return alertDialog('云端还没更新，这个功能暂时不能用。');
          showError(e);
        }
      }, 'danger-outline'),
      ro ? null : btn('登出', doLogout, 'danger-outline')),
    notifyBox(),
    weatherBox(),
    section('抄到纸单',
      btn([h('span', { class: 'grow sw-text' }, h('b', null, '抄好一行就打勾'), h('span', null, '点一下那行的金额，那行变灰，不会抄重或漏抄')),
        h('span', { class: 'switch' + (copyOn() ? ' on' : '') }, copyOn() ? '开' : '关')], async () => {
        await db.saveSettings({ copyTicks: copyOn() ? 0 : 1 });
        route();
      }, 'row sw-row')),
    adminBox(),
    section('只读模式',
      h('p', null, s.readOnly ? '现在：开着（只能看，不能改）' : '现在：关着'),
      btn(s.readOnly ? '关闭只读模式' : '开启只读模式', toggleRO, 'plain')),
    ro ? null : section('应用锁',
      h('p', null, s.pinHash ? '现在：开着' : '现在：关着'),
      btn(s.pinHash ? '关闭应用锁' : '开启应用锁', togglePin, 'plain')),
    conflicts.length && !ro ? btn([icon('alert'), `有 ${conflicts.length} 笔资料需要检查`, icon('next')], () => go('#/conflicts'), 'queue-btn') : null,
    section('云端',
      h('p', null, `上次同步：${lastSyncAt ? formatDateTime(lastSyncAt) : '还没有'}`),
      h('p', null, `照片：本机 ${photos.local} 张 ／ 云端已存 ${photos.cloud} 张`),
      photoFailSince ? h('div', { class: 'hint' }, '照片暂时传不上云端，会自动再试') : null,
      btn('现在同步', async () => {
        const r = await sync.syncNow();
        toast(r === 'ok' ? '同步好了' : r === 'disabled' ? '云端还没设定好' : '现在连不上，等一下会自动再试', r === 'ok' ? 'ok' : 'error');
        route();
      }, 'plain')),
    section('资料',
      h('p', null, `本机单据：${counts.receipts} 张`),
      h('p', null, `本机照片：${counts.photos} 张`),
      h('p', null, `${formatMonthCN(thisMonth)}照片上次导出：${lastExport ? formatDateTime(lastExport) : '还没有'}`),
      h('p', null, `上次自动备份：${s.lastBackupAt ? formatDateTime(s.lastBackupAt) : '还没有'}`)),
    section('自动备份（每 7 天一份，留最近 4 份）',
      backups.length ? backups.map((b) => h('div', { class: 'mgr-row' },
        h('div', { class: 'grow' }, `${formatDateTime(b.createdAt)}（${b.receipts} 张单）`),
        btn('导出', () => shareOrDownload(new Blob([b.json], { type: 'application/json' }), `算鱼账自动备份-${todayStr(new Date(b.createdAt))}.json`), 'small-btn')))
        : h('p', null, '还没有自动备份')),
    btn([icon('pencil'), '意见箱'], () => go('#/feedback'), 'plain'),
    btn([icon('receipt'), '使用教程'], showTutorial, 'plain'),
    h('p', { class: 'version' }, `算鱼账　第 ${APP_VERSION} 版`));
}

// ═════════ 意见箱 ═════════
// 妈妈点几个现成的、或写几个字（可以按键盘上的麦克风说话）→ 送到云端，另一台手机马上收到通知
// 没网就先存在手机里，有网同步时自动送出。下面列出以前的意见，处理好了可以标起来
const FEEDBACK_TAGS = ['字太小', '看不懂', '算错钱', '拍照认不出', '太慢', '按错了', '其他']; // 跟 worker.js 的一样
const PAGE_NAMES = [['#/home', '主页'], ['#/new', '开新单'], ['#/batch', '拍很多张'], ['#/edit', '开单页'], ['#/confirm', '核对页'],
  ['#/records', '看记录'], ['#/receipt', '单据'], ['#/trash', '回收站'], ['#/boats', '渔船管理'], ['#/boat', '渔船'],
  ['#/item', '鱼名'], ['#/monthly', '月结'], ['#/settings', '设定'], ['#/conflicts', '两部手机同时改的'], ['#/dups', '存了两次的单']];
const pageName = (hash) => PAGE_NAMES.find(([p]) => hash === p || hash.startsWith(p + '/'))?.[1] || '主页';

const whoAmI = () => { const s = state.settings || {}; return String(s.name || s.loginName || s.email || '').slice(0, 40); };

// 看意见附的照片、视频：一小块一小块从云端拿回来（还没送出的直接用手机里的）
async function viewFeedbackFile(file) {
  toast('正在打开，请稍等…');
  let blob;
  try { blob = await sync.feedbackFile(file); } catch (e) { return showError(e); }
  const url = URL.createObjectURL(blob);
  const isVideo = file.mime.startsWith('video/');
  const media = isVideo
    ? h('video', { src: url, class: 'photo-big', controls: true, playsinline: true, autoplay: true })
    : h('img', { src: url, class: 'photo-big', alt: '意见附的照片' });
  const close = openLayer([
    media,
    h('div', { class: 'row2' }, isVideo ? null : btn('放大 / 缩小', () => media.classList.toggle('zoom'), 'plain'), btn('关闭', () => close(), 'primary')),
  ], { full: true, onClose: () => URL.revokeObjectURL(url) });
}

function feedbackCard(f, { queued = false, admin = false } = {}) {
  const c = f.context || {};
  const files = f.files || c.files || [];
  const card = h('section', { class: 'card stack fb-card' + (f.done ? ' done' : '') },
    h('div', { class: 'fb-top' },
      h('span', null, formatDateTime(f.createdAt || c.writtenAt || Date.now())),
      queued ? h('span', { class: 'tag yellow' }, '还没送出') : f.done ? h('span', { class: 'tag green' }, '处理好了') : h('span', { class: 'tag' }, '还没处理')),
    f.tags?.length ? h('div', { class: 'chips' }, f.tags.map((t) => h('span', { class: 'tag' }, t))) : null,
    f.text ? h('p', { class: 'fb-body' }, f.text) : null,
    files.length ? h('div', { class: 'row2 fb-files' }, files.map((x, i) =>
      btn([icon(x.mime.startsWith('video/') ? 'eye' : 'image'), x.mime.startsWith('video/') ? '看视频' : '看照片'], () => viewFeedbackFile(x), 'plain'))) : null,
    admin && f.from ? h('div', { class: 'fb-from' }, `来自：${f.from}`) : null,
    h('div', { class: 'fb-meta' }, [c.version, c.page ? `在「${c.page}」写的` : ''].filter(Boolean).join('　')));
  if (!queued) {
    card.append(btn(f.done ? '改回没处理' : [icon('check'), '标成处理好了'], async () => {
      try {
        await (admin ? sync.markAnyFeedback(f.id, !f.done) : sync.markFeedback(f.id, !f.done));
        toast(f.done ? '已改回没处理' : '已标成处理好了');
        route();
      } catch (e) { showError(e); }
    }, 'plain'));
  }
  return card;
}

async function pageFeedback(show) {
  const picked = new Set();
  const ta = h('textarea', { class: 'big-input fb-text', maxlength: '1000', placeholder: '哪里不好用？想改什么？' });
  const chips = h('div', { class: 'chips' }, FEEDBACK_TAGS.map((t) => {
    const b = btn(t, () => { picked.has(t) ? picked.delete(t) : picked.add(t); b.classList.toggle('on', picked.has(t)); }, 'chip');
    return b;
  }));
  // 附的照片、视频：照片缩小成 JPEG；视频最多约 50MB（大约 30 秒），最多 3 个
  const attached = []; // { id, mime, data: ArrayBuffer, url }
  const FB_MAX_FILES = 3, FB_MAX_BYTES = 50_000_000;
  const attachBox = h('div', { class: 'stack' });
  const addBtn = btn([icon('camera'), '加照片或视频'], async () => {
    const picks = await pickFiles('image/*,video/*');
    for (const f of picks) {
      if (attached.length >= FB_MAX_FILES) { await alertDialog(`最多附 ${FB_MAX_FILES} 个照片或视频。`); break; }
      try {
        let mime, data;
        if (f.type.startsWith('image/') || /\.(jpe?g|png|heic|webp)$/i.test(f.name)) {
          const { blob } = await ocr.compressImage(f);
          mime = 'image/jpeg';
          data = await blob.arrayBuffer();
        } else {
          mime = f.type || (/\.mov$/i.test(f.name) ? 'video/quicktime' : /\.webm$/i.test(f.name) ? 'video/webm' : 'video/mp4');
          if (!['video/mp4', 'video/quicktime', 'video/webm'].includes(mime)) { await alertDialog('这种视频传不上去，请换一个。'); continue; }
          if (f.size > FB_MAX_BYTES) { await alertDialog('视频太长了（最多约 30 秒），请拍短一点。'); continue; }
          data = await f.arrayBuffer();
        }
        const url = URL.createObjectURL(new Blob([data], { type: mime }));
        objectUrls.push(url);
        attached.push({ id: crypto.randomUUID(), mime, data, url });
      } catch (e) { showError(e); }
    }
    paintAttach();
  }, 'plain');
  const paintAttach = () => {
    attachBox.replaceChildren(...attached.map((a) => h('div', { class: 'fb-att' },
      a.mime.startsWith('video/')
        ? h('video', { src: a.url, class: 'fb-att-media', controls: true, playsinline: true, preload: 'metadata' })
        : h('img', { src: a.url, class: 'fb-att-media', alt: '要附的照片' }),
      btn([icon('x'), '拿掉'], () => { attached.splice(attached.indexOf(a), 1); paintAttach(); }, 'plain small-btn'))));
    addBtn.hidden = attached.length >= FB_MAX_FILES;
  };
  let sending = false;
  const sendBtn = btn([icon('check'), '送出'], () => send(), 'primary big');
  const send = async () => {
    const text = ta.value.trim();
    if (!text && !picked.size && !attached.length) return alertDialog('请点一个上面的按钮，或写几个字。');
    if (sending) return;
    sending = true;
    sendBtn.disabled = true;
    try {
      const r = await sync.sendFeedback({
        id: crypto.randomUUID(), text, tags: [...picked],
        files: attached.map(({ id, mime, data }) => ({ id, mime, data })),
        context: { version: `第 ${APP_VERSION} 版`, page: pageName(prevHash), device: navigator.userAgent.slice(0, 200), from: whoAmI(), writtenAt: Date.now() },
      }, (n, total) => { sendBtn.textContent = `正在送出 ${n} / ${total}，请不要离开`; });
      await alertDialog(r === 'sent' ? '已经送出了，谢谢！' : '现在没网，先存在手机里，有网会自动送出。', { title: '收到了' });
      route();
    } catch (e) {
      sending = false;
      sendBtn.disabled = false;
      sendBtn.replaceChildren(icon('check'), '送出');
      showError(e);
    }
  };
  const listBox = h('div', { class: 'stack' }, h('div', { class: 'spinner' }));
  show(
    topBar('意见箱', () => go(prevHash && prevHash !== '#/feedback' ? prevHash : '#/home')),
    h('section', { class: 'card stack' },
      h('h2', { class: 'sec' }, '哪里不好用？'),
      h('p', null, '点下面的，或写几个字都可以。不会打字的话，可以按键盘上的麦克风说话。'),
      chips, ta, attachBox, addBtn,
      sendBtn),
    h('h2', { class: 'sec' }, state.settings?.admin ? '所有人写的（管理员）' : '以前写的'),
    listBox);
  const queued = await sync.feedbackOutbox();
  try {
    let admin = !!state.settings?.admin;
    let items;
    if (admin) {
      try {
        ({ items } = await sync.listAllFeedback());
      } catch (e) {
        if (e.code !== 'not_admin') throw e;
        admin = false; // 云端说已经不是管理员（例如登出过）：改回只看自己的
        await db.saveSettings({ admin: 0 });
        await refreshSettings();
      }
    }
    if (!admin) ({ items } = await sync.listFeedback());
    const rest = items.filter((f) => !queued.some((q) => q.id === f.id));
    const cards = [...queued.map((f) => feedbackCard(f, { queued: true })), ...rest.map((f) => feedbackCard(f, { admin }))];
    listBox.replaceChildren(...(cards.length ? cards : [h('p', { class: 'big-text' }, '还没有意见。')]));
  } catch {
    listBox.replaceChildren(...queued.map((f) => feedbackCard(f, { queued: true })), h('div', { class: 'hint' }, '要连上网才看得到以前的意见。'));
  }
}

// ═════════ 同步冲突 ═════════
// 两台手机改了同一笔：先传上去的已经在用，另一份存在这里，让人看过再决定。没选的那份不删
// 单据：两边改的不是同一格（例如一部改数量、一部改单价）就可以「两边都要」，合成一份
async function pageConflicts(show) {
  const list = await db.listConflicts();
  const fmt = { date: (d) => formatDateCN(d), qty: formatQty, rm: formatRM };
  const describe = async (store, row) => {
    if (!row) return h('p', null, '（已经没有了）');
    if (store === 'receipts') return row.deleted ? h('p', { class: 'big-text' }, '（这份是删掉的）') : slipView(row);
    return h('p', { class: 'big-text' }, `${row.name ?? ''}${row.deleted ? '（已删除）' : ''}${row.active === 0 ? '（已停用）' : ''}`);
  };
  const who = (row, fallback) => row?.savedBy || fallback;
  // 这一份比改之前改了什么（白话）
  const changed = (base, row) => (base && row && !row.deleted ? receipts.describeChange(base, receipts.snapshot(row), fmt).filter((x) => !x.startsWith('总数')) : []);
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
    route();
  };
  const merge = async (c) => {
    try {
      await receipts.applyMerge(c.id, deviceLabel());
      sync.kick();
      toast('两边改的都留下了', 'ok');
      route();
    } catch (e) { showError(e); }
  };
  const cards = [];
  for (const c of list) {
    const cur = await db.dbGet(c.store, c.rowId);
    if (c.store !== 'receipts') {
      cards.push(h('section', { class: 'card stack' },
        h('h2', { class: 'sec' }, { boats: '渔船', items: '鱼名', photos: '照片' }[c.store] || ''),
        h('div', { class: 'hint' }, '上面这份：现在在用的'), await describe(c.store, cur),
        h('div', { class: 'hint' }, '下面这份：被盖掉的（另一台手机或改之前的）'), await describe(c.store, c.local),
        h('div', { class: 'row2' }, btn('用上面这份', () => resolve(c, false), 'primary'), btn('用下面这份', () => resolve(c, true), 'plain'))));
      continue;
    }
    const m = receipts.mergeEdits(cur, c.local);
    const ok = !m.clash.length;
    const nameA = who(cur, '现在在用的');
    const nameB = who(c.local, '另一部手机');
    const sameName = nameA === nameB;
    const labA = sameName ? '上面这份（现在在用的）' : `上面这份：${nameA}改的（现在在用的）`;
    const labB = sameName ? '下面这份（被盖掉的）' : `下面这份：${nameB}改的（被盖掉的）`;
    const chA = changed(m.base, cur);
    const chB = changed(m.base, c.local);
    const r0 = cur || c.local;
    const merged = ok ? { ...cur, lines: m.lines, no: m.no, date: m.date } : null;
    cards.push(h('section', { class: 'card stack' },
      h('h2', { class: 'sec' }, `${r0.boatName}　单号 ${r0.no || '（没填）'}`),
      ok ? h('div', { class: 'hint stack' },
        h('b', null, '两部手机改的地方不一样，可以两边都要：'),
        ...chA.map((x) => h('div', null, `${sameName ? '' : nameA + '：'}${x}`)),
        ...chB.map((x) => h('div', null, `${sameName ? '' : nameB + '：'}${x}`)),
        h('div', null, `合起来总数 RM ${formatRM(sumTotal(m.lines))}`))
        : h('div', { class: 'hint red stack' }, h('b', null, '两部手机改了同一个地方，请对着纸单选一份：'), ...m.clash.map((x) => h('div', null, x))),
      ok ? btn('两边改的都要（合成一份）', () => merge(c), 'primary big') : null,
      ok ? h('details', null, h('summary', null, '看合起来的样子'), await slipView(merged)) : null,
      h('div', { class: 'hint' }, labA), chA.length && !ok ? h('div', { class: 'stack' }, ...chA.map((x) => h('div', null, '改了：' + x))) : null, await describe('receipts', cur),
      h('div', { class: 'hint' }, labB), chB.length && !ok ? h('div', { class: 'stack' }, ...chB.map((x) => h('div', null, '改了：' + x))) : null, await describe('receipts', c.local),
      h('div', { class: 'row2' }, btn('只要上面这份', () => resolve(c, false), ok ? 'plain' : 'primary'), btn('只要下面这份', () => resolve(c, true), 'plain'))));
  }
  show(
    topBar('两部手机同时改的', () => go('#/home')),
    h('p', { class: 'step' }, '两台手机改了同一笔资料，两份都留着。请看一下要哪一份。'),
    cards.length ? h('div', { class: 'stack' }, cards) : h('p', { class: 'big-text' }, '都检查好了。'));
}

boot();
