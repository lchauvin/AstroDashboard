import Link from "next/link";
import { Plus } from "lucide-react";

import { EngineNotice } from "@/components/EngineNotice";
import { PlanningNav } from "@/components/planning/plans/PlanningNav";
import { StatusBadge } from "@/components/planning/plans/StatusBadge";
import { YearTimeline, type TimelineRow } from "@/components/planning/plans/YearTimeline";
import styles from "@/components/planning/plans/plans.module.css";
import { FilterChip, Marks } from "@/components/ui";
import { hm } from "@/lib/format";
import { isoDate } from "@/lib/planning/night";
import { STATUS_LABEL, STATUS_ORDER, mosaicLabel, planTitle, type PlanStatus } from "@/lib/planning/planDoc";
import { FILTER_LETTERS } from "@/lib/planning/rig";
import { monthTicks, newMoons } from "@/lib/planning/visibility";
import { loadPlanningData } from "@/server/planning";
import { viewPlan, type PlanView } from "@/server/plans";
import pageStyles from "../../library/library.module.css";

export const dynamic = "force-dynamic";
export const metadata = { title: "Planning · plans" };

const fmt = (iso: string, year = false) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-CA", { month: "short", day: "numeric", ...(year ? { year: "numeric" } : {}) });

export default async function PlansPage() {
  const res = await loadPlanningData();
  if (!res.ok) {
    return (
      <main className="page">
        <h1 className={pageStyles.title}>Plans</h1>
        <EngineNotice reason={res.reason} message={res.message} />
      </main>
    );
  }
  const data = res.data;
  const today = isoDate(new Date());
  const views = data.plans.map((p) => viewPlan(data, p, today)).filter((v): v is PlanView => v != null);
  const order = (s: PlanStatus) => STATUS_ORDER.indexOf(s);
  views.sort((a, b) => order(a.plan.derivedStatus) - order(b.plan.derivedStatus) || (a.plan.startDate ?? "9").localeCompare(b.plan.startDate ?? "9") || a.plan.name.localeCompare(b.plan.name));

  const first = views[0]?.nights ?? [];
  const rows: TimelineRow[] = views.map((v) => ({
    id: v.plan.id,
    title: planTitle(v.plan),
    status: v.plan.derivedStatus,
    startDate: v.plan.startDate,
    endDate: v.plan.endDate ?? null,
    minHours: v.plan.minHours,
    limit: v.limit,
    siteName: v.site.name,
    hours: v.nights.map((n) => Math.round(n.hours * 10) / 10),
  }));
  const groups = STATUS_ORDER.map((s) => ({ status: s, items: views.filter((v) => v.plan.derivedStatus === s) })).filter((g) => g.items.length);

  return (
    <main className="page">
      <PlanningNav active="plans" />
      <div className={pageStyles.head}>
        <div>
          <div className="eyebrow">Planning</div>
          <h1 className={pageStyles.title}>Plans</h1>
          <p className={pageStyles.summary}>
            Targets prepared ahead: when each one is up at its site and limit, its start date, its hours per filter. A start date sends a
            reminder (the bell, and ntfy when it is on); an active plan warns you {data.context.settings.notify?.closingWeeks ?? 3} weeks before its
            target sinks below the limit with hours still missing.
          </p>
        </div>
        <Link href="/planning/plans/new" className="button button-primary" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Plus size={15} strokeWidth={1.8} aria-hidden /> New plan
        </Link>
      </div>

      {!views.length ? (
        <div className="framed" style={{ padding: "28px 24px" }}>
          <Marks />
          <p style={{ margin: 0, fontSize: 15 }}>No plans yet.</p>
          <p className={styles.note} style={{ marginTop: 8 }}>
            Pick a target from your Telescopius lists, the catalog, or type its coordinates, then give it a start date — say, in the summer, the
            targets you want to shoot this winter.
          </p>
          <Link href="/planning/plans/new" className="button button-primary" style={{ display: "inline-flex", marginTop: 14 }}>
            Create your first plan
          </Link>
        </div>
      ) : (
        <>
          <section>
            <div className={styles.sectionHead}>
              <h2 className="section-title">The next twelve months</h2>
            </div>
            {/* No overflow scrolling here: the SVG scales to the width, and the corner marks sit just outside the border. */}
            <div className="framed" style={{ padding: "18px 20px" }}>
              <Marks />
              <YearTimeline rows={rows} dates={first.map((n) => n.date)} newMoons={newMoons(first)} months={monthTicks(first)} />
            </div>
          </section>

          {groups.map((g) => (
            <section key={g.status} className={styles.section}>
              <div className={styles.sectionHead}>
                <h2 className="section-title">
                  {STATUS_LABEL[g.status]} ({g.items.length})
                </h2>
              </div>
              <div style={{ overflowX: "auto" }}>
                <table className={`table ${styles.planList}`}>
                  <thead>
                    <tr>
                      <th>Target</th>
                      <th>Dates</th>
                      <th>Window</th>
                      <th>
                        Hours planned{g.status === "shooting" ? " · done" : ""}
                        {g.items.some((v) => v.panels > 1) ? " (mosaics: all panels)" : ""}
                      </th>
                      <th>Site · limit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {g.items.map((v) => {
                      const p = v.plan;
                      const w = v.summary.window;
                      return (
                        <tr key={p.id}>
                          <td>
                            <Link href={`/planning/plans/${p.id}`} className={styles.titleLink}>
                              {planTitle(p)}
                            </Link>
                            <div className={styles.sub}>
                              <StatusBadge status={p.derivedStatus} goalsMet={v.goalsMet} />
                              {p.linked ? ` ${p.linked.folder}` : p.candidates.length ? " · found in your Library" : ""}
                              {mosaicLabel(p) ? ` · ${mosaicLabel(p)}` : ""}
                            </div>
                          </td>
                          <td className="num" style={{ whiteSpace: "nowrap" }}>
                            {p.startDate ? fmt(p.startDate, p.startDate.slice(0, 4) !== today.slice(0, 4)) : "—"}
                            {p.endDate ? <div className={styles.sub}>to {fmt(p.endDate, p.endDate.slice(0, 4) !== today.slice(0, 4))}</div> : null}
                          </td>
                          <td style={{ whiteSpace: "nowrap" }}>
                            {w ? `${fmt(w.start)} – ${fmt(w.end, true)}` : <span className={styles.muted}>never above {Math.round(v.limit)}°</span>}
                            {v.summary.closesOn ? (
                              <div className={styles.sub}>sinks after {fmt(v.summary.closesOn)}</div>
                            ) : w ? (
                              <div className={styles.sub}>avg {w.avgHours.toFixed(1)} h a night{v.summary.inWindow ? " · no end within a year" : ""}</div>
                            ) : null}
                          </td>
                          <td>
                            <div className={styles.hoursMini}>
                              {FILTER_LETTERS.filter((l) => p.hours[l]).map((l) => {
                                const pr = v.progress.find((x) => x.letter === l);
                                return (
                                  <span key={l}>
                                    <FilterChip filter={l} /> {p.linkedRevision && pr ? `${hm(pr.done)} / ` : ""}
                                    {hm(p.hours[l])}
                                  </span>
                                );
                              })}
                              {!Object.keys(p.hours).length ? <span className={styles.muted}>none yet</span> : null}
                            </div>
                          </td>
                          <td style={{ whiteSpace: "nowrap" }}>
                            {v.site.name} · {Math.round(v.limit)}°
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </>
      )}
    </main>
  );
}
