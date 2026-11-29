import Link from "next/link";

import { EngineNotice } from "@/components/EngineNotice";
import { BestPick, DewWarning, NightDetails, NightTile, QualityBadge, dayLabel, nightHref } from "@/components/planning/Nights";
import { PlanControls } from "@/components/planning/PlanControls";
import { ScheduleLine } from "@/components/planning/Schedule";
import { PlanningNav } from "@/components/planning/plans/PlanningNav";
import plansStyles from "@/components/planning/plans/plans.module.css";
import { StatusBadge } from "@/components/planning/plans/StatusBadge";
import { hm } from "@/lib/format";
import { planTitle } from "@/lib/planning/planDoc";
import { viewPlan, type PlanView } from "@/server/plans";
import { SkyEvents } from "@/components/planning/SkyEvents";
import styles from "@/components/planning/overview.module.css";
import { Tip } from "@/components/ui";
import { isoDate } from "@/lib/planning/night";
import { isGood, nextGoodNight } from "@/lib/planning/quality";
import { relevantEvents } from "@/lib/telescopius";
import { loadPlanningData, ratedNights } from "@/server/planning";
import { loadSkyEvents } from "@/server/telescopius";
import pageStyles from "../library/library.module.css";

export const dynamic = "force-dynamic";
export const metadata = { title: "Planning" };

type Search = { site?: string };

/** How far ahead "next good night" looks (the forecast reaches ~10 days; beyond that, the moon decides). */
const LOOKAHEAD_DAYS = 30;

export default async function PlanningPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const res = await loadPlanningData();
  if (!res.ok) {
    return (
      <main className="page">
        <h1 className={pageStyles.title}>Planning</h1>
        <EngineNotice reason={res.reason} message={res.message} />
      </main>
    );
  }
  const today = isoDate(new Date());
  const rated = await ratedNights(res.data, sp.site, today, LOOKAHEAD_DAYS);
  if (!rated) {
    return (
      <main className="page">
        <h1 className={pageStyles.title}>Planning</h1>
        <p className={pageStyles.summary}>
          No site yet. <Link href="/settings">Add one in Settings → Sites</Link>.
        </p>
      </main>
    );
  }
  const { result, payload, nights } = rated;
  const site = result.site;
  const skyEvents = await loadSkyEvents(site.id);
  const events = relevantEvents(skyEvents?.events ?? []);
  const tonight = nights[0];
  const next = nextGoodNight(nights);
  const week = nights.slice(1, 8);
  const tonightWorthIt = tonight.quality.level !== "poor";
  const planViews = res.data.plans
    .filter((p) => p.derivedStatus !== "done" && p.derivedStatus !== "archived" && p.derivedStatus !== "draft")
    .map((p) => viewPlan(res.data, p, today))
    .filter((v): v is PlanView => v != null);

  return (
    <main className="page">
      <PlanningNav active="overview" query={`?site=${site.id}`} />
      <div className={pageStyles.head}>
        <div>
          <div className="eyebrow">Planning · {site.name}</div>
          <h1 className={pageStyles.title}>Planning</h1>
        </div>
        <PlanControls sites={res.data.context.sites} siteId={site.id} date={today} showDate={false} />
      </div>

      <section className={styles.hero}>
        <div className={`${styles.card} ${styles.cardMain}`}>
          <div className={styles.cardDate}>Tonight · {dayLabel(today, { weekday: "long", month: "long", day: "numeric" })}</div>
          <Tip tip={<NightDetails q={tonight.quality} />}>
            <QualityBadge q={tonight.quality} large />
          </Tip>
          <div className={styles.summary}>
            {tonight.quality.summary}
            {tonight.quality.agreement != null ? ` · models agree ${Math.round(tonight.quality.agreement * 100)} %` : ""}
          </div>
          <DewWarning q={tonight.quality} long />
          {tonightWorthIt && tonight.night.schedule?.blocks.length ? <ScheduleLine s={tonight.night.schedule} siteId={site.id} date={today} /> : null}
          <div className={styles.cardFoot}>
            {!tonightWorthIt ? (
              <span className={styles.muted}>Not worth setting up.</span>
            ) : tonight.night.schedule?.blocks.length ? (
              <span />
            ) : (
              <BestPick n={tonight} siteId={site.id} />
            )}
            <Link href={nightHref(today, site.id)}>Night details →</Link>
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.cardDate}>Next good night</div>
          {next ? (
            <>
              <div className={styles.cardTitle}>{dayLabel(next.night.date, { weekday: "long", month: "short", day: "numeric" })}</div>
              <Tip tip={<NightDetails q={next.quality} />}>
                <QualityBadge q={next.quality} />
              </Tip>
              <div className={styles.summary}>
                {next.basis === "forecast" ? next.quality.summary : `${next.quality.summary} — the best bet until the forecast reaches it.`}
                {next.quality.agreement != null ? ` · models agree ${Math.round(next.quality.agreement * 100)} %` : ""}
              </div>
              <DewWarning q={next.quality} long />
              {next.night.schedule?.blocks.length ? <ScheduleLine s={next.night.schedule} siteId={site.id} date={next.night.date} /> : null}
              <div className={styles.cardFoot}>
                {next.night.schedule?.blocks.length ? <span /> : <BestPick n={next} siteId={site.id} />}
                <Link href={nightHref(next.night.date, site.id)}>Details →</Link>
              </div>
            </>
          ) : (
            <div className={styles.summary}>
              {isGood(tonight.quality) ? "Tonight is the one." : `Nothing in the next ${LOOKAHEAD_DAYS} nights.`}
            </div>
          )}
        </div>
      </section>

      <section>
        <h2 className="section-title">Next 7 nights</h2>
        <div className={styles.week} style={{ marginTop: 12 }}>
          {week.map((n) => (
            <NightTile key={n.night.date} n={n} siteId={site.id} />
          ))}
        </div>
      </section>

      <PlansSection views={planViews} today={today} closingWeeks={res.data.context.settings.notify?.closingWeeks ?? 3} />

      {skyEvents?.keySet && (events.length || skyEvents.error) ? (
        <section style={{ marginTop: 36 }}>
          <h2 className="section-title">Sky events · next 30 days</h2>
          {events.length ? <SkyEvents events={events} siteId={site.id} /> : null}
          {skyEvents.error ? <p className={styles.muted}>Telescopius: {skyEvents.error}</p> : null}
        </section>
      ) : null}

      <p className={styles.foot}>
        <Link href={`/planning/targets?site=${site.id}`}>All targets and new ideas →</Link>
        {payload?.error ? (
          <>
            <br />
            {payload.error}
          </>
        ) : null}
      </p>
    </main>
  );
}

