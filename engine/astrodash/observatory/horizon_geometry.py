"""Horizon scan geometry: where a frame's pixels point in alt/az, and where the sky ends in it (pure, no I/O).

Conventions
* RA/Dec are J2000 degrees (NINA's slews and plate solves); alt/az are of date, azimuth from north through east.
  J2000 → date is precession only (Meeus ch. 21); nutation and aberration (< 30″) and refraction are ignored.
* A frame is a gnomonic projection around its centre. Pixels: x right, y down (rows of the PNG).
  `pa` is the position angle of the image's up (−y) direction, from north through east (NINA's PositionAngle).
  Not flipped, an image with north up has east on the left (the sky as seen); `flipped` mirrors that.
* The horizon is a profile over fixed azimuth bins (`BinProfile`), the same bins for every frame of a scan. In each
  bin a frame's star density is compared, cell by cell from the top down, with the reference density (stars/deg² at
  the reference altitude, scaled for airmass, and down to the frame's own sky's when that is sparser): the sky ends
  at the top of the highest pair of starless cells with no more sky than starless cells below. Stars are counted
  over a window around the bin wide enough on the sky (azimuth × cos alt) for an empty cell to mean something.
  Fewer stars than the sky's but not none (a light dome, haze) stays sky with low confidence.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Iterable

import numpy as np

D2R = math.pi / 180.0

SKY_RATIO = 0.3          # density ≥ this × expected: sky
BLOCK_RATIO = 0.08       # below this × expected: no stars, obstructed; in between: sky, low confidence
MIN_EXPECTED = 6.0       # stars expected per cell (cells grow until they hold this many): P(0 | sky) ≈ 0.25 %
MIN_CELL_DEG = 0.3       # the counting window is widened until cells this tall can hold MIN_EXPECTED stars …
WINDOW_MAX_FRAC = 0.5    # … but no wider than this fraction of the frame's width
LOCAL_BAND = 0.3         # the top of a frame (this fraction of it, by altitude) gives its own sky's star density
LOCAL_MIN = 0.2          # the frame's sky may have down to this × the reference's stars (galactic latitude)
EXTINCTION = 0.1         # log10 of star counts lost per unit of airmass (≈ k 0.3 mag × slope 0.35)
GRID_X, GRID_Y = 64, 48  # pixels sampled per frame to map its footprint


# ---------------------------------------------------------------------------- time, precession, alt/az

def julian_day(t: float) -> float:
    """Unix seconds → Julian day (UTC; ΔT ignored)."""
    return t / 86400.0 + 2440587.5


def lst_deg(jd: float, lon_east: float) -> float:
    return (280.46061837 + 360.98564736629 * (jd - 2451545.0) + lon_east) % 360.0


def _precess(ra, dec, zeta, z, theta):
    ra, dec = np.asarray(ra, dtype=float) * D2R, np.asarray(dec, dtype=float) * D2R
    a = np.cos(dec) * np.sin(ra + zeta)
    b = math.cos(theta) * np.cos(dec) * np.cos(ra + zeta) - math.sin(theta) * np.sin(dec)
    c = math.sin(theta) * np.cos(dec) * np.cos(ra + zeta) + math.cos(theta) * np.sin(dec)
    return (np.arctan2(a, b) + z) / D2R % 360.0, np.arcsin(np.clip(c, -1, 1)) / D2R


def _angles(jd: float) -> tuple[float, float, float]:
    t = (jd - 2451545.0) / 36525.0
    s = D2R / 3600.0
    zeta = (2306.2181 * t + 0.30188 * t * t + 0.017998 * t**3) * s
    z = (2306.2181 * t + 1.09468 * t * t + 0.018203 * t**3) * s
    theta = (2004.3109 * t - 0.42665 * t * t - 0.041833 * t**3) * s
    return zeta, z, theta


def j2000_to_date(ra, dec, jd: float):
    zeta, z, theta = _angles(jd)
    return _precess(ra, dec, zeta, z, theta)


def date_to_j2000(ra, dec, jd: float):
    zeta, z, theta = _angles(jd)
    return _precess(ra, dec, -z, -zeta, -theta)


def radec_to_altaz(ra, dec, jd: float, lat: float, lon: float):
    """J2000 RA/Dec (deg) → (alt, az) of date (deg); arrays welcome."""
    ra_d, dec_d = j2000_to_date(ra, dec, jd)
    h = (lst_deg(jd, lon) - ra_d) * D2R
    d, phi = dec_d * D2R, lat * D2R
    alt = np.arcsin(np.clip(math.sin(phi) * np.sin(d) + math.cos(phi) * np.cos(d) * np.cos(h), -1, 1))
    az = np.arctan2(-np.cos(d) * np.sin(h), np.sin(d) * math.cos(phi) - np.cos(d) * np.cos(h) * math.sin(phi))
    return alt / D2R, az / D2R % 360.0


def altaz_to_radec(alt, az, jd: float, lat: float, lon: float):
    """(alt, az) of date (deg) → J2000 RA/Dec (deg)."""
    a, z, phi = np.asarray(alt, dtype=float) * D2R, np.asarray(az, dtype=float) * D2R, lat * D2R
    dec = np.arcsin(np.clip(math.sin(phi) * np.sin(a) + math.cos(phi) * np.cos(a) * np.cos(z), -1, 1))
    h = np.arctan2(-np.sin(z) * np.cos(a), np.sin(a) * math.cos(phi) - np.cos(a) * np.cos(z) * math.sin(phi))
    ra_d = (lst_deg(jd, lon) - h / D2R) % 360.0
    return date_to_j2000(ra_d, dec / D2R, jd)


def airmass(alt) -> np.ndarray:
    """Kasten & Young (1989): finite at the horizon."""
    a = np.maximum(np.asarray(alt, dtype=float), 0.0)
    return 1.0 / (np.sin(a * D2R) + 0.50572 * (a + 6.07995) ** -1.6364)


def wrap180(d):
    return (np.asarray(d, dtype=float) + 180.0) % 360.0 - 180.0


# ---------------------------------------------------------------------------- frames

@dataclass
class Frame:
    """A frame's projection: centre (J2000 deg), position angle (deg), scale (deg/px), size (px)."""

    ra: float
    dec: float
    pa: float
    scale: float
    w: int
    h: int
    flipped: bool = False

    def _basis(self) -> tuple[np.ndarray, np.ndarray]:
        p = self.pa * D2R
        up = np.array([math.sin(p), math.cos(p)])          # (east, north)
        right = np.array([-math.cos(p), math.sin(p)])      # west when north is up
        return up, (-right if self.flipped else right)

    def pixel_to_radec(self, x, y):
        x, y = np.asarray(x, dtype=float), np.asarray(y, dtype=float)
        up, right = self._basis()
        dx, dy = x - (self.w - 1) / 2, (self.h - 1) / 2 - y
        xi = (dx * right[0] + dy * up[0]) * self.scale * D2R
        eta = (dx * right[1] + dy * up[1]) * self.scale * D2R
        a0, d0 = self.ra * D2R, self.dec * D2R
        den = math.cos(d0) - eta * math.sin(d0)
        ra = a0 + np.arctan2(xi, den)
        dec = np.arctan2(math.sin(d0) + eta * math.cos(d0), np.hypot(xi, den))
        return ra / D2R % 360.0, dec / D2R

    def radec_to_pixel(self, ra, dec):
        """Pixels of (ra, dec); NaN on the far side of the sky."""
        a, d = np.asarray(ra, dtype=float) * D2R, np.asarray(dec, dtype=float) * D2R
        a0, d0 = self.ra * D2R, self.dec * D2R
        cosc = math.sin(d0) * np.sin(d) + math.cos(d0) * np.cos(d) * np.cos(a - a0)
        with np.errstate(divide="ignore", invalid="ignore"):
            xi = np.where(cosc > 0, np.cos(d) * np.sin(a - a0) / cosc, np.nan) / D2R / self.scale
            eta = np.where(cosc > 0, (math.cos(d0) * np.sin(d) - math.sin(d0) * np.cos(d) * np.cos(a - a0)) / cosc,
                           np.nan) / D2R / self.scale
        up, right = self._basis()
        # (xi, eta) = dx·right + dy·up; right ⟂ up (unit vectors), so dx = (xi,eta)·right, dy = (xi,eta)·up
        dx = xi * right[0] + eta * right[1]
        dy = xi * up[0] + eta * up[1]
        return dx + (self.w - 1) / 2, (self.h - 1) / 2 - dy

    @property
    def fov(self) -> tuple[float, float]:
        return self.w * self.scale, self.h * self.scale


