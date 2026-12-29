/**
 * The screen overseer ("overseer 2").
 *
 * A run only looks at the desktop at its own step boundaries, and the observer
 * narrates what a step is doing. Neither one proposes a change. The overseer
 * watches the same live screenshots and the step stream, and when a step keeps
 * stopping on the same window — the classic "typed the search, never pressed
 * Submit" stall — it turns that into a concrete intercept action the operator
 * can apply. When a later screen already holds the answer that was being
 * searched for, it proposes backtracking instead of searching again.
 *
 * Everything here is deterministic and driven by plain data (monitor events,
 * run steps and logs), so it can be replayed in tests without a desktop.
 */
import { db, now, uid } from './store.js';
import { monitorState } from './live-monitor.js';

export const OVERSEER_NAME = 'overseer-2';
const MAX_KEPT = 40;
const MAX_EVENTS = 30;
const STALL_SIGHTINGS = 3;
const CONTROL_RX = /\b(submit|send|continue|next|save|confirm|ok|apply|search|go|sign[ -]?in|log[ -]?in|pay|place order|download|open|run)\b/i;
const ANSWER_RX = /\b(found|answer|result|matches?|located|discovered|copied)\b/i;
const ACTION_TYPES = new Set(['click', 'clickElement', 'doubleClick', 'type', 'key', 'press', 'clipboard', 'focusWindow']);

const runtime = {
  timer: null,
  intervalMs: 2000,
  startedAt: null,
  errors: [],
  history: [],
  suggestions: [],
  seen: new Map(),
  appliedByKey: new Map(),
  applied: [],
};

const clip = (value, max = 160) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
};

/** The window a step names, lowercased. */
export function stepWindow(step) {
  return String(step?.params?.foreground || step?.params?.title || step?.params?.windowName || step?.params?.window || '')
    .trim()
    .toLowerCase();
}

/** The control label a step is aimed at, if it names one. */
export function stepControl(step) {
  const params = step?.params || {};
  return clip(params.element || params.label || params.control || params.button || params.target || '', 80);
}

/** Does this step look like it is meant to press something? */
function isActionStep(step) {
  if (!step) return false;
  if (ACTION_TYPES.has(step.type)) return true;
  const name = String(step.name || '');
  return CONTROL_RX.test(name) || CONTROL_RX.test(stepControl(step));
}

/** The step in flight, or the last one that ran. */
function activeStep(run) {
  const steps = run?.steps || [];
  return (
    steps.find((step) => step.id === run?.currentStepId && step.status === 'running') ||
    steps.find((step) => step.status === 'running') ||
    [...steps].reverse().find((step) => ['failed', 'passed'].includes(step.status)) ||
    null
  );
}

/** How many times this step appears in the monitor's stall window. */
function sightings(history, step, title) {
  if (!step) return 0;
  const key = `${step.id}|${String(title || '').toLowerCase()}`;
  return history.filter((entry) => entry.key === key).length;
}

/**
 * The strongest visible control worth pressing, inferred from what the step
 * says and what its log left behind. Returns null when there is nothing to add.
 */
export function pickControl({ step = null, screenText = '', title = '' } = {}) {
  const named = stepControl(step);
  const haystack = `${screenText} ${title}`;
  if (named && haystack && !haystack.toLowerCase().includes(named.toLowerCase())) return named;
  const fromText = String(screenText || '').match(CONTROL_RX);
  if (fromText) return fromText[0];
  // The step's own name often carries the button: "Click Submit".
  const fromName = String(step?.name || '').match(CONTROL_RX);
  return fromName ? fromName[0] : null;
}

/**
 * Read one sampled frame against the run. Pure: same inputs, same output.
 * `history` is the overseer's rolling list of {key, at} sightings.
 */
