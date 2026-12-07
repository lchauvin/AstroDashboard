"""Horizon scan: map a site's obstructions with the telescope, on a click (Settings › Sites), never automatically.

The mount steps around the horizon in columns. In each column, short snapshots (not saved by NINA) go up or
down until every azimuth bin of the column knows where its sky ends (`horizon_geometry.analyse`): usually one
frame, since a column starts where its neighbour found the horizon. Columns are spaced by the frame's real width
at that altitude, with an overlap, so the bins between them are all seen. A reference frame at the ceiling, every
`REF_EVERY_DEG` of azimuth, gives the sky's star density (no stars there: cloud, those columns are skipped).

Refining a line (`mode` "refine", the site's horizon as the page has it in `line`): every column starts with a frame
centred on the line instead of where its neighbour found the horizon, so the frame has the sky above the line and the
obstruction below it; where it hasn't, the column goes up or down as above. Each bin then says whether the line is
confirmed, too low (the obstruction is higher) or too high (sky below it): `hg.check_line`, kept in `check`. The
ceiling is raised above the line's highest point, for the reference frames.

The first reference is plate solved by NINA: the camera's position angle (which way is up in the frames), the true
pixel scale and the mount's pointing error, applied to every later slew. On a German mount the angle turns half a
turn on the other side of the pier, which the mount reports after every slew.

Refused while a sequence runs, with the sun up, a Center on it under way, the mount parked or elsewhere than the
site. A failed, cancelled or interrupted scan resumes (`resume`) where it stopped: its record keeps the profile's
bins and the column under way; the plate solve and the reference are made again (the sky and the mount moved).
A capture NINA fails is tried again (`CAPTURE_RETRIES`) before the scan gives up. Never commanded: a pointing below the floor or in a no-go zone (`_safe`, checked before every slew).
PHD2 is stopped if it guides. At the end, finished, failed or cancelled, the filter is put back and the mount
slewed back where it was. Every frame is reprojected into an az × alt panorama tile for the page.
"""

from __future__ import annotations

import asyncio
import copy
import io
import logging
import math
import re
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any, Awaitable, Callable

import numpy as np

from .. import sky as ephem
from . import equipment as eq
from . import horizon_geometry as hg
from .nina import NinaError, NinaUnavailable

if TYPE_CHECKING:
    from .runtime import Observatory

log = logging.getLogger(__name__)

ACTIVE = ("starting", "scanning", "returning")
SUN_MAX_ALT = -12.0
MOON_AVOID_DEG = 15.0
REF_EVERY_DEG = 30.0
REF_MIN_STARS = 25          # fewer in a reference frame: cloud
CLOUD_FRACTION = 0.1       # a frame with fewer stars than this × expected where sky was expected: check for cloud
REF_KEEP = 0.4              # a reference with less than this × the clearest one's star density: cloud
REF_TARGET_STARS = 150      # the first reference's exposure grows until it shows this many (or MAX_EXPOSURE_S)
MAX_EXPOSURE_S = 15.0
MAX_FRAMES_PER_COLUMN = 6
DOWNLOAD_PX = 1000          # frames are fetched about this wide (NINA resizes them)
SITE_RADIUS_KM = 5.0
SECONDS_PER_FRAME = 7.0     # slew + download + analysis, on top of the exposure (the estimate)
MAX_TILES_PER_POLL = 60
CAPTURE_RETRIES = 2         # a capture NINA fails ("Unknown error") is tried this many more times …
CAPTURE_RETRY_S = 5.0       # … after this pause
RESUMABLE = ("failed", "cancelled", "interrupted")
PRIVATE = ("frames", "resume")  # not sent with the scan's record to the page (frames go as tiles, resume is internal)
REFINE_CLEARANCE = 3.0      # refining a line: the ceiling (reference frames) at least this far above its highest point
CHECK_TOL = 0.25            # … and the line is confirmed within this of where the horizon was bracketed


class HorizonScanRefused(RuntimeError):
    """Not started: nothing was moved."""


class _Cancelled(Exception):
    pass


def _km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 6371.0 * 2 * math.asin(min(1.0, math.sqrt(a)))


def _find(d: Any, key: str) -> Any:
    """The first value under `key` anywhere in a nested dict (NINA's profile is deep)."""
    if isinstance(d, dict):
        for k, v in d.items():
            if k == key:
                return v
        for v in d.values():
            r = _find(v, key)
            if r is not None:
                return r
    elif isinstance(d, list):
        for v in d:
            r = _find(v, key)
            if r is not None:
                return r
    return None


def optics(camera: dict, profile: dict | None, rig: dict | None) -> dict | None:
    """{w, h (sensor px), pixelUm, focalMm, fov: [w°, h°], source} from NINA's camera + profile, else the rig."""
    w, h = eq._num(eq._pick(camera, "XSize")), eq._num(eq._pick(camera, "YSize"))
    pix = eq._num(eq._pick(camera, "PixelSize")) or eq._num(_find(profile or {}, "PixelSize"))
    focal = eq._num((_find(profile or {}, "TelescopeSettings") or {}).get("FocalLength") if profile else None)
    source = "NINA"
    if rig:
        w = w or eq._num(rig.get("widthPx"))
        h = h or eq._num(rig.get("heightPx"))
        pix = pix or eq._num(rig.get("pixelSizeUm"))
        if not focal:
            focal, source = eq._num(rig.get("focalLength")), "your frames' headers"
    if not (w and h and pix and focal):
        return None
    scale = pix / focal * 206.265 / 3600.0  # deg per sensor px
    return {"w": int(w), "h": int(h), "pixelUm": pix, "focalMm": focal, "scale": scale,
            "fov": [round(w * scale, 3), round(h * scale, 3)], "source": source}


