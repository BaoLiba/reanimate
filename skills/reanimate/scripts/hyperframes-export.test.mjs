import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { mapEasingToGsap } from "./hyperframes-export.ts";

// P2 local HyperFrames HTML+GSAP rebuild, local offline render, pixel vs trajectory separation & color-swap verification.
// Run with: node --test skills/reanimate/scripts/hyperframes-export.test.mjs

const SCRIPTS_DIR = import.meta.dirname;
const REPO_ROOT = resolve(SCRIPTS_DIR, "..", "..", "..");
const FIXTURES_DIR = join(REPO_ROOT, "docs", "fixtures");

function findBun() {
  const probe = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (probe.status === 0) return "bun";
  if (process.platform === "win32" && process.env.USERPROFILE) {
    const fallback = join(process.env.USERPROFILE, ".bun", "bin", "bun.exe");
    if (existsSync(fallback)) return fallback;
  }
  throw new Error("bun executable not found");
}

const BUN = findBun();

function runBun(script, args, timeout = 180000) {
  return spawnSync(BUN, [join(SCRIPTS_DIR, script), ...args], {
    encoding: "utf8",
    timeout,
    cwd: REPO_ROOT,
  });
}

test("P2 unit: mapEasingToGsap maps common curves cleanly", () => {
  assert.equal(mapEasingToGsap("linear"), "none");
  assert.equal(mapEasingToGsap("cubic-bezier(0.16,1,0.3,1) easeOutExpo"), "expo.out");
  assert.equal(mapEasingToGsap("cubic-bezier(0.33,1,0.68,1) easeOutCubic"), "power2.out");
  assert.equal(mapEasingToGsap("cubic-bezier(0.34,1.56,0.64,1) easeOutBack"), "back.out(1.7)");
});

test("P2 E2E: generate editable HyperFrames GSAP project from measured params, render locally, compare original + recolored", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate p2 hf "));
  t.after(() => {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  });

  // 1. Capture reference motion.html (320x180, 25fps, 1200ms -> 31 frames)
  const refDir = join(root, "ref");
  const cap = runBun("capture.ts", [
    "--url", join(FIXTURES_DIR, "motion.html"),
    "--out", refDir,
    "--viewport", "320x180",
    "--clock", "virtual",
    "--fps", "25",
    "--duration", "1200",
    "--track", "#dot",
  ]);
  assert.equal(cap.status, 0, `capture failed: ${cap.stderr}`);

  // 2. Measure video motion with P1 OpenCV tracker
  const trkDir = join(root, "p1-tracked");
  const trk = runBun("track-video.ts", [
    "--in", join(refDir, "video.mp4"),
    "--roi", "20,70,40,40",
    "--out", trkDir,
    "--selector", "#dot",
    "--prop", "x",
  ]);
  assert.equal(trk.status, 0, `track-video failed: ${trk.stderr}`);

  // 3. Generate editable HyperFrames HTML + GSAP project
  const projDir = join(root, "hf-project");
  const gen = runBun("hyperframes-export.ts", [
    "generate",
    "--out", projDir,
    "--video-track", join(trkDir, "video-track.json"),
    "--start-ms", "200",
    "--motion-duration-ms", "600",
    "--source-note", "P1 OpenCV video-track.json + verified 600ms linear contract",
  ]);
  assert.equal(gen.status, 0, `generate failed: ${gen.stderr}\n${gen.stdout}`);
  assert.ok(existsSync(join(projDir, "index.html")));
  assert.ok(existsSync(join(projDir, "motion-manifest.json")));
  const manifest = JSON.parse(readFileSync(join(projDir, "motion-manifest.json"), "utf8"));
  assert.deepEqual(manifest.inputResolution, { width: 320, height: 180 });
  assert.equal(manifest.timebase.fps, 25);
  assert.equal(manifest.motion.easing.gsap, "none");
  assert.ok(manifest.licenses.some((l) => l.name.includes("GSAP")));

  // 4. Verify locally (render original + recolored variant, separate pixel diff & trajectory diff)
  const verDir = join(root, "hf-verify");
  const ver = runBun("hyperframes-export.ts", [
    "verify",
    "--project", projDir,
    "--ref-frames", join(refDir, "frames"),
    "--ref-track", join(refDir, "track.json"),
    "--out", verDir,
    "--recolor-color", "#2563eb",
    "--recolor-bg", "#f8fafc",
    "--workers", "1",
  ], 240000);
  assert.equal(ver.status, 0, `verify failed: ${ver.stderr}\n${ver.stdout}`);

  const report = JSON.parse(readFileSync(join(verDir, "verification-report.json"), "utf8"));
  assert.equal(report.variants.length, 2);

  const orig = report.variants[0];
  const recolor = report.variants[1];

  // Original variant: both pixel & trajectory match closely
  assert.equal(orig.variant, "original");
  assert.equal(orig.pixelComparison.rawOffset0.passPixels, true, `original raw pixels should pass: ${JSON.stringify(orig.pixelComparison.rawOffset0)}`);
  assert.equal(orig.pixelComparison.rawOffset0.passTiming, true, `original raw timing should pass: ${JSON.stringify(orig.pixelComparison.rawOffset0)}`);
  assert.equal(orig.trajectoryComparison.passTrajectory, true, `original trajectory should pass: ${JSON.stringify(orig.trajectoryComparison)}`);
  assert.ok(Math.abs(orig.trajectoryComparison.displacementErrorPx.dx) <= 5);

  // Recolored variant: pixels MUST differ significantly (bg+dot changed), while trajectory MUST still PASS!
  assert.equal(recolor.variant, "recolored");
  assert.ok(recolor.pixelComparison.rawOffset0.meanMismatch > 0.5, `expected high pixel mismatch after recoloring bg+dot, got ${recolor.pixelComparison.rawOffset0.meanMismatch}`);
  assert.equal(recolor.pixelComparison.rawOffset0.passPixels, false, "recolored variant should fail pixel check");
  assert.equal(recolor.trajectoryComparison.passTrajectory, true, `recolored trajectory must still pass: ${JSON.stringify(recolor.trajectoryComparison)}`);
  assert.ok(Math.abs(recolor.trajectoryComparison.displacementErrorPx.dx) <= 5);
  assert.equal(recolor.trajectoryComparison.bestFitEasing.name, "linear");
});
