"""Horizon scan against a fake NINA whose camera renders a synthetic sky with obstructions (horizon_sim): the
profile found, the pointings never below the floor or in a no-go zone, the overlap, cloud and moon, the filter and
the mount put back, cancel, and every refusal."""

from __future__ import annotations

import asyncio
import math

import numpy as np
import pytest

from astrodash.observatory import horizon_geometry as hg
from astrodash.observatory import horizon_scan as hs_mod
from astrodash.observatory.horizon_scan import HorizonScanJob, HorizonScanRefused, estimate
from astrodash.observatory.horizon_sim import SkyScene, default_horizon, to_png_bytes
from astrodash.observatory.nina import NinaError

NIGHT = 1768712400.0          # 2026-01-18 05:00 UTC: sun −65°, moon −70° at the site
LAT, LON = 45.5, -73.5
PA = 37.0
SITE = {"id": "home", "name": "Home", "lat": LAT, "lon": LON, "horizon": []}
# A wide field (≈ 3.4° × 2.3°) keeps the tests quick.
CAMERA = {"Connected": True, "XSize": 3000, "YSize": 2000, "PixelSize": 7.52, "BinX": 1, "IsExposing": False}
FOCAL = 400.0


class FakeNina:
    def __init__(self, scene=None, clock=lambda: NIGHT, cloud=None, solve_ok=True, pier_flip_az=None,
                 pointing_error=(0.05, -0.08), focal=FOCAL):
        self.focal = focal
        self.scene = scene or SkyScene()
        self.clock = clock
        self.cloud = cloud or (lambda az: 0.0)
        self.solve_ok = solve_ok
        self.pier_flip_az = pier_flip_az   # (lo, hi): the mount is on the other side of the pier there
        self.err = pointing_error           # where frames land off the commanded alt/az
        self.ra, self.dec = 10.0, 40.0
        self.calls: list = []
        self.filter = 4

    def _altaz(self):
        alt, az = hg.radec_to_altaz(self.ra, self.dec, hg.julian_day(self.clock()), LAT, LON)
        return float(alt), float(az)

    def _pier(self, az):
        if self.pier_flip_az and self.pier_flip_az[0] <= az % 360 <= self.pier_flip_az[1]:
            return "pierEast"
        return "pierWest"

    async def slew(self, ra, dec):
        self.ra, self.dec = ra, dec
        self.calls.append(("slew", round(ra, 4), round(dec, 4)))

    async def slew_stop(self):
        self.calls.append("slew_stop")

    async def mount_info(self):
        alt, az = self._altaz()
        return {"Connected": True, "SideOfPier": self._pier(az), "SiteLatitude": LAT, "SiteLongitude": LON,
                "Coordinates": {"RADegrees": self.ra, "Dec": self.dec, "Epoch": "J2000"}, "Altitude": alt, "Azimuth": az}

    async def profile(self):
        return {"Name": "Sim", "IsActive": True, "TelescopeSettings": {"FocalLength": self.focal}}

    async def change_filter(self, fid):
        self.calls.append(("filter", fid))
        self.filter = fid

    async def capture(self, duration, gain=None, solve=False, scale=0.25, timeout=None):
        self.calls.append(("capture", solve))
        jd = hg.julian_day(self.clock() + duration / 2)
        alt, az = self._altaz()
        scale_deg = 7.52 / self.focal * 206.265 / 3600
        pa = PA if self._pier(az) == "pierWest" else (PA + 180) % 360
        fr = hg.frame_at(alt + self.err[0], az + self.err[1], jd, LAT, LON, pa, scale_deg, 3000, 2000)
        w, h = int(3000 * scale), int(2000 * scale)
        img = self.scene.render(fr, jd, LAT, LON, w, h, exposure=duration, cloud=self.cloud(az))
        result = None
        if solve:
            if not self.solve_ok:
                raise NinaError("/equipment/camera/capture: Plate solve failed")
            result = {"Success": True, "Coordinates": {"RADegrees": fr.ra, "DECDegrees": fr.dec}, "PositionAngle": pa,
                      "PixelScale": scale_deg * 3600, "Flipped": False}
        return to_png_bytes(img), result