def frame_at(alt: float, az: float, jd: float, lat: float, lon: float, pa: float, scale: float, w: int, h: int,
             flipped: bool = False) -> Frame:
    ra, dec = altaz_to_radec(alt, az, jd, lat, lon)
    return Frame(float(ra), float(dec), pa, scale, w, h, flipped)


def grid_altaz(fr: Frame, jd: float, lat: float, lon: float, nx: int = GRID_X, ny: int = GRID_Y):
    """(alt, az unwrapped around the centre's azimuth, cell area in deg²) of a grid of pixels over the frame."""
    xs = (np.arange(nx) + 0.5) * fr.w / nx - 0.5
    ys = (np.arange(ny) + 0.5) * fr.h / ny - 0.5
    gx, gy = np.meshgrid(xs, ys)
    ra, dec = fr.pixel_to_radec(gx.ravel(), gy.ravel())
    alt, az = radec_to_altaz(ra, dec, jd, lat, lon)
    _, az_c = radec_to_altaz(fr.ra, fr.dec, jd, lat, lon)
    az = float(az_c) + wrap180(az - az_c)
    return alt, az, (fr.w * fr.scale / nx) * (fr.h * fr.scale / ny)


def footprint(fr: Frame, jd: float, lat: float, lon: float, n: int = 6) -> list[tuple[float, float]]:
    """The frame's outline in (az, alt), corners and `n` points per side, az unwrapped around the centre."""
    w, h = fr.w - 1, fr.h - 1
    t = np.linspace(0, 1, n, endpoint=False)
    xs = np.concatenate([t * w, np.full(n, w), (1 - t) * w, np.zeros(n)])
    ys = np.concatenate([np.zeros(n), t * h, np.full(n, h), (1 - t) * h])
    ra, dec = fr.pixel_to_radec(xs, ys)
    alt, az = radec_to_altaz(ra, dec, jd, lat, lon)
    _, az_c = radec_to_altaz(fr.ra, fr.dec, jd, lat, lon)
    az = float(az_c) + wrap180(az - az_c)
    return [(round(float(a), 3), round(float(b), 3)) for a, b in zip(az, alt)]


