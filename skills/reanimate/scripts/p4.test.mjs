import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { PNG } from "pngjs";
import {
  buildTimeoutPixelComparison,
  buildTimeoutTrajectoryComparison,
  canonicalizePathForCompare,
  pathsOverlap,
  renderVerificationMarkdown,
  validateVerifyPaths,
} from "./hyperframes-export.ts";
import { evaluateUiMotionAgainstReference } from "./ui-motion-eval.ts";

// P4 regression & fixture test suite (P4-0 streaming compare & timeout isolation,
// P4-1 shot boundary detection & unknown reason classification, P4-2 UI progress bar & scanner sweep).
// Run with: node --test skills/reanimate/scripts/p4.test.mjs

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

function findPython() {
  for (const [cmd, prefix] of process.platform === "win32"
    ? [["python", []], ["py", ["-3"]], ["python3", []]]
    : [["python3", []], ["python", []]]) {
    const r = spawnSync(cmd, [...prefix, "-c", "import cv2, numpy; print(cv2.__version__)"], { encoding: "utf8" });
    if (!r.error && r.status === 0) return { cmd, prefix, cv2: r.stdout.trim() };
  }
  return null;
}

const BUN = findBun();
const PY = findPython();

function runBun(script, args, timeout = 120000) {
  return spawnSync(BUN, [join(SCRIPTS_DIR, script), ...args], {
    encoding: "utf8",
    timeout,
    cwd: REPO_ROOT,
  });
}

// ============================================================================
// P4-0: Streaming compare.ts modes, diff-mode, fused dual-align, UNVERIFIED_TIMEOUT
// ============================================================================

test("P4-0: compare.ts supports --mode full/preview, --diff-mode none/worst/all, and fused --out-auto", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate p4-0 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const W = 64, H = 48;
  for (const [dir, shift] of [["ref", 0], ["clone", 2]]) {
    mkdirSync(join(root, dir));
    for (let i = 0; i < 16; i++) {
      const img = new PNG({ width: W, height: H });
      img.data.fill(255);
      const tIdx = i - shift;
      if (tIdx >= 4 && tIdx <= 10) {
        const x0 = Math.min(W - 12, 4 + (tIdx - 4) * 6);
        for (let y = 16; y < 32; y++) {
          for (let x = x0; x < x0 + 10; x++) {
            const p = (y * W + x) << 2;
            img.data[p] = 20; img.data[p + 1] = 120; img.data[p + 2] = 240; img.data[p + 3] = 255;
          }
        }
      }
      writeFileSync(join(root, dir, String(i).padStart(4, "0") + ".png"), PNG.sync.write(img));
    }
  }

  // 1. Fused --offset 0 + --out-auto + --diff-mode worst (--diff-top 3)
  const outRaw = join(root, "out-raw");
  const outAuto = join(root, "out-auto");
  const res = runBun("compare.ts", [
    "--ref", join(root, "ref"),
    "--clone", join(root, "clone"),
    "--offset", "0",
    "--out", outRaw,
    "--out-auto", outAuto,
    "--fps", "25",
    "--mode", "full",
    "--diff-mode", "worst",
    "--diff-top", "3",
  ]);
  assert.equal(res.status, 0, res.stderr);

  const rawRep = JSON.parse(readFileSync(join(outRaw, "report.json"), "utf8"));
  const autoRep = JSON.parse(readFileSync(join(outAuto, "report.json"), "utf8"));
  assert.equal(rawRep.mode, "full");
  assert.equal(rawRep.diffMode, "worst");
  assert.equal(rawRep.diffFilesWritten, 3);
  assert.equal(readdirSync(join(outRaw, "diff")).filter((f) => f.endsWith(".png")).length, 3);
  assert.equal(rawRep.performance.streaming, true);
  assert.equal(rawRep.offset, 0);
  assert.equal(rawRep.motion.timingError.startS, 0.08);

  assert.equal(autoRep.offset, 2);
  assert.equal(autoRep.meanMismatch, 0);
  assert.equal(autoRep.pass.pixels, true);
  assert.equal(autoRep.pass.timing, true);

  // 2. Preview mode + --diff-mode none
  const outPrev = join(root, "out-preview");
  const prevRes = runBun("compare.ts", [
    "--ref", join(root, "ref"),
    "--clone", join(root, "clone"),
    "--out", outPrev,
    "--fps", "25",
    "--mode", "preview",
    "--preview-max-dim", "32",
    "--diff-mode", "none",
  ]);
  assert.equal(prevRes.status, 0, prevRes.stderr);
  const prevRep = JSON.parse(readFileSync(join(outPrev, "report.json"), "utf8"));
  assert.equal(prevRep.mode, "preview");
  assert.equal(prevRep.compareSize[0], 32);
  assert.equal(prevRep.diffFilesWritten, 0);
  assert.equal(existsSync(join(outPrev, "diff")), false);
  assert.equal(prevRep.offset, 2);
});

test("P4-0: UNVERIFIED_TIMEOUT status is distinct from PASS/FAIL and never blocks trajectory verdict", () => {
  const pixTimeout = buildTimeoutPixelComparison({
    timeoutMs: 180000,
    mode: "full",
    diffMode: "none",
    detail: "compare.ts timed out after 180000ms",
  });
  assert.equal(pixTimeout.status, "UNVERIFIED_TIMEOUT");
  assert.equal(pixTimeout.rawOffset0, null);

  const trkTimeout = buildTimeoutTrajectoryComparison({
    timeoutMs: 180000,
    detail: "track-video.ts timed out",
  });
  assert.equal(trkTimeout.referenceMatchStatus, "UNVERIFIED_TIMEOUT");
  assert.equal(trkTimeout.passTrajectory, null);
  assert.equal(trkTimeout.passReferenceMatch, null);

  // Verify Markdown shows UNVERIFIED_TIMEOUT for pixels while STILL reporting real trajectory PASS!
  const md = renderVerificationMarkdown({
    overallStatus: "completed_with_timeout",
    hyperframesVersion: "0.10.63",
    inputResolution: { width: 1920, height: 1080 },
    timebase: { fps: 30, totalDurationMs: 3000 },
    provenance: { mode: "automatic", sourceNote: "timeout-isolation-test" },
    variants: [
      {
        variant: "original",
        checkStatus: "passed",
        renderStatus: "rendered",
        framesRendered: 90,
        theme: { background: "#182536", dotColor: "#ffba59" },
        pixelComparison: pixTimeout,
        trajectoryComparison: {
          verificationMode: "reference-trajectory-match",
          referenceMatchStatus: "pass",
          trackedFrames: 90,
          passTrajectory: true,
          failReasons: [],
          referenceComparison: {
            x: { meanAbsDiffPx: 1.1, maxAbsDiffPx: 2.2, normalizedRmse: 0.01 },
            y: { meanAbsDiffPx: 0.2, maxAbsDiffPx: 0.5, normalizedRmse: 0.002 },
            coverage: {
              reference: { coverage: 1.0 },
              clone: { coverage: 1.0 },
              effectiveOverlapCoverage: 1.0,
            },
            easing: { reference: { family: "linear" }, clone: { family: "linear" } },
          },
        },
      },
    ],
  });
  assert.match(md, /Overall Status: `completed_with_timeout`/);
  assert.match(md, /UNVERIFIED_TIMEOUT \(180000ms\)/);
  assert.match(md, /\| PASS \|$/m);
});

// ============================================================================
// P4-1: Shot boundary detection & unknown-frame classification (anti-cheating)
// ============================================================================

