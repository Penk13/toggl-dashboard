# Toggl Dashboard

Personal Toggl Track dashboard running as a Cloudflare Worker behind Cloudflare Access.

**Live:** https://toggl-dashboard.penk13.workers.dev/ (login required)

## Features
- Range views (`?days=7|14|30|90|180|365`, max 366) and day view (`?day=YYYY-MM-DD`)
- Time by tag → project → task, list or donut chart
- Tag filter (`?tag=Name`)
- Hours chart: one bar row per tag (per project when filtered), shared scale, per day/week/month
  by range, with total and change vs the previous period; hover highlights a column across rows
- Cached Toggl data (10 min fresh, `?refresh=1` to force); `?sample=1` for fake data
- Archive: Toggl's API only serves the last ~3 months, so a daily cron (03:00 Jakarta)
  copies that window into the `ARCHIVE_KV` namespace (one key per month, no expiry).
  Days older than 90 are read from there. The header shows the last sync time.
  Edits in Toggl to entries older than 90 days are not picked up.

## Backup
Settings → Data export → Time entries in Toggl exports a full year as CSV (free plan).
Do it yearly as an offline copy; don't commit it (contains personal data).

## Files
- `worker.js` — Worker (no deps)
- `wrangler.toml` — Worker config
- `toggl_dashboard.py` — original local Python version (stdlib only)

## Deploy
```sh
npx wrangler secret put TOGGL_API_TOKEN
npx wrangler kv namespace create ARCHIVE_KV   # once; put the id in wrangler.toml
npx wrangler deploy
```

Local dev: copy `.dev.vars.example` to `.dev.vars`, then `npx wrangler dev`.
Run the archive sync locally: `npx wrangler dev --test-scheduled`, then open `/__scheduled`.
