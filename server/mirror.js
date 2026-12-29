// Live mirror: one screen, read continuously, described in elements rather
// than pixels. A frame arrives from the browser, the desktop's own OCR reads
// it, and the words become semantic elements (buttons, fields, headings…) that
// stay stable across frames so a lane can watch one thing change.
//
// The module is deliberately independent of the engine: it never plans, it
// observes, profiles and records. Approvals are the one place it blocks — a
// lane can wait for a human decision and only continue when one arrives.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.resolve(process.env.SIGHTLINE_MIRROR_DATA || path.join(ROOT, 'data', 'mirror'));
const FRAMES = path.join(DATA, 'frames');
const DECKS = path.join(DATA, 'decks');
const LIBRARY = path.join(DATA, 'library');
const STATE_FILE = path.join(DATA, 'state.json');
const OCR_SCRIPT = path.join(DATA, 'win-ocr.ps1');
const IS_WINDOWS = process.platform === 'win32';

const LANE_COUNT = 5;
const MAX_TIMELINE = 240;
const MAX_THOUGHTS = 60;
const MAX_ELEMENTS = 400;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const OCR_TIMEOUT_MS = 25000;
// How many of the frames it read are kept for the strip: enough to see the run
// of screens the reader worked through, not a whole session.
const MAX_RECENT_FRAMES = 12;

/* ------------------------------------------------------------------ state */

const state = {
  rev: 0,
  model: '',
  activeLane: 1,
  lanes: [],
  notes: [],
  approvals: [],
  timeline: [],
  apps: {},
  profiles: {},
  stats: { frames: 0, ocrRuns: 0, ocrMs: 0, lastOcrAt: null, lastError: '' },
  // What the last frame was: the program it came from and where the picture
  // lives, so a viewer can show the screen it is talking about.
  lastFrame: null,
  // The frames it captured, oldest first: the succession of screens behind
  // what it learned, including pictures OCR could not read.
  recentFrames: [],
};

// Approvals that a lane is waiting on. Kept out of the persisted state: a wait
// is a live request, not history.
const waiters = new Map();
const subscribers = new Set();
const ocrQueue = [];
let ocrRunning = false;
let dirty = false;

export function subscribeMirror(listener) {
  if (typeof listener !== 'function') return () => {};
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

function publishMirror(event) {
  for (const listener of [...subscribers]) {
    try { listener(event); } catch { /* one viewer cannot interrupt the mirror */ }
  }
}

function laneTemplate(id) {
  return {
    id,
    name: `Lane ${id}`,
    project: '',
    program: '',
    status: 'idle',
    step: '',
    progress: 0,
    thoughts: [],
    updatedAt: null,
  };
}

// Read from disk once per process. Re-reading on every call let a save that
// fired while the console was running roll back lanes and approvals created
// after the snapshot was taken.
let loaded = false;

export function ensureMirror() {
  for (const dir of [DATA, FRAMES, DECKS, LIBRARY]) fs.mkdirSync(dir, { recursive: true });
  if (!loaded) {
    loaded = true;
    if (fs.existsSync(STATE_FILE)) {
      try {
        hydrate(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
      } catch {
        // A cold, unreadable state is not worth failing a console boot over:
        // the mirror is history, and history starts again empty.
      }
    }
  }
  if (!state.lanes.length) {
    state.lanes = Array.from({ length: LANE_COUNT }, (_, i) => laneTemplate(i + 1));
  }
  return state;
}

function hydrate(saved) {
  if (!saved || typeof saved !== 'object') return;
  state.model = typeof saved.model === 'string' ? saved.model : '';
  state.activeLane = clampLane(saved.activeLane) || 1;
  if (Array.isArray(saved.lanes)) {
    state.lanes = saved.lanes.slice(0, LANE_COUNT).map((lane, i) => ({ ...laneTemplate(i + 1), ...lane, id: i + 1 }));
  }
  if (Array.isArray(saved.notes)) state.notes = saved.notes.slice(0, 200);
  if (Array.isArray(saved.approvals)) state.approvals = saved.approvals.slice(0, 80);
  if (Array.isArray(saved.timeline)) state.timeline = saved.timeline.slice(-MAX_TIMELINE);
  if (saved.apps && typeof saved.apps === 'object') state.apps = saved.apps;
  if (saved.profiles && typeof saved.profiles === 'object') state.profiles = saved.profiles;
  if (saved.stats && typeof saved.stats === 'object') state.stats = { ...state.stats, ...saved.stats };
  if (saved.lastFrame && typeof saved.lastFrame === 'object') state.lastFrame = saved.lastFrame;
  if (Array.isArray(saved.recentFrames)) state.recentFrames = saved.recentFrames.slice(-MAX_RECENT_FRAMES);
}

function markDirty() {
  dirty = true;
  state.rev += 1;
  publishMirror({ type: 'changed', rev: state.rev, at: Date.now() });
}

export function persistMirror() {
  if (!dirty) return;
  dirty = false;
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, STATE_FILE);
}

let persistTimer = null;
function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      persistMirror();
    } catch (err) {
      state.stats.lastError = err.message;
    }
  }, 400);
  persistTimer.unref?.();
}

function uid(prefix) {
  return `${prefix}-${crypto.randomBytes(5).toString('hex')}`;
}

function clampLane(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= LANE_COUNT ? n : 0;
}

function str(value, max = 4000) {
  return String(value ?? '').slice(0, max);
}

function appKey(label) {
  return (
    str(label || 'unknown', 80)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'unknown'
  );
}

/* ------------------------------------------------------- reading the words */

/** Group OCR words into visual lines. Two words share a line when their
 *  vertical centres are no further apart than `tolerance` pixels. */
