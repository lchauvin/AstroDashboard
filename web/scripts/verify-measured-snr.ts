/**
 * Pins lib/planning/measuredSnr.ts's `project` to the engine's engine/astrodash/match.py `project` (what the next hour
 * adds is computed from it): the same stats must give the same SNR and range. The expected values were printed by
 * match.py (2026-12-06); if match.py's constants change, print them again:
 *
 *   engine> .venv/Scripts/python.exe -c "from astrodash import match; st = match.snr_stats([...], 0.0); print(match.project(st, 10.0))"
 *
 *   node --import tsx scripts/verify-measured-snr.ts
 */
import { fmtGain, gainLevel, hourGain, project, type SnrStats } from "../src/lib/planning/measuredSnr.js";

type Case = {
  stats: Pick<SnrStats, "rate" | "sigma" | "nights" | "hoursPerNight" | "unmeasuredHours" | "qMeasured" | "qSampling">;
  project: Record<number, [number, number, number]>;
};

const CASES: Case[] = [
  {
    stats: { rate: 10, sigma: 0.30983866769659335, nights: 3, hoursPerNight: 2, unmeasuredHours: 0, qMeasured: 60, qSampling: 0 },
    project: {
      0: [7.745966692414834, 7.745966692414834, 7.745966692414834],
      1: [8.366600265340756, 8.143843792170582, 8.707312991539785],
      10: [12.649110640673518, 11.611497850046156, 13.915524069615532],
      100: [32.55764119219941, 29.15049414801356, 36.41732265808612],
    },
  },
  {
    stats: { rate: 9.53191489361702, sigma: 0.39893135846072947, nights: 2, hoursPerNight: 2.35, unmeasuredHours: 2, qMeasured: 44.8, qSampling: 5.772564421468157 },
    project: {
      0: [7.99148482994456, 7.232720737428445, 9.057167763353315],
      1: [8.56713164839032, 7.668668243782493, 9.84987194913225],
      10: [12.616773705008908, 10.898898926564913, 14.848138498392567],
      100: [31.89130475770686, 26.766424718786602, 38.10630217055043],
    },
  },
  {
    stats: { rate: 0.05, sigma: 0.4, nights: 1, hoursPerNight: 4, unmeasuredHours: 1.5, qMeasured: 0.2, qSampling: 0.048 },
    project: {
      0: [0.5244044240850758, 0.449817611463039, 0.6130254334037868],
      1: [0.570087712549569, 0.4856931386268281, 0.6867434757182412],
      10: [0.8803408430829506, 0.7140478436645135, 1.1165492173633704],
      100: [2.2967368155711703, 1.7911756163012351, 2.959633495649674],
    },
  },
  {
    stats: { rate: 12.625, sigma: 0.8260982884056556, nights: 4, hoursPerNight: 2, unmeasuredHours: 0, qMeasured: 101, qSampling: 6.2289646009589745 },
    project: {
      0: [10.04987562112089, 9.644530002411262, 10.439494290078855],
      1: [10.659502802663921, 10.088270911733913, 11.97210317073126],
      10: [15.074813431681335, 12.749987966841344, 18.923283113924956],
      100: [36.92560087527351, 28.796598573763614, 47.84927355789331],
    },
  },
];

let failures = 0;
const close = (label: string, got: number | null, want: number, rel = 1e-6) => {
  if (got == null || Math.abs(got - want) > rel * Math.max(1, Math.abs(want))) {
    failures++;
    console.error(`✗ ${label}: got ${got}, expected ${want}`);
  }
};

CASES.forEach((c, i) => {
  const st = { ...c.stats, snr: 0, low: 0, high: 0, cv: null, measurable: true, panel: null } as SnrStats;
  for (const [h, [snr, low, high]] of Object.entries(c.project)) {
    const p = project(st, Number(h));
    close(`case ${i + 1} +${h} h snr`, p.snr, snr);
    close(`case ${i + 1} +${h} h low`, p.low, low);
    close(`case ${i + 1} +${h} h high`, p.high, high);
  }
  // What the next hour adds: √(Σq + rate) / √Σq − 1, here from the engine's own projection.
  close(`case ${i + 1} next hour`, hourGain({ state: "ok", panels: [st] }), c.project[1][0] / c.project[0][0] - 1);
});

// The colour steps follow the figure as shown: "+5.0 %" is never red, "+25 %" is green.
const STEPS: [number, string, string][] = [
  [0.0496, "+5.0 %", "low"],
  [0.0494, "+4.9 %", "marginal"],
  [0.0996, "+10 %", "fair"],
  [0.0994, "+9.9 %", "low"],
  [0.246, "+25 %", "high"],
  [0.244, "+24 %", "fair"],
  [2.606, "+261 %", "high"],
];
for (const [x, text, level] of STEPS) {
  if (fmtGain(x) !== text || gainLevel(x) !== level) {
    console.error(`FAIL gain ${x}: ${fmtGain(x)} ${gainLevel(x)}, expected ${text} ${level}`);
    failures++;
  }
}

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log(`measured SNR: ${CASES.length} cases match the engine`);
