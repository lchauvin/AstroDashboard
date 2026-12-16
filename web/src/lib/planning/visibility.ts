/**
 * A target's visibility over the year for a plan: per night, its highest altitude
 * in astronomical darkness and the hours it spends above the plan's limit (and
 * above the site's horizon profile, not behind a blocked zone), with the moonless share; then the windows
 * of nights where it is "available" (at least `minHours` above the limit).
 *
 * Built on the planner's own night grids (night.ts), shared by every plan at a site.
 */

import { altAz, grids, isoDate, usableAt, type HorizonRule, type NightGrid } from "./night";
import type { Site } from "./types";

export type VisNight = {
  date: string;
  /** Highest altitude during astronomical darkness (−90 without darkness). */
  maxAlt: number;
  /** Hours in darkness above the limit and the horizon profile. */
  hours: number;
  /** Of those, hours with the moon down or less than a quarter lit. */
  moonlessHours: number;
  darkHours: number;
  moonIllum: number;
  /** Phase angle, 0 new … 180 full. */
  moonPhase: number;
};

export type VisWindow = {
  start: string;
  end: string;
  nights: number;
  hours: number;
  moonlessHours: number;
  /** Mean usable hours over the window's available nights. */
  avgHours: number;
  peakAlt: number;
};

/** Below this the moon's light no longer matters much, even when it is up. */
const MOONLESS_ILLUM = 0.25;
/** Gaps of up to this many unavailable nights inside a window do not split it. */
const BRIDGE_NIGHTS = 7;

function windowEnd(ok: boolean[], i: number) {
  let end = i;
  let j = i + 1;
  while (j < ok.length) {
    if (ok[j]) {
      end = j;
      j++;
      continue;
    }
    let k = j;
    while (k < ok.length && !ok[k] && k - end <= BRIDGE_NIGHTS) k++;
    if (k < ok.length && ok[k] && k - end <= BRIDGE_NIGHTS) {
      j = k;
      continue;
    }
    break;
  }
  return end;
}

/** Last available night of the current season, using the same gap rule as plan windows. */
export function seasonEnd(hours: number[], minimum: number) {
  const ok = hours.map(h => h >= Math.max(minimum, 1 / 60));
  if (!ok[0]) return null;
  const end = windowEnd(ok, 0);
  return end === ok.length - 1 ? null : end;
}
const STEP_MIN = 20;

/** The plan's altitude rule at a site: its limit replaces the site floor; the horizon profile and zones still apply. */
export const limitSite = (site: Site, limit: number | null | undefined): HorizonRule => ({ minAlt: limit ?? site.minAlt, horizon: site.horizon, obstructions: site.obstructions });

export function nightVisibility(g: NightGrid, rule: HorizonRule, ra: number, dec: number): VisNight {
  let maxAlt = -90;
  let n = 0;
  let moonless = 0;
  for (const s of g.samples) {
    const { alt, az } = altAz(s.lst, ra, dec, g.site.lat);
    if (alt > maxAlt) maxAlt = alt;
    if (usableAt(rule, alt, az)) {
      n++;
      if (!(s.moonAlt > 0) || g.moonIllum < MOONLESS_ILLUM) moonless++;
    }
  }
  const h = g.stepMinutes / 60;
  return { date: g.date, maxAlt, hours: n * h, moonlessHours: moonless * h, darkHours: g.darkHours, moonIllum: g.moonIllum, moonPhase: g.moonPhase };
}

/** One night per evening from `start`, for `days` evenings. */
export function yearVisibility(site: Site, limit: number | null | undefined, ra: number, dec: number, start: string, days = 365): VisNight[] {
  const rule = limitSite(site, limit);
  return grids(site, start, days, STEP_MIN, true).map((g) => nightVisibility(g, rule, ra, dec));
}

/** Runs of available nights, bridging short gaps (a few cloudy-moon nights do not end a season). */
export function windows(nights: VisNight[], minHours: number): VisWindow[] {
  const ok = nights.map((n) => n.hours >= Math.max(minHours, 1 / 60));
  const out: VisWindow[] = [];
  let i = 0;
  while (i < nights.length) {
    if (!ok[i]) {
      i++;
      continue;
    }
    const end = windowEnd(ok, i);
    const run = nights.slice(i, end + 1).filter((_, x) => ok[i + x]);
    const hours = run.reduce((a, n) => a + n.hours, 0);
    out.push({
      start: nights[i].date,
      end: nights[end].date,
      nights: run.length,
      hours,
      moonlessHours: run.reduce((a, n) => a + n.moonlessHours, 0),
      avgHours: run.length ? hours / run.length : 0,
      peakAlt: Math.max(...run.map((n) => n.maxAlt)),
    });
    i = end + 1;
  }
  return out;
}

