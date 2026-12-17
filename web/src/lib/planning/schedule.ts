/**
 * The night schedule: one night cut into long blocks, one target each, so the
 * whole of the dark time is used even where walls and trees hide half the sky.
 *
 * Every 10-min sample of darkness is worth, for a target and a filter:
 *   1 hour of imaging (the time itself: covering the night comes first), plus
 *   v / vmax, where v is the per-sample form of plan.ts `filterValue`:
 *   (moonless sky ÷ the sky now) × need × opportunity (1 + sensitivity with the
 *   moon down, 1 − sensitivity with it up) × stage weight. When Astrospheric
 *   covers the night, your sky rule's filter for the target leads (it takes the
 *   target's highest need), as it does for the ranking (skyrule.ts).
 * Need stops counting once a filter's remaining goal hours are used up; the
 * time itself still counts (more time on a target is never wasted).
 *
 * A dynamic programme over the samples picks the blocks: a block is one target
 * over part of one of its usable runs (dark, above the floor and the horizon
 * profile, not behind a blocked zone), at least `minBlockHours` long (a last block ending at dawn may be
 * shorter, 30 min at least). Each change of target costs `switchCost`, and each
 * filter used in the night costs `flatCost` (one more flat set): the programme
 * runs once per set of filters (up to 4) and the best total wins, so targets
 * that share filters are preferred.
 *
 * Your targets and active plans come first; gaps none of them can use are then
 * offered to new ideas (Telescopius list targets first), filters already in the
 * night's flats being free. Inside a block, each sample takes the best filter of
 * the set, then runs shorter than an hour are merged, so the filter changes are
 * few ("OIII until moonrise, then Hα"). Time behind a degraded zone (a cable) is
 * used like any other and listed on the block (`degraded`).
 *
 * Advice only: nothing is sent to NINA.
 */

import { altAz, horizonAt, usableAt, type HorizonRule, type NightGrid, type TargetSample } from "./night";
import { blockedAt, obstructionAt, zoneRuns } from "./obstructions";
import { evaluateNight } from "./evaluate";
import { moonlightNl, skyRate, type FilterSky } from "./skymodel";
import { ruleFilter, type NightSky } from "./skyrule";
import type { FilterLetter } from "./rig";
import { angularSeparation } from "@/lib/astro/angles";
import type { Obstruction, ScheduleSettings } from "./types";
import { fieldSampler, FIELD_STEP_MS, type Field, type FieldWindow } from "./field";

export const SCHEDULE_DEFAULTS: ScheduleSettings = { minBlockHours: 2, flatCost: 1, switchCost: 0.25, ideasForGaps: true, maxObstructionPct: 5 };

export type ScheduleOptions = ScheduleSettings & {
  /** Lock this target on all of its usable time; the rest of the night is filled around it. */
  main?: string | null;
  /** Targets left out tonight. */
  exclude?: string[];
};

export type CandidateKind = "library" | "plan" | "idea";

export type ScheduleCandidate = {
  camera?: { fields: Field[]; fov: { width: number; height: number }; subSeconds: Partial<Record<FilterLetter, number>> };
  key: string;
  title: string;
  subtitle: string;
  kind: CandidateKind;
  ra: number;
  dec: number;
  /** Filters wanted (need > 0), in suggestion order. */
  letters: FilterLetter[];
  need: Partial<Record<FilterLetter, number>>;
  /** Goal hours still missing per filter; absent or null: no cap. */
  remaining: Partial<Record<FilterLetter, number | null>>;
  /** 0–1: what a bright reference moon costs each filter (plan.ts). */
  sensitivity: Partial<Record<FilterLetter, number>>;
  weight: number;
  /** On one of your Telescopius lists (ideas): offered before catalog ideas. */
  listed?: boolean;
};

export type ScheduleSegment = { letter: FilterLetter; start: number; end: number; hours: number; subSeconds?: number; lastStart?: number };

export type ScheduleAlternative = { key: string; title: string; kind: CandidateKind; coverage: number; sharesFilters: boolean };

