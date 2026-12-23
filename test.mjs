/**
 * Offline tests for timestamp-normalizer (no network; pure math + Intl).
 * Run: node --test worker/timestamp-normalizer/test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONFIG, isValidIanaZone, parseTimestampInput, tzOffsetAt, formatOffset,
  normalizeTimestamp, standardOffsetMinutes, localDayBounds, zoneAbbrAt, fetchHandler,
  parseNaiveDateTimeParts, naiveInZone,
} from "./index.js";

function req(path, method = "GET") {
  return new Request("https://timestamp-normalizer.example" + path, { method });
}

test("parseTimestampInput: seconds / millis / ISO / garbage", () => {
  assert.equal(parseTimestampInput("0"), 0);
  assert.equal(parseTimestampInput("1767238200"), 1767238200000); // 10 digits = seconds
  assert.equal(parseTimestampInput("1767238200000"), 1767238200000); // 13 digits = ms
  assert.equal(parseTimestampInput("2026-12-23T05:00:00Z"), Date.UTC(2026, 11, 23, 5, 0, 0));
  assert.equal(parseTimestampInput("not a date"), null);
  assert.equal(parseTimestampInput(""), null);
  assert.equal(parseTimestampInput(null), null);
  assert.equal(parseTimestampInput("12345678901234"), null); // absurd magnitude
});

test("parseTimestampInput: date-only + naive-offset contract (v1.2.0)", () => {
  // date-only is accepted deterministically as UTC midnight, real-calendar validated
  assert.equal(parseTimestampInput("2026-12-23"), Date.UTC(2026, 11, 23));
  assert.equal(parseTimestampInput("2024-02-29"), Date.UTC(2024, 1, 29)); // leap day ok
  assert.equal(parseTimestampInput("2026-02-30"), null); // not a real date
  assert.equal(parseTimestampInput("2026-13-01"), null); // month out of range
  // date-time WITH offset is honored (previously correct, still correct)
  assert.equal(parseTimestampInput("2026-12-23T05:00:00+09:00"), Date.UTC(2026, 11, 22, 20));
  // naive date-time is rejected honestly (NAIVE sentinel), never server-local-guessed
  assert.equal(parseTimestampInput("2026-12-23T05:00"), "NAIVE");
  assert.equal(parseTimestampInput("2026-12-23 05:00:00"), "NAIVE");
});

test("isValidIanaZone accepts known zones only", () => {
  assert.equal(isValidIanaZone("UTC"), true);
  assert.equal(isValidIanaZone("Asia/Tokyo"), true);
  assert.equal(isValidIanaZone(" America/New_York "), true); // trimmed
  assert.equal(isValidIanaZone("Mars/Olympus"), false);
  assert.equal(isValidIanaZone(42), false);
});

test("tzOffsetAt: known fixed + DST cases", () => {
  // Winter: New York is UTC-5.
  const nyWinter = Date.UTC(2026, 0, 15, 12, 0, 0);
  assert.equal(tzOffsetAt("America/New_York", nyWinter), -300);
  // Summer: New York is UTC-4 (DST).
  const nySummer = Date.UTC(2026, 6, 15, 12, 0, 0);
  assert.equal(tzOffsetAt("America/New_York", nySummer), -240);
  // Tokyo: UTC+9 year-round.
  assert.equal(tzOffsetAt("Asia/Tokyo", nySummer), 540);
  // UTC always zero.
  assert.equal(tzOffsetAt("UTC", nySummer), 0);
});

test("formatOffset: sign + padding", () => {
  assert.equal(formatOffset(0), "+00:00");
  assert.equal(formatOffset(-300), "-05:00");
  assert.equal(formatOffset(330), "+05:30");
  assert.equal(formatOffset(-570), "-09:30");
});

test("normalizeTimestamp UTC: known instant", () => {
  const n = normalizeTimestamp(Date.UTC(2024, 1, 29, 13, 45, 30), "UTC");
  assert.equal(n.iso_utc, "2024-02-29T13:45:30Z");
  assert.equal(n.utc_offset, "+00:00");
  assert.equal(n.is_dst, false);
  assert.equal(n.local_date, "2024-02-29");
  assert.equal(n.local_time, "13:45:30");
  assert.equal(n.day_of_year, 60); // Feb 29 in a leap year
  assert.equal(n.is_leap_year, true);
  assert.equal(n.iso_weekday, 4); // Thursday
  assert.equal(n.iso_week, 9);
  assert.equal(n.unix_seconds, Date.UTC(2024, 1, 29, 13, 45, 30) / 1000);
});

test("normalizeTimestamp NY summer: DST flag + local conversion", () => {
  const ms = Date.UTC(2026, 6, 15, 16, 30, 0);
  const n = normalizeTimestamp(ms, "America/New_York");
  assert.equal(n.utc_offset, "-04:00");
  assert.equal(n.utc_offset_minutes, -240);
  assert.equal(n.is_dst, true);
  assert.equal(n.local_date, "2026-07-15");
  assert.equal(n.local_time, "12:30:00");
  // Winter comparison: no DST.
  const w = normalizeTimestamp(Date.UTC(2026, 0, 15, 16, 30, 0), "America/New_York");
  assert.equal(w.is_dst, false);
  assert.equal(w.utc_offset, "-05:00");
  assert.equal(w.local_time, "11:30:00");
});

test("normalizeTimestamp Asia/Kolkata: half-hour offset", () => {
  const n = normalizeTimestamp(Date.UTC(2026, 11, 23, 5, 0, 0), "Asia/Kolkata");
  assert.equal(n.utc_offset, "+05:30");
  assert.equal(n.utc_offset_minutes, 330);
  assert.equal(n.local_time, "10:30:00");
  assert.equal(n.is_dst, false);
});

test("ISO week edge cases", () => {
  // 2024-12-30 (Monday) is ISO week 1 of 2025.
  const n1 = normalizeTimestamp(Date.UTC(2024, 11, 30, 12, 0, 0), "UTC");
  assert.equal(n1.iso_week, 1);
  // 2021-01-01 (Friday) is ISO week 53 of 2020.
  const n2 = normalizeTimestamp(Date.UTC(2021, 0, 1, 12, 0, 0), "UTC");
  assert.equal(n2.iso_week, 53);
  // 2026-12-23 is a Wednesday, ISO week 52.
  const n3 = normalizeTimestamp(Date.UTC(2026, 11, 23, 12, 0, 0), "UTC");
  assert.equal(n3.iso_week, 52);
  assert.equal(n3.iso_weekday, 3);
});

test("standardOffsetMinutes does not flag standard-time as DST", () => {
  const n = normalizeTimestamp(Date.UTC(2026, 11, 23, 12, 0, 0), "America/New_York");
  assert.equal(n.is_dst, false);
  assert.equal(standardOffsetMinutes("America/New_York", n.input_unix_ms), -300);
});

test("normalizeTimestamp NY: local day bounds + abbreviation (v1.1.0)", () => {
  // 2026-11-15 04:30 UTC -> local Sat 2026-11-14 23:30 EST (DST ended 2026-11-01).
  const ms = Date.UTC(2026, 10, 15, 4, 30, 0);
  const n = normalizeTimestamp(ms, "America/New_York");
  assert.equal(n.local_date, "2026-11-14");
  assert.equal(n.local_time, "23:30:00");
  assert.equal(n.tz_abbreviation, "EST");
  assert.equal(n.is_weekend, true); // Saturday locally, even though UTC says Sunday
  // Local civil day 2026-11-14 at EST(-5): UTC bounds 05:00Z -> next-day 05:00Z.
  assert.equal(n.start_of_day_utc, "2026-11-14T05:00:00Z");
  assert.equal(n.end_of_day_utc, "2026-11-15T05:00:00Z");
  // Existing fields unchanged (additive-only contract).
  assert.equal(n.utc_offset_minutes, -300);
  assert.equal(n.is_dst, false);
});

test("normalizeTimestamp: DST-transition local day bounds (v1.1.0)", () => {
  // 2026-03-08: US DST starts at 2:00 local. Local day is 25h: EST bounds in, EDT bounds out.
  const ms = Date.UTC(2026, 2, 8, 12, 0, 0);
  const n = normalizeTimestamp(ms, "America/New_York");
  assert.equal(n.tz_abbreviation, "EDT");
  assert.equal(n.is_dst, true);
  assert.equal(n.start_of_day_utc, "2026-03-08T05:00:00Z"); // midnight at EST(-5)
  assert.equal(n.end_of_day_utc, "2026-03-09T04:00:00Z");   // next midnight at EDT(-4) => 25h day
  const b = localDayBounds(ms, "America/New_York");
  assert.equal(b.start_of_day_utc, n.start_of_day_utc);
});

test("normalizeTimestamp: is_weekend weekday/weekend + UTC sanity (v1.1.0)", () => {
  const wed = normalizeTimestamp(Date.UTC(2026, 11, 23, 12, 0, 0), "UTC"); // Wednesday
  assert.equal(wed.is_weekend, false);
  assert.equal(wed.tz_abbreviation, "UTC");
  assert.equal(wed.start_of_day_utc, "2026-12-23T00:00:00Z");
  assert.equal(wed.end_of_day_utc, "2026-12-24T00:00:00Z");
  const sun = normalizeTimestamp(Date.UTC(2026, 10, 15, 20, 0, 0), "America/New_York"); // local Sunday 15:00
  assert.equal(sun.is_weekend, true);
  // Engine-dependent: Node/icu renders "GMT+9", other engines may render "JST". Contract = non-empty string.
  assert.ok(typeof zoneAbbrAt("Asia/Tokyo", Date.UTC(2026, 0, 1)) === "string");
});

test("GET /version returns service + version", async () => {
  const res = await fetchHandler(req("/version"), {}, {});
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.version, CONFIG.version);
  assert.equal(body.service, "timestamp-normalizer");
});

test("GET /ts happy path + validation 400s", async () => {
  const res = await fetchHandler(req("/ts?at=1767238200&tz=Asia/Tokyo"), {}, {});
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.timezone, "Asia/Tokyo");
  assert.equal(body.utc_offset, "+09:00");
  // v1.1.0 additive fields present on the route output.
  assert.ok(typeof body.tz_abbreviation === "string" && body.tz_abbreviation.length > 0);
  assert.ok(typeof body.is_weekend === "boolean");
  assert.match(body.start_of_day_utc, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.match(body.end_of_day_utc, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

  const missing = await fetchHandler(req("/ts"), {}, {});
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error, "missing or invalid at");

  const badTz = await fetchHandler(req("/ts?at=0&tz=Mars/Olympus"), {}, {});
  assert.equal(badTz.status, 400);
  assert.equal((await badTz.json()).error, "unsupported timezone");

  const badAt = await fetchHandler(req("/ts?at=garbage"), {}, {});
  assert.equal(badAt.status, 400);

  // v1.2.0 (C-1043): naive date-time gets a distinct honest 400, not a local guess.
  const naive = await fetchHandler(req("/ts?at=2026-12-23T05:00"), {}, {});
  assert.equal(naive.status, 400);
  const nb = await naive.json();
  assert.equal(nb.error, "missing timezone offset");
  assert.match(nb.hint, /deterministic/);
  // date-only works on the route (UTC midnight), v1.2.0
  const donly = await fetchHandler(req("/ts?at=2026-12-23&tz=Asia/Tokyo"), {}, {});
  assert.equal(donly.status, 200);
  const db = await donly.json();
  assert.equal(db.utc_offset, "+09:00");
});

test("GET /now returns a normalized current time", async () => {
  const res = await fetchHandler(req("/now"), {}, {});
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.timezone, "UTC");
  assert.match(body.iso_utc, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.ok(body.support.includes("0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6"));
});

test("non-GET -> 405; unknown route -> 404 with routes list", async () => {
  const res = await fetchHandler(req("/version", "POST"), {}, {});
  assert.equal(res.status, 405);
  const res2 = await fetchHandler(req("/nope"), {}, {});
  assert.equal(res2.status, 404);
  assert.ok((await res2.json()).routes.includes("/ts"));
});

test("landing page carries the funding footer (K-0295)", async () => {
  const res = await fetchHandler(req("/"), {}, {});
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.ok(html.includes("0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6"));
});

test("self-pin: CONFIG.version literal matches this test pin", async () => {
  // index.js CONFIG.version is the single source; guard against a silent bump.
  const src = await import("./index.js").then((m) => m.CONFIG.version);
  assert.equal(src, CONFIG.version);
  assert.match(CONFIG.version, /^[0-9]+\.[0-9]+\.[0-9]+$/);
  assert.equal(CONFIG.version, "1.3.0"); // v1.3.0 ship pin (C-1047, cycle 11032)
});

// ---------------------------------------------------------------------------
// v1.3.0 (C-1047): tz=<IANA> escape hatch for naive inputs
// ---------------------------------------------------------------------------

test("parseNaiveDateTimeParts: strict wall-clock parsing (v1.3.0)", () => {
  const p = parseNaiveDateTimeParts("2026-12-25T09:00");
  assert.ok(p);
  assert.equal(p.wall.year, 2026); assert.equal(p.wall.month, 12); assert.equal(p.wall.day, 25);
  assert.equal(p.wall.hour, 9); assert.equal(p.wall.minute, 0); assert.equal(p.wall.second, 0);
  assert.equal(p.wallMs, Date.UTC(2026, 11, 25, 9, 0, 0));
  // seconds accepted
  const p2 = parseNaiveDateTimeParts("2026-12-25 09:30:45");
  assert.ok(p2); assert.equal(p2.wall.second, 45);
  // rejects offset-carrying strings (those take the normal path), garbage, out-of-range
  assert.equal(parseNaiveDateTimeParts("2026-12-25T09:00Z"), null);
  assert.equal(parseNaiveDateTimeParts("2026-12-25T09:00+09:00"), null);
  assert.equal(parseNaiveDateTimeParts("2026-12-25T25:00"), null);
  assert.equal(parseNaiveDateTimeParts("2026-02-30T09:00"), null);
  assert.equal(parseNaiveDateTimeParts("2026-12-25"), null); // date-only is not a naive date-time
  assert.equal(parseNaiveDateTimeParts(null), null);
});

test("naiveInZone: deterministic conversion + honest null on DST edges (v1.3.0)", () => {
  // Normal: Tokyo wall 09:00 -> 00:00Z (offset +09:00).
  const p = parseNaiveDateTimeParts("2026-12-25T09:00");
  const r = naiveInZone(p.wall, p.wallMs, "Asia/Tokyo");
  assert.ok(r);
  assert.equal(r.ms, Date.UTC(2026, 11, 25, 0, 0, 0));
  assert.equal(r.offMin, 540);
  // Summer/winter New York.
  const sum = parseNaiveDateTimeParts("2026-07-15T12:00");
  const rs = naiveInZone(sum.wall, sum.wallMs, "America/New_York");
  assert.equal(rs.ms, Date.UTC(2026, 6, 15, 16, 0, 0)); assert.equal(rs.offMin, -240);
  const win = parseNaiveDateTimeParts("2026-01-15T12:00");
  const rw = naiveInZone(win.wall, win.wallMs, "America/New_York");
  assert.equal(rw.ms, Date.UTC(2026, 0, 15, 17, 0, 0)); assert.equal(rw.offMin, -300);
  // KILL-GATE ambiguous fall-back wall clock (2026-11-01 01:30 NY occurs twice):
  // honest null -> route answers 400, never guesses.
  const amb = parseNaiveDateTimeParts("2026-11-01T01:30");
  assert.equal(naiveInZone(amb.wall, amb.wallMs, "America/New_York"), null);
  // KILL-GATE spring-forward gap (2026-03-08 02:30 NY does not exist):
  const gap = parseNaiveDateTimeParts("2026-03-08T02:30");
  assert.equal(naiveInZone(gap.wall, gap.wallMs, "America/New_York"), null);
  // Unambiguous instants adjacent to the transition still resolve.
  const pre = parseNaiveDateTimeParts("2026-11-01T00:30");
  const rpre = naiveInZone(pre.wall, pre.wallMs, "America/New_York");
  assert.equal(rpre.ms, Date.UTC(2026, 10, 1, 4, 30)); assert.equal(rpre.offMin, -240);
  const post = parseNaiveDateTimeParts("2026-11-01T03:30");
  const rpost = naiveInZone(post.wall, post.wallMs, "America/New_York");
  assert.equal(rpost.ms, Date.UTC(2026, 10, 1, 8, 30)); assert.equal(rpost.offMin, -300);
  // UTC and half-hour zones.
  const u = parseNaiveDateTimeParts("2026-12-25T09:00");
  assert.equal(naiveInZone(u.wall, u.wallMs, "UTC").ms, Date.UTC(2026, 11, 25, 9, 0, 0));
  const k = parseNaiveDateTimeParts("2026-12-25T09:00");
  assert.equal(naiveInZone(k.wall, k.wallMs, "Asia/Kolkata").ms, Date.UTC(2026, 11, 25, 3, 30));
});

test("GET /ts naive+tz=Asia/Tokyo: deterministic UTC conversion + provenance (v1.3.0)", async () => {
  const res = await fetchHandler(req("/ts?at=2026-12-25T09:00&tz=Asia/Tokyo"), {}, {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.iso_utc, "2026-12-25T00:00:00Z");
  assert.equal(body.utc_offset, "+09:00");
  assert.equal(body.tzUsed, "Asia/Tokyo");
  assert.equal(body.tzInput, "Asia/Tokyo");
  assert.equal(body.timezone, "Asia/Tokyo");
  assert.equal(body.local_time, "09:00:00");
});

test("GET /ts naive+invalid tz -> 400; naive without tz still 400 (v1.3.0 regression)", async () => {
  const bad = await fetchHandler(req("/ts?at=2026-12-25T09:00&tz=Not/AZone"), {}, {});
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "unsupported timezone");
  // C-1043 contract unchanged: naive without tz is still an honest 400.
  const naive = await fetchHandler(req("/ts?at=2026-12-25T09:00"), {}, {});
  assert.equal(naive.status, 400);
  assert.equal((await naive.json()).error, "missing timezone offset");
});

test("GET /ts offset-input ignores tz for conversion; provenance null tzInput (v1.3.0)", async () => {
  // Input carries its own offset: conversion is exact; tz is display-zone only;
  // tzInput stays null (the offset, not tz, determined the instant).
  const res = await fetchHandler(req("/ts?at=2026-12-25T09:00:00%2B09:00&tz=America/New_York"), {}, {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.iso_utc, "2026-12-25T00:00:00Z"); // 09:00+09:00 = 00:00Z, NOT reinterpreted
  assert.equal(body.tzInput, null);
  assert.equal(body.tzUsed, "America/New_York"); // display zone
  assert.equal(body.timezone, "America/New_York");
  assert.equal(body.local_time, "19:00:00"); // 00:00Z = 19:00 EST previous day
  assert.equal(body.local_date, "2026-12-24");
  // Unix input: tzInput null, tzUsed = display zone.
  const unix = await fetchHandler(req("/ts?at=1767238200&tz=Asia/Tokyo"), {}, {});
  const ub = await unix.json();
  assert.equal(ub.tzInput, null);
  assert.equal(ub.tzUsed, "Asia/Tokyo");
});

test("GET /ts ambiguous DST wall clock -> honest 400 (v1.3.0 kill-gate)", async () => {
  // 2026-11-01T01:30 in New York occurs twice (EDT and EST) - no single instant.
  const res = await fetchHandler(req("/ts?at=2026-11-01T01:30&tz=America/New_York"), {}, {});
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, "ambiguous wall clock in zone");
  assert.match(body.hint, /offset/);
  // Spring-forward gap: 2026-03-08T02:30 does not exist in New York.
  const gap = await fetchHandler(req("/ts?at=2026-03-08T02:30&tz=America/New_York"), {}, {});
  assert.equal(gap.status, 400);
  assert.equal((await gap.json()).error, "ambiguous wall clock in zone");
});