import Link from "next/link";

import { EngineNotice } from "@/components/EngineNotice";
import { PlanningNav } from "@/components/planning/plans/PlanningNav";
import { TargetPicker } from "@/components/planning/plans/TargetPicker";
import { loadPlanningData } from "@/server/planning";
import { fromList, lookupCandidate } from "@/server/candidates";
import pageStyles from "../../../library/library.module.css";

export const dynamic = "force-dynamic";
export const metadata = { title: "Planning · new plan" };

type Search = { q?: string };

const squash = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

export default async function NewPlanPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const res = await loadPlanningData();
  if (!res.ok) {
    return (
      <main className="page">
        <h1 className={pageStyles.title}>New plan</h1>
        <EngineNotice reason={res.reason} message={res.message} />
      </main>
    );
  }
  const data = res.data;
  const seen = new Set<string>();
  const listed = data.lists
    .flatMap((l) => l.targets.map((t) => fromList(t, l.name)))
    .filter((c) => {
      const k = squash(c.name);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  const planned = data.plans.flatMap((p) => [p.name, p.commonName, p.catalogId]).filter((x): x is string => !!x).map(squash);
  // "Plan it" from a ranking row arrives with ?q=<name>.
  const initial = sp.q ? await lookupCandidate(sp.q) : null;

  return (
    <main className="page">
      <PlanningNav active="plans" />
      <div className={pageStyles.head}>
        <div>
          <Link href="/planning/plans" className="eyebrow">
            ← Plans
          </Link>
          <h1 className={pageStyles.title}>New plan</h1>
          <p className={pageStyles.summary}>
            Pick the target. Its position comes from Telescopius or the catalog (or you type it), and everything else — start date, site and
            limit, hours per filter, framing, notes — is set on the plan page.
          </p>
        </div>
      </div>
      <TargetPicker listed={listed} listsError={data.listsError} planned={planned} initial={initial?.candidate ?? null} initialError={initial?.error ?? null} />
    </main>
  );
}
