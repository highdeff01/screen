import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sightline-mirror-'));
process.env.SIGHTLINE_MIRROR_DATA = TMP;

const mirror = await import('../server/mirror.js');

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('words on the same baseline become one line', () => {
  const lines = mirror.groupWordsToLines([
    { text: 'Save', x: 10, y: 100, w: 30, h: 14 },
    { text: 'changes', x: 46, y: 102, w: 50, h: 14 },
    { text: 'Settings', x: 10, y: 140, w: 60, h: 16 },
  ]);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, 'Save changes');
  assert.equal(lines[1].text, 'Settings');
  assert.equal(lines[0].w, 86);
});

test('roles come from the words and where they sit', () => {
  assert.equal(mirror.inferRole('OK').role, 'button');
  assert.equal(mirror.inferRole('Continue').interactive, true);
  assert.equal(mirror.inferRole('https://example.com/docs').role, 'link');
  assert.equal(mirror.inferRole('Password:').role, 'field');
  assert.equal(mirror.inferRole('42%').role, 'value');
  assert.equal(mirror.inferRole('SIGN IN TO CONTINUE').role, 'heading');
  assert.equal(mirror.inferRole('Are you sure?').role, 'prompt');
  assert.equal(mirror.inferRole('Saved changes').role, 'text');
});

test('profile keys survive small drift but change with the text', () => {
  const a = mirror.buildProfiles([{ text: 'Export', x: 100, y: 200, w: 60, h: 18 }], { app: 'Photoshop', width: 1280, height: 800 });
  const b = mirror.buildProfiles([{ text: 'Export', x: 103, y: 202, w: 60, h: 18 }], { app: 'Photoshop', width: 1280, height: 800 });
  const c = mirror.buildProfiles([{ text: 'Export as', x: 100, y: 200, w: 60, h: 18 }], { app: 'Photoshop', width: 1280, height: 800 });
  assert.equal(a[0].key, b[0].key);
  assert.notEqual(a[0].key, c[0].key);
  assert.equal(a[0].app, 'photoshop');
});

test('a dialog is recognised by its decisions, not by a single word', () => {
  const dialog = mirror.detectPopup(
    mirror.buildProfiles(
      [
        { text: 'Allow this app to make changes?', x: 40, y: 60, w: 400, h: 20 },
        { text: 'Yes', x: 40, y: 120, w: 40, h: 20 },
        { text: 'No', x: 100, y: 120, w: 30, h: 20 },
      ],
      { app: 'UAC', width: 900, height: 600 }
    )
  );
  assert.ok(dialog);
  assert.equal(dialog.question, 'Allow this app to make changes?');
  assert.equal(dialog.actions.length, 2);
  assert.equal(dialog.actions[0].accept, true);

  const plain = mirror.buildProfiles(
    [
      { text: 'Inbox', x: 10, y: 20, w: 50, h: 16 },
      { text: 'Three unread messages', x: 10, y: 60, w: 200, h: 16 },
    ],
    { app: 'Mail', width: 900, height: 600 }
  );
  assert.equal(mirror.detectPopup(plain), null);
});

test('five lanes exist, edits are clamped, and unknown lanes are refused', () => {
  mirror.ensureMirror();
  const state = mirror.mirrorState();
  assert.equal(state.lanes.length, 5);

  const out = mirror.setLane(3, { name: 'Invoices', project: 'Acme', progress: 240, status: 'running' });
  assert.equal(out.ok, true);
  assert.equal(out.lane.progress, 100);
  assert.equal(mirror.setLane(3, { status: 'invented' }).lane.status, 'running');
  assert.equal(mirror.setLane(9, { name: 'nope' }).ok, false);
});

test('a lane waits for a decision and only then continues', async () => {
  const approval = mirror.createApproval({ laneId: 2, question: 'Install the printer driver?', options: ['Install', 'Not now'] });
  assert.ok(approval);
  assert.equal(mirror.setLane(2, { status: 'waiting' }).lane.status, 'waiting');

  const waiting = mirror.waitApproval(approval.id, { timeoutMs: 5000 });
  const decided = mirror.decideApproval(approval.id, { decision: 'accept', choice: 'Install' });
  assert.equal(decided.ok, true);
  const result = await waiting;
  assert.equal(result.status, 'accepted');
  assert.equal(result.waited, false);
  assert.equal(mirror.setLane(2, { status: 'running' }).lane.status, 'running');

  assert.equal(mirror.decideApproval(approval.id, { decision: 'deny' }).ok, false);
});

test('a wait that expires reports still waiting, never yes', async () => {
  const approval = mirror.createApproval({ laneId: 1, question: 'Keep both files?' });
  const result = await mirror.waitApproval(approval.id, { timeoutMs: 1000 });
  assert.equal(result.status, 'pending');
  assert.equal(result.waited, true);
  assert.equal(result.approval.decision, undefined);
});

