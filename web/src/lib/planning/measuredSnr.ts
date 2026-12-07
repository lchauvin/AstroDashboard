/**
 * Measured SNR (PLAN §6.10): a target's SNR so far in a filter, and after more hours, with a range.
 *
 * The engine measures it (engine/astrodash/match.py `snr_stats`): Match's quality q = (contrast ÷ noise)² adds up
 * over subs like SNR², so the stack's SNR is √Σq: the nebula's mean contrast over one pixel's noise, at your pixel
 * scale. One yardstick for every target, not PixInsight's SNR. More hours are assumed to be like your past ones on
 * the target (its average quality per hour); the range (10th–90th percentile) comes from the sampling and from how
 * much the target's nights differ. An emission line is also measured in its own outline (its nebula can lie
 * elsewhere than the clearest filter's); when the two disagree by more than 25 % the range covers both, the figure
 * staying the first (`projectBoth`, `hoursToBoth`). `project` and `hoursTo` mirror match.py's `project` and `hours_to`, and
 * scripts/verify-measured-snr.ts pins them to it. engine/scripts/validate_snr.py checked the ranges against your
 * nights (2026-12-06: projected from a target's first night, its final SNR fell in the range 79 % of the time).
 *
 * No heavy imports: used in the browser too.
 */

import type { MatchFilter, SnrPanel } from "./types";

export const SNR_Z = 1.2816;
export const HOURS_MAX = 10_000;

/** One outline's stats for a panel (or the single field) with at least one measured night. */
export type BaseStats = Required<Omit<SnrPanel, "panel" | "snr" | "low" | "high" | "q" | "cv" | "hours" | "outline">> & {
  snr: number;
  low: number;
  high: number;
  cv: number | null;
};

/** A panel's stats; `outline`: the same filter in its own outline, when that disagrees (an emission line). */
export type SnrStats = BaseStats & { panel: string | null; outline?: (BaseStats & { maskFilter: string | null }) | null };

export type SnrRange = { snr: number; low: number; high: number };
export type HoursRange = { hours: number; low: number | null; high: number | null };

function futureSigma(st: BaseStats, hours: number): number {
  const k = Math.max(1, hours / st.hoursPerNight);
  return st.sigma * Math.sqrt(1 / k + 1 / st.nights);
}

/** SNR with `extraHours` more good hours (and the unmeasured ones) at the average rate, and its range. */
export function project(st: BaseStats, extraHours: number): SnrRange {
  const later = st.unmeasuredHours + Math.max(0, extraHours);
  const q = st.qMeasured + st.rate * later;
  const sf = later > 0 ? SNR_Z * futureSigma(st, later) : 0;
  const samp = SNR_Z * st.qSampling;
  const lo = q - Math.hypot(samp, st.rate * later * (1 - Math.exp(-sf)));
  const hi = q + Math.hypot(samp, st.rate * later * (Math.exp(sf) - 1));
  return { snr: Math.sqrt(q), low: Math.sqrt(Math.max(0, lo)), high: Math.sqrt(hi) };
}

/** Good hours still needed to reach `snr` (0 once reached): fewest (the range's top reaches it) to most (its bottom
 * does); a bound beyond HOURS_MAX is null. Null for a rate of zero. */
export function hoursTo(st: BaseStats, snr: number): HoursRange | null {
  if (st.rate <= 0) return null;
  const qNow = st.qMeasured + st.rate * st.unmeasuredHours;
  const solve = (bound: "low" | "high"): number | null => {
    if (project(st, 0)[bound] >= snr) return 0;
    if (project(st, HOURS_MAX)[bound] < snr) return null;
    let lo = 0;
    let hi = HOURS_MAX;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (project(st, mid)[bound] < snr) lo = mid;
      else hi = mid;
    }
    return hi;
  };
  return { hours: Math.max(0, (snr * snr - qNow) / st.rate), low: solve("high"), high: solve("low") };
}

/** `project`, its range widened to cover the other outline's when the two disagree (match.py `project_both`). */
export function projectBoth(st: SnrStats, extraHours: number): SnrRange {
  const p = project(st, extraHours);
  if (!st.outline) return p;
  const o = project(st.outline, extraHours);
  return { snr: p.snr, low: Math.min(p.low, o.low), high: Math.max(p.high, o.high) };
}

/** `hoursTo`, its range widened to cover the other outline's (match.py `hours_to_both`). */
export function hoursToBoth(st: SnrStats, snr: number): HoursRange | null {
  const h = hoursTo(st, snr);
  if (!h || !st.outline) return h;
  const o = hoursTo(st.outline, snr);
  if (!o) return { ...h, high: null };
  const lows = [h.low, o.low].filter((x): x is number => x != null);
  return { hours: h.hours, low: lows.length ? Math.min(...lows) : null, high: h.high == null || o.high == null ? null : Math.max(h.high, o.high) };
}

