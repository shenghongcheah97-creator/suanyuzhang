// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// login.js —— 第一次打开、登录、开帐号、忘记密码、确认是本人、应用锁

import { h, btn, icon, fill, mount, freshPage, openLayer, confirmDialog, alertDialog, toast, keypad } from './ui.js';
import * as db from './db.js';
import * as sync from './sync.js';
import { state, refreshSettings } from './common.js';

export const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;

let ready = () => {}; // 登录好了要做什么（app.js 给的）
export const onLogin = (cb) => { ready = cb; };
const page = (...nodes) => { freshPage(); document.getElementById('tabbar')?.remove(); mount(...nodes); };

// 登录这几页还没有网址：往里面走一层就多占一格历史，手机的返回键才会回到上一个画面，不会直接离开
let inside = false;
window.addEventListener('popstate', () => { if (inside) { inside = false; showLogin(); } });
const enter = (draw) => { if (!inside) { inside = true; history.pushState({ i: 0 }, ''); } draw(); };
const leave = () => (inside ? history.back() : showLogin());

// ═════════ 第一次打开 ═════════
export async function startFirstRun() {
  if (isIOS() && !isStandalone() && !(await db.getMeta('iosGuideDone'))) return showIOSGuide();
  showLogin();
}
export const installSteps = () => h('ol', { class: 'guide' },
  h('li', null, '点屏幕下面的「分享」按钮（方框里有个向上的箭头）'),
  h('li', null, '在出来的选单里找「添加到主屏幕」，点它'),
  h('li', null, '右上角点「添加」'),
  h('li', null, '回到手机桌面，点「算鱼账」图标打开'));
// iPhone：Safari 里和主屏幕上的资料是分开存的，一定要先装好再开始记账
function showIOSGuide() {
  page(
    h('h1', { class: 'title' }, '请先把「算鱼账」放到主屏幕'), installSteps(),
    h('div', { class: 'hint' }, '一定要从桌面的图标打开。在这个网页里记的账，装好之后会看不到。'),
    h('div', { class: 'footer-actions' }, btn('先不装，直接用', async () => {
      if (!(await confirmDialog({ title: '真的不装吗？', text: '在这里记的账，以后装到主屏幕后会看不到。', ok: '直接用', cancel: '回去安装', danger: true }))) return;
      await db.setMeta('iosGuideDone', 1);
      showLogin();
    }, 'link-btn')));
}

// ═════════ 登录 ═════════
// 只要一次，之后一直保持登录
export async function showLogin() {
  history.replaceState({ i: history.state?.i ?? 0 }, '');
  const box = h('div', { class: 'gbtn' }), msg = h('div', { class: 'stack' });
  page(
    h('div', { class: 'login-top' }, h('img', { src: 'icon-192.png', class: 'login-logo', alt: '' }), h('h1', { class: 'title app-name' }, '算鱼账'), h('p', { class: 'big-text' }, '拍一张纸单，帮你算好鱼钱')),
    h('div', { class: 'stack' }, box, msg,
      btn('用手机号登录', () => enter(() => showPasswordLogin('login')), 'plain big'),
      btn('我没有帐号，开一个', () => enter(() => showPasswordLogin('register')), 'link-btn')),
    h('p', { class: 'small-note center' }, '只要登录一次。换手机时用同一个帐号，资料会自动回来。'));
  try {
    await sync.renderGoogleButton(box, (credential) => afterLogin('google', { credential }, msg));
  } catch { fill(box, h('div', { class: 'hint' }, '连上网才能用 Google 登录')); }
}

// 手机号/用户名 + 密码的输入框（登录、开帐号、忘记密码、设定、确认身份共用）
function passwordFields({ name = '', twice = false, code = false } = {}) {
  const field = (props) => h('input', { class: 'big-input', ...props });
  const nameIn = field({ type: 'text', placeholder: '手机号（或用户名）', maxlength: '30', autocomplete: 'username', autocapitalize: 'off' });
  nameIn.value = name;
  const codeIn = code ? field({ type: 'text', placeholder: '找回码（12 个数字）', maxlength: '20', autocomplete: 'off', inputmode: 'numeric' }) : null;
  const pw = (label) => field({ type: 'password', placeholder: label, maxlength: '64', autocomplete: twice ? 'new-password' : 'current-password' });
  const pw1 = pw(code ? '新的密码（6 个字以上）' : twice ? '密码（6 个字以上）' : '密码'), pw2 = twice ? pw('再打一次密码') : null;
  const showBtn = btn([icon('eye'), h('span', null, '显示密码')], () => {
    const show = pw1.type === 'password';
    for (const el of [pw1, pw2]) if (el) el.type = show ? 'text' : 'password';
    showBtn.lastChild.textContent = show ? '遮住密码' : '显示密码';
  }, 'link-btn');
  return {
    nodes: [nameIn, codeIn, pw1, pw2, showBtn],
    enter: (run) => { for (const el of [nameIn, codeIn, pw1, pw2]) el?.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); }); },
    read() { // 回传 { name, password, code } 或错误文字
      const n = nameIn.value.trim();
      if (!n) return '请先打手机号或用户名';
      if (code && !codeIn.value.trim()) return '请打找回码';
      if (!pw1.value) return '请打密码';
      if (twice && pw1.value.length < 6) return '密码要 6 个字以上';
      if (twice && pw1.value !== pw2.value) return '两次密码不一样，请再打一次';
      return { name: n, password: pw1.value, ...(code ? { code: codeIn.value.trim() } : {}) };
    },
  };
}
// 0123456789 → 012-345 6789：分开来才看得出有没有打错
const spaced = (n) => (/^\d{9,12}$/.test(n) ? `${n.slice(0, 3)}-${n.slice(3, n.length - 4)} ${n.slice(-4)}` : n);

