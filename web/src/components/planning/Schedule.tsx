import Link from "next/link";

import { Badge, FilterChip, Tip } from "@/components/ui";
import { hm } from "@/lib/format";
import { targetHref } from "@/lib/planning/planDoc";
import { FILTER_NAMES } from "@/lib/planning/rig";
import type { NightSchedule, ScheduleBlock, ScheduleSummary } from "@/lib/planning/schedule";
import { localTime } from "./bits";
import { ScheduleChart, type ChartTarget } from "./ScheduleChart";
import { scheduleHref, type ScheduleQuery } from "./scheduleHref";
import styles from "./schedule.module.css";

const range = (a: number, b: number) => `${localTime(a)}–${localTime(b)}`;

function FieldInfo({ field }: { field: NonNullable<ScheduleBlock["field"]> }) {
  const { fields, fov } = field;
  const rotations = [...new Set(fields.map(({ rotation }) => rotation == null ? "0° assumed" : `${+rotation.toFixed(2)}°`))];
  return (
    <div className={styles.why}>
      Field {fov.width.toFixed(2)}° × {fov.height.toFixed(2)}° · PA {rotations.join(", ")}
      {fields.length > 1 ? ` · worst of ${fields.length} panels` : ""}
    </div>
  );
}

function KindBadge({ kind }: { kind: ScheduleBlock["kind"] }) {
  if (kind === "plan") return <Badge tone="muted">Plan</Badge>;
  if (kind === "idea") return <Badge tone="accent">New idea</Badge>;
  return null;
}

/** "Flats (3 filters): H O S". */
export function Flats({ letters }: { letters: string[] }) {
  if (!letters.length) return null;
  return (
    <span className={styles.flats}>
      Flats ({letters.length} {letters.length === 1 ? "filter" : "filters"}):
      {letters.map((l) => (
        <FilterChip key={l} filter={l} />
      ))}
    </span>
  );
}

