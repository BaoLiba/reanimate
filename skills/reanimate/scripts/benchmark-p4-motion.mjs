// 1080p 270-frame benchmark for P4 motion-scene tracker (single-target, camera compensation, 3-target).
// Measured strictly separately from compare.ts RSS benchmark.
// Usage: node skills/reanimate/scripts/benchmark-p4-motion.mjs [--frames 270] [--width 1920] [--height 1080]
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { spawnSync } from "node:child_process";
import { ffmpegPath, num, parseArgs, readJson, SCRIPTS_DIR, writeJson } from "./lib.ts";

function resolveBun() {
  const probe = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (!probe.error && probe.status === 0) return "bun";
  if (process.platform === "win32" && process.env.USERPROFILE) {
    return join(process.env.USERPROFILE, ".bun", "bin", "bun.exe");
  }
  return "bun";
}

const a = parseArgs(process.argv.slice(2));
const width = Math.round(num(a.width, 1920));
const height = Math.round(num(a.height, 1080));
const frames = Math.round(num(a.frames, 270));
const fps = Math.round(num(a.fps, 30));

const root = mkdtempSync(join(tmpdir(), "reanimate-p4-bench-"));
try {
  // Generate 1080p 270-frame synthetic test clip via Python + OpenCV (fast, low RAM streaming encoder!)
  const videoPath = join(root, "bench-1080p-270f.mp4");
  const pyBin = process.platform === "win32" ? "python" : "python3";
  const genPy = `
import math, subprocess, sys
import cv2, numpy as np

w, h, n, fps = ${width}, ${height}, ${frames}, ${fps}
out_mp4 = ${JSON.stringify(videoPath)}
ffmpeg = ${JSON.stringify(ffmpegPath())}

# Base textured background canvas (slightly oversized for pan/zoom/roll)
rng = np.random.default_rng(42)
grid = rng.integers(25, 95, size=(h // 24 + 4, w // 24 + 4, 3), dtype=np.uint8)
bg_base = cv2.resize(grid, (w, h), interpolation=cv2.INTER_NEAREST)
# Add crisp grid lines for high-contrast camera corners
bg_base[::48, :, :] = np.clip(bg_base[::48, :, :].astype(np.int32) + 45, 0, 255).astype(np.uint8)
bg_base[:, ::48, :] = np.clip(bg_base[:, ::48, :].astype(np.int32) + 45, 0, 255).astype(np.uint8)

def draw_card(img, cx, cy, scale, angle_deg, color):
    hw, hh = 52, 36
    # Draw onto small patch then warp
    patch = np.full((hh*2, hw*2, 3), color, dtype=np.uint8)
    cv2.circle(patch, (hw - 28, hh - 14), 10, (255, 255, 255), -1)
    cv2.rectangle(patch, (hw + 14, hh + 12), (hw + 38, hh + 22), (255, 255, 255), -1)
    cv2.rectangle(patch, (hw - 12, hh - 6), (hw + 32, hh + 6), (25, 31, 42), -1)
    rad = math.radians(angle_deg)
    c, s = scale * math.cos(rad), scale * math.sin(rad)
    M = np.array([[c, -s, cx - (c*hw - s*hh)], [s, c, cy - (s*hw + c*hh)]], dtype=np.float32)
    mask = np.full((hh*2, hw*2), 255, dtype=np.uint8)
    warped = cv2.warpAffine(patch, M, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
    wmask = cv2.warpAffine(mask, M, (w, h), flags=cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT) > 127
    img[wmask] = warped[wmask]

proc = subprocess.Popen(
    [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24",
     "-s", f"{w}x{h}", "-framerate", str(fps), "-i", "pipe:0", "-an",
     "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p", out_mp4],
    stdin=subprocess.PIPE,
)
assert proc.stdin is not None
for i in range(n):
    u = i / max(1, n - 1)
    sc = 1.0 + 0.12 * u
    rad = math.radians(4.0 * math.sin(2 * math.pi * u))
    ca, sa = sc * math.cos(rad), sc * math.sin(rad)
    tx = w * 0.5 + 80 * u - w * 0.5 * ca + h * 0.5 * sa
    ty = h * 0.5 - 30 * u - w * 0.5 * sa - h * 0.5 * ca
    M = np.array([[ca, -sa, tx], [sa, ca, ty]], dtype=np.float32)
    frame = cv2.warpAffine(bg_base, M, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
    # World target A
    ax_l, ay_l = 520 + 120 * u, 420
    ax_s = ca * ax_l - sa * ay_l + tx
    ay_s = sa * ax_l + ca * ay_l + ty
    draw_card(frame, ax_s, ay_s, sc * (1.0 + 0.15 * u), math.degrees(rad) + 180 * u, (34, 147, 245))
    # World target B
    bx_l, by_l = 1220 - 100 * u, 700
    bx_s = ca * bx_l - sa * by_l + tx
    by_s = sa * bx_l + ca * by_l + ty
    draw_card(frame, bx_s, by_s, sc, math.degrees(rad), (193, 201, 14))
    # Screen HUD H
    draw_card(frame, 1650, 180, 1.0, 0.0, (242, 121, 193))
    proc.stdin.write(frame.tobytes())
proc.stdin.close()
rc = proc.wait()
sys.exit(rc)
`;
  const genRun = spawnSync(pyBin, ["-c", genPy], { encoding: "utf8", timeout: 180000 });
  if (genRun.status !== 0) throw new Error(`benchmark clip gen failed: ${genRun.stderr}`);

  const targets1 = join(root, "targets-1.json");
  const targets3 = join(root, "targets-3.json");
  writeJson(targets1, {
    schema: "reanimate.targets.v1",
    targets: [{ id: "A", initFrame: 0, roi: [520 - 52, 420 - 36, 104, 72] }],
  });
  writeJson(targets3, {
    schema: "reanimate.targets.v1",
    targets: [
      { id: "A", initFrame: 0, roi: [520 - 52, 420 - 36, 104, 72] },
      { id: "B", initFrame: 0, roi: [1220 - 52, 700 - 36, 104, 72] },
      { id: "H", initFrame: 0, roi: [1650 - 52, 180 - 36, 104, 72] },
    ],
  });

  const bun = resolveBun();
  const trackTs = join(SCRIPTS_DIR, "track-video.ts");
  const scenarios = [
    { name: "single_target_no_camera", targets: targets1, camera: "off" },
    { name: "single_target_with_camera", targets: targets1, camera: "auto" },
    { name: "three_targets_with_camera", targets: targets3, camera: "auto" },
  ];

  const results = [];
  for (const sc of scenarios) {
    const outDir = join(root, sc.name);
    mkdirSync(outDir, { recursive: true });
    const t0 = performance.now();
    const r = spawnSync(
      bun,
      [trackTs, "--in", videoPath, "--targets", sc.targets, "--motion", "similarity", "--camera", sc.camera, "--no-detect-shots", "--out", outDir],
      { encoding: "utf8", timeout: 300000, maxBuffer: 32 << 20 }
    );
    const wallMs = +(performance.now() - t0).toFixed(1);
    if (r.status !== 0) throw new Error(`${sc.name} failed: ${r.stderr}`);
    const doc = readJson(join(outDir, "motion-scene.json"));
    results.push({
      scenario: sc.name,
      wallMs,
      pythonElapsedMs: doc.tracker.elapsedMs,
      peakMemoryMb: doc.tracker.peakMemoryMb,
      cameraValidRatio: doc.camera.validRatio,
      targetsCoverage: Object.fromEntries(Object.entries(doc.targets).map(([k, v]) => [k, v.summary.activeShotCoverage])),
    });
  }

  console.log(
    JSON.stringify(
      {
        resolution: `${width}x${height}`,
        frames,
        fps,
        hardware: {
          platform: `${platform()} ${release()}`,
          cpuModel: cpus()[0]?.model || "unknown",
          cpuCores: cpus().length,
          totalMemGiB: +(totalmem() / (1024 ** 3)).toFixed(2),
        },
        method: "streaming single-pass OpenCV decode + YUV Gauss-Newton similarity + keyframe-warped LK camera; Python OS peak RSS (GetProcessMemoryInfo / ru_maxrss)",
        results,
      },
      null,
      2
    )
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
