# Recurring app action/error — run-failed:Aim proof: Notifications
- signature: `run:run-failed:aim proof: notifications:screen check could not reach “sightline profile”: // : the term // is not recognized as the name of a cmdlet, function, script file, or operable program. check `
- seen: **1×**, first 2026-11-26T11:18:16.738Z, last 2026-11-26T11:18:16.738Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Screen check could not reach “Sightline Profile”: // : The term '//' is not recognized as the name of a cmdlet, function, script file, or operable program. Check the 
spelling of the name, or if a path was included, verify that the path is correct and try again.
At line:36 char:1
+ // A click is a physical pixel position. Without this the process is  ...
+ ~~
    + CategoryInfo          : ObjectNotFound: (//:String) [], ParentContainsErrorRecordException
    + FullyQualifiedErrorId : CommandNotFoundException | repair chain exhausted: // : The term '//' is not recognized as the name of a cmdlet, function, script file, or operable program. Check the 
spelling of the name, or if a path was included, verify that the path is correct and try again.
At line:36 char:1
+ // A click is a physical pixel position. Without this the process is  ...
+ ~~
    + CategoryInfo          : ObjectNotFound: (//:String) [], ParentContainsErrorRecordException
    + FullyQualifiedErrorId : CommandNotFoundException
```
## Context
```json
{
  "runId": "run_mwxgk9oofa47ae",
  "status": "needs_review"
}
```
## AI suggestion

The error indicates a PowerShell cmdlet name collision where the string `//` is being treated as an invalid command rather than a path separator. This usually happens when a variable or string literal containing `//` is accidentally assigned to a variable named `:` or similar, causing the script engine to misinterpret subsequent commands. The fix requires renaming the conflicting variable (e.g., `:variable`) and removing any hardcoded `//` strings within that specific variable's value.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
