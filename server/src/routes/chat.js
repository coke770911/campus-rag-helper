const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../config/db');
const { getEmbedding } = require('../services/embedding');
const { hybridSearch } = require('../services/vectorStore');
const { generateResponse, generateStreamingResponse, rewriteQuery, isQuotaError, isTransientError } = require('../services/llm');
const { logEvent } = require('../services/systemLog');
const { normalizeProfile, listDepartments } = require('../services/audience');

// 共用的前置流程：讀歷史、存提問（含身分）、改寫查詢、依身分混合檢索
async function prepareTurn(chatSessionId, message, rawProfile) {
  const profile = normalizeProfile(rawProfile);
  const history = db
    .prepare(
      'SELECT role, content FROM chat_history WHERE session_id = ? ORDER BY created_at DESC LIMIT 10'
    )
    .all(chatSessionId)
    .reverse();

  db.prepare(
    'INSERT INTO chat_history (session_id, role, content, profile) VALUES (?, ?, ?, ?)'
  ).run(chatSessionId, 'user', message, profile ? JSON.stringify(profile) : null);

  const searchQuery = await rewriteQuery(history, message);
  const queryEmbedding = await getEmbedding(searchQuery);
  const contextChunks = await hybridSearch({ queryText: searchQuery, queryEmbedding, profile, topK: 5 });

  // 讓 LLM 知道每段資料的適用對象與系所
  const deptNames = Object.fromEntries(listDepartments().map((d) => [d.id, d.name]));
  for (const c of contextChunks) {
    c.departmentNames = (c.tags?.departments || []).map((id) => deptNames[id]).filter(Boolean);
  }

  const sources = contextChunks.map((chunk) => ({
    filename: chunk.metadata?.filename || '未知',
    chunkIndex: chunk.metadata?.chunkIndex,
    snippet: chunk.text.substring(0, 100) + '...',
  }));
  return { profile, history, contextChunks, sources };
}

// 聊天視窗介面語言（zh / en / vi），錯誤訊息依此回傳
const MESSAGES = {
  zh: {
    empty: '請輸入訊息',
    rate: (n, r) => `訊息送出間隔為 ${n} 秒，請於 ${r} 秒後再試`,
    quota: 'AI 服務今日用量已達上限，請稍後再試',
    busy: 'AI 服務目前忙碌中（高流量），請稍後再試',
    failed: 'AI 服務暫時無法回應，請稍後再試',
  },
  en: {
    empty: 'Please enter a message',
    rate: (n, r) => `Please wait ${n} seconds between messages. Try again in ${r} seconds.`,
    quota: "The AI service has reached today's usage limit. Please try again later.",
    busy: 'The AI service is busy right now. Please try again later.',
    failed: 'The AI service is temporarily unavailable. Please try again later.',
  },
  vi: {
    empty: 'Vui lòng nhập tin nhắn',
    rate: (n, r) => `Vui lòng đợi ${n} giây giữa các tin nhắn. Hãy thử lại sau ${r} giây.`,
    quota: 'Dịch vụ AI đã đạt giới hạn sử dụng hôm nay. Vui lòng thử lại sau.',
    busy: 'Dịch vụ AI hiện đang bận. Vui lòng thử lại sau.',
    failed: 'Dịch vụ AI tạm thời không phản hồi. Vui lòng thử lại sau.',
  },
};

function normalizeLang(value) {
  return MESSAGES[value] ? value : 'zh';
}

function logChatError(error, sessionId, message) {
  const kind = isQuotaError(error) ? 'quota' : isTransientError(error) ? 'busy' : 'error';
  logEvent({
    level: kind === 'error' ? 'error' : 'warn',
    category: 'chat',
    action: `chat_${kind}`,
    message: { quota: 'AI 配額用盡', busy: 'AI 服務忙碌', error: '回答失敗' }[kind] + `：${error.message}`.slice(0, 500),
    detail: { sessionId, question: String(message || '').slice(0, 200) },
  });
}

const router = express.Router();

const CHAT_INTERVAL_MS = (parseInt(process.env.CHAT_INTERVAL_SECONDS, 10) || 0) * 1000;
const lastMessageAt = new Map();

function checkRateLimit(key) {
  if (CHAT_INTERVAL_MS <= 0) return { allowed: true };
  const now = Date.now();
  const last = lastMessageAt.get(key);
  if (last && now - last < CHAT_INTERVAL_MS) {
    return { allowed: false, retryAfter: Math.ceil((CHAT_INTERVAL_MS - (now - last)) / 1000) };
  }
  if (lastMessageAt.size > 10000) {
    for (const [k, t] of lastMessageAt) {
      if (now - t > CHAT_INTERVAL_MS) lastMessageAt.delete(k);
    }
  }
  lastMessageAt.set(key, now);
  return { allowed: true };
}

