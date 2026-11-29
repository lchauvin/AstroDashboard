// Shapes returned by the engine's stack preview endpoints (engine/astrodash/api_stack.py).

export interface StackJob {
  status: "queued" | "running" | "done" | "failed";
  phase: string;
  done: number;
  total: number;
  error: string | null;
}

export interface StackNight {
  folder: string;
  date: string | null;
  frames: number;
  used: number;
  failed: { file: string; error: string }[];
  failedCount: number;
  seconds: number;
  weight: number;
  /** Median signal scale against the filter's reference image (haze, airmass, the moon's sky). */
  scale: number | null;
  /** Median change of gradient a light needed against the reference, peak to peak in % of its sky. */
  gradient: number | null;
  /** Median fraction of a light's pixels rejected. */
  rejected: number | null;
  scaleFrom: Record<string, number>;
  flat: boolean;
  flatFrom: string | null;
}

export interface StackStatus {
  revisionId: string;
  panel: string | null;
  panels: string[];
  job: StackJob | null;
  planned: { nights: number; lights: number; seconds: number };
  built: {
    at: number | null;
    stamp: string | null;
    bin: number;
    shape: [number, number];
    bytes: number | null;
    reference: { rel: string; filter: string; night: string; stars: number };
    filters: { filter: string; nights: StackNight[]; refFrames: number; frames: number; seconds: number }[];
    views: string[];
    noPedestal: number;
    dates: string[];
    outdated: { new: string[]; changed: string[]; gone: string[] };
  } | null;
}

export interface StackAnalysis {
  filters: Record<
    string,
    {
      curve: { folder: string; date: string | null; hours: number; noise: number | null; relative: number | null }[];
      contributions: { folder: string; date: string | null; measured: number | null; expected: number | null; verdict: "helps" | "little" | "hurts" | null }[];
      gradient: number;
      crop: { kept: number };
    }
  >;
}

export const PALETTE_CHANNELS: Record<string, string[]> = {
  SHO: ["S", "H", "O"],
  HOO: ["H", "O"],
  RGB: ["R", "G", "B"],
  LRGB: ["L", "R", "G", "B"],
};

/** The filters a view is made of. */
export const channelsOf = (view: string): string[] => PALETTE_CHANNELS[view] ?? [view];

export function phaseLabel(job: StackJob): string {
  const p = job.phase;
  if (p === "queued") return "Waiting for another stack to finish";
  if (p === "stars") return "Finding stars to pick the reference frame";
  if (p === "flats") return `Master flats ${job.total ? `${job.done} / ${job.total}` : ""}`;
  if (p.startsWith("reference ")) return `Reference image · ${p.slice(10)}`;
  if (p === "stacking") return `Stacking ${job.done} / ${job.total} lights`;
  return p;
}

export function megabytes(bytes: number | null | undefined): string {
  if (!bytes) return "—";
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}
