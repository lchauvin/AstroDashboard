/** Sensor coverage for the night scheduler. Angles are in degrees, times in epoch ms. */
import { altAz, horizonAt, type GridSample, type HorizonRule } from "./night";
import { offsetToRaDec, rotate } from "./ninaTarget";
import { obstructionAt, zonesNear } from "./obstructions";
import type { Obstruction } from "./types";

export type Field = { ra: number; dec: number; rotation: number | null };
export type FieldWindow = {
  peak: number;
  degraded: Obstruction | null;
  stop?: { time: number; pct: number | null; reason: string };
};

const DEG = Math.PI / 180;
export const FIELD_STEP_MS = 30_000;
const SIDEREAL = 360 / 86_164_090.5;
const SIDE = 24;

// Stratify both axes within each row/column so a level edge does not move a whole row at once.
// Project once in equatorial coordinates. Recomputing alt/az as LST advances gives field rotation.
function sensor(f: Field, width: number, height: number) {
  const points = [];
  const angle = (((f.rotation ?? 0) % 180) + 180) % 180;
  for (let i = 0; i < SIDE; i++) {
    for (let j = 0; j < SIDE; j++) {
      const x = ((i + ((j * 7) % SIDE + 0.5) / SIDE) / SIDE - 0.5) * width;
      const y = ((j + ((i * 11) % SIDE + 0.5) / SIDE) / SIDE - 0.5) * height;
      const p = rotate(x, y, angle);
      points.push(offsetToRaDec(f.ra, f.dec, p.x, p.y));
    }
  }
  return points;
}

// Bound the track with a spherical cap. On a linear horizon the highest point in its
// azimuth interval is either an endpoint or a vertex. Most slots never need a pixel test.
function nearMask(mask: HorizonRule, alt: number, az: number, radius: number) {
  const span = Math.abs(alt) + radius >= 90 ? 180 : Math.asin(Math.sin(radius * DEG) / Math.cos(alt * DEG)) / DEG;
  if (zonesNear(mask.obstructions, alt, az, radius, span)) return true;
  const low = alt - radius;
  if (!mask.horizon.length) return false;
  if (low <= horizonAt(mask, (az - span + 360) % 360) || low <= horizonAt(mask, (az + span) % 360)) return true;
  return mask.horizon.some((p) => p.alt >= low && Math.abs(((p.az - az + 540) % 360) - 180) <= span);
}

type Panel = { f: Field; points: ReturnType<typeof sensor> | null };
type Fov = { width: number; height: number };

function measure(panel: Panel, fov: Fov, mask: HorizonRule, lst: number, lat: number) {
  let blocked = 0;
  let label = "";
  let degraded: Obstruction | null = null;
  panel.points ??= sensor(panel.f, fov.width, fov.height);
  for (const point of panel.points) {
    const { alt, az } = altAz(lst, point.ra, point.dec, lat);
    const z = obstructionAt(mask.obstructions, alt, az);
    if (z?.mode === "degraded") degraded ??= z;
    if (alt < horizonAt(mask, az) || z?.mode === "blocked") {
      blocked++;
      if (z?.mode === "blocked") label = z.label || "blocked zone";
    }
  }
  return { pct: (100 * blocked) / panel.points.length, label, degraded };
}

export type FieldReading = { t: number; pct: number };

/** The chart needs the whole track, even after the scheduler stops at the first violation.
 * Keep both ends of constant runs so interpolation preserves the instant coverage changes. */
export function fieldTrace(site: HorizonRule, lat: number, anchor: GridSample, fields: Field[], fov: Fov, start: number, end: number) {
  const mask = { ...site, minAlt: -90 };
  const radius = Math.hypot(fov.width, fov.height) / 2;
  const panels: Panel[] = fields.map((f) => ({ f, points: null }));
  const trace: FieldReading[] = [];
  for (let t = start; t <= end; t = Math.min(t + FIELD_STEP_MS, end)) {
    const lst = anchor.lst + (t - anchor.t) * SIDEREAL;
    let pct = 0;
    for (const panel of panels) {
      const { alt, az } = altAz(lst, panel.f.ra, panel.f.dec, lat);
      if (!nearMask(mask, alt, az, radius)) continue;
      pct = Math.max(pct, measure(panel, fov, mask, lst, lat).pct);
      if (pct === 100) break;
    }
    if (trace.at(-1)?.pct === pct && trace.at(-2)?.pct === pct) trace.pop();
    trace.push({ t, pct });
    if (t === end) break;
  }
  return trace;
}

/** Check the whole interval, including the last second of an exposure and the irregular final slot at dawn. */
export function fieldSampler(site: HorizonRule, lat: number, fields: Field[], fov: { width: number; height: number }, limit: number) {
  // The user's altitude preference applies to the centre. Only physical masks cover pixels.
  const mask = { ...site, minAlt: -90 };
  const radius = Math.hypot(fov.width, fov.height) / 2;
  const panels: Panel[] = fields.map((f) => ({ f, points: null }));
  return (sample: GridSample, start: number, end: number): FieldWindow => {
    const result: FieldWindow = { peak: 0, degraded: null };
    const motion = SIDEREAL * Math.max(Math.abs(sample.t - start), Math.abs(end - sample.t));
    const nearby = panels.filter(({ f }) => {
      const p = altAz(sample.lst, f.ra, f.dec, lat);
      return p.alt - motion < site.minAlt || nearMask(mask, p.alt, p.az, radius + motion);
    });
    if (!nearby.length) return result;
    const steps = Math.max(1, Math.ceil((end - start) / FIELD_STEP_MS));
    for (let i = 0; i <= steps; i++) {
      const time = start + ((end - start) * i) / steps;
      const lst = sample.lst + (time - sample.t) * SIDEREAL;
      for (const panel of nearby) {
        const { f } = panel;
        const center = altAz(lst, f.ra, f.dec, lat);
        if (center.alt < site.minAlt) {
          result.stop = { time, pct: null, reason: `Centre below ${site.minAlt}°` };
          return result;
        }
        if (!nearMask(mask, center.alt, center.az, radius)) continue;
        const zone = obstructionAt(site.obstructions, center.alt, center.az);
        if (center.alt < horizonAt(mask, center.az) || zone?.mode === "blocked") {
          const obstacle = zone?.mode === "blocked" ? zone.label || "a blocked zone" : "the horizon";
          result.stop = { time, pct: null, reason: `Centre behind ${obstacle}` };
          return result;
        }
        if (zone?.mode === "degraded") result.degraded ??= zone;
        const { pct, label, degraded } = measure(panel, fov, mask, lst, lat);
        result.degraded ??= degraded;
        if (pct > limit) {
          const reason = `Field exceeds ${limit}% obstruction limit (${label || "horizon"})`;
          result.stop = { time, pct, reason };
          return result;
        }
        result.peak = Math.max(result.peak, pct);
      }
    }
    return result;
  };
}
