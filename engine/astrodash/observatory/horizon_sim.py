"""A synthetic night sky with obstructions, for the simulator's camera and the horizon scan's tests.

Stars come from a deterministic catalogue (each 1°×1° RA/Dec cell has its own seed), so overlapping frames show the
same stars and the panorama lines up. Below the horizon a frame shows a silhouette (dark trees, a lit roof); a
light dome brightens the sky near the horizon in one direction, which raises the noise and hides the faint stars
without hiding them all.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Callable

import numpy as np

from . import horizon_geometry as hg

STARS_PER_DEG2 = 160.0   # detectable at the zenith in a short exposure


def default_horizon(az: float) -> float:
    """Trees at 100–160° up to ~30°, a roof corner at 200–215° (24°), 12° elsewhere."""
    az = az % 360.0
    if 100 <= az <= 160:
        return 22 + 8 * math.sin((az - 100) / 60 * math.pi)
    if 200 <= az <= 215:
        return 24.0
    return 12.0


@dataclass
class SkyScene:
    horizon: Callable[[float], float] = default_horizon
    dome_az: tuple[float, float] = (250.0, 290.0)   # a town's light dome
    dome_gain: float = 6.0                           # background × this at the horizon, centre of the dome
    lit: tuple[float, float] = (200.0, 215.0)        # this part of the obstruction is lit (a roof under a lamp)
    seed: int = 11
    _cells: dict = field(default_factory=dict)

    def _cell(self, i: int, j: int) -> np.ndarray:
        key = (i, j)
        if key not in self._cells:
            dec0 = j - 90
            ra_w = 360.0 / max(1, round(360 * math.cos(math.radians(dec0 + 0.5))))
            area = ra_w * math.cos(math.radians(dec0 + 0.5))
            rng = np.random.default_rng((self.seed * 1_000_003 + i * 1009 + j) & 0xFFFFFFFF)
            n = rng.poisson(STARS_PER_DEG2 * max(area, 1e-3) * 1.6)
            ra = i * ra_w + rng.uniform(0, ra_w, n)
            dec = dec0 + rng.uniform(0, 1, n)
            flux = rng.pareto(1.2, n) * 40 + 12        # many faint stars, a few bright ones
            self._cells[key] = np.column_stack([ra % 360.0, dec, flux])
            if len(self._cells) > 4000:
                self._cells.pop(next(iter(self._cells)))
        return self._cells[key]

    def stars(self, ra0: float, dec0: float, radius: float) -> np.ndarray:
        out = []
        for j in range(int(math.floor(dec0 - radius)) + 90, int(math.floor(dec0 + radius)) + 91):
            if not 0 <= j < 180:
                continue
            dec_c = j - 90 + 0.5
            ncol = max(1, round(360 * math.cos(math.radians(dec_c))))
            ra_w = 360.0 / ncol
            span = radius / max(math.cos(math.radians(min(abs(dec_c) + radius, 89.9))), 1e-3)
            if span >= 180:
                cols = range(ncol)
            else:
                cols = {int(((ra0 + d) % 360) // ra_w) for d in np.arange(-span, span + ra_w, ra_w / 2)}
            for i in cols:
                out.append(self._cell(int(i), j))
        return np.concatenate(out) if out else np.zeros((0, 3))

    def render(self, fr: hg.Frame, jd: float, lat: float, lon: float, w: int, h: int,
               exposure: float = 3.0, cloud: float = 0.0, seed: int = 0) -> np.ndarray:
        """A `w`×`h` linear image (float32, ~ADU) of the frame; `cloud` 0..1 dims every star."""
        sub = hg.Frame(fr.ra, fr.dec, fr.pa, fr.scale * fr.w / w, w, h, fr.flipped)
        ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
        # Background: sky + light dome, by alt/az of a coarse grid, interpolated.
        gx, gy = np.meshgrid(np.linspace(0, w - 1, 17), np.linspace(0, h - 1, 13))
        ra, dec = sub.pixel_to_radec(gx.ravel(), gy.ravel())
        galt, gaz = hg.radec_to_altaz(ra, dec, jd, lat, lon)
        galt, gaz = galt.reshape(gx.shape), gaz.reshape(gx.shape)
        a0, a1 = self.dome_az
        mid, half = (a0 + a1) / 2, (a1 - a0) / 2
        da = np.abs(hg.wrap180(gaz - mid))
        dome = np.where(da < half * 1.6, np.cos(np.clip(da / (half * 1.6), 0, 1) * math.pi / 2) ** 2, 0.0) \
            * np.exp(-np.maximum(galt, 0) / 12.0)
        sky = 40.0 * exposure / 3.0 * (1 + (self.dome_gain - 1) * dome)
        hz = np.vectorize(self.horizon)(gaz)
        lit = np.vectorize(lambda a: self.lit[0] <= a % 360 <= self.lit[1])(gaz)
        ground = np.where(lit, sky * 1.8, sky * 0.35)
        from scipy.ndimage import map_coordinates
        fy = (ys / (h - 1)) * (gx.shape[0] - 1)
        fx = (xs / (w - 1)) * (gx.shape[1] - 1)
        # The silhouette's edge must be sharp: decide below/above per pixel from an interpolated alt/az.
        alt_px = map_coordinates(galt, [fy, fx], order=1)
        hz_px = map_coordinates(hz, [fy, fx], order=1)
        below_px = alt_px < hz_px
        img = np.where(below_px, map_coordinates(ground, [fy, fx], order=1), map_coordinates(sky, [fy, fx], order=1))
        # Stars above the horizon, dimmed by airmass and cloud.
        radius = math.hypot(*sub.fov) / 2 + 0.2
        cat = self.stars(fr.ra, fr.dec, radius)
        if len(cat):
            px, py = sub.radec_to_pixel(cat[:, 0], cat[:, 1])
            ok = np.isfinite(px) & (px > -4) & (px < w + 4) & (py > -4) & (py < h + 4)
            cat, px, py = cat[ok], px[ok], py[ok]
            s_alt, s_az = hg.radec_to_altaz(cat[:, 0], cat[:, 1], jd, lat, lon)
            hz_s = np.array([self.horizon(a) for a in s_az])
            vis = s_alt >= hz_s
            ext = 10 ** (-0.4 * 0.3 * (hg.airmass(s_alt) - 1))
            flux = cat[:, 2] * ext * (exposure / 3.0) * (1 - cloud) * 25
            sigma = 1.3
            for x0, y0, f in zip(px[vis], py[vis], flux[vis]):
                x1, x2, y1, y2 = int(max(0, x0 - 5)), int(min(w, x0 + 6)), int(max(0, y0 - 5)), int(min(h, y0 + 6))
                if x2 <= x1 or y2 <= y1:
                    continue
                img[y1:y2, x1:x2] += f / (2 * math.pi * sigma**2) * np.exp(
                    -((xs[y1:y2, x1:x2] - x0) ** 2 + (ys[y1:y2, x1:x2] - y0) ** 2) / (2 * sigma**2))
        rng = np.random.default_rng(seed)
        img = img + rng.normal(0, 1, img.shape) * np.sqrt(np.maximum(img, 1.0)) + 5.0
        return img.astype(np.float32)


def to_png_bytes(img: np.ndarray) -> bytes:
    """A stretched 8-bit PNG, as NINA streams a capture."""
    import io

    from PIL import Image

    from ..preview import auto_stretch

    buf = io.BytesIO()
    Image.fromarray((auto_stretch(img) * 255).astype(np.uint8)).save(buf, "PNG")
    return buf.getvalue()
