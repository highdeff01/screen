/**
 * Live control: the model watching the stream and acting without a plan.
 *
 * Every other path in the console starts a run: a plan is written, a step is
 * taken, the screen is read, the step is proven. That is right for a workflow
 * and wrong for "make this happen on screen now", because the plan is stale the
 * moment the screen moves. This is the loop the runs cannot be: look at the
 * newest frame, decide one action, do it, look again — and keep going by itself.
 *
 * What makes it a loop rather than a step:
 *
 *   look      the newest frame, its sections, its labels. The engine is the
 *             only source of truth; there is no prompt built from a plan.
 *   decide    one action from an allowlist, with a named target preferred over
 *             guessed coordinates, so a button the labeller already found is
 *             clicked by identity even after it moved.
 *   act       the same desktop automation a run uses, one action at a time.
 *   verify    a frame captured after the action, never one the stream was
 *             already holding: a frame taken before the action says nothing
 *             about it. A screen that did not change is a fact, not a pass, and
 *             it is handed straight back to the model.
 *
 * Two automatic recoveries, because a live loop that stops at the first miss is
 * a very slow screenshot tool:
 *
 *   retry     an action that threw is tried again (`maxRetries`), because a
 *             window that was still coming up or a click that raced a repaint
 *             fails once and works the second time.
 *   replan    an action that failed twice, or whose screen did not change, is
 *             not repeated. The model is asked again with the exact failure and
 *             the same goal, so it picks a different route instead of hammering
 *             the same control (`maxReplans`).
 *
 * Everything is bounded — steps, wall clock, retries, replans, model errors —
 * because an unattended loop with a pointer is the one thing that must never
 * spin. Nothing is typed or clicked unless `start()` was called with a goal and
 * the platform reports live control, and `stop()` ends the loop at the next
 * check between actions.
 */
import fs from 'node:fs';
import path from 'node:path';
import { chat, parseJsonLoose } from './llm.js';
import { executeStep, readPresence, runPowerShell } from './automation.js';
import { vision } from './vision-engine.js';
import { visionReview } from './vision-review.js';
import { visionBus } from './vision-bus.js';
import { REVIEW_MAX_LAG } from './vision-findings.js';
import { DATA, logActivity } from './store.js';
import { eligibleShortcuts, shortcutBrief } from './shortcuts.js';

export const MAX_STEPS = 40;
export const MAX_MS = 5 * 60 * 1000;
export const MAX_RETRIES = 2;
export const MAX_REPLANS = 3;
export const DECISION_TIMEOUT_MS = 60000;
export const SETTLE_MS = 350;
export const PULSE_MS = 2000;
/** How long the after-action check keeps asking for a fresh capture. */
export const VERIFY_TIMEOUT_MS = 2500;
export const VERIFY_POLL_MS = 120;
/** A frame that moved less than this is a screen that did not change. */
export const NO_CHANGE_PCT = 1;

export const ACTION_TYPES = ['move', 'click', 'doubleClick', 'rightClick', 'type', 'key', 'scroll', 'wait'];
const POINT_TYPES = new Set(['move', 'click', 'doubleClick', 'rightClick']);
const WAITING = new Set(['wait']);
const clamp01 = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : null;
};
const textOf = (value, limit) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);

/**
 * Whatever the model called an action, in the shape the actor understands.
 * Unknown types are refused here rather than thrown at the desktop; a target
 * without coordinates is kept, because the controller resolves it against the
 * labels the engine already tracks.
 */
export function cleanAction(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type ?? raw.action ?? raw.kind ?? '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  if (type === 'done' || type === 'finish' || type === 'complete') return { type: 'done', why: textOf(raw.why ?? raw.reason, 240) };
  if (!ACTION_TYPES.includes(type)) return null;
  const action = { type, why: textOf(raw.why ?? raw.reason ?? raw.note, 240) };
  const target = textOf(raw.target ?? raw.element ?? raw.label, 80);
  if (target) action.target = target;
  if (POINT_TYPES.has(type)) {
    const x = clamp01(raw.x);
    const y = clamp01(raw.y);
    if (x !== null && y !== null) {
      action.x = x;
      action.y = y;
    }
  }
  if (type === 'type') {
    const text = String(raw.text ?? raw.value ?? '');
    if (!text) return null;
    action.text = text.slice(0, 4000);
  }
  if (type === 'key') {
    const keys = textOf(raw.keys ?? raw.key ?? raw.shortcut, 60);
    if (!keys) return null;
    action.keys = keys;
  }
  if (type === 'scroll') {
    const amount = Number(raw.amount ?? raw.clicks ?? -3);
    action.amount = Math.max(-10, Math.min(10, Number.isFinite(amount) ? Math.round(amount) : -3));
  }
  if (type === 'wait') {
    const ms = Number(raw.ms ?? 800);
    action.ms = Math.max(0, Math.min(30000, Number.isFinite(ms) ? Math.round(ms) : 800));
  }
  return action;
}

