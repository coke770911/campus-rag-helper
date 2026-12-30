const db = require('../config/db');
const { logEvent } = require('./systemLog');
const { taipeiToday } = require('./expiry');

// 雲端模型的 token 用量：OpenAI（provider 'openai'）與 Gemini Embedding（'gemini-embedding'）；地端免費不記
db.exec(`
  CREATE TABLE IF NOT EXISTS llm_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    purpose TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_llm_usage_created ON llm_usage(created_at)');

const insertStmt = db.prepare(
  `INSERT INTO llm_usage (provider, model, purpose, input_tokens, cached_tokens, output_tokens, reasoning_tokens, total_tokens)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
);

// usage 為 OpenAI chat/completions 回傳的 usage 物件；寫入失敗不影響回答
function recordUsage(provider, model, purpose, usage) {
  if (!usage) return;
  try {
    const input = usage.prompt_tokens || 0;
    const output = usage.completion_tokens || 0;
    insertStmt.run(
      provider,
      model,
      purpose,
      input,
      usage.prompt_tokens_details?.cached_tokens || 0,
      output,
      usage.completion_tokens_details?.reasoning_tokens || 0,
      usage.total_tokens || input + output
    );
  } catch (err) {
    console.error('記錄 token 用量失敗:', err.message);
  }
}

function envNumber(name) {
  const n = parseFloat(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function dailyLimit() {
  const n = parseInt(process.env.OPENAI_DAILY_TOKEN_LIMIT, 10);
  return Number.isNaN(n) || n <= 0 ? 0 : n;
}

// 每百萬 token 的美元單價；沒設定輸入／輸出單價就不估算費用。快取輸入沒設定時以輸入單價計
function prices() {
  const input = envNumber('OPENAI_PRICE_INPUT_PER_M');
  const output = envNumber('OPENAI_PRICE_OUTPUT_PER_M');
  if (input === null || output === null) return null;
  return { input, output, cached: envNumber('OPENAI_PRICE_CACHED_PER_M') ?? input };
}

// 推理 token 已包含在輸出 token 內，依輸出單價計費
function estimateCost(row, p) {
  if (!p) return null;
  const uncached = Math.max(0, (row.input || 0) - (row.cached || 0));
  const cost = (uncached * p.input + (row.cached || 0) * p.cached + (row.output || 0) * p.output) / 1e6;
  return Math.round(cost * 10000) / 10000;
}

const SUM_COLUMNS = `COUNT(*) AS calls, SUM(input_tokens) AS input, SUM(cached_tokens) AS cached,
  SUM(output_tokens) AS output, SUM(reasoning_tokens) AS reasoning, SUM(total_tokens) AS total`;

// 台北日期 → UTC 起點，讓查詢可以走 created_at 索引
function utcStart(taipeiDate) {
  return db.prepare("SELECT datetime(?, '-8 hours') AS t").get(`${taipeiDate} 00:00:00`).t;
}

function totalsSince(taipeiDate, provider = 'openai') {
  const row = db
    .prepare(`SELECT ${SUM_COLUMNS} FROM llm_usage WHERE provider = ? AND created_at >= ?`)
    .get(provider, utcStart(taipeiDate));
  const out = {};
  for (const k of ['calls', 'input', 'cached', 'output', 'reasoning', 'total']) out[k] = row[k] || 0;
  out.cost = estimateCost(out, prices());
  return out;
}

function todayTokens(provider = 'openai') {
  return totalsSince(taipeiToday(), provider).total;
}

// 超過當日上限就暫停該雲端模型（隔天台北時間 0 點自動恢復）；每天只寫一次日誌
let limitLoggedDay = null;
function isOverDailyLimit(provider = 'openai') {
  const limit = dailyLimit();
  if (!limit) return false;
  const used = todayTokens(provider);
  if (used < limit) return false;
  const today = taipeiToday();
  if (limitLoggedDay !== today) {
    limitLoggedDay = today;
    const message = `OpenAI 今日 token 用量 ${used.toLocaleString()} 已達上限 ${limit.toLocaleString()}，今天暫停使用 OpenAI（有備援模型會自動改用）`;
    console.warn(`[用量] ${message}`);
    logEvent({ level: 'warn', category: 'system', action: 'llm_daily_limit', message, detail: { used, limit } });
  }
  return true;
}

// Embedding（Gemini）只有輸入 token；只統計、不設上限（沒有備援，擋掉會讓檢索整個停擺）
const EMBEDDING_PROVIDER = 'gemini-embedding';

function embeddingSummary(today) {
  const price = envNumber('EMBEDDING_PRICE_PER_M');
  const p = price === null ? null : { input: price, cached: price, output: 0 };
  const monthStart = utcStart(`${today.slice(0, 8)}01`);
  const byPurpose = Object.fromEntries(
    db
      .prepare(
        `SELECT purpose, COUNT(*) AS calls, SUM(total_tokens) AS total
         FROM llm_usage WHERE provider = ? AND created_at >= ? GROUP BY purpose`
      )
      .all(EMBEDDING_PROVIDER, monthStart)
      .map((r) => [r.purpose, { calls: r.calls, total: r.total || 0, cost: estimateCost({ input: r.total }, p) }])
  );
  const withCost = (t) => ({ ...t, cost: estimateCost(t, p) });
  return {
    model: process.env.EMBEDDING_MODEL || 'gemini-embedding-2',
    today: withCost(totalsSince(today, EMBEDDING_PROVIDER)),
    month: withCost(totalsSince(`${today.slice(0, 8)}01`, EMBEDDING_PROVIDER)),
    monthByPurpose: byPurpose,
    price,
  };
}

function getUsageSummary() {
  const today = taipeiToday();
  const limit = dailyLimit();
  const p = prices();
  const daily = db
    .prepare(
      `SELECT date(created_at, '+8 hours') AS day, ${SUM_COLUMNS}
       FROM llm_usage WHERE provider = 'openai' AND created_at >= ?
       GROUP BY day ORDER BY day`
    )
    .all(utcStart(db.prepare("SELECT date(?, '-29 days') AS d").get(today).d))
    .map((r) => ({ day: r.day, calls: r.calls, total: r.total || 0, cost: estimateCost(r, p) }));
  const todayTotals = totalsSince(today);
  return {
    enabled: !!(process.env.OPENAI_API_KEY || '').trim(),
    model: process.env.OPENAI_LLM_MODEL || 'gpt-5.6-luna',
    today: todayTotals,
    month: totalsSince(`${today.slice(0, 8)}01`),
    daily,
    limit,
    overLimit: limit > 0 && todayTotals.total >= limit,
    pricing: p,
    embedding: embeddingSummary(today),
  };
}

module.exports = { recordUsage, isOverDailyLimit, getUsageSummary, EMBEDDING_PROVIDER };