export function groupWordsToLines(words = [], { tolerance = 10 } = {}) {
  const usable = (Array.isArray(words) ? words : [])
    .map((w) => ({
      text: String(w.text ?? w.t ?? '').trim(),
      x: Number(w.x) || 0,
      y: Number(w.y) || 0,
      w: Number(w.w ?? w.width) || 0,
      h: Number(w.h ?? w.height) || 0,
    }))
    .filter((w) => w.text);
  const rows = [];
  for (const word of usable) {
    const centre = word.y + word.h / 2;
    const row = rows.find((r) => Math.abs(r.centre - centre) <= tolerance);
    if (row) {
      row.words.push(word);
      row.centre = (row.centre * (row.words.length - 1) + centre) / row.words.length;
    } else {
      rows.push({ centre, words: [word] });
    }
  }
  return rows
    .map((row) => {
      const words = row.words.sort((a, b) => a.x - b.x);
      const x = Math.min(...words.map((w) => w.x));
      const y = Math.min(...words.map((w) => w.y));
      const right = Math.max(...words.map((w) => w.x + w.w));
      const bottom = Math.max(...words.map((w) => w.y + w.h));
      return {
        text: words.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim(),
        x,
        y,
        w: right - x,
        h: bottom - y,
        words,
      };
    })
    .filter((line) => line.text)
    .sort((a, b) => a.y - b.y || a.x - b.x);
}

const DECISIONS = [
  'ok',
  'okay',
  'accept',
  'allow',
  'yes',
  'continue',
  'confirm',
  'approve',
  'agree',
  'got it',
  'i agree',
  'install',
  'run anyway',
  'keep',
  'save',
  'submit',
  'next',
  'deny',
  'cancel',
  'no',
  'not now',
  'later',
  'decline',
  'block',
  'close',
  'skip',
  'dismiss',
  'maybe later',
];
const MENUS = ['file', 'edit', 'view', 'help', 'tools', 'window', 'insert', 'format', 'go', 'run', 'terminal', 'settings'];

