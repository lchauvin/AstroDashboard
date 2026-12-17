/** Engine payloads for Planning (see engine/astrodash/api_planning.py). */

export type HorizonPoint = { az: number; alt: number };

/**
 * Something in the sky above the horizon line with open sky below it: a tree's canopy, a cable (obstructions.ts).
 * `area`: a polygon of az/alt vertices; `line`: a polyline `width` degrees wide on the sky (a cable). Azimuths run
 * on from one vertex to the next (350 → 365, through north), the first in [0, 360).
 * `degraded`: the time behind it is still usable, only marked (a cable far out of focus costs a share of the light
 * and adds a streak); `blocked`: not usable, as below the horizon.
 */
export type ObstructionMode = "degraded" | "blocked";
export type Obstruction = {
  id: string;
  label: string;
  mode: ObstructionMode;
  shape: "area" | "line";
  points: HorizonPoint[];
  /** `line` only: degrees across, on the sky. */
  width?: number;
};

export type Site = {
  id: string;
  name: string;
  lat: number;
  lon: number;
  elevation: number | null;
  /** Zenith sky brightness with no moon, mag/arcsec² (SQM). */
  sqm: number;
  minAlt: number;
  /** Optional per-azimuth obstruction profile, linearly interpolated (wraps at 360°). */
  horizon: HorizonPoint[];
  /** Obstructions above the horizon line, with sky below them (cables, overhanging branches). */
  obstructions?: Obstruction[];
  isDefault: boolean;
  notes: string;
  /** YYYY-MM-DD: frames before it don't calibrate this site's sky (the scope moved, the lighting changed). */
  calibrateSince?: string | null;
  /** The mount's limits for a horizon scan: lowest altitude it may point at, azimuths it must avoid. */
  scanLimits?: { floor: number; noGo: { azFrom: number; azTo: number }[] } | null;
  nights?: number;
  lastNight?: string | null;
};

export type GoalMode = "hours" | "match" | "none";
/** hours: as set; match: as good as the revision `ref` in this filter (see goals.ts). No SNR goal: an absolute SNR is
 * no goal anyone can judge; the goals table shows what the next hour adds instead (measuredSnr.ts). */
export type Goal = { mode: GoalMode; hours?: number; ref?: string };
export type Goals = Record<string, Goal>;

/**
 * Engine `match.snr_stats`: one field's SNR so far in a filter (a mosaic has one per panel). `snr: null`: the panel has
 * good hours but no measured night yet (only `unmeasuredHours` then).
 */
export type SnrPanel = {
  panel: string | null;
  snr: number | null;
  low?: number;
  high?: number;
  /** Σ quality: SNR² so far, the unmeasured hours at the average rate. */
  q?: number;
  /** Quality per good hour, averaged over the measured nights' hours. */
  rate?: number;
  /** Log spread of a night's rate around the average (the target's own nights, with a prior). */
  sigma?: number;
  nights?: number;
  hours?: number;
  hoursPerNight?: number;
  unmeasuredHours: number;
  qMeasured?: number;
  qSampling?: number;
  /** Median spread of the nebula's contrast between a night's subs; null under 3 subs a night. */
  cv?: number | null;
  measurable?: boolean;
  /**
   * An emission line measured in the clearest filter's outline (`maskFilter`), whose own outline gives a quality more
   * than 25 % different: the same stats in its own outline. The figure stays the measurement; low and high cover both.
   */
  outline?: Omit<SnrPanel, "panel" | "outline"> & { maskFilter: string | null };
};

/** Engine `api_match.py`: the quality a target gathers per hour in one filter, measured from its subs. */
export type MatchFilter = { qPerHour: number; spread: number | null; frames: number; nights: number; snr?: SnrPanel[] };
export type MatchRevision = {
  revisionId: string;
  filters: Record<string, MatchFilter>;
  maskFilter: Record<string, string>;
  scale: number | null;
  skipped: { noFlat: number; noPedestal: number; unreadable: number };
  analysedNights: number;
  unanalysedNights: number;
  pending: boolean;
  job: { label: string; status: string; done: number; total: number; error: string | null } | null;
};

export type PlanFilterTotals = {
  filter: string;
  seconds: number;
  /** Seconds kept by diagnostics where a night was analysed; raw seconds elsewhere. */
  goodSeconds: number;
  analysedSeconds: number;
};

export type PlanTarget = {
  id: string;
  folder: string;
  catalogId: string;
  name: string;
  revision: number;
  groupId: string;
  stage: string;
  pointing: { ra: number; dec: number } | null;
  /** Most recent NINA target per panel, position angle east of north. */
  fields?: { ra: number; dec: number; rotation: number | null }[];
  framing?: import("./planDoc").PlanFraming | null;
  framingCenter?: { ra: number; dec: number };
  subSeconds?: Record<string, number>;
  panels: string[];
  /** A mosaic's acquired seconds per panel and filter (absent or {} for a single field). */
  panelSeconds?: Record<string, Record<string, number>>;
  lastNight: string | null;
  nights: number;
  filters: PlanFilterTotals[];
  goals: Goals;
  goalsSource: "dashboard" | "target.json" | null;
};

