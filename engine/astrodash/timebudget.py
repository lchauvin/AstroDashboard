"""A night's time budget: where its dark hours went (Diagnostics › Time).

Everything comes from the headers of the lights shot that night, every target of it: when each
exposure started (DATE-OBS) and how long it was, and what changed between one light and the next.
The dark window runs from astronomical dusk to dawn (the sun 18° down) at the lights' own site.
Inside it every second is one of:

* **exposure**, kept, or **rejected** (set aside in the Library, or rejected by the night's Diagnostics);
* **download**: the shortest pauses of the night (its 20th percentile, at most 20 s) are the
  camera's download and save, and every pause starts with that much;
* the rest of a pause, named after what changed across it, in this order: the target or mosaic
  panel (**target change**: slew, centre, guiding back), the pier side (**meridian flip**), the
  focuser with a pause of 30 s–15 min (**autofocus**; a shorter move is a filter offset), the filter
  (**filter change**), nothing at all and under 5 min (**dither & settle**); anything longer is a
  **pause**, called **clouds** when Diagnostics found clouds on the light before or after it;
* **before the first frame** and **after the last one**.

Exposure outside the window (twilight) is counted apart. Pauses tell nothing about *why* a frame
started late, so the advice only states what the budget shows, with the hours it would give back.
"""

from __future__ import annotations

import math
import statistics
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any

from . import sky

SUN_DARK = -18.0            # astronomical darkness
SUN_NAUTICAL = -12.0        # used when the sun never gets 18° down (high summer far north)
BASELINE_PERCENTILE = 20    # the night's shortest pauses are the download and save …
BASELINE_MAX_S = 20.0       # … which never take longer than this
JITTER_S = 3.0              # a pause this little longer than the download is noise, not a dither
DITHER_MAX_S = 300.0        # longer than this with nothing changed: a pause (clouds, safety, a wait)
AF_MIN_S, AF_MAX_S = 30.0, 900.0
FLIP_MAX_S = 1800.0
TARGET_MAX_S = 1800.0

KINDS = ["exposure", "rejected", "download", "dither", "focus", "filter", "flip", "target", "clouds", "pause", "before", "after"]
OVERHEAD = ["download", "dither", "focus", "filter", "flip", "target"]
LABELS = {
    "exposure": "Exposure kept", "rejected": "Exposure rejected", "download": "Download & save",
    "dither": "Dither & settle", "focus": "Autofocus", "filter": "Filter changes", "flip": "Meridian flips",
    "target": "Target changes", "clouds": "Clouds", "pause": "Other pauses",
    "before": "Before the first frame", "after": "After the last frame",
}


@dataclass
class Light:
    path: str
    start: datetime             # UTC, the exposure's start
    exposure: float             # s
    filter: str | None
    target: str                 # revision folder, plus the mosaic panel
    revision: str | None = None
    session: str | None = None
    focpos: float | None = None
    pier: str | None = None
    rejected: bool = False
    cloudy: bool = False

    @property
    def end(self) -> datetime:
        return self.start + timedelta(seconds=self.exposure)


def hm(seconds: float) -> str:
    """Clock-time duration, as the web shows it: 3900 → "1h05", 2700 → "45 min"."""
    minutes = round(abs(seconds) / 60)
    return f"{minutes} min" if minutes < 60 else f"{minutes // 60}h{minutes % 60:02d}"


def pct(part: float, whole: float) -> str:
    return f"{100 * part / whole:.0f} %" if whole > 0 else "—"


# ---------------------------------------------------------------------------- the dark window

def dark_window(night: date, lat: float, lon: float) -> tuple[datetime | None, datetime | None, str | None]:
    """(dusk, dawn, kind) of the night named after `night`'s evening: when the sun is 18° down
    (12° when it never gets that low); (None, None, None) when it never does."""
    noon = datetime(night.year, night.month, night.day, 12, tzinfo=timezone.utc) - timedelta(hours=lon / 15.0)
    step = timedelta(minutes=2)
    times = [noon + i * step for i in range(24 * 30 + 1)]
    alts = [sky.sun_altitude(sky.julian_day(t), lat, lon) for t in times]
    for limit, kind in ((SUN_DARK, "astronomical"), (SUN_NAUTICAL, "nautical")):
        dusk = dawn = None
        for i in range(1, len(times)):
            a0, a1 = alts[i - 1], alts[i]
            if dusk is None and a0 >= limit > a1:
                dusk = times[i - 1] + (times[i] - times[i - 1]) * ((a0 - limit) / (a0 - a1))
            elif dusk is not None and a0 < limit <= a1:
                dawn = times[i - 1] + (times[i] - times[i - 1]) * ((limit - a0) / (a1 - a0))
                break
        if dusk is not None and dawn is not None:
            return dusk, dawn, kind
    return None, None, None