class FakeObs:
    def __init__(self, nina, running=False, parked=False, camera=None):
        self.nina = nina
        self.nina_status = {"connected": True}
        self.sequence = {"available": True, "status": "running" if running else "idle"}
        self.equipment = {"mount": {"Connected": True, "AtPark": parked, "SiteLatitude": LAT, "SiteLongitude": LON},
                          "camera": camera or dict(CAMERA),
                          "filterwheel": {"Connected": True, "SelectedFilter": {"Id": 4, "Name": "Ha"}}}
        self.phd2 = None
        self.store = None
        self.center = type("C", (), {"busy": False})()


@pytest.fixture(autouse=True)
def _small_frames(monkeypatch):
    """Smaller downloads keep the tests quick (the analysis doesn't depend on the size)."""
    monkeypatch.setattr(hs_mod, "DOWNLOAD_PX", 600)


def _params(**kw):
    p = {"azFrom": 0.0, "azTo": 360.0, "overlap": 0.2, "sparseStep": None, "floor": 10.0, "ceiling": 40.0,
         "filterId": 0, "exposure": 3.0, "gain": None, "ratio": 0.3, "cameraAngle": None}
    p.update(kw)
    return p


async def _yield(_s):
    await asyncio.sleep(0)


def _run(job, site=SITE, **kw):
    async def go():
        job.start(site, _params(**kw))
        await job.task
        return job
    return asyncio.run(go())


def _job(nina, tmp_path, **obs_kw):
    return HorizonScanJob(FakeObs(nina, **obs_kw), root=lambda: tmp_path, sleep=_yield, clock=lambda: NIGHT)


def _profile_error(job, lo, hi):
    errs = []
    for b in job.scan["profile"]:
        a = b["az"]
        if b["alt"] is None or not (lo <= a <= hi) or b["status"] == "limit":
            continue
        errs.append(abs(b["alt"] - max(default_horizon(a), 0)))
    return errs


# ---------------------------------------------------------------------------- geometry

def test_altaz_roundtrip_and_pixels():
    jd = hg.julian_day(NIGHT)
    ra, dec = hg.altaz_to_radec(25.0, 133.0, jd, LAT, LON)
    alt, az = hg.radec_to_altaz(ra, dec, jd, LAT, LON)
    assert abs(alt - 25) < 1e-9 and abs(az - 133) < 1e-9
    fr = hg.frame_at(25, 133, jd, LAT, LON, PA, 0.001, 600, 400)
    x, y = fr.radec_to_pixel(*fr.pixel_to_radec(np.array([0.0, 300, 599]), np.array([0.0, 150, 399])))
    assert np.allclose(x, [0, 300, 599]) and np.allclose(y, [0, 150, 399])


def test_up_is_the_position_angle():
    """PA 0, not flipped: up is north and right is west."""
    jd = hg.julian_day(NIGHT)
    fr = hg.Frame(100.0, 20.0, 0.0, 0.01, 101, 101)
    ra_up, dec_up = fr.pixel_to_radec(50, 0)
    ra_r, dec_r = fr.pixel_to_radec(100, 50)
    assert dec_up > 20.0 and abs(ra_up - 100.0) < 1e-6
    assert ra_r < 100.0 and abs(dec_r - 20.0) < 0.01


def test_reprojection_lands_where_the_sky_is():
    """A frame's centre pixel is at the frame's alt/az in the panorama, also across 0/360°."""
    jd = hg.julian_day(NIGHT)
    for az in (120.0, 359.6):
        fr = hg.frame_at(30, az, jd, LAT, LON, PA, 0.004, 300, 200)
        img = np.zeros((200, 300), np.uint8)
        img[95:105, 145:155] = 255
        arr, az0, top = hg.reproject(img, fr, jd, LAT, LON, ppd=200)
        ys, xs = np.nonzero(arr[:, :, 0] > 128)
        c_az = az0 + (xs.mean() + 0.5) / 200
        c_alt = top - (ys.mean() + 0.5) / 200
        assert abs(hg.wrap180(c_az - az)) < 2 / 200 and abs(c_alt - 30) < 2 / 200