/** The visible role of one line of text. Pure: no state, no I/O. */
export function inferRole(text, box = {}, { width = 0, height = 0 } = {}) {
  const raw = String(text ?? '').trim();
  const lower = raw.toLowerCase().replace(/[.!]+$/, '');
  const w = Number(box.w) || 0;
  const h = Number(box.h) || 0;
  const y = Number(box.y) || 0;
  const x = Number(box.x) || 0;
  const topBand = height > 0 && y <= height * 0.12;
  const leftBand = width > 0 && x <= width * 0.16;

  if (!raw) return { role: 'text', interactive: false, confidence: 0.2 };
  if (DECISIONS.includes(lower)) return { role: 'button', interactive: true, confidence: 0.92 };
  if (/^(https?:\/\/|www\.)|[\w.-]+\.(com|org|net|io|dev|ai)\b/i.test(raw))
    return { role: 'link', interactive: true, confidence: 0.8 };
  if (MENUS.includes(lower) && topBand) return { role: 'menu', interactive: true, confidence: 0.75 };
  if (/^[☐☑⊠✓•●○]$/.test(raw)) return { role: 'checkbox', interactive: true, confidence: 0.7 };
  if (/[:：]$/.test(raw) || /^(email|password|search|name|username|url|amount|phone|query|filter)\b/i.test(raw))
    return { role: 'field', interactive: true, confidence: 0.72 };
  if (/^[\d$€£¥.,%+\-:/ ]{1,18}$/.test(raw)) return { role: 'value', interactive: false, confidence: 0.6 };
  if (topBand && w > 0 && w < 220 && /^[A-Z][\w &'-]{2,24}$/.test(raw))
    return { role: 'tab', interactive: true, confidence: 0.65 };
  if (leftBand && w > 0 && w < 240) return { role: 'nav', interactive: true, confidence: 0.6 };
  if (h >= 24 || (/^[A-Z0-9][A-Z0-9 &/:.'-]{4,}$/.test(raw) && raw === raw.toUpperCase()))
    return { role: 'heading', interactive: false, confidence: 0.68 };
  if (raw.endsWith('?')) return { role: 'prompt', interactive: false, confidence: 0.7 };
  return { role: 'text', interactive: false, confidence: 0.45 };
}

/** Turn OCR lines into element profiles. Keys are stable across frames so the
 *  same button keeps its identity while its text or position moves a little. */
export function buildProfiles(lines = [], { app = 'unknown', width = 0, height = 0 } = {}) {
  const key = appKey(app);
  return (Array.isArray(lines) ? lines : [])
    .map((line) => {
      const text = str(line.text, 240).trim();
      if (!text || text.length < 2) return null;
      const box = {
        x: Math.round(Number(line.x) || 0),
        y: Math.round(Number(line.y) || 0),
        w: Math.round(Number(line.w) || 0),
        h: Math.round(Number(line.h) || 0),
      };
      const { role, interactive, confidence } = inferRole(text, box, { width, height });
      // Identity is the words and their role, not the exact pixel: a button
      // that moves three pixels is the same button. A coarse region bucket
      // keeps two identical labels in different panes apart.
      const fingerprint = `${key}|${role}|${text.toLowerCase().replace(/\s+/g, ' ')}|${Math.round(box.x / 240)}|${Math.round(box.y / 160)}`;
      return {
        key: crypto.createHash('sha1').update(fingerprint).digest('hex').slice(0, 12),
        app: key,
        role,
        text,
        interactive,
        confidence,
        ...box,
        hits: 1,
        firstSeen: Date.now(),
        lastSeen: Date.now(),
      };
    })
    .filter(Boolean)
    .slice(0, MAX_ELEMENTS);
}

const ACCEPT_WORDS = ['ok', 'okay', 'accept', 'allow', 'yes', 'continue', 'confirm', 'approve', 'agree', 'i agree', 'run anyway', 'install', 'got it'];
const REFUSE_WORDS = ['deny', 'cancel', 'no', 'not now', 'later', 'decline', 'block', 'skip', 'dismiss', 'maybe later', 'close'];

/** A dialog is a cluster of decision buttons, usually with a question above
 *  them. Returns null when the screen is not asking anything. */
export function detectPopup(profiles = []) {
  const list = Array.isArray(profiles) ? profiles : [];
  const accept = list.filter((p) => p.role === 'button' && ACCEPT_WORDS.includes(p.text.toLowerCase().trim()));
  const refuse = list.filter((p) => p.role === 'button' && REFUSE_WORDS.includes(p.text.toLowerCase().trim()));
  const questions = list.filter((p) => /\?\s*$/.test(p.text) || p.role === 'prompt');
  const dialogish = accept.length + refuse.length >= 2 || (accept.length >= 1 && questions.length >= 1);
  if (!dialogish) return null;
  const question =
    (questions.sort((a, b) => a.y - b.y)[0] || {}).text ||
    list.find((p) => p.role === 'heading')?.text ||
    'The screen is asking for a decision.';
  const actions = [...accept, ...refuse]
    .sort((a, b) => a.x - b.x)
    .map((p) => ({ label: p.text, key: p.key, accept: ACCEPT_WORDS.includes(p.text.toLowerCase().trim()) }));
  const signature = crypto
    .createHash('sha1')
    .update(`${question}|${actions.map((a) => a.label.toLowerCase()).join('|')}`)
    .digest('hex')
    .slice(0, 12);
  return { signature, question: str(question, 300), actions, confident: accept.length > 0 };
}

/* -------------------------------------------------------------------- OCR */

function ocrScript() {
  return "param([string]$Path)\n# Read one screenshot and report what is written on it, as JSON:\n#   { ok, width, height, lang, lines: [{ text, x, y, w, h, words: [...] }] }\n#\n# Every WinRT call here is awaited with GetAwaiter().GetResult(). Calling\n# Task.Wait() instead deadlocks against the WinRT operation's own thread: it\n# threw \"Exception calling Wait ... One or more errors occurred\" and failed the\n# whole read, which is why every frame came back with no text at all.\n$ErrorActionPreference = 'Stop'\n$Path = ([System.IO.Path]::GetFullPath(($Path -replace '/', '\\')))\n# An absolute path with forward slashes: WinRT resolves a relative path against\n# the process folder and fails with UNABLE_TO_MASK_PATH.\nAdd-Type -AssemblyName System.Runtime.WindowsRuntime\n[Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null\n[Windows.Storage.Streams.IRandomAccessStream, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null\n[Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null\n[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null\n\n$methods = [System.WindowsRuntimeSystemExtensions].GetMethods()\n$asTask = @($methods | Where-Object {\n  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and\n  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'\n})\nif ($asTask.Count -eq 0) { throw 'AsTask was not found on this runtime.' }\n\nfunction Await($op, $type) {\n  $task = $asTask[0].MakeGenericMethod($type).Invoke($null, @($op))\n  $task.GetAwaiter().GetResult()\n}\n\ntry {\n  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()\n  if (-not $engine) {\n    [pscustomobject]@{ ok = $false; error = 'No OCR language is installed for this user.' } | ConvertTo-Json -Compress\n    exit 0\n  }\n  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])\n  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])\n  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])\n  $bitmap = Await ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) ([Windows.Graphics.Imaging.SoftwareBitmap])\n  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])\n\n  $all = @()\n  foreach ($line in $result.Lines) {\n    foreach ($w in $line.Words) {\n      $all += [pscustomobject]@{\n        text = ($w.Text -replace '[\\x00-\\x1f\\x7f]', ' ')\n        x = [int][math]::Round($w.BoundingRect.X)\n        y = [int][math]::Round($w.BoundingRect.Y)\n        w = [int][math]::Round($w.BoundingRect.Width)\n        h = [int][math]::Round($w.BoundingRect.Height)\n      }\n    }\n  }\n\n  # Words on the same row, left to right, become one line. Rows are matched on\n  # the middle of the word with a tolerance that scales with the picture, so a\n  # frame with text on it never reports nothing.\n  $tolerance = [math]::Max(8, [int]($decoder.PixelHeight * 0.012))\n  $rows = New-Object System.Collections.ArrayList\n  foreach ($word in ($all | Sort-Object y)) {\n    $centre = $word.y + ($word.h / 2)\n    $found = $null\n    foreach ($row in $rows) {\n      if ([math]::Abs($row.centre - $centre) -le $tolerance) { $found = $row; break }\n    }\n    if ($found) {\n      [void]$found.words.Add($word)\n      $found.centre = ($found.centre * ($found.words.Count - 1) + $centre) / $found.words.Count\n    } else {\n      $row = [pscustomobject]@{ centre = $centre; words = (New-Object System.Collections.ArrayList) }\n      [void]$row.words.Add($word)\n      [void]$rows.Add($row)\n    }\n  }\n  $lines = @()\n  foreach ($row in $rows) {\n    $sorted = @($row.words | Sort-Object x)\n    $text = (($sorted | ForEach-Object { $_.text }) -join ' ') -replace '\\s+', ' '\n    $x = ($sorted | Measure-Object -Property x -Minimum).Minimum\n    $y = ($sorted | Measure-Object -Property y -Minimum).Minimum\n    $right = ($sorted | ForEach-Object { $_.x + $_.w } | Measure-Object -Maximum).Maximum\n    $bottom = ($sorted | ForEach-Object { $_.y + $_.h } | Measure-Object -Maximum).Maximum\n    $lines += [pscustomobject]@{\n      text = $text.Trim()\n      x = [int]$x\n      y = [int]$y\n      w = [int]($right - $x)\n      h = [int]($bottom - $y)\n      words = $sorted\n    }\n  }\n\n  [pscustomobject]@{\n    ok = $true\n    width = $decoder.PixelWidth\n    height = $decoder.PixelHeight\n    lang = $engine.RecognizerLanguage.LanguageTag\n    lines = @($lines | Where-Object { $_.text })\n    words = @($all)\n  } | ConvertTo-Json -Depth 6 -Compress -ErrorAction Stop\n} catch {\n  [pscustomobject]@{ ok = $false; error = ($_.Exception.Message -replace '[\\x00-\\x1f\\x7f]', ' ') } | ConvertTo-Json -Compress\n}\n"
}

/** JSON.parse, but tolerant of a raw control character inside a string.
 *  ConvertTo-Json escapes most of them and not all: one stray \u001b or tab in a
 *  recognised line used to fail the whole frame with "Bad control character in
 *  string literal". Those characters are escaped, then the object is parsed; a
 *  trailing fragment after the object is cut off before the last attempt. */
export function parseOcrJson(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  if (start === -1) throw new Error('no JSON object in the OCR output');
  const body = escapeControlChars(raw.slice(start));
  try {
    return JSON.parse(body);
  } catch (firstError) {
    // PowerShell can append a warning or stop partway through its output. Try
    // each object boundary from the end so a trailing fragment cannot hide a
    // complete OCR result.
    let end = body.lastIndexOf('}');
    while (end > 0) {
      try {
        return JSON.parse(body.slice(0, end + 1));
      } catch {
        end = body.lastIndexOf('}', end - 1);
      }
    }
    throw new Error(`the OCR output is not JSON: ${firstError.message}`);
  }
}

/** Read a PNG/JPEG with the desktop's own OCR. Windows only; the caller gets a
 *  clear reason instead of an empty screen when it is unavailable. */
export function ocrImage(file) {
  if (!IS_WINDOWS) return Promise.resolve({ ok: false, width: 0, height: 0, lines: [], words: [], error: 'OCR needs Windows.' });
  fs.mkdirSync(DATA, { recursive: true });
  // Rewrite the script when it changes: an older copy left on disk keeps
  // emitting its old output for every console that already ran the mirror.
  const script = ocrScript();
  try {
    if (!fs.existsSync(OCR_SCRIPT) || fs.readFileSync(OCR_SCRIPT, 'utf8') !== script) fs.writeFileSync(OCR_SCRIPT, script);
  } catch {
    /* the run below reports the real problem */
  }
  return new Promise((resolve) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', OCR_SCRIPT, '-Path', file],
      { windowsHide: true }
    );
    let out = '';
    let err = '';
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      done({ ok: false, width: 0, height: 0, lines: [], words: [], error: 'OCR timed out.' });
    }, OCR_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', (error) => done({ ok: false, width: 0, height: 0, lines: [], words: [], error: error.message }));
    child.on('close', () => {
      const raw = out.trim();
      if (!raw) {
        return done({ ok: false, width: 0, height: 0, lines: [], words: [], error: str(err || 'OCR returned nothing.', 300) });
      }
      try {
        const parsed = parseOcrJson(raw);
        if (!parsed.ok) return done({ ok: false, width: 0, height: 0, lines: [], words: [], error: str(parsed.error || 'OCR failed.', 300) });
        const lines = (parsed.lines || []).map((line) => ({
          text: line.text,
          x: Number(line.x) || 0,
          y: Number(line.y) || 0,
          w: Number(line.w) || 0,
          h: Number(line.h) || 0,
          words: line.words || [],
        }));
        const flat = [];
        for (const line of lines) for (const word of line.words || []) flat.push(word);
        done({ ok: true, width: Number(parsed.width) || 0, height: Number(parsed.height) || 0, lines, words: flat, lang: parsed.lang || '' });
      } catch (error) {
        done({ ok: false, width: 0, height: 0, lines: [], words: [], error: `Unreadable OCR output: ${error.message}` });
      }
    });
  });
}

/* ------------------------------------------------------- OCR output repair */

// Every control character inside a JSON string becomes its escape sequence,
// and the string structure is left alone. A raw \u0007 or \u001b in a
// recognised line used to fail the whole frame with "Bad control character in
// string literal"; escaping it first keeps the read.
export function escapeControlChars(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const char of String(text ?? '')) {
    if (inString) {
      const code = char.codePointAt(0);
      if (code < 0x20 || code === 0x7f) {
        // A raw control immediately after a backslash is still invalid JSON.
        // Preserve that backslash as text, then encode the control itself.
        if (escaped) out = `${out.slice(0, -1)}\\\\`;
        escaped = false;
        out += `\\u${code.toString(16).padStart(4, '0')}`;
        continue;
      }
      if (escaped) {
        out += char;
        escaped = false;
        continue;
      }
      if (char === '\\') {
        out += char;
        escaped = true;
        continue;
      }
      if (char === '"') {
        out += char;
        inString = false;
        continue;
      }
      out += char;
      continue;
    }
    if (char === '"') inString = true;
    out += char;
  }
  return out;
}

/* --------------------------------------------------------------- ingestion */

function decodeDataUrl(dataUrl) {
  const match = /^data:image\/(png|jpeg|jpg);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!match) return null;
  const type = match[1] === 'png' ? 'png' : 'jpg';
  const buffer = Buffer.from(match[2], 'base64');
  if (!buffer.length || buffer.length > MAX_FRAME_BYTES) return null;
  return { type, buffer };
}

