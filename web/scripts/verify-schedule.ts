/**
 * Pins the night schedule (src/lib/planning/schedule.ts) to cases whose answer is known:
 * blocks long enough and inside each target's usable time, the most time covered, a
 * switch where a target goes behind a wall, shared filters preferred, the main target
 * kept, ideas only in the gaps, and fast enough for every page load.
 */

import assert from "node:assert/strict";

import { altAz, horizonAt, nightGrid, type NightGrid } from "../src/lib/planning/night.js";
import { siteSkies } from "../src/lib/planning/plan.js";
import { buildRig, type FilterLetter } from "../src/lib/planning/rig.js";
import { SCHEDULE_DEFAULTS, scheduleNight, type NightSchedule, type ScheduleCandidate, type ScheduleOptions } from "../src/lib/planning/schedule.js";
import type { Site } from "../src/lib/planning/types.js";

let checks = 0;
function check(label: string, fn: () => void) {
  fn();
  checks++;
  console.log(`  ok  ${label}`);
}

const rig = buildRig(null, null);
// A wall to the west (az 200–340° up to 55°) and trees to the north-east: the new site's kind of sky.
const walled: Site = {
  id: "walled",
  name: "Walled",
  lat: 45.54,
  lon: -73.54,
  elevation: 30,
  sqm: 18,
  minAlt: 25,
  horizon: [
    { az: 0, alt: 25 },
    { az: 30, alt: 45 },
    { az: 70, alt: 25 },
    { az: 195, alt: 25 },
    { az: 200, alt: 55 },
    { az: 340, alt: 55 },
    { az: 345, alt: 25 },
  ],
  isDefault: true,
  notes: "",
};
const skies = siteSkies(rig, walled, null);
// Around the new moon of December 2026: the moon does not tilt the values.
const DATE = "2026-12-09";
const grid = nightGrid(walled, DATE, 10);

const cand = (key: string, ra: number, dec: number, letters: FilterLetter[], extra: Partial<ScheduleCandidate> = {}): ScheduleCandidate => ({
  key,
  title: key,
  subtitle: "",
  kind: "library",
  ra,
  dec,
  letters,
  need: Object.fromEntries(letters.map((l) => [l, 1])),
  remaining: {},
  sensitivity: {},
  weight: 1,
  ...extra,
});

const M31 = cand("M 31", 10.68, 41.27, ["H"]);
const M42 = cand("M 42", 83.82, -5.39, ["H"]);
const IC1848 = cand("IC 1848", 42.8, 60.4, ["H"]);
const M101 = cand("M 101", 210.8, 54.35, ["H"]);
const OPTS: ScheduleOptions = { ...SCHEDULE_DEFAULTS };

const run = (targets: ScheduleCandidate[], ideas: ScheduleCandidate[] = [], o: Partial<ScheduleOptions> = {}, g: NightGrid = grid, site: Site = walled) =>
  scheduleNight({ grid: g, site, skies, sky: null, targets, ideas, options: { ...OPTS, ...o } });

const usableAt = (c: ScheduleCandidate, t: number, g: NightGrid, site: Site) => {
  const s = g.samples.find((x) => Math.abs(x.t - t) < 1000);
  assert.ok(s, "sample");
  const p = altAz(s.lst, c.ra, c.dec, g.site.lat);
  return p.alt >= site.minAlt && p.alt >= horizonAt(site, p.az);
};

function assertValid(s: NightSchedule, all: ScheduleCandidate[], o: ScheduleOptions, g: NightGrid = grid, site: Site = walled) {
  const step = g.stepMinutes * 60_000;
  let prevEnd = -Infinity;
  for (const b of s.blocks) {
    assert.ok(b.start >= prevEnd - 1, "blocks overlap");
    prevEnd = b.end;
    const atDawn = Math.abs(b.end - g.dawn!) < 1000;
    assert.ok(b.hours >= o.minBlockHours - 1e-9 || (atDawn && b.hours >= 0.5 - 1e-9), `${b.title} block of ${b.hours} h`);
    const c = all.find((x) => x.key === b.key)!;
    for (let t = b.start + step / 2; t < b.end; t += step) assert.ok(usableAt(c, t, g, site), `${b.title} not usable at ${new Date(t).toISOString()}`);
    assert.ok(b.segments.length >= 1 && b.segments.every((x) => c.letters.includes(x.letter)));
  }
}