test("P4-1: detects scene cut, classifies shot_boundary_outside/target_occluded/tracking_failed honestly", (t) => {
  assert.ok(PY, "OpenCV + numpy required for P4-1 test");
  const root = mkdtempSync(join(tmpdir(), "reanimate p4-1 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Build 45-frame video at 25fps with:
  // - Shot 0 (frames 0..14): bright warm orange textured scene (no target)
  // - Hard scene cut at frame 15
  // - Shot 1 (frames 15..44, 30 frames): dark blue scene with moving yellow circle
  //   - frames 15..17: target not yet appeared (3 frames -> target_not_appeared)
  //   - frames 18..25: target tracked (8 frames)
  //   - frames 26..28: brief occlusion (3 frames -> target_occluded)
  //   - frames 29..36: target recovers & tracked (8 frames)
  //   - frames 37..44: target lost & never recovers (8 frames -> tracking_failed; MUST stay in activeShot denominator!)
  const vidPath = join(root, "two_shots.avi");
  const pyGen = `
import cv2, numpy as np
out = cv2.VideoWriter(r"${vidPath}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (320, 180))
for i in range(45):
    if i < 15:
        img = np.full((180, 320, 3), (40, 165, 245), dtype=np.uint8)
        cv2.rectangle(img, (20, 20), (300, 160), (20, 90, 200), -1)
        cv2.circle(img, (80 + i * 5, 90), 30, (255, 255, 255), -1)
    else:
        img = np.full((180, 320, 3), (50, 25, 15), dtype=np.uint8)
        if (18 <= i <= 25) or (29 <= i <= 36):
            cx = 50 + (i - 18) * 10
            cv2.circle(img, (cx, 90), 18, (60, 220, 255), -1)
    out.write(img)
out.release()
`;
  const gen = spawnSync(PY.cmd, [...PY.prefix, "-c", pyGen], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);

  // 1. Standalone detect-shots.ts
  const shotsOut = join(root, "shots");
  const det = runBun("detect-shots.ts", ["--in", vidPath, "--out", shotsOut]);
  assert.equal(det.status, 0, det.stderr);
  const shots = JSON.parse(readFileSync(join(shotsOut, "shots.json"), "utf8"));
  assert.equal(shots.cutCount, 1, `expected 1 hard cut, got ${JSON.stringify(shots.cuts)}`);
  assert.equal(shots.cuts[0].frame, 15);
  assert.ok(shots.cuts[0].confidence >= 0.6, `expected high cut confidence, got ${shots.cuts[0].confidence}`);
  assert.equal(shots.shots.length, 2);
  assert.equal(shots.shots[1].startFrame, 15);
  assert.equal(shots.shots[1].endFrame, 44);

  // 2. Integrated track-video.ts initialized at frame 18 (inside Shot 1)
  const trkOut = join(root, "track");
  const trk = runBun("track-video.ts", [
    "--in", vidPath,
    "--roi", "32,72,36,36",
    "--init-frame", "18",
    "--out", trkOut,
    "--selector", "#dot",
    "--min-confidence", "0.7",
  ]);
  assert.equal(trk.status, 0, trk.stderr);
  const vt = JSON.parse(readFileSync(join(trkOut, "video-track.json"), "utf8"));

  // Full video coverage: 16 / 45 = 35.56%
  assert.equal(vt.summary.trackedFrames, 16);
  assert.ok(Math.abs(vt.summary.trackingRatio - 16 / 45) < 0.01);

  // Active shot coverage: denominator MUST be all 30 frames of Shot 1 (16 / 30 = 53.33%), NOT trimmed!
  assert.equal(vt.summary.activeShot.shotIndex, 1);
  assert.equal(vt.summary.activeShot.startFrame, 15);
  assert.equal(vt.summary.activeShot.endFrame, 44);
  assert.equal(vt.summary.activeShot.frameCount, 30);
  assert.equal(vt.summary.activeShot.trackedFrames, 16);
  assert.ok(Math.abs(vt.summary.activeShot.coverage - 16 / 30) < 0.01);

  // Effective action interval MUST keep unrecovered tail tracking_failed frames in denominator (16 / 27 = 59.26%)
  assert.equal(vt.summary.effectiveActionInterval.startFrame, 18);
  assert.equal(vt.summary.effectiveActionInterval.endFrame, 44);
  assert.equal(vt.summary.effectiveActionInterval.includesUnrecoveredTailLoss, true);
  assert.ok(vt.summary.effectiveActionInterval.coverage < 0.65, "must never drop tracking_failed tail to inflate coverage");

  // Exact unknown reason classification (P4-B03: temporal-position reasons explicitly marked `_inferred`)
  assert.equal(vt.summary.unknownReasonCounts.shot_boundary_outside, 15);
  assert.equal(vt.summary.unknownReasonCounts.target_not_appeared_inferred, 3);
  assert.equal(vt.summary.unknownReasonCounts.target_occluded_inferred, 3);
  assert.equal(vt.summary.unknownReasonCounts.tracking_failed, 8);
  assert.match(vt.summary.activeShot.reasonInferenceNote, /not physical occlusion/i);
  const inferredObs = vt.observations.filter((o) => o.reason === "target_occluded_inferred");
  assert.equal(inferredObs.length, 3);
  assert.equal(inferredObs[0].reasonBasis, "temporal_position_inferred");
});

// ============================================================================
// P4-2: Self-made ground-truth fixtures for horizontal, vertical, reverse bars & scanner sweep
// ============================================================================

test("P4-2: horizontal, vertical, and reverse/draining progress bars meet <=2% axis error & <=1 frame timing", (t) => {
  assert.ok(PY, "OpenCV + numpy required for P4-2 fixtures");
  const root = mkdtempSync(join(tmpdir(), "reanimate p4-2 bars "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Generate 3 ground-truth progress bar videos (25fps, 40 frames = 1600ms, motion from frame 5 [200ms] to frame 30 [1200ms]):
  // 1) Horizontal L->R easeInOutQuad: x=40..360 (span 320px in 400x120)
  // 2) Vertical B->T linear: y=260->40 (span 220px in 120x300)
  // 3) Reverse/draining horizontal health bar easeOutCubic: 100% -> 25% (x=360->120 in 400x120)
  const hVid = join(root, "bar_horiz.avi");
  const vVid = join(root, "bar_vert.avi");
  const rVid = join(root, "bar_drain.avi");

  const pyGen = `
import cv2, numpy as np

def ease_inout_quad(u):
    return 2*u*u if u < 0.5 else 1 - ((-2*u + 2)**2)/2

def ease_out_cubic(u):
    return 1 - (1 - u)**3

# 1. Horizontal L->R (400x120, bar track x=40..360, y=44..76)
w1 = cv2.VideoWriter(r"${hVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (400, 120))
for i in range(40):
    img = np.full((120, 400, 3), (36, 26, 20), dtype=np.uint8)
    cv2.rectangle(img, (40, 44), (360, 76), (55, 45, 40), -1)
    u = max(0.0, min(1.0, (i - 5) / 25.0))
    p = ease_inout_quad(u)
    x_front = int(round(40 + 320 * p))
    if x_front > 40:
        cv2.rectangle(img, (40, 46), (x_front, 74), (65, 195, 250), -1)
    w1.write(img)
w1.release()

# 2. Vertical B->T (120x300, bar track x=44..76, y=40..260)
w2 = cv2.VideoWriter(r"${vVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (120, 300))
for i in range(40):
    img = np.full((300, 120, 3), (30, 30, 38), dtype=np.uint8)
    cv2.rectangle(img, (44, 40), (76, 260), (50, 50, 62), -1)
    u = max(0.0, min(1.0, (i - 5) / 25.0))
    y_front = int(round(260 - 220 * u))
    if y_front < 260:
        cv2.rectangle(img, (46, y_front), (74, 260), (90, 230, 120), -1)
    w2.write(img)
w2.release()

# 3. Reverse / draining health bar (400x120, track x=40..360, y=44..76, 100% -> 25%)
w3 = cv2.VideoWriter(r"${rVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (400, 120))
for i in range(40):
    img = np.full((120, 400, 3), (28, 22, 24), dtype=np.uint8)
    cv2.rectangle(img, (40, 44), (360, 76), (52, 42, 46), -1)
    u = max(0.0, min(1.0, (i - 5) / 25.0))
    frac = 1.0 - 0.75 * ease_out_cubic(u)
    x_front = int(round(40 + 320 * frac))
    cv2.rectangle(img, (40, 46), (x_front, 74), (60, 70, 235), -1)
    w3.write(img)
w3.release()
`;
  const gen = spawnSync(PY.cmd, [...PY.prefix, "-c", pyGen], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);

  const easeInOutQuad = (u) => (u < 0.5 ? 2 * u * u : 1 - ((-2 * u + 2) ** 2) / 2);
  const easeOutCubic = (u) => 1 - (1 - u) ** 3;

  // Test 1: Horizontal L->R
  const hOut = join(root, "out-h");
  const r1 = runBun("analyze-ui-motion.ts", ["--in", hVid, "--out", hOut, "--kind", "progress-bar", "--roi", "36,42,328,36"]);
  assert.equal(r1.status, 0, r1.stderr);
  const um1 = JSON.parse(readFileSync(join(hOut, "ui-motion.json"), "utf8"));
  assert.equal(um1.axis, "x");
  assert.equal(um1.pattern, "monotonic-increasing");
  assert.equal(um1.hyperframesPrimitive, "scaleX");
  assert.ok(Math.abs(um1.summary.startMs - 200) <= 40, `horiz startMs=${um1.summary.startMs}`);
  assert.ok(Math.abs(um1.summary.endMs - 1200) <= 40, `horiz endMs=${um1.summary.endMs}`);
  const hErrs = um1.observations.map((o, i) => {
    const u = Math.max(0, Math.min(1, (i - 5) / 25));
    return Math.abs(o.frontPx - (40 + 320 * easeInOutQuad(u)));
  });
  const hMeanErr = hErrs.reduce((a, b) => a + b, 0) / hErrs.length;
  assert.ok(hMeanErr <= 400 * 0.02, `horiz mean err ${hMeanErr}px exceeds 2% (8px)`);

  // Verify HyperFrames scaleX export
  const hf1 = join(root, "hf-h");
  const g1 = runBun("hyperframes-export.ts", ["generate", "--out", hf1, "--ui-motion", join(hOut, "ui-motion.json")]);
  assert.equal(g1.status, 0, g1.stderr);
  assert.match(readFileSync(join(hf1, "index.html"), "utf8"), /scaleX/);

  // Test 2: Vertical B->T
  const vOut = join(root, "out-v");
  const r2 = runBun("analyze-ui-motion.ts", ["--in", vVid, "--out", vOut, "--kind", "progress-bar", "--roi", "42,36,36,228"]);
  assert.equal(r2.status, 0, r2.stderr);
  const um2 = JSON.parse(readFileSync(join(vOut, "ui-motion.json"), "utf8"));
  assert.equal(um2.axis, "y");
  assert.equal(um2.anchor, "end");
  assert.equal(um2.hyperframesPrimitive, "scaleY");
  assert.ok(Math.abs(um2.summary.startMs - 200) <= 40, `vert startMs=${um2.summary.startMs}`);
  assert.ok(Math.abs(um2.summary.endMs - 1200) <= 40, `vert endMs=${um2.summary.endMs}`);
  const vErrs = um2.observations.map((o, i) => {
    const u = Math.max(0, Math.min(1, (i - 5) / 25));
    return Math.abs(o.frontPx - (260 - 220 * u));
  });
  const vMeanErr = vErrs.reduce((a, b) => a + b, 0) / vErrs.length;
  assert.ok(vMeanErr <= 300 * 0.02, `vert mean err ${vMeanErr}px exceeds 2% (6px)`);

  const hf2 = join(root, "hf-v");
  const g2 = runBun("hyperframes-export.ts", ["generate", "--out", hf2, "--ui-motion", join(vOut, "ui-motion.json")]);
  assert.equal(g2.status, 0, g2.stderr);
  assert.match(readFileSync(join(hf2, "index.html"), "utf8"), /scaleY/);

  // Test 3: Reverse / draining health bar (100% -> 25%)
  const dOut = join(root, "out-d");
  const r3 = runBun("analyze-ui-motion.ts", ["--in", rVid, "--out", dOut, "--kind", "progress-bar", "--roi", "36,42,328,36"]);
  assert.equal(r3.status, 0, r3.stderr);
  const um3 = JSON.parse(readFileSync(join(dOut, "ui-motion.json"), "utf8"));
  assert.equal(um3.axis, "x");
  assert.equal(um3.pattern, "monotonic-decreasing");
  assert.equal(um3.segments[0].direction, "decreasing");
  assert.ok(Math.abs(um3.summary.startMs - 200) <= 40, `drain startMs=${um3.summary.startMs}`);
  assert.ok(Math.abs(um3.summary.endMs - 1200) <= 40, `drain endMs=${um3.summary.endMs}`);
  const dErrs = um3.observations.map((o, i) => {
    const u = Math.max(0, Math.min(1, (i - 5) / 25));
    return Math.abs(o.frontPx - (40 + 320 * (1.0 - 0.75 * easeOutCubic(u))));
  });
  const dMeanErr = dErrs.reduce((a, b) => a + b, 0) / dErrs.length;
  assert.ok(dMeanErr <= 400 * 0.02, `drain mean err ${dMeanErr}px exceeds 2% (8px)`);
});

test("P4-2: bidirectional ping-pong scanner sweep with mask reveal meets <=2% error & exports clip-path", (t) => {
  assert.ok(PY, "OpenCV + numpy required for P4-2 scanner fixture");
  const root = mkdtempSync(join(tmpdir(), "reanimate p4-2 scan "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 200x300 @ 10fps, 40 frames (4000ms), cosine sweep y=20..280..20 with mask reveal above beam
  const sVid = join(root, "scanner.avi");
  const pyGen = `
import cv2, math, numpy as np
out = cv2.VideoWriter(r"${sVid}", cv2.VideoWriter_fourcc(*"MJPG"), 10.0, (200, 300))
base = np.full((300, 200, 3), (45, 42, 50), dtype=np.uint8)
reveal = np.full((300, 200, 3), (120, 85, 20), dtype=np.uint8)
for y in range(0, 300, 20):
    cv2.line(reveal, (0, y), (200, y), (160, 120, 40), 1)
for i in range(40):
    phase = 0.5 - 0.5 * math.cos(2.0 * math.pi * i / 40.0)
    sy = int(round(20 + 260 * phase))
    img = base.copy()
    img[:sy, :] = reveal[:sy, :]
    cv2.rectangle(img, (0, max(0, sy - 4)), (200, min(299, sy + 4)), (255, 240, 120), -1)
    cv2.line(img, (0, sy), (200, sy), (255, 255, 255), 2)
    out.write(img)
out.release()
`;
  const gen = spawnSync(PY.cmd, [...PY.prefix, "-c", pyGen], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);

  const outDir = join(root, "out-scan");
  const r = runBun("analyze-ui-motion.ts", ["--in", sVid, "--out", outDir, "--kind", "scanner-sweep", "--axis", "y", "--no-detect-shots"]);
  assert.equal(r.status, 0, r.stderr);
  const um = JSON.parse(readFileSync(join(outDir, "ui-motion.json"), "utf8"));
  assert.equal(um.kind, "scanner-sweep");
  assert.equal(um.axis, "y");
  assert.equal(um.pattern, "ping-pong");
  assert.equal(um.maskReveal, true);
  assert.equal(um.segments.length, 2);
  assert.equal(um.segments[0].direction, "increasing");
  assert.equal(um.segments[1].direction, "decreasing");

  const errs = um.observations.map((o, i) => {
    const phase = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 40);
    const gtY = 20 + 260 * phase;
    return Math.abs(o.frontPx - gtY);
  });
  const meanErr = errs.reduce((a, b) => a + b, 0) / errs.length;
  assert.ok(meanErr <= 300 * 0.02, `scanner mean err ${meanErr}px exceeds 2% (6px)`);

  // Verify HyperFrames clip-path + beam export
  const hfDir = join(root, "hf-scan");
  const g = runBun("hyperframes-export.ts", ["generate", "--out", hfDir, "--ui-motion", join(outDir, "ui-motion.json")]);
  assert.equal(g.status, 0, g.stderr);
  const html = readFileSync(join(hfDir, "index.html"), "utf8");
  assert.match(html, /clipPath/);
  assert.match(html, /scan-beam/);
});

// ============================================================================
// P4-B01: UI Motion verify dispatch, independent reference vs self-only, maskReveal=false
// ============================================================================

test("P4-B01: maskReveal=false emits beam-only (no clip-path/reveal) and verify dispatches ui-motion manifest cleanly", (t) => {
  assert.ok(PY, "OpenCV + numpy required");
  const root = mkdtempSync(join(tmpdir(), "reanimate p4-b01 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Build a beam-only scanner sweep (maskReveal=false: uniform dark background before & after beam)
  const beamVid = join(root, "beam_only.avi");
  const pyGen = `
import cv2, math, numpy as np
out = cv2.VideoWriter(r"${beamVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (200, 240))
for i in range(25):
    u = max(0.0, min(1.0, (i - 5) / 15.0))
    sy = int(round(20 + 200 * u))
    img = np.full((240, 200, 3), (30, 26, 36), dtype=np.uint8)
    cv2.rectangle(img, (0, max(0, sy - 4)), (200, min(239, sy + 4)), (255, 240, 120), -1)
    cv2.line(img, (0, sy), (200, sy), (255, 255, 255), 2)
    out.write(img)
out.release()
`;
  const gen = spawnSync(PY.cmd, [...PY.prefix, "-c", pyGen], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);

  const uiOut = join(root, "ui-beam");
  const r = runBun("analyze-ui-motion.ts", ["--in", beamVid, "--out", uiOut, "--kind", "scanner-sweep", "--axis", "y", "--no-detect-shots"]);
  assert.equal(r.status, 0, r.stderr);
  const um = JSON.parse(readFileSync(join(uiOut, "ui-motion.json"), "utf8"));
  assert.equal(um.maskReveal, false);
  assert.equal(um.hyperframesPrimitive, "beam-only");

  // Generate HyperFrames project and verify NO clipPath / #reveal-layer when maskReveal=false
  const projDir = join(root, "hf-beam");
  const g = runBun("hyperframes-export.ts", ["generate", "--out", projDir, "--ui-motion", join(uiOut, "ui-motion.json")]);
  assert.equal(g.status, 0, g.stderr);
  const html = readFileSync(join(projDir, "index.html"), "utf8");
  assert.match(html, /scan-beam/);
  assert.doesNotMatch(html, /reveal-layer/);
  assert.doesNotMatch(html, /clipPath|clip-path/);

  // Create a real local stub hyperframes CLI (.mjs) that passes check and writes beamVid to --output
  // so verify's schema dispatch, re-analysis, self-only guard, and independent-ref PASS run in CI without global HF
  const stubHf = join(root, "stub-hf.mjs");
  writeFileSync(
    stubHf,
    `import { copyFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.0.0-stub"); process.exit(0); }
if (args[0] === "check") { console.log(JSON.stringify({ ok: true })); process.exit(0); }
if (args[0] === "render") {
  const idx = args.indexOf("--output");
  copyFileSync(${JSON.stringify(beamVid)}, args[idx + 1]);
  process.exit(0);
}
process.exit(1);
`,
    "utf8"
  );

  // 1) Verify WITHOUT independent reference -> MUST be self-consistency-only (NEVER reference PASS!)
  const selfVerDir = join(root, "ver-self");
  const vSelf = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--out", selfVerDir, "--hyperframes", stubHf,
  ]);
  assert.equal(vSelf.status, 0, vSelf.stderr);
  const repSelf = JSON.parse(readFileSync(join(selfVerDir, "verification-report.json"), "utf8"));
  assert.equal(repSelf.manifestSchema, "reanimate.hyperframes.ui-motion.manifest.v1");
  assert.equal(repSelf.variants[0].uiMotionComparison.verificationMode, "self-consistency-only");
  assert.equal(repSelf.variants[0].uiMotionComparison.passReferenceMatch, null);
  assert.equal(repSelf.variants[0].uiMotionComparison.passUiMotion, null);
  const mdSelf = readFileSync(join(selfVerDir, "verification-report.md"), "utf8");
  assert.match(mdSelf, /SELF-ONLY/);
  assert.doesNotMatch(mdSelf, /\| PASS \|$/m);

  // 2) Verify WITH independent ground-truth reference -> MUST PASS with maskReveal=false verified
  const gtRefPath = join(root, "gt-beam.json");
  writeFileSync(
    gtRefPath,
    JSON.stringify({
      schema: "reanimate.ui-motion.reference.v1",
      source: "ground-truth-fixture",
      kind: "scanner-sweep",
      axis: "y",
      axisSizePx: 240,
      fps: 25,
      maskReveal: false,
      expectedTurnCount: 0,
      expectedSegments: [{ direction: "increasing", localStartMs: 200, localEndMs: 800, easingFamily: "linear" }],
      samples: Array.from({ length: 25 }, (_, i) => ({
        frame: i,
        localTimeMs: i * 40,
        frontPx: 20 + 200 * Math.max(0, Math.min(1, (i - 5) / 15)),
      })),
    }),
    "utf8"
  );
  const gtVerDir = join(root, "ver-gt");
  const vGt = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--out", gtVerDir, "--ref-ui-ground-truth", gtRefPath, "--hyperframes", stubHf,
  ]);
  assert.equal(vGt.status, 0, vGt.stderr);
  const repGt = JSON.parse(readFileSync(join(gtVerDir, "verification-report.json"), "utf8"));
  const uiCmp = repGt.variants[0].uiMotionComparison;
  assert.equal(uiCmp.verificationMode, "independent-reference-match");
  assert.equal(uiCmp.passReferenceMatch, true, JSON.stringify(uiCmp.failReasons));
  assert.equal(uiCmp.passUiMotion, true);
  assert.equal(uiCmp.segments.maskRevealRendered, false);
  assert.equal(uiCmp.segments.maskRevealMatch, true);
});

// ============================================================================
// P4-B02: Non-first-shot timebase (25fps, 75f, shot #50..#74 [2000ms], action #55..#70 [2200..2800ms])
// ============================================================================

test("P4-B02: non-first-shot progress-bar & scanner-sweep use 1000ms duration and local 200..800ms (600ms)", (t) => {
  assert.ok(PY, "OpenCV + numpy required for P4-B02");
  const root = mkdtempSync(join(tmpdir(), "reanimate p4-b02 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const barVid = join(root, "nonfirst_bar.avi");
  const scanVid = join(root, "nonfirst_scan.avi");
  const pyGen = `
import cv2, numpy as np

# 25fps, 75 frames (#0..#74):
# - Shot 0 (#0..#49, 0..1960ms): bright orange scene (distinct from Shot 1)
# - Shot 1 (#50..#74, 2000..2960ms, inclusive duration=1000ms):
#   Motion strictly on #55..#70 (2200..2800ms -> local 200..800ms, duration 600ms)

# 1) Progress bar (400x120)
w1 = cv2.VideoWriter(r"${barVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (400, 120))
for i in range(75):
    if i < 50:
        img = np.full((120, 400, 3), (40, 165, 245), dtype=np.uint8)
        cv2.circle(img, (80 + (i % 20) * 8, 60), 28, (255, 255, 255), -1)
    else:
        img = np.full((120, 400, 3), (36, 26, 20), dtype=np.uint8)
        cv2.rectangle(img, (40, 44), (360, 76), (55, 45, 40), -1)
        u = max(0.0, min(1.0, (i - 55) / 15.0))
        xf = int(round(40 + 320 * u))
        if xf > 40:
            cv2.rectangle(img, (40, 46), (xf, 74), (65, 195, 250), -1)
    w1.write(img)
w1.release()

# 2) Scanner sweep (200x240, beam-only)
w2 = cv2.VideoWriter(r"${scanVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (200, 240))
for i in range(75):
    if i < 50:
        img = np.full((240, 200, 3), (30, 180, 240), dtype=np.uint8)
        cv2.rectangle(img, (20, 20), (180, 220), (15, 110, 210), -1)
    else:
        img = np.full((240, 200, 3), (28, 24, 34), dtype=np.uint8)
        u = max(0.0, min(1.0, (i - 55) / 15.0))
        sy = int(round(20 + 200 * u))
        cv2.rectangle(img, (0, max(0, sy - 4)), (200, min(239, sy + 4)), (255, 240, 120), -1)
        cv2.line(img, (0, sy), (200, sy), (255, 255, 255), 2)
    w2.write(img)
w2.release()
`;
  const gen = spawnSync(PY.cmd, [...PY.prefix, "-c", pyGen], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);

  for (const [label, vid, extraArgs] of [
    ["bar", barVid, ["--kind", "progress-bar", "--roi", "36,42,328,36"]],
    ["scan", scanVid, ["--kind", "scanner-sweep", "--axis", "y"]],
  ]) {
    const anOut = join(root, `an-${label}`);
    const r = runBun("analyze-ui-motion.ts", ["--in", vid, "--out", anOut, "--init-frame", "52", ...extraArgs]);
    assert.equal(r.status, 0, `${label} analyze failed: ${r.stderr}`);
    const um = JSON.parse(readFileSync(join(anOut, "ui-motion.json"), "utf8"));

    assert.equal(um.activeShot.startFrame, 50, `${label} startFrame`);
    assert.equal(um.activeShot.endFrame, 74, `${label} endFrame`);
    assert.equal(um.activeShot.sourceStartMs, 2000, `${label} sourceStartMs`);
    assert.equal(um.activeShot.durationMs, 1000, `${label} inclusive shot durationMs (incl. 40ms last frame)`);
    assert.equal(um.segments.length, 1);

    const seg = um.segments[0];
    assert.ok(Math.abs(seg.sourceStartMs - 2200) <= 40, `${label} sourceStartMs=${seg.sourceStartMs}`);
    assert.ok(Math.abs(seg.sourceEndMs - 2800) <= 40, `${label} sourceEndMs=${seg.sourceEndMs}`);
    assert.ok(Math.abs(seg.localStartMs - 200) <= 40, `${label} localStartMs=${seg.localStartMs}`);
    assert.ok(Math.abs(seg.localEndMs - 800) <= 40, `${label} localEndMs=${seg.localEndMs}`);
    assert.ok(Math.abs(seg.durationMs - 600) <= 40, `${label} durationMs=${seg.durationMs}`);

    // Default shot-local HyperFrames project
    const hfLocal = join(root, `hf-local-${label}`);
    const gLoc = runBun("hyperframes-export.ts", ["generate", "--out", hfLocal, "--ui-motion", join(anOut, "ui-motion.json")]);
    assert.equal(gLoc.status, 0, gLoc.stderr);
    const manLoc = JSON.parse(readFileSync(join(hfLocal, "motion-manifest.json"), "utf8"));
    assert.equal(manLoc.timelineMode, "shot-local");
    assert.equal(manLoc.timebase.totalDurationMs, 1000);
    assert.ok(Math.abs(manLoc.segments[0].startMs - 200) <= 40);
    assert.ok(Math.abs(manLoc.segments[0].endMs - 800) <= 40);
    assert.ok(Math.abs(manLoc.segments[0].durationMs - 600) <= 40);
    assert.ok(Math.abs(manLoc.segments[0].sourceStartMs - 2200) <= 40);
    assert.ok(Math.abs(manLoc.segments[0].sourceEndMs - 2800) <= 40);

    // Explicit full-video mode keeps source timebase cleanly separated
    const hfFull = join(root, `hf-full-${label}`);
    const gFull = runBun("hyperframes-export.ts", [
      "generate", "--out", hfFull, "--ui-motion", join(anOut, "ui-motion.json"), "--timeline-mode", "full-video",
    ]);
    assert.equal(gFull.status, 0, gFull.stderr);
    const manFull = JSON.parse(readFileSync(join(hfFull, "motion-manifest.json"), "utf8"));
    assert.equal(manFull.timelineMode, "full-video");
    assert.equal(manFull.timebase.totalDurationMs, 3000);
    assert.ok(Math.abs(manFull.segments[0].startMs - 2200) <= 40);

    // Out-of-bounds broken timeline must throw, NEVER silently clip!
    const badFile = join(root, `bad-${label}.json`);
    const badUm = JSON.parse(JSON.stringify(um));
    badUm.segments[0].localStartMs = 2200;
    badUm.segments[0].localEndMs = 2800;
    writeFileSync(badFile, JSON.stringify(badUm), "utf8");
    const gBad = runBun("hyperframes-export.ts", ["generate", "--out", join(root, `hf-bad-${label}`), "--ui-motion", badFile]);
    assert.notEqual(gBad.status, 0, "broken timeline exceeding project duration must fail, never silently clip");
  }
});

// ============================================================================
// P4-B03: Honest UI coverage & negative fixtures (disappearance, black, static, glare, bar occlusion)
// ============================================================================

test("P4-B03: 5-frame scanner disappearance, brief predicted gap, all-black, static highlight, random glare, and bar occlusion", (t) => {
  assert.ok(PY, "OpenCV + numpy required for P4-B03");
  const root = mkdtempSync(join(tmpdir(), "reanimate p4-b03 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const gap5Vid = join(root, "scan_gap5.avi");
  const gap2Vid = join(root, "scan_gap2.avi");
  const blackVid = join(root, "all_black.avi");
  const staticVid = join(root, "static_highlight.avi");
  const glareVid = join(root, "random_glare.avi");
  const barOccVid = join(root, "bar_occluded.avi");

  const pyGen = `
import cv2, numpy as np
rng = np.random.default_rng(42)

# 1) 25-frame scanner with 5 middle frames (#10..#14) completely disappeared
w = cv2.VideoWriter(r"${gap5Vid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (200, 240))
for i in range(25):
    img = np.full((240, 200, 3), (30, 28, 36), dtype=np.uint8)
    if not (10 <= i <= 14):
        sy = int(round(20 + 200 * (i / 24.0)))
        cv2.rectangle(img, (0, max(0, sy - 4)), (200, min(239, sy + 4)), (255, 240, 120), -1)
        cv2.line(img, (0, sy), (200, sy), (255, 255, 255), 2)
    w.write(img)
w.release()

# 2) 25-frame scanner with brief 2-frame disappearance (#11..#12 -> predicted, NOT counted in observed coverage)
w = cv2.VideoWriter(r"${gap2Vid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (200, 240))
for i in range(25):
    img = np.full((240, 200, 3), (30, 28, 36), dtype=np.uint8)
    if i not in (11, 12):
        sy = int(round(20 + 200 * (i / 24.0)))
        cv2.rectangle(img, (0, max(0, sy - 4)), (200, min(239, sy + 4)), (255, 240, 120), -1)
        cv2.line(img, (0, sy), (200, sy), (255, 255, 255), 2)
    w.write(img)
w.release()

# 3) All-black 20 frames
w = cv2.VideoWriter(r"${blackVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (200, 240))
for _ in range(20):
    w.write(np.zeros((240, 200, 3), dtype=np.uint8))
w.release()

# 4) Static bright highlight bar that never moves
w = cv2.VideoWriter(r"${staticVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (200, 240))
for _ in range(20):
    img = np.full((240, 200, 3), (30, 28, 36), dtype=np.uint8)
    cv2.rectangle(img, (0, 116), (200, 124), (255, 255, 255), -1)
    w.write(img)
w.release()

# 5) Random localized reflections / erratic glare flashes
w = cv2.VideoWriter(r"${glareVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (200, 240))
for i in range(24):
    img = np.full((240, 200, 3), (26, 26, 32), dtype=np.uint8)
    if i % 2 == 0:
        cx = int(rng.integers(20, 180))
        cy = int(rng.integers(20, 220))
        cv2.circle(img, (cx, cy), 14, (255, 255, 255), -1)
    w.write(img)
w.release()

# 6) Progress bar with local occlusion (bright magenta badge covering bar on 6 frames #14..#19)
w = cv2.VideoWriter(r"${barOccVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (400, 120))
for i in range(30):
    img = np.full((120, 400, 3), (36, 26, 20), dtype=np.uint8)
    cv2.rectangle(img, (40, 44), (360, 76), (55, 45, 40), -1)
    u = max(0.0, min(1.0, (i - 3) / 22.0))
    xf = int(round(40 + 320 * u))
    if xf > 40:
        cv2.rectangle(img, (40, 46), (xf, 74), (65, 195, 250), -1)
    if 14 <= i <= 19:
        cv2.rectangle(img, (130, 30), (270, 90), (240, 20, 230), -1)
    w.write(img)
w.release()
`;
  const gen = spawnSync(PY.cmd, [...PY.prefix, "-c", pyGen], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);

  // 1) 5-frame scanner disappearance -> coverage <= 0.80, disappeared frames NOT tracked, MUST FAIL 95% gate
  const outGap5 = join(root, "out-gap5");
  const r1 = runBun("analyze-ui-motion.ts", ["--in", gap5Vid, "--out", outGap5, "--kind", "scanner-sweep", "--axis", "y", "--no-detect-shots"]);
  assert.equal(r1.status, 0, r1.stderr);
  const umGap5 = JSON.parse(readFileSync(join(outGap5, "ui-motion.json"), "utf8"));
  assert.ok(umGap5.summary.activeShotCoverage <= 0.8, `expected coverage <= 0.80, got ${umGap5.summary.activeShotCoverage}`);
  for (let f = 10; f <= 14; f++) {
    assert.notEqual(umGap5.observations[f].status, "tracked", `disappeared frame #${f} must NEVER be tracked`);
    assert.equal(umGap5.observations[f].frontPx, null);
  }
  const evalGap5 = evaluateUiMotionAgainstReference({
    renderedAnalysis: umGap5,
    manifest: { kind: "scanner-sweep", axis: "y", maskReveal: false, inputResolution: { width: 200, height: 240 }, timebase: { fps: 25 }, segments: umGap5.segments },
    independentReference: {
      schema: "reanimate.ui-motion.reference.v1",
      source: "ground-truth-fixture",
      kind: "scanner-sweep",
      axis: "y",
      axisSizePx: 240,
      fps: 25,
      maskReveal: false,
      expectedTurnCount: 0,
      expectedSegments: [{ direction: "increasing", localStartMs: 0, localEndMs: 960, easingFamily: "linear" }],
      samples: Array.from({ length: 25 }, (_, i) => ({ frame: i, localTimeMs: i * 40, frontPx: 20 + 200 * (i / 24) })),
    },
  });
  assert.equal(evalGap5.coverage.passCoverage, false, "5-frame disappearance MUST FAIL 95% coverage threshold");
  assert.equal(evalGap5.passUiMotion, false);

  // 2) Brief 2-frame disappearance -> predicted status, excluded from observed coverage (23/25 = 0.92 < 0.95)
  const outGap2 = join(root, "out-gap2");
  const r2 = runBun("analyze-ui-motion.ts", ["--in", gap2Vid, "--out", outGap2, "--kind", "scanner-sweep", "--axis", "y", "--no-detect-shots"]);
  assert.equal(r2.status, 0, r2.stderr);
  const umGap2 = JSON.parse(readFileSync(join(outGap2, "ui-motion.json"), "utf8"));
  assert.equal(umGap2.observations[11].status, "predicted");
  assert.equal(umGap2.observations[12].status, "predicted");
  assert.equal(umGap2.observations[11].frontPx, null, "predicted frame must keep observed frontPx null");
  assert.ok(typeof umGap2.observations[11].predictedFrontPx === "number");
  assert.ok(umGap2.summary.activeShotCoverage <= 23 / 25 + 1e-4, `predicted frames must NOT inflate observed coverage (${umGap2.summary.activeShotCoverage})`);

  // 3) All-black -> 0% coverage
  const outBlack = join(root, "out-black");
  const r3 = runBun("analyze-ui-motion.ts", ["--in", blackVid, "--out", outBlack, "--kind", "scanner-sweep", "--axis", "y", "--no-detect-shots"]);
  assert.equal(r3.status, 0, r3.stderr);
  const umBlack = JSON.parse(readFileSync(join(outBlack, "ui-motion.json"), "utf8"));
  assert.equal(umBlack.summary.activeShotCoverage, 0);
  assert.equal(umBlack.summary.observedFrames, 0);

  // 4) Static highlight -> 0% coverage
  const outStatic = join(root, "out-static");
  const r4 = runBun("analyze-ui-motion.ts", ["--in", staticVid, "--out", outStatic, "--kind", "scanner-sweep", "--axis", "y", "--no-detect-shots"]);
  assert.equal(r4.status, 0, r4.stderr);
  const umStatic = JSON.parse(readFileSync(join(outStatic, "ui-motion.json"), "utf8"));
  assert.equal(umStatic.summary.activeShotCoverage, 0);
  assert.equal(umStatic.summary.observedFrames, 0);
  assert.equal(umStatic.summary.signalFailureReason, "static_highlight_no_motion");

  // 5) Random glare -> 0% coverage (must NOT fake tracked scanner)
  const outGlare = join(root, "out-glare");
  const r5 = runBun("analyze-ui-motion.ts", ["--in", glareVid, "--out", outGlare, "--kind", "scanner-sweep", "--axis", "y", "--no-detect-shots"]);
  assert.equal(r5.status, 0, r5.stderr);
  const umGlare = JSON.parse(readFileSync(join(outGlare, "ui-motion.json"), "utf8"));
  assert.ok(umGlare.summary.activeShotCoverage < 0.25, `random glare should not produce high coverage, got ${umGlare.summary.activeShotCoverage}`);

  // 6) Progress bar with 6 locally occluded frames (#14..#19) -> occluded frames NOT tracked, coverage <= 24/30 = 0.80
  const outBarOcc = join(root, "out-bar-occ");
  const r6 = runBun("analyze-ui-motion.ts", ["--in", barOccVid, "--out", outBarOcc, "--kind", "progress-bar", "--roi", "36,42,328,36", "--no-detect-shots"]);
  assert.equal(r6.status, 0, r6.stderr);
  const umBarOcc = JSON.parse(readFileSync(join(outBarOcc, "ui-motion.json"), "utf8"));
  assert.ok(umBarOcc.summary.activeShotCoverage <= 24 / 30 + 1e-4, `occluded bar coverage must be <= 0.80, got ${umBarOcc.summary.activeShotCoverage}`);
  for (let f = 14; f <= 19; f++) {
    assert.notEqual(umBarOcc.observations[f].status, "tracked", `occluded bar frame #${f} must NOT be tracked`);
  }
});

// ============================================================================
// P4-B04: Real subprocess timeout injection, preview mode flag, stale artifact isolation
// ============================================================================

test("P4-B04: real subprocess timeouts (check/render/compare/easing), preview badge, and stale artifact cleanup", (t) => {
  assert.ok(PY, "OpenCV + numpy required for P4-B04 subprocess test");
  const root = mkdtempSync(join(tmpdir(), "reanimate p4-b04 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Build a real 30-frame 320x180 dot motion video + ref frames + ref track
  const refVid = join(root, "dot.avi");
  const refFrames = join(root, "ref-frames");
  mkdirSync(refFrames);
  const pyGen = `
import cv2, os, numpy as np
out = cv2.VideoWriter(r"${refVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (320, 180))
for i in range(30):
    img = np.full((180, 320, 3), (54, 37, 24), dtype=np.uint8)
    u = max(0.0, min(1.0, (i - 5) / 15.0))
    cx = int(round(40 + 200 * u))
    cv2.circle(img, (cx, 90), 20, (89, 186, 255), -1)
    out.write(img)
    cv2.imwrite(os.path.join(r"${refFrames}", f"{i:04d}.png"), img)
out.release()
`;
  const gen = spawnSync(PY.cmd, [...PY.prefix, "-c", pyGen], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);

  const trkRef = join(root, "ref-trk");
  const tr = runBun("track-video.ts", ["--in", refVid, "--roi", "20,70,40,40", "--out", trkRef, "--selector", "#dot", "--prop", "x"]);
  assert.equal(tr.status, 0, tr.stderr);

  const projDir = join(root, "proj");
  const gp = runBun("hyperframes-export.ts", [
    "generate", "--out", projDir, "--video-track", join(trkRef, "video-track.json"),
    "--start-ms", "200", "--motion-duration-ms", "600", "--dx", "200", "--dy", "0", "--ease", "linear",
  ]);
  assert.equal(gp.status, 0, gp.stderr);

  // Stub hyperframes CLI controlled by env/filename behavior (real OS child process!)
  const makeStub = (name, mode) => {
    const p = join(root, `${name}.mjs`);
    writeFileSync(
      p,
      `import { copyFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.0.0-stub"); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (args[0] === "check") {
  if (${JSON.stringify(mode)} === "sleep-check") await sleep(2000);
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
if (args[0] === "render") {
  if (${JSON.stringify(mode)} === "sleep-render") await sleep(2000);
  const idx = args.indexOf("--output");
  copyFileSync(${JSON.stringify(refVid)}, args[idx + 1]);
  process.exit(0);
}
process.exit(1);
`,
      "utf8"
    );
    return p;
  };

  const stubSleepCheck = makeStub("stub-sleep-check", "sleep-check");
  const stubSleepRender = makeStub("stub-sleep-render", "sleep-render");
  const stubFast = makeStub("stub-fast", "fast");

  // 1) Real check subprocess timeout -> check=timeout, render=not_run (NOT render timeout!), overall=timeout_preflight (NOT failed_preflight!)
  // Run a genuine PASS first (which creates Reanimate-owned render.mp4 + .reanimate-artifacts.json), plus place an unrelated user file,
  // then run check timeout into the same dir to verify owned stale render.mp4 is cleaned while user-keep.txt is preserved!
  const outDirReuse = join(root, "ver-reuse");
  const rSeedPass = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", refFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outDirReuse, "--hyperframes", stubFast,
  ]);
  assert.equal(rSeedPass.status, 0, rSeedPass.stderr);
  assert.equal(existsSync(join(outDirReuse, "original", "render.mp4")), true);
  writeFileSync(join(outDirReuse, "user-keep.txt"), "keep-me", "utf8");

  const rCheckTo = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", refFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outDirReuse, "--hyperframes", stubSleepCheck, "--check-timeout-ms", "200",
  ]);
  assert.equal(rCheckTo.status, 0, rCheckTo.stderr);
  const repCheckTo = JSON.parse(readFileSync(join(outDirReuse, "verification-report.json"), "utf8"));
  assert.equal(repCheckTo.overallStatus, "timeout_preflight");
  assert.equal(repCheckTo.variants[0].checkStatus, "timeout");
  assert.equal(repCheckTo.variants[0].stages.check.status, "timeout");
  assert.equal(repCheckTo.variants[0].stages.render.status, "not_run");
  assert.equal(repCheckTo.variants[0].renderStatus, "not_run");
  assert.equal(existsSync(join(outDirReuse, "original", "render.mp4")), false, "Reanimate-owned stale render.mp4 must be cleaned");
  assert.equal(repCheckTo.variants[0].artifacts.renderVideo, null);
  assert.equal(readFileSync(join(outDirReuse, "user-keep.txt"), "utf8"), "keep-me", "unrelated user file must remain intact");
  const mdCheckTo = readFileSync(join(outDirReuse, "verification-report.md"), "utf8");
  assert.match(mdCheckTo, /Overall Status: `timeout_preflight`/);
  assert.match(mdCheckTo, /\| original \| `timeout` \| `not_run` \| `not_run` \| `not_run` \| `not_run` \| `not_run` \|/);

  // 2) Real render subprocess timeout -> check=passed, render=timeout, downstream=not_run
  const outRenderTo = join(root, "ver-render-to");
  const rRenderTo = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", refFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outRenderTo, "--hyperframes", stubSleepRender, "--render-timeout-ms", "200",
  ]);
  assert.equal(rRenderTo.status, 0, rRenderTo.stderr);
  const repRenderTo = JSON.parse(readFileSync(join(outRenderTo, "verification-report.json"), "utf8"));
  assert.equal(repRenderTo.overallStatus, "completed_with_timeout");
  assert.equal(repRenderTo.variants[0].stages.check.status, "passed");
  assert.equal(repRenderTo.variants[0].stages.render.status, "timeout");
  assert.equal(repRenderTo.variants[0].stages.frames.status, "not_run");
  assert.equal(repRenderTo.variants[0].stages.compare.status, "not_run");
  assert.equal(repRenderTo.variants[0].stages.track.status, "not_run");
  assert.equal(repRenderTo.variants[0].stages.easing.status, "not_run");

  // 3) Real compare subprocess timeout (5ms) -> compare=timeout, UNVERIFIED_TIMEOUT, BUT track & easing STILL PASS!
  const outCmpTo = join(root, "ver-cmp-to");
  const rCmpTo = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", refFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outCmpTo, "--hyperframes", stubFast, "--compare-timeout-ms", "5",
  ]);
  assert.equal(rCmpTo.status, 0, rCmpTo.stderr);
  const repCmpTo = JSON.parse(readFileSync(join(outCmpTo, "verification-report.json"), "utf8"));
  assert.equal(repCmpTo.overallStatus, "completed_with_timeout");
  assert.equal(repCmpTo.variants[0].stages.compare.status, "timeout");
  assert.equal(repCmpTo.variants[0].pixelComparison.status, "UNVERIFIED_TIMEOUT");
  assert.equal(repCmpTo.variants[0].stages.track.status, "passed");
  assert.equal(repCmpTo.variants[0].stages.easing.status, "passed");
  assert.equal(repCmpTo.variants[0].trajectoryComparison.passTrajectory, true);

  // 4) Real easing subprocess timeout (1ms) -> writes complete structured JSON & MD without crashing!
  const outEaseTo = join(root, "ver-ease-to");
  const rEaseTo = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", refFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outEaseTo, "--hyperframes", stubFast, "--easing-timeout-ms", "1", "--compare-mode", "preview",
  ]);
  assert.equal(rEaseTo.status, 0, rEaseTo.stderr);
  assert.ok(existsSync(join(outEaseTo, "verification-report.json")));
  assert.ok(existsSync(join(outEaseTo, "verification-report.md")));
  const repEaseTo = JSON.parse(readFileSync(join(outEaseTo, "verification-report.json"), "utf8"));
  assert.equal(repEaseTo.isPreviewCompare, true);
  assert.equal(repEaseTo.formalPixelAcceptanceEligible, false);
  assert.equal(repEaseTo.variants[0].pixelComparison.isPreview, true);
  assert.equal(repEaseTo.variants[0].pixelComparison.formalAcceptanceEligible, false);
  assert.equal(repEaseTo.variants[0].stages.easing.status, "timeout");
  assert.equal(repEaseTo.variants[0].trajectoryComparison.referenceMatchStatus, "UNVERIFIED_TIMEOUT");
  const mdEaseTo = readFileSync(join(outEaseTo, "verification-report.md"), "utf8");
  assert.match(mdEaseTo, /PREVIEW ONLY/);
  assert.match(mdEaseTo, /`timeout`/);
});

