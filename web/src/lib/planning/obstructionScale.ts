import type { FieldReading } from "./field";

const clear = "var(--field-clear, var(--status-good))";
const caution = "var(--field-caution, var(--status-warn))";
const blocked = "var(--field-blocked, var(--status-bad))";
const fadeMs = 20 * 60_000;

function fraction(pct: number, limit: number) {
  if (pct <= 0) return 0;
  return limit > 0 ? Math.min(1, pct / limit) : 1;
}

function colorAt(value: number) {
  if (value <= 0) return clear;
  if (value >= 1) return blocked;
  const [from, to] = value < 0.5 ? [clear, caution] : [caution, blocked];
  const weight = value < 0.5 ? value * 2 : value * 2 - 1;
  return `color-mix(in srgb, ${from}, ${to} ${(weight * 100).toFixed(3)}%)`;
}

export function obstructionColor(pct: number, limit: number) {
  return colorAt(fraction(pct, limit));
}

export const obstructionLegend = `linear-gradient(to right, ${clear}, ${caution}, ${blocked})`;

/** A fast crossing can occupy just two pixels on a full-night chart. Ease the stroke
 * towards and away from each peak, keeping actual readings and scheduling cutoffs intact. */
export function obstructionStops(trace: FieldReading[], limit: number) {
  const points: { t: number; value: number }[] = [];
  trace.forEach(({ t, pct }, i) => {
    const prev = trace[i - 1];
    // Restore minute marks inside the constant runs compressed by fieldTrace.
    if (prev) {
      for (let at = prev.t + 60_000; at < t; at += 60_000) {
        const reading = prev.pct + (pct - prev.pct) * ((at - prev.t) / (t - prev.t));
        points.push({ t: at, value: fraction(reading, limit) });
      }
    }
    points.push({ t, value: fraction(pct, limit) });
  });

  // Bound the slope on both sides. Over-limit samples always stay red.
  function ease(i: number, neighbor: number) {
    const p = points[i], q = points[neighbor];
    p.value = Math.max(p.value, q.value - Math.abs(q.t - p.t) / fadeMs);
  }
  for (let i = 1; i < points.length; i++) ease(i, i - 1);
  for (let i = points.length - 2; i >= 0; i--) ease(i, i + 1);

  return points
    .filter(({ value }, i) => value !== points[i - 1]?.value || value !== points[i + 1]?.value)
    .map(({ t, value }) => ({ t, color: colorAt(value) }));
}

export function obstructionAtTime(trace: FieldReading[], t: number) {
  const i = trace.findIndex((p) => p.t >= t);
  if (i < 0) return trace.at(-1)?.pct ?? 0;
  if (!i) return trace[0].pct;
  const a = trace[i - 1], b = trace[i];
  return a.pct + (b.pct - a.pct) * ((t - a.t) / (b.t - a.t));
}
