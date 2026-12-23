import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { PNG } from "pngjs";
import { comparisonRows } from "./sheet-range.ts";
import { traceFilename } from "./gl.ts";
import { toPageUrl, formatBrowserLaunchError } from "./lib.ts";
import { evaluateTrajectoryAgainstReference, fitMotionCurveFromPoints } from "./trajectory-eval.ts";
import { buildPreflightFailedVariant, checkStatusToPassed, formatCheckStatusLabel, renderVerificationMarkdown } from "./hyperframes-export.ts";
// Run with Node 22.18+ after installing the script dependencies.

function compare(t, startA, startB, args = []) {
  const root = mkdtempSync(join(tmpdir(), "reanimate 测试 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [dir, start] of [["ref", startA], ["clone", startB]]) {
    mkdirSync(join(root, dir));
    for (let i = 0; i < 18; i++) {
      const image = new PNG({ width: 16, height: 16 });
      image.data.fill(255);
      if (i >= start && i < start + 5) {
        for (let j = 0; j < image.data.length; j += 4) image.data.fill(0, j, j + 3);
      }
      writeFileSync(join(root, dir, String(i).padStart(4, "0") + ".png"), PNG.sync.write(image));
    }
  }
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "compare.ts"),
    "--ref", "ref", "--clone", "clone", "--out", "out", "--fps", "25", ...args],
    { cwd: root, encoding: "utf8", timeout: 15000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return JSON.parse(readFileSync(join(root, "out", "report.json"), "utf8"));
}

for (const k of [-3, 0, 3]) {
  test("auto-align " + k + " frames at 25 fps", t => {
    const r = compare(t, 6, 6 + k);
    assert.equal(r.offset, k);
    assert.equal(r.compared, 18 - Math.abs(k));
    assert.equal(r.frameDetails[6].cloneIndex, 6 + k);
    assert.deepEqual(r.motion.timingError, { startS: 0, endS: 0, peakS: 0, durationS: 0 });
    assert.deepEqual(r.pass, { pixels: true, timing: true });
  });
}
test("fixed zero offset retains a real 120 ms delay", t => {
  const r = compare(t, 6, 9, ["--offset", "0"]);
  assert.equal(r.motion.timingError.startS, 0.12);
  assert.equal(r.pass.timing, false);
  assert.equal(r.pass.pixels, false);
});
test("zero overlap cannot pass", t => {
  const r = compare(t, 6, 6, ["--offset", "30"]);
  assert.equal(r.compared, 0);
  assert.deepEqual(r.pass, { pixels: false, timing: false });
});
test("static frames do not invent a shift", t => {
  const r = compare(t, Infinity, Infinity);
  assert.equal(r.offset, 0);
  assert.equal(r.compared, 18);
  assert.equal(r.motion.clone.first, -1);
  assert.equal(r.pass.timing, true);
});
test("a moving clip and a still are not a timing match", t => {
  const r = compare(t, 6, Infinity, ["--offset", "3"]);
  assert.equal(r.motion.clone.first, -1);
  assert.equal(r.pass.timing, false);
});

test("sheet uses the report offset and keeps the last valid frame", () => {
  assert.deepEqual(comparisonRows(7, 4, -3, undefined, 0, 6, 1).idx, [3, 4, 5, 6]);
  assert.deepEqual(comparisonRows(7, 4, 1, undefined, 0, 6, 1).idx, [0, 1, 2]);
});
test("sheet honors explicit zero and rejects non-progressing ranges", () => {
  assert.deepEqual(comparisonRows(7, 4, -3, "0", 0, 6, 2), { idx: [0, 2], offset: 0 });
  assert.throws(() => comparisonRows(7, 4, 0, undefined, 0, 6, 0));
});

test("trace output accepts worker ids, shader labels and typed buffers", () => {
  for (const name of ["w2.p1-color_pass.vert", "w1.b3.Float32.bin", "t2.png", "m1.wgsl", "scene-0.json", "canvas2d-c1.txt"]) {
    assert.equal(traceFilename(name), name);
  }
});
test("trace output rejects path separators and nonportable filenames", () => {
  for (const name of ["a/b", "a\\b", "NUL.png", ".hidden", "a:b", "a.".repeat(140)]) {
    assert.throws(() => traceFilename(name), /Invalid GL/);
  }
});