function mergeProfiles(app, fresh, { width, height }) {
  const key = appKey(app);
  const bucket = state.profiles[key] || { app: key, label: str(app, 80), updatedAt: null, width, height, elements: [] };
  const byKey = new Map(bucket.elements.map((element) => [element.key, element]));
  for (const element of fresh) {
    const existing = byKey.get(element.key);
    if (existing) {
      existing.text = element.text;
      existing.role = element.role;
      existing.confidence = Math.max(existing.confidence, element.confidence);
      existing.x = element.x;
      existing.y = element.y;
      existing.w = element.w;
      existing.h = element.h;
      existing.hits += 1;
      existing.lastSeen = element.lastSeen;
      byKey.set(element.key, existing);
    } else {
      byKey.set(element.key, element);
    }
  }
  const merged = [...byKey.values()].sort((a, b) => b.lastSeen - a.lastSeen || a.y - b.y).slice(0, MAX_ELEMENTS);
  bucket.elements = merged;
  bucket.updatedAt = Date.now();
  bucket.width = width || bucket.width;
  bucket.height = height || bucket.height;
  state.profiles[key] = bucket;
  state.apps[key] = {
    key,
    label: bucket.label,
    frames: (state.apps[key]?.frames || 0) + 1,
    lastSeen: Date.now(),
    elements: merged.length,
  };
  return merged;
}

function frameView(frame) {
  return {
    ...frame,
    image: `/api/mirror/frames/${encodeURIComponent(frame.id)}`,
  };
}

function rememberFrame(frame) {
  state.lastFrame = frame;
  state.recentFrames.push(frame);
  if (state.recentFrames.length > MAX_RECENT_FRAMES) {
    state.recentFrames.splice(0, state.recentFrames.length - MAX_RECENT_FRAMES);
  }
}

