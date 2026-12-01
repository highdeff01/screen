# Recurring app action/error — run-failed:Aim proof: Notifications
- signature: `run:run-failed:aim proof: notifications:ui element not found: “notifications” in sightline profile after trying [notifications], an ocr read (window not found) and a vision fallback (window not found)`
- seen: **1×**, first 2026-11-27T11:29:45.048Z, last 2026-11-27T11:29:45.048Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
UI element not found: “Notifications” in Sightline Profile after trying [Notifications], an OCR read (window not found) and a vision fallback (window not found). | repair chain exhausted: Refusing to send keys: foreground window is "Freebuff :: Freebuff: The free coding agent", expected process or window 
"Sightline Profile".
At line:86 char:3
+   throw ('Refusing to send keys: foreground window is "' + $actual +  ...
+   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (Refusing to sen...tline Profile".:String) [], RuntimeException
    + FullyQualifiedErrorId : Refusing to send keys: foreground window is "Freebuff :: Freebuff: The free coding agent 
   ", expected process or window "Sightline Profile".
```
## Context
```json
{
  "runId": "run_mwywaa9bb595bf",
  "status": "failed"
}
```
## AI suggestion

**Most Likely Happening:**
- A user is trying to interact with the Sightline Profile, but the UI element is not found.
- The error message indicates that the foreground window is "Freebuff :: Freebuff: The free coding agent".
- The error is caused by a mismatch between the expected process or window name and the actual one.

**Safety to Ignore:**
- No immediate action is required as the error is not critical and the user is interacting with a valid profile.

**Smallest Concrete Fix:**
- **File:** `Sightline Profile`
- **Change:** Ensure the user is interacting with the correct profile and that the correct window or process is being used.

## Notes for the fixer















(append findings here; auto-sync carries this file to GitHub and back)
