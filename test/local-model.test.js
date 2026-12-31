import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const originalCwd = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sightline-local-model-'));
process.chdir(tempRoot);

const store = await import('../server/store.js');
const local = await import('../server/local-model.js');
const llm = await import('../server/llm.js');
const fastChat = await import('../server/fast-chat-lan.js');

test('the catalog only offers GGUF files over https with a license', () => {
  assert.ok(local.MODEL_CATALOG.length >= 2);
  for (const entry of local.MODEL_CATALOG) {
    assert.match(entry.url, /^https:\/\//, entry.id);
    assert.match(entry.file, /\.gguf$/, entry.id);
    assert.ok(entry.bytes > 50_000_000, `${entry.id} has a plausible size`);
    assert.match(entry.license, /\S/, `${entry.id} records a license`);
  }
  assert.equal(local.MODEL_CATALOG.filter((entry) => entry.purpose === 'backup').length, 1);
});

test('a model name is a plain file in models/, never a path', () => {
  assert.equal(local.safeModelFile('qwen2.5-0.5b-instruct-q4_k_m.gguf'), 'qwen2.5-0.5b-instruct-q4_k_m.gguf');
  assert.equal(local.safeModelFile('..\\..\\windows\\evil.gguf'), '');
  assert.equal(local.safeModelFile('sub/evil.gguf'), '');
  assert.equal(local.safeModelFile('model.bin'), '');
  assert.equal(local.safeModelFile(''), '');
});

test('llama-server is bound to loopback with the chosen model and port', () => {
  const args = local.llamaServerArgs({ modelPath: 'C:/models/x.gguf', port: 8399 });
  assert.equal(args[0], '-m');
  assert.equal(args[1], 'C:/models/x.gguf');
  assert.ok(args.includes('--host'));
  assert.equal(args[args.indexOf('--host') + 1], '127.0.0.1');
  assert.equal(args[args.indexOf('--port') + 1], '8399');
  assert.throws(() => local.llamaServerArgs({}), /model file/);
});

test('the release asset matches the platform build', () => {
  const assets = [
    { name: 'llama-b6000-bin-win-cuda-cu12.4-x64.zip', browser_download_url: 'https://example/cuda.zip' },
    { name: 'llama-b6000-bin-win-cpu-x64.zip', browser_download_url: 'https://example/cpu.zip' },
    { name: 'llama-b6000-bin-ubuntu-x64.zip', browser_download_url: 'https://example/linux.zip' },
  ];
  assert.match(local.releaseAssetFor(assets, { platform: 'win32', arch: 'x64' }).name, /win-cpu-x64/);
  assert.match(local.releaseAssetFor(assets, { platform: 'linux', arch: 'x64' }).name, /ubuntu-x64/);
  assert.equal(local.releaseAssetFor([], { platform: 'win32' }), null);
});

test('status reports what is installed without touching the network', () => {
  const status = local.localModelStatus({
    ollamaPath: () => '',
    llamaServerPath: () => 'C:/llama/llama-server.exe',
    installedModels: () => [{ file: 'x.gguf', bytes: 10, path: 'x' }],
  });
  assert.equal(status.ollama.found, false);
  assert.equal(status.llama.found, true);
  assert.equal(status.models.length, 1);
  assert.equal(status.ready, true, 'a runtime and a model are enough');
  assert.equal(status.provider, 'fast-chat-lan');
  assert.equal(status.fastChatLanIntegrated, true);
  assert.equal(status.fastChatLanModelName, 'qwen3.5:2b');
  assert.equal(status.localVisionModelDownloaded, false, 'an empty download record does not mean the default vision model is installed');
});

test('the local chat answers through Ollama on the OpenAI route', async () => {
  const settings = store.db().settings;
  settings.localModelEnabled = true;
  settings.localModelProvider = 'ollama';
  settings.localModelName = 'qwen2.5:0.5b';
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { content: '  hello from the backup  ' } }] }),
    };
  };
  const tokens = [];
  const result = await local.localChat(
    [{ role: 'user', content: 'hi' }],
    { model: 'remote-planner-model', onToken: (piece) => tokens.push(piece) },
    { fetch: fakeFetch, hasOllama: () => true }
  );
  assert.equal(result.ok, true);
  assert.equal(result.content, 'hello from the backup');
  assert.equal(result.via, 'local');
  assert.equal(seen[0].url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(seen[0].body.model, 'qwen2.5:0.5b');
  assert.deepEqual(tokens, ['hello from the backup']);
});

