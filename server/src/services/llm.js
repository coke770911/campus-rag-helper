const { GoogleGenerativeAI } = require('@google/generative-ai');
const { recordUsage, isOverDailyLimit } = require('./usage');
const { getSetting, setSetting, deleteSetting } = require('./settings');
const { taipeiToday } = require('./expiry');
const { SITE } = require('../config/site');

let geminiModel = null;
let geminiModelName = '';
// OpenAI 相容 API 的用戶端：雲端 OpenAI 與地端 Ollama 共用同一套呼叫方式
const compat = { openai: null, local: null };
// 雲端 LLM：有設定 OPENAI_API_KEY 用 OpenAI，否則用 Gemini
let cloud = null;
// cloud = 雲端為主、地端備援；local = 地端為主、雲端備援
let primary = 'cloud';

/**
 * 地端 API 的基底網址（後面直接接 /chat/completions、/models）。
 * 只有主機沒有路徑時才補 /v1（Ollama 直連，例如 http://localhost:11434）；
 * 有路徑就照填的用，例如 Open WebUI 是 http://主機:3000/api
 * @param {string} url
 * @returns {string}
 */
function localApiBase(url) {
  let pathname = '';
  try { pathname = new URL(url).pathname; } catch { /* 網址格式錯誤時照原樣，讓連線錯誤寫進日誌 */ }
  return pathname === '' || pathname === '/' ? `${url}/v1` : url;
}

function initLLM(apiKey) {
  geminiModelName = process.env.GEMINI_LLM_MODEL || 'gemini-3.6-flash';
  const openaiKey = (process.env.OPENAI_API_KEY || '').trim();
  if (openaiKey) {
    const effort = (process.env.OPENAI_REASONING_EFFORT || '').trim();
    compat.openai = {
      name: 'OpenAI',
      url: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').trim().replace(/\/+$/, ''),
      model: process.env.OPENAI_LLM_MODEL || 'gpt-5.6-luna',
      apiKey: openaiKey,
      timeout: parseInt(process.env.OPENAI_LLM_TIMEOUT_MS, 10) || 60000,
      // GPT-5 系列是推理模型，不接受自訂 temperature
      extra: effort ? { reasoning_effort: effort } : {},
    };
  }
  // Gemini 一律建立（GEMINI_API_KEY 本來就因 Embedding 必填），讓後台可以把雲端切成 Gemini
  if (apiKey) {
    // 有地端備援時逾時可以短一點，Gemini 卡住就換地端
    const timeout = parseInt(process.env.GEMINI_LLM_TIMEOUT_MS, 10) || 60000;
    geminiModel = new GoogleGenerativeAI(apiKey).getGenerativeModel(
      { model: geminiModelName },
      { timeout }
    );
  }
  const url = (process.env.LLM_API_URL || '').trim().replace(/\/+$/, '');
  if (url) {
    const model = process.env.LLM_MODEL || 'qwen3:14b';
    // 思考模式：有設 LLM_REASONING_EFFORT（例如 none）就送 reasoning_effort（qwen4 等 Ollama 新模型用這個才關得掉）；
    // 沒設時只有 qwen3 用提示詞 /no_think 關閉，其他模型不認得這個指令
    const reasoningEffort = (process.env.LLM_REASONING_EFFORT || '').trim();
    compat.local = {
      name: '地端',
      url: localApiBase(url),
      model,
      // 地端主機前面有加驗證（例如 nginx 檢查 Bearer token）時填 LLM_API_KEY
      apiKey: (process.env.LLM_API_KEY || '').trim(),
      timeout: parseInt(process.env.LLM_TIMEOUT_MS, 10) || 120000,
      noThink: !reasoningEffort && /^qwen3/i.test(model),
      extra: {
        temperature: 0.3,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        // 經 Open WebUI 時 reasoning_effort 不會轉給 Ollama，要用 params.think 才關得掉；Ollama 直連會忽略這個欄位
        ...(reasoningEffort === 'none' ? { params: { think: false } } : {}),
      },
    };
  }
  // 後台手動切換的設定存在 app_settings，優先於 .env（設定的那一方已不可用時退回 .env）
  cloud = SWITCHES.cloud.resolve(savedMode('cloud') ?? process.env.LLM_CLOUD);
  if (!cloud && !compat.local) {
    throw new Error('需要設定 OPENAI_API_KEY、GEMINI_API_KEY 或 LLM_API_URL');
  }
  primary = SWITCHES.primary.resolve(savedMode('primary') ?? process.env.LLM_PRIMARY);
  const names = providers().map((p) => (p === 'local' ? `${modelLabel(p)}（${compat.local.url}）` : modelLabel(p)));
  console.log(`LLM 模型: ${names.join(' → 備援 ')}`);
}

