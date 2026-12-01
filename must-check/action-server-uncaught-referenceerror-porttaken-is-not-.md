# Recurring app action/error — server-uncaught
- signature: `crash:server-uncaught:referenceerror: porttaken is not defined at server.<anonymous> (file:///c:/users/dan/.config/freebuff-desktop/local-projects/#af#ced-#bf-#a#d-a#b#-cb#bab#f/serv`
- seen: **1×**, first 2026-11-29T00:47:57.012Z, last 2026-11-29T00:47:57.012Z
- status: new
## Error
```
ReferenceError: portTaken is not defined
    at Server.<anonymous> (file:///C:/Users/Dan/.config/freebuff-desktop/local-projects/40af3ced-48bf-4a9d-a8b7-cb42815bab8f/server/index.js:5164:16)
    at Server.emit (node:events:514:20)
    at emitErrorNT (node:net:2478:8)
    at process.processTicksAndRejections (node:internal/process/task_queues:90:21)
```
## Context
```json
{
  "detail": null
}
```
## Notes for the fixer
(append findings here; auto-sync carries this file to GitHub and back)
