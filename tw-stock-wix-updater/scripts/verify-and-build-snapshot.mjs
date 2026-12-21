import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const TZ = 'Asia/Taipei';
const DATA_PATH = process.env.DATA_JSON_PATH || 'data/data.json';
const HOLIDAYS_OVERRIDE_PATH = process.env.HOLIDAYS_OVERRIDE_PATH || 'data/holidays-override.json';
const STATUS_OUT_PATH = process.env.STATUS_OUT_PATH || 'outputs/run-status.json';

function getTaipeiDateStr(date = new Date()) {
  if (process.env.TARGET_DATE_OVERRIDE) return process.env.TARGET_DATE_OVERRIDE;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  return `${y}-${m}-${d}`;
}

function getTaipeiIsoTimestamp(date = new Date()) {
  const formatted = new Intl.DateTimeFormat('sv-SE', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
  return `${formatted.replace(' ', 'T')}+08:00`;
}

function parseNumber(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val !== 'string') return null;
  const cleaned = val.replace(/,/g, '').replace(/\+/g, '').trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * 查詢臺灣證券交易所官方開休市日曆 API + 本地覆寫清單
 * 回傳 { isTradingDay, holidaysSet, isMonthLastTradingDay, monthTradingDays }
 */
async function checkTwseCalendar(todayStr) {
  const [y, m, d] = todayStr.split('-').map(Number);
  const holidays = new Set();

  // 載入本地額外休市設定（例如颱風假或已知國定假日）
  try {
    const raw = await fs.readFile(HOLIDAYS_OVERRIDE_PATH, 'utf8');
    const cfg = JSON.parse(raw);
    for (const dt of cfg.extraHolidays || []) holidays.add(dt);
  } catch {
    // ignore if missing
  }

  // 查詢證交所官方開休市日曆 JSON
  const url = `https://www.twse.com.tw/rwd/zh/holidaySchedule/holidaySchedule?response=json`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  });
  if (!res.ok) {
    throw new Error(`證交所開休市日曆查詢失敗 HTTP ${res.status}`);
  }
  const payload = await res.json();
  if (payload && Array.isArray(payload.data)) {
    for (const row of payload.data) {
      // TWSE 格式通常包含日期字串如 "2026-02-16" 或 "115年02月16日" 或 "02月16日"
      const joined = row.join(' ');
      // 若說明欄為「開始交易」或「最後交易」而非休市，需排除非休市列
      if (joined.includes('開始交易') && !joined.includes('休市') && !joined.includes('無交易')) {
        continue;
      }
      const isoMatch = joined.match(/(20\d{2})[-/](\d{1,2})[-/](\d{1,2})/);
      if (isoMatch) {
        const hy = isoMatch[1];
        const hm = isoMatch[2].padStart(2, '0');
        const hd = isoMatch[3].padStart(2, '0');
        holidays.add(`${hy}-${hm}-${hd}`);
        continue;
      }
      const rocMatch = joined.match(/(\d{3})年\s*(\d{1,2})月\s*(\d{1,2})日/);
      if (rocMatch) {
        const hy = Number(rocMatch[1]) + 1911;
        const hm = rocMatch[2].padStart(2, '0');
        const hd = rocMatch[3].padStart(2, '0');
        holidays.add(`${hy}-${hm}-${hd}`);
        continue;
      }
      const mdMatches = [...joined.matchAll(/(\d{1,2})月\s*(\d{1,2})日/g)];
      const titleYearMatch = String(payload.title || '').match(/(\d{3,4})/);
      let baseYear = y;
      if (titleYearMatch) {
        const ty = Number(titleYearMatch[1]);
        baseYear = ty < 1911 ? ty + 1911 : ty;
      }
      for (const mm of mdMatches) {
        const hm = mm[1].padStart(2, '0');
        const hd = mm[2].padStart(2, '0');
        holidays.add(`${baseYear}-${hm}-${hd}`);
      }
    }
  }

  const isTradingDate = (ds) => {
    const [cy, cm, cd] = ds.split('-').map(Number);
    const wd = new Date(Date.UTC(cy, cm - 1, cd)).getUTCDay();
    if (wd === 0 || wd === 6) return false;
    return !holidays.has(ds);
  };

  const lastDayOfMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const monthTradingDays = [];
  for (let day = 1; day <= lastDayOfMonth; day++) {
    const ds = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (isTradingDate(ds)) monthTradingDays.push(ds);
  }

  const isTradingDay = isTradingDate(todayStr);
  const isMonthLastTradingDay =
    monthTradingDays.length > 0 && monthTradingDays[monthTradingDays.length - 1] === todayStr;

  return {
    isTradingDay,
    isMonthLastTradingDay,
    monthTradingDays,
    holidays: [...holidays].sort(),
  };
}

