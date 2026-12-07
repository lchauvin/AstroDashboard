"""Horizon scan endpoints (Settings › Sites): start, follow, correct and keep a scan of a site's obstructions."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from . import planning
from .observatory import horizon_scan as hs
from .observatory.horizon_scan import HorizonScanRefused
from .observatory.nina import NinaError, NinaUnavailable

LUMINANCE = re.compile(r"^(l|lum|luminance|clear|c|uv/?ir|l-?pro)\b", re.I)


class LinePoint(BaseModel):
    az: float = Field(ge=0, le=720)
    alt: float = Field(ge=-10, le=90)


class ScanParams(BaseModel):
    # map: find the horizon from scratch; refine: check (and correct) `line`, the site's current profile.
    mode: Literal["map", "refine"] = "map"
    line: list[LinePoint] = Field(default_factory=list, max_length=3000)
    azFrom: float = Field(default=0.0, ge=0, le=360)  # noqa: N815 — JSON names
    azTo: float = Field(default=360.0, ge=0, le=720)  # noqa: N815
    overlap: float = Field(default=0.2, ge=0.1, le=0.5)
    sparseStep: float | None = Field(default=None, ge=0.5, le=45)  # noqa: N815 — fixed azimuth step, gaps interpolated
    floor: float = Field(default=10.0, ge=0, le=45)
    ceiling: float = Field(default=40.0, ge=10, le=80)
    filterId: int | None = Field(default=None, ge=0, le=50)  # noqa: N815
    exposure: float | None = Field(default=None, ge=0.1, le=60)  # None: automatic (from 3 s)
    gain: int | None = Field(default=None, ge=0, le=10000)
    ratio: float = Field(default=0.3, ge=0.1, le=0.8)
    cameraAngle: float | None = Field(default=None, ge=0, lt=360)  # noqa: N815 — when NINA can't plate solve
    # Added to the site's saved no-go zones (never replacing them): the page's unsaved ones protect the mount too.
    noGo: list[dict[str, float]] = Field(default_factory=list, max_length=20)  # noqa: N815


class ScanBody(BaseModel):
    siteId: str = Field(min_length=1, max_length=40)  # noqa: N815
    params: ScanParams = ScanParams()


class EditsBody(BaseModel):
    edits: list[dict[str, Any]] = Field(default_factory=list, max_length=2000)


def _clean_edits(edits: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Manual corrections, replayed by the page over the detected profile, in order:
    raise {az0, az1, alt} (an obstruction up to alt), lower {az0, az1, alt} (sky down to alt), set {points}."""
    out = []
    for e in edits:
        kind = e.get("type")
        if kind in ("raise", "lower"):
            out.append({"type": kind, "az0": round(float(e["az0"]), 3), "az1": round(float(e["az1"]), 3),
                        "alt": round(min(90.0, max(-10.0, float(e["alt"]))), 3)})
        elif kind == "set":
            pts = [{"az": round(float(p["az"]), 3), "alt": round(min(90.0, max(-10.0, float(p["alt"]))), 3)}
                   for p in (e.get("points") or [])[:200]]
            if len(pts) >= 2:
                out.append({"type": "set", "points": pts})
        else:
            raise ValueError(f"unknown edit {kind!r}")
    return out


