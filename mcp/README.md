# stock-journal MCP 連接器（唯讀）

讓 Claude（包含每週排程）用標準 OAuth 讀取你的持股與曝險，給配置調整建議。
部署在 Cloudflare Workers 免費方案，不需要服務帳戶金鑰，程式與設定檔裡沒有任何帳密。

**目前部署位置**：`https://stock-journal-mcp.andy-onedrive-connector.workers.dev/mcp`

## 它能做什麼

| 工具 | 內容 |
|---|---|
| `get_holdings` | 最新（或指定日期）快照的每檔持股：股數、成本、市值、未實現損益、產業、比重；現金、選擇權、匯率、總資產、資料完整度、各券商最後同步時間、距上次嘉信匯入天數 |
| `get_exposure` | 依個股／產業／幣別／市場／個股 vs ETF 的曝險比重，集中度（前 1/3/5 大、HHI、有效持股數），含現金的整體配置，槓桿 ETF 換算後的標的曝險，App 設定的配置目標與偏離 |
| `get_allocation_changes` | 跟 N 天前（預設 7 天）比：新建倉、加碼、減碼、出清與比重變化，附期間每日總資產 |

三個工具都標註為唯讀。連接器沒有任何寫入 Firestore 的程式路徑（`src/firebase.js` 只發 GET、`:runQuery`、`:batchGet`）。

資料來源是 `users/{uid}/assetSnapshots`：GitHub Actions 每個交易日用 App 同一套估值引擎寫入的快照，
所以數字跟 App 的「快照」頁一致。快照不完整時（`complete: false`、`issues`）會原樣回報，不會把缺值當零。

## 授權怎麼運作

```
Claude ──(1) 動態註冊 + OAuth 授權碼流程 (PKCE)──▶ 這個 Worker /authorize
                                                     │ (2) 你在頁面上登入 stock-journal 的帳號
                                                     │     密碼只在瀏覽器交給 Firebase，不會送到 Worker
                                                     ▼
                                    Worker 驗證 Firebase ID token、確認是允許的 UID
                                    把 Firebase refresh token 加密存進 OAuth grant
Claude ◀──(3) access token / refresh token──────────┘

Claude 呼叫工具 ──▶ Worker 用 refresh token 換短效 Firebase ID token
                   ──▶ 以「你本人」的身分讀 Firestore（firestore.rules 照樣生效）
```

- **為什麼不用服務帳戶**：服務帳戶繞過 `firestore.rules`，連接器一旦有漏洞就能讀寫所有人的資料。用你自己的 Firebase 身分，連接器最多只讀得到 App 本來就讓你讀的東西。
- **只交給 Claude**：`ALLOWED_REDIRECT_URIS` 只放 Claude 的 callback。動態註冊是開放的，這一層確保別人註冊的 client 拿不到授權。
- **只限擁有者**：`ALLOWED_UIDS` 留空時只允許 `web/firebase-config.js` 的 `OWNER_UID`（跟 `firestore.rules` 同一個）。
- **存放方式**：OAuth token 在 KV 裡只存雜湊；grant 內容（含 Firebase refresh token）以只有 Claude 持有的 token 才能解開的金鑰加密。
- **有效期**：access token 1 小時；refresh 採閒置制，每次使用往後延 45 天。每週排程有在跑就不會過期。

## 部署（一次）

需要 Node 22+ 與免費的 Cloudflare 帳號。

```sh
cd mcp
npm install
npx wrangler login      # 開瀏覽器登入 Cloudflare
npm run deploy          # 第一次會自動建立 OAUTH_KV，並印出網址
```

部署完會得到像 `https://stock-journal-mcp.<你的子網域>.workers.dev` 的網址。
建議把它填進 `wrangler.jsonc` 的 `PUBLIC_URL` 再 `npm run deploy` 一次（固定 token 的 audience）。

## 在 Claude 連線（一次）

1. Claude → 設定 → 連接器（Connectors）→ 新增自訂連接器（Add custom connector）
2. 名稱：`stock-journal`；URL：`https://stock-journal-mcp.andy-onedrive-connector.workers.dev/mcp`
3. 進階設定的 OAuth Client ID / Secret **留空**（會自動動態註冊）
4. 按「連線」→ 跳出的頁面輸入 stock-journal 的 Email 與密碼 →「登入並允許」

之後在每週排程的任務裡啟用這個連接器即可，例如：

> 用 stock-journal 連接器讀取我目前的持股、曝險，以及跟上週相比的配置變化。
> 先說明資料日期與完整度，再依集中度、產業與幣別分布給出具體的配置調整建議。

## 撤銷存取

- **只撤銷 Claude**：在 Claude 的連接器設定中斷開。
- **全部立即失效**：改 stock-journal 的密碼。Firebase 會讓所有 refresh token 失效，連接器下次呼叫就會失敗，要重新連線。

## 疑難排解

| 狀況 | 處理 |
|---|---|
| 工具回「找不到資產快照」 | 確認 GitHub Actions 的 Sync Trading Data 有成功跑完 `snapshot_sync.py` |
| 工具回「無法取得 Firebase 憑證」 | 改過密碼或帳號被停用，在 Claude 重新連線 |
| 登入頁出現 `auth/requests-from-referer-...-are-blocked` 或 `API_KEY_HTTP_REFERRER_BLOCKED` | Firebase API key 有網站限制：Google Cloud Console → API 和服務 → 憑證 → 該 Browser key，把 Worker 網址加入允許的參照網址 |
| 「不允許的 redirect URI」 | Claude 的 callback 網址有變動，把新網址加入 `ALLOWED_REDIRECT_URIS` |
| 「這個帳號沒有使用此連接器的權限」 | 登入的不是擁有者帳號；要開放其他人時把 UID 加入 `ALLOWED_UIDS` |

## 開發

```sh
npm test                                   # 純計算與工具測試（假資料、不連網）
npx wrangler dev                           # 本機跑完整 OAuth + MCP
npx wrangler dev test/workerd-harness.js   # 在 workerd 裡用假資料直接呼叫工具，不需登入
```

產業分類來自 `web/sectors.mjs`（App 曝險頁同一份），改那裡兩邊一起生效。
