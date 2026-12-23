// P4-3..P4-6 Real HyperFrames offline render + independent truth re-verification closed-loop suite.
// Runs locally where HyperFrames CLI is installed (not required in CI).
// Tests all 6 isolated fixtures (press, turn, camera, cross, mixed, blank), recolor separation,
// SELF-ONLY guard without --ref-motion, and Section 5.3 negative cases.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { readJson, SCRIPTS_DIR } from "./lib.ts";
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
const EXPORT_TS = join(SCRIPTS_DIR, "hyperframes-export.ts");
const FIXTURES_MJS = join(SCRIPTS_DIR, "p4-motion-fixtures.mjs");

test("P4-closedloop negative checks: deleted middle frames, duplicate timestamps, tail truncation, wrong ID, wrong turns", () => {
  const mkTruth = () => {
    const frames = [];
    for (let i = 0; i < 30; i++) {
      const u = i / 29;
      frames.push({
        frame: i,
        tMs: +(i * 1000 / 30).toFixed(3),
        camera: [1, 0, 0, 0, 1, 0],
        objects: [{ id: "A", space: "world", visibility: "visible", local: { x: 100 + 100 * u, y: 100, scale: 1, angleDeg: 400 * u }, screen: { x: 100 + 100 * u, y: 100, scale: 1, angleDeg: 400 * u } }],
      });
    }
    return { schema: "reanimate.motion-fixture.v1", scene: "neg", width: 480, height: 270, fps: 30, frameCount: 30, frames };
  };
  const mkScene = (truth) => ({
    schema: "reanimate.motion-scene.v1",
    frames: truth.frames.map((f) => ({ frame: f.frame, sourceTimeMs: f.tMs, localTimeMs: f.tMs, camera: { observable: true, matrix: f.camera } })),
    targets: {
      A: {
        id: "A",
        resolvedSpace: "world",
        pressAnalysis: { detected: false },
        observations: truth.frames.map((f) => ({
          frame: f.frame, sourceTimeMs: f.tMs, localTimeMs: f.tMs, id: "A", shotId: "shot-0", space: "world",
          status: "tracked", confidence: 0.99, reason: null, validity: { position: true, scale: true, angle: true },
          screen: { ...f.objects[0].screen }, local: { ...f.objects[0].local }, predicted: null,
        })),
      },
    },
  });

  const truth = mkTruth();
  const base = mkScene(truth);
  assert.equal(evaluateMotionSceneAgainstTruth(base, truth, { requireCameraCheck: true }).pass, true);

  // 1. Deleted middle frames (frames 10..15 deleted) -> MUST FAIL!
  const del = structuredClone(base);
  del.frames = del.frames.filter((f) => f.frame < 10 || f.frame > 15);
  del.targets.A.observations = del.targets.A.observations.filter((o) => o.frame < 10 || o.frame > 15);
  const rDel = evaluateMotionSceneAgainstTruth(del, truth);
  assert.equal(rDel.pass, false);
  assert.ok(rDel.timeline.missingGapFrames > 0);

  // 2. Duplicate timestamps -> MUST FAIL!
  const dup = structuredClone(base);
  dup.frames[5].sourceTimeMs = dup.frames[4].sourceTimeMs;
  const rDup = evaluateMotionSceneAgainstTruth(dup, truth);
  assert.equal(rDup.pass, false);
  assert.ok(rDup.timeline.duplicateTimestamps > 0);

  // 3. Tail truncation (last 6 frames dropped) -> MUST FAIL!
  const trunc = structuredClone(base);
  trunc.frames = trunc.frames.slice(0, 24);
  trunc.targets.A.observations = trunc.targets.A.observations.slice(0, 24);
  const rTrunc = evaluateMotionSceneAgainstTruth(trunc, truth);
  assert.equal(rTrunc.pass, false);
  assert.ok(rTrunc.timeline.truncatedTailFrames > 0);

  // 4. Wrong target ID ("WRONG" instead of "A") -> MUST FAIL!
  const wrongId = structuredClone(base);
  wrongId.targets = { WRONG: { ...wrongId.targets.A, id: "WRONG" } };
  const rWrongId = evaluateMotionSceneAgainstTruth(wrongId, truth);
  assert.equal(rWrongId.pass, false);
  assert.ok(rWrongId.failReasons.some((r) => /missing target A/i.test(r)));

  // 5. Wrong rotation turns (40 deg instead of 400 deg) -> MUST FAIL!
  const wrongTurns = structuredClone(base);
  for (let i = 0; i < wrongTurns.targets.A.observations.length; i++) {
    wrongTurns.targets.A.observations[i].screen.angleDeg = 40 * (i / 29);
  }
  const rTurns = evaluateMotionSceneAgainstTruth(wrongTurns, truth);
  assert.equal(rTurns.pass, false);
  assert.ok(rTurns.failReasons.some((r) => /angle/i.test(r)));
});

