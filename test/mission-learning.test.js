/**
 * The two mission behaviours that until now only existed as code: a fix learned
 * on one mission being applied to a later one, and the verifier cross-referencing
 * a screenshot. Both are driven through the real functions; only the model call
 * and the model list are stubs, so what is asserted is what the console does with
 * an answer rather than whether an endpoint is up.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-mission-learning-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const missions = await load('server/missions.js');

after(() => {
  try {
    store.flush();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

function reset() {
  const d = store.db();
  d.missions = [];
  d.patterns = [];
  d.runs = [];
  d.settings.dryRun = true;
  d.settings.visionEnabled = true;
  // These tests exercise the configured endpoint's advertised capabilities.
  // The new install default uses Fast Chat's explicit local vision route,
  // which correctly bypasses the text endpoint's model list.
  d.settings.visionModelSource = 'configured';
  d.settings.model = 'qwen2.5vl';
  d.settings.autoNotes = false;
  d.settings.agentReplans = false;
  d.settings.visualChecks = false;
  d.settings.presenterSettleMs = 0;
  d.settings.presenceEnabled = false;
  d.workflows = [];
  store.persist();
  return d;
}

const WORKFLOW = (id) => ({
  id,
  name: `Ghost ${id}`,
  description: 'Click Save in GhostApp',
  status: 'ready',
  steps: [{ id: 'stp_click', type: 'click', name: 'Click Save', params: { x: 400, y: 300 }, timeoutMs: 5000 }],
});

/** A stored failed run: the replan reads it for the failure signature. */
function failedRun(id, workflowId) {
  return {
    id,
    workflowId,
    workflowName: `Ghost ${workflowId}`,
    dryRun: true,
    status: 'failed',
    createdAt: new Date().toISOString(),
    steps: [
      {
        id: 'stp_click',
        type: 'click',
        name: 'Click Save',
        params: { x: 400, y: 300 },
        status: 'failed',
        error: 'no window matching GhostApp',
      },
    ],
    evidence: [],
    log: [],
    ledger: [],
    variables: {},
  };
}

const FIX = [{ type: 'focusWindow', name: 'Focus GhostApp first', params: { title: 'GhostApp' } }];
const FIX_JSON = JSON.stringify({ summary: 'Focus the window before clicking', steps: FIX });
const NO_FIX_JSON = JSON.stringify({ summary: 'Nothing to add', steps: [] });

const reply = (content) => async () => ({ ok: true, content, ms: 1, model: 'stub' });

test('a fix learned on one mission is applied to a later mission without asking the model', async () => {
  const d = reset();
  d.workflows = [WORKFLOW('wf_first'), WORKFLOW('wf_later')];
  const runA = failedRun('run_first', 'wf_first');
  d.runs = [runA];

  const missionA = missions.createMission({ workflowId: 'wf_first', goal: 'Click Save in GhostApp' });
  missions.findMission(missionA.id).lastRunId = runA.id;
  let asked = 0;
  const first = await missions.replanMission(missions.findMission(missionA.id), 'the click found no window', runA, {
    chat: async () => {
      asked += 1;
      return { ok: true, content: FIX_JSON, ms: 1, model: 'stub' };
    },
  });
  assert.equal(first.applied, true, 'the model repair was applied');
  assert.equal(first.source, 'ai');
  assert.equal(asked, 1);
  const firstWorkflow = d.workflows.find((entry) => entry.id === 'wf_first');
  assert.equal(firstWorkflow.steps[0].type, 'focusWindow', 'the fix landed before the failing step');

  // The mission that learned the fix passes, which is what records the pattern.
  missions.rememberPattern(missions.findMission(missionA.id));
  const signature = missions.errorSignature(runA);
  const pattern = missions.findPattern(signature);
  assert.ok(pattern, 'the fix was remembered under the failure signature');
  assert.equal(pattern.wins, 1);
  assert.equal(pattern.fixSteps.length, 1);

  // A later mission, on its own workflow, hits the same failure.
  const runB = failedRun('run_later', 'wf_later');
  d.runs.push(runB);
  const missionB = missions.createMission({ workflowId: 'wf_later', goal: 'Click Save in GhostApp' });
  missions.findMission(missionB.id).lastRunId = runB.id;
  let laterAsked = 0;
  const later = await missions.replanMission(missions.findMission(missionB.id), 'the click found no window', runB, {
    chat: async () => {
      laterAsked += 1;
      return { ok: true, content: FIX_JSON, ms: 1, model: 'stub' };
    },
  });
  assert.equal(later.applied, true, 'the learned fix was applied');
  assert.equal(later.source, 'pattern', 'the pattern answered, not the model');
  assert.equal(laterAsked, 0, 'no model call was spent on a repair already learned');
  const laterMission = missions.findMission(missionB.id);
  assert.equal(laterMission.learnedPattern?.wins, 1, 'the mission records which pattern it used');
  assert.equal(missions.findPattern(signature).uses, 1, 'the pattern counts its reuse');
  const laterWorkflow = d.workflows.find((entry) => entry.id === 'wf_later');
  assert.equal(laterWorkflow.steps[0].type, 'focusWindow', 'the learned fix is placed before the step that failed, not appended');
  assert.equal(laterWorkflow.steps[1].type, 'click');
  assert.equal(laterWorkflow.steps.length, 2, 'the fix is inserted once');
});

