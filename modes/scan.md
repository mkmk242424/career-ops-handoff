# Mode: scan — search the job sources once

`scan` runs the repo's own discovery. It does not use a browser tool, Chrome, or Playwright MCP: the worker already has sources for company boards, Google Jobs (JSearch), Remotive, We Work Remotely, Hacker News, job-alert e-mails and the signed-in boards.

## Command

```bash
npm run --silent worker:once -- --mode discovery
```

It runs once from start to finish, prints one JSON line (`{ "runId", "status", "counters" }`), then exits. It can take several minutes because board sources browse at human volume. Add `--mode full` instead if the candidate also wants applications prepared and sent in the same run; `--mode evaluation` only scores jobs already found.

Do not delegate this to a browser-capable agent. It is a normal shell command; run it and read the counters.

## What discovery covers

Read `portals.yml` first to know what is enabled:

- `tracked_companies`: company boards (Greenhouse / Ashby / Lever and a few custom pages), each with its own `job_sources` row.
- `search_queries`: broad searches (Google Jobs via JSearch, Remotive, We Work Remotely, Hacker News).
- `title_filter`: positive / negative / seniority keywords applied by triage.
- `markets`, pay floor and `settings.maxJobAgeDays` come from `config/profile.yml` and **Settings**, not from `portals.yml`.

A board that hits a CAPTCHA, Cloudflare check or sign-in wall pauses its own source and creates a "Needs you" task. Never work around it.

## After the run

1. Report the counters in plain language: new postings found, duplicates, rejected by rules or by the quick AI sort, evaluated, shortlisted, expired. Do not dump the raw JSON unless asked.
2. If `status` is not `completed`, quote the error and point to **Needs you** / `data/logs/`.
3. If the candidate wants to act on a specific posting now, give them the one-URL path:
   ```bash
   npm run --silent apply:url -- --json "<job url>"
   ```
   Add `--review-only` if they want to see the filled form before it is sent.
4. New jobs that pass the rules are evaluated automatically and appear in `reports/`. The dashboard is the application tracker; do not edit `data/applications.md`.

## Changing what is searched

- **Add or remove a company:** edit `portals.yml` (ask the candidate before changing their file), then run `npm run seed:sources`. That refreshes `job_sources` without touching existing jobs.
- **Change title / location / pay rules:** edit `portals.yml` / `config/profile.yml`, then `npm run jobs:refilter` to re-run the rules on jobs already found.
- **Change how often it runs automatically:** **Settings → Schedule** in the dashboard, or leave it on manual.
- **Board sign-in expired:** `npm run connect -- <linkedin|indeed|ziprecruiter> --resume` and let the candidate sign in.

## Output template

```
Scan — {YYYY-MM-DD}
───────────────────
Sources: {N enabled}
Found: {N} new postings
Skipped: {N} duplicates, {N} by title/location/pay rules, {N} expired
Shortlisted: {N}
Run: {status} ({runId})

Needs you: {task title, if any}
Next: /career-ops apply <job URL>   or   /career-ops apply <job URL> --review-only
```
