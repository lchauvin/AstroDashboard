# AstroDashboard: features

AstroDashboard covers library, diagnostics, live monitoring and planning for the observatory. It has two services: the **engine**
(FastAPI on :3007), which reads `G:\Astro` and talks to NINA and PHD2, and the **web UI** (Next.js on :3006). A third
process is the **sky monitor** (an ASCOM Alpaca device for NINA on :3008).

This file lists what the dashboard does. The details of each feature are in [README.md](README.md), and the design and
decisions are in [PLAN.md](PLAN.md) (section numbers are given as §).

Contents: [Library](#library) · [Diagnostics](#diagnostics) · [Live](#live) · [Auto-ingest](#auto-ingest) ·
[Planning](#planning) · [Settings](#settings) · [Interface](#interface) · [Data safety](#data-safety) ·
[Tools for testing](#tools-for-testing)

---

## Library

### Indexer (§3.1)
- Reads **headers only** (FITS and XISF) and never reads the pixels while indexing. Results are cached in SQLite by path,
  size and mtime, so a rescan takes about 8 s cold and under 1 s after that. **Rescan** on the Library page picks up new nights.
- Builds the model *catalog target → revision → night → mosaic panel → frame group → frame*.
- Resolves targets from folder names and cross-checks them against the `OBJECT` header. Rejected, quarantined and
  non-conforming folders are counted separately, never in the totals.
- Detects equipment changes (`INSTRUME` / `TELESCOP` / `FOCALLEN`) and warns when a revision mixes equipment.
- Recognises processing folders (`WBPP`, `.Finished`, legacy `1.`–`7.`). They give a processing-status badge but are not
  counted as data.
- **Archive folders** (Settings › Library): finished targets moved to another disk stay in the Library, read-only.

### Targets overview
- One row per target, which expands to its revisions. Each row shows a thumbnail, total integration, hours per filter,
  nights, the last session, a status badge (*Acquiring → WBPP done → Finished*) and completeness warnings.
- Sortable and filterable by season, by filter set (SHO / LRGB / HOO) and by "needs flats".

### Target page
- **Integration per filter**: frames, hours, rejected and quarantined frames, and goal against actual (good hours after
  Diagnostics' rejections).
- **Session matrix**: nights against filters (`N × exposure`). Each cell has a **flat status** (✓ matching, ⚠ from another
  night, ✗ none) and a **dark status** (a matching master dark in the calibration library).
- **Mosaic panels** with their own totals.
- **Calibration readiness checklist**: flats per filter and binning, the same focus position and rotation, matching darks
  and bias or dark-flats, no mixed camera settings.
- **Night conditions strip** from the headers: humidity, dew-point margin, temperature, wind, airmass, and the moon
  (illumination and separation).
- **Ignore a night**: the night leaves the totals, goals, checks and the framing reference. No files move.
- **Framing** column: each night compared with the reference night by matching stars (✓ / ⚠ / ✗, with the corner shift).
- **Center on it**: two actions per night, on that night's target coordinates (`OBJCTRA` / `OBJCTDEC` / `OBJCTROT`):
  - **Center now** slews and centres with NINA's Center. If a sequence is running, the dashboard asks first. It then waits
    for the exposure in progress, stops the sequence, updates its target, centres, waits for steady guiding and starts the
    sequence again. If something fails, the sequence stays stopped and an ntfy notification is sent.
  - **Update sequence** only writes the coordinates into the sequence's target container.
- **Goals** per filter: Hours, Match or None, with what the next hour adds to the SNR (see [Goals](#goals)).
- **Telescopius card** (optional): reference image, catalogue IDs, size, surface brightness and magnitude.
- **Images**: reference shots, inspiration and finished versions. Add them by drag and drop, paste or a file picker, with
  captions and a lightbox. They are stored in `var/targets`.
- **Stack preview**, described next.

### Stack preview (§3.4)
- A quick integration of the target as it stands, built in the background on a click:
  - bias pedestal removed, binned to about 2000 px, divided by the night's flat (or the nearest night's flat, labelled
    "borrowed");
  - registered on stars, flips and turned cameras included;
  - **light pollution normalised** against each filter's reference image, so only the difference of gradient is fitted
    and a nebula filling the field is never taken for a gradient;
  - outliers (satellites, planes, hot pixels) rejected against the reference, and each light weighted by its noise.
- Kept **per night and filter**, so new nights are added to the existing stack:
  - a **slider** stacks the nights up to a date;
  - **without** shows the stack without one night;
  - each night's effect on the background noise is measured against what its weight promises.
- Views: each filter, **SHO** (with an SCNR-like green removal), **HOO**, **RGB** and **LRGB**. All views share one crop,
  so stars never move between them, and each filter keeps one stretch at every slider position (arcsinh, with the white
  point taken from the nebula).
- The gradient is removed for display only, and a switch shows the stack as stacked.
- Zoom at the pointer (Ctrl + wheel, pinch, double-click, buttons) up to 12×, then pan. Past 200 % the image shows the
  pixels themselves.

### Calibration library
- The global `.Calibration` shown as a matrix of temperature × exposure × gain, offset and readout mode. Each master shows
  its age and the number of frames it was built from.
- Flags light groups with **no matching master dark**.

### Light-leak finder
- **Phase 1, spot checks**: single frames, each taken with a flashlight sweeping one spot of the rig, judged against frames
  taken with the flashlight off. A frame is judged by its level *and* its noise, which tells a light leak from this
  camera's bias steps.
- **Phase 2, dark sets**: the rig as it is, then a set after each fix, each with a comment saying what changed. The
  comparison covers frame levels and noise, plus the gradient, edges, 3×3 zones and patchiness of the difference between
  the two masters, each against a noise floor. Shown stretched, with profiles and per-frame charts.

### Organizer (§3.3)
- **Lint** of every target against the canonical layout: `NIGHT_<date>`, `<ID>_Panel_<n>`, `FLAT\<F>`, revisions as
  ` R2`, and so on.
- **Migration plans**, built against a virtual copy of the tree. You read them operation by operation and approve one by
  typing its id. Plans move files only; legacy sessions go to `.Trash\<plan>`. A clash blocks the whole plan.
- **Journal** (`G:\Astro\.Dashboard\journal.jsonl`) and **undo**: undo is a new plan, with its own approval.
- **PixInsight projects re-pointed**: the paths inside `.pxiproject` files follow the moves. A backup is kept, and undo
  restores it byte for byte.
- **New target** and **New revision…** create the folders and `target.json` only, as approved plans.
- **Quarantine N rejected** (from Diagnostics) and **Put back N quarantined**, both as approved plans.
- Stored diagnostics follow renamed frames and sessions.

---

## Diagnostics

### Per-night analysis (§4.1–4.3)
- **Background jobs** with progress. Results are stored, so a night can be viewed again without re-running it.
- Measurements from astro-eval: FWHM and wFWHM, eccentricity, star count, PSF signal weight, SNR weight, background level,
  noise and **gradient**, **satellite and plane trails**, **transparency**, a composite score, and rejection.
- **Flat-set checks**: exposure level, clipping, noise, master-flat SNR, flat ↔ light focus offset, settings mismatch.
- The dashboard's own detectors:

  | Detector | What it finds |
  |---|---|
  | Obstruction | Trees, roof, dew shield or cables, from an 8×8 star-density and background map. Feeds the **learned horizon**. |
  | Twilight | Dawn creep, from the sun's altitude and the background's slope |
  | Moon | Gradient explained by the moon, or not |
  | Clouds and haze | Episodes on the time axis (transparency, stars, background) |
  | Dew | FWHM growth with a dew-point margin under 2 °C |
  | Focus drift | FWHM against temperature and time, with autofocus runs |
  | Tracking | Elongation axis (RA or Dec), meridian flips |
  | Flat ↔ light mismatch | Dust donuts and vignetting that the flats leave behind |
  | Mispointing | Frames registered far from the night's reference |

- **Session timeline** (background, FWHM, stars, transparency) with bands for twilight, moon and flip. Click a frame for a
  stretched preview with the tile overlay.
- **Frame table** with verdicts and reasons. Override keep or reject for any frame; overrides survive re-runs.
- **Session score card**: usable hours per filter after rejection (the Library's "good hours").
- **Learned horizon**: an alt/az mask learned from obstructed frames across nights, usable in a site's profile.

### Framing across nights (§4.4)
- Each light is reduced to its 150 brightest stars and matched at any rotation (flips, turned camera, any filter).
- Each night is described by its framing, its spread (dither and drift together) and its dither alone. Rotation is
  separated into field rotation (a steady turn) and re-centring (a step).
- Every night is judged against the revision's reference night by the **largest corner shift** (✓ / ⚠ / ✗).
- *Through the night* charts: each light against the night's framing, rotation at the corners, and alignment with the
  reference night.

### Time: where the night went (§4.5)
- From the headers alone, so every night has one, analysed or not. Every second from astronomical dusk to dawn is
  accounted for:
  - exposure kept and exposure rejected;
  - download;
  - target change (slew, centre, guiding), meridian flip, autofocus, filter change, dither and settle;
  - clouds, other pauses, and the late start or early stop.
- Shown as a dusk-to-dawn bar and a table, with plain statements of what something costs or would give back: dithering
  less often, longer subs, filter offsets instead of autofocus at each filter change, a late start.
- **Night after night**: the same budget for the last 30 nights, side by side.

---

## Live

The engine connects to NINA (Advanced API REST and websocket) and PHD2 (event server and JSON-RPC) itself, and reconnects
with backoff (§5.3).

### Overview
- **Connected devices**: one card each, with a warning when a device drops out.
- **Sequence**: target, running step, exposure *n/m* and a countdown. Advanced mode shows the full tree.
- **Last image**: the newest frame in the download folder, else NINA's own JPEG.
- **Framing check** of the newest light against the reference night, so a mis-centred or turned framing shows on the
  first frame of the night.
- **Tonight's frames**, with HFR and star flags against the same filter's recent frames.
- **Tonight's flats** (status strip): whether each filter in the sequence has flats tonight, shot in the right readout
  mode.
- **Tonight's target**: choose the revision tonight's frames go to, or let it **follow NINA** (each object to its own
  revision).

### Guiding
- RMS tiles that leave out dithers, settling, star loss, flips and autofocus.
- RA/Dec trace with event markers, the guide star image and a scatter plot.
- **Diagnosis per axis** from the shape of the error: overcorrecting, deadband too wide, undercorrecting, chasing seeing,
  seeing-limited, or healthy.
- **Edit PHD2's parameters**, guide exposure and Dec mode.
- **Changes tonight**: every change is measured over the 5 minutes before and after it, and can be reverted.
- Advanced mode: Guide / Stop / Pause / Dither, the shape table, the pulse chart and the calibration.
- **AI advisor** (off by default): suggests at most two changes, each validated against safe ranges, and you click
  Apply. The model runs through Ollama, Ollama Cloud, OpenRouter, OpenAI or Anthropic.
  - **Auto-apply** (off by default) makes one change at a time and puts a change back if it measures worse.
  - It can suggest **switching an axis's algorithm**. You make the switch in PHD2, then click Done, and the switch is
    measured like any other change.

### Sky monitor (ASCOM Alpaca SafetyMonitor)
- An Alpaca device on :3008, "AstroDashboard sky monitor". It tells NINA whether the sky is clear and **never drives the
  sequence**.
- **Unsafe** when PHD2's guide star is lost for most of the last minute, or dimmed under half of its clear-sky brightness
  (thin cloud and haze). **Clear again** after 2 minutes of steady guiding (with hysteresis).
- **Never unsafe without evidence**: the mount below the site's horizon profile, or pointed into one of its zones above
  the horizon (a cable, branches), counts as an obstruction, not cloud, and a long unsafe spell gives up. **Report clear** on the Live bar overrides it.
- Runs in its own supervised process: it keeps answering NINA if the engine is stopped and says clear then. A scheduled
  task starts it at logon.
- If NINA drops the device during a sequence, the engine reconnects it and notifies your phone (ntfy).

---

## Auto-ingest

Moves frames from the download folder into the library during the night (§5.1–5.2).
- Three modes: **Off**, **Dry-run** (the default: shows what it would move, live) and **Auto** (after a confirmation).
- A frame moves only once it is finished: its size has been stable for 30 s, its FITS is complete, and it is not the
  newest light (which stays for Live's preview).
- **Where frames go**:
  - lights by `OBJECT` (learned object → target table, editable), or by tonight's target;
  - mosaics by panel, into `<ID>_Panel_<n>`;
  - the night from `DATE-LOC` (noon to noon);
  - folder names follow the filter aliases.
- **Flats shared by several targets** are moved to one target and copied to the others.
- **Held, never guessed**: unknown objects get a prompt (map them, start a new revision or create a new target), and
  conflicts and date mismatches are raised as alerts.
- **Copies re-synced by NINA's Robocopy** are recognised as already ingested. *Remove N copies* deletes only byte-identical
  ones, after a confirmation.
- **Close the night**, then a summary per night. **Undo** per night, which also pauses that night. Empty folders are
  removed only on your click.
- The download folder is a setting and must be on the data root's drive.

---

## Planning

### Overview and tonight
- **Tonight's ranking** of your targets for the selected site: usable hours above the altitude floor and the horizon
  profile during astronomical darkness, times need (the goal deficit), times a **moon-aware filter choice**.
- **Sky calibrated from your own subs** (photon transfer): a κ per filter and site, and the camera's e⁻/ADU as a
  by-product.
- **Sky model**: Krisciunas–Schaefer with a coloured Rayleigh term, so the moon costs OIII and B more than Hα and SII.
- **30-night calendar**: the moon phase and the best target and filter for each night. **7-night tiles**.
- **Weather** (Astrospheric, optional): cloud, transparency and seeing. **Your sky rules** decide the filter on forecast
  nights (OIII sky → OIII, Hα sky → Hα, otherwise SII).
- **Ideas**: new targets from the vendored catalog and your Telescopius lists, ranked by usable hours and framing fit.
  Anything already in one of your fields is left out.
- **Sky events** (Telescopius) for the next 30 days and on each night.
- **Planning target page**: altitude charts, season strip, goals, optimal sub length and the read-noise cost.

### Night schedule (§6.9)
- **Field obstruction** uses the rig's field of view and camera rotation against the site horizon and blocked zones.
  The scheduler checks every panel, including the start and end of each interval, sampling every 30 seconds near
  obstructions. The centre must clear the altitude floor and physical obstructions. Degraded zones remain advisory.
  Set **Maximum obstructed field** in Settings → Goals · Schedule (default 5%). The Schedule graph shows each
  target's field obstruction through the night. The curve gradually fades from green to red, with a 20-minute
  transition around rapid changes. The percentage readout and scheduling limit use the unsmoothed measurements.
  Thicker curves show scheduled imaging and the strip below shows filters.
  Move along a curve to read the estimated percentage. Missing camera rotation is labelled and assumed 0°.
- The last start time per filter leaves room for a full exposure. The longest planned sub per filter takes precedence
  over the rig's exposure length. Slews, downloads, dithers and other overhead can reduce the number of subs that fit.
- Each night is cut into **long blocks, one target each**. The night switches target only when the current one is
  obstructed or sinks, and prefers targets that share filters, so the night needs few flat sets.
- Each block lists its filters and times (e.g. "OIII until moonrise, then Hα"), why it ends, and the alternatives.
- **Lock** or **skip** a target, set a main target and the shortest block, and fill idle gaps with new ideas.
- Chart: altitudes coloured by filter, floors, cloudy hours, unused time. **Flats (n filters)** for the night.
- Advice only: nothing is sent to NINA.

### Goals
- **Per revision, per filter**, each filter in its own mode:
  - **Hours**: "10 h of Hα".
  - **Match**: "as good as my Heart Nebula in Hα". Quality is measured from the kept subs of both targets: flat-fielded,
    gradient removed, nebula contrast over noise. The hours needed follow from that.
  - **None**: the filter is tracked with no goal.
- **SNR Gain +1h** per filter: "+5.8 %" (green from 25 %, yellow 10–25 %, orange 5–10 %, red under 5 %), what one more good hour adds to the SNR at your average hour on the
  target. Measured from your subs, never from catalogues; "not measurable" when the nebula is no brighter than the gradient's
  residue. No absolute SNR and no SNR goal: the absolute value depends on where the nebula is measured (§6.10).
- Flagged above a cap, beyond the season's usable hours, or when the two pixel scales differ.
- Editable on both the Library and the Planning target pages.

### Plans: targets prepared ahead (§6.8)
- Choose the target from a Telescopius list, a name lookup, or typed coordinates.
- Each plan holds:
  - a **start date** and an optional end date;
  - a site and an altitude floor;
  - **exposure lines** (filter, frames × seconds);
  - framing (rotation, **mosaic**), notes, links and images.
- **Visibility for the next year**: the highest altitude in darkness, hours above the floor, moonless hours and windows,
  said in words ("sinks below 30° after Mar 13, back from Sep 21").
- **Framing**: your field and the mosaic grid over a DSS2 cutout. **Export for NINA** downloads a target file.
- **Plans page**: every plan on one year, to spot an overbooked season.
- **Linking to the Library** once the target appears. The plan's hours fill only empty goals, and a mosaic gets a
  per-panel progress table.
- **Before the target is in the Library**, an active plan already joins tonight's ranking.
- **Alerts** on the header's bell and through ntfy: start date reached, Library match found, window closing with hours
  missing, target rising again.

### Sites (Settings › Sites, §6.1)
- **Map** of the sites (OpenStreetMap), with pins and cards. Add or edit a site by clicking the map or dragging its pin.
- Coordinates can be typed, pasted, or taken from a Google Maps link. SQM or Bortle, each shown converted to the other.
- **Fill a site from a FITS or XISF frame**: only the header is read, in the browser, with checks for a flipped
  longitude, a zero elevation and an existing site nearby.
- **Suggest sites from my data**: clusters of your sessions' coordinates.
- **Horizon profile editor**: a minimum altitude plus a profile per azimuth. **Use learned horizon** from Diagnostics.
- **Zones above the horizon**: a cable or branches with open sky below them, which a horizon line can't describe. An
  area (a polygon) or a cable (a line, its width in degrees on the sky). Each one is **degraded** (the time behind it
  still counts, marked on the altitude and schedule charts, on the schedule's blocks and on the target page) or
  **blocked** (that time is not usable, as below the horizon). Drawn on a scan's panorama, or typed in as a box. Shown
  on the profile's polar preview.
- **Horizon scan with the telescope** (*Scan with the telescope…*):
  - The mount steps around the horizon taking short NINA snapshots, which are not saved. The first frame is plate solved
    to find which way is up and to correct the pointing.
  - The horizon is where the stars stop. A light dome or haze stays sky; cloud is detected and skipped.
  - Never pointed below the site's scan floor or into its no-go azimuths. Refused in daylight, during a sequence or a
    Center on it, or with the mount set up elsewhere.
  - The **live panorama** shows the frames reprojected on an az × alt grid. Click a frame to open it.
  - Correct the result with **brushes** and a **line tool**, with undo and redo, then **use it in the profile**.
  - Draw **zones above the horizon** with the **Zone** tool (click the corners) and the **Cable** tool (click along it,
    set its width). Drag a point to move it, right-click to delete it, Esc to cancel a zone in progress.
  - **Resume** a failed, cancelled or interrupted scan where it stopped.
  - **Refine the current line**: each column starts with a frame centred on the existing line. Each azimuth is then marked
    confirmed (within about 0.3°), too low (the obstruction is higher) or too high (sky below it), in a strip along the
    top of the panorama, with a list of the stretches where the line is off.
- Sessions are tagged with the nearest site. Sites can be exported and imported as JSON.

### Telescopius (optional, §6.6)
- Object cards, your target lists in the idea pool, and sky events. The key stays in the engine, and results are cached
  within the API's limits.

---

## Settings

| Tab | What's in it |
|---|---|
| **Sites** | Sites map and editor, horizon profile, scan limits (floor, no-go zones), horizon scan |
| **Rig** | Telescope, camera and filters, pre-filled from the headers |
| **Goals · Schedule** | Cap on goal hours, maximum obstructed field, shortest block, cost of a target change, value of one more filter and ideas for gaps |
| **Library** | Archive folders |
| **Live · Ingest** | NINA and PHD2 addresses, download folder, auto-ingest mode and object → target table, sky monitor thresholds and setup steps, AI advisor model |
| **Notifications** | ntfy topic, plan reminders, test sends |

- **ntfy notifications**: tonight's planning verdict at 15:00 and 19:30, sent only for good nights, with the schedule's
  blocks and flats. Also plan alerts, sky-monitor reconnects and Center on it failures.

---

## Interface

- Top bar: **Library · Diagnostics · Live · Planning**, plus Settings and an **alert bell**.
- Industry design: square corners, hairline cards, a status palette that always pairs colour with a glyph, and fixed
  filter colours.
- **Themes**: light, dark, and a **red night mode** for use at the scope.
- **Advanced mode** on the Live pages for the full detail.
- Notices when the engine is unreachable.

---

## Data safety

- The engine **only reads** the data root: directories, headers, and pixels only where a feature needs them (previews,
  framing, stacks, sky calibration, light-leak sets). Its own files live in `var/`.
- **Only two modules can change the data root**: auto-ingest (`ingest/fileops.py`) and approved organizer plans
  (`organizer/apply.py`). They move files and never overwrite, every step is journaled, and every change can be undone.
  `tests/test_safety.py` fails if any other module gains a call that changes files.
- **NINA is never driven automatically.** The sky monitor only answers NINA's questions. Center on it and the horizon scan
  run only on your click.
- API keys stay in `.env` and the engine, and are never sent to the browser.

---

## Tools for testing

- `astrodash-engine --fake-observatory`: a simulated NINA and PHD2. The guiding reacts to its parameters, and a sky with
  trees, a lit roof and a light dome is available for the horizon scan. Cloud and haze can be triggered.
- `uv run pytest` runs the engine's tests on a synthetic data root and never touches `G:\`. `npm run verify` type-checks
  the web UI and runs its ephemeris, planner, schedule and visibility checks.