export function analyseOverseer({ run = null, monitor = null, previous = null, history = [], screenText = '', at = 0 } = {}) {
  const step = activeStep(run);
  const foreground = monitor?.current || null;
  const title = String(foreground?.title || '').trim();
  const sameAsPrevious = Boolean(previous) && String(previous.title || '') === title && String(previous.process || '') === String(foreground?.process || '');
  const observations = [];
  const suggestions = [];
  const sourceIndex = step ? (run?.steps || []).findIndex((entry) => entry.id === step.id) : -1;
  const add = (kind, titleText, why, action, key) => {
    const insertAfterSource = kind === 'improve' && action?.type === 'screenshot';
    suggestions.push({
      id: `ovs_${uid('x')}`,
      kind,
      title: titleText,
      why,
      action,
      key: key || `${kind}:${titleText}`,
      sourceStepId: step?.id || null,
      ...(sourceIndex >= 0 ? { insertAt: sourceIndex + (insertAfterSource ? 1 : 0) } : {}),
      at: Number(at) || 0,
      source: OVERSEER_NAME,
    });
  };

  if (title) observations.push({ at, kind: 'frame', text: `Foreground: “${clip(title, 70)}”${sameAsPrevious ? ' (unchanged)' : ''}.` });

  if (step && title) {
    const seen = sightings(history, step, title);
    const control = pickControl({ step, screenText, title });
    const named = stepControl(step);
    if (isActionStep(step) && seen >= STALL_SIGHTINGS && control) {
      const label = named || control;
      add(
        'intercept',
        `Press “${label}” for “${step.name}”`,
        `“${step.name}” has stayed on “${clip(title, 50)}” for ${seen} samples; the run is stopping before “${label}”. Add the click so the step stops waiting on itself.`,
        { type: 'click', name: `Click ${label} in ${clip(title, 40)}`, params: { element: label, foreground: title, waitMs: 400 } },
        `intercept:${step.id}:${label}`
      );
    }
    if (step.status === 'failed' && isActionStep(step)) {
      const label = named || control;
      if (label) {
        add(
          'intercept',
          `Recover “${step.name}” with “${label}”`,
          `“${step.name}” failed on “${clip(title, 50)}”. Pressing “${label}” is the smallest action that gets past a missed control instead of retrying the whole step.`,
          { type: 'click', name: `Click ${label} in ${clip(title, 40)}`, params: { element: label, foreground: title } },
          `recover:${step.id}:${label}`
        );
      }
    }
  }

  // The answer is already on screen: go back instead of searching it again.
  const logs = (run?.log || []).slice(-30);
  const answerLine = [...logs].reverse().find((line) => ANSWER_RX.test(String(line.message || '')));
  if (step && /search|find|look/i.test(String(step.name || '')) && answerLine) {
    add(
      'backtrack',
      `Back out of “${step.name}” — the answer is in the log`,
      `Log line: “${clip(answerLine.message, 90)}”. Re-searching loses it; navigate back to the page that held the answer and carry the value forward.`,
      { type: 'key', name: 'Go back to the answer screen', params: { keys: 'alt+Left', foreground: title || stepWindow(step) } },
      `backtrack:${step.id}:${clip(answerLine.message, 40)}`
    );
  }

  if (!suggestions.length && sameAsPrevious && step) {
    add(
      'improve',
      `“${step.name}” saw no screen change`,
      `Two samples in a row show “${clip(title || 'the same window', 50)}”. A screenshot substep after it would make the no-change result honest.`,
      { type: 'screenshot', name: `Capture after ${step.name}`, params: { caption: `Overseer: ${clip(step.name, 40)}` } },
      `nochange:${step.id}:${title}`
    );
  }

  return { observations, suggestions, stepId: step?.id || null, title };
}

/** A suggestion as an executable workflow step. */
export function suggestionToStep(suggestion) {
  if (!suggestion?.action?.type) throw new Error('Suggestion has no action');
  let type = suggestion.action.type;
  let params = { ...(suggestion.action.params || {}) };
  if (type === 'click' && params.element) {
    type = 'clickElement';
    params = {
      name: params.element,
      window: params.foreground || params.title || '',
      controlType: 'Button',
      waitMs: params.waitMs,
      visionFallback: true,
    };
  }
  return {
    id: uid('stp'),
    type,
    name: clip(suggestion.action.name || suggestion.title, 80),
    params,
    why: suggestion.why,
    overseer: OVERSEER_NAME,
    suggestionId: suggestion.id,
  };
}

function runningRun() {
  try {
    return (db().runs || []).find((run) => run.status === 'running') || null;
  } catch {
    return null;
  }
}

function recordSuggestion(suggestion) {
  const exists = runtime.suggestions.find((entry) => entry.key === suggestion.key);
  if (exists) return exists;
  const seen = runtime.seen.get(suggestion.key);
  if (seen?.dismissed) return null;
  const appliedTo = runtime.appliedByKey.get(suggestion.key) || seen?.appliedTo;
  if (appliedTo?.length) suggestion.appliedTo = [...appliedTo];
  const previousApplied = appliedTo?.at(-1);
  if (previousApplied) suggestion.applied = previousApplied;
  const previous = runtime.suggestions;
  runtime.suggestions = [suggestion, ...previous].slice(0, MAX_KEPT);
  runtime.seen.set(suggestion.key, { id: suggestion.id, dismissed: false, appliedTo: suggestion.appliedTo || [] });
  for (const removed of previous.slice(MAX_KEPT - 1)) {
    if (!removed.dismissed) runtime.seen.delete(removed.key);
  }
  while (runtime.seen.size > MAX_KEPT * 2) runtime.seen.delete(runtime.seen.keys().next().value);
  return suggestion;
}

/** Sample once. Safe to call from a timer or a test. */
export function overseerSample({ run = runningRun(), monitor = null, screenText = '', history = null } = {}) {
  const replay = Array.isArray(history);
  const previous = replay ? history.at(-1)?.frame || null : runtime.history.at(-1)?.frame || null;
  const at = Date.now();
  const frame = monitor?.current || null;
  if (!replay && frame?.title) {
    runtime.history = [...runtime.history, { key: `${activeStep(run)?.id || ''}|${String(frame.title).toLowerCase()}`, at, frame }].slice(-MAX_EVENTS);
  }
  const sampleHistory = replay ? history : runtime.history;
  try {
    const result = analyseOverseer({ run, monitor, previous, history: sampleHistory, screenText, at });
    for (const suggestion of result.suggestions) recordSuggestion(suggestion);
    return { ...result, suggestions: result.suggestions.map(recordSuggestion).filter((entry) => entry && !entry.dismissed) };
  } catch (err) {
    runtime.errors = [...runtime.errors, { at: now(), error: err.message }].slice(-10);
    return { observations: [], suggestions: [], error: err.message };
  }
}