test('Fast Chat LAN text backup uses the native TCP JSON bridge', async () => {
  const settings = store.db().settings;
  const originalHost = settings.fastChatLanHost;
  const originalPort = settings.fastChatLanPort;
  const originalEnabled = settings.localModelEnabled;
  const originalProvider = settings.localModelProvider;
  const originalIntegrated = settings.fastChatLanIntegrated;
  settings.localModelEnabled = true;
  settings.localModelProvider = 'fast-chat-lan';
  settings.fastChatLanIntegrated = false;
  const messagesSeen = [];
  let bridgeTarget;
  class MockSocket extends EventEmitter {
    destroyed = false;
    setNoDelay() {}
    write(line) {
      const message = JSON.parse(String(line));
      messagesSeen.push(message);
      if (message.type === 'hello') {
        queueMicrotask(() => this.emit('data', Buffer.from(`${JSON.stringify({ ch: 'sys', type: 'welcome', engine: 'mock-fast-model' })}\n`)));
      } else if (message.ch === 'user') {
        queueMicrotask(() => this.emit('data', Buffer.from(`${JSON.stringify({ ch: 'ai', text: 'Fast answer.', final: true })}\n`)));
      }
      return true;
    }
    destroy() { this.destroyed = true; }
  }
  settings.fastChatLanHost = '127.0.0.1';
  settings.fastChatLanPort = 9514;
  try {
    const result = await local.localChat([
      { role: 'system', content: 'Be concise.' },
      { role: 'user', content: 'Answer fast.' },
    ], {}, {
      requestFastChatLan: (messages, options) => fastChat.requestFastChatLan(messages, {
        ...options,
        connect: (target) => {
          bridgeTarget = target;
          const socket = new MockSocket();
          queueMicrotask(() => socket.emit('connect'));
          return socket;
        },
      }),
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.content, 'Fast answer.');
    assert.equal(result.via, 'local');
    assert.equal(result.model, 'local:mock-fast-model');
    assert.deepEqual(bridgeTarget, { host: '127.0.0.1', port: 9514 });
    assert.equal(messagesSeen[0].ch, 'sys');
    assert.equal(messagesSeen[0].type, 'hello');
    assert.equal(messagesSeen[0].role, 'user');
    assert.equal(messagesSeen[1].ch, 'user');
    assert.match(messagesSeen[1].text, /Be concise\./);
    assert.match(messagesSeen[1].text, /Answer fast\./);
  } finally {
    settings.fastChatLanHost = originalHost;
    settings.fastChatLanPort = originalPort;
    settings.localModelEnabled = originalEnabled;
    settings.localModelProvider = originalProvider;
    settings.fastChatLanIntegrated = originalIntegrated;
  }
});

test('embedded Fast Chat uses the Ollama API directly for text without a TCP bridge', async () => {
  const settings = store.db().settings;
  const original = {
    localModelEnabled: settings.localModelEnabled,
    localModelProvider: settings.localModelProvider,
    fastChatLanIntegrated: settings.fastChatLanIntegrated,
    fastChatLanModelName: settings.fastChatLanModelName,
  };
  settings.localModelEnabled = true;
  settings.localModelProvider = 'fast-chat-lan';
  settings.fastChatLanIntegrated = true;
  settings.fastChatLanModelName = 'qwen3.5:2b';
  const seen = [];
  try {
    const result = await local.localChat([{ role: 'user', content: 'Summarize the project.' }], {}, {
      hasOllama: () => true,
      fetch: async (url, init) => {
        seen.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200, json: async () => ({ message: { content: 'Fast local summary.' } }) };
      },
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.content, 'Fast local summary.');
    assert.equal(result.model, 'local:qwen3.5:2b');
    assert.equal(seen[0].url, 'http://127.0.0.1:11434/api/chat');
    assert.equal(seen[0].body.model, 'qwen3.5:2b');
    assert.equal(seen[0].body.think, false);
    assert.equal(seen[0].body.keep_alive, '30m');
  } finally {
    Object.assign(settings, original);
  }
});

test('embedded Fast Chat sends screenshot bytes to local Ollama and keeps them off the bridge', async () => {
  const settings = store.db().settings;
  const original = {
    localModelEnabled: settings.localModelEnabled,
    localModelProvider: settings.localModelProvider,
    fastChatLanIntegrated: settings.fastChatLanIntegrated,
    fastChatLanModelName: settings.fastChatLanModelName,
    visionModelSource: settings.visionModelSource,
  };
  settings.localModelEnabled = true;
  settings.localModelProvider = 'fast-chat-lan';
  settings.fastChatLanIntegrated = true;
  settings.fastChatLanModelName = 'qwen3.5:2b';
  settings.visionModelSource = 'fast-chat-lan';
  const seen = [];
  try {
    const result = await local.localChat([{ role: 'user', content: 'Read the screenshot.' }], {
      images: ['c2NyZWVuc2hvdA=='],
      format: 'json',
      maxTokens: 256,
    }, {
      hasOllama: () => true,
      fetch: async (url, init) => {
        seen.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200, json: async () => ({ message: { content: '{"summary":"one screenshot"}' } }) };
      },
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.content, '{"summary":"one screenshot"}');
    assert.equal(seen[0].url, 'http://127.0.0.1:11434/api/chat');
    assert.equal(seen[0].body.model, 'qwen3.5:2b');
    assert.deepEqual(seen[0].body.messages[0].images, ['c2NyZWVuc2hvdA==']);
    assert.equal(seen[0].body.format, 'json');
  } finally {
    Object.assign(settings, original);
  }
});

test('embedded Fast Chat retries Ollama vision compute failures on CPU', async () => {
  const settings = store.db().settings;
  const original = {
    localModelEnabled: settings.localModelEnabled,
    localModelProvider: settings.localModelProvider,
    fastChatLanIntegrated: settings.fastChatLanIntegrated,
    fastChatLanModelName: settings.fastChatLanModelName,
    visionModelSource: settings.visionModelSource,
  };
  Object.assign(settings, {
    localModelEnabled: true,
    localModelProvider: 'fast-chat-lan',
    fastChatLanIntegrated: true,
    fastChatLanModelName: 'qwen3.5:2b',
    visionModelSource: 'fast-chat-lan',
  });
  const seen = [];
  try {
    const result = await local.localChat([{ role: 'user', content: 'Read the screenshot.' }], {
      images: ['c2NyZWVuc2hvdA=='],
      format: 'json',
      maxTokens: 256,
      numCtx: 8192,
    }, {
      hasOllama: () => true,
      fetch: async (url, init) => {
        seen.push({ url, body: JSON.parse(init.body) });
        if (seen.length === 1) {
          return { ok: false, status: 500, text: async () => '{"error":"llama-server completion error: Compute error."}' };
        }
        return { ok: true, status: 200, json: async () => ({ message: { content: '{"summary":"read on CPU"}' } }) };
      },
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.content, '{"summary":"read on CPU"}');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].body.options.num_gpu, undefined);
    assert.equal(seen[1].body.options.num_gpu, 0);
    assert.equal(seen[1].body.options.num_ctx, 4096);
    assert.deepEqual(seen[1].body.messages[0].images, ['c2NyZWVuc2hvdA==']);
    const repeated = await local.localChat([{ role: 'user', content: 'Check the same screenshot again.' }], {
      images: ['c2NyZWVuc2hvdA=='],
      format: 'json',
      maxTokens: 256,
      numCtx: 8192,
    }, {
      hasOllama: () => true,
      fetch: async (url, init) => {
        seen.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200, json: async () => ({ message: { content: '{"summary":"still readable"}' } }) };
      },
    });
    assert.equal(repeated.ok, true, repeated.error);
    assert.equal(seen.length, 3);
    assert.equal(seen[2].body.options.num_gpu, 0, 'known GPU vision failure is skipped on later reads');
    assert.equal(seen[2].body.options.num_ctx, 4096);
  } finally {
    Object.assign(settings, original);
  }
});

