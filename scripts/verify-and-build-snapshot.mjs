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

function parseYahooJsonText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('Empty response');
  const jsonpMatch = trimmed.match(/^[a-zA-Z0-9_$.]+\s*\(([\s\S]*)\)\s*;?$/);
  if (jsonpMatch) {
    return JSON.parse(jsonpMatch[1]);
  }
  const firstBrace = trimmed.indexOf('{');
  const firstBracket = trimmed.indexOf('[');
  let start = -1;
  if (firstBrace >= 0 && firstBracket >= 0) start = Math.min(firstBrace, firstBracket);
  else start = Math.max(firstBrace, firstBracket);

  const lastBrace = trimmed.lastIndexOf('}');
  const lastBracket = trimmed.lastIndexOf(']');
  const end = Math.max(lastBrace, lastBracket);

  if (start >= 0 && end > start) {
    return JSON.parse(trimmed.slice(start, end + 1));
  }
  return JSON.parse(trimmed);
}

async function fetchTextWithRetry(url, retries = 3, timeoutMs = 15000, extraHeaders = {}) {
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
          Accept: 'application/json, text/javascript, text/plain, */*',
          ...extraHeaders,
        },
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (i < retries) await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
  throw lastErr;
}

async function fetchJsonWithRetry(url, retries = 3, timeoutMs = 15000, extraHeaders = {}) {
  const text = await fetchTextWithRetry(url, retries, timeoutMs, extraHeaders);
  return parseYahooJsonText(text);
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

  const isTradingDay = isTradingDate(targetDateStr);
  const isMonthLastTradingDay =
    monthTradingDays.length > 0 && monthTradingDays[monthTradingDays.length - 1] === targetDateStr;

  return {
    isTradingDay,
    isMonthLastTradingDay,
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

/**
 * 僅解析台灣版 Yahoo 技術線圖專屬資料（絕不使用國際版 query1.finance.yahoo.com，因為國際版 volume 是張數而非億元）
 */
function extractTwYahooTaOnly(payload, dateStr) {
  if (!payload || typeof payload !== 'object') return null;
  const targetYmdNum = Number(dateStr.replace(/-/g, ''));

  // 1. 台灣 Yahoo 技術線圖標準格式: { ta: [ { t: 20261221, c: 39520.69, v: 7258.87 }, ... ] }
  const taList = Array.isArray(payload?.ta)
    ? payload.ta
    : Array.isArray(payload?.data?.ta)
      ? payload.data.ta
      : null;

  if (taList && taList.length > 0) {
    const idx = taList.findIndex((item) => {
      const tStr = String(item?.t ?? item?.date ?? '').replace(/[-/]/g, '');
      return Number(tStr) === targetYmdNum;
    });
    if (idx >= 0) {
      const curr = taList[idx];
      const prev = idx > 0 ? taList[idx - 1] : null;
      const closeVal = parseNumber(curr.c ?? curr.close);
      const rawV = parseNumber(curr.v ?? curr.turnoverYi ?? curr.amount);
      // 台股大盤單日成交值合理範圍：1,000 億 ~ 25,000 億（若為百萬元則除以 100）
      let turnoverYi = null;
      if (rawV !== null && rawV > 0) {
        if (rawV >= 500 && rawV <= 30000) turnoverYi = Number(rawV.toFixed(2));
        else if (rawV >= 50000 && rawV <= 3000000) turnoverYi = Number((rawV / 100).toFixed(2));
      }
      const prevClose = prev ? parseNumber(prev.c ?? prev.close) : null;
      const indexChange =
        closeVal !== null && prevClose !== null ? Number((closeVal - prevClose).toFixed(2)) : null;

      if (closeVal !== null && turnoverYi !== null) {
        return { indexClose: closeVal, indexChange, turnoverYi, source: 'tw-yahoo-ta' };
      }
    }
  }

  // 2. 台灣 Yahoo ApacLibraCharts 格式（僅接受欄位落在合理台股億元範圍，排除成交張數）
  const items = Array.isArray(payload) ? payload : [payload];
  for (const item of items) {
    const res0 = item?.chart?.result?.[0] || item?.chart || item?.data || item;
    const timestamps = res0?.timestamp || res0?.timestamps;
    const quote0 = res0?.indicators?.quote?.[0] || res0?.quote?.[0] || res0?.quote;
    if (Array.isArray(timestamps) && quote0) {
      const closes = quote0.close || [];
      const volumes = quote0.volume || [];
      for (let i = 0; i < timestamps.length; i++) {
        const ts = Number(timestamps[i]);
        const ms = ts > 1e11 ? ts : ts * 1000;
        const ds = getTodayTaipeiDateStr(new Date(ms));
        if (ds === dateStr) {
          const closeVal = parseNumber(closes[i]);
          const rawV = parseNumber(volumes[i]);
          let turnoverYi = null;
          // 嚴格檢查：只接受本身就是億元 (500~30000) 或 元 (> 1e11)，排除百萬等級的「張數(如 4,225,000)」
          if (rawV !== null && rawV > 0) {
            if (rawV >= 500 && rawV <= 30000) turnoverYi = Number(rawV.toFixed(2));
            else if (rawV > 1e11) turnoverYi = Number((rawV / 1e8).toFixed(2));
          }
          const prevClose = i > 0 ? parseNumber(closes[i - 1]) : null;
          const indexChange =
            closeVal !== null && prevClose !== null
              ? Number((closeVal - prevClose).toFixed(2))
              : null;
          if (closeVal !== null && turnoverYi !== null) {
            return { indexClose: closeVal, indexChange, turnoverYi, source: 'tw-apac-chart' };
          }
        }
      }
    }
  }

  return null;
}

/**
 * 開啟台灣 Yahoo 股市加權指數技術線圖頁面：
 * 1) 攔截台灣版專屬 `sym=#001` 線圖 API
 * 2) 若無，直接在 K 線圖 Canvas 上橫向移動滑鼠，讀取畫面上方「2026/12/21 ... 金額(億) 7258.87」實際顯示文字！
 */
async function fetchYahooChartIndexByPlaywright(targetDateStr) {
  const twTaUrl = 'https://tw.quote.finance.yahoo.net/quote/q?type=ta&perd=d&mkt=10&sym=%23001&v=1';

  try {
    const json = await fetchJsonWithRetry(twTaUrl, 1, 8000, {
      Referer: 'https://tw.stock.yahoo.com/t/idx.php',
    });
    const hit = extractTwYahooTaOnly(json, targetDateStr);
    if (hit) {
      console.log(`[INFO] 台灣 Yahoo TA 直連成功: ${targetDateStr} 成交值=${hit.turnoverYi}億`);
      return hit;
    }
  } catch {
    // fallback to Playwright browser
  }

  let browser = null;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      locale: 'zh-TW',
      timezoneId: 'Asia/Taipei',
      viewport: { width: 1440, height: 900 },
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    });
    const page = await context.newPage();
    let captured = null;

    page.on('response', async (res) => {
      if (captured) return;
      const u = res.url();
      if (
        u.includes('tw.quote.finance.yahoo.net') ||
        u.includes('tw.stock.yahoo.com/_td-stock/api')
      ) {
        try {
          const txt = await res.text();
          if (!txt || txt.length < 30) return;
          const json = parseYahooJsonText(txt);
          const hit = extractTwYahooTaOnly(json, targetDateStr);
          if (hit) {
            captured = hit;
            console.log(
              `[INFO] 攔截台灣 Yahoo 線圖 API 成功 (${hit.source}): ${targetDateStr} 成交值=${hit.turnoverYi}億`
            );
          }
        } catch {
          // ignore
        }
      }
    });

    const pagesToTry = [
      'https://tw.stock.yahoo.com/quote/%5ETWII/technical-analysis',
      'https://tw.stock.yahoo.com/t/idx.php',
    ];

    for (const pageUrl of pagesToTry) {
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await page.waitForTimeout(3500);
      if (captured) return captured;

      // 先看頁面預設顯示的日期是否剛好就是 targetDateStr
      for (const frame of [page.mainFrame(), ...page.frames()]) {
        const text = await frame.evaluate(() => document.body?.innerText || '').catch(() => '');
        const parsed = parseIndexTextLine(text, targetDateStr);
        if (parsed) {
          console.log(`[INFO] 畫面預設文字命中 ${targetDateStr}: 成交值=${parsed.turnoverYi}億`);
          return parsed;
        }
      }

      // 在瀏覽器內用台灣網域 Cookie 主動抓取 #001 TA 資料
      const inPageTa = await page
        .evaluate(async (u) => {
          try {
            const r = await fetch(u);
            return r.ok ? await r.text() : '';
          } catch {
            return '';
          }
        }, twTaUrl)
        .catch(() => '');

      if (inPageTa) {
        try {
          const hit = extractTwYahooTaOnly(parseYahooJsonText(inPageTa), targetDateStr);
          if (hit) {
            console.log(`[INFO] 瀏覽器內讀取 #001 成功: ${targetDateStr} 成交值=${hit.turnoverYi}億`);
            return hit;
          }
        } catch {
          // ignore
        }
      }

      // 終極精準法：找到技術線圖 Canvas，從右到左移動滑鼠游標，直接抄錄畫面上跳出的「金額(億)」文字！
      for (const frame of [page.mainFrame(), ...page.frames()]) {
        const canvases = frame.locator('canvas');
        const count = await canvases.count().catch(() => 0);
        for (let ci = 0; ci < count; ci++) {
          const box = await canvases.nth(ci).boundingBox().catch(() => null);
          if (!box || box.width < 300 || box.height < 150) continue;

          const yPos = box.y + Math.min(120, box.height * 0.4);
          // 從圖表右側（最新日期）往左逐格掃描最近約 30 個交易日
          for (let offset = 8; offset <= Math.min(450, box.width - 20); offset += 5) {
            const xPos = box.x + box.width - offset;
            await page.mouse.move(xPos, yPos);
            await page.waitForTimeout(35);
            const text = await frame.evaluate(() => document.body?.innerText || '').catch(() => '');
            const parsed = parseIndexTextLine(text, targetDateStr);
            if (parsed) {
              console.log(
                `[INFO] K線圖游標掃描命中 ${targetDateStr}: 收=${parsed.indexClose}, 金額(億)=${parsed.turnoverYi}`
              );
              return parsed;
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn(`[WARN] Playwright 讀取台灣 Yahoo K線圖失敗: ${err.message}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }

  return null;
}

async function fetchTwseIndexHistByDate(dateStr) {
  const ymd = dateStr.replace(/-/g, '').slice(0, 6) + '01';
  const url = `https://www.twse.com.tw/rwd/zh/afterTrading/MI_5MINS_HIST?date=${ymd}&response=json`;
  let data;
  try {
    data = await fetchJsonWithRetry(url, 2, 12000);
  } catch {
    return null;
  }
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
      if (closeVal !== null) {
        return { indexClose: closeVal, indexChange: changeVal };
      }
    }
  }
  return null;
}

async function fetchTwseTurnoverByDate(dateStr) {
  const ymd = dateStr.replace(/-/g, '').slice(0, 6) + '01';
  const url = `https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date=${ymd}&response=json`;
  let data;
  try {
    data = await fetchJsonWithRetry(url, 2, 12000);
  } catch {
    return null;
  }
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
      if (amountRaw !== null) {
        return Number((amountRaw / 1e8).toFixed(2));
      }
    }
  }
  return null;
}

async function fetchYahooAlignedIndexByDate(dateStr) {
  const yahooIdx = await fetchYahooChartIndexByPlaywright(dateStr);
  if (yahooIdx && yahooIdx.indexClose !== null && yahooIdx.turnoverYi !== null) {
    return {
      indexClose: yahooIdx.indexClose,
      indexChange: yahooIdx.indexChange ?? 0,
      turnoverYi: yahooIdx.turnoverYi,
    };
  }

  // 若連瀏覽器都開不了 Yahoo，最後才退回證交所官方數據
  const histIdx = await fetchTwseIndexHistByDate(dateStr);
  const twseTurnover = await fetchTwseTurnoverByDate(dateStr);
  if (histIdx && twseTurnover !== null) {
    return {
      indexClose: histIdx.indexClose,
      indexChange: histIdx.indexChange ?? 0,
      turnoverYi: twseTurnover,
    };
  }
  return null;
}

async function fetchTpexStockCloseByDate(ticker, dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const rocDate = `${String(y - 1911).padStart(3, '0')}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`;
  const url = `https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?date=${encodeURIComponent(rocDate)}&id=&response=json`;
  let data;
  try {
    data = await fetchJsonWithRetry(url, 3, 15000);
  } catch {
    return null;
  }
  const tables = Array.isArray(data?.tables) ? data.tables : [];
  for (const t of tables) {
    for (const row of t.data || []) {
      if (String(row[0] || '').trim() === String(ticker).trim()) {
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
  let data;
  try {
    data = await fetchJsonWithRetry(url, 3, 15000);
  } catch {
    return null;
  }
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

async function fetchHistoricalQuotes(targetDateStr, requiredTickers) {
  const result = {
    date: targetDateStr,
    indexClose: null,
    indexChange: null,
    turnoverYi: null,
    stocks: {},
    errors: [],
  };

  const idx = await fetchYahooAlignedIndexByDate(targetDateStr);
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
        {
          yStr: String(y),
          mmStr: mm,
          ddStr: dd,
          mStr: String(m),
          dStr: String(d),
        }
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

  if (result.indexClose === null || result.indexChange === null || result.turnoverYi === null) {
    const alignedIdx = await fetchYahooAlignedIndexByDate(todayStr);
    if (alignedIdx) {
      result.indexClose = result.indexClose ?? alignedIdx.indexClose;
      result.indexChange = result.indexChange ?? alignedIdx.indexChange;
      result.turnoverYi = result.turnoverYi ?? alignedIdx.turnoverYi;
    }
  }

  if (result.indexClose === null) result.errors.push('indexClose');
  if (result.indexChange === null) result.errors.push('indexChange');
  if (result.turnoverYi === null) result.errors.push('turnoverYi');

  return result;
}

function buildUpdatedHoldings(prevHoldings, prevDate, targetDateStr, stockPrices) {
  const isNewMonth = prevDate && prevDate.slice(0, 7) !== targetDateStr.slice(0, 7);

  return prevHoldings.map((h) => {
    const ticker = String(h.ticker || '').trim();
    const endingShares = Number(h.endingShares ?? 0);

    if (endingShares <= 0) {
      return { ...h };
    }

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
    mode: isHistoricalReplay ? 'historical-yahoo-aligned' : 'live-yahoo',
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
    `[OK] ${targetDateStr} (${isHistoricalReplay ? '歷史Yahoo口徑' : '當日Yahoo核實'}) 完成：加權=${scraped.indexClose} (${scraped.indexChange}), 成交值=${scraped.turnoverYi}億, 股價=${JSON.stringify(scraped.stocks)}, 月底最後交易日=${cal.isMonthLastTradingDay}`
  );
}

main();
