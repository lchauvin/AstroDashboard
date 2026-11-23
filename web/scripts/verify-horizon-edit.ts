/**
 * Pins the horizon scan's profile maths (src/lib/planning/horizonEdit.ts): resampling the detected bins, the
 * manual corrections, the simplification and the merge into the site's profile.
 */

import assert from "node:assert/strict";

import { applyEdits, FINE_RES, fineProfile, mergeIntoSite, simplify, siteProfileAt, strokeEdits, type ScanBin } from "../src/lib/planning/horizonEdit.js";

let checks = 0;
function check(label: string, fn: () => void) {
  fn();
  checks++;
  console.log(`  ok  ${label}`);
}

const truth = (az: number) => (az >= 100 && az <= 160 ? 22 + 8 * Math.sin(((az - 100) / 60) * Math.PI) : 12);
const RES = 0.35;
const bins: ScanBin[] = [];
for (let az = 90 + RES / 2; az < 170; az += RES) bins.push({ az, alt: truth(az), status: "measured", low: false });

console.log("horizon edit");

check("resampling follows the bins", () => {
  const fine = fineProfile(bins, 90, 80, RES);
  assert.equal(fine.length, Math.round(80 / FINE_RES));
  const nearStep = (az: number) => Math.abs(az - 100) < 0.5 || Math.abs(az - 160) < 0.5;
  for (const s of fine) if (s.az > 91 && s.az < 169 && !nearStep(s.az)) assert.ok(s.alt != null && Math.abs(s.alt - truth(s.az)) < 0.3, `${s.az} ${s.alt}`);
});

check("cloud, moon and no-go bins leave holes", () => {
  const holed = bins.map((b) => (b.az > 120 && b.az < 125 ? { ...b, alt: null, status: "cloud" as const } : b));
  const fine = fineProfile(holed, 90, 80, RES);
  assert.ok(fine.filter((s) => s.az > 121 && s.az < 124).every((s) => s.alt == null));
  assert.ok(fine.filter((s) => s.az > 130 && s.az < 140).every((s) => s.alt != null));
});

check("raise and lower brushes, then a drawn line", () => {
  const fine = fineProfile(bins, 90, 80, RES);
  const edited = applyEdits(fine, [
    { type: "raise", az0: 92, az1: 94, alt: 35 },
    { type: "lower", az0: 140, az1: 150, alt: 10 },
    { type: "set", points: [{ az: 160, alt: 20 }, { az: 165, alt: 30 }] },
  ], 10);
  const at = (az: number) => edited.find((s) => Math.abs(s.az - az) < FINE_RES / 2 + 1e-9)!;
  assert.equal(at(93.125).alt, 35);
  assert.ok(at(93.125).manual && !at(96.125).manual);
  assert.equal(at(145.125).alt, 10);
  assert.ok(Math.abs(at(162.625).alt! - 25.25) < 0.01, String(at(162.625).alt));
  assert.equal(at(120.125).alt, fine.find((s) => s.az === 120.125)!.alt);
});

check("a raise lower than the horizon changes nothing; edits in order", () => {
  const fine = fineProfile(bins, 90, 80, RES);
  const e = applyEdits(fine, [{ type: "raise", az0: 130, az1: 131, alt: 5 }], 10);
  assert.equal(e.find((s) => s.az === 130.125)!.alt, fine.find((s) => s.az === 130.125)!.alt);
  const e2 = applyEdits(fine, [{ type: "raise", az0: 130, az1: 131, alt: 40 }, { type: "lower", az0: 130, az1: 131, alt: 20 }], 10);
  assert.equal(e2.find((s) => s.az === 130.125)!.alt, 20);
});

check("brush strokes become few edits, without holes", () => {
  const stroke = [{ az: 100, alt: 30 }, { az: 103, alt: 30 }, { az: 104, alt: 31 }];
  const edits = strokeEdits("raise", stroke);
  assert.ok(edits.length <= 6, JSON.stringify(edits));
  const covered = edits.flatMap((e) => (e.type === "set" ? [] : [[e.az0, e.az1]]));
  assert.equal(covered[0][0], 100);
  for (let k = 1; k < covered.length; k++) assert.equal(covered[k][0], covered[k - 1][1]);
});

check("simplification stays within its tolerance", () => {
  const pts = Array.from({ length: 400 }, (_, i) => ({ az: 90 + i * 0.2, alt: truth(90 + i * 0.2) }));
  const s = simplify(pts, 0.3);
  assert.ok(s.length < 60, String(s.length));
  for (const p of pts) {
    const v = siteProfileAt(s, p.az);
    // siteProfileAt wraps, fine inside the run
    assert.ok(v != null && Math.abs(v - p.alt) <= 0.3 + 1e-9, `${p.az}: ${v} vs ${p.alt}`);
  }
});

check("a partial scan replaces only its range; the rest keeps the current profile", () => {
  const existing = [{ az: 0, alt: 15 }, { az: 90, alt: 15 }, { az: 180, alt: 25 }, { az: 270, alt: 15 }];
  const edited = applyEdits(fineProfile(bins, 90, 80, RES), [], 10).filter((s) => s.az > 90.2 && s.az < 169.8);
  const merged = mergeIntoSite(existing, edited);
  assert.ok(Math.abs(siteProfileAt(merged, 130)! - truth(130)) < 0.5);
  assert.ok(Math.abs(siteProfileAt(merged, 45)! - 15) < 0.4);
  assert.ok(Math.abs(siteProfileAt(merged, 225)! - siteProfileAt(existing, 225)!) < 0.4);
});

check("no current profile: gaps are bridged between the scan's neighbours", () => {
  const edited = applyEdits(fineProfile(bins, 90, 80, RES), [], 10).filter((s) => s.az > 90.2 && s.az < 169.8);
  const merged = mergeIntoSite([], edited);
  const v = siteProfileAt(merged, 300)!;
  assert.ok(v >= 11.5 && v <= 12.5, String(v));
});

console.log(`horizon edit: ${checks} checks passed`);
