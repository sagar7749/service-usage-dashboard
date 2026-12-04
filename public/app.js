'use strict';

const filtersForm = document.querySelector('#filters');
const serviceSelect = document.querySelector('#service');
const fromInput = document.querySelector('#from');
const toInput = document.querySelector('#to');
const queryInput = document.querySelector('#q');
const errorBanner = document.querySelector('#error-banner');
let servicesReady = false;
const { buildQueryString, percent, money, latency } = window.DashboardCommon;
const initialParams = new URLSearchParams(window.location.search);
let initialService = initialParams.get('service') || '';
fromInput.value = initialParams.get('from') || '';
toInput.value = initialParams.get('to') || '';
queryInput.value = initialParams.get('q') || '';

function formatDate(date) {
  if (!date) return '—';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));
}

function formatRange(from, to) {
  return from && to ? `${formatDate(from)} – ${formatDate(to)}` : 'No observed dates';
}

function safeText(node, value) { node.textContent = value; }

function currentFilters() {
  return { service: serviceSelect.value || initialService, from: fromInput.value, to: toInput.value, q: queryInput.value };
}

function syncLocation() {
  const qs = buildQueryString(currentFilters());
  window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
  document.querySelector('#daily-link').href = `/daily${qs ? `?${qs}` : ''}`;
}

function signedNumber(value, digits = 2) {
  if (value > 0) return `+${value.toFixed(digits)}`;
  if (value < 0) return `−${Math.abs(value).toFixed(digits)}`;
  return value.toFixed(digits);
}

function headlineNotes(summary) {
  const headlines = summary.headlines;
  if (!summary.comparisonPossible) {
    return {
      attention: 'A comparison needs at least 14 days.',
      errors: 'A week-over-week change needs at least 14 days.',
      spend: 'A week-over-week change needs at least 14 days.'
    };
  }
  const errorChange = headlines.weightedErrorRateChange == null
    ? 'No data'
    : `${signedNumber(headlines.weightedErrorRateChange * 100)} percentage points`;
  const spendChange = headlines.averageDailySpendChange == null
    ? 'No data'
    : `${headlines.averageDailySpendChange > 0 ? '+' : headlines.averageDailySpendChange < 0 ? '−' : ''}${money(Math.abs(headlines.averageDailySpendChange))}/day`;
  return {
    attention: headlines.servicesNeedingAttention.length
      ? headlines.servicesNeedingAttention.join(', ')
      : 'No services meet the worsening thresholds.',
    errors: `Previous ${percent(headlines.weightedErrorRatePrevious)} → latest ${percent(headlines.weightedErrorRate)} (${errorChange}).`,
    spend: `Previous ${money(headlines.averageDailySpendPrevious)} → latest ${money(headlines.averageDailySpend)} (${spendChange}).`
  };
}

function appendAlert(container, item, filters) {
  const article = document.createElement('article');
  article.className = 'alert-item';
  const heading = document.createElement('h3');
  heading.textContent = item.service;
  const detail = document.createElement('p');
  const reasons = [];
  if (item.reasons.includes('error-rate')) {
    const delta = (item.errorRateCurrent - item.errorRatePrevious) * 100;
    const ratio = item.errorRatePrevious > 0 ? item.errorRateCurrent / item.errorRatePrevious : null;
    reasons.push(`Error rate ${percent(item.errorRatePrevious)} → ${percent(item.errorRateCurrent)}${ratio ? ` (${ratio.toFixed(1)}×, +${delta.toFixed(2)} percentage points)` : ` (+${delta.toFixed(2)} percentage points)`}.`);
  }
  if (item.reasons.includes('p95-latency')) {
    const delta = item.medianP95Current - item.medianP95Previous;
    const ratio = item.medianP95Previous > 0 ? item.medianP95Current / item.medianP95Previous : null;
    reasons.push(`Median p95 ${latency(item.medianP95Previous)} → ${latency(item.medianP95Current)}${ratio ? ` (${ratio.toFixed(1)}×, +${Math.round(delta)} ms)` : ` (+${Math.round(delta)} ms)`}.`);
  }
  detail.textContent = reasons.join(' ');
  const dailyLink = document.createElement('a');
  dailyLink.className = 'text-link alert-daily-link';
  dailyLink.textContent = 'Daily rows →';
  const qs = buildQueryString({ ...filters, service: item.service });
  dailyLink.href = `/daily${qs ? `?${qs}` : ''}`;
  article.append(heading, detail, dailyLink);
  container.append(article);
}

