"""Daily valuation snapshots. Same Taiwan date is replaced, not duplicated."""
import json
import subprocess
from datetime import datetime, timezone, timedelta
from pathlib import Path
from urllib.request import Request, urlopen


def fetch_benchmarks():
    """Optional price-only reference; missing quotes never become fake zero returns."""
    result = {}
    for key, symbol, currency in [("SPY", "SPY", "USD"), ("0050", "0050.TW", "TWD")]:
        try:
            request = Request(f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?interval=1d&range=1d",
                              headers={"User-Agent": "Mozilla/5.0"})
            with urlopen(request, timeout=20) as response:
                meta = json.load(response)["chart"]["result"][0]["meta"]
            if meta.get("symbol") != symbol or meta.get("currency") != currency:
                continue
            result[key] = {"price": meta["regularMarketPrice"], "currency": currency,
                           "priceAt": datetime.fromtimestamp(meta["regularMarketTime"], timezone.utc).isoformat(),
                           "source": "yahoo", "returnType": "price-only"}
        except (OSError, ValueError, KeyError, TypeError, IndexError, OverflowError):
            print(f"Benchmark {key} unavailable; comparison omitted")
    return result


# 只送判斷現金異動需要的欄位，不把整份個人資料丟給估值程式
ACTIVITY_FIELDS = {"currency", "market", "tradeDate", "payDate", "sellDate", "date", "status"}


def blocking_imports(runs):
    """匯入可能只寫了一部分時，不產生快照。跟 web/import-freshness.mjs 的 blockingImports 同一套規則：
    - 前置檢查（audit）之前就中斷的，一筆都沒寫入，不算。
    - 中斷之後又成功匯入過同樣大小或更大的檔案，缺的資料已經補齊，不算。撤銷到一半的一律要處理。"""
    runs = [r for r in runs if r]
    done = [r for r in runs if r.get("status") == "completed"]

    def blocks(run):
        status = run.get("status")
        if status in {"undoing", "undo_partial"}:
            return True
        if status not in {"running", "interrupted"} or (status == "interrupted" and not run.get("audit")):
            return False
        return not any(d.get("source") == run.get("source")
                       and str(d.get("startedAt") or "") > str(run.get("startedAt") or "")
                       and (d.get("sourceRows") or 0) >= (run.get("sourceRows") or 0) for d in done)

    return [r for r in runs if blocks(r)]


def schwab_cash(doc):
    """嘉信持股檔只取現金與時間給快照用；持股明細不送進估值程式。"""
    if not doc or doc.get("cash") is None:
        return None
    return {"amount": doc.get("cash"), "asOf": doc.get("asOf"), "asOfDate": doc.get("asOfDate")}


def main():
    from firestore_client import init_firestore, all_user_roots
    db = init_firestore()
    quotes = {d.id: d.to_dict() for d in db.collection("quotes").stream()}
    fx = db.collection("fx").document("USDTWD").get().to_dict()
    benchmarks = fetch_benchmarks()
    count = failed = 0
    for root in all_user_roots(db):
        # Do not save a known partially-imported or partially-undone portfolio.
        if blocking_imports([d.to_dict() for d in root.collection("importRuns").stream()]):
            print("Snapshot skipped: unresolved import state (user details omitted)")
            continue
        payload = {name: [{**d.to_dict(), "id": d.id} for d in root.collection(name).stream()]
                   for name in ("positions", "trades", "options")}
        payload["cashBalance"] = root.collection("settings").document("cashBalance").get().to_dict()
        payload["corporateActions"] = [{**d.to_dict(), "id": d.id} for d in root.collection("corporateActions").stream()]
        payload["brokerCash"] = root.collection("brokerCash").document("sinopac").get().to_dict()
        payload["schwabCash"] = schwab_cash(root.collection("brokerPositions").document("schwab").get().to_dict())
        # 判斷手動確認的現金能不能沿用：確認之後只要有交易、配息、入出金，現金就變了
        payload.update({name: [{k: v for k, v in d.to_dict().items() if k in ACTIVITY_FIELDS}
                               for d in root.collection(name).stream()]
                        for name in ("dividends", "lots", "realized", "cashflows")})
        if not any(payload.values()):
            continue
        payload["personalQuotes"] = {d.id: d.to_dict() for d in root.collection("quotes").stream()}
        payload["optionMarks"] = {d.id: d.to_dict() for d in root.collection("optionMarks").stream()}
        payload.update(quotes=quotes, fx=fx, benchmarks=benchmarks)
        result = subprocess.run(["node", str(Path(__file__).with_name("value_snapshot.mjs"))],
                                input=json.dumps(payload, default=lambda v: v.isoformat()),
                                capture_output=True, text=True, encoding="utf-8", timeout=60)
        if result.returncode:
            # 一個人的資料算不出來，不該讓其他人今天也沒有快照；全部跑完再回報失敗
            failed += 1
            continue
        snapshot = json.loads(result.stdout)
        day = datetime.fromisoformat(snapshot["capturedAt"].replace("Z", "+00:00")).astimezone(
            timezone(timedelta(hours=8))).date().isoformat()
        snapshot["date"] = day
        root.collection("assetSnapshots").document(day).set(snapshot)
        count += 1
    print(f"Snapshots saved for {count} users; values not logged")
    if failed:
        raise RuntimeError(f"Snapshot valuation failed for {failed} users; private data omitted")


if __name__ == "__main__":
    main()
