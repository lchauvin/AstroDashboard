"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";

import styles from "./planning.module.css";

function ago(fetchedAt: number): string {
  const min = Math.max(0, Math.round((Date.now() / 1000 - fetchedAt) / 60));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

/** Re-reads your Telescopius lists now instead of waiting for the engine's 6-hour cache to expire. */
export function RefreshLists({ fetchedAt }: { fetchedAt: number | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/engine/api/telescopius/lists?refresh=true", { cache: "no-store" });
      if (!res.ok) throw new Error(`Engine error ${res.status}`);
      const body = (await res.json()) as { error: string | null };
      if (body.error) setError(body.error);
      startTransition(() => router.refresh());
    } catch (e) {
      setError(e instanceof Error ? e.message : "The engine is not reachable.");
    } finally {
      setBusy(false);
    }
  }

  const working = busy || pending;
  return (
    <span className={styles.sectionNote}>
      {fetchedAt ? <span suppressHydrationWarning>Updated {ago(fetchedAt)} </span> : null}
      <button type="button" className="button" disabled={working} onClick={refresh} title="Get your lists from Telescopius again now">
        <RefreshCw size={13} strokeWidth={1.8} /> {working ? "Refreshing…" : "Refresh from Telescopius"}
      </button>
      {error ? <span> {error}</span> : null}
    </span>
  );
}
