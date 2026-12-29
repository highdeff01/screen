import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTempTree } from './support/temp-cleanup.js';
import { pathToFileURL } from 'node:url';
import {
  expectsScreenChange,
  windowChecksFor,
  resumePlan,
  resumeSteps,
  resumeRecoveryPlan,
  carryForwardPassedEffects,
  performsStepAction,
  repeatsSideEffect,
  corroboratesNoChange,
  lookupWindowFor,
  clickLandedOnInput,
  actionRegion,
  screenChangeVerdict,
} from '../server/step-effects.js';

test('typing, clicking and mutating keys must change the screen', () => {
  assert.equal(expectsScreenChange({ type: 'type', params: { text: 'python' } }), true);
  assert.equal(expectsScreenChange({ type: 'type', params: { text: '   ' } }), false);
  assert.equal(expectsScreenChange({ type: 'type', params: { textVar: 'answer' } }), true);
  assert.equal(expectsScreenChange({ type: 'click', params: { name: 'Search' } }), true);
  assert.equal(expectsScreenChange({ type: 'key', params: { keys: 'Enter' } }), true);
  assert.equal(expectsScreenChange({ type: 'key', params: { keys: ['Control', 'A'] } }), true);
});

test('copy and select-all are not expected to repaint the screen', () => {
  assert.equal(expectsScreenChange({ type: 'key', params: { keys: '^c' } }), false);
  assert.equal(expectsScreenChange({ type: 'key', params: { keys: 'ctrl+c' } }), false);
  assert.equal(expectsScreenChange({ type: 'key', params: { keys: ['ctrl+a', 'ctrl+c'] } }), false);
  assert.equal(expectsScreenChange({ type: 'scroll', params: { amount: -3 } }), false);
  assert.equal(expectsScreenChange({ type: 'wait', params: { ms: 1000 } }), false);
});

test('launchApp claims a process window, and its title for packaged apps', () => {
  // A packaged app is an execution alias: the window can belong to another
  // process, so its title is the second kind of proof.
  assert.deepEqual(windowChecksFor({ type: 'launchApp', params: { target: 'chrome.exe' } }), [
    { process: 'chrome', label: 'chrome' },
    { title: 'chrome', label: 'chrome window' },
  ]);
  assert.deepEqual(windowChecksFor({ type: 'launchApp', params: { target: 'C:/Users/Dan/Desktop/a.txt' } }), []);
  assert.deepEqual(windowChecksFor({ type: 'launchApp', params: { target: 'Google Chrome' } }), [
    { title: 'Google Chrome', label: 'Google Chrome' },
  ]);
  assert.equal(windowChecksFor({ type: 'openUrl', params: { url: 'https://google.com' } }).length, 3);
  assert.deepEqual(windowChecksFor({ type: 'type', params: { text: 'x' } }), []);
});

test('resumePlan resumes only while the plan prefix is unchanged', () => {
  const original = [
    { id: 'a', type: 'launchApp', params: { target: 'chrome.exe' } },
    { id: 'b', type: 'type', params: { text: 'question' } },
    { id: 'c', type: 'key', params: { keys: 'enter' } },
  ];
  assert.deepEqual(resumePlan(original, original, 'b').steps.map((s) => s.id), ['b', 'c']);
  assert.equal(resumePlan(original, original, 'b').skipped, 1);

  const repairedPrefix = [{ id: 'fix', type: 'wait', params: { ms: 500 } }, ...original];
  assert.equal(resumePlan(repairedPrefix, original, 'b'), null);

  const changedParams = original.map((step) =>
    step.id === 'a' ? { ...step, params: { target: 'msedge.exe' } } : step
  );
  assert.equal(resumePlan(changedParams, original, 'b'), null);
  assert.equal(resumePlan(original, original, 'missing'), null);
  assert.equal(resumePlan(original, original, 'a'), null);
});

