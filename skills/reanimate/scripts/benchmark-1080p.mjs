// Reproducible 30-second 1080p (1920x1080 @ 30fps = 900 frames) streaming-decode memory & timing benchmark for P1 track_video.py.
// Usage: node skills/reanimate/scripts/benchmark-1080p.mjs
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const SCRIPTS_DIR = import.meta.dirname;
const REPO_ROOT = resolve(SCRIPTS_DIR, "..", "..", "..");

function findBun() {
  const probe = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (probe.status === 0) return "bun";
  if (process.platform === "win32" && process.env.USERPROFILE) {
    const fallback = join(process.env.USERPROFILE, ".bun", "bin", "bun.exe");
    if (existsSync(fallback)) return fallback;
  }
  throw new Error("bun executable not found");
}

function findFfmpeg() {
  const bin = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const p = join(SCRIPTS_DIR, "node_modules", "ffmpeg-static", bin);
  if (!existsSync(p)) throw new Error(`ffmpeg-static missing at ${p}`);
  return p;
}

const BUN = findBun();
const FFMPEG = findFfmpeg();
const root = mkdtempSync(join(tmpdir(), "reanimate-bench-1080p-"));

try {
  const videoPath = join(root, "bench_30s_1080p.mp4");
  const tGen0 = performance.now();
  // Generate a 30s 1920x1080 @ 30fps (900 frames) H.264 MP4 with a crisp two-tone 80x80 moving sprite:
  // rests at x=100 for t in [0, 2s], moves +1200px linearly over [2s, 22s], rests at x=1300 for [22s, 30s].
  const xExpr = "if(lt(t,2),100,if(lt(t,22),100+1200*(t-2)/20,1300))";
  const fc = `[1:v]drawbox=x=18:y=18:w=44:h=44:color=0x1e3a5f@1.0:t=fill[box];[0:v][box]overlay=x='${xExpr}':y=500`;
  const gen = spawnSync(
    FFMPEG,
    [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "color=c=#182536:s=1920x1080:r=30:d=30",
      "-f", "lavfi", "-i", "color=c=#ffba59:s=80x80:r=30:d=30",
      "-filter_complex", fc,
      "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20",
      videoPath,
    ],
    { encoding: "utf8", timeout: 120000 }
  );
  assert.equal(gen.status, 0, `ffmpeg benchmark video generation failed: ${gen.stderr}`);
  const genMs = Math.round(performance.now() - tGen0);

  const outDir = join(root, "tracked");
  const tTrk0 = performance.now();
  const trk = spawnSync(
    BUN,
    [
      join(SCRIPTS_DIR, "track-video.ts"),
      "--in", videoPath,
      "--roi", "100,500,80,80",
      "--out", outDir,
      "--selector", "#box",
      "--prop", "x",
    ],
    { encoding: "utf8", cwd: REPO_ROOT, timeout: 180000 }
  );
  assert.equal(trk.status, 0, `track-video failed: ${trk.stderr}\n${trk.stdout}`);
  const wallMs = Math.round(performance.now() - tTrk0);

  const vt = JSON.parse(readFileSync(join(outDir, "video-track.json"), "utf8"));
  const rawPreloadEstimateMb = +((vt.video.frameCount * 1920 * 1080 * 3) / (1024 * 1024)).toFixed(1);
  const dxErr = +(vt.summary.displacement.dx - 1200).toFixed(2);
  const peakMb = vt.tracker.peakMemoryMb;

  assert.equal(vt.tracker.decodeMode, "streaming-single-frame");
  assert.equal(vt.video.width, 1920);
  assert.equal(vt.video.height, 1080);
  assert.equal(vt.video.frameCount, 900);
  assert.equal(vt.video.timestampSource, "ffmpeg_pts");
  assert.equal(vt.video.droppedFrameCount, 0);
  assert.equal(vt.summary.unknownFrames, 0);
  assert.ok(Math.abs(dxErr) <= 5, `1080p displacement error ${dxErr}px exceeds 5px`);
  assert.ok(typeof peakMb === "number" && peakMb < 512, `expected streaming peak memory < 512 MiB, got ${peakMb} MiB`);

  console.log(
    JSON.stringify(
      {
        benchmark: "30s-1080p-30fps-streaming-decode",
        video: {
          resolution: `${vt.video.width}x${vt.video.height}`,
          fps: vt.video.nominalFps,
          frameCount: vt.video.frameCount,
          durationMs: vt.video.durationMs,
          timestampSource: vt.video.timestampSource,
          droppedFrames: vt.video.droppedFrameCount,
        },
        performance: {
          videoGenMs: genMs,
          trackerPythonElapsedMs: vt.tracker.elapsedMs,
          endToEndWallMs: wallMs,
          peakMemoryMb: peakMb,
          naivePreloadEstimateMb: rawPreloadEstimateMb,
          memoryReductionFactor: +(rawPreloadEstimateMb / peakMb).toFixed(1),
        },
        accuracy: {
          expectedDxPx: 1200,
          measuredDxPx: vt.summary.displacement.dx,
          dxErrorPx: dxErr,
          measuredDyPx: vt.summary.displacement.dy,
          trackedFrames: vt.summary.trackedFrames,
          unknownFrames: vt.summary.unknownFrames,
          meanConfidence: vt.summary.meanTrackedConfidence,
        },
        pass: true,
      },
      null,
      2
    )
  );
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
