import fs from 'node:fs';
import path from 'node:path';
import { db, persist, uid, now, logActivity } from './store.js';
import {
  executeStep,
  captureScreenSignature,
  inspectWindowState,
  readFocusedElement,
  findUiElement,
  findUiElementByOcr,
  findOpenUrl,
  findExistingDownload,
  findDownloadedFile,
  readScreenContext,
  captureScreenFrame,
  readPresence,
  readForegroundWindow,
  readWindowRect,
  readWindowText,
  silentCheck,
  resolveCheckFile,
} from './automation.js';
import { judgeTargetFor, normalizeText } from './judgement.js';
import { enqueueFrameJob, drainFrameQueue, clearFrameQueue, markReaderBlind, readerIsBlind } from './frame-queue.js';
import { aimBeforeStep, aimAt, aimTargetForChoice, aimWithin, resetAimState } from './aim.js';
import { isWindowRelative, toWindowOffset } from './window-relative.js';
import { registerActiveStep, clearActiveStep } from './nudge.js';
import { assessStep, classifyWindow, launchProducedNewWindow, looksLikeSavedDocument, reviewPrevious } from './step-context.js';
import { classifyPresence, holdDecision, learnHold, completionFor, isFocusStealing, isQuickStep, silentChecksFor, isOwnInput } from './presence.js';
import { recordAction } from './action-log.js';
import { sendContinuation } from './agent-awareness.js';
import { enqueue } from './pipeline.js';
import { firewallCheck } from './firewall.js';
import { addNote } from './handoff.js';
import { noteStepOutcome, pinStepIntents, similarSolutions, spotIntent } from './step-factoring.js';
import { closeoutFor, recordCloseout } from './closeout.js';
import { afterRunAutoRepair, autoRepairSettings, focusLevelFor, importanceOf, incompleteStepEntries, reorderBeforeStep } from './auto-repair.js';
import { checkStepMonitor } from './monitors.js';
import { beginRunObservation, endRunObservation } from './app-observer.js';
import { liveControl, probeLiveBackend, isPlatformRefusal } from './platform.js';
import { actionRegion, expectsScreenChange, windowChecksFor, resumePlan, corroboratesNoChange, screenChangeVerdict, clickLandedOnInput, performsStepAction } from './step-effects.js';

// Per-run adapters supplied by tests so the screen policy can run without a UI.
const runProbes = new Map();
import { deliberateStep } from './deliberation.js';
import { beginStepThink, recordThinkOutcome, stepThinkSettings, thinkBlocked, thinkRepairCandidates } from './step-think.js';
import { checkAgentAction, describeGoalCheck } from './goal-check.js';
import { carryCompletedSteps, normalizeRecheckSettings, runPendingRecheck, markRunInterrupted } from './pending-recheck.js';
import {
  normalizeScreenReviewSettings,
  reviewOutcome,
  screenReviewAttempts,
  screenReviewCaption,
  screenReviewCheck,
  shouldReviewStep,
} from './screen-review.js';
import { finalConsistencyReview } from './step-review.js';
import { diffRegion, diffSignatures, signatureHash, shouldAuditVisual, visualChangeMatters } from './visual.js';
import { adaptiveAdvice, gateDecision, gateSummary } from './gate.js';
import { optionsFor, positionLine, positionOf, referenceCompare, whereToNext } from './navigate.js';
import { waitUntilStill } from './frames.js';
import { currentFindings } from './vision-findings.js';
import {
  describeReading,
  duplicatesStep,
  normalizeImpliedStep,
  normalizePageReadSettings,
  readPage,
  shouldReadPage,
  capturePageFrame,
} from './page-read.js';
import { analyzeRun, writeRunNote, addSuggestion, suggestionsFor, planSteps, workflowGoal, appIsRunning, normalizePlanSteps } from './planner.js';
import { launchPrerequisite, withLaunchPrerequisite } from './app-launch-hints.js';
import { checkRunStep, checkRunGoal } from './goal-check.js';
import { canRetry, recordRetryOutcome } from './retry-budget.js';
import { catalogEntry, isInstalledAppWindow } from './app-install.js';
import { presenterStart, presenterBeginStep, presenterAfterStep, presenterFailStep, presenterFinish, presenterAdoptApp } from './foreground-presenter.js';
import { agentReplan, rememberAgentLesson } from './agent-replan.js';
import {
  repairCandidates,
  recallRepairMemory,
  rememberRepairMemory,
  repairAdvice,
  repairSignature,
  canContinueSafely,
  failedStepEntries,
  failureSummary,
} from './repair.js';

const queue = [];
// Runs in flight: runId → { live }. A live run holds the one real desktop;
// simulated runs never touch it, so they can share the machine with it.
const running = new Map();
const runTasks = new Map();
const runBackgroundTasks = new Map();
const runProgressListeners = new Set();
const pendingRunProgress = new Map();
let runProgressTimer = null;
let runFinishedHook = null;
let stepFrameSource = null;

function trackRunBackgroundTask(runId, task) {
  if (!runBackgroundTasks.has(runId)) runBackgroundTasks.set(runId, new Set());
  const tasks = runBackgroundTasks.get(runId);
  let tracked;
  tracked = Promise.resolve(task).finally(() => {
    tasks.delete(tracked);
    if (!tasks.size) runBackgroundTasks.delete(runId);
  });
  tasks.add(tracked);
  return tracked;
}

/** Resolve after the run and its already-scheduled closeout work have settled. */
export async function waitForRunCompletion(runId) {
  while (true) {
    const task = runTasks.get(runId);
    if (task) await task;
    const background = [...(runBackgroundTasks.get(runId) || [])];
    if (background.length) await Promise.allSettled(background);
    if (!runTasks.has(runId) && !running.has(runId) && !runBackgroundTasks.has(runId)) break;
  }
  return findRun(runId);
}

export function setRunFinishedHook(fn) {
  runFinishedHook = typeof fn === 'function' ? fn : null;
}

export function subscribeRunProgress(listener) {
  if (typeof listener !== 'function') return () => {};
  runProgressListeners.add(listener);
  return () => runProgressListeners.delete(listener);
}

function publishRunProgress(run) {
  if (!run?.id || !runProgressListeners.size) return;
  pendingRunProgress.set(run.id, summary(run));
  if (runProgressTimer) return;
  runProgressTimer = setTimeout(() => {
    runProgressTimer = null;
    const updates = [...pendingRunProgress.values()];
    pendingRunProgress.clear();
    for (const listener of [...runProgressListeners]) {
      for (const current of updates) {
        try { listener({ type: 'run', run: current, at: now() }); } catch { /* a closed tab cannot interrupt a run */ }
      }
    }
  }, 120);
  runProgressTimer.unref?.();
}

/**
 * Where a passing step can find the live vision engine's newest frame, or null
 * when nothing is watching. The engine stays independent of that stream: it
 * asks for a reference and records it, nothing more.
 */
export function setStepFrameSource(fn) {
  stepFrameSource = typeof fn === 'function' ? fn : null;
}
let tickTimer = null;

const MAX_RUNS = 120;
// The ceiling for settings.parallelRuns: enough to keep the machine busy, few
// enough that several runs cannot pile up on one model endpoint.
const MAX_PARALLEL_RUNS = 6;
// What an unset parallelRuns means: three workflows in flight.
const DEFAULT_PARALLEL_RUNS = 3;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Steps that send input into the desktop themselves.
const INPUT_STEPS = new Set([
  'type',
  'key',
  'clipboard',
  'click',
  'doubleClick',
  'rightClick',
  'clickElement',
  'drag',
  'dragCopy',
  'scroll',
  'playMedia',
  'windowAction',
]);

// Retry backoff is a control boundary, not an uninterruptible sleep. Paused
// time does not consume the delay, and cancellation must prevent another try.
async function waitBeforeRetry(run, ms) {
  let remaining = ms;
  while (remaining > 0) {
    await waitWhileRunPaused(run);
    if (run.cancelRequested) return;
    const chunk = Math.min(250, remaining);
    const started = Date.now();
    await sleep(chunk);
    remaining -= Math.min(chunk, Date.now() - started);
  }
  await waitWhileRunPaused(run);
}

async function waitWhileRunPaused(run) {
  let paused = false;
  while (run.pauseRequested && !run.cancelRequested) {
    if (!paused) {
      run.paused = true;
      pushLog(run, 'info', 'Run paused by operator; holding before the next step.');
      persist();
      paused = true;
    }
    await sleep(250);
  }
  if (paused) {
    run.paused = false;
    pushLog(run, 'info', 'Run resumed by operator.');
    persist();
  }
}

function categorizeFailure(step) {
  const text = `${step.error || ''} ${step.type} ${step.name || ''}`.toLowerCase();
  if (/timeout|timed out/.test(text)) return 'timeout';
  if (step.type === 'runTool') return 'tool_missing';
  if (step.type === 'launchApp' || step.type === 'focusWindow') return 'window_not_found';
  if (step.type === 'verifyScreen' || step.type === 'verifyPlayback' || step.type === 'mediaHold') return 'visual_assertion_failed';
  if (step.type === 'aiExtract') return 'ai_error';
  if (step.type === 'waitFor' || step.type === 'expect') return /window/.test(text) ? 'window_not_found' : 'assertion_failed';
  if (step.type === 'openUrl') return 'navigation_failed';
  if (step.type === 'type' || step.type === 'key' || step.type === 'clipboard' || step.type === 'click' || step.type === 'doubleClick' || step.type === 'drag') return 'input_failed';
  if (/file|path|directory/.test(text)) return 'file_issue';
  if (/tool/.test(text)) return 'tool_missing';
  if (/process/.test(text)) return 'process_missing';
  if (/ai|model|empty response/.test(text)) return 'ai_error';
  return 'unknown';
}

