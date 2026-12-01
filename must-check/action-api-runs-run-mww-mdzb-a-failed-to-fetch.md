# Recurring app action/error — /api/runs/run_mww08mdzb6709a
- signature: `ui:/api/runs/run_mww#mdzb#a:failed to fetch`
- seen: **2×**, first 2026-11-25T18:05:34.842Z, last 2026-11-25T18:08:07.685Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Failed to fetch
```
## Context
```json
{
  "view": "runs",
  "at": 1795629987712,
  "href": "http://127.0.0.1:4317/"
}
```
## AI suggestion

Likely cause: stale caller from a previous run that still holds the old `run_mww08mdzb6709a` ID; the endpoint no longer exists or is invalid. Safe to ignore if this error does not affect other runs. Fix: remove the `/api/runs/run_mww08mdzb6709a` action from your script and retry only the current valid run ID.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