export function ScheduleSection({
  schedule: s,
  date,
  query,
  targets,
  cloudy,
  titles,
}: {
  schedule: NightSchedule;
  date: string;
  query: ScheduleQuery;
  targets: ChartTarget[];
  cloudy: { start: number; end: number }[];
  /** Titles for skipped keys. */
  titles: Record<string, string>;
}) {
  const gaps = s.gaps.filter((g) => g.hours >= 0.25);
  const items = [...s.blocks.map((b) => ({ t: b.start, block: b, gap: null })), ...gaps.map((g) => ({ t: g.start, block: null, gap: g }))].sort((a, b) => a.t - b.t);
  const siteQ = `?site=${query.site}&date=${date}`;
  return (
    <>
      {s.note ? <p className="muted">{s.note}</p> : null}
      {s.blocks.length ? (
        <ScheduleChart targets={targets} limit={s.blocks[0].field?.limit ?? 0} blocks={s.blocks.map((b) => ({ key: b.key, title: b.title, start: b.start, end: b.end, segments: b.segments }))} cloudy={cloudy} gaps={gaps} />
      ) : (
        <p className="muted">None of your targets or plans is up long enough in the dark this night, or every goal is met.</p>
      )}
      <ol className={styles.list}>
        {items.map(({ block: b, gap: g }) =>
          b ? (
            <li key={`${b.key}-${b.start}`} className={styles.block}>
              <div className={styles.when}>
                {range(b.start, b.end)}
                <span className={styles.whenHours}>{hm(b.hours)}</span>
              </div>
              <div>
                <div className={styles.head}>
                  <Link href={targetHref(b.key, siteQ)} className={styles.title}>
                    {b.title}
                  </Link>
                  {b.subtitle && b.subtitle !== b.title ? <span className="muted">{b.subtitle}</span> : null}
                  <KindBadge kind={b.kind} />
                  {b.main ? <Badge tone="accent">Locked</Badge> : null}
                </div>
                <div className={styles.segments}>
                  {b.segments.map((x) => (
                    <span key={x.start}>
                      <FilterChip filter={x.letter} /> {FILTER_NAMES[x.letter]}{" "}
                      <span className={styles.segTime}>{b.segments.length > 1 ? range(x.start, x.end) : hm(x.hours)}</span>
                      {x.subSeconds ? <span className={styles.segTime}>
                        {x.lastStart != null ? ` · Start last ${x.subSeconds}s sub by ${localTime(x.lastStart)}` : ` · No full ${x.subSeconds}s sub fits`}
                      </span> : null}
                    </span>
                  ))}
                </div>
                <div className={styles.why}>
                  {b.field?.stop ? `Predicted at ${localTime(b.field.stop.time)} · ` : "Ends · "}{b.endReason}
                  {b.field?.stop?.pct != null ? ` · ${b.field.stop.pct.toFixed(1)}% obstructed` : ""}.
                </div>
                {b.field ? <FieldInfo field={b.field} /> : null}
                {b.degraded?.length ? (
                  <div className={styles.why}>
                    <Tip tip="A degraded zone (Settings › Sites): the time is still shot, but through it the frames get less light and may show a streak.">
                      <span>Field overlaps {b.degraded.map((d) => `${d.label || "a degraded zone"} ${range(d.start, d.end)}`).join(", ")} (degraded).</span>
                    </Tip>
                  </div>
                ) : null}
                <div className={styles.alts}>
                  {b.alternatives.length ? (
                    <>
                      Also up then:{" "}
                      {b.alternatives.map((a, i) => (
                        <span key={a.key}>
                          {i ? ", " : ""}
                          <Tip
                            tip={`Up ${Math.round(a.coverage * 100)} % of this block; ${a.sharesFilters ? "shares tonight's filters" : "needs other filters (more flats)"}. Click to lock it on all of its usable time.`}
                          >
                            <Link href={scheduleHref(date, query, { main: a.key })}>
                              {a.title}
                              {a.kind === "idea" ? " (idea)" : ""}
                            </Link>
                          </Tip>
                        </span>
                      ))}
                      {" · "}
                    </>
                  ) : null}
                  {b.main ? (
                    <Link href={scheduleHref(date, query, { main: null })}>Unlock</Link>
                  ) : (
                    <>
                      <Link href={scheduleHref(date, query, { main: b.key })}>Lock</Link>
                      {" · "}
                      <Link href={scheduleHref(date, query, { exclude: [...query.exclude, b.key] })}>Skip tonight</Link>
                    </>
                  )}
                </div>
              </div>
            </li>
          ) : g ? (
            <li key={`gap-${g.start}`} className={styles.gap}>
              <span className={styles.when}>{range(g.start, g.end)}</span>
              <span>
                Unused ({hm(g.hours)}): {g.reason}.
              </span>
            </li>
          ) : null,
        )}
      </ol>
      <div className={styles.foot}>
        <span>
          Imaging {hm(s.coveredHours)} of {hm(s.darkHours)} dark
          {s.blocks.length ? ` · ${new Set(s.blocks.map((b) => b.key)).size} ${new Set(s.blocks.map((b) => b.key)).size === 1 ? "target" : "targets"}` : ""}
        </span>
        <Flats letters={s.flats} />
      </div>
      {query.exclude.length ? (
        <div className={styles.excluded}>
          Skipped tonight:{" "}
          {query.exclude.map((k, i) => (
            <span key={k}>
              {i ? ", " : ""}
              {titles[k] ?? k} (<Link href={scheduleHref(date, query, { exclude: query.exclude.filter((x) => x !== k) })}>put back</Link>)
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** One line per block, for the overview cards. */
export function ScheduleLine({ s, siteId, date }: { s: ScheduleSummary; siteId: string; date: string }) {
  if (!s.blocks.length) return null;
  return (
    <div className={styles.line}>
      {s.blocks.map((b) => (
        <div key={`${b.key}-${b.start}`} className={styles.lineItem}>
          <span className={styles.lineTime}>{range(b.start, b.end)}</span>
          <span className={styles.chips}>
            {b.letters.map((l) => (
              <FilterChip key={l} filter={l} />
            ))}
          </span>
          <Link href={targetHref(b.key, `?site=${siteId}&date=${date}`)}>
            {b.title}
            {b.kind === "idea" ? " (new idea)" : ""}
          </Link>
        </div>
      ))}
      <span className="muted" style={{ fontSize: 12.5 }}>
        Imaging {hm(s.coveredHours)} of {hm(s.darkHours)} dark · {s.flats.length} flat {s.flats.length === 1 ? "set" : "sets"} ({s.flats.join(", ")})
      </span>
    </div>
  );
}

/** "2 targets · 7h30 · 3 flats", for the 7-night tiles. */
export function scheduleTileText(s: ScheduleSummary | undefined): string | null {
  if (!s?.blocks.length) return null;
  const n = new Set(s.blocks.map((b) => b.key)).size;
  return `${n} ${n === 1 ? "target" : "targets"} · ${hm(s.coveredHours)} · ${s.flats.length} ${s.flats.length === 1 ? "flat" : "flats"}`;
}
