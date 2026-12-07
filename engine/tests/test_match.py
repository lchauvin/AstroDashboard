"""Match: quality per hour measured from synthetic subs (vignetting, gradient, nebula, noise)."""

from __future__ import annotations

import numpy as np
import pytest
from fastapi.testclient import TestClient

from astrodash import match
from astrodash.api import create_app
from astrodash.config import Config

H, W = 1090, 1928   # half the camera, to keep the test quick
PEDESTAL = 400.0


def _vignetting() -> np.ndarray:
    y, x = np.mgrid[0:H, 0:W]
    r2 = ((x - W / 2) / (W / 2)) ** 2 + ((y - H / 2) / (H / 2)) ** 2
    return 1.0 - 0.08 * r2


def _nebula(amp: float) -> np.ndarray:
    y, x = np.mgrid[0:H, 0:W]
    return amp * np.exp(-(((x - W * 0.55) / 180) ** 2 + ((y - H * 0.45) / 140) ** 2))


def _light(amp: float, sky: float = 600.0, noise: float = 20.0, seed: int = 0, flip: bool = False) -> np.ndarray:
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:H, 0:W]
    gradient = 30.0 * (x / W) + 10.0 * (y / H)
    sky_img = (sky + gradient + _nebula(amp)) * _vignetting()
    if flip:  # after a meridian flip the sky turns 180° on the sensor, the vignetting does not
        sky_img = (np.rot90(sky + gradient + _nebula(amp), 2)) * _vignetting()
    return PEDESTAL + sky_img + rng.normal(0, noise, (H, W))


def _flat() -> np.ndarray:
    rng = np.random.default_rng(99)
    f = 30000 * _vignetting() + rng.normal(0, 50, (H, W))
    b = match.bin_image(f)
    return b / np.median(b)


def _q(amp: float, noise: float = 20.0, seeds=range(8), flip=False, mask=None):
    flat = _flat()
    imgs = [match.calibrated(match.bin_image(_light(amp, noise=noise, seed=s, flip=flip)), flat, PEDESTAL, flip) for s in seeds]
    if mask is None:  # these frames are the mask filter's: each measured on the other half's mask
        mask, own = match.cross_masks(imgs)
    else:             # another filter's frames: the target's mask
        own = [mask] * len(imgs)
    qs = [match.quality_per_hour(match.contrast(i, m), noise, 300.0) for i, m in zip(imgs, own)]
    return float(np.mean(qs)), mask


def test_quality_scales_with_brightness_squared_and_noise():
    q_bright, mask = _q(40.0)
    q_faint, _ = _q(10.0, mask=mask)
    assert q_bright / q_faint == pytest.approx(16, rel=0.15)
    q_noisy, _ = _q(40.0, noise=40.0, mask=mask)
    assert q_bright / q_noisy == pytest.approx(4, rel=0.15)


def test_flat_and_plane_remove_vignetting_and_gradient():
    # No nebula: what is left after the flat and the plane is noise, not contrast.
    q_empty, _ = _q(0.0)
    q_faint, _ = _q(10.0)
    assert q_empty < 0.1 * q_faint


def test_meridian_flip_is_turned_back():
    q, mask = _q(40.0)
    q_flipped, _ = _q(40.0, flip=True, mask=mask)
    assert q_flipped == pytest.approx(q, rel=0.15)


def test_mask_is_bounded():
    flat_noise = np.random.default_rng(1).normal(0, 1, (72, 72)).astype(np.float32)
    assert match.MASK_MIN <= match.target_mask(flat_noise)[0].mean() <= match.MASK_MAX + 0.01
    everywhere = np.ones((72, 72), np.float32) * 100
    everywhere[:, :36] += 50
    assert match.target_mask(everywhere)[0].mean() <= match.MASK_MAX + 0.01


