/**
 * Pins the zones above the horizon (src/lib/planning/obstructions.ts): areas across north, a cable's width on the
 * sky, a blocked zone before a degraded one, the same answers as the engine's sky.py `obstruction_at`
 * (engine/tests/test_sky.py), and their effect on planning: a blocked zone takes usable time away and ends a
 * schedule block, a degraded one only marks it.
 */

import assert from "node:assert/strict";

import { altAz, nightGrid, usableAt, usableHours } from "../src/lib/planning/night.js";
import { blockedAt, boxZone, obstructionAt, unwrapPoints, zoneOutline, zoneSummary } from "../src/lib/planning/obstructions.js";
import { siteSkies } from "../src/lib/planning/plan.js";
import { buildRig } from "../src/lib/planning/rig.js";
import { SCHEDULE_DEFAULTS, scheduleNight, type ScheduleCandidate } from "../src/lib/planning/schedule.js";
import { nightSeries } from "../src/lib/planning/series.js";
import type { Obstruction, Site } from "../src/lib/planning/types.js";

let checks = 0;
function check(label: string, fn: () => void) {
  fn();
  checks++;
  console.log(`  ok  ${label}`);
}

const tree: Obstruction = {
  id: "t",
  label: "oak",
  mode: "blocked",
  shape: "area",
  points: [
    { az: 350, alt: 30 },
    { az: 10, alt: 30 },
    { az: 10, alt: 50 },
    { az: 350, alt: 50 },
  ],
};
const cable: Obstruction = { id: "c", label: "cable", mode: "degraded", shape: "line", width: 1, points: [{ az: 100, alt: 40 }, { az: 140, alt: 40 }] };

check("the engine's cases (test_sky.py): areas across north, a cable half a degree either side, its round ends", () => {
  const zones = [cable, tree];
  assert.equal(obstructionAt(zones, 40, 0)?.label, "oak");
  assert.equal(obstructionAt(zones, 40, 355)?.label, "oak");
  assert.equal(obstructionAt(zones, 40, 359.9 + 360)?.label, "oak");
  assert.equal(obstructionAt(zones, 25, 0), null); // sky below the canopy
  assert.equal(obstructionAt(zones, 40, 20), null);
  assert.equal(obstructionAt(zones, 40.45, 120)?.label, "cable");
  assert.equal(obstructionAt(zones, 40.6, 120), null);
  assert.equal(obstructionAt(zones, 40, 140.4)?.label, "cable"); // 0.4° of azimuth at 40° = 0.31° on the sky
  assert.equal(obstructionAt(zones, 40, 140.8), null);
  const wide: Obstruction = { ...cable, id: "w", label: "wide", width: 30, points: [{ az: 340, alt: 40 }, { az: 20, alt: 40 }] };
  assert.equal(obstructionAt([wide, tree], 40, 0)?.label, "oak");
  assert.equal(obstructionAt([wide], 40, 0)?.label, "wide");
  assert.equal(obstructionAt([], 40, 0), null);
  assert.equal(obstructionAt(undefined, 40, 0), null);
});

check("a cable keeps its width on the sky as it climbs: 1° wide at 60° spans 2° of azimuth", () => {
  const steep: Obstruction = { ...cable, points: [{ az: 200, alt: 50 }, { az: 200, alt: 70 }] };
  assert.ok(obstructionAt([steep], 60, 200.9)); // 0.9° of azimuth at 60° = 0.45° on the sky
  assert.equal(obstructionAt([steep], 60, 201.1), null);
  assert.ok(obstructionAt([steep], 50, 200.5)); // 0.5° at 50° = 0.32°
});

check("blockedAt sees only blocked zones; a degraded one is open sky to it", () => {
  assert.equal(blockedAt([cable], 40, 120), null);
  assert.equal(blockedAt([cable, tree], 40, 5)?.label, "oak");
});

check("points carry on through north; a box across north is one zone", () => {
  assert.deepEqual(
    unwrapPoints([{ az: 350, alt: 1 }, { az: 10, alt: 2 }, { az: 355, alt: 3 }]).map((p) => p.az),
    [350, 370, 355],
  );
  const box = boxZone(340, 20, 45, 30, "box");
  assert.equal(box.mode, "degraded");
  assert.ok(obstructionAt([box], 35, 0));
  assert.ok(obstructionAt([box], 35, 345));
  assert.equal(obstructionAt([box], 35, 25), null);
  assert.equal(obstructionAt([box], 50, 0), null);
  assert.equal(zoneSummary(box), "az 340–20°, alt 30–45°");
  const ring = boxZone(0, 360, 70, 80, "ring"); // all round: edges cut every 30°
  assert.ok([0, 90, 180, 270, 359].every((az) => obstructionAt([ring], 75, az)));
});

