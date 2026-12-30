const db = require('../config/db');

// 適用對象代碼；all = 全校通用（任何身分都適用）
const AUDIENCES = ['student', 'teacher', 'staff', 'all'];
const AUDIENCE_LABELS = { student: '學生', teacher: '教師', staff: '職員', all: '全校通用' };
// 使用者端可選的身分；other = 訪客、家長等，不做對象篩選
const ROLES = ['student', 'teacher', 'staff', 'other'];

// 中文 / 英文寫法轉代碼（JSONL 的「對象」欄位、上傳表單共用）
const AUDIENCE_WORDS = [
  [/全校|全體|所有人|通用|^all$/i, ['all']],
  [/教職員/, ['teacher', 'staff']],
  [/學生|學員|新生|^student$/i, ['student']],
  [/教師|老師|教授|^teacher$/i, ['teacher']],
  [/職員|行政人員|工作人員|^staff$/i, ['staff']],
];

function normalizeAudience(input) {
  if (input == null || input === '') return null;
  const items = Array.isArray(input) ? input : String(input).split(/[,，、|/\s]+/);
  const out = new Set();
  for (const raw of items) {
    const v = String(raw).trim();
    if (!v) continue;
    if (AUDIENCES.includes(v)) {
      out.add(v);
      continue;
    }
    for (const [re, codes] of AUDIENCE_WORDS) {
      if (re.test(v)) codes.forEach((c) => out.add(c));
    }
  }
  if (out.has('all')) return ['all'];
  return out.size ? AUDIENCES.filter((a) => out.has(a)) : null;
}

// 依檔名推測適用對象：命中多種身分就全部勾上；都沒命中視為全校通用
// strong：明確指出對象的字；weak：各身分都可能用到的通用字（請假、考核、學位…），只在沒有其他身分的 strong 命中時才算
const FILENAME_RULES = [
  {
    code: 'student',
    strong: /學生|學則|新生|轉學|轉系|休學|退學|復學|學籍|選課|修課|畢業|獎學金|助學金|獎助生|就學|就讀|學雜費|學費|碩士班|研究生|僑生|外籍生|境外生|教學助理|雙主修|輔系|學程|微學分|重（補）修|重修|補修|學業|考試規則|雙聯/,
    weak: /宿舍|住宿|社團|請假|缺曠|獎懲|兵役|實習|專題|學位/,
  },
  {
    // 「產學」「教學」常出現在學生辦法（產學專班、教學助理），不列入教師判斷
    code: 'teacher',
    strong: /教師|老師|教授|專任|兼任|聘任|聘約|升等|教評|授課|鐘點|休假研究|講座|院長|學術主管|協同教學|教學評量/,
    weak: /進修|研習|評鑑/,
  },
  {
    code: 'staff',
    strong: /職員|行政人員|人事|差勤|約用|約聘|約僱|聘僱|工友|技工|職工|員工|進用|值勤/,
    weak: /考核|考績|出勤|輪調/,
  },
];

function inferAudience(filename) {
  const name = String(filename || '');
  if (/教職員工?/.test(name)) return ['teacher', 'staff'];
  const strong = FILENAME_RULES.filter((r) => r.strong.test(name)).map((r) => r.code);
  const hits = strong.length ? strong : FILENAME_RULES.filter((r) => r.weak.test(name)).map((r) => r.code);
  return hits.length ? hits : ['all'];
}

// ---------- 系所 ----------

function listDepartments({ activeOnly = false } = {}) {
  return db
    .prepare(`SELECT * FROM departments ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY sort_order, id`)
    .all()
    .map((d) => ({ ...d, active: !!d.active }));
}

function departmentTerms(d) {
  return [d.name, ...String(d.aliases || '').split(/[,，、\s]+/)].map((t) => t.trim()).filter((t) => t.length >= 2);
}

// 檔名或文字中出現系所全名或簡稱就算命中
function inferDepartments(text) {
  const s = String(text || '');
  return listDepartments({ activeOnly: true })
    .filter((d) => departmentTerms(d).some((t) => s.includes(t)))
    .map((d) => d.id);
}

// 系所代碼正規化：接受 id 或名稱／簡稱
function normalizeDepartments(input) {
  if (input == null || input === '') return [];
  const items = Array.isArray(input) ? input : String(input).split(/[,，、|/]+/);
  const all = listDepartments();
  const ids = new Set();
  for (const raw of items) {
    const v = String(raw).trim();
    if (!v || /^全校$|^不限$/.test(v)) continue;
    const byId = all.find((d) => String(d.id) === v);
    const byName = byId || all.find((d) => departmentTerms(d).includes(v));
    if (byName) ids.add(byName.id);
  }
  return [...ids];
}

// ---------- 使用者身分 ----------

function normalizeProfile(input) {
  if (!input || typeof input !== 'object') return null;
  const role = ROLES.includes(input.role) ? input.role : null;
  if (!role) return null;
  const deptId = parseInt(input.departmentId, 10);
  const dept = role === 'student' && Number.isFinite(deptId)
    ? listDepartments({ activeOnly: true }).find((d) => d.id === deptId)
    : null;
  return { role, departmentId: dept ? dept.id : null, departmentName: dept ? dept.name : null };
}

function profileLabel(profile) {
  if (!profile) return '未指定';
  const role = { student: '學生', teacher: '教師', staff: '職員', other: '其他（訪客、家長等）' }[profile.role];
  return profile.departmentName ? `${role}（${profile.departmentName}）` : role;
}

module.exports = {
  AUDIENCES,
  AUDIENCE_LABELS,
  ROLES,
  normalizeAudience,
  inferAudience,
  listDepartments,
  inferDepartments,
  normalizeDepartments,
  normalizeProfile,
  profileLabel,
};
