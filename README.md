# Service usage dashboard

A small operations dashboard for the daily service-usage snapshot in `data/service-usage.json`. It uses Node.js built-ins only and requires Node 18 or newer.

## Run it

```sh
npm start
```

Open <http://localhost:3000>. Set `PORT` to use a different port, for example `PORT=3100 npm start` (PowerShell: `$env:PORT=3100; npm start`). If the selected port is already in use, the server prints a short message and exits without a stack trace.

Run the checks with `npm test`.

## What the pages show

- Service, date-range, and text filters. Text search matches service names and regions; use the date controls to filter dates.
- The dashboard shows three numbers for the latest seven days in the selected range: services needing attention, request-weighted error rate, and average daily spend.
- The service comparison table shows each service’s prior and latest weekly error rate, median p95 latency, and average daily spend; flagged services appear first.
- The “Needs attention” callout shows the metrics and change that triggered each flag. Every flagged service has a “Daily rows →” link to its rows on `/daily`.
- `/daily` shows the cleaned daily rows with date, service, region, request/error counts, error rate, p95 latency, and cost.
- Data-quality notes generated from the input rows, including evidence for inferred labels.

The selected service, date range, and search term are kept in the page URL and carried between the dashboard and `/daily`. The latest date present in the file is treated as today. A comparison uses the last seven days of the selected range and the seven calendar days immediately before them. If fewer than 14 days are selected, the page says a comparison is unavailable; current-period metrics still use whatever selected days are present. Missing service-days remain absent and are never treated as zero. Weekend traffic drops do not trigger the worsening rule because it compares weighted rates and medians, not raw request counts.

## API

All endpoints return JSON and accept GET requests.

- `GET /api/usage` returns `{ rows, count }` with the cleaned daily records. It uses `service`, `from`, `to`, and `q` filters; text search matches service names and regions.
- `GET /api/summary` returns the comparison periods, headline metrics, attention signals, and per-service comparisons. It uses the same four filters.
- `GET /api/services` returns `{ services }`, the service names available for the selected `from`, `to`, and `q` filters. `service` is accepted and validated but does not narrow the options list.
- `GET /api/issues` returns `{ issues }`, the data-quality notes for the source data. These notes are global and are not narrowed by filters.

## Data handling

- Exact duplicate records are removed.
- Service names are normalized to lowercase. If a case-only variant collides with an existing same-day row, the row is reassigned only when exactly one known service is missing that day and its requests are within 25% of that service’s median requests on other days. Otherwise the collision row is omitted. The data notes show the date, old and new labels, request count, median, and distance from the median.
- A null p95 stays null and is omitted only from latency statistics.
- Negative or missing cost is treated as unknown and omitted from spend calculations; the row’s other metrics remain.
- Rows are sorted by date and service. Remaining service-day gaps are reported as no data.

For the supplied file, the case-variant row on 2026-10-19 is assigned to the only missing service because its request count is within the configured 25% of that service’s median. The source JSON is never modified.

## Worsening rule

A service is flagged when either its request-weighted error rate is at least 1.5 times the previous week and at least 0.2 percentage points higher, or its median daily p95 is at least 1.5 times the previous week and at least 50 ms higher. Both conditions must hold within a metric. This avoids labeling a service as newly worsening just because it has been consistently slow; it highlights a material week-over-week change.

## With more time

I would add a daily check next to the weekly comparison, evaluating each day against the seven days before it with the same thresholds. On this data, the daily check first flags search on 2026-10-21, four days before the weekly comparison first flags it on 2026-10-25, with no other services flagged.
