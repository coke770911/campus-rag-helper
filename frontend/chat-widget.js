(function () {
  var scriptEl = document.currentScript;
  var baseURL = (scriptEl && scriptEl.getAttribute('data-api-base')) || window.CHAT_API_BASE || window.location.origin;

  if (!window.CHAT_API_BASE) window.CHAT_API_BASE = baseURL;

  if (!document.querySelector('link[href*="chat-widget.css"]')) {
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = baseURL + '/chat-widget.css';
    document.head.appendChild(link);
  }

  if (!document.getElementById('chat-widget-root')) {
    var root = document.createElement('div');
    root.id = 'chat-widget-root';
    document.body.appendChild(root);
  }

  const API_BASE = window.CHAT_API_BASE || window.location.origin;

  let sessionId = localStorage.getItem('chat_session_id');
  if (!sessionId) {
    sessionId = 'session_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
    localStorage.setItem('chat_session_id', sessionId);
  }

  let isOpen = false;
  let isTyping = false;
  let cooldownActive = false;

  // 介面語言：zh / en / vi，提問時一併送給後端（看不出提問語言時用它決定回答語言、錯誤訊息語言）
  const I18N = {
    zh: {
      title: '智慧服務小幫手',
      subtitle: '校園疑難雜症問答',
      language: '語言',
      clear: '清除對話紀錄',
      close: '關閉',
      welcomeTitle: '👋 歡迎使用{name}',
      welcomeText: '我可以幫您查詢法規內容、活動資訊等問題，請輸入您的問題。',
      placeholder: '輸入您的問題...',
      placeholderLocked: '請先選擇您的身分',
      currentProfile: '目前身分：',
      change: '切換',
      pickRole: '請選擇您的身分，我會依您適用的規定回答',
      pickDept: '請選擇您的系所',
      noDept: '不確定／不指定系所',
      cancel: '取消',
      back: '返回',
      ok: '確定',
      errorPrefix: '抱歉，發生錯誤：',
      requestFailed: '請求失敗',
      noReply: '未收到回覆',
      confirmClear: '確定要清除對話紀錄嗎？',
      roles: { student: '學生', teacher: '教師', staff: '職員', other: '其他（訪客、家長等）' },
    },
    en: {
      title: 'Smart Helper',
      subtitle: 'Your campus Q&A helper',
      language: 'Language',
      clear: 'Clear conversation',
      close: 'Close',
      welcomeTitle: '👋 Welcome to {name}',
      welcomeText: 'I can help you look up regulations, events and other campus information. Type your question below.',
      placeholder: 'Type your question...',
      placeholderLocked: 'Please select your role first',
      currentProfile: 'Role: ',
      change: 'Change',
      pickRole: 'Please select your role so I can answer based on the rules that apply to you',
      pickDept: 'Please select your department',
      noDept: 'Not sure / Not specified',
      cancel: 'Cancel',
      back: 'Back',
      ok: 'OK',
      errorPrefix: 'Sorry, something went wrong: ',
      requestFailed: 'Request failed',
      noReply: 'No response received',
      confirmClear: 'Clear the conversation history?',
      roles: { student: 'Student', teacher: 'Teacher', staff: 'Staff', other: 'Other (visitor, parent, etc.)' },
    },
    vi: {
      title: 'Smart Helper',
      subtitle: 'Hỏi đáp mọi thắc mắc trong trường',
      language: 'Ngôn ngữ',
      clear: 'Xóa lịch sử trò chuyện',
      close: 'Đóng',
      welcomeTitle: '👋 Chào mừng bạn đến với {name}',
      welcomeText: 'Tôi có thể giúp bạn tra cứu quy định, thông tin hoạt động và các vấn đề khác. Hãy nhập câu hỏi của bạn.',
      placeholder: 'Nhập câu hỏi của bạn...',
      placeholderLocked: 'Vui lòng chọn vai trò của bạn trước',
      currentProfile: 'Vai trò: ',
      change: 'Đổi',
      pickRole: 'Vui lòng chọn vai trò để tôi trả lời theo quy định áp dụng cho bạn',
      pickDept: 'Vui lòng chọn khoa của bạn',
      noDept: 'Không rõ / Không chỉ định khoa',
      cancel: 'Hủy',
      back: 'Quay lại',
      ok: 'Xác nhận',
      errorPrefix: 'Xin lỗi, đã xảy ra lỗi: ',
      requestFailed: 'Yêu cầu thất bại',
      noReply: 'Không nhận được phản hồi',
      confirmClear: 'Bạn có chắc muốn xóa lịch sử trò chuyện không?',
      roles: { student: 'Sinh viên', teacher: 'Giảng viên', staff: 'Nhân viên', other: 'Khác (khách, phụ huynh, v.v.)' },
    },
  };
  const LANG_OPTIONS = [
    ['zh', '中文'],
    ['en', 'English'],
    ['vi', 'Tiếng Việt'],
  ];

  // 語言選單用的國旗（內嵌 SVG：Windows 不支援國旗 emoji，只會顯示 TW／US 字母）
  function starPoints(cx, cy, n, outer, inner) {
    const pts = [];
    for (let i = 0; i < n * 2; i++) {
      const a = -Math.PI / 2 + (i * Math.PI) / n;
      const r = i % 2 ? inner : outer;
      pts.push(`${(cx + r * Math.cos(a)).toFixed(2)},${(cy + r * Math.sin(a)).toFixed(2)}`);
    }
    return pts.join(' ');
  }
  const FLAG_BODY = {
    // 中文：臺灣
    zh: `<rect width="30" height="20" fill="#fe0000"/><rect width="15" height="10" fill="#000095"/>
      <polygon points="${starPoints(7.5, 5, 12, 3.75, 2.1)}" fill="#fff"/>
      <circle cx="7.5" cy="5" r="2.1" fill="#000095"/><circle cx="7.5" cy="5" r="1.8" fill="#fff"/>`,
    // 英文：美國（星星在小尺寸看不出來，藍底只點綴幾顆）
    en: `<rect width="30" height="20" fill="#fff"/>
      ${Array.from({ length: 7 }, (_, i) => `<rect y="${(i * 40) / 13}" width="30" height="${20 / 13}" fill="#b22234"/>`).join('')}
      <rect width="12" height="${(20 * 7) / 13}" fill="#3c3b6e"/>
      ${[[2, 2], [6, 2], [10, 2], [4, 4.5], [8, 4.5], [2, 7], [6, 7], [10, 7], [4, 9.5], [8, 9.5]]
        .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="0.6" fill="#fff"/>`).join('')}`,
    // 越南文：越南
    vi: `<rect width="30" height="20" fill="#da251d"/>
      <polygon points="${starPoints(15, 10, 5, 6, 2.4)}" fill="#ff0"/>`,
  };
  function flagSvg(code) {
    return `<svg class="chat-flag" viewBox="0 0 30 20" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">${FLAG_BODY[code]}</svg>`;
  }

  // 第一次開啟依瀏覽器語言決定，之後記住使用者的選擇
  function detectLang() {
    try {
      const saved = localStorage.getItem('chat_lang');
      if (I18N[saved]) return saved;
    } catch (e) {
      // 無法讀取時改用瀏覽器語言
    }
    const nav = String(navigator.language || '').toLowerCase();
    if (nav.startsWith('vi')) return 'vi';
    if (nav.startsWith('en')) return 'en';
    return 'zh';
  }
  let lang = detectLang();

  function t(key) {
    return I18N[lang][key];
  }

  // 使用者身分：{ role: student|teacher|staff|other, departmentId, departmentName }，用來篩選適用的法規
  const ROLE_KEYS = ['student', 'teacher', 'staff', 'other'];
  let profile = null;
  try {
    profile = JSON.parse(localStorage.getItem('chat_profile') || 'null');
  } catch (e) {
    profile = null;
  }
  let departmentsCache = null;

  // 網站名稱由伺服器 .env 設定（GET /api/site）；讀取失敗就用上面的預設名稱
  async function loadSite() {
    try {
      const res = await fetch(`${API_BASE}/api/site`);
      if (!res.ok) return;
      const site = await res.json();
      LANG_OPTIONS.forEach(([code]) => {
        if (site.names && site.names[code]) I18N[code].title = String(site.names[code]);
      });
      applyLanguage();
    } catch (e) {
      // 網路異常時保留預設名稱
    }
  }

  function init() {
    const root = document.getElementById('chat-widget-root');
    if (!root) return;

    root.innerHTML = `
      <button class="chat-widget-btn" id="chat-toggle-btn">💬</button>
      <div class="chat-window" id="chat-window">
        <div class="chat-header">
          <div class="chat-header-info">
            <div class="chat-header-avatar">🤖</div>
            <div class="chat-header-text">
              <h3 id="chat-title"></h3>
              <p id="chat-subtitle"></p>
            </div>
          </div>
          <div class="chat-header-actions">
            <div class="chat-lang" id="chat-lang">
              <button type="button" class="chat-lang-btn" id="chat-lang-btn" aria-haspopup="true" aria-expanded="false"></button>
              <div class="chat-lang-menu" id="chat-lang-menu" role="menu" hidden>
                ${LANG_OPTIONS.map(([code, name]) => `<button type="button" class="chat-lang-item" role="menuitemradio" data-lang="${code}" lang="${code === 'zh' ? 'zh-TW' : code}">${flagSvg(code)}<span>${name}</span></button>`).join('')}
              </div>
            </div>
            <button class="chat-header-clear" id="chat-clear-btn">🗑</button>
            <button class="chat-header-close" id="chat-close-btn">✕</button>
          </div>
        </div>
        <div class="chat-profile-bar" id="chat-profile-bar"></div>
        <div class="chat-messages" id="chat-messages">
          ${welcomeHtml()}
        </div>
        <div class="chat-input-area">
          <textarea class="chat-input" id="chat-input" rows="1"></textarea>
          <button class="chat-send-btn" id="chat-send-btn">➤</button>
        </div>
      </div>
    `;

    bindEvents();
    applyLanguage();
    loadSite();
    loadHistory().then(() => {
      if (!profile) showProfilePicker();
    });

    // 行動裝置鍵盤彈出/收起、辭彙預測列、方向切換等高度變化時，自動捲動到最新
    if (typeof ResizeObserver !== 'undefined') {
      const messagesEl = document.getElementById('chat-messages');
      if (messagesEl) {
        new ResizeObserver(() => {
          if (isOpen) scrollToBottom();
        }).observe(messagesEl);
      }
    }
  }

  function welcomeHtml() {
    return `
      <div class="chat-welcome">
        <h4>${escapeHtml(t('welcomeTitle').replace('{name}', () => t('title')))}</h4>
        <p>${escapeHtml(t('welcomeText'))}</p>
      </div>`;
  }

  // 套用目前語言到所有介面文字；已有的對話內容不變
  function applyLanguage() {
    document.getElementById('chat-window').setAttribute('lang', lang === 'zh' ? 'zh-TW' : lang);
    document.getElementById('chat-title').textContent = t('title');
    document.getElementById('chat-subtitle').textContent = t('subtitle');
    const langBtn = document.getElementById('chat-lang-btn');
    const langName = LANG_OPTIONS.find(([code]) => code === lang)[1];
    langBtn.innerHTML = `${flagSvg(lang)}<span class="chat-lang-caret" aria-hidden="true">▾</span>`;
    langBtn.title = `${t('language')}：${langName}`;
    langBtn.setAttribute('aria-label', `${t('language')}：${langName}`);
    document.querySelectorAll('#chat-lang-menu .chat-lang-item').forEach((item) => {
      item.setAttribute('aria-checked', String(item.dataset.lang === lang));
    });
    document.getElementById('chat-clear-btn').title = t('clear');
    document.getElementById('chat-close-btn').title = t('close');
    const welcome = document.querySelector('#chat-messages .chat-welcome');
    if (welcome) welcome.outerHTML = welcomeHtml();
    renderProfileBar();
    setInputLocked(!profile);
    if (document.getElementById('chat-profile-picker')) showProfilePicker();
  }

  function setLang(code) {
    if (!I18N[code] || code === lang) return;
    lang = code;
    try {
      localStorage.setItem('chat_lang', code);
    } catch (e) {
      // 無法寫入時只在本次頁面有效
    }
    applyLanguage();
  }

  // 國旗語言選單：點國旗展開，點選項切換；點外面或按 Esc 收起
  function setLangMenuOpen(open) {
    const menu = document.getElementById('chat-lang-menu');
    const btn = document.getElementById('chat-lang-btn');
    if (!menu || !btn) return;
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) {
      const current = menu.querySelector('[aria-checked="true"]') || menu.querySelector('.chat-lang-item');
      if (current) current.focus();
    }
  }

  function bindLangMenu() {
    const wrap = document.getElementById('chat-lang');
    const btn = document.getElementById('chat-lang-btn');
    const menu = document.getElementById('chat-lang-menu');
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setLangMenuOpen(menu.hidden);
    });
    menu.addEventListener('click', (e) => {
      const item = e.target.closest('.chat-lang-item');
      if (!item) return;
      setLangMenuOpen(false);
      setLang(item.dataset.lang);
      btn.focus();
    });
    menu.addEventListener('keydown', (e) => {
      const items = [...menu.querySelectorAll('.chat-lang-item')];
      const i = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next].focus();
      }
    });
    document.addEventListener('click', (e) => {
      if (!menu.hidden && !wrap.contains(e.target)) setLangMenuOpen(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !menu.hidden) {
        setLangMenuOpen(false);
        btn.focus();
      }
    });
  }

  let sendGuard = false;

  function bindEvents() {
    document.getElementById('chat-toggle-btn').addEventListener('click', toggleChat);
    document.getElementById('chat-close-btn').addEventListener('click', toggleChat);
    document.getElementById('chat-clear-btn').addEventListener('click', clearHistory);
    bindLangMenu();

    const sendBtn = document.getElementById('chat-send-btn');
    sendBtn.addEventListener('click', () => sendMessage());
    sendBtn.addEventListener('touchend', (e) => {
      e.preventDefault();
      if (!sendGuard) {
        sendGuard = true;
        sendMessage();
        setTimeout(() => { sendGuard = false; }, 500);
      }
    });

    const input = document.getElementById('chat-input');
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });
    input.addEventListener('input', autoResize);
  }

  function toggleChat() {
    isOpen = !isOpen;
    const window = document.getElementById('chat-window');
    const btn = document.getElementById('chat-toggle-btn');

    if (isOpen) {
      window.classList.add('open');
      btn.classList.add('active');
      btn.textContent = '✕';
      setTimeout(() => { scrollToBottom(); document.getElementById('chat-input').focus(); }, 250);
    } else {
      window.classList.remove('open');
      btn.classList.remove('active');
      btn.textContent = '💬';
    }
  }

  function autoResize() {
    this.style.height = 'auto';
    this.style.height = Math.min(this.scrollHeight, 80) + 'px';
  }

  function profileText(p) {
    if (!p) return '';
    const role = t('roles')[p.role] || '';
    return p.departmentName ? `${role}・${p.departmentName}` : role;
  }

  function renderProfileBar() {
    const bar = document.getElementById('chat-profile-bar');
    if (!bar) return;
    if (!profile) {
      bar.style.display = 'none';
      return;
    }
    bar.style.display = '';
    bar.innerHTML = `<span>${escapeHtml(t('currentProfile'))}<strong>${escapeHtml(profileText(profile))}</strong></span>
      <button type="button" class="chat-profile-change" id="chat-profile-change">${escapeHtml(t('change'))}</button>`;
    document.getElementById('chat-profile-change').addEventListener('click', showProfilePicker);
  }

  function saveProfile(p) {
    profile = p;
    try {
      localStorage.setItem('chat_profile', JSON.stringify(p));
    } catch (e) {
      // 無法寫入時只在本次頁面有效
    }
    renderProfileBar();
    removeProfilePicker();
    setInputLocked(false);
  }

  async function loadDepartments() {
    if (departmentsCache) return departmentsCache;
    try {
      const res = await fetch(`${API_BASE}/api/chat/departments`);
      departmentsCache = res.ok ? await res.json() : [];
    } catch (e) {
      departmentsCache = [];
    }
    return departmentsCache;
  }

  function setInputLocked(locked) {
    const input = document.getElementById('chat-input');
    if (!input) return;
    input.disabled = locked;
    input.placeholder = locked ? t('placeholderLocked') : t('placeholder');
    document.getElementById('chat-send-btn').disabled = locked || isTyping || cooldownActive;
  }

  function removeProfilePicker() {
    const el = document.getElementById('chat-profile-picker');
    if (el) el.remove();
  }

  // 身分選擇卡：選學生且有系所清單時，再選系所
  function showProfilePicker() {
    removeProfilePicker();
    const messages = document.getElementById('chat-messages');
    const card = document.createElement('div');
    card.className = 'chat-profile-picker';
    card.id = 'chat-profile-picker';
    card.innerHTML = `
      <div class="chat-profile-title">${escapeHtml(t('pickRole'))}</div>
      <div class="chat-quick-replies chat-profile-roles"></div>`;
    const roles = card.querySelector('.chat-profile-roles');
    ROLE_KEYS.forEach((value) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chat-quick-reply-btn' + (profile && profile.role === value ? ' selected' : '');
      btn.textContent = t('roles')[value];
      btn.addEventListener('click', async () => {
        if (value !== 'student') {
          saveProfile({ role: value, departmentId: null, departmentName: null });
          return;
        }
        const depts = await loadDepartments();
        if (!depts.length) {
          saveProfile({ role: 'student', departmentId: null, departmentName: null });
          return;
        }
        showDepartmentSelect(card, depts);
      });
      roles.appendChild(btn);
    });
    if (profile) {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'chat-profile-cancel';
      cancel.textContent = t('cancel');
      cancel.addEventListener('click', removeProfilePicker);
      card.appendChild(cancel);
    } else {
      setInputLocked(true);
    }
    messages.appendChild(card);
    scrollToBottom();
  }

  function showDepartmentSelect(card, depts) {
    const current = profile && profile.role === 'student' ? profile.departmentId : '';
    card.innerHTML = `
      <div class="chat-profile-title">${escapeHtml(t('pickDept'))}</div>
      <select class="chat-profile-select" id="chat-dept-select">
        <option value="">${escapeHtml(t('noDept'))}</option>
        ${depts.map((d) => `<option value="${d.id}" ${d.id === current ? 'selected' : ''}>${escapeHtml(d.name)}</option>`).join('')}
      </select>
      <div class="chat-profile-actions">
        <button type="button" class="chat-profile-cancel" id="chat-dept-back">${escapeHtml(t('back'))}</button>
        <button type="button" class="chat-quick-reply-btn selected" id="chat-dept-ok">${escapeHtml(t('ok'))}</button>
      </div>`;
    card.querySelector('#chat-dept-back').addEventListener('click', showProfilePicker);
    card.querySelector('#chat-dept-ok').addEventListener('click', () => {
      const select = card.querySelector('#chat-dept-select');
      const dept = depts.find((d) => String(d.id) === select.value);
      saveProfile({ role: 'student', departmentId: dept ? dept.id : null, departmentName: dept ? dept.name : null });
    });
    scrollToBottom();
  }

  async function sendMessage(presetText) {
    const input = document.getElementById('chat-input');
    const message = (presetText || input.value).trim();
    if (!message || isTyping || cooldownActive) return;
    if (!profile) {
      showProfilePicker();
      return;
    }

    if (!presetText) {
      input.value = '';
      input.style.height = 'auto';
    }
    removeQuickReplies();

    appendMessage('user', message);
    showTyping();
    isTyping = true;
    document.getElementById('chat-send-btn').disabled = true;

    try {
      const res = await fetch(`${API_BASE}/api/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, message, profile, lang }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(data.error || t('requestFailed'));
        if (data.retryAfter) err.retryAfter = data.retryAfter;
        throw err;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let clarifyOptions = null;
      let msgEl = null;
      let bubbleEl = null;
      let buffer = '';
      let gotError = false;
      let rawText = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const raw = line.slice(6);
          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            continue;
          }

          // sources 事件只給後台紀錄用，聊天視窗不顯示引用資料
          if (data.type === 'clarify') {
            clarifyOptions = data.options;
          } else if (data.type === 'chunk') {
            if (!msgEl) {
              hideTyping();
              msgEl = createStreamMessage();
              bubbleEl = msgEl.querySelector('.msg-bubble');
            }
            rawText += data.text;
            const span = document.createElement('span');
            span.textContent = data.text;
            bubbleEl.appendChild(span);
            scrollToBottom();
          } else if (data.type === 'done') {
            if (data.sessionId) sessionId = data.sessionId;
            if (bubbleEl && rawText) {
              bubbleEl.innerHTML = parseMarkdown(rawText);
            }
          } else if (data.type === 'error') {
            gotError = true;
            hideTyping();
            appendMessage('assistant', `${t('errorPrefix')}${data.error}`);
          }
        }
      }

      if (msgEl && clarifyOptions && clarifyOptions.length > 0) {
        appendQuickReplies(bubbleEl, clarifyOptions);
        scrollToBottom();
      } else if (!msgEl && !gotError) {
        hideTyping();
        appendMessage('assistant', t('noReply'));
      }
    } catch (error) {
      hideTyping();
      if (error.retryAfter) {
        appendMessage('assistant', `⏳ ${error.message}`);
        startSendCooldown(error.retryAfter);
      } else {
        appendMessage('assistant', `${t('errorPrefix')}${error.message}`);
      }
    } finally {
      isTyping = false;
      if (!cooldownActive) {
        document.getElementById('chat-send-btn').disabled = false;
      }
      // 鍵盤動畫穩定後再捲動一次，確保最新回答可見
      scrollToBottom();
      setTimeout(scrollToBottom, 300);
    }
  }

  function startSendCooldown(seconds) {
    const btn = document.getElementById('chat-send-btn');
    if (!btn) return;
    cooldownActive = true;
    btn.disabled = true;
    btn.textContent = `${seconds}s`;
    let remain = seconds;
    const timer = setInterval(() => {
      remain--;
      if (remain <= 0) {
        clearInterval(timer);
        cooldownActive = false;
        btn.disabled = false;
        btn.textContent = '➤';
      } else {
        btn.textContent = `${remain}s`;
      }
    }, 1000);
  }

  function appendMessage(role, content) {
    const messages = document.getElementById('chat-messages');

    const welcome = messages.querySelector('.chat-welcome');
    if (welcome) welcome.remove();

    const avatar = role === 'user' ? '👤' : '🤖';
    const msgDiv = document.createElement('div');
    msgDiv.className = `chat-message ${role}`;
    const renderedContent = role === 'assistant' ? parseMarkdown(content) : escapeHtml(content);
    msgDiv.innerHTML = `
      <div class="msg-avatar">${avatar}</div>
      <div class="msg-bubble">${renderedContent}</div>
    `;

    messages.appendChild(msgDiv);
    scrollToBottom();
  }

  function showTyping() {
    const messages = document.getElementById('chat-messages');
    const typing = document.createElement('div');
    typing.className = 'chat-typing';
    typing.id = 'chat-typing';
    typing.innerHTML = '<span></span><span></span><span></span>';
    messages.appendChild(typing);
    scrollToBottom();
  }

  function hideTyping() {
    const typing = document.getElementById('chat-typing');
    if (typing) typing.remove();
  }

  function scrollToBottom() {
    requestAnimationFrame(() => {
      const messages = document.getElementById('chat-messages');
      if (messages) messages.scrollTop = messages.scrollHeight;
    });
  }

  function createStreamMessage() {
    const messages = document.getElementById('chat-messages');
    const welcome = messages.querySelector('.chat-welcome');
    if (welcome) welcome.remove();

    const msgDiv = document.createElement('div');
    msgDiv.className = 'chat-message assistant';
    msgDiv.innerHTML = `
      <div class="msg-avatar">🤖</div>
      <div class="msg-bubble"></div>
    `;
    messages.appendChild(msgDiv);
    scrollToBottom();
    return msgDiv;
  }

  function appendQuickReplies(msgEl, options) {
    removeQuickReplies();
    const container = document.createElement('div');
    container.className = 'chat-quick-replies';
    container.id = 'chat-quick-replies';
    options.forEach((opt) => {
      const btn = document.createElement('button');
      btn.className = 'chat-quick-reply-btn';
      btn.type = 'button';
      btn.textContent = opt;
      btn.addEventListener('click', () => {
        removeQuickReplies();
        sendMessage(opt);
      });
      container.appendChild(btn);
    });
    msgEl.appendChild(container);
  }

  function removeQuickReplies() {
    const existing = document.getElementById('chat-quick-replies');
    if (existing) existing.remove();
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  function parseInline(text) {
    return text
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  }

  // 聊天視窗不顯示來源：去掉 AI 自行加上的「[資料來源：…]」「（來源：…）」（含舊對話紀錄）
  const SOURCE_TAG = /[ \t]*[\[［【(（]\s*(?:資料)?(?:來源|出處)\s*[:：][^\]］】)）\n]*[\]］】)）]/g;
  const SOURCE_LINE = /^[ \t]*(?:[-*]\s*)?(?:\*\*)?(?:資料)?(?:來源|出處)(?:\*\*)?\s*[:：].*$/gm;

  function stripSources(text) {
    return String(text).replace(SOURCE_TAG, '').replace(SOURCE_LINE, '').replace(/\n{3,}/g, '\n\n').trim();
  }

  function parseMarkdown(text) {
    try {
      const safe = escapeHtml(stripSources(text));
      const lines = safe.split('\n');
      let html = '';
      let i = 0;

      while (i < lines.length) {
        const line = lines[i];

        const heading = line.match(/^(#{1,6})\s+(.*)$/);
        if (heading) {
          const level = heading[1].length;
          html += `<h${level}>${parseInline(heading[2])}</h${level}>`;
          i++;
          continue;
        }

        const ulMatch = line.match(/^\s*[-*]\s+(.*)$/);
        if (ulMatch) {
          const items = [];
          while (i < lines.length) {
            const m = lines[i].match(/^\s*[-*]\s+(.*)$/);
            if (m) { items.push(m[1]); i++; } else break;
          }
          html += `<ul>${items.map((it) => `<li>${parseInline(it)}</li>`).join('')}</ul>`;
          continue;
        }

        const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
        if (olMatch) {
          const items = [];
          while (i < lines.length) {
            const m = lines[i].match(/^\s*\d+\.\s+(.*)$/);
            if (m) { items.push(m[1]); i++; } else break;
          }
          html += `<ol>${items.map((it) => `<li>${parseInline(it)}</li>`).join('')}</ol>`;
          continue;
        }

        if (line.trim() === '') {
          i++;
          continue;
        }

        html += `<p>${parseInline(line.trim())}</p>`;
        i++;
      }

      return html;
    } catch (e) {
      return escapeHtml(String(text));
    }
  }

  async function clearHistory() {
    if (!confirm(t('confirmClear'))) return;

    try {
      await fetch(`${API_BASE}/api/chat/session?sessionId=${sessionId}`, {
        method: 'DELETE',
      });
    } catch (e) {
      // 即使 backend 失敗也繼續清除前端
    }

    sessionId = 'session_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
    localStorage.setItem('chat_session_id', sessionId);

    const messages = document.getElementById('chat-messages');
    messages.innerHTML = welcomeHtml();
    if (!profile) showProfilePicker();
  }

  async function loadHistory() {
    try {
      const res = await fetch(`${API_BASE}/api/chat/history?sessionId=${sessionId}`);
      if (!res.ok) return;

      const messages = await res.json();
      if (messages.length === 0) return;

      const chatMessages = document.getElementById('chat-messages');
      const welcome = chatMessages.querySelector('.chat-welcome');
      if (welcome) welcome.remove();

      messages.forEach((msg) => {
        appendMessage(msg.role, msg.content);
      });
      scrollToBottom();
    } catch (error) {
      // 靜默處理，不影響使用者體驗
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
