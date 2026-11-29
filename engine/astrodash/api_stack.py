"""Stack preview (Library › target): stack.py computes, this plans, runs and serves.

One stack per revision and mosaic panel, built on demand (a button: it reads every kept light once),
in the background, one at a time. What goes in: the kept lights of the nights not left out of the
target — the Library's, minus what the night's Diagnostics rejected (your decisions applied) — each
with its night's flats for its filter (or the nearest night's, said so).

Files, all in var/stacks/<hash of the revision id>/<panel>/: ref_<filter>.npy (a filter's reference
image), flat_<key>.npy (a night's master flat), night_<filter>_<key>.npz (a night's partial). Their
list, the reference frame and the numbers per night are in the dashboard database
(`stack:<revision>:<panel>`). A night whose lights or flats changed is stacked again; new nights are
added; Discard removes that folder's own files (names checked). Nothing is written anywhere else.
"""

from __future__ import annotations

import hashlib
import io
import logging
import math
import os
import re
import statistics
import threading
import time
from collections import Counter, OrderedDict, defaultdict
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from pathlib import Path
from typing import Any, Callable

import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

from . import framing, stack
from .diagnostics import overrides
from .planning import bias_pedestal

log = logging.getLogger(__name__)

FORMAT = 1
# Bumped whenever a view is drawn differently (crop, colours): it is part of the stamp the page puts in the image
# address, so the browser never shows a view it kept from before (it may keep one a day).
RENDER_VERSION = 3
FLATS = 12               # flats per night and filter
STAR_SAMPLE = 12         # lights measured for stars when none are known, to pick the reference frame
RENDERS = 40             # rendered views kept in memory
STACK_FILE = re.compile(r"(ref_[0-9a-f]{8}|flat_[0-9a-f]{16}|night_[0-9a-f]{8}_[0-9a-f]{16})(\.tmp)?\.(npy|npz)")


class BuildBody(BaseModel):
    panel: str | None = Field(default=None, max_length=20)
    rebuild: bool = False


def _h(text: str, n: int) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:n]


def _spread(items: list, n: int) -> list:
    if len(items) <= n:
        return list(items)
    step = len(items) / n
    return [items[int(i * step + step / 2)] for i in range(n)]


def _workers(cfg) -> int:
    return cfg.diagnostics_workers or max(1, min(8, (os.cpu_count() or 2) - 1))


