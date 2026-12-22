// 產業分類。App 的曝險頁與 MCP 連接器（mcp/）共用同一份，改這裡兩邊一起生效。
// key 一律用字串：像 "0050" 這種前導零的代號寫成數字會被當成八進位字面值，
// 在 module 的 strict mode 下會直接 SyntaxError。
// 產業：手動對照表優先，其次是同步腳本寫進共用 symbols 的自動分類（TWSE 產業別／Finnhub），都沒有才是「未分類」。
// Finnhub 不替 ETF 分產業，美股 ETF 靠名稱裡的「ETF」認出來。
export function resolveSector(symbol, autoSector, name = "") {
  return SECTORS[symbol] || autoSector || (/ETF\b/i.test(name || "") ? "ETF" : "未分類");
}

export const SECTORS = {
  "2330": "半導體",
  "2303": "半導體",
  "2454": "半導體",
  "3711": "半導體",
  "2317": "電子零組件",
  "2382": "電腦及週邊",
  "2412": "通信網路",
  "2881": "金融保險",
  "2882": "金融保險",
  "2884": "金融保險",
  "2891": "金融保險",
  "0050": "ETF",
  "0056": "ETF",
  "00878": "ETF",
  "006208": "ETF",
  "1301": "塑膠",
  "1303": "塑膠",
  "2002": "鋼鐵",
  "2603": "航運",
  "2609": "航運",
  "2615": "航運",
  "1216": "食品",
  "2207": "汽車",
  AAPL: "Technology",
  MSFT: "Technology",
  NVDA: "Technology",
  GOOGL: "Technology",
  AMZN: "Consumer",
  TSLA: "Consumer",
  META: "Technology",
  VOO: "ETF",
  SPY: "ETF",
  QQQ: "ETF",
  VTI: "ETF",
};

const US_ETFS = new Set(["VOO", "SPY", "QQQ", "VTI"]);

// 台股 ETF 代號都以 00 開頭（0050、00878、006208…），SECTORS 沒收錄的代號也適用
export const isEtf = (symbol, market) =>
  market === "TW" ? /^00/.test(symbol) : US_ETFS.has(symbol) || SECTORS[symbol] === "ETF";
