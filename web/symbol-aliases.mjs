// 同一檔證券在不同來源的不同寫法。讀取時一律換成右邊的統一代號，
// 持股、損益、曝險才不會把同一檔拆成兩筆（例：嘉信的 BRK/B 與 TD 搬帳留下的 BRKB）。
//
// 只在讀取時換，不改 Firestore 裡的原始資料：匯入的文件 ID 含原始代號，
// 改寫會讓下次匯入長出重複的一份。
// 每一條都要確認是同一檔才能加；配錯會把兩檔不同的股票合成一筆。
// sync/firestore_client.py 的 SYMBOL_ALIASES 必須跟這裡一致（tests/test_sync.py 會檢查）。
export const SYMBOL_ALIASES = {
  "US:BRKB": "BRK/B",
  // 嘉信持股頁寫 PBR/A（巴西石油 A 股 ADR），交易紀錄寫 PBRA
  "US:PBRA": "PBR/A",
  // EchoStar 2026-06-24 代號由 SATS 改為 ECHO，持股頁已是 ECHO
  "US:SATS": "ECHO",
  // Faraday Future 2025 年代號由 FFIE 改為 FFAI（嘉信兩者描述相同：FARADAY FUTURE INTELLIGE CLASS A）
  "US:FFIE": "FFAI",
};

export const canonicalSymbol = (market, symbol) => {
  const raw = String(symbol ?? "");
  return SYMBOL_ALIASES[market + ":" + raw] || raw;
};

// 統一代號底下所有寫法（含自己），查名稱、忽略清單時用。
export const symbolVariants = (market, symbol) => {
  const canonical = canonicalSymbol(market, symbol);
  const variants = new Set([canonical]);
  for (const [key, target] of Object.entries(SYMBOL_ALIASES)) {
    const [m, raw] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    if (m === market && target === canonical) variants.add(raw);
  }
  return [...variants];
};
