import "server-only";
import { projectRow } from "@/lib/planning/dashboard";
import type { PlanResult } from "@/lib/planning/plan";
import { SCHEDULE_DEFAULTS } from "@/lib/planning/schedule";

import { engineGet, engineSend } from "@/lib/engine";
import { hm } from "@/lib/format";
import { isoDate } from "@/lib/planning/night";
import { isLive, panelCount, planTitle, type PlanAlert, type TargetPlanDoc } from "@/lib/planning/planDoc";
import { FILTER_NAMES } from "@/lib/planning/rig";
import type { PlanTarget, Site } from "@/lib/planning/types";
import { summarize, windows, yearVisibility, type VisNight, type VisWindow, type VisibilitySummary } from "@/lib/planning/visibility";
import { notifySettings, publish, type Message } from "./notify";
import { siteFor, type PlanningData } from "./planning";

/**
 * Target plans on the server: loading them, their visibility over the year at
 * their own site and limit, their progress once linked, and the alerts that need
 * the sky (window closing, back in season). The engine raises the start-date and
 * found-in-Library alerts by itself; `checkPlans` adds these two and sends every
 * alert not yet on the phone through ntfy.
 */

export async function loadPlans(): Promise<TargetPlanDoc[] | null> {
  const res = await engineGet<{ plans: TargetPlanDoc[] }>("/api/plans");
  return res.ok ? res.data.plans : null;
}

export async function loadPlan(id: string): Promise<TargetPlanDoc | null> {
  const res = await engineGet<{ plan: TargetPlanDoc }>(`/api/plans/${encodeURIComponent(id)}`);
  return res.ok ? res.data.plan : null;
}

export type FilterProgress = { letter: string; planned: number; done: number; missing: number };

/** One mosaic panel of the linked revision: per planned filter, its share of the plan and its good hours (estimated). */
export type PanelProgress = { panel: string; filters: { letter: string; planned: number; done: number }[] };

export type PlanView = {
  plan: TargetPlanDoc;
  site: Site;
  limit: number;
  nights: VisNight[];
  windows: VisWindow[];
  summary: VisibilitySummary;
  /** The date the summary counts from: today, or the start date when later. */
  from: string;
  /** Per planned filter: good hours so far in the linked revision (0 before linking). */
  progress: FilterProgress[];
  plannedHours: number;
  missingHours: number;
  /** Every planned filter has its hours. */
  goalsMet: boolean;
  /** Panels in the plan's mosaic (1: a single field). The plan's hours are for the whole mosaic. */
  panels: number;
  /** Per panel of the linked revision, once it has panels; [] otherwise. */
  panelProgress: PanelProgress[];
  target: PlanTarget | null;
};

export function planProgress(plan: TargetPlanDoc, target: PlanTarget | null): FilterProgress[] {
  return Object.entries(plan.hours).map(([letter, planned]) => {
    const tot = target?.filters.find((f) => f.filter === letter);
    const done = (tot?.goodSeconds ?? 0) / 3600;
    return { letter, planned, done, missing: Math.max(0, planned - done) };
  });
}

/**
 * Per panel of a linked mosaic: each filter's planned share (the plan's hours ÷ panels) and good hours,
 * estimated as the panel's acquired seconds × that filter's overall keep rate (diagnostics rejection is
 * known per night and filter, not per panel).
 */
export function panelProgress(plan: TargetPlanDoc, target: PlanTarget | null): PanelProgress[] {
  const ps = target?.panelSeconds ?? {};
  const names = Object.keys(ps).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
  if (!target || !names.length) return [];
  const n = Math.max(panelCount(plan), names.length);
  const letters = [...new Set([...Object.keys(plan.hours), ...names.flatMap((p) => Object.keys(ps[p]))])];
  return names.map((panel) => ({
    panel,
    filters: letters.map((letter) => {
      const tot = target.filters.find((f) => f.filter === letter);
      const keep = tot && tot.seconds > 0 ? tot.goodSeconds / tot.seconds : 1;
      return { letter, planned: (plan.hours[letter] ?? 0) / n, done: ((ps[panel][letter] ?? 0) * keep) / 3600 };
    }),
  }));
}

