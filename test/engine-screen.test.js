import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-engine-screen-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const engine = await load('server/engine.js');

after(() => {
  try {
    store.flush();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

function resetDb() {
  const d = store.db();
  d.settings.dryRun = false;
  d.settings.autoNotes = false;
  d.settings.autoRecoverFailures = false;
  d.settings.continuityAutoContinue = false;
  d.settings.visualChecks = true;
  d.settings.presenterSettleMs = 0;
  d.workflows = [];
  d.runs = [];
  d.recoveryPacks = [];
  return d;
}

async function settle(runId) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const run = store.db().runs.find((entry) => entry.id === runId);
    if (run && !['queued', 'running'].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return store.db().runs.find((entry) => entry.id === runId);
}

function probe({ focused, textFound = false, output = 'done' }) {
  return {
    executeStep: async () => ({ output, evidence: [] }),
    captureScreenSignature: async () => ({ at: new Date().toISOString(), cells: [] }),
    readFocusedElement: async () => focused,
    findUiElement: async () => ({ found: textFound }),
    // Tests stub the whole desktop; window inspection is no exception. Without
    // this the engine polls the real OS for five seconds per attempt.
    inspectWindowState: async ({ title } = {}) => ({ state: 'foreground', foreground: { title: title || '' } }),
  };
}

test('run summaries retain why requested live control fell back', () => {
  const run = { id: 'run_fallback', status: 'needs_review', dryRun: true, liveFallback: 'No X11 display.', steps: [], evidence: [] };
  assert.equal(engine.summary(run).liveFallback, 'No X11 display.');
});

test('a failed required clipboard read cannot be repaired around or reach later saves', async () => {
  const d = resetDb();
  let saveAttempts = 0;
  const workflow = {
    id: 'wf_engine_required_clipboard',
    name: 'Required clipboard read',
    description: 'Save only a verified fresh clipboard value.',
    status: 'ready',
    failurePolicy: { onFailure: 'continue', maxRetries: 0 },
    steps: [
      {
        id: 'stp_required_read',
        type: 'clipboard',
        name: 'Read verified clipboard value',
        params: { action: 'read', outputVar: 'freshValue', minChars: 20, expectText: 'Fresh reply:', foreground: 'Kiro', stopRunOnFailure: true },
      },
      {
        id: 'stp_save_value',
        type: 'writeTextFile',
        name: 'Save verified clipboard value',
        params: { path: 'diamond.txt', textVar: 'freshValue', location: 'desktop' },
      },
    ],
  };
  d.workflows = [workflow];
  const run = engine.createRun(workflow, {
    dryRun: false,
    repair: true,
    aiReplan: false,
    probe: {
      executeStep: async (step) => {
        if (step.type === 'clipboard') throw new Error('Clipboard did not contain a fresh reply.');
        if (step.type === 'writeTextFile') saveAttempts += 1;
        return { output: 'done', evidence: [] };
      },
      captureScreenSignature: async () => ({ at: new Date().toISOString(), cells: [] }),
      readFocusedElement: async () => ({ found: false }),
      findUiElement: async () => ({ found: false }),
      inspectWindowState: async ({ title } = {}) => ({ state: 'foreground', foreground: { title: title || '' } }),
    },
  });
  const finished = await settle(run.id);
  assert.notEqual(finished.status, 'passed');
  assert.equal(finished.steps[0].status, 'failed');
  assert.equal(finished.steps[0].repairStartedAt, undefined, 'automatic repair cannot replace a required read');
  assert.equal(finished.steps[1].status, 'skipped');
  assert.equal(saveAttempts, 0);
});

test('an unguarded type step with no window named is skipped, never typed anywhere', async () => {
  const d = resetDb();
  const workflow = {
    id: 'wf_engine_screen_no_window',
    name: 'Engine screen no window',
    description: 'Type the same text.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [{ id: 'stp_anywhere', type: 'type', name: 'Type the same text', params: { text: 'same text' }, timeoutMs: 8000 }],
  };
  d.workflows = [workflow];

  const run = engine.createRun(workflow, {
    dryRun: false,
    probe: probe({ focused: { found: true, name: 'Text editor', value: 'same text', window: 'probe.txt - Notepad' }, textFound: true, output: 'typed' }),
  });
  const finished = await settle(run.id);
  const step = finished.steps[0];
  assert.equal(step.status, 'skipped');
  assert.match(step.output, /no window was named or opened/);
  assert.equal(finished.status, 'passed', 'a skipped step is not a failure, it is work the run refused to guess at');
});

test('a type step with a named window proves its destination instead of guessing from the screen', async () => {
  const d = resetDb();
  const workflow = {
    id: 'wf_engine_screen_type',
    name: 'Engine screen type',
    description: 'Type the same text in Notepad.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      { id: 'stp_same_text', type: 'type', name: 'Type the same text', params: { text: 'same text', foreground: 'probe.txt - Notepad' }, timeoutMs: 8000 },
    ],
  };
  d.workflows = [workflow];

  const run = engine.createRun(workflow, {
    dryRun: false,
    probe: probe({ focused: { found: true, name: 'Text editor', value: 'same text', window: 'probe.txt - Notepad' }, textFound: true, output: 'typed' }),
  });
  const finished = await settle(run.id);
  const step = finished.steps[0];
  // Identical text produces no screen change, but because the step names the
  // window it types into, the app the goal names is proven as well.
  assert.equal(finished.status, 'passed');
  assert.equal(step.status, 'passed');
  assert.equal(step.verification?.kind, 'window', 'the named window is the proof; a screen diff is no longer the only evidence');
  assert.ok(step.timings, 'completed steps expose stage timings');
  assert.ok(step.timings.totalMs >= step.timings.actionMs + step.timings.verificationMs);
  assert.ok(step.timings.prepareMs >= 0);
  assert.equal(finished.effectFailures || 0, 0);
});

test('a stale foreground observation cannot authorize typing into another app', async () => {
  const d = resetDb();
  d.settings.visualChecks = false;
  const workflow = {
    id: 'wf_engine_screen_focus_race',
    name: 'Kiro focus race',
    description: 'Ask Kiro a question.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      { id: 'stp_kiro_prompt', type: 'type', name: 'Type the question', params: { text: 'What is a diamond?', foreground: 'Kiro' }, timeoutMs: 8000 },
    ],
  };
  d.workflows = [workflow];
  const attempted = [];
  const run = engine.createRun(workflow, {
    dryRun: false,
    repair: false,
    aiReplan: false,
    probe: {
      executeStep: async (step) => {
        attempted.push(step.type);
        return { output: 'stubbed', evidence: [] };
      },
      readForegroundWindow: async () => ({ title: '127.0.0.1 - Google Chrome', process: 'chrome', hwnd: 44 }),
      captureScreenSignature: async () => ({ at: new Date().toISOString(), cells: [] }),
      readFocusedElement: async () => ({ found: false }),
      findUiElement: async () => ({ found: false }),
    },
  });
  const finished = await settle(run.id);
  assert.equal(attempted.includes('type'), false, 'the input action never ran in Chrome');
  assert.equal(finished.steps[0].status, 'failed', 'a failed foreground check enters the failure path');
  assert.match(finished.steps[0].error || '', /expected “Kiro”.*Google Chrome.*input was not sent/i);
  assert.notEqual(finished.status, 'passed');
});

test('the action-time foreground gate can recover focus and then continue', async () => {
  const d = resetDb();
  d.settings.visualChecks = false;
  const workflow = {
    id: 'wf_engine_screen_focus_recover',
    name: 'Kiro focus recovery',
    description: 'Ask Kiro a question.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      { id: 'stp_kiro_prompt_recover', type: 'type', name: 'Type the question', params: { text: 'What is a diamond?', foreground: 'Kiro' }, timeoutMs: 8000 },
    ],
  };
  d.workflows = [workflow];
  let foreground = { title: '127.0.0.1 - Google Chrome', process: 'chrome', hwnd: 44 };
  const attempted = [];
  const run = engine.createRun(workflow, {
    dryRun: false,
    repair: false,
    aiReplan: false,
    probe: {
      executeStep: async (step) => {
        attempted.push(step.type);
        if (step.type === 'focusWindow') foreground = { title: 'Getting started - Kiro', process: 'Kiro', hwnd: 55 };
        return { output: step.type === 'type' ? 'typed' : 'focused Kiro', evidence: [] };
      },
      readForegroundWindow: async () => foreground,
      captureScreenSignature: async () => ({ at: new Date().toISOString(), cells: [] }),
      readFocusedElement: async () => ({ found: false }),
      findUiElement: async () => ({ found: false }),
    },
  });
  const finished = await settle(run.id);
  assert.equal(finished.status, 'passed');
  assert.equal(finished.steps[0].status, 'passed');
  assert.ok(attempted.includes('focusWindow'), 'the runner restores the named app');
  assert.ok(attempted.includes('type'), 'the runner continues after confirming focus');
  assert.match(finished.steps[0].perception.foregroundAtAction, /Kiro/);
});