def _random_stars(fr, density, rng, below_alt=None, jd=None):
    """A detection of uniformly scattered stars (`density` per deg² of the frame), none below `below_alt`."""
    n = rng.poisson(density * fr.fov[0] * fr.fov[1])
    xy = np.column_stack([rng.uniform(0, fr.w, n), rng.uniform(0, fr.h, n)])
    if below_alt is not None:
        alt, _ = hg.radec_to_altaz(*fr.pixel_to_radec(xy[:, 0], xy[:, 1]), jd, LAT, LON)
        xy = xy[alt >= below_alt]
    return hg.Detection(xy, 0.0, fr.w, fr.h)


# The rig of the scans that found obstructions in a clear sky: RedCat 51 + miniCam8M (2.56° × 1.45°, 0.25° bins),
# 3 s frames (≈ 58 stars/deg²), turned 30°, ceiling 80°.
REDCAT = dict(scale=0.0026, w=986, h=557, pa=330.0, res=0.25)


@pytest.mark.parametrize("alt", [80.0, 60.0, 25.0])
def test_a_clear_sky_has_no_edges(alt):
    """Pure sky, at the ceiling (bins only 0.04° of sky wide there) or low: no bin may find an obstruction."""
    jd = hg.julian_day(NIGHT)
    rng = np.random.default_rng(3)
    r = REDCAT
    false = 0
    for az in np.arange(0.0, 360.0, 20.0):
        fr = hg.frame_at(alt, az, jd, LAT, LON, r["pa"], r["scale"], r["w"], r["h"])
        prof = hg.BinProfile(az - 3, az + 3, r["res"], 10, 80, r["res"])
        rho = float(hg.expected_density(58.0, 80.0, alt))
        hg.analyse(prof, fr, _random_stars(fr, rho, rng), jd, LAT, LON, 58.0, 80.0)
        false += sum(1 for b in prof.bins if b.seen and (b.edge is not None or b.lb > 0))
    assert false == 0


def test_a_sparse_field_is_not_an_obstruction():
    """Low in the south the sky may show a third of the stars of the Milky Way overhead: still sky."""
    jd = hg.julian_day(NIGHT)
    rng = np.random.default_rng(5)
    r = REDCAT
    false = 0
    for az in np.arange(120.0, 240.0, 10.0):
        fr = hg.frame_at(25.0, az, jd, LAT, LON, r["pa"], r["scale"], r["w"], r["h"])
        prof = hg.BinProfile(az - 3, az + 3, r["res"], 10, 80, r["res"])
        rho = 0.35 * float(hg.expected_density(58.0, 80.0, 25.0))
        hg.analyse(prof, fr, _random_stars(fr, rho, rng), jd, LAT, LON, 58.0, 80.0)
        false += sum(1 for b in prof.bins if b.seen and (b.edge is not None or b.lb > 0))
    assert false == 0


def test_a_real_edge_is_still_found_with_few_stars():
    """The same sparse rig, a roof at 20.5° across a frame centred at 20°: found within 0.5° (a bin at the frame's
    side may stay unknown, none may be wrong)."""
    jd = hg.julian_day(NIGHT)
    rng = np.random.default_rng(7)
    r = REDCAT
    fr = hg.frame_at(20.0, 150.0, jd, LAT, LON, r["pa"], r["scale"], r["w"], r["h"])
    prof = hg.BinProfile(149, 151, r["res"], 10, 80, r["res"])
    rho = float(hg.expected_density(58.0, 80.0, 20.0))
    hg.analyse(prof, fr, _random_stars(fr, rho, rng, below_alt=20.5, jd=jd), jd, LAT, LON, 58.0, 80.0)
    seen = [b for b in prof.bins if b.seen]
    found = [b.edge for b in seen if b.edge is not None]
    assert len(found) >= len(seen) - 2 and all(abs(e - 20.5) < 0.5 for e in found), [b.edge for b in seen]


