/**
 * Real evidence behind a run's goal.
 *
 * The run status and its step counts say what the plan did, not whether the
 * goal was reached. This module reads what the goal leaves behind:
 *
 *   - the saved file and its content: a goal that names a file and a folder
 *     (or a run that recorded a saved file) is checked on disk — the file must
 *     exist, and its content must hold the text the goal names;
 *   - what the window showed: a goal that names an app is checked against the
 *     window evidence the run recorded (the presenter's foreground app, step
 *     verification details, screen-review observations), and the text the goal
 *     asks to see must appear there.
 *
 * Pure reads only: it opens the named file to read its content and never writes.
 * `fileSystem`, `homeDir` and `root` are injectable so a test can point at a
 * temporary folder.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { goalApp } from './strategy.js';
import { goalAppEvidence, mentionsApp } from './goal-evidence.js';

const FILE_EXT =
  'txt|md|markdown|json|csv|tsv|log|html?|css|js|mjs|cjs|tsx?|jsx|py|rb|xml|ya?ml|pdf|png|jpe?g|gif|webp|svg|docx?|xlsx?|pptx?|zip|mp3|mp4|wav';
const EXT_RE = new RegExp(`\\.(?:${FILE_EXT})$`, 'i');
const TEXT_RE = /\.(?:txt|md|markdown|json|csv|tsv|log|html?|css|js|mjs|cjs|tsx?|jsx|py|rb|xml|ya?ml|svg)$/i;
const FOLDERS = { downloads: 'Downloads', desktop: 'Desktop', documents: 'Documents', pictures: 'Pictures', music: 'Music', videos: 'Videos' };
const MAX_READ_BYTES = 2 * 1024 * 1024;

const tidy = (value, max = 0) => {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return max && text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text;
};
const normalize = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().toLowerCase();

/** Quoted phrases in a goal: “hello world”, "hello.txt". */
export function quotedPhrases(goal = '') {
  const list = [];
  const re = /[“"]([^”"\n]{1,160})[”"]/g;
  let match;
  while ((match = re.exec(String(goal || '')))) {
    if (!list.includes(match[1])) list.push(match[1]);
  }
  return list;
}

const looksLikeFile = (value) => EXT_RE.test(String(value || '').trim()) || /[\\/]/.test(value) && EXT_RE.test(String(value).trim());

/**
 * The file a goal asks to save, with its folder resolved against the user's
 * home folder. Returns null when the goal names no file.
 */
export function goalFileTarget(goal = '', { homeDir = os.homedir() } = {}) {
  const text = String(goal || '');
  let file = '';
  const absolute = text.match(
    new RegExp(`([A-Za-z]:[\\\\/][^“”"\\n,;]*?\\.(?:${FILE_EXT}))(?=[\\s.,;:)”"']|$)`, 'i')
  );
  if (absolute) file = absolute[1].trim();
  if (!file) {
    const named = text.match(
      new RegExp(`\\b(?:as|named|called)\\s+[“"']?([A-Za-z0-9][^“”"'\\n,;]*?\\.(?:${FILE_EXT}))[”"']?(?=[\\s.,;:)’"']|$)`, 'i')
    );
    if (named) file = named[1].trim();
  }
  if (!file) {
    const quoted = quotedPhrases(text).find((entry) => EXT_RE.test(entry.trim()));
    if (quoted) file = quoted.trim();
  }
  if (!file) {
    const bare = text.match(
      new RegExp(`(?:^|[\\s“"'(])([A-Za-z0-9_-][A-Za-z0-9._-]*\\.(?:${FILE_EXT}))(?=[\\s.,;:)”"']|$)`, 'i')
    );
    if (bare) file = bare[1].trim();
  }
  if (!file) return null;

  const windowsAbsolute = /^[A-Za-z]:[\\/]/.test(file);
  const relativePath = !windowsAbsolute && /[\\/]/.test(file);
  const filename = path.basename(file);
  if (windowsAbsolute) {
    return { filename, path: file, folder: path.dirname(file), folderName: '' };
  }
  if (relativePath) {
    const resolved = path.join(homeDir, file);
    return { filename, path: resolved, folder: path.dirname(resolved), folderName: '' };
  }
  const folderMatch = text.match(/\b(Downloads|Desktop|Documents|Pictures|Music|Videos)\b/i);
  if (folderMatch) {
    const folderName = FOLDERS[folderMatch[1].toLowerCase()];
    const folder = path.join(homeDir, folderName);
    return { filename, path: path.join(folder, filename), folder, folderName };
  }
  // No folder named: the caller looks in the usual user folders.
  return { filename, path: '', folder: '', folderName: '' };
}