test('a display-name launch target confirms the process it really focused', async () => {
  const d = resetDb();
  const workflow = {
    id: 'wf_engine_launch_display_name',
    name: 'Engine launch display name',
    description: 'Open Google Chrome.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [{ id: 'stp_open_display', type: 'launchApp', name: 'Open Google Chrome', params: { target: 'Google Chrome' }, timeoutMs: 8000 }],
  };
  d.workflows = [workflow];

  const run = engine.createRun(workflow, {
    dryRun: false,
    probe: {
      executeStep: async () => ({
        output: 'focused existing chrome :: Sightline - screen agent console - Google Chrome',
        evidence: [],
      }),
      captureScreenSignature: async () => ({ at: new Date().toISOString(), cells: [] }),
      readFocusedElement: async () => ({ found: true, name: 'chrome', value: '', window: 'Sightline - Google Chrome' }),
      findUiElement: async () => ({ found: false }),
      inspectWindowState: async ({ process: proc = '' } = {}) => ({
        state: proc === 'chrome' ? 'foreground' : 'background',
        foreground: { title: 'Sightline - screen agent console - Google Chrome' },
      }),
    },
  });
  const finished = await settle(run.id);
  const step = finished.steps[0];
  assert.equal(finished.status, 'passed');
  assert.equal(step.status, 'passed');
  assert.ok(!step.error);
  assert.match(step.verification?.detail || '', /chrome foreground/);
});

