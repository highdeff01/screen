import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { removeTempTree } from './support/temp-cleanup.js';
import { loopbackAvailable } from './support/loopback.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The model server the console talks to: a stub that answers the tags route
// and counts how often the console asked it.
async function startModelStub() {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'alpha-model', details: { family: 'stub' } }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/api/chat`,
    hits: () => hits,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('GET /api/state, /api/ambient/refresh and /api/models no longer write', { timeout: 120000 }, async (t) => {
  if (!(await loopbackAvailable(t))) return;
  const models = await startModelStub();
  t.after(() => models.close());
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-reads-'));
  fs.mkdirSync(path.join(cwd, 'data'));
  fs.writeFileSync(
    path.join(cwd, 'data', 'db.json'),
    JSON.stringify({
      settings: {
        autoRecoverFailures: false,
        continuityAutoContinue: false,
        continuityEnabled: false,
        continuityFrameWatch: false,
        companionEnabled: false,
        agentTickMs: 600000,
        gatewayEnabled: false,
        endpoint: models.url,
        baseUrl: models.url.replace(/\/api\/chat$/, ''),
        chatPath: '/api/chat',
        apiStyle: 'ollama',
        model: 'alpha-model',
      },
      // Nothing is probing the display in this console, so a refresh-rate read
      // must report the default instead of measuring on someone else's behalf.
      ambient: { enabled: false },
      // A replan left `planning` by a console that is gone is repaired by the
      // startup pass, not by a read.
      runs: [
        {
          id: 'run_stuck',
          workflowId: 'wf_1',
          workflowName: 'Stuck',
          status: 'failed',
          createdAt: '2026-01-01T00:00:00.000Z',
          steps: [],
          replan: { status: 'planning', at: '2026-01-01T00:00:00.000Z' },
        },
      ],
    })
  );
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  let output = '';
  const child = spawn(process.execPath, [path.resolve('server/index.js')], {
    cwd,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    // Windows releases the temp folder's handles a moment after the server exits.
    await removeTempTree(cwd);
  });

  const getState = async () => (await fetch(`${base}/api/state`)).json();
  let state = null;
  for (let i = 0; i < 100 && !state?.ok; i++) {
    if (child.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try {
      state = await getState();
    } catch {
      await sleep(50);
    }
  }
  assert.ok(state?.ok, output);

  // The startup pass still downgrades the seeded stuck replan: the repair moved
  // off the read path, it was not dropped.
  await sleep(200);
  const stored = JSON.parse(fs.readFileSync(path.join(cwd, 'data', 'db.json'), 'utf8'));
  const stuck = (stored.runs || []).find((run) => run.id === 'run_stuck');
  assert.equal(stuck?.replan?.status, 'failed', 'the startup reconcile still repairs the stuck replan');
  assert.match(String(stuck?.replan?.reason || ''), /stopped before a tested plan was ready/);

  // A refresh-rate read reports the last measurement instead of probing.
  const rate = await (await fetch(`${base}/api/ambient/refresh`)).json();
  assert.equal(rate.ok, true);
  assert.equal(rate.hz, 60);
  assert.equal(rate.source, 'default', 'the read did not probe the display');
  assert.ok(rate.ambient?.clock, 'the read still reports the ambient clock');

  // A models read may fetch, but it must not fill the cache the mutation owns.
  const first = await (await fetch(`${base}/api/models`)).json();
  assert.equal(first.ok, true);
  assert.deepEqual(first.models.map((model) => model.name), ['alpha-model']);
  assert.equal(models.hits(), 1, 'the read fetched the list');
  const second = await (await fetch(`${base}/api/models`)).json();
  assert.equal(second.ok, true);
  assert.equal(second.cached, undefined, 'a read did not fill the cache');
  assert.equal(models.hits(), 2, 'the second read fetched instead of using a cache a read wrote');

  const refreshed = await (
    await fetch(`${base}/api/models`, { method: 'POST', headers: { origin: base }, body: '{}' })
  ).json();
  assert.equal(refreshed.ok, true);
  assert.equal(models.hits(), 3, 'the POST refreshed the list');
  const third = await (await fetch(`${base}/api/models`)).json();
  assert.equal(third.cached, true, 'the mutation filled the cache the reads then report');
  assert.equal(models.hits(), 3);
});