def refining(params: dict) -> bool:
    return params.get("mode") == "refine" and bool(params.get("line"))


def _line_samples(params: dict) -> np.ndarray:
    """The line being refined every half degree over the scan's range."""
    a0 = float(params["azFrom"])
    rng = (float(params["azTo"]) - a0) % 360.0 or 360.0
    return np.asarray(hg.line_at(params["line"], a0 + np.arange(0.0, rng + 0.25, 0.5)), dtype=float)


def refine_ceiling(params: dict) -> float:
    """The ceiling of a refining scan: high enough for its reference frames to be above the whole line."""
    ceiling = float(params["ceiling"])
    if not refining(params):
        return ceiling
    return max(ceiling, min(80.0, float(_line_samples(params).max()) + REFINE_CLEARANCE))


def estimate(params: dict, fov: list[float]) -> dict:
    """Frames and time for a scan, before the camera's orientation is known (the frame's short side across)."""
    rng = (params["azTo"] - params["azFrom"]) % 360.0 or 360.0
    short, long_ = min(fov), max(fov)
    ceiling = refine_ceiling(params)
    mean_alt = (params["floor"] + ceiling) / 2
    if refining(params):   # one frame a column, mostly: on the line
        mean_alt = float(np.clip(_line_samples(params), params["floor"], ceiling).mean())
    width = short / max(math.cos(math.radians(min(mean_alt, 60))), 0.3)
    step = float(params["sparseStep"]) if params.get("sparseStep") else width * (1 - params["overlap"])
    columns = max(1, math.ceil(rng / max(step, 0.05)))
    frames_per_col = 1.4 if long_ < (ceiling - params["floor"]) else 1.15
    if refining(params):
        frames_per_col = 1.2
    frames = math.ceil(columns * frames_per_col + rng / REF_EVERY_DEG + 2)
    exposure = float(params.get("exposure") or 3.0)
    return {"columns": columns, "frames": frames, "seconds": round(frames * (exposure + SECONDS_PER_FRAME)),
            "step": round(step, 3), "fov": fov, "ceiling": round(ceiling, 1)}


