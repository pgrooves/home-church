#!/usr/bin/env python3
"""
Read-only export of the live Supabase project, for /backup.

    python3 -I scripts/backup/supabase_export.py OUT_DIR REPORT.json [--tables a,b,c]

Writes, under OUT_DIR:
    Database/tables (for restoring)/<table>.json     every row
    Database/spreadsheets (for looking)/<table>.csv  the same rows, for Numbers or Excel
    Database/table layout (columns and types).json   the REST API's own description
    Database/storage buckets.json
    Accounts/accounts.json                           every account, no passwords
    Uploaded files/<bucket>/<path>                   every stored file

Only reads. Every request is a GET, apart from storage's "list", which is a
read that happens to be a POST. The service role key comes from the
environment (SUPABASE_SERVICE_ROLE_KEY) or from `.env` at the repo root, and
is never printed, logged or written anywhere.

Without --tables, every table and view the REST API exposes is exported.
/backup passes the public tables from the Supabase connector's list_tables
instead, so views are left out.

Accounts are read 10 at a time, and a page that errors is read one account
at a time. The ids of accounts that still error are listed in the report, so
/backup can read those few another way (see .claude/commands/backup.md).
"""

import csv
import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = "https://ibqkumxfltfiuqevviji.supabase.co"
CA = "/root/.ccr/ca-bundle.crt"


