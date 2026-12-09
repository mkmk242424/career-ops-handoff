---
name: career-ops
description: AI job search command center -- evaluate offers, generate CVs, scan portals, apply to a pasted job link, track applications
user_invocable: true
args: mode
argument-hint: "[<job URL> | scan | apply <URL> | oferta | ofertas | pdf | batch | tracker | pipeline | contacto | training | project | interview-prep]"
---

# career-ops -- Router

## Browsers: the repo owns them

**Never use Claude in Chrome, the browser extension, `browser_navigate` / `browser_snapshot`, Computer Use, or a Playwright MCP server for this repo.** The repo has its own Playwright profiles, its own form filler and its own submit guards. Two commands cover every page:

| Need | Command |
|---|---|
| Apply to one job URL | `npm run --silent apply:url -- --json "<url>"` |
| Read one job page (read-only) | `npm run --silent page:read -- --json "<url>"` |

Both are black boxes. Run the command, read its JSON, report the result in plain language. Do not open the page yourself, do not inspect or reimplement the worker, and do not edit `links.csv` (only the candidate writes it).

## Mode Routing

Determine the mode from `{{mode}}`:

| Input | Mode |
|-------|------|
| (empty / no args) | `discovery` -- show the command menu |
| A URL to a job posting, no sub-command | **`link-apply`** |
| `apply` or `apply <URL>` | **`link-apply`** |
| JD text (no URL), no sub-command | **`auto-pipeline`** |
| `oferta` | `oferta` |
| `ofertas` | `ofertas` |
| `contacto` | `contacto` |
| `deep` | `deep` |
| `pdf` | `pdf` |
| `training` | `training` |
| `project` | `project` |
| `tracker` | `tracker` |
| `pipeline` | `pipeline` |
| `scan` | `scan` |
| `batch` | `batch` |
| `patterns` | `patterns` |

**Apply routing:** any job link (`https://...`) means `link-apply`. Read `modes/link-apply.md` and run the one command it gives you. The command inserts the link, reads the posting in the right signed-in profile, tailors the resume from `cv.md`, fills the form, approves it and sends it through the same kill switch, caps and approval HMAC as the worker. It stops at sign-in walls, CAPTCHAs and security codes and asks the candidate. `--review-only` fills the form and stops before approval.

**Scan routing:** `scan` runs the repo's own discovery (`npm run worker:once -- --mode discovery`), not a browser. Read `modes/scan.md`.

**Auto-pipeline detection:** if `{{mode}}` is not a known sub-command and contains JD text (keywords: "responsibilities", "requirements", "qualifications", "about the role", "we're looking for", company name + role), run `auto-pipeline`. If it is a URL to a job posting, run `link-apply` instead. Auto-pipeline evaluates, reports and makes the PDF; it does not submit. Apply afterwards with `link-apply` if the candidate wants to.

If `{{mode}}` is not a sub-command and doesn't look like a JD or a URL, show discovery.

---

## Discovery Mode (no arguments)

Show this menu:

```
career-ops -- Command Center

Available commands:
  /career-ops <job URL> → APPLY: resume + form + send through the repo's own browser
  /career-ops {JD text} → AUTO-PIPELINE: evaluate + report + PDF (no send)
  /career-ops pipeline  → Process pending URLs from inbox (data/pipeline.md)
  /career-ops oferta    → Evaluation only A-F (no auto PDF)
  /career-ops ofertas   → Compare and rank multiple offers
  /career-ops contacto  → LinkedIn power move: find contacts + draft message
  /career-ops deep      → Deep research prompt about company
  /career-ops pdf       → PDF only, ATS-optimized CV
  /career-ops training  → Evaluate course/cert against North Star
  /career-ops project   → Evaluate portfolio project idea
  /career-ops tracker   → Application status overview
  /career-ops scan      → Search the job sources once (no applying)
  /career-ops batch     → Batch processing with parallel workers
  /career-ops patterns  → Analyze rejection patterns and improve targeting

Apply: /career-ops apply <job URL>   (add --review-only to stop before sending)
Inbox: add URLs to data/pipeline.md → /career-ops pipeline
Or paste a JD directly to run the full evaluation pipeline.
```

---

## Context Loading by Mode

After determining the mode, load the necessary files before executing:

### Modes that require `_shared.md` + their mode file:
Read `modes/_shared.md` + `modes/{mode}.md`

Applies to: `auto-pipeline`, `oferta`, `ofertas`, `pdf`, `contacto`, `pipeline`, `scan`, `batch`

### Standalone modes (only their mode file):
Read `modes/{mode}.md`

Applies to: `link-apply`, `tracker`, `deep`, `training`, `project`, `patterns`

`link-apply` is intentionally standalone: the command does the work, so the router does not need the candidate's CV or profile in context.

### Modes delegated to subagent:
For `scan` and `pipeline` (3+ URLs), launch as Agent with the content of `_shared.md` + `modes/{mode}.md` injected into the subagent prompt.

```
Agent(
  subagent_type="general-purpose",
  prompt="[content of modes/_shared.md]\n\n[content of modes/{mode}.md]\n\n[invocation-specific data]",
  description="career-ops {mode}"
)
```

Do **not** delegate `link-apply`: it is one command with a JSON result, so run it in the main session and report the result.

Execute the instructions from the loaded mode file.

---

## Older mode files

`modes/pt/`, `modes/fr/` and `modes/de/` are translations and may still describe Playwright or a removed tracker flow. If any mode file tells you to use `browser_navigate`, `browser_snapshot`, a Chrome extension, Computer Use, or `scripts/apply-*.mjs`, **ignore that step**. Use `npm run page:read` to read a page, `npm run apply:url` to apply, and the dashboard for the tracker.
