# Architecture

Jobs come in two ways and meet at `SHORTLISTED`.

```
 search (each full / discovery run, every settings.schedule.intervalMinutes)
   job-alerts: Indeed / ZipRecruiter alert e-mails ──▶ employer boards to scan
   discovery:  job_sources (company boards on Greenhouse / Ashby / Lever, JSearch, Remotive, We Work Remotely,
               HN "Who is hiring", signed-in LinkedIn / Indeed / ZipRecruiter at human pace; a challenge pauses the source)
   expire:     postings gone from their feed ──▶ EXPIRED
        │
        ▼
   jobs row: DISCOVERED ──normalize──▶ VERIFIED / DUPLICATE   (dedup by URL, fingerprint, description; ATS record wins)
        │  triage: rules first (title filter from portals.yml, markets, remote policy, pay floor, posting age),
        │          then the quick AI sort (relevance >= thresholds.triageMinRelevance) ──▶ TRIAGED / REJECTED
        │  evaluate: full AI review, score 1-5 from settings.weights, report in reports/ ──▶ EVALUATED
        ▼          score >= thresholds.shortlist ──▶ SHORTLISTED, else ARCHIVED
   jobs row: SHORTLISTED ◀──────────────────────────────────────────────────────┐
                                                                                 │
 you ──paste──▶ links.csv                                                        │
                   │  link-intake (every ~10 s, and between rounds of work)      │
                   ▼                                                             │
              jobs row: DISCOVERED  (source manual:links, one key per posting)   │
                   │  link-open: the board's signed-in Chrome profile reads the posting
                   │             sign-in wall / CAPTCHA / Cloudflare ──▶ BLOCKED + "Needs you"
                   └─────────────────────────────────────────────────────────────┘

   planner: pasted links first (paste order), then found jobs by score. Found jobs only while younger than
            maxJobAgeDays; US-remote (markets.fallbackCountries) only when nothing else is waiting. A posting both
            pasted and found gets one application. adapterFor(applicationUrl):
              board page  ──▶ LinkedIn Easy Apply / Indeed Apply / ZipRecruiter 1-Click
              employer link ─▶ Greenhouse / Lever / Ashby / Workday / Workable / Eightfold / Phenom / Gem / email
              neither ──────▶ "apply manually" task
        ▼
   applications: PREPARING ──prepare──▶ DOCS_READY ──inspect──▶ FORM_INSPECTED ──fill──▶ READY_FOR_REVIEW
                 (tailored resume +       (read the form)        (answers, uploads,
                  cover letter, fact-                             read back every value)
                  guarded against cv.md)
        │  auto-approve: HMAC approval bound to the exact field values + document hashes
        │                (found jobs also need score >= shortlist and a fresh posting; pasted links do not)
        ▼
   APPROVED ──submit──▶ SUBMITTED / SUBMISSION_UNCONFIRMED
        (kill switch, caps, re-fill + re-hash before the one click; Greenhouse security code
         ──▶ AWAITING_VERIFICATION + "Needs you": the user pastes it)
        │
        ▼
   mail-sync (Gmail, every 2 min, new mail only): employer replies ──▶ interview / rejected / offer
   recruiter-mail (Gmail, every 5 min): recruiter outreach ──▶ recruiter_threads; sent job links ──▶ enqueueLink; routine reply sent, else Gmail draft + task
   inbox-scan (own 2-min timer, rules only, runs while paused): all application mail in the inbox,
   sent by the agent or by hand ──▶ Email tracker (/tracker): got / in progress / no answer / not got
   links-status.csv and the dashboard show every step
```

`npm run apply:url -- --url <url>` enters the same link path for one URL, without `links.csv`: `enqueueLink()` inserts the job, and a focused `links` run claims only that job and its application.

## Processes

- **Worker** (`apps/worker/src/main.ts`): one scheduler loop. Each step runs the application tick stages (`link-intake`, planner, needs-input resolver, gap-interview, mail-sync, recruiter-mail, verification-resume), then drains the row stages (`link-open`, normalize, triage, evaluate, prepare, inspect, fill, auto-approve, submit) until nothing is due. A **run** (`agent_runs`; from the dashboard, the interval schedule, or `worker:once`) starts with the search ticks (`job-alerts`, `discovery`, `expire`) in `full` / `discovery` mode, and ends with `report-reconcile` and `task-cleanup`. `links` mode skips search and drains only `link-open` plus the application stages. Rows are leased, so a crash leaves nothing half-claimed. A failing row backs off and becomes `FAILED` with a task after its attempts.
- **One URL on demand** (`apps/worker/src/apply-url.ts`): `npm run apply:url` inserts the link with `enqueueLink()` (no `links.csv` write), starts a `links` run, and restricts every claim to that job (`RunnerDeps.focusJobId`). It forces `stages.applications` on for its own process only, approves with the approver `cli:apply-url` (unless `--review-only`), and never changes `settings.submitEnabled`. `npm run page:read` uses the same profiles read-only.
- Pasted links and found jobs both start in `DISCOVERED`; the claim's source filter (`RowStage.source`) gives `manual:links` rows to `link-open` and every other row to `normalize`.
- AI usage: triage and evaluate yield to applications (`reserveForApplications` in `stage.ts`): they wait while an application needs AI work and keep a reserve of the daily calls for applications.
- **Dashboard** (`apps/web`): reads the same Postgres. Its actions (run, approve, answer a question, settings) write rows the worker picks up.
- **Browser profiles** (`data/browser-profile/<key>`): one persistent profile per board and per ATS, one session at a time per profile. Board profiles are real Chrome, visible, signed in by the user with `npm run connect`. Claude Code and other agents never drive a browser themselves; they call `npm run apply:url` / `npm run page:read`.

## Data

Postgres tables: `jobs`, `job_sources` (one row per search source / board account: config, counters, sign-in flag, pause), `triage_results`, `evaluations`, `applications`, `application_fields`, `documents`, `approvals`, `submission_attempts`, `human_tasks`, `agent_events`, `settings`, `standing_answers`, `llm_calls`. Status machines live in `packages/core/src/status.ts`, and every change goes through `packages/db/src/transition.ts`. `job_sources` is seeded from `portals.yml` when empty (`npm run seed:sources` refreshes it).

## Safety lines

- Human checks are reported, never solved. Board searching stops on a challenge and asks the user.
- Generated text is fact-guarded against the user's own files.
- Nothing is submitted without a valid approval bound to the exact content, inside the `settings.submitEnabled` kill switch and the submission caps.