/** The text the goal asks to exist in the saved file. */
export function goalFileContent(goal = '', run = null) {
  const quoted = quotedPhrases(goal).filter((entry) => !looksLikeFile(entry));
  if (quoted.length) return tidy(quoted[0], 200);
  for (const step of Array.isArray(run?.steps) ? run.steps : []) {
    if (String(step?.status || '') !== 'passed') continue;
    if (!['type', 'writeTextFile'].includes(String(step?.type || ''))) continue;
    const text = tidy(step?.params?.text, 200);
    if (!text || /[\\/]/.test(text) || EXT_RE.test(text)) continue;
    return text;
  }
  return '';
}

function savedPaths(run, root) {
  const list = [];
  const push = (value) => {
    const text = String(value || '').trim();
    if (!text) return;
    const full = path.isAbsolute(text) || /^[A-Za-z]:[\\/]/.test(text) ? text : path.resolve(root, text);
    if (!list.includes(full)) list.push(full);
  };
  for (const file of Array.isArray(run?.files) ? run.files : []) push(file?.path);
  const variables = run?.variables || {};
  for (const key of ['savedTextFile', 'savedFile', 'savedImage', 'notePath']) push(variables[key]);
  return list;
}

function inspectFile(fileSystem, filePath, expectedText) {
  const result = { path: filePath, exists: false, bytes: null, modifiedAt: null, contains: null, content: '' };
  let stat;
  try {
    stat = fileSystem.statSync(filePath);
  } catch {
    return result;
  }
  if (!stat.isFile()) return result;
  result.exists = true;
  result.bytes = stat.size;
  result.modifiedAt = stat.mtime.toISOString();
  if (expectedText) {
    if (TEXT_RE.test(filePath) && stat.size <= MAX_READ_BYTES) {
      try {
        result.content = fileSystem.readFileSync(filePath, 'utf8');
      } catch {
        result.content = '';
      }
      result.contains = normalize(result.content).includes(normalize(expectedText));
    } else {
      result.contains = false;
    }
  }
  return result;
}

function fileProof({ run, goal, homeDir, root, fileSystem }) {
  const spec = goalFileTarget(goal, { homeDir });
  const saved = savedPaths(run, root);
  const asksSave = /\b(?:save|write|export|download|store)\b/i.test(String(goal || ''));
  if (!spec && !(asksSave && saved.length)) return null;
  const expected = goalFileContent(goal, run);
  const candidates = [];
  const push = (value) => {
    if (value && !candidates.includes(value)) candidates.push(value);
  };
  if (spec?.path) push(spec.path);
  if (spec && !spec.path) {
    for (const folder of ['Downloads', 'Documents', 'Desktop']) push(path.join(homeDir, folder, spec.filename));
  }
  for (const savedPath of saved) push(savedPath);
  if (!candidates.length) return null;

  const inspected = candidates.map((candidate) => inspectFile(fileSystem, candidate, expected));
  const found = inspected.find((entry) => entry.exists);

  if (!found) {
    return {
      kind: 'file',
      ok: false,
      files: inspected,
      expected: expected || '',
      what: spec
        ? `the saved file “${spec.filename}” was not found${spec.folderName ? ` in ${spec.folderName}` : ''}`
        : 'the run saved no file that exists on disk',
      summary: `no file exists at ${candidates.map((entry) => `“${entry}”`).join(' or ')}`,
      detail: candidates.join(' · '),
      tryNext: `Save the file again, then confirm “${spec?.filename || 'the saved file'}” exists with the goal's content.`,
    };
  }
  if (expected && found.contains === false) {
    return {
      kind: 'file',
      ok: false,
      files: inspected,
      expected,
      what: `the saved file “${path.basename(found.path)}” does not contain “${expected}”`,
      summary: `“${found.path}” exists (${found.bytes} bytes) but does not contain “${expected}”`,
      detail: found.content ? `the contents start with “${tidy(found.content, 120)}”` : 'the content could not be read as text',
      tryNext: `Write “${expected}” into “${found.path}”, then check the goal again.`,
    };
  }
  return {
    kind: 'file',
    ok: true,
    files: inspected,
    expected: expected || '',
    summary: `the saved file “${found.path}” exists (${found.bytes} bytes${expected ? `, contains “${expected}”` : ''})`,
    detail: '',
    what: '',
    tryNext: '',
  };
}