test('a no-op click that changed nothing and has no confirmation still fails', async () => {
  const d = resetDb();
  const workflow = {
    id: 'wf_engine_screen_click',
    name: 'Engine screen click',
    description: 'Click a blank area.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [{ id: 'stp_blank_click', type: 'click', name: 'Click a blank area', params: { x: 300, y: 620 }, timeoutMs: 8000 }],
  };
  d.workflows = [workflow];

  const run = engine.createRun(workflow, {
    dryRun: false,
    probe: probe({ focused: { found: true, name: 'Text editor', value: '', window: 'probe.txt - Notepad' }, textFound: false, output: 'clicked' }),
  });
  const finished = await settle(run.id);
  const step = finished.steps[0];
  assert.equal(finished.status, 'failed');
  assert.equal(step.status, 'failed');
  assert.match(step.error || '', /nothing on screen changed and no check confirmed it/);
  assert.equal(finished.effectFailures, 1);
});

test('Enter waits briefly for an asynchronous screen response before calling it a no-op', async () => {
  const d = resetDb();
  const workflow = {
    id: 'wf_engine_screen_enter_settle',
    name: 'Engine screen submit',
    description: 'Submit a prompt and observe its response.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [{ id: 'stp_submit', type: 'key', name: 'Send the prompt', params: { keys: '{ENTER}', foreground: 'probe app' }, timeoutMs: 8000 }],
  };
  d.workflows = [workflow];
  let reads = 0;
  const run = engine.createRun(workflow, {
    dryRun: false,
    probe: {
      ...probe({ focused: { found: true, name: 'Prompt', window: 'probe app' }, output: 'keys sent' }),
      captureScreenSignature: async () => {
        reads += 1;
        const screen = frame();
        screen.cells = Array.from({ length: 32 * 18 }, () => (reads >= 4 ? '909090' : '808080'));
        return screen;
      },
    },
  });
  const finished = await settle(run.id);
  const step = finished.steps[0];
  assert.equal(finished.status, 'passed');
  assert.equal(step.status, 'passed');
  assert.ok(reads >= 4, 'the engine sampled again while the UI had time to paint');
  assert.equal(step.verification?.kind, 'window');
});

