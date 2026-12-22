"""
把 Firestore `calendarEvents` 裡近期的除權息日／財報日，彙整成一封提醒信寄出。
PWA 內也看得到這些日期，但那要自己想到去開 App；這支腳本負責主動推到信箱。

`calendarEvents` 是所有使用者共用的一份，所以這裡要先篩成「這個人有的代號」，
不然會收到另一個人持股的除權息提醒。每個使用者各跑一次，各寄到自己的信箱。

環境變數：SYNC_USER_UID、SENDER_EMAIL、GMAIL_APP_PASSWORD、RECIPIENT_EMAIL
（選填 SMTP_HOST / SMTP_PORT，預設 smtp.gmail.com:465）
"""
import argparse
import os
import smtplib
import ssl
import sys
from datetime import date, datetime, timedelta, timezone
from email.mime.text import MIMEText

DEFAULT_DAYS = 7
TYPE_LABELS = {"exDividend": "除權息", "earnings": "財報"}
MARKET_LABELS = {"TW": "台股", "US": "美股"}


def generate_dry_run_events():
    today = date.today()
    return [
        {"symbol": "2330", "market": "TW", "type": "exDividend",
         "eventDate": (today + timedelta(days=2)).isoformat()},
        {"symbol": "0050", "market": "TW", "type": "exDividend",
         "eventDate": (today + timedelta(days=5)).isoformat()},
        {"symbol": "AAPL", "market": "US", "type": "earnings",
         "eventDate": (today + timedelta(days=3)).isoformat()},
    ]


def fetch_upcoming_events(db, days):
    today = date.today()
    start = today.isoformat()
    # eventDate 是 ISO8601 字串，字典序等於時間序，所以直接用字串範圍查詢。
    # 上界取「最後一天的隔天 00:00」當開區間，才不會漏掉帶時間部分的值。
    end_exclusive = (today + timedelta(days=days + 1)).isoformat()

    from google.cloud.firestore_v1.base_query import FieldFilter

    events = []
    query = (
        db.collection("calendarEvents")
        .where(filter=FieldFilter("eventDate", ">=", start))
        .where(filter=FieldFilter("eventDate", "<", end_exclusive))
    )
    for doc in query.stream():
        data = doc.to_dict()
        if data.get("eventDate") and data.get("symbol"):
            events.append(data)
    return events


def held_symbols(root):
    """這個使用者手上出現過的代號，用來篩共用行事曆。

    取 positions 與 trades 的聯集，比「目前持股」寬一點：多寄幾檔已經賣掉的
    提醒無所謂，漏掉還持有的那檔才是問題。
    """
    symbols = set()
    for coll in ("positions", "trades"):
        for doc in root.collection(coll).stream():
            data = doc.to_dict()
            if data.get("symbol"):
                symbols.add(event_key(data))
    return symbols


def event_key(data):
    """(市場, 統一代號)。交易紀錄可能是 BRKB、行事曆可能是 BRK/B 或 BRK.B，換成同一種寫法才比得到。"""
    from firestore_client import canonical_symbol

    market, symbol = data.get("market", "TW"), str(data.get("symbol") or "")
    return market, canonical_symbol(market, symbol.replace(".", "/") if market == "US" else symbol)


def event_sort_key(event):
    return (event["eventDate"][:10], event.get("symbol", ""))


def format_event_date(raw):
    try:
        return datetime.fromisoformat(raw[:10]).strftime("%m/%d")
    except ValueError:
        return raw[:10]


SCHWAB_IMPORT_STALE_DAYS = 14  # 與 web/import-freshness.mjs 相同


def schwab_import_notice(runs, has_schwab, now=None):
    """嘉信只能手動匯入；超過 14 天沒有完成的匯入就提醒。沒有嘉信資料的使用者不提醒。"""
    if not has_schwab:
        return None
    now = now or datetime.now(timezone.utc)
    times = []
    for r in runs:
        if r.get("source") != "schwab-json" or r.get("status") != "completed":
            continue
        raw = r.get("endedAt") or r.get("startedAt")
        try:
            t = raw if isinstance(raw, datetime) else datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        except ValueError:
            continue
        times.append(t if t.tzinfo else t.replace(tzinfo=timezone.utc))
    if not times:
        return "還沒有嘉信匯入紀錄：請從嘉信匯出交易紀錄 JSON，到 App 的「匯入」頁匯入。"
    age = (now - max(times)).days
    if age <= SCHWAB_IMPORT_STALE_DAYS:
        return None
    return f"距上次嘉信匯入已 {age} 天：美股交易、配息與選擇權可能缺漏，請匯出 JSON 到 App 匯入。"


