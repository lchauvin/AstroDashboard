"""SQLite header cache in the dashboard's own var/ directory.

Keyed by (path, size, mtime): a frame is re-read only when it changes, so a
rescan after a new night touches only the new files.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Iterable

SCHEMA = """
CREATE TABLE IF NOT EXISTS frames (
    path   TEXT PRIMARY KEY,
    size   INTEGER NOT NULL,
    mtime  REAL NOT NULL,
    header TEXT,
    error  TEXT
);
CREATE TABLE IF NOT EXISTS dismissals (
    key     TEXT PRIMARY KEY,
    kind    TEXT NOT NULL,
    label   TEXT,
    note    TEXT,
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS ignored_sessions (
    revision TEXT NOT NULL,
    session  TEXT NOT NULL,
    created  REAL NOT NULL,
    PRIMARY KEY (revision, session)
);
CREATE TABLE IF NOT EXISTS diagnostics (
    revision TEXT NOT NULL,
    session  TEXT NOT NULL,
    finished REAL NOT NULL,
    duration REAL NOT NULL,
    summary  TEXT NOT NULL,
    result   TEXT NOT NULL,
    PRIMARY KEY (revision, session)
);
CREATE TABLE IF NOT EXISTS sites (
    id      TEXT PRIMARY KEY,
    data    TEXT NOT NULL,
    created REAL NOT NULL,
    updated REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS horizon_scans (
    id      TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    data    TEXT NOT NULL,
    created REAL NOT NULL,
    updated REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS goals (
    revision TEXT PRIMARY KEY,
    data     TEXT NOT NULL,
    updated  REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS ingest_journal (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    ts             REAL NOT NULL,
    download_night TEXT NOT NULL,
    op             TEXT NOT NULL,
    src            TEXT NOT NULL,
    dst            TEXT NOT NULL,
    size           INTEGER,
    revision       TEXT,
    kind           TEXT,
    filter         TEXT,
    undone         REAL,
    error          TEXT
);
CREATE TABLE IF NOT EXISTS object_map (
    object      TEXT PRIMARY KEY,
    display     TEXT NOT NULL,
    revision_id TEXT,
    catalog_id  TEXT,
    created     REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS organizer_plans (
    id        TEXT PRIMARY KEY,
    created   REAL NOT NULL,
    revision  TEXT,
    title     TEXT NOT NULL,
    status    TEXT NOT NULL,
    data      TEXT NOT NULL,
    result    TEXT
);
CREATE TABLE IF NOT EXISTS leak_tests (
    id      TEXT PRIMARY KEY,
    created REAL NOT NULL,
    data    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
);
CREATE TABLE IF NOT EXISTS frame_stars (
    path     TEXT PRIMARY KEY,
    size     INTEGER NOT NULL,
    data     TEXT,
    error    TEXT,
    measured REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS target_plans (
    id      TEXT PRIMARY KEY,
    data    TEXT NOT NULL,
    created REAL NOT NULL,
    updated REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS target_images (
    id       TEXT PRIMARY KEY,
    revision TEXT NOT NULL,
    file     TEXT NOT NULL,
    caption  TEXT,
    created  REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS target_images_revision ON target_images(revision);
CREATE TABLE IF NOT EXISTS plan_alerts (
    id        TEXT PRIMARY KEY,
    plan_id   TEXT NOT NULL,
    kind      TEXT NOT NULL,
    key       TEXT NOT NULL,
    title     TEXT NOT NULL,
    message   TEXT NOT NULL,
    created   REAL NOT NULL,
    read      REAL,
    ntfy_sent REAL,
    UNIQUE (plan_id, kind, key)
);
CREATE TABLE IF NOT EXISTS match_frames (
    path     TEXT PRIMARY KEY,
    size     INTEGER NOT NULL,
    data     BLOB,
    error    TEXT,
    measured REAL NOT NULL
);
"""


class HeaderCache:
    def __init__(self, db_path: Path):
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.executescript(SCHEMA)
        self._lock = threading.Lock()

    def load_all(self) -> dict[str, tuple[int, float, dict[str, Any] | None, str | None]]:
        with self._lock:
            rows = self._conn.execute("SELECT path, size, mtime, header, error FROM frames").fetchall()
        return {
            p: (s, m, json.loads(h) if h else None, e)
            for p, s, m, h, e in rows
        }

    def upsert(self, rows: Iterable[tuple[str, int, float, dict[str, Any] | None, str | None]]) -> None:
        payload = [(p, s, m, json.dumps(h) if h is not None else None, e) for p, s, m, h, e in rows]
        if not payload:
            return
        with self._lock, self._conn:
            self._conn.executemany(
                "INSERT INTO frames(path, size, mtime, header, error) VALUES (?,?,?,?,?) "
                "ON CONFLICT(path) DO UPDATE SET size=excluded.size, mtime=excluded.mtime, "
                "header=excluded.header, error=excluded.error",
                payload,
            )

    def forget(self, paths: Iterable[str]) -> None:
        """Drop cache rows for files that no longer exist (cache only; never the files)."""
        payload = [(p,) for p in paths]
        if not payload:
            return
        with self._lock, self._conn:
            self._conn.executemany("DELETE FROM frames WHERE path = ?", payload)

    def dismissals(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT key, kind, label, note, created FROM dismissals").fetchall()
        return {k: {"key": k, "kind": kind, "label": label, "note": note, "created": created} for k, kind, label, note, created in rows}

    def dismiss(self, key: str, kind: str, label: str | None, note: str | None) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO dismissals(key, kind, label, note, created) VALUES (?,?,?,?,?) "
                "ON CONFLICT(key) DO UPDATE SET label=excluded.label, note=excluded.note",
                (key, kind, label, note, time.time()),
            )

    def undismiss(self, key: str) -> bool:
        with self._lock, self._conn:
            return self._conn.execute("DELETE FROM dismissals WHERE key = ?", (key,)).rowcount > 0

    # ------------------------------------------------------------------ ignored sessions

    def ignored_sessions(self) -> set[tuple[str, str]]:
        """(revision id, session folder) of the nights left out of a target's totals and framing."""
        with self._lock:
            return {(r, s) for r, s in self._conn.execute("SELECT revision, session FROM ignored_sessions").fetchall()}

    def set_session_ignored(self, revision: str, session: str, ignored: bool) -> None:
        with self._lock, self._conn:
            if ignored:
                self._conn.execute("INSERT OR IGNORE INTO ignored_sessions(revision, session, created) VALUES (?,?,?)",
                                   (revision, session, time.time()))
            else:
                self._conn.execute("DELETE FROM ignored_sessions WHERE revision = ? AND session = ?", (revision, session))

    def rename_ignored_sessions(self, revision: str, renames: dict[str, str]) -> None:
        """After an organizer plan renamed session folders: the decision follows the folder."""
        with self._lock, self._conn:
            for old, new in renames.items():
                self._conn.execute("UPDATE OR IGNORE ignored_sessions SET session = ? WHERE revision = ? AND session = ?",
                                   (new, revision, old))

    def save_diagnostic(self, revision: str, session: str, duration: float, summary: dict, result: dict) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO diagnostics(revision, session, finished, duration, summary, result) VALUES (?,?,?,?,?,?) "
                "ON CONFLICT(revision, session) DO UPDATE SET finished=excluded.finished, duration=excluded.duration, "
                "summary=excluded.summary, result=excluded.result",
                (revision, session, time.time(), duration, json.dumps(summary), json.dumps(result)),
            )

    def update_diagnostic(self, revision: str, session: str, summary: dict, result: dict) -> bool:
        """Rewrite a stored result in place (the user's own decisions), keeping when it was analysed."""
        with self._lock, self._conn:
            return self._conn.execute(
                "UPDATE diagnostics SET summary = ?, result = ? WHERE revision = ? AND session = ?",
                (json.dumps(summary), json.dumps(result), revision, session),
            ).rowcount > 0

    def diagnostic_summaries(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT revision, session, finished, duration, summary FROM diagnostics").fetchall()
        return [
            {"revisionId": r, "session": s, "finished": f, "duration": d, "summary": json.loads(j)}
            for r, s, f, d, j in rows
        ]

    def diagnostic(self, revision: str, session: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT finished, duration, result FROM diagnostics WHERE revision = ? AND session = ?",
                (revision, session),
            ).fetchone()
        if not row:
            return None
        return {"finished": row[0], "duration": row[1], "result": json.loads(row[2])}

    def set_meta(self, key: str, value: str) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (key, value),
            )

    def get_meta(self, key: str) -> str | None:
        with self._lock:
            row = self._conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return row[0] if row else None

    def get_json(self, key: str) -> Any:
        raw = self.get_meta(key)
        return json.loads(raw) if raw else None

    def set_json(self, key: str, value: Any) -> None:
        self.set_meta(key, json.dumps(value))

    # ------------------------------------------------------------------ framing

    def frame_stars(self, paths: list[str]) -> dict[str, tuple[int, dict[str, Any] | None, str | None]]:
        """Measured star lists by frame path → (size measured at, stars, error)."""
        out: dict[str, tuple[int, dict[str, Any] | None, str | None]] = {}
        for i in range(0, len(paths), 500):
            chunk = paths[i:i + 500]
            with self._lock:
                rows = self._conn.execute(
                    f"SELECT path, size, data, error FROM frame_stars WHERE path IN ({','.join('?' * len(chunk))})", chunk
                ).fetchall()
            out.update({p: (s, json.loads(d) if d else None, e) for p, s, d, e in rows})
        return out

    def save_frame_stars(self, rows: list[tuple[str, int, dict[str, Any] | None, str | None]]) -> None:
        payload = [(p, s, json.dumps(d) if d is not None else None, e, time.time()) for p, s, d, e in rows]
        if not payload:
            return
        with self._lock, self._conn:
            self._conn.executemany(
                "INSERT INTO frame_stars(path, size, data, error, measured) VALUES (?,?,?,?,?) "
                "ON CONFLICT(path) DO UPDATE SET size=excluded.size, data=excluded.data, error=excluded.error, "
                "measured=excluded.measured",
                payload,
            )

    # ------------------------------------------------------------------ match

    def match_frames(self, keys: list[str]) -> dict[str, tuple[int, bytes | None, str | None]]:
        """Binned frames for Match by path (lights) or flat key → (size measured at, data, error)."""
        out: dict[str, tuple[int, bytes | None, str | None]] = {}
        for i in range(0, len(keys), 500):
            chunk = keys[i:i + 500]
            with self._lock:
                rows = self._conn.execute(
                    f"SELECT path, size, data, error FROM match_frames WHERE path IN ({','.join('?' * len(chunk))})", chunk
                ).fetchall()
            out.update({p: (s, d, e) for p, s, d, e in rows})
        return out

    def save_match_frames(self, rows: list[tuple[str, int, bytes | None, str | None]]) -> None:
        payload = [(p, s, d, e, time.time()) for p, s, d, e in rows]
        if not payload:
            return
        with self._lock, self._conn:
            self._conn.executemany(
                "INSERT INTO match_frames(path, size, data, error, measured) VALUES (?,?,?,?,?) "
                "ON CONFLICT(path) DO UPDATE SET size=excluded.size, data=excluded.data, error=excluded.error, "
                "measured=excluded.measured",
                payload,
            )

    # ------------------------------------------------------------------ planning

    def sites(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT id, data, created, updated FROM sites ORDER BY created").fetchall()
        return [{**json.loads(d), "id": i, "created": c, "updated": u} for i, d, c, u in rows]

    def save_site(self, site_id: str, data: dict[str, Any]) -> None:
        body = {k: v for k, v in data.items() if k not in ("id", "created", "updated")}
        now = time.time()
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO sites(id, data, created, updated) VALUES (?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated=excluded.updated",
                (site_id, json.dumps(body), now, now),
            )

    def delete_site(self, site_id: str) -> bool:
        """Removes a site record from the dashboard database (never touches the data root)."""
        with self._lock, self._conn:
            return self._conn.execute("DELETE FROM sites WHERE id = ?", (site_id,)).rowcount > 0

    def horizon_scans(self, site_id: str | None = None) -> list[dict[str, Any]]:
        """Horizon scans (Settings › Sites), newest first."""
        with self._lock:
            if site_id is None:
                rows = self._conn.execute("SELECT data FROM horizon_scans ORDER BY created DESC").fetchall()
            else:
                rows = self._conn.execute("SELECT data FROM horizon_scans WHERE site_id = ? ORDER BY created DESC",
                                          (site_id,)).fetchall()
        return [json.loads(d) for (d,) in rows]

    def horizon_scan(self, scan_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute("SELECT data FROM horizon_scans WHERE id = ?", (scan_id,)).fetchone()
        return json.loads(row[0]) if row else None

    def save_horizon_scan(self, scan_id: str, site_id: str, data: dict[str, Any]) -> None:
        now = time.time()
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO horizon_scans(id, site_id, data, created, updated) VALUES (?,?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated=excluded.updated",
                (scan_id, site_id, json.dumps(data), now, now),
            )

    def delete_horizon_scan(self, scan_id: str) -> bool:
        """Removes a scan record from the dashboard database (its tiles in var/ are removed by the caller)."""
        with self._lock, self._conn:
            return self._conn.execute("DELETE FROM horizon_scans WHERE id = ?", (scan_id,)).rowcount > 0

    def goals(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT revision, data FROM goals").fetchall()
        return {r: json.loads(d) for r, d in rows}

    def save_goals(self, revision: str, goals: dict[str, Any]) -> None:
        with self._lock, self._conn:
            if goals:
                self._conn.execute(
                    "INSERT INTO goals(revision, data, updated) VALUES (?,?,?) "
                    "ON CONFLICT(revision) DO UPDATE SET data=excluded.data, updated=excluded.updated",
                    (revision, json.dumps(goals), time.time()),
                )
            else:
                self._conn.execute("DELETE FROM goals WHERE revision = ?", (revision,))

    # ------------------------------------------------------------------ ingest

    def journal_add(self, rows: list[dict[str, Any]]) -> None:
        if not rows:
            return
        with self._lock, self._conn:
            self._conn.executemany(
                "INSERT INTO ingest_journal(ts, download_night, op, src, dst, size, revision, kind, filter, error) "
                "VALUES (:ts, :download_night, :op, :src, :dst, :size, :revision, :kind, :filter, :error)",
                rows,
            )

    def journal(self, download_night: str | None = None, limit: int = 5000) -> list[dict[str, Any]]:
        q = "SELECT id, ts, download_night, op, src, dst, size, revision, kind, filter, undone, error FROM ingest_journal"
        args: tuple = ()
        if download_night:
            q += " WHERE download_night = ?"
            args = (download_night,)
        q += " ORDER BY id DESC LIMIT ?"
        with self._lock:
            rows = self._conn.execute(q, args + (limit,)).fetchall()
        keys = ("id", "ts", "downloadNight", "op", "src", "dst", "size", "revision", "kind", "filter", "undone", "error")
        return [dict(zip(keys, r)) for r in rows]

    def journal_mark_undone(self, ids: list[int]) -> None:
        with self._lock, self._conn:
            self._conn.executemany("UPDATE ingest_journal SET undone = ? WHERE id = ?", [(time.time(), i) for i in ids])

    def object_map(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT object, display, revision_id, catalog_id, created FROM object_map").fetchall()
        return {o: {"object": d, "revisionId": r, "catalogId": c, "created": t} for o, d, r, c, t in rows}

    def map_object(self, display: str, revision_id: str | None, catalog_id: str | None) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO object_map(object, display, revision_id, catalog_id, created) VALUES (?,?,?,?,?) "
                "ON CONFLICT(object) DO UPDATE SET display=excluded.display, revision_id=excluded.revision_id, catalog_id=excluded.catalog_id",
                (display.casefold(), display, revision_id, catalog_id, time.time()),
            )

    def unmap_object(self, display: str) -> bool:
        """Forget a mapping row in the dashboard database (no files involved)."""
        with self._lock, self._conn:
            return self._conn.execute("DELETE FROM object_map WHERE object = ?", (display.casefold(),)).rowcount > 0

    # ------------------------------------------------------------------ organizer

    def save_plan(self, plan_id: str, revision: str | None, title: str, status: str, data: dict[str, Any], result: dict[str, Any] | None = None) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO organizer_plans(id, created, revision, title, status, data, result) VALUES (?,?,?,?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET status=excluded.status, data=excluded.data, result=excluded.result",
                (plan_id, time.time(), revision, title, status, json.dumps(data), json.dumps(result) if result is not None else None),
            )

    def plans(self, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, created, revision, title, status, data, result FROM organizer_plans ORDER BY created DESC LIMIT ?", (limit,)
            ).fetchall()
        return [
            {"id": i, "created": c, "revisionId": r, "title": t, "status": s, **json.loads(d), "result": json.loads(res) if res else None}
            for i, c, r, t, s, d, res in rows
        ]

    def plan(self, plan_id: str) -> dict[str, Any] | None:
        return next((p for p in self.plans(10000) if p["id"] == plan_id), None)

    # ------------------------------------------------------------------ light-leak tests

    def leak_tests(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT id, created, data FROM leak_tests ORDER BY created DESC").fetchall()
        return [{**json.loads(d), "id": i, "created": c} for i, c, d in rows]

    def leak_test(self, test_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute("SELECT created, data FROM leak_tests WHERE id = ?", (test_id,)).fetchone()
        return {**json.loads(row[1]), "id": test_id, "created": row[0]} if row else None

    def save_leak_test(self, test_id: str, data: dict[str, Any]) -> None:
        body = {k: v for k, v in data.items() if k not in ("id", "created")}
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO leak_tests(id, created, data) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
                (test_id, data.get("created") or time.time(), json.dumps(body)),
            )

    def delete_leak_test(self, test_id: str) -> bool:
        """Removes the test record from the dashboard database (the dark frames are never touched)."""
        with self._lock, self._conn:
            return self._conn.execute("DELETE FROM leak_tests WHERE id = ?", (test_id,)).rowcount > 0

    def remap_diagnostics(self, revision: str, moves: list[tuple[str, str]], session_renames: dict[str, str]) -> int:
        """After an organizer plan: point stored diagnostics at the frames' new paths and session names.

        `moves` are (src, dst) relative paths in the order they ran; each is applied as a
        path-prefix replacement. Only this dashboard database changes.
        """
        with self._lock:
            rows = self._conn.execute(
                "SELECT session, summary, result FROM diagnostics WHERE revision = ?", (revision,)
            ).fetchall()
        changed = 0
        for session, summary, result in rows:
            new_s, new_r = summary, result
            for src, dst in moves:
                new_s = new_s.replace(f'"{src}/', f'"{dst}/').replace(f'"{src}"', f'"{dst}"')
                new_r = new_r.replace(f'"{src}/', f'"{dst}/').replace(f'"{src}"', f'"{dst}"')
            new_session = session_renames.get(session, session)
            if (new_s, new_r, new_session) != (summary, result, session):
                with self._lock, self._conn:
                    self._conn.execute(
                        "UPDATE diagnostics SET session = ?, summary = ?, result = ? WHERE revision = ? AND session = ?",
                        (new_session, new_s, new_r, revision, session),
                    )
                changed += 1
        return changed

    # ------------------------------------------------------------------ target images (Library target page)

    def target_images(self, revision: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, file, caption FROM target_images WHERE revision = ? ORDER BY created, id", (revision,)
            ).fetchall()
        return [{"id": i, "file": f, "caption": c} for i, f, c in rows]

    def add_target_image(self, revision: str, img_id: str, file: str, caption: str | None) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO target_images(id, revision, file, caption, created) VALUES (?,?,?,?,?)",
                (img_id, revision, file, caption, time.time()),
            )

    def caption_target_image(self, revision: str, img_id: str, caption: str | None) -> bool:
        with self._lock, self._conn:
            return self._conn.execute(
                "UPDATE target_images SET caption = ? WHERE id = ? AND revision = ?", (caption, img_id, revision)
            ).rowcount > 0

    def delete_target_image(self, revision: str, img_id: str) -> str | None:
        """Forgets the image; returns its file name (the caller removes the file in var/)."""
        with self._lock, self._conn:
            row = self._conn.execute("SELECT file FROM target_images WHERE id = ? AND revision = ?", (img_id, revision)).fetchone()
            if row:
                self._conn.execute("DELETE FROM target_images WHERE id = ?", (img_id,))
        return row[0] if row else None

    # ------------------------------------------------------------------ target plans (Planning → Plans)

    def target_plans(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT id, data, created, updated FROM target_plans ORDER BY created").fetchall()
        return [{**json.loads(d), "id": i, "created": c, "updated": u} for i, d, c, u in rows]

    def target_plan(self, plan_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute("SELECT data, created, updated FROM target_plans WHERE id = ?", (plan_id,)).fetchone()
        return {**json.loads(row[0]), "id": plan_id, "created": row[1], "updated": row[2]} if row else None

    def save_target_plan(self, plan_id: str, data: dict[str, Any]) -> None:
        body = {k: v for k, v in data.items() if k not in ("id", "created", "updated")}
        now = time.time()
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT INTO target_plans(id, data, created, updated) VALUES (?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated=excluded.updated",
                (plan_id, json.dumps(body), now, now),
            )

    def delete_target_plan(self, plan_id: str) -> bool:
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM plan_alerts WHERE plan_id = ?", (plan_id,))
            return self._conn.execute("DELETE FROM target_plans WHERE id = ?", (plan_id,)).rowcount > 0

    def raise_plan_alert(self, alert_id: str, plan_id: str, kind: str, key: str, title: str, message: str) -> bool:
        """Records an alert once per (plan, kind, key); False when it was already raised."""
        with self._lock, self._conn:
            return self._conn.execute(
                "INSERT OR IGNORE INTO plan_alerts(id, plan_id, kind, key, title, message, created) VALUES (?,?,?,?,?,?,?)",
                (alert_id, plan_id, kind, key, title, message, time.time()),
            ).rowcount > 0

    def plan_alerts(self, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, plan_id, kind, key, title, message, created, read, ntfy_sent FROM plan_alerts "
                "ORDER BY created DESC LIMIT ?", (limit,)
            ).fetchall()
        return [
            {"id": i, "planId": p, "kind": k, "key": key, "title": t, "message": m, "created": c, "read": r, "ntfySent": n}
            for i, p, k, key, t, m, c, r, n in rows
        ]

    def mark_plan_alerts(self, ids: list[str], field: str) -> int:
        if field not in ("read", "ntfy_sent") or not ids:
            return 0
        with self._lock, self._conn:
            return self._conn.execute(
                f"UPDATE plan_alerts SET {field} = ? WHERE {field} IS NULL AND id IN ({','.join('?' * len(ids))})",
                (time.time(), *ids),
            ).rowcount
