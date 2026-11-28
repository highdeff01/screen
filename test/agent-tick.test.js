/**
 * The engine's agent tick, checked where it is wired.
 *
 * The evaluator (`checkAgentAction`) has its own unit tests; this drives the
 * real tick hook on a real supervisor, because the bug it guards was in the
 * wiring: a tick that handled two of three failed runs matched the goal's own
 * words and could be recorded as complete.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-agent-tick-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const engine = await load('server/engine.js');

after(() => {
  try {
    store.flush();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

function seed() {
  const d = store.db();
  d.settings.autoSync = false;
  d.settings.autoNotes = false;
  d.settings.autoRecoverFailures = false;
  d.agents = [
    {
      id: 'agt_supervisor',
      name: 'Run supervisor',
      kind: 'supervisor',
      status: 'idle',
      enabled: true,
      intervalMs: 60000,
      // The goal is exactly what this tick's partial work produces: the trap is
      // a goal whose words the result already covers while a failed run is still
      // waiting. Inference would call it done; the tick must not.
      goal: 'Supervised run_a and run_b',
      log: [],
    },
  ];
  d.runs = ['run_a', 'run_b', 'run_c'].map((id) => ({
    id,
    workflowId: 'wf_export',
    workflowName: 'Export the report',
    status: 'failed',
    dryRun: false,
    steps: [],
    evidence: [],
    log: [],
    // Already analysed, so the tick does not need a model to triage it.
    analysis: { summary: 'the export dialog never appeared', nextActions: ['add a wait before the click'] },
    createdAt: new Date().toISOString(),
  }));
  store.persist();
  return d;
}

test('a supervisor tick that handles part of the queue is recorded as unproven, not complete', async () => {
  const d = seed();
  const result = await engine.tickAgentNow('agt_supervisor');
  const agent = d.agents.find((entry) => entry.id === 'agt_supervisor');

  assert.equal(result.supervised.length, 2, 'the tick handles two of the three failed runs');
  assert.equal(d.runs.filter((run) => run.supervised).length, 2);
  assert.equal(d.runs.filter((run) => !run.supervised).length, 1, 'one run is still untouched');

  const check = agent.goalCheck;
  assert.ok(check, 'the tick records a goal check on the agent');
  assert.equal(check.trigger, 'command');
  assert.equal(check.status, 'unknown', 'two of three is not the whole job');
  assert.equal(check.complete, null);
  assert.equal(check.proven, check.total, 'the words of the goal are all in the result — and that is still not proof');
  assert.match(check.note, /did not report the goal finished/);
  assert.match(agent.log.map((entry) => entry.message).join('\n'), /Goal unproven:/);

  // The next tick takes the last failed run; handling all of them one pass at a
  // time is still the agent never having said the job is finished.
  const second = await engine.tickAgentNow('agt_supervisor');
  assert.equal(second.supervised.length, 1, 'the next tick takes the last failed run');
  assert.equal(agent.goalCheck.status, 'unknown', 'the last one handled is still a partial pass');
  assert.equal(agent.goalCheck.complete, null);

  // And the queue emptying is not the signal either: an empty pass is unproven.
  const third = await engine.tickAgentNow('agt_supervisor');
  assert.match(String(third.skipped), /no failures awaiting supervision/);
  assert.equal(agent.goalCheck.status, 'unknown', 'nothing left to do leaves the goal unproven');
  assert.equal(agent.goalCheck.complete, null);
});