"""Diagnostics › Time: each night's time budget (timebudget.py computes, this serves).

A night is every light whose header puts it on that night (noon to noon), whatever target it
belongs to, set-aside ones included: the time was spent either way. Where a night was analysed,
Diagnostics' verdicts (with your keep/reject decisions) say which exposure was rejected and which
lights saw clouds. Headers only: nothing is read from the frames, so every night in the Library
has a budget, analysed or not. Budgets are cached until the Library or a night's analysis changes.
"""

from __future__ import annotations

import statistics
import threading
from datetime import date
from typing import Any, Callable

from fastapi import FastAPI, HTTPException

from . import timebudget
from .diagnostics import overrides
from .diagnostics.detectors import analyse
from .library import slugify


def _num(v: Any) -> float | None:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


class TimeBudgetService:
    def __init__(self, cfg, cache, library: Callable[[], Any]):
        self.cfg = cfg
        self.cache = cache
        self._library = library
        self._lock = threading.Lock()
        self._diag: dict[tuple[str, str], tuple[tuple, tuple[set[str], set[str]]]] = {}
        self._nights: dict[str, tuple[tuple, dict[str, Any]]] = {}

    def _stamps(self) -> dict[tuple[str, str], tuple]:
        return {(r["revisionId"], r["session"]): (r["finished"], repr(r["summary"])) for r in self.cache.diagnostic_summaries()}

    def _verdicts(self, lib, rev_id: str, session: str, stamp: tuple) -> tuple[set[str], set[str]]:
        """(rejected, cloudy) light paths of an analysed night, your decisions applied."""
        key = (rev_id, session)
        with self._lock:
            got = self._diag.get(key)
        if got and got[0] == stamp:
            return got[1]
        stored = self.cache.diagnostic(rev_id, session)
        sets: tuple[set[str], set[str]] = (set(), set())
        if stored:
            result = overrides.apply(stored["result"])
            rejected = {fr["path"] for g in result.get("lights", []) for fr in g.get("frames", []) if fr.get("rejected")}
            sess = lib.session(rev_id, session)
            site = tuple(sess["site"]) if sess and sess.get("site") else None
            flags = analyse(result, lib.light_headers, site)["flags"]
            sets = (rejected, {p for p, codes in flags.items() if "clouds" in codes})
        with self._lock:
            self._diag[key] = (stamp, sets)
        return sets

    def _site(self, frames) -> tuple[float, float] | None:
        lats = [v for f in frames if (v := _num(f.header.get("SITELAT"))) is not None]
        lons = [v for f in frames if (v := _num(f.header.get("SITELONG"))) is not None]
        if lats and lons:
            return statistics.median(lats), statistics.median(lons)
        sites = self.cache.sites()
        default = next((s for s in sites if s.get("default")), sites[0] if sites else None)
        return (float(default["lat"]), float(default["lon"])) if default else None

    def _night(self, lib, day: str, stamps: dict[tuple[str, str], tuple]) -> dict[str, Any] | None:
        frames = lib.night_lights.get(day)
        if not frames:
            return None
        involved = sorted({(slugify(f.target_folder), f.session_folder) for f in frames if f.target_folder and f.session_folder})
        stamp = (id(lib), tuple(stamps.get(k) for k in involved))
        with self._lock:
            got = self._nights.get(day)
        if got and got[0] == stamp:
            return got[1]
        lights = []
        for f in frames:
            if f.time_utc is None or not f.exposure:
                continue
            rev_id = slugify(f.target_folder) if f.target_folder else None
            rejected, cloudy = (self._verdicts(lib, rev_id, f.session_folder, stamps[(rev_id, f.session_folder)])
                                if (rev_id, f.session_folder) in stamps else (set(), set()))
            rel = self.cfg.rel_path(f.path)
            panel = f.location.panel if f.location else None
            lights.append(timebudget.Light(
                path=rel, start=f.time_utc, exposure=float(f.exposure), filter=f.filter,
                target=(f.target_folder or "?") + (f" · Panel {panel}" if panel else ""),
                revision=rev_id, session=f.session_folder, focpos=f.focpos,
                pier=str(f.header.get("PIERSIDE")).strip().lower() if f.header.get("PIERSIDE") else None,
                rejected=f.status != "ok" or rel in rejected, cloudy=rel in cloudy,
            ))
        result = timebudget.budget(date.fromisoformat(day), lights, self._site(frames))
        with self._lock:
            self._nights[day] = (stamp, result)
        return result

    def night(self, day: str) -> dict[str, Any] | None:
        lib = self._library()
        return self._night(lib, day, self._stamps()) if lib else None

    def nights(self) -> list[dict[str, Any]]:
        lib = self._library()
        if lib is None:
            return []
        stamps = self._stamps()
        out = [timebudget.summary(b) for day in sorted(lib.night_lights, reverse=True) if (b := self._night(lib, day, stamps))]
        return [r for r in out if r["frames"]]


def register(app: FastAPI, state) -> None:
    svc: TimeBudgetService = state.timebudget

    @app.get("/api/timebudget/nights")
    def timebudget_nights() -> dict[str, Any]:
        state.require_library()
        return {"nights": svc.nights(), "labels": timebudget.LABELS, "kinds": timebudget.KINDS}

    @app.get("/api/timebudget/nights/{day}")
    def timebudget_night(day: str) -> dict[str, Any]:
        state.require_library()
        try:
            date.fromisoformat(day)
        except ValueError as exc:
            raise HTTPException(400, detail="The night is a date, YYYY-MM-DD") from exc
        out = svc.night(day)
        if out is None:
            raise HTTPException(404, detail="No lights on that night")
        return out