// ============================================================================
// P4-B05: Strict UI independent reference time-grid & schema validation (11 cases)
// ============================================================================

test("P4-B05: UI independent reference enforces full expected time grid, rejects deleted/null/single/dup/truncated/wrong-axis/wrong-kind/shifted, allows cross-fps & VFR", () => {
  // Baseline: 25fps, 1000ms, 25-frame vertical scanner sweep (y = 20 -> 220px linearly from 200ms to 800ms)
  const frontAt = (tMs) => +(20 + 200 * Math.max(0, Math.min(1, (tMs - 200) / 600))).toFixed(2);
  const manifest = {
    schema: "reanimate.hyperframes.ui-motion.manifest.v1",
    kind: "scanner-sweep",
    axis: "y",
    maskReveal: false,
    inputResolution: { width: 200, height: 240 },
    timebase: { fps: 25, totalDurationMs: 1000, expectedFrames: 25 },
    segments: [
      { index: 0, direction: "increasing", startMs: 200, endMs: 800, localStartMs: 200, localEndMs: 800, durationMs: 600, easingName: "linear", gsapEase: "none" },
    ],
  };
  const renderedAnalysis = {
    schema: "reanimate.ui-motion.v2",
    kind: "scanner-sweep",
    axis: "y",
    maskReveal: false,
    video: { width: 200, height: 240, nominalFps: 25, frameCount: 25, totalDurationMs: 1000 },
    activeShot: { startFrame: 0, endFrame: 24, durationMs: 1000, lastFrameDurationMs: 40, frameCount: 25 },
    segments: [
      { index: 0, direction: "increasing", localStartMs: 200, localEndMs: 800, durationMs: 600, easingName: "linear", family: "linear", rmse: 0.002 },
    ],
    observations: Array.from({ length: 25 }, (_, i) => ({
      frame: i,
      tMs: i * 40,
      sourceTimeMs: i * 40,
      localTimeMs: i * 40,
      frontPx: frontAt(i * 40),
      status: "tracked",
      confidence: 0.99,
    })),
  };
  const makeRef = (overrides = {}) => ({
    schema: "reanimate.ui-motion.reference.v1",
    source: "ground-truth-fixture-25fps-1000ms",
    kind: "scanner-sweep",
    axis: "y",
    axisSizePx: 240,
    fps: 25,
    durationMs: 1000,
    expectedFrameCount: 25,
    maskReveal: false,
    expectedTurnCount: 0,
    expectedSegments: [{ direction: "increasing", localStartMs: 200, localEndMs: 800, easingFamily: "linear" }],
    samples: Array.from({ length: 25 }, (_, i) => ({ frame: i, localTimeMs: i * 40, frontPx: frontAt(i * 40) })),
    ...overrides,
  });

  // 1) Complete 25 frames -> PASS
  const c1 = evaluateUiMotionAgainstReference({ renderedAnalysis, manifest, independentReference: makeRef() });
  assert.equal(c1.verificationStatus, "verified_pass");
  assert.equal(c1.passReferenceMatch, true);
  assert.equal(c1.passUiMotion, true);
  assert.equal(c1.coverage.reference.expectedFrames, 25);
  assert.equal(c1.coverage.reference.coverage, 1);
  assert.equal(c1.coverage.overlapCoverage, 1);

  // 2) Delete frames #10..#14 (only 20 samples remain) -> FAIL, real reference coverage = 80%, missingGapFrames = 5
  const c2 = evaluateUiMotionAgainstReference({
    renderedAnalysis,
    manifest,
    independentReference: makeRef({
      samples: Array.from({ length: 25 }, (_, i) => ({ frame: i, localTimeMs: i * 40, frontPx: frontAt(i * 40) }))
        .filter((s) => s.frame < 10 || s.frame > 14),
    }),
  });
  assert.equal(c2.verificationStatus, "verified_fail");
  assert.equal(c2.passReferenceMatch, false);
  assert.equal(c2.passUiMotion, false);
  assert.equal(c2.coverage.reference.expectedFrames, 25);
  assert.equal(c2.coverage.reference.missingGapFrames, 5);
  assert.equal(c2.coverage.reference.coverage, 0.8);
  assert.equal(c2.coverage.overlapCoverage, 0.8);

  // 3) Frames #10..#14 set to null -> FAIL, real reference coverage = 80%, explicitNullFrames = 5
  const c3 = evaluateUiMotionAgainstReference({
    renderedAnalysis,
    manifest,
    independentReference: makeRef({
      samples: Array.from({ length: 25 }, (_, i) => ({
        frame: i,
        localTimeMs: i * 40,
        frontPx: i >= 10 && i <= 14 ? null : frontAt(i * 40),
      })),
    }),
  });
  assert.equal(c3.verificationStatus, "verified_fail");
  assert.equal(c3.passReferenceMatch, false);
  assert.equal(c3.coverage.reference.explicitNullFrames, 5);
  assert.equal(c3.coverage.reference.coverage, 0.8);

  // 4) Keep ONLY frame 0 (single sample) -> UNVERIFIED (NEVER passReferenceMatch=true!)
  const c4 = evaluateUiMotionAgainstReference({
    renderedAnalysis,
    manifest,
    independentReference: makeRef({
      durationMs: undefined,
      expectedFrameCount: undefined,
      samples: [{ frame: 0, localTimeMs: 0, frontPx: frontAt(0) }],
    }),
  });
  assert.equal(c4.verificationStatus, "unverified");
  assert.equal(c4.referenceMatchStatus, "unverified_insufficient_data");
  assert.equal(c4.passReferenceMatch, false);
  assert.equal(c4.passUiMotion, false);

  // 5) Repeat frame 0 25 times -> INVALID / UNVERIFIED (duplicate timestamps rejected!)
  const c5 = evaluateUiMotionAgainstReference({
    renderedAnalysis,
    manifest,
    independentReference: makeRef({
      samples: Array.from({ length: 25 }, () => ({ frame: 0, localTimeMs: 0, frontPx: frontAt(0) })),
    }),
  });
  assert.equal(c5.verificationStatus, "invalid");
  assert.equal(c5.referenceMatchStatus, "invalid_reference");
  assert.equal(c5.coverage.reference.duplicateTimestampCount, 24);
  assert.equal(c5.passReferenceMatch, false);
  assert.equal(c5.passUiMotion, false);

  // 6) Keep ONLY first 15 frames (#0..#14, 0..560ms) -> FAIL (truncatedTailFrames=10, coverage=60%)
  const c6 = evaluateUiMotionAgainstReference({
    renderedAnalysis,
    manifest,
    independentReference: makeRef({
      durationMs: undefined,
      expectedFrameCount: undefined,
      samples: Array.from({ length: 15 }, (_, i) => ({ frame: i, localTimeMs: i * 40, frontPx: frontAt(i * 40) })),
    }),
  });
  assert.equal(c6.verificationStatus, "verified_fail");
  assert.equal(c6.passReferenceMatch, false);
  assert.equal(c6.coverage.reference.truncatedTailFrames, 10);
  assert.equal(c6.coverage.reference.coverage, 0.6);

  // 7) Wrong reference axis ("x" vs manifest "y") -> INVALID
  const c7 = evaluateUiMotionAgainstReference({
    renderedAnalysis,
    manifest,
    independentReference: makeRef({ axis: "x" }),
  });
  assert.equal(c7.verificationStatus, "invalid");
  assert.equal(c7.referenceMatchStatus, "invalid_reference");
  assert.equal(c7.passReferenceMatch, false);
  assert.ok(c7.failReasons.some((r) => /axis mismatch/i.test(r)));

  // 8) Wrong reference kind ("progress-bar" vs manifest "scanner-sweep") -> INVALID
  const c8 = evaluateUiMotionAgainstReference({
    renderedAnalysis,
    manifest,
    independentReference: makeRef({ kind: "progress-bar" }),
  });
  assert.equal(c8.verificationStatus, "invalid");
  assert.equal(c8.referenceMatchStatus, "invalid_reference");
  assert.equal(c8.passReferenceMatch, false);
  assert.ok(c8.failReasons.some((r) => /kind mismatch/i.test(r)));

  // 9) Complete 25 frames with obvious positional offset (+20px > 2% of 240px = 4.8px) -> FAIL
  const c9 = evaluateUiMotionAgainstReference({
    renderedAnalysis,
    manifest,
    independentReference: makeRef({
      samples: Array.from({ length: 25 }, (_, i) => ({ frame: i, localTimeMs: i * 40, frontPx: +(frontAt(i * 40) + 20).toFixed(2) })),
    }),
  });
  assert.equal(c9.verificationStatus, "verified_fail");
  assert.equal(c9.passReferenceMatch, false);
  assert.equal(c9.frontError.passFront, false);
  assert.ok(c9.frontError.meanAbsErrorPx >= 19.5);

  // 10) Legitimate cross-framerate (reference at 30fps, 30 samples covering 0..966.67ms vs rendered 25fps 0..960ms) -> PASS
  const c10 = evaluateUiMotionAgainstReference({
    renderedAnalysis,
    manifest,
    independentReference: makeRef({
      fps: 30,
      durationMs: 1000,
      expectedFrameCount: 30,
      samples: Array.from({ length: 30 }, (_, i) => {
        const t = +(i * (1000 / 30)).toFixed(3);
        return { frame: i, localTimeMs: t, frontPx: frontAt(t) };
      }),
    }),
  });
  assert.equal(c10.verificationStatus, "verified_pass", JSON.stringify(c10.failReasons));
  assert.equal(c10.passReferenceMatch, true);
  assert.equal(c10.timebase.crossFramerate, true);
  assert.equal(c10.coverage.overlapCoverage, 1);

  // 11) Legitimate VFR (smoothly varying intervals 30..52ms covering 0..960ms) -> PASS
  const vfrSteps = [30, 50, 34, 48, 36, 46, 32, 52, 38, 44, 30, 50, 36, 48, 34, 50, 32, 48, 36, 46, 34, 48, 36, 22];
  const vfrSamples = [];
  let vtMs = 0;
  for (let i = 0; i <= vfrSteps.length; i++) {
    vfrSamples.push({ frame: i, localTimeMs: vtMs, frontPx: frontAt(vtMs) });
    if (i < vfrSteps.length) vtMs = Math.min(960, vtMs + vfrSteps[i]);
  }
  const c11 = evaluateUiMotionAgainstReference({
    renderedAnalysis,
    manifest,
    independentReference: makeRef({
      variableFrameRate: true,
      durationMs: 1000,
      expectedFrameCount: undefined,
      windowEndMs: 960,
      samples: vfrSamples,
    }),
  });
  assert.equal(c11.verificationStatus, "verified_pass", JSON.stringify(c11.failReasons));
  assert.equal(c11.passReferenceMatch, true);
  assert.equal(c11.coverage.reference.missingGapFrames, 0);
  assert.equal(c11.coverage.overlapCoverage, 1);

  // Extra guard: predicted frames on rendered side MUST NOT inflate observed coverage
  const renderedWithPredicted = JSON.parse(JSON.stringify(renderedAnalysis));
  renderedWithPredicted.observations[11].status = "predicted";
  renderedWithPredicted.observations[12].status = "predicted";
  const cPred = evaluateUiMotionAgainstReference({
    renderedAnalysis: renderedWithPredicted,
    manifest,
    independentReference: makeRef(),
  });
  assert.equal(cPred.passReferenceMatch, false);
  assert.ok(cPred.coverage.renderedObservedCoverage <= 23 / 25 + 1e-4);
  assert.equal(cPred.coverage.rendered.explicitNullFrames, 2);
});

