# Recurring app action/error — run-failed:Aim proof: Notifications
- signature: `run:run-failed:aim proof: notifications:refusing to click: foreground window is ccleaner :: ccleaner: custom clean results, expected process or window sightline profile. at line:# char:# + throw (refu`
- seen: **1×**, first 2026-11-26T21:30:47.299Z, last 2026-11-26T21:30:47.299Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Refusing to click: foreground window is "CCleaner :: CCleaner: Custom Clean results", expected process or window 
"Sightline Profile".
At line:86 char:3
+   throw ('Refusing to click: foreground window is "' + $actual + '",  ...
+   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (Refusing to cli...tline Profile".:String) [], RuntimeException
    + FullyQualifiedErrorId : Refusing to click: foreground window is "CCleaner :: CCleaner: Custom Clean results", ex 
   pected process or window "Sightline Profile". | repair chain exhausted: Window "Sightline Profile" was found but Windows would not bring it to the foreground after title-bar click. 
Foreground is "CCleaner :: CCleaner: Custom Clean results".
At line:201 char:3
+   throw ('Window "' + $label + '" was found but Windows would not bri ...
+   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (Window "Sightli...Clean results".:String) [], RuntimeException
    + FullyQualifiedErrorId : Window "Sightline Profile" was found but Windows would not bring it to the foreground af 
   ter title-bar click. Foreground is "CCleaner :: CCleaner: Custom Clean results".
```
## Context
```json
{
  "runId": "run_mwy2d9ux419ad8",
  "status": "needs_review"
}
```
## AI suggestion

The automation script is attempting to click a notification, but the foreground window is blocked by another application called "CCleaner". This causes the script to fail. It is safe to ignore this error if you are not interacting with that specific CCleaner window; however, since it appears in your run history, it may indicate a stale automation state or a persistent UI conflict. The smallest fix is to delete the failed run record for "Notifications" and retry the action manually to verify the window is no longer blocked.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
