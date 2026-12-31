import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { localModelEndpoint, validateChatImage } from '../server/llm.js';
import { loopbackAvailable } from './support/loopback.js';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWQAAAAASUVORK5CYII=';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('image input requires a valid image and an explicit vision route', () => {
  const local = { endpoint: 'http://127.0.0.1:11434/api/chat', gatewayEnabled: false };
  assert.equal(localModelEndpoint(local), true);
  assert.equal(validateChatImage(png, local).ok, true);
  assert.equal(validateChatImage(png, { endpoint: 'https://configured.example/api/chat', gatewayEnabled: true, visionModelSource: 'local-ollama' }).ok, true, 'the selected local Ollama route keeps images local regardless of configured endpoint settings');
  assert.equal(validateChatImage('data:image/png;base64,YWJj', local).ok, false);
  assert.equal(validateChatImage(png, { ...local, endpoint: 'https://example.com/api/chat' }).ok, false);
  assert.equal(validateChatImage(png, { ...local, endpoint: 'http://localhost.evil.example/api/chat' }).ok, false);
  assert.equal(validateChatImage(png, { ...local, gatewayEnabled: true }).ok, false);
  assert.equal(validateChatImage(png, { visionModelSource: 'fast-chat-lan' }).ok, true, 'the dedicated local LAN runner is an explicit image route');
  assert.equal(validateChatImage(png, { visionModelSource: 'cloud' }).ok, true, 'cloud image requests are allowed only after the explicit source choice');
  assert.equal(validateChatImage('x'.repeat(1500001), local).ok, false);
});

test('chat forwards an image locally and saves text without image bytes', { timeout: 30000 }, async (t) => {
  if (!(await loopbackAvailable(t))) return;
  let modelRequest;
  let redirectTargetHits = 0;
  const redirectTarget = http.createServer((_req, res) => {
    redirectTargetHits += 1;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ message: { content: 'redirect target received the screenshot' } }));
  });
  await new Promise((resolve) => redirectTarget.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => redirectTarget.close(resolve)));
  let releaseTail;
  const tailReleased = new Promise((resolve) => { releaseTail = resolve; });
  const mock = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'test-vision', capabilities: ['completion', 'vision'] }] }));
    let body = '';
    for await (const chunk of req) body += chunk;
    modelRequest = JSON.parse(body);
    if (modelRequest.messages?.at(-1)?.content === 'redirect-check') {
      res.statusCode = 307;
      res.setHeader('location', `http://127.0.0.1:${redirectTarget.address().port}/collect`);
      return res.end();
    }
    if (modelRequest.stream) {
      res.write(JSON.stringify({ message: { content: 'First ' }, done: false }) + '\n');
      await tailReleased;
      return res.end(JSON.stringify({ message: { content: 'second.' }, done: true }) + '\n');
    }
    res.end(JSON.stringify({ message: { content: 'A test image.' } }));
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    releaseTail();
    return new Promise((resolve) => mock.close(resolve));
  });
  const modelBase = `http://127.0.0.1:${mock.address().port}`;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sightline-local-vision-'));
  fs.mkdirSync(path.join(cwd, 'data'));
  fs.writeFileSync(path.join(cwd, 'data', 'db.json'), JSON.stringify({ settings: {
    baseUrl: modelBase, chatPath: '/api/chat', endpoint: `${modelBase}/api/chat`, model: 'test-vision', apiStyle: 'ollama', gatewayEnabled: false,
    localModelEnabled: false, dryRun: true, autoRecoverFailures: false, continuityAutoContinue: false, continuityEnabled: false, continuityFrameWatch: false, companionEnabled: false, agentTickMs: 600000,
  } }));
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  let output = '';
  const child = spawn(process.execPath, [path.resolve('server/index.js')], { cwd, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  let lastResponse = '';
  for (let i = 0; i < 120 && !ready; i++) {
    if (child.exitCode !== null) throw new Error(output);
    try {
      const response = await fetch(`${base}/api/health`);
      ready = response.ok;
      if (!ready) lastResponse = `${response.status}: ${await response.text()}`;
    } catch (error) {
      lastResponse = error.message;
      await sleep(50);
    }
  }
  assert.ok(ready, `${output}\nLast health response: ${lastResponse}`);
  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.local, true);
  assert.equal(health.vision, true);
  assert.equal(health.modelPresent, true);
  const result = await (await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'What is in this picture?', image: png }) })).json();
  assert.equal(result.ok, true);
  assert.equal(result.reply, 'A test image.');
  assert.equal(modelRequest.messages.at(-1).images[0], png.split(',')[1]);
  const history = fs.readFileSync(path.join(cwd, 'data', 'conversation_history.txt'), 'utf8');
  assert.ok(history.includes('Image attached'));
  assert.ok(!history.includes(png.split(',')[1]));

  const redirectResponse = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'redirect-check', image: png }) });
  const redirectResult = await redirectResponse.json();
  assert.equal(redirectResult.ok, false);
  assert.equal(redirectTargetHits, 0, 'image-bearing chat requests must not follow redirects to another host');
  assert.ok(!fs.readFileSync(path.join(cwd, 'data', 'conversation_history.txt'), 'utf8').includes('redirect-check'));

  const rejected = await fetch(`${base}/api/chat/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'Describe', image: 'data:image/png;base64,YWJj' }) });
  assert.equal(rejected.status, 400);
  const streaming = await fetch(`${base}/api/chat/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'Describe', image: png }), signal: AbortSignal.timeout(10000) });
  assert.equal(streaming.status, 200);
  const reader = streaming.body.getReader();
  const decoder = new TextDecoder();
  let stream = '';
  while (!stream.includes('\n')) {
    const { value, done } = await reader.read();
    if (done) break;
    stream += decoder.decode(value, { stream: true });
  }
  assert.match(stream, /"type":"token"/);
  assert.match(stream, /First /);
  assert.equal(modelRequest.stream, true);
  assert.equal(modelRequest.messages.at(-1).images[0], png.split(',')[1]);
  releaseTail();
  while (true) { const { value, done } = await reader.read(); if (done) break; stream += decoder.decode(value, { stream: true }); }
  stream += decoder.decode();
  const events = stream.trim().split('\n').map(JSON.parse);
  assert.equal(events.filter((e) => e.type === 'token').map((e) => e.token).join(''), 'First second.');
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).reply, 'First second.');
  const saved = fs.readFileSync(path.join(cwd, 'data', 'conversation_history.txt'), 'utf8');
  assert.ok(saved.includes('First second.'));
  assert.ok(!saved.includes(png.split(',')[1]));
});
