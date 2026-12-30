const { GoogleGenerativeAI } = require('@google/generative-ai');
const { recordUsage, EMBEDDING_PROVIDER } = require('./usage');

let genAI = null;
let embeddingModel = null;
let modelName = '';

const BATCH_SIZE = 100;

function isQuotaError(err) {
  const msg = err?.message || '';
  const status = err?.status || err?.code;
  return (
    status === 429 ||
    msg.includes('429') ||
    msg.includes('quota') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('rate_limit') ||
    msg.includes('insufficient_quota')
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function initEmbedding(apiKey) {
  modelName = process.env.EMBEDDING_MODEL || 'gemini-embedding-2';
  genAI = new GoogleGenerativeAI(apiKey);
  embeddingModel = genAI.getGenerativeModel({ model: modelName });
  console.log(`Embedding 模型: ${modelName}`);
}

function getEmbeddingModelName() {
  return modelName;
}

// gemini-embedding-2 系列忽略 taskType，需把任務說明寫成文字前綴；
// gemini-embedding-001 等舊模型則走 taskType + title 參數
function usesTextPrefix() {
  return modelName.startsWith('gemini-embedding-2');
}

function buildQueryRequest(text) {
  if (usesTextPrefix()) {
    return { content: { role: 'user', parts: [{ text: `task: search result | query: ${text}` }] } };
  }
  return { content: { role: 'user', parts: [{ text }] }, taskType: 'RETRIEVAL_QUERY' };
}

function buildDocumentRequest(text, title) {
  if (usesTextPrefix()) {
    return {
      content: { role: 'user', parts: [{ text: `title: ${title || 'none'} | text: ${text}` }] },
    };
  }
  const req = { content: { role: 'user', parts: [{ text }] }, taskType: 'RETRIEVAL_DOCUMENT' };
  if (title) req.title = title;
  return req;
}

function ensureInit() {
  if (!embeddingModel) {
    throw new Error('Embedding 模型尚未初始化，請先呼叫 initEmbedding()');
  }
}

async function withRetry(fn, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (isQuotaError(error) && attempt < retries) {
        const delay = 500 * Math.pow(2, attempt);
        console.warn(`Embedding 429，${delay}ms 後重試 (${attempt + 1}/${retries})`);
        await sleep(delay);
        continue;
      }
      throw error;
    }
  }
}

// 回應的 usageMetadata.promptTokenCount 即計費 token（批次為全部段落加總）；Embedding 沒有輸出 token
function trackUsage(purpose, result) {
  const tokens = result?.usageMetadata?.promptTokenCount;
  if (!tokens) return;
  recordUsage(EMBEDDING_PROVIDER, modelName, purpose, { prompt_tokens: tokens, total_tokens: tokens });
}

async function embedOne(request, purpose) {
  const result = await withRetry(() => embeddingModel.embedContent(request));
  trackUsage(purpose, result);
  return result.embedding.values;
}

// 檢索查詢用
async function getEmbedding(text) {
  ensureInit();
  return embedOne(buildQueryRequest(text), 'query');
}

// 文件段落用（title 通常為檔名）；批次呼叫失敗（非配額）時退回逐筆
async function getBatchEmbeddings(texts, title = '') {
  ensureInit();

  const requests = texts.map((t) => buildDocumentRequest(t, title));
  const embeddings = [];
  for (let i = 0; i < requests.length; i += BATCH_SIZE) {
    const slice = requests.slice(i, i + BATCH_SIZE);
    try {
      const result = await withRetry(() => embeddingModel.batchEmbedContents({ requests: slice }));
      trackUsage('document', result);
      embeddings.push(...result.embeddings.map((e) => e.values));
    } catch (error) {
      if (isQuotaError(error)) throw error;
      console.warn(`批次 Embedding 失敗，改逐筆處理: ${error.message}`);
      for (const req of slice) {
        embeddings.push(await embedOne(req, 'document'));
      }
    }
  }
  return embeddings;
}

module.exports = {
  initEmbedding,
  getEmbedding,
  getBatchEmbeddings,
  getEmbeddingModelName,
  isQuotaError,
};
