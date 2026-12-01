# Recurring app action/error — /api/runs/run_mx12gycv6e06d3
- signature: `ui:/api/runs/run_mx#gycv#e#d#:failed to fetch`
- seen: **2×**, first 2026-11-29T00:40:03.313Z, last 2026-11-29T00:41:24.539Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Failed to fetch
```
## Context
```json
{
  "view": "runs",
  "at": 1795910029662,
  "href": "http://127.0.0.1:57468/"
}
```
## AI suggestion

The screen-automation script is attempting to refresh a page or reload data for the run ID `run_mx12gycv6e06d3` but receiving a "Failed to fetch" error, indicating the endpoint no longer exists or returns 404. This suggests a stale caller holding an old session ID while the underlying API has been updated or removed. The fix is to clear the screen-automation cache and restart the automation script to re-establish a fresh connection to the current endpoint state.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
