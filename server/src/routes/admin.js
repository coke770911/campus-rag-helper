const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { authenticate, findUser, createUser, setPassword, accountError, passwordError } = require('../services/auth');
const fs = require('fs');
const path = require('path');
const db = require('../config/db');
const { logEvent, queryLogs, escapeLike, taipeiDateRange } = require('../services/systemLog');
const { getRetentionSettings } = require('../services/cleanup');
const { getEmbeddingModelName } = require('../services/embedding');
const { getLlmModelName, getLlmStatus, setLlmSwitch } = require('../services/llm');
const { getUsageSummary } = require('../services/usage');
const { listDepartments } = require('../services/audience');
const loginGuard = require('../services/loginGuard');
const { CAPTCHA_ENABLED, createCaptcha, verifyCaptcha } = require('../services/captcha');
const router = express.Router();

const STARTED_AT = new Date();

const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
const JWT_EXPIRY = process.env.JWT_EXPIRY || '8h';
const TOKEN_EXPIRY_MS =
  (typeof JWT_EXPIRY === 'string' && JWT_EXPIRY.endsWith('h'))
    ? parseInt(JWT_EXPIRY, 10) * 60 * 60 * 1000
    : 8 * 60 * 60 * 1000;

const adminAccounts = (process.env.ADMIN_ACCOUNTS || '')
  .split(',').map(a => a.trim().toLowerCase()).filter(Boolean);
if (process.env.JWT_SECRET && process.env.JWT_SECRET.length < 32) {
  console.error('JWT_SECRET 太短，請使用至少 32 字的隨機字串（產生方式見 .env.example）');
  process.exit(1);
}
if (!process.env.JWT_SECRET) {
  console.warn('警告: 未設定 JWT_SECRET，使用隨機值（server 重啟後所有登入狀態將失效）');
}

function generateToken(account, role, name, tokenVersion) {
  return jwt.sign({ account, role, name, tv: tokenVersion }, JWT_SECRET, { expiresIn: JWT_EXPIRY });
}

// ADMIN_ACCOUNTS 名單內的帳號固定是管理員（保底，避免後台把所有管理員都降級而無法管理）
function isEnvAdmin(account) {
  return adminAccounts.includes(String(account || '').trim().toLowerCase());
}

// 每次都查資料庫：角色調整立即生效；帳號刪除或密碼變更（token_version 不同）後，舊 token 立即失效
function verifyToken(token) {
  const invalid = { valid: false, account: null, role: null };
  if (!token) return invalid;
  try {
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    const user = findUser(payload.account);
    if (!user || user.token_version !== payload.tv) return invalid;
    const role = isEnvAdmin(user.account) ? 'admin' : user.role;
    return { valid: true, account: user.account, role, name: user.name };
  } catch {
    return invalid;
  }
}

function requireAdmin(req, res, next) {
  const token = req.headers['x-admin-token'];
  const result = verifyToken(token);
  if (!result.valid) {
    return res.status(401).json({ error: '未授權，請重新登入' });
  }
  if (result.role !== 'admin') {
    return res.status(403).json({ error: '需要管理員權限' });
  }
  req.adminAccount = result.account;
  req.adminRole = result.role;
  next();
}

// 帳號不存在、密碼錯誤一律回同一個訊息，避免從回應分辨帳號是否有效（原因只寫日誌）
const LOGIN_FAILED = '帳號或密碼錯誤';

// 登入圖片驗證碼（四碼數字）；LOGIN_CAPTCHA=false 時回 enabled:false，前端隱藏欄位
router.get('/captcha', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!CAPTCHA_ENABLED) return res.json({ enabled: false });
  res.json({ enabled: true, ...createCaptcha() });
});