function showPasswordLogin(mode) {
  const reg = mode === 'register', recover = mode === 'recover';
  const f = passwordFields({ twice: mode !== 'login', code: recover }), msg = h('div', { class: 'stack' });
  const submit = async () => {
    const v = f.read();
    if (typeof v === 'string') return fill(msg, h('div', { class: 'hint red' }, v));
    if (reg && !(await confirmDialog({ title: spaced(v.name), text: `${/^\d+$/.test(v.name) ? '手机号' : '用户名'}没打错吧？以后登录、换手机都要用它。`, ok: '没错，开帐号', cancel: '回去改' }))) return;
    afterLogin(reg ? 'register' : recover ? 'recover' : 'password', v, msg);
  };
  f.enter(submit);
  page(
    h('header', { class: 'topbar' }, btn([icon('back'), '返回'], leave, 'back'), h('h1', null, reg ? '开新帐号' : recover ? '忘记密码' : '登录')),
    h('div', { class: 'stack' },
      reg ? h('p', { class: 'small-note' }, '最好用手机号，比较不会忘。不会发短信。') : null,
      recover ? h('p', { class: 'small-note' }, '找回码是以前在「设定 → 帐号」拿到、抄下来的 12 个数字。') : null,
      f.nodes, msg, btn(reg ? '开帐号' : recover ? '换新密码并登录' : '登录', submit, 'primary big'),
      mode === 'login' ? btn('忘记密码', () => showPasswordLogin('recover'), 'link-btn') : null,
      recover ? h('p', { class: 'small-note' }, '没有找回码：如果还有一部手机登录着，在那部手机「设定 → 帐号」就能改密码。') : null,
      reg ? btn('我有帐号，去登录', () => showPasswordLogin('login'), 'link-btn') : mode === 'login' ? btn('我没有帐号，开一个', () => showPasswordLogin('register'), 'link-btn') : null));
}

// 登录回来的帐号是不是这台手机原来那本账（没登录过的手机一律算是）
function sameAccount(out) {
  const s = state.settings || {};
  if (s.account) return out.account === s.account;
  if (s.email) return !!out.email && out.email === s.email; // 旧版只记了 email
  return true;
}
const errText = (e, kind) => (kind === 'recover' && e.status === 404 ? '云端还没更新，这个功能暂时不能用。' : e.userMessage || '没有成功，请检查网络再试一次');

async function afterLogin(kind, body, msg) {
  fill(msg, h('div', { class: 'spinner' }), h('p', { class: 'big-text' }, '正在登录…'));
  let out;
  try { out = await sync.authenticate(kind, body); } catch (e) { return fill(msg, h('div', { class: 'hint red' }, errText(e, kind))); }
  if (!sameAccount(out)) { // 被登出后换了别的帐号登录：这台手机的资料是原来那本账的，不能混进去
    await sync.discardSession(out);
    return fill(msg, h('div', { class: 'hint red' }, `这台手机的资料属于「${state.settings.loginName || state.settings.email || '原来的帐号'}」，请用那个帐号登录。`));
  }
  const fresh = !state.settings?.account && !state.settings?.email;
  await sync.useSession(out);
  await refreshSettings();
  inside = false;
  await setUpAccount(fresh);
}
// 登录后：拿回这个帐号在云端的资料
// fresh = 这台手机以前没登录过任何帐号。只有这时才把手机里已有的资料当成新的传上去；
// 同一个帐号重新登录（例如登录过期）不能重置，不然每一笔都会变成「两台手机改了同一笔」
async function setUpAccount(fresh) {
  if (fresh) await db.resetSyncState();
  const status = h('p', { class: 'big-text' }, '正在拿回这个帐号的资料…');
  page(h('h1', { class: 'title' }, '登录成功'), h('div', { class: 'spinner' }), status, h('p', { class: 'dlg-text' }, '请不要关掉算鱼账'));
  let photos = 0, ok = true;
  try {
    photos = (await sync.restore((what, n, total) => { status.textContent = what === '资料' ? `正在拿回资料…（${n} 笔）` : `照片恢复中 ${n} / ${total}`; })).photos;
  } catch (e) {
    ok = false;
    await alertDialog(e.userMessage || '现在连不上云端，资料等有网会自动拿回来。');
  }
  const c = await db.countLocal();
  if (ok && c.receipts) await alertDialog(`${c.receipts} 张单、${photos} 张照片，都拿回来了。`, { title: '好了' });
  ready();
}

