'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const test = require('node:test');
const {
  cleanData,
  createServer,
  DATA,
  filterRows,
  ISSUES,
  makeSummary,
  median,
  parseFilters
} = require('../server');

function row(date, service, requests, extra = {}) {
  return {
    date,
    service,
    region: 'test-region',
    requests,
    errors: 1,
    p95_ms: 50,
    cost_usd: 4,
    ...extra
  };
}

function httpRequest(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: requestPath }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (part) => { body += part; });
      res.on('end', () => resolve({ status: res.statusCode, contentType: res.headers['content-type'], body }));
    });
    req.on('error', reject);
  });
}

async function httpJson(port, requestPath) {
  const response = await httpRequest(port, requestPath);
  return { ...response, body: JSON.parse(response.body) };
}

test('drops only exact duplicate rows, sorts dates, and retains non-latency metrics when p95 is missing', () => {
  const original = row('2026-01-02', 'alpha', 20, { p95_ms: null });
  const result = cleanData([
    row('2026-01-03', 'alpha', 30),
    original,
    { ...original }
  ]);
  assert.equal(result.rows.length, 2);
  assert.deepEqual(result.rows.map((item) => item.date), ['2026-01-02', '2026-01-03']);
  assert.equal(result.rows[0].p95_ms, null);
  assert.equal(result.rows[0].requests, 20);
  assert.equal(result.rows[0].cost_usd, 4);
  assert.ok(result.issues.some((issue) => issue.type === 'duplicate'));
  assert.ok(result.issues.some((issue) => issue.type === 'missing-latency'));
  assert.ok(result.issues.some((issue) => issue.type === 'ordering'));
});

test('normalizes case when a service has no same-day collision', () => {
  const result = cleanData([row('2026-01-01', 'Alpha', 100)]);
  assert.equal(result.rows[0].service, 'alpha');
  assert.ok(result.issues.some((issue) => issue.type === 'service-casing'));
});

test('relabels a case-variant collision to the sole missing service when requests fit its median', () => {
  const data = [
    row('2026-01-01', 'gateway', 100), row('2026-01-01', 'payments', 50),
    row('2026-01-02', 'gateway', 100), row('2026-01-02', 'payments', 50),
    row('2026-01-03', 'gateway', 100), row('2026-01-03', 'payments', 50),
    row('2026-01-04', 'payments', 50), row('2026-01-04', 'PAYMENTS', 120)
  ];
  const result = cleanData(data);
  const repaired = result.rows.find((item) => item.date === '2026-01-04' && item.service === 'gateway');
  assert.equal(repaired.requests, 120);
  assert.ok(result.issues.some((issue) => issue.type === 'inferred-label' && issue.message.includes('within 25%')));
});

test('leaves an unqualified collision out and records the resulting missing service-day', () => {
  const data = [
    row('2026-01-01', 'gateway', 100), row('2026-01-01', 'payments', 50),
    row('2026-01-02', 'gateway', 100), row('2026-01-02', 'payments', 50),
    row('2026-01-03', 'gateway', 100), row('2026-01-03', 'payments', 50),
    row('2026-01-04', 'payments', 50), row('2026-01-04', 'PAYMENTS', 140)
  ];
  const result = cleanData(data);
  assert.equal(result.rows.filter((item) => item.date === '2026-01-04').length, 1);
  assert.ok(result.issues.some((issue) => issue.type === 'ambiguous-label'));
  assert.ok(result.issues.some((issue) => issue.type === 'missing-service-day'));
  assert.equal(result.rows.some((item) => item.service === 'gateway' && item.date === '2026-01-04'), false);
});

test('treats negative cost as unknown and keeps other row metrics', () => {
  const result = cleanData([row('2026-01-01', 'alpha', 100, { cost_usd: -2 })]);
  assert.equal(result.rows[0].cost_usd, null);
  assert.equal(result.rows[0].requests, 100);
  assert.ok(result.issues.some((issue) => issue.type === 'invalid-cost'));
});

test('flags only search on the supplied service data', () => {
  const summary = makeSummary();
  assert.deepEqual(summary.headlines.servicesNeedingAttention, ['search']);
  assert.equal(summary.comparisonPossible, true);
  assert.ok(summary.attention[0].reasons.includes('error-rate'));
});

test('the October 19 inferred row is web-gateway with its original request count', () => {
  const repaired = DATA.find((item) => item.date === '2026-10-19' && item.service === 'web-gateway');
  assert.equal(repaired?.requests, 588035);
});

test('search limits comparison rows to matching services and regions, not dates', () => {
  const summary = makeSummary({ q: 'search' });
  assert.deepEqual(summary.services.map((item) => item.service), ['search']);
  assert.equal(filterRows({ q: '10-2' }).length, 0);
});

test('a search with no matching rows returns null spend, not zero', () => {
  const summary = makeSummary({ q: 'there-is-no-service-or-region-like-this' });
  assert.deepEqual(summary.services, []);
  assert.equal(summary.headlines.averageDailySpend, null);
});

