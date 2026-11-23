"""Target plans (Planning → Plans, PLAN.md §6.8): a target prepared ahead of time.

A plan holds the target's position, a start date (the reminder), notes, links,
images, hours per filter and framing. Once shooting starts it is linked to the
Library revision it became, and its hours fill that revision's empty goals.

Pure functions here; storage is `cache.py` (target_plans, plan_alerts) and the
images live in var/plans/<plan id>/ (api_plans.py). Nothing touches the data root.
"""

from __future__ import annotations

import datetime as dt
import math
import re
import uuid
from typing import Any

from .ingest.planner import split_panel

FILTERS = ("L", "R", "G", "B", "H", "O", "S")
SOURCES = ("telescopius", "catalog", "manual")
MANUAL_STATUS = ("done", "archived")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
URL_RE = re.compile(r"^https?://\S+$", re.IGNORECASE)
MAX_NOTES = 50_000
MAX_LINKS = 50
MAX_IMAGES = 40
MAX_EXPOSURES = 40
# A revision this close to the plan's position is the same target (the field of a small refractor is ~1–3°).
MATCH_RADIUS_DEG = 1.0


class PlanError(ValueError):
    pass


def new_id() -> str:
    return uuid.uuid4().hex[:12]


def _text(body: dict[str, Any], key: str, limit: int, required: bool = False) -> str | None:
    v = body.get(key)
    if v is None or (isinstance(v, str) and not v.strip()):
        if required:
            raise PlanError(f"{key} is required")
        return None
    if not isinstance(v, str):
        raise PlanError(f"{key} must be text")
    v = v.strip()
    if len(v) > limit:
        raise PlanError(f"{key} is longer than {limit} characters")
    return v


def _number(body: dict[str, Any], key: str, lo: float, hi: float, required: bool = False) -> float | None:
    v = body.get(key)
    if v is None or v == "":
        if required:
            raise PlanError(f"{key} is required")
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        raise PlanError(f"{key} must be a number") from None
    if not math.isfinite(f) or not lo <= f <= hi:
        raise PlanError(f"{key} must be between {lo:g} and {hi:g}")
    return f


def _date(body: dict[str, Any], key: str) -> str | None:
    v = body.get(key)
    if not v:
        return None
    if not isinstance(v, str) or not DATE_RE.match(v):
        raise PlanError(f"{key} must be a date (YYYY-MM-DD)")
    try:
        dt.date.fromisoformat(v)
    except ValueError:
        raise PlanError(f"{key} is not a valid date") from None
    return v