def test_light_dome_is_not_an_obstruction():
    jd = hg.julian_day(NIGHT)
    scene = SkyScene()
    scale = 0.0045
    ref_fr = hg.frame_at(40, 270, jd, LAT, LON, PA, scale, 750, 500)
    ref = hg.detect_stars(scene.render(ref_fr, jd, LAT, LON, 750, 500))
    prof = hg.BinProfile(265, 275, 0.5, 10, 40, 0.5)
    fr = hg.frame_at(14, 270, jd, LAT, LON, PA, scale, 750, 500)
    det = hg.detect_stars(scene.render(fr, jd, LAT, LON, 750, 500))
    hg.analyse(prof, fr, det, jd, LAT, LON, hg.density(ref, ref_fr), 40)
    seen = [b for b in prof.bins if b.seen]
    assert seen and all(b.edge is None or b.edge < 13.5 for b in seen)


# ---------------------------------------------------------------------------- the scan

def test_partial_scan_finds_the_trees(tmp_path):
    nina = FakeNina()
    job = _run(_job(nina, tmp_path), azFrom=90.0, azTo=170.0)
    assert job.state["phase"] == "done", job.state
    errs = _profile_error(job, 95, 165)
    assert errs and np.median(errs) < 0.6 and np.percentile(errs, 90) < 1.5, sorted(errs)[-10:]
    # Only that range was scanned.
    azs = [f["az"] for f in job.scan["frames"]]
    assert min(azs) >= 89 and max(azs) <= 171
    # The plate solve gave the orientation and corrected the pointing.
    assert job.scan["orientation"]["pa"] == pytest.approx(PA, abs=0.01)
    # Tiles and thumbnails were written.
    assert (tmp_path / job.scan["id"] / "tile-0.png").is_file()
    assert (tmp_path / job.scan["id"] / "frame-0.jpg").is_file()
    # The mount went back where it was, the filter too.
    assert nina.calls[-1] == ("slew", 10.0, 40.0)
    assert ("filter", 4) in nina.calls


def test_narrow_field_turned_frames(tmp_path):
    """An 800 mm field turned 37°: the frames' corners must not make false edges (every bin within 1°)."""
    job = _run(_job(FakeNina(focal=800.0), tmp_path), azFrom=100.5, azTo=112.0)
    assert job.state["phase"] == "done", job.state
    errs = _profile_error(job, 101, 111.5)
    assert len(errs) > 30 and max(errs) < 1.0, sorted(errs)[-5:]
    assert all(b["status"] != "pending" for b in job.scan["profile"])


def test_never_below_the_floor_nor_in_a_no_go_zone(tmp_path):
    nina = FakeNina()
    site = {**SITE, "scanLimits": {"floor": 12, "noGo": [{"azFrom": 120, "azTo": 135}]}}
    job = _run(_job(nina, tmp_path), site=site, azFrom=100.0, azTo=150.0, floor=8.0)
    assert job.state["phase"] == "done", job.state
    assert all(alt >= 12 - 1e-6 for alt, _ in job.slews)
    assert not any(120 <= az <= 135 for _, az in job.slews)
    assert any(b["status"] == "nogo" for b in job.scan["profile"])


def test_columns_overlap_without_gaps(tmp_path):
    job = _run(_job(FakeNina(), tmp_path), azFrom=20.0, azTo=60.0, overlap=0.2)
    prof = job.scan["profile"]
    assert all(b["status"] != "pending" for b in prof), [b for b in prof if b["status"] == "pending"][:3]
    est = estimate({**_params(azFrom=20.0, azTo=60.0)}, job.scan["optics"]["fov"])
    assert len(job.scan["frames"]) <= est["frames"] * 1.6


def test_cloud_is_skipped_not_called_an_obstruction(tmp_path):
    nina = FakeNina(cloud=lambda az: 0.97 if 40 <= az % 360 <= 70 else 0.0)
    job = _run(_job(nina, tmp_path), azFrom=0.0, azTo=100.0)
    assert job.state["phase"] == "done"
    cloudy = [b for b in job.scan["profile"] if 45 <= b["az"] <= 65]
    assert cloudy and all(b["status"] == "cloud" for b in cloudy)
    assert any("cloud" in n for n in job.state["notes"])


def test_pier_flip_turns_the_frames(tmp_path):
    nina = FakeNina(pier_flip_az=(130, 360))
    job = _run(_job(nina, tmp_path), azFrom=95.0, azTo=165.0)
    errs = _profile_error(job, 100, 160)
    assert errs and np.median(errs) < 0.8


