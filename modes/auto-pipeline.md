# Mode: auto-pipeline — evaluate a pasted JD

When the candidate pastes **JD text** with no sub-command, run the evaluation pipeline: read the JD, score it A-F, write the report, make the PDF. This mode does **not** submit anything.

If the input is only a **URL to a job posting**, do not run this mode: route to `link-apply` (`modes/link-apply.md`) so the repo reads the page, fills the form and sends it.

## Step 0 — Get the JD

**If the input is a URL** (for context or a manual evaluation):

1. **Repo browser first:** `npm run --silent page:read -- --json "<url>"`. It renders SPAs (Lever, Ashby, Greenhouse, Workday), returns title / company / location / description / apply URL, and saves a screenshot. This is the replacement for `browser_navigate` + `browser_snapshot`.
2. **WebFetch:** static pages only.
3. **WebSearch:** find the same posting on a site that serves static HTML.
4. **Ask the candidate** to paste the text or share a screenshot if all three fail.

Never use Claude in Chrome, the browser extension, Computer Use, `browser_navigate` / `browser_snapshot`, or a Playwright MCP server.

**If the input is JD text**, use it directly.

## Step 1 — Evaluation A-F

Run exactly the same evaluation as `oferta`: read `modes/oferta.md` and produce all blocks A-F. Read `cv.md`, `modes/_profile.md` and `article-digest.md` (if it exists) first.

## Step 2 — Save the report

Save the full evaluation in `reports/{###}-{company-slug}-{YYYY-MM-DD}.md` using the header format from `modes/oferta.md`, including `**URL:**`.

## Step 3 — Generate the PDF

Run the `pdf` pipeline (`modes/pdf.md`). Every line must survive the fact guard: only `cv.md`, `config/profile.yml`, `config/application-answers.yml` and `data/facts.yml`.

## Step 4 — Form answers

**If you have the job URL and the candidate wants the real form filled:** run

```bash
npm run --silent apply:url -- --json --review-only "<url>"
```

That reads the actual form, answers it from the candidate's files, uploads the resume, and stops at `READY_FOR_REVIEW`. It does not approve or send. Report `status` and `needsYou` from its JSON; if it returns questions, show them to the candidate.

**If you only have JD text**, write draft answers in the report as `## G) Draft Application Answers`, using the generic questions below. These are drafts for the candidate to paste; they are not submitted by this mode.

### Generic questions

- Why are you interested in this role?
- Why do you want to work at [Company]?
- Tell us about a relevant project or achievement
- What makes you a good fit for this position?
- How did you hear about this role?

### Tone for form answers

**Position: "I'm choosing you."** The candidate has options and is choosing this company for concrete reasons.

- **Confident without arrogance:** "I've spent the past year building production AI agent systems — your role is where I want to apply that experience next."
- **Selective without conceit:** "I've been intentional about finding a team where I can contribute meaningfully from day one."
- **Specific and concrete:** always reference something real from the JD or the company, and something real from the candidate's experience.
- **Direct, no fluff:** 2-4 sentences per answer. No "I'm passionate about..." or "I would love the opportunity to...".
- **Show the proof, don't claim it:** instead of "I'm great at X", write "I built X that does Y".

Framework per question:

- **Why this role?** → "Your [specific thing] maps directly to [specific thing I built]."
- **Why this company?** → something concrete: "I've been using [product] for [time/purpose]."
- **Relevant experience?** → one quantified proof point: "Built [X] that [metric]."
- **Good fit?** → "I sit at the intersection of [A] and [B], which is exactly where this role lives."
- **How did you hear?** → honest: "Found through [source], evaluated against my criteria, and it scored highest."

**Language:** the language of the JD (EN default).

## Step 5 — Tracker

The dashboard (Postgres) is the tracker. Do **not** hand-edit `data/applications.md` or any tracker file; the evaluation already exists as `reports/{###}-...md`.

If the candidate wants to apply, continue with:

```bash
npm run --silent apply:url -- --json "<url>"
```

## If a step fails

Continue with the remaining steps and mark the failed one as pending. Never invent a missing score, a PDF path, or a sent application.
