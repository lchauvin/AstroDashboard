"""Does a filter's own nebula lie outside the clearest filter's? A check of Match's mask (read-only).

Match measures every filter where the clearest one (usually Hα; L for a galaxy) shows the nebula (match.py). OIII
or SII lying outside the Hα — the Crescent's OIII shell — is then missed, and the nebula's average over Hα's
region dilutes what is inside. This measures, per target, mosaic panel and filter, from Match's stored binned
frames (the same frames, flat-fielded and gradient-removed as Match measures them):

* ref       the quality per hour as Match measures it now (the clearest filter's mask);
* own       the quality per hour in the filter's own mask, the mask always built from other frames than the one
            measured: from the filter's other nights, or with one night only from the other half of its subs
            (so a frame's noise never picks its own regions, and a night's gradient residue cannot confirm itself);
* outside   how much of the filter's own nebula (its stack above its background, inside its own mask) lies
            outside the clearest filter's mask;
* structure how clearly the filter's own stack shows anything (match.structure: its bright end over its noise);
* cv        how much a night's subs disagree on the contrast (median over nights), in either mask.

It also draws, per target and panel, each filter's stack with the clearest filter's mask (cyan) and its own
(orange), to look at. The dashboard database is copied first (to --out); nothing in the data root is written.

    cd engine
    uv run python scripts/check_masks.py --out <folder>
"""

from __future__ import annotations

import argparse
import statistics
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parent))

from validate_snr import calibrated_frames, diag_frames, load, snapshot  # noqa: E402

from astrodash import match  # noqa: E402
from astrodash.api_match import MatchService  # noqa: E402

MIN_FRAMES = 4
SCALE = 4                 # contact sheet: binned pixels → screen pixels
REF_COLOUR = (60, 200, 230)
OWN_COLOUR = (255, 150, 40)


def _q(img: np.ndarray, m: match.Mask, f: dict[str, Any]) -> tuple[float, float]:
    c = match.contrast(img, m)
    return match.quality_per_hour(c, f["noise"], f["exptime"]), c


def _night_cv(fs: list[dict[str, Any]], cs: list[float]) -> float | None:
    by: dict[str, list[float]] = defaultdict(list)
    for f, c in zip(fs, cs):
        by[f["night"]].append(c)
    cvs = [float(np.std(v, ddof=1) / abs(np.mean(v))) for v in by.values() if len(v) >= 3 and np.mean(v) != 0]
    return statistics.median(cvs) if cvs else None


def check_panel(fs: list[dict[str, Any]]) -> tuple[str, list[dict[str, Any]], dict[str, Any]]:
    mf = match.mask_filter(fs)
    by: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for f in fs:
        by[f["filter"]].append(f)
    ref_full, ref_halves = match.cross_masks([f["img"] for f in by[mf]])
    rows, pics = [], {}
    for filt, ffs in sorted(by.items()):
        if len(ffs) < MIN_FRAMES:
            continue
        imgs = [f["img"] for f in ffs]
        stack = np.median(imgs, axis=0)
        own_full = match.target_mask(stack)
        ref_m = ref_halves if filt == mf else [ref_full] * len(ffs)
        own_m = ref_halves if filt == mf else match.own_masks(ffs)
        qr, cr = zip(*(_q(f["img"], m, f) for f, m in zip(ffs, ref_m)))
        qo, co = zip(*(_q(f["img"], m, f) for f, m in zip(ffs, own_m)))
        neb, bg = own_full
        above = np.clip(stack - stack[bg].mean(), 0, None) * neb
        total = float(above.sum())
        rows.append({
            "filter": filt, "maskFilter": mf, "frames": len(ffs), "nights": len({f["night"] for f in ffs}),
            "ref": float(np.mean(qr)), "own": float(np.mean(qo)),
            "outside": float(above[~ref_full[0]].sum() / total) if total > 0 else None,
            "overlap": float((neb & ref_full[0]).sum() / max(1, neb.sum())),
            "structure": match.structure(stack), "cvRef": _night_cv(ffs, list(cr)), "cvOwn": _night_cv(ffs, list(co)),
        })
        pics[filt] = (stack, ref_full[0], neb)
    return mf, rows, pics


