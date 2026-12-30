import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { checkRunGoal } from '../server/goal-check.js';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-goal-proof-'));
const homeDir = path.join(tempRoot, 'home');
const downloads = path.join(homeDir, 'Downloads');
fs.mkdirSync(downloads, { recursive: true });

after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const GOAL = 'Open Notepad, type “hello world”, and save it in Downloads as hello world.txt.';

function passedSteps(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `stp_${index}`,
    type: index === 0 ? 'launchApp' : 'type',
    name: `Step ${index + 1}`,
    status: 'passed',
    ...(index === 0 ? { params: { target: 'C:\\Windows\\System32\\notepad.exe' } } : {}),
  }));
}

test('the saved file and its content prove the goal even when the run went to review', () => {
  const file = path.join(downloads, 'hello world.txt');
  fs.writeFileSync(file, 'hello world');
  // The run that showed 13/13 steps passed, went to review and used to read
  // "goal not complete" from its status alone.
  const run = {
    id: 'run_proof_file',
    workflowName: 'open notepad type hello world save in downloads',
    status: 'needs_review',
    dryRun: true,
    steps: passedSteps(13),
    presenter: { summary: { goalMet: false } },
  };
  const check = checkRunGoal(run, { goal: GOAL, homeDir });
  assert.equal(check.status, 'complete');
  assert.equal(check.complete, true);
  assert.equal(check.proof.kind, 'file');
  assert.equal(check.proof.ok, true);
  assert.equal(check.proof.files[0].exists, true);
  assert.equal(check.proof.files[0].contains, true);
  assert.match(check.note, /Goal proved by evidence/);
  assert.match(check.note, /hello world\.txt/);
  assert.equal(check.wentWrong.length, 0);
});

test('a missing file or the wrong content is not complete, whatever the step count says', () => {
  const file = path.join(downloads, 'hello world.txt');
  fs.rmSync(file, { force: true });
  const passed = {
    id: 'run_proof_missing',
    workflowName: 'open notepad type hello world save in downloads',
    status: 'passed',
    dryRun: false,
    steps: passedSteps(13),
    presenter: { summary: { goalMet: true } },
  };
  const missing = checkRunGoal(passed, { goal: GOAL, homeDir });
  assert.equal(missing.status, 'incomplete');
  assert.equal(missing.complete, false);
  assert.equal(missing.proof.kind, 'file');
  assert.equal(missing.proof.ok, false);
  assert.match(missing.note, /was not found in Downloads/);
  assert.match(missing.wentWrong[0].what, /hello world\.txt/);

  fs.writeFileSync(file, 'goodbye');
  const wrong = checkRunGoal(passed, { goal: GOAL, homeDir });
  assert.equal(wrong.status, 'incomplete');
  assert.equal(wrong.complete, false);
  assert.equal(wrong.proof.ok, false);
  assert.match(wrong.note, /does not contain “hello world”/);
  assert.ok(wrong.tryNext.some((item) => /hello world/.test(item)));
});

test('what the window showed proves the goal, and a different app disproves it', () => {
  const notepad = {
    id: 'run_proof_window',
    workflowName: 'notepad typing',
    status: 'passed',
    dryRun: false,
    steps: [
      {
        id: 'stp_open',
        type: 'launchApp',
        name: 'Open Notepad',
        status: 'passed',
        params: { target: 'C:\\Windows\\System32\\notepad.exe' },
      },
    ],
    presenter: {
      app: { name: 'Notepad', process: 'Notepad', title: '*hello world - Notepad', matched: true },
      summary: { goalMet: true },
    },
  };
  const shown = checkRunGoal(notepad, { goal: 'Open Notepad and type “hello world”.', homeDir });
  assert.equal(shown.status, 'complete');
  assert.equal(shown.proof.kind, 'window');
  assert.equal(shown.proof.ok, true);
  assert.equal(shown.proof.app, 'Notepad');
  assert.match(shown.note, /the window showed Notepad with “hello world”/);

  // Every step passed, but the window shows Chrome: the goal names Notepad, so
  // the step count does not settle it.
  const chrome = {
    id: 'run_proof_wrong_app',
    workflowName: 'chrome typing',
    status: 'passed',
    dryRun: false,
    steps: [
      {
        id: 'stp_open',
        type: 'launchApp',
        name: 'Open Chrome',
        status: 'passed',
        params: { target: 'chrome.exe' },
      },
    ],
    presenter: {
      app: { name: 'Chrome', process: 'chrome', title: 'Chrome', matched: true },
      summary: { goalMet: true },
    },
  };
  const wrong = checkRunGoal(chrome, { goal: 'Open Notepad and type “hello world”.', homeDir });
  assert.equal(wrong.status, 'incomplete');
  assert.equal(wrong.complete, false);
  assert.equal(wrong.proof.kind, 'window');
  assert.equal(wrong.proof.ok, false);
  assert.match(wrong.note, /Notepad was not shown in the window/);
});

test('a file the run recorded is checked for the text the goal asks for', () => {
  const saved = path.join(tempRoot, 'answer.txt');
  fs.writeFileSync(saved, 'first answer\n');
  const run = {
    id: 'run_proof_recorded',
    status: 'passed',
    steps: [{ id: 'stp_write', type: 'writeTextFile', name: 'Save the answer', status: 'passed' }],
    files: [{ path: saved, kind: 'text', bytes: 13, filename: 'answer.txt' }],
  };
  const check = checkRunGoal(run, { goal: 'Write “first answer” to the file.', homeDir, root: tempRoot });
  assert.equal(check.status, 'complete');
  assert.equal(check.proof.kind, 'file');
  assert.equal(check.proof.ok, true);
  assert.equal(check.proof.expected, 'first answer');
  assert.match(check.note, /contains “first answer”/);
});
