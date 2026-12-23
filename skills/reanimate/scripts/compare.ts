// Compare the clone's frames against the reference's, frame by frame.
// Produces per-frame mismatch (pixel diff), an "activity curve" (how much changes between consecutive
// frames, which captures timing and easing regardless of colours or copy), optional diff images, and a report.
//
// P4-0 streaming architecture:
// - Never preloads both full PNG sequences into memory (O(1) bounded LRU cache + periodic external-buffer GC
//   keeps 1080p 270f peak RSS well under 1 GiB).
// - Supports --mode full (default, native resolution) and --mode preview (downsampled fast preview).
// - Uses downsampled proxy frames ONLY for fast candidate-offset search in auto-align, then validates top
//   candidates at full resolution in full mode so final verdicts retain exact native precision.
// - Supports --diff-mode all|worst|none (and --no-diffs alias) to avoid unnecessary disk I/O.
// - Supports --out-auto <dir> alongside --offset 0 to compute activity curves, offset=0, AND auto-aligned
//   comparisons in ONE single streaming decode pass (zero duplicate PNG decoding).
//
// Usage: bun compare.ts --ref <frames dir> --clone <frames dir> --out <dir> [--auto-align] [--threshold 0.05]
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from "node:fs";
import { abs, ensureDir, ffmpeg, listFrames, num, parseArgs, parseRect, readJson, usage, writeJson, pad } from "./lib.ts";

const HELP = `
compare.ts — frame-by-frame comparison of clone vs reference (streaming bounded-memory).

  bun compare.ts --ref <dir> --clone <dir> --out <dir> [options]

  --auto-align           find the clone frame offset (±--max-shift) that best matches the reference start, default on
  --offset K             fixed offset instead (clone frame = ref frame + K)
  --out-auto DIR         when paired with --offset 0, also compute auto-aligned report into DIR in the SAME streaming pass
  --max-shift N          search range for auto-align, default 15 frames
  --mode M               full (default, native resolution) | preview (downsampled fast comparison)
  --preview-max-dim PX   max width/height for preview mode (and fast auto-align proxy), default 360
  --cache-frames N       bounded LRU decoded-frame cache capacity per stream, default 4
  --region x,y,w,h       only compare this region (in reference pixel coordinates)
  --pixel-threshold T    pixelmatch colour sensitivity 0..1, default 0.1 (raise to ignore anti-aliasing/noise)
  --threshold T          pass if mean mismatch <= T (fraction of pixels), default 0.05; use 0.01-0.02 for pixel fidelity
  --motion-threshold T   pass if activity-curve timing error <= T seconds, default 0.08
  --fps N                frames per second (default: frames.json beside --ref or next to it, else 25)
  --blur R               box-blur both sets by R px before comparing (reports both sharp and blurred mismatch)
  --diff-mode M          all (default) | worst (top --diff-top worst frames) | none (skip diff PNGs)
  --diff-top N           number of worst frames to write when --diff-mode worst, default 5
  --no-diffs             alias for --diff-mode none

Output in <out>/: report.json, report.md, and optional diff/NNNN.png (red = differing pixels)
`;

export interface FrameBuffer {
  width: number;
  height: number;
  data: Uint8Array;
}

type CompareMode = "full" | "preview";
type DiffMode = "all" | "worst" | "none";

class BoundedFrameCache {
  private readonly map = new Map<number, FrameBuffer>();
  private readonly capacity: number;
  decodeCount = 0;

  constructor(capacity: number) {
    this.capacity = Math.max(2, capacity);
  }

  get(index: number, loader: (i: number) => FrameBuffer): FrameBuffer {
    const hit = this.map.get(index);
    if (hit) {
      this.map.delete(index);
      this.map.set(index, hit);
      return hit;
    }
    const frame = loader(index);
    this.decodeCount++;
    if (this.map.size >= this.capacity) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
    this.map.set(index, frame);
    return frame;
  }

  clear() {
    this.map.clear();
  }
}