def build_email(events, days, notices=()):
    today = date.today()
    subject = f"近 {days} 天除權息／財報提醒（{today:%Y-%m-%d}）"

    lines = [f"以下是 {today:%Y-%m-%d} 起 {days} 天內的行事曆事件：", ""]
    if notices:
        lines.append("【待辦】")
        lines.extend(f"  {n}" for n in notices)
        lines.append("")
    if not events:
        lines.append("（這段期間沒有跟持股相關的行事曆事件）")
        lines.append("")
    for event_type, label in TYPE_LABELS.items():
        group = sorted(
            (e for e in events if e.get("type") == event_type), key=event_sort_key
        )
        if not group:
            continue
        lines.append(f"【{label}】")
        for event in group:
            market = MARKET_LABELS.get(event.get("market"), event.get("market", ""))
            lines.append(
                f"  {format_event_date(event['eventDate'])}  {event['symbol']}  {market}"
            )
        lines.append("")

    other = sorted(
        (e for e in events if e.get("type") not in TYPE_LABELS), key=event_sort_key
    )
    if other:
        lines.append("【其他】")
        for event in other:
            market = MARKET_LABELS.get(event.get("market"), event.get("market", ""))
            lines.append(
                f"  {format_event_date(event['eventDate'])}  {event['symbol']}  {market}  {event.get('type', '')}"
            )
        lines.append("")

    lines.append("本信由 stock-journal 自動寄出，資料來源為公開行事曆，可能有誤或遺漏。")
    return subject, "\n".join(lines)


def mail_config():
    """回傳寄信需要的三個值，任一個沒設就回 None。

    「沒設定寄信」跟「寄信失敗」要分開處理：沒設定是還沒配好，不該讓整個
    同步變成紅色失敗（實測過一次：GitHub Actions 上缺 secret 會是空字串而不是
    沒有這個環境變數，所以 os.environ[...] 不會噴 KeyError，而是拿空帳號去
    登入 SMTP 然後認證失敗，錯誤訊息看起來跟密碼打錯一模一樣）。
    真的設了卻寄不出去，那就該失敗。
    """
    sender = os.environ.get("SENDER_EMAIL", "").strip()
    password = os.environ.get("GMAIL_APP_PASSWORD", "").strip()
    recipient = os.environ.get("RECIPIENT_EMAIL", "").strip()
    missing = [
        name
        for name, value in (
            ("SENDER_EMAIL", sender),
            ("GMAIL_APP_PASSWORD", password),
            ("RECIPIENT_EMAIL", recipient),
        )
        if not value
    ]
    if missing:
        return None, missing
    return (sender, password, recipient), []


def send_email(subject, body, config):
    sender, password, recipient = config
    smtp_host = os.environ.get("SMTP_HOST", "smtp.gmail.com")
    smtp_port = int(os.environ.get("SMTP_PORT", 465))

    msg = MIMEText(body, "plain", "utf-8")
    msg["Subject"] = subject
    msg["From"] = sender
    msg["To"] = recipient

    context = ssl.create_default_context()
    with smtplib.SMTP_SSL(smtp_host, smtp_port, context=context) as server:
        server.login(sender, password)
        server.sendmail(sender, recipient, msg.as_string())


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser()
    parser.add_argument("--days", type=int, default=DEFAULT_DAYS, help="往後看幾天，預設 7")
    parser.add_argument("--dry-run", action="store_true", help="不連線 Firestore/SMTP，用範例資料印出信件內容")
    args = parser.parse_args()

    if args.dry_run:
        cutoff = (date.today() + timedelta(days=args.days)).isoformat()
        sample = [e for e in generate_dry_run_events() if e["eventDate"][:10] <= cutoff]
        subject, body = build_email(sample, args.days)
        print(f"Subject: {subject}\n")
        print(body)
        return

    from firestore_client import init_firestore, user_root

    db = init_firestore()
    root = user_root(db)

    mine = held_symbols(root)
    events = [
        e for e in fetch_upcoming_events(db, args.days)
        if event_key(e) in mine
    ]
    has_schwab = any(True for _ in root.collection("trades").where("broker", "==", "schwab").limit(1).stream())
    runs = [d.to_dict() for d in root.collection("importRuns").where("source", "==", "schwab-json").stream()]
    notices = [n for n in [schwab_import_notice(runs, has_schwab)] if n]
    if not events and not notices:
        print(f"[send_reminders] 近 {args.days} 天沒有跟自己持股相關的行事曆事件，不寄信")
        return

    subject, body = build_email(events, args.days, notices)

    config, missing = mail_config()
    if config is None:
        # 沒配好寄信就不要把整個同步弄成失敗，但也不要讓內容消失，印到 log 裡
        print(f"[send_reminders] 沒有設定 {', '.join(missing)}，略過寄信；不輸出持股內容")
        return

    send_email(subject, body, config)
    print(f"[send_reminders] 已寄出提醒信，共 {len(events)} 筆事件")


if __name__ == "__main__":
    main()
