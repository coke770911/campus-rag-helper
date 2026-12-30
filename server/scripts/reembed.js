// 全量重建向量：重新解析 uploads 中的原始檔、切片並以目前 EMBEDDING_MODEL 產生向量
// 用法（於 server/ 目錄）：
//   node scripts/reembed.js            只重建模型不一致或未記錄模型的文件
//   node scripts/reembed.js --all      全部重建
//   node scripts/reembed.js --dry-run  只列出需重建的文件
// 完成後需重啟服務（PM2: pm2 restart webrag），讓記憶體索引載入新向量

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const fs = require('fs');
const db = require('../src/config/db');
const { extractText, titleFromFilename } = require('../src/utils/fileParser');
const { buildChunks } = require('../src/services/textSplitter');
const {
  initEmbedding,
  getBatchEmbeddings,
  getEmbeddingModelName,
  isQuotaError,
} = require('../src/services/embedding');
const { replaceDocuments } = require('../src/services/vectorStore');

const args = new Set(process.argv.slice(2));
const rebuildAll = args.has('--all');
const dryRun = args.has('--dry-run');

function resolveFilePath(filePath) {
  if (filePath && fs.existsSync(filePath)) return filePath;
  // 正式與開發環境的絕對路徑不同時，改到本機 uploads 目錄找同名檔
  const local = path.join(__dirname, '../uploads', path.basename(filePath || ''));
  return fs.existsSync(local) ? local : null;
}

function findStaleDocumentIds(model) {
  const rows = db
    .prepare(
      `SELECT DISTINCT json_extract(metadata, '$.documentId') AS docId
       FROM vector_store
       WHERE json_extract(metadata, '$.embeddingModel') IS NULL
          OR json_extract(metadata, '$.embeddingModel') != ?`
    )
    .all(model);
  return new Set(rows.map((r) => String(r.docId)));
}

async function main() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    console.error('請在 .env 檔案中設定 GEMINI_API_KEY');
    process.exit(1);
  }
  initEmbedding(apiKey);
  const model = getEmbeddingModelName();

  const docs = db.prepare("SELECT * FROM documents WHERE status = 'ready' ORDER BY id").all();
  const stale = rebuildAll ? null : findStaleDocumentIds(model);
  const targets = docs.filter((d) => rebuildAll || stale.has(String(d.id)));

  console.log(`目前模型: ${model}，文件共 ${docs.length} 份，需重建 ${targets.length} 份`);
  if (dryRun) {
    for (const d of targets) console.log(`  [${d.id}] ${d.filename}`);
    return;
  }

  let ok = 0;
  const failed = [];
  for (const [i, doc] of targets.entries()) {
    const label = `(${i + 1}/${targets.length}) [${doc.id}] ${doc.filename}`;
    const filePath = resolveFilePath(doc.file_path);
    if (!filePath) {
      console.warn(`${label} 找不到原始檔，略過`);
      failed.push(doc);
      continue;
    }

    try {
      const rawText = await extractText(filePath);
      const chunks = await buildChunks(rawText, String(doc.id), doc.filename);
      const texts = chunks.map((c) => c.text);
      const embeddings = await getBatchEmbeddings(texts, titleFromFilename(doc.filename));
      const metadatas = chunks.map((c) => ({
        documentId: String(doc.id),
        chunkIndex: c.metadata.chunkIndex,
        filename: doc.filename,
        embeddingModel: model,
        ...(c.metadata.audience ? { audience: c.metadata.audience } : {}),
        ...(c.metadata.departments ? { departments: c.metadata.departments } : {}),
      }));

      await replaceDocuments(doc.id, embeddings, texts, metadatas);
      db.prepare('UPDATE documents SET chunk_count = ? WHERE id = ?').run(chunks.length, doc.id);
      ok++;
      console.log(`${label} 完成，${chunks.length} 段`);
    } catch (error) {
      if (isQuotaError(error)) {
        console.error(`${label} Embedding 配額用盡，中止。稍後重跑即可從未完成的文件繼續`);
        break;
      }
      console.error(`${label} 失敗: ${error.message}`);
      failed.push(doc);
    }
  }

  console.log(`重建完成：成功 ${ok} 份，失敗 ${failed.length} 份`);
  if (ok > 0) console.log('請重啟服務以載入新向量');
}

main().catch((err) => {
  console.error('重建失敗:', err);
  process.exit(1);
});