def test_cancel_returns_the_mount(tmp_path):
    nina = FakeNina()
    job = _job(nina, tmp_path)

    async def go():
        job.start(SITE, _params())
        while len(job.scan["frames"]) < 3:
            await asyncio.sleep(0.01)
        job.cancel()
        await job.task

    asyncio.run(go())
    assert job.state["phase"] == "cancelled"
    assert "slew_stop" in nina.calls and nina.calls[-1] == ("slew", 10.0, 40.0)


class FlakyNina(FakeNina):
    """NINA's camera answering "Unknown error" for the captures numbered in `fail` (0-based)."""

    def __init__(self, fail=(), **kw):
        super().__init__(**kw)
        self.fail = set(fail)
        self.captures = 0

    async def capture(self, duration, gain=None, solve=False, scale=0.25, timeout=None):
        k = self.captures
        self.captures += 1
        if k in self.fail:
            raise NinaError("/equipment/camera/capture: Unknown error")
        return await super().capture(duration, gain, solve, scale, timeout)


def test_a_failed_capture_is_tried_again(tmp_path):
    nina = FlakyNina(fail={4, 9, 10})
    job = _run(_job(nina, tmp_path), azFrom=100.0, azTo=130.0)
    assert job.state["phase"] == "done", job.state
    assert sum("trying again" in n for n in job.state["notes"]) == 3


def _resume(job, scan=None, site=SITE):
    async def go():
        job.resume(scan or job.scan, site)
        await job.task
        return job
    return asyncio.run(go())


def test_a_failed_scan_resumes_where_it_stopped(tmp_path):
    """NINA fails for good after a while; resumed, the scan goes on in the same record and finds the trees."""
    nina = FlakyNina(fail=set(range(14, 40)))
    job = _job(nina, tmp_path)
    _run(job, azFrom=90.0, azTo=170.0)
    assert job.state["phase"] == "failed" and "Unknown error" in job.state["error"]
    sc = job.scan
    assert hs_mod.resumable(sc) and hs_mod.scan_summary(sc)["resumable"]
    assert "resume" not in hs_mod.public(sc) and hs_mod.public(sc)["resumable"]
    stopped_at, frames_before = sc["resume"]["az"], len(sc["frames"])
    nina.fail = set()
    _resume(job)
    assert job.state["phase"] == "done", job.state
    sc = job.scan
    assert sc["id"] and len(sc["resumed"]) == 1 and not hs_mod.resumable(sc) and "resume" not in sc
    # Frames numbered on from where they stopped, none redone from the start of the range.
    ns = [f["n"] for f in sc["frames"]]
    assert ns == list(range(len(ns))) and len(ns) > frames_before
    later = [f["az"] for f in sc["frames"][frames_before:] if not f["reference"]]
    assert min(later) >= stopped_at - 5
    errs = _profile_error(job, 95, 165)
    assert errs and np.median(errs) < 0.6 and np.percentile(errs, 90) < 1.5, sorted(errs)[-10:]
    assert all(alt >= 10 - 1e-6 for alt, _ in job.slews)


def test_a_scan_saved_without_a_snapshot_resumes_too(tmp_path):
    """Scans saved before resuming existed: the snapshot is rebuilt from the profile and the last frame."""
    nina = FlakyNina(fail=set(range(14, 40)))
    job = _job(nina, tmp_path)
    _run(job, azFrom=90.0, azTo=170.0)
    old = {k: v for k, v in job.scan.items() if k != "resume"}
    assert hs_mod.resumable(old)
    nina.fail = set()
    _resume(job, old)
    assert job.state["phase"] == "done", job.state
    errs = _profile_error(job, 95, 165)
    assert errs and np.median(errs) < 0.6 and np.percentile(errs, 90) < 1.5, sorted(errs)[-10:]


