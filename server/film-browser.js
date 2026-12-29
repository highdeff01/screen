// The browser side of film rendering: a headless Chrome/Edge that draws the
// frame page and hands back each frame as a PNG. Kept apart from film.js so the
// renderer itself has no opinion about which browser this machine runs.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.resolve(process.env.SIGHTLINE_WORKBENCH_DATA || path.join(ROOT, 'data', 'workbench'));
const FILM_DATA = path.join(DATA, 'film-render');
const PUBLIC = path.join(ROOT, 'public');

const CANDIDATES = [
  process.env.SIGHTLINE_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

/** A browser this machine can drive, or null. */
export function findBrowser() {
  for (const candidate of CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* an unreadable candidate is simply not it */
    }
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForJson(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch (error) {
      last = error;
    }
    await sleep(200);
  }
  throw new Error(`The browser did not answer at ${url}${last ? `: ${last.message}` : ''}`);
}

/**
 * Start a headless browser on the frame page. The page is served from a
 * throwaway local server inside this process: no network, and only the
 * pictures the film names are read (by the page itself, through the console).
 */
export async function launchFramePage({ filmPage, html = '', baseUrl = '', frameWidth = 1280, frameHeight = 720 } = {}) {
  const browser = findBrowser();
  if (!browser) return { ok: false, error: 'No Chrome or Edge was found to draw the film.', needs: 'browser' };
  fs.mkdirSync(FILM_DATA, { recursive: true });
  const pageHtml = html || filmPage;
  if (!pageHtml) return { ok: false, error: 'There is no page to capture.' };
  const pagePath = path.join(FILM_DATA, 'frame.html');
  fs.writeFileSync(pagePath, pageHtml);

  // A tiny server for the page and the film's own assets.
  const http = await import('node:http');
  const assets = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/' || url.pathname === '/frame.html') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'",
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      });
      return res.end(pageHtml);
    }
    const asset = assets.get(url.pathname);
    if (asset) {
      res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' });
      return res.end(asset.body);
    }
    const file = path.join(PUBLIC, decodeURIComponent(url.pathname).replace(/^\/+/, ''));
    if (file.startsWith(PUBLIC) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { 'content-type': 'image/png' });
      return fs.createReadStream(file).pipe(res);
    }
    res.writeHead(404).end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: pagePort } = server.address();

  const cdpPort = await freePort();
  const profile = path.join(FILM_DATA, `profile-${crypto.randomBytes(3).toString('hex')}`);
  const child = spawn(
    browser,
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--hide-scrollbars',
      `--window-size=${frameWidth},${frameHeight}`,
      'about:blank',
    ],
    { windowsHide: true, stdio: 'ignore' }
  );

  const close = async () => {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    server.close();
    await sleep(150);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      /* a locked profile folder is left for the next run to clear */
    }
  };

  try {
    const targets = await waitForJson(`http://127.0.0.1:${cdpPort}/json/list`);
    const page = targets.find((target) => target.type === 'page');
    if (!page?.webSocketDebuggerUrl) throw new Error('The browser opened no page.');

    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('The browser page did not connect.')), { once: true });
    });
    let nextId = 1;
    const waiting = new Map();
    socket.addEventListener('message', (event) => {
      let message = null;
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : '');
      } catch {
        return;
      }
      if (message?.id && waiting.has(message.id)) {
        const { resolve, reject } = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) reject(new Error(message.error.message || 'CDP error'));
        else resolve(message.result);
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        waiting.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
        setTimeout(() => {
          if (waiting.has(id)) {
            waiting.delete(id);
            reject(new Error(`${method} timed out`));
          }
        }, 30000).unref?.();
      });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: `http://127.0.0.1:${pagePort}/frame.html` });
    // Wait for the renderer's ready flag, or for an ordinary simulation page
    // to finish loading and run its first paint.
    const readyExpression = filmPage ? 'Boolean(window.filmReady)' : "document.readyState === 'complete'";
    const readyDeadline = Date.now() + 15000;
    while (Date.now() < readyDeadline) {
      const check = await send('Runtime.evaluate', { expression: readyExpression, returnByValue: true }).catch(() => null);
      if (check?.result?.value) break;
      await sleep(150);
    }
    if (!filmPage) await sleep(350);

    const capture = async ({ width = frameWidth, height = frameHeight } = {}) => {
      const shot = await send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width, height, scale: 1 },
        captureBeyondViewport: false,
      });
      return shot?.data ? Buffer.from(shot.data, 'base64') : null;
    };

    const draw = async (job) => {
      const args = { ...job };
      // A picture is handed to the page as a data URL: the page never reaches
      // the network, and nothing outside what the film names is read.
      if (args.scene?.image && !/^data:/.test(args.scene.image)) {
        const local = args.scene.image.replace(/^https?:\/\/[^/]+/, '');
        // The console serves the frames: fetch them from it here and hand them
        // to the page as data, so the page itself never needs the network.
        const base = baseUrl || process.env.SIGHTLINE_SELF || 'http://127.0.0.1:4317';
        const fetched = await fetch(`${base}${local}`).catch(() => null);
        if (fetched?.ok) {
          const type = fetched.headers.get('content-type') || 'image/png';
          const body = Buffer.from(await fetched.arrayBuffer());
          args.scene = { ...args.scene, image: `data:${type};base64,${body.toString('base64')}` };
        } else {
          args.scene = { ...args.scene, image: '' };
        }
      }
      const result = await send('Runtime.evaluate', {
        expression: `window.renderFrame(${JSON.stringify(args)}).then(() => true)`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (!result?.result?.value) return null;
      const shot = await send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width: job.width, height: job.height, scale: 1 },
        captureBeyondViewport: false,
      });
      return shot?.data ? Buffer.from(shot.data, 'base64') : null;
    };

    return { ok: true, draw, capture, close, browser };
  } catch (error) {
    await close();
    return { ok: false, error: error.message };
  }
}
