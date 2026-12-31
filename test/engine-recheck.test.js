import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-engine-recheck-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const engine = await load('server/engine.js');
const goalCheck = await load('server/goal-check.js');
const loop = await load('server/verification-loop.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

after(async () => {
  await sleep(500);
  try {
    store.flush();
    await sleep(60);
    store.flush();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

function resetDb(recheck = {}) {
  const d = store.db();
  d.settings.dryRun = false;
  d.settings.autoNotes = false;
  d.settings.autoRecoverFailures = false;
  d.settings.continuityAutoContinue = false;
  d.settings.agentReplans = false;
  d.settings.aiSuggestions = false;
  d.settings.visualChecks = false;
  d.settings.presenterSettleMs = 0;
  d.settings.presenceEnabled = false;
  d.settings.stepThink = { enabled: false };
  d.settings.recheck = {
    enabled: true,
    continueAfter: false,
    prepMs: 0,
    maxAttempts: 2,
    intervalMs: 250,
    maxPendingMs: 1000,
    ...recheck,
  };
  d.workflows = [];
  d.runs = [];
  d.recoveryPacks = [];
  return d;
}

function workflow(id) {
  return {
    id,
    name: 'Recheck keeps progress',
    description: 'Type a note, wait for the window and record the result.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      {
        id: 'stp_type',
        type: 'type',
        name: 'Type the note',
        params: { text: 'hello', foreground: 'Untitled - Notepad' },
        timeoutMs: 5000,
      },
      {
        id: 'stp_wait',
        type: 'expect',
        name: 'Assert the Notepad window',
        params: { title: 'Untitled - Notepad' },
        timeoutMs: 6000,
      },
      { id: 'stp_note', type: 'note', name: 'Record the result', params: { text: 'done' } },
    ],
  };
}

function stubProbe() {
  const executed = [];
  return {
    executed,
    executeStep: async (step) => {
      executed.push(step.type);
      if (step.type === 'expect' && /Assert the Notepad/.test(step.name || '')) {
        throw new Error('Timed out after 5000ms waiting for window to be present: Untitled - Notepad');
      }
      if (step.type === 'screenshot') {
        return {
          output: 'captured',
          evidence: [{ kind: 'screenshot', path: 'data/shots/recheck.png', width: 640, height: 360 }],
        };
      }
      return { output: `${step.type} ok`, evidence: [] };
    },
    captureScreenSignature: async () => ({ at: new Date().toISOString(), cells: [] }),
    readFocusedElement: async () => ({
      found: true,
      name: 'text area',
      controlType: 'Edit',
      editable: true,
      window: 'Untitled - Notepad',
    }),
    findUiElement: async () => ({ found: true }),
    // The window is missing until the recheck reads it, so the waitFor really
    // runs and times out instead of being pre-skipped as already present.
    inspectWindowState: async ({ title } = {}) => ({ state: 'closed', foreground: null, matches: [], requested: title || '' }),
    silentCheck: async (kind) => ({
      ok: kind === 'window',
      detail: 'window foreground: notepad :: Untitled - Notepad',
    }),
    readScreenContext: async () => ({
      foreground: { title: 'Untitled - Notepad', process: 'notepad' },
      windows: [{ title: 'Untitled - Notepad', process: 'notepad' }],
    }),
    readThinkObservation: async () => null,
    agentAsk: async () => ({ ok: false, error: 'offline' }),
  };
}

async function settle(runId) {
  for (let attempt = 0; attempt < 2400; attempt += 1) {
    const run = store.db().runs.find((entry) => entry.id === runId);
    if (run && !['queued', 'running'].includes(run.status)) {
      await engine.waitForRunCompletion(runId);
      return store.db().runs.find((entry) => entry.id === runId);
    }
    await sleep(25);
  }
  return store.db().runs.find((entry) => entry.id === runId);
}

test('a recheck settles a timed-out wait without repeating the step that passed', async () => {
  const d = resetDb();
  const wf = workflow('wf_recheck_pass');
  d.workflows = [wf];
  const probe = stubProbe();

  const run = engine.createRun(wf, { dryRun: false, probe, repair: false, aiReplan: false });
  const first = await settle(run.id);
  assert.equal(first.steps[1].status, 'failed', 'the wait timed out');
  assert.equal(first.steps[0].status, 'passed');

  const rechecked = await engine.recheckRun(first.id, { probe });
  assert.equal(rechecked.steps[1].status, 'passed', 'the window is visible now');
  assert.equal(rechecked.recheck.status, 'resolved');
  assert.equal(rechecked.recheck.attempts, 1, 'the first read already saw the window');
  assert.ok((rechecked.recheck.evidence || []).length >= 1, 'the recheck keeps a fresh screenshot');
  assert.equal(probe.executed.filter((type) => type === 'type').length, 1, 'typing was never repeated');
  assert.equal(rechecked.status, 'passed');
});

test('a failed file check is rechecked as a file, not a window', async () => {
  const d = resetDb();
  const wf = {
    id: 'wf_recheck_file',
    name: 'Recheck a declared file check',
    description: 'Type a note and assert the saved report.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      { id: 'stp_type', type: 'type', name: 'Type the note', params: { text: 'hello', foreground: 'Untitled - Notepad' }, timeoutMs: 5000 },
      {
        id: 'stp_file',
        type: 'expect',
        name: 'Assert the report file',
        params: { kind: 'file', value: 'data/shots/report.txt' },
        timeoutMs: 4000,
      },
    ],
  };
  d.workflows = [wf];
  const probe = stubProbe();
  const execute = probe.executeStep;
  probe.executeStep = async (step, ctx) => {
    if (step.type === 'expect' && /Assert the report/.test(step.name || '')) {
      throw new Error('Timed out waiting for file to be present: data/shots/report.txt');
    }
    return execute(step, ctx);
  };
  const reads = [];
  probe.silentCheck = async (kind, options) => {
    reads.push({ kind, options });
    return kind === 'file'
      ? { ok: options.path === 'data/shots/report.txt', detail: `file ${options.path || '(no path)'}` }
      : { ok: false, detail: 'window closed' };
  };

  const run = engine.createRun(wf, { dryRun: false, probe, repair: false, aiReplan: false });
  const first = await settle(run.id);
  assert.equal(first.steps[1].status, 'failed');

  const rechecked = await engine.recheckRun(first.id, { probe });
  assert.deepEqual(
    reads.map((read) => read.kind),
    ['file'],
    'the declared file check is read, not a window title'
  );
  assert.equal(reads[0].options.path, 'data/shots/report.txt', 'the file the step named is the one checked');
  assert.equal(rechecked.steps[1].status, 'passed');
  assert.equal(rechecked.recheck.status, 'resolved');
});

test('a failed absent wait is not passed by finding the window still open', async () => {
  const d = resetDb();
  const wf = {
    id: 'wf_recheck_absent',
    name: 'Recheck a closed dialog',
    description: 'Open the dialog, close it, then prove it is gone.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      { id: 'stp_type', type: 'type', name: 'Type the note', params: { text: 'hello', foreground: 'Untitled - Notepad' }, timeoutMs: 5000 },
      {
        id: 'stp_absent',
        type: 'waitFor',
        name: 'Wait for the dialog to close',
        params: { kind: 'window', value: 'Save As', mode: 'absent', timeoutMs: 5000 },
        timeoutMs: 7000,
      },
      { id: 'stp_note', type: 'note', name: 'Record the result', params: { text: 'done' } },
    ],
  };
  d.workflows = [wf];
  const probe = stubProbe();
  const execute = probe.executeStep;
  probe.executeStep = async (step, ctx) => {
    if (step.type === 'waitFor' && /dialog to close/.test(step.name || '')) {
      throw new Error('Timed out after 5000ms waiting for window to be absent: Save As');
    }
    return execute(step, ctx);
  };
  let open = true;
  probe.silentCheck = async () =>
    open
      ? { ok: true, known: true, detail: 'window foreground: notepad :: Save As' }
      : { ok: false, known: true, detail: 'window closed' };

  const run = engine.createRun(wf, { dryRun: false, probe, repair: false, aiReplan: false });
  const first = await settle(run.id);
  assert.equal(first.steps[1].status, 'failed', 'the dialog stayed open, so the absent wait timed out');

  const stillOpen = await engine.recheckRun(first.id, { probe });
  assert.equal(stillOpen.steps[1].status, 'failed', 'finding the window open is not proof it closed');
  assert.equal(stillOpen.recheck.status, 'needs_attention');
  assert.match(
    JSON.stringify(stillOpen.recheckTasks || []),
    /still there/,
    'the unresolved note says the window is still there'
  );

  open = false;
  const closed = await engine.recheckRun(first.id, { probe });
  assert.equal(closed.steps[1].status, 'passed', 'a definite absence resolves the wait');
  assert.equal(closed.recheck.status, 'resolved');
});

