// Scene-shift detection + filmstrip thumbnails.
//
// Works on arbitrarily long files in passes, all decoding only what's needed:
//  1. coarse   – key frames near a uniform grid (cheap: no GOP walk) + thumbnails.
//  2. detail   – optional denser sampling (every ~0.25 s, or every frame).
//  3. view     – every frame inside the zoomed-in timeline window, on demand.
//  4. localize – for each detected cut, decode the frames between the two samples
//                around it so the marker lands on the exact frame.
// Samples from every pass are merged into one time-sorted list; scores are
// recomputed after each merge so mixed sampling densities are handled.
import { CanvasSink } from '../vendor/mediabunny.min.mjs';

const COARSE_SAMPLES = 700;
const THUMB_W = 160;
const FW = 64, FH = 36;          // feature canvas
const GX = 16, GY = 9;           // luma grid
const GRADUAL_WINDOW = 1.0;      // seconds, for dissolves / fades

export class Analyzer {
  constructor(src) {
    this.src = src;
    this.samples = [];   // { t, f: {hist, grid}, d1, g, score, kind }
    this.thumbs = [];    // { t, bmp }
    this.featCtx = new OffscreenCanvas(FW, FH).getContext('2d', { willReadFrequently: true });
  }

  get fps() { return this.src.fps || 30; }

  /** Pass 1: key frames + thumbnails. */
  async coarse({ signal, onProgress, onUpdate }) {
    const { duration, tOffset, packetSink } = this.src;
    const step = Math.max(0.5, duration / COARSE_SAMPLES);
    const keyTs = new Set();
    for (let t = 0; t < duration; t += step) {
      if (signal?.aborted) return;
      try {
        const p = await packetSink.getKeyPacket(t + tOffset, { metadataOnly: true });
        if (p) keyTs.add(round3(p.timestamp));
      } catch { /* ignore */ }
      if (keyTs.size % 25 === 0) onProgress?.({ phase: 'Indexing key frames', p: t / duration });
    }
    let times = [...keyTs].sort((a, b) => a - b);
    const wanted = Math.min(COARSE_SAMPLES, Math.ceil(duration / step));
    if (times.length < wanted * 0.5) {
      // Sparse key frames (screen recordings, long GOPs): add uniform samples.
      const uStep = Math.max(1, duration / 350);
      for (let t = 0; t < duration; t += uStep) times.push(round3(t + tOffset));
      times = [...new Set(times)].sort((a, b) => a - b);
    }
    if (!times.length) times = [tOffset];

    const sink = new CanvasSink(this.src.videoTrack, { width: THUMB_W, poolSize: 3 });
    const batch = [];
    let i = 0;
    for await (const wc of sink.canvasesAtTimestamps(times)) {
      if (signal?.aborted) return;
      const req = times[i++];
      if (!wc) continue;
      const t = clampT(req - tOffset, duration);
      this.thumbs.push({ t, bmp: await createImageBitmap(wc.canvas) });
      batch.push({ t, f: this.features(wc.canvas) });
      if (batch.length >= 40) { this.merge(batch.splice(0)); onUpdate?.(); }
      if (i % 10 === 0) onProgress?.({ phase: 'Detecting scene shifts', p: i / times.length });
    }
    this.merge(batch); onUpdate?.();
  }

  /**
   * Features-only sampling of [t0, t1) at `step` seconds (0 = every frame),
   * capped at `cap` samples (the step widens to respect the cap).
   */
  async scan(t0, t1, step, cap, { signal, onProgress, onUpdate, label = 'Scanning' }) {
    const { duration, tOffset } = this.src;
    t0 = Math.max(0, t0); t1 = Math.min(duration, t1);
    const frame = 1 / this.fps;
    let s = Math.max(step || frame, frame);
    if ((t1 - t0) / s > cap) s = (t1 - t0) / cap;
    const have = this.timeIndex();
    const times = [];
    for (let t = t0; t < t1; t += s) {
      if (!have(t, s * 0.45)) times.push(round3(t + tOffset));
    }
    await this.decode(times, { signal, onProgress, onUpdate, label });
  }

