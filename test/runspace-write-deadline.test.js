import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { writeFrame } from '../server/runspace.js';

// The host answers a write only once it reads the pipe. A host that stalls
// before reading leaves the write callback uncalled, so ask() used to wait on
// it forever (the 180 s hang) instead of failing and starting a fresh host.
// The pipe is used rather than a socket because a loopback TCP write callback
// returns at once; only a pipe the reader never drains can stall one.
const windowsOnly = { skip: process.platform !== 'win32' && 'named pipes are Windows only' };

let counter = 0;

function pipeName(label) {
  counter += 1;
  return `\\\\.\\pipe\\sightline-test-${process.pid}-${label}-${counter}-${Date.now().toString(36)}`;
}

/** A named pipe whose connections are accepted and never read. */
function stalledPipe(name) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(() => {
      // The host that never reads: no 'data' listener is ever attached.
    });
    server.once('error', reject);
    server.listen(name, () => resolve(server));
  });
}

/** A named pipe that drains whatever is written. */
function drainingPipe(name) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on('data', () => {});
      socket.on('error', () => {});
    });
    server.once('error', reject);
    server.listen(name, () => resolve(server));
  });
}

async function connect(name) {
  const socket = net.connect(name);
  socket.on('error', () => {});
  await once(socket, 'connect');
  return socket;
}

/** Stop listening; a server whose pipe was never read may not end, so this is not awaited. */
function close(server) {
  try {
    server.close();
  } catch {
    // already closed
  }
}

/** A framed script big enough to fill the pipe's buffering. */
function bigFrame(bytes) {
  const payload = Buffer.alloc(bytes, 0x61);
  const frame = Buffer.alloc(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

test('a write to a stalled runspace pipe gives up on its own deadline', windowsOnly, async () => {
  const name = pipeName('stalled');
  const server = await stalledPipe(name);
  const socket = await connect(name);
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
    close(server);
  }
});

test('a write to a draining runspace pipe resolves and calls no timeout hook', windowsOnly, async () => {
  const name = pipeName('drained');
  const server = await drainingPipe(name);
  const socket = await connect(name);
  let tornDown = 0;
  const started = Date.now();
  try {
    await writeFrame(socket, bigFrame(4096), 2000, () => { tornDown += 1; });
    assert.equal(tornDown, 0, 'a write the host drained must not call onTimeout');
    assert.ok(Date.now() - started < 2000, 'a drained write resolves at once');
  } finally {
    socket.destroy();
    close(server);
  }
});
