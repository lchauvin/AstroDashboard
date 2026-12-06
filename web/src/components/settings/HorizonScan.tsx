"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Brush, Eraser, Hand, Play, Redo2, RotateCcw, Spline, Square, Trash2, Undo2 } from "lucide-react";

import { enginePost } from "@/lib/live";
import { applyEdits, fineProfile, mergeIntoSite, type FineSample, type HorizonEdit, type ScanBin } from "@/lib/planning/horizonEdit";
import type { HorizonPoint } from "@/lib/planning/types";
import { HorizonPanorama, type Layers, type ScanFrame, type Tool } from "./HorizonPanorama";
import styles from "./horizonScan.module.css";

export type ScanLimits = { floor: number; noGo: { azFrom: number; azTo: number }[] };

type Job = {
  phase: string;
  message: string;
  scanId: string;
  siteId: string;
  error: string | null;
  framesDone: number;
  framesEstimate: number | null;
  pointing: { alt: number; az: number; footprint: [number, number][] | null } | null;
  notes: string[];
  started: number;
};
type Readiness = {
  ready: boolean;
  problems: string[];
  filters: { id: number; name: string }[];
  defaultFilter: number | null;
  selectedFilter: number | null;
  gain: number | null;
  simulated: boolean;
};
type Summary = { id: string; started: number; finished: number | null; status: string; partial: boolean; frames: number; resumable?: boolean };
type ScanMeta = {
  id: string;
  siteId: string;
  params: Params & { floor: number; noGo: ScanLimits["noGo"] };
  ppd: number | null;
  altRange: [number, number] | null;
  res?: number;
  profile: ScanBin[];
  edits: HorizonEdit[];
  orientation: { pa: number; flipped: boolean; pier: string | null; pointingError: [number, number] } | null;
  optics: { fov: [number, number]; focalMm: number; source: string } | null;
  status: string;
  partial: boolean;
  rev: number;
};
type Params = {
  azFrom: number;
  azTo: number;
  overlap: number;
  sparseStep: number | null;
  floor: number;
  ceiling: number;
  filterId: number | null;
  exposure: number | null;
  gain: number | null;
  ratio: number;
  cameraAngle: number | null;
};
type Estimate = { optics: { fov: [number, number]; focalMm: number; source: string } | null; estimate: { columns: number; frames: number; seconds: number; step: number } | null; message?: string };
type LearnedBin = { az: number; width: number; horizon: number | null };

const ACTIVE = ["starting", "scanning", "returning"];
const POLL_MS = 1000;

const fmtDuration = (s: number) => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

/**
 * Horizon scan (a click, never automatic): the telescope maps the site's obstructions through NINA, frame by
 * frame, while the panorama fills in. The result can be corrected by hand and goes into the site's horizon editor
 * as a draft (saved with the site).
 */
