// Operate: arming, planning and the guards around live input. Nothing here
// sends a keystroke or a click.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'operate-test-'));
process.env.SIGHTLINE_WORKBENCH_DATA = path.join(TMP, 'data');

const op = await import('../server/operate.js');

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('live input starts disarmed', () => {
  const state = op.operateState();
  assert.equal(state.ok, true);
  assert.equal(state.armed, false);
  assert.deepEqual(state.log, []);
  assert.ok(state.limits.length >= 2);
});

test('arming is explicit and can be taken back', () => {
  assert.equal(op.armOperate({ allow: true }).armed, true);
  assert.equal(op.operateState().armed, true);
  assert.equal(op.disarmOperate().armed, false);
  assert.equal(op.operateState().armed, false);
  assert.equal(op.armOperate().armed, true, 'a default arm call arms');
  op.disarmOperate();
});

test('fields are read from text or an object', () => {
  assert.deepEqual(op.parseFields('Name = Dan\nEmail: dan@example.com'), [
    { name: 'Name', value: 'Dan' },
    { name: 'Email', value: 'dan@example.com' },
  ]);
  assert.deepEqual(op.parseFields({ Name: 'Dan', Empty: '' }), [
    { name: 'Name', value: 'Dan' },
    { name: 'Empty', value: '' },
  ]);
  assert.deepEqual(op.parseFields('no separator here'), []);
});

test('a plan is ordered and never contains the text it would type', () => {
  const steps = op.planSteps({
    fields: [{ name: 'Name', value: 'Dan' }],
    submit: 'Save',
    keys: 'ctrl+s',
    expect: 'Saved',
  });
  assert.deepEqual(steps.map((step) => step.type), ['field', 'click', 'key', 'shot', 'expect']);
  assert.equal(steps[0].name, 'Name');
  assert.equal(steps[1].name, 'Save');
  assert.match(steps[3].label, /Screenshot/);
});

test('a dry run reports the plan and sends nothing', async () => {
  const out = await op.operate({
    window: 'nothing-here',
    steps: op.planSteps({ fields: [{ name: 'Name', value: 'secret value' }], submit: 'Go' }),
  });
  assert.equal(out.ok, true);
  assert.equal(out.dryRun, true);
  assert.equal(out.steps.length, 3);
  assert.equal(out.steps[0].text, '••••', 'the typed value is not echoed in a plan');
  assert.equal(out.steps[0].target, 'nothing-here');
  assert.match(out.note, /Nothing was sent/);
  const entry = op.operateState().log[0];
  assert.equal(entry.kind, 'plan');
});

test('live input is refused until it is armed', async () => {
  op.disarmOperate();
  const out = await op.operate({ window: 'x', steps: [{ type: 'key', keys: 'ctrl+s' }], live: true });
  assert.equal(out.ok, false);
  assert.equal(out.blocked, true);
  assert.match(out.error, /not armed/i);
  assert.equal(out.ran, undefined, 'nothing ran');
});

test('an empty step list is an error, not a silent success', async () => {
  assert.equal((await op.operate({ steps: [], live: false })).ok, false);
  assert.equal((await op.fillAndTest({ window: 'x', fields: '' })).ok, false);
});

test('screenshots are served by name only from the shots folder', () => {
  assert.equal(op.shotFile('../../secrets.png'), null);
  assert.equal(op.shotFile('nope.png'), null);
  assert.equal(op.shotFile(''), null);
  fs.mkdirSync(path.join(TMP, 'data', 'shots'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'shots', 'ok.png'), 'x');
  assert.ok(op.shotFile('ok.png'));
});

test('reading a window that is not there reports why, and sends no input', async () => {
  const out = await op.inspectWindow({ window: 'sightline-no-such-window-xyz' });
  assert.equal(out.ok, true);
  assert.equal(out.window.found, false);
  assert.deepEqual(out.window.controls, []);
  assert.ok(out.window.reason.length > 0);
});
