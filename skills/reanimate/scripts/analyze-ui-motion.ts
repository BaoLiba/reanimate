// Optional P4-2 UI progress bar & scanner sweep motion analyzer CLI wrapper.
// Invokes analyze_ui_motion.py with real FFmpeg PTS timestamps, integrates P4-1 shot detection,
// and writes ui-motion.json + series-front.json ready for hyperframes-export.ts generate --ui-motion.
//
// Usage: bun analyze-ui-motion.ts --in <video|gif> --out <dir> [--kind auto|progress-bar|scanner-sweep] [--roi x,y,w,h]
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { abs, ffmpegPath, parseArgs, SCRIPTS_DIR, usage } from "./lib.ts";

const HELP = `
analyze-ui-motion.ts — specialized UI progress bar, health bar, and scanner sweep analyzer (P4-2).

  bun analyze-ui-motion.ts --in <video.mp4|.webm|.mov|.gif> --out <dir> [options]

  --kind K               auto (default) | progress-bar | scanner-sweep
  --roi x,y,w,h          optional target track/scan region in source pixel coordinates
  --axis A               auto (default) | x | y
  --anchor A             auto (default) | start | end (fill origin anchor for progress bars)
  --init-frame N         0-based frame selecting active shot via P4-1 detector, default 0
  --shot-frames A,B      optional explicit frame range override
  --no-detect-shots      analyze full video without P4-1 shot boundary clipping
  --python BIN           explicit python executable (default: auto-detect python / python3 / py -3)

Writes <out>/ui-motion.json and <out>/series-front.json.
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
  throw new Error("Python 3 is required for UI motion analysis (not found on PATH). Pass --python <path> or install Python 3.");
}

const a = parseArgs(process.argv.slice(2));
if (a.help || !a.in || !a.out) usage(HELP);

const py = resolvePython(a.python ? String(a.python) : undefined);
const script = join(SCRIPTS_DIR, "analyze_ui_motion.py");
if (!existsSync(script)) throw new Error(`UI motion analyzer script missing: ${script}`);

const pyArgs: string[] = [...py.prefix, script, "--in", abs(String(a.in)), "--out", abs(String(a.out))];
if (a.kind) pyArgs.push("--kind", String(a.kind));
if (a.roi) pyArgs.push("--roi", String(a.roi));
if (a.axis) pyArgs.push("--axis", String(a.axis));
if (a.anchor) pyArgs.push("--anchor", String(a.anchor));
if (a["init-frame"] !== undefined) pyArgs.push("--init-frame", String(a["init-frame"]));
if (a["shot-frames"]) pyArgs.push("--shot-frames", String(a["shot-frames"]));
if (a["no-detect-shots"]) pyArgs.push("--no-detect-shots");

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
