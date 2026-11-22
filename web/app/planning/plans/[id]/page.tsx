import Link from "next/link";
import { notFound } from "next/navigation";

import { EngineNotice } from "@/components/EngineNotice";
import { ExposurePlan } from "@/components/planning/plans/ExposurePlan";
import { FramingPlanner } from "@/components/planning/plans/FramingPlanner";
import { LinkBanner } from "@/components/planning/plans/LinkBanner";
import { PlanImages } from "@/components/planning/plans/PlanImages";
import { PlanningNav } from "@/components/planning/plans/PlanningNav";
import { PlanNotes, PlanLinks } from "@/components/planning/plans/NotesLinks";
import { PlanSettings } from "@/components/planning/plans/PlanSettings";
import { StatusBadge } from "@/components/planning/plans/StatusBadge";
import { VisibilityChart } from "@/components/planning/plans/VisibilityChart";
import styles from "@/components/planning/plans/plans.module.css";
import { TelescopiusCard } from "@/components/TelescopiusCard";
import { Marks } from "@/components/ui";
import { formatDec, formatRa } from "@/lib/astro/coordinates";
import { hm } from "@/lib/format";
import { isoDate } from "@/lib/planning/night";
import { mosaicLabel, planTitle } from "@/lib/planning/planDoc";
import { FILTER_LETTERS } from "@/lib/planning/rig";
import { findCatalog } from "@/server/catalog";
import { loadPlanningData } from "@/server/planning";
import { loadPlan, viewPlan } from "@/server/plans";
import { loadTelescopiusObject } from "@/server/telescopius";
import pageStyles from "../../../library/library.module.css";

export const dynamic = "force-dynamic";

type Params = { id: string };

export async function generateMetadata({ params }: { params: Promise<Params> }) {
  const { id } = await params;
  const plan = await loadPlan(id);
  return { title: plan ? `Plan · ${plan.name}` : "Plan" };
}

