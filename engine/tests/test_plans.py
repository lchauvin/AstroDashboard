import datetime as dt

import pytest
from fastapi.testclient import TestClient

from astrodash import plans
from astrodash.api import create_app
from astrodash.api_plans import image_type
from astrodash.config import Config

PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 64


def test_normalize_validates_and_keeps_link_fields():
    p = plans.normalize({"name": " M 42 ", "ra": 83.82, "dec": -5.39, "hours": {"H": 10, "O": 0, "L": "4.5"},
                         "links": [{"url": "https://example.com/x", "title": " Ref "}], "startDate": "2026-12-01",
                         "linkedRevision": "hack", "goalsWritten": {"H": 99}})
    assert p["name"] == "M 42" and p["hours"] == {"H": 10.0, "L": 4.5}
    assert p["links"] == [{"url": "https://example.com/x", "title": "Ref"}]
    assert p["linkedRevision"] is None and p["goalsWritten"] == {}  # never from a body
    assert p["minHours"] == 1.0 and p["framing"] is None
    for bad in ({"ra": 400, "dec": 0}, {"ra": 10, "dec": 95}, {"ra": 10, "dec": 0, "hours": {"X": 3}},
                {"ra": 10, "dec": 0, "links": [{"url": "javascript:alert(1)"}]}, {"ra": 10, "dec": 0, "startDate": "2026-13-01"}):
        with pytest.raises(plans.PlanError):
            plans.normalize({"name": "x", **bad})
    with pytest.raises(plans.PlanError):
        plans.normalize({"ra": 1, "dec": 1})


def test_end_date():
    base = {"name": "x", "ra": 10, "dec": 0, "startDate": "2026-12-01"}
    assert plans.normalize(base)["endDate"] is None
    assert plans.normalize({**base, "endDate": "2027-03-01"})["endDate"] == "2027-03-01"
    with pytest.raises(plans.PlanError):
        plans.normalize({**base, "endDate": "2026-11-30"})


def test_exposures_set_hours_per_filter():
    p = plans.normalize({"name": "x", "ra": 10, "dec": 0, "exposures": [
        {"filter": "B", "count": 30, "seconds": 60}, {"filter": "B", "count": 150, "seconds": 300},
        {"filter": "H", "count": "24", "seconds": "600"}]})
    assert p["hours"] == {"B": 13.0, "H": 4.0}
    assert [e["filter"] for e in p["exposures"]] == ["B", "B", "H"] and all(e["id"] for e in p["exposures"])
    # Ids are kept across saves; a body with hours only does not override the lines.
    again = plans.normalize({"hours": {"L": 3}}, p)
    assert again["hours"] == {"B": 13.0, "H": 4.0} and [e["id"] for e in again["exposures"]] == [e["id"] for e in p["exposures"]]
    assert plans.normalize({"exposures": []}, p)["hours"] == {}
    for bad in ({"filter": "X", "count": 1, "seconds": 60}, {"filter": "L", "count": 1.5, "seconds": 60},
                {"filter": "L", "count": 0, "seconds": 60}, {"filter": "L", "count": 10, "seconds": 0},
                {"filter": "L", "count": 100_000, "seconds": 600}):
        with pytest.raises(plans.PlanError):
            plans.normalize({"name": "x", "ra": 10, "dec": 0, "exposures": [bad]})


def test_status():
    base = {"name": "x", "ra": 1, "dec": 1}
    assert plans.status(base) == "draft"
    assert plans.status({**base, "startDate": "2099-01-01"}, "2026-11-22") == "scheduled"
    assert plans.status({**base, "startDate": "2026-11-22"}, "2026-11-22") == "active"
    assert plans.status({**base, "startDate": "2026-11-22", "linkedRevision": "r"}, "2026-11-22") == "shooting"
    assert plans.status({**base, "linkedRevision": "r", "status": "done"}) == "done"


def _rev(rid, cat, name, ra=None, dec=None, last="2026-11-01", stage="acquiring"):
    return {"id": rid, "folder": f"{cat} ({name})", "catalogId": cat, "name": name, "revision": 1, "stage": {"value": stage},
            "pointing": {"ra": ra, "dec": dec} if ra is not None else None, "totals": {"last": last, "nights": 3}}