/**
 * 使用真實無頭瀏覽器 Playwright 讀取指定 Yahoo 頁面：
 * 1) https://tw.stock.yahoo.com/t/idx.php 「日」線表格列：確認今日日期、讀取「收」、「漲跌」、「金額(值)/金額(億)」
 * 2) https://tw.stock.yahoo.com/quote/3211.TWO 股票名稱下方左上方大字報價，確認顯示「收盤」與今日日期
 */
async function scrapeYahooWithPlaywright(todayStr, requiredTickers) {
  if (process.env.VERIFIED_QUOTES_JSON) {
    return JSON.parse(process.env.VERIFIED_QUOTES_JSON);
  }

  const [y, m, d] = todayStr.split('-').map(Number);
  const rocY = y - 1911;
  const mm = String(m).padStart(2, '0');
  const dd = String(d).padStart(2, '0');
  const acceptableDates = [
    `${y}/${mm}/${dd}`,
    `${y}-${mm}-${dd}`,
    `${y}/${m}/${d}`,
    `${rocY}/${mm}/${dd}`,
    `${rocY}/${m}/${d}`,
    `${mm}/${dd}`,
  ];

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });

  const result = {
    date: todayStr,
    indexClose: null,
    indexChange: null,
    turnoverYi: null,
    stocks: {},
    errors: [],
  };

  try {
    const page = await context.newPage();

    // --- 步驟 A：讀取加權指數 idx.php（若初次缺漏自動重載並重選「日」線一次） ---
    for (let attempt = 1; attempt <= 2; attempt++) {
      await page.goto('https://tw.stock.yahoo.com/t/idx.php', {
        waitUntil: 'networkidle',
        timeout: 45000,
      });

      // 若頁面上有「日」線切換按鈕/頁籤，確保點擊「日」
      const dayTab = page.locator('button:has-text("日"), a:has-text("日"), li:has-text("日")').first();
      if ((await dayTab.count()) > 0) {
        try {
          await dayTab.click({ timeout: 3000 });
          await page.waitForTimeout(1500);
        } catch {
          // ignore if not clickable
        }
      }

      const extractedIdx = await page.evaluate(
        ({ yStr, rocYStr, mmStr, ddStr, mStr, dStr }) => {
          const datePatterns = [
            `${yStr}/${mmStr}/${ddStr}`,
            `${yStr}-${mmStr}-${ddStr}`,
            `${rocYStr}/${mmStr}/${ddStr}`,
            `${yStr}/${mStr}/${dStr}`,
            `${rocYStr}/${mStr}/${dStr}`,
          ];

          // 尋找包含「收」與「漲跌」與「金額」的表頭列
          const tables = Array.from(document.querySelectorAll('table'));
          for (const table of tables) {
            const rows = Array.from(table.querySelectorAll('tr')).map((tr) =>
              Array.from(tr.querySelectorAll('th, td')).map((c) => c.innerText.trim())
            );
            const headerIdx = rows.findIndex(
              (r) =>
                r.some((c) => c.includes('日期')) &&
                r.some((c) => c === '收' || c.includes('收盤')) &&
                r.some((c) => c.includes('漲跌')) &&
                r.some((c) => c.includes('金額'))
            );
            if (headerIdx === -1) continue;

            const headers = rows[headerIdx];
            const dateCol = headers.findIndex((c) => c.includes('日期'));
            const closeCol = headers.findIndex((c) => c === '收' || c.includes('收盤'));
            const chgCol = headers.findIndex((c) => c.includes('漲跌') && !c.includes('幅'));
            const amtCol = headers.findIndex((c) => c.includes('金額'));

            for (let i = headerIdx + 1; i < rows.length; i++) {
              const r = rows[i];
              if (!r[dateCol]) continue;
              const cellDate = r[dateCol].replace(/\s+/g, '');
              if (datePatterns.some((p) => cellDate.includes(p))) {
                return {
                  matchedDate: cellDate,
                  closeRaw: r[closeCol] ?? null,
                  changeRaw: r[chgCol] ?? null,
                  turnoverRaw: r[amtCol] ?? null,
                };
              }
            }
          }
          return null;
        },
        {
          yStr: String(y),
          rocYStr: String(rocY),
          mmStr: mm,
          ddStr: dd,
          mStr: String(m),
          dStr: String(d),
        }
      );

      if (extractedIdx) {
        const ic = parseNumber(extractedIdx.closeRaw);
        let chgStr = String(extractedIdx.changeRaw || '').trim();
        let sign = 1;
        if (chgStr.includes('▼') || chgStr.includes('▽') || chgStr.includes('-')) sign = -1;
        chgStr = chgStr.replace(/[▲△▼▽+-]/g, '');
        const ichg = parseNumber(chgStr);
        const iturn = parseNumber(extractedIdx.turnoverRaw);

        if (ic !== null && ichg !== null && iturn !== null) {
          result.indexClose = ic;
          result.indexChange = sign * Math.abs(ichg);
          result.turnoverYi = iturn;
          break;
        }
      }
      await page.waitForTimeout(2000);
    }

    if (result.indexClose === null) result.errors.push('indexClose');
    if (result.indexChange === null) result.errors.push('indexChange');
    if (result.turnoverYi === null) result.errors.push('turnoverYi');

    // --- 步驟 B：讀取各持股收盤價（例如 3211 -> 3211.TWO；若仍有 7867 -> 7867.TW） ---
    const quoteUrlMap = {
      '3211': 'https://tw.stock.yahoo.com/quote/3211.TWO',
      '7867': 'https://tw.stock.yahoo.com/quote/7867.TW',
    };

    for (const ticker of requiredTickers) {
      const qUrl = quoteUrlMap[ticker] || `https://tw.stock.yahoo.com/quote/${ticker}.TW`;
      await page.goto(qUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(2500);

      const stockInfo = await page.evaluate(
        ({ yStr, mmStr, ddStr, mStr, dStr }) => {
          const mainEl = document.querySelector('#main-0-QuoteHeader-Proxy') || document.body;
          const fullText = mainEl.innerText || '';
          const hasCloseLabel = fullText.includes('收盤');
          const hasTodayDate =
            fullText.includes(`${yStr}/${mmStr}/${ddStr}`) ||
            fullText.includes(`${yStr}/${mStr}/${dStr}`) ||
            fullText.includes(`${mmStr}/${ddStr}`);

          // Yahoo 個股頁股票名稱下方左上方的大字報價通常為 fz(32px) span
          const bigPriceEl =
            mainEl.querySelector('span[class*="fz(32px)"]') ||
            mainEl.querySelector('[class*="Fz(32px)"]');
          const priceRaw = bigPriceEl ? bigPriceEl.innerText.trim() : null;

          return { hasCloseLabel, hasTodayDate, priceRaw };
        },
        {
          yStr: String(y),
          mmStr: mm,
          ddStr: dd,
          mStr: String(m),
          dStr: String(d),
        }
      );

      const p = parseNumber(stockInfo?.priceRaw);
      if (!stockInfo?.hasCloseLabel || !stockInfo?.hasTodayDate || p === null) {
        result.errors.push(
          `ticker:${ticker}(收盤標記=${Boolean(stockInfo?.hasCloseLabel)},今日日期=${Boolean(stockInfo?.hasTodayDate)},價=${stockInfo?.priceRaw})`
        );
      } else {
        result.stocks[ticker] = p;
      }
    }
  } finally {
    await browser.close();
  }

  return result;
}

