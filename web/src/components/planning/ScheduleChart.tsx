"use client";

import { useId, useMemo, useState, type PointerEvent } from "react";
import type { FieldReading } from "@/lib/planning/field";
import { obstructionAtTime, obstructionColor, obstructionLegend, obstructionStops } from "@/lib/planning/obstructionScale";

import { filterColor } from "@/lib/format";
import type { SeriesPoint } from "@/lib/planning/series";
import { zoneSegments } from "./AltitudeChart";
import styles from "./charts.module.css";
import sched from "./schedule.module.css";

const W = 760;
const H = 300;
const M = { l: 38, r: 14, t: 14, b: 46 };

const time = (ms: number) => new Date(ms).toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit", hour12: false });

export type ChartBlock = { key: string; title: string; start: number; end: number; segments: { letter: string; start: number; end: number }[] };
export type ChartTarget = { key: string; title: string; points: SeriesPoint[]; trace: FieldReading[] };

function atTime(points: SeriesPoint[], t: number) {
  const i = points.findIndex((p) => p.t >= t);
  if (i <= 0) return i === 0 ? points[0] : points[points.length - 1];
  const a = points[i - 1], b = points[i];
  const u = (t - a.t) / (b.t - a.t);
  return { ...(u < 0.5 ? a : b), t, alt: a.alt + u * (b.alt - a.alt) };
}

/** Thin strokes cover the night, thick ones show scheduled imaging. Both use the same
 * time-aligned obstruction gradient. Filter changes have their own strip below the plot. */
