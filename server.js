'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ERROR_RATE_MULTIPLIER = 1.5;
const ERROR_RATE_INCREASE_PP = 0.2;
const P95_MEDIAN_MULTIPLIER = 1.5;
const P95_MEDIAN_INCREASE_MS = 50;

const ROOT = __dirname;
const DATA_PATH = path.join(ROOT, 'data', 'service-usage.json');
const PUBLIC_PATH = path.join(ROOT, 'public');
const rawRows = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
const knownServices = [...new Set(rawRows.map((row) => String(row.service).trim().toLowerCase()))].sort();

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function cleanData(input) {
  const issues = [];
  const serviceNames = [...new Set(input.map((row) => String(row.service).trim().toLowerCase()))].sort();
  const ordered = [...input];
  const outOfOrderRows = ordered.flatMap((row, index) => (
    index > 0 && row.date < ordered[index - 1].date ? [{ row, previous: ordered[index - 1] }] : []
  ));

  const exactSeen = new Set();
  const uniqueRows = [];
  const exactDuplicateRows = [];
  for (const original of ordered) {
    const signature = JSON.stringify(original);
    if (exactSeen.has(signature)) {
      exactDuplicateRows.push(original);
      continue;
    }
    exactSeen.add(signature);
    uniqueRows.push({ ...original, sourceService: String(original.service).trim(), sourceCost: original.cost_usd, service: String(original.service).trim().toLowerCase() });
  }
  if (exactDuplicateRows.length) {
    issues.push({
      type: 'duplicate',
      message: `Removed exact duplicate row(s): ${exactDuplicateRows.map((row) => `${row.service} on ${row.date} (requests ${Number(row.requests).toLocaleString('en-US')}, p95 ${row.p95_ms == null ? 'missing' : `${row.p95_ms} ms`})`).join('; ')}. Repeated copies are not counted twice.`
    });
  }

  const byDate = new Map();
  for (const row of uniqueRows) {
    if (!byDate.has(row.date)) byDate.set(row.date, []);
    byDate.get(row.date).push(row);
  }

  const canonical = [];
  const inferredLabels = [];
  const droppedCollisions = [];
  const normalizedLabels = [];
  const invalidCostRows = uniqueRows
    .filter((row) => !Number.isFinite(row.sourceCost) || row.sourceCost < 0)
    .map((row) => ({ service: row.sourceService, date: row.date, amount: row.sourceCost }));
  const allDates = [...new Set(uniqueRows.map((row) => row.date))].sort();

  for (const date of allDates) {
    const dayRows = byDate.get(date);
    const occupied = new Set(dayRows.map((row) => row.service));
    const candidates = dayRows.filter((row) => row.sourceService !== row.service
      && dayRows.filter((other) => other.service === row.service).length > 1);
    const candidateSet = new Set(candidates);
    const missing = serviceNames.filter((service) => !occupied.has(service));

    for (const row of dayRows) {
      if (!candidateSet.has(row)) {
        const { sourceService, sourceCost, ...cleanRow } = row;
        canonical.push({ ...cleanRow, cost_usd: Number.isFinite(cleanRow.cost_usd) && cleanRow.cost_usd >= 0 ? cleanRow.cost_usd : null });
        if (sourceService !== row.service) normalizedLabels.push({ sourceService, service: row.service, date: row.date, requests: row.requests });
        continue;
      }

      const possible = missing.length === 1 ? missing[0] : null;
      const historicalRequests = uniqueRows
        .filter((other) => other.service === possible && other.date !== date)
        .map((other) => other.requests);
      const typicalRequests = median(historicalRequests);
      const withinRange = possible && typicalRequests !== null && typicalRequests > 0
        && Math.abs(row.requests - typicalRequests) / typicalRequests <= 0.25;

      if (withinRange) {
        const { sourceService, sourceCost, ...cleanRow } = row;
        const corrected = { ...cleanRow, service: possible, cost_usd: Number.isFinite(cleanRow.cost_usd) && cleanRow.cost_usd >= 0 ? cleanRow.cost_usd : null };
        canonical.push(corrected);
        inferredLabels.push({ date, from: row.sourceService, to: possible, requests: row.requests, median: typicalRequests });
        missing.splice(0, 1);
      } else {
        droppedCollisions.push({ date, service: row.service, sourceService: row.sourceService, requests: row.requests, missing: [...missing], median: typicalRequests });
      }
    }
  }

  if (inferredLabels.length) {
    issues.push({
      type: 'inferred-label',
      message: inferredLabels.map((item) => {
        const delta = Math.abs(item.requests - item.median) / item.median * 100;
        return `On ${item.date}, relabeled ${item.from} to ${item.to}: ${item.requests.toLocaleString('en-US')} requests match the only missing service and are ${delta.toFixed(1)}% from its ${item.median.toLocaleString('en-US')} request median (within 25%).`;
      }).join(' ')
    });
  }
  if (droppedCollisions.length) {
    issues.push({
      type: 'ambiguous-label',
      message: droppedCollisions.map((item) => {
        if (item.missing.length !== 1) {
          return `Left out ${item.sourceService} on ${item.date} (${item.requests.toLocaleString('en-US')} requests): ${item.missing.length} services were missing (${item.missing.join(', ')}), so the target was ambiguous.`;
        }
        if (item.median === null || item.median <= 0) {
          return `Left out ${item.sourceService} on ${item.date} (${item.requests.toLocaleString('en-US')} requests): ${item.missing[0]} was the only missing service, but no usable request median was available to verify the 25% rule.`;
        }
        const delta = Math.abs(item.requests - item.median) / item.median * 100;
        return `Left out ${item.sourceService} on ${item.date} (${item.requests.toLocaleString('en-US')} requests): ${item.missing[0]} was the only missing service, but this is ${delta.toFixed(1)}% from its ${item.median.toLocaleString('en-US')} request median (outside the 25% rule).`;
      }).join(' ')
    });
  }

  if (normalizedLabels.length) {
    issues.push({
      type: 'service-casing',
      message: `Normalized service-name casing on ${normalizedLabels.map((row) => `${row.sourceService} on ${row.date} (requests ${Number(row.requests).toLocaleString('en-US')}) to ${row.service}`).join('; ')}.`
    });
  }

  const missingLatencyRows = canonical.filter((row) => row.p95_ms == null);
  if (missingLatencyRows.length) {
    issues.push({
      type: 'missing-latency',
      message: `Missing p95 latency on ${missingLatencyRows.map((row) => `${row.service} on ${row.date} (p95 missing; requests ${Number(row.requests).toLocaleString('en-US')})`).join('; ')}. Kept the other values and omitted only p95 from latency statistics.`
    });
  }

  if (invalidCostRows.length) {
    issues.push({
      type: 'invalid-cost',
      message: `Unknown cost on ${invalidCostRows.map((row) => `${row.service} on ${row.date} (cost ${Number.isFinite(row.amount) ? `${row.amount < 0 ? '−' : ''}$${Math.abs(row.amount).toFixed(2)}` : 'missing'})`).join('; ')}. Excluded those costs from spend totals and averages; kept the other metrics.`
    });
  }

  const cleanedDates = [...new Set(canonical.map((row) => row.date).filter(isValidDate))].sort();
  const missingServiceDays = [];
  for (const date of cleanedDates) {
    const present = new Set(canonical.filter((row) => row.date === date).map((row) => row.service));
    for (const service of serviceNames) {
      if (!present.has(service)) missingServiceDays.push({ date, service });
    }
  }
  if (missingServiceDays.length) {
    issues.push({
      type: 'missing-service-day',
      message: `No data for ${missingServiceDays.map((item) => `${item.service} on ${item.date}`).join('; ')}. Left those service-days missing; did not fill them with zero.`
    });
  }

  if (outOfOrderRows.length) {
    issues.push({
      type: 'ordering',
      message: `Out-of-order row(s): ${outOfOrderRows.map(({ row, previous }) => `${row.service} on ${row.date} (requests ${Number(row.requests).toLocaleString('en-US')}) followed ${previous.service} on ${previous.date}`).join('; ')}. Sorted cleaned rows by date and service before calculating trends.`
    });
  }

  canonical.sort((a, b) => a.date.localeCompare(b.date) || a.service.localeCompare(b.service));
  const invalidRows = canonical.filter((row) => !isValidDate(row.date));
  if (invalidRows.length) {
    issues.push({
      type: 'invalid-date-data',
      message: `Invalid date on ${invalidRows.map((row) => `${row.service} (${row.date}; requests ${Number(row.requests).toLocaleString('en-US')})`).join('; ')}. Excluded these rows from date-based summaries.`
    });
  }
  return { rows: canonical, issues };
}

