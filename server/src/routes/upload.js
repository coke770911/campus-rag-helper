const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const db = require('../config/db');
const { extractText, titleFromFilename, SUPPORTED_EXTENSIONS } = require('../utils/fileParser');
const { buildChunks } = require('../services/textSplitter');
const { getBatchEmbeddings, getEmbeddingModelName } = require('../services/embedding');
const { isQuotaError } = require('../services/llm');
const { addDocuments, deleteDocumentsByDocumentId, refreshDocTags } = require('../services/vectorStore');
const { verifyToken } = require('./admin');
const { logEvent } = require('../services/systemLog');
const { parseExpiry } = require('../services/expiry');
const {
  AUDIENCE_LABELS,
  normalizeAudience,
  inferAudience,
  listDepartments,
  inferDepartments,
  normalizeDepartments,
} = require('../services/audience');

const router = express.Router();

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (_) {
    return value;
  }
}

// 表單沒帶標籤（或帶 auto）時依檔名自動判斷
function resolveTags(body, filename) {
  const rawAudience = parseMaybeJson(body?.audience);
  const rawDepartments = parseMaybeJson(body?.departments);
  const audience =
    rawAudience == null || rawAudience === '' || rawAudience === 'auto'
      ? inferAudience(filename)
      : normalizeAudience(rawAudience) || ['all'];
  const departments =
    rawDepartments == null || rawDepartments === '' || rawDepartments === 'auto'
      ? inferDepartments(filename)
      : normalizeDepartments(rawDepartments);
  return { audience, departments };
}

function tagsLabel({ audience, departments }) {
  const names = listDepartments();
  const a = (audience || ['all']).map((c) => AUDIENCE_LABELS[c] || c).join('、');
  const d = departments && departments.length
    ? departments.map((id) => names.find((n) => n.id === id)?.name || `#${id}`).join('、')
    : '全校';
  return `${a}／${d}`;
}

function parseDocRow(d) {
  const parse = (s) => {
    try {
      return s ? JSON.parse(s) : null;
    } catch (_) {
      return null;
    }
  };
  return { ...d, audience: parse(d.audience), departments: parse(d.departments) || [] };
}

function hashFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// 上傳失敗、已到期的文件不算重複，可直接重傳
function findDocs(where, value) {
  return db
    .prepare(`SELECT * FROM documents WHERE ${where} AND status NOT IN ('failed', 'expired') ORDER BY uploaded_at DESC`)
    .all(value);
}

function discardUpload(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (e) {
    console.error('暫存上傳檔刪除失敗:', e.message);
  }
}

// 刪除文件三清：向量（含 FTS）、實體檔案、DB 記錄
async function removeDocument(doc) {
  try {
    await deleteDocumentsByDocumentId(String(doc.id));
  } catch (vecError) {
    console.error('向量刪除失敗（繼續刪除文件記錄）:', vecError.message);
  }
  if (doc.file_path) {
    try {
      fs.unlinkSync(doc.file_path);
    } catch (e) {
      console.error('實體檔案刪除失敗:', e.message);
    }
  }
  db.prepare('DELETE FROM documents WHERE id = ?').run(doc.id);
}

function requireAuth(req, res, next) {
  const token = req.headers['x-admin-token'];
  const result = verifyToken(token);
  if (!result.valid) {
    return res.status(401).json({ error: '未授權，請重新登入' });
  }
  req.adminAccount = result.account;
  req.adminRole = result.role;
  next();
}

const storage = multer.diskStorage({
  destination: path.join(__dirname, '../../uploads'),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${uuidv4()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (SUPPORTED_EXTENSIONS.includes(ext)) {
      cb(null, true);
    } else if (['.doc', '.xls', '.ppt'].includes(ext)) {
      cb(new Error(`不支援舊版 Office 格式 ${ext}，請另存為 ${ext}x 後再上傳`));
    } else {
      cb(new Error(`不支援的檔案格式: ${ext}，支援：${SUPPORTED_EXTENSIONS.join(' ')}`));
    }
  },
});

