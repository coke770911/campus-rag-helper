const db = require('../config/db');
const { isExpired } = require('./expiry');

db.exec(`
  CREATE TABLE IF NOT EXISTS vector_store (
    id TEXT PRIMARY KEY,
    embedding BLOB NOT NULL,
    document TEXT NOT NULL,
    metadata TEXT NOT NULL
  )
`);

// 關鍵字索引（trigram 可處理沒有空白分詞的中文），與 vector_store 同步
db.exec(`
  CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(chunk_id UNINDEXED, text, tokenize='trigram')
`);

const vectorIndex = [];
const itemById = new Map();
// documentId → { audience, departments, expiresAt }，來自 documents 表，改標籤時不需重建向量
const docTags = new Map();

function toIndexItem(id, embedding, document, metadata) {
  const vec = Float32Array.from(embedding);
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  return { id, embedding: vec, norm: Math.sqrt(norm), document, metadata };
}

function parseJsonArray(s) {
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : null;
  } catch (_) {
    return null;
  }
}

function refreshDocTags(documentId) {
  const rows = documentId == null
    ? db.prepare('SELECT id, audience, departments, expires_at FROM documents').all()
    : db.prepare('SELECT id, audience, departments, expires_at FROM documents WHERE id = ?').all(documentId);
  if (documentId == null) docTags.clear();
  for (const r of rows) {
    docTags.set(String(r.id), {
      audience: parseJsonArray(r.audience),
      departments: parseJsonArray(r.departments) || [],
      expiresAt: r.expires_at || null,
    });
  }
}

function rebuildFtsIfNeeded() {
  const fts = db.prepare('SELECT COUNT(*) AS n FROM chunk_fts').get().n;
  if (fts === vectorIndex.length) return;
  const insert = db.prepare('INSERT INTO chunk_fts (chunk_id, text) VALUES (?, ?)');
  db.transaction(() => {
    db.exec('DELETE FROM chunk_fts');
    for (const item of vectorIndex) insert.run(item.id, item.document);
  })();
  console.log(`關鍵字索引已重建: ${vectorIndex.length} 筆`);
}

function loadIndex() {
  vectorIndex.length = 0;
  itemById.clear();
  const rows = db.prepare('SELECT id, embedding, document, metadata FROM vector_store').all();
  const models = {};
  for (const row of rows) {
    const metadata = JSON.parse(row.metadata);
    const item = toIndexItem(row.id, JSON.parse(row.embedding), row.document, metadata);
    vectorIndex.push(item);
    itemById.set(item.id, item);
    const key = metadata.embeddingModel || '(未記錄)';
    models[key] = (models[key] || 0) + 1;
  }
  console.log(`向量索引已載入: ${vectorIndex.length} 筆`, models);
  refreshDocTags();
  rebuildFtsIfNeeded();
}

function warnIfModelMismatch(currentModel) {
  const stale = vectorIndex.filter((item) => item.metadata.embeddingModel !== currentModel).length;
  if (stale > 0) {
    console.warn(
      `有 ${stale} 筆向量不是由目前的 Embedding 模型 (${currentModel}) 產生，` +
        '請執行 node scripts/reembed.js 重建'
    );
  }
}

function buildRows(embeddings, texts, metadatas) {
  return embeddings.map((embedding, i) => ({
    id: `vec_${metadatas[i].documentId}_chunk_${metadatas[i].chunkIndex}`,
    embedding,
    document: texts[i],
    metadata: metadatas[i],
  }));
}

const insertStmt = db.prepare(
  'INSERT OR REPLACE INTO vector_store (id, embedding, document, metadata) VALUES (?, ?, ?, ?)'
);
const insertFtsStmt = db.prepare('INSERT INTO chunk_fts (chunk_id, text) VALUES (?, ?)');
const deleteFtsByIdStmt = db.prepare('DELETE FROM chunk_fts WHERE chunk_id = ?');
const deleteFtsByDocStmt = db.prepare(
  "DELETE FROM chunk_fts WHERE chunk_id IN (SELECT id FROM vector_store WHERE json_extract(metadata, '$.documentId') = ?)"
);
const deleteByDocStmt = db.prepare(
  "DELETE FROM vector_store WHERE json_extract(metadata, '$.documentId') = ?"
);

