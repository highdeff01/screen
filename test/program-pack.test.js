// A program becomes a folder that stands on its own, and the build tells the
// truth about it: the test really runs, an unnamed step really fails it, and the
// one retry really names the step instead of hiding the failure.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sightline-packs-'));
process.env.SIGHTLINE_WORKBENCH_DATA = DATA;
const packs = await import('../server/program-pack.js');

const program = (overrides = {}) => ({
  id: 'wf_accounts_form',
  name: 'Accounts form',
  description: 'fill the accounts form and save it',
  steps: [
    { id: 's1', type: 'focusWindow', name: 'Focus the accounts window', params: { title: 'Accounts' } },
    { id: 's2', type: 'type', name: 'Type the account name', params: { text: 'Ada' } },
  ],
  ...overrides,
});

const board = {
  boxes: {
    knowledge: { items: [{ label: 'The form saves with ctrl+s', detail: 'read from the mirror' }] },
    sources: {
      items: [
        { label: 'Accounts', detail: '12 frames', kind: 'program' },
        { label: 'notes.md', detail: 'file · notes.md', kind: 'file' },
      ],
    },
    versions: { items: [{ label: 'accounts.py', detail: '3 versions' }] },
  },
};

test('a program becomes an application, a README, a bundle and a passing test', async () => {
  const pack = await packs.buildAndTest({ workflow: program(), board, now: '2026-12-05T00:00:00.000Z' });
  assert.equal(pack.status, 'passed');
  assert.equal(pack.test.ok, true);
  assert.equal(pack.retried, false);
  assert.equal(pack.steps, 2);

  const dir = packs.listPacks().find((entry) => entry.id === pack.id).dir;
  for (const file of ['pack.json', 'app.mjs', 'README.md', 'program.json', 'test.mjs']) {
    assert.ok(fs.existsSync(path.join(dir, file)), `${file} was written`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'pack.json'), 'utf8'));
  assert.equal(manifest.kind, 'program-pack');
  assert.equal(manifest.applications[0].name, 'Accounts');
  assert.ok(manifest.suggestions.some((line) => line.includes('ctrl+s')), 'the learned fact becomes a suggestion');

  const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
  assert.ok(readme.includes('fill the accounts form and save it'));
  assert.ok(readme.includes('Focus the accounts window'));

  const bundle = JSON.parse(fs.readFileSync(path.join(dir, 'program.json'), 'utf8'));
  assert.equal(bundle.kind, 'sightline-program');
  assert.equal(bundle.steps.length, 2);
});

test('the generated app prints the program without a console', async () => {
  const pack = packs.listPacks()[0];
  const out = execFileSync(process.execPath, [path.join(pack.dir, 'app.mjs'), '--plan'], { encoding: 'utf8' });
  assert.match(out, /^Accounts form$/m);
  assert.match(out, /^1\. Focus the accounts window \[focusWindow\]/m);
  assert.match(out, /^2\. Type the account name \[type\]/m);
  const json = JSON.parse(execFileSync(process.execPath, [path.join(pack.dir, 'app.mjs'), '--json'], { encoding: 'utf8' }));
  assert.equal(json.kind, 'program-pack');
});

test('an unnamed step fails the test, and the one retry names it', async () => {
  const workflow = program({
    id: 'wf_unnamed',
    name: 'Unnamed program',
    steps: [
      { id: 's1', type: 'click', name: '', params: { target: 'Save' } },
      { id: 's2', type: 'type', name: 'Type the title', params: { text: 'Hello' } },
    ],
  });
  const pack = await packs.buildAndTest({ workflow, board, now: '2026-12-05T00:00:00.000Z' });
  assert.equal(pack.retried, true, 'it retried once');
  assert.equal(pack.status, 'passed', 'the retry named the step and the pack passed');
  assert.equal(pack.attempts.length, 2);
  assert.equal(pack.attempts[0].ok, false, 'the first test really failed');
  assert.equal(pack.attempts[0].fix.kind, 'name-steps');
  assert.match(pack.attempts[0].fix.detail, /step 1/);

  const stored = packs.getPack(pack.id);
  assert.equal(stored.manifest.program.steps[0].name, 'Click · Save');
});

test('a program with no steps is blocked with a reason, not a guessed fix', async () => {
  const pack = await packs.buildAndTest({ workflow: program({ id: 'wf_empty', name: 'Empty program', steps: [] }), board });
  assert.equal(pack.status, 'failed');
  assert.equal(pack.retried, false, 'nothing safe to retry');
  assert.equal(pack.review.verdict, 'blocked');
  assert.equal(pack.review.fix, null);
  assert.match(pack.review.why, /no steps/i);
});

test('a pack only hands back its own files', async () => {
  const pack = packs.listPacks()[0];
  assert.ok(packs.readPackFile(pack.id, 'README.md'));
  assert.equal(packs.readPackFile(pack.id, '../packs.json'), null);
  assert.equal(packs.readPackFile(pack.id, '/etc/passwd'), null);
});

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));
