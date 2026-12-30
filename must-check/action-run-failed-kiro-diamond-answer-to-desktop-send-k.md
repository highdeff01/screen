# Recurring app action/error — run-failed:Kiro diamond answer to Desktop
- signature: `run:run-failed:kiro diamond answer to desktop:“send kiro prompt” reported success, but nothing on screen changed and no check confirmed it. | repair chain exhausted: “send kiro prompt (alternative)” reporte`
- seen: **1×**, first 2026-12-29T09:40:37.273Z, last 2026-12-29T09:40:37.273Z
- status: new
## Error
```
“Send Kiro prompt” reported success, but nothing on screen changed and no check confirmed it. | repair chain exhausted: “Send Kiro prompt (alternative)” reported success, but nothing on screen changed and no check confirmed it.
```
## Context
```json
{
  "runId": "run_my8ijblh7ae93c",
  "status": "failed"
}
```
## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
- Finding: Enter/Return submission now gets up to 2.5 seconds of screen re-sampling if the first frame is unchanged, so asynchronous replies are not rejected before the UI paints. Added a regression test for this delay.