const fmt = (iso: string, year = true) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-CA", { month: "short", day: "numeric", ...(year ? { year: "numeric" } : {}) });
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00`) - Date.parse(`${a}T12:00:00`)) / 86_400_000);

export default async function PlanPage({ params }: { params: Promise<Params> }) {
  const { id } = await params;
  const [res, plan] = await Promise.all([loadPlanningData(), loadPlan(id)]);
  if (!res.ok) {
    return (
      <main className="page">
        <EngineNotice reason={res.reason} message={res.message} />
      </main>
    );
  }
  if (!plan) notFound();
  const data = res.data;
  const today = isoDate(new Date());
  const v = viewPlan(data, plan, today);
  if (!v) {
    return (
      <main className="page">
        <h1 className={pageStyles.title}>{plan.name}</h1>
        <p className={pageStyles.summary}>
          No site yet. <Link href="/settings">Add one in Settings → Sites</Link>.
        </p>
      </main>
    );
  }
  const telescopius = await loadTelescopiusObject(plan.catalogId ?? plan.name, plan.commonName, ...plan.aliases.slice(0, 2));
  const { site, summary, nights } = v;
  const rig = data.rig;
  const letters = FILTER_LETTERS.filter((l) => rig.owned.includes(l));
  const sites = data.context.sites.map((s) => ({ id: s.id, name: s.name, minAlt: s.minAlt, isDefault: s.isDefault }));
  const st = plan.derivedStatus;
  const startIn = plan.startDate ? daysBetween(today, plan.startDate) : null;
  const rem = summary.remaining;
  // The night-by-night target page needs a catalog (or Telescopius list) entry for the target.
  const ideaName = findCatalog(plan.catalogId, plan.name, plan.commonName)?.name ?? data.listed.find((i) => i.name === (plan.catalogId ?? plan.name))?.name ?? null;

  return (
    <main className="page">
      <PlanningNav active="plans" />
      <div className={pageStyles.head}>
        <div>
          <Link href="/planning/plans" className="eyebrow">
            ← Plans
          </Link>
          <h1 className={pageStyles.title}>{planTitle(plan)}</h1>
          <p className={pageStyles.summary} style={{ display: "flex", flexWrap: "wrap", gap: "6px 12px", alignItems: "center" }}>
            <StatusBadge status={st} goalsMet={v.goalsMet} />
            <span className="mono" style={{ fontSize: 13 }}>
              RA {formatRa(plan.ra)} · Dec {formatDec(plan.dec)}
            </span>
            {plan.sizeArcmin ? <span>{Math.round(plan.sizeArcmin)}′</span> : null}
            <span className={styles.muted}>
              {plan.source === "telescopius" ? "from your Telescopius list" : plan.source === "catalog" ? "from the catalog" : "entered by hand"}
            </span>
            {plan.linkedRevision ? (
              <Link href={`/planning/target/${encodeURIComponent(plan.linkedRevision)}?site=${site.id}`}>Tonight at {site.name} →</Link>
            ) : ideaName ? (
              <Link href={`/planning/target/${encodeURIComponent(`idea:${ideaName}`)}?site=${site.id}`}>Tonight at {site.name} →</Link>
            ) : null}
          </p>
        </div>
      </div>

      <PlanSettings plan={plan} sites={sites} />
      <LinkBanner plan={plan} />

      <section className={`framed ${styles.summary}`} style={{ marginTop: 22 }} aria-label="Summary">
        <Marks />
        <div className={styles.summaryCell}>
          <div className="eyebrow">Start</div>
          <div className={`${styles.big} num`}>{plan.startDate ? fmt(plan.startDate) : "No date"}</div>
          <div className={styles.small}>
            {startIn == null
              ? "Set a start date to get a reminder (dashboard and ntfy)."
              : startIn > 0
                ? `In ${startIn} day${startIn === 1 ? "" : "s"}: you get a reminder that day.`
                : startIn === 0
                  ? "Today."
                  : `Started ${-startIn} day${startIn === -1 ? "" : "s"} ago.`}
          </div>
        </div>
        <div className={styles.summaryCell}>
          <div className="eyebrow">{v.from > today ? (summary.inWindow ? "Window at the start" : "Next window after the start") : summary.inWindow ? "Window, now" : "Next window"}</div>
          <div className={`${styles.big} num`}>{summary.window ? `${fmt(summary.window.start, false)} – ${fmt(summary.window.end, false)}` : "None"}</div>
          <div className={styles.small}>
            {summary.window
              ? `Above ${Math.round(v.limit)}° for ≥ ${hm(plan.minHours)} in darkness, ${summary.window.nights} nights, avg ${summary.window.avgHours.toFixed(1)} h, peak ${Math.round(summary.window.peakAlt)}°.`
              : `Never above ${Math.round(v.limit)}° long enough at ${site.name}.`}
          </div>
        </div>
        <div className={styles.summaryCell}>
          <div className="eyebrow">{plan.startDate && plan.startDate > today ? "From the start date" : "From tonight"}</div>
          <div className={`${styles.big} num`}>{rem ? hm(rem.hours) : "—"}</div>
          <div className={styles.small}>{rem ? `${rem.nights} nights left in the window, ${hm(rem.moonlessHours)} of it moonless.` : "Nothing left in a window."}</div>
        </div>
        <div className={styles.summaryCell}>
          <div className="eyebrow">Planned</div>
          <div className={`${styles.big} num`}>{hm(v.plannedHours)}</div>
          <div className={styles.small}>
            {v.plannedHours > 0
              ? plan.linkedRevision
                ? `${hm(v.plannedHours - v.missingHours)} done, ${hm(v.missingHours)} to go.`
                : rem && rem.hours > 0
                  ? `${Math.round((v.plannedHours / rem.hours) * 100)} % of the usable hours left.`
                  : "No usable hours to put them in."
              : "No hours planned yet."}
            {v.panels > 1 && v.plannedHours > 0 ? ` ${mosaicLabel(plan)}: ${hm(v.plannedHours / v.panels)} a panel.` : ""}
          </div>
        </div>
      </section>

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <h2 className="section-title">Exposure plan</h2>
        </div>
        <ExposurePlan plan={plan} letters={letters} progress={v.progress} panels={v.panels} panelProgress={v.panelProgress} />
      </section>

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <h2 className="section-title">Visibility over the year</h2>
        </div>
        <p className={styles.visText}>{summary.text}</p>
        <div className="framed" style={{ padding: "18px 20px" }}>
          <Marks />
          <VisibilityChart nights={nights} windows={v.windows} limit={v.limit} startDate={plan.startDate} title={plan.name} />
        </div>
      </section>

      <section className={styles.section} id="framing">
        <div className={styles.sectionHead}>
          <h2 className="section-title">Framing{v.panels > 1 ? ` · ${mosaicLabel(plan)}` : ""}</h2>
        </div>
        <FramingPlanner plan={plan} fovW={rig.fov.width} fovH={rig.fov.height} rigName={`${rig.telescope.name} · ${rig.camera.name}`} />
      </section>

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <h2 className="section-title">Images</h2>
        </div>
        <PlanImages plan={plan} />
      </section>

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <h2 className="section-title">Links</h2>
        </div>
        <PlanLinks plan={plan} />
      </section>

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <h2 className="section-title">Notes</h2>
        </div>
        <PlanNotes plan={plan} />
      </section>

      {telescopius?.keySet ? (
        <section className={styles.section}>
          <TelescopiusCard payload={telescopius} />
        </section>
      ) : null}
    </main>
  );
}
