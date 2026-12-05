// Booting the workbench must read its saved state without writing it back.
//
// Restoring a saved watch calls startWatch(), and startWatch() asks for a save.
// That save is built from whatever has been loaded so far, so a write during
// boot would replace the file still being read with a half-loaded one — losing
// the watches, tasks and baselines that had not been restored yet.
//
// The boot runs in a child process because the state is module-level: this is
// one real boot, not a re-import of a module that was already loaded.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sightline-boot-'));
const STATE = path.join(DATA, 'state.json');

const SAVED = {
  rev: 41,
  pipelines: [],
  feedback: [{ id: 'fb-1', text: 'keep me', at: 1 }],
  agents: {},
  tasks: [{ id: 'task-1', key: 'syntax', project: '', status: 'pending', title: 'Check parsing', at: null, result: '' }],
  baselines: {},
  // One watch on the repository root (an empty project path), two on real
  // folders, and one whose folder no longer exists.
  watches: [
    { project: '', autoRepair: false, advanced: false },
    { project: 'public', autoRepair: true, advanced: false },
    { project: 'test', autoRepair: false, advanced: true },
    { project: 'folder-that-is-not-here', autoRepair: true, advanced: true },
  ],
};

fs.writeFileSync(STATE, JSON.stringify(SAVED));
const savedBytes = crypto.createHash('sha256').update(fs.readFileSync(STATE)).digest('hex');

const MODULE = pathToFileURL(path.join(ROOT, 'server', 'workbench.js')).href;
const BOOT = `
  const { ensureWorkbench, listWatches, listTasks } = await import(${JSON.stringify(MODULE)});
  ensureWorkbench();
  const report = JSON.stringify({
    watches: listWatches().map((watch) => watch.project),
    tasks: listTasks({}).map((task) => task.id),
  });
  process.stdout.write(report, () => process.exit(0));
`;

function boot() {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', BOOT], {
    cwd: ROOT,
    env: { ...process.env, SIGHTLINE_WORKBENCH_DATA: DATA },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  return JSON.parse(child.stdout);
}

function stateHash() {
  return crypto.createHash('sha256').update(fs.readFileSync(STATE)).digest('hex');
}

test.after(() => {
  fs.rmSync(DATA, { recursive: true, force: true });
});

test('a boot restores saved watches without rewriting the file it is reading', () => {
  const first = boot();
  assert.deepEqual(first.watches, ['', 'public', 'test'], 'a folder that no longer exists is skipped, not invented');
  assert.deepEqual(first.tasks, ['task-1'], 'the saved tasks are restored too');

  assert.equal(stateHash(), savedBytes, 'boot must not write the state file while it is still loading');

  const record = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  assert.equal(record.watches.length, 4, 'a watch still to be restored must not be dropped by a mid-boot write');
  assert.equal(record.tasks.length, 1);
  assert.equal(record.rev, 41);

  const second = boot();
  assert.deepEqual(second.watches, ['', 'public', 'test'], 'a second boot restores the same watches');
  assert.equal(stateHash(), savedBytes);
});
