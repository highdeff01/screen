import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The revision reads the console's shortcut store, so it gets its own data dir.
const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-replan-shortcuts-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const replan = await load('server/replan.js');

after(() => {
  try {
    store.flush();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

const workflow = { name: 'Write the note', description: 'Type a note in Notepad, then save it.' };

function steps() {
  return [
    { id: 's1', type: 'launchApp', name: 'Open Notepad', params: { target: 'notepad.exe' }, status: 'passed' },
    {
      id: 's2',
      type: 'type',
      name: 'Type the note',
      params: { text: 'hello', foreground: 'Untitled - Notepad' },
      status: 'failed',
    },
  ];
}

const habit = (overrides = {}) => ({
  id: 'sh_save',
  app: 'Notepad',
  keys: '^s',
  action: 'Save the note',
  approved: true,
  enabled: true,
  replayStatus: 'passed',
  successes: 4,
  failures: 0,
  ...overrides,
});

test('the recovery revision offers only approved, replay-verified shortcuts for the app', () => {
  const d = store.db();
  d.shortcutHabits = [
    habit({ preconditions: { windowTitle: 'Untitled - Notepad' } }),
    habit({ id: 'sh_copy', app: 'Calculator', keys: '^c', action: 'Copy the total' }),
    habit({ id: 'sh_pending', keys: '^p', action: 'Print the note', replayStatus: 'pending' }),
  ];
  const { prompt } = replan.buildRevisionPrompt({
    workflow,
    goal: 'Type a note in Notepad and save it',
    steps: steps(),
    failedIndex: 1,
    failure: { type: 'input_failed', name: 'Type the note', error: 'the field lost focus' },
    desktop: { foreground: { title: 'Untitled - Notepad', process: 'Notepad' } },
  });
  assert.match(prompt, /VALIDATED SHORTCUTS FOR Notepad/);
  assert.match(prompt, /Save the note: \^s/);
  assert.match(prompt, /only when the focused window contains "Untitled - Notepad"/);
  assert.doesNotMatch(prompt, /Copy the total/);
  assert.doesNotMatch(prompt, /Print the note/);
  assert.match(prompt, /mouse\/visible controls/);
  d.shortcutHabits = [];
});

test('with no app in the goal the failed step scopes the revision shortcuts', () => {
  const d = store.db();
  d.shortcutHabits = [habit()];
  const { prompt } = replan.buildRevisionPrompt({
    workflow: { name: 'Write the note' },
    goal: 'Save the document',
    steps: [
      { id: 's1', type: 'launchApp', params: { target: 'notepad.exe' }, status: 'passed' },
      { id: 's2', type: 'key', name: 'Press ctrl+s', params: { keys: ['^s'], foreground: 'Notepad' }, status: 'failed' },
    ],
    failedIndex: 1,
    failure: { type: 'input_failed', error: 'the screen did not change' },
    desktop: {},
  });
  assert.match(prompt, /VALIDATED SHORTCUTS FOR Notepad/);
  assert.match(prompt, /Save the note: \^s/);
  d.shortcutHabits = [];
});

test('a multi-app goal scopes shortcuts to the failed step app, not the goal app', () => {
  const d = store.db();
  d.shortcutHabits = [
    habit({ id: 'sh_vlc', app: 'VLC', keys: '^p', action: 'Play the clip', preconditions: { windowTitle: 'VLC media player' } }),
    habit({ id: 'sh_chrome', app: 'Chrome', keys: '^t', action: 'Open a new tab' }),
  ];
  const { prompt } = replan.buildRevisionPrompt({
    workflow: { name: 'Play and browse' },
    goal: 'Open Chrome and play the clip in VLC',
    steps: [
      { id: 's1', type: 'launchApp', params: { target: 'chrome.exe' }, status: 'passed' },
      { id: 's2', type: 'key', name: 'Toggle play', params: { keys: [' '], foreground: 'VLC media player' }, status: 'failed' },
    ],
    failedIndex: 1,
    failure: { type: 'input_failed', error: 'the key did not register' },
    desktop: { foreground: { title: 'VLC media player', process: 'vlc' } },
  });
  assert.match(prompt, /VALIDATED SHORTCUTS FOR VLC/);
  assert.match(prompt, /Play the clip: \^p/);
  assert.doesNotMatch(prompt, /Open a new tab/);
  d.shortcutHabits = [];
});

test('a revision with no app keeps visible controls as the default', () => {
  const d = store.db();
  d.shortcutHabits = [habit()];
  const { prompt } = replan.buildRevisionPrompt({
    workflow: { name: 'Write the note' },
    goal: 'Save the document',
    steps: [{ id: 's1', type: 'wait', name: 'Wait', params: { ms: 500 }, status: 'failed' }],
    failedIndex: 0,
    failure: {},
    desktop: {},
  });
  assert.match(prompt, /None for this goal\. Use mouse\/visible controls; do not invent shortcuts from another app\./);
  assert.doesNotMatch(prompt, /Save the note: \^s/);
  d.shortcutHabits = [];
});

test('a revision that follows a shortcut keeps the key step and guards it', () => {
  const revision = replan.applyRevision(
    {
      decision: 'continue',
      note: 'use the validated save shortcut',
      steps: [{ type: 'key', name: 'Press ctrl+s', params: { keys: ['^s'] } }],
    },
    { steps: steps(), failedIndex: 1, goal: 'Type a note in Notepad and save it' }
  );
  const keyStep = revision.steps.find((step) => step.type === 'key');
  assert.ok(keyStep, 'the revision can return the shortcut as a step');
  assert.deepEqual(keyStep.params.keys, ['^s']);
  assert.equal(keyStep.params.foreground, 'Untitled - Notepad', 'the failed step guard is inherited');
});
