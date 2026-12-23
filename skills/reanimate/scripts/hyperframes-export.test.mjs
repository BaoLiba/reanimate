import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { mapEasingToGsap } from "./hyperframes-export.ts";

// P2 local HyperFrames tests:
// 1. Existing manual-parameter test + self-consistency-only mode check (without --ref-track)
// 2. Complete 8-case FULLY AUTOMATIC closed-loop verification suite (no manual --start-ms / --motion-duration-ms / --ease):
//    (1) Linear, (2) Ease-in, (3) Ease-out, (4) Ease-in-out, (5) Recolored same motion,
//    (6) Same start/end/distance but wrong curve (quadratic ease-in vs linear counterexample -> MUST FAIL),
//    (7) 120ms delayed rebuild (-> MUST FAIL raw timing & trajectory, while auto-align reports +3 separately),
//    (8) Tracking interruption/occlusion (-> unknown/null & coverage FAIL).
//
// Run with: node --test skills/reanimate/scripts/hyperframes-export.test.mjs

const SCRIPTS_DIR = import.meta.dirname;
const REPO_ROOT = resolve(SCRIPTS_DIR, "..", "..", "..");
const FIXTURES_DIR = join(REPO_ROOT, "docs", "fixtures");
const HF_OVERRIDE = process.env.REANIMATE_HYPERFRAMES_BIN || undefined;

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

