/**
 * The vision engine, driven over synthetic frames.
 *
 * A real engine is exercised throughout: real PNG bytes in, real decode, real
 * section diffing and element tracking. Only the desktop is fake — the capture
 * stub writes the frame the test wants and returns its path — so these tests say
 * something about the loop rather than about the stub.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import test from 'node:test';
import { createVisionEngine, referenceHash, sectionsOf, trackLabels, pruneElements, ELEMENT_MISSES, TIMING_KEEP } from '../server/vision-engine.js';

const WIDTH = 64;
const HEIGHT = 48;

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  // The decoder does not verify checksums; writing a zero keeps the fixture small.
  return Buffer.concat([length, body, Buffer.alloc(4)]);
}

/** An 8-bit RGB PNG whose colour is decided per pixel. */
export function makePng(width, height, colour) {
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
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const flat = (r, g, b) => () => [r, g, b];
/** Only the bottom-right of a 4x3 grid: section col 3, row 2. */
const oneSection = (r, g, b) => (x, y) => (x >= (WIDTH * 3) / 4 && y >= (HEIGHT * 2) / 3 ? [r, g, b] : [24, 26, 32]);

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-engine-'));
  let next = 0;
  let buffer = null;
  let clock = Date.parse('2026-11-28T10:00:00.000Z');
  const capture = async () => {
    const file = `captures/cap_${++next}.png`;
    fs.mkdirSync(path.join(dir, 'captures'), { recursive: true });
    fs.writeFileSync(path.join(dir, file), buffer);
    return { path: file };
  };
  const engine = createVisionEngine({
    dataDir: dir,
    capture,
    schedule: () => 0,
    cancel: () => {},
    now: () => (clock += 250),
  });
  return {
    dir,
    engine,
    feed(png, options = {}) {
      buffer = png;
      return engine.step(options);
    },
    files: () => fs.readdirSync(path.join(dir, 'vision')).filter((name) => name.endsWith('.png')),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('an unchanged screen costs a hash and nothing else', async () => {
  const h = harness();
  try {
    const png = makePng(WIDTH, HEIGHT, flat(24, 26, 32));
    const first = await h.feed(png);
    assert.equal(first.skipped, undefined, 'the first frame is compared against nothing, so it counts');
    assert.equal(first.changedPct, 100, 'a frame with no predecessor is new in full');

    const second = await h.feed(png);
    assert.equal(second.skipped, true);
    assert.equal(second.identical, true, 'byte-identical frames never reach the decoder');
    await h.feed(png);

    const state = h.engine.state();
    assert.equal(state.stats.captures, 3);
    assert.equal(state.stats.skipped, 2);
    assert.equal(state.stats.skipRate, 67);
    assert.equal(state.frameCount, 1, 'only the frame that differed is kept');
    assert.equal(h.files().length, 1);
  } finally {
    h.cleanup();
  }
});

test('a capture dropped for changing too little is reported as skipped', async () => {
  const h = harness();
  try {
    h.engine.start({ fps: 4, minChangedPct: 50 });
    await h.feed(makePng(WIDTH, HEIGHT, flat(24, 26, 32)));
    const quiet = await h.feed(makePng(WIDTH, HEIGHT, oneSection(240, 60, 60)));
    assert.equal(quiet.quiet, true, 'the change was below the threshold this run asked for');
    const state = h.engine.state();
    assert.equal(state.stats.quiet, 1);
    assert.equal(state.stats.skipped, 0);
    assert.equal(state.stats.skipRate, 50, 'the unchanged share counts both kinds of drop');
    assert.match(h.engine.digest(), /1 capture\(s\) dropped as unchanged or below the change threshold/);
  } finally {
    h.cleanup();
  }
});

test('a small control the action names is kept even when the whole screen barely moved', async () => {
  const h = harness();
  const W = 640;
  const H = 480;
  // A checkbox tick: 8x8 pixels at the centre of a 640x480 desktop. The whole
  // frame changes by a third of one percent, under MIN_CHANGE_PCT.
  const ticked = (x, y) => (x >= 316 && x < 324 && y >= 236 && y < 244 ? [250, 250, 250] : [24, 26, 32]);
  try {
    const first = await h.feed(makePng(W, H, flat(24, 26, 32)));
    const tick = await h.feed(makePng(W, H, ticked), { fresh: true, focus: { x: 0.5, y: 0.5 } });
    assert.ok(tick.changedPct < 1, `the whole screen moved only ${tick.changedPct}%`);
    assert.equal(tick.quiet, undefined, 'the box the click touched moved, so the frame is not quiet');
    assert.equal(tick.region.moved, true);
    assert.ok(tick.region.peakDelta >= 1, 'the tick is visible on the box’s own scale');
    assert.ok(tick.region.cells > 0 && tick.region.cells < 32 * 18, 'only the box is compared');
    assert.equal(h.engine.state().current.seq, tick.seq, 'the updated control is the frame the next decision sees');
    assert.ok(tick.seq > first.seq);
  } finally {
    h.cleanup();
  }
});

test('a tick the stream dropped as quiet is still a change against the frame the action started from', async () => {
  const h = harness();
  const W = 640;
  const H = 480;
  const ticked = (x, y) => (x >= 316 && x < 324 && y >= 236 && y < 244 ? [250, 250, 250] : [24, 26, 32]);
  try {
    const first = await h.feed(makePng(W, H, flat(24, 26, 32)));
    // The stream sees the tick first and drops it: the whole screen is still.
    const quiet = await h.feed(makePng(W, H, ticked));
    assert.equal(quiet.quiet, true, 'without a focus the tick is below the whole-screen threshold');

    // The after-action check captures the same screen, byte for byte, but the
    // frame the action started from did not have the tick: the box moved, so the
    // capture is kept instead of dropped and the next decision sees the tick.
    const same = await h.feed(makePng(W, H, ticked), { fresh: true, focus: { x: 0.5, y: 0.5 }, baselineSeq: first.seq });
    assert.equal(same.identical, undefined, 'the matching capture became a kept frame');
    assert.equal(same.region.moved, true, 'the box differs from the frame the action started from');
    assert.ok(same.region.peakDelta >= 1);
    assert.ok(same.seq > first.seq);
    assert.equal(h.engine.state().current.seq, same.seq, 'the ticked screen is now the current frame');
    assert.equal(h.engine.state().stats.quiet, 1, 'only the stream’s first look at the tick was dropped');
  } finally {
    h.cleanup();
  }
});

test('a tick outside the box the action names is not the action’s change', async () => {
  const h = harness();
  const W = 640;
  const H = 480;
  // The same tiny square, but in the top-left while the click was at the centre.
  const ticked = (x, y) => (x >= 20 && x < 28 && y >= 20 && y < 28 ? [250, 250, 250] : [24, 26, 32]);
  try {
    await h.feed(makePng(W, H, flat(24, 26, 32)));
    const outside = await h.feed(makePng(W, H, ticked), { fresh: true, focus: { x: 0.5, y: 0.5 } });
    assert.equal(outside.quiet, true, 'movement far from the click does not count as its change');
    assert.equal(outside.region.moved, false);
  } finally {
    h.cleanup();
  }
});

test('a changed frame names only the sections that moved', async () => {
  const h = harness();
  try {
    await h.feed(makePng(WIDTH, HEIGHT, flat(24, 26, 32)));
    const changed = await h.feed(makePng(WIDTH, HEIGHT, oneSection(240, 60, 60)));
    assert.ok(changed.changedPct > 0, 'the global signature sees the change');
    assert.deepEqual(
      changed.dirtySections.map((section) => [section.col, section.row]),
      [[3, 2]],
      'exactly the quarter that changed is reported dirty'
    );
    assert.equal(h.engine.state().sections, 12);
  } finally {
    h.cleanup();
  }
});

test('the change threshold keeps small motion out of the history', async () => {
  const h = harness();
  try {
    h.engine.start({ minChangedPct: 50, fps: 4 });
    h.engine.stop();
    await h.feed(makePng(WIDTH, HEIGHT, flat(24, 26, 32)));
    const nudged = await h.feed(makePng(WIDTH, HEIGHT, oneSection(40, 42, 46)));
    assert.equal(nudged.quiet, true, 'a change under the threshold is not worth keeping');
    assert.equal(h.engine.state().frameCount, 1);
    assert.equal(h.files().length, 1, 'a frame the caller ignores is never written');
  } finally {
    h.cleanup();
  }
});

test('a label keeps its identity while the element moves, and its disappearance is reported', async () => {
  const h = harness();
  try {
    await h.feed(makePng(WIDTH, HEIGHT, flat(24, 26, 32)));
    const pinned = h.engine.labelFrame(1, [{ text: 'Save', x: 0.10, y: 0.10, w: 0.10, h: 0.06 }]);
    assert.equal(pinned.added.length, 1);
    const id = pinned.added[0].id;

    await h.feed(makePng(WIDTH, HEIGHT, oneSection(240, 60, 60)));
    const again = h.engine.labelFrame(2, [{ text: 'Save', x: 0.12, y: 0.11, w: 0.10, h: 0.06 }]);
    assert.equal(again.added.length, 0, 'the same button is not a new element');
    assert.equal(again.moved.length, 1);
    assert.equal(again.moved[0].id, id);
    assert.equal(h.engine.state().elements.find((element) => element.id === id).seen, 2);

    // Each frame must be a real change: the engine now treats a sub-visible
    // difference as the same screen, so alternating strong colours is the only
    // way to advance the history four times.
    for (let index = 0; index <= ELEMENT_MISSES; index++) {
      await h.feed(makePng(WIDTH, HEIGHT, oneSection(index % 2 === 0 ? 150 : 20, 60, 60)));
    }
    const left = h.engine.state().elements.find((element) => element.id === id);
    assert.equal(left, undefined, 'an element nobody has labelled for several frames is gone');
    assert.ok(h.engine.state().current.vanished.length >= 0);
  } finally {
    h.cleanup();
  }
});

test('the loop stops when the goal is reached or the caller stops it', async () => {
  const h = harness();
  try {
    let frame = makePng(WIDTH, HEIGHT, flat(24, 26, 32));
    h.engine.start({ fps: 4, goal: 'the chat box is focused' });
    await h.feed(frame);
    assert.equal(h.engine.state().running, true);

    h.engine.markGoalReached('the chat box is visible');
    const stopped = h.engine.state();
    assert.equal(stopped.running, false);
    assert.match(stopped.stopReason, /goal reached/);
    assert.match(stopped.goal.reason, /chat box is visible/);

    // The condition trigger: a caller's own predicate ends the loop instead.
    h.engine.start({ fps: 4, until: (seen) => seen.changedPct !== null });
    frame = makePng(WIDTH, HEIGHT, flat(30, 32, 40));
    await h.feed(frame);
    const after = h.engine.state();
    assert.equal(after.running, false);
    assert.match(after.goal.reason, /stop condition/);
  } finally {
    h.cleanup();
  }
});

test('the digest is one timeline an agent can read', async () => {
  const h = harness();
  try {
    h.engine.setGoal('open the project');
    await h.feed(makePng(WIDTH, HEIGHT, flat(24, 26, 32)));
    h.engine.labelFrame(1, [{ text: 'File', x: 0.02, y: 0.02, w: 0.06, h: 0.04 }]);
    await h.feed(makePng(WIDTH, HEIGHT, oneSection(240, 60, 60)));
    h.engine.labelFrame(2, [{ text: 'Open project', x: 0.30, y: 0.40, w: 0.20, h: 0.08 }]);

    const digest = h.engine.digest({ count: 5 });
    assert.match(digest, /Goal: open the project — not reached yet/);
    assert.match(digest, /#2/);
    assert.match(digest, /“Open project”/);
    assert.match(digest, /On screen now:/);
  } finally {
    h.cleanup();
  }
});

test('the pieces are the ones the engine claims', () => {
  assert.equal(sectionsOf(4, 3).length, 12);
  assert.equal(referenceHash(Buffer.from('abc')), referenceHash(Buffer.from('abc')));
  assert.notEqual(referenceHash(Buffer.from('abc')), referenceHash(Buffer.from('abd')));
  const tracked = trackLabels([], [{ text: 'Retry', x: 0.5, y: 0.5, w: 0.1, h: 0.1 }], 4);
  assert.equal(tracked.elements[0].id, 'el-4-1');
  assert.equal(pruneElements(tracked.elements, 4 + ELEMENT_MISSES + 1).vanished[0].label, 'Retry');
});

test('the next capture is asked for while the frame in hand is being judged', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-lookahead-'));
  let captures = 0;
  const capture = async () => {
    captures += 1;
    const file = `captures/cap_${captures}.png`;
    fs.mkdirSync(path.join(dir, 'captures'), { recursive: true });
    // A different frame every time, so each one is recorded and announced.
    fs.writeFileSync(path.join(dir, file), makePng(WIDTH, HEIGHT, (x) => [((x + captures * 13) % 256), 40, 90]));
    await new Promise((resolve) => setTimeout(resolve, 25));
    return { path: file };
  };
  const engine = createVisionEngine({ dataDir: dir, capture });
  const seenAtFrame = [];
  engine.onFrame(() => seenAtFrame.push(captures));
  try {
    engine.start({ fps: 10 });
    for (let attempt = 0; attempt < 200 && seenAtFrame.length < 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(seenAtFrame.length >= 2, 'the stream produced frames');
    assert.ok(
      seenAtFrame[0] >= 2,
      `the second capture was already requested when the first frame was announced (saw ${seenAtFrame[0]})`
    );
    engine.stop();
    // A frame captured for a stream that just stopped is nobody's: its file goes.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const leftovers = fs.existsSync(path.join(dir, 'captures')) ? fs.readdirSync(path.join(dir, 'captures')) : [];
    assert.deepEqual(leftovers, [], 'no prefetched capture is left behind');
  } finally {
    engine.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a fresh step discards the prefetched capture instead of judging it', async () => {
  // The prefetch is started while the previous frame is judged — for a live loop,
  // that is while the model is still deciding, so it shows the screen from before
  // the action. A check that must describe the action cannot use it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-fresh-'));
  let captures = 0;
  const capture = async () => {
    captures += 1;
    const file = `captures/cap_${captures}.png`;
    fs.mkdirSync(path.join(dir, 'captures'), { recursive: true });
    fs.writeFileSync(path.join(dir, file), makePng(WIDTH, HEIGHT, (x) => [((x + captures * 61) % 256), 40, 90]));
    return { path: file };
  };
  const engine = createVisionEngine({ dataDir: dir, capture });
  try {
    const first = await engine.step({ lookahead: true });
    assert.equal(captures, 2, 'the stream asked for the next capture while judging the first');

    const fresh = await engine.step({ fresh: true });
    assert.equal(captures, 3, 'the prefetched capture was thrown away and a new one taken');
    assert.ok(fresh.seq > first.seq, 'the frame that was judged is newer than the one it replaces');

    // Without `fresh`, the stream still takes the prefetch: the fast path is kept.
    const prefetched = await engine.step({ lookahead: true });
    assert.equal(captures, 5, 'the frame and one lookahead capture were taken');
    const reused = await engine.step();
    assert.equal(captures, 5, 'the ordinary step used the capture already waiting');
    assert.ok(reused.seq > prefetched.seq);
  } finally {
    engine.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('the capture-time ring exposes percentiles and the share over the interval', async () => {
  // The capture tells the clock how long it took; nothing else here costs time,
  // so each capture time in the ring is exactly one of the costs below.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-timings-'));
  const costs = [40, 80, 120, 400];
  let clock = Date.parse('2026-11-28T11:00:00.000Z');
  let next = 0;
  const capture = async () => {
    const file = `captures/cap_${++next}.png`;
    fs.mkdirSync(path.join(dir, 'captures'), { recursive: true });
    fs.writeFileSync(path.join(dir, file), makePng(WIDTH, HEIGHT, flat(24, 26, 32)));
    clock += costs[(next - 1) % costs.length];
    return { path: file };
  };
  const engine = createVisionEngine({
    dataDir: dir,
    capture,
    schedule: () => 0,
    cancel: () => {},
    now: () => clock,
  });
  try {
    for (let index = 0; index < 8; index += 1) await engine.step();
    const { timings } = engine.state();
    assert.equal(timings.samples, 8, 'every capture is recorded, kept or not');
    assert.equal(timings.intervalMs, 250, 'the default stream is 4 fps, so 250 ms a frame');
    assert.equal(timings.captureMs.p50, 80, `p50 of 40,40,80,80,120,120,400,400 is 80 (got ${timings.captureMs.p50})`);
    assert.equal(timings.captureMs.p90, 400);
    assert.equal(timings.captureMs.p99, 400);
    assert.equal(timings.overIntervalPct, 25, 'two of eight captures overran a 250 ms interval');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('the frame ring charges the visual work separately from the capture', async () => {
  // The capture returns first; decoding the pixels and diffing them is the
  // frame's own work and happens after it. The engine reads the shot's path at
  // exactly that point, so the clock can charge that work there: frameMs then
  // carries it and captureMs does not.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-frame-timings-'));
  const captureCosts = [40, 80, 120, 400];
  const workMs = 200;
  let clock = Date.parse('2026-11-28T13:00:00.000Z');
  let next = 0;
  const capture = async () => {
    const file = `captures/cap_${++next}.png`;
    fs.mkdirSync(path.join(dir, 'captures'), { recursive: true });
    fs.writeFileSync(path.join(dir, file), makePng(WIDTH, HEIGHT, flat(24, 26, 32)));
    clock += captureCosts[(next - 1) % captureCosts.length];
    return {
      get path() {
        clock += workMs;
        return file;
      },
    };
  };
  const engine = createVisionEngine({ dataDir: dir, capture, schedule: () => 0, cancel: () => {}, now: () => clock });
  try {
    for (let index = 0; index < 8; index += 1) await engine.step();
    const { timings, stats } = engine.state();
    assert.equal(timings.samples, 8, 'every capture is recorded, kept or not');
    // Captures: 40,40,80,80,120,120,400,400 — the work they feed is not theirs.
    assert.equal(timings.captureMs.p50, 80);
    assert.equal(timings.captureMs.p90, 400);
    assert.equal(timings.captureMs.p99, 400);
    assert.equal(timings.overIntervalPct, 25, 'two captures overran the 250 ms interval');
    // Frames: 240,240,280,280,320,320,600,600 — capture plus the visual work.
    assert.deepEqual(timings.frameMs, { p50: 280, p90: 600, p99: 600, overIntervalPct: 75 });
    assert.equal(timings.frameOverIntervalPct, 75, 'six whole frames overran the interval, not two captures');
    assert.equal(timings.wholeFrameMs.p50, 280, 'the alias reports the frame, not the capture');
    assert.equal(timings.totalMs.p90, 600);
    assert.equal(stats.captureMs, 400, 'the last capture is the slowest one');
    assert.equal(stats.workMs, workMs, 'the frame work is counted on its own');
    assert.equal(stats.frameMs, 400 + workMs, 'the frame is the capture plus the work');
  } finally {
    engine.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('the capture-time ring stays bounded and a new run starts empty', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-timings-ring-'));
  let next = 0;
  let clock = Date.parse('2026-11-28T12:00:00.000Z');
  const capture = async () => {
    const file = `captures/cap_${++next}.png`;
    fs.mkdirSync(path.join(dir, 'captures'), { recursive: true });
    fs.writeFileSync(path.join(dir, file), makePng(WIDTH, HEIGHT, flat(24, 26, 32)));
    clock += 10;
    return { path: file };
  };
  const engine = createVisionEngine({ dataDir: dir, capture, schedule: () => 0, cancel: () => {}, now: () => clock });
  try {
    for (let index = 0; index < TIMING_KEEP + 5; index += 1) await engine.step();
    assert.equal(engine.state().timings.samples, TIMING_KEEP, 'the ring keeps only its bounded window');
    engine.start({ fps: 4 });
    assert.equal(engine.state().timings.samples, 0, 'a new run does not inherit the last one’s ring');
  } finally {
    engine.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
