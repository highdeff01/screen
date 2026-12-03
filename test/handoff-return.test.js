import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-handoff-return-'));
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

const HANDOFF = {
  enabled: true,
  steps: [{ type: 'clickElement', name: 'Return', params: { window: 'Sightline Profile', name: 'Back' } }],
};

function fakeProbe({ title = 'Sightline Profile', labels = [], calls = [] } = {}) {
  return {
    calls,
    async readScreenContext() {
      calls.push('screen');
      return { foreground: { title, process: 'pythonw', handle: 4242 }, windows: [] };
    },
    async findUiElementByOcr(query) {
      calls.push(query.labelsOnly ? 'labels' : 'label');
      return { found: false, labels, title };
    },
  };
}

test('the start label is the distinctive one, not the window title or a nav word', () => {
  assert.equal(
    engine.pickStartLabel({
      labels: ['Sightline Profile', 'Open Settings to edit your profile.', 'Settings'],
      windowTitle: 'Sightline Profile',
    }),
    'Open Settings to edit your profile.'
  );
  assert.equal(
    engine.pickStartLabel({ labels: ['Notifications', 'Profile', 'Settings'], windowTitle: 'Sightline Profile' }),
    'Notifications'
  );
  assert.equal(
    engine.pickStartLabel({ labels: ['Settings', 'Profile'], windowTitle: 'Sightline Profile' }),
    '',
    'a lone nav word is not distinctive enough to assert a screen with'
  );
  assert.equal(engine.pickStartLabel({ labels: ['Sightline Profile'], windowTitle: 'Sightline Profile' }), '');
  assert.equal(engine.pickStartLabel({ labels: ['  ', '::', 'Settings'], windowTitle: 'Settings' }), '');
});

test('a workflow that will hand back records its start window and one label, once', async () => {
  const calls = [];
  const probe = fakeProbe({
    calls,
    labels: ['Sightline Profile', 'Open Settings to edit your profile.', 'Settings'],
  });
  const start = await engine.recordStartScreen({ id: 'run_start' }, { handoff: HANDOFF }, { probe });

  assert.ok(start, 'the start screen is recorded');
  assert.deepEqual(start.window, { title: 'Sightline Profile', process: 'pythonw', handle: 4242 });
  assert.equal(start.label, 'Open Settings to edit your profile.');
  assert.equal(start.labels, 3);
  assert.equal(typeof start.readMs, 'number');
  assert.deepEqual(calls, ['screen', 'labels'], 'one window read and one OCR pass, and nothing else');
});

test('a workflow without a hand-off pays nothing at run start', async () => {
  const calls = [];
  const probe = fakeProbe({ calls });
  assert.equal(await engine.recordStartScreen({ id: 'run_nohandoff' }, { handoff: { enabled: false, steps: [] } }, { probe }), null);
  assert.equal(
    await engine.recordStartScreen({ id: 'run_nosteps' }, { handoff: { enabled: true, steps: [] } }, { probe }),
    null
  );
  assert.deepEqual(calls, [], 'the screen is not read');
});

test('a probe that cannot read the screen records nothing instead of touching the real desktop', async () => {
  assert.equal(await engine.recordStartScreen({ id: 'run_probe' }, { handoff: HANDOFF }, { probe: {} }), null);
});

function startedRun(overrides = {}) {
  return {
    id: 'run_verify',
    status: 'passed',
    startScreen: {
      at: '2026-11-27T00:00:00.000Z',
      window: { title: 'Sightline Profile', process: 'pythonw', handle: 4242 },
      label: 'Open Settings to edit your profile.',
    },
    ...overrides,
  };
}

function reader({ title = 'Sightline Profile', found = true, text = 'Open Settings to edit your profile.' } = {}) {
  return {
    readScreen: async () => ({ foreground: { title }, windows: [] }),
    findLabel: async () => ({ found, text }),
  };
}

