# Firestore 資料結構（PWA 與 Python 同步腳本共用，不可各自發明欄位）

collection 名稱與欄位皆固定如下，改動前先更新本檔案。

## 多使用者的資料位置

個人資料放在 `users/{uid}/` 底下，市場資料留在最上層共用：

| 位置 | collection | 為什麼 |
|---|---|---|
| `users/{uid}/` | `trades`、`positions`、`lots`、`realized`、`options`、`dividends`、`settings`、`syncMeta` | 個人資料，兩個帳號彼此讀不到（規則見 `firestore.rules`） |
| 最上層 | `quotes`、`symbols`、`fx`、`calendarEvents` | 市場資料不是個人資料。共用同一份可以省 API 額度，也不用為每個人重複抓同一檔 |
| 最上層 | `allowlist` | 開通名單，只有擁有者能改 |
| 最上層 | `users/{uid}` 本身 | profile（`email`、`lastSeenAt`）。同步腳本靠這個列出所有使用者 |

下面每個 collection 的段落只寫 document ID 與欄位，路徑前綴依上表。

存取的寫法（兩邊必須一致，不然會變成一邊寫得進去、另一邊查不到）：

| 端 | 個人資料 | 共用資料 |
|---|---|---|
| `web/app.js` | `myCol(name)` / `myDoc(name, id)` | `sharedCol(name)` / `sharedDoc(name, id)` |
| `sync/*.py` | `user_root(db)` 取得的 `root` | `db` 本身 |

`user_root()` 讀環境變數 `SYNC_USER_UID` 決定這次同步誰，**沒設定就直接失敗**。
不給預設值是故意的：預設值會讓 workflow 漏設時，把 A 的券商資料靜靜寫進 B 的帳號，
而畫面上看起來完全正常。

共用資料的同步（現價／名稱／匯率／行事曆）要涵蓋**所有**使用者的持股，
用 `all_user_roots(db)` 或 `scan_all_users(db, coll)`；只掃自己的會讓
另一個人的部位顯示未估值、或只有代號沒有名稱。

### 開通名單為什麼存在

註冊是開放的（登入頁就能註冊），所以「已登入」不等於「可以用」。
`allowlist/{email}` 存在才有任何讀寫權限，否則 App 顯示「尚未開通」。
少了這一層，任何人在公開網址上註冊就能耗用 Firebase 的免費額度。

| 欄位 | 型別 | 說明 |
|---|---|---|
| addedAt | string | ISO8601 |
| addedBy | string | 誰加的（擁有者的 email） |

## 為什麼有兩套資料來源

永豐 Shioaji **沒有**「原始每筆買賣」的 API。實測結論（見 `sync/shioaji_selftest.py`）：

- `list_trades()` 只回傳「透過 API 連線下的單」，在 App/網頁手動下的成交它看不到，永遠是 0 筆
- 能拿到的是券商**已經算好的結果**：`list_positions()`（庫存與均價）、`list_profit_loss()`（每次平倉的已實現損益）

所以資料分兩條路，前端讀取後正規化成同一種形狀再合併顯示：

| 來源 | collection | 誰算的 |
|---|---|---|
| 永豐同步 | `positions`、`realized` | 券商算好，直接存 |
| 手動輸入（美股等） | `trades` | 前端用移動平均法自己算 |

（以上都在 `users/{uid}/` 底下，見上一節）

---

## collection: `positions`
永豐目前庫存。document ID = `sinopac_{code}_{cond}`。

**每次同步要刪掉不存在的舊 doc**（賣光的部位必須消失），不能只 upsert。