export function HorizonScan({
  siteId,
  siteName,
  current,
  learned,
  limits,
  onLimits,
  onUse,
}: {
  siteId: string;
  siteName: string;
  current: HorizonPoint[];
  learned: LearnedBin[];
  limits: ScanLimits;
  onLimits: (l: ScanLimits) => void;
  onUse: (points: HorizonPoint[]) => void;
}) {
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [scans, setScans] = useState<Summary[]>([]);
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [params, setParams] = useState<Params>({ azFrom: 0, azTo: 360, overlap: 0.2, sparseStep: null, floor: limits.floor, ceiling: 40, filterId: null, exposure: null, gain: null, ratio: 0.3, cameraAngle: null });
  const [partial, setPartial] = useState(false);
  const [sparse, setSparse] = useState(false);
  const [est, setEst] = useState<Estimate | null>(null);
  const [scanId, setScanId] = useState<string | null>(null);
  const [meta, setMeta] = useState<ScanMeta | null>(null);
  const [frames, setFrames] = useState<ScanFrame[]>([]);
  const [edits, setEdits] = useState<HorizonEdit[]>([]);
  const [redo, setRedo] = useState<HorizonEdit[][]>([]);
  const [history, setHistory] = useState<HorizonEdit[][]>([]);
  const [tool, setTool] = useState<Tool>("pan");
  const [layers, setLayers] = useState<Layers>({ tiles: true, mask: true, pointing: true, skipped: true, site: true, learned: false });
  const [openFrame, setOpenFrame] = useState<number | null>(null);
  const [setupOpen, setSetupOpen] = useState(true);
  const [tick, setTick] = useState(0);
  const framesRef = useRef<ScanFrame[]>([]);
  const revRef = useRef(-1);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editsFor = useRef<string | null>(null);

  const running = !!job && ACTIVE.includes(job.phase);
  const runningHere = running && job?.siteId === siteId;

  const loadStatus = useCallback(async () => {
    try {
      const r = await enginePost<{ job: Job | null; readiness: Readiness; scans: Summary[] }>(`/api/live/horizon-scan?siteId=${encodeURIComponent(siteId)}`, undefined, "GET");
      setReadiness(r.readiness);
      setScans(r.scans);
      setJob(r.job);
      setParams((p) => (p.filterId == null && r.readiness.defaultFilter != null ? { ...p, filterId: r.readiness.defaultFilter } : p));
      return r;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }, [siteId]);

  // First load: the running scan of this site, else its latest one.
  useEffect(() => {
    loadStatus().then((r) => {
      if (!r) return;
      if (r.job && ACTIVE.includes(r.job.phase) && r.job.siteId === siteId) setScanId(r.job.scanId);
      else if (r.scans.length) setScanId(r.scans[0].id);
      if ((r.job && ACTIVE.includes(r.job.phase)) || r.scans.length) setSetupOpen(false);
    });
  }, [loadStatus, siteId]);

  // Switching scans: start from nothing.
  useEffect(() => {
    framesRef.current = [];
    revRef.current = -1;
    setFrames([]);
    setMeta(null);
    setOpenFrame(null);
  }, [scanId]);

  // Poll the scan: new frames and, when it changed, its profile.
  useEffect(() => {
    if (!scanId) return;
    let stop = false;
    const t = setTimeout(async () => {
      try {
        const since = framesRef.current.length ? framesRef.current[framesRef.current.length - 1].n + 1 : 0;
        const r = await enginePost<{ job: Job | null; scanId?: string; frames?: ScanFrame[]; rev?: number; scan?: ScanMeta }>(
          `/api/live/horizon-scan/poll?scanId=${scanId}&since=${since}&rev=${revRef.current}`, undefined, "GET");
        if (stop) return;
        setError(null);
        setJob(r.job);
        if (r.frames?.length) {
          framesRef.current = [...framesRef.current, ...r.frames];
          setFrames(framesRef.current);
        }
        if (r.scan) {
          revRef.current = r.rev ?? r.scan.rev;
          setMeta(r.scan);
          if (editsFor.current !== r.scan.id) {
            editsFor.current = r.scan.id;
            setEdits(r.scan.edits ?? []);
            setHistory([]);
            setRedo([]);
          }
        }
        const more = (r.frames?.length ?? 0) >= 60;
        const live = r.job && ACTIVE.includes(r.job.phase) && r.job.scanId === scanId;
        if (more || live) setTick((n) => n + 1);
        else if (r.job && !ACTIVE.includes(r.job.phase)) loadStatus();
      } catch (e) {
        if (!stop) {
          setError(`${e instanceof Error ? e.message : "engine unreachable"} (retrying)`);
          setTimeout(() => setTick((n) => n + 1), 3000);
        }
      }
    }, framesRef.current.length ? POLL_MS : 0);
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [scanId, tick, loadStatus]);

  // Estimate as the settings change.
  useEffect(() => {
    const t = setTimeout(async () => {
      try {
        setEst(await enginePost<Estimate>("/api/live/horizon-scan/estimate", { siteId, params: body(params, partial, sparse, limits).params }));
      } catch {
        setEst(null);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [siteId, params, partial, sparse, limits]);

  // Edits: undo history, saved with the scan (debounced).
  const commit = (next: HorizonEdit[]) => {
    setHistory((h) => [...h.slice(-99), edits]);
    setRedo([]);
    setEdits(next);
    if (!meta) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    const id = meta.id;
    saveTimer.current = setTimeout(() => {
      enginePost(`/api/live/horizon-scan/${id}/edits`, { edits: next }, "PUT").catch((e) => setError(e instanceof Error ? e.message : String(e)));
    }, 600);
  };
  const undo = () => {
    if (!history.length) return;
    const prev = history[history.length - 1];
    setHistory((h) => h.slice(0, -1));
    setRedo((r) => [...r, edits]);
    setEdits(prev);
    if (meta) enginePost(`/api/live/horizon-scan/${meta.id}/edits`, { edits: prev }, "PUT").catch(() => undefined);
  };
  const redoOne = () => {
    if (!redo.length) return;
    const next = redo[redo.length - 1];
    setRedo((r) => r.slice(0, -1));
    setHistory((h) => [...h, edits]);
    setEdits(next);
    if (meta) enginePost(`/api/live/horizon-scan/${meta.id}/edits`, { edits: next }, "PUT").catch(() => undefined);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || (e.target as HTMLElement)?.tagName === "INPUT") return;
      if (e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey)) {
        e.preventDefault();
        redoOne();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // The profile: detected, then edited.
  const range = useMemo(() => {
    if (!meta) return null;
    const a0 = ((meta.params.azFrom % 360) + 360) % 360;
    const sp = (((meta.params.azTo - meta.params.azFrom) % 360) + 360) % 360 || 360;
    return { az0: a0, span: sp };
  }, [meta]);
  const detected = useMemo<FineSample[]>(() => (meta && range ? fineProfile(meta.profile, range.az0, range.span, meta.res ?? 0.5) : []), [meta, range]);
  const edited = useMemo(() => applyEdits(detected, edits, meta?.params.floor ?? 0), [detected, edits, meta]);
  const stats = useMemo(() => {
    const vals = edited.filter((s) => s.alt != null);
    return {
      measured: vals.length,
      skipped: edited.filter((s) => s.alt == null && ["cloud", "moon", "nogo"].includes(s.status)).length,
      low: vals.filter((s) => s.low).length,
      manual: vals.filter((s) => s.manual).length,
      total: edited.length,
    };
  }, [edited]);

  async function start() {
    setError(null);
    try {
      const r = await enginePost<{ job: Job }>("/api/live/horizon-scan", { siteId, ...body(params, partial, sparse, limits) });
      setJob(r.job);
      setScanId(r.job.scanId);
      setSetupOpen(false);
      setTool("pan");
      editsFor.current = null;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  // A failed, cancelled or interrupted scan goes on where it stopped, in the same record (same panorama).
  async function resume(id: string) {
    setError(null);
    try {
      const r = await enginePost<{ job: Job }>(`/api/live/horizon-scan/${id}/resume`);
      setJob(r.job);
      setSetupOpen(false);
      setTool("pan");
      setTick((n) => n + 1); // the poll had stopped with the scan: follow it again
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function cancel() {
    try {
      setJob((await enginePost<{ job: Job }>("/api/live/horizon-scan/cancel")).job);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function remove(id: string) {
    try {
      await enginePost(`/api/live/horizon-scan/${id}`, undefined, "DELETE");
      const r = await loadStatus();
      setScanId(r?.scans[0]?.id ?? null);
      if (!r?.scans.length) setSetupOpen(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const use = () => onUse(mergeIntoSite(current, edited.filter((s) => s.alt != null)));
  const frame = openFrame != null ? frames.find((f) => f.n === openFrame) : null;
  const selected = scans.find((s) => s.id === scanId);
  const p = (patch: Partial<Params>) => setParams((x) => ({ ...x, ...patch }));
  const num = (v: string) => (v === "" ? null : Number(v));

  return (
    <div className={styles.scan}>
      {error ? <p className={styles.error}>{error}</p> : null}

      {/* ------------------------------------------------ status line */}
      <div className={styles.statusRow}>
        {readiness && !readiness.ready && !running ? (
          <p className={styles.problem}>Can&apos;t scan now: {readiness.problems.join(", ")}.</p>
        ) : null}
        {running && job ? (
          <div className={styles.progress}>
            <div className={styles.progressText}>
              <strong>{job.siteId === siteId ? "Scanning" : "A scan of another site is running"}</strong> · {job.message}
              {job.framesEstimate ? ` · ${job.framesDone} / ~${job.framesEstimate} frames` : ""}
            </div>
            <div className={styles.bar}>
              <span style={{ width: `${Math.min(100, (100 * job.framesDone) / Math.max(1, job.framesEstimate ?? 1))}%` }} />
            </div>
            <button type="button" className="button" onClick={cancel}>
              <Square size={12} strokeWidth={2} /> Cancel
            </button>
          </div>
        ) : null}
        {job && !running && job.siteId === siteId && job.scanId === scanId ? (
          <p className={job.phase === "failed" ? styles.error : styles.ok}>{job.message}</p>
        ) : null}
      </div>

      {/* ------------------------------------------------ setup */}
      <details className={styles.setup} open={setupOpen} onToggle={(e) => setSetupOpen((e.target as HTMLDetailsElement).open)}>
        <summary>New scan</summary>
        <p className={styles.hint}>
          On a clear, dark night with NINA&apos;s sequence stopped. The mount steps around the horizon taking short snapshots (not saved);
          where the stars stop is the horizon. The first frame is plate solved by NINA to know which way is up in the frames. At the end the
          filter is put back and the mount slewed back where it was. Nothing is saved to the site until you use the result and save the site.
        </p>
        <div className={styles.grid}>
          <label className={styles.field}>
            <span>Azimuth</span>
            <select className={styles.input} value={partial ? "range" : "full"} onChange={(e) => setPartial(e.target.value === "range")}>
              <option value="full">Whole circle</option>
              <option value="range">A range</option>
            </select>
          </label>
          {partial ? (
            <>
              <label className={styles.field}>
                <span>From (°)</span>
                <input className={styles.input} type="number" min={0} max={359} value={params.azFrom} onChange={(e) => p({ azFrom: Number(e.target.value) })} />
              </label>
              <label className={styles.field}>
                <span>To (°)</span>
                <input className={styles.input} type="number" min={0} max={360} value={params.azTo} onChange={(e) => p({ azTo: Number(e.target.value) })} />
              </label>
            </>
          ) : null}
          <label className={styles.field}>
            <span>Lowest altitude (°)</span>
            <input className={styles.input} type="number" min={0} max={45} value={params.floor} onChange={(e) => p({ floor: Number(e.target.value) })} />
          </label>
          <label className={styles.field}>
            <span>Highest altitude (°)</span>
            <input className={styles.input} type="number" min={10} max={80} value={params.ceiling} onChange={(e) => p({ ceiling: Number(e.target.value) })} />
          </label>
          <label className={styles.field}>
            <span>Spacing</span>
            <select className={styles.input} value={sparse ? "sparse" : "overlap"} onChange={(e) => setSparse(e.target.value === "sparse")}>
              <option value="overlap">Contiguous, with overlap</option>
              <option value="sparse">Sparse (gaps interpolated)</option>
            </select>
          </label>
          {sparse ? (
            <label className={styles.field}>
              <span>Step (°)</span>
              <input className={styles.input} type="number" min={0.5} max={45} step={0.5} value={params.sparseStep ?? 5} onChange={(e) => p({ sparseStep: Number(e.target.value) })} />
            </label>
          ) : (
            <label className={styles.field}>
              <span>Overlap (%)</span>
              <input className={styles.input} type="number" min={10} max={50} value={Math.round(params.overlap * 100)} onChange={(e) => p({ overlap: Number(e.target.value) / 100 })} />
            </label>
          )}
          <label className={styles.field}>
            <span>Filter</span>
            <select className={styles.input} value={params.filterId ?? ""} onChange={(e) => p({ filterId: num(e.target.value) })} disabled={!readiness?.filters.length}>
              <option value="">{readiness?.filters.length ? "Leave as is" : "No filter wheel"}</option>
              {readiness?.filters.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.field}>
            <span>Exposure (s)</span>
            <input className={styles.input} type="number" min={0.1} max={60} step={0.5} placeholder="auto" value={params.exposure ?? ""} onChange={(e) => p({ exposure: num(e.target.value) })} />
          </label>
          <label className={styles.field}>
            <span>Gain</span>
            <input className={styles.input} type="number" min={0} placeholder={readiness?.gain != null ? `camera (${readiness.gain})` : "camera"} value={params.gain ?? ""} onChange={(e) => p({ gain: num(e.target.value) })} />
          </label>
          <label className={styles.field}>
            <span>Camera angle (°)</span>
            <input className={styles.input} type="number" min={0} max={359.9} step={0.1} placeholder="plate solve" value={params.cameraAngle ?? ""} onChange={(e) => p({ cameraAngle: num(e.target.value) })} />
          </label>
        </div>
        <p className={styles.hint}>
          Luminance is fastest. Light pollution doesn&apos;t pass for an obstruction: an area is obstructed only when it has no stars at all;
          fewer stars than the sky&apos;s (a light dome) stays sky, marked amber. Camera angle: only if NINA can&apos;t plate solve.
        </p>

        <div className={styles.limits}>
          <div className={styles.fieldLabel}>Mount limits (saved with the site): never pointed below</div>
          <div className={styles.limitRow}>
            <input className={styles.inputSmall} type="number" min={0} max={45} value={limits.floor} onChange={(e) => onLimits({ ...limits, floor: Number(e.target.value) })} />°
            <span className={styles.muted}>and never in these azimuths (pier, cables, roof):</span>
          </div>
          {limits.noGo.map((z, i) => (
            <div key={i} className={styles.limitRow}>
              from <input className={styles.inputSmall} type="number" min={0} max={360} value={z.azFrom} onChange={(e) => onLimits({ ...limits, noGo: limits.noGo.map((x, j) => (j === i ? { ...x, azFrom: Number(e.target.value) } : x)) })} />° to{" "}
              <input className={styles.inputSmall} type="number" min={0} max={360} value={z.azTo} onChange={(e) => onLimits({ ...limits, noGo: limits.noGo.map((x, j) => (j === i ? { ...x, azTo: Number(e.target.value) } : x)) })} />°
              <button type="button" className={styles.link} onClick={() => onLimits({ ...limits, noGo: limits.noGo.filter((_, j) => j !== i) })}>
                remove
              </button>
            </div>
          ))}
          <button type="button" className={styles.link} onClick={() => onLimits({ ...limits, noGo: [...limits.noGo, { azFrom: 170, azTo: 190 }] })}>
            + add a no-go zone
          </button>
        </div>

        <div className={styles.startRow}>
          {est?.estimate && est.optics ? (
            <span className={styles.estimate}>
              Field {est.optics.fov[0].toFixed(2)}° × {est.optics.fov[1].toFixed(2)}° ({est.optics.focalMm} mm, from {est.optics.source}) · ~{est.estimate.columns} columns,
              ~{est.estimate.frames} frames · ~{fmtDuration(est.estimate.seconds)}
            </span>
          ) : (
            <span className={styles.estimate}>{est?.message ?? "Estimating…"}</span>
          )}
          <button type="button" className="button button-primary" disabled={!readiness?.ready || running} onClick={start}>
            <Play size={12} strokeWidth={2} /> Start the scan
          </button>
        </div>
      </details>

      {/* ------------------------------------------------ scans of this site */}
      {scans.length ? (
        <div className={styles.scansRow}>
          <span className={styles.fieldLabel}>Scans of {siteName}</span>
          <select className={styles.input} value={scanId ?? ""} onChange={(e) => setScanId(e.target.value || null)}>
            {scans.map((s) => (
              <option key={s.id} value={s.id}>
                {new Date(s.started * 1000).toLocaleString()} · {s.partial ? "partial" : "full"} · {s.frames} frames · {s.status}
              </option>
            ))}
          </select>
          {scanId && !running && selected?.resumable ? (
            <button
              type="button"
              className="button"
              disabled={!readiness?.ready}
              onClick={() => resume(scanId)}
              title={readiness?.ready ? "Go on from where this scan stopped (a new plate solve and reference first)" : `Can't scan now: ${readiness?.problems.join(", ") ?? "…"}`}
            >
              <Play size={12} /> Resume
            </button>
          ) : null}
          {scanId && !(runningHere && job?.scanId === scanId) ? (
            <button type="button" className={styles.link} onClick={() => remove(scanId)} title="Delete this scan and its images">
              <Trash2 size={12} /> delete
            </button>
          ) : null}
        </div>
      ) : null}

      {/* ------------------------------------------------ panorama */}
      {meta && meta.ppd && meta.altRange && range ? (
        <>
          <div className={styles.toolbar}>
            <div className={styles.tools} role="group" aria-label="Tool">
              {([
                ["pan", Hand, "Pan and open frames"],
                ["raise", Brush, "Add obstruction: paint the horizon up to the cursor"],
                ["lower", Eraser, "Clear: paint the horizon down to the cursor"],
                ["line", Spline, "Edit the line: drag a point, double-click to add one, right-click to delete one"],
              ] as const).map(([t, Icon, label]) => (
                <button key={t} type="button" className={`${styles.tool} ${tool === t ? styles.toolOn : ""}`} onClick={() => setTool(t)} title={label} aria-pressed={tool === t}>
                  <Icon size={14} strokeWidth={1.8} />
                </button>
              ))}
              <span className={styles.sep} />
              <button type="button" className={styles.tool} onClick={undo} disabled={!history.length} title="Undo (Ctrl+Z)">
                <Undo2 size={14} strokeWidth={1.8} />
              </button>
              <button type="button" className={styles.tool} onClick={redoOne} disabled={!redo.length} title="Redo (Ctrl+Y)">
                <Redo2 size={14} strokeWidth={1.8} />
              </button>
              <button type="button" className={styles.tool} onClick={() => commit([])} disabled={!edits.length} title="Reset to detected">
                <RotateCcw size={14} strokeWidth={1.8} />
              </button>
            </div>
            <div className={styles.layers}>
              {([
                ["tiles", "frames"],
                ["mask", "obstruction"],
                ["pointing", "pointing"],
                ["skipped", "skipped"],
                ["site", "current profile"],
                ["learned", "learned"],
              ] as const).map(([k, label]) => (
                <label key={k} className={styles.layer}>
                  <input type="checkbox" checked={layers[k]} onChange={(e) => setLayers({ ...layers, [k]: e.target.checked })} /> {label}
                </label>
              ))}
            </div>
          </div>
          <HorizonPanorama
            scanId={meta.id}
            frames={frames}
            ppd={meta.ppd}
            altRange={meta.altRange}
            az0={range.az0}
            span={range.span}
            floor={meta.params.floor}
            fovDeg={meta.optics ? Math.min(...meta.optics.fov) : 2}
            fine={edited}
            site={current}
            learned={learned}
            pointing={runningHere && job?.scanId === meta.id ? job.pointing : null}
            tool={tool}
            layers={layers}
            onEdits={(e) => commit([...edits, ...e])}
            onOpenFrame={setOpenFrame}
          />
          <div className={styles.legend}>
            <span><i className={styles.swBad} /> obstructed</span>
            <span><i className={styles.swWarn} /> sky with fewer stars (light dome, haze)</span>
            <span><i className={styles.swAccent} /> your corrections</span>
            <span><i className={styles.swDash} /> current profile</span>
            {meta.orientation ? <span className={styles.muted}>camera angle {meta.orientation.pa.toFixed(1)}°</span> : null}
          </div>
          <div className={styles.resultRow}>
            <span className={styles.muted}>
              {stats.total ? `${Math.round((100 * stats.measured) / stats.total)} % of the range measured` : ""}
              {stats.skipped ? ` · ${Math.round((100 * stats.skipped) / stats.total)} % skipped (cloud, moon, no-go: the current profile is kept there)` : ""}
              {stats.manual ? ` · ${Math.round((100 * stats.manual) / stats.total)} % corrected by hand` : ""}
            </span>
            <button type="button" className="button button-primary" disabled={!stats.measured} onClick={use}
              title={meta.partial ? "Replace the profile inside the scanned range only" : "Replace the profile (skipped azimuths keep the current one)"}>
              Use in the profile
            </button>
          </div>
          {job?.notes?.length && job.scanId === meta.id ? (
            <ul className={styles.notes}>
              {job.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          ) : null}
        </>
      ) : scanId ? (
        <p className={styles.muted}>Loading the scan…</p>
      ) : null}

      {frame && meta ? <FrameView scanId={meta.id} frame={frame} ppd={meta.ppd ?? 60} res={meta.res} onClose={() => setOpenFrame(null)} /> : null}
    </div>
  );
}

function body(params: Params, partial: boolean, sparse: boolean, limits: ScanLimits) {
  return {
    params: {
      ...params,
      azFrom: partial ? params.azFrom : 0,
      azTo: partial ? params.azTo : 360,
      sparseStep: sparse ? params.sparseStep ?? 5 : null,
      noGo: limits.noGo,
      floor: Math.max(params.floor, limits.floor),
    },
  };
}

/** One frame, with what each azimuth bin saw in it (sky, fewer stars, no stars), laid over the frame reprojected
 *  onto the horizon (azimuth to the right, the zenith up), where the bins are; or the frame as the camera took it,
 *  turned by the camera angle and the mount (the bars don't apply to it as drawn). */
function FrameView({ scanId, frame, ppd, res, onClose }: { scanId: string; frame: ScanFrame; ppd: number; res?: number; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [raw, setRaw] = useState(false);
  const [bars, setBars] = useState(true);
  // Opened below the panorama, out of sight: bring it into view (again for each frame clicked).
  useEffect(() => {
    ref.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [frame.n]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const bins = frame.bins ?? [];
  const t = frame.tile;
  const wDeg = t.w / ppd;
  const hDeg = t.h / ppd;
  // Bin azimuths are 0–360°, the tile's may run past either end: unwrap them onto it.
  const x = (az: number) => ((((az - t.az0) % 360) + 360) % 360);
  const width = res ?? binSpacing(bins);
  // A degree of azimuth is cos(alt) of a degree on the sky: drawn so, the frame keeps its shape (not 6:1 at 80°).
  const k = Math.max(0.1, Math.cos((frame.alt * Math.PI) / 180));
  const azLo = (((t.az0 % 360) + 360) % 360).toFixed(1);
  const azHi = ((((t.az0 + wDeg) % 360) + 360) % 360).toFixed(1);
  return (
    <div ref={ref} className={styles.frameView} role="dialog" aria-label={`Frame ${frame.n + 1}`}>
      <div className={styles.frameHead}>
        <strong>Frame {frame.n + 1}</strong>
        <span className={styles.muted}>
          az {frame.az.toFixed(1)}° · alt {frame.alt.toFixed(1)}° · {frame.stars} stars · {frame.exposure} s{frame.reference ? " · reference" : ""}
          {frame.pier ? ` · ${frame.pier.replace("pier", "pier ")}` : ""}
        </span>
        <button type="button" className={styles.link} onClick={onClose}>
          close
        </button>
      </div>
      <div className={styles.frameControls}>
        <div className={styles.tools} role="group" aria-label="Frame view">
          <button type="button" className={`${styles.tool} ${styles.toolText} ${!raw ? styles.toolOn : ""}`} aria-pressed={!raw} onClick={() => setRaw(false)}>
            On the horizon
          </button>
          <button type="button" className={`${styles.tool} ${styles.toolText} ${raw ? styles.toolOn : ""}`} aria-pressed={raw} onClick={() => setRaw(true)}>
            As the camera saw it
          </button>
        </div>
        {!raw && bins.length ? (
          <label className={`${styles.layer} ${styles.nowrap}`}>
            <input type="checkbox" checked={bars} onChange={(e) => setBars(e.target.checked)} /> what each azimuth saw
          </label>
        ) : null}
      </div>
      {raw ? (
        <>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/engine/api/live/horizon-scan/${scanId}/frame/${frame.n}.jpg`} alt={`Frame ${frame.n + 1}`} className={styles.frameImg} />
          <p className={styles.hint}>Turned by the camera angle and the mount: the zenith is not up here. The bars are on the horizon view.</p>
        </>
      ) : (
        <>
          <svg viewBox={`0 0 ${wDeg * k} ${hDeg}`} className={styles.frameHorizon} role="img" aria-label={`Frame ${frame.n + 1} on the horizon`}>
            <g transform={`scale(${k} 1)`}>
            <image href={`/engine/api/live/horizon-scan/${scanId}/tile/${frame.n}.png`} x={0} y={0} width={wDeg} height={hDeg} preserveAspectRatio="none" />
            {bars && width
              ? bins.map((b) => (
                  <g key={b.az}>
                    {b.cells.map(([hi, lo, s], k) => (
                      <rect key={k} x={x(b.az) - width / 2} y={t.top - hi} width={width} height={Math.max(0, hi - lo)}
                        className={`${styles.overlayCell} ${s === "sky" ? styles.cellSky : s === "low" ? styles.cellLow : s === "blocked" ? styles.cellBlocked : styles.cellNone}`} />
                    ))}
                    {b.edge != null ? (
                      <line x1={x(b.az) - width / 2} x2={x(b.az) + width / 2} y1={t.top - b.edge} y2={t.top - b.edge} className={styles.overlayEdge} />
                    ) : null}
                  </g>
                ))
              : null}
            </g>
          </svg>
          <div className={styles.frameAxis}>
            <span>az {azLo}°</span>
            <span>
              alt {(t.top - hDeg).toFixed(1)}°–{t.top.toFixed(1)}° · the zenith up
            </span>
            <span>az {azHi}° →</span>
          </div>
          <p className={styles.hint}>
            {bins.length
              ? "Green: stars as in the sky; amber: fewer; red: none. The white line is the horizon found."
              : "Not analysed (a reference or check frame, or taken before the plate solve)."}
          </p>
        </>
      )}
    </div>
  );
}

/** The bins' width when the scan doesn't say (older scans): their smallest spacing. */
function binSpacing(bins: { az: number }[]): number {
  let best = Infinity;
  for (let i = 1; i < bins.length; i++) {
    const d = (((bins[i].az - bins[i - 1].az) % 360) + 360) % 360;
    if (d > 1e-6 && d < best) best = d;
  }
  return Number.isFinite(best) ? best : 0;
}
