"""Can a night's quality per hour be predicted? Validation of an SNR forecast against your own library (read-only).

For every target, mosaic panel and filter with at least two analysed nights, each night is hidden in turn and its
quality per hour predicted from the other nights (and, separately, from the earlier nights only, as a real forecast
would be), then compared with what was measured. The measurement is Match's (match.py): a sub's quality is
q = (C / σ)², C the target's contrast in its binned, flat-fielded, gradient-removed frame and σ its per-pixel noise;
it adds up over subs like SNR², so SNR after h hours = √(Σ q). Here the mask a sub is measured in never comes from
that sub's own night (the nights of the mask filter are left out in turn), so no noise picks its own regions.

Models of a night's quality per hour, from the other nights:
* flat      the mean of the other nights (what a "quality per hour" goal assumes);
* noise     the target's signal rate from the other nights over the night's own measured noise: how much of the
            night-to-night change the sky explains, if the sky were known exactly (an upper bound for any forecast);
* noise+ext the same, with the target's extinction at its altitude;
* forecast  the planner's sky model (κ and the moon factor calibrated on your subs, web/scripts/snr-sky.ts) instead
            of the measured noise, scaled to the target's noise on the other nights, with extinction: what the
            dashboard could predict before the night.

Nothing in the data root is written; the dashboard database is copied first (to --out) and only the copy is read.
Frames Match has not measured yet are skipped (this never reads pixels from the disk). The sky model's κ and moon
factor are the Planning page's, calibrated on all nights (the held-out one included: one number per filter and site).

    cd engine
    uv run python scripts/validate_snr.py --out <folder>   [--engine http://127.0.0.1:3007]
"""

from __future__ import annotations

import argparse
import json
import math
import sqlite3
import statistics
import subprocess
import sys
from collections import defaultdict
from datetime import timezone
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "engine"))

from astrodash import match  # noqa: E402
from astrodash.api_match import MatchService  # noqa: E402
from astrodash.cache import HeaderCache  # noqa: E402
from astrodash.config import archive_dirs, load_config  # noqa: E402
from astrodash.diagnostics import overrides  # noqa: E402
from astrodash.frames import canonical_filter, parse_time  # noqa: E402
from astrodash.library import Library  # noqa: E402
from astrodash.scanner import Scanner  # noqa: E402

MODELS = ("flat", "noise", "noise+ext", "forecast", "recent")
RECENT_DAYS = 21          # the "recent" sky: the same filter's measured sky over this many days (any target)
RECENT_MIN_SUBS = 6
DETECT_Z = 5.0            # a night's contrast must be this many standard errors (between its subs) above zero …
DETECT_CV = 0.3           # … and a target's subs, within a night, must agree on it to this (median coefficient of variation)


# ---------------------------------------------------------------------------- measuring

def snapshot(out: Path) -> Path:
    """A consistent copy of the dashboard database (the live one is opened read-only)."""
    dst = out / "astrodash.db"
    src = sqlite3.connect(f"file:{(ROOT / 'var' / 'astrodash.db').as_posix()}?mode=ro", uri=True)
    target = sqlite3.connect(dst)
    src.backup(target)
    src.close()
    target.close()
    return dst


def load(db: Path):
    cfg = load_config()
    cfg.db_path = db
    cache = HeaderCache(db)
    cfg.archive_roots = archive_dirs(cache.get_json("settings"))
    scan = Scanner(cfg.data_root, cache, cfg.scan_workers, lambda: cfg.archive_roots).scan()
    lib = Library(scan, cfg, cache.dismissals(), cache.ignored_sessions())
    return cfg, cache, lib


