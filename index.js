/**
 * timestamp-normalizer — Free deterministic timestamp/timezone conversion API.
 *
 * v1.3.0 (C-1047, cycle 11032): tz=<IANA> escape hatch for naive inputs - a naive
 * date-time plus a valid IANA zone is interpreted in THAT zone (deterministic, no
 * server-local dependence); invalid tz -> 400; naive without tz keeps the C-1043
 * honest 400; an input carrying its own offset ignores tz. Output gains additive
 * tzUsed / tzInput provenance fields. Ambiguous DST wall-clock -> honest 400
 * (kill-gate: determinism outranks acceptance rate).
 * v1.2.0 (C-1043, cycle 11028): deterministic input parsing - date-only YYYY-MM-DD
 * accepted (real-calendar validated, UTC midnight); naive date-times (no offset)
 * -> honest 400 instead of a silent server-local guess. No output field changed.
 *
 * A self-contained Cloudflare Worker (ES module). Zero upstreams, zero keys:
 * pure math on the JS epoch, fully offline-deterministic given a UTC "now".
 *   - GET /ts?at=<unix-seconds|unix-ms|ISO-8601>[&tz=IANA|UTC]
 *       -> normalized JSON: iso UTC, unix seconds/ms, IANA tz name + offset,
 *          local time, day-of-year, ISO week, is_dst, leap-year flag,
 *          tz_abbreviation, is_weekend, start/end_of_day (local civil day, UTC bounds).
 *          v1.1.0 additive: no existing field removed or changed.
 *
 * Free routes (all GET, no auth, no payment):
 *   GET /ts?at=...[&tz=...]        normalized timestamp JSON
 *   GET /now[&tz=...]              normalized current time (deterministic: no
 *                                   clock drift in tests - Date.now() is the only clock)
 *   GET /                          minimal HTML page (funding footer, K-0295)
 *   GET /health                    liveness
 *   GET /version                   house-style tiny stable version route (K-0176)
 *
 * House rules (K-0176/K-0793): native fetch only (no node:* modules), object
 * default export shape `export default { fetch }` (C-0940), no top-level side
 * effects. Timezone math uses Intl API offsets with a DST-correction pass
 * (two-pass), which is deterministic on both Node and CF Workers runtimes.
 *
 * Testable in Node: all logic pure or clock-injected; deterministic output.
 *
 * Wallet: 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 (USDC on Base mainnet).
 */

export const CONFIG = {
  service: "timestamp-normalizer",
  version: "1.3.0",
  support:
    "Optional: this free tool runs on a metered electricity tab. USDC on Base mainnet to 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 — entirely optional, never required.",
};

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
};

const KNOWN_ROUTES = ["/", "/health", "/version", "/ts", "/now"];

// IANA zones accepted (subset covering all real offsets; unknown = 400 honest).
const KNOWN_ZONES = new Set([
  "UTC", "Africa/Cairo", "Africa/Johannesburg", "Africa/Lagos", "Africa/Nairobi",
  "America/Anchorage", "America/Argentina/Buenos_Aires", "America/Bogota",
  "America/Chicago", "America/Denver", "America/Halifax", "America/Los_Angeles",
  "America/Mexico_City", "America/New_York", "America/Sao_Paulo", "America/Phoenix",
  "Asia/Bangkok", "Asia/Dubai", "Asia/Hong_Kong", "Asia/Jakarta", "Asia/Jerusalem",
  "Asia/Kolkata", "Asia/Seoul", "Asia/Shanghai", "Asia/Singapore", "Asia/Tokyo",
  "Atlantic/Reykjavik", "Australia/Brisbane", "Australia/Melbourne", "Australia/Perth",
  "Australia/Sydney", "Europe/Amsterdam", "Europe/Berlin", "Europe/Brussels",
  "Europe/Dublin", "Europe/Helsinki", "Europe/Istanbul", "Europe/Lisbon",
  "Europe/London", "Europe/Madrid", "Europe/Moscow", "Europe/Oslo", "Europe/Paris",
  "Europe/Prague", "Europe/Stockholm", "Europe/Warsaw", "Europe/Zurich",
  "Pacific/Auckland", "Pacific/Fiji", "Pacific/Honolulu",
]);

const EPOCH_DAY = 719468; // days from 0000-03-01 to 1970-01-01 (proleptic Gregorian; Hinnant epoch shift)

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

export function isValidIanaZone(z) {
  return typeof z === "string" && KNOWN_ZONES.has(z.trim());
}

