// Operate: let the AI drive a running program — read its fields, fill them in,
// click, type, take a screenshot and check the result.
//
// Two rules keep this from being a loose mouse:
//   1. Live input only happens while the operator has armed it in this process.
//      A restart disarms it, and nothing is ever armed by default.
//   2. Every live step is written to a log with the window it ran against and a
//      screenshot taken straight after, so a wrong click is visible afterwards.
// Planning (dry run) and inspection never send input.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  executeStep,
  findEditableControls,
  findUiElement,
  readFocusedElement,
  readForegroundWindow,
  readWindowText,
} from './automation.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.resolve(process.env.SIGHTLINE_WORKBENCH_DATA || path.join(ROOT, 'data', 'workbench'));
const SHOTS = path.join(DATA, 'shots');
const IS_WINDOWS = process.platform === 'win32';
const MAX_LOG = 120;

const state = {
  armed: false,
  armedAt: null,
  log: [],
  lastShot: null,
};

const now = () => Date.now();
const text = (value, limit = 200) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);

function note(entry) {
  const row = { id: `op_${crypto.randomBytes(4).toString('hex')}`, at: now(), ...entry };
  state.log.unshift(row);
  if (state.log.length > MAX_LOG) state.log.length = MAX_LOG;
  return row;
}

function ensureShots() {
  fs.mkdirSync(SHOTS, { recursive: true });
}

/* ------------------------------------------------------------------- arm */

export function armOperate({ allow = true } = {}) {
  state.armed = allow !== false;
  state.armedAt = state.armed ? now() : null;
  note({ kind: 'arm', ok: true, text: state.armed ? 'Live operation armed' : 'Live operation disarmed' });
  return { ok: true, armed: state.armed, at: state.armedAt };
}

export function disarmOperate() {
  return armOperate({ allow: false });
}

export function operateState() {
  return {
    ok: true,
    armed: state.armed,
    armedAt: state.armedAt,
    platform: process.platform,
    shots: state.log.filter((entry) => entry.shot).slice(0, 10).map((entry) => ({ id: entry.id, at: entry.at, shot: entry.shot, text: entry.text })),
    log: state.log.slice(0, 30),
    lastShot: state.lastShot,
    limits: [
      'Live steps run only while armed, and arming lasts until the console restarts or you disarm it.',
      'Text goes to whatever has focus: a field step clicks the field by name first.',
      'A screenshot is taken after every live step.',
    ],
  };
}

/* ---------------------------------------------------------------- capture */

function run(command, args, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, stdout: '', stderr: error.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* gone */
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });
}

