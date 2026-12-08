"use client";

import { useState } from "react";

import { boxZone, zoneSummary } from "@/lib/planning/obstructions";
import type { Obstruction, ObstructionMode } from "@/lib/planning/types";
import styles from "./settings.module.css";

/**
 * A site's zones above the horizon line (a cable, branches, with sky below them): name, degraded or blocked, a
 * cable's width; drawn on a scan's panorama, or typed in as a box. Saved with the site.
 */
export function ObstructionList({
  zones,
  onChange,
  onShow,
  allowBox = false,
}: {
  zones: Obstruction[];
  onChange: (zones: Obstruction[]) => void;
  /** Bring a zone into view (the scan's panorama). */
  onShow?: (z: Obstruction) => void;
  /** Offer "add a box" (az and alt ranges typed in), for a site without a scan. */
  allowBox?: boolean;
}) {
  const [box, setBox] = useState({ azFrom: "", azTo: "", altFrom: "", altTo: "" });
  const set = (id: string, patch: Partial<Obstruction>) => onChange(zones.map((z) => (z.id === id ? { ...z, ...patch } : z)));
  const boxNums = [box.azFrom, box.azTo, box.altFrom, box.altTo].map((v) => (v.trim() === "" ? NaN : Number(v)));
  const boxOk = boxNums.every(Number.isFinite) && boxNums[2] !== boxNums[3] && boxNums[2] >= -5 && boxNums[3] >= -5 && boxNums[2] <= 90 && boxNums[3] <= 90;
  return (
    <div className={styles.zoneList}>
      {zones.map((z) => (
        <div key={z.id} className={styles.zoneRow}>
          <input className={`${styles.inputSmall} ${styles.inputLabel}`} value={z.label} placeholder={z.shape === "line" ? "Cable" : "Branches"} maxLength={60}
            onChange={(e) => set(z.id, { label: e.target.value })} aria-label="Name" />
          <select className={`${styles.inputSmall} ${styles.zoneSelect}`} value={z.mode} onChange={(e) => set(z.id, { mode: e.target.value as ObstructionMode })} aria-label="Effect"
            title="Degraded: the time behind it is still usable, only marked (a cable far out of focus dims and streaks the frames). Blocked: not usable, as below the horizon.">
            <option value="degraded">Degraded</option>
            <option value="blocked">Blocked</option>
          </select>
          {z.shape === "line" ? (
            <label title="How wide the cable's shadow is on the sky: about the aperture's width seen from the cable, plus the cable">
              <input className={styles.inputSmall} type="number" min={0.05} max={20} step={0.05} value={z.width ?? 0.5}
                onChange={(e) => set(z.id, { width: Math.min(20, Math.max(0.05, Number(e.target.value) || 0.05)) })} aria-label="Width (degrees)" />°
            </label>
          ) : null}
          <span className={styles.zoneMeta}>
            {z.shape === "line" ? "cable" : "area"} · {zoneSummary(z)}
          </span>
          {onShow ? (
            <button type="button" className={styles.link} onClick={() => onShow(z)}>
              show
            </button>
          ) : null}
          <button type="button" className={styles.link} onClick={() => onChange(zones.filter((x) => x.id !== z.id))}>
            remove
          </button>
        </div>
      ))}
      {allowBox ? (
        <div className={styles.zoneRow}>
          <span className={styles.zoneMeta}>Add a box: az</span>
          <input className={styles.inputSmall} type="number" min={0} max={360} value={box.azFrom} onChange={(e) => setBox({ ...box, azFrom: e.target.value })} aria-label="Azimuth from" />–
          <input className={styles.inputSmall} type="number" min={0} max={360} value={box.azTo} onChange={(e) => setBox({ ...box, azTo: e.target.value })} aria-label="Azimuth to" />°
          <span className={styles.zoneMeta}>alt</span>
          <input className={styles.inputSmall} type="number" min={-5} max={90} value={box.altFrom} onChange={(e) => setBox({ ...box, altFrom: e.target.value })} aria-label="Altitude from" />–
          <input className={styles.inputSmall} type="number" min={-5} max={90} value={box.altTo} onChange={(e) => setBox({ ...box, altTo: e.target.value })} aria-label="Altitude to" />°
          <button
            type="button"
            className={styles.link}
            disabled={!boxOk}
            onClick={() => {
              const [a0, a1, h0, h1] = boxNums;
              onChange([...zones, boxZone(a0, a1, h0, h1, `Zone ${zones.length + 1}`)]);
              setBox({ azFrom: "", azTo: "", altFrom: "", altTo: "" });
            }}
          >
            + add
          </button>
        </div>
      ) : null}
    </div>
  );
}
