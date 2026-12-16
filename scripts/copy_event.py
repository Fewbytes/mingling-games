# /// script
# requires-python = ">=3.11"
# ///
"""Copy one event's log from a local D1 database to the remote (production) one.

Replaces the remote rows of that event (the event must already exist remotely,
e.g. created in /admin), then you call POST /e/<event>/api/admin/reload so the
running game picks the new log up.

    uv run scripts/copy_event.py demo                       # local .wrangler state
    uv run scripts/copy_event.py demo --persist-to DIR      # another local state dir
    uv run scripts/copy_event.py demo --dry-run             # write the SQL only
"""
import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

DB = "mingle-graph"


def wrangler(*args: str) -> str:
    out = subprocess.run(["npx", "wrangler", *args], check=True, capture_output=True, text=True)
    return out.stdout


def sql_str(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, (int, float)):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("room")
    ap.add_argument("--persist-to", help="local wrangler state dir (default: .wrangler/state)")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    local = ["d1", "execute", DB, "--local", "--json"]
    if a.persist_to:
        local += ["--persist-to", a.persist_to]
    query = f"SELECT t, type, a, b, attrs FROM events WHERE room = {sql_str(a.room)} ORDER BY seq"
    rows = json.loads(wrangler(*local, "--command", query))[0]["results"]
    if not rows:
        sys.exit(f"no local events for {a.room!r}")

    lines = [f"DELETE FROM events WHERE room = {sql_str(a.room)};"]
    for r in rows:
        vals = ", ".join(sql_str(v) for v in (a.room, r["t"], r["type"], r["a"], r["b"], r["attrs"]))
        lines.append(f"INSERT INTO events (room, t, type, a, b, attrs) VALUES ({vals});")
    sql = "\n".join(lines) + "\n"

    path = Path(tempfile.mkdtemp()) / f"{a.room}.sql"
    path.write_text(sql)
    counts = {}
    for r in rows:
        counts[r["type"]] = counts.get(r["type"], 0) + 1
    print(f"{len(rows)} events {counts} -> {path}")
    if a.dry_run:
        return
    wrangler("d1", "execute", DB, "--remote", "--yes", "--file", str(path))
    print(f"remote rows for {a.room!r} replaced; now POST /e/{a.room}/api/admin/reload")


if __name__ == "__main__":
    main()
