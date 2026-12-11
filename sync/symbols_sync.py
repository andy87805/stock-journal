"""更新 Firestore `symbols`（代號 → 名稱）。

介面上只顯示 2330、00891 這種代號很難認，這支腳本把台股名稱抓下來讓前端可以顯示
「台積電 2330」。美股名稱不在這裡，是嘉信匯出檔匯入時從 Description 一併寫入的。

來源是 TWSE 的每日收盤行情（STOCK_DAY_ALL），它同時帶 Code 與 Name，涵蓋上市股票與 ETF，
免費且不需要 API key。上櫃（TPEx）不在這個端點裡，抓不到名稱的代號前端會退回只顯示代號。

產業分類（曝險頁「產業」與連接器用）：
- 台股：TWSE 上市公司基本資料（t187ap03_L）的「產業別」，代碼換成證交所產業名稱；00 開頭的是 ETF。
- 美股：Finnhub 公司資料（stock/profile2）的 finnhubIndustry，只查目前持有的代號，30 天內查過就略過。
web/sectors.mjs 的手動對照表優先，這裡的自動分類只補沒列到的代號。抓不到就不寫，維持「未分類」。
"""
import argparse
import json
import os
import sys
from datetime import datetime, timezone

import requests

BROKER = "symbols"
TWSE_URL = "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL"
TWSE_COMPANY_URL = "https://openapi.twse.com.tw/v1/opendata/t187ap03_L"
FINNHUB_PROFILE_URL = "https://finnhub.io/api/v1/stock/profile2"
SECTOR_REFRESH_DAYS = 30

# 證交所上市產業別代碼
TW_INDUSTRY = {
    "01": "水泥", "02": "食品", "03": "塑膠", "04": "紡織纖維", "05": "電機機械", "06": "電器電纜",
    "08": "玻璃陶瓷", "09": "造紙", "10": "鋼鐵", "11": "橡膠", "12": "汽車", "14": "建材營造",
    "15": "航運", "16": "觀光餐旅", "17": "金融保險", "18": "貿易百貨", "20": "其他", "21": "化學",
    "22": "生技醫療", "23": "油電燃氣", "24": "半導體", "25": "電腦及週邊", "26": "光電",
    "27": "通信網路", "28": "電子零組件", "29": "電子通路", "30": "資訊服務", "31": "其他電子",
    "32": "文化創意", "33": "農業科技", "35": "綠能環保", "36": "數位雲端", "37": "運動休閒", "38": "居家生活",
}


def tw_sector(raw):
    """產業別可能是代碼（"24"）或已是中文名稱（"半導體業"）。"""
    text = str(raw or "").strip()
    if not text:
        return None
    if text.isdigit():
        return TW_INDUSTRY.get(text.zfill(2))
    return text[:-1] if text.endswith("業") and len(text) > 2 else text


def fetch_tw_sectors():
    resp = requests.get(TWSE_COMPANY_URL, timeout=40)
    resp.raise_for_status()
    out = {}
    for r in resp.json():
        code = str(r.get("公司代號") or r.get("Code") or "").strip()
        sector = tw_sector(r.get("產業別") or r.get("Industry"))
        if code and sector:
            out[code] = sector
    if not out:
        raise RuntimeError("TWSE 公司基本資料沒有可用的產業別")
    return out


def fetch_us_sector(symbol, api_key):
    resp = requests.get(FINNHUB_PROFILE_URL, params={"symbol": symbol.replace("/", "."), "token": api_key}, timeout=20)
    resp.raise_for_status()
    industry = str(resp.json().get("finnhubIndustry") or "").strip()
    return industry or None
MARKET = "TW"


# 債券 ETF 不在 STOCK_DAY_ALL，另一個債券端點 BFT41U 也查不到這兩檔。
# 名稱取自發行商官網與交易所簡稱，發現其他缺漏時往這裡補即可。
MANUAL_NAMES = {
    "00679B": "元大美債20年",
    "00937B": "群益ESG投等債20+",
}