console.log("schedule");

check("Night of the new moon: dark hours and a few targets", () => {
  assert.ok(grid.darkHours > 10 && grid.moonIllum < 0.05, `${grid.darkHours} h, moon ${grid.moonIllum}`);
});

const four = [M31, M42, IC1848, M101];
const s4 = run(four);

check("A visible main target that cannot fill the minimum block explains the missed lock", () => {
  const s = run([M31], [], { main: M31.key, minBlockHours: 8 });
  assert.equal(s.blocks.length, 0);
  assert.match(s.note ?? "", /minimum block/);
});

check("Blocks are long enough and inside each target's usable time", () => assertValid(s4, four, OPTS));

check("M 31 goes behind the west wall: the schedule moves on and says why", () => {
  assert.ok(s4.blocks.length >= 2, JSON.stringify(s4.blocks.map((b) => b.title)));
  assert.ok(s4.blocks.some((b) => /behind the horizon|Sinks below/.test(b.endReason)), s4.blocks.map((b) => b.endReason).join(" | "));
});

/** The most samples any schedule with blocks ≥ minSteps (a shorter one ending at dawn) can cover: a plain recursion. */
function maxCover(targets: ScheduleCandidate[], g: NightGrid, site: Site, minSteps: number, shortSteps: number): number {
  const n = g.samples.length;
  const up = targets.map((c) => g.samples.map((s) => {
    const p = altAz(s.lst, c.ra, c.dec, g.site.lat);
    return p.alt >= site.minAlt && p.alt >= horizonAt(site, p.az);
  }));
  const memo = new Map<number, number>();
  const go = (i: number): number => {
    if (i >= n) return 0;
    if (memo.has(i)) return memo.get(i)!;
    let best = go(i + 1);
    for (const u of up) {
      let k = i;
      while (k < n && u[k]) {
        k++;
        const len = k - i;
        if (len >= minSteps || (k === n && len >= shortSteps)) best = Math.max(best, len + go(k));
      }
    }
    memo.set(i, best);
    return best;
  };
  return go(0);
}

check("Covers as much of the night as any schedule can (no switch cost, same values)", () => {
  const o = { switchCost: 0, flatCost: 0 };
  const s = run(four, [], o);
  const best = maxCover(four, grid, walled, 12, 3) * (grid.stepMinutes / 60);
  assert.ok(Math.abs(s.coveredHours - best) < grid.stepMinutes / 60, `covered ${s.coveredHours} h, best possible ${best} h`);
  assert.ok(s.coveredHours > s4.blocks[0].hours, "more than one target's worth");
});

check("Prefers the target sharing tonight's filters (one flat set, not two)", () => {
  const twinH = cand("Twin H", 83.82, -5.39, ["H"]);
  const twinO = cand("Twin O", 83.82, -5.39, ["O"], { sensitivity: { O: 0.05 } });
  const s = run([M31, twinH, twinO]);
  assert.deepEqual(s.flats, ["H"], JSON.stringify(s.blocks.map((b) => [b.title, b.segments.map((x) => x.letter)])));
  assert.ok(s.blocks.some((b) => b.key === "Twin H"));
  // Without the flat cost OIII's moonless bonus wins.
  const free = run([M31, twinH, twinO], [], { flatCost: 0 });
  assert.ok(free.blocks.some((b) => b.key === "Twin O"));
});

