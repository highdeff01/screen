import { createConnection, isIP } from 'node:net';

export const DEFAULT_FAST_CHAT_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_FAST_CHAT_BRIDGE_PORT = 9514;
// Legacy HTTP defaults remain for older settings clients. The native Fast
// Chat LAN bridge uses the host/port settings above; vision uses its own API.
export const DEFAULT_FAST_CHAT_TEXT_ENDPOINT = 'http://127.0.0.1:11435/v1/chat/completions';
export const DEFAULT_FAST_CHAT_VISION_ENDPOINT = 'http://127.0.0.1:11437/v1/chat/completions';

const modelCache = new Map();

function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  if (isIP(host) === 6) {
    const firstGroup = Number.parseInt(host.split(':').find(Boolean) || '', 16);
    return Number.isFinite(firstGroup) && (firstGroup & 0xfe00) === 0xfc00;
  }
  if (isIP(host) !== 4) return false;
  const octets = host.split('.').map(Number);
  return (
    octets[0] === 10 ||
    octets[0] === 127 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168)
  );
}

export function normalizeFastChatBridgeHost(value, fallback = DEFAULT_FAST_CHAT_BRIDGE_HOST) {
  const host = String(value || fallback).trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!isPrivateHost(host)) {
    throw new Error('Fast Chat LAN bridge host must be localhost or a private IP literal.');
  }
  return host;
}

export function normalizeFastChatBridgePort(value, fallback = DEFAULT_FAST_CHAT_BRIDGE_PORT) {
  const port = Number(value || fallback);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Fast Chat LAN bridge port must be an integer between 1024 and 65535.');
  }
  return port;
}

function textContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => typeof part === 'string' ? part : String(part?.text || '')).filter(Boolean).join('\n');
  }
  return content == null ? '' : String(content);
}

export function fastChatBridgePrompt(messages) {
  const rows = (Array.isArray(messages) ? messages : [])
    .map((message) => ({ role: String(message?.role || 'user'), content: textContent(message?.content).trim() }))
    .filter((message) => message.content);
  const lastUserIndex = rows.map((message) => message.role).lastIndexOf('user');
  const currentIndex = lastUserIndex >= 0 ? lastUserIndex : rows.length - 1;
  const current = rows[currentIndex];
  if (!current) throw new Error('Fast Chat LAN needs a non-empty user request.');
  const system = rows.filter((message) => message.role === 'system').map((message) => message.content);
  const history = rows.filter((message, index) => message.role !== 'system' && index !== currentIndex);
  return [
    system.length ? `Instructions:\n${system.join('\n\n')}` : '',
    history.length ? `Recent conversation:\n${history.map((message) => `${message.role}: ${message.content}`).join('\n\n')}` : '',
    `Current request:\n${current.content}`,
  ].filter(Boolean).join('\n\n');
}

/** Ask the Fast Chat LAN bridge using its native newline-delimited JSON TCP protocol. */
export function requestFastChatLan(messages, options = {}) {
  const host = normalizeFastChatBridgeHost(options.host);
  const port = normalizeFastChatBridgePort(options.port);
  const prompt = fastChatBridgePrompt(messages);
  const timeoutMs = Math.max(250, Number(options.timeoutMs) || 120_000);
  if (options.signal?.aborted) return Promise.reject(new Error('Request cancelled.'));

  return new Promise((resolve, reject) => {
    const socket = (options.connect || createConnection)({ host, port });
    socket.setNoDelay(true);
    let settled = false;
    let welcomed = false;
    let submitted = false;
    let buffer = '';
    let answer = '';
    let model = 'fast-chat-lan';
    const timer = setTimeout(() => fail(new Error(`Fast Chat LAN bridge timed out at ${host}:${port}.`)), timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abortFromCaller);
      socket.removeAllListeners('data');
      socket.destroy();
    };
    const finish = (content = answer) => {
      if (settled) return;
      settled = true;
      cleanup();
      const finalContent = String(content || '').trim();
      if (!finalContent) reject(new Error('Fast Chat LAN bridge returned no answer.'));
      else if (/^\(nothing came back\b/i.test(finalContent)) {
        reject(new Error('Fast Chat LAN accepted the request but its model returned no answer. Check the Fast Chat model endpoint and runner log.'));
      }
      else resolve({ content: finalContent, model });
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const send = (message) => {
      if (socket.destroyed) return false;
      try {
        socket.write(`${JSON.stringify(message)}\n`);
        return true;
      } catch (error) {
        fail(error);
        return false;
      }
    };
    const abortFromCaller = () => fail(new Error(String(options.signal?.reason?.message || 'Request cancelled.')));

    options.signal?.addEventListener('abort', abortFromCaller, { once: true });
    socket.once('connect', () => {
      if (!send({ ch: 'sys', type: 'hello', role: 'user', name: 'Sightline', live: false, version: '2026-11-24.1' })) return;
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 4_000_000) return fail(new Error('Fast Chat LAN sent an oversized message.'));
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message?.ch === 'sys' && message?.type === 'welcome') {
          welcomed = true;
          model = String(message.engine || model).slice(0, 160);
          if (!submitted) {
            submitted = true;
            send({ ch: 'user', text: prompt, user: 'Sightline' });
          }
        } else if (message?.ch === 'ai' && message?.final) {
          answer = String(message.text || '').trim();
          finish(answer);
          return;
        } else if (message?.ch === 'status' && message?.phase === 'done') {
          finish(answer);
          return;
        } else if (message?.ch === 'ai-note' && message?.type === 'error') {
          fail(new Error(String(message.text || 'Fast Chat LAN turn failed.').slice(0, 300)));
          return;
        }
      }
    });
    socket.once('error', (error) => {
      const reason = error?.code === 'ECONNREFUSED'
        ? `Fast Chat LAN bridge is not listening at ${host}:${port}. Start it in serve mode, then retry.`
        : `Fast Chat LAN bridge connection failed at ${host}:${port}: ${error.message}`;
      fail(new Error(reason));
    });
    socket.once('close', () => {
      if (!settled) {
        fail(new Error(welcomed
          ? 'Fast Chat LAN closed before returning an answer.'
          : `Fast Chat LAN bridge at ${host}:${port} did not send its welcome message.`));
      }
    });
  });
}

