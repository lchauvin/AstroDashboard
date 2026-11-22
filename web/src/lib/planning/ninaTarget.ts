/**
 * Framing a plan (rotation + mosaic) and exporting it as NINA target files.
 *
 * Sky convention: north up, east left (as on the sky and in DSS cutouts). The
 * rotation is the position angle of the frame's "up" edge, east of north, which
 * is what NINA's InputTarget.PositionAngle holds (and OBJCTROT in its headers).
 * The export is a plain DeepSkyObjectContainer with only the target set, the same
 * shape as the files in .NINA\Targets; its sequence is left empty for a template.
 */

import type { PlanFraming } from "./planDoc";

const DEG = Math.PI / 180;

export type Panel = { index: number; label: string; ra: number; dec: number; /** Offsets of the centre on screen, degrees (x right, y up). */ dx: number; dy: number };

/** Screen offsets (degrees, x right = west, y up = north) rotated by the position angle, as seen on a north-up sky. */
export function rotate(dx: number, dy: number, paDeg: number): { x: number; y: number } {
  const a = paDeg * DEG; // counter-clockwise on screen = from north towards east
  return { x: dx * Math.cos(a) - dy * Math.sin(a), y: dx * Math.sin(a) + dy * Math.cos(a) };
}

/** Inverse gnomonic projection: tangent-plane offsets (degrees, x = west, y = north) around (ra0, dec0) → RA/Dec. */
export function offsetToRaDec(ra0: number, dec0: number, x: number, y: number): { ra: number; dec: number } {
  const xi = -x * DEG; // east is positive xi
  const eta = y * DEG;
  const d0 = dec0 * DEG;
  const denom = Math.cos(d0) - eta * Math.sin(d0);
  const ra = ra0 + Math.atan2(xi, denom) / DEG;
  const dec = Math.atan2(Math.sin(d0) + eta * Math.cos(d0), Math.hypot(xi, denom)) / DEG;
  return { ra: ((ra % 360) + 360) % 360, dec };
}

/** Panel centres of a mosaic, numbered row by row from the top left (as NINA's framing assistant does). */
export function panels(ra: number, dec: number, fovW: number, fovH: number, f: PlanFraming | null): Panel[] {
  const cols = f?.cols ?? 1;
  const rows = f?.rows ?? 1;
  const keep = 1 - (f?.overlapPct ?? 15) / 100;
  const out: Panel[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const sx = (c - (cols - 1) / 2) * fovW * keep;
      const sy = ((rows - 1) / 2 - r) * fovH * keep;
      const { x, y } = rotate(sx, sy, f?.rotationDeg ?? 0);
      const p = offsetToRaDec(ra, dec, x, y);
      const index = r * cols + c + 1;
      out.push({ index, label: cols * rows > 1 ? `Panel ${index}` : "", ra: p.ra, dec: p.dec, dx: x, dy: y });
    }
  }
  return out;
}

/** The mosaic's overall size on the sky, degrees (unrotated). */
export function mosaicSize(fovW: number, fovH: number, f: PlanFraming | null) {
  const keep = 1 - (f?.overlapPct ?? 15) / 100;
  const cols = f?.cols ?? 1;
  const rows = f?.rows ?? 1;
  return { w: fovW * (1 + (cols - 1) * keep), h: fovH * (1 + (rows - 1) * keep) };
}

function sexagesimal(v: number) {
  const a = Math.abs(v);
  const d = Math.floor(a);
  const mf = (a - d) * 60;
  const m = Math.floor(mf);
  const s = Math.round((mf - m) * 60 * 100000) / 100000;
  return { d, m, s: s >= 60 ? 59.99999 : s };
}

/** One NINA target file (DeepSkyObjectContainer), the structure of the files NINA writes in .NINA\Targets. */
export function ninaTarget(name: string, ra: number, dec: number, positionAngle: number): object {
  const r = sexagesimal(ra / 15);
  const d = sexagesimal(dec);
  const pa = Math.round((((positionAngle % 360) + 360) % 360) * 100) / 100;
  return {
    $id: "1",
    $type: "NINA.Sequencer.Container.DeepSkyObjectContainer, NINA.Sequencer",
    Target: {
      $id: "2",
      $type: "NINA.Astrometry.InputTarget, NINA.Astrometry",
      Expanded: true,
      TargetName: name,
      PositionAngle: pa,
      InputCoordinates: {
        $id: "3",
        $type: "NINA.Astrometry.InputCoordinates, NINA.Astrometry",
        RAHours: r.d,
        RAMinutes: r.m,
        RASeconds: r.s,
        NegativeDec: dec < 0,
        DecDegrees: d.d,
        DecMinutes: d.m,
        DecSeconds: d.s,
      },
    },
    ExposureInfoListExpanded: false,
    ExposureInfoList: {
      $id: "4",
      $type: "NINA.Core.Utility.AsyncObservableCollection`1[[NINA.Sequencer.Utility.ExposureInfo, NINA.Sequencer]], NINA.Core",
      $values: [],
    },
    Strategy: { $type: "NINA.Sequencer.Container.ExecutionStrategy.SequentialStrategy, NINA.Sequencer" },
    Name: name,
    Conditions: {
      $id: "5",
      $type: "System.Collections.ObjectModel.ObservableCollection`1[[NINA.Sequencer.Conditions.ISequenceCondition, NINA.Sequencer]], System.ObjectModel",
      $values: [],
    },
    IsExpanded: true,
    Items: {
      $id: "6",
      $type: "System.Collections.ObjectModel.ObservableCollection`1[[NINA.Sequencer.SequenceItem.ISequenceItem, NINA.Sequencer]], System.ObjectModel",
      $values: [],
    },
    Triggers: {
      $id: "7",
      $type: "System.Collections.ObjectModel.ObservableCollection`1[[NINA.Sequencer.Trigger.ISequenceTrigger, NINA.Sequencer]], System.ObjectModel",
      $values: [],
    },
    Parent: null,
    ErrorBehavior: 0,
    Attempts: 1,
  };
}

/**
 * The sky around a position, through the dashboard's own proxy (`/api/plans/sky`): CDS hips2fits DSS2
 * colour, or NASA SkyView DSS2 red when CDS does not answer. Only the position and field size leave the PC.
 */
export function skyImageUrl(ra: number, dec: number, fovDeg: number): string {
  return `/api/plans/sky?${new URLSearchParams({ ra: ra.toFixed(4), dec: dec.toFixed(4), fov: fovDeg.toFixed(3) })}`;
}