function renderSummary(summary, filters) {
  const notes = headlineNotes(summary);
  safeText(document.querySelector('#range-label'), `Showing ${formatRange(summary.range.from, summary.range.to)}`);
  safeText(document.querySelector('#metric-attention'), summary.comparisonPossible && summary.services.length ? String(summary.headlines.servicesNeedingAttention.length) : '—');
  safeText(document.querySelector('#attention-names'), summary.services.length ? notes.attention : 'No matching service data.');
  safeText(document.querySelector('#metric-errors'), percent(summary.headlines.weightedErrorRate));
  safeText(document.querySelector('#metric-spend'), money(summary.headlines.averageDailySpend));
  safeText(document.querySelector('#error-period'), notes.errors);
  safeText(document.querySelector('#spend-period'), notes.spend);

  const panel = document.querySelector('#attention-content');
  panel.replaceChildren();
  if (!summary.comparisonPossible) {
    panel.innerHTML = '<p class="muted">A comparison needs at least 14 selected days. Current-period metrics still use observed data.</p>';
    safeText(document.querySelector('#comparison-label'), 'Comparison unavailable');
  } else {
    safeText(document.querySelector('#comparison-label'), `${formatRange(summary.comparison.from, summary.comparison.to)} → ${formatRange(summary.comparison.currentFrom, summary.comparison.currentTo)}`);
    if (!summary.services.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'No services match these filters.';
      panel.append(empty);
    } else if (summary.attention.length) {
      const list = document.createElement('div');
      list.className = 'alert-list';
      summary.attention.forEach((item) => appendAlert(list, item, filters));
      panel.append(list);
    } else {
      const clear = document.createElement('p');
      clear.className = 'clear-state';
      clear.textContent = 'No services meet the worsening thresholds in this comparison.';
      panel.append(clear);
    }
  }

  const rows = document.querySelector('#service-rows');
  rows.replaceChildren();
  safeText(document.querySelector('#previous-error-head'), summary.comparison ? formatRange(summary.comparison.from, summary.comparison.to) : 'Prior week');
  safeText(document.querySelector('#previous-p95-head'), summary.comparison ? formatRange(summary.comparison.from, summary.comparison.to) : 'Prior week');
  safeText(document.querySelector('#previous-spend-head'), summary.comparison ? formatRange(summary.comparison.from, summary.comparison.to) : 'Prior week');
  safeText(document.querySelector('#current-error-head'), summary.currentPeriod ? formatRange(summary.currentPeriod.from, summary.currentPeriod.to) : 'Latest week');
  safeText(document.querySelector('#current-p95-head'), summary.currentPeriod ? formatRange(summary.currentPeriod.from, summary.currentPeriod.to) : 'Latest week');
  safeText(document.querySelector('#current-spend-head'), summary.currentPeriod ? formatRange(summary.currentPeriod.from, summary.currentPeriod.to) : 'Latest week');
  if (!summary.services.length) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td colspan="7" class="empty-cell">No services match these filters.</td>';
    rows.append(tr);
    return;
  }
  for (const item of summary.services) {
    const tr = document.createElement('tr');
    if (item.flagged) tr.className = 'flagged';
    const name = document.createElement('td');
    const wrapper = document.createElement('span');
    wrapper.className = 'service-name';
    const serviceName = document.createElement('span');
    serviceName.textContent = item.service;
    wrapper.append(serviceName);
    if (item.flagged) {
      const flag = document.createElement('span');
      flag.className = 'flag-pill';
      flag.textContent = 'Flagged';
      wrapper.append(flag);
    }
    name.append(wrapper);
    const values = [
      percent(item.previous?.errorRate), percent(item.current?.errorRate),
      latency(item.previous?.medianP95), latency(item.current?.medianP95),
      money(item.previous?.averageDailySpend), money(item.current?.averageDailySpend)
    ];
    tr.append(name);
    for (const value of values) {
      const td = document.createElement('td');
      td.textContent = value;
      tr.append(td);
    }
    rows.append(tr);
  }
}

function renderIssues(issues) {
  const list = document.querySelector('#data-notes');
  list.replaceChildren();
  if (!issues.length) {
    const li = document.createElement('li');
    li.textContent = 'No data quality issues were detected.';
    list.append(li);
    return;
  }
  for (const issue of issues) {
    const li = document.createElement('li');
    li.textContent = issue.message;
    list.append(li);
  }
}

async function loadDashboard() {
  errorBanner.hidden = true;
  const results = document.querySelector('#dashboard-results');
  results.classList.add('is-stale');
  results.setAttribute('aria-busy', 'true');
  try {
    syncLocation();
    if (!servicesReady) {
      const serviceResponse = await fetch('/api/services');
      const serviceData = await serviceResponse.json();
      if (!serviceResponse.ok) throw new Error(serviceData.error || 'Could not load services.');
      const selected = serviceSelect.value || initialService;
      serviceSelect.replaceChildren(new Option('All services', ''));
      for (const service of serviceData.services) serviceSelect.add(new Option(service, service));
      if (selected && !serviceData.services.includes(selected)) serviceSelect.add(new Option(selected, selected));
      serviceSelect.value = selected;
      initialService = '';
      servicesReady = true;
    }
    const filters = currentFilters();
    const qs = buildQueryString(filters);
    syncLocation();
    const [summaryResponse, issuesResponse] = await Promise.all([
      fetch(`/api/summary${qs ? `?${qs}` : ''}`), fetch('/api/issues')
    ]);
    const [summary, issues] = await Promise.all([summaryResponse.json(), issuesResponse.json()]);
    if (!summaryResponse.ok) throw new Error(summary.error || 'Could not load summary.');
    if (!issuesResponse.ok) throw new Error(issues.error || 'Could not load data notes.');
    renderSummary(summary, filters);
    renderIssues(issues.issues);
    results.classList.remove('is-stale');
    results.setAttribute('aria-busy', 'false');
  } catch (error) {
    errorBanner.textContent = error.message;
    errorBanner.hidden = false;
  }
}

filtersForm.addEventListener('submit', (event) => {
  event.preventDefault();
  loadDashboard();
});
document.querySelector('#reset-filters').addEventListener('click', () => {
  filtersForm.reset();
  initialService = '';
  servicesReady = false;
  loadDashboard();
});
loadDashboard();
