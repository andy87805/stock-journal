import test from "node:test";
import assert from "node:assert/strict";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { buildHoldings, exposureReport, compareSnapshots, snapshotOnOrBefore, toTwd } from "../src/portfolio.js";
import { decodeFields, FirestoreReader } from "../src/firebase.js";
import { buildServer } from "../src/tools.js";
import { redirectAllowed, allowedUids } from "../src/policy.js";
import { latest, weekAgo, snapshot, H, encFields, fakeGoogle, UID } from "./fixtures.mjs";

test("Firestore REST values decode to plain JS", () => {
  const src = { a: "x", n: 3, d: 1.5, b: true, z: null, arr: [1, "y"], m: { k: 2.25 } };
  assert.deepEqual(decodeFields(encFields(src)), src);
});

test("holdings merge brokers per symbol and convert USD with snapshot fx", () => {
  const rows = buildHoldings(latest, { "TW:2330": "台積電" });
  const aapl = rows.find((r) => r.symbol === "AAPL");
  assert.equal(aapl.shares, 60);
  assert.deepEqual(aapl.brokers, ["schwab", "manual"]);
  assert.equal(aapl.marketValue, 15000);
  assert.equal(aapl.exposureTwd, 480000);
  assert.equal(rows[0].symbol, "2330");
  assert.equal(rows[0].name, "台積電");
  assert.equal(rows.find((r) => r.symbol === "0050").assetClass, "ETF");
  assert.equal(Math.round(rows.reduce((s, r) => s + r.weightPct, 0)), 100);
});

test("missing price falls back to cost but is flagged; unknown currency stays unvalued", () => {
  const s = snapshot("2026-12-10", [H("2330", "TW", "TWD", "sinopac", 1, 100, null), H("X", "JP", "JPY", "manual", 1, 100, 120)]);
  const r = exposureReport(s);
  assert.deepEqual(r.costBasedPositions, ["2330"]);
  assert.deepEqual(r.unvaluedPositions, ["X"]);
  assert.equal(r.holdingsTotalTwd, 100);
  assert.equal(toTwd(10, "USD", null), null);
});

test("exposure groups, concentration and overall allocation including cash", () => {
  const r = exposureReport(latest);
  assert.equal(r.holdingsTotalTwd, 1880000);
  assert.deepEqual(r.byDimension.currency.map((g) => g.key), ["TWD", "USD"]);
  assert.equal(r.byDimension.sector[0].key, "半導體");
  assert.equal(r.concentration.positions, 3);
  assert.equal(r.concentration.top1Pct, 53.19);
  assert.equal(r.overallAllocation.totalTwd, 1880000 + 132000);
  assert.ok(r.overallAllocation.rows.some((x) => x.key === "現金 USD" && x.valueTwd === 32000));
});

test("overall allocation is withheld when cash is unknown", () => {
  assert.equal(exposureReport({ ...latest, cash: null }).overallAllocation, null);
});

test("week comparison labels new, added, closed positions", () => {
  const c = compareSnapshots(weekAgo, latest);
  const by = Object.fromEntries(c.changes.map((x) => [x.symbol, x.status]));
  assert.deepEqual(by, { "2330": "加碼", "0050": "股數不變", AAPL: "新建倉", "2603": "已出清" });
  assert.equal(snapshotOnOrBefore([latest, weekAgo], "2026-12-05").date, "2026-12-03");
});

test("reader refuses anything but reads", async () => {
  const { fetchImpl } = fakeGoogle();
  const db = new FirestoreReader({ projectId: "p", idToken: "t", uid: UID, fetchImpl });
  assert.equal(db.userPath("assetSnapshots", "2026-12-10"), "users/user-1/assetSnapshots/2026-12-10");
  // 私有方法無法從外部呼叫；確認公開 API 只有讀取方法
  const methods = Object.getOwnPropertyNames(FirestoreReader.prototype);
  assert.deepEqual(methods.sort(), ["constructor", "getUserDoc", "importRuns", "latestUserDocs", "symbolNames", "syncStatus", "userPath"].sort());
});

test("redirect allowlist and uid defaults", () => {
  const env = { ALLOWED_REDIRECT_URIS: "https://claude.ai/api/mcp/auth_callback, https://claude.com/api/mcp/auth_callback" };
  assert.ok(redirectAllowed(env, "https://claude.ai/api/mcp/auth_callback"));
  assert.ok(!redirectAllowed(env, "https://evil.example/cb"));
  assert.ok(!redirectAllowed({}, "https://claude.ai/api/mcp/auth_callback"));
  assert.equal(allowedUids({}).length, 1);
  assert.deepEqual(allowedUids({ ALLOWED_UIDS: "a, b" }), ["a", "b"]);
});

