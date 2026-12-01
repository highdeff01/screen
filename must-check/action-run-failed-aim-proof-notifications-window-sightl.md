# Recurring app action/error — run-failed:Aim proof: Notifications
- signature: `run:run-failed:aim proof: notifications:window sightline profile was found but windows would not bring it to the foreground after title-bar click. foreground is ccleaner :: ccleaner: custom clean resu`
- seen: **1×**, first 2026-11-26T21:31:40.883Z, last 2026-11-26T21:31:40.883Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Window "Sightline Profile" was found but Windows would not bring it to the foreground after title-bar click. 
Foreground is "CCleaner :: CCleaner: Custom Clean results".
At line:201 char:3
+   throw ('Window "' + $label + '" was found but Windows would not bri ...
+   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (Window "Sightli...Clean results".:String) [], RuntimeException
    + FullyQualifiedErrorId : Window "Sightline Profile" was found but Windows would not bring it to the foreground af 
   ter title-bar click. Foreground is "CCleaner :: CCleaner: Custom Clean results". | repair chain exhausted: Window "Sightline Profile" was found but Windows would not bring it to the foreground after title-bar click. 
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
  "runId": "run_mwy2h35rbb7997",
  "status": "needs_review"
}
```
## AI suggestion

The script is attempting to bring the "Sightline Profile" window to the foreground, but it is blocked by a CCleaner window that has already captured focus. This is safe to ignore if you are not actively using Sightline and do not need notifications from it. The fix is to remove `Notifications` from your screen automation targets or exclude the Sightline profile ID in your script configuration.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