def test_link_candidates_by_name_position_and_revision_age():
    plan = {"name": "IC 1848", "commonName": "Soul Nebula", "ra": 42.8, "dec": 60.4, "startDate": "2026-10-01", "linkDismissed": []}
    revs = [
        _rev("soul", "IC 1848", "Soul Nebula", 42.9, 60.5),
        _rev("soul-r1", "IC 1848", "Soul Nebula", 42.9, 60.5, last="2024-11-01", stage="finished"),  # old, finished
        _rev("near", "Sh2 199", "Heart", 42.6, 60.0),          # position only (0.4°)
        _rev("far", "M 31", "Andromeda", 10.7, 41.3),
        _rev("mapped", "Something", "Else"),
    ]
    got = plans.link_candidates(plan, revs, {"soul nebula 2": {"object": "IC1848", "revisionId": "mapped"}})
    ids = [c["revisionId"] for c in got]
    assert ids[0] == "soul" and set(got[0]["reasons"]) == {"name", "position"}
    assert "soul-r1" not in ids and "far" not in ids
    assert ids.index("mapped") < ids.index("near")  # name before position only
    assert plans.link_candidates({**plan, "linkDismissed": ["soul"]}, revs)[0]["revisionId"] != "soul"
    # Mosaic panels: NINA objects "IC 1848 Panel 2" map to the plan "IC 1848".
    got = plans.link_candidates(plan, [_rev("mosaic", "Other", "Thing")], {"x": {"object": "IC 1848 Panel 2", "revisionId": "mosaic"}})
    assert [c["revisionId"] for c in got] == ["mosaic"] and got[0]["reasons"] == ["name"]


def test_sync_goals_fills_only_empty_and_follows_its_own():
    plan = {"hours": {"H": 10, "O": 8, "S": 6}, "goalsWritten": {}}
    current = {"O": {"mode": "match", "ref": "pelican"}, "R": {"mode": "none"}}
    goals, written = plans.sync_goals(plan, current)
    assert goals["H"] == {"mode": "hours", "hours": 10} and goals["S"] == {"mode": "hours", "hours": 6}
    assert goals["O"] == {"mode": "match", "ref": "pelican"} and goals["R"] == {"mode": "none"}
    assert written == {"H": 10, "S": 6}

    # Plan edited: its own goals follow; you edit S in the Library → the plan lets go of S.
    goals["S"] = {"mode": "hours", "hours": 20}
    goals2, written2 = plans.sync_goals({"hours": {"H": 12, "O": 8, "S": 7}, "goalsWritten": written}, goals)
    assert goals2["H"]["hours"] == 12 and goals2["S"]["hours"] == 20 and written2 == {"H": 12}

    # A filter dropped from the plan removes the plan's own goal only.
    goals3, written3 = plans.sync_goals({"hours": {}, "goalsWritten": written2}, goals2)
    assert "H" not in goals3 and goals3["S"]["hours"] == 20 and written3 == {}


def test_image_type_from_bytes():
    assert image_type(PNG) == "png"
    assert image_type(b"\xff\xd8\xff\xe0rest") == "jpg"
    assert image_type(b"GIF89a....") == "gif"
    assert image_type(b"RIFF\0\0\0\0WEBPVP8 ") == "webp"
    assert image_type(b"<svg onload=alert(1)>") is None


