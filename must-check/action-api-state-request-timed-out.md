# Recurring app action/error — /api/state
- signature: `ui:/api/state:request timed out.`
- seen: **6×**, first 2026-12-03T01:20:38.039Z, last 2026-12-03T01:21:05.156Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Request timed out.
```
## Context
```json
{
  "view": "runs",
  "at": 1796242246900,
  "href": "http://127.0.0.1:4317/"
}
```
## AI suggestion

Most likely a stale caller is polling an endpoint that no longer exists or the page has been refreshed, causing the script to request a URL it cannot resolve. It is safe to ignore if this error does not affect your automation's core functionality. The smallest concrete fix is to add a `setTimeout` delay before retrying the `/api/state` call in the main loop.

## Notes for the fixer



(append findings here; auto-sync carries this file to GitHub and back)
