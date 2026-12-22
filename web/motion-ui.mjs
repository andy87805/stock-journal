// 新版手機畫面：日誌、持股、個股明細、更多。資料與格式化函式由 app.js 傳進來（ctx），這裡只管畫面與動效。
// 畫面節點建好後就留著、只改數值，Firestore 監聽觸發重繪時動畫才不會被打斷或重播。
import { buildDays, groupHoldings, eventsByDay, pickTiles, tileLayout, shade, curvePoints, smoothPath, priceIndex, monthCells, monthsWithDays, realizedByMonth, thousands } from "./motion.mjs";

const NAV_ICONS = {
  journal: "M5 4h14v16H5zM9 4v16M12 9h4M12 13h4",
  holdings: "M4 4h9v16H4zM13 4h7v7h-7zM13 11h7v9h-7z",
  pnl: "M4 19h16M7 16v-5M12 16V6M17 16v-8",
  more: "M4 7h16M4 12h16M4 17h16",
  plus: "M12 5v14M5 12h14",
};
const TILE_GAP = 4;
const ROW_H = 64;
const OPEN_H = 440;

function motionSvg(tag, attrs = {}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}
function motionIcon(d, size = 22, width = 2) {
  const svg = motionSvg("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    "stroke-width": width, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" });
  svg.appendChild(motionSvg("path", { d }));
  return svg;
}

// 滾動數字：從個位數對齊，位數變多變少時其他位不會亂跳。讀屏讀的是旁邊那份純文字。
function motionRoller(className) {
  const box = document.createElement("span");
  box.className = "mo-roll " + className;
  const plain = document.createElement("span");
  plain.className = "roll-sr";
  const face = document.createElement("span");
  face.className = "mo-roll-face";
  face.setAttribute("aria-hidden", "true");
  box.append(plain, face);
  const cols = []; // 0 是最右邊
  box.set = (text) => {
    if (plain.textContent === text) return;
    plain.textContent = text;
    const chars = [...text].reverse();
    while (cols.length > chars.length) cols.pop().node.remove();
    chars.forEach((c, i) => {
      const digit = c >= "0" && c <= "9";
      let col = cols[i];
      if (!col || col.digit !== digit) {
        const node = document.createElement("span");
        col = { digit, node };
        if (digit) {
          node.className = "mo-dg";
          col.stack = document.createElement("span");
          col.stack.className = "mo-st";
          for (let d = 0; d < 10; d++) { const n = document.createElement("i"); n.textContent = String(d); col.stack.appendChild(n); }
          col.stack.style.setProperty("--d", `${i * 35}ms`);
          node.appendChild(col.stack);
        } else node.className = "mo-ch";
        if (cols[i]) cols[i].node.replaceWith(node); else face.prepend(node);
        cols[i] = col;
      }
      if (digit) col.stack.style.transform = `translateY(${-c * 10}%)`;
      else { col.node.textContent = c; col.node.classList.toggle("mo-comma", c === "," || c === "."); }
    });
  };
  return box;
}

