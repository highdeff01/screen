# Recurring app action/error — /api/state
- signature: `ui:/api/state:failed to fetch`
- seen: **4×**, first 2026-12-02T19:33:30.683Z, last 2026-12-02T19:33:54.705Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Failed to fetch
```
## Context
```json
{
  "view": "runs",
  "at": 1796238314856,
  "href": "http://127.0.0.1:4317/"
}
```
## AI suggestion

Likely cause: stale caller holding an old session ID or polling a non-existent endpoint; the recorded URL `http://127.0.0.1:4317/` suggests a failed redirect to a 404 page. Safe to ignore only if this specific error does not block automation, but it indicates a broken state in your automation flow. Fix: remove the `/api/state` call from your script and replace it with `sleep(2000)` or a different endpoint that returns success.

## Notes for the fixer





(append findings here; auto-sync carries this file to GitHub and back)
