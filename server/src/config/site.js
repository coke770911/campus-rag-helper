// @ts-check
// 網站名稱與機構名稱：全部由 .env 設定，前端經 GET /api/site 取得，LLM 提示詞也使用同一份

/**
 * @param {string} key
 * @param {string} fallback
 * @returns {string}
 */
function env(key, fallback) {
  return String(process.env[key] || '').trim() || fallback;
}

const name = env('SITE_NAME', '智慧服務小幫手');
const nameEn = env('SITE_NAME_EN', 'Smart Helper');

/** @type {{ orgName: string, logo: string, names: { zh: string, en: string, vi: string } }} */
const SITE = {
  orgName: env('ORG_NAME', '範例大學'),
  logo: env('SITE_LOGO', 'AI').slice(0, 3),
  names: { zh: name, en: nameEn, vi: env('SITE_NAME_VI', nameEn) },
};

module.exports = { SITE };
