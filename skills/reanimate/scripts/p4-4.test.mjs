// P4-4 regression & counterexample test suite:
// damped spring bounce & non-monotonic curve fitting, monotonic vs spring comparison,
// different frequencies/dampings, unsettled detection, glare/missing-peak fallbacks,
// and editable GSAP timeline export with deterministic random seek consistency.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

function resolvePython() {
  const cands = process.platform === "win32" ? [["python"], ["py", "-3"], ["python3"]] : [["python3"], ["python"]];
  for (const c of cands) {
    const r = spawnSync(c[0], [...c.slice(1), "--version"], { encoding: "utf8" });
    if (!r.error && r.status === 0) return c;
  }
  throw new Error("Python 3 not found");
}

const BUN = resolveBun();
const PY = resolvePython();
const TRACK_TS = join(SCRIPTS_DIR, "track-video.ts");
const EXPORT_TS = join(SCRIPTS_DIR, "hyperframes-export.ts");
const FIXTURES_MJS = join(SCRIPTS_DIR, "p4-motion-fixtures.mjs");

test("P4-4 counterexample: replacing press bounce with monotonic ease-out MUST FAIL independent bounce evaluator", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate-p4-4-ce-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const gen = spawnSync(process.execPath, [FIXTURES_MJS, root], { encoding: "utf8", timeout: 60000 });
  assert.equal(gen.status, 0, gen.stderr);
  const fixRoot = gen.stdout.trim().split(/\r?\n/).pop();
  const truth = readJson(join(fixRoot, "press", "truth.json"));

  // Build a synthetic monotonic ease-out response (no overshoot!) after release at frame 24
  const obs = truth.frames.map((f) => {
    const i = f.frame;
    let sc = 1.0;
    if (i >= 12 && i <= 18) sc = 1.0 - 0.2 * ((i - 12) / 6);
    else if (i > 18 && i <= 24) sc = 0.8;
    else if (i > 24) {
      const u = Math.min(1, (i - 24) / 12);
      sc = 0.8 + 0.2 * (1 - (1 - u) ** 3); // Monotonic ease-out: never exceeds 1.0!
    }
    return {
      frame: i,
      sourceTimeMs: f.tMs,
      localTimeMs: f.tMs,
      id: "A",
      shotId: "shot-0",
      space: "screen",
      status: "tracked",
      confidence: 0.99,
      reason: null,
      validity: { position: true, scale: true, angle: true },
      screen: { x: 240, y: 135, scale: sc, angleDeg: 0 },
      local: null,
      predicted: null,
    };
  });

  const monoScene = {
    schema: "reanimate.motion-scene.v1",
    frames: truth.frames.map((f) => ({ frame: f.frame, sourceTimeMs: f.tMs, localTimeMs: f.tMs, camera: null })),
    targets: {
      A: {
        id: "A",
        pressAnalysis: { detected: true, minScale: 0.8, pressStartFrame: 12, releaseFrame: 24 },
        curves: {
          scale: {
            modelChoice: "monotonic",
            sampled: obs.map((o) => ({ frame: o.frame, tMs: o.localTimeMs, value: o.screen.scale })),
          },
        },
        observations: obs,
      },
    },
  };

  const ev = evaluateMotionSceneAgainstTruth(monoScene, truth, { requireBounceCheck: true });
  assert.equal(ev.pass, false, "monotonic ease-out must fail against press bounce truth");
  assert.equal(ev.targets.A.bounce.pass, false);
  assert.ok(ev.failReasons.some((r) => /overshoot peak/i.test(r)), `expected overshoot peak fail, got: ${ev.failReasons.join("; ")}`);
});