function tick() {
  try {
    overseerSample({ monitor: monitorState() });
  } catch (err) {
    runtime.errors = [...runtime.errors, { at: now(), error: err.message }].slice(-10);
  }
}

export function startOverseer({ intervalMs } = {}) {
  runtime.intervalMs = Math.max(500, Math.min(30000, Number(intervalMs) || runtime.intervalMs));
  runtime.startedAt = runtime.startedAt || now();
  if (runtime.timer) return overseerState();
  runtime.timer = setInterval(tick, runtime.intervalMs);
  runtime.timer.unref?.();
  tick();
  return overseerState();
}

export function stopOverseer() {
  if (runtime.timer) clearInterval(runtime.timer);
  runtime.timer = null;
  return overseerState();
}

/** Drop every suggestion, sighting and error. Tests and the API's reset use it. */
export function resetOverseer() {
  runtime.history = [];
  runtime.suggestions = [];
  runtime.seen = new Map();
  runtime.appliedByKey = new Map();
  runtime.errors = [];
  runtime.applied = [];
  runtime.startedAt = null;
  return overseerState();
}

export function overseerState() {
  return {
    name: OVERSEER_NAME,
    running: Boolean(runtime.timer),
    intervalMs: runtime.intervalMs,
    startedAt: runtime.startedAt,
    suggestions: runtime.suggestions.filter((entry) => !entry.dismissed).slice(0, 20),
    applied: runtime.applied.slice(-10),
    errors: runtime.errors.slice(-5),
  };
}

export function latestOverseerSuggestions(limit = 6) {
  return runtime.suggestions.filter((entry) => !entry.dismissed).slice(0, limit);
}

export function dismissOverseerSuggestion(id) {
  const entry = runtime.suggestions.find((item) => item.id === id);
  if (!entry) return null;
  entry.dismissed = true;
  runtime.seen.set(entry.key, { id: entry.id, dismissed: true, appliedTo: entry.appliedTo || [] });
  return entry;
}

/**
 * Turn a suggestion into a real step on a workflow, without running it.
 * The operator (or the Command Center) still decides to execute.
 */
export function applyOverseerSuggestion(id, workflowId) {
  const suggestion = runtime.suggestions.find((item) => item.id === id && !item.dismissed);
  if (!suggestion) throw new Error('Overseer suggestion not found');
  const workflow = (db().workflows || []).find((entry) => entry.id === workflowId);
  if (!workflow) throw new Error('Workflow not found');
  const previous = (suggestion.appliedTo || (suggestion.applied ? [suggestion.applied] : [])).find((entry) => entry.workflowId === workflow.id);
  if (previous) {
    const priorIndex = (workflow.steps || []).findIndex((entry) => entry.id === previous.stepId);
    if (priorIndex >= 0) {
      return {
        suggestion,
        step: workflow.steps[priorIndex],
        workflow,
        at: priorIndex,
        created: false,
        note: 'already applied to this workflow',
      };
    }
    suggestion.appliedTo = (suggestion.appliedTo || []).filter((entry) => entry !== previous);
    if (suggestion.applied === previous) suggestion.applied = suggestion.appliedTo.at(-1) || null;
  }
  const step = suggestionToStep(suggestion);
  workflow.steps = workflow.steps || [];
  const sourceIndex = suggestion.sourceStepId ? workflow.steps.findIndex((entry) => entry.id === suggestion.sourceStepId) : -1;
  const proposedIndex = sourceIndex >= 0
    ? sourceIndex + (suggestion.kind === 'improve' && step.type === 'screenshot' ? 1 : 0)
    : Number(suggestion.insertAt ?? workflow.steps.length);
  const at = Math.max(0, Math.min(workflow.steps.length, proposedIndex));
  workflow.steps.splice(at, 0, step);
  workflow.updatedAt = now();
  const applied = { workflowId: workflow.id, stepId: step.id, at: now() };
  suggestion.appliedTo = [...(suggestion.appliedTo || (suggestion.applied ? [suggestion.applied] : [])), applied];
  suggestion.applied = applied;
  runtime.appliedByKey.set(suggestion.key, suggestion.appliedTo);
  while (runtime.appliedByKey.size > MAX_KEPT * 5) runtime.appliedByKey.delete(runtime.appliedByKey.keys().next().value);
  runtime.seen.set(suggestion.key, { id: suggestion.id, dismissed: false, appliedTo: suggestion.appliedTo });
  runtime.applied = [...runtime.applied, suggestion.applied].slice(-10);
  return { suggestion, step, workflow, at };
}