export type ScheduleBlock = {
  field?: {
    peak: number;
    limit: number;
    fields: Field[];
    fov: { width: number; height: number };
    stop?: FieldWindow["stop"];
  };
  key: string;
  title: string;
  subtitle: string;
  kind: CandidateKind;
  ra: number;
  dec: number;
  start: number;
  end: number;
  hours: number;
  segments: ScheduleSegment[];
  /** Why the block stops: dawn, the target sinks or goes behind the horizon, or the next one is worth more. */
  endReason: string;
  /** Stretches of the block behind a degraded zone (a cable): still shot, with less light and maybe a streak. */
  degraded?: { label: string; start: number; end: number }[];
  /** Locked by you (`main`). */
  main: boolean;
  /** Others up for at least 80 % of this block, best first. */
  alternatives: ScheduleAlternative[];
};

export type ScheduleGap = { start: number; end: number; hours: number; reason: string };

export type NightSchedule = {
  blocks: ScheduleBlock[];
  /** Filters used in the night: one flat set each. */
  flats: FilterLetter[];
  coveredHours: number;
  darkHours: number;
  gaps: ScheduleGap[];
  /** Set when the requested main target could not be scheduled. */
  note: string | null;
  computeMs: number;
};

/** A compact form for calendar nights, tiles and the phone. */
export type ScheduleSummary = {
  blocks: { key: string; title: string; kind: CandidateKind; start: number; end: number; letters: FilterLetter[] }[];
  coveredHours: number;
  darkHours: number;
  flats: FilterLetter[];
};

export const summarizeSchedule = (s: NightSchedule): ScheduleSummary => ({
  blocks: s.blocks.map((b) => ({ key: b.key, title: b.title, kind: b.kind, start: b.start, end: b.end, letters: [...new Set(b.segments.map((x) => x.letter))] })),
  coveredHours: s.coveredHours,
  darkHours: s.darkHours,
  flats: s.flats,
});

/** Short runs at dawn: at least this long. */
const SHORT_LAST_MINUTES = 30;
/** Filter runs inside a block shorter than this are merged into a neighbour. */
const MIN_SEGMENT_MINUTES = 60;
/** Most filters (flat sets) considered for one night. */
const MAX_FLATS = 4;
/** Your sky rule's filter for a target leads: it gets the target's highest need, times this. */
const RULE_LEAD = 1.05;
/** Telescopius list ideas are offered before catalog ones. */
const LISTED_LEAD = 1.5;
const MAIN_BONUS = 10;
const MAX_TIER1 = 25;
const MAX_TIER2 = 30;

type Prepared = {
  windows: (FieldWindow | undefined)[];
  c: ScheduleCandidate;
  usable: boolean[];
  alt: number[];
  az: number[];
  /** The degraded zone the target is behind at each usable sample, else null. */
  zone: (Obstruction | null)[];
  /** v per letter per sample (0 where not usable). */
  value: Map<FilterLetter, Float64Array>;
  /** Index just past the end of the usable run containing each sample (0 where not usable). */
  runEnd: Int32Array;
  usableCount: number;
  main: boolean;
};