const SCREEN_BOUNDS = { x: 0, y: 0, width: 1920, height: 1080 };

/** A 32×18 frame of the desktop, optionally with one cell a few levels lighter. */
function frame(tickedCell = -1) {
  const cells = Array.from({ length: 32 * 18 }, () => '808080');
  if (tickedCell >= 0) cells[tickedCell] = '878080';
  return { at: new Date().toISOString(), width: 32, height: 18, screen: SCREEN_BOUNDS, cells };
}

async function clickRun({ id, clickPoint }) {
  const d = resetDb();
  const workflow = {
    id: `wf_engine_screen_${id}`,
    name: 'Engine screen region',
    description: 'Tick a checkbox.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [{ id: 'stp_tick', type: 'click', name: 'Tick Remember me', params: { x: clickPoint.x, y: clickPoint.y }, timeoutMs: 8000 }],
  };
  d.workflows = [workflow];
  let reads = 0;
  const run = engine.createRun(workflow, {
    dryRun: false,
    probe: {
      ...probe({ focused: { found: false }, output: 'clicked' }),
      executeStep: async () => ({ output: 'clicked', evidence: [], clickPoint: { ...clickPoint, method: 'OCR', name: 'Remember me', window: 'Sign in' } }),
      // The baseline is the unticked box; every frame after the click is ticked.
      captureScreenSignature: async () => (++reads === 1 ? frame() : frame(8 * 32 + 16)),
    },
  });
  return { finished: await settle(run.id), d };
}

test('typing text that is already present passes without a named window guard', async () => {
  const d = resetDb();
  const workflow = {
    id: 'wf_engine_screen_unguarded_type',
    name: 'Engine screen unguarded type',
    description: 'Type the same text wherever it lands.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    // `foreground: true` is the workflow's "the window this run opened" form: it
    // authorises the typing but names no title to search.
    steps: [
      { id: 'stp_same_anywhere', type: 'type', name: 'Type the same text', params: { text: 'same text', foreground: true }, timeoutMs: 8000 },
    ],
  };
  d.workflows = [workflow];

  const run = engine.createRun(workflow, {
    dryRun: false,
    probe: {
      ...probe({ focused: { found: false }, output: 'typed' }),
      // The perceived window is the only scope this step can be searched in.
      readForegroundWindow: async () => ({ title: 'probe.txt - Notepad' }),
      readWindowText: async ({ title } = {}) => ({ text: title === 'probe.txt - Notepad' ? 'first line' + String.fromCharCode(10) + 'same text' : '' }),
      findUiElement: async () => ({ found: false }),
    },
  });
  const finished = await settle(run.id);
  const step = finished.steps[0];
  assert.equal(step.status, 'passed');
  assert.equal(finished.status, 'passed');
  assert.equal(step.verification?.corroborated, 'the text is already present in the window');
});

