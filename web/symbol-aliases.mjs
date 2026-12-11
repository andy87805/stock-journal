// 同一檔證券在不同來源的不同寫法。讀取時一律換成右邊的統一代號，
// 持股、損益、曝險才不會把同一檔拆成兩筆（例：嘉信的 BRK/B 與 TD 搬帳留下的 BRKB）。
//
// 只在讀取時換，不改 Firestore 裡的原始資料：匯入的文件 ID 含原始代號，
// 改寫會讓下次匯入長出重複的一份。
// 每一條都要確認是同一檔才能加；配錯會把兩檔不同的股票合成一筆。
// sync/firestore_client.py 的 SYMBOL_ALIASES 必須跟這裡一致（tests/test_sync.py 會檢查）。
export const SYMBOL_ALIASES = {
  "US:BRKB": "BRK/B",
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
