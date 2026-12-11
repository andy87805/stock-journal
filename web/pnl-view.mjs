// Chart presentation only. Values are supplied by the existing realized-P&L book.
export function pnlGeometry(points, mode = "cumulative") {
  if (!points.length || points.some(p => !Number.isFinite(p.value) || !Number.isFinite(p.period))) return null;
  const values = points.map(p => mode === "period" ? p.period : p.value);
  const low = Math.min(0, ...values), high = Math.max(0, ...values);
  const span = high - low || Math.max(1, Math.abs(high) * .1);
  const min = low - span * .12, max = high + span * .12;
  const x = i => points.length === 1 ? 378 : 68 + i / (points.length - 1) * 620;
  const y = value => 22 + (max - value) / (max - min) * 312;
  return { values, min, max, zero: y(0), coords: values.map((v, i) => ({ x: x(i), y: y(v) })) };
}

let pnlChartId = 0;
export function pnlView(points, { currency, formatMoney, formatNumber }) {
  const node = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const root = node("section", "pnl-experience");
  if (!pnlGeometry(points)) {
    root.append(node("p", "muted", points.length ? "損益數值需要核對，暫不繪製走勢。" : "尚無已實現損益，有平倉紀錄後會出現走勢。"));
    return root;
  }
  const colorClass = value => value > 0 ? "pnl-positive" : value < 0 ? "pnl-negative" : "";
  const money = value => (value > 0 ? "+" : "") + formatMoney(value, currency);
  const intro = node("div", "exposure-intro");
  const heading = node("div");
  heading.append(node("p", "exposure-eyebrow", "PERFORMANCE / REALIZED P&L"), node("h2", "exposure-heading", "每一次平倉，累積成軌跡"));
  intro.append(heading, node("span", "exposure-currency mono", currency));
  const summary = node("div", "pnl-summary");
  const best = points.reduce((a, b) => b.period > a.period ? b : a);
  const worst = points.reduce((a, b) => b.period < a.period ? b : a);
  for (const [title, value, note] of [
    ["累計已實現", points.at(-1).value, points.length + " 個有平倉紀錄的期間"],
    ["最佳單期", best.period, best.key || best.label],
    ["最低單期", worst.period, worst.key || worst.label],
  ]) {
    const tile = node("div", "pnl-metric");
    tile.append(node("span", "row-sub", title), node("strong", "mono " + colorClass(value), money(value)), node("span", "row-sub", note));
    summary.append(tile);
  }
  const toolbar = node("div", "pnl-toolbar");
  const modes = node("div", "seg");
  modes.setAttribute("role", "group"); modes.setAttribute("aria-label", "走勢呈現方式");
  const modeButtons = [];
  let mode = "cumulative", selected = points.length - 1;
  for (const [value, text] of [["cumulative", "累計曲線"], ["period", "單期損益"]]) {
    const button = node("button", value === mode ? "active" : "", text);
    button.type = "button"; button.setAttribute("aria-pressed", String(value === mode));
    button.onclick = () => {
      mode = value;
      modeButtons.forEach(([v, b]) => { b.classList.toggle("active", v === mode); b.setAttribute("aria-pressed", String(v === mode)); });
      draw();
    };
    modeButtons.push([value, button]); modes.append(button);
  }
  toolbar.append(modes, node("span", "row-sub", "紅：獲利 · 綠：虧損"));
  const detail = node("div", "pnl-detail");
  const dateLabel = node("strong", "mono pnl-date");
  const detailValues = node("div", "pnl-detail-values");
  detail.append(dateLabel, detailValues);
  const graph = node("div", "pnl-graph");
  const sliderLabel = node("label", "pnl-scrubber");
  const caption = node("span", "row-sub", "拖曳查看各期 · 鍵盤 ← → 切換");
  const slider = node("input", "pnl-slider");
  slider.type = "range"; slider.min = "0"; slider.max = String(Math.max(1, points.length - 1)); slider.step = "1";
  slider.value = String(selected); slider.disabled = points.length === 1;
  slider.setAttribute("aria-label", "查看損益期間");
  sliderLabel.append(caption, slider);
  const live = node("span", "exposure-sr"); live.setAttribute("role", "status");
  const ns = (tag, attrs) => {
    const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    return n;
  };
  let cursor, dot, geometry;
  const select = (index, announce = false) => {
    selected = Math.max(0, Math.min(points.length - 1, index));
    const p = points[selected], c = geometry.coords[selected];
    dateLabel.textContent = p.key || p.label;
    detailValues.replaceChildren(node("span", colorClass(p.period), "單期 " + money(p.period)), node("span", colorClass(p.value), "累計 " + money(p.value)));
    cursor.setAttribute("x1", c.x); cursor.setAttribute("x2", c.x);
    dot.setAttribute("cx", c.x); dot.setAttribute("cy", c.y);
    dot.classList.toggle("pnl-dot-negative", geometry.values[selected] < 0);
    slider.value = String(selected);
    slider.style.setProperty("--v", (points.length > 1 ? (selected / (points.length - 1)) * 100 : 100) + "%");
    slider.setAttribute("aria-valuetext", (p.key || p.label) + "，單期 " + money(p.period) + "，累計 " + money(p.value));
    if (announce) live.textContent = slider.getAttribute("aria-valuetext");
  };
  const draw = () => {
    geometry = pnlGeometry(points, mode);
    const svg = ns("svg", { viewBox: "0 0 720 380", class: "pnl-svg", role: "img", "aria-label": (mode === "period" ? "單期" : "累計已實現") + "損益走勢；完整數值可透過下方滑桿查看" });
    const id = "pnl-gradient-" + ++pnlChartId;
    const defs = ns("defs", {}), gradient = ns("linearGradient", { id, x1: "0", y1: "0", x2: "0", y2: "1" });
    gradient.append(ns("stop", { offset: "0%", "stop-color": "var(--accent)", "stop-opacity": ".22" }), ns("stop", { offset: "100%", "stop-color": "var(--accent)", "stop-opacity": ".015" }));
    defs.append(gradient); svg.append(defs);
    for (let i = 0; i <= 4; i++) {
      const y = 22 + i * 78, v = geometry.max - i / 4 * (geometry.max - geometry.min);
      svg.append(ns("line", { x1: 68, x2: 688, y1: y, y2: y, class: "pnl-grid" }));
      const label = ns("text", { x: 58, y: y + 4, "text-anchor": "end", class: "pnl-axis" });
      const abs = Math.abs(v);
      label.textContent = abs >= 1e9 ? formatNumber(v / 1e9, 1) + "B" : abs >= 1e6 ? formatNumber(v / 1e6, 1) + "M" : abs >= 1000 ? formatNumber(v / 1000, 1) + "k" : formatNumber(v, abs < 1 ? 2 : 0);
      svg.append(label);
    }
    svg.append(ns("line", { x1: 68, x2: 688, y1: geometry.zero, y2: geometry.zero, class: "pnl-zero" }));
    const coords = geometry.coords;
    if (mode === "cumulative" && points.length > 1) {
      const d = coords.map((c, i) => (i ? "L" : "M") + c.x + "," + c.y).join(" ");
      svg.append(ns("path", { d: d + " L688," + geometry.zero + " L68," + geometry.zero + " Z", fill: "url(#" + id + ")", class: "pnl-area" }));
      svg.append(ns("path", { d, fill: "none", pathLength: 1, class: "pnl-line" }));
    } else if (mode === "period") {
      const width = Math.min(36, 420 / points.length);
      coords.forEach((c, i) => svg.append(ns("rect", { x: c.x - width / 2, y: Math.min(c.y, geometry.zero), width, height: Math.max(1, Math.abs(geometry.zero - c.y)), rx: Math.min(3, width / 3), class: "pnl-bar " + (geometry.values[i] < 0 ? "is-negative" : geometry.values[i] > 0 ? "is-positive" : "is-zero") })));
    }
    const step = Math.max(1, Math.ceil(points.length / 4));
    coords.forEach((c, i) => {
      if (i % step && i !== points.length - 1) return;
      const label = ns("text", { x: c.x, y: 365, "text-anchor": points.length === 1 ? "middle" : i === 0 ? "start" : i === points.length - 1 ? "end" : "middle", class: "pnl-axis" });
      label.textContent = points[i].label; svg.append(label);
    });
    cursor = ns("line", { x1: 0, x2: 0, y1: 15, y2: 334, class: "pnl-cursor" });
    dot = ns("circle", { cx: 0, cy: 0, r: 5, class: "pnl-dot" });
    svg.append(cursor, dot);
    const pick = e => {
      const bounds = svg.getBoundingClientRect();
      if (!bounds.width) return;
      const x = (e.clientX - bounds.left) / bounds.width * 720;
      select(Math.round((x - 68) / 620 * (points.length - 1)));
    };
    svg.addEventListener("pointerdown", pick);
    svg.addEventListener("pointermove", e => { if (e.pointerType === "mouse" || e.buttons === 1) pick(e); });
    graph.replaceChildren(svg); select(selected);
  };
  slider.addEventListener("input", () => select(Number(slider.value)));
  slider.addEventListener("change", () => select(Number(slider.value), true));
  root.append(intro, summary, toolbar, detail, graph, sliderLabel,
    node("p", "pnl-footnote", "依平倉日期分組的已實現損益，不是總資產或報酬率。只列有紀錄的期間，相鄰點等距；不補造空白日期。" + (points.length === 1 ? "目前僅一期，顯示單點而不延伸成虛構走勢。" : "")), live);
  draw();
  return root;
}
