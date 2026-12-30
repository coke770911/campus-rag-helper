const db = require('../config/db');

// 後台可調整、需跨重啟保留的設定（key/value）；沒有記錄時各功能自行採用 .env 預設值
db.exec(`
  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_by TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

function getSetting(key) {
  try {
    return db.prepare('SELECT value, updated_by, updated_at FROM app_settings WHERE key = ?').get(key) || null;
  } catch (err) {
    console.error('讀取設定失敗:', err.message);
    return null;
  }
}

function setSetting(key, value, account) {
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`
  ).run(key, value, account || null);
}

function deleteSetting(key) {
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
}

module.exports = { getSetting, setSetting, deleteSetting };