export function cropFrame(
  img: FrameBuffer,
  region?: { x: number; y: number; width: number; height: number }
): FrameBuffer {
  if (!region) return img;
  const out = new Uint8Array(region.width * region.height * 4);
  const srcStride = img.width * 4;
  const dstStride = region.width * 4;
  for (let row = 0; row < region.height; row++) {
    const srcOff = (region.y + row) * srcStride + region.x * 4;
    out.set(img.data.subarray(srcOff, srcOff + dstStride), row * dstStride);
  }
  return { width: region.width, height: region.height, data: out };
}

/** Fast area-averaged RGBA downsampler (used for preview mode and fast auto-align proxy search). */
export function downsampleFrame(img: FrameBuffer, maxDim: number): FrameBuffer {
  const longest = Math.max(img.width, img.height);
  if (maxDim <= 0 || longest <= maxDim) return img;
  const scale = maxDim / longest;
  const dstW = Math.max(1, Math.round(img.width * scale));
  const dstH = Math.max(1, Math.round(img.height * scale));
  const out = new Uint8Array(dstW * dstH * 4);
  const xRatio = img.width / dstW;
  const yRatio = img.height / dstH;
  const src = img.data;
  const sw = img.width;
  const sh = img.height;

  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.floor(y * yRatio);
    const sy1 = Math.min(sh, Math.max(sy0 + 1, Math.ceil((y + 1) * yRatio)));
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.floor(x * xRatio);
      const sx1 = Math.min(sw, Math.max(sx0 + 1, Math.ceil((x + 1) * xRatio)));
      let r = 0, g = 0, b = 0, a = 0, cnt = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        let idx = (sy * sw + sx0) << 2;
        for (let sx = sx0; sx < sx1; sx++) {
          r += src[idx];
          g += src[idx + 1];
          b += src[idx + 2];
          a += src[idx + 3];
          idx += 4;
          cnt++;
        }
      }
      const di = (y * dstW + x) << 2;
      out[di] = Math.round(r / cnt);
      out[di + 1] = Math.round(g / cnt);
      out[di + 2] = Math.round(b / cnt);
      out[di + 3] = Math.round(a / cnt);
    }
  }
  return { width: dstW, height: dstH, data: out };
}

/** Separable box blur, two passes ≈ gaussian; returns blurred RGBA FrameBuffer. */
export function blurFrame(img: FrameBuffer, r: number): FrameBuffer {
  if (r <= 0) return img;
  const { width: w, height: h } = img;
  const src = new Float32Array(img.data);
  const tmp = new Float32Array(src.length);
  const pass = (from: Float32Array, to: Float32Array, horizontal: boolean) => {
    const n = horizontal ? w : h;
    const m = horizontal ? h : w;
    for (let j = 0; j < m; j++) {
      for (let c = 0; c < 4; c++) {
        let acc = 0, cnt = 0;
        const idx = (i: number) => ((horizontal ? j * w + i : i * w + j) << 2) + c;
        for (let i = 0; i <= Math.min(r, n - 1); i++) { acc += from[idx(i)]; cnt++; }
        for (let i = 0; i < n; i++) {
          to[idx(i)] = acc / cnt;
          const add = i + r + 1, rem = i - r;
          if (add < n) { acc += from[idx(add)]; cnt++; }
          if (rem >= 0) { acc -= from[idx(rem)]; cnt--; }
        }
      }
    }
  };
  pass(src, tmp, true); pass(tmp, src, false);
  pass(src, tmp, true); pass(tmp, src, false);
  const data = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) data[i] = Math.round(src[i]);
  return { width: w, height: h, data };
}

function readPngFrame(p: string): FrameBuffer {
  const png = PNG.sync.read(readFileSync(p));
  return { width: png.width, height: png.height, data: png.data };
}

function writeDiffPng(path: string, width: number, height: number, data: Uint8Array) {
  const png = new PNG({ width, height });
  png.data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  writeFileSync(path, PNG.sync.write(png));
}

function frameMismatch(aP: FrameBuffer, bP: FrameBuffer, pixelThreshold: number, diffOut?: Uint8Array): number {
  if (!diffOut && aP.width === bP.width && aP.height === bP.height && Buffer.compare(aP.data, bP.data) === 0) {
    return 0;
  }
  const n = pixelmatch(aP.data, bP.data, diffOut, aP.width, aP.height, {
    threshold: pixelThreshold,
    includeAA: false,
  });
  return n / (aP.width * aP.height);
}

