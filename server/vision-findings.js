/**
 * What the vision reviewer already named, in the shape a prompt can use.
 *
 * The reviewer looks at frames and answers with labels — short names with
 * normalized boxes — plus a one-line summary and the action it thinks comes
 * next. Every other prompt in the console (the plan, the between-step reading,
 * a replan) used to know only pixels and window titles, so a plan could name a
 * control it guessed at a coordinate, or invent a label that is not on screen.
 * These helpers turn the reviewer's reading into prompt text: the exact labels
 * it found, where they are, what it said, and what it suggested — so a step can
 * name a control the console has already seen.
 *
 * Pure on purpose: no engine, no model, no clock of its own, so a test can age a
 * reading without waiting and a prompt can be built without a desktop. A reading
 * that is too old to describe the current screen is dropped rather than quoted
 * as if it were live.
 */

export const FINDINGS_MAX_LABELS = 12;
/** Older than this and a reading describes a screen the run has already left. */
export const FINDINGS_MAX_AGE_MS = 150000;
/**
 * How far behind the frame being read a reading may be before it is dropped.
 *
 * The same number live control uses, defined here so both paths cannot drift:
 * the reviewer reads changed frames on a gap, so its newest reading is normally
 * a frame or two behind the one a step is judged against. Past that the screen
 * has moved and a summary quoted as current is worse than no summary.
 */
export const REVIEW_MAX_LAG = 3;

const clean = (value, limit) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
const clamp01 = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : 0;
};
/** A place in a reading as a share of the frame, so it cannot read as pixels. */
const percent = (value) => (Number.isFinite(Number(value)) ? `${Math.round(Number(value) * 100)}%` : '?');

/**
 * Said once in every brief that quotes a label's place. The reading's
 * coordinates are fractions of the frame, while a click step's params.x and
 * params.y are screen pixels: ““Save” at 0.75,0.12” reads like a point near the
 * corner, and a model that copies it clicks the wrong place. Percent, named as
 * a fraction of the frame, has no such reading.
 */
export const FINDINGS_POSITION_NOTE =
  'Positions below are fractions of the frame (0–100% across and down), not screen pixels: name the control in a click step, never pass these numbers as x/y';

/**
 * The reviewer's last reading plus the elements the engine still tracks, in one
 * object: `{ seq, at, ageMs, summary, next, labels: [{ text, at, seen }] }`.
 *
 * Tracked elements are preferred over the reading's own label names because the
 * engine keeps them current — a button that moved is still the same button, at
 * its new position — while the reading is a snapshot from the frame it read.
 */
export function reviewerFindings({
  review = null,
  elements = [],
  nowMs = Date.now(),
  maxAgeMs = FINDINGS_MAX_AGE_MS,
  maxLabels = FINDINGS_MAX_LABELS,
  frameSeq = null,
  maxLag = REVIEW_MAX_LAG,
} = {}) {
  const summary = clean(review?.summary, 400);
  const next = clean(review?.next, 300);
  const labels = [];
  const seen = new Set();
  for (const element of Array.isArray(elements) ? elements : []) {
    const text = clean(element?.label ?? element?.text, 80);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const x = clamp01(element.x);
    const y = clamp01(element.y);
    const w = clamp01(element.w);
    const h = clamp01(element.h);
    labels.push({
      text,
      x,
      y,
      w,
      h,
      // Rounded so a prompt does not show 0.12000000000000001 for a centre.
      at: { x: Math.round((x + w / 2) * 10000) / 10000, y: Math.round((y + h / 2) * 10000) / 10000 },
      seen: Math.max(1, Number(element.seen) || 1),
    });
    if (labels.length >= Math.max(1, Number(maxLabels) || FINDINGS_MAX_LABELS)) break;
  }
  if (!labels.length && !summary) return null;
  const at = typeof review?.at === 'string' && review.at ? review.at : null;
  const readAt = at ? Date.parse(at) : Number.NaN;
  const ageMs = Number.isFinite(readAt) ? Math.max(0, Number(nowMs) - readAt) : null;
  if (ageMs !== null && ageMs > Math.max(0, Number(maxAgeMs) || 0)) return null;
  const seq = Number(review?.seq);
  const readSeq = Number.isFinite(seq) && seq > 0 ? Math.round(seq) : null;
  const live = Math.round(Number(frameSeq));
  const liveSeq = Number.isFinite(live) && live > 0 ? live : null;
  // Frame provenance, not just age: a reading whose frame the caller can prove
  // is behind the frame being read is not about this screen any more. A summary
  // with no frame number cannot be placed in time at all, so it is dropped too;
  // the labels are kept because the engine tracks those live.
  const behind = readSeq !== null && liveSeq !== null ? Math.max(0, liveSeq - readSeq) : null;
  if (behind !== null && behind > Math.max(0, Number(maxLag) || 0)) return null;
  let current = summary;
  if (summary && readSeq === null && liveSeq !== null) current = '';
  if (!labels.length && !current) return null;
  return {
    seq: readSeq,
    liveSeq,
    behind,
    at,
    ageMs,
    summary: current,
    next: current ? next : '',
    labels,
  };
}

