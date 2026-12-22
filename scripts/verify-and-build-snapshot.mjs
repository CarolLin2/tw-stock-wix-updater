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

async function checkTwseCalendar(targetDateStr) {
  const [y, m] = targetDateStr.split('-').map(Number);
  const holidays = new Set();

  try {
    const raw = await fs.readFile(HOLIDAYS_OVERRIDE_PATH, 'utf8');
    const cfg = JSON.parse(raw);
    for (const dt of cfg.extraHolidays || []) holidays.add(dt);
  } catch {
    // ignore if missing
  }

  const url = 'https://www.twse.com.tw/rwd/zh/holidaySchedule/holidaySchedule?response=json';
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  });
  if (!res.ok) {
    throw new Error(`證交所開休市日曆查詢失敗 HTTP ${res.status}`);
  }
  const payload = await res.json();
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

  const isTradingDay = isTradingDate(targetDateStr);
  const isMonthLastTradingDay =
    monthTradingDays.length > 0 && monthTradingDays[monthTradingDays.length - 1] === targetDateStr;

  return {
    isTradingDay,
    isMonthLastTradingDay,
    monthTradingDays,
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
    const sign = raw.includes('-') || raw.includes('−') || raw.includes('▼') || raw.includes('▽') ? -1 : 1;
    const val = parseNumber(raw.replace(/[▲△▼▽+-]/g, ''));
    if (val !== null) indexChange = sign * Math.abs(val);
  }

  if (indexClose === null || indexChange === null || turnoverYi === null) return null;
  return { indexClose, indexChange, turnoverYi };
}

async function fetchTwseIndexByDate(dateStr) {
  const ymd = dateStr.replace(/-/g, '');
  const url = `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${ymd}&type=ALLBUT0999&response=json`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  });
  if (!res.ok) return null;
  const data = await res.json();
  if (!data || data.stat !== 'OK') return null;

  const tables = Array.isArray(data.tables) ? data.tables : [];
  let indexClose = null;
  let indexChange = null;
  let turnoverYi = null;

  for (const t of tables) {
    const rows = Array.isArray(t.data) ? t.data : [];
    for (const r of rows) {
      const joined = r.join(' ');
      if (joined.includes('發行量加權股價指數')) {
        const nums = r
          .map((c) => parseNumber(String(c).replace(/<[^>]+>/g, '')))
          .filter((n) => n !== null);
        if (nums.length >= 2) {
          indexClose = nums[0];
          const rawChg = String(r.find((c) => /[+-−▲▼]/.test(String(c))) || '');
          const sign = rawChg.includes('-') || rawChg.includes('−') || rawChg.includes('▼') ? -1 : 1;
          indexChange = sign * Math.abs(nums[1]);
        }
      }
      if (joined.includes('大盤總成交金額') || joined.includes('成交金額')) {
        const m = joined.match(/([\d,]+(?:\.\d+)?)/);
        if (m) {
          const val = parseNumber(m[1]);
          if (val !== null) turnoverYi = val > 100000 ? Number((val / 1e8).toFixed(2)) : val;
        }
      }
    }
  }

  if (indexClose === null || indexChange === null || turnoverYi === null) return null;
  return { indexClose, indexChange, turnoverYi };
}

async function fetchTpexStockCloseByDate(ticker, dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const rocDate = `${String(y - 1911).padStart(3, '0')}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`;
  const url = `https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?date=${encodeURIComponent(rocDate)}&id=&response=json`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  });
  if (!res.ok) return null;
  const data = await res.json();
  const tables = Array.isArray(data?.tables) ? data.tables : [];
  for (const t of tables) {
    for (const row of t.data || []) {
      if (String(row[0] || '').trim() === String(ticker).trim()) {
        // 櫃買日報欄位：代號, 名稱, 收盤, ...
        const price = parseNumber(String(row[2] || '').replace(/<[^>]+>/g, ''));
        if (price !== null) return price;
      }
    }
  }
  return null;
}

async function fetchTwseStockCloseByDate(ticker, dateStr) {
  const ymd = dateStr.replace(/-/g, '');
  const url = `https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=${ymd}&stockNo=${encodeURIComponent(ticker)}&response=json`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  });
  if (!res.ok) return null;
  const data = await res.json();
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
  return null;
}

async function fetchHistoricalOfficialQuotes(targetDateStr, requiredTickers) {
  const result = {
    date: targetDateStr,
    indexClose: null,
    indexChange: null,
    turnoverYi: null,
    stocks: {},
    errors: [],
  };

  const idx = await fetchTwseIndexByDate(targetDateStr);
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

    if (price === null) {
      result.errors.push(`ticker:${ticker}(歷史收盤查無)`);
    } else {
      result.stocks[ticker] = price;
    }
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
      const twseIdx = await fetchTwseIndexByDate(todayStr);
      if (twseIdx) {
        result.indexClose = result.indexClose ?? twseIdx.indexClose;
        result.indexChange = result.indexChange ?? twseIdx.indexChange;
        result.turnoverYi = result.turnoverYi ?? twseIdx.turnoverYi;
      }
    }

    if (result.indexClose === null) result.errors.push('indexClose');
    if (result.indexChange === null) result.errors.push('indexChange');
    if (result.turnoverYi === null) result.errors.push('turnoverYi');

    const quoteUrlMap = {
      '3211': '
