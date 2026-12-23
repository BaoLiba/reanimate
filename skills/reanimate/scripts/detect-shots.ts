// Optional P4-1 shot boundary detection CLI wrapper.
// Prefers PySceneDetect when installed and combines it with OpenCV HSV histogram + SSIM + motion jump detection.
//
// Usage: bun detect-shots.ts --in <video> [--out <dir|shots.json>] [--min-shot-frames N] [--no-pyscenedetect]
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { abs, ffmpegPath, parseArgs, SCRIPTS_DIR, usage } from "./lib.ts";

const HELP = `
detect-shots.ts — shot boundary & scene-cut detector (PySceneDetect + OpenCV multi-cue).

  bun detect-shots.ts --in <video.mp4|.webm|.mov|.gif> [options]

  --out PATH             optional output directory (writes shots.json) or .json file path
  --min-shot-frames N    minimum frames between consecutive cuts, default 6
  --no-pyscenedetect     disable PySceneDetect and use OpenCV multi-cue detector only
  --python BIN           explicit python executable (default: auto-detect python / python3 / py -3)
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
  throw new Error("Python 3 is required for shot detection (not found on PATH). Pass --python <path> or install Python 3.");
}

const a = parseArgs(process.argv.slice(2));
if (a.help || !a.in) usage(HELP);

const py = resolvePython(a.python ? String(a.python) : undefined);
const script = join(SCRIPTS_DIR, "detect_shots.py");
if (!existsSync(script)) throw new Error(`shot detector script missing: ${script}`);

const pyArgs: string[] = [...py.prefix, script, "--in", abs(String(a.in))];
if (a.out) pyArgs.push("--out", abs(String(a.out)));
if (a["min-shot-frames"] !== undefined) pyArgs.push("--min-shot-frames", String(a["min-shot-frames"]));
if (a["no-pyscenedetect"]) pyArgs.push("--no-pyscenedetect");

try {
  pyArgs.push("--ffmpeg", ffmpegPath());
} catch {
  // Optional fallback to OpenCV timestamps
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
