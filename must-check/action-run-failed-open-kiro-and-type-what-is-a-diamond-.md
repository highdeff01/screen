# Recurring app action/error — run-failed:open kiro and type what is a diamond
- signature: `run:run-failed:open kiro and type what is a diamond:no window matching title getting started - kiro or process . at line:# char:# + ... $target) { throw (no window matching title + $title + or proc ... + ~~~~~~~~`
- seen: **1×**, first 2026-11-28T17:57:59.802Z, last 2026-11-28T17:57:59.802Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
No window matching title "Getting started - Kiro" or process "".
At line:120 char:21
+ ...  $target) { throw ('No window matching title "' + $title + '" or proc ...
+                 ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (No window match... or process "".:String) [], RuntimeException
    + FullyQualifiedErrorId : No window matching title "Getting started - Kiro" or process "". | repair chain exhausted: Command timed out.
```
## Context
```json
{
  "runId": "run_mx0pbb7jc54d9d",
  "status": "failed"
}
```
## AI suggestion

The script is likely stuck in a retry loop or polling an endpoint that no longer exists, as the "Getting started" page has been removed. This causes the automation to fail repeatedly on every attempt. The fix is to add `break` after the failed action to stop the cycle and prevent further retries.

## Notes for the fixer























(append findings here; auto-sync carries this file to GitHub and back)
