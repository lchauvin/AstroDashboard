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

/**
 * The plan's when and where: start date (the reminder), site and altitude limit (the visibility),
 * the minimum hours a night must offer to count, and the manual status. Each change saves at once.
 */
export function PlanSettings({ plan, sites }: { plan: TargetPlanDoc; sites: SiteChoice[] }) {
  const router = useRouter();
  const { save, call, busy, error } = usePlanSave(plan.id);
  const site = sites.find((s) => s.id === plan.siteId) ?? sites.find((s) => s.isDefault) ?? sites[0];
  const [limit, setLimit] = useState(String(plan.minAlt ?? site?.minAlt ?? 30));
  const [minHours, setMinHours] = useState(String(plan.minHours));
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(plan.name);
  const [common, setCommon] = useState(plan.commonName ?? "");
  const [ra, setRa] = useState(formatRa(plan.ra));
  const [dec, setDec] = useState(formatDec(plan.dec));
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
    <div className="framed">
      <Marks />
      <div className={styles.controls}>
        <label className={styles.field}>
          <span>Start date</span>
          <input
            type="date"
            className={styles.input}
            value={plan.startDate ?? ""}
            onChange={(e) => void save({ startDate: e.target.value || null })}
            title="On this date you get a reminder on the dashboard and through ntfy"
          />
        </label>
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
          <span>Altitude limit (°)</span>
          <input className={`${styles.input} ${styles.num}`} inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} onBlur={saveLimit} onKeyDown={(e) => e.key === "Enter" && saveLimit()} />
        </label>
        <label className={styles.field}>
          <span>Min. hours a night</span>
          <input className={`${styles.input} ${styles.num}`} inputMode="decimal" value={minHours} onChange={(e) => setMinHours(e.target.value)} onBlur={saveMinHours} onKeyDown={(e) => e.key === "Enter" && saveMinHours()} />
        </label>
        <label className={styles.field}>
          <span>Status</span>
          <select className={styles.select} value={plan.status ?? ""} onChange={(e) => void save({ status: (e.target.value || null) as TargetPlanDoc["status"] })}>
            <option value="">Automatic</option>
            <option value="done">Done</option>
            <option value="archived">Archived</option>
          </select>
        </label>
        <span style={{ flex: 1 }} />
        <button type="button" className="button" onClick={() => setEditing((v) => !v)} aria-expanded={editing}>
          {editing ? "Close" : "Edit name & coordinates"}
        </button>
        <button type="button" className={`button ${styles.dangerButton}`} onClick={remove} disabled={busy}>
          Delete plan
        </button>
      </div>
      {editing ? (
        <div className={styles.controls} style={{ borderTop: "1px solid var(--color-divider)" }}>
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
        <div className={styles.controls} style={{ paddingTop: 0 }}>
          <span className={styles.error}>{localError ?? error}</span>
        </div>
      ) : null}
    </div>
  );
}
