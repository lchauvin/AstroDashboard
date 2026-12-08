"use client";

import { useState } from "react";

import { filterColor } from "@/lib/format";
import type { SeriesPoint } from "@/lib/planning/series";
import { zoneSegments } from "./AltitudeChart";
import styles from "./charts.module.css";
import sched from "./schedule.module.css";

const W = 760;
const H = 280;
const M = { l: 38, r: 14, t: 14, b: 26 };

const time = (ms: number) => new Date(ms).toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit", hour12: false });

export type ChartBlock = { key: string; title: string; start: number; end: number; segments: { letter: string; start: number; end: number }[] };
export type ChartTarget = { key: string; title: string; points: SeriesPoint[] };

/**
 * The night schedule over one night: every scheduled target's altitude (thin, all night), drawn thick
 * and coloured by filter while it is the one being shot; its usable floor (site floor and horizon at its
 * azimuth) dotted during its block; darkness and twilight bands; cloudy forecast hours hatched. Where a block's
 * target is behind a zone above the horizon (a cable: degraded, still shot), its line is underlined in amber.
 */
export function ScheduleChart({ targets, blocks, cloudy, gaps }: { targets: ChartTarget[]; blocks: ChartBlock[]; cloudy: { start: number; end: number }[]; gaps: { start: number; end: number }[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const ref = targets[0]?.points ?? [];
  if (ref.length < 2) return null;
  const t0 = ref[0].t;
  const t1 = ref[ref.length - 1].t;
  const x = (t: number) => M.l + ((Math.max(t0, Math.min(t1, t)) - t0) / (t1 - t0)) * (W - M.l - M.r);
  const y = (alt: number) => M.t + ((90 - Math.max(0, Math.min(90, alt))) / 90) * (H - M.t - M.b);
  const r = (v: number) => Math.round(v * 10) / 10;
  const path = (pts: SeriesPoint[], get: (p: SeriesPoint) => number) => pts.map((p, i) => `${i ? "L" : "M"}${r(x(p.t))},${r(y(get(p)))}`).join(" ");

  const bands: { from: number; to: number; kind: "twilight" | "dark" }[] = [];
  for (let i = 0; i < ref.length - 1; i++) {
    const s = ref[i].sunAlt;
    const kind = s < -18 ? "dark" : s < 0 ? "twilight" : null;
    if (!kind) continue;
    const last = bands[bands.length - 1];
    if (last && last.kind === kind && last.to === ref[i].t) last.to = ref[i + 1].t;
    else bands.push({ from: ref[i].t, to: ref[i + 1].t, kind });
  }
  const ticks: number[] = [];
  const first = new Date(t0);
  first.setMinutes(0, 0, 0);
  for (let t = first.getTime() + 3_600_000; t < t1; t += 3_600_000) ticks.push(t);

  const within = (pts: SeriesPoint[], a: number, b: number) => pts.filter((p) => p.t >= a - 1 && p.t <= b + 1);
  const hoverT = hover;
  const current = hoverT != null ? blocks.find((b) => hoverT >= b.start && hoverT < b.end) : undefined;
  const near = (pts: SeriesPoint[], t: number) => pts.reduce((a, p) => (Math.abs(p.t - t) < Math.abs(a.t - t) ? p : a), pts[0]);

  return (
    <figure className={styles.figure}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className={styles.svg}
        role="img"
        aria-label="Night schedule: altitude of each scheduled target through the night"
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const px = ((e.clientX - box.left) / box.width) * W;
          const t = t0 + ((px - M.l) / (W - M.l - M.r)) * (t1 - t0);
          setHover(px >= M.l && px <= W - M.r ? t : null);
        }}
        onMouseLeave={() => setHover(null)}
      >
        <defs>
          <pattern id="sched-cloud" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" className={sched.hatch} />
          </pattern>
        </defs>
        {bands.map((b) => (
          <rect key={b.from} x={x(b.from)} y={M.t} width={Math.max(0, x(b.to) - x(b.from))} height={H - M.t - M.b} className={b.kind === "dark" ? styles.bandDark : styles.bandTwilight} />
        ))}
        {cloudy.map((c) => (
          <rect key={c.start} x={x(c.start)} y={M.t} width={Math.max(0, x(c.end) - x(c.start))} height={H - M.t - M.b} fill="url(#sched-cloud)" />
        ))}
        {gaps.map((g) => (
          <rect key={g.start} x={x(g.start)} y={H - M.b - 6} width={Math.max(0, x(g.end) - x(g.start))} height={6} className={sched.gapBar} />
        ))}
        {[0, 30, 60, 90].map((a) => (
          <g key={a}>
            <line x1={M.l} x2={W - M.r} y1={y(a)} y2={y(a)} className={styles.grid} />
            <text x={M.l - 6} y={y(a)} className={styles.axis} textAnchor="end" dominantBaseline="middle">
              {a}°
            </text>
          </g>
        ))}
        {ticks.map((t) => (
          <text key={t} x={x(t)} y={H - 8} className={styles.axis} textAnchor="middle">
            {time(t).slice(0, 2)}h
          </text>
        ))}
        {targets.map((tg) => (
          <path key={tg.key} d={path(tg.points, (p) => p.alt)} className={sched.faint} />
        ))}
        {blocks.map((b) => {
          const tg = targets.find((t) => t.key === b.key);
          if (!tg) return null;
          const pts = within(tg.points, b.start, b.end);
          const peak = pts.reduce((a, p) => (p.alt > a.alt ? p : a), pts[0] ?? tg.points[0]);
          const zoned = zoneSegments(pts);
          return (
            <g key={`${b.key}-${b.start}`}>
              <rect x={x(b.start)} y={M.t} width={Math.max(0, x(b.end) - x(b.start))} height={H - M.t - M.b} className={sched.blockBand} />
              <line x1={x(b.start)} x2={x(b.start)} y1={M.t} y2={H - M.b} className={sched.blockEdge} />
              <path d={path(pts, (p) => p.floor)} className={styles.floor} />
              {zoned.map((z) => (
                <path key={z.pts[0].t} d={path(z.pts, (p) => p.alt)} className={z.mode === "blocked" ? styles.zoneBlocked : styles.zoneDegraded}>
                  <title>{`Behind ${z.label || "a zone"} (${z.mode})`}</title>
                </path>
              ))}
              {b.segments.map((s) => (
                <path key={s.start} d={path(within(tg.points, s.start, s.end), (p) => p.alt)} className={sched.segment} style={{ stroke: filterColor(s.letter) }} />
              ))}
              {peak ? (
                <text x={x(peak.t)} y={y(peak.alt) - 8} className={sched.label} textAnchor="middle">
                  {b.title}
                </text>
              ) : null}
            </g>
          );
        })}
        {hoverT != null ? <line x1={x(hoverT)} x2={x(hoverT)} y1={M.t} y2={H - M.b} className={styles.crosshair} /> : null}
      </svg>
      <figcaption className={styles.legend}>
        <span>
          <i className={styles.keyFloor} /> Usable floor (site floor and horizon) at the target&apos;s azimuth
        </span>
        <span>
          <i className={sched.keyCloud} /> Cloudy in the forecast
        </span>
        {gaps.length ? (
          <span>
            <i className={sched.keyGap} /> Unused
          </span>
        ) : null}
        <span className={styles.readout} aria-live="polite">
          {hoverT != null
            ? `${time(hoverT)} · ${
                current
                  ? (() => {
                      const tg = targets.find((t) => t.key === current.key)!;
                      const p = near(tg.points, hoverT);
                      const seg = current.segments.find((s) => hoverT >= s.start && hoverT < s.end);
                      return `${current.title}${seg ? ` (${seg.letter})` : ""} ${p.alt.toFixed(0)}° az ${p.az.toFixed(0)}°, floor ${p.floor.toFixed(0)}°${p.zone ? `, behind ${p.zone.label || "a zone"} (${p.zone.mode})` : ""}`;
                    })()
                  : "nothing scheduled"
              }`
            : "Hover the chart for values"}
        </span>
      </figcaption>
    </figure>
  );
}
