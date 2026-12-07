"""Match: how much signal a target gathers per hour in each filter, measured from its own subs.

A goal can say "as good as <reference target> in this filter". The hours that takes are the
reference's quality divided by this target's quality per hour, both measured the same way:

* each kept light (a sample per night and filter) is binned BIN×BIN over a central square
  (median, so stars vanish), the bias pedestal is taken off and it is divided by the night's
  flat for that filter, binned the same way (vignetting would otherwise read as nebula);
* a plane fitted to the darkest pixels is subtracted (the light-pollution gradient, what a
  background extraction removes before you judge an image);
* one mask per target (and mosaic panel): the bright part of the median stack of the filter
  that shows the target most clearly, so faint OIII is measured where Hα shows the nebula;
* contrast C = mean(mask) − mean(darkest half outside it), in ADU; noise σ = the frame's
  per-pixel background noise (astro-eval's noise_mad); quality q = (C/σ)², which adds up over
  subs like SNR² and does not depend on the gain or the sub length per hour. So the stack's
  SNR is √(Σ q), and more hours at the same rate project it (snr_stats, project, hours_to).

Frames after a meridian flip (PIERSIDE West) are turned 180° after the flat (the flat follows
the camera, the nebula follows the sky). Read-only: frames are only opened.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import numpy as np

BIN = 24                 # 3856×2180, 80 % square crop → 72×72
CROP = 0.8               # side of the central square, as a fraction of the short side
PLANE_FRACTION = 0.3     # the plane is fitted to the darkest 30 % (three passes)
MASK_SIGMA = 3.0         # mask: above the dark floor by this many binned noise σ …
MASK_MIN, MASK_MAX = 0.02, 0.4   # … but at least 2 % and at most 40 % of the square


def bin_image(img: np.ndarray, b: int = BIN, crop: float = CROP) -> np.ndarray:
    h, w = img.shape
    s = int(min(h, w) * crop) // b * b
    if s < b * 8:
        raise ValueError(f"image too small ({w}×{h})")
    y0, x0 = (h - s) // 2, (w - s) // 2
    a = img[y0:y0 + s, x0:x0 + s].reshape(s // b, b, s // b, b).transpose(0, 2, 1, 3).reshape(s // b, s // b, b * b)
    return np.median(a, axis=2).astype(np.float32)


def _load(path: str) -> np.ndarray:
    from .preview import _load as load

    return load(Path(path))


def measure_frame(path: str) -> tuple[str, bytes | None, str | None]:
    """A light, binned (raw ADU). Runs in a worker process."""
    try:
        return path, bin_image(_load(path)).tobytes(), None
    except Exception as exc:  # noqa: BLE001 — an unreadable frame is recorded, not retried
        return path, None, f"{type(exc).__name__}: {exc}"


def measure_flat(key: str, paths: list[str], pedestal: float) -> tuple[str, bytes | None, str | None]:
    """A night's flats for one filter: median of the binned frames, pedestal off, normalised to 1."""
    try:
        stack = np.median([bin_image(_load(p)) - pedestal for p in paths], axis=0)
        med = float(np.median(stack))
        if med <= 0:
            raise ValueError("flat level at or below the pedestal")
        return key, (stack / med).astype(np.float32).tobytes(), None
    except Exception as exc:  # noqa: BLE001
        return key, None, f"{type(exc).__name__}: {exc}"


def flat_key(paths: list[str], pedestal: float) -> str:
    h = hashlib.sha1(("|".join(sorted(paths)) + f"|{pedestal}").encode()).hexdigest()[:16]
    return f"flat:{h}"


def from_bytes(data: bytes) -> np.ndarray:
    a = np.frombuffer(data, dtype=np.float32)
    n = int(round(len(a) ** 0.5))
    return a.reshape(n, n)


def remove_plane(img: np.ndarray) -> np.ndarray:
    n = img.shape[0]
    yy, xx = (np.mgrid[0:n, 0:n] + 0.5) / n - 0.5
    sel = img <= np.percentile(img, PLANE_FRACTION * 100)
    model = np.zeros_like(img)
    for _ in range(3):
        a = np.c_[np.ones(int(sel.sum())), xx[sel], yy[sel]]
        coef, *_ = np.linalg.lstsq(a, img[sel], rcond=None)
        model = coef[0] + coef[1] * xx + coef[2] * yy
        resid = img - model
        sel = resid <= np.percentile(resid, PLANE_FRACTION * 100)
    return (img - model).astype(np.float32)


def calibrated(raw: np.ndarray, flat: np.ndarray, pedestal: float, flipped: bool) -> np.ndarray:
    img = remove_plane((raw - pedestal) / np.maximum(flat, 0.05))
    return np.rot90(img, 2) if flipped else img


