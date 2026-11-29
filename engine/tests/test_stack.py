"""Stack preview: resampling, gradient normalisation, rejection, partials, and a build end to end."""

from __future__ import annotations

import math
import time
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from astrodash import stack
from astrodash.api import create_app
from astrodash.config import Config

H, W = 300, 480
SKY = 1000.0


def _stars(img: np.ndarray, xy: np.ndarray, flux: np.ndarray, sigma: float = 1.3) -> np.ndarray:
    out = img.copy()
    yy, xx = np.mgrid[0:13, 0:13]
    for (x, y), f in zip(xy, flux):
        x0, y0 = int(round(x)) - 6, int(round(y)) - 6
        if x0 < 0 or y0 < 0 or x0 + 13 > out.shape[1] or y0 + 13 > out.shape[0]:
            continue
        out[y0:y0 + 13, x0:x0 + 13] += f / (2 * math.pi * sigma ** 2) * np.exp(-((xx + x0 - x) ** 2 + (yy + y0 - y) ** 2) / (2 * sigma ** 2))
    return out


def _nebula(fill: bool) -> np.ndarray:
    yy, xx = np.mgrid[0:H, 0:W] / np.array([H, W])[:, None, None]
    if not fill:
        return 300 * np.exp(-(((xx - 0.55) / 0.15) ** 2 + ((yy - 0.45) / 0.18) ** 2))
    # Nebula everywhere, at every scale: what a gradient fit on the frame alone would eat.
    return 400 + 250 * np.sin(3.1 * xx + 1.0) * np.cos(2.3 * yy) + 150 * np.exp(-(((xx - 0.3) / 0.2) ** 2 + ((yy - 0.6) / 0.25) ** 2))


def _scene(fill: bool = False, stars: bool = True, seed: int = 1):
    rng = np.random.default_rng(seed)
    xy = rng.uniform([10, 10], [W - 10, H - 10], size=(180, 2))
    flux = rng.uniform(3000, 40000, 180)
    base = SKY + _nebula(fill)
    return (_stars(base, xy, flux) if stars else base), xy


def _gradient(amp: float, angle: float) -> np.ndarray:
    yy, xx = (np.mgrid[0:H, 0:W] + 0.5) / np.array([H, W])[:, None, None] - 0.5
    u = math.cos(angle) * xx + math.sin(angle) * yy
    return amp * (u + 0.8 * u ** 2)


@pytest.mark.parametrize("fill", [False, True])
def test_normalize_scales_by_the_stars_and_removes_only_the_change_of_gradient(fill):
    scene, xy = _scene(fill)
    rng = np.random.default_rng(5)
    ref = scene + rng.normal(0, 3, scene.shape)
    frame = 0.8 * scene + _gradient(0.3 * SKY, 0.7) + rng.normal(0, 15, scene.shape)
    out, s, change, how = stack.normalize(frame.astype(np.float32), ref.astype(np.float32), xy, 3.0, float(np.median(ref)))
    assert how == "stars" and s == pytest.approx(0.8, abs=0.02)
    assert change > 15                                   # the frame's gradient, in % of the reference's sky
    resid, x, y = stack.block_medians(out - ref)
    # The gradient is gone and the nebula is intact (it was never fitted: it cancels against the reference): what is
    # left is noise (block medians of ~19 ADU pixels scatter by ~3 ADU), with no smooth shape in it.
    left = stack.surface(stack.fit_surface(resid, x, y, 2)[0], x, y, 2)
    assert left.max() - left.min() < 3                  # the frame's gradient was ~375 ADU peak to peak
    assert np.nanstd(resid) < 5 and abs(np.nanmedian(resid)) < 2


def test_normalize_without_stars_fits_the_scale_on_the_nebula():
    scene, xy = _scene(fill=True, stars=False)
    rng = np.random.default_rng(6)
    ref = scene + rng.normal(0, 3, scene.shape)
    frame = 0.8 * scene + _gradient(0.25 * SKY, 2.0) + rng.normal(0, 15, scene.shape)
    out, s, _, how = stack.normalize(frame.astype(np.float32), ref.astype(np.float32), xy, 3.0, float(np.median(ref)))
    assert how == "blocks" and s == pytest.approx(0.8, abs=0.05)
    # An empty field: no stars, no nebula, nothing to scale by.
    flat = np.full((H, W), SKY, np.float32)
    _, s, _, how = stack.normalize(flat + rng.normal(0, 15, flat.shape).astype(np.float32), flat + 0.1, xy, 3.0, SKY)
    assert how == "none" and s == 1.0


