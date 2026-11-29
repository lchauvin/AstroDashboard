"""Stack preview: a quick integration of a target's kept lights, night by night (Library › target).

Not WBPP: no darks, no cosmetic correction, no drizzle; bilinear registration. Enough to see what the
target looks like now, whether another night helps, and what the light pollution does. Frames are only read.

Each light is
1. calibrated: the bias pedestal taken off, binned to fit a stack of at most MAX_SIDE pixels (2×2 for
   the IMX585), divided by its night's flat for that filter (binned the same way): vignetting and dust
   are not a gradient, and must be gone before one is fitted;
2. registered on one reference light of the revision (and mosaic panel) with the stars the framing
   check already finds, at any rotation (meridian flips, a turned camera), and resampled onto its grid;
3. **normalised to its filter's reference image** — the light-pollution answer, in two steps:
   * frame ≈ s · reference + P(x, y). The scale s comes from the stars (the median flux ratio of the
     reference's stars, the brightest tenth left out), so haze and airmass scale the signal, not the
     sky; without enough stars it is fitted with P on block medians;
   * P, a degree-2 polynomial, is fitted to the block medians of frame − s · reference. Whatever the
     two share — the nebula, the galaxy, the faint dust — cancels in that difference, so only the
     *change* of gradient between the frame and the reference is fitted, and a field filled with
     nebula loses nothing. This is what PixInsight's NormalizeScaleGradient does, simplified.
   The reference image is the median of up to REF_FRAMES lights spread over the nights, each first
   normalised the same way to the one with the weakest gradient of its own;
4. rejected where it leaves the reference by more than REJECT_SIGMA × its noise, plus REJECT_RELATIVE
   of the signal there (seeing changes star cores by tens of %: not an outlier), which
   takes satellites, planes, hot pixels and cosmic rays out;
5. weighted by (s / σ)²: the noise once the frame is scaled to the reference, so hazy, moonlit or
   low frames count for less.

The stack is kept as one partial per night and filter (weighted mean and weight), so another night is
an addition, and any set of nights — up to a date, or all but one — is a sum. Its own gradient (the
reference's, the least of all) is removed only for display, by a degree-2 polynomial fitted to the
darkest 40 % of its blocks, and the view says so; "As stacked" shows it untouched.
"""

from __future__ import annotations

import math
import warnings
from pathlib import Path
from typing import Any

import numpy as np

MAX_SIDE = 2000              # the stack's long side: frames are binned by whole factors to fit
REF_FRAMES = 12              # lights per filter in its reference image
BLOCK = 16                   # stack px per block for gradients (block medians, every other pixel)
GRADIENT_DEGREE = 2          # the change of gradient between a frame and the reference
MIN_STARS = 12               # star photometry below this: the scale is fitted on blocks instead
REJECT_SIGMA = 3.0
REJECT_RELATIVE = 0.3         # seeing moves star cores by tens of %: not an outlier
DISPLAY_BLOCK = 32           # the stack's own gradient (display only)
DISPLAY_DEGREE = 2
DISPLAY_FRACTION = 0.4       # … fitted to the darkest 40 % of its blocks
FLOAT16_MAX = 65000.0


# ---------------------------------------------------------------------------- pixels

def bin_factor(width: int, height: int) -> int:
    return max(1, math.ceil(max(width, height) / MAX_SIDE))