function updateFrame(id, patch) {
  const index = state.recentFrames.findIndex((frame) => frame.id === id);
  const old = index >= 0 ? state.recentFrames[index] : state.lastFrame?.id === id ? state.lastFrame : null;
  if (!old) return null;
  const updated = { ...old, ...patch };
  if (index >= 0) state.recentFrames[index] = updated;
  if (state.lastFrame?.id === id) state.lastFrame = updated;
  return updated;
}

function saveFrame(dataUrl, app, laneId) {
  ensureMirror();
  const decoded = decodeDataUrl(dataUrl);
  if (!decoded) return { error: 'A PNG or JPEG data URL is required (max 8 MB).' };
  const id = uid('frame');
  const file = path.join(FRAMES, `${id}.${decoded.type}`);
  fs.writeFileSync(file, decoded.buffer);
  const lane = clampLane(laneId);
  const laneRecord = lane ? state.lanes[lane - 1] : null;
  const frame = {
    id,
    app: appKey(app),
    label: str(app, 80),
    laneId: lane,
    laneName: laneRecord?.name || '',
    project: laneRecord?.project || '',
    at: Date.now(),
    file: path.relative(ROOT, file).split(path.sep).join('/'),
    type: decoded.type,
    readOk: null,
    readState: 'queued',
    error: '',
  };
  rememberFrame(frame);
  state.stats.frames += 1;
  return { task: { id, file, app: frame.label, lane, model: '', started: Date.now(), beforeRev: lane ? state.lanes[lane - 1].progress : 0 }, frame };
}

/**
 * Read and profile one saved screenshot. The frame is already visible to the
 * other tabs, so slow OCR never holds back the screenshot timeline.
 */
async function processFrame(task) {
  const { id, file, app, lane, model = '', started = Date.now(), beforeRev = 0 } = task;
  try {
    const reading = updateFrame(id, { readState: 'reading' });
    if (reading) publishMirror({ type: 'frame', frame: frameView(reading) });
    const read = await ocrImage(file);
    const before = lane ? state.lanes[lane - 1] : null;
    const elapsed = Date.now() - started;

    if (!read.ok) {
      const error = str(read.error, 300);
      const updated = updateFrame(id, { readOk: false, readState: 'failed', error });
      state.stats.ocrRuns += 1;
      state.stats.lastOcrAt = Date.now();
      state.stats.lastError = error;
      markDirty();
      schedulePersist();
      addTimeline({ kind: 'frame', laneId: lane, text: `Frame ${id} could not be read: ${error}` });
      const result = { ok: false, error, frame: id, file: path.relative(ROOT, file).split(path.sep).join('/'), readState: 'failed' };
      if (updated) publishMirror({ type: 'frame', frame: frameView(updated), result });
      return result;
    }

    state.stats.ocrRuns += 1;
    state.stats.ocrMs = Math.round(state.stats.ocrMs * 0.8 + elapsed * 0.2);
    state.stats.lastOcrAt = Date.now();
    state.stats.lastError = '';
    if (model) state.model = str(model, 120);
    const updated = updateFrame(id, { readOk: true, readState: 'read', error: '' });

    const lines = groupWordsToLines(read.words, { tolerance: Math.max(8, Math.round(read.height * 0.012)) });
    const profiles = buildProfiles(lines, { app, width: read.width, height: read.height });
    const elements = mergeProfiles(app, profiles, { width: read.width, height: read.height });
    const popup = detectPopup(elements);
    let approval = null;
    if (popup) {
      const already = state.approvals.find(
        (item) => item.signature === popup.signature && item.status === 'pending' && item.laneId === lane
      );
      approval = already || createApproval({
        laneId: lane,
        question: popup.question,
        options: popup.actions.map((action) => action.label),
        source: 'screen',
        signature: popup.signature,
        frame: updated?.file || path.relative(ROOT, file).split(path.sep).join('/'),
      });
    }

    if (before && before.status === 'watching') {
      before.step = summarizeStep(elements, before.step);
      if (before.progress < beforeRev) before.progress = beforeRev;
      before.updatedAt = Date.now();
    }

    addTimeline({
      kind: approval ? 'approval' : 'frame',
      laneId: lane,
      text: approval
        ? `Asking for approval in ${appKey(app)}: ${approval.question}`
        : `Read ${elements.length} elements in ${appKey(app)} (${read.lang || 'ocr'})`,
    });
    markDirty();
    schedulePersist();

    const result = {
      ok: true,
      frame: path.relative(ROOT, file).split(path.sep).join('/'),
      width: read.width,
      height: read.height,
      lang: read.lang,
      ms: elapsed,
      elements,
      fresh: profiles,
      popup,
      approval,
      lane: lane ? state.lanes[lane - 1] : null,
    };
    if (updated) publishMirror({ type: 'frame', frame: frameView(updated), result });
    return result;
  } catch (error) {
    const message = str(error?.message || error, 300);
    const updated = updateFrame(id, { readOk: false, readState: 'failed', error: message });
    state.stats.ocrRuns += 1;
    state.stats.lastOcrAt = Date.now();
    state.stats.lastError = message;
    markDirty();
    schedulePersist();
    addTimeline({ kind: 'frame', laneId: lane, text: `Frame ${id} could not be read: ${message}` });
    const result = { ok: false, error: message, frame: id, readState: 'failed' };
    if (updated) publishMirror({ type: 'frame', frame: frameView(updated), result });
    return result;
  }
}

function startOcrQueue() {
  if (ocrRunning) return;
  ocrRunning = true;
  void (async () => {
    try {
      while (ocrQueue.length) await processFrame(ocrQueue.shift());
    } finally {
      ocrRunning = false;
      if (ocrQueue.length) startOcrQueue();
    }
  })();
}

function enqueueFrame(task) {
  // A live screen can change while Windows OCR is reading its last image. Keep
  // that image and the newest one; stale queued screenshots do not block fresh
  // information from the active app.
  let skipped = false;
  while (ocrQueue.length) {
    const dropped = ocrQueue.shift();
    const frame = updateFrame(dropped.id, { readOk: false, readState: 'skipped', error: 'OCR skipped because a newer screenshot arrived.' });
    if (frame) {
      skipped = true;
      publishMirror({ type: 'frame', frame: frameView(frame) });
    }
  }
  if (skipped) {
    markDirty();
    schedulePersist();
  }
  ocrQueue.push(task);
  startOcrQueue();
}

