# Service health dashboard

The page an operations lead opens first. It answers three questions in order: does anything need attention this morning, how are errors, latency and spend moving, and which service is responsible.

```bash
npm start    # http://localhost:3000
npm test     # 14 tests
```

It needs Node 18 or newer and has no dependencies, so there's nothing to install. The raw export is in `data/service-usage.json` and is never modified.

## What's on the page, and the decision each part supports

| Part | What it shows | The decision it supports |
|---|---|---|
| **Needs attention** | Every service's latest 7 days compared with the 7 days before. The page finds these on its own and the filters don't change it. Today it shows **search: Critical**. Its p95 is 1,102 ms (4.2× the week before) and its error rate is 2.70% (3.2×). Both have been above the prior-week level every day since 22 Oct, and p95 is still rising. | What gets escalated today |
| **Error rate** | Total errors divided by total requests (weighted by traffic), compared with the previous period of the same length | Are users affected, and is it getting worse? |
| **p95 latency** (one service) or **requests per day** (all services) | p95 values from different services can't be averaged, so the all-services view shows volume and leaves p95 to the per-service table | Is this service slower than usual? |
| **Spend per day** | Spend per day and cost per 1K requests | Is spend on track, and is it driven by traffic or by unit cost? |
| **By-day chart** | The selected period plus the comparison period, which is shaded, so you can see what each change is measured against | Is it a spike or a trend? |
| **Services table** | Status, changes and a trend line for each service. Search by name or region; select a row to focus on that service. | Where to look next |
| **Data notes** | Every correction made to the data | Can I trust these numbers? |

Filters: service, period (last 7 days, last 14 days, all 30, or custom dates). The filters are kept in the URL, so you can share a specific view as a link.

## Rough edges in the data, and what I did

I followed one rule: **don't invent or reassign data, and record every change.** Every change appears under Data notes on the page and at `/api/quality`.

| What I found | What I did |
|---|---|
| **Duplicate row**: payments-api on 12 Oct appears twice, with identical values | Counted it once |
| **Mislabelled row**: a second payments-api row on 19 Oct, spelled `Payments-API`, with 588K requests, a 46 ms p95 and $147. That's about 6× payments-api's usual traffic. | Normalised the spelling, then had to choose between two different payments-api rows for the same day. I kept the one that matches payments-api's usual traffic and **set the other aside**. Its numbers match **web-gateway**, which has no row that day, so it is almost certainly web-gateway's row with the wrong label. The page says so but **doesn't reassign it automatically**: a wrong guess would quietly corrupt two services, while a visible gap does no harm. |
| **Missing day**: web-gateway has no row for 19 Oct | Left as a gap; nothing is filled in. Changes are calculated from **per-day averages over the days that have data**, so the gap doesn't show up as a 14% drop in traffic. The page notes "known for 13 of 14 days". |
| **Negative cost**: search on 9 Oct shows −$130.28 | Treated as missing. The amount matches a normal day for search, so it's probably a flipped sign, and the note says so. I didn't flip it without confirmation. |
| **Missing p95** for media-resize on 5 Oct and auth-api on 15 Oct | Kept those rows for requests, errors and cost, and left them out of the latency figures. Never counted as 0. |
| **Checked and fine** | Field types; errors never exceed requests; one region per service; 30 consecutive dates; three whole-number costs (e.g. `20`), which are plausible after rounding and were used as is |

Something that isn't a data problem but affects the comparisons: **traffic roughly halves at weekends.** That's why every comparison is between periods of the same length (the same mix of weekdays), and never "yesterday vs the day before".

The cleaning rules also handle cases this file doesn't contain: unreadable dates, missing service names, non-numeric values, and errors greater than requests. Each one is covered by a test.