test('the return check passes when the start window shows the start label again', async () => {
  const run = startedRun();
  const check = await engine.verifyHandoffReturn(run, reader());

  assert.ok(check);
  assert.equal(check.ok, true);
  assert.deepEqual(check.expected, { window: 'Sightline Profile', label: 'Open Settings to edit your profile.' });
  assert.equal(check.found.window, 'Sightline Profile');
  assert.match(check.note, /Back on the start screen/);
  assert.equal(run.status, 'passed', 'the check never touches the verdict');
});

test('a different foreground window is a clear failure, and still no verdict change', async () => {
  const run = startedRun();
  const check = await engine.verifyHandoffReturn(run, reader({ title: 'Notepad — notes.txt' }));

  assert.equal(check.ok, false);
  assert.equal(check.found.window, 'Notepad — notes.txt');
  assert.match(check.note, /the foreground is “Notepad — notes\.txt”, not the start window “Sightline Profile”/);
  assert.equal(run.status, 'passed');
});

test('a fuzzy neighbour label is not the start label', async () => {
  const run = startedRun();
  const check = await engine.verifyHandoffReturn(
    run,
    reader({ found: true, text: 'Settings' })
  );

  assert.equal(check.ok, false, '“Settings” alone is not the Home hint');
  assert.equal(check.found.label, '');
  assert.match(check.note, /is not visible in “Sightline Profile” any more/);
  assert.equal(run.status, 'passed');
});

test('the label matcher tolerates OCR noise but not a different screen', () => {
  assert.equal(engine.labelStillVisible('Open Settings to edit your profile.', 'Open Settings to edit your profile.'), true);
  assert.equal(engine.labelStillVisible('Open Settings to edit vour profile.', 'Open Settings to edit your profile.'), true);
  assert.equal(engine.labelStillVisible('Settings', 'Open Settings to edit your profile.'), false);
  assert.equal(engine.labelStillVisible('Notifications', 'Open Settings to edit your profile.'), false);
  assert.equal(engine.labelStillVisible('', 'Open Settings to edit your profile.'), false);
});

test('the right window without the start label is a failure too', async () => {
  const run = startedRun();
  const check = await engine.verifyHandoffReturn(run, reader({ found: false }));

  assert.equal(check.ok, false);
  assert.equal(check.found.label, '');
  assert.match(check.note, /“Open Settings to edit your profile\.” is not visible in “Sightline Profile” any more/);
  assert.equal(run.status, 'passed');
});

test('a run with no recorded start screen or label asserts nothing', async () => {
  let read = 0;
  const options = {
    readScreen: async () => {
      read += 1;
      return { foreground: { title: 'Sightline Profile' } };
    },
    findLabel: async () => {
      read += 1;
      return { found: true, text: 'x' };
    },
  };
  assert.equal(await engine.verifyHandoffReturn({ id: 'r', status: 'passed' }, options), null);
  assert.equal(await engine.verifyHandoffReturn(startedRun({ startScreen: { window: { title: 'X' }, label: '' } }), options), null);
  assert.equal(read, 0, 'nothing is read when there is nothing to assert');
});

/** A probe whose foreground window and labels the test can change between runs. */
function reuseProbe({ title = 'Sightline Profile', process: proc = 'pythonw', labels = [], calls = [] } = {}) {
  const state = { title, process: proc, labels };
  return {
    calls,
    state,
    async readForegroundWindow() {
      calls.push('foreground');
      return { title: state.title, process: state.process, handle: 4242 };
    },
    async readScreenContext() {
      calls.push('screen');
      return { foreground: { title: state.title, process: state.process, handle: 4242 }, windows: [] };
    },
    async findUiElementByOcr(query) {
      calls.push(query.labelsOnly ? 'labels' : 'label');
      return { found: false, labels: state.labels, title: state.title };
    },
  };
}

const PROFILE_LABELS = ['Sightline Profile', 'Open Settings to edit your profile.', 'Settings'];

