"""Planning endpoints: sites, goals, settings, planning context, measured sky and the Hα anchor.

Everything is stored in the dashboard database (var/). Goals live there too
rather than in each revision's target.json, because writing into the data root
is reserved for approved organizer plans (PLAN.md §6.4, Phase 6 exports them).
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import threading
import time
from collections import defaultdict
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from . import astrospheric, planning
from .config import archive_dirs
from .ingest import paths as ingest_paths
from .observatory.llm import EFFORTS, LlmError, split_model
from .observatory.sky import FLAGS as SKY_FLAGS, LIMITS as SKY_LIMITS
from .observatory.runtime import DEFAULTS as OBS_DEFAULTS

log = logging.getLogger(__name__)

NOTIFY_DEFAULTS: dict[str, Any] = {
    "enabled": False,
    "ntfyServer": "https://ntfy.sh",
    # Anyone who knows the topic can read it, so it should be hard to guess.
    "ntfyTopic": "",
    # Also notify for clear but moonlit nights (not only Excellent / Good).
    "moonlit": True,
    # Opened when the notification is tapped, e.g. http://192.168.2.10:3006 (empty: no link).
    "dashboardUrl": "",
    # Planning → Plans: start dates, windows closing, targets found in the Library (also on the dashboard's bell).
    "planReminders": True,
    # Warn this many weeks before an active plan's target sinks below its limit.
    "closingWeeks": 3,
}

# Planning → night schedule (web lib/planning/schedule.ts): how a night is cut into targets.
SCHEDULE_DEFAULTS: dict[str, Any] = {
    # Shortest block on one target, hours (a last block ending at dawn may be shorter, 30 min at least).
    "minBlockHours": 2,
    # One more filter in a night (one more flat set) must bring at least this many hours' worth.
    "flatCost": 1,
    # Each change of target costs this many hours' worth (slew, centring, refocus).
    "switchCost": 0.25,
    # Fill gaps none of your targets or plans can use with new ideas (Telescopius lists first).
    "ideasForGaps": True,
}

DEFAULT_SETTINGS: dict[str, Any] = {
    # Hours implied by a Match goal above this are flagged as unrealistic.
    "goalCapHours": 40,
    # Rig used by the sky model; null fields are filled from the headers in the web app.
    "rig": None,
    # Live: where NINA (Advanced API plugin) and PHD2 (event server) run.
    "observatory": dict(OBS_DEFAULTS["observatory"]),
    # Live → Guiding: the AI advisor (suggests guiding changes; its API key comes from .env, never from here).
    "advisor": dict(OBS_DEFAULTS["advisor"]),
    # Live: stop the NINA sequence while the guide star is lost, resume it once guiding is steady (off by default).
    "skyMonitor": dict(OBS_DEFAULTS["skyMonitor"]),
    # Planning: push tonight's verdict to a phone through ntfy (sent by the web app's /api/notify/tonight).
    "notify": dict(NOTIFY_DEFAULTS),
    # Planning: how the night schedule cuts a night into targets.
    "schedule": dict(SCHEDULE_DEFAULTS),
    # Live · Ingest: the folder NINA's frames land in (the SMB share's local path); empty = <data root>\.Download.
    "ingest": {"downloadDir": ""},
    # Library: more folders holding target folders (finished targets moved to another disk), scanned after the
    # data root. Read-only for the dashboard (never reorganised or ingested into).
    "library": {"archiveDirs": []},
}
# Settings that are no longer used (AstroController's address); dropped on the next save.
RETIRED_SETTINGS = {"liveUrl", "guard"}  # guard: the sequence guard, replaced by the sky monitor

# Astrospheric publishes a new model run every 6 h; an hour keeps the page fresh without spending credits.
FORECAST_TTL_S = 3600
FORECAST_RETRY_S = 600


class GoalBody(BaseModel):
    mode: Literal["hours", "snr", "match", "none"]
    hours: float | None = Field(default=None, ge=0, le=1000)
    # snr: the measured SNR to reach in this filter (Match's yardstick, match.snr_stats; PLAN §6.10).
    snr: float | None = Field(default=None, gt=0, le=10000)
    # match: the target revision whose quality in this filter is the goal (api_match.py measures both).
    ref: str | None = Field(default=None, max_length=200)


class GoalsBody(BaseModel):
    goals: dict[str, GoalBody]


def register(app: FastAPI, state) -> None:
    cfg = state.cfg
    cache = state.cache
    forecast_failures: dict[str, tuple[float, str]] = {}  # cache key → (when, message): no retry on every page load

    # ------------------------------------------------------------------ sites

    def _sites() -> list[dict[str, Any]]:
        sites = cache.sites()
        if not sites and state.library is not None:
            # First use: pre-fill Home from where most nights were shot (PLAN §6.1).
            clusters = planning.cluster_locations(planning.session_locations(state.library))
            if clusters:
                home = clusters[0]
                cache.save_site(planning.new_site_id(), planning.normalize_site({
                    "name": "Home", "lat": home["lat"], "lon": home["lon"], "sqm": 18.0, "minAlt": 20,
                    "isDefault": True, "notes": "Pre-filled from the FITS headers; SQM 18 is a starting value.",
                }))
                sites = cache.sites()
        if sites and not any(s.get("isDefault") for s in sites):
            sites[0]["isDefault"] = True
        return sites

    def _with_usage(sites: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if state.library is None:
            return sites
        usage: dict[str, list[str]] = defaultdict(list)
        for loc in planning.session_locations(state.library):
            s = planning.nearest_site(sites, loc["lat"], loc["lon"])
            if s and loc["date"]:
                usage[s["id"]].append(loc["date"])
        for s in sites:
            dates = sorted(set(usage.get(s["id"], [])))
            s["nights"] = len(dates)
            s["lastNight"] = dates[-1] if dates else None
        return sites

    def _save(site_id: str, body: dict[str, Any]) -> dict[str, Any]:
        try:
            record = planning.normalize_site(body)
        except (ValueError, TypeError, KeyError) as exc:
            raise HTTPException(422, detail=str(exc)) from exc
        if record["isDefault"]:
            for other in cache.sites():
                if other["id"] != site_id and other.get("isDefault"):
                    cache.save_site(other["id"], {**other, "isDefault": False})
        cache.save_site(site_id, record)
        return next(s for s in cache.sites() if s["id"] == site_id)

    @app.get("/api/sites")
    def sites() -> dict[str, Any]:
        return {"sites": _with_usage(_sites())}

    @app.post("/api/sites")
    def create_site(body: dict[str, Any]) -> dict[str, Any]:
        return {"site": _save(planning.new_site_id(), body)}

    @app.put("/api/sites/{site_id}")
    def update_site(site_id: str, body: dict[str, Any]) -> dict[str, Any]:
        if not any(s["id"] == site_id for s in cache.sites()):
            raise HTTPException(404, detail="No such site")
        return {"site": _save(site_id, body)}

    @app.delete("/api/sites/{site_id}")
    def delete_site(site_id: str) -> dict[str, Any]:
        current = cache.sites()
        if not any(s["id"] == site_id for s in current):
            raise HTTPException(404, detail="No such site")
        if len(current) <= 1:
            raise HTTPException(409, detail="At least one site must exist")
        cache.delete_site(site_id)
        return {"ok": True}

    @app.post("/api/sites/import")
    def import_sites(body: dict[str, Any]) -> dict[str, Any]:
        items = body.get("sites")
        if not isinstance(items, list) or not items or len(items) > 200:
            raise HTTPException(422, detail="Expected {\"sites\": [...]} with 1–200 sites")
        try:
            records = [planning.normalize_site(s) for s in items]
        except (ValueError, TypeError, KeyError) as exc:
            raise HTTPException(422, detail=str(exc)) from exc
        existing = cache.sites()
        added, updated = 0, 0
        for rec in records:
            same = planning.nearest_site(existing, rec["lat"], rec["lon"], 0.05)
            if same:
                cache.save_site(same["id"], {**rec, "isDefault": same.get("isDefault", False)})
                updated += 1
            else:
                cache.save_site(planning.new_site_id(), {**rec, "isDefault": False})
                added += 1
        return {"added": added, "updated": updated}

    @app.get("/api/sites/suggest")
    def suggest_sites() -> dict[str, Any]:
        lib = state.require_library()
        known = _sites()
        out = []
        for c in planning.cluster_locations(planning.session_locations(lib)):
            near = planning.nearest_site(known, c["lat"], c["lon"])
            out.append({**c, "knownSite": near["id"] if near else None, "knownSiteName": near["name"] if near else None})
        return {"suggestions": out}

    @app.get("/api/sites/from-session")
    def site_from_session(revisionId: str, session: str) -> dict[str, Any]:  # noqa: N803
        lib = state.require_library()
        sess = lib.session(revisionId, session)
        if sess is None:
            raise HTTPException(404, detail="No such session")
        prefix = None
        for rel, header in lib.light_headers.items():
            if f"/{session}/" in f"/{rel}" and rel.startswith(lib.revisions[revisionId]["folder"] + "/"):
                prefix = header
                break
        if prefix is None:
            raise HTTPException(404, detail="No light header found for that session")
        return {"site": planning.site_from_header(prefix)}

    # ------------------------------------------------------------------ settings

    def _settings() -> dict[str, Any]:
        stored = {k: v for k, v in (cache.get_json("settings") or {}).items() if k not in RETIRED_SETTINGS}
        out = {**DEFAULT_SETTINGS, **stored}
        for key in ("observatory", "advisor", "skyMonitor", "notify", "schedule", "ingest", "library"):  # partial objects keep the defaults for missing fields
            out[key] = {**DEFAULT_SETTINGS[key], **(stored.get(key) or {})}
        return out

    def _check_observatory(o: Any) -> dict[str, Any]:
        if not isinstance(o, dict) or set(o) - set(DEFAULT_SETTINGS["observatory"]):
            raise HTTPException(422, detail="observatory: unknown fields")
        for key in ("ninaHost", "phd2Host"):
            if key in o and not (isinstance(o[key], str) and 0 < len(o[key].strip()) <= 253 and " " not in o[key].strip()):
                raise HTTPException(422, detail=f"observatory.{key} must be a host name or IP address")
        if "ninaPort" in o and not (isinstance(o["ninaPort"], int) and 1 <= o["ninaPort"] <= 65535):
            raise HTTPException(422, detail="observatory.ninaPort must be a port number")
        if "phd2Instance" in o and not (isinstance(o["phd2Instance"], int) and 1 <= o["phd2Instance"] <= 9):
            raise HTTPException(422, detail="observatory.phd2Instance must be 1–9")
        return {k: v.strip() if isinstance(v, str) else v for k, v in o.items()}

    def _check_advisor(a: Any) -> dict[str, Any]:
        if not isinstance(a, dict) or set(a) - set(DEFAULT_SETTINGS["advisor"]):
            raise HTTPException(422, detail="advisor: unknown fields")
        if "enabled" in a and not isinstance(a["enabled"], bool):
            raise HTTPException(422, detail="advisor.enabled must be true or false")
        if "model" in a:
            try:
                split_model(a["model"])
            except (LlmError, AttributeError) as exc:
                raise HTTPException(422, detail=f"advisor.model: {exc}") from exc
        if "ollamaUrl" in a and not (isinstance(a["ollamaUrl"], str) and a["ollamaUrl"].startswith(("http://", "https://"))):
            raise HTTPException(422, detail="advisor.ollamaUrl must be an http(s) URL")
        if "autoApply" in a and not isinstance(a["autoApply"], bool):
            raise HTTPException(422, detail="advisor.autoApply must be true or false")
        if "effort" in a and a["effort"] not in EFFORTS:
            raise HTTPException(422, detail=f"advisor.effort must be one of {', '.join(EFFORTS)}")
        if "intervalMin" in a and not (isinstance(a["intervalMin"], (int, float)) and 2 <= a["intervalMin"] <= 120):
            raise HTTPException(422, detail="advisor.intervalMin must be 2–120 minutes")
        if "targetRms" in a and not (isinstance(a["targetRms"], (int, float)) and 0.2 <= a["targetRms"] <= 5):
            raise HTTPException(422, detail="advisor.targetRms must be 0.2–5 arcsec")
        return a

    def _check_sky(g: Any) -> dict[str, Any]:
        if not isinstance(g, dict) or set(g) - set(DEFAULT_SETTINGS["skyMonitor"]):
            raise HTTPException(422, detail="skyMonitor: unknown fields")
        for key in SKY_FLAGS:
            if key in g and not isinstance(g[key], bool):
                raise HTTPException(422, detail=f"skyMonitor.{key} must be true or false")
        for key, (lo, hi) in SKY_LIMITS.items():
            if key in g and not (isinstance(g[key], (int, float)) and not isinstance(g[key], bool) and lo <= g[key] <= hi):
                raise HTTPException(422, detail=f"skyMonitor.{key} must be {lo}–{hi}")
        return g

    def _check_notify(n: Any) -> dict[str, Any]:
        if not isinstance(n, dict) or set(n) - set(DEFAULT_SETTINGS["notify"]):
            raise HTTPException(422, detail="notify: unknown fields")
        for key in ("enabled", "moonlit", "planReminders"):
            if key in n and not isinstance(n[key], bool):
                raise HTTPException(422, detail=f"notify.{key} must be true or false")
        if "closingWeeks" in n and not (isinstance(n["closingWeeks"], int) and not isinstance(n["closingWeeks"], bool) and 1 <= n["closingWeeks"] <= 12):
            raise HTTPException(422, detail="notify.closingWeeks must be a whole number of weeks, 1 to 12")
        n = {k: v.strip() if isinstance(v, str) else v for k, v in n.items()}
        if "ntfyServer" in n and not (isinstance(n["ntfyServer"], str) and n["ntfyServer"].startswith(("http://", "https://"))):
            raise HTTPException(422, detail="notify.ntfyServer must be an http(s) URL")
        if "ntfyTopic" in n and not (isinstance(n["ntfyTopic"], str) and re.fullmatch(r"[A-Za-z0-9_-]{0,64}", n["ntfyTopic"])):
            raise HTTPException(422, detail="notify.ntfyTopic: letters, digits, - and _ only (64 at most)")
        if "dashboardUrl" in n and not (isinstance(n["dashboardUrl"], str) and (n["dashboardUrl"] == "" or n["dashboardUrl"].startswith(("http://", "https://")))):
            raise HTTPException(422, detail="notify.dashboardUrl must be empty or an http(s) URL")
        return n

    def _check_schedule(g: Any) -> dict[str, Any]:
        if not isinstance(g, dict) or set(g) - set(SCHEDULE_DEFAULTS):
            raise HTTPException(422, detail="schedule: unknown fields")
        limits = {"minBlockHours": (0.5, 8), "flatCost": (0, 5), "switchCost": (0, 3)}
        for key, (lo, hi) in limits.items():
            if key in g and (isinstance(g[key], bool) or not isinstance(g[key], (int, float)) or not lo <= g[key] <= hi):
                raise HTTPException(422, detail=f"schedule.{key} must be between {lo} and {hi}")
        if "ideasForGaps" in g and not isinstance(g["ideasForGaps"], bool):
            raise HTTPException(422, detail="schedule.ideasForGaps must be true or false")
        return g

    def _check_ingest(g: Any) -> dict[str, Any]:
        """The download folder: empty for <data root>\\.Download, else an existing folder auto-ingest can keep its
        guarantees with (`ingest/paths.py`: the data root's drive; inside it, only a dot folder directly under it)."""
        if not isinstance(g, dict) or set(g) - set(DEFAULT_SETTINGS["ingest"]):
            raise HTTPException(422, detail="ingest: unknown fields")
        if "downloadDir" not in g:
            return g
        raw = g["downloadDir"]
        if not isinstance(raw, str) or len(raw) > 500:
            raise HTTPException(422, detail="ingest.downloadDir must be a folder path")
        folder = raw.strip().strip('"').rstrip("\\/")
        if not folder:
            return {"downloadDir": ""}
        if why := ingest_paths.problem(state.cfg.data_root, Path(folder)):
            raise HTTPException(422, detail=f"The download folder cannot be {folder}: {why}.")
        if not Path(folder).is_dir():
            raise HTTPException(422, detail=f"There is no folder {folder} (create it, share it to NINA, then set it here).")
        folder = os.path.abspath(folder)
        # The default itself is stored as "default", so it follows the data root.
        return {"downloadDir": "" if Path(folder) == Path(os.path.abspath(state.cfg.data_root / ingest_paths.DOWNLOAD)) else folder}

    def _check_library(g: Any, stored: dict[str, Any]) -> dict[str, Any]:
        """Archive folders: absolute, distinct, neither inside nor holding the data root or one another.
        A folder added now must exist; one already saved may be on a disk that is unplugged."""
        if not isinstance(g, dict) or set(g) - set(DEFAULT_SETTINGS["library"]):
            raise HTTPException(422, detail="library: unknown fields")
        raw = g.get("archiveDirs", [])
        if not isinstance(raw, list) or len(raw) > 20 or not all(isinstance(d, str) and len(d) <= 500 for d in raw):
            raise HTTPException(422, detail="library.archiveDirs must be a list of at most 20 folder paths")
        before = {os.path.normcase(os.path.abspath(d)) for d in stored.get("archiveDirs") or []}
        data_root = os.path.normcase(os.path.abspath(state.cfg.data_root))
        out: list[str] = []
        for d in raw:
            folder = d.strip().strip('"').rstrip("\\/")
            if not folder:
                continue
            if folder.endswith(":"):
                folder += "\\"  # a whole disk (H:\)
            if not Path(folder).is_absolute():
                raise HTTPException(422, detail=f"{folder}: give the full path, with its drive (e.g. H:\\Astro).")
            folder = os.path.abspath(folder)
            key = os.path.normcase(folder)
            if key not in before and not Path(folder).is_dir():
                raise HTTPException(422, detail=f"There is no folder {folder}.")
            for other, name in [(data_root, "the data root"), *((os.path.normcase(o), o) for o in out)]:
                if key == other:
                    raise HTTPException(422, detail=f"{folder} is {name} already." if name == "the data root" else f"{folder} is listed twice.")
                if key.startswith(other.rstrip("\\") + "\\") or other.startswith(key.rstrip("\\") + "\\"):
                    raise HTTPException(422, detail=f"{folder} and {name} are inside one another: list folders that hold target folders side by side.")
            out.append(folder)
        return {"archiveDirs": out}

    @app.get("/api/settings")
    def settings() -> dict[str, Any]:
        lib = state.library
        return {"settings": _settings(), "detectedRig": planning.detect_rig(lib.ok_lights) if lib else None}

    @app.put("/api/settings")
    def update_settings(body: dict[str, Any]) -> dict[str, Any]:
        unknown = set(body) - set(DEFAULT_SETTINGS)
        if unknown:
            raise HTTPException(422, detail=f"Unknown settings: {', '.join(sorted(unknown))}")
        if len(json.dumps(body)) > 50_000:
            raise HTTPException(422, detail="Settings payload too large")
        if "goalCapHours" in body:
            cap = body["goalCapHours"]
            if not isinstance(cap, (int, float)) or not 1 <= cap <= 500:
                raise HTTPException(422, detail="goalCapHours must be between 1 and 500")
        stored = {k: v for k, v in (cache.get_json("settings") or {}).items() if k not in RETIRED_SETTINGS}
        if "observatory" in body:
            body["observatory"] = {**(stored.get("observatory") or {}), **_check_observatory(body["observatory"])}
        if "advisor" in body:
            body["advisor"] = {**(stored.get("advisor") or {}), **_check_advisor(body["advisor"])}
        if "skyMonitor" in body:
            body["skyMonitor"] = {**(stored.get("skyMonitor") or {}), **_check_sky(body["skyMonitor"])}
        if "notify" in body:
            body["notify"] = {**(stored.get("notify") or {}), **_check_notify(body["notify"])}
        if "schedule" in body:
            body["schedule"] = {**(stored.get("schedule") or {}), **_check_schedule(body["schedule"])}
        if "ingest" in body:
            body["ingest"] = {**(stored.get("ingest") or {}), **_check_ingest(body["ingest"])}
        if "library" in body:
            body["library"] = _check_library(body["library"], stored.get("library") or {})
        reconnect = "observatory" in body and body["observatory"] != (stored.get("observatory") or {})
        moved_download = "ingest" in body and body["ingest"] != (stored.get("ingest") or {})
        new_roots = "library" in body and body["library"] != (stored.get("library") or {"archiveDirs": []})
        cache.set_json("settings", {**stored, **body})
        if new_roots:
            state.cfg.archive_roots = archive_dirs(cache.get_json("settings"))
            # The Library follows the new folders (after any scan already running, which walked the old ones).
            threading.Thread(target=state.rescan, name="rescan-roots", daemon=True).start()
        obs, loop = getattr(state, "observatory", None), getattr(state, "loop", None)
        if reconnect and obs is not None and loop is not None and obs.tasks:
            asyncio.run_coroutine_threadsafe(obs.reconfigure(), loop)
        if moved_download and getattr(state, "ingest", None) is not None:
            state.ingest.poke()  # plan from the new folder now rather than at the next pass
        return {"settings": _settings()}

    # ------------------------------------------------------------------ notifications

    @app.get("/api/notify/state")
    def notify_state() -> dict[str, Any]:
        """The last night verdict the web app checked (and whether it was sent), so it only re-sends on a change."""
        return {"state": cache.get_json("notify-state")}

    @app.put("/api/notify/state")
    def save_notify_state(body: dict[str, Any]) -> dict[str, Any]:
        if len(json.dumps(body)) > 5_000:
            raise HTTPException(422, detail="Notification state too large")
        cache.set_json("notify-state", body)
        return {"state": body}

    # ------------------------------------------------------------------ goals

    @app.get("/api/goals")
    def goals() -> dict[str, Any]:
        return {"goals": cache.goals()}

    @app.put("/api/goals/{rev_id}")
    def save_goals(rev_id: str, body: GoalsBody) -> dict[str, Any]:
        lib = state.require_library()
        if rev_id not in lib.revisions:
            raise HTTPException(404, detail="No such target revision")
        clean = {}
        for filt, g in body.goals.items():
            if g.mode == "hours" and g.hours is None:
                raise HTTPException(422, detail=f"{filt}: an hours goal needs hours")
            if g.mode == "snr" and g.snr is None:
                raise HTTPException(422, detail=f"{filt}: an SNR goal needs the SNR to reach")
            if g.mode == "match" and (not g.ref or g.ref not in lib.revisions):
                raise HTTPException(422, detail=f"{filt}: a Match goal needs a reference target from the Library")
            if g.mode == "match" and g.ref == rev_id:
                raise HTTPException(422, detail=f"{filt}: a target cannot match itself")
            clean[filt[:20]] = {"mode": g.mode, **({"hours": g.hours} if g.mode == "hours" and g.hours is not None else {}),
                                **({"snr": g.snr} if g.mode == "snr" else {}),
                                **({"ref": g.ref} if g.mode == "match" else {})}
        cache.save_goals(rev_id, clean)
        return {"goals": clean}

    # ------------------------------------------------------------------ planning context

    @app.get("/api/planning/context")
    def planning_context() -> dict[str, Any]:
        lib = state.require_library()
        stored_goals = cache.goals()
        summaries = cache.diagnostic_summaries()
        targets = []
        for rev in lib.revisions.values():
            per_filter, _ = planning.accepted_seconds(rev, summaries, cfg.filter_aliases)
            targets.append({
                "id": rev["id"], "folder": rev["folder"], "catalogId": rev["catalogId"], "name": rev["name"],
                "revision": rev["revision"], "groupId": rev["groupId"], "stage": rev["stage"]["value"],
                "pointing": rev["pointing"], "panels": rev["panels"],
                "panelSeconds": planning.panel_seconds(rev) if rev["panels"] else {},
                "lastNight": rev["totals"]["last"], "nights": rev["totals"]["nights"],
                "filters": [{"filter": f, **v} for f, v in per_filter.items()],
                "goals": (planning.known_goals(stored_goals[rev["id"]], True) if stored_goals.get(rev["id"])
                          else planning.known_goals(rev.get("goals"), False)),
                "goalsSource": "dashboard" if rev["id"] in stored_goals else ("target.json" if rev.get("goals") else None),
            })
        return {
            "targets": sorted(targets, key=lambda t: t["catalogId"].casefold()),
            "sites": _with_usage(_sites()),
            "settings": _settings(),
            "detectedRig": planning.detect_rig(lib.ok_lights),
        }

    @app.get("/api/planning/forecast")
    def forecast(siteId: str | None = None, refresh: bool = False) -> dict[str, Any]:  # noqa: N803
        """Astrospheric's hourly forecast for a site, cached per location (key from ASTROSPHERIC_API_KEY)."""
        sites = _sites()
        site = next((s for s in sites if s["id"] == siteId), None) or next((s for s in sites if s.get("isDefault")), None)
        if site is None:
            raise HTTPException(404, detail="No such site")
        if not astrospheric.key_set():
            return {"keySet": False, "siteId": site["id"], "forecast": None,
                    "error": f"Set {astrospheric.KEY_ENV} in .env at the project root (or the engine's environment) and restart the engine to get Astrospheric forecasts."}
        key = f"astrospheric-v5:{site['lat']:.3f}|{site['lon']:.3f}"
        cached = cache.get_json(key)
        if cached and not refresh and time.time() - cached["fetchedAt"] < FORECAST_TTL_S:
            return {"keySet": True, "siteId": site["id"], "cached": True, **cached}
        failed = forecast_failures.get(key)
        try:
            if failed and not refresh and time.time() - failed[0] < FORECAST_RETRY_S:
                raise astrospheric.ForecastError(failed[1])
            fresh = {"fetchedAt": time.time(), "forecast": astrospheric.fetch(site["lat"], site["lon"]), "error": None}
        except astrospheric.ForecastError as exc:
            if not failed or failed[1] != str(exc) or time.time() - failed[0] >= FORECAST_RETRY_S:
                log.warning("astrospheric forecast failed: %s", exc)
                forecast_failures[key] = (time.time(), str(exc))
            # Keep showing the last forecast we have (marked stale) rather than nothing.
            return {"keySet": True, "siteId": site["id"], "cached": True, "stale": bool(cached),
                    "fetchedAt": cached["fetchedAt"] if cached else None,
                    "forecast": cached["forecast"] if cached else None, "error": str(exc)}
        forecast_failures.pop(key, None)
        cache.set_json(key, fresh)
        return {"keySet": True, "siteId": site["id"], "cached": False, **fresh}

    @app.get("/api/planning/sky")
    def measured_sky() -> dict[str, Any]:
        lib = state.require_library()
        return planning.sky_samples(cache, lib, cfg)
