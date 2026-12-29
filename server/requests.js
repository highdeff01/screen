/**
 * AI requests — the way the AI (an agent, a run, a connected app) asks the
 * person at the desk for something it needs, states what it expects to get
 * back, and keeps itself honest while it waits.
 *
 * The chain:
 *
 *   1. ask. `askAiRequest` records the question, the expectancy (the shape the
 *      answer must match), an ordered fallback chain (what to accept when the
 *      primary expectancy misses) and a recheck loop (how many times to ask
 *      again before giving up).
 *   2. match. `matchExpectancy` is pure pattern matching — exact, contains,
 *      regex, choice, number, boolean, token overlap — so the same matcher
 *      works on typed answers and on live observed values.
 *   3. answer / recheck. `answerAiRequest` evaluates a real answer;
 *      `recheckAiRequest` evaluates a live observed value (a window title, a
 *      step output) without waiting for the person. A miss loops the request
 *      into `recheck`; exhausting the loop walks the fallback chain before the
 *      request is marked `exhausted`.
 *   4. verify. `verifyElements` compares expected screen elements against what
 *      was actually observed, flagging elements that showed up early or are
 *      already in use. `replicationCheck` re-runs the matcher on a matched
 *      answer to confirm the result reproduces.
 *   5. trade off. `decideTradeoff` picks between agent autonomy and the
 *      command center (human approval) from the requester's habit record and
 *      the risk of the request.
 *   6. learn. Every outcome updates a per-requester habit: match rate, average
 *      attempts, which fallback saved the day, mirror agreement. `autoTune`
 *      turns the habits into defaults for the next requests.
 *   7. feed back. A matched request with a settled plan writes its answer
 *      straight into a workflow step (`applyAnswerToWorkflow`) or becomes a
 *      new step — the answer becomes work, not just text.
 */
import { db, logActivity, now, persist, uid } from './store.js';
import { normalizeStep } from './planner.js';

const TRUTHY = new Set(['yes', 'y', 'true', 'ok', 'okay', 'confirm', 'confirmed', '1', 'do it', 'go']);
const FALSY = new Set(['no', 'n', 'false', 'cancel', 'stop', '0', 'dont', "don't"]);

