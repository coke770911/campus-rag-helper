# 智慧服務小幫手（校園 RAG 問答系統）

上傳學校的法規、辦法、問答與活動文件後，學生、教師與職員就能在聊天視窗用口語提問，系統只根據這些文件回答。適合學校使用，改掉名稱與提示詞也能用在其他機構。

> 版本：v1.0.1

## 功能

- **聊天視窗**：一行 `<script>` 就能嵌入任何網頁；逐字串流回答；中文、英文、越南文介面
- **依身分回答**：使用者先選學生／教師／職員，學生可再選系所，只引用適用的規定；身分不明時先反問
- **混合檢索**：向量相似度加關鍵字（SQLite FTS5），以 RRF 合併排序
- **多種文件格式**：PDF、Word、Excel、PowerPoint、OpenDocument、HTML、EPUB、CSV、Markdown、JSON／JSONL 等
- **文件管理**：適用對象與系所標籤、到期日、重複文件判定、同名取代舊版
- **AI 備援**：OpenAI、Gemini 或自架模型（Ollama、Open WebUI 等 OpenAI 相容 API）可互為備援，後台可切換
- **管理後台**：系統總覽、token 用量與費用估算、對話紀錄、系統日誌、系所與帳號管理
- **登入防護**：scrypt 密碼雜湊、圖片驗證碼、失敗次數鎖定、固定失敗回應時間

## 快速開始

