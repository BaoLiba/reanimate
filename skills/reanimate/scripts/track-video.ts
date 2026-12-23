// Optional OpenCV single-target video motion tracker CLI wrapper.
// Invokes track_video.py with real FFmpeg PTS timestamps, outputs video-track.json, track.json,
// and series-<prop>.json compatible with easing.ts --series and easing.ts --track.
//
// Usage: bun track-video.ts --in <video> --roi x,y,w,h --out <dir> [options]
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { abs, ffmpegPath, parseArgs, SCRIPTS_DIR, usage } from "./lib.ts";

const HELP = `
track-video.ts — optional OpenCV single-target motion tracker for videos.

  bun track-video.ts --in <video.mp4|.webm|.mov|.gif> --roi x,y,w,h --out <dir> [options]

  --roi x,y,w,h           initial target bounding box in source pixel coordinates
  --search-region x,y,w,h optional restricted search region (default: full frame)
  --search-margin PX      local search margin around previous box, default 64 (0 = full search region)
  --init-frame N          0-based frame index to sample ROI template, default 0
  --min-confidence F      minimum NCC confidence 0..1 to accept tracking, default 0.65 (lower marks unknown)
  --selector CSS          selector label written into track.json, default "#target"
  --prop P                property for easing.ts --series (x|y|cx|cy|dx|dy), default "x"
  --no-detect-shots       disable P4-1 automatic shot boundary detection
  --min-shot-frames N     minimum frames between consecutive shot cuts, default 6
  --python BIN            explicit python executable (default: auto-detect python / python3 / py -3)
  --print-series          print [[t_ms, value], ...] JSON directly to stdout

Optional dependency: Python 3 + opencv-python + numpy (python -m pip install opencv-python numpy).
Writes <out>/video-track.json, <out>/track.json, and <out>/series-<prop>.json.
`;

function resolvePython(explicit?: string): { cmd: string; prefix: string[] } {
  if (explicit) return { cmd: explicit, prefix: [] };
  const candidates: { cmd: string; prefix: string[] }[] = process.platform === "win32"
    ? [{ cmd: "python", prefix: [] }, { cmd: "py", prefix: ["-3"] }, { cmd: "python3", prefix: [] }]
    : [{ cmd: "python3", prefix: [] }, { cmd: "python", prefix: [] }];
  for (const c of candidates) {
    const r = spawnSync(c.cmd, [...c.prefix, "--version"], { encoding: "utf8" });
    if (!r.error && r.status === 0) return c;
  }
  throw new Error("Python 3 is required for optional OpenCV video tracking (not found on PATH). Pass --python <path> or install Python 3.");
}

const a = parseArgs(process.argv.slice(2));
if (a.help || !a.in || !a.roi || !a.out) usage(HELP);

const py = resolvePython(a.python ? String(a.python) : undefined);
const script = join(SCRIPTS_DIR, "track_video.py");
if (!existsSync(script)) throw new Error(`tracker script missing: ${script}`);

const pyArgs: string[] = [
  ...py.prefix,
  script,
  "--in", abs(String(a.in)),
  "--roi", String(a.roi),
  "--out", abs(String(a.out)),
];

if (a["search-region"]) pyArgs.push("--search-region", String(a["search-region"]));
if (a["search-margin"] !== undefined) pyArgs.push("--search-margin", String(a["search-margin"]));
if (a["init-frame"] !== undefined) pyArgs.push("--init-frame", String(a["init-frame"]));
if (a["min-confidence"] !== undefined) pyArgs.push("--min-confidence", String(a["min-confidence"]));
if (a.selector) pyArgs.push("--selector", String(a.selector));
if (a.prop) pyArgs.push("--prop", String(a.prop));
if (a["no-detect-shots"]) pyArgs.push("--no-detect-shots");
if (a["min-shot-frames"] !== undefined) pyArgs.push("--min-shot-frames", String(a["min-shot-frames"]));
if (a["print-series"]) pyArgs.push("--print-series");

try {
  pyArgs.push("--ffmpeg", ffmpegPath());
} catch {
  // Optional: fallback to OpenCV CAP_PROP_POS_MSEC when ffmpeg-static is absent
}

const res = spawnSync(py.cmd, pyArgs, {
  encoding: "utf8",
  maxBuffer: 64 << 20,
  env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
});
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
if (res.error) throw new Error(`failed to run ${py.cmd}: ${res.error.message}`);
process.exit(res.status ?? 1);