function insertRows(rows) {
  for (const r of rows) {
    insertStmt.run(r.id, JSON.stringify(r.embedding), r.document, JSON.stringify(r.metadata));
    deleteFtsByIdStmt.run(r.id);
    insertFtsStmt.run(r.id, r.document);
  }
}

function removeFromIndex(documentId) {
  for (let i = vectorIndex.length - 1; i >= 0; i--) {
    if (vectorIndex[i].metadata.documentId === documentId) {
      itemById.delete(vectorIndex[i].id);
      vectorIndex.splice(i, 1);
    }
  }
}

function addToIndex(rows) {
  for (const r of rows) {
    const item = toIndexItem(r.id, r.embedding, r.document, r.metadata);
    vectorIndex.push(item);
    itemById.set(item.id, item);
  }
}

async function addDocuments(embeddings, texts, metadatas) {
  const rows = buildRows(embeddings, texts, metadatas);
  db.transaction(() => insertRows(rows))();
  addToIndex(rows);
  if (rows.length) refreshDocTags(rows[0].metadata.documentId);
  return rows.map((r) => r.id);
}

// 重建用：同一交易內刪舊向量再寫新向量，失敗時保留原資料
async function replaceDocuments(documentId, embeddings, texts, metadatas) {
  const docId = String(documentId);
  const rows = buildRows(embeddings, texts, metadatas);
  db.transaction(() => {
    deleteFtsByDocStmt.run(docId);
    deleteByDocStmt.run(docId);
    insertRows(rows);
  })();
  removeFromIndex(docId);
  addToIndex(rows);
  refreshDocTags(docId);
  return rows.map((r) => r.id);
}

// ---------- 身分篩選 ----------

// 段落的有效標籤：JSONL 單筆自帶的對象/系所優先，其次是文件標籤；未標記視為全校通用
function tagsOf(item) {
  const doc = docTags.get(item.metadata.documentId) || {};
  const audience = item.metadata.audience || doc.audience || ['all'];
  const departments = item.metadata.departments || doc.departments || [];
  return { audience, departments };
}

// profile: { role: student|teacher|staff|other, departmentId } 或 null（不篩選）
function eligibility(item, profile) {
  const tags = tagsOf(item);
  // 到期清除排程每小時才跑一次，過了到期日就先在檢索時排除
  if (isExpired(docTags.get(item.metadata.documentId)?.expiresAt)) return { ok: false, tags };
  if (!profile) return { ok: true, tags };
  const { role, departmentId } = profile;
  if (role !== 'other' && !tags.audience.includes('all') && !tags.audience.includes(role)) {
    return { ok: false, tags };
  }
  if (tags.departments.length === 0) return { ok: true, tags };
  if (role === 'student' && departmentId) {
    const match = tags.departments.includes(departmentId);
    return { ok: match, deptMatch: match, tags };
  }
  // 未指定系所時不排除各系文件，交給 LLM 註明適用系所
  return { ok: true, deptSpecific: true, tags };
}

// ---------- 檢索 ----------

function cosineTop(queryEmbedding, candidates, limit) {
  const dim = queryEmbedding.length;
  let qNorm = 0;
  for (let i = 0; i < dim; i++) qNorm += queryEmbedding[i] * queryEmbedding[i];
  qNorm = Math.sqrt(qNorm);
  const scored = [];
  for (const c of candidates) {
    // 不同模型產生的向量維度不同，無法比較
    if (c.item.embedding.length !== dim) continue;
    let dot = 0;
    for (let i = 0; i < dim; i++) dot += queryEmbedding[i] * c.item.embedding[i];
    scored.push({ ...c, similarity: dot / (qNorm * c.item.norm) });
  }
  return scored.sort((a, b) => b.similarity - a.similarity).slice(0, limit);
}