function runBunAsync(script, args, timeout = 240000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(BUN, [join(SCRIPTS_DIR, script), ...args], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timeout running ${script}`));
    }, timeout);
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
  });
}

function startFixtureServer() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      const pathname = new URL(req.url, "http://127.0.0.1").pathname.replace(/^\/+/, "");
      const file = join(FIXTURES_DIR, pathname);
      if (!file.startsWith(FIXTURES_DIR) || !existsSync(file)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(file));
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function safeCleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}

function hfArgs() {
  return HF_OVERRIDE ? ["--hyperframes", HF_OVERRIDE] : [];
}

test("P2 unit: mapEasingToGsap maps common curves cleanly", () => {
  assert.equal(mapEasingToGsap("linear"), "none");
  assert.equal(mapEasingToGsap("easeInQuad"), "power1.in");
  assert.equal(mapEasingToGsap("easeOutQuad"), "power1.out");
  assert.equal(mapEasingToGsap("easeInOutQuad"), "power1.inOut");
  assert.equal(mapEasingToGsap("cubic-bezier(0.16,1,0.3,1) easeOutExpo"), "expo.out");
  assert.equal(mapEasingToGsap("cubic-bezier(0.33,1,0.68,1) easeOutCubic"), "power2.out");
  assert.equal(mapEasingToGsap("cubic-bezier(0.34,1.56,0.64,1) easeOutBack"), "back.out(1.7)");
});

test("P2 manual-params + self-consistency-only mode: generate, render locally, verify original + recolored + no-ref-track guard", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate p2 manual "));
  t.after(() => safeCleanup(root));

  const refDir = join(root, "ref");
  const cap = await runBunAsync("capture.ts", [
    "--url", join(FIXTURES_DIR, "motion.html"),
    "--out", refDir, "--viewport", "320x180", "--clock", "virtual",
    "--fps", "25", "--duration", "1200", "--track", "#dot",
  ]);
  assert.equal(cap.status, 0, `capture failed: ${cap.stderr}`);

  const trkDir = join(root, "p1-tracked");
  const trk = await runBunAsync("track-video.ts", [
    "--in", join(refDir, "video.mp4"), "--roi", "20,70,40,40",
    "--out", trkDir, "--selector", "#dot", "--prop", "x",
  ]);
  assert.equal(trk.status, 0, `track-video failed: ${trk.stderr}`);

  const projDir = join(root, "hf-project");
  const gen = await runBunAsync("hyperframes-export.ts", [
    "generate", "--out", projDir, "--video-track", join(trkDir, "video-track.json"),
    "--start-ms", "200", "--motion-duration-ms", "600",
    "--source-note", "Manual override test: P1 video-track.json + explicit 200-800ms linear",
  ]);
  assert.equal(gen.status, 0, `generate failed: ${gen.stderr}\n${gen.stdout}`);
  const manifest = JSON.parse(readFileSync(join(projDir, "motion-manifest.json"), "utf8"));
  assert.equal(manifest.provenance.mode, "manual-override");

  // 1. Verify WITH --ref-track (reference-trajectory-match mode) + recolor
  const verDir = join(root, "hf-verify");
  const ver = await runBunAsync("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", join(refDir, "frames"),
    "--ref-track", join(refDir, "track.json"), "--out", verDir,
    "--recolor-color", "#2563eb", "--recolor-bg", "#f8fafc", "--workers", "1",
    ...hfArgs(),
  ]);
  assert.equal(ver.status, 0, `verify failed: ${ver.stderr}\n${ver.stdout}`);

  const report = JSON.parse(readFileSync(join(verDir, "verification-report.json"), "utf8"));
  const orig = report.variants[0];
  const recolor = report.variants[1];

  assert.equal(orig.checkStatus, "passed");
  assert.equal(orig.checkPassed, true);
  assert.equal(orig.trajectoryComparison.verificationMode, "reference-trajectory-match");
  assert.equal(orig.pixelComparison.rawOffset0.passPixels, true);
  assert.equal(orig.pixelComparison.rawOffset0.passTiming, true);
  assert.equal(orig.trajectoryComparison.passTrajectory, true, JSON.stringify(orig.trajectoryComparison.failReasons));
  assert.ok(orig.trajectoryComparison.referenceComparison.validCoverage >= 0.95);

  assert.equal(recolor.checkStatus, "skipped");
  assert.equal(recolor.checkPassed, null, "skipped check on recolored variant must NOT report checkPassed=true");
  assert.equal(recolor.pixelComparison.rawOffset0.passPixels, false);
  assert.ok(recolor.pixelComparison.rawOffset0.meanMismatch > 0.9);
  assert.equal(recolor.trajectoryComparison.passTrajectory, true, JSON.stringify(recolor.trajectoryComparison.failReasons));

  const mdReport = readFileSync(join(verDir, "verification-report.md"), "utf8");
  assert.match(mdReport, /\| original \| PASSED \|/);
  assert.match(mdReport, /\| recolored \| SKIPPED \|/);

  // 2. Verify WITHOUT --ref-track and WITH --skip-check:
  //    MUST report self-consistency-only AND checkStatus="skipped" (checkPassed=null, NEVER true!)
  const selfDir = join(root, "hf-verify-self");
  const selfVer = await runBunAsync("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", join(refDir, "frames"),
    "--out", selfDir, "--skip-check", "--workers", "1",
    ...hfArgs(),
  ]);
  assert.equal(selfVer.status, 0, selfVer.stderr);
  const selfRep = JSON.parse(readFileSync(join(selfDir, "verification-report.json"), "utf8"));
  assert.equal(selfRep.variants[0].checkStatus, "skipped");
  assert.equal(selfRep.variants[0].checkPassed, null, "--skip-check must NEVER report checkPassed=true");
  const selfMd = readFileSync(join(selfDir, "verification-report.md"), "utf8");
  assert.match(selfMd, /\| original \| SKIPPED \|/);
  const selfTrk = selfRep.variants[0].trajectoryComparison;
  assert.equal(selfTrk.verificationMode, "self-consistency-only");
  assert.equal(selfTrk.referenceMatchStatus, "unverified_no_ref_track");
  assert.equal(selfTrk.passReferenceMatch, null);
  assert.equal(selfTrk.passTrajectory, null);
  assert.equal(selfTrk.passSelfConsistency, true);
});

test("P2 automatic closed-loop (8 cases): linear, ease-in, ease-out, ease-in-out, recolor, wrong-curve counterexample, 120ms delay, tracking break", async (t) => {
  const { server, baseUrl } = await startFixtureServer();
  const root = mkdtempSync(join(tmpdir(), "reanimate p2 auto8 "));
  t.after(() => {
    server.close();
    safeCleanup(root);
  });

  const summary = {};

  async function captureAndTrack(name, query) {
    const refDir = join(root, `ref-${name}`);
    const cap = await runBunAsync("capture.ts", [
      "--url", `${baseUrl}/motion-curves.html?${query}`,
      "--out", refDir, "--viewport", "320x180", "--clock", "virtual",
      "--fps", "25", "--duration", "1200", "--track", "#dot",
    ]);
    assert.equal(cap.status, 0, `capture ${name} failed: ${cap.stderr}`);

    const trkDir = join(root, `trk-${name}`);
    const trk = await runBunAsync("track-video.ts", [
      "--in", join(refDir, "video.mp4"), "--roi", "20,70,40,40",
      "--out", trkDir, "--selector", "#dot", "--prop", "x",
    ]);
    assert.equal(trk.status, 0, `track ${name} failed: ${trk.stderr}`);
    return { refDir, trkDir };
  }

  // Cases 1-4: Fully automatic closed-loop (ZERO manual --start-ms / --motion-duration-ms / --ease!)
  // Case 5 (recolor) runs automatically alongside Case 1 (linear)
  const autoCurves = [
    ["linear", "curve=linear&delay=200&duration=600", "linear", true],
    ["ease-in", "curve=ease-in&delay=200&duration=600", "ease-in", false],
    ["ease-out", "curve=ease-out&delay=200&duration=600", "ease-out", false],
    ["ease-in-out", "curve=ease-in-out&delay=200&duration=600", "ease-in-out", false],
  ];

  const refFixtures = {};
  for (const [name, query, expectedFamily, withRecolor] of autoCurves) {
    const { refDir, trkDir } = await captureAndTrack(name, query);
    refFixtures[name] = { refDir, trkDir };

    const projDir = join(root, `proj-${name}`);
    // Strictly NO --start-ms, NO --motion-duration-ms, NO --ease!
    const gen = await runBunAsync("hyperframes-export.ts", [
      "generate", "--out", projDir,
      "--video-track", join(trkDir, "video-track.json"),
      "--source-note", `Fully automatic closed-loop from ${name} reference video`,
    ]);
    assert.equal(gen.status, 0, `auto generate ${name} failed: ${gen.stderr}`);
    const manifest = JSON.parse(readFileSync(join(projDir, "motion-manifest.json"), "utf8"));
    assert.equal(manifest.provenance.mode, "automatic", `${name} must be strictly automatic`);
    assert.equal(manifest.provenance.overrides.length, 0, `${name} must have zero manual overrides`);

    const verDir = join(root, `ver-${name}`);
    const verArgs = [
      "verify", "--project", projDir,
      "--ref-frames", join(refDir, "frames"),
      "--ref-track", join(refDir, "track.json"),
      "--out", verDir, "--workers", "1",
      ...hfArgs(),
    ];
    if (withRecolor) verArgs.push("--recolor-color", "#2563eb", "--recolor-bg", "#f8fafc");
    const ver = await runBunAsync("hyperframes-export.ts", verArgs);
    assert.equal(ver.status, 0, `auto verify ${name} failed: ${ver.stderr}`);

    const rep = JSON.parse(readFileSync(join(verDir, "verification-report.json"), "utf8"));
    const orig = rep.variants[0];
    const rc = orig.trajectoryComparison.referenceComparison;
    assert.equal(orig.trajectoryComparison.passTrajectory, true, `${name} auto closed-loop failed: ${JSON.stringify(rc.failReasons)}`);
    assert.equal(rc.easing.reference.family, expectedFamily);
    assert.equal(rc.easing.clone.family, expectedFamily);
    assert.equal(rc.easing.familyMatch, true);
    assert.ok(rc.validCoverage >= 0.95);
    summary[name] = {
      pass: orig.trajectoryComparison.passTrajectory,
      autoFitted: manifest.motion,
      xMeanPx: rc.x.meanAbsDiffPx,
      xMaxPx: rc.x.maxAbsDiffPx,
      xNrmse: rc.x.normalizedRmse,
      yMaxPx: rc.y.maxAbsDiffPx,
      coverage: rc.validCoverage,
      easing: `${rc.easing.reference.family} -> ${rc.easing.clone.family}`,
    };

    if (withRecolor) {
      const rec = rep.variants[1];
      const recRc = rec.trajectoryComparison.referenceComparison;
      assert.equal(rec.pixelComparison.rawOffset0.passPixels, false, "Case 5 recolor pixel check must fail");
      assert.ok(rec.pixelComparison.rawOffset0.meanMismatch > 0.9);
      assert.equal(rec.trajectoryComparison.passTrajectory, true, `Case 5 recolor trajectory must pass: ${JSON.stringify(recRc.failReasons)}`);
      summary["recolor"] = {
        pixelMismatch: rec.pixelComparison.rawOffset0.meanMismatch,
        passPixels: rec.pixelComparison.rawOffset0.passPixels,
        passTrajectory: rec.trajectoryComparison.passTrajectory,
        xMeanPx: recRc.x.meanAbsDiffPx,
        xMaxPx: recRc.x.maxAbsDiffPx,
        xNrmse: recRc.x.normalizedRmse,
      };
    }
  }

  // Case 6 (Mandatory P0-B02 counterexample with real HyperFrames render):
  // Reference = quadratic ease-in (240px, 200-800ms); Rebuild = linear (240px, 200-800ms) -> MUST FAIL trajectory!
  {
    const easeInRef = refFixtures["ease-in"].refDir;
    const wrongProj = join(root, "proj-wrong-curve");
    const genWrong = await runBunAsync("hyperframes-export.ts", [
      "generate", "--out", wrongProj,
      "--width", "320", "--height", "180", "--fps", "25", "--duration-ms", "1240",
      "--start-ms", "200", "--motion-duration-ms", "600", "--dx", "240", "--dy", "0", "--ease", "linear",
      "--source-note", "Counterexample: linear rebuild against quadratic ease-in reference",
    ]);
    assert.equal(genWrong.status, 0, genWrong.stderr);
    const verWrongDir = join(root, "ver-wrong-curve");
    const verWrong = await runBunAsync("hyperframes-export.ts", [
      "verify", "--project", wrongProj,
      "--ref-frames", join(easeInRef, "frames"),
      "--ref-track", join(easeInRef, "track.json"),
      "--out", verWrongDir, "--workers", "1",
      ...hfArgs(),
    ]);
    assert.equal(verWrong.status, 0, verWrong.stderr);
    const repWrong = JSON.parse(readFileSync(join(verWrongDir, "verification-report.json"), "utf8"));
    const trkWrong = repWrong.variants[0].trajectoryComparison;
    const rcWrong = trkWrong.referenceComparison;
    assert.equal(trkWrong.passTrajectory, false, "Case 6 counterexample (ease-in vs linear) MUST FAIL trajectory");
    assert.equal(rcWrong.easing.reference.family, "ease-in");
    assert.equal(rcWrong.easing.clone.family, "linear");
    assert.equal(rcWrong.easing.familyMatch, false);
    assert.ok(rcWrong.x.maxAbsDiffPx > 24, `expected maxAbsDiff > 24px (10% of 240), got ${rcWrong.x.maxAbsDiffPx}`);
    assert.ok(rcWrong.x.normalizedRmse > 0.05, `expected nRMSE > 0.05, got ${rcWrong.x.normalizedRmse}`);
    summary["wrong-curve-counterexample"] = {
      passTrajectory: trkWrong.passTrajectory,
      xMeanPx: rcWrong.x.meanAbsDiffPx,
      xMaxPx: rcWrong.x.maxAbsDiffPx,
      xNrmse: rcWrong.x.normalizedRmse,
      easing: `${rcWrong.easing.reference.family} -> ${rcWrong.easing.clone.family}`,
      failReasons: rcWrong.failReasons,
    };
  }

  // Case 7 (120ms Delay with real HyperFrames render):
  // Reference = linear starting at 200ms; Rebuild = linear starting at 320ms (+120ms delay)
  // -> raw offset=0 timing MUST FAIL, unshifted trajectory MUST FAIL, while autoAligned reports offset=+3 separately!
  {
    const linRef = refFixtures["linear"].refDir;
    const lateProj = join(root, "proj-late-120ms");
    const genLate = await runBunAsync("hyperframes-export.ts", [
      "generate", "--out", lateProj,
      "--width", "320", "--height", "180", "--fps", "25", "--duration-ms", "1240",
      "--start-ms", "320", "--motion-duration-ms", "600", "--dx", "240", "--dy", "0", "--ease", "linear",
      "--source-note", "120ms delayed rebuild against 200ms linear reference",
    ]);
    assert.equal(genLate.status, 0, genLate.stderr);
    const verLateDir = join(root, "ver-late-120ms");
    const verLate = await runBunAsync("hyperframes-export.ts", [
      "verify", "--project", lateProj,
      "--ref-frames", join(linRef, "frames"),
      "--ref-track", join(linRef, "track.json"),
      "--out", verLateDir, "--workers", "1",
      ...hfArgs(),
    ]);
    assert.equal(verLate.status, 0, verLate.stderr);
    const repLate = JSON.parse(readFileSync(join(verLateDir, "verification-report.json"), "utf8"));
    const vLate = repLate.variants[0];
    assert.equal(vLate.pixelComparison.rawOffset0.passTiming, false, "Case 7 raw offset=0 timing MUST FAIL");
    assert.ok(vLate.pixelComparison.rawOffset0.timingErrorS.startS >= 0.08, `expected >=0.08s raw delay, got ${vLate.pixelComparison.rawOffset0.timingErrorS.startS}`);
    assert.ok(Math.abs(vLate.pixelComparison.autoAligned.offset - 3) <= 1, `expected auto-align offset ~+3, got ${vLate.pixelComparison.autoAligned.offset}`);
    assert.equal(vLate.trajectoryComparison.passTrajectory, false, "Case 7 unshifted trajectory MUST FAIL on 120ms delay");
    summary["delay-120ms"] = {
      rawStartErrS: vLate.pixelComparison.rawOffset0.timingErrorS.startS,
      rawPassTiming: vLate.pixelComparison.rawOffset0.passTiming,
      autoOffset: vLate.pixelComparison.autoAligned.offset,
      passTrajectory: vLate.trajectoryComparison.passTrajectory,
      xMeanPx: vLate.trajectoryComparison.referenceComparison.x.meanAbsDiffPx,
      xMaxPx: vLate.trajectoryComparison.referenceComparison.x.maxAbsDiffPx,
    };
  }

  // Case 8 (Tracking Interruption / Occlusion):
  // Reference video has 6 occluded frames (~19% loss). Tracker marks unknown/null, coverage < 95% -> verifier MUST FAIL!
  {
    const { refDir: occRefDir, trkDir: occTrkDir } = await captureAndTrack("occluded", "curve=linear&delay=200&duration=600&occlude=1");
    const occVt = JSON.parse(readFileSync(join(occTrkDir, "video-track.json"), "utf8"));
    assert.ok(occVt.summary.unknownFrames >= 5, `expected >=5 occluded unknown frames, got ${occVt.summary.unknownFrames}`);
    for (const o of occVt.observations) {
      if (o.status === "unknown") {
        assert.equal(o.x, null, "unknown frame x must be null, never 0");
        assert.equal(o.y, null, "unknown frame y must be null, never 0");
      }
    }
    // Verify HyperFrames rebuild against occluded video's tracked reference (which has null gaps -> coverage < 95% -> FAIL!)
    const occProj = join(root, "proj-occluded");
    const genOcc = await runBunAsync("hyperframes-export.ts", [
      "generate", "--out", occProj, "--video-track", join(occTrkDir, "video-track.json"),
      "--source-note", "Auto rebuild from occluded video with tracking break",
    ]);
    assert.equal(genOcc.status, 0, genOcc.stderr);
    const verOccDir = join(root, "ver-occluded");
    const verOcc = await runBunAsync("hyperframes-export.ts", [
      "verify", "--project", occProj,
      "--ref-frames", join(occRefDir, "frames"),
      "--ref-track", join(occTrkDir, "track.json"),
      "--out", verOccDir, "--workers", "1",
      ...hfArgs(),
    ]);
    assert.equal(verOcc.status, 0, verOcc.stderr);
    const repOcc = JSON.parse(readFileSync(join(verOccDir, "verification-report.json"), "utf8"));
    const rcOcc = repOcc.variants[0].trajectoryComparison.referenceComparison;
    assert.equal(rcOcc.passCoverage, false, `Case 8 coverage must fail (<95%), got ${rcOcc.validCoverage}`);
    assert.equal(repOcc.variants[0].trajectoryComparison.passTrajectory, false, "Case 8 tracking break MUST FAIL trajectory");
    summary["tracking-break"] = {
      unknownFrames: occVt.summary.unknownFrames,
      validCoverage: rcOcc.validCoverage,
      passCoverage: rcOcc.passCoverage,
      passTrajectory: repOcc.variants[0].trajectoryComparison.passTrajectory,
    };
  }

  // Emit structured summary to stderr/stdout for evidence capture when REANIMATE_PRINT_SUMMARY=1
  if (process.env.REANIMATE_PRINT_SUMMARY === "1") {
    console.log("P2_AUTO8_SUMMARY=" + JSON.stringify(summary, null, 2));
  }
});

test("P2 preflight-failed report consistency: first failure writes failed/unverified report, and reused output dir overwrites stale PASS without deleting user files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate p2 preflight-fail "));
  t.after(() => safeCleanup(root));

  // Prepare reference frames + track
  const refDir = join(root, "ref");
  const cap = await runBunAsync("capture.ts", [
    "--url", join(FIXTURES_DIR, "motion.html"),
    "--out", refDir, "--viewport", "320x180", "--clock", "virtual",
    "--fps", "25", "--duration", "1200", "--track", "#dot",
  ]);
  assert.equal(cap.status, 0, `capture failed: ${cap.stderr}`);

  // Generate a valid project first
  const projDir = join(root, "proj");
  const gen = await runBunAsync("hyperframes-export.ts", [
    "generate", "--out", projDir,
    "--width", "320", "--height", "180", "--fps", "25", "--duration-ms", "1240",
    "--start-ms", "200", "--motion-duration-ms", "600", "--dx", "240", "--dy", "0", "--ease", "linear",
    "--source-note", "Preflight failure report consistency test",
  ]);
  assert.equal(gen.status, 0, gen.stderr);
  const validHtml = readFileSync(join(projDir, "index.html"), "utf8");
  // Break the HyperFrames contract (data-composition-variables must be an array) so hyperframes check fails deterministically
  const brokenHtml = validHtml.replace(/data-composition-variables='[^']*'/, `data-composition-variables='{"broken":true}'`);
  assert.notEqual(brokenHtml, validHtml);

  // Scenario A: First-run failure into a fresh output directory
  writeFileSync(join(projDir, "index.html"), brokenHtml, "utf8");
  const firstFailDir = join(root, "out-first-fail");
  const firstFail = await runBunAsync("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", join(refDir, "frames"),
    "--ref-track", join(refDir, "track.json"), "--out", firstFailDir, "--workers", "1",
    ...hfArgs(),
  ]);
  assert.notEqual(firstFail.status, 0, "first-run preflight failure must exit non-zero");
  assert.ok(existsSync(join(firstFailDir, "verification-report.json")), "must write verification-report.json on preflight failure");
  assert.ok(existsSync(join(firstFailDir, "verification-report.md")), "must write verification-report.md on preflight failure");

  const failJson1 = JSON.parse(readFileSync(join(firstFailDir, "verification-report.json"), "utf8"));
  assert.equal(failJson1.overallStatus, "failed_preflight");
  assert.equal(failJson1.variants.length, 1);
  assert.equal(failJson1.variants[0].checkStatus, "failed");
  assert.equal(failJson1.variants[0].checkPassed, false);
  assert.equal(failJson1.variants[0].renderStatus, "unverified_preflight_failed");
  assert.equal(failJson1.variants[0].pixelComparison.status, "unverified_preflight_failed");
  assert.equal(failJson1.variants[0].trajectoryComparison.verificationMode, "unverified_preflight_failed");
  assert.equal(failJson1.variants[0].trajectoryComparison.referenceMatchStatus, "unverified_preflight_failed");
  assert.equal(failJson1.variants[0].trajectoryComparison.passTrajectory, null);
  assert.equal(failJson1.variants[0].trajectoryComparison.passReferenceMatch, null);

  const failMd1 = readFileSync(join(firstFailDir, "verification-report.md"), "utf8");
  assert.match(failMd1, /\| original \| FAILED \|/);
  assert.match(failMd1, /UNVERIFIED \(preflight failed\)/);
  assert.doesNotMatch(failMd1, /\| PASS \|/);

  // Scenario B: PASS run first, add unrelated user file in the output dir, then break project & reuse SAME output dir
  writeFileSync(join(projDir, "index.html"), validHtml, "utf8");
  const reuseDir = join(root, "out-reuse");
  const passRun = await runBunAsync("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", join(refDir, "frames"),
    "--ref-track", join(refDir, "track.json"), "--out", reuseDir, "--workers", "1",
    ...hfArgs(),
  ]);
  assert.equal(passRun.status, 0, `baseline pass run failed: ${passRun.stderr}`);
  const passJson = JSON.parse(readFileSync(join(reuseDir, "verification-report.json"), "utf8"));
  assert.equal(passJson.overallStatus, "completed");
  assert.equal(passJson.variants[0].checkStatus, "passed");
  assert.equal(passJson.variants[0].checkPassed, true);
  assert.equal(passJson.variants[0].trajectoryComparison.passTrajectory, true);

  // Place an unrelated user file inside reuseDir that MUST NOT be deleted
  const userFile = join(reuseDir, "user-notes.txt");
  writeFileSync(userFile, "do-not-delete-this-user-file\n", "utf8");

  // Break HTML and re-run verify into the exact same reuseDir
  writeFileSync(join(projDir, "index.html"), brokenHtml, "utf8");
  const reuseFail = await runBunAsync("hyperframes-export.ts", [
    "verify", "--project", projDir, "--ref-frames", join(refDir, "frames"),
    "--ref-track", join(refDir, "track.json"), "--out", reuseDir, "--workers", "1",
    ...hfArgs(),
  ]);
  assert.notEqual(reuseFail.status, 0, "reused-dir preflight failure must exit non-zero");

  // Verify stale PASS reports were overwritten with failed/unverified reports
  const reuseJson = JSON.parse(readFileSync(join(reuseDir, "verification-report.json"), "utf8"));
  assert.equal(reuseJson.overallStatus, "failed_preflight");
  assert.equal(reuseJson.variants[0].checkStatus, "failed");
  assert.equal(reuseJson.variants[0].checkPassed, false);
  assert.equal(reuseJson.variants[0].renderStatus, "unverified_preflight_failed");
  assert.equal(reuseJson.variants[0].trajectoryComparison.passTrajectory, null);

  const reuseMd = readFileSync(join(reuseDir, "verification-report.md"), "utf8");
  assert.match(reuseMd, /Overall Status: `failed_preflight`/);
  assert.match(reuseMd, /\| original \| FAILED \|/);
  assert.match(reuseMd, /UNVERIFIED \(preflight check failed\)/);
  assert.doesNotMatch(reuseMd, /\| PASSED \|/);
  assert.doesNotMatch(reuseMd, /\| PASS \|/);

  // Verify unrelated user file was preserved intact
  assert.equal(readFileSync(userFile, "utf8"), "do-not-delete-this-user-file\n");
});

test("P4-B01 + P4-B02 real HyperFrames render closed-loop: non-first-shot progress-bar & scanner-sweep (maskReveal true/false)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate p4-ui-hf "));
  t.after(() => safeCleanup(root));

  let py = null;
  for (const [cmd, prefix] of process.platform === "win32"
    ? [["python", []], ["py", ["-3"]], ["python3", []]]
    : [["python3", []], ["python", []]]) {
    const r = spawnSync(cmd, [...prefix, "-c", "import cv2, numpy"], { encoding: "utf8" });
    if (!r.error && r.status === 0) { py = { cmd, prefix }; break; }
  }
  assert.ok(py, "OpenCV + numpy required for UI motion closed-loop test");

  // 25fps, 75 frames (#0..#74): Shot 0 (#0..#49), Shot 1 (#50..#74, 2000ms..3000ms, duration 1000ms),
  // Action strictly on #55..#70 (source 2200..2800ms -> local 200..800ms, duration 600ms)
  const barVid = join(root, "nf_bar.avi");
  const scanVid = join(root, "nf_scan_beam.avi");
  const pyGen = `
import cv2, numpy as np
w1 = cv2.VideoWriter(r"${barVid}", cv2.VideoWriter_fourcc(*"MJPG"), 25.0, (400, 120))
for i in range(75):
    if i < 50:
        img = np.full((120, 400, 3), (40, 165, 245), dtype=np.uint8)
        cv2.circle(img, (80 + (i % 15) * 10, 60), 26, (255, 255, 255), -1)
    else:
        img = np.full((120, 400, 3), (36, 26, 20), dtype=np.uint8)
        cv2.rectangle(img, (40, 44), (360, 76), (55, 45, 40), -1)
        u = max(0.0, min(1.0, (i - 55) / 15.0))
        xf = int(round(40 + 320 * u))
        if xf > 40:
            cv2.rectangle(img, (40, 46), (xf, 74), (65, 195, 250), -1)
    w1.write(img)
w1.release()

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
  const gen = spawnSync(py.cmd, [...py.prefix, "-c", pyGen], { encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);

  const cases = [
    {
      name: "bar",
      vid: barVid,
      analyzeArgs: ["--kind", "progress-bar", "--roi", "36,42,328,36", "--init-frame", "52"],
      gtRef: {
        schema: "reanimate.ui-motion.reference.v1",
        source: "ground-truth-fixture",
        kind: "progress-bar",
        axis: "x",
        axisSizePx: 400,
        fps: 25,
        expectedTurnCount: 0,
        expectedSegments: [{ direction: "increasing", localStartMs: 200, localEndMs: 800, easingFamily: "linear" }],
        samples: Array.from({ length: 25 }, (_, i) => ({
          frame: i,
          localTimeMs: i * 40,
          frontPx: 40 + 320 * Math.max(0, Math.min(1, (i - 5) / 15)),
        })),
      },
    },
    {
      name: "scan",
      vid: scanVid,
      analyzeArgs: ["--kind", "scanner-sweep", "--axis", "y", "--init-frame", "52"],
      gtRef: {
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
      },
    },
  ];

  for (const c of cases) {
    const anDir = join(root, `an-${c.name}`);
    const an = await runBunAsync("analyze-ui-motion.ts", ["--in", c.vid, "--out", anDir, ...c.analyzeArgs]);
    assert.equal(an.status, 0, an.stderr);

    const projDir = join(root, `proj-${c.name}`);
    const g = await runBunAsync("hyperframes-export.ts", [
      "generate", "--out", projDir, "--ui-motion", join(anDir, "ui-motion.json"),
    ]);
    assert.equal(g.status, 0, g.stderr);
    const man = JSON.parse(readFileSync(join(projDir, "motion-manifest.json"), "utf8"));
    assert.equal(man.timelineMode, "shot-local");
    assert.equal(man.timebase.totalDurationMs, 1000);
    assert.ok(Math.abs(man.segments[0].localStartMs - 200) <= 40);
    assert.ok(Math.abs(man.segments[0].localEndMs - 800) <= 40);

    const gtPath = join(root, `gt-${c.name}.json`);
    writeFileSync(gtPath, JSON.stringify(c.gtRef), "utf8");

    const verDir = join(root, `ver-${c.name}`);
    const v = await runBunAsync("hyperframes-export.ts", [
      "verify", "--project", projDir, "--out", verDir, "--ref-ui-ground-truth", gtPath, "--workers", "1",
      ...hfArgs(),
    ]);
    assert.equal(v.status, 0, `UI verify ${c.name} failed: ${v.stderr}\n${v.stdout}`);
    const rep = JSON.parse(readFileSync(join(verDir, "verification-report.json"), "utf8"));
    const v0 = rep.variants[0];
    assert.equal(v0.checkStatus, "passed");
    assert.equal(v0.stages.render.status, "passed");
    assert.equal(v0.stages.track.status, "passed");
    assert.equal(v0.uiMotionComparison.verificationMode, "independent-reference-match");
    assert.equal(v0.uiMotionComparison.passUiMotion, true, JSON.stringify(v0.uiMotionComparison.failReasons));
    assert.ok(v0.uiMotionComparison.frontError.meanErrorAxisRatio <= 0.02);
    if (c.name === "scan") {
      assert.equal(v0.uiMotionComparison.segments.maskRevealRendered, false, "maskReveal=false must render beam-only");
    }
  }
});