test('a learned fix already in the workflow is not inserted a second time', async () => {
  const d = reset();
  d.workflows = [WORKFLOW('wf_again')];
  const run = failedRun('run_again', 'wf_again');
  d.runs = [run];
  const signature = missions.errorSignature(run);
  d.patterns = [
    { id: 'pat_one', signature, fixSteps: FIX, wins: 2, uses: 0, createdAt: new Date().toISOString(), lastAt: null },
  ];

  const mission = missions.createMission({ workflowId: 'wf_again', goal: 'Click Save in GhostApp' });
  missions.findMission(mission.id).lastRunId = run.id;
  await missions.replanMission(missions.findMission(mission.id), 'the click found no window', run, { chat: reply(NO_FIX_JSON) });
  const once = d.workflows.find((entry) => entry.id === 'wf_again');
  assert.equal(once.steps.filter((step) => step.type === 'focusWindow').length, 1, 'one focus step');

  // The same failure again must not grow the workflow: the fix is already there.
  const run2 = failedRun('run_again_2', 'wf_again');
  d.runs.push(run2);
  await missions.replanMission(missions.findMission(mission.id), 'the click found no window', run2, { chat: reply(NO_FIX_JSON) });
  const after = d.workflows.find((entry) => entry.id === 'wf_again');
  assert.equal(after.steps.length, once.steps.length, 'the workflow did not grow on the second repair');
});

function visionSetup(workflowId, runId, { simulated = false } = {}) {
  const d = reset();
  d.workflows = [WORKFLOW(workflowId)];
  fs.mkdirSync(path.join(store.DATA, 'captures'), { recursive: true });
  const shot = `captures/${runId}.png`;
  fs.writeFileSync(path.join(store.DATA, shot), Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13]));
  const run = {
    ...failedRun(runId, workflowId),
    status: 'passed',
    steps: [{ id: 'stp_click', type: 'click', name: 'Click Save', status: 'passed', params: {} }],
    evidence: [{ kind: 'screenshot', caption: 'Save clicked', path: shot, ...(simulated ? { simulated: true } : {}) }],
  };
  const mission = missions.createMission({ workflowId, goal: 'Click Save in GhostApp', conditions: { vision: true } });
  missions.findMission(mission.id).lastRunId = run.id;
  return { d, run, mission: missions.findMission(mission.id) };
}

const VERDICT = JSON.stringify({
  verdict: 'on_target',
  confidence: 0.8,
  summary: 'The dialog is gone.',
  findings: ['the frame shows the document'],
  nextActions: [],
});

test('the verifier cross-references a screenshot when the endpoint lists no capabilities', async () => {
  const { mission, run } = visionSetup('wf_vision', 'run_vision');
  // An OpenAI-compatible endpoint lists models without capabilities; that is the
  // only list most local and hosted servers give, and it must not switch the
  // cross-reference off.
  let sent = null;
  const verdict = await missions.verifyMission(mission, run, {
    listModels: async () => ({ ok: true, models: [{ name: 'qwen2.5vl', capabilities: [] }], url: 'stub' }),
    chat: async (messages, options) => {
      sent = { messages, options };
      return { ok: true, content: VERDICT, ms: 1, model: 'stub' };
    },
  });
  assert.equal(verdict.verdict, 'on_target');
  assert.equal(verdict.visionUsed, true, 'the screenshot was cross-referenced');
  assert.equal(sent?.options?.images?.length, 1, 'the image travelled with the verification request');
});

test('a model whose listed capabilities rule vision out gets no image', async () => {
  const { mission, run } = visionSetup('wf_text_only', 'run_text_only');
  let sent = null;
  const verdict = await missions.verifyMission(mission, run, {
    listModels: async () => ({ ok: true, models: [{ name: 'qwen2.5vl', capabilities: ['text'] }], url: 'stub' }),
    chat: async (messages, options) => {
      sent = { messages, options };
      return { ok: true, content: JSON.stringify({ verdict: 'unknown', confidence: 0.4, summary: 'text only' }), ms: 1, model: 'stub' };
    },
  });
  assert.equal(verdict.visionUsed, false);
  assert.equal(sent?.options?.images?.length || 0, 0, 'a text-only claim is respected');
});

test('simulated evidence is never sent as a screenshot', async () => {
  const { mission, run } = visionSetup('wf_sim', 'run_sim', { simulated: true });
  let sent = null;
  const verdict = await missions.verifyMission(mission, run, {
    listModels: async () => ({ ok: true, models: [{ name: 'qwen2.5vl', capabilities: [] }], url: 'stub' }),
    chat: async (messages, options) => {
      sent = { messages, options };
      return { ok: true, content: JSON.stringify({ verdict: 'unknown', confidence: 0.5, summary: 'none' }), ms: 1, model: 'stub' };
    },
  });
  assert.equal(verdict.visionUsed, false);
  assert.equal(sent?.options?.images, undefined);
});
