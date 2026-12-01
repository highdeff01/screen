# Recurring app action/error — /api/runs/run_mwvmshhb36c5ab
- signature: `ui:/api/runs/run_mwvmshhb#c#ab:request timed out.`
- seen: **5×**, first 2026-11-25T21:43:18.207Z, last 2026-11-25T22:34:27.346Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Request timed out.
```
## Context
```json
{
  "view": "runs",
  "at": 1795581373360,
  "href": "http://127.0.0.1:4317/"
}
```
## AI suggestion

The script is polling a non-existent endpoint (`/api/runs/run_mwvmshhb36c5ab`) that the backend has already deleted or reset. This stale caller causes infinite retries and timeouts. Fix by removing the polling logic for this specific run ID or updating the URL to reflect the new endpoint structure if one exists.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
