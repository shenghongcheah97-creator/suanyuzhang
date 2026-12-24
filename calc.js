// 【Claude（Anthropic）制作 · 算鱼账 第一阶段】
// calc.js —— 金额计算和日期工具（纯函数，不碰数据库，不碰界面）
// 规则：单价存「分」（RM 3.50 → 350），数量存「千分之一公斤」（2.4 → 2400）
// 全程整数运算，解析时按字符串拆整数和小数部分，绝不用浮点乘法

// 各种数字的规则：dp = 最多几位小数，scale = 存储时放大几位，max = 上限（已放大）
const RULES = {
  qty:   { dp: 1, scale: 3, max: 999000 },    // 数量：最多 1 位小数，上限 999 公斤
  price: { dp: 2, scale: 2, max: 99999 },     // 单价：最多 2 位小数，上限 RM 999.99
  int:   { dp: 0, scale: 0, max: 999999999 }, // 单号：纯数字
  money: { dp: 2, scale: 2, max: 99999999 },  // 付款、借支、扣款：上限 RM 999,999.99
};

// 把 "整数.小数" 字符串换算成放大后的整数；格式不对返回 null
function scaled(str, rule) {
  const m = /^(\d{1,9})(?:\.(\d*))?$/.exec(str);
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > rule.dp) return null;
  const intPart = Number(m[1]) * 10 ** rule.scale;
  const fracPart = rule.scale ? Number((frac + '000').slice(0, rule.scale)) : 0;
  return intPart + fracPart;
}

function parseBy(str, rule) {
  const v = scaled(String(str ?? '').trim(), rule);
  if (v === null || v <= 0 || v > rule.max) return null;
  return v;
}

// 数量字符串 → 千分之一公斤；不合法（含 0、空、超上限、超过 1 位小数）返回 null
export const parseQty = (str) => parseBy(str, RULES.qty);
// 单价字符串 → 分；不合法返回 null
export const parseMoney = (str) => parseBy(str, RULES.price);
// 付款金额字符串 → 分
export const parsePay = (str) => parseBy(str, RULES.money);

// 大数字键盘按了一个键：返回新的输入字符串（不合法的按键直接忽略）
// key: '0'~'9'、'.'、'back'（退一格）、'clear'（清空）
export function typeKey(cur, key, kind) {
  const rule = RULES[kind];
  let next;
  if (key === 'back') next = cur.slice(0, -1);
  else if (key === 'clear') next = '';
  else if (key === '.') {
    if (rule.dp === 0 || cur.includes('.')) return cur;
    next = cur === '' ? '0.' : cur + '.';
  } else if (/^\d$/.test(key)) {
    next = cur === '0' ? key : cur + key;
  } else return cur;
  if (next === '') return next;
  const v = scaled(next, rule);
  return v !== null && v <= rule.max ? next : cur;
}
// 按了键却没有进去：为什么（白话）。按键被悄悄吃掉，1250 会变成 125 她却不知道
export function refusal(cur, key, kind) {
  if (!/^[\d.]$/.test(key) || typeKey(cur, key, kind) !== cur) return '';
  if (cur === '0' && key === '0') return '';
  if (key === '.') return kind === 'int' ? '这里只能填整数' : '已经有小数点了';
  const dot = cur.indexOf('.');
  if (dot >= 0 && cur.length - dot - 1 >= RULES[kind].dp) return kind === 'qty' ? '公斤只到小数点后 1 位' : '价钱只到小数点后 2 位';
  return kind === 'qty' ? '一行最多 999 公斤' : kind === 'price' ? '单价最多 999.99' : kind === 'money' ? '最多 999,999.99' : '号码太长了';
}

// 行金额（分）= 四舍五入(数量千分之一 × 单价分 / 1000)；最大乘积约 1e11，远小于 2^53，安全
export const lineAmount = (qtyMilli, priceCents) => Math.round((qtyMilli * priceCents) / 1000);

// 总额 = 每行已经四舍五入的金额直接相加（不是先加再舍入）
export const sumTotal = (lines) => lines.reduce((s, l) => s + l.amountCents, 0);

// 分 → "55.81"
export function formatRM(cents) {
  const c = Math.round(cents);
  const a = Math.abs(c);
  return (c < 0 ? '-' : '') + Math.floor(a / 100) + '.' + String(a % 100).padStart(2, '0');
}

// 给她看的钱：千位加逗号，"3,152.21"（填进输入框的要用 formatRM，不能有逗号）
export function showRM(cents) {
  const [whole, dec] = formatRM(cents).split('.');
  return whole.replace(/\B(?=(\d{3})+$)/g, ',') + '.' + dec;
}

// 千分之一公斤 → "2.4" / "14"
export function formatQty(milli) {
  const i = Math.floor(milli / 1000);
  const f = milli % 1000;
  return f ? i + '.' + String(f).padStart(3, '0').replace(/0+$/, '') : String(i);
}