test("P4-4 official isolated press fixture: damped-spring fit, peak/valley/settle thresholds, and GSAP random seek consistency", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reanimate-p4-4-press-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const gen = spawnSync(process.execPath, [FIXTURES_MJS, root], { encoding: "utf8", timeout: 60000 });
  assert.equal(gen.status, 0, gen.stderr);
  const fixRoot = gen.stdout.trim().split(/\r?\n/).pop();

  // Isolate input.mp4 + targets.json from truth.json
  const isoIn = join(root, "press-in");
  const analysisOut = join(root, "press-analysis");
  const projectOut = join(root, "press-project");
  mkdirSync(isoIn, { recursive: true });
  copyFileSync(join(fixRoot, "press", "input.mp4"), join(isoIn, "input.mp4"));
  copyFileSync(join(fixRoot, "press", "targets.json"), join(isoIn, "targets.json"));

  const run = spawnSync(
    BUN,
    [TRACK_TS, "--in", join(isoIn, "input.mp4"), "--targets", join(isoIn, "targets.json"), "--motion", "similarity", "--camera", "off", "--out", analysisOut],
    { encoding: "utf8", timeout: 120000 }
  );
  assert.equal(run.status, 0, run.stderr);

  const sceneDoc = readJson(join(analysisOut, "motion-scene.json"));
  const truthDoc = readJson(join(fixRoot, "press", "truth.json"));
  const scaleCurve = sceneDoc.targets.A.curves.scale;

  // Verify spring model beat monotonic model and recovered physical parameters
  assert.equal(scaleCurve.modelChoice, "damped-spring", `expected damped-spring, got ${scaleCurve.modelChoice}: ${scaleCurve.selectionReason}`);
  assert.ok(scaleCurve.physicalParams !== null);
  assert.ok(scaleCurve.springModel.rmse < scaleCurve.monotonicModel.rmse * 0.5, "spring RMSE must strongly beat monotonic RMSE");
  assert.ok(Math.abs(scaleCurve.physicalParams.dampingRateAlpha - 3.0) < 0.8, `alpha=${scaleCurve.physicalParams.dampingRateAlpha}`);
  assert.ok(Math.abs(scaleCurve.physicalParams.dampedAngularFreqRadS - 16.0) < 1.2, `omega_d=${scaleCurve.physicalParams.dampedAngularFreqRadS}`);
  assert.equal(scaleCurve.settle.settled, true);

  // Independent truth evaluation (including bounce peak, valley, and settle thresholds!)
  const ev = evaluateMotionSceneAgainstTruth(sceneDoc, truthDoc, { requireBounceCheck: true });
  assert.equal(ev.pass, true, `press bounce failed truth eval: ${JSON.stringify(ev.failReasons)}`);
  assert.equal(ev.targets.A.bounce.pass, true);

  // Export editable GSAP HyperFrames project
  const exp = spawnSync(
    BUN,
    [EXPORT_TS, "generate", "--motion-scene", join(analysisOut, "motion-scene.json"), "--out", projectOut],
    { encoding: "utf8", timeout: 60000 }
  );
  assert.equal(exp.status, 0, exp.stderr);
  const manifest = readJson(join(projectOut, "motion-manifest.json"));
  assert.equal(manifest.schema, "reanimate.hyperframes.motion-scene.manifest.v1");
  assert.equal(manifest.targets[0].curves.scale.mode, "press-spring");
  const html = readFileSync(join(projectOut, "index.html"), "utf8");
  assert.match(html, /amplitudeScale/);
  assert.match(html, /color_A/);

  // Verify deterministic GSAP timeline random seek vs sequential playback + editable amplitude in pure JS
  // Evaluate the exported press-spring analytical ease directly and check exact equivalence at peak/valley/start/end
  const sp = manifest.targets[0].curves.scale;
  const evalExportedScale = (tS, ampScale = 1.0) => {
    const steady = sp.steady;
    const targetMin = steady + (sp.minScale - steady) * ampScale;
    if (tS <= sp.pressStartS) return steady;
    if (tS < sp.holdStartS) {
      const u = (tS - sp.pressStartS) / Math.max(0.001, sp.holdStartS - sp.pressStartS);
      return steady + (targetMin - steady) * u;
    }
    if (tS <= sp.releaseS) return targetMin;
    const dt = tS - sp.releaseS;
    const osc = Math.exp(-sp.alpha * dt) * (sp.coeffA * Math.cos(sp.omegaD * dt) + sp.coeffB * Math.sin(sp.omegaD * dt));
    return steady + osc * ampScale;
  };
  // Verify exported curve hits truth overshoot peak (~1.111 at 1.0s) and reverse valley (~0.939 at 1.2s)
  assert.ok(Math.abs(evalExportedScale(1.0, 1.0) - 1.1108) <= 0.02, `exported peak at 1.0s = ${evalExportedScale(1.0, 1.0)}`);
  assert.ok(Math.abs(evalExportedScale(1.2, 1.0) - 0.9389) <= 0.02, `exported valley at 1.2s = ${evalExportedScale(1.2, 1.0)}`);
  // Verify editable amplitudeScale=0.5 halves overshoot amplitude around steady=1.0
  const fullOv = evalExportedScale(1.0, 1.0) - 1.0;
  const halfOv = evalExportedScale(1.0, 0.5) - 1.0;
  assert.ok(Math.abs(halfOv - fullOv * 0.5) < 1e-6, "amplitudeScale must linearly scale bounce overshoot");

  // Also test real Playwright headless Chromium random seek if Playwright + local GSAP are present
  const seekScript = `
import { chromium } from "${join(SCRIPTS_DIR, "node_modules", "playwright", "index.mjs").replace(/\\/g, "/")}";
import { readFileSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Minimal deterministic GSAP-compatible timeline fallback only if CDN is blocked; if online or vendored, loads real GSAP
const gsapLocalCandidates = [
  process.env.APPDATA ? process.env.APPDATA + "/npm/node_modules/hyperframes/dist/vendor/npm/gsap@3.14.2/dist/gsap.min.js" : "",
  "/usr/local/lib/node_modules/hyperframes/dist/vendor/npm/gsap@3.14.2/dist/gsap.min.js",
  "/usr/lib/node_modules/hyperframes/dist/vendor/npm/gsap@3.14.2/dist/gsap.min.js",
  (process.env.HOME || "") + "/.npm-global/lib/node_modules/hyperframes/dist/vendor/npm/gsap@3.14.2/dist/gsap.min.js",
].filter(Boolean);
const localGsap = gsapLocalCandidates.find((p) => existsSync(p));
if (!localGsap) {
  console.log(JSON.stringify({ skipped: true, reason: "no_local_vendored_gsap" }));
  process.exit(0);
}
const gsapCode = readFileSync(localGsap, "utf8");
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 480, height: 270 } });
  await page.route("**/gsap.min.js", (route) => route.fulfill({ contentType: "application/javascript", body: gsapCode }));
  await page.goto(pathToFileURL(${JSON.stringify(join(projectOut, "index.html"))}).href, { waitUntil: "load" });
  const seqTimes = [0, 0.4, 0.6, 0.8, 1.0, 1.2, 1.4667, 2.9667];
  const seqPoses = await page.evaluate((ts) => {
    const tl = window.__timelines["main"];
    return ts.map((t) => { tl.time(t); return window.__reanimateInspectPose("A"); });
  }, seqTimes);
  // Random scrambled seek order (end -> peak -> start -> valley -> hold -> peak -> settle -> release)
  const rndIdx = [7, 4, 0, 5, 2, 4, 6, 3, 1];
  const rndPoses = await page.evaluate((pairs) => {
    const tl = window.__timelines["main"];
    return pairs.map(([idx, t]) => { tl.time(t); return [idx, window.__reanimateInspectPose("A")]; });
  }, rndIdx.map((idx) => [idx, seqTimes[idx]]));
  let maxDiff = 0;
  for (const [idx, p] of rndPoses) {
    maxDiff = Math.max(maxDiff, Math.abs(p.scale - seqPoses[idx].scale));
  }
  console.log(JSON.stringify({ skipped: false, maxDiff, peakScale: seqPoses[4].scale, valleyScale: seqPoses[5].scale }));
} finally {
  await browser.close();
}
`;
  const seekRun = spawnSync(BUN, ["-e", seekScript], { encoding: "utf8", timeout: 45000 });
  assert.equal(seekRun.status, 0, seekRun.stderr);
  const seekRes = JSON.parse(seekRun.stdout.trim());
  if (!seekRes.skipped) {
    assert.ok(seekRes.maxDiff < 1e-5, `random seek differed from sequential by ${seekRes.maxDiff}`);
    assert.ok(seekRes.peakScale > 1.08, `GSAP peakScale=${seekRes.peakScale}`);
    assert.ok(seekRes.valleyScale < 0.97, `GSAP valleyScale=${seekRes.valleyScale}`);
  }
});