export function ScheduleChart({ targets, blocks, limit, cloudy, gaps }: {
  targets: ChartTarget[];
  blocks: ChartBlock[];
  limit: number;
  cloudy: { start: number; end: number }[];
  gaps: { start: number; end: number }[];
}) {
  const id = useId().replace(/:/g, "");
  const [hover, setHover] = useState<{ t: number; y: number } | null>(null);
  const gradients = useMemo(() => targets.map((tg) => obstructionStops(tg.trace, limit)), [targets, limit]);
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

  const tracks = targets.map((tg, i) => ({
    ...tg,
    d: path(tg.points, (p) => p.alt),
    stroke: `url(#${id}-field-${i})`,
  }));
  const hoverT = hover?.t ?? null;
  const current = hoverT != null ? blocks.find((b) => hoverT >= b.start && hoverT < b.end) : undefined;
  const hovered = hover && tracks.map((tg) => {
    const point = atTime(tg.points, hover.t);
    const distance = Math.abs(y(point.alt) - hover.y);
    return { tg, point, distance, pct: obstructionAtTime(tg.trace, hover.t) };
  }).sort((a, b) => a.distance - b.distance);
  const focus = hovered && (hovered[0].distance <= 14 ? hovered[0] : hovered.find((p) => p.tg.key === current?.key) ?? hovered[0]);
  const filter = current?.key === focus?.tg.key && hover ? current?.segments.find((s) => hover.t >= s.start && hover.t < s.end) : null;
  const stripY = H - M.b + 5;
  function inspect(e: PointerEvent<SVGSVGElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * W;
    const t = t0 + ((px - M.l) / (W - M.l - M.r)) * (t1 - t0);
    setHover(px >= M.l && px <= W - M.r ? { t, y: ((e.clientY - box.top) / box.height) * H } : null);
  }

  return (
    <figure className={`${styles.figure} ${sched.obstruction}`}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className={styles.svg}
        role="img"
        aria-label={`Scheduled target altitude. Curves fade from green to red approaching the ${limit}% field obstruction limit. Thick lines show scheduled imaging.`}
        onPointerMove={inspect}
        onPointerDown={inspect}
        onPointerLeave={(e) => { if (e.pointerType !== "touch") setHover(null); }}
      >
        <defs>
          {gradients.map((stops, i) => (
            <linearGradient key={i} id={`${id}-field-${i}`} gradientUnits="userSpaceOnUse" x1={M.l} x2={W - M.r} y1={0} y2={0}>
              {stops.map((s, j) => <stop key={j} offset={(s.t - t0) / (t1 - t0)} stopColor={s.color} />)}
            </linearGradient>
          ))}
          {blocks.map((b, i) => (
            <clipPath id={`${id}-block-${i}`} key={b.start}>
              <rect x={x(b.start)} width={x(b.end) - x(b.start)} height={H - M.b} />
            </clipPath>
          ))}
          <pattern id={`${id}-cloud`} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" className={sched.hatch} />
          </pattern>
        </defs>
        {bands.map((b) => (
          <rect key={b.from} x={x(b.from)} y={M.t} width={Math.max(0, x(b.to) - x(b.from))} height={H - M.t - M.b} className={b.kind === "dark" ? styles.bandDark : styles.bandTwilight} />
        ))}
        {cloudy.map((c) => (
          <rect key={c.start} x={x(c.start)} y={M.t} width={Math.max(0, x(c.end) - x(c.start))} height={H - M.t - M.b} fill={`url(#${id}-cloud)`} />
        ))}
        {gaps.map((g) => (
          <rect key={g.start} x={x(g.start)} y={stripY} width={Math.max(0, x(g.end) - x(g.start))} height={6} className={sched.gapBar} />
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
        {tracks.map((tg) => (
          <path key={tg.key} d={tg.d} className={sched.track} stroke={tg.stroke} />
        ))}
        {blocks.map((b, i) => {
          const tg = tracks.find((t) => t.key === b.key);
          if (!tg) return null;
          const pts = [atTime(tg.points, b.start), ...tg.points.filter((p) => p.t > b.start && p.t < b.end), atTime(tg.points, b.end)];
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
              <path d={tg.d} className={sched.segment} stroke={tg.stroke} clipPath={`url(#${id}-block-${i})`} />
              {b.segments.map((s) => (
                <g key={s.start}>
                  <rect x={x(s.start)} width={x(s.end) - x(s.start)} y={stripY} height={6} fill={filterColor(s.letter)} />
                  <text x={x((s.start + s.end) / 2)} y={stripY + 17} textAnchor="middle" className={sched.filterLabel}>{s.letter}</text>
                </g>
              ))}
              {peak ? (
                <text x={x(peak.t)} y={y(peak.alt) - 8} className={sched.label} textAnchor="middle">
                  {b.title}
                </text>
              ) : null}
            </g>
          );
        })}
        {hoverT != null && focus ? (
          <g pointerEvents="none">
            <line x1={x(hoverT)} x2={x(hoverT)} y1={M.t} y2={H - M.b} className={styles.crosshair} />
            <circle cx={x(hoverT)} cy={y(focus.point.alt)} r={4} fill={obstructionColor(focus.pct, limit)} stroke="var(--color-bg)" strokeWidth={1.5} />
            <g transform={`translate(${x(hoverT) + (x(hoverT) > W - 80 ? -58 : 9)},${y(focus.point.alt) + (focus.point.alt > 76 ? 9 : -27)})`}>
              <rect width={49} height={18} rx={3} fill="var(--color-bg)" stroke={obstructionColor(focus.pct, limit)} />
              <text x={24.5} y={12.5} className={sched.label} textAnchor="middle">{focus.pct.toFixed(1)}%</text>
            </g>
          </g>
        ) : null}
      </svg>
      <figcaption className={styles.legend}>
        <span title="Rapid changes fade over 20 minutes. Hover or tap for the estimated obstruction at that time.">
          Field obstruction · Clear
          <span className={sched.scale} style={{ background: obstructionLegend }} />
          {limit === 0 ? "Any obstruction" : `${limit}% limit`}
        </span>
        <span><span className={sched.scheduledKey} /> Scheduled</span>
        <span>
          <i className={styles.keyFloor} /> Usable floor
        </span>
        {cloudy.length ? <span><span className={sched.keyCloud} /> Forecast cloud</span> : null}
        {gaps.length ? (
          <span>
            <span className={sched.keyGap} /> Unused
          </span>
        ) : null}
        <span className={sched.readout} aria-live="polite">
          {hover && focus ? (
            <>
              {time(hover.t)} · {focus.tg.title} · {focus.pct.toFixed(1)}% obstructed{focus.pct > limit ? " (over limit)" : ""}
              {" · "}{filter ? `Scheduled · ${filter.letter}` : "Outside block"}
              {" · "}Alt {focus.point.alt.toFixed(0)}° · Az {focus.point.az.toFixed(0)}° · Floor {focus.point.floor.toFixed(0)}°
              {focus.point.zone ? ` · ${focus.point.zone.label || "Zone"} (${focus.point.zone.mode})` : ""}
            </>
          ) : "Hover or tap a curve for field obstruction and altitude. The strip below shows filters."}
        </span>
      </figcaption>
    </figure>
  );
}
