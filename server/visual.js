/**
 * Lightweight screen-state signatures used for per-step visual audits.
 * Signatures are small RGB grids, not full screenshots, so they can be
 * compared cheaply and retained in workflow memory without another image file.
 */

export function signatureHash(signature) {
  const cells = Array.isArray(signature?.cells) ? signature.cells : [];
  let hash = 2166136261;
  for (const cell of cells) {
    const value = String(cell);
    for (let index = 0; index < value.length; index++) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function diffSignatures(before, after) {
  const left = Array.isArray(before?.cells) ? before.cells : [];
  const right = Array.isArray(after?.cells) ? after.cells : [];
  const total = Math.max(left.length, right.length);
  if (!total) return { changedCells: 0, total: 0, changedPct: 0, meanDelta: 0, identical: true };
  let changedCells = 0;
  let deltaTotal = 0;
  for (let index = 0; index < total; index++) {
    const a = String(left[index] || '000000');
    const b = String(right[index] || '000000');
    let delta = 0;
    for (let channel = 0; channel < 3; channel++) {
      const av = parseInt(a.slice(channel * 2, channel * 2 + 2), 16) || 0;
      const bv = parseInt(b.slice(channel * 2, channel * 2 + 2), 16) || 0;
      delta += Math.abs(av - bv);
    }
    const mean = delta / 3;
    deltaTotal += mean;
    if (mean >= 10) changedCells++;
  }
  return {
    changedCells,
    total,
    changedPct: Math.round((changedCells / total) * 1000) / 10,
    meanDelta: Math.round((deltaTotal / total) * 10) / 10,
    identical: changedCells === 0,
  };
}

/** A cell counts as moved at this mean channel delta (0–255). */
const CELL_MOVED = 10;
const clamp01 = (value) => Math.max(0, Math.min(1, Number(value) || 0));

/**
 * Compare only the cells a normalized box (`{x, y, w, h}` within the frame)
 * covers.
 *
 * The screen-wide share is the wrong scale for a small control. A checkbox, a
 * radio button or a 20-pixel tab repaints a few pixels and leaves the rest of
 * the desktop exactly as it was, so `changedPct` reads 0 and a click that really
 * landed looks like a miss. Inside the box the action touched, any movement at
 * all is the answer.
 */
export function diffRegion(before, after, region, { threshold = 1 } = {}) {
  const cols = Math.max(1, Math.round(Number(after?.width) || Number(before?.width) || 0));
  const rows = Math.max(1, Math.round(Number(after?.height) || Number(before?.height) || 0));
  const left = Array.isArray(before?.cells) ? before.cells : [];
  const right = Array.isArray(after?.cells) ? after.cells : [];
  const empty = { cells: 0, changedCells: 0, changedPct: 0, peakDelta: 0, meanDelta: 0, moved: false };
  if (!left.length || !right.length || !region) return empty;
  const x = clamp01(region.x);
  const y = clamp01(region.y);
  const w = clamp01(region.w);
  const h = clamp01(region.h);
  if (!(w > 0) || !(h > 0)) return empty;
  const col0 = Math.min(cols - 1, Math.floor(x * cols));
  const col1 = Math.min(cols - 1, Math.max(col0, Math.ceil((x + w) * cols) - 1));
  const row0 = Math.min(rows - 1, Math.floor(y * rows));
  const row1 = Math.min(rows - 1, Math.max(row0, Math.ceil((y + h) * rows) - 1));
  let cells = 0;
  let changedCells = 0;
  let deltaTotal = 0;
  let peak = 0;
  for (let row = row0; row <= row1; row++) {
    for (let col = col0; col <= col1; col++) {
      const index = row * cols + col;
      const a = String(left[index] || '000000');
      const b = String(right[index] || '000000');
      let delta = 0;
      for (let channel = 0; channel < 3; channel++) {
        const av = parseInt(a.slice(channel * 2, channel * 2 + 2), 16) || 0;
        const bv = parseInt(b.slice(channel * 2, channel * 2 + 2), 16) || 0;
        delta += Math.abs(av - bv);
      }
      const mean = delta / 3;
      cells++;
      deltaTotal += mean;
      if (mean >= CELL_MOVED) changedCells++;
      if (mean > peak) peak = mean;
    }
  }
  if (!cells) return empty;
  return {
    cells,
    changedCells,
    changedPct: Math.round((changedCells / cells) * 1000) / 10,
    // The strongest movement in the box: one repainted control is enough, even
    // when no single cell crosses the whole-screen threshold.
    peakDelta: Math.round(peak * 10) / 10,
    meanDelta: Math.round((deltaTotal / cells) * 10) / 10,
    moved: peak >= Math.max(0, Number(threshold) || 0),
  };
}

export function shouldAuditVisual(step) {
  const type = String(step?.type || '');
  if (['screenshot', 'note', 'writeNote', 'readNote', 'move'].includes(type)) return false;
  if (type === 'clipboard' && !['paste', 'write', 'clear'].includes(String(step?.params?.action || '').toLowerCase())) return false;
  return true;
}

export function visualChangeMatters(step) {
  const type = String(step?.type || '');
  const name = String(step?.name || '');
  if (step?.params?.visualChange === 'none') return false;
  if (step?.params?.visualChange === 'required') return true;
  if (/copy|clipboard|select|clear|focus|assert|save note|read note/i.test(name)) return false;
  if (['clickElement', 'click', 'doubleClick', 'rightClick', 'type', 'launchApp', 'openUrl', 'installApp'].includes(type)) return true;
  return false;
}

export function summarizeVisual(step) {
  const visual = step?.visual;
  if (!visual) return null;
  return {
    changedPct: Number(visual.changedPct) || 0,
    meanDelta: Number(visual.meanDelta) || 0,
    noVisibleChange: Boolean(visual.noVisibleChange),
    beforeHash: visual.beforeHash || null,
    afterHash: visual.afterHash || null,
  };
}
