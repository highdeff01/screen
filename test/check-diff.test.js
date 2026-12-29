/**
 * The run panel's check diff: which consecutive goal checks changed, listed
 * newest first, and what the panel calls the list.
 *
 * The diff is pure, so a trace is built by hand: goal checks newest first, as
 * the console keeps them, and each one only accumulates what it covers.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { goalCheckDeltas, goalCheckDiff } from '../public/check-diff.js';

const at = (minute) => `2026-12-03T10:${String(minute).padStart(2, '0')}:00.000Z`;

/** One goal check; `covered` is every requirement covered so far. */
function check({ minute, covered = [] }) {
  return {
    at: at(minute),
    stepName: '',
    requirements: covered.map((id) => ({ id, text: `Requirement ${id}`, covered: true })),
    wentWrong: [],
    remaining: [],
  };
}

test('two consecutive pairs that changed are both listed, newest first', () => {
  const checks = [
    check({ minute: 3, covered: ['r1', 'r2', 'r3'] }),
    check({ minute: 2, covered: ['r1', 'r2'] }),
    check({ minute: 1, covered: ['r1'] }),
  ];
  const pairs = goalCheckDeltas(checks);
  assert.equal(pairs.length, 2, 'the trace pairs each check with the one before it');
  assert.deepEqual(pairs.map((pair) => pair.changed), [true, true]);
  assert.deepEqual(pairs.map((pair) => pair.latest), [true, false]);

  const view = goalCheckDiff(checks);
  assert.equal(view.many, true);
  assert.equal(view.title, 'Check changes · 2 changes, newest first');
  assert.equal(view.shown.length, 2, 'both changed pairs are listed');
  assert.equal(view.shown[0].current, checks[0], 'the newest pair comes first');
  assert.equal(view.shown[1].current, checks[1]);
  assert.deepEqual(view.shown[0].delta.closed.map((requirement) => requirement.id), ['r3']);
  assert.deepEqual(view.shown[1].delta.closed.map((requirement) => requirement.id), ['r2']);
});

test('a single changed pair keeps the wording the panel used before', () => {
  const latest = goalCheckDiff([
    check({ minute: 3, covered: ['r1', 'r2', 'r3'] }),
    check({ minute: 2, covered: ['r1', 'r2'] }),
    check({ minute: 1, covered: ['r1', 'r2'] }),
  ]);
  assert.equal(latest.many, false);
  assert.equal(latest.shown.length, 1);
  assert.equal(latest.title, 'Since previous check');
  assert.equal(latest.shown[0].latest, true);

  const older = goalCheckDiff([
    check({ minute: 3, covered: ['r1', 'r2'] }),
    check({ minute: 2, covered: ['r1', 'r2'] }),
    check({ minute: 1, covered: ['r1'] }),
  ]);
  assert.equal(older.many, false);
  assert.equal(older.shown.length, 1);
  assert.equal(older.title, 'Last change between checks');
  assert.equal(older.shown[0].latest, false, 'the one change was not the newest pair');
});

test('an unchanged trace falls back to the latest pair', () => {
  const checks = [
    check({ minute: 3, covered: ['r1'] }),
    check({ minute: 2, covered: ['r1'] }),
    check({ minute: 1, covered: ['r1'] }),
  ];
  const pairs = goalCheckDeltas(checks);
  assert.deepEqual(pairs.map((pair) => pair.changed), [false, false]);

  const view = goalCheckDiff(checks);
  assert.equal(view.many, false);
  assert.equal(view.title, 'Since previous check');
  assert.equal(view.shown.length, 1, 'one pair is still shown when nothing changed');
  assert.deepEqual(view.shown[0], pairs[0], 'the newest pair is the one shown');
  assert.equal(view.shown[0].latest, true);
  assert.equal(view.shown[0].current, checks[0]);
  assert.equal(view.shown[0].previous, checks[1]);
});

test('the console imports the diff from this module instead of a page global', () => {
  const page = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const shared = fs.readFileSync(new URL('../public/check-diff.js', import.meta.url), 'utf8');
  assert.match(page, /<script type="module" src="\/app\.js"><\/script>/, 'the console loads as a module');
  assert.doesNotMatch(page, /check-diff\.js/, 'the diff is not a separate page script');
  assert.match(app, /^import \{ goalCheckDiff \} from '\.\/check-diff\.js';$/m, 'the console imports the diff');
  assert.doesNotMatch(app, /window\.goalCheckDiff|globalThis\.goalCheckDiff/, 'the console needs no page global');
  assert.doesNotMatch(shared, /globalThis\.goalCheckDiff\s*=/, 'the diff publishes no page global');
});