const daysTo = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00`) - Date.parse(`${a}T12:00:00`)) / 86_400_000);
const shortDay = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-CA", { month: "short", day: "numeric" });

/** Plans worth a look today: windows closing with hours missing, active ones, and the ones starting in the next 30 days. */
function PlansSection({ views, today, closingWeeks }: { views: PlanView[]; today: string; closingWeeks: number }) {
  const closing = views.filter((v) => v.summary.closesOn && !v.goalsMet && daysTo(today, v.summary.closesOn) <= closingWeeks * 7 && (v.plan.derivedStatus === "active" || v.plan.derivedStatus === "shooting"));
  const active = views.filter((v) => (v.plan.derivedStatus === "active" || v.plan.derivedStatus === "shooting") && !closing.includes(v));
  const soon = views.filter((v) => v.plan.derivedStatus === "scheduled" && v.plan.startDate && daysTo(today, v.plan.startDate) <= 30);
  const items = [...closing.map((v) => ({ v, kind: "closing" as const })), ...active.map((v) => ({ v, kind: "active" as const })), ...soon.map((v) => ({ v, kind: "soon" as const }))].slice(0, 6);
  return (
    <section style={{ marginTop: 36 }}>
      <h2 className="section-title">Plans</h2>
      {items.length ? (
        <div className={plansStyles.planCards} style={{ marginTop: 12 }}>
          {items.map(({ v, kind }) => (
            <Link key={v.plan.id} href={`/planning/plans/${v.plan.id}`} className={`framed ${plansStyles.planCard}`} style={{ color: "inherit", textDecoration: "none" }}>
              <span className="eyebrow">
                {kind === "closing" ? "Window closing" : kind === "soon" ? `Starts ${shortDay(v.plan.startDate!)}` : "In progress"}
              </span>
              <span style={{ fontWeight: 500 }}>{planTitle(v.plan)}</span>
              <span className={plansStyles.sub}>
                {kind === "closing"
                  ? `Sinks below ${Math.round(v.limit)}° after ${shortDay(v.summary.closesOn!)} · ${hm(v.missingHours)} still to shoot`
                  : v.summary.closesOn
                    ? `Up until ${shortDay(v.summary.closesOn)} · ${v.plan.linkedRevision ? `${hm(v.missingHours)} to go` : `${hm(v.plannedHours)} planned`}`
                    : v.summary.inWindow
                      ? `Up now, all year at this limit · ${hm(v.plannedHours)} planned`
                      : v.summary.window
                      ? `Up from ${shortDay(v.summary.window.start)} to ${shortDay(v.summary.window.end)}`
                      : `Never above ${Math.round(v.limit)}°`}
              </span>
              <span>
                <StatusBadge status={v.plan.derivedStatus} goalsMet={v.goalsMet} />
              </span>
            </Link>
          ))}
        </div>
      ) : (
        <p className={styles.muted}>Nothing active or starting in the next 30 days.</p>
      )}
      <p className={styles.muted} style={{ marginTop: 10 }}>
        <Link href="/planning/plans">All plans and the year timeline →</Link>
      </p>
    </section>
  );
}
