/** Dev smoke test: tonight's schedule and the week's, against the running engine (real targets, sites, sky). */
import { buildRig } from "../src/lib/planning/rig.js";
import { calibrateSites } from "../src/lib/planning/calibrate.js";
import { plan } from "../src/lib/planning/plan.js";
import { findCatalog, ideaCandidates } from "../src/server/catalog.js";
import { defaultSite } from "../src/lib/planning/sites.js";
import type { MatchRevision, PlanningContext, SkyPayload } from "../src/lib/planning/types.js";

const E = process.env.ASTRODASH_ENGINE_URL ?? "http://127.0.0.1:3007";
const ctx = (await (await fetch(`${E}/api/planning/context`)).json()) as PlanningContext;
const sky = (await (await fetch(`${E}/api/planning/sky`)).json()) as SkyPayload;
const match = ((await (await fetch(`${E}/api/match/summary`)).json()) as { revisions: Record<string, MatchRevision | null> }).revisions;
const rig = buildRig(ctx.detectedRig, ctx.settings.rig);
const site = ctx.sites.find((s) => s.id === process.argv[3]) ?? defaultSite(ctx.sites)!;
const cal = calibrateSites(sky.samples, ctx.sites, rig);
const date = process.argv[2] ?? new Date().toISOString().slice(0, 10);
const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
for (let i = 0; i < 2; i++) {
  const t = Date.now();
  const res = plan({ site, date, rig, targets: ctx.targets, catalogFor: (x) => findCatalog(x.catalogId, x.name), ideas: ideaCandidates(), match, calibration: cal[site.id], goalCapHours: ctx.settings.goalCapHours, schedule: ctx.settings.schedule });
  if (i === 0) continue;
  console.log(`${site.name} (horizon ${site.horizon.length} pts) plan ${Date.now() - t} ms, tonight's schedule ${res.schedule.computeMs} ms`);
  for (const c of res.calendar.slice(0, 8)) {
    const s = c.schedule!;
    console.log(`${c.date}  ${s.coveredHours.toFixed(1)}/${s.darkHours.toFixed(1)} h  flats ${s.flats.join("")}  ` + s.blocks.map((b) => `${clock(b.start)}-${clock(b.end)} ${b.title}${b.kind === "idea" ? "*" : ""} ${b.letters.join("")}`).join(" | "));
  }
  for (const b of res.schedule.blocks) console.log(" ", b.title, "→", b.endReason, "| alts:", b.alternatives.map((a) => a.title).join(", "));
  for (const g of res.schedule.gaps) console.log("  gap", clock(g.start), clock(g.end), g.reason);
}
