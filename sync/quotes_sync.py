"""更新 Firestore `quotes` 的美股現價。

台股現價由 shioaji_sync.py 從券商庫存直接帶出來，美股沒有券商 API 可用
（嘉信開發者平台申請不到），所以另外抓。前端不自己抓是因為瀏覽器直連這些
端點會被 CORS 擋掉，離線時也拿不到。

主要來源是 Yahoo 的行情端點，免 API key。它是非官方介面，壞掉的話用 Finnhub
（已經有 FINNHUB_API_KEY）當備援。兩個都失敗就跳過那一檔，讓前端顯示「未估值」，
不要拿舊價或猜的數字充數。
"""
import argparse
import re
import json
import os
import sys
import time
from datetime import datetime, timezone

import requests

BROKER = "quotes"
MARKET = "US"
YAHOO_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
FINNHUB_URL = "https://finnhub.io/api/v1/quote"
UA = {"User-Agent": "Mozilla/5.0 (compatible; stock-journal/1.0)"}


# 券商與 Yahoo 對同一檔的寫法不一致。每一條都要查證是同一家公司才能加，
# 配錯就是把別人的股價填到你的部位上，而畫面看起來完全正常。
# 查不到又沒把握的就別配，讓它維持「未估值」，或在 App 裡手動填。
YAHOO_ALIASES = {
    "BRKB": "BRK-B",
    "PBRA": "PBR-A",
    # EchoStar 於 2026-06-24 正式把代號由 SATS 改為 ECHO，Yahoo 上 ECHO 的公司名
    # 確認是 EchoStar Corporation（不是同名的 Echo Global Logistics）
    "SATS": "ECHO",
}


def yahoo_symbol(symbol: str) -> str:
    """Yahoo 的 B 股寫法是 BRK-B，券商可能給 BRK/B 或 BRKB。"""
    return YAHOO_ALIASES.get(symbol, symbol.replace("/", "-"))


def fetch_yahoo(symbol: str):
    resp = requests.get(
        YAHOO_URL.format(symbol=yahoo_symbol(symbol)),
        params={"interval": "1d", "range": "1d"},
        headers=UA,
        timeout=20,
    )
    resp.raise_for_status()
    meta = resp.json()["chart"]["result"][0]["meta"]
    price = meta.get("regularMarketPrice")
    return float(price) if price else None


def finnhub_symbol(symbol: str) -> str:
    """Finnhub 的 B 股寫法是 BRK.B，跟 Yahoo 的 BRK-B 不同。"""
    return yahoo_symbol(symbol).replace("-", ".")


def fetch_finnhub(symbol: str, api_key: str):
    resp = requests.get(
        FINNHUB_URL,
        params={"symbol": finnhub_symbol(symbol), "token": api_key},
        timeout=20,
    )
    resp.raise_for_status()
    price = resp.json().get("c")
    return float(price) if price else None


CUSIP = re.compile(r"^[0-9][0-9A-Z]{7}[0-9]$")


def is_cusip(symbol):
    """9 碼 CUSIP 是美國債券、定存單：Yahoo 與 Finnhub 都沒有報價，抓了只會每次都算成失敗。
    這類部位在 App 以成本估值；和前端 guessMarket 用同一個格式判斷。"""
    return bool(CUSIP.match(str(symbol or "").strip().upper()))


def collect_us_symbols(db):
    """現價是共用資料，要涵蓋所有使用者的持股，不然另一個人的部位會顯示未估值。

    只抓目前仍持有的代號（held_symbols 用 App 的記帳引擎判斷）；算不出來時退回
    「交易紀錄出現過的所有代號」，寧可多抓不要漏抓。

    忽略清單是各自的：A 刪掉某一檔，不該讓還持有它的 B 也沒有現價可用。
    所以只有「所有人都忽略」的代號才真的跳過。
    """
    from firestore_client import all_user_roots
    from held_symbols import held_symbols_all_users

    held = held_symbols_all_users(db)
    if held is not None:
        return sorted(symbol for market, symbol in held if market == MARKET and not is_cusip(symbol))
    print("[quotes_sync] 無法判斷目前持股，改抓所有交易過的代號")

    symbols = set()
    for root in all_user_roots(db):
        settings = root.collection("settings").document("import").get()
        ignored = set((settings.to_dict() or {}).get("ignoredSymbols", []) if settings.exists else [])
        for doc in root.collection("trades").stream():
            d = doc.to_dict()
            if d.get("market") == MARKET and d.get("symbol") and d["symbol"] not in ignored and not is_cusip(d["symbol"]):
                symbols.add(d["symbol"])
    return sorted(symbols)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true", help="不連 Firestore，抓幾檔樣本示範")
    parser.add_argument("--delay", type=float, default=0.2, help="每檔之間的間隔秒數")
    args = parser.parse_args()

    if args.dry_run:
        for s in ["AAPL", "TSLA", "BRK/B"]:
            try:
                print(f"  {s}: {fetch_yahoo(s)}")
            except Exception as exc:
                print(f"  {s}: 失敗 {type(exc).__name__}")
        return

    from firestore_client import init_firestore, set_sync_meta_all, upsert_quote

    db = init_firestore()
    try:
        finnhub_key = os.environ.get("FINNHUB_API_KEY", "")
        symbols = collect_us_symbols(db)
        print(f"[quotes_sync] 美股代號 {len(symbols)} 檔")

        ok = 0
        failed = []
        for symbol in symbols:
            price = None
            source = "yahoo"
            try:
                price = fetch_yahoo(symbol)
            except Exception:
                price = None
            if not price and finnhub_key:
                try:
                    price = fetch_finnhub(symbol, finnhub_key)
                    source = "finnhub"
                except Exception:
                    price = None
            if price:
                upsert_quote(db, MARKET, symbol, price, source)
                ok += 1
            else:
                failed.append(symbol)
            time.sleep(args.delay)

        print(f"[quotes_sync] 寫入 {ok} 檔現價")
        if failed:
            # 抓不到就讓前端顯示「未估值」，不要拿舊價充數
            # 日誌是公開的，只印檔數；哪幾檔在 App 的「更多」看得到
            print(f"[quotes_sync] {len(failed)} 檔抓不到現價（維持未估值）")
        set_sync_meta_all(db, BROKER, True,
                          f"{len(failed)} 檔報價未更新，請檢查報價時間" if failed else None,
                          status="partial" if failed else "success")
        if symbols and not ok:
            raise RuntimeError("全部報價來源失敗，未更新任何報價")
    except Exception as exc:
        set_sync_meta_all(db, BROKER, False, f"{type(exc).__name__}: {exc}")
        raise


if __name__ == "__main__":
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    main()
