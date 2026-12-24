// 【Claude（Anthropic）制作 · 算鱼账 第三版界面】
// weather.js —— 背景的天空：照手机时间换时段（日出、早上、中午、下午、傍晚、日落、晚上），照所在地方的天气加云、雨、打雷
// 每分钟看一次时间；天气 10 分钟问一次云端（要登录、有网络；拿不到就当晴天）

import { redraw } from './ui.js';
import * as db from './db.js';
import * as sync from './sync.js';
import { paintSky, phaseOf, weatherKind, WEATHER_NAMES } from './sky.js';
import { state, refreshSettings } from './common.js';

let weather = null; // { at, code, temp, rain, cloud, sunrise, sunset, src }
export const freshWeather = () => (weather && Date.now() - weather.at < 3 * 3600e3 ? weather : null);
export const weatherText = () => {
  const w = freshWeather();
  return w ? `${WEATHER_NAMES[weatherKind(w.code, w.rain)]}${w.temp != null ? ` ${Math.round(w.temp)}°` : ''}` : '';
};
export function applyTheme() {
  const w = freshWeather();
  const changed = paintSky(phaseOf(new Date(), weather?.sunrise, weather?.sunset), w ? weatherKind(w.code, w.rain) : 'clear');
  if (changed && location.hash === '#/home') redraw(); // 主页的问候语跟着换
}

// 手机定位：四舍五入到约 1 公里（雷达看雨要准到这样），只存在这台手机；云端给天气网站时只给约 10 公里
export const getPlace = () => new Promise((res, rej) => navigator.geolocation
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
export async function refreshWeather(force = false) {
  if (!force && weather && Date.now() - weather.at < 10 * 60000) return; // 雨来得快，10 分钟看一次
  if (!state.settings?.session || !navigator.onLine || document.visibilityState === 'hidden') return;
  try {
    const w = await sync.post('/weather', (await weatherPlace()) || {}, 15000);
    weather = { code: w.code, temp: w.temp, rain: w.rain, cloud: w.cloud, sunrise: w.sunrise, sunset: w.sunset, src: w.src, at: Date.now() };
    await db.setMeta('weather', weather);
  } catch { return; }
  applyTheme();
  document.querySelectorAll('.wx').forEach((el) => { el.textContent = weatherText(); });
}
// 资料库打开以后：先画上次的天气，再问新的
export async function startWeather() {
  weather = (await db.getMeta('weather').catch(() => null)) || null;
  applyTheme();
  refreshWeather();
  setInterval(applyTheme, 60000);
  setInterval(() => refreshWeather(), 5 * 60000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { applyTheme(); refreshWeather(); } });
}
