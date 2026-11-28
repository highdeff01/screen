/**
 * What the reviewer found, as prompt text.
 *
 * The helpers are pure: a fixture reading stands in for the reviewer and the
 * engine's tracked elements, so these tests never load the vision engine (which
 * clears its frame directory when it loads) and never wait for a frame.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FINDINGS_MAX_AGE_MS,
  REVIEW_MAX_LAG,
  currentFindings,
  findingsBrief,
  reviewerFindings,
  setFindingsSource,
} from '../server/vision-findings.js';

function reading(extra = {}) {
  return {
    seq: 7,
    at: new Date(10_000).toISOString(),
    summary: 'An Export dialog is open with a Save button.',
    next: 'click Save',
    labels: ['Save', 'Cancel'],
    tracked: true,
    ms: 120,
    ...extra,
  };
}

const elements = [
  { label: 'Save', x: 0.7, y: 0.1, w: 0.1, h: 0.04, seen: 3 },
  { label: 'Cancel', x: 0.82, y: 0.1, w: 0.1, h: 0.04, seen: 1 },
];

test('tracked elements become labels with the centre a step can click', () => {
  const findings = reviewerFindings({ review: reading(), elements, nowMs: 12_000 });
  assert.equal(findings.seq, 7);
  assert.equal(findings.ageMs, 2000);
  assert.equal(findings.summary, 'An Export dialog is open with a Save button.');
  assert.equal(findings.next, 'click Save');
  assert.deepEqual(findings.labels.map((label) => label.text), ['Save', 'Cancel']);
  assert.deepEqual(findings.labels[0].at, { x: 0.75, y: 0.12 });
  assert.equal(findings.labels[0].seen, 3);
});

test('labels are de-duplicated, capped and read from the engine, not the echo', () => {
  const many = Array.from({ length: 30 }, (_, index) => ({ label: `Control ${index}`, x: 0, y: 0, w: 0.1, h: 0.1 }));
  const findings = reviewerFindings({
    review: reading(),
    elements: [...many, { label: 'Control 0', x: 0.9, y: 0.9, w: 0.1, h: 0.1, seen: 5 }],
    nowMs: 12_000,
  });
  assert.equal(findings.labels.length, 12, 'a prompt gets a bounded list');
  assert.equal(findings.labels.filter((label) => label.text === 'Control 0').length, 1, 'the same label is one control');
  assert.equal(findings.labels[0].seen, 1, 'the first occurrence is the one kept');

  // No tracked elements yet: the reading's own label names are still worth
  // quoting, they simply carry no place.
  const summaryOnly = reviewerFindings({ review: reading(), elements: [], nowMs: 12_000 });
  assert.deepEqual(summaryOnly.labels, []);
  assert.equal(summaryOnly.summary, 'An Export dialog is open with a Save button.');
});

test('a reading nothing has happened for is dropped, and an empty one is nothing', () => {
  assert.equal(reviewerFindings({ review: null, elements: [] }), null);
  assert.equal(reviewerFindings({ review: reading({ summary: '' }), elements: [] }), null, 'no summary and no labels is not a reading');

  const old = reviewerFindings({ review: reading(), elements, nowMs: 10_000 + FINDINGS_MAX_AGE_MS + 1 });
  assert.equal(old, null, 'a reading older than the window describes a screen the run has left');

  const edge = reviewerFindings({ review: reading(), elements, nowMs: 10_000 + FINDINGS_MAX_AGE_MS });
  assert.ok(edge, 'exactly at the window is still usable');
  assert.equal(edge.ageMs, FINDINGS_MAX_AGE_MS);

  // A reading with no timestamp cannot be aged, so it is not silently dropped.
  const undated = reviewerFindings({ review: reading({ at: null }), elements });
  assert.equal(undated.ageMs, null);
  assert.equal(undated.labels.length, 2);
});

test('the brief says which frame, how old, what was seen and what the reviewer suggested', () => {
  const findings = reviewerFindings({ review: reading(), elements, nowMs: 14_000 });
  const brief = findingsBrief(findings, { lead: 'Controls the vision reviewer already found' });
  assert.match(brief, /Controls the vision reviewer already found \(frame #7, read 4 s ago\)/);
  assert.match(brief, /“Save” at 75% across, 12% down, seen 3×/);
  assert.match(brief, /“Cancel” at 87% across, 12% down, seen 1×/);
  assert.match(brief, /It read the screen as: An Export dialog is open with a Save button\./);
  assert.match(brief, /Its suggested next action: click Save/);

  assert.equal(findingsBrief(null), '', 'no reading is no section');
  const empty = findingsBrief(reviewerFindings({ review: reading({ summary: '' }), elements: [{ label: '', x: 0, y: 0 }] }));
  assert.equal(empty, '');
});

test('a reading is placed against the frame being read, and dropped when that frame has moved on', () => {
  const onThisFrame = reviewerFindings({ review: reading(), elements, nowMs: 10_500, frameSeq: 7 });
  assert.equal(onThisFrame.behind, 0);
  assert.equal(onThisFrame.liveSeq, 7);
  assert.match(findingsBrief(onThisFrame), /frame #7, the current frame/);

  const justBehind = reviewerFindings({ review: reading(), elements, nowMs: 10_500, frameSeq: 10 });
  assert.equal(justBehind.behind, REVIEW_MAX_LAG, 'the same lag live control allows');
  const brief = findingsBrief(justBehind);
  assert.match(brief, /frame #7, 3 frames behind #10/);
  assert.doesNotMatch(brief, /the current frame/, 'a reading three frames back is not called current');

  assert.equal(
    reviewerFindings({ review: reading(), elements, nowMs: 10_500, frameSeq: REVIEW_MAX_LAG + 8 }),
    null,
    'past the lag the screen has moved and the reading is dropped'
  );
  // A reading with no frame number cannot be placed in time: its summary is not
  // offered as the current screen, while the labels the engine tracks stay.
  const unplaceable = reviewerFindings({ review: reading({ seq: null, labels: [] }), elements, nowMs: 10_500, frameSeq: 7 });
  assert.equal(unplaceable.summary, '');
  assert.equal(unplaceable.next, '');
  assert.deepEqual(unplaceable.labels.map((label) => label.text), ['Save', 'Cancel']);
});

test('a fresh reading with no labels still says what it saw, without inventing a control', () => {
  const brief = findingsBrief(reviewerFindings({ review: reading(), elements: [], nowMs: 10_500 }));
  assert.match(brief, /has not pinned a control yet/);
  assert.match(brief, /read the screen as: An Export dialog is open/);
  assert.doesNotMatch(brief, / at \d/, 'no label means no place is offered');
  assert.doesNotMatch(brief, /fractions of the frame/, 'no place means no unit note to explain');
});

test('a quoted place says it is a fraction of the frame, never a pixel coordinate', () => {
  const brief = findingsBrief(reviewerFindings({ review: reading(), elements, nowMs: 14_000 }));
  // The reading is normalized (0–1) while a click's params.x/y are pixels, so a
  // bare pair reads as a point near the top-left corner and invites a click there.
  assert.match(brief, /fractions of the frame \(0–100% across and down\), not screen pixels/);
  assert.match(brief, /never pass these numbers as x\/y/);
  assert.doesNotMatch(brief, /\(\s*0?\.\d+\s*,\s*0?\.\d+\s*\)/, 'no normalized pair is quoted as a point');
  assert.doesNotMatch(brief, /\bat \(?\d+\.\d+\s*,\s*\d+\.\d+/, 'no decimal pair is quoted as a point');
  assert.match(brief, /“Save” at \d+% across, \d+% down/);
});

test('the live reading is asked for through a registered source, never imported', () => {
  setFindingsSource(null);
  assert.equal(currentFindings(), null, 'nothing registered is no reading');

  setFindingsSource((options) => reviewerFindings({ review: reading(), elements, ...options }));
  assert.equal(currentFindings({ nowMs: 11_000 }).labels.length, 2);
  assert.equal(currentFindings({ nowMs: 11_000 + FINDINGS_MAX_AGE_MS + 1000 }), null, 'the source is given the caller’s clock');

  setFindingsSource(() => {
    throw new Error('the reviewer is not running');
  });
  assert.equal(currentFindings(), null, 'a broken reviewer is an absent reading, not a failed run');

  setFindingsSource(null);
});