async function rpc(server, method, params, id = 1) {
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  const res = await transport.handleRequest(new Request("https://x/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  }));
  return res.json();
}

const mkServer = (fake, props = { uid: UID, firebaseRefreshToken: "rt" }) =>
  buildServer({ props, origin: "https://x", now: () => new Date("2026-12-11T00:00:00Z"), fetchImpl: fake.fetchImpl });

test("MCP lists three read-only tools", async () => {
  const out = await rpc(mkServer(fakeGoogle()), "tools/list", {});
  const tools = out.result.tools;
  assert.deepEqual(tools.map((t) => t.name).sort(), ["get_allocation_changes", "get_exposure", "get_holdings"]);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint === true && t.annotations.destructiveHint === false));
});

test("get_holdings returns latest snapshot with names and sync status, only reads", async () => {
  const fake = fakeGoogle();
  const out = await rpc(mkServer(fake), "tools/call", { name: "get_holdings", arguments: {} });
  const data = JSON.parse(out.result.content[0].text);
  assert.equal(data.date, "2026-12-10");
  assert.equal(data.ageDays, 0.8);
  assert.equal(data.holdings.find((h) => h.symbol === "0050").name, "元大台灣50");
  assert.equal(data.syncStatus.sinopac.lastSuccess, true);
  // 只算完成的匯入；中斷的那次不算
  assert.deepEqual(data.syncStatus.schwabImport, { lastImportAt: "2026-11-20T01:01:00.000Z", ageDays: 20, stale: true,
    lastProblem: { status: "interrupted", startedAt: "2026-12-09T01:00:00Z", error: null, wroteNothing: true } });
  const firestore = fake.calls.filter((c) => c.url.includes("firestore"));
  assert.ok(firestore.every((c) => c.method === "GET" || /:(runQuery|batchGet)$/.test(c.url)));
  assert.ok(firestore.every((c) => !c.url.includes("/users/") || c.url.includes("/users/user-1")));
});

test("get_allocation_changes compares with the snapshot a week earlier", async () => {
  const out = await rpc(mkServer(fakeGoogle()), "tools/call", { name: "get_allocation_changes", arguments: { days: 7 } });
  const data = JSON.parse(out.result.content[0].text);
  assert.equal(data.from, "2026-12-03");
  assert.equal(data.to, "2026-12-10");
  assert.equal(data.history.length, 2);
});

test("get_exposure on a missing date is a tool error, not a crash", async () => {
  const out = await rpc(mkServer(fakeGoogle()), "tools/call", { name: "get_exposure", arguments: { date: "2020-01-01" } });
  assert.equal(out.result.isError, true);
});

test("a refresh token that resolves to another uid is rejected", async () => {
  const out = await rpc(mkServer(fakeGoogle({ uid: "someone-else" })), "tools/call", { name: "get_holdings", arguments: {} });
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text, /身分與授權不符/);
});

test("native-style fetch is never invoked as a method of the reader", async () => {
  const fake = fakeGoogle();
  // 模擬 Workers 的 fetch：this 不是 undefined/globalThis 就丟 Illegal invocation。
  const strictFetch = function (...args) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return fake.fetchImpl(...args);
  };
  const server = buildServer({ props: { uid: UID, firebaseRefreshToken: "rt" }, origin: "https://x", fetchImpl: strictFetch });
  const out = await rpc(server, "tools/call", { name: "get_holdings", arguments: {} });
  assert.notEqual(out.result.isError, true, out.result.content?.[0]?.text);
});

test("US ETFs are recognised by name and fractional shares are rounded", () => {
  const s = snapshot("2026-12-10", [H("SMH", "US", "USD", "schwab", 12, 100, 120), H("O", "US", "USD", "schwab", 0.04379999999999029, 2, 2), H("SUSA", "US", "USD", "schwab", 1, 1, 1)]);
  const rows = buildHoldings(s, { "US:SMH": "Vaneck Semiconductor ETF", "US:SUSA": "Ishares Esg Opt Msci Usaetf", "US:O": "Realty Income Corp REIT" });
  assert.equal(rows.find((r) => r.symbol === "SUSA").assetClass, "ETF");
  assert.equal(rows.find((r) => r.symbol === "SMH").assetClass, "ETF");
  assert.equal(rows.find((r) => r.symbol === "O").assetClass, "個股");
  assert.equal(rows.find((r) => r.symbol === "O").shares, 0.0438);
});