test('Fast Chat LAN no-answer fallback is reported as a backend failure', async () => {
  class MockSocket extends EventEmitter {
    destroyed = false;
    setNoDelay() {}
    write(line) {
      const message = JSON.parse(String(line));
      const response = message.type === 'hello'
        ? { ch: 'sys', type: 'welcome', engine: 'mock-fast-model' }
        : { ch: 'ai', text: '(nothing came back - check the engine log)', final: true };
      queueMicrotask(() => this.emit('data', Buffer.from(`${JSON.stringify(response)}\n`)));
      return true;
    }
    destroy() { this.destroyed = true; }
  }
  await assert.rejects(
    fastChat.requestFastChatLan([{ role: 'user', content: 'Try a fast answer.' }], {
      connect: () => {
        const socket = new MockSocket();
        queueMicrotask(() => socket.emit('connect'));
        return socket;
      },
    }),
    /model returned no answer/,
  );
});

test('the separate local image API uses the configured OpenAI image route', async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), init, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Two windows are visible.' } }] }) };
  };
  try {
    const result = await llm.chat([{ role: 'user', content: 'Compare these screen details.' }], {
      images: ['c2NyZWVuc2hvdA=='],
      imageMime: 'image/png',
      settings: {
        visionModelSource: 'fast-chat-lan',
        fastChatLanIntegrated: false,
        fastChatVisionEndpoint: fastChat.DEFAULT_FAST_CHAT_VISION_ENDPOINT,
        fastChatVisionModelName: 'smolvlm-fast',
        endpoint: 'https://cloud.example/v1/chat/completions',
        baseUrl: 'https://cloud.example/v1',
        chatPath: '/chat/completions',
        apiStyle: 'openai',
        gatewayEnabled: false,
        localModelEnabled: false,
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.content, 'Two windows are visible.');
    assert.equal(seen.length, 1, 'the configured cloud endpoint is not called');
    assert.equal(seen[0].url, 'http://127.0.0.1:11437/v1/chat/completions');
    assert.equal(seen[0].body.model, 'smolvlm-fast');
    assert.equal(seen[0].body.messages[0].content[1].image_url.url, 'data:image/png;base64,c2NyZWVuc2hvdA==');
    assert.equal(seen[0].init.redirect, 'error');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('local image API failure does not send the screenshot to the cloud endpoint', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnabled = store.db().settings.localModelEnabled;
  const seen = [];
  store.db().settings.localModelEnabled = false;
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    throw new Error('runner offline');
  };
  try {
    const result = await llm.chat([{ role: 'user', content: 'Read the screen.' }], {
      images: ['c2NyZWVuc2hvdA=='],
      settings: {
        visionModelSource: 'fast-chat-lan',
        fastChatLanIntegrated: false,
        fastChatVisionEndpoint: fastChat.DEFAULT_FAST_CHAT_VISION_ENDPOINT,
        fastChatVisionModelName: 'smolvlm-fast',
        endpoint: 'https://cloud.example/v1/chat/completions',
        apiStyle: 'openai',
        gatewayEnabled: false,
        localModelEnabled: false,
      },
    });
    assert.equal(result.ok, false);
    assert.deepEqual(seen, ['http://127.0.0.1:11437/v1/chat/completions']);
  } finally {
    globalThis.fetch = originalFetch;
    store.db().settings.localModelEnabled = originalEnabled;
  }
});

test('a disabled Fast Chat LAN backup does not shorten the primary reply timeout', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnabled = store.db().settings.localModelEnabled;
  const originalProvider = store.db().settings.localModelProvider;
  store.db().settings.localModelEnabled = false;
  store.db().settings.localModelProvider = 'fast-chat-lan';
  globalThis.fetch = async (_url, init) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 6500);
      init.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }, { once: true });
    });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'The primary reply completed.' } }] }) };
  };
  try {
    const result = await llm.chat([{ role: 'user', content: 'Please answer.' }], {
      timeoutMs: 30000,
      settings: {
        endpoint: 'https://api.example.test/v1/chat/completions',
        baseUrl: 'https://api.example.test/v1',
        chatPath: '/chat/completions',
        apiStyle: 'openai',
        model: 'primary-model',
        localModelEnabled: false,
        localModelProvider: 'fast-chat-lan',
        gatewayEnabled: false,
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.content, 'The primary reply completed.');
  } finally {
    globalThis.fetch = originalFetch;
    store.db().settings.localModelEnabled = originalEnabled;
    store.db().settings.localModelProvider = originalProvider;
  }
});