/** What the window evidence recorded during the run says. */
export function windowEvidence(run = {}) {
  const notes = [];
  const add = (source, value) => {
    const text = tidy(value, 400);
    if (text && !notes.some((entry) => entry.text === text)) notes.push({ source, text });
  };
  const presenter = run?.presenter || {};
  add('presenter.app.name', presenter.app?.name);
  add('presenter.app.title', presenter.app?.title);
  add('presenter.app.process', presenter.app?.process);
  add('presenter.app.detail', presenter.app?.detail);
  // The presenter's summary prose is never window evidence: it can name an app
  // in order to say the app was not there.
  for (const review of Array.isArray(run?.screenReviews) ? run.screenReviews : []) {
    add('screenReview.observed', review?.observed);
    add('screenReview.detail', review?.detail);
  }
  for (const step of Array.isArray(run?.steps) ? run.steps : []) {
    if (!['passed', 'skipped'].includes(String(step?.status || ''))) continue;
    add('step.output', step?.output);
    add('step.verification.detail', step?.verification?.detail);
    add('step.verification.corroborated', step?.verification?.corroborated);
    add('step.review.observed', step?.review?.observed);
    add('step.appContext.title', step?.appContext?.title);
    add('step.appContext.process', step?.appContext?.process);
  }
  return notes;
}

function windowProof({ run, goal }) {
  const app = goalApp(goal);
  if (!app) return null;
  const requiredText = quotedPhrases(goal).filter((entry) => !looksLikeFile(entry))[0] || '';
  if (run?.dryRun) {
    const reason = `this was a simulated run, so ${app.name} was never read from a real window`;
    return {
      kind: 'window',
      ok: false,
      app: app.name,
      text: requiredText,
      what: reason,
      summary: reason,
      detail: '',
      observations: [],
      tryNext: `Run it live so the window shows ${app.name}, then check the goal again.`,
    };
  }
  const notes = windowEvidence(run);
  const evidence = goalAppEvidence({
    run,
    goal,
    app,
    foreground: { process: run?.presenter?.app?.process || '', title: run?.presenter?.app?.title || '' },
  });
  const observations = notes.filter((note) => mentionsApp(note.text, app));
  const appShown = Boolean(evidence.evidenced || observations.length);
  const textShown = !requiredText || notes.some((note) => normalize(note.text).includes(normalize(requiredText)));
  if (!appShown) {
    const reason = `${app.name} was not shown in the window`;
    return {
      kind: 'window',
      ok: false,
      app: app.name,
      text: requiredText,
      what: reason,
      summary: reason,
      detail: evidence.reason || '',
      observations: observations.slice(0, 3),
      tryNext: `Open ${app.name}, confirm its window is in front, then check the goal again.`,
    };
  }
  if (!textShown) {
    const reason = `the window did not show “${requiredText}”`;
    return {
      kind: 'window',
      ok: false,
      app: app.name,
      text: requiredText,
      what: reason,
      summary: reason,
      detail: observations.slice(0, 2).map((note) => note.text).join(' · '),
      observations: observations.slice(0, 3),
      tryNext: `Make ${app.name} show “${requiredText}”, then check the goal again.`,
    };
  }
  const title = tidy(run?.presenter?.app?.title, 90);
  return {
    kind: 'window',
    ok: true,
    app: app.name,
    text: requiredText,
    summary: `the window showed ${app.name}${requiredText ? ` with “${requiredText}”` : ''}${title ? ` (“${title}”)` : ''}`,
    detail: '',
    what: '',
    observations: observations.slice(0, 3),
    tryNext: '',
  };
}

/**
 * Prove a run's goal from real evidence.
 *
 * Returns null when the goal names neither a file nor a known app, so the
 * caller keeps the older status-based reading for those goals.
 */
export function runGoalProof({ run = {}, goal = '', homeDir = null, root = null, fileSystem = fs } = {}) {
  const home = homeDir || os.homedir();
  const base = root || process.cwd();
  return (
    fileProof({ run, goal, homeDir: home, root: base, fileSystem }) || windowProof({ run, goal })
  );
}