const fmt = (iso: string, withYear = false) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString("en-CA", { month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}) });

export const dayAfter = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return isoDate(new Date(y, m - 1, d), 1);
};

export type VisibilitySummary = {
  /** One or two sentences: when it is up, when it sinks, when it is back. */
  text: string;
  /** The window that contains `from` (or the next one). */
  window: VisWindow | null;
  /** Available nights / hours from `from` to the end of that window. */
  remaining: { nights: number; hours: number; moonlessHours: number } | null;
  /** The window that contains `from`, if any, closes on this date (its last available night); null when it does not close within the period. */
  closesOn: string | null;
  /** `from` falls inside a window. */
  inWindow: boolean;
  /** Never reaches the limit for long enough in the period. */
  never: boolean;
};

/**
 * Plain-language visibility from `from` (today, or the plan's start date when later):
 * "Above 35° in darkness until Mar 3 (avg 5.2 h a night); sinks below after that; back Sep 28."
 */
export function summarize(nights: VisNight[], wins: VisWindow[], from: string, limit: number, minHours: number): VisibilitySummary {
  const lim = `${Math.round(limit)}°`;
  const enough = minHours > 0 ? ` for ${minHours >= 1 ? `${+minHours.toFixed(1)} h` : `${Math.round(minHours * 60)} min`}` : "";
  if (!wins.length) {
    const peak = Math.max(...nights.map((n) => n.maxAlt));
    return {
      text: `Never above ${lim}${enough} in darkness in the next year (highest: ${Math.round(peak)}°).`,
      window: null,
      remaining: null,
      closesOn: null,
      inWindow: false,
      never: true,
    };
  }
  const current = wins.find((w) => w.start <= from && from <= w.end) ?? null;
  const next = wins.find((w) => w.start > from) ?? null;
  const w = current ?? next;
  const tail = w ? nights.filter((n) => n.date >= from && n.date >= w.start && n.date <= w.end && n.hours >= minHours) : [];
  const remaining = w ? { nights: tail.length, hours: tail.reduce((a, n) => a + n.hours, 0), moonlessHours: tail.reduce((a, n) => a + n.moonlessHours, 0) } : null;
  const parts: string[] = [];
  if (current) {
    const since = current.start === nights[0]?.date ? "" : ` since ${fmt(current.start)}`;
    // A window running to the end of the period has no known end yet.
    const open = current.end === nights[nights.length - 1]?.date;
    const yr = current.end.slice(0, 4) !== from.slice(0, 4);
    parts.push(
      `Above ${lim}${enough} in darkness${since}, ${open ? `through ${fmt(current.end, true)} at least` : `until ${fmt(current.end, yr)}`} (avg ${current.avgHours.toFixed(1)} h a night, peaking at ${Math.round(current.peakAlt)}°).`,
    );
    if (!open) parts.push(`Sinks below ${lim} after ${fmt(current.end, yr)}.`);
    const after = wins.find((x) => x.start > current.end);
    if (after) parts.push(`Back from ${fmt(after.start, after.start.slice(0, 4) !== from.slice(0, 4))}.`);
  } else if (next) {
    parts.push(`Below ${lim} now. Above ${lim}${enough} in darkness from ${fmt(next.start)} to ${fmt(next.end, true)} (avg ${next.avgHours.toFixed(1)} h a night, peaking at ${Math.round(next.peakAlt)}°).`);
  }
  const closesOn = current && current.end !== nights[nights.length - 1]?.date ? current.end : null;
  return { text: parts.join(" "), window: w, remaining, closesOn, inWindow: !!current, never: false };
}

/** Indices of the nights closest to a new moon (phase angle wrapping through 0°). */
export function newMoons(nights: Pick<VisNight, "moonPhase">[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < nights.length; i++) if (nights[i - 1].moonPhase > 300 && nights[i].moonPhase < 60) out.push(nights[i].moonPhase < 360 - nights[i - 1].moonPhase ? i : i - 1);
  return out;
}

/** Month ticks: index of the first night of each month. */
export function monthTicks(nights: Pick<VisNight, "date">[]): { i: number; label: string; year: boolean }[] {
  const out: { i: number; label: string; year: boolean }[] = [];
  for (let i = 0; i < nights.length; i++) {
    if (nights[i].date.endsWith("-01")) {
      const d = new Date(`${nights[i].date}T12:00:00`);
      out.push({ i, label: d.toLocaleDateString("en-CA", { month: "short" }), year: d.getMonth() === 0 });
    }
  }
  return out;
}
