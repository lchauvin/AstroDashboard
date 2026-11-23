"""Images on a Library target page (reference shots, inspiration, finished versions).

Stored by the dashboard, never in the data root: the files in
var/targets/<hash of the revision id>/, their list and captions in the
dashboard database. Same checks as a plan's images (type from the bytes, 15 MB).
"""

from __future__ import annotations

import hashlib
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from .api_plans import IMAGE_FILE_RE, MAX_IMAGE_BYTES, image_type

MAX_IMAGES = 40


class CaptionBody(BaseModel):
    caption: str | None = Field(default=None, max_length=300)


def _caption(text: str | None) -> str | None:
    return text.strip()[:300] if text and text.strip() else None


def register(app: FastAPI, state) -> None:
    cache = state.cache
    images_root: Path = state.cfg.db_path.parent / "targets"

    def _dir(rev_id: str) -> Path:
        # The folder name is a hash: nothing from the request reaches the path as such.
        return images_root / hashlib.sha1(rev_id.encode("utf-8")).hexdigest()[:16]

    def _list(rev_id: str) -> dict[str, Any]:
        return {"images": cache.target_images(rev_id)}

    @app.get("/api/revisions/{rev_id}/images")
    def list_images(rev_id: str) -> dict[str, Any]:
        return _list(rev_id)

    @app.post("/api/revisions/{rev_id}/images")
    async def add_image(rev_id: str, request: Request, caption: str | None = None) -> dict[str, Any]:
        if state.require_library().revision(rev_id) is None:
            raise HTTPException(404, detail="No such target revision")
        if len(cache.target_images(rev_id)) >= MAX_IMAGES:
            raise HTTPException(422, detail=f"A target holds at most {MAX_IMAGES} images")
        data = await request.body()
        if len(data) > MAX_IMAGE_BYTES:
            raise HTTPException(413, detail="Images are limited to 15 MB")
        ext = image_type(data)
        if ext is None:
            raise HTTPException(415, detail="Only PNG, JPEG, GIF and WebP images")
        img_id = uuid.uuid4().hex
        out = _dir(rev_id) / f"{img_id}.{ext}"
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp = out.with_suffix(".part")
        tmp.write_bytes(data)  # inside var/targets only
        tmp.replace(out)  # inside var/targets only
        cache.add_target_image(rev_id, img_id, out.name, _caption(caption))
        return _list(rev_id)

    @app.get("/api/revisions/{rev_id}/images/{file}")
    def get_image(rev_id: str, file: str) -> FileResponse:
        path = _dir(rev_id) / file
        if not IMAGE_FILE_RE.match(file) or not path.is_file():
            raise HTTPException(404, detail="No such image")
        return FileResponse(path, headers={"Cache-Control": "private, max-age=31536000, immutable"})

    @app.put("/api/revisions/{rev_id}/images/{img_id}")
    def caption_image(rev_id: str, img_id: str, body: CaptionBody) -> dict[str, Any]:
        if not cache.caption_target_image(rev_id, img_id, _caption(body.caption)):
            raise HTTPException(404, detail="No such image")
        return _list(rev_id)

    @app.delete("/api/revisions/{rev_id}/images/{img_id}")
    def delete_image(rev_id: str, img_id: str) -> dict[str, Any]:
        file = cache.delete_target_image(rev_id, img_id)
        if file is None:
            raise HTTPException(404, detail="No such image")
        if IMAGE_FILE_RE.match(file):
            target_img = _dir(rev_id) / file
            target_img.unlink(missing_ok=True)  # inside var/targets only
        return _list(rev_id)
