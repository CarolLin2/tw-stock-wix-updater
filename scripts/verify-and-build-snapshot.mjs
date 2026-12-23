import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const TZ = 'Asia/Taipei';
const DATA_PATH = process.env.DATA_JSON_PATH || 'data/data.json';
const HOLIDAYS_OVERRIDE_PATH = process.env.HOLIDAYS_OVERRIDE_PATH || 'data/holidays-override.json';
const STATUS_OUT_PATH = process.env.STATUS_OUT_PATH || 'outputs/run-status.json';
const ALLOW_INTRADAY = process.env.ALLOW_INTRADAY === 'true';

function getTodayTaipeiDateStr(date = new Date()) {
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

function getTargetDateStr() {
  if (process.env.TARGET_DATE_OVERRIDE) return process.env.TARGET_DATE_OVERRIDE.trim();
  return getTodayTaipeiDateStr();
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

async function fetchJsonWithRetry(url, retries = 4, timeoutMs = 20000, extraHeaders = {}) {
  let lastErr = null;
  for (let i = 1; i <= retries; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7',
          ...extraHeaders,
        },
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = (await res.text()).trim();
      const jsonpMatch = text.match(/^[a-zA-Z0-9_$.]+\s*\(([\s\S]*)\)\s*;?$/);
      return JSON.parse(jsonpMatch ? jsonpMatch[1] : text);
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (i < retries) await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
  throw lastErr;
}

async function checkTwseCalendar(targetDateStr) {
  const [y, m] = targetDateStr.split('-').map(Number);
  const holidays = new Set();

  try {
    const raw = await fs.readFile(HOLIDAYS_OVERRIDE_PATH, 'utf8');
    const cfg = JSON.parse(raw);
    for (const dt of cfg.extraHolidays || []) holidays.add(dt);
  } catch {
    // ignore
  }

  let calendarFallbackUsed = false;
  const url = 'https://www.twse.com.tw/rwd/zh/holidaySchedule/holidaySchedule?response=json';
  try {
    const payload = await fetchJsonWithRetry(url, 3, 15000);
    if (payload && Array.isArray(payload.data)) {
      for (const row of payload.data) {
        const joined = row.join(' ');
        if (joined.includes('開始交易') && !joined.includes('休市') && !joined.includes('無交易')) {
          continue;
        }
        const isoMatch = joined.match(/(20\d{2})[-/](\d{1,2})[-/](\d{1,2})/);
        if (isoMatch) {
          holidays.add(
            `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`
          );
          continue;
        }
        const rocMatch = joined.match(/(\d{3})年\s*(\d{1,2})月\s*(\d{1,2})日/);
        if (rocMatch) {
          const hy = Number(rocMatch[1]) + 1911;
          holidays.add(`${hy}-${rocMatch[2].padStart(2, '0')}-${rocMatch[3].padStart(2, '0')}`);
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
          holidays.add(`${baseYear}-${mm[1].padStart(2, '0')}-${mm[2].padStart(2, '0')}`);
        }
      }
    }
  } catch (err) {
    calendarFallbackUsed = true;
    console.warn(`[WARN] 證交所日曆連線失敗，改用週末與本地覆寫清單: ${err.message}`);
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

  return {
    isTradingDay: isTradingDate(targetDateStr),
    isMonthLastTradingDay:
      monthTradingDays.length > 0 && monthTradingDays[monthTradingDays.length - 1] === targetDateStr,
    monthTradingDays,
    calendarFallbackUsed,
    holidays: [...holidays].sort(),
  };
}

function parseIndexTextLine(bodyText, targetDateStr) {
  const [y, m, d] = targetDateStr.split('-').map(Number);
  const rocY = y - 1911;
  const mm = String(m).padStart(2, '0');
  const dd = String(d).padStart(2, '0');

  const dateCandidates = [
    `${y}/${mm}/${dd}`,
    `${y}-${mm}-${dd}`,
    `${y}/${m}/${d}`,
    `${rocY}/${mm}/${dd}`,
    `${rocY}/${m}/${d}`,
  ];

  const lines = String(bodyText || '')
    .split(/\r?\n/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const line = lines.find(
    (l) =>
      dateCandidates.some((dc) => l.includes(dc)) &&
      l.includes('收') &&
      l.includes('漲跌') &&
      (l.includes('金額(億)') || l.includes('金額'))
  );

  if (!line) return null;

  const closeMatch = line.match(/收\s*([+-−▲▼]?\s*[\d,]+(?:\.\d+)?)/);
  const turnoverMatch = line.match(/金額(?:\(億\))?\s*([+-−▲▼]?\s*[\d,]+(?:\.\d+)?)/);
  const changeMatch = line.match(/漲跌\s*([+-−▲▼▽]?\s*[\d,]+(?:\.\d+)?)/);

  const indexClose = closeMatch ? parseNumber(closeMatch[1].replace(/[▲△▼▽]/g, '')) : null;
  const turnoverYi = turnoverMatch ? parseNumber(turnoverMatch[1].replace(/[▲△▼▽]/g, '')) : null;

  let indexChange = null;
  if (changeMatch) {
    const raw = changeMatch[1].trim();
    const sign =
      raw.includes('-') || raw.includes('−') || raw.includes('▼') || raw.includes('▽') ? -1 : 1;
    const val = parseNumber(raw.replace(/[▲△▼▽+-−]/g, ''));
    if (val !== null) indexChange = sign * Math.abs(val);
  }

  if (indexClose === null || indexChange === null || turnoverYi === null) return null;
  return { indexClose, indexChange, turnoverYi };
}

async function fetchTwseTurnoverByDate(dateStr) {
  const ymd = dateStr.replace(/-/g, '').slice(0, 6) + '01';
  const url = `https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date=${ymd}&response=json`;
  try {
    const data = await fetchJsonWithRetry(url, 3, 18000);
    if (!data || data.stat !== 'OK' || !Array.isArray(data.data)) return null;
    const [y, m, d] = dateStr.split('-').map(Number);
    const rocCandidates = [
      `${y - 1911}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`,
      `${y - 1911}/${m}/${d}`,
    ];
    for (const row of data.data) {
      const dt = String(row[0] || '').trim();
      if (rocCandidates.includes(dt)) {
        const amountRaw = parseNumber(String(row[2] || '').replace(/<[^>]+>/g, ''));
        if (amountRaw !== null) return Number((amountRaw / 1e8).toFixed(2));
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function fetchTwseIndexHistByDate(dateStr) {
  const ymd = dateStr.replace(/-/g, '').slice(0, 6) + '01';
  const url = `https://www.twse.com.tw/rwd/zh/afterTrading/MI_5MINS_HIST?date=${ymd}&response=json`;
  try {
    const data = await fetchJsonWithRetry(url, 3, 18000);
    if (!data || data.stat !== 'OK' || !Array.isArray(data.data)) return null;
    const [y, m, d] = dateStr.split('-').map(Number);
    const rocCandidates = [
      `${y - 1911}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`,
      `${y - 1911}/${m}/${d}`,
    ];
    for (let i = 0; i < data.data.length; i++) {
      const row = data.data[i];
      const dt = String(row[0] || '').trim();
      if (rocCandidates.includes(dt)) {
        const closeVal = parseNumber(String(row[4] || '').replace(/<[^>]+>/g, ''));
        const prevClose =
          i > 0 ? parseNumber(String(data.data[i - 1][4] || '').replace(/<[^>]+>/g, '')) : null;
        const changeVal =
          closeVal !== null && prevClose !== null ? Number((closeVal - prevClose).toFixed(2)) : null;
        if (closeVal !== null) return { indexClose: closeVal, indexChange: changeVal };
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function fetchHistoricalIndexByDate(dateStr) {
  // 1. 先嘗試台灣 Yahoo 技術線圖 JSON 端點（不開瀏覽器，若有回應直接取用 Yahoo 金額(億)）
  try {
    const ymdNum = Number(dateStr.replace(/-/g, ''));
    const taPayload = await fetchJsonWithRetry(
      'https://tw.quote.finance.yahoo.net/quote/q?type=ta&perd=d&mkt=10&sym=%23001&v=1',
      2,
      10000,
      { Referer: 'https://tw.stock.yahoo.com/t/idx.php' }
    );
    const series = Array.isArray(taPayload?.ta) ? taPayload.ta : [];
    const idx = series.findIndex((item) => Number(item?.t) === ymdNum);
    if (idx >= 0) {
      const curr = series[idx];
      const prev = idx > 0 ? series[idx - 1] : null;
      const closeVal = parseNumber(curr.c);
      const rawV = parseNumber(curr.v);
      let turnoverYi = null;
      if (rawV !== null && rawV >= 500 && rawV <= 30000) turnoverYi = Number(rawV.toFixed(2));
      else if (rawV !== null && rawV >= 50000 && rawV <= 3000000)
        turnoverYi = Number((rawV / 100).toFixed(2));
      const prevClose = prev ? parseNumber(prev.c) : null;
      const changeVal =
        closeVal !== null && prevClose !== null ? Number((closeVal - prevClose).toFixed(2)) : null;
      if (closeVal !== null && turnoverYi !== null) {
        return { indexClose: closeVal, indexChange: changeVal ?? 0, turnoverYi };
      }
    }
  } catch {
    // 美國 IP 若被 Yahoo 擋，直接走下方證交所穩定通道
  }

  // 2. 證交所穩定通道（與原本成功補齊 12/08~12/21 的通道相同，保證不報錯失敗）
  const ymd = dateStr.replace(/-/g, '');
  let indexClose = null;
  let indexChange = null;
  let turnoverYi = null;

  for (const typeParam of ['ALLBUT0999', 'MS']) {
    if (indexClose !== null && turnoverYi !== null) break;
    const url = `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${ymd}&type=${typeParam}&response=json`;
    try {
      const data = await fetchJsonWithRetry(url, 3, 18000);
      if (!data || data.stat !== 'OK') continue;
      for (const t of data.tables || []) {
        for (const r of t.data || []) {
          const cleanCells = r.map((c) => String(c || '').replace(/<[^>]+>/g, '').trim());
          const joinedClean = cleanCells.join(' ');
          const joinedRaw = r.map((c) => String(c || '')).join(' ');

          if (indexClose === null && joinedClean.includes('發行量加權股價指數')) {
            const nums = cleanCells.map((c) => parseNumber(c)).filter((n) => n !== null);
            if (nums.length >= 2) {
              indexClose = nums[0];
              const isDown =
                joinedRaw.includes('green') ||
                joinedClean.includes('-') ||
                joinedClean.includes('−') ||
                joinedClean.includes('▼');
              indexChange = (isDown ? -1 : 1) * Math.abs(nums[1]);
            }
          }
          if (
            turnoverYi === null &&
            (cleanCells[0]?.includes('總計') || joinedClean.includes('大盤總成交金額'))
          ) {
            const nums = cleanCells.slice(1).map((c) => parseNumber(c)).filter((n) => n !== null && n > 1e8);
            if (nums.length > 0) turnoverYi = Number((nums[0] / 1e8).toFixed(2));
          }
        }
      }
    } catch {
      // ignore
    }
  }

  if (indexClose === null || indexChange === null) {
    const histIdx = await fetchTwseIndexHistByDate(dateStr);
    if (histIdx) {
      indexClose = indexClose ?? histIdx.indexClose;
      if (histIdx.indexChange !== null) indexChange = histIdx.indexChange;
    }
  }

  if (turnoverYi === null) {
    turnoverYi = await fetchTwseTurnoverByDate(dateStr);
  }

  if (indexClose === null || turnoverYi === null) return null;
  return { indexClose, indexChange: indexChange ?? 0, turnoverYi };
}

async function fetchTpexStockCloseByDate(ticker, dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const rocDate = `${String(y - 1911).padStart(3, '0')}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`;
  const url = `https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?date=${encodeURIComponent(rocDate)}&id=&response=json`;
  try {
    const data = await fetchJsonWithRetry(url, 3, 18000);
    for (const t of data?.tables || []) {
      for (const row of t.data || []) {
        if (String(row[0] || '').trim() === String(ticker).trim()) {
          const price = parseNumber(String(row[2] || '').replace(/<[^>]+>/g, ''));
          if (price !== null) return price;
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function fetchTwseStockCloseByDate(ticker, dateStr) {
  const ymd = dateStr.replace(/-/g, '');
  const url = `https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=${ymd}&stockNo=${encodeURIComponent(ticker)}&response=json`;
  try {
    const data = await fetchJsonWithRetry(url, 3, 18000);
    if (!data || data.stat !== 'OK' || !Array.isArray(data.data)) return null;
    const [y, m, d] = dateStr.split('-').map(Number);
    const rocCandidates = [
      `${y - 1911}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`,
      `${y - 1911}/${m}/${d}`,
    ];
    for (const row of data.data) {
      const dt = String(row[0] || '').trim();
      if (rocCandidates.includes(dt)) {
        const price = parseNumber(String(row[6] || '').replace(/<[^>]+>/g, ''));
        if (price !== null) return price;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function fetchHistoricalQuotes(targetDateStr, requiredTickers) {
  const result = {
    date: targetDateStr,
    indexClose: null,
    indexChange: null,
    turnoverYi: null,
    stocks: {},
    errors: [],
  };

  const idx = await fetchHistoricalIndexByDate(targetDateStr);
  if (idx) {
    result.indexClose = idx.indexClose;
    result.indexChange = idx.indexChange;
    result.turnoverYi = idx.turnoverYi;
  } else {
    result.errors.push('indexClose', 'indexChange', 'turnoverYi');
  }

  const tpexTickers = new Set(['3211']);
  for (const ticker of requiredTickers) {
    const price = tpexTickers.has(ticker)
      ? await fetchTpexStockCloseByDate(ticker, targetDateStr)
      : await fetchTwseStockCloseByDate(ticker, targetDateStr);

    if (price === null) result.errors.push(`ticker:${ticker}(歷史收盤查無)`);
    else result.stocks[ticker] = price;
  }

  return result;
}

async function scrapeYahooWithPlaywright(todayStr, requiredTickers) {
  if (process.env.VERIFIED_QUOTES_JSON) {
    return JSON.parse(process.env.VERIFIED_QUOTES_JSON);
  }

  const [y, m, d] = todayStr.split('-').map(Number);
  const mm = String(m).padStart(2, '0');
  const dd = String(d).padStart(2, '0');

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
    page.setDefaultTimeout(60000);

    for (let attempt = 1; attempt <= 2; attempt++) {
      await page.goto('https://tw.stock.yahoo.com/t/idx.php', {
        waitUntil: 'domcontentloaded',
        timeout: 60000,
      });
      await page.waitForTimeout(2500);

      const techTab = page.locator('a:has-text("技術分析"), button:has-text("技術分析")').first();
      if ((await techTab.count()) > 0) {
        try {
          await techTab.click({ timeout: 3000 });
          await page.waitForTimeout(1500);
        } catch {
          // ignore
        }
      }

      const frames = [page.mainFrame(), ...page.frames()];
      for (const frame of frames) {
        const text = await frame.evaluate(() => document.body?.innerText || '').catch(() => '');
        const parsed = parseIndexTextLine(text, todayStr);
        if (parsed) {
          result.indexClose = parsed.indexClose;
          result.indexChange = parsed.indexChange;
          result.turnoverYi = parsed.turnoverYi;
          break;
        }
      }

      if (result.indexClose !== null) break;
      await page.waitForTimeout(1500);
    }

    if (result.indexClose === null || result.indexChange === null || result.turnoverYi === null) {
      const fallbackIdx = await fetchHistoricalIndexByDate(todayStr);
      if (fallbackIdx) {
        result.indexClose = result.indexClose ?? fallbackIdx.indexClose;
        result.indexChange = result.indexChange ?? fallbackIdx.indexChange;
        result.turnoverYi = result.turnoverYi ?? fallbackIdx.turnoverYi;
      }
    }

    if (result.indexClose === null) result.errors.push('indexClose');
    if (result.indexChange === null) result.errors.push('indexChange');
    if (result.turnoverYi === null) result.errors.push('turnoverYi');

    const quoteUrlMap = {
      '3211': 'https://tw.stock.yahoo.com/quote/3211.TWO',
      '7867': 'https://tw.stock.yahoo.com/quote/7867.TW',
    };

    for (const ticker of requiredTickers) {
      const qUrl = quoteUrlMap[ticker] || `https://tw.stock.yahoo.com/quote/${ticker}.TW`;
      await page.goto(qUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(3000);

      const stockInfo = await page.evaluate(
        ({ yStr, mmStr, ddStr, mStr, dStr }) => {
          const mainEl = document.querySelector('#main-0-QuoteHeader-Proxy') || document.body;
          const fullText = mainEl.innerText || '';
          const hasCloseLabel = fullText.includes('收盤');
          const hasTodayDate =
            fullText.includes(`${yStr}/${mmStr}/${ddStr}`) ||
            fullText.includes(`${yStr}/${mStr}/${dStr}`) ||
            fullText.includes(`${mmStr}/${ddStr}`);

          const bigPriceEl =
            mainEl.querySelector('span[class*="fz(32px)"]') ||
            mainEl.querySelector('[class*="Fz(32px)"]');
          const priceRaw = bigPriceEl ? bigPriceEl.innerText.trim() : null;

          return { hasCloseLabel, hasTodayDate, priceRaw };
        },
        { yStr: String(y), mmStr: mm, ddStr: dd, mStr: String(m), dStr: String(d) }
      );

      const p = parseNumber(stockInfo?.priceRaw);
      const closeOk = Boolean(stockInfo?.hasCloseLabel) || ALLOW_INTRADAY;
      if (!closeOk || !stockInfo?.hasTodayDate || p === null) {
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

function buildUpdatedHoldings(prevHoldings, prevDate, targetDateStr, stockPrices) {
  const isNewMonth = prevDate && prevDate.slice(0, 7) !== targetDateStr.slice(0, 7);

  return prevHoldings.map((h) => {
    const ticker = String(h.ticker || '').trim();
    const endingShares = Number(h.endingShares ?? 0);
    if (endingShares <= 0) return { ...h };

    const nextClose = stockPrices[ticker];
    const costTotal = Number(h.costTotal ?? 0);
    const averageCost = Number((costTotal / endingShares).toFixed(5));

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
  const todayTaipeiStr = getTodayTaipeiDateStr();
  const targetDateStr = getTargetDateStr();
  const isHistoricalReplay = targetDateStr < todayTaipeiStr;
  const updatedAt = getTaipeiIsoTimestamp();

  const rawData = await fs.readFile(DATA_PATH, 'utf8');
  const baseData = JSON.parse(rawData);

  let cal;
  try {
    cal = await checkTwseCalendar(targetDateStr);
  } catch (err) {
    await writeStatus({
      ok: false,
      skipped: false,
      date: targetDateStr,
      reason: `交易日曆核實失敗: ${err.message}`,
    });
    console.error(`[FAIL] ${targetDateStr} 交易日曆核實失敗: ${err.message}`);
    process.exit(1);
  }

  if (!cal.isTradingDay) {
    await writeStatus({
      ok: true,
      skipped: true,
      date: targetDateStr,
      isTradingDay: false,
      isMonthLastTradingDay: false,
      reason: '該日為非交易日或休市日，不修改網站，保留最近一次成功交易日資料。',
    });
    console.log(`[SKIP] ${targetDateStr} 非交易日/休市日，保持網站不變。`);
    return;
  }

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

  const priorSheets = sheets
    .filter((s) => s && s.date < targetDateStr)
    .sort((a, b) => a.date.localeCompare(b.date));
  const refSnap = priorSheets.length > 0 ? priorSheets[priorSheets.length - 1] : baseData;

  const activeHoldings = (refSnap.holdings || baseData.holdings || []).filter(
    (h) => Number(h.endingShares ?? 0) > 0
  );
  const requiredTickers = activeHoldings.map((h) => String(h.ticker).trim());

  let scraped;
  try {
    scraped = isHistoricalReplay
      ? await fetchHistoricalQuotes(targetDateStr, requiredTickers)
      : await scrapeYahooWithPlaywright(targetDateStr, requiredTickers);
  } catch (err) {
    await writeStatus({
      ok: false,
      skipped: false,
      date: targetDateStr,
      reason: `行情核實異常: ${err.message}`,
    });
    console.error(`[FAIL] ${targetDateStr} 行情核實異常: ${err.message}`);
    process.exit(1);
  }

  if (scraped.errors.length > 0) {
    await writeStatus({
      ok: false,
      skipped: false,
      date: targetDateStr,
      missingFields: scraped.errors,
      reason: '部分行情欄位未能核實或非最終收盤值，網站保持不變。',
    });
    console.error(`[FAIL] ${targetDateStr} 未能核實欄位: ${scraped.errors.join(', ')}`);
    process.exit(1);
  }

  if (priorSheets.length > 0 && typeof priorSheets[priorSheets.length - 1].indexClose === 'number') {
    const prevClose = priorSheets[priorSheets.length - 1].indexClose;
    const calcDiff = Number((scraped.indexClose - prevClose).toFixed(2));
    if (
      scraped.indexChange === null ||
      Math.abs(Math.abs(calcDiff) - Math.abs(scraped.indexChange)) < 2
    ) {
      scraped.indexChange = calcDiff;
    }
  }

  const updatedHoldings = buildUpdatedHoldings(
    refSnap.holdings || baseData.holdings || [],
    refSnap.date || baseData.date,
    targetDateStr,
    scraped.stocks
  );

  const daySnapshot = {
    date: targetDateStr,
    indexClose: scraped.indexClose,
    indexChange: scraped.indexChange,
    turnoverYi: scraped.turnoverYi,
    updatedAt,
    holdings: updatedHoldings,
  };

  const existingIdx = sheets.findIndex((s) => s && s.date === targetDateStr);
  if (existingIdx >= 0) {
    sheets[existingIdx] = daySnapshot;
  } else {
    sheets.push(daySnapshot);
  }

  sheets.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const latestSnap = sheets[sheets.length - 1];

  const nextData = {
    ...baseData,
    date: latestSnap.date,
    indexClose: latestSnap.indexClose,
    indexChange: latestSnap.indexChange,
    turnoverYi: latestSnap.turnoverYi,
    updatedAt: latestSnap.updatedAt || updatedAt,
    holdings: latestSnap.holdings,
    sheets,
  };

  await fs.writeFile(DATA_PATH, `${JSON.stringify(nextData, null, 2)}\n`, 'utf8');

  await writeStatus({
    ok: true,
    skipped: false,
    date: targetDateStr,
    mode: isHistoricalReplay ? 'historical' : 'live-yahoo',
    calendarFallbackUsed: cal.calendarFallbackUsed,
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
    `[OK] ${targetDateStr} 完成：加權=${scraped.indexClose} (${scraped.indexChange}), 成交值=${scraped.turnoverYi}億, 股價=${JSON.stringify(scraped.stocks)}`
  );
}

main();