def _pixel_noise(img: np.ndarray) -> float:
    """Noise of a binned image, from neighbour differences (insensitive to smooth structure)."""
    d = np.diff(img, axis=1).ravel()
    return float(1.4826 * np.median(np.abs(d - np.median(d))) / np.sqrt(2))


Mask = tuple[np.ndarray, np.ndarray]


def target_mask(stack: np.ndarray) -> Mask:
    """(nebula, background): the stack's bright part and the darker half of the rest.

    Both regions come from the stack, never from the frame being measured, so a frame's own
    noise does not pick its brightest or darkest pixels (that would read as contrast).
    """
    floor = np.percentile(stack, 5)
    thr = floor + MASK_SIGMA * _pixel_noise(stack)
    frac = float((stack > thr).mean())
    if frac > MASK_MAX:
        thr = np.percentile(stack, 100 * (1 - MASK_MAX))
    elif frac < MASK_MIN:
        thr = np.percentile(stack, 100 * (1 - MASK_MIN))
    nebula = stack > thr
    rest = stack[~nebula]
    background = ~nebula & (stack <= np.median(rest))
    return nebula, background


def structure(stack: np.ndarray) -> float:
    """How clearly a stack shows the target: its bright end over its pixel noise."""
    noise = _pixel_noise(stack)
    return float((np.percentile(stack, 95) - np.percentile(stack, 50)) / noise) if noise > 0 else 0.0


def mask_filter(frames: list[dict[str, Any]]) -> str:
    """The filter whose stack shows the target most clearly (usually Hα, or L for a galaxy)."""
    by: dict[str, list[np.ndarray]] = {}
    for f in frames:
        by.setdefault(f["filter"], []).append(f["img"])
    return max(by, key=lambda k: structure(np.median(by[k], axis=0)) if len(by[k]) >= 2 else 0.0)


def cross_masks(imgs: list[np.ndarray]) -> tuple[Mask, list[Mask]]:
    """The target's mask from all these frames, and one per frame from the other half only.

    The frames a mask is built from are measured with the mask of the other half (even/odd),
    so no frame is measured on regions its own noise helped choose.
    """
    full = target_mask(np.median(imgs, axis=0))
    if len(imgs) < 2:
        return full, [full] * len(imgs)
    even = target_mask(np.median(imgs[0::2], axis=0))
    odd = target_mask(np.median(imgs[1::2], axis=0))
    return full, [odd if i % 2 == 0 else even for i in range(len(imgs))]


def own_masks(frames: list[dict[str, Any]]) -> list[Mask]:
    """A filter's own mask for each of its frames ({night, img}), always from other frames: from the filter's other
    nights, or with one night only from the other half of its frames (cross_masks). So a frame's noise never picks
    its own regions, and a night's gradient residue cannot confirm itself."""
    nights = {f["night"] for f in frames}
    if len(nights) >= 2:
        by_night: dict[str, Mask | None] = {}
        for n in nights:
            others = [f["img"] for f in frames if f["night"] != n]
            by_night[n] = target_mask(np.median(others, axis=0)) if len(others) >= 2 else None
        if all(by_night.values()):
            return [by_night[f["night"]] for f in frames]  # type: ignore[misc]
    return cross_masks([f["img"] for f in frames])[1]


def contrast(img: np.ndarray, mask: Mask) -> float:
    nebula, background = mask
    return float(img[nebula].mean() - img[background].mean())


def quality_per_hour(c: float, noise: float, exptime: float) -> float:
    """(C/σ)² of one sub, scaled to an hour of such subs."""
    if noise <= 0 or exptime <= 0:
        return 0.0
    return max(0.0, c) ** 2 / noise ** 2 * 3600.0 / exptime


OUTLINE_FILTERS = ("H", "O", "S")   # emission lines: their nebula can lie outside the clearest filter's
OUTLINE_MIN_FRAMES = 4


