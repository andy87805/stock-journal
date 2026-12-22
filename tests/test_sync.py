"""Pure synthetic checks; no Firebase, broker login, email or network."""
import ast
import pathlib
import unittest
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

ROOT = pathlib.Path(__file__).resolve().parents[1]

def functions(path, names):
    tree = ast.parse((ROOT / path).read_text(encoding="utf-8-sig"))
    tree.body = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names]
    namespace = dict(date=date, datetime=datetime, timedelta=timedelta, MARKET="TW", CURRENCY="TWD", WINDOW_DAYS=364)
    exec(compile(tree, path, "exec"), namespace)
    return namespace

class AliasParityTests(unittest.TestCase):
    def test_python_aliases_match_web_module(self):
        import re
        web = (ROOT / "web/symbol-aliases.mjs").read_text(encoding="utf-8")
        block = web[web.index("SYMBOL_ALIASES = {"):web.index("};", web.index("SYMBOL_ALIASES = {"))]
        js = dict(re.findall(r'"([^"]+)":\s*"([^"]+)"', block))
        tree = ast.parse((ROOT / "sync/firestore_client.py").read_text(encoding="utf-8"))
        node = next(n for n in tree.body if isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "SYMBOL_ALIASES")
        self.assertEqual(ast.literal_eval(node.value), js)
        self.assertTrue(js)

class QuoteSymbolTests(unittest.TestCase):
    def test_cusip_bonds_are_not_quoted(self):
        import re
        ns = functions("sync/quotes_sync.py", {"is_cusip"})
        ns["CUSIP"] = re.compile(r"^[0-9][0-9A-Z]{7}[0-9]$")
        for s in ("66405SCZ1", "34387AFW4", "912828XG0"):
            self.assertTrue(ns["is_cusip"](s), s)
        for s in ("AAPL", "BRK/B", "2330", "00406A", ""):
            self.assertFalse(ns["is_cusip"](s), s)
        web = (ROOT / "web/trade-form.mjs").read_text(encoding="utf-8")
        self.assertIn("[0-9][0-9A-Z]{7}[0-9]", web)