def az_span(fr: Frame, jd: float, lat: float, lon: float, alt: float | None = None) -> tuple[float, float]:
    """The azimuths the frame covers at altitude `alt` (default its centre's): (lo, hi), unwrapped."""
    galt, gaz, _ = grid_altaz(fr, jd, lat, lon)
    if alt is None:
        alt = float(radec_to_altaz(fr.ra, fr.dec, jd, lat, lon)[0])
    band = max(fr.scale * min(fr.w, fr.h) * 0.05, 0.05)
    sel = np.abs(galt - alt) <= band
    if sel.sum() < 2:
        sel = np.abs(galt - alt) <= 3 * band
    if sel.sum() < 2:
        return float(gaz.min()), float(gaz.max())
    return float(gaz[sel].min()), float(gaz[sel].max())


def usable_az_span(fr: Frame, jd: float, lat: float, lon: float, min_frac: float = 0.55) -> tuple[float, float]:
    """The azimuths where the frame covers at least `min_frac` of its height (what `analyse` judges), unwrapped.
    Narrower than the frame's width when it is turned: its corners don't count."""
    galt, gaz, _ = grid_altaz(fr, jd, lat, lon)
    need = min_frac * alt_span(fr, jd, lat, lon)
    step = max(fr.scale * min(fr.w, fr.h) / 24, 0.01)
    lo, hi = float(gaz.min()), float(gaz.max())
    ok = []
    for c in np.arange(lo + step / 2, hi, step):
        sel = np.abs(gaz - c) <= step / 2
        if sel.sum() >= 2 and float(galt[sel].max() - galt[sel].min()) >= need:
            ok.append(c)
    if not ok:
        return az_span(fr, jd, lat, lon)
    return float(min(ok) - step / 2), float(max(ok) + step / 2)


