// The update loop: what it will and will not write into, and how a suggestion
// is verified and cross-referenced. Every case works on a throwaway project in
// the temp folder, so the repository is never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { updatePass, suggestionTrace, updateState, resetUpdates } from '../server/updates.js';

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sightline-updates-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), '// the app\nexport function save(name) {\n  return name;\n}\n');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2));
  return dir;
}

test('a dry pass reports suggestions and writes nothing', async () => {
  resetUpdates();
  const board = {
    items: [{ app: 'Editor', label: 'Save', role: 'button', intent: 'asks to be pressed', goal: 'finish', suggestion: 'Make Save say what it saves.', frameId: 'f1', file: 'src/app.js' }],
  };
  const run = await updatePass({ write: false, limit: 1, board });
  assert.equal(run.ok, true);
  assert.equal(run.run.written, false);
  assert.equal(run.run.suggestions.length, 1);
  assert.equal(run.run.suggestions[0].written, false);
});

test('a written suggestion is a marked comment, verified in the file', async () => {
  resetUpdates();
  const dir = project();
  const file = path.join(dir, 'src', 'app.js');
  const before = fs.readFileSync(file, 'utf8');
  const board = {
    items: [{ app: 'Editor', label: 'Save', role: 'button', intent: 'asks to be pressed', goal: 'finish', suggestion: 'Make Save say what it saves.', frameId: 'f1', file: 'src/app.js' }],
  };
  const run = await updatePass({ write: true, limit: 1, board, root: dir });
  const written = run.run.suggestions[0];
  assert.equal(written.written, true);
  assert.equal(written.verified, true);
  const after = fs.readFileSync(file, 'utf8');
  assert.match(after, /sightline:sug_/);
  assert.match(after, /Make Save say what it saves/);
  assert.notEqual(after, before);
});

test('the same element twice is cross-referenced to the first', async () => {
  resetUpdates();
  const dir = project();
  const board = {
    items: [{ app: 'Editor', label: 'Save', role: 'button', intent: 'asks to be pressed', goal: 'finish', suggestion: 'Say what it saves.', frameId: 'f1', file: 'src/app.js' }],
  };
  const first = await updatePass({ write: true, limit: 1, board, root: dir });
  const second = await updatePass({ write: true, limit: 1, board, root: dir });
  const id = second.run.suggestions[0].id;
  const trace = suggestionTrace(id);
  assert.ok(trace.builtOn.length >= 1, 'the second suggestion builds on the first');
});

test('a suggestion never goes into the console entry or a data file', async () => {
  resetUpdates();
  const state = updateState();
  assert.equal(state.ok, true);
  for (const item of state.suggestions) {
    assert.doesNotMatch(item.file, /^server\/(index|updates|elements)\.js$/);
    assert.doesNotMatch(item.file, /^data\//);
  }
});