function prepare(
  c: ScheduleCandidate,
  grid: NightGrid,
  site: HorizonRule,
  skies: Partial<Record<FilterLetter, FilterSky>>,
  sky: NightSky | null,
  main: boolean,
  limit?: number,
): Prepared {
  const n = grid.samples.length;
  const usable: boolean[] = new Array(n).fill(false);
  const alt: number[] = new Array(n);
  const az: number[] = new Array(n);
  const zone: (Obstruction | null)[] = new Array(n).fill(null);
  const samples: (TargetSample & { i: number })[] = [];
  const windows: Prepared["windows"] = [];
  const check = c.camera && limit != null ? fieldSampler(site, grid.site.lat, c.camera.fields, c.camera.fov, limit) : null;
  const half = grid.stepMinutes * 30_000;
  grid.samples.forEach((s, i) => {
    const p = altAz(s.lst, c.ra, c.dec, grid.site.lat);
    alt[i] = p.alt;
    az[i] = p.az;
    if (check) {
      const end = i === n - 1 && grid.dawn != null ? grid.dawn : s.t + half;
      const w = check(s, s.t - half, end);
      windows[i] = w;
      if (w.stop) return;
      zone[i] = w.degraded;
    }
    if (check || usableAt(site, p.alt, p.az)) {
      usable[i] = true;
      if (!check) zone[i] = obstructionAt(site.obstructions, p.alt, p.az);
      samples.push({ i, t: s.t, alt: p.alt, az: p.az, moonAlt: s.moonAlt, moonSep: s.moonAlt > 0 ? angularSeparation(c.ra, c.dec, s.moonRa, s.moonDec) : 180 });
    }
  });
  const letters = c.letters.filter((l) => skies[l]);
  // Your sky rule's pick for this target tonight leads.
  const rule = samples.length && sky ? ruleFilter(sky, evaluateNight(samples, grid.stepMinutes, grid.moonIllum, letters, skies), letters, (l) => c.need[l] ?? 0) : null;
  const value = new Map<FilterLetter, Float64Array>();
  for (const l of letters) value.set(l, new Float64Array(n));
  const topNeed = Math.max(0, ...letters.map((l) => c.need[l] ?? 0));
  const needOf = (l: FilterLetter) => (rule?.letter === l ? topNeed * RULE_LEAD : (c.need[l] ?? 0));
  for (const s of samples) {
    const moon = s.moonAlt > 0 ? moonlightNl({ illumination: grid.moonIllum, altitudeDeg: s.moonAlt, separationDeg: s.moonSep, targetAltitudeDeg: s.alt }) : null;
    for (const l of letters) {
      const fs = skies[l]!;
      const sk = skyRate(fs, moon);
      const eff = sk > 0 ? fs.darkRate / sk : 0;
      const opp = Math.max(0, 1 + (s.moonAlt <= 0 ? 1 : -1) * (c.sensitivity[l] ?? 0));
      value.get(l)![s.i] = eff * needOf(l) * opp * c.weight * (c.listed ? LISTED_LEAD : 1);
    }
  }
  const runEnd = new Int32Array(n);
  for (let i = n - 1; i >= 0; i--) runEnd[i] = usable[i] ? (i + 1 < n && usable[i + 1] ? runEnd[i + 1] : i + 1) : 0;
  return { c: { ...c, letters }, usable, alt, az, zone, windows, value, runEnd, usableCount: samples.length, main };
}

/** Every filter set to try: `free` plus up to `maxExtra` more from `pool`. */
function filterSets(pool: FilterLetter[], free: FilterLetter[], maxExtra: number): FilterLetter[][] {
  const extra = pool.filter((l) => !free.includes(l));
  const out: FilterLetter[][] = [];
  const walk = (from: number, acc: FilterLetter[]) => {
    if (acc.length || free.length) out.push([...free, ...acc]);
    if (acc.length >= maxExtra) return;
    for (let i = from; i < extra.length; i++) walk(i + 1, [...acc, extra[i]]);
  };
  walk(0, []);
  return out;
}

type RawBlock = { p: Prepared; i: number; k: number };

type SolverOptions = {
  minSteps: number;
  shortSteps: number;
  switchCost: number;
  flatCost: number;
  seconds: (i: number, k: number) => number;
};

const exposure = (p: Prepared, l: FilterLetter) => p.c.camera?.subSeconds[l] ?? 0;

/**
 * Best blocks over samples [a, b) with the filters `set` (`free` ones cost nothing).
 * Returns the total (hours' worth, flats and switches taken off) and the blocks.
 */