class SyncTests(unittest.TestCase):
    def setUp(self):
        self.ns = functions("sync/shioaji_sync.py", {"_f", "_date_str", "build_positions", "weighted_entry_date", "_build_realized_window", "build_realized", "build_broker_cash"})
        self.ns.update(BROKER="sinopac")

    def test_broker_cash_adds_pending_settlements_but_not_today(self):
        api = SimpleNamespace(
            account_balance=lambda account: SimpleNamespace(acc_balance=100000.0, date="2026-12-11", errmsg="", status="FetchStatus.Fetched"),
            settlements=lambda account: [
                SimpleNamespace(T=0, date=date(2026, 12, 11), amount=-5000.0),
                SimpleNamespace(T=1, date=date(2026, 12, 12), amount=-20000.0),
                SimpleNamespace(T=2, date=date(2026, 12, 15), amount=3000.0),
            ],
        )
        cash = self.ns["build_broker_cash"](api, None, "2026-12-11T06:00:00+00:00")
        self.assertEqual(cash["accBalance"], 100000.0)
        self.assertEqual(cash["pending"], -17000.0)
        self.assertEqual(cash["net"], 83000.0)
        self.assertEqual(len(cash["settlements"]), 3)

    def test_broker_cash_error_is_not_treated_as_zero(self):
        api = SimpleNamespace(
            account_balance=lambda account: SimpleNamespace(acc_balance=0.0, date="", errmsg="查詢失敗", status="Unfetch"),
            settlements=lambda account: [],
        )
        with self.assertRaises(RuntimeError):
            self.ns["build_broker_cash"](api, None, "x")

    def test_missing_position_details_stop_update(self):
        api = SimpleNamespace(
            list_positions=lambda account, **kwargs: [SimpleNamespace(code="TEST", price=100, pnl=20, id=1)],
            list_position_detail=lambda account, id: [],
        )
        with self.assertRaises(RuntimeError):
            self.ns["build_positions"](api, None)

    def test_missing_realized_details_stop_update(self):
        api = SimpleNamespace(
            list_profit_loss=lambda *args: [SimpleNamespace(code="TEST", date="2026-01-01", dseq="test", id=1)],
            list_profit_loss_detail=lambda *args: [],
        )
        with self.assertRaises(RuntimeError):
            self.ns["_build_realized_window"](api, None, date(2026, 1, 1), date(2026, 1, 2))

    def test_pending_zero_cost_does_not_stop_other_positions(self):
        api = SimpleNamespace(
            list_positions=lambda account, **kwargs: [SimpleNamespace(code="PENDING", price=0, pnl=0, id=0), SimpleNamespace(code="OK", price=100, pnl=20, id=1)],
            list_position_detail=lambda account, id: [SimpleNamespace(price=0 if id == 0 else 1000, date="2026-01-01")],
        )
        positions, _, _ = self.ns["build_positions"](api, None)
        self.assertIsNone(positions[0]["totalCost"])
        self.assertIsNone(positions[0]["unrealizedPnl"])
        self.assertEqual(positions[1]["totalCost"], 1000)

    def test_undated_position_preserves_cost_and_unknown_date(self):
        api = SimpleNamespace(
            list_positions=lambda account, **kwargs: [SimpleNamespace(code="TEST", price=100, pnl=20, id=1)],
            list_position_detail=lambda *args: [SimpleNamespace(price=1000, date=None)],
        )
        positions, quotes, lots = self.ns["build_positions"](api, None)
        self.assertEqual(positions[0]["totalCost"], 1000)
        self.assertIsNone(lots[0]["tradeDate"])

    def test_date_windows_cover_final_day_without_overlap(self):
        windows = []
        self.ns["_build_realized_window"] = lambda api, account, start, end: (windows.append((start, end)) or ([], []))
        start, end = date(2024, 1, 1), date(2026, 1, 1)
        self.ns["build_realized"](None, None, start, end)
        self.assertEqual(windows[0][0], start)
        self.assertEqual(windows[-1][1], end)
        for left, right in zip(windows, windows[1:]):
            self.assertEqual(left[1] + timedelta(days=1), right[0])

    def test_share_unit_preserves_odd_lots_without_cost_inference(self):
        def positions(account, unit):
            self.assertEqual(unit, "Share")
            return [SimpleNamespace(code="TEST", quantity=51, price=99.99, id=1)]
        api = SimpleNamespace(list_positions=positions,
            list_position_detail=lambda *args: [SimpleNamespace(price=5000, date="2026-01-01")])
        rows, _, _ = self.ns["build_positions"](api, None)
        self.assertEqual(rows[0]["shares"], 51)
        self.assertEqual(rows[0]["lots"], 0.051)

if __name__ == "__main__":
    unittest.main()


class ReminderTests(unittest.TestCase):
    def setUp(self):
        from datetime import timezone
        self.tz = timezone
        self.ns = functions("sync/send_reminders.py", {"schwab_import_notice"})
        self.ns.update(SCHWAB_IMPORT_STALE_DAYS=14, timezone=timezone)

    def test_schwab_import_notice_only_counts_completed_runs(self):
        now = datetime(2026, 12, 11, tzinfo=self.tz.utc)
        runs = [
            {"source": "schwab-json", "status": "completed", "endedAt": "2026-11-20T01:00:00Z"},
            {"source": "schwab-json", "status": "interrupted", "startedAt": "2026-12-10T01:00:00Z"},
        ]
        notice = self.ns["schwab_import_notice"](runs, True, now)
        self.assertIn("20 天", notice)
        runs.append({"source": "schwab-json", "status": "completed", "endedAt": datetime(2026, 12, 5, tzinfo=self.tz.utc)})
        self.assertIsNone(self.ns["schwab_import_notice"](runs, True, now))
        self.assertIsNone(self.ns["schwab_import_notice"]([], False, now))
        self.assertIn("還沒有", self.ns["schwab_import_notice"]([], True, now))


class SnapshotGateTests(unittest.TestCase):
    def test_superseded_interrupted_import_does_not_block(self):
        blocks = functions("sync/snapshot_sync.py", {"blocking_imports"})["blocking_imports"]
        run = lambda status, day, rows=10, **kw: {"source": "schwab-json", "status": status,
            "startedAt": f"2026-12-{day}T00:00:00Z", "sourceRows": rows, "audit": {"newRecords": 1}, **kw}
        self.assertEqual(blocks([run("interrupted", 10), run("completed", 11)]), [])
        self.assertEqual(blocks([run("running", 10), run("completed", 11, 12)]), [])
        self.assertEqual(len(blocks([run("interrupted", 10), run("completed", 11, 5)])), 1)
        self.assertEqual(len(blocks([run("completed", 10), run("interrupted", 11)])), 1)
        self.assertEqual(blocks([run("interrupted", 11, audit=None)]), [])
        self.assertEqual(len(blocks([run("undo_partial", 10), run("completed", 11)])), 1)


