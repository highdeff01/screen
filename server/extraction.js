// Extraction: three boxes that fill in as work happens.
//
// The boxes are not a separate feed for a model to talk into — two of them are
// read from what already happened (labels the screen reader extracted, backups
// written on every save), and only the third accepts pushes from the AI
// (facts it learned, pages/files it pulled from). Nothing here writes outside
// the workbench data folder.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mirrorState } from './mirror.js';
import { listTasks } from './workbench.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.resolve(process.env.SIGHTLINE_WORKBENCH_DATA || path.join(ROOT, 'data', 'workbench'));
const BACKUPS = path.join(DATA, 'backups');
const STATE_FILE = path.join(DATA, 'extraction.json');
const MAX_FACTS = 200;
const MAX_SOURCES = 200;
const MAX_ITEMS = 14;

const store = { facts: [], sources: [] };
let loaded = false;

const now = () => Date.now();
const uid = (prefix) => `${prefix}_${crypto.randomBytes(4).toString('hex')}`;

function text(value, limit = 400) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function keyOf(value) {
  return text(value, 200).toLowerCase();
}

function ensure() {
  fs.mkdirSync(DATA, { recursive: true });
  if (loaded) return;
  loaded = true;
  try {
    if (fs.existsSync(STATE_FILE)) {
      const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (Array.isArray(saved.facts)) store.facts.push(...saved.facts.slice(-MAX_FACTS));
      if (Array.isArray(saved.sources)) store.sources.push(...saved.sources.slice(-MAX_SOURCES));
    }
  } catch {
    /* a broken extraction file must not stop the console */
  }
}

function save() {
  ensure();
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, facts: store.facts, sources: store.sources }, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

/* ------------------------------------------------------------------ record */

export function recordFact({ text: body = '', source = '', kind = 'fact' } = {}) {
  ensure();
  const value = text(body, 400);
  if (value.length < 3) return { ok: false, error: 'A fact needs at least three characters.' };
  const key = keyOf(value);
  const existing = store.facts.find((fact) => fact.key === key);
  if (existing) {
    existing.hits += 1;
    existing.at = now();
    save();
    return { ok: true, fact: existing, repeat: true };
  }
  const fact = { id: uid('fact'), key, text: value, source: text(source, 120), kind: text(kind, 40) || 'fact', at: now(), hits: 1 };
  store.facts.push(fact);
  if (store.facts.length > MAX_FACTS) store.facts.splice(0, store.facts.length - MAX_FACTS);
  save();
  return { ok: true, fact, repeat: false };
}

export function recordSource({ label = '', kind = 'file', url = '', path: file = '' } = {}) {
  ensure();
  const value = text(label || url || file, 300);
  if (!value) return { ok: false, error: 'A source needs a name, a URL or a path.' };
  const key = keyOf(url || file || value);
  const existing = store.sources.find((entry) => entry.key === key);
  if (existing) {
    existing.hits += 1;
    existing.at = now();
    save();
    return { ok: true, source: existing, repeat: true };
  }
  const source = { id: uid('src'), key, label: value, kind: text(kind, 20) || 'file', url: text(url, 400), path: text(file, 400), at: now(), hits: 1 };
  store.sources.push(source);
  if (store.sources.length > MAX_SOURCES) store.sources.splice(0, store.sources.length - MAX_SOURCES);
  save();
  return { ok: true, source, repeat: false };
}

export function resetExtraction() {
  ensure();
  store.facts = [];
  store.sources = [];
  save();
  return { ok: true };
}

// A document that was actually opened is a source worth remembering. Called
// from the document reader; a failure here is never allowed to break a read.
export async function noteDocument({ file = '', bytes = 0 } = {}) {
  try {
    ensure();
    const size = Number(bytes) || 0;
    const existing = store.sources.find((entry) => entry.path === file);
    if (existing) {
      existing.hits += 1;
      existing.at = now();
      existing.bytes = size || existing.bytes || 0;
      save();
      return;
    }
    store.sources.push({
      id: uid('src'),
      key: keyOf(file),
      label: path.basename(file) || file,
      kind: 'document',
      url: '',
      path: file,
      bytes: size,
      at: now(),
      hits: 1,
    });
    if (store.sources.length > MAX_SOURCES) store.sources.splice(0, store.sources.length - MAX_SOURCES);
    save();
  } catch {
    /* recording a read is a convenience, not part of reading */
  }
}

