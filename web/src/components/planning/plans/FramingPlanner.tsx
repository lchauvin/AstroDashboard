"use client";

import { Download } from "lucide-react";
import { useEffect, useState } from "react";

import { formatDec, formatRa } from "@/lib/astro/coordinates";
import { mosaicSize, ninaTarget, panels, skyImageUrl } from "@/lib/planning/ninaTarget";
import type { PlanFraming, TargetPlanDoc } from "@/lib/planning/planDoc";
import styles from "./plans.module.css";
import { usePlanSave } from "./usePlanSave";

/**
 * Auto levels for a greyscale survey image (SkyView's DSS2 red, whose own scaling leaves faint fields
 * light grey): black point a little under the sky background (median − 2.5σ, σ from the darker half),
 * white point at the 99.8th percentile, a mild gamma. Returns a new object URL, or null if it cannot.
 */
async function autoStretch(blob: Blob): Promise<string | null> {
  try {
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bmp, 0, 0);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = img.data;
    const hist = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) hist[d[i]]++;
    const n = d.length / 4;
    const pct = (q: number) => {
      let acc = 0;
      for (let v = 0; v < 256; v++) if ((acc += hist[v]) >= q * n) return v;
      return 255;
    };
    const median = pct(0.5);
    const sigma = Math.max(1, median - pct(0.16));
    const black = Math.max(0, median - 2.5 * sigma);
    const white = Math.max(black + 10, pct(0.998));
    const lut = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) lut[v] = 255 * Math.pow(Math.min(1, Math.max(0, (v - black) / (white - black))), 0.9);
    for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = lut[d[i]];
    ctx.putImageData(img, 0, 0);
    const out = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.9));
    return out ? URL.createObjectURL(out) : null;
  } catch {
    return null;
  }
}

const DEFAULT: PlanFraming = { rotationDeg: 0, cols: 1, rows: 1, overlapPct: 15 };

