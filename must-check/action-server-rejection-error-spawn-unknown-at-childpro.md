# Recurring app action/error — server-rejection
- signature: `crash:server-rejection:error: spawn unknown at childprocess.spawn (node:internal/child_process:#:#) at spawn (node:child_process:#:#) at execfile (node:child_process:#:#) at file:///c`
- seen: **1×**, first 2026-12-02T03:49:51.377Z, last 2026-12-02T03:49:51.377Z
- status: new
## Error
```
Error: spawn UNKNOWN
    at ChildProcess.spawn (node:internal/child_process:486:11)
    at spawn (node:child_process:860:9)
    at execFile (node:child_process:352:17)
    at file:///C:/Users/Dan/.config/freebuff-desktop/local-projects/40af3ced-48bf-4a9d-a8b7-cb42815bab8f/server/agent-awareness.js:75:5
    at new Promise (<anonymous>)
    at recentCommitAgeMs (file:///C:/Users/Dan/.config/freebuff-desktop/local-projects/40af3ced-48bf-4a9d-a8b7-cb42815bab8f/server/agent-awareness.js:74:10)
    at refreshSignals (file:///C:/Users/Dan/.config/freebuff-desktop/local-projects/40af3ced-48bf-4a9d-a8b7-cb42815bab8f/server/agent-awareness.js:153:21)
    at startAgentWatch (file:///C:/Users/Dan/.config/freebuff-desktop/local-projects/40af3ced-48bf-4a9d-a8b7-cb42815bab8f/server/agent-awareness.js:175:3)
    at Server.onListening (file:///C:/Users/Dan/.config/freebuff-desktop/local-projects/40af3ced-48bf-4a9d-a8b7-cb42815bab8f/server/index.js:5261:3)
    at Server.wrapper (node:events:639:12)
```
## Context
```json
{
  "detail": null
}
```
## Notes for the fixer
(append findings here; auto-sync carries this file to GitHub and back)