/** Save and publish a screenshot immediately, then OCR the freshest queued frame. */
export function captureFrame({ dataUrl, app = 'unknown', laneId = 0, model = '' } = {}) {
  const saved = saveFrame(dataUrl, app, laneId);
  if (saved.error) return { ok: false, error: saved.error };
  saved.task.model = model;
  markDirty();
  schedulePersist();
  publishMirror({ type: 'frame', frame: frameView(saved.frame) });
  enqueueFrame(saved.task);
  return { ok: true, frame: frameView(saved.frame), readState: 'queued' };
}

/** Backwards-compatible synchronous API used by callers that need OCR output. */
export async function ingestFrame({ dataUrl, app = 'unknown', laneId = 0, model = '' } = {}) {
  const saved = saveFrame(dataUrl, app, laneId);
  if (saved.error) return { ok: false, error: saved.error };
  saved.task.model = model;
  return processFrame(saved.task);
}

function summarizeStep(elements, fallback) {
  const heading = elements.find((element) => element.role === 'heading');
  const field = elements.find((element) => element.role === 'field');
  if (field) return `Filling ${field.text.replace(/[:：]\s*$/, '')}`;
  if (heading) return `On ${heading.text}`;
  return fallback;
}

/* ------------------------------------------------------------------- lanes */

export function setLane(id, patch = {}) {
  ensureMirror();
  const lane = state.lanes[clampLane(id) - 1];
  if (!lane) return { ok: false, error: 'A lane from 1 to 5 is required.' };
  for (const key of ['name', 'project', 'program', 'step']) {
    if (patch[key] !== undefined) lane[key] = str(patch[key], 160);
  }
  if (patch.status !== undefined) {
    lane.status = ['idle', 'watching', 'running', 'waiting', 'blocked', 'done'].includes(patch.status)
      ? patch.status
      : lane.status;
  }
  if (patch.progress !== undefined) lane.progress = Math.max(0, Math.min(100, Number(patch.progress) || 0));
  lane.updatedAt = Date.now();
  markDirty();
  schedulePersist();
  return { ok: true, lane };
}

export function addThought({ laneId = 0, text = '' } = {}) {
  ensureMirror();
  const clean = str(text, 600).trim();
  if (!clean) return { ok: false, error: 'A thought needs text.' };
  const lane = clampLane(laneId) ? state.lanes[laneId - 1] : null;
  const entry = { id: uid('thought'), laneId: clampLane(laneId), laneName: lane?.name || '', text: clean, at: Date.now() };
  if (lane) {
    lane.thoughts.push(entry);
    lane.thoughts = lane.thoughts.slice(-MAX_THOUGHTS);
    lane.updatedAt = Date.now();
  }
  addTimeline({ kind: 'thought', laneId: clampLane(laneId), text: clean });
  markDirty();
  schedulePersist();
  return { ok: true, thought: entry };
}

export function addNote({ laneId = 0, text = '', pinned = false } = {}) {
  ensureMirror();
  const clean = str(text, 600).trim();
  if (!clean) return { ok: false, error: 'A note needs text.' };
  // Repeat notes keep one row and a count, so a reminder that keeps mattering
  // does not fill the panel with copies of itself.
  const existing = state.notes.find(
    (note) => note.laneId === clampLane(laneId) && note.text.toLowerCase() === clean.toLowerCase()
  );
  if (existing) {
    existing.count += 1;
    existing.at = Date.now();
    markDirty();
    schedulePersist();
    return { ok: true, note: existing, repeated: true };
  }
  const note = { id: uid('note'), laneId: clampLane(laneId), text: clean, pinned: Boolean(pinned), count: 1, at: Date.now() };
  state.notes.unshift(note);
  state.notes = state.notes.slice(0, 200);
  markDirty();
  schedulePersist();
  return { ok: true, note };
}

export function removeNote(id) {
  ensureMirror();
  const before = state.notes.length;
  state.notes = state.notes.filter((note) => note.id !== id);
  if (state.notes.length === before) return { ok: false, error: 'No such note.' };
  markDirty();
  schedulePersist();
  return { ok: true };
}

function addTimeline(event) {
  state.timeline.push({ id: uid('ev'), at: Date.now(), ...event });
  state.timeline = state.timeline.slice(-MAX_TIMELINE);
}

/* --------------------------------------------------------------- approvals */

export function createApproval({ laneId = 0, question = '', options = [], source = 'agent', signature = '', frame = '' } = {}) {
  ensureMirror();
  const clean = str(question, 300).trim();
  if (!clean) return null;
  const approval = {
    id: uid('ask'),
    laneId: clampLane(laneId),
    question: clean,
    options: (Array.isArray(options) ? options : []).map((option) => str(option, 60)).filter(Boolean).slice(0, 6),
    source: source === 'screen' ? 'screen' : 'agent',
    signature: str(signature, 40),
    frame: str(frame, 300),
    status: 'pending',
    choice: '',
    createdAt: Date.now(),
    decidedAt: null,
  };
  if (!approval.options.length) approval.options = ['Accept', 'Deny'];
  state.approvals.unshift(approval);
  state.approvals = state.approvals.slice(0, 80);
  const lane = approval.laneId ? state.lanes[approval.laneId - 1] : null;
  if (lane) lane.status = 'waiting';
  addTimeline({ kind: 'approval', laneId: approval.laneId, text: `Waiting on: ${clean}` });
  markDirty();
  schedulePersist();
  return approval;
}