/** The one action, as a line the log and the repair prompt can both quote. */
export function describeAction(action) {
  if (!action) return 'nothing';
  if (action.type === 'done') return 'done';
  if (POINT_TYPES.has(action.type)) {
    const at = action.x === undefined ? `“${action.target}”` : `${action.x.toFixed(2)},${action.y.toFixed(2)}`;
    return `${action.type} at ${at}`;
  }
  if (action.type === 'type') return `type “${String(action.text || '').slice(0, 40)}”`;
  if (action.type === 'key') return `press ${action.keys}`;
  if (action.type === 'scroll') return `scroll ${action.amount}`;
  if (action.type === 'wait') return `wait ${action.ms} ms`;
  return action.type;
}

/**
 * How far behind the frame being decided a reading may be before it is dropped.
 *
 * The reviewer reads changed frames on a gap, so its newest reading is normally
 * a frame or two older than the one the loop is about to act on. Past that it
 * describes a screen that has already moved: a dialog the model was told is open
 * may have closed, and a summary quoted as current is worse than no summary.
 */
export const MAX_REVIEW_LAG = REVIEW_MAX_LAG;

/**
 * The reviewer's reading as one line that says which frame it describes and how
 * far behind the frame being decided that is — or nothing at all when the
 * reading is too old to be about this screen. A reading with no frame number
 * cannot be placed in time, so it is dropped rather than presented as current.
 */
export function readerLine({ review = null, frame = {}, maxLag = MAX_REVIEW_LAG } = {}) {
  const summary = textOf(review?.summary, 400);
  if (!summary) return null;
  const readSeq = Number(review?.seq);
  if (!Number.isFinite(readSeq) || readSeq <= 0) return null;
  const next = textOf(review?.next, 300);
  const tail = next ? ` Next it suggested: ${next}` : '';
  const nowSeq = Number(frame?.seq);
  if (!Number.isFinite(nowSeq) || nowSeq <= 0) {
    return `Reader on frame #${readSeq} (the current frame is unknown): ${summary}${tail}`;
  }
  const behind = Math.max(0, nowSeq - readSeq);
  if (behind > maxLag) return null;
  const when = behind === 0 ? 'the frame being decided' : behind === 1 ? `1 frame behind #${nowSeq}` : `${behind} frames behind #${nowSeq}`;
  return `Reader on frame #${readSeq} (${when}): ${summary}${tail}`;
}

/** How many older readings to quote, and how far back they may be. */
export const MAX_EARLIER_READINGS = 3;
export const EARLIER_READING_LAG = 10;

/**
 * What the reader said about the frames before this one, each named with its own
 * frame and how far back it is. The newest reading is the `Reader` line and is
 * never repeated here; a reading more than `maxLag` frames old is not about this
 * screen and is left out rather than quoted as if it were.
 */
export function earlierReadingsLine({
  readings = [],
  frame = {},
  skipSeq = null,
  maxLag = EARLIER_READING_LAG,
  limit = MAX_EARLIER_READINGS,
} = {}) {
  const nowSeq = Number(frame?.seq);
  if (!Number.isFinite(nowSeq) || nowSeq <= 0) return '';
  const parts = [];
  for (const review of readings || []) {
    const seq = Number(review?.seq);
    const summary = textOf(review?.summary, 200);
    if (!summary || !Number.isFinite(seq) || seq <= 0) continue;
    if (seq === nowSeq || seq === Number(skipSeq)) continue;
    const behind = nowSeq - seq;
    if (behind < 0 || behind > maxLag) continue;
    parts.push(`frame #${seq} (${behind} back): ${summary}`);
    if (parts.length >= limit) break;
  }
  return parts.length ? `Earlier readings — ${parts.join('; ')}.` : '';
}

/**
 * The approved, replay-verified shortcuts the focused app may use. The store is
 * keyed by app, so only habits for that process (or that window title) can be
 * offered; a habit whose window precondition the current title does not satisfy
 * is left out, because the loop acts on this screen and cannot wait to check it.
 */