test('a second run in the same workflow window reuses the marker instead of paying the OCR pass', async () => {
  engine.forgetStartScreens();
  try {
    const calls = [];
    const probe = reuseProbe({ calls, labels: PROFILE_LABELS });
    const workflow = { id: 'wf_handoff_reuse', handoff: HANDOFF };
    const first = await engine.recordStartScreen({ id: 'run_a', workflowId: 'wf_handoff_reuse' }, workflow, { probe });
    assert.equal(first.reused, false, 'the first run has nothing recorded to reuse');
    assert.equal(first.label, 'Open Settings to edit your profile.');
    assert.deepEqual(calls, ['foreground', 'labels'], 'a window read and one OCR pass');

    const second = await engine.recordStartScreen({ id: 'run_b', workflowId: 'wf_handoff_reuse' }, workflow, { probe });
    assert.equal(second.reused, true, 'the second run reuses the recorded marker');
    assert.equal(second.label, first.label);
    assert.equal(second.labels, first.labels);
    assert.deepEqual(second.window, first.window, 'it still describes this run’s own window handle');
    assert.deepEqual(calls, ['foreground', 'labels', 'foreground'], 'no second OCR pass and no screen read');
    assert.ok(second.readMs <= first.readMs + 50, 'the reuse path is not slower than the read');
  } finally {
    engine.forgetStartScreens();
  }
});

test('a different window, or a different workflow, reads its own start screen', async () => {
  engine.forgetStartScreens();
  try {
    const calls = [];
    const probe = reuseProbe({ calls, labels: PROFILE_LABELS });
    const workflow = { id: 'wf_handoff_a', handoff: HANDOFF };
    await engine.recordStartScreen({ id: 'run_1', workflowId: 'wf_handoff_a' }, workflow, { probe });

    // Same workflow, another window: the marker described the old screen only.
    probe.state.title = 'Untitled - Notepad';
    probe.state.process = 'notepad';
    probe.state.labels = ['Untitled - Notepad', 'Type here to continue with the draft', 'File'];
    const moved = await engine.recordStartScreen({ id: 'run_2', workflowId: 'wf_handoff_a' }, workflow, { probe });
    assert.equal(moved.reused, false);
    assert.equal(moved.label, 'Type here to continue with the draft');

    // Same window, another workflow: the marker belongs to a workflow, not the app.
    probe.state.title = 'Sightline Profile';
    probe.state.process = 'pythonw';
    probe.state.labels = PROFILE_LABELS;
    const other = await engine.recordStartScreen({ id: 'run_3', workflowId: 'wf_handoff_b' }, { id: 'wf_handoff_b', handoff: HANDOFF }, { probe });
    assert.equal(other.reused, false, 'another workflow reads its own screen');
    assert.equal(calls.filter((call) => call === 'labels').length, 3);
  } finally {
    engine.forgetStartScreens();
  }
});

test('a start label that is gone from the start window drops the remembered marker, so the next run reads again', async () => {
  engine.forgetStartScreens();
  try {
    const calls = [];
    const probe = reuseProbe({ calls, labels: PROFILE_LABELS });
    const workflow = { id: 'wf_handoff_stale', handoff: HANDOFF };
    const start = await engine.recordStartScreen({ id: 'run_s1', workflowId: 'wf_handoff_stale' }, workflow, { probe });
    assert.equal(start.reused, false);
    assert.equal(start.label, 'Open Settings to edit your profile.');
    assert.ok(
      engine.rememberedStartScreen('wf_handoff_stale', start.window),
      'the first run left a marker the next run would reuse'
    );

    // The hand-off comes back to the recorded window, but its label is gone: the
    // marker described a screen that is no longer there.
    const run = { id: 'run_s1', workflowId: 'wf_handoff_stale', status: 'passed', startScreen: start };
    const check = await engine.verifyHandoffReturn(run, reader({ found: false }));

    assert.equal(check.ok, false);
    assert.match(check.note, /is not visible in “Sightline Profile” any more/);
    assert.match(check.note, /the remembered start marker was dropped/);
    assert.equal(
      engine.rememberedStartScreen('wf_handoff_stale', start.window),
      null,
      'the stale marker is forgotten'
    );

    // So the next run reads the screen instead of reusing the label it could not
    // find, and records whatever that screen shows now.
    calls.length = 0;
    probe.state.labels = ['Sightline Profile', 'Your changes are saved.', 'Back'];
    const next = await engine.recordStartScreen({ id: 'run_s2', workflowId: 'wf_handoff_stale' }, workflow, { probe });
    assert.equal(next.reused, false, 'not reused');
    assert.equal(next.label, 'Your changes are saved.', 'the screen is read again and the new marker is its own');
    assert.deepEqual(calls, ['foreground', 'labels'], 'a window read and one OCR pass');
  } finally {
    engine.forgetStartScreens();
  }
});

