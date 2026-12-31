import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loopbackAvailable } from './support/loopback.js';

// The planner reads the console's shortcut store, so it gets its own data dir.
const root = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(root, 'test', 'tmp-planner-shortcuts-'));
process.chdir(tempRoot);
const load = (name) => import(pathToFileURL(path.join(root, name)).href);
const planner = await load('server/planner.js');
const store = await load('server/store.js');

after(() => {
  try {
    store.flush();
  } finally {
    process.chdir(root);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('a multi-app goal lists no single app’s shortcuts in the plan or its repair', async (t) => {
  if (!(await loopbackAvailable(t))) return;
  const goal = 'Open Chrome, go to YouTube, and play the clip in VLC';
  const draft = {
    steps: [
      { type: 'launchApp', name: 'Open Chrome', params: { target: 'chrome.exe' }, timeoutMs: 20000 },
      { type: 'focusWindow', name: 'Focus Chrome', params: { title: 'Chrome' }, timeoutMs: 10000 },
      {
        type: 'openUrl',
        name: 'Open YouTube',
        params: { url: 'https://www.youtube.com', app: 'chrome.exe' },
        timeoutMs: 20000,
      },
    ],
  };
  const repaired = {
    steps: [
      { type: 'launchApp', name: 'Open Chrome', params: { target: 'chrome.exe' }, timeoutMs: 20000 },
      {
        type: 'openUrl',
        name: 'Open YouTube',
        params: { url: 'https://www.youtube.com', app: 'chrome.exe' },
        timeoutMs: 20000,
      },
      { type: 'wait', name: 'Wait for the page', params: { ms: 2000 }, timeoutMs: 5000 },
      {
        type: 'clickElement',
        name: 'Click the first result',
        params: { name: 'First result', window: 'Chrome' },
        timeoutMs: 15000,
      },
      { type: 'launchApp', name: 'Open VLC', params: { target: 'vlc.exe' }, timeoutMs: 20000 },
      { type: 'focusWindow', name: 'Focus VLC', params: { title: 'VLC media player' }, timeoutMs: 10000 },
      { type: 'playMedia', name: 'Play the clip', params: { title: 'VLC media player' }, timeoutMs: 20000 },
      {
        type: 'verifyScreen',
        name: 'Confirm playback',
        params: { question: 'Is the clip playing in VLC?', app: 'VLC media player' },
        timeoutMs: 15000,
      },
    ],
  };
  const bodies = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      bodies.push(JSON.parse(body || '{}'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: { content: JSON.stringify(bodies.length === 1 ? draft : repaired) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const d = store.db();
  const before = { ...d.settings };
  const habits = d.shortcutHabits;
  d.shortcutHabits = [
    {
      id: 'sh_chrome',
      app: 'Chrome',
      keys: 'ctrl+l',
      action: 'Focus the address bar',
      approved: true,
      enabled: true,
      replayStatus: 'passed',
      successes: 4,
      failures: 0,
    },
    {
      id: 'sh_vlc',
      app: 'VLC',
      keys: 'space',
      action: 'Toggle play',
      approved: true,
      enabled: true,
      replayStatus: 'passed',
      successes: 4,
      failures: 0,
    },
  ];
  d.settings.endpoint = `http://127.0.0.1:${port}/api/chat`;
  d.settings.chatPath = '/api/chat';
  d.settings.apiStyle = 'ollama';
  d.settings.gatewayEnabled = false;
  d.settings.model = 'test-planner';
  try {
    await planner.planSteps(goal, null, { isAppRunning: () => false });
    assert.ok(bodies.length >= 2, 'the draft was sent back for repair');
    for (const [index, body] of bodies.entries()) {
      const prompt = JSON.stringify(body);
      assert.match(prompt, /validated shortcuts/i, `request ${index + 1} carries the shortcut section`);
      assert.match(prompt, /None for this goal/, `request ${index + 1} offers no single app's shortcuts`);
      assert.doesNotMatch(prompt, /Focus the address bar: ctrl\+l/, `request ${index + 1} does not offer Chrome's shortcut`);
      assert.doesNotMatch(prompt, /Toggle play: space/, `request ${index + 1} does not offer VLC's shortcut`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    Object.assign(d.settings, before);
    d.shortcutHabits = habits;
  }
});
