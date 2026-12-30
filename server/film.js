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
      // A panel is a drawn composition of the scene instead of a bare picture:
      // 'flow' is the steps joined by arrows, 'cards' is who wants what.
      panel: ['flow', 'cards'].includes(scene?.panel) ? scene.panel : '',
      steps: (Array.isArray(scene?.steps) ? scene.steps : [])
        .slice(0, 5)
        .map((step) => ({
          label: clean(step?.label, 60),
          detail: clean(step?.detail, 140),
          image: clean(step?.image, 800),
        }))
        .filter((step) => step.label || step.detail || step.image),
      characters: (Array.isArray(scene?.characters) ? scene.characters : [])
        .slice(0, 3)
        .map((person) => ({
          name: clean(person?.name, 40),
          role: clean(person?.role, 40),
          intention: clean(person?.intention, 160),
          tone: ['warm', 'cool', 'green', 'amber'].includes(person?.tone) ? person.tone : 'cool',
        }))
        .filter((person) => person.name || person.intention),
      // The spoken line, shown as a caption. It is the caller's text, never
      // written here: a scene without narration simply has no caption.
      narration: clean(scene?.narration, 400),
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
  // A data URL is already here: there is nothing to fetch and no origin to
  // wait on, so it becomes an image at once.
  if (pictureCache.has(url)) return pictureCache.get(url);
  const pending = new Promise((resolve) => {
    const image = new Image();
    image.onload = () => { pending.loaded = image; resolve(image); };
    image.onerror = () => { console.warn('picture could not be read: ' + String(url).slice(0, 60)); resolve(null); };
    image.src = url;
  });
  pictureCache.set(url, pending);
  return pending;
}
// A frame cannot wait mid-draw, so a picture that is already in memory is used
// directly; one that is not is started here and drawn next frame.
function loadPictureSync(url) {
  const found = pictureCache.get(url);
  if (!found) { loadPicture(url); return null; }
  return found.loaded || null;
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
const TONES = {
  warm: ['#ffb27a', 'rgba(255,178,122,0.16)'],
  cool: ['#7fb6ff', 'rgba(127,182,255,0.16)'],
  green: ['#7ee0a8', 'rgba(126,224,168,0.16)'],
  amber: ['#ffd479', 'rgba(255,212,121,0.16)'],
};

// A character: a round head, shoulders, and the intention as a speech bubble.
// Nothing here is a portrait — it is a shape that says who this is and what
// they want, which is all a small film needs to follow a flow.
function drawFigure(x, y, size, person) {
  const [ink, wash] = TONES[person.tone] || TONES.cool;
  context.save();
  context.globalAlpha = 0.18;
  context.fillStyle = wash;
  context.beginPath();
  context.arc(x + size * 0.5, y + size * 0.5, size * 0.95, 0, Math.PI * 2);
  context.fill();
  context.restore();
  context.fillStyle = ink;
  context.beginPath();
  context.arc(x + size * 0.5, y + size * 0.34, size * 0.24, 0, Math.PI * 2);
  context.fill();
  context.beginPath();
  context.moveTo(x + size * 0.12, y + size);
  context.quadraticCurveTo(x + size * 0.5, y + size * 0.44, x + size * 0.88, y + size);
  context.closePath();
  context.fill();
  return ink;
}

function drawArrow(fromX, fromY, toX, toY, color) {
  const head = 12;
  context.save();
  context.strokeStyle = color;
  context.fillStyle = color;
  context.lineWidth = 2.5;
  context.beginPath();
  context.moveTo(fromX, fromY);
  context.lineTo(toX - head, toY);
  context.stroke();
  context.beginPath();
  context.moveTo(toX, toY);
  context.lineTo(toX - head, toY - head * 0.6);
  context.lineTo(toX - head, toY + head * 0.6);
  context.closePath();
  context.fill();
  context.restore();
}

// Who is in the scene and what each of them wants: a figure with a bubble.
function drawCharacters(x, y, width, characters, maxSize) {
  const slot = width / Math.max(1, characters.length);
  // A single figure fills its slot; several share it. Otherwise one character
  // looks lost in the middle of the frame.
  const share = characters.length === 1 ? 0.42 : 0.34;
  const size = Math.min(slot * share, (maxSize || width * 0.12) * (characters.length === 1 ? 1.0 : 1));
  // The bubble sits above the figure, so the whole card is shifted down by the
  // room it needs: otherwise a single big figure pushes its own words off frame.
  // A single figure's bubble is wide and can run to three lines, so it needs
  // more room above the head than a shared card does.
  y = y + size * 0.62;
  characters.forEach((person, index) => {
    const left = x + slot * index + (slot - size) / 2;
    const ink = drawFigure(left, y, size, person);
    context.textAlign = 'center';
    context.font = '600 ' + Math.round(size * 0.26) + 'px "Segoe UI", system-ui, sans-serif';
    context.fillStyle = '#e8eef7';
    context.fillText(person.name || '', left + size * 0.5, y + size + size * 0.32);
    context.font = Math.round(size * 0.19) + 'px ui-monospace, Consolas, monospace';
    context.fillStyle = '#8296ad';
    context.fillText((person.role || '').toUpperCase(), left + size * 0.5, y + size + size * 0.54);
    context.textAlign = 'left';
    if (!person.intention) return;
    // The bubble is measured to its words: a tall empty plate reads as a bug.
    const bubbleX = x + slot * index + slot * 0.16;
    const bubbleW = slot * 0.78;
    const bubbleFont = 'italic ' + Math.round(size * 0.19) + 'px "Segoe UI", system-ui, sans-serif';
    const wrapped = wrap('"' + person.intention + '"', bubbleW - 24, bubbleFont).slice(0, 3);
    const lineHeight = Math.round(size * 0.21);
    const bubbleH = wrapped.length * lineHeight + Math.round(size * 0.16);
    const bubbleY = y - bubbleH - size * 0.14;
    context.save();
    context.fillStyle = 'rgba(10,14,21,0.92)';
    context.strokeStyle = ink;
    context.lineWidth = 1.5;
    context.beginPath();
    context.roundRect ? context.roundRect(bubbleX, bubbleY, bubbleW, bubbleH, 10) : context.rect(bubbleX, bubbleY, bubbleW, bubbleH);
    context.fill();
    context.stroke();
    // A small tail, so the words read as this figure's own.
    context.beginPath();
    context.moveTo(bubbleX + bubbleW / 2 - 7, bubbleY + bubbleH);
    context.lineTo(bubbleX + bubbleW / 2, bubbleY + bubbleH + 8);
    context.lineTo(bubbleX + bubbleW / 2 + 7, bubbleY + bubbleH);
    context.closePath();
    context.fill();
    context.fillStyle = '#dfe8f4';
    context.font = bubbleFont;
    let line = bubbleY + lineHeight;
    for (const text of wrapped) {
      context.fillText(text, bubbleX + 12, line);
      line += lineHeight;
    }
    context.restore();
  });
}

// The example flow as it was read off the screen: each step a plate, joined
// left to right by arrows, with the frame it was read from above its label.
function drawFlow(x, y, width, height, steps, accent) {
  const gap = width * 0.028;
  const boxW = (width - gap * (steps.length - 1)) / Math.max(1, steps.length);
  const boxH = Math.min(height, boxW * 0.86);
  steps.forEach((step, index) => {
    const left = x + index * (boxW + gap);
    context.save();
    context.fillStyle = 'rgba(13,18,27,0.92)';
    context.strokeStyle = 'rgba(120,160,220,0.42)';
    context.lineWidth = 1.5;
    context.beginPath();
    context.roundRect ? context.roundRect(left, y, boxW, boxH, 12) : context.rect(left, y, boxW, boxH);
    context.fill();
    context.stroke();
    context.fillStyle = accent;
    context.beginPath();
    context.arc(left + 18, y + 18, 10, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = '#08111c';
    context.font = '600 12px ui-monospace, Consolas, monospace';
    context.fillText(String(index + 1), left + 15, y + 22);
    const shotTop = y + 36;
    const shotH = boxH * 0.5;
    const shot = step.image ? loadPictureSync(step.image) : null;
    if (shot) {
      const scale = Math.min((boxW - 24) / shot.width, shotH / shot.height);
      context.drawImage(shot, left + (boxW - shot.width * scale) / 2, shotTop, shot.width * scale, shot.height * scale);
    } else {
      context.strokeStyle = 'rgba(120,160,220,0.2)';
      context.setLineDash([4, 4]);
      context.strokeRect(left + 12, shotTop, boxW - 24, shotH);
      context.setLineDash([]);
    }
    context.fillStyle = '#e8eef7';
    context.font = '600 ' + Math.round(boxW * 0.075) + 'px \"Segoe UI\", system-ui, sans-serif';
    let line = shotTop + shotH + Math.round(boxW * 0.11);
    for (const wrapped of wrap(step.label || '', boxW - 24, context.font).slice(0, 2)) {
      context.fillText(wrapped, left + 12, line);
      line += Math.round(boxW * 0.085);
    }
    context.fillStyle = '#9fb0c6';
    context.font = Math.round(boxW * 0.058) + 'px \"Segoe UI\", system-ui, sans-serif';
    for (const wrapped of wrap(step.detail || '', boxW - 24, context.font).slice(0, 2)) {
      context.fillText(wrapped, left + 12, line);
      line += Math.round(boxW * 0.07);
    }
    context.restore();
    if (index < steps.length - 1) {
      drawArrow(left + boxW + 4, y + boxH / 2, left + boxW + gap - 4, y + boxH / 2, accent || '#5b9dff');
    }
  });
  return boxH;
}


// A scene at a moment: title and lines rise in, the picture drifts.
window.renderFrame = async function (job) {
  const { width, height, scene, t, total, accent, brand, captions } = job;
  if (stage.width !== width || stage.height !== height) { stage.width = width; stage.height = height; }
  const progress = Math.min(1, Math.max(0, t));
  const appear = ease(Math.min(1, progress / 0.22));
  const drift = (progress - 0.5) * 2;

  context.fillStyle = '#080b11';
  context.fillRect(0, 0, width, height);
  const glow = context.createRadialGradient(width * 0.18, -height * 0.1, 0, width * 0.18, -height * 0.1, width * 1.15);
  glow.addColorStop(0, 'rgba(52,92,158,0.6)');
  glow.addColorStop(1, 'rgba(11,15,22,0)');
  context.fillStyle = glow;
  context.fillRect(0, 0, width, height);
  context.fillStyle = accent || '#5b9dff';
  context.fillRect(0, 0, Math.max(4, width * 0.005), height);

  // A flow draws its own pictures inside the plates, and a frame cannot wait
  // mid-draw: they are loaded here, before anything is painted.
  if (scene.panel === 'flow') {
    for (const step of scene.steps || []) if (step.image) await loadPicture(step.image);
  }

  const pad = Math.round(width * 0.065);
  const picture = scene.image ? await loadPicture(scene.image) : null;
  // Panels: the scene drawn as who wants what, or as the flow it was read from.
  // They replace the bare picture, and take the space the picture would have.
  if (scene.panel === 'cards' && scene.characters?.length) {
    // The figures fill the panel: a character card is the point of the scene,
    // not a decoration above the title.
    // Measured from the top of the frame: the bubble and the figure together
    // must end well above the title that follows them.
    const top = Math.round(height * 0.10);
    context.save();
    context.globalAlpha = appear;
    drawCharacters(pad, top, width - pad * 2, scene.characters, height * 0.30);
    context.restore();
    textTop = Math.round(height * 0.74);
  } else if (scene.panel === 'flow' && scene.steps?.length) {
    const top = Math.round(height * 0.17);
    context.save();
    context.globalAlpha = appear;
    drawFlow(pad, top, width - pad * 2, Math.round(height * 0.42), scene.steps, accent || '#5b9dff');
    context.restore();
    textTop = Math.round(height * 0.63);
  }

  let textTop = Math.round(height * 0.18);
  if (picture && !scene.panel) {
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

  // The narration, when the film has one: a caption under the scene's own
  // words, on a plate so it stays readable over a picture.
  if (captions && scene.narration) {
    const capFont = 'italic ' + Math.round(width * 0.021) + 'px "Segoe UI", system-ui, sans-serif';
    const wrapped = wrap(scene.narration, width - pad * 2 - 40, capFont).slice(0, 3);
    const lineHeight = Math.round(width * 0.030);
    // Room for a descender under the last line: without it the plate clips it.
    const boxH = wrapped.length * lineHeight + Math.round(width * 0.016) + Math.round(lineHeight * 0.5);
    const boxY = height - Math.round(height * 0.135) - boxH;
    context.save();
    context.globalAlpha = appear;
    context.fillStyle = 'rgba(6,9,15,0.74)';
    context.fillRect(pad, boxY, width - pad * 2, boxH);
    context.fillStyle = accent || '#5b9dff';
    context.fillRect(pad, boxY, 3, boxH);
    context.fillStyle = '#dfe8f4';
    context.font = capFont;
    let capY = boxY + lineHeight + Math.round(width * 0.004);
    for (const line of wrapped) {
      context.fillText(line, pad + 20, capY);
      capY += lineHeight;
    }
    context.restore();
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
export async function renderFilm({ scenes = [], size = 'landscape', fps = 24, title = '', accent = '', brand = 'Sightline', captions = false, launch, onProgress } = {}) {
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
          captions,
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
  // A film is an MP4; a slideshow written beside it is an HTML file.
  if (!/^[a-z0-9-]+\.(mp4|html)$/i.test(safe)) return null;
  const full = path.join(FILMS, safe);
  if (!fs.existsSync(full)) return null;
  return { file: full, name: safe };
}

export function listFilms() {
  try {
    return fs
      .readdirSync(FILMS)
      .filter((name) => name.endsWith('.mp4') || name.endsWith('.html'))
      .map((name) => {
        const stat = fs.statSync(path.join(FILMS, name));
        return {
          name,
          url: `/api/workbench/films/${encodeURIComponent(name)}`,
          kind: name.endsWith('.html') ? 'slideshow' : 'film',
          bytes: stat.size,
          at: stat.mtimeMs,
        };
      })
      .sort((a, b) => b.at - a.at)
      .slice(0, 20);
  } catch {
    return [];
  }
}