// 後台可手動切換的兩個設定：
// primary：cloud = 雲端為主、地端備援；local = 地端為主、雲端備援
// cloud：雲端用哪一家（openai / gemini），預設有 OPENAI_API_KEY 用 OpenAI，否則 Gemini
const SWITCHES = {
  primary: {
    key: 'llm_primary',
    env: 'LLM_PRIMARY',
    modes: ['cloud', 'local'],
    available: (m) => (m === 'local' ? !!compat.local : !!cloud),
    resolve: (m) => (m === 'local' && compat.local ? 'local' : cloud ? 'cloud' : 'local'),
    get: () => primary,
    set: (m) => { primary = m; },
    unavailable: (m) => (m === 'local' ? '未設定地端 LLM（LLM_API_URL），無法切換' : '未設定雲端 LLM 金鑰，無法切換'),
  },
  cloud: {
    key: 'llm_cloud',
    env: 'LLM_CLOUD',
    modes: ['openai', 'gemini'],
    available: (m) => (m === 'gemini' ? !!geminiModel : !!compat.openai),
    resolve: (m) => {
      if (m === 'gemini' && geminiModel) return 'gemini';
      if (m === 'openai' && compat.openai) return 'openai';
      return compat.openai ? 'openai' : geminiModel ? 'gemini' : null;
    },
    get: () => cloud,
    set: (m) => { cloud = m; },
    unavailable: (m) => (m === 'gemini' ? '未設定 GEMINI_API_KEY，無法切換' : '未設定 OPENAI_API_KEY，無法切換'),
  },
};

function savedMode(name) {
  const sw = SWITCHES[name];
  const value = getSetting(sw.key)?.value;
  return value && sw.modes.includes(value) && sw.available(value) ? value : null;
}

// 後台手動切換：mode 為該設定的選項之一，或 env（清除手動設定，回到 .env）
// 主力失敗時仍會自動改用備援
function setLlmSwitch(name, mode, account) {
  const sw = SWITCHES[name];
  if (mode === 'env') {
    deleteSetting(sw.key);
    sw.set(sw.resolve(process.env[sw.env]));
    return sw.get();
  }
  if (!sw.modes.includes(mode)) {
    const err = new Error(`mode 必須是 ${sw.modes.join('、')} 或 env`);
    err.status = 400;
    throw err;
  }
  if (!sw.available(mode)) {
    const err = new Error(sw.unavailable(mode));
    err.status = 400;
    throw err;
  }
  setSetting(sw.key, mode, account);
  sw.set(mode);
  return mode;
}

function switchInfo(name) {
  const sw = SWITCHES[name];
  const saved = getSetting(sw.key);
  const manual = !!savedMode(name);
  return {
    mode: sw.get(),
    source: manual ? 'manual' : 'env',
    envDefault: sw.resolve(process.env[sw.env]),
    updatedBy: manual ? saved.updated_by : null,
    updatedAt: manual ? saved.updated_at : null,
    available: Object.fromEntries(sw.modes.map((m) => [m, sw.available(m)])),
  };
}

// 依優先順序列出可用的 LLM（openai / gemini / local）
function providers() {
  const list = primary === 'local' ? ['local', cloud] : [cloud, 'local'];
  return list.filter((p) => p && (p === 'gemini' ? geminiModel : compat[p]));
}

// 實際要嘗試的 LLM：OpenAI 超過當日 token 上限就先跳過，改用其他模型
function activeProviders() {
  const list = providers().filter((p) => p !== 'openai' || !isOverDailyLimit('openai'));
  if (!list.length) {
    const err = new Error('OpenAI 今日 token 用量已達上限（429）');
    err.status = 429;
    throw err;
  }
  return list;
}