需要 Node.js 22.3 以上，以及 [Google AI Studio](https://aistudio.google.com/) 的 Gemini API 金鑰（文件向量化必填，也可用於回答）。

```bash
git clone https://github.com/coke770911/campus-rag-helper.git
cd campus-rag-helper/server
npm install
cp .env.example .env        # Windows：copy .env.example .env
```

編輯 `server/.env`，至少填入：

| 變數 | 說明 |
|------|------|
| `GEMINI_API_KEY` | Gemini API 金鑰 |
| `JWT_SECRET` | 登入簽章密鑰，至少 32 字隨機字串（產生指令寫在範本註解） |
| `SITE_NAME`、`ORG_NAME` | 小幫手名稱、學校名稱 |

建立第一位管理員（密碼至少 10 字，會在畫面上詢問），然後啟動：

```bash
npm run user -- admin --admin --name 管理員
npm start
```

- 聊天視窗：http://localhost:8020/chat-widget.html
- 管理後台：http://localhost:8020/admin.html

登入後台上傳文件就可以開始提問。`docs/RAG文件格式製作方式/` 有可直接上傳的範例，操作方式見[使用說明](docs/使用說明.md)。

> 文件內容與使用者的提問會送到你設定的 AI 服務（Gemini、OpenAI 或自架模型），請勿上傳機密或個人資料。

## 設定

完整參數與說明都在 [`server/.env.example`](server/.env.example)。常用項目：

| 變數 | 說明 |
|------|------|
| `SITE_NAME`／`SITE_NAME_EN`／`SITE_NAME_VI` | 小幫手的中文、英文、越南文名稱 |
| `ORG_NAME`、`SITE_LOGO` | 機構名稱、後台圖示文字（最多 3 字） |
| `OPENAI_API_KEY`、`OPENAI_LLM_MODEL` | 使用 OpenAI 回答（選填） |
| `GEMINI_LLM_MODEL` | Gemini 回答模型 |
| `LLM_API_URL`、`LLM_MODEL`、`LLM_API_KEY` | 自架模型（OpenAI 相容 API，選填） |
| `LLM_CLOUD`、`LLM_PRIMARY` | 雲端用哪一家、雲端或自架為主；後台手動切換後以後台為準 |
| `OPENAI_DAILY_TOKEN_LIMIT` | OpenAI 每日 token 上限，超過改用自架模型 |
| `CHAT_INTERVAL_SECONDS` | 每段對話的提問間隔（秒），避免濫用 |
| `CHAT_SESSION_IDLE_HOURS`、`LOG_RETENTION_DAYS` | 對話與日誌保留時間 |
| `ADMIN_ACCOUNTS` | 固定為管理員的帳號（選填） |
| `TRUST_PROXY` | 反向代理設定，預設只信任本機代理 |

日期與每日統計以台北時間（Asia/Taipei）計算。

## 帳號

- 帳號存在本機 SQLite，密碼以 scrypt 加鹽雜湊。管理員可在後台新增帳號、調整角色、重設密碼與刪除
- 使用者可在右上角變更自己的密碼，變更後其他裝置會被登出
- 忘記管理員密碼：在伺服器執行 `npm run user -- <帳號>` 重設

### 改接其他驗證系統

要接 LDAP、AD 或 SSO 時，改寫 `server/src/services/auth.js` 的 `authenticate(account, password)`：

- 成功回傳 `{ name, manageUnitName }`，帳密錯誤回傳 `null`，服務故障丟出例外（使用者會看到「服務暫時無法使用」）
- 登入流程以 `users` 表決定角色，所以外部帳號第一次登入成功時，要在 `authenticate()` 內把帳號寫入 `users`

## 嵌入其他網頁

在網頁的 `</body>` 前貼上這一行，網址換成你的伺服器：

```html
<script src="https://你的網址/chat-widget.js" data-api-base="https://你的網址"></script>
```

## 運作方式

```
提問（附身分、系所、語言）
  → 短句或外文先改寫成完整的中文檢索句
  → 依身分、系所與到期日排除不適用的段落
  → 向量前 30 段 + 關鍵字前 30 段，合併取前 5 段
  → 連同近 10 則對話交給 LLM，逐字回傳
```

## 身分與系所篩選

| 使用者 | 會用來回答的文件 |
|--------|------------------|
| 學生（已選系所） | 適用學生或全校通用，且「全校」或「包含該系」；本系文件優先 |
| 學生（未指定系所） | 適用學生或全校通用；各系文件不排除，回答會註明「此為〇〇系的規定」 |
| 教師／職員 | 適用該身分或全校通用（系所限定的文件不排除，回答會註明） |
| 其他（訪客、家長） | 不篩選，身分不明時 LLM 會先釐清 |

- 文件有兩個標籤：**適用對象**（學生／教師／職員／全校通用，可多選）與**適用系所**（不選 = 全校）
- 上傳時預設依檔名自動判斷（如「學生」「學則」→ 學生；「教師」「升等」「聘任」→ 教師；「職員」「人事」「差勤」→ 職員；「教職員」→ 教師＋職員；檔名含系所全名或簡稱 → 該系），也可取消自動判斷手動勾選
- 後台「文件管理」可依適用範圍篩選並修改標籤，**改標籤不需重建向量**，立即生效；未標記的文件視同全校通用
- 系所在後台「系所管理」維護（名稱、簡稱、是否在聊天視窗顯示）；已被文件使用的系所不能刪除，只能停用
- JSON / JSONL 單筆可帶 `對象`（或 `audience`）與 `系所`（或 `department`）欄位，例如 `{"問題":"…","答案":"…","對象":"學生","系所":"資管"}`，優先於文件標籤
- 既有文件批次標記：`cd server; node scripts/tag-documents.js`（`--dry-run` 預覽、`--all` 全部重新判斷），完成後重啟服務
- 法規 PDF 批次轉 Markdown：`cd server; node scripts/pdf-to-md.js <來源資料夾> <輸出資料夾>`（來源底下每個子資料夾為一個單位）。檔名改為法規簡稱（保留學生／教師／職員等關鍵字供自動判斷），每條或每點獨立成段、修正沿革移到文末，並產生 `清單.csv` 列出建議適用對象供上傳前檢查

## 支援的文件格式

| 類型 | 副檔名 | 處理方式 |
|------|--------|----------|
| 文件 | `.pdf` `.docx` `.odt` `.rtf` | 取全文後切片；PDF 先接回排版斷行；RTF 依 `nsicpg` 解碼（預設 Big5） |
| 純文字 | `.txt` `.md` | UTF-8 解碼失敗時自動改用 Big5 |
| 網頁 | `.html` `.htm` | 只取 `main` / `article` / `body` 內文，略過選單、頁首頁尾、script；表格保留成一列一行；依 `<meta charset>` 解碼 |
| 電子書 | `.epub` | 依 spine 順序，一章一個條目 |
| 試算表 | `.xlsx` `.csv` `.ods` | 第一列為表頭，每列轉成「表頭：值」，依約 700 字打包並帶工作表名稱；略過隱藏工作表，合併儲存格只取一次 |
| 簡報 | `.pptx` `.odp` | 一張投影片一個條目，講者備註接在後面 |
| 結構化 | `.json` `.jsonl` | JSON 陣列與 JSONL 每筆一個條目，取所有字串值 |

舊版 `.doc` / `.xls` / `.ppt` 不支援，請另存為新格式再上傳。掃描檔（純圖片 PDF）沒有文字層，需先 OCR。

最大上傳大小：100MB

## 專案結構

```
├── docs/                  # 使用說明與文件範本
├── frontend/              # 聊天視窗（chat-widget.*）與管理後台（admin.html）
└── server/
    ├── .env.example       # 設定範本
    ├── ecosystem.config.js  # PM2 設定（fork 模式）
    ├── scripts/
    │   ├── user.js            # 建立帳號、重設密碼
    │   ├── reembed.js         # 重建向量
    │   ├── tag-documents.js   # 依檔名批次標記適用對象
    │   └── pdf-to-md.js       # 法規 PDF 批次轉 Markdown
    └── src/
        ├── config/        # 資料庫、網站名稱
        ├── routes/        # chat、upload、admin API
        ├── services/      # 驗證、檢索、LLM、用量、清理
        └── utils/         # 各種文件格式解析
```

資料存在 `server/database/chat.db`，上傳的原始檔在 `server/uploads/`，都不進版控；備份時兩個都要備份。

## API

後台 API 都要帶 `X-Admin-Token` 標頭（由登入取得）。

| 方法 | 路徑 | 說明 |
|------|------|------|
| `GET` | `/api/health` | 健康檢查 |
| `GET` | `/api/site` | 網站與機構名稱 |
| `POST` | `/api/chat`、`/api/chat/stream` | 提問 `{ sessionId?, message, profile?, lang? }`，後者為 SSE 串流 |
| `GET` | `/api/chat/history?sessionId=` | 對話紀錄 |
| `DELETE` | `/api/chat/session?sessionId=` | 刪除對話 |
| `GET` | `/api/chat/departments` | 聊天視窗可選的系所 |
| `GET` | `/api/admin/captcha` | 登入驗證碼 |
| `POST` | `/api/admin/verify` | 登入 `{ account, password, captchaId, captcha }` |
| `PUT` | `/api/admin/me/password` | 變更自己的密碼 `{ currentPassword, newPassword }` |
| `GET` `POST` | `/api/admin/users` | 帳號清單、新增（管理員） |
| `PUT` | `/api/admin/users/:account/role`、`/password` | 調整角色、重設密碼（管理員） |
| `DELETE` | `/api/admin/users/:account` | 刪除帳號（管理員） |
| `POST` | `/api/upload` | 上傳文件（`file`、`originalName`，可選 `audience`、`departments`、`expiresAt`、`replace`） |
| `GET` | `/api/upload/documents` | 文件清單 |
| `PUT` | `/api/upload/documents/:id/tags` | 修改適用範圍與到期日 |
| `DELETE` | `/api/upload/documents/:id` | 刪除文件、索引與原始檔 |
| `GET` `POST` `PUT` `DELETE` | `/api/admin/departments[/:id]` | 系所管理（管理員） |
| `GET` | `/api/admin/status`、`/logs`、`/conversations` | 總覽、日誌、對話搜尋（管理員） |
| `PUT` | `/api/admin/llm-primary`、`/llm-cloud` | 切換 AI 模型（管理員） |

## 正式環境部署

```bash
cd server
npm install --omit=dev
pm2 start ecosystem.config.js
pm2 save
```

- **必須用 PM2 fork 模式**（已設定好）：`better-sqlite3` 是原生模組，記憶體內也有向量索引，cluster 模式無法使用
- 前面放反向代理（Nginx、Caddy、IIS ARR 等）並使用 HTTPS；代理要傳 `X-Forwarded-For`，上傳大小上限調到 100 MB，並關閉 SSE 的回應緩衝
- 代理不在同一台主機時，把它的位址填入 `TRUST_PROXY`，否則登入次數限制會把所有人算成同一個 IP
- 服務帳號需要 `database/`、`uploads/`、`logs/` 的寫入權限
- 更換 Embedding 模型或切片規則後要重建向量：`node scripts/reembed.js`（`--dry-run` 預覽、`--all` 全部重建），完成後重啟服務

## 授權

[MIT](LICENSE)

## 套件安全性

用 `npm audit` 檢查已知漏洞。`server/package.json` 的 `overrides` 把 `exceljs`、`html-to-text` 的底層套件換成修正版，請勿移除。
