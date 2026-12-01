# Recurring app action/error — run-failed:Reshape proof: fix a broken check
- signature: `run:run-failed:reshape proof: fix a broken check:no window title contains nope app at line:# char:# + ... f (-not $foundwindow) { throw no window title contains nope app } + ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~`
- seen: **3×**, first 2026-11-27T06:52:08.280Z, last 2026-11-27T07:02:45.815Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
No window title contains "Nope App"
At line:10 char:26
+ ... f (-not $foundWindow) { throw 'No window title contains "Nope App"' }
+                             ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (No window title contains "Nope App":String) [], RuntimeException
    + FullyQualifiedErrorId : No window title contains "Nope App" | repair chain exhausted: No window matching title "Nope App" or process "".
At line:120 char:21
+ ...  $target) { throw ('No window matching title "' + $title + '" or proc ...
+                 ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (No window match... or process "".:String) [], RuntimeException
    + FullyQualifiedErrorId : No window matching title "Nope App" or process "".
```
## Context
```json
{
  "runId": "run_mwymtupm49b40d",
  "status": "failed"
}
```
## AI suggestion

**Most Likely Happening:**

The error is occurring due to a missing window title that matches the pattern "Nope App". The check is failing because the window title does not exist.

**Safety to Ignore:**

Ignoring this error is not recommended as it may lead to further issues.

**Smallest Concrete Fix:**

To fix this issue, you need to ensure that the window title exists. You can add a check to verify the existence of the window title before attempting to check its title. Here's a simple example in Node.js:

```javascript
const win32 = require('win32');
const fs = require('fs');

function checkTitle(title) {
    const windows = win32.GetWindowList();
    for (let i = 0; i < windows.length; i++) {
        const window = windows[i];
        if (window.title === title) {
            return true;
        }
    }
    return false;
}

// Example usage
const title = 'Nope App';
if (checkTitle(title)) {
    console.log('Title exists');
} else {
    console.log('Title does not exist');
}
```

This function checks if the window title exists before attempting to check its title, which should prevent the error from occurring.

## Notes for the fixer





(append findings here; auto-sync carries this file to GitHub and back)
