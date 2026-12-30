require('dotenv').config({ path: require('path').join(__dirname, '../.env') });

process.on('uncaughtException', (err) => {
  console.error('未捕獲異常:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('未處理 Promise 拒絕:', reason);
});

const express = require('express');
const cors = require('cors');
const path = require('path');
const errorHandler = require('./middleware/errorHandler');
const chatRoutes = require('./routes/chat');
const uploadRoutes = require('./routes/upload');
const adminRoutes = require('./routes/admin');
const { initEmbedding, getEmbeddingModelName } = require('./services/embedding');
const { warnIfModelMismatch } = require('./services/vectorStore');
const { initLLM } = require('./services/llm');
const db = require('./config/db');
const { SITE } = require('./config/site');
const { startChatCleanup } = require('./services/cleanup');
const { logEvent } = require('./services/systemLog');
// 向量資料庫使用 SQLite + 記憶體索引（無需額外服務）

const app = express();
const PORT = process.env.PORT || 3000;

// 服務在反向代理後面時，只信任本機代理送來的 X-Forwarded-For，req.ip 才是使用者的真實 IP（登入次數限制依此計算）
// 預設 loopback：直接連 8020 的人偽造 X-Forwarded-For 不會被採信
const TRUST_PROXY = (process.env.TRUST_PROXY || 'loopback').trim();
app.set('trust proxy', /^\d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY) : TRUST_PROXY === 'false' ? false : TRUST_PROXY);

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(express.static(path.join(__dirname, '../../frontend')));

app.use('/api/chat', chatRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/admin', adminRoutes);

app.get('/', (req, res) => {
  res.redirect('/chat-widget.html');
});

// 網站與機構名稱（聊天視窗、後台畫面共用）
app.get('/api/site', (req, res) => {
  res.json(SITE);
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.use(errorHandler);

async function startServer() {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === 'your_gemini_api_key_here') {
      console.error('請在 .env 檔案中設定 GEMINI_API_KEY（用於 Embedding 與主力 LLM）');
      process.exit(1);
    }

    initEmbedding(apiKey);
    warnIfModelMismatch(getEmbeddingModelName());
    initLLM(apiKey);
    console.log('Embedding 與 LLM 初始化完成');

    startChatCleanup();

    if (!db.prepare('SELECT 1 FROM users WHERE password_hash IS NOT NULL').get()) {
      console.warn('尚未建立後台帳號，請執行：npm run user -- <帳號> --admin');
    }

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`伺服器已啟動: http://localhost:${PORT}`);
      logEvent({
        category: 'system',
        action: 'server_start',
        message: `服務啟動（port ${PORT}）`,
      });
      console.log(`API 文檔:`);
      console.log(`  GET  /api/health          - 健康檢查`);
      console.log(`  POST /api/upload           - 上傳文件`);
      console.log(`  GET  /api/upload/documents  - 文件列表`);
      console.log(`  POST /api/chat             - 發送訊息`);
      console.log(`  GET  /api/chat/history      - 對話紀錄`);
    });
  } catch (error) {
    console.error('伺服器啟動失敗:', error);
    process.exit(1);
  }
}

startServer();