check("A locked main target gets all of its usable time", () => {
  const s = run(four, [], { main: "M 101" });
  const mine = s.blocks.filter((b) => b.key === "M 101");
  assert.ok(mine.length && mine.every((b) => b.main));
  const up = grid.samples.filter((x) => usableAt(M101, x.t, grid, walled)).length * (grid.stepMinutes / 60);
  const got = mine.reduce((a, b) => a + b.hours, 0);
  assert.ok(got >= up - grid.stepMinutes / 60 || up < OPTS.minBlockHours, `${got} of ${up} h`);
});

check("An excluded target is left out", () => {
  const s = run(four, [], { exclude: ["M 31"] });
  assert.ok(!s.blocks.some((b) => b.key === "M 31"));
});

check("Ideas only fill gaps your targets cannot use", () => {
  const idea = cand("idea:NGC 7000", 314.7, 44.3, ["H"], { kind: "idea" });
  const ideaEverywhere = cand("idea:Polaris field", 37.95, 89.26, ["H"], { kind: "idea", weight: 5 });
  // Your targets cover what they can: an idea up all night (and worth more) must not displace them.
  const s = run(four, [ideaEverywhere, idea]);
  for (const b of s.blocks.filter((x) => x.kind === "idea")) {
    for (const c of four) {
      const step = grid.stepMinutes * 60_000;
      const usableAll = (() => {
        for (let t = b.start + step / 2; t < b.end; t += step) if (!usableAt(c, t, grid, walled)) return false;
        return true;
      })();
      assert.ok(!usableAll || b.hours < OPTS.minBlockHours, `${b.title} took time ${c.key} could use`);
    }
  }
  const withIdeas = run([M31], [ideaEverywhere]);
  assert.ok(withIdeas.blocks.some((b) => b.kind === "idea") && withIdeas.coveredHours > run([M31]).coveredHours);
  assert.equal(run([M31], [ideaEverywhere], { ideasForGaps: false }).blocks.filter((b) => b.kind === "idea").length, 0);
});

check("Goal hours: once a filter's goal is met the block moves on to the next filter", () => {
  const two = cand("Two", 42.8, 60.4, ["H", "O"], { remaining: { H: 2, O: null }, sensitivity: { O: 0, H: 0 }, need: { H: 1, O: 0.5 } });
  const s = run([two]);
  const letters = s.blocks.flatMap((b) => b.segments.map((x) => x.letter));
  assert.ok(letters.includes("H") && letters.includes("O"), JSON.stringify(s.blocks.map((b) => b.segments)));
  const hHours = s.blocks.flatMap((b) => b.segments).filter((x) => x.letter === "H").reduce((a, x) => a + x.hours, 0);
  assert.ok(hHours <= 3 + 1e-6, `H ${hHours} h for a 2 h goal`);
});

check("Your sky rule leads: an Hα-sky night shoots Hα even where OIII is needed more", () => {
  const t = cand("Rule", 42.8, 60.4, ["O", "H"], { need: { O: 0.8, H: 0.2 } });
  const hazy = scheduleNight({ grid, site: walled, skies, sky: { transparency: 25, seeing: 3 }, targets: [t], ideas: [], options: OPTS });
  assert.deepEqual(hazy.flats, ["H"], JSON.stringify(hazy.flats));
  assert.deepEqual(run([t]).flats, ["O"]);
});

check("Twenty targets, seven filters: under 60 ms a night", () => {
  const letters: FilterLetter[] = ["L", "R", "G", "B", "H", "O", "S"];
  const many = Array.from({ length: 20 }, (_, i) => cand(`T${i}`, (i * 18) % 360, 20 + (i % 5) * 10, letters.filter((_, j) => (i + j) % 2 === 0)));
  run(many);
  const t = Date.now();
  const s = run(many);
  const ms = Date.now() - t;
  assertValid(s, many, OPTS);
  assert.ok(ms < 60, `${ms} ms`);
  console.log(`      ${ms} ms, ${s.blocks.length} blocks, ${s.coveredHours.toFixed(1)} of ${s.darkHours.toFixed(1)} h, flats ${s.flats.join("")}`);
});

console.log(`\n${checks} checks passed`);
