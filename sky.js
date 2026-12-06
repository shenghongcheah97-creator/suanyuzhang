// 【Claude（Anthropic）制作】算鱼账 sky.js —— 背景的天空
// 按时间换：日出、早上、中午、下午、傍晚、日落、晚上（日出日落的时间跟着当地天气资料，没有就用马来西亚平常的 7:10 / 19:20）
// 按天气换：晴天、晴时多云、阴天、小雨、下雨、暴雨、打雷
// 画面全部在最底层，不挡按钮；颜色和位置都在 style.css（看 html 的 data-phase / data-weather）
import { h } from './ui.js';

const toMin = (hm, dflt) => (/^\d\d:\d\d$/.test(hm || '') ? Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3)) : dflt);

// 现在是哪个时段
export function phaseOf(d = new Date(), sunrise, sunset) {
  const m = d.getHours() * 60 + d.getMinutes();
  const up = toMin(sunrise, 7 * 60 + 10);
  const down = toMin(sunset, 19 * 60 + 20);
  if (m < up - 50 || m >= down + 40) return 'night';
  if (m < up + 40) return 'dawn';
  if (m < 11 * 60) return 'morning';
  if (m < 15 * 60) return 'noon';
  if (m < down - 90) return 'afternoon';
  if (m < down - 25) return 'evening';
  return 'sunset';
}

// 天气代码（WMO）→ 画面用的几种；precipitation 是这一小时的雨量（毫米）
export function weatherKind(code, rain) {
  if (!Number.isInteger(code)) return 'clear';
  let k = 'clear';
  if (code === 1) k = 'clear';
  else if (code === 2) k = 'few';
  else if (code === 3 || code === 45 || code === 48) k = 'cloudy';
  else if ((code >= 51 && code <= 57) || code === 61 || code === 80) k = 'drizzle';
  else if (code === 63 || code === 66 || code === 81) k = 'rain';
  else if (code === 65 || code === 67 || code === 82) k = 'heavy';
  else if (code >= 95) k = 'storm';
  // 有雨量就看雨量（毫米 / 小时），比代码准：代码常常只是「可能有阵雨」，其实没下
  if (typeof rain === 'number' && (code >= 51 || rain >= 0.5)) {
    if (rain < 0.5) return 'cloudy'; // 说有雨但几乎没有：只画阴天
    if (code >= 95) return 'storm';
    return rain >= 7.6 ? 'heavy' : rain >= 2.5 ? 'rain' : 'drizzle';
  }
  return k;
}

export const WEATHER_NAMES = { clear: '晴天', few: '晴时多云', cloudy: '阴天', drizzle: '小雨', rain: '下雨', heavy: '暴雨', storm: '打雷下雨' };
export const PHASE_NAMES = { dawn: '日出', morning: '早上', noon: '中午', afternoon: '下午', evening: '傍晚', sunset: '日落', night: '晚上' };

// 浏览器顶上那条的颜色（跟天空最上面一样）
const BAR = { dawn: '#f6c3a6', morning: '#c4e3f8', noon: '#b4dbf6', afternoon: '#cde7f8', evening: '#f8d59a', sunset: '#f4a98a', night: '#08142b' };
const GREY = { cloudy: '#d3dbe0', drizzle: '#c3ccd3', rain: '#b6c0c8', heavy: '#a9b3bc', storm: '#a3adb6' };

// 海浪：一条可以接着铺的浪（800 宽 = 两段一样的 400），往左推一半就接回原位
const NS = 'http://www.w3.org/2000/svg';
function wave(cls, y, amp, period) {
  let d = `M0 ${y}`;
  for (let x = 0; x < 800; x += period * 2) d += `q${period / 2} ${-amp} ${period} 0t${period} 0`;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 800 120');
  svg.setAttribute('preserveAspectRatio', 'none');
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', d + 'V120H0Z');
  svg.append(p);
  if (cls === 'wv3') { // 最前面的浪上加几道白色浪花
    const f = document.createElementNS(NS, 'path');
    f.setAttribute('class', 'foam');
    f.setAttribute('d', [30, 150, 262, 430, 550, 662].map((x, i) => `M${x} ${i % 3 === 1 ? 102 : 96}q8-4 16 0`).join(''));
    svg.append(f);
  }
  return h('div', { class: `wv ${cls}` }, svg);
}

let built = false;
function build() {
  if (built) return;
  built = true;
  const cloud = (n) => h('img', { class: `cl cl${n}`, src: 'cloud.svg', alt: '' });
  const bird = (n) => h('div', { class: `bd bd${n}` }, h('img', { src: 'bird.svg', alt: '' }));
  document.body.prepend(h('div', { class: 'sky', 'aria-hidden': 'true' },
    h('div', { class: 'sky-sun' }),
    h('img', { class: 'sky-moon', src: 'sky-night.svg', alt: '' }),
    h('div', { class: 'sky-clouds' }, [1, 2, 3, 4, 5].map(cloud)),
    h('div', { class: 'sky-birds' }, [1, 2, 3].map(bird)),
    h('img', { class: 'sky-bolt', src: 'bolt.svg', alt: '' }),
    h('div', { class: 'sky-rain' }, h('i', { class: 'r1' }), h('i', { class: 'r2' })),
    h('div', { class: 'sky-sea' },
      wave('wv1', 48, 9, 50),
      h('div', { class: 'sky-boat' }, h('div', { class: 'boat-rock' },
        h('img', { class: 'boat-day', src: 'boat-day.svg', alt: '' }),
        h('img', { class: 'boat-night', src: 'boat-night.svg', alt: '' }))),
      wave('wv2', 64, 8, 40),
      wave('wv3', 84, 7, 50)),
    h('div', { class: 'sky-flash' })));
}

// 换画面；回传有没有从白天换到晚上（主页的问候语要跟着换）
export function paintSky(phase, kind) {
  build();
  const root = document.documentElement;
  const theme = phase === 'night' ? 'night' : 'day';
  const changed = root.dataset.theme !== theme;
  root.dataset.theme = theme;
  root.dataset.phase = phase;
  root.dataset.weather = kind;
  const bar = phase !== 'night' && GREY[kind] ? GREY[kind] : BAR[phase];
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bar);
  return changed;
}
