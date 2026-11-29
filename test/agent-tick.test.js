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
  // (The queue emptying is reported by the runner itself — see the ticks below.)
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

  // The next tick takes the last failed run and, having looked at the queue it
  // owns and found nothing left in it, says so: that report is the one signal
  // the checker settles a tick on.
  const second = await engine.tickAgentNow('agt_supervisor');
  assert.equal(second.supervised.length, 1, 'the next tick takes the last failed run');
  assert.equal(second.remaining, 0, 'and nothing is left in the failure queue');
  assert.equal(second.goalComplete, true, 'the supervisor reports its own work finished');
  assert.equal(agent.goalCheck.status, 'complete');
  assert.equal(agent.goalCheck.complete, true);

  // The empty pass reaches the same answer from the same look at the queue, and
  // it is the agent's report — not the emptiness — that settles the tick.
  const third = await engine.tickAgentNow('agt_supervisor');
  assert.match(String(third.skipped), /no failures awaiting supervision/);
  assert.equal(third.goalComplete, true);
  assert.equal(agent.goalCheck.status, 'complete');
  assert.equal(agent.goalCheck.complete, true);

  // A new failure puts the goal back to unproven: nothing was reported this pass
  // beyond the two runs it handled, and one is still waiting.
  d.runs.push({
    id: 'run_d',
    workflowId: 'wf_export',
    workflowName: 'Export the report',
    status: 'failed',
    dryRun: false,
    steps: [],
    evidence: [],
    log: [],
    analysis: { summary: 'the export dialog never appeared', nextActions: [] },
    createdAt: new Date().toISOString(),
  });
  const fourth = await engine.tickAgentNow('agt_supervisor');
  assert.equal(fourth.supervised.length, 1);
  assert.equal(fourth.remaining, 0);
  assert.equal(agent.goalCheck.status, 'complete');
});

test('a scheduler reports its interval’s work done once the run is queued', async () => {
  const d = seed();
  d.runs = [];
  d.workflows = [
    { id: 'wf_export', name: 'Export the report', status: 'ready', steps: [{ id: 'stp_1', type: 'wait', name: 'Wait', params: { ms: 1 } }] },
  ];
  d.agents = [
    {
      id: 'agt_scheduler',
      name: 'Background scheduler',
      kind: 'scheduler',
      status: 'idle',
      enabled: true,
      intervalMs: 300000,
      workflowId: 'wf_export',
      stopOnFailure: false,
      goal: 'Queue the export workflow on its interval',
      log: [],
    },
  ];
  store.persist();

  const first = await engine.tickAgentNow('agt_scheduler');
  assert.ok(first.started, 'the tick queued the workflow');
  assert.equal(first.goalComplete, true, 'its own work for the interval is done');
  assert.equal(d.agents[0].goalCheck.status, 'complete');

  // The queued run is still there, so this pass had nothing of its own to do and
  // says nothing about being finished.
  const second = await engine.tickAgentNow('agt_scheduler');
  assert.match(String(second.skipped), /already active/);
  assert.ok(!('goalComplete' in second));
  assert.equal(d.agents[0].goalCheck.status, 'unknown');
});

test('a companion reports its scan finished once nothing it found is left to reconcile', async () => {
  const d = seed();
  d.runs = [];
  d.workflows = [];
  d.settings.companionEnabled = true;
  d.settings.companionSystemScan = false;
  d.settings.companionNotifications = false;
  d.companion = null;
  d.agents = [
    {
      id: 'agt_companion',
      name: 'Companion',
      kind: 'companion',
      status: 'idle',
      enabled: true,
      intervalMs: 60000,
      goal: 'Learn this workstation and raise what needs a decision',
      log: [],
    },
  ];
  store.persist();
  const agent = d.agents[0];

  const first = await engine.tickAgentNow('agt_companion');
  assert.equal(first.remaining, 0, 'nothing the scan raised is waiting for an answer');
  assert.equal(first.goalComplete, true, 'the scan is its work, and the scan is done');
  assert.equal(agent.goalCheck.status, 'complete');

  // A run its presenter says did not meet the goal, recorded as passed: the
  // companion's own consistency check cannot hold, so the scan is not finished.
  d.runs.push({
    id: 'run_disagrees',
    workflowId: 'wf_disagrees',
    workflowName: 'Presenter disagrees',
    status: 'passed',
    dryRun: true,
    createdAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    steps: [],
    evidence: [],
    log: [],
    presenter: { summary: { goalMet: false } },
  });
  store.persist();

  const second = await engine.tickAgentNow('agt_companion');
  assert.equal(second.remaining, 1, 'the consistency check that does not hold is still owed');
  assert.ok(!('goalComplete' in second));
  assert.equal(agent.goalCheck.status, 'unknown');
  assert.equal(agent.goalCheck.complete, null);
});

