"""Night time budget: the dark window, what each pause is named after, and the advice."""

from __future__ import annotations

from datetime import date, timedelta

import pytest
from fastapi.testclient import TestClient

from astrodash import timebudget as tb
from astrodash.api import create_app
from astrodash.config import Config

SITE = (45.5, -73.5)
NIGHT = date(2026, 11, 28)


def test_dark_window():
    dusk, dawn, kind = tb.dark_window(NIGHT, *SITE)
    assert kind == "astronomical"
    assert 10.5 < (dawn - dusk).total_seconds() / 3600 < 12.5
    # Astronomical dusk at Montreal at the end of November: about 22:50 UTC (17:50 local).
    assert dusk.hour in (22, 23) and dawn.hour in (10, 11)
    summer = tb.dark_window(date(2026, 6, 21), *SITE)
    assert summer[2] == "astronomical" and (summer[1] - summer[0]).total_seconds() < 5 * 3600
    assert tb.dark_window(date(2026, 6, 21), 60.0, 10.0) == (None, None, None)   # never 12° down


def _night():
    """A scripted night: 120 s subs, 2 s download, a 30 s dither after every frame, and one of each event."""
    dusk, dawn, _ = tb.dark_window(NIGHT, *SITE)
    lights: list[tb.Light] = []
    t = dusk + timedelta(minutes=30)              # started 30 min late

    def shoot(n, filt="H", target="IC 1848 (Soul Nebula)", focpos=1000.0, pier="east", gap=32.0, rejected=False, cloudy=False):
        nonlocal t
        for _ in range(n):
            lights.append(tb.Light(path=f"f{len(lights)}", start=t, exposure=120.0, filter=filt, target=target,
                                   focpos=focpos, pier=pier, rejected=rejected, cloudy=cloudy))
            t += timedelta(seconds=120 + gap)

    shoot(20)
    t += timedelta(seconds=180 - 32)                # autofocus: the focuser moved, 3 min
    shoot(20, focpos=1040.0)
    t += timedelta(seconds=10 - 32)                 # filter change with its offset: a short move
    shoot(20, filt="O", focpos=1045.0)
    t += timedelta(seconds=300 - 32)                # meridian flip
    shoot(20, filt="O", focpos=1045.0, pier="west", rejected=False)
    t += timedelta(seconds=1200 - 32)               # 20 min pause, clouds seen on the next frame
    shoot(1, filt="O", focpos=1045.0, pier="west", cloudy=True, rejected=True)
    shoot(19, filt="O", focpos=1045.0, pier="west")
    t += timedelta(seconds=400 - 32)                # next target
    shoot(30, filt="H", target="NGC 281 (Pacman Nebula)", focpos=1050.0, pier="west", gap=2.0)  # no dither there
    return lights, dusk, dawn


def test_budget_names_every_pause_and_adds_up():
    lights, dusk, dawn = _night()
    b = tb.budget(NIGHT, lights, SITE)
    tot = b["totals"]
    assert sum(tot.values()) == pytest.approx((dawn - dusk).total_seconds(), abs=2)
    assert tot["before"] == pytest.approx(30 * 60, abs=1)
    assert b["dithers"]["count"] == 100 - 1 - 4         # the first target's pauses but its four events
    assert b["dithers"]["medianS"] == pytest.approx(30, abs=0.5)
    assert tot["focus"] == pytest.approx(180 - 2, abs=1) and b["autofocus"]["count"] == 1
    assert tot["flip"] == pytest.approx(300 - 2, abs=1)
    assert tot["clouds"] == pytest.approx(1200 - 2, abs=1)
    assert tot["target"] == pytest.approx(400 - 2, abs=1)
    assert tot["filter"] == pytest.approx(10 - 2, abs=1)   # 10 s with a focus offset: a filter change, not an autofocus
    assert tot["rejected"] == pytest.approx(120, abs=1)
    assert b["frameOverhead"]["downloadS"] == pytest.approx(2, abs=0.01)
    assert {t["target"] for t in b["targets"]} == {"IC 1848 (Soul Nebula)", "NGC 281 (Pacman Nebula)"}
    codes = {a["code"] for a in b["advice"]}
    assert {"dither", "autofocus", "late-start", "early-stop", "pauses"} <= codes
    dither = next(a for a in b["advice"] if a["code"] == "dither")
    assert "every 3 frames" in dither["text"]
    # Intervals are in time order and cover the night without overlap.
    starts = [i[1] for i in b["intervals"]]
    assert starts == sorted(starts)
    row = tb.summary(b)
    assert row["dithers"] == b["dithers"]["count"] and row["efficiency"] == b["efficiency"]


def test_filter_change_and_long_moves():
    dusk, _, _ = tb.dark_window(NIGHT, *SITE)
    run = [tb.Light(f"r{i}", dusk + timedelta(seconds=302 * i), 300.0, "H", "T", focpos=100.0, pier="east") for i in range(6)]
    a = tb.Light("a", run[-1].end + timedelta(seconds=2), 300.0, "H", "T", focpos=100.0, pier="east")
    b = tb.Light("b", a.end + timedelta(seconds=40), 300.0, "O", "T", focpos=110.0, pier="east")   # 38 s + focuser: autofocus
    c = tb.Light("c", b.end + timedelta(seconds=12), 300.0, "S", "T", focpos=112.0, pier="east")   # 10 s: filter change
    d = tb.Light("d", c.end + timedelta(seconds=3600), 300.0, "S", "T", focpos=300.0, pier="east")  # an hour, focuser moved: a pause
    out = tb.budget(NIGHT, run + [a, b, c, d], SITE)["totals"]
    assert out["focus"] == pytest.approx(38, abs=1) and out["filter"] == pytest.approx(10, abs=1)
    assert out["pause"] == pytest.approx(3600 - 2, abs=1)


def test_no_lights_and_no_site():
    assert tb.budget(NIGHT, [], SITE)["intervals"] == []
    dusk, _, _ = tb.dark_window(NIGHT, *SITE)
    b = tb.budget(NIGHT, [tb.Light("a", dusk, 60.0, "L", "T")], None)
    assert b["dark"]["seconds"] is None and b["totals"]["exposure"] == 60.0


def test_api(data_root, tmp_path):
    cfg = Config(data_root=data_root, db_path=tmp_path / "var" / "t.db")
    app = create_app(cfg, scan_on_start=False)
    with TestClient(app) as client:
        app.state.engine._run_scan()
        nights = client.get("/api/timebudget/nights").json()
        row = next(n for n in nights["nights"] if n["date"] == "2026-02-01")
        assert row["frames"] == 3 and row["targets"] == ["IC 1848 (Soul Nebula)"]
        one = client.get("/api/timebudget/nights/2026-02-01").json()
        # 300 s subs a minute apart (the fixture's clock): overlaps are clipped, never counted twice.
        assert one["frames"] == 3 and one["totals"]["exposure"] + one["totals"].get("rejected", 0) <= 3 * 300
        assert one["dark"]["kind"] == "astronomical"
        assert client.get("/api/timebudget/nights/1999-01-01").status_code == 404
        assert client.get("/api/timebudget/nights/yesterday").status_code == 400
