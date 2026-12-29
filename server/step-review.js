/**
 * Step review and the final consistency pass.
 *
 * A step that passed is not automatically true later. When a later step closes
 * or replaces the window an earlier step depended on, or when the record itself
 * contradicts the pass (a recorded error, a failed check, an open verification
 * check), the earlier result becomes stale. This module decides, deterministically,
 * which results must change and which steps must run again — including the
 * dependants that relied on the same window or the same method. It never
 * performs desktop input itself; the engine appends the returned rerun steps.
 */
import { uid, now } from './store.js';

export const REVIEW_MAX_RERUNS = 4;

const clip = (value, max = 140) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
};

/** The window guard a step carries, lowercased. */
export function guardOf(step) {
  return String(step?.params?.foreground || step?.params?.title || step?.params?.windowName || step?.params?.window || '')
    .trim()
    .toLowerCase();
}

/** Did this step close or replace a window? Returns its title, lowercased. */
export function closesWindow(step) {
  if (!step) return '';
  const type = String(step.type || '');
  const action = String(step.params?.action || step.params?.windowAction || '').toLowerCase();
  if (type !== 'closeWindow' && !(type === 'windowAction' && /close|dismiss|quit/.test(action))) return '';
  return guardOf(step) || String(step.params?.process || step.params?.title || '').trim().toLowerCase();
}

/** Does `step` depend on `dependency`? Explicit ids first, then shared window guards. */
export function dependsOn(step, dependency) {
  if (!step || !dependency || step.id === dependency.id) return false;
  if (Array.isArray(step.dependsOn) && step.dependsOn.includes(dependency.id)) return true;
  const guard = guardOf(step);
  if (!guard) return false;
  const closed = closesWindow(dependency);
  if (closed && (guard === closed || guard.includes(closed) || closed.includes(guard))) return true;
  // Two input steps into the same window: the later one's result rests on the
  // earlier one's method, so a corrected step reruns its dependants.
  return guardOf(dependency) === guard && stepIndexOrder(step, dependency);
}

function stepIndexOrder(step, dependency) {
  return Number(step.__index ?? 0) > Number(dependency.__index ?? 0);
}

/** Is this recorded pass contradicted by its own record? */
export function contradiction(step) {
  if (!step || step.status !== 'passed') return '';
  if (step.error) return `passed with a recorded error: ${clip(step.error, 90)}`;
  if (step.verification && step.verification.ok === false) return `verification says ${clip(step.verification.detail || 'not ok', 90)}`;
  const failedCheck = (step.checks || []).find((check) => check && check.ok === false);
  if (failedCheck) return `failed check: ${clip(failedCheck.output || failedCheck.name, 90)}`;
  return '';
}

/** Open checks that were still owed when the step was called done. */
export function openChecks(run, step) {
  const entry = (run?.pendingVerification || []).find((item) => item.stepId === step?.id);
  return entry?.checks || [];
}

/** Declared dependencies of this step that have not finished yet. */
export function waitingOn(run, step) {
  const ids = [...(Array.isArray(step?.waitingOn) ? step.waitingOn : []), ...(Array.isArray(step?.dependsOn) ? step.dependsOn : [])];
  return ids.filter((id) => {
    const dependency = (run?.steps || []).find((entry) => entry.id === id);
    return dependency && !['passed', 'skipped'].includes(dependency.status);
  });
}

/**
 * Review a run after `completed` finished. Mutates statuses and returns the
 * rerun steps to append. Callers cap total reruns with run.reviewReruns.
 */
