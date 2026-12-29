// Reading the screens: every frame the mirror kept is read again, and each
// line of text on it becomes an element with a box, the file and version it
// came from, what the screen is asking for, and the goal it serves.
//
// This is derived, not stored: the frames are on disk, the reader is the one
// that already exists, so a frame read twice gives the same boxes and nothing
// here can drift away from what the screen actually said.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ocrImage, groupWordsToLines, inferRole, mirrorState } from './mirror.js';
import { listTasks } from './workbench.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.resolve(process.env.SIGHTLINE_WORKBENCH_DATA || path.join(ROOT, 'data', 'workbench'));
const BACKUPS = path.join(DATA, 'backups');
const MIRROR = path.join(ROOT, 'data', 'mirror');
const CACHE_FILE = path.join(DATA, 'elements-cache.json');

const MAX_FRAMES = 12;
const MAX_ELEMENTS = 60;
const CACHE_LIMIT = 160;

const now = () => Date.now();
const clean = (value, limit = 300) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);

/* --------------------------------------------------------------- versions */

// Every save leaves a backup named <when>-<file with __ for /<. Grouping them
// by file gives the version number and the history behind each box.
export function versionsByFile(dir = BACKUPS) {
  const out = new Map();
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => !name.endsWith('.tmp'));
  } catch {
    return out;
  }
  for (const name of names) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T([\d-]+)Z-(.+)$/.exec(name);
    if (!match) continue;
    const file = match[5].replace(/__/g, '/');
    const parts = match[4].split('-').map(Number);
    const at = Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      parts[0] || 0,
      parts[1] || 0,
      parts[2] || 0,
      parts[3] || 0
    );
    const entry = out.get(file) || { file, versions: [], at: 0 };
    entry.versions.push({ name, at });
    entry.at = Math.max(entry.at, at);
    out.set(file, entry);
  }
  for (const entry of out.values()) {
    entry.versions.sort((a, b) => a.at - b.at);
    entry.count = entry.versions.length;
  }
  return out;
}

// What the reader is working on, in the words the lane already carries. It is
// the goal every element on these screens serves.
function currentWork() {
  const mirror = (() => {
    try {
      return mirrorState() || {};
    } catch {
      return {};
    }
  })();
  const lanes = Array.isArray(mirror.lanes) ? mirror.lanes : [];
  const lane = lanes.find((item) => item.id === mirror.activeLane) || lanes[0] || null;
  const queued = (() => {
    try {
      return (listTasks() || []).filter((task) => task.status === 'pending' || task.status === 'running');
    } catch {
      return [];
    }
  })();
  const task = queued[0] || null;
  return {
    lane: lane ? clean(lane.name, 60) : '',
    project: lane ? clean(lane.project, 120) : '',
    program: lane ? clean(lane.program, 120) : '',
    status: lane ? clean(lane.status, 40) : '',
    step: lane ? clean(lane.step, 200) : '',
    task: task ? clean(task.title, 120) : '',
    goal: clean(lane?.step || task?.title || lane?.project || 'Watch this program and make it work', 200),
  };
}

/* --------------------------------------------------------------- reading */

// A frame id is what the mirror calls it; the file is checked so a stale id
// in state cannot make this read a path it was not given.
function framePath(id) {
  if (!/^frame-[a-z0-9]+$/i.test(String(id || ''))) return '';
  for (const ext of ['.jpg', '.png']) {
    const file = path.join(MIRROR, 'frames', `${id}${ext}`);
    if (fs.existsSync(file)) return file;
  }
  return '';
}

function loadCache() {
  try {
    const saved = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (saved && typeof saved.frames === 'object') return saved.frames;
  } catch {
    /* no cache yet, or a broken one: every frame is simply read again */
  }
  return {};
}

function saveCache(frames) {
  const ids = Object.keys(frames).sort((a, b) => (frames[b].at || 0) - (frames[a].at || 0));
  const kept = {};
  for (const id of ids.slice(0, CACHE_LIMIT)) kept[id] = frames[id];
  try {
    fs.mkdirSync(DATA, { recursive: true });
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, frames: kept }));
    fs.renameSync(tmp, CACHE_FILE);
  } catch {
    /* the cache is a shortcut, never the answer */
  }
}