def fetch_tw_symbols():
    resp = requests.get(TWSE_URL, timeout=40)
    resp.raise_for_status()
    rows = resp.json()
    out = []
    seen = set()
    for r in rows:
        code = str(r.get("Code") or "").strip()
        name = str(r.get("Name") or "").strip()
        if code and name:
            out.append({"symbol": code, "market": MARKET, "name": name, "source": "twse"})
            seen.add(code)
    if not out:
        raise RuntimeError("TWSE 沒有回傳任何代號名稱")
    for code, name in MANUAL_NAMES.items():
        if code not in seen:
            out.append({"symbol": code, "market": MARKET, "name": name, "source": "manual"})
    return out


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true", help="不寫 Firestore，只印出抓到的筆數與樣本")
    parser.add_argument(
        "--only-held",
        action="store_true",
        help="只寫入目前有資料的代號（持股/交易/已實現），避免上千筆用不到的名稱佔空間",
    )
    args = parser.parse_args()

    symbols = fetch_tw_symbols()

    if args.dry_run:
        print(f"抓到 {len(symbols)} 筆")
        print(json.dumps(symbols[:5], ensure_ascii=False, indent=2))
        return

    from firestore_client import init_firestore, scan_all_users, set_sync_meta_all, symbol_key

    db = init_firestore()
    try:
        wanted = None
        if args.only_held:
            # 名稱是共用資料，要涵蓋所有使用者持有的代號，
            # 不然另一個人的部位只會顯示代號、沒有中文名稱
            wanted = set()
            for coll in ("positions", "lots", "realized", "trades"):
                for doc in scan_all_users(db, coll):
                    d = doc.to_dict()
                    if d.get("market") == MARKET and d.get("symbol"):
                        wanted.add(d["symbol"])

        written = 0
        batch = db.batch()
        pending = 0
        now = datetime.now(timezone.utc).isoformat()
        for s in symbols:
            if wanted is not None and s["symbol"] not in wanted:
                continue
            ref = db.collection("symbols").document(symbol_key(MARKET, s["symbol"]))
            batch.set(ref, {**s, "updatedAt": now}, merge=True)
            written += 1
            pending += 1
            if pending >= 450:  # Firestore 單批上限 500
                batch.commit()
                batch = db.batch()
                pending = 0
        if pending:
            batch.commit()

        print(f"[symbols_sync] 寫入 {written} 筆代號名稱" + (f"（只寫持有中的 {len(wanted)} 檔）" if wanted is not None else ""))
        notes = update_sectors(db, symbol_key, wanted)
        set_sync_meta_all(db, BROKER, True, "; ".join(notes) if notes else None,
                          status="partial" if notes else "success")
    except Exception as exc:
        set_sync_meta_all(db, BROKER, False, f"{type(exc).__name__}: {exc}")
        raise


def update_sectors(db, symbol_key, wanted_tw):
    """寫入自動產業分類，回傳失敗說明（不讓名稱同步跟著失敗）。"""
    import time
    from held_symbols import held_symbols_all_users

    notes = []
    now = datetime.now(timezone.utc)
    try:
        tw = fetch_tw_sectors()
        targets = wanted_tw if wanted_tw is not None else set(tw)
        batch, pending = db.batch(), 0
        for code in targets:
            sector = "ETF" if code.startswith("00") else tw.get(code)
            if not sector:
                continue
            ref = db.collection("symbols").document(symbol_key(MARKET, code))
            batch.set(ref, {"sector": sector, "sectorSource": "twse", "sectorUpdatedAt": now.isoformat()}, merge=True)
            pending += 1
            if pending >= 450:
                batch.commit()
                batch, pending = db.batch(), 0
        if pending:
            batch.commit()
    except Exception as exc:
        notes.append(f"台股產業別未更新（{type(exc).__name__}）")

    api_key = os.environ.get("FINNHUB_API_KEY")
    held = held_symbols_all_users(db)
    us = sorted(s for m, s in (held or set()) if m == "US")
    if us and not api_key:
        notes.append("未設定 FINNHUB_API_KEY，美股產業未更新")
        return notes
    failed = 0
    for symbol in us:
        ref = db.collection("symbols").document(symbol_key("US", symbol))
        current = ref.get().to_dict() or {}
        try:
            fresh = (now - datetime.fromisoformat(current["sectorUpdatedAt"])).days < SECTOR_REFRESH_DAYS
        except (KeyError, TypeError, ValueError):
            fresh = False
        if fresh:
            continue
        try:
            sector = fetch_us_sector(symbol, api_key)
        except (requests.RequestException, ValueError):
            failed += 1
            continue
        finally:
            time.sleep(1.1)  # Finnhub 免費額度每分鐘 60 次
        if sector:
            ref.set({"symbol": symbol, "market": "US", "sector": sector, "sectorSource": "finnhub",
                     "sectorUpdatedAt": now.isoformat()}, merge=True)
    if failed:
        notes.append(f"{failed} 檔美股產業查詢失敗")
    return notes


if __name__ == "__main__":
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    main()
