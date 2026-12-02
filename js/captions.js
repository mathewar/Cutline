// Caption model (timed on the OUTPUT timeline), automatic timing, and canvas rendering.
// The same draw function is used for live preview and for the exported MP4, so what you
// see is what you get.
import { fontCss, effectiveWeight } from './fonts.js';

let nextId = 1;
export const newId = () => `c${Date.now().toString(36)}${(nextId++).toString(36)}`;

// Reading speed in characters per second (adjustable in the Captions tab).
export const DEFAULT_CPS = 12;
let cps = DEFAULT_CPS;
export function setReadingSpeed(v) { cps = clamp(+v || DEFAULT_CPS, 5, 25); }
export const readingSpeed = () => cps;

/** Natural on-screen time for a caption, from its length and the reading speed. */
export function readTime(text) {
  const t = text.replace(/\|/g, ' ').trim();
  const words = t ? t.split(/\s+/).length : 0;
  const secs = Math.max(0.5 + t.length / cps, 0.3 + words * (4.6 / cps));
  return clamp(secs, 1.2, 9);
}

/**
 * Insert a caption starting at output time `start`. Duration is automatic.
 * An earlier caption still on screen is cut short; later captions ripple forward if needed.
 */
export function placeCaption(captions, text, start, outDuration) {
  const dur = readTime(text);
  const list = captions.map(c => ({ ...c })).sort((a, b) => a.start - b.start);
  start = clamp(start, 0, Math.max(0, outDuration - 0.5));
  for (const c of list) {
    if (c.start < start && c.start + c.dur > start) {
      if (start - c.start >= 0.6) c.dur = start - c.start;
      else start = c.start + 0.6;
    }
  }
  const cap = { id: newId(), text, start, dur };
  list.push(cap);
  list.sort((a, b) => a.start - b.start);
  // Ripple following captions so nothing overlaps.
  for (let i = 1; i < list.length; i++) {
    const p = list[i - 1], c = list[i];
    if (c.start < p.start + p.dur) {
      if (c === cap) { /* new one already placed after p */ }
      else c.start = p.start + p.dur;
    }
  }
  return { captions: list, placed: cap };
}

/**
 * Lay a whole script (one caption per line) out back-to-back, each at its natural
 * reading time, starting at `start` (output seconds). Captions are then moved into
 * place by dragging. Returns the captions and where the run ends.
 */
export function layoutScript(lines, start = 0) {
  const texts = lines.map(l => l.trim()).filter(Boolean);
  const caps = [];
  let t = Math.max(0, start);
  for (const text of texts) {
    const dur = readTime(text);
    caps.push({ id: newId(), text, start: t, dur });
    t += dur;
  }
  return { captions: caps, end: t };
}

export function activeCaptions(captions, t) {
  return captions.filter(c => t >= c.start && t < c.start + c.dur);
}

// ---------------------------------------------------------------- rendering

function wrap(ctx, text, maxW) {
  const out = [];
  for (const para of text.split('|')) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    let line = '';
    for (const w of words) {
      const test = line ? line + ' ' + w : w;
      if (ctx.measureText(test).width > maxW && line) { out.push(line); line = w; }
      else line = test;
    }
    if (line) out.push(line);
  }
  return out.length ? out : [''];
}

/**
 * Draw every caption active at output time t onto ctx (which already holds the frame).
 */