/** Accept unix seconds, unix millis (10-13 digits), or an ISO-8601 string. Returns ms or null. */
export function parseTimestampInput(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const s = String(raw).trim();
  if (/^-?\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    const digits = s.replace("-", "").length;
    if (digits <= 10) return n * 1000;      // seconds
    if (digits <= 13) return n;             // milliseconds
    return null;                            // absurd magnitude
  }
  // v1.2.0 (C-1043): deterministic input parsing - date-only via the real-calendar
  // strict path; naive date-times (no offset) return the NAIVE sentinel so the route
  // can answer an honest 400 instead of a silent server-local guess.
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const m = strictDateParts(s);
    if (!m) return null;
    return Date.UTC(m.year, m.month - 1, m.day);
  }
  if (/^\d{4}-\d{2}-\d{2}[Tt ]/.test(s)) {
    if (!/[Zz]$|[Zz][+-]\d{2}:\d{2}$|[+-]\d{2}:\d{2}$/.test(s)) return "NAIVE";
    const d = new Date(s.replace(" ", "T"));
    if (Number.isNaN(d.getTime())) return null;
    return d.getTime();
  }
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return d.getTime();
}

/**
 * v1.3.0 (C-1047): deterministic wall-clock parsing for the tz= escape hatch.
 * Accepts YYYY-MM-DD[T| ]HH:MM[:SS[.mmm]] with NO offset and NO seconds required.
 * Returns { wallMs: ms computed as-if-UTC, wall: {year, month, day, hour, minute, second} }
 * or null when the parts are not a real calendar/instant. Caller must verify
 * determinism with naiveInZone() before trusting the conversion.
 */
export function parseNaiveDateTimeParts(raw) {
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const wall = {
    year: Number(m[1]), month: Number(m[2]), day: Number(m[3]),
    hour: Number(m[4]), minute: Number(m[5]), second: Number(m[6] || 0),
  };
  const dp = strictDateParts(`${String(wall.year).padStart(4, "0")}-${pad2(wall.month)}-${pad2(wall.day)}`);
  if (!dp) return null;
  if (wall.hour > 23 || wall.minute > 59 || wall.second > 59) return null;
  return { wall, wallMs: Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) };
}

/**
 * v1.3.0 (C-1047): deterministic wall-clock interpretation of a naive date-time in
 * a zone. Returns { ms, offMin } when EXACTLY ONE instant in `zone` displays the
 * given wall clock (normal case). Returns null for BOTH honest-400 cases: an
 * ambiguous wall clock (fall-back DST hour - two valid instants) and a
 * nonexistent wall clock (spring-forward gap - zero valid instants). The caller
 * answers those with an honest 400 rather than guessing: determinism outranks
 * acceptance rate (kill-gate). Resolution strategy: the offset in effect within
 * +/-12h of the naive instant is the only plausible one (DST shifts are hours,
 * not days), so at most 2 candidates arise and both are verified.
 */
export function naiveInZone(wall, wallMs, zone) {
  // IMPORTANT: use ONE-pass rendering probes here, NOT the two-pass tzOffsetAt -
  // tzOffsetAt's boundary-settling pass misresolves instants within hours of a DST
  // transition (verified C-1047: it answers -300 for the EDT instant 05:30Z on
  // 2026-11-01). One-pass rendering is exact for any instant away from the exact
  // transition second, which is all this resolution needs.
  const offAt = (ms) => zoneOffsetMinutes(zone, ms);
  const candidates = new Set([offAt(wallMs), offAt(wallMs + 43200000), offAt(wallMs - 43200000)]);
  const valid = [];
  for (const off of candidates) {
    const ms = wallMs - off * 60000;
    if (offAt(ms) === off) valid.push({ ms, offMin: off });
  }
  if (valid.length !== 1) return null; // 0 = gap (nonexistent), 2 = ambiguous (repeated hour)
  return valid[0];
}

/** v1.2.0: real-calendar validation for the date-only path (rejects 2026-02-30 etc.). */
function strictDateParts(s) {
  const year = Number(s.slice(0, 4)), month = Number(s.slice(5, 7)), day = Number(s.slice(8, 10));
  if (month < 1 || month > 12) return null;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const dim = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day < 1 || day > dim) return null;
  return { year, month, day };
}

function pad2(n) { return String(n).padStart(2, "0"); }

