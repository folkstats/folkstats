# Recorded sessions for the bot bench

On 2026-12-13 one person approved sharing [session 1](session-001.json),
eight page views from the local example. The short and full checks both
require at least one recording and check each session separately.

Obtain permission before recording. Use an ordinary browser to navigate
the example in `packages/web/example` by hand. Read the tracker's page
views in arrival order, excluding prefetches and server reports. Never
save a network export, request body, address, user agent, ID or real URL.

Use the next free number, for example `session-002.json`.
These two fields are the entire file. This illustration is synthetic.

```json
{"automation":[],"pages":[[0,"/"],[8100,"/pricing"]]}
```

- Copy the first page's automation flags, using an empty list if absent.
  The only names are `webdriver` and `headless`, each at most once.
- For each view use elapsed milliseconds from the first view and only
  the public path `/`, `/pricing` or `/tag`. Omit query strings. Stop before
  30 minutes. Use 1 to 240 views per file and at most 30 files of at most
  16 KiB each.
- Review the sanitized values with the person and get explicit permission
  to share them before saving. Run `pnpm bots:bench` and update
  [the results](../../../docs/bot-detection.md). Each recording is expected
  to stay clear. The table numbers them in filename order.