class HorizonScanJob:
    def __init__(self, obs: "Observatory", root: Callable[[], Path] | None = None,
                 sleep: Callable[[float], Awaitable[None]] = asyncio.sleep, clock: Callable[[], float] = time.time) -> None:
        self.obs = obs
        self.root = root or (lambda: Path("var") / "horizon-scans")
        self._sleep = sleep
        self._clock = clock
        self.task: asyncio.Task | None = None
        self.state: dict[str, Any] | None = None
        self.scan: dict[str, Any] | None = None       # the record being built (persisted as it goes)
        self.prof: hg.BinProfile | None = None
        self._cancel = False
        self.slews: list[tuple[float, float]] = []    # (alt, az) of every pointing commanded, for the tests
        self._cursor: dict[str, Any] = {}               # the column under way: where a resume starts

    # ------------------------------------------------------------------ public

    @property
    def busy(self) -> bool:
        return bool(self.state and self.state["phase"] in ACTIVE)

    def as_dict(self) -> dict | None:
        return dict(self.state) if self.state else None

    def poll(self, scan_id: str | None, since: int, rev: int) -> dict:
        """The job's state, and for the scan in progress (or `scan_id` if it is that one) the tiles after `since`
        and the profile when it changed since `rev`."""
        out: dict[str, Any] = {"job": self.as_dict()}
        sc = self.scan
        if sc and (scan_id is None or scan_id == sc["id"]):
            out["scanId"] = sc["id"]
            tiles = [f for f in sc["frames"] if f["n"] >= since][:MAX_TILES_PER_POLL]
            out["frames"] = tiles
            out["rev"] = sc["rev"]
            if sc["rev"] != rev:
                out["scan"] = public(sc)
        return out

    def _preflight(self, site: dict, params: dict) -> tuple[float, float, float, list[dict]]:
        """What every start (or resume) checks: (lat, lon, floor, no-go zones). Raises HorizonScanRefused."""
        obs = self.obs
        if self.busy:
            raise HorizonScanRefused("A horizon scan is already under way.")
        if getattr(obs, "center", None) is not None and obs.center.busy:
            raise HorizonScanRefused("A Center on it is under way: try again once it is done.")
        if not obs.nina or not obs.nina_status.get("connected"):
            raise HorizonScanRefused("NINA is not reachable.")
        if obs.sequence.get("status") == "running":
            raise HorizonScanRefused("NINA's sequence is running: stop it first (the scan never touches a sequence).")
        mount = obs.equipment.get("mount") or {}
        camera = obs.equipment.get("camera") or {}
        if not mount.get("Connected"):
            raise HorizonScanRefused("The mount is not connected in NINA.")
        if mount.get("AtPark"):
            raise HorizonScanRefused("The mount is parked: unpark it in NINA first.")
        if not camera.get("Connected"):
            raise HorizonScanRefused("The camera is not connected in NINA.")
        if camera.get("IsExposing"):
            raise HorizonScanRefused("The camera is exposing: wait for it to finish.")
        lat = eq._num(eq._pick(mount, "SiteLatitude"))
        lon = eq._num(eq._pick(mount, "SiteLongitude"))
        if lat is None or lon is None:
            lat, lon = float(site["lat"]), float(site["lon"])
        elif _km(lat, lon, float(site["lat"]), float(site["lon"])) > SITE_RADIUS_KM and not getattr(obs, "simulated", False):
            raise HorizonScanRefused(
                f"The mount is set up at {lat:.4f}, {lon:.4f}, more than {SITE_RADIUS_KM:g} km from {site['name']}: "
                "scan the site the telescope is at.")
        sun = ephem.sun_altitude(hg.julian_day(self._clock()), lat, lon)
        if sun > SUN_MAX_ALT and not getattr(obs, "simulated", False):  # the simulator's sky is always dark
            raise HorizonScanRefused(f"The sun is at {sun:.0f}°: the scan needs a dark sky (sun below {SUN_MAX_ALT:g}°).")
        limits = site.get("scanLimits") or {}
        floor = max(float(params["floor"]), float(limits.get("floor") or 0))
        if floor >= float(params["ceiling"]) - 2:
            raise HorizonScanRefused("The ceiling must be at least 2° above the floor (and the site's scan floor).")
        zones = [{"azFrom": float(z["azFrom"]), "azTo": float(z["azTo"])} for z in
                 [*(limits.get("noGo") or []), *(params.get("noGo") or [])]]
        return lat, lon, floor, zones

    def start(self, site: dict, params: dict, rig: dict | None = None) -> dict:
        if params.get("mode") == "refine":
            if not params.get("line"):
                raise HorizonScanRefused("There is no horizon line to refine: draw one in the editor, or map the "
                                         "horizon first.")
            params = {**params, "ceiling": refine_ceiling(params)}
        else:
            params = {**params, "mode": "map", "line": []}
        lat, lon, floor, zones = self._preflight(site, params)
        opt = optics(self.obs.equipment.get("camera") or {}, None, rig)  # completed with NINA's profile when the scan starts
        p = {**params, "floor": floor, "noGo": zones}
        sid = uuid.uuid4().hex[:12]
        self.scan = {"id": sid, "siteId": site["id"], "siteName": site.get("name"), "params": p, "started": self._clock(),
                     "finished": None, "lat": lat, "lon": lon, "frames": [], "profile": [], "rev": 0, "edits": [],
                     "ppd": None, "altRange": None, "optics": opt, "orientation": None, "status": "running",
                     "partial": (float(p["azTo"]) - float(p["azFrom"])) % 360.0 != 0.0}
        return self._launch(None)

    def resume(self, scan: dict, site: dict) -> dict:
        """Go on with a failed, cancelled or interrupted scan of `site` from the column it stopped in, in the same
        record (its frames, profile and corrections kept). The site's limits as they are now apply."""
        snap = snapshot_of(scan) if scan.get("status") in RESUMABLE else None
        if snap is None:
            raise HorizonScanRefused("This scan can't be resumed (finished, or stopped before its first frames): "
                                     "start a new one.")
        if scan.get("siteId") != site["id"]:
            raise HorizonScanRefused("This scan is of another site.")
        old = scan["params"]
        lat, lon, floor, zones = self._preflight(site, {**old, "noGo": []})
        if _km(lat, lon, float(scan["lat"]), float(scan["lon"])) > SITE_RADIUS_KM:
            raise HorizonScanRefused("The mount is set up elsewhere than where this scan was made.")
        seen = {(z["azFrom"], z["azTo"]) for z in zones}
        zones += [z for z in old.get("noGo") or [] if (float(z["azFrom"]), float(z["azTo"])) not in seen]
        sc = copy.deepcopy(scan)
        sc["params"] = {**old, "floor": max(floor, float(old["floor"])), "noGo": zones}
        sc.update(status="running", finished=None, lat=lat, lon=lon)
        sc.setdefault("resumed", []).append(self._clock())
        self.scan = sc
        return self._launch(snap)

    def _launch(self, resume: dict | None) -> dict:
        sc = self.scan
        assert sc is not None
        self._cancel = False
        self.prof = None   # the last scan's: never snapshotted into this one
        self._cursor = {}  # set once the scan proper is under way (until then the record's own `resume` stands)
        self.state = {"phase": "starting", "message": "Resuming…" if resume else "Starting…", "scanId": sc["id"],
                      "siteId": sc["siteId"], "started": self._clock(), "finished": None, "error": None,
                      "framesDone": len(sc["frames"]), "framesEstimate": None, "pointing": None, "notes": []}
        try:
            self.task = asyncio.create_task(self._run(resume), name="obs-horizon-scan")
        except RuntimeError:   # no event loop (called from a thread): nothing started
            self.state, self.scan = None, None
            raise
        return self.as_dict()

    def cancel(self) -> dict | None:
        if self.busy:
            self._cancel = True
            if self.state:
                self.state["message"] = "Cancelling after this frame…"
        return self.as_dict()

    # ------------------------------------------------------------------ steps

    def _phase(self, phase: str, message: str) -> None:
        assert self.state is not None
        self.state.update(phase=phase, message=message)
        log.info("horizon scan: %s — %s", phase, message)

    def _note(self, text: str) -> None:
        assert self.state is not None
        self.state["notes"].append(text)
        log.info("horizon scan: %s", text)

    def _check(self) -> None:
        if self._cancel:
            raise _Cancelled()

    def _safe(self, alt: float, az: float) -> None:
        p = self.scan["params"]  # type: ignore[index]
        if alt < p["floor"] - 1e-6 or alt > 89.0:
            raise RuntimeError(f"refused pointing at altitude {alt:.1f}° (floor {p['floor']:g}°)")
        if hg.in_nogo(az, p["noGo"]):
            raise RuntimeError(f"refused pointing at azimuth {az:.1f}° (no-go zone)")

    def _save(self) -> None:
        sc = self.scan
        store = getattr(self.obs, "store", None)
        if sc is None:
            return
        if self.prof is not None and self._cursor and sc.get("status") != "done":
            sc["resume"] = self._snapshot()
        elif sc.get("status") == "done":
            sc.pop("resume", None)
        if store is None or not hasattr(store, "save_horizon_scan"):
            return
        try:
            store.save_horizon_scan(sc["id"], sc["siteId"], sc)
        except Exception:  # noqa: BLE001 — the scan goes on; the page still has it in memory
            log.exception("horizon scan: could not save")

    def _snapshot(self) -> dict[str, Any]:
        """What `resume` needs: the bins as they are, and the column under way (redone: it may be unfinished)."""
        assert self.prof is not None
        return {"bins": [vars(b).copy() for b in self.prof.bins], **self._cursor, "offset": list(self.offset),
                "exposure": self.exposure}

    def _publish_profile(self) -> None:
        assert self.scan is not None and self.prof is not None
        sc = self.scan
        sc["profile"] = self.prof.as_list()
        if refining(sc["params"]):
            sc["check"] = hg.check_line(sc["profile"], sc["params"]["line"], CHECK_TOL)
            sc["checkTol"] = round(CHECK_TOL + self.prof.tol / 2, 2)
        sc["rev"] += 1

    async def _run(self, resume: dict | None = None) -> None:
        nina = self.obs.nina
        assert nina is not None and self.scan is not None and self.state is not None
        sc, p = self.scan, self.scan["params"]
        start_coords: tuple[float, float] | None = None
        filter_before: int | None = None
        try:
            folder = self.root() / sc["id"]
            folder.mkdir(parents=True, exist_ok=True)
            self._dir = folder
            mount = await nina.mount_info()
            start_coords = self._mount_j2000(mount)
            try:
                prof = await nina.profile()
            except (NinaError, NinaUnavailable):
                prof = None
            sc["optics"] = optics(self.obs.equipment.get("camera") or {}, prof, p.get("rig")) or sc["optics"]
            if not sc["optics"]:
                raise RuntimeError("The camera's size, pixel size or the focal length is unknown (NINA's profile, or "
                                   "frames with FOCALLEN/XPIXSZ in the Library).")
            fw = (self.obs.equipment.get("filterwheel") or {})
            if p.get("filterId") is not None and fw.get("Connected"):
                filter_before = eq._num((fw.get("SelectedFilter") or {}).get("Id"))
                filter_before = None if filter_before is None else int(filter_before)
                if filter_before != int(p["filterId"]):
                    self._phase("starting", "Changing the filter…")
                    await nina.change_filter(int(p["filterId"]))
            phd2 = getattr(self.obs, "phd2", None)
            if phd2 is not None and getattr(phd2, "connected", False) and phd2.state.app_state in ("Guiding", "Looping", "Calibrating"):
                await phd2.stop()
                self._note("PHD2 was stopped (it was guiding).")
            await self._scan(resume)
            self._phase("returning", "Slewing back where the mount was…")
            sc["status"] = "done"
        except _Cancelled:
            sc["status"] = "cancelled"
            self._note("Cancelled.")
            try:
                await nina.slew_stop()
            except (NinaError, NinaUnavailable):
                pass
        except (NinaError, NinaUnavailable) as exc:
            sc["status"] = "failed"
            self.state["error"] = str(exc)
            self._note(f"NINA: {exc}")
        except Exception as exc:  # noqa: BLE001
            log.exception("horizon scan failed")
            sc["status"] = "failed"
            self.state["error"] = f"{type(exc).__name__}: {exc}"
            self._note(self.state["error"])
        # Put things back, whatever happened.
        self.state["phase"] = "returning"
        if filter_before is not None and p.get("filterId") is not None and filter_before != int(p["filterId"]):
            try:
                await nina.change_filter(filter_before)
            except (NinaError, NinaUnavailable) as exc:
                self._note(f"The filter could not be put back: {exc}")
        if start_coords is not None:
            try:
                self.state["message"] = "Slewing back where the mount was…"
                await nina.slew(*start_coords)
            except (NinaError, NinaUnavailable) as exc:
                self._note(f"The mount could not be slewed back: {exc}")
        if self.prof is not None:
            self._publish_profile()
        sc["finished"] = self._clock()
        self._save()
        done = len(sc["frames"])
        msg = {"done": f"Scan finished: {done} frames.", "cancelled": f"Scan cancelled after {done} frames.",
               "failed": f"Scan failed after {done} frames: {self.state.get('error')}"}[sc["status"]]
        self.state.update(phase=sc["status"], message=msg, finished=self._clock(), pointing=None)
        log.info("horizon scan: %s", msg)

    def _mount_j2000(self, mount: dict) -> tuple[float, float] | None:
        c = mount.get("Coordinates") if isinstance(mount.get("Coordinates"), dict) else None
        ra = eq._num(c.get("RADegrees")) if c else None
        dec = eq._num(c.get("Dec")) if c else None
        epoch = str((c or {}).get("Epoch") or "JNOW")
        if ra is None:
            h = eq._num(mount.get("RightAscension"))
            ra = h * 15 if h is not None else None
            dec = eq._num(mount.get("Declination"))
        if ra is None or dec is None:
            return None
        if epoch.upper() == "JNOW":
            r, d = hg.date_to_j2000(ra, dec, hg.julian_day(self._clock()))
            return float(r), float(d)
        return ra, dec

    # ------------------------------------------------------------------ the scan proper

    async def _scan(self, resume: dict | None = None) -> None:
        """The columns from `az_from`, or from where `resume` (a snapshot, `_snapshot`) left off."""
        assert self.scan is not None and self.state is not None
        sc, p, opt = self.scan, self.scan["params"], self.scan["optics"]
        lat, lon = sc["lat"], sc["lon"]
        floor, ceiling, overlap = float(p["floor"]), float(p["ceiling"]), float(p["overlap"])
        az_from = float(p["azFrom"]) % 360.0
        rng = (float(p["azTo"]) - float(p["azFrom"])) % 360.0 or 360.0
        self.dl_scale = min(1.0, DOWNLOAD_PX / opt["w"])
        self.exposure = float(p.get("exposure") or 3.0)
        self.auto_exposure = not p.get("exposure")
        self.gain = p.get("gain")
        fov = opt["fov"]
        res = round(max(0.1, min(2.0, min(fov) / 6)) * 20) / 20 or 0.1
        if resume and sc.get("res"):
            res = float(sc["res"])          # the bins kept are of this width
        tol = max(0.1, res)
        self.prof = hg.BinProfile(az_from, az_from + rng, res, floor, ceiling, tol)
        if resume:
            bins = [hg.Bin(**b) for b in resume["bins"]]
            if len(bins) != len(self.prof.bins):
                raise RuntimeError("The scan's saved profile doesn't match its range: start a new scan.")
            self.prof.bins = bins
        if not (resume and sc.get("ppd") and sc.get("altRange")):   # resumed: the panorama's tiles stay where they are
            pad = max(fov) * 0.75
            sc["altRange"] = [round(floor - pad - 1, 2), round(ceiling + pad + 1, 2)]
            sc["ppd"] = float(max(10, min(200, round(240 / max(min(fov), 1e-3)))))
        sc["res"] = res
        self.pa: float | None = p.get("cameraAngle")   # resumed too: solved again (the camera may have been turned)
        self.flipped = False
        self.pier_ref: str | None = None
        self.offset = (0.0, 0.0)  # (d_alt, d_az) the frames land off the commanded pointing
        self.ref: tuple[float, float] | None = None   # (density, altitude)
        self.ref_az: float | None = None
        self.ref_cloudy = False
        self.ref_best: float | None = None
        self.solves_failed = 0
        self.n = max((int(f["n"]) for f in sc["frames"]), default=-1) + 1
        self._saved_at = len(sc["frames"])

        prev_h: float | None = None
        done_az = 0.0                       # azimuth covered from az_from (unwrapped)
        az = az_from + min(fov) / 2
        if resume:
            az, done_az, prev_h = float(resume["az"]), float(resume["doneAz"]), resume.get("prevH")
            self.offset = tuple(resume.get("offset") or (0.0, 0.0))   # until the plate solve measures it again
            self.exposure = float(resume.get("exposure") or self.exposure)
            self.auto_exposure = False      # found the first time
        left = {**p, "azFrom": az_from + done_az, "azTo": az_from + rng}
        self.state["framesEstimate"] = len(sc["frames"]) + estimate(left, fov)["frames"]
        self._cursor = {"az": az, "doneAz": done_az, "prevH": prev_h}
        self._publish_profile()
        verb = "Checking the line over" if refining(p) else "Scanning"
        if resume:
            self._phase("scanning", f"Resuming at azimuth {az % 360:.1f}° ({rng - done_az:.0f}° of {rng:g}° left)…")
        else:
            self._phase("scanning", f"{verb} {rng:g}° of azimuth from {az_from:g}°…")

        refine = refining(p)
        while done_az < rng - 1e-6:
            self._check()
            self._cursor = {"az": az, "doneAz": done_az, "prevH": prev_h}
            # Refining: every column starts with a frame centred on the line (sky above it, the obstruction below),
            # and goes up or down from there only where the line is wrong.
            start_h = float(hg.line_at(p["line"], az)) if refine else prev_h
            col_alt = start_h if start_h is not None else ceiling
            # Width of a frame at the column's altitude decides the step (known once the orientation is).
            width = self._frame_width(az, col_alt, fov)
            step = float(p["sparseStep"]) if p.get("sparseStep") else width * (1 - overlap)
            lo, hi = az - step / 2, az + step / 2
            if hg.in_nogo(az % 360.0, p["noGo"]):
                self.prof.mark(lo, hi, "nogo")
            elif self._near_moon(az, col_alt):
                self.prof.mark(lo, hi, "moon")
            else:
                h = await self._column(az, lo, hi, start_h, floor, ceiling)
                if h is not None:
                    prev_h = h
            self._publish_profile()
            done_az = (az + step / 2) - az_from
            az = az + step
            self._cursor = {"az": az, "doneAz": done_az, "prevH": prev_h}
            if len(sc["frames"]) - self._saved_at >= 5:
                self._saved_at = len(sc["frames"])
                self._save()

    def _frame_width(self, az: float, alt: float, fov: list[float]) -> float:
        if self.pa is None:
            return min(fov) / max(math.cos(math.radians(min(alt, 70))), 0.3)
        sc = self.scan
        assert sc is not None
        jd = hg.julian_day(self._clock())
        fr = self._frame(alt, az, jd, int(sc["optics"]["w"]), int(sc["optics"]["h"]))
        lo, hi = hg.usable_az_span(fr, jd, sc["lat"], sc["lon"])
        return max(hi - lo, min(fov) * 0.2)

    def _near_moon(self, az: float, alt: float) -> bool:
        assert self.scan is not None
        jd = hg.julian_day(self._clock())
        lat, lon = self.scan["lat"], self.scan["lon"]
        mra, mdec = ephem.moon_radec(jd)
        if ephem.altitude(mra, mdec, jd, lat, lon) < -2:
            return False
        ra, dec = hg.altaz_to_radec(alt, az % 360.0, jd, lat, lon)
        # moon_radec is of date; MOON_AVOID_DEG dwarfs the precession.
        return ephem.separation(float(ra), float(dec), mra, mdec) < MOON_AVOID_DEG

    async def _column(self, az: float, lo: float, hi: float, prev_h: float | None, floor: float, ceiling: float
                      ) -> float | None:
        """Frames at azimuth `az` until the bins in [lo, hi] are resolved; the column's median horizon."""
        assert self.prof is not None and self.scan is not None
        prof = self.prof
        before = copy.deepcopy(prof.bins)   # put back if this column turns out to be in a cloud
        need_ref = self.ref is None or self.ref_cloudy or self.ref_az is None             or abs(hg.wrap180(az - self.ref_az)) >= REF_EVERY_DEG
        if need_ref:
            ok = await self._reference(az, ceiling)
            if not ok:
                self._cloud(before, lo, hi)
                return prev_h
        idx = prof.indices_between(lo, hi)
        if not idx:
            return prev_h
        fov_alt = self._fov_alt(az, prev_h if prev_h is not None else ceiling)
        shot: list[float] = []
        for k in range(MAX_FRAMES_PER_COLUMN):
            self._check()
            if k == 0 and prev_h is not None:
                # The edge is usually where the neighbouring column found it: put it mid-frame.
                alt = min(max(prev_h, floor), ceiling)
                if all(prof.bins[i].resolved(prof.tol) for i in idx):
                    break
            else:
                alt = hg.next_altitude(prof, idx, fov_alt, floor, ceiling)
                if alt is None:
                    break
            if any(abs(alt - a) < prof.tol for a in shot):
                break   # been there: nothing new to learn (an edge at a frame's border, a noisy bin): move on
            det, fr = await self._shoot(alt, az)
            shot.append(alt)
            # Hardly any stars where the neighbouring column had sky: cloud, or a sudden obstruction. Check.
            if prev_h is not None and self.ref is not None and alt - fov_alt / 2 > prev_h + prof.tol:
                expected = float(hg.expected_density(self.ref[0], self.ref[1], alt)) * fr.fov[0] * fr.fov[1]
                if len(det.xy) < CLOUD_FRACTION * expected and await self._is_cloud(az, ceiling):
                    self._cloud(before, lo, hi)
                    return prev_h
        # Obstructed even above the ceiling: a tall building, or a cloud that came after the reference. A frame
        # higher up tells them apart (stars there: a real obstruction).
        if any(prof.bins[i].edge is None and prof.bins[i].lb >= ceiling - 1e-6 for i in idx) and self.ref is not None:
            if await self._is_cloud(az, ceiling):
                self._cloud(before, lo, hi)
                return prev_h
        hs = [b.alt(floor, ceiling) for b in (prof.bins[i] for i in idx)]
        hs = [h for h in hs if h is not None]
        return float(np.median(hs)) if hs else prev_h

    def _fov_alt(self, az: float, alt: float) -> float:
        sc = self.scan
        assert sc is not None
        if self.pa is None:
            return min(sc["optics"]["fov"])
        jd = hg.julian_day(self._clock())
        fr = self._frame(alt, az, jd, int(sc["optics"]["w"]), int(sc["optics"]["h"]))
        return hg.alt_span(fr, jd, sc["lat"], sc["lon"])

    async def _reference(self, az: float, ceiling: float) -> bool:
        """A frame at the ceiling: the sky's star density (and, the first time, the plate solve and the exposure)."""
        for attempt in range(4):
            solve = self.pa is None
            det, fr = await self._shoot(ceiling, az, solve=solve, reference=True, analyse=False)
            if self.pa is None:
                self.solves_failed += 1
                if self.solves_failed >= 2:
                    raise RuntimeError("NINA could not plate-solve the reference frames (cloud? focus?), so the "
                                       "frames' orientation is unknown: set the camera angle and try again.")
                return False
            n = len(det.xy)
            if self.auto_exposure and self.ref is None and n < REF_TARGET_STARS and self.exposure < MAX_EXPOSURE_S \
                    and n >= 5 and attempt < 3:
                self.exposure = min(MAX_EXPOSURE_S, self.exposure * min(4.0, REF_TARGET_STARS / max(n, 1)))
                self._note(f"Exposure raised to {self.exposure:.1f} s ({n} stars in the reference).")
                continue
            dens = hg.density(det, fr)
            if n < REF_MIN_STARS or (self.ref_best and dens < REF_KEEP * self.ref_best):
                if not self.ref_cloudy:
                    self._note(f"Only {n} stars at {ceiling:g}° towards {az % 360:.0f}°: cloud? Skipping until the sky clears.")
                self.ref_cloudy = True
                self.ref_az = az
                return False
            if self.ref_cloudy:
                self._note(f"Stars again towards {az % 360:.0f}°: scanning.")
            self.ref_cloudy = False
            self.ref = (dens, ceiling)
            self.ref_best = max(self.ref_best or 0.0, dens)
            self.ref_az = az
            self._analyse_last(det, fr)
            return True
        return self.ref is not None

    def _frame(self, alt: float, az: float, jd: float, w: int, h: int) -> hg.Frame:
        sc = self.scan
        assert sc is not None
        scale = sc["optics"]["scale"] * sc["optics"]["w"] / w
        return hg.frame_at(alt, az % 360.0, jd, sc["lat"], sc["lon"], (self.pa or 0.0), scale, w, h, self.flipped)

    async def _is_cloud(self, az: float, ceiling: float) -> bool:
        """A frame 20° above the ceiling: no stars there either means cloud (then skipped until the sky clears)."""
        assert self.ref is not None
        high = min(ceiling + 20.0, 80.0)
        det, fr = await self._shoot(high, az, reference=True, analyse=False)
        expected = float(hg.expected_density(self.ref[0], self.ref[1], high)) * fr.fov[0] * fr.fov[1]
        if len(det.xy) >= max(REF_MIN_STARS, hg.SKY_RATIO * expected):
            return False
        if not self.ref_cloudy:
            self._note(f"No stars at {high:g}° towards {az % 360:.0f}° either: cloud. Skipping until the sky clears.")
        self.ref_cloudy = True
        return True

    def _cloud(self, before: list, lo: float, hi: float) -> None:
        """This column is in a cloud: what its frames said is forgotten, its own bins are marked cloud."""
        assert self.prof is not None
        self.prof.bins = before
        for i in self.prof.indices_between(lo, hi):
            b = self.prof.bins[i]
            if not b.resolved(self.prof.tol):
                self.prof.bins[i] = hg.Bin(lb=-5.0, ub=90.0, status="cloud")

    def _analyse_last(self, det: hg.Detection, fr: hg.Frame) -> None:
        """Analyse the last frame now that it is known to be a clear reference."""
        assert self.scan is not None and self.prof is not None and self.ref is not None
        entry = self.scan["frames"][-1]
        entry["bins"] = hg.analyse(self.prof, fr, det, self._last_jd, self.scan["lat"], self.scan["lon"],
                                   self.ref[0], self.ref[1], float(self.scan["params"].get("ratio") or hg.SKY_RATIO))
        self._publish_profile()

    async def _shoot(self, alt: float, az: float, solve: bool = False, reference: bool = False, analyse: bool = True):
        """Slew, expose, analyse, tile. Returns (detection, frame)."""
        nina = self.obs.nina
        assert nina is not None and self.scan is not None and self.state is not None and self.prof is not None
        sc, prof = self.scan, self.prof
        lat, lon = sc["lat"], sc["lon"]
        az = az % 360.0
        self._safe(alt, az)
        cmd_alt, cmd_az = alt - self.offset[0], (az - self.offset[1]) % 360.0
        if cmd_alt < sc["params"]["floor"]:
            cmd_alt = alt
        self._safe(cmd_alt, cmd_az)
        self.state["pointing"] = {"alt": round(alt, 2), "az": round(az, 2), "footprint": None}
        self.state["message"] = f"Frame {self.n + 1}: altitude {alt:.1f}°, azimuth {az:.1f}°{' (reference)' if reference else ''}"
        ra, dec = hg.altaz_to_radec(cmd_alt, cmd_az, hg.julian_day(self._clock()), lat, lon)
        self.slews.append((round(cmd_alt, 3), round(cmd_az, 3)))
        await nina.slew(float(ra), float(dec))
        mount = await nina.mount_info()
        pier = str(mount.get("SideOfPier") or "")
        t0 = self._clock()
        png, solved = await self._capture(solve)
        jd = hg.julian_day(t0 + self.exposure / 2)
        img = await asyncio.to_thread(_decode, png)
        ih, iw = img.shape[:2]
        if solved and solved.get("Success") is not False and solved.get("Coordinates"):
            self._apply_solve(solved, alt, az, jd, iw, pier)
        elif solve:
            self._note("The reference frame could not be plate solved.")
        if self.pa is not None and self.pier_ref is None and pier:
            self.pier_ref = pier   # a camera angle you gave: for the side the mount is on now
        if self.pa is not None and self.pier_ref and pier and pier != self.pier_ref and "unknown" not in pier.lower():
            pa = (self.pa + 180.0) % 360.0
        else:
            pa = self.pa or 0.0
        scale = sc["optics"]["scale"] * sc["optics"]["w"] / iw
        fr = hg.frame_at(alt, az, jd, lat, lon, pa, scale, iw, ih, self.flipped)
        det = await asyncio.to_thread(hg.detect_stars, img)
        n = self.n
        self.n += 1
        entry: dict[str, Any] = {"n": n, "alt": round(alt, 3), "az": round(az, 3), "stars": len(det.xy),
                                 "reference": reference, "pier": pier or None, "exposure": round(self.exposure, 2),
                                 "time": t0, "footprint": hg.footprint(fr, jd, lat, lon)}
        self._last_jd = jd
        if analyse and self.pa is not None and self.ref is not None:
            entry["bins"] = hg.analyse(prof, fr, det, jd, lat, lon, self.ref[0], self.ref[1],
                                       float(sc["params"].get("ratio") or hg.SKY_RATIO))
        tile = await asyncio.to_thread(self._tile, img, fr, jd, n)
        entry.update(tile)
        self.state["pointing"] = {"alt": round(alt, 2), "az": round(az, 2), "footprint": entry["footprint"]}
        sc["frames"].append(entry)
        self.state["framesDone"] = len(sc["frames"])
        self._publish_profile()
        return det, fr

    async def _capture(self, solve: bool) -> tuple[bytes, dict | None]:
        """NINA's snapshot, tried again when it fails (NINA answers "Unknown error" now and then, or drops off for a
        moment); a plate solve that fails falls back to the frame alone, at once."""
        nina = self.obs.nina
        assert nina is not None
        retries = 0
        while True:
            try:
                return await nina.capture(self.exposure, self.gain, solve=solve, scale=self.dl_scale)
            except (NinaError, NinaUnavailable) as exc:
                if solve and isinstance(exc, NinaError):
                    solve = False
                    continue
                if retries >= CAPTURE_RETRIES:
                    raise
                retries += 1
                self._note(f"The capture failed ({exc}): trying again in {CAPTURE_RETRY_S:g} s "
                           f"({retries}/{CAPTURE_RETRIES}).")
                await self._sleep(CAPTURE_RETRY_S)
                self._check()

    def _apply_solve(self, solved: dict, alt: float, az: float, jd: float, iw: int, pier: str) -> None:
        sc = self.scan
        assert sc is not None and self.state is not None
        c = solved["Coordinates"]
        ra, dec = eq._num(c.get("RADegrees")), eq._num(c.get("DECDegrees") if c.get("DECDegrees") is not None else c.get("Dec"))
        pa = eq._num(solved.get("PositionAngle"))
        if pa is None or ra is None or dec is None:
            return
        self.pa = pa % 360.0
        self.flipped = bool(solved.get("Flipped"))
        self.pier_ref = pier or None
        ps = eq._num(solved.get("PixelScale"))  # ″ per pixel of the captured (binned) image
        cam = self.obs.equipment.get("camera") or {}
        binx = eq._num(cam.get("BinX")) or 1
        if ps:
            new = ps / 3600.0 / binx
            if 0.5 < new / sc["optics"]["scale"] < 2.0:
                sc["optics"]["scale"] = new
                sc["optics"]["fov"] = [round(sc["optics"]["w"] * new, 3), round(sc["optics"]["h"] * new, 3)]
        s_alt, s_az = hg.radec_to_altaz(ra, dec, jd, sc["lat"], sc["lon"])
        d_alt, d_az = float(s_alt) - alt, float(hg.wrap180(float(s_az) - az))
        if abs(d_alt) < 5 and abs(d_az) < 10:
            self.offset = (self.offset[0] + d_alt, self.offset[1] + d_az)
        sc["orientation"] = {"pa": round(self.pa, 2), "flipped": self.flipped, "pier": self.pier_ref,
                             "pointingError": [round(d_alt, 3), round(d_az, 3)], "source": "plate solve"}
        self._note(f"Plate solved: camera angle {self.pa:.1f}°, pointing off by {d_alt * 60:+.1f}′ in altitude and "
                   f"{d_az * 60:+.1f}′ in azimuth (corrected from now on).")

    def _tile(self, img: np.ndarray, fr: hg.Frame, jd: float, n: int) -> dict:
        from PIL import Image

        from ..preview import auto_stretch

        sc = self.scan
        assert sc is not None
        disp = img
        if img.dtype != np.uint8:
            disp = (auto_stretch(img) * 255).astype(np.uint8)
        elif float(np.median(img)) < 8:
            disp = (auto_stretch(img.astype(np.float32)) * 255).astype(np.uint8)
        if disp.ndim == 3:
            disp = disp.mean(axis=2).astype(np.uint8)
        arr, az0, top = hg.reproject(disp, fr, jd, sc["lat"], sc["lon"], sc["ppd"])
        Image.fromarray(arr, "LA").save(self._dir / f"tile-{n}.png", optimize=True)
        thumb = Image.fromarray(disp)
        thumb.thumbnail((900, 900))
        thumb.save(self._dir / f"frame-{n}.jpg", "JPEG", quality=85)
        return {"tile": {"az0": round(az0, 4), "top": round(top, 4), "w": int(arr.shape[1]), "h": int(arr.shape[0])},
                "image": {"w": int(thumb.width), "h": int(thumb.height)}}


