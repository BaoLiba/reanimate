import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { PNG } from "pngjs";
import {
  buildTimeoutPixelComparison,
  buildTimeoutTrajectoryComparison,
  renderVerificationMarkdown,
} from "./hyperframes-export.ts";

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

  // Exact unknown reason classification
  assert.equal(vt.summary.unknownReasonCounts.shot_boundary_outside, 15);
  assert.equal(vt.summary.unknownReasonCounts.target_not_appeared, 3);
  assert.equal(vt.summary.unknownReasonCounts.target_occluded, 3);
  assert.equal(vt.summary.unknownReasonCounts.tracking_failed, 8);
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
