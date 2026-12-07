"""Does more integration still improve a target's background, or has it hit a floor? A check (read-only).

The measured SNR (PLAN §6.10) uses per-pixel noise, which falls as √time. Leftover gradients, flat errors and
scattered light do not have to. This measures, per target, mosaic panel and filter, from Match's stored binned
frames (24 × 24 sensor px per binned pixel: the scale of gradients and flat errors, not of pixel noise):

* Frames are first aligned on the sky: each frame's stars (the framing module's lists, measured from the FITS when
  missing) are matched to one anchor frame's, and the binned frame is resampled bilinearly into the anchor's grid.
  The resampling lowers a frame's noise; that is computed exactly (sum of the squared bilinear weights).
* Night stacks are scaled to the other nights' stack (transparency, exposure), then weighted by their noise.
* **Within a night** (odd vs even subs): the noise baseline at the binned scale, measured. Every ratio below is
  relative to it, so it is 1 when the data behave like noise.
* **Between nights** (alternate nights, A − B): the sky cancels; what changes from night to night stays (a gradient
  that moves with the moon or altitude, flats that differ). R_b > 1: the background improves with the number of
  nights, more slowly than per hour. After a quadratic surface (R_b2): only structure processing will not remove.
* **Before vs after the meridian flip** (pooled over nights with both, each side scaled to the whole stack since
  the two are shot at different altitudes): a pattern fixed on the sensor turns half a turn on the sky and stays in
  the difference (dust, asymmetric flat errors, flats that fit one pier side better); a symmetric one does not.
* **The stack's background** as nights accumulate (in the clearest filter's darker, smoothed background): its
  scatter over the noise expected from the weights, after a plane and a cubic surface. Measured after a 5 × 5 median
  (120 sensor px): a binned pixel's median still carries star light, and in a Milky Way field the binned background
  is mostly stars. Excess left after the cubic surface that no difference map shows is persistent structure: real
  faint nebulosity or an artifact common to every night. The data cannot tell those apart: "inconclusive".

Every difference is measured at both scales (binned, 5 × 5 median), each over the same measure on the odd − even
baseline, and what is left above the noise is also given as a share of the sky level (Diagnostics' background
median over the pedestal), which says whether it matters.

Pixels at the nebula's edges (the steepest 15 % of the clearest filter's stack, 10 % of the filter's own) are left
out of the difference maps, where an alignment error of a fraction of a binned pixel would read as structure.

It writes floor.txt, floor.json and per-target pictures (stack with its background region, the between-night and
flip differences at ±4 expected σ) to --out. The dashboard database is copied first; FITS files are only read.

    cd engine
    uv run python scripts/check_floor.py --out <folder>
"""

from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path
from typing import Any

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from astrodash import framing, match  # noqa: E402

THRESHOLD = 1.25          # a ratio above this is an excess over the noise …
RELEVANT = 0.25           # … and it counts when what is left is at least this share of the nebula's contrast
EDGE_MASK = 0.15          # steepest share of the clearest filter's stack left out of the difference maps
EDGE_OWN = 0.10           # … and of the filter's own stack
MIN_BG = 250              # binned pixels of background needed for the stack test
BG_PERCENTILE = 40        # background: below this percentile of the clearest filter's smoothed stack, nebula excluded
K_SE_MAX = 0.15           # a night's scale fitted less precisely than this falls back to its exposure ratio
MIN_WITHIN = 4            # subs a night needs for the odd/even baseline


# --------------------------------------------------------------------------- statistics (pure; tests/test_floor.py)

def robust_sigma(v: np.ndarray) -> float:
    v = v[np.isfinite(v)]
    return float(1.4826 * np.median(np.abs(v - np.median(v)))) if v.size else float("nan")


def _terms(shape: tuple[int, int], order: int) -> list[np.ndarray]:
    yy, xx = np.mgrid[0:shape[0], 0:shape[1]].astype(np.float64)
    xx, yy = 2 * xx / (shape[1] - 1) - 1, 2 * yy / (shape[0] - 1) - 1
    return [xx ** i * yy ** j for i in range(order + 1) for j in range(order + 1 - i)]


def detrend(img: np.ndarray, region: np.ndarray, order: int) -> np.ndarray:
    """img minus a polynomial surface of `order` fitted over `region` (order 0: a constant)."""
    ok = region & np.isfinite(img)
    terms = _terms(img.shape, order)
    m = np.stack([t[ok] for t in terms], axis=1)
    coef, *_ = np.linalg.lstsq(m, img[ok], rcond=None)
    return img - sum(c * t for c, t in zip(coef, terms))