export function focusedShortcuts({ process = '', title = '', limit = 4, lookup = eligibleShortcuts } = {}) {
  const processName = String(process || '').trim();
  const windowTitle = String(title || '').trim();
  const scopes = [];
  if (processName) scopes.push({ app: processName, process: processName });
  if (windowTitle) scopes.push({ app: windowTitle });
  const out = [];
  const seen = new Set();
  for (const scope of scopes) {
    let found = [];
    try {
      found = lookup(limit, scope);
    } catch (err) {
      // A broken store must not cost the loop its decision; it just has no
      // shortcuts to offer, which is the same as none matching.
      console.warn(`[vision-control] Shortcut lookup failed: ${err.message}`);
      return out;
    }
    for (const habit of found) {
      if (out.length >= limit) break;
      if (seen.has(habit.id)) continue;
      const needed = String(habit.preconditions?.windowTitle || habit.windowTitle || '').trim();
      if (needed && !windowTitle.toLowerCase().includes(needed.toLowerCase())) continue;
      seen.add(habit.id);
      out.push(habit);
    }
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * The decision prompt: the goal, this screen, and what has already failed.
 * `screenshot` is `{ previous, current }` when the two frames are attached as
 * images: the previous kept frame first, then the one being decided.
 * `shortcuts` are the validated habits for `shortcutApp`, the focused app.
 */
export function controlPrompt({
  goal = '',
  frame = {},
  digest = '',
  elements = [],
  review = null,
  readings = [],
  maxReviewLag = MAX_REVIEW_LAG,
  history = [],
  failure = '',
  screenshot = null,
  shortcuts = [],
  shortcutApp = '',
} = {}) {
  const system = [
    'You are the live-control agent inside Sightline, a Windows desktop-automation console.',
    'You are shown the current desktop as a frame record with tracked labels, and, when screenshots are attached, the previous kept frame and then the frame being decided. Choose ONE action that moves the goal forward.',
    'Reply with JSON only, exactly this shape:',
    '{"done":false,"why":"one short sentence","action":{"type":"click","target":"Save"}}',
    'Action types: move, click, doubleClick, rightClick, type, key, scroll, wait.',
    'Coordinates are normalized: x and y between 0 and 1 from the top-left of the screen. Prefer "target" naming a tracked label; use x and y only for something with no label.',
    'After your action the screen is read again and you will be asked for the next one, so do not chain actions in one answer and do not repeat an action the log says failed — choose a different route.',
    `Set "done":true only when the goal is visibly reached. At most ${MAX_STEPS} actions are allowed.`,
    'A “Reader” line is another agent\'s reading of the frame it names, and that frame may be older than the one above; trust the frame and its tracked labels for what is on screen now.',
    'An “Earlier readings” line lists what that reader said about older frames; only the labelled frame above is on screen now.',
    'When a validated shortcut is listed for the focused app and performs the next step of the goal, prefer it over clicking or a guessed point; when none is listed, use the mouse and the visible controls, and never use a shortcut that belongs to another app.',
  ].join(' ');
  const lines = [goal ? `Goal: ${goal}` : 'Goal: none set — describe what should happen next.'];
  if (frame?.seq) {
    lines.push(
      `Frame #${frame.seq}${frame.changedPct === null || frame.changedPct === undefined ? '' : `, ${frame.changedPct}% changed`}${
        Array.isArray(frame.dirtySections) && frame.dirtySections.length ? `, ${frame.dirtySections.length} section(s) moved` : ''
      }.`
    );
  }
  if (screenshot?.previous?.seq) {
    lines.push(
      `The first image is frame #${screenshot.previous.seq}, the frame before this one; the second image is frame #${frame.seq ?? '?'}, the frame being decided.`
    );
  } else if (screenshot?.current) {
    lines.push(`The image is frame #${frame.seq ?? '?'}, the frame being decided.`);
  }
  const labelled = (elements || []).slice(0, 24).map((element) => {
    const x = Number(element.x) || 0;
    const y = Number(element.y) || 0;
    const w = Number(element.w) || 0;
    const h = Number(element.h) || 0;
    return `“${element.label}” (${(x + w / 2).toFixed(2)},${(y + h / 2).toFixed(2)}) seen ${element.seen || 1}×`;
  });
  if (labelled.length) lines.push('', 'Tracked labels:', labelled.join('; '));
  else lines.push('', 'Tracked labels: none yet — use coordinates from the frame, or wait for a label.');
  lines.push(
    '',
    `VALIDATED SHORTCUTS FOR ${shortcutApp || 'the focused app'} (approved and replay-verified in a live test — use one only when it performs the next step in this app; otherwise use mouse and visible controls):`,
    shortcutBrief(shortcuts, shortcutApp || 'the focused app')
  );
  const reader = readerLine({ review, frame, maxLag: maxReviewLag });
  if (reader) lines.push('', reader);
  const earlier = earlierReadingsLine({ readings, frame, skipSeq: review?.seq });
  if (earlier) lines.push(earlier);
  if (digest) lines.push('', 'Recent timeline:', String(digest).slice(0, 3000));
  if (history.length) {
    lines.push('', 'What has been tried:');
    for (const entry of history.slice(0, 8)) {
      const result = entry.changed === true ? 'the screen changed' : entry.changed === false ? 'the screen did not change' : 'no check';
      lines.push(`- ${entry.action} — ${result}${entry.reason ? ` (${entry.reason})` : ''}`);
    }
  }
  if (failure) lines.push('', `Last attempt failed: ${String(failure).slice(0, 600)}`, 'Do not repeat it. Choose a different action that still serves the goal.');
  return [
    { role: 'system', content: system },
    { role: 'user', content: lines.join('\n') },
  ];
}

/**
 * A normalized point and the desktop's own origin. The capture is a scaled
 * picture of the virtual screen, so the same fraction of the width is the same
 * place on the desktop; the origin is what a second monitor to the left moves.
 */
export function screenPoint(action, bounds) {
  if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) return null;
  const x = clamp01(action?.x);
  const y = clamp01(action?.y);
  if (x === null || y === null) return null;
  return {
    x: Math.round((Number(bounds.x) || 0) + x * bounds.width),
    y: Math.round((Number(bounds.y) || 0) + y * bounds.height),
  };
}

let boundsCache = { at: 0, value: null };
/** The virtual screen, read once and reused: a resolution does not change often. */
export async function readScreenBounds({ force = false, maxAgeMs = 30000, now = () => Date.now() } = {}) {
  if (!force && boundsCache.value && now() - boundsCache.at < maxAgeMs) return boundsCache.value;
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    '$b = [System.Windows.Forms.SystemInformation]::VirtualScreen',
    'Write-Output ("$($b.X),$($b.Y),$($b.Width),$($b.Height)")',
  ].join('\n');
  const result = await runPowerShell(script, 8000);
  if (!result?.ok) return null;
  const [x, y, width, height] = String(result.stdout || '').split(/[,\s]+/).map(Number);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  boundsCache = { at: now(), value: { x, y, width, height } };
  return boundsCache.value;
}

