"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { simplify, strokeEdits, unwrapFrom, type FineSample, type HorizonEdit } from "@/lib/planning/horizonEdit";
import { newZoneId, unwrapPoints, zoneCentre, zoneOutline } from "@/lib/planning/obstructions";
import type { HorizonPoint, Obstruction } from "@/lib/planning/types";
import styles from "./horizonScan.module.css";

export type ScanFrame = {
  n: number;
  alt: number;
  az: number;
  stars: number;
  reference: boolean;
  pier: string | null;
  exposure: number;
  footprint: [number, number][];
  tile: { az0: number; top: number; w: number; h: number };
  image: { w: number; h: number };
  bins?: { az: number; top: number; bottom: number; cells: [number, number, "sky" | "low" | "blocked" | null][]; edge: number | null }[];
};

export type Tool = "pan" | "raise" | "lower" | "line" | "zone" | "cable";
export type Layers = { tiles: boolean; mask: boolean; pointing: boolean; skipped: boolean; site: boolean; learned: boolean; check: boolean; zones: boolean };
/** Refining a line: what the scan says of it in a bin (engine horizon_geometry.check_line). */
export type Verdict = "ok" | "higher" | "lower" | "unsure";
export type CheckBin = { az: number; line: number | null; verdict: Verdict | null; diff: number | null };
type View = { az: number; alt: number; z: number };
type LearnedBin = { az: number; width: number; horizon: number | null };

const HEIGHT = 360;
const HANDLE_PX = 7;
const CLICK_SLOP_PX = 6; // a press that moves less than this is a click (open the frame), not a pan
const wrap180 = (a: number) => ((((a + 180) % 360) + 360) % 360) - 180;
const isZoneTool = (t: Tool) => t === "zone" || t === "cable";

/** A pointer's position in the canvas's own pixels (the ones it draws in). Under the desktop body zoom (global.css)
 *  the bounding rect and clientX are on-screen pixels, 1.25× the canvas's: scaled back by its layout width. */
function canvasXY(cv: HTMLCanvasElement, e: { clientX: number; clientY: number }) {
  const r = cv.getBoundingClientRect();
  const sx = r.width ? cv.offsetWidth / r.width : 1;
  const sy = r.height ? cv.offsetHeight / r.height : 1;
  return { x: (e.clientX - r.left) * sx, y: (e.clientY - r.top) * sy };
}

/**
 * The scan's live panorama on a canvas: the frames reprojected on an az × alt grid (azimuth unwrapped from the
 * scan's start, wrapping round 360°), the obstruction found below the horizon line (red; amber where the sky had
 * fewer stars than expected), skipped azimuths hatched, the pointing's footprint, the site's current and learned
 * horizons, the zones above the horizon (a cable, branches: amber when degraded, red when blocked). Drag to pan,
 * wheel to zoom; the brushes and the line tool correct the profile; the zone and cable tools draw zones (click the
 * corners or along the cable, double-click to finish) and move their points.
 */