test('a no-change screen passes when something else confirms the action', () => {
  const typeStep = { type: 'type', params: { text: 'already here' } };
  assert.equal(corroboratesNoChange({ step: typeStep }), '');
  assert.match(corroboratesNoChange({ step: typeStep, textFound: true }), /already present in the window/);
  assert.match(corroboratesNoChange({ step: typeStep, focused: { value: 'already here' } }), /field already contains/);
  assert.equal(corroboratesNoChange({ step: typeStep, focused: { name: 'Search' } }), '');
  assert.match(corroboratesNoChange({ step: typeStep, checks: [{ output: 'ok' }] }), /follow-up check passed/);
  assert.match(
    corroboratesNoChange({ step: { type: 'click', params: { name: 'Remember me' } }, focused: { name: 'Remember me' } }),
    /already focused or selected/
  );
  assert.equal(corroboratesNoChange({ step: { type: 'click', params: { name: 'Buy' } }, focused: { name: 'Cancel' } }), '');
});

test('a click that leaves the caret in the target field has landed', () => {
  const step = { type: 'click', params: { name: 'Username', window: 'Sightline Accounts' } };
  // A Tk entry often exposes a generic name, so the caret itself is the proof.
  const field = { found: true, name: 'Entry 1', controlType: 'Edit', window: 'Sightline Accounts' };
  assert.match(clickLandedOnInput({ step, focused: field }), /Entry 1/);
  assert.match(corroboratesNoChange({ step, focused: field }), /caret/);
  assert.match(
    corroboratesNoChange({ step, focused: { ...field, name: 'Username' } }),
    /already focused or selected/
  );
  // A caret in another window proves nothing about this click.
  assert.equal(clickLandedOnInput({ step, focused: { ...field, window: 'Sightline Profile' } }), '');
  // A focused button is not proof either: a button click has to change the screen.
  assert.equal(clickLandedOnInput({ step, focused: { ...field, controlType: 'Button' } }), '');
  // Typing is judged by its text, not by the caret.
  assert.equal(clickLandedOnInput({ step: { type: 'type', params: { text: 'dana' } }, focused: field }), '');
  assert.equal(clickLandedOnInput({ step, focused: { found: false, reason: 'nothing is focused' } }), '');
});

test('the identical-text lookup uses the foreground window when there is no guard', () => {
  assert.equal(lookupWindowFor({ step: { params: { foreground: 'Chrome' } }, focused: { window: 'Notepad' } }), 'Chrome');
  assert.equal(lookupWindowFor({ step: { params: {} }, focused: { window: 'probe.txt - Notepad' } }), 'probe.txt - Notepad');
  assert.equal(lookupWindowFor({ step: { params: {} }, focused: null }), '');

  const unguarded = { type: 'type', params: { text: 'same text' } };
  assert.equal(corroboratesNoChange({ step: unguarded }), '');
  assert.match(corroboratesNoChange({ step: unguarded, focused: { value: 'same text' } }), /field already contains/);
  assert.match(corroboratesNoChange({ step: unguarded, textFound: true }), /already present in the window/);
});

test('recovery resumes only when the snapshot is the exact plan that ran', () => {
  const ran = [
    { id: 'a', type: 'launchApp', params: { target: 'chrome.exe' } },
    { id: 'b', type: 'type', params: { text: 'question' } },
    { id: 'c', type: 'key', params: { keys: 'enter' } },
  ];
  assert.deepEqual(resumeRecoveryPlan(ran, ran, 'b').steps.map((s) => s.id), ['b', 'c']);

  const repairBeforeFailure = [
    { id: 'fix_wait', type: 'wait', params: { ms: 500 } },
    { id: 'fix_focus', type: 'focusWindow', params: { title: 'Chrome' } },
    ...ran,
  ];
  assert.equal(resumeRecoveryPlan(repairBeforeFailure, ran, 'b'), null);

  const replacedPrefix = ran.map((step) => (step.id === 'a' ? { ...step, params: { target: 'msedge.exe' } } : step));
  assert.equal(resumeRecoveryPlan(replacedPrefix, ran, 'b'), null);
  assert.equal(resumeRecoveryPlan(ran.slice(0, 2), ran, 'b'), null);

  // A repair after the failure is kept in the resumed suffix, not dropped.
  const repairAfterFailure = [ran[0], ran[1], { id: 'fix_shot', type: 'screenshot', params: {} }];
  assert.deepEqual(
    resumeRecoveryPlan(repairAfterFailure, ran, 'b').steps.map((s) => s.id),
    ['b', 'fix_shot']
  );
});

