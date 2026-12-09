# career-ops for other coding agents

Read `CLAUDE.md`: the layout, the flow of a found job and a pasted link, and the rules (never get past a human check, never fabricate, never write the user's files) apply to every agent working in this repo.

## Applying to a job

Use the repo command. Do not use a browser tool.

```bash
npm run --silent apply:url -- --json "<job url>"
```

- It inserts the link (deduplicated, `links.csv` is not touched), reads the posting in the repo's signed-in Playwright profile, writes a resume, fills the form, approves the exact package and sends it while `settings.submitEnabled` is on.
- Add `--review-only` to fill the form and stop before approval/sending.
- Run one apply at a time per board; sessions are serialized per profile.
- The command is a **black box**: run it, parse the JSON on stdout, report `sent` / `needsYou` / `reason` / `dashboard`. Exit `2` is a setup problem, `1` is a failed run; both explain themselves on stderr. Do not inspect or reimplement its stages.

To read a posting without applying:

```bash
npm run --silent page:read -- --json "<job url>"
```

## Never

- **Never use Claude in Chrome, a browser extension, `browser_navigate` / `browser_snapshot`, Computer Use or a Playwright MCP server.** The repo owns the browser.
- Never solve or bypass a CAPTCHA, Cloudflare check, login wall or emailed security code. Report it as a "Needs you" task.
- Never edit `links.csv`, `cv.md`, `config/*`, `portals.yml`, `data/*`, `reports/*`, `output/*` or `interview-prep/*`. They are the user's.
- Never fabricate a resume line, an answer, a score or a sent application.
- Never send by any path other than the repo pipeline with `settings.submitEnabled` on.
