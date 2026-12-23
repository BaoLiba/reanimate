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
