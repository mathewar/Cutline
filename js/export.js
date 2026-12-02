// Renders the kept ranges (+ burned-in captions) to an MP4 entirely in the browser using
// WebCodecs via mediabunny. Only the needed parts of the source are read and decoded.
// Video only: audio is not read or written.
import {
  Output, Mp4OutputFormat, BufferTarget, CanvasSource, CanvasSink, QUALITY_MEDIUM,
  getFirstEncodableVideoCodec,
} from '../vendor/mediabunny.min.mjs';
import { drawCaptions } from './captions.js';
import { ensureFont } from './fonts.js';

export const MAX_OUTPUT = 120;

export async function exportMp4({ src, ranges, captions, style, crop = null, maxHeight = 1080, onProgress, signal }) {
  const { videoTrack, tOffset } = src;
  await ensureFont(style.font, style.weight);

  // Crop region in source pixels (whole frame if no crop).
  const c = crop || { x: 0, y: 0, w: 1, h: 1 };
  const cw = src.width * c.w, ch = src.height * c.h;
  // Output size: keep the (cropped) aspect, cap the short side at maxHeight, even dimensions.
  const scale = Math.min(1, maxHeight / Math.min(cw, ch), 3840 / Math.max(cw, ch));
  const W = even(cw * scale), H = even(ch * scale);
  const fps = clampFps(src.fps);

  const vCodec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width: W, height: H });
  if (!vCodec) throw new Error('This browser cannot encode video (WebCodecs). Use a recent Chrome, Edge or Safari.');


  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  const vSource = new CanvasSource(canvas, { codec: vCodec, quality: QUALITY_MEDIUM, keyFrameInterval: 2 });
  output.addVideoTrack(vSource, { frameRate: fps });
  await output.start();

  // Without a crop, let the decoder scale straight to the output size; with one,
  // decode at full size and cut the region out (keeps the crop sharp).
  const vSink = crop
    ? new CanvasSink(videoTrack, { poolSize: 3 })
    : new CanvasSink(videoTrack, { width: W, height: H, fit: 'fill', poolSize: 3 });

  const frameCounts = ranges.map(r => Math.max(1, Math.round((r.e - r.s) * fps)));
  const totalFrames = frameCounts.reduce((a, b) => a + b, 0);
  let frameIdx = 0;
  const t0 = performance.now();

  try {
    for (let ri = 0; ri < ranges.length; ri++) {
      const r = ranges[ri];
      const n = frameCounts[ri];

      // --- video: resample to constant frame rate
      const stamps = (function* () { for (let k = 0; k < n; k++) yield r.s + tOffset + k / fps; })();
      for await (const wc of vSink.canvasesAtTimestamps(stamps)) {
        if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
        const tOut = frameIdx / fps;
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, W, H);
        if (wc) {
          if (crop) {
            const fw = wc.canvas.width, fh = wc.canvas.height;
            ctx.drawImage(wc.canvas, c.x * fw, c.y * fh, c.w * fw, c.h * fh, 0, 0, W, H);
          } else ctx.drawImage(wc.canvas, 0, 0, W, H);
        }
        drawCaptions(ctx, W, H, captions, style, tOut);
        await vSource.add(tOut, 1 / fps);
        frameIdx++;
        if (frameIdx % 5 === 0) {
          const el = (performance.now() - t0) / 1000;
          onProgress?.({ p: frameIdx / totalFrames, frame: frameIdx, total: totalFrames, speed: (frameIdx / fps) / el });
        }
      }
    }
    onProgress?.({ p: 1, frame: totalFrames, total: totalFrames, finalizing: true });
    await output.finalize();
  } catch (err) {
    await output.cancel().catch(() => {});
    throw err;
  }
  return {
    blob: new Blob([output.target.buffer], { type: 'video/mp4' }),
    width: W, height: H, fps, codec: vCodec,
    seconds: totalFrames / fps,
  };
}


function even(x) { return Math.max(2, Math.round(x / 2) * 2); }
function clampFps(f) {
  if (!isFinite(f) || f < 10) return 30;
  // Snap to common rates.
  const common = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];
  let best = common[0];
  for (const c of common) if (Math.abs(c - f) < Math.abs(best - f)) best = c;
  return Math.abs(best - f) < 1.5 ? best : Math.min(60, Math.round(f));
}
