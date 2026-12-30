// 後台登入圖片驗證碼：四碼數字，伺服器產生 SVG（數字以筆畫路徑繪製，原始碼裡沒有數字文字）
// 驗證碼存在記憶體，5 分鐘有效、只能用一次（不論對錯，比對後就作廢）

const crypto = require('crypto');

const ENABLED = !/^(false|0|off|no)$/i.test(String(process.env.LOGIN_CAPTCHA || 'true').trim());
const LENGTH = 4;
const TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 5000;
const WIDTH = 120;
const HEIGHT = 44;

const store = new Map();

// 橢圓取點（數字 0、8 用）
const ellipse = (cx, cy, rx, ry, n = 14) =>
  Array.from({ length: n + 1 }, (_, i) => [cx + rx * Math.sin((i / n) * 2 * Math.PI), cy - ry * Math.cos((i / n) * 2 * Math.PI)]);

// 每個數字是幾條筆畫，座標範圍 x 0～20、y 0～30
const DIGITS = {
  0: [ellipse(10, 15, 8, 13)],
  1: [[[5, 7], [11, 2], [11, 28]], [[6, 28], [16, 28]]],
  2: [[[3, 8], [6, 3], [11, 2], [16, 4], [17, 9], [14, 15], [3, 28], [18, 28]]],
  3: [[[3, 4], [10, 2], [16, 5], [16, 11], [9, 15], [17, 19], [17, 25], [11, 28], [3, 26]]],
  4: [[[14, 28], [14, 2], [2, 20], [19, 20]]],
  5: [[[17, 2], [5, 2], [4, 13], [11, 12], [17, 16], [17, 24], [11, 28], [3, 26]]],
  6: [[[16, 3], [9, 2], [4, 9], [3, 20], [6, 27], [12, 28], [17, 23], [16, 16], [10, 14], [4, 18]]],
  7: [[[2, 2], [18, 2], [8, 28]]],
  8: [ellipse(10, 8, 6, 6, 12), ellipse(10, 21, 8, 7, 12)],
  9: [[[16, 12], [10, 15], [4, 11], [5, 4], [11, 2], [16, 5], [17, 14], [14, 24], [6, 28]]],
};

const rand = (min, max) => min + Math.random() * (max - min);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const INK = ['#1e3a8a', '#7c2d12', '#14532d', '#581c87', '#0f172a', '#9f1239'];
const NOISE = ['#64748b', '#94a3b8', '#a16207', '#0e7490', '#be185d'];

function digitPaths(digit, slotX) {
  const angle = (rand(-20, 20) * Math.PI) / 180;
  const scale = rand(0.85, 1.05);
  const ox = slotX + rand(-2, 2);
  const oy = rand(4, HEIGHT - 30 * scale - 4);
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const color = pick(INK);
  const width = rand(2.4, 3.2).toFixed(1);
  return DIGITS[digit].map((stroke) => {
    const d = stroke.map(([x, y], i) => {
      // 每個點抖動，同一個數字每次的路徑都不同
      const px = (x - 10 + rand(-0.8, 0.8)) * scale;
      const py = (y - 15 + rand(-0.8, 0.8)) * scale;
      const tx = ox + 10 * scale + px * cos - py * sin;
      const ty = oy + 15 * scale + px * sin + py * cos;
      return `${i ? 'L' : 'M'}${tx.toFixed(1)} ${ty.toFixed(1)}`;
    }).join('');
    return `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
  }).join('');
}

// 干擾曲線：lines 條，寬度 minW～maxW；dots 個雜點
function noise(lines, minW, maxW, dots) {
  let out = '';
  for (let i = 0; i < lines; i++) {
    const p = () => `${rand(0, WIDTH).toFixed(1)} ${rand(0, HEIGHT).toFixed(1)}`;
    out += `<path d="M${rand(0, 10).toFixed(1)} ${rand(5, HEIGHT - 5).toFixed(1)}C${p()} ${p()} ${rand(WIDTH - 10, WIDTH).toFixed(1)} ${rand(5, HEIGHT - 5).toFixed(1)}" fill="none" stroke="${pick(NOISE)}" stroke-width="${rand(minW, maxW).toFixed(1)}"/>`;
  }
  for (let i = 0; i < dots; i++) {
    out += `<circle cx="${rand(0, WIDTH).toFixed(1)}" cy="${rand(0, HEIGHT).toFixed(1)}" r="${rand(0.6, 1.4).toFixed(1)}" fill="${pick(NOISE)}"/>`;
  }
  return out;
}

function renderSvg(code) {
  const digits = [...code].map((c, i) => digitPaths(c, 8 + i * 27)).join('');
  // 底下畫 3 條干擾線與雜點，數字上面再壓 2 條細線（太多人眼也難認）
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">`
    + `<rect width="100%" height="100%" fill="#f1f5f9"/>${noise(3, 1, 1.8, 40)}${digits}${noise(2, 0.8, 1.1, 0)}</svg>`;
}

function prune(now) {
  for (const [id, e] of store) if (e.expires <= now) store.delete(id);
  // 仍然太多（被大量請求）就從最舊的刪
  while (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value);
}

function createCaptcha() {
  const now = Date.now();
  if (store.size >= MAX_ENTRIES) prune(now);
  const code = Array.from({ length: LENGTH }, () => crypto.randomInt(10)).join('');
  const id = crypto.randomBytes(16).toString('hex');
  store.set(id, { code, expires: now + TTL_MS });
  return { id, image: `data:image/svg+xml;base64,${Buffer.from(renderSvg(code)).toString('base64')}` };
}

// 比對後一律作廢；回傳是否正確
function verifyCaptcha(id, answer) {
  const e = store.get(String(id || ''));
  if (!e) return false;
  store.delete(String(id));
  if (e.expires <= Date.now()) return false;
  // 全形數字轉半形，其他字元一律不符
  const input = String(answer || '').replace(/\s/g, '').replace(/[０-９]/g, (c) => String(c.charCodeAt(0) - 0xff10));
  return /^\d+$/.test(input) && input.length === e.code.length && crypto.timingSafeEqual(Buffer.from(input), Buffer.from(e.code));
}

module.exports = { CAPTCHA_ENABLED: ENABLED, createCaptcha, verifyCaptcha };
