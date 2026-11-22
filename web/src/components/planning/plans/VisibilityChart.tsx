"use client";

import { useState } from "react";

import { hm } from "@/lib/format";
import { monthTicks, newMoons, type VisNight, type VisWindow } from "@/lib/planning/visibility";
import styles from "./plans.module.css";

const W = 900;
const M = { l: 40, r: 14 };
const TOP = { t: 18, h: 190 };
const GAP = 34;
const BOT = { h: 70 };
const AXIS_H = 22;
const H = TOP.t + TOP.h + GAP + BOT.h + AXIS_H;
const MAX_HOURS = 12;

const fmt = (iso: string, opts: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric", year: "numeric" }) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString("en-CA", opts);

/**
 * A year of one target at one site, in two stacked panels sharing the date axis (one y-scale each):
 * its highest altitude in astronomical darkness against the plan's limit, with the windows where it is
 * available shaded; and the hours per night above the limit, the moonless part darker.
 */
export function VisibilityChart({
  nights,
  windows,
  limit,
  startDate,
  title,
}: {
  nights: VisNight[];
  windows: VisWindow[];
  limit: number;
  startDate: string | null;
  title: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  if (nights.length < 2) return null;
  const n = nights.length;
  const plotW = W - M.l - M.r;
  const x = (i: number) => M.l + (i / (n - 1)) * plotW;
  const yAlt = (a: number) => TOP.t + ((90 - Math.max(0, Math.min(90, a))) / 90) * TOP.h;
  const botTop = TOP.t + TOP.h + GAP;
  const yH = (h: number) => botTop + BOT.h - (Math.min(h, MAX_HOURS) / MAX_HOURS) * BOT.h;
  const idx = new Map(nights.map((nn, i) => [nn.date, i]));
  const r = (v: number) => Math.round(v * 10) / 10;

  // The altitude line breaks on nights without astronomical darkness (high-latitude summers).
  let d = "";
  nights.forEach((nn, i) => {
    if (nn.maxAlt <= -89) return;
    d += `${d && nights[i - 1]?.maxAlt > -89 ? "L" : "M"}${r(x(i))},${r(yAlt(nn.maxAlt))}`;
  });
  const barW = Math.max(1, plotW / n - 0.6);
  const months = monthTicks(nights);
  const moons = newMoons(nights);
  const startIdx = startDate ? idx.get(startDate) : undefined;
  const hp = hover != null ? nights[hover] : null;
  const inWindow = hp ? windows.find((w) => w.start <= hp.date && hp.date <= w.end) : null;

  return (
    <figure style={{ margin: 0 }}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className={styles.chart}
        role="img"
        aria-label={`${title}: highest altitude in darkness and usable hours above ${Math.round(limit)}° over the next year`}
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const px = ((e.clientX - box.left) / box.width) * W;
          const i = Math.round(((px - M.l) / plotW) * (n - 1));
          setHover(i >= 0 && i < n ? i : null);
        }}
        onMouseLeave={() => setHover(null)}
      >
        {/* Available windows, across both panels */}
        {windows.map((w) => {
          const a = idx.get(w.start) ?? 0;
          const b = idx.get(w.end) ?? n - 1;
          return <rect key={w.start} x={x(a) - barW / 2} y={TOP.t} width={Math.max(2, x(b) - x(a) + barW)} height={botTop + BOT.h - TOP.t} className={styles.window} />;
        })}

        {/* Top panel: altitude */}
        <text x={M.l} y={TOP.t - 6} className={styles.axisLabel}>
          HIGHEST ALTITUDE IN DARKNESS
        </text>
        {[0, 30, 60, 90].map((a) => (
          <g key={a}>
            <line x1={M.l} x2={W - M.r} y1={yAlt(a)} y2={yAlt(a)} className={styles.grid} />
            <text x={M.l - 6} y={yAlt(a)} className={styles.axis} textAnchor="end" dominantBaseline="middle">
              {a}°
            </text>
          </g>
        ))}
        <line x1={M.l} x2={W - M.r} y1={yAlt(limit)} y2={yAlt(limit)} className={styles.limitLine} />
        <text x={W - M.r} y={yAlt(limit) - 5} className={styles.axis} textAnchor="end">
          limit {Math.round(limit)}°
        </text>
        <path d={d} className={styles.altLine} />

        {/* Bottom panel: hours above the limit */}
        <text x={M.l} y={botTop - 6} className={styles.axisLabel}>
          HOURS ABOVE {Math.round(limit)}° IN DARKNESS
        </text>
        {[0, 6, 12].map((h) => (
          <g key={h}>
            <line x1={M.l} x2={W - M.r} y1={yH(h)} y2={yH(h)} className={styles.grid} />
            <text x={M.l - 6} y={yH(h)} className={styles.axis} textAnchor="end" dominantBaseline="middle">
              {h} h
            </text>
          </g>
        ))}
        {nights.map((nn, i) =>
          nn.hours > 0 ? (
            <g key={nn.date}>
              <rect x={x(i) - barW / 2} y={yH(nn.hours)} width={barW} height={yH(0) - yH(nn.hours)} className={styles.barAll} />
              {nn.moonlessHours > 0 ? <rect x={x(i) - barW / 2} y={yH(nn.moonlessHours)} width={barW} height={yH(0) - yH(nn.moonlessHours)} className={styles.barMoonless} /> : null}
            </g>
          ) : null,
        )}

        {/* Shared: new moons, months, today, start date */}
        {moons.map((i) => (
          <line key={i} x1={x(i)} x2={x(i)} y1={TOP.t} y2={botTop + BOT.h} className={styles.newMoon} />
        ))}
        {months.map((m) => (
          <g key={m.i}>
            <line x1={x(m.i)} x2={x(m.i)} y1={botTop + BOT.h} y2={botTop + BOT.h + 4} className={styles.grid} />
            <text x={x(m.i) + 2} y={H - 6} className={styles.axis}>
              {m.label}
              {m.year ? ` ${nights[m.i].date.slice(0, 4)}` : ""}
            </text>
          </g>
        ))}
        <line x1={x(0)} x2={x(0)} y1={TOP.t} y2={botTop + BOT.h} className={styles.today} />
        {startIdx != null && startIdx > 0 ? (
          <g>
            <line x1={x(startIdx)} x2={x(startIdx)} y1={TOP.t - 2} y2={botTop + BOT.h} className={styles.startFlag} />
            <text x={x(startIdx) + 4} y={TOP.t + 10} className={styles.startFlagText}>
              start
            </text>
          </g>
        ) : null}

        {hp ? (
          <g pointerEvents="none">
            <line x1={x(hover!)} x2={x(hover!)} y1={TOP.t} y2={botTop + BOT.h} className={styles.crosshair} />
            {hp.maxAlt > -89 ? <circle cx={x(hover!)} cy={yAlt(hp.maxAlt)} r={4} className={styles.dot} /> : null}
          </g>
        ) : null}
        <rect x={M.l} y={TOP.t} width={plotW} height={botTop + BOT.h - TOP.t} fill="transparent" />
      </svg>
      <figcaption className={styles.legend}>
        <span>
          <i className={styles.keyAlt} />
          Highest altitude in darkness
        </span>
        <span>
          <i className={styles.keyLimit} />
          Your limit
        </span>
        <span>
          <i className={styles.keyWindow} />
          Available (window)
        </span>
        <span>
          <i className={styles.keyMoonless} />
          Moonless hours
        </span>
        <span>
          <i className={styles.keyMoonlit} />
          Moonlit hours
        </span>
        {startIdx != null && startIdx > 0 ? (
          <span>
            <i className={styles.keyStart} />
            Start date
          </span>
        ) : null}
        <span>┊ New moon</span>
        <span className={styles.readout} aria-live="polite">
          {hp
            ? `${fmt(hp.date)} · ${hp.maxAlt > -89 ? `up to ${Math.round(hp.maxAlt)}°` : "no astronomical darkness"} · ${hm(hp.hours)} above ${Math.round(limit)}°${hp.hours > 0 ? ` (${hm(hp.moonlessHours)} moonless)` : ""} · moon ${Math.round(hp.moonIllum * 100)} %${inWindow ? " · in window" : ""}`
            : "Hover the chart for a night's values"}
        </span>
      </figcaption>
    </figure>
  );
}
