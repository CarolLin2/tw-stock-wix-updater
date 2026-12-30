import fs from 'node:fs/promises';
import path from 'node:path';

const TZ = 'Asia/Taipei';
const DATA_PATH = process.env.DATA_JSON_PATH || 'data/data.json';
const HOLIDAYS_OVERRIDE_PATH = process.env.HOLIDAYS_OVERRIDE_PATH || 'data/holidays-override.json';
const STATUS_OUT_PATH = process.env.STATUS_OUT_PATH || 'outputs/run-status.json';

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
  if (!cleaned || cleaned === '--' || cleaned === '---') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

async function fetchJsonWithRetry(url, retries = 4, timeoutMs = 20000) {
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
        },
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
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

async function fetchTwseFmtqikByDate(dateStr) {
  const ymd = dateStr.replace(/-/g, '').slice(0, 6) + '01';
  const url = `https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date=${ymd}&response=json`;
  try {
    const data = await fetchJsonWithRetry(url, 4, 20000);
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
        const amountRaw = parseNumber(String(row[2] || '').replace(/<[^>]+>/g, ''));
        const closeVal = parseNumber(String(row[4] || '').replace(/<[^>]+>/g, ''));
        const changeRawStr = String(row[5] || '').replace(/<[^>]+>/g, '').trim();
        let changeVal = parseNumber(changeRawStr.replace(/[▲△▼▽]/g, ''));
        if (
          changeVal !== null &&
          (changeRawStr.includes('-') || changeRawStr.includes('−') || changeRawStr.includes('▼'))
        ) {
          changeVal = -Math.abs(changeVal);
        }

        if (i > 0 && closeVal !== null) {
          const prevClose = parseNumber(String(data.data[i - 1][4] || '').replace(/<[^>]+>/g, ''));
          if (prevClose !== null) {
            changeVal = Number((closeVal - prevClose).toFixed(2));
          }
        }

        const turnoverYi = amountRaw !== null ? Number((amountRaw / 1e8).toFixed(2)) : null;
        return { indexClose: closeVal, indexChange: changeVal, turnoverYi };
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

async function fetchTwseOfficialIndexByDate(dateStr) {
  const fmt = await fetchTwseFmtqikByDate(dateStr);
  let indexClose = fmt?.indexClose ?? null;
  let indexChange = fmt?.indexChange ?? null;
  let turnoverYi = fmt?.turnoverYi ?? null;

  if (indexClose !== null && indexChange !== null && turnoverYi !== null) {
    return { indexClose, indexChange, turnoverYi };
  }

  const ymd = dateStr.replace(/-/g, '');
  for (const typeParam of ['MS', 'ALLBUT0999']) {
    if (indexClose !== null && turnoverYi !== null) break;
    const url = `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${ymd}&type=${typeParam}&response=json`;
    try {
      const data = await fetchJsonWithRetry(url, 3, 18000);
      if (!data || data.stat !== 'OK' || (data.date && String(data.date) !== ymd)) continue;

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
            const nums = cleanCells
              .slice(1)
              .map((c) => parseNumber(c))
              .filter((n) => n !== null && n > 1e8);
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
      if (indexChange === null && histIdx.indexChange !== null) {
        indexChange = histIdx.indexChange;
      }
    }
  }

  if (indexClose === null || turnoverYi === null) return null;
  return {
    indexClose,
    indexChange: indexChange ?? 0,
    turnoverYi,
  };
}

async function fetchTpexStockCloseByDate(ticker, dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const rocDate = `${String(y - 1911).padStart(3, '0')}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`;
  const isoCompact = dateStr.replace(/-/g, '');
  const url = `https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?date=${encodeURIComponent(rocDate)}&id=&response=json`;
  try {
    const data = await fetchJsonWithRetry(url, 4, 20000);
    const respDate = String(data?.date || '').replace(/[-/]/g, '');
    if (respDate && respDate !== isoCompact && respDate !== rocDate.replace(/\//g, '')) {
      return null;
    }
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
    const data = await fetchJsonWithRetry(url, 4, 20000);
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

async function fetchOfficialQuotesOnce(targetDateStr, requiredTickers) {
  const result = {
    date: targetDateStr,
    indexClose: null,
    indexChange: null,
    turnoverYi: null,
    stocks: {},
    errors: [],
  };

  const idx = await fetchTwseOfficialIndexByDate(targetDateStr);
  if (idx) {
    result.indexClose = idx.indexClose;
    result.indexChange = idx.indexChange;
    result.turnoverYi = idx.turnoverYi;
  } else {
    result.errors.push('indexClose', 'indexChange', 'turnoverYi');
  }

  const tpexTickers = new Set(['3211']);
  for (const ticker of requiredTickers) {
    let price = tpexTickers.has(ticker)
      ? await fetchTpexStockCloseByDate(ticker, targetDateStr)
      : await fetchTwseStockCloseByDate(ticker, targetDateStr);

    if (price === null) {
      price = tpexTickers.has(ticker)
        ? await fetchTwseStockCloseByDate(ticker, targetDateStr)
        : await fetchTpexStockCloseByDate(ticker, targetDateStr);
    }

    if (price === null) {
      result.errors.push(`ticker:${ticker}(官方收盤行情尚未公布或查無資料)`);
    } else {
      result.stocks[ticker] = price;
    }
  }

  return result;
}

async function fetchOfficialQuotes(targetDateStr, requiredTickers) {
  if (process.env.VERIFIED_QUOTES_JSON) {
    return JSON.parse(process.env.VERIFIED_QUOTES_JSON);
  }

  const maxRounds = 3;
  let lastResult = null;

  for (let round = 1; round <= maxRounds; round++) {
    lastResult = await fetchOfficialQuotesOnce(targetDateStr, requiredTickers);
    if (lastResult.errors.length === 0) return lastResult;

    if (round < maxRounds) {
      const waitSec = 20 * round;
      console.warn(
        `[WARN] ${targetDateStr} 第 ${round}/${maxRounds} 輪行情尚未齊全 (${lastResult.errors.join(', ')})，${waitSec} 秒後重試...`
      );
      await new Promise((r) => setTimeout(r, waitSec * 1000));
    }
  }

  return lastResult;
}

function normalizeHoldingsForDate(dateStr, holdings) {
  return (holdings || []).map((h) => {
    const copy = { ...h };
    const ticker = String(copy.ticker || '').trim();
    const endS = Number(copy.endingShares ?? 0);

    if (
      dateStr >= '2026-12-04' &&
      ticker === '3211' &&
      endS === 31000 &&
      (Number(copy.costTotal) === 8950314 || Number(copy.costTotal) === 8949263)
    ) {
      copy.costTotal = 8950314 - 1051;
      copy.costFormula = '8950314-1051';
      copy.averageCost = Number((copy.costTotal / endS).toFixed(5));
      if (copy.close !== null && copy.close !== undefined) {
        copy.estimatedProfit = Math.round((Number(copy.close) - copy.averageCost) * endS);
      }
    }
    return copy;
  });
}

function buildUpdatedHoldings(prevHoldings, prevDate, targetDateStr, stockPrices) {
  const isNewDay = prevDate !== targetDateStr;

  const updated = prevHoldings
    .filter((h) => {
      if (isNewDay && Number(h.endingShares ?? 0) <= 0) return false;
      return true;
    })
    .map((h) => {
      const ticker = String(h.ticker || '').trim();
      const endingShares = Number(h.endingShares ?? 0);
      if (endingShares <= 0) return { ...h };

      const nextClose = stockPrices[ticker];
      const costTotal = Number(h.costTotal ?? 0);
      const averageCost = Number((costTotal / endingShares).toFixed(5));
      const estimatedProfit = Math.round((nextClose - averageCost) * endingShares);

      const isNewMonth = prevDate && prevDate.slice(0, 7) !== targetDateStr.slice(0, 7);
      const cumulativePrevious = isNewMonth
        ? Number(h.totalValue ?? h.estimatedProfit ?? h.cumulativePrevious ?? 0)
        : Number(h.cumulativePrevious ?? 0);

      const monthValue = Math.round(estimatedProfit - cumulativePrevious);
      const totalValue = Math.round(monthValue + cumulativePrevious);

      return {
        ...h,
        openingShares: isNewDay ? endingShares : h.openingShares,
        stockDividendShares: isNewDay ? null : h.stockDividendShares,
        purchasedShares: isNewDay ? null : h.purchasedShares,
        soldShares: isNewDay ? null : h.soldShares,
        salePrice: isNewDay ? null : h.salePrice,
        feesTax: isNewDay ? null : h.feesTax,
        realizedProfit: isNewDay ? null : h.realizedProfit,
        averageCost,
        close: nextClose,
        estimatedProfit,
        monthValue,
        cumulativePrevious,
        totalValue,
      };
    });

  return normalizeHoldingsForDate(targetDateStr, updated);
}

function recomputeAllSheetsLedgerSummary(sortedSheetsAsc) {
  let prevDate = null;
  let prevRealized = null;
  let prevUnrealized = null;

  return sortedSheetsAsc.map((rawSheet) => {
    const holdings = normalizeHoldingsForDate(rawSheet.date, rawSheet.holdings || []);
    let daySaleProfit = 0;
    let dayEstProfit = 0;

    for (const h of holdings) {
      daySaleProfit += Number(h.realizedProfit || 0);
      if (Number(h.endingShares ?? 0) > 0) {
        dayEstProfit += Number(h.estimatedProfit || 0);
      }
    }

    let realizedPrev = 0;
    let realizedMonth = 0;
    let unrealizedPrev = 0;

    if (!prevDate) {
      if (rawSheet.ledgerSummary) {
        realizedPrev = Number(rawSheet.ledgerSummary.realized?.cumulativePrevious ?? 0);
        realizedMonth = Number(rawSheet.ledgerSummary.realized?.monthValue ?? daySaleProfit);
        unrealizedPrev = Number(rawSheet.ledgerSummary.unrealized?.cumulativePrevious ?? 0);
      } else {
        const rh = holdings.find((h) => h.investmentStatus === '已實現');
        const uh = holdings.find((h) => h.investmentStatus === '未實現');
        realizedPrev = rh ? Number(rh.cumulativePrevious ?? 0) : 0;
        realizedMonth = daySaleProfit || (rh ? Number(rh.monthValue ?? 0) : 0);
        unrealizedPrev = uh ? Number(uh.cumulativePrevious ?? 0) : 0;
      }
    } else {
      const isNewYear = rawSheet.date.slice(0, 4) !== prevDate.slice(0, 4);
      const isNewMonth = rawSheet.date.slice(0, 7) !== prevDate.slice(0, 7);

      if (isNewYear) {
        realizedPrev = 0;
        realizedMonth = daySaleProfit;
        unrealizedPrev = prevUnrealized.totalValue;
      } else if (isNewMonth) {
        realizedPrev = prevRealized.totalValue;
        realizedMonth = daySaleProfit;
        unrealizedPrev = prevUnrealized.totalValue;
      } else {
        realizedPrev = prevRealized.cumulativePrevious;
        realizedMonth = prevRealized.monthValue + daySaleProfit;
        unrealizedPrev = prevUnrealized.cumulativePrevious;
      }
    }

    const realizedTotal = realizedMonth + realizedPrev;
    const unrealizedMonth = dayEstProfit - unrealizedPrev;
    const unrealizedTotal = unrealizedMonth + unrealizedPrev;

    const ledgerSummary = {
      realized: {
        monthValue: realizedMonth,
        cumulativePrevious: realizedPrev,
        totalValue: realizedTotal,
      },
      unrealized: {
        monthValue: unrealizedMonth,
        cumulativePrevious: unrealizedPrev,
        totalValue: unrealizedTotal,
      },
    };

    const syncedHoldings = holdings.map((h) => {
      if (h.investmentStatus === '未實現' && Number(h.endingShares ?? 0) > 0) {
        return {
          ...h,
          monthValue: unrealizedMonth,
          cumulativePrevious: unrealizedPrev,
          totalValue: unrealizedTotal,
        };
      }
      return h;
    });

    prevDate = rawSheet.date;
    prevRealized = ledgerSummary.realized;
    prevUnrealized = ledgerSummary.unrealized;

    return {
      ...rawSheet,
      holdings: syncedHoldings,
      ledgerSummary,
    };
  });
}

async function writeStatus(statusObj) {
  await fs.mkdir(path.dirname(STATUS_OUT_PATH), { recursive: true });
  await fs.writeFile(STATUS_OUT_PATH, `${JSON.stringify(statusObj, null, 2)}\n`, 'utf8');
}

async function main() {
  const targetDateStr = getTargetDateStr();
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

  const sameDayExisting = sheets.find((s) => s && s.date === targetDateStr);
  const priorSheets = sheets
    .filter((s) => s && s.date < targetDateStr)
    .sort((a, b) => a.date.localeCompare(b.date));
  const refSnap =
    sameDayExisting || (priorSheets.length > 0 ? priorSheets[priorSheets.length - 1] : baseData);

  const activeHoldings = (refSnap.holdings || baseData.holdings || []).filter(
    (h) => Number(h.endingShares ?? 0) > 0
  );
  const requiredTickers = activeHoldings.map((h) => String(h.ticker).trim());

  let scraped;
  try {
    scraped = await fetchOfficialQuotes(targetDateStr, requiredTickers);
  } catch (err) {
    await writeStatus({
      ok: false,
      skipped: false,
      date: targetDateStr,
      reason: `官方行情核實異常: ${err.message}`,
    });
    console.error(`[FAIL] ${targetDateStr} 官方行情核實異常: ${err.message}`);
    process.exit(1);
  }

  if (scraped.errors.length > 0) {
    await writeStatus({
      ok: false,
      skipped: false,
      date: targetDateStr,
      missingFields: scraped.errors,
      reason: '部分官方收盤行情尚未公布或未能核實，網站保持不變。',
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
  sheets = recomputeAllSheetsLedgerSummary(sheets);

  const latestSnap = sheets[sheets.length - 1];
  const savedTargetSnap = sheets.find((s) => s.date === targetDateStr) || latestSnap;

  const nextData = {
    ...baseData,
    date: latestSnap.date,
    indexClose: latestSnap.indexClose,
    indexChange: latestSnap.indexChange,
    turnoverYi: latestSnap.turnoverYi,
    updatedAt: latestSnap.updatedAt || updatedAt,
    holdings: latestSnap.holdings,
    ledgerSummary: latestSnap.ledgerSummary,
    sheets,
  };

  await fs.writeFile(DATA_PATH, `${JSON.stringify(nextData, null, 2)}\n`, 'utf8');

  await writeStatus({
    ok: true,
    skipped: false,
    date: targetDateStr,
    mode: 'twse-tpex-official',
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
    ledgerSummary: savedTargetSnap.ledgerSummary,
  });

  console.log(
    `[OK] ${targetDateStr} 完成：加權=${scraped.indexClose} (${scraped.indexChange}), 成交值=${scraped.turnoverYi}億, 股價=${JSON.stringify(scraped.stocks)}`
  );
}

main();
