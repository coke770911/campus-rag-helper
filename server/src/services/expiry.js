// 文件到期日：存台北時區的日期（YYYY-MM-DD），到期日當天整天仍有效，隔天起視為到期

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// sv-SE 的日期格式就是 YYYY-MM-DD；檢索時每個段落都會判斷，格式器共用一個
const TAIPEI_DATE = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' });

function taipeiToday() {
  return TAIPEI_DATE.format(new Date());
}

function isExpired(expiresAt) {
  return !!expiresAt && expiresAt < taipeiToday();
}

// 表單值轉成到期日：空值 = 不設到期日；格式錯誤或早於今天回傳 error
function parseExpiry(value) {
  if (value == null || value === '' || value === 'null') return { value: null };
  const s = String(value).trim();
  const d = new Date(`${s}T00:00:00Z`);
  if (!DATE_RE.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    return { error: '到期日格式錯誤，請使用 YYYY-MM-DD' };
  }
  if (s < taipeiToday()) return { error: '到期日不可早於今天' };
  return { value: s };
}

module.exports = { taipeiToday, isExpired, parseExpiry };