| 欄位 | 型別 | 說明 |
|---|---|---|
| broker | string | `"sinopac"` |
| symbol | string | 股票代號，如 `"0050"` |
| market | string | `"TW"` |
| currency | string | `"TWD"` |
| shares | number? | 以 `list_positions(unit=Unit.Share).quantity` 回傳的精確股數；舊資料尚未同步時可缺漏 |
| lots | number? | 庫存股數除以 1000，可有小數；不可套用到其他明細集合的 lots |
| avgPrice | number | 每股平均成本（`price`） |
| lastPrice | number | 每股現價（`last_price`） |
| totalCost | number | 總成本 = `list_position_detail[].price` 之和（每筆是該批的**總額**不是單價） |
| marketValue | number | `totalCost + unrealizedPnl`，已扣預估賣出費用與稅。App 與快照顯示的市值不用它，一律用 `shares × lastPrice` |
| unrealizedPnl | number | 未實現損益（`pnl`，已含配息） |
| exDividends | number | 累計配息金額 = `list_position_detail[].ex_dividends` 之和 |
| earliestEntryDate | string | 最早一批的買進日 `YYYY-MM-DD` = `min(list_position_detail[].date)` |
| cond | string | `"Cash"` / `"MarginTrading"` / `"ShortSelling"` |
| syncedAt | string | ISO8601 |

> 股數使用 `shares`，不再從 `totalCost / avgPrice` 反推。舊庫存沒有 shares 時顯示未知，待同步補齊。
> 官方介面：https://sinotrade.github.io/tutor/accounting/position/

## collection: `realized`
永豐每一次平倉的已實現損益。document ID = `sinopac_{sellDate}_{dseq}`（`dseq` 實測唯一，加日期防跨年重複）。

歷史紀錄只增不刪，不需要清理。

| 欄位 | 型別 | 說明 |
|---|---|---|
| broker | string | `"sinopac"` |
| symbol | string | |
| market | string | `"TW"` |
| currency | string | `"TWD"` |
| sellDate | string | 平倉日 `YYYY-MM-DD`（`list_profit_loss.date`） |
| lots | number | 張數（零股為 0，同上） |
| sellPrice | number | 每股賣出價（`price`） |
| pnl | number | 已實現損益。**已扣手續費與稅，而且已經含配息**，見下方說明 |
| prRatio | number | 報酬率（`pr_ratio`）。原樣存。單位不明（可能是 % 也可能是小數），未經驗證前不要拿來運算或顯示 |
| entryCost | number | 進場總成本 = `list_profit_loss_detail[].cost` 之和。已用正式環境資料比對確認**等於 `buy_cost`（已扣配息、已含買進手續費）**，不是 `entry_cost` 毛額。例：0050 為 37939 而非 39300 |
| fee | number | `list_profit_loss_detail[].fee` 之和 |
| tax | number | `list_profit_loss_detail[].tax` 之和 |
| exDividendAmt | number | 持有期間配息 = `list_profit_loss_detail[].ex_dividend_amt` 之和。**只作獨立顯示，絕對不要加進 `pnl`** |

### `pnl` 已含配息（重要，別重複計算）

拿 `list_profit_loss_summary` 的實測數字驗證過，公式是：

```
buy_cost  = entry_cost + 買進手續費 − 期間配息
sell_cost = cover_cost − 賣出手續費 − 交易稅
pnl       = sell_cost − buy_cost
```

實測對照（五檔全部完全吻合）：

| 代號 | entry_cost | buy_cost | sell_cost | sell−buy | pnl |
|---|---|---|---|---|---|
| 0050 | 39300 | 37939 | 88436 | 50497 | 50497 |
| 0056 | 230197 | 142305 | 274452 | 132147 | 132147 |
| 00891 | 40050 | 24204 | 91249 | 67045 | 67045 |
| 2330 | 34450 | 32499 | 109863 | 77364 | 77364 |
| 00893 | 46060 | 46082 | 118174 | 72092 | 72092 |

0056 的 `buy_cost` 比 `entry_cost` 低 8.8 萬，就是配息抵減成本的結果；00893 沒配息，`buy_cost` 反而比 `entry_cost` 高 22 元（買進手續費）。