test('a whole-plan replay does not repeat an effect that already happened', () => {
  const ran = [
    { id: 'a', type: 'launchApp', params: { target: 'notepad.exe' }, status: 'passed' },
    { id: 'b', type: 'type', params: { text: 'hello', foreground: 'Notepad' }, status: 'passed' },
    { id: 'c', type: 'writeTextFile', params: { text: 'hello', filename: 'note.txt' }, status: 'passed' },
    { id: 'd', type: 'expect', params: { kind: 'window', value: 'Notepad' }, status: 'failed' },
  ];
  const snapshot = [
    { id: 'fix', type: 'focusWindow', params: { title: 'Notepad' } },
    ...ran.map((step) => ({ ...step })),
  ];
  const result = carryForwardPassedEffects(snapshot, ran);
  assert.deepEqual(result.steps.map((step) => step.id), ['fix', 'a', 'd']);
  assert.deepEqual(result.carried.map((step) => step.type), ['type', 'writeTextFile']);

  // A changed step is a new attempt, so it is kept.
  const changed = snapshot.map((step) =>
    step.id === 'b' ? { ...step, params: { text: 'hello again', foreground: 'Notepad' } } : step
  );
  assert.equal(carryForwardPassedEffects(changed, ran).steps.some((step) => step.id === 'b'), true);
  // A failed step was never carried, and an omission is not a completion.
  assert.equal(carryForwardPassedEffects([ran[3]], ran).carried.length, 0);
  assert.equal(repeatsSideEffect({ type: 'launchApp' }), false);
  assert.equal(repeatsSideEffect({ type: 'type' }), true);
});

test('resumeSteps starts at the failed step and keeps the rest', () => {
  const steps = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(resumeSteps(steps, 'b').map((s) => s.id), ['b', 'c']);
  assert.deepEqual(resumeSteps(steps, 'a').map((s) => s.id), ['a', 'b', 'c']);
  assert.deepEqual(resumeSteps(steps, 'missing').map((s) => s.id), ['a', 'b', 'c']);
  assert.deepEqual(resumeSteps(null, 'a'), []);
});

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sightline-step-effects-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const engine = await load('server/engine.js');

async function settle(runId) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const run = store.db().runs.find((entry) => entry.id === runId);
    if (!run || !['queued', 'running'].includes(run.status)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

after(async () => {
  try {
    store.flush();
  } finally {
    process.chdir(root);
    // Windows can hold a handle on a file that was just renamed into place, so
    // removing the temp root right after flush occasionally returns EPERM.
    await removeTempTree(tempRoot);
  }
});

test('retryRun resumes at the failed step instead of restarting the workflow', async () => {
  const d = store.db();
  d.settings.dryRun = true;
  d.settings.autoNotes = false;
  d.settings.autoRecoverFailures = false;
  d.settings.continuityAutoContinue = false;

  const workflow = {
    id: 'wf_resume_probe',
    name: 'Resume probe',
    description: 'Type a question in Chrome.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      { id: 'stp_open', type: 'launchApp', name: 'Open Chrome', params: { target: 'chrome.exe' }, timeoutMs: 10000 },
      { id: 'stp_ask', type: 'type', name: 'Ask the question', params: { text: 'what is python', foreground: 'Chrome' }, timeoutMs: 10000 },
      { id: 'stp_copy', type: 'key', name: 'Copy the answer', params: { keys: 'ctrl+c', foreground: 'Chrome' }, timeoutMs: 10000 },
    ],
  };
  d.workflows = [workflow];
  d.runs = [
    {
      id: 'run_resume_probe',
      workflowId: workflow.id,
      workflowName: workflow.name,
      status: 'failed',
      dryRun: true,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      policy: { onFailure: 'stop', maxRetries: 0 },
      variables: {},
      evidence: [],
      log: [],
      steps: workflow.steps.map((step, index) => ({
        ...step,
        status: index === 0 ? 'passed' : index === 1 ? 'failed' : 'skipped',
        error: index === 1 ? 'Type failed' : undefined,
        attempts: 1,
        evidenceIds: [],
      })),
    },
  ];
  d.recoveryPacks = [];

  const retry = await engine.retryRun('run_resume_probe', { replan: false });
  assert.equal(retry.resumedFrom?.step, 'Ask the question');
  assert.equal(retry.resumedFrom?.skipped, 1);
  // The prefix is kept on the retry as "already done" instead of being sliced
  // off, so the console can show the work that was completed.
  const ids = retry.steps.map((step) => step.id);
  assert.equal(ids.includes('stp_open'), true);
  assert.equal(retry.steps[0].status, 'passed');
  assert.equal(retry.steps[0].carriedFrom?.stepId, 'stp_open');
  assert.deepEqual(retry.carriedSteps.map((step) => step.id), ['stp_open']);
  assert.equal(ids.includes('stp_ask'), true);
  assert.equal(ids.includes('stp_copy'), true);
  await settle(retry.id);
  store.flush();
});