def register(app: FastAPI, state) -> None:
    cache = state.cache
    obs = state.observatory
    root = state.cfg.db_path.parent / "horizon-scans"
    job = obs.horizon_scan
    job.root = lambda: root
    # A scan the engine was stopped in the middle of: interrupted (it can be resumed from its last save).
    for sc in cache.horizon_scans():
        if sc.get("status") == "running":
            sc["status"] = "interrupted"
            cache.save_horizon_scan(sc["id"], sc["siteId"], sc)

    def _site(site_id: str) -> dict:
        site = next((s for s in cache.sites() if s["id"] == site_id), None)
        if site is None:
            raise HTTPException(404, detail="No such site")
        return site

    def _rig() -> dict | None:
        lib = getattr(state, "library", None)
        try:
            return planning.detect_rig(lib.ok_lights) if lib else None
        except Exception:  # noqa: BLE001 — the rig is only a fallback for the field of view
            return None

    def _scan(scan_id: str) -> dict:
        if job.scan and job.scan["id"] == scan_id:
            return job.scan
        sc = cache.horizon_scan(scan_id)
        if sc is None:
            raise HTTPException(404, detail="No such scan")
        return sc

    def _readiness() -> dict[str, Any]:
        eqp = obs.equipment if obs.nina_status.get("connected") else {}
        mount, camera, fw = eqp.get("mount") or {}, eqp.get("camera") or {}, eqp.get("filterwheel") or {}
        filters = [{"id": int(f["Id"]), "name": str(f.get("Name") or f["Id"])} for f in fw.get("AvailableFilters") or []
                   if isinstance(f, dict) and f.get("Id") is not None] if fw.get("Connected") else []
        lum = next((f["id"] for f in filters if LUMINANCE.match(f["name"].strip())), None)
        problems = []
        if not obs.nina_status.get("connected"):
            problems.append("NINA is not reachable")
        else:
            if not mount.get("Connected"):
                problems.append("the mount is not connected in NINA")
            elif mount.get("AtPark"):
                problems.append("the mount is parked")
            if not camera.get("Connected"):
                problems.append("the camera is not connected in NINA")
            if obs.sequence.get("status") == "running":
                problems.append("NINA's sequence is running")
        return {"ready": not problems, "problems": problems, "filters": filters, "defaultFilter": lum,
                "selectedFilter": (fw.get("SelectedFilter") or {}).get("Id") if fw.get("Connected") else None,
                "gain": camera.get("Gain"), "simulated": obs.simulated,
                "mountSite": {"lat": mount.get("SiteLatitude"), "lon": mount.get("SiteLongitude")} if mount else None}

    @app.get("/api/live/horizon-scan")
    def horizon_scan_status(siteId: str | None = None) -> dict[str, Any]:  # noqa: N803
        scans = cache.horizon_scans(siteId) if siteId else []
        return {"job": job.as_dict(), "readiness": _readiness(), "scans": [hs.scan_summary(s) for s in scans][:20]}

    @app.post("/api/live/horizon-scan/estimate")
    async def horizon_scan_estimate(body: ScanBody) -> dict[str, Any]:
        _site(body.siteId)
        profile = None
        if obs.nina and obs.nina_status.get("connected"):
            try:
                profile = await obs.nina.profile()
            except (NinaError, NinaUnavailable):
                profile = None
        camera = (obs.equipment.get("camera") or {}) if obs.nina_status.get("connected") else {}
        opt = hs.optics(camera, profile, _rig())
        if not opt:
            return {"optics": None, "estimate": None,
                    "message": "Field of view unknown: NINA's camera and profile (focal length) are needed, or frames "
                               "with FOCALLEN and XPIXSZ in the Library."}
        return {"optics": opt, "estimate": hs.estimate(body.params.model_dump(), opt["fov"])}

    @app.post("/api/live/horizon-scan")
    async def horizon_scan_start(body: ScanBody) -> dict[str, Any]:
        site = _site(body.siteId)
        params = {**body.params.model_dump(), "rig": _rig()}
        if params["azTo"] <= params["azFrom"]:
            params["azTo"] += 360.0   # e.g. 300° → 30°: through north
        try:
            return {"job": job.start(site, params)}
        except HorizonScanRefused as exc:
            raise HTTPException(409, detail=str(exc)) from exc

    @app.post("/api/live/horizon-scan/{scan_id}/resume")
    async def horizon_scan_resume(scan_id: str) -> dict[str, Any]:
        sc = _scan(scan_id)
        try:
            return {"job": job.resume(sc, _site(sc["siteId"]))}
        except HorizonScanRefused as exc:
            raise HTTPException(409, detail=str(exc)) from exc

    @app.post("/api/live/horizon-scan/cancel")
    async def horizon_scan_cancel() -> dict[str, Any]:
        return {"job": job.cancel()}

    @app.get("/api/live/horizon-scan/poll")
    def horizon_scan_poll(scanId: str | None = None, since: int = Query(0, ge=0), rev: int = Query(-1)) -> dict[str, Any]:  # noqa: N803
        if scanId is None or (job.scan and job.scan["id"] == scanId):
            return job.poll(scanId, since, rev)
        sc = _scan(scanId)
        out: dict[str, Any] = {"job": job.as_dict(), "scanId": sc["id"], "rev": sc.get("rev", 0),
                               "frames": [f for f in sc["frames"] if f["n"] >= since][:hs.MAX_TILES_PER_POLL]}
        if sc.get("rev", 0) != rev:
            out["scan"] = hs.public(sc)
        return out

    @app.get("/api/live/horizon-scan/{scan_id}/tile/{n}.png")
    def horizon_scan_tile(scan_id: str, n: int) -> FileResponse:
        return _file(scan_id, f"tile-{n}.png", "image/png")

    @app.get("/api/live/horizon-scan/{scan_id}/frame/{n}.jpg")
    def horizon_scan_frame(scan_id: str, n: int) -> FileResponse:
        return _file(scan_id, f"frame-{n}.jpg", "image/jpeg")

    def _file(scan_id: str, name: str, media: str) -> FileResponse:
        if not re.fullmatch(r"[0-9a-f]{12}", scan_id):
            raise HTTPException(404, detail="No such scan")
        path: Path = root / scan_id / name
        if not path.is_file():
            raise HTTPException(404, detail="No such image")
        # Written once, never changed: cache hard.
        return FileResponse(path, media_type=media, headers={"Cache-Control": "public, max-age=31536000, immutable"})

    @app.put("/api/live/horizon-scan/{scan_id}/edits")
    def horizon_scan_edits(scan_id: str, body: EditsBody) -> dict[str, Any]:
        sc = _scan(scan_id)
        try:
            sc["edits"] = _clean_edits(body.edits)
        except (ValueError, TypeError, KeyError) as exc:
            raise HTTPException(422, detail=str(exc)) from exc
        sc["rev"] = sc.get("rev", 0) + 1
        cache.save_horizon_scan(sc["id"], sc["siteId"], sc)
        return {"edits": sc["edits"], "rev": sc["rev"]}

    @app.delete("/api/live/horizon-scan/{scan_id}")
    def horizon_scan_delete(scan_id: str) -> dict[str, Any]:
        if job.busy and job.scan and job.scan["id"] == scan_id:
            raise HTTPException(409, detail="The scan is running: cancel it first")
        if not cache.delete_horizon_scan(scan_id):
            raise HTTPException(404, detail="No such scan")
        if job.scan and job.scan["id"] == scan_id:
            job.scan = None
        hs.delete_files(root, scan_id)
        return {"deleted": True}
