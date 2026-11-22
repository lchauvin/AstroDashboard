/**
 * Pins the plan visibility (src/lib/planning/visibility.ts) and the framing
 * maths (ninaTarget.ts) to cases whose answer is known.
 */

import assert from "node:assert/strict";

import { angularSeparation } from "../src/lib/astro/angles.js";
import { parseDec, parseRa } from "../src/lib/planning/coords.js";
import { mosaicSize, ninaTarget, offsetToRaDec, panels, rotate } from "../src/lib/planning/ninaTarget.js";
import type { Site } from "../src/lib/planning/types.js";
import { summarize, windows, yearVisibility, type VisNight } from "../src/lib/planning/visibility.js";

let checks = 0;
function check(label: string, fn: () => void) {
  fn();
  checks++;
  console.log(`  ok  ${label}`);
}

const home: Site = { id: "home", name: "Home", lat: 45.54, lon: -73.54, elevation: 30, sqm: 18, minAlt: 20, horizon: [], isDefault: true, notes: "" };
const START = "2026-07-01";

console.log("visibility");
const m42 = yearVisibility(home, 30, 83.82, -5.39, START, 365);
const m42w = windows(m42, 1);

check("M 42 from 45.5°N: one winter window (Oct/Nov → Feb/Mar), none in summer", () => {
  assert.equal(m42w.length, 1, JSON.stringify(m42w));
  const w = m42w[0];
  assert.ok(w.start >= "2026-09-20" && w.start <= "2026-11-30", w.start);
  assert.ok(w.end >= "2027-02-01" && w.end <= "2027-04-15", w.end);
  assert.ok(Math.abs(w.peakAlt - (90 - 45.54 - 5.39)) < 1.5, `peak ${w.peakAlt}`);
  assert.equal(m42.find((n) => n.date === "2026-07-15")!.hours, 0);
});

check("M 42: a higher limit gives a shorter window", () => {
  const w35 = windows(yearVisibility(home, 37, 83.82, -5.39, START, 365), 1);
  assert.ok(w35.length === 1 && w35[0].start > m42w[0].start && w35[0].end < m42w[0].end);
});

check("M 42 never reaches 50° from 45.5°N", () => {
  const n = yearVisibility(home, 50, 83.82, -5.39, START, 365);
  const s = summarize(n, windows(n, 1), START, 50, 1);
  assert.ok(s.never && /Never above 50°/.test(s.text), s.text);
});

check("Circumpolar NGC 7000 above 30°: available nearly all year (one window, bridging short summer nights)", () => {
  const n = yearVisibility(home, 30, 314.7, 44.3, START, 365);
  const w = windows(n, 1);
  assert.ok(w.length >= 1);
  assert.ok(w.reduce((a, x) => a + x.nights, 0) > 300, String(w.reduce((a, x) => a + x.nights, 0)));
});

check("Summary from inside the window names the end and says it sinks", () => {
  const s = summarize(m42, m42w, "2027-01-10", 30, 1);
  assert.equal(s.closesOn, m42w[0].end);
  assert.ok(/until/.test(s.text) && /Sinks below 30°/.test(s.text), s.text);
  assert.ok(s.remaining && s.remaining.nights > 20 && s.remaining.moonlessHours <= s.remaining.hours);
});

check("Summary before the window gives its dates", () => {
  const s = summarize(m42, m42w, START, 30, 1);
  assert.equal(s.closesOn, null);
  assert.ok(/^Below 30° now\. Above 30°/.test(s.text), s.text);
});

check("Windows bridge gaps of a week, split longer ones", () => {
  const mk = (pattern: string): VisNight[] =>
    [...pattern].map((c, i) => ({ date: `2026-01-${String(i + 1).padStart(2, "0")}`, maxAlt: 50, hours: c === "x" ? 3 : 0, moonlessHours: 0, darkHours: 8, moonIllum: 0, moonPhase: 0 }));
  assert.equal(windows(mk("xxx.....xxx"), 1).length, 1); // 5-night gap
  assert.equal(windows(mk("xxx........xxx"), 1).length, 2); // 8-night gap
  assert.equal(windows(mk("xxx.....xxx"), 1)[0].nights, 6);
});