test('retryRun replays in full when the plan was repaired before the failure', async () => {
  const d = store.db();
  const workflow = {
    id: 'wf_resume_repair_probe',
    name: 'Repair probe',
    description: 'Type a question in Chrome after a repair wait.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      { id: 'stp_repair_wait', type: 'wait', name: 'Repair wait', params: { ms: 400 }, timeoutMs: 3000 },
      { id: 'stp_repair_open', type: 'launchApp', name: 'Open Chrome', params: { target: 'chrome.exe' }, timeoutMs: 10000 },
      { id: 'stp_repair_ask', type: 'type', name: 'Ask the question', params: { text: 'what is python', foreground: 'Chrome' }, timeoutMs: 10000 },
      { id: 'stp_repair_copy', type: 'key', name: 'Copy the answer', params: { keys: 'ctrl+c', foreground: 'Chrome' }, timeoutMs: 10000 },
    ],
  };
  d.workflows.push(workflow);
  d.runs.push({
    id: 'run_resume_repair_probe',
    workflowId: workflow.id,
    workflowName: workflow.name,
    status: 'failed',
    dryRun: true,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    policy: { onFailure: 'stop', maxRetries: 0 },
    variables: {},
    evidence: [],
    log: [],
    steps: workflow.steps.slice(1).map((step, index) => ({
      ...step,
      status: index === 0 ? 'passed' : index === 1 ? 'failed' : 'skipped',
      error: index === 1 ? 'Type failed' : undefined,
      attempts: 1,
      evidenceIds: [],
    })),
  });

  const retry = await engine.retryRun('run_resume_repair_probe', { replan: false });
  assert.equal(retry.resumedFrom, undefined);
  const ids = retry.steps.map((step) => step.id);
  assert.equal(ids.includes('stp_repair_wait'), true);
  assert.equal(ids.includes('stp_repair_open'), true);
  assert.equal(ids.includes('stp_repair_ask'), true);
  await settle(retry.id);
  store.flush();
});

test('the region an action touched is built from the point it clicked', () => {
  const frame = { screen: { x: 0, y: 0, width: 1920, height: 1080 } };
  const box = actionRegion({ type: 'click', clickPoint: { x: 1000, y: 500 } }, frame);
  assert.ok(box.w > 0 && box.h > 0);
  assert.ok(box.x < 1000 / 1920 && box.x + box.w > 1000 / 1920);
  assert.ok(box.y < 500 / 1080 && box.y + box.h > 500 / 1080);
  // The step's own x/y is used when no click was recorded, and a virtual screen
  // with a negative origin is offset, not ignored.
  const fromParams = actionRegion({ type: 'click', params: { x: -100, y: 10 } }, { screen: { x: -1920, y: 0, width: 1920, height: 1080 } });
  // -100 on a screen starting at -1920 is 1820/1920 of the way across.
  assert.ok(fromParams.x < 1820 / 1920 && fromParams.x + fromParams.w > 1820 / 1920);
  assert.equal(actionRegion({ type: 'type', params: { text: 'x' } }, frame), null, 'typing has no point to box');
  assert.equal(actionRegion({ type: 'click', params: { x: 10, y: 10 } }, {}), null, 'without bounds the point cannot be placed');
});