function solve(
  preps: Prepared[],
  a: number,
  b: number,
  set: FilterLetter[],
  free: FilterLetter[],
  vmax: number,
  h: number,
  n: number,
  opts: SolverOptions,
): { score: number; blocks: RawBlock[] } {
  type Prep2 = { p: Prepared; prefix: Float64Array; ok: Uint8Array; capSteps: number; shortest: number };
  const usable: Prep2[] = [];
  for (const p of preps) {
    const letters = set.filter((l) => p.value.has(l));
    if (!letters.length) continue;
    const prefix = new Float64Array(b - a + 1);
    const ok = new Uint8Array(b - a);
    for (let i = a; i < b; i++) {
      let best = 0;
      if (p.usable[i]) {
        ok[i - a] = 1;
        for (const l of letters) best = Math.max(best, p.value.get(l)![i]);
      }
      prefix[i - a + 1] = prefix[i - a] + best / vmax;
    }
    let capSteps = 0;
    for (const l of letters) {
      const r = p.c.remaining[l];
      capSteps += r == null ? Infinity : r / h;
    }
    usable.push({ p, prefix, ok, capSteps, shortest: Math.min(...letters.map((l) => exposure(p, l))) });
  }
  const len = b - a;
  const best = new Float64Array(len + 1).fill(-Infinity);
  const from = new Int32Array(len + 1).fill(-1);
  const by = new Int32Array(len + 1).fill(-1);
  best[0] = 0;
  for (let i = 0; i < len; i++) {
    if (best[i] === -Infinity) continue;
    if (best[i] > best[i + 1]) {
      best[i + 1] = best[i];
      from[i + 1] = i;
      by[i + 1] = -1;
    }
    usable.forEach((u, ui) => {
      if (!u.ok[i]) return;
      const end = Math.min(u.p.runEnd[i + a], b) - a;
      const span = (k: number) => {
        if (u.shortest > opts.seconds(i + a, k + a)) return -Infinity;
        const steps = k - i;
        const v = (u.prefix[k] - u.prefix[i]) * Math.min(1, u.capSteps / steps);
        return h * (steps + v + (u.p.main ? MAIN_BONUS * steps : 0)) - opts.switchCost;
      };
      for (let k = i + opts.minSteps; k <= end; k++) {
        const s = best[i] + span(k);
        if (s > best[k]) {
          best[k] = s;
          from[k] = i;
          by[k] = ui;
        }
      }
      // A last block ending at dawn may be shorter.
      if (end + a === n && end - i < opts.minSteps && end - i >= opts.shortSteps) {
        const s = best[i] + span(end);
        if (s > best[end]) {
          best[end] = s;
          from[end] = i;
          by[end] = ui;
        }
      }
    });
  }
  const blocks: RawBlock[] = [];
  for (let k = len; k > 0; k = from[k]) {
    if (by[k] >= 0) blocks.unshift({ p: usable[by[k]].p, i: from[k] + a, k: k + a });
  }
  const paid = set.filter((l) => !free.includes(l)).length;
  return { score: best[len] + (blocks.length ? opts.switchCost : 0) - opts.flatCost * paid, blocks };
}

function bestOver(
  preps: Prepared[],
  a: number,
  b: number,
  free: FilterLetter[],
  maxExtra: number,
  vmax: number,
  h: number,
  n: number,
  opts: SolverOptions,
) {
  const pool = [...new Set(preps.flatMap((p) => [...p.value.keys()]))];
  let top: { score: number; blocks: RawBlock[]; set: FilterLetter[] } | null = null;
  for (const set of filterSets(pool, free, maxExtra)) {
    const r = solve(preps, a, b, set, free, vmax, h, n, opts);
    if (!top || r.score > top.score + 1e-9) top = { ...r, set };
  }
  return top;
}

/** Idle runs of samples [start, end) not covered by `blocks`. */
function idleRuns(blocks: RawBlock[], n: number): [number, number][] {
  const covered = new Uint8Array(n);
  for (const bl of blocks) for (let i = bl.i; i < bl.k; i++) covered[i] = 1;
  const out: [number, number][] = [];
  let s = -1;
  for (let i = 0; i <= n; i++) {
    if (i < n && !covered[i]) {
      if (s < 0) s = i;
    } else if (s >= 0) {
      out.push([s, i]);
      s = -1;
    }
  }
  return out;
}

/** Filters per sample inside a block, then short runs merged so the changes are few. */
function assignFilters(bl: RawBlock, set: FilterLetter[], remainingSteps: Map<FilterLetter, number>, minSeg: number, seconds: SolverOptions["seconds"]): FilterLetter[] {
  const letters = set.filter((l) => bl.p.value.has(l) && exposure(bl.p, l) <= seconds(bl.i, bl.k));
  const pick: FilterLetter[] = [];
  for (let i = bl.i; i < bl.k; i++) {
    let choice: FilterLetter | null = null;
    let fallback: FilterLetter = letters[0];
    for (const l of letters) {
      const v = bl.p.value.get(l)![i];
      if (v > bl.p.value.get(fallback)![i]) fallback = l;
      if ((remainingSteps.get(l) ?? Infinity) > 0 && (choice == null || v > bl.p.value.get(choice)![i])) choice = l;
    }
    const l = choice ?? fallback;
    pick.push(l);
    remainingSteps.set(l, (remainingSteps.get(l) ?? Infinity) - 1);
  }
  // Merge the shortest run under `minSeg` into the neighbour worth more over it, until none is left.
  for (;;) {
    const runs: { l: FilterLetter; s: number; e: number }[] = [];
    pick.forEach((l, i) => {
      const last = runs[runs.length - 1];
      if (last && last.l === l) last.e = i + 1;
      else runs.push({ l, s: i, e: i + 1 });
    });
    if (runs.length < 2) break;
    const short = runs.map((r, ri) => ({ r, ri }))
      .filter(({ r }) => r.e - r.s < minSeg || seconds(bl.i + r.s, bl.i + r.e) < exposure(bl.p, r.l))
      .sort((x, y) => x.r.e - x.r.s - (y.r.e - y.r.s))[0];
    if (!short) break;
    const worth = (l: FilterLetter) => {
      let s = 0;
      for (let i = short.r.s; i < short.r.e; i++) s += bl.p.value.get(l)![i + bl.i];
      return s;
    };
    const left = runs[short.ri - 1];
    const right = runs[short.ri + 1];
    const into = !left ? right.l : !right ? left.l : worth(left.l) >= worth(right.l) ? left.l : right.l;
    for (let i = short.r.s; i < short.r.e; i++) pick[i] = into;
  }
  return pick;
}