所以配息**已經反映在 `pnl` 裡**。前端把 `exDividendAmt` 當補充資訊單獨顯示，不加總、不列入年度股利。
| entryDate | string? | 加權平均進場日 `YYYY-MM-DD`，用 `cost` 對 `list_profit_loss_detail[].date` 加權 |
| holdingDays | number? | `sellDate - entryDate`。算不出 entryDate 時兩者都留空，**不要填假值** |
| dseq | string | 券商交易序號 |
| syncedAt | string | ISO8601 |

## collection: `lots`
逐筆**買進**紀錄。永豐雖然沒有成交明細 API，但兩個 detail API 其實帶著各批買進的日期與成本，
把它們存下來就能還原交易級別的買進紀錄（賣出看 `realized`）。

document ID = `sinopac_{status}_{symbol}_{tradeDate}_{key}`，`key` 取 `dseq`，
`dseq` 為空（庫存明細實測會是空字串）時用成本數值代替。

`status` 為 `"open"` 的是目前仍持有的批次，每次同步**整批覆蓋**（賣掉就該消失）；
`"closed"` 的是已平倉部位的進場批次，屬歷史紀錄只增不刪。

| 欄位 | 型別 | 說明 |
|---|---|---|
| broker | string | `"sinopac"` |
| symbol | string | |
| market | string | `"TW"` |
| currency | string | `"TWD"` |
| status | string | `"open"`（仍持有）\| `"closed"`（已平倉的進場批次） |
| tradeDate | string | 買進日 `YYYY-MM-DD` |
| lots | number | 張數，零股為 0（同其他 collection） |
| cost | number | 該批總成本（`list_position_detail[].price` 或 `list_profit_loss_detail[].cost`，都是總額不是單價） |
| unitPrice | number? | 每股價格。只有 `closed`（`list_profit_loss_detail[].price`）有，`open` 的明細沒給單價，留 null |
| fee | number | |
| exDividends | number | `open` 取 `ex_dividends`，`closed` 取 `ex_dividend_amt` |
| dseq | string | 券商序號，`open` 可能是空字串 |
| syncedAt | string | ISO8601 |

> 這個 collection 是「交易紀錄」頁的買進來源。它和 `positions` 的 `totalCost` 是同一批
> 明細加總出來的，數字應該一致；不一致就是同步有問題。

## collection: `trades`
手動輸入的買賣紀錄（美股等永豐同步不到的部分）。document ID = `{broker}_{externalId}`。

前端用**移動平均法**從這裡算出部位與已實現損益，再和 `positions` / `realized` 合併。

| 欄位 | 型別 | 說明 |
|---|---|---|
| broker | string | `"manual"` \| `"schwab"` |
| symbol | string | 台股純數字如 `"2330"`，美股 ticker 如 `"AAPL"` |
| market | string | `"TW"` \| `"US"` |
| side | string | `"buy"` \| `"sell"` |
| quantity | number | **股數**（不是張數） |
| price | number | 每股成交價 |
| fee | number | 手續費 |
| tax | number | 交易稅 |
| currency | string | `"TWD"` \| `"USD"` |
| tradeDate | string | ISO8601 |
| externalId | string | 防重複用 |
| note | string? | 使用者筆記，同步腳本一律不可覆寫此欄位 |
| syncedAt | string | ISO8601 |

## collection: `quotes`
現價。document ID = `{market}:{symbol}`，例如 `TW:2330`。

永豐同步時會自動從 `list_positions.last_price` 寫入，**使用者不需要手動填**。
手動輸入的美股部位沒有自動來源，PWA 允許手填（沒有免費且允許瀏覽器直連的行情 API）。

| 欄位 | 型別 | 說明 |
|---|---|---|
| symbol | string | |
| market | string | |
| price | number | 每股現價 |
| source | string | `"sinopac"` \| `"manual"` |
| updatedAt | string | ISO8601 |

## collection: `symbols`