// ============================================================================
// P4-B06: Preflight path-overlap guard, manifest-scoped cleanup, user-file & symlink preservation
// ============================================================================

test("P4-B06: prevents deleting input/user files on path overlap, symlinks, pre-existing frames user files, and normal/fail/timeout reuse", (t) => {
  assert.ok(PY, "OpenCV + numpy required for P4-B06");
  const root = mkdtempSync(join(tmpdir(), "reanimate p4-b06 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
  const snapshotDirHashes = (dir) => {
    const entries = readdirSync(dir).sort();
    return entries.map((name) => ({ name, sha256: sha256File(join(dir, name)) }));
  };

  // Build real 25-frame dot motion video + ref track + project
  const refVid = join(root, "dot25.avi");
  const cleanRefFrames = join(root, "clean-ref-frames");
  mkdirSync(cleanRefFrames);
  const pyGen = `
import cv2, os, numpy as np
out = cv2.VideoWriter(r"${refVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (320, 180))
for i in range(25):
    img = np.full((180, 320, 3), (54, 37, 24), dtype=np.uint8)
    u = max(0.0, min(1.0, (i - 5) / 15.0))
    cx = int(round(40 + 200 * u))
    cv2.circle(img, (cx, 90), 20, (89, 186, 255), -1)
    out.write(img)
    cv2.imwrite(os.path.join(r"${cleanRefFrames}", f"{i:04d}.png"), img)
out.release()
`;
  const gen = spawnSync(PY.cmd, [...PY.prefix, "-c", pyGen], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);

  const trkRef = join(root, "clean-ref-trk");
  const tr = runBun("track-video.ts", ["--in", refVid, "--roi", "20,70,40,40", "--out", trkRef, "--selector", "#dot", "--prop", "x"]);
  assert.equal(tr.status, 0, tr.stderr);

  const projDir = join(root, "proj");
  const gp = runBun("hyperframes-export.ts", [
    "generate", "--out", projDir, "--video-track", join(trkRef, "video-track.json"),
    "--start-ms", "200", "--motion-duration-ms", "600", "--dx", "200", "--dy", "0", "--ease", "linear",
  ]);
  assert.equal(gp.status, 0, gp.stderr);

  const makeStub = (name, mode) => {
    const p = join(root, `${name}.mjs`);
    writeFileSync(
      p,
      `import { copyFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.0.0-stub"); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (args[0] === "check") {
  if (${JSON.stringify(mode)} === "fail-check") { console.error("simulated_preflight_error"); process.exit(1); }
  if (${JSON.stringify(mode)} === "sleep-check") await sleep(2000);
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
if (args[0] === "render") {
  const idx = args.indexOf("--output");
  copyFileSync(${JSON.stringify(refVid)}, args[idx + 1]);
  process.exit(0);
}
process.exit(1);
`,
      "utf8"
    );
    return p;
  };
  const stubPass = makeStub("stub-pass", "pass");
  const stubFailCheck = makeStub("stub-fail", "fail-check");
  const stubSleepCheck = makeStub("stub-sleep", "sleep-check");

  // Case 1: --ref-frames overlaps <out>/original/frames (25 PNGs, even with check timeout!) -> MUST abort & preserve all 25 PNGs + SHA256!
  const outOverlapFrames = join(root, "out-overlap-frames");
  const overlappingFramesDir = join(outOverlapFrames, "original", "frames");
  mkdirSync(overlappingFramesDir, { recursive: true });
  for (const f of readdirSync(cleanRefFrames)) {
    writeFileSync(join(overlappingFramesDir, f), readFileSync(join(cleanRefFrames, f)));
  }
  const beforeFramesSnap = snapshotDirHashes(overlappingFramesDir);
  assert.equal(beforeFramesSnap.length, 25);

  const rOverlap1 = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", overlappingFramesDir, "--ref-track", join(trkRef, "track.json"),
    "--out", outOverlapFrames, "--hyperframes", stubSleepCheck, "--check-timeout-ms", "200",
  ]);
  assert.notEqual(rOverlap1.status, 0, "overlapping --ref-frames must abort with non-zero exit");
  assert.match(rOverlap1.stderr, /Path conflict \(P4-B06\)/);
  assert.deepEqual(snapshotDirHashes(overlappingFramesDir), beforeFramesSnap, "all 25 PNGs & SHA256 must remain completely untouched");

  // Case 2: --ref-track resides inside <out>/original/tracked/ -> MUST abort & preserve track.json SHA256!
  const outOverlapTrack = join(root, "out-overlap-track");
  const overlapTrackPath = join(outOverlapTrack, "original", "tracked", "track.json");
  mkdirSync(join(outOverlapTrack, "original", "tracked"), { recursive: true });
  writeFileSync(overlapTrackPath, readFileSync(join(trkRef, "track.json")));
  const beforeTrackHash = sha256File(overlapTrackPath);

  const rOverlap2 = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", cleanRefFrames, "--ref-track", overlapTrackPath,
    "--out", outOverlapTrack, "--hyperframes", stubPass,
  ]);
  assert.notEqual(rOverlap2.status, 0, "overlapping --ref-track must abort");
  assert.match(rOverlap2.stderr, /Path conflict \(P4-B06\)/);
  assert.equal(sha256File(overlapTrackPath), beforeTrackHash, "track.json SHA256 must remain untouched");

  // Case 3: Symlink / directory junction alias pointing to <out>/original/frames -> MUST detect realpath conflict & preserve all 25 PNGs + SHA256!
  const aliasPath = join(root, "frames-symlink-alias");
  let symlinkCreated = false;
  try {
    symlinkSync(overlappingFramesDir, aliasPath, process.platform === "win32" ? "junction" : "dir");
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    assert.equal(pathsOverlap(aliasPath, overlappingFramesDir), true);
    assert.equal(canonicalizePathForCompare(aliasPath), canonicalizePathForCompare(overlappingFramesDir));
    const rSym = runBun("hyperframes-export.ts", [
      "verify", "--project", projDir, "--ref-frames", aliasPath, "--ref-track", join(trkRef, "track.json"),
      "--out", outOverlapFrames, "--hyperframes", stubPass,
    ]);
    assert.notEqual(rSym.status, 0, "symlink/junction alias conflict must abort");
    assert.match(rSym.stderr, /Path conflict \(P4-B06\)/);
    assert.deepEqual(snapshotDirHashes(overlappingFramesDir), beforeFramesSnap, "symlink target PNGs & SHA256 must remain untouched");
  }

  // Case 4: User files manually placed inside pre-existing <out>/original/frames -> MUST NOT be deleted; run isolates cleanly!
  const outUserInFrames = join(root, "out-user-in-frames");
  const userFramesDir = join(outUserInFrames, "original", "frames");
  mkdirSync(userFramesDir, { recursive: true });
  const userPngPath = join(userFramesDir, "user-keep-photo.png");
  const userTxtPath = join(userFramesDir, "user-keep-note.txt");
  writeFileSync(userPngPath, readFileSync(join(cleanRefFrames, "0000.png")));
  writeFileSync(userTxtPath, "precious user file inside frames dir\n", "utf8");
  const beforeUserSnap = snapshotDirHashes(userFramesDir);

  const rUserFrames = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", cleanRefFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outUserInFrames, "--hyperframes", stubPass,
  ]);
  assert.equal(rUserFrames.status, 0, rUserFrames.stderr);
  const repUserFrames = JSON.parse(readFileSync(join(outUserInFrames, "verification-report.json"), "utf8"));
  assert.equal(repUserFrames.overallStatus, "completed");
  assert.equal(repUserFrames.variants[0].artifacts.isolatedRun, true, "must isolate run when unowned user files occupy frames/");
  assert.equal(repUserFrames.variants[0].trajectoryComparison.passTrajectory, true);
  assert.deepEqual(snapshotDirHashes(userFramesDir), beforeUserSnap, "pre-existing user files inside frames/ must remain 100% untouched (count + SHA256)");

  // Cases 5, 6, 7: Normal reuse (PASS -> PASS), Previous PASS -> Preflight FAIL, Previous PASS -> Timeout
  const outReuse = join(root, "out-lifecycle");
  const rRun1 = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", cleanRefFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outReuse, "--hyperframes", stubPass,
  ]);
  assert.equal(rRun1.status, 0, rRun1.stderr);
  const topUserFile = join(outReuse, "user-manual-notes.txt");
  writeFileSync(topUserFile, "user top-level notes\n", "utf8");
  const topUserHash = sha256File(topUserFile);

  // Case 5: Normal reuse (PASS -> PASS)
  const rRun2 = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", cleanRefFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outReuse, "--hyperframes", stubPass,
  ]);
  assert.equal(rRun2.status, 0, rRun2.stderr);
  const rep2 = JSON.parse(readFileSync(join(outReuse, "verification-report.json"), "utf8"));
  assert.equal(rep2.overallStatus, "completed");
  assert.equal(rep2.variants[0].artifacts.isolatedRun, false);
  assert.equal(sha256File(topUserFile), topUserHash);

  // Case 6: Previous PASS -> Preflight FAIL (must overwrite stale PASS and clean owned render.mp4 while keeping user file)
  const rRun3 = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", cleanRefFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outReuse, "--hyperframes", stubFailCheck,
  ]);
  assert.notEqual(rRun3.status, 0);
  const rep3 = JSON.parse(readFileSync(join(outReuse, "verification-report.json"), "utf8"));
  assert.equal(rep3.overallStatus, "failed_preflight");
  assert.equal(rep3.variants[0].checkStatus, "failed");
  assert.equal(rep3.variants[0].artifacts.renderVideo, null);
  assert.equal(existsSync(join(outReuse, "original", "render.mp4")), false, "owned stale render.mp4 cleaned on preflight fail");
  assert.equal(sha256File(topUserFile), topUserHash);

  // Re-seed PASS then test Case 7: Previous PASS -> Timeout
  const rRun4Pass = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", cleanRefFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outReuse, "--hyperframes", stubPass,
  ]);
  assert.equal(rRun4Pass.status, 0, rRun4Pass.stderr);
  assert.equal(existsSync(join(outReuse, "original", "render.mp4")), true);

  const rRun5Timeout = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", cleanRefFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outReuse, "--hyperframes", stubSleepCheck, "--check-timeout-ms", "200",
  ]);
  assert.equal(rRun5Timeout.status, 0, rRun5Timeout.stderr);
  const rep5 = JSON.parse(readFileSync(join(outReuse, "verification-report.json"), "utf8"));
  assert.equal(rep5.overallStatus, "timeout_preflight");
  assert.equal(rep5.variants[0].stages.check.status, "timeout");
  assert.equal(rep5.variants[0].stages.render.status, "not_run");
  assert.equal(rep5.variants[0].artifacts.renderVideo, null);
  assert.equal(existsSync(join(outReuse, "original", "render.mp4")), false, "owned stale render.mp4 cleaned on check timeout");
  assert.equal(sha256File(topUserFile), topUserHash);

  // Unit check: Windows case-insensitivity and validateVerifyPaths error clarity
  assert.throws(
    () =>
      validateVerifyPaths({
        outDir: outReuse,
        variantNames: ["original"],
        inputs: [{ label: "--ref-frames", path: join(outReuse, "original", "frames") }],
      }),
    /Path conflict \(P4-B06\)/
  );
});

