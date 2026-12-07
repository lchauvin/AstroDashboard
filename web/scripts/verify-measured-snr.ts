/**
 * Pins lib/planning/measuredSnr.ts to the engine's engine/astrodash/match.py (`project`, `hours_to`, and with a
 * second outline `project_both`, `hours_to_both`): the same stats must give the same SNR, range and hours. The expected values were printed by match.py (2026-12-06); if
 * match.py's constants change, print them again:
 *
 *   engine> .venv/Scripts/python.exe -c "from astrodash import match; st = match.snr_stats([...], 0.0); print(match.project(st, 10.0), match.hours_to(st, 20.0))"
 *
 *   node --import tsx scripts/verify-measured-snr.ts
 */
import { hoursTo, hoursToBoth, project, projectBoth, type SnrStats } from "../src/lib/planning/measuredSnr.js";

type Stats = Pick<SnrStats, "rate" | "sigma" | "nights" | "hoursPerNight" | "unmeasuredHours" | "qMeasured" | "qSampling">;

type Case = {
  stats: Stats;
  /** The same filter in its own outline (an emission line whose two outlines disagree): ranges cover both. */
  outline?: Stats;
  project: Record<number, [number, number, number]>;
  goal: number;
  hoursTo: [number, number, number];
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
    goal: 19.364916731037084,
    hoursTo: [31.5, 24.387611041833768, 40.27502454091584],
  },
  {
    stats: { rate: 9.53191489361702, sigma: 0.39893135846072947, nights: 2, hoursPerNight: 2.35, unmeasuredHours: 2, qMeasured: 44.8, qSampling: 5.772564421468157 },
    project: {
      0: [7.99148482994456, 7.232720737428445, 9.057167763353315],
      1: [8.56713164839032, 7.668668243782493, 9.84987194913225],
      10: [12.616773705008908, 10.898898926564913, 14.848138498392567],
      100: [31.89130475770686, 26.766424718786602, 38.10630217055043],
    },
    goal: 19.9787120748614,
    hoursTo: [35.17499999999999, 23.05290512273875, 52.21618165492984],
  },
  {
    stats: { rate: 0.05, sigma: 0.4, nights: 1, hoursPerNight: 4, unmeasuredHours: 1.5, qMeasured: 0.2, qSampling: 0.048 },
    project: {
      0: [0.5244044240850758, 0.449817611463039, 0.6130254334037868],
      1: [0.570087712549569, 0.4856931386268281, 0.6867434757182412],
      10: [0.8803408430829506, 0.7140478436645135, 1.1165492173633704],
      100: [2.2967368155711703, 1.7911756163012351, 2.959633495649674],
    },
    goal: 1.3110110602126896,
    hoursTo: [28.87500000000001, 15.657939063597826, 50.272536236099164],
  },
  {
    stats: { rate: 12.625, sigma: 0.8260982884056556, nights: 4, hoursPerNight: 2, unmeasuredHours: 0, qMeasured: 101, qSampling: 6.2289646009589745 },
    project: {
      0: [10.04987562112089, 9.644530002411262, 10.439494290078855],
      1: [10.659502802663921, 10.088270911733913, 11.97210317073126],
      10: [15.074813431681335, 12.749987966841344, 18.923283113924956],
      100: [36.92560087527351, 28.796598573763614, 47.84927355789331],
    },
    goal: 25.124689052802225,
    hoursTo: [42, 22.686215834848483, 73.35454183815789],
  },
  {
    // An OIII measured in Hα's outline, ×1.9 in its own (match.with_outline): project_both, hours_to_both.
    stats: { rate: 0.18898305084745762, sigma: 0.35043771581503164, nights: 3, hoursPerNight: 1.9666666666666668, unmeasuredHours: 0.5, qMeasured: 1.115, qSampling: 0.07833900688673555 },
    outline: { rate: 0.3520338983050847, sigma: 0.32534421874829716, nights: 3, hoursPerNight: 1.9666666666666668, unmeasuredHours: 0.5, qMeasured: 2.077, qSampling: 0.1677736570502056 },
    project: {
      0: [1.0997688509062842, 1.0497894613583318, 1.5792468847083152],
      5: [1.467789760034119, 1.347357447136247, 2.2008014671331355],
      40: [2.961218255941638, 2.6289025489834277, 4.531040010446471],
    },
    goal: 4.0,
    hoursTo: [78.26367713004484, 29.886148487088576, 102.33862013980341],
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
  const base = { snr: 0, low: 0, high: 0, cv: null, measurable: true };
  const st = {
    ...c.stats, ...base, panel: null,
    outline: c.outline ? { ...c.outline, ...base, maskFilter: "H" } : null,
  } as SnrStats;
  for (const [h, [snr, low, high]] of Object.entries(c.project)) {
    const p = c.outline ? projectBoth(st, Number(h)) : project(st, Number(h));
    close(`case ${i + 1} +${h} h snr`, p.snr, snr);
    close(`case ${i + 1} +${h} h low`, p.low, low);
    close(`case ${i + 1} +${h} h high`, p.high, high);
  }
  const to = c.outline ? hoursToBoth(st, c.goal) : hoursTo(st, c.goal);
  close(`case ${i + 1} hours to ${c.goal.toFixed(2)}`, to?.hours ?? null, c.hoursTo[0]);
  // Bisection on both sides: within a minute of the engine's.
  close(`case ${i + 1} hours to, fewest`, to?.low ?? null, c.hoursTo[1], 1e-5);
  close(`case ${i + 1} hours to, most`, to?.high ?? null, c.hoursTo[2], 1e-5);
});

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log(`measured SNR: ${CASES.length} cases match the engine`);
