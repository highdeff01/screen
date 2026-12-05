// Animated video, made on this machine: a small renderer that turns a deck of
// scenes into a real film file. Text is drawn by the browser canvas, motion is
// keyframed per scene, and the frames are piped into ffmpeg — the one external
// tool it needs. Nothing here invents content: every scene is what the caller
// asked for, and a frame that fails is reported, not skipped silently.
//
// Two rules match the rest of the workbench: it writes only inside the data
// folder, and a missing ffmpeg is an error with the command to fix it, never a
// silent no-video.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.resolve(process.env.SIGHTLINE_WORKBENCH_DATA || path.join(ROOT, 'data', 'workbench'));
export const FILMS = path.join(DATA, 'films');

const MAX_SCENES = 12;
const MAX_SECONDS = 60;
const SIZES = {
  landscape: { width: 1280, height: 720 },
  portrait: { width: 720, height: 1280 },
  square: { width: 900, height: 900 },
};

const clean = (value, limit = 400) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
const slug = (value) => clean(value, 60).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'film';

/* ------------------------------------------------------------------ check */

let ffmpegPath = null;
let ffmpegCheckedAt = 0;

/** Where ffmpeg is, or why it is not. Cached for a minute: it does not move. */
export async function findFfmpeg() {
  if (ffmpegPath) return { ok: true, path: ffmpegPath };
  if (Date.now() - ffmpegCheckedAt < 60000) return { ok: false, error: 'ffmpeg is not installed.' };
  ffmpegCheckedAt = Date.now();
  const found = await new Promise((resolve) => {
    let child;
    try {
      child = spawn('ffmpeg', ['-version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    let out = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* gone */
      }
      resolve(null);
    }, 8000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? out.split('\n')[0].trim() : null);
    });
  });
  if (!found) return { ok: false, error: 'ffmpeg is not installed.' };
  ffmpegPath = 'ffmpeg';
  return { ok: true, path: ffmpegPath, version: found };
}

/* ------------------------------------------------------------------ scenes */

/**
 * Normalise a scene list. A scene is a title, up to four lines, a picture
 * (a path this server may read or an http(s) URL), and how long it is on
 * screen. Nothing is invented: an empty scene is dropped, not filled with
 * placeholder text.
 */
export function normalizeScenes(scenes = []) {
  const list = (Array.isArray(scenes) ? scenes : [])
    .slice(0, MAX_SCENES)
    .map((scene, index) => ({
      index,
      title: clean(scene?.title, 90),
      lines: (Array.isArray(scene?.lines) ? scene.lines : [scene?.text]).map((line) => clean(line, 220)).filter(Boolean).slice(0, 4),
      image: clean(scene?.image, 800),
      seconds: Math.max(1, Math.min(12, Number(scene?.seconds) || 3.4)),
      motion: ['push', 'pan', 'rise', 'still'].includes(scene?.motion) ? scene.motion : ['push', 'pan', 'rise'][index % 3],
    }))
    .filter((scene) => scene.title || scene.lines.length || scene.image);
  const total = list.reduce((sum, scene) => sum + scene.seconds, 0);
  return { scenes: list, seconds: Math.min(MAX_SECONDS, Math.round(total * 10) / 10) };
}

/* ------------------------------------------------------------- animation */

/**
 * The page that draws each frame. It is served by the console and driven by
 * the renderer below; it has no network access and reads only the pictures it
 * is given. The motion is keyframed here so a frame is a pure function of the
 * scene, the picture and the time — the same time always gives the same frame.
 */
export function filmPage() {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" /><title>film renderer</title>
<style>html,body{margin:0;background:#06090f;overflow:hidden}#stage{display:block}</style></head>
<body><canvas id="stage"></canvas>
<script>
const stage = document.getElementById('stage');
const context = stage.getContext('2d');
const pictureCache = new Map();
function loadPicture(url) {
  if (!url) return Promise.resolve(null);
  if (pictureCache.has(url)) return pictureCache.get(url);
  const pending = new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = url;
  });
  pictureCache.set(url, pending);
  return pending;
}
function wrap(text, maxWidth, font) {
  context.font = font;
  const words = String(text).split(/\\s+/);
  const lines = [];
  let current = '';
  for (const word of words) {
    const next = current ? current + ' ' + word : word;
    if (context.measureText(next).width > maxWidth && current) { lines.push(current); current = word; }
    else current = next;
  }
  if (current) lines.push(current);
  return lines;
}
function ease(t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }

