const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');
const { convert: htmlToText } = require('html-to-text');
const { decodeBuffer, decodeXmlEntities } = require('./textDecode');

async function loadZip(filePath) {
  return JSZip.loadAsync(fs.readFileSync(filePath));
}

// ---------- PPTX：一張投影片一個條目，備註接在後面 ----------

function ooxmlParagraphs(xml) {
  return xml
    .split(/<\/a:p>/)
    .map((p) => {
      const runs = [];
      const re = /<a:t>([^<]*)<\/a:t>|<a:br\/>/g;
      let m;
      while ((m = re.exec(p))) runs.push(m[1] === undefined ? '\n' : decodeXmlEntities(m[1]));
      return runs.join('').trim();
    })
    .filter(Boolean);
}

async function extractPptx(filePath) {
  const zip = await loadZip(filePath);
  const slideNo = (n) => parseInt(n.match(/(\d+)\.xml$/)[1], 10);
  const slideNames = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => slideNo(a) - slideNo(b));

  const entries = [];
  for (const name of slideNames) {
    const slideText = ooxmlParagraphs(await zip.file(name).async('string'));

    // 備註頁編號不一定對應投影片編號，需從 slide 的 rels 找
    let notes = [];
    const rels = await zip.file(name.replace('slides/', 'slides/_rels/') + '.rels')?.async('string');
    const notesTarget = rels && (rels.match(/Target="\.\.\/notesSlides\/([^"]+)"/) || [])[1];
    if (notesTarget) {
      const notesXml = await zip.file(`ppt/notesSlides/${notesTarget}`)?.async('string');
      // 備註頁會帶投影片頁碼的佔位文字，純數字段落略過
      if (notesXml) notes = ooxmlParagraphs(notesXml).filter((p) => !/^\d+$/.test(p));
    }

    if (slideText.length === 0 && notes.length === 0) continue;
    let entry = `第 ${slideNo(name)} 張投影片\n${slideText.join('\n')}`;
    if (notes.length) entry += `\n備註：${notes.join('\n')}`;
    entries.push(entry);
  }
  return entries;
}

// ---------- ODT / ODP（OpenDocument）----------

function odfParagraphs(xml) {
  const out = [];
  const re = /<text:(p|h)\b[^>]*?(?:\/>|>([\s\S]*?)<\/text:\1>)/g;
  let m;
  while ((m = re.exec(xml))) {
    const text = decodeXmlEntities(
      (m[2] || '')
        .replace(/<text:s\b[^>]*?text:c="(\d+)"[^>]*\/>/g, (_, n) => ' '.repeat(parseInt(n, 10)))
        .replace(/<text:s\b[^>]*\/>/g, ' ')
        .replace(/<text:tab\b[^>]*\/>/g, '\t')
        .replace(/<text:line-break\b[^>]*\/>/g, '\n')
        .replace(/<[^>]+>/g, '')
    ).trim();
    if (text) out.push(text);
  }
  return out;
}

async function readOdfContent(filePath) {
  const zip = await loadZip(filePath);
  const content = await zip.file('content.xml')?.async('string');
  if (!content) throw new Error('OpenDocument 檔案缺少 content.xml');
  return content;
}

async function extractOdt(filePath) {
  const content = await readOdfContent(filePath);
  const body = (content.match(/<office:text\b[^>]*>([\s\S]*)<\/office:text>/) || [])[1] || content;
  return odfParagraphs(body).join('\n\n');
}

async function extractOdp(filePath) {
  const content = await readOdfContent(filePath);
  const entries = [];
  const pageRe = /<draw:page\b[^>]*>([\s\S]*?)<\/draw:page>/g;
  let m;
  let index = 0;
  while ((m = pageRe.exec(content))) {
    index++;
    const notesXml = (m[1].match(/<presentation:notes\b[^>]*>([\s\S]*?)<\/presentation:notes>/) || [])[1] || '';
    const slideText = odfParagraphs(m[1].replace(notesXml, ''));
    const notes = odfParagraphs(notesXml);
    if (slideText.length === 0 && notes.length === 0) continue;
    let entry = `第 ${index} 張投影片\n${slideText.join('\n')}`;
    if (notes.length) entry += `\n備註：${notes.join('\n')}`;
    entries.push(entry);
  }
  return entries;
}

// ---------- HTML：只留內文，去掉選單、頁首頁尾 ----------

