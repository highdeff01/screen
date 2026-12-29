import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { TextDecoder, TextEncoder } from 'node:util';
import { ReadableStream } from 'node:stream/web';

// Exercise the real client handler without using real desktop input or history.
test('chat displays a streamed token before completion and saves final history', async () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const helper = source.slice(source.indexOf('async function streamChat('), source.indexOf('function toast('));
  const handler = source.slice(source.indexOf("    case 'chat-send': {"), source.indexOf("    case 'chat-clear': {"));
  assert.match(helper, /^async function streamChat/);
  assert.match(handler, /^    case 'chat-send'/);
  let streamController;
  const output = { textContent: '' };
  const ui = { chat: [], chatInput: 'Describe', chatImage: null, chatBusy: false };
  const fetch = async () => ({ ok: true, body: new ReadableStream({ start(controller) { streamController = controller; } }) });
  const context = { ui, fetch, TextDecoder, AbortController, setTimeout, clearTimeout,
    document: { querySelector: () => output }, render() {}, toast() { throw Error('Unexpected error'); } };
  vm.runInNewContext(`${helper}\nasync function send() { switch ('chat-send') { ${handler} } }`, context);
  const pending = context.send();
  await new Promise((resolve) => setImmediate(resolve));
  const encoder = new TextEncoder();
  const event = JSON.stringify({ type: 'token', token: '<b>first</b>' }) + '\n';
  streamController.enqueue(encoder.encode(event.slice(0, 12)));
  streamController.enqueue(encoder.encode(event.slice(12)));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(output.textContent, '<b>first</b>');
  assert.equal(ui.chatBusy, true);
  assert.equal(ui.chat.at(-1).content, '<b>first</b>');
  const history = [{ role: 'user', content: 'Describe' }, { role: 'assistant', content: '<b>first</b> final' }];
  streamController.enqueue(encoder.encode(JSON.stringify({ type: 'token', token: ' final' }) + '\n'));
  streamController.enqueue(encoder.encode(JSON.stringify({ type: 'done', ok: true, reply: '<b>first</b> final', history }) + '\n'));
  streamController.close();
  await pending;
  assert.equal(ui.chatBusy, false);
  assert.equal(ui.chat.at(-1).content, '<b>first</b> final');
  assert.equal(ui.chatInput, '');
});

test('a failed chat restores its message and attached image for retry', async () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf("    case 'chat-send': {"), source.indexOf("    case 'chat-clear': {"));
  const image = 'data:image/png;base64,example';
  const ui = { chat: [], chatInput: 'Read this', chatImage: image, chatImageName: 'screen.png', chatBusy: false };
  const context = { ui, AbortController, setTimeout, clearTimeout, streamChat: async () => { throw new Error('model offline'); }, render() {}, toast() {} };
  vm.runInNewContext(`async function send() { switch ('chat-send') { ${handler} } }`, context);
  await context.send();
  assert.equal(ui.chatBusy, false);
  assert.deepEqual(ui.chat, []);
  assert.equal(ui.chatInput, 'Read this');
  assert.equal(ui.chatImage, image);
  assert.equal(ui.chatImageName, 'screen.png');
});
