import test from 'node:test';
import assert from 'node:assert/strict';
import { diffRegion, diffSignatures, signatureHash, shouldAuditVisual, visualChangeMatters } from '../server/visual.js';

test('identical screen signatures report no change', () => {
  const signature = { cells: ['000000', 'ffffff'] };
  const delta = diffSignatures(signature, { cells: ['000000', 'ffffff'] });
  assert.equal(delta.changedPct, 0);
  assert.equal(delta.identical, true);
});

test('a visible cell change is measured as a percentage', () => {
  const delta = diffSignatures({ cells: ['000000', 'ffffff'] }, { cells: ['1e0000', 'ffffff'] });
  assert.equal(delta.changedCells, 1);
  assert.equal(delta.changedPct, 50);
  assert.equal(delta.identical, false);
});

test('small noise below the channel threshold is ignored', () => {
  const delta = diffSignatures({ cells: ['646464'] }, { cells: ['6a6a6a'] });
  assert.equal(delta.changedCells, 0);
  assert.equal(delta.identical, true);
});

test('hashes are stable and change with the grid', () => {
  assert.equal(signatureHash({ cells: ['010203', 'aabbcc'] }), signatureHash({ cells: ['010203', 'aabbcc'] }));
  assert.notEqual(signatureHash({ cells: ['010203'] }), signatureHash({ cells: ['010204'] }));
});

test('copy and focus steps do not trigger false no-change warnings', () => {
  assert.equal(visualChangeMatters({ type: 'clickElement', name: 'Copy message' }), false);
  assert.equal(visualChangeMatters({ type: 'focusWindow', name: 'Focus Kiro' }), false);
  assert.equal(visualChangeMatters({ type: 'clickElement', name: 'Start a new Kiro chat' }), true);
  assert.equal(visualChangeMatters({ type: 'type', name: 'Ask the question' }), true);
});

test('screenshot and note steps are not re-audited with a second capture', () => {
  assert.equal(shouldAuditVisual({ type: 'screenshot' }), false);
  assert.equal(shouldAuditVisual({ type: 'note' }), false);
  assert.equal(shouldAuditVisual({ type: 'clickElement' }), true);
});

test('a small control that repainted is found in the region it occupies', () => {
  const cells = Array.from({ length: 32 * 18 }, () => '808080');
  const before = { width: 32, height: 18, cells };
  const after = { width: 32, height: 18, cells: cells.slice() };
  after.cells[8 * 32 + 16] = '878080';
  // Screen-wide this is nothing: one cell under the per-cell threshold.
  assert.equal(diffSignatures(before, after).changedPct, 0);
  const region = { x: 0.49, y: 0.43, w: 0.03, h: 0.06 };
  const diff = diffRegion(before, after, region);
  assert.equal(diff.moved, true, 'the tick moved the cell the box covers');
  assert.ok(diff.peakDelta >= 1);
  assert.equal(diff.changedPct, 0, 'a partial cell change is movement, not a whole changed cell');
  assert.ok(diff.cells > 0 && diff.cells < before.cells.length);
});

test('a region that saw no movement is not changed, and an empty box never is', () => {
  const cells = Array.from({ length: 32 * 18 }, () => '808080');
  const before = { width: 32, height: 18, cells };
  const after = { ...before, cells: cells.slice() };
  after.cells[0] = 'ffffff';
  // The change is in the top-left cell; the box is far from it.
  assert.equal(diffRegion(before, after, { x: 0.5, y: 0.5, w: 0.1, h: 0.1 }).moved, false);
  assert.equal(diffRegion(before, after, { x: 0.5, y: 0.5, w: 0, h: 0 }).moved, false);
  assert.equal(diffRegion(before, after, null).moved, false);
  assert.equal(diffRegion({}, {}, { x: 0, y: 0, w: 1, h: 1 }).moved, false);
});