/**
 * 依據既有 data.json 結構與 Excel 公式邏輯更新單日持股：
 * - 保留所有既有欄位（openingShares, stockDividendShares, purchasedShares, soldShares, endingShares, costTotal 等）
 * - 若跨入新月份（例如 12 月 -> 1 月），自動將「累計至上期 cumulativePrevious」結轉為上月最後一筆快照的 totalValue！
 * - averageCost = ROUND(costTotal / endingShares, 5)
 * - estimatedProfit = ROUND((close - averageCost) * endingShares, 0)
 * - monthValue = estimatedProfit - cumulativePrevious  (未實現列公式 Q8 = N8 - R8)
 * - totalValue = monthValue + cumulativePrevious       (合計 S8 = Q8 + R8 = estimatedProfit)
 */
function buildUpdatedHoldings(prevHoldings, prevDate, todayStr, stockPrices) {
  const isNewMonth = prevDate && prevDate.slice(0, 7) !== todayStr.slice(0, 7);

  return prevHoldings.map((h) => {
    const ticker = String(h.ticker || '').trim();
    const endingShares = Number(h.endingShares ?? 0);

    // 若該股已結清 (endingShares === 0)，不更新收盤價，原封不動保留
    if (endingShares <= 0) {
      return { ...h };
    }

    const nextClose = stockPrices[ticker];
    const costTotal = Number(h.costTotal ?? 0);
    const averageCost = Number((costTotal / endingShares).toFixed(5));

    // 若跨月，新月份的「累計至上期」自動結轉自上月底的 totalValue（即上月底未實現預估損益）
    const cumulativePrevious = isNewMonth
      ? Number(h.totalValue ?? h.estimatedProfit ?? h.cumulativePrevious ?? 0)
      : Number(h.cumulativePrevious ?? 0);

    const estimatedProfit = Math.round((nextClose - averageCost) * endingShares);
    const monthValue =
      h.investmentStatus === '未實現'
        ? Math.round(estimatedProfit - cumulativePrevious)
        : Number(h.monthValue ?? 0);
    const totalValue = Math.round(monthValue + cumulativePrevious);

    return {
      ...h,
      openingShares: isNewMonth ? endingShares : h.openingShares,
      stockDividendShares: isNewMonth ? null : h.stockDividendShares,
      purchasedShares: isNewMonth ? null : h.purchasedShares,
      soldShares: isNewMonth ? null : h.soldShares,
      salePrice: isNewMonth ? null : h.salePrice,
      feesTax: isNewMonth ? null : h.feesTax,
      realizedProfit: isNewMonth ? null : h.realizedProfit,
      averageCost,
      close: nextClose,
      estimatedProfit,
      monthValue,
      cumulativePrevious,
      totalValue,
    };
  });
}

