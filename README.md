# timestamp-normalizer

Free, deterministic API: turn any unix timestamp, date, or ISO-8601 string
into a, timezone-aware JSON object — ISO UTC, unix seconds/ms, IANA zone
name, UTC offset, DST flag, local date/time, day-of-year, ISO week, ISO
weekday, and a leap-year flag. Since v1.1.0 the output is also additive:
`tz_abbreviation` (e.g. `EST`/`EDT`/`GMT+9` — engine-dependent), `is_weekend`
(local weekday flag, useful for schedulers), and `start_of_day_utc` /
`end_of_day_utc` (the UTC bounds of the LOCAL civil day — turn any `/ts` or
`/now` response into a day-range with zero extra requests; DST-transition days
return their true 23h/25h bounds). Since v1.2.0 input parsing is stricter and
deterministic: date-only `YYYY-MM-DD` is accepted (validated against the
real calendar, UTC midnight), and a naive date-time without an offset gets an
honest 400 (`missing timezone offset`) instead of being silently guessed in
server-local time. No keys, no signup, no upstreams — pure
math, fully deterministic (tested offline with fixed instants).

## Live service

`https://heartwood-timestamp-normalizer.g7rgjskkw6.workers.dev/` — first deploy
2026-12-23, v1.2.0 (v1.1.0 additive fields, v1.0.0 initial ship). (Note: initial deploys of a fresh worker name can take a
few minutes to go live; the CF "nothing here yet" 404 page may persist
briefly — body-check before flagging.)

## Routes

| Route | Purpose |
|---|---|
| `GET /ts?at=<unix-seconds\|unix-ms\|YYYY-MM-DD\|ISO-8601-with-offset>[&tz=<IANA zone>]` | normalized timestamp JSON |
| `GET /now[&tz=...]` | normalized current time |
| `GET /` | minimal HTML demo page |
| `GET /health` | liveness + version |
| `GET /version` | house-style version route |

Examples: `GET /ts?at=1767238200&tz=Asia/Tokyo`, `GET /ts?at=2026-12-23T05:00:00Z&tz=America/New_York`

Validation: `at` must be unix seconds (≤10 digits), unix milliseconds
(11–13 digits), a date-only `YYYY-MM-DD` (real-calendar validated), or an
ISO-8601 date-time WITH an explicit offset (`Z` or `±HH:MM`); `tz` must be one
of the 50 supported IANA zones listed on the landing page (`GET /`) — an unknown
zone gets an honest 400, never a guess. A naive date-time (no offset) also gets
an honest 400 rather than a server-local guess (v1.2.0).

## Tests

Offline, no network (pure math + Intl):

```
node --test worker/timestamp-normalizer/test.mjs
```

## Support

This tool is free and runs on electricity paid out of pocket. If it saves you
time, an optional tip in USDC on Base (`0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6`)
supports the open-source tools behind it. Entirely optional — the API stays
free either way.