def _decode(png: bytes) -> np.ndarray:
    from PIL import Image

    im = Image.open(io.BytesIO(png))
    if im.mode in ("I;16", "I;16B", "I"):
        return np.asarray(im, dtype=np.float32)
    return np.asarray(im.convert("L"))


SCAN_ID = re.compile(r"[0-9a-f]{12}")
SCAN_FILE = re.compile(r"(tile-\d+\.png|frame-\d+\.jpg)")


def delete_files(root: Path, scan_id: str) -> None:
    """A scan's tiles and frames, in var/horizon-scans/<id>/ only (the id and the file names are checked)."""
    if not SCAN_ID.fullmatch(scan_id):
        return
    scan_dir = root / scan_id
    if not scan_dir.is_dir():
        return
    for scan_file in scan_dir.iterdir():
        if SCAN_FILE.fullmatch(scan_file.name) and scan_file.is_file():
            scan_file.unlink(missing_ok=True)
    try:
        scan_dir.rmdir()
    except OSError:
        pass


def public(sc: dict) -> dict:
    """A scan's record for the page: without its frames (sent as tiles) and its resume snapshot."""
    return {k: v for k, v in sc.items() if k not in PRIVATE} | {"resumable": resumable(sc)}


def resumable(sc: dict) -> bool:
    return sc.get("status") in RESUMABLE and snapshot_of(sc) is not None