共用，document ID 為 `{market}:{symbol}`（斜線換成 `-`）。`name`、`source`、`updatedAt`；產業分類另有 `sector`、`sectorSource`（twse｜finnhub）、`sectorUpdatedAt`。
台股產業取 TWSE 上市公司基本資料的產業別（00 開頭標為 ETF），美股取 Finnhub `finnhubIndustry`，只補 `web/sectors.mjs` 手動表沒列的代號；抓不到就不寫，顯示「未分類」。

## collection: `options`
選擇權合約。資料來自 Schwab 網站匯出的 JSON（API 走不通，見 SETUP.md）。
document ID = `schwab_{underlying}_{expiry}_{strike}_{kind}`。

一個合約一份 doc，開倉與結束都記在同一份，不是每個事件一列。

| 欄位 | 型別 | 說明 |
|---|---|---|
| broker | string | `"schwab"` |
| underlying | string | 標的代號，例如 `"TSLL"` |
| market | string | `"US"` |
| currency | string | `"USD"` |
| kind | string | `"P"`（賣權）\| `"C"`（買權） |
| side | string | `"short"`（Sell to Open）\| `"long"`（Buy to Open） |
| strike | number | 履約價 |
| expiry | string | 到期日 `YYYY-MM-DD` |
| contracts | number | 口數 |
| openDate | string | 開倉日 `YYYY-MM-DD` |
| premium | number | 開倉收付的淨額（`Amount`，賣方為正、買方為負，已含手續費） |
| fee | number | `Fees & Comm` |
| status | string | `"open"` \| `"expired"` \| `"assigned"` \| `"closed"` |
| closeDate | string? | 到期/指派/平倉日 |
| realizedPnl | number? | 已結束才有。到期作廢的賣方＝權利金全額；被指派＝權利金全額（標的成本由對應的股票買賣紀錄承擔） |
| note | string? | 使用者筆記，匯入不可覆寫 |
| syncedAt | string | ISO8601 |

### 已驗證的語意（照實際匯出檔確認過，不要憑猜改）

- **被指派時，標的的買賣另外有一筆 `Buy`/`Sell` 紀錄**。實測：SPCX 賣權 1 口被指派 → 同日有 `Buy 100 股 @ $135.00`；TSLL 賣權 3 口 → `Buy 300 股 @ $18.00`。
  所以標的成本走一般交易紀錄即可，**選擇權這邊只認列權利金，不要再自己合成一筆股票買進**，否則成本會重複計算。
- `Expired` / `Assigned` 那一列**沒有 `Price` 也沒有 `Amount`**，權利金只在開倉那一列。
- 合約代號格式 `{標的} {MM/DD/YYYY} {履約價} {C|P}`。實測有一筆 `Assigned` 的 `Symbol` 是空字串，
  合約資訊在 `Description`（`5 TSLL1 12/19/2025 22.00 C`），要有從 Description 解析的退路。
- `Expired Rights`（代號像 `29415C127`）是**認購權證到期**不是選擇權，不要塞進這個 collection。

## collection: `settings`
使用者層級的設定，各自獨立。目前只有一份 document：`users/{uid}/settings/import`。

| 欄位 | 型別 | 說明 |
|---|---|---|
| ignoredSymbols | string[] | 匯入時要跳過的代號（美股用 ticker，台股用代號） |
| updatedAt | string | ISO8601 |

### 為什麼需要忽略清單

嘉信匯出檔是**整段歷史**，每次匯出都包含全部紀錄。使用者刪掉某檔的紀錄後，
下次匯入又會原封不動長回來——刪除必須是持久的，所以刪掉整檔時把代號寫進這份清單，
`parseSchwabExport()` 與 `quotes_sync.py` 都會跳過它。

忽略清單是各自的：A 刪掉某一檔，不該讓還持有它的 B 也抓不到現價，
所以 `quotes_sync.py` 只跳過「所有人都忽略」的代號。

## collection: `fx`
匯率。document ID = `{base}{quote}`，例如 `USDTWD`。由 `sync/fx_sync.py` 每日更新。

