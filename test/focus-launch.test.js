import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-focus-launch-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const engine = await load('server/engine.js');
const platform = await load('server/platform.js');

after(() => {
  platform.setProbeOverride(null);
  try {
    store.flush();
  } finally {
    process.chdir(root);
    // Windows releases the temp folder's handles a moment after the last write.
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // A handle this process still holds can deny the folder for the rest of
      // its life; a detached helper removes it once the process has exited.
      const code = `setTimeout(() => { try { require('node:fs').rmSync(${JSON.stringify(tempRoot)}, { recursive: true, force: true, maxRetries: 60, retryDelay: 100 }); } catch {} }, 1000);`;
      const helper = spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore', windowsHide: true });
      helper.unref();
    }
  }
});

test('createRun takes a saved plan without a launch as it was saved', async () => {
  const d = store.db();
  d.settings.dryRun = true;
  d.settings.autoNotes = false;
  d.settings.autoRecoverFailures = false;
  d.settings.continuityAutoContinue = false;
  d.activity = [];
  const workflow = {
    id: 'wf_focus_launch_probe',
    name: 'Focus launch probe',
    description: 'Ask Chrome a question.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      {
        id: 'stp_focus_chrome',
        type: 'focusWindow',
        name: 'Focus Chrome',
        params: { title: 'Sightline - screen agent console - Google Chrome' },
        timeoutMs: 10000,
      },
      { id: 'stp_ask', type: 'type', name: 'Ask Chrome', params: { text: 'hello', foreground: 'Chrome' }, timeoutMs: 10000 },
    ],
  };
  const before = JSON.parse(JSON.stringify(workflow.steps));
  d.workflows = [workflow];
  d.runs = [];
  d.recoveryPacks = [];

  const run = engine.createRun(workflow, { dryRun: true });

  // The planner writes the launch when it probes the desk; creating a run does
  // not rewrite the plan behind the operator, so a simulated run starts from
  // the saved steps exactly as they were saved.
  assert.deepEqual(workflow.steps, before, 'createRun must not repair the saved plan');
  assert.deepEqual(run.steps.map((step) => step.type), ['focusWindow', 'type']);
  assert.equal(
    d.activity.some((entry) => /launch prerequisite/i.test(entry.message || '')),
    false,
    'creating a run logs no repair'
  );

  for (let attempt = 0; attempt < 200 && ['queued', 'running'].includes(run.status); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  store.flush();
});

const planner = await load('server/planner.js');