export type DetectedRig = {
  instrume: string | null;
  telescop: string | null;
  focalLength: number | null;
  pixelSizeUm: number | null;
  widthPx: number | null;
  heightPx: number | null;
  frames: number;
  filters: string[];
  subSeconds: Record<string, number>;
};

/** What the user saved on Settings → Rig. Every field optional; the rest comes from presets/headers. */
export type RigSettings = {
  telescopeId?: string;
  apertureMm?: number;
  focalLengthMm?: number;
  cameraId?: string;
  readNoiseE?: number;
  /** Filter letter → AstroPlanner filter preset id (e.g. "H" → "ha-3"). */
  filterPresets?: Record<string, string>;
  subSeconds?: Record<string, number>;
};

export type DashSettings = {
  goalCapHours: number;
  rig: RigSettings | null;
  /** Live: where NINA (Advanced API) and PHD2 (event server) run. */
  observatory?: ObservatorySettings;
  /** Live → Guiding: the AI advisor. Its API key is read from the engine's .env, never stored here. */
  advisor?: AdvisorSettings;
  /** Live: the sky monitor NINA reads as its safety monitor (engine `sky.py`, served by `alpaca.py`). */
  skyMonitor?: SkyMonitorSettings;
  /** Planning: push tonight's verdict to a phone through ntfy (see server/notify.ts). */
  notify?: NotifySettings;
  /** Planning: how the night schedule cuts a night into targets (lib/planning/schedule.ts). */
  schedule?: ScheduleSettings;
  /** Live · Ingest: the folder NINA's frames land in (the SMB share's local path); "" = <data root>\.Download. */
  ingest?: IngestSettings;
  /** Library: more folders holding target folders (finished targets moved to another disk); read only. */
  library?: LibraryPathSettings;
};

export type NotifySettings = {
  enabled: boolean;
  ntfyServer: string;
  ntfyTopic: string;
  moonlit: boolean;
  dashboardUrl: string;
  /** Plan reminders (start date, window closing, found in the Library) through ntfy too. */
  planReminders: boolean;
  /** Warn this many weeks before an active plan's target sinks below its limit. */
  closingWeeks: number;
};

export type ScheduleSettings = {
  maxObstructionPct: number;
  /** Shortest block on one target, hours (a last block ending at dawn may be shorter, 30 min at least). */
  minBlockHours: number;
  /** One more filter in a night (one more flat set) must bring at least this many hours' worth. */
  flatCost: number;
  /** Each change of target costs this many hours' worth. */
  switchCost: number;
  /** Fill gaps none of your targets or plans can use with new ideas (Telescopius lists first). */
  ideasForGaps: boolean;
};

export type IngestSettings = { downloadDir: string };
export type LibraryPathSettings = { archiveDirs: string[] };
export type ObservatorySettings = { ninaHost: string; ninaPort: number; phd2Host: string; phd2Instance: number };
export type SkyMonitorSettings = {
  enabled: boolean;
  /** Unsafe when the guide star was lost `lostPct` of the last `windowS`, or its brightness there is under `dimPct` of clear sky. */
  windowS: number;
  lostPct: number;
  dimPct: number;
  /** Clear again once PHD2 has guided this long without losing the star, bright again. */
  clearAfterS: number;
  /** Unsafe this long without a break: clear until the next guiding run (an obstruction is more likely). */
  giveUpMin: number;
};
export type ReasoningEffort = "none" | "low" | "medium" | "high";
export type AdvisorSettings = { enabled: boolean; model: string; ollamaUrl: string; intervalMin: number; targetRms: number; effort: ReasoningEffort; autoApply: boolean };

export type PlanningContext = {
  targets: PlanTarget[];
  sites: Site[];
  settings: DashSettings;
  detectedRig: DetectedRig | null;
};

export type SkySample = {
  revisionId: string;
  session: string;
  filter: string;
  time: string | null;
  exposure: number;
  ra: number | null;
  dec: number | null;
  lat: number;
  lon: number;
  altitude: number | null;
  skyE: number;
  skyRate: number;
  gainEPerAdu: number;
  /** From the frame's header (XPIXSZ includes binning; FOCALLEN), when present. */
  pixelSizeUm?: number | null;
  focalLength?: number | null;
};

export type SkyPayload = { sessions: number; samples: SkySample[]; pedestals: Record<string, { adu: number; frames: number } | null> };