def diag_frames(cfg, cache, svc: MatchService) -> tuple[dict[str, dict[str, Any]], dict[tuple, float]]:
    """Per light (absolute path): its Diagnostics record; and the kept seconds per (revision, night, filter, rel)."""
    by_path: dict[str, dict[str, Any]] = {}
    kept: dict[tuple, float] = defaultdict(float)
    for row in cache.diagnostic_summaries():
        stored = cache.diagnostic(row["revisionId"], row["session"])
        if not stored:
            continue
        for group in overrides.apply(stored["result"]).get("lights", []):
            for fr in group.get("frames", []):
                if not fr.get("path"):
                    continue
                filt = canonical_filter(fr.get("filter_name"), cfg.filter_aliases)
                by_path[svc._abs(fr["path"])] = {**fr, "rel": fr["path"], "revisionId": row["revisionId"],
                                                 "night": row["session"], "filter": filt}
                if not fr.get("rejected") and fr.get("exptime"):
                    kept[(row["revisionId"], row["session"], filt, fr["path"])] += float(fr["exptime"])
    return by_path, kept


def measure(cfg, cache, lib) -> tuple[list[dict[str, Any]], dict[tuple, float]]:
    """Every sampled sub Match has measured: contrast, noise, exposure, sky, conditions."""
    svc = MatchService(cfg, cache, lambda: lib)
    diag, kept_s = diag_frames(cfg, cache, svc)
    panels = svc._panel_of(lib)
    hours: dict[tuple, float] = defaultdict(float)     # (rev, panel, filter, night) → kept hours
    for (rev, night, filt, rel), s in kept_s.items():
        hours[(rev, panels.get(rel), filt, night)] += s / 3600
    subs: list[dict[str, Any]] = []
    for rev_id, panel, fs in calibrated_frames(cache, lib, svc, diag):
        mf = match.mask_filter(fs)
        masks = masks_for(fs, mf)
        for f, m in zip(fs, masks):
            d = f["diag"]
            header = lib.light_headers.get(d["rel"]) or {}
            session = lib.session(rev_id, f["night"]) or {}
            t = parse_time(d.get("obs_time")) or parse_time(header.get("DATE-OBS"))
            if t is not None and t.tzinfo is None:
                t = t.replace(tzinfo=timezone.utc)
            gi = cfg.gain_ignored(header.get("READOUTM"))
            subs.append({
                "id": f"{len(subs)}", "rev": rev_id, "panel": panel, "filter": f["filter"], "night": f["night"],
                "maskFilter": mf, "exptime": f["exptime"], "noise": f["noise"], "scale": f["scale"],
                "contrast": match.contrast(f["img"], m) if m is not None else None,
                "sky": (d.get("background_median") or 0) - f["pedestal"],
                "altitude": d.get("altitude_deg"),
                "time": t.astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if t else None,
                "ra": _num(header.get("RA")), "dec": _num(header.get("DEC")),
                "lat": (session.get("site") or [None, None])[0], "lon": (session.get("site") or [None, None])[1],
                "camera": "|".join(str(x) for x in (header.get("INSTRUME"), header.get("READOUTM"),
                                                   None if gi else header.get("GAIN"))),
            })
    return subs, hours


def calibrated_frames(cache, lib, svc: MatchService, diag: dict[str, dict[str, Any]]):
    """Per revision and mosaic panel: Match's sampled lights, binned, flat-fielded and gradient-removed as Match
    measures them, each with its Diagnostics record ("diag"). Yields (revision, panel, frames)."""
    stamps = svc._stamps(cache.diagnostic_summaries())
    for rev_id, rev in lib.revisions.items():
        plan = svc._plan(lib, rev, stamps)
        known = cache.match_frames([f["path"] for f in plan["lights"]] + list(plan["flats"]))
        by_panel: dict[str | None, list[dict[str, Any]]] = defaultdict(list)
        for f in plan["lights"]:
            raw, flat = known.get(f["path"]), known.get(f["flat"]) if f["flat"] else None
            if not raw or raw[1] is None or not flat or flat[1] is None or f["pedestal"] is None:
                continue
            img_raw, img_flat = match.from_bytes(raw[1]), match.from_bytes(flat[1])
            if img_raw.shape != img_flat.shape or f["path"] not in diag:
                continue
            by_panel[f["panel"]].append({**f, "img": match.calibrated(img_raw, img_flat, f["pedestal"], f["flipped"]),
                                         "diag": diag[f["path"]]})
        for panel, fs in by_panel.items():
            yield rev_id, panel, fs