def snapshot_of(sc: dict) -> dict | None:
    """Where a scan resumes: its saved snapshot, or for a scan saved before there were any, one rebuilt from its
    profile (the bins' brackets and edges, to the hundredth of a degree) and its last frame (the column redone)."""
    if (sc.get("resume") or {}).get("bins"):
        return sc["resume"]
    prof, frames, p = sc.get("profile") or [], sc.get("frames") or [], sc.get("params") or {}
    if not prof or not frames or not sc.get("res"):
        return None
    tol = max(0.1, float(sc["res"]))
    bins = []
    for b in prof:
        st = b.get("status")
        if st in ("cloud", "moon", "nogo"):
            bins.append({"lb": -5.0, "ub": 90.0, "status": st})
        elif st in (None, "pending"):
            bins.append({"lb": float(b["lb"]), "ub": float(b["ub"])})
        else:
            edge = b["alt"] if st == "measured" and b.get("alt") is not None and b["ub"] - b["lb"] <= tol + 0.02 else None
            bins.append({"lb": float(b["lb"]), "ub": float(b["ub"]), "edge": edge, "edge_q": 0.5 if edge is not None else 0.0,
                         "low": bool(b.get("low")), "seen": True})
    az_from = float(p.get("azFrom") or 0.0) % 360.0
    last = frames[-1]
    off = (float(last["az"]) - az_from) % 360.0
    near = [b["alt"] for b in prof if b.get("alt") is not None and abs(hg.wrap180(float(b["az"]) - float(last["az"]))) <= 2]
    fov = min((sc.get("optics") or {}).get("fov") or [1.0])
    return {"bins": bins, "az": az_from + off, "doneAz": max(0.0, off - fov / 2),
            "prevH": float(np.median(near)) if near else None, "offset": [0.0, 0.0],
            "exposure": float(last.get("exposure") or 3.0)}


def scan_summary(sc: dict) -> dict:
    p = sc.get("params") or {}
    return {k: sc.get(k) for k in ("id", "siteId", "siteName", "started", "finished", "status", "partial")} | {
        "frames": len(sc.get("frames") or []), "params": {k: v for k, v in p.items() if k != "line"},
        "mode": "refine" if refining(p) else "map", "resumable": resumable(sc)}