async function writeStatus(statusObj) {
  await fs.mkdir(path.dirname(STATUS_OUT_PATH), { recursive: true });
  await fs.writeFile(STATUS_OUT_PATH, `${JSON.stringify(statusObj, null, 2)}\n`, 'utf8');
}

async function main() {
  const todayStr = getTaipeiDateStr();
  const updatedAt = getTaipeiIsoTimestamp();

  // 1. 讀取現有 data.json
  const rawData = await fs.readFile(DATA_PATH, 'utf8');
  const baseData = JSON.parse(rawData);

  // 2. 查證交所官方開休市日曆
  let cal;
  try {
    cal = await checkTwseCalendar(todayStr);
  } catch (err) {
    await writeStatus({
      ok: false,
      skipped: false,
      date: todayStr,
      reason: `交易日曆核實失敗: ${err.message}`,
    });
    console.error(`[FAIL] ${todayStr} 交易日曆核實失敗: ${err.message}`);
    process.exit(1);
  }

  if (!cal.isTradingDay) {
    await writeStatus({
      ok: true,
      skipped: true,
      date: todayStr,
      isTradingDay: false,
      isMonthLastTradingDay: false,
      reason: '今日為非交易日或休市日，不修改網站，保留最近一次成功交易日資料。',
    });
    console.log(`[SKIP] ${todayStr} 非交易日/休市日，保持網站不變。`);
    return;
  }

  // 找出目前有持股 (endingShares > 0) 的股票代號進行收盤核實（目前僅剩 3211 順達）
  const activeHoldings = (baseData.holdings || []).filter((h) => Number(h.endingShares ?? 0) > 0);
  const requiredTickers = activeHoldings.map((h) => String(h.ticker).trim());

  // 3. Playwright 讀取 Yahoo 指定頁面核實行情
  let scraped;
  try {
    scraped = await scrapeYahooWithPlaywright(todayStr, requiredTickers);
  } catch (err) {
    await writeStatus({
      ok: false,
      skipped: false,
      date: todayStr,
      reason: `Yahoo 瀏覽器核實異常: ${err.message}`,
    });
    console.error(`[FAIL] ${todayStr} Yahoo 瀏覽器核實異常: ${err.message}`);
    process.exit(1);
  }

  if (scraped.errors.length > 0) {
    await writeStatus({
      ok: false,
      skipped: false,
      date: todayStr,
      missingFields: scraped.errors,
      reason: '部分行情欄位未能核實或非今日最終收盤值，網站保持不變。',
    });
    console.error(`[FAIL] ${todayStr} 未能核實欄位: ${scraped.errors.join(', ')}`);
    process.exit(1);
  }

  // 4. 更新 data.json 與 data.sheets
  let sheets = Array.isArray(baseData.sheets) ? [...baseData.sheets] : [];
  if (sheets.length === 0 && baseData.date) {
    sheets.push({
      date: baseData.date,
      indexClose: baseData.indexClose,
      indexChange: baseData.indexChange,
      turnoverYi: baseData.turnoverYi,
      updatedAt: baseData.updatedAt ?? null,
      holdings: structuredClone(baseData.holdings || []),
    });
  }

  // 取在今日之前的最新一筆快照作為基準（防止同日重跑時重複跨月結轉）
  const priorSheets = sheets
    .filter((s) => s && s.date < todayStr)
    .sort((a, b) => a.date.localeCompare(b.date));
  const refSnap = priorSheets.length > 0 ? priorSheets[priorSheets.length - 1] : baseData;

  const updatedHoldings = buildUpdatedHoldings(
    refSnap.holdings || baseData.holdings || [],
    refSnap.date || baseData.date,
    todayStr,
    scraped.stocks
  );

  const todaySnapshot = {
    date: todayStr,
    indexClose: scraped.indexClose,
    indexChange: scraped.indexChange,
    turnoverYi: scraped.turnoverYi,
    updatedAt,
    holdings: updatedHoldings,
  };

  const existingIdx = sheets.findIndex((s) => s && s.date === todayStr);
  if (existingIdx >= 0) {
    sheets[existingIdx] = todaySnapshot;
  } else {
    sheets.push(todaySnapshot);
  }

  // 依日期由舊至新排序，保留過去所有月份快照
  sheets.sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const nextData = {
    ...baseData,
    date: todayStr,
    indexClose: scraped.indexClose,
    indexChange: scraped.indexChange,
    turnoverYi: scraped.turnoverYi,
    updatedAt,
    holdings: updatedHoldings,
    sheets,
  };

  await fs.writeFile(DATA_PATH, `${JSON.stringify(nextData, null, 2)}\n`, 'utf8');

  await writeStatus({
    ok: true,
    skipped: false,
    date: todayStr,
    isTradingDay: true,
    isMonthLastTradingDay: cal.isMonthLastTradingDay,
    monthTradingDays: cal.monthTradingDays,
    quotes: {
      indexClose: scraped.indexClose,
      indexChange: scraped.indexChange,
      turnoverYi: scraped.turnoverYi,
      stocks: scraped.stocks,
    },
  });

  console.log(
    `[OK] ${todayStr} 核實完成：加權=${scraped.indexClose} (${scraped.indexChange}), 成交值=${scraped.turnoverYi}億, 股價=${JSON.stringify(scraped.stocks)}, 月底最後交易日=${cal.isMonthLastTradingDay}`
  );
}

main();
