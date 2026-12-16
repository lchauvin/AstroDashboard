import Link from "next/link";

import { EngineNotice } from "@/components/EngineNotice";
import { DewWarning, NightTile, QualityBadge, dayLabel, nightHref } from "@/components/planning/Nights";
import { PlanControls } from "@/components/planning/PlanControls";
import { PlanningNav } from "@/components/planning/plans/PlanningNav";
import plansStyles from "@/components/planning/plans/plans.module.css";
import { StatusBadge } from "@/components/planning/plans/StatusBadge";
import { filterColor, hm } from "@/lib/format";
import { planTitle, targetHref } from "@/lib/planning/planDoc";
import { dashboardViews, dashboardProjects, type PlanView } from "@/server/plans";
import styles from "@/components/planning/overview.module.css";
import { isoDate, nightGrid } from "@/lib/planning/night";
import { nightQuality, nextGoodNight } from "@/lib/planning/quality";
import { loadPlanningData, ratedNights } from "@/server/planning";
import pageStyles from "../library/library.module.css";

import { nightForecast } from "@/lib/planning/forecast";
import { FILTER_NAMES } from "@/lib/planning/rig";
import { ideaRow, type projectRow } from "@/lib/planning/dashboard";
import { FilterChip } from "@/components/ui";
import { Projects, Discovery } from "@/components/planning/Projects";
import { FilterPriorityList } from "@/components/planning/FilterPriorityList";
import { localTime } from "@/components/planning/bits";
import { RefreshLists } from "@/components/planning/RefreshLists";
import d from "@/components/planning/dashboard.module.css";

export const dynamic = "force-dynamic";
export const metadata = { title: "Planning" };

