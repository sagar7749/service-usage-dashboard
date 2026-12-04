'use strict';

(function (global) {
  function buildQueryString(filters) {
    const params = new URLSearchParams();
    if (filters.service) params.set('service', filters.service);
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    if (filters.q && filters.q.trim()) params.set('q', filters.q.trim());
    return params.toString();
  }

  function percent(value) {
    return value == null || !Number.isFinite(value) ? 'No data' : `${(value * 100).toFixed(2)}%`;
  }

  function latency(value) {
    return value == null || !Number.isFinite(value) ? 'No data' : `${Math.round(value).toLocaleString()} ms`;
  }

  function money(value) {
    return value == null || !Number.isFinite(value)
      ? 'No data'
      : new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
  }

  global.DashboardCommon = Object.freeze({
    buildQueryString,
    percent,
    latency,
    money
  });
})(window);