class SnapshotIsolationTests(unittest.TestCase):
    def test_one_users_failure_does_not_stop_the_others(self):
        import contextlib, io, json, pathlib as pl, subprocess
        from unittest.mock import MagicMock, patch
        saved = []

        def root(uid):
            r = MagicMock()
            def collection(name):
                c = MagicMock()
                c.stream.return_value = [SimpleNamespace(id="1", to_dict=lambda: {"symbol": uid})] if name == "trades" else []
                c.document.side_effect = lambda day: SimpleNamespace(get=lambda: SimpleNamespace(to_dict=lambda: None),
                                                                     set=lambda value: saved.append((uid, day)))
                return c
            r.collection.side_effect = collection
            return r

        def run(cmd, input, **kw):
            bad = json.loads(input)["trades"][0]["symbol"] == "bad"
            return SimpleNamespace(returncode=int(bad), stdout=json.dumps({"capturedAt": "2026-12-22T07:00:00Z"}))
        ns = functions("sync/snapshot_sync.py", {"main", "blocking_imports", "schwab_cash"})
        ns.update(json=json, Path=pl.Path, __file__="sync/snapshot_sync.py", timezone=timezone, ACTIVITY_FIELDS=set(),
                  fetch_benchmarks=lambda: {}, subprocess=SimpleNamespace(run=run))
        store = SimpleNamespace(init_firestore=MagicMock(), all_user_roots=lambda db: [root("bad"), root("good")])
        store.init_firestore.return_value.collection.return_value.stream.return_value = []
        store.init_firestore.return_value.collection.return_value.document.return_value.get.return_value.to_dict.return_value = None
        with patch.dict("sys.modules", firestore_client=store), contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(RuntimeError):
                ns["main"]()
        self.assertEqual(saved, [("good", "2026-12-22")])