// A scene at a moment: title and lines rise in, the picture drifts.
window.renderFrame = async function (job) {
  const { width, height, scene, t, total, accent, brand } = job;
  if (stage.width !== width || stage.height !== height) { stage.width = width; stage.height = height; }
  const progress = Math.min(1, Math.max(0, t));
  const appear = ease(Math.min(1, progress / 0.22));
  const drift = (progress - 0.5) * 2;

  context.fillStyle = '#0b0f16';
  context.fillRect(0, 0, width, height);
  const glow = context.createRadialGradient(width * 0.18, -height * 0.1, 0, width * 0.18, -height * 0.1, width * 1.1);
  glow.addColorStop(0, 'rgba(43,74,124,0.55)');
  glow.addColorStop(1, 'rgba(11,15,22,0)');
  context.fillStyle = glow;
  context.fillRect(0, 0, width, height);
  context.fillStyle = accent || '#5b9dff';
  context.fillRect(0, 0, Math.max(4, width * 0.005), height);

  const pad = Math.round(width * 0.065);
  const picture = scene.image ? await loadPicture(scene.image) : null;
  let textTop = Math.round(height * 0.18);
  if (picture) {
    const room = { w: width - pad * 2, h: Math.round(height * 0.46) };
    const scale = Math.min(room.w / picture.width, room.h / picture.height);
    const pw = picture.width * scale;
    const ph = picture.height * scale;
    // Each motion moves the picture differently, so two picture scenes in a row
    // do not look like the same slide twice.
    const dx = scene.motion === 'pan' ? drift * width * 0.04 : 0;
    const dy = scene.motion === 'rise' ? drift * height * 0.03 : 0;
    const zoom = scene.motion === 'push' ? 1 + progress * 0.06 : 1;
    const x = pad + (room.w - pw * zoom) / 2 + dx;
    const y = Math.round(height * 0.075) + dy;
    context.save();
    context.globalAlpha = appear;
    context.fillStyle = '#06090f';
    context.fillRect(pad, Math.round(height * 0.075), room.w, room.h);
    context.drawImage(picture, x, y, pw * zoom, ph * zoom);
    context.strokeStyle = 'rgba(91,157,255,0.5)';
    context.lineWidth = 2;
    context.strokeRect(pad, Math.round(height * 0.075), room.w, room.h);
    context.restore();
    textTop = Math.round(height * 0.60);
  }

  context.save();
  context.globalAlpha = appear;
  context.translate(0, (1 - appear) * height * 0.04);
  const titleFont = '600 ' + Math.round(width * 0.042) + 'px "Segoe UI", system-ui, sans-serif';
  context.fillStyle = '#e8eef7';
  context.font = titleFont;
  let y = textTop;
  for (const line of wrap(scene.title || '', width - pad * 2, titleFont).slice(0, 3)) {
    context.fillText(line, pad, y);
    y += Math.round(width * 0.052);
  }
  const lineFont = Math.round(width * 0.021) + 'px "Segoe UI", system-ui, sans-serif';
  context.fillStyle = '#c3d0e2';
  context.font = lineFont;
  y += Math.round(width * 0.012);
  for (const line of scene.lines || []) {
    for (const wrapped of wrap(line, width - pad * 2 - 24, lineFont).slice(0, 2)) {
      context.fillText('•  ' + wrapped, pad, y);
      y += Math.round(width * 0.031);
    }
    y += Math.round(width * 0.008);
  }
  context.restore();

  // The film's own furniture: brand, scene count, a bar that fills with time.
  context.fillStyle = '#5b6b80';
  context.font = Math.round(width * 0.014) + 'px ui-monospace, Consolas, monospace';
  context.fillText(brand || 'Sightline', pad, height - Math.round(height * 0.05));
  context.fillText('scene ' + (scene.index + 1) + ' / ' + total, width - pad - Math.round(width * 0.14), height - Math.round(height * 0.05));
  context.fillStyle = 'rgba(91,157,255,0.18)';
  context.fillRect(0, height - 5, width, 5);
  context.fillStyle = accent || '#5b9dff';
  context.fillRect(0, height - 5, Math.round(width * progress), 5);
  return true;
};
window.filmReady = true;
</script></body></html>`;
}

/**
 * Render scenes to an MP4 by stepping a headless browser frame by frame and
 * piping the frames into ffmpeg. The caller supplies the browser launcher, so
 * this file does not depend on which one is installed.
 */
export async function renderFilm({ scenes = [], size = 'landscape', fps = 24, title = '', accent = '', brand = 'Sightline', launch, onProgress } = {}) {
  const check = await findFfmpeg();
  if (!check.ok) {
    return {
      ok: false,
      error: 'ffmpeg is not installed, so the film cannot be written. Install it (winget install Gyan.FFmpeg) and try again.',
      needs: 'ffmpeg',
    };
  }
  if (typeof launch !== 'function') return { ok: false, error: 'No browser is available to draw the film.' };
  const shape = SIZES[size] || SIZES.landscape;
  const { scenes: list } = normalizeScenes(scenes);
  if (!list.length) return { ok: false, error: 'A film needs at least one scene with a title, a line or a picture.' };
  const rate = Math.max(12, Math.min(30, Number(fps) || 24));

  fs.mkdirSync(FILMS, { recursive: true });
  const name = `${slug(title || list[0].title || 'film')}-${Date.now().toString(36)}.mp4`;
  const file = path.join(FILMS, name);
  const tmp = `${file}.part`;
  const page = await launch();
  if (!page?.ok) return page || { ok: false, error: 'The browser did not start.' };

  const ffmpeg = spawn(
    'ffmpeg',
    [
      '-y',
      '-f', 'image2pipe',
      '-framerate', String(rate),
      '-i', '-',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-preset', 'veryfast',
      '-crf', '20',
      '-movflags', '+faststart',
      // ffmpeg picks its muxer from the extension, and .part is not one it knows.
      '-f', 'mp4',
      tmp,
    ],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] }
  );
  let ffmpegError = '';
  ffmpeg.stderr.on('data', (chunk) => {
    if (ffmpegError.length < 4000) ffmpegError += chunk.toString('utf8');
  });
  const finished = new Promise((resolve) => {
    ffmpeg.on('error', (error) => resolve({ ok: false, error: error.message }));
    ffmpeg.on('close', (code) => resolve(code === 0 ? { ok: true } : { ok: false, error: ffmpegError.split('\n').slice(-4).join(' ').trim() || `ffmpeg exited ${code}` }));
  });

  const totalFrames = list.reduce((sum, scene) => sum + Math.max(1, Math.round(scene.seconds * rate)), 0);
  let written = 0;
  try {
    for (const scene of list) {
      const frames = Math.max(1, Math.round(scene.seconds * rate));
      for (let frame = 0; frame < frames; frame += 1) {
        const png = await page.draw({
          width: shape.width,
          height: shape.height,
          scene,
          t: frame / frames,
          total: list.length,
          accent,
          brand,
        });
        if (!png) throw new Error(`Frame ${written + 1} of ${totalFrames} was not drawn.`);
        if (!ffmpeg.stdin.write(png)) await new Promise((resolve) => ffmpeg.stdin.once('drain', resolve));
        written += 1;
        if (onProgress && written % 12 === 0) onProgress({ written, total: totalFrames, scene: scene.index + 1, scenes: list.length });
      }
    }
    ffmpeg.stdin.end();
    const out = await finished;
    if (!out.ok) throw new Error(out.error || 'ffmpeg failed.');
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      ffmpeg.kill();
    } catch {
      /* gone */
    }
    fs.rmSync(tmp, { force: true });
    await page.close?.();
    return { ok: false, error: error.message };
  }
  await page.close?.();
  return {
    ok: true,
    name,
    file,
    url: `/api/workbench/films/${encodeURIComponent(name)}`,
    width: shape.width,
    height: shape.height,
    fps: rate,
    frames: written,
    seconds: Math.round((written / rate) * 10) / 10,
    scenes: list.length,
  };
}

/** A film by name, if it is one this console wrote. */
export function filmFile(name) {
  const safe = path.basename(String(name || ''));
  if (!/^[a-z0-9-]+\.mp4$/i.test(safe)) return null;
  const full = path.join(FILMS, safe);
  if (!fs.existsSync(full)) return null;
  return { file: full, name: safe };
}

export function listFilms() {
  try {
    return fs
      .readdirSync(FILMS)
      .filter((name) => name.endsWith('.mp4'))
      .map((name) => {
        const stat = fs.statSync(path.join(FILMS, name));
        return { name, url: `/api/workbench/films/${encodeURIComponent(name)}`, bytes: stat.size, at: stat.mtimeMs };
      })
      .sort((a, b) => b.at - a.at)
      .slice(0, 20);
  } catch {
    return [];
  }
}
