"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Info, Layers, RotateCw, Trash2 } from "lucide-react";

import { filterColor, filterLabel, hours, relativeTime, shortDate } from "@/lib/format";
import { channelsOf, megabytes, phaseLabel, type StackAnalysis, type StackNight, type StackStatus } from "@/lib/stack";
import { LineChart, type LineSeries } from "./leaks/LineChart";
import { StackViewer } from "./StackViewer";
import { FilterChip, StatusIcon, Tip } from "./ui";
import s from "./StackPreview.module.css";

/** A 404 from a route the engine does not have yet (FastAPI's own "Not Found"), not from a missing target. */
async function stale(res: Response): Promise<boolean> {
  const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
  return body?.detail === "Not Found";
}

/** The colour view a stack opens on, when its filters allow it. */
const PREFERRED = ["SHO", "LRGB", "HOO", "RGB"];

const busy = (st: StackStatus | null) => Boolean(st?.job && (st.job.status === "queued" || st.job.status === "running"));

/** Library › target: a quick stack of the kept lights, night by night, built on demand by the engine. */
export function StackPreview({ revId, panels }: { revId: string; panels: string[] }) {
  const [panel, setPanel] = useState<string | null>(panels[0] ?? null);
  const [status, setStatus] = useState<StackStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<StackAnalysis | null>(null);
  const [view, setView] = useState<string | null>(null);
  const [upto, setUpto] = useState<string | null>(null);
  const [without, setWithout] = useState<string | null>(null);
  const [gradient, setGradient] = useState(true);
  // What the last image to finish did, and which one it was: an image is loading until its own URL is here. (Kept by
  // URL rather than reset on each new one, since a cached image can finish before an effect would have reset it.)
  const [imgDone, setImgDone] = useState<{ src: string; state: "ok" | "error" } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [sending, setSending] = useState(false);
  const base = `/engine/api/stacks/${encodeURIComponent(revId)}`;
  const q = panel ? `panel=${encodeURIComponent(panel)}` : "";

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${base}?${q}`, { cache: "no-store" });
      if (res.status === 404 && (await stale(res))) throw new Error("The engine running now predates the stack preview: restart it (start.ps1) to use it.");
      if (!res.ok) throw new Error(`engine error ${res.status}`);
      setStatus((await res.json()) as StackStatus);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [base, q]);

  useEffect(() => {
    setStatus(null);
    setAnalysis(null);
    void load();
  }, [load]);
  useEffect(() => {
    if (!busy(status)) return;
    const t = setTimeout(load, 1500);
    return () => clearTimeout(t);
  }, [status, load]);

  const built = status?.built ?? null;
  const stamp = built?.stamp ?? null;
  useEffect(() => {
    if (!stamp) return;
    let stop = false;
    fetch(`${base}/analysis?${q}`, { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<StackAnalysis>) : null))
      .then((a) => !stop && setAnalysis(a))
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, [base, q, stamp]);

  // A colour view first when there is one: that is the picture; the filters are its parts.
  const views = useMemo(() => built?.views ?? [], [built]);
  useEffect(() => {
    if (!views.length) return;
    if (!view || !views.includes(view)) setView(PREFERRED.find((v) => views.includes(v)) ?? views[0]);
  }, [views, view]);
  // The slider walks the nights of what is shown: a filter's own, or those of a palette's channels together.
  const dates = useMemo(() => {
    const channels = view ? channelsOf(view) : [];
    const out = new Set<string>();
    for (const f of built?.filters ?? []) {
      if (!channels.includes(f.filter)) continue;
      for (const n of f.nights) if (n.date && n.used) out.add(n.date);
    }
    return [...out].sort();
  }, [built, view]);
  // The stack's other nights, which have none of this view's filters: said under the slider, with what they do have.
  const elsewhere = useMemo(() => {
    const out = new Map<string, Set<string>>();
    for (const f of built?.filters ?? []) {
      for (const n of f.nights) {
        if (!n.date || !n.used || dates.includes(n.date)) continue;
        out.set(n.date, (out.get(n.date) ?? new Set()).add(f.filter));
      }
    }
    return [...out.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [built, dates]);
  // Kept as a date, so another view stays on the same night (or the last of its own before it).
  const step = upto == null ? dates.length - 1 : Math.max(0, dates.filter((d) => d <= upto).length - 1);
  const uptoDate = upto != null && step < dates.length - 1 ? dates[step] : null;

  async function build(rebuild: boolean) {
    setSending(true);
    try {
      const res = await fetch(`${base}/build`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ panel, rebuild }),
      });
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { detail?: string } | null)?.detail ?? res.statusText);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  }

  async function discard() {
    setSending(true);
    try {
      const res = await fetch(`${base}?${q}`, { method: "DELETE" });
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { detail?: string } | null)?.detail ?? res.statusText);
      setConfirm(false);
      setAnalysis(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  }

  const src = useMemo(() => {
    if (!view || !stamp) return null;
    const p = new URLSearchParams({ view, v: stamp });
    if (panel) p.set("panel", panel);
    if (uptoDate) p.set("upto", uptoDate);
    if (without) p.set("without", without);
    if (!gradient) p.set("gradient", "false");
    return `${base}/image.jpg?${p}`;
  }, [base, view, stamp, panel, uptoDate, without, gradient]);
  const imgState = imgDone?.src === src ? imgDone.state : "loading";

  const channels = view ? channelsOf(view) : [];
  const shown = (built?.filters ?? []).filter((f) => channels.includes(f.filter));
  const job = status?.job;
  const outdated = built?.outdated;
  const changes = outdated ? new Set([...outdated.new, ...outdated.changed, ...outdated.gone]).size : 0;

  const how = (
    <span className={s.howTip}>
      A quick look, not WBPP: the bias pedestal off, each night&apos;s flat, registration on the stars (bilinear), no darks. Every light is
      normalised to its filter&apos;s reference image — its signal scaled by its stars, and only the <em>difference</em> of gradient to the
      reference fitted and removed, so a nebula filling the field is never mistaken for light pollution — then outliers (satellites, planes,
      hot pixels) are rejected and it is weighted by its noise. The reference is built from {shown[0]?.refFrames ?? built?.filters[0]?.refFrames ?? 12}{" "}
      lights spread over the nights, on the calmest of them; the stack&apos;s own gradient, that frame&apos;s, is taken off for display only (a
      smooth surface fitted to its darkest 40 %).
      {built ? ` Reference frame: ${built.reference.rel.split("/").pop()} (${built.reference.stars} stars).` : ""}
    </span>
  );

  return (
    <div>
      <div className={s.head}>
        <h2 className="section-title">
          <Tip tip={how} wide>
            Stack preview
            <Info size={14} strokeWidth={1.8} className={s.infoIcon} aria-hidden="true" />
          </Tip>
        </h2>
        <span className="eyebrow">the target as it stands · night by night</span>
      </div>
      {panels.length ? (
        <div className={s.bar} role="group" aria-label="Mosaic panel">
          <span className="eyebrow">Panel</span>
          <span className={s.group}>
            {panels.map((p) => (
              <button key={p} type="button" className={p === panel ? `${s.chip} ${s.chipActive}` : s.chip} aria-pressed={p === panel} onClick={() => setPanel(p)}>
                Panel {p}
              </button>
            ))}
          </span>
        </div>
      ) : null}

      {error ? (
        <p>
          <StatusIcon level="bad" /> {error}
        </p>
      ) : null}
      {!status ? <p className="muted">Asking the engine…</p> : null}

      {job && busy(status) ? (
        <div className={s.banner}>
          <span className={s.progress}>
            <span className={s.progressBar}>
              <span style={{ width: `${job.total ? (100 * job.done) / job.total : 4}%` }} />
            </span>
            {phaseLabel(job)}
          </span>
          <span className="muted">Every kept light is read once; the stack fills in night by night.</span>
        </div>
      ) : null}
      {job?.status === "failed" ? (
        <p>
          <StatusIcon level="bad" /> The last build failed: {job.error}
        </p>
      ) : null}

      {status && !built && !busy(status) ? (
        <div className={s.banner}>
          <span>
            {status.planned.lights ? (
              <>
                <strong>{status.planned.lights}</strong> kept lights over <strong>{status.planned.nights}</strong> night
                {status.planned.nights > 1 ? "s" : ""} ({hours(status.planned.seconds)}) can be stacked: each read once, calibrated with
                its night&apos;s flats, registered on the stars and normalised for light pollution. It takes a few minutes and is kept in
                the dashboard&apos;s var folder (about 8 MB per night and filter).
              </>
            ) : (
              "No kept lights to stack: nights left out of the target and lights Diagnostics rejected do not count."
            )}
          </span>
          {status.planned.lights ? (
            <span className={s.actions}>
              <button type="button" className="button button-primary" disabled={sending} onClick={() => build(false)}>
                <Layers size={13} strokeWidth={1.8} /> Build the stack preview
              </button>
            </span>
          ) : null}
        </div>
      ) : null}

      {built && stamp ? (
        <>
          {changes && !busy(status) ? (
            <div className={s.banner}>
              <StatusIcon level="info" />
              <span>
                {outdated?.new.length ? `${outdated.new.length} new night${outdated.new.length > 1 ? "s" : ""}` : ""}
                {outdated?.new.length && (outdated.changed.length || outdated.gone.length) ? " · " : ""}
                {outdated?.changed.length ? `${outdated.changed.length} changed (lights kept or rejected, flats)` : ""}
                {outdated?.changed.length && outdated.gone.length ? " · " : ""}
                {outdated?.gone.length ? `${outdated.gone.length} left out` : ""} since this stack.
              </span>
              <span className={s.actions}>
                <button type="button" className="button" disabled={sending} onClick={() => build(false)}>
                  <RotateCw size={13} strokeWidth={1.8} /> Update
                </button>
              </span>
            </div>
          ) : null}

          <div className={s.bar}>
            <span className={s.group} role="group" aria-label="View">
              {views.map((v) => (
                <button
                  key={v}
                  type="button"
                  className={v === view ? `${s.chip} ${s.chipActive}` : s.chip}
                  aria-pressed={v === view}
                  onClick={() => setView(v)}
                >
                  {channelsOf(v).length > 1 || v === "LRGB" ? <span className={s.palette}>{v}</span> : <FilterChip filter={v} long />}
                </button>
              ))}
            </span>
            <label className={s.switch} title="The stack's own gradient (its reference frame's), fitted to its darkest areas and taken off for display">
              <input type="checkbox" checked={gradient} onChange={(e) => setGradient(e.target.checked)} />
              Gradient removed
            </label>
            {without ? (
              <span className={s.chip}>
                Without {shortDate((built.dates ?? []).find((d) => without.endsWith(d)) ?? without)}
                <button type="button" className={s.link} onClick={() => setWithout(null)}>
                  show all
                </button>
              </span>
            ) : null}
          </div>

          {/* The image, and beside it what is used while looking at it: the slider, the nights, the noise. */}
          <div className={s.workspace}>
            <div className={s.stage}>
              {src ? (
                <StackViewer
                  src={src}
                  alt={`Stack preview, ${view}`}
                  dimmed={imgState === "loading"}
                  note={imgState === "error" ? "Nothing to show for this view up to that night." : null}
                  onState={(state, loaded) => setImgDone({ src: loaded, state })}
                />
              ) : null}
              <div className={s.caption}>
                <span>
                  {shown.map((f) => {
                    const secs = f.nights.filter((n) => (!uptoDate || (n.date ?? "") <= uptoDate) && n.folder !== without).reduce((a, n) => a + n.seconds, 0);
                    return `${filterLabel(f.filter)} ${hours(secs)}`;
                  }).join(" · ")}
                  {gradient && view && analysis?.filters[channels[0]]
                    ? ` · gradient removed: ${channels.map((c) => analysis.filters[c]?.gradient).filter((g) => g != null).map((g) => `${g?.toFixed(0)} %`).join(" / ")} of the sky`
                    : !gradient
                      ? " · as stacked (the reference frame's own gradient)"
                      : ""}
                  {view === "SHO" ? " · green removed (SCNR)" : ""}
                  {analysis?.filters[channels[0]] ? ` · crop keeps ${Math.round(100 * analysis.filters[channels[0]].crop.kept)} % of the field` : ""}
                </span>
                <span>
                  Built {built.at ? relativeTime(new Date(built.at * 1000).toISOString()) : ""} · {built.shape[1]}×{built.shape[0]} px (binned {built.bin}×{built.bin}) ·{" "}
                  {megabytes(built.bytes)}
                  <span className={s.actions} style={{ marginLeft: 12 }}>
                    {confirm ? (
                      <>
                        Discard {megabytes(built.bytes)}?
                        <button type="button" className={`${s.link} ${s.danger}`} disabled={sending} onClick={discard}>
                          Yes, discard
                        </button>
                        <button type="button" className={s.link} onClick={() => setConfirm(false)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button type="button" className={s.link} disabled={sending || busy(status)} onClick={() => build(true)} title="A new reference frame and reference images, every night stacked again">
                          Rebuild
                        </button>
                        <button type="button" className={s.link} disabled={sending || busy(status)} onClick={() => setConfirm(true)}>
                          <Trash2 size={11} strokeWidth={1.8} /> Discard
                        </button>
                      </>
                    )}
                  </span>
                </span>
              </div>

            </div>
            <aside className={s.side}>
              {dates.length > 1 ? (
                <div className={s.slider}>
                  <div className={s.sliderHead}>
                    <span className="eyebrow">Nights</span>
                    <span className="num">
                      {uptoDate ? `up to ${shortDate(uptoDate)} · ${step + 1} of ${dates.length}` : `all ${dates.length} nights`}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={dates.length - 1}
                    value={step}
                    onChange={(e) => {
                      const i = Number(e.target.value);
                      setUpto(i >= dates.length - 1 ? null : dates[i]);
                    }}
                    aria-label="Stack the nights up to"
                  />
                </div>
              ) : dates.length === 1 ? (
                <div className={s.slider}>
                  <div className={s.sliderHead}>
                    <span className="eyebrow">Nights</span>
                    <span className="num">1 night · {shortDate(dates[0])}</span>
                  </div>
                </div>
              ) : null}
              {elsewhere.length ? (
                <div className={s.elsewhere}>
                  <Tip
                    tip={`${elsewhere.length} more night${elsewhere.length > 1 ? "s" : ""} in this stack without ${channels.map(filterLabel).join(", ")}: ${elsewhere
                      .map(([d, fs]) => `${shortDate(d)} (${[...fs].map(filterLabel).join(" ")})`)
                      .join(", ")}. Their filters' views show them.`}
                  >
                    +{elsewhere.length} night{elsewhere.length > 1 ? "s" : ""} in other views
                    <Info size={12} strokeWidth={1.8} className={s.infoIcon} aria-hidden="true" />
                  </Tip>
                </div>
              ) : null}

              <NightList
                filters={shown}
                analysis={analysis}
                upto={uptoDate}
                last={dates[dates.length - 1] ?? null}
                onUpto={setUpto}
                without={without}
                onWithout={setWithout}
              />
              <NoiseChart filters={shown.map((f) => f.filter)} analysis={analysis} upto={uptoDate} without={without} />
            </aside>
          </div>
          <NightsTable filters={shown} analysis={analysis} without={without} onWithout={setWithout} />
          {built.noPedestal ? (
            <p className={s.note}>
              <StatusIcon level="warn" size={12} /> {built.noPedestal} lights had no raw bias at their settings in the calibration library: their
              pedestal was taken as 0, which leaves a faint vignetting pattern the gradient removal mostly hides.
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function verdictIcon(v: "helps" | "little" | "hurts" | null) {
  if (v === "helps") return <StatusIcon level="ok" size={12} label="Lowers the stack's noise as its weight says it should" />;
  if (v === "hurts") return <StatusIcon level="warn" size={12} label="The stack's noise is higher with this night than without it" />;
  return <StatusIcon level="info" size={12} label="Lowers the noise less than its weight says" />;
}

/** "without" / "with it": the stack without one night, or back with every night. */
function WithoutToggle({ folder, without, onWithout }: { folder: string; without: string | null; onWithout: (folder: string | null) => void }) {
  const off = without === folder;
  return (
    <button
      type="button"
      className={off ? `${s.link} ${s.linkActive}` : s.link}
      aria-pressed={off}
      onClick={() => onWithout(off ? null : folder)}
      title={off ? "Put this night back in the stack" : "Show the stack without this night"}
    >
      {off ? "with it" : "without"}
    </button>
  );
}

/** The nights beside the image: click a date to stack up to it, leave one out, and see what each does to the noise. */
function NightList({
  filters,
  analysis,
  upto,
  last,
  onUpto,
  without,
  onWithout,
}: {
  filters: { filter: string; nights: StackNight[] }[];
  analysis: StackAnalysis | null;
  upto: string | null;
  last: string | null;
  onUpto: (date: string | null) => void;
  without: string | null;
  onWithout: (folder: string | null) => void;
}) {
  const nights = new Map<string, { folder: string; date: string; seconds: number; filters: { f: string; c: StackAnalysis["filters"][string]["contributions"][number] | undefined }[] }>();
  for (const f of filters) {
    for (const n of f.nights) {
      if (!n.date || !n.used) continue;
      const row = nights.get(n.folder) ?? { folder: n.folder, date: n.date, seconds: 0, filters: [] };
      row.seconds += n.seconds;
      row.filters.push({ f: f.filter, c: analysis?.filters[f.filter]?.contributions.find((x) => x.folder === n.folder) });
      nights.set(n.folder, row);
    }
  }
  const rows = [...nights.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (rows.length < 2) return null;
  return (
    <div>
      <h3 className="eyebrow">The nights</h3>
      <ul className={s.nightList}>
        {rows.map((r) => {
          const inStack = (!upto || r.date <= upto) && without !== r.folder;
          return (
            <li key={r.folder} className={inStack ? undefined : s.nightOut}>
              <button
                type="button"
                className={s.nightDate}
                onClick={() => onUpto(r.date === last ? null : r.date)}
                title="Stack the nights up to this one"
                aria-current={(upto ?? last) === r.date ? "true" : undefined}
              >
                {shortDate(r.date)}
              </button>
              <span className="num">{hours(r.seconds)}</span>
              <span className={s.nightNoise}>
                {r.filters.map(({ f, c }) =>
                  c && c.measured != null ? (
                    <Tip
                      key={f}
                      tip={`${filterLabel(f)}: noise ${c.measured > 0 ? "−" : "+"}${Math.abs(100 * c.measured).toFixed(1)} % with this night (its weight promised −${(100 * (c.expected ?? 0)).toFixed(1)} %)`}
                    >
                      <span className={s.nightVerdict}>
                        <FilterChip filter={f} />
                        {verdictIcon(c.verdict)}
                      </span>
                    </Tip>
                  ) : null,
                )}
              </span>
              <WithoutToggle folder={r.folder} without={without} onWithout={onWithout} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Each night and filter: what went in, how its sky compared with the reference, and what it does to the noise. */
function NightsTable({
  filters,
  analysis,
  without,
  onWithout,
}: {
  filters: { filter: string; nights: StackNight[] }[];
  analysis: StackAnalysis | null;
  without: string | null;
  onWithout: (folder: string | null) => void;
}) {
  const rows = filters
    .flatMap((f) => f.nights.map((n) => ({ f: f.filter, n })))
    .sort((a, b) => (a.n.date ?? "").localeCompare(b.n.date ?? "") || a.f.localeCompare(b.f));
  if (!rows.length) return null;
  return (
    <div className={s.tableWrap}>
      <h3 className="eyebrow">Each night and filter</h3>
      <table className={`table ${s.table}`}>
        <thead>
          <tr>
            <th aria-label="Show the stack with or without the night" />
            <th>Night</th>
            <th>Filter</th>
            <th className="num">Lights</th>
            <th className="num">Time</th>
            <th className="num">
              <Tip tip="Median brightness of the stars against the filter's reference image: haze, airmass, a moonlit sky's noise do not change it, clouds and dew do.">
                Signal
              </Tip>
            </th>
            <th className="num">
              <Tip tip="How different each light's light pollution was from the reference's (median, peak to peak, in % of the sky): what normalisation took off.">
                LP change
              </Tip>
            </th>
            <th className="num">Rejected</th>
            <th>Flat</th>
            <th>
              <Tip tip="The stack's background noise with this night against without it, next to what its weight promises. A night that lowers it less than half as much is marked; one that raises it, more so.">
                Noise
              </Tip>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ f, n }) => {
            const c = analysis?.filters[f]?.contributions.find((x) => x.folder === n.folder);
            return (
              <tr key={`${n.folder}-${f}`} className={without === n.folder ? s.rowWithout : undefined}>
                <td>
                  <WithoutToggle folder={n.folder} without={without} onWithout={onWithout} />
                </td>
                <td>{shortDate(n.date)}</td>
                <td>
                  <FilterChip filter={f} />
                </td>
                <td className="num">
                  {n.used}
                  {n.failedCount ? (
                    <Tip tip={n.failed.map((x) => `${x.file}: ${x.error}`).join("\n")}>
                      <span className="muted"> · {n.failedCount} left out</span>
                    </Tip>
                  ) : null}
                </td>
                <td className="num">{hours(n.seconds)}</td>
                <td className="num">{n.scale != null ? `×${n.scale.toFixed(2)}` : "—"}</td>
                <td className="num">{n.gradient != null ? `${n.gradient.toFixed(0)} %` : "—"}</td>
                <td className="num">{n.rejected != null ? `${(100 * n.rejected).toFixed(1)} %` : "—"}</td>
                <td>{n.flat ? (n.flatFrom ? <span title={`No flats that night in this filter: ${n.flatFrom}'s`}>borrowed</span> : "✓") : <span className="muted">none</span>}</td>
                <td>
                  {c && c.measured != null ? (
                    <>
                      {verdictIcon(c.verdict)} <span className="num">{c.measured > 0 ? "−" : "+"}{Math.abs(100 * c.measured).toFixed(1)} %</span>
                      {c.expected != null ? <span className="muted"> (−{(100 * c.expected).toFixed(1)} %)</span> : null}
                    </>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Background noise as the nights add up, against √t from the first night: where it flattens, more hours stop paying. */
function NoiseChart({
  filters,
  analysis,
  upto,
  without,
}: {
  filters: string[];
  analysis: StackAnalysis | null;
  /** The slider's night (null: every night): ringed on each curve. */
  upto: string | null;
  without: string | null;
}) {
  const series: LineSeries[] = [];
  const marks: { key: string; index: number }[] = [];
  for (const f of filters) {
    const curve = analysis?.filters[f]?.curve.filter((c) => c.relative != null) ?? [];
    if (curve.length < 2) continue;
    // Where the slider stands on this filter's curve: its last night up to the slider's (each filter has its own hours).
    const at = upto == null ? curve.length - 1 : curve.reduce((last, c, i) => ((c.date ?? "") <= upto ? i : last), -1);
    if (at >= 0) marks.push({ key: f, index: at });
    const h0 = curve[0].hours;
    series.push({ key: f, label: filterLabel(f), color: filterColor(f), x: curve.map((c) => c.hours), y: curve.map((c) => c.relative ?? NaN) });
    series.push({
      key: `${f}-sqrt`,
      label: `${filterLabel(f)} √t`,
      color: filterColor(f),
      dashed: true,
      x: curve.map((c) => c.hours),
      y: curve.map((c) => Math.sqrt(h0 / c.hours)),
    });
  }
  if (!series.length) return null;
  return (
    <div>
      <h3 className="eyebrow">
        <Tip
          tip={
            <span className={s.howTip}>
              Ringed: {upto ? `the stack up to ${shortDate(upto)}, where the slider is` : "every night, where the slider is"}
              {without ? " (the curve keeps every night: without one is not on it)" : ""}. Relative to the first night. The dashed line is
              √t: every hour as good as the first night&apos;s. Below it, later nights were better; flattening above it, more hours stop
              paying (gradients, walking noise, poor nights).
            </span>
          }
        >
          Noise as the nights add up
          <Info size={12} strokeWidth={1.8} className={s.infoIcon} aria-hidden="true" />
        </Tip>
      </h3>
      <LineChart
        series={series}
        xLabel={(x) => hours(x * 3600)}
        unit=""
        digits={2}
        height={170}
        ariaLabel="The stack's background noise against its hours, relative to the first night, with the √t line"
        marks={marks}
      />
    </div>
  );
}
