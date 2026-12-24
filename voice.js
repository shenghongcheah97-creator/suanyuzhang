// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// voice.js —— 用说的输入：「红鸡 二十四点五公斤 八块半」→ 哪种鱼、几公斤、多少钱
// 听成字是手机自己的语音服务做的（安卓 Google、苹果 Apple）；这里只把字变成数字。手机没有这个功能，按钮就不出现

import { h, btn, icon, openLayer, confirmDialog, alertDialog, toast } from './ui.js';
import { parseQty, parseMoney } from './calc.js';
import * as db from './db.js';

// ───────── 字 → 数字（纯函数）─────────
const DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const UNIT = { 十: 10, 百: 100, 千: 1000 };
const CN = '零〇一二两三四五六七八九十百千';
// 「二十四」24、「一百零五」105、「一百五」150；没有十百千就一个字一个字念：「二四」24、「零五」05
export function cnNumber(s) {
  if (!/[十百千]/.test(s)) return [...s].map((c) => DIGIT[c]).join('');
  let sum = 0, cur = 0, last = 1, zero = false;
  for (const c of s) {
    if (c in UNIT) { last = UNIT[c]; sum += (cur || 1) * last; cur = 0; zero = false; } else { cur = DIGIT[c]; if (!cur) zero = true; }
  }
  return String(sum + (cur && last > 10 && !zero ? (cur * last) / 10 : cur));
}
const plain = (t) => t.replace(/[，。、,!！?？]/g, ' ')
  .replace(new RegExp(`[${CN}]+(?:点[${CN}]+)?`, 'g'), (m) => m.split('点').map(cnNumber).join('.'))
  .replace(/(\d)\s*点\s*(\d)/g, '$1.$2').toLowerCase();

const N = '(\\d+(?:\\.\\d+)?)';
const KG = '(?:公斤|千克|kg|kilo|公斤重)', RM = '(?:块钱|块|元|令吉|零吉|ringgit)';
// 价钱：8块半、8块5、8块5毛、3块6毛5、3块65、RM 8.50、8令吉50仙、5毛、80仙
const PRICE = new RegExp(`(?:rm\\s*${N})|(?:${N}\\s*${RM}\\s*(半|\\d{1,2}(?!\\s*${KG}|\\.|\\d))?\\s*(毛|角|分|仙)?\\s*(\\d(?!\\d|\\.|\\s*${KG}))?)|(?:${N}\\s*(毛|角|仙|分))`);
function moneyOf(m) {
  if (m[1]) return parseMoney(m[1]);
  if (m[6]) return parseMoney((Number(m[6]) / (/[毛角]/.test(m[7]) ? 10 : 100)).toFixed(2));
  const small = m[3] === '半' ? 50 : m[3] == null ? 0 : /[分仙]/.test(m[4] || '') || m[3].length === 2 ? Number(m[3]) : Number(m[3]) * 10 + (/[毛角]/.test(m[4] || '') && m[5] ? Number(m[5]) : 0);
  return parseMoney((Number(m[2]) + small / 100).toFixed(2));
}
// 一句话 → { item 哪种鱼（听得出名字才有）, name 像鱼名的那几个字, qtyMilli, priceCents, nums 全部数字 }
export function parseLine(text, items = []) {
  const t0 = String(text || '').replace(/\s+/g, ' ').trim();
  let hit = null; // 鱼名先拿掉：「三班」的三不是数字
  for (const i of items) for (const n of [i.name, ...(i.aliases || []).map((a) => a.text)]) if (t0.replace(/\s/g, '').includes(n) && (!hit || n.length > hit.n.length)) hit = { i, n };
  let t = plain(hit ? t0.replace(new RegExp([...hit.n].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')), ' ') : t0);
  t = t.replace(new RegExp(`${N}(?:\\s*(?:加|\\+)\\s*${N})+`, 'g'), (m) => String(Math.round(m.split(/加|\+/).reduce((s, x) => s + Number(x), 0) * 100) / 100)); // 一篮一篮：61 加 30
  const name = hit ? hit.i.name : (/^[^\d]*/.exec(t)[0].replace(/半.*$|rm$|\s/g, '') || '').slice(0, 10);
  const nums = (t.match(/\d+(?:\.\d+)?/g) || []);
  let qtyMilli = null, priceCents = null;
  t = t.replace(new RegExp(`${N}\\s*${KG}\\s*(半)?|半\\s*${KG}`), (m, a, half) => { qtyMilli = parseQty(a ? String(Number(a) + (half ? 0.5 : 0)) : '0.5'); return ' '; });
  t = t.replace(PRICE, (...m) => { priceCents = moneyOf(m); return ' '; });
  const rest = t.match(/\d+(?:\.\d+)?/g) || []; // 没说单位的：先当公斤，再当价钱
  if (qtyMilli == null && rest.length) qtyMilli = parseQty(rest.shift());
  if (priceCents == null && rest.length) priceCents = parseMoney(rest.shift());
  return { item: hit?.i || null, name, qtyMilli, priceCents, nums };
}

// ───────── 听 ─────────
const SR = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
let broken = false; // 手机说不给用：这次就不再显示按钮
export const canListen = () => !!SR && !broken;
// 听一句话；没听到、按取消都回传 null
export async function listen(prompt) {
  if (!navigator.onLine) { toast('没有网络，暂时不能用说的', 'error'); return null; }
  if (!(await db.getMeta('voiceOk'))) {
    if (!(await confirmDialog({ title: '用说的输入', text: '你说的话会送到手机的语音服务（安卓是 Google，苹果是 Apple）变成字。算鱼账自己不会录音、不会存声音。', ok: '好', cancel: '不用' }))) return null;
    await db.setMeta('voiceOk', 1);
  }
  return new Promise((res) => {
    const r = new SR(), live = h('p', { class: 'voice-text' }, '请说…');
    let text = '', val = null;
    const close = openLayer([
      h('div', { class: 'voice-mic' }, icon('mic')), h('h2', { class: 'dlg-title' }, prompt), live, btn('取消', () => { text = ''; close(); }, 'plain'),
    ], { onClose: () => { try { r.abort(); } catch { /* 已经停了 */ } res(val); } });
    Object.assign(r, { lang: 'zh-CN', interimResults: true, maxAlternatives: 1 });
    r.onresult = (e) => { text = [...e.results].map((x) => x[0].transcript).join(''); live.textContent = text; };
    r.onerror = (e) => {
      if (e.error === 'aborted') return;
      close();
      if (e.error === 'no-speech') return toast('没有听到，请再按一次', 'error');
      if (e.error === 'not-allowed') return alertDialog('要用说的，请允许算鱼账用麦克风。');
      broken = true;
      alertDialog('这部手机现在不能用说的，请用手打。');
    };
    r.onend = () => { val = text || null; close(); };
    try { r.start(); } catch { broken = true; close(); }
  });
}