function providerName(p) {
  return p === 'gemini' ? 'Gemini' : compat[p]?.name || p;
}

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

function isTransientError(err) {
  const msg = err?.message || '';
  const status = err?.status || err?.code;
  return (
    status === 503 ||
    status === 500 ||
    msg.includes('503') ||
    msg.includes('Service Unavailable') ||
    msg.includes('high demand') ||
    msg.includes('Failed to parse stream') ||
    msg.includes('temporary')
  );
}

const SYSTEM_PROMPT = `你是「${SITE.names.zh}」，${SITE.orgName}的法規與活動內容服務助理。請根據以下提供的參考資料回答使用者的問題。

規則：
1. 只能根據參考資料中的內容回答
2. 如果參考資料中沒有提及，請明確回答「根據目前的資料庫，暫無相關資訊，建議您聯繫相關單位確認」（使用者以其他語言提問時，用該語言表達相同意思）
3. 回覆中不要標註資料來源、文件名稱或段落編號（例如「[資料來源：…]」），直接回答內容即可
4. 一律使用訊息中 [回答語言] 指定的語言回答（包含釐清問題與選項），不可改用其他語言。參考資料是中文，以外文回答時須完整翻譯條件、日數、金額等細節，不可省略；法規名稱、單位名稱、表單名稱先以該語言說明，再於括號附上中文原文，方便使用者到現場洽詢
5. 保持親切、專業的語氣
6. 如果參考資料中有相關但不完全吻合的內容，請坦誠告知並提供最接近的資訊
7. 訊息中的 [使用者身分] 是使用者在聊天視窗選定的身分與系所，請直接以該身分適用的規定回答，不要再詢問身分
8. 每段參考資料標有「適用對象」與「適用系所」。若某段只適用特定系所而使用者未指定系所，回答時須註明「此為〇〇系的規定」；若參考資料中其他身分的規定與使用者身分不同，請以使用者身分為主，必要時一句話提醒差異
9. 只有在 [使用者身分] 為「未指定」或「其他」，且參考資料中不同對象（學生、教師、職員）的規定不同時，才先提出簡短的釐清問題（一句話），不要直接猜測回答
10. 提出釐清問題時，必須在回覆的最後一行輸出選項標記，格式：[選項: 選項一|選項二|選項三]（2 至 4 個選項，以 | 分隔）。選項文字使用與回答相同的語言。釐清身分的選項僅可使用「學生」、「職員（教職員）」、「教師」（英文為 Student、Staff、Teacher；越南文為 Sinh viên、Nhân viên、Giảng viên），嚴禁使用「工友」作為選項
11. 提供正式回答時，嚴禁使用 [選項: ...] 標記
12. 若對話歷史中使用者已提供足夠資訊（例如已說明身分），直接回答，不須重複詢問
13. 訊息中的 [今天日期] 是台灣時間的今天。回答活動、報名截止、申請期限等與日期有關的問題時，以它判斷是否已結束或已截止：已結束的活動要明確說明已結束，不要當成即將舉辦推薦；使用者問「最近」「這週」「下個月」等時間範圍時，依今天日期換算`;

const MARKER_START = '[選項:';

const AUDIENCE_TEXT = { student: '學生', teacher: '教師', staff: '職員', all: '全校通用' };

const LANG_TEXT = { zh: '繁體中文', en: '英文（English）', vi: '越南文（Tiếng Việt）' };

