import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-dialog-adoption-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const store = await load('server/store.js');
const engine = await load('server/engine.js');

after(() => {
  try {
    store.flush();
  } finally {
    process.chdir(root);
    // Windows releases the temp folder's handles a moment after the last write.
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      const code = `setTimeout(() => { try { require('node:fs').rmSync(${JSON.stringify(tempRoot)}, { recursive: true, force: true, maxRetries: 60, retryDelay: 100 }); } catch {} }, 1000);`;
      const helper = spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore', windowsHide: true });
      helper.unref();
    }
  }
});

/** A run that has opened Notepad and typed into its document window. */
function notepadRun() {
  return {
    id: 'run_dialog_1',
    workflowName: 'open notepad type hello world save in downloads',
    log: [],
    lastWindow: { title: 'Untitled - Notepad', process: 'Notepad', hwnd: 1705928, at: '2026-12-05T10:00:00.000Z', by: 'stp_launch' },
  };
}

/** The screen as this machine reported it with Notepad's Save As open. */
function saveAsScreen(overrides = {}) {
  return {
    foreground: { title: 'Save as', process: 'Notepad', className: '#32770', handle: 2688332, ...overrides },
    windows: [
      { title: 'Untitled - Notepad', process: 'Notepad', className: 'Notepad' },
      { title: 'Save as', process: 'Notepad', className: '#32770' },
    ],
    app: { title: 'Untitled - Notepad', process: 'Notepad', className: 'Notepad' },
  };
}

test('the Save As dialog the run opened becomes its target window', () => {
  const run = notepadRun();
  const adopted = engine.adoptDialogTarget(run, saveAsScreen(), { id: 'stp_ctrl_s' });
  assert.ok(adopted, 'the dialog should be adopted');
  assert.equal(run.lastWindow.title, 'Save as');
  assert.equal(run.lastWindow.process, 'Notepad');
  assert.equal(run.lastWindow.hwnd, 2688332);
  assert.equal(run.lastWindow.dialog, 'save');
  assert.equal(run.lastWindow.adoptedFrom, 'Untitled - Notepad');
  assert.match(run.log.at(-1).message, /Adopted the open “Save as” dialog/);
});

test('the next typing step inherits the dialog, not the document behind it', () => {
  const run = notepadRun();
  engine.adoptDialogTarget(run, saveAsScreen(), { id: 'stp_ctrl_s' });
  const step = { id: 'stp_type', type: 'type', name: 'Type the file name and folder', params: { text: 'C:\\Users\\Dan\\Downloads\\hello world demo.txt' } };
  engine.deriveTypingGuard(step, run);
  assert.equal(step.params.foreground, 'Save as');
  assert.equal(step.params.foregroundHandle, 2688332);
});

test('the confirm keystroke goes to the dialog, not the document window', () => {
  // Enter sent to the document window would type into the note; sent to the
  // dialog it is the Save button. This is the step that used to fight the modal.
  const run = notepadRun();
  engine.adoptDialogTarget(run, saveAsScreen(), { id: 'stp_ctrl_s' });
  const step = { id: 'stp_enter', type: 'key', name: 'Confirm the save', params: { keys: ['{ENTER}'] } };
  engine.deriveTypingGuard(step, run);
  assert.equal(step.params.foreground, 'Save as');
  assert.equal(step.params.foregroundHandle, 2688332);
});

test('the run follows its window when typing renames it', () => {
  // Notepad marks the document modified the moment text lands, so the title a
  // launch reported no longer exists. The handle is still the same window.
  const run = notepadRun();
  const changed = engine.refreshWindowTitle(
    run,
    { foreground: { title: '*hello world - Notepad', process: 'Notepad', handle: 1705928 } },
    { id: 'stp_type', name: 'Type hello world' }
  );
  assert.equal(changed, true);
  assert.equal(run.lastWindow.title, '*hello world - Notepad');
  assert.equal(run.lastWindow.hwnd, 1705928);
  // The next unguarded input aims at the renamed window, not the old title.
  const next = { id: 'stp_ctrl_s', type: 'key', name: 'Open Save As', params: { keys: ['^s'] } };
  engine.deriveTypingGuard(next, run);
  assert.equal(next.params.foreground, '*hello world - Notepad');
});

test('another window’s title does not replace the remembered one', () => {
  const run = notepadRun();
  const changed = engine.refreshWindowTitle(run, {
    foreground: { title: 'other.txt - Notepad', process: 'Notepad', handle: 999 },
  });
  assert.equal(changed, false);
  assert.equal(run.lastWindow.title, 'Untitled - Notepad');
});

test('another app’s dialog in front is not adopted', () => {
  const run = notepadRun();
  const screen = saveAsScreen({ title: 'Save As', process: 'chrome', className: '#32770', handle: 68260 });
  screen.windows = [{ title: 'Eternal Red - Google Chrome', process: 'chrome', className: 'Chrome_WidgetWin_1' }];
  screen.app = { title: 'Eternal Red - Google Chrome', process: 'chrome', className: 'Chrome_WidgetWin_1' };
  assert.equal(engine.adoptDialogTarget(run, screen, { id: 'stp_ctrl_s' }), null);
  assert.equal(run.lastWindow.title, 'Untitled - Notepad');
});

test('a document whose title reads like a dialog is not adopted', () => {
  const run = notepadRun();
  const screen = saveAsScreen({ title: 'Save as.txt - Notepad', process: 'Notepad', className: 'Notepad', handle: 999 });
  assert.equal(engine.adoptDialogTarget(run, screen, { id: 'stp_type' }), null);
  assert.equal(run.lastWindow.title, 'Untitled - Notepad');
});

test('adopting the same dialog again does not repeat the log line', () => {
  const run = notepadRun();
  engine.adoptDialogTarget(run, saveAsScreen(), { id: 'stp_ctrl_s' });
  const before = run.log.length;
  engine.adoptDialogTarget(run, saveAsScreen(), { id: 'stp_focus' });
  assert.equal(run.log.length, before);
  assert.equal(run.lastWindow.hwnd, 2688332);
});
