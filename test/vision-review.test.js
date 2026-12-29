/**
 * The labelling agent, over real frames and a stubbed model.
 *
 * The engine, the PNG, the frame ring and the label tracking are real; only the
 * model call is a stub, so these tests say what the reviewer does with an answer
 * rather than whether a particular endpoint is up.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import test from 'node:test';
import { createVisionEngine } from '../server/vision-engine.js';
import { createVisionReviewer, cleanLabels, cleanNext, reviewPrompt, MAX_LABELS } from '../server/vision-review.js';

const WIDTH = 64;
const HEIGHT = 48;

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  return Buffer.concat([length, body, Buffer.alloc(4)]);
}

/** An 8-bit RGB PNG whose colour is decided per pixel. */
function makePng(width, height, colour) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = colour(x, y);
      const at = y * (stride + 1) + 1 + x * 3;
      raw[at] = r;
      raw[at + 1] = g;
      raw[at + 2] = b;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const flat = (r, g, b) => () => [r, g, b];

async function waitFor(predicate, timeout = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('timed out waiting for the reviewer');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function harness(ask, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-review-'));
  let next = 0;
  let buffer = makePng(WIDTH, HEIGHT, flat(20, 22, 28));
  const capture = async () => {
    const file = `captures/cap_${++next}.png`;
    fs.mkdirSync(path.join(dir, 'captures'), { recursive: true });
    fs.writeFileSync(path.join(dir, file), buffer);
    return { path: file };
  };
  const engine = createVisionEngine({ dataDir: dir, capture, schedule: () => 0, cancel: () => {} });
  const reviewer = createVisionReviewer({ engine, dataDir: dir, ask, log: () => {}, minGapMs: 0, ...options });
  return {
    dir,
    engine,
    reviewer,
    feed(png) {
      buffer = png;
      return engine.step();
    },
    cleanup() {
      reviewer.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('labels are clamped, de-duplicated and capped', () => {
  const labels = cleanLabels([
    { text: '  Save  ', x: 1.4, y: -0.2, w: 0.2, h: 0.1 },
    { text: 'save', x: 0.1, y: 0.1 },
    { text: '', x: 0.5, y: 0.5 },
    { label: 'Export', kind: 'arrow', x: 0.3, y: 0.4, w: 0.1, h: 0.05 },
    { name: 'Cancel', kind: 'circle', x: 0.2, y: 0.2 },
    null,
  ]);
  assert.equal(labels.length, 3, 'empty text and a duplicate name are dropped');
  assert.deepEqual(labels[0], { text: 'Save', kind: 'box', x: 1, y: 0, w: 0.2, h: 0.1 });
  assert.equal(labels[1].kind, 'arrow');
  assert.equal(labels[2].kind, 'box', 'an unknown kind falls back to a box');

  const many = cleanLabels(Array.from({ length: 40 }, (_, index) => ({ text: `Control ${index}`, x: 0, y: 0 })));
  assert.equal(many.length, MAX_LABELS);
});

test('the prompt asks for labels, keeps the goal and the timeline', () => {
  const [system, user] = reviewPrompt({
    goal: 'Export the report',
    digest: 'Vision engine — frame #3 changed 12%',
    frame: { seq: 3, changedPct: 12, dirtySections: [{ col: 1, row: 1 }] },
  });
  assert.match(system.content, /JSON only/);
  assert.match(system.content, /"labels"/);
  assert.match(user.content, /Goal: Export the report/);
  assert.match(user.content, /Frame #3, 12% of the screen changed, 1 section\(s\) moved/);
  assert.match(user.content, /Recent timeline:/);
});

test('a reviewed frame comes back labelled and tracked', async () => {
  const calls = [];
  const ask = async (messages, options) => {
    calls.push({ messages, options });
    return {
      ok: true,
      ms: 120,
      content:
        '```json\n{"labels":[{"text":" Save ","kind":"box","x":0.7,"y":0.1,"w":0.1,"h":0.05},{"text":"Export","x":0.4,"y":0.6,"w":0.2,"h":0.05}],"summary":"The export dialog is open.","next":"Click Save"}\n```',
    };
  };
  const h = harness(ask);
  try {
    await h.feed(makePng(WIDTH, HEIGHT, flat(20, 22, 28)));
    const entry = await h.reviewer.reviewNow();
    assert.equal(entry.seq, 1);
    assert.equal(entry.summary, 'The export dialog is open.');
    assert.equal(entry.next, 'Click Save');
    assert.deepEqual(entry.labels, ['Save', 'Export']);
    assert.equal(entry.tracked, true);
    assert.equal(entry.ms, 120);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.images.length, 1, 'the frame itself is sent');
    assert.ok(calls[0].options.images[0].length > 50, 'the image is a base64 PNG, not an empty string');
    assert.match(calls[0].messages.at(-1).content, /Frame #1/);

    const engine = h.engine.state();
    assert.equal(engine.elements.length, 2, 'both labels became tracked elements');
    assert.ok(engine.current.labels.some((label) => label.text === 'Save'));

    const review = h.reviewer.state();
    assert.equal(review.calls, 1);
    assert.equal(review.labels, 2);
    assert.equal(review.errors, 0);
    assert.equal(review.lastError, '');
    assert.equal(review.history.length, 1);
  } finally {
    h.cleanup();
  }
});

test('a failed call is recorded, not thrown, and the stream keeps its pixels', async () => {
  const h = harness(async () => ({ ok: false, error: 'Endpoint 500: no model' }));
  try {
    await h.feed(makePng(WIDTH, HEIGHT, flat(20, 22, 28)));
    await assert.rejects(h.reviewer.reviewNow(), /no model/);
    const review = h.reviewer.state();
    assert.equal(review.errors, 1);
    assert.match(review.lastError, /no model/);
    assert.equal(review.labels, 0);
    assert.equal(review.lastReview, null);
    assert.equal(h.engine.state().elements.length, 0);
    assert.equal(h.engine.state().frameCount, 1, 'the frame was kept even though its reading failed');
  } finally {
    h.cleanup();
  }
});

test('a new frame triggers one review, and the gap defers the next', async () => {
  let clockValue = 1_000_000;
  const calls = [];
  const ask = async () => {
    calls.push(1);
    return { ok: true, content: '{"labels":[],"summary":"ok","next":""}' };
  };
  const h = harness(ask, { minGapMs: 5000, clock: () => clockValue });
  try {
    await h.feed(makePng(WIDTH, HEIGHT, flat(20, 22, 28)));
    h.reviewer.start();
    await waitFor(() => calls.length === 1);
    // The gap is measured from when the call settles, so wait for it before the
    // clock moves: a frame fed mid-call is refused by the in-flight rule instead
    // of being deferred, which is a different fact and a race in the test.
    await waitFor(() => h.reviewer.state().busy === false);

    clockValue += 1000;
    await h.feed(makePng(WIDTH, HEIGHT, (x) => (x > WIDTH / 2 ? [200, 40, 40] : [20, 22, 28])));
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(calls.length, 1, 'a frame inside the gap is not sent');
    assert.ok(h.reviewer.state().deferred >= 1);
    assert.equal(h.engine.state().frameCount, 2);

    clockValue += 5000;
    await h.feed(makePng(WIDTH, HEIGHT, (x, y) => (y > HEIGHT / 2 ? [30, 160, 60] : [20, 22, 28])));
    // The review is counted when it finishes, not when the call is entered.
    await waitFor(() => h.reviewer.state().calls === 2);
    assert.equal(h.reviewer.state().calls, 2);
    assert.equal(h.reviewer.state().lastReview.seq, 3);
  } finally {
    h.cleanup();
  }
});

test('the newest frame that changed during a call is read when it settles', async () => {
  let release;
  const calls = [];
  const ask = async (messages, options) => {
    calls.push({ messages, options });
    if (calls.length === 1) {
      return new Promise((resolve) => {
        release = () => resolve({ ok: true, content: '{"labels":[],"summary":"first frame","next":""}' });
      });
    }
    return { ok: true, content: '{"labels":[],"summary":"newest frame","next":""}' };
  };
  const h = harness(ask);
  try {
    const first = makePng(WIDTH, HEIGHT, flat(20, 22, 28));
    const second = makePng(WIDTH, HEIGHT, (x) => (x > WIDTH / 2 ? [200, 40, 40] : [20, 22, 28]));
    const third = makePng(WIDTH, HEIGHT, (x, y) => (y > HEIGHT / 2 ? [30, 160, 60] : [20, 22, 28]));
    await h.feed(first);
    h.reviewer.start();
    await waitFor(() => calls.length === 1 && typeof release === 'function');

    // Both arrive while the first call is still in flight.
    await h.feed(second);
    await h.feed(third);
    assert.equal(calls.length, 1, 'a frame that changes mid-call does not join the call in flight');
    assert.ok(h.reviewer.state().busy, 'the first review is still running');

    release();
    await waitFor(() => h.reviewer.state().calls === 2);
    assert.equal(h.reviewer.state().lastReview.seq, 3, 'the newest changed frame is the one read next');
    assert.match(String(calls[1].messages.at(-1).content), /Frame #3/, 'the trailing read is told which frame it is');
    assert.equal(calls[1].options.images.at(-1), third.toString('base64'), 'and it is the newest frame, not the first or second');
  } finally {
    h.cleanup();
  }
});

test('a failed call does not chase the frames that changed during it', async () => {
  let release;
  const calls = [];
  const ask = async () => {
    calls.push(1);
    if (calls.length === 1) return new Promise((resolve) => { release = () => resolve({ ok: false, error: 'Endpoint 500: no model' }); });
    return { ok: true, content: '{"labels":[],"summary":"read","next":""}' };
  };
  const h = harness(ask);
  try {
    await h.feed(makePng(WIDTH, HEIGHT, flat(20, 22, 28)));
    h.reviewer.start();
    await waitFor(() => calls.length === 1 && typeof release === 'function');
    await h.feed(makePng(WIDTH, HEIGHT, (x) => (x > WIDTH / 2 ? [200, 40, 40] : [20, 22, 28])));
    release();
    await waitFor(() => h.reviewer.state().busy === false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls.length, 1, 'a refusing endpoint is not asked again for a frame that changed during its failure');
    assert.equal(h.reviewer.state().errors, 1);
  } finally {
    h.cleanup();
  }
});

test('a review sends the previous frame beside the current one and says which is which', async () => {
  const calls = [];
  const ask = async (messages, options) => {
    calls.push({ messages, options });
    return { ok: true, content: '{"labels":[],"summary":"the dialog opened","next":""}' };
  };
  const h = harness(ask);
  try {
    const firstFrame = makePng(WIDTH, HEIGHT, flat(20, 22, 28));
    const secondFrame = makePng(WIDTH, HEIGHT, (x) => (x > WIDTH / 2 ? [200, 40, 40] : [20, 22, 28]));
    await h.feed(firstFrame);
    await h.reviewer.reviewNow();
    await h.feed(secondFrame);
    await h.reviewer.reviewNow();

    assert.equal(calls.length, 2);
    assert.equal(calls[0].options.images.length, 1, 'the first frame has no earlier frame to pair with');
    assert.equal(calls[1].options.images.length, 2, 'the previous frame is sent with the current one');
    assert.equal(calls[1].options.images[0], firstFrame.toString('base64'), 'the previous frame is the first image');
    assert.equal(calls[1].options.images[1], secondFrame.toString('base64'), 'the current frame is the second image');
    const prompt = String(calls[1].messages.at(-1).content);
    assert.match(prompt, /The first image is frame #1, the frame before this one/);
    assert.match(prompt, /the second image is frame #2, the one to label/);
    assert.match(String(calls[1].messages[0].content), /one or two screenshots/);
  } finally {
    h.cleanup();
  }
});

test('an endpoint that refuses two images still reads the current frame', async () => {
  const calls = [];
  const ask = async (messages, options) => {
    calls.push({ messages, options });
    if (options.images.length > 1) return { ok: false, error: 'only one image per request' };
    return { ok: true, content: '{"labels":[],"summary":"one frame read","next":""}' };
  };
  const h = harness(ask);
  try {
    await h.feed(makePng(WIDTH, HEIGHT, flat(20, 22, 28)));
    await h.reviewer.reviewNow();
    const secondFrame = makePng(WIDTH, HEIGHT, (x) => (x > WIDTH / 2 ? [200, 40, 40] : [20, 22, 28]));
    await h.feed(secondFrame);
    const entry = await h.reviewer.reviewNow();

    assert.equal(entry.summary, 'one frame read', 'the reading survives the refused pair');
    assert.equal(calls.length, 3, 'the pair was tried once and then the single frame');
    assert.equal(calls[1].options.images.length, 2);
    assert.equal(calls[2].options.images.length, 1, 'the retry sends the current frame alone');
    assert.equal(calls[2].options.images[0], secondFrame.toString('base64'), 'and it is the frame being read');
    assert.doesNotMatch(String(calls[2].messages.at(-1).content), /The first image is frame/, 'the pair line is dropped too');
    assert.match(String(calls[1].messages.at(-1).content), /The first image is frame #1/);
  } finally {
    h.cleanup();
  }
});

test('the review prompt carries the last readings without repeating the frame being read', () => {
  const [, user] = reviewPrompt({
    frame: { seq: 5, changedPct: 4 },
    readings: [
      { seq: 5, summary: 'the same frame again' },
      { seq: 4, summary: 'a dialog was open' },
      { seq: 3, summary: 'a menu was open' },
      { seq: 2, summary: 'a toolbar was open' },
      { seq: 1, summary: 'an older screen' },
    ],
  });
  assert.match(
    user.content,
    /Earlier readings — frame #4: a dialog was open; frame #3: a menu was open; frame #2: a toolbar was open\./
  );
  assert.doesNotMatch(user.content, /the same frame again/, 'the frame being read is not repeated as history');
  assert.doesNotMatch(user.content, /an older screen/, 'the last three readings are the recent few');
});

test('cleanNext rejects placeholder and instruction-like next actions', () => {
  assert.equal(cleanNext('Click Save'), 'Click Save');
  assert.equal(cleanNext(''), '');
  assert.equal(cleanNext('the single next action the goal implies, or an empty string'), '');
  assert.equal(cleanNext('The single next action the goal implies'), '');
  assert.equal(cleanNext('reply with JSON only'), '');
});

test('a reviewed frame drops a placeholder next action', async () => {
  const ask = async () => ({
    ok: true,
    ms: 10,
    content: '{"labels":[],"summary":"ok","next":"the single next action the goal implies, or an empty string"}',
  });
  const h = harness(ask);
  try {
    await h.feed(makePng(WIDTH, HEIGHT, flat(20, 22, 28)));
    const entry = await h.reviewer.reviewNow();
    assert.equal(entry.next, '', 'a placeholder next action is not forwarded');
  } finally {
    h.cleanup();
  }
});