function failureSignature(step) {
  const message = String(step.error || 'failed')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${step.type}:${message}`;
}

const ERROR_CODES = {
  timeout: 'TIMEOUT',
  window_not_found: 'WINDOW_NOT_FOUND',
  process_missing: 'PROCESS_MISSING',
  tool_missing: 'TOOL_NOT_FOUND',
  navigation_failed: 'NAVIGATION_FAILED',
  input_failed: 'INPUT_FAILED',
  assertion_failed: 'ASSERTION_FAILED',
  visual_assertion_failed: 'VISUAL_ASSERTION_FAILED',
  file_issue: 'FILE_ERROR',
  ai_error: 'AI_ERROR',
  unknown: 'UNKNOWN',
};

export function estimateComplexity(workflow) {
  const steps = workflow.steps || [];
  let score = 10 + steps.length * 4;
  if (steps.some((step) => step.type === 'waitFor')) score += 10;
  if (steps.some((step) => step.type === 'runTool')) score += 12;
  score += steps.filter((step) => step.optional).length * 4;
  if (workflow.failurePolicy?.onFailure === 'retry') score += 5;
  if ((workflow.patternTags || []).some((tag) => /security|login|credential/i.test(tag))) score += 10;
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function needsAdvancedPlanning(workflow) {
  const steps = workflow.steps || [];
  const score = estimateComplexity(workflow);
  return (
    score >= 55 ||
    steps.some((step) => step.type === 'runTool') ||
    steps.filter((step) => step.optional).length >= 2 ||
    (workflow.patternTags || []).some((tag) => /security|login|credential|replan/i.test(tag))
  );
}

export function workflowStats(workflow) {
  const runs = db().runs.filter((run) => run.workflowId === workflow.id && !run.shadow);
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const recent = runs.filter((run) => new Date(run.createdAt || 0).getTime() >= cutoff);
  const considered = recent.filter((run) => ['passed', 'failed', 'needs_review', 'cancelled'].includes(run.status));
  const failed7d = recent.filter((run) => run.status === 'failed').length;
  const soft = considered.filter((run) => run.status === 'needs_review').length;
  const retries = considered.reduce((total, run) => total + Number(run.retryCount || 0), 0);
  const base = considered.length ? Math.round((100 * (failed7d + 0.5 * soft)) / considered.length) : 0;
  const retryPenalty = considered.length ? Math.min(25, Math.round((100 * retries) / (considered.length * 3))) : 0;
  const complexity = estimateComplexity(workflow);
  const latest = runs[0];
  return {
    totalRuns: runs.length,
    totalFailures7d: failed7d,
    flakinessScore: Math.min(100, base + retryPenalty),
    avgComplexity: complexity,
    requiresAdvancedPlanning: needsAdvancedPlanning(workflow),
    latestErrorCode: latest?.lastErrorCode || null,
    latestErrorCategory: latest?.errorCategory || null,
  };
}

export function summary(run) {
  const steps = run.steps || [];
  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    // The operator's own words stay in the header: the run was queued to reach
    // this intent, not just to execute a list of steps.
    goal: run.goal || '',
    screenReviewCount: (run.screenReviews || []).length,
    // Reads the check could not make (model offline, no window scope). They are
    // counted apart so "checked" only ever means "actually judged".
    screenReviewSkipped: (run.screenReviews || []).filter((entry) => entry.status === 'skipped').length,
    // Frames the reader never answered for. Counted apart from the reviews so a
    // reader that is down cannot be mistaken for a screen that was checked.
    screenReviewUnread: (run.screenReviewSkips || []).length,
    // What the approval ladder did with the moves it scored: acted at 90%, waited
    // for a better option above 50%, held below it.
    gate: gateSummary(run.gateDecisions),
    // Settings the evidence argues for. Proposed only: learning never changes the
    // operator's settings on its own.
    gateAdvice: adaptiveAdvice({
      decisions: run.gateDecisions || [],
      outcomes: (run.steps || [])
        .filter((entry) => entry.gate?.decisions?.some((decision) => decision.band === 'act'))
        .map((entry) => ({ band: 'act', ok: entry.status === 'passed' })),
    }),
    aims: (run.aims || []).length,
    // A verdict per automatic check, not just a picture: pass, mismatch, or an
    // honest "could not read". A mismatch that survived its retry sends the run
    // to review instead of letting it read as a clean pass.
    screenReviewMismatches: (run.screenMismatches || []).length,
    screenReviewUnresolved: Boolean(run.screenReviewUnresolved),
    screenReviews: (run.screenReviews || []).slice(-4),
    screenMismatches: (run.screenMismatches || []).slice(-3),
    // What the frame showed between steps, and the steps that reading added.
    pageReads: (run.pageReads || []).slice(-3),
    screenReadSteps: (run.screenReadSteps || []).slice(-4),
    // The latest goal check, not the trace: the run detail shows one record and
    // every state poll carries these summaries for every run.
    goalCheck: run.goalCheck
      ? {
          status: run.goalCheck.status,
          complete: run.goalCheck.complete,
          note: run.goalCheck.note,
          stepName: run.goalCheck.stepName || '',
          at: run.goalCheck.at,
          remaining: run.goalCheck.remaining,
          wentWrong: run.goalCheck.wentWrong,
          tryNext: run.goalCheck.tryNext,
        }
      : null,
    status: run.status,
    dryRun: run.dryRun,
    liveFallback: run.liveFallback || null,
    // The hand-off restore's own verdict, so the run card can show that the
    // restore never landed. Without it the run's only start-screen trace is the
    // log's memory-cache line, which says a marker was reused and nothing
    // about whether the desk ever came back to that screen.
    startMarkerStatus: run.startMarkerStatus || null,
    shadow: Boolean(run.shadow),
    // Whether the supervisor has taken this failure out of its queue. Without the
    // flag on the served runs, a poller cannot watch the queue drain.
    supervised: Boolean(run.supervised),
    trigger: run.trigger,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    durationMs: run.durationMs,
    paused: Boolean(run.pauseRequested),
    skipRequested: Boolean(run.skipRequested),
    cancelRequested: Boolean(run.cancelRequested),
    total: steps.length,
    passed: steps.filter((s) => s.status === 'passed').length,
    failed: steps.filter((s) => s.status === 'failed').length,
    // Steps whose silent checks have not settled yet: they read as passed in the
    // run but must not be presented as finished until those checks answer.
    awaitingChecks: (run.pendingVerification || []).length,
    // What the observer engine said about this run while it was executing.
    observations: (run.observations || []).slice(-6),
    // "checking" only while the review loop will actually re-read it; a failed or
    // cancelled run keeps its queued check as history ("unverified").
    verificationState:
      run.verificationState ||
      (run.pendingVerification?.length
        ? run.dryRun || run.shadow
          ? 'unverified'
          : ['passed', 'needs_review'].includes(run.status)
            ? 'checking'
            : 'unverified'
        : ''),
    verificationAttempts: Number(run.verificationAttempts || 0),
    verificationStalled: Boolean(run.verificationStalled),
    verificationReviews: (run.verificationReview || []).slice(-3).map((entry) => ({
      kind: entry.kind,
      attempt: entry.attempt,
      detail: String(entry.detail || '').slice(0, 240),
      drift: entry.drift ?? null,
      suggestions: (entry.suggestions || []).slice(0, 2),
    })),
    stepStalled: run.stepStalled
      ? { stepName: run.stepStalled.stepName, elapsedMs: run.stepStalled.elapsedMs, suggestion: run.stepStalled.suggestion }
      : null,
    evidenceCount: (run.evidence || []).length,
    retryCount: Number(run.retryCount || 0),
    errorCategory: run.errorCategory || null,
    failureSignature: run.failureSignature || null,
    errorSummary: run.errorSummary || null,
    failedSteps: (run.failedSteps || []).slice(0, 8).map((entry) => ({
      ...entry,
      error: String(entry.error || '').slice(0, 400),
    })),
    repairCount: Number(run.repairCount || 0),
    continuedAfterFailure: Boolean(run.continuedAfterFailure),
    replanCount: Number(run.replanCount || 0),
    replannedAfterFailure: Boolean(run.replannedAfterFailure),
    focusLevel: Number(run.focusLevel || 1),
    autoRepair: run.autoRepair || null,
    monitor: run.monitor
      ? { reads: Number(run.monitor.reads || 0), reorders: Number(run.monitor.reorders || 0), lastNote: run.monitor.lastNote || '', lastReadAt: run.monitor.lastReadAt || null }
      : null,
    supersededSteps: (run.supersededSteps || []).slice(-8),
    agentReplans: (run.agentReplans || []).slice(-4).map((entry) => ({
      step: entry.step,
      method: entry.method,
      diagnosis: String(entry.diagnosis || '').slice(0, 300),
      confidence: entry.confidence,
      replacesStep: Boolean(entry.replacesStep),
      steps: entry.steps || [],
      remaining: entry.remaining || [],
      at: entry.at,
    })),
    followup: run.followup || null,
    followupFailed: Boolean(run.followupFailed),
    closeout: closeoutFor(run),
    recovered: Boolean(run.recovered),
    patternTags: run.patternTags || [],
    agentRole: run.agentRole || 'operator',
    missionId: run.missionId || null,
    lastErrorCode: run.lastErrorCode || null,
    lastErrorCategory: run.lastErrorCategory || run.errorCategory || null,
    runComplexityScore: Number(run.runComplexityScore || 0),
    requiresAdvancedPlanning: Boolean(run.requiresAdvancedPlanning),
    reviewed: Boolean(run.review && run.review.status === 'reviewed'),
    analyzed: Boolean(run.analysis),
    ledgerCount: (run.ledger || []).length,
    visualWarnings: (run.visualWarnings || []).length,
    visualChecks: run.visualChecks !== false,
    position: run.position || null,
    presence: run.presence || null,
    deferrals: (run.deferrals || []).slice(-3),
    recoveryOf: run.recoveryOf || null,
    recoveryPackId: run.recoveryPackId || null,
    recoveryDepth: Number(run.recoveryDepth || 0),
    recoveryStatus: run.recovery?.status || null,
    recoveryVerdict: run.recovery?.verdict || null,
  };
}

/**
 * A finished run is not waiting for the desktop any more. Without this the last
 * presence reading stays `holding: true` and a passed run still looks queued
 * behind the user in the console.
 */
export function clearPresenceHold(run = null) {
  if (!run?.presence) return run;
  run.presence = { ...run.presence, holding: false, waitMs: 0, reason: '' };
  return run;
}

export function findRun(id) {
  const run = db().runs.find((r) => r.id === id) || null;
  if (run) {
    if (!Array.isArray(run.ledger)) run.ledger = [];
    if (run.position === undefined) run.position = null;
  }
  return run;
}

export async function waitForRun(id, { timeoutMs = 30000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 30000);
  while (Date.now() < deadline) {
    const run = findRun(id);
    if (run && !['queued', 'running'].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, Math.max(50, Number(intervalMs) || 100)));
  }
  return findRun(id);
}

export function createRun(workflow, { trigger = 'manual', dryRun = null, agentRole = null, missionId = null, shortcutReplayHabitId = null, workflowSnapshot = null, shadowProposalId = null, probe = null, repair = null, aiReplan = null, liveFallback = null, liveConsent = false, carryFrom = null } = {}) {
  const d = db();
  if (!workflow || !workflow.steps?.length) {
    throw new Error('Workflow has no steps to run.');
  }
  // The saved plan is taken as it is written. Planning already probed the desk
  // and wrote the launch when it found the app closed, and the run start asks
  // again because the app can be gone by then: that probe is the only place a
  // live run adds the launch, so creating a run never rewrites the workflow
  // behind the operator's back.
  const run = {
    id: uid('run'),
    workflowId: workflow.id,
    workflowName: workflow.name,
    goal: String(workflow.description || workflow.name || '').trim().slice(0, 2000),
    // Frozen at run start: a replan or repair can rewrite workflow.description
    // mid-run, and the per-step and verdict checks must stay comparable to the
    // goal the run actually started with.
    goalSnapshot: String(workflowGoal(workflow) || workflow.description || workflow.name || '').trim().slice(0, 2000),
    status: 'queued',
    dryRun: dryRun == null ? Boolean(d.settings.dryRun) : Boolean(dryRun),
    trigger,
    agentRole: agentRole || (trigger === 'scheduler' ? 'scheduler' : 'operator'),
    missionId: missionId || null,
    shortcutReplayHabitId: shortcutReplayHabitId || null,
    shadow: Boolean(shadowProposalId),
    shadowProposalId: shadowProposalId || null,
    ...(workflowSnapshot ? { workflowSnapshot: JSON.parse(JSON.stringify(workflowSnapshot)) } : {}),
    policy: { ...workflow.failurePolicy },
    patternTags: [...(workflow.patternTags || [])],
    retryCount: 0,
    errorCategory: null,
    failureSignature: null,
    recovered: false,
    matchedPatternTags: [],
    lastErrorCode: null,
    lastErrorCategory: null,
    runComplexityScore: estimateComplexity(workflow),
    requiresAdvancedPlanning: needsAdvancedPlanning(workflow),
    visualChecks: db().settings.visualChecks !== false,
    // Why a live request became a simulated run, when it did. Kept on the run
    // so the engine can test the refusal instead of trusting it.
    ...(liveFallback ? { liveFallback: String(liveFallback) } : {}),
    // The operator saw the offer and asked for the real desktop. Without this,
    // a run that was shown as simulated is never switched to live input.
    ...(liveConsent ? { liveConsent: true } : {}),
    liveRepair: repair == null ? null : Boolean(repair),
    aiReplan: aiReplan == null ? db().settings.agentReplans !== false : Boolean(aiReplan),
    replanCount: 0,
    replannedAfterFailure: false,
    // How much attention this attempt gets: 1 on the first run, climbing with
    // each retry and with how much the step matters (capped at five).
    focusLevel: 1,
    agentReplans: [],
    supersededSteps: [],
    visualWarnings: [],
    createdAt: now(),
    startedAt: null,
    endedAt: null,
    durationMs: null,
    currentStepId: null,
    position: null,
    ledger: [],
    cancelRequested: false,
    triageDone: false,
    supervised: false,
    escalated: false,
    steps: workflow.steps.map((s) => ({
      id: s.id,
      type: s.type,
      name: s.name,
      params: { ...s.params },
      timeoutMs: s.timeoutMs,
      optional: Boolean(s.optional),
      condition: s.condition || null,
      status: 'pending',
      attempts: 0,
      repairs: [],
      startedAt: null,
      endedAt: null,
      ms: null,
      output: '',
      error: null,
      evidenceIds: [],
      appContext: null,
    })),
    evidence: [],
    variables: {},
    log: [],
    analysis: null,
    review: { status: 'unreviewed', comment: '', at: null },
  };
  // Spot and pin each step's intent on the run's own step copies, so similar
  // steps across runs carry the same tag without rewriting the saved workflow.
  // The builder's "Pin intents" button persists them into the workflow itself.
  try {
    for (const step of run.steps) {
      const spotted = spotIntent(step);
      if (!step.intent) {
        step.intent = spotted.intent;
        step.intentBasis = spotted.basis;
      }
    }
  } catch { /* pinning never blocks a run */ }
  // A retry keeps the steps that already passed: the same type and params means
  // the effect already happened, so running it again would duplicate it.
  if (carryFrom) {
    const carried = carryCompletedSteps(carryFrom.steps, run.steps, { runId: carryFrom.id, at: run.createdAt });
    run.steps = carried.steps;
    if (carried.carried.length) run.carriedSteps = carried.carried;
  }
  d.runs.unshift(run);
  d.runs = d.runs.slice(0, MAX_RUNS);
  persist();
  logActivity('run', `Queued "${workflow.name}" (${run.dryRun ? 'simulated' : 'live'})`, {
    runId: run.id,
    workflowId: workflow.id,
  });
  if (probe) runProbes.set(run.id, probe);
  queue.push(run.id);
  void pump();
  return run;
}

/**
 * The one clamp for settings.parallelRuns. The settings route stores what this
 * returns and the scheduler reads it back through the same function, so the
 * value the API saves is exactly the value the scheduler honours. A missing or
 * non-numeric value keeps the default; a number is held inside 1..MAX.
 */
export function clampParallelRuns(value) {
  const raw = typeof value === 'string' ? value.trim() : value;
  if (raw === null || raw === undefined || raw === '') return DEFAULT_PARALLEL_RUNS;
  const wanted = Math.round(Number(raw));
  if (!Number.isFinite(wanted)) return DEFAULT_PARALLEL_RUNS;
  return Math.max(1, Math.min(MAX_PARALLEL_RUNS, wanted));
}

/**
 * How many workflows may be in flight at once. `settings.parallelRuns` is the
 * operator's knob; 1 keeps the old one-run-at-a-time behaviour.
 */
export function parallelRunLimit() {
  return clampParallelRuns(db().settings.parallelRuns);
}

/**
 * Which queued runs may start now. A live run drives the one real mouse and
 * keyboard, so at most one live run may hold that desk; simulated runs never
 * touch it and take the remaining slots. Queue order is kept for both.
 */
export function startableRuns({ queued = [], runningIds = [], deskHeld = false, limit = 1, isLive = () => false } = {}) {
  const slots = Math.max(0, Math.floor(Number(limit) || 1) - runningIds.length);
  const picked = [];
  let desk = Boolean(deskHeld);
  for (const entry of queued) {
    if (picked.length >= slots) break;
    const live = Boolean(isLive(entry));
    if (live && desk) continue;
    picked.push(entry);
    if (live) desk = true;
  }
  return picked;
}

/** Why a live run is still queued, instead of leaving the wait unexplained. */
function noteDeskWait(id) {
  const run = findRun(id);
  if (!run || run.deskWait) return;
  const holder = [...running.entries()].find(([, entry]) => entry.live);
  const heldBy = holder ? findRun(holder[0]) : null;
  run.deskWait = { at: now(), heldBy: heldBy?.workflowName || 'another live run' };
  pushLog(
    run,
    'info',
    `Waiting to start: “${run.deskWait.heldBy}” is using the real desktop, and only one live run can drive the mouse and keyboard at a time.`,
    null
  );
}

function startRun({ id, live }) {
  running.set(id, { live });
  const started = findRun(id);
  if (started?.deskWait) {
    delete started.deskWait;
    persist();
  }
  const task = executeRun(id)
    .catch((err) => {
      console.error('[engine] run crashed:', err);
      const run = findRun(id);
      if (run) {
        run.status = 'failed';
        run.endedAt = now();
        clearPresenceHold(run);
        run.log.push({ at: now(), level: 'error', message: `Engine error: ${err.message}` });
        if (run.shadow) delete run.workflowSnapshot;
        persist();
        reportRunFailure(run, `engine crash: ${err.message}`, err.stack || err.message);
      }
    })
    .finally(() => {
      running.delete(id);
      runTasks.delete(id);
      pump();
    });
  runTasks.set(id, task);
}

/** Fill every free slot; a live run takes the desk, a simulated one does not. */
function pump() {
  const limit = parallelRunLimit();
  while (running.size < limit && queue.length) {
    const deskHeld = [...running.values()].some((entry) => entry.live);
    const [pick] = startableRuns({
      queued: queue.map((id) => ({ id, live: findRun(id)?.dryRun === false })),
      runningIds: [...running.keys()],
      deskHeld,
      limit,
      isLive: (entry) => entry.live,
    });
    if (!pick) {
      // Only a live run can be held back here: say so instead of sitting quiet.
      noteDeskWait(queue[0]);
      return;
    }
    queue.splice(queue.indexOf(pick.id), 1);
    startRun(pick);
  }
}

/** Start whatever queued run fits now, e.g. after the limit was raised. */
export function resumeQueue() {
  pump();
}

function pushLog(run, level, message, stepId = null) {
  run.log.push({ at: now(), level, message, stepId });
  if (run.log.length > 400) run.log = run.log.slice(-400);
  persist();
  publishRunProgress(run);
}

function ledgerStepBrief(step) {
  if (!step) return null;
  return {
    id: step.id,
    type: step.type,
    name: step.name,
    params: { ...(step.params || {}) },
    status: step.status,
  };
}

function recordLedger(run, step) {
  if (!run || !step) return null;
  // Step factoring: every settled step feeds the fingerprint ledger, so the
  // proven form of this exact step grows stronger (or weaker) across runs.
  try {
    noteStepOutcome(run, step);
  } catch { /* the ledger never breaks the run */ }
  if (!Array.isArray(run.ledger)) run.ledger = [];
  const index = run.steps.indexOf(step);
  const next = run.steps.slice(index + 1).find((entry) => entry.status === 'pending') || run.steps[index + 1] || null;
  const evidence = (run.evidence || [])
    .filter((entry) => (step.evidenceIds || []).includes(entry.id))
    .map((entry) => ({ path: entry.path, caption: entry.caption, kind: entry.kind, simulated: Boolean(entry.simulated) }));
  const entry = {
    id: `led_${run.id}_${step.id}`,
    at: now(),
    seq: index + 1,
    index,
    total: run.steps.length,
    stepId: step.id,
    type: step.type,
    name: step.name,
    params: { ...(step.params || {}) },
    status: step.status,
    decision: step.deliberation || null,
    attempts: Number(step.attempts || 0),
    startedAt: step.startedAt || null,
    endedAt: step.endedAt || null,
    ms: step.ms || null,
    timings: step.timings ? { ...step.timings } : null,
    output: String(step.output || '').slice(0, 900),
    error: step.error || null,
    visual: step.visual || null,
    audit: step.audit || null,
    evidence,
    next: next ? ledgerStepBrief(next) : null,
  };
  const existing = run.ledger.find((item) => item.stepId === step.id);
  if (existing) Object.assign(existing, entry);
  else run.ledger.push(entry);
  run.ledger.sort((a, b) => a.index - b.index);
  if (run.ledger.length > 400) run.ledger = run.ledger.slice(-400);
  run.position = {
    phase: step.status === 'running' ? 'executing' : 'between-steps',
    index,
    stepNumber: index + 1,
    total: run.steps.length,
    stepId: step.id,
    step: ledgerStepBrief(step),
    decision: step.deliberation || null,
    next: next ? ledgerStepBrief(next) : null,
    cursor: step.params?.x !== undefined ? { x: step.params.x, y: step.params.y } : null,
    at: now(),
  };
  persist();
  return entry;
}

async function captureFailureEvidence(run, step, workflow) {
  const attempt = Math.max(1, Number(step.attempts || 1));
  const attemptLabel = attempt > 1 ? ` (attempt ${attempt})` : '';
  const shotStep = {
    id: uid('ev'),
    type: 'screenshot',
    name: `Failure evidence — ${step.name}${attemptLabel}`,
    params: { caption: `Failure evidence — ${step.name}${attemptLabel}` },
    timeoutMs: 20000,
  };
  try {
    const res = await executeStep(shotStep, {
      live: !run.dryRun,
      runId: run.id,
      run,
      workflow,
      getTool: (id) => db().tools.find((t) => t.id === id),
    });
    for (const ev of res.evidence || []) {
      const evidence = {
        id: uid('evd'),
        kind: ev.kind,
        caption: ev.caption,
        path: ev.path,
        simulated: ev.simulated,
        width: ev.width || null,
        height: ev.height || null,
        stepId: step.id,
        createdAt: now(),
      };
      run.evidence.push(evidence);
      step.evidenceIds.push(evidence.id);
    }
    pushLog(run, 'info', `Failure evidence captured for "${step.name}"`, step.id);
  } catch (err) {
    pushLog(run, 'warn', `Could not capture failure evidence: ${err.message}`, step.id);
  }
}

export function screenReviewSettings() {
  return normalizeScreenReviewSettings(db().settings?.screenReview || {});
}

/**
 * Re-read the screen right after an action settled and judge the frame it
 * captured. This reuses the existing verifyScreen path — cropped to the run's
 * own window, deterministic window facts plus the vision model, one recorded
 * verdict — instead of filing an unread screenshot. A mismatch is retried once
 * (a slow app often catches up between the action and the frame); a mismatch
 * that survives the retry flags the step, and the run goes to review instead of
 * being reported as a clean pass.
 */
/** Fact-based proof that a click landed: the caret now sits in an editable control. */
async function caretAfterClick(step, probe = null) {
  if (!['click', 'doubleClick', 'rightClick', 'clickElement'].includes(String(step?.type || ''))) return '';
  try {
    const focused = probe?.readFocusedElement ? await probe.readFocusedElement() : await readFocusedElement();
    return clickLandedOnInput({ step: { ...step, type: 'click' }, focused });
  } catch {
    return '';
  }
}

async function reviewScreenAfterStep(run, step, workflow, probe = null, frame = null) {
  if (run.dryRun || run.shadow) return null;
  // A probe without its own screen reviewer is a desktop-free run: there is no
  // real screen to judge, and reading it would touch the machine running tests.
  if (probe && typeof probe.screenReview !== 'function') return null;
  const cfg = screenReviewSettings();
  // The decision was made when the frame was taken: a cap that has filled in
  // while the frame waited must not drop a frame that already exists.
  if (!frame && !shouldReviewStep(step, (run.screenReviews || []).length, cfg)) return null;
  const caption = screenReviewCaption(step);
  const check = screenReviewCheck(step, { variables: run.variables || {} });
  const target = judgeTargetFor(step, run);
  // A static frame cannot show a caret, so asking the vision model to confirm a
  // click on a text field only ever produced “no visible focus” mismatches on
  // clicks that had landed. The focused element proves it instead.
  const caret = frame ? '' : await caretAfterClick(step, probe);
  if (caret) {
    const entry = {
      stepId: step.id,
      stepName: step.name,
      type: step.type,
      at: now(),
      question: check.question,
      title: target.title || '',
      app: target.process || '',
      evidenceId: null,
      path: null,
      simulated: false,
      status: 'pass',
      verdict: 'pass',
      attempts: 0,
      retried: false,
      detail: `The click landed: ${caret}.`,
      mismatch: '',
      judgement: null,
    };
    run.screenReviews = [...(run.screenReviews || []), entry].slice(-200);
    step.screenReview = { at: entry.at, evidenceId: null, status: entry.status, attempts: 0, detail: entry.detail };
    pushLog(run, 'info', `Screen check after “${step.name}” passed: ${entry.detail}`, step.id);
    persist();
    return entry;
  }
  const limit = screenReviewAttempts(cfg);
  const checkStep = screenReviewCheckStep(step, { caption, check, target, cfg });
  // A frame captured with the step is judged exactly as it was: no focus, no
  // second screenshot, nothing that touches a desktop that has moved on.
  if (frame) checkStep.params = { ...checkStep.params, frame };
  let outcome = null;
  let evidenceId = null;
  let evidencePath = null;
  let judgement = null;
  for (let attempt = 1; attempt <= limit; attempt += 1) {
    // A retried step reads the screen once per read: name which read this
    // frame is, so two failed frames in the run timeline do not look like one
    // frame recorded twice.
    const attemptStep =
      limit > 1
        ? { ...checkStep, params: { ...checkStep.params, caption: screenReviewCaption(step, { read: attempt, reads: limit }) } }
        : checkStep;
    try {
      const res = probe?.screenReview
        ? await probe.screenReview(attemptStep, { run, workflow, runId: run.id, live: true, attempt })
        : await executeStep(attemptStep, {
            live: true,
            runId: run.id,
            run,
            workflow,
            getTool: (id) => db().tools.find((tool) => tool.id === id),
          });
      outcome = { ...reviewOutcome({ skipped: res?.skipped, output: res?.output }), attempts: attempt };
      judgement = res?.judgement || null;
      for (const ev of res?.evidence || []) {
        const stored = collectReviewEvidence(run, step, ev, caption);
        if (stored) {
          evidenceId = stored.id;
          evidencePath = stored.path;
        }
      }
      break;
    } catch (err) {
      outcome = { ...reviewOutcome({ error: err }), attempts: attempt };
      for (const ev of err?.evidence || []) {
        const stored = collectReviewEvidence(run, step, ev, caption);
        if (stored) {
          evidenceId = stored.id;
          evidencePath = stored.path;
        }
      }
      // Only a real contradiction is worth a second frame; an unreadable failure
      // is retried by nothing the operator can wait for.
      if (attempt < limit && !run.cancelRequested && outcome.status === 'mismatch') {
        pushLog(
          run,
          'warn',
          `Screen check after “${step.name}” did not match${outcome.mismatch ? ` — ${outcome.mismatch}` : ''}; re-reading in ${cfg.retryDelayMs} ms (${attempt + 1}/${limit}).`,
          step.id
        );
        if (cfg.retryDelayMs > 0) await sleep(cfg.retryDelayMs);
      } else {
        // Stop here: the loop must not read again just because it can.
        break;
      }
    }
  }
  if (!outcome) return null;
  const entry = {
    stepId: step.id,
    stepName: step.name,
    type: step.type,
    at: now(),
    question: check.question,
    title: target.title || '',
    app: target.process || '',
    evidenceId,
    path: evidencePath,
    simulated: false,
    status: outcome.status,
    verdict: outcome.verdict,
    attempts: outcome.attempts,
    retried: outcome.attempts > 1,
    detail: outcome.detail,
    mismatch: outcome.mismatch,
    judgement,
  };
  run.screenReviews = [...(run.screenReviews || []), entry].slice(-200);
  step.screenReview = {
    at: entry.at,
    evidenceId,
    status: entry.status,
    attempts: entry.attempts,
    detail: entry.detail,
    ...(entry.mismatch ? { mismatch: entry.mismatch } : {}),
  };
  if (entry.status === 'mismatch') {
    // Every step said it passed, but the frame says otherwise after a re-read:
    // the run is not a clean pass, so it is kept for review.
    run.screenReviewFailed = true;
    run.screenMismatches = [
      ...(run.screenMismatches || []),
      {
        stepId: step.id,
        stepName: step.name,
        at: entry.at,
        detail: entry.detail,
        mismatch: entry.mismatch,
        attempts: entry.attempts,
      },
    ].slice(-20);
    step.audit = {
      level: 'warning',
      message: `Screen check after “${step.name}” did not match: ${entry.mismatch || entry.detail}`,
      at: entry.at,
    };
    pushLog(
      run,
      'error',
      `Screen check after “${step.name}” did not match after ${entry.attempts} read(s): ${entry.mismatch || entry.detail}`,
      step.id
    );
  } else if (entry.status === 'skipped') {
    // The reader, not the frame, is what failed. Saying so once lets the rest
    // of the run stop paying the same timeout for the same silence.
    markReaderBlind(run.id, entry.detail);
    pushLog(run, 'warn', `Screen check after “${step.name}” could not read the screen: ${entry.detail}`, step.id);
  } else {
    pushLog(
      run,
      'info',
      `Screen check passed after “${step.name}”${entry.retried ? ` (matched on read ${entry.attempts})` : ''}: ${entry.detail}`,
      step.id
    );
  }
  persist();
  return entry;
}

/** The verifyScreen step a review's frozen frame is judged with. */
function screenReviewCheckStep(step, { caption, check, target, cfg }) {
  return {
    id: uid('chk'),
    type: 'verifyScreen',
    name: caption,
    params: {
      question: check.question,
      caption,
      // An unreadable frame (vision offline, no window scope) is recorded as
      // unverified: only the judges saying "this is not it" is a mismatch.
      onError: 'warn',
      minConfidence: cfg.minConfidence,
      ...(check.expectedText ? { text: check.expectedText } : {}),
      ...(check.absentText ? { absent: check.absentText } : {}),
      // The handle is the subject. A title is only a snapshot: a step that types
      // into an untitled document renames the window it is then judged in, and
      // handing that stale title to the check failed a frame that was right.
      ...(target.hwnd ? { handle: target.hwnd } : target.title ? { title: target.title } : {}),
      ...(target.process ? { app: target.process } : {}),
    },
    timeoutMs: 90000,
  };
}

/** A click proven by the caret needs no frame: record that proof now. */
function recordCaretReview(run, step, { check, target, caret }) {
  const entry = {
    stepId: step.id,
    stepName: step.name,
    type: step.type,
    at: now(),
    question: check.question,
    title: target.title || '',
    app: target.process || '',
    evidenceId: null,
    path: null,
    simulated: false,
    status: 'pass',
    verdict: 'pass',
    attempts: 0,
    retried: false,
    detail: `The click landed: ${caret}.`,
    mismatch: '',
    judgement: null,
  };
  run.screenReviews = [...(run.screenReviews || []), entry].slice(-200);
  step.screenReview = { at: entry.at, evidenceId: null, status: 'pass', attempts: 0, detail: entry.detail };
  pushLog(run, 'info', `Screen check after “${step.name}” passed: ${entry.detail}`, step.id);
  persist();
  return entry;
}

/**
 * A review that could not be read is an evidence gap: not a pass, not a
 * contradiction. It is kept apart from the per-run review cap, because a reader
 * that is down must not spend the budget of the frames it never read.
 */
function recordBlindReview(run, step, reason) {
  const detail = String(reason || 'the screen reader did not answer').slice(0, 300);
  run.screenReviewSkips = [
    ...(run.screenReviewSkips || []),
    { stepId: step.id, stepName: step.name, at: now(), detail },
  ].slice(-20);
  step.screenReview = { at: now(), evidenceId: null, status: 'skipped', attempts: 0, detail: `Not read: ${detail}` };
  if (!run.screenReviewBlind) {
    run.screenReviewBlind = detail;
    pushLog(
      run,
      'warn',
      `The automatic screen review could not read a frame: ${detail}. The run keeps that gap; nothing is reported as checked.`,
      step.id
    );
  }
  persist();
  return null;
}

/**
 * Take the review's frame with the step, judge it after the step.
 *
 * Order matters and is the whole point: the caret (a click's own proof) and the
 * screenshot are read now, while the desktop is still in the state the step
 * made. The model call, which is the slow part on a real endpoint, is queued. A
 * run therefore stops paying a minute of nothing between every two actions, and
 * the verdict still lands before the run decides what it did — `drainFrameQueue`
 * is awaited once, at the end.
 */
async function startScreenReview(run, step, workflow, probe = null) {
  if (run.dryRun || run.shadow) return null;
  // A probe carries its own reviewer: there is no desktop to capture and
  // nothing worth deferring.
  if (probe) return { frame: null, entry: await reviewScreenAfterStep(run, step, workflow, probe) };
  const cfg = screenReviewSettings();
  if (!shouldReviewStep(step, (run.screenReviews || []).length, cfg)) return null;
  if (readerIsBlind(run.id)) {
    recordBlindReview(run, step, run.screenReviewBlind || 'the screen reader did not answer an earlier frame');
    return { frame: null, entry: null };
  }
  const caption = screenReviewCaption(step);
  const check = screenReviewCheck(step, { variables: run.variables || {} });
  const target = judgeTargetFor(step, run);
  const caret = await caretAfterClick(step, probe);
  if (caret) return { frame: null, entry: recordCaretReview(run, step, { check, target, caret }) };
  const checkStep = screenReviewCheckStep(step, { caption, check, target, cfg });
  const frame = await captureScreenFrame({ step: checkStep, run, runId: run.id }).catch((err) => ({
    ok: false,
    skipped: String(err?.message || err),
  }));
  if (!frame.ok) {
    recordBlindReview(run, step, frame.skipped);
    return { frame: null, entry: null };
  }
  enqueueFrameJob(run.id, {
    kind: 'screen-review',
    run: () => reviewScreenAfterStep(run, step, workflow, null, frame),
    onBlind: (reason) => recordBlindReview(run, step, reason),
  });
  persist();
  return { frame, entry: null };
}

/** Keep one copy of a review screenshot on the run, as evidence. */
function collectReviewEvidence(run, step, evidence, caption) {
  if (!evidence?.path) return null;
  const label = evidence.caption || caption;
  if ((run.evidence || []).some((item) => item.path === evidence.path && item.caption === label)) return null;
  const entry = {
    id: uid('evd'),
    kind: evidence.kind || 'screenshot',
    caption: label,
    path: evidence.path,
    simulated: Boolean(evidence.simulated),
    width: evidence.width || null,
    height: evidence.height || null,
    stepId: step.id,
    createdAt: now(),
  };
  run.evidence.push(entry);
  step.evidenceIds.push(entry.id);
  return entry;
}

function buildPostCheck(step) {
  const raw = step.params?.verifyAfter ?? step.params?.verify ?? null;
  if (!raw) return null;
  if (typeof raw === 'string') {
    const app = step.params?.app || step.params?.foreground || step.params?.window || '';
    return {
      id: uid('chk'),
      type: 'verifyScreen',
      name: `Verify after ${step.name}`,
      params: { question: raw, app, title: app, onError: 'fail', minConfidence: 0.6 },
      timeoutMs: 120000,
    };
  }
  if (typeof raw === 'object' && raw.type) {
    return {
      id: uid('chk'),
      type: raw.type,
      name: raw.name || `Verify after ${step.name}`,
      params: raw.params || raw,
      timeoutMs: Number(raw.timeoutMs) || 30000,
    };
  }
  if (typeof raw === 'object' && raw.kind) {
    return {
      id: uid('chk'),
      type: 'expect',
      name: `Verify after ${step.name}`,
      params: raw,
      timeoutMs: Number(raw.timeoutMs) || 15000,
    };
  }
  return null;
}

async function runPostChecks(step, ctx, probe = null) {
  const checks = [];
  const explicit = buildPostCheck(step);
  if (explicit) checks.push(explicit);
  const guard = String(step.params?.foreground === true ? '' : step.params?.foreground || '').trim();
  // With an inherited handle the window may rename itself (an untitled
  // document takes its first line as its title), so the post-check names the
  // handle instead of the title.
  const handle = Math.max(0, Number(step.params?.foregroundHandle) || 0);
  if (guard && !handle && ['type', 'key', 'clipboard'].includes(step.type)) {
    checks.push({
      id: uid('chk'),
      type: 'expect',
      name: `Confirm ${guard} stayed in front`,
      params: { kind: 'foreground', value: guard },
      timeoutMs: 5000,
    });
  }
  const results = [];
  for (const check of checks) {
    results.push(probe?.executeStep ? await probe.executeStep(check, ctx) : await executeStep(check, ctx));
  }
  return results;
}

export function stepConditionMet(step, run) {
  const condition = String(step.condition || '').trim();
  if (!condition) return true;
  if (condition !== 'newChat') return true;
  const mission = run.missionId ? db().missions.find((entry) => entry.id === run.missionId) : null;
  if (mission?.conditions?.newChat === true) return true;
  if (mission?.conditions?.newChat === false) return false;
  const goal = String(mission?.goal || '');
  const asksNew =
    /\b(?:new|another|different|fresh)\s+(?:chat|session|conversation|topic)\b|\bdifferent topic\b|\bswitch topic\b/i.test(goal);
  if (asksNew) return true;
  // Auto mode must not reuse a chat that may be busy or about another topic.
  // Reuse only when the operator explicitly asks to keep/continue it.
  const asksReuse =
    /\b(?:keep|reuse|re-use|continue|resume|stay|same|current|existing)\b[\s\S]{0,60}\b(?:chat|session|conversation|topic)\b/i.test(goal) ||
    /\b(?:chat|session|conversation|topic)\b[\s\S]{0,60}\b(?:keep|reuse|re-use|continue|resume|same|current|existing)\b/i.test(goal);
  if (asksReuse) return false;
  return true;
}

/**
 * Read the desktop once and decide whether this step is already satisfied or
 * should be retargeted at the dialog that is actually open. Only runs without a
 * probe (a live run) or with a probe that supplies the same read, so tests keep
 * their own desktop-free adapters.
 */
async function applyStepContext(step, run, workflow, probe = null) {
  if (probe && typeof probe.readScreenContext !== 'function') return null;
  const screen = probe?.readScreenContext ? await probe.readScreenContext() : await readScreenContext();
  if (!screen?.foreground?.title && !(screen?.windows || []).length) return null;
  await restoreClosedDialogTarget(run, step, probe, screen.foreground);
  // Where the run is, in words, once per step: the window in front, its handle,
  // and whether it is the window this step means to be in.
  step.position = positionOf({ screen, step, run });
  pushLog(run, 'info', positionLine(step.position), step.id);
  const goal = workflowGoal(workflow, run) || run.workflowName || '';
  const history = (run.steps || []).filter((entry) => entry.status && entry.id !== step.id).slice(-3);
  const assessment = assessStep({ step, screen, goal, history });
  step.context = {
    at: now(),
    ...assessment,
    ...(assessment.adjustments?.foreground && String(step.params?.foreground || '').trim()
      ? { originalForeground: String(step.params.foreground).trim() }
      : {}),
  };
  // A dialog this run raised is where its next input belongs, so it becomes the
  // remembered window before this step's guard is derived from it; otherwise the
  // run keeps up with a window that renamed itself (a document now starred).
  adoptDialogTarget(run, screen, step);
  refreshWindowTitle(run, screen, step);
  if (assessment.adjustments && Object.keys(assessment.adjustments).length) {
    step.params = { ...(step.params || {}), ...assessment.adjustments };
    pushLog(
      run,
      'info',
      `Adjusted “${step.name}” to the open state: ${Object.entries(assessment.adjustments)
        .map(([key, value]) => `${key}=${value}`)
        .join(', ')}.`,
      step.id
    );
  }
  if (assessment.focus) {
    try {
      const focusStep = {
        id: uid('ctx'),
        type: 'focusWindow',
        name: `Bring “${assessment.focus}” forward`,
        params: { title: assessment.focus },
        timeoutMs: 10000,
      };
      const ctx = { live: true, runId: run.id, run, workflow, getTool: () => undefined };
      if (probe?.executeStep) await probe.executeStep(focusStep, ctx);
      else await executeStep(focusStep, ctx);
      pushLog(run, 'info', `Brought the open dialog “${assessment.focus}” forward before “${step.name}”.`, step.id);
    } catch (err) {
      pushLog(run, 'warn', `Could not bring “${assessment.focus}” forward: ${err.message}`, step.id);
    }
  }
  if (assessment.note) pushLog(run, 'info', `State check for “${step.name}”: ${assessment.note}`, step.id);
  if (assessment.inProgress) run.contextSkips = (run.contextSkips || 0) + (assessment.alreadySatisfied ? 1 : 0);
  return assessment;
}

/**
 * Wait for the user to finish what they are doing before a step takes focus.
 * The desktop must be quiet for `presenceHoldMs` (learned per workstation); a
 * run that has waited past `presenceMaxDeferMs` continues anyway and says so.
 */
/** Remember the window this run opened or focused, so typing has a guard. */
const WINDOW_OUTPUT = /(?:front|already focused|focused existing|focused window|focused)\s+(\S[^:]*?)\s*::\s*(.+)/;
/**
 * A launch or focus reports the exact window it raised, including its handle.
 * The handle is what makes a later check read that window and not a lookalike.
 */
export function parseWindowOutput(output) {
  const match = WINDOW_OUTPUT.exec(String(output || ''));
  if (!match) return null;
  const hwnd = Number((/\[hwnd=(\d+)\]/.exec(match[2]) || [])[1]) || 0;
  const title = match[2]
    .replace(/\s*\[(?:hwnd=\d+|[^\]]*)\]/g, '')
    .trim();
  return { process: match[1].trim(), title, hwnd };
}
export function rememberWindow(run, step) {
  if (!['launchApp', 'focusWindow'].includes(step.type)) return;
  // A focus step that found the window already in front did not act, but it did
  // name the window this run means to type into: without it the next typing step
  // looks unguarded and is skipped for no reason.
  if (step.status === 'skipped' && /already focused/i.test(String(step.output || ''))) {
    const title = String(step.params?.title || '').trim();
    if (!title) return;
    run.lastWindow = { title, process: String(step.params?.process || '').trim(), hwnd: 0, at: now(), by: step.id };
    return;
  }
  if (step.status !== 'passed') return;
  const parsed = parseWindowOutput(step.output);
  if (!parsed) return;
  const carried = !parsed.hwnd && parsed.title && parsed.title === run.lastWindow?.title ? Number(run.lastWindow?.hwnd) || 0 : 0;
  run.lastWindow = { ...parsed, hwnd: parsed.hwnd || carried, at: now(), by: step.id };
}

/**
 * Adopt the dialog the run itself raised as its target window.
 *
 * A Save/Open/confirm dialog is modal to the app the run is typing into, but it
 * is a window of its own and it takes the focus from the document window. Left
 * alone, the run keeps aiming at the document behind it — which is how a file
 * name ends up in the document body, followed by a repair that cancels the very
 * dialog the run opened. The dialog becomes the remembered window, so the next
 * key and typing steps inherit it instead of fighting it.
 *
 * Only a dialog of the app this run is working in is adopted: a dialog another
 * app puts in front (a browser's own Save As) is not this run's window, and
 * typing into it is exactly what the guard is there to prevent.
 */
export function adoptDialogTarget(run, screen, step = null) {
  const foreground = screen?.foreground || {};
  const fg = classifyWindow(foreground);
  if (!fg.dialog || !fg.title) return null;
  const handle = Number(foreground.handle) || 0;
  const last = run?.lastWindow;
  if (!last?.title) return null;
  if (String(last.title) === fg.title && Number(last.hwnd) === handle) return last;
  const leaf = (name) => String(name || '').toLowerCase().replace(/\.exe$/i, '').trim();
  const sameProcess = Boolean(leaf(fg.process)) && leaf(fg.process) === leaf(last.process);
  const sameWindow = handle > 0 && Number(last.hwnd) === handle;
  const sameAppWindow = Boolean(last.title) && String(screen?.app?.title || '').trim() === String(last.title).trim();
  if (!sameProcess && !sameWindow && !sameAppWindow) return null;
  run.lastWindow = {
    title: fg.title,
    process: fg.process,
    hwnd: handle,
    at: now(),
    by: step?.id || null,
    dialog: fg.kind || 'dialog',
    adoptedFrom: last.title,
    adoptedFromProcess: last.process || '',
    adoptedFromHandle: Number(last.hwnd) || 0,
  };
  pushLog(
    run,
    'info',
    `Adopted the open “${fg.title}” dialog as the window this run is working in instead of “${last.title}”; the next input goes there.`,
    step?.id || null
  );
  return run.lastWindow;
}

/** Return to the app window this run was in when an adopted modal closes. */
async function restoreClosedDialogTarget(run, step, probe = null, observedForeground = null) {
  const dialog = run?.lastWindow;
  const originalForeground = String(step?.context?.originalForeground || '').trim();
  const parentTitle = String(dialog?.adoptedFrom || originalForeground || '').trim();
  if ((!dialog?.dialog && !originalForeground) || !parentTitle) return false;
  const foreground = observedForeground || await readGuardForeground(probe, parentTitle).catch(() => null);
  if (!foreground?.title) return false;
  if (classifyWindow(foreground).dialog) return false;

  const parentHandle = Number(dialog?.adoptedFromHandle) || 0;
  const actualHandle = Number(foreground.hwnd ?? foreground.handle) || 0;
  const sameParent =
    (parentHandle > 0 && actualHandle === parentHandle) ||
    normalizedWindowName(foreground.title) === normalizedWindowName(parentTitle) ||
    (originalForeground && foregroundMatchesGuard(foreground, { title: originalForeground }));
  if (!sameParent) return false;

  const restored = {
    title: String(foreground.title || parentTitle),
    process: String(foreground.process || dialog?.adoptedFromProcess || ''),
    hwnd: actualHandle || parentHandle,
    at: now(),
    by: step?.id || dialog?.by || null,
    restoredFromDialog: dialog?.title || null,
  };
  if (dialog?.dialog) run.lastWindow = restored;
  if (dialog?.title && normalizedWindowName(step?.params?.foreground) === normalizedWindowName(dialog.title)) {
    step.params.foreground = restored.title;
    if (restored.hwnd) step.params.foregroundHandle = restored.hwnd;
    else delete step.params.foregroundHandle;
  } else if (originalForeground && !foregroundMatchesGuard(foreground, { title: step?.params?.foreground || '' })) {
    step.params.foreground = restored.title;
    if (restored.hwnd) step.params.foregroundHandle = restored.hwnd;
    else delete step.params.foregroundHandle;
  }
  pushLog(run, 'info', `The “${dialog?.title || parentTitle}” dialog closed; continuing in “${restored.title}”.`, step?.id || null);
  return true;
}

/**
 * Keep the remembered window's title current.
 *
 * An app retitles its window as soon as the document changes — Notepad turns
 * “Untitled” into “*hello world” the moment text is typed. A guard recorded at
 * launch then names a window that no longer exists, and the next step's focus
 * reinstatement raises a look-alike (another tab or document) instead. The
 * handle is still that window, so its title follows instead of being guessed.
 */
export function refreshWindowTitle(run, screen, step = null) {
  const last = run?.lastWindow;
  const foreground = screen?.foreground;
  if (!last?.hwnd || !foreground?.handle) return false;
  if (Number(foreground.handle) !== Number(last.hwnd)) return false;
  const title = String(foreground.title || '').trim();
  if (!title || title === last.title) return false;
  last.title = title;
  last.retitledAt = now();
  if (step) {
    pushLog(run, 'info', `“${step.name}” left its window titled “${title}”; the run follows it.`, step.id);
  }
  return true;
}

/**
 * Typing needs a destination. A step without a foreground guard inherits the
 * window this run last opened or focused — “type anywhere that looks like a
 * text area” is exactly how text ended up in the wrong place.
 */
export function deriveTypingGuard(step, run) {
  const typing = ['type', 'key', 'clipboard'].includes(step.type);
  const clicking = step.type === 'clickElement' && !String(step.params?.window || '').trim();
  if (!typing && !clicking) return;
  // `foreground: true` is “the window this run opened”, not a real title.
  if (typing && step.params?.foreground !== true && String(step.params?.foreground || '').trim()) return;
  const window = run.lastWindow;
  if (!window?.title) return;
  step.params = {
    ...(step.params || {}),
    ...(typing
      ? { foreground: window.title, ...(window.hwnd ? { foregroundHandle: window.hwnd } : {}) }
      : { window: window.title }),
  };
  pushLog(
    run,
    'info',
    `No window named for “${step.name}”; it inherits “${window.title}”${
      window.hwnd ? ` (hwnd ${window.hwnd})` : ''
    }, the window this run opened.`,
    step.id
  );
}

/**
 * A focus step that names an app loosely (“Notepad”) can land on any window of
 * that app: an older document, another run's, the operator's own file. When
 * this run already opened or focused an exact window for that app, aim the
 * focus at that title instead, so the run uses the window it opened.
 */
export function deriveFocusTarget(step, run) {
  if (step.type !== 'focusWindow') return;
  const window = run?.lastWindow;
  if (!window?.title) return;
  const asked = String(step.params?.title || step.params?.windowName || step.params?.windowTitle || '').trim();
  if (!asked || window.title === asked) return;
  const process = String(step.params?.process || '').trim();
  const sameApp = process
    ? String(window.process || '').toLowerCase().includes(process.toLowerCase())
    : window.title.toLowerCase().includes(asked.toLowerCase());
  if (!sameApp) return;
  step.params = { ...(step.params || {}), title: window.title, ...(window.hwnd ? { handle: window.hwnd } : {}) };
  pushLog(
    run,
    'info',
    `“${step.name}” asks for “${asked}”, which several windows match; focusing “${window.title}”, the window this run opened.`,
    step.id
  );
}

/**
 * Remember where a control was clicked, per workflow step.
 *
 * Aiming needs a point before the step runs, and a toolkit without a UI
 * Automation tree (Tk, some games) cannot be asked where its controls are. The
 * place this control was clicked last time answers the question without
 * guessing, and it is only ever used to hover.
 */
/**
 * The frame a passing step left behind, kept as the reference for the next run.
 * Only the small signature hash is stored, so "is this the same screen as when
 * it worked" costs a hash comparison instead of an image upload.
 */
export function rememberStepReference(workflow, step) {
  if (!workflow || step?.status !== 'passed') return;
  const hash = step.visual?.afterHash;
  if (!hash) return;
  const saved = (db().workflows || []).find((entry) => entry.id === workflow.id);
  const target = saved?.steps?.find((entry) => entry.id === step.id);
  if (!target || target.reference?.hash === hash) return;
  target.reference = { hash, at: now() };
  persist();
}

export function clickPointOf(step) {
  const type = String(step?.type || '');
  if (!['click', 'clickElement', 'doubleClick', 'rightClick', 'playMedia'].includes(type)) return null;
  const params = step?.params || {};
  const direct = step?.clickPoint;
  if (Number.isFinite(Number(direct?.x)) && Number.isFinite(Number(direct?.y))) {
    return {
      x: Math.round(Number(direct.x)),
      y: Math.round(Number(direct.y)),
      name: String(direct.name || params.name || step.name || '').slice(0, 80),
      method: String(direct.method || 'click').slice(0, 80),
    };
  }
  // A window-relative step stores an offset, not a place on the screen: the
  // screen point is only known while it runs, where the executor reports it.
  if (isWindowRelative(params)) return null;
  if (['click', 'doubleClick', 'rightClick'].includes(type) && Number.isFinite(Number(params.x)) && Number.isFinite(Number(params.y))) {
    return {
      x: Math.round(Number(params.x)),
      y: Math.round(Number(params.y)),
      name: String(params.name || step.name || '').slice(0, 80),
      method: 'coordinates',
    };
  }
  const match = /at\s+(-?\d{1,5})\s*,\s*(-?\d{1,5})/.exec(String(step?.output || ''));
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y, name: String(params.name || step.name || '').slice(0, 80), method: 'reported output' };
}

export function rememberClickPoint(workflow, step, { windowRect = null } = {}) {
  const point = clickPointOf(step);
  if (!workflow || !point) return;
  const entry = { ...point, at: now() };
  // A point is only true for the window position it was recorded in. The rect
  // travels with it so a later aim can tell whether the coordinates still mean
  // anything: the Profile window came back at 52,52 after a restart, and every
  // point learned at 156,156 then hovered empty desktop.
  if (windowRect && Number.isFinite(Number(windowRect.left))) {
    entry.window = {
      left: Math.round(Number(windowRect.left)),
      top: Math.round(Number(windowRect.top)),
      width: Math.round(Number(windowRect.width)),
      height: Math.round(Number(windowRect.height)),
    };
    // The point's place inside the window, recorded while the click that
    // taught it still knows the rect. A window that is later dragged can put
    // the same offset back without reconstructing it from the old screen
    // coordinates; a resize still uses the rect arithmetic in the aimer.
    const offset = toWindowOffset(point, windowRect);
    if (offset) entry.offset = offset;
  }
  // A run can work from a snapshot of the workflow, and a snapshot is not what
  // the store holds: where a control lives is a fact about the workflow, so the
  // saved workflow is taught too, and the run's copy is updated for its own
  // later steps.
  const saved = (db().workflows || []).find((item) => item.id === workflow.id);
  for (const target of saved && saved !== workflow ? [saved, workflow] : [workflow]) {
    target.clickPoints = { ...(target.clickPoints || {}), [step.id]: entry };
  }
  persist();
}

/** Report a failed or crashed run to the action log and the working agents. */
function reportRunFailure(run, summary, error = '') {
  try {
    const item = recordAction({
      kind: 'run',
      action: `run-failed:${run.workflowName || run.workflowId || 'unknown'}`,
      error: String(error || summary || 'the run failed').slice(0, 2000),
      detail: { runId: run.id, status: run.status, failing: (run.steps || []).filter((s) => s.status === 'failed').map((s) => s.name).slice(0, 5) },
      forceReport: true,
    });
    sendContinuation({
      from: 'engine',
      reason: `${run.workflowName || 'run'} ended ${run.status}`,
      detail: `${summary} (run ${run.id}); fix, then re-run`,
      tags: ['run-failed'],
    });
    return item;
  } catch (err) {
    console.warn(`[engine] failure report failed: ${err.message}`);
    return null;
  }
}

/**
 * The operator is active and a step goes ahead anyway. Re-run the read-only
 * checks the run still owes first, so a step they finished or moved on from is
 * noticed now rather than after the next action.
 */
async function recheckBeforeContinue(run, step) {
  const pending = (run.pendingVerification || []).length;
  if (!pending) return { at: now(), pending: 0, remaining: 0 };
  try {
    const result = await verifyRunSilently(run.id);
    const remaining = Number(result?.remaining) || 0;
    pushLog(
      run,
      remaining ? 'warn' : 'info',
      `Presence: re-checked ${pending} pending verification(s) while the operator was active — ${remaining} still open${
        remaining ? '; the run continues and the open check stays queued' : ''
      }.`,
      step.id
    );
    return { at: now(), pending, remaining };
  } catch (err) {
    return { at: now(), pending, remaining: pending, error: err.message };
  }
}

/**
 * The operator moved the mouse or typed while a step is running. Input asks the
 * run to look at the screen again now: the thinking loop ticks if it is still
 * running, and the window in front is read either way. Nothing is clicked, no
 * key is sent and no guard is relaxed — this is a re-read, not a turn.
 */
async function operatorReview(run, step, probe, thinkLoop = null) {
  try {
    if (thinkLoop?.tickNow) await thinkLoop.tickNow();
    const screen = probe?.readScreenContext ? await probe.readScreenContext() : await readScreenContext();
    const front = String(screen?.foreground?.title || '');
    const wanted = String(
      step.params?.foreground === true ? run.lastWindow?.title : step.params?.foreground || step.params?.title || run.lastWindow?.title || ''
    ).trim();
    const matches = wanted ? front.toLowerCase().includes(wanted.toLowerCase()) : true;
    step.operatorReview = { at: now(), foreground: front, expected: wanted, matches };
    pushLog(
      run,
      matches ? 'info' : 'warn',
      matches
        ? `Operator input: the screen still shows “${front || 'the run window'}”.`
        : `Operator input: “${front || 'another window'}” is now in front instead of “${wanted}”. The step keeps its guard; nothing was clicked.`,
      step.id
    );
    persist();
    return step.operatorReview;
  } catch (err) {
    pushLog(run, 'warn', `Operator input could not be read: ${err.message}`, step.id);
    return null;
  }
}

async function awaitUserSettle(step, run, probe = null) {
  // A probe without presence belongs to a desktop-free test run.
  if (probe && typeof probe.readPresence !== 'function') return;
  if (run.dryRun || run.shadow) return;
  if (db().settings.presenceEnabled === false) return;
  if (!isFocusStealing(step)) return;
  const habits = db().presence || {};
  const holdMs = Math.max(1000, Number(db().settings.presenceHoldMs) || Number(habits.holdMs) || 10000);
  const maxDeferMs = Math.max(holdMs, Number(db().settings.presenceMaxDeferMs) || 60000);
  const target = String(
    step.params?.title || step.params?.target || step.params?.windowName || step.params?.process || step.params?.url || ''
  ).trim();
  let deferredMs = 0;
  for (;;) {
    if (run.presenceBypass) {
      // "Run now anyway" was pressed: the desktop activity no longer holds the step.
      return;
    }
    let presence;
    try {
      presence = probe?.readPresence ? await probe.readPresence() : await readPresence();
    } catch (err) {
      pushLog(run, 'warn', `Presence check failed: ${err.message}`, step.id);
      return;
    }
    if (presence?.error) return;
    // The run's own typing and clicking reset the same idle timer the operator
    // does. Input that is no later than the run's last action is the run's own:
    // the desktop is quiet as far as this hold is concerned.
    const ownOnly = isOwnInput({ idleMs: presence.idleMs, lastActionEndAt: run.lastActionEndAt });
    const classified = classifyPresence({
      idleMs: ownOnly ? Math.max(holdMs, Number(presence.idleMs) || 0) : presence.idleMs,
      foreground: presence.foreground,
      target,
      holdMs,
    });
    // The window this run opened, in front, means the operator is steering the
    // same task rather than working somewhere else.
    const ownTitle = String(run.lastWindow?.title || '').trim().toLowerCase();
    const steering = Boolean(
      ownTitle && String(classified.foreground?.title || '').trim().toLowerCase() === ownTitle
    );
    const decision = holdDecision({
      step,
      presence: classified,
      target,
      holdMs,
      maxDeferMs,
      deferredMs,
      // A playback check with a named player must run with that player in
      // front, so it cannot fall back to a silent read-only check.
      silentAvailable: step.type === 'verifyPlayback' ? false : silentChecksFor(step).length > 0,
      quick: isQuickStep(step),
      steering,
    });
    // A held step says so on the run itself: the console can then explain why a
    // step is still "running" without opening the log.
    run.presence = {
      at: now(),
      idleMs: classified.idleMs,
      state: classified.state,
      watching: classified.watching,
      holdMs,
      holding: decision.action === 'wait',
      deferredMs,
      waitMs: Number(decision.waitMs) || 0,
      reason: decision.reason,
      note: classified.note,
    };
    if (decision.action !== 'wait') {
      run.presence = { ...run.presence, holding: false };
      if (deferredMs > 0) {
        run.deferrals = [...(run.deferrals || []), { stepId: step.id, waitedMs: deferredMs, at: now() }];
        db().presence = learnHold(habits, [{ waitedMs: deferredMs }]);
        persist();
        pushLog(run, 'info', `Presence: waited ${Math.round(deferredMs / 1000)}s for the desktop to settle before “${step.name}”.`, step.id);
      }
      if (classified.state !== 'idle' && !classified.watching) {
        pushLog(run, 'info', `Presence: ${decision.reason}.`, step.id);
      }
      if (decision.fastPath) {
        run.presence = {
          ...run.presence,
          fastPath: true,
          rechecked: await recheckBeforeContinue(run, step),
        };
        persist();
      }
      return;
    }
    const chunk = Math.min(decision.waitMs, Math.max(250, holdMs - classified.idleMs));
    pushLog(run, 'info', `Presence: ${decision.reason}; holding “${step.name}”.`, step.id);
    const until = Date.now() + chunk;
    while (Date.now() < until) {
      await waitWhileRunPaused(run);
      if (run.cancelRequested || run.presenceBypass) return;
      await sleep(Math.min(250, Math.max(0, until - Date.now())));
    }
    deferredMs += chunk;
    persist();
  }
}

/** Skip a launch/focus that would only re-activate the window already in front. */
async function alreadyInFront(step, probe = null) {
  if (!['launchApp', 'focusWindow'].includes(step.type)) return '';
  // A launch with arguments (e.g. notepad.exe <file>) must actually run.
  if (step.type === 'launchApp' && (step.params?.args || []).length) return '';
  // A launch is the flow asking for a window or tab, not for a window that
  // already exists.
  // Reuse is opt-in: without it a launch opens a new instance instead of
  // adopting whatever window of that app happens to be open. Adopting silently
  // once typed a workflow's text into the operator's own Notepad document.
  if (step.type === 'launchApp' && step.params?.reuseExisting !== true && step.params?.reuse !== true) return '';
  const title = String(step.params?.title || '').trim();
  const target = String(step.params?.target || '').trim();
  const processName = String(step.params?.process || '').trim() || (/\.exe$/i.test(target) ? target.replace(/\.exe$/i, '') : '');
  const windowTitle = title || (/\s/.test(target) && !/[\\/]/.test(target) && !/\.\w+$/.test(target) ? target : '');
  // A process match alone is never enough to skip: two windows of the same app
  // are different documents. The foreground must carry the exact window title
  // the step asked for; a focus step with no exact title is simply run again
  // (focusing an already-focused window is harmless, typing into the wrong one
  // is not).
  if (!windowTitle) return '';
  const state = probe?.inspectWindowState
    ? await probe.inspectWindowState({ title: windowTitle, process: processName })
    : await inspectWindowState({ title: windowTitle, process: processName });
  if (state.state !== 'foreground') return '';
  const foregroundTitle = String(state.foreground?.title || '').trim().toLowerCase();
  if (foregroundTitle !== windowTitle.toLowerCase()) return '';
  // A setup wizard, installer, updater or browser page that carries the app's
  // name is not the installed app. "Already in front" must not skip the launch
  // just because the installer window or the download page still has focus.
  const entry = catalogEntry([target, title, processName].filter(Boolean));
  if (!isInstalledAppWindow({ title: state.foreground?.title || '', process: state.foreground?.process || '', entry })) {
    return '';
  }
  return step.type === 'focusWindow'
    ? 'Already focused; no action was needed.'
    : 'Already open and in front; the launch was skipped.';
}

/**
 * Skip a step whose effect already exists. Each check is read-only and returns
 * the fact it found, so a re-run continues instead of creating a duplicate
 * window, tab or download.
 */
export async function preStepSkip(step, probe = null, run = null) {
  const already = await alreadyInFront(step, probe);
  if (already) return already;
  if (step.type === 'openUrl') {
    const url = String(step.params?.url || '').trim();
    if (!url || step.params?.reuseExisting === false) return '';
    // An explicit new-window request is honoured unless the step also asks for reuse.
    if (step.params?.newWindow === true && step.params?.reuseExisting !== true) return '';
    let found = null;
    try {
      found = probe?.findOpenUrl
        ? await probe.findOpenUrl({ url, matchTitle: step.params?.matchTitle || '' })
        : await findOpenUrl({ url, matchTitle: step.params?.matchTitle || '' });
    } catch {
      return '';
    }
    if (!found?.found) return '';
    let focused = false;
    if (found.process || found.title) {
      try {
        const focusStep = {
          id: uid('pre'),
          type: 'focusWindow',
          name: 'Focus the page that is already open',
          params: { title: found.title || '', process: found.process || '' },
          timeoutMs: 8000,
        };
        const ctx = { live: true, runId: run?.id || null, run, workflow: null, getTool: () => undefined };
        if (probe?.executeStep) await probe.executeStep(focusStep, ctx);
        else await executeStep(focusStep, ctx);
        focused = true;
      } catch {
        // The page is still open even when focus is refused; skip the duplicate anyway.
      }
    }
    return `Already open${found.url ? ` at ${found.url}` : ''}${
      found.title ? ` in “${found.title}”` : ''
    } (${found.method || 'reuse'}); ${focused ? 'focused the existing page' : 'kept the existing page'} instead of opening another.`;
  }
  if (['click', 'clickElement', 'doubleClick'].includes(step.type) && step.params?.skipIfDownload) {
    let existing = null;
    try {
      existing = probe?.findDownloadedFile
        ? await probe.findDownloadedFile({ pattern: step.params.skipIfDownload, withinDays: step.params.skipIfDownloadDays })
        : findDownloadedFile({ pattern: step.params.skipIfDownload, withinDays: step.params.skipIfDownloadDays });
    } catch {
      return '';
    }
    if (!existing?.found) return '';
    return `Already downloaded ${existing.name}${existing.bytes ? ` (${Math.round(existing.bytes / 1024 / 1024)} MB)` : ''}; skipped the download click.`;
  }
  // A click that opens a screen is a no-op once that screen is already showing:
  // the only label left to match is the screen's own heading, and clicking it
  // changes nothing. The step declares the text that proves its destination is
  // open, so a re-run passes instead of aiming at a lookalike heading.
  if (['click', 'clickElement', 'doubleClick'].includes(step.type) && step.params?.skipIfVisible) {
    const marker = String(step.params.skipIfVisible).trim();
    const window = String(step.params.window || step.params.foreground || step.params.title || '').trim();
    if (marker && window) {
      let read = null;
      try {
        // The same OCR read the click itself uses: a Tk window exposes no
        // element tree, so its visible labels are the only honest evidence.
        read = probe?.findUiElementByOcr
          ? await probe.findUiElementByOcr({ window, name: marker })
          : await findUiElementByOcr({ window, name: marker });
      } catch {
        return '';
      }
      if (read?.found) {
        return `“${marker}” is already visible in “${window}”; the screen this click opens is already showing, so the click was skipped.`;
      }
    }
  }
  if (step.type === 'downloadMedia' && step.params?.overwrite !== true) {
    const url = String(
      step.params?.url || (step.params?.urlVar ? run?.variables?.[step.params.urlVar] : '') || ''
    ).trim();
    if (!url) return '';
    let existing = null;
    try {
      existing = probe?.findExistingDownload
        ? await probe.findExistingDownload({ ...step.params, url })
        : findExistingDownload({ ...step.params, url });
    } catch {
      return '';
    }
    if (!existing?.found) return '';
    if (run) {
      if (!run.variables) run.variables = {};
      run.variables[String(step.params?.outputVar || 'savedFile')] = existing.path;
      run.files = [
        ...(run.files || []),
        {
          path: existing.path,
          bytes: existing.bytes,
          filename: existing.filename,
          url,
          kind: step.params?.kind || 'file',
          reused: true,
        },
      ];
    }
    return `Already saved at ${existing.path} (${existing.filename}); skipped the download.`;
  }
  return '';
}

/** A step that claims to open a window must actually produce one. */
async function verifyStepWindow(step, run, probe = null) {
  if (run?.dryRun) return { ok: true };
  const checks = windowChecksFor(step);
  if (!checks.length) return { ok: true };
  // A focused element that names the destination window is live proof the
  // step's target is really there — no need to poll the OS for a window list.
  // Exact title match only: contains-matches are how focus was lost before.
  try {
    const focused = probe?.readFocusedElement ? await probe.readFocusedElement() : await readFocusedElement();
    const focusedWindow = String(focused?.window || focused?.title || '').trim();
    if (focused?.found !== false && focusedWindow) {
      const match = checks.find((check) => String(check.title || '').trim().toLowerCase() === focusedWindow.toLowerCase());
      if (match) return { ok: true, detail: `${match.label} confirmed by the focused element` };
    }
  } catch {
    // Fall through to window inspection.
  }
  const deadline = Date.now() + 5000;
  for (;;) {
    for (const check of checks) {
      const state = probe?.inspectWindowState
        ? await probe.inspectWindowState({ title: check.title || '', process: check.process || '' })
        : await inspectWindowState({ title: check.title || '', process: check.process || '' });
      if (['foreground', 'background', 'minimized', 'hidden'].includes(state.state)) {
        return { ok: true, detail: `${check.label} ${state.state}` };
      }
    }
    if (Date.now() >= deadline) break;
    await sleep(500);
  }
  return { ok: false, message: `“${step.name}” reported success, but no ${checks[0].label} window appeared.` };
}

/** A "focused existing" launch claim is only true if the app reaches the foreground. */
async function confirmLaunchFocus(step, result, run, probe = null) {
  if (run?.dryRun || step.type !== 'launchApp') return { ok: true };
  const output = String(result?.output || '');
  // The launch reports the process it really focused; the step target is often
  // a display name such as "Google Chrome", which is not a process name.
  const reported = output.match(/^focused\s+(?:existing\s+)?(\S+)(?:\s+::\s+(.*))?$/i);
  if (!reported) return { ok: true };
  const processName = reported[1].trim();
  const reportedTitle = String(reported[2] || '').trim();
  const inspect = (params) =>
    probe?.inspectWindowState ? probe.inspectWindowState(params) : inspectWindowState(params);
  let state = await inspect({ process: processName, title: reportedTitle });
  if (state.state === 'foreground') return { ok: true, detail: `${processName} foreground` };
  try {
    await executeStep(
      { id: uid('chk'), type: 'focusWindow', name: `Confirm ${processName}`, params: { process: processName }, timeoutMs: 10000 },
      { live: true, runId: run.id, run, workflow: null, getTool: () => undefined }
    );
  } catch {
    // Fall through to the observed state; the message below reports reality.
  }
  state = await inspect({ process: processName, title: reportedTitle });
  if (state.state === 'foreground') return { ok: true, detail: `${processName} foreground (reinstated)` };
  return {
    ok: false,
    message: `“${step.name}” reported focusing ${processName}, but it is still ${state.state}; foreground is “${state.foreground?.title || 'unknown'}”.`,
  };
}

/** Look for independent evidence before failing a step for an unchanged screen. */
async function corroborateNoChange(step, checks, probe = null) {
  let focused = null;
  try {
    focused = probe?.readFocusedElement ? await probe.readFocusedElement() : await readFocusedElement();
  } catch {
    focused = null;
  }
  let textFound = false;
  const text = String(step.params?.text || '').trim();
  // A guard is a window title. `foreground: true` says only “the window this run
  // opened” and names none, so it is not a scope to search.
  const declared = step.params?.foreground;
  const guard = typeof declared === 'string' ? declared.trim() : '';
  let window = guard || String(focused?.window || '').trim();
  if (!window && step.type === 'type' && text) {
    // The perceived window is the scope of last resort: typing lands in whatever
    // is in front of the operator, so text already sitting there is the same
    // proof a named guard would give.
    try {
      const foreground = probe?.readForegroundWindow
        ? await probe.readForegroundWindow()
        : await readForegroundWindow();
      window = String(foreground?.title || '').trim();
    } catch {
      window = '';
    }
  }
  if (step.type === 'type' && text && (window || step.params?.foregroundHandle)) {
    // The free proof: read the window's own text and look for what was typed.
    // Accessible names cannot prove a paragraph; the document text can.
    try {
      const readTextFn = probe?.readWindowText || readWindowText;
      const seen = await readTextFn({ handle: Number(step.params?.foregroundHandle) || 0, title: window || '' });
      const haystack = normalizeText(seen?.text);
      const needle = normalizeText(text).slice(0, 160);
      textFound = Boolean(needle && haystack.includes(needle));
    } catch {
      textFound = false;
    }
  }
  if (!textFound && step.type === 'type' && window && text) {
    try {
      const element = probe?.findUiElement
        ? await probe.findUiElement({ window, name: text.slice(0, 80), controlType: 'Text|Document|Edit' })
        : await findUiElement({ window, name: text.slice(0, 80), controlType: 'Text|Document|Edit' });
      textFound = Boolean(element?.found);
    } catch {
      textFound = false;
    }
  }
  return corroboratesNoChange({ step, checks, focused, textFound });
}

const HINDRANCE_TITLE =
  /\b(save as|open file|confirm|are you sure|error|failed|failure|warning|not responding|setup|installer|installing|waiting|blocked|sign in|permission|administrator|user account control|update available)\b/i;

/** A focused dialog or error window that can explain why the last step failed. */
async function detectHindrance(probe = null) {
  try {
    const foreground = probe?.readForegroundWindow
      ? await probe.readForegroundWindow()
      : await readForegroundWindow();
    const title = String(foreground?.title || '').trim();
    if (!title || !HINDRANCE_TITLE.test(title)) return null;
    return {
      title,
      process: String(foreground.process || ''),
      className: String(foreground.className || ''),
      at: now(),
    };
  } catch {
    return null;
  }
}

/** Record an early foreground observation; the action-time gate is authoritative. */
function normalizedWindowName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\.exe\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function foregroundMatchesGuard(actual, { title = '', handle = 0 } = {}) {
  if (!actual || actual.error) return false;
  const expectedHandle = Math.max(0, Number(handle) || 0);
  if (expectedHandle && Number(actual.hwnd) === expectedHandle) return true;
  const expected = normalizedWindowName(title);
  if (!expected) return !expectedHandle;
  const actualTitle = normalizedWindowName(actual.title);
  const actualProcess = normalizedWindowName(actual.process);
  return Boolean(
    (actualTitle && actualTitle.includes(expected)) ||
    (actualProcess && actualProcess.includes(expected))
  );
}

async function readGuardForeground(probe, guard) {
  if (probe?.readForegroundWindow) return probe.readForegroundWindow();
  if (probe?.inspectWindowState) {
    const state = await probe.inspectWindowState({ title: guard });
    if (state?.foreground) return state.foreground;
    // A test/probe can prove the named window is foreground without returning
    // the desktop's raw foreground record. Other states describe only the
    // target window and cannot identify what actually owns focus.
    if (state?.state === 'foreground') return { title: guard, hwnd: Number(state.hwnd) || 0 };
    return null;
  }
  if (probe) return null;
  return readForegroundWindow();
}

/** Recheck immediately before input. The focus call and the actual send can be
 * separated by presenter updates; this second check prevents stale perception
 * from authorising keystrokes in whichever app took focus in between. */
async function ensureInputForeground(step, run, workflow, getTool, probe = null) {
  if (!['type', 'key', 'clipboard'].includes(step?.type)) return true;
  const declared = step.params?.foreground;
  const guard = String(
    (declared === true
      ? step.params?.window || step.params?.title || step.params?.expectedWindow || run.lastWindow?.title
      : declared || '') || ''
  ).trim();
  const handle = Math.max(0, Number(step.params?.foregroundHandle) || 0);
  if (!guard && !handle) return true;
  // Desktop-free probes may omit both readers. Their action stub owns its own
  // behavior; real runs always have a foreground reader and fail closed below.
  if (probe && !probe.readForegroundWindow && !probe.inspectWindowState) return true;

  let actual = await readGuardForeground(probe, guard).catch(() => null);
  // An injected probe can report that the target is closed or in the
  // background without telling us which window is actually foreground. That
  // is not an authoritative focus mismatch; its executeStep adapter owns the
  // simulated input. Real runs use the OS foreground reader and remain fail
  // closed when it cannot prove the destination.
  if (probe && !probe.readForegroundWindow && !actual) return true;
  if (foregroundMatchesGuard(actual, { title: guard, handle })) return true;

  try {
    const focusStep = {
      id: uid('chk'),
      type: 'focusWindow',
      name: `Recheck focus on ${guard || 'the run window'} before ${step.type}`,
      params: { ...(guard ? { title: guard } : {}), ...(handle ? { handle } : {}) },
      timeoutMs: 8000,
    };
    if (probe?.executeStep) {
      await probe.executeStep(focusStep, { live: true, runId: run.id, run, workflow, getTool });
    } else {
      await executeStep(focusStep, { live: true, runId: run.id, run, workflow, getTool });
    }
  } catch (err) {
    pushLog(run, 'warn', `Could not restore “${guard || 'the run window'}” before ${step.type}: ${err.message}`, step.id);
  }
  actual = await readGuardForeground(probe, guard).catch(() => null);
  if (probe && !probe.readForegroundWindow && !actual) return true;
  step.perception = {
    ...(step.perception || {}),
    guard: guard || `hwnd ${handle}`,
    foregroundAtAction: actual?.title || null,
    foregroundHandleAtAction: Number(actual?.hwnd) || 0,
    checkedAt: now(),
  };
  if (foregroundMatchesGuard(actual, { title: guard, handle })) return true;
  const observed = actual?.title || actual?.process || 'unreadable';
  throw new Error(
    `Foreground guard failed before “${step.name}”: expected “${guard || `window handle ${handle}`}”, but saw “${observed}”. The input was not sent.`
  );
}

async function perceiveStep(step, run, workflow, getTool, probe = null) {
  // `foreground: true` means "the window this run opened", the same convention
  // the typing guard uses. Reading it as the string "true" made a real window
  // check impossible.
  const declared = step.params?.foreground;
  const guard = String(
    (declared === true
      ? step.params?.window || step.params?.title || step.params?.expectedWindow || run.lastWindow?.title
      : declared || (step.type === 'focusWindow' ? step.params?.title : '')) || ''
  ).trim();
  const guardHandle = Math.max(0, Number(step.params?.foregroundHandle) || 0);
  if (!guard && !guardHandle) return;
  // A probe without a foreground reader is a desktop-free run. Its supplied
  // window-state reader is still useful for a deterministic simulated check.
  if (probe && typeof probe.readForegroundWindow !== 'function' && typeof probe.inspectWindowState !== 'function') return;
  try {
    const actual = await readGuardForeground(probe, guard);
    step.perception = {
      guard: guard || `hwnd ${guardHandle}`,
      foreground: actual?.title || null,
      foregroundHandle: Number(actual?.hwnd) || 0,
      at: now(),
    };
    if (['type', 'key', 'clipboard'].includes(step.type) && !foregroundMatchesGuard(actual, { title: guard, handle: guardHandle })) {
      pushLog(run, 'info', `Foreground changed before “${step.name}”; the action-time gate will restore and verify “${guard || `handle ${guardHandle}`}”.`, step.id);
    }
  } catch (err) {
    if (['type', 'key', 'clipboard'].includes(step.type)) {
      step.perception = { guard: guard || `hwnd ${guardHandle}`, guardFailed: true, error: String(err.message || err), at: now() };
    }
    pushLog(run, 'warn', `Perception check failed: ${err.message}`, step.id);
  }
}

/** Check that a passed prerequisite is still in effect before blaming the next step. */
async function priorEffectState(previous, run) {
  if (!previous || previous.status !== 'passed') return null;
  const checks = windowChecksFor(previous);
  if (checks.length) {
    for (const check of checks) {
      try {
        const state = await inspectWindowState({ title: check.title || '', process: check.process || '' });
        if (['foreground', 'background', 'minimized', 'hidden'].includes(state.state)) {
          return { ok: true, detail: `${check.label} ${state.state}` };
        }
      } catch {
        // Try the next independent window check.
      }
    }
    return { ok: false, detail: `no ${checks[0].label} window is open` };
  }
  // Every step that writes a file is re-read the way the silent verifier reads
  // it, so a repair never blames the next step for a file the previous one lost.
  if (silentChecksFor(previous).includes('file')) {
    const display = recordedOutputPath(run, previous);
    if (!display) return null;
    const absolute = resolveCheckFile(display);
    return absolute && fs.existsSync(absolute)
      ? { ok: true, detail: absolute }
      : { ok: false, detail: `${display} is missing` };
  }
  return null;
}

/**
 * Independent post-run check: verification steps must have passed and the last
 * window-producing step must still be open, unless the workflow closed it.
 */
async function runFollowup(run, probe = null) {
  if (run.dryRun || probe) return null;
  const verification = run.steps.filter((step) =>
    ['expect', 'waitFor', 'verifyScreen', 'verifyPlayback', 'mediaHold'].includes(step.type)
  );
  const failedVerification = verification.filter((step) => step.status === 'failed');
  const closedOnPurpose = run.steps.some(
    (step) =>
      (step.type === 'closeWindow' && step.status === 'passed') ||
      (step.type === 'windowAction' &&
        step.status === 'passed' &&
        String(step.params?.action || '').toLowerCase() === 'close')
  );
  let target = null;
  let windowOk = null;
  // A repair can switch the app the run really drives; the final check then
  // describes that app instead of the window the plan originally named.
  const app = run.effectiveApp?.target ? run.effectiveApp : null;
  if (!closedOnPurpose) {
    if (app && (app.title || app.process || app.target)) {
      // An app described only by its target still names a real process: resolve
      // it from the install catalogue instead of reporting the window as gone.
      const known = app.process || app.title ? null : catalogEntry([app.target, app.name]);
      const check = { title: app.title || '', process: app.process || known?.process || '' };
      if (check.title || check.process) {
        try {
          const state = await inspectWindowState(check);
          windowOk = ['foreground', 'background', 'minimized', 'hidden'].includes(state.state);
        } catch {
          windowOk = null;
        }
      } else {
        windowOk = null;
      }
    } else {
      target = [...run.steps].reverse().find((step) => windowChecksFor(step).length) || null;
      if (target) {
        const check = windowChecksFor(target)[0];
        try {
          const state = await inspectWindowState({ title: check.title || '', process: check.process || '' });
          windowOk = ['foreground', 'background', 'minimized', 'hidden'].includes(state.state);
        } catch {
          windowOk = null;
        }
      }
    }
  }
  const windowLabel = app?.name || app?.target || target?.name || '';
  const ok = failedVerification.length === 0 && windowOk !== false;
  let summary;
  if (!verification.length && !windowLabel) {
    summary = 'No independent verification step or window target was recorded; review the evidence before trusting the pass.';
  } else if (ok) {
    summary = `${verification.length} verification step(s) passed${
      windowOk === true && windowLabel ? ` and “${windowLabel}” is still open` : ''
    }.`;
  } else {
    summary = `${failedVerification.length ? `${failedVerification.length} verification step(s) failed` : ''}${
      windowOk === false && windowLabel ? `${failedVerification.length ? '; ' : ''}“${windowLabel}” is no longer open` : ''
    }.`;
  }
  return {
    at: now(),
    ok,
    summary,
    verificationFound: verification.length,
    verificationFailed: failedVerification.map((step) => step.name),
    window: windowOk,
    windowTarget: windowLabel || null,
    app: app ? { name: app.name || '', target: app.target, replacedFrom: app.replacedTarget || null } : null,
  };
}

/** A safe prerequisite redo: never replay a mutating input step here. */
function priorRepairCandidate(previous) {
  if (!previous) return null;
  const steps = [];
  if (['launchApp', 'openUrl', 'focusWindow'].includes(previous.type)) {
    steps.push({ ...JSON.parse(JSON.stringify(previous)), id: uid('back'), status: 'pending', attempts: 0, repairs: [] });
  } else {
    const check = windowChecksFor(previous)[0];
    if (!check) return null;
    steps.push({
      id: uid('back'),
      type: 'focusWindow',
      name: `Re-establish ${check.label}`,
      params: check.process ? { process: check.process } : { title: check.title },
      timeoutMs: 12000,
    });
  }
  steps.push({ id: uid('back'), type: 'wait', name: 'Settle after backtrack', params: { ms: 800 }, timeoutMs: 5000 });
  return { method: `backtrack ${previous.name}`, steps };
}

/* ---------------------------------------------------- reading the page between steps */
function pageReadSettings(run = null) {
  const stored = db().settings?.pageRead || {};
  return normalizePageReadSettings({
    ...stored,
    ...(run?.policy?.pageRead === false ? { enabled: false } : {}),
  });
}

function storePageReadEvidence(run, step, result) {
  const shot = result?.shot;
  const file = shot?.path || result?.path;
  if (!file) return null;
  const evidence = {
    id: uid('evd'),
    kind: 'screenshot',
    caption: `Screen read — ${step.name}`,
    path: file,
    simulated: false,
    width: shot?.width || null,
    height: shot?.height || null,
    stepId: step.id,
    createdAt: now(),
  };
  run.evidence.push(evidence);
  step.evidenceIds.push(evidence.id);
  return evidence;
}

/**
 * Reading the page is best effort. A frame that cannot be read is logged and
 * never fails a step that nothing actually contradicted, and a run with no
 * pixels (simulated, shadow, desktop-free probe) is never read at all.
 */
/**
 * What the reviewer has already named on screen, or nothing. A run never waits
 * on the vision agent: a reading that is missing or broken leaves the prompt
 * without labels and the step is read from pixels exactly as before.
 */
function readFindings({ review = null, frameSeq = null, maxLag = undefined } = {}) {
  // Only what the caller proved: a review of the frame being read, or the frame
  // that read is about. Unset options leave the session's own accounting in
  // place, which already drops a reading too far behind the current frame.
  const options = {};
  if (review) options.review = review;
  if (frameSeq !== null && frameSeq !== undefined) options.frameSeq = frameSeq;
  if (maxLag !== undefined) options.maxLag = maxLag;
  try {
    return currentFindings(options);
  } catch {
    return null;
  }
}

async function takePageReading(
  run,
  step,
  workflow,
  probe = null,
  { enforceCap = true, shot = null, review = null, frameSeq = null } = {}
) {
  if (run.dryRun || run.shadow) return null;
  if (probe && typeof probe.pageRead !== 'function') return null;
  const cfg = pageReadSettings(run);
  if (!cfg.enabled) return null;
  if (enforceCap && !shouldReadPage(step, { reads: (run.pageReads || []).length, settings: cfg })) return null;
  try {
    // The reader is told what the session reviewer named on the frame it is
    // about, under the same frame-provenance rule live control uses.
    const findings = readFindings({ review, frameSeq });
    const result = probe?.pageRead
      ? await probe.pageRead({ run, step, workflow, settings: cfg, findings })
      : await readPage({
          findings,
          run,
          goal: run.goal || workflow?.description || workflow?.name || '',
          stepName: step.name,
          nextNames: (run.steps || []).slice((run.steps || []).indexOf(step) + 1).map((entry) => entry.name),
          variables: run.variables || {},
          target: run.lastWindow || null,
          // The frame was already captured with the step; reading it later must
          // not photograph a screen that has moved on.
          ...(shot ? { capture: async () => shot } : {}),
        });
    if (!result?.ok || !result.reading) {
      pushLog(run, 'warn', `Screen read after “${step.name}”: ${result?.error || 'no answer'}`, step.id);
      return null;
    }
    return { reading: result.reading, result, cfg };
  } catch (err) {
    pushLog(run, 'warn', `Screen read after “${step.name}” could not run: ${err.message}`, step.id);
    return null;
  }
}

function recordPageReading(run, step, { reading, result }, extra = {}) {
  const evidence = storePageReadEvidence(run, step, result);
  const entry = {
    stepId: step.id,
    stepName: step.name,
    at: now(),
    page: reading.page,
    app: reading.app,
    visible: reading.visible,
    blockers: reading.blockers,
    usable: reading.usable,
    goalLooksMet: reading.goalLooksMet,
    nextAction: reading.nextAction
      ? { type: reading.nextAction.type, name: reading.nextAction.name, why: reading.nextAction.why }
      : null,
    confidence: reading.confidence,
    inserted: extra.inserted || null,
    reason: extra.reason || '',
    evidenceId: evidence?.id || null,
    path: evidence?.path || result?.path || '',
  };
  run.pageReads = [...(run.pageReads || []), entry].slice(-20);
  const detail = describeReading(reading);
  if (detail) {
    pushLog(run, reading.blockers.length ? 'warn' : 'info', `Screen read after “${step.name}”: ${detail}`, step.id);
  }
  return entry;
}

/** Add the action the frame implies, when it is safe, confident and not already next. */
function insertImpliedStep(run, step, reading, cfg, { followCursor = false } = {}) {
  if (!reading?.nextAction || reading.goalLooksMet) return null;
  if (Number(reading.confidence || 0) < cfg.minConfidence) return null;
  if ((run.screenReadSteps || []).length >= cfg.maxInserts) return null;
  const implied = normalizeImpliedStep(reading.nextAction, { id: uid('stp') });
  if (!implied) return null;
  // The frame can still show the state the step just produced; repeating that
  // action would loop instead of advancing.
  if (duplicatesStep(implied, step)) return null;
  // A deferred reading lands while later steps run: its action belongs next,
  // after whichever step is running, never before work that already happened.
  if (run.stepsClosed) return null;
  const cursor = followCursor && run.currentStepId
    ? run.steps.find((entry) => entry.id === run.currentStepId)
    : null;
  const at = run.steps.indexOf(cursor || step);
  if (at < 0) return null;
  const next = run.steps[at + 1];
  if (next && duplicatesStep(implied, next)) return null;
  const fresh = {
    ...implied,
    id: implied.id || uid('stp'),
    status: 'pending',
    attempts: 0,
    repairs: [],
    startedAt: null,
    endedAt: null,
    ms: null,
    output: '',
    error: null,
    evidenceIds: [],
    appContext: null,
  };
  // The step loop walks the array by index, so inserting right after the step
  // that just settled runs the new one next — the same way an AI replan does.
  run.steps.splice(at + 1, 0, fresh);
  run.screenReadSteps = [
    ...(run.screenReadSteps || []),
    { id: fresh.id, name: fresh.name, type: fresh.type, why: implied.why, at: now(), afterStep: step.id },
  ].slice(-8);
  pushLog(run, 'info', `Screen read added “${fresh.name}” (${fresh.type})${implied.why ? `: ${implied.why}` : ''}.`, step.id);
  return fresh;
}

async function applyPageReading(
  run,
  step,
  workflow,
  probe = null,
  shot = null,
  { followCursor = false, review = null, frameSeq = null } = {}
) {
  const taken = await takePageReading(run, step, workflow, probe, { shot, review, frameSeq });
  if (!taken) return null;
  const inserted = insertImpliedStep(run, step, taken.reading, taken.cfg, { followCursor });
  const entry = recordPageReading(run, step, taken, { inserted: inserted?.name || null });
  persist();
  return entry;
}

async function readPageAfterStep(run, step, workflow, probe = null, frame = null) {
  // A frame that carries the reviewer's own reading of itself is the best
  // evidence there is: same frame, no lag. Otherwise the reading is the
  // session's newest, placed against the frame this read is about — and dropped
  // by the shared rule when it is too far behind it to still be this screen.
  const review = frame?.review || null;
  const frameSeq = Number(frame?.seq) || (review ? Number(review.seq) || null : null);
  // A live read is judged on the frame taken with the step, so the reading no
  // longer blocks the next action. A probe keeps its own timing.
  if (!probe) {
    if (run.dryRun || run.shadow) return null;
    const cfg = pageReadSettings(run);
    if (!cfg.enabled) return null;
    if (!shouldReadPage(step, { reads: (run.pageReads || []).length, settings: cfg })) return null;
    // The frame must be the one the step made. A reading taken from a screen
    // the run had already left would describe a page that is no longer there.
    const shot = frame?.shot
      || (await capturePageFrame({ run, target: run.lastWindow || null }).catch(() => null));
    if (!shot) return null;
    enqueueFrameJob(run.id, {
      kind: 'page-read',
      run: () => applyPageReading(run, step, workflow, null, shot, { followCursor: true, review, frameSeq }),
      onBlind: (reason) => {
        run.pageReadSkips = [
          ...(run.pageReadSkips || []),
          { stepId: step.id, stepName: step.name, at: now(), detail: String(reason || '').slice(0, 300) },
        ].slice(-20);
      },
    });
    return null;
  }
  return applyPageReading(run, step, workflow, probe, frame, { review, frameSeq });
}

/**
 * A step that stopped because no window was named is the case this reader exists
 * for: the screen shows the app the goal meant, but the plan never opened it.
 * Read once, add the missing open/focus step, and give the skipped step one more
 * attempt right after it.
 */
async function readPageToUnblock(run, step, workflow, output, probe = null) {
  if (step.readRetry) return null;
  if (!/no window was named or opened/i.test(String(output || ''))) return null;
  const taken = await takePageReading(run, step, workflow, probe, { enforceCap: false });
  if (!taken) return null;
  const implied = insertImpliedStep(run, step, taken.reading, taken.cfg);
  // Re-running the same input could only be skipped again.
  if (!implied || implied.type === 'type' || implied.type === 'key') {
    recordPageReading(run, step, taken, {
      reason: implied ? `“${implied.name}” does not make the screen usable` : 'no usable action on screen',
    });
    persist();
    return null;
  }
  const at = run.steps.indexOf(step);
  if (at < 0) return null;
  const retry = {
    ...step,
    id: uid('stp'),
    status: 'pending',
    attempts: 0,
    repairs: [],
    startedAt: null,
    endedAt: null,
    ms: null,
    output: '',
    error: null,
    evidenceIds: [],
    readRetry: true,
    retriedAfterRead: { at: now(), by: implied.name },
  };
  run.steps.splice(at + 2, 0, retry);
  recordPageReading(run, step, taken, { inserted: implied.name, reason: 'no window was open for this input' });
  pushLog(run, 'info', `“${step.name}” will be tried again after “${implied.name}”.`, step.id);
  persist();
  return retry;
}

/**
 * The label that says which screen the run started on.
 *
 * The window title is no help — it names the app, not the screen — and a nav
 * word like “Settings” can be a heading on the next screen too. A sentence or
 * heading that does not equal the title is the most distinctive thing a Tk-style
 * window shows, so it is preferred; when only generic chrome is visible, nothing
 * is chosen rather than a marker that would pass on the wrong screen.
 */
const GENERIC_START_LABELS = new Set([
  'back', 'home', 'close', 'cancel', 'ok', 'done', 'next', 'previous', 'save', 'apply',
  'minimize', 'maximize', 'restore', 'menu', 'file', 'edit', 'view', 'help', 'search',
]);

export function pickStartLabel({ labels = [], windowTitle = '' } = {}) {
  const title = String(windowTitle || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const candidates = (Array.isArray(labels) ? labels : [])
    .map((label) => String(label || '').replace(/\s+/g, ' ').trim())
    .filter((label) => label.length >= 4 && label.length <= 120)
    // A screen's marker must be more than a nav word: a sentence, or a long
    // enough single word (“Notifications”), can only belong to one screen.
    .filter((label) => label.includes(' ') || label.length >= 10)
    .filter((label) => /[a-z0-9]/i.test(label))
    .filter((label) => label.toLowerCase() !== title)
    .filter((label) => !GENERIC_START_LABELS.has(label.toLowerCase()));
  return candidates.sort((a, b) => b.length - a.length)[0] || '';
}

/**
 * Record where a live run starts, so the hand-off can be checked against it.
 *
 * Read before the presenter or the first step touches the desktop: the point is
 * the screen the operator left, not the one the run builds. Only runs that will
 * hand the desk back pay for the read — a workflow without a hand-off has nothing
 * to verify. One window read plus one OCR pass; the cost is recorded on the run.
 */
/**
 * Markers already read for a workflow window, so a second run does not pay for
 * the same OCR pass. Keyed by workflow and window: the label describes that
 * workflow's start screen in that window, not a global fact about the app.
 * Bounded, because a console that runs for weeks must not keep every marker.
 */
const START_SCREEN_MEMORY = new Map();
const START_SCREEN_MEMORY_LIMIT = 32;

const leafName = (value) => String(value || '').trim().toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');

/** The identity a recorded marker belongs to: this workflow, this window. */
export function startScreenKey(workflowId, window) {
  const id = String(workflowId || '').trim();
  const title = String(window?.title || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!id || !title) return '';
  return `${id}\u0000${title}\u0000${leafName(window?.process)}`;
}

/** The marker a previous run recorded for this workflow and window, or null. */
export function rememberedStartScreen(workflowId, window) {
  const key = startScreenKey(workflowId, window);
  if (!key) return null;
  const found = START_SCREEN_MEMORY.get(key);
  if (!found?.label) return null;
  // Refresh its place in the map: the newest marker is the last evicted.
  START_SCREEN_MEMORY.delete(key);
  START_SCREEN_MEMORY.set(key, found);
  return found;
}

export function rememberStartScreen(workflowId, window, marker) {
  const key = startScreenKey(workflowId, window);
  if (!key || !marker?.label) return null;
  START_SCREEN_MEMORY.set(key, { label: marker.label, labels: Number(marker.labels) || 0, at: marker.at || now() });
  while (START_SCREEN_MEMORY.size > START_SCREEN_MEMORY_LIMIT) {
    START_SCREEN_MEMORY.delete(START_SCREEN_MEMORY.keys().next().value);
  }
  return key;
}

/**
 * Forget the marker recorded for one workflow window.
 *
 * Called when the hand-off return check comes back to that window and cannot
 * find the recorded label: the marker no longer describes the screen, so the
 * next run must read it again instead of asserting a label that is gone.
 */
export function forgetStartScreen(workflowId, window) {
  const key = startScreenKey(workflowId, window);
  if (!key) return false;
  return START_SCREEN_MEMORY.delete(key);
}

/** Forget every remembered marker (tests, and a workflow whose window changed). */
export function forgetStartScreens() {
  START_SCREEN_MEMORY.clear();
}

/**
 * Record where a live run starts, so the hand-off can be checked against it.
 *
 * Read before the presenter or the first step touches the desktop: the point is
 * the screen the operator left, not the one the run builds. Only runs that will
 * hand the desk back pay for the read — a workflow without a hand-off has nothing
 * to verify.
 *
 * The OCR pass is the expensive part (1.6–1.9 s), and it describes a screen that
 * has not changed. The same workflow in the same window reuses the marker the
 * last run recorded and pays only the foreground read: `reused: true` and
 * `readMs` say which happened, so the saving is visible rather than assumed.
 */
export async function recordStartScreen(run, workflow, { probe = null } = {}) {
  const handoff = workflow?.handoff;
  const steps = Array.isArray(handoff?.steps) ? handoff.steps.filter((step) => step?.type) : [];
  if (!handoff?.enabled || !steps.length) return null;
  const readLabels = probe?.findUiElementByOcr || (probe ? null : findUiElementByOcr);
  const readForeground = probe?.readForegroundWindow || (probe ? null : readForegroundWindow);
  const readScreen = probe?.readScreenContext || (probe ? null : readScreenContext);
  if (!readLabels || (!readForeground && !readScreen)) return null;
  const startedAt = Date.now();
  let foreground = null;
  try {
    // The window is all this needs from the screen, so the cheap read is enough.
    foreground = readForeground ? await readForeground() : (await readScreen())?.foreground || null;
  } catch {
    foreground = null;
  }
  const title = String(foreground?.title || '').trim();
  if (!title) return null;
  const window = {
    title,
    process: String(foreground.process || '').trim(),
    handle: Math.max(0, Number(foreground.handle) || 0),
  };
  const workflowId = workflow?.id || run?.workflowId || '';
  const remembered = rememberedStartScreen(workflowId, window);
  if (remembered) {
    return {
      at: now(),
      window,
      label: remembered.label,
      labels: Number(remembered.labels) || 0,
      readMs: Date.now() - startedAt,
      reused: true,
      recordedAt: remembered.at,
    };
  }
  const ocrStartedAt = Date.now();
  let read = null;
  try {
    read = await readLabels({ window: title, labelsOnly: true, timeoutMs: 8000 });
  } catch {
    read = null;
  }
  const label = pickStartLabel({ labels: read?.labels || [], windowTitle: title });
  const marker = {
    at: now(),
    window,
    label,
    labels: (read?.labels || []).length,
    readMs: Date.now() - ocrStartedAt,
    reused: false,
  };
  // A screen with no distinctive label is not remembered: it would only teach
  // the next run to skip a read it needs to try again.
  rememberStartScreen(workflowId, window, marker);
  return marker;
}

/**
 * Is the recorded start label still on screen, in full?
 *
 * The control locator is deliberately fuzzy — it has to find “Save” inside
 * “Save profile” — so a click read can answer with a shorter neighbour label.
 * An assertion cannot: “Settings” is not the start screen's hint, even though
 * the fuzzy score matched it. The read has to carry the whole label, allowing
 * for OCR losing roughly one word in five.
 */
export function labelStillVisible(readText, label) {
  const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const read = norm(readText);
  const want = norm(label);
  if (!read || !want) return false;
  if (read === want || read.includes(want)) return true;
  if (want.includes(read) && read.length >= want.length * 0.8) return true;
  const tokens = want.split(' ').filter((token) => token.length > 1);
  if (!tokens.length) return false;
  const hits = tokens.filter((token) => read.includes(token)).length;
  return hits / tokens.length >= 0.8;
}

/**
 * Is the desk back on the screen the run started from?
 *
 * It never changes the verdict: the window has to be the recorded one and the
 * recorded label has to be readable again. A miss is a warning about the
 * hand-off, never a fact about what the run proved — the caller keeps the
 * verdict. The only state it writes is the marker's status on the run, which the
 * run card shows, and the memory marker it drops when that marker is gone.
 */
export async function verifyHandoffReturn(
  run,
  { findLabel = findUiElementByOcr, readScreen = readScreenContext } = {}
) {
  const start = run?.startScreen;
  if (!start?.window?.title || !start.label) return null;
  const expectedWindow = String(start.window.title).trim();
  const screen = await readScreen();
  const foregroundTitle = String(screen?.foreground?.title || '').trim();
  const needle = expectedWindow.toLowerCase();
  const inStartWindow = Boolean(needle) && foregroundTitle.toLowerCase().includes(needle);
  let read = null;
  try {
    read = await findLabel({ window: expectedWindow, name: start.label, timeoutMs: 8000 });
  } catch {
    read = null;
  }
  const labelFound = Boolean(read?.found) && labelStillVisible(read?.text, start.label);
  const ok = inStartWindow && labelFound;
  // The recorded label is the marker a later run reuses to skip its OCR pass. It
  // was read in this window and this window no longer shows it, so the marker is
  // stale: drop it, and the next run reads the screen instead of asserting a
  // label that is gone. Landing in another window says nothing about the label,
  // so the marker stays for a restore that may still come back to it.
  const droppedMarker = !ok && inStartWindow ? forgetStartScreen(run?.workflowId, start.window) : false;
  // The marker's status on the run, so the run card shows a restore that never
  // landed without the run log. A later check that lands overwrites it.
  if (run) run.startMarkerStatus = ok ? 'restored' : 'stale';
  const stale = `“${start.label}” is not visible in “${expectedWindow}” any more`;
  return {
    at: now(),
    ok,
    expected: { window: expectedWindow, label: start.label },
    found: {
      window: foregroundTitle,
      label: labelFound ? String(read.text || start.label) : '',
    },
    note: ok
      ? `Back on the start screen: “${start.label}” is visible in “${expectedWindow}”.`
      : !inStartWindow
        ? `the foreground is “${foregroundTitle || 'unknown'}”, not the start window “${expectedWindow}”`
        : droppedMarker
          ? `${stale}; the remembered start marker was dropped, so the next run reads this screen again`
          : stale,
  };
}

/**
 * Hand the desktop back after a live run.
 *
 * A proof that clicks a navigating control ends on whatever screen the click
 * opened. The workflow's own hand-off steps put the app back where the operator
 * expects it — a Settings screen with the pointer on the next target, for
 * example. Best-effort by design: a failed hand-off is reported in the run log
 * and never rewrites the verdict, because what the run proved is not the same
 * as what the desk looks like afterwards.
 */
export async function runHandoff(
  run,
  workflow,
  { probe = null, getTool = () => undefined, execute = executeStep, skipCheck = preStepSkip } = {}
) {
  const handoff = workflow?.handoff || null;
  const steps = Array.isArray(handoff?.steps) ? handoff.steps.filter((step) => step?.type) : [];
  if (!handoff?.enabled || !steps.length) return;
  if (probe || run.dryRun || run.shadow || run.status === 'cancelled') return;
  // The verdict is already recorded, so a client polling the run can see
  // "passed" while the desk is still being put back. The pending flag is what
  // tells a reader — and the operator — that the hand-back is not finished yet.
  run.handoffPending = true;
  run.handoff = { at: now(), ok: true, steps: [] };
  persist();
  pushLog(run, 'info', `Hand-off: returning to the hand-off screen (${steps.length} step${steps.length === 1 ? '' : 's'}).`);
  for (const raw of steps) {
    const step = {
      ...raw,
      id: raw.id || uid('handoff'),
      optional: true,
      timeoutMs: Math.max(1000, Math.min(60000, Number(raw.timeoutMs) || 20000)),
    };
    // The run loop checks a step before it acts so a re-run does not repeat an
    // effect that already exists; the hand-off used to skip that check and click
    // a lookalike heading on a screen it was already on. Same check, same
    // declared evidence (params.skipIfVisible), logged as a skip.
    let skipReason = '';
    try {
      skipReason = (await skipCheck(step, probe, run)) || '';
    } catch {
      skipReason = '';
    }
    if (skipReason) {
      run.handoff.steps.push({
        name: step.name || step.type,
        ok: true,
        skipped: true,
        output: String(skipReason).slice(0, 300),
      });
      pushLog(run, 'info', `Hand-off: skipped “${step.name || step.type}” — ${skipReason}`);
      continue;
    }
    try {
      const result = await execute(step, { live: true, runId: run.id, run, workflow, getTool });
      run.handoff.steps.push({ name: step.name || step.type, ok: true, output: String(result?.output || '').slice(0, 300) });
      pushLog(run, 'info', `Hand-off: ${result?.output || step.name || step.type}`);
    } catch (err) {
      run.handoff.ok = false;
      run.handoff.steps.push({ name: step.name || step.type, ok: false, error: String(err.message || err).slice(0, 300) });
      pushLog(run, 'warn', `Hand-off step “${step.name || step.type}” did not complete: ${err.message}`);
    }
  }
  run.handoff.finishedAt = now();
  run.handoffPending = false;
  // The steps said they ran; this says the desk is where the run began. It is
  // read-only, best-effort and separate from the verdict: a restore that landed
  // somewhere else is reported, never turned into a failed run.
  try {
    const check = await verifyHandoffReturn(run);
    if (check) {
      run.handoffReturn = check;
      if (check.ok) {
        pushLog(run, 'info', `Hand-off check: ${check.note}`);
      } else {
        pushLog(
          run,
          'warn',
          `Hand-off check failed: ${check.note}. The restore did not bring the start screen back; the run's verdict stands because the hand-off is best-effort.`
        );
      }
    }
  } catch (err) {
    pushLog(run, 'warn', `Hand-off check could not run: ${err.message}`);
  }
  persist();
}

