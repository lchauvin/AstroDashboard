/** Target plans as the engine serves them (engine/astrodash/plans.py, api_plans.py). */

export type PlanStatus = "draft" | "scheduled" | "active" | "shooting" | "done" | "archived";

export type PlanLink = { url: string; title: string | null };
export type PlanImage = { id: string; file: string; caption: string | null };
export type PlanFraming = { rotationDeg: number; cols: number; rows: number; overlapPct: number };

export type LinkCandidate = {
  revisionId: string;
  folder: string;
  catalogId: string;
  name: string;
  revision: number;
  lastNight: string | null;
  nights: number;
  reasons: ("name" | "position")[];
  separationDeg: number | null;
};

export type TargetPlanDoc = {
  id: string;
  created: number;
  updated: number;
  name: string;
  catalogId: string | null;
  commonName: string | null;
  source: "telescopius" | "catalog" | "manual";
  telescopiusId: string | null;
  aliases: string[];
  /** Degrees, J2000. */
  ra: number;
  dec: number;
  sizeArcmin: number | null;
  paDeg: number | null;
  objectClass: string | null;
  /** null: the default site / that site's floor. */
  siteId: string | null;
  minAlt: number | null;
  /** A night counts as available with at least this many hours above the limit, in darkness. */
  minHours: number;
  startDate: string | null;
  /** When you mean to stop (empty: open-ended). Shown on the plan, the list and the timeline. */
  endDate?: string | null;
  notes: string;
  links: PlanLink[];
  images: PlanImage[];
  /** Exposure lines: frames × seconds per filter, the same filter possibly more than once. Absent on old plans. */
  exposures?: PlanExposure[];
  /** Planned hours per filter letter (the sum of the exposure lines, when the plan has them). */
  hours: Record<string, number>;
  framing: PlanFraming | null;
  /** Manual status (done / archived); otherwise derived. */
  status: "done" | "archived" | null;
  linkedRevision: string | null;
  linkDismissed: string[];
  /** Goals the plan wrote into the linked revision (filter → hours). */
  goalsWritten: Record<string, number>;
  derivedStatus: PlanStatus;
  candidates: LinkCandidate[];
  linked: { revisionId: string; catalogId: string; name: string; folder: string; revision: number } | null;
};

/** Panels in the plan's mosaic (1 for a single field). */
export const panelCount = (plan: Pick<TargetPlanDoc, "framing">) => Math.max(1, (plan.framing?.cols ?? 1) * (plan.framing?.rows ?? 1));
export const mosaicLabel = (plan: Pick<TargetPlanDoc, "framing">) =>
  panelCount(plan) > 1 ? `${plan.framing!.cols} × ${plan.framing!.rows} mosaic` : null;

export type PlanExposure = { id: string; filter: string; count: number; seconds: number };

export type PlanAlertKind = "start" | "closing" | "rising" | "found";

export type PlanAlert = {
  id: string;
  planId: string;
  planName: string | null;
  kind: PlanAlertKind;
  key: string;
  title: string;
  message: string;
  created: number;
  read: number | null;
  ntfySent: number | null;
};

export const STATUS_LABEL: Record<PlanStatus, string> = {
  draft: "Draft",
  scheduled: "Scheduled",
  active: "Active",
  shooting: "Shooting",
  done: "Done",
  archived: "Archived",
};

export const STATUS_ORDER: PlanStatus[] = ["active", "shooting", "scheduled", "draft", "done", "archived"];

/** Plans that take part in tonight's planning (ranking, alerts): started and not finished. */
export const isLive = (s: PlanStatus) => s === "active" || s === "shooting";

export const planTitle = (p: Pick<TargetPlanDoc, "name" | "commonName">) => (p.commonName && p.commonName !== p.name ? `${p.name} · ${p.commonName}` : p.name);

export const imageUrl = (planId: string, file: string) => `/engine/api/plans/${planId}/images/${file}`;

/** Where a ranked target opens: its plan page for a plan ranked before it is in the Library ("plan:<id>"), else the target page. */
export const targetHref = (key: string, query = "") =>
  key.startsWith("plan:") ? `/planning/plans/${encodeURIComponent(key.slice(5))}${query}` : `/planning/target/${encodeURIComponent(key)}${query}`;