test('repeating a note raises its count instead of copying it', () => {
  mirror.addNote({ laneId: 4, text: 'Check the export folder' });
  const second = mirror.addNote({ laneId: 4, text: 'check the export folder' });
  assert.equal(second.repeated, true);
  assert.equal(second.note.count, 2);
  const notes = mirror.mirrorState().notes.filter((note) => note.laneId === 4);
  assert.equal(notes.length, 1);
});

test('extracted data is written inside the lane project, never outside it', () => {
  mirror.setLane(5, { name: 'Research', project: 'Quarterly/../../escape' });
  const out = mirror.saveExtract({ laneId: 5, name: 'elements', content: 'a,b\n1,2', kind: 'note' });
  assert.equal(out.ok, true);
  assert.ok(out.file.startsWith(path.join(TMP, 'library')));
  assert.ok(!out.file.split(path.sep).includes('..'));
  assert.equal(fs.readFileSync(out.file, 'utf8'), 'a,b\n1,2');
});

test('the deck is self-contained, escaped and reachable by name', () => {
  mirror.setLane(1, { name: 'Launch <checklist>', project: 'Atlas' });
  const out = mirror.buildDeck({ laneId: 1 });
  assert.equal(out.ok, true);
  assert.ok(out.slides.length >= 2);
  const html = mirror.readDeck(out.name);
  assert.ok(html.includes('Launch &lt;checklist&gt;'));
  assert.ok(!html.includes('<checklist>'));
  assert.ok(!/https?:\/\//.test(html), 'a deck must not depend on the network');
  assert.equal(mirror.readDeck('../../state.json'), null);
});

test('an OCR frame with a raw control character still parses', () => {
  // ConvertTo-Json escapes most control characters and not all: a stray ESC,
  // BEL or TAB in a recognised line arrives raw inside a JSON string, and
  // JSON.parse then refuses the whole frame. The repair escapes them instead.
  const raw =
    '{"ok":true,"width":800,"height":480,"lang":"en-US","lines":[' +
    '{"text":"Save\u001b changes","words":[{"text":"Save\u0007","x":1,"y":2,"w":3,"h":4}]},' +
    '{"text":"really \\"done\\" now","words":[]}]}';
  assert.throws(() => JSON.parse(raw), /control character/i, 'the raw output is what used to fail');

  const parsed = mirror.parseOcrJson(raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.width, 800);
  assert.equal(parsed.lines.length, 2);
  assert.equal(parsed.lines[0].text, 'Save\u001b changes');
  assert.equal(parsed.lines[0].words[0].text, 'Save\u0007');
  // The repair must not swallow an escaped quote next to it.
  assert.equal(parsed.lines[1].text, 'really "done" now');
});

test('trailing junk after the OCR object is cut off, not parsed into it', () => {
  const withJunk = '{"ok":true,"width":10,"height":10,"lines":[{"text":"Inbox","words":[]}]}\nPS C:\\Users\\Dan> echo done';
  assert.throws(() => JSON.parse(withJunk));
  assert.equal(mirror.parseOcrJson(withJunk).lines[0].text, 'Inbox');

  const cutOff = '{"ok":true,"width":10,"height":10,"lines":[{"text":"Inbox","words":[]}]}, "extra": {"half';
  assert.equal(mirror.parseOcrJson(cutOff).lines[0].text, 'Inbox');

  assert.throws(() => mirror.parseOcrJson('powershell: no output'), /no JSON object/);
});

test('a frame that is not an image is refused without touching OCR', async () => {
  const out = await mirror.ingestFrame({ dataUrl: 'not-an-image', app: 'x' });
  assert.equal(out.ok, false);
  assert.match(out.error, /data URL/);
});

test('a real screenshot reads into elements, and a dialog becomes an approval', { skip: process.platform !== 'win32' }, async () => {
  const shot = path.join(ROOT, 'data', 'app-window.png');
  if (!fs.existsSync(shot)) return;
  const dataUrl = `data:image/png;base64,${fs.readFileSync(shot).toString('base64')}`;
  const out = await mirror.ingestFrame({ dataUrl, app: 'probe-window', laneId: 2 });
  assert.equal(out.ok, true, out.error);
  assert.ok(out.width > 0 && out.height > 0);
  assert.ok(out.elements.length > 3, 'expected several elements from a real window');
  assert.ok(out.elements.some((element) => element.interactive), 'expected at least one control');
  assert.ok(out.elements.every((element) => element.key && element.role && element.text));
  const stored = mirror.mirrorState();
  assert.ok(stored.apps.some((app) => app.key === 'probe-window'));
  assert.ok(stored.profiles.some((bucket) => bucket.app === 'probe-window'));
  assert.ok(stored.stats.frames >= 1);
  assert.ok(stored.stats.ocrMs > 0);
});
