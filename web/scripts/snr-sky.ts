/**
 * The planner's sky forecast for given subs (SNR validation, engine/scripts/validate_snr.py).
 *
 * Reads a JSON array of subs {id, time, ra, dec, lat, lon, filter, altitude} and writes, for each one, what the
 * planner would have predicted: the sky rate (e⁻/s/px at the rig's pixel scale: dark sky with κ, plus moonlight
 * with the moon factor, both calibrated on your subs as on the Planning page), the dark part alone, and the
 * target's extinction at that altitude relative to the zenith. Rig, sites and calibration come from the running
 * engine (GET only), as in smoke-plan.ts.
 *
 *   node --import tsx scripts/snr-sky.ts <subs.json> <out.json>
 */
import { readFileSync, writeFileSync } from "node:fs";

import { Body, Equator, Horizon, Illumination, Observer } from "astronomy-engine";

import { angularSeparation } from "../src/lib/astro/angles.js";
import { calibrateSites } from "../src/lib/planning/calibrate.js";
import { buildRig, FILTER_LETTERS, type FilterLetter } from "../src/lib/planning/rig.js";
import { distanceKm, SITE_RADIUS_KM } from "../src/lib/planning/sites.js";
import { filterSky, moonlightNl, skyRate } from "../src/lib/planning/skymodel.js";
import type { PlanningContext, SkyPayload } from "../src/lib/planning/types.js";
import { airmass, extinctionFactor } from "../src/lib/snr/index.js";

type Sub = { id: string; time: string; ra: number; dec: number; lat: number; lon: number; filter: string; altitude: number };

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("usage: snr-sky.ts <subs.json> <out.json>");
const E = process.env.ASTRODASH_ENGINE_URL ?? "http://127.0.0.1:3007";
const ctx = (await (await fetch(`${E}/api/planning/context`)).json()) as PlanningContext;
const sky = (await (await fetch(`${E}/api/planning/sky`)).json()) as SkyPayload;
const rig = buildRig(ctx.detectedRig, ctx.settings.rig);
const cal = calibrateSites(sky.samples, ctx.sites, rig);

const subs = JSON.parse(readFileSync(input, "utf-8")) as Sub[];
const out: Record<string, { sky: number; dark: number; moon: number; extinction: number; site: string } | null> = {};
for (const s of subs) {
  const site = ctx.sites
    .map((x) => ({ x, d: distanceKm(s.lat, s.lon, x.lat, x.lon) }))
    .filter((c) => c.d <= SITE_RADIUS_KM)
    .sort((a, b) => a.d - b.d)[0]?.x;
  const letter = s.filter as FilterLetter;
  const spec = rig.filters[letter];
  const fc = site ? cal[site.id]?.filters[letter] : undefined;
  if (!site || !spec || !fc || !(FILTER_LETTERS as readonly string[]).includes(letter)) {
    out[s.id] = null;
    continue;
  }
  const fs = filterSky(rig, spec, site.sqm, fc.kappa, fc.moonFactor);
  const when = new Date(s.time);
  const obs = new Observer(s.lat, s.lon, 0);
  const moonEq = Equator(Body.Moon, when, obs, true, true);
  const moonAlt = Horizon(when, obs, moonEq.ra, moonEq.dec, "normal").altitude;
  const nl =
    moonAlt > 0
      ? moonlightNl({
          illumination: Illumination(Body.Moon, when).phase_fraction,
          altitudeDeg: moonAlt,
          separationDeg: angularSeparation(s.ra, s.dec, moonEq.ra * 15, moonEq.dec),
          targetAltitudeDeg: s.altitude,
        })
      : null;
  const total = skyRate(fs, nl);
  out[s.id] = {
    sky: total,
    dark: fs.darkRate,
    moon: total - fs.darkRate,
    extinction: extinctionFactor(spec, airmass(s.altitude)) / extinctionFactor(spec, 1),
    site: site.id,
  };
}
writeFileSync(output, JSON.stringify(out));
console.log(`sky forecast for ${Object.values(out).filter(Boolean).length} of ${subs.length} subs`);