def test_frame_round_trip(tmp_path):
    from astropy.io import fits

    path = tmp_path / "l.fits"
    fits.PrimaryHDU(_light(40.0).astype(np.float32)).writeto(path)
    p, data, err = match.measure_frame(str(path))
    assert err is None and match.from_bytes(data).shape == (H * 4 // 5 // match.BIN,) * 2
    key, flat, err = match.measure_flat("k", [str(path)], PEDESTAL)
    assert err is None and np.median(match.from_bytes(flat)) == pytest.approx(1.0)
    assert match.measure_frame(str(tmp_path / "missing.fits"))[2]


def test_api_without_analysed_nights(data_root, tmp_path):
    cfg = Config(data_root=data_root, db_path=tmp_path / "var" / "m.db")
    app = create_app(cfg, scan_on_start=False)
    with TestClient(app) as client:
        app.state.engine._run_scan()
        assert client.get("/api/match/revisions/nope").status_code == 404
        out = client.get("/api/match/revisions/ic-1848-soul-nebula").json()
        assert out["filters"] == {} and out["analysedNights"] == 0 and not out["pending"]
        assert "ic-1848-soul-nebula" in client.get("/api/match/summary").json()["revisions"]


# --------------------------------------------------------------------------- SNR so far and projected

def _nights(rates, hours=2.0, se=0.0, cv=0.05):
    return [{"rate": r, "se": se, "cv": cv, "hours": hours} for r in rates]


def test_snr_adds_up_like_hours():
    st = match.snr_stats(_nights([10, 10, 10]))
    assert st["snr"] == pytest.approx(60 ** 0.5) and st["rate"] == pytest.approx(10) and st["measurable"]
    assert st["low"] == pytest.approx(st["snr"]) == pytest.approx(st["high"])   # nothing unmeasured, no sampling error
    more = match.project(st, 6.0)
    assert more["snr"] == pytest.approx(120 ** 0.5) and more["low"] < more["snr"] < more["high"]
    to = match.hours_to(st, 120 ** 0.5)
    assert to["hours"] == pytest.approx(6.0) and to["low"] < 6.0 < to["high"]
    assert match.project(st, to["low"])["high"] == pytest.approx(120 ** 0.5, rel=1e-6)
    assert match.project(st, to["high"])["low"] == pytest.approx(120 ** 0.5, rel=1e-6)


def test_ranges_narrow_with_nights_and_widen_with_spread():
    width = lambda st, h: (lambda p: (p["high"] - p["low"]) / p["snr"])(match.project(st, h))
    one, five = match.snr_stats(_nights([10])), match.snr_stats(_nights([10] * 5))
    assert width(five, 10.0) < width(one, 10.0)
    steady, erratic = match.snr_stats(_nights([10, 10, 10, 10])), match.snr_stats(_nights([3, 30, 5, 20]))
    assert erratic["sigma"] > steady["sigma"] and width(erratic, 10.0) > width(steady, 10.0)


def test_unmeasured_hours_count_at_the_average_rate():
    st = match.snr_stats(_nights([10]), unmeasured_hours=2.0)
    assert st["snr"] == pytest.approx(40 ** 0.5) and st["low"] < st["snr"] < st["high"]
    sampled = match.snr_stats(_nights([10], se=2.0))
    assert sampled["low"] < sampled["snr"] < sampled["high"]


def test_hours_to_edges():
    st = match.snr_stats(_nights([10, 10]))
    assert match.hours_to(st, 3.0) == {"hours": 0.0, "low": 0.0, "high": 0.0}
    assert match.hours_to(match.snr_stats(_nights([0.0, 0.0])), 5.0) is None
    far = match.hours_to(match.snr_stats(_nights([1e-4])), 50.0)
    assert far["hours"] > match.HOURS_MAX and far["high"] is None


def test_not_measurable_when_subs_disagree_on_the_contrast():
    assert not match.snr_stats(_nights([0.5, 0.2], cv=0.8))["measurable"]
    assert match.snr_stats(_nights([0.5], cv=None))["measurable"]      # too few subs to tell
    q = match.night_quality([(10.0, 5.0), (12.0, 5.5), (8.0, 4.5)])
    assert q["rate"] == pytest.approx(10.0) and q["subs"] == 3 and q["cv"] == pytest.approx(0.1)
    assert match.night_quality([(10.0, 5.0)])["se"] == pytest.approx(10.0 * match.SAMPLE_SE)


def test_good_hours_per_panel_and_night():
    from types import SimpleNamespace

    from astrodash.api_match import MatchService

    def group(filt, secs, panel=None):
        return {"filter": filt, "seconds": secs, "frames": 1, "panel": panel}

    rev = {"id": "r", "sessions": [
        {"folder": "N1", "lightGroups": [group("H", 3600, "1"), group("H", 1800, "2"), group("O", 3600, "1")]},
        {"folder": "N2", "lightGroups": [group("H", 3600, "1")]},                       # not analysed: acquired time
        {"folder": "N3", "ignored": True, "lightGroups": [group("H", 7200, "1")]},       # left out of the target
    ]}
    summaries = [{"revisionId": "r", "session": "N1", "finished": 1,
                  "summary": {"lights": [{"filter": "Ha", "keptSeconds": 2700}, {"filter": "O", "keptSeconds": 3600}]}}]
    svc = SimpleNamespace(cfg=SimpleNamespace(filter_aliases={"ha": "H"}))
    hours = MatchService._good_hours(svc, rev, summaries)
    assert hours[("1", "H")] == {"N1": pytest.approx(0.5), "N2": pytest.approx(1.0)}   # 2700 s kept, shared 2:1
    assert hours[("2", "H")] == {"N1": pytest.approx(0.25)}
    out = MatchService._snr({"1": {"ref": {"N1": {"rate": 8.0, "se": 0.0, "cv": 0.05, "subs": 6}}, "own": None}}, hours, "H")
    p1, p2 = out
    assert p1["panel"] == "1" and p1["snr"] == pytest.approx((8 * 0.5 + 8 * 1.0) ** 0.5) and p1["unmeasuredHours"] == pytest.approx(1.0)
    assert p2 == {"panel": "2", "snr": None, "unmeasuredHours": 0.25}



# --------------------------------------------------------------------------- where the line lies

def _offset(amp: float, x0: float, seed: int) -> np.ndarray:
    """A light whose nebula sits at x0 (a fraction of the width), elsewhere than _nebula's."""
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:H, 0:W]
    neb = amp * np.exp(-(((x - W * x0) / 150) ** 2 + ((y - H * 0.5) / 150) ** 2))
    return PEDESTAL + (600.0 + neb) * _vignetting() + rng.normal(0, 20.0, (H, W))