router.post('/verify', async (req, res) => {
  const startedAt = Date.now();
  const ip = loginGuard.normalizeIp(req.ip);
  const { account, password, captchaId, captcha } = req.body || {};
  let attempted = false;
  try {
    if (!account || !password || typeof account !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: '請輸入帳號和密碼' });
    }

    const blocked = loginGuard.checkBlocked(ip, account);
    if (blocked) {
      await loginGuard.padFailure(startedAt);
      const minutes = Math.ceil(blocked.retryAfter / 60);
      res.set('Retry-After', String(blocked.retryAfter));
      return res.status(429).json({ error: `登入失敗次數過多，請 ${minutes} 分鐘後再試`, retryAfter: blocked.retryAfter });
    }

    // 驗證碼錯誤不比對密碼、不計入失敗次數（與帳號是否存在無關，不會洩漏資訊）
    if (CAPTCHA_ENABLED && !verifyCaptcha(captchaId, captcha)) {
      return res.status(400).json({ error: '驗證碼錯誤或已過期，請重新輸入', captcha: true });
    }

    // 先計一次失敗，成功或服務錯誤時再退回；同時送出大量請求也會被計數擋下
    const locked = loginGuard.recordAttempt(ip, account);
    attempted = true;
    if (locked.lockedIp || locked.lockedAccount) {
      logEvent({
        level: 'warn',
        category: 'auth',
        action: 'login_locked',
        account,
        message: `登入失敗次數達上限，暫時鎖定（${[locked.lockedIp && `IP ${ip}`, locked.lockedAccount && '帳號'].filter(Boolean).join('、')}）`,
        detail: { ip },
      });
    }

    const profile = await authenticate(account, password);
    if (!profile) {
      logEvent({ level: 'warn', category: 'auth', action: 'login_failed', account, message: '登入失敗：帳號或密碼錯誤', detail: { ip } });
      await loginGuard.padFailure(startedAt);
      return res.status(401).json({ error: LOGIN_FAILED });
    }

    loginGuard.recordSuccess(ip, account);

    const user = findUser(account);
    const role = isEnvAdmin(user.account) ? 'admin' : user.role;
    logEvent({
      category: 'auth',
      action: 'login',
      account: user.account,
      message: `登入成功（${profile.name || user.account}，${role === 'admin' ? '管理員' : '一般用戶'}）`,
    });

    const token = generateToken(user.account, role, profile.name, user.token_version);
    res.json({ token, account: user.account, role, name: profile.name, expiresIn: TOKEN_EXPIRY_MS });
  } catch (error) {
    console.error('認證失敗:', error.message);
    if (attempted) loginGuard.undoAttempt(ip, account);
    logEvent({
      level: 'error',
      category: 'auth',
      action: 'login_error',
      account: req.body?.account,
      message: `認證服務錯誤：${error.message}`.slice(0, 500),
    });
    res.status(503).json({ error: '認證服務暫時無法使用，請稍後再試' });
  }
});

router.get('/check', (req, res) => {
  const token = req.headers['x-admin-token'];
  const result = verifyToken(token);
  res.json(result);
});