export function viewPlan(data: PlanningData, plan: TargetPlanDoc, today = isoDate(new Date()), days = 365): PlanView | null {
  const site = siteFor(data, plan.siteId);
  if (!site) return null;
  const limit = plan.minAlt ?? site.minAlt;
  const nights = yearVisibility(site, limit, plan.ra, plan.dec, today, days);
  const wins = windows(nights, plan.minHours);
  const from = plan.startDate && plan.startDate > today ? plan.startDate : today;
  const summary = summarize(nights, wins, from, limit, plan.minHours);
  const target = plan.linkedRevision ? (data.context.targets.find((t) => t.id === plan.linkedRevision) ?? null) : null;
  const progress = planProgress(plan, target);
  // From the exposure lines when there are some: the stored hours per filter are rounded to 0.01 h each.
  const plannedHours = plan.exposures?.length
    ? plan.exposures.reduce((a, e) => a + (e.count * e.seconds) / 3600, 0)
    : progress.reduce((a, p) => a + p.planned, 0);
  const missingHours = progress.reduce((a, p) => a + p.missing, 0);
  return {
    plan,
    site,
    limit,
    nights,
    windows: wins,
    summary,
    from,
    progress,
    plannedHours,
    missingHours,
    goalsMet: progress.length > 0 && missingHours < 0.05,
    panels: panelCount(plan),
    panelProgress: panelProgress(plan, target),
    target,
  };
}

