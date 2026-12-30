const db = require('../config/db');

// 後台「系統日誌」：登入、文件、帳號、對話錯誤與系統事件
db.exec(`
  CREATE TABLE IF NOT EXISTS system_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT NOT NULL DEFAULT 'info' CHECK(level IN ('info', 'warn', 'error')),
    category TEXT NOT NULL,
    action TEXT NOT NULL,
    account TEXT DEFAULT '',
    message TEXT NOT NULL,
    detail TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_system_logs_created ON system_logs(created_at)');

const insertStmt = db.prepare(
  'INSERT INTO system_logs (level, category, action, account, message, detail) VALUES (?, ?, ?, ?, ?, ?)'
);

// 寫日誌失敗不可影響主流程
function logEvent({ level = 'info', category, action, account = '', message, detail = null }) {
  try {
    insertStmt.run(level, category, action, account || '', message, detail ? JSON.stringify(detail) : null);
  } catch (err) {
    console.error('寫入系統日誌失敗:', err.message);
  }
}

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// 前端日期為台北時間 YYYY-MM-DD，DB 存 UTC
function taipeiDateRange(from, to) {
  const conds = [];
  const params = [];
  if (/^\d{4}-\d{2}-\d{2}$/.test(from || '')) {
    conds.push("created_at >= datetime(?, '-8 hours')");
    params.push(`${from} 00:00:00`);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(to || '')) {
    conds.push("created_at < datetime(?, '+1 day', '-8 hours')");
    params.push(`${to} 00:00:00`);
  }
  return { conds, params };
}

function queryLogs({ level, category, q, from, to, page = 1, pageSize = 50 }) {
  const { conds, params } = taipeiDateRange(from, to);
  if (['info', 'warn', 'error'].includes(level)) {
    conds.push('level = ?');
    params.push(level);
  }
  if (category) {
    conds.push('category = ?');
    params.push(category);
  }
  if (q && q.trim()) {
    const like = `%${escapeLike(q.trim())}%`;
    conds.push("(message LIKE ? ESCAPE '\\' OR account LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\')");
    params.push(like, like, like);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const size = Math.min(Math.max(parseInt(pageSize, 10) || 50, 1), 200);
  const offset = (Math.max(parseInt(page, 10) || 1, 1) - 1) * size;

  const total = db.prepare(`SELECT COUNT(*) AS n FROM system_logs ${where}`).get(...params).n;
  const rows = db
    .prepare(`SELECT * FROM system_logs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, size, offset)
    .map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
  return { total, page: offset / size + 1, pageSize: size, rows };
}

module.exports = { logEvent, queryLogs, escapeLike, taipeiDateRange };
