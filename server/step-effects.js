/**
 * Pure predicates used by the run loop to check that a step really did what it
 * reported, and to resume a retry at the step that failed instead of starting over.
 */

const MUTATING_STEPS = new Set(['type', 'click', 'doubleClick', 'rightClick', 'drag', 'playMedia']);

// Select-all and copy are legitimate no-op-looking keys: the screen does not have
// to change for them to have worked.
const COPY_OR_SELECT = /^(?:(?:ctrl|control)\s*\+\s*[ac]|\^[ac])$/i;

/** True when this step must visibly change the screen to count as performed. */
export function expectsScreenChange(step) {
  if (!step) return false;
  if (step.params?.visualChange === 'none') return false;
  if (step.params?.visualChange === 'required') return true;
  if (MUTATING_STEPS.has(step.type)) {
    if (step.type === 'type') {
      const text = String(step.params?.text ?? '').trim();
      const variable = String(step.params?.textVar ?? '').trim();
      if (!text && !variable) return false;
    }
    return true;
  }
  if (step.type === 'key') {
    const keys = (Array.isArray(step.params?.keys) ? step.params.keys : [step.params?.keys])
      .map((key) => String(key ?? '').trim())
      .filter(Boolean);
    if (!keys.length) return false;
    return keys.some((key) => !COPY_OR_SELECT.test(key));
  }
  return false;
}

/**
 * Windows a step claims to open. A document passed to launchApp is not checked
 * here: its proof is the file on disk, not a process name.
 */
export function windowChecksFor(step) {
  const params = step?.params || {};
  if (step?.type === 'launchApp') {
    const target = String(params.target || '').trim();
    if (!target || /[\\/]/.test(target)) return [];
    // "Google Chrome" is a display name and a window-title match, not a process.
    if (/\s/.test(target) && !/\.\w+$/.test(target)) return [{ title: target, label: target }];
    const leaf = target.replace(/\.exe$/i, '').trim();
    if (!leaf) return [];
    // Windows 11 packaged apps (Notepad) are started through an App Execution
    // Alias: the window can belong to another process than the one the alias
    // names, so its title counts as proof the app this step started is up.
    return [
      { process: leaf, label: leaf },
      { title: leaf, label: `${leaf} window` },
    ];
  }
  if (step?.type === 'openUrl') {
    return ['chrome', 'msedge', 'firefox'].map((process) => ({ process, label: process }));
  }
  return [];
}

/** Steps from the failed step onward, so a retry resumes instead of restarting. */
export function resumeSteps(steps, failedStepId) {
  const list = Array.isArray(steps) ? steps : [];
  const index = list.findIndex((step) => step?.id === failedStepId);
  return index > 0 ? list.slice(index) : list;
}

const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

// Controls that hold a caret. A click that leaves one of these focused in the
// window it aimed at has landed, even though the frame itself does not change.
const EDITABLE_CONTROLS = /^(edit|document|text|combobox)$/i;

/**
 * The caret a click left behind, in words, or '' when the focused control does
 * not prove the click landed. Fact-based: it reads the focused element Windows
 * reports, not the step's own claim and not the pixels.
 */
export function clickLandedOnInput({ step, focused = null } = {}) {
  if (String(step?.type || '') !== 'click') return '';
  if (!focused || focused.found === false) return '';
  const params = step?.params || {};
  const target = norm(params.window || params.title || params.foreground || '');
  const seen = norm(focused.window);
  if (!target || !seen) return '';
  if (!(seen.includes(target) || target.includes(seen))) return '';
  const control = String(focused.controlType || focused.localizedControlType || '').trim();
  if (focused.editable !== true && !EDITABLE_CONTROLS.test(control)) return '';
  const name = String(focused.name || '').trim().slice(0, 60);
  return name ? `the caret is in the “${name}” field` : 'the caret is in an editable control';
}

/**
 * Reasons a step can still be trusted when the screen did not visibly change:
 * a follow-up check passed, the field already holds the text, or the clicked
 * control is already the focused one. An empty string means nothing confirms it.
 */
/** Window to search for visible text: an explicit guard, else the current foreground. */
export function lookupWindowFor({ step, focused = null } = {}) {
  const guard = String(step?.params?.foreground || '').trim();
  if (guard) return guard;
  return String(focused?.window || '').trim();
}