test('cloud vision sends the image only to the configured API endpoint', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.SIGHTLINE_TEST_VISION_API_KEY;
  process.env.SIGHTLINE_TEST_VISION_API_KEY = 'test-only-key';
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), init, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'A diamond is visible.' } }] }) };
  };
  try {
    const result = await llm.chat([{ role: 'user', content: 'What is in the image?' }], {
      images: ['c2NyZWVuc2hvdA=='],
      imageMime: 'image/png',
      settings: {
        visionModelSource: 'cloud',
        endpoint: 'https://api.example.test/v1/chat/completions',
        baseUrl: 'https://api.example.test/v1',
        chatPath: '/chat/completions',
        model: 'vision-cloud-model',
        apiKeyEnv: 'SIGHTLINE_TEST_VISION_API_KEY',
        apiStyle: 'openai',
        gatewayEnabled: false,
        localModelEnabled: false,
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.content, 'A diamond is visible.');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://api.example.test/v1/chat/completions');
    assert.equal(seen[0].init.headers.Authorization, 'Bearer test-only-key');
    assert.equal(seen[0].body.messages[0].content[1].image_url.url, 'data:image/png;base64,c2NyZWVuc2hvdA==');
    assert.equal(seen[0].init.redirect, 'error');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.SIGHTLINE_TEST_VISION_API_KEY;
    else process.env.SIGHTLINE_TEST_VISION_API_KEY = originalKey;
  }
});

