// 【Claude（Anthropic）制作 · 算鱼账 第一阶段】
// ui.js —— 通用界面组件
// 安全规定：全部用 createElement + textContent 建画面，整个项目不用 innerHTML

import { typeKey, todayStr, addDays, formatDateCN, weekdayCN, addMonths, formatMonthCN } from './calc.js';

// h('div', { class: 'x', onclick: fn }, '文字', 子元素…)
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (typeof v !== 'string' && k in el) el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid)); // append 字符串 = 纯文字，不会当成 HTML
  }
  return el;
}

export const btn = (label, onClick, cls = '') => h('button', { type: 'button', class: ('btn ' + cls).trim(), onclick: onClick }, label);

// ───────── 图标（线条图，颜色跟文字一样）─────────
// 每个图标是 24×24 画布上的几条线；c = 圆 [x, y, 半径]，r = 方块 [x, y, 宽, 高, 圆角]
const ICONS = {
  back: ['M15 18l-6-6 6-6'],
  next: ['M9 6l6 6-6 6'],
  down: ['M6 9l6 6 6-6'],
  plus: ['M12 5v14M5 12h14'],
  check: ['M5 12.5l4.5 4.5L19 7'],
  x: ['M6 6l12 12M18 6L6 18'],
  camera: ['M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z', { c: [12, 13.5, 3.5] }],
  pencil: ['M4 20h4L19 9l-4-4L4 16v4z', 'M13.5 6.5l4 4'],
  receipt: ['M6 3h12v18l-3-2-3 2-3-2-3 2V3z', 'M9 8h6M9 12h6M9 16h3'],
  calendar: [{ r: [3, 5, 18, 16, 2] }, 'M3 10h18M8 3v4M16 3v4'],
  boat: ['M3 15h18l-3 5H6l-3-5z', 'M12 3v12', 'M12 4l6 9h-6'],
  settings: ['M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1', { c: [15, 6, 2] }, { c: [9, 12, 2] }, { c: [17, 18, 2] }],
  trash: ['M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3'],
  image: [{ r: [3, 4, 18, 16, 2] }, { c: [9, 10, 2] }, 'M21 16l-5-5-9 9'],
  cloud: ['M7 18h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6 9a4.5 4.5 0 0 0 1 9z'],
  share: ['M12 4v11M7 10l5 5 5-5M5 20h14'],
  lock: [{ r: [5, 11, 14, 10, 2] }, 'M8 11V8a4 4 0 0 1 8 0v3'],
  eye: ['M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z', { c: [12, 12, 3] }],
  alert: ['M12 3l10 18H2L12 3z', 'M12 10v5M12 18v.5'],
  sun: [{ c: [12, 12, 4] }, 'M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4'],
  moon: ['M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z'],
};
const SVG = 'http://www.w3.org/2000/svg';
export function icon(name, cls = '') {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', ('icon ' + cls).trim());
  svg.setAttribute('aria-hidden', 'true');
  for (const p of ICONS[name] || []) {
    let el;
    if (typeof p === 'string') { el = document.createElementNS(SVG, 'path'); el.setAttribute('d', p); }
    else if (p.c) { el = document.createElementNS(SVG, 'circle'); ['cx', 'cy', 'r'].forEach((k, i) => el.setAttribute(k, p.c[i])); }
    else { el = document.createElementNS(SVG, 'rect'); ['x', 'y', 'width', 'height', 'rx'].forEach((k, i) => el.setAttribute(k, p.r[i])); }
    svg.append(el);
  }
  return svg;
}

export function mount(...nodes) {
  closeLayers();
  const y = scrollFor(location.hash || '#/home');
  document.getElementById('app').replaceChildren(...nodes.flat().filter(Boolean));
  window.scrollTo(0, y);
}

// 像真的 App：同一页重画（例如按了标记、删了一条）停在原来的位置；回到看过的页面（按返回）回到原来看到的地方；去新的页面才从最上面开始
const pageStack = []; // [{ hash, y }]，最后一个是现在这一页
function scrollFor(hash) {
  const cur = pageStack[pageStack.length - 1];
  if (cur?.hash === hash) return window.scrollY;
  if (cur) cur.y = window.scrollY;
  const i = pageStack.map((p) => p.hash).lastIndexOf(hash);
  if (i >= 0) { pageStack.length = i + 1; return pageStack[i].y; }
  pageStack.push({ hash, y: 0 });
  if (pageStack.length > 30) pageStack.shift();
  return 0;
}

