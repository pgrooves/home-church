---
description: One zip with everything behind the app, and a plain-language guide inside. Claude Code setup, every branch of the GitHub repos, and all the Supabase data. Read only.
---

# /backup

Makes **one zip** called `Complete Backup - <date written out>` and sends it to
Trey in the session. Inside:

```
Complete Backup - December 9, 2026/
  Complete Backup - December 9, 2026.pdf      the guide, 2 pages, plain language
  1 - Claude Code setup/                       Claude's instructions, commands, memory, settings
    1 - User-level setup/
    2 - Projects/<repo>/...                    original folder layout, plus "Claude Code memory"
    3 - Plugins and connectors/
    Claude Code Backup - <date>.pdf            its own 2-page guide
  2 - GitHub repos/<repo>.bundle               every branch, full history, one file each
  3 - Supabase/                                every table, every account, every uploaded file
```

`/backup` with nothing after it does all three. `/backup claude`,
`/backup github` or `/backup supabase` (any mix) does only those parts, still
as one zip with the guide. Trey works from a phone: never ask him to run
anything; do it all here and report back.

It is **read only**, so it needs no "ask first" from CLAUDE.md, on Sunday
morning too. It never writes to Supabase, never commits, pushes, merges or
deletes anything in any repo, and never changes a setting. The only things it
writes are files in this session's scratchpad.

## Hard rules

1. **No secret goes in the zip.** Skip `.env` files entirely. In every file you
   copy, replace a password, key, token or connection string with
   `[REMOVED: what it was for]` and list it in the report. If you're unsure
   whether something is a secret, remove it and ask (in an unattended run:
   remove it and say so in the report).
2. **Never print a secret**, in chat, a log line or a file. The Supabase key is
   read from `SUPABASE_SERVICE_ROLE_KEY` by the scripts and nowhere else.
   Secrets are reported by **name** only.
