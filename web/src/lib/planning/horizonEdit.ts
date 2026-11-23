/**
 * Horizon scan profiles (engine horizon_scan.py): the detected bins, the manual corrections replayed over them,
 * and the site horizon made from the result.
 *
 * A profile here is "fine": one altitude per FINE_RES degrees of azimuth over the scanned range, null where the
 * scan has nothing (cloud, moon, no-go zone, not reached). Edits are replayed in order over the detected profile:
 * raise (an obstruction up to alt), lower (sky down to alt), set (a polyline drawn over the line).
 */

import type { HorizonPoint } from "./types";

export const FINE_RES = 0.25;

export type ScanBinStatus = "pending" | "partial" | "measured" | "limit" | "cloud" | "moon" | "nogo";
export type ScanBin = { az: number; alt: number | null; status: ScanBinStatus; low: boolean; lb?: number; ub?: number };

export type HorizonEdit =
  | { type: "raise" | "lower"; az0: number; az1: number; alt: number }
  | { type: "set"; points: HorizonPoint[] };

export type FineSample = { az: number; alt: number | null; low: boolean; manual: boolean; status: ScanBinStatus | "edited" };

const mod360 = (a: number) => ((a % 360) + 360) % 360;

/** `az` moved into [from, from + 360). */
export const unwrapFrom = (az: number, from: number) => from + mod360(az - from);

/** The detected bins (regularly spaced, `res` wide) resampled every FINE_RES° over [az0, az0 + span), in unwrapped
 * azimuths: interpolated between neighbouring bins that both have an altitude, null where the nearest has none. */
export function fineProfile(bins: ScanBin[], az0: number, span: number, res: number): FineSample[] {
  const sorted = bins.map((b) => ({ ...b, az: unwrapFrom(b.az, az0) })).sort((a, b) => a.az - b.az);
  const n = Math.max(1, Math.round(span / FINE_RES));
  const out: FineSample[] = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    const az = az0 + (i + 0.5) * FINE_RES;
    while (j < sorted.length - 1 && sorted[j + 1].az <= az) j++;
    const a = sorted[j];
    const b = sorted[j + 1];
    if (!a) {
      out.push({ az, alt: null, low: false, manual: false, status: "pending" });
      continue;
    }
    const near = b && Math.abs(b.az - az) < Math.abs(a.az - az) ? b : a;
    let alt: number | null = null;
    if (Math.abs(near.az - az) <= res / 2 + 1e-6 || (b && az > a.az && az < b.az)) {
      if (b && az >= a.az && b.az - a.az <= 1.5 * res && a.alt != null && b.alt != null) {
        alt = a.alt + ((b.alt - a.alt) * (az - a.az)) / (b.az - a.az);
      } else {
        alt = near.alt;
      }
    }
    const status = near.status;
    if (status === "cloud" || status === "moon" || status === "nogo" || status === "pending") alt = null;
    out.push({ az, alt, low: near.low, manual: false, status });
  }
  return out;
}

/** Linear interpolation of a polyline of {az, alt} at `az` (unwrapped, sorted by az), or null outside it. */
function polyAt(points: HorizonPoint[], az: number): number | null {
  if (points.length < 2) return null;
  if (az < points[0].az || az > points[points.length - 1].az) return null;
  for (let i = 0; i < points.length - 1; i++) {
    const p = points[i];
    const q = points[i + 1];
    if (az >= p.az && az <= q.az) {
      const t = q.az > p.az ? (az - p.az) / (q.az - p.az) : 0;
      return p.alt + (q.alt - p.alt) * t;
    }
  }
  return null;
}

const inRange = (az: number, a0: number, a1: number) => {
  // a0..a1 in unwrapped degrees, possibly crossing 360; az unwrapped too: compare on the circle
  const lo = Math.min(a0, a1);
  const hi = Math.max(a0, a1);
  const x = unwrapFrom(az, lo);
  return x <= hi;
};

/** The detected profile with the edits replayed (samples touched by an edit are `manual`). */
export function applyEdits(fine: FineSample[], edits: HorizonEdit[], floor: number): FineSample[] {
  const out = fine.map((s) => ({ ...s }));
  for (const e of edits) {
    if (e.type === "set") {
      const pts = [...e.points].sort((a, b) => a.az - b.az);
      if (pts.length < 2) continue;
      const base = pts[0].az;
      const rel = pts.map((p) => ({ az: p.az, alt: p.alt }));
      for (const s of out) {
        const az = unwrapFrom(s.az, base - 1e-9);
        const v = polyAt(rel, az);
        if (v != null) Object.assign(s, { alt: Math.max(floor - 10, v), manual: true, status: "edited" });
      }
    } else {
      for (const s of out) {
        if (!inRange(s.az, e.az0, e.az1)) continue;
        const cur = s.alt ?? floor;
        const alt = e.type === "raise" ? Math.max(cur, e.alt) : Math.min(cur, e.alt);
        Object.assign(s, { alt, manual: true, status: "edited", low: false });
      }
    }
  }
  return out;
}