export function drawCaptions(ctx, W, H, captions, style, t) {
  const active = activeCaptions(captions, t);
  if (!active.length) return;
  const fontPx = Math.max(8, H * style.size / 100);
  const font = `${effectiveWeight(style.font, style.weight)} ${fontPx}px ${fontCss(style.font)}`;
  const lineH = fontPx * style.lineHeight;
  const maxW = W * style.maxWidth / 100;
  const margin = H * style.margin / 100;

  const jobs = active.map(c => {
    ctx.font = font;
    const text = style.uppercase ? c.text.toUpperCase() : c.text;
    const lines = wrap(ctx, text, maxW);
    const widths = lines.map(l => ctx.measureText(l).width);
    const blockH = lines.length * lineH;
    let top;
    if (style.position === 'top') top = margin;
    else if (style.position === 'middle') top = (H - blockH) / 2;
    else top = H - margin - blockH;
    const bw = Math.max(...widths);
    // cx = the x the text is anchored to (left edge, centre, or right edge)
    const cx = style.align === 'left' ? (W - maxW) / 2 : style.align === 'right' ? (W + maxW) / 2 : W / 2;
    const bx = style.align === 'left' ? cx : style.align === 'right' ? cx - bw : cx - bw / 2;
    const fadeIn = style.fade ? (t - c.start) / 0.18 : 1;
    const fadeOut = style.fade ? (c.start + c.dur - t) / 0.18 : 1;
    return {
      lines, widths, top, cx, bx, bw, blockH,
      alpha: clamp(Math.min(fadeIn, fadeOut), 0, 1),
      rel: t - c.start, dur: c.dur,
    };
  });

  for (const j of jobs) drawBlock(ctx, W, j, style, fontPx, font, lineH);
}

// ---- animation helpers
const easeOut = (x) => 1 - Math.pow(1 - clamp(x, 0, 1), 3);
const easeBack = (x) => { x = clamp(x, 0, 1); const c = 1.7; return 1 + (c + 1) * Math.pow(x - 1, 3) + c * Math.pow(x - 1, 2); };
/** For word-based animations: when each word appears, spread over the first ~70% of the caption. */
function wordTimes(lines, dur) {
  const words = lines.flatMap(l => l.split(' ').filter(Boolean));
  const chars = words.reduce((n, w) => n + w.length + 1, 0) || 1;
  const window = Math.min(dur * 0.7, Math.max(0.4, chars / 14));
  let acc = 0;
  return words.map(w => { const at = (acc / chars) * window; acc += w.length + 1; return at; });
}

