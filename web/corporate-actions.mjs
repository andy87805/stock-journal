// 公司行動（分拆）的成本分攤。App、快照（sync/value_snapshot.mjs）與同步腳本共用。
//
// 分拆時舊股的成本要依比例分給新股：舊股保留 parentBasisPct%，其餘移到新股；
// 不足一股的新股由券商賣掉給現金（Cash In Lieu），視為賣出那一小部分。
// 比例由使用者對照券商顯示的成本（或公司公告的 Form 8937）確認後才套用，程式不自己假設。

// 已核對的事件：比例與日期取自 Comcast 2026-01-05 公告（每 25 股 CMCSA 配 1 股 VSNT，2026-01-02 收盤後生效）。
export const SPINOFFS = {
  "CMCSA-VSNT-2026-01-02": {
    id: "CMCSA-VSNT-2026-01-02", parent: "CMCSA", child: "VSNT", market: "US", currency: "USD",
    date: "2026-01-02", effective: "2026-01-03", ratio: 1 / 25,
    // 第三方整理（iClub）引用 Comcast Form 8937：以 2026-01-05 開盤收盤均價計算，CMCSA 保留 94.55%。
    // 只當預設提示，使用者要對照嘉信的成本確認。
    suggestedParentBasisPct: 94.55,
  },
};

// stored：users/{uid}/corporateActions 的文件；只採用已確認且對得上定義的。
export function confirmedSpinoffs(stored = []) {
  const out = [];
  for (const doc of stored || []) {
    const def = SPINOFFS[doc?.id];
    if (!def || doc.confirmed !== true) continue;
    const pct = Number(doc.parentBasisPct);
    if (!(pct > 0 && pct < 100)) continue;
    const cash = doc.cashInLieu === null || doc.cashInLieu === undefined ? null : Number(doc.cashInLieu);
    out.push({ ...def, parentBasisPct: pct, cashInLieu: Number.isFinite(cash) ? cash : null });
  }
  return out;
}

export function validateSpinoffConfirmation(id, input, now = new Date()) {
  const def = SPINOFFS[id];
  if (!def) throw new Error("未知的公司行動。");
  if (input.confirmed !== true) throw new Error("請確認已對照嘉信顯示的成本。");
  const pctText = String(input.parentBasisPct ?? "").trim();
  const pct = Number(pctText);
  if (!pctText || !(pct > 0 && pct < 100)) throw new Error(`${def.parent} 保留的成本比例要在 0–100% 之間（不含 0 與 100）。`);
  const cashText = String(input.cashInLieu ?? "").trim();
  let cashInLieu = null;
  if (cashText) {
    cashInLieu = Number(cashText);
    if (!Number.isFinite(cashInLieu) || cashInLieu < 0 || cashInLieu > 1e6) throw new Error("零股現金要是 0 以上的金額。");
  }
  if (input.needsCash && cashInLieu === null) throw new Error(`有不足一股的 ${def.child}，請填嘉信的 Cash In Lieu 金額（沒有就填 0）。`);
  return { id, parentBasisPct: pct, cashInLieu, confirmed: true, confirmedAt: now.toISOString() };
}

// 預覽／套用時用：分拆前持有 parentShares 股、平均成本 avgCost。
export function spinoffAllocation(action, parentShares, avgCost) {
  const childShares = parentShares * action.ratio;
  const whole = Math.floor(childShares + 1e-9);
  const fraction = childShares - whole > 1e-6 ? childShares - whole : 0;
  const parentCost = parentShares * avgCost;
  const childCost = parentCost * (1 - action.parentBasisPct / 100);
  return { childShares, whole, fraction, parentCostBefore: parentCost, parentCostAfter: parentCost - childCost, childCost };
}

// 由券商持股檔反推舊股保留的成本比例：分拆後券商顯示的舊股成本 ÷ 分拆前 App 算出的舊股成本。
// 只在分拆後沒有再買賣舊股（券商股數 = 分拆前股數）時成立，否則回傳 { pct: null, why }。
// 合理範圍限制在 50–100%：分拆出去的子公司一般只占小部分，超出範圍多半是資料對不上。
export function basisPctFromBroker(pre, broker) {
  if (!pre || !(pre.shares > 0) || !(pre.avgCost > 0)) return { pct: null, why: "App 找不到分拆前的持股" };
  if (!broker || !(broker.quantity > 0)) return { pct: null, why: "嘉信持股檔沒有這檔" };
  if (Math.abs(broker.quantity - pre.shares) > 1e-4) {
    return { pct: null, why: `嘉信 ${broker.quantity} 股與分拆前 ${pre.shares} 股不同，分拆後應有買賣，無法反推` };
  }
  if (!(broker.costBasis > 0)) return { pct: null, why: "嘉信持股檔沒有成本" };
  const pct = Math.round((broker.costBasis / (pre.shares * pre.avgCost)) * 1e6) / 1e4;
  if (!(pct > 50 && pct < 100)) return { pct: null, why: `算出的比例 ${pct}% 不合理，請手動核對` };
  return { pct, why: null };
}
