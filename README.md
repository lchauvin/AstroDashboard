# AstroDashboard

Library, diagnostics, live monitoring and planning for the observatory. Design and roadmap: [PLAN.md](PLAN.md).

**Status:** Phases 0–4 are done: scaffold, indexer + Library, Diagnostics (astro-eval measurements plus the dashboard's
own detectors and learned horizon), and Planning (sites with a map, sky calibrated from your own subs, tonight's
ranking with a moon-aware filter suggestion, a 30-night calendar, new target ideas and goals per filter).
Phase 5 adds Live (its own connection to NINA and PHD2: sequence, last image, equipment, guiding with an optional AI advisor) and auto-ingest from `G:\Astro\.Download`,
which runs in **Dry-run** until you switch it to Auto on the Live page (PLAN.md §5.2). Phase 6 adds the Organizer (Library → Organizer): a lint of every target against the canonical layout, and
migration plans you read operation by operation and approve by typing the plan id. Moves only (legacy sessions go to
`.Trash\<plan>`), journaled in `G:\Astro\.Dashboard\journal.jsonl`, and undoable. Nothing has been applied to
`G:\Astro` yet; that is your call, target by target (PLAN.md §3.3).

The **Light-leak finder** (Library → Calibration library → Light-leak finder) works in two phases. **Phase 1, spot
checks:** single frames (scope capped, e.g. 60 s Luminance), each with a flashlight sweeping over one spot of the rig,
plus a few with the flashlight off. Each frame is judged on its own against those: light raises the level *and* the
pixel noise (its shot noise), while this camera's bias steps raise the level only, so the noise tells a leak from a
step even when the moving flashlight leaves no pattern. **Phase 2, dark sets:** the rig as it is, then a set after
each fix, each with a comment saying what changed and compared with the set before it: frame levels and noise, plus
the structure of the difference of the two masters (gradient, edges beyond the gradient, 3×3 zones, patchiness), each
against a noise floor from the sets' even/odd half masters, shown stretched hard with profiles and per-frame charts.