const cleaned = cleanData(rawRows);
const DATA = cleaned.rows;
const ISSUES = cleaned.issues;
const VALID_DATES = DATA.map((row) => row.date).filter(isValidDate).sort();
const MIN_DATE = VALID_DATES[0];
const MAX_DATE = VALID_DATES[VALID_DATES.length - 1];

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function parseFilters(rawUrl) {
  if (typeof rawUrl !== 'string') throw badRequest('Malformed URL.');
  try {
    decodeURIComponent(rawUrl);
  } catch {
    throw badRequest('Malformed URL encoding.');
  }
  let url;
  try {
    url = new URL(rawUrl, 'http://localhost');
  } catch {
    throw badRequest('Malformed URL.');
  }
  const params = url.searchParams;
  const service = params.get('service')?.trim().toLowerCase() || '';
  const from = params.get('from')?.trim() || '';
  const to = params.get('to')?.trim() || '';
  const q = params.get('q')?.trim() || '';
  if (service && !knownServices.includes(service)) throw badRequest(`Unknown service: ${service}.`);
  if (from && !isValidDate(from)) throw badRequest(`Invalid from date: ${from}. Use YYYY-MM-DD.`);
  if (to && !isValidDate(to)) throw badRequest(`Invalid to date: ${to}. Use YYYY-MM-DD.`);
  if (from && to && from > to) throw badRequest('The from date must be on or before the to date.');
  return { service, from, to, q };
}