# ---------------------------------------------------------------------------- the budget

def _classify(a: Light, b: Light, extra: float) -> str:
    """What the part of a pause beyond the download was spent on."""
    if a.target != b.target:
        return "target" if extra <= TARGET_MAX_S else "pause"
    if a.pier and b.pier and a.pier != b.pier:
        return "flip" if extra <= FLIP_MAX_S else "pause"
    if a.focpos is not None and b.focpos is not None and a.focpos != b.focpos and AF_MIN_S <= extra <= AF_MAX_S:
        return "focus"
    if extra <= DITHER_MAX_S:
        return "filter" if a.filter != b.filter else "dither"
    return "clouds" if (a.cloudy or b.cloudy) else "pause"


def _iso(t: datetime | None) -> str | None:
    return t.isoformat() if t else None


def budget(night: date, lights: list[Light], site: tuple[float, float] | None) -> dict[str, Any]:
    """The night's time budget, its intervals for the chart, and what it says."""
    lights = sorted((x for x in lights if x.exposure and x.exposure > 0), key=lambda x: x.start)
    dusk, dawn, kind = dark_window(night, *site) if site else (None, None, None)
    out: dict[str, Any] = {
        "date": night.isoformat(), "site": list(site) if site else None,
        "dark": {"start": _iso(dusk), "end": _iso(dawn), "kind": kind,
                 "seconds": (dawn - dusk).total_seconds() if dusk and dawn else None},
        "frames": len(lights), "labels": LABELS, "kinds": KINDS,
    }
    if not lights:
        return {**out, "intervals": [], "totals": {}, "twilight": {}, "advice": [], "targets": [], "dithers": None,
                "autofocus": None, "frameOverhead": None, "efficiency": None}

    gaps = [(b.start - a.end).total_seconds() for a, b in zip(lights, lights[1:])]
    positive = sorted(g for g in gaps if g > 0)
    baseline = min(BASELINE_MAX_S, positive[int(len(positive) * BASELINE_PERCENTILE / 100)]) if positive else 0.0

    # Intervals in time order: [kind, start, end, filter or None, target index or None].
    targets = sorted({x.target for x in lights})
    tindex = {t: i for i, t in enumerate(targets)}
    intervals: list[tuple[str, datetime, datetime, str | None, int | None]] = []
    cursor = lights[0].start
    if dusk and cursor > dusk:
        intervals.append(("before", dusk, cursor, None, None))
    gap_kinds: list[tuple[str, float, Light, Light]] = []
    for i, x in enumerate(lights):
        start = max(x.start, cursor)
        end = max(x.end, start)
        intervals.append(("rejected" if x.rejected else "exposure", start, end, x.filter, tindex[x.target]))
        cursor = end
        if i + 1 < len(lights):
            nxt = lights[i + 1]
            gap = (nxt.start - cursor).total_seconds()
            if gap <= 0:
                continue
            dl = min(gap, baseline)
            if dl > 0:
                intervals.append(("download", cursor, cursor + timedelta(seconds=dl), None, None))
            extra = gap - dl
            if extra > JITTER_S:
                k = _classify(x, nxt, extra)
                intervals.append((k, cursor + timedelta(seconds=dl), nxt.start, None, None))
                if not (dusk and dawn) or (cursor < dawn and nxt.start > dusk):   # counted only in the dark
                    gap_kinds.append((k, extra, x, nxt))
            elif extra > 0:
                intervals.append(("download", cursor + timedelta(seconds=dl), nxt.start, None, None))
            cursor = nxt.start
    if dawn and cursor < dawn:
        intervals.append(("after", max(cursor, dusk) if dusk else cursor, dawn, None, None))

    # Totals inside the dark window; exposure outside it is twilight.
    totals: dict[str, float] = defaultdict(float)
    twilight = {"exposure": 0.0, "frames": 0}
    for k, a, b, *_ in intervals:
        lo, hi = (max(a, dusk), min(b, dawn)) if dusk and dawn else (a, b)
        inside = max(0.0, (hi - lo).total_seconds())
        totals[k] += inside
        if k in ("exposure", "rejected"):
            outside = (b - a).total_seconds() - inside
            if outside > 0:
                twilight["exposure"] += outside
    if dusk and dawn:
        twilight["frames"] = sum(1 for x in lights if x.end <= dusk or x.start >= dawn)
    dark_s = out["dark"]["seconds"] or sum(totals.values())

    # Dithers, autofocus runs, and what each frame costs beyond its exposure.
    in_dark = [x for x in lights if not (dusk and dawn) or (x.end > dusk and x.start < dawn)]
    dith = [(e, a, b) for k, e, a, b in gap_kinds if k == "dither"]
    dithers = None
    if dith:
        per_filter = Counter(b.filter for _, _, b in dith)
        dithering = {b.target for _, _, b in dith}      # a target that never dithers says nothing about the cadence
        frames = sum(1 for x in in_dark if x.target in dithering)
        dithers = {"count": len(dith), "seconds": sum(e for e, *_ in dith), "meanS": round(statistics.mean(e for e, *_ in dith), 1),
                   "medianS": round(statistics.median(e for e, *_ in dith), 1),
                   "everyFrames": round(frames / len(dith), 1), "perFilter": dict(per_filter)}
    af = [(e, a, b) for k, e, a, b in gap_kinds if k == "focus"]
    autofocus = None
    if af:
        autofocus = {"count": len(af), "seconds": sum(e for e, *_ in af), "meanS": round(statistics.mean(e for e, *_ in af), 1),
                     "withFilterChange": sum(1 for _, a, b in af if a.filter != b.filter)}
    exposures = Counter(x.exposure for x in in_dark)
    main_exp, main_n = exposures.most_common(1)[0] if exposures else (None, 0)
    per_frame = (totals["download"] + totals["dither"]) / len(in_dark) if in_dark else 0.0
    frame_overhead = {"exposure": main_exp, "frames": main_n, "seconds": round(per_frame, 1),
                      "share": round(per_frame / (main_exp + per_frame), 3) if main_exp else None,
                      "downloadS": round(baseline, 1)}

    kept = totals["exposure"]
    by_target: dict[int, dict[str, Any]] = {}
    for x in lights:
        t = by_target.setdefault(tindex[x.target], {"target": x.target, "revisionId": x.revision, "session": x.session,
                                                     "frames": 0, "seconds": 0.0, "filters": set()})
        t["frames"] += 1
        t["seconds"] += x.exposure
        if x.filter:
            t["filters"].add(x.filter)
    out.update({
        "first": _iso(lights[0].start), "last": _iso(lights[-1].end),
        "intervals": [[k, _iso(a), _iso(b), f, t] for k, a, b, f, t in intervals],
        "totals": {k: round(totals.get(k, 0.0), 1) for k in KINDS if totals.get(k)},
        "twilight": {"exposure": round(twilight["exposure"], 1), "frames": twilight["frames"]},
        "efficiency": round(kept / dark_s, 3) if dark_s else None,
        "targets": [{**t, "filters": sorted(t["filters"])} for _, t in sorted(by_target.items())],
        "dithers": dithers, "autofocus": autofocus, "frameOverhead": frame_overhead,
    })
    out["advice"] = advice(out, dark_s)
    return out


