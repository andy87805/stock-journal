// Presentation only: receives the existing exposure calculation without changing it.
export function exposureView(slices, { currency, mode, formatMoney, formatNumber, colors }) {
  const make = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const rows = slices.filter(s => Number.isFinite(s.value) && s.value > 0);
  const total = rows.reduce((sum, s) => sum + s.value, 0);
  const root = make("div", "exposure-experience");
  if (!total || !Number.isFinite(total)) {
    root.append(make("p", "muted", "尚無可呈現的正值部位，請先核對市值或成本。"));
    return root;
  }
  const pct = value => formatNumber(value / total * 100, 1) + "%";
  const header = make("div", "exposure-intro");
  const heading = make("div");
  heading.append(make("p", "exposure-eyebrow", "PORTFOLIO / ALLOCATION"), make("h2", "exposure-heading", "看見資金的分布"));
  header.append(heading, make("span", "exposure-currency mono", currency + " · " + (mode === "sector" ? "產業" : "個股")));
  const summary = make("div", "exposure-summary");
  const top3 = rows.slice(0, 3).reduce((sum, s) => sum + s.value, 0);
  for (const [label, value, note] of [
    ["最大占比", pct(rows[0].value), rows[0].label || rows[0].name],
    ["前 " + Math.min(3, rows.length) + " 項合計", pct(top3), "占本圖估值總額"],
    [mode === "sector" ? "產業分類" : "持股項目", String(rows.length).padStart(2, "0"), mode === "sector" ? "含尚未分類項目" : "依目前市場篩選"],
  ]) {
    const card = make("div", "exposure-metric");
    card.append(make("span", "row-sub", label), make("strong", "mono", value), make("span", "exposure-metric-note", note));
    summary.append(card);
  }
  const layout = make("div", "exposure-layout");
  const stage = make("div", "exposure-stage");
  const ring = make("div", "exposure-ring");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 320 320");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "exposure-svg");
  const circle = (radius, cls) => {
    const node = document.createElementNS(svg.namespaceURI, "circle");
    for (const [key, value] of Object.entries({ cx: 160, cy: 160, r: radius, fill: "none", class: cls })) node.setAttribute(key, value);
    svg.append(node);
    return node;
  };
  circle(147, "exposure-orbit");
  circle(120, "exposure-track");
  const arcs = [], buttons = [];
  let start = 0, pinned = -1;
  const center = make("button", "exposure-center");
  center.type = "button";
  center.setAttribute("aria-label", "清除選取，顯示全部曝險");
  const centerLabel = make("span", "exposure-center-label", "估值總額");
  const centerPct = make("strong", "exposure-center-pct mono", "100%");
  const centerValue = make("span", "exposure-center-value mono", formatMoney(total, currency));
  const centerHint = make("span", "exposure-center-hint", "點選區塊探索");
  center.append(centerLabel, centerPct, centerValue, centerHint);
  const announce = make("span", "exposure-sr");
  announce.setAttribute("role", "status");
  const highlight = index => {
    arcs.forEach((arc, i) => {
      arc.classList.toggle("is-dimmed", index >= 0 && i !== index);
      arc.classList.toggle("is-active", index === i);
    });
    buttons.forEach((button, i) => {
      button.classList.toggle("is-active", index === i);
      button.setAttribute("aria-pressed", String(pinned === i));
    });
    const selected = rows[index];
    centerLabel.textContent = selected ? selected.label || selected.name : "估值總額";
    centerPct.textContent = selected ? pct(selected.value) : "100%";
    centerValue.textContent = formatMoney(selected ? selected.value : total, currency);
    centerHint.textContent = selected ? "點中央回到全部" : "點選區塊探索";
    ring.style.setProperty("--focus-color", index >= 0 ? colors[index % colors.length] : "var(--accent)");
  };
  const select = index => {
    pinned = pinned === index ? -1 : index;
    highlight(pinned);
    announce.textContent = pinned >= 0 ? (rows[pinned].label || rows[pinned].name) + "，占比 " + pct(rows[pinned].value) : "顯示全部曝險";
  };
  const bind = (node, i) => {
    node.addEventListener("pointerenter", e => { if (e.pointerType === "mouse") highlight(i); });
    node.addEventListener("pointerleave", () => highlight(pinned));
    node.addEventListener("click", () => select(i));
  };
  const listPanel = make("div", "exposure-breakdown");
  const listHeading = make("div", "exposure-list-heading");
  listHeading.append(make("h3", "row-title", mode === "sector" ? "產業分布" : "持股分布"), make("span", "row-sub", "依金額排序"));
  const list = make("div", "exposure-list");
  rows.forEach((s, i) => {
    const share = s.value / total * 100;
    const gap = rows.length === 1 ? 0 : Math.min(.7, share * .12);
    const arc = circle(120, "exposure-arc");
    arc.setAttribute("pathLength", "100");
    arc.setAttribute("stroke", colors[i % colors.length]);
    arc.setAttribute("stroke-dasharray", (share - gap) + " 100");
    arc.setAttribute("stroke-dashoffset", String(-start - gap / 2));
    arc.setAttribute("transform", "rotate(-90 160 160)");
    arc.style.setProperty("--arc-length", String(share - gap));
    arc.style.setProperty("--enter-delay", Math.min(i * 24, 220) + "ms");
    start += share;
    bind(arc, i); arcs.push(arc);
    const button = make("button", "exposure-item");
    button.type = "button";
    button.setAttribute("aria-pressed", "false");
    button.setAttribute("aria-label", (s.label || s.name) + "，" + formatMoney(s.value, currency) + "，占比 " + pct(s.value));
    button.style.setProperty("--slice-color", colors[i % colors.length]);
    button.style.setProperty("--enter-delay", Math.min(i * 35, 280) + "ms");
    const rank = make("span", "exposure-rank mono", String(i + 1).padStart(2, "0"));
    const body = make("span", "exposure-item-body");
    const title = make("span", "exposure-item-title");
    title.append(make("span", "exposure-item-name", s.label || s.name), make("strong", "mono", pct(s.value)));
    const track = make("span", "exposure-bar");
    const fill = make("span", "exposure-bar-fill");
    fill.style.width = share + "%";
    track.append(fill);
    body.append(title, make("span", "exposure-item-value mono", formatMoney(s.value, currency)), track);
    button.append(rank, body);
    button.addEventListener("focus", () => highlight(i));
    button.addEventListener("blur", () => highlight(pinned));
    bind(button, i); buttons.push(button); list.append(button);
  });
  center.addEventListener("click", () => { pinned = -1; highlight(-1); announce.textContent = "顯示全部曝險"; });
  root.addEventListener("keydown", e => { if (e.key === "Escape") { pinned = -1; highlight(-1); } });
  ring.append(svg, center);
  stage.append(ring, make("p", "exposure-instruction", "滑過預覽 · 點選固定 · Esc 清除"));
  listPanel.append(listHeading, list);
  layout.append(stage, listPanel);
  root.append(header, summary, layout, announce);
  if (rows.length !== slices.length) root.append(make("p", "row-sub", (slices.length - rows.length) + " 項非正值或無效估值未納入此圖，請先核對資料。"));
  return root;
}
