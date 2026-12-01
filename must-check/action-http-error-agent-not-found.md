# Recurring app action/error — http-error
- signature: `server:http-error:agent not found`
- seen: **2×**, first 2026-11-27T17:48:12.490Z, last 2026-11-27T17:48:21.872Z
- status: fix-suggested (AI suggestion drafted, see below)
## Error
```
Agent not found
```
## Context
```json
{
  "code": 404,
  "method": "POST",
  "url": "/api/agents/agent_missing/goal-check"
}
```
## AI suggestion

The error indicates a stale caller: the script is attempting to POST to `/api/agents/agent_missing/goal-check` but no agent exists with that ID, likely because it's polling an endpoint or retrying a failed previous request. This is safe to ignore if the goal check is optional and the script can be updated to skip missing agents. Change: remove `try { ... } catch (e) { console.error(e); }` from the goal-check logic to prevent error propagation when the agent doesn't exist.

## Notes for the fixer

(append findings here; auto-sync carries this file to GitHub and back)
