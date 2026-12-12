# HappiMynd Status

Uptime tracker for HappiMynd's websites, apps, APIs and server services.

- **Status page:** hosted on Vercel from `site/` (static, no build step).
- **Checks:** `.github/workflows/check.yml` runs `scripts/check.mjs` every 5 minutes on GitHub Actions.
- **Results:** written to the `data` branch (a single commit, replaced each run). The page reads them from `raw.githubusercontent.com`. Vercel ignores that branch.
- **Alerts:** a service that fails 2 checks in a row (about 10 minutes) gets a GitHub issue labelled `outage`. The issue closes itself when the service recovers. SSL certificates with under 7 days left also open an issue. Watch this repo (or its issues) to get the emails.

## What is monitored

Everything is listed in [`services.json`](services.json). Each entry is a URL that must return HTTP 200–399, optionally containing a piece of text (`contains`).

The `server` entry calls `https://happimynd.com/api/status/services` with the `STATUS_TOKEN` repository secret. That endpoint (Laravel, `StatusController`) reports the systemd services, queue worker, local ports, database and disk space on the EC2 server, and each of those shows up as its own row.

## Adding a service

Add an entry to `services.json` with a new unique `id`, `name`, `group` and `url`, then push. Don't change an existing `id`, because history is keyed by it.

## Running locally

```
node scripts/check.mjs /tmp/uptime-data
```

To preview the page against that data, serve `site/` with the data folder copied into it as `_data`, and open `/?data=/_data`.

## Limits

- GitHub may delay scheduled runs by several minutes when it is busy.
- GitHub disables scheduled workflows in repos with no activity for 60 days. If the page says results are old, re-enable the workflow under the Actions tab.
