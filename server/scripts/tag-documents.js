// 依檔名批次標記文件的適用對象與系所（只改標籤，不需重建向量）
// 用法（於 server/ 目錄）：
//   node scripts/tag-documents.js            只處理尚未標記的文件
//   node scripts/tag-documents.js --all      全部重新判斷（會覆蓋手動設定的標籤）
//   node scripts/tag-documents.js --dry-run  只列出判斷結果，不寫入
// 建議先到後台「系所管理」建好系所與簡稱，才能判斷系所；完成後重啟服務

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const db = require('../src/config/db');
const { AUDIENCE_LABELS, inferAudience, inferDepartments, listDepartments } = require('../src/services/audience');

const args = new Set(process.argv.slice(2));
const retagAll = args.has('--all');
const dryRun = args.has('--dry-run');

const docs = db
  .prepare(`SELECT id, filename, audience FROM documents ${retagAll ? '' : 'WHERE audience IS NULL'} ORDER BY id`)
  .all();
const deptNames = Object.fromEntries(listDepartments().map((d) => [d.id, d.name]));
const update = db.prepare('UPDATE documents SET audience = ?, departments = ? WHERE id = ?');

console.log(`${retagAll ? '全部' : '未標記'}文件 ${docs.length} 份${dryRun ? '（預覽，不寫入）' : ''}`);
const summary = {};
db.transaction(() => {
  for (const doc of docs) {
    const audience = inferAudience(doc.filename);
    const departments = inferDepartments(doc.filename);
    const label =
      audience.map((a) => AUDIENCE_LABELS[a]).join('、') +
      (departments.length ? `／${departments.map((id) => deptNames[id]).join('、')}` : '');
    summary[label] = (summary[label] || 0) + 1;
    console.log(`  [${doc.id}] ${doc.filename} → ${label}`);
    if (!dryRun) update.run(JSON.stringify(audience), JSON.stringify(departments), doc.id);
  }
})();

console.log('\n統計：');
for (const [label, n] of Object.entries(summary).sort((a, b) => b[1] - a[1])) console.log(`  ${label}：${n} 份`);
if (!dryRun && docs.length) console.log('\n已寫入。請重啟服務，並到後台「文件管理」用「適用範圍」篩選檢查判斷結果');