test('a silent check of an absent wait keeps a window that is still open', async () => {
  const d = resetDb();
  const reads = [];
  let open = true;
  const probe = {
    silentCheck: async (kind, options) => {
      reads.push({ kind, options });
      return open
        ? { ok: true, known: true, detail: 'window foreground: notepad :: Save As' }
        : { ok: false, known: true, detail: 'window closed' };
    },
  };
  const step = {
    id: 'stp_absent',
    type: 'waitFor',
    name: 'Wait for the dialog to close',
    params: { kind: 'window', value: 'Save As', mode: 'absent' },
    status: 'passed',
  };
  const run = {
    id: 'run_silent_absent',
    workflowId: 'wf_silent_absent',
    workflowName: 'Recheck a closed dialog',
    status: 'passed',
    createdAt: '2026-12-03T10:00:00.000Z',
    endedAt: '2026-12-03T10:00:05.000Z',
    steps: [step],
    pendingVerification: [
      {
        stepId: step.id,
        stepName: step.name,
        type: step.type,
        checks: ['window'],
        target: 'Save As',
        mode: 'absent',
        at: '2026-12-03T10:00:05.000Z',
      },
    ],
    verificationState: 'checking',
    evidence: [],
    log: [],
  };
  d.runs = [run];
  store.persist();

  const stillOpen = await engine.verifyRunSilently(run.id, { probe });
  assert.equal(stillOpen.ok, true);
  assert.equal(stillOpen.remaining, 1, 'finding the window open is not proof it closed');
  assert.deepEqual(
    reads.map((read) => read.kind),
    ['window'],
    'the declared window check is the one read'
  );
  assert.equal(reads[0].options.title, 'Save As', 'the dialog the step named is the one checked');
  assert.equal(run.pendingVerification.length, 1, 'the entry it cannot settle stays queued');
  assert.equal(run.pendingVerification[0].mode, 'absent', 'the absent mode survives the read');
  assert.equal(run.silentVerification.results[0].mode, 'absent');
  assert.equal(run.silentVerification.results[0].ok, true, 'the read itself reports presence');
  assert.equal(run.verificationState, 'checking', 'the run still owes the check');
  assert.match(JSON.stringify(run.log || []), /still open/);
  assert.doesNotMatch(JSON.stringify(run.log || []), /verification passed/, 'a window still there is not a pass');

  open = false;
  const closed = await engine.verifyRunSilently(run.id, { probe });
  assert.equal(closed.remaining, 0, 'a definite absence resolves the wait');
  assert.deepEqual(run.pendingVerification, []);
  assert.equal(run.silentVerification.results.length, 1, 'the latest read is the one recorded');
  assert.equal(run.silentVerification.results[0].ok, false);
  assert.equal(run.silentVerification.results[0].mode, 'absent');
  assert.equal(run.verificationState, 'complete', 'the passed run is complete once its check answers');
  assert.match(JSON.stringify(run.log || []), /verification passed/);
});