check("outlines: an area is its own ring, a cable one band per segment and a joint per point", () => {
  assert.equal(zoneOutline(tree).length, 1);
  const bent: Obstruction = { ...cable, points: [{ az: 100, alt: 40 }, { az: 120, alt: 45 }, { az: 140, alt: 40 }] };
  assert.equal(zoneOutline(bent).length, 2 + 3);
  // Every band corner is half the width from the cable, on the sky.
  const band = zoneOutline(cable, 1)[0];
  for (const p of band) assert.ok(Math.abs(Math.abs(p.alt - 40) - 0.5) < 1e-9);
});

// Planning: M 42 over an open site, a zone where it is at the middle of its usable night.
const open: Site = { id: "o", name: "Open", lat: 45.54, lon: -73.54, elevation: 30, sqm: 18, minAlt: 20, horizon: [], isDefault: true, notes: "" };
const grid = nightGrid(open, "2026-12-09", 10);
const M42 = { ra: 83.82, dec: -5.39 };
const up = grid.samples.map((s) => ({ s, ...altAz(s.lst, M42.ra, M42.dec, open.lat) })).filter((p) => p.alt >= open.minAlt);
const mid = up[Math.floor(up.length / 2)];
// A box 6° of azimuth wide around it, from 2° under to 2° above: the target crosses it in about half an hour.
const zone = (mode: Obstruction["mode"]): Obstruction => ({ ...boxZone(mid.az - 3, mid.az + 3, mid.alt - 2, mid.alt + 2, "the cable"), mode });
const at = (mode: Obstruction["mode"]): Site => ({ ...open, obstructions: [zone(mode)] });

check("a blocked zone takes usable time away; a degraded one doesn't", () => {
  const none = usableHours(grid, open, M42.ra, M42.dec);
  const blocked = usableHours(grid, at("blocked"), M42.ra, M42.dec);
  assert.equal(usableHours(grid, at("degraded"), M42.ra, M42.dec), none);
  assert.ok(blocked < none && blocked >= none - 1.5, `${blocked} vs ${none}`);
  assert.equal(usableAt(at("blocked"), mid.alt, mid.az), false);
  assert.equal(usableAt(at("degraded"), mid.alt, mid.az), true);
});

check("the night series marks the time behind the zone, with its mode", () => {
  const pts = nightSeries(at("degraded"), grid, M42.ra, M42.dec);
  const behind = pts.filter((p) => p.zone);
  assert.ok(behind.length >= 1 && behind.every((p) => p.zone!.mode === "degraded" && p.zone!.label === "the cable"));
  assert.ok(nightSeries(open, grid, M42.ra, M42.dec).every((p) => p.zone === null));
});

const rig = buildRig(null, null);
const skies = siteSkies(rig, open, null);
const cand: ScheduleCandidate = { key: "M 42", title: "M 42", subtitle: "", kind: "library", ra: M42.ra, dec: M42.dec, letters: ["H"], need: { H: 1 }, remaining: {}, sensitivity: {}, weight: 1 };
const schedule = (site: Site) => scheduleNight({ grid, site, skies, sky: null, targets: [cand], ideas: [], options: { ...SCHEDULE_DEFAULTS, minBlockHours: 1, ideasForGaps: false } });

check("the schedule shoots through a degraded zone and lists it on the block", () => {
  const s = schedule(at("degraded"));
  const b = s.blocks.find((x) => x.start <= mid.s.t && mid.s.t < x.end);
  assert.ok(b, "a block over the zone");
  assert.equal(b.degraded?.length, 1);
  assert.equal(b.degraded![0].label, "the cable");
  assert.ok(b.degraded![0].start <= mid.s.t && mid.s.t < b.degraded![0].end);
  assert.ok(schedule(open).blocks.every((x) => !x.degraded));
});

check("a blocked zone splits the night, and the block before it says why it ends", () => {
  const s = schedule(at("blocked"));
  assert.ok(!s.blocks.some((x) => x.start <= mid.s.t && mid.s.t < x.end), "nothing scheduled behind it");
  assert.ok(s.blocks.some((x) => x.endReason.startsWith("Goes behind the cable")), s.blocks.map((x) => x.endReason).join(" | "));
});

console.log(`verify-obstructions: ${checks} checks passed`);
