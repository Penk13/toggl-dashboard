# Toggl Dashboard

Personal Toggl Track dashboard running as a Cloudflare Worker behind Cloudflare Access.

**Live:** https://toggl-dashboard.penk13.workers.dev/ (login required)

## Features
- Range views (`?days=7|14|30|90|180|365`, max 366) and day view (`?day=YYYY-MM-DD`)
- Time by tag → project → task, list or donut chart
- Tag filter (`?tag=Name`)
- Hours chart: one line row per tag (per project when filtered) plus a total row, each on its
  own scale with a dashed average line; per day up to 59d, per week to 179d, per month after. Right side: total, average, change vs previous period.
  Hover highlights a column across rows; click a day for its day view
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
