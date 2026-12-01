# Recurring app action/error — run-failed:Untitled workflow
- signature: `run:run-failed:untitled workflow:timed out after #ms waiting for window to be present: untitled - notepad at line:# char:# + ... not $met) { throw timed out after #ms waiting for window to be p`
- seen: **1×**, first 2026-11-25T02:12:43.975Z, last 2026-11-25T02:12:43.975Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Timed out after 15000ms waiting for window to be present: Untitled - Notepad
At line:44 char:18
+ ... not $met) { throw 'Timed out after 15000ms waiting for window to be p ...
+                 ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (Timed out after...itled - Notepad:String) [], RuntimeException
    + FullyQualifiedErrorId : Timed out after 15000ms waiting for window to be present: Untitled - Notepad | repair chain exhausted: No window matching title "Untitled - Notepad" or process "".
At line:114 char:21
+ ...  $target) { throw ('No window matching title "' + $title + '" or proc ...
+                 ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (No window match... or process "".:String) [], RuntimeException
    + FullyQualifiedErrorId : No window matching title "Untitled - Notepad" or process "".
```
## Context
```json
{
  "runId": "run_mwvhjmuw1f569a",
  "status": "failed"
}
```
## AI suggestion

The script is polling a specific URL (`https://www.google.com/search?q=Untitled+Notepad`) repeatedly, but the page has been removed or blocked. This stale polling loop causes the timeout. The fix is to stop polling that URL and use `sleep(100)` instead of `waitUntilVisible`.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