def normalize(body: dict[str, Any], existing: dict[str, Any] | None = None) -> dict[str, Any]:
    """A plan as stored, from a (partial, when `existing` is given) request body. Raises PlanError."""
    merged = {**(existing or {}), **body}
    out: dict[str, Any] = {
        "name": _text(merged, "name", 120, required=True),
        "catalogId": _text(merged, "catalogId", 60),
        "commonName": _text(merged, "commonName", 120),
        "source": merged.get("source") if merged.get("source") in SOURCES else "manual",
        "telescopiusId": _text(merged, "telescopiusId", 60),
        "ra": _number(merged, "ra", 0, 360, required=True),
        "dec": _number(merged, "dec", -90, 90, required=True),
        "sizeArcmin": _number(merged, "sizeArcmin", 0, 6000),
        "paDeg": _number(merged, "paDeg", -360, 360),
        "objectClass": _text(merged, "objectClass", 40),
        "siteId": _text(merged, "siteId", 80),
        "minAlt": _number(merged, "minAlt", 0, 89),
        "minHours": _number(merged, "minHours", 0, 12) if merged.get("minHours") is not None else 1.0,
        "startDate": _date(merged, "startDate"),
        "endDate": _date(merged, "endDate"),
        "notes": (merged.get("notes") or "")[:MAX_NOTES] if isinstance(merged.get("notes") or "", str) else "",
        "status": merged.get("status") if merged.get("status") in MANUAL_STATUS else None,
    }
    if out["startDate"] and out["endDate"] and out["endDate"] < out["startDate"]:
        raise PlanError("the end date is before the start date")
    if out["ra"] == 360:
        out["ra"] = 0.0
    aliases = merged.get("aliases") or []
    if not isinstance(aliases, list):
        raise PlanError("aliases must be a list")
    out["aliases"] = [a.strip()[:60] for a in aliases if isinstance(a, str) and a.strip()][:30]

    links = merged.get("links") or []
    if not isinstance(links, list) or len(links) > MAX_LINKS:
        raise PlanError(f"links must be a list of at most {MAX_LINKS}")
    clean_links = []
    for link in links:
        url = (link or {}).get("url") if isinstance(link, dict) else None
        if not isinstance(url, str) or not URL_RE.match(url.strip()) or len(url) > 2000:
            raise PlanError(f"not a web link: {url!r}")
        title = link.get("title")
        clean_links.append({"url": url.strip(), "title": title.strip()[:200] if isinstance(title, str) and title.strip() else None})
    out["links"] = clean_links

    # Images are added and removed through their own endpoints; a body may only reorder or re-caption them.
    known = {i["id"]: i for i in (existing or {}).get("images", [])}
    images = merged.get("images") or []
    if not isinstance(images, list):
        raise PlanError("images must be a list")
    out["images"] = []
    for img in images:
        if isinstance(img, dict) and img.get("id") in known:
            cap = img.get("caption")
            out["images"].append({**known[img["id"]], "caption": cap.strip()[:300] if isinstance(cap, str) and cap.strip() else None})

    # Exposure lines (filter, frames × seconds), the same filter possibly twice (B 30×60 s and B 150×300 s).
    # When the plan has them, its hours per filter are their sum; a plan without them keeps plain hours.
    exposures = merged.get("exposures")
    if exposures is not None:
        if not isinstance(exposures, list) or len(exposures) > MAX_EXPOSURES:
            raise PlanError(f"exposures must be a list of at most {MAX_EXPOSURES}")
        out["exposures"] = []
        totals: dict[str, float] = {}
        for e in exposures:
            if not isinstance(e, dict) or e.get("filter") not in FILTERS:
                raise PlanError(f"unknown filter {(e or {}).get('filter') if isinstance(e, dict) else e!r}")
            count = _number(e, "count", 1, 100_000, required=True)
            seconds = _number(e, "seconds", 0.001, 7200, required=True)
            if count != int(count):
                raise PlanError("count must be a whole number of frames")
            eid = e.get("id") if isinstance(e.get("id"), str) and re.fullmatch(r"[0-9a-f]{8,32}", e["id"]) else uuid.uuid4().hex[:12]
            out["exposures"].append({"id": eid, "filter": e["filter"], "count": int(count), "seconds": seconds})
            totals[e["filter"]] = totals.get(e["filter"], 0.0) + count * seconds / 3600
        if any(h > 500 for h in totals.values()):
            raise PlanError("more than 500 hours in one filter")
        out["hours"] = {f: round(totals[f], 2) for f in FILTERS if totals.get(f, 0) >= 0.005}
    else:
        hours = merged.get("hours") or {}
        if not isinstance(hours, dict):
            raise PlanError("hours must be an object")
        out["hours"] = {}
        for f, h in hours.items():
            if f not in FILTERS:
                raise PlanError(f"unknown filter {f!r}")
            v = _number({"h": h}, "h", 0, 500)
            if v:
                out["hours"][f] = round(v, 2)

    framing = merged.get("framing")
    if framing:
        if not isinstance(framing, dict):
            raise PlanError("framing must be an object")
        out["framing"] = {
            "rotationDeg": _number(framing, "rotationDeg", -360, 360) or 0.0,
            "cols": int(_number(framing, "cols", 1, 6) or 1),
            "rows": int(_number(framing, "rows", 1, 6) or 1),
            "overlapPct": _number(framing, "overlapPct", 0, 50) if framing.get("overlapPct") is not None else 15.0,
        }
    else:
        out["framing"] = None

    # Kept from the stored plan only: the link and what it wrote are changed by link()/sync, not by a body.
    src = existing or {}
    out["linkedRevision"] = src.get("linkedRevision")
    out["linkDismissed"] = list(src.get("linkDismissed") or [])
    out["goalsWritten"] = dict(src.get("goalsWritten") or {})
    return out


def status(plan: dict[str, Any], today: str | None = None) -> str:
    """draft (no start date) → scheduled → active (start date reached) → shooting (linked); done / archived by hand."""
    if plan.get("status") in MANUAL_STATUS:
        return plan["status"]
    if plan.get("linkedRevision"):
        return "shooting"
    start = plan.get("startDate")
    if not start:
        return "draft"
    return "active" if start <= (today or dt.date.today().isoformat()) else "scheduled"


# ---------------------------------------------------------------------------------------------- linking


