"use client";

import Link from "next/link";
import { useState } from "react";
import { FilterChip } from "@/components/ui";
import { hm, stageLabel } from "@/lib/format";
import type { projectRow, ideaRow } from "@/lib/planning/dashboard";
import { targetHref } from "@/lib/planning/planDoc";
import { FILTER_NAMES } from "@/lib/planning/rig";
import { SeasonStrip } from "./bits";
import { scheduleHref } from "./scheduleHref";
import s from "./dashboard.module.css";

type Project = ReturnType<typeof projectRow>;
type Idea = ReturnType<typeof ideaRow>;
type Context = { date: string; site: string };
const pct = (n: number) => Math.round(n * 100) + "%";
const sorts = ["Priority", "Available hours", "Least remaining", "Closing soon"];
const query = ({ site, date }: Context) => "?" + new URLSearchParams({ site, date });

function Best({ best }: Pick<Project, "best">) {
  return best ? (
    <span className={s.best}>
      <FilterChip filter={best.letter} /> {FILTER_NAMES[best.letter]} · {pct(best.efficiency)}
    </span>
  ) : (
    <>—</>
  );
}

export function Projects({ rows, date, site, weeks, full = false }: Context & { rows: Project[]; weeks: number; full?: boolean }) {
  const [sort, setSort] = useState(sorts[0]);
  const [all, setAll] = useState(full);
  const visible = all ? [...rows] : rows.filter((p) => p.score > 0 && p.best);
  if (sort === sorts[1]) visible.sort((a, b) => b.tonightHours - a.tonightHours);
  if (sort === sorts[2]) visible.sort((a, b) => (a.left || Infinity) - (b.left || Infinity));
  if (sort === sorts[3]) visible.sort((a, b) => (a.closes ?? Infinity) - (b.closes ?? Infinity));
  const schedule = { site, main: null, exclude: [], minBlock: null, ideas: null };
  return (
    <>
      <div className={s.toolbar}>
        <span>Hours above the horizon in darkness, before weather. Expand a project for filter goals.</span>
        <select aria-label="Sort projects" value={sort} onChange={(e) => setSort(e.target.value)}>
          {sorts.map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
      </div>
      <div className={s.list}>
        <div className={s.columns} aria-hidden="true">
          <span>Project</span>
          <span>Available</span>
          <span>Best filter</span>
          <span>Still needed</span>
          <span>All goals</span>
          <span>Season</span>
        </div>
        {(all ? visible : visible.slice(0, 5)).map((p, i) => {
          const href = targetHref(p.key, query({ site, date }));
          const planned = p.key.startsWith("plan:");
          const urgent = p.closes != null && p.closes <= weeks * 7;
          const complete = p.progress === 1;
          const short = p.tonightHours > 0 && p.tonightHours < p.minimum;
          return (
            <details key={p.key} className={s.row}>
              <summary className={s.columns}>
                <span className={s.name}>
                  <b>
                    {i + 1}. {p.title}
                  </b>
                  <small>
                    {[p.subtitle !== p.title && p.subtitle !== "Planned" && p.subtitle, planned ? "Plan" : p.stage && stageLabel(p.stage)]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                </span>
                <span data-label="Available">
                  {hm(p.tonightHours)}
                  <small>Max {Math.round(p.maxAlt)}°</small>
                  {short && <small>Below {hm(p.minimum)} block</small>}
                </span>
                <span data-label="Best filter">
                  <Best best={p.best} />
                  {p.best && p.best.efficiency >= 0.9 && <small>Excellent efficiency</small>}
                </span>
                <span data-label="Still needed">
                  {p.left == null ? "—" : hm(p.left)}
                  {!short && p.left != null && p.left > 0 && p.left <= p.tonightHours && <small>Can finish in dark time</small>}
                </span>
                <span data-label="All goals">
                  {p.progress == null ? (
                    p.pending ? (
                      "Pending"
                    ) : (
                      "No goals"
                    )
                  ) : (
                    <>
                      {complete ? "Goals complete" : Math.floor(100 * p.progress) + "%"}
                      <progress aria-label="Overall integration" value={p.progress} max={1} />
                    </>
                  )}
                </span>
                <span data-label="Season" className={urgent && !complete ? s.warn : undefined}>
                  {p.closes == null ? "Year ahead" : p.closes === 0 ? "Window ends now" : "Closes in " + p.closes + " d"}
                  {p.season && <SeasonStrip hours={p.season} start={date} />}
                </span>
              </summary>
              <div className={s.detail}>
                <p>
                  {p.best ? p.advice : complete ? "Goals complete." : "No filter recommendation for this night."} Next 30 / 90 nights ·{" "}
                  {Math.round(p.hours30)} / {Math.round(p.hours90)} h
                </p>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Filter</th>
                      <th>Good</th>
                      <th>Goal</th>
                      <th>Left</th>
                      <th>Efficiency</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.goals.map((g) => (
                      <tr key={g.letter}>
                        <td>
                          <FilterChip filter={g.letter} />
                        </td>
                        <td>{hm(g.good)}</td>
                        <td>{g.goal == null ? (g.note ? "Pending" : "Unset") : hm(g.goal)}</td>
                        <td>{g.remaining == null ? "—" : g.remaining <= 0 ? "Complete" : hm(g.remaining)}</td>
                        <td>{g.efficiency == null ? "—" : pct(g.efficiency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {p.goals.map(
                  (g) =>
                    g.note && (
                      <p key={g.letter}>
                        {FILTER_NAMES[g.letter]} · {g.note}
                      </p>
                    ),
                )}
                <div className={s.actions}>
                  {p.score > 0 && !complete && (
                    <Link href={scheduleHref(date, schedule, { main: p.key })}>{short ? "Review minimum block" : "Prioritize this night"}</Link>
                  )}
                  {p.score > 0 && <Link href={scheduleHref(date, schedule, { exclude: [p.key] })}>Skip this night</Link>}
                  {!planned && <Link href={href + "#goals"}>Edit goals</Link>}
                  <Link href={href}>{planned ? "View plan" : "Target & visibility"} →</Link>
                </div>
              </div>
            </details>
          );
        })}
        {!visible.length && <p>No {all ? "projects with coordinates" : "actionable projects for this night"}.</p>}
      </div>
      {!full && (rows.length > Math.min(5, visible.length) || all) && (
        <button type="button" className={s.more} onClick={() => setAll(!all)}>
          {all ? "Show top projects" : "Show all projects (" + rows.length + ")"}
        </button>
      )}
    </>
  );
}

const views = ["Recommended", "My Telescopius lists", "Best upcoming"];
export function Discovery({ rows, date, site }: Context & { rows: Idea[] }) {
  const [view, setView] = useState(views[0]);
  const [term, setTerm] = useState("");
  const [kind, setKind] = useState("");
  const [filter, setFilter] = useState("");
  const [fit, setFit] = useState("");
  const [all, setAll] = useState(false);
  const matches = rows.filter(
    (p) =>
      (view === views[0] ? !!p.discoveryScore : view === views[1] ? p.listed : p.hours90 > 0) &&
      (!kind || p.classLabel === kind) &&
      (!filter || p.best?.letter === filter) &&
      (!fit || p.fit === fit) &&
      (p.title + " " + p.subtitle).toLowerCase().includes(term.trim().toLowerCase()),
  );
  if (view === views[0]) matches.sort((a, b) => (b.discoveryScore ?? 0) - (a.discoveryScore ?? 0));
  if (view === views[2]) matches.sort((a, b) => b.hours90 - a.hours90);
  return (
    <>
      <div className={s.actions}>
        {views.map((v) => (
          <button
            type="button"
            key={v}
            aria-pressed={view === v}
            onClick={() => {
              setView(v);
              setAll(false);
            }}
          >
            {v}
          </button>
        ))}
      </div>
      <div className={s.toolbar}>
        <input type="search" placeholder="Search ideas" aria-label="Search ideas" value={term} onChange={(e) => setTerm(e.target.value)} />
        <select aria-label="Object type" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">All types</option>
          {[...new Set(rows.map((p) => p.classLabel))].sort().map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
        <select aria-label="Recommended filter" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="">All filters</option>
          {[...new Set(rows.map((p) => p.best?.letter))].sort().map(
            (x) =>
              x && (
                <option key={x} value={x}>
                  {FILTER_NAMES[x]}
                </option>
              ),
          )}
        </select>
        <select aria-label="Framing" value={fit} onChange={(e) => setFit(e.target.value)}>
          <option value="">All framing</option>
          {["Excellent", "Good", "Partial", "Unknown"].map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
      </div>
      <div className={s.list}>
        <div className={s.columns} aria-hidden="true">
          <span>Target</span>
          <span>Available</span>
          <span>Best filter</span>
          <span>Next 90 d</span>
          <span>Framing</span>
          <span>Season · 90 d</span>
        </div>
        {(all ? matches : matches.slice(0, 5)).map((p) => (
          <div className={s.columns} key={p.key}>
            <span>
              <Link href={targetHref(p.key, query({ site, date }))}>{p.title}</Link>
              <small>{[p.subtitle, p.classLabel, p.listed && "Telescopius"].filter(Boolean).join(" · ")}</small>
            </span>
            <span data-label="Available">{hm(p.tonightHours)}</span>
            <span data-label="Best filter">
              <Best best={p.best} />
            </span>
            <span data-label="Next 90 d">{Math.round(p.hours90)} h</span>
            <span data-label="Framing">{p.fit}</span>
            <span data-label="Season · 90 d">{p.season && <SeasonStrip hours={p.season} start={date} />}</span>
          </div>
        ))}
        {!matches.length && <p>No matching ideas in this view.</p>}
      </div>
      {matches.length > 5 && (
        <button type="button" className={s.more} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : "Show all " + matches.length + " ideas"}
        </button>
      )}
    </>
  );
}
