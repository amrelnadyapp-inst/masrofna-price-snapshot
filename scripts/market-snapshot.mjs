// scripts/market-snapshot.mjs
// يسحب أسعار بنده (متصفح) وكارفور (API بكوكيز من نفس المتصفح) ويكتب JSON.
// التشغيل: node scripts/market-snapshot.mjs
// المخرجات: data/panda-prices.json, data/carrefour-prices.json, data/summary.json

import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";

const KEYWORDS = [...new Set(
  (process.env.KEYWORDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
)];

const OUT_DIR = process.env.OUT_DIR || "data";
const CLICKS = Number(process.env.LOAD_MORE_CLICKS || 3);
const CARREFOUR_ON = String(process.env.CARREFOUR_ENABLED || "0") === "1";
const PANDA_SOURCE = process.env.PANDA_BRANCH_SOURCE || "000054";
const PANDA_LABEL = process.env.PANDA_BRANCH_LABEL || "المعادي";
const LAT = process.env.CARREFOUR_LAT || "29.967909028696003";
const LNG = process.env.CARREFOUR_LNG || "31.266225954206813";

const PANDA_STORE_COOKIE = JSON.stringify({
  pickupStore: {
    isActive: true,
    district: { id: "248", name: "Arab Maadi", code: "Arab Maadi" },
    city: { id: 5, name: "Maadi", code: "MAADI" },
    region: { id: 35, name: "Cairo", code: "CA" },
    storeSource: { source_code: PANDA_SOURCE },
  },
});

const CARREFOUR_HEADERS = {
  accept: "application/json",
  "content-type": "application/json; charset=utf-8",
  appflavour: "carrefour",
  appid: "Reactweb",
  channel: "c4online",
  currency: "EGP",
  env: "prod",
  lang: "en",
  langcode: "en",
  hashedemail: "anonymous",
  userid: "anonymous",
  latitude: LAT,
  longitude: LNG,
  storeid: "mafegy",
  producttype: "ANY",
  servicetypes: "SLOTTED|DEFAULT|MKP_GLOBAL",
  tabinfo: "SLOTTED|DEFAULT|MKP_GLOBAL#ANY,EXPRESS|BW#ANY,QCOMM|DIGITAL#ANY",
  posinfo: "food=201_Zone02,express=700_Zone02,QCOMM=700_Zone01,nonfood=299_Zone10",
  posinfo2: "food=201_Zone02,express=700_Zone02,QCOMM=700_Zone01,nonfood=299_Zone10",
  "x-maf-account": "carrefour",
  "x-maf-env": "prod",
  "x-maf-revamp": "true",
  "x-maf-tenant": "mafretail",
  "x-requested-with": "XMLHttpRequest",
  "web-view-type": "desktop-web",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseTotal(text) {
  // "283 results for جبنة"  |  "Showing 13170 Product"
  let m = text.match(/([\d,]+)\s+results?\s+for/i);
  if (m) return Number(m[1].replace(/,/g, ""));
  m = text.match(/Showing\s+([\d,]+)\s+Product/i);
  if (m) return Number(m[1].replace(/,/g, ""));
  return null;
}

async function pandaKeyword(page, keyword) {
  let box = page.locator('input[type="search"]').first();
  if ((await box.count()) === 0) {
    await page.goto("https://www.panda.com.eg/en", { waitUntil: "domcontentloaded", timeout: 60000 });
    box = page.locator('input[type="search"]').first();
  }
  await box.waitFor({ state: "visible", timeout: 30000 });
  await box.fill("");
  await box.click();
  await box.type(keyword, { delay: 30 });
  // الموقع React ومابياخدش الكتابة إلا بالـnative setter + submit الفورم (Enter لوحده بيروح /search من غير q)
  await box.evaluate((el) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(el, el.value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    const f = el.closest("form");
    if (f && f.requestSubmit) f.requestSubmit();
  });
  await sleep(2500);
  if (!/\?q=/.test(page.url())) {
    await page.goto("https://www.panda.com.eg/en", { waitUntil: "domcontentloaded", timeout: 60000 });
    const box2 = page.locator('input[type="search"]').first();
    await box2.waitFor({ state: "visible", timeout: 30000 });
    await box2.fill(keyword);
    await box2.evaluate((el) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, el.value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      const f = el.closest("form");
      if (f && f.requestSubmit) f.requestSubmit();
    });
    await sleep(2500);
  }
  if (!/\?q=|\/search\?/.test(page.url())) {
    await page.keyboard.press("Enter");
    await sleep(1200);
  }
  if (!/\?q=|\/search\?/.test(page.url())) {
    await page.keyboard.press("Enter");
    await sleep(1200);
  }
  if (!/\?q=|\/search\?/.test(page.url())) {
    const btn = page.getByRole("button", { name: /^search$/i });
    if (await btn.count()) {
      await btn.first().click({ timeout: 5000 }).catch(() => {});
      await sleep(1200);
    }
  }
  try {
    await page.waitForSelector('a[href*="/product/"]', { timeout: 30000 });
  } catch (e) {
    // تشخيص: ليه النتايج مظهرتش؟ (فرع مش متسجل / بحث مااتنفذش / صفحة تانية)
    const diag = await page.evaluate(() => {
      const t = document.body.innerText || "";
      const m = t.match(/pickup-store|Pickup From[^\n]*|Sorry, No Results|No Results|\d+ results/i);
      return { url: location.href, title: document.title, snippet: t.slice(0, 300), marker: m ? m[0] : "" };
    });
    const cookie = await page.context().cookies("https://www.panda.com.eg");
    const ps = cookie.find((c) => c.name === "pickup-store");
    throw new Error(
      "panda-no-results | " +
        JSON.stringify({ ...diag, pickupStore: ps ? ps.value.slice(0, 200) : "MISSING", cookies: cookie.length })
    );
  }
  await sleep(1500);

  for (let i = 0; i < CLICKS; i++) {
    const more = page.getByRole("button", { name: /load more/i });
    if ((await more.count()) === 0) break;
    try {
      await more.first().click({ timeout: 5000 });
      await sleep(2000);
    } catch {
      break;
    }
  }

  const total = parseTotal(await page.evaluate(() => document.body.innerText));

  const items = await page.evaluate(() => {
    const seen = new Set();
    const out = [];
    for (const a of document.querySelectorAll('a[href*="/product/"]')) {
      const href = a.getAttribute("href") || "";
      if (!href || seen.has(href)) continue;
      let el = a;
      for (let i = 0; i < 5 && el; i++) {
        el = el.parentElement;
        if (el && (el.innerText || "").includes("EGP")) break;
      }
      const lines = ((el && el.innerText) || "").split("\n").map((s) => s.trim()).filter(Boolean);
      const priceLine = lines.find((l) => l.includes("EGP")) || "";
      const price = Number((priceLine.match(/[\d.]+/) || [])[0]);
      const name = lines.find((l) => !/EGP|Sold Out|Low stock|quantity/.test(l) && l.length > 3) || "";
      if (!name || !price) continue;
      seen.add(href);
      out.push({
        name,
        price,
        inStock: !/Sold Out/i.test(lines.join(" ")),
        lowStock: /Low stock/i.test(lines.join(" ")),
        url: new URL(href, location.origin).href,
      });
    }
    return out;
  });

  return { keyword, total, fetched: items.length, items };
}

async function carrefourKeyword(page, keyword) {
  const data = await page.evaluate(
    async ({ keyword, headers, lat, lng }) => {
      const url = `/mafrp/api/v1/search/listing/keyword?latitude=${lat}&longitude=${lng}`;
      const all = [];
      let total = null;
      let totalPages = 1;
      for (let p = 1; p <= Math.min(totalPages, 4); p++) {
        const body = JSON.stringify({
          needOOSProducts: false,
          needVariantsData: false,
          verticalCategory: true,
          pageType: "SLP",
          pageSize: 60,
          keyword,
          currentPage: p,
          filter: "",
          sortBy: "relevance",
          requireSponsProducts: true,
        });
        const res = await fetch(url, { method: "POST", credentials: "include", headers, body });
        if (!res.ok) break;
        const j = await res.json();
        const d = j.data || {};
        if (d.pagination && d.pagination.totalResults != null) {
          total = d.pagination.totalResults;
          totalPages = d.pagination.totalPages || 1;
        }
        for (const s of d.sections || []) {
          const a = s?.componentDTO?.additionalAttributes;
          if (!a?.productName) continue;
          all.push({
            id: a.productId,
            name: a.productName,
            price: a.sellingPrice,
            wasPrice: a.markedPrice,
            inStock: a.stock?.stockLevelStatus === "inStock",
            sponsored: !!a.isSponsored,
            url: `https://www.carrefouregypt.com/mafegy/en/p/${a.productId}`,
          });
        }
      }
      return { total, items: all };
    },
    { keyword, headers: CARREFOUR_HEADERS, lat: LAT, lng: LNG }
  );

  const seen = new Set();
  const items = data.items.filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true)));
  return { keyword, total: data.total, fetched: items.length, items };
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const startedAt = new Date().toISOString();
  console.log(
    `كلمات: ${KEYWORDS.length} | سقف ضغطات: ${CLICKS} | تقدير الوقت: ~${Math.round(
      (KEYWORDS.length * 20) / 60 + KEYWORDS.length * 0.07 + 2
    )} دقيقة (بنده ~${Math.round((KEYWORDS.length * 20) / 60)} + كارفور ~${Math.round(
      KEYWORDS.length * 0.07
    )} + تحضير 2)`
  );

  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const context = await browser.newContext({
    locale: "en-US",
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
    viewport: { width: 1440, height: 900 },
  });

  await context.addCookies([
    { name: "pickup-store", value: encodeURIComponent(PANDA_STORE_COOKIE), domain: ".panda.com.eg", path: "/" },
    { name: "header-delivery-mode", value: "pickup", domain: ".panda.com.eg", path: "/" },
    { name: "i18n_redirected", value: "en", domain: ".panda.com.eg", path: "/" },
  ]);

  const page = await context.newPage();

  const panda = { market: "panda", branch: PANDA_LABEL, fetchedAt: startedAt, keywords: [], errors: [] };
  const carrefour = { market: "carrefour", branch: PANDA_LABEL, fetchedAt: startedAt, keywords: [], errors: [] };

  // --- بنده (متصفح) ---
  for (const kw of KEYWORDS) {
    const t0 = Date.now();
    try {
      const r = await pandaKeyword(page, kw);
      r.ms = Date.now() - t0;
      if (r.fetched === 0) throw new Error(`صفر منتج (الموقع قال ${r.total ?? "?"}) — السيلكتورز أو الفرع اتغيّروا`);
      panda.keywords.push(r);
      console.log(`panda  ${kw}: ${r.fetched}/${r.total} (${r.ms}ms)`);
    } catch (e) {
      panda.errors.push({ keyword: kw, error: String(e).slice(0, 1200) });
      console.log(`panda  ${kw}: FAILED ${String(e).slice(0, 120)}`);
    }
    await sleep(800);
  }

  // --- كارفور (API من نفس المتصفح) — مقفول افتراضيًا: Akamai بتمنع IP بتاع GitHub Actions ---
  if (CARREFOUR_ON) {
  await page.goto("https://www.carrefouregypt.com/mafegy/en", { waitUntil: "domcontentloaded", timeout: 60000 });
  await sleep(3000);

  for (const kw of KEYWORDS) {
    const t0 = Date.now();
    try {
      const r = await carrefourKeyword(page, kw);
      r.ms = Date.now() - t0;
      if (r.fetched === 0) throw new Error(`صفر منتج (الموقع قال ${r.total ?? "?"}) — الكوكيز أو الهيدرز باظت`);
      carrefour.keywords.push(r);
      console.log(`carrefour ${kw}: ${r.fetched}/${r.total} (${r.ms}ms)`);
    } catch (e) {
      carrefour.errors.push({ keyword: kw, error: String(e).slice(0, 200) });
      console.log(`carrefour ${kw}: FAILED ${String(e).slice(0, 120)}`);
    }
    await sleep(1000);
  }
  }

  // كوكيز كارفور (للاستخدام من الـWorker لو مش مربوطة بـIP)
  const cfCookies = CARREFOUR_ON
    ? (await context.cookies("https://www.carrefouregypt.com")).map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        expires: c.expires,
      }))
    : [];

  await browser.close();

  const failedKeywords = [...panda.errors, ...carrefour.errors].map((e) => e.keyword);
  const zeroResult = [...new Set(failedKeywords)];
  const totalFailed = panda.errors.length + carrefour.errors.length;
  const healthy = totalFailed === 0;

  const summary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    healthy,
    keywords: KEYWORDS.length,
    zeroResultKeywords: zeroResult,
    panda: {
      branch: PANDA_LABEL,
      ok: panda.keywords.length,
      failed: panda.errors.length,
      failedKeywords: panda.errors.map((e) => e.keyword),
      items: panda.keywords.reduce((n, k) => n + k.fetched, 0),
    },
    carrefour: {
      branch: PANDA_LABEL,
      ok: carrefour.keywords.length,
      failed: carrefour.errors.length,
      failedKeywords: carrefour.errors.map((e) => e.keyword),
      items: carrefour.keywords.reduce((n, k) => n + k.fetched, 0),
    },
  };

  // تنبيهات تظهر في صفحة الـActions نفسها
  for (const e of panda.errors) console.log(`::warning title=Panda ${e.keyword}::${e.error}`);
  for (const e of carrefour.errors) console.log(`::warning title=Carrefour ${e.keyword}::${e.error}`);
  if (!healthy) {
    console.log(`::error title=Snapshot incomplete::${totalFailed} كلمة فشلت من ${KEYWORDS.length} — شوف summary.json`);
  }

  await writeFile(`${OUT_DIR}/panda-prices.json`, JSON.stringify(panda));
  await writeFile(`${OUT_DIR}/carrefour-prices.json`, JSON.stringify(carrefour));
  await writeFile(`${OUT_DIR}/carrefour-cookies.json`, JSON.stringify(cfCookies));
  await writeFile(`${OUT_DIR}/summary.json`, JSON.stringify(summary, null, 2));

  console.log(JSON.stringify(summary, null, 2));

  if (process.env.APP_INGEST_URL) {
    const res = await fetch(process.env.APP_INGEST_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(process.env.APP_INGEST_TOKEN ? { authorization: `Bearer ${process.env.APP_INGEST_TOKEN}` } : {}),
      },
      body: JSON.stringify({ panda, carrefour, summary }),
    });
    console.log("ingest:", res.status);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