def _squash(s: str | None) -> str:
    return "".join((s or "").split()).casefold()


def separation_deg(ra1: float, dec1: float, ra2: float, dec2: float) -> float:
    r1, d1, r2, d2 = map(math.radians, (ra1, dec1, ra2, dec2))
    c = math.sin(d1) * math.sin(d2) + math.cos(d1) * math.cos(d2) * math.cos(r1 - r2)
    return math.degrees(math.acos(max(-1.0, min(1.0, c))))


def plan_names(plan: dict[str, Any]) -> set[str]:
    return {n for n in (_squash(x) for x in [plan.get("name"), plan.get("catalogId"), plan.get("commonName"), *plan.get("aliases", [])]) if n}


def link_candidates(plan: dict[str, Any], revisions: list[dict[str, Any]], object_map: dict[str, dict[str, Any]] | None = None,
                    radius_deg: float = MATCH_RADIUS_DEG) -> list[dict[str, Any]]:
    """Library revisions this plan may have become, best first.

    A revision matches by name (catalog ID, name, or a NINA object name mapped to it) or by
    position (its lights' mean pointing within `radius_deg`). A finished revision whose last
    night is before the plan's start (or creation) is left out — an R2 plan must not link to
    the R1 finished years ago. Dismissed revisions are left out too.
    """
    names = plan_names(plan)
    since = plan.get("startDate") or dt.date.fromtimestamp(plan.get("created") or 0).isoformat()
    mapped: dict[str, set[str]] = {}
    for obj, m in (object_map or {}).items():
        if m.get("revisionId"):
            # A mosaic's NINA objects are "M 42 Panel 1", "M 42 Panel 2": the plan is "M 42".
            mapped.setdefault(m["revisionId"], set()).add(_squash(split_panel(m.get("object") or obj)[0]))
    out = []
    for rev in revisions:
        if rev["id"] in plan.get("linkDismissed", []):
            continue
        last = (rev.get("totals") or {}).get("last")
        stage = (rev.get("stage") or {}).get("value") if isinstance(rev.get("stage"), dict) else rev.get("stage")
        if stage == "finished" and (not last or last < since):
            continue
        reasons = []
        rev_names = {_squash(split_panel(rev.get("catalogId"))[0]), _squash(split_panel(rev.get("name"))[0]), *mapped.get(rev["id"], set())} - {""}
        if names & rev_names:
            reasons.append("name")
        sep = None
        p = rev.get("pointing")
        if p and p.get("ra") is not None and p.get("dec") is not None:
            sep = separation_deg(plan["ra"], plan["dec"], p["ra"], p["dec"])
            if sep <= radius_deg:
                reasons.append("position")
        if reasons:
            out.append({
                "revisionId": rev["id"], "folder": rev.get("folder"), "catalogId": rev.get("catalogId"), "name": rev.get("name"),
                "revision": rev.get("revision"), "lastNight": last, "nights": (rev.get("totals") or {}).get("nights", 0),
                "reasons": reasons, "separationDeg": round(sep, 3) if sep is not None else None,
            })
    # Name and position both > name > position; then the most recent night.
    out.sort(key=lambda c: (-len(c["reasons"]), c["reasons"] != ["name"], -(int((c["lastNight"] or "0").replace("-", "")))))
    return out


# ---------------------------------------------------------------------------------------------- goals


def _plan_goal(h: float) -> dict[str, Any]:
    return {"mode": "hours", "hours": h}


def sync_goals(plan: dict[str, Any], current: dict[str, Any]) -> tuple[dict[str, Any], dict[str, float]]:
    """The revision's goals after applying the plan's hours, and what the plan wrote.

    The plan fills only filters with no goal. A goal the plan wrote follows later plan edits
    as long as it is still what the plan wrote; once you change it in the Library, the plan
    stops touching it. A filter dropped from the plan removes the plan's own goal.
    """
    goals = {f: dict(g) for f, g in current.items()}
    written = dict(plan.get("goalsWritten") or {})
    hours = plan.get("hours") or {}

    def still_ours(f: str) -> bool:
        g = goals.get(f)
        return f in written and g is not None and g.get("mode") == "hours" and g.get("hours") == written[f]

    for f in list(written):
        if not still_ours(f):
            del written[f]  # edited (or removed) in the Library: yours now
        elif f not in hours:
            del goals[f]
            del written[f]
    for f, h in hours.items():
        if f in written or f not in goals:
            goals[f] = _plan_goal(h)
            written[f] = h
    return goals, written