const norm = (value) =>
  String(value ?? '')
    .replace(/[“”"]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const normLower = (value) => norm(value).toLowerCase();

function collection(d) {
  if (!Array.isArray(d.aiRequests)) d.aiRequests = [];
  return d.aiRequests;
}

function habitMap(d) {
  if (!d.aiRequestHabits || typeof d.aiRequestHabits !== 'object') d.aiRequestHabits = {};
  return d.aiRequestHabits;
}

export function habitKey(requester) {
  return normLower(requester) || 'unknown';
}

/* ------------------------------------------------------------ expectancy */

export const EXPECTANCY_TYPES = ['exact', 'contains', 'regex', 'choice', 'number', 'boolean', 'tokens'];
const MAX_ANSWER_LENGTH = 10000;
const MAX_REGEX_LENGTH = 200;

function compileRegex(pattern) {
  const source = String(pattern ?? '');
  if (!source || source.length > MAX_REGEX_LENGTH || /\\[1-9]|\\k<|\(\?(?!:)/.test(source)) return null;
  for (const match of source.matchAll(/\{(\d+)(?:,(\d*))?\}/g)) {
    if (Number(match[1]) > 1000 || (match[2] && Number(match[2]) > 1000)) return null;
  }
  let escaped = false;
  let inClass = false;
  let previousUnboundedClass = null;
  const groups = [];
  const parseQuantifier = (value) => {
    const token = String(value || '').match(/^([*+?])|^\{(\d+)(?:,(\d*))?\}/);
    if (!token) return null;
    if (token[1] === '*') return { length: token[0].length, min: 0, max: null, repeatable: true };
    if (token[1] === '+') return { length: token[0].length, min: 1, max: null, repeatable: true };
    if (token[1] === '?') return { length: token[0].length, min: 0, max: 1, repeatable: false };
    const min = Number(token[2]);
    const hasRange = token[0].includes(',');
    const max = hasRange ? (token[3] === '' ? null : Number(token[3])) : min;
    return { length: token[0].length, min, max, repeatable: max === null || max > 1 };
  };
  const atomClassBefore = (index) => {
    if (index <= 0) return 'any';
    const last = source[index - 1];
    if (last === ')') return 'any';
    if (last === ']') return 'any';
    if (last === '.') return 'any';
    if (index > 1 && source[index - 2] === '\\') {
      const escapedAtom = last;
      if (escapedAtom === 's') return 'space';
      if (escapedAtom === 'd') return 'digit';
      if (escapedAtom === 'w') return 'word';
      if (escapedAtom === 'S') return 'nonspace';
      if (escapedAtom === 'D') return 'nondigit';
      if (escapedAtom === 'W') return 'nonword';
      return `literal:${escapedAtom}`;
    }
    return `literal:${last.toLowerCase()}`;
  };
  const classesMayOverlap = (left, right) => {
    if (left === 'any' || right === 'any' || left === right) return true;
    if ((left === 'digit' && right === 'space') || (left === 'space' && right === 'digit')) return false;
    if (left.startsWith('literal:') && right.startsWith('literal:')) return left === right;
    if (left.startsWith('literal:') && right === 'space') return !/\s/.test(left.slice(8));
    if (right.startsWith('literal:') && left === 'space') return !/\s/.test(right.slice(8));
    if (left.startsWith('literal:') && right === 'digit') return !/\d/.test(left.slice(8));
    if (right.startsWith('literal:') && left === 'digit') return !/\d/.test(right.slice(8));
    return true;
  };
  const isMandatoryAtomAt = (index) => {
    const char = source[index];
    if (!char || /[\\[\]()*+?{}|^$]/.test(char)) return false;
    const quantifier = parseQuantifier(source.slice(index + 1));
    return !quantifier || (quantifier.max !== null && quantifier.min === quantifier.max && quantifier.min > 0);
  };
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (previousUnboundedClass && isMandatoryAtomAt(i)) previousUnboundedClass = null;
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '[') inClass = true;
    if (char === ']') inClass = false;
    if (inClass) continue;
    if (char === '(') {
      groups.push({ alternation: false, unbounded: false });
      continue;
    }
    if (char === '|') {
      if (groups.length) groups.at(-1).alternation = true;
      continue;
    }
    if (char === ')') {
      const group = groups.pop();
      if (!group) return null;
      const quantifier = parseQuantifier(source.slice(i + 1));
      if (quantifier?.repeatable) {
        if (group.alternation || group.unbounded) return null;
        const atomClass = 'any';
        if (previousUnboundedClass && classesMayOverlap(previousUnboundedClass, atomClass)) return null;
        previousUnboundedClass = atomClass;
      }
      if (groups.length) {
        groups.at(-1).alternation ||= group.alternation;
        groups.at(-1).unbounded ||= group.unbounded || Boolean(quantifier?.repeatable);
      }
      if (quantifier) i += quantifier.length;
      continue;
    }
    const quantifier = parseQuantifier(source.slice(i));
    if (quantifier?.repeatable) {
      const atomClass = atomClassBefore(i);
      if (previousUnboundedClass && classesMayOverlap(previousUnboundedClass, atomClass)) return null;
      previousUnboundedClass = atomClass;
      if (groups.length) groups.at(-1).unbounded = true;
      i += quantifier.length - 1;
    }
  }
  if (escaped || inClass || groups.length) return null;
  try {
    return new RegExp(source, 'i');
  } catch {
    return null;
  }
}

/**
 * Pure matcher. Returns { matched, reason } so callers can show why an answer
 * missed, not just that it missed. Invalid expectancy specs never match.
 */
export function matchExpectancy(spec, value) {
  if (!spec || !EXPECTANCY_TYPES.includes(spec.type)) return { matched: false, reason: 'no expectancy' };
  const text = norm(value);
  if (!text) return { matched: false, reason: 'empty answer' };
  const pattern = norm(spec.pattern ?? spec.value ?? '');
  switch (spec.type) {
    case 'exact':
      return { matched: text.toLowerCase() === pattern.toLowerCase(), reason: 'exact mismatch' };
    case 'contains':
      return { matched: text.toLowerCase().includes(pattern.toLowerCase()), reason: 'pattern not found in answer' };
    case 'regex': {
      const re = compileRegex(spec.pattern ?? spec.value ?? '');
      if (!re) return { matched: false, reason: 'invalid regex' };
      return { matched: re.test(text), reason: 'regex mismatch' };
    }
    case 'choice': {
      const options = (spec.options || []).map(normLower).filter(Boolean);
      return { matched: options.includes(text.toLowerCase()), reason: 'answer not among choices' };
    }
    case 'number': {
      const num = Number.parseFloat(text.replace(/[^0-9.\-]/g, ''));
      if (!Number.isFinite(num)) return { matched: false, reason: 'not a number' };
      if (spec.min != null && num < spec.min) return { matched: false, reason: `below minimum ${spec.min}` };
      if (spec.max != null && num > spec.max) return { matched: false, reason: `above maximum ${spec.max}` };
      return { matched: true, reason: 'number in range' };
    }
    case 'boolean': {
      const lower = text.toLowerCase();
      if (TRUTHY.has(lower) || FALSY.has(lower)) return { matched: true, reason: 'boolean' };
      return { matched: false, reason: 'not a yes/no answer' };
    }
    case 'tokens': {
      const tokens = pattern.toLowerCase().split(' ').filter((token) => token.length > 2);
      if (!tokens.length) return { matched: false, reason: 'no tokens to match' };
      const hits = tokens.filter((token) => text.toLowerCase().includes(token)).length;
      const threshold = Number.isFinite(spec.threshold) ? spec.threshold : 0.8;
      return { matched: hits / tokens.length >= threshold, reason: `token overlap ${hits}/${tokens.length}` };
    }
    default:
      return { matched: false, reason: 'unsupported expectancy' };
  }
}

function fallbackChainOf(body) {
  const chain = Array.isArray(body.fallbacks) ? body.fallbacks.filter((spec) => spec && EXPECTANCY_TYPES.includes(spec.type)) : [];
  return chain.slice(0, 4);
}

function activeSpec(request) {
  return request.activeFallback > 0 ? request.fallbacks[request.activeFallback - 1] : request.expectancy;
}

/**
 * Evaluate an answer against the active expectancy first, then the rest of the
 * chain. A late answer that satisfies the primary expectancy is still a match —
 * the fallback chain exists to catch unexpected formats, not to lock the
 * request out of its original expectancy.
 */
function evaluateSpecs(request, value, deps = {}) {
  const match = deps.matchExpectancy || matchExpectancy;
  // Only the active expectation and original expectation may accept an answer.
  // Later fallbacks must not jump the ordered retry chain.
  const specs = request.activeFallback > 0 ? [activeSpec(request), request.expectancy] : [request.expectancy];
  let missReason = null;
  for (const spec of specs) {
    if (!spec) continue;
    const verdict = match(spec, value);
    if (verdict.matched) return { matched: true, reason: verdict.reason, spec };
    if (missReason === null) missReason = verdict.reason;
  }
  return { matched: false, reason: missReason || 'no expectancy' };
}

/* ------------------------------------------------------------------ ask */

export function askAiRequest(body = {}) {
  const question = norm(body.question);
  if (!question) throw new Error('A request needs a question.');
  const expectancy = body.expectancy && EXPECTANCY_TYPES.includes(body.expectancy.type)
    ? { ...body.expectancy }
    : { type: 'contains', pattern: norm(body.expected || '') || null };
  if (!expectancy.pattern && expectancy.type !== 'boolean' && expectancy.type !== 'number' && !(expectancy.type === 'choice' && expectancy.options?.length)) {
    throw new Error('An expectancy needs a pattern, options or a boolean type.');
  }
  const fallbacks = fallbackChainOf(body);
  for (const spec of [expectancy, ...fallbacks]) {
    if (spec.type === 'regex' && !compileRegex(spec.pattern ?? spec.value ?? '')) {
      throw new Error(`Regex expectancies must be valid, at most ${MAX_REGEX_LENGTH} characters, and use bounded repetition.`);
    }
  }
  const d = db();
  const habits = habitMap(d);
  const tuned = autoTune({ requester: body.requester, habits });
  const recheck = {
    maxAttempts: Math.min(10, Math.max(1, Number(body.recheck?.maxAttempts) || tuned.maxAttempts)),
    waitMs: Math.max(0, Number(body.recheck?.waitMs) || tuned.waitMs),
  };
  const key = habitKey(body.requester);
  const habit = habits[key] || {};
  const request = {
    id: uid('req'),
    at: now(),
    question: question.slice(0, 400),
    requester: norm(body.requester).slice(0, 120) || 'assistant',
    audience: body.audience === 'agents' ? 'agents' : 'user',
    goal: norm(body.goal).slice(0, 300) || null,
    risk: ['low', 'medium', 'high'].includes(body.risk) ? body.risk : 'medium',
    status: 'open',
    expectancy,
    fallbacks,
    activeFallback: 0,
    recheck,
    attempts: 0,
    totalAttempts: 0,
    answers: [],
    mirror: { predicted: norm(body.mirrorPredicted).slice(0, 300) || null, agreed: null },
    elements: Array.isArray(body.elements)
      ? {
          expected: body.elements
            .filter((entry) => entry && norm(entry.name))
            .map((entry, order) => ({ name: norm(entry.name).slice(0, 200), index: Number.isInteger(entry.index) ? entry.index : order })),
          observed: [],
          results: [],
          checkedAt: null,
        }
      : null,
    workflowId: body.workflowId || null,
    stepId: body.stepId || null,
    paramKey: norm(body.paramKey).slice(0, 60) || null,
    applied: null,
    tradeoff: null,
    plan: null,
    replication: null,
    habitKey: key,
    habitConfidence: habit.asks ? Math.round((habit.matched / habit.asks) * 100) : null,
    endedAt: null,
  };
  collection(d).unshift(request);
  d.aiRequests = collection(d).slice(0, 200);
  persist();
  logActivity('requests', `AI request opened: “${question.slice(0, 80)}”`, { requestId: request.id, requester: request.requester });
  return request;
}

/* --------------------------------------------------------------- answer */

function learn(habits, request, { matched }) {
  const key = request.habitKey || habitKey(request.requester);
  const habit = habits[key] || { asks: 0, matched: 0, totalAttempts: 0, bestFallback: 0, mirrorAgreements: 0, mirrorChecks: 0, updatedAt: null };
  habit.asks += 1;
  if (matched) habit.matched += 1;
  habit.totalAttempts += Number(request.totalAttempts ?? request.attempts) || 0;
  if (request.activeFallback > 0 && matched) habit.bestFallback = request.activeFallback;
  if (request.mirror.predicted && request.mirror.agreed !== null) {
    habit.mirrorChecks += 1;
    if (request.mirror.agreed) habit.mirrorAgreements += 1;
  }
  habit.avgAttempts = Number((habit.totalAttempts / habit.asks).toFixed(2));
  habit.matchRate = Math.round((habit.matched / habit.asks) * 100);
  habit.updatedAt = now();
  habits[key] = habit;
}

function close(request, status) {
  request.status = status;
  request.endedAt = now();
}

function settleAnswer(request, { value, matched, reason, via, matchedSpec = null }) {
  request.answers.unshift({ at: now(), value: norm(value), matched, via, reason: reason || null });
  if (matched) {
    request.matchedSpec = matchedSpec ? { ...matchedSpec, ...(Array.isArray(matchedSpec.options) ? { options: [...matchedSpec.options] } : {}) } : null;
    if (request.mirror.predicted) request.mirror.agreed = normLower(request.mirror.predicted) === normLower(value);
    close(request, 'matched');
  }
}

/**
 * The person (or a connected agent answering for them) replies. A match ends
 * the request; a miss loops it back to `recheck` until the loop budget is
 * spent, then walks the fallback chain, then gives up as `exhausted`.
 */
export function answerAiRequest(id, answer, deps = {}) {
  const d = db();
  const request = collection(d).find((item) => item.id === id);
  if (!request) throw new Error('Request not found');
  if (!['open', 'recheck', 'fallback'].includes(request.status)) throw new Error(`Request is ${request.status}, not accepting answers`);
  const value = typeof answer === 'object' ? answer?.value : answer;
  if (String(value ?? '').length > MAX_ANSWER_LENGTH) throw new Error(`Answers may be at most ${MAX_ANSWER_LENGTH} characters.`);
  const verdict = evaluateSpecs(request, value, deps);
  request.attempts += 1;
  request.totalAttempts = Math.max(Number(request.totalAttempts) || 0, request.answers.length) + 1;
  const habits = habitMap(d);
  if (verdict.matched) {
    settleAnswer(request, { value, matched: true, via: 'answer', reason: verdict.reason, matchedSpec: verdict.spec });
    learn(habits, request, { matched: true });
    logActivity('requests', `AI request matched on attempt ${request.attempts}`, { requestId: request.id });
  } else if (request.attempts < request.recheck.maxAttempts) {
    settleAnswer(request, { value, matched: false, via: 'answer', reason: verdict.reason });
    request.status = 'recheck';
  } else if (request.activeFallback < request.fallbacks.length) {
    settleAnswer(request, { value, matched: false, via: 'answer', reason: verdict.reason });
    request.activeFallback += 1;
    request.attempts = 0;
    request.status = 'fallback';
    logActivity('requests', `AI request fell back to expectancy ${request.activeFallback}`, { requestId: request.id });
  } else {
    settleAnswer(request, { value, matched: false, via: 'answer', reason: verdict.reason });
    learn(habits, request, { matched: false });
    close(request, 'exhausted');
    logActivity('requests', 'AI request exhausted its loop and fallbacks', { requestId: request.id });
  }
  persist();
  return request;
}

/**
 * Live recheck: instead of waiting for a typed answer, the AI feeds an
 * observed value (foreground window, step output, captured text) through the
 * same matcher. Matching on live evidence closes the request with `via: live`.
 */
export function recheckAiRequest(id, observed, deps = {}) {
  const d = db();
  const request = collection(d).find((item) => item.id === id);
  if (!request) throw new Error('Request not found');
  if (!['open', 'recheck', 'fallback'].includes(request.status)) throw new Error(`Request is ${request.status}; nothing to recheck`);
  if (String(observed ?? '').length > MAX_ANSWER_LENGTH) throw new Error(`Answers may be at most ${MAX_ANSWER_LENGTH} characters.`);
  const verdict = evaluateSpecs(request, observed, deps);
  request.attempts += 1;
  request.totalAttempts = Math.max(Number(request.totalAttempts) || 0, request.answers.length) + 1;
  const habits = habitMap(d);
  if (verdict.matched) {
    settleAnswer(request, { value: observed, matched: true, via: 'live', reason: verdict.reason, matchedSpec: verdict.spec });
    learn(habits, request, { matched: true });
  } else if (request.attempts >= request.recheck.maxAttempts && request.activeFallback >= request.fallbacks.length) {
    settleAnswer(request, { value: observed, matched: false, via: 'live', reason: verdict.reason });
    learn(habits, request, { matched: false });
    close(request, 'exhausted');
  } else {
    settleAnswer(request, { value: observed, matched: false, via: 'live', reason: verdict.reason });
    if (request.attempts >= request.recheck.maxAttempts && request.activeFallback < request.fallbacks.length) {
      request.activeFallback += 1;
      request.attempts = 0;
      request.status = 'fallback';
    } else {
      request.status = 'recheck';
    }
  }
  persist();
  return request;
}

export function cancelAiRequest(id) {
  const d = db();
  const request = collection(d).find((item) => item.id === id);
  if (!request) throw new Error('Request not found');
  if (['matched', 'cancelled'].includes(request.status)) return request;
  close(request, 'cancelled');
  persist();
  return request;
}

/* --------------------------------------------------------------- verify */

/**
 * Compare expected screen elements against what was actually observed. Each
 * expected element is `{ name, index }` (index = the turn it should appear at,
 * defaulting to its order). Observed entries are `{ name, present, inUse }`.
 * An element observed before its turn is flagged `early`; one already in use
 * is flagged `inUse`. Returns the comparison so the caller can loop again on
 * missing elements.
 */
export function verifyElements(id, observed) {
  const d = db();
  const request = collection(d).find((item) => item.id === id);
  if (!request) throw new Error('Request not found');
  const list = (Array.isArray(observed) ? observed : []).map((entry) => ({
    name: norm(entry?.name).slice(0, 200),
    present: Boolean(entry?.present),
    inUse: Boolean(entry?.inUse),
  }));
  const expected = (request.elements?.expected || []).map((entry) => ({
    name: norm(entry?.name),
    index: Number.isInteger(entry?.index) ? entry.index : null,
  }));
  if (!expected.length) return null;
  const results = expected.map((want, order) => {
    const seen = list.find((entry) => entry.name.toLowerCase() === want.name.toLowerCase());
    const at = list.findIndex((entry) => entry.name.toLowerCase() === want.name.toLowerCase());
    const turn = want.index ?? order;
    return {
      name: want.name,
      expectedTurn: turn,
      present: Boolean(seen?.present),
      early: Boolean(seen?.present && at >= 0 && at < turn),
      inUse: Boolean(seen?.inUse),
    };
  });
  request.elements = {
    expected: (request.elements?.expected || []).length ? request.elements.expected : expected,
    observed: list,
    results,
    checkedAt: now(),
  };
  request.elementsOk = results.length === expected.length && results.length > 0 && results.every((entry) => entry.present);
  if (!request.elementsOk && request.plan?.settledAt) {
    request.plan = { ...request.plan, settledAt: null, verdict: 'not-ready', problems: ['expected elements have not all passed verification'] };
  }
  persist();
  return request.elements;
}

/**
 * Replication check: a matched answer must match again when re-run through the
 * same matcher, and the mirror (shadow) prediction is compared for agreement.
 */
export function replicationCheck(id) {
  const d = db();
  const request = collection(d).find((item) => item.id === id);
  if (!request) throw new Error('Request not found');
  if (request.status !== 'matched') throw new Error('Replication check needs a matched request');
  const answer = request.answers.find((entry) => entry.matched);
  const again = answer
    ? matchExpectancy(request.matchedSpec || activeSpec(request), answer.value).matched
    : false;
  const mirrorAgrees = request.mirror.predicted ? request.mirror.agreed === true : null;
  request.replication = { at: now(), ok: again, mirrorAgrees };
  if (!again && request.plan?.settledAt) {
    request.plan = { ...request.plan, settledAt: null, verdict: 'not-ready', problems: ['replication check failed'] };
  }
  persist();
  return request.replication;
}

/* ------------------------------------------------------------- tradeoff */

/**
 * Agent autonomy vs command center. High risk, a thin habit record or a poor
 * match rate sends the request through the command center; a proven requester
 * with low risk may proceed on its own.
 */
export function decideTradeoff(id, deps = {}) {
  const d = db();
  const request = collection(d).find((item) => item.id === id);
  if (!request) throw new Error('Request not found');
  const habit = habitMap(d)[request.habitKey || habitKey(request.requester)] || null;
  const proven = habit && habit.asks >= 3 && habit.matchRate >= 70;
  const risky = request.risk === 'high' || (request.risk === 'medium' && !proven);
  const mode = !risky && (proven || request.risk === 'low') ? 'agent' : 'command-center';
  request.tradeoff = {
    mode,
    reason: risky
      ? `risk ${request.risk}${proven ? '' : ' without a proven habit record'}`
      : `proven requester (match rate ${habit?.matchRate ?? 'n/a'}%) at ${request.risk} risk`,
    habit: habit ? { asks: habit.asks, matchRate: habit.matchRate, mirrorAgreement: habit.mirrorChecks ? Math.round((habit.mirrorAgreements / habit.mirrorChecks) * 100) : null } : null,
    decidedAt: now(),
  };
  persist();
  return request.tradeoff;
}

/* ------------------------------------------------------------------ plan */

/**
 * Backtracking review: walk the attempt history and only settle the plan when
 * the path actually holds — the request matched, elements (if any) verified,
 * and a replication check reproduced. A settled plan is what lets the
 * answer flow into a workflow.
 */
export function settlePlan(id) {
  const d = db();
  const request = collection(d).find((item) => item.id === id);
  if (!request) throw new Error('Request not found');
  const problems = [];
  if (request.status !== 'matched') problems.push(`status is ${request.status}`);
  if (request.elements?.expected?.length) {
    const results = request.elements.results || [];
    if (!request.elementsOk || results.length !== request.elements.expected.length || results.some((entry) => !entry.present)) {
      problems.push('expected elements have not all passed verification');
    }
  }
  if (!request.replication?.ok) {
    problems.push(request.replication ? 'replication check failed' : 'replication check has not passed');
  }
  request.plan = {
    settledAt: problems.length ? null : now(),
    verdict: problems.length ? 'not-ready' : 'good',
    problems,
    attempts: request.answers.length,
  };
  persist();
  return request.plan;
}

/* ------------------------------------------------------------ feed back */

/**
 * Feed a matched, settled answer into the workflow: write it into the wired
 * step's param, or append a new step carrying the answer. This is the bridge
 * from "the AI asked" to "the plan changed".
 */
export function applyAnswerToWorkflow(id) {
  const d = db();
  const request = collection(d).find((item) => item.id === id);
  if (!request) throw new Error('Request not found');
  if (request.status !== 'matched') throw new Error('Only a matched request can feed a workflow');
  if (!request.plan?.settledAt || request.plan.verdict !== 'good') throw new Error('Settle the plan before feeding the workflow (settlePlan)');
  if (request.elements?.expected?.length) {
    const results = request.elements.results || [];
    if (!request.elementsOk || results.length !== request.elements.expected.length || results.some((entry) => !entry.present)) {
      request.plan = { ...request.plan, settledAt: null, verdict: 'not-ready', problems: ['expected elements have not all passed verification'] };
      persist();
      throw new Error('Re-verify every expected screen element before feeding the workflow');
    }
  }
  if (!request.replication?.ok) {
    request.plan = {
      ...request.plan,
      settledAt: null,
      verdict: 'not-ready',
      problems: [request.replication ? 'replication check failed' : 'replication check has not passed'],
    };
    persist();
    throw new Error(request.replication ? 'A failed replication check blocks workflow changes' : 'A successful replication check is required before workflow changes');
  }
  if (request.applied) return { ok: true, request, ...request.applied, note: 'already applied' };
  const answer = request.answers.find((entry) => entry.matched)?.value;
  if (!answer) throw new Error('Matched request has no answer to apply');
  const workflow = request.workflowId ? d.workflows.find((entry) => entry.id === request.workflowId) : null;
  if (request.workflowId && !workflow) throw new Error('Workflow no longer exists');
  let applied;
  if (workflow && request.stepId) {
    const step = (workflow.steps || []).find((entry) => entry.id === request.stepId);
    if (!step) throw new Error('Wired step no longer exists');
    step.params = { ...step.params, [request.paramKey || 'text']: answer };
    workflow.updatedAt = now();
    applied = { workflowId: workflow.id, stepId: step.id, param: request.paramKey || 'text', created: false };
  } else if (workflow) {
    const step = normalizeStep(
      { type: 'wait', name: request.question.slice(0, 60), params: { ms: 500, note: answer } },
      (workflow.steps || []).length,
    );
    workflow.steps = [...(workflow.steps || []), step];
    workflow.updatedAt = now();
    applied = { workflowId: workflow.id, stepId: step.id, param: null, created: true };
  } else {
    applied = { workflowId: null, stepId: null, param: null, created: false, answer };
  }
  request.applied = { ...applied, at: now() };
  persist();
  logActivity('requests', `Answer fed into ${workflow ? `“${workflow.name}”` : 'the request record'}`, { requestId: request.id, workflowId: workflow?.id });
  return { ok: true, request, ...applied };
}

/* ------------------------------------------------------------ read out */

export function listAiRequests({ status = null, requester = null, audience = null, limit = 40 } = {}) {
  const d = db();
  const key = requester ? habitKey(requester) : null;
  const all = Array.isArray(d.aiRequests) ? d.aiRequests : [];
  return all
    .filter((item) => (!status || item.status === status) && (!key || item.habitKey === key) && (!audience || item.audience === audience))
    .slice(0, limit);
}

export function findAiRequest(id) {
  const all = db().aiRequests;
  return (Array.isArray(all) ? all : []).find((item) => item.id === id) || null;
}

export function requestsStatus() {
  const d = db();
  const all = Array.isArray(d.aiRequests) ? d.aiRequests : [];
  const habitData = d.aiRequestHabits && typeof d.aiRequestHabits === 'object' ? d.aiRequestHabits : {};
  const habits = Object.entries(habitData).map(([key, habit]) => ({ requester: key, ...habit }));
  return {
    open: all.filter((item) => ['open', 'recheck', 'fallback'].includes(item.status)).length,
    matched: all.filter((item) => item.status === 'matched').length,
    exhausted: all.filter((item) => item.status === 'exhausted').length,
    total: all.length,
    habits,
    defaults: autoTune({ requester: null, habits: habitData }),
  };
}

/**
 * Habits become defaults: a requester whose answers usually need several
 * rechecks gets a wider loop next time; everyone else keeps the baseline.
 */
export function autoTune({ requester = null, habits = null } = {}) {
  const map = habits || habitMap(db());
  const habit = requester ? map[habitKey(requester)] : null;
  const base = { maxAttempts: 3, waitMs: 1500 };
  if (habit && habit.asks >= 3) {
    if (habit.avgAttempts >= base.maxAttempts) base.maxAttempts = Math.min(10, Math.ceil(habit.avgAttempts) + 1);
    if (habit.matchRate < 50) base.maxAttempts = Math.min(10, base.maxAttempts + 1);
  }
  return base;
}