def masks_for(fs: list[dict[str, Any]], mask_filter: str) -> list[match.Mask | None]:
    """The mask each sub is measured in. Frames of the mask filter: from that filter's other nights (or, with one
    night only, the other half of its frames, as Match does); the other filters: from all the mask filter's frames
    (their own noise played no part in it)."""
    own = [f for f in fs if f["filter"] == mask_filter]
    full = match.target_mask(np.median([f["img"] for f in own], axis=0))
    nights = {f["night"] for f in own}
    loo: dict[str, match.Mask] = {}
    if len(nights) >= 2:
        for n in nights:
            others = [f["img"] for f in own if f["night"] != n]
            loo[n] = match.target_mask(np.median(others, axis=0)) if len(others) >= 2 else None
    _, halves = match.cross_masks([f["img"] for f in own])
    half_of = {id(f): h for f, h in zip(own, halves)}
    out = []
    for f in fs:
        if f["filter"] != mask_filter:
            out.append(full)
        else:
            out.append(loo.get(f["night"]) or half_of[id(f)])
    return out


def _num(v: Any) -> float | None:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def sky_forecast(subs: list[dict[str, Any]], out: Path, engine: str) -> dict[str, Any]:
    rows = [{k: s[k] for k in ("id", "time", "ra", "dec", "lat", "lon", "filter", "altitude")}
            for s in subs if s["time"] and s["ra"] is not None and s["dec"] is not None and s["lat"] is not None
            and s["altitude"] is not None]
    (out / "subs-sky-in.json").write_text(json.dumps(rows), encoding="utf-8")
    import os
    env = {**os.environ, "ASTRODASH_ENGINE_URL": engine}
    subprocess.run(["node", "--import", "tsx", "scripts/snr-sky.ts", str(out / "subs-sky-in.json"),
                    str(out / "subs-sky-out.json")], cwd=ROOT / "web", check=True, env=env, shell=sys.platform == "win32")
    return json.loads((out / "subs-sky-out.json").read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------- the models

def per_sub(subs: list[dict[str, Any]], sky: dict[str, Any]) -> list[dict[str, Any]]:
    """In electrons: g by photon transfer (median per camera setting), the target's contrast rate s = C·g/t (e⁻/s),
    the noise variance σe² = (σ·g)², q = C²/σ² (per sub) and its rate per hour."""
    gains: dict[str, list[float]] = defaultdict(list)
    for s in subs:
        if s["sky"] > 0 and s["noise"] > 0:
            gains[s["camera"]].append(s["sky"] / s["noise"] ** 2)
    g_of = {k: statistics.median(v) for k, v in gains.items()}
    out = []
    for s in subs:
        g = g_of.get(s["camera"])
        if not g or s["contrast"] is None or s["noise"] <= 0:
            continue
        c = max(0.0, s["contrast"])
        fc = sky.get(s["id"])
        out.append({**s, "g": g, "s": c * g / s["exptime"], "var": (s["noise"] * g) ** 2,
                    "q": (c / s["noise"]) ** 2, "qh": (c / s["noise"]) ** 2 * 3600 / s["exptime"],
                    "ext": fc["extinction"] if fc else None, "skyModel": fc["sky"] if fc else None,
                    "moon": fc["moon"] if fc else None,
                    # the model's moonlit sky over its dark sky: what the moon multiplies this sub's sky by
                    "moonMult": fc["sky"] / fc["dark"] if fc and fc["dark"] > 0 else None,
                    "date": s["night"].replace("NIGHT_", "")})
    add_recent(out)
    return out


def _day(date: str) -> int:
    from datetime import date as d

    return d.fromisoformat(date[:10]).toordinal()


def add_recent(rows: list[dict[str, Any]]) -> None:
    """The sky each sub would be forecast from your recent measurements: the same filter's moonless-equivalent sky
    (measured noise variance per second and per arcsec², the model's moon share taken off) over the RECENT_DAYS
    before its night (`recentEarlier`), or around it (`recentOthers`), never from its own night (any target), times
    the model's moon factor for the sub. Per arcsec² so a different optic doesn't read as a different sky."""
    hist: dict[str, list[tuple[int, float]]] = defaultdict(list)
    for r in rows:
        if r["moonMult"] and r["scale"]:
            hist[r["filter"]].append((_day(r["date"]), r["var"] / r["exptime"] / r["scale"] ** 2 / r["moonMult"]))
    cache: dict[tuple, float | None] = {}
    for r in rows:
        for mode in ("earlier", "others"):
            key = (r["filter"], r["date"], mode)
            if key not in cache:
                d0 = _day(r["date"])
                if mode == "earlier":
                    vals = [v for d, v in hist[r["filter"]] if d0 - RECENT_DAYS <= d < d0]
                else:
                    vals = [v for d, v in hist[r["filter"]] if abs(d - d0) <= RECENT_DAYS and d != d0]
                cache[key] = statistics.median(vals) if len(vals) >= RECENT_MIN_SUBS else None
            dark = cache[key]
            r[f"recent{mode.capitalize()}"] = (dark * r["scale"] ** 2 * r["moonMult"]
                                               if dark and r["scale"] and r["moonMult"] else None)


def nights_of(rows: list[dict[str, Any]], hours: dict[tuple, float]) -> dict[tuple, dict[str, dict[str, Any]]]:
    """Per unit (rev, panel, filter): per night, its subs' means."""
    units: dict[tuple, dict[str, list[dict[str, Any]]]] = defaultdict(lambda: defaultdict(list))
    for r in rows:
        units[(r["rev"], r["panel"], r["filter"])][r["night"]].append(r)
    out: dict[tuple, dict[str, dict[str, Any]]] = {}
    for unit, nights in units.items():
        if len(nights) < 2:
            continue
        per: dict[str, dict[str, Any]] = {}
        for n, rs in nights.items():
            qh = [r["qh"] for r in rs]
            has_model = all(r["skyModel"] and r["ext"] for r in rs)
            c = [r["contrast"] for r in rs]
            sd = float(np.std(c, ddof=1)) if len(c) >= 3 else None
            recent: dict[str, dict[str, float | None]] = {}
            for mode in ("earlier", "others"):
                e = [r[f"recent{mode.capitalize()}"] for r in rs]
                ok = has_model and all(e)
                recent[mode] = {
                    "rho": float(np.median([r["var"] / (r["exptime"] * x) for r, x in zip(rs, e)])) if ok else None,
                    "km": float(np.mean([3600 * r["ext"] ** 2 / x for r, x in zip(rs, e)])) if ok else None,
                }
            per[n] = {
                "recent": recent,
                # Is the target there at all? Its contrast against the spread of its subs' contrasts.
                "z": (float(np.mean(c)) / (sd / math.sqrt(len(c))) if sd else math.inf) if sd is not None else None,
                "cv": sd / abs(float(np.mean(c))) if sd is not None and np.mean(c) != 0 else None,
                "n": len(rs), "qh": float(np.mean(qh)),
                "se": float(np.std(qh, ddof=1) / math.sqrt(len(rs)) / max(np.mean(qh), 1e-12)) if len(rs) > 1 else None,
                "s": float(np.mean([r["s"] for r in rs])),
                "s0": float(np.mean([r["s"] / r["ext"] for r in rs])) if has_model else None,
                # what turns a signal rate into q per hour: 3600 · t / σe² (and with extinction ε², and from the model)
                "k": float(np.mean([3600 * r["exptime"] / r["var"] for r in rs])),
                "kx": float(np.mean([3600 * r["exptime"] * r["ext"] ** 2 / r["var"] for r in rs])) if has_model else None,
                "rho": float(np.median([r["var"] / (r["exptime"] * r["skyModel"]) for r in rs])) if has_model else None,
                "km": float(np.mean([3600 * r["ext"] ** 2 / r["skyModel"] for r in rs])) if has_model else None,
                "moonShare": float(np.mean([r["moon"] / r["skyModel"] for r in rs])) if has_model else None,
                "hours": hours.get((unit[0], unit[1], unit[2], n), 0.0),
                "date": n.replace("NIGHT_", ""),
            }
        out[unit] = per
    return out


def predict(per: dict[str, dict[str, Any]], held: str, others: list[str], mode: str) -> dict[str, float | None]:
    o = [per[n] for n in others]
    h = per[held]
    pred: dict[str, float | None] = {m: None for m in MODELS}
    if not o:
        return pred
    pred["flat"] = float(np.mean([x["qh"] for x in o]))
    s = float(np.mean([x["s"] for x in o]))
    pred["noise"] = s ** 2 * h["k"]
    if h["kx"] is not None and all(x["s0"] is not None for x in o):
        s0 = float(np.mean([x["s0"] for x in o]))
        pred["noise+ext"] = s0 ** 2 * h["kx"]
        if h["km"] is not None and all(x["rho"] is not None for x in o):
            rho = float(np.median([x["rho"] for x in o]))
            pred["forecast"] = s0 ** 2 * h["km"] / rho
        # The same, the sky from your recent measurements instead of the SQM model (anchored the same way: this
        # target's noise against the recent sky on its other nights, which takes its usual part of the sky in).
        rk = h["recent"][mode]["km"]
        rhos = [x["recent"][mode]["rho"] for x in o if x["recent"][mode]["rho"] is not None]
        if rk is not None and rhos:
            pred["recent"] = s0 ** 2 * rk / float(np.median(rhos))
    return pred


def measurable(per: dict[str, dict[str, Any]]) -> bool:
    """The target stands out of the gradient's residue in this filter: its subs agree on its contrast."""
    cvs = [x["cv"] for x in per.values() if x["cv"] is not None]
    return bool(cvs) and statistics.median(cvs) <= DETECT_CV


def night_ok(x: dict[str, Any]) -> bool:
    return x["z"] is not None and x["z"] >= DETECT_Z


def evaluate(units: dict[tuple, dict[str, dict[str, Any]]]) -> list[dict[str, Any]]:
    """One row per held-out night, both ways: from all other nights, and from the earlier ones only. Only targets
    measurable in the filter, and nights whose contrast is measured (night_ok), on both sides."""
    rows = []
    for unit, per_all in units.items():
        if not measurable(per_all):
            continue
        per = {n: x for n, x in per_all.items() if night_ok(x)}
        order = sorted(per, key=lambda n: per[n]["date"])
        for i, n in enumerate(order):
            for mode, others in (("others", [m for m in order if m != n]), ("earlier", order[:i])):
                if not others:
                    continue
                p = predict(per, n, others, mode)
                q_before = sum(per[m]["qh"] * per[m]["hours"] for m in others) if mode == "earlier" else None
                rows.append({"rev": unit[0], "panel": unit[1], "filter": unit[2], "night": n, "mode": mode,
                             "measured": per[n]["qh"], "se": per[n]["se"], "subs": per[n]["n"], "hours": per[n]["hours"],
                             "moonShare": per[n]["moonShare"], "qBefore": q_before, "pred": p})
    return rows


# ---------------------------------------------------------------------------- the report

def pct(x: float) -> str:
    return f"{100 * x:+.0f} %" if x < 0 else f"{100 * x:.0f} %"


def summary(rows: list[dict[str, Any]], mode: str, key=None) -> list[str]:
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in rows:
        if r["mode"] == mode:
            groups[key(r) if key else "all"].append(r)
    lines = []
    for g in sorted(groups):
        rs = groups[g]
        cells = []
        for m in MODELS:
            e = [math.log(r["measured"] / r["pred"][m]) for r in rs if r["pred"][m] and r["measured"] > 0]
            if not e:
                cells.append(f"{m:>10}: {'—':>24}")
                continue
            typ = math.exp(statistics.median([abs(x) for x in e])) - 1
            p90 = math.exp(float(np.percentile([abs(x) for x in e], 90))) - 1
            bias = math.exp(statistics.median(e)) - 1
            cells.append(f"{m:>10}: ±{100 * typ:4.0f} % (P90 {100 * p90:4.0f} %, bias {pct(bias):>6})")
        floor = [r["se"] for r in rs if r["se"] is not None]
        lines.append(f"  {g:<12} {len(rs):>4} nights | " + " | ".join(cells)
                     + (f" | sampling ±{100 * statistics.median(floor):.0f} %" if floor else ""))
    return lines


def gain_errors(rows: list[dict[str, Any]], model: str) -> list[float]:
    """Chronological rows: the SNR gain the night was predicted to bring vs the gain it brought (percentage points)."""
    out = []
    for r in rows:
        if r["mode"] != "earlier" or not r["qBefore"] or not r["hours"] or not r["pred"][model]:
            continue
        before = math.sqrt(r["qBefore"])
        actual = math.sqrt(r["qBefore"] + r["measured"] * r["hours"]) / before - 1
        predicted = math.sqrt(r["qBefore"] + r["pred"][model] * r["hours"]) / before - 1
        out.append(100 * (predicted - actual))
    return out


def projections(units: dict[tuple, dict[str, dict[str, Any]]], first: int) -> list[dict[str, Any]]:
    """A target's final SNR projected from its first nights by the dashboard's own code (match.snr_stats and
    match.project), given the good hours shot after them: the projection, its range and what was measured."""
    out = []
    for unit, per in units.items():
        if not measurable(per):
            continue
        order = sorted((n for n in per if per[n]["hours"] > 0), key=lambda n: per[n]["date"])
        if len(order) <= first:
            continue
        known = [{"rate": per[n]["qh"], "se": (per[n]["se"] or match.SAMPLE_SE) * per[n]["qh"], "cv": per[n]["cv"],
                  "hours": per[n]["hours"]} for n in order[:first]]
        st = match.snr_stats(known)
        if st is None or st["rate"] <= 0:
            continue
        later = sum(per[n]["hours"] for n in order[first:])
        actual = math.sqrt(sum(per[n]["qh"] * per[n]["hours"] for n in order))
        p = match.project(st, later)
        out.append({"unit": unit, "actual": actual, **p, "later": later})
    return out


def projection_lines(units: dict[tuple, dict[str, dict[str, Any]]]) -> list[str]:
    lines = ["", "Final SNR projected from a target's first nights (the dashboard's own code), and how often what was "
             f"measured fell in its range (meant to be 80 %; night spread {match.NIGHT_SIGMA}, worth "
             f"{match.NIGHT_SIGMA_WEIGHT} nights):"]
    for first in (1, 2, 3):
        ps = projections(units, first)
        if not ps:
            continue
        err = [abs(p["snr"] / p["actual"] - 1) for p in ps]
        inside = sum(p["low"] <= p["actual"] <= p["high"] for p in ps)
        below = sum(p["actual"] < p["low"] for p in ps)
        width = statistics.median([(p["high"] - p["low"]) / 2 / p["snr"] for p in ps])
        lines.append(f"  from {first} night{'s' if first > 1 else ' '}: typical error ±{100 * statistics.median(err):.0f} %, "
                     f"P90 {100 * float(np.percentile(err, 90)):.0f} %; range ±{100 * width:.0f} % (median), holds the "
                     f"measured SNR {100 * inside / len(ps):.0f} % of the time ({below} below it, "
                     f"{len(ps) - inside - below} above; {len(ps)} target × filter)")
    return lines


def report(rows: list[dict[str, Any]], units: dict, subs: list, measured: list) -> str:
    lines = [f"Subs measured: {len(measured)} of {len(subs)} sampled (Match's frames), "
             f"{len(units)} target × panel × filter with ≥ 2 nights, {sum(len(u) for u in units.values())} nights."]
    faint = [u for u, per in units.items() if not measurable(per)]
    thin = sum(1 for u, per in units.items() if measurable(per) for x in per.values() if not night_ok(x))
    lines.append(f"Not measurable (the target no brighter than the gradient's residue; subs disagree on its contrast by "
                 f"more than {100 * DETECT_CV:.0f} %): {len(faint)}: "
                 + ", ".join(f"{u[0][:24]}{' ' + str(u[1]) if u[1] else ''} {u[2]}" for u in sorted(faint, key=str)))
    lines.append(f"Nights left out of measurable targets (fewer than 3 sampled subs, or contrast under "
                 f"{DETECT_Z:g} standard errors): {thin}.")
    lines.append("")
    lines.append("Quality per hour of a hidden night: typical error (median |error|), 90th percentile, bias (median).")
    lines.append("'sampling' is the error from measuring a night on its few sampled subs alone (the floor).")
    for mode, title in (("others", "Predicted from all the other nights"), ("earlier", "Predicted from earlier nights only (a real forecast)")):
        lines += ["", title, *summary(rows, mode), "  by filter:", *summary(rows, mode, lambda r: r["filter"])]
        lines += ["  moon:", *summary(rows, mode, lambda r: "moon <10 %" if (r["moonShare"] or 0) < 0.1 else "moon ≥10 %")]
    lines += ["", "What you would see: the SNR gain a night brings, predicted vs actual (earlier nights only),"
              " in percentage points of SNR:"]
    for m in MODELS:
        e = gain_errors(rows, m)
        if e:
            lines.append(f"  {m:>10}: median |error| {statistics.median([abs(x) for x in e]):.1f} pts, "
                         f"P90 {float(np.percentile([abs(x) for x in e], 90)):.1f} pts ({len(e)} nights)")
    lines += projection_lines(units)
    for model in ("forecast", "recent"):
        lines += ["", f"Worst predictions (earlier nights only, '{model}' model):"]
        worst = sorted((r for r in rows if r["mode"] == "earlier" and r["pred"][model]),
                       key=lambda r: -abs(math.log(r["measured"] / r["pred"][model])) if r["measured"] > 0 else 0)[:10]
        for r in worst:
            lines.append(f"  {r['rev'][:30]:<30} {r['panel'] or '':<2} {r['filter']} {r['night']}: measured "
                         f"{r['measured']:.3g}/h, {model} {r['pred'][model]:.3g}/h, noise {r['pred']['noise']:.3g}/h, "
                         f"flat {r['pred']['flat']:.3g}/h, moon {100 * (r['moonShare'] or 0):.0f} % of the sky")
    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", type=Path, required=True, help="a folder for the database copy and the results")
    ap.add_argument("--engine", default="http://127.0.0.1:3007", help="the running engine (GET only), for the sky model")
    a = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    a.out.mkdir(parents=True, exist_ok=True)
    print("copying the database…", flush=True)
    db = snapshot(a.out)
    print("loading the library (headers, read-only)…", flush=True)
    cfg, cache, lib = load(db)
    print("measuring the sampled subs…", flush=True)
    subs, hours = measure(cfg, cache, lib)
    print(f"{len(subs)} subs; the planner's sky forecast for each…", flush=True)
    sky = sky_forecast(subs, a.out, a.engine)
    measured = per_sub(subs, sky)
    units = nights_of(measured, hours)
    rows = evaluate(units)
    (a.out / "rows.json").write_text(json.dumps(rows, default=str), encoding="utf-8")
    (a.out / "subs.json").write_text(json.dumps(measured, default=str), encoding="utf-8")
    (a.out / "units.json").write_text(json.dumps([[list(u), per] for u, per in units.items()], default=str), encoding="utf-8")
    text = report(rows, units, subs, measured)
    (a.out / "report.txt").write_text(text, encoding="utf-8")
    print(text)


if __name__ == "__main__":
    main()
