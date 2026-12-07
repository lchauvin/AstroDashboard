/**
 * Measured SNR (PLAN §6.10): what the next hour adds to a target's SNR in a filter, relative (the goals table's "SNR Gain +1h": "+5.8 %").
 *
 * The engine measures it (engine/astrodash/match.py `snr_stats`): Match's quality q = (contrast ÷ noise)² adds up
 * over subs like SNR², so the stack's SNR is √Σq, and an hour more at the target's average quality per hour gives
 * √(Σq + rate) / √Σq. Only that ratio is shown: the absolute SNR depends on where the nebula is measured and is no
 * goal anyone can judge (2026-12-07), so there is no SNR goal either. The ratio barely depends on the measurement's
 * scale, only on how many hours the filter has, each weighted by how good its night was. `project` mirrors
 * match.py's `project`, and scripts/verify-measured-snr.ts pins it to it.
 *
 * No heavy imports: used in the browser too.
 */

import type { MatchFilter, SnrPanel } from "./types";

export const SNR_Z = 1.2816;

/** A panel (or the single field) with at least one measured night. */
export type SnrStats = Required<Omit<SnrPanel, "panel" | "snr" | "low" | "high" | "q" | "cv" | "hours" | "outline">> & {
  panel: string | null;
  snr: number;
  low: number;
  high: number;
  cv: number | null;
};

export type SnrRange = { snr: number; low: number; high: number };

function futureSigma(st: SnrStats, hours: number): number {
  const k = Math.max(1, hours / st.hoursPerNight);
  return st.sigma * Math.sqrt(1 / k + 1 / st.nights);
}

/** SNR with `extraHours` more good hours (and the unmeasured ones) at the average rate, and its range. */
export function project(st: SnrStats, extraHours: number): SnrRange {
  const later = st.unmeasuredHours + Math.max(0, extraHours);
  const q = st.qMeasured + st.rate * later;
  const sf = later > 0 ? SNR_Z * futureSigma(st, later) : 0;
  const samp = SNR_Z * st.qSampling;
  const lo = q - Math.hypot(samp, st.rate * later * (1 - Math.exp(-sf)));
  const hi = q + Math.hypot(samp, st.rate * later * (Math.exp(sf) - 1));
  return { snr: Math.sqrt(q), low: Math.sqrt(Math.max(0, lo)), high: Math.sqrt(hi) };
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

/** The filter's SNR with `extraHours` more good hours in all: a mosaic's are shared equally, and its weakest panel
 * is the one that counts. */
export function projectFilter(f: Extract<FilterSnr, { state: "ok" }>, extraHours: number): SnrRange & { panel: string | null } {
  const n = f.panels.length;
  const each = f.panels.map((p) => ({ ...project(p, extraHours / n), panel: n > 1 ? p.panel : null }));
  return each.reduce((a, b) => (b.snr < a.snr ? b : a));
}

/** What the next good hour adds to the SNR, relative: 0.058 for +5.8 %. */
export function hourGain(f: Extract<FilterSnr, { state: "ok" }>): number {
  const now = projectFilter(f, 0);
  if (now.snr <= 0) return 0;
  const next = projectFilter(f, 1);
  return next.snr / now.snr - 1;
}

/** The gain as shown: "+4.6 %" (one decimal under 10 %), "+12 %". */
export function fmtGain(x: number): string {
  return `+${(x * 100).toFixed(x * 100 < 9.95 ? 1 : 0)} %`;
}

/** How much the next hour still matters, in steps: 25 % or more, 10–25 %, 5–10 %, under 5 %. Judged on the figure as
 * shown, so "+5.0 %" is never in the step below 5 %. */
export type GainLevel = "high" | "fair" | "low" | "marginal";
export const GAIN_STEPS: [number, GainLevel][] = [
  [25, "high"],
  [10, "fair"],
  [5, "low"],
];
export function gainLevel(x: number): GainLevel {
  const shown = Number(fmtGain(x).slice(1, -2));
  return GAIN_STEPS.find(([min]) => shown >= min)?.[1] ?? "marginal";
}

/** Why a filter has no gain to show, in a sentence (null: it has one). */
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