// 新价和参考价相差超过 50%
export const priceJump = (newCents, refCents) => refCents > 0 && Math.abs(newCents - refCents) * 2 > refCents;

// ───────── 日期（一律用手机当地时间，格式 YYYY-MM-DD）─────────
const pad = (n) => String(n).padStart(2, '0');
export const todayStr = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const isDateStr = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
export function addDays(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  return todayStr(new Date(y, m - 1, d + n));
}
export const monthOf = (s) => s.slice(0, 7);
export function addMonths(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const dt = new Date(y, m - 1 + n, 1);
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}`;
}
export function weekdayCN(s) {
  const [y, m, d] = s.split('-').map(Number);
  return '星期' + '日一二三四五六'[new Date(y, m - 1, d).getDay()];
}
// "11月24日"；不是今年会加上年份
export function formatDateCN(s) {
  const [y, m, d] = s.split('-').map(Number);
  return (y !== new Date().getFullYear() ? `${y}年` : '') + `${m}月${d}日`;
}
export function formatMonthCN(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${y}年${m}月`;
}
// "7月"；不是今年会加上年份
export function monthShortCN(ym) {
  const [y, m] = ym.split('-').map(Number);
  return (y !== new Date().getFullYear() ? `${y}年` : '') + `${m}月`;
}
// 免费识别次数用完：Google 每天太平洋时间半夜重新算 = 马来西亚下午 3～4 点。讲是今天还是明天
export function quotaBack(now = Date.now()) {
  const my = new Date(now + 8 * 3600000); // 当成 UTC 来看就是马来西亚时间
  const today4 = Date.UTC(my.getUTCFullYear(), my.getUTCMonth(), my.getUTCDate(), 8); // 今天下午 4 点
  return now < today4 ? { at: today4, text: '今天下午 4 点左右' } : { at: today4 + 86400000, text: '明天下午 4 点左右' };
}
// ───────── 晚上（白天 / 晚上的背景在 sky.js） ─────────
// 21:00～4:59 提醒休息
export const isRestTime = (d = new Date()) => d.getHours() >= 21 || d.getHours() < 5;
// 这一晚是哪一晚：过了半夜还算前一天晚上（每晚只提醒一次）
export const nightOf = (d = new Date()) => todayStr(d.getHours() < 12 ? new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1) : d);
export function greeting(d = new Date()) {
  const hr = d.getHours();
  return hr < 5 ? '夜深了' : hr < 11 ? '早上好' : hr < 13 ? '中午好' : hr < 19 ? '下午好' : '晚上好';
}

// 毫秒时间 → "11月24日 14:05"
export function formatDateTime(ms) {
  const d = new Date(ms);
  return `${formatDateCN(todayStr(d))} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ───────── 同一张单存了两次（两部手机各存一次、或旧版没挡下）─────────
// 单号比对：前后空格不算，纯数字的前面的 0 不算（06006 = 6006）
export function normNo(no) {
  const s = String(no ?? '').trim();
  return /^\d+$/.test(s) ? s.replace(/^0+(?=\d)/, '') : s;
}
// 第一次存的时间（改过的单看修改记录里最早那版）
export const firstSaved = (r) => r.createdAt ?? r.history?.[0]?.at ?? r.savedAt ?? 0;
// 同一组里留哪张：有照片的先，再来是先存的，最后看 id —— 每部手机算出来都一样
const keepOrder = (a, b) => (!!b.photoId - !!a.photoId) || (firstSaved(a) - firstSaved(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
// 同一艘船、同一个单号、没删的单超过一张：[{ keep, others: [...] }]
export function dupGroups(receipts) {
  const m = new Map();
  for (const r of receipts) {
    if (r.deleted) continue;
    const no = normNo(r.no);
    if (!no) continue;
    const k = r.boatId + '|' + no;
    m.set(k, [...(m.get(k) || []), r]);
  }
  const out = [];
  for (const rs of m.values()) {
    if (rs.length < 2) continue;
    const [keep, ...others] = [...rs].sort(keepOrder);
    out.push({ keep, others });
  }
  return out;
}
// 先不算钱的那几张（等她选留哪张）的 id
export function heldDupIds(receipts) {
  const out = new Set();
  for (const g of dupGroups(receipts)) for (const r of g.others) out.add(r.id);
  return out;
}
// 两张单内容一模一样（日期、每条鱼的公斤和单价）：一定是同一张单存了两次
export function sameContent(a, b) {
  if (a.date !== b.date || a.lines.length !== b.lines.length) return false;
  const key = (r) => r.lines.map((l) => `${l.itemId}|${l.qtyMilli}|${l.priceCents}`).sort().join('\n');
  return key(a) === key(b);
}
