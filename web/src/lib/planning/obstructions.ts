/**
 * Obstructions above the horizon line: a tree's canopy, a cable, with open sky below them (types.ts `Obstruction`).
 * The horizon profile says "obstructed from the ground up to here"; these say "obstructed here, sky around".
 *
 * An `area` is a polygon in az/alt (straight edges in that plane, as drawn on the scan's panorama). A `line` is a
 * polyline `width` degrees wide on the sky: distances are measured with azimuth shrunk by cos(alt), so a cable keeps
 * its width as it climbs. Planning skips the time behind a `blocked` zone and only marks the time behind a `degraded`
 * one; the engine's sky monitor (sky.py `obstruction_at`) reads both as "not cloud". Mirrored there: keep in step.
 */

import type { HorizonPoint, Obstruction } from "./types";

const DEG = Math.PI / 180;
const mod360 = (a: number) => ((a % 360) + 360) % 360;
const wrap180 = (a: number) => mod360(a + 180) - 180;
/** cos(alt) is kept above this near the zenith, where a degree of azimuth is almost nothing on the sky. */
const MIN_COS = 0.05;

/** The vertices with each azimuth carried on from the previous one (never a jump of more than 180°), the first in
 *  [0, 360): a zone across north is one shape. */
export function unwrapPoints(points: HorizonPoint[]): HorizonPoint[] {
  const out: HorizonPoint[] = [];
  for (const p of points) {
    const prev = out[out.length - 1];
    out.push({ az: prev ? prev.az + wrap180(p.az - prev.az) : mod360(p.az), alt: p.alt });
  }
  return out;
}

type Compiled = { z: Obstruction; pts: HorizonPoint[]; azMin: number; azMax: number; altMin: number; altMax: number; half: number };

const compiled = new WeakMap<Obstruction[], Compiled[]>();

function compile(zones: Obstruction[]): Compiled[] {
  let c = compiled.get(zones);
  if (c) return c;
  c = [];
  for (const z of zones) {
    const pts = unwrapPoints(z.points);
    if (pts.length < (z.shape === "line" ? 2 : 3)) continue;
    const half = z.shape === "line" ? Math.max(0, z.width ?? 0) / 2 : 0;
    const alts = pts.map((p) => p.alt);
    const azs = pts.map((p) => p.az);
    const altMin = Math.min(...alts) - half;
    const altMax = Math.max(...alts) + half;
    // The widest a half-width gets in azimuth, at the zone's highest point.
    const padAz = half / Math.max(Math.cos(Math.min(89.9, Math.max(Math.abs(altMin), Math.abs(altMax))) * DEG), MIN_COS);
    c.push({ z, pts, azMin: Math.min(...azs) - padAz, azMax: Math.max(...azs) + padAz, altMin, altMax, half });
  }
  compiled.set(zones, c);
  return c;
}

/** Even-odd ray casting in the az/alt plane. */
function inPolygon(pts: HorizonPoint[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i];
    const b = pts[j];
    if (a.alt > y !== b.alt > y && x < ((b.az - a.az) * (y - a.alt)) / (b.alt - a.alt) + a.az) inside = !inside;
  }
  return inside;
}

/** Within `half` degrees (on the sky) of the polyline: azimuth differences shrunk by cos(alt) at the point. */
function nearLine(pts: HorizonPoint[], x: number, alt: number, half: number): boolean {
  const c = Math.max(Math.cos(alt * DEG), MIN_COS);
  const h2 = half * half;
  for (let i = 0; i < pts.length - 1; i++) {
    const ux = (pts[i].az - x) * c;
    const uy = pts[i].alt - alt;
    const dx = (pts[i + 1].az - x) * c - ux;
    const dy = pts[i + 1].alt - alt - uy;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ux * dx + uy * dy) / len2)) : 0;
    const px = ux + t * dx;
    const py = uy + t * dy;
    if (px * px + py * py <= h2) return true;
  }
  return false;
}

function hit(c: Compiled, alt: number, az: number): boolean {
  if (alt < c.altMin || alt > c.altMax) return false;
  const x = c.azMin + mod360(az - c.azMin);
  if (x > c.azMax) return false;
  return c.z.shape === "line" ? nearLine(c.pts, x, alt, c.half) : inPolygon(c.pts, x, alt);
}

/** Conservative bounding-box test for a moving sensor, including zones that cross north. */
export function zonesNear(zones: Obstruction[] | undefined, alt: number, az: number, radius: number, azRadius: number): boolean {
  if (!zones?.length) return false;
  return compile(zones).some((c) =>
    alt + radius >= c.altMin && alt - radius <= c.altMax &&
    Math.abs(wrap180(az - (c.azMin + c.azMax) / 2)) <= azRadius + (c.azMax - c.azMin) / 2
  );
}

/** The zone a pointing is behind, a blocked one before a degraded one; null when the sky is open there. */
export function obstructionAt(zones: Obstruction[] | null | undefined, alt: number, az: number): Obstruction | null {
  if (!zones?.length) return null;
  let found: Obstruction | null = null;
  for (const c of compile(zones)) {
    if (!hit(c, alt, az)) continue;
    if (c.z.mode === "blocked") return c.z;
    found ??= c.z;
  }
  return found;
}