/** A filter's SNR state, over its panels (a single field has one). */
export type FilterSnr =
  /** No analysed night in the filter yet. */
  | { state: "unmeasured" }
  /** A mosaic panel has good hours but no analysed night in the filter. */
  | { state: "panel"; panel: string }
  /** The nebula is no brighter than what is left of the gradient: its subs disagree on its contrast. */
  | { state: "faint"; panel: string | null; cv: number | null }
  | { state: "ok"; panels: SnrStats[] };

export function filterSnr(m: MatchFilter | null | undefined): FilterSnr {
  const panels = m?.snr ?? [];
  if (!panels.length) return { state: "unmeasured" };
  const missing = panels.find((p) => p.snr == null);
  if (missing) return missing.panel && panels.length > 1 ? { state: "panel", panel: missing.panel } : { state: "unmeasured" };
  const faint = panels.find((p) => p.measurable === false);
  if (faint) return { state: "faint", panel: panels.length > 1 ? faint.panel : null, cv: faint.cv ?? null };
  return { state: "ok", panels: panels as SnrStats[] };
}

export type FilterRange = SnrRange & {
  /** A mosaic: the weakest panel, which the figure is. */
  panel: string | null;
};

/** The filter's SNR with `extraHours` more good hours in all: a mosaic's are shared equally, and the weakest panel is
 * the figure. */
export function projectFilter(f: Extract<FilterSnr, { state: "ok" }>, extraHours: number): FilterRange {
  const n = f.panels.length;
  const each = f.panels.map((p) => ({ ...projectBoth(p, extraHours / n), panel: n > 1 ? p.panel : null }));
  return each.reduce((a, b) => (b.snr < a.snr ? b : a));
}

/** Good hours still needed for every panel to reach `snr` (a mosaic: the sum of each panel's). */
export function hoursToFilter(f: Extract<FilterSnr, { state: "ok" }>, snr: number): HoursRange | null {
  const each = f.panels.map((p) => hoursToBoth(p, snr));
  if (each.some((h) => h == null)) return null;
  const sum = (k: "low" | "high") => (each.some((h) => h![k] == null) ? null : each.reduce((a, h) => a + h![k]!, 0));
  return { hours: each.reduce((a, h) => a + h!.hours, 0), low: sum("low"), high: sum("high") };
}

/** Where the filter's own outline disagrees with the clearest filter's (the weakest such panel): the SNR so far
 * measured in each, for a note. Null when they agree. */
export function outlineNote(f: Extract<FilterSnr, { state: "ok" }>): { maskFilter: string | null; inMask: number; inOwn: number } | null {
  const p = f.panels.filter((x) => x.outline).sort((a, b) => a.snr - b.snr)[0];
  if (!p?.outline) return null;
  return { maskFilter: p.outline.maskFilter, inMask: project(p, 0).snr, inOwn: project(p.outline, 0).snr };
}

/** 21, 4.3, 0.52 (`extra`: one more digit). */
export function fmtSnr(x: number, extra = 0): string {
  if (x <= 0) return "0";
  if (x >= 10) return x.toFixed(extra);
  return x >= 1 ? x.toFixed(1 + extra) : x.toPrecision(2 + extra);
}

/** "20–22", "1.08–1.13": one more digit when the two ends would read the same. */
export function fmtSnrBounds(r: SnrRange): string {
  const extra = fmtSnr(r.low) === fmtSnr(r.high) ? 1 : 0;
  return `${fmtSnr(r.low, extra)}–${fmtSnr(r.high, extra)}`;
}

/** "21 (20–22)". */
export function fmtSnrRange(r: SnrRange): string {
  return `${fmtSnr(r.snr)} (${fmtSnrBounds(r)})`;
}

/** The SNR an hour more brings, relative: "+4.6 %", "+12 %". */
export function hourGain(f: Extract<FilterSnr, { state: "ok" }>): number {
  const now = projectFilter(f, 0).snr;
  return now > 0 ? projectFilter(f, 1).snr / now - 1 : 0;
}

/** Why a filter has no SNR to show, in a sentence (null: it has one). */
export function snrPending(f: FilterSnr): string | null {
  switch (f.state) {
    case "unmeasured":
      return "Needs one analysed night in this filter.";
    case "panel":
      return `Panel ${f.panel} has no analysed night in this filter yet.`;
    case "faint":
      return `Not measurable in this filter${f.panel ? ` (panel ${f.panel})` : ""}: the nebula is no brighter than what is left of the light-pollution gradient, and its subs disagree on it${f.cv != null ? ` by ${Math.round(f.cv * 100)} %` : ""}.`;
    default:
      return f.panels.every((p) => p.rate <= 0) ? "No nebula signal measured in this filter yet." : null;
  }
}
