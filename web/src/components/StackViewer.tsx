"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, Maximize2, Minus, Plus } from "lucide-react";

import s from "./StackPreview.module.css";

const MAX_ZOOM = 12;
const STEP = 1.5;

type View = { z: number; x: number; y: number };

/** The stack image with zoom and pan. The zoom and position survive a new image (another night, view, gradient), so one
 *  patch of nebula stays in view while the slider moves. Ctrl + wheel (or a trackpad pinch) and double-click zoom at the
 *  pointer; once zoomed in, the wheel alone zooms too and dragging moves the image; keys + − 0 and the arrows work when it
 *  has the focus. Past two screen pixels per image pixel it shows the pixels themselves, the way to judge noise. */
export function StackViewer({
  src,
  alt,
  dimmed,
  note,
  onState,
}: {
  src: string;
  alt: string;
  dimmed: boolean;
  note: string | null;
  /** How the image `src` ended: shown, or failed. */
  onState: (state: "ok" | "error", src: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  const [v, setV] = useState<View>({ z: 1, x: 0, y: 0 });
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [hint, setHint] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [boxW, setBoxW] = useState(0);
  // Screen pixels per layout pixel: the page's CSS zoom times the display's pixel ratio.
  const [screenK, setScreenK] = useState(1);
  const drag = useRef<{ id: number; px: number; py: number; x: number; y: number } | null>(null);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  /** The box's size in layout pixels, and the factor from client pixels to them (the page may be CSS-zoomed). */
  const metrics = () => {
    const el = box.current;
    if (!el) return { W: 1, H: 1, k: 1, left: 0, top: 0 };
    const r = el.getBoundingClientRect();
    return { W: el.clientWidth, H: el.clientHeight, k: el.clientWidth / (r.width || 1), left: r.left, top: r.top };
  };
  const clamp = useCallback((n: View): View => {
    const { W, H } = metrics();
    const z = Math.min(MAX_ZOOM, Math.max(1, n.z));
    return { z, x: Math.min(0, Math.max(W - W * z, n.x)), y: Math.min(0, Math.max(H - H * z, n.y)) };
  }, []);
  /** The box's width and the screen pixels per layout pixel, for the zoom readout and 1:1. */
  const measure = useCallback(() => {
    const el = box.current;
    if (!el || !el.clientWidth) return;
    setBoxW(el.clientWidth);
    setScreenK((el.getBoundingClientRect().width / el.clientWidth) * (window.devicePixelRatio || 1));
  }, []);
  /** Zoom to `z` keeping the point (px, py) of the box (layout px; the centre by default) where it is. */
  const zoomTo = useCallback(
    (z: (old: number) => number, px?: number, py?: number) =>
      setV((o) => {
        const { W, H } = metrics();
        const cx = px ?? W / 2;
        const cy = py ?? H / 2;
        const nz = Math.min(MAX_ZOOM, Math.max(1, z(o.z)));
        const f = nz / o.z;
        return clamp({ z: nz, x: cx - (cx - o.x) * f, y: cy - (cy - o.y) * f });
      }),
    [clamp],
  );

  // The wheel: a native listener, since React's is passive and could not keep the page from scrolling.
  const zoomed = v.z > 1.001;
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!zoomed && !e.ctrlKey && !e.metaKey) {
        setHint(true);
        clearTimeout(hintTimer.current);
        hintTimer.current = setTimeout(() => setHint(false), 1600);
        return; // at fit, the page scrolls as usual
      }
      e.preventDefault();
      const m = metrics();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomTo((z) => z * Math.exp(-dy * 0.0025), (e.clientX - m.left) * m.k, (e.clientY - m.top) * m.k);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomed, zoomTo]);

  // A new size (another mosaic panel) starts at fit; the box resizing keeps the view inside it.
  useEffect(() => setV({ z: 1, x: 0, y: 0 }), [nat?.w, nat?.h]);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      measure();
      setV((o) => clamp(o));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [clamp, measure]);
  useEffect(() => () => clearTimeout(hintTimer.current), []);
  // An image already complete when it is set (the browser had it) may never fire its load event to React.
  useEffect(() => {
    const im = img.current;
    if (im?.complete && im.naturalWidth) onState("ok", src);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  const devicePxPerImagePx = nat && boxW ? (v.z * boxW * screenK) / nat.w : 1;
  const oneToOne = nat && boxW ? nat.w / (boxW * screenK) : 1;

  return (
    <div className={`framed ${s.frame} ${dimmed ? s.loading : ""}`}>
      <div
        ref={box}
        className={`${s.viewport} ${zoomed ? s.viewportZoomed : ""} ${dragging ? s.viewportDragging : ""}`}
        style={{ aspectRatio: nat ? `${nat.w} / ${nat.h}` : undefined }}
        tabIndex={0}
        role="img"
        aria-label={`${alt}. Ctrl and scroll, or double-click, to zoom; drag to move once zoomed; keys plus, minus, 0 and the arrows.`}
        onDoubleClick={(e) => {
          const m = metrics();
          const px = (e.clientX - m.left) * m.k;
          const py = (e.clientY - m.top) * m.k;
          zoomTo((z) => (z >= MAX_ZOOM * 0.99 ? 1 : z * 2), px, py);
        }}
        onPointerDown={(e) => {
          if (!zoomed || e.button !== 0) return;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* a pointer the browser will not capture still drags while it stays over the image */
          }
          drag.current = { id: e.pointerId, px: e.clientX, py: e.clientY, x: v.x, y: v.y };
          setDragging(true);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d || d.id !== e.pointerId) return;
          const { k } = metrics();
          setV((o) => clamp({ ...o, x: d.x + (e.clientX - d.px) * k, y: d.y + (e.clientY - d.py) * k }));
        }}
        onPointerUp={(e) => {
          if (drag.current?.id === e.pointerId) {
            drag.current = null;
            setDragging(false);
          }
        }}
        onPointerCancel={() => {
          drag.current = null;
          setDragging(false);
        }}
        onKeyDown={(e) => {
          const { W: w, H: h } = metrics();
          const pan = (dx: number, dy: number) => setV((o) => clamp({ ...o, x: o.x + dx, y: o.y + dy }));
          const keys: Record<string, () => void> = {
            "+": () => zoomTo((z) => z * STEP),
            "=": () => zoomTo((z) => z * STEP),
            "-": () => zoomTo((z) => z / STEP),
            "0": () => setV({ z: 1, x: 0, y: 0 }),
            ArrowLeft: () => pan(w / 8, 0),
            ArrowRight: () => pan(-w / 8, 0),
            ArrowUp: () => pan(0, h / 8),
            ArrowDown: () => pan(0, -h / 8),
          };
          const act = keys[e.key];
          if (act && (zoomed || !e.key.startsWith("Arrow"))) {
            e.preventDefault();
            act();
          }
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          ref={img}
          src={src}
          alt=""
          draggable={false}
          className={devicePxPerImagePx > 2 ? s.pixels : undefined}
          style={{ transform: `translate(${v.x}px, ${v.y}px) scale(${v.z})` }}
          onLoad={(e) => {
            const im = e.currentTarget;
            if (!nat || nat.w !== im.naturalWidth || nat.h !== im.naturalHeight) setNat({ w: im.naturalWidth, h: im.naturalHeight });
            measure();
            onState("ok", src);
          }}
          onError={() => onState("error", src)}
        />
        {note ? <span className={s.frameNote}>{note}</span> : null}
        {hint ? <span className={s.zoomHint}>Ctrl + scroll, or double-click, to zoom</span> : null}
      </div>
      <div className={s.zoomBar} role="group" aria-label="Zoom">
        <button type="button" onClick={() => zoomTo((z) => z / STEP)} disabled={!zoomed} aria-label="Zoom out" title="Zoom out (−)">
          <Minus size={13} strokeWidth={1.8} />
        </button>
        <span className="num" title="Screen pixels per image pixel at this zoom">
          {Math.round(devicePxPerImagePx * 100)} %
        </span>
        <button type="button" onClick={() => zoomTo((z) => z * STEP)} disabled={v.z >= MAX_ZOOM} aria-label="Zoom in" title="Zoom in (+)">
          <Plus size={13} strokeWidth={1.8} />
        </button>
        <button type="button" onClick={() => zoomTo(() => oneToOne)} title="One image pixel per screen pixel">
          1:1
        </button>
        <button type="button" onClick={() => setV({ z: 1, x: 0, y: 0 })} disabled={!zoomed} aria-label="Fit" title="Fit (0)">
          <Maximize2 size={13} strokeWidth={1.8} />
        </button>
        <a href={src} target="_blank" rel="noreferrer" aria-label="Open at full size in a new tab" title="Open at full size in a new tab">
          <ExternalLink size={13} strokeWidth={1.8} />
        </a>
      </div>
    </div>
  );
}