// ═════════ 确认是本人 ═════════
// 关闭只读模式、忘记应用锁密码时用：Google 或手机号/用户名都可以
export function confirmIdentity(title) {
  return new Promise((res) => {
    let result = false;
    const box = h('div', { class: 'gbtn' }), msg = h('div', { class: 'stack' }), f = passwordFields({ name: state.settings?.loginName || '' });
    const check = async (kind, body) => {
      fill(msg, h('div', { class: 'spinner' }));
      try {
        const out = await sync.authenticate(kind, body);
        await sync.discardSession(out);
        if (sameAccount(out)) { result = true; return close(); }
        fill(msg, h('div', { class: 'hint red' }, '这不是这台手机登录的帐号'));
      } catch (e) { fill(msg, h('div', { class: 'hint red' }, errText(e))); }
    };
    const submit = () => { const v = f.read(); if (typeof v === 'string') fill(msg, h('div', { class: 'hint red' }, v)); else check('password', v); };
    f.enter(submit);
    const close = openLayer([
      h('h2', { class: 'dlg-title' }, title), h('p', { class: 'dlg-text' }, '请用这台手机的帐号再登录一次'), box, f.nodes, msg,
      h('div', { class: 'row2' }, btn('取消', () => close(), 'plain'), btn('确认', submit, 'primary')),
    ], { onClose: () => res(result) });
    sync.renderGoogleButton(box, (credential) => check('google', { credential })).catch(() => fill(box));
  });
}

// 设定（或改）这本账的手机号/用户名和密码
export function editLogin() {
  return new Promise((res) => {
    const f = passwordFields({ name: state.settings?.loginName || '', twice: true }), msg = h('div', { class: 'stack' });
    const save = async () => {
      const v = f.read();
      if (typeof v === 'string') return fill(msg, h('div', { class: 'hint red' }, v));
      fill(msg, h('div', { class: 'spinner' }));
      try {
        const out = await sync.setLogin(v.name, v.password);
        await refreshSettings();
        close();
        await alertDialog(`以后可以用「${spaced(out.loginName)}」和这个密码登录。`, { title: '设好了' });
      } catch (e) { fill(msg, h('div', { class: 'hint red' }, errText(e))); }
    };
    f.enter(save);
    const close = openLayer([
      h('h2', { class: 'dlg-title' }, '手机号和密码'), h('p', { class: 'dlg-text' }, '设好以后，别的手机用它登录，看到的是同一本账。'), f.nodes, msg,
      h('div', { class: 'row2' }, btn('取消', () => close(), 'plain'), btn('保存', save, 'primary')),
    ], { onClose: res });
  });
}

// 输入口令（字会遮住，可以按「显示」）；取消回传 null
export function askSecret(title) {
  return new Promise((res) => {
    let val = null;
    const input = h('input', { type: 'password', class: 'big-input', maxlength: '128', autocomplete: 'off', placeholder: '口令' });
    const ok = () => { val = input.value || null; close(); };
    const show = btn('显示', () => { input.type = input.type === 'password' ? 'text' : 'password'; show.textContent = input.type === 'password' ? '显示' : '遮住'; }, 'link-btn');
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); });
    const close = openLayer([h('h2', { class: 'dlg-title' }, title), input, show, h('div', { class: 'row2' }, btn('取消', () => close(), 'plain'), btn('确定', ok, 'primary'))], { onClose: () => res(val) });
    setTimeout(() => input.focus(), 60);
  });
}

// ═════════ 应用锁 ═════════
export async function hashPin(pin, salt) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pin));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}
export const randomSalt = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

export function showLock(onOk) {
  let pin = '';
  const dots = h('div', { class: 'pin-dots' }), paint = () => { dots.textContent = '●'.repeat(pin.length) + '○'.repeat(4 - pin.length); };
  const check = async () => {
    if ((await hashPin(pin, state.settings.pinSalt)) === state.settings.pinHash) {
      document.getElementById('toast')?.remove(); // 前面打错过的提示不要跟进主页
      return onOk();
    }
    pin = '';
    paint();
    toast('密码不对，再试一次', 'error');
  };
  paint();
  page(h('h1', { class: 'title' }, '请输入密码'), dots,
    keypad((k) => {
      if (k === 'back') pin = pin.slice(0, -1);
      else if (k === 'clear') pin = '';
      else if (/^\d$/.test(k) && pin.length < 4) pin += k;
      paint();
      if (pin.length === 4) setTimeout(check, 120);
    }, { dot: false }),
    h('div', { class: 'footer-actions' }, btn('忘记密码？再登录一次打开', async () => {
      if (!(await confirmIdentity('忘记密码'))) return;
      await db.saveSettings({ pinHash: null, pinSalt: null });
      await refreshSettings();
      await alertDialog('打开了，应用锁也关掉了。要的话到「设定」重新开。');
      onOk();
    }, 'link-btn')));
}