const deg = (x: number) => `${Math.round(x)}°`;

export function scheduleNight(input: {
  grid: NightGrid;
  site: HorizonRule;
  skies: Partial<Record<FilterLetter, FilterSky>>;
  sky: NightSky | null;
  /** Your targets and active plans. */
  targets: ScheduleCandidate[];
  /** New ideas, offered only for the gaps. */
  ideas: ScheduleCandidate[];
  options: ScheduleOptions;
}): NightSchedule {
  const t0 = Date.now();
  const { grid, site, skies, sky, options: o } = input;
  const n = grid.samples.length;
  const step = grid.stepMinutes;
  const h = step / 60;
  const empty: NightSchedule = { blocks: [], flats: [], coveredHours: 0, darkHours: grid.darkHours, gaps: [], note: null, computeMs: 0 };
  if (!n) return { ...empty, computeMs: Date.now() - t0 };
  const exclude = new Set(o.exclude ?? []);
  const mainKey = o.main && !exclude.has(o.main) ? o.main : null;
  const start = (i: number) => grid.samples[i].t - (step * 60_000) / 2;
  const end = (k: number) => (k >= n ? grid.dawn ?? grid.samples[n - 1].t + (step * 60_000) / 2 : start(k));
  const opts = {
    seconds: (i: number, k: number) => (end(k) - start(i)) / 1000,
    minSteps: Math.max(1, Math.round((o.minBlockHours * 60) / step)),
    shortSteps: Math.max(1, Math.round(SHORT_LAST_MINUTES / step)),
    switchCost: o.switchCost,
    flatCost: o.flatCost,
  };
  const minSeg = Math.max(1, Math.round(MIN_SEGMENT_MINUTES / step));

  const mainIdea = mainKey ? input.ideas.find((c) => c.key === mainKey) : undefined;
  const tier1Pool = [...input.targets, ...(mainIdea ? [mainIdea] : [])].filter((c) => !exclude.has(c.key) && c.letters.length);
  const prep1 = tier1Pool
    .map((c) => prepare(c, grid, site, skies, sky, c.key === mainKey, o.maxObstructionPct))
    .filter((p) => p.usableCount > 0 && p.value.size > 0)
    .map((p) => ({ p, worth: total(p) }))
    .sort((x, y) => Number(y.p.main) - Number(x.p.main) || y.worth - x.worth)
    .slice(0, MAX_TIER1)
    .map((x) => x.p);
  const vmax = Math.max(1e-9, ...prep1.map(maxValue));
  let note: string | null = null;
  if (mainKey && !prep1.some((p) => p.main)) note = "The chosen target has no usable window within the altitude and obstruction limits tonight.";

  const r1 = prep1.length ? bestOver(prep1, 0, n, [], MAX_FLATS, vmax, h, n, opts) : null;
  const raw: { bl: RawBlock; set: FilterLetter[] }[] = (r1?.blocks ?? []).map((bl) => ({ bl, set: r1!.set }));
  const flats = new Set<FilterLetter>();

  // Gaps: new ideas, filters already used being free.
  let prep2: Prepared[] = [];
  if (o.ideasForGaps) {
    const used = r1 ? usedFilters(r1.blocks, r1.set) : [];
    // A new target is worth setting up only for a full block: no short ones at dawn for ideas.
    const ideaOpts = { ...opts, shortSteps: opts.minSteps };
    const gaps = idleRuns(r1?.blocks ?? [], n).filter(([s, e]) => e - s >= opts.minSteps);
    if (gaps.length) {
      const inGaps = (p: Prepared) => gaps.reduce((acc, [s, e]) => acc + p.usable.slice(s, e).filter(Boolean).length, 0);
      prep2 = input.ideas
        .filter((c) => !exclude.has(c.key) && c.key !== mainKey && c.letters.length)
        .map((c) => prepare(c, grid, site, skies, sky, false))
        .map((p) => ({ p, w: inGaps(p) * (total(p) / Math.max(1, p.usableCount)) }))
        .filter((x) => x.w > 0)
        .sort((x, y) => y.w - x.w)
        .slice(0, MAX_TIER2)
        // Only project the sensors for the shortlisted ideas.
        .map(({ p }) => p.c.camera ? prepare(p.c, grid, site, skies, sky, false, o.maxObstructionPct) : p);
      const vmax2 = Math.max(vmax, ...prep2.map(maxValue));
      for (const [s, e] of gaps) {
        const r2 = prep2.length ? bestOver(prep2, s, e, used, 2, vmax2, h, n, ideaOpts) : null;
        for (const bl of r2?.blocks ?? []) raw.push({ bl, set: r2!.set });
      }
    }
  }
  raw.sort((x, y) => x.bl.i - y.bl.i);

  // Filters inside each block, goal hours tracked across blocks of the same target.
  const remaining = new Map<string, Map<FilterLetter, number>>();
  const picks = raw.map(({ bl, set }) => {
    let rem = remaining.get(bl.p.c.key);
    if (!rem) {
      rem = new Map();
      for (const [l, r] of Object.entries(bl.p.c.remaining)) if (r != null) rem.set(l as FilterLetter, r / h);
      remaining.set(bl.p.c.key, rem);
    }
    const pick = assignFilters(bl, set, rem, minSeg, opts.seconds);
    pick.forEach((l) => flats.add(l));
    return pick;
  });

  const all = [...prep1, ...prep2];
  const blocks: ScheduleBlock[] = raw.map(({ bl }, bi) => {
    const pick = picks[bi];
    const segments: ScheduleSegment[] = [];
    pick.forEach((l, j) => {
      const last = segments[segments.length - 1];
      const i = bl.i + j;
      if (last && last.letter === l) last.end = end(i + 1);
      else segments.push({ letter: l, start: start(i), end: end(i + 1), hours: 0 });
    });
    const next = raw[bi + 1]?.bl;
    const { camera } = bl.p.c;
    const stop = bl.p.windows[bl.k]?.stop;
    const last = segments[segments.length - 1];
    const seconds = camera?.subSeconds[last.letter];
    let peak = Math.max(0, ...bl.p.windows.slice(bl.i, bl.k).map((w) => w?.peak ?? 0));
    const zones = bl.p.zone.slice(bl.i, bl.k);
    // When the next slot is idle, reclaim complete subs before its first failed sample.
    // Leave one sampling interval between the last exposure and the failure.
    if (stop && seconds && seconds > 0 && next?.i !== bl.k) {
      const sub = seconds * 1000;
      const extra = Math.floor((stop.time - FIELD_STEP_MS - last.end) / sub);
      if (extra > 0 && camera) {
        const scan = fieldSampler(site, grid.site.lat, camera.fields, camera.fov, o.maxObstructionPct);
        const w = scan(grid.samples[bl.k], last.end, last.end + extra * sub);
        if (!w.stop) {
          peak = Math.max(peak, w.peak);
          zones.push(w.degraded);
          last.end += extra * sub;
        }
      }
    }
    for (const x of segments) {
      x.hours = (x.end - x.start) / 3_600_000;
      const sub = camera?.subSeconds[x.letter];
      if (sub && sub > 0) {
        x.subSeconds = sub;
        if (x.start + sub * 1000 <= x.end) x.lastStart = x.end - sub * 1000;
      }
    }
    const degraded = zoneRuns(zones, (z) => z).map((r) => ({
      label: r.zone.label, start: start(bl.i + r.from), end: Math.min(last.end, end(bl.i + r.to)),
    }));
    return {
      key: bl.p.c.key,
      title: bl.p.c.title,
      subtitle: bl.p.c.subtitle,
      kind: bl.p.c.kind,
      ra: camera?.fields.length === 1 ? camera.fields[0].ra : bl.p.c.ra,
      dec: camera?.fields.length === 1 ? camera.fields[0].dec : bl.p.c.dec,
      start: start(bl.i),
      end: last.end,
      hours: (last.end - start(bl.i)) / 3_600_000,
      segments,
      field: camera ? {
        peak, limit: o.maxObstructionPct, fields: camera.fields, fov: camera.fov, stop,
      } : undefined,
      endReason: stop?.reason ?? endReason(bl, next, site, n, raw.slice(0, bi).some((r) => r.bl.p.c.key === next?.p.c.key)),
      ...(degraded.length ? { degraded } : {}),
      main: bl.p.main,
      alternatives: alternatives(bl, all, flats),
    };
  });

  const gaps: ScheduleGap[] = idleRuns(raw.map((r) => r.bl), n).map(([s, e]) => {
    const anyUp = all.some((p) => p.usable.slice(s, e).some(Boolean));
    const previous = raw.findIndex(({ bl }) => bl.k === s);
    const from = blocks[previous]?.end ?? start(s);
    return {
      start: from,
      end: end(e),
      hours: (end(e) - from) / 3_600_000,
      reason: anyUp ? "No block fits the exposure lengths and schedule settings" : "No target available within altitude and obstruction limits",
    };
  });
  return {
    blocks,
    flats: [...flats].sort((a, b) => FILTER_ORDER.indexOf(a) - FILTER_ORDER.indexOf(b)),
    coveredHours: blocks.reduce((a, b) => a + b.hours, 0),
    darkHours: grid.darkHours,
    gaps,
    note: note ?? (mainKey && !blocks.some(b => b.main)
      ? `The main target did not fit the schedule. Check its visibility and the ${hours(o.minBlockHours)} minimum block.`
      : null),
    computeMs: Date.now() - t0,
  };
}

