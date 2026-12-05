// Script-first "Story" workflow.
// The script is the source of truth: one line = one beat (slot). A beat's length follows the
// reading time of its text, unless the line carries a fixed length like "[3s]". A line that is
// just "—" (or "-", "--") is a shot with no caption (3 s unless fixed).
// Each beat holds clips (source in-points + lengths) played back to back from the beat's start;
// any unfilled remainder of the beat is black. Clips longer than the beat are cut off at play
// time, never destroyed, so making a beat longer again brings the footage back.
import { readTime } from './captions.js';

const TAG = /\s*\[\s*(\d+(?:\.\d+)?)\s*s?\s*\]\s*/i;
const SILENT = /^(—|–|-{1,3})$/;
export const SILENT_DUR = 3;
export const MIN_BEAT = 0.5;

let seq = 0;
export const beatId = () => 'b' + Date.now().toString(36) + (seq++).toString(36);

/** Parse one script line. */
export function parseLine(line) {
  const m = line.match(TAG);
  const fixed = m ? Math.max(MIN_BEAT, +m[1]) : null;
  const text = line.replace(TAG, ' ').replace(/\s+/g, ' ').trim();
  const silent = !text || SILENT.test(text);
  return { text: silent ? '' : text, fixed, silent };
}
/** Key used to match script lines with existing beats (ignores a length tag). */
const keyOf = (line) => line.replace(TAG, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

export function beatDur(b) {
  const p = parseLine(b.line);
  if (p.fixed) return p.fixed;
  return p.silent ? SILENT_DUR : readTime(p.text);
}
export const beatText = (b) => parseLine(b.line).text;
export const isFixed = (b) => !!parseLine(b.line).fixed;

/** Rewrite a beat's line with a fixed length (or remove the tag with null). */
export function withLength(line, secs) {
  const base = line.replace(TAG, ' ').replace(/\s+/g, ' ').trim();
  if (secs === null) return base;
  const v = Math.round(secs * 10) / 10;
  return `${base || '—'} [${v}s]`;
}

/** Lines of the script that make beats (blank lines are ignored). */
export const scriptLines = (text) => text.split('\n').map(l => l.trim()).filter(Boolean);
export const beatsToScript = (beats) => beats.map(b => b.line).join('\n');

/**
 * Rebuild the beat list from edited script text, keeping the footage already chosen.
 * Lines that are unchanged keep their beat (matched in order, LCS); an edited line that sits
 * where an old one was takes over that beat's clips, so fixing a typo doesn't lose the shot.
 */
export function reconcile(oldBeats, text) {
  const lines = scriptLines(text);
  const a = oldBeats.map(b => keyOf(b.line)), b = lines.map(keyOf);
  const n = a.length, m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Int16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0, gapOld = [];
  const take = (line) => {
    const prev = gapOld.shift();
    return prev ? { ...prev, line } : { id: beatId(), line, clips: [] };
  };
  while (j < m) {
    if (i < n && a[i] === b[j]) { gapOld = []; out.push({ ...oldBeats[i], line: lines[j] }); i++; j++; }
    else if (i < n && L[i + 1][j] >= L[i][j + 1]) { gapOld.push(oldBeats[i]); i++; }
    else { out.push(take(lines[j])); j++; }
  }
  // A line that was moved (cut and pasted elsewhere) gets its old beat back.
  const used = new Set(out.map(x => x.id));
  const spare = oldBeats.filter(x => !used.has(x.id));
  return out.map(x => {
    if (oldBeats.some(o => o.id === x.id)) return x;
    const k = spare.findIndex(o => keyOf(o.line) === keyOf(x.line));
    return k < 0 ? x : { ...spare.splice(k, 1)[0], line: x.line };
  });
}

/** Clips of a beat as actually played (cut to the beat's length). */
export function playedClips(b) {
  const dur = beatDur(b);
  const out = [];
  let acc = 0;
  for (const c of b.clips) {
    if (acc >= dur - 1e-3) break;
    const len = Math.min(c.len, dur - acc);
    out.push({ ...c, len, o: acc });
    acc += len;
  }
  return { clips: out, filled: acc, dur };
}

/**
 * The story as a playlist in output order: [{o0, len, s, black, bi, ci}].
 * Black (unfilled) stretches still get a source position `s` so the hidden video can keep
 * playing through them; it's chosen to run straight into the next clip where possible.
 */
export function segments(beats, srcDuration) {
  const segs = [];
  let o = 0;
  beats.forEach((b, bi) => {
    const { clips, filled, dur } = playedClips(b);
    clips.forEach((c, ci) => { segs.push({ o0: o + c.o, len: c.len, s: c.s, black: false, bi, ci }); });
    if (dur - filled > 1e-3) segs.push({ o0: o + filled, len: dur - filled, s: null, black: true, bi, ci: -1 });
    o += dur;
  });
  for (let i = 0; i < segs.length; i++) {
    const g = segs[i];
    if (!g.black) continue;
    const next = segs.slice(i + 1).find(x => !x.black);
    const room = Math.max(0, srcDuration - g.len - 0.05);
    g.s = Math.min(room, Math.max(0, next ? next.s - g.len : 0));
  }
  return segs;
}
export const storyDuration = (beats) => beats.reduce((a, b) => a + beatDur(b), 0);

/** Captions derived from the beats. */
export function storyCaptions(beats) {
  const caps = [];
  let o = 0;
  for (const b of beats) {
    const dur = beatDur(b), text = beatText(b);
    if (text) caps.push({ id: b.id, text, start: o, dur });
    o += dur;
  }
  return caps;
}
export function beatStarts(beats) {
  const s = []; let o = 0;
  for (const b of beats) { s.push(o); o += beatDur(b); }
  return s;
}
/** Source ranges used by the story (for marking on the source timeline). */
export function usedRanges(beats) {
  const out = [];
  beats.forEach((b, bi) => { for (const c of playedClips(b).clips) out.push({ s: c.s, e: c.s + c.len, bi }); });
  return out;
}
/** Cut a segment list to the output limit. */
export function capSegments(segs, max) {
  const out = [];
  for (const g of segs) {
    if (g.o0 >= max - 1e-3) break;
    out.push({ ...g, len: Math.min(g.len, max - g.o0) });
  }
  return out;
}