function drawBlock(ctx, W, j, style, fontPx, font, lineH) {
  const fill = style.color;
  // Outline / box colour: either chosen, or automatically the opposite of the text colour.
  const edge = style.edgeAuto ? (luma(style.color) > 0.55 ? '#000000' : '#ffffff') : style.strokeColor;
  const lightEdge = luma(edge) > 0.55;
  const boxRGB = hexToRgb(edge);
  const op = style.boxOpacity / 100;
  const anim = style.anim || 'none';

  ctx.save();
  ctx.globalAlpha = j.alpha;
  ctx.font = font;
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;

  // Whole-caption entrance animations
  const cxBlock = j.bx + j.bw / 2, cyBlock = j.top + j.blockH / 2;
  if (anim === 'pop') {
    const k = 0.6 + 0.4 * easeBack(j.rel / 0.32);
    ctx.globalAlpha *= clamp(j.rel / 0.12, 0, 1);
    ctx.translate(cxBlock, cyBlock); ctx.scale(k, k); ctx.translate(-cxBlock, -cyBlock);
  } else if (anim === 'slide') {
    const p = easeOut(j.rel / 0.35);
    ctx.globalAlpha *= p;
    ctx.translate(0, (1 - p) * fontPx * 0.8);
  }

  // Backgrounds
  const padX = fontPx * 0.4, padY = fontPx * 0.12;
  if (style.box === 'band') {
    ctx.fillStyle = `rgba(${boxRGB},${op})`;
    ctx.fillRect(0, j.top - padY * 2, W, j.blockH + padY * 4);
  } else if (style.box === 'box') {
    ctx.fillStyle = `rgba(${boxRGB},${op})`;
    j.lines.forEach((l, i) => {
      const w = j.widths[i];
      const x = style.align === 'left' ? j.cx - padX : style.align === 'right' ? j.cx - w - padX : j.cx - w / 2 - padX;
      const y = j.top + i * lineH - padY;
      roundRect(ctx, x, y, w + padX * 2, lineH + padY * 2, fontPx * 0.18);
    });
  }

  const sw = fontPx * style.stroke / 100;
  const shadow = () => {
    if (style.shadow === 'none') return;
    ctx.shadowColor = lightEdge ? 'rgba(255,255,255,0.55)' : 'rgba(0,0,0,0.65)';
    ctx.shadowBlur = style.shadow === 'soft' ? fontPx * 0.22 : 0;
    ctx.shadowOffsetX = ctx.shadowOffsetY = fontPx * (style.shadow === 'soft' ? 0.04 : 0.07);
  };
  const noShadow = () => { ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetX = ctx.shadowOffsetY = 0; };

  /** Paint one run of text (extrusion, outline, face) at x,y with the current textAlign. */
  const paint = (str, x, y, faceColor) => {
    if (style.raised) {
      const depth = fontPx * style.raisedDepth / 100;
      const steps = Math.min(40, Math.max(2, Math.round(depth)));
      const a = style.raisedAngle * Math.PI / 180;
      const dx = Math.cos(a) * depth / steps, dy = Math.sin(a) * depth / steps;
      ctx.fillStyle = lightEdge ? '#9aa0aa' : shade(edge, 1);
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = sw;
      for (let s = steps; s >= 1; s--) {
        if (s === steps) shadow(); else noShadow();
        if (sw > 0) ctx.strokeText(str, x + dx * s, y + dy * s);
        ctx.fillText(str, x + dx * s, y + dy * s);
      }
      noShadow();
    }
    if (sw > 0) {
      if (!style.raised) shadow();
      ctx.strokeStyle = edge;
      ctx.lineWidth = sw;
      ctx.strokeText(str, x, y);
      noShadow();
    } else if (!style.raised && style.box === 'none') {
      shadow();
    }
    ctx.fillStyle = faceColor;
    ctx.fillText(str, x, y);
    noShadow();
  };

  if (anim === 'words' || anim === 'karaoke') {
    // Word-level animations: lay words out exactly where the full line would put them,
    // so nothing shifts as words appear or light up.
    ctx.textAlign = 'left';
    const times = wordTimes(j.lines, j.dur);
    const spaceW = ctx.measureText(' ').width;
    let k = 0;
    let current = -1;
    for (let q = 0; q < times.length; q++) if (j.rel >= times[q]) current = q;
    j.lines.forEach((l, i) => {
      const y = j.top + i * lineH + lineH / 2;
      const lw = j.widths[i];
      let x = style.align === 'left' ? j.cx : style.align === 'right' ? j.cx - lw : j.cx - lw / 2;
      for (const word of l.split(' ').filter(Boolean)) {
        const ww = ctx.measureText(word).width;
        const since = j.rel - times[k];
        if (anim === 'words') {
          if (since > 0) {
            const p = easeOut(since / 0.16);
            ctx.save();
            ctx.globalAlpha *= p;
            const wx = x + ww / 2;
            const s = 0.85 + 0.15 * p;
            ctx.translate(wx, y + (1 - p) * fontPx * 0.25); ctx.scale(s, s); ctx.translate(-wx, -y);
            paint(word, x, y, fill);
            ctx.restore();
          }
        } else {
          paint(word, x, y, k === current ? (style.hlColor || '#ffd60a') : fill);
        }
        x += ww + spaceW;
        k++;
      }
    });
  } else {
    ctx.textAlign = style.align === 'left' ? 'left' : style.align === 'right' ? 'right' : 'center';
    j.lines.forEach((l, i) => paint(l, j.cx, j.top + i * lineH + lineH / 2, fill));
  }
  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h);
  ctx.fill();
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
}

function luma(hex) {
  const [r, g, b] = hexToRgb(hex).split(',').map(Number);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

function shade(hex, k) {
  const [r, g, b] = hexToRgb(hex).split(',').map(Number);
  return `rgb(${Math.round(r * k)},${Math.round(g * k)},${Math.round(b * k)})`;
}

export function clamp(x, a, b) { return Math.min(b, Math.max(a, x)); }

export function fmtTime(s, withFrac = false) {
  if (!isFinite(s)) return '--:--';
  s = Math.max(0, s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const ss = withFrac ? sec.toFixed(1).padStart(4, '0') : String(Math.floor(sec)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
