const db = require('../config/db');
const { logEvent } = require('./systemLog');
const { deleteDocumentsByDocumentId } = require('./vectorStore');
const { taipeiToday } = require('./expiry');

// 預設保留 90 天（2160 小時）

function parseIdleHours() {
  const raw = process.env.CHAT_SESSION_IDLE_HOURS;
  if (raw === undefined || raw === null || raw === '') return 2160;
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? 2160 : n;
}

function parseIntervalMin() {
  const raw = process.env.CHAT_CLEANUP_INTERVAL_MIN;
  if (raw === undefined || raw === null || raw === '') return 60;
  const n = parseInt(raw, 10);
  return (Number.isNaN(n) || n < 1) ? 60 : n;
}

function parseLogRetentionDays() {
  const n = parseInt(process.env.LOG_RETENTION_DAYS, 10);
  return Number.isNaN(n) ? 180 : n;
}

function runLogCleanup() {
  const days = parseLogRetentionDays();
  if (days <= 0) return 0;
  return db
    .prepare("DELETE FROM system_logs WHERE created_at < datetime('now', ?)")
    .run(`-${days} days`).changes;
}

function runChatCleanup() {
  const removedLogs = runLogCleanup();
  const idleHours = parseIdleHours();
  if (idleHours <= 0) {
    if (removedLogs > 0) db.pragma('wal_checkpoint(TRUNCATE)');
    return;
  }

  const result = db
    .prepare(
      `DELETE FROM chat_history
       WHERE session_id IN (
         SELECT session_id FROM chat_history
         GROUP BY session_id
         HAVING MAX(created_at) < datetime('now', ?)
       )`
    )
    .run(`-${idleHours} hours`);

  if (result.changes > 0 || removedLogs > 0) {
    db.pragma('wal_checkpoint(TRUNCATE)');
  }
  if (result.changes > 0) {
    const message = `移除 ${result.changes} 筆閒置對話紀錄（超過 ${idleHours} 小時無活動）`;
    console.log(`[清理] ${message}`);
    logEvent({ category: 'system', action: 'chat_cleanup', message });
  }
}

// 過了到期日的文件：刪除向量與關鍵字索引（含記憶體索引），status 改為 expired；文件記錄與原始檔保留供查閱
async function runDocumentExpiry() {
  const today = taipeiToday();
  const docs = db
    .prepare("SELECT id, filename, expires_at FROM documents WHERE status = 'ready' AND expires_at IS NOT NULL AND expires_at < ?")
    .all(today);
  for (const doc of docs) {
    try {
      await deleteDocumentsByDocumentId(String(doc.id));
      db.prepare("UPDATE documents SET status = 'expired' WHERE id = ?").run(doc.id);
      const message = `文件「${doc.filename}」已於 ${doc.expires_at} 到期，已移除檢索索引（向量與關鍵字）`;
      console.log(`[到期] ${message}`);
      logEvent({ category: 'document', action: 'expire', message, detail: { documentId: doc.id, expiresAt: doc.expires_at } });
    } catch (err) {
      logEvent({
        level: 'error',
        category: 'document',
        action: 'expire_failed',
        message: `文件「${doc.filename}」到期清除失敗：${err.message}`.slice(0, 500),
        detail: { documentId: doc.id },
      });
    }
  }
  if (docs.length) db.pragma('wal_checkpoint(TRUNCATE)');
  return docs.length;
}

function runScheduledCleanup() {
  runChatCleanup();
  runDocumentExpiry().catch((err) => console.error('文件到期清除失敗:', err.message));
}

function startChatCleanup() {
  const intervalMin = parseIntervalMin();
  runScheduledCleanup();
  setInterval(runScheduledCleanup, intervalMin * 60 * 1000).unref();
  console.log(`清理排程已啟動：每 ${intervalMin} 分鐘檢查一次，閒置超過 ${parseIdleHours()} 小時的對話與過了到期日的文件索引自動清除`);
}

function getRetentionSettings() {
  return { chatIdleHours: parseIdleHours(), logRetentionDays: parseLogRetentionDays() };
}

module.exports = { startChatCleanup, getRetentionSettings, runDocumentExpiry };