def alt_span(fr: Frame, jd: float, lat: float, lon: float) -> float:
    """The frame's height in altitude (deg) through its centre's azimuth."""
    galt, gaz, _ = grid_altaz(fr, jd, lat, lon)
    _, az_c = radec_to_altaz(fr.ra, fr.dec, jd, lat, lon)
    band = max(fr.scale * min(fr.w, fr.h) * 0.05, 0.05)
    sel = np.abs(gaz - float(az_c)) <= band
    if sel.sum() < 2:
        return float(galt.max() - galt.min())
    return float(galt[sel].max() - galt[sel].min())


# ---------------------------------------------------------------------------- stars

@dataclass
class Detection:
    xy: np.ndarray                 # (n, 2) pixels
    background: float              # median sky level of the frame (image units)
    w: int
    h: int


def detect_stars(img: np.ndarray, sigma: float = 5.0) -> Detection:
    """Stars of a (stretched or linear) single-channel image, with sep and a local background mesh."""
    import sep

    data = np.ascontiguousarray(img, dtype=np.float32)
    if data.ndim == 3:
        data = np.ascontiguousarray(data.mean(axis=2), dtype=np.float32)
    data = np.nan_to_num(data, nan=float(np.nanmedian(data)))
    bkg = sep.Background(data, bw=48, bh=48)
    sub = data - bkg.back()
    sep.set_extract_pixstack(3_000_000)
    sep.set_sub_object_limit(4096)
    try:
        objs = sep.extract(sub, sigma, err=bkg.globalrms, minarea=3)
    except Exception:  # noqa: BLE001 — sep gives up on pathological frames (all lit): no stars
        objs = np.zeros(0, dtype=[("x", "f8"), ("y", "f8"), ("npix", "i4"), ("a", "f8"), ("b", "f8")])
    if len(objs):
        keep = (objs["npix"] <= 1500) & (objs["a"] <= 3.0 * np.maximum(objs["b"], 1e-3))
        objs = objs[keep]
    xy = np.column_stack([objs["x"], objs["y"]]) if len(objs) else np.zeros((0, 2))
    return Detection(xy.astype(np.float64), float(np.median(bkg.back())), data.shape[1], data.shape[0])


def density(det: Detection, fr: Frame) -> float:
    """Stars per deg² over the whole frame."""
    fw, fh = fr.fov
    return len(det.xy) / max(fw * fh, 1e-9)


def expected_density(ref: float, ref_alt: float, alt) -> np.ndarray:
    """The reference density moved to altitude `alt`: fewer stars through more air."""
    return ref * 10 ** (-EXTINCTION * (airmass(alt) - airmass(ref_alt)))


# ---------------------------------------------------------------------------- the profile

@dataclass
class Bin:
    lb: float                       # the horizon is above this (deg) …
    ub: float                       # … and below this
    edge: float | None = None       # measured directly (a sky / no-star boundary inside a frame)
    edge_q: float = 0.0             # how central that edge was in its frame (1 = mid-frame): a better one replaces it
    low: bool = False               # a light dome or haze above the edge: sky with fewer stars than expected
    seen: bool = False
    status: str = "pending"         # pending | measured | cloud | moon | nogo | limit

    def resolved(self, tol: float) -> bool:
        return self.status in ("cloud", "moon", "nogo") or self.edge is not None or self.ub - self.lb <= 2 * tol

    def alt(self, floor: float, ceiling: float) -> float | None:
        if self.status in ("cloud", "moon", "nogo") or not self.seen:
            return None
        if self.edge is not None:
            return self.edge
        if self.ub <= floor:
            return floor           # sky down to the floor or below: the floor (status limit)
        if self.lb >= ceiling:
            return self.lb         # obstructed even above the ceiling (status limit)
        if self.ub - self.lb > 2.0:
            return None            # only loosely bracketed: unknown (the site's current profile stays there)
        return (self.lb + self.ub) / 2