總覽的加總需要把美股部位換算成台幣，前端不自己抓匯率（瀏覽器直連有 CORS 與離線問題），
一律讀這裡。**沒有匯率時前端不可以自己假設一個數字**，要退回分幣別各自顯示。

| 欄位 | 型別 | 說明 |
|---|---|---|
| base | string | `"USD"` |
| quote | string | `"TWD"` |
| rate | number | 1 base = 多少 quote |
| source | string | 資料來源網域，方便日後追查 |
| updatedAt | string | ISO8601 |

## collection: `dividends`
股利與利息。來源有兩個：使用者手動輸入，以及嘉信匯出檔匯入。
永豐**沒有**股利查詢 API，台股的配息改用 `positions.exDividends`
與 `realized.exDividendAmt`（累計金額，沒有發放日期）呈現。

| 欄位 | 型別 | 說明 |
|---|---|---|
| broker | string | `"manual"` \| `"schwab"` |
| symbol | string | 現金利息之類沒有代號的填 `"(現金)"` |
| market | string | |
| currency | string | |
| amount | number | 實收金額。**稅費是負數**，見下方 |
| kind | string | `"dividend"`（股利）\| `"interest"`（利息）\| `"tax"`（稅費） |
| shares | number? | |
| payDate | string | ISO8601 |
| externalId | string | |
| syncedAt | string | |

### 稅費為什麼存成負數的股利

嘉信的 NRA 扣繳稅、ADR 管理費這類扣款是獨立的一列，日期常常跟對應的股利對不起來，
硬要配對很脆弱。改成用 `kind: "tax"` 加負數金額存進同一個 collection，
**加總時自然就是淨額**，畫面也能分開列出來。不要另外再去扣一次，會變成扣兩遍。

## collection: `calendarEvents`
| 欄位 | 型別 | 說明 |
|---|---|---|
| symbol | string | |
| market | string | |
| type | string | `"exDividend"` \| `"earnings"` |
| eventDate | string | `YYYY-MM-DD`。**寫入前一定要正規化**：TWSE 開放資料可能給民國年（`1150915`、`115/09/15`）或 `20260915`，原樣寫進去會讓前端解析與提醒信的字串範圍查詢全部失效。`calendar_sync.py` 的 `normalize_date()` 負責轉換，轉不出來就跳過該筆 |
| note | string? | |

## collection: `syncMeta`
document ID = broker 名稱（`"sinopac"` / `"schwab"` / `"calendar"`）。

| 欄位 | 型別 | 說明 |
|---|---|---|
| lastSyncAt | string | ISO8601 |
| lastSuccess | boolean | |
| lastError | string? | |

---

## 前端計算（不落地）

- **手動交易的部位與已實現損益**：用移動平均法從 `trades` 即時算，不寫回 Firestore
- **勝率 / 盈虧比**：`realized` 加上手動交易算出的平倉紀錄，一起統計
- **平均持有天數**：只採計有 `holdingDays` 的 `realized` 紀錄與手動交易，算不出來的不列入分母
- **曝險比例**：`positions.marketValue` 加上手動部位的市值，**不同幣別不換算匯率**，分開檢視

## 認證

- Python 端：Firebase Admin SDK + 服務帳戶（`FIREBASE_SERVICE_ACCOUNT`，接受 base64 或原始 JSON），完全繞過 Security Rules
- PWA 端：Firebase Auth Email/Password，可自行註冊；擁有者或已驗證信箱且列於 allowlist 的帳號才能使用。個人集合位於 users/{uid}，僅本人可讀寫；市場行情為共用唯讀資料。
- MCP 連接器（`mcp/`）：不用服務帳戶。OAuth 授權時以使用者本人的 Firebase refresh token 換 ID token 讀 Firestore，照樣受 Security Rules 限制；只讀 `assetSnapshots`、`syncMeta`、`symbols`、`importRuns`（嘉信匯入時間）、`settings/targets`（配置目標），沒有寫入路徑。

## 2026-09-17 目前版本補充（優先於下方舊版快照說明）

