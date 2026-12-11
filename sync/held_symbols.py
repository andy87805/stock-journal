"""各使用者目前仍持有的代號（共用資料只需抓這些）。

用 value_snapshot.mjs 的 --held 模式，沿用 App 同一套記帳引擎（含分割、分拆），
避免 Python 另寫一份淨股數算法：簡單的買減賣在分割後會把仍持有的部位誤判成已出清。
任何一位使用者算不出來就回 None，呼叫端改回抓全部代號，寧可多抓不要漏抓。
"""
import json
import subprocess
from pathlib import Path

ENGINE = Path(__file__).with_name("value_snapshot.mjs")


def held_for_user(trades, positions, run=subprocess.run, corporate_actions=()):
    payload = {
        "trades": trades,
        "positions": [{k: p.get(k) for k in ("symbol", "market", "shares")} for p in positions],
        "corporateActions": list(corporate_actions),
    }
    try:
        result = run(["node", str(ENGINE), "--held"], input=json.dumps(payload, default=lambda v: v.isoformat()),
                     capture_output=True, text=True, encoding="utf-8", timeout=60)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    return {tuple(key.split(":", 1)) for key in json.loads(result.stdout)}


def held_symbols_all_users(db):
    """回傳 {(market, symbol)}；任何一位使用者算不出來就回 None。"""
    from firestore_client import all_user_roots

    held = set()
    for root in all_user_roots(db):
        trades = [d.to_dict() for d in root.collection("trades").stream()]
        positions = [d.to_dict() for d in root.collection("positions").stream()]
        actions = [{**d.to_dict(), "id": d.id} for d in root.collection("corporateActions").stream()]
        user_held = held_for_user(trades, positions, corporate_actions=actions)
        if user_held is None:
            return None
        held |= user_held
    return held
