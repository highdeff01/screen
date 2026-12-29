import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-closeout-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const closeout = await load('server/closeout.js');

after(() => {
  try {
    store.flush();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

beforeEach(() => {
  const d = store.db();
  d.runs = [];
  d.workflows = [];
  d.suggestions = [];
  store.persist();
});

const typeStep = (overrides = {}) => ({
  id: 's_type',
  type: 'type',
  name: 'Type the note',
  params: { text: 'hello' },
  status: 'passed',
  output: 'typed :: Untitled - Notepad',
  ...overrides,
});

/** A run that opened a scratch Notepad and typed into it. */
function probeRun({ title = 'Untitled - Notepad', status = 'passed', history = [] } = {}) {
  const d = store.db();
  d.runs = [...history, {
    id: 'run_closeout_probe',
    workflowId: 'wf_probe',
    workflowName: 'Notepad quick capture',
    status,
    steps: [typeStep()],
    ledger: [{ type: 'type', name: 'Type the note', params: { text: 'hello' }, status: 'passed' }],
    lastWindow: { title, process: 'Notepad', hwnd: 4242, at: new Date().toISOString() },
    log: [],
  }];
  d.workflows = [{ id: 'wf_probe', name: 'Notepad quick capture', description: 'capture a quick note', steps: [], status: 'ready' }];
  store.persist();
  return d.runs[d.runs.length - 1]; // the probe run, not the history runs
}

test('unsaved scratch work predicts save', () => {
  const run = probeRun();
  const prediction = closeout.predictCloseout(run);
  assert.equal(prediction.action, 'save');
  assert.match(prediction.reasons.join(' '), /never saved/);
  const steps = prediction.followUpSteps || closeout.followUpSteps(prediction);
  assert.ok(steps.some((step) => step.type === 'key' && /ctrl\+s/i.test(JSON.stringify(step.params))));
});

test('previous runs that closed after the same step upgrade the verdict to save-close', () => {
  const history = [{
    id: 'run_history_1',
    workflowId: 'wf_probe',
    workflowName: 'Notepad quick capture',
    status: 'passed',
    ledger: [
      { type: 'type', name: 'Type the note', params: { text: 'hello' }, status: 'passed' },
      { type: 'closeWindow', name: 'Close it', params: { title: 'Untitled - Notepad' }, status: 'passed' },
    ],
  }];
  const run = probeRun({ history });
  const prediction = closeout.predictCloseout(run);
  assert.equal(prediction.action, 'save-close');
  assert.match(prediction.reasons.join(' '), /disposable/);
  const steps = prediction.followUpSteps || closeout.followUpSteps(prediction);
  assert.ok(steps.some((step) => step.type === 'key'));
  assert.ok(steps.some((step) => step.type === 'closeWindow'));
});

test('a saved document with no need to stay predicts close', () => {
  const run = probeRun({ title: 'https://example.com - Google Chrome' });
  const prediction = closeout.predictCloseout(run);
  assert.equal(prediction.action, 'close');
});

test('a window the goal asked for is left open on purpose', () => {
  const run = probeRun({ title: 'Untitled - Notepad' });
  run.workflowName = 'Open Notepad';
  store.db().workflows[0].name = 'Open Notepad';
  store.db().workflows[0].description = 'open Notepad and keep it open';
  store.persist();
  const prediction = closeout.predictCloseout(run);
  assert.equal(prediction.action, 'leave');
  assert.match(prediction.reasons.join(' '), /goal/);
});

test('recordCloseout logs the prediction and drafts one closeout suggestion', () => {
  const run = probeRun({ status: 'passed' });
  const recorded = closeout.recordCloseout(run);
  assert.equal(recorded.action, 'save');
  assert.ok((run.log || []).some((line) => /Follow-up prediction/.test(line.message || '')));
  // Second call is a no-op (recorded once).
  closeout.recordCloseout(run);
  const suggestions = store.db().suggestions.filter((entry) => entry.kind === 'closeout' && entry.runId === 'run_closeout_probe');
  assert.equal(suggestions.length, 1);
  // Failed runs get no closeout — there is nothing to finish.
  const failed = probeRun({ status: 'failed' });
  failed.id = 'run_failed_probe';
  store.db().runs[0] = failed;
  store.persist();
  assert.equal(closeout.recordCloseout(failed), null);
});

test('appendCloseout writes the steps into the workflow after operator approval', () => {
  const run = probeRun();
  closeout.recordCloseout(run);
  const result = closeout.appendCloseout('run_closeout_probe');
  assert.equal(result.appended, 2);
  const workflow = store.db().workflows.find((entry) => entry.id === 'wf_probe');
  assert.equal(workflow.steps.length, 2);
  assert.equal(workflow.steps[0].type, 'key');
  assert.equal(workflow.steps[0].params.foreground, 'Untitled - Notepad');
  assert.equal(run.closeout.appended, true);
  assert.throws(() => closeout.appendCloseout('run_closeout_probe'), /No closeout prediction|already/);
});

test('an unresolved screen mismatch is named before the window advice', () => {
  const run = probeRun();
  run.screenReviewUnresolved = true;
  run.screenMismatches = [
    {
      stepId: 's_type',
      stepName: 'Type the note',
      at: new Date().toISOString(),
      attempts: 2,
      mismatch: 'the note is not in the window',
    },
  ];
  store.persist();

  const prediction = closeout.predictCloseout(run);
  assert.equal(prediction.action, 'save', 'the window advice itself still stands');
  assert.equal(prediction.screenReview.unresolved, true);
  assert.equal(prediction.screenReview.step, 'Type the note');
  assert.match(prediction.reasons[0], /automatic screen check did not match after “Type the note”/);
  assert.ok(prediction.confidence < 0.7, 'the prediction is less certain while the frame disagrees');
  assert.match(prediction.reasons.join(' '), /never saved/, 'the window reason is kept, just not first');

  const recorded = closeout.recordCloseout(run);
  assert.equal(recorded.screenReview.unresolved, true, 'the closeout on the run carries the mismatch');
});

test('a stored closeout that predates the screen review picks up a later mismatch', () => {
  const run = probeRun();
  closeout.recordCloseout(run);
  assert.equal(run.closeout.screenReview, undefined, 'the stored closeout was written before the field existed');
  const confidenceBefore = run.closeout.confidence;

  run.screenReviewUnresolved = true;
  run.screenMismatches = [
    {
      stepId: 's_type',
      stepName: 'Type the note',
      at: new Date().toISOString(),
      attempts: 2,
      mismatch: 'the note is not in the window',
    },
  ];
  store.persist();

  const view = closeout.closeoutFor(run);
  assert.equal(view.screenReview.unresolved, true);
  assert.equal(view.screenReview.step, 'Type the note');
  assert.match(view.screenReview.detail, /not in the window/);
  assert.match(view.reasons[0], /automatic screen check did not match after “Type the note”/);
  assert.ok(view.confidence < confidenceBefore, 'the stored confidence drops while the frame disagrees');
  assert.equal(run.closeout.screenReview, undefined, 'a view does not write the stored closeout');
  assert.equal(run.closeout.confidence, confidenceBefore, 'and it does not lower the stored confidence either');

  const again = closeout.closeoutFor(run);
  assert.equal(again.confidence, view.confidence, 'every read builds the same filled copy');
  assert.equal(again.reasons.filter((reason) => /automatic screen check/.test(reason)).length, 1);
  assert.equal(run.closeout.screenReview, undefined, 'and still leaves the record as it was written');
});

test('the closeout read never records one for a run that has none', () => {
  const run = probeRun();
  const view = closeout.readCloseout(run);
  assert.equal(view, null, 'a run with no closeout reads as none');
  assert.equal(run.closeout, undefined, 'the read did not record one');
  assert.equal((run.log || []).length, 0, 'the read wrote no log line');
  assert.equal(
    store.db().suggestions.filter((entry) => entry.kind === 'closeout').length,
    0,
    'the read drafted no suggestion'
  );
});

test('the closeout read route answers from the stored record only', () => {
  const source = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  const start = source.indexOf("route('GET', /^\\/api\\/closeout\\/([^/]+)$/");
  assert.ok(start >= 0, 'the read route exists');
  const end = source.indexOf("route('POST', /^\\/api\\/closeout\\/([^/]+)\\/append$/", start);
  const route = source.slice(start, end > start ? end : start + 700);
  assert.match(route, /readCloseout\(run\)/, 'the read answers from the stored closeout');
  assert.doesNotMatch(route, /recordCloseout/, 'a GET never records a closeout');
});

test('a stored closeout with no mismatch is left exactly as recorded', () => {
  const run = probeRun();
  closeout.recordCloseout(run);
  const stored = { ...run.closeout };
  const view = closeout.closeoutFor(run);
  assert.deepEqual(view, stored);
  assert.equal(view.screenReview, undefined);
  assert.equal(closeout.closeoutFor({ lastWindow: null }), null, 'no closeout at all stays none');
});

test('a run with no window gets a quiet leave', () => {
  const run = probeRun();
  run.lastWindow = null;
  store.persist();
  const prediction = closeout.predictCloseout(run);
  assert.equal(prediction.action, 'leave');
  assert.equal((prediction.followUpSteps || []).length, 0);
});