def summary(b: dict[str, Any]) -> dict[str, Any]:
    """A night's budget in one row (the list of nights)."""
    return {k: b.get(k) for k in ("date", "dark", "frames", "totals", "efficiency", "first", "last")} | {
        "targets": [t["target"] for t in b.get("targets", [])],
        "sessions": [{"target": t["target"], "revisionId": t["revisionId"], "session": t["session"]} for t in b.get("targets", [])],
        "dithers": (b.get("dithers") or {}).get("count", 0), "autofocus": (b.get("autofocus") or {}).get("count", 0)}


# ---------------------------------------------------------------------------- what it says

def advice(b: dict[str, Any], dark_s: float) -> list[dict[str, str]]:
    """Plain statements, each with the time it costs or would give back. Never a guess at why."""
    tips: list[dict[str, str]] = []
    totals = b["totals"]
    if not dark_s:
        return tips

    d = b["dithers"]
    if d and d["seconds"] >= 0.05 * dark_s and d["count"] >= 5:
        every = max(1, round(d["everyFrames"]))
        k = 3 if every == 1 else 2
        keep = min(d["perFilter"].values()) / k
        cadence = "after every frame" if every == 1 else f"about every {every} frames"
        tips.append({"level": "warn", "code": "dither", "text": (
            f"Dithering took {hm(d['seconds'])} ({pct(d['seconds'], dark_s)} of the dark): {d['count']} dithers of "
            f"{d['medianS']:.0f} s (median), {cadence}. Dithering every {every * k} frames would give back about "
            f"{hm(d['seconds'] * (1 - 1 / k))} a night and still leave ~{math.floor(keep)} dithers in the filter with "
            "the fewest; keep at least 10–15 per filter in a stack.")})
        if d["medianS"] >= 30:
            tips.append({"level": "info", "code": "settle", "text": (
                f"A dither settles in {d['medianS']:.0f} s (median). PHD2's settle tolerance and minimum settle time in "
                "NINA's dither options set this; a tolerance that matches your guiding RMS settles sooner.")})
    elif d is None and b["frames"] >= 20:
        tips.append({"level": "info", "code": "no-dither", "text": (
            "No pause between frames looks like a dither (they would be more than 3 s longer than the download). "
            "Without dithering, walking noise and hot-pixel trails survive the stack.")})

    fo = b["frameOverhead"]
    if fo and fo["share"] and fo["share"] >= 0.1 and fo["frames"] >= 10:
        e, o = fo["exposure"], fo["seconds"]
        longer = e * 2
        gain = fo["frames"] * o / 2
        tips.append({"level": "info", "code": "sub-length", "text": (
            f"Each {e:g} s frame costs {o:.0f} s more in download and dithering ({fo['share']:.0%} of its time). With "
            f"{longer:g} s subs it would be {o / (longer + o):.0%}, about {hm(gain)} more exposure on a night like this. "
            "Check the optimal sub length on the target's Planning page before changing it.")})

    a = b["autofocus"]
    if a:
        level = "warn" if a["seconds"] >= 0.08 * dark_s else "info"
        text = (f"{a['count']} autofocus run{'s' if a['count'] > 1 else ''} of {hm(a['meanS'])} (mean): "
                f"{hm(a['seconds'])}, {pct(a['seconds'], dark_s)} of the dark.")
        if a["count"] >= 3 and a["withFilterChange"] >= 0.6 * a["count"]:
            level = "warn"
            text += (f" {a['withFilterChange']} of them came with a filter change: with filter offsets in NINA's "
                     "filter wheel settings, a filter change needs no autofocus.")
        tips.append({"level": level, "code": "autofocus", "text": text})

    if totals.get("before", 0) >= 20 * 60:
        tips.append({"level": "info", "code": "late-start", "text": (
            f"The first frame started {hm(totals['before'])} after {b['dark']['kind'] or 'astronomical'} dusk. If the target "
            "was not up yet, the night's Schedule (Planning) can put another target in front of it.")})
    if totals.get("after", 0) >= 20 * 60:
        tips.append({"level": "info", "code": "early-stop", "text": (
            f"The last frame ended {hm(totals['after'])} before {b['dark']['kind'] or 'astronomical'} dawn.")})

    lost = totals.get("clouds", 0) + totals.get("pause", 0)
    if lost >= 10 * 60:
        text = f"{hm(lost)} went to pauses of more than 5 min with nothing else changing"
        if totals.get("clouds"):
            text += f", {hm(totals['clouds'])} of it with clouds on the frames around"
        tips.append({"level": "info", "code": "pauses", "text": text + " (clouds, the safety monitor, guiding lost, or a wait in the sequence)."})

    flips = totals.get("flip", 0)
    if flips >= 15 * 60:
        tips.append({"level": "info", "code": "flip", "text": (
            f"Meridian flips took {hm(flips)}: NINA's flip waits until the target is past the meridian (Pause before "
            "meridian, Minutes after meridian), then recentres and restarts guiding.")})

    exposed = totals.get("exposure", 0) + totals.get("rejected", 0)
    if exposed and totals.get("rejected", 0) >= 0.1 * exposed:
        tips.append({"level": "warn", "code": "rejected", "text": (
            f"{hm(totals['rejected'])} of exposure ({pct(totals['rejected'], exposed)}) was rejected; the Frames tab says why.")})

    if not tips:
        tips.append({"level": "ok", "code": "fine", "text": "Nothing stands out: the dark time went to exposure and the usual overheads."})
    return tips