def test_reject_takes_trails_and_hot_pixels_out_but_not_star_cores():
    scene, xy = _scene()
    rng = np.random.default_rng(7)
    ref = scene.astype(np.float32)
    same = np.random.default_rng(1)
    same.uniform(size=(180, 2))
    seeing = _stars(SKY + _nebula(False), xy, same.uniform(3000, 40000, 180), sigma=1.45)  # the same stars, softer
    frame = (seeing + rng.normal(0, 15, scene.shape)).astype(np.float32)
    frame[150, 40:440] += 600                                            # a satellite
    hot = (rng.integers(0, H, 60), rng.integers(0, W, 60))
    frame[hot] += 4000
    out, frac = stack.reject(frame, ref, 15.0, 3.0, SKY)
    assert np.isnan(out[150, 40:440]).mean() > 0.9
    assert np.isnan(out[hot]).mean() > 0.9
    cores = np.zeros((H, W), bool)
    cores[np.clip(np.rint(xy[:, 1]).astype(int), 0, H - 1), np.clip(np.rint(xy[:, 0]).astype(int), 0, W - 1)] = True
    assert np.isnan(out[cores]).mean() < 0.05
    assert frac < 0.02


def test_warp_follows_a_shift_and_a_meridian_flip():
    rng = np.random.default_rng(3)
    big = rng.normal(0, 1, (H + 40, W + 40)).cumsum(axis=0).cumsum(axis=1)   # smooth, no symmetry
    img = big[20:20 + H, 20:20 + W]
    shifted = big[20 + 6:20 + 6 + H, 20 + 10:20 + 10 + W]                 # the sky moved by (−10, −6): ref (x, y) is at (x − 10, y − 6)
    out = stack.warp(stack.bin_mean(shifted, 2), np.eye(2), np.array([-10.0, -6.0]), 2, (H // 2, W // 2))
    want = stack.bin_mean(img, 2)
    inner = np.s_[5:-5, 8:-8]
    assert np.allclose(out[inner], want[inner], atol=1e-6 * np.abs(want).max())
    flipped = img[::-1, ::-1]                                               # a half turn about the centre
    out = stack.warp(stack.bin_mean(flipped, 2), -np.eye(2), np.array([W - 1.0, H - 1.0]), 2, (H // 2, W // 2))
    assert np.allclose(out, want, atol=1e-6 * np.abs(want).max())
    assert np.isnan(stack.warp(want, np.eye(2), np.array([1000.0, 0]), 1, want.shape)).all()


def test_scnr_takes_the_green_out_and_keeps_the_lightness():
    rgb = np.array([[[0.30, 0.80, 0.20], [0.50, 0.40, 0.60], [0.25, 0.25, 0.25]]], np.float32)   # SHO Hα, magenta, grey
    out = stack.scnr(rgb)
    lum = lambda x: 0.2126 * x[..., 0] + 0.7152 * x[..., 1] + 0.0722 * x[..., 2]  # noqa: E731
    assert out[0, 0, 1] <= (out[0, 0, 0] + out[0, 0, 2]) / 2 + 1e-6           # green no more than red and blue's mean
    assert out[0, 0, 0] > out[0, 0, 1] > out[0, 0, 2]                         # Hα goes gold …
    assert lum(out)[0, 0] == pytest.approx(lum(rgb)[0, 0], abs=1e-6)            # … as bright as it was
    assert np.allclose(out[0, 1:], rgb[0, 1:])                                 # no green cast: untouched
    channels = {f: np.random.default_rng(i).normal(100, 5, (40, 60)).astype(np.float32) for i, f in enumerate("SHO")}
    channels["H"] += 50
    shown = stack.render(channels, "SHO").astype(int)
    assert (shown[..., 1] <= (shown[..., 0] + shown[..., 2]) / 2 + 2).all()


def test_stretch_keeps_the_core_and_is_shared_by_shallow_and_deep_stacks():
    # NGC 281-like: sky 77 ± 0.7 ADU (deep) or ± 1.6 (one night), a nebula peaking 85 ADU above it, stars at ~3700.
    yy, xx = np.mgrid[0:H, 0:W]
    nebula = 85 * np.exp(-(((xx - 150) / 60) ** 2 + ((yy - 180) / 50) ** 2))
    rng = np.random.default_rng(4)
    xy = rng.uniform([10, 10], [W - 10, H - 10], size=(150, 2))
    clean = _stars(77 + nebula, xy, rng.uniform(5000, 60000, 150), sigma=1.2)
    deep = (clean + rng.normal(0, 0.7, clean.shape)).astype(np.float32)
    shallow = (clean + rng.normal(0, 1.6, clean.shape)).astype(np.float32)
    p = stack.stretch_params(deep)
    d, s = stack.stretch(deep, p), stack.stretch(shallow, p)
    core = np.s_[175:186, 145:156]
    assert np.median(d) == pytest.approx(stack.STRETCH_SKY, abs=0.02)
    assert np.median(d[core]) < 0.95 and np.median(d[core]) - np.median(d) > 0.5     # bright, not burnt
    assert np.median(s) == pytest.approx(np.median(d), abs=0.02)                      # one mapping: the same picture …
    assert np.median(s[core]) == pytest.approx(np.median(d[core]), abs=0.02)
    mad = lambda x: float(np.median(np.abs(x - np.median(x))))  # noqa: E731 — the sky's scatter, blind to the stars
    assert mad(s[:60, -60:]) > 1.5 * mad(d[:60, -60:])                                # … with more noise in the shallow one
    stars = (np.rint(xy[:, 1]).astype(int), np.rint(xy[:, 0]).astype(int))
    assert np.median(d[stars]) > 0.98                                                 # stars take the white


def test_pack_combine_and_crop():
    rng = np.random.default_rng(2)
    a = (SKY + rng.normal(0, 5, (H, W))).astype(np.float32)
    w1 = np.ones((H, W), np.float32)
    w1[:, :20] = 0                                                          # the dither's edge
    w2 = 2 * np.ones((H, W), np.float32)
    parts = [stack.pack(a, w1, SKY), stack.pack(a + 6, w2, SKY)]
    img, wt = stack.combine(parts)
    assert np.nanmedian(img[:, 30:]) + SKY == pytest.approx(np.median(a) + 4, abs=0.05)     # weighted 1:2
    assert np.nanmedian(img[:, :20]) + SKY == pytest.approx(np.median(a) + 6, abs=0.05)
    t, b, l, r = stack.crop_box(wt)
    assert (t, b, r) == (0, H, W) and l == 20
    assert stack.views(["H", "O", "S"]) == ["H", "O", "S", "SHO", "HOO"]
    assert "LRGB" in stack.views(["L", "R", "G", "B"])


# ---------------------------------------------------------------------------- end to end

FW, FH = 640, 480
PEDESTAL = 400.0


def _write(path: Path, data: np.ndarray, **header) -> None:
    from astropy.io import fits

    path.parent.mkdir(parents=True, exist_ok=True)
    hdu = fits.PrimaryHDU(np.clip(data, 0, 65535).astype(np.uint16))
    for k, v in header.items():
        hdu.header[k.replace("_", "-")] = v
    hdu.writeto(path)


def _vignetting() -> np.ndarray:
    yy, xx = np.mgrid[0:FH, 0:FW]
    return 1.0 - 0.12 * (((xx - FW / 2) / (FW / 2)) ** 2 + ((yy - FH / 2) / (FH / 2)) ** 2)


def _light_pixels(sky_xy, flux, angle, shift, trans, grad_angle, seed) -> np.ndarray:
    rng = np.random.default_rng(seed)
    c = np.array([(FW - 1) / 2, (FH - 1) / 2])
    R = np.array([[math.cos(math.radians(angle)), -math.sin(math.radians(angle))],
                  [math.sin(math.radians(angle)), math.cos(math.radians(angle))]])
    xy = (sky_xy - c) @ R.T + c + np.asarray(shift)
    neb_c = (np.array([FW * 0.55, FH * 0.45]) - c) @ R.T + c + np.asarray(shift)
    yy, xx = np.mgrid[0:FH, 0:FW]
    nebula = 350 * np.exp(-(((xx - neb_c[0]) / 90) ** 2 + ((yy - neb_c[1]) / 70) ** 2))
    celestial = _stars(np.full((FH, FW), SKY) + nebula, xy, flux, sigma=2.0)
    u = math.cos(grad_angle) * (xx / FW - 0.5) + math.sin(grad_angle) * (yy / FH - 0.5)
    glow = 0.3 * SKY * (u + 0.6 * u ** 2)                                  # light pollution, a new one every frame
    return PEDESTAL + (trans * celestial + glow) * _vignetting() + rng.normal(0, 12, (FH, FW))


def _build_root(tmp_path: Path) -> Path:
    root = tmp_path / "Astro"
    rng = np.random.default_rng(11)
    sky_xy = rng.uniform([-60, -60], [FW + 60, FH + 60], size=(260, 2))
    flux = rng.uniform(4000, 60000, 260)
    nights = {"2026-09-01": (0.0, (0, 0), 1.0, "East"), "2026-09-02": (180.0, (12, -7), 0.8, "West")}
    dithers = [(0, 0), (8, -5), (-6, 7), (5, 6)]
    base = root / "NGC 7000 (Test)" / ".SessionData"
    k = 0
    for night, (angle, shift, trans, pier) in nights.items():
        for filt in ("H", "O"):
            for i, d in enumerate(dithers):
                k += 1
                px = _light_pixels(sky_xy, flux, angle, (shift[0] + d[0], shift[1] + d[1]), trans, rng.uniform(0, 2 * math.pi), k)
                minute = 10 + i + (0 if filt == "H" else 20)
                _write(base / f"NIGHT_{night}" / "LIGHT" / filt / f"{night}_{filt}_{i}.fits", px,
                       IMAGETYP="LIGHT", FILTER=filt, EXPOSURE=300.0, XBINNING=1, READOUTM="Linearity HDR", GAIN=9, OFFSET=100,
                       SET_TEMP=-10.0, INSTRUME="Cam", TELESCOP="Scope", FOCALLEN=250.0, PIERSIDE=pier, OBJECT="NGC 7000",
                       DATE_OBS=f"{night}T03:{minute:02d}:00", DATE_LOC=f"{night}T22:{minute:02d}:00")
            for i in range(3):
                _write(base / f"NIGHT_{night}" / "FLAT" / filt / f"flat_{i}.fits",
                       PEDESTAL + 20000 * _vignetting() + np.random.default_rng(100 + i).normal(0, 30, (FH, FW)),
                       IMAGETYP="FLAT", FILTER=filt, EXPOSURE=2.0, XBINNING=1, READOUTM="Full Resolution", GAIN=69, OFFSET=1,
                       INSTRUME="Cam")
    _write(root / ".Calibration" / "2026-09-17" / "BIAS" / "b0.fits", PEDESTAL + np.random.default_rng(9).normal(0, 2, (64, 64)),
           IMAGETYP="BIAS", EXPOSURE=0.25, READOUTM="Linearity HDR", GAIN=9, OFFSET=100, INSTRUME="Cam", SET_TEMP=-10.0)
    return root


def _wait(client, url: str) -> dict:
    for _ in range(1200):
        body = client.get(url).json()
        if body["job"] is None or body["job"]["status"] in ("done", "failed"):
            return body
        time.sleep(0.1)
    raise AssertionError("the stack job did not finish")


def test_build_end_to_end(tmp_path, monkeypatch):
    monkeypatch.setattr(stack, "MAX_SIDE", 400)        # 640 px frames → binned 2×2, like the IMX585
    root = _build_root(tmp_path)
    cfg = Config(data_root=root, db_path=tmp_path / "var" / "s.db", diagnostics_workers=2)
    app = create_app(cfg, scan_on_start=False)
    rev = "ngc-7000-test"
    with TestClient(app) as client:
        app.state.engine._run_scan()
        assert client.get("/api/stacks/nope").status_code == 404
        st = client.get(f"/api/stacks/{rev}").json()
        assert st["built"] is None and st["planned"]["lights"] == 16 and st["planned"]["nights"] == 2
        assert client.get(f"/api/stacks/{rev}/image.jpg", params={"view": "H"}).status_code == 404
        assert client.post(f"/api/stacks/{rev}/build", json={}).json()["job"]["status"] in ("queued", "running")
        st = _wait(client, f"/api/stacks/{rev}")
        assert st["job"]["status"] == "done", st["job"]
        built = st["built"]
        assert built["bin"] == 2 and built["shape"] == [FH // 2, FW // 2]
        assert built["views"] == ["H", "O", "HOO"] and built["noPedestal"] == 0
        assert built["dates"] == ["2026-09-01", "2026-09-02"]
        assert built["outdated"] == {"new": [], "changed": [], "gone": []}
        for f in built["filters"]:
            n1, n2 = f["nights"]
            assert (n1["used"], n2["used"], n1["failedCount"], n2["failedCount"]) == (4, 4, 0, 0)
            assert n1["flat"] and n2["flat"]
            # Night 2 was hazier (80 %) and turned half a turn by the flip: its scale says so, and the
            # frames line up (a misregistered or gradient-skewed frame would lose far more pixels to rejection).
            assert n2["scale"] / n1["scale"] == pytest.approx(0.8, abs=0.05)
            assert n1["rejected"] < 0.03 and n2["rejected"] < 0.03
            assert n1["gradient"] > 5                     # each frame's own light pollution, normalised away

        img = client.get(f"/api/stacks/{rev}/image.jpg", params={"view": "HOO", "v": built["stamp"]})
        assert img.status_code == 200 and img.content[:2] == b"\xff\xd8"
        # One crop for every view: the slider, "without" and the filters never move the stars (night 2 is framed 14 px off).
        import io

        from PIL import Image

        def size(params):
            return Image.open(io.BytesIO(client.get(f"/api/stacks/{rev}/image.jpg", params=params).content)).size

        sizes = {size({"view": "H"}), size({"view": "H", "upto": "2026-09-01"}), size({"view": "O", "without": "NIGHT_2026-09-01"}),
                 size({"view": "HOO", "upto": "2026-09-01"})}
        assert len(sizes) == 1
        assert client.get(f"/api/stacks/{rev}/image.jpg", params={"view": "H", "upto": "2026-09-01", "gradient": "false"}).status_code == 200
        assert client.get(f"/api/stacks/{rev}/image.jpg", params={"view": "O", "without": "NIGHT_2026-09-01", "width": 120}).status_code == 200
        assert client.get(f"/api/stacks/{rev}/image.jpg", params={"view": "SHO"}).status_code == 404
        assert client.get(f"/api/stacks/{rev}/image.jpg", params={"view": "H", "upto": "2026-01-01"}).status_code == 404

        # The stacked nebula, with the display's gradient removal: the same contrast in both nights' stacks.
        svc = app.state.engine.stack
        m = svc.manifest(rev, None)
        one = svc._channels(m, ["H"], "2026-09-01", None)[0]["H"]
        two = svc._channels(m, ["H"], None, "NIGHT_2026-09-01")[0]["H"]
        a, _ = stack.remove_background(one[20:-20, 20:-20])
        b, _ = stack.remove_background(two[20:-20, 20:-20])
        assert np.nanpercentile(a, 99.5) - np.nanmedian(a) == pytest.approx(np.nanpercentile(b, 99.5) - np.nanmedian(b), rel=0.15)

        an = client.get(f"/api/stacks/{rev}/analysis").json()["filters"]["H"]
        rel = [c["relative"] for c in an["curve"]]
        assert rel[0] == 1 and 0.6 < rel[1] < 0.9        # the second night lowers the noise (√(1/1.64) ≈ 0.78)
        assert {c["verdict"] for c in an["contributions"]} == {"helps"}

        # Leave night 2 out: the stack says it is outdated, an update drops it and its files.
        client.put(f"/api/revisions/{rev}/sessions/NIGHT_2026-09-02/ignored", json={"ignored": True})
        st = client.get(f"/api/stacks/{rev}").json()
        assert st["built"]["outdated"]["gone"] == ["NIGHT_2026-09-02"]
        files_before = {p.name for p in svc._dir(rev, None).iterdir()}
        client.post(f"/api/stacks/{rev}/build", json={})
        st = _wait(client, f"/api/stacks/{rev}")
        assert [len(f["nights"]) for f in st["built"]["filters"]] == [1, 1]
        files_after = {p.name for p in svc._dir(rev, None).iterdir()}
        assert len(files_after) == len(files_before) - 2                 # the two partials of night 2
        assert not any(n.startswith("flat_") for n in files_before | files_after)   # flats go after a build

        assert client.delete(f"/api/stacks/{rev}").json() == {"ok": True}
        assert client.get(f"/api/stacks/{rev}").json()["built"] is None
        assert not svc._dir(rev, None).exists()
        assert client.get(f"/api/stacks/{rev}", params={"panel": "x"}).status_code == 400
