// Synthetic offline browser smoke test. No Firebase, account login, or network.
// PLAYWRIGHT_MODULE may point to an existing external Playwright installation.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
(async () => {
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "msedge", headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", r => r.abort());
    await page.setContent(fs.readFileSync("web/index.html", "utf8").replace(/<script[\s\S]*?<\/script>/g, ""));
    for (const css of ["styles", "motion"]) await page.addStyleTag({ content: fs.readFileSync(`web/${css}.css`, "utf8") });
    for (const name of ["performance", "option-marks", "broker-baseline", "cashflows", "cash-balance", "reconciliation", "exposure-view", "pnl-view", "trade-form", "import-freshness", "allocation", "corporate-actions", "schwab-positions", "motion", "motion-ui"]) {
      const source = fs.readFileSync("web/" + name + ".mjs", "utf8");
      const names = [...source.matchAll(/export (?:async )?(?:function|const) (\w+)/g)].map(m => m[1]);
      await page.addScriptTag({ content: "(()=>{" + source.replace(/^import .*$/gm, "").replace(/export /g, "") + ";Object.assign(window,{" + names.join(",") + "});})();" });
    }
    const source = fs.readFileSync("web/app.js", "utf8");
    await page.addScriptTag({ content: fs.readFileSync("web/sectors.mjs", "utf8").replace(/export /g, "") + fs.readFileSync("web/symbol-aliases.mjs", "utf8").replace(/export /g, "") + 'const session={owner:false,uid:"synthetic",email:"test@example.invalid"};const auth={currentUser:{emailVerified:true}};const OWNER_UID="owner";' +
      source.slice(source.indexOf("const state ="), source.indexOf('window.addEventListener("hashchange"')) + `
      state.ready=true;state.cashflowsLoaded=true;state.snapshotsLoaded=true;
      document.getElementById('authGate').classList.add('hidden');
      document.getElementById('topbar').classList.remove('hidden');
      document.getElementById('view').classList.remove('hidden');
      state.snapshots=[{date:'2026-09-01',complete:true,totalAssetsTwd:1000,holdingsComplete:true,knownHoldingsValueTwd:1000,benchmarks:{SPY:{valueTwd:100}}},{date:'2026-09-11',complete:true,totalAssetsTwd:1100,holdingsComplete:true,knownHoldingsValueTwd:1100,benchmarks:{SPY:{valueTwd:105}}}];
      state.options=[{id:'test',underlying:'TEST',market:'US',currency:'USD',expiry:'2099-10-16',kind:'C',strike:100,side:'short',remainingContracts:2,contracts:2,status:'open',staleOpen:false,events:[],realizedPnl:null}];
      state.positions=[{symbol:'2330',market:'TW',currency:'TWD',shares:1,marketValue:600,totalCost:500},{symbol:'0050',market:'TW',currency:'TWD',shares:1,marketValue:300,totalCost:250},{symbol:'TEST',market:'TW',currency:'TWD',shares:1,marketValue:100,totalCost:80}];
      state.symbols={'TW:2330':{name:'台積電'},'TW:0050':{name:'元大台灣50'}};
      state.realized=[100,-40,200,-80,120].map((pnl,i)=>({symbol:'TEST',market:'TW',currency:'TWD',sellDate:new Date(2026,i,12),pnl,entryCost:100}));
    ` });
    // 新版手機畫面：日誌 → 展開色塊 → 個股明細 → 持股 → 更多 → 換回舊版面
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => {
      window.addEventListener("hashchange", render);
      const day = new Date(Date.now() + 8 * 3600000 - 86400000).toISOString().slice(0, 10);
      window.keepSnapshots = state.snapshots;
      state.positions.forEach((p) => { p.unrealizedPnl = p.marketValue - p.totalCost; });
      state.snapshots = [{ date: day, holdings: [{ symbol: "2330", market: "TW", currency: "TWD", shares: 1, marketValue: 500 }, { symbol: "0050", market: "TW", currency: "TWD", shares: 1, marketValue: 310 }] }];
      location.hash = "#/"; render();
    });
    assert.equal(await page.locator("#topbar").isVisible(), false);
    assert.equal(await page.locator(".mo-journal .mo-total .roll-sr").innerText(), "1,000");
    assert.match(await page.locator(".mo-journal .mo-change").innerText(), /漲 90/); // 600-500 + 300-310；TEST 沒有前一天的價格
    assert.equal(await page.locator(".mo-tile").count(), 3);
    await page.locator(".mo-tile").first().click();
    assert.equal(await page.locator(".mo-tile.is-open").count(), 1);
    await page.evaluate(() => { window.keepTile = document.querySelector(".mo-tile"); render(); });
    assert.equal(await page.evaluate(() => window.keepTile.isConnected), true, "資料更新不可重建色塊");
    await page.locator(".mo-open-link").click();
    assert.match(await page.locator(".mo-detail").innerText(), /台積電 2330[\s\S]*賺 100（\+20\.0%）/);
    await page.locator(".mo-back").click();
    await page.waitForFunction(() => !document.querySelector(".mo-detail"));
    await page.locator('#moNav a[href="#/positions"]').click();
    await page.locator(".mo-item").first().waitFor();
    assert.equal(await page.locator(".mo-item").count(), 3);
    await page.getByRole("button", { name: "漲跌" }).click();
    await page.locator('#moNav a[href="#/more"]').click();
    const exposureRow = page.locator("button.mo-more-row", { hasText: "曝險" });
    await exposureRow.click();
    assert.equal(await exposureRow.getAttribute("aria-expanded"), "true");
    assert.ok(await page.locator(".mo-acc.is-open .mo-acc-item").count() >= 1);
    // 每一個預覽都要能展開，不能出現程式錯誤或空白
    for (const name of ["資產快照", "股利", "選擇權", "交易統計", "交易紀錄與匯入", "入出金與現金", "提醒", "曝險"]) {
      const row = page.locator("button.mo-more-row", { hasText: name });
      if (await row.getAttribute("aria-expanded") !== "true") await row.click();
      assert.doesNotMatch(await page.locator(".mo-acc.is-open").innerText(), /undefined|NaN|null/, name);
      assert.equal(await page.locator(".mo-acc.is-open").count(), 1, name);
    }
    await page.locator('.mo-acc.is-open a[href="#/exposure"]').click();
    assert.equal(await page.locator(".mo-subhead h1").innerText(), "曝險");
    for (const route of ["/", "/positions", "/pnl", "/more", "/stock/TW%3A2330", "/ledger", "/realized", "/options", "/reconciliation", "/cashflows", "/snapshots", "/dividends", "/reminders", "/trash", "/account", "/stats", "/chart", "/performance"]) {
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.evaluate(r => { location.hash = "#" + r; render(); }, route);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `新版 ${route} ${width}px 左右超出`);
        assert.doesNotMatch(await page.locator("#view").innerText(), /資料需要核對/, route);
        // iPhone 遇到小於 16px 的輸入框會自動放大整頁
        assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("input:not([type=checkbox]):not([type=range]), select, textarea")].filter(n => parseFloat(getComputedStyle(n).fontSize) < 16).map(n => n.id || n.outerHTML.slice(0, 80))), [], route);
      }
    }
    // 損益：月曆點一天會回到日誌的那一天
    await page.locator('#moNav a[href="#/pnl"]').click();
    await page.locator(".mo-pnl").waitFor();
    assert.equal(await page.locator(".mo-bar-box").count(), 12);
    assert.equal(await page.locator(".mo-cell:not([disabled])").count(), 1);
    await page.locator(".mo-cell:not([disabled])").click();
    await page.waitForFunction(() => document.querySelector(".mo-journal"));

    // 新增交易：缺欄位要擋、寫入失敗要講、成功才關；寫入內容和舊表單相同
    await page.evaluate(() => { window.realAdd = addManualTrade; window.wrote = []; addManualTrade = async (t) => { if (window.failOnce) { window.failOnce = false; throw new Error("測試斷線"); } window.wrote.push(t); }; });
    await page.locator(".mo-plus").click();
    await page.locator(".mo-save").click();
    assert.ok((await page.locator(".mo-sheet .form-error").innerText()).length > 0);
    await page.locator("#moSymbol").fill("AAPL");
    assert.equal(await page.locator('.mo-sheet [aria-label="市場"] [aria-pressed="true"]').innerText(), "美股");
    await page.locator("#moSymbol").fill("2330");
    assert.equal(await page.locator('.mo-sheet [aria-label="市場"] [aria-pressed="true"]').innerText(), "台股");
    await page.locator("#moTradePrice").fill("600");
    await page.locator("#moQty").fill("2");
    assert.equal(await page.locator(".mo-sheet-sum .roll-sr").innerText(), "1,200");
    await page.evaluate(() => { window.failOnce = true; });
    await page.locator(".mo-save").click();
    assert.match(await page.locator(".mo-sheet .form-error").innerText(), /沒有存成功/);
    assert.equal(await page.evaluate(() => window.wrote.length), 0);
    assert.equal(await page.locator("#moQty").inputValue(), "2", "失敗時不可清掉已填的內容");
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert.ok(await page.locator(".mo-sheet").evaluate(n => n.scrollWidth <= n.clientWidth), `新增交易 ${width}px 左右超出`);
    }
    await page.locator(".mo-save").click();
    await page.waitForFunction(() => !document.querySelector(".mo-sheet"));
    const wrote = await page.evaluate(() => { addManualTrade = window.realAdd; return window.wrote; });
    assert.equal(wrote.length, 1);
    assert.deepEqual([wrote[0].symbol, wrote[0].market, wrote[0].side, wrote[0].quantity, wrote[0].price, wrote[0].currency], ["2330", "TW", "buy", 2, 600, "TWD"]);
    await page.locator(".mo-plus").click();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".mo-sheet"));
    assert.equal(await page.evaluate(() => document.getElementById("view").inert), false);

    await page.evaluate(() => { location.hash = "#/more"; render(); });
    await page.locator(".mo-more-row", { hasText: "換回舊版面" }).click();
    assert.equal(await page.locator("#topbar").isVisible(), true);
    assert.equal(await page.locator("#moNav").isVisible(), false);
    assert.equal(await page.locator(".mo-root").count(), 0);
    assert.equal(await page.getByRole("button", { name: /改用新版畫面/ }).count(), 1);
    await page.evaluate(() => { state.snapshots = window.keepSnapshots; window.removeEventListener("hashchange", render); });
    await page.emulateMedia({ reducedMotion: null });
    // 以下檢查舊版面。總覽新版／原版切換：預設新版，切到原版是六張卡片，再切回來
    await page.evaluate(() => { location.hash = "#/"; render(); });
    assert.equal(await page.locator(".ov-hero").count(), 1);
    await page.getByRole("button", { name: /換回原版總覽/ }).click();
    assert.equal(await page.locator(".ov-hero").count(), 0);
    assert.ok(await page.locator("#view .stat-grid .stat").count() >= 3);
    await page.getByRole("button", { name: "改用新版總覽" }).click();
    assert.equal(await page.locator(".ov-hero").count(), 1);
    // 數量加減：+ 兩次、− 一次，小計跟著成交價更新；通知會出現在畫面上
    await page.evaluate(() => { location.hash = "#/ledger"; render(); toggleTradeForm(); });
    await page.locator('#tradeForm input[placeholder="成交價"]').fill("10");
    await page.getByRole("button", { name: "增加" }).click();
    await page.getByRole("button", { name: "增加" }).click();
    await page.getByRole("button", { name: "減少" }).click();
    assert.equal(await page.locator('#tradeForm input[placeholder="股數"]').inputValue(), "1");
    assert.match(await page.locator("#tradeForm .step-sub").innerText(), /10\.00/);
    await page.evaluate(() => toast("交易紀錄匯入完成", "寫入 3 筆"));
    assert.match(await page.locator("#toasts").innerText(), /匯入完成[\s\S]*寫入 3 筆/);
    await page.evaluate(() => { document.getElementById("toasts").remove(); toggleTradeForm(); });
    const results = [];
    for (const theme of ["dark", "light"]) for (const width of [375, 430, 1440]) {
      await page.setViewportSize({ width, height: 950 });
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      for (const route of ["/performance", "/options", "/reconciliation", "/snapshots", "/cashflows", "/exposure", "/chart"]) {
        await page.evaluate(route => { location.hash = "#" + route; render(); }, route);
        if (route === "/performance") {
          await page.locator("#view input[type=checkbox]").check();
          await page.getByRole("button", { name: "計算績效" }).click();
          assert.match(await page.locator("#view").innerText(), /10\.00%/);
          assert.equal(await page.locator("#view svg.chart").count(), 2);
        }
        if (route === "/exposure") {
          assert.equal(await page.locator('.exposure-arc').count(), 3);
          await page.locator('.exposure-item').first().click();
          assert.equal(await page.locator('.exposure-center-pct').innerText(), '60.0%');
          assert.equal(await page.locator('.exposure-arc.is-dimmed').count(), 2);
          assert.equal(await page.locator('.exposure-item[aria-pressed=true]').count(), 1);
          await page.keyboard.press('Escape');
          assert.equal(await page.locator('.exposure-center-pct').innerText(), '100%');
          assert.equal(await page.locator('.exposure-arc.is-dimmed').count(), 0);
          if (process.env.EXPOSURE_SCREENSHOT && width === 375 && theme === 'dark') await page.screenshot({path:process.env.EXPOSURE_SCREENSHOT,fullPage:true,animations:'disabled'});
        }
        if (route === '/chart') {
          assert.match(await page.locator('.pnl-metric').first().innerText(),/300/);
          await page.locator('.pnl-svg').evaluate(svg=>{
            const rect=svg.getBoundingClientRect();
            svg.dispatchEvent(new PointerEvent('pointerdown',{clientX:rect.left+rect.width*68/720,pointerType:'touch',bubbles:true}));
          });
          assert.equal(await page.locator('.pnl-date').innerText(),'2026-01');
          await page.getByRole('slider',{name:'查看損益期間'}).focus();
          await page.keyboard.press('Home');
          assert.equal(await page.locator('.pnl-date').innerText(),'2026-01');
          await page.keyboard.press('ArrowRight');
          assert.equal(await page.locator('.pnl-date').innerText(),'2026-02');
          await page.getByRole('button',{name:'單期損益',exact:true}).click();
          assert.equal(await page.locator('.pnl-bar.is-negative').count(),2);
          assert.equal(await page.locator('.pnl-bar').count(),5);
          await page.getByRole('button',{name:'累計曲線',exact:true}).click();
          await page.getByRole('slider',{name:'查看損益期間'}).focus();
          await page.keyboard.press('End');
          if(process.env.PNL_SCREENSHOT && width===375 && theme==='dark') {
            await page.evaluate(()=>window.scrollTo(0,0));
            await page.screenshot({path:process.env.PNL_SCREENSHOT,fullPage:true,animations:'disabled'});
          }
        }
        const result = await page.evaluate(() => ({ width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth,
          error: document.querySelector("#view").innerText.includes("資料需要核對") }));
        results.push({ theme, route, ...result });
        assert.equal(result.overflow, 0, JSON.stringify(results));
        assert.equal(result.error, false);
        if (process.env.UI_SCREENSHOT && width === 375 && theme === "dark" && route === "/performance") await page.screenshot({ path: process.env.UI_SCREENSHOT, fullPage: true });
      }
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(()=>{location.hash='#/chart';render();});
    assert.equal(await page.locator('.pnl-line').evaluate(n=>getComputedStyle(n).animationName),'none');
    await page.getByRole('button',{name:'年',exact:true}).click();
    assert.equal(await page.locator('.pnl-line').count(),0);
    assert.equal(await page.getByRole('slider',{name:'查看損益期間'}).isDisabled(),true);
    await page.evaluate(()=>{state.realized=[];render();});
    assert.match(await page.locator('#view').innerText(),/尚無已實現損益/);
    await page.evaluate(() => {
      location.hash='#/exposure';state.positions=state.positions.slice(0,1);render();
    });
    assert.equal(await page.locator('.exposure-arc').getAttribute('stroke-dasharray'), '100 100');
    assert.equal(await page.locator('.exposure-arc').evaluate(n=>getComputedStyle(n).animationName), 'none');
    await page.locator('.exposure-item').focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('.exposure-item').getAttribute('aria-pressed'), 'true');
    await page.getByRole('button',{name:'清除選取，顯示全部曝險'}).click();
    assert.equal(await page.locator('.exposure-item').getAttribute('aria-pressed'), 'false');
    await page.setViewportSize({width:375,height:950});
    await page.evaluate(() => {
      state.positions=Array.from({length:31},(_,i)=>({symbol:'LONG'+i,market:'TW',currency:'TWD',shares:1,marketValue:(31-i)*100,totalCost:100}));
      state.symbols['TW:LONG0']={name:'非常長的公司及基金分類名稱'.repeat(8)};render();
    });
    await page.locator('.exposure-arc').first().dispatchEvent('click');
    assert.equal(await page.locator('.exposure-item[aria-pressed=true]').count(),1);
    assert.equal(await page.locator('.exposure-item').count(),31);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0);
    await page.getByRole('button',{name:'產業',exact:true}).click();
    assert.ok(await page.locator('.exposure-item').count()>0);
    await page.evaluate(() => {
      state.positions=[{symbol:'UNKNOWN',market:'TW',currency:'TWD',marketValue:null,totalCost:null}];render();
    });
    assert.match(await page.locator('#view').innerText(),/尚無可呈現/);
    await page.evaluate(() => {
      state.positions=[];render();
    });
    assert.match(await page.locator('#view').innerText(), /目前沒有持股/);
    // Exercise actual form callbacks against an in-memory transaction adapter.
    await page.evaluate(() => {
      window.db = {};
      window.fakeDocs = new Map(); window.fakeWrites = [];
      window.doc = (...parts) => ({ path: parts.slice(1).join("/") });
      window.collection = (...parts) => ({ path: parts.slice(1).join("/") });
      window.doc = (...parts) => ({ path: parts.length === 1 ? parts[0].path + "/synthetic-id" : parts.slice(1).join("/") });
      window.runTransaction = async (db, fn) => fn({
        get: async ref => ({ exists: () => ref.path.includes("/options/") || fakeDocs.has(ref.path),
          data: () => ref.path.includes("/options/") ? state.options[0] : fakeDocs.get(ref.path) }),
        set: (ref, value) => { fakeDocs.set(ref.path, value); fakeWrites.push({ path: ref.path, value }); },
      });
      location.hash = "#/options"; render();
    });
    await page.getByLabel("整筆市值 USD", { exact: true }).fill("-100");
    await page.getByLabel("我已核對所有剩餘口數的券商總市值").check();
    await page.getByRole("button", { name: "確認當日選擇權估值" }).click();
    assert.match(await page.locator("#view").innerText(), /已儲存/);
    assert.equal(await page.evaluate(() => fakeWrites.at(-1).path), "users/synthetic/optionMarks/test");
    await page.evaluate(() => { location.hash = "#/reconciliation"; render(); });
    await page.getByLabel("股票代號", { exact: true }).fill("TEST");
    await page.getByLabel("券商資料時間（本機時區）").fill("2026-09-01T12:00");
    await page.getByLabel("股數", { exact: true }).fill("2");
    await page.getByLabel("總成本（原幣）").fill("100");
    await page.getByLabel("未實現損益（原幣）").fill("-5");
    await page.getByLabel("確認來源為券商，且已核對含息／費用定義").check();
    await page.getByRole("button", { name: "保存對帳比較" }).click();
    assert.match(await page.locator("#view").innerText(), /已保存/);
    assert.equal(await page.evaluate(() => fakeWrites.at(-1).value.comparison.metrics.shares.app), null);
    await page.evaluate(() => { location.hash = "#/options"; render(); session.uid = "changed"; });
    await page.getByLabel("整筆市值 USD", { exact: true }).fill("-200");
    await page.getByLabel("我已核對所有剩餘口數的券商總市值").check();
    await page.getByRole("button", { name: "確認當日選擇權估值" }).click();
    assert.match(await page.locator("#view").innerText(), /帳號已變更/);
    assert.equal(await page.evaluate(() => fakeWrites.length), 2);
    // 現金表單：顯示永豐自動餘額與各幣別狀態，勾選後台幣欄停用並以 twdSource 儲存
    await page.evaluate(() => {
      session.uid = "synthetic";
      const now = new Date().toISOString();
      state.brokerCash = { currency: "TWD", accBalance: 100000, net: 83000, asOf: now, settlements: [{ T: 1, amount: -20000 }, { T: 2, amount: 3000 }] };
      state.cashBalance = { balances: { TWD: 5, USD: 10 }, confirmed: true, asOf: now, source: "manual", twdSource: "manual" };
      window.setDoc = async (ref, value) => { fakeWrites.push({ path: ref.path, value }); };
      location.hash = "#/cashflows"; render();
    });
    assert.match(await page.locator("#view").innerText(), /永豐交割戶[\s\S]*淨額 NT\$83,000/);
    assert.match(await page.locator("#view").innerText(), /USD：\$10\.00（手動確認/);
    await page.getByLabel(/台幣現金改用永豐交割戶淨額/).check();
    assert.equal(await page.getByLabel("TWD 淨現金餘額").isDisabled(), true);
    await page.getByLabel("USD 淨現金餘額").fill("12");
    await page.getByLabel("我已核對所有投資帳戶，包含現金負債").check();
    await page.getByRole("button", { name: "儲存現金餘額" }).click();
    assert.match(await page.locator("#view").innerText(), /已儲存/);
    assert.deepEqual(await page.evaluate(() => [fakeWrites.at(-1).path, fakeWrites.at(-1).value.twdSource, fakeWrites.at(-1).value.balances]),
      ["users/synthetic/settings/cashBalance", "sinopac", { TWD: null, USD: 12 }]);
    // 曝險頁：槓桿 ETF 換算與配置目標；總覽：較前一份快照的價格變動（手機寬度）
    await page.setViewportSize({ width: 375, height: 950 });
    await page.evaluate(() => {
      state.positions = [
        { symbol: "TSLA", market: "US", currency: "USD", shares: 10, marketValue: 700, totalCost: 600 },
        { symbol: "TSLL", market: "US", currency: "USD", shares: 10, marketValue: 150, totalCost: 200 },
        { symbol: "0050", market: "TW", currency: "TWD", shares: 100, marketValue: 4500, totalCost: 4000 },
      ];
      state.fx = { USDTWD: { rate: 30, updatedAt: new Date() } };
      state.targets = { currency: { TWD: 50, USD: 50 }, assetClass: null, maxSymbolPct: 40, tolerancePct: 5 };
      location.hash = "#/exposure"; render();
    });
    const exposureText = await page.locator("#view").innerText();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    if (process.env.EXPOSURE_SCREENSHOT) await page.screenshot({ path: process.env.EXPOSURE_SCREENSHOT, fullPage: true });
    assert.match(exposureText, /槓桿 ETF 換算後的標的曝險[\s\S]*TSLL/);
    assert.match(exposureText, /配置目標與偏離[\s\S]*幣別 · USD[\s\S]*超配/);
    await page.getByLabel("幣別 TWD 目標 %").fill("60");
    await page.getByRole("button", { name: "儲存配置目標" }).click();
    assert.match(await page.locator("#view").innerText(), /加總要是 100/);
    await page.getByLabel("幣別 USD 目標 %").fill("40");
    await page.getByRole("button", { name: "儲存配置目標" }).click();
    assert.match(await page.locator("#view").innerText(), /已儲存/);
    assert.deepEqual(await page.evaluate(() => [fakeWrites.at(-1).path, fakeWrites.at(-1).value.currency]),
      ["users/synthetic/settings/targets", { TWD: 60, USD: 40 }]);
    await page.evaluate(() => {
      state.snapshots = [{ date: "2000-01-01", holdings: [{ symbol: "0050", market: "TW", currency: "TWD", shares: 100, marketValue: 4000 }] }];
      location.hash = "#/"; render();
    });
    assert.match(await page.locator("#view").innerText(), /比 01\/01 多 NT\$500/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    // 分拆核對：交易紀錄頁上方填比例與零股現金，確認後黃字消失
    await page.evaluate(() => {
      state.trades = [{ id: "c1", broker: "schwab", market: "US", symbol: "CMCSA", currency: "USD", side: "buy", quantity: 60, price: 30, fee: 0, tax: 0, tradeDate: new Date("2025-06-01T00:00:00Z"), note: "", externalId: "x" }];
      state.corporateActions = [];
      location.hash = "#/ledger"; render();
    });
    let ledgerText = await page.locator("#view").innerText();
    assert.match(ledgerText, /VSNT 分拆成本尚未分攤/);
    assert.match(ledgerText, /核對 CMCSA → VSNT 分拆[\s\S]*60 股 CMCSA[\s\S]*2\.4000 股/);
    await page.getByRole("button", { name: "確認分拆成本" }).click();
    assert.match(await page.locator("#view").innerText(), /請確認已對照/);
    await page.getByLabel("我已對照嘉信顯示的成本").check();
    await page.getByRole("button", { name: "確認分拆成本" }).click();
    assert.match(await page.locator("#view").innerText(), /Cash In Lieu/);
    await page.getByLabel("VSNT 零股現金 USD（沒有不足一股就留空）").fill("15.47");
    await page.getByRole("button", { name: "確認分拆成本" }).click();
    const saved = await page.evaluate(() => fakeWrites.at(-1));
    assert.equal(saved.path, "users/synthetic/corporateActions/CMCSA-VSNT-2026-01-02");
    assert.deepEqual([saved.value.parentBasisPct, saved.value.cashInLieu], [94.55, 15.47]);
    await page.evaluate((v) => { state.corporateActions = [{ ...v, id: "CMCSA-VSNT-2026-01-02" }]; render(); }, saved.value);
    ledgerText = await page.locator("#view").innerText();
    assert.doesNotMatch(ledgerText, /分拆成本尚未分攤/);
    assert.match(ledgerText, /已確認：CMCSA 保留 94\.55% 成本/);
    assert.equal(await page.evaluate(() => computeBook(state.trades).positions.map((p) => p.symbol).sort().join(",")), "CMCSA,VSNT");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    // 嘉信持股檔（合成資料）：預覽差異、自動算分拆比例、儲存；再匯入 JSON 時零股現金自動完成確認
    page.on("dialog", (d) => d.accept());
    await page.evaluate(() => {
      const t = (id, broker, market, symbol, quantity, price, day) => ({ id, broker, market, symbol, currency: market === "US" ? "USD" : "TWD",
        side: "buy", quantity, price, fee: 0, tax: 0, tradeDate: new Date(day + "T00:00:00+08:00"), note: "", externalId: id });
      state.trades = [t("c1", "schwab", "US", "CMCSA", 10, 32, "2025-06-01"), t("a1", "schwab", "US", "AIPO", 5, 10, "2026-11-01"),
        t("m1", "manual", "TW", "AIPO", 3, 10, "2026-11-02")];
      state.corporateActions = [];
      state.schwabPositions = null;
      window.updateDoc = async (ref, value) => { fakeWrites.push({ path: ref.path, value }); };
      window.myDoc = (name, id) => ({ path: "users/" + session.uid + "/" + name + "/" + id });
      location.hash = "#/ledger"; render();
    });
    const header = '"Symbol","Description","Qty (Quantity)","Price","Price Chng $ (Price Change $)","Price Chng % (Price Change %)","Mkt Val (Market Value)","Day Chng $ (Day Change $)","Day Chng % (Day Change %)","Cost Basis","Gain $ (Gain/Loss $)","Gain % (Gain/Loss %)","Reinvest?","Reinvest Capital Gains?","Asset Type",';
    const positionsCsv = ['"Positions for account Individual ...000 as of 05:27 AM ET, 2026/12/11"', "", header,
      '"CMCSA","TEST","10","$30.00","$0","0%","$300.00","$0","0%","$302.50","$0","0%","No","N/A","Equity",',
      '"AIPO","TEST","8","$11.00","$0","0%","$88.00","$0","0%","$80.00","$0","0%","No","N/A","ETFs & Closed End Funds",',
      '"Cash & Cash Investments","--","--","--","--","--","$1,234.56","--","--","--","--","--","--","--","Cash and Money Market",',
      '"Positions Total","","--","--","--","--","$1,622.56","--","--","--","--","--","--","--","--",'].join("\n");
    await page.evaluate((text) => handleSchwabFile(new File([text], "positions.csv")), positionsCsv);
    // 監聽觸發的整頁重繪不能把預覽（與之後的進度、錯誤訊息）清掉
    await page.evaluate(() => render());
    let importText = await page.locator("#importPanel").innerText();
    assert.match(importText, /美東 2026-12-11 05:27 匯出 · 2 檔 · 現金 \$1,234\.56/);
    assert.match(importText, /保留 94\.5313%/);
    assert.match(importText, /AIPO[\s\S]*另有 1 筆記成台股/);
    await page.getByRole("button", { name: "儲存持股檔" }).click();
    assert.match(await page.locator("#importPanel").innerText(), /成本比例已存/);
    const positionsWrite = await page.evaluate(() => fakeWrites.find((w) => w.path === "users/synthetic/brokerPositions/schwab"));
    assert.equal(positionsWrite.value.cash, 1234.56);
    assert.ok(!JSON.stringify(positionsWrite.value).includes("...000"));
    const basisWrite = await page.evaluate(() => fakeWrites.at(-1));
    assert.deepEqual([basisWrite.path, basisWrite.value.parentBasisPct, basisWrite.value.confirmed],
      ["users/synthetic/corporateActions/CMCSA-VSNT-2026-01-02", 94.5313, false]);
    await page.evaluate(([bp, ca]) => { state.schwabPositions = bp; state.corporateActions = [{ ...ca, id: "CMCSA-VSNT-2026-01-02" }]; render(); },
      [positionsWrite.value, basisWrite.value]);
    assert.match(await page.locator("#view").innerText(), /已由嘉信持股檔算出 CMCSA 保留 94\.5313%/);
    const json = { FromDate: "01/01/2026", ToDate: "12/10/2026", BrokerageTransactions: [
      { Date: "01/06/2026 as of 01/02/2026", Action: "Cash In Lieu", Symbol: "VSNT", Description: "VERSANT", Quantity: "", Price: "", "Fees & Comm": "", Amount: "$12.34" },
      { Date: "08/19/2024", Action: "Reverse Split", Symbol: "ZZZQ", Description: "TEST", Quantity: "3", Price: "", "Fees & Comm": "", Amount: "" }] };
    await page.evaluate((text) => handleSchwabFile(new File([text], "tx.json")), JSON.stringify(json));
    // 卡在已下市股票的公司行動：可以整檔不計入，預覽立刻重算
    assert.match(await page.locator("#importPanel").innerText(), /1 列需要核對[\s\S]*ZZZQ/);
    assert.equal(await page.getByRole("button", { name: "確認匯入" }).isDisabled(), true);
    await page.getByRole("button", { name: "不計入 ZZZQ" }).click();
    assert.deepEqual(await page.evaluate(() => [fakeWrites.at(-1).path, fakeWrites.at(-1).value.ignoredSymbols]),
      ["users/synthetic/settings/import", ["ZZZQ"]]);
    importText = await page.locator("#importPanel").innerText();
    assert.doesNotMatch(importText, /需要核對/);
    assert.match(importText, /VSNT 零股現金 \$12\.34 會一起寫入/);
    assert.equal(await page.getByRole("button", { name: "確認匯入" }).isDisabled(), false);
    // 首頁：記成台股的 AIPO，嘉信 8 = App 美股 5 + 這筆 3 → 建議改成美股，一鍵改
    await page.evaluate(() => { location.hash = "#/"; render(); });
    assert.match(await page.locator("#view").innerText(), /AIPO（記成台股，1 筆，淨 3[\s\S]*建議改成美股/);
    await page.getByRole("button", { name: "改成美股" }).click();
    assert.deepEqual(await page.evaluate(() => [fakeWrites.at(-1).path, fakeWrites.at(-1).value]),
      ["users/synthetic/trades/m1", { market: "US", currency: "USD" }]);
    await page.evaluate(() => { location.hash = "#/reconciliation"; render(); });
    assert.match(await page.locator("#view").innerText(), /嘉信持股檔比對（美東 2026-12-11 匯出）[\s\S]*AIPO/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    // 每檔的說明文字要佔滿寬度，不能被擠成窄欄（iPhone 上曾經一字一行）
    assert.ok(await page.evaluate(() => [...document.querySelectorAll(".position-diff .row-sub")].every((n) => n.getBoundingClientRect().width > 250)));
    if (process.env.POSITIONS_SCREENSHOT) await page.screenshot({ path: process.env.POSITIONS_SCREENSHOT });
    await page.evaluate(() => { location.hash = "#/cashflows"; render(); });
    assert.match(await page.locator("#view").innerText(), /嘉信持股檔（美東 2026-12-11 匯出）：Cash & Cash Investments \$1,234\.56/);
    await page.getByLabel(/美元現金改用嘉信持股檔/).check();
    assert.equal(await page.getByLabel("USD 淨現金餘額").isDisabled(), true);
    await page.getByLabel(/美元現金改用嘉信持股檔/).uncheck();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    // 分頁：次要分頁收在「更多」，目前頁在裡面時自動展開
    await page.evaluate(() => { location.hash = "#/"; render(); });
    assert.equal(await page.locator("#moreNav").isHidden(), true);
    await page.getByRole("button", { name: "更多" }).click();
    assert.equal(await page.locator("#moreNav").isVisible(), true);
    await page.evaluate(() => { location.hash = "#/options"; render(); });
    assert.equal(await page.getByRole("button", { name: "更多" }).getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator('#moreNav a.active').innerText(), "選擇權");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    await page.evaluate(() => { location.hash = "#/cashflows"; render(); });
    // 監聽觸發的重繪：欄位輸入中先延後，離開欄位後才重繪
    await page.getByLabel("USD 淨現金餘額").fill("99");
    await page.getByLabel("USD 淨現金餘額").focus();
    await page.evaluate(() => { scheduleRender(); scheduleRender(); });
    await page.waitForTimeout(100);
    assert.equal(await page.getByLabel("USD 淨現金餘額").inputValue(), "99");
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForTimeout(300);
    assert.equal(await page.getByLabel("USD 淨現金餘額").inputValue(), "");
    // 市值用股數 × 現價，跟每日快照同口徑；沒有現價才退回同步值
    assert.deepEqual(await page.evaluate(() => [{ shares: 100, lastPrice: 11, totalCost: 1000, marketValue: 1095 }, { shares: 100, lastPrice: 0, marketValue: 1095 }, {}]
      .map((d) => normalizePosition("x", d).marketValue)), [1100, 1095, null]);
    // 提醒只列自己持有的，BRK.B 要對得上 BRK/B
    const mine = await page.evaluate(() => {
      state.trades = [{ id: "b1", broker: "manual", market: "US", symbol: "BRK/B", currency: "USD", side: "buy", quantity: 1, price: 10, fee: 0, tax: 0, tradeDate: new Date("2026-01-05T00:00:00Z"), note: "", externalId: "b1" }];
      const soon = new Date(Date.now() + 3 * 86400000);
      state.events = [["BRK.B", "US"], ["9999", "TW"]].map(([symbol, market]) => ({ symbol: eventSymbol({ symbol, market }), market, type: "earnings", eventDate: soon }));
      return upcomingEvents().map((e) => e.symbol);
    });
    assert.deepEqual(mine, ["BRK/B"]);
    // 交易明細：背景重繪不清掉備註，「返回」真的回到清單，存失敗要說出來
    await page.evaluate(() => { viewOptions.ledgerQuery = ""; location.hash = "#/ledger"; render(); });
    const openRow = () => page.locator("#view .box-row", { hasText: "BRK/B" }).first().click();
    await openRow();
    await page.locator("#view textarea").fill("合成備註");
    await page.evaluate(() => { document.activeElement.blur(); render(); });
    assert.equal(await page.locator("#view textarea").inputValue(), "合成備註");
    await page.getByRole("button", { name: "返回" }).click();
    assert.equal(await page.locator("#ledgerSearch").count(), 1);
    await openRow();
    await page.evaluate(() => { window.keepUpdate = window.updateDoc; window.updateDoc = async () => { throw new Error("測試斷線"); }; });
    await page.getByRole("button", { name: "儲存備註" }).click();
    assert.match(await page.locator("#view").innerText(), /備註沒有存成功：測試斷線/);
    await page.evaluate(() => { window.updateDoc = window.keepUpdate; });
    await page.getByRole("button", { name: "儲存備註" }).click();
    await page.locator("#ledgerSearch").waitFor();
    // 注音選字中不重建輸入框，選完才搜尋
    assert.deepEqual(await page.evaluate(() => {
      const input = document.getElementById("ledgerSearch");
      input.value = "ㄊㄞ"; input.dispatchEvent(new InputEvent("input", { isComposing: true, bubbles: true }));
      const kept = input.isConnected && viewOptions.ledgerQuery === "";
      input.value = "台"; input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      return [kept, viewOptions.ledgerQuery];
    }), [true, "台"]);
    // 沒有網路：寫入一直沒回應時不能卡在儲存中
    await page.context().setOffline(true);
    assert.equal(await page.evaluate(() => settleOrQueue(new Promise(() => {}))), "queued");
    assert.match(await page.locator(".toasts").innerText(), /先存在這台裝置/);
    await page.context().setOffline(false);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ cases: results.length, errors, results }));
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