router.post('/', async (req, res) => {
  const lang = normalizeLang(req.body?.lang);
  const msg = MESSAGES[lang];
  try {
    const { sessionId, message } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ error: msg.empty });
    }

    const chatSessionId = sessionId || uuidv4();

    const rate = checkRateLimit(chatSessionId);
    if (!rate.allowed) {
      return res.status(429).json({
        error: msg.rate(CHAT_INTERVAL_MS / 1000, rate.retryAfter),
        retryAfter: rate.retryAfter,
      });
    }

    const { profile, history, contextChunks, sources } = await prepareTurn(
      chatSessionId,
      message,
      req.body.profile
    );

    const { reply, clarify } = await generateResponse(message, contextChunks, history, profile, lang);

    db.prepare(
      'INSERT INTO chat_history (session_id, role, content, sources) VALUES (?, ?, ?, ?)'
    ).run(chatSessionId, 'assistant', reply, clarify ? null : JSON.stringify(sources));

    res.json({
      sessionId: chatSessionId,
      reply,
      sources: clarify ? [] : sources,
      clarify,
    });
  } catch (error) {
    console.error('聊天處理失敗:', error);
    logChatError(error, req.body?.sessionId, req.body?.message);
    if (isQuotaError(error)) {
      return res.status(503).json({ error: msg.quota });
    }
    if (isTransientError(error)) {
      return res.status(503).json({ error: msg.busy });
    }
    res.status(500).json({ error: msg.failed });
  }
});

router.post('/stream', async (req, res) => {
  const lang = normalizeLang(req.body?.lang);
  const msg = MESSAGES[lang];
  try {
    const { sessionId, message } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ error: msg.empty });
    }

    const chatSessionId = sessionId || uuidv4();

    const rate = checkRateLimit(chatSessionId);
    if (!rate.allowed) {
      return res.status(429).json({
        error: msg.rate(CHAT_INTERVAL_MS / 1000, rate.retryAfter),
        retryAfter: rate.retryAfter,
      });
    }

    const { profile, history, contextChunks, sources } = await prepareTurn(
      chatSessionId,
      message,
      req.body.profile
    );

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    let fullReply = '';
    let clarify = null;

    for await (const part of generateStreamingResponse(message, contextChunks, history, profile, lang)) {
      if (part.type === 'text') {
        fullReply += part.text;
        res.write(`data: ${JSON.stringify({ type: 'chunk', text: part.text })}\n\n`);
      } else if (part.type === 'clarify') {
        clarify = { options: part.options };
      }
    }

    if (clarify) {
      res.write(`data: ${JSON.stringify({ type: 'clarify', options: clarify.options })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ type: 'sources', sources })}\n\n`);
    }

    db.prepare(
      'INSERT INTO chat_history (session_id, role, content, sources) VALUES (?, ?, ?, ?)'
    ).run(chatSessionId, 'assistant', fullReply, clarify ? null : JSON.stringify(sources));

    res.write(`data: ${JSON.stringify({ type: 'done', sessionId: chatSessionId })}\n\n`);
    res.end();
  } catch (error) {
    console.error('串流聊天處理失敗:', error);
    logChatError(error, req.body?.sessionId, req.body?.message);
    const quota = isQuotaError(error);
    const busy = isTransientError(error) && !quota;
    const friendly = quota ? msg.quota : busy ? msg.busy : msg.failed;
    const status = (quota || busy) ? 503 : 500;
    if (!res.headersSent) {
      res.status(status).json({ error: friendly });
    } else {
      res.write(`data: ${JSON.stringify({ type: 'error', error: friendly })}\n\n`);
      res.end();
    }
  }
});

// 聊天視窗的系所下拉選單（僅啟用中的系所）
router.get('/departments', (req, res) => {
  try {
    res.json(listDepartments({ activeOnly: true }).map((d) => ({ id: d.id, name: d.name })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/history', (req, res) => {
  try {
    const { sessionId } = req.query;
    if (!sessionId) {
      return res.status(400).json({ error: '請提供 sessionId' });
    }

    const messages = db
      .prepare(
        'SELECT id, role, content, sources, created_at FROM chat_history WHERE session_id = ? ORDER BY created_at ASC'
      )
      .all(sessionId);

    const parsed = messages.map((msg) => ({
      ...msg,
      sources: msg.sources ? JSON.parse(msg.sources) : null,
    }));

    res.json(parsed);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/session', (req, res) => {
  try {
    const { sessionId } = req.query;
    if (!sessionId) {
      return res.status(400).json({ error: '請提供 sessionId' });
    }

    db.prepare('DELETE FROM chat_history WHERE session_id = ?').run(sessionId);
    res.json({ message: '對話紀錄已清除' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
