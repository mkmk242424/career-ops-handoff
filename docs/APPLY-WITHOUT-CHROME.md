# Apply to a job without a browser extension

The agent used to hand job applications to Claude in Chrome: Claude read the active tab, filled the form and clicked Submit through the extension. That path is gone. The repo now owns the browser and exposes one command:

```bash
npm run apply:url -- --url "https://..."
```

Same result, no extension, no MCP server, no copy-paste. Claude Code (or any other agent) runs the command and reads its JSON.

## One-time setup

These are the same requirements as the rest of the agent:

| What | How |
|---|---|
| Node 24+ | `node --version` |
| Database | `npm start` once. It creates `.env` (`DATABASE_URL`, `APPROVAL_HMAC_SECRET`), starts Postgres in Docker and applies migrations. |
| Chromium | `npx playwright install chromium` |
| Google Chrome | Board profiles (LinkedIn, Indeed, ZipRecruiter) use real Chrome. |
| Board sign-ins | `npm run connect -- linkedin`, then `indeed`, `ziprecruiter`. The candidate signs in; the agent never sees the password. |
| Model | **Settings → Models**. The command exits with a clear message if the model is unavailable. |
| Sending on | **Settings → Submit approved applications automatically**. `submitEnabled` must be on for the final click. The command never turns it on. |

`settings.stages.applications` does **not** need to be on. The command turns it on for its own run only; the setting is not persisted. A paused agent is never overridden.

## The command

```bash
# apply and send (when Sending is on)
npm run apply:url -- --url "https://job-boards.greenhouse.io/acme/jobs/123"

# fill the form and stop before approval/sending
npm run apply:url -- --url "https://job-boards.greenhouse.io/acme/jobs/123" --review-only

# show the browser window for a direct employer link
npm run apply:url -- --url "https://jobs.lever.co/acme/abc" --headed

# machine-readable: one JSON object on stdout
npm run --silent apply:url -- --json "https://job-boards.greenhouse.io/acme/jobs/123"
```

| Flag | Effect |
|---|---|
| `--url <url>` (or a positional URL) | The job link. LinkedIn, Indeed, ZipRecruiter, Google Jobs, or a direct employer / ATS page. |
| `--review-only` | Prepare the resume and fill the real form, then stop at `READY_FOR_REVIEW`. No approval, no submit. |
| `--headed` | Visible window for direct employer links. Board profiles are always visible. |
| `--note "<text>"` | Store a note with the job. |
| `--json` | One JSON object on stdout; logs still go to `data/logs/`. |
| `--help` | Usage. |

Use `npm run --silent ...` when another program parses the JSON: `--silent` removes npm's banner from stdout.

## What it does

1. Inserts the URL as a pasted job, deduplicated per posting. It never writes `links.csv`.
2. Opens the posting in the matching signed-in profile and reads title, company, location, description and apply URL.
3. Picks the form: the board's own form (LinkedIn Easy Apply, Indeed Apply, ZipRecruiter 1-Click) or the employer's ATS (Greenhouse, Lever, Ashby, Workday, Workable, Eightfold, Phenom, Gem, email).
4. Writes a resume tailored to the posting and, when the form allows it, a cover letter. Every line is fact-guarded against `cv.md`, `config/profile.yml`, `config/application-answers.yml` and `data/facts.yml`.
5. Reads the real form, fills it, uploads the files and reads every value back.
6. Approves with an HMAC bound to the exact field values and document hashes (approver `cli:apply-url`). The approval is valid for this package only.
7. Sends only while `settings.submitEnabled` is on. Immediately before the one click, the submit stage re-fills the form, re-hashes it, re-checks the kill switch and the daily / per-company / per-board caps.
8. Updates `links-status.csv` (skipped if Excel has it open).

It runs a `links`-mode run focused on this one job. Search does not run, and no other row in the queue is touched.

## What comes back

With `--json`, stdout is one object. Example shape (ids shortened):