test("P4-closedloop REAL HyperFrames render + independent truth re-verification across all 6 fixtures + SELF-ONLY + check timeout", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate-p4-hf-loop-"));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
    } catch {}
  });

  const gen = spawnSync(process.execPath, [FIXTURES_MJS, root], { encoding: "utf8", timeout: 60000 });
  assert.equal(gen.status, 0, gen.stderr);
  const fixRoot = gen.stdout.trim().split(/\r?\n/).pop();

  const allSix = ["press", "turn", "camera", "cross", "mixed", "blank"];
  const projects = {};

  for (const scene of allSix) {
    const isoIn = join(root, `${scene}-in`);
    const analysisOut = join(root, `${scene}-analysis`);
    const projectOut = join(root, `${scene}-project`);
    const verifyOut = join(root, `${scene}-verify`);
    mkdirSync(isoIn, { recursive: true });
    copyFileSync(join(fixRoot, scene, "input.mp4"), join(isoIn, "input.mp4"));
    copyFileSync(join(fixRoot, scene, "targets.json"), join(isoIn, "targets.json"));

    // 1. Analyze isolated input (NO truth.json in isoIn!)
    const trk = spawnSync(
      BUN,
      [TRACK_TS, "--in", join(isoIn, "input.mp4"), "--targets", join(isoIn, "targets.json"), "--motion", "similarity", "--camera", "auto", "--out", analysisOut],
      { encoding: "utf8", timeout: 120000 }
    );
    assert.equal(trk.status, 0, `${scene} track failed: ${trk.stderr}`);

    // 2. Generate HyperFrames project
    const exp = spawnSync(
      BUN,
      [EXPORT_TS, "generate", "--motion-scene", join(analysisOut, "motion-scene.json"), "--out", projectOut],
      { encoding: "utf8", timeout: 60000 }
    );
    assert.equal(exp.status, 0, `${scene} generate failed: ${exp.stderr}`);
    projects[scene] = projectOut;

    // 3. Real HyperFrames check + render + re-track + independent truth scoring!
    const verifyArgs = [
      EXPORT_TS, "verify",
      "--project", projectOut,
      "--ref-motion", join(fixRoot, scene, "truth.json"),
      "--out", verifyOut,
      "--workers", "1",
    ];
    if (scene === "press") {
      // Also verify recolored proxy variant separates color change from motion pass!
      verifyArgs.push("--recolor-color", "#2563eb");
    }
    const ver = spawnSync(BUN, verifyArgs, { encoding: "utf8", timeout: 240000, maxBuffer: 32 << 20 });
    assert.equal(ver.status, 0, `${scene} verify failed:\n${ver.stderr}\n${ver.stdout}`);

    const repPath = join(verifyOut, "verification-report.json");
    const mdPath = join(verifyOut, "verification-report.md");
    assert.ok(existsSync(repPath) && existsSync(mdPath), `${scene} missing verification reports`);
    const rep = readJson(repPath);
    const v0 = rep.variants[0];

    assert.equal(rep.overallStatus, "completed", `${scene} overallStatus=${rep.overallStatus}`);
    assert.equal(v0.checkStatus, "passed", `${scene} checkStatus=${v0.checkStatus}`);
    assert.equal(v0.renderStatus, "rendered", `${scene} renderStatus=${v0.renderStatus}`);
    assert.equal(v0.motionSceneComparison.verificationMode, "independent-reference-match");
    assert.equal(v0.motionSceneComparison.rawObserved.pass, true, `${scene} rawObserved failed: ${JSON.stringify(v0.motionSceneComparison.rawObserved.failReasons)}`);
    assert.equal(v0.motionSceneComparison.fittedCurves.pass, true, `${scene} fittedCurves failed: ${JSON.stringify(v0.motionSceneComparison.fittedCurves.failReasons)}`);
    assert.equal(v0.motionSceneComparison.renderedRetrack.pass, true, `${scene} renderedRetrack failed: ${JSON.stringify(v0.motionSceneComparison.renderedRetrack.failReasons)}`);

    if (scene === "press") {
      assert.equal(rep.variants.length, 2, "press should include recolored variant");
      const vRec = rep.variants[1];
      assert.equal(vRec.variant, "recolored");
      assert.equal(vRec.motionSceneComparison.renderedRetrack.pass, true, `press recolored failed: ${JSON.stringify(vRec.motionSceneComparison.renderedRetrack.failReasons)}`);
    }
  }

  // 4. SELF-ONLY mode (no --ref-motion -> must NOT report reference PASS!)
  {
    const selfOut = join(root, "turn-self-only");
    const ver = spawnSync(
      BUN,
      [EXPORT_TS, "verify", "--project", projects.turn, "--out", selfOut, "--skip-check", "--workers", "1"],
      { encoding: "utf8", timeout: 180000, maxBuffer: 32 << 20 }
    );
    assert.equal(ver.status, 0, ver.stderr);
    const rep = readJson(join(selfOut, "verification-report.json"));
    const ms = rep.variants[0].motionSceneComparison;
    assert.equal(ms.verificationMode, "self-consistency-only");
    assert.equal(ms.referenceMatchStatus, "unverified_no_ref_motion");
    assert.equal(ms.passMotionScene, null);
    const md = readFileSync(join(selfOut, "verification-report.md"), "utf8");
    assert.match(md, /SELF-ONLY/);
  }

  // 5. Preflight check timeout + stale PASS overwrite guard on reused output dir!
  {
    const reuseOut = join(root, "press-verify"); // Reuses earlier PASS output dir!
    // Write a user file inside reuseOut to prove user files are never deleted
    writeFileSync(join(reuseOut, "user-note.txt"), "keep-me", "utf8");
    const verTo = spawnSync(
      BUN,
      [
        EXPORT_TS, "verify",
        "--project", projects.press,
        "--ref-motion", join(fixRoot, "press", "truth.json"),
        "--out", reuseOut,
        "--check-timeout-ms", "1",
        "--compare-mode", "preview",
      ],
      { encoding: "utf8", timeout: 60000 }
    );
    assert.equal(verTo.status, 0, verTo.stderr);
    const rep = readJson(join(reuseOut, "verification-report.json"));
    assert.equal(rep.overallStatus, "timeout_preflight");
    assert.equal(rep.isPreviewCompare, true);
    assert.equal(rep.formalPixelAcceptanceEligible, false);
    assert.equal(rep.variants[0].stages.check.status, "timeout");
    assert.equal(rep.variants[0].stages.render.status, "not_run");
    assert.equal(rep.variants[0].motionSceneComparison.passMotionScene, null);
    assert.equal(readFileSync(join(reuseOut, "user-note.txt"), "utf8"), "keep-me");
  }
});