test('continue-after passes completed steps through and runs only the remainder', async () => {
  const d = resetDb({ continueAfter: true });
  const wf = workflow('wf_recheck_continue');
  d.workflows = [wf];
  const probe = stubProbe();

  const run = engine.createRun(wf, { dryRun: false, probe, repair: false, aiReplan: false });
  const first = await settle(run.id);
  assert.equal(first.steps[1].status, 'failed');
  // Simulate the restart case: the last step never got its turn.
  first.steps[2].status = 'pending';
  first.status = 'needs_review';
  store.persist();

  const rechecked = await engine.recheckRun(first.id, { probe });
  assert.equal(rechecked.recheck.continued, true);
  const retryId = rechecked.recheck.retryRunId;
  assert.ok(retryId, 'a continuation run was queued');
  const retry = await settle(retryId);
  assert.equal(retry.carriedSteps.length, 2, 'the passed type and the rechecked wait are passed through');
  assert.equal(retry.steps[0].carriedFrom.stepId, 'stp_type');
  assert.equal(retry.steps[1].status, 'passed');
  assert.equal(retry.steps[2].status, 'passed', 'the remaining note step ran');
  assert.equal(probe.executed.filter((type) => type === 'type').length, 1, 'the completed typing was not repeated');
  assert.match(JSON.stringify(retry.log || []), /Passed through/);
});