- `users/{uid}/optionMarks/{optionId}`：amount（USD 整筆剩餘部位市值；買方非負、賣方負債非正）、currency、identity、asOf、confirmed、source=manual。identity 是合約規格、剩餘口數及原始交易事件的 canonical JSON。僅同一台灣日期、原合約未變且未過到期日有效；不可拿權利金充當現價。
- assetSnapshots schemaVersion=3：新增 options（id/currency/marketValue）、optionValueTwd、benchmarks。完整時 totalAssetsTwd=knownHoldingsValueTwd+cashValueTwd+optionValueTwd，負選擇權市值會扣除；資料不完整仍為 null。
- benchmarks 為 SPY、0050，各存 price/currency/priceAt/source/returnType=price-only/valueTwd。使用原始行情時間，最長四日內有效。無行情不寫入該點，不能視為零報酬。歷史快照不回填，行情來源非官方 Yahoo 介面可能失效。
- cashflows 新增 fxRate：TWD=1；USD 需使用者填入交易當日 1 USD 的台幣匯率。舊資料缺匯率會阻止該期間績效，可作廢後重新登錄，不回填今日匯率。
- `users/{uid}/reconciliationBaselines/{autoId}`：symbol/market/currency/shares/cost/pnl/asOf/recordedAt/source=manual-broker-statement；comparison 保存 appAt、metrics（broker/app/delta）與 warning。沒有唯一 App 部位時比較值 null，不推定零庫存。明確顯示不同估值時點，數值相同不自動判定對帳完成。
- performanceReport 僅處理使用者確認完整外部現金流且起迄／中間快照均完整的期間。以日末權重連結 Modified Dietz，並由調整後指數計算觀測點最大回撤；不宣稱精確 TWR 或盤中回撤。起日現金流已包含於起日資產，區間採 (起日, 迄日]。日期型流量與非收盤快照造成近似誤差。
- 個人備份新增 optionMarks、reconciliationBaselines；不改共用行情或其他使用者資料。

# 2026-09-16 個人操作紀錄補充

- `users/{uid}/settings/cashBalance`：balances（TWD/USD 為明確數字，可負數；twdSource 為 sinopac 時 TWD 可為 null；usdSource 為 schwab 時 USD 可為 null）、confirmed:true、asOf（ISO8601）、source:manual、twdSource（manual｜sinopac）、usdSource（manual｜schwab）。表示使用者確認的投資帳戶整體淨現金。手動數字最多沿用 31 天，且確認日（台北日期）之後該幣別只要有交易、配息、已實現、選擇權或未作廢的入出金就不再沿用；twdSource=sinopac 時台幣改用 `brokerCash/sinopac` 4 天內的淨額；usdSource=schwab 時美元改用 `brokerPositions/schwab` 的 cash，最多 31 天，且持股檔匯出日（美東日期）當天或之後有美元交易、配息、選擇權或入出金就不採用。任一幣別無可用數字時快照標為不完整，不以 0 代替。
- `users/{uid}/brokerCash/sinopac`：由 `shioaji_sync.py` 寫入的永豐交割戶現金：currency:TWD、accBalance（交割戶餘額）、settlements（[{date, amount, T}]）、pending（T≥1 待交割合計）、net（accBalance + pending）、balanceDate、asOf、source:shioaji。待交割金額正數為應收、負數為應付（尚未以真實帳戶驗證，第一次使用請與券商 App 核對）。查詢失敗不寫入，同步狀態標為 partial。
- `users/{uid}/settings/targets`：配置目標。currency（{TWD, USD} 百分比，加總 100，或 null）、assetClass（{ETF, 個股}，同上）、maxSymbolPct（單檔上限，可為 null）、tolerancePct（容許偏離，預設 5）、updatedAt。分母為持股市值（不含現金、選擇權）；App 曝險頁與連接器 get_exposure 讀取。
- `users/{uid}/brokerPositions/schwab`：使用者匯入的嘉信持股頁 CSV（Accounts → Positions → Export），只當對照。source:schwab-positions-csv、asOf（ISO8601）、asOfDate（美東日期）、asOfTime（美東 HH:MM）、accounts（區段數）、holdings（[{symbol（canonical）, brokerSymbol, description, quantity, price, marketValue, costBasis, assetType}]，"--" 存 null）、optionRows、cash（Cash & Cash Investments，USD）、total、importedAt。不存帳號號碼。
- `users/{uid}/corporateActions/{id}`：使用者確認的分拆成本分攤（定義在 `web/corporate-actions.mjs` 的 SPINOFFS，目前只有 `CMCSA-VSNT-2026-01-02`，每 25 股配 1 股）。parentBasisPct（舊股保留的成本比例 %，0–100 不含端點）、cashInLieu（不足一股的現金 USD，可為 null）、confirmed（true 才套用）、confirmedAt。由持股檔自動算出時另有 parentBasisSource:schwab-positions、parentBasisAsOf；零股現金待交易紀錄 JSON 帶入前 confirmed:false，帶入時加 cashInLieuSource:schwab-json、confirmedBy。確認後記帳引擎把舊股成本乘上比例、新股以剩餘成本「買進」、零股以現金「賣出」；App、快照與同步腳本共用，未確認時舊股照舊隔離。
- 快照 schemaVersion=2 新增 cashValueTwd；cash 為確認原文檔或 null。complete=true 且所有來源可估值時 totalAssetsTwd=knownHoldingsValueTwd+cashValueTwd，否則 null；不是報酬率。