/** The blocked zone a pointing is behind (planning skips that time), else null. */
export function blockedAt(zones: Obstruction[] | null | undefined, alt: number, az: number): Obstruction | null {
  if (!zones?.length) return null;
  for (const c of compile(zones)) if (c.z.mode === "blocked" && hit(c, alt, az)) return c.z;
  return null;
}

/** Rings outlining a zone in az/alt (unwrapped azimuths), all turning the same way, for drawing (fill them
 *  together, non-zero: a cable's segments and joints overlap). An area is its own ring; a line is one band per
 *  segment, its half-width offset perpendicular on the sky, and a round joint at each vertex. */
export function zoneOutline(z: Obstruction, samplesPerSegment = 8): HorizonPoint[][] {
  const pts = unwrapPoints(z.points);
  if (z.shape !== "line") return pts.length >= 3 ? [orient(pts)] : [];
  const half = Math.max(0, z.width ?? 0) / 2;
  if (pts.length < 2 || half <= 0) return [];
  const rings: HorizonPoint[][] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const left: HorizonPoint[] = [];
    const right: HorizonPoint[] = [];
    for (let k = 0; k <= samplesPerSegment; k++) {
      const t = k / samplesPerSegment;
      const az = a.az + (b.az - a.az) * t;
      const alt = a.alt + (b.alt - a.alt) * t;
      const c = Math.max(Math.cos(alt * DEG), MIN_COS);
      const dx = (b.az - a.az) * c;
      const dy = b.alt - a.alt;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      left.push({ az: az + (nx * half) / c, alt: alt + ny * half });
      right.push({ az: az - (nx * half) / c, alt: alt - ny * half });
    }
    rings.push(orient([...left, ...right.reverse()]));
  }
  for (const p of pts) {
    const c = Math.max(Math.cos(p.alt * DEG), MIN_COS);
    rings.push(orient(Array.from({ length: 16 }, (_, k) => ({ az: p.az + (half * Math.cos((k * Math.PI) / 8)) / c, alt: p.alt + half * Math.sin((k * Math.PI) / 8) }))));
  }
  return rings;
}

/** The ring turned counter-clockwise in the az/alt plane (positive signed area). */
function orient(ring: HorizonPoint[]): HorizonPoint[] {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += (ring[j].az - ring[i].az) * (ring[j].alt + ring[i].alt);
  return s < 0 ? ring.slice().reverse() : ring;
}

/** "az 120–135°, alt 30–42°": where a zone is, for lists. */
export function zoneSummary(z: Obstruction): string {
  const pts = unwrapPoints(z.points);
  if (!pts.length) return "no points";
  const azs = pts.map((p) => p.az);
  const alts = pts.map((p) => p.alt);
  const a0 = Math.min(...azs);
  const a1 = Math.max(...azs);
  const r = (v: number) => Math.round(v);
  const width = z.shape === "line" ? `, ${+(z.width ?? 0).toFixed(2)}° wide` : "";
  return `az ${r(mod360(a0))}–${r(mod360(a1)) || 360}°, alt ${r(Math.min(...alts))}–${r(Math.max(...alts))}°${width}`;
}

/** Where a zone is centred (unwrapped), to label it or bring it into view. */
export function zoneCentre(z: Obstruction): HorizonPoint {
  const pts = unwrapPoints(z.points);
  const n = Math.max(1, pts.length);
  return { az: pts.reduce((s, p) => s + p.az, 0) / n, alt: pts.reduce((s, p) => s + p.alt, 0) / n };
}

export const newZoneId = () => Math.random().toString(36).slice(2, 10);

/** A box (az from–to, alt from–to) as an area: for a zone typed in rather than drawn. */
export function boxZone(azFrom: number, azTo: number, altFrom: number, altTo: number, label: string): Obstruction {
  const a0 = mod360(azFrom);
  const a1 = a0 + (mod360(azTo - azFrom) || 360);
  const [lo, hi] = altFrom <= altTo ? [altFrom, altTo] : [altTo, altFrom];
  // Corners every 30° at most along the edges: an edge is straight in az/alt, each one under 180° (unwrapPoints).
  const steps = Math.max(1, Math.ceil((a1 - a0) / 30));
  const along = Array.from({ length: steps + 1 }, (_, k) => a0 + ((a1 - a0) * k) / steps);
  const points = [...along.map((az) => ({ az, alt: lo })), ...along.reverse().map((az) => ({ az, alt: hi }))];
  return { id: newZoneId(), label, mode: "degraded", shape: "area", points };
}

/** Stretches of a run of samples spent behind degraded zones: [{ label, from, to }] by index (to exclusive). */
export function zoneRuns<T>(items: T[], zoneOf: (x: T) => Obstruction | null): { zone: Obstruction; from: number; to: number }[] {
  const out: { zone: Obstruction; from: number; to: number }[] = [];
  items.forEach((x, i) => {
    const z = zoneOf(x);
    const last = out[out.length - 1];
    if (!z) return;
    if (last && last.zone.id === z.id && last.to === i) last.to = i + 1;
    else out.push({ zone: z, from: i, to: i + 1 });
  });
  return out;
}