test('a run promoted late, after it was already in review, records the verdict again', async () => {
  const d = resetDb();
  const wf = workflow('wf_recheck_late');
  d.workflows = [wf];
  const probe = stubProbe();

  const run = engine.createRun(wf, { dryRun: false, probe, repair: false, aiReplan: false });
  const first = await settle(run.id);
  assert.equal(first.steps[1].status, 'failed');

  // The late case: the run went to review after the finish, its verdict check was
  // recorded then, and a presenter summary sealed the goal as not met. The
  // recheck is what turns this run into a pass, well after that record.
  first.status = 'needs_review';
  first.presenter = { ...(first.presenter || {}), summary: { ...(first.presenter?.summary || {}), goalMet: false } };
  goalCheck.checkRunGoal(first, { goal: wf.description });
  store.persist();
  assert.equal(first.goalCheck.status, 'incomplete', 'the reviewed run has an unmet goal on record');
  assert.equal(first.goalCheck.complete, false);

  const rechecked = await engine.recheckRun(first.id, { probe });

  assert.equal(rechecked.status, 'passed', 'the recheck promoted the run it reviewed');
  assert.equal(rechecked.goalCheck.status, 'complete', 'the stored check describes the run that ends here');
  assert.equal(rechecked.goalCheck.complete, true);
  assert.equal(rechecked.goalCheck.previousStatus, 'incomplete', 'the reviewed record is history, not the latest');
  assert.ok(
    (rechecked.goalChecks || []).some((check) => check.status === 'incomplete'),
    'the record made while the run was in review stays in the trace'
  );
});

test('a resolved recheck cannot erase an unresolved final-review result', async () => {
  const d = resetDb();
  const wf = workflow('wf_recheck_final_review');
  d.workflows = [wf];
  const probe = stubProbe();
  const run = engine.createRun(wf, { dryRun: false, probe, repair: false, aiReplan: false });
  const first = await settle(run.id);
  assert.equal(first.steps[1].status, 'failed');
  first.steps[0].status = 'needs_review';
  first.steps[0].resultNote = 'the final consistency review found contradictory evidence';
  first.finalReview = { changes: [{ stepId: first.steps[0].id, to: 'needs_review', reason: first.steps[0].resultNote }] };
  first.status = 'needs_review';
  store.persist();

  const rechecked = await engine.recheckRun(first.id, { probe });
  assert.equal(rechecked.recheck.status, 'resolved', 'the other failed check did resolve');
  assert.equal(rechecked.steps[1].status, 'passed');
  assert.equal(rechecked.steps[0].status, 'needs_review');
  assert.equal(rechecked.status, 'needs_review', 'the remaining final-review result keeps the run out of pass');
});

test('a run the recheck promotes to passed records the verdict again', async () => {
  const d = resetDb();
  const wf = workflow('wf_recheck_verdict');
  d.workflows = [wf];
  const probe = stubProbe();

  const run = engine.createRun(wf, { dryRun: false, probe, repair: false, aiReplan: false });
  const first = await settle(run.id);
  assert.equal(first.steps[1].status, 'failed', 'the wait timed out, so the run ended open');
  assert.notEqual(first.goalCheck?.status, 'complete', 'the failed run did not claim the goal');
  const beforeStatus = first.goalCheck?.status ?? null;

  const rechecked = await engine.recheckRun(first.id, { probe });
  assert.equal(rechecked.status, 'passed', 'the recheck promoted the run');
  assert.equal(rechecked.goalCheck?.status, 'complete', 'the stored verdict describes the run that ended here');
  assert.equal(rechecked.goalCheck?.complete, true);
  assert.equal(
    rechecked.goalCheck?.previousStatus,
    beforeStatus,
    'the stored check replaced the pre-recheck one; it was not left behind'
  );
});