```json
{
  "ok": true,
  "url": "https://job-boards.greenhouse.io/acme/jobs/123",
  "jobId": "3f2c…",
  "company": "Acme",
  "title": "Senior AI Engineer",
  "jobStatus": "SHORTLISTED",
  "applicationId": "9a71…",
  "applicationStatus": "SUBMITTED",
  "ats": "greenhouse",
  "sent": true,
  "sendingEnabled": true,
  "needsYou": false,
  "reason": null,
  "resume": "output/acme-senior-ai-engineer-2026-11-14.pdf",
  "dashboard": "http://127.0.0.1:3000/applications/9a71…",
  "status": "sent",
  "runId": "c04e…",
  "reviewOnly": false,
  "created": true
}
```

| Field | Meaning |
|---|---|
| `sent` | True only for `SUBMITTED`. |
| `needsYou` | A human must sign in, solve a CAPTCHA, paste a security code, answer a question, or turn sending on. |
| `reason` | Why, in one line. |
| `status` | The same line `links-status.csv` shows: `sent`, `applying`, `needs you: …`, `not sent: …`. |
| `sendingEnabled` | Current kill switch. If the application is `APPROVED` and this is false, turn Sending on and the worker will send it. |
| `applicationStatus` | `READY_FOR_REVIEW`, `APPROVED`, `SUBMITTED`, `SUBMISSION_UNCONFIRMED`, `NEEDS_INPUT`, `BLOCKED_CAPTCHA`, ... |
| `resume` | Path to the generated resume, if any. |
| `dashboard` | Local dashboard page for this application or job. |

Exit codes: `0` finished (read `sent` / `needsYou`), `1` run failed, `2` setup problem / bad arguments / paused / cancelled. On `1` and `2` the explanation is on stderr, not in JSON.

## Safety

- **Human checks are never solved.** CAPTCHA, Cloudflare, login walls and Greenhouse's emailed security code pause the application and create a **Needs you** task.
- **No stealth, no fingerprint spoofing**, and no third-party CAPTCHA service.
- **The kill switch is independent.** `apply:url` reads `submitEnabled`; it never writes it. The submit stage checks it again just before clicking.
- **Caps still apply**: daily submissions, per company per 30 days, per-board daily applies.
- **No fabrication.** The fact guard drops any resume line or answer not supported by the candidate's files.
- **`links.csv` is the candidate's.** The command inserts its own URL; it never reads or writes that file.
- **One apply at a time per board.** Browser sessions are serialized per profile.

## Claude Code and other agents

The repo ships a Claude Code skill and slash command:

- `/job-apply <job URL>` runs `npm run --silent apply:url -- --json <URL>` and reports `sent` / `needsYou` / `reason` / `dashboard`.
- A bare job URL in `/career-ops` routes to the same command.
- The skill explicitly forbids Claude in Chrome, the browser extension, `browser_navigate` / `browser_snapshot`, Computer Use and Playwright MCP.

Agents treat the command as a black box: run it, read the JSON, report. They do not open the page, inspect the worker or edit `links.csv`. The permission entries for the two commands are in `.claude/settings.local.json`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `DATABASE_URL is not set` | `npm start` once. |
| `The agent is paused` | Click **Resume** in the dashboard header. |
| `APPROVAL_HMAC_SECRET is missing or too short` | `npm start` once. `--review-only` works without it. |
| Claude CLI missing / Ollama unreachable | Fix **Settings → Models**, or start Ollama and pull the model. |
| LinkedIn / Indeed / ZipRecruiter wants a sign-in | `npm run connect -- <board> --resume` and sign in. |
| CAPTCHA or emailed security code | **Needs you** in the dashboard. For a parked Greenhouse code page: `npm run apply:finish -- --application <id>`; it opens a visible window and waits while the candidate finishes. |
| Application stays `APPROVED` | **Settings → Submit approved applications automatically** is off, or a cap is reached. Fix it; the worker sends it. |
| No browser window for a direct link | It is headless by default: add `--headed`. |
| `links-status.csv` did not update | Excel has it open. Close it; the run itself succeeded. |
| Same URL again | Resumes the stored job; a terminal job reports its state instead of sending twice. |
| No supported form | The application is parked with an "apply manually" task and a dashboard link. |

See also: `modes/link-apply.md` (the SOP and JSON contract), `docs/ARCHITECTURE.md` (how the stages fit), `README.md` (the user's view).