def test_resume_refusals(tmp_path):
    job = _run(_job(FakeNina(), tmp_path), azFrom=100.0, azTo=110.0)
    assert job.state["phase"] == "done"
    with pytest.raises(HorizonScanRefused, match="can't be resumed"):
        job.resume(job.scan, SITE)
    failed = {**job.scan, "status": "failed", "resume": {"bins": [{"lb": -5.0, "ub": 90.0}], "az": 105.0, "doneAz": 5.0}}
    with pytest.raises(HorizonScanRefused, match="another site"):
        job.resume(failed, {**SITE, "id": "elsewhere"})


def test_unsolvable_reference_fails_cleanly(tmp_path):
    nina = FakeNina(solve_ok=False)
    job = _run(_job(nina, tmp_path), azFrom=0.0, azTo=40.0)
    assert job.state["phase"] == "failed" and "camera angle" in job.state["error"]
    assert nina.calls[-1] == ("slew", 10.0, 40.0)
    # With the camera angle given, no solve is needed.
    nina2 = FakeNina(solve_ok=False, pointing_error=(0.0, 0.0))
    job2 = _run(_job(nina2, tmp_path), azFrom=100.0, azTo=130.0, cameraAngle=PA)
    assert job2.state["phase"] == "done"


@pytest.mark.parametrize("obs_kw,site,clock,msg", [
    ({"running": True}, SITE, NIGHT, "sequence is running"),
    ({"parked": True}, SITE, NIGHT, "parked"),
    ({}, {**SITE, "lat": 47.0}, NIGHT, "km from"),
    ({}, SITE, NIGHT + 12 * 3600, "sun"),
])
def test_refusals(tmp_path, obs_kw, site, clock, msg):
    job = HorizonScanJob(FakeObs(FakeNina(), **obs_kw), root=lambda: tmp_path, clock=lambda: clock)
    with pytest.raises(HorizonScanRefused, match=msg):
        job.start(site, _params())
    assert job.state is None


def test_refused_while_centering(tmp_path):
    obs = FakeObs(FakeNina())
    obs.center.busy = True
    with pytest.raises(HorizonScanRefused, match="Center on it"):
        HorizonScanJob(obs, root=lambda: tmp_path, clock=lambda: NIGHT).start(SITE, _params())


def test_moon_azimuths_are_skipped(tmp_path, monkeypatch):
    monkeypatch.setattr(HorizonScanJob, "_near_moon", lambda self, az, alt: 60 <= az % 360 <= 80)
    job = _run(_job(FakeNina(), tmp_path), azFrom=40.0, azTo=100.0)
    moon = [b for b in job.scan["profile"] if 65 <= b["az"] <= 75]
    assert moon and all(b["status"] == "moon" for b in moon)


# ---------------------------------------------------------------------------- refining a line

def _line(fn, lo=0.0, hi=360.0, step=1.0):
    return [{"az": float(a % 360), "alt": round(float(fn(a)), 2)} for a in np.arange(lo, hi, step)]


def test_line_at_wraps_like_the_site_editor():
    pts = [{"az": 350.0, "alt": 20.0}, {"az": 10.0, "alt": 10.0}, {"az": 180.0, "alt": 30.0}]
    assert float(hg.line_at(pts, 0.0)) == pytest.approx(15.0)
    assert float(hg.line_at(pts, 360.0)) == pytest.approx(15.0)
    assert float(hg.line_at(pts, 95.0)) == pytest.approx(20.0)
    assert float(hg.line_at(pts, 265.0)) == pytest.approx(25.0)
    assert float(hg.line_at([{"az": 5, "alt": 12}], 200.0)) == 12.0
    assert hg.line_at([], 10.0) is None


def test_check_line_verdicts():
    prof = [
        {"az": 1.0, "alt": 20.0, "lb": 19.9, "ub": 20.1, "status": "measured"},
        {"az": 2.0, "alt": 23.0, "lb": 22.9, "ub": 23.1, "status": "measured"},   # obstruction above the line
        {"az": 3.0, "alt": 15.0, "lb": 14.9, "ub": 15.1, "status": "measured"},   # sky below the line
        {"az": 4.0, "alt": 10.0, "lb": -5.0, "ub": 10.0, "status": "limit"},      # sky to the floor, line below it
        {"az": 5.0, "alt": None, "lb": 12.0, "ub": 26.0, "status": "partial"},
        {"az": 6.0, "alt": None, "lb": -5.0, "ub": 90.0, "status": "cloud"},
    ]
    line = [{"az": 0.0, "alt": 20.0}, {"az": 3.5, "alt": 20.0}, {"az": 4.0, "alt": 8.0}, {"az": 4.5, "alt": 20.0}]
    got = hg.check_line(prof, line, 0.25)
    assert [c["verdict"] for c in got] == ["ok", "higher", "lower", "ok", "unsure", None]
    assert got[1]["diff"] == pytest.approx(3.0) and got[2]["diff"] == pytest.approx(-5.0)


