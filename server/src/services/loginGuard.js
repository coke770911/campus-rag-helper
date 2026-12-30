// 後台登入防護：失敗次數限制（IP／帳號）與固定失敗回應時間，增加帳號列舉與暴力破解的難度
// 計數在記憶體，重啟即清空；嘗試開始時就先計一次，避免同時送出大量請求繞過限制

const toInt = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};
const MAX_PER_IP = toInt(process.env.LOGIN_MAX_FAILS_PER_IP, 10);
const MAX_PER_ACCOUNT = toInt(process.env.LOGIN_MAX_FAILS_PER_ACCOUNT, 5);
const WINDOW_MS = toInt(process.env.LOGIN_LOCK_MINUTES, 15) * 60 * 1000;
const FAIL_DELAY_MS = toInt(process.env.LOGIN_FAIL_DELAY_MS, 1500);
const MAX_ENTRIES = 10000;

const byIp = new Map();
const byAccount = new Map();

// 有些反向代理（例如 IIS ARR）轉送的 X-Forwarded-For 會帶連接埠（1.2.3.4:5678），去掉才能當同一個 IP 計數
function normalizeIp(ip) {
  const s = String(ip || '').trim();
  const v4 = s.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/i);
  if (v4) return v4[1];
  const v6 = s.match(/^\[([^\]]+)\](?::\d+)?$/);
  return (v6 ? v6[1] : s).toLowerCase() || 'unknown';
}

const accountKey = (account) => String(account || '').trim().toLowerCase();

function current(map, key, now) {
  const e = map.get(key);
  if (!e || now - e.start >= WINDOW_MS) return null;
  return e;
}

function prune(map, now) {
  if (map.size <= MAX_ENTRIES) return;
  for (const [k, e] of map) if (now - e.start >= WINDOW_MS) map.delete(k);
}

// 回傳 null 表示可以嘗試；否則回傳 { scope, retryAfter（秒） }
function checkBlocked(ip, account, now = Date.now()) {
  const checks = [
    ['ip', current(byIp, normalizeIp(ip), now), MAX_PER_IP],
    ['account', current(byAccount, accountKey(account), now), MAX_PER_ACCOUNT],
  ];
  for (const [scope, e, max] of checks) {
    if (e && e.count >= max) return { scope, retryAfter: Math.ceil((e.start + WINDOW_MS - now) / 1000) };
  }
  return null;
}

function bump(map, key, now) {
  prune(map, now);
  const e = current(map, key, now) || { count: 0, start: now };
  e.count += 1;
  map.set(key, e);
  return e.count;
}

// 嘗試開始時呼叫：先計一次失敗，回傳這次是否剛好達到上限（用來只記一筆日誌）
function recordAttempt(ip, account, now = Date.now()) {
  const ipCount = bump(byIp, normalizeIp(ip), now);
  const accCount = bump(byAccount, accountKey(account), now);
  return { lockedIp: ipCount === MAX_PER_IP, lockedAccount: accCount === MAX_PER_ACCOUNT };
}

// 登入成功：清掉帳號計數，IP 計數退回這一次
function recordSuccess(ip, account) {
  byAccount.delete(accountKey(account));
  const e = byIp.get(normalizeIp(ip));
  if (e && e.count > 0) e.count -= 1;
}

// 服務錯誤（驗證服務故障）不算使用者失敗，退回這一次
function undoAttempt(ip, account) {
  for (const [map, key] of [[byIp, normalizeIp(ip)], [byAccount, accountKey(account)]]) {
    const e = map.get(key);
    if (e && e.count > 0) e.count -= 1;
  }
}

// 失敗回應至少等到「開始時間 + 固定延遲 + 隨機 0～500ms」，讓帳號不存在與密碼錯誤的回應時間無法分辨
async function padFailure(startedAt) {
  const wait = startedAt + FAIL_DELAY_MS + Math.floor(Math.random() * 500) - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

module.exports = { normalizeIp, checkBlocked, recordAttempt, recordSuccess, undoAttempt, padFailure };