test("allocation changes fall back to the earliest snapshot and say so", async () => {
  const fake = fakeGoogle({ snapshots: [latest, snapshot("2026-12-08", latest.holdings)] });
  const out = await rpc(mkServer(fake), "tools/call", { name: "get_allocation_changes", arguments: { days: 7 } });
  const data = JSON.parse(out.result.content[0].text);
  assert.equal(data.from, "2026-12-08");
  assert.equal(data.actualGapDays, 2);
  assert.match(data.warning, /只比較了 2 天/);
  const only = await rpc(mkServer(fakeGoogle({ snapshots: [latest] })), "tools/call", { name: "get_allocation_changes", arguments: {} });
  assert.equal(only.result.isError, true);
  assert.match(only.result.content[0].text, /只有 2026-12-10 一份/);
});

test("allocation changes reach past a long sync gap instead of claiming no history", async () => {
  const fake = fakeGoogle({ snapshots: [latest, snapshot("2026-11-16", latest.holdings)] });
  const out = await rpc(mkServer(fake), "tools/call", { name: "get_allocation_changes", arguments: { days: 7 } });
  const data = JSON.parse(out.result.content[0].text);
  assert.equal(data.from, "2026-11-16");
  assert.equal(data.actualGapDays, 24);
  assert.match(data.warning, /同步中斷/);
  assert.equal(data.history.length, 2);
});

test("aliased spellings of one security merge, keeping whichever name exists", () => {
  const s = snapshot("2026-12-10", [H("BRKB", "US", "USD", "schwab", 8, 3200, 4000), H("BRK/B", "US", "USD", "schwab", 2, 800, 1000)]);
  const rows = buildHoldings(s, { "US:BRKB": "Berkshire Hathaway Class B" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].symbol, "BRK/B");
  assert.equal(rows[0].shares, 10);
  assert.equal(rows[0].name, "Berkshire Hathaway Class B");
});

test("sectors: manual table wins, synced sector fills the rest", () => {
  const names = Object.defineProperty({ "US:ZZZ": "Zed Corp" }, "sectors",
    { value: { "US:ZZZ": "Banking", "TW:2330": "不應覆蓋手動" } });
  const snap = snapshot("2026-12-10", [H("2330", "TW", "TWD", "sinopac", 1, 1, 1), H("ZZZ", "US", "USD", "schwab", 1, 1, 1), H("QQQQ", "US", "USD", "schwab", 1, 1, 1)]);
  const by = Object.fromEntries(buildHoldings(snap, names).map((h) => [h.symbol, h.sector]));
  assert.deepEqual(by, { "2330": "半導體", ZZZ: "Banking", QQQQ: "未分類" });
});

test("symbolNames also returns shared sectors without changing the name map", async () => {
  const { fetchImpl } = fakeGoogle();
  const db = new FirestoreReader({ projectId: "p", idToken: "t", uid: UID, fetchImpl });
  const names = await db.symbolNames(["TW:2330", "TW:0050"]);
  assert.deepEqual({ ...names }, { "TW:2330": "台積電", "TW:0050": "元大台灣50" });
  assert.deepEqual(names.sectors, { "TW:2330": "半導體" });
});

test("get_exposure returns leveraged look-through and target deviations", async () => {
  const lev = snapshot("2026-12-10", [H("TSLA", "US", "USD", "schwab", 10, 2000, 3000), H("TSLL", "US", "USD", "schwab", 100, 1500, 1000), H("0050", "TW", "TWD", "sinopac", 1000, 50000, 64000)]);
  const fake = fakeGoogle({ snapshots: [lev], targets: { currency: { TWD: 60, USD: 40 }, assetClass: null, maxSymbolPct: null, tolerancePct: 5, updatedAt: "2026-12-01T00:00:00Z" } });
  const out = await rpc(mkServer(fake), "tools/call", { name: "get_exposure", arguments: {} });
  const data = JSON.parse(out.result.content[0].text);
  // TSLA 3000×32=96000，TSLL 1000×32=32000 → ×2 = 64000；持股合計 192000
  assert.deepEqual(data.leveragedExposure.map((g) => [g.underlying, g.directTwd, g.viaLeveragedTwd, g.effectivePct]), [["TSLA", 96000, 64000, 83.33]]);
  assert.deepEqual(data.targets.deviations.map((d) => [d.key, d.actualPct, d.status]), [["TWD", 33.33, "under"], ["USD", 66.67, "over"]]);
  const none = JSON.parse((await rpc(mkServer(fakeGoogle()), "tools/call", { name: "get_exposure", arguments: {} })).result.content[0].text);
  assert.equal(none.targets, null);
});
