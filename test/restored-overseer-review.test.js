import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-overseer-review-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const overseer = await load('server/overseer.js');
const review = await load('server/step-review.js');

after(() => {
  try {
    store.flush();
    overseer.stopOverseer();
    overseer.resetOverseer();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

function stuckRun() {
  return {
    id: 'run_overseer_test',
    status: 'running',
    currentStepId: 'step_search',
    steps: [{
      id: 'step_search',
      type: 'click',
      name: 'Click Search',
      status: 'running',
      params: { element: 'Search', foreground: 'Library - Chrome' },
    }],
    log: [],
  };
}

test('the overseer turns a repeated window stall into a reviewable workflow step', () => {
  overseer.resetOverseer();
  const title = 'Library - Chrome';
  const run = stuckRun();
  const history = [1, 2, 3].map((at) => ({ key: `step_search|${title.toLowerCase()}`, at }));
  const sample = overseer.overseerSample({ run, monitor: { current: { title, process: 'chrome' } }, history });
  const suggestion = sample.suggestions.find((entry) => entry.kind === 'intercept');
  assert.ok(suggestion);
  assert.equal(suggestion.action.params.element, 'Search');

  store.db().workflows = [{ id: 'wf_overseer_test', name: 'Test workflow', steps: [] }];
  const applied = overseer.applyOverseerSuggestion(suggestion.id, 'wf_overseer_test');
  assert.equal(applied.workflow.steps.length, 1);
  assert.equal(applied.workflow.steps[0].type, 'click');
  assert.equal(applied.workflow.steps[0].params.foreground, title);
});

test('the final consistency review changes a contradictory pass to needs_review', () => {
  const run = {
    id: 'run_review_test',
    status: 'running',
    steps: [
      { id: 'good', type: 'screenshot', name: 'Capture', status: 'passed' },
      { id: 'bad', type: 'click', name: 'Click Submit', status: 'passed', verification: { ok: false, detail: 'no dialog opened' } },
    ],
    log: [],
  };
  const result = review.finalConsistencyReview(run);
  assert.equal(result.changes.length, 1);
  assert.equal(run.steps[0].status, 'passed');
  assert.equal(run.steps[1].status, 'needs_review');
  assert.equal(run.finalReview.changes[0].stepId, 'bad');
});

test('step review queues a bounded rerun when a passed result contradicts its record', () => {
  const run = {
    id: 'run_review_rerun',
    status: 'running',
    steps: [
      { id: 'a', type: 'type', name: 'Type answer', status: 'passed', error: 'window vanished' },
      { id: 'b', type: 'screenshot', name: 'Capture', status: 'passed' },
    ],
    log: [],
    reviewReruns: 0,
  };
  const result = review.reviewCompletedStep(run, run.steps[1], { maxReruns: 1 });
  assert.equal(result.changed[0].to, 'needs_review');
  assert.equal(result.reruns.length, 1);
  assert.equal(run.steps.find((step) => step.rerunOf === 'a').status, 'pending');
  assert.equal(run.reviewReruns, 1);
});
