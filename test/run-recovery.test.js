import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-recovery-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const recovery = await load('server/run-recovery.js');

after(() => {
  try {
    store.flush();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

function fixture() {
  const workflow = {
    id: 'wf_closed_app',
    name: 'Closed app recovery probe',
    description: 'Open Kiro and ask "What is a diamond?" then save the answer to Notepad.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      { id: 'stp_focus_kiro', type: 'focusWindow', name: 'Focus Kiro', params: { title: 'Kiro' }, timeoutMs: 10000 },
      { id: 'stp_type', type: 'type', name: 'Ask Kiro', params: { text: 'What is a diamond?', foreground: 'Kiro' }, timeoutMs: 10000 },
    ],
  };
  const run = {
    id: 'run_closed_app',
    workflowId: workflow.id,
    workflowName: workflow.name,
    status: 'failed',
    trigger: 'manual',
    dryRun: false,
    steps: [
      { id: 'stp_focus_kiro', type: 'focusWindow', name: 'Focus Kiro', status: 'failed', error: 'No window matching title "Kiro" or process "".' },
      { id: 'stp_type', type: 'type', name: 'Ask Kiro', status: 'skipped' },
    ],
    evidence: [],
    log: [],
  };
  return { workflow, run };
}

function notepadFixture(runId, error, message = 'hello') {
  const workflow = {
    id: 'wf_replan_rules',
    name: 'Notepad replan rules probe',
    description: 'Type a note in Notepad and check the window.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      { id: 'r1', type: 'launchApp', name: 'Open Notepad', params: { target: 'notepad.exe' }, timeoutMs: 8000 },
      { id: 'r2', type: 'type', name: 'Type the note', params: { text: 'hello', foreground: 'Untitled - Notepad' }, timeoutMs: 8000 },
      { id: 'r3', type: 'expect', name: 'Window is present', params: { kind: 'window', value: 'Notepad' }, timeoutMs: 5000 },
    ],
  };
  const run = {
    id: runId,
    workflowId: workflow.id,
    workflowName: workflow.name,
    status: 'failed',
    trigger: 'manual',
    dryRun: false,
    steps: [
      { id: 'r1', type: 'launchApp', name: 'Open Notepad', params: { target: 'notepad.exe' }, status: 'passed' },
      {
        id: 'r2',
        type: 'type',
        name: 'Type the note',
        params: { text: message, foreground: 'Untitled - Notepad' },
        status: 'failed',
        error,
      },
      { id: 'r3', type: 'expect', name: 'Window is present', params: { kind: 'window', value: 'Notepad' }, status: 'skipped' },
    ],
    evidence: [],
    log: [],
  };
  return { workflow, run };
}

test('a closed app gets an open prerequisite and a five-stage recovery pack', async () => {
  const { workflow, run } = fixture();
  const d = store.db();
  d.settings.replanAi = false;
  d.workflows = [workflow];
  d.runs = [run];
  d.recoveryPacks = [];
  const plannerSteps = [
    { type: 'focusWindow', name: 'Focus Kiro', params: { title: 'Kiro' } },
    { type: 'type', name: 'Ask Kiro', params: { text: 'What is a diamond?', foreground: 'Kiro' } },
  ];
  const outcome = await recovery.prepareRecovery(run, {
    plan: async () => ({ steps: plannerSteps, confidence: 0.9, note: 'test planner' }),
  });
  assert.ok(outcome?.pack);
  assert.equal(outcome.pack.stages.length, 5);
  assert.equal(outcome.pack.selectedCandidateId, 'candidate_targeted');
  assert.ok(outcome.selected.steps.some((step) => step.type === 'launchApp' && step.params.target === 'Kiro'));
  assert.ok(outcome.retryWorkflow.steps.some((step) => step.type === 'launchApp'));
  assert.equal(workflow.steps.some((step) => step.type === 'launchApp'), false, 'saved workflow stays untouched until the retry passes');
  assert.ok(outcome.pack.logs.some((entry) => entry.level === 'info'));
  assert.ok(outcome.pack.candidates.every((candidate) => candidate.test && typeof candidate.test.ok === 'boolean'));

  const retry = {
    id: 'run_recovery_retry',
    workflowId: workflow.id,
    workflowName: workflow.name,
    status: 'passed',
    recoveryPackId: outcome.pack.id,
    steps: outcome.selected.steps.map((step) => ({ ...step, status: 'passed' })),
    evidence: [],
  };
  d.runs.push(retry);
  const finalized = recovery.finalizeRecoveryPack(retry);
  assert.equal(finalized.status, 'passed');
  assert.equal(finalized.incorporated, true);
  assert.equal(run.recovered, true);
  assert.ok(workflow.steps.some((step) => step.type === 'launchApp'));
  store.flush();
});

test('the AI revision becomes a tested candidate that resumes after the passed steps', async () => {
  const d = store.db();
  d.settings.replanAi = false;
  d.settings.replanDesktop = false;
  const workflow = {
    id: 'wf_replan_notepad',
    name: 'Notepad replan probe',
    description: 'Open Notepad, type a note and check the window.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      { id: 'r1', type: 'launchApp', name: 'Open Notepad', params: { target: 'notepad.exe' }, timeoutMs: 8000 },
      { id: 'r2', type: 'type', name: 'Type the note', params: { text: 'hello', foreground: 'Untitled - Notepad' }, timeoutMs: 8000 },
      { id: 'r3', type: 'expect', name: 'Window is present', params: { kind: 'window', value: 'Notepad' }, timeoutMs: 5000 },
    ],
  };
  const run = {
    id: 'run_replan_notepad',
    workflowId: workflow.id,
    workflowName: workflow.name,
    status: 'failed',
    trigger: 'manual',
    dryRun: false,
    steps: [
      { id: 'r1', type: 'launchApp', name: 'Open Notepad', params: { target: 'notepad.exe' }, status: 'passed' },
      {
        id: 'r2',
        type: 'type',
        name: 'Type the note',
        params: { text: 'hello', foreground: 'Untitled - Notepad' },
        status: 'failed',
        error: 'Refusing to type: foreground window is another document',
      },
      { id: 'r3', type: 'expect', name: 'Window is present', params: { kind: 'window', value: 'Notepad' }, status: 'skipped' },
    ],
    evidence: [],
    log: [],
  };
  d.workflows = [workflow];
  d.runs = [run];
  d.recoveryPacks = [];
  let asked = '';
  const outcome = await recovery.prepareRecovery(run, {
    plan: async () => null,
    desktop: {
      foreground: { title: 'Untitled - Notepad', process: 'notepad' },
      windows: [{ title: 'Untitled - Notepad', process: 'notepad' }],
    },
    ask: async ({ prompt }) => {
      asked = prompt;
      return JSON.stringify({
        decision: 'rearrange',
        note: 'open a fresh tab before typing so the note lands in a new document',
        prep: [
          { type: 'key', name: 'unsafe prep', params: { keys: ['ctrl+n'] } },
          { type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' } },
        ],
        steps: [
          { type: 'type', name: 'Type the note again', params: { text: 'hello' } },
          { type: 'expect', name: 'Window is present', params: { kind: 'window', value: 'Notepad' } },
        ],
      });
    },
  });

  assert.ok(outcome?.pack);
  const ai = (outcome.pack.candidates || []).find((candidate) => candidate.id === 'candidate_ai');
  assert.ok(ai, 'the AI revision is one of the tested candidates');
  assert.match(asked, /Refusing to type/, 'the model sees the real failure');
  assert.equal(outcome.pack.aiRevision.decision, 'rearrange');
  assert.equal(outcome.pack.aiRevision.prepCount, 1, 'only safe prep survives');
  assert.equal(ai.steps[0].id, 'r1', 'the step that already passed is kept, not repeated');
  assert.equal(ai.steps.some((step) => step.name === 'unsafe prep'), false);
  const typing = ai.steps.find((step) => step.type === 'type' && step.name === 'Type the note again');
  assert.ok(typing, 'the revised typing step is in the candidate');
  assert.equal(typing.params.foreground, 'Untitled - Notepad', 'typing inherits the window of the failed step');
});

test('ensureOpenPrerequisites fixes a fresh plan that starts with focusWindow', () => {
  const steps = recovery.ensureOpenPrerequisites([
    { type: 'focusWindow', name: 'Focus Kiro', params: { title: 'Kiro' } },
    { type: 'type', name: 'Ask Kiro', params: { text: 'hello', foreground: 'Kiro' } },
  ]);
  assert.deepEqual(
    steps.slice(0, 3).map((step) => step.type),
    ['launchApp', 'waitFor', 'focusWindow']
  );
  assert.equal(steps.filter((step) => step.type === 'launchApp').length, 1);
});

test('a missing tool is not mistaken for a closed app', async () => {
  const d = store.db();
  d.settings.replanAi = false;
  const workflow = {
    id: 'wf_tool_failure',
    name: 'Tool failure probe',
    description: 'Run the missing tool.',
    status: 'ready',
    steps: [{ id: 'stp_tool', type: 'runTool', name: 'Run missing tool', params: { toolId: 'tool_missing' } }],
  };
  const run = {
    id: 'run_tool_failure',
    workflowId: workflow.id,
    workflowName: workflow.name,
    status: 'failed',
    trigger: 'manual',
    steps: [{ id: 'stp_tool', type: 'runTool', name: 'Run missing tool', status: 'failed', error: 'Tool not found: tool_missing' }],
    evidence: [],
  };
  d.workflows = [workflow];
  d.runs = [run];
  d.recoveryPacks = [];
  const outcome = await recovery.prepareRecovery(run, {
    plan: async () => ({
      steps: [{ type: 'runTool', name: 'Run missing tool', params: { toolId: 'tool_missing' } }],
      confidence: 0.8,
    }),
  });
  assert.ok(outcome?.pack);
  assert.equal(outcome.pack.candidates.some((candidate) => candidate.id === 'candidate_targeted'), false);
  assert.equal(outcome.pack.selectedCandidateId, 'candidate_fresh');
  store.flush();
});

test('a stuck planning pack is downgraded without approving a retry', () => {
  const d = store.db();
  d.settings.replanAi = false;
  const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  d.runs = [{ id: 'run_stuck_planning', status: 'failed', recovery: { packId: 'rcp_stuck', status: 'planning' } }];
  d.recoveryPacks = [
    {
      id: 'rcp_stuck',
      status: 'planning',
      originalRunId: 'run_stuck_planning',
      candidates: [],
      logs: [],
      createdAt: old,
      updatedAt: old,
      retryRunId: null,
    },
  ];
  assert.equal(recovery.reconcileStuckRecoveryPacks({ staleMs: 1000 }), true);
  assert.equal(d.recoveryPacks[0].status, 'needs_review');
  assert.equal(d.runs[0].recovery.status, 'needs_review');
  assert.equal(d.recoveryPacks[0].retryRunId, null);
  assert.match(d.recoveryPacks[0].logs[0].message, /No retry was approved/);
  assert.equal(recovery.reconcileStuckRecoveryPacks({ staleMs: 1000 }), false);
  store.flush();
});

test('the desktop is not captured when the AI revision is off', async () => {
  const d = store.db();
  d.settings.replanAi = false;
  d.settings.replanDesktop = true;
  const { workflow, run } = fixture();
  run.id = 'run_no_revision';
  d.workflows = [workflow];
  d.runs = [run];
  d.recoveryPacks = [];
  let reads = 0;
  const outcome = await recovery.prepareRecovery(run, {
    plan: async () => ({
      steps: [{ type: 'type', name: 'Ask Kiro', params: { text: 'hello', foreground: 'Kiro' } }],
      confidence: 0.8,
    }),
    screen: async () => {
      reads += 1;
      return { foreground: { title: 'Untitled - Notepad', process: 'notepad' }, windows: [] };
    },
  });
  assert.ok(outcome?.pack);
  assert.equal(reads, 0, 'no window capture when the revision will not run');
  assert.ok(outcome.pack.logs.some((entry) => /desktop was not read/.test(entry.message)));
  store.flush();
});

test('a revision that cannot reach the model skips the next desktop capture', async () => {
  const d = store.db();
  d.settings.replanAi = true;
  d.settings.replanDesktop = true;
  const first = fixture();
  first.run.id = 'run_unreachable_model';
  d.workflows = [first.workflow];
  d.runs = [first.run];
  d.recoveryPacks = [];
  let reads = 0;
  const screen = async () => {
    reads += 1;
    return { foreground: { title: 'Kiro', process: 'kiro' }, windows: [] };
  };
  const ask = async () => {
    throw new Error('Request timed out');
  };
  const one = await recovery.prepareRecovery(first.run, { plan: async () => null, screen, ask });
  assert.equal(reads, 1, 'the first attempt still looks at the desktop before calling the model');
  assert.ok(one.pack.logs.some((entry) => /AI plan revision unavailable: Request timed out/.test(entry.message)));

  const second = fixture();
  second.run.id = 'run_unreachable_model_2';
  d.runs.push(second.run);
  const two = await recovery.prepareRecovery(second.run, { plan: async () => null, screen, ask });
  assert.equal(reads, 1, 'the model is known to be unreachable, so the desktop is not captured again');
  assert.ok(two.pack.logs.some((entry) => /skipping the desktop read/.test(entry.message)));

  d.settings.replanAi = false;
  d.settings.replanDesktop = false;
  store.flush();
});

test('an AI continue that replays the failed step is refused instead of queued', async () => {
  const d = store.db();
  d.settings.replanAi = true;
  d.settings.replanMedia = true;
  const { workflow, run } = notepadFixture('run_ai_continue', 'Refusing to type: foreground window is another document');
  d.workflows = [workflow];
  d.runs = [run];
  d.recoveryPacks = [];
  let asked = 0;
  const outcome = await recovery.prepareRecovery(run, {
    plan: async () => null,
    desktop: {},
    ask: async () => {
      asked += 1;
      return JSON.stringify({ decision: 'continue', note: 'the plan is right', steps: [] });
    },
  });
  assert.equal(asked, 1);
  assert.ok(outcome?.pack);
  assert.equal(outcome.pack.aiRevision.blocked, true);
  assert.equal((outcome.pack.candidates || []).some((candidate) => candidate.id === 'candidate_ai'), false);
  assert.equal(outcome.retryWorkflow, null, 'a guaranteed repeat is never offered as a retry');
  assert.equal(outcome.pack.status, 'needs_review');
  assert.ok(outcome.pack.logs.some((entry) => /returned the failed step unchanged/.test(entry.message)));
  store.flush();
});

test('the same replay is allowed when the failure looks transient', async () => {
  const d = store.db();
  d.settings.replanAi = true;
  const { workflow, run } = notepadFixture('run_ai_transient', 'Typing timed out after 15000ms');
  d.workflows = [workflow];
  d.runs = [run];
  d.recoveryPacks = [];
  const outcome = await recovery.prepareRecovery(run, {
    plan: async () => null,
    desktop: {},
    ask: async () => JSON.stringify({ decision: 'continue', note: 'the plan is right', steps: [] }),
  });
  assert.ok(outcome?.pack);
  assert.equal(outcome.pack.aiRevision.transient, true);
  assert.equal(outcome.pack.aiRevision.blocked, false);
  assert.ok((outcome.pack.candidates || []).some((candidate) => candidate.id === 'candidate_ai'));
  assert.equal(outcome.pack.selectedCandidateId, 'candidate_ai');
  store.flush();
});

test('a revision cannot add video steps when the operator turned them off', async () => {
  const d = store.db();
  d.settings.replanAi = true;
  d.settings.replanMedia = false;
  const { workflow, run } = notepadFixture('run_ai_media_off', 'Refusing to type: foreground window is another document');
  d.workflows = [workflow];
  d.runs = [run];
  d.recoveryPacks = [];
  const outcome = await recovery.prepareRecovery(run, {
    plan: async () => null,
    desktop: {},
    ask: async () =>
      JSON.stringify({
        decision: 'rearrange',
        note: 'press play before checking',
        steps: [
          { type: 'playMedia', name: 'Press play', params: { x: 10, y: 20, title: 'YouTube' } },
          { type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' } },
          { type: 'expect', name: 'Window is present', params: { kind: 'window', value: 'Notepad' } },
        ],
      }),
  });
  const ai = (outcome.pack.candidates || []).find((candidate) => candidate.id === 'candidate_ai');
  assert.ok(ai, 'the revision is still a candidate');
  assert.equal(ai.steps.some((step) => step.type === 'playMedia'), false, 'no playback step is planned');
  assert.equal(outcome.pack.aiRevision.droppedPlayback, 1);
  d.settings.replanMedia = true;
  store.flush();
});

test('planning stages and the retry verdict are recorded per candidate source', async () => {
  const d = store.db();
  d.settings.replanAi = true;
  d.settings.replanDesktop = true;
  d.recoveryTelemetry = [];
  d.recoveryPacks = [];
  const revise = async () =>
    JSON.stringify({
      decision: 'rearrange',
      note: 'focus the note window before typing',
      prep: [{ type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' } }],
      steps: [
        { type: 'focusWindow', name: 'Focus the note', params: { title: 'Untitled - Notepad' } },
        { type: 'type', name: 'Type the note', params: { text: 'hello', foreground: 'Untitled - Notepad' } },
        { type: 'expect', name: 'Window is present', params: { kind: 'window', value: 'Notepad' } },
      ],
    });

  // A successful revision clears the artificial-outage memo left by an earlier
  // test, so this pack performs (and times) a real desktop read.
  const warm = notepadFixture('run_telemetry_warm', 'Refusing to type: another document');
  warm.workflow.id = 'wf_telemetry_warm';
  warm.run.workflowId = 'wf_telemetry_warm';
  d.workflows = [warm.workflow];
  d.runs = [warm.run];
  await recovery.prepareRecovery(warm.run, { plan: async () => null, desktop: {}, ask: revise });
  d.recoveryTelemetry = [];

  const { workflow, run } = notepadFixture('run_telemetry', 'Refusing to type: foreground window is another document');
  workflow.id = 'wf_telemetry';
  run.workflowId = workflow.id;
  d.workflows = [workflow];
  d.runs = [run];
  let reads = 0;
  const outcome = await recovery.prepareRecovery(run, {
    plan: async () => ({
      steps: [
        { type: 'launchApp', name: 'Open Notepad', params: { target: 'notepad.exe' } },
        { type: 'type', name: 'Type the note', params: { text: 'hello', foreground: 'Untitled - Notepad' } },
        { type: 'expect', name: 'Window is present', params: { kind: 'window', value: 'Notepad' } },
      ],
      confidence: 0.9,
    }),
    screen: async () => {
      reads += 1;
      return { foreground: { title: 'Untitled - Notepad', process: 'notepad' }, windows: [] };
    },
    ask: revise,
  });

  assert.ok(outcome?.pack);
  assert.equal(reads, 1);
  const pack = outcome.pack;
  for (const key of ['desktopReadMs', 'plannerMs', 'revisionMs', 'shadowTestMs', 'agentConsultMs', 'totalMs']) {
    assert.equal(Number.isFinite(pack.timings[key]), true, `${key} is recorded`);
  }
  assert.ok(pack.candidates.every((candidate) => Number.isFinite(candidate.testMs)));
  assert.equal(
    pack.timings.shadowTestMs,
    pack.candidates.reduce((total, candidate) => total + candidate.testMs, 0),
    'the shadow stage is the sum of every candidate test'
  );

  const row = d.recoveryTelemetry.find((entry) => entry.packId === pack.id);
  assert.ok(row, 'a telemetry row is written when a candidate is selected');
  assert.equal(row.outcome, null, 'no retry verdict yet');
  assert.equal(row.aiStatus, 'candidate');
  assert.equal(row.ai.offered, true);
  assert.equal(row.selected.source, 'ai-replan');
  assert.equal(row.timings.revisionMs, pack.timings.revisionMs);

  const retry = {
    id: 'run_telemetry_retry',
    workflowId: workflow.id,
    workflowName: workflow.name,
    status: 'passed',
    recoveryPackId: pack.id,
    durationMs: 4200,
    steps: outcome.selected.steps.map((step) => ({ ...step, status: 'passed' })),
    evidence: [],
  };
  d.runs.push(retry);
  recovery.finalizeRecoveryPack(retry);

  const done = d.recoveryTelemetry.find((entry) => entry.packId === pack.id);
  assert.equal(done.outcome.passed, true);
  assert.equal(done.outcome.retryRunId, retry.id);
  assert.equal(done.outcome.durationMs, 4200);
  assert.equal(d.recoveryTelemetry.filter((entry) => entry.packId === pack.id).length, 1, 'the row is updated, not duplicated');

  const summary = recovery.recoveryTelemetrySummary();
  assert.equal(summary.withOutcome, 1);
  assert.equal(summary.aiOffered, 1);
  assert.equal(summary.aiSelected, 1);
  assert.equal(summary.aiVsFresh.verdict, 'insufficient-data', 'no fresh-rebuild retry has finished yet');
  const aiBucket = summary.bySource.find((bucket) => bucket.source === 'ai-replan');
  assert.equal(aiBucket.passed, 1);
  assert.equal(aiBucket.passRate, 100);
  assert.equal(summary.stageAveragesMs.revision, pack.timings.revisionMs);
  assert.equal(recovery.listRecoveryTelemetry(5)[0].packId, pack.id);

  const rearrange = summary.byDecision.find((entry) => entry.decision === 'rearrange');
  assert.equal(rearrange.planned, 1);
  assert.equal(rearrange.aiRetries, 1);
  assert.equal(rearrange.passRate, 100);
  assert.equal(rearrange.aiPassRate, 100);
  assert.equal(rearrange.blocked, 0);
  assert.equal(rearrange.avgRevisionMs, pack.timings.revisionMs);
  assert.deepEqual(
    summary.byDecision.map((entry) => entry.decision),
    ['continue', 'rearrange', 'rebuild'],
    'every decision is listed even before it has been tried'
  );
  assert.equal(summary.byDecision.find((entry) => entry.decision === 'continue').planned, 0);
  assert.equal(summary.byBlockedReason.length, 0);

  // A revision that would replay the failed step is grouped by that reason, and
  // its outcome is not counted as a win for the decision it wanted to take.
  const replay = notepadFixture('run_telemetry_blocked', 'Refusing to type: foreground window is another document');
  replay.workflow.id = 'wf_telemetry_blocked';
  replay.run.workflowId = replay.workflow.id;
  d.workflows = [replay.workflow];
  d.runs = [replay.run];
  const refused = await recovery.prepareRecovery(replay.run, {
    plan: async () => null,
    desktop: {},
    ask: async () => JSON.stringify({ decision: 'continue', note: 'the plan is right', steps: [] }),
  });
  assert.equal(refused.pack.aiStatus, 'replayed');
  const refusedRow = d.recoveryTelemetry.find((entry) => entry.packId === refused.pack.id);
  assert.equal(refusedRow.blockedReason, 'replayed-failed-step');

  const after = recovery.recoveryTelemetrySummary();
  const replayReason = after.byBlockedReason.find((entry) => entry.reason === 'replayed-failed-step');
  assert.equal(replayReason.planned, 1);
  assert.equal(replayReason.passRate, null, 'nothing was retried for a blocked replay');
  assert.equal(replayReason.blocked, 1);
  const continueGroup = after.byDecision.find((entry) => entry.decision === 'continue');
  assert.equal(continueGroup.planned, 1);
  assert.equal(continueGroup.blocked, 1);
  assert.equal(continueGroup.aiRetries, 0, 'the blocked decision never carried a retry');
  assert.equal(continueGroup.passRate, null);
  store.flush();
});

test('the revision sees the run evidence and the refused window as facts', async () => {
  const d = store.db();
  d.settings.replanAi = true;
  d.settings.replanDesktop = false;
  const { workflow, run } = notepadFixture(
    'run_evidence_facts',
    'Refusing to type: foreground window is "Notepad :: *Sightline screen agent - Notepad", expected process or window "Untitled - Notepad".'
  );
  run.evidence = [{ kind: 'screenshot', caption: 'Notepad shows an empty page' }];
  run.steps[1].output = 'Typed into the wrong document';
  d.workflows = [workflow];
  d.runs = [run];
  d.recoveryPacks = [];
  let asked = '';
  const outcome = await recovery.prepareRecovery(run, {
    plan: async () => null,
    desktop: {},
    ask: async ({ prompt }) => {
      asked = prompt;
      return JSON.stringify({
        decision: 'rearrange',
        note: 'the note window changed its title',
        steps: [
          { type: 'focusWindow', name: 'Focus the note', params: { title: 'Notepad' } },
          { type: 'type', name: 'Type the note again', params: { text: 'hello' } },
          { type: 'expect', name: 'Window is present', params: { kind: 'window', value: 'Notepad' } },
        ],
      });
    },
  });
  assert.ok(outcome?.pack);
  assert.match(asked, /Notepad shows an empty page/);
  assert.match(asked, /Typed into the wrong document/);
  assert.match(asked, /Refused window guard/);
  assert.match(asked, /do not reuse it/);
  assert.match(asked, /evidence is context, not completion/i);
  assert.equal(outcome.pack.aiRevision.evidenceCount, 2);
  const ai = (outcome.pack.candidates || []).find((candidate) => candidate.id === 'candidate_ai');
  assert.ok(ai);
  const typing = ai.steps.find((step) => step.name === 'Type the note again');
  assert.ok(typing);
  assert.notEqual(typing.params.foreground, 'Untitled - Notepad', 'the refused guard is not reused');
  store.flush();
});

test('a run stuck in replanning is unstuck without queueing a retry', () => {
  const d = store.db();
  const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  d.runs = [
    {
      id: 'run_stuck_replan',
      status: 'failed',
      recoveryPackId: 'rcp_stuck_replan',
      replan: { status: 'planning', startedAt: old },
    },
  ];
  d.recoveryPacks = [{ id: 'rcp_stuck_replan', status: 'planning', logs: [], candidates: [], createdAt: old, updatedAt: old }];
  assert.equal(recovery.reconcileStuckReplans({ staleMs: 1000 }), true);
  assert.equal(d.runs[0].replan.status, 'failed');
  assert.match(d.runs[0].replan.reason, /Nothing was retried/);
  assert.equal(d.recoveryPacks[0].status, 'needs_review');
  assert.equal(d.runs[0].recovery.status, 'needs_review');
  assert.match(d.recoveryPacks[0].logs[0].message, /No retry was approved/);

  d.runs = [{ id: 'run_live_replan', status: 'failed', replan: { status: 'planning', startedAt: old } }];
  assert.equal(recovery.reconcileStuckReplans({ live: new Set(['run_live_replan']), staleMs: 1000 }), false);
  assert.equal(d.runs[0].replan.status, 'planning', 'a planning that is still running is untouched');
  store.flush();
});

test('a restart clears a replan that began a moment before it', () => {
  const d = store.db();
  const justNow = new Date(Date.now() - 5000).toISOString();
  d.runs = [{
    id: 'run_restart_replan',
    status: 'needs_review',
    recoveryPackId: 'rcp_restart_replan',
    replan: { status: 'planning', startedAt: justNow, packId: 'rcp_restart_replan' },
  }];
  d.recoveryPacks = [{ id: 'rcp_restart_replan', status: 'planning', logs: [], candidates: [], createdAt: justNow, updatedAt: justNow }];

  // Age alone cannot see it: five seconds of planning is inside the window, so
  // the run would answer every /replan-retry with "already in progress".
  assert.equal(recovery.reconcileStuckReplans({ staleMs: 180000 }), false);
  assert.equal(d.runs[0].replan.status, 'planning');

  // The first look after a restart is different: nothing can be planning in a
  // process that has just booted, whatever the clock says.
  assert.equal(recovery.reconcileStuckReplans({ startup: true }), true);
  assert.equal(d.runs[0].replan.status, 'failed', 'the 409 gate is clear again');
  assert.match(d.runs[0].replan.reason, /console restarted/);
  assert.equal(d.recoveryPacks[0].status, 'needs_review');
  assert.equal(recovery.reconcileStuckReplans({ startup: true }), false, 'and it stays cleared');
  store.flush();
});

test('a planning record with no usable timestamp is not immortal', () => {
  const d = store.db();
  d.runs = [{ id: 'run_replan_no_time', status: 'failed', replan: { status: 'planning', startedAt: 'unknown' } }];
  // There is no age to compare against, so the record must read as stale rather
  // than as "too young to judge" — otherwise nothing but a restart clears it.
  assert.equal(recovery.reconcileStuckReplans({}), true);
  assert.equal(d.runs[0].replan.status, 'failed');
  assert.match(d.runs[0].replan.reason, /Nothing was retried/);

  d.runs = [{ id: 'run_replan_no_time_restart', status: 'failed', replan: { status: 'planning' } }];
  assert.equal(recovery.reconcileStuckReplans({ startup: true }), true, 'and a restart clears a record with no time at all');
  assert.equal(d.runs[0].replan.status, 'failed');
  store.flush();
});

test('the console reconciles at its first look at the store', () => {
  // Startup work lives in index.js, which cannot be imported without booting a
  // console; this checks the call that makes the two tests above reach a real
  // restart.
  const source = fs.readFileSync(path.join(root, 'server', 'index.js'), 'utf8');
  assert.match(source, /reconcileStuckReplans\(\{ live: replanning, startup: true \}\)/);
});