test('a hand-off that landed in another window keeps the marker: nothing yet says the label is gone', async () => {
  engine.forgetStartScreens();
  try {
    const probe = reuseProbe({ labels: PROFILE_LABELS });
    const workflow = { id: 'wf_handoff_elsewhere', handoff: HANDOFF };
    const start = await engine.recordStartScreen({ id: 'run_e1', workflowId: 'wf_handoff_elsewhere' }, workflow, { probe });

    const run = { id: 'run_e1', workflowId: 'wf_handoff_elsewhere', status: 'passed', startScreen: start };
    const check = await engine.verifyHandoffReturn(run, reader({ title: 'Notepad — notes.txt' }));

    assert.equal(check.ok, false);
    assert.doesNotMatch(check.note, /remembered start marker was dropped/);
    assert.ok(
      engine.rememberedStartScreen('wf_handoff_elsewhere', start.window),
      'a different foreground is not evidence about the start screen'
    );
  } finally {
    engine.forgetStartScreens();
  }
});

test('a start screen with no distinctive label is not remembered', async () => {
  engine.forgetStartScreens();
  try {
    const calls = [];
    const probe = reuseProbe({ calls, labels: ['Settings', 'Profile', 'Back'] });
    const workflow = { id: 'wf_handoff_blank', handoff: HANDOFF };
    const first = await engine.recordStartScreen({ id: 'run_x', workflowId: 'wf_handoff_blank' }, workflow, { probe });
    assert.equal(first.label, '');
    const second = await engine.recordStartScreen({ id: 'run_y', workflowId: 'wf_handoff_blank' }, workflow, { probe });
    assert.equal(second.reused, false, 'nothing was recorded to reuse');
    assert.equal(calls.filter((call) => call === 'labels').length, 2, 'the screen is read again');
  } finally {
    engine.forgetStartScreens();
  }
});

test('a failed return marks the run’s start screen stale, and the run card reads it', async () => {
  const run = startedRun();
  const check = await engine.verifyHandoffReturn(run, reader({ found: false }));

  assert.equal(check.ok, false);
  assert.equal(run.startMarkerStatus, 'stale', 'the failed note is marked on the run');
  assert.equal(engine.summary(run).startMarkerStatus, 'stale', 'the run card reads the marker off the summary');
  assert.equal(run.status, 'passed', 'the marker never touches the verdict');
});

test('a return that landed marks the start screen restored, not stale', async () => {
  const run = startedRun();
  const check = await engine.verifyHandoffReturn(run, reader());

  assert.equal(check.ok, true);
  assert.equal(run.startMarkerStatus, 'restored');
  assert.equal(engine.summary(run).startMarkerStatus, 'restored');
});

test('a run with nothing to verify gets no start marker status', async () => {
  const run = { id: 'run_bare', status: 'passed' };
  assert.equal(await engine.verifyHandoffReturn(run, reader()), null);
  assert.equal(run.startMarkerStatus, undefined);
  assert.equal(engine.summary(run).startMarkerStatus, null);
});