export function corroboratesNoChange({ step, checks = [], focused = null, textFound = false } = {}) {
  if (Array.isArray(checks) && checks.length) return 'a follow-up check passed';
  const params = step?.params || {};
  const text = norm(params.text);
  if (step?.type === 'type' && text) {
    if (textFound) return 'the text is already present in the window';
    if (norm(focused?.value).includes(text)) return 'the field already contains the text';
    return '';
  }
  if (step?.type === 'click') {
    const label = norm(params.name ?? params.text ?? params.value);
    const focusedName = norm(focused?.name);
    if (label && focusedName && focusedName.includes(label)) return 'the control is already focused or selected';
    const caret = clickLandedOnInput({ step, focused });
    if (caret) return caret;
  }
  return '';
}

/**
 * The box the action itself touched, as fractions of the frame, or null.
 *
 * A point a step landed on (`clickPoint`, else its own x/y) is turned into a
 * small box around it using the frame's screen bounds. Actions with no point —
 * typing, a key press — have no region: the caret's place is not known here.
 */
export function actionRegion(step, frame, { radiusPx = 28 } = {}) {
  const point = step?.clickPoint || null;
  const x = Number(point?.x ?? step?.params?.x);
  const y = Number(point?.y ?? step?.params?.y);
  const screen = frame?.screen || null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const width = Number(screen?.width);
  const height = Number(screen?.height);
  if (!(width > 0) || !(height > 0)) return null;
  const radius = Math.max(1, Number(radiusPx) || 0);
  const clamp01 = (value) => Math.max(0, Math.min(1, value));
  const box = {
    x: clamp01((x - Number(screen.x || 0) - radius) / width),
    y: clamp01((y - Number(screen.y || 0) - radius) / height),
    w: clamp01((radius * 2) / width),
    h: clamp01((radius * 2) / height),
  };
  return box.w > 0 && box.h > 0 ? box : null;
}