export async function shot() {
  ensureShots();
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
  const file = path.join(SHOTS, name);
  if (!IS_WINDOWS) return { ok: false, error: 'Screenshots need Windows on this build.' };
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$bmp.Save('${file.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()
Write-Output 'shot'
`;
  const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeoutMs: 20000 });
  if (!result.ok || !fs.existsSync(file)) {
    return { ok: false, error: `Screenshot failed: ${(result.stderr || result.stdout || 'no output').trim().slice(0, 300)}` };
  }
  // The program the picture belongs to: whatever was in front when it was taken,
  // so the box can show a name beside the screenshot before the mirror has run.
  const foreground = await readForegroundWindow().catch(() => null);
  const app = text(foreground?.title, 120);
  const program = text(foreground?.process, 120);
  state.lastShot = { name, at: now(), app, program };
  return { ok: true, name, app, program, url: `/api/operate/shots/${encodeURIComponent(name)}`, file, bytes: fs.statSync(file).size };
}

export function shotFile(name) {
  const safe = path.basename(String(name || ''));
  if (!/^[\w.-]+\.png$/.test(safe)) return null;
  const file = path.join(SHOTS, safe);
  return fs.existsSync(file) ? file : null;
}

/* ----------------------------------------------------------------- inspect */

export async function inspectWindow({ window: target = '' } = {}) {
  const foreground = await readForegroundWindow().catch(() => null);
  const wanted = text(target, 120) || text(foreground?.title, 120);
  const found = await findEditableControls({ window: wanted }).catch((error) => ({ found: false, controls: [], reason: error.message }));
  const controls = Array.isArray(found.controls) ? found.controls : [];
  const entry = {
    title: wanted,
    found: Boolean(found.found),
    loose: Boolean(found.loose),
    reason: found.reason || (found.loose ? 'matched loosely: the app exposes no proper edit controls' : ''),
    controls: controls.map((control) => ({
      name: text(control.name, 120),
      controlType: control.controlType,
      readonly: Boolean(control.readonly),
      x: control.x,
      y: control.y,
      width: control.width,
      height: control.height,
    })),
  };
  note({ kind: 'inspect', ok: entry.found, text: `${wanted || 'foreground'}: ${entry.controls.length} editable control(s)` });
  return { ok: true, window: entry, foreground: foreground ? { title: foreground.title, process: foreground.process, handle: foreground.handle } : null };
}

/* -------------------------------------------------------------------- plan */

// `Name = Dan` or `Name: Dan` per line, or an object. Pure, so the shape of a
// plan can be tested without a desktop.
export function parseFields(input) {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return Object.entries(input)
      .map(([name, value]) => ({ name: text(name, 80), value: String(value ?? '') }))
      .filter((field) => field.name);
  }
  return String(input || '')
    .split('\n')
    .map((line) => {
      const match = /^\s*([^=:]{1,80}?)\s*[=:]\s*(.*)$/.exec(line);
      return match ? { name: text(match[1], 80), value: match[2].trim() } : null;
    })
    .filter(Boolean);
}

export function planSteps({ fields = [], submit = '', keys = '', expect = '' } = {}) {
  const steps = [];
  for (const field of fields) {
    if (!field.name) continue;
    steps.push({ type: 'field', name: field.name, text: field.value, label: `Fill “${field.name}”` });
  }
  if (text(submit)) steps.push({ type: 'click', name: text(submit, 80), label: `Click “${text(submit, 80)}”` });
  if (text(keys)) steps.push({ type: 'key', keys: text(keys, 60), label: `Send ${text(keys, 60)}` });
  steps.push({ type: 'shot', label: 'Screenshot the result' });
  if (text(expect)) steps.push({ type: 'expect', text: text(expect, 200), label: `Look for “${text(expect, 120)}”` });
  return steps;
}

/* ----------------------------------------------------------------- operate */

function stepCtx() {
  return { live: true, runId: null, run: null, workflow: null, getTool: () => null };
}

async function clickAt(x, y, label) {
  return executeStep(
    { id: `op_${crypto.randomBytes(3).toString('hex')}`, type: 'click', name: label, params: { x: Math.round(x), y: Math.round(y) } },
    stepCtx()
  );
}

async function focusWindow(title) {
  if (!text(title)) return { ok: true, skipped: 'no window named' };
  return executeStep(
    { id: `op_${crypto.randomBytes(3).toString('hex')}`, type: 'focusWindow', name: `Focus ${title}`, params: { title }, timeoutMs: 15000 },
    stepCtx()
  );
}

// One live run. Every step records what it did and where; a screenshot follows
// each action so the outcome can be seen, not assumed.
export async function operate({ window: target = '', steps = [], live = false, expect = '' } = {}) {
  const list = Array.isArray(steps) ? steps.filter((step) => step && step.type) : [];
  if (!list.length) return { ok: false, error: 'No steps to run.' };

  if (!live) {
    const planned = list.map((step) => ({
      type: step.type,
      label: step.label || step.type,
      name: step.name || '',
      text: step.type === 'field' ? '••••' : text(step.text, 80),
      keys: step.keys || '',
      target: text(target, 120) || 'the foreground window',
    }));
    note({ kind: 'plan', ok: true, text: `Planned ${planned.length} step(s) for ${text(target) || 'the foreground window'}` });
    return { ok: true, dryRun: true, steps: planned, note: 'Nothing was sent: this is the plan. Arm to run it.' };
  }

  if (!state.armed) {
    return {
      ok: false,
      blocked: true,
      error: 'Live operation is not armed. Arm it in the Operate panel first — this is what stops a stray click.',
    };
  }

  if (!IS_WINDOWS) return { ok: false, blocked: true, error: 'Operating a program needs Windows on this build.' };

  const ran = [];
  let passed = null;
  const focus = await focusWindow(target).catch((error) => ({ error: error.message }));
  const windowTitle = text(target, 120);

  for (const step of list) {
    const started = now();
    const row = { type: step.type, label: step.label || step.type, ok: false, ms: 0, detail: '', shot: null };
    try {
      if (step.type === 'field') {
        const controls = await findEditableControls({ window: windowTitle || '' }).catch(() => ({ controls: [] }));
        const wanted = text(step.name, 80).toLowerCase();
        const match =
          (controls.controls || []).find((control) => text(control.name, 120).toLowerCase() === wanted) ||
          (controls.controls || []).find((control) => text(control.name, 120).toLowerCase().includes(wanted));
        if (!match) throw new Error(`No field named “${step.name}” in ${windowTitle || 'the foreground window'}.`);
        if (match.readonly) throw new Error(`“${step.name}” is read-only.`);
        // A control this app reports on its own, with no input paired beside
        // it, is a label or a piece of text: clicking it moves no caret, and
        // anything typed lands in whichever field still had focus. Refusing is
        // the only honest answer, because nothing can confirm where text went.
        if (match.loose && !match.paired) {
          throw new Error(
            `“${match.name}” is not a text box — this app reports it as a ${match.controlType || 'label'} with no input beside it. Nothing was typed.`
          );
        }
        await clickAt(match.x, match.y, step.name);
        // Clicking a name is not proof the caret went there: a label, a covered
        // box or a refused focus leaves focus where it was, and the text then
        // lands in the previous field. Check first, and refuse to type blind.
        const focused = await readFocusedElement().catch(() => null);
        const wantedName = text(match.name, 120).toLowerCase();
        const landedName = text(focused?.name, 120).toLowerCase();
        // The focused element must be about the size of the field. A click that
        // lands on a label or on the form background leaves the whole window
        // focused, and that window contains every point, so a plain "is the
        // point inside it" test would pass and the text would go nowhere.
        const inside =
          focused?.found &&
          focused.width > 0 &&
          focused.width <= match.width * 1.6 + 40 &&
          focused.height <= match.height * 1.8 + 24 &&
          Math.abs(focused.x - match.x) <= Math.max(24, focused.width / 2) &&
          Math.abs(focused.y - match.y) <= Math.max(18, focused.height / 2);
        const named = Boolean(landedName) && (landedName.includes(wantedName) || wantedName.includes(landedName));
        if (!focused?.found || !(named || inside)) {
          throw new Error(
            `Clicked “${match.name}” at ${match.x},${match.y} but focus went to “${focused?.name || focused?.controlType || 'nothing'}” — nothing was typed.`
          );
        }
        // A label can report itself as the focused element and still take no
        // text: the keystrokes would land in whatever was focused before, which
        // is the case that put one field's text into another field.
        const sampled =
          Math.abs(focused.x - match.x) <= 4 && Math.abs(focused.y - match.y) <= 4 && landedName === wantedName;
        if (sampled && !focused.editable) {
          throw new Error(
            `“${match.name}” took focus itself but is not an editable box (${focused.controlType || 'control'}) — nothing was typed, because the text would have gone to another field.`
          );
        }
        // Select-all is not dependable in every host: a WinForms box ignored
        // Ctrl+A and every fill inserted into the middle of the old value
        // (“DanDanDana”). Going to the end and deleting backwards needs no
        // modifier and leaves the field empty whatever it held before.
        const current = await readFocusedElement().catch(() => null);
        const known = current?.found && current.editable && typeof current.value === 'string' ? current.value.length : 0;
        // This host will not let us read the value, so the field could hold
        // anything: clear generously. Leaving a tail is how “dan@example.com”
        // became “an@example.cdana@example.com” in the field.
        const deletes = Math.min(200, Math.max(known + 8, 60));
        await executeStep(
          { id: `op_${crypto.randomBytes(3).toString('hex')}`, type: 'key', name: 'go to the end', params: { keys: 'end' } },
          stepCtx()
        );
        for (let cleared = 0; cleared < deletes; cleared += 50) {
          await executeStep(
            {
              id: `op_${crypto.randomBytes(3).toString('hex')}`,
              type: 'key',
              name: 'clear the field',
              params: { keys: '{BACKSPACE}', repeat: Math.min(50, deletes - cleared), intervalMs: 0, gapMs: 0 },
            },
            stepCtx()
          );
        }
        await executeStep(
          { id: `op_${crypto.randomBytes(3).toString('hex')}`, type: 'type', name: `type ${step.name}`, params: { text: String(step.text ?? '') } },
          stepCtx()
        );
        const typedText = String(step.text ?? '');
        const after = await readFocusedElement().catch(() => null);
        const readBack = after?.found && after.editable && typeof after.value === 'string' ? after.value : '';
        if (readBack && typedText && !readBack.includes(typedText)) {
          throw new Error(`Typed into “${match.name}” but the field now reads “${readBack.slice(0, 80)}”.`);
        }
        row.ok = true;
        row.detail = `typed ${typedText.length} character(s) into “${match.name}”${readBack ? ` (reads “${readBack.slice(0, 60)}”)` : ''}`;
      } else if (step.type === 'click') {
        const element = await findUiElement({ window: windowTitle || '', name: step.name });
        if (!element.found) throw new Error(`No control named “${step.name}” in ${windowTitle || 'the foreground window'}.`);
        await clickAt(element.x, element.y, step.name);
        row.ok = true;
        row.detail = `clicked “${element.name}” (${element.controlType}) at ${element.x},${element.y}`;
      } else if (step.type === 'key') {
        await executeStep(
          { id: `op_${crypto.randomBytes(3).toString('hex')}`, type: 'key', name: `send ${step.keys}`, params: { keys: step.keys } },
          stepCtx()
        );
        row.ok = true;
        row.detail = `sent ${step.keys}`;
      } else if (step.type === 'wait') {
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(10000, Number(step.ms) || 400))));
        row.ok = true;
        row.detail = `waited ${Number(step.ms) || 400} ms`;
      } else if (step.type === 'shot') {
        const picture = await shot();
        row.ok = picture.ok;
        row.shot = picture.url || null;
        row.detail = picture.ok ? `screenshot ${picture.name}` : picture.error;
      } else if (step.type === 'expect') {
        const read = await readWindowText({ title: windowTitle }).catch((error) => ({ text: '', error: error.message }));
        const words = text(step.text, 200);
        passed = words ? String(read.text || '').toLowerCase().includes(words.toLowerCase()) : null;
        row.ok = passed !== false;
        row.detail = words ? (passed ? `found “${words}”` : `“${words}” is not in the window`) : 'nothing to look for';
      } else {
        throw new Error(`Unknown step type: ${step.type}`);
      }
    } catch (error) {
      row.ok = false;
      row.detail = error.message;
    }
    row.ms = now() - started;
    if (step.type !== 'shot') {
      const picture = await shot().catch(() => null);
      if (picture?.ok) row.shot = picture.url;
    }
    ran.push(row);
    note({ kind: 'step', ok: row.ok, text: `${row.label}: ${row.detail}`, shot: row.shot });
    if (!row.ok) break;
  }

  if (!ran.some((row) => row.type === 'expect') && text(expect)) {
    const read = await readWindowText({ title: windowTitle }).catch(() => ({ text: '' }));
    passed = String(read.text || '').toLowerCase().includes(text(expect).toLowerCase());
  }

  return {
    ok: ran.every((row) => row.ok),
    dryRun: false,
    window: windowTitle || 'the foreground window',
    focus: focus?.error ? `focus: ${focus.error}` : 'focused',
    ran,
    passed,
    stopReason: ran.length && !ran[ran.length - 1].ok ? ran[ran.length - 1].detail : '',
  };
}

// Fill a form and see whether the program accepted it: the loop an agent needs
// to try, look, and try again.
export async function fillAndTest({ window: target = '', fields = '', submit = '', expect = '', live = false, keys = '' } = {}) {
  const parsed = parseFields(fields);
  if (!parsed.length) return { ok: false, error: 'Give at least one field as “Label = value”.' };
  const steps = planSteps({ fields: parsed, submit, expect, keys });
  const result = await operate({ window: target, steps, live, expect });
  return { ...result, fields: parsed.map((field) => field.name) };
}