class StackService:
    def __init__(self, cfg, cache, library: Callable[[], Any]):
        self.cfg = cfg
        self.cache = cache
        self._library = library
        self.root: Path = cfg.db_path.parent / "stacks"
        self._lock = threading.Lock()
        self._index: tuple[Any, dict] | None = None
        self._verdicts: dict[tuple[str, str], tuple[tuple, tuple[set[str], dict[str, float]]]] = {}
        self._renders: OrderedDict[tuple, bytes] = OrderedDict()
        self._analyses: dict[tuple, dict[str, Any]] = {}
        self._crops: dict[tuple, tuple[int, int, int, int]] = {}
        self._stretches: dict[tuple, dict[str, float]] = {}
        self._cv = threading.Condition()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._seq = 0
        threading.Thread(target=self._loop, name="stack", daemon=True).start()

    # ------------------------------------------------------------------ places

    @staticmethod
    def _key(rev_id: str, panel: str | None) -> str:
        return f"stack:{rev_id}:{panel or ''}"

    def _dir(self, rev_id: str, panel: str | None) -> Path:
        # Hashes and a checked panel number: nothing from a request reaches the path as such.
        return self.root / _h(rev_id, 16) / (f"panel-{int(panel)}" if panel else "all")

    def manifest(self, rev_id: str, panel: str | None) -> dict[str, Any] | None:
        m = self.cache.get_json(self._key(rev_id, panel))
        return m if m and m.get("format") == FORMAT else None

    def _save_manifest(self, rev_id: str, panel: str | None, m: dict[str, Any] | None) -> None:
        self.cache.set_json(self._key(rev_id, panel), m)

    # ------------------------------------------------------------------ what goes in

    def _lights_index(self, lib) -> dict[tuple[str, str], dict[str | None, list]]:
        with self._lock:
            if self._index and self._index[0] is lib:
                return self._index[1]
        idx: dict[tuple[str, str], dict[str | None, list]] = defaultdict(lambda: defaultdict(list))
        for f in lib.ok_lights:
            if f.target_folder and f.session_folder:
                idx[(f.target_folder, f.session_folder)][f.location.panel if f.location else None].append(f)
        for by_panel in idx.values():
            for fs in by_panel.values():
                fs.sort(key=lambda f: (f.time_utc is None, f.time_utc.timestamp() if f.time_utc else 0, f.path))
        with self._lock:
            self._index = (lib, idx)
        return idx

    def _stamps(self) -> dict[tuple[str, str], tuple]:
        return {(r["revisionId"], r["session"]): (r["finished"], repr(r["summary"])) for r in self.cache.diagnostic_summaries()}

    def _diagnosed(self, rev_id: str, session: str, stamps: dict[tuple[str, str], tuple]) -> tuple[set[str], dict[str, float]]:
        """(lights the night's Diagnostics rejected, your decisions applied; astro-eval's score per light), by
        data-root-relative path; empty for a night not analysed."""
        stamp = stamps.get((rev_id, session))
        if stamp is None:
            return set(), {}
        with self._lock:
            got = self._verdicts.get((rev_id, session))
        if got and got[0] == stamp:
            return got[1]
        stored = self.cache.diagnostic(rev_id, session)
        out: tuple[set[str], dict[str, float]] = (set(), {})
        if stored:
            result = overrides.apply(stored["result"])
            frames = [fr for g in result.get("lights", []) for fr in g.get("frames", [])]
            out = ({fr["path"] for fr in frames if fr.get("rejected")},
                   {fr["path"]: float(fr["score"]) for fr in frames if isinstance(fr.get("score"), (int, float))})
        with self._lock:
            self._verdicts[(rev_id, session)] = (stamp, out)
        return out

    def _pedestal(self, lib, instrume, readout, gain, offset, cache: dict) -> float | None:
        key = (instrume, readout, gain, offset)
        if key not in cache:
            ped = bias_pedestal(self.cache, lib.library_frames, instrume, readout, gain, offset, self.cfg.min_bias_exposure_s)
            cache[key] = ped["adu"] if ped else None
        return cache[key]

    def _flat_pedestal(self, lib, f, cache: dict) -> float:
        """A flat's bias level: at its own settings, else (your workflow) the gain-ignoring readout's, else 0."""
        got = self._pedestal(lib, f.instrume, f.readout, f.gain, f.offset, cache)
        for r in self.cfg.gain_ignored_readouts:
            if got is not None:
                break
            got = self._pedestal(lib, f.instrume, r, None, None, cache)
        return float(got or 0.0)

    def _plan(self, lib, rev: dict[str, Any], panel: str | None) -> dict[str, Any]:
        idx = self._lights_index(lib)
        stamps = self._stamps()
        peds: dict[tuple, float | None] = {}
        nights: dict[str, dict[str, Any]] = {}
        flats: dict[str, dict[str, Any]] = {}
        no_pedestal = 0
        flats_by_night: dict[str, dict[str, list]] = {}
        for s in rev["sessions"]:
            per: dict[str, list] = {}
            for (tf, sf, filt), fs in lib.session_flats.items():
                if tf == rev["folder"] and sf == s["folder"] and fs:
                    per[filt or "?"] = sorted(fs, key=lambda f: f.path)
            flats_by_night[s["folder"]] = per
        dates = {s["folder"]: s["date"] for s in rev["sessions"]}
        for s in rev["sessions"]:
            if s.get("ignored"):
                continue
            frames = idx.get((rev["folder"], s["folder"]), {}).get(panel, [])
            if not frames:
                continue
            rejected, scores = self._diagnosed(rev["id"], s["folder"], stamps)
            by_filter: dict[str, list[dict[str, Any]]] = defaultdict(list)
            for f in frames:
                rel = self.cfg.rel_path(f.path)
                if rel in rejected or not f.exposure:
                    continue
                gi = self.cfg.gain_ignored(f.readout)
                ped = self._pedestal(lib, f.instrume, f.readout, None if gi else f.header.get("GAIN"),
                                     None if gi else f.header.get("OFFSET"), peds)
                if ped is None:
                    no_pedestal += 1
                by_filter[f.filter or "?"].append({
                    "path": f.path, "rel": rel, "size": f.size, "exposure": float(f.exposure),
                    "xbin": f.binning or 1, "pedestal": float(ped or 0.0), "score": scores.get(rel),
                })
            entry = {"date": s["date"], "filters": {}}
            for filt, lights in by_filter.items():
                own = flats_by_night[s["folder"]].get(filt)
                donor = s["folder"] if own else None
                if not own:   # the nearest night with flats in that filter (borrowed)
                    others = [(o, fl[filt]) for o, fl in flats_by_night.items() if fl.get(filt) and dates.get(o) and s["date"]]
                    if others:
                        donor, own = min(others, key=lambda x: abs(_days(dates[x[0]], s["date"])))
                fkey = None
                if own:
                    picked = _spread(own, FLATS)
                    fped = self._flat_pedestal(lib, picked[0], peds)
                    paths = [f.path for f in picked]
                    fkey = _h("|".join(paths) + f"|{fped}", 16)
                    flats[fkey] = {"paths": paths, "pedestal": fped}
                sig = _h(f"{FORMAT}|{fkey}|" + "|".join(f"{x['rel']}:{x['size']}:{x['pedestal']}" for x in lights), 16)
                entry["filters"][filt] = {"lights": lights, "flat": fkey, "flatFrom": donor if donor != s["folder"] else None,
                                          "signature": sig}
            if entry["filters"]:
                nights[s["folder"]] = entry
        return {"nights": nights, "flats": flats, "noPedestal": no_pedestal}

    # ------------------------------------------------------------------ jobs

    def build(self, rev_id: str, panel: str | None, rebuild: bool) -> dict[str, Any]:
        key = f"{rev_id}|{panel or ''}"
        with self._cv:
            job = self._jobs.get(key)
            if job and job["status"] in ("queued", "running"):
                job["rebuild"] = job["rebuild"] or rebuild
                return self._view(job)
            self._seq += 1
            job = {"key": key, "rev": rev_id, "panel": panel, "rebuild": rebuild, "status": "queued", "seq": self._seq,
                   "phase": "queued", "done": 0, "total": 0, "error": None, "finished": None}
            self._jobs[key] = job
            self._cv.notify()
            return self._view(job)

    @staticmethod
    def _view(job: dict[str, Any] | None) -> dict[str, Any] | None:
        return {k: job[k] for k in ("status", "phase", "done", "total", "error")} if job else None

    def job(self, rev_id: str, panel: str | None) -> dict[str, Any] | None:
        with self._cv:
            return self._view(self._jobs.get(f"{rev_id}|{panel or ''}"))

    def _loop(self) -> None:
        while True:
            with self._cv:
                while not (queued := [j for j in self._jobs.values() if j["status"] == "queued"]):
                    self._cv.wait()
                job = min(queued, key=lambda j: j["seq"])
                job["status"] = "running"
            try:
                self._run(job)
                job["status"], job["phase"] = "done", "done"
            except Exception as exc:  # noqa: BLE001 — reported on the target page; Build tries again
                log.exception("stack job %s failed", job["key"])
                job["status"], job["error"] = "failed", f"{type(exc).__name__}: {exc}"
            job["finished"] = time.time()

    def _run(self, job: dict[str, Any]) -> None:
        lib = self._library()
        rev = lib.revisions.get(job["rev"]) if lib else None
        if rev is None:
            raise ValueError("no such target revision")
        panel = job["panel"]
        plan = self._plan(lib, rev, panel)
        if not plan["nights"]:
            raise ValueError("no kept lights to stack")
        out_dir = self._dir(rev["id"], panel)
        out_dir.mkdir(parents=True, exist_ok=True)
        m = None if job["rebuild"] else self.manifest(rev["id"], panel)
        lights = [x | {"filter": f, "night": n}
                  for n, e in sorted(plan["nights"].items(), key=lambda kv: kv[1]["date"] or "")
                  for f, fe in e["filters"].items() for x in fe["lights"]]
        size_of = {x["path"]: x["size"] for x in lights}
        known = self.cache.frame_stars(list(size_of))
        stars_of = {p: d for p, (size, d, _) in known.items() if d and size == size_of.get(p)}

        def progress(phase: str, done: int, total: int) -> None:
            job["phase"], job["done"], job["total"] = phase, done, total

        with ProcessPoolExecutor(max_workers=_workers(self.cfg)) as pool:
            # The reference frame: the light with the most stars (the lists stop at the brightest 150, so astro-eval's
            # score breaks ties where the night was analysed); kept from build to build unless it left the stack.
            in_plan = {x["rel"] for x in lights}
            if m is None or m["reference"]["rel"] not in in_plan:
                if not stars_of:
                    progress("stars", 0, 0)
                    sample = _spread(lights, STAR_SAMPLE)
                    rows = []
                    for p, data, err in pool.map(framing.measure, [x["path"] for x in sample]):
                        rows.append((p, size_of[p], data, err))
                        if data:
                            stars_of[p] = data
                    self.cache.save_frame_stars(rows)
                if not stars_of:
                    raise ValueError("no stars found in the lights")
                score_of = {x["path"]: x["score"] or 0.0 for x in lights}
                ref_path = max(stars_of, key=lambda p: (len(stars_of[p]["xy"]), score_of.get(p, 0.0)))
                ref_light = next(x for x in lights if x["path"] == ref_path)
                from .preview import _load

                h, w = _load(Path(ref_path)).shape
                b = stack.bin_factor(w, h)
                ref_stars = stars_of[ref_path]
                xbin = int(ref_light["xbin"] or 1)
                sensor_xy = np.asarray(ref_stars["xy"], dtype=np.float64).reshape(-1, 2)
                raw_xy = (sensor_xy - (xbin - 1) / 2) / xbin
                m = {"format": FORMAT, "revisionId": rev["id"], "panel": panel, "bin": b, "rawShape": [h, w],
                     "shape": [h // b, w // b], "xbin": xbin,
                     "reference": {"rel": ref_light["rel"], "path": ref_path, "filter": ref_light["filter"],
                                   "night": ref_light["night"], "stars": len(ref_stars["xy"]), "starsData": ref_stars},
                     "refXY": np.round(stack.to_stack_px(raw_xy, b), 2).tolist(), "filters": {}, "created": time.time()}
            b = m["bin"]
            shape = tuple(m["shape"])
            ref_stars = m["reference"]["starsData"]

            # What this build does: a filter without its reference image is stacked again whole; otherwise only its
            # nights that are new, or whose lights or flat changed.
            filters = sorted({x["filter"] for x in lights})
            m["filters"] = {f: v for f, v in m["filters"].items() if f in filters}
            fresh: set[str] = set()
            for filt in filters:
                fm = m["filters"].get(filt)
                if fm is None or not (out_dir / fm["reference"]).is_file():
                    fresh.add(filt)
                    m["filters"].pop(filt, None)
                    continue
                fm["nights"] = {n: v for n, v in fm["nights"].items()
                                if n in plan["nights"] and filt in plan["nights"][n]["filters"]
                                and v.get("signature") == plan["nights"][n]["filters"][filt]["signature"]
                                and (not v.get("file") or (out_dir / v["file"]).is_file())}
            todo = [x for x in lights if x["filter"] in fresh or x["night"] not in m["filters"][x["filter"]]["nights"]]

            # Master flats of those nights only, binned like the lights; they are dropped once the build is done.
            keys = {k for x in todo if (k := plan["nights"][x["night"]]["filters"][x["filter"]]["flat"])}
            need = {k: plan["flats"][k] for k in keys if not (out_dir / f"flat_{k}.npy").is_file()}
            progress("flats", 0, len(need))
            for i, (key, arr, err) in enumerate(pool.map(stack.master_flat, [{"key": k, "bin": b, **v} for k, v in need.items()]), 1):
                if arr is not None:   # ~1.0 everywhere: half precision is 0.05 %
                    _save_npy(out_dir, f"flat_{key}.npy", arr.astype(np.float16))
                else:
                    log.info("stack: flat %s: %s", key, err)
                progress("flats", i, len(need))

            def task(x: dict[str, Any], mode: str, fm: dict[str, Any] | None = None) -> dict[str, Any]:
                fe = plan["nights"][x["night"]]["filters"][x["filter"]]
                flat = out_dir / f"flat_{fe['flat']}.npy" if fe["flat"] else None
                t = {"path": x["path"], "size": x["size"], "rawShape": m["rawShape"], "xbin": x["xbin"],
                     "stars": stars_of.get(x["path"]), "refStars": ref_stars, "bin": b, "shape": list(shape),
                     "pedestal": x["pedestal"], "flat": str(flat) if flat and flat.is_file() else None, "mode": mode}
                if fm:
                    t.update(reference=str(out_dir / fm["reference"]), refXY=m["refXY"], refNoise=fm["refNoise"],
                             refLevel=fm["refLevel"], unit=fm["unit"])
                return t

            new_stars: list[tuple[str, int, dict | None, str | None]] = []

            def note_stars(r: dict[str, Any]) -> None:
                if r.get("stars"):
                    stars_of[r["path"]] = r["stars"]
                    new_stars.append((r["path"], r["size"], r["stars"], None))
                if len(new_stars) >= 25:
                    self.cache.save_frame_stars(new_stars)
                    new_stars.clear()

            # Reference images: a dozen lights of the filter spread over its nights.
            for filt in sorted(fresh):
                progress(f"reference {filt}", 0, 0)
                pick = _spread([x for x in lights if x["filter"] == filt], stack.REF_FRAMES)
                got = [r for r in pool.map(stack.process, [task(x, "warp") for x in pick]) if r["image"] is not None]
                for r in got:
                    note_stars(r)
                if not got:
                    log.info("stack: no registered light for the %s reference", filt)
                    continue
                xy = np.asarray(m["refXY"], dtype=np.float64).reshape(-1, 2)
                ref = stack.reference([r["image"] for r in got], [r["noise"] for r in got], xy)
                fh = _h(filt, 8)
                _save_npy(out_dir, f"ref_{fh}.npy", ref["image"])
                m["filters"][filt] = {"reference": f"ref_{fh}.npy", "refNoise": ref["noise"], "refLevel": ref["level"],
                                      "unit": ref["unit"], "refFrames": ref["frames"], "nights": {}}
                del got, ref
            todo = [x for x in todo if x["filter"] in m["filters"]]
            self._stack_nights(pool, todo, m, plan, out_dir, task, note_stars, progress, rev["id"], panel)
            if new_stars:
                self.cache.save_frame_stars(new_stars)

        m["noPedestal"] = plan["noPedestal"]
        m["built"] = time.time()
        m["stamp"] = _h(f"{m['built']}|{rev['id']}|{panel}", 12)
        keep = {fm["reference"] for fm in m["filters"].values()}   # flats go: a changed night reads its own again
        keep |= {v["file"] for fm in m["filters"].values() for v in fm["nights"].values() if v.get("file")}
        _remove_files(out_dir, keep)
        m["bytes"] = sum(p.stat().st_size for p in out_dir.iterdir() if p.is_file())
        self._save_manifest(rev["id"], panel, m)

    def _stack_nights(self, pool, todo, m, plan, out_dir, task, note_stars, progress, rev_id, panel) -> None:
        """Stack the lights of the nights to do, a night and filter at a time, keeping a few frames in flight."""
        groups: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
        for x in todo:
            groups[(x["night"], x["filter"])].append(x)
        acc: dict[tuple[str, str], dict[str, Any]] = {}
        left = {k: len(v) for k, v in groups.items()}
        queue = [x for k in groups for x in groups[k]]
        total, done = len(queue), 0
        progress("stacking", 0, total)
        inflight: dict[Any, tuple[str, str]] = {}
        window = 2 * _workers(self.cfg)
        it = iter(queue)

        def submit_more() -> None:
            while len(inflight) < window:
                x = next(it, None)
                if x is None:
                    return
                fm = m["filters"][x["filter"]]
                inflight[pool.submit(stack.process, task(x, "stack", fm))] = (x["night"], x["filter"])

        submit_more()
        while inflight:
            finished, _ = wait(list(inflight), return_when=FIRST_COMPLETED)
            for fut in finished:
                key = inflight.pop(fut)
                r = fut.result()
                note_stars(r)
                a = acc.setdefault(key, {"S": None, "W": None, "rows": [], "failed": []})
                if r["image"] is not None and r["weight"] > 0:
                    x = r["image"]
                    ok = np.isfinite(x)
                    w = np.float32(r["weight"])
                    if a["S"] is None:
                        a["S"] = np.zeros(x.shape, np.float32)
                        a["W"] = np.zeros(x.shape, np.float32)
                    a["S"][ok] += w * x[ok]
                    a["W"][ok] += w
                    exp = next(y["exposure"] for y in groups[key] if y["path"] == r["path"])
                    a["rows"].append({"w": r["weight"], "s": r["scale"], "g": r["gradient"], "rej": r["rejected"],
                                      "how": r["how"], "exp": exp})
                else:
                    a["failed"].append({"file": Path(r["path"]).name, "error": r["error"] or "no weight"})
                done += 1
                left[key] -= 1
                progress("stacking", done, total)
                if left[key] == 0:
                    self._finish_night(key, acc.pop(key), m, plan, out_dir)
                    self._save_manifest(rev_id, panel, m)     # durable night by night
            submit_more()

    def _finish_night(self, key: tuple[str, str], a: dict[str, Any], m, plan, out_dir: Path) -> None:
        night, filt = key
        fm = m["filters"][filt]
        fe = plan["nights"][night]["filters"][filt]
        rows = a["rows"]
        info: dict[str, Any] = {
            "date": plan["nights"][night]["date"], "signature": fe["signature"], "frames": len(fe["lights"]),
            "used": len(rows), "failed": a["failed"][:10], "failedCount": len(a["failed"]),
            "seconds": sum(r["exp"] for r in rows), "weight": round(sum(r["w"] for r in rows), 4),
            "scale": round(statistics.median(r["s"] for r in rows), 3) if rows else None,
            "gradient": round(statistics.median(r["g"] for r in rows), 2) if rows else None,
            "rejected": round(statistics.median(r["rej"] for r in rows), 4) if rows else None,
            "scaleFrom": dict(Counter(r["how"] for r in rows)), "flat": bool(fe["flat"]), "flatFrom": fe["flatFrom"],
            "file": None,
        }
        if a["S"] is not None:
            with np.errstate(invalid="ignore", divide="ignore"):
                mean = np.where(a["W"] > 0, a["S"] / a["W"], np.nan)
            m16, w16 = stack.pack(mean, a["W"], fm["refLevel"])
            name = f"night_{_h(filt, 8)}_{_h(night + fe['signature'], 16)}.npz"
            _save_npz(out_dir, name, m16, w16)
            info["file"] = name
        fm["nights"][night] = info

    # ------------------------------------------------------------------ views

    def status(self, rev_id: str, panel: str | None) -> dict[str, Any] | None:
        lib = self._library()
        rev = lib.revisions.get(rev_id) if lib else None
        if rev is None or (panel and panel not in rev["panels"]):
            return None
        plan = self._plan(lib, rev, panel)
        m = self.manifest(rev_id, panel)
        job = self.job(rev_id, panel)
        planned = {(n, f): fe["signature"] for n, e in plan["nights"].items() for f, fe in e["filters"].items()}
        out: dict[str, Any] = {
            "revisionId": rev_id, "panel": panel, "panels": rev["panels"], "job": job,
            "planned": {"nights": len(plan["nights"]), "lights": sum(len(fe["lights"]) for e in plan["nights"].values() for fe in e["filters"].values()),
                        "seconds": sum(x["exposure"] for e in plan["nights"].values() for fe in e["filters"].values() for x in fe["lights"])},
            "built": None,
        }
        if not m:
            return out
        stacked = {(n, f): v.get("signature") for f, fm in m["filters"].items() for n, v in fm["nights"].items()}
        new = sorted({n for (n, f) in planned if (n, f) not in stacked})
        changed = sorted({n for k, sig in planned.items() if k in stacked and stacked[k] != sig for n in [k[0]]})
        gone = sorted({n for k in stacked if k not in planned for n in [k[0]]})
        filters = []
        for f, fm in m["filters"].items():
            nights = sorted(({"folder": n, **{k: v for k, v in info.items() if k not in ("signature", "file")}}
                             for n, info in fm["nights"].items()), key=lambda x: x["date"] or "")
            filters.append({"filter": f, "nights": nights, "refFrames": fm["refFrames"],
                            "frames": sum(x["used"] for x in nights), "seconds": sum(x["seconds"] for x in nights)})
        from .library import filter_sort_key

        filters.sort(key=lambda x: filter_sort_key(x["filter"]))
        names = [x["filter"] for x in filters if any(n["used"] for n in x["nights"])]
        out["built"] = {
            "at": m.get("built"), "stamp": f"{m['stamp']}.r{RENDER_VERSION}" if m.get("stamp") else None, "bin": m["bin"], "shape": m["shape"], "bytes": m.get("bytes"),
            "reference": {k: m["reference"][k] for k in ("rel", "filter", "night", "stars")},
            "filters": filters, "views": stack.views(names), "noPedestal": m.get("noPedestal", 0),
            "dates": sorted({n["date"] for x in filters for n in x["nights"] if n["date"] and n["used"]}),
            "outdated": {"new": new, "changed": changed, "gone": gone},
        }
        return out

    def _channels(self, m: dict[str, Any], names: list[str], upto: str | None, without: str | None
                  ) -> tuple[dict[str, np.ndarray], dict[str, np.ndarray]]:
        out_dir = self._dir(m["revisionId"], m["panel"])
        imgs, weights = {}, {}
        for f in names:
            fm = m["filters"].get(f)
            if fm is None:
                raise KeyError(f)
            parts = []
            for n, info in fm["nights"].items():
                if not info.get("file") or n == without or (upto and info["date"] and info["date"] > upto):
                    continue
                with np.load(out_dir / info["file"]) as z:
                    parts.append((z["arr_0"], z["arr_1"]))
            if not parts:
                raise LookupError(f"no {f} up to that night")
            img, w = stack.combine(parts)
            imgs[f], weights[f] = img + np.float32(fm["refLevel"]), w
        return imgs, weights

    def crop(self, m: dict[str, Any]) -> tuple[int, int, int, int]:
        """(top, bottom, left, right): one crop for every view of the stack, whatever the filter and the nights: the part
        each set of nights the slider can show (the first night, the first two, …, all) covers well, in every filter. A crop
        that followed the nights shown would move the stars by a pixel or ten as the slider moves."""
        key = (m["revisionId"], m["panel"], m.get("stamp"))
        with self._lock:
            if key in self._crops:
                return self._crops[key]
        out_dir = self._dir(m["revisionId"], m["panel"])
        boxes = []
        for fm in m["filters"].values():
            W = None
            for _, v in sorted(((n, v) for n, v in fm["nights"].items() if v.get("file")), key=lambda kv: kv[1]["date"] or ""):
                with np.load(out_dir / v["file"]) as z:
                    w = z["arr_1"].astype(np.float32)
                W = w if W is None else W + w
                boxes.append(stack.crop_box(W))
        H, Wd = m["shape"]
        box = (max((x[0] for x in boxes), default=0), min((x[1] for x in boxes), default=H),
               max((x[2] for x in boxes), default=0), min((x[3] for x in boxes), default=Wd))
        if box[1] - box[0] < 64 or box[3] - box[2] < 64:      # nights framed far apart: the whole stack's own crop
            box = boxes[-1] if boxes else (0, H, 0, Wd)
        with self._lock:
            self._crops[key] = box
        return box

    def _display(self, m: dict[str, Any], f: str, upto: str | None, without: str | None, gradient: bool) -> np.ndarray:
        """One filter's stack as the view shows it: the nights chosen, the common crop, gaps filled with sky, and the
        gradient taken off when asked."""
        imgs, _ = self._channels(m, [f], upto, without)
        t, b, l, r = self.crop(m)
        c = imgs[f][t:b, l:r]
        if not np.isfinite(c).all():      # a corner only the night left out covered: sky, not black
            c = np.where(np.isfinite(c), c, np.float32(np.nanmedian(c)))
        return stack.remove_background(c)[0] if gradient else c

    def stretch(self, m: dict[str, Any], f: str, gradient: bool) -> dict[str, float]:
        """A filter's display stretch, from its whole stack, used at every slider position and without every night: the
        same mapping, so a deeper stack shows less noise and more faint detail, not a brighter picture."""
        key = (m["revisionId"], m["panel"], m.get("stamp"), f, gradient)
        with self._lock:
            if key in self._stretches:
                return self._stretches[key]
        p = stack.stretch_params(self._display(m, f, None, None, gradient))
        with self._lock:
            self._stretches[key] = p
        return p

    def image(self, rev_id: str, panel: str | None, view: str, upto: str | None, without: str | None,
              gradient: bool, width: int | None) -> bytes:
        m = self.manifest(rev_id, panel)
        if not m:
            raise LookupError("no stack yet")
        key = (rev_id, panel, m.get("stamp"), view, upto, without, gradient, width)
        with self._lock:
            if key in self._renders:
                self._renders.move_to_end(key)
                return self._renders[key]
        names = [view] if view in m["filters"] else sorted(set(stack.PALETTES.get("RGB" if view == "LRGB" else view, ()))) + (["L"] if view == "LRGB" else [])
        if not names:
            raise KeyError(view)
        chans = {f: self._display(m, f, upto, without, gradient) for f in names}
        pixels = stack.render(chans, view, {f: self.stretch(m, f, gradient) for f in names})
        from PIL import Image

        im = Image.fromarray(pixels)
        if width and width < im.width:
            im = im.resize((width, max(1, round(im.height * width / im.width))), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=90)
        data = buf.getvalue()
        with self._lock:
            self._renders[key] = data
            while len(self._renders) > RENDERS:
                self._renders.popitem(last=False)
        return data

    def analysis(self, rev_id: str, panel: str | None) -> dict[str, Any] | None:
        """Per filter: the background noise as nights add up (against √t), what each night does to it, and the
        gradient the display takes off."""
        m = self.manifest(rev_id, panel)
        if not m:
            return None
        key = (rev_id, panel, m.get("stamp"))
        with self._lock:
            if key in self._analyses:
                return self._analyses[key]
        out_dir = self._dir(rev_id, panel)
        result: dict[str, Any] = {"filters": {}}
        for f, fm in m["filters"].items():
            nights = sorted(((n, v) for n, v in fm["nights"].items() if v.get("file")), key=lambda kv: kv[1]["date"] or "")
            if not nights:
                continue
            parts = []
            for _, v in nights:
                with np.load(out_dir / v["file"]) as z:
                    parts.append((z["arr_0"], z["arr_1"]))
            total, W = stack.combine(parts)
            t, b, l, r = self.crop(m)
            ref = np.load(out_dir / fm["reference"])
            inside = np.zeros(W.shape, bool)
            inside[t:b, l:r] = True
            with np.errstate(invalid="ignore"):
                mask = inside & np.isfinite(ref) & (ref <= np.nanmedian(ref[inside]))
            noise_all = stack.pixel_noise(total, mask)
            curve, S, Wc, hours = [], None, None, 0.0
            for (n, v), (m16, w16) in zip(nights, parts):
                w = w16.astype(np.float32)
                mw = m16.astype(np.float32) * w
                S = mw if S is None else S + mw
                Wc = w if Wc is None else Wc + w
                hours += v["seconds"] / 3600
                with np.errstate(invalid="ignore", divide="ignore"):
                    img = np.where(Wc > 0, S / Wc, np.nan)
                curve.append({"folder": n, "date": v["date"], "hours": round(hours, 3), "noise": stack.pixel_noise(img, mask)})
            first = curve[0]["noise"]
            for c in curve:
                c["relative"] = round(c["noise"] / first, 4) if first and math.isfinite(c["noise"]) else None
                c["noise"] = round(c["noise"], 4) if math.isfinite(c["noise"]) else None
            contributions = []
            wsum = sum(v["weight"] for _, v in nights)
            Sall = sum(p[0].astype(np.float32) * p[1].astype(np.float32) for p in parts)
            for (n, v), (m16, w16) in zip(nights, parts):
                if len(nights) < 2:
                    break
                w = w16.astype(np.float32)
                Wo = W - w
                with np.errstate(invalid="ignore", divide="ignore"):
                    img = np.where(Wo > 0, (Sall - m16.astype(np.float32) * w) / Wo, np.nan)
                without = stack.pixel_noise(img, mask)
                measured = 1 - noise_all / without if without and math.isfinite(without) else None
                expected = 1 - math.sqrt(max(wsum - v["weight"], 1e-9) / wsum) if wsum > 0 else None
                verdict = None
                if measured is not None and expected is not None:
                    verdict = "hurts" if measured < -0.005 else "helps" if measured >= 0.5 * expected and measured > 0 else "little"
                contributions.append({"folder": n, "date": v["date"], "measured": round(measured, 4) if measured is not None else None,
                                      "expected": round(expected, 4) if expected is not None else None, "verdict": verdict})
            _, grad = stack.remove_background(total[t:b, l:r] + np.float32(fm["refLevel"]))
            result["filters"][f] = {"curve": curve, "contributions": contributions, "gradient": round(grad, 2),
                                    "crop": {"kept": round((b - t) * (r - l) / (W.shape[0] * W.shape[1]), 3)}}
            del parts, Sall
        with self._lock:
            self._analyses[key] = result
        return result

    def discard(self, rev_id: str, panel: str | None) -> bool:
        job = self.job(rev_id, panel)
        if job and job["status"] in ("queued", "running"):
            raise RuntimeError("the stack is being built")
        stack_dir = self._dir(rev_id, panel)
        _remove_files(stack_dir, set())
        try:
            if stack_dir.is_dir() and not any(stack_dir.iterdir()):
                stack_dir.rmdir()  # var/stacks only, and only once empty
        except OSError:
            pass
        with self._lock:
            self._renders = OrderedDict((k, v) for k, v in self._renders.items() if k[:2] != (rev_id, panel))
        self._save_manifest(rev_id, panel, None)
        return True


def _days(a: str, b: str) -> int:
    from datetime import date

    return (date.fromisoformat(a) - date.fromisoformat(b)).days


def _save_npy(out_dir: Path, name: str, arr: np.ndarray) -> None:
    """Write an array next to the stack's other files (var/stacks only), swapped in once complete."""
    tmp = out_dir / name.replace(".npy", ".tmp.npy")
    np.save(tmp, arr)
    tmp.replace(out_dir / name)  # var/stacks only


def _save_npz(out_dir: Path, name: str, *arrays: np.ndarray) -> None:
    tmp = out_dir / name.replace(".npz", ".tmp.npz")
    np.savez(tmp, *arrays)
    tmp.replace(out_dir / name)  # var/stacks only


def _remove_files(stack_dir: Path, keep: set[str]) -> None:
    """The stack's own files not in `keep`, in its var/stacks folder only (names checked)."""
    if not stack_dir.is_dir():
        return
    for stack_file in stack_dir.iterdir():
        if stack_file.is_file() and STACK_FILE.fullmatch(stack_file.name) and stack_file.name not in keep:
            stack_file.unlink(missing_ok=True)


def register(app: FastAPI, state) -> None:
    svc: StackService = state.stack

    def _panel(panel: str | None) -> str | None:
        if panel in (None, ""):
            return None
        if not panel.isdigit():
            raise HTTPException(400, detail="A mosaic panel is a number")
        return panel

    @app.get("/api/stacks/{rev_id}")
    def stack_status(rev_id: str, panel: str | None = None) -> dict[str, Any]:
        state.require_library()
        out = svc.status(rev_id, _panel(panel))
        if out is None:
            raise HTTPException(404, detail="No such target revision or panel")
        return out

    @app.post("/api/stacks/{rev_id}/build")
    def stack_build(rev_id: str, body: BuildBody) -> dict[str, Any]:
        lib = state.require_library()
        panel = _panel(body.panel)
        rev = lib.revisions.get(rev_id)
        if rev is None or (panel and panel not in rev["panels"]):
            raise HTTPException(404, detail="No such target revision or panel")
        return {"job": svc.build(rev_id, panel, body.rebuild)}

    @app.get("/api/stacks/{rev_id}/image.jpg")
    def stack_image(rev_id: str, view: str, panel: str | None = None, upto: str | None = None, without: str | None = None,
                    gradient: bool = True, width: int | None = None):
        state.require_library()
        if width is not None and not 64 <= width <= 4000:
            raise HTTPException(400, detail="width is 64–4000 px")
        try:
            data = svc.image(rev_id, _panel(panel), view, upto, without, gradient, width)
        except (LookupError, KeyError) as exc:
            raise HTTPException(404, detail=str(exc).strip("'")) from exc
        return Response(data, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"})

    @app.get("/api/stacks/{rev_id}/analysis")
    def stack_analysis(rev_id: str, panel: str | None = None) -> dict[str, Any]:
        state.require_library()
        out = svc.analysis(rev_id, _panel(panel))
        if out is None:
            raise HTTPException(404, detail="No stack yet")
        return out

    @app.delete("/api/stacks/{rev_id}")
    def stack_discard(rev_id: str, panel: str | None = None) -> dict[str, Any]:
        state.require_library()
        try:
            svc.discard(rev_id, _panel(panel))
        except RuntimeError as exc:
            raise HTTPException(409, detail=str(exc)) from exc
        return {"ok": True}