  /** Decode frames between the samples around each mark so cuts land on the exact frame. */
  async localize(marks, { signal, onProgress, onUpdate }) {
    const frame = 1 / this.fps;
    const { tOffset } = this.src;
    const have = this.timeIndex();
    const times = [];
    for (const m of marks.slice(0, 500)) {
      const i = this.indexAt(m);
      if (i <= 0 || this.samples[i].kind === 'gradual') continue;
      const sides = [[this.samples[i - 1].t, this.samples[i].t]];
      if (this.samples[i + 1]) sides.push([this.samples[i].t, Math.min(this.samples[i + 1].t, this.samples[i].t + 1)]);
      for (const [a, b] of sides) {
        const gap = b - a;
        if (gap <= frame * 1.5) continue;
        const n = Math.min(90, Math.round(gap / frame));
        for (let k = 1; k < n; k++) {
          const t = a + (gap * k) / n;
          if (!have(t, frame * 0.45)) times.push(round3(t + tOffset));
        }
      }
    }
    if (!times.length) return false;
    times.sort((x, y) => x - y);
    await this.decode([...new Set(times)], { signal, onProgress, onUpdate, label: 'Pinpointing cuts' });
    return true;
  }

  async decode(times, { signal, onProgress, onUpdate, label }) {
    if (!times.length) return;
    const { duration, tOffset } = this.src;
    const sink = new CanvasSink(this.src.videoTrack, { width: FW, height: FH, fit: 'fill', poolSize: 2 });
    const batch = [];
    let i = 0, last = performance.now();
    for await (const wc of sink.canvasesAtTimestamps(times)) {
      if (signal?.aborted) return;
      const req = times[i++];
      if (!wc) continue;
      batch.push({ t: clampT(req - tOffset, duration), f: this.features(wc.canvas) });
      const now = performance.now();
      if (now - last > 400) { last = now; this.merge(batch.splice(0)); onUpdate?.(); onProgress?.({ phase: label, p: i / times.length }); }
    }
    this.merge(batch); onUpdate?.();
  }

  features(canvas) {
    const ctx = this.featCtx;
    ctx.drawImage(canvas, 0, 0, FW, FH);
    const px = ctx.getImageData(0, 0, FW, FH).data;
    const hist = new Float32Array(48);
    const grid = new Float32Array(GX * GY);
    const n = FW * FH;
    const cw = FW / GX, ch = FH / GY;
    for (let k = 0, p = 0; k < n; k++, p += 4) {
      const r = px[p], g = px[p + 1], b = px[p + 2];
      hist[r >> 4]++; hist[16 + (g >> 4)]++; hist[32 + (b >> 4)]++;
      const x = k % FW, y = (k / FW) | 0;
      grid[((y / ch) | 0) * GX + ((x / cw) | 0)] += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    const per = cw * ch * 255;
    for (let j = 0; j < 48; j++) hist[j] /= n;
    for (let j = 0; j < grid.length; j++) grid[j] /= per;
    return { hist, grid };
  }

  merge(batch) {
    if (!batch.length) return;
    const all = this.samples.concat(batch).sort((a, b) => a.t - b.t);
    // drop exact duplicates
    const out = [];
    for (const s of all) if (!out.length || s.t - out[out.length - 1].t > 1e-4) out.push(s);
    this.samples = out;
    this.thumbs.sort((a, b) => a.t - b.t);
    this.computeScores();
  }

  /**
   * d1     – change since the previous sample (hard cuts).
   * g      – change over ~1 s not explained by any single step (dissolves, fades).
   * Flashes (A→B→A within 0.5 s) are suppressed.
   */
  computeScores() {
    const S = this.samples;
    for (let i = 0; i < S.length; i++) { S[i].d1 = i ? dist(S[i - 1].f, S[i].f) : 0; S[i].inFlash = false; }
    // Flashes (camera flash, strobe, a white frame): the picture jumps away and comes
    // back within ~0.3 s. Re-measure every sample in the excursion against the frame
    // before it, so neither the jump out nor the jump back counts as a cut.
    for (let i = 1; i < S.length; i++) {
      const d1 = S[i].d1;
      if (d1 < 0.08) continue;
      for (let j = i + 1; j < S.length && S[j].t - S[i - 1].t <= 0.34; j++) {
        if (dist(S[i - 1].f, S[j].f) < 0.35 * d1) {
          for (let k = i; k <= j; k++) {
            S[k].d1 = dist(S[i - 1].f, S[k].f) * (k < j ? 0.25 : 1);
            S[k].inFlash = k < j;
          }
          S[i].flash = true;
          i = j;
          break;
        }
      }
    }
    let j = 0;
    for (let i = 0; i < S.length; i++) {
      const s = S[i];
      if (i === 0) { s.g = 0; s.score = 0; s.kind = 'cut'; continue; }
      const d1 = s.d1;
      while (j < i && S[j + 1] && S[j + 1].t <= s.t - GRADUAL_WINDOW) j++;
      let g = 0;
      if (!s.inFlash && !S[j]?.inFlash && j < i - 1 && s.t - S[j].t <= GRADUAL_WINDOW * 2.5) {
        let maxStep = 0;
        for (let k = j + 1; k <= i; k++) maxStep = Math.max(maxStep, S[k].d1 ?? 0);
        g = Math.max(0, dist(S[j].f, s.f) - maxStep);
      }
      s.g = g;
      s.score = Math.max(d1, 0.85 * g);
      s.kind = d1 >= 0.85 * g ? 'cut' : 'gradual';
    }
  }

  /** Returns has(t, tol): whether a sample exists within tol of t (fast, monotone queries ok). */
  timeIndex() {
    const ts = this.samples.map(s => s.t);
    return (t, tol) => {
      let lo = 0, hi = ts.length - 1;
      while (lo <= hi) {
        const m = (lo + hi) >> 1;
        if (Math.abs(ts[m] - t) <= tol) return true;
        if (ts[m] < t) lo = m + 1; else hi = m - 1;
      }
      return false;
    };
  }

  indexAt(t) {
    const S = this.samples;
    let lo = 0, hi = S.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (S[m].t <= t + 1e-4) lo = m; else hi = m - 1;
    }
    return lo;
  }