def load_key():
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
    if key:
        return key
    env = os.path.join(os.path.dirname(__file__), "..", "..", ".env")
    if os.path.exists(env):
        for line in open(env, encoding="utf-8"):
            if line.startswith("SUPABASE_SERVICE_ROLE_KEY="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    sys.exit("No SUPABASE_SERVICE_ROLE_KEY in the environment or .env. Nothing was read.")


KEY = load_key()
CTX = ssl.create_default_context(cafile=CA) if os.path.exists(CA) else ssl.create_default_context()


def call(method, path, body=None, extra=None, raw=False):
    headers = {"apikey": KEY, "Authorization": "Bearer " + KEY}
    headers.update(extra or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    # A slow or overloaded moment is retried; any other error is the answer.
    # (A 500 is not retried: the accounts API gives one for a broken account.)
    for attempt in range(4):
        try:
            res = urllib.request.urlopen(req, context=CTX, timeout=180)
            payload = res.read()
            return (payload, res.headers) if raw else json.loads(payload)
        except urllib.error.HTTPError as e:
            if e.code not in (502, 503, 504) or attempt == 3:
                raise
        except (TimeoutError, urllib.error.URLError, ConnectionError):
            if attempt == 3:
                raise
        time.sleep(5 * (attempt + 1))


def err(e):
    return f"{type(e).__name__} {getattr(e, 'code', '')}".strip()


def cell(v):
    if v is None:
        return ""
    if isinstance(v, (dict, list)):
        return json.dumps(v, ensure_ascii=False)
    return v


def export_tables(out, tables, report):
    rows_dir = os.path.join(out, "Database", "tables (for restoring)")
    csv_dir = os.path.join(out, "Database", "spreadsheets (for looking)")
    os.makedirs(rows_dir, exist_ok=True)
    os.makedirs(csv_dir, exist_ok=True)
    spec, _ = call("GET", "/rest/v1/", raw=True, extra={"Accept": "application/openapi+json"})
    open(os.path.join(out, "Database", "table layout (columns and types).json"), "wb").write(spec)
    if not tables:
        tables = sorted(p.strip("/") for p in json.loads(spec).get("paths", {}) if p.strip("/") and not p.startswith("/rpc/"))
    for t in tables:
        try:
            _, hd = call("GET", f"/rest/v1/{t}?select=*&limit=1", raw=True, extra={"Prefer": "count=exact"})
            total = int(hd["Content-Range"].split("/")[-1])
            rows, off = [], 0
            while off < total:
                rows += call("GET", f"/rest/v1/{t}?select=*&limit=1000&offset={off}")
                off += 1000
            unique = len({json.dumps(r, sort_keys=True) for r in rows})
            json.dump(rows, open(os.path.join(rows_dir, t + ".json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
            cols = []
            for r in rows:
                for k in r:
                    if k not in cols:
                        cols.append(k)
            with open(os.path.join(csv_dir, t + ".csv"), "w", newline="", encoding="utf-8-sig") as f:
                w = csv.writer(f)
                w.writerow(cols)
                for r in rows:
                    w.writerow([cell(r.get(c)) for c in cols])
            report["tables"][t] = {"expected": total, "saved": len(rows), "unique": unique}
        except Exception as e:  # noqa: BLE001, reported, never fatal
            report["errors"].append(f"table {t}: {err(e)}")


def export_accounts(out, report):
    def page(n, size):
        return call("GET", f"/auth/v1/admin/users?page={n}&per_page={size}")["users"]

    users, failed_positions = [], []
    n = 1
    while True:
        try:
            batch = page(n, 10)
            users += batch
            if len(batch) < 10:
                break
        except urllib.error.HTTPError:
            for pos in range((n - 1) * 10 + 1, n * 10 + 1):
                try:
                    users += page(pos, 1)
                except urllib.error.HTTPError:
                    failed_positions.append(pos)
        n += 1
        if n > 5000:
            report["errors"].append("accounts: stopped after 50,000, check by hand")
            break
    os.makedirs(os.path.join(out, "Accounts"), exist_ok=True)
    json.dump(users, open(os.path.join(out, "Accounts", "accounts.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    report["accounts"] = {"saved": len(users), "unique": len({u["id"] for u in users}), "failed_positions": failed_positions}
    # Which ids are missing: profiles has one row per account.
    prof = os.path.join(out, "Database", "tables (for restoring)", "profiles.json")
    if os.path.exists(prof):
        have = {u["id"] for u in users}
        report["accounts"]["missing_ids"] = [p["id"] for p in json.load(open(prof, encoding="utf-8")) if p.get("id") not in have]


def export_storage(out, report):
    buckets = call("GET", "/storage/v1/bucket")
    os.makedirs(os.path.join(out, "Database"), exist_ok=True)
    json.dump(buckets, open(os.path.join(out, "Database", "storage buckets.json"), "w"), indent=1)

    def walk(bucket, prefix=""):
        found, off = [], 0
        while True:
            items = call("POST", f"/storage/v1/object/list/{bucket}",
                         {"prefix": prefix, "limit": 1000, "offset": off, "sortBy": {"column": "name", "order": "asc"}})
            for it in items:
                p = (prefix + "/" if prefix else "") + it["name"]
                if it.get("id") is None:
                    found += walk(bucket, p)
                else:
                    found.append(p)
            if len(items) < 1000:
                return found
            off += 1000

    for b in buckets:
        name = b["name"]
        try:
            files = walk(name)
            got = 0
            for p in files:
                data, _ = call("GET", "/storage/v1/object/" + urllib.parse.quote(f"{name}/{p}"), raw=True)
                dest = os.path.join(out, "Uploaded files", name, p)
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                open(dest, "wb").write(data)
                got += 1
            report["storage"][name] = {"public": b.get("public"), "listed": len(files), "downloaded": got}
        except Exception as e:  # noqa: BLE001
            report["errors"].append(f"storage {name}: {err(e)}")


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    out, report_path = sys.argv[1], sys.argv[2]
    tables = []
    if "--tables" in sys.argv:
        tables = [t for t in sys.argv[sys.argv.index("--tables") + 1].split(",") if t]
    report = {"tables": {}, "accounts": None, "storage": {}, "errors": []}
    export_tables(out, tables, report)
    try:
        export_accounts(out, report)
    except Exception as e:  # noqa: BLE001
        report["errors"].append(f"accounts: {err(e)}")
    try:
        export_storage(out, report)
    except Exception as e:  # noqa: BLE001
        report["errors"].append(f"storage: {err(e)}")
    json.dump(report, open(report_path, "w"), indent=1)
    bad = {k: v for k, v in report["tables"].items() if not v["expected"] == v["saved"] == v["unique"]}
    print(json.dumps({
        "tables": len(report["tables"]),
        "table_rows": sum(v["saved"] for v in report["tables"].values()),
        "tables_not_matching": bad,
        "accounts": report["accounts"],
        "storage": report["storage"],
        "errors": report["errors"],
    }, indent=1))


if __name__ == "__main__":
    main()
