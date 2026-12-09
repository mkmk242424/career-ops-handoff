---
description: Apply to one job URL with the repo's own browser (no Chrome extension)
argument-hint: "<job URL> [--review-only]"
allowed-tools: Bash(npm run --silent apply:url:*), Bash(npm run apply:url:*)
---

Apply to the job in `$ARGUMENTS`.

From the repo root, run this shape, with the URL in double quotes and any flag after it:

```
npm run --silent apply:url -- --json "<job URL>" [--review-only]
```

- Replace `<job URL>` with the URL from `$ARGUMENTS`. Quote it: job links often contain `&`.
- Add `--review-only` only when the candidate asked to review before sending, and only after the closing quote.
- Do not add any other flags.

`--silent` suppresses npm's own banner, so stdout is one JSON object. The command can take several minutes (it reads the posting, writes a tailored resume, fills the form and sends it). Do not interrupt it and do not run it twice.

## Report the result

- **Exit code 0** — parse the JSON and answer in plain language:
  - `sent: true` → "Sent: {company} — {title}". Include the resume path and dashboard link.
  - `needsYou: true` → say exactly what the candidate must do (`reason`), and give the `dashboard` link. This is a sign-in wall, CAPTCHA, security code or a question the form asked.
  - otherwise → say what happened (`status`, `applicationStatus`) and give the dashboard link.
  - If `sendingEnabled` is false and `applicationStatus` is `APPROVED`, say: "Automatic submission is off in Settings; turn it on and the worker will send it."
  - Keep it short. Do not print the raw JSON unless the candidate asks.
- **Exit code 2** — a setup problem (database not running, `.env` missing, agent paused, approval secret missing, model unavailable, unusable link). Quote the message from stderr and stop.
- **Exit code 1** — the run failed. Quote the error from stderr and give the dashboard link if the JSON printed one. Do not retry with a different tool.

## Hard rules

- **Never use Claude in Chrome, the browser extension, `browser_navigate` / `browser_snapshot`, Computer Use, or a Playwright MCP server.** The command owns the browser.
- Do not open the job URL yourself.
- Do not edit `links.csv`, `config/`, or any other repo file.
- Do not inspect the worker, the database, or the command's source. The command is the whole interface.
- Do not add `--review-only` unless the candidate explicitly asks to review before sending.