let source = null;

/**
 * Where `currentFindings` asks for the live reading. The reviewer registers
 * itself, so a plan or a replan can include what the console has named without
 * importing the vision engine — that module clears its frame directory when it
 * loads, which is the last side effect a planner should carry.
 */
export function setFindingsSource(provider) {
  source = typeof provider === 'function' ? provider : null;
}

/** The live findings, or null when nothing has been read (or nothing loaded). */
export function currentFindings(options = {}) {
  if (!source) return null;
  try {
    return source(options) || null;
  } catch {
    return null;
  }
}

/**
 * The findings as a short paragraph a prompt can quote: which frame was read and
 * how long ago, the labels with their place in the frame stated in percent, the
 * summary, and the reviewer's suggested next action. Empty when there is nothing
 * to say.
 */
export function findingsBrief(
  findings,
  { max = FINDINGS_MAX_LABELS, lead = 'The vision reviewer already named these controls on screen' } = {}
) {
  if (!findings) return '';
  const labels = Array.isArray(findings.labels) ? findings.labels.slice(0, Math.max(1, Number(max) || 1)) : [];
  const summary = clean(findings.summary, 400);
  if (!labels.length && !summary) return '';
  const age = Number.isFinite(findings.ageMs) ? Math.round(findings.ageMs / 1000) : null;
  const behind = Number.isFinite(findings.behind) ? Number(findings.behind) : null;
  const liveSeq = Number(findings.liveSeq) > 0 ? Math.round(Number(findings.liveSeq)) : null;
  // Which frame the reading describes, and how far that is from the one being
  // read now, in the same words live control uses. “Current” is only claimed
  // when the frames are the same one.
  const where = findings.seq
    ? behind === 0
      ? `frame #${findings.seq}, the current frame`
      : behind !== null && liveSeq
        ? `frame #${findings.seq}, ${behind} frame${behind === 1 ? '' : 's'} behind #${liveSeq}`
        : `frame #${findings.seq}`
    : '';
  const when = [where, age === null ? '' : age < 1 ? 'read just now' : `read ${age} s ago`]
    .filter(Boolean)
    .join(', ');
  const parts = [
    labels.length
      ? `${lead}${when ? ` (${when})` : ''}. ${FINDINGS_POSITION_NOTE}. ${labels
          .map(
            (label) =>
              `“${label.text}” at ${percent(label.at?.x)} across, ${percent(label.at?.y)} down, seen ${Math.max(
                1,
                Number(label.seen) || 1
              )}×`
          )
          .join('; ')}.`
      : `The vision reviewer read the screen${when ? ` (${when})` : ''} but has not pinned a control yet.`,
  ];
  if (summary) parts.push(`It read the screen as: ${summary}`);
  if (clean(findings.next, 300)) parts.push(`Its suggested next action: ${clean(findings.next, 300)}`);
  return parts.join('\n');
}
