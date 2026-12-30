import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { windowChecksFor } from '../server/step-effects.js';

const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-launch-packaged-'));
process.chdir(tempRoot);
const automation = await import(pathToFileURL(path.join(root, 'server', 'automation.js')).href);

after(() => {
  process.chdir(root);
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const launchScript = (target, extra = {}) =>
  automation.buildScript({ type: 'launchApp', name: `Open ${target}`, params: { target, ...extra }, timeoutMs: 15000 });

test('a bare exe is tried before the slow Start Menu lookup', () => {
  const script = launchScript('notepad.exe');
  const direct = script.indexOf('cmd.exe /d /s /c');
  const startMenu = script.indexOf('Get-StartApps |');
  assert.ok(direct > 0, 'the packaged-app launch path is in the script');
  assert.ok(startMenu > 0, 'the Start Menu lookup is still there for display names');
  assert.ok(direct < startMenu, 'the direct exe launch must run before the Start Menu scan');
  assert.match(script, /launched /);
});

test('a packaged app that opens through the shell is not a failed launch', () => {
  const script = launchScript('notepad.exe');
  // Start-Process cannot read an execution alias's process; the shell still
  // opens it, and the step has to accept that instead of timing out.
  assert.match(script, /opened through the shell/);
  assert.match(script, /Show-SightlineFront \$frontLeaf/);
});

test('a packaged app is recognised by its window title when the process differs', () => {
  const checks = windowChecksFor({ type: 'launchApp', params: { target: 'notepad.exe' } });
  assert.deepEqual(checks, [
    { process: 'notepad', label: 'notepad' },
    { title: 'notepad', label: 'notepad window' },
  ]);
});

test('a document path is still not treated as a window claim', () => {
  assert.deepEqual(windowChecksFor({ type: 'launchApp', params: { target: 'C:\\Windows\\System32\\notepad.exe' } }), []);
});