router.get('/users', requireAdmin, (req, res) => {
  try {
    const users = db.prepare('SELECT account, role, name, manageUnitName, created_at FROM users ORDER BY created_at ASC').all();
    // locked = ADMIN_ACCOUNTS 名單內，後台不能降級；self = 目前登入的帳號
    const me = String(req.adminAccount || '').toLowerCase();
    res.json(users.map((u) => ({
      ...u,
      role: isEnvAdmin(u.account) ? 'admin' : u.role,
      locked: isEnvAdmin(u.account),
      self: u.account.toLowerCase() === me,
    })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/users/:account/role', requireAdmin, (req, res) => {
  try {
    const { account } = req.params;
    const { role } = req.body;

    if (!['admin', 'user'].includes(role)) {
      return res.status(400).json({ error: '角色必須是 admin 或 user' });
    }

    const row = findUser(account);
    if (!row) {
      return res.status(404).json({ error: '帳號不存在' });
    }
    if (role === 'user' && isEnvAdmin(row.account)) {
      return res.status(400).json({ error: '此帳號在伺服器的管理員名單（ADMIN_ACCOUNTS）內，無法在後台降級' });
    }
    if (role === 'user' && row.account.toLowerCase() === String(req.adminAccount).toLowerCase()) {
      return res.status(400).json({ error: '不能把自己降為一般用戶，請由其他管理員操作' });
    }

    db.prepare('UPDATE users SET role = ? WHERE account = ?').run(role, row.account);
    logEvent({
      category: 'user',
      action: 'role_change',
      account: req.adminAccount,
      message: `將「${account}」設為${role === 'admin' ? '管理員' : '一般用戶'}`,
      detail: { target: account, role },
    });
    res.json({ message: '角色已更新', account, role });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 新增帳號（重複帳號由資料庫條件擋下，連按兩次只會建立一筆）
router.post('/users', requireAdmin, async (req, res) => {
  try {
    const { account, password, role } = req.body || {};
    const invalid = accountError(account) || passwordError(password);
    if (invalid) return res.status(400).json({ error: invalid });
    if (!['admin', 'user'].includes(role)) return res.status(400).json({ error: '角色必須是 admin 或 user' });
    const text = (v) => (typeof v === 'string' ? v.trim().slice(0, 100) : '');
    const created = await createUser({
      account, password, role, name: text(req.body.name), manageUnitName: text(req.body.manageUnitName),
    });
    if (!created) return res.status(409).json({ error: '帳號已存在' });
    logEvent({ category: 'user', action: 'user_create', account: req.adminAccount, message: `新增帳號「${account}」`, detail: { target: account, role } });
    res.status(201).json({ message: '帳號已建立', account, role });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 管理員重設他人密碼；自己的密碼請走 /me/password（需輸入目前密碼）
router.put('/users/:account/password', requireAdmin, async (req, res) => {
  try {
    const invalid = passwordError(req.body?.password);
    if (invalid) return res.status(400).json({ error: invalid });
    const row = findUser(req.params.account);
    if (!row) return res.status(404).json({ error: '帳號不存在' });
    if (row.account === req.adminAccount) return res.status(400).json({ error: '請用右上角「變更密碼」修改自己的密碼' });
    await setPassword(row.account, req.body.password);
    logEvent({ category: 'user', action: 'password_reset', account: req.adminAccount, message: `重設「${row.account}」的密碼`, detail: { target: row.account } });
    res.json({ message: '密碼已重設' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/users/:account', requireAdmin, (req, res) => {
  try {
    const row = findUser(req.params.account);
    if (!row) return res.status(404).json({ error: '帳號不存在' });
    if (row.account === req.adminAccount) return res.status(400).json({ error: '不能刪除自己的帳號' });
    if (isEnvAdmin(row.account)) {
      return res.status(400).json({ error: '此帳號在伺服器的管理員名單（ADMIN_ACCOUNTS）內，無法在後台刪除' });
    }
    db.prepare('DELETE FROM users WHERE account = ?').run(row.account);
    logEvent({ category: 'user', action: 'user_delete', account: req.adminAccount, message: `刪除帳號「${row.account}」`, detail: { target: row.account } });
    res.json({ message: '帳號已刪除' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 變更自己的密碼：需要目前密碼，失敗次數與登入共用限制；成功後換發新 token，其他裝置的登入失效
router.put('/me/password', async (req, res) => {
  const me = verifyToken(req.headers['x-admin-token']);
  if (!me.valid) return res.status(401).json({ error: '未授權，請重新登入' });
  const ip = loginGuard.normalizeIp(req.ip);
  try {
    const { currentPassword, newPassword } = req.body || {};
    const invalid = passwordError(newPassword);
    if (invalid) return res.status(400).json({ error: invalid });
    const blocked = loginGuard.checkBlocked(ip, me.account);
    if (blocked) {
      return res.status(429).json({ error: `失敗次數過多，請 ${Math.ceil(blocked.retryAfter / 60)} 分鐘後再試` });
    }
    loginGuard.recordAttempt(ip, me.account);
    if (!(await authenticate(me.account, String(currentPassword || '')))) {
      return res.status(400).json({ error: '目前密碼錯誤' });
    }
    loginGuard.recordSuccess(ip, me.account);
    await setPassword(me.account, newPassword);
    logEvent({ category: 'user', action: 'password_change', account: me.account, message: '變更自己的密碼' });
    res.json({ message: '密碼已變更', token: generateToken(me.account, me.role, me.name, findUser(me.account).token_version) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 手動切換 LLM：主力（cloud / local）與雲端廠商（openai / gemini），env = 回到 .env；設定存 app_settings，重啟後保留
const SWITCH_ROUTES = {
  'llm-primary': {
    name: 'primary',
    label: { cloud: '雲端為主', local: '地端為主' },
    title: 'LLM 主力',
  },
  'llm-cloud': {
    name: 'cloud',
    label: { openai: 'OpenAI', gemini: 'Gemini' },
    title: '雲端模型',
  },
};
for (const [route, cfg] of Object.entries(SWITCH_ROUTES)) {
  router.put(`/${route}`, requireAdmin, async (req, res) => {
    const mode = req.body?.mode;
    try {
      const result = setLlmSwitch(cfg.name, mode, req.adminAccount);
      const message = mode === 'env'
        ? `${cfg.title}恢復 .env 預設「${cfg.label[result]}」`
        : `${cfg.title}手動切換為「${cfg.label[result]}」`;
      logEvent({ category: 'system', action: `llm_${cfg.name}`, account: req.adminAccount, message, detail: { mode, result } });
      res.json({ message, llm: await getLlmStatus() });
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message });
    }
  });
}

const DB_PATH = path.join(__dirname, '../../database/chat.db');

function fileSize(p) {
  try {
    return fs.statSync(p).size;
  } catch (_) {
    return 0;
  }
}

router.get('/status', requireAdmin, async (req, res) => {
  try {
    const docs = db.prepare('SELECT status, COUNT(*) AS n FROM documents GROUP BY status').all();
    const embeddingModel = getEmbeddingModelName();
    const vectors = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN json_extract(metadata, '$.embeddingModel') = ? THEN 0 ELSE 1 END) AS stale
         FROM vector_store`
      )
      .get(embeddingModel);
    const chatToday = db
      .prepare(
        `SELECT SUM(role = 'user') AS questions, COUNT(DISTINCT session_id) AS sessions
         FROM chat_history
         WHERE date(created_at, '+8 hours') = date('now', '+8 hours')`
      )
      .get();
    // 近 7 天（台北時間）每日提問數
    const daily = db
      .prepare(
        `SELECT date(created_at, '+8 hours') AS day, COUNT(*) AS questions
         FROM chat_history
         WHERE role = 'user' AND date(created_at, '+8 hours') >= date('now', '+8 hours', '-6 days')
         GROUP BY day ORDER BY day`
      )
      .all();
    const logs24h = db
      .prepare(
        `SELECT level, COUNT(*) AS n FROM system_logs
         WHERE created_at >= datetime('now', '-1 day') GROUP BY level`
      )
      .all();
    const recentIssues = db
      .prepare("SELECT * FROM system_logs WHERE level != 'info' ORDER BY id DESC LIMIT 8")
      .all();
    // 側邊欄紅點：前端記住看過的最後一筆錯誤 id（since），只計算之後新增的 24 小時內錯誤
    const since = parseInt(req.query.since, 10) || 0;
    const unseenErrors = db
      .prepare(
        `SELECT COUNT(*) AS n FROM system_logs
         WHERE level = 'error' AND id > ? AND created_at >= datetime('now', '-1 day')`
      )
      .get(since).n;
    const latestErrorId = db.prepare("SELECT MAX(id) AS id FROM system_logs WHERE level = 'error'").get().id || 0;

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      startedAt: STARTED_AT.toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      nodeVersion: process.version,
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      models: { llm: getLlmModelName(), embedding: embeddingModel },
      llm: await getLlmStatus(),
      llmUsage: getUsageSummary(),
      documents: Object.fromEntries(docs.map((d) => [d.status, d.n])),
      untaggedDocuments: db.prepare('SELECT COUNT(*) AS n FROM documents WHERE audience IS NULL').get().n,
      departmentCount: db.prepare('SELECT COUNT(*) AS n FROM departments WHERE active = 1').get().n,
      vectors: { total: vectors.total || 0, stale: vectors.stale || 0 },
      chatToday: { questions: chatToday.questions || 0, sessions: chatToday.sessions || 0 },
      daily,
      logs24h: Object.fromEntries(logs24h.map((l) => [l.level, l.n])),
      recentIssues,
      unseenErrors,
      latestErrorId,
      retention: getRetentionSettings(),
      dbSizeBytes: fileSize(DB_PATH) + fileSize(`${DB_PATH}-wal`),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/logs', requireAdmin, (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(queryLogs(req.query));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 對話紀錄搜尋：關鍵字比對訊息內容或 session ID，日期以最後一則訊息（台北時間）篩選
router.get('/conversations', requireAdmin, (req, res) => {
  try {
    const { q, from, to } = req.query;
    const range = taipeiDateRange(from, to);
    const conds = range.conds.map((c) => c.replace('created_at', 's.last_at'));
    const params = [...range.params];
    const keyword = (q || '').trim();
    const like = keyword ? `%${escapeLike(keyword)}%` : null;
    if (like) {
      conds.push(
        "(s.session_id LIKE ? ESCAPE '\\' OR s.session_id IN (SELECT session_id FROM chat_history WHERE content LIKE ? ESCAPE '\\'))"
      );
      params.push(like, like);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const size = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 20, 1), 100);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

    const base = `
      WITH s AS (
        SELECT session_id, MIN(created_at) AS started_at, MAX(created_at) AS last_at,
               COUNT(*) AS message_count, SUM(role = 'user') AS question_count
        FROM chat_history GROUP BY session_id
      )`;
    const total = db.prepare(`${base} SELECT COUNT(*) AS n FROM s ${where}`).get(...params).n;
    const matchedCol = like
      ? `(SELECT content FROM chat_history c WHERE c.session_id = s.session_id
           AND c.content LIKE ? ESCAPE '\\' ORDER BY c.id LIMIT 1)`
      : 'NULL';
    const rows = db
      .prepare(
        `${base}
         SELECT s.*,
           (SELECT content FROM chat_history c WHERE c.session_id = s.session_id AND c.role = 'user'
            ORDER BY c.id LIMIT 1) AS first_question,
           ${matchedCol} AS matched,
           (SELECT COUNT(*) FROM system_logs l WHERE l.category = 'chat'
            AND json_extract(l.detail, '$.sessionId') = s.session_id) AS error_count
         FROM s ${where}
         ORDER BY s.last_at DESC LIMIT ? OFFSET ?`
      )
      .all(...(like ? [like] : []), ...params, size, (page - 1) * size);

    res.setHeader('Cache-Control', 'no-store');
    res.json({ total, page, pageSize: size, rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/conversations/:sessionId', requireAdmin, (req, res) => {
  try {
    const { sessionId } = req.params;
    const messages = db
      .prepare('SELECT id, role, content, sources, profile, created_at FROM chat_history WHERE session_id = ? ORDER BY id')
      .all(sessionId)
      .map((m) => ({
        ...m,
        sources: m.sources ? JSON.parse(m.sources) : null,
        profile: m.profile ? JSON.parse(m.profile) : null,
      }));
    const errors = db
      .prepare(
        "SELECT * FROM system_logs WHERE category = 'chat' AND json_extract(detail, '$.sessionId') = ? ORDER BY id"
      )
      .all(sessionId)
      .map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
    if (messages.length === 0 && errors.length === 0) {
      return res.status(404).json({ error: '找不到此對話（可能已被使用者清除或超過保留期限）' });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ sessionId, messages, errors });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ---------- 系所管理 ----------

function cleanAliases(aliases) {
  return String(aliases || '')
    .split(/[,，、\s]+/)
    .map((a) => a.trim())
    .filter(Boolean)
    .join(',');
}

function departmentUsage(id) {
  return db
    .prepare(
      `SELECT COUNT(*) AS n FROM documents
       WHERE EXISTS (SELECT 1 FROM json_each(COALESCE(documents.departments, '[]')) WHERE value = ?)`
    )
    .get(id).n;
}

router.get('/departments', requireAdmin, (req, res) => {
  try {
    const rows = listDepartments().map((d) => ({ ...d, documentCount: departmentUsage(d.id) }));
    res.setHeader('Cache-Control', 'no-store');
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/departments', requireAdmin, (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: '請輸入系所名稱' });
    if (db.prepare('SELECT 1 FROM departments WHERE name = ?').get(name)) {
      return res.status(409).json({ error: '系所名稱已存在' });
    }
    const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM departments').get().m;
    const info = db
      .prepare('INSERT INTO departments (name, aliases, sort_order) VALUES (?, ?, ?)')
      .run(name, cleanAliases(req.body?.aliases), maxSort + 1);
    logEvent({ category: 'system', action: 'department_create', account: req.adminAccount, message: `新增系所「${name}」` });
    res.json(db.prepare('SELECT * FROM departments WHERE id = ?').get(info.lastInsertRowid));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/departments/:id', requireAdmin, (req, res) => {
  try {
    const dept = db.prepare('SELECT * FROM departments WHERE id = ?').get(req.params.id);
    if (!dept) return res.status(404).json({ error: '系所不存在' });
    const name = req.body?.name !== undefined ? String(req.body.name).trim() : dept.name;
    if (!name) return res.status(400).json({ error: '請輸入系所名稱' });
    const dup = db.prepare('SELECT 1 FROM departments WHERE name = ? AND id != ?').get(name, dept.id);
    if (dup) return res.status(409).json({ error: '系所名稱已存在' });
    const aliases = req.body?.aliases !== undefined ? cleanAliases(req.body.aliases) : dept.aliases;
    const active = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : dept.active;
    const sortOrder = Number.isFinite(parseInt(req.body?.sort_order, 10)) ? parseInt(req.body.sort_order, 10) : dept.sort_order;
    db.prepare('UPDATE departments SET name = ?, aliases = ?, active = ?, sort_order = ? WHERE id = ?')
      .run(name, aliases, active, sortOrder, dept.id);
    logEvent({
      category: 'system',
      action: 'department_update',
      account: req.adminAccount,
      message: `修改系所「${dept.name}」${name !== dept.name ? ` → 「${name}」` : ''}${active !== dept.active ? (active ? '（啟用）' : '（停用）') : ''}`,
    });
    res.json(db.prepare('SELECT * FROM departments WHERE id = ?').get(dept.id));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 已被文件使用的系所不能刪除（避免文件標籤失效），可改為停用
router.delete('/departments/:id', requireAdmin, (req, res) => {
  try {
    const dept = db.prepare('SELECT * FROM departments WHERE id = ?').get(req.params.id);
    if (!dept) return res.status(404).json({ error: '系所不存在' });
    const used = departmentUsage(dept.id);
    if (used > 0) {
      return res.status(409).json({ error: `有 ${used} 份文件使用此系所，請先移除文件標籤或改為停用` });
    }
    db.prepare('DELETE FROM departments WHERE id = ?').run(dept.id);
    logEvent({ category: 'system', action: 'department_delete', account: req.adminAccount, message: `刪除系所「${dept.name}」` });
    res.json({ message: '已刪除' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
module.exports.verifyToken = verifyToken;
