// P4-5 regression & counterexample test suite:
// per-shot 2D similarity camera compensation (pan, zoom, roll), world vs screen layer separation,
// blank/low-texture/foreground-dominated/parallax unobservability, shot-cut reset,
// side-by-side OFF vs ON comparison export, and evaluator counterexamples.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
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

function paintCameraBg(rgb, width, height, camera, tint = [18, 30, 48]) {
  const [a, c, tx, b, d, ty] = camera;
  const det = a * d - b * c;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x + 0.5 - tx;
      const dy = y + 0.5 - ty;
      const col = Math.floor((d * dx - c * dy) / det / 13);
      const row = Math.floor((a * dy - b * dx) / det / 13);
      const seed = Math.imul(col, 73856093) ^ Math.imul(row, 19349663);
      const luma = (Math.imul(seed ^ (seed >>> 13), 1597334677) >>> 26);
      const p = (y * width + x) * 3;
      rgb[p] = Math.min(255, tint[0] + luma);
      rgb[p + 1] = Math.min(255, tint[1] + luma);
      rgb[p + 2] = Math.min(255, tint[2] + luma);
    }
  }
}

function paintCard(rgb, width, height, cx, cy, scale = 1, angleDeg = 0, color = [245, 147, 34]) {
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
      rgb.set(white ? [255, 255, 255] : dark ? [25, 31, 42] : color, (j * width + k) * 3);
    }
  }
}

test("P4-5 official isolated fixtures: camera (with OFF vs ON side-by-side video), mixed, and blank", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate-p4-5-fix-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const gen = spawnSync(process.execPath, [FIXTURES_MJS, root], { encoding: "utf8", timeout: 60000 });
  assert.equal(gen.status, 0, gen.stderr);
  const fixRoot = gen.stdout.trim().split(/\r?\n/).pop();

  // 1. camera fixture: ON passes all thresholds, OFF fails --require-camera, HUD H wrongly forced to world fails!
  {
    const isoIn = join(root, "camera-in");
    mkdirSync(isoIn, { recursive: true });
    copyFileSync(join(fixRoot, "camera", "input.mp4"), join(isoIn, "input.mp4"));
    copyFileSync(join(fixRoot, "camera", "targets.json"), join(isoIn, "targets.json"));
    const truthDoc = readJson(join(fixRoot, "camera", "truth.json"));

    const outOn = join(root, "camera-on");
    const cmpVideo = join(root, "camera-off-vs-on.mp4");
    const runOn = runTrack([
      "--in", join(isoIn, "input.mp4"),
      "--targets", join(isoIn, "targets.json"),
      "--motion", "similarity",
      "--camera", "auto",
      "--camera-compare-out", cmpVideo,
      "--out", outOn,
    ]);
    assert.equal(runOn.status, 0, runOn.stderr);
    assert.ok(existsSync(cmpVideo) && statSync(cmpVideo).size > 5000, "side-by-side OFF vs ON video must be written");

    const sceneOn = readJson(join(outOn, "motion-scene.json"));
    const evOn = evaluateMotionSceneAgainstTruth(sceneOn, truthDoc, { requireCameraCheck: true });
    assert.equal(evOn.pass, true, `camera ON failed: ${JSON.stringify(evOn.failReasons)}`);
    assert.ok(evOn.camera.validRatio >= 0.95);
    assert.ok(evOn.camera.probeMeanErrorPx <= 3.0);
    assert.equal(sceneOn.targets.A.resolvedSpace, "world");
    assert.equal(sceneOn.targets.B.resolvedSpace, "world");
    assert.equal(sceneOn.targets.H.resolvedSpace, "screen");
    assert.ok(evOn.targets.A.spaceEval.localCenterMeanPx <= 3.0);
    assert.ok(evOn.targets.H.spaceEval.screenDriftMeanPx <= 2.0);

    // Counterexample 1: turning compensation OFF must fail --require-camera
    const outOff = join(root, "camera-off");
    const runOff = runTrack([
      "--in", join(isoIn, "input.mp4"),
      "--targets", join(isoIn, "targets.json"),
      "--motion", "similarity",
      "--camera", "off",
      "--out", outOff,
    ]);
    assert.equal(runOff.status, 0, runOff.stderr);
    const evOff = evaluateMotionSceneAgainstTruth(readJson(join(outOff, "motion-scene.json")), truthDoc, { requireCameraCheck: true });
    assert.equal(evOff.pass, false, "camera OFF must fail --require-camera");

    // Counterexample 2: forcing HUD H to world (applying camera matrix to H) MUST FAIL!
    const badHudScene = structuredClone(sceneOn);
    badHudScene.targets.H.resolvedSpace = "world";
    const evBadHud = evaluateMotionSceneAgainstTruth(badHudScene, truthDoc, { requireCameraCheck: true });
    assert.equal(evBadHud.pass, false, "applying camera matrix to screen HUD H must fail");
    assert.ok(evBadHud.failReasons.some((r) => /HUD|screen/i.test(r)));
  }

  // 2. mixed fixture: camera + world A (scale+rotate+move) + world B + screen HUD H (press bounce)
  {
    const isoIn = join(root, "mixed-in");
    mkdirSync(isoIn, { recursive: true });
    copyFileSync(join(fixRoot, "mixed", "input.mp4"), join(isoIn, "input.mp4"));
    copyFileSync(join(fixRoot, "mixed", "targets.json"), join(isoIn, "targets.json"));
    const truthDoc = readJson(join(fixRoot, "mixed", "truth.json"));
    const outDir = join(root, "mixed-on");
    const run = runTrack([
      "--in", join(isoIn, "input.mp4"),
      "--targets", join(isoIn, "targets.json"),
      "--motion", "similarity",
      "--camera", "auto",
      "--out", outDir,
    ]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(outDir, "motion-scene.json"));
    const ev = evaluateMotionSceneAgainstTruth(sceneDoc, truthDoc, { requireCameraCheck: true, requireBounceCheck: true });
    assert.equal(ev.pass, true, `mixed failed: ${JSON.stringify(ev.failReasons)}`);
  }

  // 3. blank fixture: uniform background + 1 moving object -> camera MUST be unobservable (null)
  {
    const isoIn = join(root, "blank-in");
    mkdirSync(isoIn, { recursive: true });
    copyFileSync(join(fixRoot, "blank", "input.mp4"), join(isoIn, "input.mp4"));
    copyFileSync(join(fixRoot, "blank", "targets.json"), join(isoIn, "targets.json"));
    const truthDoc = readJson(join(fixRoot, "blank", "truth.json"));
    const outDir = join(root, "blank-on");
    const run = runTrack([
      "--in", join(isoIn, "input.mp4"),
      "--targets", join(isoIn, "targets.json"),
      "--motion", "similarity",
      "--camera", "auto",
      "--out", outDir,
    ]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(outDir, "motion-scene.json"));
    assert.equal(sceneDoc.camera.status, "unobservable");
    assert.equal(sceneDoc.camera.validFrames, 0);
    assert.ok(sceneDoc.frames.every((f) => f.camera.matrix === null));
    const ev = evaluateMotionSceneAgainstTruth(sceneDoc, truthDoc, { requireCameraCheck: true });
    assert.equal(ev.pass, true, `blank failed: ${JSON.stringify(ev.failReasons)}`);
  }
});

