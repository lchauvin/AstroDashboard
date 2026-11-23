"use client";

import { useState } from "react";

import { hm } from "@/lib/format";
import { STATUS_LABEL, type PlanStatus } from "@/lib/planning/planDoc";
import styles from "./plans.module.css";

export type TimelineRow = {
  id: string;
  title: string;
  status: PlanStatus;
  startDate: string | null;
  endDate: string | null;
  minHours: number;
  limit: number;
  siteName: string;
  /** Hours above the plan's limit in darkness, per night from the first date. */
  hours: number[];
};

const LABEL_W = 210;
const W = 1000;
const ROW_H = 26;
const HEAD = 18;
const COUNT_H = 34;
const FULL_HOURS = 8;

const fmt = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-CA", { weekday: "short", month: "short", day: "numeric", year: "numeric" });

/**
 * Every plan on one year: a row per plan, filled where its target is available (above the plan's limit in
 * darkness for at least its minimum hours; darker = more hours), its start date flagged, new moons dotted.
 * The bottom row counts, per month, the plans available that month — where the season is overbooked.
 */
export function YearTimeline({ rows, dates, newMoons, months }: { rows: TimelineRow[]; dates: string[]; newMoons: number[]; months: { i: number; label: string; year: boolean }[] }) {
  const [hover, setHover] = useState<{ row: number; i: number } | null>(null);
  const n = dates.length;
  const plotW = W - LABEL_W - 8;
  const x = (i: number) => LABEL_W + (i / n) * plotW;
  const cw = plotW / n;
  const bodyH = rows.length * ROW_H;
  const H = HEAD + bodyH + COUNT_H + 18;
  const idx = new Map(dates.map((d, i) => [d, i]));

  // Plans available at least one night in each month (scheduled, active and shooting ones).
  const monthSpans = months.map((m, k) => ({ ...m, end: k + 1 < months.length ? months[k + 1].i : n }));
  if (!monthSpans.length || monthSpans[0].i > 0) monthSpans.unshift({ i: 0, label: "", year: false, end: monthSpans[0]?.i ?? n });
  const counted = rows.filter((r) => r.status === "scheduled" || r.status === "active" || r.status === "shooting");
  const counts = monthSpans.map((m) => counted.filter((r) => r.hours.slice(m.i, m.end).some((h) => h >= Math.max(r.minHours, 1 / 60))).length);
  const maxCount = Math.max(1, ...counts);
  const hp = hover ? { row: rows[hover.row], date: dates[hover.i], h: rows[hover.row].hours[hover.i] } : null;

  return (
    <figure style={{ margin: 0 }}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className={styles.chart}
        role="img"
        aria-label="Plans over the next year: when each target is available"
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const px = ((e.clientX - box.left) / box.width) * W;
          const py = ((e.clientY - box.top) / box.height) * H;
          const i = Math.floor(((px - LABEL_W) / plotW) * n);
          const row = Math.floor((py - HEAD) / ROW_H);
          setHover(i >= 0 && i < n && row >= 0 && row < rows.length ? { row, i } : null);
        }}
        onMouseLeave={() => setHover(null)}
      >
        {months.map((m) => (
          <text key={m.i} x={x(m.i) + 2} y={12} className={styles.axis}>
            {m.label}
            {m.year ? ` ${dates[m.i].slice(0, 4)}` : ""}
          </text>
        ))}
        {rows.map((r, k) => {
          const y = HEAD + k * ROW_H;
          const s = r.startDate ? idx.get(r.startDate) : undefined;
          const e = r.endDate ? idx.get(r.endDate) : undefined;
          const dim = r.status === "done" || r.status === "archived";
          return (
            <g key={r.id} opacity={dim ? 0.45 : 1}>
              {hover?.row === k ? <rect x={0} y={y} width={W} height={ROW_H} className={styles.tlRowHover} /> : null}
              <a href={`/planning/plans/${r.id}`}>
                <text x={0} y={y + 12} className={styles.tlLabel}>
                  {r.title.length > 30 ? `${r.title.slice(0, 29)}…` : r.title}
                </text>
                <text x={0} y={y + 23} className={styles.tlLabelSub}>
                  {STATUS_LABEL[r.status]} · {Math.round(r.limit)}° · {r.siteName}
                </text>
              </a>
              <rect x={LABEL_W} y={y + 5} width={plotW} height={ROW_H - 10} className={styles.tlTrack} />
              {r.hours.map((h, i) =>
                h >= Math.max(r.minHours, 1 / 60) ? (
                  <rect key={i} x={x(i)} y={y + 5} width={cw + 0.3} height={ROW_H - 10} className={styles.tlCell} opacity={0.3 + 0.7 * Math.min(1, h / FULL_HOURS)} />
                ) : null,
              )}
              {s != null && s >= 0 ? <line x1={x(s)} x2={x(s)} y1={y + 2} y2={y + ROW_H - 2} className={styles.startFlag} /> : null}
              {e != null && e >= 0 ? <line x1={x(e + 1)} x2={x(e + 1)} y1={y + 2} y2={y + ROW_H - 2} className={styles.endFlag} /> : null}
            </g>
          );
        })}
        {newMoons.map((i) => (
          <line key={i} x1={x(i) + cw / 2} x2={x(i) + cw / 2} y1={HEAD} y2={HEAD + bodyH} className={styles.newMoon} />
        ))}
        <line x1={x(0)} x2={x(0)} y1={HEAD - 4} y2={HEAD + bodyH} className={styles.today} />

        <text x={0} y={HEAD + bodyH + 14} className={styles.tlLabelSub}>
          PLANS AVAILABLE
        </text>
        <text x={0} y={HEAD + bodyH + 26} className={styles.tlLabelSub}>
          per month
        </text>
        {monthSpans.map((m, k) => {
          const bw = (m.end - m.i) * cw - 2;
          const bh = (counts[k] / maxCount) * (COUNT_H - 14);
          return (
            <g key={`c${m.i}`}>
              <rect x={x(m.i) + 1} y={HEAD + bodyH + 6 + (COUNT_H - 14 - bh)} width={Math.max(0, bw)} height={bh} className={styles.tlCountBar} />
              {counts[k] ? (
                <text x={x(m.i) + 1 + bw / 2} y={HEAD + bodyH + COUNT_H + 4} className={styles.tlCount} textAnchor="middle">
                  {counts[k]}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      <figcaption className={styles.legend}>
        <span>
          <i className={styles.keyMoonless} />
          Available (darker = more hours a night, full at {FULL_HOURS} h)
        </span>
        <span>
          <i className={styles.keyStart} />
          Start date
        </span>
        <span>
          <i className={styles.keyEnd} />
          End date
        </span>
        <span>┊ New moon</span>
        <span className={styles.readout} aria-live="polite">
          {hp ? `${hp.row.title} · ${fmt(hp.date)} · ${hm(hp.h)} above ${Math.round(hp.row.limit)}° in darkness${hp.h >= hp.row.minHours && hp.h > 0 ? "" : " (not available)"}` : "Hover a row for a night's hours"}
        </span>
      </figcaption>
    </figure>
  );
}