export function createMotion(ctx) {
  const { el, state, fmtMoney, fmtNum, fmtShares, symbolName } = ctx;
  const still = () => !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const num = (n) => Math.round(Math.abs(n)).toLocaleString("zh-TW");
  const signed = (n) => (Math.round(n) > 0 ? "+" : Math.round(n) < 0 ? "−" : "") + num(n);
  const pc = (n, d = 1) => {
    if (n === null || n === undefined || !Number.isFinite(n)) return "—";
    const text = Math.abs(n).toFixed(d);
    return (Number(text) === 0 ? "" : n > 0 ? "+" : "−") + text + "%";
  };
  const tone = (n) => (n > 0 ? "up" : n < 0 ? "down" : "flat");
  const md = (date) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
  const withWeek = (date) => `${md(date)} 週${"日一二三四五六"[new Date(date + "T00:00:00Z").getUTCDay()]}`;
  const mdOf = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
  // 台股認名稱、美股認代號，跟券商 App 的習慣一致
  const naming = (symbol, market) => {
    const name = symbolName(symbol, market);
    return market === "TW" && name ? { main: name, sub: symbol } : { main: symbol, sub: name };
  };
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  const play = (node, cls) => { node.classList.remove(cls); void node.offsetWidth; node.classList.add(cls); };

  const ui = { k: null, open: null, playing: null, sort: "value", market: "all", lastDay: null, from: null, year: null, month: null, acc: null };
  let page = null;    // 目前掛著的主畫面 { name, node, update, leave }
  let detail = null;  // 蓋在上面的個股明細
  let origin = null;  // 明細從哪一列長出來
  let cameFromApp = false;

  /* ---------- 資料 ---------- */

  function buildModel() {
    const positions = ctx.allPositions();
    const live = positions.map((p) => ({ ...p, cost: p.totalCost }));
    // 今天抓不到匯率就沿用最近一份快照的，並在畫面上註明；都沒有才只算台股
    const lastFx = [...state.snapshots].reverse().find((s) => s.fx?.rate > 0);
    const ownRate = ctx.usdTwdRate(), rate = ownRate ?? lastFx?.fx.rate ?? null;
    const toTwd = (v, c) => (v === null || v === undefined ? null : c === "TWD" ? v : c === "USD" && rate ? v * rate : null);
    const needsFx = live.some((p) => p.currency === "USD");
    const fxNote = !needsFx || ownRate ? "" : rate ? `（匯率沿用 ${md(lastFx.date)}）` : "（只含台股）";
    const all = buildDays({ snapshots: state.snapshots.slice(-300), live, rate, limit: 300 });
    // 日誌平常看最近 30 天；從月曆點進更早的日子時，往前多帶幾天
    const wanted = ui.from ? all.findIndex((d) => d.date === ui.from) : -1;
    const days = all.slice(wanted < 0 ? -30 : Math.min(Math.max(0, all.length - 30), Math.max(0, wanted - 3)));
    const last = days.at(-1) || null;
    // 目前持股清單：沒有現價的也要列出來，不能從畫面上消失
    const now = [...groupHoldings(live).values()].map((g) => {
      const seen = last?.live ? last.items.get(g.key) : null;
      const pnl = g.parts.every((p) => Number.isFinite(p.unrealizedPnl)) ? g.parts.reduce((a, p) => a + p.unrealizedPnl, 0) : null;
      return { ...g, valueTwd: toTwd(g.value, g.currency), pct: seen?.pct ?? null, pnl,
        pnlPct: pnl !== null && g.cost ? (pnl / g.cost) * 100 : null, pnlTwd: toTwd(pnl, g.currency), costTwd: toTwd(g.cost, g.currency) };
    });
    const total = now.reduce((a, g) => a + (g.valueTwd || 0), 0);
    return { days, all, toTwd, last, now, total, fxNote, loaded: state.snapshotsLoaded || positions.length > 0 };
  }

  const transactionsAmount = (t) => {
    if (t.amount !== null && t.amount !== undefined) return { text: fmtMoney(t.amount, t.currency), tone: "" };
    if (t.pnl !== null && t.pnl !== undefined) return { text: "損益 " + (t.pnl > 0 ? "+" : "") + fmtMoney(t.pnl, t.currency), tone: tone(t.pnl) };
    return { text: "—", tone: "" };
  };
  function journalEvents() {
    const trades = ctx.allTransactions().filter((t) => t.date && +t.date > 0).map((t) => ({
      date: t.date, key: t.key, kind: t.side === "buy" ? "買進" : "賣出", symbol: t.symbol, market: t.market, ...transactionsAmount(t), rank: 0 }));
    const dividends = state.dividends.filter((d) => d.payDate).map((d) => ({
      date: d.payDate, key: "div:" + d.id, kind: "股利", symbol: d.symbol, market: d.market, text: fmtMoney(d.amount, d.currency), tone: "", rank: 1 }));
    return [...trades, ...dividends].sort((a, b) => b.date - a.date || a.rank - b.rank);
  }

  /* ---------- 日誌 ---------- */

  function mountJournal() {
    const total = motionRoller("mo-total-num");
    const when = el("p", { class: "mo-when" });
    const change = el("p", { class: "mo-change" });
    const note = el("p", { class: "mo-note" });
    const todo = el("a", { class: "mo-todo", href: "#/more" });
    const playText = el("span");
    const playPath = motionSvg("path", {});
    const playIcon = motionSvg("svg", { width: 16, height: 16, viewBox: "0 0 16 16", "aria-hidden": "true", fill: "currentColor" });
    playIcon.appendChild(playPath);
    const playBtn = el("button", { type: "button", class: "mo-play", onclick: () => (ui.playing ? stop() : start()) });
    playBtn.append(playIcon, playText);

    const base = motionSvg("path", { class: "mo-line-base" });
    const line = motionSvg("path", { class: "mo-line" });
    const area = motionSvg("path", { class: "mo-area" });
    const svgA = motionSvg("svg", { "aria-hidden": "true" }), svgB = motionSvg("svg", { "aria-hidden": "true" });
    svgA.append(base); svgB.append(area, line);
    const cut = el("div", { class: "mo-cut" }); cut.appendChild(svgB);
    const wipe = el("div", { class: "mo-wipe" }, [cut]);
    const dot = el("div", { class: "mo-dot", "aria-hidden": "true" }, [el("i"), el("b")]);
    const range = el("input", { type: "range", class: "mo-day", min: "0", step: "1", "aria-label": "拖曳看過去的日子",
      oninput: (ev) => { stop(); go(Number(ev.target.value)); } });
    const curve = el("div", { class: "mo-curve" });
    curve.append(svgA, wipe, dot, range);
    const hint = el("p", { class: "mo-hint" });

    const tiles = el("div", { class: "mo-tiles" });
    const others = el("a", { class: "mo-others", href: "#/positions" }, [el("strong"), el("span"), el("em", { text: "看全部" })]);
    const openLink = el("a", { class: "mo-open-link", text: "看明細" });
    const rows = el("section", { class: "mo-rows", "aria-live": "polite" });
    const stage = el("div", { class: "mo-stage" }, [tiles, openLink, others, rows]);
    const node = el("div", { class: "mo-page mo-journal" }, [
      el("div", { class: "mo-top" }, [el("h1", { class: "mo-title", text: "日誌" }), todo, playBtn]),
      when, el("p", { class: "mo-total" }, [total]), change, note, curve, hint, stage]);

    const tileNodes = new Map();
    let picked = { keys: [], rest: [] }, pickedFor = "", data = null, events = [], rowsKey = "", dir = 1;

    function start() {
      if (!data || data.days.length < 2) return;
      ui.open = null; dir = 1; ui.k = 0;
      const step = () => {
        if (!node.isConnected || document.hidden) return stop();
        if (ui.k >= data.days.length - 1) return stop();
        ui.k++; paint();
        if (ui.k >= data.days.length - 1) stop();
      };
      ui.playing = setInterval(step, still() ? 900 : 420);
      paint();
    }
    function stop() {
      if (ui.playing) { clearInterval(ui.playing); ui.playing = null; if (data) paint(); }
    }
    function go(k) {
      if (k === ui.k) return;
      dir = k > ui.k ? 1 : -1;
      ui.k = k; paint();
    }

    function paintTiles(day) {
      const W = tiles.clientWidth || node.clientWidth || 350;
      const H = picked.keys.length <= 3 ? 220 : 334;
      const boxes = tileLayout(picked.keys.map((k) => day.items.get(k)?.valueTwd || 0), W + TILE_GAP, H + TILE_GAP);
      tiles.style.height = H + "px";
      const anyOpen = ui.open !== null;
      stage.classList.toggle("has-open", anyOpen);
      others.inert = rows.inert = anyOpen;
      for (const [key, t] of tileNodes) if (!picked.keys.includes(key)) { t.node.remove(); tileNodes.delete(key); }
      picked.keys.forEach((key, i) => {
        const latest = data.last.items.get(key), item = day.items.get(key), open = ui.open === key, box = boxes[i];
        let t = tileNodes.get(key);
        if (!t) {
          const name = el("span", { class: "mo-tile-name" }), pct = el("span", { class: "mo-tile-pct" });
          const button = el("button", { type: "button", class: "mo-tile" }, [name, pct]);
          t = { node: button, name, pct, body: null };
          button.style.setProperty("--i", String(i));
          button.classList.add("mo-pop");
          button.addEventListener("animationend", (ev) => { if (ev.target === button) button.classList.remove("mo-pop", "mo-glow"); });
          button.onclick = () => { stop(); ui.open = ui.open === key ? null : key; paint(); if (ui.open) reveal(); };
          tileNodes.set(key, t); tiles.appendChild(button);
        }
        const label = naming(latest.symbol, latest.market), w = box.w - TILE_GAP, h = box.h - TILE_GAP, tiny = h < 52;
        const text = pc(item?.pct ?? null);
        // 名稱放不下就改用代號，不縮到看不清楚
        const fit = (s) => (w - 20) / textUnits(s);
        const shown = open || fit(label.main) >= 13 || label.main === latest.symbol ? label.main : latest.symbol;
        setText(t.name, shown); setText(t.pct, text);
        t.node.dataset.tone = shade(item?.pct ?? null);
        t.node.classList.toggle("is-open", open);
        t.node.classList.toggle("is-hidden", anyOpen && !open);
        t.node.inert = anyOpen && !open;
        t.node.setAttribute("aria-expanded", String(open));
        t.node.setAttribute("aria-label", `${label.main} ${text}，${open ? "收合" : "展開"}`);
        Object.assign(t.node.style, open
          ? { left: "0px", top: "0px", width: W + "px", height: OPEN_H + "px", borderRadius: "22px", padding: "20px" }
          : { left: box.x.toFixed(1) + "px", top: box.y.toFixed(1) + "px", width: w.toFixed(1) + "px", height: h.toFixed(1) + "px", borderRadius: tiny ? "9px" : "12px", padding: tiny ? "5px 8px" : "9px" });
        t.name.style.fontSize = (open ? 26 : Math.max(12, Math.min(tiny ? 14 : 18, fit(shown)))).toFixed(1) + "px";
        t.pct.style.fontSize = (open ? 48 : Math.max(13, Math.min(26, (w - 20) / textUnits(text), h * 0.3))).toFixed(1) + "px";
        if (open) {
          const sig = [ui.k, data.days.length, item?.value, latest.shares].join("|");
          if (!t.body || t.sig !== sig) {
            const fresh = !t.body;
            const body = tileBody(key, day, W - 40);
            if (fresh) body.classList.add("mo-fresh");
            if (t.body) t.body.replaceWith(body); else t.name.after(body);
            t.body = body; t.sig = sig;
          }
          openLink.href = "#/stock/" + encodeURIComponent(key);
        } else if (t.body) { t.body.remove(); t.body = null; }
      });
      openLink.classList.toggle("is-on", anyOpen);
      openLink.tabIndex = anyOpen ? 0 : -1;
      openLink.onclick = () => { origin = tiles.getBoundingClientRect(); cameFromApp = true; };
    }

    // 展開後超出底部選單時捲上來，整張卡片一次看得完
    function reveal() {
      const over = tiles.getBoundingClientRect().top + OPEN_H + 12 - (window.innerHeight - (document.getElementById("moNav")?.offsetHeight || 0));
      if (over > 0) window.scrollBy({ top: over, behavior: still() ? "auto" : "smooth" });
    }

    function tileBody(key, day, width) {
      const g = data.now.find((x) => x.key === key), item = day.items.get(key);
      const body = el("span", { class: "mo-tile-body" });
      const index = priceIndex(data.days, key);
      if (index.length > 1) {
        const svg = motionSvg("svg", { width, height: 120, viewBox: `0 0 ${width} 120`, "aria-hidden": "true" });
        svg.appendChild(motionSvg("path", { class: "mo-draw", pathLength: 1, d: smoothPath(curvePoints(index, width, 120)) }));
        body.appendChild(svg);
      }
      const latest = events.find((e) => ctx.holdingKey(e.market, e.symbol) === key);
      const facts = [["市值", item?.valueTwd == null ? "—" : num(item.valueTwd)], ["占持股", item?.valueTwd && day.totalTwd ? (item.valueTwd / day.totalTwd * 100).toFixed(1) + "%" : "—"],
        ["累計損益", pc(g?.pnlPct ?? null)], ["最近一筆", latest ? `${mdOf(latest.date)} ${latest.kind}` : "沒有紀錄"]];
      body.appendChild(el("span", { class: "mo-tile-facts" }, facts.map(([a, b], i) => el("span", { style: `--i:${i}` }, [a, el("strong", { text: b })]))));
      return body;
    }

    function paintRows(day) {
      const list = eventsByDay(data.days, events)[ui.k];
      const moved = [...day.items.values()].filter((g) => g.pct !== null && Math.abs(g.pct) >= 0.05).sort((a, b) => b.pct - a.pct);
      const best = moved[0]?.pct > 0 ? moved[0] : null, worst = moved.at(-1)?.pct < 0 ? moved.at(-1) : null;
      const out = list.slice(0, 4).map((e) => [`${mdOf(e.date)} ${e.kind}`, naming(e.symbol, e.market).main, e.text, e.tone]);
      if (list.length > 4) out.push(["", `還有 ${list.length - 4} 筆`, "看全部", "", "#/ledger"]);
      if (!list.length) out.push(["交易", "這天沒有買賣", "", ""]);
      if (best) out.push(["漲最多", naming(best.symbol, best.market).main, pc(best.pct), "up"]);
      if (worst) out.push(["跌最多", naming(worst.symbol, worst.market).main, pc(worst.pct), "down"]);
      const key = JSON.stringify(out);
      if (key === rowsKey) return;
      const first = rowsKey === ""; rowsKey = key;
      rows.replaceChildren(...out.map(([a, b, c, t, href]) => el(href ? "a" : "p", { class: "mo-row", ...(href ? { href } : {}) },
        [el("span", { class: "mo-row-a", text: a }), el("strong", { text: b }), el("strong", { class: "mo-" + (t || "ink"), text: c })])));
      rows.classList.remove("mo-in-r", "mo-in-l", "mo-in-up");
      play(rows, first ? "mo-in-up" : dir > 0 ? "mo-in-r" : "mo-in-l");
    }

    function paint() {
      const { days } = data;
      const day = days[ui.k], latestShown = ui.k === days.length - 1;
      setText(when, `${withWeek(day.date)} 持股市值${latestShown ? data.fxNote : ""}`);
      total.set(num(day.totalTwd));
      const c = day.changeTwd;
      setText(change, c === null ? "還沒有前一天可以比" : c === 0 ? "和前一次一樣" : `${c > 0 ? "▲ 漲" : "▼ 跌"} ${num(c)}（${pc(day.changePct, 2)}）`);
      change.dataset.tone = tone(c);
      setText(note, c === null ? "" : `和 ${md(day.since)} 的價格比，不含買賣和匯率` + (day.lost ? `；${day.lost} 檔這次沒有現價，市值偏低` : ""));
      // 走勢
      const W = node.clientWidth || 350, H = 88, many = days.length > 1;
      curve.classList.toggle("hidden", !many);
      setText(hint, many ? "" : "每天收盤後會存一筆，明天開始就看得到走勢。");
      hint.classList.toggle("hidden", many);
      playBtn.classList.toggle("hidden", days.length < 3);
      if (many) {
        const pts = curvePoints(days.map((d) => d.totalTwd), W, H), path = smoothPath(pts);
        for (const s of [svgA, svgB]) { s.setAttribute("viewBox", `0 0 ${W} ${H}`); s.setAttribute("width", W); s.setAttribute("height", H); }
        base.setAttribute("d", path); line.setAttribute("d", path); area.setAttribute("d", `${path}L${W} ${H}L0 ${H}Z`);
        const [x, y] = pts[ui.k];
        const speed = ui.playing ? ".42s" : ".3s";
        cut.style.transitionDuration = dot.style.transitionDuration = speed;
        cut.style.clipPath = `inset(-20px ${(W - x - (latestShown ? 8 : 0)).toFixed(1)}px -20px -10px)`;
        dot.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
        dot.dataset.tone = tone(c);
        range.max = String(days.length - 1);
        if (range.value !== String(ui.k)) range.value = String(ui.k);
        range.setAttribute("aria-valuetext", `${withWeek(day.date)}，${num(day.totalTwd)} 元`);
      }
      playPath.setAttribute("d", ui.playing ? "M3 2h4v12H3zM9 2h4v12H9z" : "M3 1.5v13L14 8z");
      setText(playText, ui.playing ? "暫停" : `播放 ${days.length} 天`);
      paintTiles(day);
      const rest = picked.rest.map((k) => day.items.get(k)).filter((g) => g?.valueTwd);
      others.classList.toggle("hidden", !picked.rest.length);
      if (picked.rest.length) {
        setText(others.children[0], `其他 ${picked.rest.length} 檔`);
        setText(others.children[1], day.totalTwd ? `占 ${(rest.reduce((a, g) => a + g.valueTwd, 0) / day.totalTwd * 100).toFixed(1)}%` : "");
      }
      paintRows(day);
    }

    return { name: "journal", node, update(model) {
      const todos = ctx.todos();
      setText(todo, `${todos.length} 件待處理`);
      todo.classList.toggle("hidden", !todos.length);
      const empty = !model.days.length;
      node.classList.toggle("is-empty", empty);
      if (empty) {
        setText(when, model.loaded ? "還沒有持股資料" : "讀取中…");
        setText(hint, model.loaded ? "按下面的＋記第一筆交易，或到「更多」匯入券商檔案。" : "");
        hint.classList.toggle("hidden", !model.loaded);
        for (const n of [curve, playBtn, others]) n.classList.add("hidden");
        return;
      }
      // 原本停在最後一天就跟著走到新的最後一天；停在過去某天則留在同一個日期
      const wasLast = ui.k === null || ui.lastDay === null || (data && ui.k >= data.days.length - 1);
      data = model;
      if (wasLast && !ui.playing) ui.k = model.days.length - 1;
      else if (!ui.playing) { const at = model.days.findIndex((d) => d.date === ui.lastDay); ui.k = at < 0 ? model.days.length - 1 : at; }
      ui.k = Math.max(0, Math.min(ui.k, model.days.length - 1));
      if (ui.jump) { const at = model.days.findIndex((d) => d.date === ui.jump); if (at >= 0) ui.k = at; ui.jump = null; }
      const sig = model.last.date + "|" + [...model.last.items.keys()].join();
      if (sig !== pickedFor) { picked = pickTiles(model.last); pickedFor = sig; }
      if (ui.open !== null && !picked.keys.includes(ui.open)) ui.open = null;
      events = journalEvents();
      paint();
      ui.lastDay = model.days[ui.k].date;
    }, leave() { if (ui.playing) { clearInterval(ui.playing); ui.playing = null; } ui.open = null; ui.k = null; ui.lastDay = null; ui.from = null; } };
  }

  // 粗估文字寬度（以字級為 1）：全形 1、半形 0.68
  const textUnits = (s) => [...s].reduce((a, c) => a + (/[A-Z%]/.test(c) ? 0.78 : /[ -~−]/.test(c) ? 0.66 : 1), 0) || 1;

  /* ---------- 持股 ---------- */

  // 換排序時滑塊滑過去、列表重新排隊
  function motionSegment(label, options, get, set) {
    const pill = el("i", { "aria-hidden": "true" });
    const buttons = options.map(([v, t]) => el("button", { type: "button", text: t, onclick: () => { set(v); sync(); } }));
    const node = el("div", { class: "mo-seg", role: "group", "aria-label": label, style: `--n:${options.length}` }, [pill, ...buttons]);
    function sync() {
      const at = options.findIndex(([v]) => v === get());
      pill.style.transform = `translateX(${at * 100}%)`;
      buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(i === at)));
    }
    sync();
    node.sync = sync;
    return node;
  }

  function mountHoldings() {
    let data = null;
    const repaint = () => data && paint();
    const sum = el("span", { class: "mo-sum" });
    const facts = el("p", { class: "mo-facts" });
    const note = el("p", { class: "mo-note" });
    const list = el("div", { class: "mo-list" });
    const empty = el("p", { class: "mo-hint" });
    const node = el("div", { class: "mo-page mo-holdings" }, [
      el("div", { class: "mo-top" }, [el("h1", { class: "mo-title", text: "持股" }), sum]), facts,
      el("div", { class: "mo-bar" }, [
        motionSegment("排序", [["value", "市值"], ["day", "漲跌"], ["total", "累計"]], () => ui.sort, (v) => { ui.sort = v; repaint(); }),
        motionSegment("市場", [["all", "全部"], ["TW", "台股"], ["US", "美股"]], () => ui.market, (v) => { ui.market = v; repaint(); }),
      ]), note, empty, list]);
    const rowNodes = new Map();

    function paint() {
      const { now, last } = data;
      const sortKey = { value: (g) => g.valueTwd, day: (g) => g.pct, total: (g) => g.pnlPct }[ui.sort];
      const shown = now.filter((g) => ui.market === "all" || g.market === ui.market)
        .sort((a, b) => (sortKey(b) ?? -Infinity) - (sortKey(a) ?? -Infinity) || (b.valueTwd ?? 0) - (a.valueTwd ?? 0));
      const top = Math.max(...shown.map((g) => Math.abs(sortKey(g) ?? 0)), 1e-9);
      const order = new Map(shown.map((g, i) => [g.key, i]));
      const total = shown.reduce((a, g) => a + (g.valueTwd || 0), 0);
      setText(sum, shown.length ? `${shown.length} 檔，共 ${num(total)}` : "");
      // 損益只加得出台幣的部分；有缺就說缺幾檔
      const known = shown.filter((g) => g.pnlTwd !== null && g.costTwd !== null);
      const pnl = known.reduce((a, g) => a + g.pnlTwd, 0), cost = known.reduce((a, g) => a + g.costTwd, 0);
      facts.replaceChildren(...(known.length ? [`投入 ${num(cost)}，`, el("strong", { class: "mo-" + tone(pnl), text: `${pnl >= 0 ? "賺" : "賠"} ${num(pnl)}（${pc(cost ? pnl / cost * 100 : null)}）` }),
        ...(known.length < shown.length ? [`，${shown.length - known.length} 檔算不出來`] : [])].map((x) => (typeof x === "string" ? document.createTextNode(x) : x)) : []));
      setText(note, ui.sort === "day" ? (last?.since ? `和 ${md(last.since)} 的價格比` : "還沒有前一天可以比") : ui.sort === "total" ? "和買進成本比；台股已含持有期間配息" : "台幣市值，美股已換算");
      setText(empty, shown.length ? "" : data.loaded ? "這裡沒有持股。" : "讀取中…");
      empty.classList.toggle("hidden", shown.length > 0);
      list.style.height = shown.length * ROW_H + "px";
      for (const [key, r] of rowNodes) if (!now.some((g) => g.key === key)) { r.node.remove(); rowNodes.delete(key); }
      for (const g of now) {
        let r = rowNodes.get(g.key);
        const at = order.get(g.key), on = at !== undefined;
        if (!r) {
          const parts = { name: el("b"), code: el("small"), a: el("strong"), l: el("span", { class: "mo-dim" }), b: el("span"), bar: el("i") };
          const inner = el("span", { class: "mo-item-in" }, [el("span", { class: "mo-item-name" }, [parts.name, parts.code]), parts.a, parts.l, parts.b, el("span", { class: "mo-track" }, [parts.bar])]);
          const link = el("a", { class: "mo-item", href: "#/stock/" + encodeURIComponent(g.key) }, [inner]);
          link.addEventListener("click", () => { origin = link.getBoundingClientRect(); cameFromApp = true; });
          r = { node: link, ...parts };
          if ((at ?? 99) < 14) { inner.style.setProperty("--i", String(at)); inner.classList.add("mo-rise"); }
          rowNodes.set(g.key, r); list.appendChild(link);
        }
        const label = naming(g.symbol, g.market);
        setText(r.name, label.main); setText(r.code, label.sub);
        const v = g.valueTwd === null ? "沒有現價" : num(g.valueTwd), key = sortKey(g);
        const amount = ui.sort === "day" ? (g.pct === null || g.valueTwd === null ? null : g.valueTwd - g.valueTwd / (1 + g.pct / 100)) : g.pnlTwd;
        if (ui.sort === "value") {
          setText(r.a, v); r.a.className = g.valueTwd === null ? "mo-dim" : "mo-ink";
          setText(r.b, pc(g.pct)); r.b.className = "mo-" + tone(g.pct);
          setText(r.l, g.valueTwd !== null && data.total ? `占 ${(g.valueTwd / data.total * 100).toFixed(1)}%` : `成本 ${fmtMoney(g.cost, g.currency)}`);
        } else {
          setText(r.a, pc(key ?? null)); r.a.className = "mo-" + tone(key);
          setText(r.b, amount === null ? "—" : signed(amount)); r.b.className = "mo-dim";
          setText(r.l, g.valueTwd === null ? v : `市值 ${v}`);
        }
        r.bar.style.width = (key === null || key === undefined ? 0 : Math.max(1, Math.abs(key) / top * 100)).toFixed(1) + "%";
        r.bar.dataset.tone = ui.sort === "value" ? "accent" : tone(key);
        r.node.classList.toggle("is-off", !on);
        r.node.inert = !on;
        r.node.style.transform = `translateY(${(on ? at : Math.min(shown.length, 9)) * ROW_H}px)${on ? "" : " scale(.92)"}`;
        r.node.style.transitionDelay = `${Math.min(on ? at : 0, 12) * 18}ms`;
      }
    }
    return { name: "holdings", node, update(model) { data = model; paint(); }, leave() {} };
  }

  /* ---------- 個股明細 ---------- */

  function mountDetail(key) {
    const total = motionRoller("mo-total-num");
    const back = el("button", { type: "button", class: "mo-back", onclick: () => {
      if (cameFromApp) history.back(); else location.hash = "#/positions";
    } }, [motionIcon("M15 5l-7 7 7 7", 20, 2.6), "返回"]);
    const head = el("h1", { class: "mo-when" });
    const gain = el("p", { class: "mo-change" });
    const body = el("div", { class: "mo-fresh" });
    const node = el("section", { class: "mo-detail", "aria-label": "個股明細" }, [
      el("div", { class: "mo-page" }, [back, head, el("p", { class: "mo-total" }, [total]), gain, body])]);
    let sig = "";

    function update(model) {
      const g = model.now.find((x) => x.key === key);
      if (!g) {
        if (sig !== "none") { sig = "none"; head.textContent = model.loaded ? "目前沒有持有這一檔" : "讀取中…"; body.replaceChildren(model.loaded ? el("a", { class: "btn", href: "#/ledger", text: "看交易紀錄" }) : ""); }
        return;
      }
      const label = naming(g.symbol, g.market);
      setText(head, [label.main, label.sub].filter(Boolean).join(" "));
      total.set(g.valueTwd === null ? "—" : num(g.valueTwd));
      setText(gain, g.pnl === null ? (g.value === null ? "沒有現價，算不出損益" : "缺少成本，算不出損益") : g.pnl === 0 ? "和成本一樣" : `${g.pnl > 0 ? "▲ 賺" : "▼ 賠"} ${g.pnlTwd === null ? fmtMoney(Math.abs(g.pnl), g.currency) : num(g.pnlTwd)}（${pc(g.pnlPct)}）`);
      gain.dataset.tone = tone(g.pnl);
      const log = journalEvents().filter((e) => ctx.holdingKey(e.market, e.symbol) === key);
      const next = JSON.stringify([g.shares, g.cost, g.value, g.pnl, g.pct, model.total, model.days.length, log.length, log[0]?.key]);
      // 正在填現價時不重建，免得打到一半被清掉
      if (next === sig || body.contains(document.activeElement)) return;
      if (sig) body.classList.remove("mo-fresh");
      sig = next;
      body.replaceChildren(...content(g, model, log).filter(Boolean));
    }

    function content(g, model, log) {
      const W = Math.min(window.innerWidth, 700) - 40;
      const index = priceIndex(model.days, key);
      const out = [];
      if (index.length > 1) {
        const svg = motionSvg("svg", { width: W, height: 110, viewBox: `0 0 ${W} 110`, "aria-hidden": "true", class: "mo-detail-line", "data-tone": tone(index.at(-1) - index[0]) });
        svg.appendChild(motionSvg("path", { class: "mo-draw", pathLength: 1, d: smoothPath(curvePoints(index, W, 110)) }));
        const first = model.days.find((d) => d.items.get(key)?.price != null);
        out.push(svg, el("p", { class: "mo-between" }, [el("span", { text: `${md(first.date)} 起的價格走勢` }),
          g.pct === null ? null : el("strong", { class: "mo-" + tone(g.pct), text: `和 ${md(model.last.since)} 比 ${pc(g.pct, 2)}` })]));
      }
      const avg = g.cost !== null && g.shares > 0 ? g.cost / g.shares : null;
      const price = (v) => fmtMoney(v, g.currency, 2);
      if (avg > 0 && g.price) out.push(priceTrack(avg, g.price, price));
      const quote = ctx.quoteFor(g.market, g.symbol);
      const autoPrice = g.parts.some((p) => p.source === "sinopac");
      if (!autoPrice && (!quote || quote.source === "manual")) {
        const input = el("input", { id: "moPrice", type: "number", step: "0.01", inputmode: "decimal", placeholder: "現價", value: g.price ? String(g.price) : "" });
        out.push(el("form", { class: "mo-price-form", onsubmit: async (ev) => {
          ev.preventDefault();
          const v = parseFloat(input.value);
          if (!(v > 0)) return;
          input.blur();
          try { await ctx.saveQuote(g.market, g.symbol, v); ctx.toast("現價已更新", `${label(g)} ${price(v)}`); }
          catch (err) { ctx.toast("現價沒有存成功", err.message, "danger"); }
        } }, [el("label", { for: "moPrice", text: quote ? "現價是手動填的，可以改" : "抓不到現價，請自己填" }), input, el("button", { class: "btn btn-primary", type: "submit", text: "儲存" })]));
      }
      const facts = [["持有股數", g.shares === null ? "—" : fmtShares(g.shares)], ["占持股", g.valueTwd !== null && model.total ? (g.valueTwd / model.total * 100).toFixed(1) + "%" : "—"],
        ["投入成本", g.cost === null ? "—" : fmtMoney(g.cost, g.currency)]];
      out.push(el("dl", { class: "mo-dl" }, facts.map(([a, b], i) => el("div", { style: `--i:${i}` }, [el("dt", { text: a }), el("dd", { text: b })]))));
      const extra = [];
      if (g.parts.length > 1 || g.parts.some((p) => p.cond && p.cond !== "Cash")) for (const p of g.parts)
        extra.push([ctx.sourceLabel(p), `${p.shares === null ? "—" : fmtShares(p.shares)} 股，均價 ${fmtNum(p.avgCost)}`]);
      const paid = g.parts.reduce((a, p) => a + (p.exDividends || 0), 0);
      if (paid) extra.push(["累計配息", fmtMoney(paid, g.currency)]);
      const since = g.parts.map((p) => p.earliestEntryDate).filter(Boolean).sort((a, b) => a - b)[0];
      if (since) extra.push(["最早進場", ctx.fmtDate(since)]);
      const sector = ctx.sectorOf(g.symbol, g.market);
      if (sector) extra.push(["產業", sector]);
      const row = (a, b, c, t, i) => el("p", { class: "mo-row mo-rise", style: `--i:${i + 4}` }, [el("span", { class: "mo-row-a", text: a }), el("strong", { text: b }), el("strong", { class: "mo-" + (t || "ink"), text: c })]);
      if (extra.length) out.push(el("div", { class: "mo-extra" }, extra.map(([a, b]) => el("p", {}, [el("span", { text: a }), el("strong", { text: b })]))));
      out.push(el("h2", { class: "mo-h2", text: "這檔的日誌" }));
      if (!log.length) out.push(el("p", { class: "mo-hint", text: "還沒有交易或股利紀錄。" }));
      out.push(...log.slice(0, 8).map((e, i) => row(ctx.fmtDate(e.date).slice(2).replaceAll("-", "/"), e.kind, e.text, e.tone, i)));
      if (log.length > 8) out.push(el("a", { class: "mo-row", href: "#/ledger", onclick: () => ctx.searchLedger(g.symbol) }, [el("span"), el("strong", { text: `還有 ${log.length - 8} 筆` }), el("strong", { class: "mo-ink", text: "看全部" })]));
      return out;
    }
    const label = (g) => naming(g.symbol, g.market).main;

    // 均價與現價在同一條線上的相對位置；賺的往右、賠的往左
    function priceTrack(avg, price, fmt) {
      const t = (price / avg - 1) * 100, up = t >= 0, reach = Math.min(Math.abs(t) / Math.max(70, Math.abs(t)), 1) * 62;
      const from = up ? 18 : 82, x = up ? from + reach : from - reach;
      const clampLabel = (v) => Math.max(14, Math.min(86, v));
      return el("div", { class: "mo-track2", role: "img", "aria-label": `均價 ${fmt(avg)}，現價 ${fmt(price)}`, "data-tone": tone(t), style: `--from:${from}%;--to:${x.toFixed(1)}%;--x0:${Math.min(from, x).toFixed(1)}%;--xw:${reach.toFixed(1)}%;--og:${up ? "0%" : "100%"}` }, [
        el("i", { class: "mo-t-base" }), el("i", { class: "mo-t-fill" }), el("i", { class: "mo-t-avg" }), el("i", { class: "mo-t-now" }),
        el("span", { style: `left:${clampLabel(from)}%;top:0` }, ["均價 ", el("strong", { text: fmt(avg) })]),
        el("span", { class: "mo-t-label", style: `left:${clampLabel(x)}%;top:50px` }, ["現價 ", el("strong", { text: fmt(price) })])]);
    }
    return { key, node, back, update };
  }

  /* ---------- 損益 ---------- */

  function motionPager(label) {
    const text = el("h2", { class: "mo-h2" });
    const prev = el("button", { type: "button", class: "mo-step", "aria-label": `前一個${label}` }, [motionIcon("M15 5l-7 7 7 7", 18, 2.6)]);
    const next = el("button", { type: "button", class: "mo-step", "aria-label": `後一個${label}` }, [motionIcon("M9 5l7 7-7 7", 18, 2.6)]);
    const node = el("div", { class: "mo-pager" }, [text, prev, next]);
    return { node, set(title, onPrev, onNext) {
      setText(text, title);
      for (const [b, fn] of [[prev, onPrev], [next, onNext]]) { b.disabled = !fn; b.onclick = fn || null; b.classList.toggle("is-gone", !onPrev && !onNext); }
    } };
  }

  function mountPnl() {
    let data = null, calKey = "", barKey = "";
    const when = el("p", { class: "mo-when" });
    const total = motionRoller("mo-total-num");
    const totalRow = el("p", { class: "mo-total" }, [total]);
    const note = el("p", { class: "mo-note" });
    const months = motionPager("月份"), years = motionPager("年度");
    const cal = el("div", { class: "mo-cal" }), calNote = el("p", { class: "mo-note" });
    const bars = el("div", { class: "mo-bars", role: "img" }), barNote = el("p", { class: "mo-note" });
    const recent = el("div");
    const node = el("div", { class: "mo-page mo-pnl" }, [el("div", { class: "mo-top" }, [el("h1", { class: "mo-title", text: "損益" })]), when, totalRow, note,
      months.node, cal, calNote, years.node, bars, barNote, el("h2", { class: "mo-h2", text: "最近平倉" }), recent,
      el("div", { class: "mo-links" }, [["已實現明細", "#/realized"], ["損益走勢", "#/chart"], ["投資績效", "#/performance"], ["交易統計", "#/stats"]].map(([text, href]) =>
        el("a", { class: "mo-more-row", href }, [el("strong", { text }), el("span"), motionIcon("M9 5l7 7-7 7", 18, 2.6)])))]);

    function paint() {
      const lots = ctx.allRealized().filter((l) => l.sellDate && +l.sellDate > 0);
      const thisYear = new Date().getFullYear();
      const yearList = [...new Set([thisYear, ...lots.map((l) => l.sellDate.getFullYear())])].sort((a, b) => b - a);
      if (!yearList.includes(ui.year)) ui.year = thisYear;
      const year = ui.year, r = realizedByMonth(lots, year, data.toTwd);
      setText(when, `${year} 年已實現`);
      total.set(signed(r.total));
      totalRow.dataset.tone = tone(Math.round(r.total));
      setText(note, [`${r.count} 筆平倉，已扣手續費和稅`, lots.some((l) => l.source === "sinopac") ? "台股含配息" : null, lots.some((l) => l.currency === "USD") ? (r.skipped ? `${r.skipped} 筆美股沒有匯率，沒算進去` : "美股用現在的匯率換算") : null].filter(Boolean).join("；"));

      const list = monthsWithDays(data.all);
      if (!list.includes(ui.month)) ui.month = list[0];
      const at = list.indexOf(ui.month), [y, m] = ui.month.split("-").map(Number), { columns, cells } = monthCells(data.all, y, m);
      const turn = (i) => (list[i] ? () => { ui.month = list[i]; paint(); } : null);
      months.set(`${y === thisYear ? "" : y + " 年 "}${m} 月每天漲跌`, turn(at + 1), turn(at - 1));
      const key = JSON.stringify([ui.month, cells.map((c) => c.day?.changeTwd ?? null)]);
      if (key !== calKey) {
        calKey = key;
        cal.style.setProperty("--n", String(columns));
        cal.replaceChildren(...["一", "二", "三", "四", "五", "六", "日"].slice(0, columns).map((t) => el("span", { class: "mo-cal-head", "aria-hidden": "true", text: t })), ...cells.map((c, i) => {
          const v = c.day?.changeTwd ?? null, has = v !== null;
          const cell = el("button", { type: "button", class: "mo-cell", style: `grid-column:${c.col};--i:${i}`, "data-tone": has ? shade(c.day.changePct) : "none",
            "aria-label": `${m} 月 ${c.n} 日，${has ? `${v > 0 ? "漲" : v < 0 ? "跌" : "持平"} ${num(v)} 元，回去看這天` : "沒有紀錄"}` }, [el("span", { text: String(c.n) }), el("strong", { text: has ? thousands(v) : "" })]);
          cell.disabled = !has;
          cell.onclick = () => { ui.from = ui.jump = c.date; location.hash = "#/"; };
          return cell;
        }));
      }
      const shownDays = cells.some((c) => c.day?.changeTwd != null);
      setText(calNote, shownDays ? "千元，和前一份紀錄比；點一天回去看" : "這個月還沒有可以比的紀錄，每天收盤後會存一筆。");

      const yi = yearList.indexOf(year), go = (i) => (yearList[i] ? () => { ui.year = yearList[i]; paint(); } : null);
      years.set(`${year} 每月已實現`, go(yi + 1), go(yi - 1));
      const nextBars = JSON.stringify([year, r.months.map(Math.round)]);
      if (nextBars !== barKey) {
        barKey = nextBars;
        const hi = Math.max(0, ...r.months), lo = Math.min(0, ...r.months), span = hi - lo || 1, H = 120;
        bars.replaceChildren(...r.months.map((v, i) => {
          const h = v ? Math.max(3, (Math.abs(v) / span) * H) : 2, zero = (hi / span) * H;
          return el("span", {}, [el("span", { class: "mo-bar-box" }, [el("i", { "data-tone": tone(Math.round(v)), style: `top:${(v >= 0 ? zero - h : zero).toFixed(1)}px;height:${h.toFixed(1)}px;transform-origin:50% ${v >= 0 ? "100%" : "0%"};--i:${i}` })]), String(i + 1)]);
        }));
        bars.setAttribute("aria-label", r.months.map((v, i) => `${i + 1} 月 ${signed(v)}`).join("，"));
        const best = r.months.indexOf(Math.max(...r.months)), worst = r.months.indexOf(Math.min(...r.months));
        setText(barNote, r.count ? [r.months[best] > 0 ? `最好 ${best + 1} 月 ${signed(r.months[best])}` : null, r.months[worst] < 0 ? `最差 ${worst + 1} 月 ${signed(r.months[worst])}` : null].filter(Boolean).join("，") : "這一年還沒有平倉。");
      }
      recent.replaceChildren(...(lots.length ? lots.slice(0, 5).map((l) => el("p", { class: "mo-row" }, [el("span", { class: "mo-row-a", text: ctx.fmtDate(l.sellDate).slice(2).replaceAll("-", "/") }), el("strong", { text: naming(l.symbol, l.market).main }), el("strong", { class: "mo-" + tone(l.pnl), text: (l.pnl > 0 ? "+" : "") + fmtMoney(l.pnl, l.currency) })])) : [el("p", { class: "mo-hint", text: "還沒有平倉紀錄。" })]));
    }
    return { name: "pnl", node, update(model) { data = model; paint(); }, leave() {} };
  }

  /* ---------- 新增交易 ---------- */

  let sheet = null;
  function closeSheet() {
    if (!sheet) return;
    const s = sheet; sheet = null;
    nav.plus.classList.remove("is-open"); nav.plus.setAttribute("aria-label", "新增交易"); nav.plus.removeAttribute("aria-expanded");
    document.getElementById("view").inert = false;
    document.removeEventListener("keydown", s.onKey);
    s.node.inert = true;
    s.node.classList.add("is-closing");
    setTimeout(() => s.node.remove(), still() ? 0 : 320);
  }
  function openSheet() {
    const held = new Map(buildModel().now.map((g) => [g.key, g]));
    const from = detail ? held.get(detail.key) : null;
    const t = { side: "buy", market: from?.market || "TW", touched: !!from };
    const symbol = el("input", { id: "moSymbol", type: "text", placeholder: "2330 或 AAPL", autocomplete: "off", autocapitalize: "characters", spellcheck: "false", value: from?.symbol || "" });
    const about = el("p", { class: "mo-dim mo-about" });
    const price = el("input", { id: "moTradePrice", type: "number", step: "any", min: "0", inputmode: "decimal", placeholder: "成交價" });
    const qty = el("input", { id: "moQty", type: "number", step: "any", min: "0", inputmode: "decimal", placeholder: "0" });
    const date = el("input", { id: "moDate", type: "date", value: ctx.fmtDate(new Date()) });
    const fee = el("input", { id: "moFee", type: "number", step: "0.01", inputmode: "decimal", placeholder: "0" });
    const tax = el("input", { id: "moTax", type: "number", step: "0.01", inputmode: "decimal", placeholder: "0" });
    const memo = el("textarea", { id: "moMemo", rows: "2", placeholder: "進出場理由、心得" });
    const sum = motionRoller("mo-sum-num");
    const sumLabel = el("p", { class: "mo-label" });
    const message = el("p", { class: "form-error", role: "alert" });
    const saveText = el("span");
    const save = el("button", { type: "submit", class: "mo-save" }, [motionIcon("M5 12.5l5 5L19.5 7", 26, 3), saveText]);
    const keyNow = () => (symbol.value.trim() ? ctx.holdingKey(t.market, symbol.value.trim().toUpperCase()) : "");
    let autoPrice = "";
    const market = motionSegment("市場", [["TW", "台股"], ["US", "美股"]], () => t.market, (v) => { t.market = v; t.touched = true; lookup(); });
    const side = motionSegment("買進或賣出", [["buy", "買進"], ["sell", "賣出"]], () => t.side, (v) => { t.side = v; refresh(); });
    side.classList.add("mo-seg-wide");
    const chips = el("div", { class: "mo-chips" }, [...held.values()].sort((a, b) => (b.valueTwd || 0) - (a.valueTwd || 0)).slice(0, 8).map((g) =>
      el("button", { type: "button", text: naming(g.symbol, g.market).main, onclick: () => { symbol.value = g.symbol; t.touched = false; lookup(); } })));

    // 換股票時帶入現價；使用者自己打過的價格不覆蓋
    function lookup() {
      const guess = ctx.guessMarket(symbol.value);
      if (guess && !t.touched) t.market = guess;
      market.sync();
      const s = symbol.value.trim().toUpperCase(), g = held.get(keyNow());
      const last = g?.price ?? ctx.quoteFor(t.market, s)?.price;
      if (price.value === autoPrice) { autoPrice = last > 0 ? String(Math.round(last * 100) / 100) : ""; price.value = autoPrice; }
      const name = s ? symbolName(s, t.market) : "";
      setText(about, !s ? "" : [name, g ? `目前持有 ${g.shares === null ? "—" : fmtShares(g.shares)} 股` : "目前沒有持有"].filter(Boolean).join("，"));
      refresh();
    }
    function refresh() {
      const amount = Number(qty.value) * Number(price.value);
      setText(sumLabel, (t.market === "US" ? "小計（美元）" : "小計") + "，未含手續費和稅");
      sum.set(amount > 0 ? amount.toLocaleString("zh-TW", t.market === "US" ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 }) : "0");
      if (!save.classList.contains("is-done")) setText(saveText, t.side === "buy" ? "記下這筆買進" : "記下這筆賣出");
    }
    symbol.addEventListener("input", lookup);
    price.addEventListener("input", refresh);
    const field = (label, input, cls = "") => el("div", { class: "mo-field " + cls }, [el("label", { class: "mo-label", for: input.id, text: label }), input]);
    const form = el("form", { novalidate: "", onsubmit: async (ev) => {
      ev.preventDefault();
      if (save.disabled) return;
      message.textContent = ""; save.disabled = true;
      let result;
      try {
        result = await ctx.saveManualTrade({ symbol: symbol.value, market: t.market, side: t.side, quantity: qty.value, price: price.value, fee: fee.value, tax: tax.value, note: memo.value, date: date.value });
      } catch (err) { result = { error: "沒有存成功：" + (err.message || err) }; }
      if (!result.ok) { save.disabled = false; message.textContent = result.error || ""; if (result.error) message.scrollIntoView({ block: "nearest" }); return; }
      save.classList.add("is-done"); setText(saveText, "記下了");
      setTimeout(() => { closeSheet(); location.hash = "#/"; }, still() ? 500 : 900);
    } }, [side,
      el("div", { class: "mo-field" }, [el("div", { class: "mo-field-head" }, [el("label", { class: "mo-label", for: "moSymbol", text: "股票代號" }), market]), symbol, about, chips]),
      field("成交價", price), el("div", { class: "mo-field mo-qty" }, [el("label", { class: "mo-label", for: "moQty", text: "股數" }), ctx.stepper(qty, { onChange: refresh })]),
      sumLabel, el("p", { class: "mo-sheet-sum" }, [sum]), message, save,
      el("details", { class: "mo-details" }, [el("summary", { text: "日期、費用、備註" }), field("成交日期", date), el("div", { class: "mo-two" }, [field("手續費", fee), field("交易稅", tax)]), field("備註（選填）", memo)])]);
    [...form.children].forEach((n, i) => n.style.setProperty("--i", String(i)));
    const node = el("section", { class: "mo-sheet", role: "dialog", "aria-modal": "false", "aria-label": "新增交易" }, [el("div", { class: "mo-page" }, [el("h1", { text: "新增交易" }), form])]);
    const at = nav.plus.getBoundingClientRect();
    node.style.setProperty("--cx", `${at.left + at.width / 2}px`); node.style.setProperty("--cy", `${at.top + at.height / 2}px`);
    const onKey = (ev) => { if (ev.key === "Escape") { closeSheet(); nav.plus.focus(); } };
    document.addEventListener("keydown", onKey);
    document.getElementById("view").inert = true;
    document.body.appendChild(node);
    nav.plus.classList.add("is-open"); nav.plus.setAttribute("aria-label", "關閉新增交易"); nav.plus.setAttribute("aria-expanded", "true");
    sheet = { node, onKey };
    lookup();
  }

  /* ---------- 更多 ---------- */

  function mountMore() {
    const card = el("section", { class: "mo-card" });
    const groups = el("div");
    const node = el("div", { class: "mo-page mo-more" }, [el("div", { class: "mo-top" }, [el("h1", { class: "mo-title", text: "更多" })]), card, groups]);
    let sig = "";
    const chevron = () => motionIcon("M9 5l7 7-7 7", 18, 2.6);
    groups.append(...ctx.moreGroups().map(([title, items], gi) => el("section", { class: "mo-group mo-rise", style: `--i:${gi * 2 + 1}` }, [
      el("h2", { text: title }),
      ...items.map((it) => {
        const value = el("span", { class: "mo-dim" });
        if (it.preview) return accordion(it, value);
        const row = el(it.href ? "a" : "button", { class: "mo-more-row", ...(it.href ? { href: it.href } : { type: "button", onclick: () => { it.run(); refresh(); } }) },
          [el("strong", { text: it.title }), value]);
        if (it.href) row.appendChild(chevron());
        row.refresh = () => setText(value, it.value?.() || "");
        return row;
      })])));
    function accordion(it, value) {
      const inner = el("div", { class: "mo-acc-in" });
      const panel = el("div", { class: "mo-acc" }, [el("div", {}, [inner])]);
      let shown = "";
      const row = el("button", { type: "button", class: "mo-more-row", onclick: () => { ui.acc = ui.acc === it.title ? null : it.title; refresh(); } }, [el("strong", { text: it.title }), value, chevron()]);
      row.refresh = () => {
        const open = ui.acc === it.title;
        setText(value, it.value?.() || "");
        row.setAttribute("aria-expanded", String(open));
        panel.classList.toggle("is-open", open); panel.inert = !open;
        if (!open) { shown = ""; return; }
        const items = it.preview(), key = JSON.stringify(items);
        if (key === shown) return;
        inner.classList.toggle("mo-fresh", shown === ""); shown = key;
        const top = Math.max(...items.map((x) => Math.abs(x.n ?? 0)), 1e-9);
        inner.replaceChildren(...items.map((x, i) => el("div", { class: "mo-acc-item", style: `--i:${i}` }, [el("p", {}, [el("span", { text: x.a }), el("strong", { class: x.tone ? "mo-" + x.tone : "", text: x.b })]),
          x.n === undefined ? null : el("span", { class: "mo-track" }, [el("i", { style: `width:${Math.max(1, Math.abs(x.n) / top * 100).toFixed(1)}%` })])])),
          el("a", { class: "mo-acc-link", href: it.href, text: it.more || "看完整內容" }));
      };
      return el("div", {}, [row, panel]);
    }
    const refresh = () => groups.querySelectorAll(".mo-more-row").forEach((r) => r.refresh());
    return { name: "more", node, update() {
      const todos = ctx.todos();
      const next = JSON.stringify(todos.map((t) => [t.id, t.title, t.text]));
      if (next !== sig && !card.contains(document.activeElement)) {
        sig = next;
        card.replaceChildren(el("h2", { text: todos.length ? `${todos.length} 件事等你處理` : "都處理好了" }),
          ...todos.map((t) => el("div", { class: "mo-todo-item" }, [el("p", {}, [el("strong", { text: t.title }), el("span", { text: t.text })]),
            t.href ? el("a", { class: "btn btn-primary", href: t.href, text: t.action }) : null, t.node ? t.node() : null])));
        if (!todos.length) card.appendChild(el("p", { class: "mo-dim", text: "資料都是最新的。" }));
      }
      refresh();
    }, leave() {} };
  }

  /* ---------- 導覽 ---------- */

  // 個股明細蓋在原本那頁上，選單停在原本的位置
  const TABS = [["journal", "日誌", "#/"], ["holdings", "持股", "#/positions"], ["pnl", "損益", "#/pnl"], ["more", "更多", "#/more"]];
  let nav = null;
  function ensureNav() {
    if (nav) return;
    const pill = el("i", { class: "mo-nav-pill", "aria-hidden": "true" });
    const links = TABS.map(([id, text, href]) => { const a = el("a", { href }, [motionIcon(NAV_ICONS[id]), text]); a.dataset.tab = id; return a; });
    const plus = el("button", { type: "button", class: "mo-plus", "aria-label": "新增交易", onclick: () => (sheet ? closeSheet() : openSheet()) }, [motionIcon(NAV_ICONS.plus, 28, 2.4)]);
    const node = el("nav", { id: "moNav", "aria-label": "主選單" }, [pill, links[0], links[1], plus, links[2], links[3]]);
    document.getElementById("view").after(node);
    nav = { node, pill, links, plus };
    node.addEventListener("click", (ev) => { if (ev.target.closest("a")) closeSheet(); });
  }
  const tabOf = (route) => (route === "/" ? "journal" : route.startsWith("/stock/") ? page?.name || "holdings" : route === "/positions" ? "holdings" : ["/realized", "/chart", "/pnl", "/performance", "/stats"].includes(route) ? "pnl" : "more");
  function syncNav(route) {
    ensureNav();
    const tab = tabOf(route), at = TABS.findIndex(([id]) => id === tab);
    nav.pill.style.transform = `translateX(${[0, 1, 3, 4][at] * 100}%)`;
    for (const a of nav.links) { if (a.dataset.tab === tab) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); }
    nav.links[3].classList.toggle("has-dot", tab !== "more" && ctx.todos().length > 0);
  }

  /* ---------- 進出畫面 ---------- */

  const MOUNT = { "/": mountJournal, "/positions": mountHoldings, "/pnl": mountPnl, "/more": mountMore };
  const NAMES = { "/": "journal", "/positions": "holdings", "/pnl": "pnl", "/more": "more" };
  const root = el("div", { class: "mo-root" });

  function closeDetail() {
    if (!detail) return;
    const d = detail; detail = null;
    if (page) page.node.inert = false;
    if (still() || !root.isConnected) { d.node.remove(); return; }
    d.node.classList.remove("mo-opening");
    d.node.classList.add("mo-closing");
    d.node.inert = true;
    setTimeout(() => d.node.remove(), 360);
  }

  return {
    handles: (route) => route in MOUNT || route.startsWith("/stock/"),
    render(route, view) {
      const model = buildModel();
      const stock = route.startsWith("/stock/") ? decodeURIComponent(route.slice(7)) : null;
      if (!root.isConnected) view.replaceChildren(root);
      const want = stock ? page?.name || "holdings" : NAMES[route];
      if (page?.name !== want) {
        page?.leave(); page?.node.remove();
        const path = Object.keys(NAMES).find((r) => NAMES[r] === want);
        page = MOUNT[path]();
        root.prepend(page.node);
        window.scrollTo(0, 0);
      }
      page.update(model);
      if (!stock || (detail && detail.key !== stock)) closeDetail();
      if (stock && !detail) {
        detail = mountDetail(stock);
        const h = window.innerHeight;
        detail.node.style.setProperty("--t", `${Math.max(0, Math.min(h - 60, origin?.top ?? h / 2 - 30))}px`);
        detail.node.style.setProperty("--b", `${Math.max(0, Math.min(h - 60, h - (origin?.bottom ?? h / 2 + 30)))}px`);
        detail.node.classList.add("mo-opening");
        origin = null;
        page.node.inert = true;
        root.appendChild(detail.node);
        detail.back.focus({ preventScroll: true });
      }
      detail?.update(model);
      if (!stock) cameFromApp = false;
      syncNav(route);
    },
    // 還沒重畫的頁面沿用原本的內容，上面放一條返回列
    frame(route, title, view) {
      view.prepend(el("div", { class: "mo-subhead" }, [
        el("a", { class: "mo-back", href: tabOf(route) === "pnl" ? "#/pnl" : "#/more" }, [motionIcon("M15 5l-7 7 7 7", 20, 2.6), tabOf(route) === "pnl" ? "損益" : "更多"]), el("h1", { text: title })]));
      syncNav(route);
    },
    // 換回舊版面或登出時，把蓋在上面的東西也收掉
    closeAll() { closeSheet(); },
    leave() {
      if (!page && !detail) return;
      page?.leave(); page?.node.remove(); page = null;
      detail?.node.remove(); detail = null;
      root.remove();
    },
    resize() { if (root.isConnected && page) page.update(buildModel()); },
  };
}