router.post('/', requireAuth, (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: '檔案大小超過限制，最大支援 100MB' });
      }
      console.error('檔案上傳錯誤:', err.message);
      logEvent({
        level: 'warn',
        category: 'document',
        action: 'upload_rejected',
        account: req.adminAccount,
        message: `上傳被拒：${err.message}`.slice(0, 500),
      });
      return res.status(400).json({ error: err.message });
    }
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: '請上傳檔案' });
    }

    const filePath = req.file.path;
    const filename = req.body.originalName || req.file.originalname || req.file.filename;
    const fileHash = hashFile(filePath);
    const replace = req.body.replace === '1' || req.body.replace === 'true';
    const expiry = parseExpiry(req.body.expiresAt);
    if (expiry.error) {
      discardUpload(filePath);
      return res.status(400).json({ error: expiry.error });
    }

    // 重複判定：內容相同一律拒絕；同名不同內容需前端確認後帶 replace 才會取代舊版
    const sameContent = findDocs('file_hash = ?', fileHash)[0];
    const sameName = findDocs('filename = ?', filename);
    const rejectDuplicate = (status, error, doc, type) => {
      discardUpload(filePath);
      res.status(status).json({
        error,
        duplicate: { type, id: doc.id, filename: doc.filename, uploadedBy: doc.uploaded_by, uploadedAt: doc.uploaded_at },
      });
    };
    if (sameContent) {
      return rejectDuplicate(409, `內容與既有文件「${sameContent.filename}」完全相同，不需重複上傳`, sameContent, 'content');
    }
    if (sameName.length && !replace) {
      return rejectDuplicate(409, `已有同名文件「${filename}」`, sameName[0], 'filename');
    }
    const forbidden = sameName.find((d) => req.adminRole !== 'admin' && d.uploaded_by !== req.adminAccount);
    if (forbidden) {
      return rejectDuplicate(403, `同名文件由 ${forbidden.uploaded_by || '其他人'} 上傳，無權取代`, forbidden, 'filename');
    }

    const tags = resolveTags(req.body, filename);
    const insertDoc = db.prepare(
      'INSERT INTO documents (filename, file_path, status, uploaded_by, audience, departments, file_hash, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const result = insertDoc.run(
      filename,
      filePath,
      'processing',
      req.adminAccount || '',
      JSON.stringify(tags.audience),
      JSON.stringify(tags.departments),
      fileHash,
      expiry.value
    );
    const documentId = result.lastInsertRowid;

    try {
      const rawText = await extractText(filePath);

      const entryText = (t) => (typeof t === 'string' ? t : t?.text || '');
      const isEmpty =
        !rawText ||
        (Array.isArray(rawText)
          ? rawText.length === 0 || rawText.every((t) => !entryText(t).trim())
          : rawText.trim().length === 0);
      if (isEmpty) {
        db.prepare('UPDATE documents SET status = ? WHERE id = ?').run('failed', documentId);
        logEvent({
          level: 'warn',
          category: 'document',
          action: 'upload_failed',
          account: req.adminAccount,
          message: `上傳「${filename}」失敗：無法從檔案中提取文字（可能是掃描檔）`,
          detail: { documentId: Number(documentId) },
        });
        return res.status(400).json({ error: '無法從檔案中提取文字' });
      }

      const chunks = await buildChunks(rawText, String(documentId), filename);

      const texts = chunks.map((c) => c.text);
      const embeddings = await getBatchEmbeddings(texts, titleFromFilename(filename));

      const embeddingModel = getEmbeddingModelName();
      const metadatas = chunks.map((c) => ({
        documentId: String(documentId),
        chunkIndex: c.metadata.chunkIndex,
        filename,
        embeddingModel,
        ...(c.metadata.audience ? { audience: c.metadata.audience } : {}),
        ...(c.metadata.departments ? { departments: c.metadata.departments } : {}),
      }));

      await addDocuments(embeddings, texts, metadatas);

      db.prepare('UPDATE documents SET chunk_count = ?, status = ? WHERE id = ?')
        .run(chunks.length, 'ready', documentId);

      // 新版處理成功後才刪舊版，失敗時舊版仍可用；同名的已到期記錄也一併移除
      const expiredSameName = db
        .prepare("SELECT * FROM documents WHERE filename = ? AND status = 'expired'")
        .all(filename);
      for (const old of [...sameName, ...expiredSameName]) {
        await removeDocument(old);
      }
      logEvent({
        category: 'document',
        action: sameName.length ? 'replace' : 'upload',
        account: req.adminAccount,
        message:
          `${sameName.length ? '取代' : '上傳'}「${filename}」，${chunks.length} 段，適用：${tagsLabel(tags)}` +
          (expiry.value ? `，到期日：${expiry.value}` : ''),
        detail: {
          documentId: Number(documentId),
          ...tags,
          expiresAt: expiry.value,
          ...(sameName.length ? { replacedIds: sameName.map((d) => d.id) } : {}),
        },
      });

      res.json({
        message: '文件上傳並處理成功',
        documentId: Number(documentId),
        filename,
        chunkCount: chunks.length,
        audience: tags.audience,
        departments: tags.departments,
        expiresAt: expiry.value,
        replaced: sameName.length,
      });
    } catch (error) {
      db.prepare('UPDATE documents SET status = ? WHERE id = ?').run('failed', documentId);
      logEvent({
        level: 'error',
        category: 'document',
        action: 'upload_failed',
        account: req.adminAccount,
        message: `上傳「${filename}」失敗：${error.message}`.slice(0, 500),
        detail: { documentId: Number(documentId) },
      });
      if (isQuotaError(error)) {
        return res.status(429).json({ error: '文件處理失敗: AI 服務今日用量已達上限，請稍後再試' });
      }
      throw error;
    }
  } catch (error) {
    console.error('文件上傳處理失敗:', error);
    res.status(500).json({ error: `文件處理失敗: ${error.message}` });
  }
});