/* ------------------------------------------------------------------- derive */

// The screen reader's own profiles, flattened to the labels it trusts most.
export function knowledgeFromScreen(mirror = {}) {
  const profiles = Array.isArray(mirror.profiles) ? mirror.profiles : [];
  const out = [];
  for (const profile of profiles) {
    const app = profile.label || profile.app || 'unknown';
    for (const element of profile.elements || []) {
      out.push({
        id: `${profile.app || app}:${element.key || element.text}`,
        label: text(element.text, 120),
        role: element.role || 'text',
        app,
        hits: Number(element.hits) || 0,
        confidence: Number(element.confidence) || 0,
        at: Number(element.lastSeen) || Number(profile.updatedAt) || null,
        origin: 'screen',
      });
    }
  }
  return out
    .filter((item) => item.label)
    .sort((a, b) => b.hits - a.hits || (b.at || 0) - (a.at || 0))
    .slice(0, 40);
}

export function programsSeen(mirror = {}) {
  const apps = Array.isArray(mirror.apps) ? mirror.apps : [];
  return apps.map((app) => ({
    label: text(app.label, 120) || 'unknown',
    detail: `${app.frames || 0} frame${app.frames === 1 ? '' : 's'} · ${app.elements || 0} labels`,
    at: app.lastSeen || null,
    kind: 'program',
  }));
}

// Every save leaves a backup; grouping them by file is the version history the
// workbench already keeps, without reading the workbench module.
export function versionsFromBackups(dir = BACKUPS) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => !name.endsWith('.tmp'));
  } catch {
    return [];
  }
  const byFile = new Map();
  for (const name of names) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T([\d-]+)Z-(.+)$/.exec(name);
    if (!match) continue;
    const file = match[5].replace(/__/g, '/');
    const parts = match[4].split('-').map(Number);
    const at = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), parts[0] || 0, parts[1] || 0, parts[2] || 0, parts[3] || 0);
    const entry = byFile.get(file) || { file, count: 0, at: 0 };
    entry.count += 1;
    entry.at = Math.max(entry.at, at);
    byFile.set(file, entry);
  }
  return [...byFile.values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_ITEMS)
    .map((entry) => ({
      label: entry.file,
      detail: `${entry.count} version${entry.count === 1 ? '' : 's'} kept`,
      at: entry.at || null,
      count: entry.count,
      kind: 'version',
    }));
}

function safeMirror() {
  try {
    const state = mirrorState();
    return state && state.ok ? state : {};
  } catch {
    return {};
  }
}

