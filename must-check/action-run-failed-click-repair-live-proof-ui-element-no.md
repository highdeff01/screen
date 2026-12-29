# Recurring app action/error — run-failed:Click repair live proof
- signature: `run:run-failed:click repair live proof:ui element not found: “not a control on this screen” in sightline accounts after trying [not a control on this screen | not a control on | this screen], an ocr `
- seen: **2×**, first 2026-12-03T21:16:08.668Z, last 2026-12-03T21:19:50.496Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
UI element not found: “Not a control on this screen” in Sightline Accounts after trying [Not a control on this screen | Not a control on | this screen], an OCR read (no line in “Sightline Accounts” reads as “Not a control on this screen” or “Not a control on” or “this screen”) and a vision fallback (element not present). | repair chain exhausted: UI element not found: “Username” in Sightline Accounts after trying [Username], an OCR read (OCR read was not JSON: {"ok":true,"ms":111,"captureMs":110,"decodeMs":480,"inkMs":1976,"image":"C:\\Users\\Dan\\.config\\freebuff-desktop\\local-projects\\40af3ced-48bf-4a9d-a8b7-cb42815bab8f\\data\\captures\\ocr_mx820s14af491a.png","origin":{"y":164,"x":290},"width":1164,"height":839,"contentTop":46,"title":"Sightline Ac) and a vision fallback (element not present).
```
## Context
```json
{
  "runId": "run_mx81zkma62aa31",
  "status": "failed"
}
```
## AI suggestion

The automation script is attempting to repair a broken UI element by repeatedly trying to locate the "Username" field in the "Sightline Accounts" section, which fails because OCR misidentifies the text and the element isn't present. This suggests an outdated or stale page state where the expected control no longer exists. It is safe to ignore this specific error if it does not impact your primary goal of viewing live proof; however, you must refresh the page in the browser before retrying the repair action.

## Notes for the fixer



(append findings here; auto-sync carries this file to GitHub and back)