test('movement in the touched region settles a step the whole screen did not', () => {
  const step = { type: 'click', name: 'Tick Remember me' };
  const still = screenChangeVerdict({ step, changedPct: 0 });
  assert.equal(still.ok, false);
  const ticked = screenChangeVerdict({ step, changedPct: 0, region: { moved: true, peakDelta: 3 } });
  assert.equal(ticked.ok, true);
  assert.match(ticked.corroborated, /the area the action touched changed \(3\/255\)/);
  // An unmoved region leaves the old verdict exactly as it was.
  assert.equal(screenChangeVerdict({ step, changedPct: 0, region: { moved: false } }).ok, false);
  // Steps that need no repaint are not held to either.
  assert.equal(screenChangeVerdict({ step: { type: 'key', params: { keys: '^c' } }, changedPct: 0, region: { moved: false } }).ok, true);
});

test('only a repair that performs the step may replace it', () => {
  const click = { type: 'clickElement', name: 'Click Notifications', params: { window: 'Sightline Profile', name: 'Notifications' } };
  // Preparation is not the action: a wait, a focus or a stray Escape clears the
  // way for the click but never clicks, so the step must still run after them.
  assert.equal(performsStepAction(click, [{ type: 'wait', params: { ms: 1200 } }]), false);
  assert.equal(performsStepAction(click, [{ type: 'focusWindow', params: { title: 'Sightline Profile' } }]), false);
  assert.equal(performsStepAction(click, [{ type: 'key', params: { keys: 'escape' } }]), false);
  assert.equal(performsStepAction(click, [{ type: 'expect', params: { kind: 'window', value: 'Notifications' } }]), false);
  // A real click does the job.
  assert.equal(performsStepAction(click, [{ type: 'click', params: { x: 137, y: 250 } }]), true);
  assert.equal(performsStepAction(click, [{ type: 'clickElement', params: { name: 'Notifications' } }]), true);
  assert.equal(performsStepAction(click, [{ type: 'focusWindow' }, { type: 'click' }]), true);
  // Enter activates only the focused control. Without that fact the keys are
  // preparation — with a form in front, Enter submits the form, not the control
  // this step names — so the click itself still has to land.
  const key = [{ type: 'key', params: { keys: 'enter' } }];
  assert.equal(performsStepAction(click, key), false);
  const notifications = { found: true, name: 'Notifications', window: 'Sightline Profile', controlType: 'Button' };
  assert.equal(performsStepAction(click, key, { focused: notifications }), true);
  // The caret in another control, or another window, proves nothing about it.
  assert.equal(performsStepAction(click, key, { focused: { ...notifications, name: 'Save' } }), false);
  assert.equal(performsStepAction(click, key, { focused: { ...notifications, window: 'Sightline Media' } }), false);
  assert.equal(performsStepAction(click, key, { focused: { found: false, reason: 'nothing is focused' } }), false);
  // Space on the focused control activates it like Enter; Escape and Tab do not.
  assert.equal(
    performsStepAction(click, [{ type: 'key', params: { keys: 'space' } }], { focused: notifications }),
    true
  );
  assert.equal(
    performsStepAction(click, [{ type: 'key', params: { keys: 'escape' } }], { focused: notifications }),
    false
  );
  // A check is only replaced by the same check; a wait proves nothing.
  const expectStep = { type: 'expect', params: { kind: 'window', value: 'Saved' } };
  assert.equal(performsStepAction(expectStep, [{ type: 'wait', params: { ms: 500 } }]), false);
  assert.equal(performsStepAction(expectStep, [{ type: 'expect', params: { kind: 'window', value: 'Saved' } }]), true);
  // Typing is replaced by typing or a clipboard paste, never by a click.
  const typing = { type: 'type', params: { text: 'hello' } };
  assert.equal(performsStepAction(typing, [{ type: 'clipboard', params: { action: 'paste' } }]), true);
  assert.equal(performsStepAction(typing, [{ type: 'click', params: { x: 1, y: 2 } }]), false);
  assert.equal(performsStepAction(click, []), false);
});
