# Handoff: set up career-ops for a new person

You are a Claude Code agent on a **new person's computer**. Your job is to get this job-application agent running
for **them**, end to end, with as little work from them as possible. The code is already written and works; you are
installing it, personalizing it, and getting it running, not rewriting it. Fix bugs you hit on this machine, but don't
redesign anything.

Read this whole file first, then `CLAUDE.md` (repo rules, binding), `README.md` (the user's view) and
`docs/ARCHITECTURE.md` (the flow).

## What the project is

A local job agent. It:

1. **Searches** for jobs on its own (company job boards on Greenhouse / Ashby / Lever, JSearch, Remotive, We Work Remotely,
   HN "Who is hiring", the person's signed-in LinkedIn / Indeed / ZipRecruiter, job-alert emails).
2. **Filters** them by rules (titles, countries, remote policy, pay floor, posting age), then has the model sort and score them.
3. For each good match, **writes a tailored resume + cover letter** from the person's real CV (a fact guard drops anything
   not in their CV), **fills the application** and, if the person allows it, **submits** it.
4. Takes **pasted links** (`links.csv`, or `npm run apply:url -- --url <link>`) that skip the filters.
5. **Watches Gmail** (read-only, IMAP app password): an Email tracker of every company that replied, and a recruiter-mail
   stage that tracks recruiter conversations, queues the job links they send, and drafts (or, if allowed, sends) routine replies.
6. A **dashboard** at http://127.0.0.1:3000: Email tracker, Applications, Recruiters, Needs you, Settings.

Stack: Node 24 TypeScript (no build step, native type stripping), Postgres in Docker, Next.js dashboard, Playwright for the
agent's own browser, the AI via the person's **Claude subscription through the `claude -p` CLI** (no API key needed).

## Non-negotiable rules (from CLAUDE.md; keep them)

- **Never fabricate.** Every resume line and answer comes from `cv.md`, `config/profile.yml`,
  `config/application-answers.yml` and `data/facts.yml`. If you don't know a fact about the person, **ask them**; never guess
  dates, titles, degrees, skills, work authorization or salary.
- **Never get past a human check.** CAPTCHAs, Cloudflare, emailed security codes and login walls go to the person
  ("Needs you"). Don't add stealth or bypass code.
- **Never type their passwords.** They sign in themselves (`npm run connect -- <board>`) and create the Gmail app password themselves.
- **Their files are theirs:** `cv.md`, `config/*`, `portals.yml`, `links.csv`, `data/*`, `output/*`, `reports/*`. Don't commit them.
- **Submitting stays off** (`submitEnabled=false`, `autoApprove=false`) until the person explicitly tells you to turn it on.
- Tell them plainly: automated applying inside LinkedIn / Indeed / ZipRecruiter breaks those sites' terms and can get the
  account restricted. The default board cap is 25/day.

## Step 0: get the code onto this machine

Easiest: `git clone https://github.com/mkmk242424/career-ops-handoff.git career-ops` (the full project, no personal data; start with `HANDOFF.md`). Otherwise, the person should have received **`career-ops-clean.zip`** (made by `scripts/export-clean.ps1` on the original machine;
it contains the code and none of the original owner's data). Unzip it to a folder with **no spaces** in the path,
e.g. `C:\career-ops` or `~/career-ops`, and run Claude Code from there. Then:

```
git init && git add -A && git commit -m "initial import"
```

(The upstream open-source project is https://github.com/santifer/career-ops, but this copy has many changes on top of it;
use the zip, not a fresh clone.)

## Step 1: install the prerequisites (check each one, install what's missing)

| Need | Check | Notes |
|---|---|---|
| Node.js 24+ | `node -v` | winget `OpenJS.NodeJS` / brew `node@24` / nvm |
| Docker Desktop (running) | `docker info` | Postgres runs in it (`docker compose up -d postgres`) |
| Google Chrome | | the agent's browser profiles and `npm run connect` |
| Claude Code CLI, signed in | `claude -p "say ok"` | this is the AI for every stage; it uses their subscription |
| Git | `git --version` | |
| (optional) Ollama | `ollama list` | only for the local resume engine / "free mode"; skip unless asked |

Then in the project folder:

```
npm install
npx playwright install chromium
cp .env.example .env        # Windows: copy .env.example .env
```

`npm start` generates `APPROVAL_HMAC_SECRET`, `DASHBOARD_TOKEN` and `CREDENTIALS_KEY` into `.env` by itself.
Leave `ANTHROPIC_API_KEY` empty (the subscription CLI is used).

## Step 2: interview the person (one short round of questions, then fill the files)

Ask for **their resume** first (PDF, DOCX or pasted text) and get the rest from it. Ask only for what the resume
doesn't say. Use AskUserQuestion with a few questions at a time, not a long questionnaire.

Collect:

- **Contact:** full name, email, phone, city / province-or-state / country, LinkedIn, GitHub, portfolio.
- **Target:** job titles they want (and ones to skip), seniority, industries.
- **Where:** countries they can work in, remote / hybrid / on-site, willing to relocate?
- **Work authorization:** citizen / PR / visa, needs sponsorship now or later, for each country they target.
- **Pay:** target range and the walk-away minimum, currency.
- **Standard form answers:** notice period / start date, how they heard about the job, years of experience per main skill,
  whether to answer the voluntary demographic questions (default: "decline to answer").
- **Gmail:** do they want the email tracker and recruiter replies? (needs a Gmail app password, see step 4)
- **How hands-off:** review each application before sending (safe default), or let it auto-submit? Auto-send routine
  recruiter replies, or draft only?

Then write:

| File | From | How |
|---|---|---|
| `cv.md` | their resume | Clean markdown of their real CV. Keep every fact, add none. Show it to them and ask them to confirm. |
| `config/profile.yml` | `config/profile.example.yml` | Their contact details, target roles, compensation, location, visa status. |
| `config/application-answers.yml` | `config/application-answers.example.yml` (keys only, values blank) | Fill every value for the new person. Some keys are Canada-specific (`canada_authorized`, `gta_cities`, `in_office_gta`): find where `packages/apply` reads them and adapt to the person's country. Anything you don't know: ask, or leave it blank so the form parks in "Needs you". |
| `data/facts.yml` | | Skills they confirm they have that aren't spelled out in the CV. Only what they confirm. |
| `portals.yml` | `templates/portals.example.yml` | `title_filter` (positive / negative words), `search_queries`, `tracked_companies`. Target their field. |
| `config/cv-template.html` | `templates/cv-template.html` | Copy it; only change the style if they want. |

## Step 3: remove the original owner's assumptions from the code

The code was tuned for one person (a software / AI engineer in Ontario, Canada). Search and adapt:

```
grep -rniE "canada|ontario|toronto|kasbarian|mathew|varta" apps packages scripts modes --include=*.ts --include=*.mjs --include=*.md
```

- **Markets:** `packages/core/src/settings.ts` (`markets` defaults: `countries: ['CA','US']`) and
  `packages/core/src/lib/rules.ts` (the "US-fallback only when open to candidates in Canada" logic). Set these for the
  new person's countries. Prefer changing the setting (dashboard **Settings**, or `updateSettings`) over the code
  default; change code only where Canada is hard-coded.
- **Search terms:** run `npm run seed:sources` after `portals.yml` and the profile are done.
- **Paths:** `scripts/score-loop.mjs` has a hard-coded `C:/Users/varta/...` default; change it or leave that optional script alone.
- **Tests and comments** that mention the original owner's name or school: swap in a neutral name (e.g. "Jane Smith")
  so nothing personal ships, and keep the tests passing.
- `scripts/general-resume.ts` mirrors the original owner's target titles; retarget it.

Then run `npm test`, `npm run typecheck` and `npx tsc --noEmit -p apps/web`. Fix only what breaks on this machine.
(A `workday.test.ts` failure existed before the handoff and isn't caused by setup.)

## Step 4: connect their accounts (the person does the sign-ins)

- **Job boards:** `npm run connect -- linkedin`, then `indeed`, then `ziprecruiter`. A Chrome window opens; **they** sign in.
  Skip any board they don't use.
- **Gmail:** ask them to turn on 2-step verification and create an app password at
  https://myaccount.google.com/apppasswords. They paste it into `.env` themselves:
  `GMAIL_IMAP_USER=<their gmail>` and `GMAIL_IMAP_APP_PASSWORD=<app password>`. You never see or type it.
- **Optional search keys** in `.env` (free tiers): `JSEARCH_API_KEY` (RapidAPI), `ADZUNA_APP_ID` / `ADZUNA_APP_KEY`, `JOOBLE_API_KEY`.

## Step 5: first run, safely

1. `npm start` (Postgres + worker + dashboard; prints a one-time dashboard login link). Keep it running in a background
   terminal. `npm run dashboard:login` mints a new link.
2. Settings stay at the safe defaults: `stages.applications` **off**, `autoApprove` off, `submitEnabled` off, `schedule.mode` manual.
3. `npm run worker:once -- --mode discovery`: one search. Check that jobs are found and filtered sensibly (dashboard,
   or `docker exec <postgres container> psql -U careerops -d careerops -c "select status, count(*) from jobs group by 1"`).
   Too many or too few? Adjust `portals.yml` / markets, then `npm run jobs:refilter`.
4. Pick one real posting and run `npm run apply:url -- --url "<link>" --review-only`. Open the generated resume PDF in
   `output/` and the filled answers with the person. **They** must say the resume is accurate before anything is sent.
5. Only when they say so: turn on `stages.applications`, then `submitEnabled`, then (if they want it hands-off)
   `autoApprove` and `schedule.mode = 'interval'`, all in dashboard **Settings**. Set the daily caps in `settings.submissions`
   to what they're comfortable with.
6. Recruiter mail: `settings.recruiterMail.enabled` on; `autoReply` only if they agreed to auto-send routine replies.

## Step 6: hand it over

Tell the person, in plain words:

- How to start it (`npm start`) and where the dashboard is.
- **Needs you** is where CAPTCHAs, security codes and sign-ins wait for them; check it daily.
- Paste their own links into `links.csv`; progress shows in `links-status.csv`.
- How to stop sending instantly: Settings, turn **Submit** off.
- Interviews and recruiter messages that need a human show up on **Recruiters** and **Needs you**, with Gmail drafts ready.

Write what you set up (choices they made, accounts connected, settings changed) into a short `SETUP-NOTES.md` in the
project folder (it's theirs; don't commit it if they push the repo anywhere), and save the key preferences to your
memory for future sessions.

## Optional extras the original owner used (only if the new person asks)

- **Claude applies in their own Chrome** (Claude in Chrome extension) instead of the repo's browser, with a fresh tailored
  resume per job: `node --env-file-if-exists=.env scripts/tailor-job.ts --jd <jd.txt> --title "<t>" --company "<c>" --out output/chrome/<company>/Resume.pdf`.
  This overrides the CLAUDE.md "repo owns the browser" rule, so only do it if they ask, and then write that preference to memory.
- **Free mode** (`npm run free-mode`): local Ollama model only, zero Claude usage. See `docs/LOCAL_RESUME_ENGINE.md`.