test("P4-5 synthetic regressions: pure pan, pure zoom, shot-cut reset, foreground-dominated, strong parallax", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate-p4-5-reg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const w = 360, h = 220, fps = 30;

  // 1. Pure pan (tx: 0 -> +45, ty: 0 -> -18)
  {
    const n = 45;
    const pixels = Buffer.alloc(w * h * 3 * n);
    const frames = [];
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const cam = [1, 0, 45 * u, 0, 1, -18 * u];
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      paintCameraBg(rgb, w, h, cam);
      paintCard(rgb, w, h, 150 + 45 * u, 110 - 18 * u);
      frames.push({
        frame: i, tMs: (i * 1000) / fps, camera: cam,
        objects: [{ id: "A", space: "world", visibility: "visible", local: { x: 150, y: 110, scale: 1, angleDeg: 0 }, screen: { x: 150 + 45 * u, y: 110 - 18 * u, scale: 1, angleDeg: 0 } }],
      });
    }
    const vid = join(root, "pan.mp4");
    const tgt = join(root, "pan-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "A", initFrame: 0, roi: [150 - 26, 110 - 18, 52, 36] }] });
    const out = join(root, "out-pan");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "auto", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const ev = evaluateMotionSceneAgainstTruth(readJson(join(out, "motion-scene.json")), { schema: "reanimate.motion-fixture.v1", scene: "pan", width: w, height: h, fps, frameCount: n, frames }, { requireCameraCheck: true });
    assert.equal(ev.pass, true, `pure pan failed: ${JSON.stringify(ev.failReasons)}`);
  }

  // 2. Pure zoom (scale: 1.0 -> 1.22 around center)
  {
    const n = 45;
    const pixels = Buffer.alloc(w * h * 3 * n);
    const frames = [];
    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const s = 1 + 0.22 * u;
      const cam = [s, 0, w * 0.5 * (1 - s), 0, s, h * 0.5 * (1 - s)];
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      paintCameraBg(rgb, w, h, cam);
      const sx = s * 140 + cam[2];
      const sy = s * 100 + cam[5];
      paintCard(rgb, w, h, sx, sy, s, 0);
      frames.push({
        frame: i, tMs: (i * 1000) / fps, camera: cam,
        objects: [{ id: "A", space: "world", visibility: "visible", local: { x: 140, y: 100, scale: 1, angleDeg: 0 }, screen: { x: sx, y: sy, scale: s, angleDeg: 0 } }],
      });
    }
    const vid = join(root, "zoom.mp4");
    const tgt = join(root, "zoom-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "A", initFrame: 0, roi: [140 - 26, 100 - 18, 52, 36] }] });
    const out = join(root, "out-zoom");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "auto", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const ev = evaluateMotionSceneAgainstTruth(readJson(join(out, "motion-scene.json")), { schema: "reanimate.motion-fixture.v1", scene: "zoom", width: w, height: h, fps, frameCount: n, frames }, { requireCameraCheck: true });
    assert.equal(ev.pass, true, `pure zoom failed: ${JSON.stringify(ev.failReasons)}`);
  }

  // 3. Shot-cut reset (camera pans in shot 0, hard cut at frame 20, camera resets cleanly to identity at frame 20!)
  {
    const n = 40;
    const pixels = Buffer.alloc(w * h * 3 * n);
    for (let i = 0; i < n; i++) {
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      if (i < 20) {
        const cam = [1, 0, 30 * (i / 19), 0, 1, 0];
        paintCameraBg(rgb, w, h, cam, [18, 30, 48]);
        paintCard(rgb, w, h, 140 + 30 * (i / 19), 110);
      } else {
        const cam = [1, 0, -24 * ((i - 20) / 19), 0, 1, 0];
        paintCameraBg(rgb, w, h, cam, [140, 110, 40]);
        paintCard(rgb, w, h, 200 - 24 * ((i - 20) / 19), 110, 1, 0, [14, 201, 193]);
      }
    }
    const vid = join(root, "cut.mp4");
    const tgt = join(root, "cut-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "A", initFrame: 0, roi: [140 - 26, 110 - 18, 52, 36] }] });
    const out = join(root, "out-cut");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "auto", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    assert.ok(sceneDoc.shots.length >= 2, `expected >= 2 shots, got ${sceneDoc.shots.length}`);
    const s1Start = sceneDoc.shots[1].startFrame;
    const camAtCut = sceneDoc.frames[s1Start].camera.matrix;
    assert.deepEqual(camAtCut, [1, 0, 0, 0, 1, 0], "camera MUST reset to identity at new shot start");
  }

  // 4. Foreground-dominated frame (target covers >75% of frame -> camera unobservable, foreground_dominated)
  {
    const n = 20;
    const pixels = Buffer.alloc(w * h * 3 * n);
    for (let i = 0; i < n; i++) {
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      paintCameraBg(rgb, w, h, [1, 0, 0, 0, 1, 0]);
    }
    const vid = join(root, "fgdom.mp4");
    const tgt = join(root, "fgdom-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "BIG", initFrame: 0, roi: [10, 10, w - 20, h - 20] }] });
    const out = join(root, "out-fgdom");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "auto", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    assert.equal(sceneDoc.camera.status, "unobservable", "foreground-dominated frame must NOT fabricate camera");
    assert.equal(sceneDoc.camera.validFrames, 0);
  }

  // 5. Strong parallax (top half moves +3 px/frame right, bottom half moves -3 px/frame left -> rejected!)
  {
    const n = 24;
    const pixels = Buffer.alloc(w * h * 3 * n);
    for (let i = 0; i < n; i++) {
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      const topHalf = Buffer.alloc(w * h * 3);
      const botHalf = Buffer.alloc(w * h * 3);
      paintCameraBg(topHalf, w, h, [1, 0, 3 * i, 0, 1, 0]);
      paintCameraBg(botHalf, w, h, [1, 0, -3 * i, 0, 1, 0]);
      const midByte = Math.floor(h / 2) * w * 3;
      topHalf.copy(rgb, 0, 0, midByte);
      botHalf.copy(rgb, midByte, midByte, w * h * 3);
      paintCard(rgb, w, h, 180, 110);
    }
    const vid = join(root, "parallax.mp4");
    const tgt = join(root, "parallax-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "P", initFrame: 0, roi: [180 - 26, 110 - 18, 52, 36] }] });
    const out = join(root, "out-parallax");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "auto", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    assert.equal(sceneDoc.camera.status, "unobservable", `strong opposing parallax must NOT report valid camera (validRatio=${sceneDoc.camera.validRatio})`);
  }
});
