"use client";

import { GripVertical, Plus, X } from "lucide-react";
import { useState } from "react";

import { FilterChip } from "@/components/ui";
import { filterColor, hm } from "@/lib/format";
import type { PlanExposure, TargetPlanDoc } from "@/lib/planning/planDoc";
import { FILTER_LETTERS, FILTER_NAMES } from "@/lib/planning/rig";
import { FilterSelect, type FilterOption } from "./FilterSelect";
import styles from "./plans.module.css";
import { usePlanSave } from "./usePlanSave";

type Progress = { letter: string; planned: number; done: number; missing: number };
type PanelProgress = { panel: string; filters: { letter: string; planned: number; done: number }[] };
type Line = { id: string; filter: string; count: string; seconds: string };

const newId = () => (globalThis.crypto?.randomUUID?.() ?? `${Math.random()}${Date.now()}`).replace(/[^0-9a-f]/g, "").slice(0, 12).padEnd(12, "0");
const toLine = (e: PlanExposure): Line => ({ id: e.id, filter: e.filter, count: String(e.count), seconds: String(e.seconds) });
const num = (s: string) => (s.trim() === "" ? NaN : Number(s.trim().replace(",", ".")));
/** Seconds, or minutes with "m" (5m = 300 s). */
const secs = (s: string) => {
  const m = s.trim().toLowerCase().match(/^(\d+(?:[.,]\d+)?)\s*(s|sec|m|min)?$/);
  if (!m) return NaN;
  const v = Number(m[1].replace(",", "."));
  return m[2]?.startsWith("m") ? v * 60 : v;
};
const lineError = (l: Line): string | null => {
  const c = num(l.count);
  const s = secs(l.seconds);
  if (!Number.isInteger(c) || c < 1 || c > 100_000) return "frames: a whole number";
  if (!Number.isFinite(s) || s <= 0 || s > 7200) return "exposure: seconds (e.g. 300 or 5m)";
  return null;
};
const lineHours = (l: Line) => (lineError(l) ? 0 : (num(l.count) * secs(l.seconds)) / 3600);
/** Presets: their filters, in the order of the name; narrowband at 300 s, broadband at 60 s. */
const PRESETS = ["SHO", "SHORGB", "SHOLRGB"] as const;
const PRESET_SECONDS: Record<string, string> = { S: "300", H: "300", O: "300", L: "60", R: "60", G: "60", B: "60" };
const fmtBytes = (b: number) => (b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);
const fmtNights = (n: number) => (n < 0.95 ? `${n.toFixed(1)} night` : `${n.toFixed(1)} nights`);
const fmtSecs = (s: number) => (s >= 60 && s % 60 === 0 ? `${s / 60} min` : `${s} s`);
/** A line's frames on each panel: "50 × 5 min", or "≈ 51 × 5 min" when they do not divide evenly. */
const perPanel = (l: Line, n: number) => {
  const c = num(l.count) / n;
  return `${Number.isInteger(c) ? "" : "≈ "}${Math.ceil(c)} × ${fmtSecs(secs(l.seconds))}`;
};

/**
 * The exposure plan as lines of frames × seconds per filter; a filter can appear more than once
 * (Blue 30 × 60 s and Blue 150 × 300 s). Each filter's planned hours are the sum of its lines. Once the
 * plan is linked to its Library target: the good hours gathered so far per filter, and which goals the
 * plan wrote there (it fills only goals you had not set).
 *
 * For a mosaic (columns × rows, set in Framing) the lines are the whole mosaic, as the Library counts it:
 * each panel gets its share (frames and hours ÷ panels), and once linked, each panel's progress shows.
 */