def bin_mean(img: np.ndarray, b: int) -> np.ndarray:
    if b == 1:
        return img.astype(np.float32, copy=False)
    h, w = (img.shape[0] // b) * b, (img.shape[1] // b) * b
    return img[:h, :w].reshape(h // b, b, w // b, b).mean(axis=(1, 3), dtype=np.float32)


def pixel_noise(img: np.ndarray, mask: np.ndarray | None = None) -> float:
    """Per-pixel noise from neighbour differences (blind to gradients and nebulae), NaN-aware."""
    d = img[:, 1:] - img[:, :-1]
    ok = np.isfinite(d)
    if mask is not None:
        ok &= mask[:, 1:] & mask[:, :-1]
    v = d[ok]
    if v.size < 100:
        return float("nan")
    if v.size > 2_000_000:
        v = v[:: v.size // 1_000_000]
    return float(1.4826 * np.median(np.abs(v - np.median(v))) / math.sqrt(2))


def warp(img: np.ndarray, A: np.ndarray, t: np.ndarray, b: int, shape: tuple[int, int]) -> np.ndarray:
    """A binned frame resampled onto the reference's binned grid (bilinear; NaN outside the frame).

    `A`, `t` take reference sensor pixels to this frame's sensor pixels (framing.Fit, x/y order).
    A binned pixel (c, r) covers sensor pixels from b·c, so its centre is b·c + h with h = (b − 1) / 2.
    """
    from scipy.ndimage import affine_transform

    h = (b - 1) / 2
    off = (A @ np.array([h, h]) + t - np.array([h, h])) / b
    matrix = np.array([[A[1, 1], A[1, 0]], [A[0, 1], A[0, 0]]])      # (row, col) order
    return affine_transform(img, matrix, offset=(off[1], off[0]), output_shape=shape, order=1,
                            mode="constant", cval=np.nan, prefilter=False).astype(np.float32, copy=False)


def to_stack_px(xy: np.ndarray, b: int) -> np.ndarray:
    """Sensor pixels → stack pixels."""
    return (np.asarray(xy, dtype=np.float64) - (b - 1) / 2) / b


# ---------------------------------------------------------------------------- gradients

def block_medians(img: np.ndarray, block: int = BLOCK) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """(medians, x, y) of block × block tiles (every other pixel), x and y the tiles' centres
    normalised to [−0.5, 0.5] over the image; NaN where under half the tile has data."""
    H, W = img.shape
    ny, nx = H // block, W // block
    tiles = img[: ny * block, : nx * block].reshape(ny, block, nx, block)[:, ::2, :, ::2]
    tiles = tiles.transpose(0, 2, 1, 3).reshape(ny, nx, -1)
    enough = np.isfinite(tiles).mean(axis=2) >= 0.5
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        med = np.nanmedian(tiles, axis=2)
    med[~enough] = np.nan
    x = (np.arange(nx) * block + block / 2) / W - 0.5
    y = (np.arange(ny) * block + block / 2) / H - 0.5
    return med, *np.meshgrid(x, y)


def _terms(x: np.ndarray, y: np.ndarray, degree: int) -> list[np.ndarray]:
    return [x ** (d - j) * y ** j for d in range(degree + 1) for j in range(d + 1)]


def fit_surface(values: np.ndarray, x: np.ndarray, y: np.ndarray, degree: int, extra: np.ndarray | None = None,
                keep: np.ndarray | None = None) -> tuple[np.ndarray, float | None]:
    """Robust least squares of `values` on a polynomial in x, y (plus `extra` × a scale) → (coefficients, scale).

    Three passes; tiles more than 3 MADs off the fit (stars, a trail, the target's core) drop out.
    """
    ok = np.isfinite(values) & (np.isfinite(extra) if extra is not None else True)
    if keep is not None:
        ok &= keep
    coef = np.zeros(len(_terms(np.zeros(1), np.zeros(1), degree)))
    scale = None
    for _ in range(3):
        if ok.sum() < len(coef) + 2:
            break
        cols = _terms(x[ok], y[ok], degree)
        if extra is not None:
            cols = [extra[ok]] + cols
        sol, *_ = np.linalg.lstsq(np.column_stack(cols), values[ok], rcond=None)
        scale, coef = (float(sol[0]), sol[1:]) if extra is not None else (None, sol)
        model = surface(coef, x, y, degree) + (scale * extra if extra is not None else 0)
        resid = values - model
        r = resid[ok]
        mad = 1.4826 * float(np.median(np.abs(r - np.median(r)))) or 1e-9
        ok = ok & (np.abs(resid - np.median(r)) <= 3 * mad)
    return coef, scale


def surface(coef: np.ndarray, x: np.ndarray, y: np.ndarray, degree: int) -> np.ndarray:
    return sum(c * t for c, t in zip(coef, _terms(x, y, degree)))


def full_surface(coef: np.ndarray, shape: tuple[int, int], degree: int) -> np.ndarray:
    H, W = shape
    x = ((np.arange(W, dtype=np.float32) + 0.5) / W - 0.5)[None, :]
    y = ((np.arange(H, dtype=np.float32) + 0.5) / H - 0.5)[:, None]
    return np.broadcast_to(surface(coef, x, y, degree), shape).astype(np.float32)


def fluxes(img: np.ndarray, xy: np.ndarray, box: int = 2, ring: tuple[int, int] = (4, 6)) -> np.ndarray:
    """Aperture fluxes at stack-pixel positions: a (2·box+1)² sum less its local background (the
    median of a square ring); NaN where any pixel is missing or the star is too near an edge."""
    H, W = img.shape
    out = np.full(len(xy), np.nan)
    if not len(xy):
        return out
    R = ring[1]
    r = np.rint(xy[:, 1]).astype(int)
    c = np.rint(xy[:, 0]).astype(int)
    inside = (r >= R) & (c >= R) & (r < H - R) & (c < W - R)
    if not inside.any():
        return out
    off = np.arange(-R, R + 1)
    patch = img[r[inside][:, None, None] + off[None, :, None], c[inside][:, None, None] + off[None, None, :]]
    dy, dx = np.meshgrid(off, off, indexing="ij")
    d = np.maximum(np.abs(dy), np.abs(dx))
    inner, annulus = d <= box, (d >= ring[0]) & (d <= ring[1])
    core = patch[:, inner]
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        bg = np.nanmedian(patch[:, annulus], axis=1)
    flux = core.sum(axis=1) - inner.sum() * bg
    flux[~np.isfinite(core).all(axis=1)] = np.nan
    out[inside] = flux
    return out


def star_scale(img: np.ndarray, ref: np.ndarray, xy: np.ndarray, ref_noise: float) -> float | None:
    """How bright the frame's stars are against the reference's (median ratio), or None with too few."""
    fi, fr = fluxes(img, xy), fluxes(ref, xy)
    ok = np.isfinite(fi) & np.isfinite(fr) & (fr > 50 * ref_noise)
    if ok.sum() < MIN_STARS:
        return None
    ok &= fr <= np.percentile(fr[ok], 90)            # the brightest tenth may be saturated
    if ok.sum() < MIN_STARS:
        return None
    return float(np.median(fi[ok] / fr[ok]))


def normalize(img: np.ndarray, ref: np.ndarray, xy: np.ndarray, ref_noise: float, ref_level: float
              ) -> tuple[np.ndarray, float, float, str]:
    """frame ≈ s · reference + P → (frame − P) / s, s, the change of gradient P (peak to peak, in % of the
    reference's sky) and how s was found ("stars", "blocks", or "none" when neither worked)."""
    how = "stars"
    s = star_scale(img, ref, xy, ref_noise)
    vi, x, y = block_medians(img)
    vr, _, _ = block_medians(ref)
    if s is None and _structured(vr, ref_noise):
        how = "blocks"
        _, s = fit_surface(vi, x, y, GRADIENT_DEGREE, extra=vr)
    if s is None or not 0.2 <= s <= 5.0:
        how, s = "none", 1.0
    coef, _ = fit_surface(vi - s * vr, x, y, GRADIENT_DEGREE)
    on_blocks = surface(coef, x, y, GRADIENT_DEGREE)[np.isfinite(vi)]
    change = float((on_blocks.max() - on_blocks.min()) / s / ref_level * 100) if on_blocks.size and ref_level > 0 else 0.0
    return (img - full_surface(coef, img.shape, GRADIENT_DEGREE)) / s, float(s), round(change, 2), how


def _structured(blocks: np.ndarray, ref_noise: float) -> bool:
    """Whether the reference shows enough of the target, beyond a smooth gradient, for a scale fitted on blocks
    to mean anything (an empty field leaves the scale and the sky level indistinguishable)."""
    ny, nx = blocks.shape
    xs = (np.arange(nx) + 0.5) / nx - 0.5
    ys = (np.arange(ny) + 0.5) / ny - 0.5
    x, y = np.meshgrid(xs, ys)
    coef, _ = fit_surface(blocks, x, y, GRADIENT_DEGREE)
    resid = (blocks - surface(coef, x, y, GRADIENT_DEGREE))[np.isfinite(blocks)]
    # A block median of (BLOCK/2)² samples has noise ≈ 1.25 σ / (BLOCK/2).
    return resid.size > 10 and float(np.std(resid)) > 5 * 1.25 * ref_noise / (BLOCK / 2)


def own_gradient(img: np.ndarray) -> float:
    """A frame's own gradient: a plane on its block medians, peak to peak over its median (for picking
    the calmest frame as the base of a reference)."""
    v, x, y = block_medians(img)
    coef, _ = fit_surface(v, x, y, 1)
    plane = surface(coef, x, y, 1)[np.isfinite(v)]
    level = float(np.nanmedian(v)) if np.isfinite(v).any() else 0.0
    return float((plane.max() - plane.min()) / level) if plane.size and level > 0 else float("inf")


def reject(x: np.ndarray, ref: np.ndarray, noise: float, ref_noise: float, ref_bg: float) -> tuple[np.ndarray, float]:
    """`x` with its outliers against the reference set to NaN, and the fraction rejected."""
    signal = np.maximum(ref - ref_bg, 0)
    tol = REJECT_SIGMA * np.sqrt(noise ** 2 + ref_noise ** 2 + (REJECT_RELATIVE * signal) ** 2)
    with np.errstate(invalid="ignore"):
        bad = np.abs(x - ref) > tol            # NaN in the reference (no coverage there) rejects nothing
    finite = np.isfinite(x)
    n = int(finite.sum())
    out = x.copy()
    out[bad] = np.nan
    return out, (float((bad & finite).sum()) / n if n else 0.0)


def reference(images: list[np.ndarray], noises: list[float], xy: np.ndarray) -> dict[str, Any]:
    """A filter's reference image from a few registered lights: each normalised to the calmest of them,
    then their median."""
    base = int(np.argmin([own_gradient(im) for im in images]))
    b_img = images[base]
    b_noise = noises[base]
    level = float(np.nanmedian(b_img))
    stacked, scaled_noise = [], []
    for i, im in enumerate(images):
        if i == base:
            stacked.append(im)
            scaled_noise.append(noises[i])
            continue
        out, s, _, _ = normalize(im, b_img, xy, b_noise, level)
        stacked.append(out)
        scaled_noise.append(noises[i] / s)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        ref = np.nanmedian(np.stack(stacked), axis=0).astype(np.float32)
    if len(stacked) >= 3:      # under half the frames: no reference there (the edges of the dither)
        count = np.isfinite(np.stack(stacked)).sum(axis=0)
        ref[count < max(2, len(stacked) // 2)] = np.nan
    ref_noise = pixel_noise(ref)
    if not math.isfinite(ref_noise) or ref_noise <= 0:
        ref_noise = float(np.median(scaled_noise)) / math.sqrt(len(stacked))
    return {"image": ref, "noise": ref_noise, "level": float(np.nanmedian(ref)), "unit": float(np.median(scaled_noise)),
            "base": base, "frames": len(stacked)}


# ---------------------------------------------------------------------------- worker side

_NPY: dict[str, np.ndarray] = {}


def _npy(path: str) -> np.ndarray:
    """Flats and references, kept in the worker (a handful at a time)."""
    got = _NPY.get(path)
    if got is None:
        if len(_NPY) >= 6:
            _NPY.pop(next(iter(_NPY)))
        got = _NPY[path] = np.load(path)
    return got


def master_flat(task: dict[str, Any]) -> tuple[str, np.ndarray | None, str | None]:
    """A night's flats for one filter: pedestal off, binned like the lights, median, normalised to 1."""
    from .preview import _load

    try:
        frames = [bin_mean(_load(Path(p)) - task["pedestal"], task["bin"]) for p in task["paths"]]
        shapes = {f.shape for f in frames}
        if len(shapes) > 1:
            raise ValueError("flats of different sizes")
        flat = np.median(np.stack(frames), axis=0)
        h, w = flat.shape
        med = float(np.median(flat[h // 4: 3 * h // 4, w // 4: 3 * w // 4]))
        if med <= 0:
            raise ValueError("flat level at or below the pedestal")
        return task["key"], (flat / med).astype(np.float32), None
    except Exception as exc:  # noqa: BLE001 — a night without a usable flat is stacked without one
        return task["key"], None, f"{type(exc).__name__}: {exc}"


def process(task: dict[str, Any]) -> dict[str, Any]:
    """One light: stars, registration, calibration, resampling; in "stack" mode also normalised,
    rejected and weighted against the filter's reference. Runs in a worker process."""
    from . import framing
    from .preview import _load

    out: dict[str, Any] = {"path": task["path"], "size": task["size"], "stars": None, "error": None, "image": None}
    try:
        img = _load(Path(task["path"]))
        if list(img.shape) != list(task["rawShape"]):
            raise ValueError(f"{img.shape[1]}×{img.shape[0]} px, the reference frame is {task['rawShape'][1]}×{task['rawShape'][0]}")
        if task.get("stars"):
            stars = framing.stars_from_dict(task["stars"])
        else:
            stars = framing.detect_image(img, int(task.get("xbin") or 1))
            out["stars"] = framing.stars_to_dict(stars)
        fit = framing.register(framing.stars_from_dict(task["refStars"]), stars)
        if fit is None:
            raise ValueError("its stars do not match the reference frame's")
        b = task["bin"]
        cal = bin_mean(img - np.float32(task["pedestal"]), b)
        del img
        if task.get("flat"):
            flat = _npy(task["flat"])
            if flat.shape == cal.shape:
                cal /= np.maximum(flat.astype(np.float32), 0.05)
        noise = pixel_noise(cal)
        image = warp(cal, fit.A, fit.t, b, tuple(task["shape"]))
        out["matches"] = fit.matches
        if task["mode"] == "warp":
            out.update(image=image, noise=noise)
            return out
        ref = _npy(task["reference"])
        xy = np.asarray(task["refXY"], dtype=np.float64).reshape(-1, 2)
        x, s, change, how = normalize(image, ref, xy, task["refNoise"], task["refLevel"])
        noise_n = noise / s
        x, rejected = reject(x, ref, noise_n, task["refNoise"], task["refLevel"])
        out.update(image=x, noise=noise_n, scale=round(s, 4), gradient=change, how=how, rejected=round(rejected, 4),
                   weight=float((task["unit"] / noise_n) ** 2) if noise_n > 0 else 0.0)
    except Exception as exc:  # noqa: BLE001 — one bad light is reported and left out
        out["error"] = f"{type(exc).__name__}: {exc}" if not isinstance(exc, ValueError) else str(exc)
        out["image"] = None
    return out


# ---------------------------------------------------------------------------- partials and views

def pack(mean: np.ndarray, weight: np.ndarray, level: float) -> tuple[np.ndarray, np.ndarray]:
    """A night's partial as stored: weighted mean less the reference's sky level (precise near the sky, where the
    noise matters) and weight, both float16."""
    m = np.where(weight > 0, mean - level, 0.0)
    return np.clip(np.nan_to_num(m), -FLOAT16_MAX, FLOAT16_MAX).astype(np.float16), weight.astype(np.float16)


def combine(parts: list[tuple[np.ndarray, np.ndarray]]) -> tuple[np.ndarray, np.ndarray]:
    """Partials (float16 mean, weight) → (weighted mean, NaN where nothing; total weight)."""
    S = W = None
    for m16, w16 in parts:
        w = w16.astype(np.float32)
        mw = m16.astype(np.float32) * w
        S = mw if S is None else S + mw
        W = w if W is None else W + w
    if S is None:
        raise ValueError("no partials")
    with np.errstate(invalid="ignore", divide="ignore"):
        img = np.where(W > 0, S / W, np.nan).astype(np.float32)
    return img, W


def crop_box(weight: np.ndarray, frac: float = 0.75, edge: float = 0.98) -> tuple[int, int, int, int]:
    """(top, bottom, left, right): the part every dithered frame mostly covers. Edges are trimmed, the
    worst first, until each row and column of the border is `edge` covered by `frac` of the peak weight."""
    peak = float(np.percentile(weight[weight > 0], 99)) if (weight > 0).any() else 0.0
    good = weight >= frac * peak
    t, b, l, r = 0, good.shape[0], 0, good.shape[1]
    while b - t > 8 and r - l > 8:
        sides = {"t": good[t, l:r].mean(), "b": good[b - 1, l:r].mean(), "l": good[t:b, l].mean(), "r": good[t:b, r - 1].mean()}
        worst = min(sides, key=sides.get)
        if sides[worst] >= edge:
            break
        if worst == "t":
            t += 1
        elif worst == "b":
            b -= 1
        elif worst == "l":
            l += 1
        else:
            r -= 1
    return t, b, l, r


def remove_background(img: np.ndarray) -> tuple[np.ndarray, float]:
    """The stack's own gradient taken off for display → (image, gradient peak to peak in % of the sky)."""
    v, x, y = block_medians(img, DISPLAY_BLOCK)
    finite = np.isfinite(v)
    if finite.sum() < 20:
        return img, 0.0
    keep = finite & (v <= np.nanpercentile(v, DISPLAY_FRACTION * 100))
    coef = np.zeros(len(_terms(np.zeros(1), np.zeros(1), DISPLAY_DEGREE)))
    for _ in range(3):
        coef, _ = fit_surface(v, x, y, DISPLAY_DEGREE, keep=keep)
        resid = v - surface(coef, x, y, DISPLAY_DEGREE)
        keep = finite & (resid <= np.nanpercentile(resid[finite], DISPLAY_FRACTION * 100))
    model = full_surface(coef, img.shape, DISPLAY_DEGREE)
    level = float(np.nanmedian(model))
    on = surface(coef, x, y, DISPLAY_DEGREE)[finite]
    sky = float(np.nanmedian(v))
    return img - model + level, (float((on.max() - on.min()) / sky * 100) if sky > 0 else 0.0)


STRETCH_SKY = 0.15          # where the sky lands on the display (0 black … 1 white)
SHADOWS_CLIP = 2.8          # the black point: the sky less 2.8 × its noise (MAD), as PixInsight's STF
WHITE_MARGIN = 1.5          # the white point: the sky plus 1.5 × the brightest nebula above it
STAR_FREE_PX = 5            # a median this wide (on every other pixel) wipes the stars and keeps the nebula


def stretch_params(img: np.ndarray) -> dict[str, float]:
    """The display stretch of an image, to apply to it or to any other stack of the same filter.

    Black point as PixInsight's STF (sky − 2.8 MAD). White point from the *nebula*, not the stars: the 99.95th percentile
    of the image with its stars wiped by a median, taken 1.5 times above the sky, so the target gets the display's range
    and only stars reach white (on NGC 281 the nebula peaks ~85 ADU above the sky, the stars ~3700). Between them an
    arcsinh curve whose strength puts the sky at STRETCH_SKY: it compresses highlights where STF's midtones curve pins
    them to white, so a core keeps its detail however deep the stack.
    """
    from scipy.ndimage import median_filter

    finite = img[np.isfinite(img)]
    if finite.size == 0:
        return {"black": 0.0, "white": 1.0, "beta": 1e-6}
    sample = finite[:: max(1, finite.size // 500_000)]
    sky = float(np.median(sample))
    sigma = 1.4826 * float(np.median(np.abs(sample - sky))) or 1.0
    black = max(sky - SHADOWS_CLIP * sigma, float(np.percentile(sample, 0.01)))
    starless = median_filter(np.nan_to_num(img[::2, ::2], nan=sky), size=STAR_FREE_PX)
    top = float(np.percentile(starless, 99.95))
    white = sky + WHITE_MARGIN * (top - sky)
    # An empty field: the faint end still gets room; a nebula never brighter than the stars' own top.
    white = min(max(white, sky + 30 * sigma), float(np.percentile(sample, 99.995)))
    if white <= black:
        white = black + 1.0
    return {"black": black, "white": white, "beta": _asinh_strength((sky - black) / (white - black), STRETCH_SKY)}


def _asinh_strength(sky: float, target: float) -> float:
    """β with asinh(β·sky) / asinh(β) = target (it rises from `sky` at β → 0, a linear display, towards 1)."""
    if not 0 < sky < target:
        return 1e-6
    lo, hi = math.log(1e-6), math.log(1e9)
    for _ in range(60):
        mid = (lo + hi) / 2
        b = math.exp(mid)
        if math.asinh(b * sky) / math.asinh(b) < target:
            lo = mid
        else:
            hi = mid
    return math.exp((lo + hi) / 2)


def apply_stretch(img: np.ndarray, p: dict[str, float]) -> np.ndarray:
    x = np.clip((img - p["black"]) / (p["white"] - p["black"]), 0, 1)
    b = p["beta"]
    y = np.arcsinh(b * x) / math.asinh(b) if b > 1e-5 else x
    return np.nan_to_num(y).astype(np.float32)


def stretch(img: np.ndarray, p: dict[str, float] | None = None) -> np.ndarray:
    """An image on the display, 0–1: with `p` (another stack's stretch: the same mapping, so stacks compare), else its own."""
    return apply_stretch(img, p or stretch_params(img))


PALETTES = {
    "SHO": ("S", "H", "O"),
    "HOO": ("H", "O", "O"),
    "RGB": ("R", "G", "B"),
}


def views(filters: list[str]) -> list[str]:
    """The filters on their own, then the colour views they allow (LRGB when L is there too)."""
    have = set(filters)
    out = list(filters)
    for name, chans in PALETTES.items():
        if set(chans) <= have:
            out.append(name)
    if {"L", "R", "G", "B"} <= have:
        out.append("LRGB")
    return out


def scnr(rgb: np.ndarray) -> np.ndarray:
    """Green taken out like PixInsight's SCNR (Average Neutral, amount 1, preserve lightness): green is capped at the
    mean of red and blue, then each pixel is scaled back to its luminance (CIE L* follows the luminance alone), so the
    Hα that SHO puts in green turns gold instead of going dark."""
    def lum(x: np.ndarray) -> np.ndarray:
        return 0.2126 * x[..., 0] + 0.7152 * x[..., 1] + 0.0722 * x[..., 2]

    before = lum(rgb)
    out = rgb.copy()
    out[..., 1] = np.minimum(rgb[..., 1], (rgb[..., 0] + rgb[..., 2]) / 2)
    gain = np.where(lum(out) > 1e-6, before / np.maximum(lum(out), 1e-6), 1.0)
    out = np.clip(out * gain[..., None], 0, 1)
    # Where red or blue clipped on the way back up, the cap again: a little lightness lost rather than green back.
    out[..., 1] = np.minimum(out[..., 1], (out[..., 0] + out[..., 2]) / 2)
    return out


def render(channels: dict[str, np.ndarray], view: str, params: dict[str, dict[str, float]] | None = None) -> np.ndarray:
    """Stretched 8-bit image of a view: one filter (grey), or a palette, each channel stretched on its own (with
    `params[filter]` when given: the whole stack's stretch, the same at every slider position); SHO with its green cast
    removed (SCNR)."""
    params = params or {}
    if view in channels:
        return (stretch(channels[view], params.get(view)) * 255).astype(np.uint8)
    names = PALETTES.get("RGB" if view == "LRGB" else view)
    if names is None:
        raise KeyError(view)
    st = {n: stretch(channels[n], params.get(n)) for n in set(names)}
    rgb = np.stack([st[n] for n in names], axis=-1)
    if view == "SHO":
        rgb = scnr(rgb)
    if view == "LRGB":
        lum = stretch(channels["L"], params.get("L"))
        mean = rgb.mean(axis=-1, keepdims=True)
        rgb = np.clip(rgb * (lum[..., None] / np.maximum(mean, 1e-3)), 0, 1)
    return (rgb * 255).astype(np.uint8)