router.get('/documents', requireAuth, (req, res) => {
  try {
    const { search } = req.query;
    const isAdmin = req.adminRole === 'admin';
    let docs;

    if (search && search.trim()) {
      if (isAdmin) {
        docs = db.prepare('SELECT * FROM documents WHERE filename LIKE ? ORDER BY uploaded_at DESC')
          .all(`%${search.trim()}%`);
      } else {
        docs = db.prepare('SELECT * FROM documents WHERE filename LIKE ? AND uploaded_by = ? ORDER BY uploaded_at DESC')
          .all(`%${search.trim()}%`, req.adminAccount);
      }
    } else {
      if (isAdmin) {
        docs = db.prepare('SELECT * FROM documents ORDER BY uploaded_at DESC').all();
      } else {
        docs = db.prepare('SELECT * FROM documents WHERE uploaded_by = ? ORDER BY uploaded_at DESC')
          .all(req.adminAccount);
      }
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(docs.map(parseDocRow));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 上傳前預覽：依檔名推測的適用對象與系所，供前端預先勾選
router.get('/suggest-tags', requireAuth, (req, res) => {
  const filename = String(req.query.filename || '');
  res.json({ audience: inferAudience(filename), departments: inferDepartments(filename) });
});

router.get('/departments', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(listDepartments());
});

// 修改文件適用對象／系所／到期日：只更新 documents 表，不需重建向量（沒帶 expiresAt 欄位就不變）
router.put('/documents/:id/tags', requireAuth, (req, res) => {
  try {
    const { id } = req.params;
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
    if (!doc) {
      return res.status(404).json({ error: '文件不存在' });
    }
    if (req.adminRole !== 'admin' && doc.uploaded_by !== req.adminAccount) {
      return res.status(403).json({ error: '無權修改此文件' });
    }
    if (doc.status === 'expired') {
      return res.status(400).json({ error: '文件已到期、檢索索引已移除，請重新上傳' });
    }
    const audience = normalizeAudience(req.body?.audience);
    if (!audience) {
      return res.status(400).json({ error: '請至少選擇一個適用對象' });
    }
    const departments = normalizeDepartments(req.body?.departments);
    let expiresAt = doc.expires_at;
    if (req.body && 'expiresAt' in req.body) {
      const expiry = parseExpiry(req.body.expiresAt);
      if (expiry.error) return res.status(400).json({ error: expiry.error });
      expiresAt = expiry.value;
    }
    db.prepare('UPDATE documents SET audience = ?, departments = ?, expires_at = ? WHERE id = ?')
      .run(JSON.stringify(audience), JSON.stringify(departments), expiresAt, id);
    refreshDocTags(String(id));
    logEvent({
      category: 'document',
      action: 'tags_update',
      account: req.adminAccount,
      message:
        `修改「${doc.filename}」適用範圍：${tagsLabel({ audience, departments })}` +
        (expiresAt !== doc.expires_at ? `，到期日：${expiresAt || '不限'}` : ''),
      detail: { documentId: Number(id), audience, departments, expiresAt },
    });
    res.json(parseDocRow(db.prepare('SELECT * FROM documents WHERE id = ?').get(id)));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/documents/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
    if (!doc) {
      return res.status(404).json({ error: '文件不存在' });
    }

    if (req.adminRole !== 'admin' && doc.uploaded_by !== req.adminAccount) {
      return res.status(403).json({ error: '無權刪除此文件' });
    }

    await removeDocument(doc);
    logEvent({
      category: 'document',
      action: 'delete',
      account: req.adminAccount,
      message: `刪除「${doc.filename}」`,
      detail: { documentId: Number(id), uploadedBy: doc.uploaded_by },
    });

    res.json({ message: '文件已刪除' });
  } catch (error) {
    console.error('刪除文件失敗:', error);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
