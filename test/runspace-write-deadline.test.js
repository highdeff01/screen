import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFrame } from '../server/runspace.js';

// A host that never drains a framed script leaves the write callback uncalled,
// so ask() must fail on its own deadline instead of waiting forever.
/** A framed script big enough to fill the pipe's buffering. */
function bigFrame(bytes) {
  const payload = Buffer.alloc(bytes, 0x61);
  const frame = Buffer.alloc(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

test('a write that never drains gives up on its own deadline', async () => {
  const socket = { write: () => true, destroy() {} };
  let tornDown = 0;
  const started = Date.now();
  try {
    await assert.rejects(
      () => writeFrame(socket, bigFrame(16 * 1024 * 1024), 400, () => { tornDown += 1; }),
      /did not accept its script in 400 ms/,
      'the write must not wait on a host that never reads'
    );
    const elapsed = Date.now() - started;
    assert.equal(tornDown, 1, 'the deadline tears the host down through onTimeout');
    assert.ok(elapsed < 5000, `the write is bounded, gave up after ${elapsed} ms`);
  } finally {
    socket.destroy();
  }
});

test('a drained write resolves and calls no timeout hook', async () => {
  const socket = { write: (_frame, done) => { queueMicrotask(done); return true; }, destroy() {} };
  let tornDown = 0;
  const started = Date.now();
  try {
    await writeFrame(socket, bigFrame(4096), 2000, () => { tornDown += 1; });
    assert.equal(tornDown, 0, 'a write the host drained must not call onTimeout');
    assert.ok(Date.now() - started < 2000, 'a drained write resolves at once');
  } finally {
    socket.destroy();
  }
});
