/**
 * The run panel's check diff: what one goal check changed since the one before
 * it, which of a trace's consecutive pairs count as steps of progress, and what
 * the panel calls the list.
 *
 * The console imports this module (it loads as a module itself), so there is no
 * page global and no load-order dependency; the tests import the same functions.
 */

/** Which requirements closed, what went wrong and what became pending. */
export function goalCheckDelta(current, previous) {
  if (!current || !previous) return null;
  const wasCovered = new Set(
    (Array.isArray(previous.requirements) ? previous.requirements : [])
      .filter((requirement) => requirement?.covered)
      .map((requirement) => String(requirement.id))
  );
  const closed = (Array.isArray(current.requirements) ? current.requirements : []).filter(
    (requirement) => requirement?.covered && !wasCovered.has(String(requirement.id))
  );
  const wrongKey = (item) => `${String(item?.what || '').trim()}\u0000${String(item?.detail || '').trim()}`;
  const wasWrong = new Set(
    (Array.isArray(previous.wentWrong) ? previous.wentWrong : []).map(wrongKey)
  );
  const seenWrong = new Set();
  const newlyWrong = (Array.isArray(current.wentWrong) ? current.wentWrong : []).filter((item) => {
    const key = wrongKey(item);
    if (wasWrong.has(key) || seenWrong.has(key)) return false;
    seenWrong.add(key);
    return true;
  });
  const stepOf = (item) => {
    const match = String(item?.text || '').match(/^Step “(.+)” (\w+)$/);
    return match ? { name: match[1], status: match[2] } : null;
  };
  const beforeSteps = new Set(
    (Array.isArray(previous.remaining) ? previous.remaining : [])
      .map(stepOf)
      .filter(Boolean)
      .map((step) => step.name)
  );
  const newPending = [];
  const seenStep = new Set();
  for (const item of Array.isArray(current.remaining) ? current.remaining : []) {
    const step = stepOf(item);
    if (!step || step.status !== 'pending' || beforeSteps.has(step.name) || seenStep.has(step.name)) continue;
    seenStep.add(step.name);
    newPending.push(step);
  }
  return { closed, newlyWrong, newPending };
}

/** Every consecutive pair in a trace of goal checks, newest first. */
export function goalCheckDeltas(checks) {
  const pairs = [];
  for (let index = 0; index < checks.length - 1; index += 1) {
    const delta = goalCheckDelta(checks[index], checks[index + 1]);
    if (!delta) continue;
    pairs.push({
      current: checks[index],
      previous: checks[index + 1],
      delta,
      latest: index === 0,
      changed: Boolean(delta.closed.length || delta.newlyWrong.length || delta.newPending.length),
    });
  }
  return pairs;
}

/**
 * What the panel shows for a trace of goal checks, newest first.
 *
 * A long run records many checks, and every consecutive pair that changed is
 * one step of its progress. List all of them newest first, not just the most
 * recent; when none changed, the latest pair is still shown as before, under
 * the wording the panel has always used for one pair.
 */
export function goalCheckDiff(checks) {
  const pairs = Array.isArray(checks) ? goalCheckDeltas(checks) : [];
  const changed = pairs.filter((pair) => pair.changed);
  const shown = changed.length ? changed : pairs.slice(0, 1);
  const many = shown.length > 1;
  const title = !shown.length
    ? ''
    : many
      ? `Check changes · ${shown.length} changes, newest first`
      : shown[0].changed
        ? shown[0].latest
          ? 'Since previous check'
          : 'Last change between checks'
        : 'Since previous check';
  return { title, many, shown };
}

