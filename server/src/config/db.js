const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const dbPath = path.join(__dirname, '../../database/chat.db');
// 全新安裝時資料夾還不存在，先建立（uploads 供文件上傳使用）
for (const dir of [path.dirname(dbPath), path.join(__dirname, '../../uploads')]) {
  fs.mkdirSync(dir, { recursive: true });
}
const db = new Database(dbPath);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS chat_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    sources TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL,
    file_path TEXT NOT NULL,
    chunk_count INTEGER DEFAULT 0,
    status TEXT DEFAULT 'processing',
    uploaded_by TEXT DEFAULT '',
    uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

try {
  db.exec(`ALTER TABLE documents ADD COLUMN uploaded_by TEXT DEFAULT ''`);
} catch (_) {}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    account TEXT PRIMARY KEY,
    role TEXT DEFAULT 'user' CHECK(role IN ('admin', 'user')),
    name TEXT DEFAULT '',
    manageUnitName TEXT DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// 文件適用對象（JSON 陣列：student / teacher / staff / all）與適用系所（JSON 陣列：departments.id，空陣列 = 全校）
// NULL 表示尚未標記，檢索時視同全校通用
try { db.exec(`ALTER TABLE documents ADD COLUMN audience TEXT`); } catch (_) {}
try { db.exec(`ALTER TABLE documents ADD COLUMN departments TEXT`); } catch (_) {}

// 到期日（台北日期 YYYY-MM-DD，NULL = 不會到期）；到期後刪除向量與關鍵字索引、status 改為 expired，記錄與原始檔保留
try { db.exec(`ALTER TABLE documents ADD COLUMN expires_at TEXT`); } catch (_) {}

// 檔案內容 SHA-256，上傳時用來判定重複文件；舊資料在啟動時從實體檔補算
try { db.exec(`ALTER TABLE documents ADD COLUMN file_hash TEXT`); } catch (_) {}
db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_file_hash ON documents(file_hash)`);
{
  const missing = db.prepare('SELECT id, file_path FROM documents WHERE file_hash IS NULL').all();
  const setHash = db.prepare('UPDATE documents SET file_hash = ? WHERE id = ?');
  for (const { id, file_path: filePath } of missing) {
    try {
      setHash.run(crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'), id);
    } catch (_) {
      // 實體檔不存在就略過，只剩檔名可比對
    }
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS departments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    aliases TEXT DEFAULT '',
    sort_order INTEGER DEFAULT 0,
    active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// 使用者提問時選擇的身分與系所（JSON，僅 user 訊息）
try { db.exec(`ALTER TABLE chat_history ADD COLUMN profile TEXT`); } catch (_) {}

try { db.exec(`ALTER TABLE users ADD COLUMN name TEXT DEFAULT ''`); } catch (_) {}
try { db.exec(`ALTER TABLE users ADD COLUMN manageUnitName TEXT DEFAULT ''`); } catch (_) {}

// 本機帳號：scrypt 密碼雜湊；token_version 於變更密碼時加一，讓舊 token 失效
try { db.exec(`ALTER TABLE users ADD COLUMN password_hash TEXT`); } catch (_) {}
try { db.exec(`ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0`); } catch (_) {}

module.exports = db;
