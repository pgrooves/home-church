#!/usr/bin/env python3
"""
Looks for anything that might be a password, key or token, for /backup.

    python3 -I scripts/backup/secret_scan.py dir  PATH        every text file under PATH
    python3 -I scripts/backup/secret_scan.py git  REPO.git    every file in every commit

Prints one line per finding: where it is, what kind it looks like, and
whether it is already known to be public by design. It never prints a value,
only its first few characters.

Exit code 0: nothing new. Exit code 2: at least one NEW finding, which
/backup must not ship without asking (see .claude/commands/backup.md).
"""

import collections
import os
import re
import subprocess
import sys

PATTERNS = [
    ("JWT (Supabase key or similar)", r"eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),
    ("Stripe key", r"sk_(?:live|test)_[A-Za-z0-9]{10,}"),
    ("Supabase secret key", r"sb_secret_[A-Za-z0-9_-]{10,}"),
    ("Supabase publishable key", r"sb_publishable_[A-Za-z0-9_-]{10,}"),
    ("Square token", r"sq0[a-z]{3}-[A-Za-z0-9_-]{10,}|EAAA[A-Za-z0-9_-]{40,}"),
    ("GitHub token", r"gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}"),
    ("Google API key", r"AIza[0-9A-Za-z_-]{30,}"),
    ("Groq key", r"gsk_[A-Za-z0-9]{20,}"),
    ("Slack token", r"xox[abp]-[A-Za-z0-9-]{10,}"),
    ("AWS key", r"AKIA[0-9A-Z]{16}"),
    ("Resend key", r"re_[A-Za-z0-9]{24,}"),
    ("SendGrid key", r"SG\.[\w-]{20,}\.[\w-]{20,}"),
    ("Meta/Instagram token", r"(?<![A-Za-z0-9+/])(?:IGQ[A-Za-z0-9_-]{30,}|EAA[BG][A-Za-z0-9]{30,})"),
    ("Database URL with password", r"postgres(?:ql)?://[^\s:/\"'`]+:[^\s@\"'`]+@"),
    ("Private key", r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
]
RX = re.compile("|".join(f"(?P<p{i}>{p})" for i, (_, p) in enumerate(PATTERNS)))

# Checked by hand on 2026-12-09. Each is public by design or not a secret at all.
KNOWN = [
    ("js/config.js", "Supabase publishable key", "built into the public app"),
    ("google-services.json", "Google API key", "Firebase app key, built into the Android app (see CLAUDE.md)"),
    ("legal/", "Square token", "false alarm: font data inside the legal pages"),
    ("tests/push-fcm.test.js", "Private key", "a fake key the tests make up"),
    ("tests/e2e/run.sh", "Database URL with password", "throwaway test database the tests create and delete"),
    ("device_tokens", "", "phone notification addresses, needed by a restored app"),
    ("cafe_orders", "", "phone notification addresses, needed by a restored app"),
]
TEXT = (".json", ".csv", ".txt", ".md", ".html", ".js", ".ts", ".py", ".sh", ".sql", ".toml", ".yml", ".yaml", ".env", ".xml", ".gradle", ".plist")


def kind(m):
    for i, (name, _) in enumerate(PATTERNS):
        if m.group(f"p{i}"):
            return name
    return "?"


def known(path, k):
    for frag, kk, why in KNOWN:
        if frag in path and (not kk or kk == k):
            return why
    return None


def scan_bytes(path, data, hits):
    for m in RX.finditer(data.decode("utf-8", errors="replace")):
        hits[(path, kind(m), m.group(0)[:5] + "…")] += 1


def main():
    mode, target = sys.argv[1], sys.argv[2]
    hits = collections.Counter()
    if mode == "dir":
        for root, _, files in os.walk(target):
            for f in files:
                if f.lower().endswith(TEXT) or f.startswith(".env"):
                    p = os.path.join(root, f)
                    scan_bytes(os.path.relpath(p, target), open(p, "rb").read(), hits)
    elif mode == "git":
        objs = subprocess.run(["git", "-C", target, "rev-list", "--all", "--objects"], capture_output=True, check=True).stdout.decode().splitlines()
        paths = {}
        for line in objs:
            parts = line.split(" ", 1)
            if len(parts) == 2:
                paths.setdefault(parts[0], parts[1])
        cat = subprocess.Popen(["git", "-C", target, "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        for sha, p in paths.items():
            cat.stdin.write((sha + "\n").encode())
            cat.stdin.flush()
            head = cat.stdout.readline().split()
            data = cat.stdout.read(int(head[2]))
            cat.stdout.read(1)
            if head[1] == b"blob":
                scan_bytes(p, data, hits)
    else:
        sys.exit(__doc__)
    new = 0
    for (p, k, start), n in sorted(hits.items()):
        why = known(p, k)
        if why:
            print(f"known  | {p} | {k} | {why}")
        else:
            new += 1
            print(f"NEW    | {p} | {k} | starts {start} | {n}x")
    print(f"{len(hits)} finding(s), {new} new")
    sys.exit(2 if new else 0)


if __name__ == "__main__":
    main()