/**
 * The controls that lead back from a screen. Only a control the end screen
 * really shows is a reverse: anything else would be a guess about a route the
 * run never walked, so it is recorded as “no reverse found” instead.
 */
const REVERSE_CONTROLS = ['Back', 'Go back', 'Back to home', 'Home', 'Close', 'Cancel', 'Done', 'Previous'];

/**
 * The click that moved the screen, if the run recorded one. A click proves it
 * changed something through its own frame audit; a click that declares the text
 * its destination shows is evidence too, because the workflow author says the
 * screen it opens is different. Skipped clicks and coordinate clicks are not:
 * one never happened, the other names no control to reverse.
 */
export function screenChangingClick(run) {
  const clicks = (run?.steps || []).filter(
    (step) =>
      ['clickElement', 'click', 'doubleClick'].includes(step.type) &&
      step.status === 'passed' &&
      String(step.params?.name || '').trim()
  );
  for (const step of clicks.slice().reverse()) {
    const changedPct = Number(step.visual?.changedPct);
    const changed = Number.isFinite(changedPct) && changedPct >= 1;
    const marker = String(step.params?.skipIfVisible || '').trim();
    if (changed || marker) return { step, changedPct: changed ? changedPct : null, marker };
  }
  return null;
}

/**
 * Draft the reverse of the run's screen-changing click when the workflow
 * declares no hand-off.
 *
 * The draft is a proposal stored on the run and shown in the run panel; nothing
 * executes until the operator accepts it, and accepting only saves it to the
 * workflow as its hand-off. The route is inferred from the screen the run left —
 * a Back/Home control — and never invented: when the end screen offers no way
 * back, the draft says so and carries no steps, because a guessed control would
 * be worse than no draft at all.
 */