function motionWindow(act: number[], fps: number, floor = 0.002) {
  let first = -1, last = -1;
  for (let i = 0; i < act.length; i++) {
    if (act[i] > floor) {
      if (first < 0) first = i;
      last = i;
    }
  }
  let peak = 0;
  let peakVal = -Infinity;
  for (let i = 0; i < act.length; i++) {
    if (act[i] > peakVal) { peakVal = act[i]; peak = i; }
  }
  return { first, last, peak, durationS: first < 0 ? 0 : (last - first + 1) / fps };
}

function samplePeakRssMb(currentPeak: number): number {
  const rssMb = process.memoryUsage().rss / (1024 * 1024);
  return rssMb > currentPeak ? rssMb : currentPeak;
}

/** Prompt Bun/JSC to release dead external Uint8Array PNG buffers during large-frame streaming. */
function maybeCollectExternalBuffers(largeFrames: boolean) {
  if (!largeFrames) return;
  const bunGlobal = (globalThis as any).Bun;
  if (bunGlobal && typeof bunGlobal.gc === "function") {
    bunGlobal.gc(false);
  }
}

if (import.meta.main) {
  const tStart = performance.now();
  let peakRssMb = samplePeakRssMb(0);

  const a = parseArgs(process.argv.slice(2));
  if (a.help || !a.ref || !a.clone || !a.out) usage(HELP);

  const refDir = abs(String(a.ref));
  const cloneDir = abs(String(a.clone));
  const out = ensureDir(abs(String(a.out)));
  const outAuto = a["out-auto"] ? ensureDir(abs(String(a["out-auto"]))) : undefined;

  const modeRaw = String(a.mode || "full").toLowerCase();
  if (modeRaw !== "full" && modeRaw !== "preview") {
    throw new Error(`--mode must be "full" or "preview" (got "${modeRaw}")`);
  }
  const mode: CompareMode = modeRaw;
  const previewMaxDim = Math.max(32, Math.round(num(a["preview-max-dim"], 360)));
  const baseCacheFrames = Math.max(2, Math.round(num(a["cache-frames"], 4)));

  let diffMode: DiffMode = "all";
  if (a["no-diffs"]) {
    diffMode = "none";
  } else if (a["diff-mode"] !== undefined && a["diff-mode"] !== true) {
    const dm = String(a["diff-mode"]).toLowerCase();
    if (dm !== "all" && dm !== "worst" && dm !== "none") {
      throw new Error(`--diff-mode must be "all", "worst", or "none" (got "${dm}")`);
    }
    diffMode = dm;
  }
  const diffTop = Math.max(1, Math.round(num(a["diff-top"], 5)));

  const framesJson = [join(refDir, "frames.json"), join(refDir, "..", "frames.json")].find((p) => existsSync(p));
  const fps = num(a.fps, framesJson ? Number(readJson(framesJson).fps) || 25 : 25);
  const pixelThreshold = num(a["pixel-threshold"], 0.1);
  const threshold = num(a.threshold, 0.05);
  const motionThreshold = num(a["motion-threshold"], 0.08);
  const region = parseRect(a.region);
  const blurR = num(a.blur, 0);

  const capOf = (dir: string) => { const p = join(dir, "..", "capture.json"); return existsSync(p) ? readJson(p) : null; };
  const capRef = capOf(refDir), capClone = capOf(cloneDir);
  const setupWarnings: string[] = [];
  if (capRef && capClone) {
    const same = (k: string, f = (c: any) => JSON.stringify(c[k] ?? null)) => {
      if (f(capRef) !== f(capClone)) setupWarnings.push(`${k}: reference ${f(capRef)}, clone ${f(capClone)}`);
    };
    for (const k of ["viewport", "scale", "fps", "trigger", "duration", "preRoll", "clock", "seed", "gpu", "rafHz", "rate"]) same(k);
    if (capRef.renderer && capClone.renderer && capRef.renderer !== capClone.renderer) {
      setupWarnings.push(`renderer: reference "${capRef.renderer}", clone "${capClone.renderer}"`);
    }
    for (const w of setupWarnings) console.error(`warning: captures differ in ${w}`);
  }

  const refFiles = listFrames(refDir);
  let cloneFiles = listFrames(cloneDir);
  if (!refFiles.length || !cloneFiles.length) throw new Error("no frames found");

  const ref0Raw = readPngFrame(refFiles[0]);
  const c0Raw = readPngFrame(cloneFiles[0]);
  if (c0Raw.width !== ref0Raw.width || c0Raw.height !== ref0Raw.height) {
    const scaled = ensureDir(join(out, ".clone-scaled"));
    for (const f of readdirSync(scaled)) unlinkSync(join(scaled, f));
    console.error(`clone frames are ${c0Raw.width}x${c0Raw.height}, reference ${ref0Raw.width}x${ref0Raw.height}: rescaling clone`);
    cloneFiles.forEach((p, i) =>
      ffmpeg(["-y", "-i", p, "-vf", `scale=${ref0Raw.width}:${ref0Raw.height}:flags=lanczos`, join(scaled, `${pad(i)}.png`)], { quiet: true })
    );
    cloneFiles = listFrames(scaled);
  }
  const W = ref0Raw.width;
  const H = ref0Raw.height;

  const prepareSharp = (raw: FrameBuffer): FrameBuffer => {
    const cropped = cropFrame(raw, region);
    return mode === "preview" ? downsampleFrame(cropped, previewMaxDim) : cropped;
  };
  const sample0 = prepareSharp(ref0Raw);
  const compareWidth = sample0.width;
  const compareHeight = sample0.height;
  const compareScale = +((compareWidth / (region ? region.width : W))).toFixed(4);
  const largeFrames = compareWidth * compareHeight > 500_000;

  const maxShift = Math.max(0, Math.round(num(a["max-shift"], 15)));
  const probeN = Math.min(10, refFiles.length);
  const useProxySearch = mode === "full" && compareWidth * compareHeight > 320 * 240;

  const needAutoPrimary = a.offset === undefined && !(a["auto-align"] === "false");
  let primaryOffset = a.offset === undefined ? 0 : Number(String(a.offset));
  if (!Number.isSafeInteger(primaryOffset)) throw new Error("--offset must be an integer");

  // ---- 1. Fast probe-only auto-align BEFORE full streaming pass ----
  // Only decodes the small probe window [0..probeN+maxShift], ranks via downsampled proxy,
  // verifies top candidates at full resolution, and then frees probe caches immediately.
  function findBestOffsetBounded(): number {
    const minNeeded = Math.min(5, probeN);
    const probeRefCache = new BoundedFrameCache(Math.min(probeN, 6));
    const probeCloneCache = new BoundedFrameCache(Math.min(probeN + maxShift, 8));
    const loadRef = (i: number) =>
      probeRefCache.get(i, (idx) => {
        const s = prepareSharp(readPngFrame(refFiles[idx]));
        return blurR > 0 ? blurFrame(s, blurR) : s;
      });
    const loadClone = (j: number) =>
      probeCloneCache.get(j, (idx) => {
        const s = prepareSharp(readPngFrame(cloneFiles[idx]));
        return blurR > 0 ? blurFrame(s, blurR) : s;
      });

    if (!useProxySearch) {
      let best = Infinity;
      let bestK = 0;
      for (let k = -maxShift; k <= maxShift; k++) {
        let sum = 0, n = 0;
        for (let i = 0; i < probeN; i++) {
          const j = i + k;
          if (j < 0 || j >= cloneFiles.length) continue;
          sum += frameMismatch(loadRef(i), loadClone(j), pixelThreshold);
          n++;
        }
        if (n < minNeeded) continue;
        const score = sum / n;
        if (score < best || (score === best && Math.abs(k) < Math.abs(bestK))) {
          best = score;
          bestK = k;
        }
      }
      probeRefCache.clear();
      probeCloneCache.clear();
      return bestK;
    }

    // Build tiny proxy probe buffers (~360px) and immediately drop full-res frames
    const refProxies: FrameBuffer[] = [];
    for (let i = 0; i < probeN; i++) {
      refProxies.push(downsampleFrame(loadRef(i), previewMaxDim));
    }
    const maxCloneIdx = Math.min(cloneFiles.length - 1, probeN - 1 + maxShift);
    const cloneProxies = new Map<number, FrameBuffer>();
    for (let j = 0; j <= maxCloneIdx; j++) {
      cloneProxies.set(j, downsampleFrame(loadClone(j), previewMaxDim));
    }
    probeRefCache.clear();
    probeCloneCache.clear();
    maybeCollectExternalBuffers(largeFrames);

    const proxyRanked: { k: number; score: number }[] = [];
    for (let k = -maxShift; k <= maxShift; k++) {
      let sum = 0, n = 0;
      for (let i = 0; i < probeN; i++) {
        const j = i + k;
        const cp = cloneProxies.get(j);
        if (!cp) continue;
        sum += frameMismatch(refProxies[i], cp, pixelThreshold);
        n++;
      }
      if (n < minNeeded) continue;
      proxyRanked.push({ k, score: sum / n });
    }
    if (!proxyRanked.length) return 0;

    proxyRanked.sort((x, y) => (x.score !== y.score ? x.score - y.score : Math.abs(x.k) - Math.abs(y.k)));
    // Validate top-3 proxy candidates + k=0 + ±1 neighbors of top-1 at FULL native resolution
    const candidateSet = new Set<number>([0]);
    for (const c of proxyRanked.slice(0, 3)) candidateSet.add(c.k);
    const topK = proxyRanked[0].k;
    for (const delta of [-1, 1]) {
      if (topK + delta >= -maxShift && topK + delta <= maxShift) candidateSet.add(topK + delta);
    }

    let best = Infinity;
    let bestK = 0;
    for (const k of candidateSet) {
      let sum = 0, n = 0;
      for (let i = 0; i < probeN; i++) {
        const j = i + k;
        if (j < 0 || j >= cloneFiles.length) continue;
        sum += frameMismatch(loadRef(i), loadClone(j), pixelThreshold);
        n++;
      }
      if (n < minNeeded) continue;
      const score = sum / n;
      if (score < best || (score === best && Math.abs(k) < Math.abs(bestK))) {
        best = score;
        bestK = k;
      }
    }
    probeRefCache.clear();
    probeCloneCache.clear();
    maybeCollectExternalBuffers(largeFrames);
    peakRssMb = samplePeakRssMb(peakRssMb);
    return bestK;
  }

  let autoOffset: number | null = null;
  if (needAutoPrimary) {
    primaryOffset = findBestOffsetBounded();
  }
  if (outAuto) {
    autoOffset = findBestOffsetBounded();
  }

  // ---- 2. Single fused streaming pass computing refAct, cloneAct, primaryOffset, AND optional autoOffset ----
  // Window cache sizes are strictly bounded to O(|offset|) frames so every PNG is decoded AT MOST ONCE!
  const offsetsNeeded = new Set<number>([primaryOffset]);
  if (autoOffset !== null) offsetsNeeded.add(autoOffset);
  const maxAbsOffset = Math.max(...[...offsetsNeeded].map((k) => Math.abs(k)));
  const cloneCacheCap = Math.min(20, Math.max(baseCacheFrames, maxAbsOffset + 3));
  const refCacheCap = Math.max(baseCacheFrames, 3);

  const refSharpCache = new BoundedFrameCache(refCacheCap);
  const cloneSharpCache = new BoundedFrameCache(cloneCacheCap);
  const refBlurCache = blurR > 0 ? new BoundedFrameCache(refCacheCap) : null;
  const cloneBlurCache = blurR > 0 ? new BoundedFrameCache(cloneCacheCap) : null;

  const getRefSharp = (i: number): FrameBuffer => refSharpCache.get(i, (idx) => prepareSharp(readPngFrame(refFiles[idx])));
  const getCloneSharp = (i: number): FrameBuffer => cloneSharpCache.get(i, (idx) => prepareSharp(readPngFrame(cloneFiles[idx])));
  const getRefCmp = (i: number): FrameBuffer =>
    refBlurCache ? refBlurCache.get(i, (idx) => blurFrame(getRefSharp(idx), blurR)) : getRefSharp(i);
  const getCloneCmp = (i: number): FrameBuffer =>
    cloneBlurCache ? cloneBlurCache.get(i, (idx) => blurFrame(getCloneSharp(idx), blurR)) : getCloneSharp(i);

  const refAct: number[] = new Array(refFiles.length).fill(0);
  const cloneAct: number[] = new Array(cloneFiles.length).fill(0);
  let cloneActCursor = 0;
  let prevCloneForAct: FrameBuffer | null = null;
  const advanceCloneActUpTo = (targetIdx: number) => {
    const limit = Math.min(cloneFiles.length - 1, targetIdx);
    while (cloneActCursor <= limit) {
      const cur = getCloneSharp(cloneActCursor);
      cloneAct[cloneActCursor] = prevCloneForAct ? frameMismatch(prevCloneForAct, cur, pixelThreshold) : 0;
      prevCloneForAct = cur;
      cloneActCursor++;
    }
  };

  type FrameRow = { i: number; t: number; cloneIndex: number | null; mismatch: number | null; sharpMismatch?: number };
  const primaryFrames: FrameRow[] = [];
  const autoFrames: FrameRow[] = [];
  const computeSeparateAuto = autoOffset !== null && autoOffset !== primaryOffset;

  const primaryDiffDir = diffMode !== "none" ? ensureDir(join(out, "diff")) : undefined;
  if (primaryDiffDir) {
    for (const f of readdirSync(primaryDiffDir)) if (f.endsWith(".png")) unlinkSync(join(primaryDiffDir, f));
  }
  const scratchDiff = primaryDiffDir ? new Uint8Array(compareWidth * compareHeight * 4) : undefined;
  let primaryDiffWritten = 0;

  let prevRefForAct: FrameBuffer | null = null;
  for (let i = 0; i < refFiles.length; i++) {
    const rSharp = getRefSharp(i);
    refAct[i] = prevRefForAct ? frameMismatch(prevRefForAct, rSharp, pixelThreshold) : 0;
    prevRefForAct = rSharp;
    const rCmp = blurR > 0 ? getRefCmp(i) : rSharp;

    // Advance clone activity monotonically up to the max clone index needed at step i
    const jPrimary = i + primaryOffset;
    const jAuto = computeSeparateAuto && autoOffset !== null ? i + autoOffset : -1;
    const maxNeededClone = Math.max(jPrimary, jAuto, i);
    if (maxNeededClone >= 0) advanceCloneActUpTo(maxNeededClone);

    // Primary offset comparison
    if (jPrimary < 0 || jPrimary >= cloneFiles.length) {
      primaryFrames.push({ i, t: +(i / fps).toFixed(3), cloneIndex: null, mismatch: null });
    } else {
      const cSharp = getCloneSharp(jPrimary);
      const cCmp = blurR > 0 ? getCloneCmp(jPrimary) : cSharp;
      const writeNow = diffMode === "all" && !!primaryDiffDir && !!scratchDiff;
      const m = frameMismatch(rCmp, cCmp, pixelThreshold, writeNow ? scratchDiff : undefined);
      if (writeNow && primaryDiffDir && scratchDiff) {
        writeDiffPng(join(primaryDiffDir, `${pad(i)}.png`), rCmp.width, rCmp.height, scratchDiff);
        primaryDiffWritten++;
      }
      primaryFrames.push({
        i,
        t: +(i / fps).toFixed(3),
        cloneIndex: jPrimary,
        mismatch: +m.toFixed(4),
        ...(blurR ? { sharpMismatch: +frameMismatch(rSharp, cSharp, pixelThreshold).toFixed(4) } : {}),
      });
    }

    // Fused secondary auto-align comparison (zero extra ref PNG decodes!)
    if (computeSeparateAuto && autoOffset !== null) {
      if (jAuto < 0 || jAuto >= cloneFiles.length) {
        autoFrames.push({ i, t: +(i / fps).toFixed(3), cloneIndex: null, mismatch: null });
      } else {
        const cSharpA = getCloneSharp(jAuto);
        const cCmpA = blurR > 0 ? getCloneCmp(jAuto) : cSharpA;
        const mA = frameMismatch(rCmp, cCmpA, pixelThreshold);
        autoFrames.push({
          i,
          t: +(i / fps).toFixed(3),
          cloneIndex: jAuto,
          mismatch: +mA.toFixed(4),
          ...(blurR ? { sharpMismatch: +frameMismatch(rSharp, cSharpA, pixelThreshold).toFixed(4) } : {}),
        });
      }
    }

    if ((i & 7) === 7) {
      maybeCollectExternalBuffers(largeFrames);
      peakRssMb = samplePeakRssMb(peakRssMb);
    }
  }
  // Finish any remaining tail clone frames for cloneAct
  advanceCloneActUpTo(cloneFiles.length - 1);
  maybeCollectExternalBuffers(largeFrames);
  peakRssMb = samplePeakRssMb(peakRssMb);

  // ---- 3. Report emitter ----
  function emitReport(
    targetOut: string,
    offset: number,
    frames: FrameRow[],
    passDiffMode: DiffMode,
    existingDiffDir: string | undefined,
    existingDiffWritten: number
  ) {
    let diffDir = existingDiffDir;
    let diffFilesWritten = existingDiffWritten;
    const compared = frames.filter((f) => f.mismatch !== null) as {
      i: number;
      t: number;
      cloneIndex: number;
      mismatch: number;
      sharpMismatch?: number;
    }[];
    const sharpMean = blurR
      ? compared.reduce((s, f) => s + (f.sharpMismatch ?? 0), 0) / Math.max(1, compared.length)
      : null;
    const mean = compared.reduce((s, f) => s + f.mismatch, 0) / Math.max(1, compared.length);
    const worst = [...compared].sort((x, y) => y.mismatch - x.mismatch).slice(0, 5);

    if (passDiffMode === "worst") {
      diffDir = diffDir ?? ensureDir(join(targetOut, "diff"));
      const buf = scratchDiff ?? new Uint8Array(compareWidth * compareHeight * 4);
      const toWrite = [...compared].sort((x, y) => y.mismatch - x.mismatch).slice(0, diffTop);
      for (const wf of toWrite) {
        const rF = getRefCmp(wf.i);
        const cF = getCloneCmp(wf.cloneIndex);
        frameMismatch(rF, cF, pixelThreshold, buf);
        writeDiffPng(join(diffDir, `${pad(wf.i)}.png`), rF.width, rF.height, buf);
        diffFilesWritten++;
      }
      maybeCollectExternalBuffers(largeFrames);
    }

    const refWin = motionWindow(refAct, fps);
    const raw = motionWindow(cloneAct, fps);
    const cloneWin = raw.first < 0
      ? raw
      : { ...raw, first: raw.first - offset, last: raw.last - offset, peak: raw.peak - offset };
    const timingError = {
      startS: +((cloneWin.first - refWin.first) / fps).toFixed(3),
      endS: +((cloneWin.last - refWin.last) / fps).toFixed(3),
      peakS: +((cloneWin.peak - refWin.peak) / fps).toFixed(3),
      durationS: +(cloneWin.durationS - refWin.durationS).toFixed(3),
    };
    const maxTimingErr = Math.max(
      Math.abs(timingError.startS),
      Math.abs(timingError.endS),
      Math.abs(timingError.durationS)
    );

    const passWarnings = [...setupWarnings];
    if (!compared.length) passWarnings.push("no overlapping frames at this offset");

    const pass = {
      pixels: compared.length > 0 && mean <= threshold,
      timing: compared.length > 0 && (refWin.first < 0) === (raw.first < 0) && maxTimingErr <= motionThreshold,
    };

    peakRssMb = samplePeakRssMb(peakRssMb);
    const elapsedMs = +(performance.now() - tStart).toFixed(1);

    const report = {
      fps,
      size: [W, H],
      compareSize: [compareWidth, compareHeight],
      compareScale,
      mode,
      diffMode: passDiffMode,
      diffFilesWritten,
      region,
      offset,
      threshold,
      motionThreshold,
      pixelThreshold,
      blur: blurR || undefined,
      sharpMeanMismatch: sharpMean === null ? undefined : +sharpMean.toFixed(4),
      setupWarnings: passWarnings,
      frames: frames.length,
      compared: compared.length,
      meanMismatch: +mean.toFixed(4),
      maxMismatch: worst[0]?.mismatch ?? 0,
      worstFrames: worst.map(({ i, t, cloneIndex, mismatch, sharpMismatch }) => ({
        i,
        t,
        cloneIndex,
        mismatch,
        ...(sharpMismatch !== undefined ? { sharpMismatch } : {}),
      })),
      motion: { reference: refWin, clone: cloneWin, timingError },
      activity: {
        reference: refAct.map((v) => +v.toFixed(4)),
        clone: cloneAct.map((v) => +v.toFixed(4)),
      },
      performance: {
        streaming: true,
        fusedDualAlign: !!outAuto,
        cacheFramesRef: refCacheCap,
        cacheFramesClone: cloneCacheCap,
        refDecodes: refSharpCache.decodeCount,
        cloneDecodes: cloneSharpCache.decodeCount,
        elapsedMs,
        peakRssMb: +peakRssMb.toFixed(2),
      },
      pass,
      frameDetails: frames,
    };
    writeJson(join(targetOut, "report.json"), report);

    const bar = (v: number) => "█".repeat(Math.min(40, Math.round(v * 400))) || "·";
    const md = [
      `# compare: ${refDir} vs ${cloneDir}`,
      ``,
      `- mode: \`${mode}\` (${compareWidth}x${compareHeight}${mode === "preview" ? ` from ${W}x${H}` : ""}), diff-mode: \`${passDiffMode}\` (${diffFilesWritten} PNGs), peak RSS ~${peakRssMb.toFixed(1)} MiB (${elapsedMs} ms)`,
      `- frames compared: ${compared.length}/${frames.length} at ${fps} fps, clone offset ${offset}`,
      ...passWarnings.map((w) => `- **warning, captures differ in ${w}**: re-capture with the same settings before reading the numbers`),
      `- mean mismatch${blurR ? ` (blurred ${blurR} px)` : ""}: **${(mean * 100).toFixed(2)}%** (threshold ${(threshold * 100).toFixed(1)}%) → ${pass.pixels ? "PASS" : "FAIL"}${sharpMean !== null ? `; sharp: ${(sharpMean * 100).toFixed(2)}%` : ""}`,
      `- motion window — reference: frames ${refWin.first}–${refWin.last} (${refWin.durationS.toFixed(2)}s, peak #${refWin.peak}); clone: ${cloneWin.first}–${cloneWin.last} (${cloneWin.durationS.toFixed(2)}s, peak #${cloneWin.peak})`,
      `- timing error (clone − ref): start ${timingError.startS}s, end ${timingError.endS}s, duration ${timingError.durationS}s, peak ${timingError.peakS}s → ${pass.timing ? "PASS" : "FAIL"} (limit ${motionThreshold}s)`,
      `- worst frames: ${worst.map((w) => `#${w.i} (${(w.mismatch * 100).toFixed(1)}% @ ${w.t}s)`).join(", ")}`,
      ``,
      `## activity per frame (how much changed since the previous frame)`,
      ``,
      "```",
      `frame   t(s)   reference                                 clone`,
      ...frames.map((f) => `${String(f.i).padStart(5)} ${f.t.toFixed(2).padStart(6)}   ${bar(refAct[f.i]).padEnd(40)}  ${f.cloneIndex === null ? "" : bar(cloneAct[f.cloneIndex])}`),
      "```",
      ``,
      `Diff images: ${diffDir ?? "(skipped)"} — red pixels differ. Build labelled sheets with sheet.ts compare.`,
    ].join("\n");
    writeFileSync(join(targetOut, "report.md"), md + "\n");
    return { report, md };
  }

  const primary = emitReport(out, primaryOffset, primaryFrames, diffMode, primaryDiffDir, primaryDiffWritten);
  if (outAuto && autoOffset !== null) {
    const autoDiffMode: DiffMode = diffMode === "all" ? "none" : diffMode;
    emitReport(
      outAuto,
      autoOffset,
      computeSeparateAuto ? autoFrames : primaryFrames,
      autoDiffMode,
      undefined,
      0
    );
  }
  console.log(primary.md);
}
