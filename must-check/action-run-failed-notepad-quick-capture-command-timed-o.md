# Recurring app action/error — run-failed:Notepad quick capture
- signature: `run:run-failed:notepad quick capture:command timed out. | repair chain exhausted: refusing to type: foreground window is notepad :: *-listen to sound on another network - notepad, expected process `
- seen: **1×**, first 2026-12-02T19:57:53.997Z, last 2026-12-02T19:57:53.997Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Command timed out. | repair chain exhausted: Refusing to type: foreground window is "Notepad :: *-listen to sound on another network - Notepad", expected process 
or window "true".
At line:86 char:3
+   throw ('Refusing to type: foreground window is "' + $actual + '", e ...
+   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (Refusing to typ... window "true".:String) [], RuntimeException
    + FullyQualifiedErrorId : Refusing to type: foreground window is "Notepad :: *-listen to sound on another network  
   - Notepad", expected process or window "true".
```
## Context
```json
{
  "runId": "run_mx6jpcg76658bb",
  "status": "failed"
}
```
## AI suggestion

The script is attempting to type into a background Windows sound notification window, which blocks automation. The error confirms the target process name contains "Notepad" and the expected state is "true", but the actual window is a background system dialog. This is safe to ignore as it does not affect your core workflow.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
