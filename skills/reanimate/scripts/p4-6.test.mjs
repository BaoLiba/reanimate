// P4-6 regression & counterexample test suite:
// multi-target 1-to-1 association, occlusion freeze & recovery (cross, mixed),
// evaluator counterexamples (ID swap, fake occlusion tracking, permanent loss, disabled camera, deleted bounce),
// plus synthetic regressions: similar-appearance crossing ambiguity, single target exit,
// long occlusion, false re-ID rejection, staggered target birth times, and hard shot cut.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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

test("P4-6 official isolated fixtures: cross & mixed pass, plus required evaluator counterexamples", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate-p4-6-fix-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const gen = spawnSync(process.execPath, [FIXTURES_MJS, root], { encoding: "utf8", timeout: 60000 });
  assert.equal(gen.status, 0, gen.stderr);
  const fixRoot = gen.stdout.trim().split(/\r?\n/).pop();

  // 1. cross fixture (A hidden behind post frames 40..49, B passes in front)
  {
    const isoIn = join(root, "cross-in");
    const outDir = join(root, "cross-out");
    mkdirSync(isoIn, { recursive: true });
    copyFileSync(join(fixRoot, "cross", "input.mp4"), join(isoIn, "input.mp4"));
    copyFileSync(join(fixRoot, "cross", "targets.json"), join(isoIn, "targets.json"));
    const truthDoc = readJson(join(fixRoot, "cross", "truth.json"));

    const run = runTrack([
      "--in", join(isoIn, "input.mp4"),
      "--targets", join(isoIn, "targets.json"),
      "--motion", "similarity",
      "--camera", "auto",
      "--out", outDir,
    ]);
    assert.equal(run.status, 0, run.stderr);

    const sceneDoc = readJson(join(outDir, "motion-scene.json"));
    const ev = evaluateMotionSceneAgainstTruth(sceneDoc, truthDoc, { requireCameraCheck: true });
    assert.equal(ev.pass, true, `cross failed truth evaluation: ${JSON.stringify(ev.failReasons)}`);

    // Strict P4-6 assertions on cross
    assert.equal(ev.targets.A.coverage.hiddenTrackedFrames, 0, "A must NEVER report tracked on hidden frames 40..49");
    assert.ok(ev.targets.A.coverage.fullClip <= 80 / 90 + 1e-6, "A full-clip observed coverage must not exceed 80/90");
    assert.ok(ev.targets.A.coverage.visible >= 0.95, `A visible coverage ${ev.targets.A.coverage.visible} < 0.95`);
    assert.equal(ev.targets.A.occlusion.idSwitchSuspectedFrames, 0);
    assert.equal(ev.targets.A.occlusion.recovered, true);
    assert.ok(ev.targets.A.occlusion.recoveryLagFrames <= 3, `recovery lag ${ev.targets.A.occlusion.recoveryLagFrames} > 3`);
    assert.ok(ev.targets.B.coverage.visible >= 0.98, `B must stay continuously visible (${ev.targets.B.coverage.visible})`);

    // Counterexample 1: swapping IDs A <-> B MUST FAIL!
    const swapped = structuredClone(sceneDoc);
    const tmpA = swapped.targets.A;
    swapped.targets.A = swapped.targets.B;
    swapped.targets.B = tmpA;
    const evSwap = evaluateMotionSceneAgainstTruth(swapped, truthDoc);
    assert.equal(evSwap.pass, false, "swapping IDs A <-> B must FAIL");
    assert.ok(evSwap.targets.A.occlusion.idSwitchSuspectedFrames > 0 || !evSwap.targets.A.pass);

    // Counterexample 2: fabricating tracked observations during hidden frames 40..49 MUST FAIL!
    const fakeOccl = structuredClone(sceneDoc);
    for (let f = 40; f <= 49; f++) {
      fakeOccl.targets.A.observations[f].status = "tracked";
      fakeOccl.targets.A.observations[f].screen = { x: 62 + 4 * f, y: 135, scale: 1, angleDeg: 0 };
    }
    const evFakeOccl = evaluateMotionSceneAgainstTruth(fakeOccl, truthDoc);
    assert.equal(evFakeOccl.pass, false, "fabricating tracked frames during occlusion MUST FAIL");
    assert.ok(evFakeOccl.failReasons.some((r) => /hidden frames/i.test(r)));

    // Counterexample 3: permanently losing A after frame 40 MUST FAIL!
    const permLost = structuredClone(sceneDoc);
    for (let f = 40; f < 90; f++) {
      permLost.targets.A.observations[f].status = "unknown";
      permLost.targets.A.observations[f].screen = null;
    }
    const evLost = evaluateMotionSceneAgainstTruth(permLost, truthDoc);
    assert.equal(evLost.pass, false, "permanent loss of A after occlusion MUST FAIL");
    assert.ok(evLost.failReasons.some((r) => /never recovered/i.test(r)));
  }

  // 2. mixed fixture: all 3 targets + camera + HUD bounce PASS, and each ablation FAILS evaluator!
  {
    const isoIn = join(root, "mixed-in");
    const outDir = join(root, "mixed-out");
    mkdirSync(isoIn, { recursive: true });
    copyFileSync(join(fixRoot, "mixed", "input.mp4"), join(isoIn, "input.mp4"));
    copyFileSync(join(fixRoot, "mixed", "targets.json"), join(isoIn, "targets.json"));
    const truthDoc = readJson(join(fixRoot, "mixed", "truth.json"));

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
    assert.equal(ev.targets.A.pass, true);
    assert.equal(ev.targets.B.pass, true);
    assert.equal(ev.targets.H.pass, true);

    // Ablation A: disable camera compensation -> MUST FAIL!
    const noCam = structuredClone(sceneDoc);
    for (const f of noCam.frames) f.camera = { observable: false, matrix: null };
    assert.equal(evaluateMotionSceneAgainstTruth(noCam, truthDoc, { requireCameraCheck: true, requireBounceCheck: true }).pass, false);

    // Ablation B: swap IDs A <-> B -> MUST FAIL!
    const swapAB = structuredClone(sceneDoc);
    [swapAB.targets.A, swapAB.targets.B] = [swapAB.targets.B, swapAB.targets.A];
    assert.equal(evaluateMotionSceneAgainstTruth(swapAB, truthDoc, { requireCameraCheck: true, requireBounceCheck: true }).pass, false);

    // Ablation C: delete HUD bounce overshoot -> MUST FAIL!
    const noBounce = structuredClone(sceneDoc);
    noBounce.targets.H.curves.scale.sampled = noBounce.targets.H.curves.scale.sampled.map((p) => ({
      ...p,
      value: Math.min(1.0, p.value),
    }));
    assert.equal(evaluateMotionSceneAgainstTruth(noBounce, truthDoc, { requireCameraCheck: true, requireBounceCheck: true }).pass, false);
  }
});

