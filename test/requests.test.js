import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-reqs-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const requests = await load('server/requests.js');

after(() => {
  try {
    store.flush();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('the matcher covers every expectancy type, with reasons on a miss', () => {
  assert.equal(requests.matchExpectancy({ type: 'exact', pattern: 'build 42' }, 'Build 42').matched, true);
  assert.equal(requests.matchExpectancy({ type: 'contains', pattern: 'deploy' }, 'please deploy build 7').matched, true);
  assert.equal(requests.matchExpectancy({ type: 'regex', pattern: 'build\\s+#?\\d+' }, 'ship build #42').matched, true);
  assert.equal(requests.matchExpectancy({ type: 'choice', options: ['yes', 'no'] }, 'Yes').matched, true);
  assert.equal(requests.matchExpectancy({ type: 'number', min: 1, max: 100 }, 'about 42 percent').matched, true);
  assert.equal(requests.matchExpectancy({ type: 'number', max: 10 }, '42').matched, false);
  assert.equal(requests.matchExpectancy({ type: 'boolean' }, 'confirm').matched, true);
  assert.equal(requests.matchExpectancy({ type: 'boolean' }, 'maybe').matched, false);
  assert.equal(requests.matchExpectancy({ type: 'tokens', pattern: 'deploy build staging' }, 'we deploy the build to staging now').matched, true);
  assert.equal(requests.matchExpectancy({ type: 'tokens', pattern: 'Deploy Build Staging' }, 'we deploy the build to staging now').matched, true);
  assert.equal(requests.matchExpectancy({ type: 'tokens', pattern: 'deploy build staging' }, 'we had lunch').matched, false);
  const repeatedAlternation = requests.matchExpectancy({ type: 'regex', pattern: '^(a|aa)+$' }, 'aaaaaaaaaaaaaaaaaaaa!');
  assert.equal(repeatedAlternation.reason, 'invalid regex', 'catastrophic repeated alternation is rejected before execution');
  const repeatedAtoms = requests.matchExpectancy({ type: 'regex', pattern: '^a*a*a*a*b$' }, `${'a'.repeat(1000)}!`);
  assert.equal(repeatedAtoms.reason, 'invalid regex', 'overlapping adjacent unbounded atoms are rejected before execution');
  for (const pattern of ['^(a|aa){0,1000}$', '^(a+){1,1000}$']) {
    assert.equal(requests.matchExpectancy({ type: 'regex', pattern }, `${'a'.repeat(30)}!`).reason, 'invalid regex', `nested ambiguity in ${pattern} is rejected`);
  }
  assert.equal(requests.matchExpectancy({ type: 'regex', pattern: '^(ab)+$' }, 'abab').matched, true, 'safe repeated groups remain available');
  assert.equal(requests.matchExpectancy({ type: 'regex', pattern: '^a*b*$' }, 'aaabb').matched, true, 'disjoint repeated literals remain available');
  assert.equal(requests.matchExpectancy({ type: 'regex', pattern: 'build\\s+#?\\d+' }, 'ship build #42').matched, true, 'bounded linear patterns remain available');
  const miss = requests.matchExpectancy({ type: 'contains', pattern: 'deploy' }, 'all clear');
  assert.equal(miss.matched, false);
  assert.match(miss.reason, /not found/);
  assert.equal(requests.matchExpectancy({ type: 'telepathy' }, 'x').matched, false, 'unknown types never match');
});

test('a request loops on misses, falls back, then exhausts — and habits learn', () => {
  const first = requests.askAiRequest({
    question: 'Which build should I deploy?',
    requester: 'Deploy Agent',
    expectancy: { type: 'number', min: 1, max: 999 },
    fallbacks: [{ type: 'contains', pattern: 'build' }],
    recheck: { maxAttempts: 2 },
  });
  assert.equal(first.status, 'open');
  assert.equal(first.attempts, 0);

  const missed = requests.answerAiRequest(first.id, 'no idea');
  assert.equal(missed.status, 'recheck', 'a miss loops the request back for a recheck');
  assert.equal(missed.attempts, 1);
  assert.equal(missed.answers[0].matched, false);

  const missedAgain = requests.answerAiRequest(first.id, 'still no idea');
  assert.equal(missedAgain.status, 'fallback', 'exhausting the loop walks the fallback chain');
  assert.equal(missedAgain.activeFallback, 1);
  assert.equal(missedAgain.attempts, 0, 'the loop budget resets per expectancy');

  const matched = requests.answerAiRequest(first.id, '42');
  assert.equal(matched.status, 'matched');
  assert.equal(matched.answers[0].via, 'answer');

  const habit = requests.requestsStatus().habits.find((entry) => entry.requester === 'deploy agent');
  assert.ok(habit, 'a habit record exists for the requester');
  assert.equal(habit.asks, 1);
  assert.equal(habit.matchRate, 100);
  assert.equal(habit.bestFallback, 1, 'the fallback that finally matched is remembered');
  assert.equal(habit.avgAttempts, 3, 'fallback transitions do not erase prior attempts');
  assert.equal(requests.replicationCheck(first.id).ok, true, 'a primary answer still replicates after a fallback became active');

  assert.throws(() => requests.answerAiRequest(first.id, '42'), /matched, not accepting/);
});

test('answers cannot skip ahead to a later fallback', () => {
  const request = requests.askAiRequest({
    question: 'Which deploy label is correct?',
    requester: 'Order checker',
    expectancy: { type: 'number', max: 10 },
    fallbacks: [{ type: 'contains', pattern: 'build' }, { type: 'exact', pattern: 'ship it' }],
    recheck: { maxAttempts: 1 },
  });
  const first = requests.answerAiRequest(request.id, 'ship it');
  assert.equal(first.status, 'fallback');
  assert.equal(first.activeFallback, 1);
  const second = requests.answerAiRequest(request.id, 'ship it');
  assert.equal(second.status, 'fallback', 'the second fallback is not accepted before the first one finishes');
  assert.equal(second.activeFallback, 2);
  const third = requests.answerAiRequest(request.id, 'ship it');
  assert.equal(third.status, 'matched', 'the ordered chain advances and accepts the second fallback');
  assert.equal(requests.replicationCheck(request.id).ok, true);
});

test('matched answers stay intact and overlong answers are rejected before matching', () => {
  const request = requests.askAiRequest({ question: 'Return the full report', expectancy: { type: 'contains', pattern: 'needle-at-the-end' } });
  const answer = `${'x'.repeat(1200)} needle-at-the-end`;
  const matched = requests.answerAiRequest(request.id, answer);
  assert.equal(matched.answers[0].value, answer);
  assert.equal(requests.replicationCheck(request.id).ok, true);
  const tooLong = requests.askAiRequest({ question: 'Return a bounded answer', expectancy: { type: 'contains', pattern: 'ok' } });
  assert.throws(() => requests.answerAiRequest(tooLong.id, 'x'.repeat(10001)), /at most 10000/);
  assert.equal(tooLong.attempts, 0, 'oversized values do not affect attempts or matching');
});

test('workflow apply requires current element checks and revokes stale settled plans', () => {
  const store2 = store;
  store2.db().workflows = [{ id: 'wf_req_guard', name: 'Guarded workflow', steps: [{ id: 'step_guard', type: 'wait', name: 'Wait', params: { ms: 10 } }] }];
  const request = requests.askAiRequest({
    question: 'Confirm the Save button is present.',
    expectancy: { type: 'boolean' },
    elements: [{ name: 'Save button' }],
    workflowId: 'wf_req_guard',
    stepId: 'step_guard',
    paramKey: 'confirmed',
  });
  requests.answerAiRequest(request.id, 'yes');
  assert.equal(requests.settlePlan(request.id).verdict, 'not-ready', 'declared elements must be checked before settlement');
  requests.verifyElements(request.id, [{ name: 'Save button', present: true }]);
  assert.equal(requests.settlePlan(request.id).verdict, 'not-ready', 'replication must pass before settlement');
  requests.replicationCheck(request.id);
  assert.equal(requests.settlePlan(request.id).verdict, 'good');
  requests.verifyElements(request.id, [{ name: 'Save button', present: false }]);
  assert.equal(request.plan.settledAt, null, 'a later failed element check invalidates the earlier settlement');
  assert.throws(() => requests.applyAnswerToWorkflow(request.id), /Settle the plan/);
  requests.verifyElements(request.id, [{ name: 'Save button', present: true }]);
  requests.replicationCheck(request.id);
  requests.settlePlan(request.id);
  request.matchedSpec = { type: 'contains', pattern: 'never matches' };
  assert.equal(requests.replicationCheck(request.id).ok, false);
  assert.equal(request.plan.settledAt, null, 'a failed replication invalidates the earlier settlement');
  assert.throws(() => requests.applyAnswerToWorkflow(request.id), /Settle the plan/);
});

test('live rechecks feed observed values through the same matcher', () => {
  const request = requests.askAiRequest({
    question: 'Is the installer window up?',
    requester: 'Setup Watcher',
    expectancy: { type: 'boolean' },
    recheck: { maxAttempts: 3 },
  });
  const missed = requests.recheckAiRequest(request.id, 'desktop — no installer visible');
  assert.equal(missed.status, 'recheck');
  assert.equal(missed.answers[0].via, 'live');
  const hit = requests.recheckAiRequest(request.id, 'yes');
  assert.equal(hit.status, 'matched');
  assert.equal(hit.answers[0].via, 'live');
  assert.throws(() => requests.recheckAiRequest(request.id, 'yes'), /nothing to recheck/);
});

test('legacy request attempt totals include answers saved before the totalAttempts field existed', () => {
  const answered = requests.askAiRequest({ question: 'Choose a build', expectancy: { type: 'number', min: 1 } });
  answered.totalAttempts = undefined;
  answered.answers = [{ value: 'nope', matched: false }];
  requests.answerAiRequest(answered.id, '42');
  assert.equal(answered.totalAttempts, 2);

  const observed = requests.askAiRequest({ question: 'Is setup ready?', expectancy: { type: 'boolean' } });
  observed.totalAttempts = undefined;
  observed.answers = [{ value: 'unknown', matched: false }];
  requests.recheckAiRequest(observed.id, 'yes');
  assert.equal(observed.totalAttempts, 2);
});

test('element verification flags missing, early and in-use elements', () => {
  const request = requests.askAiRequest({
    question: 'Confirm the settings screen shows the expected controls.',
    requester: 'UI Checker',
    expectancy: { type: 'boolean' },
    elements: [{ name: 'Save button' }, { name: 'Theme picker', index: 2 }, { name: 'Advanced tab', index: 1 }],
  });
  requests.answerAiRequest(request.id, 'yes');
  const elements = requests.verifyElements(request.id, [
    { name: 'Save button', present: true },
    { name: 'Advanced tab', present: true, inUse: true },
  ]);
  assert.equal(elements.results.length, 3);
  assert.equal(elements.results.find((entry) => entry.name === 'Theme picker').present, false, 'missing element reported');
  assert.equal(elements.results.find((entry) => entry.name === 'Advanced tab').inUse, true);
  assert.equal(requests.findAiRequest(request.id).elementsOk, false, 'a missing element blocks the pass');
  const after = requests.verifyElements(request.id, [
    { name: 'Theme picker', present: true },
    { name: 'Save button', present: true },
    { name: 'Advanced tab', present: true },
  ]);
  assert.equal(requests.findAiRequest(request.id).elementsOk, true, 'all expected elements seen');
  assert.equal(after.results.find((entry) => entry.name === 'Theme picker').early, true, 'an element seen before its turn (index 2) is flagged early');
  const inUse = requests.verifyElements(request.id, [{ name: 'Theme picker', present: true, inUse: true }, { name: 'Save button', present: true }, { name: 'Advanced tab', present: true }]);
  assert.equal(inUse.results.find((entry) => entry.name === 'Theme picker').inUse, true, 'in-use is reported, not treated as missing');
});

test('replication check and the shadow mirror agree or disagree, on record', () => {
  const request = requests.askAiRequest({
    question: 'Deploy build 42?',
    requester: 'Mirror Bot',
    expectancy: { type: 'boolean' },
    mirrorPredicted: 'yes',
  });
  requests.answerAiRequest(request.id, 'yes');
  assert.equal(requests.findAiRequest(request.id).mirror.agreed, true, 'the shadow mirror prediction is compared');
  const replication = requests.replicationCheck(request.id);
  assert.equal(replication.ok, true, 'the matched answer reproduces through the same matcher');
  assert.equal(replication.mirrorAgrees, true);
});

test('a settled plan feeds the answer into a workflow step; an unsettled one is refused', async () => {
  const store2 = await load('server/store.js');
  const d = store2.db();
  d.workflows = d.workflows || [];
  d.workflows.push({ id: 'wf_reqs', name: 'Deploy pipeline', steps: [{ id: 'step_1', type: 'wait', name: 'Wait', params: { ms: 100 } }], updatedAt: 0 });
  store2.persist();

  const wired = requests.askAiRequest({
    question: 'Which build number?',
    requester: 'Deploy Agent',
    expectancy: { type: 'number', min: 1 },
    workflowId: 'wf_reqs',
    stepId: 'step_1',
    paramKey: 'build',
  });
  requests.answerAiRequest(wired.id, '42');
  assert.throws(() => requests.applyAnswerToWorkflow(wired.id), /Settle the plan/, 'no workflow write before the backtracking review');
  requests.replicationCheck(wired.id);
  const plan = requests.settlePlan(wired.id);
  assert.equal(plan.verdict, 'good');
  const applied = requests.applyAnswerToWorkflow(wired.id);
  assert.equal(applied.created, false);
  const workflow = store2.db().workflows.find((entry) => entry.id === 'wf_reqs');
  assert.equal(workflow.steps.find((step) => step.id === 'step_1').params.build, '42', 'the answer landed in the wired step param');

  const appended = requests.askAiRequest({
    question: 'Note the deploy window.',
    requester: 'Deploy Agent',
    expectancy: { type: 'boolean' },
    workflowId: 'wf_reqs',
  });
  requests.answerAiRequest(appended.id, 'yes');
  requests.replicationCheck(appended.id);
  requests.settlePlan(appended.id);
  const once = requests.applyAnswerToWorkflow(appended.id);
  assert.equal(once.created, true, 'an unwired answer becomes a new step');
  const twice = requests.applyAnswerToWorkflow(appended.id);
  assert.equal(twice.ok, true);
  assert.match(twice.note, /already applied/, 'applying twice does not duplicate work');
  const grown = store2.db().workflows.find((entry) => entry.id === 'wf_reqs');
  assert.equal(grown.steps.length, 2);
});

test('tradeoff sends risky or unproven requesters through the command center', () => {
  const risky = requests.askAiRequest({
    question: 'Delete the stale branch?',
    requester: 'New Agent',
    risk: 'high',
    expectancy: { type: 'boolean' },
  });
  const high = requests.decideTradeoff(risky.id);
  assert.equal(high.mode, 'command-center');
  assert.match(high.reason, /risk high/);

  const safe = requests.askAiRequest({
    question: 'Read-only scan ok?',
    requester: 'Trusted Agent',
    risk: 'low',
    expectancy: { type: 'boolean' },
  });
  const low = requests.decideTradeoff(safe.id);
  assert.equal(low.mode, 'agent', 'low risk may run on the agent side');
});

test('habits auto-tune the loop defaults for the next requests', () => {
  for (let i = 0; i < 3; i += 1) {
    const request = requests.askAiRequest({
      question: `Retry question ${i}?`,
      requester: 'Flaky Agent',
      expectancy: { type: 'number', min: 1 },
      recheck: { maxAttempts: 3 },
    });
    requests.answerAiRequest(request.id, 'nope');
    requests.answerAiRequest(request.id, 'nah');
    requests.answerAiRequest(request.id, '7');
  }
  const tuned = requests.autoTune({ requester: 'Flaky Agent' });
  assert.ok(tuned.maxAttempts > 3, `a requester that usually needs retries gets a wider loop (got ${tuned.maxAttempts})`);
  const status = requests.requestsStatus();
  assert.ok(status.defaults.maxAttempts >= 3);
});

test('validation: no question, no expectancy, unknown ids', () => {
  assert.throws(() => requests.askAiRequest({ question: '' }), /needs a question/);
  assert.throws(() => requests.askAiRequest({ question: 'hi', expectancy: { type: 'contains', pattern: '' } }), /needs a pattern/);
  assert.throws(() => requests.answerAiRequest('req_nope', 'x'), /Request not found/);
  assert.throws(() => requests.settlePlan('req_nope'), /Request not found/);
  const cancelled = requests.askAiRequest({ question: 'cancel me', expectancy: { type: 'boolean' } });
  requests.cancelAiRequest(cancelled.id);
  assert.equal(requests.findAiRequest(cancelled.id).status, 'cancelled');
  assert.throws(() => requests.answerAiRequest(cancelled.id, 'yes'), /not accepting answers/);
});