/** Douglas–Peucker over one run of points (no nulls), keeping the ends. */
export function simplify(points: HorizonPoint[], tol: number): HorizonPoint[] {
  if (points.length <= 2) return points.slice();
  const keep = new Array(points.length).fill(false);
  keep[0] = keep[points.length - 1] = true;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop()!;
    const a = points[i];
    const b = points[j];
    let worst = -1;
    let at = -1;
    for (let k = i + 1; k < j; k++) {
      const p = points[k];
      const t = b.az > a.az ? (p.az - a.az) / (b.az - a.az) : 0;
      const d = Math.abs(p.alt - (a.alt + (b.alt - a.alt) * t)); // vertical distance: the horizon is a function of az
      if (d > worst) {
        worst = d;
        at = k;
      }
    }
    if (worst > tol && at > 0) {
      keep[at] = true;
      stack.push([i, at], [at, j]);
    }
  }
  return points.filter((_, k) => keep[k]);
}

/** The site profile (wrapping, linear) at `az`, or null when it has no points. */
export function siteProfileAt(points: HorizonPoint[], az: number): number | null {
  if (!points.length) return null;
  const sorted = [...points].sort((a, b) => a.az - b.az);
  const x = mod360(az);
  const hi = sorted.find((p) => p.az >= x) ?? sorted[0];
  const loIdx = sorted.indexOf(hi) - 1;
  const lo = loIdx >= 0 ? sorted[loIdx] : sorted[sorted.length - 1];
  const span = mod360(hi.az - lo.az) || 360;
  const off = mod360(x - lo.az);
  return lo.alt + ((hi.alt - lo.alt) * off) / span;
}

/**
 * The site's new horizon: the (edited) scan where it has an altitude, the current profile elsewhere (outside a
 * partial scan's range, and where the scan saw cloud, the moon or a no-go zone), simplified to `tol` degrees.
 * With no current profile, gaps are bridged linearly between the scan's neighbours.
 */
export function mergeIntoSite(existing: HorizonPoint[], edited: FineSample[], tol = 0.3): HorizonPoint[] {
  const n = Math.round(360 / FINE_RES);
  const ring: (number | null)[] = new Array(n).fill(null);
  for (const s of edited) {
    if (s.alt == null) continue;
    const i = Math.floor(mod360(s.az) / FINE_RES) % n;
    ring[i] = Math.min(90, Math.max(0, s.alt));
  }
  if (existing.length) {
    for (let i = 0; i < n; i++) if (ring[i] == null) ring[i] = siteProfileAt(existing, (i + 0.5) * FINE_RES);
  } else {
    const known = ring.map((v, i) => (v != null ? i : -1)).filter((i) => i >= 0);
    if (!known.length) return [];
    for (let i = 0; i < n; i++) {
      if (ring[i] != null) continue;
      // nearest known before and after, on the circle
      let a = i;
      let b = i;
      while (ring[a] == null) a = (a - 1 + n) % n;
      while (ring[b % n] == null) b = (b + 1) % n;
      const da = (i - a + n) % n;
      const db = (b - i + n) % n;
      const va = ring[a] as number;
      const vb = ring[b] as number;
      ring[i] = da + db ? va + ((vb - va) * da) / (da + db) : va;
    }
  }
  const pts = ring.map((alt, i) => ({ az: (i + 0.5) * FINE_RES, alt: alt as number }));
  // Close the ring through 360° so the simplification keeps the wrap consistent.
  const simple = simplify([...pts, { az: 360 + pts[0].az, alt: pts[0].alt }], tol).filter((p) => p.az < 360);
  return simple.map((p) => ({ az: Math.round(p.az * 10) / 10, alt: Math.round(p.alt * 10) / 10 }));
}

/** Brush strokes → edits: samples binned every FINE_RES°, runs of the same altitude merged. */
export function strokeEdits(type: "raise" | "lower", samples: HorizonPoint[]): HorizonEdit[] {
  if (!samples.length) return [];
  const bins = new Map<number, number>();
  for (let k = 0; k < samples.length; k++) {
    const s = samples[k];
    const prev = samples[k - 1] ?? s;
    // Fill between successive mouse samples so a fast stroke leaves no holes.
    const steps = Math.max(1, Math.ceil(Math.abs(s.az - prev.az) / FINE_RES));
    for (let t = 1; t <= steps; t++) {
      const az = prev.az + ((s.az - prev.az) * t) / steps;
      const alt = prev.alt + ((s.alt - prev.alt) * t) / steps;
      const key = Math.floor(az / FINE_RES);
      const v = Math.round(alt * 10) / 10;
      const cur = bins.get(key);
      bins.set(key, cur == null ? v : type === "raise" ? Math.max(cur, v) : Math.min(cur, v));
    }
  }
  const keys = [...bins.keys()].sort((a, b) => a - b);
  const out: HorizonEdit[] = [];
  let start = keys[0];
  let last = keys[0];
  let alt = bins.get(start)!;
  const flush = () => out.push({ type, az0: start * FINE_RES, az1: (last + 1) * FINE_RES, alt });
  for (const k of keys.slice(1)) {
    const v = bins.get(k)!;
    if (k === last + 1 && v === alt) {
      last = k;
      continue;
    }
    flush();
    start = last = k;
    alt = v;
  }
  flush();
  return out;
}
