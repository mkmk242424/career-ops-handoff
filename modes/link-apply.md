# Mode: link-apply — apply to one job URL

One command, one job. The repo opens the posting in its own signed-in Playwright profile, writes a resume from `cv.md`, fills the form and sends it through the same guards as the worker. **No Chrome extension, no Claude in Chrome, no Playwright MCP, no manual clicking.**

## Command

```bash
npm run --silent apply:url -- --json "<job url>"
```

`--silent` removes npm's banner so stdout is exactly one JSON object. Use `--json` whenever the output is consumed by Claude or another program; a human running it in a terminal can drop both.

| Option | Effect |
|---|---|
| `--review-only` | Fill the form and stop at `READY_FOR_REVIEW`. Never approves and never submits. |
| `--headed` | Show the browser window for direct employer links. Board profiles (LinkedIn, Indeed, ZipRecruiter, Google) are always visible. |
| `--note "<text>"` | Store a note with the job (your own reference). |
| `--json` | Print one JSON object on stdout. Logs still go to `data/logs/`. |
| `--help` | Print usage. |

The URL may also be positional (`... --json "https://..."`) or passed as `--url`. Supported links: LinkedIn, Indeed, ZipRecruiter, Google Jobs, or a direct employer / ATS page (Greenhouse, Lever, Ashby, Workday, Workable, Eightfold, Phenom, Gem, email-apply).

## What it does

1. **Insert the link** as a pasted job (source `manual:links`), deduplicated per posting. It never writes `links.csv`; rerunning the same URL resumes the existing job instead of creating a second one.
2. **Read the posting** in the board's signed-in profile (`link-open`): title, company, location, description and where Apply goes. A sign-in wall, CAPTCHA or Cloudflare check becomes a "Needs you" task; nothing is worked around.
3. **Plan the application** for this job only. `adapterFor()` picks the board form or the employer's ATS. A link with no supported form becomes an "apply manually" task.
4. **Write the documents**: a resume tailored to the posting and, when the form allows it, a cover letter. Both are fact-guarded against `cv.md`, `config/profile.yml`, `config/application-answers.yml` and `data/facts.yml`.
5. **Inspect and fill** the real form, then read every value back. A question it cannot answer from the candidate's files becomes a "Needs you" question and the application waits in `NEEDS_INPUT`.
6. **Approve** with an HMAC bound to the exact field values and document hashes, using the approver `cli:apply-url`. This is a run-scoped approval: it does not change `settings.autoApprove` and it does not approve any other application.
7. **Send** only while `settings.submitEnabled` is on. The submit stage re-fills the form, re-hashes it, checks the kill switch and the daily / per-company / per-board caps immediately before its one click. If sending is off, the application stays `APPROVED` and the command says so.
8. **Update `links-status.csv`** (silently skipped if Excel holds the file open).

The command runs a `links`-mode run focused on this job and this application. It does not run search, and it does not touch other rows in the queue. It forces `stages.applications` on for its own process only; that setting is never persisted. A paused agent is not overridden.

## JSON contract

Exit code 0 prints one object:

| Field | Meaning |
|---|---|
| `ok` | The run completed and neither the job nor the application ended in `FAILED`. A "Needs you" hand-off can still be `ok: true`. |
| `url` | The normalized job URL. |
| `jobId` | `jobs.id`. |
| `company`, `title` | `null` while the posting has not been read yet. |
| `jobStatus` | Job status (`DISCOVERED`, `SHORTLISTED`, `BLOCKED`, `FAILED`, ...). |
| `applicationId`, `applicationStatus`, `ats` | `null` if no application was created. Statuses: `PREPARING`, `DOCS_READY`, `FORM_INSPECTED`, `FORM_FILLED`, `NEEDS_INPUT`, `READY_FOR_REVIEW`, `APPROVED`, `SUBMITTING`, `SUBMITTED`, `SUBMISSION_UNCONFIRMED`, `BLOCKED_CAPTCHA`, `AWAITING_VERIFICATION`, `VERIFICATION_EXPIRED`, `FAILED`, ... |
| `sent` | True only for `SUBMITTED`. |
| `sendingEnabled` | The current `settings.submitEnabled` (the kill switch). |
| `needsYou` | True when a human must act: sign in, solve a CAPTCHA, paste a security code, answer a form question, or turn sending on. |
| `reason` | The shortest explanation: the first open task, else the application/job reason. |
| `resume` | Path to the generated resume PDF, if one exists. |
| `dashboard` | Link to the application or job in the local dashboard. |
| `status` | The same plain-language line `links-status.csv` shows (`sent`, `applying`, `needs you: ...`, `not sent: ...`). |
| `runId` | The `agent_runs` row for this attempt. |
| `reviewOnly`, `created` | Whether `--review-only` was used, and whether this call created the job row. |