function pendingFiles() {
  try {
    const tasks = listTasks();
    return (Array.isArray(tasks) ? tasks : [])
      .filter((task) => task.status === 'pending' || task.status === 'running')
      .slice(0, 6)
      .map((task) => ({ label: task.title, detail: task.file || task.kind || 'queued', at: task.at || null, kind: 'task' }));
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------- board */

export function extractionBoard() {
  ensure();
  const mirror = safeMirror();
  const screen = knowledgeFromScreen(mirror);
  const facts = store.facts.map((fact) => ({
    id: fact.id,
    label: fact.text,
    detail: `${fact.source || 'the model'}${fact.hits > 1 ? ` · seen ${fact.hits}×` : ''}`,
    at: fact.at,
    origin: 'model',
    hits: fact.hits,
  }));

  // A label already said by a fact is not repeated.
  const said = new Set(facts.map((fact) => keyOf(fact.label)));
  const knowledge = [...facts, ...screen.filter((item) => !said.has(keyOf(item.label)))].slice(0, MAX_ITEMS);

  const recorded = store.sources.map((source) => ({
    label: source.label,
    detail: [source.kind, source.url || source.path || '', source.hits > 1 ? `${source.hits}×` : ''].filter(Boolean).join(' · '),
    at: source.at,
    kind: source.kind,
  }));
  const programs = programsSeen(mirror);
  const sources = [...recorded, ...programs].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, MAX_ITEMS);

  const versions = versionsFromBackups();
  const queue = pendingFiles();
  const versionItems = [...versions, ...queue].slice(0, MAX_ITEMS);
  // The screen the labels came from: program name plus the picture itself.
  const frame = mirror.lastFrame || null;
  const screenFrame = frame
    ? {
        app: frame.label || frame.app || 'unknown',
        id: frame.id,
        at: frame.at || null,
        image: `/api/mirror/frames/${encodeURIComponent(frame.id)}`,
        readOk: frame.readOk === true,
        readState: frame.readState || (frame.readOk === true ? 'read' : frame.readOk === false ? 'failed' : 'queued'),
        error: frame.error || '',
        file: frame.file || '',
      }
    : null;

  // Captured screenshots, oldest first, including frames that OCR could not read.
  const lanes = (Array.isArray(mirror.lanes) ? mirror.lanes : []).map((lane) => ({
    id: Number(lane.id) || 0,
    name: text(lane.name, 100) || `Lane ${lane.id}`,
    project: text(lane.project, 120),
  }));
  const laneById = new Map(lanes.map((lane) => [lane.id, lane]));
  const frames = (Array.isArray(mirror.recentFrames) ? mirror.recentFrames : [])
    .slice(-12)
    .map((frame) => ({
      id: frame?.id,
      app: frame?.label || frame?.app || 'unknown',
      at: frame?.at || null,
      laneId: Number(frame?.laneId) || 0,
      laneName: frame?.laneName || laneById.get(Number(frame?.laneId))?.name || '',
      project: frame?.project || laneById.get(Number(frame?.laneId))?.project || '',
      readOk: frame?.readOk === true,
      readState: frame?.readState || (frame?.readOk === true ? 'read' : frame?.readOk === false ? 'failed' : 'queued'),
      error: frame?.error || '',
      image: `/api/mirror/frames/${encodeURIComponent(frame?.id || '')}`,
    }))
    .filter((frame) => frame.id);

  const newest = [knowledge[0]?.at, sources[0]?.at, versionItems[0]?.at].map((value) => value || 0).join('-');
  const frameRev = frames.map((frame) => `${frame.id}:${frame.readState}`).join(',');
  return {
    ok: true,
    at: now(),
    rev: `${store.facts.length}:${store.sources.length}:${knowledge.length}:${sources.length}:${versionItems.length}:${newest}:${frameRev}`,
    screen: screenFrame,
    frames,
    lanes,
    activeLane: Number(mirror.activeLane) || 1,
    boxes: {
      knowledge: {
        title: 'Learned',
        hint: 'Facts the model has recorded, and labels read from the screens it watched.',
        count: knowledge.length,
        items: knowledge,
      },
      sources: {
        title: 'Files & programs',
        hint: 'Documents opened, pages or files the model pulled in, and programs it saw on screen.',
        count: sources.length,
        items: sources,
      },
      versions: {
        title: 'Script versions',
        hint: 'Every save keeps a version; queued tasks are the files it works on next.',
        count: versionItems.length,
        items: versionItems,
      },
    },
    stats: {
      facts: store.facts.length,
      screenLabels: screen.length,
      programs: programs.length,
      documents: recorded.length,
      backups: versions.reduce((total, item) => total + (item.count || 0), 0),
      queued: queue.length,
      mirrorFrames: mirror.stats?.frames || 0,
    },
    watching: { mirror: Boolean(mirror.rev), facts: store.facts.length > 0 },
  };
}

export function extractionState() {
  ensure();
  return { ok: true, facts: store.facts.length, sources: store.sources.length };
}
