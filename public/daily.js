'use strict';

const form = document.querySelector('#daily-filters');
const serviceSelect = document.querySelector('#daily-service');
const fromInput = document.querySelector('#daily-from');
const toInput = document.querySelector('#daily-to');
const queryInput = document.querySelector('#daily-q');
const errorBanner = document.querySelector('#daily-error');
const panel = document.querySelector('#daily-panel');
const { buildQueryString, percent, latency, money } = window.DashboardCommon;
const initialParams = new URLSearchParams(window.location.search);
let initialService = initialParams.get('service') || '';
fromInput.value = initialParams.get('from') || '';
toInput.value = initialParams.get('to') || '';
queryInput.value = initialParams.get('q') || '';
if (initialService) {
  serviceSelect.add(new Option(initialService, initialService));
  serviceSelect.value = initialService;
}

function queryString() {
  return buildQueryString({ service: serviceSelect.value, from: fromInput.value, to: toInput.value, q: queryInput.value });
}

function formatDailyDate(date) {
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC'
  }).format(new Date(`${date}T00:00:00Z`));
}

function renderDailyRows(data) {
  const body = document.querySelector('#daily-rows');
  body.replaceChildren();
  const count = Number(data.count);
  document.querySelector('#daily-row-count').textContent = `${count.toLocaleString()} ${count === 1 ? 'row' : 'rows'}`;
  const rows = [...data.rows].sort((a, b) => b.date.localeCompare(a.date) || a.service.localeCompare(b.service));
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8;
    td.className = 'empty-cell';
    td.textContent = 'No rows match these filters.';
    tr.append(td);
    body.append(tr);
    return;
  }
  for (const row of rows) {
    const rate = Number.isFinite(row.requests) && row.requests > 0 && Number.isFinite(row.errors)
      ? row.errors / row.requests : null;
    const values = [
      formatDailyDate(row.date), row.service, row.region,
      Number.isFinite(row.requests) ? row.requests.toLocaleString() : 'No data',
      Number.isFinite(row.errors) ? row.errors.toLocaleString() : 'No data',
      percent(rate), latency(row.p95_ms), money(row.cost_usd)
    ];
    const tr = document.createElement('tr');
    values.forEach((value, index) => {
      const td = document.createElement('td');
      td.textContent = value;
      if ((index === 3 && !Number.isFinite(row.requests))
        || (index === 4 && !Number.isFinite(row.errors))
        || (index === 5 && rate === null)
        || (index === 6 && row.p95_ms == null)
        || (index === 7 && row.cost_usd == null)) td.className = 'muted';
      tr.append(td);
    });
    body.append(tr);
  }
}

function syncOverviewLink() {
  const qs = queryString();
  document.querySelector('#overview-link').href = `/${qs ? `?${qs}` : ''}`;
}

function syncLocation() {
  const qs = queryString();
  window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
  syncOverviewLink();
}

async function loadRows() {
  errorBanner.hidden = true;
  panel.classList.add('is-stale');
  panel.setAttribute('aria-busy', 'true');
  try {
    const qs = queryString();
    const [serviceResponse, usageResponse] = await Promise.all([
      fetch(`/api/services${qs ? `?${qs}` : ''}`),
      fetch(`/api/usage${qs ? `?${qs}` : ''}`)
    ]);
    const [serviceData, usageData] = await Promise.all([serviceResponse.json(), usageResponse.json()]);
    if (!serviceResponse.ok) throw new Error(serviceData.error || 'Could not load services.');
    if (!usageResponse.ok) throw new Error(usageData.error || 'Could not load daily rows.');

    const selected = serviceSelect.value || initialService;
    serviceSelect.replaceChildren(new Option('All services', ''));
    for (const service of serviceData.services) serviceSelect.add(new Option(service, service));
    if (selected && !serviceData.services.includes(selected)) serviceSelect.add(new Option(selected, selected));
    serviceSelect.value = selected;
    initialService = '';
    syncOverviewLink();

    renderDailyRows(usageData);
    panel.classList.remove('is-stale');
    panel.setAttribute('aria-busy', 'false');
  } catch (error) {
    errorBanner.textContent = error.message;
    errorBanner.hidden = false;
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  syncLocation();
  loadRows();
});
document.querySelector('#daily-reset').addEventListener('click', () => {
  form.reset();
  initialService = '';
  syncLocation();
  loadRows();
});
loadRows();
