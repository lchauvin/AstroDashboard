// Shapes returned by the engine's time budget endpoints (engine/astrodash/timebudget.py).

export type BudgetKind =
  | "exposure"
  | "rejected"
  | "download"
  | "dither"
  | "focus"
  | "filter"
  | "flip"
  | "target"
  | "clouds"
  | "pause"
  | "before"
  | "after";

/** [kind, start ISO, end ISO, filter (exposures), target index (exposures)] */
export type BudgetInterval = [BudgetKind, string, string, string | null, number | null];

export interface BudgetAdvice {
  level: "ok" | "info" | "warn";
  code: string;
  text: string;
}

export interface NightBudget {
  date: string;
  site: [number, number] | null;
  dark: { start: string | null; end: string | null; kind: "astronomical" | "nautical" | null; seconds: number | null };
  frames: number;
  first?: string;
  last?: string;
  labels: Record<BudgetKind, string>;
  kinds: BudgetKind[];
  intervals: BudgetInterval[];
  totals: Partial<Record<BudgetKind, number>>;
  twilight: { exposure?: number; frames?: number };
  efficiency: number | null;
  targets: { target: string; revisionId: string | null; session: string | null; frames: number; seconds: number; filters: string[] }[];
  dithers: { count: number; seconds: number; meanS: number; medianS: number; everyFrames: number; perFilter: Record<string, number> } | null;
  autofocus: { count: number; seconds: number; meanS: number; withFilterChange: number } | null;
  frameOverhead: { exposure: number | null; frames: number; seconds: number; share: number | null; downloadS: number } | null;
  advice: BudgetAdvice[];
}

export interface NightBudgetRow {
  date: string;
  dark: NightBudget["dark"];
  frames: number;
  totals: Partial<Record<BudgetKind, number>>;
  efficiency: number | null;
  first: string | null;
  last: string | null;
  targets: string[];
  sessions: { target: string; revisionId: string | null; session: string | null }[];
  dithers: number;
  autofocus: number;
}

/** Overheads: time the rig spent between exposures doing its job. */
export const OVERHEAD_KINDS: BudgetKind[] = ["download", "dither", "focus", "filter", "flip", "target"];
/** Lost: no frame at all, for reasons outside the sequence's routine. */
export const LOST_KINDS: BudgetKind[] = ["clouds", "pause", "before", "after"];

/** Fill of each kind on the night's bar (exposures take their filter's colour instead). */
export const KIND_FILL: Record<BudgetKind, string> = {
  exposure: "var(--filter-other)",
  rejected: "var(--filter-other)",
  download: "color-mix(in srgb, var(--color-text) 22%, transparent)",
  dither: "var(--color-accent-400)",
  focus: "var(--budget-focus)",
  filter: "var(--budget-filter)",
  flip: "var(--status-warn)",
  target: "var(--color-accent)",
  clouds: "var(--text-muted)",
  pause: "color-mix(in srgb, var(--color-text) 40%, transparent)",
  before: "transparent",
  after: "transparent",
};

export const sum = (totals: Partial<Record<BudgetKind, number>>, kinds: BudgetKind[]) =>
  kinds.reduce((s, k) => s + (totals[k] ?? 0), 0);

export function clock(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit", hour12: false });
}
