/** The night page's schedule state, kept in the URL. */
export type ScheduleQuery = { site: string; main: string | null; exclude: string[]; minBlock: number | null; ideas: boolean | null };

export function scheduleHref(date: string, q: ScheduleQuery, patch: Partial<ScheduleQuery> = {}): string {
  const s = { ...q, ...patch };
  const p = new URLSearchParams({ site: s.site });
  if (s.main) p.set("main", s.main);
  if (s.exclude.length) p.set("exclude", s.exclude.join(","));
  if (s.minBlock != null) p.set("minBlock", String(s.minBlock));
  if (s.ideas != null) p.set("ideas", s.ideas ? "1" : "0");
  return `/planning/night/${date}?${p.toString()}`;
}

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[v.length - 1] : v);

/** Reads the schedule state from the night page's search params. */
export function parseScheduleQuery(site: string, sp: Record<string, string | string[] | undefined>): ScheduleQuery {
  const minBlock = Number(one(sp.minBlock));
  const ideas = one(sp.ideas);
  return {
    site,
    main: one(sp.main) || null,
    exclude: (one(sp.exclude) ?? "").split(",").filter(Boolean),
    minBlock: Number.isFinite(minBlock) && minBlock >= 0.5 && minBlock <= 8 ? minBlock : null,
    ideas: ideas === "1" ? true : ideas === "0" ? false : null,
  };
}