// 中文沒有空白分詞，把查詢切成重疊的三字片段（trigram）做 OR 查詢，bm25 會讓罕見片段（專有名詞、條號）權重較高
function buildFtsQuery(text) {
  const runs = String(text || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const grams = new Set();
  for (const run of runs) {
    const chars = [...run];
    for (let i = 0; i + 3 <= chars.length; i++) grams.add(chars.slice(i, i + 3).join(''));
  }
  return [...grams].slice(0, 80).map((g) => `"${g}"`).join(' OR ');
}

const ftsSearchStmt = db.prepare(
  'SELECT chunk_id FROM chunk_fts WHERE chunk_fts MATCH ? ORDER BY bm25(chunk_fts) LIMIT 200'
);

function keywordTop(queryText, profile, limit) {
  const q = buildFtsQuery(queryText);
  if (!q) return [];
  let rows;
  try {
    rows = ftsSearchStmt.all(q);
  } catch (err) {
    console.warn('關鍵字檢索失敗:', err.message);
    return [];
  }
  const out = [];
  for (const { chunk_id: id } of rows) {
    const item = itemById.get(id);
    if (!item) continue;
    const e = eligibility(item, profile);
    if (!e.ok) continue;
    out.push({ item, ...e });
    if (out.length >= limit) break;
  }
  return out;
}

const RRF_K = 60;
const CANDIDATES = 30;
const DEPT_BOOST = 0.5 / (RRF_K + 1); // 本系文件約提前數個名次

// 向量 + 關鍵字混合檢索（Reciprocal Rank Fusion），先依使用者身分/系所過濾
async function hybridSearch({ queryText, queryEmbedding, profile = null, topK = 5 }) {
  const candidates = [];
  for (const item of vectorIndex) {
    const e = eligibility(item, profile);
    if (e.ok) candidates.push({ item, ...e });
  }

  const vec = cosineTop(queryEmbedding, candidates, CANDIDATES);
  const kw = keywordTop(queryText, profile, CANDIDATES);

  const fused = new Map();
  const add = (list, key) => {
    list.forEach((c, rank) => {
      const entry = fused.get(c.item.id) || { ...c, score: c.deptMatch ? DEPT_BOOST : 0 };
      entry.score += 1 / (RRF_K + rank + 1);
      entry[key] = rank + 1;
      if (c.similarity !== undefined) entry.similarity = c.similarity;
      fused.set(c.item.id, entry);
    });
  };
  add(vec, 'vectorRank');
  add(kw, 'keywordRank');

  // 已存在的重複文件會產生完全相同的段落，只保留排名最高的一份，避免佔掉 topK 名額
  const seenText = new Set();
  return [...fused.values()]
    .sort((a, b) => b.score - a.score)
    .filter((c) => !seenText.has(c.item.document) && seenText.add(c.item.document))
    .slice(0, topK)
    .map((c) => ({
      text: c.item.document,
      metadata: c.item.metadata,
      similarity: c.similarity ?? null,
      vectorRank: c.vectorRank ?? null,
      keywordRank: c.keywordRank ?? null,
      tags: c.tags,
      deptSpecific: !!c.deptSpecific,
    }));
}

async function deleteDocumentsByDocumentId(documentId) {
  const docId = String(documentId);
  try {
    db.transaction(() => {
      deleteFtsByDocStmt.run(docId);
      deleteByDocStmt.run(docId);
    })();
  } catch (err) {
    console.error(`向量刪除失敗 (documentId=${docId}):`, err.message);
    // fallback: 遍歷並手動刪除
    const allRows = db.prepare('SELECT id, metadata FROM vector_store').all();
    for (const row of allRows) {
      try {
        const meta = JSON.parse(row.metadata);
        if (meta.documentId === docId) {
          deleteFtsByIdStmt.run(row.id);
          db.prepare('DELETE FROM vector_store WHERE id = ?').run(row.id);
        }
      } catch (_) { /* skip corrupted entries */ }
    }
  }
  removeFromIndex(docId);
  docTags.delete(docId);
}

async function getDocumentCount() {
  const row = db.prepare('SELECT COUNT(*) as count FROM vector_store').get();
  return row.count;
}

loadIndex();

module.exports = {
  addDocuments,
  replaceDocuments,
  hybridSearch,
  refreshDocTags,
  deleteDocumentsByDocumentId,
  getDocumentCount,
  warnIfModelMismatch,
};
