// Extraction: three boxes derived from real activity, plus what the model pushes.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'extraction-test-'));
const DATA = path.join(TMP, 'workbench');
fs.mkdirSync(path.join(DATA, 'backups'), { recursive: true });
process.env.SIGHTLINE_WORKBENCH_DATA = DATA;
process.env.SIGHTLINE_MIRROR_DATA = path.join(TMP, 'mirror');

const ex = await import('../server/extraction.js');

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('an untouched machine still has the three boxes, each saying nothing yet', () => {
  const board = ex.extractionBoard();
  assert.equal(board.ok, true);
  assert.deepEqual(Object.keys(board.boxes), ['knowledge', 'sources', 'versions']);
  for (const box of Object.values(board.boxes)) {
    assert.ok(box.title.length > 0);
    assert.ok(box.hint.length > 0, 'an empty box explains what would fill it');
    assert.equal(box.count, 0);
    assert.deepEqual(box.items, []);
  }
  assert.equal(board.stats.facts, 0);
  assert.equal(board.stats.backups, 0);
});

test('a fact is stored once, and repeating it is counted, not duplicated', () => {
  const first = ex.recordFact({ text: 'The list view has an Export button that only appears with rows selected.', source: 'screen 3' });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.repeat, false);
  const again = ex.recordFact({ text: 'the list view has an export button that only appears with rows selected.', source: 'screen 7' });
  assert.equal(again.repeat, true, 'case and spacing do not make a new fact');
  assert.equal(again.fact.hits, 2);

  const board = ex.extractionBoard();
  assert.equal(board.boxes.knowledge.count, 1);
  assert.match(board.boxes.knowledge.items[0].label, /Export button/);
  assert.match(board.boxes.knowledge.items[0].detail, /seen 2×/);
  assert.equal(board.boxes.knowledge.items[0].origin, 'model');

  assert.equal(ex.recordFact({ text: 'ab' }).ok, false, 'two characters is not a fact');
});

test('sources are deduplicated, and an opened document lands in the files box', async () => {
  ex.recordSource({ label: 'release notes', kind: 'page', url: 'https://example.test/notes' });
  const repeat = ex.recordSource({ label: 'release notes', kind: 'page', url: 'https://example.test/notes' });
  assert.equal(repeat.repeat, true, 'the same URL is one source');

  const file = path.join(TMP, 'handbook.md');
  fs.writeFileSync(file, '# handbook\n');
  await ex.noteDocument({ file, bytes: 11 });
  await ex.noteDocument({ file, bytes: 11 });

  const board = ex.extractionBoard();
  const labels = board.boxes.sources.items.map((item) => item.label);
  assert.ok(labels.includes('release notes'));
  assert.ok(labels.includes('handbook.md'), JSON.stringify(labels));
  const doc = board.boxes.sources.items.find((item) => item.label === 'handbook.md');
  assert.match(doc.detail, /document/);
  assert.match(doc.detail, /2×/);
  assert.equal(board.boxes.sources.count, 2);
});

test('every backup on disk is a version of the file it came from', () => {
  fs.writeFileSync(path.join(DATA, 'backups', '2026-12-04T15-02-11-123Z-server__app.js'), 'a');
  fs.writeFileSync(path.join(DATA, 'backups', '2026-12-04T16-10-00-000Z-server__app.js'), 'b');
  fs.writeFileSync(path.join(DATA, 'backups', '2026-12-03T09-00-00-000Z-public__ui.js'), 'c');
  fs.writeFileSync(path.join(DATA, 'backups', 'not-a-backup.txt'), 'd');

  const versions = ex.versionsFromBackups();
  assert.equal(versions.length, 2, JSON.stringify(versions));
  const app = versions.find((item) => item.label === 'server/app.js');
  assert.equal(app.count, 2);
  assert.equal(app.kind, 'version');
  assert.ok(app.at > 0);
  assert.deepEqual(versions.map((item) => item.label), ['server/app.js', 'public/ui.js'], 'newest first');

  const board = ex.extractionBoard();
  assert.equal(board.stats.backups, 3);
  assert.ok(board.boxes.versions.items.some((item) => item.label === 'server/app.js'));
});

test('screen labels are ranked by how often the reader saw them', () => {
  const mirror = {
    profiles: [
      { app: 'editor', label: 'Editor', updatedAt: 10, elements: [{ key: 'k1', text: 'Save', role: 'button', hits: 9, confidence: 0.9, lastSeen: 20 }] },
      { app: 'browser', label: 'Browser', updatedAt: 11, elements: [{ key: 'k2', text: 'Export rows', role: 'button', hits: 3, confidence: 0.8, lastSeen: 21 }] },
    ],
  };
  const labels = ex.knowledgeFromScreen(mirror);
  assert.deepEqual(labels.map((item) => item.label), ['Save', 'Export rows']);
  assert.equal(labels[0].origin, 'screen');
  assert.equal(labels[0].app, 'Editor');
  assert.deepEqual(ex.knowledgeFromScreen({}), []);

  const programs = ex.programsSeen({ apps: [{ label: 'Editor', frames: 12, elements: 8, lastSeen: 99 }] });
  assert.equal(programs[0].label, 'Editor');
  assert.match(programs[0].detail, /12 frames/);
});

test('the board reports a revision that changes when something does', () => {
  const before = ex.extractionBoard().rev;
  ex.recordFact({ text: 'The empty state hides the toolbar entirely.' });
  const after = ex.extractionBoard().rev;
  assert.notEqual(before, after);
  assert.equal(ex.extractionState().facts, 2);
});