export const topBar = (title, onBack) =>
  h('header', { class: 'topbar' }, onBack ? btn([icon('back'), '返回'], onBack, 'back') : null, h('h1', null, title));

export const section = (title, ...kids) => h('section', { class: 'card stack' }, h('h2', { class: 'sec' }, title), ...kids);

// ───────── 弹出层 ─────────
const layers = [];
// keep：换页、重画页面时不自动关（例如晚上的休息提醒，要她自己按掉）
export function openLayer(content, { onClose, full = false, keep = false } = {}) {
  const el = h('div', { class: 'layer' + (full ? ' full' : '') }, h('div', { class: 'layer-box stack' }, content));
  document.body.append(el);
  document.body.classList.add('noscroll');
  layers.push(el);
  const close = () => {
    const i = layers.indexOf(el);
    if (i < 0) return;
    layers.splice(i, 1);
    el.remove();
    if (!layers.length) document.body.classList.remove('noscroll');
    onClose?.();
    window.dispatchEvent(new CustomEvent('layer-closed'));
  };
  el._close = close;
  el._keep = keep;
  return close;
}
export function closeLayers() {
  for (const el of [...layers]) if (!el._keep) el._close();
}

// 通用「等用户选」弹出层：finish(v) 结束；被关掉（例如换页）当作取消
function ask(build, cancelValue) {
  return new Promise((res) => {
    let done = false;
    let close = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      close?.();
      res(v);
    };
    const { content, full, afterOpen } = build(finish);
    close = openLayer(content, { full, onClose: () => { if (!done) { done = true; res(cancelValue); } } });
    afterOpen?.();
  });
}

export const confirmDialog = ({ title, text = '', ok = '确定', cancel = '不要', danger = false }) =>
  ask((finish) => ({
    content: [
      h('h2', { class: 'dlg-title' }, title),
      text ? h('p', { class: 'dlg-text' }, text) : null,
      h('div', { class: 'row2' }, btn(cancel, () => finish(false), 'plain'), btn(ok, () => finish(true), danger ? 'danger' : 'primary')),
    ],
  }), false);

export const alertDialog = (text, { title = '', ok = '知道了' } = {}) =>
  ask((finish) => ({
    content: [title ? h('h2', { class: 'dlg-title' }, title) : null, h('p', { class: 'dlg-text' }, text), btn(ok, () => finish(true), 'primary')],
  }), true);

// options: [{ label, value, mark }]；取消返回 null
export const chooseDialog = ({ title, options }) =>
  ask((finish) => ({
    content: [
      h('h2', { class: 'dlg-title' }, title),
      // 选项多（例如鱼名表）就排成三列方格，少就一行一个
      h('div', { class: options.length > 6 ? 'grid3' : 'stack' },
        options.map((o) => btn(o.label, () => finish(o.value), (o.mark ? 'primary' : 'plain') + (options.length > 6 ? ' tile' : '')))),
      btn('取消', () => finish(null), 'plain'),
    ],
  }), null);

// 文字输入（鱼名、船名、家庭码），用手机自带键盘
export const textPrompt = ({ title, value = '', placeholder = '', ok = '确定', maxLength = 30, hint = '' }) =>
  ask((finish) => {
    const input = h('input', { type: 'text', class: 'big-input', placeholder, maxlength: String(maxLength), autocomplete: 'off' });
    input.value = value;
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(input.value.trim()); });
    return {
      content: [
        h('h2', { class: 'dlg-title' }, title), hint ? h('p', { class: 'dlg-text' }, hint) : null, input,
        h('div', { class: 'row2' }, btn('取消', () => finish(null), 'plain'), btn(ok, () => finish(input.value.trim()), 'primary')),
      ],
      afterOpen: () => setTimeout(() => input.focus(), 60),
    };
  }, null);