3. **Copy exactly.** Never reword a copied file. Check copies byte for byte
   (`cmp`, or `git hash-object` against the branch's blob).
4. **Never guess.** Anything you can't read goes on the "check yourself" list
   in the guide and the report.
5. **Where it goes.** Build in the scratchpad, never inside a project folder,
   and never commit the zip or any part of it. Deliver with `SendUserFile`
   (display `attach`). It holds members' private data; say so in the caption.
6. **This repo is public.** Never write a private repo's name, a client's name
   or anything from the backup into a file in this repo.

## Unattended runs

When the prompt that started this run says **unattended** (the monthly
scheduled task), nobody is watching: ask nothing, use the defaults here, send
the zip with `status: proactive`, and put every open question in the report
instead. Anything unsure is left out, not guessed.

## Which repos

Always `pgrooves/home-church`. Also every private repo named in the prompt
that started the run, or in the Claude Code memory note named `backup-repos`
(read it with `memory_list` / `memory_read`). If neither names any, back up
home-church only and say so in the report. Attach each one with `add_repo`
(access `read`) before reading it.

## Step 1. Claude Code setup (folder `1 - Claude Code setup`)

Lay it out as in the tree above. For each repo, on GitHub, not the local
checkout:

- **Project files.** From `main`: every `CLAUDE.md` and `CLAUDE.local.md` (root
  and subfolders), the whole `.claude` folder and `.mcp.json`. Use
  `git show <branch>:<path> > <dest>`, then check each with `git hash-object`.
- **Commands that never reached `main`.** Collect the blob hashes of every
  version of `.claude/commands/*` in `main`'s history
  (`git log origin/main --format= --raw --no-abbrev -- .claude/commands`). A
  command file on another branch whose name is not on `main` goes in
  `Commands only on side branches/branch <name, / as ->/.claude/commands/`,
  with a "Read me.txt" saying the branch and date. A changed version of a
  `main` command on a branch only counts if it is newer than `main`'s last
  change to that file; otherwise it's an older copy, leave it out.
- **Branches with their own Claude setup** (a template repo's working
  branches, for example): if a branch's Claude files differ from `main`, copy
  that branch's full set into `branch <name>/`. Branches identical to one
  already copied are named in the Read me, not copied twice.
- **Memory.** `memory_list`, then `memory_read` every note, and write each one
  from its `---` line to the end into `2 - Projects/<repo>/Claude Code memory/`
  under its file name. Check each file's size equals the size the server
  reports. Only the folders `memory_list` shows are reachable; say so for any
  repo without one.
- **User level.** `get_environment`: network allowlist and settings into
  `1 - User-level setup/Cloud environment - <name>.txt`, each variable as
  `NAME = [REMOVED: what it is]`. Account skills: the names from
  `~/.claude/skills/synced/*/manifest.json`, names only if their source is
  Anthropic. The container's own `~/.claude` belongs to the cloud system;
  leave it out.
- **Laptop.** `list_computer_folders`. If one of Trey's computers is attached,
  include its `~/.claude` (CLAUDE.md, settings.json, skills, commands, agents,
  plugins). If not, it goes on "check yourself".
- **Plugins and connectors.** `ListPlugins` and `ListConnectors` into
  `3 - Plugins and connectors/`, plus a copy of each repo's `.mcp.json` in
  `MCP servers/` (secrets removed, though today they hold none).
- **Guide.** Fill `scripts/backup/guide_claude_setup.html` (values below) and
  render it to `Claude Code Backup - <date>.pdf` in this folder.

## Step 2. GitHub repos (folder `2 - GitHub repos`)

For each repo, in the scratchpad:

```bash
git clone --mirror https://github.com/pgrooves/<repo> <scratch>/repos/<repo>.git
python3 -I scripts/backup/secret_scan.py git <scratch>/repos/<repo>.git
git -C <scratch>/repos/<repo>.git bundle create "<out>/2 - GitHub repos/<repo>.bundle" --all
```

Run `find . -maxdepth 1 -name '*:*'` in the folder first, as `add_repo` says.
**Test every bundle**: clone it into a scratch folder, fetch
`'+refs/*:refs/x/*'`, and check it opens on `main` with the same branch and
commit count as the mirror. A bundle can't be edited, so if the scan reports
anything **NEW**: stop and ask Trey (unattended: leave that bundle out and say
why). The `known` findings are listed in the scanner and are fine.

Write a `Read me.txt`: what a bundle is, the counts, and
`git clone <repo>.bundle <repo>` to open one.

## Step 3. Supabase (folder `3 - Supabase`)

Project `ibqkumxfltfiuqevviji`, through the **Supabase connector**
(`mcp__Supabase__*`) for SQL and the export script for everything else. If the
connector won't connect, say so; the script alone still gets the tables,
accounts and files.

1. `list_tables` (schemas `["public"]`). Pass those names, comma separated, to:
   ```bash
   python3 -I scripts/backup/supabase_export.py "<out>/3 - Supabase" <scratch>/sb_report.json --tables <names>
   ```
   It prints counts only. Every table's `expected`, `saved` and `unique` must
   match; rerun a table that doesn't.
2. **Accounts it couldn't read.** The accounts API errors on some accounts
   (on 2026-12-09, one blocked test account). For each id in
   `accounts.missing_ids`, read it with SQL, never `encrypted_password` or any
   token column:
   `select id, aud, role, email, phone, email_confirmed_at, confirmed_at,
   confirmation_sent_at, recovery_sent_at, last_sign_in_at,
   raw_app_meta_data as app_metadata, raw_user_meta_data as user_metadata,
   created_at, updated_at, is_anonymous from auth.users where id = '<id>'`,
   add a `"note"` saying it was read with SQL, and append it to
   `Accounts/accounts.json`. Then the account ids must equal `profiles`' ids.
3. **Timed jobs**: `select jobid, jobname, schedule, active, command from
   cron.job`, with keys blanked **inside the SQL** (wrap `command` in
   `regexp_replace` for `eyJ…` JWTs, `sb_secret_…`/`sb_publishable_…` and
   `Bearer <token>`), into `Database/scheduled jobs.json`.
4. **Setup changes applied**: `version` and `name` (never `statements`) from
   `supabase_migrations.schema_migrations`, into
   `Database/database changes applied (list).txt`. Name any file in
   `supabase/migrations` that isn't on the list in the report, as a fact,
   without guessing why.
5. **Secret names, never values.** Vault: `select name, description from
   vault.secrets`. Edge Functions: the names the code reads,
   `grep -rhoE "Deno\.env\.get\(['\"][A-Z0-9_]+['\"]\)" supabase/functions`.
   Write `Secrets to re-enter.txt`: vault names, function names split into
   keys/passwords, plain settings and the ones Supabase sets itself, plus the
   cloud environment's variable names.
6. **Left out on purpose** (live sign-in sessions and stored secret values):
   `auth.sessions`, `auth.refresh_tokens`, `auth.one_time_tokens`, the `mfa`
   tables, `vault.secrets` values, and Supabase's internal bookkeeping tables.
   Phone notification addresses (`device_tokens`, `cafe_orders.push_token`) are
   kept: they aren't passwords, and a restored app needs them.
7. `python3 -I scripts/backup/secret_scan.py dir "<out>/3 - Supabase"`. A
   **NEW** finding in the data: replace it in both the `.json` and `.csv` with
   `[REMOVED: what it was for]` and list it.
8. `Read me.txt`: what each folder holds, the counts, PRIVATE, what was left
   out and where the rest lives (structure in `supabase/migrations`, function
   code in `supabase/functions`).

## Step 4. Guides, zip, checks

- **Main guide.** Fill `scripts/backup/guide_complete.html` and render it to
  `Complete Backup - <date>.pdf` at the top of the folder:
  ```bash
  node scripts/backup/render_pdf.js <template> <values.json> <out.pdf> 2
  ```
  It refuses a missing value and fails past 2 pages. Then look at it:
  `pdftoppm -r 70 -png <pdf> <scratch>/page` and Read each page. Fix overflow,
  a heading stranded at the bottom of a page, or anything that reads wrong.
- **Values**, written to a JSON file in the scratchpad, never in the repo.
  `guide_complete.html`: `DATE`, `REPO_LIST` (HTML, e.g.
  `<b>home-church</b> (194 branches)`), `TABLES`, `ACCOUNTS`, `FILES`, `JOBS`,
  `BUCKETS`, `FUNCTION_SECRETS`, `VAULT_SECRETS`, `EXTRA_NOT_INCLUDED` and
  `EXTRA_CHECKS` (`<li>` lines, or empty). `guide_claude_setup.html`: `DATE`,
  `PROJECTS`, and HTML for `ROW_USER`, `ROWS_PROJECTS`, `ROW_CONNECTORS` (table
  rows), `SAFE_IN_GITHUB`, `LOCAL_ONLY`, `SECRETS_INTRO`, `SECRETS_ROWS`,
  `RESTORE_PROJECT_FILES`, `RESTORE_MEMORY`, `RESTORE_CLOUD_ENV`,
  `RESTORE_CONNECTORS` and `CHECK_YOURSELF`. Write them in plain words for
  Trey: what's in each folder, what exists only outside GitHub, the secrets to
  re-enter, how to restore, and always the shortcut "Open Claude Code, point
  it at this backup, and say: Restore my Claude Code setup from this backup".
- **Zip** the folder (`zip -qr`). **Unzip** it into an empty scratch folder,
  `diff -r` against the original, clone each bundle from the unzipped copy,
  and run `secret_scan.py dir` over the unzipped copy one last time. Any
  difference or NEW finding: fix it before sending.

## Step 5. Send and report

`SendUserFile` the zip and the main PDF, caption naming the size and that it
holds members' private data. Then a short report, phone sized:

- what's in it, with the counts
- secrets to re-enter (names only)
- anything that couldn't be read, and anything left out or removed
- any repo with work that isn't on GitHub (only possible for a laptop folder)
- for a scheduled run: that this copy disappears when the session ends, so
  save the zip to Files or iCloud