**Framing** (Library → target → Sessions, each night's Diagnostics, Live): every night is checked against the previous
night of the same target (and mosaic panel) by matching stars. ✓ when the shift and rotation, measured at the frame
corners, stay within the nights' spread (dither and drift); ⚠ up to twice it; ✗ beyond. Live checks the newest light the
same way, so a mis-centred or turned framing shows on the first frame of the night. A night's Diagnostics plots each light's
framing through the night against its dither (shifts only), so a drift such as field rotation stands out (PLAN.md §4.4).

**Goals** (Library or Planning → target → Goals): per filter, **Hours**, **SNR**, **Match** or **None**. Match makes another
Library target the goal in that filter ("as good as my Heart Nebula in Hα"). Both targets are measured from their kept subs:
each light binned, flat-fielded with its night's flat, the light-pollution gradient removed, then the nebula's contrast over
the noise, squared so it adds up over subs. The hours needed are the reference's quality over this target's quality per hour,
and they appear once this target has an analysed night in that filter (PLAN.md §6.7).

**SNR Gain +1h** (the goals table's last-but-one column, PLAN.md §6.10): the same measurement summed over the good hours
gives each filter's SNR, and the table shows only what the next good hour adds to it, "+5.8 %" (green from 25 %, yellow 10–25 %, orange 5–10 %, red under 5 %), at the target's average
hour so far. The absolute SNR is not shown and is no goal: it depends on where the nebula is measured, and the gain does not.
Nothing is modelled from catalogues: a filter shows "not measurable" when its subs disagree on the nebula (no brighter than
what is left of the gradient), and a mosaic shares the hour between its panels.
`engine/scripts/validate_snr.py` checks the projections against your own nights. The moon-aware filter choice comes from how
much the moon brightens each filter's sky.

**Center on it** (Library → target → Sessions, under each night): one button per night (per mosaic panel) opens a menu with two
actions, both on that night's target coordinates, the ones its sequence was told to point at before any dither (the lights' `OBJCTRA`/`OBJCTDEC`/`OBJCTROT`).
**Center now** slews and centres with NINA's own Center (its plate-solve pointing tolerance applies). If the sequence is running,
a warning asks first; on Continue the dashboard waits for the exposure in progress to be saved, stops the sequence (the Advanced
API has no pause), updates the target container's coordinates, slews and centres, waits until PHD2 has guided without settling
for 15 s (asking NINA to start guiding if it did not restart by itself), then starts the sequence again with `skipValidation`.
If anything fails after the stop, the sequence stays stopped, Live's Sequence card says why, and an ntfy notification goes out
when notifications are on. With no sequence running it only slews and centres; the sequence is not touched. **Update sequence**
only writes the coordinates into the sequence's target container, running or not, so its own Slew and center goes there. The
change lives in NINA's memory: save the sequence in NINA to keep it. The target's name and rotation are kept, so `OBJECT` and
auto-ingest routing don't change. Any name the target had on the revision's nights matches (e.g. "Flaming Star Nebula" for a
sequence now called "IC 405"). How close nights land is still limited by NINA's pointing tolerance (Options › Plate solving):
1′ is about 25 px at 2.4″/px.

**Horizon scan** (Settings › Sites › Edit › Scan with the telescope…): on a clear, dark night with NINA's sequence stopped,
the mount steps around the horizon taking short snapshots through NINA (`/equipment/camera/capture`, not saved) and the
dashboard finds where the stars stop. The first frame is plate solved by NINA: the camera angle says which way is up in the
frames (turned half a turn on the other side of the pier) and the pointing error is corrected from then on. Columns are spaced
by the frame's real width at that altitude (field of view from NINA's camera and profile) with an overlap; each frame is cut into
azimuth bins and the horizon is measured inside it, so a column usually takes one frame, started where its neighbour found the
edge. A reference frame at the ceiling every 30° gives the sky's star density; an area is obstructed only when it has no stars
at all (fewer than expected — a light dome, haze — stays sky, marked amber); no stars 20° higher either means cloud, skipped.
Refused with the sun above −12°, a sequence running, a Center on it under way, or the mount set up elsewhere than the site;
never pointed below the site's scan floor or into its no-go azimuths. PHD2 is stopped if it guides; at the end the filter is put
back and the mount slewed back where it was. The panorama fills in live (frames reprojected on an az × alt grid, in
`var/horizon-scans/`); the result can be corrected with brushes and a line tool, then goes into the site's horizon editor as a
draft — saved only with the site. A capture NINA fails is tried twice more (5 s apart) before the scan stops; a failed,
cancelled or interrupted scan can be **resumed** from the scans list: it goes on in the same record from the column it stopped
in, after a new plate solve and reference frame. **Refine the current line** (the scan's first setting) checks the site's
horizon as the editor has it instead of mapping from scratch: every column starts with a frame centred on the line (sky above
it, the obstruction below), and goes up or down only where the stars don't stop there, so a line that is right costs about a
frame a column. Each azimuth is then marked confirmed (within ~0.3°), too low (the obstruction is higher) or too high (sky
below it), in a strip along the top of the panorama, with the stretches where it is off listed (click one to see it); the
ceiling is raised above the line for the reference frames. `--fake-observatory` simulates a sky with trees, a lit roof and a
light dome.

**Time** (Diagnostics → a night → Time): where the night's dark hours went, every target of the night, from the lights'
headers alone (so every night has one, analysed or not). Astronomical dusk to dawn at the lights' site, cut into exposure
kept and rejected, download (the night's shortest pauses), and the rest of each pause named after what changed across it:
the target (slew, centre, guiding), the pier side (meridian flip), the focuser with 30 s–15 min (autofocus), the filter, or
nothing under 5 min (dither and settle); longer pauses are clouds when Diagnostics saw clouds next to them, else pauses;
plus the time before the first frame and after the last. A bar from dusk to dawn shows it, a table adds it up, and plain
statements say what it costs or would give back: dithering every 3 frames instead of every one, longer subs, autofocus runs
that come with a filter change (filter offsets would save them), a late start. *Night after night* puts the same budget for
the last 30 nights side by side, to see whether a change in NINA paid off (PLAN.md §4.5).

**Stack preview** (Library → target → Stack preview): a quick integration of the target as it stands, built on a click, in the
background: every kept light (nights left out and lights Diagnostics rejected stay out) has its bias pedestal taken off, is
binned to fit 2000 px, divided by its night's flat, registered on the stars the framing check finds (flips and turned cameras
included), and **normalised to its filter's reference image for light pollution**: its scale comes from its stars, and only the
*difference* of gradient between it and the reference is fitted (a degree-2 surface on block medians of frame − scale ×
reference), so a nebula filling the field cancels out and is never taken for a gradient. Outliers (satellites, planes, hot
pixels) are rejected against the reference, and each light is weighted by its noise. The stack is kept per night and filter
(`var/stacks`, ~8 MB per night and filter for the IMX585), so new nights are added and any set of nights is a sum: a slider
stacks the nights up to a date, *without* shows the stack without one night, and each night's effect on the background noise is
measured against what its weight promises. The views are each filter and the palettes they allow (SHO, with its green cast removed as by SCNR, HOO, RGB, LRGB), all on one crop so the slider never moves a star; the
stack's own gradient is taken off for display only, and *Gradient removed* off shows it as stacked. Each filter has one display stretch, from its whole stack, used at every slider position, so more nights show less noise rather than a brighter picture; its white point comes from the nebula (stars wiped by a median), and an arcsinh curve keeps a bright core's detail. The image zooms (Ctrl + scroll or a trackpad pinch, double-click, the + − 1:1 buttons; once zoomed, the wheel alone and dragging) and keeps its zoom while the slider moves, showing the pixels themselves past 200 %. No darks, bilinear: a quick
look, not WBPP (PLAN.md §3.4).

## Run

Two services (registered in `project-dashboard.json`). `.\start.ps1` (or double-click `start.cmd`) starts both,
opens the browser, and stops the engine when you Ctrl+C the web UI (`-NoBrowser`, `-EnginePort`, `-WebPort` to
override). By hand:

```powershell
# Engine — indexes G:\Astro (read-only) and serves the API on :3007
cd D:\Python\AstroDashboard\engine
uv run astrodash-engine

# Web UI on :3006
cd D:\Python\AstroDashboard\web
npm install   # once
npm run dev -- --port 3006
```

Open http://localhost:3006. For Live, enable NINA's Advanced API plugin and PHD2's server (Tools → Enable Server)
and set their addresses in Settings → Live · Ingest, along with the folder NINA saves its frames into (the SMB share's
local path on this PC; `G:\Astro\.Download` by default, and it must be on the data root's drive). To try Live in daylight, start the engine with
`uv run astrodash-engine --fake-observatory` (simulated NINA and PHD2; the guiding reacts to its parameters).
The Guiding page's AI advisor uses the model set in the same Settings tab; API keys go in `.env` (see `.env.example`).
To have NINA react to clouds, connect its safety monitor (Equipment › Safety Monitor) to "AstroDashboard sky monitor",
an ASCOM Alpaca device on port 3008 (found by Alpaca discovery; allow it through this PC's firewall),
and use Loop While Safe / Loop While Unsafe in the sequence. The steps are in Settings → Live · Ingest.
NINA cannot image without it, so it runs apart from the engine (`uv run astrodash-skymonitor`, a supervisor that restarts
it) and keeps answering NINA when the engine is stopped or has crashed (it then says clear). The engine starts it when
nothing answers on the port; run `scripts\install-skymonitor-task.ps1` once so a scheduled task also starts it at logon
and every minute. If NINA drops it during a sequence anyway, the engine reconnects it and notifies your phone (ntfy).
For the weather forecast on the Planning page, set `ASTROSPHERIC_API_KEY` (an Astrospheric Professional key, from
My Profile) in `.env` at the project root (copy `.env.example`; git-ignored) or in the engine's environment; forecasts are cached per site for an hour and only cover the RDPS domain
(North America, Greenland, Iceland, Ireland, UK). Optionally set `TELESCOPIUS_API_KEY` (Telescopius → account settings →
API Keys; patrons and sponsors) the same way: target pages then show the object's reference image, catalogue IDs, size and
surface brightness, Planning lists your Telescopius target lists and the month's sky events. Everything is cached in the engine. The engine scans on startup (about 8 s cold, under 1 s after that thanks to the
header cache in `var/astrodash.db`); **Rescan** on the Library page picks up new nights.

**Plans** (Planning → Plans): prepare a target months ahead. Pick it from your Telescopius lists, look it up by name, or
type its coordinates; then give it a start date (a reminder on the header's bell, and through ntfy), a site and an
altitude limit, exposures per filter as frames × seconds (a filter can appear twice; for a mosaic, the whole mosaic, shown per panel too, with per-panel progress once linked), framing (your field over a DSS2 image, rotation, mosaic, export as a NINA target file),
notes, links and images. The plan shows the target's highest altitude in darkness and its hours above your limit over
the next year, and says in words when it sinks below the limit and when it is back. The Plans page puts every plan on
one year so you can see an overbooked winter. Once the target appears in the Library the plan offers to link it, and its
hours fill that target's empty goals (goals you set yourself are never overwritten). Active plans join tonight's ranking
before they exist in the Library, and warn you a few weeks before their window closes with hours still missing (PLAN.md §6.8).

Finished targets can move to another disk and stay in the Library: add that disk's folder in Settings → Library.
Move each target folder whole and keep its name (diagnostics and goals follow the name). Archive folders are read only:
the organizer, quarantine and auto-ingest only work under the data root.

To get tonight's Planning verdict on your phone, set a topic in Settings → Notifications and subscribe to it in the free
**ntfy** app, then run `scripts\install-notify-task.ps1` once: a scheduled task checks at 15:00 and 19:30 (the dashboard has
to be running) and notifies only for good nights, with an update if the verdict changes. Runs are logged in `var\notify.log`.

**Styles** (Settings → Appearance): the original look (*Industry*, the default) or one of three alternative
presentations, each with its own light and dark palette: *Aurora* (soft and modern: rounded white cards, frosted header,
indigo/teal), *Almanac* (a printed observing log: paper and ink, serif type, double-rule frames; walnut and brass in dark),
*Mission Control* (a HUD: grid ground, cyan corner brackets, monospace labels). The choice applies at once and is kept in
the browser, like the theme: the header's theme button still cycles light → dark → red night mode, which stays red in
every style. `?style=aurora|almanac|mission|default` in any URL picks one too. They change only CSS:
`web/src/styles/skins/` overrides the shape and surface tokens in `dashboard-tokens.css` (corner radii, panel fill and
shadow, segmented-control states), whose defaults are the original look; the list lives in `web/src/lib/appearance.ts`.

## Data safety

The engine never writes to the data root, with one bounded exception: auto-ingest in **Auto** mode moves finished
frames from `.Download` into targets' `.SessionData\NIGHT_<date>` folders (and copies shared flats). That code is
confined to `engine/astrodash/ingest/fileops.py`, never overwrites or deletes, and is journaled and undoable per night.
Organizer plans you approve are applied by `engine/astrodash/organizer/apply.py` under the same rules.
Otherwise the engine only lists directories and reads FITS/XISF *headers* (plus the pixels of a
few raw biases for the sky pedestal, of frames you preview, of lights for the framing check, and of the dark sets you
add to a light-leak test, which may sit outside the data root). Its own files (header cache, thumbnails, sites, goals,
settings, star positions, light-leak arrays in `var/leaks`, plan images in `var/plans`, target-page images in `var/targets`, stack previews in `var/stacks`) live in `var/`. `engine/tests/test_safety.py` fails if any module gains a
file-mutating call outside the allow-list.

## Tests

```powershell
cd engine; uv run pytest      # synthetic data root, never touches G:\
cd web; npm run verify        # typecheck + vendored SNR/ephemeris checks + planner, plan-visibility and measured-SNR checks
cd engine; uv run python scripts/validate_snr.py --out <folder>   # measured SNR against your nights (read-only, a DB copy)
cd engine; uv run python scripts/check_masks.py --out <folder>    # each filter's own outline vs the clearest filter's, with pictures
cd engine; uv run python scripts/check_floor.py --out <folder>    # does more integration still improve the background? (reads FITS for stars)
node --conditions react-server --import tsx scripts/smoke-plan.ts [YYYY-MM-DD]   # tonight's plan against the running engine
```
