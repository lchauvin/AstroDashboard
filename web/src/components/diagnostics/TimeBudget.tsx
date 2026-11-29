"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";

import { filterColor, hours } from "@/lib/format";
import {
  KIND_FILL,
  LOST_KINDS,
  OVERHEAD_KINDS,
  clock,
  sum,
  type BudgetInterval,
  type BudgetKind,
  type NightBudget,
  type NightBudgetRow,
} from "@/lib/timebudget";
import { FilterChip, StatTile, StatusIcon } from "../ui";
import styles from "./Diagnostics.module.css";
import t from "./TimeBudget.module.css";

type Loaded = { night: NightBudget | null; nights: NightBudgetRow[]; error: string | null };

/** Diagnostics › Time: where the night's dark hours went, every target of the night, from the lights' headers. */
export function TimeBudget({ date, revisionId }: { date: string; revisionId: string }) {
  const [state, setState] = useState<Loaded | null>(null);
  useEffect(() => {
    let stop = false;
    (async () => {
      try {
        const [one, all] = await Promise.all([
          fetch(`/engine/api/timebudget/nights/${date}`, { cache: "no-store" }),
          fetch(`/engine/api/timebudget/nights`, { cache: "no-store" }),
        ]);
        if (all.status === 404) {
          // FastAPI's own "Not Found": an engine from before the time budget.
          if (!stop) setState({ night: null, nights: [], error: "the engine running now predates it: restart it (start.ps1)" });
          return;
        }
        const night = one.ok ? ((await one.json()) as NightBudget) : null;
        const nights = all.ok ? ((await all.json()) as { nights: NightBudgetRow[] }).nights : [];
        if (!stop) setState({ night, nights, error: one.ok || one.status === 404 ? null : `engine error ${one.status}` });
      } catch (e) {
        if (!stop) setState({ night: null, nights: [], error: e instanceof Error ? e.message : String(e) });
      }
    })();
    return () => {
      stop = true;
    };
  }, [date]);

  if (!state) return <p className="muted">Reading the night&apos;s headers…</p>;
  if (state.error) return <p className="muted">The time budget could not be loaded — {state.error}</p>;
  const b = state.night;
  if (!b || !b.frames) return <p className="muted">No lights with a start time on this night.</p>;

  const dark = b.dark.seconds ?? 0;
  const kept = b.totals.exposure ?? 0;
  const overhead = sum(b.totals, OVERHEAD_KINDS);
  const lost = sum(b.totals, LOST_KINDS);
  const of = (s: number) => (dark ? `${Math.round((100 * s) / dark)} % of the dark` : "");
  const others = b.targets.filter((x) => x.revisionId !== revisionId || x.session === null);

  return (
    <div className={t.budget}>
      <section className={styles.block}>
        <div className={styles.blockHead}>
          <h2 className="section-title">Where the night went</h2>
          <span className="eyebrow">
            {b.dark.start ? `${b.dark.kind} dusk ${clock(b.dark.start)} → dawn ${clock(b.dark.end)}` : "no darkness at this site"} · every
            target of the night · from the headers
          </span>
        </div>
        <div className={t.tiles}>
          <StatTile label="Dark" value={dark ? hours(dark) : "—"} sub={b.dark.kind ? `sun ${b.dark.kind === "astronomical" ? 18 : 12}° down` : ""} />
          <StatTile label="Exposure kept" value={hours(kept)} sub={of(kept)} />
          <StatTile label="Overheads" value={hours(overhead)} sub={`${of(overhead)} · download, dithers, focus, flips…`} />
          <StatTile label="No frame" value={hours(lost)} sub={`${of(lost)} · before, after, pauses`} />
        </div>
        <BudgetBar b={b} />
        <div className={t.columns}>
          <BudgetTable b={b} />
          <div>
            <h3 className="eyebrow">What it says</h3>
            <ul className={t.advice}>
              {b.advice.map((a) => (
                <li key={a.code}>
                  <StatusIcon level={a.level === "warn" ? "warn" : a.level === "ok" ? "ok" : "info"} size={14} />
                  <span>{a.text}</span>
                </li>
              ))}
            </ul>
            {b.twilight.exposure ? (
              <p className={t.note}>
                Shot in twilight, outside the dark window: {hours(b.twilight.exposure)} of exposure. It is drawn on the bar, not counted
                above.
              </p>
            ) : null}
            {others.length ? (
              <>
                <h3 className="eyebrow" style={{ marginTop: 22 }}>
                  Also that night
                </h3>
                <ul className={t.targets}>
                  {others.map((x) => (
                    <li key={x.target}>
                      {x.revisionId && x.session ? (
                        <Link href={`/diagnostics/${x.revisionId}/${encodeURIComponent(x.session)}?tab=time`}>{x.target}</Link>
                      ) : (
                        x.target
                      )}{" "}
                      <span className="muted">
                        · {x.frames} lights · {hours(x.seconds)} · {x.filters.join(" ")}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>
        </div>
        <p className={t.note}>
          Each pause between two lights starts with the night&apos;s download time (its shortest pauses); the rest is named after what changed
          across it: the target (slew, centre, guiding back), the pier side (meridian flip), the focuser with 30 s–15 min (autofocus), the
          filter, or nothing at all under 5 min (a dither and its settle). Longer pauses are clouds when Diagnostics saw clouds on a light next
          to them, otherwise just pauses (the safety monitor, guiding lost, a wait in the sequence).
        </p>
      </section>
      <OtherNights rows={state.nights} current={date} />
    </div>
  );
}

const PAD = { l: 8, r: 8, t: 22, b: 22 };

function useWidth(min = 320) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(900);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(min, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [min]);
  return [ref, w] as const;
}

/** The night as a bar: exposures in their filter's colour, every pause in its kind's, the dark window marked. */
function BudgetBar({ b }: { b: NightBudget }) {
  const [box, w] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const multi = b.targets.length > 1;
  const H = PAD.t + (multi ? 12 : 0) + 34 + PAD.b;
  const parsed = useMemo(
    () => b.intervals.map(([k, a, z, f, ti]) => ({ k, a: Date.parse(a), z: Date.parse(z), f, ti })),
    [b.intervals],
  );
  const darkA = b.dark.start ? Date.parse(b.dark.start) : null;
  const darkZ = b.dark.end ? Date.parse(b.dark.end) : null;
  const firstA = parsed.length ? Math.min(...parsed.map((p) => p.a)) : Date.now();
  const lastZ = parsed.length ? Math.max(...parsed.map((p) => p.z)) : Date.now();
  const t0 = Math.min(darkA ?? firstA, firstA) - 10 * 60_000;
  const t1 = Math.max(darkZ ?? lastZ, lastZ) + 10 * 60_000;
  const iw = w - PAD.l - PAD.r;
  const sx = (v: number) => PAD.l + ((v - t0) / (t1 - t0)) * iw;
  const barY = PAD.t + (multi ? 12 : 0);
  const ticks: number[] = [];
  for (let h = Math.ceil(t0 / 3_600_000) * 3_600_000; h <= t1; h += 3_600_000) ticks.push(h);
  const every = Math.max(1, Math.ceil(ticks.length / Math.max(1, Math.floor(iw / 60))));
  const at = hover == null ? null : parsed.find((p) => p.a <= hover && hover < p.z) ?? null;
  const fill = (p: (typeof parsed)[number]) => (p.k === "exposure" || p.k === "rejected" ? filterColor(p.f) : KIND_FILL[p.k]);
  const targetShade = (i: number) => (i % 2 ? "var(--color-accent-400)" : "var(--color-accent)");

  return (
    <div className={t.chart} ref={box}>
      <svg
        width="100%"
        viewBox={`0 0 ${w} ${H}`}
        role="img"
        aria-label={`The night of ${b.date}: exposures and pauses from dusk to dawn`}
        onPointerMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const x = ((e.clientX - r.left) / r.width) * w;
          setHover(t0 + ((x - PAD.l) / iw) * (t1 - t0));
        }}
        onPointerLeave={() => setHover(null)}
      >
        <defs>
          <pattern id="budget-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="5" className={t.hatch} />
          </pattern>
        </defs>
        {darkA && darkZ ? (
          <>
            <rect className={t.dark} x={sx(darkA)} y={PAD.t - 4} width={sx(darkZ) - sx(darkA)} height={H - PAD.t - PAD.b + 8} />
            <line className={t.edge} x1={sx(darkA)} x2={sx(darkA)} y1={PAD.t - 10} y2={H - PAD.b + 4} />
            <line className={t.edge} x1={sx(darkZ)} x2={sx(darkZ)} y1={PAD.t - 10} y2={H - PAD.b + 4} />
            <text className={t.edgeLabel} x={sx(darkA) + 4} y={PAD.t - 10}>
              dusk {clock(b.dark.start)}
            </text>
            <text className={t.edgeLabel} x={sx(darkZ) - 4} y={PAD.t - 10} textAnchor="end">
              dawn {clock(b.dark.end)}
            </text>
          </>
        ) : null}
        {multi
          ? parsed
              .filter((p) => p.ti != null)
              .map((p, i) => (
                <rect key={`t${i}`} x={sx(p.a)} y={PAD.t} width={Math.max(0.5, sx(p.z) - sx(p.a))} height={7} fill={targetShade(p.ti ?? 0)} />
              ))
          : null}
        {parsed.map((p, i) =>
          p.k === "before" || p.k === "after" ? (
            <rect key={i} className={t.idle} x={sx(p.a)} y={barY + 0.5} width={Math.max(0, sx(p.z) - sx(p.a))} height={33} />
          ) : (
            <g key={i}>
              <rect x={sx(p.a)} y={barY} width={Math.max(0.5, sx(p.z) - sx(p.a))} height={34} fill={fill(p)} opacity={p.k === "rejected" ? 0.55 : 1} />
              {p.k === "rejected" || p.k === "clouds" ? (
                <rect x={sx(p.a)} y={barY} width={Math.max(0.5, sx(p.z) - sx(p.a))} height={34} fill="url(#budget-hatch)" />
              ) : null}
            </g>
          ),
        )}
        {ticks.map((h, i) =>
          i % every ? null : (
            <text key={h} className={t.axis} x={sx(h)} y={H - 6} textAnchor="middle">
              {clock(new Date(h).toISOString())}
            </text>
          ),
        )}
        {hover != null && hover >= t0 && hover <= t1 ? <line className={t.cursor} x1={sx(hover)} x2={sx(hover)} y1={barY - 4} y2={barY + 38} /> : null}
      </svg>
      {at && hover != null ? (
        <div className={t.tooltip} style={{ left: `${(100 * Math.min(sx(hover) + 12, w - 290)) / w}%` }}>
          <div className="eyebrow">
            {clock(new Date(at.a).toISOString())}–{clock(new Date(at.z).toISOString())} · {hours((at.z - at.a) / 1000)}
          </div>
          <div>
            {at.k === "exposure" || at.k === "rejected" ? (
              <>
                <FilterChip filter={at.f} long /> {at.k === "rejected" ? "exposure, rejected" : "exposure"}
              </>
            ) : (
              b.labels[at.k]
            )}
          </div>
          {at.ti != null && b.targets[at.ti] ? <div className="muted">{b.targets[at.ti].target}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Each kind's time inside the dark window, with exposure split by filter. */
function BudgetTable({ b }: { b: NightBudget }) {
  const dark = b.dark.seconds ?? Object.values(b.totals).reduce((s, v) => s + (v ?? 0), 0);
  const byFilter = useMemo(() => {
    const out = new Map<string, number>();
    const a0 = b.dark.start ? Date.parse(b.dark.start) : -Infinity;
    const z0 = b.dark.end ? Date.parse(b.dark.end) : Infinity;
    for (const [k, a, z, f] of b.intervals as BudgetInterval[]) {
      if (k !== "exposure") continue;
      const s = Math.max(0, Math.min(Date.parse(z), z0) - Math.max(Date.parse(a), a0)) / 1000;
      out.set(f ?? "?", (out.get(f ?? "?") ?? 0) + s);
    }
    return [...out.entries()].filter(([, s]) => s > 0);
  }, [b]);
  const kinds = b.kinds.filter((k) => (b.totals[k] ?? 0) > 0);
  const swatch = (k: BudgetKind) => {
    if (k === "exposure") return <span className={`${t.swatch} ${t.swatchFilters}`} aria-hidden="true" />;
    if (k === "rejected") return <span className={`${t.swatch} ${t.swatchRejected}`} aria-hidden="true" />;
    if (k === "before" || k === "after") return <span className={`${t.swatch} ${t.swatchIdle}`} aria-hidden="true" />;
    return <span className={t.swatch} style={{ background: KIND_FILL[k] }} aria-hidden="true" />;
  };
  return (
    <div>
      <table className={`table ${t.legendTable}`}>
        <thead>
          <tr>
            <th>In the dark</th>
            <th className="num">Time</th>
            <th className="num">Share</th>
            <th aria-hidden="true" />
          </tr>
        </thead>
        <tbody>
          {kinds.map((k) => {
            const s = b.totals[k] ?? 0;
            return (
              <tr key={k}>
                <td>
                  {swatch(k)}
                  {b.labels[k]}
                  {k === "exposure" && byFilter.length > 1 ? (
                    <span className={t.byFilter}>
                      {byFilter.map(([f, v]) => (
                        <span key={f}>
                          <FilterChip filter={f} /> {hours(v)}
                        </span>
                      ))}
                    </span>
                  ) : null}
                  {k === "dither" && b.dithers ? <span className="muted"> · {b.dithers.count} × {Math.round(b.dithers.medianS)} s</span> : null}
                  {k === "focus" && b.autofocus ? <span className="muted"> · {b.autofocus.count} runs</span> : null}
                  {k === "download" && b.frameOverhead ? <span className="muted"> · {b.frameOverhead.downloadS.toFixed(1)} s a frame</span> : null}
                </td>
                <td className="num">{hours(s)}</td>
                <td className="num">{dark ? `${((100 * s) / dark).toFixed(s / dark < 0.1 ? 1 : 0)} %` : "—"}</td>
                <td>
                  <span className={t.bar}>
                    <span
                      style={{
                        width: `${dark ? Math.min(100, (100 * s) / dark) : 0}%`,
                        background: k === "exposure" ? "var(--status-good)" : k === "before" || k === "after" ? "var(--text-muted)" : KIND_FILL[k],
                      }}
                    />
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The same budget, night after night: whether a change in NINA paid off. */
function OtherNights({ rows, current }: { rows: NightBudgetRow[]; current: string }) {
  if (rows.length < 2) return null;
  const shown = rows.slice(0, 30);
  const pct = (r: NightBudgetRow, kinds: BudgetKind[]) => {
    const d = r.dark.seconds;
    const s = sum(r.totals, kinds);
    return d ? `${Math.round((100 * s) / d)} %` : hours(s);
  };
  return (
    <section className={styles.block}>
      <div className={styles.blockHead}>
        <h2 className="section-title">Night after night</h2>
        <span className="eyebrow">share of each night&apos;s dark · latest {shown.length}</span>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table className={`table ${t.nightsTable}`}>
          <thead>
            <tr>
              <th>Night</th>
              <th>Targets</th>
              <th className="num">Dark</th>
              <th className="num">Kept</th>
              <th className="num">Download</th>
              <th className="num">Dithers</th>
              <th className="num">Focus</th>
              <th className="num" title="Meridian flips, target and filter changes">Flips · changes</th>
              <th className="num">Pauses</th>
              <th className="num">Before · after</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const link = r.sessions.find((s) => s.revisionId && s.session);
              return (
                <tr key={r.date} className={r.date === current ? t.current : undefined}>
                  <td>
                    {link ? (
                      <Link href={`/diagnostics/${link.revisionId}/${encodeURIComponent(link.session ?? "")}?tab=time`}>{r.date}</Link>
                    ) : (
                      r.date
                    )}
                  </td>
                  <td className="muted" title={r.targets.join(" · ")}>
                    {r.targets.length > 1 ? `${r.targets[0]} +${r.targets.length - 1}` : r.targets[0]}
                  </td>
                  <td className="num">{r.dark.seconds ? hours(r.dark.seconds) : "—"}</td>
                  <td className="num">
                    <strong>{pct(r, ["exposure"])}</strong>
                  </td>
                  <td className="num">{pct(r, ["download"])}</td>
                  <td className="num">
                    {pct(r, ["dither"])}
                    {r.dithers ? <span className="muted"> · {r.dithers}</span> : null}
                  </td>
                  <td className="num">
                    {pct(r, ["focus"])}
                    {r.autofocus ? <span className="muted"> · {r.autofocus}</span> : null}
                  </td>
                  <td className="num">{pct(r, ["flip", "target", "filter"])}</td>
                  <td className="num">{pct(r, ["clouds", "pause"])}</td>
                  <td className="num">{pct(r, ["before", "after"])}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
