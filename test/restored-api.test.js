import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { loopbackAvailable } from './support/loopback.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('restored AI request and overseer routes are connected to the console state', { timeout: 120000 }, async (t) => {
  if (!(await loopbackAvailable(t))) return;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sightline-restored-routes-'));
  fs.mkdirSync(path.join(cwd, 'data'));
  fs.writeFileSync(path.join(cwd, 'data', 'db.json'), JSON.stringify({
    workflows: [{ id: 'wf_restored_api', name: 'Recovered workflow', steps: [] }],
    settings: {
      autoSyncEnabled: false,
      backupEnabled: false,
      sentinelEnabled: false,
      companionEnabled: false,
      agentTickMs: 600000,
      liveSourceIntervalMs: 600000,
    },
  }));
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
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const get = async (route) => fetch(`${base}${route}`).then((res) => res.json());
  const post = async (route, body = {}) => {
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { ...(await response.json()), httpStatus: response.status };
  };

  let state = null;
  for (let attempt = 0; attempt < 120 && !state?.ok; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Server exited: ${output}`);
    try { state = await get('/api/state'); } catch { await sleep(50); }
  }
  assert.ok(state?.ok, output);
  assert.equal(state.aiRequests.open, 0);
  assert.equal(state.overseer.running, false);

  const created = await post('/api/ai-requests', {
    question: 'May I add the answer to the workflow?',
    requester: 'route-test',
    expectancy: { type: 'boolean' },
    workflowId: 'wf_restored_api',
  });
  assert.equal(created.request.status, 'open');
  const answered = await post(`/api/ai-requests/${created.request.id}/answer`, { value: 'yes' });
  assert.equal(answered.request.status, 'matched');
  assert.equal(answered.request.answers[0].value, 'yes', 'typed answers survive the API and are shown back in Relay');
  const replication = await post(`/api/ai-requests/${created.request.id}/replication`);
  assert.equal(replication.replication.ok, true);
  const settled = await post(`/api/ai-requests/${created.request.id}/settle-plan`);
  assert.equal(settled.plan.verdict, 'good');
  const applied = await post(`/api/ai-requests/${created.request.id}/apply`);
  assert.equal(applied.created, true);

  const started = await post('/api/overseer', { action: 'start', intervalMs: 1000 });
  if (process.platform !== 'win32') {
    assert.equal(started.httpStatus, 503, 'unsupported desktops report that live monitoring cannot start');
    assert.equal(started.overseer, undefined);
    return;
  }
  assert.equal(started.overseer.running, true);
  assert.equal(started.monitor.running, true, 'starting the overseer starts its read-only live monitor');
  const monitor = await get('/api/live/monitor');
  assert.equal(monitor.overseer.running, true);
  const stopped = await post('/api/overseer', { action: 'stop' });
  assert.equal(stopped.overseer.running, false);
  const monitorStopped = await post('/api/live/monitor', { action: 'stop' });
  assert.equal(monitorStopped.monitor.running, false);
});