function filterRows(filters = {}) {
  const service = (filters.service || '').toLowerCase();
  const q = (filters.q || '').toLowerCase();
  return DATA.filter((row) => {
    if (service && row.service !== service) return false;
    if (filters.from && row.date < filters.from) return false;
    if (filters.to && row.date > filters.to) return false;
    if (q && !`${row.service} ${row.region}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function dateWindow(filters = {}) {
  const start = filters.from && filters.from > MIN_DATE ? filters.from : MIN_DATE;
  const end = filters.to && filters.to < MAX_DATE ? filters.to : MAX_DATE;
  if (!start || !end || start > end) return { start: null, end: null, days: 0 };
  const days = Math.floor((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000) + 1;
  return { start, end, days };
}

function shiftDate(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

function inPeriod(row, start, end) {
  return row.date >= start && row.date <= end;
}

function periodStats(rows, start, end) {
  const inRange = rows.filter((row) => inPeriod(row, start, end));
  const requests = inRange.reduce((sum, row) => sum + row.requests, 0);
  const errors = inRange.reduce((sum, row) => sum + row.errors, 0);
  const byService = new Map();
  for (const row of inRange) {
    if (!byService.has(row.service)) byService.set(row.service, []);
    byService.get(row.service).push(row);
  }
  const serviceStats = new Map();
  for (const [service, serviceRows] of byService) {
    const validLatency = serviceRows.map((row) => row.p95_ms).filter(Number.isFinite);
    const validCosts = serviceRows.filter((row) => Number.isFinite(row.cost_usd) && row.cost_usd >= 0);
    const costPerDay = new Map(validCosts.map((row) => [row.date, row.cost_usd]));
    const totalCost = [...costPerDay.values()].reduce((sum, cost) => sum + cost, 0);
    serviceStats.set(service, {
      requests: serviceRows.reduce((sum, row) => sum + row.requests, 0),
      errors: serviceRows.reduce((sum, row) => sum + row.errors, 0),
      errorRate: serviceRows.reduce((sum, row) => sum + row.requests, 0)
        ? serviceRows.reduce((sum, row) => sum + row.errors, 0) / serviceRows.reduce((sum, row) => sum + row.requests, 0)
        : null,
      medianP95: median(validLatency),
      spend: totalCost,
      averageDailySpend: costPerDay.size ? totalCost / costPerDay.size : null,
      daysWithData: serviceRows.length,
      daysWithLatency: validLatency.length,
      daysWithCost: costPerDay.size
    });
  }
  return {
    start,
    end,
    requests,
    errors,
    errorRate: requests ? errors / requests : null,
    serviceStats
  };
}

function worseningReasons(current, previous) {
  if (!current || !previous) return [];
  const errorWorse = current.errorRate !== null && previous.errorRate !== null
    && current.errorRate >= previous.errorRate * ERROR_RATE_MULTIPLIER
    && (current.errorRate - previous.errorRate) * 100 >= ERROR_RATE_INCREASE_PP;
  const latencyWorse = current.medianP95 !== null && previous.medianP95 !== null
    && current.medianP95 >= previous.medianP95 * P95_MEDIAN_MULTIPLIER
    && current.medianP95 - previous.medianP95 >= P95_MEDIAN_INCREASE_MS;
  return [errorWorse ? 'error-rate' : null, latencyWorse ? 'p95-latency' : null].filter(Boolean);
}

function makeSummary(filters = {}) {
  const baseRows = filterRows(filters);
  const window = dateWindow(filters);
  const canCompare = window.days >= 14;
  const currentStart = window.days ? shiftDate(window.end, -Math.min(6, window.days - 1)) : null;
  const previousEnd = canCompare ? shiftDate(currentStart, -1) : null;
  const previousStart = canCompare ? shiftDate(previousEnd, -6) : null;
  const current = window.days ? periodStats(baseRows, currentStart, window.end) : null;
  const previous = canCompare ? periodStats(baseRows, previousStart, previousEnd) : null;
  const presentServices = [...new Set(baseRows.map((row) => row.service))];
  const comparison = presentServices.map((service) => {
    const now = current?.serviceStats.get(service) || null;
    const before = previous?.serviceStats.get(service) || null;
    const reasons = worseningReasons(now, before);
    return {
      service,
      flagged: reasons.length > 0,
      current: now,
      previous: before,
      reasons
    };
  }).sort((a, b) => Number(b.flagged) - Number(a.flagged) || a.service.localeCompare(b.service));
  const attention = comparison.filter((item) => item.flagged).map((item) => ({
    service: item.service,
    reasons: item.reasons,
    errorRatePrevious: item.previous.errorRate,
    errorRateCurrent: item.current.errorRate,
    medianP95Previous: item.previous.medianP95,
    medianP95Current: item.current.medianP95
  }));
  const currentSpendValues = current
    ? [...current.serviceStats.values()].map((stats) => stats.averageDailySpend).filter(Number.isFinite)
    : [];
  const previousSpendValues = previous
    ? [...previous.serviceStats.values()].map((stats) => stats.averageDailySpend).filter(Number.isFinite)
    : [];
  const averageDailySpend = currentSpendValues.length ? currentSpendValues.reduce((sum, spend) => sum + spend, 0) : null;
  const previousAverageDailySpend = previousSpendValues.length ? previousSpendValues.reduce((sum, spend) => sum + spend, 0) : null;
  return {
    range: { from: window.start, to: window.end, days: window.days },
    comparison: canCompare ? { from: previousStart, to: previousEnd, currentFrom: currentStart, currentTo: window.end } : null,
    currentPeriod: current ? { from: currentStart, to: window.end } : null,
    comparisonPossible: canCompare,
    headlines: {
      servicesNeedingAttention: attention.map((item) => item.service),
      weightedErrorRate: current?.errorRate ?? null,
      weightedErrorRatePrevious: previous?.errorRate ?? null,
      weightedErrorRateChange: current?.errorRate != null && previous?.errorRate != null ? current.errorRate - previous.errorRate : null,
      averageDailySpend,
      averageDailySpendPrevious: previousAverageDailySpend,
      averageDailySpendChange: averageDailySpend != null && previousAverageDailySpend != null ? averageDailySpend - previousAverageDailySpend : null
    },
    attention,
    services: comparison
  };
}

function jsonResponse(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function createServer() {
  return http.createServer((req, res) => {
    let url;
    try {
      if (req.method !== 'GET') {
        jsonResponse(res, 405, { error: 'Only GET requests are supported.' });
        return;
      }
      url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        const filters = parseFilters(req.url);
        if (url.pathname === '/api/usage') {
          const rows = filterRows(filters).filter((row) => isValidDate(row.date));
          jsonResponse(res, 200, { rows, count: rows.length });
          return;
        }
        if (url.pathname === '/api/services') {
          const available = new Set(filterRows({ ...filters, service: '' }).map((row) => row.service));
          jsonResponse(res, 200, { services: knownServices.filter((service) => available.has(service)) });
          return;
        }
        if (url.pathname === '/api/summary') {
          jsonResponse(res, 200, makeSummary(filters));
          return;
        }
        if (url.pathname === '/api/issues') {
          jsonResponse(res, 200, { issues: ISSUES });
          return;
        }
        jsonResponse(res, 404, { error: 'API endpoint not found.' });
        return;
      }

      if (url.pathname === '/' || url.pathname === '/index.html') {
        const body = fs.readFileSync(path.join(PUBLIC_PATH, 'index.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        res.end(body);
        return;
      }
      if (url.pathname === '/daily' || url.pathname === '/daily.html') {
        const body = fs.readFileSync(path.join(PUBLIC_PATH, 'daily.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        res.end(body);
        return;
      }
      if (['/app.js', '/common.js', '/daily.js', '/style.css'].includes(url.pathname)) {
        const asset = path.join(PUBLIC_PATH, path.basename(url.pathname));
        const body = fs.readFileSync(asset);
        const type = url.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8';
        res.writeHead(200, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' });
        res.end(body);
        return;
      }
      jsonResponse(res, 404, { error: 'Page not found.' });
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      jsonResponse(res, error.statusCode || 500, { error: error.statusCode ? error.message : 'Request could not be completed.' });
    }
  });
}

if (require.main === module) {
  const portValue = process.env.PORT || '3000';
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid PORT value "${portValue}". Use a port from 1 to 65535.`);
    process.exitCode = 1;
  } else {
    const server = createServer();
    server.on('error', (error) => {
      if (error.code === 'EADDRINUSE') {
        console.error(`Port ${port} is already in use. Set PORT to a different port and try again.`);
        process.exitCode = 1;
        return;
      }
      console.error(`Could not start the server: ${error.message}`);
      process.exitCode = 1;
    });
    server.listen(port, () => {
      const address = server.address();
      console.log(`Service usage dashboard running at http://localhost:${address.port}`);
    });
  }
}

module.exports = {
  ERROR_RATE_MULTIPLIER,
  ERROR_RATE_INCREASE_PP,
  P95_MEDIAN_MULTIPLIER,
  P95_MEDIAN_INCREASE_MS,
  cleanData,
  createServer,
  filterRows,
  worseningReasons,
  knownServices,
  makeSummary,
  median,
  parseFilters,
  periodStats,
  rawRows,
  DATA,
  ISSUES
};