def test_plans_api_end_to_end(data_root, tmp_path):
    cfg = Config(data_root=data_root, db_path=tmp_path / "var" / "astrodash.db")
    app = create_app(cfg, scan_on_start=False)
    with TestClient(app) as client:
        client.app.state.engine.rescan()
        lib = client.app.state.engine.library
        soul = next(r for r in lib.revisions.values() if r["catalogId"] == "IC 1848")

        r = client.post("/api/plans", json={"name": "IC 1848", "commonName": "Soul Nebula", "ra": 42.8, "dec": 60.4,
                                            "hours": {"H": 10, "O": 8}, "startDate": dt.date.today().isoformat()})
        assert r.status_code == 200, r.text
        plan = r.json()["plan"]
        pid = plan["id"]
        assert plan["derivedStatus"] == "active"
        assert plan["candidates"][0]["revisionId"] == soul["id"]
        assert client.post("/api/plans", json={"name": "bad", "ra": 999, "dec": 0}).status_code == 422

        # Alerts: start and found are raised once.
        a = client.get("/api/plans/alerts").json()
        assert {x["kind"] for x in a["alerts"]} == {"start", "found"} and a["unread"] == 2
        assert len(client.get("/api/plans/alerts").json()["alerts"]) == 2
        assert client.post("/api/plans/alerts", json={"planId": pid, "kind": "closing", "key": "2027-03-01", "title": "t", "message": "m"}).json()["raised"]
        assert not client.post("/api/plans/alerts", json={"planId": pid, "kind": "closing", "key": "2027-03-01", "title": "t", "message": "m"}).json()["raised"]
        ids = [x["id"] for x in client.get("/api/plans/alerts").json()["alerts"]]
        client.put("/api/plans/alerts/read", json={"ids": ids})
        assert client.get("/api/plans/alerts").json()["unread"] == 0

        # A goal set by hand stays; linking fills the empty one.
        client.put(f"/api/goals/{soul['id']}", json={"goals": {"O": {"mode": "hours", "hours": 3}}})
        plan = client.post(f"/api/plans/{pid}/link", json={"revisionId": soul["id"]}).json()["plan"]
        assert plan["derivedStatus"] == "shooting" and plan["linked"]["revisionId"] == soul["id"]
        goals = client.get("/api/goals").json()["goals"][soul["id"]]
        assert goals == {"O": {"mode": "hours", "hours": 3}, "H": {"mode": "hours", "hours": 10}}

        # Editing the plan's hours updates the goal it wrote.
        client.put(f"/api/plans/{pid}", json={"hours": {"H": 14, "O": 8}})
        assert client.get("/api/goals").json()["goals"][soul["id"]]["H"]["hours"] == 14

        # Images: checked by content, served back, removed.
        assert client.post(f"/api/plans/{pid}/images", content=b"<svg/>").status_code == 415
        plan = client.post(f"/api/plans/{pid}/images?caption=ref", content=PNG).json()["plan"]
        img = plan["images"][0]
        assert img["caption"] == "ref"
        assert client.get(f"/api/plans/{pid}/images/{img['file']}").content == PNG
        assert client.get(f"/api/plans/{pid}/images/..%2F..%2Fastrodash.db").status_code == 404
        assert (tmp_path / "var" / "plans" / pid / img["file"]).is_file()

        # Unlink removes the plan's own goals; delete removes the images.
        client.post(f"/api/plans/{pid}/unlink")
        assert client.get("/api/goals").json()["goals"][soul["id"]] == {"O": {"mode": "hours", "hours": 3}}
        assert client.delete(f"/api/plans/{pid}").json()["ok"]
        assert not (tmp_path / "var" / "plans" / pid).exists()
        assert client.get(f"/api/plans/{pid}").status_code == 404


def test_target_images_api(data_root, tmp_path):
    cfg = Config(data_root=data_root, db_path=tmp_path / "var" / "astrodash.db")
    app = create_app(cfg, scan_on_start=False)
    with TestClient(app) as client:
        client.app.state.engine.rescan()
        rev = next(iter(client.app.state.engine.library.revisions.values()))["id"]
        base = f"/api/revisions/{rev}/images"
        assert client.get(base).json() == {"images": []}
        assert client.post("/api/revisions/nope/images", content=PNG).status_code == 404
        assert client.post(base, content=b"<svg/>").status_code == 415
        img = client.post(f"{base}?caption=+ref+", content=PNG).json()["images"][0]
        assert img["caption"] == "ref"
        assert client.get(f"{base}/{img['file']}").content == PNG
        assert client.get(f"{base}/..%2F..%2Fastrodash.db").status_code == 404
        assert client.put(f"{base}/{img['id']}", json={"caption": "Ha"}).json()["images"][0]["caption"] == "Ha"
        files = list((tmp_path / "var" / "targets").rglob("*.png"))
        assert len(files) == 1
        assert client.delete(f"{base}/{img['id']}").json() == {"images": []}
        assert not files[0].exists()
        assert client.delete(f"{base}/{img['id']}").status_code == 404