class CalendarTests(unittest.TestCase):
    def test_tw_ex_dividend_parsing_and_dates(self):
        ns = functions("sync/calendar_sync.py", {"normalize_date", "fetch_tw_ex_dividend_events"})
        for raw in ("1150915", "115/09/15", "20260915", "115年09月15日", "2026-09-15"):
            self.assertEqual(ns["normalize_date"](raw), "2026-09-15", raw)
        rows = [{"Date": "1150915", "Code": "2330", "Exdividend": "息"}, {"Date": "1150916", "Code": "9999", "Exdividend": "權"}]
        ns["TWSE_EX_DIVIDEND_URL"] = "x"
        ns["requests"] = SimpleNamespace(get=lambda *a, **k: SimpleNamespace(raise_for_status=lambda: None, json=lambda: rows))
        events = ns["fetch_tw_ex_dividend_events"]({"2330"})
        self.assertEqual(events, [{"symbol": "2330", "market": "TW", "type": "exDividend", "eventDate": "2026-09-15"}])
        rows[:] = [{"公司代號": "2330", "股利年度": "114"}]
        with self.assertRaises(RuntimeError):
            ns["fetch_tw_ex_dividend_events"]({"2330"})

    def test_moved_event_removes_only_the_old_future_date(self):
        moved = functions("sync/calendar_sync.py", {"moved_event_ids"})["moved_event_ids"]
        ev = lambda s, d, m="US", t="earnings": {"symbol": s, "market": m, "type": t, "eventDate": d}
        existing = [("old", ev("AAPL", "2026-02-10")), ("same", ev("AAPL", "2026-02-12")), ("past", ev("AAPL", "2025-11-01")),
                    ("other", ev("TSLA", "2026-02-10")), ("dot", ev("BRK.B", "2026-02-12")), ("tw", ev("2330", "2026-02-10", "TW", "exDividend"))]
        fetched = [ev("AAPL", "2026-02-12"), ev("BRK/B", "2026-02-12")]
        self.assertEqual(moved(existing, fetched, "2026-01-20"), ["old", "dot"])
        self.assertEqual(moved(existing, [], "2026-01-20"), [])

    def test_earnings_keep_our_symbol_and_safe_document_id(self):
        import sys
        sys.path.insert(0, str(ROOT / "sync"))
        import requests
        ns = functions("sync/calendar_sync.py", {"normalize_date", "fetch_us_earnings_events"})
        ns.update(FINNHUB_EARNINGS_URL="x", timezone=timezone)
        reply = {"earningsCalendar": [{"date": "2026-02-12", "symbol": "BRK.B"}]}
        ns["requests"] = SimpleNamespace(RequestException=requests.RequestException,
            get=lambda *a, **k: SimpleNamespace(raise_for_status=lambda: None, json=lambda: reply))
        events, failed = ns["fetch_us_earnings_events"]({"BRK/B"}, "k")
        self.assertEqual((events[0]["symbol"], failed), ("BRK/B", []))
        upsert = functions("sync/firestore_client.py", {"upsert_calendar_event"})["upsert_calendar_event"]
        chain = SimpleNamespace(set=lambda *a, **k: None)
        chain.collection = chain.document = lambda *a: chain
        self.assertNotIn("/", upsert(chain, events[0]))
        symbols = functions("sync/quotes_sync.py", {"yahoo_symbol", "finnhub_symbol"})
        symbols["YAHOO_ALIASES"] = {"BRKB": "BRK-B"}
        self.assertEqual([symbols["finnhub_symbol"](s) for s in ("BRK/B", "BRKB", "AAPL")], ["BRK.B", "BRK.B", "AAPL"])

    def test_reminders_match_other_spellings_of_held_symbols(self):
        from unittest.mock import patch
        store = functions("sync/firestore_client.py", {"canonical_symbol"})
        store["SYMBOL_ALIASES"] = {"US:BRKB": "BRK/B"}
        key = functions("sync/send_reminders.py", {"event_key"})["event_key"]
        with patch.dict("sys.modules", firestore_client=SimpleNamespace(canonical_symbol=store["canonical_symbol"])):
            self.assertEqual({key({"market": "US", "symbol": s}) for s in ("BRKB", "BRK/B", "BRK.B")}, {("US", "BRK/B")})
            self.assertEqual(key({"symbol": "2330"}), ("TW", "2330"))

    def test_held_symbols_falls_back_when_engine_fails(self):
        import sys
        sys.path.insert(0, str(ROOT / "sync"))
        from held_symbols import held_for_user
        self.assertIsNone(held_for_user([], [], run=lambda *a, **k: SimpleNamespace(returncode=1, stdout="")))
        trades = [
            {"broker": "schwab", "symbol": "AAPL", "market": "US", "currency": "USD", "side": "buy", "quantity": 10, "price": 1, "fee": 0, "tax": 0, "tradeDate": "2026-01-05T00:00:00Z"},
            {"broker": "schwab", "symbol": "AAPL", "market": "US", "currency": "USD", "side": "sell", "quantity": 10, "price": 1, "fee": 0, "tax": 0, "tradeDate": "2026-02-05T00:00:00Z"},
            {"broker": "schwab", "symbol": "BRKB", "market": "US", "currency": "USD", "side": "buy", "quantity": 3, "price": 1, "fee": 0, "tax": 0, "tradeDate": "2026-02-05T00:00:00Z"},
        ]
        held = held_for_user(trades, [{"symbol": "2330", "market": "TW", "shares": 1000}, {"symbol": "2603", "market": "TW", "shares": 0}])
        self.assertEqual(held, {("US", "BRK/B"), ("TW", "2330")})


class SectorTests(unittest.TestCase):
    def test_tw_sector_accepts_codes_and_names(self):
        tree = ast.parse((ROOT / "sync/symbols_sync.py").read_text(encoding="utf-8"))
        node = next(n for n in tree.body if isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "TW_INDUSTRY")
        ns = functions("sync/symbols_sync.py", {"tw_sector"})
        ns["TW_INDUSTRY"] = ast.literal_eval(node.value)
        self.assertEqual(ns["tw_sector"]("24"), "半導體")
        self.assertEqual(ns["tw_sector"]("2"), "食品")
        self.assertEqual(ns["tw_sector"]("半導體業"), "半導體")
        self.assertIsNone(ns["tw_sector"](""))
        self.assertIsNone(ns["tw_sector"]("99"))
