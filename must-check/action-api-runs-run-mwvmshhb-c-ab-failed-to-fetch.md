# Recurring app action/error — /api/runs/run_mwvmshhb36c5ab
- signature: `ui:/api/runs/run_mwvmshhb#c#ab:failed to fetch`
- seen: **4×**, first 2026-11-25T08:18:52.707Z, last 2026-11-25T23:07:49.531Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Failed to fetch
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

Likely stale caller holding an old run ID; endpoint likely deleted or updated since last fetch. Safe to ignore if no other errors occur, but fix by removing the polling loop for this specific URL and updating the call to use a fresh ID.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