export async function deriveHandoffSuggestion(run, workflow, { findControl = findUiElementByOcr } = {}) {
  if (!run || run.dryRun || run.shadow) return null;
  if (!['passed', 'failed', 'needs_review'].includes(run.status)) return null;
  const declared = Array.isArray(workflow?.handoff?.steps) ? workflow.handoff.steps.filter((step) => step?.type) : [];
  if (declared.length) return null;
  const found = screenChangingClick(run);
  if (!found) return null;
  const step = found.step;
  const rawWindow = step.params?.window ?? step.params?.title ?? step.params?.foreground;
  const window = String(typeof rawWindow === 'string' ? rawWindow : '').trim() ||
    String(step.position?.title || run.lastWindow?.title || '').trim();
  let read = null;
  if (window) {
    try {
      read = await findControl({ window, names: REVERSE_CONTROLS, timeoutMs: 8000 });
    } catch {
      read = null;
    }
  }
  const name = String(read?.found ? read.text || read.name || '' : '').trim();
  const control = name ? { name, x: Number(read.x) || null, y: Number(read.y) || null, method: String(read.method || 'OCR') } : null;
  const steps = control
    ? [
        {
          id: 'handoff_suggested_1',
          type: 'clickElement',
          name: `Reverse “${step.name}” — return via “${control.name}”`,
          params: { window, name: control.name },
          timeoutMs: 20000,
          optional: true,
        },
      ]
    : [];
  return {
    at: now(),
    stepId: step.id,
    stepName: step.name,
    window,
    marker: found.marker || '',
    screenChangedPct: found.changedPct,
    control,
    steps,
    complete: steps.length > 0,
    reason: control
      ? `The end screen in “${window}” shows “${control.name}”; clicking it is the reverse of “${step.name}”.`
      : window
        ? `No Back or Home control was found in “${window}”, so the reverse of “${step.name}” cannot be read from the end screen.`
        : `The screen-changing click “${step.name}” names no window, so its reverse cannot be read.`,
  };
}

