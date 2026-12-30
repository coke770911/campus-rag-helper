// 法規 PDF 批次轉成適合本系統 RAG 檢索的 Markdown
// 用法（於 server/ 目錄）：
//   node scripts/pdf-to-md.js <來源資料夾> <輸出資料夾>
// 來源資料夾底下每個子資料夾視為一個單位（例如 人事室、教務處），輸出維持相同結構，並產生 清單.csv 供上傳前檢查
//
// 輸出格式配合本系統的切片與標籤規則：
// - 檔名為法規簡稱（去掉學校全銜與日期），上傳時依檔名自動判斷適用對象
// - 每一條（或每一點）獨立成段、段與段之間空一行，切片時會在條文邊界切開
// - 修正沿革移到文末，不和條文混在同一段

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const fs = require('fs');
const path = require('path');
const { extractText } = require('../src/utils/fileParser');
const { inferAudience, AUDIENCE_LABELS } = require('../src/services/audience');

// 法規標題開頭的機構全銜（.env 的 ORG_FULL_NAME，沒填用 ORG_NAME），轉檔時會從檔名去掉
const ORG_FULL_NAME = String(process.env.ORG_FULL_NAME || process.env.ORG_NAME || '').trim();
const withoutOrg = (title) => (ORG_FULL_NAME && title.startsWith(ORG_FULL_NAME) ? title.slice(ORG_FULL_NAME.length) : title);
const NUM = '一二三四五六七八九十百零〇\\d';
const ARTICLE = new RegExp(`^第\\s*[${NUM}]+\\s*條`);
const CHAPTER = new RegExp(`^第\\s*[${NUM}]+\\s*[章節]\\s*\\S*`);
const POINT = /^[一二三四五六七八九十]+、/;
const DATE_LINE = /^\d{2,3}[.．年]\s*\d{1,2}[.．月]\s*\d{1,2}日?/;
const HISTORY_MARKER = /^【[^】]*(修正|修訂|沿革|歷程)[^】]*】$/;

// 檔名：範例大學教師請假補課辦法_1150527.pdf
function parseFilename(file) {
  const base = path.basename(file, path.extname(file));
  const m = base.match(/^(.*)_(\d{6,7})$/);
  const title = (m ? m[1] : base).trim();
  let revised = '';
  if (m) {
    const d = m[2].padStart(7, '0');
    revised = `${parseInt(d.slice(0, 3), 10)}.${d.slice(3, 5)}.${d.slice(5, 7)}`;
  }
  return { title, revised };
}

const HISTORY_WORDS = /通過|發布|公布|修正|核定|訂定|函/;

// 日期行與「本校…通過本校…通過」被拆開時，依序配對回去；
// 混在沿革裡、沒有發布／修正字樣的說明文字（例如計畫目的）另外回傳，放回本文
function normalizeHistory(lines) {
  const out = [];
  const prose = [];
  const pendingDates = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || HISTORY_MARKER.test(line)) continue;
    const dm = line.match(DATE_LINE);
    if (dm && line.slice(dm[0].length).trim() === '') {
      pendingDates.push(dm[0]);
      continue;
    }
    if (dm) {
      out.push(line.replace(/\s+/g, ' '));
      continue;
    }
    // 沒有日期的說明文字：依「通過／發布／函修正」切開，對應前面暫存的日期
    const parts = line.split(/(?<=通過|發布|公布|核定|訂定|函修正)(?=\S)/).map((s) => s.trim()).filter(Boolean);
    for (const p of parts) {
      if (!HISTORY_WORDS.test(p)) {
        prose.push(p);
        continue;
      }
      const date = pendingDates.shift();
      out.push(date ? `${date} ${p}` : p);
    }
  }
  pendingDates.forEach((d) => out.push(d));
  return { history: [...new Set(out)], prose: prose.join('') };
}

// 去掉開頭的標題（可能斷成兩三行，或後面直接黏著沿革文字），黏著的部分留在原行；回傳本文起始行
function stripTitle(lines, start, titles) {
  for (const t of titles) {
    let joined = '';
    for (let j = start; j < Math.min(lines.length, start + 3); j++) {
      joined += lines[j].replace(/\s/g, '');
      if (joined.startsWith(t)) {
        const rest = joined.slice(t.length);
        if (rest) {
          lines[j] = rest;
          return j;
        }
        return j + 1;
      }
      if (!t.startsWith(joined)) break;
    }
  }
  return start;
}

// 文末沿革區：日期行與「…通過」等說明屬於沿革，其餘（附表、單位設置表等）退回本文
function splitTail(tail) {
  const history = [];
  let k = 0;
  for (; k < tail.length; k++) {
    const l = tail[k];
    if (!l) continue;
    if (DATE_LINE.test(l) || HISTORY_MARKER.test(l) || /通過|修正|核定|發布|公布|施行|函/.test(l)) history.push(l);
    else break;
  }
  return { history, appendix: tail.slice(k).filter(Boolean) };
}