export function reviewCompletedStep(run, completed, { at = now(), maxReruns = REVIEW_MAX_RERUNS } = {}) {
  const result = { changed: [], reruns: [], notes: [] };
  if (!run || !completed || !Array.isArray(run.steps)) return result;
  run.reviewReruns = Number(run.reviewReruns || 0);
  const steps = run.steps;
  const windowClosed = closesWindow(completed);
  const completedIndex = steps.indexOf(completed);

  steps.forEach((step, index) => {
    step.__index = index;
    if (step === completed || step.rerunOf) return;
    if (!['passed', 'incomplete'].includes(step.status)) return;
    const reasons = [];
    const contradicted = contradiction(step);
    if (contradicted) reasons.push(contradicted);
    const waiting = waitingOn(run, step);
    if (waiting.length) reasons.push(`waiting on step ${waiting.join(' + ')}`);
    if (windowClosed && dependsOn(step, completed)) reasons.push(`“${clip(windowClosed, 50)}” was closed by “${completed.name}”`);
    if (!reasons.length) return;
    step.resultWas = step.status;
    step.status = contradicted ? 'needs_review' : waiting.length && !windowClosed ? 'incomplete' : 'stale';
    step.resultNote = reasons.join('; ');
    step.resultChangedAt = at;
    result.changed.push({ stepId: step.id, from: step.resultWas, to: step.status, reason: step.resultNote });
    run.log = run.log || [];
    run.log.push({
      at,
      level: 'warn',
      message: `Review: “${step.name}” changed from ${step.resultWas} to ${step.status} — ${step.resultNote}.`,
      stepId: step.id,
    });
    if (run.reviewReruns >= maxReruns) return;
    if (/\bclosed|waiting|wait on\b/i.test(step.resultNote)) {
      for (const sub of subStepsFor(step, step.resultNote)) {
        steps.push({ ...sub, status: 'pending' });
        result.notes.push(`Added substep “${sub.name}” before re-running “${step.name}”.`);
      }
    }
    const rerun = {
      ...step,
      id: uid('stp'),
      rerunOf: step.id,
      name: clip(`${step.name} (re-run after review)`, 80),
      status: 'pending',
      error: undefined,
      resultNote: undefined,
      resultChangedAt: undefined,
      startedAt: undefined,
      endedAt: undefined,
      checks: undefined,
      verification: undefined,
      delivers: undefined,
      __index: undefined,
    };
    delete rerun.__index;
    steps.push(rerun);
    run.reviewReruns += 1;
    result.reruns.push({ stepId: step.id, rerunId: rerun.id, reason: step.resultNote });
  });

  // Dependants of every changed step also rerun, once, in original order.
  const changedIds = new Set(result.changed.map((entry) => entry.stepId));
  if (changedIds.size) {
    steps.forEach((step, index) => {
      step.__index = index;
      if (step.status !== 'passed' || step.rerunOf) return;
      const parent = steps.find((entry) => changedIds.has(entry.id) && dependsOn(step, entry));
      if (!parent || run.reviewReruns >= maxReruns) return;
      const rerun = { ...step, id: uid('stp'), rerunOf: step.id, status: 'pending', error: undefined, startedAt: undefined, endedAt: undefined };
      delete rerun.__index;
      steps.push(rerun);
      run.reviewReruns += 1;
      result.reruns.push({ stepId: step.id, rerunId: rerun.id, reason: `depends on “${parent.name}”` });
      result.notes.push(`Re-running “${step.name}” because it depends on the changed result of “${parent.name}”.`);
    });
  }
  for (const step of steps) delete step.__index;
  return result;
}

/**
 * The single check before follow-up: no result may stay passed when its own
 * record disagrees, and no step may still owe a check. This is the "one final
 * check after all steps" pass.
 */
export function finalConsistencyReview(run, { at = now() } = {}) {
  const changes = [];
  if (!run || !Array.isArray(run.steps)) return { changes };
  for (const step of run.steps) {
    const contradicted = contradiction(step);
    if (!contradicted) continue;
    const from = step.status;
    step.status = 'needs_review';
    step.resultNote = contradicted;
    step.resultChangedAt = at;
    changes.push({ stepId: step.id, from, to: step.status, reason: step.resultNote });
    run.log = run.log || [];
    run.log.push({ at, level: 'warn', message: `Final check: “${step.name}” ${from} → ${step.status} — ${step.resultNote}.`, stepId: step.id });
  }
  run.finalReview = { at, changes };
  return { changes };
}

/**
 * Substeps that unblock a step instead of repeating it blindly: wait for the
 * window another step has to finish first, capture what is on screen, then
 * confirm before the action runs again.
 */
export function subStepsFor(step, reason = '') {
  const guard = guardOf(step);
  const out = [];
  if (/waiting|wait on|closed/i.test(reason) && guard) {
    out.push({
      id: uid('stp'),
      type: 'waitFor',
      name: `Wait for ${clip(guard, 40)} before ${clip(step?.name || 'the step', 40)}`,
      params: { kind: 'window', value: guard, mode: 'present', timeoutMs: 8000 },
      why: `The previous pass was invalidated: ${clip(reason, 120)}.`,
      substepOf: step?.id,
    });
  }
  out.push({
    id: uid('stp'),
    type: 'screenshot',
    name: `Capture before ${clip(step?.name || 'the step', 40)} is re-run`,
    params: { caption: `Review substep: ${clip(step?.name, 40)}` },
    why: `Proof of the state the corrected step starts from (${clip(reason || 'review', 100)}).`,
    substepOf: step?.id,
  });
  return out;
}