const FILTER_ORDER: FilterLetter[] = ["L", "R", "G", "B", "H", "O", "S"];

const hours = (x: number) => (Number.isInteger(x) ? `${x} h` : `${x.toFixed(1)} h`);

function total(p: Prepared): number {
  let s = 0;
  for (let i = 0; i < p.usable.length; i++) {
    let best = 0;
    for (const v of p.value.values()) best = Math.max(best, v[i]);
    s += best;
  }
  return s;
}

function maxValue(p: Prepared): number {
  let m = 0;
  for (const v of p.value.values()) for (const x of v) m = Math.max(m, x);
  return m;
}

function usedFilters(blocks: RawBlock[], set: FilterLetter[]): FilterLetter[] {
  return set.filter((l) => blocks.some((bl) => bl.p.value.has(l)));
}

function endReason(bl: RawBlock, next: RawBlock | undefined, site: HorizonRule, n: number, nextIsBack: boolean): string {
  if (bl.k >= n) return "Dawn";
  const k = bl.k;
  const alt = bl.p.alt[k];
  const az = bl.p.az[k];
  if (alt < site.minAlt) return `Sinks below ${deg(site.minAlt)}`;
  const floor = horizonAt(site, az);
  if (alt < floor) return `Goes behind the horizon at az ${deg(az)} (${deg(alt)}, under ${deg(floor)})`;
  const zone = blockedAt(site.obstructions, alt, az);
  if (zone) return `Goes behind ${zone.label || "a blocked zone"} at az ${deg(az)}, alt ${deg(alt)}`;
  if (next && nextIsBack) return `Still up; back to ${next.p.c.title}`;
  if (next) return `Still up; ${next.p.c.title} is worth more from here`;
  return "Still up; nothing left worth the time";
}

function alternatives(bl: RawBlock, all: Prepared[], flats: Set<FilterLetter>): ScheduleAlternative[] {
  const span = bl.k - bl.i;
  return all
    .filter((p) => p.c.key !== bl.p.c.key)
    .map((p) => {
      let up = 0;
      let worth = 0;
      for (let i = bl.i; i < bl.k; i++) {
        if (!p.usable[i]) continue;
        up++;
        let best = 0;
        for (const v of p.value.values()) best = Math.max(best, v[i]);
        worth += best;
      }
      return { p, coverage: up / span, worth };
    })
    .filter((x) => x.coverage >= 0.8 && x.worth > 0)
    .sort((x, y) => Number(x.p.c.kind === "idea") - Number(y.p.c.kind === "idea") || y.worth - x.worth)
    .slice(0, 2)
    .map(({ p, coverage }) => ({
      key: p.c.key,
      title: p.c.title,
      kind: p.c.kind,
      coverage,
      sharesFilters: [...p.value.keys()].some((l) => flats.has(l)),
    }));
}
