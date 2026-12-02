import { openSource } from './source.js';
import { Analyzer } from './analyze.js';
import * as R from './ranges.js';
import { placeCaption, layoutScript, readTime, drawCaptions, activeCaptions, fmtTime, clamp, setReadingSpeed, readingSpeed, DEFAULT_CPS } from './captions.js';
import { loadStyle, saveStyle, DEFAULT_STYLE, PRESETS } from './style.js';
import { BUNDLED, SYSTEM, registerBundledFonts, ensureFont, canUseLocalFonts, listLocalFamilies, fontLabel } from './fonts.js';
import { exportMp4, MAX_OUTPUT } from './export.js';

const $ = (s) => document.querySelector(s);
const video = $('#video');
const preview = $('#preview');
const pctx = preview.getContext('2d');
const srcTl = $('#srcTl');
const outTl = $('#outTl');

const pref = {
  get(k, d) { try { const v = localStorage.getItem('cutline:pref:' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('cutline:pref:' + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

// ------------------------------------------------------------------ state
const S = {
  src: null,
  an: null,             // Analyzer
  autoMarks: [],
  removedAuto: [],
  userMarks: [],
  ranges: [],
  captions: [],
  style: loadStyle(),
  mode: 'edit',
  inPoint: null,
  sensitivity: pref.get('sens', 0.5),
  detail: pref.get('detail', 'normal'),
  snap: pref.get('snap', '0'),
  capMode: pref.get('capMode2', 'loop') === 'live' ? 'live' : 'loop',  // while playing: 'loop' (default) | 'live'
  view: { s: 0, e: 1 },
  selCap: null,
  crop: null,           // {x,y,w,h} normalised to the source frame, or null
  cropping: false,
};
setReadingSpeed(pref.get('cps', DEFAULT_CPS));
const undoStack = [], redoStack = [];
let dirty = true;

window.cutline = S; // handy for debugging in devtools
window.cutlineIdle = () => anChain; // resolves when queued scene analysis has finished

// ------------------------------------------------------------------ helpers
function toast(msg, kind = '', ms = 4200) {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), ms);
}
const outDuration = () => R.totalDuration(S.ranges);
const fps = () => S.src?.fps || 30;
const marks = () => {
  const auto = S.autoMarks.filter(t => !S.removedAuto.some(r => Math.abs(r - t) < 1e-3));
  return [...new Set([...auto, ...S.userMarks].map(t => +t.toFixed(3)))].sort((a, b) => a - b);
};
function segmentAt(t) {
  const m = marks();
  let s = 0, e = S.src ? S.src.duration : 0;
  for (const x of m) { if (x <= t + 1e-3) s = x; else { e = x; break; } }
  return { s, e };
}

// ------------------------------------------------------------------ undo / redo
// Covers kept segments, markers, captions and caption style.
const snapshot = () => JSON.stringify({ r: S.ranges, u: S.userMarks, a: S.removedAuto, c: S.captions, st: S.style, cr: S.crop });
function restore(js) {
  const o = JSON.parse(js);
  S.ranges = o.r; S.userMarks = o.u; S.removedAuto = o.a; S.captions = o.c;
  if (JSON.stringify(o.cr ?? null) !== JSON.stringify(S.crop)) { S.crop = o.cr ?? null; sizePreview(); updateCropButton(); }
  if (o.st && JSON.stringify(o.st) !== JSON.stringify(S.style)) {
    S.style = o.st; saveStyle(S.style); syncStyleForm();
    ensureFont(S.style.font, S.style.weight).then(() => { dirty = true; });
  }
  changed();
}
function pushUndo(before) {
  if (before === snapshot()) return;
  undoStack.push(before); if (undoStack.length > 300) undoStack.shift();
  redoStack.length = 0;
  updateUndoButtons();
}
function mutate(fn) {
  const before = snapshot();
  fn();
  pushUndo(before);
  changed();
}
function undo() { if (!undoStack.length) return; redoStack.push(snapshot()); restore(undoStack.pop()); toast('Undone', '', 1200); }
function redo() { if (!redoStack.length) return; undoStack.push(snapshot()); restore(redoStack.pop()); toast('Redone', '', 1200); }
function updateUndoButtons() {
  $('#undoBtn').disabled = !undoStack.length;
  $('#redoBtn').disabled = !redoStack.length;
}

let saveTimer = 0;
function changed() {
  dirty = true;
  updateMeter();
  updateUndoButtons();
  renderCapList();
  drawTimelines();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveProject, 400);
}
function saveProject() {
  if (!S.src) return;
  try {
    localStorage.setItem('cutline:' + S.src.id, JSON.stringify({
      ranges: S.ranges, userMarks: S.userMarks, removedAuto: S.removedAuto,
      captions: S.captions, crop: S.crop, script: $('#scriptText').value, savedAt: Date.now(),
    }));
  } catch { /* quota — ignore */ }
}
function loadProject(id) {
  try { return JSON.parse(localStorage.getItem('cutline:' + id) || 'null'); } catch { return null; }
}

// ------------------------------------------------------------------ opening
async function open(arg) {
  const busy = $('#busy');
  busy.hidden = false;
  $('#busyText').textContent = arg instanceof File ? `Opening ${arg.name}…` : 'Connecting to stream…';
  cancelAnalysis();
  if (S.src) { S.src.dispose(); S.src = null; }
  try {
    const src = await openSource(arg, video);
    S.src = src;
    if (S.cropping) endCrop();
    Object.assign(S, { an: new Analyzer(src), autoMarks: [], removedAuto: [], userMarks: [], ranges: [], captions: [], inPoint: null, selCap: null, crop: null });
    undoStack.length = redoStack.length = 0;
    S.view = { s: 0, e: src.duration };
    const saved = loadProject(src.id);
    if (saved) {
      S.ranges = saved.ranges || []; S.userMarks = saved.userMarks || [];
      S.removedAuto = saved.removedAuto || []; S.captions = saved.captions || []; S.crop = saved.crop || null;
      $('#scriptText').value = saved.script || '';
      toast('Restored your previous edit of this video.');
    } else if (src.duration <= MAX_OUTPUT) {
      S.ranges = [{ s: 0, e: src.duration }];
    }
    document.body.classList.add('has-video');
    $('#emptyState').classList.add('hidden');
    $('#exportBtn').disabled = false;
    $('#srcInfo').textContent = `${src.name} · ${src.width}×${src.height} · ${src.fps.toFixed(2).replace(/\.00$/, '')} fps · ${fmtTime(src.duration)}${src.size ? ' · ' + fmtBytes(src.size) : ''}`;
    sizePreview();
    updateCropButton();
    changed();
    startAnalysis();
    if (!saved && src.duration > MAX_OUTPUT) {
      toast('Scrub to a moment and press Enter to keep that segment. Auto-markers split the video at scene shifts.', '', 7000);
    }
  } catch (err) {
    console.error(err);
    toast(err.message || String(err), 'err', 9000);
    if (!S.src) { $('#emptyState').classList.remove('hidden'); document.body.classList.remove('has-video'); }
  } finally {
    busy.hidden = true;
  }
}

// ------------------------------------------------------------------ analysis (serial job queue)
let anGen = 0, anChain = Promise.resolve(), anBusy = 0;
function cancelAnalysis() { anGen++; }
function queueJob(fn) {
  const gen = anGen;
  const signal = { get aborted() { return gen !== anGen; } };
  anChain = anChain.then(async () => {
    if (signal.aborted) return;
    anBusy++;
    try { await fn(signal); } catch (err) { console.error(err); }
    finally { anBusy--; refreshMarks(true); }
  });
}
let lastMarks = 0;
function refreshMarks(force = false) {
  if (!S.an) return;
  const now = performance.now();
  if (!force && now - lastMarks < 600) { drawTimelines(); return; }
  lastMarks = now;
  S.autoMarks = S.an.detect(S.sensitivity);
  if (!anBusy) $('#anaStatus').textContent = `${S.autoMarks.length} scene shifts · ${S.an.samples.length.toLocaleString()} frames analysed`;
  drawTimelines();
}
const jobOpts = (signal) => ({
  signal,
  onUpdate: () => refreshMarks(),
  onProgress: ({ phase, p }) => { $('#anaStatus').textContent = `${phase}… ${Math.round(p * 100)}%`; },
});
function detailJobs() {
  const an = S.an, d = S.src.duration;
  if (S.detail === 'fine') queueJob(sig => an.scan(0, d, 0.25, 8000, { ...jobOpts(sig), label: 'Fine scan' }));
  if (S.detail === 'frame') queueJob(sig => an.scan(0, d, 0, 20000, { ...jobOpts(sig), label: 'Frame-by-frame scan' }));
  localizeJobs();
}
function localizeJobs() {
  const an = S.an;
  for (let round = 0; round < 2; round++) {
    queueJob(async sig => { refreshMarks(true); await an.localize(S.autoMarks, jobOpts(sig)); });
  }
}
function startAnalysis() {
  const an = S.an;
  queueJob(async sig => { await an.coarse(jobOpts(sig)); an.coarseDone = !sig.aborted; });
  detailJobs();
}
function scanView() {
  if (!S.an) return;
  const { s, e } = S.view;
  const frames = Math.round((e - s) * fps());
  toast(frames > 4000
    ? `Scanning ${fmtTime(e - s)} of video (every ${Math.ceil(frames / 4000)} frames). Zoom in further for every frame.`
    : `Scanning ${frames.toLocaleString()} frames in view…`, '', 3500);
  queueJob(sig => S.an.scan(s, e, 0, 4000, { ...jobOpts(sig), label: 'Scanning view' }));
  localizeJobs();
}

function fmtBytes(b) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(b < 10 && i ? 1 : 0)} ${u[i]}`;
}

// ------------------------------------------------------------------ snapping
const SNAP_ORDER = ['0', 'frame', '0.5', '1', '2', '5', '10', '15', '30', '60'];
function snapStep() {
  if (S.snap === '0') return 0;
  if (S.snap === 'frame') return 1 / fps();
  return +S.snap;
}
function setSnap(v) {
  S.snap = String(v);
  $('#snapSel').value = S.snap;
  pref.set('snap', S.snap);
  drawTimelines();
}
const gridSnap = (t, step) => Math.round(t / step) * step;
/** Snap points other than the grid: markers, kept-range edges, in-point, playhead. */
function magnetPoints(exclude) {
  const pts = [...marks()];
  for (const r of S.ranges) pts.push(r.s, r.e);
  if (S.inPoint !== null) pts.push(S.inPoint);
  if (exclude !== 'playhead') pts.push(video.currentTime);
  return pts;
}
function magnet(t, tol, pts) {
  let best = null, bd = tol;
  for (const p of pts) { const d = Math.abs(p - t); if (d <= bd) { bd = d; best = p; } }
  return best;
}
/** Snap a position (source time) given the timeline scale in seconds per pixel. */
function snapPos(t, secPerPx, bypass, exclude) {
  const step = snapStep();
  if (!step || bypass) return t;
  const m = magnet(t, 8 * secPerPx, magnetPoints(exclude));
  return m ?? clamp(gridSnap(t, step), 0, S.src.duration);
}
/** Snap the far end of a range so its length is a whole number of snap steps (or hits a magnet). */
function snapLen(t0, t, secPerPx, bypass) {
  const step = snapStep();
  if (!step || bypass) return t;
  const m = magnet(t, 8 * secPerPx, magnetPoints());
  if (m !== null && m !== t0) return m;
  const n = Math.max(1, Math.round(Math.abs(t - t0) / step));
  return clamp(t0 + Math.sign(t - t0 || 1) * n * step, 0, S.src.duration);
}

// ------------------------------------------------------------------ playback
function curOut() { return R.srcToOutSnap(S.ranges, video.currentTime); }
function seek(t) {
  if (!S.src) return;
  video.currentTime = clamp(t, 0, S.src.duration - 0.001);
  dirty = true;
}
function play() {
  if (!S.src) return;
  if (S.mode === 'edit') {
    if (!S.ranges.length) { setMode('source'); toast('Nothing kept yet — previewing the full source.'); }
    else {
      const r = R.rangeAtOrAfter(S.ranges, video.currentTime);
      if (!r) seek(S.ranges[0].s);
      else if (video.currentTime < r.s) seek(r.s);
      if (curOut() >= MAX_OUTPUT - 0.05) seek(S.ranges[0].s);
    }
  }
  video.play().catch(err => toast('Playback failed: ' + err.message, 'err'));
}
function togglePlay() { video.paused ? play() : video.pause(); }
function setMode(m) {
  S.mode = m;
  $('#modeEdit').classList.toggle('on', m === 'edit');
  $('#modeSource').classList.toggle('on', m === 'source');
  const b = $('#modeBadge');
  b.textContent = m === 'edit' ? 'EDIT PREVIEW' : 'SOURCE';
  b.classList.toggle('source', m === 'source');
  dirty = true;
}
video.addEventListener('play', () => { $('#playBtn').textContent = '❚❚'; });
video.addEventListener('pause', () => { $('#playBtn').textContent = '▶'; dirty = true; });
video.addEventListener('seeked', () => { dirty = true; });

function enforceEditPlayback() {
  if (video.paused || S.mode !== 'edit' || !S.ranges.length) return;
  const t = video.currentTime;
  const r = R.rangeAtOrAfter(S.ranges, t);
  if (!r) { video.pause(); seek(S.ranges[0].s); return; }
  if (t < r.s - 0.02) video.currentTime = r.s;
  if (curOut() >= MAX_OUTPUT) { video.pause(); toast('Reached the 2:00 output limit.'); }
}

// ------------------------------------------------------------------ preview drawing
function sizePreview() {
  if (!S.src) return;
  const v = $('#viewer').getBoundingClientRect();
  const c = S.cropping || !S.crop ? { w: 1, h: 1 } : S.crop;
  const a = (S.src.width * c.w) / (S.src.height * c.h);
  const cw = Math.min(v.width, v.height * a), ch = cw / a;
  const dpr = devicePixelRatio || 1;
  preview.style.width = cw + 'px';
  preview.style.height = ch + 'px';
  const iw = Math.min(Math.round(S.src.width * c.w), Math.round(cw * dpr));
  preview.width = iw; preview.height = Math.round(iw / a);
  dirty = true;
}
new ResizeObserver(() => { sizePreview(); sizeTimelines(); }).observe($('#viewer'));

// The style sample only appears while you're actually styling: Style tab visible,
// video paused, and the pointer is over the style panel or you changed a setting
// in the last few seconds. It is never part of the export.
const SAMPLE = { id: '__sample', text: 'Sample caption — this is how it will look', start: 0, dur: 1e9 };
let styleHover = false, styleTouchedAt = 0, sampleShown = false;
function wantSample(o) {
  const tab = $('#tab-style');
  if (tab.hidden || !tab.offsetParent) return false;        // tab or whole panel not visible
  if (!video.paused) return false;
  if (!styleHover && performance.now() - styleTouchedAt > 3500) return false;
  return o === null || !activeCaptions(S.captions, o).length;
}

let capEls = [];
function finishFrame(t, o) {
  $('#tSrc').textContent = fmtTime(t, true);
  $('#tOut').textContent = o === null ? '—' : fmtTime(o, true);
  const act = new Set(o === null ? [] : activeCaptions(S.captions, o).map(c => c.id));
  for (const el of capEls) el.classList.toggle('active', act.has(el.dataset.id));
  followPlayhead();
  drawTimelines();
}
function frame() {
  enforceEditPlayback();
  enforceLoop();
  if (S.src) {
    const t = video.currentTime;
    const o = R.srcToOut(S.ranges, t);
    const sample = wantSample(o);
    if (sample !== sampleShown) dirty = true;
    if (dirty || !video.paused) {
      dirty = false;
      sampleShown = sample;
      const W = preview.width, H = preview.height;
      pctx.fillStyle = '#000'; pctx.fillRect(0, 0, W, H);
      if (video.readyState >= 2) {
        const c = !S.cropping && S.crop;
        if (c) pctx.drawImage(video, c.x * video.videoWidth, c.y * video.videoHeight, c.w * video.videoWidth, c.h * video.videoHeight, 0, 0, W, H);
        else pctx.drawImage(video, 0, 0, W, H);
      }
      if (S.cropping) { drawCropOverlay(W, H); finishFrame(t, o); }
      else {
      if (o === null && S.mode === 'source') { // dim material that isn't in the edit
        pctx.fillStyle = 'rgba(0,0,0,0.35)'; pctx.fillRect(0, 0, W, H);
        pctx.fillStyle = 'rgba(255,255,255,.75)'; pctx.font = `600 ${Math.max(11, H * 0.03)}px system-ui`;
        pctx.textAlign = 'left'; pctx.textBaseline = 'top';
        pctx.fillText('not in edit', H * 0.03, H * 0.03);
      }
      if (o !== null) drawCaptions(pctx, W, H, S.captions, S.style, o);
      const lw = loopWindow();
      if (lw && o !== null) { // live draft of the caption being typed
        pctx.save(); pctx.globalAlpha = 0.92;
        drawCaptions(pctx, W, H, [{ id: '__draft', text: capInput.value, start: lw.start, dur: lw.end - lw.start - 0.4 }], S.style, o);
        pctx.restore();
        const label = '⟲ LOOPING — Enter to place, Esc to cancel';
        pctx.font = `600 ${Math.max(11, H * 0.026)}px system-ui`;
        const tw = pctx.measureText(label).width, pad = H * 0.012, fh = Math.max(11, H * 0.026);
        const lx = W - H * 0.03 - tw - pad * 2, ly = H * 0.03;
        pctx.fillStyle = 'rgba(20,16,40,0.85)'; roundRect(pctx, lx, ly, tw + pad * 2, fh + pad * 2, pad);
        pctx.fillStyle = '#c9b8ff'; pctx.textAlign = 'left'; pctx.textBaseline = 'top';
        pctx.fillText(label, lx + pad, ly + pad);
      }
      if (sample) {
        // loop the sample so animations can be previewed
        const animated = S.style.anim && S.style.anim !== 'none';
        SAMPLE.dur = animated ? 3 : 1e9;
        drawCaptions(pctx, W, H, [SAMPLE], S.style, animated ? (performance.now() / 1000) % 3.6 : 1);
        if (animated) dirty = true;
      }
      finishFrame(t, o);
      }
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);


// ------------------------------------------------------------------ crop (whole video)
// Landscape only: crops are never taller than they are wide.
const ASPECTS = { free: null, '16:9': 16 / 9, '21:9': 21 / 9, '4:3': 4 / 3 };
let cropAspect = 'free', cropDraft = null, cropBefore = null, cropDrag = null;
function updateCropButton() {
  const b = $('#cropBtn');
  b.classList.toggle('on', !!S.crop || S.cropping);
  b.textContent = S.crop ? 'Crop ✓' : 'Crop';
  b.title = S.crop ? `Cropped to ${Math.round(S.crop.w * (S.src?.width || 0))}×${Math.round(S.crop.h * (S.src?.height || 0))} px — click to change (C)` : 'Crop the whole video (C)';
}
function startCrop() {
  if (!S.src || S.cropping) return;
  video.pause();
  document.activeElement?.blur?.();
  S.cropping = true;
  cropBefore = snapshot();
  cropDraft = S.crop ? { ...S.crop } : { x: 0, y: 0, w: 1, h: 1 };
  document.body.classList.add('cropping');
  $('#cropBar').hidden = false;
  setCropAspect(cropAspect, false);
  sizePreview(); updateCropButton(); updateCropInfo();
}
function endCrop(apply = true) {
  if (!S.cropping) return;
  S.cropping = false;
  document.body.classList.remove('cropping');
  $('#cropBar').hidden = true;
  if (apply) {
    const full = cropDraft.w > 0.999 && cropDraft.h > 0.999;
    S.crop = full ? null : roundCrop(cropDraft);
    pushUndo(cropBefore);
    changed();
  }
  sizePreview(); updateCropButton();
}
function roundCrop(c) {
  // whole, even pixel sizes so the encoder is happy
  const W = S.src.width, H = S.src.height;
  const px = Math.round(c.x * W), py = Math.round(c.y * H);
  const pw = Math.max(16, Math.round(c.w * W / 2) * 2), ph = Math.max(16, Math.round(c.h * H / 2) * 2);
  return { x: px / W, y: py / H, w: Math.min(pw, W - px) / W, h: Math.min(ph, H - py) / H };
}
function setCropAspect(a, refit = true) {
  cropAspect = a;
  for (const b of $('#cropAspect').querySelectorAll('button')) b.classList.toggle('on', b.dataset.a === a);
  if (refit && ASPECTS[a]) cropDraft = fitAspect(cropDraft, ASPECTS[a]);
  updateCropInfo(); dirty = true;
}
/** Largest rect of the given output aspect, centred on c, inside the frame. */
function fitAspect(c, A) {
  const r = S.src.width / S.src.height;            // normalised w/h → pixels
  let w = c.w, h = (c.w * r) / A;
  if (h > c.h) { h = c.h; w = (c.h * A) / r; }
  if (w > 1) { w = 1; h = r / A; } if (h > 1) { h = 1; w = A / r; }
  const cx = c.x + c.w / 2, cy = c.y + c.h / 2;
  return { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h };
}
function updateCropInfo() {
  if (!cropDraft) return;
  const c = roundCrop(cropDraft);
  $('#cropInfo').textContent = `${Math.round(c.w * S.src.width)} × ${Math.round(c.h * S.src.height)} px`;
}
function drawCropOverlay(W, H) {
  const c = cropDraft, x = c.x * W, y = c.y * H, w = c.w * W, h = c.h * H;
  pctx.fillStyle = 'rgba(0,0,0,0.6)';
  pctx.fillRect(0, 0, W, y); pctx.fillRect(0, y + h, W, H - y - h);
  pctx.fillRect(0, y, x, h); pctx.fillRect(x + w, y, W - x - w, h);
  pctx.strokeStyle = 'rgba(255,255,255,0.35)'; pctx.lineWidth = 1;
  for (let i = 1; i < 3; i++) { // rule of thirds
    pctx.beginPath(); pctx.moveTo(x + (w * i) / 3, y); pctx.lineTo(x + (w * i) / 3, y + h); pctx.stroke();
    pctx.beginPath(); pctx.moveTo(x, y + (h * i) / 3); pctx.lineTo(x + w, y + (h * i) / 3); pctx.stroke();
  }
  pctx.strokeStyle = '#ff5a36'; pctx.lineWidth = Math.max(2, W / 500);
  pctx.strokeRect(x, y, w, h);
  pctx.fillStyle = '#fff';
  const hs = Math.max(8, W / 90);
  for (const [hx, hy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h], [x + w / 2, y], [x + w / 2, y + h], [x, y + h / 2], [x + w, y + h / 2]]) {
    pctx.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
  }
}
function cropPoint(e) {
  const r = preview.getBoundingClientRect();
  return { x: clamp((e.clientX - r.left) / r.width, 0, 1), y: clamp((e.clientY - r.top) / r.height, 0, 1), sx: r.width, sy: r.height };
}
function cropHit(p) {
  const c = cropDraft, tx = 12 / p.sx, ty = 12 / p.sy;
  const L = Math.abs(p.x - c.x) < tx, Rr = Math.abs(p.x - (c.x + c.w)) < tx;
  const T = Math.abs(p.y - c.y) < ty, B = Math.abs(p.y - (c.y + c.h)) < ty;
  const inX = p.x > c.x - tx && p.x < c.x + c.w + tx, inY = p.y > c.y - ty && p.y < c.y + c.h + ty;
  const edge = (T && inX ? 'n' : B && inX ? 's' : '') + (L && inY ? 'w' : Rr && inY ? 'e' : '');
  if (edge) return edge;
  const full = c.w > 0.999 && c.h > 0.999;          // nothing cropped yet: dragging draws a new box
  if (!full && p.x > c.x && p.x < c.x + c.w && p.y > c.y && p.y < c.y + c.h) return 'move';
  return 'new';
}
preview.addEventListener('pointerdown', (e) => {
  if (!S.cropping) return;
  e.stopPropagation();
  preview.setPointerCapture(e.pointerId);
  const p = cropPoint(e);
  cropDrag = { mode: cropHit(p), p0: p, c0: { ...cropDraft } };
  if (cropDrag.mode === 'new') cropDrag.c0 = { x: p.x, y: p.y, w: 0, h: 0 };
});
preview.addEventListener('pointermove', (e) => {
  if (!S.cropping) return;
  const p = cropPoint(e);
  if (!cropDrag) {
    const m = cropHit(p);
    preview.style.cursor = m === 'move' ? 'move' : m === 'new' ? 'crosshair' : `${m}-resize`;
    return;
  }
  const { mode, p0, c0 } = cropDrag;
  const dx = p.x - p0.x, dy = p.y - p0.y;
  let { x, y, w, h } = c0;
  if (mode === 'move') { x = clamp(c0.x + dx, 0, 1 - w); y = clamp(c0.y + dy, 0, 1 - h); }
  else if (mode === 'new') {
    x = Math.min(p0.x, p.x); y = Math.min(p0.y, p.y); w = Math.abs(p.x - p0.x); h = Math.abs(p.y - p0.y);
  } else {
    let x1 = c0.x, y1 = c0.y, x2 = c0.x + c0.w, y2 = c0.y + c0.h;
    if (mode.includes('w')) x1 = clamp(c0.x + dx, 0, x2 - 0.02);
    if (mode.includes('e')) x2 = clamp(x2 + dx, x1 + 0.02, 1);
    if (mode.includes('n')) y1 = clamp(c0.y + dy, 0, y2 - 0.02);
    if (mode.includes('s')) y2 = clamp(y2 + dy, y1 + 0.02, 1);
    x = x1; y = y1; w = x2 - x1; h = y2 - y1;
  }
  const A = ASPECTS[cropAspect];
  if (A && mode !== 'move') {
    // Keep the output aspect. Anchor = the corner/edge opposite the one being dragged.
    const r = S.src.width / S.src.height;          // converts normalised w/h to pixel aspect
    let ax, ay, sx, sy;
    if (mode === 'new') { ax = p0.x; ay = p0.y; sx = p.x >= p0.x ? 1 : -1; sy = p.y >= p0.y ? 1 : -1; }
    else {
      sx = mode.includes('w') ? -1 : 1; sy = mode.includes('n') ? -1 : 1;
      ax = sx < 0 ? c0.x + c0.w : c0.x; ay = sy < 0 ? c0.y + c0.h : c0.y;
    }
    const vertOnly = mode === 'n' || mode === 's', horizOnly = mode === 'e' || mode === 'w';
    if (vertOnly) w = (h * A) / r; else h = (w * r) / A;
    const availW = vertOnly || horizOnly ? 1 : (sx > 0 ? 1 - ax : ax);
    const availH = vertOnly || horizOnly ? 1 : (sy > 0 ? 1 - ay : ay);
    if (h > availH) { h = availH; w = (h * A) / r; }
    if (w > availW) { w = availW; h = (w * r) / A; }
    if (w > 1) { w = 1; h = (w * r) / A; }
    if (h > 1) { h = 1; w = (h * A) / r; }
    if (vertOnly) { x = clamp(c0.x + c0.w / 2 - w / 2, 0, 1 - w); y = sy > 0 ? c0.y : c0.y + c0.h - h; }
    else if (horizOnly) { y = clamp(c0.y + c0.h / 2 - h / 2, 0, 1 - h); x = sx > 0 ? c0.x : c0.x + c0.w - w; }
    else { x = sx > 0 ? ax : ax - w; y = sy > 0 ? ay : ay - h; }
    x = clamp(x, 0, 1 - w); y = clamp(y, 0, 1 - h);
  }
  if (!A && mode !== 'move' && w > 0 && h > 0) {
    // Free crop: allow any shape that is at least as wide as it is tall (in pixels).
    const r = S.src.width / S.src.height;
    if ((w * r) / h < 1) {
      const nh = w * r;
      const topEdge = mode === 'new' ? p.y < p0.y : mode.includes('n');
      if (topEdge) y = y + h - nh;
      h = nh;
    }
  }
  if (w > 0.01 && h > 0.01) cropDraft = { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) };
  updateCropInfo(); dirty = true;
});
preview.addEventListener('pointerup', () => { cropDrag = null; });
$('#cropBtn').addEventListener('click', () => S.cropping ? endCrop() : startCrop());
$('#cropDone').addEventListener('click', () => endCrop());
$('#cropReset').addEventListener('click', () => { cropDraft = { x: 0, y: 0, w: 1, h: 1 }; setCropAspect('free'); });
$('#cropAspect').addEventListener('click', (e) => { const a = e.target.dataset.a; if (a) setCropAspect(a); });

// ------------------------------------------------------------------ meter
function updateMeter() {
  const d = outDuration();
  $('#meterFill').style.width = Math.min(100, d / MAX_OUTPUT * 100) + '%';
  $('#meterText').textContent = `${fmtTime(d)} / 2:00`;
  $('#meter').classList.toggle('over', d > MAX_OUTPUT);
  $('#meter').title = d > MAX_OUTPUT
    ? `Kept material is ${fmtTime(d)} — only the first 2:00 will be exported.`
    : 'Length of the exported video (max 2:00)';
}

// ------------------------------------------------------------------ timelines
const DPR = () => devicePixelRatio || 1;
function sizeTimelines() {
  for (const c of [srcTl, outTl]) {
    const r = c.getBoundingClientRect();
    c.width = Math.round(r.width * DPR()); c.height = Math.round(r.height * DPR());
  }
  drawTimelines();
}
let tlQueued = false;
function drawTimelines() {
  if (tlQueued) return;
  tlQueued = true;
  requestAnimationFrame(() => { tlQueued = false; drawSrcTl(); drawOutTl(); });
}

const SG = { ruler: [0, 16], strip: [16, 78], graph: [78, 96], band: [98, 120] };
const tx = (t, w) => (t - S.view.s) / (S.view.e - S.view.s) * w;
const xt = (x, w) => S.view.s + x / w * (S.view.e - S.view.s);

function drawGrid(ctx, w, h, t0, t1, toX, y0) {
  const step = snapStep();
  if (!step) return;
  const pxPer = w / (t1 - t0);
  let g = step;
  while (g * pxPer < 6) g *= 2;                 // keep lines at least 6 px apart
  ctx.fillStyle = 'rgba(76,201,240,0.13)';
  for (let t = Math.ceil(t0 / g) * g; t <= t1; t += g) ctx.fillRect(Math.round(toX(t)), y0, 1, h - y0);
}

function drawSrcTl() {
  const c = srcTl, ctx = c.getContext('2d'), dpr = DPR();
  const w = c.width / dpr, h = c.height / dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#0b0c0f'; ctx.fillRect(0, 0, w, h);
  if (!S.src) return;
  const dur = S.src.duration;
  const an = S.an;

  // ruler
  const span = S.view.e - S.view.s;
  const step = niceStep(span / (w / 90));
  ctx.fillStyle = '#6b7080'; ctx.font = '10px ui-monospace, Menlo, monospace'; ctx.textBaseline = 'top';
  ctx.strokeStyle = '#262a33'; ctx.lineWidth = 1;
  for (let t = Math.ceil(S.view.s / step) * step; t <= S.view.e; t += step) {
    const x = Math.round(tx(t, w)) + 0.5;
    ctx.beginPath(); ctx.moveTo(x, 10); ctx.lineTo(x, 16); ctx.stroke();
    ctx.fillText(fmtTime(t, step < 1), x + 3, 2);
  }

  // filmstrip
  const [sy, ey] = SG.strip, sh = ey - sy;
  const aspect = S.src.width / S.src.height;
  const tw = Math.max(24, sh * aspect);
  if (an?.thumbs.length) {
    for (let x = 0; x < w; x += tw) {
      const t = xt(x + tw / 2, w);
      if (t > dur) break;
      const bmp = an.thumbAt(t);
      if (bmp) ctx.drawImage(bmp, x, sy, tw - 1, sh);
    }
  } else {
    ctx.fillStyle = '#16181d'; ctx.fillRect(0, sy, Math.min(w, tx(dur, w)), sh);
  }
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  let prev = 0;
  for (const r of [...S.ranges, { s: dur, e: dur }]) {
    const a = tx(prev, w), b = tx(r.s, w);
    if (b > a) ctx.fillRect(a, sy, b - a, sh);
    prev = r.e;
  }

  // change graph: per-pixel max of the scene-change score
  const [gy, gey] = SG.graph, gh = gey - gy;
  ctx.fillStyle = '#121419'; ctx.fillRect(0, gy, w, gh);
  if (an && an.samples.length > 1) {
    const cols = new Float32Array(Math.ceil(w) + 1);
    let maxS = 0.2;
    for (const s of an.samples) {
      const x = Math.floor(tx(s.t, w));
      if (x < 0 || x > w) continue;
      if (s.score > cols[x]) cols[x] = s.score;
      if (s.score > maxS) maxS = s.score;
    }
    ctx.fillStyle = 'rgba(255,176,32,0.45)';
    for (let x = 0; x < cols.length; x++) {
      if (!cols[x]) continue;
      const hh = Math.max(1, (cols[x] / maxS) * (gh - 2));
      ctx.fillRect(x, gey - hh, 1, hh);
    }
  }

  drawGrid(ctx, w, h, S.view.s, S.view.e, (t) => tx(t, w), sy);

  // keep lane
  const [by, bey] = SG.band, bh = bey - by;
  ctx.fillStyle = '#15171c'; ctx.fillRect(0, by, Math.min(w, tx(dur, w)), bh);
  const ms = marks();
  for (const r of S.ranges) {
    const a = tx(r.s, w), b = tx(r.e, w);
    if (b < 0 || a > w) continue;
    ctx.fillStyle = 'rgba(61,220,132,0.9)';
    ctx.fillRect(a, by + 2, Math.max(1.5, b - a), bh - 4);
    if (b - a > 40) {
      ctx.fillStyle = '#0b2a18'; ctx.font = '600 10px system-ui'; ctx.textBaseline = 'middle';
      ctx.fillText(fmtDur(r.e - r.s), Math.max(a, 0) + 4, by + bh / 2);
    }
  }
  if (outDuration() > MAX_OUTPUT) {
    const capS = R.outToSrc(S.ranges, MAX_OUTPUT);
    ctx.fillStyle = 'rgba(255,77,109,0.7)';
    for (const r of S.ranges) {
      const a = tx(Math.max(r.s, capS), w), b = tx(r.e, w);
      if (r.e > capS && b > a) ctx.fillRect(a, by + 2, b - a, bh - 4);
    }
  }
  if (hover.t !== null && hover.y >= SG.strip[0]) {
    const seg = segmentAt(hover.t);
    ctx.strokeStyle = 'rgba(255,255,255,0.55)'; ctx.lineWidth = 1;
    ctx.strokeRect(tx(seg.s, w) + 0.5, sy + 0.5, tx(seg.e, w) - tx(seg.s, w) - 1, bey - sy - 1);
  }

  // markers
  for (const t of ms) {
    const x = Math.round(tx(t, w)) + 0.5;
    if (x < -2 || x > w + 2) continue;
    const isUser = S.userMarks.some(u => Math.abs(u - t) < 1e-3);
    ctx.strokeStyle = isUser ? '#4cc9f0' : '#ffb020'; ctx.lineWidth = isUser ? 2 : 1.25;
    ctx.beginPath(); ctx.moveTo(x, sy); ctx.lineTo(x, bey); ctx.stroke();
    ctx.fillStyle = ctx.strokeStyle;
    ctx.beginPath(); ctx.moveTo(x - 4, sy); ctx.lineTo(x + 4, sy); ctx.lineTo(x, sy + 5); ctx.fill();
  }
  if (S.inPoint !== null) {
    const x = tx(S.inPoint, w);
    ctx.fillStyle = '#3ddc84';
    ctx.fillRect(x, sy, 2, bey - sy);
    ctx.font = '700 10px system-ui'; ctx.textBaseline = 'top'; ctx.fillText('IN', x + 4, sy + 2);
  }
  const px = tx(video.currentTime, w);
  ctx.fillStyle = '#ff5a36'; ctx.fillRect(px - 1, 0, 2, h);
  ctx.beginPath(); ctx.moveTo(px - 5, 0); ctx.lineTo(px + 5, 0); ctx.lineTo(px, 7); ctx.fill();
  if (drag?.kind === 'paint') {
    const a = tx(Math.min(drag.t0, drag.t1), w), b = tx(Math.max(drag.t0, drag.t1), w);
    ctx.fillStyle = drag.erase ? 'rgba(255,77,109,.5)' : 'rgba(61,220,132,.5)';
    ctx.fillRect(a, by, b - a, bh);
    ctx.fillStyle = '#fff'; ctx.font = '600 11px system-ui'; ctx.textBaseline = 'bottom';
    ctx.fillText(fmtDur(Math.abs(drag.t1 - drag.t0)), a + 4, by - 2);
  }
}

function fmtDur(s) { return s >= 60 ? fmtTime(s, true) : `${s < 10 ? s.toFixed(1) : (Math.abs(s - Math.round(s)) < 0.05 ? Math.round(s) : s.toFixed(1))}s`; }
function niceStep(x) {
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
  return steps.find(s => s >= x) || 7200;
}

// output timeline geometry
const OG = { clips: [4, 36], caps: [42, 72] };
function outScale(w) { return w / Math.max(10, Math.min(Math.max(outDuration(), MAX_OUTPUT * 0.25), outDuration() * 1.02 + 1)); }

function drawOutTl() {
  const c = outTl, ctx = c.getContext('2d'), dpr = DPR();
  const w = c.width / dpr, h = c.height / dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0b0c0f'; ctx.fillRect(0, 0, w, h);
  if (!S.src) return;
  const k = outScale(w);
  const [cy, cey] = OG.clips, ch = cey - cy;
  const aspect = S.src.width / S.src.height;
  const tw = Math.max(20, ch * aspect);
  let acc = 0;
  for (const r of S.ranges) {
    const a = acc * k, b = (acc + r.e - r.s) * k;
    ctx.save(); ctx.beginPath(); ctx.rect(a, cy, b - a, ch); ctx.clip();
    ctx.fillStyle = '#1b2a22'; ctx.fillRect(a, cy, b - a, ch);
    if (S.an?.thumbs.length) {
      for (let x = a; x < b; x += tw) {
        const bmp = S.an.thumbAt(r.s + (x - a + tw / 2) / k);
        if (bmp) ctx.drawImage(bmp, x, cy, tw, ch);
      }
    }
    if (b - a > 34) { // clip length label
      const label = fmtDur(r.e - r.s);
      ctx.font = '600 10px system-ui'; ctx.textBaseline = 'top';
      const lw = ctx.measureText(label).width + 8;
      ctx.fillStyle = 'rgba(0,0,0,0.65)'; ctx.fillRect(a + 2, cy + 2, lw, 14);
      ctx.fillStyle = '#e8e9ec'; ctx.fillText(label, a + 6, cy + 4);
    }
    ctx.restore();
    ctx.fillStyle = '#3ddc84'; ctx.fillRect(a, cey - 2, b - a, 2);
    ctx.fillStyle = '#0b0c0f'; ctx.fillRect(b - 1, cy, 2, ch);
    acc += r.e - r.s;
  }
  if (!S.ranges.length) {
    ctx.fillStyle = '#6b7080'; ctx.font = '12px system-ui'; ctx.textBaseline = 'middle';
    ctx.fillText('Nothing kept yet — press Enter on a segment, or drag on the green lane above.', 10, (cy + cey) / 2);
  }
  if (acc > MAX_OUTPUT) {
    ctx.fillStyle = 'rgba(255,77,109,0.35)';
    ctx.fillRect(MAX_OUTPUT * k, 0, w, h);
    ctx.fillStyle = '#ff4d6d'; ctx.fillRect(MAX_OUTPUT * k - 1, 0, 2, h);
    ctx.font = '600 10px system-ui'; ctx.textBaseline = 'top'; ctx.fillText('2:00 limit', MAX_OUTPUT * k + 4, 2);
  }
  const [ky, key] = OG.caps, kh = key - ky;
  ctx.fillStyle = '#121419'; ctx.fillRect(0, ky, w, kh);
  drawGrid(ctx, w, h, 0, w / k, (t) => t * k, ky);
  ctx.font = '11px system-ui'; ctx.textBaseline = 'middle';
  for (const cap of S.captions) {
    const a = cap.start * k, b = (cap.start + cap.dur) * k;
    const sel = cap.id === S.selCap;
    const over = cap.start >= Math.min(acc, MAX_OUTPUT);
    ctx.fillStyle = over ? '#4a2230' : sel ? '#2b4f63' : '#2a2f3a';
    roundRect(ctx, a, ky + 2, Math.max(3, b - a - 1), kh - 4, 4);
    ctx.fillStyle = sel ? '#4cc9f0' : '#59606e';
    ctx.fillRect(a, ky + 2, 2, kh - 4);
    ctx.save(); ctx.beginPath(); ctx.rect(a + 4, ky, Math.max(0, b - a - 8), kh); ctx.clip();
    ctx.fillStyle = '#e8e9ec'; ctx.fillText(cap.text.replace(/\|/g, ' '), a + 6, ky + kh / 2);
    ctx.restore();
  }
  const o = R.srcToOut(S.ranges, video.currentTime);
  if (o !== null) { ctx.fillStyle = '#ff5a36'; ctx.fillRect(o * k - 1, 0, 2, h); }
  else { ctx.fillStyle = 'rgba(255,90,54,.45)'; const so = curOut() * k; ctx.fillRect(so - 1, 0, 2, h); }
}
function roundRect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x, y, w, h, r) : ctx.rect(x, y, w, h); ctx.fill(); }

function followPlayhead() {
  if (!S.src || video.paused || drag) return;
  const t = video.currentTime, span = S.view.e - S.view.s;
  if (t > S.view.e - span * 0.05 || t < S.view.s) setView(t - span * 0.1, t + span * 0.9);
}
function setView(s, e) {
  const dur = S.src.duration;
  const span = clamp(e - s, Math.min(1, dur), dur);
  s = clamp(s, 0, dur - span);
  S.view = { s, e: s + span };
  drawTimelines();
}
function zoom(f, anchorT) {
  if (!S.src) return;
  const a = anchorT ?? video.currentTime;
  setView(a - (a - S.view.s) * f, a + (S.view.e - a) * f);
}

// --- source timeline interaction
const hover = { t: null, y: 0 };
let drag = null;
function tlPos(e, c) {
  const r = c.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width };
}
const bypassSnap = (e) => e.ctrlKey || e.metaKey;
srcTl.addEventListener('pointermove', (e) => {
  if (!S.src) return;
  const p = tlPos(e, srcTl);
  const spp = (S.view.e - S.view.s) / p.w;
  hover.t = clamp(xt(p.x, p.w), 0, S.src.duration); hover.y = p.y;
  const seg = segmentAt(hover.t);
  const kept = R.coverage(S.ranges, seg.s, seg.e) > 0.5;
  $('#hoverInfo').textContent = `${fmtTime(hover.t, true)} · segment ${fmtTime(seg.s, true)}–${fmtTime(seg.e, true)} (${fmtDur(seg.e - seg.s)})${kept ? ' · kept' : ''}`;
  if (drag?.kind === 'scrub') seek(snapPos(hover.t, spp, bypassSnap(e), 'playhead'));
  if (drag?.kind === 'paint') { drag.t1 = snapLen(drag.t0, hover.t, spp, bypassSnap(e)); drag.moved ||= Math.abs(p.x - drag.x0) > 4; }
  if (drag?.kind === 'pan') { const dt = (drag.x0 - p.x) * spp; setView(drag.v.s + dt, drag.v.e + dt); }
  drawTimelines();
});
srcTl.addEventListener('pointerleave', () => { hover.t = null; $('#hoverInfo').textContent = ''; drawTimelines(); });
srcTl.addEventListener('pointerdown', (e) => {
  if (!S.src) return;
  srcTl.setPointerCapture(e.pointerId);
  const p = tlPos(e, srcTl);
  const spp = (S.view.e - S.view.s) / p.w;
  const raw = clamp(xt(p.x, p.w), 0, S.src.duration);
  if (e.button === 1) { drag = { kind: 'pan', x0: p.x, v: { ...S.view } }; return; }
  if (p.y >= SG.band[0] - 2) {
    const t0 = snapPos(raw, spp, bypassSnap(e));
    drag = { kind: 'paint', t0, t1: t0, raw0: raw, x0: p.x, erase: e.shiftKey || e.altKey, moved: false };
  } else { drag = { kind: 'scrub' }; seek(snapPos(raw, spp, bypassSnap(e), 'playhead')); }
});
srcTl.addEventListener('pointerup', () => {
  if (drag?.kind === 'paint') {
    const d = drag;
    if (!d.moved) toggleSegment(d.raw0);
    else mutate(() => { S.ranges = d.erase ? R.subtractRange(S.ranges, d.t0, d.t1) : R.addRange(S.ranges, d.t0, d.t1); });
  }
  drag = null; drawTimelines();
});
srcTl.addEventListener('dblclick', (e) => {
  if (!S.src) return;
  const p = tlPos(e, srcTl);
  if (p.y < SG.band[0]) addMarker(snapPos(clamp(xt(p.x, p.w), 0, S.src.duration), (S.view.e - S.view.s) / p.w, bypassSnap(e)));
});
srcTl.addEventListener('wheel', (e) => {
  if (!S.src) return;
  e.preventDefault();
  const p = tlPos(e, srcTl);
  if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    const d = (e.shiftKey ? e.deltaY : e.deltaX) / p.w * (S.view.e - S.view.s);
    setView(S.view.s + d, S.view.e + d);
  } else {
    zoom(Math.exp(e.deltaY * 0.0022), xt(p.x, p.w));
  }
}, { passive: false });

// --- output timeline interaction (seek + caption move/resize)
/** Snap an output-time value for caption editing: other captions' edges, clip boundaries, playhead, grid. */
function snapOut(o, secPerPx, bypass, selfId) {
  const step = snapStep();
  if (!step || bypass) return o;
  const pts = [];
  for (const c of S.captions) if (c.id !== selfId) pts.push(c.start, c.start + c.dur);
  let acc = 0; for (const r of S.ranges) { pts.push(acc); acc += r.e - r.s; } pts.push(acc);
  const ph = R.srcToOut(S.ranges, video.currentTime); if (ph !== null) pts.push(ph);
  return magnet(o, 8 * secPerPx, pts) ?? Math.max(0, gridSnap(o, step));
}
outTl.addEventListener('pointerdown', (e) => {
  if (!S.src) return;
  const p = tlPos(e, outTl), k = outScale(p.w);
  const o = p.x / k;
  if (p.y >= OG.caps[0]) {
    const hit = [...S.captions].reverse().find(c => p.x >= c.start * k - 4 && p.x <= (c.start + c.dur) * k + 4);
    if (hit) {
      outTl.setPointerCapture(e.pointerId);
      const a = hit.start * k, b = (hit.start + hit.dur) * k;
      const mode = Math.abs(p.x - a) < 7 ? 'l' : Math.abs(p.x - b) < 7 ? 'r' : 'move';
      const ripple = e.shiftKey && mode === 'move'
        ? S.captions.filter(c => c.id !== hit.id && c.start >= hit.start).map(c => ({ c, start: c.start }))
        : [];
      drag = { kind: 'cap', id: hit.id, mode, x0: p.x, start: hit.start, dur: hit.dur, ripple, before: snapshot(), moved: false };
      S.selCap = hit.id;
      renderCapList(); scrollCapIntoView(hit.id);
      return;
    }
    S.selCap = null; renderCapList();
  }
  outTl.setPointerCapture(e.pointerId);
  drag = { kind: 'oscrub' };
  if (S.ranges.length) seek(R.outToSrc(S.ranges, clamp(snapOut(o, 1 / k, bypassSnap(e)), 0, outDuration() - 0.001)));
});
outTl.addEventListener('pointermove', (e) => {
  if (!S.src) return;
  const p = tlPos(e, outTl), k = outScale(p.w);
  if (!drag) {
    const onCap = p.y >= OG.caps[0] && S.captions.find(c => Math.abs(p.x - c.start * k) < 7 || Math.abs(p.x - (c.start + c.dur) * k) < 7);
    outTl.style.cursor = onCap ? 'ew-resize' : p.y >= OG.caps[0] ? 'grab' : 'crosshair';
    return;
  }
  const by = bypassSnap(e), spp = 1 / k;
  if (drag.kind === 'oscrub' && S.ranges.length) seek(R.outToSrc(S.ranges, clamp(snapOut(p.x / k, spp, by), 0, outDuration() - 0.001)));
  if (drag.kind === 'cap') {
    const cap = S.captions.find(c => c.id === drag.id);
    const d = (p.x - drag.x0) / k;
    drag.moved ||= Math.abs(p.x - drag.x0) > 2;
    if (drag.mode === 'move') {
      let ns = Math.max(0, drag.start + d);
      // snap whichever edge lands closer to a snap point
      const sStart = snapOut(ns, spp, by, cap.id), sEnd = snapOut(ns + cap.dur, spp, by, cap.id) - cap.dur;
      ns = Math.abs(sEnd - ns) < Math.abs(sStart - ns) ? Math.max(0, sEnd) : sStart;
      const delta = ns - drag.start;
      cap.start = ns;
      for (const r of drag.ripple) r.c.start = Math.max(0, r.start + delta);
    } else if (drag.mode === 'l') {
      const ns = clamp(snapOut(drag.start + d, spp, by, cap.id), 0, drag.start + drag.dur - 0.4);
      cap.dur = drag.start + drag.dur - ns; cap.start = ns; cap.manual = true;
    } else {
      const ne = snapOut(drag.start + drag.dur + d, spp, by, cap.id);
      cap.dur = Math.max(0.4, ne - drag.start); cap.manual = true;
    }
    dirty = true; drawTimelines();
    if (drag.moved && drag.mode === 'move') seek(R.outToSrc(S.ranges, cap.start + 0.01));
  }
});
outTl.addEventListener('pointerup', () => {
  if (drag?.kind === 'cap' && drag.moved) {
    S.captions.sort((a, b) => a.start - b.start);
    pushUndo(drag.before);
    changed();
  } else if (drag?.kind === 'cap') {
    const cap = S.captions.find(c => c.id === drag.id);
    if (cap) seek(R.outToSrc(S.ranges, cap.start + 0.01));
  }
  drag = null;
});

// ------------------------------------------------------------------ segment ops
function toggleSegment(t) {
  if (!S.src) return;
  const seg = segmentAt(t);
  const kept = R.coverage(S.ranges, seg.s, seg.e) > 0.5;
  mutate(() => { S.ranges = kept ? R.subtractRange(S.ranges, seg.s, seg.e) : R.addRange(S.ranges, seg.s, seg.e); });
  if (!kept && outDuration() > MAX_OUTPUT) toast(`Kept material is now ${fmtTime(outDuration())} — export stops at 2:00.`);
}
function dropSegment(t) {
  const seg = segmentAt(t);
  mutate(() => { S.ranges = R.subtractRange(S.ranges, seg.s, seg.e); });
}
function keepFixed(t, backwards) {
  const L = snapStep() >= 0.5 ? snapStep() : 5;
  const a = backwards ? Math.max(0, t - L) : t;
  const b = backwards ? t : Math.min(S.src.duration, t + L);
  mutate(() => { S.ranges = R.addRange(S.ranges, a, b); });
  toast(`Kept ${fmtDur(b - a)} (${fmtTime(a, true)}–${fmtTime(b, true)})`, '', 2000);
}
function addMarker(t) {
  mutate(() => { if (!marks().some(m => Math.abs(m - t) < 0.02)) S.userMarks.push(+t.toFixed(3)); S.userMarks.sort((a, b) => a - b); });
}
function removeNearestMarker(t) {
  const ms = marks();
  if (!ms.length) return;
  const nearest = ms.reduce((a, b) => Math.abs(b - t) < Math.abs(a - t) ? b : a);
  const tol = Math.max(0.75, (S.view.e - S.view.s) * 0.015);
  if (Math.abs(nearest - t) > tol) { toast('No marker near the playhead.'); return; }
  mutate(() => {
    const ui = S.userMarks.findIndex(u => Math.abs(u - nearest) < 1e-3);
    if (ui >= 0) S.userMarks.splice(ui, 1); else S.removedAuto.push(nearest);
  });
}
function jumpMarker(dir) {
  const t = video.currentTime;
  const ms = [0, ...marks(), S.src.duration];
  const target = dir > 0 ? ms.find(m => m > t + 0.02) : [...ms].reverse().find(m => m < t - 0.02);
  if (target !== undefined) seek(target);
}

// ------------------------------------------------------------------ captions UI
const capInput = $('#capInput');
let anchorOut = null, autoPaused = false, loopArmed = false;
function setCapMode(m) {
  S.capMode = m; pref.set('capMode2', m);
  $('#capModeLive').classList.toggle('on', m === 'live');
  $('#capModeLoop').classList.toggle('on', m === 'loop');
}
$('#capModeLive').addEventListener('click', () => setCapMode('live'));
$('#capModeLoop').addEventListener('click', () => setCapMode('loop'));
capInput.addEventListener('input', () => {
  if (capInput.value && anchorOut === null) {
    anchorOut = curOut(); // the caption starts where you started typing
    // Loop only if the video was playing when you started typing; if paused it simply stays paused.
    loopArmed = !video.paused && S.capMode === 'loop';
  }
  if (!capInput.value) { anchorOut = null; loopArmed = false; }
  dirty = true;
});
/** Loop mode: the stretch being captioned = from where you started typing, as long as the draft takes to read. */
function loopWindow() {
  if (!loopArmed || S.capMode !== 'loop' || anchorOut === null || !capInput.value.trim() || !S.ranges.length) return null;
  const end = Math.min(anchorOut + Math.max(2, readTime(capInput.value)) + 0.4, outDuration());
  return { start: anchorOut, end: Math.max(end, anchorOut + 0.5) };
}
function enforceLoop() {
  const w = loopWindow();
  if (!w || video.paused) return;
  const o = curOut();
  if (o >= w.end - 0.02 || o < w.start - 0.25) seek(R.outToSrc(S.ranges, w.start));
}
capInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (loopArmed && capInput.value) { capInput.value = ''; anchorOut = null; loopArmed = false; dirty = true; return; } // stop looping, keep playing
    capInput.blur(); if (autoPaused) { play(); autoPaused = false; } return;
  }
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const text = capInput.value.trim();
  if (!text) return;
  if (!S.src) { toast('Open a video first.'); return; }
  if (!S.ranges.length) { toast('Keep at least one segment first — captions are timed on the edited video.'); return; }
  const lastEnd = S.captions.reduce((m, c) => Math.max(m, c.start + c.dur), 0);
  const start = e.shiftKey ? lastEnd : (anchorOut ?? curOut());
  mutate(() => {
    const res = placeCaption(S.captions, text, start, Math.min(outDuration(), MAX_OUTPUT));
    S.captions = res.captions;
    S.selCap = res.placed.id;
  });
  capInput.value = ''; anchorOut = null; loopArmed = false;
  if (autoPaused) { play(); autoPaused = false; }
});
$('#capForm').addEventListener('submit', e => e.preventDefault());

function renderCapList() {
  const list = $('#capList');
  if (document.activeElement?.closest?.('#capList')) return; // don't clobber while editing
  list.innerHTML = '';
  capEls = [];
  if (!S.captions.length) {
    list.innerHTML = '<p class="muted pad">No captions yet. Type in the box under the video and press Enter, or paste a script below.</p>';
    return;
  }
  const limit = Math.min(outDuration(), MAX_OUTPUT);
  for (const c of S.captions) {
    const row = document.createElement('div');
    row.className = 'cap' + (c.id === S.selCap ? ' sel' : '') + (c.start >= limit ? ' overflow' : '');
    row.dataset.id = c.id;
    row.innerHTML = `<button class="when" title="Jump here"><b>${fmtTime(c.start, true)}</b>${c.dur.toFixed(1)}s</button><textarea rows="1" spellcheck="true"></textarea><button class="del" title="Delete caption">×</button>`;
    const ta = row.querySelector('textarea');
    ta.value = c.text;
    const fit = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; };
    requestAnimationFrame(fit);
    let before = null;
    ta.addEventListener('focus', () => { before = snapshot(); S.selCap = c.id; });
    ta.addEventListener('input', () => {
      c.text = ta.value.replace(/\n/g, ' ');
      if (!c.manual) c.dur = readTime(c.text);
      fit(); dirty = true; drawTimelines();
    });
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); ta.blur(); } });
    ta.addEventListener('blur', () => {
      if (!c.text.trim()) S.captions = S.captions.filter(x => x !== c);
      if (before) pushUndo(before);
      setTimeout(changed, 0);
    });
    row.querySelector('.when').addEventListener('click', () => { S.selCap = c.id; seek(R.outToSrc(S.ranges, c.start + 0.01)); renderCapList(); });
    row.querySelector('.del').addEventListener('click', () => mutate(() => { S.captions = S.captions.filter(x => x.id !== c.id); }));
    list.appendChild(row);
    capEls.push(row);
  }
}
function scrollCapIntoView(id) { $('#capList').querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' }); }

function scriptNote(end) {
  const out = Math.min(outDuration(), MAX_OUTPUT);
  $('#scriptNote').textContent = end > out
    ? `Captions run to ${fmtTime(end)}, past the end of the edit (${fmtTime(out)}). Drag them into place, or keep more video.`
    : `Placed back-to-back up to ${fmtTime(end)}. Drag captions on the Output track to move them; Shift-drag moves all later ones too.`;
}
$('#scriptLayout').addEventListener('click', () => {
  if (!outDuration()) { toast('Keep at least one segment first.'); return; }
  const res = layoutScript($('#scriptText').value.split('\n'), 0);
  if (!res.captions.length) { toast('The script is empty.'); return; }
  if (S.captions.length && !confirm(`Replace the ${S.captions.length} existing caption(s)?`)) return;
  mutate(() => { S.captions = res.captions; });
  scriptNote(res.end);
});
$('#scriptAppend').addEventListener('click', () => {
  const lastEnd = S.captions.reduce((m, c) => Math.max(m, c.start + c.dur), 0);
  const res = layoutScript($('#scriptText').value.split('\n'), lastEnd);
  if (!res.captions.length) return;
  mutate(() => { S.captions = S.captions.concat(res.captions); });
  scriptNote(res.end);
});
$('#capClear').addEventListener('click', () => { if (S.captions.length && confirm('Delete all captions?')) mutate(() => { S.captions = []; }); });

// ------------------------------------------------------------------ style panel
registerBundledFonts();
const fontSel = $('#fontSelect');
let localFamilies = [];
function buildFontSelect() {
  const cur = S.style.font;
  fontSel.innerHTML = '';
  const group = (label) => { const g = document.createElement('optgroup'); g.label = label; fontSel.appendChild(g); return g; };
  const opt = (g, value, text) => { const o = document.createElement('option'); o.value = value; o.textContent = text; g.appendChild(o); };
  const byGroup = {};
  for (const f of BUNDLED) (byGroup[f.group] ||= []).push(f);
  const names = { Sans: 'Sans serif', Display: 'Display / headline', Serif: 'Serif', Mono: 'Monospace', Hand: 'Handwritten & script' };
  for (const [k, list] of Object.entries(byGroup)) { const g = group(names[k] || k); for (const f of list) opt(g, f.id, f.label); }
  const sys = group('System fonts (vary by computer)');
  for (const f of SYSTEM) opt(sys, f.id, f.label);
  let last = sys;
  if (canUseLocalFonts()) {
    last = group('Fonts on this computer');
    const fams = new Set(localFamilies);
    if (cur?.startsWith('local:')) fams.add(cur.slice(6));
    for (const fam of [...fams].sort()) opt(last, 'local:' + fam, fam);
    opt(last, '__local', localFamilies.length ? '↻ Reload installed fonts…' : 'Choose from installed fonts…');
  }
  fontSel.value = cur;
  if (fontSel.value !== cur) { // saved font not available here (e.g. a local font from another computer)
    opt(last, cur, fontLabel(cur) + ' (not found)');
    fontSel.value = cur;
  }
  $('#fontNote').textContent = cur?.startsWith('local:')
    ? 'Installed font: looks right on this computer only (the export is fine).'
    : SYSTEM.some(f => f.id === cur) ? 'System font: may look different on other computers.' : '';
}
async function pickLocalFonts() {
  try {
    localFamilies = await listLocalFamilies();
    toast(`${localFamilies.length} installed font families added to the Font list.`, '', 3500);
  } catch (err) {
    toast('Could not read installed fonts' + (err?.name === 'NotAllowedError' ? ' (permission denied).' : '.'), 'err');
  }
  buildFontSelect();
  fontSel.focus();
}

const styleForm = $('#styleForm');
function syncStyleForm() {
  buildFontSelect();
  for (const el of styleForm.querySelectorAll('[data-k]')) {
    if (el === fontSel) continue;
    const v = S.style[el.dataset.k];
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
  }
  for (const o of styleForm.querySelectorAll('output[data-o]')) {
    const k = o.dataset.o, v = S.style[k];
    o.textContent = k === 'raisedAngle' ? `${v}°` : k === 'size' ? `${(+v).toFixed(2).replace(/0$/, '')}%` : `${v}%`;
  }
  const col = S.style.color.toLowerCase();
  let isSwatch = false;
  for (const b of document.querySelectorAll('#swatches button')) {
    const on = b.dataset.color.toLowerCase() === col;
    b.classList.toggle('on', on); isSwatch ||= on;
  }
  const custom = document.querySelector('#swatches .custom');
  custom.classList.toggle('on', !isSwatch);
  custom.style.background = isSwatch ? '' : S.style.color;
  for (const b of document.querySelectorAll('#posGrid button')) {
    b.classList.toggle('on', b.dataset.pos === S.style.position && b.dataset.al === S.style.align);
  }
  $('#posLabel').textContent = `${S.style.position[0].toUpperCase() + S.style.position.slice(1)} ${S.style.align === 'center' ? 'centre' : S.style.align}`;
  for (const el of styleForm.querySelectorAll('[data-when]')) {
    const w = el.dataset.when, neg = w.startsWith('!'), key = w.replace('!', '');
    const val = key.includes('=') ? String(S.style[key.split('=')[0]]) === key.split('=')[1]
      : key === 'box' ? S.style.box !== 'none' : !!S.style[key];
    el.classList.toggle('off', neg ? val : !val);
  }
}
function styleChanged() {
  styleTouchedAt = performance.now();
  saveStyle(S.style); syncStyleForm(); dirty = true;
  ensureFont(S.style.font, S.style.weight).then(() => { dirty = true; });
  updateUndoButtons();
}
// Sliders and colour pickers fire many 'input' events; group them into one undo step.
let styleBefore = null;
styleForm.addEventListener('input', (e) => {
  const el = e.target; const k = el.dataset.k; if (!k) return;
  let v = el.type === 'checkbox' ? el.checked : el.value;
  if (k === 'font' && v === '__local') { fontSel.value = S.style.font; pickLocalFonts(); return; }
  if (typeof DEFAULT_STYLE[k] === 'number') v = +v;
  if (!styleBefore) styleBefore = snapshot();
  S.style[k] = v;
  styleChanged();
});
styleForm.addEventListener('change', () => { if (styleBefore) { pushUndo(styleBefore); styleBefore = null; } });
$('#presets').addEventListener('click', (e) => {
  const p = e.target.dataset.preset; if (!p) return;
  // presets change the look, but keep your chosen colours
  mutate(() => { S.style = { ...PRESETS[p], color: S.style.color, edgeAuto: S.style.edgeAuto, strokeColor: S.style.strokeColor, anim: S.style.anim, hlColor: S.style.hlColor }; });
  styleChanged();
});
$('#swatches').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  mutate(() => { S.style.color = b.dataset.color; });
  styleChanged();
});
$('#styleReset').addEventListener('click', () => { mutate(() => { S.style = { ...DEFAULT_STYLE }; }); styleChanged(); });
const styleTab = $('#tab-style');
styleTab.addEventListener('pointerenter', () => { styleHover = true; });
styleTab.addEventListener('pointerleave', () => { styleHover = false; styleTouchedAt = performance.now(); });
syncStyleForm();
ensureFont(S.style.font, S.style.weight).then(() => { dirty = true; });


// reading speed
const cpsRange = $('#cpsRange');
function showCps() { cpsRange.value = readingSpeed(); $('#cpsOut').textContent = `${readingSpeed()} chars/s`; }
cpsRange.addEventListener('input', () => { setReadingSpeed(cpsRange.value); pref.set('cps', readingSpeed()); showCps(); });
$('#retime').addEventListener('click', () => {
  if (!S.captions.length) return;
  mutate(() => {
    const caps = S.captions.map(c => ({ ...c, dur: c.manual ? c.dur : readTime(c.text) })).sort((a, b) => a.start - b.start);
    // keep order; push later captions back if a longer one would now overlap them
    for (let i = 1; i < caps.length; i++) {
      const p = caps[i - 1];
      if (caps[i].start < p.start + p.dur) caps[i].start = p.start + p.dur;
    }
    S.captions = caps;
  });
  toast(`Re-timed captions at ${readingSpeed()} chars/s.`, '', 2000);
});
showCps();

// position grid (top / middle / bottom × left / centre / right)
$('#posGrid').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  mutate(() => { S.style.position = b.dataset.pos; S.style.align = b.dataset.al; });
  styleChanged();
});

// ------------------------------------------------------------------ tabs, buttons
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('.tab').forEach(t => { t.hidden = t.id !== 'tab-' + b.dataset.tab; });
  if (b.dataset.tab === 'style') styleTouchedAt = performance.now();
  dirty = true;
}));
$('#undoBtn').addEventListener('click', undo);
$('#redoBtn').addEventListener('click', redo);
$('#playBtn').addEventListener('click', togglePlay);
$('#modeEdit').addEventListener('click', () => setMode('edit'));
$('#modeSource').addEventListener('click', () => setMode('source'));
$('#zoomIn').addEventListener('click', () => zoom(0.5));
$('#zoomOut').addEventListener('click', () => zoom(2));
$('#zoomFit').addEventListener('click', () => S.src && setView(0, S.src.duration));
$('#sens').value = S.sensitivity;
$('#sens').addEventListener('input', (e) => { S.sensitivity = +e.target.value; pref.set('sens', S.sensitivity); refreshMarks(true); });
$('#detailSel').value = S.detail;
$('#detailSel').addEventListener('change', (e) => {
  S.detail = e.target.value; pref.set('detail', S.detail);
  e.target.blur();
  if (!S.src) return;
  cancelAnalysis();
  const an = S.an;
  if (!an.coarseDone) queueJob(async sig => { await an.coarse(jobOpts(sig)); an.coarseDone = !sig.aborted; });
  detailJobs();
});
$('#scanView').addEventListener('click', scanView);
$('#snapSel').value = S.snap;
$('#snapSel').addEventListener('change', (e) => { setSnap(e.target.value); e.target.blur(); });
$('#keepAll').addEventListener('click', () => S.src && mutate(() => { S.ranges = [{ s: 0, e: S.src.duration }]; }));
$('#keepNone').addEventListener('click', () => S.src && mutate(() => { S.ranges = []; }));
$('#preview').addEventListener('click', () => { if (!S.cropping) togglePlay(); });
setCapMode(S.capMode);

$('#fileInput').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) open(f); e.target.value = ''; });
$('#urlForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const u = $('#urlInput').value.trim();
  if (!u) return;
  try { new URL(u); } catch { toast('That doesn\'t look like a URL.', 'err'); return; }
  open(u);
});
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  const f = [...(e.dataTransfer?.files || [])].find(f => f.type.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv|ts)$/i.test(f.name));
  if (f) open(f);
  else {
    const url = e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain');
    if (url && /^https?:/.test(url)) { $('#urlInput').value = url; open(url); }
  }
});

// ------------------------------------------------------------------ keyboard
window.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  const typing = (tag === 'INPUT' && !['range', 'checkbox', 'color', 'file'].includes(e.target.type)) || tag === 'TEXTAREA' || tag === 'SELECT';
  if (typing || $('#exportDlg').open) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
  if (mod && e.key.toLowerCase() === 'e') { e.preventDefault(); doExport(); return; }
  if (mod) return;
  if (e.key === 'g' || e.key === 'G') {
    e.preventDefault();
    const i = SNAP_ORDER.indexOf(S.snap);
    setSnap(SNAP_ORDER[(i + (e.shiftKey ? -1 : 1) + SNAP_ORDER.length) % SNAP_ORDER.length]);
    toast(`Snap: ${$('#snapSel').selectedOptions[0].textContent}`, '', 1200);
    return;
  }
  if (!S.src) return;
  if (S.cropping) {
    if (e.key === 'Enter' || e.key === 'c' || e.key === 'C') { e.preventDefault(); endCrop(); }
    else if (e.key === 'Escape') { e.preventDefault(); endCrop(false); }
    return;
  }
  if (e.key === 'c' || e.key === 'C') { e.preventDefault(); startCrop(); return; }
  const t = video.currentTime, fstep = 1 / fps();
  const step = snapStep();
  const k = e.key;
  const handled = () => e.preventDefault();
  switch (k) {
    case ' ': handled(); togglePlay(); break;
    case 'ArrowRight': handled(); video.pause();
      seek(e.altKey ? t + 10 : e.shiftKey ? (step ? Math.floor(t / step + 1e-6) * step + step : t + 1) : t + fstep); break;
    case 'ArrowLeft': handled(); video.pause();
      seek(e.altKey ? t - 10 : e.shiftKey ? (step ? Math.ceil(t / step - 1e-6) * step - step : t - 1) : t - fstep); break;
    case ']': handled(); jumpMarker(1); break;
    case '[': handled(); jumpMarker(-1); break;
    case 'Home': handled(); seek(0); break;
    case 'End': handled(); seek(S.src.duration); break;
    case 'Enter': case 's': case 'S': handled(); toggleSegment(t); break;
    case 'x': case 'X': handled(); dropSegment(t); break;
    case 'm': case 'M': handled(); addMarker(t); break;
    case 'f': case 'F': handled(); keepFixed(t, e.shiftKey); break;
    case 'r': case 'R': handled(); scanView(); break;
    case 'Backspace': case 'Delete':
      handled();
      if (S.selCap) { const id = S.selCap; mutate(() => { S.captions = S.captions.filter(c => c.id !== id); S.selCap = null; }); }
      else removeNearestMarker(t);
      break;
    case 'i': case 'I':
      handled();
      // in-point snaps only to a nearby marker/edge, never a whole grid step away
      S.inPoint = step ? (magnet(t, 0.25, magnetPoints('playhead')) ?? t) : t;
      toast('In-point set. Move to the end and press O.', '', 2500); drawTimelines();
      break;
    case 'o': case 'O': {
      handled();
      if (S.inPoint === null) { toast('Press I at the start first.'); break; }
      const a = S.inPoint;
      const b = step ? clamp(a + Math.sign(t - a || 1) * Math.max(1, Math.round(Math.abs(t - a) / step)) * step, 0, S.src.duration) : t;
      S.inPoint = null;
      mutate(() => { S.ranges = R.addRange(S.ranges, a, b); });
      toast(`Kept ${fmtDur(Math.abs(b - a))}`, '', 1500);
      break;
    }
    case 'Tab': handled(); setMode(S.mode === 'edit' ? 'source' : 'edit'); break;
    case '/': case 't': case 'T': handled(); capInput.focus(); break;
    case 'Escape': S.selCap = null; S.inPoint = null; renderCapList(); drawTimelines(); break;
    case '=': case '+': zoom(0.5); break;
    case '-': case '_': zoom(2); break;
    default: return;
  }
});

// ------------------------------------------------------------------ export
const dlg = $('#exportDlg');
let exportAbort = null;
$('#exportBtn').addEventListener('click', doExport);
async function doExport() {
  if (!S.src || exportAbort) return;
  if (!S.ranges.length) { toast('Nothing kept yet. Select segments to include first.'); return; }
  if (!('VideoEncoder' in window)) { toast('This browser lacks WebCodecs video encoding. Use a current Chrome, Edge or Safari.', 'err', 8000); return; }
  video.pause();
  const ranges = R.capRanges(S.ranges, MAX_OUTPUT);
  const over = outDuration() > MAX_OUTPUT;
  $('#expTitle').textContent = 'Exporting…';
  $('#expBar').style.width = '0%';
  $('#expInfo').textContent = over ? 'Kept material is longer than 2:00 — exporting the first 2:00.' : '';
  $('#expVideo').hidden = true; $('#expDownload').hidden = true;
  $('#expCancel').textContent = 'Cancel';
  dlg.showModal();
  exportAbort = new AbortController();
  try {
    const res = await exportMp4({
      src: S.src, ranges, captions: S.captions, style: S.style, crop: S.crop,
      maxHeight: +$('#resSelect').value,
      signal: exportAbort.signal,
      onProgress: ({ p, frame, total, speed, finalizing }) => {
        $('#expBar').style.width = (p * 100).toFixed(1) + '%';
        $('#expInfo').textContent = finalizing ? 'Finalizing MP4…'
          : `Frame ${frame} / ${total} · ${speed ? speed.toFixed(1) + '× realtime' : ''}${over ? ' · trimmed to 2:00' : ''}`;
      },
    });
    const url = URL.createObjectURL(res.blob);
    const base = (S.src.name || 'video').replace(/\.[^.]+$/, '');
    $('#expTitle').textContent = 'Done';
    $('#expInfo').textContent = `${fmtTime(res.seconds, true)} · ${res.width}×${res.height} · ${res.fps} fps · ${res.codec.toUpperCase()} · no audio · ${fmtBytes(res.blob.size)}`;
    const v = $('#expVideo'); v.src = url; v.hidden = false;
    const a = $('#expDownload'); a.href = url; a.download = `${base}-cut.mp4`; a.hidden = false;
    $('#expCancel').textContent = 'Close';
  } catch (err) {
    if (err.name === 'AbortError') { dlg.close(); toast('Export cancelled.'); }
    else { console.error(err); $('#expTitle').textContent = 'Export failed'; $('#expInfo').textContent = err.message || String(err); $('#expCancel').textContent = 'Close'; }
  } finally {
    exportAbort = null;
  }
}
$('#expCancel').addEventListener('click', () => {
  if (exportAbort) exportAbort.abort();
  else { dlg.close(); $('#expVideo').pause(); }
});
dlg.addEventListener('cancel', (e) => { if (exportAbort) { e.preventDefault(); exportAbort.abort(); } });

// ------------------------------------------------------------------ boot
sizeTimelines();
updateMeter();
updateUndoButtons();
setMode('edit');
if (!('VideoDecoder' in window)) toast('This browser has no WebCodecs support. Use a current Chrome, Edge, or Safari 17+.', 'err', 12000);
