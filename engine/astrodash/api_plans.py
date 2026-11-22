"""Target plans endpoints (Planning → Plans, PLAN.md §6.8).

Plans and their alerts are stored in the dashboard database; images in
var/plans/<plan id>/. Linking a plan writes the Library revision's goals in
the dashboard database too (never target.json): only empty goals are filled.
"""

from __future__ import annotations

import datetime as dt
import logging
import re
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from . import plans

log = logging.getLogger(__name__)

MAX_IMAGE_BYTES = 15 * 1024 * 1024
IMAGE_FILE_RE = re.compile(r"^[0-9a-f]{32}\.(png|jpg|gif|webp)$")
ALERT_KINDS = ("start", "closing", "rising", "found")


def image_type(data: bytes) -> str | None:
    """The image's extension from its first bytes (the name and the Content-Type are not trusted)."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


class LinkBody(BaseModel):
    revisionId: str = Field(max_length=200)  # noqa: N815


class AlertBody(BaseModel):
    planId: str = Field(max_length=40)  # noqa: N815
    kind: str = Field(max_length=20)
    key: str = Field(max_length=80)
    title: str = Field(max_length=200)
    message: str = Field(max_length=2000)


class AlertIds(BaseModel):
    ids: list[str] = Field(max_length=500)


def register(app: FastAPI, state) -> None:
    cache = state.cache
    images_root: Path = state.cfg.db_path.parent / "plans"

    def _known_goals(goals: dict[str, Any]) -> dict[str, Any]:
        return {f: g for f, g in goals.items() if isinstance(g, dict) and g.get("mode") in ("hours", "match", "none")}

    def _current_goals(rev: dict[str, Any]) -> dict[str, Any]:
        stored = cache.goals()
        return _known_goals(stored.get(rev["id"]) if rev["id"] in stored else rev.get("goals") or {})

    def _candidates(plan: dict[str, Any]) -> list[dict[str, Any]]:
        lib = state.library
        if lib is None or plan.get("linkedRevision"):
            return []
        return plans.link_candidates(plan, list(lib.revisions.values()), cache.object_map())

    def _view(plan: dict[str, Any]) -> dict[str, Any]:
        lib = state.library
        linked = plan.get("linkedRevision")
        rev = lib.revisions.get(linked) if lib and linked else None
        return {
            **plan,
            "derivedStatus": plans.status(plan),
            "candidates": _candidates(plan),
            "linked": {"revisionId": rev["id"], "catalogId": rev["catalogId"], "name": rev["name"], "folder": rev["folder"],
                       "revision": rev["revision"]} if rev else None,
        }

    def _get(plan_id: str) -> dict[str, Any]:
        plan = cache.target_plan(plan_id)
        if plan is None:
            raise HTTPException(404, detail="No such plan")
        return plan

    def _sync(plan: dict[str, Any]) -> dict[str, Any]:
        """Writes the linked revision's goals from the plan's hours (fill-only, see plans.sync_goals)."""
        lib = state.library
        rev = lib.revisions.get(plan["linkedRevision"]) if lib and plan.get("linkedRevision") else None
        if rev is None:
            return plan
        current = _current_goals(rev)
        goals, written = plans.sync_goals(plan, current)
        if goals != current:
            cache.save_goals(rev["id"], goals)
        plan["goalsWritten"] = written
        return plan

    def _save(plan_id: str, plan: dict[str, Any]) -> dict[str, Any]:
        cache.save_target_plan(plan_id, plan)
        return _view(cache.target_plan(plan_id))

    # ------------------------------------------------------------------ alerts (declared before /{plan_id})

    def _raise_due() -> None:
        """Alerts the engine can decide alone: the start date reached, and a Library target found for a plan."""
        today = dt.date.today().isoformat()
        for plan in cache.target_plans():
            st = plans.status(plan, today)
            if st in ("done", "archived"):
                continue
            start = plan.get("startDate")
            if start and start <= today and not plan.get("linkedRevision"):
                cache.raise_plan_alert(uuid.uuid4().hex, plan["id"], "start", start, f"Start: {plan['name']}",
                                       f"Your plan for {plan['name']} starts {'today' if start == today else 'on ' + start}.")
            for c in _candidates(plan)[:1]:
                cache.raise_plan_alert(uuid.uuid4().hex, plan["id"], "found", c["revisionId"], f"In your Library: {plan['name']}",
                                       f"{c['folder']} looks like your plan for {plan['name']} ({' and '.join(c['reasons'])}). "
                                       "Link it to set its goals from the plan.")

    @app.get("/api/plans/alerts")
    def alerts(raise_due: bool = True) -> dict[str, Any]:
        if raise_due:
            _raise_due()
        rows = cache.plan_alerts()
        names = {p["id"]: p["name"] for p in cache.target_plans()}
        return {"alerts": [{**a, "planName": names.get(a["planId"])} for a in rows],
                "unread": sum(1 for a in rows if a["read"] is None)}

    @app.post("/api/plans/alerts")
    def raise_alert(body: AlertBody) -> dict[str, Any]:
        if body.kind not in ALERT_KINDS:
            raise HTTPException(422, detail=f"Unknown alert kind {body.kind!r}")
        _get(body.planId)
        raised = cache.raise_plan_alert(uuid.uuid4().hex, body.planId, body.kind, body.key, body.title, body.message)
        return {"raised": raised}

    @app.put("/api/plans/alerts/read")
    def read_alerts(body: AlertIds) -> dict[str, Any]:
        return {"changed": cache.mark_plan_alerts(body.ids, "read")}

    @app.put("/api/plans/alerts/ntfy")
    def ntfy_alerts(body: AlertIds) -> dict[str, Any]:
        return {"changed": cache.mark_plan_alerts(body.ids, "ntfy_sent")}

    # ------------------------------------------------------------------ plans

    @app.get("/api/plans")
    def list_plans() -> dict[str, Any]:
        return {"plans": [_view(p) for p in cache.target_plans()]}

    @app.post("/api/plans")
    def create_plan(body: dict[str, Any]) -> dict[str, Any]:
        try:
            plan = plans.normalize(body)
        except plans.PlanError as e:
            raise HTTPException(422, detail=str(e)) from None
        return {"plan": _save(plans.new_id(), plan)}

    @app.get("/api/plans/{plan_id}")
    def get_plan(plan_id: str) -> dict[str, Any]:
        return {"plan": _view(_get(plan_id))}

    @app.put("/api/plans/{plan_id}")
    def update_plan(plan_id: str, body: dict[str, Any]) -> dict[str, Any]:
        existing = _get(plan_id)
        try:
            plan = plans.normalize(body, existing)
        except plans.PlanError as e:
            raise HTTPException(422, detail=str(e)) from None
        plan["created"] = existing["created"]
        return {"plan": _save(plan_id, _sync(plan))}

    @app.delete("/api/plans/{plan_id}")
    def delete_plan(plan_id: str) -> dict[str, Any]:
        _get(plan_id)
        _remove_images(plan_id)
        return {"ok": cache.delete_target_plan(plan_id)}

    # ------------------------------------------------------------------ linking

    @app.post("/api/plans/{plan_id}/link")
    def link(plan_id: str, body: LinkBody) -> dict[str, Any]:
        plan = _get(plan_id)
        lib = state.require_library()
        if body.revisionId not in lib.revisions:
            raise HTTPException(404, detail="No such target revision")
        plan["linkedRevision"] = body.revisionId
        plan["goalsWritten"] = {}
        return {"plan": _save(plan_id, _sync(plan))}

    @app.post("/api/plans/{plan_id}/unlink")
    def unlink(plan_id: str) -> dict[str, Any]:
        """Undoes the link: the goals the plan wrote (and you did not change since) are removed."""
        plan = _get(plan_id)
        lib = state.library
        rev = lib.revisions.get(plan.get("linkedRevision")) if lib and plan.get("linkedRevision") else None
        if rev is not None:
            current = _current_goals(rev)
            goals, _ = plans.sync_goals({**plan, "hours": {}}, current)
            if goals != current:
                cache.save_goals(rev["id"], goals)
        plan["linkedRevision"] = None
        plan["goalsWritten"] = {}
        return {"plan": _save(plan_id, plan)}

    @app.post("/api/plans/{plan_id}/dismiss")
    def dismiss(plan_id: str, body: LinkBody) -> dict[str, Any]:
        """"Not this one": the revision is no longer offered for this plan."""
        plan = _get(plan_id)
        if body.revisionId not in plan.get("linkDismissed", []):
            plan["linkDismissed"] = [*plan.get("linkDismissed", []), body.revisionId]
        return {"plan": _save(plan_id, plan)}

    # ------------------------------------------------------------------ images (var/plans/<id>/ only)

    def _plan_dir(plan_id: str) -> Path:
        if not re.fullmatch(r"[0-9a-f]{12}", plan_id):
            raise HTTPException(404, detail="No such plan")
        return images_root / plan_id

    def _remove_images(plan_id: str) -> None:
        plan_dir = _plan_dir(plan_id)
        if not plan_dir.is_dir():
            return
        for plan_img in plan_dir.iterdir():
            if IMAGE_FILE_RE.match(plan_img.name):
                plan_img.unlink(missing_ok=True)
        try:
            plan_dir.rmdir()
        except OSError:
            log.warning("plans: %s is not empty, left in place", plan_dir)

    @app.post("/api/plans/{plan_id}/images")
    async def add_image(plan_id: str, request: Request, caption: str | None = None) -> dict[str, Any]:
        plan = _get(plan_id)
        if len(plan.get("images", [])) >= plans.MAX_IMAGES:
            raise HTTPException(422, detail=f"A plan holds at most {plans.MAX_IMAGES} images")
        data = await request.body()
        if len(data) > MAX_IMAGE_BYTES:
            raise HTTPException(413, detail="Images are limited to 15 MB")
        ext = image_type(data)
        if ext is None:
            raise HTTPException(415, detail="Only PNG, JPEG, GIF and WebP images")
        img_id = uuid.uuid4().hex
        out = _plan_dir(plan_id) / f"{img_id}.{ext}"
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp = out.with_suffix(".part")
        tmp.write_bytes(data)  # inside var/plans only
        tmp.replace(out)  # inside var/plans only
        plan["images"] = [*plan.get("images", []), {"id": img_id, "file": out.name,
                                                    "caption": caption.strip()[:300] if caption and caption.strip() else None}]
        return {"plan": _save(plan_id, plan)}

    @app.get("/api/plans/{plan_id}/images/{file}")
    def get_image(plan_id: str, file: str) -> FileResponse:
        path = _plan_dir(plan_id) / file
        if not IMAGE_FILE_RE.match(file) or not path.is_file():
            raise HTTPException(404, detail="No such image")
        return FileResponse(path, headers={"Cache-Control": "private, max-age=31536000, immutable"})

    @app.delete("/api/plans/{plan_id}/images/{img_id}")
    def delete_image(plan_id: str, img_id: str) -> dict[str, Any]:
        plan = _get(plan_id)
        img = next((i for i in plan.get("images", []) if i["id"] == img_id), None)
        if img is None:
            raise HTTPException(404, detail="No such image")
        plan_img = _plan_dir(plan_id) / img["file"]
        if IMAGE_FILE_RE.match(img["file"]):
            plan_img.unlink(missing_ok=True)
        plan["images"] = [i for i in plan["images"] if i["id"] != img_id]
        return {"plan": _save(plan_id, plan)}
