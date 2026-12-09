# Mode: pipeline — process the URL inbox

`data/pipeline.md` is the candidate's inbox of job links. `/career-ops pipeline` processes the `- [ ]` items under **Pendientes**.

**No Playwright, no `browser_navigate` / `browser_snapshot`, no Chrome extension.** The repo reads pages and applies through its own browser profiles.

## For each pending URL

Decide from the request:

- **Default: evaluate only.** Read the posting, then run the A-F evaluation + report + PDF (`modes/auto-pipeline.md` steps 1-3). This keeps the inbox as an evaluation queue and does not send anything.
- **If the candidate says "apply":** run the one-job command (below). Add `--review-only` only if they ask to review before sending.

### Read the posting

```bash
npm run --silent page:read -- --json "<url>"
```

- `ok: true` → use `title`, `company`, `location` and `description` from the JSON.
- `needsYou: true` → mark the item `[!]` with the challenge (sign-in, CAPTCHA, Cloudflare). Do not try to get past it.
- `local:` prefix → read the local file with the Read tool, as before.
- A URL that is a PDF → read it with the PDF/Read tool.

### Evaluate (default)

Follow `modes/auto-pipeline.md`: score A-F, save `reports/{###}-{company-slug}-{YYYY-MM-DD}.md`, make the PDF. Do not approve or submit.

### Apply (when asked)

```bash
npm run --silent apply:url -- --json "<url>"
```

Report `sent`, `needsYou`, `reason`, `resume` and `dashboard` from the JSON. Run applies **one at a time per board**; browser sessions are serialized per profile.

## Update the inbox

`data/pipeline.md` is the candidate's file. Change only the line for the URL you processed; never rewrite the whole file or add URLs yourself.

- Evaluated → move to **Procesadas**: `- [x] #NNN | URL | Company | Role | Score/5 | PDF ✅`
- Applied → record the result and the dashboard link: `- [x] #NNN | URL | Company | Role | sent | dashboard`
- Failed / needs the candidate → `- [!] URL — reason` and leave it pending if it is retryable.
- A URL that was already processed → leave it alone; if the report already exists, link it instead of duplicating.

## Many URLs

Process them sequentially by default. You may evaluate several in parallel subagents (read-only), but **never run two applies to the same board at once**. If the candidate wants the agent's own queue processed in one go, use:

```bash
npm run worker:once -- --mode full
```

That runs search, evaluation and applications under one run with the normal caps.

## Report numbering

Use the next number after the highest existing prefix in `reports/`. The worker may already have written a report for a URL it evaluated; reuse that file rather than creating a second one.

## Summary

```
| # | Company | Role | Score | PDF | Result |
|---|---------|------|-------|-----|--------|
```
