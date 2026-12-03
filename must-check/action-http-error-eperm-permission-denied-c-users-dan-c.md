# Recurring app action/error — http-error
- signature: `server:http-error:eperm, permission denied: c:\users\dan\.config\freebuff-desktop\local-projects\#af#ced-#bf-#a#d-a#b#-cb#bab#f\data\vision-worker`
- seen: **2×**, first 2026-12-02T19:41:48.287Z, last 2026-12-03T01:34:57.452Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
EPERM, Permission denied: 'C:\Users\Dan\.config\freebuff-desktop\local-projects\40af3ced-48bf-4a9d-a8b7-cb42815bab8f\data\vision-worker'
```
## Context
```json
{
  "code": 400,
  "method": "POST",
  "url": "/api/vision"
}
```
## AI suggestion

The error indicates a permission issue preventing the script from writing to the vision-worker data directory. This is not safe to ignore as it blocks automation functionality. The fix is to add `chmod +w` to the file path in your Node.js code before attempting the write operation.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