type Search = { site?: string; date?: string };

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
  const date = sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) && isoDate(new Date(sp.date + "T12:00:00")) === sp.date ? sp.date : today;
  const rated = await ratedNights(res.data, sp.site, date, LOOKAHEAD_DAYS);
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
  const { tonight, schedule, rig } = result;
  const q = "?" + new URLSearchParams({ site: site.id, date });
  const quality = nights[0].quality;
  const next = nextGoodNight(nights);
  const moonlit = nights.slice(1).find((n) => n.quality.level === "moonlit");
  const week = Array.from({ length: 8 }, (_, i) => {
    const day = isoDate(new Date(today + "T12:00:00"), i);
    const ratedDay = nights.find((n) => n.night.date === day);
    if (ratedDay) return ratedDay;
    // The strip stays anchored to today even when reviewing a later session.
    const night = { ...nightGrid(site, day), best: null };
    const forecast = nightForecast(payload?.forecast ?? null, night.dusk, night.dawn);
    return { night, forecast, quality: nightQuality(night, forecast) };
  });
  const nextInWeek = nextGoodNight(week);
  const weeks = res.data.context.settings.notify?.closingWeeks ?? 3;
  const planViews = dashboardViews(res.data, date);
  const projects = dashboardProjects(res.data, result, planViews);
  const block = schedule.blocks[0];
  const first = block?.segments[0];
  const project = projects.find((p) => p.key === block?.key);
  const remaining = project?.goals.find((g) => g.letter === first?.letter)?.remaining;
  const poor = quality.level === "poor";

  return (
    <main className="page">
      <PlanningNav active="overview" query={q} />
      <div className={d.head}>
        <h1>Planning</h1>
        <PlanControls sites={res.data.context.sites} siteId={site.id} date={date} />
      </div>
      <section aria-label="Upcoming nights">
        <div className={styles.week}>
          {week.map((n, i) => (
            <NightTile
              key={n.night.date}
              n={n}
              siteId={site.id}
              tonight={i === 0}
              selected={date === n.night.date}
              next={nextInWeek?.basis === "forecast" && nextInWeek.night.date === n.night.date}
            />
          ))}
        </div>
        {payload?.error && <p className={d.warn}>{payload.error}</p>}
      </section>
      <div className={d.heading}>
        <h2 className="section-title">
          {date === today ? "Tonight · " : ""}
          {dayLabel(date)}
        </h2>
        <QualityBadge q={quality} />
        <Link href={nightHref(date, site.id)}>Night details →</Link>
      </div>
      <div className={d.facts}>
        <span>{quality.summary}</span>
        {tonight.dusk && tonight.dawn ? (
          <span>
            Dark {localTime(tonight.dusk)}–{localTime(tonight.dawn)}
          </span>
        ) : (
          "No astronomical darkness"
        )}
        <span>
          Moon {Math.round(tonight.moonIllum * 100)}% · {hm(tonight.moonFreeHours)} moon-free
        </span>
        {quality.agreement != null && <span>Models agree {Math.round(quality.agreement * 100)}%</span>}
        <DewWarning q={quality} long />
      </div>
      <div className={styles.hero}>
        <section className={styles.card + " " + styles.cardMain}>
          <h3 className={styles.cardDate}>{quality.weatherKnown ? "Recommended session" : "Provisional session · weather unknown"}</h3>
          {poor ? (
            <>
              <strong className={styles.cardTitle}>Skip setup this night</strong>
              <span className={styles.summary}>
                {quality.summary}.{" "}
                {moonlit && (!next || moonlit.night.date < next.night.date) && (
                  <Link href={"/planning?site=" + site.id + "&date=" + moonlit.night.date}>
                    Clear but moonlit on {dayLabel(moonlit.night.date)} · {hm(moonlit.quality.hours)}
                  </Link>
                )}
              </span>
            </>
          ) : first ? (
            <>
              <Link href={targetHref(block.key, q)} className={styles.cardTitle}>
                {block.title}
                {block.subtitle && block.subtitle !== block.title ? " · " + block.subtitle : ""}
              </Link>
              <div className={d.actions}>
                <FilterChip filter={first.letter} /> {FILTER_NAMES[first.letter]} · {localTime(first.start)}–{localTime(first.end)}
              </div>
              <div className={styles.summary}>
                {project?.best?.letter === first.letter ? project.advice : "Start with this window to fit the scheduled targets into the night."}
                {remaining != null && " " + hm(remaining) + " left in " + FILTER_NAMES[first.letter] + "."}
                {project?.closes != null && project.closes <= weeks * 7 && (
                  <strong className={d.warn}>
                    {" "}
                    {project.closes ? "Season closes in " + project.closes + " days." : "This window ends on the selected night."}
                  </strong>
                )}
              </div>
            </>
          ) : (
            <span>No session fits the current visibility, goals and schedule settings.</span>
          )}
          <div className={styles.cardFoot}>
            <Link href={nightHref(date, site.id)}>Review & adjust session →</Link>
            {next && (
              <Link href={"/planning?site=" + site.id + "&date=" + next.night.date}>
                {next.basis === "forecast" ? "Next good night" : "Next dark window · weather unknown"} · {dayLabel(next.night.date)}
              </Link>
            )}
          </div>
        </section>
        <section className={styles.card}>
          <h3 className={styles.cardDate}>Filter priority · relative to a moonless hour</h3>
          <FilterPriorityList priority={result.priority} compact />
          <div className={styles.summary}>{result.priority.summary}</div>
        </section>
      </div>
      {!poor && first && tonight.dusk && tonight.dawn && (
        <section className={styles.card}>
          <h3 className={styles.cardDate}>
            Suggested sequence · {hm(schedule.coveredHours)} of {hm(schedule.darkHours)} dark · before cloud cover
          </h3>
          <div className={d.track} aria-hidden>
            {schedule.blocks.flatMap((b) =>
              b.segments.map((x) => (
                <span
                  key={x.start}
                  style={{
                    left: ((x.start - tonight.dusk!) * 100) / (tonight.dawn! - tonight.dusk!) + "%",
                    width: ((x.end - x.start) * 100) / (tonight.dawn! - tonight.dusk!) + "%",
                    background: filterColor(x.letter),
                  }}
                />
              )),
            )}
          </div>
          <div className={d.actions}>
            {schedule.blocks.flatMap((b) =>
              b.segments.map((x) => (
                <Link key={x.start} href={targetHref(b.key, q)} className={d.best}>
                  <FilterChip filter={x.letter} />
                  {localTime(x.start)}–{localTime(x.end)} · {b.title}
                </Link>
              )),
            )}
          </div>
        </section>
      )}

      <section>
        <div className={d.heading}>
          <h2 className="section-title">My projects</h2>
          <Link href={"/planning/targets" + q}>Compare all targets →</Link>
        </div>
        <Projects key={q} rows={projects} date={date} site={site.id} weeks={weeks} />
      </section>

      <PlansSection views={planViews} today={date} closingWeeks={weeks} projects={projects} site={site.id} />

      <section>
        <div className={d.heading}>
          <h2 className="section-title">Discover your next project</h2>
          <Link href={"/planning/targets" + q + "#ideas"}>Explore all ideas →</Link>
        </div>
        <Discovery key={q} rows={result.ideas.map(ideaRow)} date={date} site={site.id} />
        {res.data.lists.length > 0 && <RefreshLists fetchedAt={res.data.listsFetchedAt} />}
        {res.data.listsError && (
          <p className={d.warn}>
            {res.data.listsError.includes("PLAN_LIMIT_REACHED")
              ? "Your Telescopius plan doesn’t include API access. " + (res.data.lists.length ? "Showing saved lists." : "")
              : res.data.listsError}
          </p>
        )}
      </section>
      <details className={styles.foot}>
        <summary>Rig, calibration & ranking</summary>
        <p>
          {rig.telescope.name} · {rig.camera.name} · {rig.fov.width.toFixed(1)}° × {rig.fov.height.toFixed(1)}° · SQM {site.sqm} ·{" "}
          {result.calibration?.frames ?? 0} calibration frames
        </p>
        <p>
          Project priority weighs dark time, moonlight, goal deficit and project stage. Filter priority averages your visible projects. Individual
          projects skip completed filters. Season estimates use the minimum session block at this site. Linked projects here use their plan’s
          visibility limits.
        </p>
        <p>
          Recommended ideas combine 60% relative night score including framing and 40% relative visibility over 90 nights. Framing favours objects
          spanning 60% of the field width. Upcoming ideas can be out of season on the selected date.
        </p>
      </details>
    </main>
  );
}