let cache = null;
const cacheFileTimes = new Map();

function fileTime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/* --------------------------------------------------------------- elements */

const DONE_WORDS = /\b(done|saved|complete[d]?|finished|success|successful|ready)\b/i;
const WAITING_WORDS = /\b(waiting|loading|running|in progress|pending|please wait|starting)\b/i;
const ASKING_WORDS = /\b(save|confirm|delete|remove|discard|cancel|are you sure|permission|allow|sign in|log in|password|error|failed|denied)\b/i;
const FIELD_WORDS = /\b(name|title|email|subject|amount|quantity|address|phone|date|search|query|notes?|message)\b/i;

// What this line of the screen is, said in plain words: the intent behind it.
function intentOf(text, role) {
  const value = clean(text, 200);
  if (!value) return 'unread text';
  if (role === 'title') return 'names the screen you are on';
  if (DONE_WORDS.test(value)) return 'reports that a step finished';
  if (WAITING_WORDS.test(value)) return 'says the program is still working';
  if (ASKING_WORDS.test(value)) return 'asks for a decision';
  if (role === 'button') return 'a control that changes something';
  if (role === 'field' || FIELD_WORDS.test(value)) return 'a place to type an answer';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return 'gives a way to reach someone';
  if (/https?:\/\//i.test(value) || /^[\w.-]+\.(com|net|org|io|dev)\b/i.test(value)) return 'points at something outside the window';
  if (/\d/.test(value) && value.length <= 24) return 'reports a number the program is keeping';
  if (role === 'label') return 'labels what is next to it';
  return 'says something about this screen';
}

// The box the line occupies, in the picture's own pixels, so the viewer can
// draw it over the frame at any size.
function boxOf(line, width, height) {
  const x = Math.max(0, Math.round(Number(line.x) || 0));
  const y = Math.max(0, Math.round(Number(line.y) || 0));
  const w = Math.max(1, Math.round(Number(line.w) || 0));
  const h = Math.max(1, Math.round(Number(line.h) || 0));
  return {
    x,
    y,
    w,
    h,
    xp: width ? Number((x / width).toFixed(4)) : 0,
    yp: height ? Number((y / height).toFixed(4)) : 0,
    wp: width ? Number((w / width).toFixed(4)) : 0,
    hp: height ? Number((h / height).toFixed(4)) : 0,
  };
}

// Which file the screen is about: the path or document name it shows, if any.
function fileOnScreen(lines) {
  for (const line of lines) {
    const value = clean(line.text, 300);
    const match = /(?:[A-Za-z]:\\[^\s"'|]+|\/[\w.-]+\/[\w./-]+|[\w-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|ps1|html|css|json|md|txt|csv|xlsx|docx|pptx|pdf))/i.exec(value);
    if (match) return match[0];
  }
  return '';
}

function labelOf(text) {
  const value = clean(text, 90);
  if (value.length <= 60) return value;
  return `${value.slice(0, 57)}…`;
}

/* ---------------------------------------------------------------- reading */

async function readFrame(frame, versions, work) {
  const file = framePath(frame.id);
  if (!file) return { ok: false, id: frame.id, error: 'the picture is gone' };
  const mtime = fileTime(file);
  const cached = cache[frame.id];
  if (cached && cached.mtime === mtime && Array.isArray(cached.elements)) {
    return { ...cached, cached: true };
  }
  const read = await ocrImage(file);
  if (!read.ok) return { ok: false, id: frame.id, error: clean(read.error || 'could not be read', 200) };
  const width = Number(read.width) || 0;
  const height = Number(read.height) || 0;
  const lines = groupWordsToLines(read.words, { tolerance: Math.max(8, Math.round(height * 0.012)) });
  const fileOnIt = fileOnScreen(lines);
  const entry = fileOnIt ? versions.get(fileOnIt) || versions.get(path.basename(fileOnIt)) || null : null;
  const elements = lines
    .map((line) => {
      // inferRole answers { role, interactive, confidence }; only the role is
      // wanted here, and an object where a string belongs breaks the page.
      const role = String(inferRole(line.text, line, { width, height })?.role || 'text');
      return {
        text: clean(line.text, 300),
        label: labelOf(line.text),
        role,
        box: boxOf(line, width, height),
        intent: intentOf(line.text, role),
      };
    })
    .filter((element) => element.text)
    .slice(0, MAX_ELEMENTS);
  const out = {
    ok: true,
    id: frame.id,
    app: frame.label || frame.app || 'unknown',
    at: Number(frame.at) || mtime || null,
    mtime,
    width,
    height,
    image: `/api/mirror/frames/${encodeURIComponent(frame.id)}`,
    file: fileOnIt,
    version: entry ? entry.count : null,
    versions: entry ? entry.count : 0,
    lastSavedAt: entry ? entry.at : null,
    goal: work.goal,
    elements,
    readAt: now(),
  };
  cache[frame.id] = out;
  cacheFileTimes.set(frame.id, mtime);
  return out;
}

// Reads the frames the mirror kept, newest first, and never more than a
// handful at once: Windows OCR runs a process per frame.
export async function readScreens({ limit = MAX_FRAMES } = {}) {
  if (!cache) cache = loadCache();
  const mirror = (() => {
    try {
      return mirrorState() || {};
    } catch {
      return {};
    }
  })();
  const recent = Array.isArray(mirror.recentFrames) ? mirror.recentFrames : [];
  const ids = [];
  for (const frame of recent.slice().reverse()) if (frame?.id && !ids.includes(frame.id)) ids.push(frame.id);
  if (mirror.lastFrame?.id && !ids.includes(mirror.lastFrame.id)) ids.unshift(mirror.lastFrame.id);
  const frames = ids.slice(0, limit).map((id) => recent.find((frame) => frame.id === id) || mirror.lastFrame || { id });
  const versions = versionsByFile();
  const work = currentWork();
  const out = [];
  for (const frame of frames) {
    out.push(await readFrame(frame, versions, work));
  }
  saveCache(cache);
  return { frames: out, work, versions: [...versions.values()].map((entry) => ({ file: entry.file, count: entry.count, at: entry.at })) };
}

/* ------------------------------------------------------------------ board */

function rank(frame, element) {
  let score = 0;
  if (element.role === 'button') score += 6;
  if (element.role === 'field') score += 5;
  if (element.role === 'title') score += 2;
  if (ASKING_WORDS.test(element.text)) score += 4;
  if (WAITING_WORDS.test(element.text) || DONE_WORDS.test(element.text)) score += 3;
  if (element.text.length > 3) score += 1;
  if (frame.app && frame.app !== 'desktop') score += 2;
  return score;
}

function suggestionFor(item) {
  const text = item.text.toLowerCase();
  if (WAITING_WORDS.test(text)) return 'Wait for this to finish before the next step, or make the program say how long it takes.';
  if (DONE_WORDS.test(text)) return 'Check the thing it claims is done, then move on to the next step.';
  if (item.role === 'field') return 'Fill this field with the value the goal needs, then run again.';
  if (item.role === 'button' && /run|start|go|submit|save/i.test(text)) return 'This is the button that moves the work forward: press it and read what the screen says next.';
  if (item.role === 'button') return 'Find out what this control does before pressing it.';
  if (ASKING_WORDS.test(text)) return 'Read this as the program asking a question: answer it with the option the goal needs.';
  if (item.role === 'title') return 'This names the screen, so the script should look for it to know it is in the right place.';
  return 'Treat this as a label the script can look for to know where it is.';
}

export async function elementBoard({ limit = MAX_FRAMES } = {}) {
  const read = await readScreens({ limit });
  const frames = read.frames;
  const readOk = frames.filter((frame) => frame.ok);
  const failed = frames.filter((frame) => !frame.ok);

  // One list across every frame, the elements that matter most first. The same
  // line seen on several frames is one entry with the frames it was seen on.
  const byText = new Map();
  for (const frame of readOk) {
    for (const element of frame.elements) {
      const key = `${frame.app}|${element.text.toLowerCase()}`;
      const existing = byText.get(key);
      if (existing) {
        existing.frames.push({ id: frame.id, at: frame.at, box: element.box, image: frame.image });
        continue;
      }
      byText.set(key, {
        text: element.text,
        label: element.label,
        role: element.role,
        intent: element.intent,
        file: frame.file || '',
        version: frame.version,
        versions: frame.versions || 0,
        lastSavedAt: frame.lastSavedAt || null,
        goal: frame.goal,
        app: frame.app,
        score: rank(frame, element),
        frames: [{ id: frame.id, at: frame.at, box: element.box, image: frame.image }],
      });
    }
  }
  const items = [...byText.values()]
    .map((item) => ({
      ...item,
      seen: item.frames.length,
      firstAt: item.frames[item.frames.length - 1]?.at || null,
      lastAt: item.frames[0]?.at || null,
      suggestion: suggestionFor(item),
      box: item.frames[0]?.box || null,
      image: item.frames[0]?.image || '',
      frameId: item.frames[0]?.id || '',
    }))
    .sort((a, b) => b.score - a.score || b.seen - a.seen || (b.lastAt || 0) - (a.lastAt || 0))
    .slice(0, 80);

  // Which frames are worth looking at: the ones that brought a new element,
  // or the newest picture of the screen being worked on.
  const seen = new Set();
  const important = [];
  for (const frame of readOk) {
    const fresh = frame.elements.filter((element) => !seen.has(`${frame.app}|${element.text.toLowerCase()}`));
    for (const element of frame.elements) seen.add(`${frame.app}|${element.text.toLowerCase()}`);
    if (fresh.length && important.length < 6) important.push({ ...frame, fresh: fresh.length });
  }
  if (!important.length && readOk[0]) important.push({ ...readOk[0], fresh: readOk[0].elements.length });

  const versions = [...versionsByFile().values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, 12)
    .map((entry) => ({ file: entry.file, count: entry.count, at: entry.at }));

  return {
    ok: true,
    at: now(),
    rev: `${items.length}:${readOk.length}:${failed.length}:${items[0]?.lastAt || 0}:${versions[0]?.at || 0}`,
    goal: read.work,
    stats: {
      frames: frames.length,
      read: readOk.length,
      failed: failed.length,
      elements: items.length,
      boxes: readOk.reduce((total, frame) => total + frame.elements.length, 0),
      versions: versions.reduce((total, entry) => total + entry.count, 0),
    },
    important,
    frames: readOk.map((frame) => ({
      id: frame.id,
      app: frame.app,
      at: frame.at,
      image: frame.image,
      width: frame.width,
      height: frame.height,
      file: frame.file,
      version: frame.version,
      versions: frame.versions,
      goal: frame.goal,
      elements: frame.elements.length,
      cached: Boolean(frame.cached),
    })),
    failed: failed.map((frame) => ({ id: frame.id, error: frame.error })),
    versions,
    items,
  };
}

// The checks the loop makes: has a version changed since the last look, is a
// screen unreadable, is the same element new to the list.
export function elementChecks(board) {
  const checks = [];
  if (!board?.ok) return checks;
  if (!board.stats.frames) checks.push({ level: 'info', text: 'No frames kept yet: start the mirror so it can read the screen.' });
  if (board.stats.failed) {
    checks.push({ level: 'warn', text: `${board.stats.failed} frame${board.stats.failed === 1 ? '' : 's'} could not be read: ${board.failed[0]?.error || ''}` });
  }
  const freshest = board.frames[0];
  if (freshest && freshest.at) {
    const age = Date.now() - freshest.at;
    if (age > 120000) checks.push({ level: 'warn', text: `The newest screen is ${Math.round(age / 60000)} min old: the mirror may have stopped sending frames.` });
  }
  const changed = board.versions.filter((entry) => entry.at && freshest?.at && entry.at > freshest.at);
  if (changed.length) checks.push({ level: 'info', text: `${changed[0].file} was saved after the last screen was read: read it again to see the change.` });
  if (!board.versions.length) checks.push({ level: 'info', text: 'No script version has been saved yet: nothing to compare the screens against.' });
  return checks;
}

// A stable digest of what the board says, for the client to spot changes.
export function elementDigest(board) {
  return crypto.createHash('sha1').update(String(board?.rev || '')).digest('hex').slice(0, 10);
}