// ───────── 大数字键盘 ─────────
// onKey 收到 '0'~'9'、'.'、'back'、'clear'
export function keypad(onKey, { dot = true } = {}) {
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', dot ? '.' : 'clear', '0', 'back'];
  const label = { back: '⌫', clear: '清空', '.': '.' };
  return h('div', { class: 'keypad' }, keys.map((k) =>
    h('button', { type: 'button', class: 'key' + (k === 'back' || k === 'clear' ? ' key-fn' : ''), onclick: () => onKey(k) }, label[k] ?? k)));
}

// 用大数字键盘输入一个数（单号）；取消返回 null
export const numberPrompt = ({ title, value = '', kind = 'int' }) =>
  ask((finish) => {
    let cur = String(value ?? '');
    let fresh = true; // 第一下按数字 = 整个换掉
    const disp = h('div', { class: 'num-display' });
    const paint = () => { disp.textContent = cur || ' '; };
    paint();
    return {
      content: [
        h('h2', { class: 'dlg-title' }, title), disp,
        keypad((k) => {
          if (fresh && k !== 'back') cur = '';
          fresh = false;
          cur = typeKey(cur, k, kind);
          paint();
        }, { dot: kind !== 'int' }),
        h('div', { class: 'row2' }, btn('取消', () => finish(null), 'plain'), btn('确定', () => finish(cur), 'primary')),
      ],
    };
  }, null);

// 4 位数字密码输入；取消返回 null
export const pinPrompt = (title, { cancel = true } = {}) =>
  ask((finish) => {
    let pin = '';
    const dots = h('div', { class: 'pin-dots' });
    const paint = () => { dots.textContent = '●'.repeat(pin.length) + '○'.repeat(4 - pin.length); };
    paint();
    return {
      content: [
        h('h2', { class: 'dlg-title' }, title), dots,
        keypad((k) => {
          if (k === 'back') pin = pin.slice(0, -1);
          else if (k === 'clear') pin = '';
          else if (/^\d$/.test(k) && pin.length < 4) pin += k;
          paint();
          if (pin.length === 4) setTimeout(() => finish(pin), 150);
        }, { dot: false }),
        cancel ? btn('取消', () => finish(null), 'plain') : null,
      ],
    };
  }, null);

// ───────── 日期 / 月份 ─────────
export function dateBar(value, onChange) {
  let v = value;
  const main = h('div', { class: 'date-main' });
  const sub = h('div', { class: 'date-sub' });
  const picker = h('input', { type: 'date', class: 'hidden-date', tabindex: '-1', 'aria-hidden': 'true' });
  const mid = h('button', { type: 'button', class: 'btn date-mid' }, main, sub);
  const paint = () => {
    main.textContent = formatDateCN(v);
    sub.textContent = weekdayCN(v) + (v === todayStr() ? ' · 今天' : '');
    picker.value = v;
  };
  const set = (nv) => { if (!nv || nv === v) return; v = nv; paint(); onChange(v); };
  mid.addEventListener('click', () => { try { picker.showPicker(); } catch { picker.focus(); picker.click(); } });
  picker.addEventListener('change', () => set(picker.value));
  paint();
  return h('div', { class: 'datebar' },
    h('button', { type: 'button', class: 'btn side', 'aria-label': '前一天', onclick: () => set(addDays(v, -1)) }, icon('back')),
    mid,
    h('button', { type: 'button', class: 'btn side', 'aria-label': '后一天', onclick: () => set(addDays(v, 1)) }, icon('next')),
    picker);
}

export const monthBar = (value, onChange) => h('div', { class: 'datebar' },
  h('button', { type: 'button', class: 'btn side', 'aria-label': '上个月', onclick: () => onChange(addMonths(value, -1)) }, icon('back')),
  h('div', { class: 'month-mid' }, formatMonthCN(value)),
  h('button', { type: 'button', class: 'btn side', 'aria-label': '下个月', onclick: () => onChange(addMonths(value, 1)) }, icon('next')));