def stack(imgs: list[np.ndarray], var: list[float]) -> tuple[np.ndarray, float]:
    """Inverse-variance mean of images with a noise variance each → (mean, its variance)."""
    w = np.array([1.0 / v for v in var])
    return np.tensordot(w, np.stack(imgs), axes=1) / w.sum(), float(1.0 / w.sum())


def edges(img: np.ndarray, share: float) -> np.ndarray:
    """The steepest `share` of an image's pixels (its 3×3-smoothed gradient)."""
    from scipy import ndimage

    sm = ndimage.uniform_filter(np.nan_to_num(img, nan=float(np.nanmedian(img))), 3)
    g = np.hypot(ndimage.sobel(sm, 0), ndimage.sobel(sm, 1))
    return g >= np.quantile(g, 1 - share)


def background(ref_stack: np.ndarray, valid: np.ndarray) -> np.ndarray:
    """The darker part of the clearest filter's stack, smoothed 5×5 so the choice follows its structure rather
    than its pixel noise, its nebula left out."""
    from scipy import ndimage

    sm = ndimage.uniform_filter(np.nan_to_num(ref_stack, nan=float(np.nanmedian(ref_stack))), 5)
    neb, _ = match.target_mask(sm)
    rest = valid & ~neb
    if not rest.any():
        return rest
    return rest & (sm <= np.percentile(sm[rest], BG_PERCENTILE))