test('a click that ticks a small control counts as a change where it landed', async () => {
  // Cell (col 16, row 8) is about x 960–1020, y 480–540 on a 1920×1080 desktop.
  const { finished } = await clickRun({ id: 'checkbox_hit', clickPoint: { x: 1000, y: 500 } });
  const step = finished.steps[0];
  assert.equal(finished.status, 'passed');
  assert.equal(step.status, 'passed');
  // The screen as a whole still reads 0%: the proof is the box, and it says so.
  assert.equal(step.verification?.changedPct, 0);
  assert.match(step.verification?.corroborated || '', /the area the action touched changed/);
  assert.ok(step.verification?.region?.peakDelta > 0);
});

test('a click far from the only change on screen is still a miss', async () => {
  const { finished } = await clickRun({ id: 'checkbox_miss', clickPoint: { x: 120, y: 120 } });
  const step = finished.steps[0];
  assert.equal(finished.status, 'failed');
  assert.match(step.error || '', /nothing on screen changed and no check confirmed it/);
  assert.equal(finished.effectFailures, 1);
});

/** Two pending clicks whose controls can be found by the injected label reader. */
function reorderWorkflow(id) {
  return {
    id: `wf_engine_reorder_${id}`,
    name: 'Engine reorder',
    description: 'Continue, then open notifications.',
    status: 'ready',
    failurePolicy: { onFailure: 'stop', maxRetries: 0 },
    steps: [
      { id: 'stp_continue', type: 'clickElement', name: 'Continue', params: { name: 'Continue' }, timeoutMs: 8000 },
      { id: 'stp_notifications', type: 'clickElement', name: 'Notifications', params: { name: 'Notifications' }, timeoutMs: 8000 },
    ],
  };
}

test('the engine moves a visible later click into the slot before it runs', async () => {
  const d = resetDb();
  d.settings.visualChecks = false;
  const workflow = reorderWorkflow('seam');
  d.workflows = [workflow];
  const executed = [];
  const readArgs = [];
  const run = engine.createRun(workflow, {
    dryRun: false,
    probe: {
      ...probe({ focused: { found: true, name: 'Notifications', value: '', window: 'Sightline' }, output: 'clicked' }),
      // The seam: a probe-supplied label reader keeps the check off the desktop.
      readMonitorLabels: async (args) => {
        readArgs.push(args);
        return ['Notifications'];
      },
      executeStep: async (step) => {
        executed.push(step.id);
        return { output: 'clicked', evidence: [] };
      },
    },
  });
  const finished = await settle(run.id);

  assert.deepEqual(executed, ['stp_notifications', 'stp_continue'], 'the visible control ran before the missing one');
  assert.equal(readArgs.length, 1, 'the injected reader supplied the labels');
  assert.equal(readArgs[0]?.run?.id, run.id, 'the reader saw the run being checked');
  assert.equal(finished.monitor?.reads, 1);
  assert.equal(finished.monitor?.reorders, 1);
  assert.equal(finished.reorders?.[0]?.movedName, 'Notifications');
  assert.equal(finished.reorders?.[0]?.aheadOfName, 'Continue');
  assert.match(finished.monitor?.lastNote || '', /moved “Notifications” ahead of “Continue”/);
});

test('a probe without a label reader still skips the screen check', async () => {
  const d = resetDb();
  d.settings.visualChecks = false;
  const workflow = reorderWorkflow('no_reader');
  d.workflows = [workflow];
  const executed = [];
  const run = engine.createRun(workflow, {
    dryRun: false,
    probe: {
      ...probe({ focused: { found: true, name: 'Notifications', value: '', window: 'Sightline' }, output: 'clicked' }),
      executeStep: async (step) => {
        executed.push(step.id);
        return { output: 'clicked', evidence: [] };
      },
    },
  });
  const finished = await settle(run.id);

  assert.deepEqual(executed, ['stp_continue', 'stp_notifications'], 'the plan keeps its order');
  assert.equal(finished.monitor, undefined, 'no screen read was taken');
  assert.equal((finished.reorders || []).length, 0);
});