async function settleRun(run, attempts = 200) {
  for (let attempt = 0; attempt < attempts && ['queued', 'running'].includes(run.status); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function probeWorkflow(id, name, steps) {
  return {
    id,
    name,
    description: 'Launch repair probe.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: steps.map((step, index) => ({ id: `stp_${id}_${index}`, timeoutMs: 10000, ...step })),
  };
}

function freshProbeDb() {
  const d = store.db();
  d.settings.dryRun = true;
  d.settings.autoNotes = false;
  d.settings.visualChecks = false;
  d.settings.autoRecoverFailures = false;
  d.settings.continuityAutoContinue = false;
  d.activity = [];
  d.runs = [];
  return d;
}

test('a workflow that does not start with focusWindow is left unchanged', async () => {
  const d = freshProbeDb();
  const workflow = probeWorkflow('wf_launch_first_probe', 'Launch first probe', [
    { type: 'launchApp', name: 'Open Notepad', params: { target: 'notepad.exe' } },
    { type: 'wait', name: 'Wait for Notepad', params: { ms: 200 } },
    { type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' } },
  ]);
  const before = JSON.parse(JSON.stringify(workflow.steps));
  d.workflows = [workflow];

  assert.deepEqual(workflow.steps, before, 'the plan is not edited');

  const run = engine.createRun(workflow, { dryRun: true });
  assert.deepEqual(workflow.steps, before, 'createRun must not rewrite a plan that already launches first');
  assert.deepEqual(run.steps.map((step) => step.id), before.map((step) => step.id));
  assert.equal(workflow.steps[2].params.process, undefined, 'the focus step must not gain a process fallback');
  assert.equal(
    d.activity.some((entry) => /launch prerequisite/i.test(entry.message || '')),
    false,
    'no repair activity should be logged for an untouched plan'
  );

  await settleRun(run);
  store.flush();
});

test('an already repaired plan does not get a second launch step', async () => {
  const d = freshProbeDb();
  const workflow = probeWorkflow('wf_repaired_probe', 'Repaired probe', [
    { type: 'launchApp', name: 'Open Chrome', params: { target: 'chrome.exe' } },
    { type: 'wait', name: 'Wait for Chrome', params: { ms: 2000 } },
    {
      type: 'focusWindow',
      name: 'Focus Chrome',
      params: { title: 'Sightline - screen agent console - Google Chrome', process: 'chrome' },
    },
    { type: 'type', name: 'Ask Chrome', params: { text: 'hello', foreground: 'Chrome' } },
  ]);
  const before = JSON.parse(JSON.stringify(workflow.steps));
  d.workflows = [workflow];

  const run = engine.createRun(workflow, { dryRun: true });
  assert.deepEqual(workflow.steps, before, 'the repaired plan must not be rewritten');
  assert.equal(workflow.steps.filter((step) => step.type === 'launchApp').length, 1, 'one launch in the workflow');
  assert.equal(run.steps.filter((step) => step.type === 'launchApp').length, 1, 'one launch in the queued run');
  assert.deepEqual(run.steps.map((step) => step.type).slice(0, 3), ['launchApp', 'wait', 'focusWindow']);

  await settleRun(run);
  store.flush();
});

test('createRun leaves a saved plan whose first app step is not the first step', async () => {
  const d = freshProbeDb();
  const workflow = probeWorkflow('wf_late_focus_probe', 'Late focus probe', [
    { type: 'note', name: 'Record intent', params: { text: 'open notepad' } },
    { type: 'wait', name: 'Settle', params: { ms: 300 } },
    { type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' } },
  ]);
  d.workflows = [workflow];

  const before = JSON.parse(JSON.stringify(workflow.steps));
  const run = engine.createRun(workflow, { dryRun: true });

  assert.deepEqual(workflow.steps, before, 'createRun must not repair the saved plan');
  assert.deepEqual(run.steps.map((step) => step.type), ['note', 'wait', 'focusWindow'], 'a simulated run starts from the saved plan');

  await settleRun(run);
  store.flush();
});

test('a generic focus step is aimed at the window this run opened', () => {
  const run = { log: [], lastWindow: { process: 'Notepad', title: 'Untitled - Notepad' } };
  const step = { id: 'stp_focus', type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' } };

  engine.deriveFocusTarget(step, run);

  assert.equal(step.params.title, 'Untitled - Notepad', 'the window this run opened wins over a loose app name');
  assert.ok(run.log.some((entry) => /the window this run opened/i.test(entry.message || '')));
});

test('a focus step naming a different window keeps its own target', () => {
  const run = { log: [], lastWindow: { process: 'Notepad', title: 'Untitled - Notepad' } };
  const step = { id: 'stp_save', type: 'focusWindow', name: 'Focus Save As', params: { title: 'Save As' } };

  engine.deriveFocusTarget(step, run);

  assert.equal(step.params.title, 'Save As');
});

test('a focus step is left alone before this run opened a window', () => {
  const step = { id: 'stp_focus', type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' } };

  engine.deriveFocusTarget(step, { log: [] });

  assert.equal(step.params.title, 'Notepad');
});

test('a launch report carries the exact window handle into focus and typing', () => {
  const run = { log: [] };
  engine.rememberWindow(run, {
    id: 's1',
    type: 'launchApp',
    status: 'passed',
    output: 'front Notepad :: Untitled - Notepad [hwnd=9192]',
  });
  assert.equal(run.lastWindow.hwnd, 9192);
  assert.equal(run.lastWindow.title, 'Untitled - Notepad');

  const focus = { id: 's2', type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' } };
  engine.deriveFocusTarget(focus, run);
  assert.equal(focus.params.title, 'Untitled - Notepad');
  assert.equal(focus.params.handle, 9192, 'focus aims at the handle, never at a title guess');

  const typed = { id: 's3', type: 'type', name: 'Type', params: { text: 'hi' } };
  engine.deriveTypingGuard(typed, run);
  assert.equal(typed.params.foreground, 'Untitled - Notepad');
  assert.equal(typed.params.foregroundHandle, 9192);
});

test('a focus report parses its handle and drops the method bracket', () => {
  const parsed = engine.parseWindowOutput('focused Notepad :: report.txt - Notepad [hwnd=1234] [AttachThreadInput]');
  assert.deepEqual(parsed, { process: 'Notepad', title: 'report.txt - Notepad', hwnd: 1234 });
});

test('planSteps applies the launch prerequisite to the plan it returns', async () => {
  const result = await planner.planSteps('ask chrome a question', null, {
    planBuilder: async () => ({
      ok: true,
      source: 'probe',
      steps: [
        { type: 'focusWindow', name: 'Focus Chrome', params: { title: 'Google Chrome' }, timeoutMs: 10000 },
        { type: 'type', name: 'Ask', params: { text: 'hello' }, timeoutMs: 10000 },
      ],
    }),
    isAppRunning: () => false,
  });

  assert.equal(result.source, 'probe');
  assert.deepEqual(result.steps.map((step) => step.type), ['launchApp', 'wait', 'focusWindow', 'type']);
  assert.equal(result.steps[0].params.target, 'chrome.exe');
});

test('planning adds a launch and settle when the target app is not running', async () => {
  const plan = [
    {
      type: 'focusWindow',
      name: 'Focus Chrome',
      params: { title: 'Sightline - screen agent console - Google Chrome' },
      timeoutMs: 10000,
    },
    { type: 'type', name: 'Ask Chrome', params: { text: 'hello', foreground: 'Chrome' }, timeoutMs: 10000 },
  ];

  const prepared = await planner.ensurePlanLaunch(plan, { isAppRunning: () => false });

  assert.deepEqual(prepared.map((step) => step.type), ['launchApp', 'wait', 'focusWindow', 'type']);
  assert.equal(prepared[0].params.target, 'chrome.exe');
  assert.equal(prepared[1].params.ms, 2000);
  assert.equal(prepared[2].params.process, 'chrome');
  assert.deepEqual(plan.map((step) => step.type), ['focusWindow', 'type'], 'the input plan must not be mutated');
});

test('planning leaves the plan alone when the target app is already running', async () => {
  let probes = 0;
  const plan = [
    { type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' }, timeoutMs: 10000 },
    { type: 'type', name: 'Type note', params: { text: 'hello' }, timeoutMs: 10000 },
  ];

  const prepared = await planner.ensurePlanLaunch(plan, {
    isAppRunning: () => {
      probes += 1;
      return true;
    },
  });

  assert.equal(probes, 1, 'the running state is checked once');
  assert.deepEqual(prepared, plan);
});

test('planning does not add a second launch to a plan that already opens the app', async () => {
  const plan = [
    { type: 'launchApp', name: 'Open Chrome', params: { target: 'chrome.exe' }, timeoutMs: 30000 },
    { type: 'wait', name: 'Wait for Chrome', params: { ms: 2000 }, timeoutMs: 5000 },
    { type: 'focusWindow', name: 'Focus Chrome', params: { title: 'Google Chrome' }, timeoutMs: 10000 },
  ];

  const prepared = await planner.ensurePlanLaunch(plan, { isAppRunning: () => false });

  assert.equal(prepared.filter((step) => step.type === 'launchApp').length, 1);
  assert.deepEqual(prepared.map((step) => step.type), ['launchApp', 'wait', 'focusWindow']);
});

test('planning inserts the launch before the first app step, not only at the top', async () => {
  const plan = [
    { type: 'note', name: 'Record intent', params: { text: 'open notepad' }, timeoutMs: 5000 },
    { type: 'wait', name: 'Settle', params: { ms: 300 }, timeoutMs: 5000 },
    { type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' }, timeoutMs: 10000 },
  ];

  const prepared = await planner.ensurePlanLaunch(plan, { isAppRunning: () => false });

  assert.deepEqual(prepared.map((step) => step.type), ['note', 'wait', 'launchApp', 'wait', 'focusWindow']);
  assert.equal(prepared[2].params.target, 'notepad.exe');
});

test('a planning result carries the launch prerequisite to the saved plan', async () => {
  const result = {
    ok: true,
    source: 'heuristic',
    steps: [{ type: 'focusWindow', name: 'Focus Edge', params: { title: 'Microsoft Edge' }, timeoutMs: 10000 }],
  };

  const prepared = await planner.preparePlanForLaunch(result, { isAppRunning: () => false });
  assert.equal(prepared.source, 'heuristic');
  assert.deepEqual(prepared.steps.map((step) => step.type), ['launchApp', 'wait', 'focusWindow']);
  assert.equal(prepared.steps[0].params.target, 'msedge.exe');

  const unchanged = await planner.preparePlanForLaunch(result, { isAppRunning: () => true });
  assert.equal(unchanged, result, 'a running app must return the plan untouched');
});
test('a run start adds the launch when the app is gone, in the run’s own steps', async () => {
  const d = freshProbeDb();
  const workflow = probeWorkflow('wf_run_start_probe', 'Run start probe', [
    { type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' } },
    { type: 'type', name: 'Type the note', params: { text: 'hello', foreground: 'Notepad' } },
  ]);
  d.workflows = [workflow];
  // The plan as it was saved while the app was open: no launch, because planning
  // probed the desk and found Notepad running.
  const saved = JSON.parse(JSON.stringify(workflow.steps));
  const steps = workflow.steps.map((step) => ({ ...step, status: 'pending', attempts: 0, evidenceIds: [] }));

  // The run start asks its own question instead of launching anything: the launch
  // is inserted into this run's steps, and the saved plan stays as it was saved.
  const gone = { log: [], steps: JSON.parse(JSON.stringify(steps)) };
  const asked = [];
  const added = await engine.ensureRunLaunch(gone, {
    isAppRunning: async (hint) => {
      asked.push(hint.label);
      return false;
    },
  });
  assert.deepEqual(gone.steps.map((step) => step.type), ['launchApp', 'wait', 'focusWindow', 'type']);
  assert.equal(gone.steps[0].params.target, 'notepad.exe', 'the same launch planning would have written');
  assert.equal(gone.steps[2].params.process, 'Notepad', 'and the same process fallback on the focus step');
  assert.equal(gone.steps[0].status, 'pending', 'the inserted launch is an ordinary run step');
  assert.equal(added.index, 0);
  assert.deepEqual(asked, ['Notepad'], 'the run start asked whether Notepad was running');
  assert.match(gone.log.at(-1).message, /“Notepad” was not running when the run started/);
  assert.ok(gone.steps.every((step) => step.status !== 'passed'), 'the run start executed no step');
  assert.deepEqual(workflow.steps, saved, 'the saved workflow stays as it was saved');
  assert.deepEqual(steps.map((step) => step.type), ['focusWindow', 'type'], 'the plan it came from is untouched');

  const running = { log: [], steps: JSON.parse(JSON.stringify(steps)) };
  assert.equal(await engine.ensureRunLaunch(running, { isAppRunning: async () => true }), null);
  assert.deepEqual(running.steps.map((step) => step.type), ['focusWindow', 'type'], 'a running app needs no launch');

  const opened = {
    log: [],
    steps: [
      { id: 'a', type: 'launchApp', name: 'Open Notepad', params: { target: 'notepad.exe' } },
      { id: 'b', type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' } },
    ],
  };
  assert.equal(await engine.ensureRunLaunch(opened, { isAppRunning: async () => false }), null, 'a plan that opens the app itself is left alone');
  assert.deepEqual(opened.steps.map((step) => step.type), ['launchApp', 'focusWindow']);

  // A probe that cannot answer is not permission to skip the launch.
  const unreadable = { log: [], steps: JSON.parse(JSON.stringify(steps)) };
  const forced = await engine.ensureRunLaunch(unreadable, { isAppRunning: async () => { throw new Error('no desktop'); } });
  assert.ok(forced, 'an unreadable desk still gets the launch');
  assert.deepEqual(unreadable.steps.map((step) => step.type), ['launchApp', 'wait', 'focusWindow', 'type']);
});

test('planning and a run start insert the same launch from one rule', async () => {
  const steps = [
    { id: 'stp_note', type: 'note', name: 'Record intent', params: { text: 'open notepad' }, timeoutMs: 10000 },
    { id: 'stp_focus', type: 'focusWindow', name: 'Focus Notepad', params: { title: 'Notepad' }, timeoutMs: 10000 },
  ];
  const before = JSON.parse(JSON.stringify(steps));
  // The envelope differs by design (a plan step is normalized, a run step gets
  // a run id); the launch, its wait and the target are the same rule's output.
  const summary = (list) => list.map((step) => `${step.type}:${step.name}`);

  const planned = await planner.ensurePlanLaunch(steps, { isAppRunning: async () => false });
  const startedRun = { log: [], steps: JSON.parse(JSON.stringify(steps)) };
  const started = await engine.ensureRunLaunch(startedRun, { isAppRunning: async () => false });
  assert.deepEqual(summary(startedRun.steps), summary(planned), 'a plan-time launch and a run-start launch are the same steps in the same place');
  assert.equal(startedRun.steps[1].params.target, planned[1].params.target);
  assert.equal(startedRun.steps[2].params.ms, planned[2].params.ms);
  assert.equal(startedRun.steps[3].params.process, planned[3].params.process);
  assert.equal(started.index, 1, 'both insert the launch before the first app step');
  assert.deepEqual(steps, before, 'neither helper mutates the plan it was handed');

  const running = await planner.ensurePlanLaunch(steps, { isAppRunning: async () => true });
  assert.deepEqual(summary(running), summary(before), 'planning alone can skip the launch, because it looked at the desk');
  const alreadyStarted = await engine.ensureRunLaunch({ log: [], steps: JSON.parse(JSON.stringify(planned)) }, { isAppRunning: async () => false });
  assert.equal(alreadyStarted, null, 'a plan that already launches is not launched twice');
});

test('the run itself asks the launch question before it starts', () => {
  // executeRun drives the real desktop, so the wiring is checked at the source:
  // the check runs for a live run (never a probe, a simulation or a shadow) and
  // it happens before the first step.
  const source = fs.readFileSync(path.join(root, 'server', 'engine.js'), 'utf8');
  const runStart = source.slice(source.indexOf('async function executeRun'));
  assert.match(runStart, /if \(!probe && !run\.dryRun && !run\.shadow\) \{\s*try \{\s*await ensureRunLaunch\(run\);/);
  assert.ok(
    runStart.indexOf('await ensureRunLaunch(run)') < runStart.indexOf('for (let stepIndex = 0;'),
    'the check runs before the step loop'
  );
});