/**
 * Did the place the action landed change, even when the whole screen did not?
 *
 * A checkbox or a small control repaints a few pixels, so the screen-wide share
 * stays at 0% and the audit would call a click that really landed a miss. The
 * box around the point the step clicked is compared on its own scale instead.
 */
function regionMovement(before, after, step, point = null) {
  const target = point ? { ...step, clickPoint: point } : step;
  const region = actionRegion(target, before);
  if (!region) return null;
  const diff = diffRegion(before, after, region);
  if (!diff.cells) return null;
  return { ...region, ...diff };
}

/**
 * Check the run's goal after one of its steps. A long run is not a black box
 * between ticks: after every step the panel can say what the goal still needs
 * and what just went wrong. Advisory — a failed check never breaks the step.
 */
function recordRunStepGoalCheck(run, workflow, step) {
  try {
    checkRunStep(run, step, { goal: run.goalSnapshot || run.goal, liveGoal: workflowGoal(workflow, run) });
    persist();
  } catch {
    // The check is advice; the step's own outcome is the record.
  }
}

/** The run's own shape for a step inserted after the plan was made. */
function asRunStep(step) {
  return {
    id: uid('stp'),
    type: step.type,
    name: step.name,
    params: { ...(step.params || {}) },
    timeoutMs: step.timeoutMs ?? null,
    optional: false,
    condition: null,
    status: 'pending',
    attempts: 0,
    repairs: [],
    startedAt: null,
    endedAt: null,
    ms: null,
    output: '',
    error: null,
    evidenceIds: [],
    appContext: null,
  };
}

/**
 * The launch prerequisite is decided when the plan is made, against the desk as
 * it was then — so a plan made while the app was open carries no launch step,
 * and the app can be gone by the time the run starts.
 *
 * This is the last look before the run touches anything: when the app the first
 * app-dependent step needs is not running now, the launch and its settle go in
 * front of that step in this run's own steps. The saved workflow is left to
 * createRun's repair, which has no probe and cannot wait on the desktop.
 */
export async function ensureRunLaunch(run, { isAppRunning: probeRunning = appIsRunning } = {}) {
  const gap = launchPrerequisite(run?.steps);
  if (!gap) return null;
  let running = false;
  try {
    running = await probeRunning(gap.hint);
  } catch {
    running = false;
  }
  if (running) return null;
  const { steps, inserted, index, hint } = withLaunchPrerequisite(run.steps, { prepare: asRunStep });
  run.steps = steps;
  pushLog(
    run,
    'info',
    `“${hint.label}” was not running when the run started, so the launch and its settle were added before step ${index + 1}.`
  );
  return { index, hint, inserted };
}