function download(name: string, data: object) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${name.replace(/[\\/:*?"<>|]+/g, "_")}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/**
 * Your rig's field over a survey image of the target (DSS2 colour from CDS, or DSS2 red from NASA SkyView), with rotation and a mosaic grid, saved in
 * the plan. "Export for NINA" downloads target files (one per panel) shaped like the ones NINA keeps in
 * .NINA\Targets, to load in NINA and put a template under; nothing is written to the data root.
 */
export function FramingPlanner({ plan, fovW, fovH, rigName }: { plan: TargetPlanDoc; fovW: number; fovH: number; rigName: string }) {
  const { save, busy, error, savedAt } = usePlanSave(plan.id);
  const saved = plan.framing ?? DEFAULT;
  const [f, setF] = useState<PlanFraming>(saved);
  const [sky, setSky] = useState<{ url: string | null; source: string; state: "loading" | "ok" | "error" }>({ url: null, source: "", state: "loading" });
  const dirty = JSON.stringify(f) !== JSON.stringify(saved);

  const size = mosaicSize(fovW, fovH, f);
  const object = plan.sizeArcmin ? plan.sizeArcmin / 60 : 0;
  // Show the whole mosaic (whatever its rotation) or the object, with a margin; at least 1°.
  const fov = Math.max(1, Math.hypot(size.w, size.h) * 1.15, object * 1.4);
  const ps = panels(plan.ra, plan.dec, fovW, fovH, f);
  const set = (patch: Partial<PlanFraming>) => setF({ ...f, ...patch });
  const exportAll = () => {
    for (const p of ps) download(`${plan.name}${p.label ? ` ${p.label}` : ""}`, ninaTarget(`${plan.name}${p.label ? ` ${p.label}` : ""}`, p.ra, p.dec, f.rotationDeg));
  };
  const half = fov / 2;
  const skyUrl = skyImageUrl(plan.ra, plan.dec, fov);

  // Fetched (not a plain <img>) to read which survey answered; the previous image stays until the new one arrives.
  useEffect(() => {
    const ctl = new AbortController();
    let objectUrl: string | null = null;
    setSky((s) => ({ ...s, state: "loading" }));
    fetch(skyUrl, { signal: ctl.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(await r.text());
        const source = r.headers.get("X-Sky-Source") ?? "DSS2";
        const blob = await r.blob();
        // CDS colour images come stretched; SkyView's greyscale ones get auto levels here.
        objectUrl = (/skyview/i.test(source) ? await autoStretch(blob) : null) ?? URL.createObjectURL(blob);
        if (ctl.signal.aborted) return;
        setSky({ url: objectUrl, source: /skyview/i.test(source) ? `${source} · auto levels` : source, state: "ok" });
      })
      .catch(() => {
        if (!ctl.signal.aborted) setSky({ url: null, source: "", state: "error" });
      });
    return () => {
      ctl.abort();
      // Revoked a moment later so the <img> can switch to the next one without flashing empty.
      if (objectUrl) setTimeout(() => URL.revokeObjectURL(objectUrl!), 5000);
    };
  }, [skyUrl]);

  return (
    <div className={styles.framing}>
      <div className={styles.sky}>
        {sky.url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={sky.url} alt={`Survey image around ${plan.name}`} style={sky.state === "loading" ? { opacity: 0.5 } : undefined} />
        ) : null}
        <svg viewBox={`${-half} ${-half} ${fov} ${fov}`} aria-label="Field of view">
          {ps.map((p) => (
            <g key={p.index} transform={`translate(${p.dx} ${-p.dy}) rotate(${-f.rotationDeg})`}>
              <rect x={-fovW / 2} y={-fovH / 2} width={fovW} height={fovH} className={styles.fovRect} />
              {p.label ? (
                <text x={-fovW / 2 + fov * 0.012} y={-fovH / 2 + fov * 0.035} className={styles.fovLabel} style={{ fontSize: fov * 0.026 }}>
                  {p.index}
                </text>
              ) : null}
            </g>
          ))}
          {/* North up, east left */}
          <g transform={`translate(${half - fov * 0.08} ${-half + fov * 0.1})`}>
            <line x1={0} y1={0} x2={0} y2={-fov * 0.05} className={styles.compass} />
            <line x1={0} y1={0} x2={-fov * 0.05} y2={0} className={styles.compass} />
            <text x={0} y={-fov * 0.058} textAnchor="middle" className={styles.compassText} style={{ fontSize: fov * 0.028 }}>
              N
            </text>
            <text x={-fov * 0.07} y={fov * 0.01} textAnchor="middle" className={styles.compassText} style={{ fontSize: fov * 0.028 }}>
              E
            </text>
          </g>
        </svg>
        <span className={styles.skyNote}>
          {sky.state === "error"
            ? "No sky survey answered (CDS, NASA SkyView) · "
            : sky.state === "loading"
              ? "Loading the sky image… · "
              : `${sky.source} · `}
          {fov.toFixed(1)}° across
        </span>
      </div>

      <div>
        <div className={styles.sub} style={{ marginBottom: 12 }}>
          {rigName}: {fovW.toFixed(2)}° × {fovH.toFixed(2)}°{plan.sizeArcmin ? ` · object ${Math.round(plan.sizeArcmin)}′` : ""}
        </div>
        <label className={styles.field}>
          <span>Position angle · {f.rotationDeg.toFixed(0)}° (NINA&apos;s rotation, east of north)</span>
          <input type="range" min={0} max={359} step={1} className={styles.range} value={((f.rotationDeg % 360) + 360) % 360} onChange={(e) => set({ rotationDeg: Number(e.target.value) })} />
        </label>
        <div className={styles.row} style={{ marginTop: 6 }}>
          {[0, 90].map((a) => (
            <button key={a} type="button" className={styles.linkButton} onClick={() => set({ rotationDeg: a })}>
              {a}°
            </button>
          ))}
          {plan.paDeg != null ? (
            <button type="button" className={styles.linkButton} onClick={() => set({ rotationDeg: Math.round((((plan.paDeg! - 90) % 360) + 360) % 360) })} title="Long side of the sensor along the object's major axis">
              Along the object ({Math.round(plan.paDeg)}°)
            </button>
          ) : null}
        </div>
        <div className={styles.row} style={{ marginTop: 14 }}>
          <label className={styles.field}>
            <span>Columns</span>
            <input type="number" min={1} max={6} className={`${styles.input} ${styles.num}`} value={f.cols} onChange={(e) => set({ cols: Math.max(1, Math.min(6, Number(e.target.value) || 1)) })} />
          </label>
          <label className={styles.field}>
            <span>Rows</span>
            <input type="number" min={1} max={6} className={`${styles.input} ${styles.num}`} value={f.rows} onChange={(e) => set({ rows: Math.max(1, Math.min(6, Number(e.target.value) || 1)) })} />
          </label>
          <label className={styles.field}>
            <span>Overlap %</span>
            <input type="number" min={0} max={50} className={`${styles.input} ${styles.num}`} value={f.overlapPct} onChange={(e) => set({ overlapPct: Math.max(0, Math.min(50, Number(e.target.value) || 0)) })} />
          </label>
        </div>
        {ps.length > 1 ? (
          <>
            <div className={styles.sub} style={{ marginTop: 10 }}>
              Mosaic {size.w.toFixed(2)}° × {size.h.toFixed(2)}° · {ps.length} panels. The exposure plan is for the whole mosaic; each panel gets 1/{ps.length} of it.
            </div>
            <ul className={styles.panelList}>
              {ps.map((p) => (
                <li key={p.index}>
                  {p.index}. {formatRa(p.ra)} {formatDec(p.dec)}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        <div className={styles.row} style={{ marginTop: 16 }}>
          <button type="button" className="button button-primary" disabled={!dirty || busy} onClick={() => save({ framing: f })}>
            Save framing
          </button>
          <button type="button" className="button" onClick={exportAll} title="Download NINA target files (open them in NINA's sequencer)">
            <Download size={14} strokeWidth={1.8} aria-hidden style={{ marginRight: 6, verticalAlign: -2 }} />
            Export for NINA{ps.length > 1 ? ` (${ps.length} files)` : ""}
          </button>
        </div>
        {error ? <p className={styles.error}>{error}</p> : null}
        {!dirty && savedAt ? <p className={styles.ok}>Saved.</p> : null}
        <p className={styles.note} style={{ marginTop: 12 }}>
          The NINA file holds the target only (name, coordinates, rotation), like the files in .NINA\Targets; add your LRGB or SHO
          template to it in NINA. Check the rotation once in NINA&apos;s framing assistant the first time.
        </p>
      </div>
    </div>
  );
}