/** The automation step one action becomes. Coordinates are already in pixels. */
export function stepForAction(action, point = null) {
  if (action.type === 'type') return { type: 'type', name: `Type ${String(action.text || '').slice(0, 30)}`, params: { text: action.text } };
  if (action.type === 'key') return { type: 'key', name: `Press ${action.keys}`, params: { keys: action.keys } };
  if (action.type === 'scroll') return { type: 'scroll', name: `Scroll ${action.amount}`, params: { amount: action.amount } };
  if (!POINT_TYPES.has(action.type)) return null;
  if (!point) return null;
  return { type: action.type, name: `${action.type} ${point.x},${point.y}`, params: { x: point.x, y: point.y } };
}

/**
 * The default actor: one action through the same automation a run uses, with
 * the screen's own origin applied. Injected in tests, so no test moves a pointer.
 */
export function createLiveActor({
  execute = executeStep,
  screen = readScreenBounds,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  return async function act(action) {
    if (!action) throw new Error('There is no action to perform.');
    if (action.type === 'wait') {
      await wait(action.ms || 800);
      return { output: `Waited ${action.ms || 800} ms.` };
    }
    if (action.type === 'done') return { output: 'done' };
    let point = null;
    if (POINT_TYPES.has(action.type)) {
      const bounds = await screen();
      if (!bounds) throw new Error('The screen size could not be read, so the point cannot be mapped to the desktop.');
      point = screenPoint(action, bounds);
      if (!point) throw new Error('That action has no point on the screen to act on.');
    }
    const step = stepForAction(action, point);
    if (!step) throw new Error(`Unsupported action: ${action.type}`);
    const result = await execute(step, { live: true, run: { variables: {} }, workflow: { name: 'Live control' } });
    return result || { output: '' };
  };
}

/**
 * One controller. `engine` is the session's vision engine, `ask` is the model,
 * `act` performs one action, and `wait` is the clock's sleep — all injectable,
 * so a test runs the whole loop over a fake screen with no desktop and no model.
 */
export function createVisionController({
  engine,
  sessionId = 'main',
  ask = chat,
  act = null,
  publish = () => {},
  readReview = null,
  readReviews = null,
  // The focused-window reader and the shortcut lookup are injected: a host that
  // cannot read the desktop (or a test) leaves both out, and the loop keeps to
  // the mouse and the visible controls.
  readFocus = null,
  shortcutsFor = focusedShortcuts,
  maxReviewLagFrames = MAX_REVIEW_LAG,
  dataDir = DATA,
  log = logActivity,
  clock = () => Date.now(),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  schedule = setInterval,
  cancel = clearInterval,
  maxSteps = MAX_STEPS,
  maxMs = MAX_MS,
  maxRetries = MAX_RETRIES,
  maxReplans = MAX_REPLANS,
  decisionTimeoutMs = DECISION_TIMEOUT_MS,
  settleMs = SETTLE_MS,
  retryDelayMs = 400,
  pulseMs = PULSE_MS,
  verifyTimeoutMs = VERIFY_TIMEOUT_MS,
  verifyPollMs = VERIFY_POLL_MS,
  maxErrors = 3,
} = {}) {
  if (!engine || typeof engine.step !== 'function') throw new Error('A live controller needs a vision engine.');
  const perform = typeof act === 'function' ? act : createLiveActor();

  let running = false;
  let busy = false;
  let goal = '';
  let startedAt = null;
  let finishedAt = null;
  let stopReason = null;
  let steps = 0;
  let retries = 0;
  let replans = 0;
  let errors = 0;
  let pulses = 0;
  let lastError = '';
  let lastAction = null;
  let limitSteps = maxSteps;
  let limitMs = maxMs;
  const history = [];
  let pulseTimer = null;
  let loop = null;

  const emit = (type, data = {}) => {
    try {
      publish(type, { session: sessionId, ...data });
    } catch {
      // A viewer that cannot be written is not a reason to stop acting.
    }
  };

  function state() {
    return {
      session: sessionId,
      running,
      busy,
      goal,
      steps,
      retries,
      replans,
      errors,
      pulses,
      lastError,
      lastAction,
      stopReason,
      startedAt: startedAt ? new Date(startedAt).toISOString() : null,
      finishedAt: finishedAt ? new Date(finishedAt).toISOString() : null,
      limits: { maxSteps: limitSteps, maxMs: limitMs, maxRetries, maxReplans },
      history: history.slice(0, 12),
      goalReached: Boolean(engine.state?.().goal?.reachedAt),
    };
  }

  /** One capture attempt, in the outcome shape the engine reports. */
  async function read({ fresh = false, focus = null, baselineSeq = 0 } = {}) {
    let outcome = null;
    try {
      outcome = await engine.step({ fresh, focus, baselineSeq });
    } catch (err) {
      throw Object.assign(new Error(`The screen could not be read: ${String(err?.message || err).slice(0, 200)}`), {
        unreadable: Boolean(err?.unreadable),
      });
    }
    if (outcome?.error) throw Object.assign(new Error(outcome.error), { unreadable: true });
    return outcome;
  }

  /** The newest frame the stream has. A busy engine's current frame is just as good. */
  async function look() {
    const outcome = await read();
    if (outcome?.busy || outcome?.skipped) return engine.state?.().current || null;
    return outcome;
  }

  /**
   * The frame after an action, from a capture this check started itself.
   *
   * The stream is already capturing, so the frame sitting in the engine may have
   * been taken before the action being judged — `busy` hands back exactly that
   * one, and the lookahead capture the stream started while the model was still
   * deciding is another. Judging either calls a click that worked a screen that
   * “did not change” and re-plans work already done. So every poll asks the
   * engine for a `fresh` capture: the prefetched shot is discarded, and a
   * capture already in flight is `busy` and is asked again rather than trusted.
   * Only an answer produced by a capture this poll started counts. A capture
   * that reports the desktop identical to the last frame it kept is a real
   * “nothing changed”, because that capture happened after the question.
   *
   * `focus` is the normalized point the action touched, and `baselineSeq` the
   * kept frame it started from. A click that only ticks a checkbox moves too few
   * pixels for the whole-screen share, so the movement inside the box around
   * that point counts too. The baseline lets that still work when the stream
   * already saw the tick, dropped it as below the whole-screen threshold, and
   * made it the reference: an identical capture is then compared with the frame
   * from before the action, not with the frame it just matched.
   *
   * `changed: null` means no fresh frame arrived in time. That is not a failed
   * action, and it must never become a replan.
   */
  async function verify({ sinceSeq = 0, baselineSeq = 0, focus = null, timeoutMs = verifyTimeoutMs } = {}) {
    const deadline = clock() + Math.max(0, timeoutMs);
    for (;;) {
      const outcome = await read({ fresh: true, focus, baselineSeq });
      const region = outcome?.region || null;
      if (outcome?.identical === true) {
        // Nothing moved in the whole file, but the box the action touched may
        // have moved since the frame the action started from — the stream may
        // have eaten the tick as a quiet frame before this check asked.
        return { frame: engine.state?.().current || null, changed: region?.moved === true, fresh: true, region };
      }
      if (outcome?.quiet === true) {
        return { frame: engine.state?.().current || null, changed: region?.moved === true, fresh: true, region };
      }
      const seq = Number(outcome?.seq);
      if (Number.isFinite(seq) && seq > 0) {
        return {
          frame: outcome,
          changed:
            seq > sinceSeq &&
            (region?.moved === true || outcome.changedPct === null || outcome.changedPct === undefined || outcome.changedPct >= NO_CHANGE_PCT),
          fresh: true,
          region,
        };
      }
      if (clock() >= deadline) return { frame: engine.state?.().current || null, changed: null, fresh: false };
      await wait(verifyPollMs);
    }
  }

  function startPulse() {
    if (pulseTimer !== null) return;
    // While the model thinks, the viewer is told the loop is alive; a stream
    // that says nothing for a minute looks dead, and the operator stops it.
    pulseTimer = schedule(() => {
      pulses += 1;
      emit('pulse', { pulses, steps });
    }, pulseMs);
    pulseTimer?.unref?.();
  }

  function stopPulse() {
    if (pulseTimer === null) return;
    cancel(pulseTimer);
    pulseTimer = null;
  }

  function finish(reason) {
    running = false;
    stopReason = String(reason || 'stopped').slice(0, 400);
    if (finishedAt === null) finishedAt = clock();
    stopPulse();
    emit('stop', { reason: stopReason, steps, retries, replans });
    try {
      log('vision', `Live control stopped: ${stopReason}`);
    } catch {
      // The log is a convenience, never a condition.
    }
    return state();
  }

  function markGoal(reason) {
    try {
      engine.markGoalReached?.(reason);
    } catch {
      // A goal marker that cannot be written does not undo the reached goal.
    }
    return finish(`goal reached — ${reason}`);
  }

  /**
   * The session reviewer's last reading. It belongs to the reviewer, not to the
   * engine: the engine only records pixels, so a summary read off it is always
   * empty and the decision would be made blind to what the screen says.
   */
  function lastReading() {
    if (typeof readReview !== 'function') return null;
    try {
      return readReview() || null;
    } catch {
      // A reviewer that cannot be asked is a decision made without it.
      return null;
    }
  }

  /** The reviewer's recent readings, newest first, for the motion the prompt describes. */
  function recentReadings() {
    if (typeof readReviews !== 'function') return [];
    try {
      const list = readReviews();
      return Array.isArray(list) ? list : [];
    } catch {
      // A reviewer that cannot be asked leaves the decision with one reading.
      return [];
    }
  }

  /** A kept frame file as a base64 image, or null when it cannot be read. */
  function frameImage(entry) {
    if (!entry?.file) return null;
    try {
      const bytes = fs.readFileSync(path.resolve(dataDir, String(entry.file)));
      return bytes.length ? bytes.toString('base64') : null;
    } catch {
      return null;
    }
  }

  /**
   * Ask for one action, with the failure that made the last one wrong.
   *
   * The two most recent frames go with the question when they are still on
   * disk: the reviewer's line says what the screen was, but only the picture
   * says what moved since. An endpoint that refuses the pair still gets the
   * labels and the frame record, because a refusal is not a reason to stop
   * acting.
   */
  async function decide({ frame, elements, failure }) {
    const live = engine.state?.() || {};
    const prior = (live.frames || []).find((entry) => Number(entry.seq) < Number(frame?.seq) && entry.file);
    const current64 = frameImage(frame);
    const prior64 = frameImage(prior);
    const images = current64 ? [...(prior64 ? [prior64] : []), current64] : [];
    const screenshot = current64 ? { previous: prior64 ? prior : null, current: true } : null;
    // Who is in front decides which habits may be offered; without a focus read
    // there is no safe scope, so the decision falls back to visible controls.
    let shortcutApp = '';
    let shortcuts = [];
    if (typeof readFocus === 'function') {
      try {
        const presence = await readFocus();
        const process = String(presence?.foreground?.process || '').trim();
        const title = String(presence?.foreground?.title || '').trim();
        shortcutApp = process || title;
        if (shortcutApp) shortcuts = shortcutsFor({ process, title }) || [];
      } catch {
        shortcutApp = '';
        shortcuts = [];
      }
    }
    const messages = (withScreenshot) =>
      controlPrompt({
        goal,
        frame,
        digest: typeof engine.digest === 'function' ? engine.digest({ count: 20 }) : '',
        elements,
        review: lastReading(),
        readings: recentReadings(),
        maxReviewLag: maxReviewLagFrames,
        history,
        failure,
        screenshot: withScreenshot ? screenshot : null,
        shortcuts,
        shortcutApp,
      });
    const options = { kind: 'vision-control', format: 'json', temperature: 0.1, timeoutMs: decisionTimeoutMs };
    let reply = await ask(messages(Boolean(images.length)), { ...options, images });
    if (!reply?.ok && images.length) reply = await ask(messages(false), { ...options, images: [] });
    if (!reply?.ok) throw new Error(reply?.error || 'the model did not answer');
    const parsed = parseJsonLoose(reply.content) || {};
    const raw = parsed.action && typeof parsed.action === 'object' ? parsed.action : parsed;
    const action = cleanAction(raw);
    const done = parsed.done === true || action?.type === 'done';
    return { done, why: textOf(parsed.why ?? parsed.reason ?? action?.why, 240), action };
  }

  /** A named target is the tracked element's current centre. */
  function place(action, elements) {
    if (action.target) {
      const wanted = action.target.toLowerCase();
      const found =
        elements.find((element) => String(element.label || '').toLowerCase() === wanted) ||
        elements.find((element) => String(element.label || '').toLowerCase().includes(wanted));
      if (!found) return null;
      return {
        ...action,
        target: String(found.label || action.target),
        x: (Number(found.x) || 0) + (Number(found.w) || 0) / 2,
        y: (Number(found.y) || 0) + (Number(found.h) || 0) / 2,
      };
    }
    if (POINT_TYPES.has(action.type) && (action.x === undefined || action.y === undefined)) return null;
    return action;
  }

  /**
   * One observe → decide → act → verify turn. Returns the controller state when
   * the loop should stop, and `{ ok: true }` when another turn should follow.
   */
  async function turn() {
    let frame = await look();
    if (!frame) throw new Error('There is no frame to read yet.');
    let failure = '';
    const decisions = maxReplans + 1;
    for (let index = 0; index < decisions; index++) {
      if (!running) return state();
      const elements = engine.state?.().elements || [];
      const verdict = await decide({ frame, elements, failure });
      if (verdict.done) return markGoal(verdict.why || 'the model marked the goal reached');
      if (!verdict.action) {
        replans += 1;
        failure = 'Your last answer had no usable action. Answer with exactly one action from the list.';
        emit('replan', { reason: failure, step: steps });
        continue;
      }
      const action = place(verdict.action, elements);
      if (!action) {
        replans += 1;
        failure = `The screen does not show anything called “${verdict.action.target}”. Name one of the tracked labels, or give x and y.`;
        emit('replan', { reason: failure, step: steps });
        continue;
      }
      let acted = false;
      let reason = '';
      // The frame the action is measured from: whatever the stream had kept
      // just before it ran. A tick that is too small for the whole screen can
      // still be compared around the point inside this frame.
      let actionSeq = 0;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (!running) return state();
        if (attempt) {
          retries += 1;
          emit('retry', { attempt, action: describeAction(action), reason, step: steps });
          await wait(retryDelayMs);
        }
        const before = clock();
        actionSeq = Number(engine.state?.().current?.seq) || actionSeq;
        try {
          await perform(action);
          acted = true;
          reason = '';
          emit('action', { action: describeAction(action), why: action.why || '', ms: clock() - before, step: steps });
          break;
        } catch (err) {
          reason = String(err?.message || err).slice(0, 240);
          lastError = reason;
          errors += 1;
        }
      }
      lastAction = describeAction(action);
      if (!acted) {
        replans += 1;
        failure = `${describeAction(action)} failed: ${reason}. Pick a different way to make progress.`;
        emit('replan', { reason: failure, step: steps });
        continue;
      }
      if (WAITING.has(action.type)) {
        history.unshift({ at: new Date(clock()).toISOString(), action: describeAction(action), changed: null, why: action.why || '' });
        history.length = Math.min(history.length, 40);
        return { ok: true };
      }
      await wait(settleMs);
      // What the stream had when the action finished: only a frame stored after
      // this one can be evidence about the action, so the check below asks for a
      // capture of its own instead of reading this one back.
      const sinceSeq = Number(engine.state?.().current?.seq) || Number(frame?.seq) || 0;
      // The point the click touched, in the normalized frame the model used.
      // Typing and keystrokes have no point, so their check stays whole-screen.
      const focus =
        POINT_TYPES.has(action.type) && Number.isFinite(Number(action.x)) && Number.isFinite(Number(action.y))
          ? { x: Number(action.x), y: Number(action.y) }
          : null;
      let check = { frame: null, changed: null, fresh: false };
      try {
        check = await verify({ sinceSeq, baselineSeq: actionSeq, focus });
      } catch (err) {
        lastError = String(err?.message || err).slice(0, 240);
        errors += 1;
      }
      const changed = check.changed;
      history.unshift({
        at: new Date(clock()).toISOString(),
        action: describeAction(action),
        changed,
        why: action.why || '',
        ...(changed === false && reason ? { reason } : {}),
      });
      history.length = Math.min(history.length, 40);
      if (check.frame?.seq) frame = check.frame;
      if (changed === true) return { ok: true };
      if (changed === null) {
        // No capture of its own arrived, so there is no verdict on the action.
        // Neither a panic nor a repeat: carry on from the newest frame.
        return { ok: true };
      }
      // The action ran and nothing moved: that is the one result a live loop
      // must never accept as success. Ask again with the fact.
      replans += 1;
      failure = `The screen did not change after ${describeAction(action)}. It probably missed its target; choose a different route.`;
      emit('replan', { reason: failure, step: steps });
    }
    return finish(`no progress after ${decisions} decision(s); the last attempt was ${lastAction || 'none'}`);
  }

  async function runLoop() {
    while (running) {
      if (steps >= limitSteps) return finish(`the step limit (${limitSteps}) was reached`);
      if (clock() - startedAt >= limitMs) return finish(`the time limit (${Math.round(limitMs / 1000)} s) was reached`);
      busy = true;
      startPulse();
      try {
        const outcome = await turn();
        if (outcome?.running === false || !running) return outcome;
      } catch (err) {
        lastError = String(err?.message || err).slice(0, 300);
        errors += 1;
        emit('error', { error: lastError, step: steps });
        if (errors >= maxErrors || err?.unreadable) return finish(lastError);
        await wait(retryDelayMs * 2);
      } finally {
        busy = false;
        stopPulse();
      }
      steps += 1;
    }
    return state();
  }

  function start(options = {}) {
    if (running) return state();
    const wanted = textOf(options.goal ?? goal, 500);
    if (!wanted) throw new Error('Live control needs a goal to work towards.');
    goal = wanted;
    limitSteps = Math.max(1, Math.min(200, Number(options.maxSteps) || maxSteps));
    limitMs = Math.max(1000, Math.min(30 * 60 * 1000, Number(options.maxMs) || maxMs));
    startedAt = clock();
    finishedAt = null;
    stopReason = null;
    steps = 0;
    retries = 0;
    replans = 0;
    errors = 0;
    pulses = 0;
    lastError = '';
    lastAction = null;
    history.length = 0;
    running = true;
    try {
      engine.setGoal?.(goal);
    } catch {
      // The goal lives on the controller too; the engine's copy is for the stream.
    }
    emit('start', { goal, limits: { maxSteps: limitSteps, maxMs: limitMs } });
    try {
      log('vision', `Live control started for “${goal}” (session ${sessionId})`);
    } catch {
      // See finish().
    }
    loop = runLoop().catch((err) => finish(String(err?.message || err)));
    return state();
  }

  function stop(reason = 'stopped by the operator') {
    if (!running) return state();
    return finish(reason);
  }

  function reset() {
    if (running) throw new Error('Stop live control before resetting it.');
    goal = '';
    startedAt = null;
    finishedAt = null;
    stopReason = null;
    steps = 0;
    retries = 0;
    replans = 0;
    errors = 0;
    lastError = '';
    lastAction = null;
    history.length = 0;
    return state();
  }

  return { start, stop, reset, state, turn, look };
}

export const visionControl = createVisionController({
  engine: vision,
  sessionId: 'main',
  readReview: () => visionReview.state()?.lastReview,
  readReviews: () => visionReview.state()?.history || [],
  readFocus: readPresence,
  publish: (type, data) => {
    try {
      visionBus.publish(type, data);
    } catch {
      // No viewers is the normal case.
    }
  },
});