def test_a_line_elsewhere_is_measured_in_its_own_outline_too():
    flat = _flat()
    frames = []
    for i in range(8):
        night = f"N{i // 4}"
        cal = lambda raw: match.calibrated(match.bin_image(raw), flat, PEDESTAL, False)
        frames.append({"filter": "H", "night": night, "img": cal(_light(40.0, seed=i)), "noise": 20.0, "exptime": 300.0})
        frames.append({"filter": "O", "night": night, "img": cal(_offset(15.0, 0.3, 100 + i)), "noise": 20.0, "exptime": 300.0})
        frames.append({"filter": "R", "night": night, "img": cal(_light(10.0, seed=200 + i)), "noise": 20.0, "exptime": 300.0})
    out = match.summarize(frames, "H")
    assert "perNightOwn" not in out["H"] and "perNightOwn" not in out["R"]      # the mask filter; not a line
    rate = lambda per: np.mean([x["rate"] for x in per.values()])
    assert rate(out["O"]["perNightOwn"]) > 3 * rate(out["O"]["perNight"])       # Hα's outline misses it


def test_ranges_cover_both_outlines_when_they_disagree():
    st = match.snr_stats(_nights([2.0, 2.0]))
    same = match.with_outline(st, match.snr_stats(_nights([2.2, 2.2])))           # within 25 %: nothing changes
    assert "outline" not in same and match.project_both(same, 5.0) == match.project(st, 5.0)
    both = match.with_outline(st, match.snr_stats(_nights([4.0, 4.0])))
    p, o = match.project_both(both, 5.0), match.project(both["outline"], 5.0)
    assert p["snr"] == match.project(st, 5.0)["snr"] and p["high"] == pytest.approx(o["high"]) and p["low"] == match.project(st, 5.0)["low"]
    h, ho = match.hours_to_both(both, 6.0), match.hours_to(both["outline"], 6.0)
    assert h["hours"] == match.hours_to(st, 6.0)["hours"] and h["low"] == pytest.approx(ho["low"])
    lower = match.with_outline(st, match.snr_stats(_nights([0.5, 0.5])))            # the other way: the bottom moves
    assert match.project_both(lower, 5.0)["low"] < match.project(st, 5.0)["low"]
    assert match.hours_to_both(lower, 6.0)["high"] > match.hours_to(st, 6.0)["high"]


def test_snr_entries_carry_the_other_outline():
    from astrodash.api_match import MatchService

    night = lambda r: {"rate": r, "se": 0.0, "cv": 0.05, "subs": 6}
    hours = {(None, "O"): {"N1": 2.0, "N2": 2.0}}
    out = MatchService._snr({None: {"ref": {"N1": night(1.0), "N2": night(1.0)}, "own": {"N1": night(2.0), "N2": night(2.0)}}},
                            hours, "O", {"": "H"})
    (e,) = out
    assert e["snr"] == pytest.approx(2.0) and e["outline"]["maskFilter"] == "H"
    assert e["outline"]["snr"] == pytest.approx(8 ** 0.5) and e["high"] == pytest.approx(8 ** 0.5)
    (plain,) = MatchService._snr({None: {"ref": {"N1": night(1.0), "N2": night(1.0)}, "own": None}}, hours, "O")
    assert "outline" not in plain
