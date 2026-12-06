"""Horizon scan records: manual edits validated, site scan limits, deletion limited to a scan's own files."""

from __future__ import annotations

import pytest

from astrodash import planning
from astrodash.api_horizon import _clean_edits
from astrodash.cache import HeaderCache
from astrodash.observatory import horizon_scan as hs


def test_edits_are_validated_and_clamped():
    out = _clean_edits([
        {"type": "raise", "az0": 10, "az1": 12.34567, "alt": 120},
        {"type": "lower", "az0": "40", "az1": 41, "alt": -30},
        {"type": "set", "points": [{"az": 1, "alt": 2}, {"az": 3, "alt": 4}]},
        {"type": "set", "points": [{"az": 1, "alt": 2}]},   # one point: dropped
    ])
    assert out[0] == {"type": "raise", "az0": 10.0, "az1": 12.346, "alt": 90.0}
    assert out[1]["alt"] == -10.0 and out[1]["az0"] == 40.0
    assert len(out) == 3
    with pytest.raises(ValueError):
        _clean_edits([{"type": "explode"}])


def test_site_scan_limits():
    base = {"name": "Home", "lat": 45.5, "lon": -73.5}
    assert planning.normalize_site(base)["scanLimits"] is None
    rec = planning.normalize_site({**base, "scanLimits": {"floor": 12, "noGo": [{"azFrom": 170, "azTo": 190}]}})
    assert rec["scanLimits"] == {"floor": 12.0, "noGo": [{"azFrom": 170.0, "azTo": 190.0}]}
    with pytest.raises(ValueError):
        planning.normalize_site({**base, "scanLimits": {"floor": 60}})
    with pytest.raises(ValueError):
        planning.normalize_site({**base, "scanLimits": {"noGo": [{"azFrom": -5, "azTo": 10}]}})


def test_scan_records_and_files(tmp_path):
    cache = HeaderCache(tmp_path / "db.sqlite")
    cache.save_horizon_scan("a1b2c3d4e5f6", "home", {"id": "a1b2c3d4e5f6", "siteId": "home", "status": "done"})
    cache.save_horizon_scan("0123456789ab", "away", {"id": "0123456789ab", "siteId": "away", "status": "done"})
    assert [s["id"] for s in cache.horizon_scans("home")] == ["a1b2c3d4e5f6"]
    assert cache.horizon_scan("0123456789ab")["siteId"] == "away"

    root = tmp_path / "horizon-scans"
    d = root / "a1b2c3d4e5f6"
    d.mkdir(parents=True)
    for name in ("tile-0.png", "frame-0.jpg", "notes.txt"):
        (d / name).write_bytes(b"x")
    hs.delete_files(root, "../a1b2c3d4e5f6")      # not an id: nothing happens
    assert (d / "tile-0.png").exists()
    hs.delete_files(root, "a1b2c3d4e5f6")
    assert not (d / "tile-0.png").exists() and not (d / "frame-0.jpg").exists()
    assert (d / "notes.txt").exists()               # not one of ours: kept (and so is the folder)
    assert cache.delete_horizon_scan("a1b2c3d4e5f6") and cache.horizon_scan("a1b2c3d4e5f6") is None


def test_interrupted_scans_are_marked(tmp_path, data_root):
    from fastapi.testclient import TestClient

    from astrodash.api import create_app
    from astrodash.config import Config

    cfg = Config(data_root=data_root, db_path=tmp_path / "var" / "db.sqlite")
    HeaderCache(cfg.db_path).save_horizon_scan("a1b2c3d4e5f6", "home", {"id": "a1b2c3d4e5f6", "siteId": "home",
                                                                        "status": "running", "frames": []})
    app = create_app(cfg, scan_on_start=False)
    with TestClient(app) as client:
        r = client.get("/api/live/horizon-scan", params={"siteId": "home"})
        assert r.status_code == 200
        assert r.json()["scans"][0]["status"] == "interrupted"
        assert r.json()["readiness"]["ready"] is False   # NINA isn't connected in the tests


def test_resume_endpoint_and_private_snapshot(tmp_path, data_root):
    """An interrupted scan with a snapshot says it is resumable; its snapshot isn't sent; resuming needs NINA."""
    from fastapi.testclient import TestClient

    from astrodash.api import create_app
    from astrodash.config import Config

    cfg = Config(data_root=data_root, db_path=tmp_path / "var" / "db.sqlite")
    cache = HeaderCache(cfg.db_path)
    cache.save_site("home", {"id": "home", "name": "Home", "lat": 45.5, "lon": -73.5})
    snap = {"bins": [{"lb": -5.0, "ub": 90.0}], "az": 10.0, "doneAz": 9.0, "prevH": None}
    cache.save_horizon_scan("a1b2c3d4e5f6", "home", {"id": "a1b2c3d4e5f6", "siteId": "home", "status": "running",
                                                     "frames": [], "rev": 1, "resume": snap, "lat": 45.5, "lon": -73.5,
                                                     "params": {"floor": 10.0, "ceiling": 40.0, "noGo": []}})
    app = create_app(cfg, scan_on_start=False)
    with TestClient(app) as client:
        assert client.get("/api/live/horizon-scan", params={"siteId": "home"}).json()["scans"][0]["resumable"] is True
        polled = client.get("/api/live/horizon-scan/poll", params={"scanId": "a1b2c3d4e5f6"}).json()["scan"]
        assert "resume" not in polled and polled["resumable"] is True
        r = client.post("/api/live/horizon-scan/a1b2c3d4e5f6/resume")
        assert r.status_code == 409 and "NINA" in r.json()["detail"]
        assert client.post("/api/live/horizon-scan/ffffffffffff/resume").status_code == 404