// ───────── 提示 ─────────
let toastTimer = 0;
export function toast(text, kind = 'ok') {
  let el = document.getElementById('toast');
  if (!el) { el = h('div', { id: 'toast', role: 'status' }); document.body.append(el); }
  el.className = 'toast ' + kind;
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'error' ? 4000 : 2500);
}

// 破坏性操作后：底部大「撤销」按钮，5 秒倒数
let undoNow = null;
export function undoBar(text, onUndo, seconds = 5) {
  undoNow?.();
  let left = seconds;
  let ended = false;
  const b = h('button', { type: 'button', class: 'btn undo-btn' });
  const bar = h('div', { class: 'undobar' }, h('div', { class: 'undo-text' }, text), b);
  const paint = () => { b.textContent = `撤销（${left}）`; };
  const end = () => {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    bar.remove();
    document.body.classList.remove('has-undo');
    window.removeEventListener('hashchange', onNav);
    if (undoNow === end) undoNow = null;
  };
  // 放在最下面：有固定的按钮条（例如「确认保存」）就放在它上面，不挡按钮；页面下面多留空位，最后几项可以滑上来
  const place = () => { const bb = document.querySelector('.bottom-bar'); bar.style.bottom = bb ? `${bb.offsetHeight + 10}px` : ''; };
  const timer = setInterval(() => { left--; left <= 0 ? end() : (paint(), place()); }, 1000);
  // 换到别的页面就收起来（删了马上跳回列表的那一次不算）
  const born = Date.now();
  const onNav = () => { if (Date.now() - born > 1500) end(); };
  window.addEventListener('hashchange', onNav);
  b.addEventListener('click', async () => {
    end();
    try { await onUndo(); toast('已撤销'); } catch (e) { showError(e); }
  });
  paint();
  undoNow = end;
  document.body.append(bar);
  document.body.classList.add('has-undo');
  place();
}

// 任何错误都转成白话中文，不出现技术名词
export function friendlyError(e) {
  if (e?.userMessage) return e.userMessage;
  if (e?.name === 'QuotaExceededError') return '手机空间不够了，请清理一些照片或文件再试';
  return '出了点问题，请再试一次';
}
export function showError(e) {
  console.error(e);
  alertDialog(friendlyError(e));
}

// 点按钮：震动 30 毫秒（iPhone 不支持震动，只有按钮变色）；全局错误兜底
export function installGlobal() {
  document.addEventListener('pointerdown', (e) => {
    if (e.target.closest?.('button')) try { navigator.vibrate?.(30); } catch { /* 不支持就算了 */ }
  });
  window.addEventListener('error', (e) => { console.error(e.error || e); toast('出了点问题，请再试一次', 'error'); });
  window.addEventListener('unhandledrejection', (e) => { console.error(e.reason); toast(friendlyError(e.reason), 'error'); });
}

// ───────── 文件 ─────────
// 手机上优先用「分享」（可直接存到 Google Drive / 发 WhatsApp），不行就下载
export async function shareOrDownload(blob, filename) {
  const file = new File([blob], filename, { type: blob.type });
  if (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: filename }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// capture='environment'：直接打开后镜头拍照
export function pickFile(accept, capture) {
  return new Promise((res) => {
    const input = h('input', { type: 'file', accept, capture, class: 'hidden-date' });
    input.addEventListener('change', () => { res(input.files[0] || null); input.remove(); });
    input.addEventListener('cancel', () => { res(null); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

// 从相册一次选好几张
export function pickFiles(accept) {
  return new Promise((res) => {
    const input = h('input', { type: 'file', accept, multiple: true, class: 'hidden-date' });
    input.addEventListener('change', () => { res([...input.files]); input.remove(); });
    input.addEventListener('cancel', () => { res([]); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制，可以去聊天里贴上');
  } catch {
    const ta = h('textarea', { class: 'copy-area', readonly: true });
    ta.value = text;
    await ask((finish) => ({
      content: [h('h2', { class: 'dlg-title' }, '请复制下面的文字'), ta, btn('好了', () => finish(true), 'primary')],
      afterOpen: () => { ta.focus(); ta.select(); try { document.execCommand('copy'); } catch { /* 旧方法也不行就让她自己选 */ } },
    }), true);
  }
}