test('local image API endpoint is constrained to a private network runner', () => {
  assert.equal(fastChat.normalizeFastChatEndpoint('http://192.168.1.20:11437/v1/chat/completions'), 'http://192.168.1.20:11437/v1/chat/completions');
  assert.equal(fastChat.normalizeFastChatEndpoint('http://[fd12:3456::5]:11437/v1/chat/completions'), 'http://[fd12:3456::5]:11437/v1/chat/completions');
  assert.throws(() => fastChat.normalizeFastChatEndpoint('https://vision.example/v1/chat/completions'), /private IP literal/);
  assert.throws(() => fastChat.normalizeFastChatEndpoint('https://vision.lan/v1/chat/completions'), /private IP literal/);
  assert.throws(() => fastChat.normalizeFastChatEndpoint('http://127.0.0.1/api/chat'), /end in \/v1\/chat\/completions/);
});

test('Fast Chat LAN bridge target is limited to private addresses and valid ports', () => {
  assert.equal(fastChat.normalizeFastChatBridgeHost('127.0.0.1'), '127.0.0.1');
  assert.equal(fastChat.normalizeFastChatBridgeHost('192.168.1.20'), '192.168.1.20');
  assert.equal(fastChat.normalizeFastChatBridgePort('9514'), 9514);
  assert.throws(() => fastChat.normalizeFastChatBridgeHost('8.8.8.8'), /private IP literal/);
  assert.throws(() => fastChat.normalizeFastChatBridgeHost('fastchat.example'), /private IP literal/);
  assert.throws(() => fastChat.normalizeFastChatBridgePort('80'), /between 1024 and 65535/);
});

test('Fast Chat LAN model discovery stops when the caller cancels', async () => {
  const controller = new AbortController();
  const pending = fastChat.resolveFastChatModel(
    'http://127.0.0.1:11439/v1/chat/completions',
    '',
    {
      signal: controller.signal,
      fetch: async (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      }),
    }
  );
  controller.abort();
  await assert.rejects(pending, /Request cancelled/);
});