console.log("framing");
check("Rotation is counter-clockwise on a north-up sky (PA east of north)", () => {
  const r = rotate(0, 1, 90);
  assert.ok(Math.abs(r.x + 1) < 1e-9 && Math.abs(r.y) < 1e-9); // up → left (east)
});

check("Inverse gnomonic: 1° north and 1° east of a point", () => {
  const n = offsetToRaDec(100, 20, 0, 1);
  assert.ok(Math.abs(n.dec - 21) < 1e-3 && Math.abs(n.ra - 100) < 1e-9);
  const e = offsetToRaDec(100, 60, -1, 0); // x is west, so −1 is east
  assert.ok(e.ra > 100 && Math.abs(angularSeparation(100, 60, e.ra, e.dec) - 1) < 1e-3);
});

check("A 2×1 mosaic: panels a field width × (1 − overlap) apart, around the centre", () => {
  const ps = panels(83.82, -5.39, 3.5, 2.4, { rotationDeg: 0, cols: 2, rows: 1, overlapPct: 20 });
  assert.equal(ps.length, 2);
  assert.ok(Math.abs(angularSeparation(ps[0].ra, ps[0].dec, ps[1].ra, ps[1].dec) - 3.5 * 0.8) < 0.01);
  // Panel 1 is on the left of a north-up image, which is east: the larger RA.
  assert.ok(ps[0].ra > ps[1].ra, "panel order");
  const size = mosaicSize(3.5, 2.4, { rotationDeg: 0, cols: 2, rows: 1, overlapPct: 20 });
  assert.ok(Math.abs(size.w - 6.3) < 1e-9 && size.h === 2.4);
});

check("NINA target: sexagesimal coordinates, NegativeDec, PA in 0–360", () => {
  const t = ninaTarget("M 42", 83.82, -5.39, -10) as { Name: string; Target: { PositionAngle: number; InputCoordinates: Record<string, number | boolean> } };
  const c = t.Target.InputCoordinates;
  assert.equal(t.Name, "M 42");
  assert.equal(c.RAHours, 5);
  assert.equal(c.RAMinutes, 35);
  assert.equal(c.NegativeDec, true);
  assert.equal(c.DecDegrees, 5);
  assert.equal(c.DecMinutes, 23);
  assert.equal(t.Target.PositionAngle, 350);
});

console.log("coordinates");
check("RA and Dec typed by hand", () => {
  const close = (a: number | null, b: number) => a != null && Math.abs(a - b) < 1e-4;
  assert.ok(close(parseRa("05 35 17.3"), (5 + 35 / 60 + 17.3 / 3600) * 15));
  assert.ok(close(parseRa("5h35m17.3s"), (5 + 35 / 60 + 17.3 / 3600) * 15));
  assert.ok(close(parseRa("5:35:17.3"), (5 + 35 / 60 + 17.3 / 3600) * 15));
  assert.ok(close(parseRa("5.5h"), 82.5));
  assert.ok(close(parseRa("83.82"), 83.82));
  assert.equal(parseRa("25h"), null);
  assert.equal(parseRa("5 61 00"), null);
  assert.ok(close(parseDec("-05 23 28"), -(5 + 23 / 60 + 28 / 3600)));
  assert.ok(close(parseDec("−5°23′28″"), -(5 + 23 / 60 + 28 / 3600)));
  assert.ok(close(parseDec("+60d26m"), 60 + 26 / 60));
  assert.ok(close(parseDec("-5.39"), -5.39));
  assert.equal(parseDec("95"), null);
  assert.equal(parseDec("M 42"), null);
});

console.log(`\n${checks} checks passed`);