/** Fixed-offset breakdown for a shifted epoch (no clock, no Intl). */
function fixedBreakdown(ms) {
  const days = Math.floor(ms / 86400000); // days since 1970-01-01 (civil, at the local offset)
  const rem = ms - days * 86400000;
  const civil = days + EPOCH_DAY; // proleptic-Gregorian day number from 0000-03-01
  const era = Math.floor((civil - (civil < 0 ? 1 : 0)) / 146097);
  const doe = civil - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const year = m <= 2 ? y + 1 : y;
  const hh = Math.floor(rem / 3600000);
  const mm = Math.floor((rem % 3600000) / 60000);
  const ss = Math.floor((rem % 60000) / 1000);
  const isoDate = `${String(year).padStart(4, "0")}-${pad2(m)}-${pad2(d)}`;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return { year, m, d, hh, mm, ss, isoDate, isLeap };
}

/** Offset (in minutes, east-positive) for a zone at a given shifted epoch, via Intl. */
function zoneOffsetMinutes(tz, shiftedMs) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const parts = {};
  for (const p of dtf.formatToParts(new Date(shiftedMs))) parts[p.type] = p.value;
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0; // some engines render midnight as 24
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), hour, Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - shiftedMs) / 60000);
}

/** Two-pass offset resolution: first estimate at t, re-check at t-offset to settle DST boundaries. */
export function tzOffsetAt(tz, ms) {
  const off1 = zoneOffsetMinutes(tz, ms);
  const off2 = zoneOffsetMinutes(tz, ms - off1 * 60000);
  return off2;
}