export function decideApproval(id, { decision = 'accept', choice = '' } = {}) {
  ensureMirror();
  const approval = state.approvals.find((item) => item.id === id);
  if (!approval) return { ok: false, error: 'No such approval.' };
  if (approval.status !== 'pending') return { ok: false, error: `Already ${approval.status}.` };
  const accepted = decision !== 'deny';
  approval.status = accepted ? 'accepted' : 'denied';
  approval.choice = str(choice || (accepted ? approval.options[0] : approval.options[approval.options.length - 1]), 80);
  approval.decidedAt = Date.now();
  const lane = approval.laneId ? state.lanes[approval.laneId - 1] : null;
  if (lane && lane.status === 'waiting') lane.status = accepted ? 'running' : 'blocked';
  addTimeline({
    kind: 'decision',
    laneId: approval.laneId,
    text: `${accepted ? 'Accepted' : 'Denied'}: ${approval.question}`,
  });
  const pending = waiters.get(id);
  if (pending) {
    waiters.delete(id);
    pending.resolve({ ok: true, status: approval.status, approval, waited: false });
  }
  markDirty();
  schedulePersist();
  return { ok: true, approval };
}

/** Block until a decision arrives. Resolves pending (not rejected) on timeout,
 *  so a caller can decide to keep waiting instead of losing the question. */
export function waitApproval(id, { timeoutMs = 25000 } = {}) {
  ensureMirror();
  const approval = state.approvals.find((item) => item.id === id);
  if (!approval) return Promise.resolve({ ok: false, error: 'No such approval.' });
  if (approval.status !== 'pending') {
    return Promise.resolve({ ok: true, status: approval.status, approval, waited: false });
  }
  return new Promise((resolve) => {
    const finish = (value) => {
      clearTimeout(timer);
      waiters.delete(id);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: true, status: 'pending', approval, waited: true }), Math.max(1000, Math.min(timeoutMs, 120000)));
    timer.unref?.();
    waiters.set(id, { resolve: (value) => finish(value) });
  });
}

/* ------------------------------------------------------------------ files */

/** Write extracted data where it belongs: library/<project>/<kind>/<name>.
 *  Confined to the mirror library, so a lane label can never escape it. */
export function saveExtract({ laneId = 0, name = '', content = '', kind = 'note' } = {}) {
  ensureMirror();
  const lane = clampLane(laneId) ? state.lanes[laneId - 1] : null;
  const project = (lane?.project || lane?.name || 'unassigned').replace(/[^a-zA-Z0-9._ -]/g, '').trim() || 'unassigned';
  const folder = ['note', 'data', 'code', 'report'].includes(kind) ? kind : 'note';
  const base = (String(name || 'extract').replace(/[^a-zA-Z0-9._ -]/g, '').trim() || 'extract').slice(0, 60);
  const ext = /\.[a-z0-9]{1,6}$/i.test(base) ? '' : folder === 'data' ? '.csv' : folder === 'code' ? '.txt' : '.md';
  const dir = path.join(LIBRARY, project, folder);
  fs.mkdirSync(dir, { recursive: true });
  let file = path.join(dir, `${base}${ext}`);
  if (fs.existsSync(file)) file = path.join(dir, `${base}-${Date.now().toString(36)}${ext}`);
  fs.writeFileSync(file, str(content, 400000));
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  addTimeline({ kind: 'file', laneId: clampLane(laneId), text: `Saved ${rel}` });
  markDirty();
  schedulePersist();
  return { ok: true, path: rel, file, project, folder };
}

/* ------------------------------------------------------------------ decks */

/** Slides built from what the mirror has actually seen: the lane, its step,
 *  the apps it touched and the elements on screen. */