def summarize(frames: list[dict[str, Any]], mask_filter: str) -> dict[str, dict[str, Any]]:
    """frames: {filter, night, img (calibrated, oriented), noise, exptime} → per filter.

    The mask comes from `mask_filter`'s frames (cross masks for those, the full one for the rest). An emission line
    other than the mask filter is also measured in its own outline (own_masks: "perNightOwn"), because its nebula
    can lie elsewhere (WR 134's OIII arc); that outline can also follow star density or gradient residue, so it only
    widens the range (snr_stats' caller), it never replaces the measurement.
    """
    by: dict[str, list[dict[str, Any]]] = {}
    for f in frames:
        by.setdefault(f["filter"], []).append(f)
    full, own = cross_masks([f["img"] for f in by[mask_filter]])
    out: dict[str, dict[str, Any]] = {}
    for filt, fs in by.items():
        masks = own if filt == mask_filter else [full] * len(fs)
        qs, per_night = _measured(fs, masks)
        out[filt] = {
            "qPerHour": round(float(np.mean(qs)), 5),
            "spread": round(float(np.std(qs) / np.mean(qs)), 3) if np.mean(qs) > 0 and len(qs) > 1 else None,
            "frames": len(fs),
            "nights": len(per_night),
            "perNight": per_night,
        }
        if filt != mask_filter and filt in OUTLINE_FILTERS and len(fs) >= OUTLINE_MIN_FRAMES:
            out[filt]["perNightOwn"] = _measured(fs, own_masks(fs))[1]
    return out


def _measured(fs: list[dict[str, Any]], masks: list[Mask]) -> tuple[list[float], dict[str, dict[str, Any]]]:
    """Each frame's quality per hour in its mask, and per night (night_quality)."""
    cs = [contrast(f["img"], m) for f, m in zip(fs, masks)]
    qs = [quality_per_hour(c, f["noise"], f["exptime"]) for f, c in zip(fs, cs)]
    per_night: dict[str, list[tuple[float, float]]] = {}
    for f, c, q in zip(fs, cs, qs):
        per_night.setdefault(f["night"], []).append((q, c))
    return qs, {n: night_quality(v) for n, v in per_night.items()}


# --------------------------------------------------------------------------- SNR so far, and after more hours
#
# q adds up over subs like SNR², so a stack's SNR is √(Σ q) over its subs: the nebula's mean
# contrast over one pixel's noise, at this pixel scale (one yardstick, not PixInsight's SNR).
# Only a sample of each night's subs is measured, so a night counts as its rate × its good hours.
# Hours not measured (a night not analysed yet) count at the target's average rate. The ranges
# (10th–90th percentile) come from the sampling and from how much a target's nights differ;
# engine/scripts/validate_snr.py checks them against your nights (2026-12-06).

SNR_Z = 1.2816           # the ranges are the 10th–90th percentile
NIGHT_SIGMA = 0.40       # how much a night's quality per hour differs from the target's average (log), before its own nights say
NIGHT_SIGMA_WEIGHT = 3   # … worth this many nights of its own
SAMPLE_SE = 0.25         # relative error of a night measured on a single sub
DETECT_CV = 0.3          # measurable: the subs of a night agree on the nebula's contrast to this (median over nights)
OUTLINE_TOLERANCE = 1.25 # the two outlines' quality may differ by this before the range covers both


def night_quality(subs: list[tuple[float, float]]) -> dict[str, Any]:
    """A night's sampled subs [(quality per hour, contrast)] → its rate, the rate's standard error, and how
    much its subs agree on the contrast (cv; None under 3 subs)."""
    qs = np.array([q for q, _ in subs], float)
    cs = np.array([c for _, c in subs], float)
    rate = float(qs.mean())
    se = float(qs.std(ddof=1) / np.sqrt(len(qs))) if len(qs) > 1 else rate * SAMPLE_SE
    cv = float(cs.std(ddof=1) / abs(cs.mean())) if len(cs) >= 3 and cs.mean() != 0 else None
    return {"rate": round(rate, 6), "se": round(se, 6), "subs": len(subs), "cv": round(cv, 4) if cv is not None else None}


def snr_stats(nights: list[dict[str, Any]], unmeasured_hours: float = 0.0) -> dict[str, Any] | None:
    """SNR so far of one field in one filter. nights: [{rate, se, cv, hours}] (the measured nights, hours = good
    hours); unmeasured_hours: good hours of nights without a measurement. None without a measured night."""
    nights = [n for n in nights if n["hours"] > 0]
    if not nights:
        return None
    hours = sum(n["hours"] for n in nights)
    q_meas = sum(n["rate"] * n["hours"] for n in nights)
    rate = q_meas / hours
    logs = [np.log(n["rate"]) for n in nights if n["rate"] > 0]
    own = float(np.var(logs, ddof=1)) if len(logs) >= 2 else 0.0
    sigma = float(np.sqrt((NIGHT_SIGMA_WEIGHT * NIGHT_SIGMA ** 2 + (len(logs) - 1) * own) / (NIGHT_SIGMA_WEIGHT + max(0, len(logs) - 1))))
    cvs = [n["cv"] for n in nights if n.get("cv") is not None]
    cv = float(np.median(cvs)) if cvs else None
    st = {
        "rate": rate, "sigma": sigma, "nights": len(nights), "hours": hours, "hoursPerNight": hours / len(nights),
        "unmeasuredHours": unmeasured_hours, "qMeasured": q_meas,
        "qSampling": float(np.sqrt(sum((n["se"] * n["hours"]) ** 2 for n in nights))),
        "cv": cv, "measurable": cv is None or cv <= DETECT_CV,
    }
    now = project(st, 0.0)
    return {**st, "snr": now["snr"], "low": now["low"], "high": now["high"], "q": now["q"]}


