"""
更新 Firestore `calendarEvents`（除權息日 + 財報日提醒）。
symbol 清單直接從既有 `trades` collection 撈（不需要另外維護一份股票清單）。

環境變數：FINNHUB_API_KEY（美股財報日用，免費 Finnhub 帳號即可申請）
台股除權息用 TWSE 公開資料，不需要 API key。
"""
import argparse
import json
import os
import sys
from datetime import datetime, timedelta, timezone

import requests

BROKER = "calendar"

# 「上市股票除權除息預告表」（TWSE OpenAPI swagger 的 TWT48U_ALL）。
# 先前用的 t187ap45_L 是「上市公司股利分派情形」，沒有除權除息日欄位，所以從來沒寫入過台股事件。
# 欄位名稱取自 swagger（Code、Date；Exdividend 是「權／息」類別不是日期），尚未用實際回應核對日期格式；
# 有資料卻一筆都解析不出來時會回報錯誤，不會默默當成沒有事件。
TWSE_EX_DIVIDEND_URL = "https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL"
FINNHUB_EARNINGS_URL = "https://finnhub.io/api/v1/calendar/earnings"


def normalize_date(raw):
    """把各種來源的日期統一成 SCHEMA.md 規定的 YYYY-MM-DD。

    TWSE 開放資料的日期格式不固定，實測可能是民國年（1150915、115/09/15）或西元（20260915），
    直接原樣寫進 Firestore 會讓前端的 Date 解析和提醒信的字串範圍查詢全部失效。
    解析不出來就回 None，由呼叫端跳過該筆，不寫入無法查詢的髒資料。
    """
    if not raw:
        return None
    s = str(raw).strip()
    if "年" in s:  # 115年09月15日
        parts = [x for x in s.replace("年", " ").replace("月", " ").replace("日", " ").split() if x.isdigit()]
        if len(parts) != 3:
            return None
        s = f"{int(parts[0]):03d}{int(parts[1]):02d}{int(parts[2]):02d}"
    s = s.replace("/", "").replace("-", "")
    if not s.isdigit():
        return None
    if len(s) == 8:
        year, month, day = int(s[0:4]), int(s[4:6]), int(s[6:8])
    elif len(s) == 7:
        year, month, day = int(s[0:3]) + 1911, int(s[3:5]), int(s[5:7])
    else:
        return None
    try:
        return datetime(year, month, day).date().isoformat()
    except ValueError:
        return None


def generate_dry_run_events():
    today = datetime.now(timezone.utc).date().isoformat()
    return [
        {"symbol": "2330", "market": "TW", "type": "exDividend", "eventDate": today},
        {"symbol": "0050", "market": "TW", "type": "exDividend", "eventDate": today},
        {"symbol": "AAPL", "market": "US", "type": "earnings", "eventDate": today},
    ]


def collect_symbols(db):
    """行事曆是共用資料，要涵蓋所有使用者的持股，不然另一個人的除權息日不會出現。

    只抓目前仍持有的代號；算不出來時退回所有交易過的代號。
    """
    from firestore_client import scan_all_users
    from held_symbols import held_symbols_all_users

    held = held_symbols_all_users(db)
    if held is not None:
        return ({s for m, s in held if m == "TW"}, {s for m, s in held if m == "US"})
    print("[calendar_sync] 無法判斷目前持股，改抓所有交易過的代號")

    tw_symbols, us_symbols = set(), set()
    buckets = {"TW": tw_symbols, "US": us_symbols}
    for collection in ("trades", "positions"):
        for doc in scan_all_users(db, collection):
            row = doc.to_dict()
            bucket = buckets.get(row.get("market"))
            if bucket is not None and row.get("symbol"):
                bucket.add(row["symbol"])
    return tw_symbols, us_symbols


def fetch_tw_ex_dividend_events(tw_symbols):
    if not tw_symbols:
        return []
    resp = requests.get(TWSE_EX_DIVIDEND_URL, timeout=30)
    resp.raise_for_status()
    raw = resp.json()

    events = []
    parsed = 0
    for row in raw:
        symbol = str(row.get("Code") or row.get("股票代號") or row.get("公司代號") or "").strip()
        ex_date = normalize_date(row.get("Date") or row.get("除權除息日期") or row.get("除權除息交易日"))
        if symbol and ex_date:
            parsed += 1
        if symbol not in tw_symbols or not ex_date:
            continue
        events.append(
            {
                "symbol": symbol,
                "market": "TW",
                "type": "exDividend",
                "eventDate": ex_date,
            }
        )
    if raw and not parsed:
        raise RuntimeError("TWSE 除權除息預告表欄位格式不符，需更新解析")
    return events


