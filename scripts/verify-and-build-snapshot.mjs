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
  const trimmed = text.trim();
  // 相容 JSONP 格式，例如 callback({...});
  const jsonpMatch = trimmed.match(/^[a-zA-Z0-9_$]+\(([\s\S]*)\);?$/);
  const jsonStr = jsonpMatch ? jsonpMatch[1] : trimmed;
  return JSON.parse(jsonStr);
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

/**
 * 直接讀取 Yahoo 台股技術線圖背後使用的台股大盤歷史序列（與 Yahoo 畫面「金額(億)」同口徑）
 */
async function fetchYahooTwTaIndexByDate(dateStr) {
  const targetYmd = Number(dateStr.replace(/-/g, ''));
  const urls = [
    'https://tw.quote.finance.yahoo.net/quote/q?type=ta&perd=d&mkt=10&sym=%23001&v=1',
    'https://tw.stock.yahoo.com/_td-stock/api/resource/FinanceChartService.ApacLibraCharts;period=d;symbol=%5ETWII',
  ];

  // 1. Yahoo 台股技術線圖專用端點 (mkt=10&sym=#001)
  try {
    const payload = await fetchJsonWithRetry(urls[0], 2, 12000, {
      Referer: 'https://tw.stock.yahoo.com/t/idx.php',
    });
    const series = Array.isArray(payload?.ta) ? payload.ta : [];
    const idx = series.findIndex((item) => Number(item?.t) === targetYmd);
    if (idx >= 0) {
      const curr = series[idx];
      const prev = idx > 0 ? series[idx - 1] : null;
      const closeVal = parseNumber(curr.c);
      const rawVol = parseNumber(curr.v);
      // Yahoo #001 日線的 v 通常即為「金額(億)」(如 7258.87) 或「百萬元/元」，自動正規化為億元
      let turnoverYi = null;
      if (rawVol !== null && rawVol > 0) {
        if (rawVol > 1e8) turnoverYi = Number((rawVol / 1e8).toFixed(2));
        else if (rawVol > 100000) turnoverYi = Number((rawVol / 100).toFixed(2));
        else turnoverYi = Number(rawVol.toFixed(2));
      }
      const prevClose = prev ? parseNumber(prev.c) : null;
      const indexChange =
        closeVal !== null && prevClose !== null ? Number((closeVal - prevClose).toFixed(2)) : null;

      if (closeVal !== null && turnoverYi !== null) {
        return { indexClose: closeVal, indexChange, turnoverYi, source: 'yahoo-ta' };
      }
    }
  } catch {
    // fallback to next source
  }

  // 2. Yahoo 新版圖表 API 備援
  try {
    const payload = await fetchJsonWithRetry(urls[1], 2, 12000, {
      Referer: '