export function ExposurePlan({
  plan,
  letters,
  progress,
  panels = 1,
  panelProgress = [],
  nightHours = null,
  frameBytes = 0,
}: {
  plan: TargetPlanDoc;
  /** The rig's filters, offered first. */
  letters: string[];
  progress: Progress[];
  /** Panels in the mosaic (1: a single field). */
  panels?: number;
  /** Per panel of the linked revision (a mosaic in the Library). */
  panelProgress?: PanelProgress[];
  /** Average hours a night above the limit in the window, for the nights each line takes. */
  nightHours?: number | null;
  /** Size of one raw frame on disk (16-bit FITS), for the space each line takes. */
  frameBytes?: number;
}) {
  const { save, busy, error, savedAt } = usePlanSave(plan.id);
  const savedLines = (plan.exposures ?? []).map(toLine);
  const [lines, setLines] = useState<Line[]>(savedLines);
  // Reordering: the row being dragged (by its grip), and whether a grip is pressed (only then is the row draggable).
  const [dragId, setDragId] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const options = [...letters, ...FILTER_LETTERS.filter((l) => !letters.includes(l))];
  const [adding, setAdding] = useState<string>(options[0] ?? "L");
  const addChoices: FilterOption[] = options.map((o) => ({ value: o, label: FILTER_NAMES[o] ?? o, note: letters.length && !letters.includes(o) ? "not in the rig" : undefined }));

  const errors = new Map(lines.map((l) => [l.id, lineError(l)]));
  const invalid = [...errors.values()].some(Boolean);
  const perFilter = new Map<string, number>();
  for (const l of lines) perFilter.set(l.filter, (perFilter.get(l.filter) ?? 0) + lineHours(l));
  const total = [...perFilter.values()].reduce((a, v) => a + v, 0);
  const totalFrames = lines.reduce((a, l) => a + (lineError(l) ? 0 : num(l.count)), 0);
  const norm = (ls: Line[]) => JSON.stringify(ls.map((l) => [l.filter, num(l.count), secs(l.seconds)]));
  const dirty = norm(lines) !== norm(savedLines);
  const legacy = !plan.exposures && Object.keys(plan.hours).length > 0;
  const linked = !!plan.linkedRevision;
  const mosaic = panels > 1;
  const prog = new Map(progress.map((p) => [p.letter, p]));

  const update = (id: string, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  const add = () => {
    // A new line starts with the exposure of the last line in that filter, if any.
    const prev = [...lines].reverse().find((l) => l.filter === adding);
    setLines([...lines, { id: newId(), filter: adding, count: "", seconds: prev?.seconds ?? "" }]);
  };
  /** Moves a line to another position (drag, or arrow keys on its grip). */
  const move = (id: string, to: number) =>
    setLines((ls) => {
      const from = ls.findIndex((l) => l.id === id);
      if (from < 0 || to < 0 || to >= ls.length || from === to) return ls;
      const next = [...ls];
      next.splice(to, 0, ...next.splice(from, 1));
      return next;
    });
  /** Adds a line for each of the preset's filters not in the plan yet; the frames are left for you to fill. */
  const addPreset = (preset: string) => {
    const have = new Set(lines.map((l) => l.filter));
    const missing = [...preset].filter((f) => !have.has(f));
    setLines([...lines, ...missing.map((f) => ({ id: newId(), filter: f, count: "", seconds: PRESET_SECONDS[f] }))]);
  };
  const submit = () => {
    if (invalid || !dirty) return;
    void save({ exposures: lines.map((l) => ({ id: l.id, filter: l.filter, count: num(l.count), seconds: secs(l.seconds) })) });
  };
  const onKey = (e: React.KeyboardEvent) => e.key === "Enter" && submit();
  const letterOrder = (f: string) => FILTER_LETTERS.indexOf(f as (typeof FILTER_LETTERS)[number]);
  const filtersShown = [...perFilter.keys()].sort((a, b) => letterOrder(a) - letterOrder(b));
  const progressLetters = linked ? [...new Set([...filtersShown, ...progress.map((p) => p.letter)])].sort((a, b) => letterOrder(a) - letterOrder(b)) : [];

  return (
    <div>
      {legacy ? (
        <p className={styles.note} style={{ marginTop: 0 }}>
          This plan has hours set the old way ({Object.entries(plan.hours).map(([l, h]) => `${FILTER_NAMES[l] ?? l} ${hm(h)}`).join(", ")}). Add exposure lines to replace them;
          they stay until you save lines.
        </p>
      ) : null}

      {mosaic ? (
        <p className={styles.note} style={{ marginTop: 0 }}>
          <b style={{ fontWeight: 500 }}>
            {plan.framing?.cols} × {plan.framing?.rows} mosaic, {panels} panels
          </b>{" "}
          (set in <a href="#framing">Framing</a>). The frames here are for the whole mosaic; each panel gets 1/{panels} of them.
        </p>
      ) : null}

      <div className={styles.row} style={{ marginBottom: 12, alignItems: "center" }}>
        <FilterSelect value={adding} options={addChoices} onChange={setAdding} label="Filter to add" />
        <button type="button" className="button" onClick={add} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Plus size={14} strokeWidth={1.8} aria-hidden /> Add filter
        </button>
        <span className={styles.muted} style={{ fontSize: 13, marginLeft: 8, marginRight: -8 }}>
          Presets:
        </span>
        {PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            className="button"
            onClick={() => addPreset(p)}
            title={`Adds ${[...p].map((f) => FILTER_NAMES[f] ?? f).join(", ")} (narrowband 300 s, broadband 60 s); filters already in the plan are skipped`}
          >
            {p}
          </button>
        ))}
        <span style={{ flex: 1 }} />
        {error ? <span className={styles.error}>{error}</span> : null}
        {!dirty && savedAt ? <span className={styles.ok}>Saved.</span> : null}
        {dirty && !invalid ? <span className={styles.muted}>Unsaved changes.</span> : null}
        <button type="button" className="button button-primary" disabled={!dirty || busy || invalid} onClick={submit}>
          Save exposure plan
        </button>
      </div>

      {lines.length ? (
        <div style={{ overflowX: "auto" }}>
          <table className={`table ${styles.expTable}`}>
            <thead>
              <tr>
                <th aria-label="Order" />
                <th>Filter</th>
                <th className="num">Frames</th>
                <th />
                <th className="num">Exposure (s)</th>
                <th className="num">Total</th>
                <th>Share</th>
                {nightHours ? <th className="num" title={`At ${nightHours.toFixed(1)} h a night, the window's average above the limit`}>Nights</th> : null}
                {frameBytes ? <th className="num" title="Raw 16-bit FITS frames">Disk</th> : null}
                {mosaic ? <th className="num">Per panel</th> : null}
                <th />
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => {
                const err = errors.get(l.id);
                const touched = l.count !== "" && l.seconds !== "";
                return (
                  <tr
                    key={l.id}
                    className={dragId === l.id ? styles.dragging : undefined}
                    draggable={armed === l.id}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", l.id);
                      setDragId(l.id);
                    }}
                    onDragOver={(e) => {
                      if (!dragId) return;
                      e.preventDefault();
                      if (dragId !== l.id) move(dragId, i);
                    }}
                    onDrop={(e) => e.preventDefault()}
                    onDragEnd={() => {
                      setDragId(null);
                      setArmed(null);
                    }}
                  >
                    <td className={styles.gripCell}>
                      <button
                        type="button"
                        className={styles.grip}
                        aria-label={`Move the ${FILTER_NAMES[l.filter] ?? l.filter} line (line ${i + 1} of ${lines.length}); arrow keys move it`}
                        title="Drag to reorder (or focus and press ↑ ↓)"
                        onMouseDown={() => setArmed(l.id)}
                        onMouseUp={() => setArmed(null)}
                        onKeyDown={(e) => {
                          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                          e.preventDefault();
                          const btn = e.currentTarget;
                          move(l.id, i + (e.key === "ArrowUp" ? -1 : 1));
                          // Keep the focus on the grip of the moved line.
                          requestAnimationFrame(() => btn.focus());
                        }}
                      >
                        <GripVertical size={15} strokeWidth={1.8} aria-hidden />
                      </button>
                    </td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <FilterChip filter={l.filter} /> {FILTER_NAMES[l.filter] ?? l.filter}
                    </td>
                    <td className="num">
                      <input
                        className={`${styles.input} ${styles.num}`}
                        inputMode="numeric"
                        value={l.count}
                        placeholder="30"
                        aria-label="Number of frames"
                        aria-invalid={touched && !!err}
                        onChange={(e) => {
                          // "30x60" (or 30×300s) typed or pasted here fills both fields.
                          const m = e.target.value.trim().match(/^(\d+)\s*[x×*]\s*(\d+(?:[.,]\d+)?\s*(?:s|m|min)?)$/i);
                          update(l.id, m ? { count: m[1], seconds: m[2].replace(/\s+/g, "") } : { count: e.target.value });
                        }}
                        onKeyDown={onKey}
                      />
                    </td>
                    <td className={styles.muted} style={{ padding: "0 2px" }}>
                      ×
                    </td>
                    <td className="num">
                      <input
                        className={`${styles.input} ${styles.num}`}
                        inputMode="decimal"
                        value={l.seconds}
                        placeholder="300"
                        aria-label="Exposure per frame, seconds"
                        aria-invalid={touched && !!err}
                        onChange={(e) => update(l.id, { seconds: e.target.value })}
                        onKeyDown={onKey}
                      />
                    </td>
                    <td className="num" style={{ whiteSpace: "nowrap" }}>
                      {err ? (touched ? <span className={styles.error} style={{ margin: 0 }}>{err}</span> : <span className={styles.muted}>—</span>) : (
                        <>
                          {hm(lineHours(l))}
                          <div className={styles.sub}>
                            {num(l.count)} × {fmtSecs(secs(l.seconds))}
                          </div>
                        </>
                      )}
                    </td>
                    <td className={styles.shareCell}>
                      {err || !total ? (
                        <span className={styles.muted}>—</span>
                      ) : (
                        <span className={styles.share}>
                          <span className={styles.bar}>
                            <span style={{ width: `${(lineHours(l) / total) * 100}%`, background: filterColor(l.filter) }} />
                          </span>
                          <span className={`num ${styles.sharePct}`}>{Math.round((lineHours(l) / total) * 100)} %</span>
                        </span>
                      )}
                    </td>
                    {nightHours ? (
                      <td className="num" style={{ whiteSpace: "nowrap" }}>
                        {err ? <span className={styles.muted}>—</span> : fmtNights(lineHours(l) / nightHours)}
                      </td>
                    ) : null}
                    {frameBytes ? (
                      <td className="num" style={{ whiteSpace: "nowrap" }}>
                        {err ? <span className={styles.muted}>—</span> : fmtBytes(num(l.count) * frameBytes)}
                      </td>
                    ) : null}
                    {mosaic ? (
                      <td className="num" style={{ whiteSpace: "nowrap" }}>
                        {err ? (
                          <span className={styles.muted}>—</span>
                        ) : (
                          <>
                            {hm(lineHours(l) / panels)}
                            <div className={styles.sub}>{perPanel(l, panels)}</div>
                          </>
                        )}
                      </td>
                    ) : null}
                    <td>
                      <button type="button" className={styles.linkButton} onClick={() => setLines(lines.filter((x) => x.id !== l.id))} aria-label={`Remove this ${FILTER_NAMES[l.filter] ?? l.filter} line`} title="Remove">
                        <X size={15} strokeWidth={1.8} aria-hidden style={{ verticalAlign: -3 }} />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className={styles.totalRow}>
                <td />
                <td>Total</td>
                <td className="num">{totalFrames}</td>
                <td />
                <td />
                <td className="num" style={{ whiteSpace: "nowrap" }}>
                  {hm(total)}
                </td>
                <td />
                {nightHours ? (
                  <td className="num" style={{ whiteSpace: "nowrap" }}>
                    {fmtNights(total / nightHours)}
                  </td>
                ) : null}
                {frameBytes ? (
                  <td className="num" style={{ whiteSpace: "nowrap" }}>
                    {fmtBytes(totalFrames * frameBytes)}
                  </td>
                ) : null}
                {mosaic ? (
                  <td className="num" style={{ whiteSpace: "nowrap" }}>
                    {hm(total / panels)}
                  </td>
                ) : null}
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      ) : (
        <p className={styles.muted} style={{ marginTop: 0 }}>
          No exposures planned yet. Add a filter, then its number of frames and the exposure of each.
        </p>
      )}

      {linked && progressLetters.length ? (
        <div style={{ overflowX: "auto", marginTop: 14 }}>
          <table className={`table ${styles.expTable}`}>
            <thead>
              <tr>
                <th>Filter</th>
                <th className="num">Planned (saved)</th>
                <th className="num">Good hours so far</th>
                <th>Progress</th>
                <th>Library goal</th>
              </tr>
            </thead>
            <tbody>
              {progressLetters.map((l) => {
                const p = prog.get(l);
                const pct = p && p.planned > 0 ? Math.min(1, p.done / p.planned) : 0;
                return (
                  <tr key={l}>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <FilterChip filter={l} /> {FILTER_NAMES[l] ?? l}
                    </td>
                    <td className="num">{p ? hm(p.planned) : "—"}</td>
                    <td className="num">{p ? hm(p.done) : "—"}</td>
                    <td>
                      {p ? (
                        <span className={styles.bar} title={`${Math.round(pct * 100)} %`}>
                          <span style={{ width: `${pct * 100}%`, background: filterColor(l) }} />
                        </span>
                      ) : null}
                    </td>
                    <td className={styles.sub} style={{ marginTop: 0 }}>
                      {plan.goalsWritten[l] != null ? "from this plan" : plan.hours[l] ? "yours (left as is)" : ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {linked && panelProgress.length ? (
        <div style={{ overflowX: "auto", marginTop: 14 }}>
          <table className={`table ${styles.expTable}`}>
            <thead>
              <tr>
                <th>Panel</th>
                {panelProgress[0].filters.map((f) => (
                  <th key={f.letter}>
                    <FilterChip filter={f.letter} /> good / planned
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {panelProgress.map((p) => (
                <tr key={p.panel}>
                  <td style={{ whiteSpace: "nowrap" }}>Panel {p.panel}</td>
                  {p.filters.map((f) => {
                    const pct = f.planned > 0 ? Math.min(1, f.done / f.planned) : 0;
                    return (
                      <td key={f.letter} style={{ whiteSpace: "nowrap" }}>
                        <span className="num">
                          {hm(f.done)} / {f.planned > 0 ? hm(f.planned) : "—"}
                        </span>
                        {f.planned > 0 ? (
                          <span className={styles.bar} style={{ marginTop: 4 }} title={`${Math.round(pct * 100)} %`}>
                            <span style={{ width: `${pct * 100}%`, background: filterColor(f.letter) }} />
                          </span>
                        ) : null}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <p className={styles.note} style={{ marginTop: 6 }}>
            {panelProgress.length !== panels
              ? `The Library has ${panelProgress.length} panel${panelProgress.length === 1 ? "" : "s"} so far, the plan ${panels}; each panel's share is the plan's hours ÷ ${Math.max(panels, panelProgress.length)}. `
              : ""}
            Good hours per panel are estimated: the panel&apos;s hours × that filter&apos;s keep rate after diagnostics.
          </p>
        </div>
      ) : null}

    </div>
  );
}
