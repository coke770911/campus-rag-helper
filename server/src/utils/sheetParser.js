const fs = require('fs');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const { parse: parseCsv } = require('csv-parse/sync');
const { decodeBuffer, decodeXmlEntities } = require('./textDecode');

// 表格類（XLSX / CSV / ODS）統一轉成「表頭：值」的文字列，再依字數打包成多個條目，
// 每個條目都帶工作表名稱與完整欄位名，切片後仍看得出每個值屬於哪一欄
const ENTRY_LIMIT = 700;

function cleanCell(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function rowsToEntries(sheetName, rows) {
  const cleaned = rows
    .map((r) => r.map(cleanCell))
    .map((r) => {
      let end = r.length;
      while (end > 0 && !r[end - 1]) end--;
      return r.slice(0, end);
    })
    .filter((r) => r.some(Boolean));
  if (cleaned.length === 0) return [];

  // 第一列有兩欄以上非空值時視為表頭
  const header = cleaned[0].filter(Boolean).length >= 2 ? cleaned[0] : null;
  const dataRows = header ? cleaned.slice(1) : cleaned;
  const prefix = sheetName ? `【工作表：${sheetName}】\n` : '';

  const lines = dataRows.map((row) => {
    if (!header) return row.filter(Boolean).join(' | ');
    return row
      .map((v, i) => (v ? `${header[i] || `欄${i + 1}`}：${v}` : ''))
      .filter(Boolean)
      .join('；');
  });
  if (header && lines.length === 0) lines.push(header.filter(Boolean).join(' | '));

  const entries = [];
  let current = '';
  for (const line of lines) {
    if (current && current.length + line.length + 1 > ENTRY_LIMIT) {
      entries.push(prefix + current);
      current = '';
    }
    current += (current ? '\n' : '') + line;
  }
  if (current) entries.push(prefix + current);
  return entries;
}

function formatDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hasTime = d.getUTCHours() || d.getUTCMinutes();
  return hasTime ? `${date} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : date;
}

function excelCellText(cell) {
  // 合併儲存格只在左上角保留值，避免同一段文字重複出現在每一欄
  if (cell.isMerged && cell.master !== cell) return '';
  const v = cell.value;
  if (v instanceof Date) return formatDate(v);
  if (v && typeof v === 'object' && v.result instanceof Date) return formatDate(v.result);
  return cell.text;
}

async function extractXlsx(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const entries = [];
  workbook.eachSheet((sheet) => {
    if (sheet.state && sheet.state !== 'visible') return;
    const rows = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const cells = [];
      for (let c = 1; c <= sheet.columnCount; c++) cells.push(excelCellText(row.getCell(c)));
      rows.push(cells);
    });
    entries.push(...rowsToEntries(sheet.name, rows));
  });
  return entries;
}

function extractCsv(filePath) {
  const text = decodeBuffer(fs.readFileSync(filePath));
  const rows = parseCsv(text, { relax_column_count: true, relax_quotes: true, skip_empty_lines: true });
  return rowsToEntries('', rows);
}

function odfCellText(cellXml) {
  const paragraphs = [];
  const re = /<text:(?:p|h)\b[^>]*>([\s\S]*?)<\/text:(?:p|h)>/g;
  let m;
  while ((m = re.exec(cellXml))) {
    paragraphs.push(decodeXmlEntities(m[1].replace(/<text:s\b[^>]*\/>/g, ' ').replace(/<[^>]+>/g, '')));
  }
  return paragraphs.join(' ');
}

async function extractOds(filePath) {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const content = await zip.file('content.xml')?.async('string');
  if (!content) throw new Error('ODS 檔案缺少 content.xml');

  const entries = [];
  const tableRe = /<table:table\b([^>]*)>([\s\S]*?)<\/table:table>/g;
  let t;
  while ((t = tableRe.exec(content))) {
    const name = decodeXmlEntities((t[1].match(/table:name="([^"]*)"/) || [])[1] || '');
    const rows = [];
    const rowRe = /<table:table-row\b[^>]*?(?:\/>|>([\s\S]*?)<\/table:table-row>)/g;
    let r;
    while ((r = rowRe.exec(t[2]))) {
      const cells = [];
      // 空白儲存格常以 number-columns-repeated 壓縮（例如 1024 欄），最多展開 100 欄，列尾空白會再被裁掉
      const cellRe = /<table:(?:covered-)?table-cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/table:(?:covered-)?table-cell>)/g;
      let c;
      while ((c = cellRe.exec(r[1] || ''))) {
        const text = c[2] ? odfCellText(c[2]) : '';
        const repeat = parseInt((c[1].match(/table:number-columns-repeated="(\d+)"/) || [])[1], 10) || 1;
        for (let i = 0; i < Math.min(repeat, 100); i++) cells.push(text);
      }
      rows.push(cells);
    }
    entries.push(...rowsToEntries(name, rows));
  }
  return entries;
}

module.exports = { extractXlsx, extractCsv, extractOds };
