/**
 * The vision routes, exercised through their own handlers.
 *
 * No server and no desktop: the handlers are called with a fake request and a
 * fake response, which is what the console's router does. What is asserted is
 * the contract the UI and the share links depend on — the GET shape, an isolated
 * session's own directory, the refusal of live control with no goal, and the
 * SSE route's framing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';

// A store of its own: the session directories these tests open and remove used
// to live in the project's data/, the same folder the console serving this
// machine writes its own vision frames to. On Windows that raced the console's
// handles (EPERM), so the suite was only reliable one vision test at a time.
const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-api-test-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const { registerVisionRoutes, __visionCaches, __sessionControllerWiring } = await load('server/vision-api.js');
const { createVisionController } = await load('server/vision-control.js');
const { vision } = await load('server/vision-engine.js');
const { visionSessions, SESSION_DIR, IDLE_MS } = await load('server/vision-sessions.js');
const { visionBus } = await load('server/vision-bus.js');
const { DATA, flush } = await load('server/store.js');

after(() => {
  try {
    flush();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

const routes = [];
let body = {};
registerVisionRoutes({
  route: (method, pattern, handler) => routes.push({ method, pattern, handler }),
  sendJson: (res, code, payload) => {
    res.code = code;
    res.payload = payload;
  },
  fail: (res, code, message) => {
    res.code = code;
    res.payload = { ok: false, error: message };
  },
  readBody: async () => body,
});

function handlerFor(method, url) {
  for (const entry of routes) {
    if (entry.method !== method) continue;
    if (!entry.pattern.test(url)) continue;
    return entry.handler;
  }
  throw new Error(`No route for ${method} ${url}`);
}

function fakeRes() {
  return {
    chunks: [],
    headers: null,
    writeHead(code, headers) {
      this.code = code;
      this.headers = headers;
    },
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    },
    end() {
      this.ended = true;
    },
    on() {},
    text() {
      return this.chunks.join('');
    },
  };
}

/** GET a session's view: the route pattern matches the path, the query names it. */
async function callSession(session, method = 'GET') {
  const res = fakeRes();
  await handlerFor(method, '/api/vision')({ url: `/api/vision?session=${session}` }, res);
  return res;
}

async function call(method, url, payload = null) {
  body = payload || {};
  const res = fakeRes();
  const handler = handlerFor(method, url);
  await handler({ url }, res);
  return res;
}

test('the console stream is described with its sessions, control and push channel', async () => {
  const res = await call('GET', '/api/vision');
  assert.equal(res.code, 200);
  assert.equal(res.payload.ok, true);
  assert.ok(res.payload.vision, 'the engine state is returned');
  assert.ok(res.payload.review, 'the labelling agent state is returned');
  assert.ok(Array.isArray(res.payload.sessions) && res.payload.sessions.some((session) => session.id === 'main'));
  assert.ok(res.payload.stream.pingMs > 0, 'the keep-alive interval is advertised');
  assert.ok(res.payload.control, 'live control state is returned');
});

test('an isolated session is opened in its own directory and closing it cleans up', async () => {
  const open = await call('POST', '/api/vision', { action: 'session-open', session: 'api-test', name: 'API test' });
  assert.equal(open.code, 200);
  assert.equal(open.payload.session.id, 'api-test');
  assert.equal(open.payload.session.isolated, true);
  assert.equal(open.payload.session.dir, `${SESSION_DIR}/api-test`);
  assert.ok(fs.existsSync(path.join(DATA, SESSION_DIR, 'api-test')), 'the session has its own directory');
  assert.ok(
    (open.payload.sessions || []).some((session) => session.id === 'api-test'),
    'the session list includes it'
  );

  const close = await call('POST', '/api/vision', { action: 'session-close', session: 'api-test' });
  assert.equal(close.code, 200);
  assert.equal(visionSessions.get('api-test'), null);
  assert.equal(fs.existsSync(path.join(DATA, SESSION_DIR, 'api-test')), false, 'its frames were removed');
  assert.equal(visionSessions.close('api-test'), false, 'closing twice is harmless');
});

test('live control refuses to start without a goal and leaves the desktop unread', async () => {
  assert.equal(vision.state().running, false, 'the test engine was idle before the request');
  const res = await call('POST', '/api/vision', { action: 'control', session: 'main', goal: '   ' });
  assert.equal(res.code, 400);
  assert.match(res.payload.error, /needs a goal/);
  assert.equal(vision.state().running, false, 'a refused request did not start the stream');
});

test('the stream route answers with server-sent events and a hello', async () => {
  const res = fakeRes();
  await handlerFor('GET', '/api/vision/stream')({ url: '/api/vision/stream?session=main' }, res);
  assert.equal(res.code, 200);
  assert.match(res.headers['Content-Type'], /text\/event-stream/);
  assert.match(res.headers['Cache-Control'], /no-store/);
  assert.match(res.text(), /event: ready/);
  assert.match(res.text(), /"session":"main"/);
  assert.equal(visionBus.state().clients, 1);
  visionBus.stop();
  assert.equal(visionBus.state().clients, 0);
});