def fetch_us_earnings_events(us_symbols, api_key):
    if not us_symbols or not api_key:
        return [], []
    today = datetime.now(timezone.utc).date()
    end = today + timedelta(days=30)
    events = []
    failed = []
    for symbol in sorted(us_symbols):
        # 單檔失敗（查無代號、暫時限流）不該讓其他檔的財報日全部消失
        try:
            resp = requests.get(
                FINNHUB_EARNINGS_URL,
                params={"from": today.isoformat(), "to": end.isoformat(), "symbol": symbol.replace("/", "."), "token": api_key},
                timeout=30,
            )
            resp.raise_for_status()
            raw = resp.json()
        except (requests.RequestException, ValueError):
            failed.append(symbol)
            continue
        for item in raw.get("earningsCalendar", []):
            event_date = normalize_date(item.get("date"))
            if not event_date:
                continue
            events.append(
                {
                    # 用查詢時的代號：來源回的是 BRK.B，持股是 BRK/B，照抄會對不上
                    "symbol": symbol,
                    "market": "US",
                    "type": "earnings",
                    "eventDate": event_date,
                }
            )
    if failed and len(failed) == len(us_symbols):
        raise RuntimeError("Finnhub 全部代號查詢失敗")
    return events, failed


def moved_event_ids(existing, events, today):
    """改期後留下的舊日期。文件 ID 含日期，改期會多出一份新的，舊的不刪就會提醒兩次。

    只刪「這次抓到同一檔、同一類新日期」的未來事件；這次沒抓到的一律不動，
    來源暫時少回資料時才不會誤刪。existing：[(文件 ID, 內容)]。
    """
    def key(e):
        symbol = str(e.get("symbol") or "")
        return (e.get("market"), symbol.replace(".", "/") if e.get("market") == "US" else symbol, e.get("type"))

    fresh = {}
    for e in events:
        fresh.setdefault(key(e), set()).add((e["symbol"], e["eventDate"][:10]))
    return [doc_id for doc_id, e in existing
            if key(e) in fresh and str(e.get("eventDate") or "")[:10] > today
            and (e.get("symbol"), str(e["eventDate"])[:10]) not in fresh[key(e)]]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true", help="不連線任何 API/Firestore，只印出範例資料")
    args = parser.parse_args()

    if args.dry_run:
        print(json.dumps(generate_dry_run_events(), ensure_ascii=False, indent=2))
        return

    from firestore_client import init_firestore, set_sync_meta_all, upsert_calendar_event

    db = init_firestore()
    try:
        tw_symbols, us_symbols = collect_symbols(db)

        events = []
        errors = []
        try:
            events += fetch_tw_ex_dividend_events(tw_symbols)
        except Exception as e:
            errors.append("TWSE 除權息來源失敗")
            print(f"[calendar_sync] TWSE 除權息資料查詢失敗（略過，不中斷同步）: {e}", file=sys.stderr)

        finnhub_key = os.environ.get("FINNHUB_API_KEY")
        try:
            us_events, us_failed = fetch_us_earnings_events(us_symbols, finnhub_key)
            events += us_events
            if us_failed:
                errors.append(f"Finnhub {len(us_failed)} 檔財報日查詢失敗")
                print(f"[calendar_sync] Finnhub {len(us_failed)} 檔查詢失敗（其餘照常寫入）", file=sys.stderr)
        except Exception as e:
            errors.append("Finnhub 財報來源失敗")
            print(f"[calendar_sync] Finnhub 財報日資料查詢失敗（略過，不中斷同步）: {type(e).__name__}", file=sys.stderr)

        for event in events:
            upsert_calendar_event(db, event)
        calendar = db.collection("calendarEvents")
        existing = [(d.id, d.to_dict()) for d in calendar.stream()]
        for doc_id in moved_event_ids(existing, events, datetime.now(timezone.utc).date().isoformat()):
            calendar.document(doc_id).delete()

        if us_symbols and not finnhub_key:
            errors.append("未設定 FINNHUB_API_KEY")
        if errors and not events:
            raise RuntimeError("; ".join(errors))
        # 部分來源或部分代號失敗：已抓到的照常寫入，同步狀態標成 partial，不讓整個排程變紅
        set_sync_meta_all(db, BROKER, True, "; ".join(errors) if errors else None,
                          status="partial" if errors else "success")
        print(f"[calendar_sync] 同步完成，共 {len(events)} 筆行事曆事件")
    except Exception as e:
        set_sync_meta_all(db, BROKER, False, str(e))
        raise


if __name__ == "__main__":
    main()