### How a service gets flagged
Each service's selected period is compared with the period of the same length just before it:
- **p95** (median of the daily p95 values): 1.3× or more → Watch; 2× or more → Critical
- **Error rate**: 1.4× or more *and* at least +0.1 points → Watch; 2× or more *and* at least +0.25 points → Critical
- **Cost per 1K requests**: 1.3× or more → Watch

Changes are coloured only from 25% upward, because day-to-day noise in this data is about 10–15%.

## API

| Endpoint | Returns |
|---|---|
| `GET /api/summary?service=&from=&to=` | Everything the page renders: key numbers, each service, daily series, flags. The default is all services over the latest 7 days. |
| `GET /api/usage?service=&from=&to=` | The cleaned rows |
| `GET /api/quality` | Every data issue, plus the set-aside row |

Invalid filters (unknown service, malformed date, dates outside the data, `from` after `to`) return a `400` with the reason.

## Code layout

```
server.js          HTTP server: the API plus static files (about 50 lines)
src/clean.js       raw export → trusted rows + a list of issues (pure functions)
src/metrics.js     aggregation, period comparison, flagging (pure functions)
src/api.js         query handling as a pure function, so it's testable without a port
public/            the page: plain JS, hand-drawn SVG charts, light and dark themes
test/              node:test
```

The server does the calculations so the logic can be tested, and the page only displays the results.

## How I built it

The brief suggests Codex. I used **Claude Code** (Anthropic's coding agent) instead. The process followed the one the brief describes:

1. **Data before code.** Profiled the export first (types, duplicates, gaps, outliers, the series for each service) and wrote down every rough edge before designing anything. That's where the mislabelled row was found: its numbers matched web-gateway, which was missing that day.
2. **The plan, and pushing back on it.** These decisions changed during the build:
   - Leave the stray row unassigned instead of reassigning it. A guess would be hidden; a visible gap is honest.
   - Use per-day rates instead of totals, so a missing day doesn't look like a drop.
   - Compare equal-length periods, because traffic halves at weekends.
   - Drop "average p95 across services", which isn't a valid statistic.
   - Raise the threshold for colouring a change from 10% to 25% after seeing how noisy normal weeks are.
3. **Checking it.** The tests, the independent Python recalculation and the browser checks below. They found four real problems: the server crash on a bad date, the layout overflowing on phones, colours on changes that were only noise, and overlapping chart labels on narrow screens. All four are fixed.

## How I checked my work

- **Tests (14):** fixture tests for each rough edge, plus end-to-end tests on the real file. These check that the file cleans to exactly 239 rows (8 services × 30 days, less the one gap), that search and only search is flagged, that quiet weeks raise nothing, and that a missing day isn't read as a drop in traffic. One test found a real bug: a malformed `to` date crashed the server. I fixed it and also added a 500 guard.
- **An independent recalculation:** I recomputed the headline numbers in Python directly from the raw file, and they match the API exactly. Fleet error rate: 0.5993% vs 0.3477%. Spend: $567.82 per day. search p95: 1,102 ms vs 264 ms.
- **The real page, driven in headless Chrome:** hover tooltip, keyboard navigation of the chart, search, selecting a row, the focus button, custom dates and a bad URL parameter, with no console errors. I also checked it at phone width (390px) and in dark mode. The tooltip values match the raw rows.

## One thing I'd change

**The baseline.** Comparing with the previous period is simple to explain, but if last week was already bad, this week looks normal. It's already visible here: search's comparison week (17–23 Oct) contains the first two bad days. That makes its baseline 264 ms instead of the true normal of about 250 ms, and it's why the page says "since 22 Oct" when the climb really starts on 21 Oct. With more history, I'd compare each day with the same weekday over the previous four weeks (a median with a normal range). That would also catch slow drift, which week-over-week comparisons miss.

## Where I stopped

- The data is loaded once at startup because it's a static export. With a live feed, "latest" would mean today, and the page would warn when the data goes stale.
- The flag thresholds are set by hand against this data. I'd tune them per service using incident history.
- No authentication and no persistence, because nothing here needs them.