@dataclass
class BinProfile:
    """The horizon over azimuth bins [az0, az1) of width `res`, with what the frames said in each."""

    az0: float
    az1: float
    res: float
    floor: float
    ceiling: float
    tol: float
    bins: list[Bin] = field(default_factory=list)

    def __post_init__(self) -> None:
        if not self.bins:
            n = max(1, int(math.ceil((self.az1 - self.az0) / self.res - 1e-9)))
            self.bins = [Bin(lb=-5.0, ub=90.0) for _ in range(n)]

    def center(self, i: int) -> float:
        return (self.az0 + (i + 0.5) * self.res) % 360.0

    def index(self, az: float) -> int | None:
        off = (az - self.az0) % 360.0
        i = int(off // self.res)
        return i if 0 <= i < len(self.bins) and off < (self.az1 - self.az0) + 1e-9 else None

    def indices_between(self, lo: float, hi: float) -> list[int]:
        """Bins whose centre lies within [lo, hi] (unwrapped degrees)."""
        out = []
        for i in range(len(self.bins)):
            c = self.center(i)
            c = lo + ((c - lo) % 360.0)
            if c <= hi:
                out.append(i)
        return out

    def mark(self, lo: float, hi: float, status: str) -> None:
        for i in self.indices_between(lo, hi):
            b = self.bins[i]
            if b.status == "pending" and not b.seen:
                b.status = status

    def as_list(self) -> list[dict[str, Any]]:
        out = []
        for i, b in enumerate(self.bins):
            a = b.alt(self.floor, self.ceiling)
            status = b.status
            if status == "pending" and b.seen:
                status = "measured" if b.edge is not None or b.ub - b.lb <= 2 * self.tol else "partial"
            if status in ("measured", "partial") and a is not None and (b.ub <= self.floor or b.lb >= self.ceiling):
                status = "limit"
            out.append({"az": round(self.center(i), 3), "alt": None if a is None else round(float(a), 2),
                        "lb": round(b.lb, 2), "ub": round(b.ub, 2), "status": status, "low": b.low})
        return out


def _local_scale(galt: np.ndarray, cell_area: float, star_alt: np.ndarray, ref_density: float, ref_alt: float
                 ) -> float:
    """How many of the reference's stars this frame's own sky shows (≤ 1): the reference is overhead, the frame may
    look at a sparser part of the sky (high galactic latitude), which must not read as an obstruction. Measured in
    the top of the frame (fewer than LOCAL_MIN × expected there: obstructed or cloud, the reference stands)."""
    if not len(galt):
        return 1.0
    cut = float(np.quantile(galt, 1.0 - LOCAL_BAND))
    area = float((galt >= cut).sum()) * cell_area
    exp = float(np.mean(expected_density(ref_density, ref_alt, galt[galt >= cut]))) * area
    if exp < 4 * MIN_EXPECTED:
        return 1.0
    r = float((star_alt >= cut).sum()) / exp
    return 1.0 if r < LOCAL_MIN else float(min(1.0, r))


def analyse(prof: BinProfile, fr: Frame, det: Detection, jd: float, lat: float, lon: float,
            ref_density: float, ref_alt: float, sky_ratio: float = SKY_RATIO, block_ratio: float = BLOCK_RATIO,
            ) -> list[dict[str, Any]]:
    """Update the profile's bins with one frame; returns what each covered bin saw (for the mosaic):
    [{az, top, bottom, cells: [[alt_hi, alt_lo, "sky"|"low"|"blocked"]], edge}]."""
    galt, gaz, cell_area = grid_altaz(fr, jd, lat, lon)
    star_alt, star_az = np.zeros(0), np.zeros(0)
    if len(det.xy):
        sx = det.xy[:, 0] * fr.w / det.w
        sy = det.xy[:, 1] * fr.h / det.h
        ra, dec = fr.pixel_to_radec(sx, sy)
        star_alt, star_az = radec_to_altaz(ra, dec, jd, lat, lon)
        _, az_c = radec_to_altaz(fr.ra, fr.dec, jd, lat, lon)
        star_az = float(az_c) + wrap180(star_az - az_c)
    lo_az, hi_az = float(gaz.min()), float(gaz.max())
    centre_alt = float(radec_to_altaz(fr.ra, fr.dec, jd, lat, lon)[0])
    frame_h = alt_span(fr, jd, lat, lon)
    ref_density = ref_density * _local_scale(galt, cell_area, star_alt, ref_density, ref_alt)
    seen: list[dict[str, Any]] = []
    for i in prof.indices_between(lo_az, hi_az):
        c = prof.center(i)
        c = lo_az + ((c - lo_az) % 360.0)
        half = prof.res / 2
        in_bin = np.abs(gaz - c) <= half
        if in_bin.sum() < 6:
            continue
        top, bottom = float(galt[in_bin].max()), float(galt[in_bin].min())
        if top - bottom < 0.45 * frame_h:
            continue    # a corner of the (rotated) frame: too little of the bin to judge
        mid = (top + bottom) / 2
        rho = float(expected_density(ref_density, ref_alt, mid))
        cos_alt = max(math.cos(mid * D2R), 0.05)
        # Stars are counted over a window at least wide enough (on the sky: azimuth × cos alt) for cells of
        # MIN_CELL_DEG to expect MIN_EXPECTED stars; a bin alone is too narrow near the zenith or in a sparse field,
        # and zero stars in a cell then means nothing. Within the frame's usable width.
        win = max(half, MIN_EXPECTED / max(rho * max(prof.tol, MIN_CELL_DEG), 1e-6) / cos_alt / 2)
        win = min(win, max(half, (hi_az - lo_az) * WINDOW_MAX_FRAC / 2))
        in_win = np.abs(gaz - c) <= win
        width = float(in_win.sum()) * cell_area / max(top - bottom, 1e-6)   # sky degrees across the window
        # Cells tall enough to expect MIN_EXPECTED stars of the sky (at least 2 per half frame, else one cell: the
        # bin can then only be said all sky or all obstructed).
        cell_h = max(prof.tol, MIN_EXPECTED / max(rho * width, 1e-6))
        n = min(12, max(2, int((top - bottom) / cell_h))) if rho * width * (top - bottom) / 2 >= 2 else 1
        edges = np.linspace(top, bottom, n + 1)
        stars_in = np.abs(star_az - c) <= win if len(star_az) else np.zeros(0, dtype=bool)
        sa = star_alt[stars_in] if len(star_az) else np.zeros(0)
        ga = galt[in_win]
        cells = []
        for k in range(n):
            hi, lo = edges[k], edges[k + 1]
            area = float(((ga <= hi) & (ga > lo)).sum()) * cell_area
            if area <= 0:
                cells.append([hi, lo, None])
                continue
            count = float(((sa <= hi) & (sa > lo)).sum())
            exp = float(expected_density(ref_density, ref_alt, (hi + lo) / 2)) * area
            r = count / max(exp, 1e-9)
            cells.append([hi, lo, "sky" if r >= sky_ratio else ("low" if r >= block_ratio else "blocked")])
        cls = [c3[2] for c3 in cells]
        b = prof.bins[i]
        b.seen = True
        if b.status in ("cloud", "moon", "nogo"):
            b.status = "pending"
        # The sky ends at the top of the first pair of starless cells (one alone is chance, or a single cell left)
        # that the obstruction goes on below: more sky than starless cells under the pair is chance too (few stars).
        edge_k = next((k for k in range(len(cls) - 1) if cls[k] == "blocked" and cls[k + 1] == "blocked"
                       and cls[k + 2:].count("sky") <= cls[k + 2:].count("blocked")), None)
        if edge_k is None and len(cls) == 1 and cls[0] == "blocked":
            edge_k = 0
        edge = None
        if edge_k is None:
            if cls and cls[-1] != "blocked":
                b.ub = min(b.ub, bottom)                   # sky to the bottom of the frame
        elif edge_k == 0:
            b.lb = max(b.lb, top)                          # obstructed from the top of the frame
        else:
            edge = float(edges[edge_k])                    # the bottom of the last sky cell
            q = 1.0 - min(1.0, abs(edge - centre_alt) / max(frame_h / 2, 1e-6))
            if b.edge is None or q >= b.edge_q or abs(edge - b.edge) <= prof.tol:
                b.edge, b.edge_q, b.lb, b.ub = edge, q, edge - prof.tol / 2, edge + prof.tol / 2
        if b.lb > b.ub:                                    # frames disagree (seeing, drift): split the difference
            b.lb, b.ub = sorted((b.lb, b.ub))
        # Low confidence: fewer stars than the sky's above the edge, not counting the cell just above it (partly
        # below the horizon, or dimmed by the air there).
        stop = len(cls) if edge_k is None else max(0, edge_k - 1)
        if any(s == "low" for s in cls[:stop]):
            b.low = True
        seen.append({"az": round(c % 360.0, 3), "top": round(top, 3), "bottom": round(bottom, 3),
                     "cells": [[round(float(h), 3), round(float(l), 3), s] for h, l, s in cells],
                     "edge": None if edge is None else round(edge, 3)})
    return seen


def next_altitude(prof: BinProfile, idx: Iterable[int], fov_alt: float, floor: float, ceiling: float) -> float | None:
    """Where the next frame of a column goes (its centre's altitude), None when the column is done.

    For each unresolved bin: if what it is known to be between fits in one frame, its middle; else near the edges
    already found in the column (the horizon is continuous, mostly), inside what is known of the bin; with no edge
    found yet, halfway (bisection). The median of those."""
    idx = list(idx)
    lo_c, hi_c = floor, ceiling
    pending = [prof.bins[i] for i in idx if not prof.bins[i].resolved(prof.tol)]
    # A bin can't be resolved beyond what the scan can look at: sky below the lowest frame, obstructed above the top.
    pending = [b for b in pending if not (b.ub <= lo_c - fov_alt / 2 + prof.tol or b.lb >= hi_c + fov_alt / 2 - prof.tol)]
    if not pending:
        return None
    found = sorted(prof.bins[i].edge for i in idx if prof.bins[i].edge is not None)
    hint = found[len(found) // 2] if found else None
    targets = []
    for b in pending:
        lo_b, hi_b = max(b.lb, lo_c - fov_alt / 2), min(b.ub, hi_c + fov_alt / 2)
        if hi_b - lo_b <= 1.6 * fov_alt or hint is None:
            targets.append((lo_b + hi_b) / 2)
        else:
            targets.append(min(max(hint, lo_b + 0.35 * fov_alt), hi_b - 0.35 * fov_alt))
    targets.sort()
    return float(min(max(targets[len(targets) // 2], lo_c), hi_c))


# ---------------------------------------------------------------------------- panorama

def reproject(img: np.ndarray, fr: Frame, jd: float, lat: float, lon: float, ppd: float
              ) -> tuple[np.ndarray, float, float]:
    """The frame resampled onto the az × alt panorama at `ppd` px/deg: (gray+alpha uint8 array, az0, alt_top).
    `img` is the displayed image (uint8 or 0..1 float), any size: it is mapped onto the frame's pixels."""
    galt, gaz, _ = grid_altaz(fr, jd, lat, lon, 24, 18)
    pad = 2.0 / ppd
    az0, az1 = float(gaz.min()) - pad, float(gaz.max()) + pad
    top, bottom = float(galt.max()) + pad, float(galt.min()) - pad
    az0, top = math.floor(az0 * ppd) / ppd, math.ceil(top * ppd) / ppd
    nx, ny = max(1, int(math.ceil((az1 - az0) * ppd))), max(1, int(math.ceil((top - bottom) * ppd)))
    az = az0 + (np.arange(nx) + 0.5) / ppd
    alt = top - (np.arange(ny) + 0.5) / ppd
    A, Z = np.meshgrid(alt, az, indexing="ij")
    ra, dec = altaz_to_radec(A.ravel(), Z.ravel() % 360.0, jd, lat, lon)
    px, py = fr.radec_to_pixel(ra, dec)
    ih, iw = img.shape[:2]
    sx, sy = px * iw / fr.w, py * ih / fr.h
    inside = np.isfinite(sx) & (sx >= -0.5) & (sx <= iw - 0.5) & (sy >= -0.5) & (sy <= ih - 0.5)
    xi = np.clip(np.rint(np.nan_to_num(sx)), 0, iw - 1).astype(int)
    yi = np.clip(np.rint(np.nan_to_num(sy)), 0, ih - 1).astype(int)
    src = img if img.dtype == np.uint8 else (np.clip(img, 0, 1) * 255).astype(np.uint8)
    if src.ndim == 3:
        src = src.mean(axis=2).astype(np.uint8)
    gray = src[yi, xi].reshape(ny, nx)
    alpha = (inside.reshape(ny, nx) * 255).astype(np.uint8)
    return np.dstack([gray, alpha]), az0, top


# ---------------------------------------------------------------------------- a line to refine

def line_at(points: Iterable[dict], az):
    """A site's horizon line ({az, alt} points, wrapping round 360°, linear between them) at `az` (deg; arrays
    welcome), as the site editor draws it; None without points."""
    pts = sorted((float(p["az"]) % 360.0, float(p["alt"])) for p in points)
    if not pts:
        return None
    x = np.asarray(az, dtype=float) % 360.0
    if len(pts) == 1:
        return np.full_like(x, pts[0][1])
    xs = [pts[-1][0] - 360.0, *(a for a, _ in pts), pts[0][0] + 360.0]
    ys = [pts[-1][1], *(h for _, h in pts), pts[0][1]]
    return np.interp(x, xs, ys)


def check_line(profile: list[dict[str, Any]], line: list[dict], tol: float, unsure: float = 1.0) -> list[dict[str, Any]]:
    """What the scan says of a line being refined, bin by bin (`BinProfile.as_list` entries): `ok` when the line is
    within `tol` of where the horizon was bracketed ([lb, ub]), `higher` when the obstruction is above the line,
    `lower` when there is sky below it, `unsure` when the bracket is still wider than `unsure`°, None when the bin
    wasn't seen (cloud, moon, no-go, not reached). `diff` is the horizon found minus the line."""
    if not profile:
        return []
    ls = line_at(line, [b["az"] for b in profile])
    out = []
    for b, lv in zip(profile, ls if ls is not None else [None] * len(profile)):
        if lv is None:
            out.append({"az": b["az"], "line": None, "verdict": None, "diff": None})
            continue
        lv = float(lv)
        st, lb, ub = b["status"], float(b["lb"]), float(b["ub"])
        if st in ("cloud", "moon", "nogo", "pending"):
            v = None
        elif lv < lb - tol:
            v = "higher"
        elif lv > ub + tol:
            v = "lower"
        elif st == "limit" or ub - lb <= unsure:
            v = "ok"
        else:
            v = "unsure"
        diff = None if v is None or b.get("alt") is None else round(float(b["alt"]) - lv, 2)
        out.append({"az": b["az"], "line": round(lv, 2), "verdict": v, "diff": diff})
    return out


# ---------------------------------------------------------------------------- safety

def in_nogo(az: float, zones: Iterable[dict]) -> bool:
    for z in zones or []:
        a, b = float(z["azFrom"]) % 360.0, float(z["azTo"]) % 360.0
        x = az % 360.0
        if (a <= x <= b) if a <= b else (x >= a or x <= b):
            return True
    return False