test("P4-6 synthetic regressions: similar-appearance crossing ambiguity, single target exit, long occlusion, false re-ID, staggered birth, hard cut", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate-p4-6-reg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const w = 420, h = 220, fps = 30;

  // 1. Visually identical appearance crossing -> MUST report identity_ambiguous (never fabricate confident recovery!)
  {
    const n = 50;
    const pixels = Buffer.alloc(w * h * 3 * n);
    for (let i = 0; i < n; i++) {
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      paintTexturedBg(rgb, w, h);
      // Two IDENTICAL orange cards crossing head-on at frame 24
      paintCard(rgb, w, h, 80 + 5.2 * i, 110, 1, 0, [245, 147, 34]);
      paintCard(rgb, w, h, 340 - 5.2 * i, 110, 1, 0, [245, 147, 34]);
    }
    const vid = join(root, "ident-cross.mp4");
    const tgt = join(root, "ident-cross-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, {
      schema: "reanimate.targets.v1",
      targets: [
        { id: "X1", initFrame: 0, roi: [80 - 26, 110 - 18, 52, 36] },
        { id: "X2", initFrame: 0, roi: [340 - 26, 110 - 18, 52, 36] },
      ],
    });
    const out = join(root, "out-ident");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "off", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    const ambX1 = sceneDoc.targets.X1.observations.filter((o) => o.reason === "identity_ambiguous").length;
    const ambX2 = sceneDoc.targets.X2.observations.filter((o) => o.reason === "identity_ambiguous").length;
    assert.ok(ambX1 > 0 && ambX2 > 0, `visually identical crossing must flag identity_ambiguous (got X1=${ambX1}, X2=${ambX2})`);
  }

  // 2. Single target exits frame while second target stays visible + distractor color appears (tests exit & false re-ID!)
  {
    const n = 50;
    const pixels = Buffer.alloc(w * h * 3 * n);
    for (let i = 0; i < n; i++) {
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      paintTexturedBg(rgb, w, h);
      // Target A exits right edge around frame 20
      const ax = 260 + 9 * i;
      if (ax < w + 40) paintCard(rgb, w, h, ax, 80, 1, 0, [245, 147, 34]);
      // Target B stays clearly visible
      paintCard(rgb, w, h, 100 + 2 * i, 160, 1, 0, [14, 201, 193]);
      // After A exits (frame >= 26), a purple distractor appears on the left -> A MUST NOT false re-ID onto it!
      if (i >= 26) paintCard(rgb, w, h, 120, 75, 1, 0, [193, 121, 242]);
    }
    const vid = join(root, "exit-reid.mp4");
    const tgt = join(root, "exit-reid-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, {
      schema: "reanimate.targets.v1",
      targets: [
        { id: "A", initFrame: 0, roi: [260 - 26, 80 - 18, 52, 36] },
        { id: "B", initFrame: 0, roi: [100 - 26, 160 - 18, 52, 36] },
      ],
    });
    const out = join(root, "out-exit");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "off", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    const aAfterExit = sceneDoc.targets.A.observations.filter((o) => o.frame >= 26 && o.status === "tracked").length;
    assert.equal(aAfterExit, 0, `exited target A must NOT false re-ID onto distractor (tracked ${aAfterExit} frames after exit)`);
    assert.ok(sceneDoc.targets.B.summary.activeShotCoverage >= 0.95);
  }

  // 3. Long occlusion (24 consecutive fully hidden frames behind wide post) -> recovers within <= 3 frames!
  {
    const n = 90;
    const pixels = Buffer.alloc(w * h * 3 * n);
    const frames = [];
    for (let i = 0; i < n; i++) {
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      paintTexturedBg(rgb, w, h);
      const ax = 48 + 3.6 * i;
      paintCard(rgb, w, h, ax, 110, 1, 0, [245, 147, 34]);
      // Wide opaque post x=130..270 (width 140 -> A completely hidden when [ax-26, ax+26] inside [130, 270] => ax in [156, 244] => frames 30..54!)
      for (let y = 50; y < 170; y++) rgb.fill(105, (y * w + 130) * 3, (y * w + 270) * 3);
      const vis = ax - 26 >= 130 && ax + 26 <= 270 ? "hidden" : ax + 26 <= 130 || ax - 26 >= 270 ? "visible" : "partial";
      frames.push({
        frame: i, tMs: (i * 1000) / fps, camera: [1, 0, 0, 0, 1, 0],
        objects: [{ id: "L", space: "world", visibility: vis, local: { x: ax, y: 110, scale: 1, angleDeg: 0 }, screen: { x: ax, y: 110, scale: 1, angleDeg: 0 } }],
      });
    }
    const vid = join(root, "long-occl.mp4");
    const tgt = join(root, "long-occl-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, { schema: "reanimate.targets.v1", targets: [{ id: "L", initFrame: 0, roi: [48 - 26, 110 - 18, 52, 36] }] });
    const out = join(root, "out-long");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "off", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const ev = evaluateMotionSceneAgainstTruth(
      readJson(join(out, "motion-scene.json")),
      { schema: "reanimate.motion-fixture.v1", scene: "long-occl", width: w, height: h, fps, frameCount: n, frames }
    );
    assert.equal(ev.pass, true, `long occlusion failed: ${JSON.stringify(ev.failReasons)}`);
    assert.equal(ev.targets.L.coverage.hiddenTrackedFrames, 0);
    assert.ok(ev.targets.L.occlusion.recoveryLagFrames <= 3);
  }

  // 4. Staggered target birth times (A born at frame 0, B appears at frame 20) + hard cut at frame 45
  {
    const n = 65;
    const pixels = Buffer.alloc(w * h * 3 * n);
    for (let i = 0; i < n; i++) {
      const rgb = pixels.subarray(i * w * h * 3, (i + 1) * w * h * 3);
      if (i < 45) {
        paintTexturedBg(rgb, w, h, [18, 30, 48]);
        paintCard(rgb, w, h, 80 + 3 * i, 70, 1, 0, [245, 147, 34]);
        if (i >= 20) {
          paintCard(rgb, w, h, 320 - 3 * (i - 20), 155, 1, 0, [14, 201, 193]);
        }
      } else {
        // Hard cut to bright warm scene (shot 1)
        rgb.fill(230);
      }
    }
    const vid = join(root, "birth-cut.mp4");
    const tgt = join(root, "birth-cut-targets.json");
    encodeRgbVideo(vid, w, h, fps, pixels);
    writeJson(tgt, {
      schema: "reanimate.targets.v1",
      targets: [
        { id: "A", initFrame: 0, roi: [80 - 26, 70 - 18, 52, 36] },
        { id: "B", initFrame: 20, roi: [320 - 26, 155 - 18, 52, 36] },
      ],
    });
    const out = join(root, "out-birth");
    const run = runTrack(["--in", vid, "--targets", tgt, "--motion", "similarity", "--camera", "off", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const sceneDoc = readJson(join(out, "motion-scene.json"));
    assert.ok(sceneDoc.shots.length >= 2, `expected hard cut shot split, got ${sceneDoc.shots.length}`);
    // B must NOT be tracked before frame 20 (target_not_appeared)
    const bBeforeBirth = sceneDoc.targets.B.observations.filter((o) => o.frame < 20 && o.status === "tracked").length;
    assert.equal(bBeforeBirth, 0, `target B must not be tracked before birth frame 20 (got ${bBeforeBirth})`);
    const bAfterBirth = sceneDoc.targets.B.observations.filter((o) => o.frame >= 20 && o.frame < 45 && o.status === "tracked").length;
    assert.ok(bAfterBirth >= 24, `target B after birth tracked ${bAfterBirth}/25`);
    // Both A and B must be shot_outside after hard cut (frame >= 45)
    const aAfterCut = sceneDoc.targets.A.observations.filter((o) => o.frame >= 45 && o.status !== "shot_outside").length;
    const bAfterCut = sceneDoc.targets.B.observations.filter((o) => o.frame >= 45 && o.status !== "shot_outside").length;
    assert.equal(aAfterCut, 0, "A must not be inherited across hard shot cut");
    assert.equal(bAfterCut, 0, "B must not be inherited across hard shot cut");
  }
});
