# Recurring app action/error — run-failed:Vision proof: Save profile
- signature: `run:run-failed:vision proof: save profile:ui element not found: “click save profile” in sightline profile after trying [click save profile | save profile], an ocr read and a vision fallback (element not`
- seen: **1×**, first 2026-12-02T20:19:35.884Z, last 2026-12-02T20:19:35.884Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
UI element not found: “Click Save profile” in Sightline Profile after trying [Click Save profile | Save profile], an OCR read and a vision fallback (element not present). | repair chain exhausted: Screen check could not read the screenshot: Request timed out
```
## Context
```json
{
  "runId": "run_mx6khatubea2c4",
  "status": "failed"
}
```
## AI suggestion

The script is likely polling a non-existent endpoint or failing to detect UI changes due to stale state. The error explicitly states the OCR read timed out and the repair chain exhausted, confirming the element isn't present in the current screenshot. Fix by adding `sleep(100)` after the failed action attempt to allow UI updates before retrying.

## Notes for the fixer





(append findings here; auto-sync carries this file to GitHub and back)
