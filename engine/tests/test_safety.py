"""The data root is only ever changed by two modules (PLAN.md §2.1).

`ingest/fileops.py` (auto-ingest) and `organizer/apply.py` (approved organizer
plans) are the only modules allowed to move/copy files (fileops may also
remove empty .Download folders on request); each re-checks every path itself.
Everything else stays read-only. The only other file-mutating calls swap
freshly written cache files into place inside var/.
"""

import re
from pathlib import Path

PACKAGE = Path(__file__).resolve().parents[1] / "astrodash"

FORBIDDEN = re.compile(
    r"\bos\.(remove|unlink|rmdir|removedirs|rename|renames|replace)\b"
    r"|\bshutil\.(rmtree|move|copy\w*)\b"
    r"|\.(unlink|rmdir|rename|write_text|write_bytes|touch)\("
    r"|open\([^)]*['\"](w|a|x|r\+|wb|ab|xb)['\"]"
)
# Whole modules allowed to mutate files (each guards its own paths).
WRITER_MODULES = {("ingest", "fileops.py"), ("organizer", "apply.py")}
WRITE_ALLOWED = {
    # var/thumbs only: `tmp.replace(out)` swaps a freshly written thumbnail into place
    ("api.py", "tmp.replace(out)"),
    # var/previews only
    ("preview.py", "tmp.replace(out)"),
    # var/leaks only: a dark set's arrays, named by a generated set id
    ("api_leaks.py", '(out_dir / f"{set_id}.npz").unlink(missing_ok=True)'),
    # var/plans only: a plan's images (api_plans.py checks the plan id and the file name pattern)
    ("api_plans.py", "tmp.write_bytes(data)"),
    ("api_plans.py", "tmp.replace(out)"),
    ("api_plans.py", "plan_img.unlink(missing_ok=True)"),
    ("api_plans.py", "plan_dir.rmdir()"),
    # var/targets only: a Library target's images (api_target_images.py checks the file name pattern)
    ("api_target_images.py", "tmp.write_bytes(data)"),
    ("api_target_images.py", "tmp.replace(out)"),
    ("api_target_images.py", "target_img.unlink(missing_ok=True)"),
    # var/stacks only: a stack preview's own files (api_stack._remove_files checks the names), its folder once empty
    ("api_stack.py", "stack_file.unlink(missing_ok=True)"),
    ("api_stack.py", "stack_dir.rmdir()"),
    # var/horizon-scans only: a scan's tiles and frames (horizon_scan.delete_files checks the id and file names)
    ("horizon_scan.py", "scan_file.unlink(missing_ok=True)"),
    ("horizon_scan.py", "scan_dir.rmdir()"),
    # the null device only: stdout/stderr for the sky monitor under pythonw, which has none
    ("skymonitor.py", 'open(os.devnull, "w", encoding="utf-8")'),
}


def test_no_file_mutation_outside_allowlist():
    offenders = []
    for path in PACKAGE.rglob("*.py"):
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            code = line.split("#", 1)[0]
            if (path.parent.name, path.name) in WRITER_MODULES:
                continue
            if FORBIDDEN.search(code) and not any(path.name == f and snippet in code for f, snippet in WRITE_ALLOWED):
                offenders.append(f"{path.name}:{lineno}: {line.strip()}")
    assert not offenders, "file-mutating calls found:\n" + "\n".join(offenders)