export function HorizonPanorama({
  scanId,
  frames,
  ppd,
  altRange,
  az0,
  span,
  floor,
  fovDeg,
  fine,
  site,
  learned,
  pointing,
  tool,
  layers,
  check,
  res,
  focus,
  onEdits,
  onOpenFrame,
  zones,
  onZones,
  cableWidth,
}: {
  scanId: string;
  frames: ScanFrame[];
  ppd: number;
  altRange: [number, number];
  az0: number;
  span: number;
  floor: number;
  /** The frames' short side, degrees: sets the default zoom. */
  fovDeg: number;
  fine: FineSample[];
  site: HorizonPoint[];
  learned: LearnedBin[];
  pointing: { alt: number; az: number; footprint: [number, number][] | null } | null;
  tool: Tool;
  layers: Layers;
  /** Refining a line: a strip along the top, coloured by what the scan says of the line in each bin. */
  check?: CheckBin[];
  /** The bins' width (degrees), for the strip. */
  res?: number;
  /** Bring this place into view (a new `key` each time it is asked). */
  focus?: { az: number; alt: number; key: number } | null;
  onEdits: (edits: HorizonEdit[]) => void;
  onOpenFrame: (n: number) => void;
  /** The site's zones above the horizon (drawn, and edited with the zone and cable tools). */
  zones: Obstruction[];
  onZones: (zones: Obstruction[]) => void;
  /** The cable tool's width, degrees on the sky. */
  cableWidth: number;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const images = useRef(new Map<string, HTMLImageElement>());
  const [width, setWidth] = useState(900);
  const [view, setView] = useState<View>(() => ({ az: az0, alt: altRange[1], z: 900 / Math.min(span, 90) }));
  const [loaded, setLoaded] = useState(0); // bumps when a tile image arrives
  const [extra, setExtra] = useState<HorizonPoint[]>([]); // handles added by double-click, until dragged
  const drag = useRef<
    | { kind: "pan"; x: number; y: number; view: View; moved: boolean }
    | { kind: "stroke"; samples: HorizonPoint[] }
    | { kind: "handle"; i: number; points: HorizonPoint[]; at: HorizonPoint }
    | { kind: "vertex"; zi: number; vi: number; k: number; at: HorizonPoint }
    | null
  >(null);
  const [preview, setPreview] = useState<{ samples?: HorizonPoint[]; handle?: { i: number; at: HorizonPoint }; vertex?: { zi: number; vi: number; at: HorizonPoint } } | null>(null);
  const [hover, setHover] = useState<{ az: number; alt: number } | null>(null);
  // A zone or cable being drawn: its points in the panorama's own (unwrapped) azimuths, and where the cursor is.
  const [draft, setDraft] = useState<HorizonPoint[]>([]);
  const [cursor, setCursor] = useState<HorizonPoint | null>(null);

  // Fit the width of the container; refit the view when the scan changes.
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(320, Math.floor(el.clientWidth))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const fitView = useCallback((): View => {
    // About a dozen frames across (never more than the scan's range), the scanned altitudes in height.
    const across = Math.min(span, Math.max(8, 12 * fovDeg));
    const z = Math.max(width / across, HEIGHT / Math.max(altRange[1] - altRange[0], 4));
    // Centred on the horizon found at the start of the range (the scanned altitudes' middle before any).
    const first = fine.filter((s) => s.alt != null && s.az <= az0 + across).map((s) => s.alt as number).sort((a, b) => a - b);
    const mid = first.length ? first[Math.floor(first.length / 2)] : (altRange[0] + altRange[1]) / 2;
    return { az: az0, alt: Math.min(altRange[1], mid + (HEIGHT / z) * 0.6), z };
  }, [span, fovDeg, width, altRange, az0, fine]);
  useEffect(() => {
    setView(fitView());
    setExtra([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanId]);

  // During a scan, keep the pointing in view (until you pan or zoom yourself).
  const follow = useRef(true);
  useEffect(() => {
    follow.current = true;
  }, [scanId]);
  useEffect(() => {
    if (!pointing || !follow.current) return;
    setView((v) => {
      const span = width / v.z;
      const az = unwrapFrom(pointing.az, v.az - span / 2);
      const x = az - v.az;
      if (x > span * 0.15 && x < span * 0.85 && pointing.alt < v.alt && pointing.alt > v.alt - HEIGHT / v.z) return v;
      return { ...v, az: az - span * 0.3, alt: Math.max(v.alt, pointing.alt + (HEIGHT / v.z) * 0.3) };
    });
  }, [pointing, width]);

  // A sector asked for (the line check's list): centred, the zoom kept.
  useEffect(() => {
    if (!focus) return;
    follow.current = false;
    setView((v) => ({ ...v, az: focus.az - width / v.z / 2, alt: focus.alt + HEIGHT / v.z / 2 }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.key]);

  // Tile images: load each once.
  useEffect(() => {
    for (const f of frames) {
      const key = `${scanId}/${f.n}`;
      if (images.current.has(key)) continue;
      const img = new Image();
      img.onload = () => setLoaded((n) => n + 1);
      img.src = `/engine/api/live/horizon-scan/${scanId}/tile/${f.n}.png`;
      images.current.set(key, img);
    }
  }, [frames, scanId]);

  const toWorld = useCallback((x: number, y: number) => ({ az: view.az + x / view.z, alt: view.alt - y / view.z }), [view]);

  /** Screen x of azimuth `az` placed in the copy (az + k·360) nearest the view. */
  const xOf = useCallback(
    (az: number) => {
      const a = unwrapFrom(az, view.az - 180);
      return (a - view.az) * view.z;
    },
    [view],
  );
  const yOf = useCallback((alt: number) => (view.alt - alt) * view.z, [view]);

  // Handles of the line tool: the edited line simplified, plus the ones you added.
  const handles = useMemo(() => {
    if (tool !== "line") return [] as HorizonPoint[];
    const runs: HorizonPoint[][] = [];
    let cur: HorizonPoint[] = [];
    for (const s of fine) {
      if (s.alt == null) {
        if (cur.length) runs.push(cur);
        cur = [];
      } else cur.push({ az: s.az, alt: s.alt });
    }
    if (cur.length) runs.push(cur);
    const pts = runs.flatMap((r) => simplify(r, 0.3));
    return [...pts, ...extra].sort((a, b) => a.az - b.az);
  }, [fine, extra, tool]);

  // Zones as drawn: the one whose point is being dragged, with that point where the cursor is.
  const shown = useMemo(
    () =>
      zones.map((z, zi) => {
        const pts = unwrapPoints(z.points);
        const v = preview?.vertex;
        return v && v.zi === zi ? { ...z, points: pts.map((p, i) => (i === v.vi ? v.at : p)) } : { ...z, points: pts };
      }),
    [zones, preview],
  );

  /** The copies (k: + 360·k) of an azimuth range that show in the view. */
  const copies = useCallback(
    (lo: number, hi: number) => {
      const azL = view.az;
      const azR = view.az + width / view.z;
      const out: number[] = [];
      for (let k = Math.floor((azL - hi) / 360); k <= Math.ceil((azR - lo) / 360); k++) out.push(k);
      return out;
    },
    [view, width],
  );

  // ------------------------------------------------------------------ drawing
  useEffect(() => {
    const cv = canvas.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(width * dpr);
    cv.height = Math.round(HEIGHT * dpr);
    const g = cv.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const css = getComputedStyle(cv);
    const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
    const C = {
      sky: v("--pano-sky", "#0b0e14"),
      grid: v("--pano-grid", "rgba(255,255,255,0.12)"),
      label: v("--pano-label", "rgba(255,255,255,0.6)"),
      bad: v("--status-bad", "#d9534f"),
      warn: v("--status-warn", "#e0a030"),
      accent: v("--color-accent", "#4f8cff"),
      good: v("--status-good", "#4caf50"),
      info: v("--status-info", "#5bc0de"),
    };
    g.fillStyle = C.sky;
    g.fillRect(0, 0, width, HEIGHT);
    const azL = view.az;
    const azR = view.az + width / view.z;

    // Tiles (every copy that shows: the panorama wraps).
    if (layers.tiles) {
      for (const f of frames) {
        const img = images.current.get(`${scanId}/${f.n}`);
        if (!img || !img.complete || !img.naturalWidth) continue;
        const w = (f.tile.w / ppd) * view.z;
        const h = (f.tile.h / ppd) * view.z;
        const y = yOf(f.tile.top);
        for (let k = Math.floor((azL - f.tile.az0 - f.tile.w / ppd) / 360); k <= Math.ceil((azR - f.tile.az0) / 360); k++) {
          const x = (f.tile.az0 + 360 * k - view.az) * view.z;
          if (x > width || x + w < 0) continue;
          g.drawImage(img, x, y, w, h);
        }
      }
    }

    // Grid: altitude lines and azimuth ticks.
    const stepAlt = view.z > 40 ? 1 : view.z > 12 ? 5 : 10;
    const stepAz = view.z > 40 ? 1 : view.z > 12 ? 5 : view.z > 4 ? 10 : 30;
    g.strokeStyle = C.grid;
    g.lineWidth = 1;
    g.font = "10px ui-monospace, monospace";
    g.fillStyle = C.label;
    for (let a = Math.ceil((view.alt - HEIGHT / view.z) / stepAlt) * stepAlt; a <= view.alt; a += stepAlt) {
      const y = Math.round(yOf(a)) + 0.5;
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(width, y);
      g.stroke();
      g.fillText(`${a}°`, 4, y - 3);
    }
    const card: Record<number, string> = { 0: "N", 45: "NE", 90: "E", 135: "SE", 180: "S", 225: "SW", 270: "W", 315: "NW" };
    for (let a = Math.ceil(azL / stepAz) * stepAz; a <= azR; a += stepAz) {
      const x = Math.round((a - view.az) * view.z) + 0.5;
      g.beginPath();
      g.moveTo(x, HEIGHT - 14);
      g.lineTo(x, HEIGHT);
      g.stroke();
      const m = ((a % 360) + 360) % 360;
      g.fillText(card[m] ? `${card[m]} ${m}°` : `${m}°`, x + 3, HEIGHT - 4);
    }

    // Skipped azimuths (cloud, moon, no-go), hatched.
    if (layers.skipped) {
      g.save();
      g.strokeStyle = "rgba(160,160,170,0.35)";
      for (const s of fine) {
        if (s.alt != null || !["cloud", "moon", "nogo"].includes(s.status)) continue;
        const x = xOf(s.az - 0.125);
        const w = 0.25 * view.z;
        if (x > width || x + w < 0) continue;
        g.beginPath();
        for (let y = -w; y < HEIGHT; y += 8) {
          g.moveTo(x, y + w);
          g.lineTo(x + w, y);
        }
        g.stroke();
      }
      g.restore();
    }

    // The obstruction: below the edited line, red (amber where low confidence), and the line.
    const runs: FineSample[][] = [];
    let cur: FineSample[] = [];
    for (const s of fine) {
      if (s.alt == null) {
        if (cur.length) runs.push(cur);
        cur = [];
      } else cur.push(s);
    }
    if (cur.length) runs.push(cur);
    const drawRuns = (k: number) => {
      for (const r of runs) {
        const xs = r.map((s) => (s.az + 360 * k - view.az) * view.z);
        if (xs[xs.length - 1] < -20 || xs[0] > width + 20) continue;
        if (layers.mask) {
          // One polygon per stretch of the same confidence: below the line, down to the bottom.
          let i = 0;
          while (i < r.length) {
            let j = i;
            while (j + 1 < r.length && r[j + 1].low === r[i].low) j++;
            const x0 = xs[i] - 0.125 * view.z;
            const x1 = xs[j] + 0.125 * view.z;
            g.beginPath();
            g.moveTo(x0, HEIGHT);
            g.lineTo(x0, yOf(r[i].alt as number));
            for (let k = i; k <= j; k++) g.lineTo(xs[k], yOf(r[k].alt as number));
            g.lineTo(x1, yOf(r[j].alt as number));
            g.lineTo(x1, HEIGHT);
            g.closePath();
            g.fillStyle = r[i].low ? `${C.warn}55` : `${C.bad}4d`;
            g.fill();
            i = j + 1;
          }
        }
        g.beginPath();
        r.forEach((s, i) => (i ? g.lineTo(xs[i], yOf(s.alt as number)) : g.moveTo(xs[i], yOf(s.alt as number))));
        g.strokeStyle = C.bad;
        g.lineWidth = 1.6;
        g.stroke();
        // Manual parts in the accent colour.
        g.beginPath();
        let open = false;
        r.forEach((s, i) => {
          if (s.manual) {
            if (!open) g.moveTo(xs[i], yOf(s.alt as number));
            else g.lineTo(xs[i], yOf(s.alt as number));
            open = true;
          } else open = false;
        });
        g.strokeStyle = C.accent;
        g.lineWidth = 2;
        g.stroke();
      }
    };
    for (let k = Math.floor((azL - az0 - span) / 360); k <= Math.ceil((azR - az0) / 360); k++) drawRuns(k);

    // The site's current profile (dashed) and the learned horizon (dotted).
    const line = (pts: [number, number][], dash: number[], color: string) => {
      if (pts.length < 2) return;
      g.save();
      g.setLineDash(dash);
      g.strokeStyle = color;
      g.lineWidth = 1.2;
      g.beginPath();
      pts.forEach(([az, alt], i) => {
        const x = (az - view.az) * view.z;
        const y = yOf(alt);
        if (i) g.lineTo(x, y);
        else g.moveTo(x, y);
      });
      g.stroke();
      g.restore();
    };
    if (layers.site && site.length) {
      const pts: [number, number][] = [];
      const sorted = [...site].sort((a, b) => a.az - b.az);
      for (let a = Math.floor(azL); a <= azR + 1; a += 0.5) {
        const m = ((a % 360) + 360) % 360;
        const hi = sorted.find((p) => p.az >= m) ?? sorted[0];
        const loIdx = sorted.indexOf(hi) - 1;
        const lo = loIdx >= 0 ? sorted[loIdx] : sorted[sorted.length - 1];
        const sp = (((hi.az - lo.az) % 360) + 360) % 360 || 360;
        const off = (((m - lo.az) % 360) + 360) % 360;
        pts.push([a, lo.alt + ((hi.alt - lo.alt) * off) / sp]);
      }
      line(pts, [6, 4], "rgba(255,255,255,0.75)");
    }
    if (layers.learned) {
      for (const b of learned) {
        if (b.horizon == null) continue;
        for (let k = Math.floor((azL - b.az - b.width) / 360); k <= Math.ceil((azR - b.az) / 360); k++) {
          line([[b.az + 360 * k, b.horizon], [b.az + b.width + 360 * k, b.horizon]], [2, 3], C.good);
        }
      }
    }

    // Zones above the horizon: filled (non-zero, a cable's bands and joints overlap), an area outlined, a cable's
    // middle dashed; the name at the centre; the points as handles when a zone tool is on.
    const ringsPath = (rings: HorizonPoint[][], k: number) => {
      for (const r of rings) {
        r.forEach((p, i) => (i ? g.lineTo((p.az + 360 * k - view.az) * view.z, yOf(p.alt)) : g.moveTo((p.az + 360 * k - view.az) * view.z, yOf(p.alt))));
        g.closePath();
      }
    };
    const drawZone = (z: Obstruction, colour: string, alpha: number, label: boolean) => {
      const rings = zoneOutline(z);
      if (!rings.length) return;
      const azs = rings.flat().map((p) => p.az);
      for (const k of copies(Math.min(...azs), Math.max(...azs))) {
        g.save();
        g.beginPath();
        ringsPath(rings, k);
        g.globalAlpha = alpha;
        g.fillStyle = colour;
        g.fill("nonzero");
        g.globalAlpha = 1;
        g.strokeStyle = colour;
        g.lineWidth = 1.2;
        g.beginPath();
        if (z.shape === "line") {
          g.setLineDash([4, 3]);
          z.points.forEach((p, i) => (i ? g.lineTo((p.az + 360 * k - view.az) * view.z, yOf(p.alt)) : g.moveTo((p.az + 360 * k - view.az) * view.z, yOf(p.alt))));
        } else ringsPath(rings, k);
        g.stroke();
        if (label && z.label) {
          const c = zoneCentre(z);
          g.font = "11px ui-sans-serif, system-ui, sans-serif";
          g.fillStyle = "#fff";
          g.textAlign = "center";
          g.fillText(z.label, (c.az + 360 * k - view.az) * view.z, yOf(c.alt) - 4);
        }
        g.restore();
      }
    };
    if (layers.zones) {
      for (const z of shown) drawZone(z, z.mode === "blocked" ? C.bad : C.warn, z.mode === "blocked" ? 0.35 : 0.28, true);
      if (isZoneTool(tool)) {
        g.save();
        g.strokeStyle = "#fff";
        for (const z of shown) {
          g.fillStyle = z.mode === "blocked" ? C.bad : C.warn;
          const azs = z.points.map((p) => p.az);
          for (const k of copies(Math.min(...azs), Math.max(...azs))) {
            for (const p of z.points) {
              const x = (p.az + 360 * k - view.az) * view.z;
              const y = yOf(p.alt);
              g.beginPath();
              g.rect(x - HANDLE_PX / 2, y - HANDLE_PX / 2, HANDLE_PX, HANDLE_PX);
              g.fill();
              g.stroke();
            }
          }
        }
        g.restore();
      }
    }

    // The zone or cable being drawn, with a rubber band to the cursor.
    if (isZoneTool(tool) && draft.length) {
      const pts = cursor ? [...draft, { az: draft[draft.length - 1].az + wrap180(cursor.az - draft[draft.length - 1].az), alt: cursor.alt }] : draft;
      if (tool === "cable" && pts.length >= 2) drawZone({ id: "draft", label: "", mode: "degraded", shape: "line", width: cableWidth, points: pts }, C.accent, 0.25, false);
      g.save();
      g.strokeStyle = C.accent;
      g.lineWidth = 1.6;
      g.setLineDash([5, 3]);
      g.beginPath();
      pts.forEach((p, i) => (i ? g.lineTo((p.az - view.az) * view.z, yOf(p.alt)) : g.moveTo((p.az - view.az) * view.z, yOf(p.alt))));
      if (tool === "zone" && pts.length >= 3) g.closePath();
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = C.accent;
      g.strokeStyle = "#fff";
      draft.forEach((p, i) => {
        const x = (p.az - view.az) * view.z;
        const y = yOf(p.alt);
        g.beginPath();
        g.rect(x - HANDLE_PX / 2, y - HANDLE_PX / 2, HANDLE_PX + (i === 0 && tool === "zone" ? 2 : 0), HANDLE_PX + (i === 0 && tool === "zone" ? 2 : 0));
        g.fill();
        g.stroke();
      });
      g.restore();
    }

    // The pointing's footprint.
    if (layers.pointing && pointing?.footprint?.length) {
      g.save();
      g.strokeStyle = C.accent;
      g.lineWidth = 2;
      g.beginPath();
      pointing.footprint.forEach(([az, alt], i) => {
        const x = xOf(az);
        const y = yOf(alt);
        if (i) g.lineTo(x, y);
        else g.moveTo(x, y);
      });
      g.closePath();
      g.stroke();
      g.restore();
    }

    // The line check: a strip along the top, one cell per bin.
    if (layers.check && check?.length && res) {
      const colour: Record<Verdict, string> = { ok: C.good, higher: C.bad, lower: C.info, unsure: "rgba(160,160,170,0.6)" };
      const w = Math.max(1, res * view.z);
      for (const c of check) {
        if (!c.verdict) continue;
        const x = xOf(c.az - res / 2);
        if (x > width || x + w < 0) continue;
        g.fillStyle = colour[c.verdict];
        g.fillRect(x, 0, w + 0.5, 6);
      }
    }

    // Brush stroke in progress, handles.
    if (preview?.samples?.length) {
      g.save();
      g.strokeStyle = tool === "raise" ? C.bad : C.good;
      g.lineWidth = 2;
      g.setLineDash([4, 3]);
      g.beginPath();
      preview.samples.forEach((s, i) => (i ? g.lineTo(xOf(s.az), yOf(s.alt)) : g.moveTo(xOf(s.az), yOf(s.alt))));
      g.stroke();
      g.restore();
    }
    if (tool === "line") {
      g.fillStyle = C.accent;
      g.strokeStyle = "#fff";
      handles.forEach((h, i) => {
        const at = preview?.handle?.i === i ? preview.handle.at : h;
        const x = xOf(at.az);
        const y = yOf(at.alt);
        if (x < -10 || x > width + 10) return;
        g.beginPath();
        g.rect(x - HANDLE_PX / 2, y - HANDLE_PX / 2, HANDLE_PX, HANDLE_PX);
        g.fill();
        g.stroke();
      });
    }
  }, [width, view, frames, loaded, fine, layers, site, learned, pointing, preview, handles, tool, ppd, scanId, az0, span, xOf, yOf, check, res, shown, copies, draft, cursor, cableWidth]);

  // ------------------------------------------------------------------ interaction
  useEffect(() => {
    const cv = canvas.current;
    if (!cv) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { x, y } = canvasXY(cv, e);
      setView((v) => {
        const az = v.az + x / v.z;
        const alt = v.alt - y / v.z;
        follow.current = false;
        const z = Math.min(400, Math.max(1.5, v.z * Math.exp(-e.deltaY * 0.0015)));
        return { z, az: az - x / z, alt: alt + y / z };
      });
    };
    cv.addEventListener("wheel", onWheel, { passive: false });
    return () => cv.removeEventListener("wheel", onWheel);
  }, []);

  const local = (e: React.PointerEvent | React.MouseEvent) => canvasXY(canvas.current!, e);
  const handleAt = (x: number, y: number) =>
    handles.findIndex((h) => Math.abs(xOf(h.az) - x) <= HANDLE_PX && Math.abs(yOf(h.alt) - y) <= HANDLE_PX);

  /** The zone point under the cursor (the last drawn on top), in whichever copy of the panorama it shows. */
  const vertexAt = (x: number, y: number): { zi: number; vi: number; k: number } | null => {
    if (!layers.zones) return null;
    for (let zi = shown.length - 1; zi >= 0; zi--) {
      const pts = shown[zi].points;
      const azs = pts.map((p) => p.az);
      for (const k of copies(Math.min(...azs), Math.max(...azs))) {
        const vi = pts.findIndex((p) => Math.abs((p.az + 360 * k - view.az) * view.z - x) <= HANDLE_PX && Math.abs(yOf(p.alt) - y) <= HANDLE_PX);
        if (vi >= 0) return { zi, vi, k };
      }
    }
    return null;
  };

  /** The zone or cable drawn so far becomes one of the site's (degraded at first), if it has enough points: the two
   *  clicks of a double-click, or points closer than a click's slop, count once. */
  const finishDraft = (pts: HorizonPoint[]) => {
    const clean = pts.filter((p, i) => i === 0 || Math.hypot((p.az - pts[i - 1].az) * view.z, (p.alt - pts[i - 1].alt) * view.z) > CLICK_SLOP_PX);
    const line = tool === "cable";
    if (clean.length < (line ? 2 : 3)) {
      setDraft(clean);
      return;
    }
    const n = zones.filter((z) => z.shape === (line ? "line" : "area")).length + 1;
    const points = unwrapPoints(clean).map((p) => ({ az: Math.round(p.az * 100) / 100, alt: Math.round(p.alt * 100) / 100 }));
    onZones([
      ...zones,
      line
        ? { id: newZoneId(), label: `Cable ${n}`, mode: "degraded", shape: "line", width: cableWidth, points }
        : { id: newZoneId(), label: `Zone ${n}`, mode: "degraded", shape: "area", points },
    ]);
    setDraft([]);
    setCursor(null);
  };

  // Another tool: the drawing in progress is dropped.
  useEffect(() => {
    setDraft([]);
    setCursor(null);
  }, [tool]);

  // While drawing: Esc drops it (and only it: the dialog around stays open), Enter finishes it, Backspace takes the
  // last point back.
  const finishRef = useRef(finishDraft);
  finishRef.current = finishDraft;
  useEffect(() => {
    if (!draft.length) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (e.key === "Escape") setDraft([]);
      else if (e.key === "Enter") finishRef.current(draft);
      else if (e.key === "Backspace") setDraft((d) => d.slice(0, -1));
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [draft]);

  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const { x, y } = local(e);
    canvas.current?.setPointerCapture(e.pointerId);
    const w = toWorld(x, y);
    const az = unwrapFrom(w.az, az0 - (360 - span) / 2);
    if (tool === "raise" || tool === "lower") {
      drag.current = { kind: "stroke", samples: [{ az, alt: w.alt }] };
      setPreview({ samples: [{ az: w.az, alt: w.alt }] });
      return;
    }
    if (tool === "line") {
      const i = handleAt(x, y);
      if (i >= 0) {
        drag.current = { kind: "handle", i, points: handles, at: handles[i] };
        setPreview({ handle: { i, at: handles[i] } });
        return;
      }
    }
    if (isZoneTool(tool) && !draft.length) {
      const hit = vertexAt(x, y);
      if (hit) {
        const at = shown[hit.zi].points[hit.vi];
        drag.current = { kind: "vertex", ...hit, at };
        setPreview({ vertex: { zi: hit.zi, vi: hit.vi, at } });
        return;
      }
    }
    follow.current = false;
    drag.current = { kind: "pan", x, y, view, moved: false };
  };

  const onMove = (e: React.PointerEvent) => {
    const { x, y } = local(e);
    const w = toWorld(x, y);
    setHover({ az: ((w.az % 360) + 360) % 360, alt: w.alt });
    if (isZoneTool(tool) && draft.length) setCursor({ az: w.az, alt: w.alt });
    const d = drag.current;
    if (!d) return;
    if (d.kind === "pan") {
      const dx = x - d.x;
      const dy = y - d.y;
      if (Math.abs(dx) + Math.abs(dy) > CLICK_SLOP_PX) d.moved = true;
      if (!d.moved) return; // a click in the making: the view stays put
      setView({ ...d.view, az: d.view.az - dx / d.view.z, alt: d.view.alt + dy / d.view.z });
    } else if (d.kind === "stroke") {
      const az = unwrapFrom(w.az, d.samples[0].az - 180);
      d.samples.push({ az, alt: w.alt });
      setPreview({ samples: d.samples.map((s) => ({ az: s.az, alt: s.alt })) });
    } else if (d.kind === "vertex") {
      d.at = { az: w.az - 360 * d.k, alt: w.alt };
      setPreview({ vertex: { zi: d.zi, vi: d.vi, at: d.at } });
    } else {
      const prev = d.points[d.i - 1];
      const next = d.points[d.i + 1];
      let az = unwrapFrom(w.az, d.at.az - 180);
      if (prev) az = Math.max(az, prev.az + 0.05);
      if (next) az = Math.min(az, next.az - 0.05);
      d.at = { az, alt: w.alt };
      setPreview({ handle: { i: d.i, at: d.at } });
    }
  };

  const onUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    setPreview(null);
    if (!d) return;
    if (d.kind === "pan" && !d.moved && isZoneTool(tool)) {
      // A click with a zone tool: a point more (on the first one, with 3 or more: the zone is closed).
      const { x, y } = local(e);
      const w = toWorld(x, y);
      const first = draft[0];
      if (tool === "zone" && draft.length >= 3 && Math.abs((first.az - view.az) * view.z - x) <= HANDLE_PX + 2 && Math.abs(yOf(first.alt) - y) <= HANDLE_PX + 2) {
        finishDraft(draft);
        return;
      }
      const prev = draft[draft.length - 1];
      setDraft([...draft, { az: prev ? prev.az + wrap180(w.az - prev.az) : w.az, alt: w.alt }]);
      setCursor({ az: w.az, alt: w.alt });
      return;
    }
    if (d.kind === "vertex") {
      const pts = unwrapPoints(zones[d.zi].points);
      pts[d.vi] = d.at;
      onZones(zones.map((z, i) => (i === d.zi ? { ...z, points: unwrapPoints(pts) } : z)));
      return;
    }
    if (d.kind === "pan") {
      if (!d.moved) {
        const { x, y } = local(e);
        const w = toWorld(x, y);
        // The newest frame whose tile covers the point.
        const hit = [...frames].reverse().find((f) => {
          const a = unwrapFrom(w.az, f.tile.az0);
          return a <= f.tile.az0 + f.tile.w / ppd && w.alt <= f.tile.top && w.alt >= f.tile.top - f.tile.h / ppd;
        });
        if (hit) onOpenFrame(hit.n);
      }
    } else if (d.kind === "stroke") {
      const s = d.samples.map((p) => ({ az: p.az, alt: Math.max(p.alt, floor - 10) }));
      if (s.length === 1) s.push({ az: s[0].az + 0.25, alt: s[0].alt });
      // Strokes drawn right to left too.
      onEdits(strokeEdits(tool === "raise" ? "raise" : "lower", s.sort((a, b) => a.az - b.az)));
    } else {
      const prev = d.points[d.i - 1];
      const next = d.points[d.i + 1];
      const pts = [prev, d.at, next].filter(Boolean) as HorizonPoint[];
      if (pts.length >= 2) onEdits([{ type: "set", points: pts }]);
      setExtra((xs) => xs.filter((p) => p !== d.points[d.i]));
    }
  };

  const onDouble = (e: React.MouseEvent) => {
    if (isZoneTool(tool)) {
      finishDraft(draft);
      return;
    }
    if (tool !== "line") return;
    const { x, y } = local(e);
    const w = toWorld(x, y);
    const az = unwrapFrom(w.az, az0 - (360 - span) / 2);
    const s = fine.reduce<FineSample | null>((best, c) => (c.alt != null && (!best || Math.abs(c.az - az) < Math.abs(best.az - az)) ? c : best), null);
    if (s && s.alt != null) setExtra((xs) => [...xs, { az: s.az, alt: s.alt as number }]);
  };

  const onContext = (e: React.MouseEvent) => {
    if (isZoneTool(tool)) {
      const { x, y } = local(e);
      const hit = draft.length ? null : vertexAt(x, y);
      if (hit) {
        // A point less, while the zone keeps enough (an area 3, a cable 2): remove the zone itself from the list.
        const z = zones[hit.zi];
        if (z.points.length > (z.shape === "line" ? 2 : 3)) onZones(zones.map((q, i) => (i === hit.zi ? { ...q, points: unwrapPoints(q.points.filter((_, j) => j !== hit.vi)) } : q)));
        e.preventDefault();
      } else if (draft.length) {
        setDraft((d) => d.slice(0, -1));
        e.preventDefault();
      }
      return;
    }
    if (tool !== "line") return;
    const { x, y } = local(e);
    const i = handleAt(x, y);
    if (i < 0) return;
    e.preventDefault();
    const prev = handles[i - 1];
    const next = handles[i + 1];
    if (prev && next) onEdits([{ type: "set", points: [prev, next] }]);
    setExtra((xs) => xs.filter((p) => p !== handles[i]));
  };

  return (
    <div ref={wrap} className={styles.pano}>
      <canvas
        ref={canvas}
        className={`${styles.canvas} ${tool === "pan" ? styles.grab : styles.cross}`}
        style={{ width, height: HEIGHT }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerLeave={() => setHover(null)}
        onDoubleClick={onDouble}
        onContextMenu={onContext}
        role="img"
        aria-label="Horizon scan panorama: the frames stitched by azimuth and altitude, with the detected obstruction"
      />
      <div className={styles.panoFoot}>
        <span>
          {hover ? `az ${hover.az.toFixed(1)}° · alt ${hover.alt.toFixed(1)}°` : "Drag to pan, wheel to zoom, click a frame to see it."}
          {isZoneTool(tool)
            ? draft.length
              ? ` · ${draft.length} point${draft.length === 1 ? "" : "s"}: ${tool === "zone" ? "double-click or click the first point to close" : "double-click to finish"}, Esc to cancel, right-click takes the last one back`
              : tool === "zone"
                ? " · Click the corners of what hangs above the horizon."
                : " · Click along the cable."
            : ""}
        </span>
        <span className={styles.panoActions}>
          {pointing ? (
            <button type="button" className={styles.link} onClick={() => { follow.current = true; setView((v) => ({ ...v })); }}>
              Follow the scope
            </button>
          ) : null}
          <button type="button" className={styles.link} onClick={() => setView(fitView())}>
            Reset view
          </button>
        </span>
      </div>
    </div>
  );
}