def _edge(mask: np.ndarray) -> np.ndarray:
    m = np.kron(mask, np.ones((SCALE, SCALE), bool))
    inner = m.copy()
    inner[1:, :] &= m[:-1, :]
    inner[:-1, :] &= m[1:, :]
    inner[:, 1:] &= m[:, :-1]
    inner[:, :-1] &= m[:, 1:]
    return m & ~inner


def sheet(title: str, pics: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]], rows: list[dict[str, Any]]) -> Image.Image:
    size = next(iter(pics.values()))[0].shape[0] * SCALE
    img = Image.new("RGB", (len(pics) * (size + 10) + 10, size + 70), (20, 20, 24))
    d = ImageDraw.Draw(img)
    d.text((10, 6), title, fill=(230, 230, 230))
    info = {r["filter"]: r for r in rows}
    for i, (filt, (stack, ref, own)) in enumerate(pics.items()):
        lo, hi = np.percentile(stack, [2, 99.5])
        g = np.clip((stack - lo) / max(hi - lo, 1e-6), 0, 1) ** 0.6
        rgb = np.repeat((np.kron(g, np.ones((SCALE, SCALE))) * 255).astype(np.uint8)[:, :, None], 3, axis=2)
        rgb[_edge(ref)] = REF_COLOUR
        rgb[_edge(own)] = OWN_COLOUR
        x = 10 + i * (size + 10)
        img.paste(Image.fromarray(rgb), (x, 24))
        r = info[filt]
        ratio = r["own"] / r["ref"] if r["ref"] > 0 else float("nan")
        d.text((x, size + 28), f"{filt}  own/ref ×{ratio:.2f}", fill=(230, 230, 230))
        d.text((x, size + 44), f"outside {100 * (r['outside'] or 0):.0f} %  structure {r['structure']:.1f}", fill=(170, 170, 170))
    return img


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", type=Path, required=True, help="a folder for the database copy and the results")
    a = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    (a.out / "masks").mkdir(parents=True, exist_ok=True)
    print("copying the database…", flush=True)
    cfg, cache, lib = load(snapshot(a.out))
    svc = MatchService(cfg, cache, lambda: lib)
    diag, _ = diag_frames(cfg, cache, svc)
    lines = [f"{'target':<30} {'pnl':<3} {'f':<2} {'mask':<4} {'frames':>6} {'nights':>6} {'ref q/h':>9} {'own q/h':>9} "
             f"{'own/ref':>7} {'outside':>8} {'overlap':>7} {'struct':>6} {'cv ref':>6} {'cv own':>6}"]
    allrows = []
    for rev_id, panel, fs in calibrated_frames(cache, lib, svc, diag):
        mf, rows, pics = check_panel(fs)
        for r in rows:
            r.update(rev=rev_id, panel=panel)
            allrows.append(r)
            ratio = r["own"] / r["ref"] if r["ref"] > 0 else float("nan")
            fmt = lambda v: "—" if v is None else f"{v:.2f}"
            lines.append(f"{rev_id[:30]:<30} {panel or '':<3} {r['filter']:<2} {mf:<4} {r['frames']:>6} {r['nights']:>6} "
                         f"{r['ref']:>9.4g} {r['own']:>9.4g} {ratio:>7.2f} {100 * (r['outside'] or 0):>7.0f}% "
                         f"{r['overlap']:>7.2f} {r['structure']:>6.1f} {fmt(r['cvRef']):>6} {fmt(r['cvOwn']):>6}")
        if pics:
            name = f"{rev_id}{'-panel-' + panel if panel else ''}"
            sheet(f"{rev_id} {('panel ' + panel) if panel else ''} — mask filter {mf} (cyan), own mask (orange)", pics, rows) \
                .save(a.out / "masks" / f"{name}.png")
    text = "\n".join(lines)
    (a.out / "masks.txt").write_text(text, encoding="utf-8")
    import json

    (a.out / "masks.json").write_text(json.dumps(allrows), encoding="utf-8")
    print(text)


if __name__ == "__main__":
    main()