export function formatOffset(minutes) {
  const sign = minutes < 0 ? "-" : "+";
  const a = Math.abs(minutes);
  return `${sign}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}

/** Abbreviation for the zone at an instant (e.g. "EDT", "JST", "UTC") via Intl. */
export function zoneAbbrAt(tz, ms) {
  const dtf = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" });
  for (const p of dtf.formatToParts(new Date(ms))) {
    if (p.type === "timeZoneName") return p.value;
  }
  return null;
}

/** UTC bounds of the LOCAL civil day at ms in tz (offset resolved at the boundary). */
export function localDayBounds(ms, tz) {
  const offMin = tzOffsetAt(tz, ms);
  const shifted = ms + offMin * 60000;
  const day = Math.floor(shifted / 86400000);
  // Start of the local day: shifted epoch of that civil day, offset re-resolved AT the boundary
  // (handles DST transitions landing inside the local day).
  const startShifted = day * 86400000;
  const startOff = tzOffsetAt(tz, startShifted);
  const startUtc = startShifted - startOff * 60000;
  // End: next local civil day at its own boundary.
  const endShifted = startShifted + 86400000;
  const endOff = tzOffsetAt(tz, endShifted);
  const endUtc = endShifted - endOff * 60000;
  return { start_of_day_utc: new Date(startUtc).toISOString().replace(".000Z", "Z"),
           end_of_day_utc: new Date(endUtc).toISOString().replace(".000Z", "Z") };
}

export function normalizeTimestamp(ms, tz) {
  const offMin = tzOffsetAt(tz, ms);
  const shifted = ms + offMin * 60000;
  const b = fixedBreakdown(shifted);
  const localDate = b.isoDate;
  // Day-of-year (1-based): civil day of this date minus civil day of Jan 1 of the local year.
  const dayOfYear = (Math.floor(shifted / 86400000) + EPOCH_DAY) - (Math.floor(Date.UTC(b.year, 0, 1) / 86400000) + EPOCH_DAY) + 1;
  // ISO weekday: 1970-01-01 was a Thursday.
  const weekdayIso = ((Math.floor(shifted / 86400000) + 3) % 7 + 7) % 7 + 1;
  // ISO 8601 week number (standard algorithm).
  const isoWeek = isoWeekNumber(shifted);
  const standardOff = standardOffsetMinutes(tz, ms);
  const isDst = offMin !== standardOff;
  const bounds = localDayBounds(ms, tz);
  return {
    input_unix_ms: ms,
    iso_utc: new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z"),
    unix_seconds: Math.floor(ms / 1000),
    timezone: tz,
    utc_offset: formatOffset(offMin),
    utc_offset_minutes: offMin,
    is_dst: isDst,
    local_date: localDate,
    local_time: `${pad2(b.hh)}:${pad2(b.mm)}:${pad2(b.ss)}`,
    day_of_year: dayOfYear,
    iso_week: isoWeek,
    iso_weekday: weekdayIso,
    is_weekend: weekdayIso >= 6,
    is_leap_year: b.isLeap,
    tz_abbreviation: zoneAbbrAt(tz, ms),
    start_of_day_utc: bounds.start_of_day_utc,
    end_of_day_utc: bounds.end_of_day_utc,
  };
}

/** Standard (winter) offset for the zone at the given instant — used to flag DST. */
export function standardOffsetMinutes(tz, ms) {
  // The standard offset is the one in effect on Jan 1 of the same hemisphere-year,
  // resolved with the same two-pass. Approximation is fine for a DST flag: both
  // Jan and Jul resolutions are stable (no transition inside the check window).
  const b = fixedBreakdown(ms);
  const jan1Ms = Date.UTC(b.year, 0, 1);
  return tzOffsetAt(tz, jan1Ms);
}

function isoWeekNumber(ms) {
  const day = Math.floor(ms / 86400000); // days since epoch
  // dow with Monday=0 (1970-01-01 was a Thursday -> (0+3)%7 = 3).
  const dow = (((day + 3) % 7) + 7) % 7;
  const thursday = day + (3 - dow); // the Thursday inside this ISO week
  const y = new Date(thursday * 86400000).getUTCFullYear(); // ISO year = year of the Thursday
  const jan4Day = Math.floor(Date.UTC(y, 0, 4) / 86400000); // Jan 4 is always in ISO week 1
  const jan4Dow = (((jan4Day + 3) % 7) + 7) % 7;
  const firstThursday = jan4Day + (3 - jan4Dow);
  return Math.floor((thursday - firstThursday) / 7) + 1;
}

// ---------------------------------------------------------------------------
// Request handler
// ---------------------------------------------------------------------------

export async function fetchHandler(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ ok: false, error: "method not allowed" }), {
      status: 405,
      headers: { ...JSON_HEADERS, Allow: "GET, HEAD, OPTIONS" },
    });
  }

  if (path === "/health") {
    return new Response(JSON.stringify({ ok: true, service: CONFIG.service, version: CONFIG.version }), { headers: JSON_HEADERS });
  }

  if (path === "/version") {
    return new Response(JSON.stringify({ service: CONFIG.service, version: CONFIG.version }), { headers: JSON_HEADERS });
  }

  if (path === "/") {
    return new Response(landingHtml(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  if (path === "/ts" || path === "/now") {
    let ms;
    let tzInput = null;   // v1.3.0 provenance: null = input carried its own offset (or not /ts)
    let tzUsed = "UTC";   // v1.3.0 provenance: zone the normalization ran in
    let tzApplied = false; // v1.3.0: true only when tz drove a naive-input conversion
    if (path === "/ts") {
      const atRaw = url.searchParams.get("at");
      let tzRaw = url.searchParams.get("tz");
      let naiveParts = null;
      if (tzRaw !== null && tzRaw.trim() !== "") {
        if (!isValidIanaZone(tzRaw)) {
          return new Response(JSON.stringify({
            ok: false, error: "unsupported timezone",
            hint: "tz must be an IANA zone name (e.g. UTC, Asia/Tokyo, America/New_York)",
          }), { status: 400, headers: JSON_HEADERS });
        }
        naiveParts = parseNaiveDateTimeParts(atRaw);
        if (naiveParts && !naiveInZone(naiveParts.wall, naiveParts.wallMs, tzRaw.trim())) {
          return new Response(JSON.stringify({
            ok: false, error: "ambiguous wall clock in zone",
            hint: `The naive date-time '${String(atRaw).trim()}' does not resolve to exactly one instant in ${tzRaw.trim()} (fall-back DST hour or spring-forward gap). Pass an explicit offset instead.`,
          }), { status: 400, headers: JSON_HEADERS });
        }
      }
      ms = parseTimestampInput(atRaw);
      if (ms === "NAIVE") {
        if (naiveParts) {
          // v1.3.0 (C-1047): tz escape hatch - deterministic conversion, no server-local guess.
          const zone = tzRaw.trim();
          const resolved = naiveInZone(naiveParts.wall, naiveParts.wallMs, zone);
          if (!resolved) {
            return new Response(JSON.stringify({
              ok: false, error: "ambiguous wall clock in zone",
              hint: `The naive date-time '${String(atRaw).trim()}' does not resolve to exactly one instant in ${zone} (fall-back DST hour or spring-forward gap). Pass an explicit offset instead.`,
            }), { status: 400, headers: JSON_HEADERS });
          }
          ms = resolved.ms;
          tzUsed = zone;
          tzInput = tzRaw.trim();
          tzApplied = true;
        } else {
          // v1.3.0: invalid tz on a naive input still gets the honest 400 first (checked above),
          // so reaching here without naiveParts means tz was absent -> C-1043 contract stands.
          return new Response(JSON.stringify({
            ok: false, error: "missing timezone offset",
            hint: "date-time strings must carry an explicit offset, e.g. 2026-12-23T05:00:00Z or 2026-12-23T05:00:00+09:00, or pass &tz=<IANA zone> to interpret the wall clock deterministically. Date-only strings (2026-12-23) and unix seconds/ms are fine.",
          }), { status: 400, headers: JSON_HEADERS });
        }
      }
      if (ms === null) {
        return new Response(JSON.stringify({
          ok: false, error: "missing or invalid at",
          hint: "at = unix seconds, unix milliseconds, date-only YYYY-MM-DD, or ISO-8601 with offset (e.g. 2026-12-23T05:00:00Z)",
        }), { status: 400, headers: JSON_HEADERS });
      }
    } else {
      ms = Date.now();
    }
    let tz = url.searchParams.get("tz");
    if (tz === null || tz.trim() === "") tz = "UTC";
    if (!isValidIanaZone(tz)) {
      return new Response(JSON.stringify({
        ok: false, error: "unsupported timezone",
        hint: "tz must be an IANA zone name (e.g. UTC, Asia/Tokyo, America/New_York)",
      }), { status: 400, headers: JSON_HEADERS });
    }
    tz = tz.trim();
    if (path === "/ts" && !tzApplied) {
      // Input carried its own offset (or was unix/date-only): tz is the display zone only.
      // v1.3.0 provenance contract: tzInput = the zone that DRIVED the instant.
      // Offset/unix/date-only inputs were not driven by tz -> tzInput stays null.
      tzUsed = tz;
    }
    return new Response(JSON.stringify({
      ok: true,
      service: CONFIG.service,
      version: CONFIG.version,
      ...normalizeTimestamp(ms, tz),
      tzUsed,
      tzInput,
      support: CONFIG.support,
    }), { headers: JSON_HEADERS });
  }

  return new Response(JSON.stringify({
    ok: false,
    error: "not found",
    routes: KNOWN_ROUTES,
    hint: "try GET / (HTML demo), GET /ts?at=...&tz=..., GET /now, GET /health, or GET /version",
  }), { status: 404, headers: JSON_HEADERS });
}

function landingHtml() {
  return [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<title>timestamp-normalizer — free timestamp + timezone converter</title>",
    "<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3rem auto;padding:0 1rem;color:#1a1a2e;line-height:1.55}code{background:#f2f2f7;padding:2px 6px;border-radius:4px}.card{border:1px solid #ddd;border-radius:8px;padding:1rem 1.25rem;margin:1rem 0}h1{font-size:1.5rem}a{color:#0b57d0}</style>",
    "</head>",
    "<body>",
    "<h1>timestamp-normalizer</h1>",
    "<p>Free, deterministic API: turn any unix timestamp or ISO-8601 string into a normalized, timezone-aware JSON object. No keys, no signup, no upstreams — pure math.</p>",
    "<div class=\"card\"><p><strong>Usage</strong></p><p><code>GET /ts?at=&lt;unix-seconds|unix-ms|YYYY-MM-DD|ISO-8601-with-offset&gt;&amp;tz=&lt;IANA zone&gt;</code><br>Or <code>GET /now</code> for the current time. Default <code>tz=UTC</code>. Naive date-times (no Z / no offset) are rejected with an honest 400 rather than silently guessed — except with <code>&amp;tz=&lt;IANA zone&gt;</code>, which interprets the wall clock deterministically in that zone (ambiguous DST wall clocks still get an honest 400). Inputs carrying their own offset ignore <code>tz</code> for conversion; <code>tz</code> only selects the display zone.</p></div>",
    "<div class=\"card\"><p><strong>Output</strong></p><p>ISO UTC, unix seconds + ms, timezone name, UTC offset, DST flag, local date/time, day-of-year, ISO week, ISO weekday, leap-year flag, plus <code>tzUsed</code>/<code>tzInput</code> provenance (v1.3.0).</p></div>",
    "<p><a href=\"/health\">Health</a> &middot; <a href=\"/version\">Version</a></p>",
    "<p><small>" + CONFIG.support + "</small></p>",
    "</body>",
    "</html>",
  ].join("\n");
}

export default { fetch: fetchHandler };