"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { Marks } from "@/components/ui";
import { formatDec, formatRa } from "@/lib/astro/coordinates";
import { parseDec, parseRa } from "@/lib/planning/coords";
import type { TargetPlanDoc } from "@/lib/planning/planDoc";
import styles from "./plans.module.css";
import { planRequest, usePlanSave } from "./usePlanSave";

type SiteChoice = { id: string; name: string; minAlt: number; isDefault: boolean };

const fmtDate = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-CA", { month: "short", day: "numeric", year: "numeric" });

/**
 * The plan's actions, beside its title: manual status, editing the name and coordinates (the form opens
 * full width under the header), and deleting the plan. Rendered as a fragment inside the page header,
 * which wraps.
 */
export function PlanActions({ plan }: { plan: TargetPlanDoc }) {
  const router = useRouter();
  const { save, call, busy, error } = usePlanSave(plan.id);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(plan.name);
  const [common, setCommon] = useState(plan.commonName ?? "");
  const [ra, setRa] = useState(formatRa(plan.ra));
  const [dec, setDec] = useState(formatDec(plan.dec));
  const [localError, setLocalError] = useState<string | null>(null);

  const saveIdentity = async () => {
    const r = parseRa(ra);
    const d = parseDec(dec);
    if (r == null || d == null) return setLocalError("Could not read the coordinates (e.g. RA 05 35 17, Dec −05 23 28).");
    if (!name.trim()) return setLocalError("The plan needs a name.");
    setLocalError(null);
    const ok = await save({ name: name.trim(), commonName: common.trim() || null, ra: r, dec: d });
    if (ok) setEditing(false);
  };
  const remove = async () => {
    if (!window.confirm(`Delete the plan for ${plan.name}, with its notes and images? The Library and its goals are not touched.`)) return;
    const ok = await call(() => planRequest(`/engine/api/plans/${plan.id}`, "DELETE"));
    if (ok) router.push("/planning/plans");
  };

  return (
    <>
      <div className={styles.actions}>
        <label className={styles.inlineField}>
          <span>Status</span>
          <select className={styles.select} value={plan.status ?? ""} onChange={(e) => void save({ status: (e.target.value || null) as TargetPlanDoc["status"] })}>
            <option value="">Automatic</option>
            <option value="done">Done</option>
            <option value="archived">Archived</option>
          </select>
        </label>
        <button type="button" className="button" onClick={() => setEditing((v) => !v)} aria-expanded={editing}>
          {editing ? "Close" : "Edit name & coordinates"}
        </button>
        <button type="button" className={`button ${styles.dangerButton}`} onClick={remove} disabled={busy}>
          Delete plan
        </button>
      </div>
      {editing || localError || error ? (
        <div className="framed" style={{ flexBasis: "100%" }}>
          <Marks />
          {editing ? (
            <div className={styles.controls}>
              <label className={styles.field}>
                <span>Name / catalog ID</span>
                <input className={styles.input} value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <label className={styles.field}>
                <span>Common name</span>
                <input className={styles.input} value={common} onChange={(e) => setCommon(e.target.value)} />
              </label>
              <label className={styles.field}>
                <span>RA (h m s, or degrees)</span>
                <input className={styles.input} value={ra} onChange={(e) => setRa(e.target.value)} style={{ fontFamily: "var(--font-mono)" }} />
              </label>
              <label className={styles.field}>
                <span>Dec (° ′ ″)</span>
                <input className={styles.input} value={dec} onChange={(e) => setDec(e.target.value)} style={{ fontFamily: "var(--font-mono)" }} />
              </label>
              <button type="button" className="button button-primary" onClick={saveIdentity} disabled={busy}>
                Save
              </button>
            </div>
          ) : null}
          {localError || error ? (
            <div className={styles.controls} style={editing ? { paddingTop: 0 } : undefined}>
              <span className={styles.error}>{localError ?? error}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export type OverviewWindow = { label: string; range: string; detail: string };
export type OverviewPlanned = { total: string; note: string };

/**
 * The top of the plan: three cards, each with its settings and what they give.
 * Dates: start (the reminder) and end, with the window's end offered while the end date is empty.
 * Visibility: site, altitude limit and minimum hours a night, and the window they give.
 * Planned: the exposure plan's total. Each change saves at once.
 */
export function PlanOverview({
  plan,
  sites,
  suggestedEnd,
  datesNote,
  window: win,
  planned,
}: {
  plan: TargetPlanDoc;
  sites: SiteChoice[];
  /** The end of the window at the start: offered while the end date is empty. */
  suggestedEnd: string | null;
  datesNote: string;
  window: OverviewWindow;
  planned: OverviewPlanned;
}) {
  const { save, error } = usePlanSave(plan.id);
  const site = sites.find((s) => s.id === plan.siteId) ?? sites.find((s) => s.isDefault) ?? sites[0];
  const [limit, setLimit] = useState(String(plan.minAlt ?? site?.minAlt ?? 30));
  const [minHours, setMinHours] = useState(String(plan.minHours));
  const [localError, setLocalError] = useState<string | null>(null);

  const saveLimit = () => {
    const v = Number(limit);
    if (!Number.isFinite(v) || v < 0 || v > 89) return setLocalError("The limit is an altitude from 0 to 89°.");
    setLocalError(null);
    if (v !== (plan.minAlt ?? site?.minAlt)) void save({ minAlt: v });
  };
  const saveMinHours = () => {
    const v = Number(minHours);
    if (!Number.isFinite(v) || v < 0 || v > 12) return setLocalError("Minimum hours: 0 to 12.");
    setLocalError(null);
    if (v !== plan.minHours) void save({ minHours: v });
  };
  const suggest = !plan.endDate && suggestedEnd && (!plan.startDate || suggestedEnd >= plan.startDate) ? suggestedEnd : null;

  return (
    <section className={`framed ${styles.overview}`} aria-label="Dates, visibility and plan">
      <Marks />
      <div className={styles.ovCard}>
        <div className="eyebrow">Dates</div>
        <div className={styles.ovFields}>
          <label className={styles.field}>
            <span>Start</span>
            <input
              type="date"
              className={styles.input}
              value={plan.startDate ?? ""}
              onChange={(e) => void save({ startDate: e.target.value || null })}
              title="On this date you get a reminder on the dashboard and through ntfy"
            />
          </label>
          <label className={styles.field}>
            <span>End</span>
            <input
              type="date"
              className={styles.input}
              value={plan.endDate ?? ""}
              min={plan.startDate ?? undefined}
              onChange={(e) => void save({ endDate: e.target.value || null })}
              title="When you mean to stop; empty for open-ended"
            />
          </label>
        </div>
        <div className={styles.small}>{datesNote}</div>
        {suggest ? (
          <button type="button" className={styles.linkButton} style={{ marginTop: 6 }} onClick={() => void save({ endDate: suggest })} title="The end of the window at the start date">
            End on {fmtDate(suggest)} (window end)
          </button>
        ) : null}
      </div>

      <div className={styles.ovCard}>
        <div className="eyebrow">Visibility</div>
        <div className={styles.ovFields}>
          <label className={styles.field}>
            <span>Site</span>
            <select className={styles.select} value={plan.siteId ?? ""} onChange={(e) => void save({ siteId: e.target.value || null })}>
              <option value="">Default ({sites.find((s) => s.isDefault)?.name ?? "—"})</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.field}>
            <span>Limit (°)</span>
            <input className={`${styles.input} ${styles.numSmall}`} inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} onBlur={saveLimit} onKeyDown={(e) => e.key === "Enter" && saveLimit()} />
          </label>
          <label className={styles.field} title="A night counts when the target is above the limit in darkness for at least this long">
            <span>Min. h / night</span>
            <input className={`${styles.input} ${styles.numSmall}`} inputMode="decimal" value={minHours} onChange={(e) => setMinHours(e.target.value)} onBlur={saveMinHours} onKeyDown={(e) => e.key === "Enter" && saveMinHours()} />
          </label>
        </div>
        <div className={styles.ovResult}>
          <span className={styles.ovLabel}>{win.label}</span>
          <span className={`${styles.big} num`} style={{ marginTop: 0 }}>
            {win.range}
          </span>
        </div>
        <div className={styles.small}>{win.detail}</div>
      </div>

      <div className={styles.ovCard}>
        <div className="eyebrow">Planned</div>
        <div className={`${styles.big} num`}>{planned.total}</div>
        <div className={styles.small}>{planned.note}</div>
      </div>

      {localError || error ? (
        <div className={styles.ovError}>
          <span className={styles.error}>{localError ?? error}</span>
        </div>
      ) : null}
    </section>
  );
}