test('a missing runtime and a disabled switch are reported, not guessed', async () => {
  const settings = store.db().settings;
  settings.localModelProvider = 'llamacpp';
  settings.localModelEnabled = false;
  const disabled = await local.localChat([{ role: 'user', content: 'hi' }], {}, { hasLlama: () => true });
  assert.equal(disabled.ok, false);
  assert.match(disabled.error, /disabled/);

  settings.localModelEnabled = true;
  const missing = await local.localChat([{ role: 'user', content: 'hi' }], {}, { hasLlama: () => false });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /not installed/);
});

test('an image check is refused instead of answered blind', async () => {
  const settings = store.db().settings;
  settings.localModelEnabled = true;
  settings.localModelProvider = 'ollama';
  let called = false;
  const result = await local.localChat(
    [{ role: 'user', content: 'does this screen match?' }],
    { images: ['base64pixels'] },
    { fetch: async () => { called = true; }, hasOllama: () => true }
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /cannot inspect screenshots/i);
  assert.equal(called, false, 'no request is sent for an image check');
});

test('local vision sends screenshot bytes only to the native Ollama vision route', async () => {
  const seen = [];
  const result = await local.localChat(
    [{ role: 'system', content: 'Inspect carefully.' }, { role: 'user', content: 'Read the screen.' }],
    {
      provider: 'ollama',
      settings: { localModelEnabled: false, visionModelSource: 'local-ollama', localVisionModelName: 'qwen3-vl:2b-instruct-q4_K_M' },
      images: ['data:image/png;base64,c2NyZWVuc2hvdA=='],
    },
    {
      hasOllama: () => true,
      fetch: async (url, init) => {
        seen.push({ url, body: JSON.parse(init.body), redirect: init.redirect });
        return { ok: true, status: 200, json: async () => ({ message: { content: 'A settings window is open.' } }) };
      },
    }
  );
  assert.equal(result.ok, true);
  assert.equal(result.content, 'A settings window is open.');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(seen[0].body.model, 'qwen3-vl:2b-instruct-q4_K_M');
  assert.equal(seen[0].body.messages[1].images[0], 'c2NyZWVuc2hvdA==');
  assert.equal(seen[0].body.stream, false);
  assert.equal(seen[0].redirect, 'error', 'a local service cannot redirect screenshot bytes away from this PC');
});

test('a local vision request without a user message fails before contacting Ollama', async () => {
  let called = false;
  const result = await local.localChat(
    [{ role: 'system', content: 'Inspect the screenshot.' }],
    { provider: 'ollama', settings: { visionModelSource: 'local-ollama' }, images: ['base64pixels'] },
    { hasOllama: () => true, fetch: async () => { called = true; } }
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /needs a user message/);
  assert.equal(called, false);
});

test('local vision model installation pulls the selected Ollama model explicitly', async () => {
  const seen = [];
  const result = await local.installLocalVisionModel('qwen3-vl:2b-instruct-q4_K_M', {
    ensureOllamaServer: async () => ({ ok: true }),
    fetch: async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ status: 'success' }) };
    },
  });
  assert.deepEqual(result, { ok: true, model: 'qwen3-vl:2b-instruct-q4_K_M', status: 'success' });
  assert.equal(seen[0].url, 'http://127.0.0.1:11434/api/pull');
  assert.deepEqual(seen[0].body, { model: 'qwen3-vl:2b-instruct-q4_K_M', stream: false });
});

test('local vision model names cannot contain paths or invalid characters', async () => {
  await assert.rejects(local.installLocalVisionModel('../outside', { ensureOllamaServer: async () => ({ ok: true }) }), /valid Ollama model name/);
});

test('an error from the local server is surfaced with its status', async () => {
  const settings = store.db().settings;
  settings.localModelEnabled = true;
  settings.localModelProvider = 'ollama';
  const fakeFetch = async () => ({
    ok: false,
    status: 404,
    text: async () => 'model not found',
  });
  const result = await local.localChat([{ role: 'user', content: 'hi' }], {}, { fetch: fakeFetch, hasOllama: () => true });
  assert.equal(result.ok, false);
  assert.match(result.error, /404/);
});

test.after(() => {
  store.flush();
  process.chdir(originalCwd);
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