def test_refining_a_good_line_confirms_it_in_fewer_frames(tmp_path):
    """The true horizon as the line: one frame a column on it, and every bin seen says the line is right."""
    line = _line(lambda a: max(default_horizon(a), 0), 80, 181, 0.5)
    mapped = _run(_job(FakeNina(), tmp_path), azFrom=90.0, azTo=170.0)
    job = _run(_job(FakeNina(), tmp_path), azFrom=90.0, azTo=170.0, mode="refine", line=line)
    assert job.state["phase"] == "done", job.state
    sc = job.scan
    assert sc["params"]["mode"] == "refine" and sc["checkTol"] > 0
    assert len(sc["frames"]) < len(mapped.scan["frames"])
    verdicts = [c["verdict"] for c in sc["check"] if 95 <= c["az"] <= 165 and c["verdict"]]
    assert verdicts and verdicts.count("ok") >= 0.9 * len(verdicts), verdicts
    # The ceiling went above the trees (30°), for the reference frames.
    assert sc["params"]["ceiling"] >= 40.0
    assert hs_mod.scan_summary(sc)["mode"] == "refine" and "line" not in hs_mod.scan_summary(sc)["params"]


def test_refining_a_wrong_line_finds_where_it_is_wrong(tmp_path):
    """A line at 12° where the trees are (100–160°), and at 20° where the sky goes down to 12°: both found."""
    line = _line(lambda a: 20.0 if 165 <= a else 12.0, 80, 200, 1.0)
    job = _run(_job(FakeNina(), tmp_path), azFrom=90.0, azTo=185.0, mode="refine", line=line)
    assert job.state["phase"] == "done", job.state
    errs = _profile_error(job, 95, 158)
    assert errs and np.median(errs) < 0.6, sorted(errs)[-10:]
    check = {round(c["az"]): c for c in job.scan["check"] if c["verdict"]}
    trees = [c["verdict"] for a, c in check.items() if 110 <= a <= 150]
    assert trees and trees.count("higher") >= 0.9 * len(trees), trees
    open_sky = [c["verdict"] for a, c in check.items() if 168 <= a <= 182]
    assert open_sky and open_sky.count("lower") >= 0.8 * len(open_sky), open_sky
    assert all(alt >= 10 - 1e-6 for alt, _ in job.slews)


def test_refining_needs_a_line(tmp_path):
    with pytest.raises(HorizonScanRefused, match="no horizon line"):
        _job(FakeNina(), tmp_path).start(SITE, _params(mode="refine", line=[]))


def test_estimate_of_a_refine(tmp_path):
    fov = [3.4, 2.3]
    line = _line(lambda a: 30.0)
    e = estimate(_params(azFrom=90.0, azTo=170.0, mode="refine", line=line, ceiling=20.0), fov)
    assert e["ceiling"] == 33.0
    m = estimate(_params(azFrom=90.0, azTo=170.0), fov)
    assert e["frames"] < m["frames"]


def test_optics_from_nina_or_the_rig():
    o = hs_mod.optics(CAMERA, {"TelescopeSettings": {"FocalLength": 400}}, None)
    assert o["fov"][0] == pytest.approx(3000 * 7.52 / 400 * 206.265 / 3600, rel=1e-3) and o["source"] == "NINA"
    o2 = hs_mod.optics({}, None, {"widthPx": 6248, "heightPx": 4176, "pixelSizeUm": 3.76, "focalLength": 250})
    assert o2["source"] == "your frames' headers" and math.isclose(o2["scale"], 3.76 / 250 * 206.265 / 3600)
    assert hs_mod.optics({}, None, None) is None
