const fs = require('fs');
const path = require('path');
const { PDFParse } = require('pdf-parse');
const mammoth = require('mammoth');
const { decodeBuffer } = require('./textDecode');
const { normalizeAudience, normalizeDepartments } = require('../services/audience');
const { extractXlsx, extractCsv, extractOds } = require('./sheetParser');
const {
  extractPptx,
  extractOdt,
  extractOdp,
  extractHtml,
  extractEpub,
  extractRtf,
} = require('./docParser');

// 回傳字串（一般文件，交給切片器）或條目陣列（JSONL 行、表格列組、投影片、章節）；
// 條目可為字串，或 { text, audience, departments }（JSON / JSONL 單筆自帶適用對象）
const EXTRACTORS = {
  '.pdf': extractPdf,
  '.docx': extractDocx,
  '.odt': extractOdt,
  '.rtf': extractRtf,
  '.txt': extractTxt,
  '.md': extractTxt,
  '.html': extractHtml,
  '.htm': extractHtml,
  '.epub': extractEpub,
  '.xlsx': extractXlsx,
  '.csv': extractCsv,
  '.ods': extractOds,
  '.pptx': extractPptx,
  '.odp': extractOdp,
  '.json': extractJson,
  '.jsonl': extractJsonl,
};

const SUPPORTED_EXTENSIONS = Object.keys(EXTRACTORS);

async function extractText(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const extractor = EXTRACTORS[ext];
  if (!extractor) {
    throw new Error(`不支援的檔案格式: ${ext}`);
  }
  return extractor(filePath);
}

async function extractPdf(filePath) {
  const buffer = fs.readFileSync(filePath);
  const parser = new PDFParse({ data: buffer });
  const result = await parser.getText();
  await parser.destroy();
  return cleanPdfText(result.text);
}

const CJK = '\\u3400-\\u9fff\\uf900-\\ufaff';
// 行尾為中文字或句中標點、下一行開頭為中文字時，視為排版斷行並接回；
// 下一行以「第」「一、」「（一）」等條次編號開頭時保留換行
const NUM = '一二三四五六七八九十百\\d';
const PDF_LINE_JOIN = new RegExp(
  `([${CJK}，、「」（）()])[ \\t]*\\n[ \\t]*` +
    `(?!第\\s*[${NUM}]+\\s*[條章節款項]|[${NUM}]+\\s*[、.．]|[（(][${NUM}]+[）)])` +
    `(?=[${CJK}「（(])`,
  'g'
);

function cleanPdfText(text) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]*\t[ \t]*/g, ' ')
    .replace(/^[ \t]*(-- \d+ of \d+ --|\d{1,3})[ \t]*$/gm, '')
    .replace(PDF_LINE_JOIN, '$1')
    .replace(/\n{3,}/g, '\n\n');
}

async function extractDocx(filePath) {
  const buffer = fs.readFileSync(filePath);
  const result = await mammoth.extractRawText({ buffer });
  return result.value;
}

function extractTxt(filePath) {
  return decodeBuffer(fs.readFileSync(filePath));
}

// JSON / JSONL 單筆可帶的標籤欄位：不併入內文，改存成段落標籤
const AUDIENCE_KEYS = ['對象', '適用對象', '身分', 'audience'];
const DEPARTMENT_KEYS = ['系所', '科系', '適用系所', 'department', 'departments'];

function pickField(obj, keys) {
  const key = Object.keys(obj).find((k) => keys.includes(k.trim().toLowerCase()));
  if (!key) return undefined;
  const value = obj[key];
  delete obj[key];
  return value;
}

// 物件條目轉成 { text, audience, departments }；沒有標籤欄位時回傳純字串
function toEntry(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return collectStrings(item).join('\n');
  }
  const copy = { ...item };
  const audience = normalizeAudience(pickField(copy, AUDIENCE_KEYS));
  const departments = normalizeDepartments(pickField(copy, DEPARTMENT_KEYS));
  const text = collectStrings(copy).join('\n');
  if (!text) return '';
  if (!audience && departments.length === 0) return text;
  return { text, ...(audience ? { audience } : {}), ...(departments.length ? { departments } : {}) };
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') {
    if (value.trim()) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) collectStrings(value[key], out);
  }
  return out;
}

// JSON 陣列：每個元素一個條目；JSON 物件：整份當一個條目（過長會再切片）
function extractJson(filePath) {
  let parsed;
  try {
    parsed = JSON.parse(decodeBuffer(fs.readFileSync(filePath)));
  } catch (e) {
    throw new Error(`JSON 解析失敗: ${e.message}`);
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const entries = items.map(toEntry).filter(Boolean);
  if (entries.length === 0) {
    throw new Error('JSON 檔案中沒有可用的文字內容');
  }
  return entries;
}

function extractJsonl(filePath) {
  const raw = decodeBuffer(fs.readFileSync(filePath));
  const entries = [];
  let skipped = 0;

  raw.split(/\r?\n/).forEach((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (e) {
      skipped++;
      console.warn(`JSONL 第 ${idx + 1} 行解析失敗，已跳過: ${e.message}`);
      return;
    }
    const entry = toEntry(parsed);
    if (!entry) {
      skipped++;
      return;
    }
    entries.push(entry);
  });

  if (entries.length === 0) {
    throw new Error('JSONL 檔案中沒有可用的條目');
  }
  if (skipped > 0) {
    console.warn(`JSONL 解析完成，共 ${entries.length} 筆有效條目，跳過 ${skipped} 行`);
  }
  return entries;
}

// 檔名去副檔名後作為 Embedding 的文件標題
function titleFromFilename(filename) {
  return path.basename(filename || '', path.extname(filename || '')).trim();
}

module.exports = { extractText, titleFromFilename, SUPPORTED_EXTENSIONS };