  /**
   * Pick "major shift" marks. sensitivity 0..1 (higher = more, finer marks).
   * Thresholds are local (robust z-score against neighbouring samples), so a subtle
   * change in a calm shot is found while busy action doesn't flood the timeline.
   */
  detect(sensitivity = 0.5) {
    const S = this.samples;
    const n = S.length;
    if (n < 3) return [];
    const sc = S.map(s => s.score);
    const kz = 8 - sensitivity * 6.5;            // local z threshold: 8 (few) .. 1.5 (many)
    const floor = 0.15 - sensitivity * 0.125;    // absolute floor
    const minGap = 2 - sensitivity * 1.75;       // seconds between marks: 2 .. 0.25
    const cands = [];
    const win = [];
    for (let i = 1; i < n; i++) {
      if (sc[i] < floor) continue;
      // Neighbourhood: samples within ±5 s, ignoring the ±0.75 s right around this one,
      // thinned to at most ~80 values. Time-based, so it behaves the same at any sampling density.
      win.length = 0;
      const ti = S[i].t;
      let lo = i, hi = i;
      while (lo > 1 && ti - S[lo - 1].t <= 5) lo--;
      while (hi < n - 1 && S[hi + 1].t - ti <= 5) hi++;
      const stride = Math.max(1, Math.floor((hi - lo) / 80));
      for (let k = lo; k <= hi; k += stride) if (Math.abs(S[k].t - ti) > 0.75) win.push(sc[k]);
      if (win.length < 6) for (let k = Math.max(1, i - 12); k <= Math.min(n - 1, i + 12); k++) if (k !== i) win.push(sc[k]);
      win.sort((a, b) => a - b);
      const med = win[win.length >> 1] ?? 0;
      for (let k = 0; k < win.length; k++) win[k] = Math.abs(win[k] - med);
      win.sort((a, b) => a - b);
      const mad = win[win.length >> 1] || 1e-3;
      const z = (sc[i] - med) / (1.4826 * mad + 0.004);
      if (z < kz) continue;
      let isMax = true;
      for (let k = Math.max(1, i - 2); k <= Math.min(n - 1, i + 2); k++) {
        if (k !== i && sc[k] > sc[i]) { isMax = false; break; }
      }
      if (!isMax) continue;
      // Gradual transitions: mark the middle of the window, not its end.
      const t = S[i].kind === 'gradual' ? Math.max(0, S[i].t - GRADUAL_WINDOW / 2) : S[i].t;
      cands.push({ t, s: sc[i] * Math.min(3, z / kz) });
    }
    cands.sort((a, b) => b.s - a.s);
    const picked = [];
    for (const c of cands) if (picked.every(p => Math.abs(p - c.t) >= minGap)) picked.push(c.t);
    return picked.sort((a, b) => a - b);
  }

  thumbAt(t) {
    const T = this.thumbs;
    if (!T.length) return null;
    let lo = 0, hi = T.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (T[m].t <= t) lo = m; else hi = m - 1;
    }
    const a = T[lo], b = T[lo + 1];
    return (b && Math.abs(b.t - t) < Math.abs(a.t - t)) ? b.bmp : a.bmp;
  }
}

function dist(a, b) {
  let h = 0, g = 0;
  for (let j = 0; j < 48; j++) h += Math.abs(a.hist[j] - b.hist[j]);
  for (let j = 0; j < a.grid.length; j++) g += Math.abs(a.grid[j] - b.grid[j]);
  return 0.5 * (h / 6) + 0.5 * (g / a.grid.length) * 2.4;
}
function round3(x) { return Math.round(x * 1000) / 1000; }
function clampT(t, d) { return Math.max(0, Math.min(d, t)); }
