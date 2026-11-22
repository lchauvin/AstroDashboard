"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";

import type { TargetPlanDoc } from "@/lib/planning/planDoc";

export async function planRequest<T = { plan: TargetPlanDoc }>(url: string, method: string, body?: unknown, raw?: BodyInit): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: raw ? undefined : { "Content-Type": "application/json" },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const d = data?.detail;
    throw new Error(typeof d === "string" ? d : typeof d?.message === "string" ? d.message : `Error ${res.status}`);
  }
  return data as T;
}

/** PUT a partial plan, then refresh the server-rendered page (its visibility and summary depend on it). */
export function usePlanSave(planId: string) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const call = useCallback(
    async (fn: () => Promise<unknown>) => {
      setBusy(true);
      setError(null);
      try {
        const r = await fn();
        setSavedAt(Date.now());
        router.refresh();
        return r;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [router],
  );

  const save = useCallback(
    (patch: Partial<TargetPlanDoc>) => call(() => planRequest(`/engine/api/plans/${planId}`, "PUT", patch)),
    [call, planId],
  );

  return { save, call, busy, error, savedAt, setError };
}