function sniffHtmlCharset(buffer) {
  const head = buffer.subarray(0, 2048).toString('latin1');
  return (head.match(/<meta[^>]+charset=["']?\s*([\w-]+)/i) || [])[1];
}

function htmlStringToText(html) {
  const base = /<main\b/i.test(html) ? 'main' : /<article\b/i.test(html) ? 'article' : 'body';
  return htmlToText(html, {
    wordwrap: false,
    baseElements: { selectors: [base], returnDomByDefault: true },
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
      { selector: 'nav', format: 'skip' },
      { selector: 'header', format: 'skip' },
      { selector: 'footer', format: 'skip' },
      { selector: 'aside', format: 'skip' },
      { selector: 'form', format: 'skip' },
      { selector: 'iframe', format: 'skip' },
      { selector: 'noscript', format: 'skip' },
      { selector: 'h1', options: { uppercase: false } },
      { selector: 'h2', options: { uppercase: false } },
      { selector: 'h3', options: { uppercase: false } },
      { selector: 'table', format: 'dataTable', options: { uppercaseHeaderCells: false, colSpacing: 2 } },
    ],
  })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractHtml(filePath) {
  const buffer = fs.readFileSync(filePath);
  return htmlStringToText(decodeBuffer(buffer, sniffHtmlCharset(buffer)));
}

// ---------- EPUB：依 spine 順序，一章一個條目 ----------

async function extractEpub(filePath) {
  const zip = await loadZip(filePath);
  const container = await zip.file('META-INF/container.xml')?.async('string');
  const opfPath = container && (container.match(/full-path="([^"]+)"/) || [])[1];
  if (!opfPath) throw new Error('EPUB 檔案缺少 container.xml 或 OPF 路徑');
  const opf = await zip.file(opfPath)?.async('string');
  if (!opf) throw new Error('EPUB 檔案找不到 OPF');

  const opfDir = path.posix.dirname(opfPath);
  const manifest = {};
  for (const m of opf.matchAll(/<item\b[^>]*>/g)) {
    const id = (m[0].match(/\bid="([^"]+)"/) || [])[1];
    const href = (m[0].match(/\bhref="([^"]+)"/) || [])[1];
    if (id && href) manifest[id] = decodeURIComponent(href);
  }

  const entries = [];
  for (const m of opf.matchAll(/<itemref\b[^>]*idref="([^"]+)"/g)) {
    const href = manifest[m[1]];
    if (!href) continue;
    const file = zip.file(opfDir === '.' ? href : path.posix.join(opfDir, href));
    if (!file) continue;
    const text = htmlStringToText(decodeBuffer(Buffer.from(await file.async('uint8array'))));
    if (text) entries.push(text);
  }
  return entries;
}

// ---------- RTF：去控制字，處理 \'hh（依 \ansicpg 解碼）與 \uN ----------

const RTF_SKIP_DESTINATIONS = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'header', 'footer', 'headerl', 'headerr',
  'footerl', 'footerr', 'object', 'themedata', 'colorschememapping', 'datastore', 'xmlnstbl',
  'listtable', 'listoverridetable', 'rsidtbl', 'generator', 'latentstyles', 'filetbl', 'revtbl',
]);
const CODEPAGES = { 950: 'big5', 936: 'gbk', 932: 'shift_jis', 949: 'euc-kr', 65001: 'utf-8' };

function extractRtf(filePath) {
  const raw = fs.readFileSync(filePath).toString('latin1');
  const cp = parseInt((raw.match(/\\ansicpg(\d+)/) || [])[1], 10) || 950;
  let decoder;
  try {
    decoder = new TextDecoder(CODEPAGES[cp] || `windows-${cp}`);
  } catch (_) {
    decoder = new TextDecoder('big5');
  }

  let out = '';
  let bytes = [];
  const flush = () => {
    if (bytes.length) {
      out += decoder.decode(Uint8Array.from(bytes));
      bytes = [];
    }
  };

  const stack = [];
  let skip = false;
  let uc = 1;
  let pendingSkip = 0; // \uN 之後要略過的替代字元數
  let groupStart = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '{') {
      flush();
      stack.push({ skip, uc });
      groupStart = true;
      continue;
    }
    if (ch === '}') {
      flush();
      ({ skip, uc } = stack.pop() || { skip: false, uc: 1 });
      groupStart = false;
      continue;
    }
    if (ch === '\\') {
      const next = raw[i + 1];
      if (next === "'") {
        const byte = parseInt(raw.substr(i + 2, 2), 16);
        i += 3;
        if (pendingSkip > 0) { pendingSkip--; continue; }
        if (!skip && Number.isFinite(byte)) bytes.push(byte);
        continue;
      }
      if (next === '\\' || next === '{' || next === '}') {
        flush();
        i++;
        if (!skip) out += next;
        continue;
      }
      if (next === '*') {
        i++;
        if (groupStart) skip = true;
        continue;
      }
      const m = /^([a-zA-Z]+)(-?\d+)? ?/.exec(raw.slice(i + 1, i + 40));
      if (!m) {
        i++;
        continue;
      }
      i += m[0].length;
      const word = m[1];
      const param = m[2] !== undefined ? parseInt(m[2], 10) : null;
      if (groupStart && RTF_SKIP_DESTINATIONS.has(word)) skip = true;
      groupStart = false;
      if (skip) continue;
      flush();
      if (word === 'par' || word === 'line' || word === 'row' || word === 'sect' || word === 'page') out += '\n';
      else if (word === 'tab') out += '\t';
      else if (word === 'cell') out += ' | ';
      else if (word === 'uc' && param !== null) uc = param;
      else if (word === 'u' && param !== null) {
        out += String.fromCharCode(param < 0 ? param + 65536 : param);
        pendingSkip = uc;
      }
      continue;
    }
    groupStart = false;
    if (ch === '\r' || ch === '\n') continue;
    if (pendingSkip > 0) { pendingSkip--; continue; }
    if (skip) continue;
    flush();
    out += ch;
  }
  flush();

  return out
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

module.exports = { extractPptx, extractOdt, extractOdp, extractHtml, extractEpub, extractRtf };