export function buildDeck({ laneId = 0, title = '', frames = [] } = {}) {
  ensureMirror();
  const lane = clampLane(laneId) ? state.lanes[laneId - 1] : state.lanes[0];
  const apps = Object.values(state.apps).sort((a, b) => b.lastSeen - a.lastSeen).slice(0, 6);
  const elements = Object.values(state.profiles)
    .flatMap((bucket) => bucket.elements || [])
    .sort((a, b) => b.lastSeen - a.lastSeen)
    .slice(0, 40);
  const interactive = elements.filter((element) => element.interactive);
  const slides = [];
  slides.push({
    title: title || lane.name,
    body: [
      lane.project ? `Project: ${lane.project}` : 'Project: unassigned',
      lane.program ? `Program: ${lane.program}` : 'Program: (not labelled)',
      `Step: ${lane.step || 'not started'} · ${Math.round(lane.progress)}%`,
      `Built ${new Date().toLocaleString()}`,
    ],
  });
  if (apps.length) {
    slides.push({ title: 'What the mirror watched', body: apps.map((app) => `${app.label} — ${app.frames} frames, ${app.elements} elements`) });
  }
  if (interactive.length) {
    slides.push({
      title: 'Controls on screen',
      body: interactive.slice(0, 8).map((element) => `${element.role}: ${element.text}`),
    });
  }
  const notes = state.notes.filter((note) => !lane.id || note.laneId === lane.id).slice(0, 6);
  if (notes.length) slides.push({ title: 'Notes to repeat', body: notes.map((note) => `${note.text}${note.count > 1 ? ` (×${note.count})` : ''}`) });
  const thoughts = (lane.thoughts || []).slice(-6);
  if (thoughts.length) slides.push({ title: 'Latest thinking', body: thoughts.map((thought) => thought.text) });
  const decisions = state.approvals.filter((approval) => approval.laneId === lane.id).slice(0, 6);
  if (decisions.length) {
    slides.push({
      title: 'Decisions',
      body: decisions.map((approval) => `${approval.status}: ${approval.question}${approval.choice ? ` → ${approval.choice}` : ''}`),
    });
  }
  slides.push({ title: 'Where this leaves us', body: [`${state.stats.frames} frames read · ${state.stats.ocrRuns} OCR passes · ${state.stats.ocrMs} ms average`] });

  // The screens behind the labels, oldest first. Only frames this mirror wrote
  // are accepted: an id that is not a frame file is dropped, never read.
  const pictures = (Array.isArray(frames) ? frames : [])
    .map((id) => String(id || '').replace(/[^\w-]/g, ''))
    .filter((id) => id && state.recentFrames.some((frame) => frame.id === id && frame.readOk !== false) && frameFile(id))
    .slice(0, 8)
    .map((id) => ({
      title: 'What the reader saw',
      body: [(state.recentFrames.find((frame) => frame.id === id)?.label || 'a program on this machine') + ' — the frame these labels were read from'],
      image: `/api/mirror/frames/${encodeURIComponent(id)}`,
    }));
  // Pictures go after the first slide: a title card, then the evidence, then
  // the rest of what the lane holds.
  slides.splice(1, 0, ...pictures);

  const html = deckHtml({ title: title || lane.name, slides });
  fs.mkdirSync(DECKS, { recursive: true });
  const name = `${appKey(title || lane.name)}-${Date.now().toString(36)}.html`;
  fs.writeFileSync(path.join(DECKS, name), html);
  addTimeline({ kind: 'deck', laneId: lane.id, text: `Deck ${name} (${slides.length} slides)` });
  markDirty();
  schedulePersist();
  return { ok: true, name, url: `/api/mirror/decks/${encodeURIComponent(name)}`, slides };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** A self-contained deck: arrow keys, no network, no build step. */
export function deckHtml({ title = 'Mirror deck', slides = [] } = {}) {
  const safeSlides = Array.isArray(slides) ? slides : [];
  const body = safeSlides
    .map(
      (slide, index) => `<section class="slide${index === 0 ? ' active' : ''}${slide.image ? ' has-image' : ''}">
      <span class="num">${index + 1} / ${safeSlides.length}</span>
      <h1>${escapeHtml(slide.title)}</h1>
      ${slide.image ? `<img class="shot" src="${escapeHtml(slide.image)}" alt="${escapeHtml(slide.body?.[0] || 'a frame the mirror read')}" />` : ''}
      <ul>${(slide.body || []).map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>
    </section>`
    )
    .join('\n');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" /><title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b0f16; color: #e8eef7; font: 18px/1.5 "Segoe UI", system-ui, sans-serif; }
  .deck { position: relative; width: 100vw; height: 100vh; overflow: hidden; }
  .slide { position: absolute; inset: 0; padding: 8vh 9vw; display: none; flex-direction: column; gap: 1.4rem; }
  .slide.active { display: flex; }
  .slide h1 { font-size: clamp(28px, 4.4vw, 62px); line-height: 1.1; margin: 0; letter-spacing: -0.02em; }
  .slide ul { margin: 0; padding-left: 1.2em; max-width: 62ch; }
  .slide li { margin: 0.5em 0; color: #c3d0e2; }
  .num { position: absolute; top: 4vh; right: 5vw; color: #6d7f96; font-size: 14px; letter-spacing: .08em; }
  .bar { position: fixed; left: 0; bottom: 0; height: 3px; background: #4c8dff; transition: width .2s ease; }
  .hint { position: fixed; bottom: 14px; right: 18px; color: #55657a; font-size: 12px; }
  .slide.has-image { gap: 1rem; }
  .slide.has-image ul { max-width: none; }
  .slide .shot { max-width: 100%; max-height: 54vh; object-fit: contain; border: 1px solid #22303f; border-radius: 10px; background: #06090f; align-self: flex-start; }
</style></head>
<body><div class="deck">
${body}
<div class="bar" id="bar"></div><div class="hint">← → to move</div>
</div>
<script>
  const slides = [...document.querySelectorAll('.slide')];
  let index = 0;
  function show(next) {
    index = Math.max(0, Math.min(slides.length - 1, next));
    slides.forEach((slide, i) => slide.classList.toggle('active', i === index));
    document.getElementById('bar').style.width = ((index + 1) / slides.length) * 100 + '%';
  }
  addEventListener('keydown', (event) => {
    if (event.key === 'ArrowRight' || event.key === ' ') show(index + 1);
    if (event.key === 'ArrowLeft') show(index - 1);
  });
  show(0);
</script></body></html>`;
}

/* ------------------------------------------------------------------- read */

export function mirrorState() {
  ensureMirror();
  const appList = Object.values(state.apps).sort((a, b) => b.lastSeen - a.lastSeen);
  return {
    ok: true,
    rev: state.rev,
    model: state.model,
    activeLane: state.activeLane,
    lanes: state.lanes,
    notes: state.notes,
    approvals: state.approvals,
    timeline: state.timeline.slice(-60).reverse(),
    apps: appList,
    profiles: Object.values(state.profiles).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)),
    lastFrame: state.lastFrame,
    recentFrames: state.recentFrames.slice(-MAX_RECENT_FRAMES),
    stats: state.stats,
    pending: state.approvals.filter((approval) => approval.status === 'pending').length,
  };
}

export function setMirrorSettings({ model, activeLane } = {}) {
  ensureMirror();
  if (model !== undefined) state.model = str(model, 120);
  if (activeLane !== undefined && clampLane(activeLane)) state.activeLane = clampLane(activeLane);
  markDirty();
  schedulePersist();
  return { ok: true, model: state.model, activeLane: state.activeLane };
}

export function readDeck(name) {
  const safe = path.basename(String(name || ''));
  if (!/^[a-z0-9._-]+\.html$/i.test(safe)) return null;
  const file = path.join(DECKS, safe);
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf8');
}

// The picture behind `lastFrame`, or a frame named by id, when it is a frame
// this mirror wrote (never an arbitrary path from the request).
export function frameFile(id) {
  ensureMirror();
  const safe = String(id || '').replace(/[^\w-]/g, '');
  if (!safe) return null;
  for (const ext of ['png', 'jpg']) {
    const file = path.join(FRAMES, `${safe}.${ext}`);
    if (fs.existsSync(file)) return { file, type: ext === 'png' ? 'image/png' : 'image/jpeg' };
  }
  return null;
}

export function mirrorDirs() {
  return { DATA, FRAMES, DECKS, LIBRARY };
}

export function resetMirrorForTest() {
  loaded = false;
  state.rev = 0;
  state.model = '';
  state.activeLane = 1;
  state.lanes = Array.from({ length: LANE_COUNT }, (_, i) => laneTemplate(i + 1));
  state.notes = [];
  state.approvals = [];
  state.timeline = [];
  state.apps = {};
  state.profiles = {};
  state.stats = { frames: 0, ocrRuns: 0, ocrMs: 0, lastOcrAt: null, lastError: '' };
  state.recentFrames = [];
  dirty = false;
}