async function executeRun(runId) {
  const run = findRun(runId);
  if (!run || run.status !== 'queued') return;
  const probe = runProbes.get(run.id) || null;
  // Platform fallback at the source of truth: any run that reaches the queue
  // while no live backend is available (hosted previews, headless machines)
  // converts to simulation here — whichever path created it. But detection is
  // a prediction, not proof: the machine gets a real chance to answer before
  // the run is downgraded, and a live step that hits the guard mid-run gets
  // one workaround attempt with a fresh probe.
  if (!probe) {
    const control = liveControl();
    const refusedLive = !run.dryRun && !control.available;
    // A run can also be downgraded to simulation before it reaches the queue:
    // the API does it when detection refuses a live request and records why.
    // That refusal is still only a prediction — and a stale one may even name a
    // different OS, as when a Linux refusal is carried onto a Windows host. So
    // a downgraded run gets the same real chance to answer as a live one, and
    // continues live (through the platform's own implementation) when it does.
    const downgradedAtRequest = run.dryRun && Boolean(run.liveFallback);
    if (refusedLive || downgradedAtRequest) {
      const reason = refusedLive ? control.reason : run.liveFallback;
      const proof = await probeLiveBackend();
      if (proof.ok) {
        const wasSimulated = run.dryRun;
        if (wasSimulated && run.liveConsent !== true) {
          // The console already told the operator this run is a simulation.
          // Switching it to driving the real desktop mid-run would change what
          // they were shown without asking them, so the correction is offered
          // instead: the run stays simulated and the offer waits for an
          // explicit live start.
          run.liveOffer = {
            at: now(),
            reason: String(reason || 'no live backend'),
            detail: String(proof.detail || 'answered'),
          };
          pushLog(
            run,
            'warn',
            `The run was downgraded to simulated (“${reason}”), but the machine answers natively (${proof.detail}). It stays simulated: switching to real desktop input needs the operator's consent, and a live run can be started from this offer.`,
            null
          );
        } else {
          run.dryRun = false;
          run.liveFallback = null;
          run.liveOffer = null;
          run.detectionCorrected = true;
          pushLog(run, 'warn', wasSimulated
            ? `The run was downgraded to simulated (“${reason}”), but the machine answers natively (${proof.detail}) — initial detection was wrong. Workaround applied: the run continues live.`
            : `Detection said “${control.reason}”, but the machine answers natively (${proof.detail}); initial detection was wrong — the run continues live.`, null);
        }
      } else if (refusedLive) {
        run.dryRun = true;
        run.liveFallback = `${control.reason || 'no live backend'} (probe: ${proof.detail || 'no answer'})`;
        pushLog(run, 'warn', `Live refused on this machine (${run.liveFallback}); the run continues simulated instead.`, null);
        try {
          recordAction({ kind: 'run', action: `start-run:${run.workflowName}`, error: run.liveFallback, detail: { runId: run.id, requestedMode: 'live' } });
        } catch { /* logging never blocks the run */ }
      } else {
        pushLog(run, 'info', `Simulated run: the earlier refusal (“${reason}”) still holds (probe: ${proof.detail || 'no answer'}).`, null);
      }
    } else if (!run.dryRun && control.backend === 'linux' && !control.mobile) {
      const proof = await probeLiveBackend();
      if (!proof.ok) {
        run.dryRun = true;
        run.liveFallback = `Linux X11 display is not reachable or authorized (probe: ${proof.detail || 'no answer'}).`;
        pushLog(run, 'warn', `Live refused on this machine (${run.liveFallback}); the run continues simulated instead.`, null);
      }
    }
  }
  const repairEnabled = !run.dryRun && run.liveRepair !== false && (run.liveRepair === true || !probe);
  const capture = () => (probe?.captureScreenSignature ? probe.captureScreenSignature() : captureScreenSignature());
  const workflow = run.workflowSnapshot || db().workflows.find((w) => w.id === run.workflowId);
  run.status = 'running';
  run.startedAt = now();
  persist();
  logActivity('run', `Running "${run.workflowName}" (${run.dryRun ? 'simulated' : 'live'})`, { runId: run.id });
  // The plan was made against the desk as it was then. A probe simulates the
  // desk and cannot launch anything, so only a live run gets this last check.
  if (!probe && !run.dryRun && !run.shadow) {
    try {
      await ensureRunLaunch(run);
    } catch (err) {
      pushLog(run, 'warn', `Launch prerequisite check failed: ${err.message}`);
    }
  }
  beginRunObservation(run);
  // Where the desk is before the run touches it. Recorded before the presenter
  // opens, because the presenter takes the foreground itself; the hand-off is
  // checked against this when the run hands the desk back.
  if (!run.dryRun && !run.shadow) {
    try {
      const start = await recordStartScreen(run, workflow, { probe });
      if (start) {
        run.startScreen = start;
        persist();
        pushLog(
          run,
          'info',
          start.label
            ? `Start screen: “${start.label}” in “${start.window.title}” (${
                start.reused ? `reused from an earlier run in ${start.readMs}ms` : `read in ${start.readMs}ms`
              }); the hand-off will be checked against it.`
            : `Start screen: “${start.window.title}” shows no distinctive label, so the hand-off return cannot be asserted.`
        );
      }
    } catch (err) {
      pushLog(run, 'warn', `Start screen could not be recorded: ${err.message}`);
    }
  }
  try {
    await presenterStart(run, workflow, { probe });
  } catch (err) {
    pushLog(run, 'warn', `Presenter start failed: ${err.message}`);
  }

  const getTool = (id) => db().tools.find((t) => t.id === id);
  let failedCount = 0;
  let firstFailure = null;
  const startedAll = Date.now();
  let visualEnabled = !run.dryRun && run.visualChecks !== false;
  let lastSignature = null;
  if (visualEnabled) {
    try {
      lastSignature = await capture();
      run.visualBaseline = { hash: signatureHash(lastSignature), at: lastSignature.at };
    } catch (err) {
      visualEnabled = false;
      run.visualError = String(err.message || err).slice(0, 300);
      pushLog(run, 'warn', `Visual step audits disabled: ${run.visualError}`);
    }
  }

  const auditVisual = async (step) => {
    if (!visualEnabled || !shouldAuditVisual(step)) return;
    try {
      const after = await capture();
      if (lastSignature) {
        const delta = diffSignatures(lastSignature, after);
        // A still screen is only a miss when the place the action touched did not
        // move either: a checkbox repaints one cell and leaves the rest alone.
        const region = delta.changedPct < 1 ? regionMovement(lastSignature, after, step) : null;
        step.visual = {
          ...delta,
          ...(region && region.moved
            ? { region: { changedPct: region.changedPct, peakDelta: region.peakDelta, cells: region.cells } }
            : {}),
          beforeHash: signatureHash(lastSignature),
          afterHash: signatureHash(after),
          noVisibleChange: delta.changedPct < 1 && !region?.moved,
          at: after.at,
        };
        if (step.visual.noVisibleChange && visualChangeMatters(step)) {
          step.audit = {
            level: 'warning',
            message: `No visible screen change after “${step.name}”; verify the control landed or add a wait/assertion.`,
            at: after.at,
          };
          run.visualWarnings.push({ stepId: step.id, step: step.name, changedPct: delta.changedPct, at: after.at });
          if (run.visualWarnings.length > 80) run.visualWarnings = run.visualWarnings.slice(-80);
          pushLog(run, 'warn', step.audit.message, step.id);
        }
      }
      lastSignature = after;
    } catch (err) {
      visualEnabled = false;
      run.visualError = String(err.message || err).slice(0, 300);
      pushLog(run, 'warn', `Visual step audits disabled: ${run.visualError}`, step.id);
    }
  };

  // Repairs use the same execute + verify path as a normal attempt, so a
  // repaired step cannot report success without the window/effect/screen checks.
  const tryCandidate = async (candidate) => {
    const ctx = { live: !run.dryRun, runId: run.id, run, workflow, getTool };
    await ensureInputForeground(candidate, run, workflow, getTool, probe);
    let result = probe?.executeStep ? await probe.executeStep(candidate, ctx) : await executeStep(candidate, ctx);
    const focusClaim = await confirmLaunchFocus(candidate, result, run, probe);
    if (!focusClaim.ok) {
      const err = new Error(focusClaim.message);
      err.verification = true;
      throw err;
    }
    if (focusClaim.detail) candidate.verification = { kind: 'window', detail: focusClaim.detail, at: now() };
    const effect = await verifyStepWindow(candidate, run, probe);
    if (!effect.ok) {
      const err = new Error(effect.message);
      err.verification = true;
      throw err;
    }
    if (effect.detail && !candidate.verification) candidate.verification = { kind: 'window', detail: effect.detail, at: now() };
    const checks = await runPostChecks(candidate, ctx, probe);
    if (checks.length) {
      const checkOutput = checks.map((check) => check.output).filter(Boolean).join(' | ');
      result.output = [result.output, checkOutput].filter(Boolean).join(' | Follow-up: ');
      result.evidence = [...(result.evidence || []), ...checks.flatMap((check) => check.evidence || [])];
    }
    if (expectsScreenChange(candidate) && visualEnabled) {
      const after = await capture();
      if (lastSignature) {
        const delta = diffSignatures(lastSignature, after);
        const region = delta.changedPct < 1 ? regionMovement(lastSignature, after, candidate, result?.clickPoint) : null;
        const confirmedBy =
          delta.changedPct < 1 && !region?.moved
            ? await corroborateNoChange(candidate, buildPostCheck(candidate) ? checks : [], probe)
            : '';
        const verdict = screenChangeVerdict({ step: candidate, changedPct: delta.changedPct, confirmedBy, region });
        if (!verdict.ok) {
          const err = new Error(verdict.message);
          err.verification = true;
          throw err;
        }
        // A proof already on the step (the named window, a launch claim) stays:
        // the screen diff is evidence, not a replacement for the destination.
        if (!candidate.verification) {
          candidate.verification = {
            kind: 'screen',
            changedPct: delta.changedPct,
            ...(verdict.corroborated ? { corroborated: verdict.corroborated } : {}),
            ...(region?.moved ? { region: { changedPct: region.changedPct, peakDelta: region.peakDelta } } : {}),
            at: after.at,
          };
        }
      }
      lastSignature = after;
    }
    return result;
  };

  const attemptRepair = async (step, errorText, think = null) => {
    const failure = { signature: repairSignature(step, errorText), category: categorizeFailure({ ...step, error: errorText }) };
    // An error dialog, installer window or modal that now has focus is a
    // hindrance, not the failed action's fault. Record it so the repair agent
    // can work inside it or clear it instead of repeating the same step.
    const hindrance = await detectHindrance(probe);
    if (hindrance) {
      run.hindrance = hindrance;
      step.hindrance = hindrance;
      pushLog(
        run,
        'warn',
        `Blocked by “${hindrance.title}” (${hindrance.process || 'unknown process'}) while “${step.name}” failed; the repair looks for a way past it.`,
        step.id
      );
    }
    const advice = repairAdvice(db(), { step, failure });
    // Re-conjoin: a step with the same fingerprint already passed somewhere
    // else — hand its proven form to the agents instead of a fresh guess.
    try {
      for (const solution of similarSolutions({ step, excludeWorkflowId: workflow.id })) {
        advice.push({
          name: 'step factoring',
          kind: 'pattern',
          advice: `This exact step form already passed ${solution.successes}× in “${solution.workflowName}” (step “${solution.stepName}”, strength ${solution.strength}); adopt its params ${JSON.stringify(solution.params).slice(0, 260)} before trying a new method.`,
        });
      }
    } catch { /* factoring advice is additive, never required */ }
    if (advice.length) {
      run.repairAdvice = [...(run.repairAdvice || []), { stepId: step.id, at: now(), advice }].slice(-12);
      pushLog(
        run,
        'info',
        `Agents reviewing “${step.name}”: ${advice.map((entry) => `${entry.name}: ${entry.advice}`).join(' ')}`,
        step.id
      );
    }
    // A repair prompt must describe the screen that exists now. The previous
    // path asked the model to compare the screen but sent only the plan/error,
    // leaving it to repeat stale app and target guesses. Read one fresh desktop
    // snapshot on failure and attach the most recent reviewer labels.
    let screenObservation = null;
    if (!run.dryRun && !run.shadow && (!probe || typeof probe.readScreenContext === 'function')) {
      try {
        const screen = probe?.readScreenContext ? await probe.readScreenContext() : await readScreenContext();
        const findings = screen?.reading || currentFindings({ maxLag: 5000 });
        const labels = Array.isArray(findings?.labels)
          ? findings.labels.slice(0, 12).map((label) => String(label?.text || '').slice(0, 100)).filter(Boolean)
          : [];
        screenObservation = {
          at: now(),
          foreground: screen?.foreground || null,
          windows: Array.isArray(screen?.windows) ? screen.windows.slice(0, 20) : [],
          app: screen?.app || null,
          findings: findings || null,
          previousReviews: (run.screenReviews || []).slice(-3).map((entry) => ({
            step: entry.stepName || entry.step || '',
            status: entry.status || '',
            expected: entry.expected || entry.check || '',
            observed: entry.observed || '',
            mismatch: entry.mismatch || entry.detail || '',
          })),
        };
        step.replanObservation = {
          at: screenObservation.at,
          foreground: {
            title: String(screenObservation.foreground?.title || '').slice(0, 160),
            process: String(screenObservation.foreground?.process || '').slice(0, 100),
          },
          visibleWindows: screenObservation.windows.length,
          visionLabels: labels,
          previousReviews: screenObservation.previousReviews,
        };
        pushLog(
          run,
          'info',
          `Replan re-read: foreground is “${screenObservation.foreground?.title || 'unknown'}” (${screenObservation.foreground?.process || 'process unknown'}); ${screenObservation.windows.length} visible window(s)${labels.length ? ` and ${labels.length} reviewed control label(s)` : ''} supplied to the repair model.`,
          step.id
        );
      } catch (err) {
        screenObservation = { at: now(), error: String(err.message || err), previousReviews: (run.screenReviews || []).slice(-3) };
        pushLog(run, 'warn', `Fresh screen read for repair was unavailable: ${err.message}`, step.id);
      }
    }
    // Start the model call now so its latency overlaps the fast deterministic
    // repairs. If a deterministic method succeeds, the result is ignored.
    const aiPromise =
      run.aiReplan !== false && (!probe || typeof probe.agentAsk === 'function')
        ? agentReplan({
            run,
            workflow,
            step,
            index: run.steps.indexOf(step),
            error: errorText,
            failure,
            hindrance,
            advice,
            screenObservation,
            ask: probe?.agentAsk || null,
            database: db(),
          }).catch((err) => ({ ok: false, error: String(err.message || err), steps: [], remainingSteps: [] }))
        : null;

    const previous = run.steps[run.steps.indexOf(step) - 1];
    let prior = null;
    try {
      prior = await priorEffectState(previous, run);
    } catch (err) {
      pushLog(run, 'warn', `Backtrack check failed: ${err.message}`, step.id);
    }
    if (prior && prior.ok === false) {
      pushLog(
        run,
        'warn',
        `Backtrack: “${previous.name}” is no longer in effect (${prior.detail}). Re-establishing it before retrying “${step.name}”.`,
        step.id
      );
      const backtrack = priorRepairCandidate(previous);
      if (backtrack) {
        try {
          for (const sub of backtrack.steps) await tryCandidate(sub);
          step.repairs = [...(step.repairs || []), { method: backtrack.method, ok: true, at: now() }];
        } catch (err) {
          step.repairs = [...(step.repairs || []), { method: backtrack.method, ok: false, at: now(), error: String(err.message || err).slice(0, 240) }];
          pushLog(run, 'warn', `Backtrack repair failed: ${err.message}`, step.id);
        }
      }
    }
    // Corrections prepared while the step was still running go first: they were
    // sampled against the screen as it actually is, not reconstructed after the
    // fact. They never replace the step; a dialog they answer still leaves the
    // original action to prove itself.
    const thinkCandidates = thinkRepairCandidates({ run, step, think, settings: stepThinkSettings() });
    if (think?.gate?.length) {
      step.gate = { at: now(), decisions: think.gate };
      run.gateDecisions = [...(run.gateDecisions || []), ...think.gate.map((entry) => ({ ...entry, stepId: step.id }))].slice(-120);
      const held = think.gate.filter((entry) => entry.band === 'hold');
      if (held.length) {
        pushLog(
          run,
          'warn',
          `Approval gate held ${held.length} prepared move(s) below the 50% bar: ${held
            .map((entry) => `${entry.label || 'move'} (${Math.round((entry.confidence || 0) * 100)}%)`)
            .join(', ')}. None of them was applied.`,
          step.id
        );
      }
      // "My options are": every prepared move, best first, with the band the
      // ladder gives it, so the log says what could be done and what was chosen.
      const ranked = optionsFor({ choices: think.choices || [] });
      if (ranked.length) {
        const best = gateDecision({ confidence: ranked[0].confidence, source: 'step-think', label: ranked[0].name });
        step.whereNext = whereToNext({ position: step.position, goal: workflowGoal(workflow, run), options: ranked, decision: best });
        pushLog(
          run,
          'info',
          `Options from here: ${ranked
            .slice(0, 4)
            .map((entry) => `${entry.name} (${entry.confidence == null ? 'unscored' : `${Math.round(entry.confidence * 100)}%`})`)
            .join(', ')}; the ladder picks “${step.whereNext.next}”.`,
          step.id
        );
      }
      const waiting = think.gate.filter((entry) => entry.band === 'replan');
      if (waiting.length) {
        pushLog(
          run,
          'info',
          `Approval gate kept ${waiting.length} prepared move(s) for a replan first: ${waiting
            .map((entry) => `${entry.label || 'move'} (${Math.round((entry.confidence || 0) * 100)}%)`)
            .join(', ')}.`,
          step.id
        );
      }
    }
    if (thinkCandidates.length) {
      pushLog(
        run,
        'info',
        `Step thinking prepared ${thinkCandidates.length} correction(s) for “${step.name}”: ${thinkCandidates.map((entry) => entry.think.why).join(' | ')}`,
        step.id
      );
    }
    const candidates = [
      ...thinkCandidates,
      ...recallRepairMemory(db(), { step, failure, workflowId: run.workflowId }),
      ...repairCandidates({ step, run, workflow, goal: workflowGoal(workflow, run), error: errorText }),
    ];
    const applyRepairCandidate = async (candidate, meta = {}) => {
      // A repair may only stand in for the step when it performs the step's own
      // action. Waiting for an overlay to clear, focusing the window or pressing
      // Escape prepares the screen; it is not the click. Those run first and then
      // the step itself must still land, so a repair can never record a click
      // (and its learned point) that never happened.
      //
      // Enter or Space is such a substitute only when the named control already
      // holds the caret: the keys go wherever the focus is, and Enter on a form
      // in front is not a click on “Save”. The focused control is read once,
      // and only for a click a key press claims to replace.
      let focused = null;
      const keyStandIn =
        ['click', 'clickElement', 'doubleClick', 'rightClick'].includes(String(step.type || '')) &&
        (candidate.steps || []).some((entry) => String(entry.type || '') === 'key');
      if (keyStandIn) {
        try {
          focused = probe?.readFocusedElement ? await probe.readFocusedElement() : await readFocusedElement();
        } catch {
          focused = null;
        }
      }
      const performs = performsStepAction(step, candidate.steps, { focused });
      const replaces = Boolean(candidate.replaces) && performs;
      if (candidate.replaces && !performs) {
        pushLog(
          run,
          'warn',
          `Repair “${candidate.method}” only prepares the screen for “${step.name}”; the step runs after it and must still land.`,
          step.id
        );
      }
      let result = null;
      for (const sub of candidate.steps) result = await tryCandidate(sub);
      // A correction can dismiss the modal the run adopted as its immediate
      // target. Re-read focus after that correction and restore the parent app
      // before retrying the original input, so the old dialog title does not
      // become a stale foreground guard.
      await restoreClosedDialogTarget(run, step, probe);
      if (!replaces) result = await tryCandidate(step);
      step.repairs = [...(step.repairs || []), { method: candidate.method, ok: true, at: now(), replaces }];
      // The repair may have opened a different app than the plan named. Adopt
      // it so the presenter, fallbacks, continuation and final check describe
      // the app that actually ran (for example Calculator, not the missing window).
      try {
        await presenterAdoptApp(run, workflow, { steps: candidate.steps, method: candidate.method, step, probe });
      } catch (err) {
        pushLog(run, 'warn', `Presenter could not adopt the repaired app: ${err.message}`, step.id);
      }
      rememberRepairMemory(db(), {
        workflowId: run.workflowId,
        step,
        failure,
        method: candidate.method,
        steps: candidate.steps,
        // What is remembered is what the repair did, not what it claimed: a
        // preparation is recalled as preparation, so a saved method can never
        // report that it replaced a step it only made ready.
        replaces,
      });
      if (meta.lesson) {
        rememberAgentLesson(db(), {
          goal: workflowGoal(workflow, run),
          workflowId: run.workflowId,
          step,
          method: candidate.method,
          diagnosis: meta.ai?.diagnosis || '',
          lesson: meta.lesson,
        });
      }
      pushLog(run, 'info', `Repaired “${step.name}” via ${candidate.method}.`, step.id);
      if (candidate.method.startsWith('step-think:')) {
        recordThinkOutcome(run, step, { method: candidate.method, ok: true });
      }
      return { ok: true, result, method: candidate.method, failure };
    };

    let lastRepairError = null;
    for (const candidate of candidates.slice(0, 7)) {
      await waitWhileRunPaused(run);
      if (run.cancelRequested) return { ok: false, error: 'Repair chain cancelled by operator.', failure };
      if (candidate.method.startsWith('step-think:')) {
        const blocked = thinkBlocked(run, step, stepThinkSettings());
        if (blocked) {
          pushLog(run, 'warn', `Step thinking held back for “${step.name}”: ${blocked}.`, step.id);
          continue;
        }
      }
      try {
        return await applyRepairCandidate(candidate);
      } catch (err) {
        lastRepairError = err.message || String(err);
        step.repairs = [
          ...(step.repairs || []),
          { method: candidate.method, ok: false, at: now(), error: String(lastRepairError).slice(0, 240) },
        ];
        pushLog(run, 'warn', `Repair “${candidate.method}” failed: ${lastRepairError}`, step.id);
        if (candidate.method.startsWith('step-think:')) {
          const outcome = recordThinkOutcome(run, step, { method: candidate.method, ok: false, error: lastRepairError });
          if (outcome.blocked) {
            pushLog(run, 'warn', `Step thinking stopped for “${step.name}”: ${outcome.blocked}.`, step.id);
          }
        }
      }
    }

    // One model call can either replace the step or rewrite the remainder of
    // the plan. It runs only after the fast deterministic methods are exhausted.
    if (aiPromise) {
      const ai = await aiPromise;
      if (ai?.error) {
        pushLog(run, 'warn', `AI repair unavailable: ${ai.error}`, step.id);
      }
      if (ai && !ai.steps?.length && !ai.remainingSteps?.length && (ai.method || ai.diagnosis)) {
        const brief = {
          at: now(),
          diagnosis: ai.diagnosis,
          method: ai.method,
          confidence: ai.confidence,
          replacesStep: ai.replacesStep,
          steps: [],
          remaining: [],
        };
        step.agentReplan = brief;
        run.agentReplans = [...(run.agentReplans || []), { stepId: step.id, step: step.name, ...brief }].slice(-12);
        pushLog(run, 'warn', `AI repair found no executable step for “${step.name}”${ai.diagnosis ? `: ${ai.diagnosis}` : ''}`, step.id);
      }
      if (ai && (ai.steps?.length || ai.remainingSteps?.length)) {
        const brief = {
          at: now(),
          diagnosis: ai.diagnosis,
          method: ai.method,
          confidence: ai.confidence,
          replacesStep: ai.replacesStep,
          steps: (ai.steps || []).map((entry) => `${entry.type}: ${entry.name}`),
          remaining: (ai.remainingSteps || []).map((entry) => `${entry.type}: ${entry.name}`),
        };
        step.agentReplan = brief;
        run.agentReplans = [...(run.agentReplans || []), { stepId: step.id, step: step.name, ...brief }].slice(-12);
        pushLog(
          run,
          'info',
          `AI repair for “${step.name}”: ${ai.method}${ai.diagnosis ? ` — ${ai.diagnosis}` : ''}${
            ai.steps?.length ? ` (${ai.steps.length} replacement step(s))` : ''
          }${ai.remainingSteps?.length ? ` (${ai.remainingSteps.length} remaining step(s) replanned)` : ''}`,
          step.id
        );
        if (ai.steps?.length) {
          try {
            const applied = await applyRepairCandidate(
              { method: `AI replan: ${ai.method}`, steps: ai.steps, replaces: ai.replacesStep },
              { lesson: ai.remember, ai }
            );
            return { ...applied, aiMethod: ai.method };
          } catch (err) {
            lastRepairError = err.message || String(err);
            step.repairs = [
              ...(step.repairs || []),
              { method: `AI replan: ${ai.method}`, ok: false, at: now(), error: String(lastRepairError).slice(0, 240) },
            ];
            pushLog(run, 'warn', `AI repair “${ai.method}” failed: ${lastRepairError}`, step.id);
          }
        }
        if (ai.remainingSteps?.length) {
          run.replanLesson = ai.remember || '';
          return { ok: false, error: lastRepairError, failure, remainingSteps: ai.remainingSteps, ai };
        }
      }
    }
    return { ok: false, error: lastRepairError, failure };
  };

  for (let stepIndex = 0; stepIndex < run.steps.length; stepIndex++) {
    let step = run.steps[stepIndex];
    await waitWhileRunPaused(run);
    if (run.cancelRequested) {
      step.status = step.status === 'pending' ? 'skipped' : step.status;
      continue;
    }
    if (run.skipRequested) {
      run.skipRequested = false;
      step.status = 'skipped';
      step.output = 'Skipped by operator before it ran.';
      pushLog(run, 'warn', `Skipped step "${step.name}" by operator.`, step.id);
      persist();
      continue;
    }
    if (step.status === 'passed' && step.carriedFrom) {
      pushLog(run, 'info', `Passed through “${step.name}” — it already completed in ${step.carriedFrom.runId || 'the previous attempt'}.`, step.id);
      continue;
    }
    // The window is read here, at the moment this step is about to run: if its
    // control is not on screen and a later click's control is, that click takes
    // this slot. A background timer could never win this race — a focus→click
    // pair finishes faster than one OCR read.
    //
    // A probe stands in for the desktop, so its reader must stand in too: without
    // `readMonitorLabels` the check is skipped exactly as before, and with it a
    // test can exercise this call without touching a real screen.
    const reorderRead = typeof probe?.readMonitorLabels === 'function' ? probe.readMonitorLabels : null;
    if (!run.dryRun && step.status === 'pending' && (!probe || reorderRead)) {
      try {
        const moved = await reorderBeforeStep(run, step, {
          read: reorderRead,
          log: (message) => pushLog(run, 'info', message, step.id),
        });
        if (moved) step = run.steps[stepIndex];
      } catch (err) {
        pushLog(run, 'warn', `Screen check could not reorder the remaining steps: ${err.message}`, step.id);
      }
    }
    const conditionMet = stepConditionMet(step, run);
    const decision = await deliberateStep({
      step,
      index: run.steps.indexOf(step),
      run,
      workflow,
      live: !run.dryRun,
      conditionMet,
    });
    step.deliberation = decision;
    if (decision.action === 'skip') {
      step.status = 'skipped';
      step.output = `Skipped by step check: ${decision.reason}`;
      recordLedger(run, step);
      recordRunStepGoalCheck(run, workflow, step);
      pushLog(run, 'info', `Step check skipped "${step.name}": ${decision.reason}`, step.id);
      persist();
      continue;
    }
    if (!conditionMet) {
      step.status = 'skipped';
      step.output = 'Skipped: new chat was not requested.';
      recordLedger(run, step);
      recordRunStepGoalCheck(run, workflow, step);
      pushLog(run, 'info', `Skipped "${step.name}": condition not met.`, step.id);
      persist();
      continue;
    }
    if (decision.reason && step.condition === 'newChat') {
      pushLog(run, 'info', `Step check for "${step.name}": ${decision.reason}${decision.observation ? ` ${decision.observation}` : ''}`, step.id);
    }
    if (!run.dryRun) {
      try {
        await awaitUserSettle(step, run, probe);
      } catch (err) {
        pushLog(run, 'warn', `Presence hold failed: ${err.message}`, step.id);
      }
      // The pointer is aimed at the control this step names while the step is
      // being prepared. It hovers, never clicks, and it stands still while the
      // operator is still using the mouse or keyboard.
      if (!probe) {
        const aimStartedAt = Date.now();
        const aimResult = await aimWithin(
          aimBeforeStep(run, step, { workflow, log: (message) => pushLog(run, 'info', message), stepId: step.id }),
          { log: (message) => pushLog(run, 'info', message, step.id) }
        );
        // What the step waited for the pointer is a fact about the step, so the
        // cost is visible instead of hiding inside the step's own duration.
        const aimMs = Date.now() - aimStartedAt;
        if (aimResult?.point || aimMs >= 5) step.aimMs = aimMs;
      }
      try {
        const context = await applyStepContext(step, run, workflow, probe);
        if (context?.skipReason) {
          step.status = 'skipped';
          step.output = context.skipReason;
          // A skipped focus still names the window this run means to work in.
          rememberWindow(run, step);
          recordLedger(run, step);
      recordRunStepGoalCheck(run, workflow, step);
          pushLog(run, 'info', `Skipped "${step.name}": ${context.skipReason}`, step.id);
          persist();
          continue;
        }
      } catch (err) {
        pushLog(run, 'warn', `State check failed: ${err.message}`, step.id);
      }
      try {
        const skipReason = await preStepSkip(step, probe, run);
        if (skipReason) {
          step.status = 'skipped';
          step.output = skipReason;
          rememberWindow(run, step);
          recordLedger(run, step);
      recordRunStepGoalCheck(run, workflow, step);
          pushLog(run, 'info', `Skipped "${step.name}": ${skipReason}`, step.id);
          persist();
          continue;
        }
      } catch (err) {
        pushLog(run, 'warn', `Pre-step window check failed: ${err.message}`, step.id);
      }
      // A launch that only re-raised an already-open document is not a new
      // window: typing into it would overwrite the operator's own work.
      if (['type', 'key', 'clipboard'].includes(step.type) && !String(step.params?.foreground || '').trim()) {
        const adopted = [...(run.steps || [])].reverse().find((entry) => entry.launch?.adopted);
        if (adopted) {
          step.status = 'skipped';
          step.output = `Skipped: “${adopted.launch.target}” was already showing the saved document “${adopted.launch.after}”, so the launch opened no new window; ${step.type} would have landed in that file.`;
          recordLedger(run, step);
      recordRunStepGoalCheck(run, workflow, step);
          pushLog(run, 'warn', step.output, step.id);
          persist();
          continue;
        }
      }
      deriveFocusTarget(step, run);
      deriveTypingGuard(step, run);
      // After inheritance a typing step still without a window has no destination
      // this run can name, and "whatever is in front" is how it typed into an
      // unrelated text area. Nothing is sent; the console asks for a window.
      if (['type', 'key', 'clipboard'].includes(step.type) && !String(step.params?.foreground || '').trim()) {
        step.status = 'skipped';
        step.output = `Skipped: no window was named or opened before “${step.name}”, so the keystrokes were not sent anywhere. Add a focusWindow step or set the step's foreground window.`;
        recordLedger(run, step);
      recordRunStepGoalCheck(run, workflow, step);
        pushLog(run, 'warn', step.output, step.id);
        // Read the screen once: if the app the goal meant is already there, the
        // step the plan forgot is added and this input is tried again after it.
        await readPageToUnblock(run, step, workflow, step.output, probe);
        persist();
        continue;
      }
      // A control that is still sliding will not be where the click lands. Wait
      // for the screen to settle first, bounded so a video or a spinner cannot
      // hold the step.
      // A probe is a desktop-free test adapter and brings its own reads, so the
      // wait only applies to a real desktop.
      if (!probe && visualEnabled && INPUT_STEPS.has(step.type)) {
        try {
          const settled = await waitUntilStill({ capture, seed: lastSignature, timeoutMs: 1200, settleMs: 180 });
          step.stillness = { at: now(), ...settled };
          if (!settled.still) {
            pushLog(run, 'warn', `The screen was still changing after ${settled.waitedMs}ms; “${step.name}” acts on the latest frame.`, step.id);
          } else if (settled.waitedMs > 0) {
            pushLog(run, 'info', `Waited ${settled.waitedMs}ms for the screen to settle before “${step.name}”.`, step.id);
          }
        } catch (err) {
          pushLog(run, 'warn', `Stillness check skipped: ${err.message}`, step.id);
        }
      }
      // The reference frame a passing run left behind answers "is this still the
      // screen that worked", for the price of comparing two small hashes.
      const savedReference = (workflow?.steps || []).find((entry) => entry.id === step.id)?.reference || null;
      if (lastSignature && savedReference?.hash) {
        step.referenceMatch = referenceCompare({ now: { hash: signatureHash(lastSignature) }, reference: savedReference });
        if (step.referenceMatch.matches === false) {
          pushLog(run, 'info', `“${step.name}” starts on a different screen than the last passing run (${step.referenceMatch.detail}).`, step.id);
        }
      }
      await perceiveStep(step, run, workflow, getTool, probe);
      if (step.perception?.guardFailed) {
        pushLog(run, 'warn', `Foreground perception was inconclusive for “${step.name}”; the action-time gate will verify it again before any input.`, step.id);
      }
      // The firewall gate: the last thing that happens before a step acts.
      // Deny skips with the reason; review offers the step as a decision.
      const verdict = firewallCheck(step, run);
      if (verdict.verdict === 'deny') {
        step.status = 'skipped';
        step.output = `Firewall denied: ${verdict.reason}`;
        step.firewall = verdict;
        recordLedger(run, step);
      recordRunStepGoalCheck(run, workflow, step);
        pushLog(run, 'error', `Firewall denied “${step.name}” (${verdict.ruleName}): ${verdict.reason}`, step.id);
        recordAction({ kind: 'firewall', action: `deny:${step.type}`, error: verdict.reason, detail: { runId: run.id, step: step.name, rule: verdict.ruleName } });
        persist();
        continue;
      }
      if (verdict.verdict === 'review') {
        step.status = 'skipped';
        step.output = `Firewall held for review: ${verdict.reason}`;
        step.firewall = verdict;
        recordLedger(run, step);
      recordRunStepGoalCheck(run, workflow, step);
        pushLog(run, 'warn', `Firewall held “${step.name}” for review: ${verdict.reason}`, step.id);
        try {
          addNote({ by: 'firewall', tags: ['must-check', 'firewall'], text: `Review needed on “${run.workflowName}” step “${step.name}” (${step.type}): ${verdict.reason}` });
        } catch { /* notes never break the run */ }
        persist();
        continue;
      }
    }
    try {
      await presenterBeginStep(run, workflow, step, { probe });
    } catch (err) {
      pushLog(run, 'warn', `Presenter step start failed: ${err.message}`, step.id);
    }
    step.status = 'running';
    step.startedAt = now();
    step.timings = { prepareMs: 0, actionMs: 0, verificationMs: 0, recoveryMs: 0 };
    run.currentStepId = step.id;
    recordLedger(run, step);
    recordRunStepGoalCheck(run, workflow, step);
    persist();
    pushLog(run, 'info', `Step ${step.name} (${step.type})`, step.id);
    let maxAttempts = run.policy?.onFailure === 'retry' ? Math.max(1, Number(run.policy.maxRetries || 0) + 1) : 1;
    let lastError = null;
    let verificationFailure = false;
    let succeeded = false;
    let result = null;
    let repairResult = null;
    let skipped = false;
    let unverified = null;
    let cancelled = false;
    let thinkLoop = null;
    let think = null;

    // Thinking starts with the step, not after it fails: the loop reads the
    // desktop while the action runs, samples its candidate continuations, and
    // keeps the record on the step. It is read-only; only the repair chain acts.
    if (!run.dryRun && !run.shadow) {
      try {
        const config = stepThinkSettings();
        const canObserve = !probe || typeof probe.readThinkObservation === 'function';
        if (config.enabled && canObserve) {
          thinkLoop = beginStepThink(run, step, {
            workflow,
            probe,
            settings: config,
            ask: probe?.agentAsk || null,
            onNote: (message) => pushLog(run, 'info', `Thinking: ${message}`, step.id),
            // The prepared move is where the pointer belongs: aiming at it is
            // how thinking becomes visible on the desktop instead of in a log.
            onAim: (choice) => {
              const target = aimTargetForChoice(choice);
              if (target) {
                trackRunBackgroundTask(
                  run.id,
                  aimAt(run, target, { log: (message) => pushLog(run, 'info', message) })
                );
              }
            },
          });
          // Operator input while this step runs asks it to look again now.
          registerActiveStep(run, step, () => operatorReview(run, step, probe, thinkLoop));
        }
      } catch (err) {
        pushLog(run, 'warn', `Step thinking did not start: ${err.message}`, step.id);
      }
    }

    if (step.type === 'wait') {
      step.attempts = 1;
      step.timings.prepareMs = Math.max(0, Date.now() - new Date(step.startedAt).getTime());
      const actionStartedAt = Date.now();
      const requestedWait = Math.min(600000, Math.max(0, Number(step.params?.ms || 0)));
      const waitMs = run.dryRun ? Math.min(3000, requestedWait) : requestedWait;
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await waitWhileRunPaused(run);
        if (run.cancelRequested) {
          cancelled = true;
          break;
        }
        if (run.skipRequested) {
          run.skipRequested = false;
          skipped = true;
          break;
        }
        await sleep(Math.min(250, Math.max(0, deadline - Date.now())));
      }
      step.timings.actionMs = Date.now() - actionStartedAt;
      if (!cancelled && !skipped) {
        succeeded = true;
        result = { output: `Waited ${waitMs}ms (operator-controllable).`, evidence: [] };
      }
    } else {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        await waitWhileRunPaused(run);
        if (run.cancelRequested) {
          cancelled = true;
          break;
        }
        step.attempts = attempt;
        if (attempt === 1) {
          step.timings.prepareMs = Math.max(0, Date.now() - new Date(step.startedAt).getTime());
        }
        const actionStartedAt = Date.now();
        let verificationStartedAt = null;
        // Remember when this run last sent input itself: its own clicks reset
        // the idle timer, and the pointer-aim guard must not read them as the
        // operator working.
        if (INPUT_STEPS.has(step.type)) run.lastActionAt = Date.now();
        try {
          const ctx = {
            live: !run.dryRun,
            runId: run.id,
            run,
            workflow,
            getTool,
          };
          await ensureInputForeground(step, run, workflow, getTool, probe);
          result = probe?.executeStep ? await probe.executeStep(step, ctx) : await executeStep(step, ctx);
          step.timings.actionMs += Date.now() - actionStartedAt;
          verificationStartedAt = Date.now();
          if (INPUT_STEPS.has(step.type)) run.lastActionEndAt = Date.now();
          const focusClaim = await confirmLaunchFocus(step, result, run, probe);
          if (!focusClaim.ok) {
            const err = new Error(focusClaim.message);
            err.verification = true;
            throw err;
          }
          if (focusClaim.detail) step.verification = { kind: 'window', detail: focusClaim.detail, at: now() };
          const effect = await verifyStepWindow(step, run, probe);
          if (!effect.ok) {
            const err = new Error(effect.message);
            err.verification = true;
            throw err;
          }
          if (effect.detail && !step.verification) step.verification = { kind: 'window', detail: effect.detail, at: now() };
          // A typing step that names its window proves the destination directly:
          // the focused element is sitting in exactly the window the step named.
          const destination = String(step.params?.foreground || '').trim();
          if (!step.verification && destination && ['type', 'key', 'clipboard'].includes(step.type)) {
            try {
              const focused = probe?.readFocusedElement ? await probe.readFocusedElement() : await readFocusedElement();
              const focusedWindow = String(focused?.window || '').trim();
              if (focused?.found !== false && focusedWindow.toLowerCase() === destination.toLowerCase()) {
                step.verification = { kind: 'window', detail: `${destination} is the focused window; the destination is proven, not guessed`, at: now() };
              }
            } catch {
              // No focused element to consult; the screen diff remains the proof.
            }
          }
          const checks = await runPostChecks(step, ctx, probe);
          // Review the step's own expectation against the screen before the next
          // action is planned from it; an open dialog here shapes what comes next.
          if (!probe || typeof probe.readScreenContext === 'function') {
            try {
              const screen = probe?.readScreenContext ? await probe.readScreenContext() : await readScreenContext();
              const review = reviewPrevious({ previous: step, screen });
              if (review) {
                step.review = review;
                if (review.dialogOpen) {
                  pushLog(run, 'info', `Continuation: “${step.name}” left a ${review.dialogKind} dialog open (${review.observed}).`, step.id);
                  // The dialog just opened on this run's own action: make it the
                  // window the next step types into and keys go to.
                  adoptDialogTarget(run, screen, step);
                } else {
                  refreshWindowTitle(run, screen, step);
                }
                if (review.matches === false) {
                  pushLog(run, 'warn', `Continuation review: ${review.revisit}`, step.id);
                }
              }
            } catch (err) {
              pushLog(run, 'warn', `Continuation review failed: ${err.message}`, step.id);
            }
          }
          if (checks.length) {
            const checkOutput = checks.map((check) => check.output).filter(Boolean).join(' | ');
            result.output = [result.output, checkOutput].filter(Boolean).join(' | Follow-up: ');
            result.evidence = [...(result.evidence || []), ...checks.flatMap((check) => check.evidence || [])];
            pushLog(run, 'info', `Follow-up check passed for "${step.name}"${checkOutput ? `: ${checkOutput}` : ''}`, step.id);
          }
          if (expectsScreenChange(step) && visualEnabled) {
            let after = await capture();
            if (lastSignature) {
              let delta = diffSignatures(lastSignature, after);
              // Submitting a prompt or form can succeed before the app paints
              // its response. Re-sample Enter/Return briefly when the first
              // frame is unchanged so asynchronous UIs are not marked failed
              // between the keypress and their visible update.
              const pressedKeys = (Array.isArray(step.params?.keys) ? step.params.keys : [step.params?.keys])
                .map((key) => String(key ?? '').toLowerCase());
              const submitted = step.type === 'key' && pressedKeys.some((key) => /(?:\{\s*)?(?:enter|return)(?:\s*\})?/.test(key));
              const configuredSettle = Number(step.params?.screenSettleMs);
              const settleMs = submitted
                ? Math.max(0, Math.min(12000, Number.isFinite(configuredSettle) ? configuredSettle : 2500))
                : 0;
              const settleUntil = Date.now() + settleMs;
              while (delta.changedPct < 1 && Date.now() < settleUntil) {
                await sleep(Math.min(250, settleUntil - Date.now()));
                after = await capture();
                delta = diffSignatures(lastSignature, after);
              }
              const region = delta.changedPct < 1 ? regionMovement(lastSignature, after, step, result?.clickPoint) : null;
              const confirmedBy =
                delta.changedPct < 1 && !region?.moved
                  ? await corroborateNoChange(step, buildPostCheck(step) ? checks : [], probe)
                  : '';
              const verdict = screenChangeVerdict({ step, changedPct: delta.changedPct, confirmedBy, region });
              if (!verdict.ok) {
                const err = new Error(verdict.message);
                err.verification = true;
                throw err;
              }
              // A proof already on the step (the named window, a launch claim)
              // stays: the screen diff is evidence, not a replacement.
              if (!step.verification) {
                step.verification = {
                  kind: 'screen',
                  changedPct: delta.changedPct,
                  ...(verdict.corroborated ? { corroborated: verdict.corroborated } : {}),
                  ...(region?.moved ? { region: { changedPct: region.changedPct, peakDelta: region.peakDelta } } : {}),
                  at: after.at,
                };
              }
              if (verdict.corroborated) {
                pushLog(run, 'info', `No visible change after "${step.name}"; confirmed because ${verdict.corroborated}.`, step.id);
              }
            }
            lastSignature = after;
          }
          verificationFailure = false;
          succeeded = true;
          step.timings.verificationMs += Date.now() - verificationStartedAt;
          verificationStartedAt = null;
          break;
        } catch (err) {
          if (verificationStartedAt == null) step.timings.actionMs += Date.now() - actionStartedAt;
          else step.timings.verificationMs += Date.now() - verificationStartedAt;
          lastError = err.message || String(err);
          verificationFailure = Boolean(err.verification);
          if (err.appContext) step.appContext = err.appContext;
          for (const ev of err.evidence || []) {
            if (!ev?.path || run.evidence.some((item) => item.path === ev.path)) continue;
            const evidence = {
              id: uid('evd'),
              kind: ev.kind || 'screenshot',
              caption: ev.caption || 'Failed step evidence',
              path: ev.path,
              simulated: Boolean(ev.simulated),
              width: ev.width || null,
              height: ev.height || null,
              stepId: step.id,
              createdAt: now(),
            };
            run.evidence.push(evidence);
            step.evidenceIds.push(evidence.id);
          }
          pushLog(run, 'warn', `Attempt ${attempt}/${maxAttempts} failed: ${lastError}`, step.id);
          // The platform workaround: a refusal that names the platform may be
          // detection being wrong, not the step being impossible. Prove it with
          // a real action once per run; if the machine answers natively, grant
          // one more attempt and continue live.
          if (!run.dryRun && !run.liveWorkaroundTried && isPlatformRefusal(lastError)) {
            run.liveWorkaroundTried = true;
            const proof = await probeLiveBackend();
            if (proof.ok) {
              run.detectionCorrected = true;
              maxAttempts += 1;
              pushLog(run, 'warn', `Step hit a platform guard (“${String(lastError).slice(0, 120)}”), but the machine answers natively (${proof.detail}) — initial detection was wrong. Workaround applied: one more live attempt.`, step.id);
              continue;
            }
            pushLog(run, 'info', `Platform guard confirmed by probe (${proof.detail || 'no answer'}); the refusal stands.`, step.id);
          }
          // A screen check that never ran is an evidence gap, not a contradiction:
          // the frame was not read, so the step is recorded as unverified instead
          // of failed, and the repair chain is not spent on a step nothing
          // contradicted.
          if (err.unreadable && !run.cancelRequested) {
            unverified = lastError;
            break;
          }
          if (attempt < maxAttempts && !run.cancelRequested) {
            const pause = Math.max(0, Number(run.policy?.pauseBeforeRetryMs || 0));
            await waitBeforeRetry(run, pause ? Math.min(pause, 10000) : 300);
          }
        }
      }
      // Monitor reflex: a coordinate step that landed on a different screen
      // than the window it drives is visible here instead of mysterious.
      if (succeeded && !run.dryRun) {
        try {
          const monitor = await checkStepMonitor(step, run);
          if (monitor?.kind === 'mismatch') {
            pushLog(run, 'warn', `Monitor note: ${step.monitorNote}`, step.id);
          }
        } catch { /* the reflex never fails a passed step */ }
      }
      if (succeeded && step.type === 'launchApp' && !probe) {
        // A launch that only re-raised a window already on the desktop did not
        // open the window the flow asked for. Remembering that lets a later
        // typing step refuse to write into the operator’s existing document.
        const target = String(step.params?.target || step.params?.title || step.params?.app || '').trim();
        const windowsBefore = step.context?.state?.windows || [];
        const after = (await readForegroundWindow().catch(() => null))?.title || '';
        step.launch = {
          target,
          before: windowsBefore.slice(0, 8),
          after,
          adopted:
            windowsBefore.length > 0 &&
            !launchProducedNewWindow({ windows: windowsBefore, after }) &&
            looksLikeSavedDocument(after),
        };
        if (step.launch.adopted) {
          pushLog(
            run,
            'warn',
            `“${target}” was already showing the saved document “${after}”; the launch opened no new window, so typing will not touch that file.`,

            step.id
          );
        }
      }
      if (thinkLoop) think = await thinkLoop.stop();
      if (think?.overseer) {
        pushLog(
          run,
          'info',
          `Overseer: ${think.overseer.decision} — ${think.overseer.recommend}${think.overseer.why ? ` (${think.overseer.why})` : ''}`,
          step.id
        );
      }
      if (run.cancelRequested && !succeeded) cancelled = true;
      // A required data gate cannot be replaced by an AI repair step, because
      // a replacement may omit the original read's freshness/content checks.
      if (!succeeded && !cancelled && !skipped && !unverified && repairEnabled && step.params?.stopRunOnFailure !== true) {
        step.repairStartedAt = now();
        const recoveryStartedAt = Date.now();
        repairResult = await attemptRepair(step, lastError, think);
        step.timings.recoveryMs += Date.now() - recoveryStartedAt;
        if (repairResult.ok) {
          succeeded = true;
          result = repairResult.result;
          step.repairedBy = repairResult.method;
          step.repairSummary = `Recovered via ${repairResult.method}`;
          pushLog(run, 'info', `Step “${step.name}” recovered; continuing with the workflow.`, step.id);
        } else if (repairResult.error) {
          lastError = `${lastError ? `${lastError} | ` : ''}repair chain exhausted: ${repairResult.error}`;
        }
      }
    }

    clearActiveStep(run.id);
    step.endedAt = now();
    step.ms = runnerMs(step.startedAt, step.endedAt);
    step.timings.totalMs = step.ms;
    if (!cancelled && !skipped && !unverified) await auditVisual(step);
    recordLedger(run, step);
    recordRunStepGoalCheck(run, workflow, step);

    if (cancelled) {
      step.status = 'skipped';
      step.output = 'Cancelled before completion.';
      break;
    }
    if (skipped) {
      step.status = 'skipped';
      step.output = 'Skipped by operator during the wait.';
      pushLog(run, 'warn', `Skipped wait "${step.name}" by operator.`, step.id);
      persist();
      continue;
    }
    if (unverified) {
      step.status = 'skipped';
      step.output = `Unverified: ${unverified}`;
      step.unverified = true;
      run.unverifiedSteps = [
        ...(run.unverifiedSteps || []),
        { id: step.id, name: step.name, type: step.type, reason: unverified, at: now() },
      ].slice(-20);
      pushLog(run, 'warn', `“${step.name}” could not be verified: ${unverified}. It is recorded as unverified, not passed.`, step.id);
      persist();
      continue;
    }
    if (result?.skipped) {
      step.status = 'skipped';
      step.output = result.output || 'Skipped.';
      pushLog(run, 'warn', `Step "${step.name}" skipped: ${step.output}`, step.id);
      // The plan wanted input but no window was open. Look at the screen once
      // and add the step that makes it usable, then retry this one.
      await readPageToUnblock(run, step, workflow, step.output, probe);
      persist();
      continue;
    }

    if (succeeded) {
      step.output = result?.output || '';
      // Where the click really landed belongs on the run's own step record, not
      // only in the sentence the step wrote: the run then shows the point and how
      // it was found (UIA, preview, vision 81%, coordinates) as data.
      if (result?.clickPoint) step.clickPoint = result.clickPoint;
      step.locateNote = result?.locateNote || '';
      if (!run.shadow) {
        // Where the window stood when this point was learned, so the next aim
        // can tell whether the point still means anything.
        const pointWindow = String(
          step.params?.window ||
            (typeof step.params?.foreground === 'string' ? step.params.foreground : '') ||
            step.params?.title ||
            run.lastWindow?.title ||
            ''
        ).trim();
        let pointRect = null;
        // A probe stands in for the desktop in tests; nothing there should spawn
        // a window query. A point stored without a rect is simply not trusted.
        if (pointWindow && !probe) {
          try {
            const read = await readWindowRect(pointWindow);
            pointRect = read?.found ? read : null;
          } catch {
            pointRect = null;
          }
        }
        rememberClickPoint(workflow, { ...step, clickPoint: result?.clickPoint || step.clickPoint }, { windowRect: pointRect });
      }
      if (!run.shadow) rememberStepReference(workflow, step);
      if (result?.judgement) step.judgement = result.judgement;
      step.completion = completionFor(step, { ...(result || {}), output: step.output });
      // A simulated run reads no desktop and performed no input, so nothing on
      // the desk can answer these checks: queueing them would poll the real
      // desktop for a window the run never touched, and never settle.
      if (step.completion.pending.length && (run.dryRun || run.shadow)) {
        pushLog(
          run,
          'info',
          `“${step.name}” was simulated: ${step.completion.reason}. Its check (${step.completion.pending.join(', ')}) is left to a live run.`,
          step.id
        );
      } else if (step.completion.pending.length) {
        run.pendingVerification = [
          ...(run.pendingVerification || []).filter((entry) => entry.stepId !== step.id),
          {
            stepId: step.id,
            stepName: step.name,
            type: step.type,
            checks: step.completion.pending,
            target: String(step.params?.title || step.params?.target || step.params?.path || step.params?.filename || ''),
            mode: String(step.params?.mode || 'present').toLowerCase() === 'absent' ? 'absent' : 'present',
            at: now(),
          },
        ];
        pushLog(
          run,
          'info',
          `“${step.name}” succeeded but is not finished: ${step.completion.reason}. Silent checks queued: ${step.completion.pending.join(', ')}.`,
          step.id
        );
      }
      if (result?.appContext) step.appContext = result.appContext;
      for (const ev of result?.evidence || []) {
        const evidence = {
          id: uid('evd'),
          kind: ev.kind,
          caption: ev.caption,
          path: ev.path,
          simulated: ev.simulated,
          width: ev.width || null,
          height: ev.height || null,
          stepId: step.id,
          createdAt: now(),
        };
        run.evidence.push(evidence);
        step.evidenceIds.push(evidence.id);
      }
      try {
        await presenterAfterStep(run, workflow, step, { ok: true, probe });
      } catch (err) {
        pushLog(run, 'warn', `Presenter verification failed: ${err.message}`, step.id);
      }
      step.status = 'passed';
      // The stream already holds the desktop, so a step that ran while it was
      // watching carries that frame: later review reads the picture this step
      // produced instead of taking another look at a screen that has moved on.
      if (stepFrameSource) {
        try {
          const liveFrame = stepFrameSource();
          if (liveFrame) step.visionFrame = liveFrame;
        } catch {
          // No stream, no reference; a step is not failed by an absent observer.
        }
      }
      rememberWindow(run, step);
      // A screenshot is taken after every action, automatically, so the review
      // is evidence in the run instead of a button the operator has to press.
      // The frame is taken now, with the step, and judged while the next step
      // runs: a slow model must not park the run between two actions.
      const reviewed = await startScreenReview(run, step, workflow, probe);
      // The review judges the frame against the step; the read asks what the
      // frame actually is and which action the goal implies next. Both reuse
      // the frame taken with the step instead of a second look at a later one.
      await readPageAfterStep(run, step, workflow, probe, reviewed?.frame || null);
      recordLedger(run, step);
      recordRunStepGoalCheck(run, workflow, step);
    } else {
      step.status = 'failed';
      step.error = lastError || 'Step failed';
      if (verificationFailure) {
        step.verificationFailed = true;
        run.effectFailures = (run.effectFailures || 0) + 1;
      }
      failedCount++;
      if (!firstFailure) firstFailure = step;
      pushLog(run, 'error', `Step "${step.name}" failed: ${step.error}`, step.id);
      if (run.policy?.captureScreenshot) await captureFailureEvidence(run, step, workflow);
      try {
        await presenterFailStep(run, workflow, step, step.error, { probe });
      } catch (err) {
        pushLog(run, 'warn', `Presenter failure update failed: ${err.message}`, step.id);
      }
      recordRunStepGoalCheck(run, workflow, step);

      // Data gates such as a fresh clipboard read can mark later output as
      // untrustworthy. Do not let autonomous repair or keep-running save an
      // old variable after one of these steps fails.
      if (step.params?.stopRunOnFailure === true) {
        for (const rest of run.steps.slice(run.steps.indexOf(step) + 1)) {
          if (rest.status !== 'pending') continue;
          rest.status = 'skipped';
          rest.output = `Skipped because required step “${step.name}” failed.`;
          recordLedger(run, rest);
        }
        pushLog(run, 'error', `Run stopped because required step “${step.name}” failed.`, step.id);
        persist();
        break;
      }

      // When the step itself cannot be repaired, replace the whole remainder
      // from the current screen. Action steps become superseded (the goal may
      // still be reached), but failed verification stays failed so a pass is
      // never manufactured by rewriting around it.
      if (
        repairResult?.remainingSteps?.length &&
        run.aiReplan !== false &&
        Number(run.replanCount || 0) <
          Math.max(0, Number(run.policy?.maxReplans ?? stepThinkSettings().maxReplans ?? 2))
      ) {
        const at = run.steps.indexOf(step);
        const tail = at >= 0 ? run.steps.slice(at + 1) : [];
        if (at >= 0 && tail.length) {
          const replacement = repairResult.remainingSteps.map((entry) => ({
            ...entry,
            id: entry.id || uid('stp'),
            status: 'pending',
            attempts: 0,
            repairs: [],
            startedAt: null,
            endedAt: null,
            ms: null,
            output: '',
            error: null,
            evidenceIds: [],
            appContext: null,
          }));
          run.steps.splice(at + 1, tail.length, ...replacement);
          run.replanCount = Number(run.replanCount || 0) + 1;
          run.replannedAfterFailure = true;
          const supersede = !['expect', 'verifyScreen', 'verifyPlayback', 'mediaHold'].includes(step.type);
          if (supersede) {
            step.status = 'superseded';
            step.supersededAt = now();
            step.output = `Superseded by AI replan: ${repairResult.ai?.method || 'rewritten remainder'}.`;
            failedCount = Math.max(0, failedCount - 1);
            if (firstFailure === step) firstFailure = null;
            run.supersededSteps = [
              ...(run.supersededSteps || []),
              {
                id: step.id,
                name: step.name,
                type: step.type,
                error: step.error,
                method: repairResult.ai?.method || 'AI replan',
                at: now(),
              },
            ].slice(-12);
            recordLedger(run, step);
      recordRunStepGoalCheck(run, workflow, step);
          }
          pushLog(
            run,
            'info',
            `AI replanned the remaining ${tail.length} step(s) after “${step.name}”${
              repairResult.ai?.method ? `: ${repairResult.ai.method}` : ''
            } (${replacement.length} new step(s)).`,
            step.id
          );
          persist();
          continue;
        }
      }

      // Keep-running: an unrepaired failure is recorded, and the rest of the
      // plan still runs up to the cap. Unguarded input steps are skipped so a
      // keystroke cannot land in the wrong app.
      const keepConfig = stepThinkSettings();
      const keepRunning = run.policy?.keepRunning === true || keepConfig.keepRunning === true;
      const maxStepFailures = Math.max(
        1,
        Number(run.policy?.maxStepFailures ?? keepConfig.maxStepFailures) || 1
      );
      if (keepRunning && failedCount < maxStepFailures) {
        run.keptRunning = [
          ...(run.keptRunning || []),
          { stepId: step.id, name: step.name, error: String(step.error || '').slice(0, 240), at: now() },
        ].slice(-20);
        pushLog(
          run,
          'warn',
          `Keeping the run going after “${step.name}” failed (${failedCount}/${maxStepFailures} this run); guarded steps still run, unguarded input steps are skipped.`,
          step.id
        );
        for (const rest of run.steps.slice(run.steps.indexOf(step) + 1)) {
          if (rest.status !== 'pending' || canContinueSafely(rest)) continue;
          rest.status = 'skipped';
          rest.output = `Skipped because “${step.name}” failed and this input step has no window or foreground guard.`;
          recordLedger(run, rest);
          pushLog(run, 'warn', rest.output, rest.id);
        }
        persist();
        continue;
      }
      const policy = run.policy?.onFailure || 'stop';
      const optional = step.optional;
      if ((policy === 'stop' || policy === 'retry') && !optional) {
        if (repairEnabled) {
          run.continuedAfterFailure = true;
          pushLog(
            run,
            'warn',
            `Continuing after “${step.name}” failed; later independent steps will still run. Input steps without a window guard are skipped so keystrokes cannot land in the wrong app.`,
            step.id
          );
          for (const rest of run.steps.slice(run.steps.indexOf(step) + 1)) {
            if (rest.status !== 'pending' || canContinueSafely(rest)) continue;
            rest.status = 'skipped';
            rest.output = `Skipped because “${step.name}” failed and this input step has no window or foreground guard.`;
            recordLedger(run, rest);
            pushLog(run, 'warn', rest.output, rest.id);
          }
        } else {
          for (const rest of run.steps.slice(run.steps.indexOf(step) + 1)) {
            if (rest.status === 'pending') rest.status = 'skipped';
          }
          break;
        }
      }
    }
    persist();
  }

  // Every frame taken between steps is judged exactly once, in its own order,
  // before the run decides what it did. This is the one place a slow model is
  // still waited for — instead of between every two actions.
  run.stepsClosed = true;
  const frames = await drainFrameQueue(run.id);
  if (frames.jobs) {
    pushLog(
      run,
      frames.blind ? 'warn' : 'info',
      `Screen review: ${frames.ran}/${frames.jobs} frame(s) judged${
        frames.blind
          ? `; the reader stopped answering (${frames.blindReason || frames.lastError}) and the rest were not read`
          : ''
      }.`
    );
  }
  let finalReview = { changes: [] };
  try {
    finalReview = finalConsistencyReview(run);
    if (finalReview.changes.length) {
      run.reviewNeeded = true;
      pushLog(run, 'warn', `Final consistency review found ${finalReview.changes.length} contradictory passed result(s).`);
    }
  } catch (err) {
    pushLog(run, 'warn', `Final consistency review skipped: ${err.message}`);
  }
  for (const step of run.steps) recordLedger(run, step);
  const failedEntries = failedStepEntries(run);
  run.failedSteps = failedEntries;
  run.repairCount = run.steps.reduce(
    (total, entry) => total + (entry.repairs || []).filter((repair) => repair.ok).length,
    0
  );
  run.errorSummary = failedEntries.length ? failureSummary(failedEntries) : null;
  run.error = failedEntries[0]?.error || null;
  const followup = await runFollowup(run, probe);
  if (followup) {
    run.followup = followup;
    pushLog(run, followup.ok ? 'info' : 'warn', `Follow-up check: ${followup.summary}`);
    if (!followup.ok && !run.errorSummary) {
      run.errorSummary = `Follow-up check failed: ${followup.summary}`;
    }
  }
  if (failedEntries.length) {
    pushLog(run, 'error', `Failure report: ${run.errorSummary}`);
  }
  run.currentStepId = null;
  run.position = {
    phase: 'finished',
    index: run.steps.length - 1,
    stepNumber: run.steps.length,
    total: run.steps.length,
    stepId: null,
    step: null,
    next: null,
    at: now(),
  };
  run.endedAt = now();
  run.durationMs = Date.now() - startedAll;
  run.pauseRequested = false;
  run.paused = false;
  run.skipRequested = false;
  clearPresenceHold(run);

  if (run.cancelRequested) {
    run.status = 'cancelled';
    for (const s of run.steps) if (s.status === 'pending') s.status = 'skipped';
  } else if (failedCount > 0) {
    const policy = run.policy?.onFailure || 'stop';
    const onlyOptional = run.steps.filter((s) => s.status === 'failed').every((s) => s.optional);
    run.status = policy === 'continue' || onlyOptional || (run.keptRunning || []).length ? 'needs_review' : 'failed';
  } else {
    run.status = 'passed';
  }
  if (run.status === 'passed' && finalReview.changes.length) {
    run.status = 'needs_review';
    run.errorSummary = `Final consistency review found ${finalReview.changes.length} step result(s) that disagree with their own evidence.`;
  }
  // A step nothing could read is not a step that passed: the run keeps its
  // unverified checks in front of the operator instead of claiming a clean pass.
  if (run.status === 'passed' && (run.unverifiedSteps || []).length) {
    run.status = 'needs_review';
    run.unverified = run.unverifiedSteps.length;
    run.errorSummary =
      run.errorSummary ||
      `${run.unverifiedSteps.length} step(s) could not be verified: ${run.unverifiedSteps[0].reason}`;
  }
  // A failed run is a message, not just a record: the action log reports it
  // (with logs) and the working agents get a continuation addressed to them.
  if (['failed', 'needs_review'].includes(run.status)) {
    const failing = (run.steps || []).filter((s) => s.status === 'failed')[0];
    reportRunFailure(run, failing?.error || run.errorSummary || `${failedCount} step(s) failed`, failing?.error || '');
  }
  if (run.followup && run.followup.ok === false && run.status === 'passed') {
    run.status = 'needs_review';
    run.followupFailed = true;
  }
  // An automatic screen check that never matched is a soft failure: every step
  // reported success, but the frame disagreed — even on a second read. The run
  // goes to review, which also hands it to the end-of-run recheck.
  if (run.screenReviewFailed && run.status === 'passed') {
    run.status = 'needs_review';
    run.screenReviewUnresolved = true;
    const lastMismatch = (run.screenMismatches || []).slice(-1)[0];
    run.errorSummary =
      run.errorSummary ||
      `Automatic screen check did not match after “${lastMismatch?.stepName || 'a step'}”: ${
        lastMismatch?.mismatch || lastMismatch?.detail || 'no detail'
      }.`;
    pushLog(
      run,
      'warn',
      `Run sent to review: an automatic screen check did not match after “${lastMismatch?.stepName || 'a step'}”.`,
      lastMismatch?.stepId || null
    );
  }
  // Closeout prediction: the state the run leaves behind, judged once.
  try {
    recordCloseout(run);
  } catch { /* the prediction never breaks the finish */ }
  // The automatic pass: write the follow-up / fix steps into the workflow now
  // instead of leaving them in the panel, and analyse a run whose steps could
  // not be detected. Off by default; nothing here changes the verdict.
  trackRunBackgroundTask(run.id, afterRunAutoRepair(run, { analyze: analyzeRun }).catch((err) => {
    run.log.push({ at: now(), level: 'warn', message: `Auto-repair scheduling failed: ${err.message}` });
  }));
  run.retryCount = run.steps.reduce((total, step) => total + Math.max(0, Number(step.attempts || 0) - 1), 0);
  run.recovered =
    run.status === 'passed' &&
    (run.retryCount > 0 || Number(run.repairCount || 0) > 0 || Boolean(run.replannedAfterFailure));
  if (firstFailure) {
    run.errorCategory = categorizeFailure(firstFailure);
    run.failureSignature = failureSignature(firstFailure);
    run.lastErrorCategory = run.errorCategory;
    run.lastErrorCode = ERROR_CODES[run.errorCategory] || 'UNKNOWN';
  } else {
    run.lastErrorCode = null;
    run.lastErrorCategory = null;
  }
  try {
    presenterFinish(run, workflow, { passed: run.status === 'passed', error: firstFailure?.error || '' });
  } catch (err) {
    pushLog(run, 'warn', `Presenter finish failed: ${err.message}`);
  }
  // Every step can pass while the app the goal names was never touched (a VLC
  // request played in Chrome). That is not a success for lists, memory or the
  // companion, so it is recorded as needs review with the evidence that failed.
  if (run.status === 'passed' && run.presenter?.summary?.goalMet === false) {
    const evidence = run.presenter.verifier?.appEvidence || {};
    const requested = run.presenter.verifier?.requestedApp || '';
    const reason = evidence.reason || `${requested || 'the app named by the goal'} was not verified`;
    run.status = 'needs_review';
    run.goalVerdict = { at: now(), app: requested, evidenced: false, reason };
    run.goalUnverified = true;
    run.errorSummary = `Goal not verified: ${reason}.`;
    pushLog(run, 'warn', `Marked needs review: ${reason}.`);
  }
  // The verdict is recorded once, at the very end (after the automatic recheck
  // below), so a run that flips to review late is not described as complete.
  // (The definition lives here so the final call below can use it.)
  const recordVerdictGoal = () => {
    try {
      checkRunGoal(run, { goal: run.goalSnapshot || run.goal, liveGoal: workflowGoal(workflow, run) });
      persist();
    } catch {
      // Advisory, like every other goal check.
    }
  };
  // Decide after follow-up and goal verification, so a run whose commands all
  // passed but whose goal was not proved still gets an evidence-gathering pass.
  if (!run.dryRun && !run.shadow && ['failed', 'needs_review'].includes(run.status)) {
    try {
      enqueue({ kind: 'deep-focus', payload: { id: run.id, rounds: run.focusLevel }, key: `deep-focus:${run.id}`, priority: 3 });
    } catch { /* pipeline may not be available during boot */ }
  }
  if (run.status === 'passed' && run.replannedAfterFailure && run.replanLesson && !run.replanLessonSaved) {
    const superseded = (run.supersededSteps || []).slice(-1)[0];
    rememberAgentLesson(db(), {
      goal: workflowGoal(workflow, run),
      workflowId: run.workflowId,
      step: superseded ? { type: superseded.type, name: superseded.name } : null,
      method: superseded?.method || 'AI remainder replan',
      lesson: run.replanLesson,
    });
    run.replanLessonSaved = true;
  }
  if (!run.shadow && !run.dryRun && ['passed', 'failed', 'needs_review'].includes(run.status)) {
    run.retryBudget = recordRetryOutcome(run.workflowId, {
      ok: run.status === 'passed',
      source: run.trigger || 'run',
      reason: run.failureSignature || firstFailure?.error || run.status,
    });
  }
  runProbes.delete(run.id);
  clearFrameQueue(run.id);
  resetAimState(run.id);
  if (run.shadow) delete run.workflowSnapshot;
  persist();
  pushLog(run, run.status === 'failed' ? 'error' : 'info', `Run finished: ${run.status}`);
  endRunObservation(run);
  logActivity('run', `"${run.workflowName}" finished ${run.status}`, { runId: run.id, status: run.status });

  // The screenshot review also runs on its own at the end of a live run: open
  // steps are re-read with a fresh screenshot and, when "continue after" is
  // checked, the run continues with the completed steps passed through.
  if (
    !probe &&
    !run.dryRun &&
    !run.shadow &&
    !run.autoRecheckDone &&
    Number(run.retryDepth || 0) < 1 &&
    ['failed', 'needs_review'].includes(run.status)
  ) {
    const cfg = recheckSettings();
    if (cfg.enabled) {
      run.autoRecheckDone = true;
      persist();
      try {
        await recheckRun(run.id, { continueAfter: cfg.continueAfter });
      } catch (err) {
        pushLog(run, 'warn', `Automatic recheck failed: ${err.message}`);
      }
    }
  }

  // The workflow can declare how it hands the desktop back. This runs after the
  // automatic recheck has read the real end state, so a proof that navigated the
  // app still leaves the operator on the screen they expect.
  try {
    await runHandoff(run, workflow, { probe, getTool });
  } catch (err) {
    pushLog(run, 'warn', `Hand-off failed: ${err.message}`);
  }

  // A run with no declared hand-off still moved the desk. Its screen-changing
  // click is reversed into a draft hand-off on the run, for the operator to
  // accept in the run panel — this only reads the end screen and writes the
  // proposal; no drafted step is ever executed from here.
  try {
    const suggestion = await deriveHandoffSuggestion(run, workflow, {
      findControl: probe?.findUiElementByOcr || findUiElementByOcr,
    });
    if (suggestion) {
      run.handoffSuggestion = suggestion;
      persist();
      pushLog(
        run,
        'info',
        suggestion.complete
          ? `Hand-off draft: ${suggestion.reason} Review it in the run panel; nothing runs until you accept it.`
          : `Hand-off draft: ${suggestion.reason}`
      );
    }
  } catch (err) {
    pushLog(run, 'warn', `Hand-off draft could not be built: ${err.message}`);
  }

  if (runFinishedHook) {
    trackRunBackgroundTask(run.id, Promise.resolve().then(() => runFinishedHook(run)).catch((err) => {
      run.log.push({ at: now(), level: 'warn', message: `Run-finished hook failed: ${err.message}` });
    }));
  }

  // A simulated run reads no desktop and executes no input: a needs-review result
  // there is a rehearsal, not a failure, so it must not spend analysis, repair or
  // retry-budget work on a goal that nothing actually exercised.
  const simulatedRun = Boolean(run.dryRun);
  const shouldAnalyze = !simulatedRun && (run.status === 'failed' || run.status === 'needs_review');
  if (!simulatedRun && run.status === 'failed') {
    run.triageDone = false;
  }

  // When automatic repair already analyses this run's incomplete steps, the
  // auto-notes pass stays out of the way instead of paying for a second call.
  const autoRepairCoversAnalysis = autoRepairSettings().analyzeIncomplete && incompleteStepEntries(run).length > 0;
  if (db().settings.autoNotes && !run.shadow && !autoRepairCoversAnalysis) {
    if (shouldAnalyze) {
      trackRunBackgroundTask(run.id, analyzeRun(run)
        .then((analysis) => {
          if (!findRun(run.id)) return;
          run.analysis = analysis;
          persist();
          if (analysis.nextActions?.length) {
            addSuggestion(
              `Failure in "${firstFailure?.name}": ${analysis.nextActions[0]}`,
              'failure',
              run.workflowId,
              run.id
            );
          }
          writeRunNote(run);
        })
        .catch((err) => {
          run.log.push({ at: now(), level: 'warn', message: `Analysis failed: ${err.message}` });
          writeRunNote(run);
        }));
    } else {
      writeRunNote(run);
    }
  }

  for (const text of suggestionsFor(workflow, run)) {
    addSuggestion(text, 'workflow', run.workflowId, run.id);
  }

  // Re-record the verdict as the very last step: the automatic recheck (above)
  // may have promoted the run to passed, and the hand-off / suggestions may have
  // settled further state. Recording here ensures the stored check describes the
  // run that actually ended — not one that was about to be rechecked.
  recordVerdictGoal();
}

