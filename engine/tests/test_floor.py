"""The floor check's statistics (engine/scripts/check_floor.py) on synthetic binned frames with known artifacts:
each kind must land in its own verdict, and none of them in a clean field's."""

import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import check_floor as cf  # noqa: E402

from astrodash import framing  # noqa: E402

N = 72


def _nebula() -> np.ndarray:
    y, x = np.mgrid[0:N, 0:N]
    return 30.0 * np.exp(-(((x - 30) / 9.0) ** 2 + ((y - 36) / 12.0) ** 2))


def _field(seed: int, amp: float, scale: float = 3.0) -> np.ndarray:
    """Structure at a few binned pixels: not a polynomial, so no surface removes it."""
    from scipy import ndimage

    f = ndimage.gaussian_filter(np.random.default_rng(seed).normal(size=(N, N)), scale)
    return amp * f / f.std()


def _quadratic(seed: int, amp: float) -> np.ndarray:
    a, b, c = np.random.default_rng(seed).normal(0, amp, 3)
    y, x = np.mgrid[0:N, 0:N] / (N - 1) * 2 - 1
    return a * (x ** 2 - 1 / 3) + b * (y ** 2 - 1 / 3) + c * x * y


def _frames(extra=lambda night, flipped: 0.0, nights: int = 6, per: int = 6) -> list[dict]:
    """Nights of `per` subs (the second half after a meridian flip), unit noise, a bright nebula, plus `extra`."""
    rng = np.random.default_rng(1)
    neb = _nebula()
    out = []
    for n in range(nights):
        for i in range(per):
            flipped = i >= per // 2
            out.append({"img": neb + rng.normal(0, 1.0, (N, N)) + extra(n, flipped), "var": 1.0, "night": f"N{n}",
                        "t": f"{n:02d}-{i:02d}", "flipped": flipped, "exptime": 300.0})
    return out


BG = _nebula() < 0.005          # where the nebula is below the 5 × 5 smoothed stack's noise


def test_a_clean_field_is_photon_limited():
    r = cf.analyse(_frames(), BG)
    assert r["verdict"] == ["photon-limited"]
    for k in ("Rb1", "Rb2", "Rf1", "Rf2", "Rb2_5", "Rf2_5", "X1_5", "X3_5"):
        assert r[k] == pytest.approx(1.0, abs=0.2), k
    assert r["gainMeasured"] == pytest.approx(r["gainExpected"], rel=0.15)


def test_structure_changing_night_to_night_is_night_limited():
    fields = [_field(10 + n, 0.5) for n in range(6)]
    r = cf.analyse(_frames(lambda n, fl: fields[n]), BG)
    assert "night-limited" in r["verdict"] and "inconclusive" not in r["verdict"]
    assert r["Rb2"] > 1.4 and r["Rf2"] == pytest.approx(1.0, abs=0.15)   # the same in both halves of a night


def test_a_gradient_changing_across_the_flip_is_not_antisymmetric():
    # The light pollution moves between the two sides of the flip: a pattern, but not one fixed on the sensor.
    pattern = _field(60, 0.4)
    r = cf.analyse(_frames(lambda n, fl: pattern if fl else 0.0), BG)
    assert "orientation artifacts" in r["verdict"] and r["flipAntisymmetry"] < 0.6   # a fixed one: > 0.9


def test_a_pattern_fixed_on_the_sensor_shows_in_the_flip_difference():
    p = _field(20, 0.4)
    r = cf.analyse(_frames(lambda n, fl: np.rot90(p, 2) if fl else p), BG)   # on the sky it turns with the flip
    assert "orientation artifacts" in r["verdict"] and "night-limited" not in r["verdict"]
    assert r["Rb2"] == pytest.approx(1.0, abs=0.15)                          # every night has both halves
    assert r["flipAntisymmetry"] > 0.8                                       # P minus P turned half a turn


def test_faint_structure_fixed_on_the_sky_is_inconclusive():
    sky = _field(30, 0.3)                    # real nebulosity, or an artifact common to every sub: the same thing here
    r = cf.analyse(_frames(lambda n, fl: sky), BG)
    assert r["verdict"] == ["inconclusive"]
    assert r["Rb2"] == pytest.approx(1.0, abs=0.15) and r["Rf2"] == pytest.approx(1.0, abs=0.15)
    assert r["X3_5"] > 1.6 and r["gainMeasured"] < 0.8 * r["gainExpected"]   # the background stops improving


def test_smooth_gradients_are_processing_limited():
    grads = [_quadratic(40 + n, 1.0) for n in range(6)]
    r = cf.analyse(_frames(lambda n, fl: grads[n]), BG)
    assert "processing-limited" in r["verdict"]
    assert "night-limited" not in r["verdict"] and "inconclusive" not in r["verdict"]
    assert r["Rb1"] > 1.5 and r["Rb2"] == pytest.approx(1.0, abs=0.15)
    assert r["X1_5"] > r["X3_5"] + 0.15 and r["X3_5"] == pytest.approx(1.0, abs=0.2)   # the stack keeps their average


def test_a_flip_side_shot_lower_is_not_an_artifact():
    # After the flip the target sinks: its signal drops 20 % (extinction). That scales the nebula, it is no pattern.
    neb = _nebula()
    r = cf.analyse(_frames(lambda n, fl: -0.2 * neb if fl else 0.0), BG)
    assert "orientation artifacts" not in r["verdict"]
    assert r["Rf2"] == pytest.approx(1.0, abs=0.15)


def test_too_few_nights_never_claims_a_night_effect():
    fields = [_field(50 + n, 0.5) for n in range(2)]
    r = cf.analyse(_frames(lambda n, fl: fields[n], nights=2), BG)
    assert "too few nights" in r["verdict"] and "night-limited" not in r["verdict"]


def test_resampling_shifts_and_keeps_the_right_share_of_noise():
    img = np.tile(np.arange(N, dtype=float), (N, 1))                         # value = column
    w, h = 3856, 2180
    fit = framing.Fit(A=np.eye(2), t=np.array([12.0, 0.0]), matches=50, rms=0.5)   # half a binned pixel in x
    out, ssq = cf.resample(img, fit, w, h)
    assert np.nanmedian(out - img) == pytest.approx(0.5)
    assert ssq == pytest.approx(0.5)                                         # (½² + ½²) × 1
    out, ssq = cf.resample(img, None, w, h)
    assert np.array_equal(out, img) and ssq == 1.0