test('computes latest-week headline numbers from the cleaned data', () => {
  const summary = makeSummary();
  assert.equal(summary.comparison.currentFrom, '2026-10-24');
  assert.equal(summary.comparison.currentTo, '2026-10-30');
  assert.ok(Math.abs(summary.headlines.weightedErrorRate - 0.0059933) < 0.0001);
  assert.ok(Math.abs(summary.headlines.averageDailySpend - 567.8157) < 0.1);
  assert.ok(Math.abs(summary.headlines.weightedErrorRatePrevious - 0.0033526) < 0.0001);
  assert.ok(Math.abs(summary.headlines.averageDailySpendPrevious - 560.5343) < 0.01);
  assert.equal(summary.headlines.servicesNeedingAttention.length, 1);
});

test('short selected windows report no comparison and retain current-period metrics', () => {
  const summary = makeSummary({ from: '2026-10-20', to: '2026-10-30' });
  assert.equal(summary.comparisonPossible, false);
  assert.equal(summary.comparison, null);
  assert.notEqual(summary.headlines.weightedErrorRate, null);
  assert.notEqual(summary.headlines.averageDailySpend, null);
  assert.deepEqual(summary.headlines.servicesNeedingAttention, []);
});

test('validates service, date, range order, and malformed URL input', () => {
  assert.throws(() => parseFilters('/api/usage?service=unknown'), /Unknown service/);
  assert.throws(() => parseFilters('/api/usage?from=2026-02-30'), /Invalid from date/);
  assert.throws(() => parseFilters('/api/usage?from=2026-10-12&to=2026-10-10'), /on or before/);
  assert.throws(() => parseFilters('/api/usage?from=%E0%A4%A'), /Malformed URL encoding/);
});

test('serves clear 400 JSON responses for invalid API inputs without closing the server', async (t) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  for (const [requestPath, message] of [
    ['/api/usage?service=not-real', /Unknown service/],
    ['/api/usage?from=2026-02-30', /Invalid from date/],
    ['/api/usage?from=2026-10-20&to=2026-10-01', /on or before/],
    ['/api/usage?from=%E0%A4%A', /Malformed URL/]
  ]) {
    const response = await httpJson(port, requestPath);
    assert.equal(response.status, 400);
    assert.match(response.body.error, message);
  }
  const healthy = await httpJson(port, '/api/usage');
  assert.equal(healthy.status, 200);
});

test('returns JSON on a static file read failure and keeps serving API requests', async (t) => {
  const originalReadFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).endsWith('index.html')) throw new Error('simulated missing page');
    return originalReadFileSync.call(fs, file, ...args);
  });

  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const page = await httpJson(port, '/');
  assert.equal(page.status, 500);
  assert.equal(page.body.error, 'Request could not be completed.');

  const services = await httpJson(port, '/api/services');
  assert.equal(services.status, 200);
  assert.ok(Array.isArray(services.body.services));
});

test('returns filtered cleaned daily usage rows with all expected fields', async (t) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const response = await httpJson(server.address().port, '/api/usage?service=search&from=2026-10-24&to=2026-10-30');
  assert.equal(response.status, 200);
  assert.equal(response.body.count, 7);
  assert.equal(response.body.rows.length, 7);
  for (const item of response.body.rows) {
    assert.equal(item.service, 'search');
    assert.ok(item.date >= '2026-10-24' && item.date <= '2026-10-30');
    for (const field of ['date', 'service', 'region', 'requests', 'errors', 'p95_ms', 'cost_usd']) {
      assert.ok(Object.hasOwn(item, field), `missing ${field}`);
    }
  }
});

test('serves the dedicated daily page and shared browser helpers with the right content types', async (t) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = server.address().port;
  const page = await httpRequest(port, '/daily');
  assert.equal(page.status, 200);
  assert.match(page.contentType, /^text\/html/);

  const common = await httpRequest(port, '/common.js');
  assert.equal(common.status, 200);
  assert.match(common.contentType, /^text\/javascript/);
});

test('serves dashboard pages despite invalid filter query strings', async (t) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = server.address().port;
  const dashboard = await httpRequest(port, '/?service=foo');
  assert.equal(dashboard.status, 200);
  assert.match(dashboard.contentType, /^text\/html/);

  const daily = await httpRequest(port, '/daily?from=2026-10-20&to=2026-10-10');
  assert.equal(daily.status, 200);
  assert.match(daily.contentType, /^text\/html/);
});

test('real data quality notes describe each detected source issue', () => {
  assert.ok(ISSUES.some((issue) => issue.type === 'duplicate'));
  assert.ok(ISSUES.some((issue) => issue.type === 'inferred-label'));
  assert.ok(ISSUES.some((issue) => issue.type === 'missing-latency'));
  assert.ok(ISSUES.some((issue) => issue.type === 'invalid-cost'));
  assert.ok(ISSUES.some((issue) => issue.type === 'ordering'));
  assert.match(ISSUES.find((issue) => issue.type === 'duplicate').message, /payments-api on 2026-10-12.*92,895/);
  assert.match(ISSUES.find((issue) => issue.type === 'missing-latency').message, /media-resize on 2026-10-05.*56,975/);
  assert.match(ISSUES.find((issue) => issue.type === 'invalid-cost').message, /search on 2026-10-09.*−\$130\.28/);
  assert.match(ISSUES.find((issue) => issue.type === 'ordering').message, /ledger on 2026-10-25.*43,261/);
  assert.equal(DATA.length, 240);
});

test('median handles odd, even, and empty inputs', () => {
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([10, 2, 8, 4]), 6);
  assert.equal(median([]), null);
});