const fmt = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-CA", { month: "short", day: "numeric" });
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00`) - Date.parse(`${a}T12:00:00`)) / 86_400_000);

/** The sky-dependent alerts for one plan: its window closing soon with hours missing, or its target coming back. */
export function skyAlerts(v: PlanView, today: string, closingWeeks: number): { kind: "closing" | "rising"; key: string; title: string; message: string }[] {
  const { plan, summary } = v;
  const st = plan.derivedStatus;
  if (st === "done" || st === "archived" || st === "draft" || v.goalsMet) return [];
  const out: ReturnType<typeof skyAlerts> = [];
  const name = planTitle(plan);
  if (isLive(st) && summary.closesOn) {
    const left = daysBetween(today, summary.closesOn);
    if (left >= 0 && left <= closingWeeks * 7) {
      const missing = v.progress.filter((p) => p.missing > 0.05).map((p) => `${FILTER_NAMES[p.letter] ?? p.letter} ${hm(p.missing)}`);
      const rem = summary.remaining;
      out.push({
        kind: "closing",
        key: summary.closesOn,
        title: `Window closing: ${plan.name}`,
        message:
          `${name} sinks below ${Math.round(v.limit)}° after ${fmt(summary.closesOn)} (in ${left} day${left === 1 ? "" : "s"})` +
          (rem ? `: ${rem.nights} night${rem.nights === 1 ? "" : "s"}, ${hm(rem.hours)} left (${hm(rem.moonlessHours)} moonless).` : ".") +
          (missing.length ? ` Still missing: ${missing.join(", ")}.` : ""),
      });
    }
  }
  if (!summary.inWindow && summary.window && st !== "shooting") {
    const until = daysBetween(today, summary.window.start);
    if (until >= 0 && until <= 7 && (!plan.startDate || summary.window.start >= plan.startDate || st === "active")) {
      out.push({
        kind: "rising",
        key: summary.window.start,
        title: `Back in season: ${plan.name}`,
        message: `${name} is above ${Math.round(v.limit)}° in darkness from ${fmt(summary.window.start)} to ${fmt(summary.window.end)} (avg ${summary.window.avgHours.toFixed(1)} h a night).`,
      });
    }
  }
  return out;
}

export type PlansCheck = { raised: number; sent: number; pending: number; alerts: PlanAlert[]; reason: string };

/**
 * Raise the sky alerts, then push the alerts not yet on the phone. `mode`: "check" (scheduled task),
 * "test" (sends the latest alert, or a sample, whatever was sent before), "preview" (sends nothing).
 */
export async function checkPlans(data: PlanningData, mode: "check" | "test" | "preview"): Promise<PlansCheck> {
  const s = await notifySettings();
  const today = isoDate(new Date());
  const plans = (await loadPlans()) ?? [];
  let raised = 0;
  if (mode !== "preview") {
    for (const plan of plans) {
      const v = viewPlan(data, plan, today);
      if (!v) continue;
      for (const a of skyAlerts(v, today, s.closingWeeks)) {
        const r = await engineSend<{ raised: boolean }>("/api/plans/alerts", { planId: plan.id, ...a });
        if (r.ok && r.data.raised) raised++;
      }
    }
  }
  const res = await engineGet<{ alerts: PlanAlert[] }>(`/api/plans/alerts?raise_due=${mode !== "preview"}`);
  const alerts = res.ok ? res.data.alerts : [];
  // Only recent ones: turning reminders on later must not replay months of old alerts.
  const pending = alerts.filter((a) => a.ntfySent == null && a.created * 1000 > Date.now() - 3 * 86_400_000);
  const link = (a: PlanAlert) => (s.dashboardUrl ? `${s.dashboardUrl.replace(/\/+$/, "")}/planning/plans/${a.planId}` : null);
  const message = (a: PlanAlert, prefix = ""): Message => {
    const l = link(a);
    const tag = { start: "calendar", closing: "hourglass_flowing_sand", rising: "sunrise_over_mountains", found: "file_folder" }[a.kind];
    return { title: `${prefix}${a.title}`, message: a.message, priority: a.kind === "closing" ? 4 : 3, tags: [tag], ...(l ? { click: l } : {}) };
  };

  if (mode === "test") {
    if (!s.ntfyTopic) return { raised, sent: 0, pending: pending.length, alerts, reason: "Set an ntfy topic first." };
    const latest = alerts[0];
    await publish(s, latest ? message(latest, "Test · ") : { title: "Test · Plan reminder", message: "No plan alert yet: this is what one looks like.", priority: 3, tags: ["calendar"] });
    return { raised, sent: 1, pending: pending.length, alerts, reason: "Test sent" };
  }
  if (mode === "preview") return { raised, sent: 0, pending: pending.length, alerts, reason: "Preview" };
  if (!s.enabled || !s.planReminders || !s.ntfyTopic) return { raised, sent: 0, pending: pending.length, alerts, reason: "ntfy plan reminders are off" };

  const sent: string[] = [];
  for (const a of [...pending].reverse()) {
    await publish(s, message(a));
    sent.push(a.id);
  }
  if (sent.length) await engineSend("/api/plans/alerts/ntfy", { ids: sent }, "PUT");
  return { raised, sent: sent.length, pending: 0, alerts, reason: sent.length ? `Sent ${sent.length}` : "Nothing new" };
}

export function dashboardViews(data: PlanningData, date: string) {
  return data.plans
    .filter(p => ["active", "shooting", "scheduled"].includes(p.derivedStatus))
    .map(p => viewPlan(data, p, date))
    .filter((v): v is PlanView => v != null);
}

/** When a plan sets its own altitude and session limits, use its window for urgency too. */
export function dashboardProjects(data: PlanningData, result: PlanResult, views = dashboardViews(data, result.date)) {
  const minimum = data.context.settings.schedule?.minBlockHours ?? SCHEDULE_DEFAULTS.minBlockHours;
  return result.yours.map(p => {
    const row = projectRow(p, minimum);
    const view = views.find(v => v.site.id === result.site.id && v.plan.derivedStatus !== "scheduled"
      && (v.plan.linkedRevision ?? "plan:" + v.plan.id) === p.key);
    if (view) {
      row.season = view.nights.map(n => n.hours);
      row.closes = view.summary.closesOn ? Math.round((Date.parse(view.summary.closesOn) - Date.parse(result.date)) / 86400000) : null;
    }
    return row;
  });
}