test("P4-B06 ownership: files created BEFORE or DURING verification by user/other agent are never registered or deleted on reuse", (t) => {
  assert.ok(PY, "OpenCV + numpy required for P4-B06 ownership regression");
  const root = mkdtempSync(join(tmpdir(), "reanimate p4-b06 own "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

  // Build real 20-frame dot video + ref frames + ref track + project
  const refVid = join(root, "dot20.avi");
  const refFrames = join(root, "ref-frames");
  mkdirSync(refFrames);
  const pyGen = `
import cv2, os, numpy as np
out = cv2.VideoWriter(r"${refVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (320, 180))
for i in range(20):
    img = np.full((180, 320, 3), (54, 37, 24), dtype=np.uint8)
    u = max(0.0, min(1.0, (i - 3) / 12.0))
    cx = int(round(40 + 200 * u))
    cv2.circle(img, (cx, 90), 20, (89, 186, 255), -1)
    out.write(img)
    cv2.imwrite(os.path.join(r"${refFrames}", f"{i:04d}.png"), img)
out.release()
`;
  const gen = spawnSync(PY.cmd, [...PY.prefix, "-c", pyGen], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);

  const trkRef = join(root, "ref-trk");
  const tr = runBun("track-video.ts", ["--in", refVid, "--roi", "20,70,40,40", "--out", trkRef, "--selector", "#dot", "--prop", "x"]);
  assert.equal(tr.status, 0, tr.stderr);

  const projDir = join(root, "proj");
  const gp = runBun("hyperframes-export.ts", [
    "generate", "--out", projDir, "--video-track", join(trkRef, "video-track.json"),
    "--start-ms", "120", "--motion-duration-ms", "480", "--dx", "200", "--dy", "0", "--ease", "linear",
  ]);
  assert.equal(gp.status, 0, gp.stderr);

  // Prepare output dir and create User File #1 BEFORE verification starts
  const outDir = join(root, "ver-concurrent");
  const origVariantDir = join(outDir, "original");
  mkdirSync(origVariantDir, { recursive: true });
  const userBeforePath = join(origVariantDir, "user-before-run.txt");
  writeFileSync(userBeforePath, "created by user BEFORE verify run\n", "utf8");
  const userBeforeHash = sha256File(userBeforePath);

  // User File #2 will be written DURING verify execution (simulating a concurrent user or peer agent!)
  const userDuringPath = join(origVariantDir, "peer-agent-during-run.txt");
  const userDuringContent = "created by peer agent DURING verify execution\n";

  // Stub hyperframes CLI that drops peer-agent-during-run.txt inside <out>/original/ during render
  const stubDropDuringRun = join(root, "stub-drop-during.mjs");
  writeFileSync(
    stubDropDuringRun,
    `import { copyFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.0.0-stub"); process.exit(0); }
if (args[0] === "check") { console.log(JSON.stringify({ ok: true })); process.exit(0); }
if (args[0] === "render") {
  const idx = args.indexOf("--output");
  copyFileSync(${JSON.stringify(refVid)}, args[idx + 1]);
  // Simulate another agent or user writing a new file into <out>/original/ WHILE verify is running!
  writeFileSync(${JSON.stringify(userDuringPath)}, ${JSON.stringify(userDuringContent)}, "utf8");
  process.exit(0);
}
process.exit(1);
`,
    "utf8"
  );

  // Run 1: verify executes and concurrent file is created mid-run
  const r1 = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", refFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outDir, "--hyperframes", stubDropDuringRun,
  ]);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(existsSync(userDuringPath), true);
  const userDuringHash = sha256File(userDuringPath);

  // Inspect .reanimate-artifacts.json after Run 1:
  // - Must use explicit-registered-outputs (NOT dir-diff)
  // - Must contain Reanimate's own render.mp4, frames, compare reports, tracked files
  // - Must NOT contain user-before-run.txt or peer-agent-during-run.txt!
  const artManifestPath = join(origVariantDir, ".reanimate-artifacts.json");
  assert.equal(existsSync(artManifestPath), true);
  const artManifest = JSON.parse(readFileSync(artManifestPath, "utf8"));
  assert.equal(artManifest.schema, "reanimate.verify.artifacts.v2");
  assert.equal(artManifest.ownershipMode, "explicit-registered-outputs");
  assert.ok(artManifest.files.includes("render.mp4"), "Reanimate-owned render.mp4 must be explicitly registered");
  assert.equal(
    artManifest.files.some((f) => f.includes("user-before-run.txt") || f.includes("peer-agent-during-run.txt")),
    false,
    `user/agent files must NEVER be registered as Reanimate artifacts: ${JSON.stringify(artManifest.files)}`
  );

  // Run 2: reuse the EXACT same output dir (simulate preflight failure to prove Reanimate-owned render.mp4 IS cleaned!)
  const stubFailCheck = join(root, "stub-fail-check.mjs");
  writeFileSync(
    stubFailCheck,
    `const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.0.0-stub"); process.exit(0); }
if (args[0] === "check") { console.error("simulated_fail_on_run2"); process.exit(1); }
process.exit(1);
`,
    "utf8"
  );
  const r2 = runBun("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", refFrames, "--ref-track", join(trkRef, "track.json"),
    "--out", outDir, "--hyperframes", stubFailCheck,
  ]);
  assert.notEqual(r2.status, 0);

  // Verify BOTH user files survived with identical SHA256, while Reanimate's old render.mp4 was cleanly removed!
  assert.equal(existsSync(userBeforePath), true, "user file created before run must be preserved");
  assert.equal(sha256File(userBeforePath), userBeforeHash, "user-before SHA256 must match");
  assert.equal(existsSync(userDuringPath), true, "peer agent file created during run must be preserved");
  assert.equal(sha256File(userDuringPath), userDuringHash, "peer-agent-during SHA256 must match");
  assert.equal(existsSync(join(origVariantDir, "render.mp4")), false, "Reanimate-owned old render.mp4 must be cleaned");
  const rep2 = JSON.parse(readFileSync(join(outDir, "verification-report.json"), "utf8"));
  assert.equal(rep2.overallStatus, "failed_preflight");
});
