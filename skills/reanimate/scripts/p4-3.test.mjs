// P4-3 regression & counterexample test suite:
// position, uniform scale, continuous unwrapped rotation, button press, target schema validation,
// symmetry/textureless angle guard, highlight/static/non-first-shot/VFR regressions.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { ffmpegPath, readJson, SCRIPTS_DIR, writeJson } from "./lib.ts";
import { evaluateMotionSceneAgainstTruth } from "./motion-scene-eval.ts";

function resolveBun() {
  const probe = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (!probe.error && probe.status === 0) return "bun";
  if (process.platform === "win32" && process.env.USERPROFILE) {
    return join(process.env.USERPROFILE, ".bun", "bin", "bun.exe");
  }
  return "bun";
}

const BUN = resolveBun();
const TRACK_TS = join(SCRIPTS_DIR, "track-video.ts");
const FIXTURES_MJS = join(SCRIPTS_DIR, "p4-motion-fixtures.mjs");

function runTrack(args) {
  return spawnSync(BUN, [TRACK_TS, ...args], { encoding: "utf8", timeout: 120000, maxBuffer: 32 << 20 });
}

function encodeRgbVideo(outPath, width, height, fps, pixels) {
  const r = spawnSync(
    ffmpegPath(),
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${width}x${height}`,
      "-framerate", String(fps), "-i", "pipe:0", "-an",
      "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", outPath,
    ],
    { input: pixels, timeout: 60000 }
  );
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(r.stderr.toString());
}

function paintTexturedBg(rgb, width, height, tint = [18, 30, 48]) {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const col = Math.floor(x / 13);
      const row = Math.floor(y / 13);
      const seed = Math.imul(col, 73856093) ^ Math.imul(row, 19349663);
      const luma = (Math.imul(seed ^ (seed >>> 13), 1597334677) >>> 26);
      const p = (y * width + x) * 3;
      rgb[p] = Math.min(255, tint[0] + luma);
      rgb[p + 1] = Math.min(255, tint[1] + luma);
      rgb[p + 2] = Math.min(255, tint[2] + luma);
    }
  }
}

function paintAsymmetricCard(rgb, width, height, cx, cy, scale, angleDeg, color = [245, 147, 34], brightAdd = 0) {
  const halfW = 26, halfH = 18;
  const rad = angleDeg * Math.PI / 180;
  const c = Math.cos(rad) / scale;
  const s = Math.sin(rad) / scale;
  const r = Math.ceil(scale * Math.hypot(halfW, halfH)) + 1;
  for (let j = Math.max(0, Math.floor(cy - r)); j < Math.min(height, Math.ceil(cy + r)); j++) {
    for (let k = Math.max(0, Math.floor(cx - r)); k < Math.min(width, Math.ceil(cx + r)); k++) {
      const dx = k + 0.5 - cx;
      const dy = j + 0.5 - cy;
      const u = c * dx + s * dy;
      const v = -s * dx + c * dy;
      if (Math.abs(u) >= halfW || Math.abs(v) >= halfH) continue;
      const white = (u + 15) ** 2 + (v + 8) ** 2 < 25 || (u > 8 && u < 19 && v > 7 && v < 11);
      const dark = Math.abs(v) < 3 && u > -6 && u < 17;
      const base = white ? [255, 255, 255] : dark ? [25, 31, 42] : color;
      const p = (j * width + k) * 3;
      rgb[p] = Math.min(255, base[0] + brightAdd);
      rgb[p + 1] = Math.min(255, base[1] + brightAdd);
      rgb[p + 2] = Math.min(255, base[2] + brightAdd);
    }
  }
}

function paintSolidCircle(rgb, width, height, cx, cy, radius, color = [240, 140, 40]) {
  const r = Math.ceil(radius) + 1;
  for (let j = Math.max(0, Math.floor(cy - r)); j < Math.min(height, Math.ceil(cy + r)); j++) {
    for (let k = Math.max(0, Math.floor(cx - r)); k < Math.min(width, Math.ceil(cx + r)); k++) {
      const dx = k + 0.5 - cx;
      const dy = j + 0.5 - cy;
      if (dx * dx + dy * dy <= radius * radius) {
        const p = (j * width + k) * 3;
        rgb[p] = color[0];
        rgb[p + 1] = color[1];
        rgb[p + 2] = color[2];
      }
    }
  }
}

test("P4-3 counterexamples: targets schema validation rejects duplicate IDs, out-of-bounds ROI, invalid initFrame, and mutually exclusive options", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate-p4-3-val-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const w = 160, h = 120, fps = 30, n = 10;
  const buf = Buffer.alloc(w * h * 3 * n, 50);
  const vid = join(root, "in.mp4");
  encodeRgbVideo(vid, w, h, fps, buf);

  // 1. Duplicate IDs
  const dupPath = join(root, "dup.json");
  writeJson(dupPath, {
    schema: "reanimate.targets.v1",
    targets: [
      { id: "X", initFrame: 0, roi: [10, 10, 20, 20] },
      { id: "X", initFrame: 0, roi: [40, 40, 20, 20] },
    ],
  });
  let r = runTrack(["--in", vid, "--targets", dupPath, "--out", join(root, "o1")]);
  assert.notEqual(r.status, 0, "duplicate IDs must be rejected");
  assert.match(r.stderr, /Duplicate target id/i);

  // 2. Out-of-bounds ROI
  const oobPath = join(root, "oob.json");
  writeJson(oobPath, {
    schema: "reanimate.targets.v1",
    targets: [{ id: "A", initFrame: 0, roi: [140, 10, 40, 20] }],
  });
  r = runTrack(["--in", vid, "--targets", oobPath, "--out", join(root, "o2")]);
  assert.notEqual(r.status, 0, "out-of-bounds ROI must be rejected");
  assert.match(r.stderr, /exceeds video bounds/i);

  // 3. Out-of-range initFrame
  const badFramePath = join(root, "badframe.json");
  writeJson(badFramePath, {
    schema: "reanimate.targets.v1",
    targets: [{ id: "A", initFrame: 99, roi: [10, 10, 20, 20] }],
  });
  r = runTrack(["--in", vid, "--targets", badFramePath, "--out", join(root, "o3")]);
  assert.notEqual(r.status, 0, "out-of-range initFrame must be rejected");
  assert.match(r.stderr, /out of video frame range/i);

  // 4. Mutually exclusive --roi and --targets
  const okPath = join(root, "ok.json");
  writeJson(okPath, {
    schema: "reanimate.targets.v1",
    targets: [{ id: "A", initFrame: 0, roi: [10, 10, 20, 20] }],
  });
  r = runTrack(["--in", vid, "--roi", "10,10,20,20", "--targets", okPath, "--out", join(root, "o4")]);
  assert.notEqual(r.status, 0, "mutually exclusive --roi and --targets must be rejected");
  assert.match(r.stderr, /mutually exclusive/i);
});

test("P4-3 counterexample: evaluator rejects 40 deg wrapped endpoint against 400 deg continuous rotation", () => {
  const frames = [];
  const obs = [];
  for (let i = 0; i < 90; i++) {
    const u = Math.max(0, Math.min(1, (i - 6) / 75));
    const trueAngle = 400 * u;
    const fakeAngle = 40 * u; // Same final angle mod 360, wrong continuous trajectory!
    frames.push({
      frame: i,
      tMs: (i * 1000) / 30,
      camera: [1, 0, 0, 0, 1, 0],
      objects: [{ id: "A", space: "world", visibility: "visible", local: { x: 240, y: 135, scale: 1, angleDeg: trueAngle }, screen: { x: 240, y: 135, scale: 1, angleDeg: trueAngle } }],
    });
    obs.push({
      frame: i,
      sourceTimeMs: (i * 1000) / 30,
      localTimeMs: (i * 1000) / 30,
      id: "A",
      shotId: "shot-0",
      space: "auto",
      status: "tracked",
      confidence: 0.99,
      reason: null,
      validity: { position: true, scale: true, angle: true },
      screen: { x: 240, y: 135, scale: 1, angleDeg: fakeAngle },
      local: null,
      predicted: null,
    });
  }
  const fakeScene = {
    schema: "reanimate.motion-scene.v1",
    frames: frames.map((f) => ({ frame: f.frame, sourceTimeMs: f.tMs, localTimeMs: f.tMs, camera: null })),
    targets: { A: { id: "A", observations: obs, pressAnalysis: { detected: false } } },
  };
  const truth = { schema: "reanimate.motion-fixture.v1", scene: "turn", width: 480, height: 270, fps: 30, frameCount: 90, frames };
  const res = evaluateMotionSceneAgainstTruth(fakeScene, truth);
  assert.equal(res.pass, false, "40 deg trajectory must fail against 400 deg continuous truth");
  assert.ok(res.failReasons.some((r) => /angle/i.test(r)), `expected angle fail reason, got: ${res.failReasons.join("; ")}`);
});

test("P4-3 official isolated fixtures: turn (200px, 1.25x, 400deg) and press (0.8x hold/release)", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate-p4-3-fix-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const gen = spawnSync(process.execPath, [FIXTURES_MJS, root], { encoding: "utf8", timeout: 60000 });
  assert.equal(gen.status, 0, gen.stderr);
  const fixRoot = gen.stdout.trim().split(/\r?\n/).pop();

  for (const scene of ["turn", "press"]) {
    // Isolate ONLY input.mp4 + targets.json away from truth.json
    const isoIn = join(root, `isolated-${scene}`);
    const outDir = join(root, `out-${scene}`);
    mkdirSync(isoIn, { recursive: true });
    copyFileSync(join(fixRoot, scene, "input.mp4"), join(isoIn, "input.mp4"));
    copyFileSync(join(fixRoot, scene, "targets.json"), join(isoIn, "targets.json"));

    const run = runTrack([
      "--in", join(isoIn, "input.mp4"),
      "--targets", join(isoIn, "targets.json"),
      "--motion", "similarity",
      "--camera", "off",
      "--out", outDir,
    ]);
    assert.equal(run.status, 0, `${scene} tracker failed: ${run.stderr}`);

    const sceneDoc = readJson(join(outDir, "motion-scene.json"));
    const truthDoc = readJson(join(fixRoot, scene, "truth.json"));
    const ev = evaluateMotionSceneAgainstTruth(sceneDoc, truthDoc);
    assert.equal(ev.pass, true, `${scene} failed truth evaluation: ${JSON.stringify(ev.failReasons)}`);
    assert.ok(ev.targets.A.coverage.visible >= 0.95);
    assert.ok(ev.targets.A.errors.centerMeanPx <= 3.0);
    assert.ok(ev.targets.A.errors.scaleRelMean <= 0.03);
    assert.ok(ev.targets.A.errors.angleMeanAbsDeg <= 3.0);
    assert.ok(ev.targets.A.errors.totalAngleErrDeg <= 5.0);
    if (scene === "press") {
      assert.equal(sceneDoc.targets.A.pressAnalysis.classification, "visual_press_candidate");
      assert.equal(ev.targets.A.press.pass, true);
    }
  }
});

test("P4-3 regressions: CCW zero-crossing, rotation-only no fake scale, constant-size highlight, static button, symmetric circle, non-first shot, VFR", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate-p4-3-reg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const w = 320, h = 200, fps = 30;

  // 1. CCW zero-crossing (+20 -> -380 deg, total -400 deg) & rotation-only (scale=1.0 constant!)
  {
    const n = 75;
    const pixels = Buffer.alloc(w * h * 3 * n);
    const frames = [];
    for (let i = 0; i < n; i++) {
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      paintTexturedBg(rgb, w, h);
      const u = Math.max(0, Math.min(1, (i - 5) / 60));
      const ang = -400 * u; // CCW across 0, -180, -360
      paintAsymmetricCard(rgb, w, h, 160, 100, 1.0, ang);
      frames.push({
        frame: i, tMs: (i * 1000) / fps, camera: [1, 0, 0, 0, 1, 0],
        objects: [{ id: "R", space: "world", visibility: "visible", local: { x: 160, y: 100, scale: 1, angleDeg: ang }, screen: { x: 160, y: 100, scale: 1, angleDeg: ang } }],
      });
    }
    const vid = join(root, "ccw.mp4");
    const tgt = join(root, "ccw-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "R", initFrame: 0, roi: [160 - 26, 100 - 18, 52, 36] }] });
    const out = join(root, "out-ccw");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "off", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    const ev = evaluateMotionSceneAgainstTruth(sceneDoc, { schema: "reanimate.motion-fixture.v1", scene: "ccw", width: w, height: h, fps, frameCount: n, frames });
    assert.equal(ev.pass, true, `CCW rotation-only failed: ${JSON.stringify(ev.failReasons)}`);
    assert.ok(ev.targets.R.errors.scaleRelMax <= 0.03, `rotated bbox must not be read as scale (max scale err=${ev.targets.R.errors.scaleRelMax})`);
    assert.ok(sceneDoc.targets.R.summary.totalAngleDeg < -395 && sceneDoc.targets.R.summary.totalAngleDeg > -405);
  }

  // 2. Constant-size highlight (brightness flash +55) & static button must NOT trigger press
  {
    const n = 50;
    const pixels = Buffer.alloc(w * h * 3 * n);
    for (let i = 0; i < n; i++) {
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      paintTexturedBg(rgb, w, h);
      const bright = i >= 15 && i <= 28 ? 55 : 0;
      paintAsymmetricCard(rgb, w, h, 160, 100, 1.0, 0.0, [190, 110, 40], bright);
    }
    const vid = join(root, "highlight.mp4");
    const tgt = join(root, "highlight-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "B", initFrame: 0, roi: [160 - 26, 100 - 18, 52, 36] }] });
    const out = join(root, "out-highlight");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "off", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    assert.equal(sceneDoc.targets.B.pressAnalysis.detected, false, "constant-size highlight must NOT trigger button press");
    const tracked = sceneDoc.targets.B.observations.filter((o) => o.status === "tracked");
    assert.ok(tracked.length >= 47, `expected >= 47 tracked frames during highlight, got ${tracked.length}`);
    const maxScaleDev = Math.max(...tracked.map((o) => Math.abs(o.screen.scale - 1.0)));
    assert.ok(maxScaleDev <= 0.03, `constant-size highlight scale drifted by ${maxScaleDev}`);
  }

  // 3. Symmetric circle: angleDeg MUST be null (validity.angle=false), while position & scale stay tracked
  {
    const n = 36;
    const pixels = Buffer.alloc(w * h * 3 * n);
    for (let i = 0; i < n; i++) {
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      paintTexturedBg(rgb, w, h);
      const u = i / (n - 1);
      const cx = 110 + 90 * u;
      const sc = 1.0 + 0.2 * u;
      paintSolidCircle(rgb, w, h, cx, 100, 18 * sc, [240, 140, 40]);
    }
    const vid = join(root, "circle.mp4");
    const tgt = join(root, "circle-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "C", initFrame: 0, roi: [110 - 18, 100 - 18, 36, 36] }] });
    const out = join(root, "out-circle");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "off", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    assert.equal(sceneDoc.targets.C.observability.orientationObservable, false, "symmetric circle must mark orientationObservable=false");
    const tracked = sceneDoc.targets.C.observations.filter((o) => o.status === "tracked");
    assert.ok(tracked.length >= 34, `circle tracked frames ${tracked.length} < 34`);
    assert.ok(tracked.every((o) => o.screen.angleDeg === null && o.validity.angle === false), "symmetric circle angleDeg must be null");
    const lastObs = tracked[tracked.length - 1];
    assert.ok(Math.abs(lastObs.screen.x - 200) <= 3.0, `circle final x=${lastObs.screen.x} expected ~200`);
    assert.ok(Math.abs(lastObs.screen.scale - 1.2) <= 0.05, `circle final scale=${lastObs.screen.scale} expected ~1.2`);
  }

  // 3b. Textureless uniform patch: angleDeg MUST be null (orientationObservable=false)
  {
    const n = 15;
    const pixels = Buffer.alloc(w * h * 3 * n, 90);
    const vid = join(root, "flat.mp4");
    const tgt = join(root, "flat-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "F", initFrame: 0, roi: [100, 70, 40, 40] }] });
    const out = join(root, "out-flat");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "off", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    assert.equal(sceneDoc.targets.F.observability.orientationObservable, false, "textureless patch must mark orientationObservable=false");
    assert.equal(sceneDoc.targets.F.observations[0].screen.angleDeg, null);
    assert.equal(sceneDoc.targets.F.observations[0].validity.angle, false);
  }

  // 4. Non-first shot (hard cut at frame 20; initFrame=20 in shot-1)
  {
    const n = 50;
    const pixels = Buffer.alloc(w * h * 3 * n);
    for (let i = 0; i < n; i++) {
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      if (i < 20) {
        rgb.fill(220); // Completely different bright scene (shot-0)
      } else {
        paintTexturedBg(rgb, w, h, [18, 30, 48]);
        const u = (i - 20) / 29;
        paintAsymmetricCard(rgb, w, h, 100 + 110 * u, 100, 1.0, 90 * u);
      }
    }
    const vid = join(root, "nonfirst.mp4");
    const tgt = join(root, "nonfirst-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "S", initFrame: 20, roi: [100 - 26, 100 - 18, 52, 36] }] });
    const out = join(root, "out-nonfirst");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "off", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    assert.ok(sceneDoc.shots.length >= 2, `expected >= 2 shots, got ${sceneDoc.shots.length}`);
    const shotOutsideCount = sceneDoc.targets.S.observations.filter((o) => o.frame < 20 && o.status === "shot_outside").length;
    assert.equal(shotOutsideCount, 20, "frames before hard cut must be shot_outside");
    assert.ok(sceneDoc.targets.S.summary.activeShotCoverage >= 0.95);
    assert.ok(Math.abs(sceneDoc.targets.S.summary.totalAngleDeg - 90) <= 5.0);
    // localTimeMs at frame 20 must be 0
    assert.ok(Math.abs(sceneDoc.targets.S.observations[20].localTimeMs) < 1.0, "shot-1 localTimeMs must start at 0");
  }

  // 5. Variable Frame Rate (VFR) input with genuine non-uniform PTS (alternating 24ms / 52ms)
  {
    const n = 20;
    const pixels = Buffer.alloc(w * h * 3 * n);
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      paintTexturedBg(rgb, w, h);
      paintAsymmetricCard(rgb, w, h, 90 + 120 * u, 100, 1.0 + 0.15 * u, 60 * u);
    }
    const vfrMkv = join(root, "vfr.mkv");
    // Assign genuine variable PTS: even steps 24ms, odd steps 52ms (avg 38ms)
    const mux = spawnSync(
      ffmpegPath(),
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-framerate", "30", "-i", "pipe:0",
        "-vf", "setpts='(floor(N/2)*0.076 + mod(N,2)*0.024)/TB'",
        "-fps_mode", "passthrough",
        "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", vfrMkv,
      ],
      { input: pixels, timeout: 30000 }
    );
    assert.equal(mux.status, 0, mux.stderr?.toString());
    const tgt = join(root, "vfr-targets.json");
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "V", initFrame: 0, roi: [90 - 26, 100 - 18, 52, 36] }] });
    const out = join(root, "out-vfr");
    const run = runTrack(["--in", vfrMkv, "--targets", tgt, "--motion", "similarity", "--camera", "off", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    assert.equal(sceneDoc.video.isVariableFrameRate, true, "VFR clip must be detected as variable frame rate");
    assert.equal(sceneDoc.video.timestampSource, "ffmpeg_pts");
    assert.ok(sceneDoc.targets.V.summary.activeShotCoverage >= 0.95);
    assert.ok(Math.abs(sceneDoc.targets.V.summary.totalAngleDeg - 60) <= 5.0);
  }
});
