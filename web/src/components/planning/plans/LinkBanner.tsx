"use client";

import Link from "next/link";

import type { TargetPlanDoc } from "@/lib/planning/planDoc";
import styles from "./plans.module.css";
import { planRequest, usePlanSave } from "./usePlanSave";

const fmt = (iso: string | null) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString("en-CA", { month: "short", day: "numeric", year: "numeric" }) : "no night yet");

/** "Found in your Library: … — Link / Not this one", or the current link with Unlink. */
export function LinkBanner({ plan }: { plan: TargetPlanDoc }) {
  const { call, busy, error } = usePlanSave(plan.id);
  const post = (path: string, body?: unknown) => call(() => planRequest(`/engine/api/plans/${plan.id}/${path}`, "POST", body ?? {}));

  if (plan.linked) {
    const l = plan.linked;
    return (
      <div className={styles.banner} style={{ borderColor: "var(--color-divider)", background: "transparent" }}>
        <span>
          Shooting as <b>{l.folder}</b> in the Library{Object.keys(plan.goalsWritten).length ? `; this plan set its ${Object.keys(plan.goalsWritten).join(", ")} goals` : ""}.
        </span>
        <Link href={`/library/${encodeURIComponent(l.revisionId)}`}>Open in Library</Link>
        <button
          type="button"
          className={styles.linkButton}
          disabled={busy}
          onClick={() => window.confirm("Unlink? The goals this plan wrote (and you have not changed) are removed from the Library target.") && post("unlink")}
        >
          Unlink
        </button>
        {error ? <span className={styles.error}>{error}</span> : null}
      </div>
    );
  }
  const c = plan.candidates[0];
  if (!c) return null;
  const why = c.reasons.includes("name") && c.reasons.includes("position") ? "same name and position" : c.reasons.includes("name") ? "same name" : `${c.separationDeg?.toFixed(2)}° away`;
  return (
    <div className={styles.banner}>
      <span>
        Found in your Library: <b>{c.folder}</b> ({why}; {c.nights} night{c.nights === 1 ? "" : "s"}, last {fmt(c.lastNight)}). Link it to set its goals from this plan?
      </span>
      <button type="button" className="button button-primary" disabled={busy} onClick={() => post("link", { revisionId: c.revisionId })}>
        Link
      </button>
      <button type="button" className={styles.linkButton} disabled={busy} onClick={() => post("dismiss", { revisionId: c.revisionId })}>
        Not this one
      </button>
      {plan.candidates.length > 1 ? <span className={styles.sub}>{plan.candidates.length - 1} other match{plan.candidates.length > 2 ? "es" : ""} after this one</span> : null}
      {error ? <span className={styles.error}>{error}</span> : null}
    </div>
  );
}
