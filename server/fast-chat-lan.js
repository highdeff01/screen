import { isIP } from 'node:net';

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