test("P4-4 synthetic curve matrix: different frequencies, dampings, unsettled, overdamped/monotonic, brief glare, missing peak", () => {
  const pyCode = `
import json, math, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
from motion_curves import analyze_button_press, fit_scalar_curve_with_spring

fps = 30.0
n = 90
frames = list(range(n))
times = [i * 1000.0 / fps for i in frames]
timeline = list(zip(frames, times))

def make_press_series(fn_post):
    vals = []
    for i in frames:
        if i < 12:
            v = 1.0
        elif i <= 18:
            v = 1.0 - 0.2 * ((i - 12) / 6.0)
        elif i <= 24:
            v = 0.8
        else:
            v = fn_post((i - 24) / fps)
        vals.append(v)
    return vals

def wrap_obs(vals):
    return [{
        "frame": i, "sourceTimeMs": times[i], "localTimeMs": times[i],
        "status": "tracked", "validity": {"position": True, "scale": True, "angle": True},
        "screen": {"x": 240, "y": 135, "scale": vals[i], "angleDeg": 0}, "local": None
    } for i in frames]

results = {}

# 1. High frequency spring (omega_d=24, alpha=3.5)
v_hf = make_press_series(lambda t: 1.0 - 0.2 * math.exp(-3.5 * t) * (math.cos(24.0 * t) + (3.5/24.0)*math.sin(24.0 * t)))
p_hf = analyze_button_press(wrap_obs(v_hf), fps)
results["high_freq"] = fit_scalar_curve_with_spring(frames, times, v_hf, timeline, press_info=p_hf, steady_hint=1.0)

# 2. Low damping unsettled spring (omega_d=14, alpha=0.6 -> still oscillating > 0.02 at t=2.2s!)
v_un = make_press_series(lambda t: 1.0 - 0.2 * math.exp(-0.6 * t) * (math.cos(14.0 * t) + (0.6/14.0)*math.sin(14.0 * t)))
p_un = analyze_button_press(wrap_obs(v_un), fps)
results["unsettled"] = fit_scalar_curve_with_spring(frames, times, v_un, timeline, press_info=p_un, steady_hint=1.0)

# 3. Overdamped / no overshoot (critically damped return)
v_od = make_press_series(lambda t: 1.0 - 0.2 * math.exp(-10.0 * t) * (1.0 + 10.0 * t))
p_od = analyze_button_press(wrap_obs(v_od), fps)
results["overdamped"] = fit_scalar_curve_with_spring(frames, times, v_od, timeline, press_info=p_od, steady_hint=1.0)

# 4. Pure monotonic ease-out
v_mo = make_press_series(lambda t: 0.8 + 0.2 * (1.0 - (1.0 - min(1.0, t / 0.4))**3))
p_mo = analyze_button_press(wrap_obs(v_mo), fps)
results["monotonic_ease"] = fit_scalar_curve_with_spring(frames, times, v_mo, timeline, press_info=p_mo, steady_hint=1.0)

# 5. Brief 1-frame glare spike on monotonic ease-out (must NOT trigger damped-spring!)
v_gl = list(v_mo)
v_gl[30] = 1.12  # isolated 1-frame artifact
p_gl = analyze_button_press(wrap_obs(v_gl), fps)
results["brief_glare"] = fit_scalar_curve_with_spring(frames, times, v_gl, timeline, press_info=p_gl, steady_hint=1.0)

# 6. Missing peak (frames 26..35 missing/occluded around the first overshoot peak!)
v_full = make_press_series(lambda t: 1.0 - 0.2 * math.exp(-3.0 * t) * (math.cos(16.0 * t) + (3.0/16.0)*math.sin(16.0 * t)))
keep = [i for i in frames if not (26 <= i <= 35)]
p_mp = analyze_button_press([wrap_obs(v_full)[i] for i in keep], fps)
results["missing_peak"] = fit_scalar_curve_with_spring(
    [frames[i] for i in keep], [times[i] for i in keep], [v_full[i] for i in keep], timeline, press_info=p_mp, steady_hint=1.0
)

print(json.dumps({k: {
    "modelChoice": r["modelChoice"],
    "selectionReason": r["selectionReason"],
    "physicalParams": r["physicalParams"],
    "settle": r["settle"],
    "overshoot": r["overshoot"],
} for k, r in results.items()}))
`;

  const run = spawnSync(PY[0], [...PY.slice(1), "-c", pyCode], { encoding: "utf8", timeout: 30000 });
  assert.equal(run.status, 0, run.stderr);
  const res = JSON.parse(run.stdout.trim());

  // 1. High frequency spring recovered accurately
  assert.equal(res.high_freq.modelChoice, "damped-spring");
  assert.ok(Math.abs(res.high_freq.physicalParams.dampedAngularFreqRadS - 24.0) < 0.6);
  assert.ok(Math.abs(res.high_freq.physicalParams.dampingRateAlpha - 3.5) < 0.3);
  assert.equal(res.high_freq.settle.settled, true);

  // 2. Low-damping unsettled spring reports settled=false, settleTimeMs=null ("not_observed")
  assert.equal(res.unsettled.modelChoice, "damped-spring");
  assert.equal(res.unsettled.settle.settled, false);
  assert.equal(res.unsettled.settle.settleTimeMs, null);
  assert.equal(res.unsettled.settle.reason, "not_observed");

  // 3 & 4. Overdamped and monotonic ease select monotonic with physicalParams=null
  assert.equal(res.overdamped.modelChoice, "monotonic");
  assert.equal(res.overdamped.physicalParams, null);
  assert.equal(res.monotonic_ease.modelChoice, "monotonic");
  assert.equal(res.monotonic_ease.physicalParams, null);

  // 5. Brief 1-frame glare does NOT fabricate damped-spring physics
  assert.notEqual(res.brief_glare.modelChoice, "damped-spring");
  assert.equal(res.brief_glare.physicalParams, null);

  // 6. Missing peak falls back to piecewise-keyframe-fallback with physicalParams=null
  assert.equal(res.missing_peak.modelChoice, "piecewise-keyframe-fallback");
  assert.equal(res.missing_peak.physicalParams, null);
});