On a setup problem (exit 2) or an unexpected failure (exit 1), stdout has no JSON; the explanation is on stderr.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | The run finished. Read `sent` / `needsYou` / `reason` to see the outcome. |
| `1` | The run failed or the command crashed. The stderr message says why. |
| `2` | Setup problem, bad arguments, paused agent, or the run was cancelled (for example the candidate paused it mid-run). |

## How to report it

- `sent: true` → "Sent: {company} — {title}", plus the resume path and dashboard link.
- `needsYou: true` → say what the candidate has to do, quoting `reason`, and give the `dashboard` link. Never try to do the human step yourself.
- `applicationStatus: "APPROVED"` with `sendingEnabled: false` → "Filled and approved. Automatic submission is off in Settings; turn it on and the worker will send it."
- `ok: false` / exit 1 or 2 → report the error verbatim and stop. Do not retry with a browser tool.

## Safety rules

- **Human checks are never solved or bypassed.** A CAPTCHA, Cloudflare interstitial, login wall or emailed security code pauses the application and creates a task. No stealth, no fingerprint spoofing, no third-party CAPTCHA service.
- **The kill switch is never flipped by this command.** It only reads `settings.submitEnabled`; the submit stage checks it again immediately before clicking.
- **Caps still apply**: daily submissions, per company per 30 days, and per-board daily applies.
- **No fabrication**: resume text and answers come only from the candidate's files; the fact guard drops anything unsupported.
- **`links.csv` is read-only for the agent.** This command does not read it either; it inserts its one URL directly.
- **One run per board profile at a time.** Sessions are serialized per profile, so two parallel applies to the same board wait for each other. Run them one at a time.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `DATABASE_URL is not set` | Run `npm start` once; it creates `.env` and the database. |
| `The agent is paused` | Click **Resume** in the dashboard header, then run again. |
| `APPROVAL_HMAC_SECRET is missing or too short` | Run `npm start` once to generate it. `--review-only` does not need it. |
| `Claude Code CLI not found` / Ollama unreachable | Fix the model provider in **Settings → Models**, or start Ollama and pull the model. Jobs wait safely. |
| `Needs you: LinkedIn wants you to sign in` (or Indeed / ZipRecruiter) | `npm run connect -- linkedin --resume` (same for `indeed`, `ziprecruiter`). The candidate signs in; the agent never sees the password. |
| A CAPTCHA or security code | Open **Needs you** in the dashboard. For a parked Greenhouse code page: `npm run apply:finish -- --application <id>`, which opens a visible browser and waits while the candidate finishes. |
| Application stays `APPROVED` | **Settings → Submit approved applications automatically** is off, or a cap is reached. Turn it on / raise the cap; the worker will send it. |
| Direct employer link opens no window | It is headless by default. Add `--headed` (or set `CAREER_OPS_HEADED=1`). |
| `links-status.csv` did not change | Excel probably has it open. Close it; the run itself succeeded. |
| Rerunning the same URL | It resumes from the stored state. A terminal job reports its result instead of sending again. |
| No supported form | The application is parked with an "apply manually" task and a dashboard link. |