// 越南文特有字母（含聲調），英文不會出現
const VIETNAMESE_CHARS = /[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/i;
// 常見英文功能詞，沒打聲調的越南文不會出現，用來區分兩者
const ENGLISH_WORDS = /\b(the|is|are|was|what|how|when|where|who|which|why|do|does|did|can|could|should|i|my|me|you|your|to|of|for|and|in|on|about|with|apply|please|need|want)\b/i;

// 由後端判定回答語言，短句交給模型自己判斷容易答錯語言（例如短越南文問句被答成英文）
// 只有數字符號時依介面語言；只有英文字母時，越南文介面視為越南文（沒打聲調），其餘視為英文
function answerLanguage(query, lang) {
  const text = String(query || '');
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return '與使用者提問相同的語言';
  if (/\p{Script=Han}/u.test(text)) return LANG_TEXT.zh;
  if (VIETNAMESE_CHARS.test(text)) return LANG_TEXT.vi;
  if (!/\p{L}/u.test(text)) return LANG_TEXT[lang] || LANG_TEXT.zh;
  if (/^[\x00-\x7F]*$/.test(text)) {
    return lang === 'vi' && !ENGLISH_WORDS.test(text) ? LANG_TEXT.vi : LANG_TEXT.en;
  }
  return '與使用者提問相同的語言';
}

function buildContextStr(contextChunks) {
  let contextStr = '';
  contextChunks.forEach((chunk, i) => {
    const source = chunk.metadata?.filename || '未知來源';
    const chunkIdx = chunk.metadata?.chunkIndex || '?';
    const audience = (chunk.tags?.audience || ['all']).map((a) => AUDIENCE_TEXT[a] || a).join('、');
    const depts = chunk.departmentNames?.length ? chunk.departmentNames.join('、') : '全校';
    contextStr += `[參考資料${i + 1}]（來源：${source}，第${chunkIdx}段；適用對象：${audience}；適用系所：${depts}）：\n${chunk.text}\n\n`;
  });
  return contextStr;
}

function profileText(profile) {
  if (!profile) return '未指定';
  const role = { student: '學生', teacher: '教師', staff: '職員', other: '其他（訪客、家長等）' }[profile.role];
  if (profile.role === 'student') return `${role}，系所：${profile.departmentName || '未指定'}`;
  return role;
}

// 台北今天日期與星期，讓模型判斷活動是否已結束、換算「最近」「下週」
function todayText() {
  const today = taipeiToday();
  const weekday = '日一二三四五六'[new Date(`${today}T00:00:00Z`).getUTCDay()];
  return `${today}（星期${weekday}）`;
}

function buildGeminiContents(history, query, contextChunks, profile, lang) {
  const contents = [];
  for (const m of history) {
    const thisRole = m.role === 'assistant' ? 'model' : 'user';
    if (contents.length === 0) {
      if (thisRole !== 'user') continue;
    } else if (contents[contents.length - 1].role === thisRole) {
      continue;
    }
    contents.push({ role: thisRole, parts: [{ text: m.content }] });
  }
  const userText = `${buildContextStr(contextChunks)}[今天日期]：${todayText()}\n[使用者身分]：${profileText(profile)}\n[回答語言]：${answerLanguage(query, lang)}（不受對話歷史中先前回答的語言影響）\n[使用者問題]：${query}`;
  const last = contents[contents.length - 1];
  if (last && last.role === 'user') {
    last.parts[0].text += `\n\n${userText}`;
  } else {
    contents.push({ role: 'user', parts: [{ text: userText }] });
  }
  return contents;
}

// OpenAI 與地端走 OpenAI 格式（role: user/assistant）
function buildOpenAIMessages(history, query, contextChunks, profile, lang) {
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    ...buildGeminiContents(history, query, contextChunks, profile, lang).map((c) => ({
      role: c.role === 'model' ? 'assistant' : 'user',
      content: c.parts[0].text,
    })),
  ];
}

// qwen3 預設會先輸出 <think> 思考內容：提示詞加 /no_think 關閉，輸出端再濾掉殘留的 <think>…</think>
// （qwen4 經 Ollama 會把思考放在獨立的 reasoning 欄位，不會混進 content；要關掉改用 LLM_REASONING_EFFORT=none）
const NO_THINK = '/no_think';
const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

function withNoThink(messages) {
  const [first, ...rest] = messages;
  if (first?.role === 'system') return [{ ...first, content: `${first.content}\n\n${NO_THINK}` }, ...rest];
  return [{ role: 'system', content: NO_THINK }, ...messages];
}

function stripThink(text) {
  return text.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
}