function runnerMs(a, b) {
  if (!a || !b) return null;
  const ms = new Date(b).getTime() - new Date(a).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function controlRun(id, action) {
  const run = findRun(id);
  if (!run) throw new Error('Run not found');
  const code = String(action || '').toLowerCase();
  if (!['pause', 'resume', 'continue', 'skip', 'bypass'].includes(code)) {
    throw new Error('Unknown run control. Use pause, resume, continue, skip or bypass.');
  }
  if (!['queued', 'running'].includes(run.status)) {
    throw new Error(`Run is ${run.status}; controls only apply while queued or running.`);
  }
  if (code === 'pause') {
    run.pauseRequested = true;
    pushLog(run, 'info', 'Pause requested; holding at the next step or wait boundary.');
  } else if (code === 'resume') {
    run.pauseRequested = false;
    run.paused = false;
    pushLog(run, 'info', 'Resume requested.');
  } else if (code === 'continue') {
    run.pauseRequested = false;
    run.paused = false;
    run.skipRequested = false;
    pushLog(run, 'info', 'Continue requested; clearing pause and skip flags.');
  } else if (code === 'skip') {
    run.skipRequested = true;
    pushLog(run, 'warn', 'Skip requested; the current wait or next step will be skipped.');
  } else if (code === 'bypass') {
    run.presenceBypass = true;
    run.presence = { ...(run.presence || {}), holding: false, reason: 'bypassed by the operator' };
    pushLog(run, 'info', 'Run now anyway: the presence hold is bypassed; the step takes focus immediately.');
  }
  persist();
  logActivity('run', `Control ${code} on ${run.workflowName}`, { runId: run.id });
  return run;
}

export function cancelRun(id) {
  const run = findRun(id);
  if (!run) return null;
  if (run.status === 'queued') {
    run.cancelRequested = true;
    run.status = 'cancelled';
    run.endedAt = now();
    clearPresenceHold(run);
    const idx = queue.indexOf(id);
    if (idx >= 0) queue.splice(idx, 1);
    persist();
    logActivity('run', `Cancelled queued run ${id}`, { runId: id });
    return run;
  }
  if (run.status === 'running') {
    run.cancelRequested = true;
    pushLog(run, 'warn', 'Cancellation requested; finishing current step.');
    persist();
    return run;
  }
  return run;
}

export async function retryRun(id, { replan = true, planner = planSteps, carry = true, probe = null } = {}) {
  const original = findRun(id);
  if (!original) throw new Error('Run not found');
  const workflow = db().workflows.find((w) => w.id === original.workflowId);
  if (!workflow) throw new Error('Workflow for this run no longer exists');
  let planInfo = null;
  if (replan && ['failed', 'needs_review', 'cancelled'].includes(original.status)) {
    const goal = workflowGoal(workflow, original);
    if (goal) {
      try {
        const plan = await planner(goal, { ...workflow, steps: [] });
        const rawSteps = Array.isArray(plan?.steps) ? plan.steps : [];
        // A planner may answer in the loose shapes the editor accepts; the
        // planner seam itself returns `{ name, type, params }` steps, so a
        // permissive pass leaves it as it is and drops nothing usable.
        const planned = normalizePlanSteps(rawSteps, goal, {}, { align: false });
        // A repair plan does not have to type anything (screenshots, waits,
        // notes and window steps are valid). Only reject a plan that is empty
        // or contains unusable entries: an entry that is dropped is a step the
        // planner meant to run, so the repair cannot be trusted.
        if (planned.length && planned.length === rawSteps.length) {
          // The repair plan is saved as the workflow's plan, so it carries the
          // same launch prerequisite any saved plan does: a plan that focuses
          // or types into an app it never opens gets the launch and its settle
          // in front of that step.
          const withLaunch = withLaunchPrerequisite(planned, { prepare: (step) => step }).steps;
          workflow.steps = withLaunch.map((step, index) => ({
            ...step,
            id: step.id || uid('stp'),
            name: String(step.name || `Step ${index + 1}`).slice(0, 80),
          }));
          workflow.description = goal;
          workflow.lastPlanSource = plan.source || 'retry-repair';
          workflow.lastPlanNote = String(plan.note || '').slice(0, 500);
          workflow.autoPlannedAt = now();
          workflow.updatedAt = now();
          persist();
          logActivity('workflow', `Replanned "${workflow.name}" from goal before retry (${plan.source || 'planner'})`, { runId: original.id });
          planInfo = { source: plan.source, note: plan.note, steps: workflow.steps.length };
        }
      } catch (err) {
        original.retryPlanError = String(err.message || err).slice(0, 300);
        logActivity('run', `Retry replan failed for "${workflow.name}": ${original.retryPlanError}`, { runId: original.id });
        persist();
      }
    }
  }
  const failedStep = (original.steps || []).find((step) => step.status === 'failed');
  // Only resume when the plan before the failed step is untouched; a changed
  // prefix means the plan was repaired and must replay in full.
  const resumed = failedStep ? resumePlan(workflow.steps, original.steps, failedStep.id) : null;
  // The plan replays whole so the steps that already passed can be passed
  // through; a sliced plan forgets the work that was done and redoes it.
  const run = createRun(workflow, {
    trigger: planInfo ? 'retry-replanned' : 'retry',
    dryRun: original.dryRun,
    probe,
    carryFrom: carry === false ? null : original,
  });
  run.retryOf = original.id;
  // Depth stops the automatic recheck from retrying itself in a loop.
  run.retryDepth = Number(original.retryDepth || 0) + 1;
  run.focusLevel = focusLevelFor({ run, importance: importanceOf(failedStep, original) });
  if (run.carriedSteps?.length) {
    logActivity('run', `Passed through ${run.carriedSteps.length} completed step(s) from ${original.id}.`, { runId: run.id });
  }
  if (resumed) {
    run.resumedFrom = {
      stepId: failedStep.id,
      step: failedStep.name,
      skipped: resumed.skipped,
    };
    logActivity('run', `Resuming "${workflow.name}" at "${failedStep.name}" instead of starting over.`, { runId: run.id });
  }
  if (planInfo) {
    run.replanned = true;
    run.retryPlan = planInfo;
    persist();
  }
  return run;
}

const recheckingRuns = new Set();

export function recheckSettings() {
  return normalizeRecheckSettings(db().settings?.recheck || {});
}

/**
 * Read-only: is this candidate's finish line on screen now? Silent checks and
 * window state only; nothing is clicked or typed.
 */
async function verifyRecheckCandidate(candidate, run, probe = null) {
  const step = (run.steps || []).find((entry) => entry.id === candidate.stepId) || {};
  const params = step.params || {};
  const target = String(
    candidate.target || params.value || params.title || params.foreground || params.windowName || params.process || ''
  ).trim();
  const checks = (candidate.checks || []).filter(Boolean);
  const details = [];
  for (const check of checks) {
    const options = {
      title: target,
      process: params.process || '',
      // A declared file/exe check names its path as the value when no download
      // was recorded, so the reader looks at the file the step named.
      path: params.path || params.filename || (check === 'file' || check === 'exe' ? target : ''),
    };
    const result = probe?.silentCheck ? await probe.silentCheck(check, options) : await silentCheck(check, options);
    // The check reports presence (ok true = there). Mode is honoured by the
    // caller, so this reader stays a plain presence answer.
    if (result?.ok !== true) return { ok: false, known: result?.known !== false ? result?.known : false, detail: result?.detail || `${check} is not satisfied yet` };
    details.push(`${check}: ${result.detail || 'ok'}`);
  }
  if (checks.length) return { ok: true, known: true, detail: details.join('; ') };
  if (target) {
    const state = probe?.inspectWindowState
      ? await probe.inspectWindowState({ title: target, process: params.process || '' })
      : await inspectWindowState({ title: target, process: params.process || '' });
    const present = ['foreground', 'background', 'minimized', 'visible'].includes(state?.state);
    const known = Boolean(state?.state) && state.state !== 'unknown';
    return { ok: present, known, detail: `${target}: window ${state?.state || 'unknown'}` };
  }
  return { ok: false, detail: 'nothing read-only to confirm; this step has to run again' };
}

/**
 * Recheck a finished run: passed steps are never repeated, and the steps that
 * failed or sat pending too long get a bounded, screenshot-backed re-read. The
 * optional "continue after" retries the run with every completed step passed
 * through instead of starting over.
 */
export async function recheckRun(id, { continueAfter = null, probe = null } = {}) {
  const run = findRun(id);
  if (!run) throw new Error('Run not found');
  if (['queued', 'running'].includes(run.status)) throw new Error('This run is still running; recheck it after it finishes.');
  // A simulated run never touched the desktop, so a recheck would be the only
  // thing reading it: the real desktop answers for a rehearsal and can pass steps
  // it never ran. Refuse here so the manual endpoint and the boot sweep are
  // closed too, not just the automatic recheck after the finish.
  if (run.dryRun || run.shadow) throw new Error('This was a simulated run; its checks cannot be re-read from the real desktop.');
  if (recheckingRuns.has(run.id)) throw new Error('A pending recheck is already running for this run.');
  const settings = recheckSettings();
  if (!settings.enabled) throw new Error('Pending recheck is turned off in Settings.');
  const cfg = continueAfter == null
    ? settings
    : normalizeRecheckSettings({ ...settings, continueAfter: Boolean(continueAfter) });
  recheckingRuns.add(run.id);
  run.recheck = {
    status: 'checking',
    startedAt: now(),
    attempts: 0,
    checked: 0,
    resolved: 0,
    unresolved: 0,
    continueAfter: Boolean(cfg.continueAfter),
  };
  pushLog(run, 'info', `Pending recheck started${cfg.continueAfter ? ' (continue after)' : ''}: failed and stalled steps are re-read with a fresh screenshot.`);
  persist();
  try {
    const workflow = db().workflows.find((entry) => entry.id === run.workflowId) || null;
    const summary = await runPendingRecheck(run, cfg, {
      now,
      uid,
      sleep,
      capture: async () => {
        const step = { type: 'screenshot', name: 'Recheck screen', params: { caption: 'Pending recheck' } };
        const ctx = { live: !run.dryRun, runId: run.id, run, workflow };
        const result = probe?.executeStep ? await probe.executeStep(step, ctx) : await executeStep(step, ctx);
        return result?.evidence?.[0] || null;
      },
      verify: (candidate) => verifyRecheckCandidate(candidate, run, probe),
    });
    run.recheck = {
      ...run.recheck,
      ...summary,
      status: summary.status,
      checked: summary.checked,
      resolved: summary.resolved.length,
      unresolved: summary.unresolved.length,
      needsRun: summary.needsRun.length,
      endedAt: now(),
      continued: false,
    };
    for (const entry of summary.resolved) {
      const settled = (run.steps || []).find((candidate) => candidate.id === entry.stepId);
      if (settled) recordLedger(run, settled);
    }
    const unresolvedFailures = (run.steps || []).filter((step) => step.status === 'failed');
    const unresolvedReview = (run.steps || []).filter((step) => step.status === 'needs_review');
    const unverifiedCount = (run.unverifiedSteps || []).length;
    // A recheck only answers the queued silent checks. An automatic screen
    // check that never matched is a separate contradiction the recheck never
    // looked at, and failed or unverified workflow steps still need review, so
    // resolving the queue must not promote such a run to passed.
    if (
      summary.status === 'resolved' &&
      ['failed', 'needs_review'].includes(run.status) &&
      !run.followupFailed &&
      !run.goalUnverified &&
      !run.screenReviewUnresolved &&
      unresolvedFailures.length === 0 &&
      unresolvedReview.length === 0 &&
      unverifiedCount === 0
    ) {
      run.status = 'passed';
      run.recovered = true;
      run.error = null;
      run.errorSummary = null;
      run.failedSteps = [];
      run.endedAt = now();
      const startedAt = Date.parse(run.startedAt || run.createdAt || 0);
      if (Number.isFinite(startedAt)) run.durationMs = Math.max(0, Date.now() - startedAt);
      pushLog(run, 'info', 'Recheck settled every open step; the completed steps were kept and the run now passes.');
    } else {
      pushLog(
        run,
        summary.unresolved.length ? 'warn' : 'info',
        `Recheck ${String(summary.status).replace('_', ' ')}: ${summary.resolved.length} step(s) passed, ${summary.unresolved.length} still open, ${summary.needsRun.length} need a real re-run${summary.tasks.length ? `; ${summary.tasks.length} task(s) assigned` : ''}${run.screenReviewUnresolved ? '; the automatic screen check still does not match' : ''}${unresolvedFailures.length ? `; ${unresolvedFailures.length} failed workflow step(s) remain` : ''}${unverifiedCount ? `; ${unverifiedCount} step(s) remain unverified` : ''}${run.screenReviewUnresolved || unresolvedFailures.length || unverifiedCount ? ', so the run stays in review' : ''}.`
      );
    }
    // The verdict was written before this recheck ran; a run it just promoted
    // must not keep the check that described it as still open.
    try {
      checkRunGoal(run, { goal: run.goalSnapshot || run.goal, liveGoal: workflowGoal(workflow, run) });
    } catch {
      // Advisory, like every other goal check.
    }
    persist();
    const remaining = (run.steps || []).filter((step) => !['passed', 'skipped', 'superseded'].includes(step.status));
    if (cfg.continueAfter && remaining.length) {
      const retry = await retryRun(run.id, { replan: false, carry: true, probe });
      run.recheck.continued = true;
      run.recheck.retryRunId = retry.id;
      pushLog(run, 'info', `Continuing after the recheck as ${retry.id}; ${Number(retry.carriedSteps?.length || 0)} completed step(s) are passed through.`);
      persist();
    }
    return run;
  } catch (err) {
    run.recheck = { ...(run.recheck || {}), status: 'failed', error: String(err.message || err), endedAt: now() };
    persist();
    throw err;
  } finally {
    recheckingRuns.delete(run.id);
  }
}

/**
 * Boot-time cleanup: a run this process does not own was interrupted, not
 * erased. With "continue after recheck" on, it is rechecked and continued in
 * the background; otherwise it waits for the operator.
 */
export function recoverInterruptedRuns({ probe = null } = {}) {
  const touched = [];
  for (const run of db().runs || []) {
    if (!markRunInterrupted(run, { at: now() })) continue;
    pushLog(run, 'warn', `The console restarted while this run was ${run.interruptedFrom}; completed steps were kept and open steps can be rechecked.`);
    touched.push(run);
  }
  if (!touched.length) return [];
  persist();
  logActivity('run', `Kept ${touched.length} interrupted run(s) instead of erasing their progress.`);
  const cfg = recheckSettings();
  if (cfg.enabled && cfg.continueAfter) {
    for (const run of touched.slice(0, 3)) {
      if (run.dryRun || run.shadow) continue;
      recheckRun(run.id, { continueAfter: true, probe }).catch((err) =>
        pushLog(run, 'warn', `Automatic recheck failed: ${err.message}`)
      );
    }
  }
  return touched.map((run) => run.id);
}

/**
 * Boot-time cleanup for drills from before a simulated run queued no checks:
 * they still carry silent desktop checks, review attempts and a stored
 * "checking" state, so the console keeps showing recheck history for a run
 * the loop can never settle. Their queue and attempts are dropped and they read
 * as unverified, the same way a new simulated run does; a live run is left
 * exactly as it is.
 */
export function clearLegacySimulatedChecks() {
  const cleared = [];
  for (const run of db().runs || []) {
    if (!run || (!run.dryRun && !run.shadow)) continue;
    const queued = (run.pendingVerification || []).length;
    const attempts = Number(run.verificationAttempts || 0);
    const reviews = (run.verificationReview || []).length;
    const state = String(run.verificationState || '');
    if (!queued && !attempts && !reviews && (!state || state === 'unverified')) continue;
    run.pendingVerification = [];
    run.verificationAttempts = 0;
    run.verificationReview = [];
    run.verificationNextAt = null;
    run.verificationStalled = false;
    run.verificationSignature = null;
    run.verificationSignatureAt = null;
    run.verificationLastAttemptAt = null;
    run.verificationState = 'unverified';
    pushLog(
      run,
      'info',
      `Cleared ${queued} queued check(s) and ${attempts} review attempt(s) left over from before simulated runs stopped queueing checks.`
    );
    cleared.push(run.id);
  }
  if (!cleared.length) return [];
  persist();
  logActivity('run', `Cleared legacy check state on ${cleared.length} simulated run(s).`);
  return cleared;
}

export function addEvidence(run, evidence) {
  run.evidence.push(evidence);
  persist();
  return evidence;
}

export function activeRunCount() {
  return db().runs.filter((r) => r.status === 'running' || r.status === 'queued').length;
}

/* ---------------- Background agents ---------------- */

function agentLog(agent, message) {
  agent.log.unshift({ at: now(), message });
  agent.log = agent.log.slice(0, 40);
  persist();
}

async function runScheduler(agent) {
  const d = db();
  if (!agent.workflowId) return { skipped: 'no workflow bound' };
  const workflow = d.workflows.find((w) => w.id === agent.workflowId);
  if (!workflow) {
    agentLog(agent, 'Bound workflow no longer exists; agent paused.');
    agent.enabled = false;
    persist();
    return { skipped: 'workflow missing' };
  }
  if (workflow.status !== 'ready') return { skipped: 'workflow not ready' };
  const busyForWorkflow = d.runs.some(
    (r) => r.workflowId === workflow.id && (r.status === 'running' || r.status === 'queued')
  );
  if (busyForWorkflow) return { skipped: 'run already active' };
  const budget = canRetry(workflow.id, 'scheduler');
  if (!budget.ok) {
    agent.enabled = false;
    agent.budgetPaused = true;
    agentLog(agent, `Paused: ${budget.reason}`);
    logActivity('agent', `${agent.name} paused by shared retry budget`, { workflowId: workflow.id, reason: budget.reason });
    return { skipped: budget.reason, retryBudget: budget };
  }

  if (agent.stopOnFailure) {
    const last = d.runs.find((r) => r.workflowId === workflow.id);
    if (last && !last.dryRun && (last.status === 'failed' || last.status === 'needs_review')) {
      agent.enabled = false;
      agentLog(agent, `Paused after ${last.status} on "${workflow.name}".`);
      logActivity('agent', `${agent.name} paused after failure`, { runId: last.id });
      return { skipped: 'paused after failure' };
    }
  }

  const run = createRun(workflow, { trigger: 'agent' });
  agent.runsStarted = (agent.runsStarted || 0) + 1;
  agent.lastRunAt = now();
  agentLog(agent, `Queued "${workflow.name}" as ${run.id}.`);
  logActivity('agent', `${agent.name} queued "${workflow.name}"`, { runId: run.id });
  // This interval's work is done: the run is queued and reports its own outcome,
  // so the scheduler can say its own job is finished without claiming the run's.
  return { started: run.id, goalComplete: true };
}

/**
 * A runner's answer to "is my own work finished?", stated only when it is.
 *
 * Reported as `goalComplete` on the tick result, which is the one thing the goal
 * checker settles a tick on. A pass that still leaves work behind says nothing,
 * so its tick stays unproven rather than claiming either answer.
 */
function finished(remaining) {
  return Number(remaining) > 0 ? {} : { goalComplete: true };
}

/**
 * Attach a runner's own report, from the count of what it still owes.
 *
 * `remaining` null means the pass had nothing of its own to judge — a kind that
 * is turned off — so the tick stays unproven rather than claiming either answer.
 */
function reportFinished(result, remaining) {
  if (!result || remaining === null || remaining === undefined) return result;
  const owed = Math.max(0, Number(remaining) || 0);
  return { ...result, remaining: owed, ...finished(owed) };
}

async function runWatchdog(agent) {
  const d = db();
  const handled = new Set(agent.handled || []);
  const cutoff = Date.now() - 120000;
  // The watchdog's own work is one list — failed runs nobody has triaged yet.
  // Both the pass and the answer to "is it finished?" read the same filter, so
  // the report cannot drift from what the tick actually saw.
  const backlog = () =>
    d.runs.filter(
      (r) =>
        !r.dryRun &&
        (r.status === 'failed' || r.status === 'needs_review') &&
        !r.triageDone &&
        !handled.has(r.id) &&
        (r.escalated || new Date(r.endedAt || r.createdAt).getTime() < cutoff)
    );
  const pending = backlog();
  if (!pending.length) return { skipped: 'nothing to triage', remaining: 0, ...finished(0) };
  const results = [];
  for (const run of pending.slice(0, 3)) {
    const failedSteps = run.steps.filter((s) => s.status === 'failed');
    if (failedSteps.length && !run.evidence.some((e) => e.kind === 'screenshot')) {
      await captureFailureEvidence(run, failedSteps[0], d.workflows.find((w) => w.id === run.workflowId));
    }
    run.triageDone = true;
    if (!run.analysis) {
      run.analysis = {
        summary: `Watchdog: ${failedSteps.length} step(s) failed in "${run.workflowName}".`,
        rootCause: failedSteps[0]?.error || 'No error message captured.',
        nextActions: [
          'Open the run and review the captured evidence.',
          'Fix the failing step, then re-run in simulated mode.',
        ],
        source: 'watchdog',
        at: now(),
      };
    }
    writeRunNote(run);
    addSuggestion(
      `Watchdog triaged "${run.workflowName}": ${failedSteps[0]?.name || 'run'} failed. Add a retry or a wait step.`,
      'failure',
      run.workflowId,
      run.id
    );
    handled.add(run.id);
    agentLog(agent, `Triaged ${run.id} (${failedSteps.length} failed step${failedSteps.length === 1 ? '' : 's'}).`);
    results.push(run.id);
    const budget = canRetry(run.workflowId, 'watchdog');
    if (!budget.ok) {
      addSuggestion(
        `Retry budget paused for "${run.workflowName}": ${budget.reason}. Repair the workflow before retrying.`,
        'retry-budget',
        run.workflowId,
        run.id
      );
      agentLog(agent, `Shared retry budget blocks ${run.workflowName}: ${budget.reason}`);
    }
  }
  agent.handled = Array.from(handled).slice(-200);
  agent.lastRunAt = now();
  persist();
  if (results.length) logActivity('agent', `${agent.name} triaged ${results.length} failed run(s)`, { runIds: results });
  const remaining = backlog().length;
  return { triaged: results, remaining, ...finished(remaining) };
}

async function runObserver(agent) {
  const { observeActiveMissions } = await import('./missions.js');
  const result = await observeActiveMissions(agent);
  // `remaining` is what the missions still owe this agent after the pass; an
  // empty list means there is nothing left of its own work to do.
  agent.observerCount = (agent.observerCount || 0) + Number(result.observed?.length || 0);
  agent.lastRunAt = result.observed?.length ? now() : agent.lastRunAt;
  if (result.observed?.length) {
    agentLog(agent, `Observed ${result.observed.length} active mission(s): ${result.observed.join(', ')}.`);
    logActivity('agent', `${agent.name} observed ${result.observed.length} mission(s)`, { missionIds: result.observed });
  }
  return { ...result, ...finished(result.remaining) };
}

async function runSupervisor(agent) {
  const d = db();
  // The supervisor owns the failure queue. One filter answers both questions it
  // has to answer: what to pick up now, and whether anything is left afterwards
  // — which is the fact it reports as its own job being finished.
  const backlog = () =>
    d.runs.filter(
      (r) =>
        !r.dryRun &&
        (r.status === 'failed' || r.status === 'needs_review') &&
        !r.supervised &&
        r.review?.status !== 'reviewed'
    );
  const candidates = backlog();
  if (!candidates.length) return { skipped: 'no failures awaiting supervision', remaining: 0, ...finished(0) };

  const watchdog = d.agents.find((a) => a.kind === 'watchdog');
  const supervised = [];
  for (const run of candidates.slice(0, 2)) {
    let analysis = run.analysis;
    if (!analysis) {
      analysis = await analyzeRun(run);
      run.analysis = analysis;
    }
    run.supervised = true;
    run.escalated = true;
    agent.supervisedCount = (agent.supervisedCount || 0) + 1;
    addSuggestion(
      `Supervisor on “${run.workflowName}”: ${analysis.summary || 'failure reviewed'}${
        analysis.nextActions?.[0] ? ` Next: ${analysis.nextActions[0]}` : ''
      }`,
      'supervisor',
      run.workflowId,
      run.id
    );
    agentLog(
      agent,
      `Reviewed ${run.id} (${run.status}); delegated evidence + note to ${watchdog?.name || 'no sub-agent'}.`
    );
    if (watchdog) {
      agentLog(watchdog, `Delegated by ${agent.name}: triage ${run.id} and confirm evidence.`);
      await runWatchdog(watchdog);
    }
    supervised.push(run.id);
  }
  agent.lastRunAt = now();
  persist();
  logActivity('agent', `${agent.name} supervised ${supervised.length} run(s)`, { runIds: supervised });
  const remaining = backlog().length;
  return { supervised, remaining, ...finished(remaining) };
}

async function tickAgent(agent) {
  agent.lastTickAt = now();
  agent.status = agent.enabled ? 'working' : 'paused';
  persist();
  let result;
  try {
    // Each runner reports `goalComplete` from its own queue: the scheduler once
    // this interval's run is queued, the watchdog and the supervisor once no
    // failure is left untriaged or unsupervised, the observer once no mission is
    // still due. The three standing watches answer with what they still owe:
    // the companion its unanswered proposals, the continuity watch its live run
    // or unread failure, the deck watcher its proposals no vote has answered
    // yet (a proposal the votes declined sits with the operator, not here).
    if (agent.kind === 'scheduler') result = await runScheduler(agent);
    else if (agent.kind === 'watchdog') result = await runWatchdog(agent);
    else if (agent.kind === 'supervisor') result = await runSupervisor(agent);
    else if (agent.kind === 'observer') result = await runObserver(agent);
    else if (agent.kind === 'companion') {
      const { scanCompanion } = await import('./companion.js');
      result = await scanCompanion({ system: true });
      agent.learned = Number(result?.summary?.patterns || 0);
      agent.lastRunAt = now();
      agentLog(agent, `Learned ${result?.summary?.apps || 0} app(s), ${result?.summary?.files || 0} file habit(s); ${result?.summary?.proposals || 0} proposal(s) pending.`);
      // The scan is its work, and it is finished when the scan found nothing it
      // has to reconcile: a consistency check that does not hold is the
      // companion's own outstanding item. A pending proposal is already raised
      // and sits with the operator, so it is not counted here.
      const summary = result?.summary || {};
      const owed =
        result?.ok === false || result?.enabled === false
          ? null
          : Math.max(0, Number(summary.checksTotal || 0) - Number(summary.checksOk || 0));
      result = reportFinished(result, owed);
    }
    else if (agent.kind === 'continuity') {
      const { tickContinuity } = await import('./continuity-engine.js');
      result = await tickContinuity();
      const active = result?.active || null;
      const reviewed = result?.review || null;
      agent.reviewed = Number(agent.reviewed || 0) + (reviewed || active ? 1 : 0);
      agent.lastRunAt = now();
      agentLog(
        agent,
        active
          ? `Watching ${active.workflowName || active.runId} · ${active.window?.state || 'window unknown'} · ${active.decision} · ${active.score}%`
          : reviewed
            ? `Reviewed ${reviewed.runId || 'latest run'} · ${reviewed.status} · ${reviewed.score}%`
            : 'No active run or unreviewed failure; continuity idle.'
      );
      // A watch with nothing in flight and nothing left to review has no work
      // outstanding; a live run it is following, or a failure it has not read
      // yet, is work it still owes.
      const owed = result?.ok === false
        ? null
        : active
          ? 1
          : db().runs.filter((run) => !run.shadow && ['failed', 'needs_review'].includes(run.status) && !run.continuity)
              .length;
      result = reportFinished(result, owed);
    }
    else if (agent.kind === 'presentation') {
      const { watchPresentationDecks } = await import('./presentation-watch.js');
      result = await watchPresentationDecks(agent);
      // The watcher reports how many decks still hold a proposal no vote has
      // decided: until those are answered it has work left, and once none are it
      // is finished even though the declined proposal waits on the operator.
      result = reportFinished(result, result?.remaining ?? null);
    } else result = { skipped: 'unknown agent kind' };
    // Where the goal stands after this action. The check is a record, never a
    // reason to fail a tick, so a bad screen or goal cannot break the loop; a
    // tick that changed the answer is logged once rather than every time.
    try {
      const check = checkAgentAction(agent, result);
      if (check && (check.previousStatus !== check.status || check.wentWrong.length)) {
        agentLog(agent, describeGoalCheck(check));
      }
    } catch {
      // The goal check is advisory; the tick result stands on its own.
    }
  } finally {
    agent.status = agent.enabled ? 'idle' : 'paused';
    agent.lastResult = result;
    persist();
  }
  return result;
}

export async function tickAll() {
  const d = db();
  const results = {};
  for (const agent of d.agents) {
    if (!agent.enabled) continue;
    const last = agent.lastTickAt ? new Date(agent.lastTickAt).getTime() : 0;
    if (Date.now() - last < Math.max(3000, Number(agent.intervalMs) || 15000)) continue;
    try {
      results[agent.id] = await tickAgent(agent);
    } catch (err) {
      agentLog(agent, `Tick error: ${err.message}`);
    }
  }
  persist();
  return results;
}

export async function tickAgentNow(id) {
  const agent = db().agents.find((a) => a.id === id);
  if (!agent) throw new Error('Agent not found');
  return tickAgent(agent);
}

export function startAgents() {
  if (tickTimer) return;
  // Recover runs orphaned by a previous process.
  const d = db();
  let recovered = 0;
  for (const run of d.runs) {
    if (run.status === 'running' || run.status === 'queued') {
      const started = run.startedAt ? new Date(run.startedAt).getTime() : null;
      run.status = 'failed';
      run.currentStepId = null;
      run.endedAt = now();
      clearPresenceHold(run);
      run.durationMs = started ? Math.max(0, Date.now() - started) : null;
      run.pauseRequested = false;
      run.paused = false;
      run.skipRequested = false;
      run.errorCategory = 'interrupted';
      run.lastErrorCategory = 'interrupted';
      run.lastErrorCode = 'CONSOLE_RESTART';
      run.failureSignature = 'runtime:console restarted';
      for (const step of run.steps || []) {
        if (step.status === 'running') {
          step.status = 'failed';
          step.error = 'Interrupted by a console restart before this step completed.';
          step.endedAt = now();
        } else if (step.status === 'pending') {
          step.status = 'skipped';
        }
      }
      run.log.push({ at: now(), level: 'error', message: 'Interrupted: console restarted before this run finished.' });
      recovered++;
    }
  }
  // Repair older failed runs that a previous process left with a step still "running"
  // and no error metadata, so the UI never shows a failed run with a live-looking step.
  for (const run of d.runs) {
    if (run.status !== 'failed') continue;
    const stuck = (run.steps || []).filter((step) => step.status === 'running');
    if (!stuck.length) continue;
    for (const step of stuck) {
      step.status = 'failed';
      step.error = 'Interrupted by a console restart before this step completed.';
      step.endedAt = step.endedAt || now();
    }
    for (const step of run.steps || []) {
      if (step.status === 'pending') step.status = 'skipped';
    }
    run.currentStepId = null;
    run.pauseRequested = false;
    run.paused = false;
    run.skipRequested = false;
    run.errorCategory = run.errorCategory || 'interrupted';
    run.lastErrorCategory = run.lastErrorCategory || 'interrupted';
    run.lastErrorCode = run.lastErrorCode || 'CONSOLE_RESTART';
    run.failureSignature = run.failureSignature || 'runtime:console restarted';
    run.log.push({ at: now(), level: 'error', message: 'Repaired: a step was left running by an interrupted console process.' });
    recovered++;
  }
  if (recovered) persist();
  tickTimer = setInterval(() => {
    tickAll().catch((err) => console.error('[agents] tick failed:', err.message));
  }, Math.max(3000, Number(d.settings.agentTickMs) || 5000));
  tickTimer.unref?.();
}

export function stopAgents() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = null;
}