const daysTo = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00`) - Date.parse(`${a}T12:00:00`)) / 86_400_000);
const shortDay = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-CA", { month: "short", day: "numeric" });

/** Plans worth a look today: windows closing with hours missing, active ones, and the ones starting in the next 30 days. */
function PlansSection({
  views,
  today,
  closingWeeks,
  projects,
  site,
}: {
  views: PlanView[];
  today: string;
  closingWeeks: number;
  projects: ReturnType<typeof projectRow>[];
  site: string;
}) {
  const closing = views.filter(
    (v) =>
      v.summary.closesOn &&
      !v.goalsMet &&
      daysTo(today, v.summary.closesOn) <= closingWeeks * 7 &&
      (v.plan.derivedStatus === "active" || v.plan.derivedStatus === "shooting"),
  );
  const active = views.filter((v) => (v.plan.derivedStatus === "active" || v.plan.derivedStatus === "shooting") && !closing.includes(v));
  const soon = views.filter((v) => v.plan.derivedStatus === "scheduled" && v.plan.startDate && daysTo(today, v.plan.startDate) <= 30);
  const items = [
    ...closing.map((v) => ({ v, kind: "closing" as const })),
    ...active.map((v) => ({ v, kind: "active" as const })),
    ...soon.map((v) => ({ v, kind: "soon" as const })),
  ].slice(0, 6);
  return (
    <section style={{ marginTop: 36 }}>
      <h2 className="section-title">My plans</h2>
      {items.length ? (
        <div className={plansStyles.planCards} style={{ marginTop: 12 }}>
          {items.map(({ v, kind }) => {
            const project = projects.find((p) => p.key === (v.plan.linkedRevision ?? "plan:" + v.plan.id));
            const best = site === v.site.id && !v.goalsMet && project?.best;
            return (
              <Link
                key={v.plan.id}
                href={`/planning/plans/${v.plan.id}`}
                className={`framed ${plansStyles.planCard}`}
                style={{ color: "inherit", textDecoration: "none" }}
              >
                <span className="eyebrow">
                  {kind === "closing" ? "Window closing" : kind === "soon" ? `Starts ${shortDay(v.plan.startDate!)}` : "In progress"}
                </span>
                <span style={{ fontWeight: 500 }}>{planTitle(v.plan)}</span>
                <span className={plansStyles.sub}>
                  {kind === "closing"
                    ? `Sinks below ${Math.round(v.limit)}° after ${shortDay(v.summary.closesOn!)} · ${hm(v.missingHours)} still to shoot`
                    : v.summary.closesOn
                      ? `Up until ${shortDay(v.summary.closesOn)} · ${hm(v.missingHours)} to go`
                      : v.summary.inWindow
                        ? `Up now, all year at this limit · ${hm(v.missingHours)} to go`
                        : v.summary.window
                          ? `Up from ${shortDay(v.summary.window.start)} to ${shortDay(v.summary.window.end)}`
                          : `Never above ${Math.round(v.limit)}°`}
                </span>
                {v.plannedHours > 0 && v.progress.length > 0 && (
                  <progress
                    className={d.progress}
                    aria-label="Plan integration"
                    max={v.plannedHours}
                    value={Math.max(0, v.plannedHours - v.missingHours)}
                  />
                )}
                <span className={plansStyles.sub}>
                  {v.site.name}
                  {best && " · " + FILTER_NAMES[best.letter]}
                </span>
                <span>
                  <StatusBadge status={v.plan.derivedStatus} goalsMet={v.goalsMet} />
                </span>
              </Link>
            );
          })}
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