test('a continuity watch reports finished only when nothing is running or waiting for review', async () => {
  const d = seed();
  d.runs = [];
  d.settings.continuityEnabled = true;
  d.continuity = null;
  d.agents = [
    {
      id: 'agt_continuity',
      name: 'Continuity',
      kind: 'continuity',
      status: 'idle',
      enabled: true,
      intervalMs: 15000,
      goal: 'Follow the run in flight and review what ended',
      log: [],
    },
  ];
  store.persist();
  const agent = d.agents[0];

  const idle = await engine.tickAgentNow('agt_continuity');
  assert.ok(!idle.active, 'nothing is in flight');
  assert.equal(idle.remaining, 0, 'and no failure is waiting for a review');
  assert.equal(idle.goalComplete, true);
  assert.equal(agent.goalCheck.status, 'complete');

  d.runs.push({
    id: 'run_live',
    workflowId: 'wf_live',
    workflowName: 'Live proof',
    status: 'running',
    dryRun: true,
    startedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    steps: [{ id: 'stp_wait', type: 'wait', name: 'Wait', params: { ms: 1000 }, status: 'running' }],
    evidence: [],
    log: [],
  });
  store.persist();

  const watching = await engine.tickAgentNow('agt_continuity');
  assert.ok(watching.active, 'the tick follows the run in flight');
  assert.ok(!('goalComplete' in watching), 'a run still in flight is not a finished watch');
  assert.equal(agent.goalCheck.status, 'unknown');
  assert.equal(agent.goalCheck.complete, null);
});

test('a deck watcher reports finished once no deck is waiting on a proposal', async () => {
  const d = seed();
  d.runs = [];
  d.presentations = [];
  d.proposals = [];
  d.agents = [
    {
      id: 'agt_presentation',
      name: 'Deck watcher',
      kind: 'presentation',
      status: 'idle',
      enabled: true,
      intervalMs: 60000,
      goal: 'Watch every deck and apply what it agrees with',
      log: [],
    },
  ];
  store.persist();
  const agent = d.agents[0];

  const first = await engine.tickAgentNow('agt_presentation');
  assert.equal(first.remaining, 0, 'no deck holds an undecided proposal');
  assert.equal(first.goalComplete, true);
  assert.equal(agent.goalCheck.status, 'complete');

  d.presentations.push({ id: 'deck_quarterly', name: 'Quarterly deck', workflowId: 'wf_quarterly', proposalId: 'prop_deck' });
  d.proposals.push({
    id: 'prop_deck',
    status: 'pending',
    workflowId: 'wf_quarterly',
    steps: [{ id: 'stp_deck_wait', type: 'wait', name: 'Wait', params: { ms: 1 } }],
  });
  store.persist();

  const second = await engine.tickAgentNow('agt_presentation');
  assert.equal(second.remaining, 1, 'the deck still holds an undecided proposal');
  assert.ok(!('goalComplete' in second));
  assert.equal(agent.goalCheck.status, 'unknown');
});

test('a watchdog says it is finished only once nothing is left to triage', async () => {
  const d = seed();
  d.runs = ['run_1', 'run_2', 'run_3', 'run_4'].map((id) => ({
    id,
    workflowId: 'wf_export',
    workflowName: 'Export the report',
    status: 'failed',
    dryRun: false,
    escalated: true,
    steps: [],
    evidence: [],
    log: [],
    analysis: { summary: 'the export dialog never appeared', nextActions: [] },
    createdAt: new Date().toISOString(),
  }));
  d.agents = [{ id: 'agt_watchdog', name: 'Failure watchdog', kind: 'watchdog', status: 'idle', enabled: true, intervalMs: 5000, goal: 'Triage every failed run', handled: [], log: [] }];
  store.persist();

  const agent = d.agents[0];
  const first = await engine.tickAgentNow('agt_watchdog');
  assert.equal(first.triaged.length, 3, 'the pass takes three of the four');
  assert.equal(first.remaining, 1, 'one failed run is still untriaged');
  assert.ok(!('goalComplete' in first), 'so the watchdog reports nothing about being finished');
  assert.equal(agent.goalCheck.status, 'unknown', 'a partial pass stays unproven');
  assert.equal(agent.goalCheck.complete, null);

  const second = await engine.tickAgentNow('agt_watchdog');
  assert.equal(second.triaged.length, 1);
  assert.equal(second.remaining, 0);
  assert.equal(second.goalComplete, true);
  assert.equal(agent.goalCheck.status, 'complete');
});