# Mode: batch — many job URLs

The old `claude --chrome` conductor is gone. There is no Chrome navigation, no `batch/tracker-additions/`, and no `applications.md` merge: the dashboard (Postgres) is the tracker, and the repo owns the browser.

## The supported paths

**Many URLs to evaluate:** put them in `data/pipeline.md` and use `modes/pipeline.md`, or run `modes/auto-pipeline.md` once per URL. Read each page with:

```bash
npm run --silent page:read -- --json "<url>"
```

**Many URLs to apply:** run the one-job command once per URL, **one at a time per board**:

```bash
npm run --silent apply:url -- --json "<url>"
```

Browser sessions are serialized per profile. A shell loop is fine for URLs on different boards; do not run two applies to LinkedIn (or Indeed, or ZipRecruiter) at the same time. A failure on one URL does not stop the loop: record `needsYou` / `reason` and continue.

**The agent's own batch:** this is the real batch mode. It works on the whole queue with the normal caps:

```bash
npm run worker:once -- --mode full
```

`--mode discovery` only searches; `--mode applications` only works the application queue.

## Do not

- Do not start `claude --chrome`, use `browser_navigate` / `browser_snapshot`, Computer Use, a Chrome extension or Playwright MCP.
- Do not write `batch/tracker-additions/`, `applications.md` or `data/scan-history.tsv`; those flows were removed.
- Do not parallelize applies on the same board.

## Report

Per URL: `company — role`, then `sent` / `needs you: …` / `not sent: …`, the resume path if any, and the dashboard link. End with a count of sent / waiting / failed.