def _future_sigma(st: dict[str, Any], hours: float) -> float:
    """Log spread of the mean rate over `hours` still to come: their own nights differ, and the average they are
    predicted from is known from a few nights only."""
    k = max(1.0, hours / st["hoursPerNight"])
    return st["sigma"] * float(np.sqrt(1.0 / k + 1.0 / st["nights"]))


def project(st: dict[str, Any], extra_hours: float) -> dict[str, float]:
    """SNR with `extra_hours` more good hours (and the unmeasured ones) at the target's average rate, and its range:
    the sampling of the measured nights and the spread of the nights to come, combined as independent."""
    later = st["unmeasuredHours"] + max(0.0, extra_hours)
    q = st["qMeasured"] + st["rate"] * later
    sf = SNR_Z * _future_sigma(st, later) if later > 0 else 0.0
    samp = SNR_Z * st["qSampling"]
    lo = q - float(np.hypot(samp, st["rate"] * later * (1 - np.exp(-sf))))
    hi = q + float(np.hypot(samp, st["rate"] * later * (np.exp(sf) - 1)))
    return {"q": q, "snr": float(np.sqrt(q)), "low": float(np.sqrt(max(0.0, lo))), "high": float(np.sqrt(hi))}


HOURS_MAX = 10_000.0


def hours_to(st: dict[str, Any], snr: float) -> dict[str, float | None] | None:
    """Good hours still needed to reach `snr` (0 once reached), and the range: fewest (the range's top reaches it)
    to most (its bottom does). None for a rate of zero; a bound beyond HOURS_MAX is None."""
    if st["rate"] <= 0:
        return None
    q_now = st["qMeasured"] + st["rate"] * st["unmeasuredHours"]

    def solve(bound: str) -> float | None:
        if project(st, 0.0)[bound] >= snr:
            return 0.0
        if project(st, HOURS_MAX)[bound] < snr:
            return None
        lo, hi = 0.0, HOURS_MAX
        for _ in range(60):
            mid = (lo + hi) / 2
            lo, hi = (mid, hi) if project(st, mid)[bound] < snr else (lo, mid)
        return hi

    return {"hours": max(0.0, (snr ** 2 - q_now) / st["rate"]), "low": solve("high"), "high": solve("low")}


# --------------------------------------------------------------------------- where the line lies
#
# An emission line other than the clearest filter is measured twice: in the clearest filter's outline (the
# measurement) and in its own (summarize's perNightOwn). When they differ by more than OUTLINE_TOLERANCE the
# stats carry the other as "outline", and every range covers both (2026-12-07: WR 134's OIII is ×1.9 in its own
# outline, the Soul's ×2.7 only because its own outline follows the star density; neither can be told apart here).

def with_outline(st: dict[str, Any], own: dict[str, Any] | None) -> dict[str, Any]:
    """st with `own` (the same filter's stats in its own outline) as "outline" when the two disagree."""
    if own is None or st["qMeasured"] <= 0 or own["qMeasured"] <= 0:
        return st
    if abs(np.log(own["qMeasured"] / st["qMeasured"])) <= np.log(OUTLINE_TOLERANCE):
        return st
    return {**st, "outline": own}


def project_both(st: dict[str, Any], extra_hours: float) -> dict[str, float]:
    """project, its range widened to cover the other outline's when the two disagree (the figure stays st's)."""
    p = project(st, extra_hours)
    if st.get("outline"):
        o = project(st["outline"], extra_hours)
        p = {**p, "low": min(p["low"], o["low"]), "high": max(p["high"], o["high"])}
    return p


def hours_to_both(st: dict[str, Any], snr: float) -> dict[str, float | None] | None:
    """hours_to, its range widened to cover the other outline's (fewest of the two to most; None beyond reach)."""
    h = hours_to(st, snr)
    if h is None or not st.get("outline"):
        return h
    o = hours_to(st["outline"], snr)
    if o is None:
        return {**h, "high": None}
    low = [x for x in (h["low"], o["low"]) if x is not None]
    return {**h, "low": min(low) if low else None,
            "high": None if h["high"] is None or o["high"] is None else max(h["high"], o["high"])}