async function waitFor(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for the controller');
}

test("a session's controller reads its own reviewer, not the console stream's", async () => {
  await call('POST', '/api/vision', { action: 'session-open', session: 'wire-review', name: 'Wiring test' });
  const { reviewers } = __visionCaches();
  const mainBefore = reviewers.get('main');
  // The reading belongs to the reviewer, so the two are told apart by what
  // their own reviewer last said. The console stream is deliberately given a
  // reading the session must never quote.
  const sessionReading = { seq: 1, summary: 'the session is on a payment form', next: 'click Pay' };
  const consoleReading = { seq: 1, summary: 'the console stream is on Notepad', next: 'type' };
  reviewers.set('wire-review', { state: () => ({ lastReview: sessionReading }), stop: () => ({}) });
  reviewers.set('main', { state: () => ({ lastReview: consoleReading }), stop: () => ({}) });
  try {
    const wiring = __sessionControllerWiring('wire-review');
    assert.equal(wiring.sessionId, 'wire-review');
    assert.equal(wiring.readReview(), sessionReading, "the reading is this session's reviewer's");
    assert.notEqual(wiring.readReview(), consoleReading, "the console stream's reading is not used");
    assert.equal(__sessionControllerWiring('main'), null, 'the console stream keeps the pair vision-control.js builds');

    // The loop itself quotes it: one decision over a fake screen, so the prompt
    // is read exactly as the model receives it.
    const frame = { seq: 1, file: 'frame.png', changedPct: 12, labels: [], elements: [] };
    const engine = {
      state: () => ({ goal: {}, elements: [], current: frame }),
      digest: () => '',
      step: async () => frame,
      setGoal: () => {},
      markGoalReached: () => ({ reason: 'paid' }),
      onFrame: () => () => {},
    };
    const prompts = [];
    const loop = createVisionController({
      ...wiring,
      engine,
      // Keep the test off the desktop: no presence read, so no shortcut section.
      readFocus: async () => ({}),
      ask: async (messages) => {
        prompts.push(messages);
        return { ok: true, content: JSON.stringify({ done: true, why: 'the form was paid' }) };
      },
      act: async () => ({ output: '' }),
      log: () => {},
      wait: async () => {},
      schedule: () => null,
      cancel: () => {},
    });
    loop.start({ goal: 'pay the invoice' });
    await waitFor(() => loop.state().running === false);

    assert.equal(prompts.length, 1);
    const prompt = String(prompts[0][1].content);
    assert.match(prompt, /Reader on frame #1 \(the frame being decided\): the session is on a payment form/);
    assert.match(prompt, /Next it suggested: click Pay/);
    assert.doesNotMatch(prompt, /the console stream is on Notepad/);
  } finally {
    reviewers.set('main', mainBefore);
    await call('POST', '/api/vision', { action: 'session-close', session: 'wire-review' });
  }
});

test('a swept session drops its controller and reviewer, and reopening builds new ones', async () => {
  await call('POST', '/api/vision', { action: 'session-open', session: 'sweep-me', name: 'Sweep me' });
  // Reading the session is what builds and caches both for it.
  const opened = await callSession('sweep-me');
  assert.equal(opened.code, 200);
  assert.equal(opened.payload.session.id, 'sweep-me');

  const { controllers, reviewers } = __visionCaches();
  const controller = controllers.get('sweep-me');
  const reviewer = reviewers.get('sweep-me');
  assert.ok(controller, 'the open session has a cached controller');
  assert.ok(reviewer, 'the open session has a cached reviewer');
  const engine = visionSessions.get('sweep-me').engine;

  // Idle: no poll for longer than the window, and the stream is not running.
  visionSessions.get('sweep-me').touchedAt = Date.now() - IDLE_MS - 1000;
  assert.deepEqual(visionSessions.sweep(), ['sweep-me']);
  assert.equal(visionSessions.get('sweep-me'), null, 'the session is gone');
  assert.equal(controllers.has('sweep-me'), false, 'its controller went with the session, not into a cache of the closed engine');
  assert.equal(reviewers.has('sweep-me'), false, 'its reviewer went with the session');

  // Re-opening the same id must not hand back the state bound to that engine.
  await call('POST', '/api/vision', { action: 'session-open', session: 'sweep-me' });
  await callSession('sweep-me');
  const fresh = visionSessions.get('sweep-me');
  assert.notEqual(fresh.engine, engine, 'the re-opened session runs a new engine');
  assert.notEqual(controllers.get('sweep-me'), controller, 'the controller is bound to the new engine');
  assert.notEqual(reviewers.get('sweep-me'), reviewer, 'the reviewer reads the new engine');

  await call('POST', '/api/vision', { action: 'session-close', session: 'sweep-me' });
  assert.equal(controllers.has('sweep-me'), false, 'a plain close releases them too');
  assert.equal(reviewers.has('sweep-me'), false);
  assert.ok(controllers.get('main') && reviewers.get('main'), 'the console stream keeps its own pair');
});