def _night_stacks(frames: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    by: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for f in frames:
        by[f["night"]].append(f)
    out = {}
    for n, fs in sorted(by.items()):
        fs = sorted(fs, key=lambda f: f["t"])
        img, var = stack([f["img"] for f in fs], [f["var"] for f in fs])
        out[n] = {"frames": fs, "img": img, "var": var, "exptime": float(np.median([f["exptime"] for f in fs])), "k": 1.0}
    return out


def _scales(nights: dict[str, dict[str, Any]], region: np.ndarray) -> None:
    """Each night's signal scale against the other nights' stack (N ≈ k·G + plane); a scale fitted less precisely
    than K_SE_MAX (a faint filter) is the night's exposure over the median exposure instead."""
    names = list(nights)
    if len(names) < 2:
        return
    exp0 = float(np.median([nights[n]["exptime"] for n in names]))
    terms = _terms(next(iter(nights.values()))["img"].shape, 1)
    for _ in range(2):
        for n in names:
            others = [m for m in names if m != n]
            g, _ = stack([nights[m]["img"] / nights[m]["k"] for m in others], [nights[m]["var"] / nights[m]["k"] ** 2 for m in others])
            ok = region & np.isfinite(g) & np.isfinite(nights[n]["img"])
            m = np.stack([g[ok]] + [t[ok] for t in terms], axis=1)
            coef, *_ = np.linalg.lstsq(m, nights[n]["img"][ok], rcond=None)
            gv = g[ok] - g[ok].mean()
            se = np.sqrt(nights[n]["var"] / max(float((gv ** 2).sum()), 1e-12))
            k = float(coef[0])
            nights[n]["k"] = float(np.clip(k, 0.25, 4.0)) if se < K_SE_MAX * max(abs(k), 1e-6) and k > 0 else nights[n]["exptime"] / exp0
            nights[n]["kFitted"] = bool(se < K_SE_MAX * max(abs(k), 1e-6) and k > 0)


def _normalised(nights: dict[str, dict[str, Any]], names: list[str]) -> tuple[np.ndarray, float]:
    return stack([nights[n]["img"] / nights[n]["k"] for n in names], [nights[n]["var"] / nights[n]["k"] ** 2 for n in names])


SMOOTH = 5                # binned px: a 5 × 5 median (120 sensor px) removes stars, keeps gradients and flat errors
SCALES = (1, SMOOTH)


def smoothed(img: np.ndarray, valid: np.ndarray) -> np.ndarray:
    """A 5 × 5 median of the image; NaN where the window leaves the valid region."""
    from scipy import ndimage

    fill = float(np.nanmedian(img[valid])) if valid.any() else 0.0
    out = ndimage.median_filter(np.where(valid, img, fill), size=SMOOTH)
    keep = ndimage.binary_erosion(valid, iterations=SMOOTH // 2)
    return np.where(keep, out, np.nan)


def _spread(img: np.ndarray, region: np.ndarray, order: int, scale: int, valid: np.ndarray) -> float:
    """The scatter of an image over a region at a scale, after a surface of `order`."""
    from scipy import ndimage

    d = img if scale == 1 else smoothed(img, valid)
    if scale > 1:   # only pixels whose whole window lies in the region (a background next to the nebula)
        region = ndimage.binary_erosion(region, iterations=scale // 2)
    reg = region & np.isfinite(d)
    return robust_sigma(detrend(d, reg, order)[reg]) if reg.sum() > 20 else float("nan")


def _fit_scale(img: np.ndarray, ref: np.ndarray, var: float, region: np.ndarray) -> float:
    """img ≈ k·ref + plane → k, or 1 when it cannot be fitted to K_SE_MAX (a faint filter)."""
    ok = region & np.isfinite(img) & np.isfinite(ref)
    terms = _terms(img.shape, 1)
    m = np.stack([ref[ok]] + [t[ok] for t in terms], axis=1)
    coef, *_ = np.linalg.lstsq(m, img[ok], rcond=None)
    rv = ref[ok] - ref[ok].mean()
    se = np.sqrt(var / max(float((rv ** 2).sum()), 1e-12))
    k = float(coef[0])
    return float(np.clip(k, 0.25, 4.0)) if k > 0 and se < K_SE_MAX * k else 1.0


def analyse(frames: list[dict[str, Any]], bg: np.ndarray | None, ref_edges: np.ndarray | None = None) -> dict[str, Any]:
    """frames: {img (aligned, NaN outside), var (its noise variance per binned pixel), night, t, flipped, exptime,
    sky (its sky level, ADU; optional)} of one filter → the ratios and a verdict. bg: the background region for the
    stack test (None: unavailable); ref_edges: pixels to leave out of the difference maps besides the filter's own
    steepest.

    Every difference is measured at the binned scale and after a 5 × 5 median (SCALES), each after a plane and a
    quadratic surface, over the noise its weights promise, divided by the same measure on odd − even subs within the
    nights (the baseline). Keys: Rb<order>[_5] between nights, Rf<order>[_5] before/after the flip; X<order>[_5]
    the final stack's background over its expected noise; share: what is left above the noise, in % of the sky."""
    valid = np.logical_and.reduce([np.isfinite(f["img"]) for f in frames])
    nights = _night_stacks(frames)
    names = list(nights)
    g_all, _ = stack([nights[n]["img"] for n in names], [nights[n]["var"] for n in names])
    smooth = valid & ~edges(g_all, EDGE_OWN)
    if ref_edges is not None:
        smooth &= ~ref_edges
    _scales(nights, smooth)
    skies = [f["sky"] for f in frames if f.get("sky")]
    sky = float(np.median(skies)) if skies else None
    out: dict[str, Any] = {"nights": len(names), "frames": len(frames), "flipped": sum(bool(f["flipped"]) for f in frames),
                           "scalesFitted": sum(bool(nights[n].get("kFitted")) for n in names), "pixels": int(smooth.sum()),
                           "sky": sky, "share": {}}
    keys = [(sc, o) for sc in SCALES for o in (1, 2)]
    suffix = lambda sc: "" if sc == 1 else f"_{sc}"

    # Within a night: odd vs even subs → the measured baseline per scale and surface order.
    base: dict[tuple[int, int], list[float]] = defaultdict(list)
    for n in names:
        fs = nights[n]["frames"]
        if len(fs) < MIN_WITHIN:
            continue
        o, vo = stack([f["img"] for f in fs[0::2]], [f["var"] for f in fs[0::2]])
        e, ve = stack([f["img"] for f in fs[1::2]], [f["var"] for f in fs[1::2]])
        for sc, order in keys:
            base[(sc, order)].append(_spread(o - e, smooth, order, sc, valid) / np.sqrt(vo + ve))
    rho = {k: (statistics.median(v) if v else 1.0) for k, v in base.items()} or {k: 1.0 for k in keys}
    rho = {k: rho.get(k, 1.0) for k in keys}
    out["withinNights"] = len(base.get((1, 1), []))
    out["rho1"], out["rho1_5"] = (rho[(1, 1)] if base else None), (rho[(SMOOTH, 1)] if base else None)

    def ratios(prefix: str, diff: np.ndarray, var: float) -> None:
        for sc, order in keys:
            out[f"{prefix}{order}{suffix(sc)}"] = _spread(diff, smooth, order, sc, valid) / np.sqrt(var) / rho[(sc, order)]
        if sky:   # what is left above the noise at the large scale after the quadratic, as a share of the sky
            meas = _spread(diff, smooth, 2, SMOOTH, valid)
            noise = np.sqrt(var) * rho[(SMOOTH, 2)]
            out["share"][prefix] = 100 * float(np.sqrt(max(0.0, meas ** 2 - noise ** 2))) / sky

    # Between nights: alternate nights.
    if len(names) >= 2:
        sa, va = _normalised(nights, names[0::2])
        sb, vb = _normalised(nights, names[1::2])
        out["diffNights"], out["diffNightsSigma"] = sa - sb, float(np.sqrt(va + vb) * rho[(1, 1)])
        ratios("Rb", sa - sb, va + vb)

    # Before vs after the meridian flip, pooled over the nights with at least two subs on each side; each side scaled
    # to the whole stack, as the nights are (the two sides are shot at different altitudes).
    pre, post = [], []
    for n in names:
        fs, k = nights[n]["frames"], nights[n]["k"]
        e = [f for f in fs if not f["flipped"]]
        w = [f for f in fs if f["flipped"]]
        if len(e) >= 2 and len(w) >= 2:
            pre += [(f["img"] / k, f["var"] / k ** 2) for f in e]
            post += [(f["img"] / k, f["var"] / k ** 2) for f in w]
    if pre:
        g, _ = _normalised(nights, names)
        sp, vp = stack([x for x, _ in pre], [v for _, v in pre])
        sq, vq = stack([x for x, _ in post], [v for _, v in post])
        kp, kq = _fit_scale(sp, g, vp, smooth), _fit_scale(sq, g, vq, smooth)
        diff, var = sp / kp - sq / kq, vp / kp ** 2 + vq / kq ** 2
        out["flipFrames"] = len(pre) + len(post)
        out["flipBalance"] = (len(pre) - len(post)) / (len(pre) + len(post))
        out["diffFlip"], out["diffFlipSigma"] = diff, float(np.sqrt(var) * rho[(1, 1)])
        ratios("Rf", diff, var)
        out["flipAntisymmetry"] = antisymmetry(diff, smooth, valid)

    # The stack's background as nights accumulate (in date order), at both scales.
    region = bg & valid if bg is not None else None
    out["bgPixels"] = int(region.sum()) if region is not None else 0
    out["stack"] = _normalised(nights, names)[0]
    if region is not None and region.sum() >= MIN_BG:
        curve = []
        for k in range(1, len(names) + 1):
            gk, vk = _normalised(nights, names[:k])
            row = {"nights": k, "sigmaExpected": float(np.sqrt(vk))}
            for sc in SCALES:
                for order in (1, 2, 3):
                    s_ = _spread(gk, region, order, sc, valid)
                    row[f"s{order}{suffix(sc)}"] = s_
                    row[f"X{order}{suffix(sc)}"] = s_ / (np.sqrt(vk) * rho[(sc, min(order, 2))])
            curve.append(row)
        out["curve"] = curve
        last = curve[-1]
        out.update({k: v for k, v in last.items() if k.startswith("X")})
        if len(curve) >= 2:
            # How much the stars-free background scatter fell from the first night to all, against the weights.
            out["gainMeasured"] = curve[0][f"s3_{SMOOTH}"] / last[f"s3_{SMOOTH}"]
            out["gainExpected"] = curve[0]["sigmaExpected"] / last["sigmaExpected"]
        if sky:
            noise = last["sigmaExpected"] * rho[(SMOOTH, 2)]
            for order, key in ((3, "X"), (1, "X1")):
                out["share"][key] = 100 * float(np.sqrt(max(0.0, last[f"s{order}_{SMOOTH}"] ** 2 - noise ** 2))) / sky
    out["verdict"] = verdict(out)
    return out


def antisymmetry(diff: np.ndarray, region: np.ndarray, valid: np.ndarray) -> float | None:
    """How much a flip difference changes sign under a half turn about the frame's centre (5 × 5 median, quadratic
    removed): +1 for a pattern fixed on the sensor (P − P turned half a turn), about 0 for one that is not, such as
    a gradient that changes with the hour angle."""
    d = smoothed(diff, valid)
    reg = region & np.isfinite(d)
    if reg.sum() < 50:
        return None
    d = detrend(d, reg, 2)
    both = reg & np.rot90(reg, 2)
    a, b = d[both], -np.rot90(d, 2)[both]
    if a.size < 50 or a.std() == 0 or b.std() == 0:
        return None
    return float(np.corrcoef(a, b)[0, 1])


def _excess(r: dict[str, Any], *keys: str) -> float | None:
    vals = [r[k] for k in keys if r.get(k) is not None and np.isfinite(r[k])]
    return max(vals) if vals else None


def _relevant(r: dict[str, Any], key: str) -> bool:
    """What is left above the noise is at least RELEVANT of the nebula's contrast (unknown contrast: assume so)."""
    c, sh = r.get("contrastShare"), (r.get("share") or {}).get(key)
    return c is None or sh is None or c <= 0 or sh / c >= RELEVANT


def verdict(r: dict[str, Any]) -> list[str]:
    """Which of: photon-limited, processing-limited, night-limited, orientation artifacts, inconclusive
    (persistent structure: real faint nebulosity or an artifact common to every night), or too few nights.
    Differences count at either scale after the quadratic; the stack's background at the large scale (stars removed).
    An effect counts when it exceeds the noise (THRESHOLD) and what is left is a RELEVANT share of the nebula's
    contrast: at the 5 × 5 scale the noise is low enough that a hundredth of a percent of the sky is "significant"."""
    t = THRESHOLD
    flags = []
    enough = r["nights"] >= 3
    if not enough:
        flags.append("too few nights")
    rb2 = _excess(r, "Rb2", f"Rb2_{SMOOTH}")
    rb1 = _excess(r, "Rb1", f"Rb1_{SMOOTH}")
    rf2 = _excess(r, "Rf2", f"Rf2_{SMOOTH}")
    x1, x3 = r.get(f"X1_{SMOOTH}"), r.get(f"X3_{SMOOTH}")
    if enough and rb2 is not None and rb2 > t and _relevant(r, "Rb"):
        flags.append("night-limited")
    if rf2 is not None and rf2 > t and _relevant(r, "Rf"):
        flags.append("orientation artifacts")
    if x3 is not None and x3 > max(t, t * (rb2 or 1.0)) and _relevant(r, "X"):
        flags.append("inconclusive")
    if ((enough and rb1 is not None and rb2 is not None and rb1 > t >= rb2 and _relevant(r, "Rb"))
            or (x1 is not None and x3 is not None and x1 > t >= x3 and _relevant(r, "X1"))):
        flags.append("processing-limited")
    if (not flags or flags == ["too few nights"]) and (x3 is not None or rb2 is not None):
        flags.append("photon-limited")
    return flags


# --------------------------------------------------------------------------- alignment

def _crop_origin(w: int, h: int, b: int = match.BIN) -> tuple[int, int, int]:
    s = int(min(h, w) * match.CROP) // b * b
    return s, (w - s) // 2, (h - s) // 2


def resample(img: np.ndarray, fit: framing.Fit | None, w: int, h: int) -> tuple[np.ndarray, float]:
    """A frame's binned image (in its own sensor orientation) in the anchor's binned grid → (image, the share of its
    noise variance left after bilinear resampling). fit: anchor sensor px → frame sensor px (None: the anchor)."""
    from scipy import ndimage

    if fit is None:
        return img.astype(np.float64), 1.0
    b = match.BIN
    n = img.shape[0]
    _, x0, y0 = _crop_origin(w, h)
    ii, jj = np.mgrid[0:n, 0:n].astype(np.float64)
    xs, ys = x0 + b * jj + (b - 1) / 2, y0 + b * ii + (b - 1) / 2
    px = fit.A[0, 0] * xs + fit.A[0, 1] * ys + fit.t[0]
    py = fit.A[1, 0] * xs + fit.A[1, 1] * ys + fit.t[1]
    fj, fi = (px - x0 - (b - 1) / 2) / b, (py - y0 - (b - 1) / 2) / b
    out = ndimage.map_coordinates(img.astype(np.float64), [fi, fj], order=1, mode="constant", cval=np.nan)
    inside = (fi >= 0) & (fi <= n - 1) & (fj >= 0) & (fj <= n - 1)
    out[~inside] = np.nan
    ax, ay = fj - np.floor(fj), fi - np.floor(fi)
    ssq = ((1 - ax) ** 2 + ax ** 2) * ((1 - ay) ** 2 + ay ** 2)
    return out, float(ssq[inside].mean()) if inside.any() else 1.0


def star_lists(cache, paths: list[str], store: Path) -> dict[str, framing.Stars | None]:
    """Stars per light: the framing module's stored list, else measured from the FITS (read-only; kept in `store`)."""
    win = {p: p.replace("/", "\\") for p in paths}
    known = cache.frame_stars(list(win.values()))
    saved = json.loads(store.read_text(encoding="utf-8")) if store.exists() else {}
    out: dict[str, framing.Stars | None] = {}
    todo = []
    for p in paths:
        row = known.get(win[p])
        data = row[1] if row else saved.get(p)
        if data:
            out[p] = framing.stars_from_dict(data)
        elif p in saved:
            out[p] = None
        else:
            todo.append(p)
    if todo:
        print(f"  finding stars in {len(todo)} frames (reading the FITS)…", flush=True)
        workers = max(1, min(6, (os.cpu_count() or 2) - 1))
        with ProcessPoolExecutor(max_workers=workers) as pool:
            for fut in as_completed([pool.submit(framing.measure, p) for p in todo]):
                p, data, err = fut.result()
                saved[p] = data
                out[p] = framing.stars_from_dict(data) if data else None
        store.write_text(json.dumps(saved), encoding="utf-8")
    return out


def align(fs: list[dict[str, Any]], stars: dict[str, framing.Stars | None], mask_filter: str) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Frames → the same frames with "aligned" (anchor grid), "ssq" (noise variance share kept), "offset" (binned px)
    and "rot" (°); unmatched frames are dropped. The anchor: an unflipped frame of the clearest filter with the most
    stars (else any frame with the most)."""
    have = [f for f in fs if stars.get(f["path"]) is not None and len(stars[f["path"]].xy) >= framing.MIN_MATCHES]
    if not have:
        return [], {"aligned": 0, "frames": len(fs)}
    pick = [f for f in have if f["filter"] == mask_filter and not f["flipped"]] or have
    anchor = max(pick, key=lambda f: len(stars[f["path"]].xy))
    a = stars[anchor["path"]]
    out, offsets, rots = [], [], []
    for f in have:
        own = np.rot90(f["img"], 2) if f["flipped"] else f["img"]   # back to the frame's sensor orientation
        if f is anchor:
            fit = None
        else:
            fit = framing.register(a, stars[f["path"]])
            if fit is None or abs(fit.scale - 1) > framing.MAX_SCALE_ERROR:
                continue
        img, ssq = resample(own, fit, a.w, a.h)
        if fit is not None:
            c = np.array([(a.w - 1) / 2, (a.h - 1) / 2])
            offsets.append(float(np.hypot(*(fit.A @ c + fit.t - c))) / match.BIN)
            rots.append(framing.fold(fit.angle))
        out.append({**f, "aligned": img, "ssq": ssq})
    info = {"aligned": len(out), "frames": len(fs), "anchor": anchor["path"],
            "offsetMax": round(max(offsets), 2) if offsets else 0.0,
            "offsetMedian": round(statistics.median(offsets), 2) if offsets else 0.0,
            "rotSpan": round(max(rots) - min(rots), 2) if rots else 0.0}
    return out, info


def _obs_time(f: dict[str, Any]) -> str:
    return str(f["diag"].get("obs_time") or f["path"])


MEDIAN_EFFICIENCY = 1.2533   # the noise of a median of n values over that of their mean (Gaussian)
QUANTUM_VAR = 0.5 ** 2 / 12  # a median of 576 integer ADU comes in half-ADU steps: its rounding's variance


def binned_var(noise: float) -> float:
    """A binned pixel's noise variance from the sub's pixel noise (Diagnostics, ADU): the median of 24 × 24 pixels,
    plus its rounding. Not from the binned frame itself: at home a binned pixel's noise (~0.6 ADU) is close to the
    half-ADU step, at a dark site (~0.2 ADU) below it, and a robust spread of such values reads the step, not the
    noise. The flat's vignetting is common to a night's subs; the within-night baseline takes up the rest."""
    return (MEDIAN_EFFICIENCY * noise / match.BIN) ** 2 + QUANTUM_VAR


def frames_for(fs: list[dict[str, Any]], aligned: bool = True) -> list[dict[str, Any]]:
    """Match's frames → analyse()'s: each sub's binned noise (binned_var) times the share the resampling keeps."""
    out = []
    for f in fs:
        img = f["aligned"] if aligned else f["img"].astype(np.float64)
        bgm, ped = f["diag"].get("background_median"), f.get("pedestal")
        sky = float(bgm) - float(ped) if bgm is not None and ped is not None and float(bgm) > float(ped) else None
        out.append({"img": img, "var": binned_var(float(f["noise"])) * (f["ssq"] if aligned else 1.0), "night": f["night"], "t": _obs_time(f),
                    "flipped": bool(f["flipped"]), "exptime": float(f["exptime"] or 1.0), "sky": sky})
    return out


# --------------------------------------------------------------------------- pictures

SCALE = 4


def _grey(img: np.ndarray) -> np.ndarray:
    v = img[np.isfinite(img)]
    lo, hi = np.percentile(v, [2, 99.5]) if v.size else (0, 1)
    g = np.clip((np.nan_to_num(img, nan=lo) - lo) / max(hi - lo, 1e-9), 0, 1) ** 0.6
    return np.repeat((np.kron(g, np.ones((SCALE, SCALE))) * 255).astype(np.uint8)[:, :, None], 3, axis=2)


def _diverging(img: np.ndarray, sigma: float) -> np.ndarray:
    """±4 σ: blue below, orange above, grey 0."""
    z = np.clip(np.nan_to_num(img - np.nanmedian(img)) / (4 * sigma), -1, 1)
    z = np.kron(z, np.ones((SCALE, SCALE)))
    base = np.full(z.shape + (3,), 128.0)
    pos, neg = np.clip(z, 0, 1)[..., None], np.clip(-z, 0, 1)[..., None]
    base = base * (1 - pos - neg) + pos * np.array([255, 150, 40]) + neg * np.array([60, 160, 255])
    return base.astype(np.uint8)


def _edge_of(mask: np.ndarray) -> np.ndarray:
    m = np.kron(mask, np.ones((SCALE, SCALE), bool))
    inner = m.copy()
    inner[1:, :] &= m[:-1, :]
    inner[:-1, :] &= m[1:, :]
    inner[:, 1:] &= m[:, :-1]
    inner[:, :-1] &= m[:, 1:]
    return m & ~inner


def sheet(title: str, rows: list[tuple[str, dict[str, Any]]], bg: np.ndarray | None):
    from PIL import Image, ImageDraw

    n = rows[0][1]["stack"].shape[0] * SCALE
    img = Image.new("RGB", (3 * (n + 10) + 330, len(rows) * (n + 12) + 28), (20, 20, 24))
    d = ImageDraw.Draw(img)
    d.text((10, 6), title + " — stack (cyan: background), nights A − B, before − after flip (±4 σ)", fill=(230, 230, 230))
    for i, (filt, r) in enumerate(rows):
        y = 26 + i * (n + 12)
        st = _grey(r["stack"])
        if bg is not None:
            st[_edge_of(bg)] = (60, 200, 230)
        img.paste(Image.fromarray(st), (10, y))
        if "diffNights" in r:
            img.paste(Image.fromarray(_diverging(r["diffNights"], r["diffNightsSigma"])), (20 + n, y))
        if "diffFlip" in r:
            img.paste(Image.fromarray(_diverging(r["diffFlip"], r["diffFlipSigma"])), (30 + 2 * n, y))
        f2 = lambda v: "—" if v is None else f"{v:.2f}"
        sh = r.get("share", {})
        pc = lambda k: "—" if sh.get(k) is None else f"{sh[k]:.3f} %"
        lines = [f"{filt}: {r['nights']} nights, {r['frames']} subs ({r['flipped']} after a flip)",
                 f"baseline within nights ρ {f2(r.get('rho1'))} · 5×5 {f2(r.get('rho1_5'))}",
                 f"nights A−B  R {f2(r.get('Rb2'))} · 5×5 {f2(r.get('Rb2_5'))} (after quadratic) · {pc('Rb')} of sky",
                 f"flip        R {f2(r.get('Rf2'))} · 5×5 {f2(r.get('Rf2_5'))} (after quadratic) · {pc('Rf')} of sky",
                 f"stack bg 5×5  X {f2(r.get('X1_5'))} / {f2(r.get('X3_5'))} (plane / cubic) · {pc('X')} of sky",
                 f"bg scatter fell ×{f2(r.get('gainMeasured'))} (weights: ×{f2(r.get('gainExpected'))})",
                 ", ".join(r["verdict"])]
        for j, line in enumerate(lines):
            d.text((40 + 3 * n, y + 4 + 16 * j), line, fill=(230, 230, 230) if j in (0, 6) else (170, 170, 170))
    return img


# --------------------------------------------------------------------------- main

PUBLIC = ("nights", "frames", "flipped", "scalesFitted", "pixels", "sky", "contrastShare", "withinNights", "rho1", "rho1_5",
          "Rb1", "Rb2", "Rb1_5", "Rb2_5", "flipFrames", "flipBalance", "flipAntisymmetry", "Rf1", "Rf2", "Rf1_5", "Rf2_5", "bgPixels", "X1", "X2", "X3", "X1_5", "X2_5",
          "X3_5", "gainMeasured", "gainExpected", "share", "curve", "verdict")


def main() -> None:
    from validate_snr import calibrated_frames, diag_frames, load, snapshot

    from astrodash.api_match import MatchService

    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", type=Path, required=True, help="a folder for the database copy and the results")
    ap.add_argument("--reuse-db", action="store_true", help="use the database copy already in --out")
    a = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    (a.out / "floor").mkdir(parents=True, exist_ok=True)
    db = a.out / "astrodash.db"
    if not (a.reuse_db and db.exists()):
        print("copying the database…", flush=True)
        db = snapshot(a.out)
    cfg, cache, lib = load(db)
    svc = MatchService(cfg, cache, lambda: lib)
    diag, _ = diag_frames(cfg, cache, svc)
    f2 = lambda v: "—" if v is None else f"{v:.2f}"
    head = (f"{'target':<28} {'pnl':<3} {'f':<2} {'n':>2} {'subs':>4} {'ρ':>5} {'ρ5':>5} {'Rb':>5} {'Rb5':>5} {'Rf':>5} {'Rf5':>5} "
            f"{'anti':>5} {'X5':>5} {'X5c':>5} {'gain':>5} {'ideal':>5} {'neb%':>6} {'nights':>6} {'flip':>6} {'pers':>6}  verdict\n"
            f"{'':<28} {'':<3} {'':<2} {'':>2} {'':>4} {'':>5} {'':>5} {'':>5} {'':>5} {'':>5} {'':>5} {'':>5} {'':>5} {'':>5} "
            f"{'':>5} {'':>5} {'of sky':>6} {'(÷ the nebula contrast)':>20}")
    lines, results, align_lines = [head], [], []
    for rev_id, panel, fs in calibrated_frames(cache, lib, svc, diag):
        print(f"{rev_id} {panel or ''}", flush=True)
        mf = match.mask_filter(fs)
        stars = star_lists(cache, [f["path"] for f in fs], a.out / "stars.json")
        al, info = align(fs, stars, mf)
        by: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for f in al:
            by[f["filter"]].append(f)
        if mf not in by or len(by[mf]) < 4:
            align_lines.append(f"{rev_id} {panel or ''}: too few aligned frames ({info})")
            continue
        ref_frames = frames_for(by[mf])
        ref_valid = np.logical_and.reduce([np.isfinite(f["img"]) for f in ref_frames])
        ref_stack = stack([f["img"] for f in ref_frames], [f["var"] for f in ref_frames])[0]
        bg = background(ref_stack, ref_valid)
        neb, nbg = match.target_mask(np.where(ref_valid, ref_stack, np.nanmedian(ref_stack)))
        neb, nbg = neb & ref_valid, nbg & ref_valid
        ref_edges = edges(ref_stack, EDGE_MASK)
        # Alignment check: the clearest filter's nights compared without and with alignment, edges included.
        unal = analyse(frames_for([f for f in fs if f["filter"] == mf], aligned=False), None, np.zeros_like(ref_edges))
        alig = analyse(ref_frames, None, np.zeros_like(ref_edges))
        align_lines.append(f"{rev_id[:28]:<28} {panel or '':<3} {info['aligned']}/{info['frames']} aligned, offsets median "
                           f"{info['offsetMedian']} max {info['offsetMax']} binned px, rotation span {info['rotSpan']}°; "
                           f"{mf} nights A−B ratio unaligned {f2(unal.get('Rb1'))} → aligned {f2(alig.get('Rb1'))}")
        rows = []
        for filt, ffs in sorted(by.items()):
            if len(ffs) < 4 or len({f["night"] for f in ffs}) < 2:
                continue
            r = analyse(frames_for(ffs), bg, ref_edges)
            r.update(rev=rev_id, panel=panel, filter=filt, maskFilter=mf, bgOwn=filt == mf)
            # The nebula's contrast in this filter (Match's measure: the clearest filter's outline), as a share of the
            # sky: the yardstick for every residual above.
            v = np.isfinite(r["stack"])
            if r.get("sky") and (neb & v).any() and (nbg & v).any():
                r["contrastShare"] = 100 * float(r["stack"][neb & v].mean() - r["stack"][nbg & v].mean()) / r["sky"]
                r["verdict"] = verdict(r)
            rows.append((filt, r))
            results.append({k: r.get(k) for k in PUBLIC} | {"rev": rev_id, "panel": panel, "filter": filt, "maskFilter": mf})
            sh, c = r["share"], r.get("contrastShare")
            p3 = lambda k: "—" if sh.get(k) is None or not c or c <= 0 else f"{sh[k] / c:.2f}"
            lines.append(f"{rev_id[:28]:<28} {panel or '':<3} {filt:<2} {r['nights']:>2} {r['frames']:>4} {f2(r.get('rho1')):>5} "
                         f"{f2(r.get('rho1_5')):>5} {f2(r.get('Rb2')):>5} {f2(r.get('Rb2_5')):>5} {f2(r.get('Rf2')):>5} "
                         f"{f2(r.get('Rf2_5')):>5} {f2(r.get('flipAntisymmetry')):>5} {f2(r.get('X1_5')):>5} {f2(r.get('X3_5')):>5} "
                         f"{f2(r.get('gainMeasured')):>5} {f2(r.get('gainExpected')):>5} {f2(c):>6} {p3('Rb'):>6} {p3('Rf'):>6} {p3('X'):>6}  "
                         f"{', '.join(r['verdict'])}{' (bg from its own stack)' if filt == mf else ''}")
        if rows:
            name = f"{rev_id}{'-panel-' + panel if panel else ''}"
            sheet(f"{rev_id} {('panel ' + panel) if panel else ''}", rows, bg).save(a.out / "floor" / f"{name}.png")
    text = "\n".join(lines + ["", "alignment:"] + align_lines)
    (a.out / "floor.txt").write_text(text, encoding="utf-8")
    (a.out / "floor.json").write_text(json.dumps(results, default=float), encoding="utf-8")
    print(text)


if __name__ == "__main__":
    main()