export function normalizeFastChatEndpoint(value, fallback = DEFAULT_FAST_CHAT_VISION_ENDPOINT) {
  let url;
  try {
    url = new URL(String(value || fallback));
  } catch {
    throw new Error('Fast Chat LAN endpoint must be a valid URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Fast Chat LAN endpoint must use HTTP or HTTPS without embedded credentials.');
  }
  if (!isPrivateHost(url.hostname)) {
    throw new Error('Fast Chat LAN endpoint must point to this PC or use a private IP literal.');
  }
  if (!/\/v1\/chat\/completions\/?$/i.test(url.pathname)) {
    throw new Error('Fast Chat LAN endpoint must end in /v1/chat/completions.');
  }
  url.pathname = url.pathname.replace(/\/$/, '');
  url.search = '';
  url.hash = '';
  return url.toString();
}

export function fastChatApiSettings(endpoint, model = '') {
  const normalized = normalizeFastChatEndpoint(endpoint);
  const baseUrl = normalized.replace(/\/chat\/completions$/i, '');
  return {
    endpoint: normalized,
    baseUrl,
    chatPath: '/chat/completions',
    apiStyle: 'openai',
    gatewayEnabled: false,
    model: String(model || '').trim(),
  };
}

/** Use a configured model immediately, otherwise discover and briefly cache the runner's model id. */
export async function resolveFastChatModel(endpoint, preferredModel = '', options = {}) {
  const api = fastChatApiSettings(endpoint);
  const preferred = String(preferredModel || '').trim();
  if (preferred) {
    if (!/^[a-z0-9][a-z0-9._:/-]{0,159}$/i.test(preferred)) throw new Error('Fast Chat LAN model name contains unsupported characters.');
    return { model: preferred, discovered: false };
  }
  const cached = modelCache.get(api.baseUrl);
  if (cached && Date.now() - cached.at < 60_000) return { model: cached.model, discovered: true, cached: true };

  if (options.signal?.aborted) throw new Error('Request cancelled.');
  const fetchImpl = options.fetch || fetch;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(250, Number(options.timeoutMs) || 3000));
  const abortFromCaller = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', abortFromCaller, { once: true });
  try {
    const response = await fetchImpl(`${api.baseUrl}/models`, { signal: controller.signal, redirect: 'error' });
    if (!response.ok) throw new Error(`Fast Chat LAN model list returned ${response.status}.`);
    const data = await response.json();
    const model = (Array.isArray(data?.data) ? data.data : []).map((entry) => String(entry?.id || '').trim()).find(Boolean);
    if (!model) throw new Error('Fast Chat LAN did not return a model id from /v1/models. Set its model name in Settings.');
    modelCache.set(api.baseUrl, { model, at: Date.now() });
    return { model, discovered: true };
  } catch (error) {
    if (options.signal?.aborted) throw new Error('Request cancelled.');
    if (timedOut) throw new Error('Timed out discovering the Fast Chat LAN model.');
    if (error.name === 'AbortError') throw new Error('Timed out discovering the Fast Chat LAN model.');
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abortFromCaller);
  }
}

export function clearFastChatModelCache() {
  modelCache.clear();
}