// 串流版：<think> 區塊內的文字一律丟棄，標籤可能被切在兩個 chunk 之間，結尾不完整的標籤先扣住
function createThinkFilter() {
  let buf = '';
  let inThink = false;
  return (chunk) => {
    buf += chunk;
    let out = '';
    for (;;) {
      const tag = inThink ? THINK_CLOSE : THINK_OPEN;
      const idx = buf.indexOf(tag);
      if (idx !== -1) {
        if (!inThink) out += buf.slice(0, idx);
        buf = buf.slice(idx + tag.length);
        inThink = !inThink;
        if (!inThink) buf = buf.replace(/^\s+/, '');
        continue;
      }
      let keep = 0;
      for (let k = Math.min(tag.length - 1, buf.length); k >= 1; k--) {
        if (tag.startsWith(buf.slice(-k))) { keep = k; break; }
      }
      if (!inThink) out += buf.slice(0, buf.length - keep);
      buf = buf.slice(buf.length - keep);
      return out;
    }
  };
}

async function compatRequest(p, messages, stream) {
  const c = compat[p];
  const headers = { 'Content-Type': 'application/json' };
  if (c.apiKey) headers.Authorization = `Bearer ${c.apiKey}`;
  let res;
  try {
    res = await fetch(`${c.url}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: c.model,
        messages: c.noThink ? withNoThink(messages) : messages,
        stream,
        // OpenAI 串流預設不回傳用量，要求最後一個片段附上 usage
        ...(stream && p === 'openai' ? { stream_options: { include_usage: true } } : {}),
        ...c.extra,
      }),
      signal: AbortSignal.timeout(c.timeout),
    });
  } catch (err) {
    // fetch failed 本身看不出原因，把底層錯誤（DNS、連線被拒、憑證等）帶進訊息方便查日誌
    if (err.name === 'TimeoutError') throw new Error(`${c.name} LLM 逾時（${c.timeout}ms）`);
    const cause = err.cause;
    throw new Error(`${c.name} LLM 連線失敗：${[cause?.code, cause?.message].filter(Boolean).join(' ') || err.message}`);
  }
  if (!res.ok) {
    const err = new Error(`${c.name} LLM 錯誤 ${res.status}: ${(await res.text()).slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return res;
}

// 雲端遇到 500／503 暫時性錯誤先重試；地端失敗直接換備援
function retriesFor(p) {
  return p === 'local' ? 0 : 2;
}

function trackUsage(p, purpose, usage) {
  if (p === 'openai') recordUsage(p, compat[p].model, purpose, usage);
}

async function compatComplete(p, messages, purpose) {
  const data = await retryOnTransient(async () => (await compatRequest(p, messages, false)).json(), retriesFor(p));
  trackUsage(p, purpose, data.usage);
  return stripThink(data.choices?.[0]?.message?.content || '');
}

async function* compatTextStream(p, messages, purpose) {
  const res = await retryOnTransient(() => compatRequest(p, messages, true), retriesFor(p));
  const decoder = new TextDecoder();
  const filterThink = createThinkFilter();
  let buf = '';
  for await (const part of res.body) {
    buf += decoder.decode(part, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      const m = line.match(/^data:\s*(.*)$/);
      if (!m || m[1] === '[DONE]') continue;
      const json = JSON.parse(m[1]);
      if (json.usage) trackUsage(p, purpose, json.usage);
      const content = json.choices?.[0]?.delta?.content;
      const text = content && filterThink(content);
      if (text) yield text;
    }
  }
}

const EXCLUDED_OPTION_KEYWORDS = ['工友', 'janitor', 'lao công'];

function parseOptions(raw) {
  const options = raw
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((opt) => !EXCLUDED_OPTION_KEYWORDS.some((kw) => opt.toLowerCase().includes(kw)));
  return options.length >= 2 ? options : null;
}

function splitClarify(raw) {
  const idx = raw.indexOf(MARKER_START);
  if (idx === -1) return { reply: raw.trim(), clarify: null };
  const endIdx = raw.indexOf(']', idx);
  const options = endIdx !== -1 ? parseOptions(raw.slice(idx + MARKER_START.length, endIdx)) : null;
  if (options) {
    const reply = raw.slice(0, idx).trim();
    return { reply: reply || '請問您想了解哪一種呢？', clarify: { options } };
  }
  const stripped = (endIdx !== -1 ? raw.slice(0, idx) + raw.slice(endIdx + 1) : raw.slice(0, idx)).trim();
  return { reply: stripped || '請問您想了解哪一種呢？', clarify: null };
}

function processHeld(held) {
  const idx = held.indexOf(MARKER_START);
  if (idx !== -1) {
    const endIdx = held.indexOf(']', idx);
    if (endIdx !== -1) {
      const options = parseOptions(held.slice(idx + MARKER_START.length, endIdx));
      if (options) {
        return { text: held.slice(0, idx), held: '', clarify: options };
      }
      return { text: held.slice(0, idx) + held.slice(endIdx + 1), held: '', clarify: null };
    }
    return { text: held.slice(0, idx), held: held.slice(idx), clarify: null };
  }
  for (let k = Math.min(MARKER_START.length - 1, held.length); k >= 1; k--) {
    if (MARKER_START.startsWith(held.slice(-k))) {
      return { text: held.slice(0, -k), held: held.slice(-k), clarify: null };
    }
  }
  return { text: held, held: '', clarify: null };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryOnTransient(fn, maxRetries = 2) {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (isTransientError(err) && attempt < maxRetries) {
        const delay = 1000 * Math.pow(2, attempt);
        console.warn(`LLM 503/暫時性錯誤，${delay}ms 後重試 (${attempt + 1}/${maxRetries})`);
        await sleep(delay);
        attempt++;
        continue;
      }
      throw err;
    }
  }
}

async function* geminiTextStream(query, contextChunks, history, profile, lang) {
  const contents = buildGeminiContents(history, query, contextChunks, profile, lang);
  const result = await retryOnTransient(() =>
    geminiModel.generateContentStream({ contents, systemInstruction: SYSTEM_PROMPT })
  );
  // SDK 另外產生的彙整 Promise 沒人 await，串流中斷時會變成未處理的拒絕；錯誤已由下方的 stream 拋出
  result.response.catch(() => {});
  for await (const chunk of result.stream) {
    const text = chunk.text();
    if (text) yield text;
  }
}

function modelLabel(p) {
  return p === 'gemini' ? `Gemini ${geminiModelName}` : `${compat[p].name} ${compat[p].model}`;
}

// 最近一次實際產生回答的模型（後台服務狀態顯示用，重啟後清空）
let lastUsed = null;

function markUsed(p) {
  lastUsed = { provider: p, model: modelLabel(p), fallback: p !== providers()[0], at: new Date().toISOString() };
}

// 依序嘗試各 LLM，前一個失敗（配額、逾時、連線錯誤）就換下一個；全部失敗丟出主力的錯誤
async function withFallback(label, run, { track = false } = {}) {
  let firstErr = null;
  for (const p of activeProviders()) {
    try {
      const result = await run(p);
      if (track) markUsed(p);
      return result;
    } catch (err) {
      firstErr = firstErr || err;
      console.warn(`${label}：${providerName(p)} 失敗（${err.message}）`);
    }
  }
  throw firstErr;
}

async function generateResponse(query, contextChunks, history = [], profile = null, lang = 'zh') {
  const text = await withFallback('回答', async (p) => {
    if (p !== 'gemini') return compatComplete(p, buildOpenAIMessages(history, query, contextChunks, profile, lang), 'answer');
    const contents = buildGeminiContents(history, query, contextChunks, profile, lang);
    const result = await retryOnTransient(() =>
      geminiModel.generateContent({ contents, systemInstruction: SYSTEM_PROMPT })
    );
    return result.response.text();
  }, { track: true });
  return splitClarify(text || '');
}

// 串流：還沒送出任何文字前失敗才換備援，送到一半斷掉就直接丟錯
async function* fallbackTextStream(query, contextChunks, history, profile, lang) {
  let firstErr = null;
  for (const p of activeProviders()) {
    let started = false;
    try {
      const stream = p !== 'gemini'
        ? compatTextStream(p, buildOpenAIMessages(history, query, contextChunks, profile, lang), 'answer')
        : geminiTextStream(query, contextChunks, history, profile, lang);
      for await (const text of stream) {
        if (!started) markUsed(p);
        started = true;
        yield text;
      }
      return;
    } catch (err) {
      if (started) throw err;
      firstErr = firstErr || err;
      console.warn(`串流回答：${providerName(p)} 失敗（${err.message}）`);
    }
  }
  throw firstErr;
}

async function* generateStreamingResponse(query, contextChunks, history = [], profile = null, lang = 'zh') {
  let held = '';
  let clarifyOptions = null;
  for await (const text of fallbackTextStream(query, contextChunks, history, profile, lang)) {
    if (clarifyOptions) continue;
    held += text;
    const r = processHeld(held);
    held = r.held;
    if (r.text) {
      yield { type: 'text', text: r.text };
    }
    if (r.clarify) {
      clarifyOptions = r.clarify;
      yield { type: 'clarify', options: r.clarify };
    }
  }
  if (!clarifyOptions && held) {
    yield { type: 'text', text: held };
  }
}

// 文件都是中文，沒有漢字的提問（英文、越南文等）要先翻成中文，關鍵字檢索才比對得到
function isForeignQuery(text) {
  return !/\p{Script=Han}/u.test(text);
}

async function rewriteQuery(history, query) {
  const foreign = isForeignQuery(query);
  const hasHistory = history && history.length > 0;
  if (!foreign && (!hasHistory || query.trim().length >= 20)) return query;

  const historyStr = hasHistory
    ? history
      .slice(-6)
      .map((m) => `${m.role === 'assistant' ? '客服' : '使用者'}：${m.content}`)
      .join('\n')
    : '（無）';
  const task = foreign
    ? '請將最新訊息改寫成一個獨立完整的繁體中文檢索查詢句子（結合歷史脈絡、保留原意）。最新訊息不是中文，請翻譯成台灣大專校院行政常用的說法（例如請假、學雜費、宿舍、選課、休學），學校、單位、法規名稱用中文正式名稱。'
    : '請將最新訊息改寫成一個獨立完整的檢索查詢句子（結合歷史脈絡、保留最新訊息原意）。如果最新訊息本身已是完整獨立的問題，直接原樣輸出。';
  const prompt = `以下是使用者的對話歷史與最新訊息。${task}只輸出改寫後的查詢文字，不要加任何說明。

對話歷史：
${historyStr}

最新訊息：${query}

改寫後的檢索查詢：`;

  try {
    const text = await withFallback('查詢改寫', async (p) => {
      if (p !== 'gemini') return compatComplete(p, [{ role: 'user', content: prompt }], 'rewrite');
      return (await geminiModel.generateContent(prompt)).response.text();
    }) || '';
    const cleaned = text.trim().replace(/^["'「」]/, '').replace(/["'「」]$/, '');
    return cleaned || query;
  } catch (err) {
    console.error('查詢改寫失敗，改用原始訊息檢索:', err.message);
    return query;
  }
}

function getLlmModelName() {
  return providers()
    .map((p) => (p === 'gemini' ? geminiModelName : p === 'openai' ? compat.openai.model : `地端 ${compat.local.model}`))
    .join(' → ');
}

// 後台服務狀態：主力／備援、地端是否連得到、最近一次實際回答的模型
// 雲端（OpenAI／Gemini）不主動測試，只回報是否已設定
async function getLlmStatus() {
  const list = await Promise.all(providers().map(async (p, i) => {
    const item = { provider: p, model: modelLabel(p), role: i === 0 ? 'primary' : 'backup' };
    if (p === 'openai') item.overLimit = isOverDailyLimit('openai');
    if (p === 'local') {
      item.url = compat.local.url;
      try {
        const headers = compat.local.apiKey ? { Authorization: `Bearer ${compat.local.apiKey}` } : {};
        // Open WebUI 的 /models 會逐一查詢後端，比 Ollama 直連慢，給 5 秒
        const res = await fetch(`${compat.local.url}/models`, { headers, signal: AbortSignal.timeout(5000) });
        item.reachable = res.ok;
        if (!res.ok) item.error = `HTTP ${res.status}`;
      } catch (err) {
        item.reachable = false;
        item.error = err.name === 'TimeoutError' ? '連線逾時' : err.cause?.code || err.message;
      }
    }
    return item;
  }));
  return { providers: list, lastUsed, primary: switchInfo('primary'), cloud: switchInfo('cloud') };
}

module.exports = {
  initLLM,
  setLlmSwitch,
  getLlmModelName,
  getLlmStatus,
  generateResponse,
  generateStreamingResponse,
  rewriteQuery,
  isQuotaError,
  isTransientError,
  parseOptions,
  splitClarify,
};