- `users/{uid}/cashflows/{autoId}`：date（YYYY-MM-DD）、currency（TWD/USD）、direction（deposit/withdrawal）、amount（正數，最多兩位小數）、note、source（manual）、status（active/void）、createdAt，作廢追加 voidedAt。表示投資帳戶整體外部現金流，非券商間內部轉帳，非現金餘額。

- `users/{uid}/assetSnapshots/{YYYY-MM-DD}`：`date`（台灣日期）、`capturedAt`、`schemaVersion:1`、`holdings`（symbol/market/currency/broker/shares/cost/marketValue/pnl/priceAt）、`fx`、`knownHoldingsValueTwd`、`holdingsComplete`、`issues`。目前 `cash:null`、`totalAssetsTwd:null`、`complete:false`，不可當完整資產或報酬率。同日取最後同步，不回填歷史。

- 新版 `importRuns.journalVersion: 1` 保存 `changes/{index}`：`collection`、`sourceId`、`before`（原文檔或 null）、`after`（本次寫入後文檔）、`reverted`。每批 25 份原文檔與變更備份於同一 transaction 寫入，屬個人財務資料，不對外公開。
- 撤銷狀態新增 `undoing`、`undo_partial`、`undone`，選填 `undoneAt`／`undoError`。核對目前資料與 after 完全一致才還原 before 或刪除本次新增項；每批原子化，不承諾跨批次一次完成。舊版无 journalVersion 紀錄不能撤銷。

- `users/{uid}/trash/{autoId}`：`collection: "trades"`、`sourceId`、`data`（刪除前原文檔）、`deletedAt`（ISO8601）。備份與刪除同一 transaction；還原不覆蓋已存在文檔。無自動清空。
- `users/{uid}/importRuns/{autoId}`：`filename`、`source`、`sourceRows`、`anomalyRows`、`skippedRows`、`status`（running/completed/interrupted）、`startedAt`、選填 `endedAt`、`confirmed`、選填 `totalWrites`、選填 `audit`（existingRecords/newRecords/optionDocuments/nameDocuments）。僅新版使用者确认的匯入，不含原始檔內容，不提供撤銷依據。
- `confirmed` 是已收到成功回應的文件寫入筆數，不等同新增成交筆數；running 可能是頁面關閉或最後狀態未寫回。既有筆數僅核對相同 ID 的交易與股利。