test("toPageUrl preserves http/file URLs and encodes local paths with spaces and Chinese", () => {
  assert.equal(toPageUrl("http://127.0.0.1:8765/motion.html?late=1"), "http://127.0.0.1:8765/motion.html?late=1");
  assert.equal(toPageUrl("https://example.com/a"), "https://example.com/a");
  assert.equal(toPageUrl("file:///tmp/a.html"), "file:///tmp/a.html");
  const local = toPageUrl(join("docs", "测试 目录", "motion.html"));
  assert.match(local, /^file:\/\//);
  assert.ok(local.includes("%20"), "spaces must be percent-encoded");
  assert.ok(local.includes("%E6%B5%8B%E8%AF%95"), "Chinese characters must be percent-encoded");
  if (process.platform === "win32") {
    const winAbs = toPageUrl("C:\\reanimate 测试\\motion.html");
    assert.equal(winAbs, "file:///C:/reanimate%20%E6%B5%8B%E8%AF%95/motion.html");
  }
});

test("formatBrowserLaunchError surfaces actionable setup instructions", () => {
  const err = formatBrowserLaunchError(new Error("browserType.launch: Executable doesn't exist at /x/chrome"));
  assert.match(err.message, /Playwright Chromium failed to launch/);
  assert.match(err.message, /setup\.(ps1|sh)/);
});

function synthTrack(curveFn, delayMs = 200, durationMs = 600, travelX = 240, fps = 25, totalMs = 1200, missingFrames = new Set()) {
  const pts = [];
  const step = 1000 / fps;
  for (let i = 0; i <= Math.round(totalMs / step); i++) {
    const t = +(i * step).toFixed(2);
    if (missingFrames.has(i)) {
      pts.push({ t, x: null, y: null });
      continue;
    }
    const u = Math.max(0, Math.min(1, (t - delayMs) / durationMs));
    pts.push({ t, x: +(20 + travelX * curveFn(u)).toFixed(3), y: 70 });
  }
  return pts;
}

test("P0-B02 counterexample: quadratic ease-in reference vs linear clone with identical 240px / 200-800ms MUST FAIL", () => {
  const refPts = synthTrack((u) => u * u, 200, 600, 240);
  const clonePts = synthTrack((u) => u, 200, 600, 240);
  const cmp = evaluateTrajectoryAgainstReference(clonePts, refPts);
  assert.equal(cmp.passReferenceMatch, false, "ease-in vs linear MUST fail trajectory verification");
  assert.ok(cmp.x.maxAbsDiffPx >= 55, `expected ~60px midpoint error, got ${cmp.x.maxAbsDiffPx}px`);
  assert.ok(cmp.x.normalizedRmse > 0.05, `expected nRMSE > 0.05, got ${cmp.x.normalizedRmse}`);
  assert.equal(cmp.easing.reference.family, "ease-in");
  assert.equal(cmp.easing.clone.family, "linear");
  assert.equal(cmp.easing.familyMatch, false);
  assert.ok(cmp.failReasons.length >= 2);
});

test("P0-B02: static & short-distance trajectories do not divide by zero and enforce absolute px tolerance", () => {
  const refStatic = synthTrack(() => 0, 200, 600, 0);
  const cloneStaticOk = refStatic.map((p) => ({ ...p, x: p.x + 0.5, y: p.y - 0.5 }));
  const ok = evaluateTrajectoryAgainstReference(cloneStaticOk, refStatic);
  assert.equal(ok.passReferenceMatch, true);
  assert.equal(ok.x.isStaticAxis, true);
  assert.ok(Number.isFinite(ok.x.normalizedRmse));

  const cloneStaticDrift = refStatic.map((p) => ({ ...p, x: p.x + 5, y: p.y }));
  const bad = evaluateTrajectoryAgainstReference(cloneStaticDrift, refStatic);
  assert.equal(bad.passReferenceMatch, false);
});

test("P0-B02: 120ms delay fails unshifted timestamp trajectory comparison and occlusion fails coverage", () => {
  const refPts = synthTrack((u) => u, 200, 600, 240);
  const latePts = synthTrack((u) => u, 320, 600, 240);
  const lateCmp = evaluateTrajectoryAgainstReference(latePts, refPts);
  assert.equal(lateCmp.passReferenceMatch, false, "120ms delay must fail unshifted trajectory check");
  assert.ok(lateCmp.x.maxAbsDiffPx >= 45);

  const occPts = synthTrack((u) => u, 200, 600, 240, 25, 1200, new Set([10, 11, 12, 13, 14, 15]));
  const occCmp = evaluateTrajectoryAgainstReference(occPts, refPts);
  assert.equal(occCmp.passCoverage, false);
  assert.equal(occCmp.passReferenceMatch, false);
  assert.ok(occCmp.validCoverage < 0.85);
});

test("P2 joint fitter automatically recovers linear, ease-in, ease-out, ease-in-out timing and family", () => {
  const cases = [
    ["linear", (u) => u, "linear"],
    ["ease-in", (u) => u * u, "ease-in"],
    ["ease-out", (u) => 1 - (1 - u) ** 2, "ease-out"],
    ["ease-in-out", (u) => (u < 0.5 ? 2 * u * u : 1 - ((-2 * u + 2) ** 2) / 2), "ease-in-out"],
  ];
  for (const [label, fn, expectedFamily] of cases) {
    const pts = synthTrack(fn, 200, 600, 240);
    const fit = fitMotionCurveFromPoints(pts);
    assert.equal(fit.family, expectedFamily, `${label}: expected ${expectedFamily}, got ${fit.family} (${fit.easingName})`);
    assert.ok(Math.abs(fit.startMs - 200) <= 10, `${label}: startMs ${fit.startMs}`);
    assert.ok(Math.abs(fit.durationMs - 600) <= 15, `${label}: durationMs ${fit.durationMs}`);
    assert.ok(fit.rmse < 0.01, `${label}: rmse ${fit.rmse}`);
  }
});

// ---- P0-B03: Complete timebase coverage regression suite (8 required scenarios + insufficient data guard) ----

test("P0-B03 case 1: complete 31-frame 25fps linear track passes with 100% ref/clone/overlap coverage", () => {
  const ref = synthTrack((u) => u, 200, 600, 240, 25, 1200);
  const clone = synthTrack((u) => u, 200, 600, 240, 25, 1200);
  const cmp = evaluateTrajectoryAgainstReference(clone, ref, {}, {
    ref: { fps: 25, durationMs: 1200, frameCount: 31, startMs: 0 },
    clone: { fps: 25, durationMs: 1200, frameCount: 31, startMs: 0 },
  });
  assert.equal(cmp.verificationStatus, "verified_pass");
  assert.equal(cmp.passReferenceMatch, true);
  assert.equal(cmp.expectedFrames, 31);
  assert.equal(cmp.coverage.reference.coverage, 1);
  assert.equal(cmp.coverage.clone.coverage, 1);
  assert.equal(cmp.coverage.effectiveOverlapCoverage, 1);
  assert.equal(cmp.timebase.refTimebaseSource, "metadata_fps");
  assert.equal(cmp.timebase.cloneTimebaseSource, "metadata_fps");
});

test("P0-B03 case 2: clone with middle 6 frames as explicit null (frames 10-15) MUST FAIL and classify as explicit_null", () => {
  const ref = synthTrack((u) => u, 200, 600, 240, 25, 1200);
  const clone = synthTrack((u) => u, 200, 600, 240, 25, 1200, new Set([10, 11, 12, 13, 14, 15]));
  const cmp = evaluateTrajectoryAgainstReference(clone, ref);
  assert.equal(cmp.verificationStatus, "verified_fail");
  assert.equal(cmp.passCoverage, false);
  assert.equal(cmp.passReferenceMatch, false);
  assert.equal(cmp.coverage.reference.coverage, 1);
  assert.equal(cmp.coverage.clone.explicitNullFrames, 6);
  assert.equal(cmp.coverage.clone.missingGapFrames, 0);
  assert.ok(Math.abs(cmp.coverage.clone.coverage - 25 / 31) < 0.001);
  assert.ok(Math.abs(cmp.coverage.effectiveOverlapCoverage - 25 / 31) < 0.001);
});

test("P0-B03 case 3 (counterexample 1): clone with middle 6 frames (10-15) DELETED MUST FAIL and never bridge gap", () => {
  const ref = synthTrack((u) => u, 200, 600, 240, 25, 1200);
  const cloneDeleted = synthTrack((u) => u, 200, 600, 240, 25, 1200).filter((_, i) => i < 10 || i > 15);
  assert.equal(cloneDeleted.length, 25);
  const cmp = evaluateTrajectoryAgainstReference(cloneDeleted, ref);
  assert.equal(cmp.verificationStatus, "verified_fail");
  assert.equal(cmp.passCoverage, false);
  assert.equal(cmp.passReferenceMatch, false);
  assert.equal(cmp.expectedFrames, 31);
  assert.equal(cmp.coverage.clone.missingGapFrames, 6);
  assert.equal(cmp.coverage.clone.explicitNullFrames, 0);
  assert.ok(Math.abs(cmp.coverage.clone.coverage - 25 / 31) < 0.001);
  assert.ok(Math.abs(cmp.coverage.effectiveOverlapCoverage - 25 / 31) < 0.001);
});

test("P0-B03 case 4 (counterexample 2): clone truncated to first 21 frames (0-800ms) MUST FAIL as tail truncation", () => {
  const ref = synthTrack((u) => u, 200, 600, 240, 25, 1200);
  const cloneTruncated = synthTrack((u) => u, 200, 600, 240, 25, 1200).slice(0, 21);
  assert.equal(cloneTruncated.length, 21);
  const cmp = evaluateTrajectoryAgainstReference(cloneTruncated, ref);
  assert.equal(cmp.verificationStatus, "verified_fail");
  assert.equal(cmp.passCoverage, false);
  assert.equal(cmp.passReferenceMatch, false);
  assert.equal(cmp.expectedFrames, 31);
  assert.equal(cmp.coverage.reference.coverage, 1);
  assert.equal(cmp.coverage.clone.truncatedTailFrames, 10);
  assert.ok(Math.abs(cmp.coverage.clone.coverage - 21 / 31) < 0.001);
  assert.ok(Math.abs(cmp.coverage.effectiveOverlapCoverage - 21 / 31) < 0.001);
});

test("P0-B03 case 5 (counterexample 3): reference with middle 6 frames (10-15) DELETED MUST FAIL", () => {
  const refDeleted = synthTrack((u) => u, 200, 600, 240, 25, 1200).filter((_, i) => i < 10 || i > 15);
  const clone = synthTrack((u) => u, 200, 600, 240, 25, 1200);
  const cmp = evaluateTrajectoryAgainstReference(clone, refDeleted);
  assert.equal(cmp.verificationStatus, "verified_fail");
  assert.equal(cmp.passCoverage, false);
  assert.equal(cmp.passReferenceMatch, false);
  assert.equal(cmp.expectedFrames, 31);
  assert.equal(cmp.coverage.reference.missingGapFrames, 6);
  assert.ok(Math.abs(cmp.coverage.reference.coverage - 25 / 31) < 0.001);
  assert.equal(cmp.coverage.clone.coverage, 1);
  assert.ok(Math.abs(cmp.coverage.effectiveOverlapCoverage - 25 / 31) < 0.001);
});

test("P0-B03 case 6: BOTH reference and clone missing the same middle frames (10-15) MUST FAIL", () => {
  const refDeleted = synthTrack((u) => u, 200, 600, 240, 25, 1200).filter((_, i) => i < 10 || i > 15);
  const cloneDeleted = synthTrack((u) => u, 200, 600, 240, 25, 1200).filter((_, i) => i < 10 || i > 15);
  const cmp = evaluateTrajectoryAgainstReference(cloneDeleted, refDeleted);
  assert.equal(cmp.verificationStatus, "verified_fail");
  assert.equal(cmp.passCoverage, false);
  assert.equal(cmp.passReferenceMatch, false);
  assert.equal(cmp.expectedFrames, 31);
  assert.equal(cmp.coverage.reference.missingGapFrames, 6);
  assert.equal(cmp.coverage.clone.missingGapFrames, 6);
  assert.ok(Math.abs(cmp.coverage.effectiveOverlapCoverage - 25 / 31) < 0.001);
  assert.equal(cmp.timebase.refTimebaseSource, "inferred_median_dt");
  assert.equal(cmp.timebase.cloneTimebaseSource, "inferred_median_dt");
});

test("P0-B03 case 7: normal cross-framerate 25fps reference vs 30fps clone PASSES cleanly", () => {
  const ref25 = synthTrack((u) => u, 200, 600, 240, 25, 1200);
  const clone30 = synthTrack((u) => u, 200, 600, 240, 30, 1200);
  const cmp = evaluateTrajectoryAgainstReference(clone30, ref25, {}, {
    ref: { fps: 25, durationMs: 1200, frameCount: 31, startMs: 0 },
    clone: { fps: 30, durationMs: 1200, frameCount: 37, startMs: 0 },
  });
  assert.equal(cmp.verificationStatus, "verified_pass");
  assert.equal(cmp.passCoverage, true);
  assert.equal(cmp.passReferenceMatch, true);
  assert.equal(cmp.timebase.crossFramerate, true);
  assert.equal(cmp.coverage.reference.coverage, 1);
  assert.equal(cmp.coverage.clone.coverage, 1);
  assert.equal(cmp.coverage.effectiveOverlapCoverage, 1);
  assert.ok(cmp.x.meanAbsDiffPx < 0.5, `expected near-zero error, got ${cmp.x.meanAbsDiffPx}`);
});

test("P0-B03 case 8: legitimate variable frame rate (VFR) input preserves timestamps and PASSES without false drop flags", () => {
  const ref25 = synthTrack((u) => u, 200, 600, 240, 25, 1200);
  // Build a legitimate VFR clone with smooth varying intervals (28ms..55ms, median ~40ms, covering 0..1200ms)
  const vfrSteps = [30, 48, 34, 52, 36, 46, 32, 54, 38, 44, 30, 50, 35, 49, 33, 53, 37, 45, 31, 51, 36, 47, 34, 52, 38, 43, 32, 50, 40, 30];
  const vfrPts = [];
  let t = 0;
  for (let i = 0; i <= vfrSteps.length; i++) {
    const u = Math.max(0, Math.min(1, (t - 200) / 600));
    vfrPts.push({ t, x: +(20 + 240 * u).toFixed(3), y: 70 });
    if (i < vfrSteps.length) t = Math.min(1200, t + vfrSteps[i]);
  }
  const cmp = evaluateTrajectoryAgainstReference(vfrPts, ref25, {}, {
    ref: { fps: 25, durationMs: 1200, frameCount: 31, startMs: 0 },
    clone: { durationMs: 1200, startMs: 0, variableFrameRate: true },
  });
  assert.equal(cmp.verificationStatus, "verified_pass");
  assert.equal(cmp.passCoverage, true);
  assert.equal(cmp.passReferenceMatch, true);
  assert.equal(cmp.coverage.clone.missingGapFrames, 0);
  assert.equal(cmp.coverage.effectiveOverlapCoverage, 1);
  assert.ok(cmp.x.meanAbsDiffPx < 1.0, `expected low VFR interpolation error, got ${cmp.x.meanAbsDiffPx}`);
});

test("P0-B03 guard: insufficient trajectory data returns unverified and NEVER reports 100% match", () => {
  const cmp = evaluateTrajectoryAgainstReference([{ t: 0, x: 20, y: 70 }], [{ t: 0, x: 20, y: 70 }]);
  assert.equal(cmp.verificationStatus, "unverified");
  assert.equal(cmp.passCoverage, false);
  assert.equal(cmp.passReferenceMatch, false);
  assert.ok(cmp.failReasons.some((r) => /insufficient trajectory data/i.test(r)));
});

test("P0-B04 unit: checkStatus explicitly distinguishes passed, failed, and skipped (never reports skipped as true)", () => {
  assert.equal(checkStatusToPassed("passed"), true);
  assert.equal(checkStatusToPassed("failed"), false);
  assert.equal(checkStatusToPassed("skipped"), null);
  assert.equal(formatCheckStatusLabel("passed"), "PASSED");
  assert.equal(formatCheckStatusLabel("failed"), "FAILED");
  assert.equal(formatCheckStatusLabel("skipped"), "SKIPPED");
});

test("preflight-failed report marks checkStatus=failed, checkPassed=false, and render/trajectory unverified", () => {
  const v = buildPreflightFailedVariant({
    name: "original",
    theme: { background: "#182536", dotColor: "#ffba59" },
    hyperframesVersion: "0.10.36",
    checkError: "invalid_composition_variables_declaration",
  });
  assert.equal(v.checkStatus, "failed");
  assert.equal(v.checkPassed, false);
  assert.equal(v.renderStatus, "unverified_preflight_failed");
  assert.equal(v.pixelComparison.status, "unverified_preflight_failed");
  assert.equal(v.trajectoryComparison.verificationMode, "unverified_preflight_failed");
  assert.equal(v.trajectoryComparison.referenceMatchStatus, "unverified_preflight_failed");
  assert.equal(v.trajectoryComparison.passTrajectory, null);
  assert.equal(v.trajectoryComparison.passReferenceMatch, null);

  const md = renderVerificationMarkdown({
    overallStatus: "failed_preflight",
    hyperframesVersion: "0.10.36",
    inputResolution: { width: 320, height: 180 },
    timebase: { fps: 25, totalDurationMs: 1240 },
    provenance: { mode: "manual-override", sourceNote: "unit test" },
    variants: [v],
  });
  assert.match(md, /Overall Status: `failed_preflight`/);
  assert.match(md, /\| original \| FAILED \|/);
  assert.match(md, /UNVERIFIED \(preflight failed\)/);
  assert.match(md, /UNVERIFIED \(preflight check failed\)/);
  assert.doesNotMatch(md, /\| PASS \|/);
});
