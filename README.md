# career-ops

The agent looks for jobs that fit you on its own, every few hours. For each good match it writes a resume tailored to that job from your real CV, fills in the application and sends it. You can also paste job links you found yourself into a spreadsheet, and those go first. **Or hand it one link and it does just that job**, with no browser extension involved. You step in only when a site asks a human to prove it's human.

## How it picks jobs

- **Where it looks:** about 140 companies' own job pages (Greenhouse, Ashby, Lever), Google Jobs (JSearch), Remotive, We Work Remotely, Hacker News "Who is hiring", your signed-in LinkedIn / Indeed / ZipRecruiter (slowly, like a person would), and job alert emails in your Gmail.
- **Which jobs pass:** the job titles in `portals.yml` (AI / ML / full-stack / data / software, intermediate and senior), Canada remote or hybrid (no fully on-site), US remote only if it says people in Canada can apply and only when nothing Canadian is waiting, no stated pay below your minimum in `config/profile.yml`, and posted within the last 14 days (**Settings → Max posting age**).
- **Then two AI reviews:** a quick sort (is it relevant?) and a full score out of 5. Jobs at or above **Settings → Shortlist** are applied to.

Links you paste skip all of these checks: you already chose them.

## Every day

1. Leave it running. Check the dashboard at http://127.0.0.1:3000:
   - **Email tracker** (the home page): every company your inbox has application emails from, whether the agent applied or you did, sorted into got it / in progress / no answer yet / not got. Gmail is read every 2 minutes (read-only, no AI, also while paused) and the page updates on its own.
   - **Applications:** what the agent prepared and sent, with its resume and answers.
   - **Needs you:** security codes to paste, CAPTCHAs to finish by hand, sign-ins.
   - **Settings:** search on/off, how often it runs, sending on/off, scores and daily limits.
2. Found a job yourself? Open **`links.csv`** in the project folder, paste one link per row, and save. Within a minute the agent picks it up. **`links-status.csv`** shows each link's progress: `queued`, `applying`, `sent`, `needs you: …` or `not sent: …`.

Want that one job handled right now? Run:

```
npm run apply:url -- --url "<job link>"
```

It does only that job: reads the posting, writes the resume, fills the form and sends it. Add `--review-only` to see the filled form before it is sent. In Claude Code, `/job-apply <job link>` runs the same command. No browser extension is needed; see `docs/APPLY-WITHOUT-CHROME.md`.

Pasted links can be **LinkedIn, Indeed, ZipRecruiter, Google Jobs**, or direct employer links (Greenhouse, Lever, Ashby, Workday, Workable, Eightfold, Phenom, Gem, or an "apply by email" address).

## Start it

```
npm start
```

This starts the database (Docker), the agent and the dashboard, and prints a one-time login link for the dashboard.

## One-time setup

| What | How |
|---|---|
| Install | `npm install`, then `npx playwright install chromium`. Needs Node 24+, Docker and Google Chrome. |
| Your CV | `cv.md` in the project folder. It's the only source of facts for every resume. |
| Your details | `config/profile.yml` (copy `config/profile.example.yml`). Name, email, phone, links, work authorization, the roles you want, your pay minimum. |
| What to search | `portals.yml`: the companies to watch and the job-title words to keep or skip. |
| Search keys (optional) | `JSEARCH_API_KEY` in `.env` (a free RapidAPI key) turns on Google Jobs (JSearch). |
| Standard answers | `config/application-answers.yml`. Answers to common form questions (salary, notice period, how you heard). |
| Resume look | `config/cv-template.html`. |
| Sign in to the boards | `npm run connect -- linkedin`, then the same for `indeed` and `ziprecruiter`. A Chrome window opens and you sign in yourself. The agent never sees your password. |
| Gmail (optional) | `GMAIL_IMAP_USER` + `GMAIL_IMAP_APP_PASSWORD` in `.env` (a Gmail app password). Used to read employer replies. |
| Workday accounts | Created by the agent. If you already had one: `npm run workday:credential -- set <host>` in a normal terminal. |

## What the agent will not do

- **Make things up.** Every resume line and every answer is checked against `cv.md`, your profile and your answers file. Anything it can't support is dropped.
- **Get past human checks.** Greenhouse's emailed security code, CAPTCHAs and Cloudflare checks always come to you. The application waits, and **Needs you** says what to do.

Applying inside LinkedIn, Indeed or ZipRecruiter by software is against their terms of use. A high daily number can get the account restricted. **Settings → Per job board / day** caps it, and the default is 25.

## Where things live

```
links.csv              you paste links here (the agent never changes it)
links-status.csv       the agent's progress per link
portals.yml            companies to watch and job-title filters for the search
cv.md                  your CV: the source of every resume
config/                your profile, standard answers, resume template
reports/               the full AI review of each scored job
data/                  your private data: browser sign-ins, encrypted Workday passwords, confirmed skills (facts.yml)
output/                every resume and cover letter PDF that was generated
apps/worker/           the agent: search / links -> review -> resume -> fill -> send
apps/web/              the dashboard
packages/apply/        one form filler per site (LinkedIn, Indeed, ZipRecruiter, Greenhouse, Workday, ...)
packages/sources/      job search sources, reads job pages, detects sign-in walls / human checks
packages/core|db|llm/  shared rules, database, AI client
modes/                 Claude Code chat modes (apply a link, scan, evaluate an offer)
docs/ARCHITECTURE.md   how the pieces fit together
docs/APPLY-WITHOUT-CHROME.md  one-command applying, setup and troubleshooting
```

## Useful commands

| Command | What it does |
|---|---|
| `npm start` | Start everything. |
| `npm run connect -- <board> --resume` | Sign in again after a board paused itself on a human check. |
| `npm run browser:login -- greenhouse` | Sign in to MyGreenhouse in the agent's browser. |
| `npm run worker:once -- --mode discovery` | Search once now (no applying), then exit. |
| `npm run apply:url -- --url "<link>"` | Apply to one job now; add `--review-only` to stop before sending. |
| `npm run page:read -- "<link>"` | Read one posting (title, company, description, apply URL) without applying. |
| `npm run jobs:refilter` | Re-check found jobs after you change the title or location rules. |
| `npm run apply:retry` | Send failed applications through again after a fix. |
| `npm run dashboard:login` | A fresh dashboard login link. |
| `npm test` | Run the tests. |

## License

MIT. See `LICENSE` and `LEGAL_DISCLAIMER.md`.