test('a simulated run is never rechecked against the real desktop', async () => {
  const d = resetDb();
  const wf = workflow('wf_recheck_simulated');
  d.workflows = [wf];
  const probe = stubProbe();

  const run = engine.createRun(wf, { dryRun: true, probe, repair: false, aiReplan: false });
  const first = await settle(run.id);
  assert.equal(first.dryRun, true);
  assert.deepEqual(first.pendingVerification || [], [], 'the simulated run queued no checks');
  const stepStatus = first.steps[1].status;
  const desktopReads = probe.executed.slice();

  await assert.rejects(
    () => engine.recheckRun(first.id, { probe }),
    /simulated/,
    'the recheck refuses to read the real desktop for a rehearsal'
  );

  assert.equal(first.recheck, undefined, 'no recheck record was started');
  assert.deepEqual(first.pendingVerification || [], [], 'the refusal queued no checks');
  assert.deepEqual(probe.executed, desktopReads, 'the refusal captured no screenshot and read nothing');
  assert.equal(first.steps[1].status, stepStatus, 'the refusal left the step exactly as it was');
});

function legacySimulatedRun(id = 'run_legacy_sim') {
  return {
    id,
    workflowId: 'wf_legacy_sim',
    workflowName: 'Notepad quick capture',
    status: 'needs_review',
    dryRun: true,
    trigger: 'recovery',
    createdAt: '2026-12-03T02:33:27.152Z',
    endedAt: '2026-12-03T02:33:48.074Z',
    steps: [{ id: 'stp_one', type: 'launchApp', name: 'Open Notepad', status: 'passed', params: { app: 'Notepad' } }],
    pendingVerification: [{ stepId: 'stp_one', stepName: 'Open Notepad', checks: ['window'], target: 'Notepad' }],
    verificationState: 'checking',
    verificationAttempts: 6,
    verificationStalled: true,
    verificationNextAt: '2026-12-03T02:40:00.000Z',
    verificationReview: [{ kind: 'stalled', attempt: 6, detail: 'Review 6: 2 check(s) still open.' }],
    evidence: [],
    log: [],
  };
}

test('a leftover simulated run drops its legacy checks and checking state', async () => {
  const d = resetDb();
  d.runs = [legacySimulatedRun()];
  store.persist();

  const cleared = engine.clearLegacySimulatedChecks();

  assert.deepEqual(cleared, ['run_legacy_sim']);
  const run = d.runs[0];
  assert.deepEqual(run.pendingVerification, [], 'the queued desktop checks are dropped');
  assert.equal(run.verificationAttempts, 0, 'the legacy review attempts are cleared');
  assert.deepEqual(run.verificationReview, [], 'the legacy review entries are cleared');
  assert.equal(run.verificationState, 'unverified', 'the stored "checking" state is gone');
  assert.equal(run.verificationStalled, false);
  assert.equal(run.verificationNextAt, null);
  assert.equal(engine.summary(run).verificationState, 'unverified', 'the run detail no longer reads as checking');
  assert.equal(engine.summary(run).awaitingChecks, 0);
  assert.match(JSON.stringify(run.log || []), /Cleared/);
});

test('the verification loop never reads a simulated run, even before cleanup', async () => {
  const d = resetDb();
  d.runs = [legacySimulatedRun()];
  let verified = 0;
  const summaryResult = await loop.reviewPendingVerifications(
    {
      verify: async () => {
        verified += 1;
        return { remaining: 1 };
      },
      presence: async () => ({ idleMs: 99999 }),
      detectBlocked: false,
    },
    { onlyRunIds: ['run_legacy_sim'] }
  );
  assert.equal(verified, 0, 'no desktop read was attempted');
  assert.equal(summaryResult.reviewed, 0);
  assert.deepEqual(summaryResult.entries, []);
});