/** The run's screen-change policy: only fail when nothing corroborated the step. */
export function screenChangeVerdict({ step, changedPct = 0, confirmedBy = '', region = null } = {}) {
  if (!expectsScreenChange(step)) return { ok: true };
  if (Number(changedPct) >= 1) return { ok: true };
  if (confirmedBy) return { ok: true, corroborated: confirmedBy };
  // The screen as a whole can sit still while the control under the click really
  // changed — a checkbox, a tab, a radio button. Movement in the box the action
  // touched is the change this check was asking for.
  if (region?.moved) {
    return { ok: true, corroborated: `the area the action touched changed (${Math.round(Number(region.peakDelta) || 0)}/255)` };
  }
  return {
    ok: false,
    message: `“${step?.name || step?.type}” reported success, but nothing on screen changed and no check confirmed it.`,
  };
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function planStepSignature(step) {
  return stableJson([step?.id ?? null, step?.type ?? null, step?.params ?? null, step?.condition ?? null, step?.optional ?? null]);
}

/**
 * Resume a plan at the step that failed, but only while the steps before it are
 * unchanged. A repair that added or altered earlier steps is kept intact: the
 * caller replays that plan in full instead of slicing the repair away.
 * Returns null when resuming is not safe.
 */
export function resumePlan(snapshotSteps, originalSteps, failedStepId) {
  const snapshot = Array.isArray(snapshotSteps) ? snapshotSteps : [];
  const original = Array.isArray(originalSteps) ? originalSteps : [];
  const snapshotIndex = snapshot.findIndex((step) => step?.id === failedStepId);
  const originalIndex = original.findIndex((step) => step?.id === failedStepId);
  if (snapshotIndex <= 0 || originalIndex <= 0) return null;
  if (snapshotIndex !== originalIndex) return null;
  const prefixChanged = original
    .slice(0, originalIndex)
    .some((step, index) => planStepSignature(step) !== planStepSignature(snapshot[index]));
  if (prefixChanged) return null;
  return { steps: snapshot.slice(snapshotIndex), skipped: snapshotIndex };
}

/**
 * Recovery retries may only slice a snapshot that is the exact plan that ran.
 * Any added, removed or replaced step is part of the repair (often a launch,
 * wait or refocus inserted before the failure), so the snapshot replays whole.
 */
export function resumeRecoveryPlan(snapshotSteps, ranSteps, failedStepId) {
  const snapshot = Array.isArray(snapshotSteps) ? snapshotSteps : [];
  const ran = Array.isArray(ranSteps) ? ranSteps : [];
  if (snapshot.length !== ran.length) return null;
  return resumePlan(snapshot, ran, failedStepId);
}

// Effects a second run would duplicate rather than re-establish: the same text
// typed twice, the same file written twice, a download or a playback repeated.
const REPEAT_SIDE_EFFECTS = new Set(['type', 'clipboard', 'writeTextFile', 'downloadMedia', 'playMedia', 'installApp', 'runTool']);

function effectKey(step) {
  return stableJson([step?.type ?? null, step?.params ?? null]);
}

/** True when running this step again would duplicate a side effect it already had. */
export function repeatsSideEffect(step) {
  return REPEAT_SIDE_EFFECTS.has(String(step?.type || ''));
}

/**
 * Steps whose effect already happened must not run again just because a repair
 * changed the plan before them. Matching is exact (type + params): a changed
 * step is a new attempt and is kept. Returns facts, never completions — the
 * carried steps are dropped from the retry and recorded, not marked passed.
 */
export function carryForwardPassedEffects(snapshotSteps, ranSteps) {
  const passed = (Array.isArray(ranSteps) ? ranSteps : []).filter((step) => step?.status === 'passed');
  const done = new Set(passed.filter(repeatsSideEffect).map(effectKey));
  const carried = [];
  const steps = (Array.isArray(snapshotSteps) ? snapshotSteps : []).filter((step) => {
    if (!repeatsSideEffect(step) || !done.has(effectKey(step))) return true;
    carried.push({ name: String(step.name || step.type).slice(0, 100), type: step.type });
    return false;
  });
  return { steps, carried };
}

/**
 * Does this repair actually perform the step it claims to replace?
 *
 * A repair is often preparation: wait for the screen to settle, focus the
 * window, clear a stray menu. Those make a click land, but they are not the
 * click. When one of them was allowed to *replace* the step, “Click
 * Notifications” passed on the output of a wait — the control was never
 * clicked, no click point was recorded, and the run reported success for work
 * it never did. Only a step that does the same job may stand in for it.
 */
const CLICK_ACTIONS = new Set(['clickElement', 'click', 'doubleClick', 'rightClick']);
const ACTIVATION_KEYS = /^(?:enter|return|space|numpadenter)$/i;

function keysOf(step) {
  const raw = step?.params?.keys;
  return (Array.isArray(raw) ? raw : [raw])
    .map((key) => String(key ?? '').trim())
    .filter(Boolean);
}

/**
 * Does the focused control prove that an activation key lands on the control
 * this step names? Enter and Space activate *the focused control* and nothing
 * else: with a form in front, Enter submits that form, which is not a click on
 * “Save”. Only a caret already sitting in the named control (same window, same
 * label) makes the key press the click. Returns the reason, or ''.
 */
export function activationLandsOnControl({ step, focused = null } = {}) {
  if (!focused || focused.found === false) return '';
  const params = step?.params || {};
  const label = norm(params.name ?? params.text ?? params.value);
  const control = norm(focused.name);
  if (!label || !control || !(control.includes(label) || label.includes(control))) return '';
  const window = norm(params.window || params.title || params.foreground || '');
  const shown = norm(focused.window);
  if (window && shown && !(shown.includes(window) || window.includes(shown))) return '';
  return `the focused control is “${String(focused.name || '').trim().slice(0, 60)}”`;
}

export function performsStepAction(step, steps = [], { focused = null } = {}) {
  const type = String(step?.type || '');
  const list = (steps || []).filter(Boolean);
  if (!type || !list.length) return false;
  const has = (...types) => list.some((entry) => types.includes(String(entry.type || '')));
  if (CLICK_ACTIONS.has(type)) {
    // A click is replaced by a click. Enter or Space is only the click when the
    // named control already holds the caret; otherwise the keys prepare the
    // screen and the click itself still has to land.
    if (has('clickElement', 'click', 'doubleClick', 'rightClick')) return true;
    if (!activationLandsOnControl({ step, focused })) return false;
    return list.some((entry) => String(entry.type) === 'key' && keysOf(entry).some((key) => ACTIVATION_KEYS.test(key)));
  }
  if (type === 'home') return has('home', 'clickElement', 'click');
  if (type === 'type') return has('type', 'clipboard');
  if (type === 'clipboard') return has('clipboard', 'type');
  if (type === 'launchApp') return has('launchApp', 'openUrl', 'focusWindow');
  if (type === 'openUrl') return has('openUrl', 'launchApp');
  if (type === 'focusWindow') return has('focusWindow', 'launchApp', 'openUrl');
  if (type === 'playMedia') return has('playMedia', 'click', 'clickElement');
  if (['waitFor', 'expect', 'verifyScreen', 'verifyPlayback', 'mediaHold'].includes(type)) return has(type);
  if (type === 'drag') return has('drag', 'dragCopy');
  if (type === 'dragCopy') return has('dragCopy', 'drag');
  // Every other step is only replaced by its own kind: a wait cannot stand in
  // for a window action, a key press or a saved file.
  return has(type);
}
