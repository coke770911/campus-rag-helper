// 文字檔編碼判斷：台灣舊系統匯出的 TXT / CSV / HTML 常是 Big5，UTF-8 解碼失敗時退回 Big5

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function decodeBuffer(buffer, preferred) {
  if (preferred) {
    try {
      return stripBom(new TextDecoder(preferred).decode(buffer));
    } catch (_) { /* 不認得的編碼名稱，改走自動判斷 */ }
  }
  try {
    return stripBom(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  } catch (_) {
    return stripBom(new TextDecoder('big5').decode(buffer));
  }
}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' };

// XML 實體還原（Office / ODF 的 XML 內文用）
function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

module.exports = { decodeBuffer, decodeXmlEntities };
