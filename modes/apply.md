# Mode: apply — moved to `link-apply`

The old live application assistant is gone. It read the active Chrome tab, used Playwright MCP, and generated copy-paste answers from `scripts/apply-*.mjs` and `application/`. Those scripts no longer exist, and this repo no longer uses a browser extension.

Applying to one job is now one command:

```bash
npm run --silent apply:url -- --json "<job url>"
```

Read **`modes/link-apply.md`** for the flags, the JSON contract, exit codes, safety rules and troubleshooting.

Do not use `browser_navigate`, `browser_snapshot`, Claude in Chrome, Computer Use, or a Playwright MCP server. Do not edit `links.csv`. The command owns the browser and the submit guards.