function convert(text, { title, revised, unit, sourceName }) {
  const lines = text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/[ \t　]+/g, ' ').trim())
    .map((l) => (/^[。，、；：]+$/.test(l) ? '' : l));

  // 標題一律以檔名為準；PDF 開頭以學校全銜起頭時補上全銜（教務處的檔名沒有全銜）
  let i = 0;
  while (i < lines.length && !lines[i]) i++;
  const shortTitle = withoutOrg(title);
  const firstLine = (lines[i] || '').replace(/\s/g, '');
  const fullTitle = shortTitle !== title || !firstLine.startsWith(`${ORG_FULL_NAME}${shortTitle}`)
    ? title
    : `${ORG_FULL_NAME}${shortTitle}`;

  i = stripTitle(lines, i, [fullTitle, shortTitle]);

  // 全國法規資料庫格式：「名稱：…修正日期：…生效狀態：…」黏在同一行，拆成欄位
  if (/^名\s*稱\s*：/.test(lines[i] || '')) {
    const fields = lines[i]
      .split(/(?=修\s*正\s*日\s*期\s*：|生\s*效\s*狀\s*態\s*：|法\s*規\s*類\s*別\s*：|公\s*發\s*布\s*日\s*：)/)
      .map((s) => s.trim())
      .filter((s) => !/^名\s*稱\s*：/.test(s));
    lines.splice(i, 1, ...fields);
  }

  // 要有「第一條」才算條文式；內文換行後剛好以「第十七條規定…」開頭的引用不算
  const isArticleStyle = lines.some((l) => /^第\s*(一|1|壹)\s*條/.test(l));
  const isTopLevel = (l) => ARTICLE.test(l) || CHAPTER.test(l) || (!isArticleStyle && POINT.test(l));

  // 開頭到第一個條文之間是沿革（日期行）或說明
  const headHistory = [];
  const preface = [];
  while (i < lines.length && !isTopLevel(lines[i])) {
    const l = lines[i];
    if (l && (DATE_LINE.test(l) || HISTORY_MARKER.test(l) || /通過|發布|公布|修正/.test(l))) headHistory.push(l);
    else if (l) preface.push(l);
    i++;
  }

  // 條文本文；遇到文末的完整沿革標記就停
  const body = [];
  let tailHistory = [];
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (HISTORY_MARKER.test(l)) {
      tailHistory = lines.slice(i + 1);
      break;
    }
    body.push(l);
  }

  const blocks = [];
  let current = [];
  const flush = () => {
    if (current.length) blocks.push(current.join('\n'));
    current = [];
  };
  for (const l of body) {
    if (!l) continue;
    if (CHAPTER.test(l) && !ARTICLE.test(l)) {
      flush();
      blocks.push(`## ${l}`);
      continue;
    }
    if (isTopLevel(l)) flush();
    current.push(l);
  }
  flush();

  const tail = splitTail(tailHistory);
  if (tail.appendix.length) blocks.push(`## 附表\n\n${tail.appendix.join('\n')}`);
  const { history, prose } = normalizeHistory(tail.history.length ? tail.history : headHistory);
  if (tail.history.length) {
    const headProse = normalizeHistory(headHistory).prose;
    if (headProse) preface.unshift(headProse);
  }
  if (prose) preface.unshift(prose);

  const meta = [`主管單位：${unit}`];
  if (revised) meta.push(`最新修正：民國 ${revised}`);
  meta.push(`原始檔案：${sourceName}`);

  let md = `# ${fullTitle}\n\n> ${meta.join('｜')}\n\n`;
  if (preface.length) md += `${preface.join('\n')}\n\n`;
  md += blocks.join('\n\n');
  if (history.length) md += `\n\n## 修正沿革\n\n${history.map((h) => `- ${h}`).join('\n')}`;
  return { md: md.trim() + '\n', blocks: blocks.length, isArticleStyle, fullTitle };
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function main() {
  const [src, out] = process.argv.slice(2);
  if (!src || !out) {
    console.error('用法：node scripts/pdf-to-md.js <來源資料夾> <輸出資料夾>');
    process.exit(1);
  }
  const manifest = [['單位', '輸出檔名', '法規全名', '最新修正', '條文段數', '字數', '建議適用對象（依檔名）', '原始檔案']];
  const usedNames = new Map();
  let count = 0;

  for (const unit of fs.readdirSync(src).filter((d) => fs.statSync(path.join(src, d)).isDirectory())) {
    fs.mkdirSync(path.join(out, unit), { recursive: true });
    const files = fs.readdirSync(path.join(src, unit)).filter((f) => f.toLowerCase().endsWith('.pdf')).sort();
    for (const file of files) {
      const { title, revised } = parseFilename(file);
      let name = withoutOrg(title).replace(/[\\/:*?"<>|]/g, '_');
      // 不同單位有同名法規時加上單位避免上傳後分不清
      if (usedNames.has(name) && usedNames.get(name) !== unit) name = `${name}（${unit}）`;
      usedNames.set(name, unit);
      const outName = `${name}.md`;

      try {
        const text = await extractText(path.join(src, unit, file));
        const r = convert(text, { title, revised, unit, sourceName: file });
        fs.writeFileSync(path.join(out, unit, outName), r.md, 'utf8');
        const audience = inferAudience(outName).map((a) => AUDIENCE_LABELS[a]).join('、');
        manifest.push([unit, outName, r.fullTitle, revised, r.blocks, r.md.length, audience, file]);
        count++;
        if (r.blocks < 2) console.warn(`  ⚠ 只切出 ${r.blocks} 段，請人工檢查：${unit}/${outName}`);
      } catch (e) {
        console.error(`  ✗ ${unit}/${file}：${e.message}`);
        manifest.push([unit, outName, title, revised, 0, 0, '轉換失敗', file]);
      }
    }
    console.log(`${unit}：${files.length} 份`);
  }

  // 加 BOM 讓 Excel 正確顯示中文
  fs.writeFileSync(path.join(out, '清單.csv'), '﻿' + manifest.map((r) => r.map(csvCell).join(',')).join('\r\n'), 'utf8');
  console.log(`完成 ${count} 份，輸出至 ${out}`);
}

main();
