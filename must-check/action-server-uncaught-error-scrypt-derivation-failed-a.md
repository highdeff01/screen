# Recurring app action/error — server-uncaught
- signature: `crash:server-uncaught:error: scrypt derivation failed at object.scryptsync (node:internal/crypto/scrypt:#:#) at seed (file:///c:/users/dan/.config/freebuff-desktop/local-projects/#af`
- seen: **1×**, first 2026-12-02T03:54:36.746Z, last 2026-12-02T03:54:36.746Z
- status: new
## Error
```
Error: scrypt derivation failed
    at Object.scryptSync (node:internal/crypto/scrypt:71:37)
    at seed (file:///C:/Users/Dan/.config/freebuff-desktop/local-projects/40af3ced-48bf-4a9d-a8b7-cb42815bab8f/server/store.js:137:10)
    at readDb (file:///C:/Users/Dan/.config/freebuff-desktop/local-projects/40af3ced-48bf-4a9d-a8b7-cb42815bab8f/server/store.js:714:10)
    at db (file:///C:/Users/Dan/.config/freebuff-desktop/local-projects/40af3ced-48bf-4a9d-a8b7-cb42815bab8f/server/store.js:718:27)
    at ensureToolFiles (file:///C:/Users/Dan/.config/freebuff-desktop/local-projects/40af3ced-48bf-4a9d-a8b7-cb42815bab8f/server/index.js:4862:13)
    at Server.onListening (file:///C:/Users/Dan/.config/freebuff-desktop/local-projects/40af3ced-48bf-4a9d-a8b7-cb42815bab8f/server/index.js:5205:3)
    at Server.wrapper (node:events:639:12)
    at Server.emit (node:events:526:24)
    at emitListeningNT (node:net:2485:10)
    at process.processTicksAndRejections (node:internal/process/task_queues:89:21)
```
## Context
```json
{
  "detail": null
}
```
## Notes for the fixer
(append findings here; auto-sync carries this file to GitHub and back)