export function queuedCount() {
  return queue.length;
}

/**
 * The file a step actually wrote, read from the run's own records. Every writer
 * stores its output in one variable (`savedTextFile`, `savedFile`, ...) even
 * when the step names none; reading the params alone made a downloaded file
 * look missing because the step names a url and a folder, never the final path.
 */
const OUTPUT_VAR = {
  writeTextFile: 'savedTextFile',
  downloadMedia: 'savedFile',
  saveImage: 'savedImage',
  recordVideo: 'savedVideo',
};

function recordedOutputPath(run, step) {
  const params = step?.params || {};
  const outputVar = String(params.outputVar || OUTPUT_VAR[step?.type] || '').trim();
  const remembered = outputVar ? String(run?.variables?.[outputVar] || '').trim() : '';
  if (remembered) return remembered;
  // Older runs kept the file only in the run's file list or in the step's name.
  const filename = String(params.filename || params.path || '').trim();
  const files = Array.isArray(run?.files) ? run.files : [];
  const recorded = files.find(
    (file) => (filename && file.filename === filename) || (params.url && file.url === params.url)
  );
  return String(recorded?.path || filename).trim();
}

/**
 * Finish the verification a run still owes without touching the desktop: only
 * read-only checks (window/process/file/clipboard) run here, so this is safe
 * while the user is working. Interactive checks stay on `pendingVerification`.
 */
export async function verifyRunSilently(runId, { probe = null } = {}) {
  const run = (db().runs || []).find((entry) => entry.id === runId);
  if (!run) return { ok: false, error: 'Run not found.' };
  const entries = [...(run.pendingVerification || [])];
  if (!entries.length) return { ok: true, run, results: [], remaining: 0 };
  // A simulated or shadow run reads no desktop and performed no input, so its
  // queued checks cannot be answered here: refusing keeps the real desk out of
  // a rehearsal, whose checks only a live run can settle.
  if (run.dryRun || run.shadow) {
    return {
      ok: false,
      error: `This was a ${run.shadow ? 'shadow' : 'simulated'} run; its checks cannot be read from the real desktop.`,
      run,
      results: [],
      remaining: entries.length,
    };
  }
  const results = [];
  for (const entry of entries) {
    const step = (run.steps || []).find((candidate) => candidate.id === entry.stepId) || {};
    const target = entry.target || String(step.params?.title || step.params?.target || '');
    const mode = String(entry.mode || '').toLowerCase() === 'absent'
      ? 'absent'
      : String(step.params?.mode || 'present').toLowerCase() === 'absent'
        ? 'absent'
        : 'present';
    for (const check of entry.checks || []) {
      const options = {
        title: target,
        process: String(step.params?.process || step.params?.target || ''),
        path: recordedOutputPath(run, step),
      };
      let result;
      try {
        // The recheck path takes the same reader, so a test can answer these
        // checks without this module reaching the real desktop.
        result = probe?.silentCheck ? await probe.silentCheck(check, options) : await silentCheck(check, options);
      } catch (err) {
        result = { ok: false, known: false, detail: err.message };
      }
      results.push({ stepId: entry.stepId, check, ok: result.ok, known: result.known, mode, detail: result.detail, at: now() });
      if (result.ok !== null) {
        // A presence answer is not a pass for an absent wait: finding the state
        // there leaves the entry open, and the log says so instead of "passed".
        const gone = result.ok === false && result.known !== false;
        const settled = mode === 'absent' ? gone : result.ok === true;
        const detail = String(result.detail || (settled ? 'state confirmed' : 'not confirmed yet'));
        pushLog(
          run,
          settled ? 'info' : 'warn',
          settled
            ? `Silent verification passed for “${entry.stepName}”: ${detail}.`
            : `Silent verification still open for “${entry.stepName}”: ${
                mode === 'absent' && result.ok === true ? 'the state it waits for is still present — ' : ''
              }${detail}.`,
          entry.stepId
        );
      }
    }
  }
  const stillOpen = entries.filter((entry) => {
    const step = (run.steps || []).find((candidate) => candidate.id === entry.stepId) || {};
    const mode = String(entry.mode || step.params?.mode || 'present').toLowerCase() === 'absent' ? 'absent' : 'present';
    return (entry.checks || []).some((check) => {
      const hit = results.filter((result) => result.stepId === entry.stepId && result.check === check).pop();
      if (!hit) return true;
      if (mode === 'absent') {
        // Resolved only by a definite "it is gone".
        return !(hit.ok === false && hit.known !== false);
      }
      return hit.ok !== true;
    });
  });
  run.pendingVerification = stillOpen;
  run.silentVerification = { at: now(), results };
  if (run.status === 'passed' && !stillOpen.length) run.verificationState = 'complete';
  persist();
  return { ok: true, run, results, remaining: stillOpen.length };
}

export { writeRunNote };
