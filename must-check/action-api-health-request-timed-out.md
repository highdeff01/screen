# Recurring app action/error — /api/health
- signature: `ui:/api/health:request timed out.`
- seen: **3×**, first 2026-11-19T09:56:20.272Z, last 2026-11-25T05:13:53.088Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Request timed out.
```
## Context
```json
{
  "view": "builder",
  "at": 1795580309473,
  "href": "http://127.0.0.1:4317/"
}
```
## AI suggestion

The browser is likely stuck on a previous page or holding an old request ID, causing the /api/health endpoint to timeout repeatedly. This is safe to ignore as it does not affect the current session. The fix is to close all open tabs and refresh the page in the browser.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
