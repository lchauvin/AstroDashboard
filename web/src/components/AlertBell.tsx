"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bell } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import type { PlanAlert } from "@/lib/planning/planDoc";
import styles from "./planning/plans/plans.module.css";

const POLL_MS = 5 * 60_000;

const ago = (s: number) => {
  const d = (Date.now() / 1000 - s) / 86400;
  return d < 1 ? "today" : d < 2 ? "yesterday" : `${Math.floor(d)} days ago`;
};

/**
 * Plan alerts (start date reached, window closing, back in season, found in the Library) in the header.
 * Asking the engine for them also raises the start-date and found ones that became due.
 */
export function AlertBell() {
  const pathname = usePathname();
  const [alerts, setAlerts] = useState<PlanAlert[]>([]);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/engine/api/plans/alerts", { cache: "no-store" });
      if (r.ok) setAlerts(((await r.json()) as { alerts: PlanAlert[] }).alerts);
    } catch {
      // the engine is offline: keep what we have
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [load, pathname]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  const unread = alerts.filter((a) => a.read == null);
  const markRead = async (ids: string[]) => {
    if (!ids.length) return;
    setAlerts((all) => all.map((a) => (ids.includes(a.id) && a.read == null ? { ...a, read: Date.now() / 1000 } : a)));
    await fetch("/engine/api/plans/alerts/read", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) }).catch(() => null);
  };
  const shown = alerts.slice(0, 30);

  return (
    <div className={styles.bellWrap} ref={box}>
      <button
        type="button"
        className={styles.bell}
        aria-label={unread.length ? `${unread.length} unread plan alert${unread.length === 1 ? "" : "s"}` : "Plan alerts"}
        aria-expanded={open}
        title="Plan alerts"
        onClick={() => setOpen((v) => !v)}
      >
        <Bell size={17} strokeWidth={1.6} />
        {unread.length ? <span className={styles.bellCount}>{unread.length > 9 ? "9+" : unread.length}</span> : null}
      </button>
      {open ? (
        <div className={styles.bellMenu} role="dialog" aria-label="Plan alerts">
          <div className={styles.bellHead}>
            <span className="eyebrow">Plan alerts</span>
            {unread.length ? (
              <button type="button" className={styles.linkButton} onClick={() => markRead(unread.map((a) => a.id))}>
                Mark all read
              </button>
            ) : null}
          </div>
          {shown.length ? (
            shown.map((a) => (
              <Link
                key={a.id}
                href={`/planning/plans/${a.planId}`}
                className={`${styles.bellItem} ${a.read == null ? styles.bellUnread : ""}`}
                onClick={() => {
                  void markRead([a.id]);
                  setOpen(false);
                }}
              >
                <b>{a.title}</b>
                {a.message}
                <div className={styles.sub}>{ago(a.created)}</div>
              </Link>
            ))
          ) : (
            <div className={styles.bellEmpty}>
              Nothing yet. Plans with a start date remind you here (and on your phone, with ntfy on).{" "}
              <Link href="/planning/plans" onClick={() => setOpen(false)}>
                Plans →
              </Link>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
